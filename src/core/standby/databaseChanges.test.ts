import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
import { encodeClaudeProjectDir } from "../claude/claudeTranscript";
import { DeviceOutOfReachError } from "../connection/connection";
import { listRecordInTurns } from "../homeMove/record";
import {
  BATCH_STAGING_MAX_BYTES,
  BatchSent,
  backupDatabaseTo,
  DatabaseDebounce,
  isConfirmedAbsent,
  OTHER_DB_DEBOUNCE_MS,
  OTHER_DB_MAX_WAIT_MS,
  resolveBatchPrefix,
  SentIndex,
  SharedDatabaseBackups,
  SnapshotRefused,
} from "./databaseChanges";
import { readStandbyState, STANDBY_COPY, StandbyKeeper } from "./keeper";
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
  failBeforeApply?: boolean;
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
    Pick<
      StandbyStreamHost,
      | "claudeDir"
      | "dbDebounceMs"
      | "dbMaxWaitMs"
      | "watchApart"
      | "backupDatabase"
      | "maxStagingBytes"
      | "speaksTakeOver"
      | "homeFacts"
      | "nameOf"
    >
  > = {},
) {
  const listeners = new Set<(deviceId: string) => void>();
  let views: StandbyView[] = [];
  let gone = false;
  const stagingDir = join(scratchDir("infinitary-standby-db-staging-"), "standby-stream");
  const stream = new StandbyStream({
    userData: home.userData,
    claudeDir: overrides.claudeDir ?? null,
    stagingDir,
    watchApart: false,
    dbDebounceMs: overrides.dbDebounceMs ?? OTHER_DB_DEBOUNCE_MS,
    dbMaxWaitMs: overrides.dbMaxWaitMs ?? OTHER_DB_MAX_WAIT_MS,
    ...(overrides.backupDatabase ? { backupDatabase: overrides.backupDatabase } : {}),
    ...(overrides.maxStagingBytes !== undefined
      ? { maxStagingBytes: overrides.maxStagingBytes }
      : {}),
    ...(overrides.speaksTakeOver ? { speaksTakeOver: overrides.speaksTakeOver } : {}),
    ...(overrides.homeFacts ? { homeFacts: overrides.homeFacts } : {}),
    ...(overrides.nameOf ? { nameOf: overrides.nameOf } : {}),
    pagesDatabases: () => [
      { path: "firstmate.db", connection: () => home.db },
      { path: "knowledge/knowledge.db", connection: () => home.knowledge },
    ],
    ask: async (deviceId, channel, args) => {
      const there = computers.find((each) => each.id === deviceId);
      if (gone || !there?.reach) throw new DeviceOutOfReachError();
      const order = JSON.parse(JSON.stringify(args));
      there.orders.push({ channel, args: order });
      if (channel === STANDBY_APPLY_ORDER && there.failBeforeApply) {
        there.failBeforeApply = false;
        throw new Error("the order was lost before reaching the copy");
      }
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

  it("preserves existing standby copy under unreadable full-copy directory and staging-destination ENOENT", async () => {
    const home = createHome();
    const bigRel = "crewmates/t1/big.bin";
    const bigPath = join(home.userData, ...bigRel.split("/"));
    const bigPayload = Buffer.alloc(PLACED_COPY_CHUNK_BYTES, 0x5a);
    writeFileSync(bigPath, bigPayload);

    const follower = createComputer("mini");
    const firstRun = createStream(home, [follower], { dbDebounceMs: 2_000, dbMaxWaitMs: 60_000 });
    firstRun.stream.start();
    firstRun.stream.name(follower.id, true);
    await firstRun.synced(follower.id);
    const beforeState = readStandbyState(follower.workDir);
    const copyDbPath = join(follower.workDir, "standby", STANDBY_COPY, ...AGY_REL.split("/"));
    const copyBigPath = join(follower.workDir, "standby", STANDBY_COPY, ...bigRel.split("/"));
    const beforeDbBytes = readFileSync(copyDbPath);
    expect(readFileSync(copyBigPath).equals(bigPayload)).toBe(true);

    // 1. Staging-destination failure on a large plain file must check `abs` directly, never emit `gone`.
    expect(await isConfirmedAbsent(bigPath)).toBe(false);
    const nowStaging = join(firstRun.stagingDir, "now");
    rmSync(nowStaging, { recursive: true, force: true });
    writeFileSync(nowStaging, "block-staging-dir");
    const markStagingFail = follower.orders.length;
    const updatedBig = Buffer.alloc(PLACED_COPY_CHUNK_BYTES, 0x6b);
    writeFileSync(bigPath, updatedBig);
    utimesSync(bigPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await firstRun.stream.rescan();
    firstRun.stream.flush();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(applyChangesOf(follower, markStagingFail).some((c) => c.kind === "gone")).toBe(false);
    expect(readStandbyState(follower.workDir)).toEqual(beforeState);
    expect(readFileSync(copyBigPath).equals(bigPayload)).toBe(true);
    rmSync(nowStaging, { force: true });
    firstRun.reach(follower.id, true);
    await firstRun.stream.settled();
    expect(readFileSync(copyBigPath).equals(updatedBig)).toBe(true);
    firstRun.stream.dispose();

    // 2. Unreadable directory during strict full-copy walk refuses instead of swapping away the valid standby copy.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const convDir = dirname(home.agyDbPath);
      const stateBeforeFull = readStandbyState(follower.workDir);
      chmodSync(convDir, 0o000);
      try {
        await expect(
          listRecordInTurns(home.userData, null, { kinds: false, strict: true }),
        ).rejects.toThrow();

        const markFullRefused = follower.orders.length;
        const secondRun = createStream(home, [follower], {
          dbDebounceMs: 2_000,
          dbMaxWaitMs: 60_000,
        });
        secondRun.stream.start();
        secondRun.stream.name(follower.id, true);
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(
          follower.orders
            .slice(markFullRefused)
            .filter((order) => order.channel === STANDBY_FULL_ORDER),
        ).toEqual([]);
        expect(readStandbyState(follower.workDir)).toEqual(stateBeforeFull);
        expect(readFileSync(copyDbPath).equals(beforeDbBytes)).toBe(true);
        chmodSync(convDir, 0o700);
        secondRun.reach(follower.id, true);
        await secondRun.synced(follower.id);
        expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);
      } finally {
        chmodSync(convDir, 0o700);
      }
    }
  });

  it("replicates non-SQLite .db files and holds sealed copy untouched with backoff on SnapshotRefused until cleared", async () => {
    const home = createHome();
    const fakeDbRel = "crewmates/t1/notes.db";
    const fakeDbPath = join(home.userData, ...fakeDbRel.split("/"));
    writeFileSync(fakeDbPath, "plain text pretending to be a db\n");
    expect(
      await backupDatabaseTo(fakeDbPath, join(scratchDir("infinitary-not-db-"), "out.db")),
    ).toEqual({ kind: "not-database" });

    let refuseAgy = false;
    let agyRefusals = 0;
    const follower = createComputer("mini");
    const { stream, reach, synced } = createStream(home, [follower], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
      backupDatabase: async (abs, dest) => {
        if (refuseAgy && abs === home.agyDbPath) {
          agyRefusals += 1;
          return { kind: "refused", transient: false, error: "ENOSPC: no space left on device" };
        }
        return backupDatabaseTo(abs, dest);
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);
    // Non-SQLite .db replicated via plain-file fallback on full copy and incremental touch.
    const fakeCopy = join(follower.workDir, "standby", STANDBY_COPY, ...fakeDbRel.split("/"));
    expect(readFileSync(fakeCopy, "utf8")).toBe("plain text pretending to be a db\n");
    writeFileSync(fakeDbPath, "updated plain text .db\n");
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(readFileSync(fakeCopy, "utf8")).toBe("updated plain text .db\n");

    const copyMainDb = join(follower.workDir, "standby", STANDBY_COPY, "firstmate.db");
    const readItems = (dbPath: string) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return db.prepare("SELECT id, text FROM items ORDER BY id").all();
      } finally {
        db.close();
      }
    };

    // Persist refusal on agyDb, then flush it into the stream alongside a healthy file + pages commit.
    refuseAgy = true;
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "stuck-turn");
    utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await stream.rescan();
    const stateBeforeRefusal = readStandbyState(follower.workDir);
    const markBeforeRefusal = follower.orders.length;
    stream.flush();

    await vi.waitFor(
      () => {
        expect(agyRefusals).toBeGreaterThanOrEqual(1);
      },
      { timeout: 3_000, interval: 15 },
    );

    // Later healthy file and pages commits queued behind the refusal wait without any partial apply.
    const healthyRel = "crewmates/t1/healthy.txt";
    writeFileSync(join(home.userData, ...healthyRel.split("/")), "healthy-one");
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(1, "page-during-refusal");
    await stream.rescan();
    stream.flush();

    let settledDone = false;
    const waitSettled = stream.settled().then(() => {
      settledDone = true;
    });

    // Confirm event loop stays responsive during backoff (no main-thread spin) and no partial
    // apply crosses past SnapshotRefused: standby/copy, seq, and settled() remain held.
    let ticks = 0;
    const ticker = setInterval(() => {
      ticks += 1;
    }, 10);
    await new Promise((resolve) => setTimeout(resolve, 120));
    clearInterval(ticker);
    expect(ticks).toBeGreaterThanOrEqual(4);
    expect(applyChangesOf(follower, markBeforeRefusal)).toEqual([]);
    expect(readStandbyState(follower.workDir)).toEqual(stateBeforeRefusal);
    expect(readItems(copyMainDb)).toEqual([]);
    const healthyCopy = join(follower.workDir, "standby", STANDBY_COPY, ...healthyRel.split("/"));
    expect(existsSync(healthyCopy)).toBe(false);
    expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);
    expect(stream.view(follower.id)?.state).toBe("catching-up");
    expect(settledDone).toBe(false);
    expect(
      readdirSync(join(follower.workDir, "standby"))
        .filter((name) => !name.startsWith("going-"))
        .sort(),
    ).toEqual([STANDBY_COPY, "state.json"]);

    // Clearing the refusal delivers the pending batch atomically into standby/copy and releases settled().
    refuseAgy = false;
    reach(follower.id, true);
    await waitSettled;
    expect(settledDone).toBe(true);
    expect(stream.view(follower.id)?.state).toBe("in-sync");
    expect(readStandbyState(follower.workDir).seq).toBeGreaterThan(stateBeforeRefusal.seq);
    expect(readItems(copyMainDb)).toEqual([{ id: 1, text: "page-during-refusal" }]);
    expect(readFileSync(healthyCopy, "utf8")).toBe("healthy-one");
    expect(readCopyTurns(follower)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "stuck-turn" },
    ]);
  });

  it("refuses full copy when Claude projects ancestor is unreadable, preserving seeded Claude transcript", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const home = createHome();
    const claudeDir = scratchDir("infinitary-standby-claude-");
    const projectsDir = join(claudeDir, "projects");
    const encodedDir = join(projectsDir, encodeClaudeProjectDir(join(home.userData, "firstmate")));
    mkdirSync(encodedDir, { recursive: true });
    const transcriptRel = "claude/1/session-1.jsonl";
    writeFileSync(join(encodedDir, "session-1.jsonl"), '{"turn":"kept-claude-history"}\n');

    const follower = createComputer("mini");
    const first = createStream(home, [follower], {
      claudeDir,
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
    });
    first.stream.start();
    first.stream.name(follower.id, true);
    await first.synced(follower.id);
    const copyTranscript = join(
      follower.workDir,
      "standby",
      STANDBY_COPY,
      ...transcriptRel.split("/"),
    );
    expect(readFileSync(copyTranscript, "utf8")).toBe('{"turn":"kept-claude-history"}\n');
    const stateBefore = readStandbyState(follower.workDir);
    first.stream.dispose();

    chmodSync(projectsDir, 0o000);
    try {
      await expect(
        listRecordInTurns(home.userData, claudeDir, { kinds: false, strict: true }),
      ).rejects.toThrow();

      const mark = follower.orders.length;
      const second = createStream(home, [follower], {
        claudeDir,
        dbDebounceMs: 2_000,
        dbMaxWaitMs: 60_000,
      });
      second.stream.start();
      second.stream.name(follower.id, true);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(
        follower.orders.slice(mark).filter((order) => order.channel === STANDBY_FULL_ORDER),
      ).toEqual([]);
      expect(readStandbyState(follower.workDir)).toEqual(stateBefore);
      expect(readFileSync(copyTranscript, "utf8")).toBe('{"turn":"kept-claude-history"}\n');

      chmodSync(projectsDir, 0o700);
      second.reach(follower.id, true);
      await second.synced(follower.id);
      expect(readFileSync(copyTranscript, "utf8")).toBe('{"turn":"kept-claude-history"}\n');
    } finally {
      chmodSync(projectsDir, 0o700);
    }
  });

  it("wire-byte cutoff narrows coalesced prefix without sealing past deferred touch or re-reading healthy files", async () => {
    const reads = new Map<string, number>();
    const result = await resolveBatchPrefix({
      entries: [
        { kind: "touch", seq: 1, at: 1, path: "crewmates/t1/a.txt", bytes: 18 },
        { kind: "touch", seq: 2, at: 2, path: "crewmates/t1/big.db", bytes: 19 },
        { kind: "touch", seq: 3, at: 3, path: "crewmates/t1/fill.txt", bytes: 21 },
        { kind: "touch", seq: 4, at: 4, path: "crewmates/t1/a.txt", bytes: 18 },
      ],
      ack: 0,
      initialAt: 0,
      pieceBytes: 100,
      readPages: () => Buffer.alloc(0),
      fileChange: async (entry, sentNow) => {
        reads.set(entry.path, (reads.get(entry.path) ?? 0) + 1);
        if (entry.path === "crewmates/t1/big.db") {
          sentNow.markSet(entry.path, { size: 500, sha256: "db-hash" });
          return {
            change: {
              kind: "file",
              seq: entry.seq,
              at: entry.at,
              path: entry.path,
              sha256: "db-hash",
              size: 500,
            },
            blob: { kind: "file", sha256: "db-hash", path: "/tmp/big.db", size: 500 },
          };
        }
        const payload = entry.path === "crewmates/t1/fill.txt" ? "x".repeat(120) : "small-a";
        sentNow.markSet(entry.path, { size: payload.length, sha256: `h-${entry.seq}` });
        return {
          change: {
            kind: "file",
            seq: entry.seq,
            at: entry.at,
            path: entry.path,
            sha256: `h-${entry.seq}`,
            size: payload.length,
            data: payload,
          },
        };
      },
    });
    await result.releaseAll();
    // Cutoff stopped before seq 4, narrowed prefix to [1, 2, 3] so a.txt at seq 1 was NOT skipped,
    // and reused big.db and fill.txt snapshots without reading either twice.
    expect(result.last).toBe(3);
    expect(result.changes.map((c) => `${c.seq}:${c.path}`)).toEqual([
      "1:crewmates/t1/a.txt",
      "2:crewmates/t1/big.db",
      "3:crewmates/t1/fill.txt",
    ]);
    expect(result.pendingBlobs.map((b) => b.sha256)).toEqual(["db-hash"]);
    expect(reads.get("crewmates/t1/big.db")).toBe(1);
    expect(reads.get("crewmates/t1/fill.txt")).toBe(1);
    expect(reads.get("crewmates/t1/a.txt")).toBe(1);
  });

  it("defers blob uploads until candidate batch resolves so changing healthy DB H before refused DB Q writes zero keeper blobs", async () => {
    const home = createHome();
    // Named `a-healthy.db` so directory/rescan ordering queues H strictly before Q (`c1.db`).
    const hRel = "crewmates/t1/sessions/antigravity/antigravity-cli/conversations/a-healthy.db";
    const hPath = join(home.userData, ...hRel.split("/"));
    const hDb = new Database(hPath);
    hDb.pragma("journal_mode = WAL");
    hDb.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, data TEXT)");
    const makeBigText = (tag: string) =>
      `${tag}-`.repeat(Math.ceil((PLACED_COPY_CHUNK_BYTES * 0.7) / (tag.length + 1)));
    hDb.prepare("INSERT INTO blobs (id, data) VALUES (1, ?)").run(makeBigText("v0"));
    closers.push(() => {
      try {
        hDb.close();
      } catch {}
    });

    let refuseQ = false;
    let qRefusals = 0;
    let hBackupsDuringRefusal = 0;
    const backupOrder: string[] = [];
    const follower = createComputer("mini");
    const { stream, reach, synced } = createStream(home, [follower], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
      backupDatabase: async (abs, dest) => {
        if (refuseQ && (abs === hPath || abs === home.agyDbPath)) {
          backupOrder.push(abs === hPath ? "H" : "Q");
        }
        if (refuseQ && abs === home.agyDbPath) {
          qRefusals += 1;
          return { kind: "refused", transient: false, error: "ENOSPC: refused Q" };
        }
        if (refuseQ && abs === hPath) hBackupsDuringRefusal += 1;
        return backupDatabaseTo(abs, dest);
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);

    const pieceOrdersSince = (mark: number) =>
      follower.orders.slice(mark).filter((order) => order.channel === STANDBY_PIECE_ORDER);
    const pieceBytesSince = (mark: number) =>
      pieceOrdersSince(mark).reduce((sum, order) => {
        const payload = (order.args as [{ data?: string }])[0]?.data ?? "";
        return sum + Buffer.from(payload, "base64").length;
      }, 0);
    const retainedBlobStats = () => {
      const blobsDir = join(follower.workDir, "standby", "blobs");
      if (!existsSync(blobsDir)) return { files: [] as string[], bytes: 0 };
      const files = readdirSync(blobsDir);
      const bytes = files.reduce((sum, name) => sum + statSync(join(blobsDir, name)).size, 0);
      return { files, bytes };
    };

    const mark = follower.orders.length;
    refuseQ = true;
    // Cycle 1: Queue changing large healthy DB H strictly BEFORE refused DB Q.
    // Because H is staged ahead of Q (before the refusal), safe-prefix commits H v1 cleanly
    // (consuming and deleting its keeper blob -> 0 retained bytes) and leaves Q at the head.
    hDb.prepare("UPDATE blobs SET data = ? WHERE id = 1").run(makeBigText("v1"));
    utimesSync(hPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "q-after-h");
    utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await stream.rescan();
    stream.flush();
    reach(follower.id, true);
    // Wait until safe-prefix APPLY for H v1 finishes (deleting its blob) AND the next batch hits Q at index 0.
    await vi.waitFor(
      () => {
        expect(qRefusals).toBeGreaterThanOrEqual(2);
      },
      { timeout: 3_000, interval: 15 },
    );
    expect(backupOrder.slice(0, 3)).toEqual(["H", "Q", "Q"]);
    expect(retainedBlobStats()).toEqual({ files: [], bytes: 0 });
    expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);

    // Cycles 2 and 3: H keeps changing while Q stays refused at the batch head.
    // Zero local H backups, zero remote blob transfers, and zero retained keeper blobs occur.
    const markAfterCycle1 = follower.orders.length;
    const hBackupsAfterCycle1 = hBackupsDuringRefusal;
    for (let cycle = 2; cycle <= 3; cycle += 1) {
      hDb.prepare("UPDATE blobs SET data = ? WHERE id = 1").run(makeBigText(`v${cycle}`));
      utimesSync(hPath, new Date(Date.now() + cycle * 5_000), new Date(Date.now() + cycle * 5_000));
      await stream.rescan();
      stream.flush();
      const targetRefusals = qRefusals + 1;
      reach(follower.id, true);
      await vi.waitFor(
        () => {
          expect(qRefusals).toBeGreaterThanOrEqual(targetRefusals);
        },
        { timeout: 3_000, interval: 15 },
      );
    }

    expect(pieceOrdersSince(markAfterCycle1)).toEqual([]);
    expect(pieceBytesSince(markAfterCycle1)).toBe(0);
    expect(retainedBlobStats()).toEqual({ files: [], bytes: 0 });
    expect(hBackupsDuringRefusal).toBe(hBackupsAfterCycle1);

    // Clear Q's refusal: only the final v3 H blob transfers once and keeper retains 0 bytes in blobs/.
    refuseQ = false;
    reach(follower.id, true);
    await stream.settled();
    const copyH = join(follower.workDir, "standby", STANDBY_COPY, ...hRel.split("/"));
    const copyHSize = statSync(copyH).size;
    expect(copyHSize).toBeGreaterThan(PLACED_COPY_CHUNK_BYTES / 2);
    expect(pieceBytesSince(markAfterCycle1)).toBe(copyHSize);
    expect(pieceBytesSince(mark)).toBeLessThanOrEqual(copyHSize * 2 + 65_536);
    expect(retainedBlobStats()).toEqual({ files: [], bytes: 0 });
    const verifyH = new Database(copyH, { readonly: true });
    try {
      const row = verifyH.prepare("SELECT data FROM blobs WHERE id = 1").get() as { data: string };
      expect(row.data.startsWith("v3-")).toBe(true);
    } finally {
      verifyH.close();
    }
    expect(readCopyTurns(follower)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "q-after-h" },
    ]);

    // Also verify coalesced [Q@1, H_big@2, Q@3]: narrowing back to Q@1 never commits H_big past Q@1.
    let releasedH = 0;
    await expect(
      resolveBatchPrefix({
        entries: [
          { kind: "touch", seq: 1, at: 1, path: "crewmates/t1/q.db", bytes: 18 },
          { kind: "touch", seq: 2, at: 2, path: "crewmates/t1/h.db", bytes: 18 },
          { kind: "touch", seq: 3, at: 3, path: "crewmates/t1/q.db", bytes: 18 },
        ],
        ack: 0,
        initialAt: 0,
        pieceBytes: PLACED_COPY_CHUNK_BYTES,
        readPages: () => Buffer.alloc(0),
        fileChange: async (entry, sentNow, onRelease) => {
          if (entry.path === "crewmates/t1/q.db") {
            throw new SnapshotRefused(entry.path, "ENOSPC");
          }
          onRelease(async () => {
            releasedH += 1;
          });
          sentNow.markSet(entry.path, { size: 3_000_000, sha256: "h-big" });
          return {
            change: {
              kind: "file",
              seq: entry.seq,
              at: entry.at,
              path: entry.path,
              sha256: "h-big",
              size: 3_000_000,
            },
            blob: { kind: "file", sha256: "h-big", path: "/tmp/h-big", size: 3_000_000 },
          };
        },
      }),
    ).rejects.toThrow(SnapshotRefused);
    expect(releasedH).toBe(1);
  });

  it("bounds local staging by bytes and commits a safe prefix so two large DBs converge under a shared scratch quota", async () => {
    for (const mode of ["proactive-cap", "reactive-quota"] as const) {
      const home = createHome();
      const convDir = dirname(home.agyDbPath);
      const makeLargeDb = (name: string, tag: string) => {
        const dbPath = join(convDir, name);
        const db = new Database(dbPath);
        db.pragma("journal_mode = WAL");
        db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)");
        const payload = `${tag}-`.repeat(
          Math.ceil((PLACED_COPY_CHUNK_BYTES * 0.65) / (tag.length + 1)),
        );
        db.prepare("INSERT INTO items (id, body) VALUES (1, ?)").run(payload);
        closers.push(() => {
          try {
            db.close();
          } catch {}
        });
        return { dbPath, db };
      };
      const db1 = makeLargeDb("db1.db", "init1");
      const db2 = makeLargeDb("db2.db", "init2");

      // Shared scratch quota: fits either ~2.6 MiB backup alone (< 3.9 MiB), never both (~5.2 MiB) together.
      const QUOTA_BYTES = Math.floor(PLACED_COPY_CHUNK_BYTES * 0.95);
      let quotaEnabled = false;
      let peakLocalScratch = 0;
      let quotaRefusals = 0;
      const follower = createComputer(`quota-${mode}`);
      let stagingDirRef = "";
      const liveScratchBytes = () => {
        const dbDir = join(stagingDirRef, "db");
        if (!existsSync(dbDir)) return 0;
        let total = 0;
        for (const name of readdirSync(dbDir)) {
          try {
            total += statSync(join(dbDir, name)).size;
          } catch {}
        }
        return total;
      };
      const { stream, stagingDir, synced } = createStream(home, [follower], {
        dbDebounceMs: 2_000,
        dbMaxWaitMs: 60_000,
        maxStagingBytes:
          mode === "proactive-cap"
            ? Math.floor(PLACED_COPY_CHUNK_BYTES * 0.6)
            : BATCH_STAGING_MAX_BYTES,
        backupDatabase: async (abs, dest) => {
          const result = await backupDatabaseTo(abs, dest);
          if (quotaEnabled && result.kind === "ok") {
            const live = liveScratchBytes();
            if (live > QUOTA_BYTES) {
              rmSync(result.copy, { force: true });
              quotaRefusals += 1;
              return {
                kind: "refused",
                transient: false,
                error: "ENOSPC: shared scratch quota exceeded",
              };
            }
            if (live > peakLocalScratch) peakLocalScratch = live;
          }
          return result;
        },
      });
      stagingDirRef = stagingDir;
      stream.start();
      stream.name(follower.id, true);
      await synced(follower.id);

      const mark = follower.orders.length;
      quotaEnabled = true;
      const nextPayload1 = "u1-".repeat(Math.ceil((PLACED_COPY_CHUNK_BYTES * 0.65) / 3));
      const nextPayload2 = "u2-".repeat(Math.ceil((PLACED_COPY_CHUNK_BYTES * 0.65) / 3));
      db1.db.prepare("UPDATE items SET body = ? WHERE id = 1").run(nextPayload1);
      db2.db.prepare("UPDATE items SET body = ? WHERE id = 1").run(nextPayload2);
      utimesSync(db1.dbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      utimesSync(db2.dbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      await stream.rescan();
      stream.flush();
      await stream.settled();

      const copyDb1 = join(
        follower.workDir,
        "standby",
        STANDBY_COPY,
        "crewmates/t1/sessions/antigravity/antigravity-cli/conversations/db1.db",
      );
      const copyDb2 = join(
        follower.workDir,
        "standby",
        STANDBY_COPY,
        "crewmates/t1/sessions/antigravity/antigravity-cli/conversations/db2.db",
      );
      const readBody = (p: string) => {
        const ro = new Database(p, { readonly: true });
        try {
          return (ro.prepare("SELECT body FROM items WHERE id = 1").get() as { body: string }).body;
        } finally {
          ro.close();
        }
      };
      expect(readBody(copyDb1).startsWith("u1-")).toBe(true);
      expect(readBody(copyDb2).startsWith("u2-")).toBe(true);
      expect(peakLocalScratch).toBeGreaterThan(PLACED_COPY_CHUNK_BYTES / 2);
      expect(peakLocalScratch).toBeLessThanOrEqual(QUOTA_BYTES);
      expect(liveScratchBytes()).toBe(0);
      if (mode === "proactive-cap") expect(quotaRefusals).toBe(0);
      else expect(quotaRefusals).toBe(1);

      const pieceBytes = follower.orders
        .slice(mark)
        .filter((o) => o.channel === STANDBY_PIECE_ORDER)
        .reduce((sum, o) => {
          const data = (o.args as [{ data?: string }])[0]?.data ?? "";
          return sum + Buffer.from(data, "base64").length;
        }, 0);
      expect(pieceBytes).toBe(statSync(copyDb1).size + statSync(copyDb2).size);
      const blobsDir = join(follower.workDir, "standby", "blobs");
      expect(existsSync(blobsDir) ? readdirSync(blobsDir) : []).toEqual([]);
      stream.dispose();
    }
  });

  it("preserves settled() wait across log eviction into fullCopy for an already-following copy until resync or loss of reach, without blocking on a never-seeded copy", async () => {
    const home = createHome();
    let refuseAgy = false;
    const syncedFollower = createComputer("one");
    const neverSeeded = createComputer("two");
    const { stream, stagingDir, reach, synced } = createStream(
      home,
      [syncedFollower, neverSeeded],
      {
        dbDebounceMs: 2_000,
        dbMaxWaitMs: 60_000,
        backupDatabase: async (abs, dest) => {
          if (refuseAgy && abs === home.agyDbPath) {
            return { kind: "refused", transient: false, error: "ENOSPC: evicted resync" };
          }
          return backupDatabaseTo(abs, dest);
        },
      },
    );
    stream.start();
    // Follower "one" catches up; follower "two" stays unseeded (refused during initial fullCopy).
    stream.name(syncedFollower.id, true);
    await synced(syncedFollower.id);

    refuseAgy = true;
    stream.name(neverSeeded.id, true);
    await vi.waitFor(
      () => {
        expect(stream.view(neverSeeded.id)?.state).toBe("copying");
      },
      { timeout: 3_000, interval: 15 },
    );
    // A never-seeded copy does not block settled().
    await stream.settled();

    const evictPastAck = async (startId: number) => {
      // Queue agyDb refusal first, then commit > PIECE bytes of firstmate.db page deltas so
      // trim() evicts entries past follower "one"'s ack.
      home.agyDb
        .prepare("INSERT INTO turns (id, body) VALUES (?, ?)")
        .run(startId, `turn-${startId}`);
      utimesSync(
        home.agyDbPath,
        new Date(Date.now() + startId * 5_000),
        new Date(Date.now() + startId * 5_000),
      );
      await stream.rescan();
      stream.flush();
      const targetBytes =
        Math.max(statSync(join(home.userData, "firstmate.db")).size, PLACED_COPY_CHUNK_BYTES) +
        2 * 1024 * 1024;
      const chunkBytes = 260_000;
      const writes = Math.ceil(targetBytes / chunkBytes);
      const bigRow = `${startId}-`.repeat(Math.ceil(chunkBytes / 2));
      for (let i = 0; i < writes; i += 1) {
        home.db
          .prepare("INSERT OR REPLACE INTO items (id, text) VALUES (?, ?)")
          .run((i % 20) + 1, `${i}:${bigRow}`);
        stream.flush();
      }
    };

    // Subcase A: Eviction into fullCopy keeps settled() blocked across retries, then releases on resync.
    await evictPastAck(2);
    let settledA = false;
    const waitA = stream.settled().then(() => {
      settledA = true;
    });
    // Wake "one" so serve() hits `ack < oldest`, sets resyncing=true, and enters fullCopy().
    reach(syncedFollower.id, true);
    await vi.waitFor(
      () => {
        expect(stream.view(syncedFollower.id)?.state).toBe("copying");
      },
      { timeout: 3_000, interval: 15 },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settledA).toBe(false);

    refuseAgy = false;
    reach(syncedFollower.id, true);
    await waitA;
    expect(settledA).toBe(true);
    expect(readCopyTurns(syncedFollower).some((row) => row.id === 2)).toBe(true);
    const copyMain = new Database(
      join(syncedFollower.workDir, "standby", STANDBY_COPY, "firstmate.db"),
      { readonly: true },
    );
    try {
      const count = (copyMain.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n;
      expect(count).toBe(20);
    } finally {
      copyMain.close();
    }

    // Subcase B: Eviction into fullCopy keeps settled() blocked, then releases on genuine loss of reach.
    refuseAgy = true;
    await evictPastAck(3);
    let settledB = false;
    const waitB = stream.settled().then(() => {
      settledB = true;
    });
    reach(syncedFollower.id, true);
    await vi.waitFor(
      () => {
        expect(stream.view(syncedFollower.id)?.state).toBe("copying");
      },
      { timeout: 3_000, interval: 15 },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settledB).toBe(false);

    reach(syncedFollower.id, false);
    await waitB;
    expect(settledB).toBe(true);

    // Subcase C: Home-side fullCopy() scratch mkdir failure (EACCES) after log eviction keeps
    // settled() held across retries (never dropping resyncing), releasing only after catch-up.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      refuseAgy = false;
      reach(syncedFollower.id, true);
      await synced(syncedFollower.id);

      refuseAgy = true;
      await evictPastAck(4);
      // Now clear agyDb refusal and break home fullCopy() scratch mkdirSync instead.
      refuseAgy = false;
      const fullScratch = join(stagingDir, "full");
      mkdirSync(fullScratch, { recursive: true, mode: 0o700 });
      chmodSync(fullScratch, 0o500);
      try {
        let settledC = false;
        const waitC = stream.settled().then(() => {
          settledC = true;
        });
        reach(syncedFollower.id, true);
        await vi.waitFor(
          () => {
            expect(stream.view(syncedFollower.id)?.state).toBe("copying");
          },
          { timeout: 3_000, interval: 15 },
        );
        // Trigger a second retry while scratch mkdirSync still fails.
        await new Promise((resolve) => setTimeout(resolve, 100));
        reach(syncedFollower.id, true);
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(settledC).toBe(false);

        chmodSync(fullScratch, 0o700);
        reach(syncedFollower.id, true);
        await waitC;
        expect(settledC).toBe(true);
        expect(readCopyTurns(syncedFollower).some((row) => row.id === 4)).toBe(true);
      } finally {
        chmodSync(fullScratch, 0o700);
      }
    }
  });

  it("PathIndex bounds bulk deletions in SentIndex in O(subtree) time", () => {
    const index = new SentIndex();
    const known = (tag: string) => ({ size: tag.length, sha256: tag });
    for (let dir = 0; dir < 200; dir += 1) {
      for (let file = 0; file < 100; file += 1) {
        index.set(`crewmates/t${dir}/f${file}.txt`, known(`h-${dir}-${file}`));
      }
    }
    expect(index.size).toBe(20_000);

    const started = performance.now();
    const batch = new BatchSent();
    // 2,000 unrelated leaf deletions across kept folders.
    for (let dir = 1; dir <= 20; dir += 1) {
      for (let file = 0; file < 100; file += 1) {
        batch.markGone(`crewmates/t${dir}/f${file}.txt`);
      }
    }
    // Whole 100-file folder deletion followed by same-batch recreation.
    batch.markGone("crewmates/t0");
    expect(batch.known(index, "crewmates/t0/f42.txt")).toBeUndefined();
    batch.markSet("crewmates/t0/f42.txt", known("h-0-42"));
    expect(batch.known(index, "crewmates/t0/f42.txt")).toEqual(known("h-0-42"));
    expect(batch.known(index, "crewmates/t0/f43.txt")).toBeUndefined();

    const { sentVisited } = batch.applyTo(index);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(500);
    // Bounded by O(|deletions| + |matched subtree|), never O(|deletions| * |index|).
    expect(sentVisited).toBeLessThan(2_500);
    expect(index.size).toBe(20_000 - 2_000 - 100 + 1);
    expect(index.get("crewmates/t0/f42.txt")).toEqual(known("h-0-42"));
    expect(index.get("crewmates/t0/f43.txt")).toBeUndefined();
    expect(index.get("crewmates/t199/f99.txt")).toEqual(known("h-199-99"));
  });

  it("bounded lost-ack state check: A -> B with loss before/after apply followed by revert-to-A, same-B, or new-C converges keeper to home across all 9 orders", async () => {
    // Build three clean checkpointed SQLite snapshots (A, B, C) with distinct content.
    const snapDir = scratchDir("infinitary-standby-abc-");
    const makeSnap = (name: string, body: string) => {
      const path = join(snapDir, `${name}.db`);
      const db = new Database(path);
      db.pragma("journal_mode = DELETE");
      db.exec("CREATE TABLE turns (id INTEGER PRIMARY KEY, body TEXT)");
      db.prepare("INSERT INTO turns (id, body) VALUES (1, ?)").run(body);
      db.close();
      return path;
    };
    const snapA = makeSnap("A", "state-A");
    const snapB = makeSnap("B", "state-B");
    const snapC = makeSnap("C", "state-C");

    const losses = ["none", "before-apply", "after-apply"] as const;
    const nextStates = [
      { name: "revert-to-A", snap: snapA, expected: "state-A" },
      { name: "same-B", snap: snapB, expected: "state-B" },
      { name: "new-C", snap: snapC, expected: "state-C" },
    ] as const;

    let checked = 0;
    for (const loss of losses) {
      for (const next of nextStates) {
        const home = createHome();
        home.agyDb.close();
        rmSync(`${home.agyDbPath}-wal`, { force: true });
        rmSync(`${home.agyDbPath}-shm`, { force: true });
        copyFileSync(snapA, home.agyDbPath);

        const follower = createComputer(`f-${loss}-${next.name}`);
        const { stream, reach, synced } = createStream(home, [follower], {
          dbDebounceMs: 2_000,
          dbMaxWaitMs: 60_000,
        });
        stream.start();
        stream.name(follower.id, true);
        await synced(follower.id);
        expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "state-A" }]);

        // Transition A -> B under the chosen transport loss mode.
        if (loss === "before-apply") follower.failBeforeApply = true;
        if (loss === "after-apply") follower.loseApplyAnswer = true;
        copyFileSync(snapB, home.agyDbPath);
        utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
        await stream.rescan();
        stream.flush();
        if (loss !== "none") {
          await new Promise((resolve) => setTimeout(resolve, 60));
          reach(follower.id, true);
        }
        await synced(follower.id);
        expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "state-B" }]);

        // Now move home to nextState (including revert-to-A with exact same bytes/hash as cached A).
        copyFileSync(next.snap, home.agyDbPath);
        utimesSync(home.agyDbPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
        await stream.rescan();
        stream.flush();
        await stream.settled();
        expect(readCopyTurns(follower), `${loss} -> ${next.name}`).toEqual([
          { id: 1, body: next.expected },
        ]);
        stream.dispose();
        checked += 1;
      }
    }
    expect(checked).toBe(9);
  });
});
