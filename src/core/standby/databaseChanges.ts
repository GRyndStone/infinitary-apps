import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DATABASE_SIDECARS, hashFile } from "../homeMove/record";
import type { Known } from "./known";
import { copyPinned, pinRead } from "./pinnedCopy";

/** Quiet window after a non-pages database's last watch touch before backing it up. */
export const OTHER_DB_DEBOUNCE_MS = 10_000;

/** Longest a continuously written non-pages database waits between standby backups. */
export const OTHER_DB_MAX_WAIT_MS = 60_000;

export type BackedUpDb =
  | { kind: "ok"; copy: string; size: number; sha256: string }
  | { kind: "gone" }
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

export async function isConfirmedAbsent(abs: string, error: unknown): Promise<boolean> {
  if (isMissingFile(error)) return true;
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

/** Resolves a follower's known metadata for `path`, accounting for earlier updates or parent deletions in the same batch. */
export function knownInBatch(
  sent: ReadonlyMap<string, Known>,
  sentNow: ReadonlyMap<string, Known | null>,
  path: string,
): Known | undefined {
  let current = sent.get(path);
  for (const [changed, value] of sentNow) {
    if (changed === path) current = value ?? undefined;
    else if (value === null && path.startsWith(`${changed}/`)) current = undefined;
  }
  return current;
}

/** Applies a committed batch's sent entries to `sent`, invalidating descendant keys whenever a parent path is deleted. */
export function applySentUpdates(
  sent: Map<string, Known>,
  sentNow: ReadonlyMap<string, Known | null>,
): void {
  for (const [path, value] of sentNow) {
    if (value) {
      sent.set(path, value);
    } else {
      sent.delete(path);
      const prefix = `${path}/`;
      for (const key of [...sent.keys()]) {
        if (key.startsWith(prefix)) sent.delete(key);
      }
    }
  }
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
