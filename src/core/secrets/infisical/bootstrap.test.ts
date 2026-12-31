import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  InfisicalStandIn,
  seedInfisicalBootstrap,
} from "../../../../tests/helpers/infisicalStandIn";
import { scratchDir } from "../../../../tests/helpers/scratchDirs";
import {
  bindingsMatch,
  discoverInfisicalConfig,
  loadBootstrapCredentials,
  readInfisicalBinding,
  readInfisicalLoadCredential,
  validateInfisicalApiUrl,
  writeInfisicalBinding,
} from "./bootstrap";

// Intent: Fail-closed bootstrap discovery, transport validation,
// flavor folder isolation, consent gate enforcement, and credential hygiene.

describe("Infisical bootstrap & binding", () => {
  it("validates HTTPS and tailnet-http / loopback HTTP strictly and rejects public HTTP, bogus transport modes, or URL hazards", () => {
    expect(validateInfisicalApiUrl("https://vault.example.test/api", "https")).toEqual({
      ok: true,
      apiUrl: "https://vault.example.test/api",
    });
    expect(validateInfisicalApiUrl("http://100.64.0.10:8088/api/", "tailnet-http")).toEqual({
      ok: true,
      apiUrl: "http://100.64.0.10:8088/api",
    });
    expect(validateInfisicalApiUrl("http://100.64.0.0:8088/api", "tailnet-http")).toMatchObject({
      ok: true,
    });
    expect(
      validateInfisicalApiUrl("http://100.127.255.255:8088/api", "tailnet-http"),
    ).toMatchObject({
      ok: true,
    });
    expect(validateInfisicalApiUrl("http://127.0.0.1:8088/api", "tailnet-http")).toMatchObject({
      ok: true,
    });
    expect(
      validateInfisicalApiUrl("http://[fd7a:115c:a1e0::1]:8088/api", "tailnet-http"),
    ).toMatchObject({
      ok: true,
    });

    // Reject unknown transport modes, non-tailnet HTTP, octal/hex/short IPv4, credentials, queries, and traversal.
    expect(validateInfisicalApiUrl("https://vault.example.test/api", "bogus").ok).toBe(false);
    expect(validateInfisicalApiUrl("http://100.64.0.10:8088/api", "https").ok).toBe(false);
    expect(validateInfisicalApiUrl("http://100.63.255.255:8088/api", "tailnet-http").ok).toBe(
      false,
    );
    expect(validateInfisicalApiUrl("http://100.128.0.0:8088/api", "tailnet-http").ok).toBe(false);
    expect(validateInfisicalApiUrl("http://0144.0100.0.1:8088/api", "tailnet-http").ok).toBe(false);
    expect(validateInfisicalApiUrl("http://0x64.0x40.0.1:8088/api", "tailnet-http").ok).toBe(false);
    expect(validateInfisicalApiUrl("http://127.1:8088/api", "tailnet-http").ok).toBe(false);
    expect(validateInfisicalApiUrl("http://2130706433:8088/api", "tailnet-http").ok).toBe(false);
    expect(validateInfisicalApiUrl("http://192.168.1.10:8088/api", "tailnet-http").ok).toBe(false);
    expect(validateInfisicalApiUrl("http://vault.example.test/api", "tailnet-http").ok).toBe(false);
    expect(
      validateInfisicalApiUrl("http://user:pass@100.64.0.10:8088/api", "tailnet-http").ok,
    ).toBe(false);
    expect(validateInfisicalApiUrl("https://:@vault.example.test/api", "https").ok).toBe(false);
    expect(validateInfisicalApiUrl("https://vault.example.test/api?", "https").ok).toBe(false);
    expect(validateInfisicalApiUrl("https://vault.example.test/api#", "https").ok).toBe(false);
    expect(validateInfisicalApiUrl("https://vault.example.test/api/../other", "https").ok).toBe(
      false,
    );
    expect(validateInfisicalApiUrl("file:///etc/passwd", "tailnet-http").ok).toBe(false);
  });

  it("returns none when neither bootstrap metadata nor local binding exists", async () => {
    const dir = scratchDir("infisical-boot-none-");
    expect(await discoverInfisicalConfig(dir, "release")).toEqual({ kind: "none" });
  });

  it("fails closed when consentGateRequired or legacy scr353GateRequired lacks matching consent, is whitespace-only, conflicts, or clientIdPath mismatches consent", async () => {
    const dir = scratchDir("infisical-boot-gate-");
    const standIn = new InfisicalStandIn();
    await standIn.start();
    try {
      // Generic consentGateRequired field fails closed without consent.
      await seedInfisicalBootstrap(dir, standIn, { approveConsent: false });
      const gated = await discoverInfisicalConfig(dir, "release");
      expect(gated).toEqual({ kind: "failed-closed", reason: "consent-required" });
      // Unconsented bootstrap must not emit systemd LoadCredential either.
      expect(await readInfisicalLoadCredential(dir, "release")).toBeUndefined();

      // Legacy scr353GateRequired field is parsed identically so existing metadata stays fail-closed until consented.
      await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: false,
        scr353GateRequired: "Legacy gate notice requiring operator consent.",
      });
      expect(await discoverInfisicalConfig(dir, "release")).toEqual({
        kind: "failed-closed",
        reason: "consent-required",
      });

      await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: true,
        scr353GateRequired: "Legacy gate notice requiring operator consent.",
      });
      expect((await discoverInfisicalConfig(dir, "release")).kind).toBe("configured");

      // Conflicting non-empty gate texts in consentGateRequired and scr353GateRequired fail closed as corrupt-meta.
      await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: true,
        consentGateRequired: "Generic gate text",
        scr353GateRequired: "Different legacy gate text",
      });
      expect(await discoverInfisicalConfig(dir, "release")).toEqual({
        kind: "failed-closed",
        reason: "corrupt-meta",
      });

      // Whitespace-only gate string fails closed as corrupt-meta instead of disabling the gate.
      await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: false,
        consentGateRequired: "   ",
      });
      expect(await discoverInfisicalConfig(dir, "release")).toEqual({
        kind: "failed-closed",
        reason: "corrupt-meta",
      });

      // Matching explicit consent unlocks configuration bound to release folders.
      const seeded = await seedInfisicalBootstrap(dir, standIn, { approveConsent: true });
      const ready = await discoverInfisicalConfig(dir, "release");
      expect(ready.kind).toBe("configured");
      if (ready.kind !== "configured") throw new Error("expected configured");
      expect(ready.binding).toMatchObject({
        apiUrl: standIn.apiUrl,
        projectId: standIn.projectId,
        environment: standIn.environment,
        flavor: "release",
        custodyPath: "/apps/infinitary/release/custody",
        custodyMetaPath: "/apps/infinitary/release/custody/meta",
        vaultPath: "/apps/infinitary/release/vault",
      });
      expect(await readInfisicalLoadCredential(dir, "release")).toEqual({
        name: "infisical-client-secret",
        path: seeded.credentialPath,
      });

      // Omitted inline meta.clientId still enforces consent.clientId against clientIdPath.
      await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: true,
        metaOverrides: { clientId: undefined },
        clientIdFileValue: "different-file-client-id",
      });
      const fromFileOnly = await discoverInfisicalConfig(dir, "release");
      expect(fromFileOnly.kind).toBe("configured");
      if (fromFileOnly.kind !== "configured") throw new Error("expected configured");
      expect(
        await loadBootstrapCredentials(
          fromFileOnly.boundary,
          fromFileOnly.metaClientId,
          {},
          fromFileOnly.expectedConsentClientId,
        ),
      ).toBeUndefined();

      // Mismatched consent fails closed.
      await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: true,
        consentOverrides: { clientId: "different-client-id" },
      });
      expect(await discoverInfisicalConfig(dir, "release")).toEqual({
        kind: "failed-closed",
        reason: "consent-required",
      });
    } finally {
      await standIn.close();
    }
  });

  it("scopes bootstrap discovery strictly to each flavor's own dataDir and resolves dev folders cleanly", async () => {
    const appData = scratchDir("infisical-boot-dev-");
    const releaseDir = join(appData, "infinitary");
    const devDir = join(appData, "infinitary-dev");
    await mkdir(releaseDir, { recursive: true, mode: 0o700 });
    await mkdir(devDir, { recursive: true, mode: 0o700 });
    const standIn = new InfisicalStandIn();
    await standIn.start();
    try {
      await seedInfisicalBootstrap(releaseDir, standIn, { approveConsent: false });
      // Unconfigured dev folder stays isolated and does not inherit release's bootstrap.
      expect(await discoverInfisicalConfig(devDir, "dev")).toEqual({ kind: "none" });

      // Explicitly provisioned dev folder binds strictly to /apps/infinitary/dev/*.
      await seedInfisicalBootstrap(devDir, standIn, { approveConsent: true });
      const config = await discoverInfisicalConfig(devDir, "dev");
      expect(config.kind).toBe("configured");
      if (config.kind !== "configured") throw new Error("expected configured");
      expect(config.binding.flavor).toBe("dev");
      expect(config.binding.custodyPath).toBe("/apps/infinitary/dev/custody");
      expect(config.binding.custodyMetaPath).toBe("/apps/infinitary/dev/custody/meta");
      expect(config.binding.vaultPath).toBe("/apps/infinitary/dev/vault");
    } finally {
      await standIn.close();
    }
  });

  it("prefers systemd CREDENTIALS_DIRECTORY over file path and rejects insecure permissions, symlinks, or unsafe LoadCredential values", async () => {
    const dir = scratchDir("infisical-boot-creds-");
    const credsDir = scratchDir("infisical-systemd-creds-");
    const standIn = new InfisicalStandIn();
    await standIn.start();
    try {
      const seeded = await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: true,
        secretFileMode: 0o600,
      });
      const config = await discoverInfisicalConfig(dir, "release");
      if (config.kind !== "configured") throw new Error("expected configured");

      // Systemd LoadCredential directory takes precedence.
      await writeFile(join(credsDir, "infisical-client-secret"), "systemd-loaded-secret\n", {
        mode: 0o400,
      });
      const viaSystemd = await loadBootstrapCredentials(
        config.boundary,
        config.metaClientId,
        { CREDENTIALS_DIRECTORY: credsDir },
        config.expectedConsentClientId,
      );
      expect(viaSystemd?.clientId).toBe(standIn.clientId);
      expect(viaSystemd?.clientSecret.toString("utf8")).toBe("systemd-loaded-secret");
      viaSystemd?.clientSecret.fill(0);

      // Direct file load works with 0600 permissions.
      const viaFile = await loadBootstrapCredentials(
        config.boundary,
        config.metaClientId,
        {},
        config.expectedConsentClientId,
      );
      expect(viaFile?.clientSecret.toString("utf8")).toBe(standIn.clientSecret);
      viaFile?.clientSecret.fill(0);

      // Group/world-readable secret file (0644) is rejected for both load and LoadCredential emission.
      await chmod(seeded.credentialPath, 0o644);
      expect(
        await loadBootstrapCredentials(config.boundary, config.metaClientId, {}),
      ).toBeUndefined();
      expect(await readInfisicalLoadCredential(dir, "release")).toBeUndefined();
      await chmod(seeded.credentialPath, 0o600);

      // Insecure clientIdPath (0644) fails closed even when metaClientId is present.
      await chmod(seeded.clientIdPath, 0o644);
      expect(
        await loadBootstrapCredentials(config.boundary, config.metaClientId, {}),
      ).toBeUndefined();
      await chmod(seeded.clientIdPath, 0o600);

      // Symlink credential path is rejected.
      const target = join(dir, "real-secret");
      await writeFile(target, standIn.clientSecret, { mode: 0o600 });
      const link = join(dir, "link-secret");
      await symlink(target, link);
      expect(
        await loadBootstrapCredentials(
          { ...config.boundary, credentialPath: link },
          config.metaClientId,
          {},
        ),
      ).toBeUndefined();

      // Unsafe systemd credentialName ("..") or trailing backslash path is rejected.
      await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: true,
        metaOverrides: {
          bootstrapBoundary: {
            mode: "systemd-user-load-credential",
            credentialName: "..",
            credentialPath: seeded.credentialPath,
          },
        },
      });
      expect(await readInfisicalLoadCredential(dir, "release")).toBeUndefined();
    } finally {
      await standIn.close();
    }
  });

  it("fails closed when a local binding file is corrupt, symlinked, or drifts from bootstrap config", async () => {
    const dir = scratchDir("infisical-boot-drift-");
    const secretsDir = join(dir, "secrets");
    const standIn = new InfisicalStandIn();
    await standIn.start();
    try {
      await seedInfisicalBootstrap(dir, standIn, { approveConsent: true });
      const config = await discoverInfisicalConfig(dir, "release");
      if (config.kind !== "configured") throw new Error("expected configured");

      await writeInfisicalBinding(secretsDir, {
        ...config.binding,
        boundAt: 1_000,
      });
      const read = await readInfisicalBinding(secretsDir);
      expect(read.kind).toBe("bound");
      if (read.kind === "bound") {
        expect(bindingsMatch(read.binding, config.binding)).toBe(true);
      }

      // Drift on projectId fails closed.
      await writeInfisicalBinding(secretsDir, {
        ...config.binding,
        projectId: "other-project-id",
        boundAt: 1_000,
      });
      expect(await discoverInfisicalConfig(dir, "release")).toEqual({
        kind: "failed-closed",
        reason: "binding-mismatch",
      });

      // Corrupt binding JSON fails closed even if bootstrap is valid.
      await writeFile(join(secretsDir, "infisical-binding.json"), "{corrupt", { mode: 0o600 });
      expect(await discoverInfisicalConfig(dir, "release")).toEqual({
        kind: "failed-closed",
        reason: "corrupt-binding",
      });
    } finally {
      await standIn.close();
    }
  });
});
