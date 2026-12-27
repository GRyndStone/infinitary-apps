import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { asAView } from "@core/askedFromAView";
import type { CoreDispatch } from "@core/dispatcher";
import type { Systemctl } from "@core/helper/serviceLifecycle";
import { SECRET_APPROVER_FROM_CONTROLLER, SIGNED_SECRET_UPKEEP } from "@core/secrets/fromAWindow";
import { SecretsSettings } from "@core/secrets/settings";
import * as m from "@shared/i18n/messages.generated";
import {
  type SecretAction,
  type SecretApprovals,
  type SecretEnrollConfirm,
  type SecretEnrollConfirmInput,
  type SecretEnrollInput,
  type SecretEntryInput,
  type SecretsView,
  secretsViewSchema,
} from "@shared/secrets";
import { afterEach, describe, expect, it } from "vitest";
import { connectClient } from "../../../tests/helpers/connectionClient";
import { home as startHome } from "../../../tests/helpers/connectionHome";
import {
  endSession,
  installed,
  installsHere,
  runsOnLinux,
  scratchSession,
  sessionBus,
  sessionProcesses,
} from "../../../tests/helpers/linuxSession";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { hostEnv } from "../../core/hostEnv";
import type {
  CustodyRead,
  CustodyRemove,
  CustodyWrite,
  KeyringPassword,
  KeyringPasswordAnswer,
  SecretCustody,
} from "../../core/secrets/custody";
import { ProtectedSecrets } from "../../core/secrets/protected";
import { SecretRequests } from "../../core/secrets/requests";
import { linuxNoGraphicalSession } from "./linuxFreshAuthentication";
import type { LibsecretApi } from "./linuxSecretCustody";
import { sessionScreenState } from "./sessionScreen";

/**
 * Secrets custody on a REAL Linux Secret Service (a probe, docs/test-cohorts.md).
 *
 * Intent: INF-1105 - prove native custody on Linux before production Secrets
 * access (docs/secrets.md, "Native custody"). Each test starts its own
 * session bus and gnome-keyring under a scratch HOME, unlocked with an
 * invented password sent on its standard input, and drives the app's
 * libsecret binding from a child process on that bus. Nothing reaches the
 * person's own session. It runs where gnome-keyring is installed; on a
 * throwaway GitHub-hosted runner, which has none, it installs gnome-keyring
 * itself first, and there it never skips.
 */
const ADAPTER = join(import.meta.dirname, "linuxSecretCustody.ts");
const KEYRING_PASSWORD = "infinitary-scratch-keyring";

const PACKAGES = ["gnome-keyring", "dbus-daemon", "libsecret-1-0", "libglib2.0-bin"];
const daemons = () => installed("gnome-keyring-daemon") && installed("dbus-daemon");
const runs = runsOnLinux(daemons);

/**
 * The custody child: answers one JSON line per request, on the bus its
 * environment names. `windowKey` keeps a window key as Chromium's own
 * libsecret backend does (components/os_crypt/sync/key_storage_libsecret.cc):
 * its schema with SECRET_SCHEMA_DONT_MATCH_NAME (2), stored in the default
 * keyring under the application's name.
 */
const CHILD = `
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
const { createLinuxSecretCustody, loadLibsecretApi } = await import(process.argv[2]);
const api = loadLibsecretApi();
const custody = createLinuxSecretCustody(api, { store: process.argv[3] });
const windowKey = (application) => {
  const koffi = createRequire(process.argv[2])("koffi");
  const secret = koffi.load("libsecret-1.so.0");
  const schemaNew = secret.func("secret_schema_new", "void *", ["const char *", "int", "..."]);
  const store = secret.func("secret_password_store_sync", "int",
    ["void *", "const char *", "const char *", "const char *", "void *", "void *", "..."]);
  const schema = schemaNew("chrome_libsecret_os_crypt_password_v2", 2,
    "const char *", "application", "int", 0, "void *", null);
  return store(schema, null, application + " Safe Storage", "invented-window-key", null, null,
    "const char *", "application", "const char *", application, "void *", null) === 1;
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, op, slot, bytes, create, application } = JSON.parse(line);
  const result =
    op === "read" ? await custody.read(slot)
    : op === "remove" ? await custody.remove(slot)
    : op === "window-key" ? windowKey(application)
    : op === "remove-window-key" ? await api.removeSafeStorage(application)
    : op === "write" ? await custody.write(slot, Buffer.from(bytes, "base64"))
    : op === "setup" ? (await custody.setup()) ?? "ready"
    : op === "offered" ? await custody.keyringPassword.offered()
    : await custody.keyringPassword.open(Buffer.from(bytes, "base64"), create);
  const shown = typeof result === "object" && result.kind === "value"
    ? { kind: "value", bytes: result.bytes.toString("base64") }
    : result;
  process.stdout.write(JSON.stringify({ id, result: shown }) + "\\n");
}
`;

/** A custody answer as the child sends it: a value travels as base64 text. */
type Wire = Exclude<CustodyRead, { kind: "value" }> | { kind: "value"; bytes: string };
type WindowKeyRemoval = Awaited<ReturnType<LibsecretApi["removeSafeStorage"]>>;

/**
 * Removing a slot, keeping and removing Chromium's window key, GNOME
 * Keyring's password methods and the setup reading, as the child answers them.
 */
type KeyringSide = {
  remove: (slot: "root") => Promise<CustodyRemove>;
  windowKey: (application: string) => Promise<boolean>;
  removeWindowKey: (application: string) => Promise<WindowKeyRemoval>;
  lacking: () => Promise<string>;
  offered: () => Promise<boolean>;
  open: (password: string, create: boolean) => Promise<string>;
};

type Session = {
  home: string;
  env: NodeJS.ProcessEnv;
  custody: (store: string) => SecretCustody & KeyringSide;
  /** Restarts gnome-keyring, unlocking the login keyring only when `unlocked` sends its password. */
  restartKeyring: (unlocked?: boolean) => Promise<void>;
};

const children: ChildProcess[] = [];
let sessionHome = "";

afterEach(async () => {
  for (const child of children.splice(0)) child.stdin?.end();
  if (!sessionHome) return;
  const home = sessionHome;
  sessionHome = "";
  await endSession(home);
});

/**
 * A scratch HOME, and with `bus` a private session bus and gnome-keyring on
 * it: its login keyring made and unlocked, or with `empty` no keyring at all,
 * as a server's first start leaves it.
 */
async function session(bus: boolean, empty = false): Promise<Session> {
  const { root, home, env } = scratchSession("secrets-secret-service-");
  sessionHome = home;
  if (bus) {
    await sessionBus(env);
    // It answers once its Secret Service is on the bus and, with a password
    // on its standard input, the login keyring is unlocked.
    const keyring = spawn(
      "gnome-keyring-daemon",
      [empty ? "--daemonize" : "--unlock", "--components=secrets"],
      { env, stdio: ["pipe", "ignore", "inherit"] },
    );
    keyring.stdin.end(empty ? "" : KEYRING_PASSWORD);
    expect(await new Promise((resolve) => keyring.once("exit", resolve))).toBe(0);
  }
  const script = join(root, "custody-child.mjs");
  writeFileSync(script, CHILD);
  return {
    home,
    env,
    restartKeyring: async (unlocked = true) => {
      // Only processes whose HOME is this test's fixture can be stopped.
      const keepers = sessionProcesses(home).filter(
        (pid) =>
          readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0]?.split("/").at(-1) ===
          "gnome-keyring-daemon",
      );
      expect(keepers.length).toBeGreaterThan(0);
      for (const pid of keepers) process.kill(pid, "SIGTERM");
      await expect
        .poll(() => sessionProcesses(home).filter((pid) => keepers.includes(pid)))
        .toEqual([]);
      // Without a password it starts as after an automatic login: the login
      // keyring loads from its file still locked.
      const keyring = spawn(
        "gnome-keyring-daemon",
        [unlocked ? "--unlock" : "--daemonize", "--components=secrets"],
        { env, stdio: ["pipe", "ignore", "inherit"] },
      );
      keyring.stdin.end(unlocked ? KEYRING_PASSWORD : "");
      expect(await new Promise((resolve) => keyring.once("exit", resolve))).toBe(0);
    },
    custody: (store) => {
      const child = spawn(process.execPath, [script, pathToFileURL(ADAPTER).href, store], {
        env,
        stdio: ["pipe", "pipe", "inherit"],
      });
      children.push(child);
      const waiting = new Map<number, (result: unknown) => void>();
      createInterface({ input: child.stdout }).on("line", (line) => {
        const { id, result } = JSON.parse(line);
        waiting.get(id)?.(result);
        waiting.delete(id);
      });
      let next = 0;
      const ask = (request: object) =>
        new Promise<unknown>((resolve) => {
          next += 1;
          waiting.set(next, resolve);
          child.stdin.write(`${JSON.stringify({ id: next, ...request })}\n`);
        });
      return {
        read: async (slot) => {
          const result = (await ask({ op: "read", slot })) as Wire;
          return result.kind === "value"
            ? { kind: "value", bytes: Buffer.from(result.bytes, "base64") }
            : result;
        },
        write: async (slot, bytes) =>
          (await ask({ op: "write", slot, bytes: bytes.toString("base64") })) as CustodyWrite,
        remove: async (slot) => (await ask({ op: "remove", slot })) as CustodyRemove,
        windowKey: async (application) => (await ask({ op: "window-key", application })) as boolean,
        removeWindowKey: async (application) =>
          (await ask({ op: "remove-window-key", application })) as WindowKeyRemoval,
        lacking: async () => (await ask({ op: "setup" })) as string,
        offered: async () => (await ask({ op: "offered" })) as boolean,
        open: async (password, create) =>
          (await ask({
            op: "open",
            bytes: Buffer.from(password).toString("base64"),
            create,
          })) as string,
      };
    },
  };
}

/** The store's own prompt process, which no password path may start. */
function prompters(home: string): number[] {
  return sessionProcesses(home).filter((pid) =>
    readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[0]?.endsWith("gcr-prompter"),
  );
}

function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
  } catch {
    return [];
  }
}

/**
 * The default keyring as the Secret Service itself reports it over gdbus,
 * a reading independent of the app's libsecret binding.
 */
function secretService(env: NodeJS.ProcessEnv) {
  const dbus = (path: string, method: string, ...args: string[]) =>
    execFileSync(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.secrets",
        "--object-path",
        path,
        "--method",
        method,
        ...args,
      ],
      { env, encoding: "utf8" },
    ).trim();
  const alias = dbus(
    "/org/freedesktop/secrets",
    "org.freedesktop.Secret.Service.ReadAlias",
    "default",
  );
  const collection = alias.match(/'([^']+)'/)?.[1];
  if (!collection || collection === "/") throw new Error("The fixture has no default collection.");
  const locked = () =>
    dbus(
      collection,
      "org.freedesktop.DBus.Properties.Get",
      "org.freedesktop.Secret.Collection",
      "Locked",
    );
  const lock = () =>
    dbus("/org/freedesktop/secrets", "org.freedesktop.Secret.Service.Lock", `['${collection}']`);
  /** The items carrying an application's name, as Chromium's own search for its key finds them. */
  const carrying = (application: string) => {
    const [unlocked = [], locked = []] = [
      ...dbus(
        "/org/freedesktop/secrets",
        "org.freedesktop.Secret.Service.SearchItems",
        `{'application': '${application}'}`,
      ).matchAll(/\[([^\]]*)\]/g),
    ].map(([, paths]) => [...(paths ?? "").matchAll(/'([^']+)'/g)].map(([, path]) => path));
    return { unlocked, locked };
  };
  return { locked, lock, carrying };
}

describe.skipIf(!runs)("Linux Secret Service custody", () => {
  installsHere(PACKAGES, daemons);

  it("keeps each slot in the unlocked login keyring, encrypted at rest, and serves a protected owner", async () => {
    expect(daemons()).toBe(true);
    const { home, custody } = await session(true);
    const store = custody("infinitary-probe");
    const root = Buffer.alloc(32, 5);
    expect(await store.read("root")).toEqual({ kind: "absent" });
    expect(await store.write("root", root)).toBe("stored");
    expect(await store.read("root")).toEqual({ kind: "value", bytes: root });
    const head = Buffer.from(JSON.stringify({ revision: 1, digest: "0".repeat(64) }));
    const next = Buffer.from(JSON.stringify({ revision: 2, digest: "1".repeat(64) }));
    expect(await store.write("authority-head", head)).toBe("stored");
    expect(await store.write("authority-head", next)).toBe("stored");
    expect(await store.read("authority-head")).toEqual({ kind: "value", bytes: next });
    // Another flavor's store shares the keyring and none of its items.
    expect(await custody("infinitary-dev-probe").read("root")).toEqual({ kind: "absent" });

    const dir = join(home, "owner");
    const owned = custody("infinitary-owner-probe");
    const opened = await ProtectedSecrets.open({
      dir,
      custody: owned,
      environment: () => hostEnv(),
      initialize: true,
    });
    expect(opened.availability).toBe("available");
    await opened.putSecret("staging-deploy", "Staging deploy token", Buffer.from("invented"), {
      discoverable: true,
    });
    const reopened = await ProtectedSecrets.open({
      dir,
      custody: owned,
      environment: () => hostEnv(),
    });
    expect(reopened.availability).toBe("available");
    expect((await reopened.list()).map((secret) => secret.ref)).toEqual(["staging-deploy"]);

    // The keyring file is gnome-keyring's own, encrypted with the session password.
    const keyrings = filesUnder(join(home, ".local", "share", "keyrings"));
    expect(keyrings.some((file) => file.endsWith("login.keyring"))).toBe(true);
    for (const file of filesUnder(home))
      expect(readFileSync(file).includes(root.toString("base64"))).toBe(false);
  });

  // Intent: INF-1109's explicit no-implicit-unlock instruction, and the live
  // proof's stale-session defect after the private keeper restarts. A real
  // Get Locked reading owns the state assertion, independent of our adapter.
  it("leaves locked native items locked and reads them again after the private keeper restarts", async () => {
    const { env, custody, restartKeyring } = await session(true);
    const store = custody("infinitary-locked-probe");
    const root = Buffer.alloc(32, 5);
    expect(await store.write("root", root)).toBe("stored");
    const { locked, lock } = secretService(env);
    expect(locked()).toBe("(<false>,)");
    lock();
    expect(locked()).toBe("(<true>,)");
    expect(await store.read("root")).toEqual({ kind: "locked" });
    expect(await store.write("root", Buffer.alloc(32, 9))).toBe("locked");
    expect(locked()).toBe("(<true>,)");
    await restartKeyring();
    expect(locked()).toBe("(<false>,)");
    expect(await store.read("root")).toEqual({ kind: "value", bytes: root });
  });

  // Intent: outside request #1637 - after a restart with automatic login the
  // login keyring loads from its file still locked, and Secrets must read it
  // as locked, never as a missing root (lost), then read the value once the
  // keyring is unlocked from another process, with no restart of the app.
  // A lock in place (the test above) keeps each item's schema in memory and
  // does not show this; only a keyring loaded locked does.
  it("reads a keyring that restarted locked as locked, and its items once another process unlocks it", async () => {
    const { env, home, custody, restartKeyring } = await session(true);
    const store = custody("infinitary-restart-probe");
    const root = Buffer.alloc(32, 6);
    expect(await store.write("root", root)).toBe("stored");
    await restartKeyring(false);
    const keyring = secretService(env);
    expect(keyring.locked()).toBe("(<true>,)");
    expect(await store.read("root")).toEqual({ kind: "locked" });
    expect(await store.write("root", Buffer.alloc(32, 9))).toBe("locked");
    expect(await store.remove("root")).toBe("locked");
    expect(keyring.locked()).toBe("(<true>,)");
    expect(await custody("infinitary-restart-probe").open(KEYRING_PASSWORD, false)).toBe(
      "unlocked",
    );
    expect(keyring.locked()).toBe("(<false>,)");
    expect(await store.read("root")).toEqual({ kind: "value", bytes: root });
    expect(prompters(home)).toEqual([]);
  });

  // Intent: INF-16357 - Reset deletes the key Chromium keeps for the window's
  // saved data (docs/reset.md, "Outside the folder"). A keyring loaded locked
  // hides each item's schema, and the removal answered absent while the key
  // stayed; it reads locked, starts no prompt, and removes the key once
  // another process unlocks the keyring.
  it("reads Chromium's window key in a keyring that restarted locked as locked, and removes it once another process unlocks it", async () => {
    const { env, home, custody, restartKeyring } = await session(true);
    const application = "infinitary-reset-probe";
    const store = custody(application);
    const keyring = secretService(env);
    expect(await store.windowKey(application)).toBe(true);
    const key = keyring.carrying(application).unlocked;
    expect(key).toHaveLength(1);
    await restartKeyring(false);
    expect(keyring.locked()).toBe("(<true>,)");
    expect(keyring.carrying(application)).toEqual({ unlocked: [], locked: key });
    expect(await store.removeWindowKey(application)).toEqual({ kind: "error", locked: true });
    expect(keyring.carrying(application)).toEqual({ unlocked: [], locked: key });
    expect(keyring.locked()).toBe("(<true>,)");
    expect(await custody(application).open(KEYRING_PASSWORD, false)).toBe("unlocked");
    expect(await store.removeWindowKey(application)).toBe("removed");
    expect(keyring.carrying(application)).toEqual({ unlocked: [], locked: [] });
    expect(await store.removeWindowKey(application)).toBe("absent");
    expect(prompters(home)).toEqual([]);
  });

  // Intent: INF-10161 - a home with no screen opens or makes GNOME Keyring's
  // login keyring with a password typed in a window elsewhere, through the
  // keyring's own password methods and never a prompt, and a wrong password
  // leaves it locked (docs/secrets.md, "Opening GNOME Keyring with its password").
  it("unlocks a locked login keyring with its password and leaves it locked on a wrong one", async () => {
    const { env, home, custody } = await session(true);
    const store = custody("infinitary-password-probe");
    const root = Buffer.alloc(32, 7);
    expect(await store.write("root", root)).toBe("stored");
    const keyring = secretService(env);
    keyring.lock();
    expect(keyring.locked()).toBe("(<true>,)");
    expect(await store.offered()).toBe(true);
    expect(await store.open("not-the-keyring-password", false)).toBe("still-locked");
    expect(keyring.locked()).toBe("(<true>,)");
    expect(await store.read("root")).toEqual({ kind: "locked" });
    expect(await store.open(KEYRING_PASSWORD, false)).toBe("unlocked");
    expect(keyring.locked()).toBe("(<false>,)");
    expect(await store.read("root")).toEqual({ kind: "value", bytes: root });
    expect(prompters(home)).toEqual([]);
  });

  it("makes the default login keyring with a typed password where the store has none", async () => {
    const { env, home, custody } = await session(true, true);
    const store = custody("infinitary-password-probe");
    expect(await store.lacking()).toBe("no-keyring");
    expect(await store.offered()).toBe(true);
    // An unlock with no keyring to open says the store changed, and makes nothing.
    expect(await store.open("typed-on-another-computer", false)).toBe("changed");
    expect(await store.open("typed-on-another-computer", true)).toBe("unlocked");
    expect(await store.lacking()).toBe("ready");
    const keyring = secretService(env);
    expect(keyring.locked()).toBe("(<false>,)");
    const root = Buffer.alloc(32, 3);
    expect(await store.write("root", root)).toBe("stored");
    // A second create on a store that has its keyring now makes nothing.
    expect(await store.open("typed-on-another-computer", true)).toBe("changed");
    // The typed password is the new keyring's own: it opens it after a lock.
    keyring.lock();
    expect(await store.open(KEYRING_PASSWORD, false)).toBe("still-locked");
    expect(await store.open("typed-on-another-computer", false)).toBe("unlocked");
    expect(await store.read("root")).toEqual({ kind: "value", bytes: root });
    expect(filesUnder(join(home, ".local", "share", "keyrings")).length).toBeGreaterThan(0);
    expect(prompters(home)).toEqual([]);
    for (const file of filesUnder(home))
      expect(readFileSync(file).includes("typed-on-another-computer")).toBe(false);
  });

  it("refuses with no session bus, and writes nothing anywhere instead", async () => {
    expect(daemons()).toBe(true);
    const { home, custody } = await session(false);
    const store = custody("infinitary-probe");
    expect(await store.read("root")).toEqual({ kind: "unavailable" });
    expect(await store.write("root", Buffer.alloc(32, 5))).toBe("unavailable");
    expect(filesUnder(join(home, ".local", "share", "keyrings"))).toEqual([]);
    for (const file of filesUnder(home))
      expect(readFileSync(file).includes(Buffer.alloc(32, 5).toString("base64"))).toBe(false);

    const refusing = await ProtectedSecrets.open({
      dir: join(home, "owner"),
      custody: store,
      environment: () => hostEnv(),
      initialize: true,
    });
    expect(refusing.availability).toBe("unavailable");
    const project = scratchDir("secrets-secret-service-project-");
    writeFileSync(join(project, "deploy.sh"), "#!/bin/sh\nexit 0\n");
    const receipt = await new SecretRequests(refusing).inject({
      id: "deploy",
      reason: "Deploy staging",
      env: { TOKEN: "staging-deploy" },
      argv: ["/bin/sh", "deploy.sh"],
      cwd: project,
    });
    expect(receipt.state).toBe("unavailable");
  });

  it("joins paired WebSocket requests to native Linux keyring creation, approver enrollment, and first secret save while denying seatless active X11", async () => {
    const SERVER_ENV = [
      "HOME=/home/lab",
      "LANG=C.UTF-8",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "XDG_RUNTIME_DIR=/run/user/1000",
    ].join("\n");
    const okSystemctl = Object.assign(async () => ({
      ok: true,
      output: SERVER_ENV,
    })) as Systemctl;
    const busctlScript = (
      answers: Record<string, { code: number; stdout?: string; stderr?: string }>,
    ) => {
      const dir = scratchDir("linux-keyring-busctl-");
      const path = join(dir, "busctl");
      for (const [key, answer] of Object.entries(answers)) {
        writeFileSync(`${path}.${key}.out`, answer.stdout ?? "");
        writeFileSync(`${path}.${key}.err`, answer.stderr ?? "");
        writeFileSync(`${path}.${key}.code`, String(answer.code));
      }
      writeFileSync(
        path,
        `#!/bin/sh\nkey="$(basename "$4")_$6"\ncat "${path}.$key.out"; cat "${path}.$key.err" >&2; exit "$(cat "${path}.$key.code")"\n`,
      );
      chmodSync(path, 0o755);
      return path;
    };
    const INPUT: SecretEntryInput = {
      label: "Staging backup key",
      value: "invented-native-linux-secret",
      expectedVersion: 0,
      expectedRevision: null,
      environment: "staging",
    };
    const VIEW_CHANGES = [
      "secrets-from-a-view",
      "secrets-view-setup",
      "secrets-view-allows",
      "secrets-keyring-password",
      "secrets-headless-remote-init",
      SECRET_APPROVER_FROM_CONTROLLER,
      SIGNED_SECRET_UPKEEP,
    ];

    async function pairedNativeRun(
      logindAnswers: Record<string, { code: number; stdout?: string; stderr?: string }>,
      canConfirm: boolean,
    ) {
      const sess = await session(true, true);
      const store = sess.custody("infinitary-headless-joined-probe");
      const secretsDir = join(sess.home, "secrets-owner");
      const nativeCustody: SecretCustody = {
        read: (slot) => store.read(slot),
        write: (slot, bytes) => store.write(slot, bytes),
        setup: async () => {
          const lacking = await store.lacking();
          return lacking === "ready" ? undefined : (lacking as "no-keyring" | "no-store");
        },
      };
      const keyringPassword: KeyringPassword = {
        offered: () => store.offered(),
        open: async (password, create) =>
          (await store.open(password.toString("utf8"), create)) as KeyringPasswordAnswer,
      };
      const screenState = sessionScreenState(
        {},
        () => okSystemctl,
        linuxNoGraphicalSession(busctlScript(logindAnswers)),
      );
      let pairedId = "";
      const settings = new SecretsSettings({
        open: (initialize) =>
          ProtectedSecrets.open({
            dir: secretsDir,
            custody: nativeCustody,
            initialize,
            environment: () => hostEnv(),
            authentication: {
              available: async () => canConfirm,
              confirm: async () => canConfirm,
            },
          }),
        keyringPassword,
        screen: async () => (await screenState()) === "yes",
        screenState,
        raise: () => {},
        withdraw: () => {},
        changed: () => {},
        homeName: () => "Headless Linux",
        computerName: (device) => (device === pairedId ? "MacBook Air" : undefined),
        controller: (device) => device === pairedId,
      });
      const srv = await startHome({
        dispatch: (async (channel, args, actor) => {
          const list = args as unknown[];
          const run = () => {
            if (channel === "inf:secrets:view") return settings.view();
            if (channel === "inf:secrets:action") return settings.action(list[0] as SecretAction);
            if (channel === "inf:secrets:entry") return settings.put(list[0] as SecretEntryInput);
            if (channel === "inf:secrets:enroll")
              return settings.enroll(list[0] as SecretEnrollInput);
            if (channel === "inf:secrets:approvals")
              return settings.approvals((list[0] as { device: string }).device);
            if (channel === "inf:secrets:enroll-confirm")
              return settings.confirmEnrollment(list[0] as SecretEnrollConfirmInput);
            throw new Error(`Unexpected channel ${channel}`);
          };
          return actor?.kind === "captain" && actor.view
            ? asAView(run, {
                view: actor.view,
                version: actor.viewVersion,
                changes: actor.viewChanges,
              })
            : run();
        }) as CoreDispatch,
      });
      const grant = await srv.join("view", "MacBook Air");
      pairedId = grant.deviceId;
      const client = await connectClient(grant, { changes: VIEW_CHANGES });
      return { sess, store, secretsDir, nativeCustody, srv, client, pairedId };
    }

    // 1. Mixed seatless active X11 on CanGraphical=false: denied over real paired WebSocket and native keyring.
    const denied = await pairedNativeRun(
      {
        login1_ListSeats: {
          code: 0,
          stdout: 'a(so) 1 "seat0" "/org/freedesktop/login1/seat/seat0"\n',
        },
        seat0_CanGraphical: { code: 0, stdout: "b false\n" },
        login1_ListSessions: {
          code: 0,
          stdout: 'a(susso) 1 "3" 1000 "sam" "" "/org/freedesktop/login1/session/_33"\n',
        },
        _33_Type: { code: 0, stdout: 's "x11"\ns ":10"\ns "active"\n' },
      },
      true,
    );
    try {
      const before = secretsViewSchema.parse(await denied.client.invoke("inf:secrets:view", []));
      expect(before.availability).toBe("uninitialized");
      expect(before.setup).toBe("no-keyring");
      expect(before.keyringPassword).toBe(true);
      expect(before.remoteInitHere).toBeUndefined();

      // Creating the keyring via password succeeds on GNOME Keyring, but MUST NOT initialize native Secrets custody.
      const created = secretsViewSchema.parse(
        await denied.client.invoke("inf:secrets:action", [
          { kind: "unlock", password: { value: "denied-keyring-pass", create: true } },
        ]),
      );
      expect(created.availability).toBe("uninitialized");
      expect(created.setup).toBeUndefined();
      expect(created.remoteInitHere).toBeUndefined();
      expect(await denied.store.read("root")).toEqual({ kind: "absent" });

      const putRefused = secretsViewSchema.parse(
        await denied.client.invoke("inf:secrets:entry", [INPUT]),
      );
      expect(putRefused.availability).toBe("uninitialized");
      expect(putRefused.message).toBe(m.settingsSecretsOnlyThere({ mac: "Headless Linux" }));
      expect(await denied.store.read("root")).toEqual({ kind: "absent" });
      expect(prompters(denied.sess.home)).toEqual([]);
    } finally {
      await denied.client.close();
      await denied.srv.connection.close();
      for (const child of children.splice(0)) child.stdin?.end();
      const oldHome = sessionHome;
      sessionHome = "";
      if (oldHome) await endSession(oldHome);
    }

    // 2. Confirmed console-only SSH session: full joined paired WebSocket -> native keyring create ->
    //    custody init -> approver enrollment -> first secret save -> reopen persistence check.
    const allowed = await pairedNativeRun(
      {
        login1_ListSeats: {
          code: 0,
          stdout: 'a(so) 1 "seat0" "/org/freedesktop/login1/seat/seat0"\n',
        },
        seat0_CanGraphical: { code: 0, stdout: "b false\n" },
        login1_ListSessions: {
          code: 0,
          stdout: 'a(susso) 1 "1" 1000 "sam" "" "/org/freedesktop/login1/session/_31"\n',
        },
        _31_Type: { code: 0, stdout: 's "tty"\ns ""\ns "active"\n' },
      },
      false,
    );
    try {
      const before = secretsViewSchema.parse(await allowed.client.invoke("inf:secrets:view", []));
      expect(before.availability).toBe("uninitialized");
      expect(before.setup).toBe("no-keyring");
      expect(before.keyringPassword).toBe(true);

      const initialized = secretsViewSchema.parse(
        await allowed.client.invoke("inf:secrets:action", [
          { kind: "unlock", password: { value: "headless-keyring-pass", create: true } },
        ]),
      );
      expect(initialized.availability).toBe("available");
      expect(initialized.home).toBeTruthy();
      expect(initialized.setup).toBeUndefined();
      expect(secretService(allowed.sess.env).locked()).toBe("(<false>,)");
      expect((await allowed.store.read("root")).kind).toBe("value");

      // Enroll the paired controlling MacBook Air as an approving device over the real WebSocket.
      const asked = secretsViewSchema.parse(
        await allowed.client.invoke("inf:secrets:action", [
          { kind: "ask-phone", paired: allowed.pairedId },
        ]),
      );
      expect(asked.phones).toEqual([{ paired: allowed.pairedId, state: "waiting" }]);

      const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
        .publicKey.export({ format: "der", type: "spki" })
        .toString("base64");
      await allowed.client.invoke("inf:secrets:enroll", [
        { device: "air-approver", label: "MacBook Air", key },
      ]);
      const approvals = (await allowed.client.invoke("inf:secrets:approvals", [
        { device: "air-approver" },
      ])) as SecretApprovals;
      const pass = approvals.confirmHere?.[0]?.pass ?? "";
      expect(pass).toBeTruthy();
      const confirmed = (await allowed.client.invoke("inf:secrets:enroll-confirm", [
        { pass },
      ])) as SecretEnrollConfirm;
      expect(confirmed).toEqual({ saved: true });

      const enrolledView = (await allowed.client.invoke("inf:secrets:view", [])) as SecretsView;
      expect(enrolledView.devices).toEqual([
        expect.objectContaining({
          device: "air-approver",
          label: "MacBook Air",
          paired: allowed.pairedId,
        }),
      ]);

      // Save the first secret from the paired window now that an approver exists.
      const saved = secretsViewSchema.parse(
        await allowed.client.invoke("inf:secrets:entry", [INPUT]),
      );
      expect(saved.availability).toBe("available");
      expect(saved.entries.map((entry) => entry.label)).toEqual([INPUT.label]);

      // Reopen a fresh ProtectedSecrets against the SAME disposable gnome-keyring-daemon to prove persistence.
      const reopened = await ProtectedSecrets.open({
        dir: allowed.secretsDir,
        custody: allowed.nativeCustody,
        environment: () => hostEnv(),
        initialize: false,
      });
      expect(reopened.availability).toBe("available");
      expect(reopened.authority()?.devices.map((d) => d.device)).toEqual(["air-approver"]);
      expect((await reopened.metadata()).map((entry) => entry.label)).toEqual([INPUT.label]);
      expect(prompters(allowed.sess.home)).toEqual([]);
      for (const file of filesUnder(allowed.sess.home))
        expect(readFileSync(file).includes("headless-keyring-pass")).toBe(false);
    } finally {
      await allowed.client.close();
      await allowed.srv.connection.close();
    }
  });
});
