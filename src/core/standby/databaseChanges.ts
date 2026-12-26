import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { hashFile } from "../homeMove/record";
import { copyPinned, pinRead } from "./pinnedCopy";

/** Quiet window after a non-pages database's last watch touch before backing it up. */
export const OTHER_DB_DEBOUNCE_MS = 10_000;

/** Longest a continuously written non-pages database waits between standby backups. */
export const OTHER_DB_MAX_WAIT_MS = 60_000;

export type BackedUpDb =
  | { kind: "ok"; copy: string; size: number; sha256: string }
  | { kind: "gone" }
  | { kind: "busy" };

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

function isTransientSqliteLock(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return (
    typeof code === "string" &&
    (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_") || code === "SQLITE_LOCKED")
  );
}

/**
 * Backs up a non-pages SQLite database page-by-page into `dest` through a
 * pinned read, never holding the whole database in memory, then hashes `dest`.
 */
export async function backupDatabaseTo(abs: string, dest: string): Promise<BackedUpDb> {
  try {
    if (!lstatSync(abs).isFile()) return { kind: "gone" };
  } catch {
    return { kind: "gone" };
  }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  let reader: ReturnType<typeof pinRead> | undefined;
  try {
    reader = pinRead(abs);
    await copyPinned(reader, dest);
    reader.close();
    reader = undefined;
    const size = statSync(dest).size;
    const sha256 = await hashFile(dest);
    return { kind: "ok", copy: dest, size, sha256 };
  } catch (error) {
    reader?.close();
    rmSync(dest, { force: true });
    if (!existsSync(abs)) return { kind: "gone" };
    if (isTransientSqliteLock(error)) return { kind: "busy" };
    return { kind: "gone" };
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

  constructor(private readonly dir: () => string) {}

  async use<T>(key: string, abs: string, read: (backup: BackedUpDb) => Promise<T>): Promise<T> {
    let entry = this.active.get(key);
    if (!entry) {
      const dest = join(this.dir(), randomUUID());
      entry = { promise: backupDatabaseTo(abs, dest), refs: 0 };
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
        if (backup?.kind === "ok") rmSync(backup.copy, { force: true });
      }
    }
  }

  clear(): void {
    this.active.clear();
  }
}
