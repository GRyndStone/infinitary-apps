import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { disposableCustody } from "../../../tests/helpers/disposableCustody";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { RootKeys } from "./custody";
import { openSecretHome } from "./recoveryHome";
import { stageRecovery } from "./recoveryStage";
import {
  SecretVault,
  type VaultRecordMeta,
  type VaultStorage,
  type VaultStorageFactory,
  vaultStorageKey,
} from "./vault";

// Intent: SecretVault delegates persistence through VaultStorage so an
// external authoritative store (Infisical) keeps all secret records without writing
// plaintext or sealed files to local disk values/.
const TOKEN = "tok_invented_external_vault_8K3nP9qW2rX5vZ1m";

function memoryVaultStorage(): {
  storage: VaultStorage;
  records: Map<string, { raw: Buffer; meta?: VaultRecordMeta }>;
  failReads: boolean;
} {
  const records = new Map<string, { raw: Buffer; meta?: VaultRecordMeta }>();
  const state: {
    records: Map<string, { raw: Buffer; meta?: VaultRecordMeta }>;
    failReads: boolean;
    storage: VaultStorage;
  } = {
    records,
    failReads: false,
    storage: {
      hasRecords: async () => (state.failReads ? true : records.size > 0),
      list: async () =>
        state.failReads
          ? { kind: "io-error" as const }
          : {
              kind: "records" as const,
              records: [...records.entries()].map(([key, item]) => ({
                key,
                raw: Buffer.from(item.raw),
              })),
            },
      read: async (key: string) => {
        if (state.failReads) return { kind: "io-error" as const };
        const found = records.get(key);
        return found
          ? { kind: "record" as const, raw: Buffer.from(found.raw) }
          : { kind: "missing" as const };
      },
      write: async (key: string, raw: Buffer, meta?: VaultRecordMeta) => {
        records.set(key, { raw: Buffer.from(raw), ...(meta ? { meta } : {}) });
      },
      remove: async (key: string) => {
        records.delete(key);
      },
    } satisfies VaultStorage,
  };
  return state;
}

describe("SecretVault with external VaultStorage", () => {
  it("stores, reads, updates, inspects, and removes records exclusively through VaultStorage with zero local value files", async () => {
    const dir = scratchDir("secrets-vault-seam-");
    const custody = disposableCustody();
    const keys = await RootKeys.open(custody, { initialize: true, hasRecords: false });
    if (typeof keys === "string") throw new Error(keys);

    const backing = memoryVaultStorage();
    const vault = new SecretVault(dir, keys, () => 4_200, backing.storage);

    expect(await SecretVault.hasRecords(dir, backing.storage)).toBe(false);
    const saved = await vault.put("deploy-key", "Deploy key", Buffer.from(TOKEN), {
      discoverable: true,
      environment: "prod",
    });
    expect(saved).toMatchObject({
      ref: "deploy-key",
      label: "Deploy key",
      version: 1,
      discoverable: true,
      environment: "prod",
      updatedAt: 4_200,
    });
    expect(existsSync(join(dir, "values"))).toBe(false);
    expect(await SecretVault.hasRecords(dir, backing.storage)).toBe(true);

    const storageKey = vaultStorageKey("deploy-key");
    const rawRecord = backing.records.get(storageKey);
    expect(rawRecord).toBeDefined();
    expect(rawRecord?.raw.toString("utf8")).not.toContain(TOKEN);
    expect(rawRecord?.meta).toEqual({
      ref: "deploy-key",
      label: "Deploy key",
      version: 1,
      discoverable: true,
      environment: "prod",
    });

    const opened = await vault.open("deploy-key");
    expect(opened?.value.toString("utf8")).toBe(TOKEN);
    opened?.value.fill(0);

    expect(await vault.list()).toEqual([saved]);
    expect(await vault.recoveryEntries()).toEqual([saved]);
    expect(await vault.inspectEntries(["deploy-key"])).toEqual({ kind: "readable" });
    expect(await vault.inspectEntries(["missing-key"])).toEqual({
      kind: "missing",
      missing: ["missing-key"],
    });

    // Swapping one record under another storage key must fail authentication and never open.
    const swappedKey = vaultStorageKey("other-key");
    backing.records.set(swappedKey, { raw: Buffer.from(rawRecord?.raw ?? "") });
    expect(await vault.open("other-key")).toBeUndefined();
    expect(await vault.inspectFile("other-key")).toMatchObject({ kind: "corrupt" });
    expect(await vault.inspectEntries(["other-key"])).toEqual({
      kind: "unreadable",
      unreadable: ["other-key"],
      missing: [],
    });

    // Backend I/O failure reports io-error and unreadable, never missing or empty.
    backing.failReads = true;
    expect(await SecretVault.hasRecords(dir, backing.storage)).toBe(true);
    expect(await vault.inspectFile("deploy-key")).toEqual({ kind: "io-error" });
    expect(await vault.recoveryEntries()).toBeUndefined();
    backing.failReads = false;

    await vault.remove("deploy-key");
    await vault.remove("other-key");
    expect(await vault.list()).toEqual([]);
    expect(await SecretVault.hasRecords(dir, backing.storage)).toBe(false);
    expect(existsSync(join(dir, "values"))).toBe(false);
    keys.destroy();
  });

  it("stages recovery generations in VaultStorage by generation and cleans them up on dispose before commit", async () => {
    const dir = scratchDir("secrets-stage-seam-");
    const byGeneration = new Map<string, ReturnType<typeof memoryVaultStorage>>();
    const factory: VaultStorageFactory = (_homeDir, generation) => {
      const bucket = generation ?? "root";
      let store = byGeneration.get(bucket);
      if (!store) {
        store = memoryVaultStorage();
        byGeneration.set(bucket, store);
      }
      return store.storage;
    };

    const contents = {
      format: 1 as const,
      createdAt: 1_000,
      sourceHome: "old-home",
      values: [
        {
          ref: "api-key",
          label: "API Key",
          discoverable: true,
          value: Buffer.from(TOKEN).toString("base64"),
        },
      ],
      history: [],
    };

    // Aborted stage before commit removes staged records from VaultStorage.
    const aborted = await stageRecovery(
      dir,
      contents,
      { entries: [], recovered: [] },
      2_000,
      [],
      factory,
    );
    expect(byGeneration.size).toBe(1);
    const [abortedGen, abortedStore] = [...byGeneration.entries()][0] ?? [];
    expect(abortedGen).not.toBe("root");
    expect(abortedStore?.records.size).toBe(1);
    await aborted.dispose();
    expect(abortedStore?.records.size).toBe(0);

    // Committed stage opens via openSecretHome with matching generation and reads from VaultStorage.
    const custody = disposableCustody();
    const committed = await stageRecovery(
      dir,
      contents,
      { entries: [], recovered: [] },
      3_000,
      [],
      factory,
    );
    expect(await committed.commit(custody, { kind: "absent" })).toBe("committed");
    await committed.dispose();

    const home = await openSecretHome(dir, custody);
    expect(typeof home).toBe("object");
    if (typeof home === "string") throw new Error(home);
    expect(home.generation).toBeTruthy();
    const keys = await RootKeys.open(home.custody, { initialize: false, hasRecords: true });
    if (typeof keys === "string") throw new Error(keys);
    const reopened = new SecretVault(home.dir, keys, Date.now, factory(home.dir, home.generation));
    const opened = await reopened.open("api-key");
    expect(opened?.value.toString("utf8")).toBe(TOKEN);
    opened?.value.fill(0);
    // No local values folder was created in the recovered generation directory.
    expect(readdirSync(home.dir)).not.toContain("values");
    keys.destroy();
  });
});
