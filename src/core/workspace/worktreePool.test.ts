import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { gitStops } from "../../../tests/helpers/gitStops";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type AppPaths, appPathsFor } from "../paths";
import { lstat, readdir } from "../plainFs";
import { removeAll } from "../removeWhole";
import { git } from "./git";
import {
  keptRefFor,
  type TaskWorkspace,
  WorkspaceService,
  type WorkspaceServiceOptions,
} from "./workspaceService";
import {
  type DirectoryScanIo,
  isPristineSlot,
  POOL_PRESERVED_REF_PREFIX,
  slotHasUnreachableHistory,
  stripSlotDependencyTrees,
  WorktreePool,
} from "./worktreePool";

// Integration budget (docs/test-cohorts.md): real git, the slowest test
// 2.177 s at its fastest of three eight-worker Mac runs (pass 4).
vi.setConfig({ testTimeout: 15_000 });

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

/**
 * The warm worktree pool (captain's board answer 2026-09-23: "Hybrid -
 * Infinitary code, treehouse design / fetch the default branch at dispatch /
 * after the always-clean work"), exercised end to end through the public
 * WorkspaceService surface the supervisor uses - dispatch
 * (`createTaskWorktree`), close (`retireTaskWorktree`, #270's save first),
 * boot (`sweepPool`) - over real git repositories.
 */

const ROOT_PACKAGE_MANAGER = (
  JSON.parse(readFileSync(join(__dirname, "..", "..", "..", "package.json"), "utf8")) as {
    packageManager: string;
  }
).packageManager;

function tmp(prefix: string): string {
  return scratchDir(prefix);
}

function service(options: WorkspaceServiceOptions = {}): {
  paths: AppPaths;
  workspace: WorkspaceService;
} {
  const paths = appPathsFor(tmp("infinitary-pool-"));
  return { paths, workspace: new WorkspaceService(paths, options) };
}

/**
 * The fixture repositories are built by git once per file and every test
 * gets its own copy of the files. Each test drives dozens of real git
 * processes through the service, one after another, and that is the thing
 * under test; building its fixture the same way again for every test was a
 * second chain of processes in front of it that tested nothing.
 */
function once<T>(build: () => Promise<T>): () => Promise<T> {
  let built: Promise<T> | undefined;
  return () => {
    built ??= build();
    return built;
  };
}

const projectTemplate = once(async () => {
  const dir = tmp("infinitary-pool-template-");
  await git(dir, ["init", "--quiet", "--initial-branch=main"]);
  await git(dir, ["config", "user.name", "Pool Test"]);
  await git(dir, ["config", "user.email", "pool@test"]);
  // The template is copied file by file, so no git may still be writing in it
  // when `commit` returns: git 2.55's auto maintenance runs detached, holding
  // `.git/objects/maintenance.lock` past the commit, and a copy that listed
  // the lock failed with ENOENT once it was gone.
  await git(dir, ["config", "maintenance.auto", "false"]);
  writeFileSync(join(dir, ".gitignore"), "node_modules/\nout/\n.env\n");
  writeFileSync(join(dir, "README.md"), "# project\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", "init"]);
  return dir;
});

/** A repository with an ignore file like a real project's, one commit on main. */
async function project(): Promise<string> {
  const dir = tmp("infinitary-pool-repo-");
  cpSync(await projectTemplate(), dir, { recursive: true });
  return dir;
}

async function commitFile(dir: string, file: string, text: string): Promise<string> {
  writeFileSync(join(dir, file), text);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", `change ${file}`]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/** What a crewmate leaves behind: every kind of dirt, plus a dependency tree. */
function dirty(cwd: string): void {
  writeFileSync(join(cwd, "README.md"), "# edited by the task\n");
  writeFileSync(join(cwd, "notes.txt"), "untracked\n");
  mkdirSync(join(cwd, "out"), { recursive: true });
  writeFileSync(join(cwd, "out", "bundle.js"), "built\n");
  writeFileSync(join(cwd, ".env"), "SECRET=1\n");
  mkdirSync(join(cwd, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(cwd, "node_modules", "dep", "index.js"), "module.exports = 42;\n");
}

async function closeTask(workspace: WorkspaceService, ws: TaskWorkspace) {
  const retired = await workspace.retireTaskWorktree(ws);
  await workspace.poolSettled();
  return retired;
}

describe("warm worktree pool: a closed task's tree is reused, never dirty", () => {
  it("hands the next task the returned tree, clean on its own branch, dependencies intact, the last task's work saved", async () => {
    const repo = await project();
    const { paths, workspace } = service();
    const first = await workspace.createTaskWorktree("aaaa1111", repo);
    expect(first.acquired?.source).toBe("new");
    dirty(first.cwd);

    const retired = await closeTask(workspace, first);
    expect(retired.outcome).toBe("removed");
    expect(existsSync(first.cwd)).toBe(false);
    expect(await git(repo, ["branch", "--list", first.branch])).toBe("");
    expect(workspace.pooledTrees()).toHaveLength(1);

    const second = await workspace.createTaskWorktree("bbbb2222", repo);
    expect(second.acquired?.source).toBe("pool");
    expect(second.cwd).toBe(join(paths.worktreesDir, "bbbb2222"));
    expect(workspace.pooledTrees()).toHaveLength(0);
    expect(await git(second.cwd, ["symbolic-ref", "--short", "HEAD"])).toBe("fm/task-bbbb2222");
    expect(await git(second.cwd, ["rev-parse", "HEAD"])).toBe(
      await git(repo, ["rev-parse", "HEAD"]),
    );
    // Nothing of the last task survives but the dependency tree.
    expect(await git(second.cwd, ["status", "--porcelain", "--ignored"])).toBe("!! node_modules/");
    expect(existsSync(join(second.cwd, "node_modules", "dep", "index.js"))).toBe(true);
    // ...and everything it did is on its kept ref (#270), not lost.
    const kept = keptRefFor("aaaa1111");
    expect(await git(repo, ["show", `${kept}:README.md`])).toBe("# edited by the task");
    expect(await git(repo, ["show", `${kept}:notes.txt`])).toBe("untracked");
    const listed = await git(repo, ["worktree", "list", "--porcelain"]);
    expect(listed).toContain("bbbb2222");
    expect(listed).not.toContain("aaaa1111");
  });

  it("gives each repository its own trees: another project's warm tree is never handed out", async () => {
    const one = await project();
    const two = await project();
    const { workspace } = service();
    await closeTask(workspace, await workspace.createTaskWorktree("cccc1111", one));
    const other = await workspace.createTaskWorktree("cccc2222", two);
    expect(other.acquired?.source).toBe("new");
    expect(workspace.pooledTrees()).toHaveLength(1);
  });

  it("fails closed: a parked tree that is no longer pristine is retired and a new one is made", async () => {
    const repo = await project();
    const { paths, workspace } = service();
    await closeTask(workspace, await workspace.createTaskWorktree("dddd1111", repo));
    const [slot] = workspace.pooledTrees();
    // Something wrote into the idle tree after it was proven clean.
    writeFileSync(join(slot as string, "stray.txt"), "who wrote this\n");

    const next = await workspace.createTaskWorktree("dddd2222", repo);
    expect(next.acquired?.source).toBe("new");
    expect(existsSync(join(next.cwd, "stray.txt"))).toBe(false);
    expect(existsSync(slot as string)).toBe(false);
    await workspace.deletionsSettled();
    expect(readdirSync(paths.worktreeTrashDir)).toEqual([]);
    expect(await git(repo, ["worktree", "list"])).not.toContain(slot as string);
  });

  // INF-18986, and #1368 from outside: git cannot clean a build's read-only folder out of the
  // tree, so the tree is retired, and it stayed in the trash for good.
  it("deletes a returned tree whole that a read-only folder kept out of the pool", async () => {
    const repo = await project();
    const { paths, workspace } = service();
    onTestFinished(() => void removeAll(paths.userData));
    const task = await workspace.createTaskWorktree("abab3333", repo);
    const cache = join(task.cwd, "out", "rivet@v1.2.0");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "rivet.go"), "package rivet\n");
    chmodSync(cache, 0o555);

    await closeTask(workspace, task);
    await workspace.deletionsSettled();

    expect(existsSync(task.cwd)).toBe(false);
    expect(readdirSync(paths.worktreeTrashDir)).toEqual([]);
    const copies = await git(repo, ["worktree", "list", "--porcelain"]);
    expect(copies.match(/^worktree /gm)).toHaveLength(1);
  });

  it("keeps the newest trees within the budget and retires the rest", async () => {
    const repo = await project();
    const { paths, workspace } = service({ pool: { idlePerRepo: 1 } });
    const a = await workspace.createTaskWorktree("eeee1111", repo);
    const b = await workspace.createTaskWorktree("eeee2222", repo);
    await closeTask(workspace, a);
    await closeTask(workspace, b);
    expect(workspace.pooledTrees()).toHaveLength(1);
    await workspace.deletionsSettled();
    // git forgot the retired one: only the main checkout and the kept tree,
    // beside the checkout a Mac clones new copies from.
    const seeds = realpathSync(dirname(paths.worktreeSeedsDir));
    const trees = (await git(repo, ["worktree", "list"]))
      .split("\n")
      .filter((tree) => !tree.startsWith(join(seeds, "worktree-seeds")));
    expect(trees).toHaveLength(2);
  });

  it("retires older idle slots when combined disk bytes exceed maxIdleBytes without dropping kept refs or commits", async () => {
    const repo = await project();
    // Each slot writes a 256 KiB payload in node_modules; budget fits 1 slot (~256 KiB) but not 2 (~512 KiB).
    const { paths, workspace } = service({
      pool: { idlePerRepo: 3, idleTotal: 8, maxIdleBytes: 384 * 1024 },
    });
    const a = await workspace.createTaskWorktree("eb011111", repo);
    const savedCommit = await commitFile(a.cwd, "work-a.txt", "kept commit from retired slot\n");
    mkdirSync(join(a.cwd, "node_modules", "electron"), { recursive: true });
    writeFileSync(join(a.cwd, "node_modules", "electron", "app.asar"), Buffer.alloc(256 * 1024, 1));
    await closeTask(workspace, a);
    expect(workspace.pooledTrees()).toHaveLength(1);

    const b = await workspace.createTaskWorktree("eb022222", repo);
    const c = await workspace.createTaskWorktree("eb033333", repo);
    for (const ws of [b, c]) {
      mkdirSync(join(ws.cwd, "node_modules", "electron"), { recursive: true });
      writeFileSync(
        join(ws.cwd, "node_modules", "electron", "app.asar"),
        Buffer.alloc(256 * 1024, 2),
      );
    }
    await closeTask(workspace, b);
    expect(workspace.pooledTrees()).toHaveLength(1);
    await closeTask(workspace, c);
    expect(workspace.pooledTrees()).toHaveLength(1);
    await workspace.deletionsSettled();
    const seeds = realpathSync(dirname(paths.worktreeSeedsDir));
    const trees = (await git(repo, ["worktree", "list"]))
      .split("\n")
      .filter((tree) => !tree.startsWith(join(seeds, "worktree-seeds")));
    expect(trees).toHaveLength(2);
    // Retiring older idle slots only prunes worktree admin files, preserving kept refs and commit objects.
    const kept = keptRefFor("eb011111");
    expect(await git(repo, ["show", `${kept}:work-a.txt`])).toBe("kept commit from retired slot");
    expect(await git(repo, ["cat-file", "-t", savedCommit])).toBe("commit");
  });

  // Bounded check (all 8 combinations of HEAD reachability, custom worktree-local proof ref,
  // and ignored root+nested node_modules): enforceBudget retires+prunes a slot over budget
  // only when HEAD is reachable from common refs and no custom refs/worktree/* exists;
  // otherwise it preserves the checkout, HEAD, unreachable commit and proof ref while
  // stripping only regenerable git-ignored node_modules directories.
  it("preserves slots with unreachable HEAD or worktree-local proof refs across all 8 bounded layouts and strips only node_modules", async () => {
    const cases = [false, true].flatMap((headUnreachable) =>
      [false, true].flatMap((hasProofRef) =>
        [false, true].map((hasNodeModules) => ({ headUnreachable, hasProofRef, hasNodeModules })),
      ),
    );
    expect(cases).toHaveLength(8);

    for (const { headUnreachable, hasProofRef, hasNodeModules } of cases) {
      const repo = await project();
      // Add a tracked subdirectory so nested apps/web/node_modules/ is reported cleanly by git status.
      mkdirSync(join(repo, "apps", "web"), { recursive: true });
      await commitFile(repo, join("apps", "web", "package.json"), '{"name":"web"}\n');

      const { paths, workspace } = service({
        pool: { idlePerRepo: 1, idleTotal: 8, maxIdleBytes: 512 * 1024 },
      });
      const first = await workspace.createTaskWorktree("ec011111", repo);
      // Open the second task before closing the first so it gets its own checkout instead of acquiring slotA.
      const second = await workspace.createTaskWorktree("ec022222", repo);
      let unreachableSha: string | undefined;
      if (headUnreachable) {
        unreachableSha = await commitFile(first.cwd, "orphan.txt", "only in parked slot\n");
      }
      if (hasNodeModules) {
        mkdirSync(join(first.cwd, "node_modules", "electron"), { recursive: true });
        writeFileSync(
          join(first.cwd, "node_modules", "electron", "app.asar"),
          Buffer.alloc(256 * 1024, 1),
        );
        mkdirSync(join(first.cwd, "apps", "web", "node_modules", "pkg"), { recursive: true });
        writeFileSync(
          join(first.cwd, "apps", "web", "node_modules", "pkg", "bundle.js"),
          Buffer.alloc(128 * 1024, 2),
        );
      }
      await closeTask(workspace, first);
      const [slotA] = workspace.pooledTrees();
      if (!slotA) throw new Error("expected first parked slot");

      if (headUnreachable) {
        // Drop the kept ref so only slotA's detached HEAD holds unreachableSha.
        await git(repo, ["update-ref", "-d", keptRefFor("ec011111")]);
        expect(await git(repo, ["for-each-ref", "--contains", unreachableSha as string])).toBe("");
      }
      let proofSha: string | undefined;
      if (hasProofRef) {
        const mainSha = await git(repo, ["rev-parse", "main"]);
        proofSha = unreachableSha ?? mainSha;
        await git(slotA, ["update-ref", "refs/worktree/proof-1", proofSha]);
      }

      const mustPreserve = headUnreachable || hasProofRef;
      expect(await slotHasUnreachableHistory(slotA)).toBe(mustPreserve);

      // Park the newer slot so enforceBudget tries to evict slotA by both idlePerRepo (1) and maxIdleBytes.
      mkdirSync(join(second.cwd, "node_modules", "dep"), { recursive: true });
      writeFileSync(
        join(second.cwd, "node_modules", "dep", "index.js"),
        Buffer.alloc(256 * 1024, 3),
      );
      await closeTask(workspace, second);
      await workspace.deletionsSettled();

      if (mustPreserve) {
        // Slot A stayed registered with its checkout, HEAD and proof ref intact; only node_modules went.
        expect(existsSync(slotA)).toBe(true);
        expect(existsSync(join(slotA, "node_modules"))).toBe(false);
        expect(existsSync(join(slotA, "apps", "web", "node_modules"))).toBe(false);
        expect(existsSync(join(slotA, "apps", "web", "package.json"))).toBe(true);
        if (headUnreachable && unreachableSha) {
          expect(await git(slotA, ["rev-parse", "HEAD"])).toBe(unreachableSha);
          expect(await git(repo, ["cat-file", "-t", unreachableSha])).toBe("commit");
        }
        if (hasProofRef && proofSha) {
          expect(await git(slotA, ["rev-parse", "refs/worktree/proof-1"])).toBe(proofSha);
        }
        // Newest warm slot stays intact with its dependencies.
        const remaining = workspace.pooledTrees();
        expect(remaining).toContain(slotA);
        expect(remaining).toHaveLength(2);
      } else {
        // Reachable slot with no custom worktree-local refs was retired and pruned cleanly.
        expect(existsSync(slotA)).toBe(false);
        expect(workspace.pooledTrees()).toHaveLength(1);
        const seeds = realpathSync(dirname(paths.worktreeSeedsDir));
        const trees = (await git(repo, ["worktree", "list"]))
          .split("\n")
          .filter((tree) => !tree.startsWith(join(seeds, "worktree-seeds")));
        expect(trees).toHaveLength(2);
      }
    }
  }, 60_000);

  it("refuses deletion across a nested device boundary under byte cap, age/count retirement, and dependency stripping, leaving sentinel and git records intact", async () => {
    const repo = await project();
    const { paths, workspace } = service({
      pool: { idlePerRepo: 4, idleTotal: 8, maxIdleBytes: 10 * 1024 * 1024 },
    });
    const first = await workspace.createTaskWorktree("ea011111", repo);
    const mountedDir = join(first.cwd, "node_modules", "mounted-vol");
    mkdirSync(mountedDir, { recursive: true });
    writeFileSync(join(mountedDir, "sentinel.txt"), "do-not-delete\n");
    await closeTask(workspace, first);
    const [slot] = workspace.pooledTrees();
    if (!slot) throw new Error("expected parked slot");
    const slotMounted = join(slot, "node_modules", "mounted-vol");
    const sentinel = join(slotMounted, "sentinel.txt");
    expect(existsSync(sentinel)).toBe(true);

    // Controlled device-boundary seam: mountedDir sits on a different filesystem dev ID.
    const boundaryIo: DirectoryScanIo = {
      readdir: (p) => readdir(p),
      lstat: async (p, opts) => {
        const real = await lstat(p, opts);
        if (resolve(p) === resolve(slotMounted)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            dev: real.dev + 42n,
          });
        }
        return real;
      },
    };
    const discarded: string[] = [];
    const trackingDiscard = async (dir: string) => {
      discarded.push(dir);
      await rm(dir, { recursive: true, force: true });
    };

    // 1. Byte-budget sweep refuses the device-boundary slot without calling discard or pruning git.
    const budgetPool = new WorktreePool(paths.worktreePoolDir, trackingDiscard, {
      idlePerRepo: 4,
      idleTotal: 8,
      maxIdleBytes: 1,
      scanIo: boundaryIo,
    });
    await budgetPool.sweep();
    expect(discarded).toEqual([]);
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, "utf8")).toBe("do-not-delete\n");
    expect(await git(repo, ["worktree", "list"])).toContain(realpathSync(slot));

    // 2. Age/count retirement ALSO enforces the device boundary at the actual deletion owner (`retire`).
    const agePool = new WorktreePool(paths.worktreePoolDir, trackingDiscard, {
      idlePerRepo: 0,
      idleTotal: 0,
      maxIdleAgeMs: 0,
      scanIo: boundaryIo,
    });
    await agePool.sweep();
    expect(discarded).toEqual([]);
    expect(existsSync(sentinel)).toBe(true);
    expect(await git(repo, ["worktree", "list"])).toContain(realpathSync(slot));

    // 3. Stripping `node_modules` for an unreachable slot also refuses a tree containing a device boundary.
    const stripped = await stripSlotDependencyTrees(
      slot,
      trackingDiscard,
      boundaryIo,
      paths.worktreePoolDir,
    );
    expect(stripped).toEqual([]);
    expect(discarded).toEqual([]);
    expect(existsSync(sentinel)).toBe(true);

    // 4. An unreadable measurement refuses removal rather than counting as 0 bytes or deleting blindly.
    const unreadablePool = new WorktreePool(paths.worktreePoolDir, trackingDiscard, {
      idlePerRepo: 4,
      idleTotal: 8,
      maxIdleBytes: 10 * 1024 * 1024,
      measureSlotBytes: async () => ({ kind: "unreadable" }),
    });
    await unreadablePool.sweep();
    expect(discarded).toEqual([]);
    expect(existsSync(sentinel)).toBe(true);
  });

  it("preserves protected HEAD, worktree-local proof ref, checkout, and git metadata when warm acquire move fails", async () => {
    const repo = await project();
    const { paths, workspace } = service();
    const first = await workspace.createTaskWorktree("ef011111", repo);
    const unreachableSha = await commitFile(first.cwd, "protected.txt", "only in parked slot\n");
    mkdirSync(join(first.cwd, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(first.cwd, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    await closeTask(workspace, first);

    const [slot] = workspace.pooledTrees();
    if (!slot) throw new Error("expected parked slot");
    // Drop the kept ref and attach a custom proof ref while leaving the slot pristine.
    await git(repo, ["update-ref", "-d", keptRefFor("ef011111")]);
    await git(slot, ["update-ref", "refs/worktree/proof-1", unreachableSha]);
    expect(await slotHasUnreachableHistory(slot)).toBe(true);

    // Block target with a regular file so `git worktree move` fails after `HANDOVER_REF` is written while `slot` still exists.
    const blockedTarget = join(paths.worktreesDir, "ef022222");
    mkdirSync(dirname(blockedTarget), { recursive: true });
    writeFileSync(blockedTarget, "blocking file\n");

    const discarded: string[] = [];
    const pool = new WorktreePool(paths.worktreePoolDir, async (dir) => {
      discarded.push(dir);
      await rm(dir, { recursive: true, force: true });
    });
    expect(await pool.acquire(repo, blockedTarget)).toBe(false);

    // Acquire skips protected slots without moving, touching refs, or calling retire.
    expect(existsSync(slot)).toBe(true);
    expect(existsSync(join(slot, "protected.txt"))).toBe(true);
    expect(existsSync(join(slot, "node_modules"))).toBe(true);
    expect(discarded).toEqual([]);
    expect(await git(slot, ["rev-parse", "HEAD"])).toBe(unreachableSha);
    expect(await git(repo, ["cat-file", "-t", unreachableSha])).toBe("commit");
    expect(await git(slot, ["rev-parse", "refs/worktree/proof-1"])).toBe(unreachableSha);
    expect(await git(repo, ["worktree", "list"])).toContain(realpathSync(slot));
  });

  it("refuses warm acquire before mutating or deleting a pre-existing handover ref holding a sole commit on a reachable-HEAD slot", async () => {
    const repo = await project();
    const { paths, workspace } = service();
    const mainSha = await git(repo, ["rev-parse", "main"]);

    // Create both worktrees first so `soleWs` gets its own checkout and does not acquire `slot`.
    const parkedWs = await workspace.createTaskWorktree("ej011111", repo);
    const soleWs = await workspace.createTaskWorktree("ej019999", repo);
    mkdirSync(join(parkedWs.cwd, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(parkedWs.cwd, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    await closeTask(workspace, parkedWs);
    const [slot] = workspace.pooledTrees();
    if (!slot) throw new Error("expected parked slot");
    expect(await git(slot, ["rev-parse", "HEAD"])).toBe(mainSha);

    // Create an unreachable commit held ONLY by a pre-existing HANDOVER_REF on the parked slot.
    const soleCommit = await commitFile(
      soleWs.cwd,
      "sole.txt",
      "only reachable via pre-existing handover ref\n",
    );
    await git(slot, ["update-ref", "refs/worktree/infinitary/handed-over", soleCommit]);
    await git(repo, ["worktree", "remove", "--force", soleWs.cwd]);
    await git(repo, ["branch", "-D", soleWs.branch]);
    expect(workspace.pooledTrees()).toEqual([slot]);
    expect(await git(repo, ["for-each-ref", "--contains", soleCommit])).toBe("");
    expect(await git(slot, ["rev-parse", "HEAD"])).toBe(mainSha);
    expect(await git(slot, ["rev-parse", "refs/worktree/infinitary/handed-over"])).toBe(soleCommit);
    expect(await slotHasUnreachableHistory(slot)).toBe(true);

    const discarded: string[] = [];
    const pool = new WorktreePool(paths.worktreePoolDir, async (dir) => {
      discarded.push(dir);
      await rm(dir, { recursive: true, force: true });
    });

    // 1. Failing target-parent creation (`mkdir` fails because parent path is a regular file):
    // must NOT delete the pre-existing handover ref, move, or retire the slot.
    const blockingParent = join(paths.worktreesDir, "parent-is-file");
    mkdirSync(dirname(blockingParent), { recursive: true });
    writeFileSync(blockingParent, "not a directory\n");
    expect(await pool.acquire(repo, join(blockingParent, "ej022222"))).toBe(false);

    expect(existsSync(slot)).toBe(true);
    expect(discarded).toEqual([]);
    expect(await git(slot, ["rev-parse", "HEAD"])).toBe(mainSha);
    expect(await git(slot, ["rev-parse", "refs/worktree/infinitary/handed-over"])).toBe(soleCommit);
    expect(await git(repo, ["cat-file", "-t", soleCommit])).toBe("commit");
    expect(await git(repo, ["worktree", "list"])).toContain(realpathSync(slot));

    // 2. Valid target path (no mkdir/move failure): must STILL skip before overwriting handover ref or moving slot.
    const validTarget = join(paths.worktreesDir, "ej033333");
    expect(await pool.acquire(repo, validTarget)).toBe(false);
    expect(existsSync(validTarget)).toBe(false);
    expect(existsSync(slot)).toBe(true);
    expect(await git(slot, ["rev-parse", "refs/worktree/infinitary/handed-over"])).toBe(soleCommit);
    expect(await git(repo, ["cat-file", "-t", soleCommit])).toBe("commit");
    expect(await git(repo, ["worktree", "list"])).toContain(realpathSync(slot));

    // 3. Control: a slot with unreachable HEAD and NO pre-existing handover ref whose move fails
    // pins a verified durable ref before moving so the commit survives even if move/retire cleans the slot.
    const ctrlRepo = await project();
    const ctrlEnv = service();
    const ctrlWs = await ctrlEnv.workspace.createTaskWorktree("ek011111", ctrlRepo);
    const ctrlHead = await commitFile(ctrlWs.cwd, "ctrl.txt", "unreachable head only\n");
    await closeTask(ctrlEnv.workspace, ctrlWs);
    const [ctrlSlot] = ctrlEnv.workspace.pooledTrees();
    if (!ctrlSlot) throw new Error("expected control slot");
    await git(ctrlRepo, ["update-ref", "-d", keptRefFor("ek011111")]);
    const blockedCtrlTarget = join(ctrlEnv.paths.worktreesDir, "ek022222");
    mkdirSync(dirname(blockedCtrlTarget), { recursive: true });
    writeFileSync(blockedCtrlTarget, "blocks worktree move\n");
    const ctrlPool = new WorktreePool(ctrlEnv.paths.worktreePoolDir, (dir) =>
      rm(dir, { recursive: true, force: true }),
    );
    expect(await ctrlPool.acquire(ctrlRepo, blockedCtrlTarget)).toBe(false);
    const ctrlDurableRef = `${POOL_PRESERVED_REF_PREFIX}${ctrlHead}`;
    expect(await git(ctrlRepo, ["rev-parse", "--verify", ctrlDurableRef])).toBe(ctrlHead);
    await git(ctrlRepo, ["gc", "--prune=now", "--quiet"]);
    expect(await git(ctrlRepo, ["cat-file", "-t", ctrlHead])).toBe("commit");
  });

  it("pins a verified durable ref before acquiring an unreachable-HEAD slot across successful and failed checkouts, and skips distinct reachable handover markers", async () => {
    // 1. Successful checkout: acquire pins durable ref before moving, so switching branch and dropping HANDOVER_REF keeps commit reachable.
    const okRepo = await project();
    const okEnv = service();
    const okFirst = await okEnv.workspace.createTaskWorktree("ep011111", okRepo);
    const okParked = await commitFile(okFirst.cwd, "ok-only.txt", "unreachable on checkout ok\n");
    await closeTask(okEnv.workspace, okFirst);
    await git(okRepo, ["update-ref", "-d", keptRefFor("ep011111")]);
    expect(await git(okRepo, ["for-each-ref", "--contains", okParked])).toBe("");

    const okNext = await okEnv.workspace.createTaskWorktree("ep022222", okRepo);
    expect(okNext.acquired?.source).toBe("pool");
    expect(await git(okNext.cwd, ["for-each-ref", "refs/worktree/"])).toBe("");
    const okDurableRef = `${POOL_PRESERVED_REF_PREFIX}${okParked}`;
    expect(await git(okRepo, ["rev-parse", "--verify", okDurableRef])).toBe(okParked);
    expect(await git(okRepo, ["for-each-ref", "--contains", okParked])).toContain(okDurableRef);
    await git(okRepo, ["gc", "--prune=now", "--quiet"]);
    expect(await git(okRepo, ["cat-file", "-t", okParked])).toBe("commit");

    // 2. Failed checkout: acquire moves the slot, checkout throws, discardDir + worktree prune runs, durable ref still keeps commit reachable.
    const failRepo = await project();
    const failEnv = service();
    const failFirst = await failEnv.workspace.createTaskWorktree("eq011111", failRepo);
    const failParked = await commitFile(
      failFirst.cwd,
      "fail-only.txt",
      "unreachable on failed checkout\n",
    );
    await closeTask(failEnv.workspace, failFirst);
    await git(failRepo, ["update-ref", "-d", keptRefFor("eq011111")]);
    expect(await git(failRepo, ["for-each-ref", "--contains", failParked])).toBe("");

    await expect(
      failEnv.workspace.createTaskWorktree("eq022222", failRepo, {
        sha: "0".repeat(40),
        ref: "missing",
        fetch: "none",
      }),
    ).rejects.toThrow();
    await failEnv.workspace.deletionsSettled();
    expect(existsSync(join(failEnv.paths.worktreesDir, "eq022222"))).toBe(false);
    expect(failEnv.workspace.pooledTrees()).toEqual([]);
    const failDurableRef = `${POOL_PRESERVED_REF_PREFIX}${failParked}`;
    expect(await git(failRepo, ["rev-parse", "--verify", failDurableRef])).toBe(failParked);
    expect(await git(failRepo, ["for-each-ref", "--contains", failParked])).toContain(
      failDurableRef,
    );
    await git(failRepo, ["gc", "--prune=now", "--quiet"]);
    expect(await git(failRepo, ["cat-file", "-t", failParked])).toBe("commit");

    // 3. Distinct pre-existing HANDOVER_REF whose commit IS otherwise reachable: neither acquire nor budget/age retirement deletes it.
    const markerRepo = await project();
    const markerEnv = service();
    const mainSha = await git(markerRepo, ["rev-parse", "main"]);
    const otherWs = await markerEnv.workspace.createTaskWorktree("er019999", markerRepo);
    const otherCommit = await commitFile(otherWs.cwd, "other.txt", "reachable on another branch\n");
    await git(markerRepo, ["branch", "keep-other", otherCommit]);
    const parkedWs = await markerEnv.workspace.createTaskWorktree("er011111", markerRepo);
    mkdirSync(join(parkedWs.cwd, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(parkedWs.cwd, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    await closeTask(markerEnv.workspace, parkedWs);
    await git(markerRepo, ["worktree", "remove", "--force", otherWs.cwd]);
    await git(markerRepo, ["branch", "-D", otherWs.branch]);

    const [markerSlot] = markerEnv.workspace.pooledTrees();
    if (!markerSlot) throw new Error("expected marker slot");
    expect(await git(markerSlot, ["rev-parse", "HEAD"])).toBe(mainSha);
    await git(markerSlot, ["update-ref", "refs/worktree/infinitary/handed-over", otherCommit]);
    expect(await git(markerRepo, ["for-each-ref", "--contains", otherCommit])).toContain(
      "refs/heads/keep-other",
    );

    const markerDiscarded: string[] = [];
    const markerTrack = async (dir: string) => {
      markerDiscarded.push(dir);
      await rm(dir, { recursive: true, force: true });
    };
    const acquirePool = new WorktreePool(markerEnv.paths.worktreePoolDir, markerTrack);
    expect(
      await acquirePool.acquire(markerRepo, join(markerEnv.paths.worktreesDir, "er022222")),
    ).toBe(false);
    expect(existsSync(markerSlot)).toBe(true);
    expect(markerDiscarded).toEqual([]);
    expect(await git(markerSlot, ["rev-parse", "refs/worktree/infinitary/handed-over"])).toBe(
      otherCommit,
    );

    const budgetPool = new WorktreePool(markerEnv.paths.worktreePoolDir, markerTrack, {
      idlePerRepo: 4,
      idleTotal: 8,
      maxIdleBytes: 1,
    });
    await budgetPool.sweep();
    const agePool = new WorktreePool(markerEnv.paths.worktreePoolDir, markerTrack, {
      idlePerRepo: 0,
      idleTotal: 0,
      maxIdleAgeMs: 0,
    });
    await agePool.sweep();
    expect(existsSync(markerSlot)).toBe(true);
    expect(markerDiscarded).toEqual([join(resolve(markerSlot), "node_modules")]);
    expect(await git(markerSlot, ["rev-parse", "refs/worktree/infinitary/handed-over"])).toBe(
      otherCommit,
    );
    expect(await git(markerRepo, ["worktree", "list"])).toContain(realpathSync(markerSlot));
  });

  it("enforces device-boundary and symlink refusals across real WorkspaceService task-close paths without falling back to trash or recursive deletion", async () => {
    // 1. Nested different-device mount inside a dirty task worktree: retireTaskWorktree AND removeTaskWorktree refuse cleanly.
    const repo = await project();
    let mountActive = false;
    let mountedDirAbs = "";
    const mountIo: DirectoryScanIo = {
      readdir: (p) => readdir(p),
      lstat: async (p, opts) => {
        const real = await lstat(p, opts);
        const abs = resolve(p);
        if (mountActive && (abs === mountedDirAbs || abs.startsWith(`${mountedDirAbs}/`))) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            dev: real.dev + 61n,
          });
        }
        return real;
      },
    };
    const { paths, workspace } = service({ pool: { scanIo: mountIo } });
    const ws = await workspace.createTaskWorktree("es011111", repo);
    writeFileSync(join(ws.cwd, "README.md"), "# close dirty tracked bytes\n");
    writeFileSync(join(ws.cwd, "notes.txt"), "close-untracked-notes\n");
    const nestedMount = join(ws.cwd, "out", "mounted-vol");
    mkdirSync(nestedMount, { recursive: true });
    writeFileSync(join(nestedMount, "sentinel.txt"), "close-mounted-sentinel\n");
    mountedDirAbs = resolve(nestedMount);
    mountActive = true;

    const retired = await workspace.retireTaskWorktree(ws);
    await workspace.poolSettled();
    await workspace.deletionsSettled();
    expect(retired).toEqual({ outcome: "kept", reason: "device-boundary" });
    expect(existsSync(ws.cwd)).toBe(true);
    expect(readFileSync(join(ws.cwd, "README.md"), "utf8")).toBe("# close dirty tracked bytes\n");
    expect(readFileSync(join(ws.cwd, "notes.txt"), "utf8")).toBe("close-untracked-notes\n");
    expect(readFileSync(join(nestedMount, "sentinel.txt"), "utf8")).toBe(
      "close-mounted-sentinel\n",
    );
    expect(await git(repo, ["show-ref", "--verify", `refs/heads/${ws.branch}`])).not.toBe("");
    expect(await git(repo, ["worktree", "list"])).toContain(realpathSync(ws.cwd));
    expect(existsSync(paths.worktreeTrashDir) ? readdirSync(paths.worktreeTrashDir) : []).toEqual(
      [],
    );
    expect(workspace.pooledTrees()).toEqual([]);

    // Direct removeTaskWorktree (discard/cleanup path) also refuses without trashing, rm, or deleting branch.
    await workspace.removeTaskWorktree(ws);
    await workspace.poolSettled();
    await workspace.deletionsSettled();
    expect(existsSync(ws.cwd)).toBe(true);
    expect(readFileSync(join(ws.cwd, "README.md"), "utf8")).toBe("# close dirty tracked bytes\n");
    expect(readFileSync(join(nestedMount, "sentinel.txt"), "utf8")).toBe(
      "close-mounted-sentinel\n",
    );
    expect(await git(repo, ["show-ref", "--verify", `refs/heads/${ws.branch}`])).not.toBe("");
    expect(await git(repo, ["worktree", "list"])).toContain(realpathSync(ws.cwd));
    expect(existsSync(paths.worktreeTrashDir) ? readdirSync(paths.worktreeTrashDir) : []).toEqual(
      [],
    );

    // 2. Typed parkResult refusal handoff: mount becomes visible only after removeTaskWorktree's initial scan,
    // so WorktreePool.parkResult returns "refused" and removeTaskWorktree MUST NOT fall back to trash or forced rm.
    const raceRepo = await project();
    let raceMountAbs = "";
    let raceLookups = 0;
    const raceIo: DirectoryScanIo = {
      readdir: (p) => readdir(p),
      lstat: async (p, opts) => {
        const real = await lstat(p, opts);
        const abs = resolve(p);
        if (raceMountAbs && (abs === raceMountAbs || abs.startsWith(`${raceMountAbs}/`))) {
          raceLookups += 1;
          // Pass first scan (entry of removeTaskWorktree), refuse second scan (inside WorktreePool.parkResult).
          if (raceLookups > 2) {
            return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
              dev: real.dev + 62n,
            });
          }
        }
        return real;
      },
    };
    const raceEnv = service({ pool: { scanIo: raceIo } });
    const raceWs = await raceEnv.workspace.createTaskWorktree("et011111", raceRepo);
    writeFileSync(join(raceWs.cwd, "README.md"), "# race dirty tracked bytes\n");
    const raceMount = join(raceWs.cwd, "out", "race-vol");
    mkdirSync(raceMount, { recursive: true });
    writeFileSync(join(raceMount, "sentinel.txt"), "race-mounted-sentinel\n");
    raceMountAbs = resolve(raceMount);

    await raceEnv.workspace.removeTaskWorktree(raceWs);
    await raceEnv.workspace.poolSettled();
    await raceEnv.workspace.deletionsSettled();
    expect(raceLookups).toBeGreaterThan(2);
    expect(existsSync(raceWs.cwd)).toBe(true);
    expect(readFileSync(join(raceWs.cwd, "README.md"), "utf8")).toBe(
      "# race dirty tracked bytes\n",
    );
    expect(readFileSync(join(raceMount, "sentinel.txt"), "utf8")).toBe("race-mounted-sentinel\n");
    expect(await git(raceRepo, ["show-ref", "--verify", `refs/heads/${raceWs.branch}`])).not.toBe(
      "",
    );
    expect(await git(raceRepo, ["worktree", "list"])).toContain(realpathSync(raceWs.cwd));
    expect(
      existsSync(raceEnv.paths.worktreeTrashDir) ? readdirSync(raceEnv.paths.worktreeTrashDir) : [],
    ).toEqual([]);

    // 3. No-pool fallback (`pool: false`): symlinked worktree path is still refused on close without touching outside target.
    if (process.platform !== "win32") {
      const linkRepo = await project();
      const linkEnv = service({ pool: false });
      const linkWs = await linkEnv.workspace.createTaskWorktree("eu011111", linkRepo);
      const outside = tmp("infinitary-close-symlink-outside-");
      writeFileSync(join(outside, "sentinel.txt"), "outside-symlink-sentinel\n");
      await git(linkRepo, ["worktree", "remove", "--force", linkWs.cwd]);
      symlinkSync(outside, linkWs.cwd);

      expect(await linkEnv.workspace.retireTaskWorktree(linkWs)).toEqual({
        outcome: "kept",
        reason: "unreadable",
      });
      await linkEnv.workspace.removeTaskWorktree(linkWs);
      await linkEnv.workspace.deletionsSettled();
      expect(readFileSync(join(outside, "sentinel.txt"), "utf8")).toBe(
        "outside-symlink-sentinel\n",
      );
      expect(
        existsSync(linkEnv.paths.worktreeTrashDir)
          ? readdirSync(linkEnv.paths.worktreeTrashDir)
          : [],
      ).toEqual([]);
    }
  });

  it("validates returning-* and park boundaries before any destructive reset/clean in boot recovery and normal park", async () => {
    // 1. Boot recovery: symlinked returning-* inside a valid <pool>/<repoKey> pointing to a dirty outside Git checkout.
    if (process.platform !== "win32") {
      const repoLink = await project();
      const linkEnv = service();
      const outsideWs = await linkEnv.workspace.createTaskWorktree("el011111", repoLink);
      writeFileSync(join(outsideWs.cwd, "README.md"), "# outside dirty tracked bytes\n");
      writeFileSync(join(outsideWs.cwd, "sentinel.txt"), "outside-untracked-sentinel\n");
      mkdirSync(join(outsideWs.cwd, "out"), { recursive: true });
      writeFileSync(join(outsideWs.cwd, "out", "keep.txt"), "outside-ignored-sentinel\n");
      const reflogBefore = await git(outsideWs.cwd, ["reflog", "-n", "1"]);
      expect(reflogBefore.length).toBeGreaterThan(0);

      // Seed a valid <pool>/<repoKey> directory, then symlink returning-* to the outside dirty checkout.
      const common = realpathSync(
        await git(repoLink, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      );
      const parkedSeed = await linkEnv.workspace.createTaskWorktree("el010000", repoLink);
      await closeTask(linkEnv.workspace, parkedSeed);
      const [seedSlot] = linkEnv.workspace.pooledTrees();
      if (!seedSlot) throw new Error("expected seed slot");
      const keyDir = dirname(seedSlot);
      symlinkSync(outsideWs.cwd, join(keyDir, "returning-linked01"));

      const discarded: string[] = [];
      const linkPool = new WorktreePool(linkEnv.paths.worktreePoolDir, async (dir) => {
        discarded.push(dir);
        await rm(dir, { recursive: true, force: true });
      });
      await linkPool.sweep();
      await linkPool.settled();

      expect(discarded).toEqual([]);
      expect(readFileSync(join(outsideWs.cwd, "README.md"), "utf8")).toBe(
        "# outside dirty tracked bytes\n",
      );
      expect(readFileSync(join(outsideWs.cwd, "sentinel.txt"), "utf8")).toBe(
        "outside-untracked-sentinel\n",
      );
      expect(readFileSync(join(outsideWs.cwd, "out", "keep.txt"), "utf8")).toBe(
        "outside-ignored-sentinel\n",
      );
      expect(await git(outsideWs.cwd, ["reflog", "-n", "1"])).toBe(reflogBefore);
      expect(await git(repoLink, ["worktree", "list"])).toContain(realpathSync(outsideWs.cwd));
      expect(common.length).toBeGreaterThan(0);
    }

    // 2. Boot recovery: different-device returning-* entry inside a valid <pool>/<repoKey>.
    const repoMount = await project();
    const mountEnv = service();
    const wsMountSeed = await mountEnv.workspace.createTaskWorktree("em010000", repoMount);
    const wsMount = await mountEnv.workspace.createTaskWorktree("em011111", repoMount);
    await closeTask(mountEnv.workspace, wsMountSeed);
    const [slotMount] = mountEnv.workspace.pooledTrees();
    if (!slotMount) throw new Error("expected parked slot for mount returning fixture");
    const mountedReturning = join(dirname(slotMount), "returning-mount001");
    // Move an un-expired dirty checkout into returning-* (as a quit between park's move and finishReturn leaves).
    await git(wsMount.cwd, ["checkout", "--quiet", "--detach"]);
    await git(repoMount, ["worktree", "move", wsMount.cwd, mountedReturning]);
    writeFileSync(join(mountedReturning, "README.md"), "# mounted dirty tracked bytes\n");
    writeFileSync(join(mountedReturning, "sentinel.txt"), "mounted-untracked-sentinel\n");
    const mountReflogBefore = await git(mountedReturning, ["reflog", "-n", "1"]);
    expect(mountReflogBefore.length).toBeGreaterThan(0);

    const mountedReturningAbs = resolve(mountedReturning);
    const mountReturningIo: DirectoryScanIo = {
      readdir: (p) => readdir(p),
      lstat: async (p, opts) => {
        const real = await lstat(p, opts);
        const abs = resolve(p);
        if (abs === mountedReturningAbs || abs.startsWith(`${mountedReturningAbs}/`)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            dev: real.dev + 77n,
          });
        }
        return real;
      },
    };
    const discardedMount: string[] = [];
    const mountPool = new WorktreePool(
      mountEnv.paths.worktreePoolDir,
      async (dir) => {
        discardedMount.push(dir);
        await rm(dir, { recursive: true, force: true });
      },
      { scanIo: mountReturningIo },
    );
    await mountPool.sweep();
    await mountPool.settled();

    expect(discardedMount).toEqual([]);
    expect(existsSync(mountedReturning)).toBe(true);
    expect(readFileSync(join(mountedReturning, "README.md"), "utf8")).toBe(
      "# mounted dirty tracked bytes\n",
    );
    expect(readFileSync(join(mountedReturning, "sentinel.txt"), "utf8")).toBe(
      "mounted-untracked-sentinel\n",
    );
    expect(await git(mountedReturning, ["reflog", "-n", "1"])).toBe(mountReflogBefore);
    expect(await git(repoMount, ["worktree", "list"])).toContain(realpathSync(mountedReturning));

    // 3. Normal park: refused across symlinked <pool>/<repoKey> AND across a nested device mount inside cwd.
    const repoPark = await project();
    const parkEnv = service();
    const wsPark = await parkEnv.workspace.createTaskWorktree("en011111", repoPark);
    writeFileSync(join(wsPark.cwd, "README.md"), "# park dirty tracked bytes\n");
    const nestedMount = join(wsPark.cwd, "out", "mounted-vol");
    mkdirSync(nestedMount, { recursive: true });
    writeFileSync(join(nestedMount, "sentinel.txt"), "park-nested-mount-sentinel\n");
    const parkBranchBefore = await git(wsPark.cwd, ["symbolic-ref", "--short", "HEAD"]);

    if (process.platform !== "win32") {
      // 3a. Symlinked <pool>/<repoKey> refuses park before detach or move.
      const seed = await parkEnv.workspace.createTaskWorktree("en010000", repoPark);
      await closeTask(parkEnv.workspace, seed);
      const [seedTree] = parkEnv.workspace.pooledTrees();
      if (!seedTree) throw new Error("expected seed tree for park symlink fixture");
      const parkKeyDir = dirname(seedTree);
      await git(repoPark, ["worktree", "remove", "--force", seedTree]);
      await rm(parkKeyDir, { recursive: true, force: true });
      const outsideTarget = tmp("infinitary-pool-park-outside-");
      writeFileSync(join(outsideTarget, "outside.txt"), "outside-keep\n");
      symlinkSync(outsideTarget, parkKeyDir);

      const linkedParkPool = new WorktreePool(parkEnv.paths.worktreePoolDir, (dir) =>
        rm(dir, { recursive: true, force: true }),
      );
      expect(await linkedParkPool.park(wsPark.cwd, repoPark)).toBe(false);
      await linkedParkPool.settled();
      expect(await git(wsPark.cwd, ["symbolic-ref", "--short", "HEAD"])).toBe(parkBranchBefore);
      expect(readFileSync(join(wsPark.cwd, "README.md"), "utf8")).toBe(
        "# park dirty tracked bytes\n",
      );
      expect(readFileSync(join(nestedMount, "sentinel.txt"), "utf8")).toBe(
        "park-nested-mount-sentinel\n",
      );
      expect(readFileSync(join(outsideTarget, "outside.txt"), "utf8")).toBe("outside-keep\n");
      expect(await git(repoPark, ["worktree", "list"])).toContain(realpathSync(wsPark.cwd));
      await rm(parkKeyDir, { recursive: true, force: true });
    }

    // 3b. Valid pool root, but cwd contains a nested mounted directory that git clean would wipe.
    const nestedMountAbs = resolve(nestedMount);
    const nestedMountIo: DirectoryScanIo = {
      readdir: (p) => readdir(p),
      lstat: async (p, opts) => {
        const real = await lstat(p, opts);
        const abs = resolve(p);
        if (abs === nestedMountAbs || abs.startsWith(`${nestedMountAbs}/`)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            dev: real.dev + 55n,
          });
        }
        return real;
      },
    };
    const nestedParkPool = new WorktreePool(
      parkEnv.paths.worktreePoolDir,
      (dir) => rm(dir, { recursive: true, force: true }),
      { scanIo: nestedMountIo },
    );
    expect(await nestedParkPool.park(wsPark.cwd, repoPark)).toBe(false);
    await nestedParkPool.settled();
    expect(await git(wsPark.cwd, ["symbolic-ref", "--short", "HEAD"])).toBe(parkBranchBefore);
    expect(readFileSync(join(wsPark.cwd, "README.md"), "utf8")).toBe(
      "# park dirty tracked bytes\n",
    );
    expect(readFileSync(join(nestedMount, "sentinel.txt"), "utf8")).toBe(
      "park-nested-mount-sentinel\n",
    );
    expect(await git(repoPark, ["worktree", "list"])).toContain(realpathSync(wsPark.cwd));
  });

  it("refuses retirement and stripping across a mounted or symlinked per-repo ancestor below the trusted pool root", async () => {
    // 1. Mounted per-repo directory: slot shares dev with `<pool>/<repoKey>`, differing only from `<pool>`.
    const repoMounted = await project();
    const mountedEnv = service({
      pool: { idlePerRepo: 4, idleTotal: 8, maxIdleBytes: 10 * 1024 * 1024 },
    });
    const ws1 = await mountedEnv.workspace.createTaskWorktree("eg011111", repoMounted);
    mkdirSync(join(ws1.cwd, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(ws1.cwd, "node_modules", "dep", "sentinel.txt"), "mounted-repo-sentinel\n");
    await closeTask(mountedEnv.workspace, ws1);
    const [mountedSlot] = mountedEnv.workspace.pooledTrees();
    if (!mountedSlot) throw new Error("expected parked slot for mount fixture");
    const mountedRepoDir = dirname(resolve(mountedSlot));
    const mountedSentinel = join(mountedSlot, "node_modules", "dep", "sentinel.txt");

    const mountedAncestorIo: DirectoryScanIo = {
      readdir: (p) => readdir(p),
      lstat: async (p, opts) => {
        const real = await lstat(p, opts);
        const abs = resolve(p);
        if (abs === mountedRepoDir || abs.startsWith(`${mountedRepoDir}/`)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            dev: real.dev + 99n,
          });
        }
        return real;
      },
    };
    const discardedMounted: string[] = [];
    const trackMounted = async (dir: string) => {
      discardedMounted.push(dir);
      await rm(dir, { recursive: true, force: true });
    };

    const mountedBudgetPool = new WorktreePool(mountedEnv.paths.worktreePoolDir, trackMounted, {
      idlePerRepo: 4,
      idleTotal: 8,
      maxIdleBytes: 1,
      scanIo: mountedAncestorIo,
    });
    await mountedBudgetPool.sweep();
    const mountedAgePool = new WorktreePool(mountedEnv.paths.worktreePoolDir, trackMounted, {
      idlePerRepo: 0,
      idleTotal: 0,
      maxIdleAgeMs: 0,
      scanIo: mountedAncestorIo,
    });
    await mountedAgePool.sweep();
    expect(
      await mountedAgePool.acquire(repoMounted, join(mountedEnv.paths.worktreesDir, "eg022222")),
    ).toBe(false);
    expect(
      await stripSlotDependencyTrees(
        mountedSlot,
        trackMounted,
        mountedAncestorIo,
        mountedEnv.paths.worktreePoolDir,
      ),
    ).toEqual([]);
    expect(discardedMounted).toEqual([]);
    expect(existsSync(mountedSentinel)).toBe(true);
    expect(await git(repoMounted, ["worktree", "list"])).toContain(realpathSync(mountedSlot));

    // 2. Symlinked per-repo directory on the same device pointing to an outside checkout.
    if (process.platform !== "win32") {
      const repoLinked = await project();
      const linkedEnv = service({
        pool: { idlePerRepo: 4, idleTotal: 8, maxIdleBytes: 10 * 1024 * 1024 },
      });
      const ws2 = await linkedEnv.workspace.createTaskWorktree("eh011111", repoLinked);
      mkdirSync(join(ws2.cwd, "node_modules", "dep"), { recursive: true });
      writeFileSync(
        join(ws2.cwd, "node_modules", "dep", "sentinel.txt"),
        "symlink-repo-sentinel\n",
      );
      await closeTask(linkedEnv.workspace, ws2);
      const [origSlot] = linkedEnv.workspace.pooledTrees();
      if (!origSlot) throw new Error("expected parked slot for symlink fixture");
      const repoKeyDir = dirname(origSlot);
      const slotName = basename(origSlot);
      const outsideParent = join(tmp("infinitary-pool-outside-"), "outside-repo-pool");
      mkdirSync(outsideParent, { recursive: true });
      const outsideSlot = join(outsideParent, slotName);
      // Move the real git worktree outside the pool, then symlink `<pool>/<repoKey>` to it.
      await git(repoLinked, ["worktree", "move", origSlot, outsideSlot]);
      renameSync(outsideParent, `${outsideParent}-moved`);
      const realOutsideDir = `${outsideParent}-moved`;
      const realOutsideSlot = join(realOutsideDir, slotName);
      await git(repoLinked, ["worktree", "repair", realOutsideSlot]);
      await rm(repoKeyDir, { recursive: true, force: true });
      symlinkSync(realOutsideDir, repoKeyDir);

      const linkedSlotPath = join(repoKeyDir, slotName);
      const outsideSentinel = join(realOutsideSlot, "node_modules", "dep", "sentinel.txt");
      expect(existsSync(outsideSentinel)).toBe(true);

      const discardedLinked: string[] = [];
      const trackLinked = async (dir: string) => {
        discardedLinked.push(dir);
        await rm(dir, { recursive: true, force: true });
      };
      const linkedBudgetPool = new WorktreePool(linkedEnv.paths.worktreePoolDir, trackLinked, {
        idlePerRepo: 4,
        idleTotal: 8,
        maxIdleBytes: 1,
      });
      await linkedBudgetPool.sweep();
      const linkedAgePool = new WorktreePool(linkedEnv.paths.worktreePoolDir, trackLinked, {
        idlePerRepo: 0,
        idleTotal: 0,
        maxIdleAgeMs: 0,
      });
      await linkedAgePool.sweep();
      expect(
        await linkedAgePool.acquire(repoLinked, join(linkedEnv.paths.worktreesDir, "eh022222")),
      ).toBe(false);
      expect(
        await stripSlotDependencyTrees(
          linkedSlotPath,
          trackLinked,
          undefined,
          linkedEnv.paths.worktreePoolDir,
        ),
      ).toEqual([]);
      expect(discardedLinked).toEqual([]);
      expect(existsSync(outsideSentinel)).toBe(true);
      expect(readFileSync(outsideSentinel, "utf8")).toBe("symlink-repo-sentinel\n");
      expect(await git(repoLinked, ["worktree", "list"])).toContain(realpathSync(realOutsideSlot));
    }
  });

  it("retires a tree idle past the age limit instead of handing it out", async () => {
    const repo = await project();
    const { workspace } = service({ pool: { maxIdleAgeMs: 1 } });
    await closeTask(workspace, await workspace.createTaskWorktree("ffff1111", repo));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const next = await workspace.createTaskWorktree("ffff2222", repo);
    expect(next.acquired?.source).toBe("new");
    expect(workspace.pooledTrees()).toHaveLength(0);
  });

  it("boot finishes a return a quit interrupted: the half-returned tree is reset and parked", async () => {
    const repo = await project();
    const { paths, workspace } = service();
    await closeTask(workspace, await workspace.createTaskWorktree("abab1111", repo));
    const [slot] = workspace.pooledTrees() as [string];
    // The state a quit leaves between the park's move and the reset: a
    // staging tree still holding the last task's files.
    const staging = join(dirname(slot), "returning-0badc0de");
    await git(repo, ["worktree", "move", slot, staging]);
    dirty(staging);

    const rebooted = new WorkspaceService(paths);
    rebooted.sweepPool();
    await rebooted.poolSettled();
    const [parked] = rebooted.pooledTrees();
    expect(parked).toBeDefined();
    expect(existsSync(staging)).toBe(false);
    expect(await git(parked as string, ["status", "--porcelain", "--ignored"])).toBe(
      "!! node_modules/",
    );
  });

  it("boot retires anything in the pool that is not a tree of its own", async () => {
    const { paths, workspace } = service();
    const junk = join(paths.worktreePoolDir, "0123456789abcdef", "not-a-slot");
    mkdirSync(junk, { recursive: true });
    workspace.sweepPool();
    await workspace.poolSettled();
    await workspace.deletionsSettled();
    expect(existsSync(junk)).toBe(false);
  });
});

// INF-15335 and INF-15370: the next start must recognize both the detached slot and its new, unmarked branch.
describe("a start interrupted before a working copy write", () => {
  const warm = gitStops({
    "pin slot": ([op, ref]) => op === "update-ref" && ref?.startsWith("refs/worktree/") === true,
    "move slot": ([op, sub]) => op === "worktree" && sub === "move",
    "switch branch": ([op]) => op === "checkout",
    "release slot ref": ([op, sub]) => op === "update-ref" && sub === "-d",
    "mark branch": "mark",
  });
  const cold = gitStops({
    "create worktree": ([op, sub]) => op === "worktree" && sub === "add",
    "mark cold branch": "mark",
  });
  it.each([...warm, ...cold])("recovers before $step", async (point) => {
    const repo = await project();
    const { paths, workspace } = service({ seeds: { platform: "linux" } });
    const pooled = warm.includes(point);
    if (pooled) {
      const first = await workspace.createTaskWorktree("acac1111", repo);
      dirty(first.cwd);
      await closeTask(workspace, first);
    }
    const id = "acac2222";
    const branch = "inf/plan-beds";
    const start = (owner: WorkspaceService) =>
      owner.createTaskWorktree(id, repo, undefined, undefined, branch);
    await point.stop(() => start(workspace));
    const target = join(paths.worktreesDir, id);
    if (point.step === "switch branch")
      expect(await git(target, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
    const next = await start(new WorkspaceService(paths));
    expect(next.cwd).toBe(target);
    expect(next.branch).toBe(branch);
    expect(await git(target, ["symbolic-ref", "--short", "HEAD"])).toBe(branch);
    expect(await git(repo, ["config", "--get", `branch.${branch}.infinitaryTask`])).toBe(id);
    expect(await git(target, ["rev-parse", "HEAD"])).toBe(await git(repo, ["rev-parse", "main"]));
    expect(await git(target, ["for-each-ref", "refs/worktree/"])).toBe("");
    if (pooled) {
      if (point.step === "switch branch") expect(next.acquired?.source).toBe("pool");
      expect(await git(target, ["status", "--porcelain", "--ignored"])).toBe("!! node_modules/");
      expect(existsSync(join(target, "node_modules", "dep", "index.js"))).toBe(true);
    }
  });

  it("is switched even when no ref but the pool's own holds the commit it was parked at", async () => {
    const repo = await project();
    const { paths, workspace } = service();
    const first = await workspace.createTaskWorktree("adad1111", repo);
    const parked = await commitFile(first.cwd, "work.txt", "the last task's commit\n");
    await closeTask(workspace, first);
    // The folder without the closed task's kept ref, as a move of the first
    // mate that carried only branches and tags leaves it (`savedWorkRefs.ts`).
    await git(repo, ["update-ref", "-d", keptRefFor("adad1111")]);
    expect(await git(repo, ["for-each-ref", "--contains", parked])).toBe("");
    const pool = new WorktreePool(paths.worktreePoolDir, (dir) =>
      rm(dir, { recursive: true, force: true }),
    );
    expect(await pool.acquire(repo, join(paths.worktreesDir, "adad2222"))).toBe(true);

    const next = await new WorkspaceService(paths).createTaskWorktree("adad2222", repo);
    expect(next.acquired?.source).toBe("pool");
    expect(await git(next.cwd, ["symbolic-ref", "--short", "HEAD"])).toBe("fm/task-adad2222");
    expect(existsSync(join(next.cwd, "work.txt"))).toBe(false);
  });
});

describe("a slot is handed out only when it is pristine", () => {
  const commonOf = async (dir: string) =>
    realpathSync(await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));

  it("is the detached root of its own checkout of the repository, holding only dependency trees", async () => {
    const repo = await project();
    const common = await commonOf(repo);
    await git(repo, ["checkout", "--quiet", "--detach"]);
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    expect(await isPristineSlot(repo, common)).toBe(true);

    // A task branch riding along is not pristine.
    await git(repo, ["checkout", "--quiet", "main"]);
    expect(await isPristineSlot(repo, common)).toBe(false);
    await git(repo, ["checkout", "--quiet", "--detach"]);

    // Nor is any other leftover, ignored or not.
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    expect(await isPristineSlot(repo, common)).toBe(false);
  });

  it("refuses a directory inside a checkout, and a checkout of another repository", async () => {
    const repo = await project();
    await git(repo, ["checkout", "--quiet", "--detach"]);
    const inside = join(repo, "sub");
    mkdirSync(inside);
    expect(await isPristineSlot(inside, await commonOf(repo))).toBe(false);

    const other = await project();
    await git(other, ["checkout", "--quiet", "--detach"]);
    expect(await isPristineSlot(other, await commonOf(repo))).toBe(false);
    expect(await isPristineSlot(other, await commonOf(other))).toBe(true);
  });
});

describe("dispatch base: fetch the default branch at dispatch (captain's board answer)", () => {
  /** The three repositories under one root, so a copy of the root is a copy of all three. */
  const originTemplate = once(async () => {
    const root = tmp("infinitary-pool-origin-template-");
    const seed = join(root, "seed");
    cpSync(await projectTemplate(), seed, { recursive: true });
    const origin = join(root, "origin.git");
    mkdirSync(origin);
    await git(origin, ["init", "--quiet", "--bare", "--initial-branch=main"]);
    await git(seed, ["remote", "add", "origin", origin]);
    await git(seed, ["push", "--quiet", "origin", "main"]);
    const clone = join(root, "clone");
    await git(root, ["clone", "--quiet", origin, clone]);
    await git(clone, ["config", "user.name", "Pool Test"]);
    await git(clone, ["config", "user.email", "pool@test"]);
    return root;
  });

  /** A bare origin with main, a registered clone of it, and a second clone that pushes. */
  async function withOrigin() {
    const template = await originTemplate();
    const root = tmp("infinitary-pool-origin-");
    cpSync(template, root, { recursive: true });
    const seed = join(root, "seed");
    const origin = join(root, "origin.git");
    const clone = join(root, "clone");
    // The copies' remotes still name the template's origin; point them home.
    for (const repo of [seed, clone]) {
      const config = join(repo, ".git", "config");
      writeFileSync(config, readFileSync(config, "utf8").replaceAll(template, root));
    }
    return { seed, origin, clone };
  }

  it("starts a task from origin's newest main, fetched at dispatch, on a warm tree", async () => {
    const { seed, clone } = await withOrigin();
    const { workspace } = service();
    await closeTask(workspace, await workspace.createTaskWorktree("baba1111", clone));
    // Someone else lands work on origin after this machine last fetched.
    const landed = await commitFile(seed, "landed.txt", "from elsewhere\n");
    await git(seed, ["push", "--quiet", "origin", "main"]);

    const next = await workspace.createTaskWorktree("baba2222", clone);
    expect(next.acquired?.source).toBe("pool");
    expect(next.acquired?.base).toEqual({ sha: landed, ref: "origin/main", fetch: "fetched" });
    expect(await git(next.cwd, ["rev-parse", "HEAD"])).toBe(landed);
    expect(existsSync(join(next.cwd, "landed.txt"))).toBe(true);
    expect(await git(next.cwd, ["status", "--porcelain"])).toBe("");
  });

  it("starts from the local main when it is strictly ahead of origin's", async () => {
    const { clone } = await withOrigin();
    const ahead = await commitFile(clone, "local.txt", "not pushed yet\n");
    const { workspace } = service();
    const ws = await workspace.createTaskWorktree("cdcd1111", clone);
    expect(ws.acquired?.base).toMatchObject({ sha: ahead, ref: "main", fetch: "fetched" });
  });

  it("still dispatches when the fetch fails, from what this machine last saw, and says so", async () => {
    const { clone } = await withOrigin();
    const lastSeen = await git(clone, ["rev-parse", "origin/main"]);
    await git(clone, [
      "remote",
      "set-url",
      "origin",
      join(tmp("infinitary-pool-gone-"), "missing.git"),
    ]);
    const { workspace } = service();
    const ws = await workspace.createTaskWorktree("dede1111", clone);
    expect(ws.acquired?.base).toMatchObject({ sha: lastSeen, ref: "origin/main", fetch: "failed" });
    expect(ws.acquired?.base.fetchError).toBeTruthy();
    expect(await git(ws.cwd, ["rev-parse", "HEAD"])).toBe(lastSeen);
  });

  // INF-7250's finding 4: with no origin a task starts from the default
  // branch, whichever branch the folder is on.
  it("uses the local default branch when it has no origin, whatever is checked out", async () => {
    const repo = await project();
    const main = await git(repo, ["rev-parse", "main"]);
    await git(repo, ["checkout", "--quiet", "-b", "chapter-1"]);
    await commitFile(repo, "chapter.txt", "chapter one\n");
    const { workspace } = service();
    const ws = await workspace.createTaskWorktree("efef1111", repo);
    expect(ws.acquired?.base).toEqual({ sha: main, ref: "main", fetch: "none" });
    expect(await git(ws.cwd, ["rev-parse", "HEAD"])).toBe(main);
  });

  it("uses the repository's own commit when it has no origin and no default branch", async () => {
    const repo = await project();
    await git(repo, ["checkout", "--quiet", "--detach"]);
    await git(repo, ["branch", "--quiet", "-D", "main"]);
    const { workspace } = service();
    const ws = await workspace.createTaskWorktree("efef2222", repo);
    expect(ws.acquired?.base).toEqual({
      sha: await git(repo, ["rev-parse", "HEAD"]),
      ref: "HEAD",
      fetch: "none",
    });
  });
});

/**
 * Cold dispatch (new tree + install) against warm acquire (pooled tree +
 * incremental install), with the real pnpm and a project whose dependency
 * resolves locally, so no network is involved. The numbers are printed,
 * never asserted: CI hosts vary too much for a timing gate. Point
 * INFINITARY_POOL_MEASURE_REPO at a real checkout (this repository, say) to
 * measure what a real project saves; the scout's numbers for firstmate-3000
 * were 4.7 s cold vs 0.7 s warm.
 */
// Real pnpm installs: 4.992 s at its fastest of three eight-worker Mac runs.
describe("cold dispatch vs warm acquire, with the real pnpm", { timeout: 25_000 }, () => {
  function hasPnpm(): boolean {
    try {
      execFileSync("pnpm", ["--version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  async function localDependencyProject(): Promise<string> {
    const repo = await project();
    const dep = join(repo, "vendor", "greeting");
    mkdirSync(dep, { recursive: true });
    writeFileSync(
      join(dep, "package.json"),
      JSON.stringify({ name: "greeting", version: "1.0.0", main: "index.js" }),
    );
    writeFileSync(join(dep, "index.js"), "module.exports = () => 'ahoy';\n");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({
        name: "pool-fixture",
        private: true,
        // The pnpm this checkout pins, so Corepack never downloads another.
        packageManager: ROOT_PACKAGE_MANAGER,
        dependencies: { greeting: "file:./vendor/greeting" },
      }),
    );
    execFileSync("pnpm", ["install", "--lockfile-only", "--silent"], {
      cwd: repo,
      env: { ...process.env, CI: "true" },
    });
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "--quiet", "-m", "add a dependency"]);
    return repo;
  }

  async function dispatch(workspace: WorkspaceService, taskId: string, repo: string) {
    const started = performance.now();
    const ws = await workspace.createTaskWorktree(taskId, repo);
    const install = await workspace.installDependencies(ws.cwd);
    return { ws, install, ms: performance.now() - started };
  }

  it.skipIf(!hasPnpm())(
    "a warm acquire leaves dependencies usable on a clean tree at the fresh default-branch head",
    async () => {
      const measured = process.env.INFINITARY_POOL_MEASURE_REPO;
      const repo = measured ?? (await localDependencyProject());
      const { workspace } = service();
      const rounds = measured ? Number(process.env.INFINITARY_POOL_MEASURE_ROUNDS ?? 3) : 1;
      const cold: number[] = [];
      const warm: number[] = [];
      // Unique per run: a measured repository outlives the test.
      const run = Date.now().toString(36);
      let seq = 0;
      const id = () => `meas-${run}-${seq++}`;

      for (let round = 0; round < rounds; round++) {
        const coldService = new WorkspaceService(appPathsFor(tmp("infinitary-cold-")), {
          pool: false,
        });
        const fresh = await dispatch(coldService, id(), repo);
        expect(fresh.ws.acquired?.source).toBe("new");
        expect(fresh.install.outcome).not.toBe("failed");
        cold.push(fresh.ms);
        await coldService.removeTaskWorktree(fresh.ws);
        await coldService.deletionsSettled();
      }

      const first = await dispatch(workspace, id(), repo);
      expect(first.install.outcome).not.toBe("failed");
      await closeTask(workspace, first.ws);
      for (let round = 0; round < rounds; round++) {
        const next = await dispatch(workspace, id(), repo);
        expect(next.ws.acquired?.source).toBe("pool");
        expect(next.install.outcome).not.toBe("failed");
        warm.push(next.ms);
        // The tree is the default branch's head, clean but for dependencies.
        expect(await git(next.ws.cwd, ["rev-parse", "HEAD"])).toBe(next.ws.acquired?.base.sha);
        const status = await git(next.ws.cwd, ["status", "--porcelain"]);
        expect(status).toBe("");
        if (!measured) {
          const greeting = execFileSync(
            "node",
            ["-e", "process.stdout.write(require('greeting')())"],
            {
              cwd: next.ws.cwd,
              encoding: "utf8",
            },
          );
          expect(greeting).toBe("ahoy");
        }
        await closeTask(workspace, next.ws);
      }
      const median = (values: number[]) =>
        [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
      const out = process.env.INFINITARY_POOL_MEASURE_OUT;
      if (out)
        writeFileSync(out, `${JSON.stringify({ repo: measured ?? "fixture", cold, warm })}\n`);
      console.info(
        `[worktree-pool] ${measured ?? "fixture"}: cold dispatch median ${median(cold).toFixed(0)} ms (${cold.map((v) => v.toFixed(0)).join(", ")}), warm acquire median ${median(warm).toFixed(0)} ms (${warm.map((v) => v.toFixed(0)).join(", ")})`,
      );
    },
    600_000,
  );
});
