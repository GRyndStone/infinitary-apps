import { randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { lstat, mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { STANDBY_FILES_PER_ORDER, type StandbyChange } from "@shared/standby";
import { DATABASE_SIDECARS, hashFile } from "../homeMove/record";
import type { Known } from "./known";
import { copyPinned, pinRead } from "./pinnedCopy";

/**
 * The most bytes one order of a full copy puts in place, but for a single
 * larger file: a copy whose version is from before `StandbyKeeper` copied off
 * its thread is held for the whole order, and the home drops a computer that
 * misses a ping, 30 seconds apart. The slowest disk measured took 67 MB a second.
 */
export const FULL_PART_BYTES = 1024 * 1024 * 1024;

/** A full copy's files over its `inf:standby:full` orders, in order; one empty order for no file. */
export function fullParts<T extends { size: number }>(files: readonly T[]): T[][] {
  const parts: T[][] = [];
  let part: T[] = [];
  let bytes = 0;
  for (const file of files) {
    if (
      part.length >= STANDBY_FILES_PER_ORDER ||
      (part.length > 0 && bytes + file.size > FULL_PART_BYTES)
    ) {
      parts.push(part);
      part = [];
      bytes = 0;
    }
    part.push(file);
    bytes += file.size;
  }
  parts.push(part);
  return parts;
}

export function unpackToWire(packed: Buffer, pageSize: number): { pgno: number; data: string }[] {
  const pages: { pgno: number; data: string }[] = [];
  for (let at = 0; at + 4 + pageSize <= packed.length; at += 4 + pageSize)
    pages.push({
      pgno: packed.readUInt32BE(at),
      data: packed.subarray(at + 4, at + 4 + pageSize).toString("base64"),
    });
  return pages;
}

export function isFolder(abs: string): boolean {
  try {
    return lstatSync(abs).isDirectory();
  } catch {
    return false;
  }
}

/** Quiet window after a non-pages database's last watch touch before backing it up. */
export const OTHER_DB_DEBOUNCE_MS = 10_000;

/** Longest a continuously written non-pages database waits between standby backups. */
export const OTHER_DB_MAX_WAIT_MS = 60_000;

export type BackedUpDb =
  | { kind: "ok"; copy: string; size: number; sha256: string }
  | { kind: "gone" }
  | { kind: "not-database" }
  | { kind: "refused"; transient: boolean; error: string };

type PendingTouch = { firstAt: number; lastAt: number };

/**
 * Coalesces repeated watch touches of non-pages databases (such as Antigravity's
 * conversation SQLite files and their WALs) so rapid writes wait for a quiet
 * window (`debounceMs`) or at most `maxWaitMs` before triggering one full
 * SQLite backup instead of running `db.backup()` on every WAL frame.
 */
export class DatabaseDebounce {
  private readonly pending = new Map<string, PendingTouch>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly options: {
      debounceMs: number;
      maxWaitMs: number;
      now: () => number;
      onDue: (paths: string[]) => void;
    },
  ) {}

  touch(path: string): void {
    const now = this.options.now();
    const existing = this.pending.get(path);
    if (existing) existing.lastAt = now;
    else this.pending.set(path, { firstAt: now, lastAt: now });
    this.arm(now);
  }

  /** Drains every pending path immediately, e.g. before `settled()` or a full copy. */
  drainAll(): string[] {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pending.size === 0) return [];
    const paths = [...this.pending.keys()];
    this.pending.clear();
    return paths;
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  private deadlineOf(entry: PendingTouch): number {
    return Math.min(entry.lastAt + this.options.debounceMs, entry.firstAt + this.options.maxWaitMs);
  }

  private arm(now: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pending.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.pending.values()) {
      const deadline = this.deadlineOf(entry);
      if (deadline < earliest) earliest = deadline;
    }
    const wait = Math.max(0, earliest - now);
    const timer = setTimeout(() => {
      if (this.timer !== timer) return;
      this.timer = null;
      this.flushDue();
    }, wait);
    timer.unref?.();
    this.timer = timer;
  }

  private flushDue(): void {
    const now = this.options.now();
    const due: string[] = [];
    for (const [path, entry] of this.pending) {
      if (this.deadlineOf(entry) <= now) {
        this.pending.delete(path);
        due.push(path);
      }
    }
    this.arm(now);
    if (due.length > 0) this.options.onDue(due);
  }
}

/** Reading or staging a record file failed locally (e.g. ENOSPC or a locked DB): retry without emitting `gone` or dropping follower state. */
export class SnapshotRefused extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    // i18n-exempt: internal standby log message, never shown to users.
    super(`snapshot refused for ${path}: ${reason}`);
    this.name = "SnapshotRefused";
  }
}

export function isMissingFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Confirms `abs` itself is absent or no longer a regular file by stating `abs`
 * directly rather than inferring absence from a two-path operation's ENOENT
 * (which can come from a missing staging destination while the source remains).
 */
export async function isConfirmedAbsent(abs: string): Promise<boolean> {
  try {
    return !(await lstat(abs)).isFile();
  } catch (statError) {
    return isMissingFile(statError);
  }
}

/**
 * Whether a file is a database by its name or the files SQLite keeps beside
 * it, without opening it: a plain read of a database file in a process that
 * holds it would drop SQLite's locks there.
 */
export function looksLikeDatabase(abs: string): boolean {
  if (/\.(db|sqlite|sqlite3)$/.test(abs)) return true;
  return DATABASE_SIDECARS.some((suffix) => existsSync(`${abs}${suffix}`));
}

/**
 * Tracks what a follower already holds, indexed by parent directory so leaf
 * deletions are O(1) and directory deletions visit only their own descendants
 * rather than scanning the entire follower cache on every `gone` entry.
 */
export class SentIndex {
  private readonly files = new Map<string, Known>();
  private readonly children = new Map<string, Set<string>>();

  get size(): number {
    return this.files.size;
  }

  get(path: string): Known | undefined {
    return this.files.get(path);
  }

  set(path: string, known: Known): void {
    const had = this.files.has(path);
    this.files.set(path, known);
    if (had) return;
    let child = path;
    for (let slash = child.lastIndexOf("/"); slash > 0; slash = child.lastIndexOf("/")) {
      const parent = child.slice(0, slash);
      let set = this.children.get(parent);
      if (set) {
        set.add(child);
        return;
      }
      set = new Set([child]);
      this.children.set(parent, set);
      child = parent;
    }
  }

  deleteSubtree(path: string): void {
    const existed = this.files.delete(path);
    const direct = this.children.get(path);
    if (direct) {
      const stack = [...direct];
      this.children.delete(path);
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current) continue;
        this.files.delete(current);
        const nested = this.children.get(current);
        if (nested) {
          this.children.delete(current);
          for (const item of nested) stack.push(item);
        }
      }
    }
    if (!existed && !direct) return;
    let child = path;
    for (let slash = child.lastIndexOf("/"); slash > 0; slash = child.lastIndexOf("/")) {
      const parent = child.slice(0, slash);
      const set = this.children.get(parent);
      if (!set) break;
      set.delete(child);
      if (set.size > 0 || this.files.has(parent)) break;
      this.children.delete(parent);
      child = parent;
    }
  }

  clear(): void {
    this.files.clear();
    this.children.clear();
  }

  static fromMap(entries: ReadonlyMap<string, Known>): SentIndex {
    const index = new SentIndex();
    for (const [path, known] of entries) index.set(path, known);
    return index;
  }
}

/**
 * Tracks in-order updates during one `sendBatch` so lookups are O(path depth)
 * instead of scanning every earlier change in the batch.
 */
export class BatchSent {
  private step = 0;
  private readonly latest = new Map<string, { step: number; value: Known | null }>();
  private readonly order: { path: string; value: Known | null }[] = [];

  markSet(path: string, known: Known): void {
    this.step += 1;
    this.latest.set(path, { step: this.step, value: known });
    this.order.push({ path, value: known });
  }

  markGone(path: string): void {
    this.step += 1;
    this.latest.set(path, { step: this.step, value: null });
    this.order.push({ path, value: null });
  }

  known(sent: SentIndex, path: string): Known | undefined {
    let bestStep = 0;
    let bestValue: Known | null | undefined;
    const exact = this.latest.get(path);
    if (exact) {
      bestStep = exact.step;
      bestValue = exact.value;
    }
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const ancestor = this.latest.get(path.slice(0, slash));
      if (ancestor && ancestor.value === null && ancestor.step > bestStep) {
        bestStep = ancestor.step;
        bestValue = null;
      }
    }
    if (bestStep > 0) return bestValue ?? undefined;
    return sent.get(path);
  }

  applyTo(sent: SentIndex, refused?: Map<string, string>): void {
    for (const { path, value } of this.order) {
      if (value) {
        sent.set(path, value);
        refused?.delete(path);
      } else {
        sent.deleteSubtree(path);
        if (refused) {
          refused.delete(path);
          const prefix = `${path}/`;
          for (const key of [...refused.keys()]) {
            if (key.startsWith(prefix)) refused.delete(key);
          }
        }
      }
    }
  }
}

function isNotDatabaseError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === "SQLITE_NOTADB") return true;
  const message = error instanceof Error ? error.message : String(error);
  return /file is not a database/i.test(message);
}

function isTransientSqliteLock(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return (
    typeof code === "string" &&
    (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_") || code === "SQLITE_LOCKED")
  );
}

/**
 * Backs up a non-pages SQLite database page-by-page into `dest` through a
 * fail-fast pinned read (`timeout: 0`, so a locked external database never
 * stalls the main thread), never holding the whole database in memory, then
 * hashes `dest`. Returns `gone` only on confirmed absence; staging/read/disk
 * failures return `refused` so callers retry instead of deleting standby copies.
 */
export async function backupDatabaseTo(abs: string, dest: string): Promise<BackedUpDb> {
  try {
    if (!(await lstat(abs)).isFile()) return { kind: "gone" };
  } catch (error) {
    if (isMissingFile(error)) return { kind: "gone" };
    return {
      kind: "refused",
      transient: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  let reader: ReturnType<typeof pinRead> | undefined;
  try {
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    reader = pinRead(abs, { timeout: 0 });
    await copyPinned(reader, dest);
    reader.close();
    reader = undefined;
    const { size } = await stat(dest);
    const sha256 = await hashFile(dest);
    return { kind: "ok", copy: dest, size, sha256 };
  } catch (error) {
    reader?.close();
    await rm(dest, { force: true }).catch(() => {});
    const absent = await lstat(abs).then(
      (facts) => !facts.isFile(),
      (statError) => isMissingFile(statError),
    );
    if (absent) return { kind: "gone" };
    if (isNotDatabaseError(error)) return { kind: "not-database" };
    return {
      kind: "refused",
      transient: isTransientSqliteLock(error),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

type SharedEntry = {
  promise: Promise<BackedUpDb>;
  refs: number;
};

/**
 * Shares one streaming SQLite backup across concurrent followers reading the
 * same stream entry and removes its staging file as soon as the last reader
 * finishes.
 */
export class SharedDatabaseBackups {
  private readonly active = new Map<string, SharedEntry>();

  constructor(
    private readonly dir: () => string,
    private readonly backup: (abs: string, dest: string) => Promise<BackedUpDb> = backupDatabaseTo,
  ) {}

  async use<T>(key: string, abs: string, read: (backup: BackedUpDb) => Promise<T>): Promise<T> {
    let entry = this.active.get(key);
    if (!entry) {
      const dest = join(this.dir(), randomUUID());
      entry = { promise: this.backup(abs, dest), refs: 0 };
      this.active.set(key, entry);
    }
    entry.refs += 1;
    let backup: BackedUpDb | undefined;
    try {
      backup = await entry.promise;
      return await read(backup);
    } finally {
      entry.refs -= 1;
      if (entry.refs === 0) {
        if (this.active.get(key) === entry) this.active.delete(key);
        if (backup?.kind === "ok") await rm(backup.copy, { force: true }).catch(() => {});
      }
    }
  }

  clear(): void {
    this.active.clear();
  }
}

/**
 * Builds the standby change for one non-pages SQLite database touch using the
 * shared backup cache, returning `"plain"` if SQLite reports `SQLITE_NOTADB`.
 */
export function buildDatabaseChange(options: {
  backups: SharedDatabaseBackups;
  key: string;
  abs: string;
  base: { seq: number; at: number; path: string };
  before: Known | undefined;
  sentNow: BatchSent;
  pieceBytes: number;
  inlineChange: (data: Buffer, sha256: string) => Promise<StandbyChange>;
  sendFileBlob: (copy: string, sha256: string, size: number) => Promise<void>;
}): Promise<StandbyChange | null | "plain"> {
  const { backups, key, abs, base, before, sentNow, pieceBytes, inlineChange, sendFileBlob } =
    options;
  return backups.use(key, abs, async (backup) => {
    if (backup.kind === "not-database") return "plain" as const;
    if (backup.kind === "gone") {
      sentNow.markGone(base.path);
      return { kind: "gone", ...base } as StandbyChange;
    }
    if (backup.kind === "refused") throw new SnapshotRefused(base.path, backup.error);
    // Re-mark known even on hash match so a previously refused DB clears on recovery.
    sentNow.markSet(base.path, { size: backup.size, sha256: backup.sha256 });
    if (before?.sha256 === backup.sha256) return null;
    if (backup.size <= pieceBytes / 2)
      return inlineChange(await readFile(backup.copy), backup.sha256);
    await sendFileBlob(backup.copy, backup.sha256, backup.size);
    return { kind: "file", ...base, sha256: backup.sha256, size: backup.size } as StandbyChange;
  });
}
