import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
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
    readonly reason: string,
  ) {
    // i18n-exempt: internal standby log message, never shown to users.
    super(`snapshot refused for ${path}: ${reason}`);
    this.name = "SnapshotRefused";
  }
}

/** Reason prefix for files deferred behind a file-to-directory swap while an unrelated refusal blocks fullCopy. */
export const DIR_SWAP_REFUSAL = "dir-swap:";

/** Whether `refused` contains any entry whose reason is outside `DIR_SWAP_REFUSAL`. */
export function hasUnrelatedRefusalReason(refused: PathIndex<string>): boolean {
  for (const [, reason] of refused.entries()) {
    if (!reason.startsWith(DIR_SWAP_REFUSAL)) return true;
  }
  return false;
}

/**
 * Throws either a `SnapshotRefused` (deferring only `entryPath` while an unrelated refusal blocks
 * `fullCopy` on a sealed-progress keeper) or `DirectoryReplacedFile` (triggering `fullCopy`).
 */
export function failOrDeferDirSwap(
  conflictRoot: string,
  entryPath: string,
  tracksSealed: boolean,
  sentNow: BatchSent,
  refused: PathIndex<string>,
): never {
  if (tracksSealed && sentNow.hasUnrelatedRefusal(refused, DIR_SWAP_REFUSAL)) {
    throw new SnapshotRefused(entryPath, `${DIR_SWAP_REFUSAL}${conflictRoot}`);
  }
  throw new DirectoryReplacedFile(conflictRoot, entryPath);
}

/**
 * Finds the nearest slash-ancestor of `path` that is known or previously sent as a regular file.
 */
export function findFileAncestor(
  path: string,
  sentNow: BatchSent,
  sent: PathIndex<Known>,
  everFile: PathIndex<true>,
): string | null {
  for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
    const ancestor = path.slice(0, slash);
    if (sentNow.known(sent, ancestor) !== undefined || everFile.has(ancestor)) return ancestor;
  }
  return null;
}

/** A file path that the keeper may hold as a regular file was replaced by a live directory: reconcile via fullCopy instead of recursive `gone`. */
export class DirectoryReplacedFile extends Error {
  readonly blockedPath: string;
  constructor(
    readonly path: string,
    blockedPath = path,
  ) {
    // i18n-exempt: internal standby log message, never shown to users.
    super(`file replaced by live directory at ${path}`);
    this.name = "DirectoryReplacedFile";
    this.blockedPath = blockedPath;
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

type ResolvedPrefixEntry =
  | { kind: "pages"; change: StandbyChange; wireBytes: number }
  | {
      kind: "touch";
      path: string;
      change: StandbyChange | null;
      ops: readonly BatchOp[];
      wireBytes: number;
    }
  | { kind: "refused"; path: string; error: SnapshotRefused };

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

/**
 * Selects a candidate batch after `ack` and resolves a prefix whose coalesced
 * touches never skip an earlier touch whose final occurrence sits past a
 * wire-byte or older-keeper refusal cutoff, reusing already-resolved snapshots
 * and blob transfers across narrowing passes for unaffected paths.
 */
export async function resolveBatchPrefix(options: {
  entries: readonly BatchEntry[];
  ack: number;
  initialAt: number;
  pieceBytes: number;
  tracksSealed: boolean;
  readPages: (entry: Extract<BatchEntry, { kind: "pages" }>) => Buffer;
  sendBlob: (data: Buffer) => Promise<string>;
  fileChange: (
    entry: Extract<BatchEntry, { kind: "touch" }>,
    sentNow: BatchSent,
  ) => Promise<StandbyChange | null>;
  onRefused: (error: SnapshotRefused) => void;
}): Promise<{
  changes: StandbyChange[];
  sentNow: BatchSent;
  last: number;
  lastAt: number;
}> {
  const { entries, ack, initialAt, pieceBytes, tracksSealed } = options;
  const batch: BatchEntry[] = [];
  for (let queuedBytes = 0, i = 0; i < entries.length; i += 1) {
    const entry = entries[i] as BatchEntry;
    if (entry.seq <= ack) continue;
    if (queuedBytes >= pieceBytes || batch.length >= STANDBY_FILES_PER_ORDER) break;
    batch.push(entry);
    queuedBytes += entry.bytes;
  }
  const resolved = new Map<number, ResolvedPrefixEntry>();
  const invalidateOverlapping = (skipped: ReadonlySet<string>) => {
    for (const [seq, cached] of resolved) {
      if (cached.kind !== "pages" && pathOverlapsSet(cached.path, skipped)) {
        resolved.delete(seq);
      }
    }
  };
  let limit = batch.length;
  for (;;) {
    const { firstTouch, lastTouch } = touchBounds(batch, limit);
    const skipped = new Set<string>();
    const changes: StandbyChange[] = [];
    const sentNow = new BatchSent();
    let last = ack;
    let lastAt = initialAt;
    let bytes = 0;
    let narrowed = false;
    for (let index = 0; index < limit; index += 1) {
      const entry = batch[index] as BatchEntry;
      if (bytes >= pieceBytes) {
        if (skipped.size > 0) {
          invalidateOverlapping(skipped);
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
        let wireBytes = 0;
        if (packed.length <= pieceBytes / 2) {
          change = { ...base, pages: unpackToWire(packed, entry.pageSize) };
          wireBytes = packed.length;
        } else {
          change = { ...base, blob: await options.sendBlob(packed) };
        }
        resolved.set(entry.seq, { kind: "pages", change, wireBytes });
        changes.push(change);
        bytes += wireBytes;
        continue;
      }
      if (lastTouch.get(entry.path) !== entry.seq) {
        skipped.add(entry.path);
        last = entry.seq;
        lastAt = entry.at;
        continue;
      }
      skipped.delete(entry.path);
      const cached = resolved.get(entry.seq);
      if (cached?.kind === "touch") {
        sentNow.replayOps(cached.ops);
        last = entry.seq;
        lastAt = entry.at;
        if (cached.change) {
          changes.push(cached.change);
          bytes += cached.wireBytes;
        }
        continue;
      }
      let change: StandbyChange | null;
      const opStart = sentNow.opsLength();
      try {
        if (cached?.kind === "refused") throw cached.error;
        change = await options.fileChange(entry, sentNow);
      } catch (error) {
        if (error instanceof SnapshotRefused) {
          if (cached?.kind !== "refused") {
            resolved.set(entry.seq, { kind: "refused", path: entry.path, error });
            options.onRefused(error);
          }
          if (!tracksSealed) {
            if (last > ack && firstTouch.get(entry.path) === entry.seq) {
              if (skipped.size > 0) {
                invalidateOverlapping(skipped);
                limit = index;
                narrowed = true;
              }
              break;
            }
            throw error;
          }
          last = entry.seq;
          lastAt = entry.at;
          sentNow.markRefused(entry.path, error.reason);
          continue;
        }
        throw error;
      }
      const wireBytes = change && "data" in change && change.data ? change.data.length : 0;
      resolved.set(entry.seq, {
        kind: "touch",
        path: entry.path,
        change,
        ops: sentNow.opsSince(opStart),
        wireBytes,
      });
      last = entry.seq;
      lastAt = entry.at;
      if (change) {
        changes.push(change);
        bytes += wireBytes;
      }
    }
    if (!narrowed) return { changes, sentNow, last, lastAt };
  }
}

/** Computes first and last touch sequence numbers for each path within `entries[0..limit)`. */
export function touchBounds(
  entries: readonly { kind: string; seq: number; path: string }[],
  limit = entries.length,
): { firstTouch: Map<string, number>; lastTouch: Map<string, number> } {
  const firstTouch = new Map<string, number>();
  const lastTouch = new Map<string, number>();
  for (let i = 0; i < limit; i += 1) {
    const entry = entries[i];
    if (entry?.kind !== "touch") continue;
    if (!firstTouch.has(entry.path)) firstTouch.set(entry.path, entry.seq);
    lastTouch.set(entry.path, entry.seq);
  }
  return { firstTouch, lastTouch };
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

  /** Whether `path` or any slash-ancestor of `path` is stored in the index, in O(path depth). */
  hasAncestorOrSelf(path: string): boolean {
    if (this.files.has(path)) return true;
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      if (this.files.has(path.slice(0, slash))) return true;
    }
    return false;
  }

  /**
   * Stores `path` as a subtree root, removing any narrower descendants in
   * O(|matched descendants|) time. No-op if `path` or an ancestor is already stored.
   */
  addRoot(path: string, value: T): { added: boolean; visited: number } {
    if (this.hasAncestorOrSelf(path)) return { added: false, visited: 1 };
    const visited = this.deleteSubtree(path);
    this.set(path, value);
    return { added: true, visited };
  }

  get(path: string): T | undefined {
    return this.files.get(path);
  }

  keys(): IterableIterator<string> {
    return this.files.keys();
  }

  entries(): IterableIterator<[string, T]> {
    return this.files.entries();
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

  /** Removes only `path` (preserving any descendants under `path/`), returning visited entries. */
  deleteExact(path: string): number {
    const existed = this.files.delete(path);
    if (!existed || this.children.has(path)) return 1;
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
    return 1;
  }

  /** Collects every stored key at or under `path` into `out`, returning visited entries. */
  collectSubtreeKeys(path: string, out: Set<string>): number {
    let visited = 1;
    if (this.files.has(path)) out.add(path);
    const direct = this.children.get(path);
    if (!direct) return visited;
    const stack = [...direct];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) continue;
      visited += 1;
      if (this.files.has(current)) out.add(current);
      const nested = this.children.get(current);
      if (nested) for (const item of nested) stack.push(item);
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

type BatchOp =
  | { kind: "set"; path: string; known: Known }
  | { kind: "gone"; path: string }
  | { kind: "cleared"; path: string }
  | { kind: "refused"; path: string; reason: string };

/**
 * Tracks in-order successes, deletions, and snapshot refusals during one
 * `sendBatch` so lookups are O(path depth), bulk deletions stay subtree-bounded
 * for both cached snapshots and refused paths, and observed ordering (such as
 * parent `gone` followed by child `refused`) is preserved.
 */
export class BatchSent {
  private step = 0;
  private readonly latest = new Map<string, { step: number; op: BatchOp }>();
  private readonly order: BatchOp[] = [];
  private refusedCount = 0;

  get hasRefusals(): boolean {
    return this.refusedCount > 0;
  }

  opsLength(): number {
    return this.order.length;
  }

  opsSince(start: number): readonly BatchOp[] {
    return this.order.slice(start);
  }

  replayOps(ops: readonly BatchOp[]): void {
    for (const op of ops) {
      if (op.kind === "set") this.markSet(op.path, op.known);
      else if (op.kind === "gone") this.markGone(op.path);
      else if (op.kind === "cleared") this.markClearedExact(op.path);
      else this.markRefused(op.path, op.reason);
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

  /** Clears a stale exact-path refusal (e.g. file replaced by a live directory) without erasing descendants. */
  markClearedExact(path: string): void {
    this.step += 1;
    const op: BatchOp = { kind: "cleared", path };
    this.order.push(op);
  }

  markRefused(path: string, reason: string): void {
    this.step += 1;
    this.refusedCount += 1;
    const op: BatchOp = { kind: "refused", path, reason };
    this.latest.set(path, { step: this.step, op });
    this.order.push(op);
  }

  known(sent: PathIndex<Known>, path: string): Known | undefined {
    let bestStep = 0;
    let bestKnown: Known | undefined;
    const exact = this.latest.get(path);
    if (exact && exact.op.kind !== "refused") {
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

  /**
   * Records refusals still active at the end of this batch before sending
   * `APPLY` so a lost answer preserves them across reconnect without
   * prematurely discarding earlier refusals.
   */
  recordRefusals(refused: PathIndex<string>): void {
    const net = new PathIndex<string>();
    for (const op of this.order) {
      if (op.kind === "refused") net.set(op.path, op.reason);
      else if (op.kind === "cleared") net.deleteExact(op.path);
      else net.deleteSubtree(op.path);
    }
    for (const path of net.keys()) {
      const reason = net.get(path);
      if (reason !== undefined) refused.set(path, reason);
    }
  }

  /**
   * Predicts whether `existingRefused` will still be non-empty after `applyTo`
   * runs, returning both the boolean result and how many candidates were
   * examined in `existingRefused`, in O(|batch| + |matched|).
   */
  predictRemainingRefused(existingRefused: PathIndex<string>): {
    remaining: boolean;
    refusedVisited: number;
  } {
    const net = new PathIndex<string>();
    const cleared = new Set<string>();
    let refusedVisited = 0;
    for (const op of this.order) {
      if (op.kind === "refused") {
        net.set(op.path, op.reason);
      } else if (op.kind === "cleared") {
        net.deleteExact(op.path);
        if (existingRefused.size > 0) {
          refusedVisited += 1;
          if (existingRefused.has(op.path)) cleared.add(op.path);
        }
      } else {
        net.deleteSubtree(op.path);
        if (existingRefused.size > 0) {
          refusedVisited += existingRefused.collectSubtreeKeys(op.path, cleared);
        }
      }
    }
    return { remaining: net.size > 0 || cleared.size < existingRefused.size, refusedVisited };
  }

  /** Whether `existingRefused` will still be non-empty after `applyTo` runs, in O(|batch| + |matched|). */
  hasRemainingRefused(existingRefused: PathIndex<string>): boolean {
    return this.predictRemainingRefused(existingRefused).remaining;
  }

  /**
   * Whether any refusal active after this batch's ops so far (either newly
   * recorded in this batch or still present in `existingRefused`) has a reason
   * outside `excludedPrefix` (used to distinguish unrelated DB/file refusals
   * from deferred file-to-directory swaps).
   */
  hasUnrelatedRefusal(existingRefused: PathIndex<string>, excludedPrefix: string): boolean {
    const net = new PathIndex<string>();
    const cleared = new Set<string>();
    for (const op of this.order) {
      if (op.kind === "refused") {
        net.set(op.path, op.reason);
      } else if (op.kind === "cleared") {
        net.deleteExact(op.path);
        if (existingRefused.has(op.path)) cleared.add(op.path);
      } else {
        net.deleteSubtree(op.path);
        if (existingRefused.size > 0) existingRefused.collectSubtreeKeys(op.path, cleared);
      }
    }
    for (const [, reason] of net.entries()) {
      if (!reason.startsWith(excludedPrefix)) return true;
    }
    for (const [path, reason] of existingRefused.entries()) {
      if (cleared.has(path)) continue;
      if (!reason.startsWith(excludedPrefix)) return true;
    }
    return false;
  }

  /** Records regular files about to be sent so a lost reply still remembers potential file ancestors. */
  recordSentFiles(everFile: PathIndex<true>): void {
    for (const op of this.order) {
      if (op.kind === "set") everFile.set(op.path, true);
    }
  }

  applyTo(
    sent: PathIndex<Known>,
    refused?: PathIndex<string>,
    everFile?: PathIndex<true>,
  ): { sentVisited: number; refusedVisited: number } {
    let sentVisited = 0;
    let refusedVisited = 0;
    for (const op of this.order) {
      if (op.kind === "set") {
        sent.set(op.path, op.known);
        everFile?.set(op.path, true);
        if (refused) refusedVisited += refused.deleteSubtree(op.path);
      } else if (op.kind === "gone") {
        sentVisited += sent.deleteSubtree(op.path);
        everFile?.deleteSubtree(op.path);
        if (refused) refusedVisited += refused.deleteSubtree(op.path);
      } else if (op.kind === "cleared") {
        if (refused) refusedVisited += refused.deleteExact(op.path);
      } else if (refused) {
        refused.set(op.path, op.reason);
      }
    }
    return { sentVisited, refusedVisited };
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
 * staging-destination errors raise `SnapshotRefused` instead.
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
  inlineChange: (data: Buffer, sha256: string) => Promise<StandbyChange>;
  sendFileBlob: (copy: string, sha256: string, size: number) => Promise<void>;
}): Promise<StandbyChange | null> {
  const {
    abs,
    size,
    base,
    before,
    sentNow,
    endings,
    stagingDir,
    pieceBytes,
    inlineChange,
    sendFileBlob,
  } = options;
  if (size <= pieceBytes / 2) {
    let data: Buffer;
    try {
      data = await readFile(abs);
    } catch (error) {
      if (await isConfirmedAbsent(abs)) {
        sentNow.markGone(base.path);
        return { kind: "gone", ...base };
      }
      throw new SnapshotRefused(base.path, error instanceof Error ? error.message : String(error));
    }
    const known = endings.of(data);
    sentNow.markSet(base.path, known);
    if (before?.sha256 === known.sha256) return null;
    return inlineChange(data, known.sha256);
  }
  const own = join(stagingDir, "now", randomUUID());
  try {
    try {
      await mkdir(dirname(own), { recursive: true, mode: 0o700 });
      await privateCopyApart(abs, own);
    } catch (error) {
      if (await isConfirmedAbsent(abs)) {
        sentNow.markGone(base.path);
        return { kind: "gone", ...base };
      }
      throw new SnapshotRefused(base.path, error instanceof Error ? error.message : String(error));
    }
    const known = await endings.ofFile(own);
    sentNow.markSet(base.path, known);
    if (before?.sha256 === known.sha256) return null;
    await sendFileBlob(own, known.sha256, known.size);
    return { kind: "file", ...base, sha256: known.sha256, size: known.size };
  } finally {
    await rm(own, { force: true }).catch(() => {});
  }
}
