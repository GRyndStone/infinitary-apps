import { existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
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

          const checkpointed = await checkpointAntigravityWals(crewHome);
          expect(checkpointed.sort()).toEqual(realDbs.map((db) => db.path).sort());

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
          expect(await checkpointAntigravityWals(crewHome)).toEqual([]);
          checked += 1;
        }
      }
    }
    expect(checked).toBe(24);
  });

  it("folds Antigravity WALs via sqliteThread().truncateLog and TaskTempFiles on task close", async () => {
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

    const temp = new TaskTempFiles({
      paths,
      tasks,
      deleteInBackground: () => {},
      now: () => 2_000,
    });
    await temp.sweep();

    expect(walBytes(dbPath)).toBe(0);
    expect(readRows(dbPath)).toEqual([
      { id: 1, val: "first" },
      { id: 2, val: "second".repeat(600) },
    ]);

    // Direct sqliteThread().truncateLog + checkpointCrewWals sanity check on a fresh DB.
    const directDb = join(scratchDir("infinitary-sqlite-truncate-"), "direct.db");
    makeWalDb(directDb, [[7, "direct"]]);
    expect(walBytes(directDb)).toBeGreaterThan(0);
    const folded = await sqliteThread().truncateLog(directDb);
    expect(folded.frames).toBe(0);
    expect(folded.folded).toBe(0);
    expect(walBytes(directDb)).toBe(0);
    expect(readRows(directDb)).toEqual([{ id: 7, val: "direct" }]);
    expect(await checkpointCrewWals(recordDir)).toEqual([]);
  });
});
