import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { lstat, readdir } from "../plainFs";
import { hostPlatform } from "../platform";
import { git } from "./git";
import { OPERATION_UNDER_WAY } from "./operationUnderWay";

/**
 * The warm worktree pool (scout fm3000-warm-worktree-pool-s1, captain's
 * board answer 2026-09-23: "Hybrid - Infinitary code, treehouse design"). A
 * closed task's working copy is not deleted: once its work is saved (the
 * kept ref, #270), it is reset clean - every tracked change and every
 * untracked or ignored file gone except `node_modules` - and parked here,
 * so the next task on the same repository starts from a tree whose
 * dependencies only need an incremental install instead of a full one.
 *
 * Treehouse's safety rules, not its binary:
 * - fail closed: a slot is handed out only when git proves it is a
 *   detached, pristine checkout of THIS repository; anything else is
 *   retired, never reused;
 * - anything on disk the pool cannot explain is retired, not trusted;
 * - stale git bookkeeping is pruned whenever a slot leaves.
 *
 * The filesystem is the state: a slot is a directory under
 * `<pool>/<repo key>/`, named `<parkedAtMs>-<id>` once it is proven clean,
 * or `returning-<id>` while its reset runs. Taking or parking one is a
 * `git worktree move` (a rename plus git's own bookkeeping), so a crash
 * leaves either the old or the new name, and boot finishes or retires
 * whatever it finds. A slot handed to a task's path keeps its commit on a
 * ref of its own until the task's branch switch (`HANDOVER_REF`), so a
 * quit between the two leaves a copy whose switch loses nothing, which the
 * task's next start takes back (`copyToTakeBack`). The core is one
 * process, so one in-process queue serializes every pool change; there are
 * no leases, PIDs or lock files.
 */

export type DirectorySizeResult =
  | { kind: "ok"; bytes: number }
  | { kind: "missing" }
  | { kind: "device-boundary" }
  | { kind: "unreadable" };

export type DirectoryScanIo = {
  lstat: (
    path: string,
    options: { bigint: true },
  ) => Promise<{
    dev: bigint;
    ino: bigint;
    nlink: bigint;
    size: bigint;
    blocks?: bigint;
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
  }>;
  readdir: (path: string) => Promise<string[]>;
};

const defaultScanIo: DirectoryScanIo = {
  lstat: (path, options) => lstat(path, options),
  readdir: (path) => readdir(path),
};

export type WorktreePoolOptions = {
  /** Idle slots kept per repository; the oldest beyond it are retired. */
  idlePerRepo?: number;
  idleTotal?: number;
  /** An idle slot unused this long is retired. */
  maxIdleAgeMs?: number;
  /** Maximum combined disk bytes of all idle slots across every repository. */
  maxIdleBytes?: number;
  /** Measures one slot's disk bytes; defaults to `measureDirectoryBytes`. */
  measureSlotBytes?: (dir: string) => Promise<DirectorySizeResult>;
  /** Filesystem read seam used for size scans and device-boundary safety checks. */
  scanIo?: DirectoryScanIo;
};

/** A slot costs ~370 MB on small repos and 2.4–3.4 GiB on large monorepos with `node_modules`. */
const IDLE_PER_REPO = 3;
const IDLE_TOTAL = 8;
const MAX_IDLE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Keeps one warm slot for a large ~3.4 GiB repo while capping total pool disk use across repos. */
export const MAX_IDLE_BYTES = 4 * 1024 * 1024 * 1024;

const RETURNING_PREFIX = "returning-";

/** Dependency trees survive a return: the one thing the pool exists to keep. */
const KEPT_DIR = "node_modules";

/**
 * Set on a slot's commit as it leaves for a task's path, and dropped once
 * the task's branch is checked out (`dropHandoverMark`). The closed task's
 * branch is gone by then, and its kept ref can be missing too, as a move of
 * the first mate that carried only branches and tags leaves a project folder
 * (`savedWorkRefs.ts`), so this ref is what lets a quit's leftover prove its
 * switch loses no commit. Under
 * `refs/worktree/`, so it belongs to that one checkout: it moves with
 * `git worktree move`, goes with `git worktree prune`, and no other checkout
 * of the repository lists it.
 */
const HANDOVER_REF = "refs/worktree/infinitary/handed-over";

/**
 * Repository-level durable ref namespace used when warm acquire reuses a
 * detached slot whose HEAD is not yet reachable from any common repository ref,
 * so neither a successful branch switch nor a failed checkout can orphan that commit.
 */
export const POOL_PRESERVED_REF_PREFIX = "refs/infinitary/pool-preserved/";

export type ParkOutcome = "parked" | "unavailable" | "refused";

type IdleSlot = { dir: string; key: string; parkedAt: number };

export type IdleBudgetSlot = IdleSlot;

export type IdleBudgetLimits = {
  now: number;
  maxIdleAgeMs: number;
  idlePerRepo: number;
  idleTotal: number;
  maxIdleBytes: number;
};

/**
 * Decides which idle slots stay and which retire, newest first, against age,
 * per-repository count, total count, and combined disk bytes. Slots already
 * over age or count limits are retired without calling `measure` (still subject
 * to reachability and device-boundary safety at the deletion owner). Slots
 * whose scan hits a device boundary or cannot be read are placed in `refused`
 * instead of counted as zero bytes or routed to blind deletion.
 */
export async function planIdleBudget(
  slots: readonly IdleBudgetSlot[],
  limits: IdleBudgetLimits,
  measure: (dir: string) => Promise<DirectorySizeResult>,
): Promise<{
  keep: IdleBudgetSlot[];
  retire: IdleBudgetSlot[];
  refused: { slot: IdleBudgetSlot; reason: "device-boundary" | "unreadable" }[];
  totalBytes: number;
}> {
  const ordered = [...slots].sort((a, b) => b.parkedAt - a.parkedAt || b.dir.localeCompare(a.dir));
  const perRepo = new Map<string, number>();
  const keep: IdleBudgetSlot[] = [];
  const retire: IdleBudgetSlot[] = [];
  const refused: { slot: IdleBudgetSlot; reason: "device-boundary" | "unreadable" }[] = [];
  let totalBytes = 0;
  for (const slot of ordered) {
    const count = perRepo.get(slot.key) ?? 0;
    if (
      limits.now - slot.parkedAt > limits.maxIdleAgeMs ||
      count >= limits.idlePerRepo ||
      keep.length >= limits.idleTotal
    ) {
      retire.push(slot);
      continue;
    }
    const result = await measure(slot.dir).catch(
      (): DirectorySizeResult => ({
        kind: "unreadable",
      }),
    );
    if (result.kind === "missing") {
      retire.push(slot);
      continue;
    }
    if (result.kind === "device-boundary" || result.kind === "unreadable") {
      refused.push({ slot, reason: result.kind });
      continue;
    }
    if (!Number.isFinite(result.bytes) || result.bytes < 0) {
      refused.push({ slot, reason: "unreadable" });
      continue;
    }
    if (totalBytes + result.bytes > limits.maxIdleBytes) {
      retire.push(slot);
      continue;
    }
    perRepo.set(slot.key, count + 1);
    keep.push(slot);
    totalBytes += result.bytes;
  }
  return { keep, retire, refused, totalBytes };
}

export class WorktreePool {
  /** Every pool change runs one at a time, in order. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Resets running in the background after a park. */
  private readonly returns = new Set<Promise<void>>();

  constructor(
    private readonly poolDir: string,
    /** Removes a directory the pool gives up on (rename into the trash, delete in the background). */
    private readonly discard: (dir: string) => Promise<void>,
    private readonly options: WorktreePoolOptions = {},
  ) {}

  /**
   * Moves a warm slot of `repoDir`'s repository to `target` and answers
   * true, or false when none is idle (the caller creates a new tree). The
   * slot arrives detached on whatever commit it was parked at, marked
   * (`HANDOVER_REF`); the caller checks the task branch out on the dispatch
   * base and then drops the mark.
   */
  acquire(repoDir: string, target: string): Promise<boolean> {
    return this.serial(async () => {
      const common = await commonDir(repoDir).catch(() => null);
      if (!common) return false;
      const key = repoKey(common);
      const now = Date.now();
      for (const slot of this.idleSlots(key)) {
        const boundary = await validateWithinPoolRoot(
          this.poolDir,
          slot.dir,
          this.options.scanIo ?? defaultScanIo,
        );
        if (boundary.kind !== "ok") {
          console.warn(`[worktree-pool] skipped ${slot.dir} during acquire: ${boundary.kind}`);
          continue;
        }
        if (now - slot.parkedAt > this.maxIdleAgeMs) {
          await this.retire(slot.dir);
          continue;
        }
        if (!(await isPristineSlot(slot.dir, common))) {
          await this.retire(slot.dir);
          continue;
        }
        const refState = await inspectSlotAcquisitionRefs(slot.dir);
        if (refState.kind === "protected") {
          // Protected worktree-local ref (custom proof ref or distinct/unreachable handover marker):
          // skip without mutating refs, moving the checkout, or routing through retirement.
          continue;
        }
        if (refState.kind === "none-unreachable") {
          // Detached HEAD alone protects this commit: pin a verified durable ref in the common
          // repository before moving so neither a branch switch nor a failed checkout can orphan it.
          const durableRef = `${POOL_PRESERVED_REF_PREFIX}${refState.head}`;
          try {
            await git(refState.repo, ["update-ref", durableRef, refState.head]);
            const verified = await git(refState.repo, [
              "rev-parse",
              "--verify",
              "--quiet",
              `${durableRef}^{commit}`,
            ]);
            if (verified !== refState.head) continue;
          } catch {
            continue;
          }
        }
        let installedHandover = false;
        try {
          await mkdir(dirname(target), { recursive: true });
          // Before the move: a quit between the two leaves a marked slot here,
          // which the next acquire reuses without rewriting the marker.
          if (refState.kind === "none-reachable" || refState.kind === "none-unreachable") {
            await git(slot.dir, ["update-ref", HANDOVER_REF, "HEAD"]);
            installedHandover = true;
          }
          await git(repoDir, ["worktree", "move", slot.dir, target]);
          return true;
        } catch (caught) {
          console.warn(`[worktree-pool] could not take ${slot.dir}:`, caught);
          if (existsSync(slot.dir)) {
            if (installedHandover) {
              await git(slot.dir, ["update-ref", "-d", HANDOVER_REF]).catch(() => {});
            }
            await this.retire(slot.dir);
          }
        }
      }
      return false;
    });
  }

  /**
   * Takes a closed task's tree into the pool instead of deleting it, and
   * answers whether it did. The caller has already saved (or deliberately
   * discarded) the work the tree holds. Only the fast part runs here - the
   * tree is detached so its branch can be deleted, and moved out of the
   * task's path - so a settle waits on a rename, as it did with the trash;
   * the reset runs in the background. False leaves the tree where it was.
   */
  park(cwd: string, repoDir: string): Promise<boolean> {
    return this.parkResult(cwd, repoDir).then((outcome) => outcome === "parked");
  }

  /**
   * Same as `park`, distinguishing a safety boundary refusal on `cwd` itself
   * (`"refused"`, so callers must not fall back to trash or recursive deletion)
   * from ordinary pool unavailability (`"unavailable"`).
   */
  parkResult(cwd: string, repoDir: string): Promise<ParkOutcome> {
    return this.serial(async () => {
      try {
        const io = this.options.scanIo ?? defaultScanIo;
        const cwdRefusal = await slotRemovalRefusal(cwd, io);
        if (cwdRefusal) {
          console.warn(`[worktree-pool] refused to park ${cwd}: ${cwdRefusal}`);
          return "refused";
        }
        const common = await commonDir(repoDir);
        await assertCheckoutOf(cwd, common);
        const keyDir = join(this.poolDir, repoKey(common));
        const keyBoundary = await validateWithinPoolRoot(this.poolDir, keyDir, io);
        if (
          keyBoundary.kind === "device-boundary" ||
          keyBoundary.kind === "unreadable" ||
          (keyBoundary.kind === "ok" && !keyBoundary.targetStat.isDirectory())
        ) {
          console.warn(`[worktree-pool] refused to park ${cwd}: ${keyBoundary.kind}`);
          return "unavailable";
        }
        const staging = join(keyDir, `${RETURNING_PREFIX}${slotId()}`);
        // Detaching keeps every file as it is; it only frees the branch.
        await git(cwd, ["checkout", "--quiet", "--detach"]);
        await mkdir(keyDir, { recursive: true });
        await git(repoDir, ["worktree", "move", cwd, staging]);
        this.inBackground(this.finishReturn(staging));
        return "parked";
      } catch (caught) {
        console.warn(`[worktree-pool] could not park ${cwd}:`, caught);
        return "unavailable";
      }
    });
  }

  /**
   * Boot: finishes the returns a quit interrupted and applies the budget
   * and age limit to what is idle. Anything under the pool that is not a
   * slot of its own is retired. Never throws.
   */
  async sweep(): Promise<void> {
    await this.serial(async () => {
      let keys: string[];
      try {
        keys = readdirSync(this.poolDir);
      } catch {
        return;
      }
      const io = this.options.scanIo ?? defaultScanIo;
      for (const key of keys) {
        const keyDir = join(this.poolDir, key);
        const boundary = await validateWithinPoolRoot(this.poolDir, keyDir, io);
        if (boundary.kind === "device-boundary" || boundary.kind === "unreadable") {
          console.warn(`[worktree-pool] skipped ${keyDir} during sweep: ${boundary.kind}`);
          continue;
        }
        let entries: string[];
        try {
          entries = readdirSync(keyDir);
        } catch {
          // A stray file where a repository's directory belongs.
          await this.retire(keyDir);
          continue;
        }
        for (const entry of entries) {
          const dir = join(keyDir, entry);
          if (entry.startsWith(RETURNING_PREFIX)) {
            const refusal = await this.returnBoundaryRefusal(dir);
            if (refusal) {
              if (refusal !== "missing") {
                console.warn(`[worktree-pool] skipped ${dir} during sweep: ${refusal}`);
              }
              continue;
            }
            this.inBackground(this.finishReturn(dir));
          } else if (parkedAt(entry) === null) {
            await this.retire(dir);
          }
        }
      }
      await this.enforceBudget();
    });
  }

  /** Resolves once every queued pool change and background return started so far has finished. */
  async settled(): Promise<void> {
    for (;;) {
      await this.serial(async () => {});
      if (this.returns.size === 0) return;
      await Promise.all([...this.returns]);
    }
  }

  /** The idle slots of every repository, for tests and the budget. */
  idle(): string[] {
    return this.allIdleSlots().map((slot) => slot.dir);
  }

  /**
   * Validates the full path from `this.poolDir` down to a `returning-*` staging
   * directory AND its entire subtree before any destructive reset/clean runs.
   */
  private async returnBoundaryRefusal(
    staging: string,
  ): Promise<"missing" | "device-boundary" | "unreadable" | null> {
    const io = this.options.scanIo ?? defaultScanIo;
    const boundary = await validateWithinPoolRoot(this.poolDir, staging, io);
    if (boundary.kind === "missing") return "missing";
    if (boundary.kind !== "ok") return boundary.kind;
    if (!boundary.targetStat.isDirectory()) return "unreadable";
    return slotRemovalRefusal(staging, io, boundary.poolDev, this.poolDir);
  }

  /**
   * The slow half of a return: everything but the dependency tree goes,
   * then the slot is proven pristine and renamed idle - or retired.
   */
  private async finishReturn(staging: string): Promise<void> {
    const refusal = await this.returnBoundaryRefusal(staging);
    if (refusal) {
      if (refusal !== "missing") {
        console.warn(`[worktree-pool] refused to reset ${staging}: ${refusal}`);
      }
      return;
    }
    try {
      const common = await ownCheckout(staging);
      await git(staging, ["reset", "--hard", "--quiet"]);
      // -x: ignored files go too (build output, .env, reports from the last
      // task); -e keeps every node_modules, at any depth, out of the clean.
      await git(staging, ["clean", "-ffdxq", "-e", KEPT_DIR]);
      // The next task reads this tree's HEAD log as its own, to tell the
      // commits it made from the ones it only checked out (`unmergedWork`,
      // #1600); the task before it already had its work saved. Only this
      // tree's log goes: a linked worktree's HEAD log is its own.
      await git(staging, ["reflog", "expire", "--expire=all", "--expire-unreachable=all", "HEAD"]);
      await this.serial(async () => {
        const afterRefusal = await this.returnBoundaryRefusal(staging);
        if (afterRefusal) {
          if (afterRefusal !== "missing") {
            console.warn(`[worktree-pool] refused to park ${staging}: ${afterRefusal}`);
          }
          return;
        }
        if (!(await isPristineSlot(staging, common))) {
          await this.retire(staging);
          return;
        }
        const idle = join(dirname(staging), `${Date.now()}-${slotId()}`);
        await git(repoOf(common), ["worktree", "move", staging, idle]);
        await this.enforceBudget();
      });
    } catch (caught) {
      console.warn(`[worktree-pool] could not reset ${staging}:`, caught);
      await this.serial(() => this.retire(staging));
    }
  }

  /** Newest first, per repository, total count and total bytes; everything past a limit goes. */
  private async enforceBudget(): Promise<void> {
    const measure =
      this.options.measureSlotBytes ??
      ((dir: string) => measureDirectoryBytes(dir, this.options.scanIo, this.poolDir));
    const plan = await planIdleBudget(
      this.allIdleSlots(),
      {
        now: Date.now(),
        maxIdleAgeMs: this.maxIdleAgeMs,
        idlePerRepo: this.options.idlePerRepo ?? IDLE_PER_REPO,
        idleTotal: this.options.idleTotal ?? IDLE_TOTAL,
        maxIdleBytes: this.options.maxIdleBytes ?? MAX_IDLE_BYTES,
      },
      measure,
    );
    for (const { slot, reason } of plan.refused) {
      console.warn(`[worktree-pool] skipped ${slot.dir} during budget scan: ${reason}`);
    }
    for (const slot of plan.retire) await this.retire(slot.dir);
  }

  /**
   * Sole disposal owner for any pool entry: validates every segment below
   * `this.poolDir` against symlinks and device boundaries, preserves slots
   * holding unreachable commits or custom worktree-local refs (stripping only
   * regenerable `node_modules`), verifies no nested boundary/unreadable subtree
   * sits inside before calling `discard`, and prunes git metadata. Never throws.
   */
  private async retire(dir: string): Promise<void> {
    const io = this.options.scanIo ?? defaultScanIo;
    const ancestor = await validateWithinPoolRoot(this.poolDir, dir, io);
    if (ancestor.kind === "device-boundary" || ancestor.kind === "unreadable") {
      console.warn(`[worktree-pool] refused to retire ${dir}: ${ancestor.kind}`);
      return;
    }
    if (ancestor.kind === "ok" && (await slotHasUnreachableHistory(dir))) {
      await stripSlotDependencyTrees(dir, this.discard, io, this.poolDir);
      return;
    }
    const refusal = await slotRemovalRefusal(dir, io, undefined, this.poolDir);
    if (refusal) {
      console.warn(`[worktree-pool] refused to retire ${dir}: ${refusal}`);
      return;
    }
    const common = await commonDir(dir).catch(() => null);
    await this.discard(dir).catch((caught) => {
      console.warn(`[worktree-pool] could not retire ${dir}:`, caught);
    });
    if (common) await git(repoOf(common), ["worktree", "prune"]).catch(() => {});
  }

  private idleSlots(key: string): IdleSlot[] {
    let entries: string[];
    try {
      entries = readdirSync(join(this.poolDir, key));
    } catch {
      return [];
    }
    return entries
      .map((entry) => ({ dir: join(this.poolDir, key, entry), key, parkedAt: parkedAt(entry) }))
      .filter((slot): slot is IdleSlot => slot.parkedAt !== null)
      .sort((a, b) => b.parkedAt - a.parkedAt || b.dir.localeCompare(a.dir));
  }

  private allIdleSlots(): IdleSlot[] {
    let keys: string[];
    try {
      keys = readdirSync(this.poolDir);
    } catch {
      return [];
    }
    return keys
      .flatMap((key) => this.idleSlots(key))
      .sort((a, b) => b.parkedAt - a.parkedAt || b.dir.localeCompare(a.dir));
  }

  private get maxIdleAgeMs(): number {
    return this.options.maxIdleAgeMs ?? MAX_IDLE_AGE_MS;
  }

  private serial<T>(step: () => Promise<T>): Promise<T> {
    const run = this.queue.then(step, step);
    this.queue = run.catch(() => {});
    return run;
  }

  private inBackground(work: Promise<void>): void {
    const tracked: Promise<void> = work.finally(() => {
      this.returns.delete(tracked);
    });
    this.returns.add(tracked);
  }
}

/**
 * Whether a slot may be handed out: the root of its own checkout, of the
 * expected repository, detached (no task branch rides along), and holding
 * nothing but dependency trees - no change, no untracked or ignored file.
 * `read` compares the files with another index, and `missing` lets a
 * tracked file be absent (`copyToTakeBack`).
 */
export async function isPristineSlot(
  dir: string,
  common: string,
  read: { env?: NodeJS.ProcessEnv; missing?: boolean } = {},
): Promise<boolean> {
  try {
    await assertCheckoutOf(dir, common);
    // One status answers both questions: the branch header says whether HEAD
    // is detached, and the entries are everything the tree holds. Untracked
    // and ignored files are asked for explicitly, so a repository that hides
    // them in its config cannot make a dirty slot read as clean.
    const status = await git(
      dir,
      ["status", "--porcelain=v2", "--branch", "--ignored", "--untracked-files=normal"],
      { env: read.env },
    );
    const lines = status.split("\n").filter(Boolean);
    // Detached, as a parked slot must be: no task branch rides along.
    if (!lines.includes("# branch.head (detached)")) return false;
    return lines
      .filter((line) => !line.startsWith("# "))
      .every((line) => isKeptDependencyTree(line) || (read.missing && isMissingFile(line)));
  } catch {
    return false;
  }
}

/**
 * Whether a copy at a task's own path that is not on the task's branch can
 * be switched to it with nothing lost, as a start a quit cut short between
 * the copy's arrival and its branch switch leaves it: a pristine slot of
 * `repoDir`'s repository (`isPristineSlot`), with no git operation waiting
 * to be finished in it, on a commit a ref holds. Its `source` is "pool"
 * when the pool handed it over (`HANDOVER_REF` on its commit), "new" for
 * any other such copy. A copy with no index, as a quit between a seed's
 * clone and the clone's `git reset` leaves one (`WorktreeSeeds.addDetached`),
 * is `unindexed`: git reads its every file as untracked, so its files are
 * compared with its commit through a scratch index instead, a file the
 * clone had not reached yet counting as nothing lost, and the copy is left
 * as it was (`finishIndex` writes its index). Null for anything else - a
 * copy git cannot read included - which the caller refuses to reuse.
 */
export async function copyToTakeBack(
  dir: string,
  repoDir: string,
): Promise<{ source: "pool" | "new"; unindexed: boolean } | null> {
  let scratch: string | undefined;
  try {
    const common = await commonDir(repoDir);
    await assertCheckoutOf(dir, common);
    const [index, ...operations] = (
      await git(dir, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index",
        ...OPERATION_UNDER_WAY.flatMap((name) => ["--git-path", name]),
      ])
    ).split("\n");
    if (!index) return null;
    const found = await Promise.all([index, ...operations.filter(Boolean)].map(isThere));
    if (found.slice(1).includes(true)) return null;
    const unindexed = !found[0];
    let env: NodeJS.ProcessEnv | undefined;
    if (unindexed) {
      scratch = await mkdtemp(join(tmpdir(), "infinitary-take-back-"));
      env = { GIT_INDEX_FILE: join(scratch, "index") };
      await git(dir, ["read-tree", "HEAD"], { env });
    }
    if (!(await isPristineSlot(dir, common, { env, missing: unindexed }))) return null;
    // A commit made on the detached copy is on no ref, and the switch would drop it.
    const held = await git(dir, [
      "for-each-ref",
      "--contains",
      "HEAD",
      "--count=1",
      "--format=%(refname)",
    ]);
    if (!held) return null;
    const marked = await git(dir, [
      "for-each-ref",
      "--points-at",
      "HEAD",
      "--format=%(refname)",
      HANDOVER_REF,
    ]);
    return { source: marked ? "pool" : "new", unindexed };
  } catch {
    return null;
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Writes the index of a copy taken back without one (`copyToTakeBack`)
 * from its commit, touching no file, then writes each tracked file the
 * clone had not reached; `checkout-index` without `--force` overwrites no
 * file already there.
 */
export async function finishIndex(dir: string): Promise<void> {
  await git(dir, ["reset", "--quiet"]);
  await git(dir, ["checkout-index", "--all", "--quiet"]);
}

/**
 * Whether a copy of `repoDir`'s repository at `dir` is detached on exactly
 * the commit `branch` points at, with no git operation waiting to be
 * finished in it: what a crewmate's own `git checkout <sha>` of its branch's
 * commit leaves, so checking the branch out again changes no file and loses
 * no commit. Edits are the caller's to read. False for anything else, a copy
 * git cannot read included.
 */
export async function detachedOnBranch(
  dir: string,
  repoDir: string,
  branch: string,
): Promise<boolean> {
  try {
    if ((await ownCheckout(dir)) !== (await commonDir(repoDir))) return false;
    if ((await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"])) !== "HEAD") return false;
    const head = await git(dir, ["rev-parse", "HEAD"]);
    const tip = await git(repoDir, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}^{commit}`,
    ]);
    if (!tip || head !== tip) return false;
    const operations = await git(dir, [
      "rev-parse",
      "--path-format=absolute",
      ...OPERATION_UNDER_WAY.flatMap((name) => ["--git-path", name]),
    ]);
    const found = await Promise.all(
      operations
        .split("\n")
        .filter(Boolean)
        .map((path) =>
          access(path).then(
            () => true,
            () => false,
          ),
        ),
    );
    return !found.includes(true);
  } catch {
    return false;
  }
}

/** Takes the handover mark off a copy now on its task's branch (`HANDOVER_REF`); a copy without one is left as it is. */
export async function dropHandoverMark(dir: string): Promise<void> {
  await git(dir, ["update-ref", "-d", HANDOVER_REF]);
}

function isThere(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** `1 .D ...`: a tracked file gone from the tree, its index entry unchanged. */
function isMissingFile(line: string): boolean {
  return line.startsWith("1 .D ");
}

/** `! node_modules/` or `! packages/x/node_modules/` - an ignored dependency tree. */
function isKeptDependencyTree(line: string): boolean {
  if (!line.startsWith("! ")) return false;
  const path = line.slice(2).replace(/\/$/, "");
  return basename(path) === KEPT_DIR;
}

async function isCommonlyReachable(repo: string, sha: string): Promise<boolean> {
  const containing = await git(repo, ["for-each-ref", "--contains", sha, "--format=%(refname)"]);
  return containing.split("\n").some((ref) => ref.length > 0 && !ref.startsWith("refs/worktree/"));
}

type AcquisitionRefState =
  | { kind: "none-reachable" }
  | { kind: "none-unreachable"; head: string; repo: string }
  | { kind: "reachable-head-marker" }
  | { kind: "protected" };

/**
 * Inspects a slot's `HEAD` reachability and `refs/worktree/*` before warm `acquire` touches or moves it:
 * - `"none-reachable"`: no `refs/worktree/*` and `HEAD` is reachable from common refs.
 * - `"none-unreachable"`: no `refs/worktree/*`, but `HEAD` alone protects its commit (caller pins a durable ref first).
 * - `"reachable-head-marker"`: only `HANDOVER_REF` exists, pointing to `HEAD`, and that commit is commonly reachable.
 * - `"protected"`: a custom `refs/worktree/*` ref exists, or `HANDOVER_REF` points to a different or unreachable commit
 *   (or git inspection failed): skip without touching refs, moving, or retiring the slot.
 */
async function inspectSlotAcquisitionRefs(dir: string): Promise<AcquisitionRefState> {
  try {
    const common = await ownCheckout(dir);
    const repo = repoOf(common);
    const head = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (!head) return { kind: "protected" };
    const localRefs = (
      await git(dir, [
        "for-each-ref",
        "--format=%(refname)%09%(objecttype)%09%(objectname)",
        "refs/worktree/",
      ])
    )
      .split("\n")
      .filter(Boolean);
    if (localRefs.length === 0) {
      return (await isCommonlyReachable(repo, head))
        ? { kind: "none-reachable" }
        : { kind: "none-unreachable", head, repo };
    }
    for (const line of localRefs) {
      const [refname, objecttype, objectname] = line.split("\t");
      if (!refname || !objectname || refname !== HANDOVER_REF) return { kind: "protected" };
      const targetSha =
        objecttype === "commit"
          ? objectname
          : await git(dir, ["rev-parse", "--verify", "--quiet", `${refname}^{commit}`]);
      if (!targetSha || targetSha !== head) return { kind: "protected" };
      if (!(await isCommonlyReachable(repo, targetSha))) return { kind: "protected" };
    }
    return { kind: "reachable-head-marker" };
  } catch {
    return { kind: "protected" };
  }
}

/**
 * True when a parked slot holds any git history or worktree-local ref that
 * retiring the worktree and running `git worktree prune` could orphan:
 * - its `HEAD` commit is not reachable from any common repository ref;
 * - any custom `refs/worktree/*` ref (other than `HANDOVER_REF`) exists there;
 * - `HANDOVER_REF` points to a commit not reachable from common refs; or
 * - the directory has a `.git` entry whose reachability cannot be verified
 *   (fail closed so a transient git error never destroys local objects).
 */
export async function slotHasUnreachableHistory(dir: string): Promise<boolean> {
  const dotGit = await lstat(join(dir, ".git")).catch(() => undefined);
  if (!dotGit) return false;
  try {
    const common = await ownCheckout(dir);
    const head = await git(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (!head) return true;
    const commits = new Set<string>([head]);
    const localRefs = (
      await git(dir, [
        "for-each-ref",
        "--format=%(refname)%09%(objecttype)%09%(objectname)",
        "refs/worktree/",
      ])
    )
      .split("\n")
      .filter(Boolean);
    for (const line of localRefs) {
      const [refname, objecttype, objectname] = line.split("\t");
      if (!refname || !objectname) return true;
      // Preserve any custom worktree-local ref (e.g. a proof ref) that `worktree prune` would drop.
      if (refname !== HANDOVER_REF) return true;
      const targetSha =
        objecttype === "commit"
          ? objectname
          : await git(dir, ["rev-parse", "--verify", "--quiet", `${refname}^{commit}`]);
      if (!targetSha || targetSha !== head) return true;
      commits.add(targetSha);
    }
    const repo = repoOf(common);
    for (const sha of commits) {
      if (!(await isCommonlyReachable(repo, sha))) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Removes only regenerable git-ignored `node_modules` directories inside a
 * parked worktree through `discard`, leaving the checkout, `HEAD`, reflogs,
 * worktree-local refs and git registration untouched. Never follows symlinks
 * and validates every segment below `poolDir` (when given) plus every
 * descendant subtree against device boundaries and readability.
 */
export async function stripSlotDependencyTrees(
  dir: string,
  discard: (path: string) => Promise<void>,
  io: DirectoryScanIo = defaultScanIo,
  poolDir?: string,
): Promise<string[]> {
  const root = resolve(dir);
  let rootDev: bigint;
  if (poolDir !== undefined) {
    const boundary = await validateWithinPoolRoot(poolDir, root, io);
    if (boundary.kind !== "ok" || !boundary.targetStat.isDirectory()) {
      if (boundary.kind === "device-boundary" || boundary.kind === "unreadable") {
        console.warn(`[worktree-pool] refused to strip ${root}: ${boundary.kind}`);
      }
      return [];
    }
    rootDev = boundary.poolDev;
  } else {
    const rootStat = await io.lstat(root, { bigint: true }).catch(() => undefined);
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    rootDev = rootStat.dev;
  }
  let status: string;
  try {
    status = await git(dir, ["status", "--porcelain=v2", "--ignored", "--untracked-files=normal"]);
  } catch {
    return [];
  }
  const stripped: string[] = [];
  for (const line of status.split("\n").filter(Boolean)) {
    if (!isKeptDependencyTree(line)) continue;
    const rel = line.slice(2).replace(/\/$/, "");
    const target = resolve(root, rel);
    const within = relative(root, target);
    if (!within || within.startsWith(`..${sep}`) || within === ".." || isAbsolute(within)) continue;
    const refusal = await slotRemovalRefusal(target, io, rootDev, poolDir ?? root);
    if (refusal) {
      console.warn(`[worktree-pool] refused to strip ${target}: ${refusal}`);
      continue;
    }
    const stat = await io.lstat(target, { bigint: true }).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    try {
      await discard(target);
      stripped.push(target);
    } catch (caught) {
      console.warn(`[worktree-pool] could not strip ${target}:`, caught);
    }
  }
  return stripped;
}

/** The repository's shared git directory, resolved: one pool per repository. */
export async function commonDir(dir: string): Promise<string> {
  const common = await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return realpathSync(common);
}

/**
 * The repository `dir` is the root of a checkout of, as its shared git
 * directory - or a refusal when it is not the root of its own checkout:
 * `git -C` walks up to any enclosing repository, and resetting THAT one
 * would destroy someone else's work. One git process answers both.
 */
export async function ownCheckout(dir: string): Promise<string> {
  const [top, common] = (
    await git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])
  ).split("\n");
  if (!top || !common || realpathSync(top) !== realpathSync(dir)) {
    throw new Error(`${dir} is not a checkout of its own`);
  }
  return realpathSync(common);
}

async function assertCheckoutOf(dir: string, common: string): Promise<void> {
  if ((await ownCheckout(dir)) !== common) {
    throw new Error(`${dir} belongs to another repository`);
  }
}

/** Where git commands about the whole repository run: its main checkout, or the bare directory. */
export function repoOf(common: string): string {
  return basename(common) === ".git" ? dirname(common) : common;
}

export function repoKey(common: string): string {
  return createHash("sha256").update(resolve(common)).digest("hex").slice(0, 16);
}

function slotId(): string {
  return randomUUID().slice(0, 8);
}

/** The park time an idle slot's name carries, or null for anything else. */
function parkedAt(name: string): number | null {
  const match = /^(\d{13})-[0-9a-f]{8}$/.exec(name);
  return match ? Number(match[1]) : null;
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

type PoolBoundaryResult =
  | { kind: "ok"; poolDev: bigint; targetStat: Awaited<ReturnType<DirectoryScanIo["lstat"]>> }
  | { kind: "missing"; poolDev?: bigint }
  | { kind: "device-boundary" }
  | { kind: "unreadable" };

/**
 * Validates every path segment strictly below `poolDir` down to `target`:
 * refuses any symlinked or mounted ancestor/target so neither budget scans nor
 * recursive disposals/strips can escape the trusted pool filesystem.
 */
export async function validateWithinPoolRoot(
  poolDir: string,
  target: string,
  io: DirectoryScanIo = defaultScanIo,
): Promise<PoolBoundaryResult> {
  const trustedRoot = resolve(poolDir);
  const resolvedTarget = resolve(target);
  const rel = relative(trustedRoot, resolvedTarget);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { kind: "unreadable" };
  }
  let poolStat: Awaited<ReturnType<DirectoryScanIo["lstat"]>>;
  try {
    poolStat = await io.lstat(trustedRoot, { bigint: true });
  } catch (error) {
    return isMissingFsError(error) ? { kind: "missing" } : { kind: "unreadable" };
  }
  if (poolStat.isSymbolicLink() || !poolStat.isDirectory()) return { kind: "unreadable" };
  const poolDev = poolStat.dev;
  const segments = rel.split(sep).filter(Boolean);
  let current = trustedRoot;
  let lastStat: Awaited<ReturnType<DirectoryScanIo["lstat"]>> = poolStat;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i] as string);
    let stat: Awaited<ReturnType<DirectoryScanIo["lstat"]>>;
    try {
      stat = await io.lstat(current, { bigint: true });
    } catch (error) {
      return isMissingFsError(error) ? { kind: "missing", poolDev } : { kind: "unreadable" };
    }
    if (stat.isSymbolicLink()) return { kind: "unreadable" };
    if (stat.dev !== poolDev) return { kind: "device-boundary" };
    if (i < segments.length - 1 && !stat.isDirectory()) return { kind: "unreadable" };
    lastStat = stat;
  }
  return { kind: "ok", poolDev, targetStat: lastStat };
}

/**
 * Checks whether recursively deleting `dir` would cross a symlinked ancestor,
 * a filesystem/device boundary, or an unreadable/unverified subtree. A missing
 * path under a valid pool root returns `null` so stale git worktree metadata
 * can still be pruned.
 */
export async function slotRemovalRefusal(
  dir: string,
  io: DirectoryScanIo = defaultScanIo,
  expectedDev?: bigint,
  poolDir?: string,
): Promise<"device-boundary" | "unreadable" | null> {
  let rootStat: Awaited<ReturnType<DirectoryScanIo["lstat"]>>;
  let rootDev: bigint;
  if (poolDir !== undefined) {
    const boundary = await validateWithinPoolRoot(poolDir, dir, io);
    if (boundary.kind === "missing") return null;
    if (boundary.kind === "device-boundary" || boundary.kind === "unreadable") {
      return boundary.kind;
    }
    if (expectedDev !== undefined && boundary.poolDev !== expectedDev) return "device-boundary";
    rootStat = boundary.targetStat;
    rootDev = boundary.poolDev;
    if (!rootStat.isDirectory()) return null;
  } else {
    try {
      rootStat = await io.lstat(dir, { bigint: true });
    } catch (error) {
      return isMissingFsError(error) ? null : "unreadable";
    }
    if (rootStat.isSymbolicLink()) return "unreadable";
    if (!rootStat.isDirectory()) return null;
    let parentDev = expectedDev;
    if (parentDev === undefined) {
      const parentStat = await io
        .lstat(dirname(resolve(dir)), { bigint: true })
        .catch(() => undefined);
      if (!parentStat?.isDirectory()) return "unreadable";
      parentDev = parentStat.dev;
    }
    if (rootStat.dev !== parentDev) return "device-boundary";
    rootDev = rootStat.dev;
  }
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const names = await io.readdir(current).catch(() => undefined);
    if (!names) return "unreadable";
    for (const name of names) {
      const child = join(current, name);
      const stat = await io.lstat(child, { bigint: true }).catch(() => undefined);
      if (!stat) return "unreadable";
      if (stat.isSymbolicLink()) continue;
      if (stat.dev !== rootDev) return "device-boundary";
      if (stat.isDirectory()) stack.push(child);
    }
  }
  return null;
}

/**
 * Real disk bytes under `root`, read through `plainFs` so `.asar` archives in
 * `node_modules/electron` are counted as files rather than traversed as virtual
 * folders. Never follows symlinks, validates every segment below `poolDir`
 * (when given), stays on one filesystem device, counts each hardlinked inode
 * under `root` once, and distinguishes missing paths, device boundaries, and
 * unreadable subtrees from measured bytes.
 */
export async function measureDirectoryBytes(
  root: string,
  io: DirectoryScanIo = defaultScanIo,
  poolDir?: string,
): Promise<DirectorySizeResult> {
  let rootStat: Awaited<ReturnType<DirectoryScanIo["lstat"]>>;
  let rootDev: bigint;
  if (poolDir !== undefined) {
    const boundary = await validateWithinPoolRoot(poolDir, root, io);
    if (boundary.kind !== "ok") return { kind: boundary.kind };
    rootStat = boundary.targetStat;
    rootDev = boundary.poolDev;
    if (rootStat.isFile()) return { kind: "ok", bytes: fileDiskBytes(rootStat) };
    if (!rootStat.isDirectory()) return { kind: "unreadable" };
  } else {
    try {
      rootStat = await io.lstat(root, { bigint: true });
    } catch (error) {
      return isMissingFsError(error) ? { kind: "missing" } : { kind: "unreadable" };
    }
    if (rootStat.isSymbolicLink()) return { kind: "unreadable" };
    if (rootStat.isFile()) return { kind: "ok", bytes: fileDiskBytes(rootStat) };
    if (!rootStat.isDirectory()) return { kind: "unreadable" };
    const parentStat = await io
      .lstat(dirname(resolve(root)), { bigint: true })
      .catch(() => undefined);
    if (!parentStat?.isDirectory()) return { kind: "unreadable" };
    if (rootStat.dev !== parentStat.dev) return { kind: "device-boundary" };
    rootDev = rootStat.dev;
  }
  const seenInodes = new Set<string>();
  let total = 0;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    const names = await io.readdir(dir).catch(() => undefined);
    if (!names) return { kind: "unreadable" };
    for (const name of names) {
      const child = join(dir, name);
      const stat = await io.lstat(child, { bigint: true }).catch(() => undefined);
      if (!stat) return { kind: "unreadable" };
      if (stat.isSymbolicLink()) continue;
      if (stat.dev !== rootDev) return { kind: "device-boundary" };
      if (stat.isDirectory()) {
        stack.push(child);
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.nlink > 1n) {
        const id = `${stat.dev}:${stat.ino}`;
        if (seenInodes.has(id)) continue;
        seenInodes.add(id);
      }
      total += fileDiskBytes(stat);
    }
  }
  return { kind: "ok", bytes: total };
}

function fileDiskBytes(stat: { blocks?: bigint; size: bigint }): number {
  // POSIX `blocks` reports allocated 512-byte sectors (avoiding sparse inflation);
  // fall back to `size` on Windows and for filesystems storing tiny files inline.
  if (hostPlatform() !== "win32" && typeof stat.blocks === "bigint" && stat.blocks > 0n) {
    return Number(stat.blocks * 512n);
  }
  return Number(stat.size);
}
