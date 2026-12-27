import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  STANDBY_APPLY_ORDER,
  STANDBY_DROP_ORDER,
  STANDBY_FILES_PER_ORDER,
  STANDBY_FULL_ORDER,
  STANDBY_HELLO_ORDER,
  STANDBY_HOME_ORDER,
  STANDBY_LACKS_ORDER,
  STANDBY_LOCK_ORDER,
  STANDBY_PACK_ORDER,
  STANDBY_PIECE_ORDER,
  type StandbyChange,
  type StandbyFile,
  type StandbyHello,
  type StandbyHome,
  type StandbyOrderChannel,
  standbyHomeSchema,
  standbyOrders,
} from "@shared/standby";
import { z } from "zod";
import { writePrivate } from "../devices/identity";
import { splitPack, unpackBytes } from "../homeMove/packs";
import { hashFile } from "../homeMove/record";
import { lstat, mkdir, readdir, rm, rmdir } from "../plainFs";
import { privateCopy } from "../storage/privateCopy";
import { privateCopyApart } from "../storage/privateCopyApart";
import { CopyAccess } from "./copyAccess";
import { PathIndex } from "./databaseChanges";
import { removeTree } from "./removeTree";

/** The folder in the work folder where a computer keeps its copy of the first mate's record. */
export const STANDBY_DIR = "standby";
/** The copy itself, laid out as the record is in the home's data folder. */
export const STANDBY_COPY = "copy";
/** Staged partial-apply files kept separate from `copy/` until a sealing apply promotes them. */
export const STANDBY_UNSEALED = "unsealed";
const STATE_FILE = "state.json";
/** What taking over needs beside the record, as the home last said it (`inf:standby:home`). */
const HOME_FILE = "home.json";
/** An apply in flight, written before any file of the copy changes, so a restart finishes it. */
const REDO_FILE = "redo.json";
/** A full copy whose last part came, before it is swapped in. */
const FULL_FILE = "full.json";
/** Append-only tombstone journal for unsealed partial applies, compacted when needed and cleared on seal. */
const UNSEALED_GONE = "unsealed-gone.jsonl";
/** Legacy JSON-array tombstone file cleaned up on drop/swap/seal. */
const LEGACY_UNSEALED_GONE = "unsealed-gone.json";
/** Pre-materialized replacement files copied from `unsealed/` or staged for sealed apply before touching `copy/`. */
const PROMOTE = "promote";
/** Exact list of staged relative paths present in `promote/` when Phase 2 starts, distinguishing committed renames. */
const PROMOTE_MANIFEST = "promote-manifest.json";
/** Same-volume rename destination holding original `copy/` entries during promotion for zero-allocation rollback. */
const ROLLBACK = "rollback";
const BLOBS = "blobs";
const INCOMING = "incoming";
const OLD_COPY = "copy-old";
/** What each folder on its way out is named, before a name of its own: a restart removes any left. */
const GOING = "going-";

function hasPath(file: string): boolean {
  return existsSync(file);
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function removePathSync(path: string, recursive = false): void {
  rmSync(path, { recursive, force: true });
}

function moveInto(src: string, dest: string, replaceExisting = false): void {
  ensurePrivateDir(dirname(dest));
  if (replaceExisting) removePathSync(dest, true);
  renameSync(src, dest);
}

function isDirSync(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function readRawFile(file: string): Buffer {
  return readFileSync(file);
}

function readTextFile(file: string): string {
  return readRawFile(file).toString("utf8");
}

function readJsonFile(file: string): unknown {
  return JSON.parse(readTextFile(file));
}

function listDirEntries(dir: string) {
  return readdirSync(dir, { withFileTypes: true });
}

function truncateFileSync(file: string, length: number): void {
  const fd = openSync(file, "r+");
  try {
    ftruncateSync(fd, length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Appends newline-delimited UTF-8 lines to `file`, handling short writes, and flushes without rewriting prior entries. */
function appendLines(
  file: string,
  lines: readonly string[],
  writeChunk: (fd: number, buf: Buffer, offset: number, length: number) => number = (
    fd,
    buf,
    offset,
    length,
  ) => writeSync(fd, buf, offset, length),
): void {
  const payload = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  const fd = openSync(file, "a", 0o600);
  try {
    let offset = 0;
    while (offset < payload.length) {
      const written = writeChunk(fd, payload, offset, payload.length - offset);
      if (written <= 0) throw new Error("short write");
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Walks every regular file under `root`, yielding POSIX-style relative paths and absolute paths. */
function listRelativeFiles(root: string): { rel: string; abs: string }[] {
  const out: { rel: string; abs: string }[] = [];
  if (!hasPath(root)) return out;
  const walk = (absDir: string, relPrefix: string) => {
    for (const entry of listDirEntries(absDir)) {
      const abs = join(absDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile()) out.push({ rel, abs });
    }
  };
  walk(root, "");
  return out;
}

const stateSchema = z.object({
  version: z.literal(1),
  stream: z.string().uuid().nullable(),
  seq: z.number().int().nonnegative(),
  at: z.number().int().nonnegative().nullable(),
  /** Transport cursor when an apply skipped a refused file while keeping sealed `seq`/`at` back. */
  appliedSeq: z.number().int().nonnegative().optional(),
  appliedAt: z.number().int().nonnegative().nullable().optional(),
});
type State = z.infer<typeof stateSchema>;

const NO_COPY: State = { version: 1, stream: null, seq: 0, at: null };

function transportSeq(state: State): number {
  return state.appliedSeq ?? state.seq;
}

/** Where the copy kept in `workDir` stands (sealed recovery position), for failover and status. */
export function readStandbyState(workDir: string): {
  stream: string | null;
  seq: number;
  at: number | null;
} {
  const file = join(workDir, STANDBY_DIR, STATE_FILE);
  try {
    const state = stateSchema.parse(readJsonFile(file));
    return { stream: state.stream, seq: state.seq, at: state.at };
  } catch {
    return { stream: null, seq: 0, at: null };
  }
}

/** Sealed and transport cursors kept in `workDir`, used by copy peers to invalidate cached file listings. */
export function readStandbyTransportState(workDir: string): {
  stream: string | null;
  seq: number;
  at: number | null;
  appliedSeq: number;
} {
  const file = join(workDir, STANDBY_DIR, STATE_FILE);
  try {
    const state = stateSchema.parse(readJsonFile(file));
    return {
      stream: state.stream,
      seq: state.seq,
      at: state.at,
      appliedSeq: transportSeq(state),
    };
  } catch {
    return { stream: null, seq: 0, at: null, appliedSeq: 0 };
  }
}

/**
 * What taking over needs beside the record, as the home last told this
 * computer, or null when it never did (a home from before) or it is unread.
 */
export function readStandbyHome(workDir: string): StandbyHome | null {
  try {
    return standbyHomeSchema.parse(readJsonFile(join(workDir, STANDBY_DIR, HOME_FILE)));
  } catch {
    return null;
  }
}

export type StandbyKeeperOptions = {
  /** The work folder; the copy is kept in `standby/` inside it, never in the app's data folder. */
  workDir: string;
  /** Where a first mate here would answer should it take over, told to the home in each hello. */
  addresses?: () => string[];
  log: (line: string) => void;
  /**
   * Where this computer listens for the other copies, which its hello tells
   * the home (`./peers.ts`); asked at each hello, so it listens from the
   * moment the home asks. Absent, the hello says nothing of it.
   */
  listens?: () => Promise<readonly string[]>;
  /** Told once the copy changed, or went with the home's drop. */
  onCopy?: (what: "changed" | "dropped") => void;
  /**
   * Who else opens the copy's files on this computer (`./copyAccess.ts`):
   * each order waits until their reads closed, since Windows refuses to
   * rename or remove what another reader holds open. Its own when absent.
   */
  access?: CopyAccess;
  /** File-I/O seam for whole-blob verification and short-write journal tests; defaults to Node's sync I/O. */
  blobIo?: {
    readSync: typeof readSync;
    readFileSync: typeof readFileSync;
    writeSync?: (fd: number, buf: Buffer, offset: number, length: number) => number;
  };
  /** Optional telemetry callback reporting bounded tombstone visits and journal lines written per unsealed batch. */
  onUnsealedBatch?: (stats: { tombstoneVisits: number; journalLinesWritten: number }) => void;
  /** Optional failure-injection seam for promotion and state-persistence recovery tests. */
  failStep?: (
    step:
      | "after-tombstone"
      | "after-first-staged"
      | "before-write-state"
      | "before-write-rewind"
      | "before-write-no-copy",
  ) => void;
};

type ApplyOrder = {
  stream: string;
  from: number;
  through: number;
  at: number;
  changes: StandbyChange[];
  sealed?: boolean;
};

/** A change the copy cannot take as it is: the copy is dropped and the home sends a full one. */
class Refused extends Error {}

/**
 * A computer that keeps a copy of the first mate's record (docs/devices.md,
 * "Keeping a copy on another computer"). It holds the copy in its work
 * folder and only ever writes it: nothing here opens it as a first mate.
 * Each change is applied whole - written first to `redo.json`, so a restart
 * finishes it - and a full copy is built beside the copy and swapped in at
 * once, so the copy on disk is always as of one change of the home's.
 */
export class StandbyKeeper {
  private readonly dir: string;
  private queue: Promise<unknown> = Promise.resolve();
  /** Each copy file's hash, by its size and time, so a full copy does not read it twice. */
  private readonly hashes = new Map<string, { size: number; mtimeMs: number; sha256: string }>();
  /**
   * The blobs this process wrote or read whole again, by hash. A pack's
   * blobs are not flushed to disk as they are written, since a flush of each
   * small file costs a Mac some 8 ms, as long as the round trip packs save;
   * so a blob from before a restart, such as a power cut that lost its
   * bytes, is read again before anything takes it as whole (`blobHolds`).
   */
  private readonly trusted = new Set<string>();
  /** The files of a full copy named so far, by its stream. */
  private incoming: { stream: string; part: number } | null = null;
  /**
   * Each file this process put whole in the full copy being built, by its
   * path, with the attempt that last named it. An attempt the home gave up
   * leaves them, so the next one puts in place only what changed since.
   */
  private readonly placed = new Map<string, { sha256: string; attempt: number }>();
  private attempt = 0;
  /** Every blob the home named or sent since its last hello: a full copy needs no other. */
  private readonly named = new Set<string>();
  /** Folders being removed, one after another, while orders go on. */
  private going: Promise<void> = Promise.resolve();
  /**
   * Set by a drop until the home's next hello. A home from before keeps
   * sending a stopped copy's pieces, packs and full parts after its drop,
   * which would fill the emptied folder again; a home always says hello
   * before it starts a copy.
   */
  private dropped = false;
  /** In-memory parent-indexed tombstones for the active unsealed overlay, loaded lazily once per unsealed session. */
  private unsealedGone: PathIndex<true> | null = null;
  private unsealedJournalLines = 0;
  private readonly access: CopyAccess;
  private readonly blobIo: { readSync: typeof readSync; readFileSync: typeof readFileSync };

  constructor(private readonly options: StandbyKeeperOptions) {
    this.dir = join(options.workDir, STANDBY_DIR);
    this.access = options.access ?? new CopyAccess();
    this.blobIo = options.blobIo ?? { readSync, readFileSync };
    this.recover();
    this.sweepLeft();
  }

  answer(channel: StandbyOrderChannel, args: unknown): Promise<unknown> {
    switch (channel) {
      case STANDBY_HELLO_ORDER:
        standbyOrders[STANDBY_HELLO_ORDER].request.parse(args);
        return this.inTurn(() => {
          this.dropped = false;
          this.named.clear();
          return this.hello();
        });
      case STANDBY_PIECE_ORDER:
        return this.inTurn(async () => {
          this.refuseDropped();
          return this.piece(standbyOrders[STANDBY_PIECE_ORDER].request.parse(args)[0]);
        });
      case STANDBY_PACK_ORDER:
        return this.inTurn(async () => {
          this.refuseDropped();
          return this.pack(standbyOrders[STANDBY_PACK_ORDER].request.parse(args)[0]);
        });
      case STANDBY_LACKS_ORDER:
        return this.inTurn(() =>
          this.lacks(standbyOrders[STANDBY_LACKS_ORDER].request.parse(args)[0].files),
        );
      case STANDBY_FULL_ORDER:
        return this.inTurn(async () => {
          this.refuseDropped();
          const done = await this.full(standbyOrders[STANDBY_FULL_ORDER].request.parse(args)[0]);
          if (done.swapped) this.tell("changed");
          return { ok: done.ok };
        });
      case STANDBY_APPLY_ORDER:
        return this.inTurn(async () => {
          const order = standbyOrders[STANDBY_APPLY_ORDER].request.parse(args)[0];
          const applied = this.apply(order);
          if (applied.ok && order.sealed !== false) this.tell("changed");
          return applied;
        });
      case STANDBY_HOME_ORDER: {
        const [home] = standbyOrders[STANDBY_HOME_ORDER].request.parse(args);
        return this.inTurn(async () => {
          mkdirSync(this.dir, { recursive: true, mode: 0o700 });
          writePrivate(this.at(HOME_FILE), `${JSON.stringify(home)}\n`);
          return { ok: true };
        });
      }
      case STANDBY_DROP_ORDER:
        standbyOrders[STANDBY_DROP_ORDER].request.parse(args);
        return this.inTurn(async () => {
          const had = existsSync(this.dir);
          this.dropped = true;
          this.incoming = null;
          // What says a copy is here goes first: a drop cut short leaves none that reads as whole.
          this.removeFiles([
            STATE_FILE,
            HOME_FILE,
            REDO_FILE,
            FULL_FILE,
            UNSEALED_GONE,
            LEGACY_UNSEALED_GONE,
          ]);
          this.clearUnsealedGone();
          for (const folder of [
            STANDBY_COPY,
            STANDBY_UNSEALED,
            PROMOTE,
            ROLLBACK,
            OLD_COPY,
            INCOMING,
            BLOBS,
          ])
            this.setAside(folder);
          this.forget();
          await this.going;
          await rm(this.dir, { recursive: true, force: true });
          this.tell("dropped");
          return { dropped: had };
        });
      case STANDBY_LOCK_ORDER:
        // The computer's lock is not the copy's: `StandbyLockKeeper` answers it.
        return Promise.reject(new Error("The copy does not keep the lock."));
    }
  }

  private refuseDropped(): void {
    if (this.dropped)
      throw new Error(
        "The copy here was dropped; the home says hello before it sends a copy again.",
      );
  }

  /** What the copy did, told to whoever listens for the other copies; never the order's failure. */
  private tell(what: "changed" | "dropped"): void {
    try {
      this.options.onCopy?.(what);
    } catch (error) {
      this.options.log(`could not tell that the copy changed: ${String(error)}`);
    }
  }

  /** One order at a time, in the order they came, each once no other reader holds the copy open. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const held = () => this.access.write(work);
    const next = this.queue.then(held, held);
    this.queue = next.catch(() => {});
    return next;
  }

  private at(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  private forget(): void {
    this.hashes.clear();
    this.trusted.clear();
    this.placed.clear();
    this.named.clear();
  }

  /**
   * Takes one of the copy's folders out of the way at once and removes it
   * while orders go on: a large record's folder takes a minute to remove, and
   * the home drops a computer that misses its ping meanwhile.
   */
  private setAside(folder: string): void {
    if (!existsSync(this.at(folder))) return;
    const aside = this.at(`${GOING}${randomUUID()}`);
    renameSync(this.at(folder), aside);
    this.removeAside(aside);
  }

  private removeAside(dir: string): void {
    this.going = this.going
      .then(() => removeTree(dir))
      .catch((error: unknown) => {
        // i18n-exempt: a developer log line.
        this.options.log(
          `could not remove ${dir}, tried again at the next start: ${String(error)}`,
        );
      });
  }

  /** Removes the folders a stop left on their way out. */
  private sweepLeft(): void {
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir))
      if (name.startsWith(GOING)) this.removeAside(this.at(name));
  }

  private copyPath(path: string): string {
    return join(this.dir, STANDBY_COPY, ...path.split("/"));
  }

  private removeFiles(files: readonly string[]): void {
    for (const file of files) removePathSync(this.at(file));
  }

  private clearUnsealedGone(): void {
    this.unsealedGone = null;
    this.unsealedJournalLines = 0;
  }

  private loadUnsealedGone(): PathIndex<true> {
    if (this.unsealedGone) return this.unsealedGone;
    const index = new PathIndex<true>();
    let lines = 0;
    const journal = this.at(UNSEALED_GONE);
    if (hasPath(journal)) {
      const raw = readRawFile(journal);
      let pos = 0;
      let validEnd = 0;
      let needsCompact = false;
      while (pos < raw.length) {
        const nl = raw.indexOf(0x0a, pos);
        if (nl === -1) {
          // Unterminated torn tail from a crashed or short append: truncate before any later append.
          break;
        }
        const lineEnd = nl > pos && raw[nl - 1] === 0x0d ? nl - 1 : nl;
        const text = raw.subarray(pos, lineEnd).toString("utf8");
        pos = nl + 1;
        if (!text) {
          validEnd = pos;
          continue;
        }
        try {
          const parsed = JSON.parse(text);
          if (typeof parsed === "string" && parsed.length > 0) {
            index.addRoot(parsed, true);
            lines += 1;
            if (!needsCompact) validEnd = pos;
          } else {
            needsCompact = true;
          }
        } catch {
          needsCompact = true;
        }
      }
      if (needsCompact) {
        const compacted = [...index.keys()].map((path) => JSON.stringify(path));
        try {
          writePrivate(journal, compacted.length ? `${compacted.join("\n")}\n` : "");
          lines = compacted.length;
        } catch {
          if (validEnd < raw.length) truncateFileSync(journal, validEnd);
        }
      } else if (validEnd < raw.length) {
        // Zero-allocation in-place truncate removes any torn trailing bytes so subsequent appends start on a clean line.
        truncateFileSync(journal, validEnd);
      }
    }
    this.unsealedGone = index;
    this.unsealedJournalLines = lines;
    return index;
  }

  private persistUnsealedGone(added: readonly string[], index: PathIndex<true>): number {
    if (added.length === 0) return 0;
    ensurePrivateDir(this.dir);
    const journal = this.at(UNSEALED_GONE);
    // Compact when repeated parent tombstones or retries leave redundant journal lines.
    if (this.unsealedJournalLines + added.length > Math.max(256, index.size * 2)) {
      const compacted = [...index.keys()].map((path) => JSON.stringify(path));
      writePrivate(journal, compacted.length ? `${compacted.join("\n")}\n` : "");
      this.unsealedJournalLines = compacted.length;
      return compacted.length;
    }
    const encoded = added.map((path) => JSON.stringify(path));
    appendLines(journal, encoded, this.blobIo.writeSync);
    this.unsealedJournalLines += encoded.length;
    return encoded.length;
  }

  private hasUnbackedCursor(state: State): boolean {
    return state.appliedSeq !== undefined && !hasPath(this.at(STANDBY_UNSEALED));
  }

  /**
   * Restores `copy/` to its pre-promotion sealed state using zero-allocation
   * same-volume renames from `rollback/` after an interrupted or failed promotion.
   * Only removes a destination `copy/rel` whose replacement rename out of `promote/`
   * already ran (`promote/rel` absent), leaving untouched sealed files intact.
   */
  private restoreFromRollback(): void {
    const rollbackRoot = this.at(ROLLBACK);
    if (!hasPath(rollbackRoot)) return;
    const promoteRoot = this.at(PROMOTE);
    const manifestFile = this.at(PROMOTE_MANIFEST);
    let stagedPaths: string[];
    if (hasPath(manifestFile)) {
      try {
        const parsed = readJsonFile(manifestFile);
        stagedPaths = Array.isArray(parsed)
          ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
          : [];
      } catch {
        stagedPaths = listRelativeFiles(this.at(STANDBY_UNSEALED)).map((item) => item.rel);
      }
    } else {
      stagedPaths = listRelativeFiles(this.at(STANDBY_UNSEALED)).map((item) => item.rel);
    }
    for (const rel of stagedPaths) {
      if (!hasPath(join(promoteRoot, ...rel.split("/")))) {
        removePathSync(this.copyPath(rel));
      }
    }
    const restoreDir = (absDir: string, relPrefix: string) => {
      for (const entry of listDirEntries(absDir)) {
        const src = join(absDir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        const dest = this.copyPath(rel);
        if (entry.isDirectory() && isDirSync(dest)) {
          restoreDir(src, rel);
          continue;
        }
        moveInto(src, dest, true);
      }
    };
    restoreDir(rollbackRoot, "");
    this.hashes.clear();
    this.removeFiles([PROMOTE_MANIFEST]);
    this.setAside(ROLLBACK);
    this.setAside(PROMOTE);
  }

  /**
   * Aborts an unsealed overlay failure when `copy/` is still bit-for-bit at
   * `prev.seq`: rewinds `state.json` BEFORE discarding the acknowledged overlay.
   * If the rewind cannot be persisted (ENOSPC), retains an unmutated overlay so
   * `prev.appliedSeq` stays backed, or removes a dirty overlay so `hasUnbackedCursor`
   * forces `hello()`/`apply()` into a full copy while keeping sealed `copy/` selectable.
   */
  private abortUnsealed(prev: State, overlayMutated: boolean): void {
    this.removeFiles([REDO_FILE, PROMOTE_MANIFEST]);
    this.setAside(PROMOTE);
    this.setAside(ROLLBACK);
    let rewound = prev.appliedSeq === undefined;
    if (prev.appliedSeq !== undefined) {
      try {
        this.writeState(
          { version: 1, stream: prev.stream, seq: prev.seq, at: prev.at },
          "before-write-rewind",
        );
        rewound = true;
      } catch {
        rewound = false;
      }
    }
    if (rewound || overlayMutated) {
      this.clearUnsealedGone();
      this.removeFiles([UNSEALED_GONE, LEGACY_UNSEALED_GONE]);
      this.setAside(STANDBY_UNSEALED);
    }
  }

  /**
   * Promotes staged files and tombstones into `copy/` without losing the sealed
   * generation on low disk:
   * 1. Pre-materializes all replacement files in `promote/` and writes `promote-manifest.json`
   *    while `copy/` is untouched (`copyToPromote = false` when already staged directly in `promote/`).
   * 2. Creates `rollback/`, moves displaced/tombstoned entries out of `copy/` into `rollback/`
   *    via zero-block same-volume renames, and moves `promote/` files into `copy/`.
   * 3. Writes sealed `state.json`; on any failure in Phase 2, rolls `copy/` back via
   *    same-volume renames so the sealed generation stays bit-for-bit selectable.
   */
  private promoteUnsealed(
    gone: PathIndex<true>,
    sealedState: State,
    copyToPromote = true,
  ): { rolledBack: boolean; error?: unknown } {
    const promoteRoot = this.at(PROMOTE);
    const rollbackRoot = this.at(ROLLBACK);
    this.setAside(ROLLBACK);
    let staged: { rel: string; abs: string }[];
    if (copyToPromote) {
      this.setAside(PROMOTE);
      staged = listRelativeFiles(this.at(STANDBY_UNSEALED));
      // Phase 1: allocate all replacement file copies into `promote/` before mutating `copy/`.
      for (const { rel, abs } of staged) {
        const dest = join(promoteRoot, ...rel.split("/"));
        replaceWhole(dest, (temp) => {
          privateCopy(abs, temp);
        });
      }
    } else {
      staged = listRelativeFiles(promoteRoot);
    }
    writePrivate(this.at(PROMOTE_MANIFEST), `${JSON.stringify(staged.map((s) => s.rel))}\n`);
    // Phase 2: zero-allocation same-volume moves with reverse rollback tracking.
    ensurePrivateDir(rollbackRoot);
    const movedOut: { rel: string; backup: string }[] = [];
    const placedNew: string[] = [];
    try {
      for (const path of gone.keys()) {
        const src = this.copyPath(path);
        if (!hasPath(src)) continue;
        const backup = join(rollbackRoot, ...path.split("/"));
        moveInto(src, backup);
        movedOut.push({ rel: path, backup });
      }
      this.options.failStep?.("after-tombstone");
      for (const { rel } of staged) {
        const dest = this.copyPath(rel);
        if (hasPath(dest)) {
          const backup = join(rollbackRoot, ...rel.split("/"));
          moveInto(dest, backup);
          movedOut.push({ rel, backup });
        }
        moveInto(join(promoteRoot, ...rel.split("/")), dest);
        placedNew.push(rel);
        if (placedNew.length === 1) this.options.failStep?.("after-first-staged");
      }
      this.writeState(sealedState);
      this.hashes.clear();
      return { rolledBack: false };
    } catch (error) {
      // Restore `copy/` bit-for-bit to its pre-promotion sealed generation via same-volume renames.
      try {
        for (let i = placedNew.length - 1; i >= 0; i -= 1) {
          removePathSync(this.copyPath(placedNew[i] as string));
        }
        for (let i = movedOut.length - 1; i >= 0; i -= 1) {
          const item = movedOut[i] as { rel: string; backup: string };
          moveInto(item.backup, this.copyPath(item.rel), true);
        }
        this.hashes.clear();
        this.removeFiles([PROMOTE_MANIFEST]);
        this.setAside(PROMOTE);
        this.setAside(ROLLBACK);
        return { rolledBack: true, error };
      } catch {
        // Rollback failed: leave `redo.json`, `unsealed/`, `promote-manifest.json`, and `rollback/` untouched for recovery.
        throw error;
      }
    }
  }

  private state(): State {
    try {
      return stateSchema.parse(readJsonFile(this.at(STATE_FILE)));
    } catch {
      return NO_COPY;
    }
  }

  private writeState(
    state: State,
    step: "before-write-state" | "before-write-rewind" | "before-write-no-copy" = state.stream ===
    null
      ? "before-write-no-copy"
      : "before-write-state",
  ): void {
    this.options.failStep?.(step);
    ensurePrivateDir(this.dir);
    writePrivate(this.at(STATE_FILE), `${JSON.stringify(state)}\n`);
  }

  private async hello(): Promise<StandbyHello> {
    const state = this.state();
    let listens: readonly string[] = [];
    try {
      listens = (await this.options.listens?.()) ?? [];
    } catch (error) {
      this.options.log(`could not listen for the other copies: ${String(error)}`);
    }
    const addresses = this.options.addresses?.().slice(0, 9) ?? [];
    if (this.hasUnbackedCursor(state)) {
      // A previous cursor rewind failed after discarding its overlay: force a full copy
      // while leaving the untouched sealed `copy/` selectable for failover.
      return {
        stream: null,
        seq: 0,
        at: null,
        ...(this.options.listens ? { listens: [...listens] } : {}),
        ...(addresses.length ? { addresses } : {}),
      };
    }
    return {
      stream: state.stream,
      seq: transportSeq(state),
      at: state.appliedAt ?? state.at,
      ...(state.appliedSeq !== undefined ? { incomplete: true } : {}),
      ...(this.options.listens ? { listens: [...listens] } : {}),
      ...(addresses.length ? { addresses } : {}),
    };
  }

  /** What a restart finds half done: a full copy swapped part way, an interrupted promotion, or an apply. */
  private recover(): void {
    try {
      const fullFile = this.at(FULL_FILE);
      if (hasPath(fullFile)) {
        const marked = stateSchema.parse(readJsonFile(fullFile));
        this.swapIn(marked);
      }
      const redoFile = this.at(REDO_FILE);
      const state = this.state();
      if (this.hasUnbackedCursor(state)) {
        // Rewind previously failed after discarding a dirty overlay: try rewinding again
        // without replaying on an unbacked cursor; if still ENOSPC, hello/apply keep forcing fullCopy.
        this.abortUnsealed(state, true);
        return;
      }
      if (hasPath(redoFile)) {
        const redo = standbyOrders[STANDBY_APPLY_ORDER].request.parse([readJsonFile(redoFile)])[0];
        // Only an apply from where the copy stands is finished; any other already committed.
        if (state.stream === redo.stream && transportSeq(state) === redo.from) {
          if (hasPath(this.at(ROLLBACK))) {
            // Crash occurred mid-promotion before sealed `state.json` committed: restore sealed `copy/` first.
            this.restoreFromRollback();
          }
          const usesOverlay = state.appliedSeq !== undefined || redo.sealed === false;
          const result = this.applyWhole(redo);
          if (result.outcome === "rolled-back") {
            if (usesOverlay) this.abortUnsealed(state, result.overlayMutated);
            else this.dropCopy(true);
          }
        } else {
          this.removeFiles([REDO_FILE, PROMOTE_MANIFEST]);
          this.setAside(PROMOTE);
          this.setAside(ROLLBACK);
        }
      }
      if (this.state().appliedSeq === undefined) {
        this.clearUnsealedGone();
        this.removeFiles([UNSEALED_GONE, LEGACY_UNSEALED_GONE, PROMOTE_MANIFEST]);
        this.setAside(STANDBY_UNSEALED);
        this.setAside(PROMOTE);
        this.setAside(ROLLBACK);
      }
    } catch (error) {
      this.options.log(`the copy could not be recovered and is dropped: ${String(error)}`);
      const current = this.state();
      if (current.appliedSeq !== undefined && !hasPath(this.at(ROLLBACK))) {
        // Unsealed staging failed on restart while sealed `copy/` stayed untouched: preserve sealed copy.
        this.abortUnsealed(current, true);
      } else {
        this.dropCopy(!hasPath(this.at(ROLLBACK)));
      }
    }
  }

  private dropCopy(copyIntact = false): void {
    // Write NO_COPY first so a low-disk failure never removes recovery files while state still advertises a torn copy.
    try {
      this.writeState(NO_COPY);
    } catch (error) {
      // i18n-exempt: developer log line.
      this.options.log(`could not record dropped copy state: ${String(error)}`);
      if (copyIntact && this.state().appliedSeq === undefined) {
        // Sealed `copy/` was never mutated (or already rolled back): clean staging so state stays consistent.
        this.removeFiles([REDO_FILE, PROMOTE_MANIFEST]);
        this.setAside(PROMOTE);
        this.setAside(ROLLBACK);
      }
      return;
    }
    this.clearUnsealedGone();
    this.removeFiles([REDO_FILE, FULL_FILE, UNSEALED_GONE, LEGACY_UNSEALED_GONE, PROMOTE_MANIFEST]);
    this.setAside(STANDBY_UNSEALED);
    this.setAside(PROMOTE);
    this.setAside(ROLLBACK);
  }

  private piece(order: { sha256: string; size: number; offset: number; data: string }): Promise<{
    complete: boolean;
  }> {
    return this.pieceOf({ ...order, data: Buffer.from(order.data, "base64") });
  }

  private async pieceOf(order: {
    sha256: string;
    size: number;
    offset: number;
    data: Buffer;
  }): Promise<{ complete: boolean }> {
    const blobs = this.at(BLOBS);
    const done = join(blobs, order.sha256);
    this.named.add(order.sha256);
    if (this.trusted.has(order.sha256) && existsSync(done)) return { complete: true };
    mkdirSync(blobs, { recursive: true, mode: 0o700 });
    const part = `${done}.part`;
    const data = order.data;
    if (order.offset + data.length > order.size) throw new Error("A piece runs past its blob.");
    const fd = openSync(part, existsSync(part) ? "r+" : "w+", 0o600);
    try {
      writeSync(fd, data, 0, data.length, order.offset);
      if (order.offset + data.length < order.size) return { complete: false };
      ftruncateSync(fd, order.size);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Read in pieces: Node reads no file over 2 GiB whole, and a record's database may be larger.
    const sha256 = await hashFile(part);
    if (sha256 !== order.sha256) {
      rmSync(part, { force: true });
      throw new Error("A blob arrived unlike its hash and is asked again.");
    }
    renameSync(part, done);
    this.trusted.add(order.sha256);
    return { complete: true };
  }

  /**
   * A pack of whole small files, each kept as a blob by its hash once every
   * file of the pack matched its size and hash, or one piece of a larger blob.
   */
  private async pack(order: {
    files?: StandbyFile[];
    piece?: { sha256: string; size: number; offset: number };
    deflated: boolean;
    data: string;
  }): Promise<{ kept: number }> {
    const bytes = await unpackBytes(order);
    if (order.piece)
      return { kept: (await this.pieceOf({ ...order.piece, data: bytes })).complete ? 1 : 0 };
    const files = order.files ?? [];
    const parts = splitPack(files, bytes);
    const blobs = this.at(BLOBS);
    mkdirSync(blobs, { recursive: true, mode: 0o700 });
    let kept = 0;
    for (const [index, file] of files.entries()) {
      const done = join(blobs, file.sha256);
      this.named.add(file.sha256);
      if (this.trusted.has(file.sha256) && existsSync(done)) continue;
      const part = `${done}.part`;
      const fd = openSync(part, "w", 0o600);
      try {
        writeSync(fd, parts[index] as Buffer);
      } finally {
        closeSync(fd);
      }
      renameSync(part, done);
      this.trusted.add(file.sha256);
      kept += 1;
    }
    return { kept };
  }

  /** Whether the blob of this hash is here whole; one this process cannot vouch for is read again, and goes when it does not match. */
  private async blobHolds(sha256: string): Promise<boolean> {
    const blob = join(this.at(BLOBS), sha256);
    if (!existsSync(blob)) return false;
    if (this.trusted.has(sha256)) return true;
    if ((await hashFile(blob)) === sha256) {
      this.trusted.add(sha256);
      return true;
    }
    rmSync(blob, { force: true });
    return false;
  }

  private async hashOf(abs: string): Promise<string | null> {
    let facts: ReturnType<typeof statSync>;
    try {
      facts = statSync(abs);
    } catch {
      return null;
    }
    // A folder where the record now has a file.
    if (!facts.isFile()) return null;
    const known = this.hashes.get(abs);
    if (known && known.size === facts.size && known.mtimeMs === facts.mtimeMs) return known.sha256;
    const sha256 = await hashFile(abs);
    this.hashes.set(abs, { size: facts.size, mtimeMs: facts.mtimeMs, sha256 });
    return sha256;
  }

  private async lacks(files: StandbyFile[]): Promise<{ lacks: number[] }> {
    const lacks: number[] = [];
    for (const [index, file] of files.entries()) {
      this.named.add(file.sha256);
      if (await this.blobHolds(file.sha256)) continue;
      if ((await this.hashOf(this.copyPath(file.path))) === file.sha256) continue;
      lacks.push(index);
    }
    // An order that is not full ends the home's list, so every blob it still needs was named.
    if (files.length < STANDBY_FILES_PER_ORDER) await this.pruneBlobs();
    return { lacks };
  }

  /** Lets go of the blobs only an attempt given up before needed, whole or part way. */
  private async pruneBlobs(): Promise<void> {
    const blobs = this.at(BLOBS);
    if (!existsSync(blobs)) return;
    for (const name of await readdir(blobs)) {
      const sha256 = name.replace(/\.part$/, "");
      if (this.named.has(sha256)) continue;
      await rm(join(blobs, name), { force: true });
      this.trusted.delete(sha256);
    }
  }

  private async full(order: {
    stream: string;
    seq: number;
    at: number;
    part: number;
    last: boolean;
    files: StandbyFile[];
  }): Promise<{ ok: boolean; swapped?: true }> {
    if (order.part === 0) {
      // A list that filled its last order said nothing of its end (`lacks`).
      await this.pruneBlobs();
      // Files another run of the app put there: nothing vouches for their bytes.
      if (this.placed.size === 0) this.setAside(INCOMING);
      await mkdir(this.at(INCOMING), { recursive: true, mode: 0o700 });
      this.attempt += 1;
      this.incoming = { stream: order.stream, part: 0 };
    } else if (
      !this.incoming ||
      this.incoming.stream !== order.stream ||
      this.incoming.part !== order.part - 1
    )
      return { ok: false };
    this.incoming.part = order.part;
    try {
      for (const file of order.files)
        if (!(await this.place(file))) {
          this.incoming = null;
          return { ok: false };
        }
      if (!order.last) return { ok: true };
      this.incoming = null;
      if (!(await this.removeUnnamed())) {
        this.placed.clear();
        return { ok: false };
      }
    } catch (error) {
      // Such as a folder where a file now goes: the next attempt builds in an empty folder.
      this.incoming = null;
      this.placed.clear();
      throw error;
    }
    const marked: State = { version: 1, stream: order.stream, seq: order.seq, at: order.at };
    writePrivate(this.at(FULL_FILE), `${JSON.stringify(marked)}\n`);
    this.swapIn(marked);
    return { ok: true, swapped: true };
  }

  /** Puts one file in the full copy being built, unless an attempt before already did; false when its bytes are not here. */
  private async place(file: StandbyFile): Promise<boolean> {
    const to = join(this.at(INCOMING), ...file.path.split("/"));
    const before = this.placed.get(file.path);
    if (before?.sha256 === file.sha256 && (await sizeOf(to)) === file.size) {
      before.attempt = this.attempt;
      return true;
    }
    let from = join(this.at(BLOBS), file.sha256);
    if (!(await this.blobHolds(file.sha256))) {
      from = this.copyPath(file.path);
      if ((await this.hashOf(from)) !== file.sha256) return false;
    }
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await rm(to, { force: true });
    // Only now: what an attempt refused above leaves there is still known, and let go in turn.
    this.placed.delete(file.path);
    await privateCopyApart(from, to);
    this.placed.set(file.path, { sha256: file.sha256, attempt: this.attempt });
    return true;
  }

  /**
   * Removes what only an attempt given up before named, with each folder that
   * leaves empty. False when such a path differs from one named now only in
   * the case or form of its letters: a Mac or Windows disk holds the two as
   * one file, so the full copy is built again in an empty folder.
   */
  private async removeUnnamed(): Promise<boolean> {
    const unnamed = [...this.placed].filter(([, { attempt }]) => attempt !== this.attempt);
    if (!unnamed.length) return true;
    const folded = new Set(unnamed.map(([path]) => foldPath(path)));
    for (const [path, { attempt }] of this.placed)
      if (attempt === this.attempt && folded.has(foldPath(path))) return false;
    for (const [path] of unnamed) {
      this.placed.delete(path);
      const parts = path.split("/");
      await rm(join(this.at(INCOMING), ...parts), { force: true });
      for (parts.pop(); parts.length; parts.pop())
        try {
          await rmdir(join(this.at(INCOMING), ...parts));
        } catch {
          // Another file is still in it.
          break;
        }
    }
    return true;
  }

  /** Puts the full copy in place of the old one, whichever step a restart stopped at. */
  private swapIn(marked: State): void {
    const incoming = this.at(INCOMING);
    const copy = this.at(STANDBY_COPY);
    if (existsSync(incoming)) {
      if (existsSync(copy)) {
        this.setAside(OLD_COPY);
        renameSync(copy, this.at(OLD_COPY));
      }
      renameSync(incoming, copy);
    }
    this.clearUnsealedGone();
    this.removeFiles([REDO_FILE, UNSEALED_GONE, LEGACY_UNSEALED_GONE, PROMOTE_MANIFEST]);
    this.writeState(marked);
    this.setAside(STANDBY_UNSEALED);
    this.setAside(PROMOTE);
    this.setAside(ROLLBACK);
    this.setAside(OLD_COPY);
    this.setAside(BLOBS);
    this.removeFiles([FULL_FILE]);
    this.forget();
  }

  private apply(order: ApplyOrder): { ok: boolean; stream: string | null; seq: number } {
    const state = this.state();
    if (this.hasUnbackedCursor(state)) return { ok: false, stream: null, seq: 0 };
    if (state.stream !== order.stream || transportSeq(state) !== order.from)
      return { ok: false, stream: state.stream, seq: transportSeq(state) };
    let seq = order.from;
    for (const change of order.changes) {
      if (change.seq <= seq || change.seq > order.through)
        throw new Error("Changes arrive in order.");
      seq = change.seq;
    }
    if (order.through <= order.from) throw new Error("Changes arrive in order.");
    const usesOverlay = state.appliedSeq !== undefined || order.sealed === false;
    try {
      writePrivate(this.at(REDO_FILE), `${JSON.stringify(order)}\n`);
    } catch (error) {
      // i18n-exempt: developer log line.
      this.options.log(
        `could not stage redo for apply: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { ok: false, stream: state.stream, seq: transportSeq(state) };
    }
    try {
      const result = this.applyWhole(order);
      if (result.outcome === "rolled-back") {
        if (usesOverlay) this.abortUnsealed(state, result.overlayMutated);
        else this.dropCopy(true);
        return { ok: false, stream: null, seq: 0 };
      }
    } catch (error) {
      // If `copy/` was untouched (overlay staging or pre-promotion copy failed), preserve the good sealed copy.
      if (usesOverlay && !hasPath(this.at(ROLLBACK))) {
        // i18n-exempt: developer log line.
        this.options.log(
          `an unsealed apply failed while sealed copy stayed intact: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.abortUnsealed(state, order.changes.length > 0);
        return { ok: false, stream: null, seq: 0 };
      }
      // A change that does not fit, or a write that failed partway: the
      // copy is no longer as of one change, so it waits for a full copy.
      this.options.log(
        `a change did not fit the copy, which waits for a full copy: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.dropCopy(!hasPath(this.at(ROLLBACK)));
      return { ok: false, stream: null, seq: 0 };
    }
    const after = this.state();
    return { ok: true, stream: after.stream, seq: transportSeq(after) };
  }

  /** Every change of one apply, then the place it reached; asked again after a restart, the same. */
  private applyWhole(order: ApplyOrder): {
    outcome: "ok" | "rolled-back";
    overlayMutated: boolean;
  } {
    const prev = this.state();
    const wasUnsealed = prev.appliedSeq !== undefined;
    const becomesUnsealed = order.sealed === false;
    const used: string[] = [];
    if (!wasUnsealed && !becomesUnsealed) {
      // Stage ordinary sealed applies into `promote/` before touching `copy/` so a failed
      // apply plus failed NO_COPY write still leaves the previous complete sealed generation intact.
      this.removeFiles([PROMOTE_MANIFEST]);
      this.setAside(PROMOTE);
      this.setAside(ROLLBACK);
      const gone = new PathIndex<true>();
      const staging = {
        root: this.at(PROMOTE),
        index: gone,
        record: (path: string) => {
          gone.addRoot(path, true);
        },
      };
      for (const change of order.changes) this.applyOne(change, used, staging);
      const promoted = this.promoteUnsealed(
        gone,
        { version: 1, stream: order.stream, seq: order.through, at: order.at },
        false,
      );
      if (promoted.rolledBack) {
        // i18n-exempt: developer log line.
        this.options.log(
          `sealed apply failed and rolled back to previous generation: ${promoted.error instanceof Error ? promoted.error.message : String(promoted.error)}`,
        );
        return { outcome: "rolled-back", overlayMutated: false };
      }
      this.setAside(ROLLBACK);
      this.setAside(PROMOTE);
      this.removeFiles([PROMOTE_MANIFEST, REDO_FILE]);
    } else {
      if (!wasUnsealed) {
        // Fresh transition (or crash replay of it): start from a clean unsealed overlay.
        this.clearUnsealedGone();
        this.removeFiles([UNSEALED_GONE, LEGACY_UNSEALED_GONE]);
        this.setAside(STANDBY_UNSEALED);
      }
      const gone = wasUnsealed ? this.loadUnsealedGone() : new PathIndex<true>();
      if (!wasUnsealed) this.unsealedGone = gone;
      const batchTombstones: string[] = [];
      let tombstoneVisits = 0;
      const staging = {
        root: this.at(STANDBY_UNSEALED),
        index: gone,
        record: (path: string) => {
          const { added, visited } = gone.addRoot(path, true);
          tombstoneVisits += visited;
          if (added) batchTombstones.push(path);
        },
      };
      const overlayMutated = order.changes.length > 0;
      for (const change of order.changes) this.applyOne(change, used, staging);
      const journalLinesWritten = this.persistUnsealedGone(batchTombstones, gone);
      this.options.onUnsealedBatch?.({ tombstoneVisits, journalLinesWritten });
      if (becomesUnsealed) {
        // Ensure `unsealed/` exists on disk so `hasUnbackedCursor` knows `appliedSeq` is backed
        // even for a tombstone-only or empty unsealed batch.
        ensurePrivateDir(this.at(STANDBY_UNSEALED));
        this.writeState({
          version: 1,
          stream: order.stream,
          seq: prev.seq,
          at: prev.at,
          appliedSeq: order.through,
          appliedAt: order.at,
        });
        this.removeFiles([REDO_FILE]);
      } else {
        const promoted = this.promoteUnsealed(
          gone,
          {
            version: 1,
            stream: order.stream,
            seq: order.through,
            at: order.at,
          },
          true,
        );
        if (promoted.rolledBack) {
          // i18n-exempt: developer log line.
          this.options.log(
            `promotion failed and rolled back to sealed copy: ${promoted.error instanceof Error ? promoted.error.message : String(promoted.error)}`,
          );
          return { outcome: "rolled-back", overlayMutated };
        }
        this.clearUnsealedGone();
        this.setAside(ROLLBACK);
        this.setAside(PROMOTE);
        this.setAside(STANDBY_UNSEALED);
        this.removeFiles([PROMOTE_MANIFEST, REDO_FILE, UNSEALED_GONE, LEGACY_UNSEALED_GONE]);
      }
    }
    for (const sha256 of used) {
      rmSync(join(this.at(BLOBS), sha256), { force: true });
      this.trusted.delete(sha256);
      this.named.delete(sha256);
    }
    return { outcome: "ok", overlayMutated: false };
  }

  private blobOf(sha256: string, used: string[]): Buffer {
    const blob = join(this.at(BLOBS), sha256);
    const data = existsSync(blob) ? this.blobIo.readFileSync(blob) : null;
    // A blob this run cannot vouch for counts as here only when its bytes match its name.
    if (
      data === null ||
      (!this.trusted.has(sha256) && createHash("sha256").update(data).digest("hex") !== sha256)
    )
      throw missingBlob(sha256);
    used.push(sha256);
    return data;
  }

  private verifiedBlobSize(
    blob: string,
    sha256: string,
    expectedSize: number,
    path: string,
  ): number {
    if (!existsSync(blob)) throw missingBlob(sha256);
    const diskSize = statSync(blob).size;
    if (diskSize !== expectedSize) throw wrongSize(path);
    if (this.trusted.has(sha256)) return diskSize;
    // Stream in fixed chunks so restart recovery (`recover()`) never reads a
    // multi-gigabyte whole-file blob into one Buffer.
    const verified = hashFileStreamedSync(blob, this.blobIo.readSync);
    if (verified.sha256 !== sha256) throw missingBlob(sha256);
    if (verified.size !== expectedSize) throw wrongSize(path);
    this.trusted.add(sha256);
    return verified.size;
  }

  private applyOne(
    change: StandbyChange,
    used: string[],
    staging: { root: string; index: PathIndex<true>; record: (path: string) => void },
  ): void {
    const file = join(staging.root, ...change.path.split("/"));
    switch (change.kind) {
      case "pages": {
        const pages: { pgno: number; data: Buffer }[] = change.pages
          ? change.pages.map((page) => ({
              pgno: page.pgno,
              data: Buffer.from(page.data, "base64"),
            }))
          : unpackPages(
              change.blob ? this.blobOf(change.blob, used) : Buffer.alloc(0),
              change.pageSize,
            );
        if (!hasPath(file) && !staging.index.hasAncestorOrSelf(change.path)) {
          const sealed = this.copyPath(change.path);
          if (hasPath(sealed)) {
            replaceWhole(file, (temp) => {
              privateCopy(sealed, temp);
            });
          }
        }
        ensurePrivateDir(dirname(file));
        const fd = openSync(file, hasPath(file) ? "r+" : "w+", 0o600);
        try {
          for (const page of pages) {
            if (page.data.length !== change.pageSize) throw new Refused("a page of another size");
            writeSync(fd, page.data, 0, page.data.length, (page.pgno - 1) * change.pageSize);
          }
          ftruncateSync(fd, change.dbPages * change.pageSize);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        return;
      }
      case "file": {
        if (change.data !== undefined) {
          const data = Buffer.from(change.data, "base64");
          if (data.length !== change.size) throw wrongSize(change.path);
          replaceWhole(file, (temp) => {
            writeFileSync(temp, data, { mode: 0o600 });
          });
          return;
        }
        const blob = join(this.at(BLOBS), change.sha256);
        this.verifiedBlobSize(blob, change.sha256, change.size, change.path);
        replaceWhole(file, (temp) => {
          privateCopy(blob, temp);
        });
        // Let go only once the whole apply is done, since a restart asks for it again.
        used.push(change.sha256);
        return;
      }
      case "append": {
        const data = Buffer.from(change.data, "base64");
        if (!hasPath(file)) {
          const sealed = this.copyPath(change.path);
          if (staging.index.hasAncestorOrSelf(change.path) || !hasPath(sealed)) {
            throw missingAppendTarget(change.path);
          }
          replaceWhole(file, (temp) => {
            privateCopy(sealed, temp);
          });
        }
        let size: number;
        try {
          size = statSync(file).size;
        } catch {
          throw missingAppendTarget(change.path);
        }
        // Asked again after a restart that had already added it: nothing more.
        if (size === change.offset + data.length) return;
        if (size !== change.offset) throw new Refused(`${change.path} is not the size it was`);
        const fd = openSync(file, "r+");
        try {
          writeSync(fd, data, 0, data.length, change.offset);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        return;
      }
      case "gone":
        // A folder the home removed goes with everything in it.
        removePathSync(file, true);
        staging.record(change.path);
        return;
    }
  }
}

export const BLOB_VERIFY_CHUNK_BYTES = 64 * 1024;

function missingBlob(sha256: string): Refused {
  return new Refused(`the blob ${sha256} it names is not here`);
}

function wrongSize(path: string): Refused {
  return new Refused(`${path} arrived at another size`);
}

function missingAppendTarget(path: string): Refused {
  return new Refused(`${path} is not in the copy to add to`);
}

/** Hashes a file in fixed-size chunks without reading the whole file into memory. */
function hashFileStreamedSync(
  path: string,
  readChunk: typeof readSync = readSync,
): { size: number; sha256: string } {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(BLOB_VERIFY_CHUNK_BYTES);
  const fd = openSync(path, "r");
  let size = 0;
  try {
    for (;;) {
      const read = readChunk(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      hash.update(read === chunk.length ? chunk : chunk.subarray(0, read));
      size += read;
    }
  } finally {
    closeSync(fd);
  }
  return { size, sha256: hash.digest("hex") };
}

/** Puts a file in place whole: written beside it, flushed to disk, then renamed over it. */
function replaceWhole(file: string, write: (temp: string) => void): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.standby-tmp`;
  // A clone needs a new path, and an apply cut short may have left this one.
  rmSync(temp, { force: true });
  write(temp);
  const fd = openSync(temp, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}

async function sizeOf(abs: string): Promise<number | null> {
  try {
    const facts = await lstat(abs);
    return facts.isFile() ? facts.size : null;
  } catch {
    return null;
  }
}

/** A path as a disk that ignores the case and form of letters holds it. */
function foldPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/** Pages packed as each page's number in four bytes, then its image. */
export function packPages(pages: Map<number, Buffer>): Buffer {
  const parts: Buffer[] = [];
  for (const [pgno, data] of pages) {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(pgno, 0);
    parts.push(head, data);
  }
  return Buffer.concat(parts);
}

export function unpackPages(packed: Buffer, pageSize: number): { pgno: number; data: Buffer }[] {
  const pages: { pgno: number; data: Buffer }[] = [];
  for (let at = 0; at + 4 + pageSize <= packed.length; at += 4 + pageSize)
    pages.push({ pgno: packed.readUInt32BE(at), data: packed.subarray(at + 4, at + 4 + pageSize) });
  return pages;
}
