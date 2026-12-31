import { join } from "node:path";
import type { BuildFlavor } from "@shared/userDataFolders";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InfisicalStandIn,
  seedInfisicalBootstrap,
} from "../../../../tests/helpers/infisicalStandIn";
import { scratchDir } from "../../../../tests/helpers/scratchDirs";
import { canonical, sha256 } from "../custody";
import { ProtectedSecrets } from "../protected";
import {
  discoverInfisicalConfig,
  type InfisicalTargetBinding,
  loadBootstrapCredentials,
  validateInfisicalApiUrl,
  writeInfisicalBinding,
} from "./bootstrap";
import { InfisicalClient } from "./client";
import { prepareInfisicalStore } from "./migration";
import { CUSTODY_SLOT_KEYS, createInfisicalStore, INFISICAL_META_BINDING_KEY } from "./store";

// Intent: Formal verification (bounded check) for Rule 2:
// Every secret custody and vault operation binds strictly to the configured
// Infisical endpoint, project, environment, flavor-scoped folders, allowed
// transport policy, and consent gate; any missing, malformed, mismatched,
// unconsented, redirected, or unreachable binding refuses every read, write,
// and delete with an unavailable error and never accesses another flavor,
// project, environment, or local store.

describe("Formal verification (bounded): fail-closed vault binding", () => {
  let standIn: InfisicalStandIn;

  beforeEach(async () => {
    standIn = new InfisicalStandIn();
    await standIn.start();
  });

  afterEach(async () => {
    await standIn.close();
  });

  it("enforces transport policy exhaustively over HTTPS, Tailscale CGNAT/ULA edges, loopback, LAN, public HTTP, and URL hazards", () => {
    const cases: Array<{ url: string; mode: string; expected: boolean }> = [
      { url: "https://infisical.example.test/api", mode: "https", expected: true },
      { url: "https://100.64.0.10:8088/api", mode: "tailnet-http", expected: true },
      { url: "http://100.64.0.0:8088/api", mode: "tailnet-http", expected: true },
      { url: "http://100.64.0.10:8088/api", mode: "tailnet-http", expected: true },
      { url: "http://100.127.255.255:8088/api", mode: "tailnet-http", expected: true },
      { url: "http://[fd7a:115c:a1e0::1]:8088/api", mode: "tailnet-http", expected: true },
      { url: "http://127.0.0.1:8088/api", mode: "tailnet-http", expected: true },
      { url: "http://[::1]:8088/api", mode: "tailnet-http", expected: true },
      { url: "http://localhost:8088/api", mode: "tailnet-http", expected: true },
      // Boundary & hazard refusals:
      { url: "https://infisical.example.test/api", mode: "unknown-mode", expected: false },
      { url: "http://100.63.255.255:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://100.128.0.0:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://0144.0100.0.1:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://0x64.0x40.0.1:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://127.1:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://1681915905:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://[fd7a:115c:a1e1::1]:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://192.168.1.50:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://10.0.0.5:8088/api", mode: "tailnet-http", expected: false },
      { url: "http://example.test/api", mode: "tailnet-http", expected: false },
      { url: "http://100.64.0.10:8088/api", mode: "https", expected: false },
      { url: "https://user:pass@infisical.example.test/api", mode: "https", expected: false },
      { url: "https://:@infisical.example.test/api", mode: "https", expected: false },
      { url: "https://infisical.example.test/api?foo=bar", mode: "https", expected: false },
      { url: "https://infisical.example.test/api?", mode: "https", expected: false },
      { url: "https://infisical.example.test/api#frag", mode: "https", expected: false },
      { url: "https://infisical.example.test/api#", mode: "https", expected: false },
      { url: "https://infisical.example.test/api/../v1", mode: "https", expected: false },
      { url: "https://infisical.example.test/api/%2e%2e/v1", mode: "https", expected: false },
      { url: "file:///tmp/api", mode: "tailnet-http", expected: false },
      { url: "not-a-url", mode: "https", expected: false },
    ];
    for (const c of cases) {
      expect(validateInfisicalApiUrl(c.url, c.mode).ok, `${c.mode} ${c.url}`).toBe(c.expected);
    }
  });

  it("refuses every single-field mutation of consent records, flavor folders, local bindings, and remote custody/meta bindings", async () => {
    // 1. Every consent field mutation fails closed (including omitted meta.clientId + clientIdPath mismatch).
    const consentMutations: Array<[string, Record<string, unknown>]> = [
      ["approved=false", { approved: false }],
      ["wrong identityId", { identityId: "other-identity" }],
      ["wrong clientId", { clientId: "other-client" }],
      ["wrong apiUrl", { apiUrl: "http://100.64.0.11:8088/api" }],
      ["wrong projectId", { projectId: "other-project" }],
      ["wrong environment", { environment: "staging" }],
      ["wrong gateText", { gateText: "different disclosure text" }],
    ];
    for (const [label, mutation] of consentMutations) {
      const dir = scratchDir("fv-consent-");
      await seedInfisicalBootstrap(dir, standIn, {
        approveConsent: true,
        consentOverrides: mutation,
      });
      expect(await discoverInfisicalConfig(dir, "release"), label).toEqual({
        kind: "failed-closed",
        reason: "consent-required",
      });
    }

    const fileClientDir = scratchDir("fv-consent-file-cid-");
    await seedInfisicalBootstrap(fileClientDir, standIn, {
      approveConsent: true,
      metaOverrides: { clientId: undefined },
      clientIdFileValue: "mismatched-client-id-in-file",
    });
    const fileClientDiscovery = await discoverInfisicalConfig(fileClientDir, "release");
    expect(fileClientDiscovery.kind).toBe("configured");
    if (fileClientDiscovery.kind === "configured") {
      expect(
        await loadBootstrapCredentials(
          fileClientDiscovery.boundary,
          fileClientDiscovery.metaClientId,
          {},
          fileClientDiscovery.expectedConsentClientId,
        ),
      ).toBeUndefined();
    }

    // 2. Every malformed or cross-flavor folder declaration fails closed for both flavors.
    const folderMutations: Array<[string, BuildFlavor, Record<string, unknown>]> = [
      [
        "release missing vault",
        "release",
        {
          folders: {
            root: "/apps/infinitary",
            release: ["/apps/infinitary/release/custody", "/apps/infinitary/release/custody/meta"],
            dev: [
              "/apps/infinitary/dev/custody",
              "/apps/infinitary/dev/custody/meta",
              "/apps/infinitary/dev/vault",
            ],
          },
        },
      ],
      [
        "dev cross-pointed at release",
        "dev",
        {
          folders: {
            root: "/apps/infinitary",
            release: [
              "/apps/infinitary/release/custody",
              "/apps/infinitary/release/custody/meta",
              "/apps/infinitary/release/vault",
            ],
            dev: [
              "/apps/infinitary/release/custody",
              "/apps/infinitary/release/custody/meta",
              "/apps/infinitary/release/vault",
            ],
          },
        },
      ],
      [
        "path traversal in folder",
        "release",
        {
          folders: {
            root: "/apps/infinitary",
            release: [
              "/apps/infinitary/release/../dev/custody",
              "/apps/infinitary/release/custody/meta",
              "/apps/infinitary/release/vault",
            ],
            dev: [
              "/apps/infinitary/dev/custody",
              "/apps/infinitary/dev/custody/meta",
              "/apps/infinitary/dev/vault",
            ],
          },
        },
      ],
    ];
    for (const [label, flavor, metaOverrides] of folderMutations) {
      const dir = scratchDir("fv-folder-");
      await seedInfisicalBootstrap(dir, standIn, { approveConsent: true, metaOverrides });
      expect(await discoverInfisicalConfig(dir, flavor), label).toEqual({
        kind: "failed-closed",
        reason: "invalid-folders",
      });
    }

    // 3. Every single-field drift in local infisical-binding.json fails closed.
    const baseBinding: InfisicalTargetBinding = {
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      flavor: "release",
      custodyPath: "/apps/infinitary/release/custody",
      custodyMetaPath: "/apps/infinitary/release/custody/meta",
      vaultPath: "/apps/infinitary/release/vault",
    };
    const bindingDrifts: Array<[string, Partial<InfisicalTargetBinding>]> = [
      ["apiUrl", { apiUrl: "https://other.example/api" }],
      ["projectId", { projectId: "other-project" }],
      ["environment", { environment: "dev" }],
      ["flavor", { flavor: "dev" }],
      ["custodyPath", { custodyPath: "/apps/infinitary/dev/custody" }],
      ["custodyMetaPath", { custodyMetaPath: "/apps/infinitary/dev/custody/meta" }],
      ["vaultPath", { vaultPath: "/apps/infinitary/dev/vault" }],
    ];
    for (const [field, drift] of bindingDrifts) {
      const dir = scratchDir("fv-local-drift-");
      await seedInfisicalBootstrap(dir, standIn, { approveConsent: true });
      await writeInfisicalBinding(join(dir, "secrets"), {
        ...baseBinding,
        ...drift,
        boundAt: 1_000,
      });
      expect(await discoverInfisicalConfig(dir, "release"), `local drift ${field}`).toEqual({
        kind: "failed-closed",
        reason: "binding-mismatch",
      });
    }

    // 4. Every single-field drift in remote INF_META_BINDING, absent INF_META_BINDING on a bound
    // home, and rootDigest drift all fail closed in prepareInfisicalStore.
    const rootBytes = Buffer.alloc(32, 0x33);
    const rootDigest = sha256(rootBytes);
    const client = new InfisicalClient({
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      loadCredentials: async () => ({
        clientId: standIn.clientId,
        clientSecret: Buffer.from(standIn.clientSecret, "utf8"),
      }),
    });

    const remoteDrifts: Array<[string, Record<string, unknown>]> = [
      ["flavor", { flavor: "dev" }],
      ["projectId", { projectId: "other-project" }],
      ["environment", { environment: "staging" }],
      ["custodyPath", { custodyPath: "/apps/infinitary/dev/custody" }],
      ["custodyMetaPath", { custodyMetaPath: "/apps/infinitary/dev/custody/meta" }],
      ["vaultPath", { vaultPath: "/apps/infinitary/dev/vault" }],
      ["rootDigest", { rootDigest: "b".repeat(64) }],
    ];
    for (const [field, drift] of remoteDrifts) {
      standIn.clearAllSecrets();
      const secretsDir = scratchDir("fv-remote-drift-");
      await writeInfisicalBinding(secretsDir, {
        ...baseBinding,
        rootDigest,
        migratedFrom: "fresh",
        boundAt: 1_000,
      });
      standIn.putStored(
        baseBinding.custodyPath,
        CUSTODY_SLOT_KEYS.root,
        rootBytes.toString("base64"),
      );
      standIn.putStored(
        baseBinding.custodyMetaPath,
        INFISICAL_META_BINDING_KEY,
        canonical({
          format: "infinitary-infisical-meta/1",
          flavor: baseBinding.flavor,
          projectId: baseBinding.projectId,
          environment: baseBinding.environment,
          custodyPath: baseBinding.custodyPath,
          custodyMetaPath: baseBinding.custodyMetaPath,
          vaultPath: baseBinding.vaultPath,
          rootDigest,
          migratedFrom: "fresh",
          updatedAt: 1_000,
          ...drift,
        }),
      );
      expect(
        await prepareInfisicalStore({ secretsDir, client, binding: baseBinding }),
        `remote drift ${field}`,
      ).toBe("unavailable");
    }

    // Bound locally while remote INF_META_BINDING was wiped -> fail closed.
    standIn.clearAllSecrets();
    const wipedDir = scratchDir("fv-remote-meta-absent-");
    await writeInfisicalBinding(wipedDir, {
      ...baseBinding,
      rootDigest,
      migratedFrom: "fresh",
      boundAt: 1_000,
    });
    standIn.putStored(
      baseBinding.custodyPath,
      CUSTODY_SLOT_KEYS.root,
      rootBytes.toString("base64"),
    );
    expect(
      await prepareInfisicalStore({ secretsDir: wipedDir, client, binding: baseBinding }),
    ).toBe("unavailable");
  });

  it("isolates release and dev flavors strictly to their own Infisical folder subtrees", async () => {
    const client = new InfisicalClient({
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      loadCredentials: async () => ({
        clientId: standIn.clientId,
        clientSecret: Buffer.from(standIn.clientSecret, "utf8"),
      }),
    });
    for (const flavor of ["release", "dev"] as const) {
      const dir = scratchDir(`fv-flavor-${flavor}-`);
      const binding: InfisicalTargetBinding = {
        apiUrl: standIn.apiUrl,
        projectId: standIn.projectId,
        environment: standIn.environment,
        flavor,
        custodyPath: `/apps/infinitary/${flavor}/custody`,
        custodyMetaPath: `/apps/infinitary/${flavor}/custody/meta`,
        vaultPath: `/apps/infinitary/${flavor}/vault`,
      };
      const store = createInfisicalStore({ client, binding, secretsDir: dir });
      const owner = await ProtectedSecrets.open({
        dir,
        custody: store.custody,
        vaultStorage: store.vaultStorage,
        prepareStore: (secretsDir) => prepareInfisicalStore({ secretsDir, client, binding }),
        environment: () => ({}),
        initialize: true,
      });
      await owner.putSecret(`secret-${flavor}`, `Secret ${flavor}`, Buffer.from(`val-${flavor}`), {
        discoverable: true,
      });
    }
    expect(standIn.allSecrets("/apps/infinitary/release/vault")).toHaveLength(1);
    expect(standIn.allSecrets("/apps/infinitary/dev/vault")).toHaveLength(1);
    expect(standIn.allSecrets("/apps/infinitary/release/vault")[0]?.secretComment).toContain(
      "release",
    );
    expect(standIn.allSecrets("/apps/infinitary/dev/vault")[0]?.secretComment).toContain("dev");
  });
});
