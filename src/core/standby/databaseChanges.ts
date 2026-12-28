import { createHash, randomUUID } from "node:crypto";
import { existsSync, type FSWatcher, lstatSync, type Stats } from "node:fs";
import { lstat, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  STANDBY_FILES_PER_ORDER,
  STANDBY_PIECE_ORDER,
  type StandbyChange,
  standbyOrders,
} from "@shared/standby";
import { DATABASE_SIDECARS, hashFile } from "../homeMove/record";
import { privateCopyApart } from "../storage/privateCopyApart";
import type { Endings, Known } from "./known";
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

function lstatOrNull(abs: string): Stats | null {
  try {
    return lstatSync(abs);
  } catch {
    return null;
  }
}

export function isFolder(abs: string): boolean {
  return lstatOrNull(abs)?.isDirectory() ?? false;
}

/** Regular-file size and mtime without following symlinks, or null when missing or not a regular file. */
export function regularFileFacts(abs: string): { size: number; mtimeMs: number } | null {
  const facts = lstatOrNull(abs);
  return facts?.isFile() ? { size: facts.size, mtimeMs: facts.mtimeMs } : null;
}

/** Quiet window after a non-pages database's last watch touch before backing it up. */
export const OTHER_DB_DEBOUNCE_MS = 10_000;

/** Longest a continuously written non-pages database waits between standby backups. */
export const OTHER_DB_MAX_WAIT_MS = 60_000;

/**
 * Maximum concurrent inode watchers held on non-pages SQLite `-wal` sidecars so
 * passive in-place WAL appends (which macOS recursive FSEvents does not report)
 * still feed `DatabaseDebounce` promptly while keeping file descriptors bounded.
 */
export const MAX_EXTERNAL_WAL_WATCHERS = 64;

/**
 * Bounded LRU set of direct file watchers for non-pages SQLite `-wal` files.
 * Watches only regular files (never symlinks or directories) and closes on
 * rename, error, deletion, subtree removal, or cap eviction; any evicted or
 * unwatched database remains covered by `LookThread`'s periodic `-wal` scan.
 */
export class ExternalWalWatchers {
  private readonly watchers = new Map<
    string,
    { walAbs: string; dev: number; ino: number; watcher: FSWatcher }
  >();
  private generation = 0;

  constructor(
    private readonly onTouch: (path: string) => void,
    private readonly options: {
      watchFile: (file: string, listener: (event: string) => void) => FSWatcher;
      maxWatchers?: number;
    },
  ) {}

  ensure(path: string, dbAbs: string): void {
    const cap = this.options.maxWatchers ?? MAX_EXTERNAL_WAL_WATCHERS;
    if (cap <= 0) return;
    const walAbs = `${dbAbs}-wal`;
    const dbStats = lstatOrNull(dbAbs);
    const walStats = dbStats?.isFile() ? lstatOrNull(walAbs) : null;
    if (!walStats?.isFile()) {
      this.unwatch(path);
      return;
    }
    const existing = this.watchers.get(path);
    if (existing) {
      if (
        existing.walAbs === walAbs &&
        existing.dev === walStats.dev &&
        existing.ino === walStats.ino
      ) {
        this.watchers.delete(path);
        this.watchers.set(path, existing);
        return;
      }
      this.unwatch(path);
    }
    const gen = this.generation;
    let watcher: FSWatcher;
    try {
      watcher = this.options.watchFile(walAbs, (event) => {
        if (this.generation !== gen || this.watchers.get(path)?.watcher !== watcher) return;
        if (event === "rename") {
          this.unwatch(path);
          setImmediate(() => {
            if (this.generation === gen && !this.watchers.has(path)) this.ensure(path, dbAbs);
          });
        }
        this.onTouch(path);
      });
    } catch {
      return;
    }
    watcher.on("error", () => {
      if (this.generation !== gen || this.watchers.get(path)?.watcher !== watcher) return;
      this.unwatch(path);
      this.onTouch(path);
    });
    while (this.watchers.size >= cap) {
      const oldest = this.watchers.keys().next().value;
      if (oldest === undefined) break;
      this.unwatch(oldest);
    }
    this.watchers.set(path, { walAbs, dev: walStats.dev, ino: walStats.ino, watcher });
  }

  unwatch(path: string): void {
    const entry = this.watchers.get(path);
    if (!entry) return;
    this.watchers.delete(path);
    try {
      entry.watcher.close();
    } catch {
      // Already closed.
    }
  }

  unwatchSubtree(prefix: string): void {
    const childPrefix = `${prefix}/`;
    for (const path of [...this.watchers.keys()]) {
      if (path === prefix || path.startsWith(childPrefix)) this.unwatch(path);
    }
  }

  clear(): void {
    this.generation += 1;
    for (const entry of this.watchers.values()) {
      try {
        entry.watcher.close();
      } catch {
        // Already closed.
      }
    }
    this.watchers.clear();
  }

  size(): number {
    return this.watchers.size;
  }
}

/**
 * Maximum total local staging bytes held simultaneously across deferred blobs
 * in one incremental batch (beyond the first staged blob) so multiple large
 * non-pages databases flush in safe prefixes instead of exhausting home scratch.
 */
export const BATCH_STAGING_MAX_BYTES = 16 * 1024 * 1024;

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
  private armedDeadline: number | null = null;

  constructor(
    private readonly options: {
      debounceMs: number;
      maxWaitMs: number;
      now: () => number;
      onDue: (paths: string[]) => void;
    },
  ) {}

  touch(path: string): void {
    this.touchMany([path]);
  }

  /**
   * Registers a batch of touched paths in O(K) with at most one timer arming,
   * tracking `armedDeadline` incrementally so bulk scan or watch chunks never
   * rescan all pending entries per path.
   */
  touchMany(paths: Iterable<string>): void {
    const now = this.options.now();
    const oldMin = this.armedDeadline;
    let needsRescan = false;
    let candidateMin: number | null = null;
    for (const path of paths) {
      const existing = this.pending.get(path);
      if (existing) {
        const prev = this.deadlineOf(existing);
        existing.lastAt = now;
        const next = this.deadlineOf(existing);
        if (oldMin !== null && prev <= oldMin && next > prev) {
          needsRescan = true;
        } else if (next < prev && (candidateMin === null || next < candidateMin)) {
          candidateMin = next;
        }
      } else {
        const entry = { firstAt: now, lastAt: now };
        this.pending.set(path, entry);
        const deadline = this.deadlineOf(entry);
        if (candidateMin === null || deadline < candidateMin) candidateMin = deadline;
      }
    }
    if (this.pending.size === 0) return;
    if (needsRescan) {
      this.arm(now);
      return;
    }
    if (candidateMin !== null && (oldMin === null || candidateMin < oldMin)) {
      this.armAt(now, candidateMin);
    }
  }

  /** Drains every pending path immediately, e.g. before `settled()` or a full copy. */
  drainAll(): string[] {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.armedDeadline = null;
    if (this.pending.size === 0) return [];
    const paths = [...this.pending.keys()];
    this.pending.clear();
    return paths;
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.armedDeadline = null;
    this.pending.clear();
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  private deadlineOf(entry: PendingTouch): number {
    return Math.min(entry.lastAt + this.options.debounceMs, entry.firstAt + this.options.maxWaitMs);
  }

  private armAt(now: number, earliest: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.armedDeadline = earliest;
    const wait = Math.max(0, earliest - now);
    const timer = setTimeout(() => {
      if (this.timer !== timer) return;
      this.timer = null;
      this.armedDeadline = null;
      this.flushDue();
    }, wait);
    timer.unref?.();
    this.timer = timer;
  }

  private arm(now: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.armedDeadline = null;
    if (this.pending.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.pending.values()) {
      const deadline = this.deadlineOf(entry);
      if (deadline < earliest) earliest = deadline;
    }
    this.armAt(now, earliest);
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
    readonly reason: string,
  ) {
    // i18n-exempt: internal standby log message, never shown to users.
    super(`snapshot refused for ${path}: ${reason}`);
    this.name = "SnapshotRefused";
  }
}

export type BatchEntry =
  | {
      kind: "pages";
      seq: number;
      at: number;
      path: string;
      pageSize: number;
      dbPages: number;
      bytes: number;
    }
  | { kind: "touch"; seq: number; at: number; path: string; bytes: number };

export type PendingBlob =
  | { kind: "buffer"; sha256: string; data: Buffer }
  | { kind: "file"; sha256: string; path: string; size: number };

export type BuiltChange = { change: StandbyChange | null; blob?: PendingBlob };

type ResolvedPrefixEntry =
  | { kind: "pages"; change: StandbyChange; blob?: PendingBlob; wireBytes: number }
  | {
      kind: "touch";
      path: string;
      change: StandbyChange | null;
      blob?: PendingBlob;
      ops: readonly BatchOp[];
      wireBytes: number;
    };

function pathOverlapsSet(path: string, skipped: ReadonlySet<string>): boolean {
  if (skipped.has(path)) return true;
  for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
    if (skipped.has(path.slice(0, slash))) return true;
  }
  const prefix = `${path}/`;
  for (const other of skipped) {
    if (other.startsWith(prefix)) return true;
  }
  return false;
}

function pathsOverlapStrict(a: string, b: string): boolean {
  if (a === b) return false;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Selects a candidate batch after `ack` and resolves every entry locally before
 * any blob crosses to the keeper: coalesced touches never skip an earlier touch
 * whose final occurrence sits past a wire-byte or staging-byte cutoff,
 * unaffected snapshots are reused across narrowing passes, a previously refused
 * non-overlapping path is probed first to avoid repeating wasted backups of
 * earlier healthy entries, local staging is bounded by `maxStagingBytes` (and
 * commits a safe prefix before a refusal whenever earlier entries already hold
 * local scratch), and any aborting error releases all local staging files.
 */
export async function resolveBatchPrefix(options: {
  entries: readonly BatchEntry[];
  ack: number;
  initialAt: number;
  pieceBytes: number;
  maxStagingBytes?: number;
  preferFirstPath?: string | null;
  readPages: (entry: Extract<BatchEntry, { kind: "pages" }>) => Buffer;
  fileChange: (
    entry: Extract<BatchEntry, { kind: "touch" }>,
    sentNow: BatchSent,
    onRelease: (release: () => Promise<void>) => void,
  ) => Promise<BuiltChange>;
}): Promise<{
  changes: StandbyChange[];
  pendingBlobs: PendingBlob[];
  sentNow: BatchSent;
  last: number;
  lastAt: number;
  releaseAll: () => Promise<void>;
}> {
  const { entries, ack, initialAt, pieceBytes, preferFirstPath } = options;
  let effectiveMaxStaging = options.maxStagingBytes ?? BATCH_STAGING_MAX_BYTES;
  const batch: BatchEntry[] = [];
  for (let queuedBytes = 0, i = 0; i < entries.length; i += 1) {
    const entry = entries[i] as BatchEntry;
    if (entry.seq <= ack) continue;
    if (queuedBytes >= pieceBytes || batch.length >= STANDBY_FILES_PER_ORDER) break;
    batch.push(entry);
    queuedBytes += entry.bytes;
  }
  const entryReleases = new Map<number, (() => Promise<void>)[]>();
  const entryLeaseBytes = new Map<number, number>();
  const trackReleaseFor = (seq: number) => (release: () => Promise<void>) => {
    let list = entryReleases.get(seq);
    if (!list) {
      list = [];
      entryReleases.set(seq, list);
    }
    list.push(release);
  };
  const releaseSeq = async (seq: number) => {
    entryLeaseBytes.delete(seq);
    const list = entryReleases.get(seq);
    if (!list) return;
    entryReleases.delete(seq);
    for (const release of list) await release();
  };
  const releaseAll = async () => {
    for (const seq of [...entryReleases.keys()]) await releaseSeq(seq);
  };
  const stagedSizeOf = (blob: PendingBlob | undefined): number =>
    blob?.kind === "file" ? blob.size : 0;
  const totalLiveLeasedBytes = (): number => {
    let total = 0;
    for (const size of entryLeaseBytes.values()) total += size;
    return total;
  };
  const hasLaterLeases = (afterSeq: number): boolean => {
    for (const seq of entryReleases.keys()) {
      if (seq > afterSeq) return true;
    }
    return false;
  };
  const resolved = new Map<number, ResolvedPrefixEntry>();
  const releaseLaterLeases = async (afterSeq: number) => {
    for (const seq of [...entryReleases.keys()]) {
      if (seq > afterSeq) {
        resolved.delete(seq);
        await releaseSeq(seq);
      }
    }
  };
  const invalidateOverlapping = async (skipped: ReadonlySet<string>) => {
    for (const [seq, cached] of [...resolved.entries()]) {
      if (cached.kind !== "pages" && pathOverlapsSet(cached.path, skipped)) {
        resolved.delete(seq);
        await releaseSeq(seq);
      }
    }
  };
  try {
    // Probe a previously refused path first when no earlier entry in the batch
    // has a strict ancestor/descendant overlap, avoiding repeated local backups
    // of earlier changing healthy databases while the refusal persists.
    if (preferFirstPath) {
      let targetIndex = -1;
      for (let i = 0; i < batch.length; i += 1) {
        const entry = batch[i];
        if (entry?.kind === "touch" && entry.path === preferFirstPath) targetIndex = i;
      }
      if (targetIndex > 0) {
        let overlaps = false;
        for (let i = 0; i < targetIndex; i += 1) {
          const entry = batch[i];
          if (entry?.kind === "touch" && pathsOverlapStrict(entry.path, preferFirstPath)) {
            overlaps = true;
            break;
          }
        }
        if (!overlaps) {
          const target = batch[targetIndex] as Extract<BatchEntry, { kind: "touch" }>;
          const probeSent = new BatchSent();
          const built = await options.fileChange(target, probeSent, trackReleaseFor(target.seq));
          const leaseSize = stagedSizeOf(built.blob);
          if (leaseSize > 0) entryLeaseBytes.set(target.seq, leaseSize);
          const wireBytes =
            built.change && "data" in built.change && built.change.data
              ? built.change.data.length
              : 0;
          resolved.set(target.seq, {
            kind: "touch",
            path: target.path,
            change: built.change,
            ...(built.blob ? { blob: built.blob } : {}),
            ops: probeSent.opsSince(0),
            wireBytes,
          });
        }
      }
    }
    let limit = batch.length;
    for (;;) {
      const lastTouch = new Map<string, number>();
      for (let i = 0; i < limit; i += 1) {
        const entry = batch[i];
        if (entry?.kind === "touch") lastTouch.set(entry.path, entry.seq);
      }
      const skipped = new Set<string>();
      const changes: StandbyChange[] = [];
      const pendingBlobs: PendingBlob[] = [];
      const sentNow = new BatchSent();
      let last = ack;
      let lastAt = initialAt;
      let bytes = 0;
      let stagedBytes = 0;
      let narrowed = false;
      for (let index = 0; index < limit; index += 1) {
        const entry = batch[index] as BatchEntry;
        if (bytes >= pieceBytes || (stagedBytes > 0 && stagedBytes >= effectiveMaxStaging)) {
          if (skipped.size > 0) {
            await invalidateOverlapping(skipped);
            limit = index;
            narrowed = true;
          }
          break;
        }
        if (entry.kind === "pages") {
          last = entry.seq;
          lastAt = entry.at;
          const cached = resolved.get(entry.seq);
          if (cached?.kind === "pages") {
            changes.push(cached.change);
            if (cached.blob) pendingBlobs.push(cached.blob);
            bytes += cached.wireBytes;
            continue;
          }
          const packed = options.readPages(entry);
          const base = {
            kind: "pages" as const,
            seq: entry.seq,
            at: entry.at,
            path: entry.path,
            pageSize: entry.pageSize,
            dbPages: entry.dbPages,
          };
          let change: StandbyChange;
          let blob: PendingBlob | undefined;
          let wireBytes = 0;
          if (packed.length <= pieceBytes / 2) {
            change = { ...base, pages: unpackToWire(packed, entry.pageSize) };
            wireBytes = packed.length;
          } else {
            const sha256 = createHash("sha256").update(packed).digest("hex");
            change = { ...base, blob: sha256 };
            blob = { kind: "buffer", sha256, data: packed };
          }
          resolved.set(entry.seq, {
            kind: "pages",
            change,
            ...(blob ? { blob } : {}),
            wireBytes,
          });
          changes.push(change);
          if (blob) pendingBlobs.push(blob);
          bytes += wireBytes;
          continue;
        }
        if (lastTouch.get(entry.path) !== entry.seq) {
          skipped.add(entry.path);
          last = entry.seq;
          lastAt = entry.at;
          continue;
        }
        const cached = resolved.get(entry.seq);
        if (cached?.kind === "touch") {
          skipped.delete(entry.path);
          sentNow.replayOps(cached.ops);
          last = entry.seq;
          lastAt = entry.at;
          if (cached.change) {
            changes.push(cached.change);
            if (cached.blob) {
              pendingBlobs.push(cached.blob);
              stagedBytes += stagedSizeOf(cached.blob);
            }
            bytes += cached.wireBytes;
          }
          continue;
        }
        // Release any later-seq cached/probed leases if total live scratch already
        // reached effectiveMaxStaging so an earlier outstanding touch is never starved.
        if (hasLaterLeases(entry.seq) && totalLiveLeasedBytes() >= effectiveMaxStaging) {
          await releaseLaterLeases(entry.seq);
        }
        const opStart = sentNow.opsLength();
        let built: BuiltChange;
        let rescuedByLaterRelease = false;
        try {
          built = await options.fileChange(entry, sentNow, trackReleaseFor(entry.seq));
        } catch (error) {
          await releaseSeq(entry.seq);
          if (error instanceof SnapshotRefused && hasLaterLeases(entry.seq)) {
            // A later cached/probed snapshot (e.g. from a prior narrowing pass or
            // probe) may be holding scratch under a quota smaller than effectiveMaxStaging:
            // release all later leases and retry this earliest touch once.
            await releaseLaterLeases(entry.seq);
            try {
              built = await options.fileChange(entry, sentNow, trackReleaseFor(entry.seq));
              rescuedByLaterRelease = true;
            } catch (retryError) {
              await releaseSeq(entry.seq);
              if (retryError instanceof SnapshotRefused && stagedBytes > 0 && last > ack) {
                effectiveMaxStaging = Math.min(effectiveMaxStaging, stagedBytes);
                if (skipped.size > 0) {
                  await invalidateOverlapping(skipped);
                  limit = index;
                  narrowed = true;
                }
                break;
              }
              throw retryError;
            }
          } else if (error instanceof SnapshotRefused && stagedBytes > 0 && last > ack) {
            // An earlier prefix already holds local staging bytes (which may be
            // exhausting scratch): lower the batch's live staging cap and flush
            // that safe prefix before retrying here, never applying past the refusal.
            effectiveMaxStaging = Math.min(effectiveMaxStaging, stagedBytes);
            if (skipped.size > 0) {
              await invalidateOverlapping(skipped);
              limit = index;
              narrowed = true;
            }
            break;
          } else {
            throw error;
          }
        }
        skipped.delete(entry.path);
        const leaseSize = stagedSizeOf(built.blob);
        if (leaseSize > 0) {
          entryLeaseBytes.set(entry.seq, leaseSize);
          if (rescuedByLaterRelease) {
            effectiveMaxStaging = Math.min(effectiveMaxStaging, stagedBytes + leaseSize);
          }
        }
        const wireBytes =
          built.change && "data" in built.change && built.change.data
            ? built.change.data.length
            : 0;
        resolved.set(entry.seq, {
          kind: "touch",
          path: entry.path,
          change: built.change,
          ...(built.blob ? { blob: built.blob } : {}),
          ops: sentNow.opsSince(opStart),
          wireBytes,
        });
        last = entry.seq;
        lastAt = entry.at;
        if (built.change) {
          changes.push(built.change);
          if (built.blob) {
            pendingBlobs.push(built.blob);
            stagedBytes += leaseSize;
          }
          bytes += wireBytes;
        }
      }
      if (!narrowed) {
        // Release any pre-resolved staging files sitting past the chosen prefix immediately.
        for (const seq of [...entryReleases.keys()]) {
          if (seq > last) await releaseSeq(seq);
        }
        return { changes, pendingBlobs, sentNow, last, lastAt, releaseAll };
      }
    }
  } catch (error) {
    await releaseAll();
    throw error;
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
 * Tracks path-keyed state indexed by parent directory so leaf deletions are
 * O(1) and directory deletions visit only their own descendants rather than
 * scanning the entire map on every `gone` entry.
 */
export class PathIndex<T> {
  private readonly files = new Map<string, T>();
  private readonly children = new Map<string, Set<string>>();

  get size(): number {
    return this.files.size;
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  get(path: string): T | undefined {
    return this.files.get(path);
  }

  keys(): IterableIterator<string> {
    return this.files.keys();
  }

  set(path: string, value: T): void {
    const had = this.files.has(path);
    this.files.set(path, value);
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

  /** Removes `path` and every descendant under `path`, returning how many entries were visited. */
  deleteSubtree(path: string): number {
    let visited = 1;
    const existed = this.files.delete(path);
    const direct = this.children.get(path);
    if (direct) {
      const stack = [...direct];
      this.children.delete(path);
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current) continue;
        visited += 1;
        this.files.delete(current);
        const nested = this.children.get(current);
        if (nested) {
          this.children.delete(current);
          for (const item of nested) stack.push(item);
        }
      }
    }
    if (!existed && !direct) return visited;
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
    return visited;
  }

  clear(): void {
    this.files.clear();
    this.children.clear();
  }
}

export class SentIndex extends PathIndex<Known> {
  static fromMap(entries: ReadonlyMap<string, Known>): SentIndex {
    const index = new SentIndex();
    for (const [path, known] of entries) index.set(path, known);
    return index;
  }
}

type BatchOp = { kind: "set"; path: string; known: Known } | { kind: "gone"; path: string };

/**
 * Tracks in-order successes and deletions during one `sendBatch` so lookups are
 * O(path depth) and bulk directory deletions stay subtree-bounded in `SentIndex`.
 */
export class BatchSent {
  private step = 0;
  private readonly latest = new Map<string, { step: number; op: BatchOp }>();
  private readonly order: BatchOp[] = [];

  opsLength(): number {
    return this.order.length;
  }

  opsSince(start: number): readonly BatchOp[] {
    return this.order.slice(start);
  }

  replayOps(ops: readonly BatchOp[]): void {
    for (const op of ops) {
      if (op.kind === "set") this.markSet(op.path, op.known);
      else this.markGone(op.path);
    }
  }

  markSet(path: string, known: Known): void {
    this.step += 1;
    const op: BatchOp = { kind: "set", path, known };
    this.latest.set(path, { step: this.step, op });
    this.order.push(op);
  }

  markGone(path: string): void {
    this.step += 1;
    const op: BatchOp = { kind: "gone", path };
    this.latest.set(path, { step: this.step, op });
    this.order.push(op);
  }

  known(sent: PathIndex<Known>, path: string): Known | undefined {
    let bestStep = 0;
    let bestKnown: Known | undefined;
    const exact = this.latest.get(path);
    if (exact) {
      bestStep = exact.step;
      bestKnown = exact.op.kind === "set" ? exact.op.known : undefined;
    }
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const ancestor = this.latest.get(path.slice(0, slash));
      if (ancestor && ancestor.op.kind === "gone" && ancestor.step > bestStep) {
        bestStep = ancestor.step;
        bestKnown = undefined;
      }
    }
    if (bestStep > 0) return bestKnown;
    return sent.get(path);
  }

  applyTo(sent: PathIndex<Known>): { sentVisited: number } {
    let sentVisited = 0;
    for (const op of this.order) {
      if (op.kind === "set") sent.set(op.path, op.known);
      else sentVisited += sent.deleteSubtree(op.path);
    }
    return { sentVisited };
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

  async acquire(
    key: string,
    abs: string,
  ): Promise<{ backup: BackedUpDb; release: () => Promise<void> }> {
    let entry = this.active.get(key);
    if (!entry) {
      const dest = join(this.dir(), randomUUID());
      entry = { promise: this.backup(abs, dest), refs: 0 };
      this.active.set(key, entry);
    }
    entry.refs += 1;
    let backup: BackedUpDb | undefined;
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      entry.refs -= 1;
      if (entry.refs === 0) {
        if (this.active.get(key) === entry) this.active.delete(key);
        if (backup?.kind === "ok") await rm(backup.copy, { force: true }).catch(() => {});
      }
    };
    try {
      backup = await entry.promise;
      return { backup, release };
    } catch (error) {
      await release();
      throw error;
    }
  }

  async use<T>(key: string, abs: string, read: (backup: BackedUpDb) => Promise<T>): Promise<T> {
    const { backup, release } = await this.acquire(key, abs);
    try {
      return await read(backup);
    } finally {
      await release();
    }
  }

  clear(): void {
    this.active.clear();
  }
}

/**
 * Builds the standby change for one non-pages SQLite database touch using the
 * shared backup cache, deferring blob transfer until the whole batch resolves
 * and returning `"plain"` if SQLite reports `SQLITE_NOTADB`.
 */
export async function buildDatabaseChange(options: {
  backups: SharedDatabaseBackups;
  key: string;
  abs: string;
  base: { seq: number; at: number; path: string };
  before: Known | undefined;
  sentNow: BatchSent;
  pieceBytes: number;
  onRelease: (release: () => Promise<void>) => void;
}): Promise<BuiltChange | "plain"> {
  const { backups, key, abs, base, before, sentNow, pieceBytes, onRelease } = options;
  const { backup, release } = await backups.acquire(key, abs);
  let handedOff = false;
  try {
    if (backup.kind === "not-database") return "plain";
    if (backup.kind === "gone") {
      sentNow.markGone(base.path);
      return { change: { kind: "gone", ...base } };
    }
    if (backup.kind === "refused") throw new SnapshotRefused(base.path, backup.error);
    sentNow.markSet(base.path, { size: backup.size, sha256: backup.sha256 });
    if (before?.sha256 === backup.sha256) return { change: null };
    if (backup.size <= pieceBytes / 2) {
      const data = await readFile(backup.copy);
      return {
        change: {
          kind: "file",
          ...base,
          sha256: backup.sha256,
          size: data.length,
          data: data.toString("base64"),
        },
      };
    }
    handedOff = true;
    onRelease(release);
    return {
      change: { kind: "file", ...base, sha256: backup.sha256, size: backup.size },
      blob: { kind: "file", sha256: backup.sha256, path: backup.copy, size: backup.size },
    };
  } finally {
    if (!handedOff) await release();
  }
}

/** Sends a Buffer blob in `pieceBytes` slices over `STANDBY_PIECE_ORDER`, returning its SHA-256. */
export async function sendBlobPieces(
  ask: (channel: string, args: unknown) => Promise<unknown>,
  data: Buffer,
  pieceBytes: number,
): Promise<string> {
  const sha256 = createHash("sha256").update(data).digest("hex");
  let offset = 0;
  do {
    const piece = data.subarray(offset, offset + pieceBytes);
    const answer = standbyOrders[STANDBY_PIECE_ORDER].response.parse(
      await ask(STANDBY_PIECE_ORDER, [
        { sha256, size: data.length, offset, data: piece.toString("base64") },
      ]),
    );
    offset += piece.length;
    if (answer.complete) break;
  } while (offset < data.length);
  return sha256;
}

/** Streams a file on disk in `pieceBytes` slices over `STANDBY_PIECE_ORDER`. */
export async function sendFileBlobPieces(
  ask: (channel: string, args: unknown) => Promise<unknown>,
  abs: string,
  sha256: string,
  size: number,
  pieceBytes: number,
): Promise<void> {
  const handle = await open(abs, "r");
  try {
    let offset = 0;
    do {
      const buffer = Buffer.alloc(Math.min(pieceBytes, size - offset));
      const { bytesRead } = buffer.length
        ? await handle.read(buffer, 0, buffer.length, offset)
        : { bytesRead: 0 };
      const answer = standbyOrders[STANDBY_PIECE_ORDER].response.parse(
        await ask(STANDBY_PIECE_ORDER, [
          { sha256, size, offset, data: buffer.subarray(0, bytesRead).toString("base64") },
        ]),
      );
      offset += bytesRead;
      if (answer.complete || bytesRead === 0) break;
    } while (offset < size);
  } finally {
    await handle.close();
  }
}

/**
 * Reads or stages a plain (non-database) record file for incremental apply,
 * confirming source absence via `isConfirmedAbsent` before emitting `gone` so
 * staging-destination errors raise `SnapshotRefused` instead, and deferring
 * blob upload until the full candidate batch resolves.
 */
export async function buildPlainFileChange(options: {
  abs: string;
  size: number;
  base: { seq: number; at: number; path: string };
  before: Known | undefined;
  sentNow: BatchSent;
  endings: Endings;
  stagingDir: string;
  pieceBytes: number;
  onRelease: (release: () => Promise<void>) => void;
}): Promise<BuiltChange> {
  const { abs, size, base, before, sentNow, endings, stagingDir, pieceBytes, onRelease } = options;
  if (size <= pieceBytes / 2) {
    let data: Buffer;
    try {
      data = await readFile(abs);
    } catch (error) {
      if (await isConfirmedAbsent(abs)) {
        sentNow.markGone(base.path);
        return { change: { kind: "gone", ...base } };
      }
      throw new SnapshotRefused(base.path, error instanceof Error ? error.message : String(error));
    }
    const known = endings.of(data);
    sentNow.markSet(base.path, known);
    if (before?.sha256 === known.sha256) return { change: null };
    if (data.length <= pieceBytes / 2) {
      return {
        change: {
          kind: "file",
          ...base,
          sha256: known.sha256,
          size: data.length,
          data: data.toString("base64"),
        },
      };
    }
    return {
      change: { kind: "file", ...base, sha256: known.sha256, size: data.length },
      blob: { kind: "buffer", sha256: known.sha256, data },
    };
  }
  const own = join(stagingDir, "now", randomUUID());
  let handedOff = false;
  const release = () => rm(own, { force: true }).catch(() => {});
  try {
    try {
      await mkdir(dirname(own), { recursive: true, mode: 0o700 });
      await privateCopyApart(abs, own);
    } catch (error) {
      if (await isConfirmedAbsent(abs)) {
        sentNow.markGone(base.path);
        return { change: { kind: "gone", ...base } };
      }
      throw new SnapshotRefused(base.path, error instanceof Error ? error.message : String(error));
    }
    const known = await endings.ofFile(own);
    sentNow.markSet(base.path, known);
    if (before?.sha256 === known.sha256) return { change: null };
    handedOff = true;
    onRelease(release);
    return {
      change: { kind: "file", ...base, sha256: known.sha256, size: known.size },
      blob: { kind: "file", sha256: known.sha256, path: own, size: known.size },
    };
  } finally {
    if (!handedOff) await release();
  }
}
