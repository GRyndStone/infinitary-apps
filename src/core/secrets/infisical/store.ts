import { z } from "zod";
import {
  type CustodyRead,
  type CustodyRemove,
  type CustodySlot,
  type CustodyWrite,
  canonical,
  type SecretCustody,
} from "../custody";
import { rootIdentityDigest } from "../recoveryHome";
import type {
  VaultRecordList,
  VaultRecordMeta,
  VaultRecordRead,
  VaultStorage,
  VaultStorageFactory,
} from "../vault";
import {
  type InfisicalTargetBinding,
  readInfisicalBinding,
  writeInfisicalBinding,
} from "./bootstrap";
import type { InfisicalClient, InfisicalSecretWrite } from "./client";

/**
 * Infisical-backed `SecretCustody` and `VaultStorageFactory`.
 *
 * Folder layout per flavor:
 * - `<root>/<flavor>/custody`      -> `INF_CUSTODY_ROOT`, `INF_CUSTODY_AUTHORITY_HEAD`,
 *                                     `INF_CUSTODY_TASK_USES_HEAD`, etc.
 * - `<root>/<flavor>/custody/meta` -> `INF_META_BINDING` (flavor/project/env/path binding + root digest)
 * - `<root>/<flavor>/vault`        -> `INF_V1_<hash>` (base home) and `INF_G_<gen>_<hash>` (recovered)
 *
 * Every vault payload remains sealed with `SecretVault`'s AES-256-GCM + metadata-MAC
 * envelope (base64-encoded), preserving exact revisions, swap detection, and full
 * compatibility with paired windows and iOS.
 */

export const CUSTODY_SLOT_KEYS: Record<CustodySlot, string> = {
  root: "INF_CUSTODY_ROOT",
  "authority-head": "INF_CUSTODY_AUTHORITY_HEAD",
  "task-uses-head": "INF_CUSTODY_TASK_USES_HEAD",
  "post-quantum": "INF_CUSTODY_POST_QUANTUM",
  "forge-sign-ins": "INF_CUSTODY_FORGE_SIGN_INS",
};

export const INFISICAL_META_BINDING_KEY = "INF_META_BINDING";

const VAULT_KEY_RE = /^[0-9a-f]{32}$/;

const remoteMetaBindingSchema = z.strictObject({
  format: z.literal("infinitary-infisical-meta/1"),
  flavor: z.enum(["release", "dev"]),
  projectId: z.string().min(1),
  environment: z.string().min(1),
  custodyPath: z.string().min(1),
  custodyMetaPath: z.string().min(1),
  vaultPath: z.string().min(1),
  rootDigest: z.string().regex(/^[0-9a-f]{64}$/),
  migratedFrom: z.enum(["local", "fresh", "existing-remote"]),
  updatedAt: z.number().finite(),
});

export type RemoteMetaBinding = z.infer<typeof remoteMetaBindingSchema>;

export type RemoteMetaRead =
  | { kind: "matched"; meta: RemoteMetaBinding }
  | { kind: "absent" }
  | { kind: "mismatch" }
  | { kind: "unavailable" };

export function decodeStrictBase64(text: string): Buffer | undefined {
  if (!text || text.trim() !== text) return undefined;
  const decoded = Buffer.from(text, "base64");
  if (decoded.length === 0 || decoded.toString("base64") !== text) {
    decoded.fill(0);
    return undefined;
  }
  return decoded;
}

export function isInfisicalVaultKey(secretKey: string): boolean {
  return secretKey.startsWith("INF_V1_") || secretKey.startsWith("INF_G_");
}

export function vaultPrefixFor(generation?: string): string {
  if (generation === undefined) return "INF_V1_";
  if (!z.uuid().safeParse(generation).success) {
    throw new Error("Invalid recovery generation identifier.");
  }
  return `INF_G_${generation.replaceAll("-", "")}_`;
}

export function vaultSecretKey(key: string, generation?: string): string {
  if (!VAULT_KEY_RE.test(key)) throw new Error("Invalid vault storage key.");
  return `${vaultPrefixFor(generation)}${key}`;
}

export function custodySlotComment(
  flavor: InfisicalTargetBinding["flavor"],
  slot: CustodySlot,
): string {
  // i18n-exempt: non-UI backend audit comment stored in Infisical.
  return `Infinitary ${flavor} custody slot: ${slot}`;
}

export function formatVaultComment(meta?: VaultRecordMeta): string {
  if (!meta) {
    // i18n-exempt: non-UI backend audit comment stored in Infisical.
    return "Infinitary sealed secret record";
  }
  const scope = meta.discoverable ? "crew" : "hidden";
  const envPart = meta.environment ? `, ${meta.environment}` : "";
  // i18n-exempt: non-UI backend audit comment stored in Infisical; never contains secret values.
  return `Infinitary secret: ${meta.label} (${meta.ref}, v${meta.version}${envPart}, ${scope})`;
}

export function remoteMetaMatchesBinding(
  meta: RemoteMetaBinding,
  binding: InfisicalTargetBinding,
): boolean {
  return (
    meta.flavor === binding.flavor &&
    meta.projectId === binding.projectId &&
    meta.environment === binding.environment &&
    meta.custodyPath === binding.custodyPath &&
    meta.custodyMetaPath === binding.custodyMetaPath &&
    meta.vaultPath === binding.vaultPath
  );
}

export async function writeVerifiedInfisicalSecret(
  client: InfisicalClient,
  secretPath: string,
  secretName: string,
  encodedValue: string,
  comment?: string,
): Promise<InfisicalSecretWrite> {
  const written = await client.upsertSecret(secretPath, secretName, encodedValue, {
    ...(comment !== undefined ? { comment } : {}),
  });
  if (written !== "stored") return written;
  const readback = await client.getSecret(secretPath, secretName);
  // Upsert already reported stored; a failed or mismatched readback is uncertain, not a definite refusal.
  if (readback.kind !== "value" || readback.secret.secretValue !== encodedValue) {
    return "uncertain";
  }
  return "stored";
}

export async function readRemoteMetaBinding(
  client: InfisicalClient,
  binding: InfisicalTargetBinding,
): Promise<RemoteMetaRead> {
  const found = await client.getSecret(binding.custodyMetaPath, INFISICAL_META_BINDING_KEY);
  if (found.kind === "absent") return { kind: "absent" };
  if (found.kind === "unavailable") return { kind: "unavailable" };
  try {
    const parsed = remoteMetaBindingSchema.safeParse(JSON.parse(found.secret.secretValue));
    if (!parsed.success) return { kind: "mismatch" };
    return remoteMetaMatchesBinding(parsed.data, binding)
      ? { kind: "matched", meta: parsed.data }
      : { kind: "mismatch" };
  } catch {
    return { kind: "mismatch" };
  }
}

export async function writeRemoteMetaBinding(
  client: InfisicalClient,
  binding: InfisicalTargetBinding,
  input: { rootDigest: string; migratedFrom: "local" | "fresh" | "existing-remote"; now: number },
): Promise<InfisicalSecretWrite> {
  const record = remoteMetaBindingSchema.parse({
    format: "infinitary-infisical-meta/1",
    flavor: binding.flavor,
    projectId: binding.projectId,
    environment: binding.environment,
    custodyPath: binding.custodyPath,
    custodyMetaPath: binding.custodyMetaPath,
    vaultPath: binding.vaultPath,
    rootDigest: input.rootDigest,
    migratedFrom: input.migratedFrom,
    updatedAt: input.now,
  });
  return writeVerifiedInfisicalSecret(
    client,
    binding.custodyMetaPath,
    INFISICAL_META_BINDING_KEY,
    canonical(record),
    // i18n-exempt: non-UI backend audit comment stored in Infisical.
    `Infinitary ${binding.flavor} custody binding metadata`,
  );
}

export type InfisicalStore = {
  custody: SecretCustody;
  vaultStorage: VaultStorageFactory;
};

export function createInfisicalStore(options: {
  client: InfisicalClient;
  binding: InfisicalTargetBinding;
  secretsDir: string;
  now?: () => number;
}): InfisicalStore {
  const { client, binding, secretsDir } = options;
  const now = options.now ?? Date.now;

  const custody: SecretCustody = {
    async read(slot: CustodySlot): Promise<CustodyRead> {
      const found = await client.getSecret(binding.custodyPath, CUSTODY_SLOT_KEYS[slot]);
      if (found.kind === "absent") return { kind: "absent" };
      if (found.kind === "unavailable") return { kind: "unavailable" };
      const bytes = decodeStrictBase64(found.secret.secretValue);
      if (!bytes) return { kind: "unavailable" };
      if (slot === "root") {
        const localBinding = await readInfisicalBinding(secretsDir);
        if (localBinding.kind === "corrupt") {
          bytes.fill(0);
          return { kind: "unavailable" };
        }
        if (localBinding.kind === "bound" && localBinding.binding.rootDigest) {
          const actualDigest = rootIdentityDigest(bytes);
          if (!actualDigest || actualDigest !== localBinding.binding.rootDigest) {
            bytes.fill(0);
            return { kind: "unavailable" };
          }
        }
      }
      return { kind: "value", bytes };
    },

    async write(slot: CustodySlot, bytes: Buffer): Promise<CustodyWrite> {
      let rootDigest: string | undefined;
      let existingLocal: Awaited<ReturnType<typeof readInfisicalBinding>> | undefined;
      if (slot === "root") {
        rootDigest = rootIdentityDigest(bytes);
        if (!rootDigest) return "unavailable";
        existingLocal = await readInfisicalBinding(secretsDir);
        if (existingLocal.kind === "corrupt") return "unavailable";
      }

      const encoded = bytes.toString("base64");
      const written = await writeVerifiedInfisicalSecret(
        client,
        binding.custodyPath,
        CUSTODY_SLOT_KEYS[slot],
        encoded,
        custodySlotComment(binding.flavor, slot),
      );
      if (written === "unavailable") return "unavailable";
      if (written === "uncertain") {
        // SecretCustody.write requires uncertain outcomes to reject so ProtectedAuthority
        // retains authority.next.json and commitSecretHome reconciles via readback.
        throw new Error(`Infisical custody write for ${slot} returned an uncertain outcome.`);
      }

      if (slot === "root" && rootDigest) {
        // Authority-head updates on a recovered home keep the same root identity digest
        // and need no remote meta or local binding rewrite.
        const bindingCurrent =
          existingLocal?.kind === "bound" && existingLocal.binding.rootDigest === rootDigest;
        if (!bindingCurrent) {
          const migratedFrom =
            existingLocal?.kind === "bound" && existingLocal.binding.migratedFrom
              ? existingLocal.binding.migratedFrom
              : "fresh";
          const metaResult = await writeRemoteMetaBinding(client, binding, {
            rootDigest,
            migratedFrom,
            now: now(),
          });
          if (metaResult !== "stored") {
            throw new Error(
              "Infisical root wrote but remote binding metadata could not be updated.",
            );
          }
          try {
            await writeInfisicalBinding(secretsDir, {
              ...binding,
              rootDigest,
              migratedFrom,
              boundAt: existingLocal?.kind === "bound" ? existingLocal.binding.boundAt : now(),
            });
          } catch {
            throw new Error("Infisical root wrote but local binding file could not be updated.");
          }
        }
      }
      return "stored";
    },

    async remove(slot: CustodySlot): Promise<CustodyRemove> {
      return client.deleteSecret(binding.custodyPath, CUSTODY_SLOT_KEYS[slot]);
    },
  };

  const vaultStorage: VaultStorageFactory = (_homeDir, generation): VaultStorage => {
    const prefix = vaultPrefixFor(generation);
    return {
      async hasRecords(): Promise<boolean> {
        const listed = await client.listSecrets(binding.vaultPath);
        // Fail closed on unreachable store so custody never initializes over existing records.
        if (listed.kind !== "ok") return true;
        return listed.secrets.some((item) => isInfisicalVaultKey(item.secretKey));
      },

      async list(): Promise<VaultRecordList> {
        const listed = await client.listSecrets(binding.vaultPath);
        if (listed.kind !== "ok") return { kind: "io-error" };
        const records: { key: string; raw: Buffer }[] = [];
        for (const item of listed.secrets) {
          if (!item.secretKey.startsWith(prefix)) continue;
          const key = item.secretKey.slice(prefix.length);
          const decoded = decodeStrictBase64(item.secretValue);
          // Invalid base64 yields an empty sentinel so SecretVault flags corruption
          // without ever treating raw unencoded text as a valid sealed record.
          records.push({ key, raw: decoded ?? Buffer.alloc(0) });
        }
        return { kind: "records", records };
      },

      async read(key: string): Promise<VaultRecordRead> {
        if (!VAULT_KEY_RE.test(key)) return { kind: "io-error" };
        const secretName = vaultSecretKey(key, generation);
        const found = await client.getSecret(binding.vaultPath, secretName);
        if (found.kind === "absent") return { kind: "missing" };
        if (found.kind === "unavailable") return { kind: "io-error" };
        const decoded = decodeStrictBase64(found.secret.secretValue);
        return { kind: "record", raw: decoded ?? Buffer.alloc(0) };
      },

      async write(key: string, raw: Buffer, meta?: VaultRecordMeta): Promise<void> {
        const secretName = vaultSecretKey(key, generation);
        const written = await writeVerifiedInfisicalSecret(
          client,
          binding.vaultPath,
          secretName,
          raw.toString("base64"),
          formatVaultComment(meta),
        );
        if (written !== "stored") {
          throw new Error("Infisical vault write could not be verified.");
        }
      },

      async remove(key: string): Promise<void> {
        const secretName = vaultSecretKey(key, generation);
        const deleted = await client.deleteSecret(binding.vaultPath, secretName);
        if (deleted === "unavailable") {
          throw new Error("Infisical vault removal failed.");
        }
      },

      async syncDirectory(): Promise<void> {
        // Every Infisical vault write is durably persisted and verified by readback.
      },
    };
  };

  return { custody, vaultStorage };
}

/**
 * Removes Infisical custody slots, binding metadata, and flavor-scoped vault
 * records for Reset Infinitary. Only clears `/vault` and `INF_META_BINDING`
 * alongside the `"root"` slot so Reset never leaves orphaned vault entries
 * that would open the next provisioned home as `"lost"`.
 */
export async function clearInfisicalVaultAndMeta(
  client: InfisicalClient,
  binding: InfisicalTargetBinding,
): Promise<boolean> {
  const listed = await client.listSecrets(binding.vaultPath);
  if (listed.kind !== "ok") return false;
  let cleared = true;
  for (const item of listed.secrets) {
    if (!isInfisicalVaultKey(item.secretKey)) continue;
    const removed = await client.deleteSecret(binding.vaultPath, item.secretKey);
    if (removed !== "removed" && removed !== "absent") cleared = false;
  }
  const metaRemoved = await client.deleteSecret(
    binding.custodyMetaPath,
    INFISICAL_META_BINDING_KEY,
  );
  if (metaRemoved !== "removed" && metaRemoved !== "absent") cleared = false;
  return cleared;
}

/**
 * Permanently refusing Infisical store used whenever discovery fails closed
 * (consent gate active, corrupt binding/meta, transport violation, binding drift).
 * Guarantees zero fallback to local custody or local disk vault storage.
 */
export function createRefusingInfisicalStore(): InfisicalStore {
  const custody: SecretCustody = {
    read: async () => ({ kind: "unavailable" }),
    write: async () => "unavailable",
    remove: async () => "unavailable",
  };
  const storage: VaultStorage = {
    hasRecords: async () => true,
    list: async () => ({ kind: "io-error" }),
    read: async () => ({ kind: "io-error" }),
    write: async () => {
      throw new Error("Infisical secret store is unavailable.");
    },
    remove: async () => {
      throw new Error("Infisical secret store is unavailable.");
    },
    syncDirectory: async () => {
      throw new Error("Infisical secret store is unavailable.");
    },
  };
  return { custody, vaultStorage: () => storage };
}
