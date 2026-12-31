import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { disposableCustody } from "../../../../tests/helpers/disposableCustody";
import {
  InfisicalStandIn,
  type StandInFault,
  type StandInRequest,
} from "../../../../tests/helpers/infisicalStandIn";
import { scratchDir } from "../../../../tests/helpers/scratchDirs";
import { RootKeys } from "../custody";
import { ProtectedSecrets } from "../protected";
import { openSecretHome } from "../recoveryHome";
import { stageRecovery } from "../recoveryStage";
import { SecretVault } from "../vault";
import { type InfisicalTargetBinding, readInfisicalBinding } from "./bootstrap";
import { InfisicalClient } from "./client";
import { prepareInfisicalStore } from "./migration";
import { CUSTODY_SLOT_KEYS, createInfisicalStore, INFISICAL_META_BINDING_KEY } from "./store";

// Intent: Formal verification (bounded check) for Rule 1:
// Migrating an existing local secret store to Infisical never drops, alters, or
// orphans any existing secret value, custody slot, or metadata, and never marks
// migration complete or switches reads to Infisical unless every present custody
// slot and every existing sealed vault record has been written to Infisical and
// verified byte-for-byte on readback; an interrupted or failed migration leaves
// the local source intact and safe to retry or reconcile.

const SECRETS = [
  { ref: "alpha-key", label: "Alpha key", value: "val_alpha_001_${KEEP}", discoverable: true },
  { ref: "beta-key", label: "Beta key", value: "  val_beta_002\nline2  ", discoverable: false },
  { ref: "gamma-key", label: "Gamma key", value: "val_gamma_003", discoverable: true },
] as const;

type FaultKind =
  | "auth-401"
  | "vault-write-1-503"
  | "vault-write-2-503"
  | "vault-readback-2-corrupt"
  | "authority-head-write-503"
  | "authority-head-readback-corrupt"
  | "task-uses-head-write-503"
  | "root-write-503"
  | "root-readback-corrupt"
  | "meta-write-503"
  | "meta-readback-corrupt";

const ALL_FAULTS: readonly FaultKind[] = [
  "auth-401",
  "vault-write-1-503",
  "vault-write-2-503",
  "vault-readback-2-corrupt",
  "authority-head-write-503",
  "authority-head-readback-corrupt",
  "task-uses-head-write-503",
  "root-write-503",
  "root-readback-corrupt",
  "meta-write-503",
  "meta-readback-corrupt",
];

function makeFaultInjector(kind: FaultKind): (req: StandInRequest) => StandInFault | undefined {
  let vaultWrites = 0;
  let vaultReads = 0;
  let rootWritten = false;
  let metaWritten = false;
  return (req) => {
    const bodyPath = typeof req.body?.secretPath === "string" ? req.body.secretPath : "";
    const queryPath = req.query.secretPath ?? "";
    const isVault = bodyPath.endsWith("/vault") || queryPath.endsWith("/vault");
    const isCustody = bodyPath.endsWith("/custody") || queryPath.endsWith("/custody");
    const isMeta = bodyPath.endsWith("/custody/meta") || queryPath.endsWith("/custody/meta");
    const secretName = req.pathname.startsWith("/api/v4/secrets/")
      ? decodeURIComponent(req.pathname.slice("/api/v4/secrets/".length))
      : "";

    if (kind === "auth-401" && req.pathname === "/api/v1/auth/universal-auth/login") {
      return { kind: "status", status: 401 };
    }
    if (
      kind === "vault-write-1-503" &&
      isVault &&
      (req.method === "POST" || req.method === "PATCH")
    ) {
      vaultWrites += 1;
      if (vaultWrites >= 1) return { kind: "status", status: 503 };
    }
    if (kind === "vault-write-2-503" && isVault && req.method === "POST") {
      vaultWrites += 1;
      if (vaultWrites === 2) return { kind: "status", status: 503 };
    }
    if (kind === "vault-readback-2-corrupt" && isVault && req.method === "GET" && secretName) {
      vaultReads += 1;
      if (vaultReads === 2) return { kind: "override-value", secretValue: "Y29ycnVwdGVk" };
    }
    if (
      kind === "authority-head-write-503" &&
      isCustody &&
      secretName === CUSTODY_SLOT_KEYS["authority-head"] &&
      (req.method === "POST" || req.method === "PATCH")
    ) {
      return { kind: "status", status: 503 };
    }
    if (
      kind === "authority-head-readback-corrupt" &&
      isCustody &&
      secretName === CUSTODY_SLOT_KEYS["authority-head"] &&
      req.method === "GET"
    ) {
      return { kind: "override-value", secretValue: "Y29ycnVwdGVk" };
    }
    if (
      kind === "task-uses-head-write-503" &&
      isCustody &&
      secretName === CUSTODY_SLOT_KEYS["task-uses-head"] &&
      (req.method === "POST" || req.method === "PATCH")
    ) {
      return { kind: "status", status: 503 };
    }
    if (
      kind === "root-write-503" &&
      isCustody &&
      secretName === CUSTODY_SLOT_KEYS.root &&
      (req.method === "POST" || req.method === "PATCH")
    ) {
      return { kind: "status", status: 503 };
    }
    if (kind === "root-readback-corrupt" && secretName === CUSTODY_SLOT_KEYS.root) {
      if (req.method === "POST" || req.method === "PATCH") {
        rootWritten = true;
        return undefined;
      }
      if (rootWritten && req.method === "GET") {
        return { kind: "override-value", secretValue: "Y29ycnVwdGVk" };
      }
    }
    if (
      kind === "meta-write-503" &&
      isMeta &&
      secretName === INFISICAL_META_BINDING_KEY &&
      (req.method === "POST" || req.method === "PATCH")
    ) {
      return { kind: "status", status: 503 };
    }
    if (kind === "meta-readback-corrupt" && secretName === INFISICAL_META_BINDING_KEY) {
      if (req.method === "POST" || req.method === "PATCH") {
        metaWritten = true;
        return undefined;
      }
      if (metaWritten && req.method === "GET") {
        return { kind: "override-value", secretValue: '{"corrupt":true}' };
      }
    }
    return undefined;
  };
}

describe("Formal verification (bounded): secret migration safety", () => {
  let standIn: InfisicalStandIn;
  let binding: InfisicalTargetBinding;

  beforeEach(async () => {
    standIn = new InfisicalStandIn();
    await standIn.start();
    binding = {
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      flavor: "release",
      custodyPath: "/apps/infinitary/release/custody",
      custodyMetaPath: "/apps/infinitary/release/custody/meta",
      vaultPath: "/apps/infinitary/release/vault",
    };
  });

  afterEach(async () => {
    await standIn.close();
  });

  function makeClient() {
    return new InfisicalClient({
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      loadCredentials: async () => ({
        clientId: standIn.clientId,
        clientSecret: Buffer.from(standIn.clientSecret, "utf8"),
      }),
    });
  }

  async function seedLocalLegacyHome() {
    const secretsDir = scratchDir("fv-migrate-legacy-");
    const legacyCustody = disposableCustody();
    const owner = await ProtectedSecrets.open({
      dir: secretsDir,
      custody: legacyCustody,
      authentication: { available: async () => true, confirm: async () => true },
      environment: () => ({}),
      initialize: true,
    });
    for (const s of SECRETS) {
      await owner.putSecret(s.ref, s.label, Buffer.from(s.value, "utf8"), {
        discoverable: s.discoverable,
      });
    }
    const proposal = owner.proposeAuthority({
      rules: [{ id: "r1", effect: "never", secret: "alpha-key" }],
      devices: [],
    });
    if (!proposal) throw new Error("expected proposal");
    const proof = await owner.confirmAuthority(proposal.digest, Date.now() + 60_000, "rule");
    await owner.saveAuthority(proposal.authority, proof);
    // Also populate task-uses-head to verify all secondary custody slots migrate.
    await legacyCustody.write("task-uses-head", Buffer.from("a".repeat(64), "utf8"));
    return { secretsDir, legacyCustody };
  }

  it("handles every single fault point across the migration pipeline without data loss and converges on retry", async () => {
    for (const fault of ALL_FAULTS) {
      standIn.clearAllSecrets();
      const { secretsDir, legacyCustody } = await seedLocalLegacyHome();
      const valuesDir = join(secretsDir, "values");
      const filesBefore = readdirSync(valuesDir).sort();
      const snapshotsBefore = filesBefore.map((f) => readFileSync(join(valuesDir, f), "utf8"));

      standIn.beforeRequest = makeFaultInjector(fault);

      const client1 = makeClient();
      const first = await prepareInfisicalStore({
        secretsDir,
        client: client1,
        binding,
        legacyCustody,
      });
      expect(first, `fault=${fault}`).toBe("unavailable");
      expect(await readInfisicalBinding(secretsDir), `fault=${fault}`).toEqual({ kind: "absent" });
      expect(readdirSync(valuesDir).sort(), `fault=${fault}`).toEqual(filesBefore);
      expect(
        filesBefore.map((f) => readFileSync(join(valuesDir, f), "utf8")),
        `fault=${fault}`,
      ).toEqual(snapshotsBefore);

      // Clear fault and retry -> must converge cleanly to ready with 100% of secrets & custody slots preserved.
      standIn.beforeRequest = undefined;
      const client2 = makeClient();
      const retry = await prepareInfisicalStore({
        secretsDir,
        client: client2,
        binding,
        legacyCustody,
      });
      expect(retry, `retry after fault=${fault}`).toBe("ready");
      expect((await readInfisicalBinding(secretsDir)).kind, `bound after fault=${fault}`).toBe(
        "bound",
      );
      expect(
        standIn.getStored(binding.custodyPath, CUSTODY_SLOT_KEYS["task-uses-head"])?.secretValue,
        `task-uses-head migrated after fault=${fault}`,
      ).toBe(Buffer.from("a".repeat(64), "utf8").toString("base64"));

      // Wipe legacy custody to verify Infisical alone serves every migrated secret & rule.
      legacyCustody.state = "unavailable";
      legacyCustody.slots.clear();
      const store = createInfisicalStore({ client: client2, binding, secretsDir });
      const reopened = await ProtectedSecrets.open({
        dir: secretsDir,
        custody: store.custody,
        vaultStorage: store.vaultStorage,
        environment: () => ({}),
      });
      expect(reopened.availability, `reopened after fault=${fault}`).toBe("available");
      expect(reopened.authority()?.rules, `rules after fault=${fault}`).toEqual([
        { id: "r1", effect: "never", secret: "alpha-key" },
      ]);
      const home = await openSecretHome(secretsDir, store.custody);
      if (typeof home === "string") throw new Error(home);
      const keys = await RootKeys.open(home.custody, { initialize: false, hasRecords: true });
      if (typeof keys === "string") throw new Error(keys);
      const vault = new SecretVault(
        home.dir,
        keys,
        Date.now,
        store.vaultStorage(home.dir, home.generation),
      );
      for (const s of SECRETS) {
        const opened = await vault.open(s.ref);
        expect(opened?.value.toString("utf8"), `value ${s.ref} after fault=${fault}`).toBe(s.value);
        opened?.value.fill(0);
      }
      keys.destroy();
    }
  });

  it("migrates recovered-generation homes, refuses corrupt/conflicting homes, survives binding deletion without rollback, and allows headless fresh installs", async () => {
    // 1. Recovered generation local home migrates cleanly under its generation prefix.
    standIn.clearAllSecrets();
    const recoveredDir = scratchDir("fv-migrate-recovered-");
    const recoveredCustody = disposableCustody();
    const stage = await stageRecovery(
      recoveredDir,
      {
        format: 1,
        createdAt: 1_000,
        sourceHome: "prior-home",
        values: SECRETS.map((s) => ({
          ref: s.ref,
          label: s.label,
          discoverable: s.discoverable,
          value: Buffer.from(s.value, "utf8").toString("base64"),
        })),
        history: [],
      },
      { entries: [], recovered: [] },
      2_000,
    );
    expect(await stage.commit(recoveredCustody, { kind: "absent" })).toBe("committed");
    await stage.dispose();

    const client = makeClient();
    expect(
      await prepareInfisicalStore({
        secretsDir: recoveredDir,
        client,
        binding,
        legacyCustody: recoveredCustody,
      }),
    ).toBe("ready");
    recoveredCustody.slots.clear();
    const store = createInfisicalStore({ client, binding, secretsDir: recoveredDir });
    const home = await openSecretHome(recoveredDir, store.custody);
    if (typeof home === "string") throw new Error(home);
    expect(home.generation).toBeTruthy();
    const keys = await RootKeys.open(home.custody, { initialize: false, hasRecords: true });
    if (typeof keys === "string") throw new Error(keys);
    const vault = new SecretVault(
      home.dir,
      keys,
      Date.now,
      store.vaultStorage(home.dir, home.generation),
    );
    for (const s of SECRETS) {
      const opened = await vault.open(s.ref);
      expect(opened?.value.toString("utf8")).toBe(s.value);
      opened?.value.fill(0);
    }
    keys.destroy();

    // 2. Corrupt local file beside valid files aborts migration without writing root or binding.
    standIn.clearAllSecrets();
    const corruptHome = await seedLocalLegacyHome();
    const [firstFile] = readdirSync(join(corruptHome.secretsDir, "values"));
    writeFileSync(join(corruptHome.secretsDir, "values", firstFile as string), "{tampered");
    expect(
      await prepareInfisicalStore({
        secretsDir: corruptHome.secretsDir,
        client,
        binding,
        legacyCustody: corruptHome.legacyCustody,
      }),
    ).toBe("unavailable");
    expect(standIn.allSecrets(binding.custodyPath)).toHaveLength(0);
    expect(await readInfisicalBinding(corruptHome.secretsDir)).toEqual({ kind: "absent" });

    // 3. Conflicting pre-existing different remote root fails closed without overwriting remote root.
    standIn.clearAllSecrets();
    const conflictHome = await seedLocalLegacyHome();
    const remoteRootB64 = Buffer.alloc(32, 0xaa).toString("base64");
    standIn.putStored(binding.custodyPath, CUSTODY_SLOT_KEYS.root, remoteRootB64);
    expect(
      await prepareInfisicalStore({
        secretsDir: conflictHome.secretsDir,
        client,
        binding,
        legacyCustody: conflictHome.legacyCustody,
      }),
    ).toBe("unavailable");
    expect(standIn.getStored(binding.custodyPath, CUSTODY_SLOT_KEYS.root)?.secretValue).toBe(
      remoteRootB64,
    );
    expect(await readInfisicalBinding(conflictHome.secretsDir)).toEqual({ kind: "absent" });

    // 4. Deleting infisical-binding.json after post-migration mutations never replays stale local files.
    standIn.clearAllSecrets();
    const postHome = await seedLocalLegacyHome();
    expect(
      await prepareInfisicalStore({
        secretsDir: postHome.secretsDir,
        client,
        binding,
        legacyCustody: postHome.legacyCustody,
      }),
    ).toBe("ready");
    const postStore = createInfisicalStore({ client, binding, secretsDir: postHome.secretsDir });
    const postOwner = await ProtectedSecrets.open({
      dir: postHome.secretsDir,
      custody: postStore.custody,
      vaultStorage: postStore.vaultStorage,
      authentication: { available: async () => true, confirm: async () => true },
      environment: () => ({}),
    });
    await postOwner.putSecret("alpha-key", "Alpha key", Buffer.from("rotated-v2"), {
      discoverable: true,
    });
    await rm(join(postHome.secretsDir, "infisical-binding.json"), { force: true });
    expect(
      await prepareInfisicalStore({
        secretsDir: postHome.secretsDir,
        client,
        binding,
        legacyCustody: postHome.legacyCustody,
      }),
    ).toBe("ready");
    const afterRebind = await ProtectedSecrets.open({
      dir: postHome.secretsDir,
      custody: postStore.custody,
      vaultStorage: postStore.vaultStorage,
      environment: () => ({}),
    });
    expect(afterRebind.availability).toBe("available");
    expect((await afterRebind.metadata()).find((e) => e.ref === "alpha-key")?.version).toBe(2);

    // 5. Headless fresh install with unavailable legacy custody and empty secrets/ succeeds.
    standIn.clearAllSecrets();
    const headlessDir = scratchDir("fv-migrate-headless-");
    const unavailableLegacy = disposableCustody();
    unavailableLegacy.state = "unavailable";
    expect(
      await prepareInfisicalStore({
        secretsDir: headlessDir,
        client,
        binding,
        legacyCustody: unavailableLegacy,
      }),
    ).toBe("ready");
  });
});
