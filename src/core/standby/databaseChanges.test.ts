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
import { COPY_WHERE_ORDER, copyOrders } from "@shared/standbyPeers";
import { PLACED_COPY_CHUNK_BYTES } from "@shared/work";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { encodeClaudeProjectDir } from "../claude/claudeTranscript";
import { DeviceOutOfReachError } from "../connection/connection";
import { createKeyIdentity } from "../devices/identity";
import { listRecordInTurns } from "../homeMove/record";
import {
  BatchSent,
  backupDatabaseTo,
  DatabaseDebounce,
  isConfirmedAbsent,
  OTHER_DB_DEBOUNCE_MS,
  OTHER_DB_MAX_WAIT_MS,
  PathIndex,
  SentIndex,
  SharedDatabaseBackups,
} from "./databaseChanges";
import {
  readStandbyState,
  readStandbyTransportState,
  STANDBY_COPY,
  STANDBY_UNSEALED,
  StandbyKeeper,
} from "./keeper";
import { StandbyPeers } from "./peers";
import { StandbyStream, type StandbyStreamHost } from "./stream";
import { readTakeOverAnswer, TakeOverHere, writeTakeOverAsk } from "./takeOver";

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
      | "speaksSealedProgress"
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
    speaksSealedProgress: overrides.speaksSealedProgress ?? (() => true),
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

  it("replicates non-SQLite .db files and lets unrelated pages updates progress during a persistent refusal while keeping settled held", async () => {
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

    // Persist refusal on agyDb while committing healthy file + firstmate.db pages.
    refuseAgy = true;
    const healthyRel = "crewmates/t1/healthy.txt";
    writeFileSync(join(home.userData, ...healthyRel.split("/")), "healthy-one");
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "stuck-turn");
    utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(1, "page-during-refusal");
    await stream.rescan();
    stream.flush();

    let settledDone = false;
    const waitSettled = stream.settled().then(() => {
      settledDone = true;
    });

    const copyMainDb = join(follower.workDir, "standby", STANDBY_COPY, "firstmate.db");
    const unsealedMainDb = join(follower.workDir, "standby", STANDBY_UNSEALED, "firstmate.db");
    const readItems = (dbPath: string) => {
      const db = new Database(dbPath, { readonly: true });
      try {
        return db.prepare("SELECT id, text FROM items ORDER BY id").all();
      } finally {
        db.close();
      }
    };

    // Wait until the refusal lands and healthy.txt + item 1 have been replicated (sealed or staged).
    const healthyCopy = join(follower.workDir, "standby", STANDBY_COPY, ...healthyRel.split("/"));
    const healthyStaged = join(
      follower.workDir,
      "standby",
      STANDBY_UNSEALED,
      ...healthyRel.split("/"),
    );
    await vi.waitFor(
      () => {
        expect(agyRefusals).toBeGreaterThanOrEqual(1);
        expect(existsSync(healthyStaged) || existsSync(healthyCopy)).toBe(true);
      },
      { timeout: 3_000, interval: 15 },
    );
    const sealedDuringRefusal = readStandbyState(follower.workDir);
    const sealedItemsDuringRefusal = readItems(copyMainDb);

    // A second pages commit ALSO progresses immediately into unsealed staging without touching
    // the sealed `copy/`, without re-sending healthy.txt, and while keeping settled() held.
    const markAfterFirst = follower.orders.length;
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(2, "page-after-refusal");
    stream.flush();
    await vi.waitFor(
      () => {
        expect(existsSync(unsealedMainDb)).toBe(true);
        expect(readItems(unsealedMainDb)).toEqual([
          { id: 1, text: "page-during-refusal" },
          { id: 2, text: "page-after-refusal" },
        ]);
      },
      { timeout: 3_000, interval: 15 },
    );
    expect(readItems(copyMainDb)).toEqual(sealedItemsDuringRefusal);
    expect(readStandbyState(follower.workDir)).toEqual(sealedDuringRefusal);
    expect(readStandbyTransportState(follower.workDir).appliedSeq).toBeGreaterThan(
      sealedDuringRefusal.seq,
    );
    expect(applyChangesOf(follower, markAfterFirst).some((c) => c.path === healthyRel)).toBe(false);
    expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);
    expect(stream.view(follower.id)?.state).toBe("catching-up");
    expect(settledDone).toBe(false);

    // Clearing the refusal promotes staged pages and healthy.txt into `copy/` and releases settled().
    refuseAgy = false;
    reach(follower.id, true);
    await waitSettled;
    expect(settledDone).toBe(true);
    expect(stream.view(follower.id)?.state).toBe("in-sync");
    expect(readItems(copyMainDb)).toEqual([
      { id: 1, text: "page-during-refusal" },
      { id: 2, text: "page-after-refusal" },
    ]);
    expect(readFileSync(healthyCopy, "utf8")).toBe("healthy-one");
    expect(existsSync(join(follower.workDir, "standby", STANDBY_UNSEALED))).toBe(false);
    expect(readCopyTurns(follower)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "stuck-turn" },
    ]);
  });

  it("PathIndex bounds bulk deletions across both SentIndex and refused paths, preserving unaffected refusals and later child refusals", () => {
    const index = new SentIndex();
    const refused = new PathIndex<string>();
    const known = (tag: string) => ({ size: tag.length, sha256: tag });
    for (let dir = 0; dir < 200; dir += 1) {
      for (let file = 0; file < 100; file += 1) {
        index.set(`crewmates/t${dir}/f${file}.txt`, known(`h-${dir}-${file}`));
      }
    }
    // 5,000 unrelated refused paths + 100 refused paths under deleted folder crewmates/t0.
    for (let dir = 0; dir < 50; dir += 1) {
      for (let file = 0; file < 100; file += 1) {
        refused.set(`crewmates/r${dir}/f${file}.db`, "ENOSPC");
      }
    }
    for (let file = 0; file < 100; file += 1) {
      refused.set(`crewmates/t0/f${file}.txt`, "EACCES");
    }
    expect(index.size).toBe(20_000);
    expect(refused.size).toBe(5_100);

    const started = performance.now();
    const batch = new BatchSent();
    // 2,000 unrelated leaf deletions across kept folders.
    for (let dir = 1; dir <= 20; dir += 1) {
      for (let file = 0; file < 100; file += 1) {
        batch.markGone(`crewmates/t${dir}/f${file}.txt`);
      }
    }
    // Whole 100-file folder deletion followed by same-batch recreation and a later child refusal.
    batch.markGone("crewmates/t0");
    expect(batch.known(index, "crewmates/t0/f42.txt")).toBeUndefined();
    batch.markSet("crewmates/t0/f42.txt", known("h-0-42"));
    batch.markRefused("crewmates/t0/f99.txt", "SQLITE_BUSY");
    expect(batch.known(index, "crewmates/t0/f42.txt")).toEqual(known("h-0-42"));
    expect(batch.known(index, "crewmates/t0/f43.txt")).toBeUndefined();
    const prediction = batch.predictRemainingRefused(refused);
    expect(prediction.remaining).toBe(true);
    expect(prediction.refusedVisited).toBeLessThan(2_500);
    expect(batch.hasRemainingRefused(refused)).toBe(true);

    const { sentVisited, refusedVisited } = batch.applyTo(index, refused);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(500);
    // Bounded by O(|deletions| + |matched subtree|) for both prediction and apply, never O(|deletions| * |refused|).
    expect(sentVisited).toBeLessThan(2_500);
    expect(refusedVisited).toBeLessThan(2_500);
    expect(index.size).toBe(20_000 - 2_000 - 100 + 1);
    expect(index.get("crewmates/t0/f42.txt")).toEqual(known("h-0-42"));
    expect(index.get("crewmates/t0/f43.txt")).toBeUndefined();
    expect(index.get("crewmates/t199/f99.txt")).toEqual(known("h-199-99"));
    // Unaffected refusals stay intact; old crewmates/t0/* refusals cleared while later f99 survived.
    expect(refused.size).toBe(5_001);
    expect(refused.get("crewmates/t0/f99.txt")).toBe("SQLITE_BUSY");
    expect(refused.get("crewmates/t0/f43.txt")).toBeUndefined();
    expect(refused.get("crewmates/r49/f99.db")).toBe("ENOSPC");
  });

  it("keeps sealed failover progress behind refused files during two-follower offline takeover and holds older keepers back", async () => {
    const home = createHome();
    let refuseAgy = false;
    const one = createComputer("one");
    const two = createComputer("two");
    const { stream, reach, synced } = createStream(home, [one, two], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
      speaksTakeOver: () => true,
      nameOf: (deviceId) => (deviceId === "one" ? "Mac mini" : "Mac Studio"),
      homeFacts: async () => ({
        name: "MacBook Pro",
        from: { userData: home.userData, homeDir: "/Users/captain" },
        projects: [],
        signIns: { providers: [], forges: [] },
        homeNumber: 1,
      }),
      backupDatabase: async (abs, dest) => {
        if (refuseAgy && abs === home.agyDbPath) {
          return { kind: "refused", transient: false, error: "ENOSPC: no space left on device" };
        }
        return backupDatabaseTo(abs, dest);
      },
    });
    stream.start();
    stream.name(one.id, true);
    stream.name(two.id, true);
    await Promise.all([synced(one.id), synced(two.id)]);
    await vi.waitFor(
      () => {
        expect(existsSync(join(one.workDir, "standby", "home.json"))).toBe(true);
        expect(existsSync(join(two.workDir, "standby", "home.json"))).toBe(true);
      },
      { timeout: 3_000, interval: 20 },
    );
    const sealedBefore = readStandbyState(two.workDir);

    // Follower one receives the newer conversation turn and seals; then it goes offline.
    reach(two.id, false);
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "saved-on-one");
    utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await stream.rescan();
    stream.flush();
    await synced(one.id);
    expect(readCopyTurns(one)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "saved-on-one" },
    ]);
    const oneSealed = readStandbyState(one.workDir);
    expect(oneSealed.seq).toBeGreaterThan(sealedBefore.seq);
    reach(one.id, false);

    // Follower two reconnects while c1.db refuses snapshot, then receives newer firstmate.db pages.
    refuseAgy = true;
    reach(two.id, true);
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(1, "page-on-two");
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(2, "page-two-on-two");
    stream.flush();

    const copyTwoMain = join(two.workDir, "standby", STANDBY_COPY, "firstmate.db");
    const unsealedTwoMain = join(two.workDir, "standby", STANDBY_UNSEALED, "firstmate.db");
    await vi.waitFor(
      () => {
        expect(existsSync(unsealedTwoMain)).toBe(true);
        const db = new Database(unsealedTwoMain, { readonly: true });
        try {
          expect(db.prepare("SELECT id FROM items ORDER BY id").all()).toEqual([
            { id: 1 },
            { id: 2 },
          ]);
        } finally {
          db.close();
        }
      },
      { timeout: 3_000, interval: 20 },
    );
    // Sealed `copy/firstmate.db` stayed untouched while unsealed pages staged separately.
    const sealedDb = new Database(copyTwoMain, { readonly: true });
    try {
      expect(sealedDb.prepare("SELECT id FROM items ORDER BY id").all()).toEqual([]);
    } finally {
      sealedDb.close();
    }

    // Transport progressed past oneSealed.seq, but sealed failover state stayed at sealedBefore.seq.
    const twoSealed = readStandbyState(two.workDir);
    const twoTransport = readStandbyTransportState(two.workDir);
    expect(twoSealed).toEqual(sealedBefore);
    expect(twoSealed.seq).toBeLessThan(oneSealed.seq);
    expect(twoTransport.appliedSeq).toBeGreaterThan(oneSealed.seq);
    stream.dispose();

    // Verify offline failover selection through real StandbyPeers + TakeOverHere.
    const keyOne = createKeyIdentity("Mac mini");
    const keyTwo = createKeyIdentity("Mac Studio");
    const peersOne = new StandbyPeers({
      workDir: one.workDir,
      own: { deviceId: "one", key: keyOne.key, cert: keyOne.cert },
      hosts: () => [],
      port: 0,
      homeNumber: () => 1,
      log: () => {},
    });
    const peersTwo = new StandbyPeers({
      workDir: two.workDir,
      own: { deviceId: "two", key: keyTwo.key, cert: keyTwo.cert },
      hosts: () => [],
      port: 0,
      homeNumber: () => 1,
      log: () => {},
    });
    closers.push(() => {
      peersOne.stop();
      peersTwo.stop();
    });

    const whereTwo = copyOrders[COPY_WHERE_ORDER].response.parse(
      await peersTwo.answerCopy(COPY_WHERE_ORDER, []),
    );
    expect(whereTwo.seq).toBe(sealedBefore.seq);

    const runTakeOver = async (
      target: Computer,
      targetName: string,
      peer?: { id: string; name: string; peers: StandbyPeers },
    ) => {
      const filesDir = scratchDir(`infinitary-standby-to-${target.id}-`);
      const askId = `00000000-0000-4000-8000-${String(Date.now()).slice(-12).padStart(12, "0")}`;
      const here = new TakeOverHere({
        workDir: target.workDir,
        own: async () => ({ deviceId: target.id, name: targetName }),
        homeNumber: () => 1,
        inReach: () => false,
        firstMateHere: async () => false,
        filesOf: (move) => join(filesDir, move, "files"),
        arrive: async () => ({ addresses: ["127.0.0.1:7443"] }),
        started: () => {},
        ...(peer
          ? {
              copies: {
                inReach: () => [{ deviceId: peer.id, name: peer.name, gathers: true }],
                ask: async (_deviceId, channel, args) =>
                  JSON.parse(
                    JSON.stringify(
                      await peer.peers.answerCopy(channel, JSON.parse(JSON.stringify(args))),
                    ),
                  ),
              },
            }
          : {}),
        log: () => {},
      });
      closers.push(() => here.dispose());
      writeTakeOverAsk(target.workDir, { version: 1, id: askId, at: Date.now() });
      here.start();
      await vi.waitFor(
        () => {
          const answer = readTakeOverAnswer(target.workDir);
          expect(answer?.id).toBe(askId);
          expect(answer?.state).toBe("started");
        },
        { timeout: 4_000, interval: 20 },
      );
      here.dispose();
      const laid = join(filesDir, askId, "files");
      const db = new Database(join(laid, ...AGY_REL.split("/")), { readonly: true });
      try {
        return db.prepare("SELECT id, body FROM turns ORDER BY id").all();
      } finally {
        db.close();
      }
    };

    // 1. Follower one taking over with follower two in reach keeps one's newer conversation.
    expect(
      await runTakeOver(one, "Mac mini", { id: "two", name: "Mac Studio", peers: peersTwo }),
    ).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "saved-on-one" },
    ]);
    // 2. Follower two taking over with follower one in reach imports one's newer sealed copy.
    expect(
      await runTakeOver(two, "Mac Studio", { id: "one", name: "Mac mini", peers: peersOne }),
    ).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "saved-on-one" },
    ]);
    // 3. Follower two taking over alone retains a usable sealed candidate with its last valid conversation.
    expect(await runTakeOver(two, "Mac Studio")).toEqual([{ id: 1, body: "initial" }]);

    // 4. An older keeper (`speaksSealedProgress: false`) never advances state.seq past a refused file.
    let refuseOlder = false;
    const older = createComputer("older");
    const olderRun = createStream(home, [older], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
      speaksSealedProgress: () => false,
      backupDatabase: async (abs, dest) => {
        if (refuseOlder && abs === home.agyDbPath) {
          return { kind: "refused", transient: false, error: "ENOSPC" };
        }
        return backupDatabaseTo(abs, dest);
      },
    });
    olderRun.stream.start();
    olderRun.stream.name(older.id, true);
    await olderRun.synced(older.id);
    const olderSealed = readStandbyState(older.workDir);
    refuseOlder = true;
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(3, "older-refused");
    utimesSync(home.agyDbPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
    await olderRun.stream.rescan();
    olderRun.stream.flush();
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(3, "after-older-refusal");
    olderRun.stream.flush();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(readStandbyState(older.workDir)).toEqual(olderSealed);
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

  it("resolves a refused file replaced by a directory without spinning the main thread so later pages arrive", async () => {
    const home = createHome();
    let refuseAgy = false;
    const follower = createComputer("mini");
    const { stream, reach, synced } = createStream(home, [follower], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
      backupDatabase: async (abs, dest) => {
        if (refuseAgy && abs === home.agyDbPath) {
          return { kind: "refused", transient: false, error: "ENOSPC" };
        }
        return backupDatabaseTo(abs, dest);
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);

    refuseAgy = true;
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "will-become-dir");
    utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await stream.rescan();
    stream.flush();
    await vi.waitFor(
      () => {
        expect(stream.view(follower.id)?.state).toBe("catching-up");
      },
      { timeout: 3_000, interval: 20 },
    );

    // Replace the refused file with a directory holding a child file.
    home.agyDb.close();
    rmSync(home.agyDbPath, { force: true });
    rmSync(`${home.agyDbPath}-wal`, { force: true });
    rmSync(`${home.agyDbPath}-shm`, { force: true });
    mkdirSync(home.agyDbPath, { recursive: true });
    writeFileSync(join(home.agyDbPath, "inside.txt"), "reborn-as-folder\n");

    // Wake the retry and commit a later pages update: the loop must resolve cleanly with no spin.
    reach(follower.id, true);
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(99, "pages-after-dir-swap");
    stream.flush();
    await stream.settled();

    const copyMain = join(follower.workDir, "standby", STANDBY_COPY, "firstmate.db");
    const db = new Database(copyMain, { readonly: true });
    try {
      expect(db.prepare("SELECT id, text FROM items ORDER BY id").all()).toEqual([
        { id: 99, text: "pages-after-dir-swap" },
      ]);
    } finally {
      db.close();
    }
    const copyInside = join(
      follower.workDir,
      "standby",
      STANDBY_COPY,
      ...AGY_REL.split("/"),
      "inside.txt",
    );
    await vi.waitFor(
      () => {
        expect(existsSync(copyInside)).toBe(true);
        expect(readFileSync(copyInside, "utf8")).toBe("reborn-as-folder\n");
      },
      { timeout: 3_000, interval: 25 },
    );
  });

  it("preserves sealed files through destructive partial applies (parent gone + child refusal) across peer selection, sole takeover, and lost answers", async () => {
    for (const loseAnswer of [false, true]) {
      const home = createHome();
      const parentRel = "crewmates/t2";
      const childRel = `${parentRel}/child.db`;
      const helperRel = "crewmates/t1/trigger.db";
      const parentAbs = join(home.userData, ...parentRel.split("/"));
      const childAbs = join(home.userData, ...childRel.split("/"));
      const helperAbs = join(home.userData, ...helperRel.split("/"));
      mkdirSync(parentAbs, { recursive: true });

      const makeSqlite = (path: string, body: string) => {
        rmSync(path, { force: true });
        const db = new Database(path);
        db.pragma("journal_mode = DELETE");
        db.exec("CREATE TABLE turns (id INTEGER PRIMARY KEY, body TEXT)");
        db.prepare("INSERT INTO turns (id, body) VALUES (1, ?)").run(body);
        db.close();
      };
      makeSqlite(childAbs, "before-delete");
      makeSqlite(helperAbs, "helper-1");

      let recreateOnHelper = false;
      let refuseChild = false;
      const follower = createComputer(loseAnswer ? "mini-lost" : "mini-ok");
      const olderPeer = createComputer(loseAnswer ? "peer-lost" : "peer-ok");
      const { stream, reach, synced } = createStream(home, [follower, olderPeer], {
        dbDebounceMs: 2_000,
        dbMaxWaitMs: 60_000,
        speaksTakeOver: () => true,
        nameOf: (deviceId) => (deviceId === follower.id ? "Mac mini" : "Mac Studio"),
        homeFacts: async () => ({
          name: "MacBook Pro",
          from: { userData: home.userData, homeDir: "/Users/captain" },
          projects: [],
          signIns: { providers: [], forges: [] },
          homeNumber: 1,
        }),
        backupDatabase: async (abs, dest) => {
          if (recreateOnHelper && abs === helperAbs) {
            recreateOnHelper = false;
            mkdirSync(parentAbs, { recursive: true });
            makeSqlite(childAbs, "recreated-after-gone");
          }
          if (refuseChild && abs === childAbs) {
            return { kind: "refused", transient: false, error: "ENOSPC" };
          }
          return backupDatabaseTo(abs, dest);
        },
      });
      stream.start();
      stream.name(follower.id, true);
      stream.name(olderPeer.id, true);
      await Promise.all([synced(follower.id), synced(olderPeer.id)]);
      await vi.waitFor(
        () => {
          expect(existsSync(join(follower.workDir, "standby", "home.json"))).toBe(true);
          expect(existsSync(join(olderPeer.workDir, "standby", "home.json"))).toBe(true);
        },
        { timeout: 3_000, interval: 20 },
      );

      // olderPeer stops first; follower seals one unrelated change so follower's sealed seq outranks olderPeer.
      reach(olderPeer.id, false);
      home.db
        .prepare("INSERT INTO items (id, text) VALUES (?, ?)")
        .run(1, "sealed-only-on-follower");
      stream.flush();
      await synced(follower.id);
      const followerSealed = readStandbyState(follower.workDir);
      const peerSealed = readStandbyState(olderPeer.workDir);
      expect(followerSealed.seq).toBeGreaterThan(peerSealed.seq);

      const copyChild = join(follower.workDir, "standby", STANDBY_COPY, ...childRel.split("/"));
      expect(existsSync(copyChild)).toBe(true);

      // Pause delivery so one batch holds: (1) parent gone, (2) helper that recreates child, (3) child touch.
      reach(follower.id, false);
      await vi.waitFor(
        () => {
          expect(stream.view(follower.id)?.state).toBe("away");
        },
        { timeout: 3_000, interval: 15 },
      );

      // Step 1: Rename parent out so fs.watch queues `crewmates/t2` (parent gone) first in the batch.
      const parkedParent = join(scratchDir("infinitary-standby-parked-"), "t2");
      renameSync(parentAbs, parkedParent);
      await new Promise((resolve) => setTimeout(resolve, 120));
      stream.flush();

      // Step 2: Update `t1/trigger.db` and drain its debounced watch touch BEFORE rescanning so
      // `t1/trigger.db` is always queued strictly ahead of missing `t2/child.db`, independent of readdir order.
      makeSqlite(helperAbs, "helper-2");
      utimesSync(helperAbs, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      await new Promise((resolve) => setTimeout(resolve, 80));
      stream.flush();

      // Step 3: Rescan now queues missing `t2/child.db` strictly after `t1/trigger.db`.
      await stream.rescan();
      stream.flush();

      const mark = follower.orders.length;
      recreateOnHelper = true;
      refuseChild = true;
      if (loseAnswer) follower.loseApplyAnswer = true;
      reach(follower.id, true);

      await vi.waitFor(
        () => {
          expect(existsSync(childAbs)).toBe(true);
          expect(
            applyChangesOf(follower, mark).some(
              (change) => change.kind === "gone" && change.path === parentRel,
            ),
          ).toBe(true);
          expect(readStandbyTransportState(follower.workDir).appliedSeq).toBeGreaterThan(
            followerSealed.seq,
          );
        },
        { timeout: 4_000, interval: 20 },
      );
      if (loseAnswer) {
        // Reconnect immediately after the lost apply answer; refusal must still hold settled().
        await new Promise((resolve) => setTimeout(resolve, 40));
        reach(follower.id, true);
        await vi.waitFor(
          () => {
            expect(stream.view(follower.id)?.state).toBe("catching-up");
          },
          { timeout: 3_000, interval: 20 },
        );
      } else {
        expect(stream.view(follower.id)?.state).toBe("catching-up");
      }

      // Destructive unsealed `gone(parent)` left the sealed `copy/crewmates/t2/child.db` recoverable.
      expect(readStandbyState(follower.workDir)).toEqual(followerSealed);
      expect(existsSync(copyChild)).toBe(true);

      // Verify both real peer selection (olderPeer picking outranking follower) and sole-keeper takeover
      // recover the intact sealed `child.db` ("before-delete"), never an erased tree.
      const keyFollower = createKeyIdentity("Mac mini");
      const peersFollower = new StandbyPeers({
        workDir: follower.workDir,
        own: { deviceId: follower.id, key: keyFollower.key, cert: keyFollower.cert },
        hosts: () => [],
        port: 0,
        homeNumber: () => 1,
        log: () => {},
      });
      closers.push(() => peersFollower.stop());

      const runChildTakeOver = async (
        target: Computer,
        targetName: string,
        peer?: { id: string; name: string; peers: StandbyPeers },
      ) => {
        const filesDir = scratchDir(`infinitary-standby-destr-${target.id}-`);
        const askId = `00000000-0000-4000-8000-${String(Date.now() + (peer ? 1 : 2))
          .slice(-12)
          .padStart(12, "0")}`;
        const here = new TakeOverHere({
          workDir: target.workDir,
          own: async () => ({ deviceId: target.id, name: targetName }),
          homeNumber: () => 1,
          inReach: () => false,
          firstMateHere: async () => false,
          filesOf: (move) => join(filesDir, move, "files"),
          arrive: async () => ({ addresses: ["127.0.0.1:7443"] }),
          started: () => {},
          ...(peer
            ? {
                copies: {
                  inReach: () => [{ deviceId: peer.id, name: peer.name, gathers: true }],
                  ask: async (_deviceId, channel, args) =>
                    JSON.parse(
                      JSON.stringify(
                        await peer.peers.answerCopy(channel, JSON.parse(JSON.stringify(args))),
                      ),
                    ),
                },
              }
            : {}),
          log: () => {},
        });
        closers.push(() => here.dispose());
        writeTakeOverAsk(target.workDir, { version: 1, id: askId, at: Date.now() });
        here.start();
        await vi.waitFor(
          () => {
            const answer = readTakeOverAnswer(target.workDir);
            expect(answer?.id).toBe(askId);
            expect(answer?.state).toBe("started");
          },
          { timeout: 4_000, interval: 20 },
        );
        here.dispose();
        const laid = join(filesDir, askId, "files");
        const childDb = new Database(join(laid, ...childRel.split("/")), { readonly: true });
        const mainDb = new Database(join(laid, "firstmate.db"), { readonly: true });
        try {
          return {
            turns: childDb.prepare("SELECT id, body FROM turns ORDER BY id").all(),
            items: mainDb.prepare("SELECT id, text FROM items ORDER BY id").all(),
          };
        } finally {
          childDb.close();
          mainDb.close();
        }
      };

      // 1. Peer selection: olderPeer brings in outranking follower's sealed copy and gets intact child.db + item 1.
      expect(
        await runChildTakeOver(olderPeer, "Mac Studio", {
          id: follower.id,
          name: "Mac mini",
          peers: peersFollower,
        }),
      ).toEqual({
        turns: [{ id: 1, body: "before-delete" }],
        items: [{ id: 1, text: "sealed-only-on-follower" }],
      });
      // 2. Sole-keeper takeover: follower alone recovers intact child.db + item 1.
      expect(await runChildTakeOver(follower, "Mac mini")).toEqual({
        turns: [{ id: 1, body: "before-delete" }],
        items: [{ id: 1, text: "sealed-only-on-follower" }],
      });
      peersFollower.stop();

      let settledDone = false;
      const waitSettled = stream.settled().then(() => {
        settledDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(existsSync(copyChild)).toBe(true);
      expect(settledDone).toBe(false);

      // Once the refusal clears, retry replicates the recreated child, promotes unsealed staging, and releases settled().
      refuseChild = false;
      reach(follower.id, true);
      await waitSettled;
      expect(settledDone).toBe(true);
      expect(existsSync(copyChild)).toBe(true);
      expect(existsSync(join(follower.workDir, "standby", STANDBY_UNSEALED))).toBe(false);
      const db = new Database(copyChild, { readonly: true });
      try {
        expect(db.prepare("SELECT id, body FROM turns ORDER BY id").all()).toEqual([
          { id: 1, body: "recreated-after-gone" },
        ]);
      } finally {
        db.close();
      }
      stream.dispose();
    }
  });

  it("never seals past a coalesced touch deferred across a wire-byte cutoff on newer or older keepers when a better peer holds X", async () => {
    for (const tracksSealed of [true, false]) {
      const home = createHome();
      const padA = join(home.userData, "crewmates", "t1", "pad-a.bin");
      const padB = join(home.userData, "crewmates", "t1", "pad-b.bin");
      // Each file is just under half a piece of raw bytes so it crosses inline as base64 (> 0.5 piece each, > 1 piece combined).
      const halfRaw = Math.floor(PLACED_COPY_CHUNK_BYTES * 0.45);
      const peer = createComputer(`peer-${tracksSealed ? "new" : "old"}`);
      const target = createComputer(`target-${tracksSealed ? "new" : "old"}`);
      let refuseX = false;
      let xRefusals = 0;
      const { stream, reach, synced } = createStream(home, [peer, target], {
        dbDebounceMs: 2_000,
        dbMaxWaitMs: 60_000,
        speaksSealedProgress: (deviceId) => (deviceId === target.id ? tracksSealed : true),
        speaksTakeOver: () => true,
        nameOf: (deviceId) => (deviceId === peer.id ? "Mac mini" : "Mac Studio"),
        homeFacts: async () => ({
          name: "MacBook Pro",
          from: { userData: home.userData, homeDir: "/Users/captain" },
          projects: [],
          signIns: { providers: [], forges: [] },
          homeNumber: 1,
        }),
        backupDatabase: async (abs, dest) => {
          if (refuseX && abs === home.agyDbPath) {
            xRefusals += 1;
            return { kind: "refused", transient: false, error: "ENOSPC" };
          }
          return backupDatabaseTo(abs, dest);
        },
      });
      stream.start();
      stream.name(peer.id, true);
      stream.name(target.id, true);
      await Promise.all([synced(peer.id), synced(target.id)]);
      await stream.settled();
      await vi.waitFor(
        () => {
          expect(existsSync(join(peer.workDir, "standby", "home.json"))).toBe(true);
          expect(existsSync(join(target.workDir, "standby", "home.json"))).toBe(true);
        },
        { timeout: 3_000, interval: 20 },
      );
      const targetInitialSealed = readStandbyState(target.workDir);

      // Pause target, wait until it is away, then update X and let peer seal X before peer goes offline.
      reach(target.id, false);
      await vi.waitFor(
        () => {
          expect(stream.view(target.id)?.state).toBe("away");
        },
        { timeout: 3_000, interval: 15 },
      );
      home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "saved-on-peer-x");
      utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      await stream.rescan();
      stream.flush();
      await synced(peer.id);
      const peerSealed = readStandbyState(peer.workDir);
      expect(peerSealed.seq).toBeGreaterThan(targetInitialSealed.seq);
      reach(peer.id, false);
      await vi.waitFor(
        () => {
          expect(stream.view(peer.id)?.state).toBe("away");
        },
        { timeout: 3_000, interval: 15 },
      );

      // Queue two near-half-piece independent files, then a second touch of X, all while target is away:
      // target's queued batch is [touch(X), touch(pad-a), touch(pad-b), touch(X)].
      writeFileSync(padA, Buffer.alloc(halfRaw, 0x41));
      writeFileSync(padB, Buffer.alloc(halfRaw, 0x42));
      await stream.rescan();
      stream.flush();
      home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(3, "later-x");
      utimesSync(home.agyDbPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
      await stream.rescan();
      stream.flush();

      // Now X refuses when target reconnects.
      refuseX = true;
      reach(target.id, true);
      await vi.waitFor(() => expect(xRefusals).toBeGreaterThanOrEqual(1), {
        timeout: 4_000,
        interval: 20,
      });
      await new Promise((resolve) => setTimeout(resolve, 150));

      // Neither a newer keeper nor an older keeper sealed past the first X touch:
      // sealed seq stays strictly below peerSealed (which holds X), sealed copy still holds only initial X,
      // and neither pad file was sealed ahead of refused X.
      const targetSealed = readStandbyState(target.workDir);
      expect(targetSealed.seq).toBeLessThan(peerSealed.seq);
      expect(readCopyTurns(target)).toEqual([{ id: 1, body: "initial" }]);
      expect(
        existsSync(join(target.workDir, "standby", STANDBY_COPY, "crewmates", "t1", "pad-a.bin")),
      ).toBe(false);
      expect(
        existsSync(join(target.workDir, "standby", STANDBY_COPY, "crewmates", "t1", "pad-b.bin")),
      ).toBe(false);

      // Real peer selection: taking over from target with peer in reach picks peer and recovers X.
      const keyPeer = createKeyIdentity("Mac mini");
      const peersPeer = new StandbyPeers({
        workDir: peer.workDir,
        own: { deviceId: peer.id, key: keyPeer.key, cert: keyPeer.cert },
        hosts: () => [],
        port: 0,
        homeNumber: () => 1,
        log: () => {},
      });
      closers.push(() => peersPeer.stop());
      const filesDir = scratchDir(`infinitary-standby-cut-${tracksSealed ? "new" : "old"}-`);
      const askId = `00000000-0000-4000-8000-${String(Date.now() + (tracksSealed ? 3 : 4))
        .slice(-12)
        .padStart(12, "0")}`;
      const here = new TakeOverHere({
        workDir: target.workDir,
        own: async () => ({ deviceId: target.id, name: "Mac Studio" }),
        homeNumber: () => 1,
        inReach: () => false,
        firstMateHere: async () => false,
        filesOf: (move) => join(filesDir, move, "files"),
        arrive: async () => ({ addresses: ["127.0.0.1:7443"] }),
        started: () => {},
        copies: {
          inReach: () => [{ deviceId: peer.id, name: "Mac mini", gathers: true }],
          ask: async (_deviceId, channel, args) =>
            JSON.parse(
              JSON.stringify(await peersPeer.answerCopy(channel, JSON.parse(JSON.stringify(args)))),
            ),
        },
        log: () => {},
      });
      closers.push(() => here.dispose());
      writeTakeOverAsk(target.workDir, { version: 1, id: askId, at: Date.now() });
      here.start();
      await vi.waitFor(
        () => {
          const answer = readTakeOverAnswer(target.workDir);
          expect(answer?.id).toBe(askId);
          expect(answer?.state).toBe("started");
        },
        { timeout: 4_000, interval: 20 },
      );
      here.dispose();
      peersPeer.stop();
      const laidDb = new Database(join(filesDir, askId, "files", ...AGY_REL.split("/")), {
        readonly: true,
      });
      try {
        expect(laidDb.prepare("SELECT id, body FROM turns ORDER BY id").all()).toEqual([
          { id: 1, body: "initial" },
          { id: 2, body: "saved-on-peer-x" },
        ]);
      } finally {
        laidDb.close();
      }

      // Clearing the refusal lets target catch up and seal with both pad files and later X.
      refuseX = false;
      reach(target.id, true);
      await synced(target.id);
      expect(readCopyTurns(target)).toEqual([
        { id: 1, body: "initial" },
        { id: 2, body: "saved-on-peer-x" },
        { id: 3, body: "later-x" },
      ]);
      expect(
        statSync(join(target.workDir, "standby", STANDBY_COPY, "crewmates", "t1", "pad-a.bin"))
          .size,
      ).toBe(halfRaw);
      expect(
        statSync(join(target.workDir, "standby", STANDBY_COPY, "crewmates", "t1", "pad-b.bin"))
          .size,
      ).toBe(halfRaw);
      stream.dispose();
    }
  });

  it("treats file-to-directory replacement distinctly from recursive deletion, keeping a child replicated before retry normally and after a lost reply", async () => {
    for (const loseChildReply of [false, true]) {
      const home = createHome();
      const swapRel = "crewmates/t1/swap.db";
      const childRel = `${swapRel}/child.txt`;
      const swapAbs = join(home.userData, ...swapRel.split("/"));
      const childAbs = join(home.userData, ...childRel.split("/"));
      let refuseSwap = false;
      let swapRefusals = 0;
      const follower = createComputer(loseChildReply ? "dir-lost" : "dir-ok");
      const { stream, reach, synced } = createStream(home, [follower], {
        dbDebounceMs: 2_000,
        dbMaxWaitMs: 60_000,
        backupDatabase: async (abs, dest) => {
          if (refuseSwap && abs === swapAbs) {
            swapRefusals += 1;
            return { kind: "refused", transient: false, error: "ENOSPC" };
          }
          return backupDatabaseTo(abs, dest);
        },
      });
      stream.start();
      stream.name(follower.id, true);
      await synced(follower.id);

      // 1. Refuse a brand-new file on its first snapshot so the keeper has no entry for swapRel.
      refuseSwap = true;
      const swapDb = new Database(swapAbs);
      swapDb.pragma("journal_mode = DELETE");
      swapDb.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
      swapDb.close();
      await stream.rescan();
      stream.flush();
      await vi.waitFor(
        () => {
          expect(swapRefusals).toBeGreaterThanOrEqual(1);
          expect(stream.view(follower.id)?.state).toBe("catching-up");
        },
        { timeout: 3_000, interval: 20 },
      );

      // 2. Replace the refused file with a directory and replicate its plain child BEFORE retry fires.
      const mark = follower.orders.length;
      rmSync(swapAbs, { force: true });
      mkdirSync(swapAbs, { recursive: true });
      writeFileSync(childAbs, "replicated-before-retry\n");
      if (loseChildReply) follower.loseApplyAnswer = true;
      await stream.rescan();
      stream.flush();

      const stagedChild = join(
        follower.workDir,
        "standby",
        STANDBY_UNSEALED,
        ...childRel.split("/"),
      );
      const copyChild = join(follower.workDir, "standby", STANDBY_COPY, ...childRel.split("/"));
      await vi.waitFor(
        () => {
          expect(
            applyChangesOf(follower, mark).some(
              (change) => change.kind === "file" && change.path === childRel,
            ),
          ).toBe(true);
          expect(existsSync(stagedChild)).toBe(true);
          expect(readFileSync(stagedChild, "utf8")).toBe("replicated-before-retry\n");
        },
        { timeout: 4_000, interval: 20 },
      );

      // 3. Trigger the refusal retry: must NEVER emit recursive `gone(swapRel)` and must settle with exact child bytes.
      reach(follower.id, true);
      await stream.settled();
      expect(
        applyChangesOf(follower, mark).some(
          (change) => change.kind === "gone" && change.path === swapRel,
        ),
      ).toBe(false);
      expect(stream.view(follower.id)?.state).toBe("in-sync");
      expect(existsSync(copyChild)).toBe(true);
      expect(readFileSync(copyChild, "utf8")).toBe("replicated-before-retry\n");
      expect(existsSync(join(follower.workDir, "standby", STANDBY_UNSEALED))).toBe(false);
      stream.dispose();
    }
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
