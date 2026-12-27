import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  STANDBY_APPLY_ORDER,
  STANDBY_FULL_ORDER,
  STANDBY_PIECE_ORDER,
  type StandbyChange,
  type StandbyOrderChannel,
  type StandbyView,
} from "@shared/standby";
import { PLACED_COPY_CHUNK_BYTES } from "@shared/work";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { DeviceOutOfReachError } from "../connection/connection";
import {
  backupDatabaseTo,
  DatabaseDebounce,
  OTHER_DB_DEBOUNCE_MS,
  OTHER_DB_MAX_WAIT_MS,
  SharedDatabaseBackups,
} from "./databaseChanges";
import { STANDBY_COPY, StandbyKeeper } from "./keeper";
import { StandbyStream, type StandbyStreamHost } from "./stream";

/**
 * Non-pages SQLite databases in the standby stream (such as Antigravity's
 * conversation stores): debounced watch touches, SHA-256 content dedupe,
 * streaming backups over PIECE / 2, and shared backups across followers.
 *
 * Formal verification rules:
 * 1. (Bounded check) DatabaseDebounce never flushes a touched path before
 *    min(lastTouch + debounceMs, firstTouch + maxWaitMs), flushes it as soon
 *    as that deadline arrives, and drains every pending path on drainAll().
 * 2. (Bounded check) On StandbyStream, touching a non-pages SQLite database
 *    or its WAL without changing its committed snapshot sends zero file or
 *    blob changes to synced followers, while any committed write or deletion
 *    reaches every follower with exact SQLite state (and unacknowledged
 *    applies are never deduped against).
 */

type Home = {
  userData: string;
  db: Database.Database;
  knowledge: Database.Database;
  agyDbPath: string;
  agyDb: Database.Database;
};

type Computer = {
  id: string;
  workDir: string;
  keeper: StandbyKeeper;
  reach: boolean;
  loseApplyAnswer?: boolean;
  orders: { channel: string; args: unknown }[];
};

const closers: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) close();
});

function createHome(): Home {
  const userData = scratchDir("infinitary-standby-db-home-");
  const db = new Database(join(userData, "firstmate.db"));
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, text TEXT)");
  mkdirSync(join(userData, "knowledge"), { recursive: true });
  const knowledge = new Database(join(userData, "knowledge", "knowledge.db"));
  knowledge.pragma("journal_mode = WAL");
  knowledge.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)");
  mkdirSync(join(userData, "devices"), { recursive: true });
  writeFileSync(join(userData, "devices", "devices.json"), "[]\n");
  const convDir = join(
    userData,
    "crewmates",
    "t1",
    "sessions",
    "antigravity",
    "antigravity-cli",
    "conversations",
  );
  mkdirSync(convDir, { recursive: true });
  const agyDbPath = join(convDir, "c1.db");
  const agyDb = new Database(agyDbPath);
  agyDb.pragma("journal_mode = WAL");
  agyDb.exec("CREATE TABLE turns (id INTEGER PRIMARY KEY, body TEXT)");
  agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(1, "initial");
  closers.push(() => {
    try {
      agyDb.close();
    } catch {}
    try {
      knowledge.close();
    } catch {}
    try {
      db.close();
    } catch {}
  });
  return { userData, db, knowledge, agyDbPath, agyDb };
}

function createComputer(id: string): Computer {
  const workDir = scratchDir(`infinitary-standby-db-${id}-`);
  return {
    id,
    workDir,
    reach: true,
    orders: [],
    keeper: new StandbyKeeper({ workDir, log: () => {} }),
  };
}

function createStream(
  home: Home,
  computers: Computer[],
  overrides: Partial<
    Pick<StandbyStreamHost, "dbDebounceMs" | "dbMaxWaitMs" | "watchApart" | "backupDatabase">
  > = {},
) {
  const listeners = new Set<(deviceId: string) => void>();
  let views: StandbyView[] = [];
  let gone = false;
  const stagingDir = join(scratchDir("infinitary-standby-db-staging-"), "standby-stream");
  const stream = new StandbyStream({
    userData: home.userData,
    claudeDir: null,
    stagingDir,
    watchApart: false,
    dbDebounceMs: overrides.dbDebounceMs ?? OTHER_DB_DEBOUNCE_MS,
    dbMaxWaitMs: overrides.dbMaxWaitMs ?? OTHER_DB_MAX_WAIT_MS,
    ...(overrides.backupDatabase ? { backupDatabase: overrides.backupDatabase } : {}),
    pagesDatabases: () => [
      { path: "firstmate.db", connection: () => home.db },
      { path: "knowledge/knowledge.db", connection: () => home.knowledge },
    ],
    ask: async (deviceId, channel, args) => {
      const there = computers.find((each) => each.id === deviceId);
      if (gone || !there?.reach) throw new DeviceOutOfReachError();
      const order = JSON.parse(JSON.stringify(args));
      there.orders.push({ channel, args: order });
      const answer = await there.keeper.answer(channel as StandbyOrderChannel, order);
      if (channel === STANDBY_APPLY_ORDER && there.loseApplyAnswer) {
        there.loseApplyAnswer = false;
        throw new Error("the answer was lost on the way back");
      }
      return JSON.parse(JSON.stringify(answer));
    },
    inReach: (deviceId) => computers.find((each) => each.id === deviceId)?.reach ?? false,
    speaksCopy: (deviceId) => computers.find((each) => each.id === deviceId)?.reach ?? false,
    speaksPacks: () => true,
    onReach: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (next) => {
      views = next;
    },
    log: () => {},
  });
  closers.push(() => {
    gone = true;
    stream.dispose();
  });
  const reach = (deviceId: string, up: boolean) => {
    const there = computers.find((each) => each.id === deviceId);
    if (!there) return;
    there.reach = up;
    for (const listener of listeners) listener(deviceId);
  };
  const synced = (deviceId: string) =>
    vi.waitFor(
      () => {
        expect(views.find((view) => view.deviceId === deviceId)?.state).toBe("in-sync");
      },
      { timeout: 4_000, interval: 15 },
    );
  return { stream, stagingDir, reach, synced };
}

function applyChangesOf(computer: Computer, fromIndex = 0): StandbyChange[] {
  return computer.orders
    .slice(fromIndex)
    .filter((order) => order.channel === STANDBY_APPLY_ORDER)
    .flatMap((order) => {
      const [payload] = order.args as [{ changes: StandbyChange[] }];
      return payload.changes;
    });
}

function readCopyTurns(computer: Computer): { id: number; body: string }[] {
  const copyPath = join(
    computer.workDir,
    "standby",
    STANDBY_COPY,
    "crewmates",
    "t1",
    "sessions",
    "antigravity",
    "antigravity-cli",
    "conversations",
    "c1.db",
  );
  const copyDb = new Database(copyPath, { readonly: true });
  try {
    return copyDb.prepare("SELECT id, body FROM turns ORDER BY id").all() as {
      id: number;
      body: string;
    }[];
  } finally {
    copyDb.close();
  }
}

describe("DatabaseDebounce bounded check", () => {
  // Bounded check over burst lengths 1..4, inter-touch gaps across debounce/maxWait
  // boundaries, and both timer-driven and explicit drainAll() completion.
  it("respects debounceMs trailing window, maxWaitMs ceiling, and immediate drainAll across all 44 bounded schedules", () => {
    vi.useFakeTimers();
    const debounceMs = 100;
    const maxWaitMs = 250;
    const gaps = [20, 60, 100, 150];
    const counts = [1, 2, 3, 4];
    const modes = ["timer", "drain-early", "drain-mid"] as const;
    let checked = 0;

    for (const count of counts) {
      for (const gap of gaps) {
        for (const mode of modes) {
          if (mode === "drain-mid" && count < 2) continue;
          // Independent model of expected flush times for one burst schedule.
          const dueEvents: { at: number; paths: string[] }[] = [];
          const debounce = new DatabaseDebounce({
            debounceMs,
            maxWaitMs,
            now: () => Date.now(),
            onDue: (paths) => dueEvents.push({ at: Date.now(), paths }),
          });

          const start = Date.now();
          let firstPending: number | null = null;
          let lastPending: number | null = null;
          const expectedTimerFlushes: number[] = [];

          for (let step = 0; step < count; step += 1) {
            if (step > 0) {
              // Step time forward up to next touch, recording any expected flush along the way.
              const target = start + step * gap;
              if (firstPending !== null && lastPending !== null) {
                const deadline = Math.min(lastPending + debounceMs, firstPending + maxWaitMs);
                if (deadline <= target) {
                  expectedTimerFlushes.push(deadline);
                  firstPending = null;
                  lastPending = null;
                }
              }
              vi.advanceTimersByTime(target - Date.now());
            }
            const now = Date.now();
            debounce.touch("db/a.db");
            if (firstPending === null) firstPending = now;
            lastPending = now;

            if (mode === "drain-early" && step === 0) {
              const drained = debounce.drainAll();
              expect(drained).toEqual(["db/a.db"]);
              expect(debounce.hasPending()).toBe(false);
              firstPending = null;
              lastPending = null;
            }
            if (mode === "drain-mid" && step === 1) {
              const drained = debounce.drainAll();
              expect(drained).toEqual(["db/a.db"]);
              expect(debounce.hasPending()).toBe(false);
              firstPending = null;
              lastPending = null;
            }
          }

          if (firstPending !== null && lastPending !== null) {
            const deadline = Math.min(lastPending + debounceMs, firstPending + maxWaitMs);
            if (deadline > Date.now()) {
              vi.advanceTimersByTime(deadline - Date.now() - 1);
              expect(dueEvents.map((event) => event.at)).toEqual(expectedTimerFlushes);
              vi.advanceTimersByTime(1);
            }
            expectedTimerFlushes.push(deadline);
          }

          expect(dueEvents.map((event) => event.at)).toEqual(expectedTimerFlushes);
          expect(debounce.hasPending()).toBe(false);
          vi.advanceTimersByTime(maxWaitMs * 2);
          expect(dueEvents.map((event) => event.at)).toEqual(expectedTimerFlushes);
          checked += 1;
        }
      }
    }
    expect(checked).toBe(44);
  });
});

describe("StandbyStream non-pages database dedupe, streaming and sharing", () => {
  const AGY_REL = "crewmates/t1/sessions/antigravity/antigravity-cli/conversations/c1.db";

  it("suppresses unchanged WAL churn, replicates committed changes and large blobs, recovers from lost acks, shares backups, and replicates deletion", async () => {
    const home = createHome();
    const first = createComputer("mini");
    const second = createComputer("air");
    const { stream, stagingDir, synced } = createStream(home, [first, second], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
    });

    stream.start();
    stream.name(first.id, true);
    stream.name(second.id, true);
    await Promise.all([synced(first.id), synced(second.id)]);
    expect(readCopyTurns(first)).toEqual([{ id: 1, body: "initial" }]);
    expect(readCopyTurns(second)).toEqual([{ id: 1, body: "initial" }]);

    // 1. Rolled-back WAL transaction + mtime bump: WAL file changes, committed snapshot does not.
    const markUnchanged = [first.orders.length, second.orders.length] as const;
    home.agyDb.exec("BEGIN; INSERT INTO turns (id, body) VALUES (999, 'rolled-back'); ROLLBACK;");
    const future = new Date(Date.now() + 5_000);
    utimesSync(home.agyDbPath, future, future);
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(applyChangesOf(first, markUnchanged[0])).toEqual([]);
    expect(applyChangesOf(second, markUnchanged[1])).toEqual([]);
    expect(
      first.orders.slice(markUnchanged[0]).filter((o) => o.channel === STANDBY_PIECE_ORDER),
    ).toEqual([]);

    // 2. Committed small write reaches both followers via shared backup, with staging cleaned up.
    const markSmall = [first.orders.length, second.orders.length] as const;
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "committed-small");
    utimesSync(home.agyDbPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(applyChangesOf(first, markSmall[0]).filter((c) => c.path === AGY_REL)).toHaveLength(1);
    expect(applyChangesOf(second, markSmall[1]).filter((c) => c.path === AGY_REL)).toHaveLength(1);
    expect(readCopyTurns(first)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "committed-small" },
    ]);
    expect(readCopyTurns(second)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "committed-small" },
    ]);
    const dbTmpDir = join(stagingDir, "db");
    expect(existsSync(dbTmpDir) ? readdirSync(dbTmpDir) : []).toEqual([]);

    // 3. Another unchanged WAL touch after incremental send still sends zero file changes.
    const markPostSmall = first.orders.length;
    home.agyDb.pragma("wal_checkpoint(PASSIVE)");
    utimesSync(home.agyDbPath, new Date(Date.now() + 15_000), new Date(Date.now() + 15_000));
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(applyChangesOf(first, markPostSmall)).toEqual([]);

    // 4. Large committed write (> PIECE / 2) streams as a blob instead of inline base64.
    const markLarge = first.orders.length;
    const payload = "x".repeat(PLACED_COPY_CHUNK_BYTES);
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(3, payload);
    utimesSync(home.agyDbPath, new Date(Date.now() + 20_000), new Date(Date.now() + 20_000));
    await stream.rescan();
    stream.flush();
    await stream.settled();
    const largeChanges = applyChangesOf(first, markLarge).filter((c) => c.path === AGY_REL);
    expect(largeChanges).toHaveLength(1);
    expect(largeChanges[0]).toMatchObject({ kind: "file", path: AGY_REL });
    expect("data" in (largeChanges[0] ?? {})).toBe(false);
    expect(
      first.orders.slice(markLarge).filter((o) => o.channel === STANDBY_PIECE_ORDER).length,
    ).toBeGreaterThan(0);
    expect(readCopyTurns(first).at(-1)?.body.length).toBe(PLACED_COPY_CHUNK_BYTES);
    expect(readCopyTurns(second).at(-1)?.body.length).toBe(PLACED_COPY_CHUNK_BYTES);

    // 5. Lost apply answer clears follower.sent so a follow-up touch with unchanged bytes
    // actually re-sends instead of falsely deduping, then dedupe resumes once acknowledged.
    first.loseApplyAnswer = true;
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(4, "after-lost-ack");
    utimesSync(home.agyDbPath, new Date(Date.now() + 25_000), new Date(Date.now() + 25_000));
    await stream.rescan();
    stream.flush();
    await synced(first.id);
    const markAfterLostAck = first.orders.length;
    utimesSync(home.agyDbPath, new Date(Date.now() + 30_000), new Date(Date.now() + 30_000));
    await stream.rescan();
    stream.flush();
    await stream.settled();
    const resent = applyChangesOf(first, markAfterLostAck).filter((c) => c.path === AGY_REL);
    expect(resent).toHaveLength(1);
    expect(resent[0]).toMatchObject({ kind: "file", path: AGY_REL });
    expect(readCopyTurns(first).at(-1)).toEqual({ id: 4, body: "after-lost-ack" });

    // Once that resend is acknowledged, another unchanged touch dedupes again.
    const markAfterResend = first.orders.length;
    utimesSync(home.agyDbPath, new Date(Date.now() + 35_000), new Date(Date.now() + 35_000));
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(applyChangesOf(first, markAfterResend)).toEqual([]);

    // 6. Removing a parent directory via rename (emitting only a parent `gone`, never a leaf `c1.db`
    // touch) invalidates descendant hashes so recreating the DB with exact same bytes is never skipped.
    const savedCopy = join(scratchDir("infinitary-standby-saved-db-"), "c1.db");
    home.agyDb.pragma("wal_checkpoint(TRUNCATE)");
    home.agyDb.close();
    copyFileSync(home.agyDbPath, savedCopy);
    const convDir = dirname(home.agyDbPath);
    const convRel = "crewmates/t1/sessions/antigravity/antigravity-cli/conversations";
    const movedAside = join(scratchDir("infinitary-standby-moved-conv-"), "conversations");
    const markParentGone = first.orders.length;
    renameSync(convDir, movedAside);
    const copyPath = join(first.workDir, "standby", STANDBY_COPY, ...AGY_REL.split("/"));
    await vi.waitFor(() => expect(existsSync(copyPath)).toBe(false), {
      timeout: 4_000,
      interval: 20,
    });
    const parentGoneChanges = applyChangesOf(first, markParentGone);
    expect(parentGoneChanges.some((c) => c.kind === "gone" && c.path === convRel)).toBe(true);
    expect(parentGoneChanges.some((c) => c.kind === "gone" && c.path === AGY_REL)).toBe(false);

    const markRecreate = first.orders.length;
    mkdirSync(convDir, { recursive: true });
    copyFileSync(savedCopy, home.agyDbPath);
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(applyChangesOf(first, markRecreate).filter((c) => c.path === AGY_REL)).toHaveLength(1);
    expect(existsSync(copyPath)).toBe(true);
    expect(readCopyTurns(first).at(-1)).toEqual({ id: 4, body: "after-lost-ack" });

    // 7. Deleting the database file directly replicates `{ kind: "gone" }` cleanly.
    rmSync(home.agyDbPath, { force: true });
    rmSync(`${home.agyDbPath}-wal`, { force: true });
    rmSync(`${home.agyDbPath}-shm`, { force: true });
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(existsSync(copyPath)).toBe(false);
  });

  it("fails fast on a locked external database and retries snapshot refusals without emitting gone, advancing settled, or swapping an incomplete full copy", async () => {
    const home = createHome();
    // 1. Fail-fast pin: an exclusively locked external DB (rollback journal or exclusive lock)
    // returns refused immediately (<1s, not SQLite's default 5s busy timeout).
    const lockedDbPath = join(scratchDir("infinitary-standby-locked-src-"), "exclusive.db");
    const locker = new Database(lockedDbPath);
    closers.push(() => {
      try {
        locker.exec("ROLLBACK");
      } catch {}
      try {
        locker.close();
      } catch {}
    });
    locker.pragma("journal_mode = DELETE");
    locker.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    locker.exec("BEGIN EXCLUSIVE");
    locker.prepare("INSERT INTO t (id) VALUES (1)").run();
    const dest = join(scratchDir("infinitary-standby-locked-"), "out.db");
    const startedAt = Date.now();
    const lockedResult = await backupDatabaseTo(lockedDbPath, dest);
    const elapsedMs = Date.now() - startedAt;
    expect(lockedResult).toMatchObject({ kind: "refused", transient: true });
    expect(elapsedMs).toBeLessThan(1_000);
    expect(existsSync(dest)).toBe(false);
    locker.exec("ROLLBACK");
    locker.close();

    // 2. Incremental ENOSPC/SQLITE_FULL refusal: never emits gone, preserves follower copy, holds settled().
    let refuse = false;
    let refusedCount = 0;
    const follower = createComputer("mini");
    const fresh = createComputer("fresh");
    const { stream, reach, synced } = createStream(home, [follower, fresh], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
      backupDatabase: async (abs, target) => {
        if (refuse) {
          refusedCount += 1;
          return { kind: "refused", transient: false, error: "ENOSPC: no space left on device" };
        }
        return backupDatabaseTo(abs, target);
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);
    expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);

    const markRefused = follower.orders.length;
    refuse = true;
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "during-enospc");
    utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await stream.rescan();
    stream.flush();
    let settledDone = false;
    const waitSettled = stream.settled().then(() => {
      settledDone = true;
    });
    await vi.waitFor(() => expect(refusedCount).toBeGreaterThanOrEqual(1), {
      timeout: 3_000,
      interval: 15,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(applyChangesOf(follower, markRefused).some((c) => c.kind === "gone")).toBe(false);
    expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);
    expect(settledDone).toBe(false);

    // 3. Full copy refusal: never swaps an incomplete full copy into place while refused.
    const beforeFreshRefusals = refusedCount;
    stream.name(fresh.id, true);
    await vi.waitFor(() => expect(refusedCount).toBeGreaterThan(beforeFreshRefusals), {
      timeout: 3_000,
      interval: 15,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fresh.orders.filter((order) => order.channel === STANDBY_FULL_ORDER)).toEqual([]);

    // Once disk space returns, both incremental retry (resolving settled) and full copy complete cleanly.
    refuse = false;
    reach(follower.id, true);
    reach(fresh.id, true);
    await waitSettled;
    expect(settledDone).toBe(true);
    await synced(fresh.id);
    expect(readCopyTurns(follower)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "during-enospc" },
    ]);
    expect(readCopyTurns(fresh)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "during-enospc" },
    ]);
  });

  it("coalesces a real fs.watch WAL write burst into bounded backup attempts and staged bytes", async () => {
    const home = createHome();
    const follower = createComputer("mini");
    let backupAttempts = 0;
    let stagedBytes = 0;
    const { stream, stagingDir, synced } = createStream(home, [follower], {
      dbDebounceMs: 250,
      dbMaxWaitMs: 2_000,
      backupDatabase: async (abs, target) => {
        backupAttempts += 1;
        const result = await backupDatabaseTo(abs, target);
        if (result.kind === "ok") stagedBytes += result.size;
        return result;
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);

    backupAttempts = 0;
    stagedBytes = 0;
    const insert = home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)");
    for (let i = 2; i <= 21; i += 1) {
      insert.run(i, `burst-turn-${i}-${"b".repeat(2_000)}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    await vi.waitFor(
      () => {
        expect(readCopyTurns(follower)).toHaveLength(21);
      },
      { timeout: 4_000, interval: 25 },
    );
    const finalDbBytes = statSync(
      join(follower.workDir, "standby", STANDBY_COPY, ...AGY_REL.split("/")),
    ).size;
    // 20 rapid WAL commits coalesced into a few backups instead of 20 full copies.
    expect(backupAttempts).toBeGreaterThanOrEqual(1);
    expect(backupAttempts).toBeLessThanOrEqual(4);
    expect(stagedBytes).toBeGreaterThan(0);
    expect(stagedBytes).toBeLessThanOrEqual(finalDbBytes * 4);
    const dbTmpDir = join(stagingDir, "db");
    expect(existsSync(dbTmpDir) ? readdirSync(dbTmpDir) : []).toEqual([]);
  });

  it("debounces live WAL watch events without delaying pages-database writes", async () => {
    const home = createHome();
    const follower = createComputer("mini");
    const { stream, synced } = createStream(home, [follower], {
      dbDebounceMs: 350,
      dbMaxWaitMs: 2_000,
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);

    // Write to the non-pages Antigravity DB (debounced 350 ms) AND to a pages DB (immediate).
    const mark = follower.orders.length;
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "waits-for-debounce");
    home.knowledge.prepare("INSERT INTO notes (id, text) VALUES (?, ?)").run(1, "fast-note");
    // The pages DB change lands immediately without waiting for the Antigravity debounce window.
    await vi.waitFor(
      () => {
        const changes = applyChangesOf(follower, mark);
        expect(changes.some((c) => c.kind === "pages" && c.path === "knowledge/knowledge.db")).toBe(
          true,
        );
      },
      { timeout: 2_000, interval: 15 },
    );
    // While inside the debounce window, turn 2 has not been pushed yet.
    expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);

    // Once the 350 ms quiet window elapses, turn 2 reaches the follower automatically.
    await vi.waitFor(
      () => {
        expect(readCopyTurns(follower).at(-1)).toEqual({ id: 2, body: "waits-for-debounce" });
      },
      { timeout: 3_000, interval: 25 },
    );
  });

  it("shares one backup copy across concurrent readers and deletes its staging file when all finish", async () => {
    const home = createHome();
    const dir = join(scratchDir("infinitary-shared-db-backup-"), "db");
    const shared = new SharedDatabaseBackups(() => dir);
    const seenCopies: string[] = [];
    const results = await Promise.all([
      shared.use("1:c1.db", home.agyDbPath, async (backup) => {
        expect(backup.kind).toBe("ok");
        if (backup.kind === "ok") {
          seenCopies.push(backup.copy);
          expect(existsSync(backup.copy)).toBe(true);
          return backup.sha256;
        }
        return "";
      }),
      shared.use("1:c1.db", home.agyDbPath, async (backup) => {
        expect(backup.kind).toBe("ok");
        if (backup.kind === "ok") {
          seenCopies.push(backup.copy);
          expect(existsSync(backup.copy)).toBe(true);
          return backup.sha256;
        }
        return "";
      }),
    ]);
    expect(seenCopies).toHaveLength(2);
    expect(seenCopies[0]).toBe(seenCopies[1]);
    expect(results[0]).toBe(results[1]);
    expect(existsSync(seenCopies[0] ?? "")).toBe(false);
    // Missing file returns gone cleanly.
    expect(await backupDatabaseTo(join(dir, "missing.db"), join(dir, "out.db"))).toEqual({
      kind: "gone",
    });
  });
});
