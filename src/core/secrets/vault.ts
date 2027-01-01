import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type SecretConsumer, secretConsumerSchema, secretRefSchema } from "@shared/secrets";
import { canonical, type RootKeys, sha256, syncDirectory, writePrivateFile } from "./custody";

/** Metadata only. A label is the captain's own words; `version` rises on every replacement. */
export type VaultEntry = {
  ref: string;
  label: string;
  version: number;
  /** Opaque identity of this exact sealed record, including a recreated entry at the same version. */
  revision: string;
  /** Whether agents may discover and request it. New entries start hidden. */
  discoverable: boolean;
  updatedAt: number;
  /** The captain's own label for where it belongs, such as staging; never authority. */
  environment?: string;
  /**
   * A hidden entry an app service keeps for a program it starts, such as an
   * MCP server's key (docs/secrets.md, "Programs that keep running"): its uses
   * ask and its saved decisions apply, unlike an app sign-in's.
   */
  forProgram?: true;
  /**
   * The app service a hidden entry belongs to, when it is not an Integrations
   * sign-in: the person's reporting connection's header (docs/secrets.md,
   * "App sign-ins"), so Settings names it and its service can sweep one it
   * no longer names.
   */
  consumer?: SecretConsumer;
  /**
   * The kept secret a program's key was copied from, and its version then
   * (docs/secrets.md, "Handing a kept secret to a connection"): replacing that
   * secret replaces this copy, and forgetting it names who holds one.
   */
  source?: SecretSource;
};

/** Which kept secret a copy came from, by reference, and the version it copied. */
export type SecretSource = { ref: string; version: number };

/**
 * One secret as the use prepared it: the record's name, reference, version and
 * environment label, read once at preparation, so a later replacement never
 * changes what an approval screen names. Never its value.
 */
export type PreparedSecret = Pick<VaultEntry, "ref" | "label" | "version" | "environment">;

export function preparedSecret({ ref, label, version, environment }: VaultEntry): PreparedSecret {
  return { ref, label, version, ...(environment !== undefined ? { environment } : {}) };
}

export type SecretMetadataInput = {
  discoverable?: boolean;
  environment?: string;
  forProgram?: true;
  consumer?: SecretConsumer;
  /** Kept only when given: any other write of a copy is a value of its own, which its source no longer replaces. */
  source?: SecretSource;
};

/**
 * A record as sealed. An older record may also carry organizational discovery
 * links: they stay in its authenticated bytes and are never read as metadata.
 */
type Stored = { entry: Omit<VaultEntry, "revision">; mac: string; sealed: string };

/**
 * Derived, not persisted: old sealed records retain their authenticated encoding,
 * and only the fields this version understands leave the record.
 */
function metadata(stored: Stored): VaultEntry {
  const {
    ref,
    label,
    version,
    discoverable,
    updatedAt,
    environment,
    forProgram,
    consumer,
    source,
  } = stored.entry;
  return {
    ref,
    label,
    version,
    revision: sha256(canonical(stored)),
    discoverable,
    updatedAt,
    ...(environment !== undefined ? { environment } : {}),
    ...(forProgram === true ? { forProgram } : {}),
    ...(consumer !== undefined ? { consumer } : {}),
    ...(source !== undefined ? { source: { ref: source.ref, version: source.version } } : {}),
  };
}

export function validRef(ref: unknown): ref is string {
  return secretRefSchema.safeParse(ref).success;
}

/**
 * The state of one vault file when inspected on open custody: intact entry
 * (both metadata MAC and AES-256-GCM sealed payload verified), absent on disk
 * (`ENOENT` only), or unreadable/corrupt (`failed read is not absence`).
 */
export type VaultEntryState =
  | { kind: "entry"; entry: VaultEntry }
  | { kind: "missing" }
  | { kind: "unreadable" };

/**
 * One typed readability/absence decision across every required ref:
 * - `readable`: every ref exists and passes both metadata MAC and AES-256-GCM decryption.
 * - `missing`: at least one ref is absent (`ENOENT`), and every other ref is intact and decryptable.
 * - `unreadable`: at least one ref is corrupt, tampered, truncated, or failed non-ENOENT I/O;
 *   lists every unreadable ref and any absent refs so callers never mistake damage for absence.
 */
export type VaultEntriesInspection =
  | { kind: "readable" }
  | { kind: "missing"; missing: readonly string[] }
  | { kind: "unreadable"; unreadable: readonly string[]; missing: readonly string[] };

/** Single-file inspection keeping OS I/O errors distinct from malformed JSON or metadata MAC. */
export type VaultFileInspection =
  | { kind: "entry"; entry: VaultEntry }
  | { kind: "missing" }
  | { kind: "corrupt"; digest: string }
  | { kind: "io-error" };

/** Non-secret metadata handed to an external vault store for audit/comment context only. */
export type VaultRecordMeta = Pick<
  VaultEntry,
  "ref" | "label" | "version" | "discoverable" | "environment" | "forProgram" | "consumer"
>;

export type VaultRecordRead =
  | { kind: "record"; raw: Buffer }
  | { kind: "missing" }
  | { kind: "io-error" };

export type VaultRecordList =
  | { kind: "records"; records: readonly { key: string; raw: Buffer }[] }
  | { kind: "io-error" };

/**
 * Persistence seam behind `SecretVault`: local `values/` files by default, or
 * an authoritative external store such as Infisical. Cryptography, MACs, and
 * revision checks stay inside `SecretVault`.
 */
export interface VaultStorage {
  /** True when any record exists or storage cannot be read (fails closed). */
  hasRecords(): Promise<boolean>;
  list(): Promise<VaultRecordList>;
  read(key: string): Promise<VaultRecordRead>;
  write(key: string, raw: Buffer, meta?: VaultRecordMeta): Promise<void>;
  remove(key: string): Promise<void>;
  /** Flushes the backing directory durably after staging when applicable. */
  syncDirectory?: () => Promise<void>;
}

const VAULT_STORAGE_KEY_RE = /^[0-9a-f]{32}$/;

function isValidVaultStorageKey(key: string): boolean {
  return VAULT_STORAGE_KEY_RE.test(key);
}

export type VaultStorageFactory = (homeDir: string, generation?: string) => VaultStorage;

/** Deterministic storage key for a secret reference (`sha256(ref).slice(0, 32)`). */
export function vaultStorageKey(ref: string): string {
  return sha256(ref).slice(0, 32);
}

/** Local disk vault persistence under `<dir>/values/<key>.json`. */
export class FileVaultStorage implements VaultStorage {
  constructor(private readonly dir: string) {}

  async hasRecords(): Promise<boolean> {
    try {
      return (await readdir(join(this.dir, "values"))).some((name) => name.endsWith(".json"));
    } catch (error) {
      // An unreadable folder is not proof that it is safe to initialize custody.
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
  }

  async list(): Promise<VaultRecordList> {
    let files: string[];
    try {
      files = await readdir(join(this.dir, "values"));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT"
        ? { kind: "records", records: [] }
        : { kind: "io-error" };
    }
    const records: { key: string; raw: Buffer }[] = [];
    for (const file of files.filter((name) => name.endsWith(".json"))) {
      try {
        records.push({
          key: file.slice(0, -".json".length),
          raw: await readFile(join(this.dir, "values", file)),
        });
      } catch {
        return { kind: "io-error" };
      }
    }
    return { kind: "records", records };
  }

  async read(key: string): Promise<VaultRecordRead> {
    if (!isValidVaultStorageKey(key)) return { kind: "io-error" };
    try {
      return { kind: "record", raw: await readFile(join(this.dir, "values", `${key}.json`)) };
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT"
        ? { kind: "missing" }
        : { kind: "io-error" };
    }
  }

  async write(key: string, raw: Buffer): Promise<void> {
    if (!isValidVaultStorageKey(key)) throw new Error("Invalid vault storage key.");
    await writePrivateFile(join(this.dir, "values", `${key}.json`), raw);
  }

  async remove(key: string): Promise<void> {
    if (!isValidVaultStorageKey(key)) throw new Error("Invalid vault storage key.");
    await rm(join(this.dir, "values", `${key}.json`), { force: true });
  }

  async syncDirectory(): Promise<void> {
    await syncDirectory(join(this.dir, "values"), "required");
  }
}

/**
 * Sealed values (docs/secrets.md, "The vault"). Each value is AES-256-GCM under
 * the root's value key, bound to its own metadata, and each record's metadata
 * carries its own check so a relabelled or re-versioned record is refused rather
 * than shown. Replacement is atomic and versioned. There is no reveal: `open`
 * serves the owner's delivery to an approved recipient only.
 */
export class SecretVault {
  private readonly storage: VaultStorage;

  constructor(
    dir: string,
    private readonly keys: RootKeys,
    private readonly now: () => number = Date.now,
    storage?: VaultStorage,
  ) {
    this.storage = storage ?? new FileVaultStorage(dir);
  }

  static async hasRecords(dir: string, storage?: VaultStorage): Promise<boolean> {
    return (storage ?? new FileVaultStorage(dir)).hasRecords();
  }

  /** Every intact record's metadata. A record that fails its check is left out, never repaired. */
  async list(): Promise<VaultEntry[]> {
    const listed = await this.storage.list();
    if (listed.kind !== "records") return [];
    const entries: VaultEntry[] = [];
    for (const { key, raw } of listed.records) {
      const stored = this.parseStored(raw.toString("utf8"), key);
      if (stored) entries.push(metadata(stored));
    }
    return entries.sort((a, b) => a.ref.localeCompare(b.ref));
  }

  /** Recovery cannot silently omit a damaged or unreadable value record. */
  async recoveryEntries(): Promise<VaultEntry[] | undefined> {
    const listed = await this.storage.list();
    if (listed.kind !== "records") return undefined;
    const entries: VaultEntry[] = [];
    for (const { key, raw } of listed.records) {
      const stored = this.parseStored(raw.toString("utf8"), key);
      if (!stored) return undefined;
      entries.push(metadata(stored));
    }
    return entries.sort((a, b) => a.ref.localeCompare(b.ref));
  }

  async entry(ref: string): Promise<VaultEntry | undefined> {
    if (!validRef(ref)) return undefined;
    const stored = await this.read(vaultStorageKey(ref));
    return stored ? metadata(stored) : undefined;
  }

  /**
   * Inspects one vault value record without equating generic storage I/O errors
   * (`EACCES`, `EIO`, unreachable store) with record corruption: returns `corrupt`
   * with the raw bytes' SHA-256 digest only when the bytes were read cleanly and
   * failed JSON, schema, key, or metadata-MAC authentication.
   */
  async inspectFile(ref: string): Promise<VaultFileInspection> {
    if (!validRef(ref)) return { kind: "io-error" };
    const key = vaultStorageKey(ref);
    const found = await this.storage.read(key);
    if (found.kind === "missing") return { kind: "missing" };
    if (found.kind === "io-error") return { kind: "io-error" };
    const stored = this.parseStored(found.raw.toString("utf8"), key);
    if (!stored) return { kind: "corrupt", digest: sha256(found.raw) };
    return { kind: "entry", entry: metadata(stored) };
  }

  /**
   * Distinguishes a missing vault entry from a corrupt or unreadable record by
   * verifying both metadata MAC and AES-256-GCM sealed value decryption
   * (zeroing decrypted bytes immediately), so callers never mistake a damaged
   * sealed payload for absence.
   */
  async entryState(ref: string): Promise<VaultEntryState> {
    if (!validRef(ref)) return { kind: "unreadable" };
    const key = vaultStorageKey(ref);
    const found = await this.storage.read(key);
    if (found.kind === "missing") return { kind: "missing" };
    if (found.kind === "io-error") return { kind: "unreadable" };
    const stored = this.parseStored(found.raw.toString("utf8"), key);
    if (!stored) return { kind: "unreadable" };
    const value = this.unseal(stored);
    if (!value) return { kind: "unreadable" };
    try {
      return { kind: "entry", entry: metadata(stored) };
    } finally {
      value.fill(0);
    }
  }

  /**
   * Evaluates every required ref before a caller may act on missing entries:
   * if ANY ref is corrupt or unreadable (including a damaged sealed value
   * beside another ref that is absent), returns `{ kind: "unreadable", unreadable, missing }`.
   */
  async inspectEntries(refs: readonly string[]): Promise<VaultEntriesInspection> {
    const missing: string[] = [];
    const unreadable: string[] = [];
    for (const ref of refs) {
      const state = await this.entryState(ref);
      if (state.kind === "unreadable") unreadable.push(ref);
      else if (state.kind === "missing") missing.push(ref);
    }
    if (unreadable.length > 0) return { kind: "unreadable", unreadable, missing };
    return missing.length > 0 ? { kind: "missing", missing } : { kind: "readable" };
  }

  /** Add or replace a value: trusted secure entry only, never an agent operation. */
  async put(
    ref: string,
    label: string,
    value: Buffer,
    options: SecretMetadataInput = {},
  ): Promise<VaultEntry> {
    if (!validRef(ref)) throw new Error("Invalid secret reference.");
    if (typeof label !== "string" || label.trim().length === 0) throw new Error("Invalid label.");
    if (value.length === 0) throw new Error("A secret needs a value.");
    const key = vaultStorageKey(ref);
    const previous = (await this.read(key))?.entry;
    const entry: Stored["entry"] = {
      ref,
      label: label.trim(),
      version: (previous?.version ?? 0) + 1,
      discoverable: options.discoverable ?? previous?.discoverable ?? false,
      updatedAt: this.now(),
      ...(options.environment !== undefined
        ? { environment: options.environment }
        : previous?.environment === undefined
          ? {}
          : { environment: previous.environment }),
      ...((options.forProgram ?? previous?.forProgram) ? { forProgram: true as const } : {}),
      ...((options.consumer ?? previous?.consumer)
        ? { consumer: options.consumer ?? previous?.consumer }
        : {}),
      ...(options.source
        ? { source: { ref: options.source.ref, version: options.source.version } }
        : {}),
    };
    const text = canonical(entry);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keys.key("values"), iv);
    cipher.setAAD(Buffer.from(text));
    const body = Buffer.concat([cipher.update(value), cipher.final()]);
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    const stored: Stored = { entry, mac: this.keys.mac("entries", text), sealed };
    const meta: VaultRecordMeta = {
      ref: entry.ref,
      label: entry.label,
      version: entry.version,
      discoverable: entry.discoverable,
      ...(entry.environment !== undefined ? { environment: entry.environment } : {}),
      ...(entry.forProgram === true ? { forProgram: true as const } : {}),
      ...(entry.consumer !== undefined ? { consumer: entry.consumer } : {}),
    };
    await this.storage.write(key, Buffer.from(JSON.stringify(stored), "utf8"), meta);
    return metadata(stored);
  }

  /** The owner's delivery read. The caller zeroes the buffer when the recipient has it. */
  async open(ref: string): Promise<{ entry: VaultEntry; value: Buffer } | undefined> {
    if (!validRef(ref)) return undefined;
    const stored = await this.read(vaultStorageKey(ref));
    if (!stored) return undefined;
    const value = this.unseal(stored);
    return value ? { entry: metadata(stored), value } : undefined;
  }

  private unseal(stored: Stored): Buffer | undefined {
    const raw = Buffer.from(stored.sealed, "base64");
    if (raw.length < 29) return undefined;
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.keys.key("values"),
        raw.subarray(0, 12),
      );
      decipher.setAAD(Buffer.from(canonical(stored.entry)));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    } catch {
      return undefined;
    }
  }

  /** Local forgetting. It does not revoke a copy a recipient made or the provider's credential. */
  async remove(ref: string): Promise<void> {
    if (!validRef(ref)) return;
    await this.storage.remove(vaultStorageKey(ref));
  }

  private async read(key: string): Promise<Stored | undefined> {
    const found = await this.storage.read(key);
    if (found.kind !== "record") return undefined;
    return this.parseStored(found.raw.toString("utf8"), key);
  }

  private parseStored(raw: string, expectedKey: string): Stored | undefined {
    let parsed: Stored;
    try {
      parsed = JSON.parse(raw) as Stored;
    } catch {
      return undefined;
    }
    const entry = parsed?.entry;
    if (
      !entry ||
      !validRef(entry.ref) ||
      typeof entry.label !== "string" ||
      !Number.isInteger(entry.version) ||
      typeof entry.discoverable !== "boolean" ||
      (entry.forProgram !== undefined && entry.forProgram !== true) ||
      (entry.consumer !== undefined && !secretConsumerSchema.safeParse(entry.consumer).success) ||
      (entry.source !== undefined &&
        (!validRef(entry.source?.ref) || !Number.isInteger(entry.source.version))) ||
      typeof parsed.sealed !== "string" ||
      expectedKey !== vaultStorageKey(entry.ref) ||
      !this.keys.verify("entries", canonical(entry), parsed.mac)
    )
      return undefined;
    return parsed;
  }
}
