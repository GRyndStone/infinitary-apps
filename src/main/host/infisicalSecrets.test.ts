import { existsSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bootUnit } from "@core/helper/background";
import { refreshRunAgentUnit, setRunAgentAtLogin, startRunAgent } from "@core/helper/runAgent";
import { writeInfisicalBinding } from "@core/secrets/infisical/bootstrap";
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

    // Live re-checks reuse the cached InfisicalClient while config/consent match (no extra login).
    expect(standIn.loginCount).toBe(1);

    // Revoking consent mid-session fails live settings.put() and custody.read("root") closed
    // IMMEDIATELY without manually calling composed.prepareStore(), with zero Infisical requests
    // and zero legacy custody fallback.
    legacy.readSpy.mockClear();
    legacy.writeSpy.mockClear();
    const requestsBeforeRevoke = standIn.requests.length;
    await rm(seeded.consentPath, { force: true });

    const afterRevokePut = await settings.put({
      label: "After revoke key",
      value: "must-never-store",
      environment: "",
      expectedVersion: 0,
      expectedRevision: null,
    });
    expect(afterRevokePut.saved).toBeUndefined();
    expect(afterRevokePut.availability).toBe("unavailable");
    expect(await composed.custody.read("root")).toEqual({ kind: "unavailable" });
    expect(standIn.requests.length).toBe(requestsBeforeRevoke);
    expect(legacy.readSpy).not.toHaveBeenCalled();
    expect(legacy.writeSpy).not.toHaveBeenCalled();
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(2);
  });

  it("fails closed immediately mid-session on infisical-binding.json mutation without manual prepareStore", async () => {
    const dataDir = scratchDir("host-infisical-binding-drift-");
    const secretsDir = join(dataDir, "secrets");
    const legacy = spyLegacyHost();
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });

    const composed = nativeSecrets(
      {
        platform: "linux",
        choice: { kind: "flavor", flavor: "release", dir: dataDir },
        keychainFile: {
          status: async () => "unknown",
          unlock: async () => ({ kind: "failed", message: "no" }),
        },
      },
      { darwin: () => legacy.host, linux: () => legacy.host, win32: () => legacy.host },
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
      raise: () => {},
      withdraw: () => {},
      changed: () => {},
    });

    const first = await settings.put({
      label: "Initial key",
      value: "initial-value",
      environment: "",
      expectedVersion: 0,
      expectedRevision: null,
    });
    expect(first.availability).toBe("available");
    expect(first.saved?.version).toBe(1);
    expect(standIn.loginCount).toBe(1);

    // Mutate infisical-binding.json mid-session without calling prepareStore().
    legacy.readSpy.mockClear();
    legacy.writeSpy.mockClear();
    const requestsBeforeDrift = standIn.requests.length;
    await writeFile(
      join(secretsDir, "infisical-binding.json"),
      JSON.stringify({
        format: "infinitary-infisical-binding/1",
        apiUrl: standIn.apiUrl,
        projectId: "drifted-project-id",
        environment: standIn.environment,
        flavor: "release",
        custodyPath: "/apps/infinitary/release/custody",
        custodyMetaPath: "/apps/infinitary/release/custody/meta",
        vaultPath: "/apps/infinitary/release/vault",
        boundAt: 1_000,
      }),
      { mode: 0o600 },
    );

    const driftedPut = await settings.put({
      label: "After drift key",
      value: "must-never-store",
      environment: "",
      expectedVersion: 0,
      expectedRevision: null,
    });
    expect(driftedPut.saved).toBeUndefined();
    expect(driftedPut.availability).toBe("unavailable");
    expect(await composed.custody.read("root")).toEqual({ kind: "unavailable" });
    expect(standIn.requests.length).toBe(requestsBeforeDrift);
    expect(legacy.readSpy).not.toHaveBeenCalled();
    expect(legacy.writeSpy).not.toHaveBeenCalled();
    expect(existsSync(join(secretsDir, "values"))).toBe(false);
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

  it("emits LoadCredential for bound dev installs, fresh setRunAgentAtLogin before startRunAgent, and removes it on consent revocation", async () => {
    const root = scratchDir("host-infisical-dev-unit-");
    const dataDir = join(root, "data");
    const unitsDir = join(root, "units");
    const seeded = await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });

    // Bind the data folder explicitly to flavor="dev" so defaulting to "release" would fail binding-mismatch.
    await writeInfisicalBinding(join(dataDir, "secrets"), {
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      flavor: "dev",
      custodyPath: "/apps/infinitary/dev/custody",
      custodyMetaPath: "/apps/infinitary/dev/custody/meta",
      vaultPath: "/apps/infinitary/dev/vault",
      boundAt: 1_000,
    });

    const unitPath = join(unitsDir, "infinitary-dev-run.service");
    const expectedLine = `LoadCredential=infisical-client-secret:${seeded.credentialPath}`;
    const devRunContext = {
      unitsDir,
      label: "infinitary-dev-run",
      flavor: "dev" as const,
      launcher: { executable: "/usr/bin/infinitary", args: [] },
      dataDir,
      homeDir: root,
      configHome: root,
      uid: 1000,
      env: {},
      systemctl: async () => ({ ok: true, output: "" }),
    };

    // 1. Fresh setRunAgentAtLogin BEFORE startRunAgent or start-at-boot emits LoadCredential for dev flavor.
    await setRunAgentAtLogin(devRunContext, true);
    expect(readFileSync(unitPath, "utf8")).toContain(expectedLine);

    // 2. runStartAtBoot with flavor="dev" emits LoadCredential cleanly.
    const written = await runStartAtBoot(
      { off: false },
      {
        platform: "linux",
        user: "tester",
        uid: 1000,
        homeDir: root,
        unitsDir,
        daemonsDir: join(root, "daemons"),
        label: "infinitary-dev-run",
        flavor: "dev",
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
    expect(readFileSync(unitPath, "utf8")).toContain(expectedLine);

    // 3. Revoking consent removes LoadCredential on refreshRunAgentUnit (never resurrected from old unit).
    await rm(seeded.consentPath, { force: true });
    expect(await refreshRunAgentUnit(devRunContext)).toBe(true);
    expect(readFileSync(unitPath, "utf8")).not.toContain("LoadCredential=");

    // 4. Re-approving restores LoadCredential on startRunAgent; revoking again removes it on startRunAgent.
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
    await startRunAgent(devRunContext);
    expect(readFileSync(unitPath, "utf8")).toContain(expectedLine);

    await rm(seeded.consentPath, { force: true });
    await startRunAgent(devRunContext);
    expect(readFileSync(unitPath, "utf8")).not.toContain("LoadCredential=");

    // 5. Re-approving restores LoadCredential on setRunAgentAtLogin; revoking removes it on setRunAgentAtLogin.
    await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
    await setRunAgentAtLogin(devRunContext, true);
    expect(readFileSync(unitPath, "utf8")).toContain(expectedLine);

    await rm(seeded.consentPath, { force: true });
    await setRunAgentAtLogin(devRunContext, true);
    expect(readFileSync(unitPath, "utf8")).not.toContain("LoadCredential=");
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
