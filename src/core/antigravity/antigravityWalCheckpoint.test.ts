import { existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { appPathsFor, crewmateSessionsDir } from "../paths";
import { sqliteThread } from "../storage/sqliteThread";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { TaskTempFiles } from "../tasks/taskTemp";
import {
  antigravityCrewHome,
  checkpointAntigravityWals,
  checkpointCrewWals,
  scheduleIdleCrewHomeCheckpoint,
  WAL_CHECKPOINT_RETRY_MAX,
} from "./antigravityHomes";

/**
 * Antigravity WAL checkpointing on exit and task close.
 *
 * Formal verification rule (bounded check):
 * For every combination of root `conversation_summaries.db` WAL, nested
 * `conversations/*.db` WALs, non-SQLite `-wal` decoys, and symlinked
 * `antigravity-cli` / `conversations` / `.db` targets, `checkpointAntigravityWals`
 * folds and truncates every real SQLite WAL file without losing committed rows,
 * leaves non-SQLite files untouched, and never follows a symbolic link.
 */

function makeWalDb(path: string, rows: readonly [number, string][]): void {
  const db = new Database(path);
  // Disable auto-checkpoint so committed rows stay in the -wal file, mirroring
  // an `agy` process that exited with an uncheckpointed WAL.
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
  const insert = db.prepare("INSERT INTO items (id, val) VALUES (?, ?)");
  for (const [id, val] of rows) insert.run(id, val);
  // Keep a second reader handle briefly so SQLite does not auto-checkpoint on close,
  // then close both in reverse or leave a real WAL behind via a raw write.
  const reader = new Database(path, { readonly: true });
  reader.prepare("SELECT COUNT(*) FROM items").get();
  // Closing the writer while the reader holds a read transaction leaves -wal uncheckpointed;
  // then closing the reader with no checkpoint leaves real committed frames in -wal.
  reader.exec("BEGIN");
  reader.prepare("SELECT COUNT(*) FROM items").get();
  db.close();
  // Roll back and close reader: SQLite does not checkpoint on a readonly connection close.
  reader.exec("ROLLBACK");
  reader.close();
}

function readRows(path: string): { id: number; val: string }[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare("SELECT id, val FROM items ORDER BY id").all() as {
      id: number;
      val: string;
    }[];
  } finally {
    db.close();
  }
}

function walBytes(path: string): number {
  const wal = `${path}-wal`;
  return existsSync(wal) ? statSync(wal).size : 0;
}

describe("checkpointAntigravityWals bounded check", () => {
  const ROOT_MODES = ["none", "real-wal", "symlink-db"] as const;
  const CONV_MODES = ["none", "one-wal", "two-wals", "symlink-dir"] as const;
  const CLI_MODES = ["real", "symlink"] as const;

  it("folds every real WAL while preserving committed rows and never following symlinks across all 24 layouts", async () => {
    let checked = 0;
    for (const cliMode of CLI_MODES) {
      for (const rootMode of ROOT_MODES) {
        for (const convMode of CONV_MODES) {
          const base = scratchDir("infinitary-agy-wal-bounded-");
          const crewHome = join(base, "crew-home");
          const outside = join(base, "outside");
          mkdirSync(crewHome, { recursive: true });
          mkdirSync(outside, { recursive: true });

          const cliDir = join(crewHome, "antigravity-cli");
          const realCliDir = cliMode === "symlink" ? join(outside, "shared-cli") : cliDir;
          mkdirSync(realCliDir, { recursive: true });
          if (cliMode === "symlink") symlinkSync(realCliDir, cliDir);

          // Non-SQLite decoy should always be ignored.
          writeFileSync(join(realCliDir, "notes.txt"), "hello");
          writeFileSync(join(realCliDir, "notes.txt-wal"), "not a db");

          const realDbs: { path: string; rows: [number, string][] }[] = [];
          const protectedDbs: string[] = [];

          if (rootMode === "real-wal") {
            const dbPath = join(realCliDir, "conversation_summaries.db");
            const rows: [number, string][] = [
              [1, "summary-a"],
              [2, "summary-b".repeat(500)],
            ];
            makeWalDb(dbPath, rows);
            expect(walBytes(dbPath)).toBeGreaterThan(0);
            if (cliMode === "real") realDbs.push({ path: dbPath, rows });
            else protectedDbs.push(dbPath);
          } else if (rootMode === "symlink-db") {
            const target = join(outside, "linked.db");
            makeWalDb(target, [[1, "outside"]]);
            expect(walBytes(target)).toBeGreaterThan(0);
            symlinkSync(target, join(realCliDir, "conversation_summaries.db"));
            symlinkSync(`${target}-wal`, join(realCliDir, "conversation_summaries.db-wal"));
            protectedDbs.push(target);
          }

          if (convMode === "one-wal" || convMode === "two-wals") {
            const convDir = join(realCliDir, "conversations");
            mkdirSync(convDir, { recursive: true });
            const names = convMode === "one-wal" ? ["c1.db"] : ["c1.db", "c2.db"];
            for (const [index, name] of names.entries()) {
              const dbPath = join(convDir, name);
              const rows: [number, string][] = [[index + 1, `turn-${index}`.repeat(400)]];
              makeWalDb(dbPath, rows);
              expect(walBytes(dbPath)).toBeGreaterThan(0);
              if (cliMode === "real") realDbs.push({ path: dbPath, rows });
              else protectedDbs.push(dbPath);
            }
          } else if (convMode === "symlink-dir") {
            const extConv = join(outside, "ext-conversations");
            mkdirSync(extConv, { recursive: true });
            const target = join(extConv, "ext.db");
            makeWalDb(target, [[1, "external"]]);
            expect(walBytes(target)).toBeGreaterThan(0);
            symlinkSync(extConv, join(realCliDir, "conversations"));
            protectedDbs.push(target);
          }

          const result = await checkpointAntigravityWals(crewHome);
          expect(result.checkpointed.sort()).toEqual(realDbs.map((db) => db.path).sort());
          expect(result.busy).toEqual([]);

          for (const db of realDbs) {
            expect(walBytes(db.path)).toBe(0);
            expect(readRows(db.path)).toEqual(db.rows.map(([id, val]) => ({ id, val })));
          }
          for (const target of protectedDbs) {
            // Symlinked outside WALs were never touched.
            expect(walBytes(target)).toBeGreaterThan(0);
          }
          expect(existsSync(join(realCliDir, "notes.txt-wal"))).toBe(true);

          // Second call is idempotent and does nothing once WALs are gone.
          expect(await checkpointAntigravityWals(crewHome)).toEqual({
            checkpointed: [],
            busy: [],
          });
          checked += 1;
        }
      }
    }
    expect(checked).toBe(24);
  });

  it("folds Antigravity WALs via sqliteThread().truncateLog and removes closed-task stores without following symlinks", async () => {
    const paths = appPathsFor(scratchDir("infinitary-agy-wal-close-"));
    const tasks = new TaskService({ db: freshDatabase(), now: () => 1_000, strict: true });
    seedTask(tasks, { id: "closed-agy", title: "closed-agy", status: "cancelled" });
    const recordDir = crewmateSessionsDir(paths, "closed-agy");
    const home = await antigravityCrewHome(recordDir);
    const convDir = join(home, "antigravity-cli", "conversations");
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, "session-1.db");
    makeWalDb(dbPath, [
      [1, "first"],
      [2, "second".repeat(600)],
    ]);
    expect(walBytes(dbPath)).toBeGreaterThan(0);

    // Direct crew checkpoint folds open/idle task WALs without removing the store.
    const crewResult = await checkpointCrewWals(recordDir, { trustedRoot: paths.crewmatesDir });
    expect(crewResult).toEqual({ checkpointed: [dbPath], busy: [] });
    expect(walBytes(dbPath)).toBe(0);
    expect(readRows(dbPath)).toEqual([
      { id: 1, val: "first" },
      { id: 2, val: "second".repeat(600) },
    ]);

    // TaskTempFiles removes the whole antigravity program store on task close.
    const temp = new TaskTempFiles({
      paths,
      tasks,
      deleteInBackground: () => {},
      now: () => 2_000,
    });
    await temp.sweep();
    expect(existsSync(home)).toBe(false);

    // Direct sqliteThread().truncateLog sanity check on a fresh DB.
    const directDb = join(scratchDir("infinitary-sqlite-truncate-"), "direct.db");
    makeWalDb(directDb, [[7, "direct"]]);
    expect(walBytes(directDb)).toBeGreaterThan(0);
    const folded = await sqliteThread().truncateLog(directDb);
    expect(folded.busy).toBe(false);
    expect(folded.frames).toBe(0);
    expect(folded.folded).toBe(0);
    expect(walBytes(directDb)).toBe(0);
    expect(readRows(directDb)).toEqual([{ id: 7, val: "direct" }]);
    expect(await checkpointCrewWals(recordDir)).toEqual({ checkpointed: [], busy: [] });
  });

  it("refuses symlinked task, sessions, and antigravity ancestors under the trusted crewmates root", async () => {
    const cases = ["linked-task", "linked-sessions", "linked-antigravity"] as const;
    for (const kind of cases) {
      const root = scratchDir(`infinitary-agy-wal-ancestor-${kind}-`);
      const paths = appPathsFor(join(root, "app"));
      mkdirSync(paths.crewmatesDir, { recursive: true });
      const outside = join(root, "outside");
      const outsideConv = join(
        outside,
        ...(kind === "linked-task"
          ? ["sessions", "antigravity", "antigravity-cli", "conversations"]
          : kind === "linked-sessions"
            ? ["antigravity", "antigravity-cli", "conversations"]
            : ["antigravity-cli", "conversations"]),
      );
      mkdirSync(outsideConv, { recursive: true });
      const outsideDb = join(outsideConv, "secret.db");
      makeWalDb(outsideDb, [[1, "untouched".repeat(300)]]);
      const beforeWal = walBytes(outsideDb);
      expect(beforeWal).toBeGreaterThan(0);

      const taskId = `task-${kind}`;
      if (kind === "linked-task") {
        symlinkSync(outside, join(paths.crewmatesDir, taskId));
      } else if (kind === "linked-sessions") {
        mkdirSync(join(paths.crewmatesDir, taskId), { recursive: true });
        symlinkSync(outside, join(paths.crewmatesDir, taskId, "sessions"));
      } else {
        mkdirSync(join(paths.crewmatesDir, taskId, "sessions"), { recursive: true });
        symlinkSync(outside, join(paths.crewmatesDir, taskId, "sessions", "antigravity"));
      }

      const sessionsDir = crewmateSessionsDir(paths, taskId);
      // Explicit trustedRoot, derived crewRecordTrustedRoot, and the shared idle-home gate
      // all refuse the symlinked ancestor chain without touching outsideDb.
      expect(await checkpointCrewWals(sessionsDir, { trustedRoot: paths.crewmatesDir })).toEqual({
        checkpointed: [],
        busy: [],
      });
      expect(await checkpointCrewWals(sessionsDir)).toEqual({ checkpointed: [], busy: [] });
      await scheduleIdleCrewHomeCheckpoint(join(sessionsDir, "antigravity"), {
        trustedRoot: paths.crewmatesDir,
        retryBaseMs: 10,
      });
      expect(walBytes(outsideDb)).toBe(beforeWal);
    }
  });

  it("keeps SQLite TRUNCATE busy rows distinct from success and retries with a bound after the reader clears", async () => {
    const base = scratchDir("infinitary-agy-wal-busy-");
    const crewHome = join(base, "antigravity");
    const convDir = join(crewHome, "antigravity-cli", "conversations");
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, "locked.db");
    makeWalDb(dbPath, [
      [1, "held-a"],
      [2, "held-b".repeat(400)],
    ]);
    expect(walBytes(dbPath)).toBeGreaterThan(0);

    // Hold a real SQLite read transaction so PRAGMA wal_checkpoint(TRUNCATE) reports busy = 1.
    const reader = new Database(dbPath, { readonly: true });
    try {
      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) FROM items").get();

      const raw = await sqliteThread().truncateLog(dbPath);
      expect(raw.busy).toBe(true);
      expect(walBytes(dbPath)).toBeGreaterThan(0);

      const direct = await checkpointAntigravityWals(crewHome);
      expect(direct).toEqual({ checkpointed: [], busy: [dbPath] });

      // Schedule through the shared idle-home gate: initial attempt sees busy, then retry folds once reader clears.
      await scheduleIdleCrewHomeCheckpoint(crewHome, { retryBaseMs: 40 });
      expect(walBytes(dbPath)).toBeGreaterThan(0);
      reader.exec("ROLLBACK");
    } finally {
      reader.close();
    }

    await vi.waitFor(() => expect(walBytes(dbPath)).toBe(0), { timeout: 2_000, interval: 20 });
    expect(readRows(dbPath)).toEqual([
      { id: 1, val: "held-a" },
      { id: 2, val: "held-b".repeat(400) },
    ]);

    // Bounded retries: a permanently busy checkpoint stops after 1 + WAL_CHECKPOINT_RETRY_MAX attempts.
    const boundBase = scratchDir("infinitary-agy-wal-busy-bound-");
    const boundHome = join(boundBase, "antigravity");
    const boundConv = join(boundHome, "antigravity-cli", "conversations");
    mkdirSync(boundConv, { recursive: true });
    const boundDb = join(boundConv, "stuck.db");
    makeWalDb(boundDb, [[1, "stuck"]]);
    let calls = 0;
    await scheduleIdleCrewHomeCheckpoint(boundHome, {
      retryBaseMs: 10,
      truncate: async () => {
        calls += 1;
        return { busy: true, frames: 2, folded: 0 };
      },
    });
    await vi.waitFor(() => expect(calls).toBe(1 + WAL_CHECKPOINT_RETRY_MAX), {
      timeout: 2_000,
      interval: 15,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(calls).toBe(1 + WAL_CHECKPOINT_RETRY_MAX);
  });
});
