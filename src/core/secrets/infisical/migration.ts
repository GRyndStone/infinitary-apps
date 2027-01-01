import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type CustodySlot, RootKeys, type SecretCustody } from "../custody";
import { hasSecretHomeRecords, openSecretHome, rootIdentityDigest } from "../recoveryHome";
import { FileVaultStorage, SecretVault, type VaultEntry, vaultStorageKey } from "../vault";
import {
  bindingsMatch,
  type InfisicalTargetBinding,
  readInfisicalBinding,
  writeInfisicalBinding,
} from "./bootstrap";
import type { InfisicalClient } from "./client";
import {
  CUSTODY_SLOT_KEYS,
  custodySlotComment,
  decodeStrictBase64,
  formatVaultComment,
  isInfisicalVaultKey,
  readRemoteMetaBinding,
  vaultSecretKey,
  writeRemoteMetaBinding,
  writeVerifiedInfisicalSecret,
} from "./store";

/**
 * Verified, idempotent migration from a pre-existing local Secrets home (local
 * `values/*.json` + native custody) into Infisical.
 *
 * Invariants:
 * - Never marks migration complete (`INF_META_BINDING` + `infisical-binding.json`)
 *   until every present local vault record and custody slot has been written to
 *   Infisical and verified byte-for-byte on readback.
 * - Never drops, alters, or silently skips any corrupt or unreadable local file.
 * - Never overwrites a conflicting remote Infisical home or replays stale local
 *   files over an already-completed Infisical home (`INF_META_BINDING` matched).
 * - Once bound, never reads legacy custody or local `values/` again.
 */

export type StorePreparationResult = "ready" | "locked" | "unavailable" | "lost";

export type PrepareInfisicalStoreOptions = {
  secretsDir: string;
  client: InfisicalClient;
  binding: InfisicalTargetBinding;
  legacyCustody?: SecretCustody;
  now?: () => number;
};

const inFlight = new Map<string, Promise<StorePreparationResult>>();

export function prepareInfisicalStore(
  options: PrepareInfisicalStoreOptions,
): Promise<StorePreparationResult> {
  const key = `${options.secretsDir}\0${options.binding.flavor}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const run = prepareSerialized(options).finally(() => {
    if (inFlight.get(key) === run) inFlight.delete(key);
  });
  inFlight.set(key, run);
  return run;
}

/** True if local `values/` or `recovered/<uuid>/values/` holds any sealed vault files. */
async function hasLocalVaultFiles(secretsDir: string): Promise<boolean> {
  if (await new FileVaultStorage(secretsDir).hasRecords()) return true;
  try {
    const names = await readdir(join(secretsDir, "recovered"));
    for (const name of names) {
      if (
        z.uuid().safeParse(name).success &&
        (await new FileVaultStorage(join(secretsDir, "recovered", name)).hasRecords())
      ) {
        return true;
      }
    }
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

async function prepareSerialized(
  options: PrepareInfisicalStoreOptions,
): Promise<StorePreparationResult> {
  const { secretsDir, client, binding, legacyCustody } = options;
  const now = options.now ?? Date.now;

  const localBinding = await readInfisicalBinding(secretsDir);
  if (localBinding.kind === "corrupt") return "unavailable";
  if (localBinding.kind === "bound" && !bindingsMatch(localBinding.binding, binding)) {
    return "unavailable";
  }

  const remoteMeta = await readRemoteMetaBinding(client, binding);
  if (remoteMeta.kind === "unavailable" || remoteMeta.kind === "mismatch") {
    return "unavailable";
  }

  const remoteRootRead = await client.getSecret(binding.custodyPath, CUSTODY_SLOT_KEYS.root);
  if (remoteRootRead.kind === "unavailable") return "unavailable";

  let remoteRootDigest: string | undefined;
  if (remoteRootRead.kind === "value") {
    const remoteBytes = decodeStrictBase64(remoteRootRead.secret.secretValue);
    if (!remoteBytes) return "unavailable";
    remoteRootDigest = rootIdentityDigest(remoteBytes);
    remoteBytes.fill(0);
    if (!remoteRootDigest) return "unavailable";
  }

  if (localBinding.kind === "bound") {
    // A bound home requires matching remote binding metadata; absent metadata means wiped or drifted store.
    if (remoteMeta.kind !== "matched") return "unavailable";
    if (
      localBinding.binding.rootDigest !== undefined &&
      localBinding.binding.rootDigest !== remoteMeta.meta.rootDigest
    ) {
      return "unavailable";
    }
    if (remoteRootDigest !== undefined && remoteRootDigest !== remoteMeta.meta.rootDigest) {
      return "unavailable";
    }
    return "ready";
  }

  // Unbound locally: inspect Infisical state before deciding whether to re-bind, resume, adopt, or migrate.
  const localVaultPresent = await hasLocalVaultFiles(secretsDir);

  if (remoteRootRead.kind === "value" && remoteRootDigest) {
    if (remoteMeta.kind === "matched") {
      if (remoteMeta.meta.rootDigest !== remoteRootDigest) return "unavailable";

      // Infisical already holds a completed home for this exact binding. Never replay
      // stale local values or authority heads over live Infisical state.
      if (localVaultPresent) {
        const legacyRoot = legacyCustody
          ? await legacyCustody.read("root").catch(() => ({ kind: "unavailable" as const }))
          : { kind: "absent" as const };
        try {
          if (legacyRoot.kind === "locked") return "locked";
          if (legacyRoot.kind !== "value") return "unavailable";
          const legacyDigest = rootIdentityDigest(legacyRoot.bytes);
          if (!legacyDigest || legacyDigest !== remoteRootDigest) return "unavailable";
        } finally {
          if (legacyRoot.kind === "value") legacyRoot.bytes.fill(0);
        }
      }

      await writeInfisicalBinding(secretsDir, {
        ...binding,
        rootDigest: remoteRootDigest,
        migratedFrom: remoteMeta.meta.migratedFrom,
        boundAt: now(),
      });
      return "ready";
    }

    // Remote root exists without INF_META_BINDING: either crash-interrupted migration or unmanaged remote root.
    const legacyRoot = legacyCustody
      ? await legacyCustody.read("root").catch(() => ({ kind: "unavailable" as const }))
      : { kind: "absent" as const };
    try {
      if (legacyRoot.kind === "locked") return "locked";
      if (legacyRoot.kind === "value") {
        const legacyDigest = rootIdentityDigest(legacyRoot.bytes);
        if (!legacyDigest || legacyDigest !== remoteRootDigest) return "unavailable";
        return await migrateLocalHomeToInfisical({
          secretsDir,
          client,
          binding,
          legacyCustody: legacyCustody as SecretCustody,
          rawRootBytes: legacyRoot.bytes,
          rootDigest: legacyDigest,
          now,
        });
      }
      if (localVaultPresent || (await hasSecretHomeRecords(secretsDir))) return "unavailable";
      if (legacyRoot.kind === "unavailable") return "unavailable";

      const wroteMeta = await writeRemoteMetaBinding(client, binding, {
        rootDigest: remoteRootDigest,
        migratedFrom: "existing-remote",
        now: now(),
      });
      if (wroteMeta !== "stored") return "unavailable";
      await writeInfisicalBinding(secretsDir, {
        ...binding,
        rootDigest: remoteRootDigest,
        migratedFrom: "existing-remote",
        boundAt: now(),
      });
      return "ready";
    } catch {
      return "unavailable";
    } finally {
      if (legacyRoot.kind === "value") legacyRoot.bytes.fill(0);
    }
  }

  // Remote root is absent: remote metadata without a root is an inconsistent store.
  if (remoteMeta.kind !== "absent") return "unavailable";

  const hasLocalRecords = localVaultPresent || (await hasSecretHomeRecords(secretsDir));
  const legacyRoot = legacyCustody
    ? await legacyCustody.read("root").catch(() => ({ kind: "unavailable" as const }))
    : { kind: "absent" as const };

  try {
    if (legacyRoot.kind === "locked") return "locked";
    if (legacyRoot.kind === "value") {
      const legacyDigest = rootIdentityDigest(legacyRoot.bytes);
      if (!legacyDigest) return "unavailable";
      return await migrateLocalHomeToInfisical({
        secretsDir,
        client,
        binding,
        legacyCustody: legacyCustody as SecretCustody,
        rawRootBytes: legacyRoot.bytes,
        rootDigest: legacyDigest,
        now,
      });
    }
    if (hasLocalRecords) {
      return legacyRoot.kind === "absent" ? "lost" : "unavailable";
    }

    // Fresh empty install (including headless Linux with no GNOME Keyring or TPM).
    const vaultList = await client.listSecrets(binding.vaultPath);
    if (vaultList.kind !== "ok") return "unavailable";
    if (vaultList.secrets.some((item) => isInfisicalVaultKey(item.secretKey))) {
      return "lost";
    }
    return "ready";
  } catch {
    return "unavailable";
  } finally {
    if (legacyRoot.kind === "value") legacyRoot.bytes.fill(0);
  }
}

async function migrateLocalHomeToInfisical(input: {
  secretsDir: string;
  client: InfisicalClient;
  binding: InfisicalTargetBinding;
  legacyCustody: SecretCustody;
  rawRootBytes: Buffer;
  rootDigest: string;
  now: () => number;
}): Promise<StorePreparationResult> {
  const { secretsDir, client, binding, legacyCustody, rawRootBytes, rootDigest, now } = input;
  const home = await openSecretHome(secretsDir, legacyCustody);
  if (typeof home === "string") return home;

  const keys = await RootKeys.open(home.custody, { initialize: false, hasRecords: true });
  if (typeof keys === "string") return keys === "uninitialized" ? "lost" : keys;

  try {
    const fileStorage = new FileVaultStorage(home.dir);
    const listedRaw = await fileStorage.list();
    if (listedRaw.kind !== "records") return "unavailable";
    const rawByKey = new Map(listedRaw.records.map((item) => [item.key, item.raw]));

    // Read through an in-memory snapshot of `listedRaw` so local files are read once and
    // verified identically to the exact bytes staged to Infisical.
    const snapshotStorage = {
      hasRecords: async () => listedRaw.records.length > 0,
      list: async () => listedRaw,
      read: async (key: string) => {
        const raw = rawByKey.get(key);
        return raw ? { kind: "record" as const, raw } : { kind: "missing" as const };
      },
      write: async () => {
        throw new Error("Migration snapshot is read-only.");
      },
      remove: async () => {
        throw new Error("Migration snapshot is read-only.");
      },
    };
    const localVault = new SecretVault(home.dir, keys, now, snapshotStorage);
    const entries = await localVault.recoveryEntries();
    if (!entries || entries.length !== listedRaw.records.length) return "unavailable";

    const verifiedRecords: Array<{ key: string; raw: Buffer; entry: VaultEntry }> = [];
    for (const entry of entries) {
      const key = vaultStorageKey(entry.ref);
      const raw = rawByKey.get(key);
      if (!raw) return "unavailable";
      const opened = await localVault.open(entry.ref);
      if (!opened) return "unavailable";
      const revisionMatches = opened.entry.revision === entry.revision;
      opened.value.fill(0);
      if (!revisionMatches) return "unavailable";
      verifiedRecords.push({ key, raw, entry });
    }

    for (const { key, raw, entry } of verifiedRecords) {
      const secretName = vaultSecretKey(key, home.generation);
      const wrote = await writeVerifiedInfisicalSecret(
        client,
        binding.vaultPath,
        secretName,
        raw.toString("base64"),
        formatVaultComment({
          ref: entry.ref,
          label: entry.label,
          version: entry.version,
          discoverable: entry.discoverable,
          ...(entry.environment !== undefined ? { environment: entry.environment } : {}),
          ...(entry.forProgram === true ? { forProgram: true as const } : {}),
          ...(entry.consumer !== undefined ? { consumer: entry.consumer } : {}),
        }),
      );
      if (wrote !== "stored") return "unavailable";
    }

    // Recovered homes embed authority-head inside the root envelope; base homes store it separately.
    const secondarySlots: CustodySlot[] = home.generation
      ? ["task-uses-head"]
      : ["authority-head", "task-uses-head"];
    for (const slot of secondarySlots) {
      const slotRead = await legacyCustody
        .read(slot)
        .catch(() => ({ kind: "unavailable" as const }));
      if (slotRead.kind === "locked") return "locked";
      if (slotRead.kind === "unavailable") return "unavailable";
      if (slotRead.kind === "value") {
        try {
          const wrote = await writeVerifiedInfisicalSecret(
            client,
            binding.custodyPath,
            CUSTODY_SLOT_KEYS[slot],
            slotRead.bytes.toString("base64"),
            custodySlotComment(binding.flavor, slot),
          );
          if (wrote !== "stored") return "unavailable";
        } finally {
          slotRead.bytes.fill(0);
        }
      }
    }

    const wroteRoot = await writeVerifiedInfisicalSecret(
      client,
      binding.custodyPath,
      CUSTODY_SLOT_KEYS.root,
      rawRootBytes.toString("base64"),
      custodySlotComment(binding.flavor, "root"),
    );
    if (wroteRoot !== "stored") return "unavailable";

    const wroteMeta = await writeRemoteMetaBinding(client, binding, {
      rootDigest,
      migratedFrom: "local",
      now: now(),
    });
    if (wroteMeta !== "stored") return "unavailable";

    await writeInfisicalBinding(secretsDir, {
      ...binding,
      rootDigest,
      migratedFrom: "local",
      boundAt: now(),
    });
    return "ready";
  } finally {
    keys.destroy();
  }
}
