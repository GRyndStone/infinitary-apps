import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProtectedSecrets } from "@core/secrets/protected";
import { SecretsSettings } from "@core/secrets/settings";
import type { BuildFlavor } from "@shared/userDataFolders";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposableCustody, standInKeyring } from "../../../tests/helpers/disposableCustody";
import { InfisicalStandIn, seedInfisicalBootstrap } from "../../../tests/helpers/infisicalStandIn";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type HostSecrets, nativeSecrets } from "./nativeSecrets";

// Intent: Formal verification (bounded check) for Rule 3:
// Once Infisical is configured or bound for a data folder, no failure mode
// ever falls back to local disk vault storage, platform password stores
// (Keychain, Secret Service, TPM seal, Credential Manager), or plaintext.

type NoFallbackFault =
  | "unconsented-gate"
  | "corrupt-meta"
  | "corrupt-binding"
  | "missing-meta-while-bound"
  | "binding-drift"
  | "invalid-transport"
  | "missing-credential"
  | "insecure-credential-0644"
  | "auth-401"
  | "server-503"
  | "redirect-302"
  | "network-drop";

const ALL_FAULTS: readonly NoFallbackFault[] = [
  "unconsented-gate",
  "corrupt-meta",
  "corrupt-binding",
  "missing-meta-while-bound",
  "binding-drift",
  "invalid-transport",
  "missing-credential",
  "insecure-credential-0644",
  "auth-401",
  "server-503",
  "redirect-302",
  "network-drop",
];

const PLATFORMS = ["linux", "darwin", "win32"] as const;
const FLAVORS: readonly BuildFlavor[] = ["release", "dev"];

describe("Formal verification (bounded): strict no-fallback invariant across all fault modes, platforms, and flavors", () => {
  let standIn: InfisicalStandIn;

  beforeEach(async () => {
    standIn = new InfisicalStandIn();
    await standIn.start();
  });

  afterEach(async () => {
    await standIn.close();
  });

  async function setupFault(dataDir: string, flavor: BuildFlavor, fault: NoFallbackFault) {
    standIn.beforeRequest = undefined;
    switch (fault) {
      case "unconsented-gate":
        await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: false });
        break;
      case "corrupt-meta": {
        const seeded = await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
        await writeFile(seeded.metaPath, "{corrupt json", { mode: 0o600 });
        break;
      }
      case "corrupt-binding": {
        await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
        await mkdir(join(dataDir, "secrets"), { recursive: true, mode: 0o700 });
        await writeFile(join(dataDir, "secrets", "infisical-binding.json"), "{corrupt", {
          mode: 0o600,
        });
        break;
      }
      case "missing-meta-while-bound": {
        await mkdir(join(dataDir, "secrets"), { recursive: true, mode: 0o700 });
        await writeFile(
          join(dataDir, "secrets", "infisical-binding.json"),
          JSON.stringify({
            format: "infinitary-infisical-binding/1",
            apiUrl: standIn.apiUrl,
            projectId: standIn.projectId,
            environment: standIn.environment,
            flavor,
            custodyPath: `/apps/infinitary/${flavor}/custody`,
            custodyMetaPath: `/apps/infinitary/${flavor}/custody/meta`,
            vaultPath: `/apps/infinitary/${flavor}/vault`,
            boundAt: 1_000,
          }),
          { mode: 0o600 },
        );
        break;
      }
      case "binding-drift": {
        await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
        await mkdir(join(dataDir, "secrets"), { recursive: true, mode: 0o700 });
        await writeFile(
          join(dataDir, "secrets", "infisical-binding.json"),
          JSON.stringify({
            format: "infinitary-infisical-binding/1",
            apiUrl: standIn.apiUrl,
            projectId: "different-project-id",
            environment: standIn.environment,
            flavor,
            custodyPath: `/apps/infinitary/${flavor}/custody`,
            custodyMetaPath: `/apps/infinitary/${flavor}/custody/meta`,
            vaultPath: `/apps/infinitary/${flavor}/vault`,
            boundAt: 1_000,
          }),
          { mode: 0o600 },
        );
        break;
      }
      case "invalid-transport":
        await seedInfisicalBootstrap(dataDir, standIn, {
          approveConsent: true,
          apiUrl: "http://192.168.1.99:8088/api",
          transportMode: "tailnet-http",
        });
        break;
      case "missing-credential":
        await seedInfisicalBootstrap(dataDir, standIn, {
          approveConsent: true,
          omitSecretFile: true,
        });
        break;
      case "insecure-credential-0644":
        await seedInfisicalBootstrap(dataDir, standIn, {
          approveConsent: true,
          secretFileMode: 0o644,
        });
        break;
      case "auth-401":
        await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
        standIn.beforeRequest = (req) =>
          req.pathname === "/api/v1/auth/universal-auth/login"
            ? { kind: "status", status: 401 }
            : undefined;
        break;
      case "server-503":
        await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
        standIn.beforeRequest = (req) =>
          req.pathname.startsWith("/api/v4/secrets") ? { kind: "status", status: 503 } : undefined;
        break;
      case "redirect-302":
        await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
        standIn.beforeRequest = () => ({
          kind: "redirect",
          location: "https://redirect.example/api",
        });
        break;
      case "network-drop":
        await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });
        standIn.beforeRequest = () => ({ kind: "drop" });
        break;
    }
  }

  it("refuses every operation with zero legacy custody touches and zero local values/ files across all 72 fault x platform x flavor combinations", async () => {
    let checked = 0;
    for (const fault of ALL_FAULTS) {
      for (const platform of PLATFORMS) {
        for (const flavor of FLAVORS) {
          checked += 1;
          const label = `${fault} | ${platform} | ${flavor}`;
          const dataDir = scratchDir("fv-nofb-");
          const secretsDir = join(dataDir, "secrets");
          await setupFault(dataDir, flavor, fault);

          const legacyCustody = disposableCustody();
          const readSpy = vi.spyOn(legacyCustody, "read");
          const writeSpy = vi.spyOn(legacyCustody, "write");
          const legacyHost: HostSecrets = {
            custody: legacyCustody,
            unlock: vi.fn(async () => true),
            keyringPassword: standInKeyring(legacyCustody, "pw"),
            authentication: { available: async () => true, confirm: async () => true },
          };

          const composed = nativeSecrets(
            {
              platform,
              choice: { kind: "flavor", flavor, dir: dataDir },
              keychainFile: {
                status: async () => "unknown",
                unlock: async () => ({ kind: "failed", message: "unused" }),
              },
            },
            {
              darwin: () => legacyHost,
              linux: () => legacyHost,
              win32: () => legacyHost,
            },
          );
          expect(composed, label).toBeDefined();
          if (!composed) continue;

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

          const view = await settings.view();
          expect(view.availability, label).toBe("unavailable");

          const putAttempt = await settings.put({
            label: "Should never fall back",
            value: "never-write-locally-1234",
            environment: "",
            expectedVersion: 0,
            expectedRevision: null,
          });
          expect(putAttempt.availability, label).toBe("unavailable");
          expect(putAttempt.saved, label).toBeUndefined();

          const owner = await settings.ready(true);
          expect(owner?.protected.availability, label).toBe("unavailable");
          expect(await owner?.protected.list(), label).toEqual([]);
          expect(await owner?.protected.metadata(), label).toEqual([]);
          expect(await owner?.protected.forgetSecret("anything"), label).toBe(false);
          expect(await composed.keyringPassword?.offered(), label).toBe(false);

          // Strict no-fallback invariants:
          expect(readSpy, label).not.toHaveBeenCalled();
          expect(writeSpy, label).not.toHaveBeenCalled();
          expect(existsSync(join(secretsDir, "values")), label).toBe(false);

          await rm(dataDir, { recursive: true, force: true });
        }
      }
    }
    expect(checked).toBe(72);
  });

  it("never falls back to legacy custody or local values/ when faults strike mid-session after healthy Infisical binding", async () => {
    const midSessionFaults = [
      "server-503",
      "auth-401",
      "redirect-302",
      "network-drop",
      "consent-revoked",
      "binding-mutated",
      "binding-deleted",
      "binding-root-digest-mutated",
    ] as const;

    for (const fault of midSessionFaults) {
      standIn.clearAllSecrets();
      standIn.requests.length = 0;
      standIn.beforeRequest = undefined;
      const dataDir = scratchDir("fv-nofb-mid-");
      const secretsDir = join(dataDir, "secrets");
      const bindingPath = join(secretsDir, "infisical-binding.json");
      const seeded = await seedInfisicalBootstrap(dataDir, standIn, { approveConsent: true });

      const legacyCustody = disposableCustody();
      const readSpy = vi.spyOn(legacyCustody, "read");
      const writeSpy = vi.spyOn(legacyCustody, "write");
      const legacyHost: HostSecrets = {
        custody: legacyCustody,
        unlock: vi.fn(async () => true),
        keyringPassword: standInKeyring(legacyCustody, "pw"),
        authentication: { available: async () => true, confirm: async () => true },
      };

      const composed = nativeSecrets(
        {
          platform: "linux",
          choice: { kind: "flavor", flavor: "release", dir: dataDir },
          keychainFile: {
            status: async () => "unknown",
            unlock: async () => ({ kind: "failed", message: "unused" }),
          },
        },
        { darwin: () => legacyHost, linux: () => legacyHost, win32: () => legacyHost },
      );
      if (!composed) throw new Error("expected composed secrets");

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

      // Establish healthy bound state with one secret stored in Infisical.
      const first = await settings.put({
        label: "Bound key",
        value: "bound-secret-val",
        environment: "prod",
        expectedVersion: 0,
        expectedRevision: null,
      });
      expect(first.availability, fault).toBe("available");
      expect(first.saved?.version, fault).toBe(1);
      readSpy.mockClear();
      writeSpy.mockClear();

      const writesBefore = standIn.requests.filter(
        (r) =>
          r.pathname.startsWith("/api/v4/secrets") &&
          (r.method === "POST" || r.method === "PATCH" || r.method === "DELETE"),
      ).length;
      const requestsBefore = standIn.requests.length;

      // Inject mid-session fault WITHOUT calling composed.prepareStore() again.
      if (fault === "server-503") {
        standIn.beforeRequest = (req) =>
          req.pathname.startsWith("/api/v4/secrets") ? { kind: "status", status: 503 } : undefined;
      } else if (fault === "auth-401") {
        standIn.expireAllTokens();
        standIn.beforeRequest = (req) =>
          req.pathname === "/api/v1/auth/universal-auth/login"
            ? { kind: "status", status: 401 }
            : undefined;
      } else if (fault === "redirect-302") {
        standIn.beforeRequest = () => ({
          kind: "redirect",
          location: "https://redirect.example/api",
        });
      } else if (fault === "network-drop") {
        standIn.beforeRequest = () => ({ kind: "drop" });
      } else if (fault === "consent-revoked") {
        await rm(seeded.consentPath, { force: true });
      } else if (fault === "binding-mutated") {
        await writeFile(
          bindingPath,
          JSON.stringify({
            format: "infinitary-infisical-binding/1",
            apiUrl: standIn.apiUrl,
            projectId: "tampered-project-id",
            environment: standIn.environment,
            flavor: "release",
            custodyPath: "/apps/infinitary/release/custody",
            custodyMetaPath: "/apps/infinitary/release/custody/meta",
            vaultPath: "/apps/infinitary/release/vault",
            boundAt: 1_000,
          }),
          { mode: 0o600 },
        );
      } else if (fault === "binding-deleted") {
        await rm(bindingPath, { force: true });
      } else {
        await writeFile(
          bindingPath,
          JSON.stringify({
            format: "infinitary-infisical-binding/1",
            apiUrl: standIn.apiUrl,
            projectId: standIn.projectId,
            environment: standIn.environment,
            flavor: "release",
            custodyPath: "/apps/infinitary/release/custody",
            custodyMetaPath: "/apps/infinitary/release/custody/meta",
            vaultPath: "/apps/infinitary/release/vault",
            rootDigest: "0".repeat(64),
            boundAt: 1_000,
          }),
          { mode: 0o600 },
        );
      }

      // Live operations must fail closed IMMEDIATELY without any manual prepareStore() call.
      const nextPut = await settings.put({
        label: "Post-fault key",
        value: "must-not-write-locally",
        environment: "",
        expectedVersion: 0,
        expectedRevision: null,
      });
      expect(nextPut.saved, fault).toBeUndefined();
      expect(nextPut.availability, fault).toBe("unavailable");
      expect(await composed.custody.read("root"), fault).toEqual({ kind: "unavailable" });
      expect((await settings.view()).availability, fault).toBe("unavailable");

      // No Infisical secret mutations occur after the fault; consent/binding drift makes zero HTTP calls.
      const writesAfter = standIn.requests.filter(
        (r) =>
          r.pathname.startsWith("/api/v4/secrets") &&
          (r.method === "POST" || r.method === "PATCH" || r.method === "DELETE"),
      ).length;
      expect(writesAfter, fault).toBe(writesBefore);
      if (
        fault === "consent-revoked" ||
        fault === "binding-mutated" ||
        fault === "binding-deleted"
      ) {
        expect(standIn.requests.length, fault).toBe(requestsBefore);
      }

      expect(await composed.keyringPassword?.offered(), fault).toBe(false);
      expect(readSpy, fault).not.toHaveBeenCalled();
      expect(writeSpy, fault).not.toHaveBeenCalled();
      expect(existsSync(join(secretsDir, "values")), fault).toBe(false);

      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
