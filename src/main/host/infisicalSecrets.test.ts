import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { bootUnit } from "@core/helper/background";
import { setRunAgentAtLogin, startRunAgent } from "@core/helper/runAgent";
import { ProtectedSecrets } from "@core/secrets/protected";
import { SecretsSettings } from "@core/secrets/settings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposableCustody, standInKeyring } from "../../../tests/helpers/disposableCustody";
import { InfisicalStandIn, seedInfisicalBootstrap } from "../../../tests/helpers/infisicalStandIn";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { clearPasswordStore, passwordStoreCustodies } from "../reset/outside";
import { runStartAtBoot } from "../startAtBoot";
import { prepareInfisicalResetCustody } from "./infisicalSecrets";
import { type HostSecrets, nativeSecrets } from "./nativeSecrets";

// Intent: Host-level Infisical default store selection, zero fallback
// to native custody/local files when Infisical is configured or bound, runtime
// consent revocation enforcement, systemd LoadCredential wiring (including `%`
// escaping round-trip), and full Reset Infinitary cleanup across custody/vault/meta.

describe("Host Infisical secret store composition", () => {
  let standIn: InfisicalStandIn;

  beforeEach(async () => {
    standIn = new InfisicalStandIn();
    await standIn.start();
  });

  afterEach(async () => {
    await standIn.close();
  });

  function spyLegacyHost() {
    const custody = disposableCustody();
    const sealStateSpy = vi.fn(() => "device" as const);
    const sealSetupSpy = vi.fn(async () => undefined);
    const sealRecoverSpy = vi.fn(async () => "unavailable" as const);
    custody.seal = {
      state: sealStateSpy,
      setup: sealSetupSpy,
      recover: sealRecoverSpy,
    };
    const readSpy = vi.spyOn(custody, "read");
    const writeSpy = vi.spyOn(custody, "write");
    const keyring = standInKeyring(custody, "legacy-pw");
    const unlockSpy = vi.fn(async () => {
      custody.state = "open";
      return true;
    });
    const host: HostSecrets = {
      custody,
      unlock: unlockSpy,
      keyringPassword: keyring,
      authentication: { available: async () => true, confirm: async () => true },
      screen: async () => false,
      screenState: async () => "no",
    };
    return {
      custody,
      host,
      readSpy,
      writeSpy,
      unlockSpy,
      sealStateSpy,
      sealSetupSpy,
      sealRecoverSpy,
    };
  }

  it("selects Infisical automatically when bootstrap metadata exists and fails closed without falling back to seal or legacy custody", async () => {
    const dataDir = scratchDir("host-infisical-gated-");
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: false });
    const legacy = spyLegacyHost();

    const composed = nativeSecrets(
      {
        platform: "linux",
        choice: { kind: "flavor", flavor: "release", dir: dataDir },
        keychainFile: {
          status: async () => "unknown",
          unlock: async () => ({ kind: "failed", message: "no" }),
        },
      },
      {
        darwin: () => legacy.host,
        linux: () => legacy.host,
        win32: () => legacy.host,
      },
    );
    expect(composed).toBeDefined();
    if (!composed) throw new Error("expected composed secrets");

    // Pre-resolve seal calls must never touch legacy TPM seal before confirming legacy mode.
    expect(composed.custody.seal?.state()).toBeUndefined();
    expect(await composed.custody.seal?.setup?.(true)).toBeUndefined();
    expect(legacy.sealStateSpy).not.toHaveBeenCalled();
    expect(legacy.sealSetupSpy).not.toHaveBeenCalled();

    const owner = await ProtectedSecrets.open({
      dir: join(dataDir, "secrets"),
      custody: composed.custody,
      prepareStore: composed.prepareStore,
      vaultStorage: composed.vaultStorage,
      authentication: composed.authentication,
      environment: () => ({}),
      initialize: true,
    });
    expect(owner.availability).toBe("unavailable");
    expect(standIn.loginCount).toBe(0);
    expect(legacy.readSpy).not.toHaveBeenCalled();
    expect(legacy.writeSpy).not.toHaveBeenCalled();
    expect(existsSync(join(dataDir, "secrets", "values"))).toBe(false);
    expect(await composed.keyringPassword?.offered()).toBe(false);
  });

  it("routes saves/reads through Infisical once consented, unlocks legacy only for migration, and fails closed on runtime consent revocation", async () => {
    const dataDir = scratchDir("host-infisical-migrate-");
    const secretsDir = join(dataDir, "secrets");
    const legacy = spyLegacyHost();

    // Pre-seed a local secret under legacy custody, then lock legacy custody.
    const preOwner = await ProtectedSecrets.open({
      dir: secretsDir,
      custody: legacy.custody,
      authentication: legacy.host.authentication,
      environment: () => ({}),
      initialize: true,
    });
    await preOwner.putSecret("legacy-token", "Legacy token", Buffer.from("legacy-val-99"), {
      discoverable: true,
    });
    legacy.custody.state = "locked";
    legacy.readSpy.mockClear();
    legacy.writeSpy.mockClear();

    const seeded = await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });

    const composed = nativeSecrets(
      {
        platform: "linux",
        choice: { kind: "flavor", flavor: "release", dir: dataDir },
        keychainFile: {
          status: async () => "unknown",
          unlock: async () => ({ kind: "failed", message: "no" }),
        },
      },
      {
        darwin: () => legacy.host,
        linux: () => legacy.host,
        win32: () => legacy.host,
      },
    );
    if (!composed) throw new Error("expected composed host secrets");

    const settings = new SecretsSettings({
      open: (initialize) =>
        ProtectedSecrets.open({
          dir: secretsDir,
          custody: composed.custody,
          prepareStore: composed.prepareStore,
          vaultStorage: composed.vaultStorage,
          authentication: composed.authentication,
          environment: () => ({}),
          initialize,
        }),
      unlock: composed.unlock,
      keyringPassword: composed.keyringPassword,
      screen: composed.screen,
      screenState: composed.screenState,
      raise: () => {},
      withdraw: () => {},
      changed: () => {},
    });

    const lockedView = await settings.view();
    expect(lockedView.availability).toBe("locked");
    expect(lockedView.keyringPassword).toBe(true);

    const unlockedView = await settings.action({
      kind: "unlock",
      password: { value: "legacy-pw", create: false },
    });
    expect(unlockedView.availability).toBe("available");
    expect(unlockedView.entries.map((e) => e.ref)).toEqual(["legacy-token"]);
    expect(legacy.writeSpy).not.toHaveBeenCalled();

    standIn.beforeRequest = () => ({ kind: "status", status: 503 });
    expect(await composed.keyringPassword?.offered()).toBe(false);
    standIn.beforeRequest = undefined;

    const saved = await settings.put({
      label: "Post-migration key",
      value: "post-migration-secret-value",
      environment: "",
      expectedVersion: 0,
      expectedRevision: null,
    });
    expect(saved.saved?.version).toBe(1);
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(2);
    expect(legacy.writeSpy).not.toHaveBeenCalled();

    // Revoking consent file mid-process causes the next prepareStore / reopen to fail closed.
    await rm(seeded.consentPath, { force: true });
    expect(await composed.prepareStore?.(secretsDir)).toBe("unavailable");
  });

  it("emits systemd LoadCredential in bootUnit/runStartAtBoot and preserves `%` escaping across setRunAgentAtLogin rewrites", async () => {
    const unitWithCred = bootUnit({
      launcher: { executable: "/usr/bin/infinitary", args: [] },
      env: {},
      loadCredentials: [
        {
          name: "infisical-client-secret",
          path: "/home/tester/.config/infinitary/secrets-bootstrap/infisical-client-secret",
        },
      ],
    });
    expect(unitWithCred).toContain(
      "LoadCredential=infisical-client-secret:/home/tester/.config/infinitary/secrets-bootstrap/infisical-client-secret",
    );

    const unitWithoutCred = bootUnit({
      launcher: { executable: "/usr/bin/infinitary", args: [] },
      env: {},
    });
    expect(unitWithoutCred).not.toContain("LoadCredential=");

    const root = scratchDir("host-infisical-boot%unit-");
    const dataDir = join(root, "data");
    const unitsDir = join(root, "units");
    const seeded = await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });

    const written = await runStartAtBoot(
      { off: false },
      {
        platform: "linux",
        user: "tester",
        uid: 1000,
        homeDir: root,
        unitsDir,
        daemonsDir: join(root, "daemons"),
        label: "infinitary-run",
        launcher: { executable: "/usr/bin/infinitary", args: [] },
        dataDir,
        env: {},
        cwd: root,
        systemctl: async () => ({ ok: true, output: "" }),
        loginctl: async () => ({ ok: true, output: "yes\n" }),
        launchctl: null,
      },
    );
    expect(written.code).toBe(0);
    const unitPath = join(unitsDir, "infinitary-run.service");
    const escapedPath = seeded.credentialPath.replace(/%/g, "%%");
    expect(readFileSync(unitPath, "utf8")).toContain(
      `LoadCredential=infisical-client-secret:${escapedPath}`,
    );

    // Rewriting via setRunAgentAtLogin must NOT double `%%` into `%%%%`.
    const runContext = {
      unitsDir,
      label: "infinitary-run",
      launcher: { executable: "/usr/bin/infinitary", args: [] },
      dataDir,
      homeDir: root,
      configHome: root,
      uid: 1000,
      env: {},
      systemctl: async () => ({ ok: true, output: "" }),
    };
    await setRunAgentAtLogin(runContext, true);
    await setRunAgentAtLogin(runContext, true);
    expect(readFileSync(unitPath, "utf8")).toContain(
      `LoadCredential=infisical-client-secret:${escapedPath}`,
    );
    expect(readFileSync(unitPath, "utf8")).not.toContain("%%%%");

    // startRunAgent also refreshes LoadCredential from bootstrap metadata cleanly.
    await startRunAgent(runContext);
    expect(readFileSync(unitPath, "utf8")).toContain(
      `LoadCredential=infisical-client-secret:${escapedPath}`,
    );
  });

  it("clears Infisical custody slots, vault records, and binding metadata on Reset even after dataDir is deleted", async () => {
    const dataDir = scratchDir("host-infisical-reset-");
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
    standIn.putStored(
      "/apps/infinitary/release/custody",
      "INF_CUSTODY_ROOT",
      Buffer.alloc(32, 7).toString("base64"),
    );
    standIn.putStored(
      "/apps/infinitary/release/custody",
      "INF_CUSTODY_AUTHORITY_HEAD",
      Buffer.from("{}").toString("base64"),
    );
    standIn.putStored(
      "/apps/infinitary/release/custody/meta",
      "INF_META_BINDING",
      JSON.stringify({ format: "infinitary-infisical-meta/1" }),
    );
    standIn.putStored(
      "/apps/infinitary/release/vault",
      `INF_V1_${"a".repeat(32)}`,
      Buffer.from("sealed").toString("base64"),
    );

    // Pre-resolve reset custody before deleting dataDir (matching finishResetAtStart order).
    const preResolved = await prepareInfisicalResetCustody(dataDir, "release");
    expect(preResolved).toBeDefined();
    await rm(dataDir, { recursive: true, force: true });

    try {
      const custodies = passwordStoreCustodies({
        platform: "linux",
        flavor: "release",
        dataDir,
        includeNative: false,
        preResolvedInfisical: preResolved?.custody,
      });
      expect(custodies).toBeDefined();
      expect(await clearPasswordStore(custodies)).toBe(true);
    } finally {
      preResolved?.dispose();
    }
    expect(standIn.allSecrets("/apps/infinitary/release/custody")).toHaveLength(0);
    expect(standIn.allSecrets("/apps/infinitary/release/custody/meta")).toHaveLength(0);
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(0);
  });
});
