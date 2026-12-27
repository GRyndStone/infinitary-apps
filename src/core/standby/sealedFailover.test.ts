import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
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
import { backupDatabaseTo, OTHER_DB_DEBOUNCE_MS, OTHER_DB_MAX_WAIT_MS } from "./databaseChanges";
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

const AGY_REL = "crewmates/t1/sessions/antigravity/antigravity-cli/conversations/c1.db";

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
  const userData = scratchDir("infinitary-standby-failover-home-");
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
  const workDir = scratchDir(`infinitary-standby-failover-${id}-`);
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
  const stagingDir = join(scratchDir("infinitary-standby-failover-staging-"), "standby-stream");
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
  const copyPath = join(computer.workDir, "standby", STANDBY_COPY, ...AGY_REL.split("/"));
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

describe("StandbyStream sealed failover, strict Claude walk, wire-byte cutoff, and file-to-dir reconciliation", () => {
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

  it("never seals past a coalesced touch deferred across a wire-byte cutoff on newer or older keepers and never re-backs-up or re-sends healthy multi-piece DBs on narrowing", async () => {
    for (const tracksSealed of [true, false]) {
      const home = createHome();
      const healthyRel = "crewmates/t1/healthy-multi.db";
      const healthyPath = join(home.userData, ...healthyRel.split("/"));
      const healthyDb = new Database(healthyPath);
      closers.push(() => {
        try {
          healthyDb.close();
        } catch {}
      });
      healthyDb.pragma("journal_mode = DELETE");
      healthyDb.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, body TEXT)");
      healthyDb.prepare("INSERT INTO blobs (id, body) VALUES (1, ?)").run("seed");

      const padA = join(home.userData, "crewmates", "t1", "pad-a.bin");
      const padB = join(home.userData, "crewmates", "t1", "pad-b.bin");
      // Each file is just under half a piece of raw bytes so it crosses inline as base64 (> 0.5 piece each, > 1 piece combined).
      const halfRaw = Math.floor(PLACED_COPY_CHUNK_BYTES * 0.45);
      const peer = createComputer(`peer-${tracksSealed ? "new" : "old"}`);
      const target = createComputer(`target-${tracksSealed ? "new" : "old"}`);
      let refuseX = false;
      let xRefusals = 0;
      let countHealthy = false;
      let healthyBackups = 0;
      let healthyStagedBytes = 0;
      let lastHealthySize = 0;
      let lastHealthySha = "";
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
          const result = await backupDatabaseTo(abs, dest);
          if (countHealthy && abs === healthyPath && result.kind === "ok") {
            healthyBackups += 1;
            healthyStagedBytes += result.size;
            lastHealthySize = result.size;
            lastHealthySha = result.sha256;
          }
          return result;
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

      // Pause target, wait until it is away, then grow healthy-multi.db past PIECE/2 (~650 KiB so it crosses as a blob)
      // ahead of X, let peer seal both, then pause peer.
      reach(target.id, false);
      await vi.waitFor(
        () => {
          expect(stream.view(target.id)?.state).toBe("away");
        },
        { timeout: 3_000, interval: 15 },
      );
      const insertBlob = healthyDb.prepare("INSERT INTO blobs (id, body) VALUES (?, ?)");
      for (let i = 2; i <= 145; i += 1) {
        insertBlob.run(i, `row-${i}-${"h".repeat(36_000)}`);
      }
      utimesSync(healthyPath, new Date(Date.now() + 4_000), new Date(Date.now() + 4_000));
      await stream.rescan();
      stream.flush();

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
      // target's queued batch is [touch(healthy.db), touch(X), touch(pad-a), touch(pad-b), touch(X)].
      writeFileSync(padA, Buffer.alloc(halfRaw, 0x41));
      writeFileSync(padB, Buffer.alloc(halfRaw, 0x42));
      await stream.rescan();
      stream.flush();
      home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(3, "later-x");
      utimesSync(home.agyDbPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
      await stream.rescan();
      stream.flush();

      // Now X refuses when target reconnects; measure healthy.db backups, staged bytes, and blob wire sends.
      const orderMark = target.orders.length;
      countHealthy = true;
      refuseX = true;
      reach(target.id, true);
      await vi.waitFor(() => expect(xRefusals).toBeGreaterThanOrEqual(1), {
        timeout: 4_000,
        interval: 20,
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      countHealthy = false;

      // Narrowing reused healthy.db's first-pass multi-piece snapshot and blob without re-backing-up or re-sending pieces.
      expect(lastHealthySize).toBeGreaterThan(PLACED_COPY_CHUNK_BYTES);
      expect(healthyBackups).toBe(1);
      expect(healthyStagedBytes).toBe(lastHealthySize);
      const healthyPieces = target.orders
        .slice(orderMark)
        .filter((o) => {
          if (o.channel !== STANDBY_PIECE_ORDER) return false;
          const [piece] = o.args as [{ sha256: string; data: string }];
          return piece.sha256 === lastHealthySha;
        })
        .map((o) => (o.args as [{ sha256: string; data: string }])[0]);
      const expectedPieces = Math.ceil(lastHealthySize / PLACED_COPY_CHUNK_BYTES);
      expect(expectedPieces).toBeGreaterThanOrEqual(2);
      expect(healthyPieces).toHaveLength(expectedPieces);
      const healthyWireBytes = healthyPieces.reduce(
        (sum, piece) => sum + Buffer.from(piece.data, "base64").length,
        0,
      );
      expect(healthyWireBytes).toBe(lastHealthySize);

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

  it("reconciles a child behind a staged regular-file ancestor replaced by a directory via watch/look while keeping unrelated firstmate.db pages flowing and sealed copy recoverable", async () => {
    const home = createHome();
    const ancestorRel = "crewmates/t1/staged-swap";
    const childRel = `${ancestorRel}/child.txt`;
    const child2Rel = `${ancestorRel}/child2.txt`;
    const otherStagedRel = "crewmates/t1/other-staged.txt";
    const ancestorAbs = join(home.userData, ...ancestorRel.split("/"));
    const childAbs = join(home.userData, ...childRel.split("/"));
    const child2Abs = join(home.userData, ...child2Rel.split("/"));
    const otherStagedAbs = join(home.userData, ...otherStagedRel.split("/"));
    let refuseAgy = false;
    const follower = createComputer("staged-dir-swap");
    const { stream, reach, synced } = createStream(home, [follower], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
      speaksTakeOver: () => true,
      nameOf: () => "Mac mini",
      homeFacts: async () => ({
        name: "MacBook Pro",
        from: { userData: home.userData, homeDir: "/Users/captain" },
        projects: [],
        signIns: { providers: [], forges: [] },
        homeNumber: 1,
      }),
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
    await vi.waitFor(
      () => {
        expect(existsSync(join(follower.workDir, "standby", "home.json"))).toBe(true);
      },
      { timeout: 3_000, interval: 20 },
    );
    const sealedBefore = readStandbyState(follower.workDir);

    // 1. Open an unrelated DB refusal first, then stage a regular file at `ancestorRel` in the overlay.
    refuseAgy = true;
    home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "refused-turn");
    utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await stream.rescan();
    stream.flush();
    await vi.waitFor(
      () => {
        expect(stream.view(follower.id)?.state).toBe("catching-up");
      },
      { timeout: 3_000, interval: 20 },
    );

    writeFileSync(ancestorAbs, "staged-regular-file\n");
    writeFileSync(otherStagedAbs, "unrelated-staged-file\n");
    await stream.rescan();
    stream.flush();

    const stagedAncestor = join(
      follower.workDir,
      "standby",
      STANDBY_UNSEALED,
      ...ancestorRel.split("/"),
    );
    const stagedOther = join(
      follower.workDir,
      "standby",
      STANDBY_UNSEALED,
      ...otherStagedRel.split("/"),
    );
    await vi.waitFor(
      () => {
        expect(existsSync(stagedAncestor)).toBe(true);
        expect(readFileSync(stagedAncestor, "utf8")).toBe("staged-regular-file\n");
        expect(existsSync(stagedOther)).toBe(true);
        expect(readFileSync(stagedOther, "utf8")).toBe("unrelated-staged-file\n");
      },
      { timeout: 3_000, interval: 20 },
    );

    // 2. Replace the staged file P with directory P/ containing TWO children and drive normal watch/look flush
    // (where flushDue skips P as a directory and queues only the children).
    const mark = follower.orders.length;
    rmSync(ancestorAbs, { force: true });
    mkdirSync(ancestorAbs, { recursive: true });
    writeFileSync(childAbs, "child-under-replaced-staged-file\n");
    writeFileSync(child2Abs, "second-child-under-staged-file\n");
    await stream.rescan();
    stream.flush();

    // 2b. While the unrelated agy.db refusal AND blocked P/ subtree persist, commit new pages to
    // firstmate.db and verify unrelated pages CONTINUE TO CROSS into the unsealed overlay instead of
    // stalling behind a doomed fullCopy loop.
    home.db
      .prepare("INSERT INTO items (id, text) VALUES (?, ?)")
      .run(1, "live-page-during-refusal");
    stream.flush();

    let settledDone = false;
    const waitSettled = stream.settled().then(() => {
      settledDone = true;
    });
    const unsealedFirstmate = join(follower.workDir, "standby", STANDBY_UNSEALED, "firstmate.db");
    await vi.waitFor(
      () => {
        expect(existsSync(unsealedFirstmate)).toBe(true);
        const probe = new Database(unsealedFirstmate, { readonly: true });
        try {
          expect(probe.prepare("SELECT id, text FROM items ORDER BY id").all()).toEqual([
            { id: 1, text: "live-page-during-refusal" },
          ]);
        } finally {
          probe.close();
        }
      },
      { timeout: 3_000, interval: 20 },
    );

    // Must defer ONLY the blocked subtree: zero fullCopy attempts while agy.db is refused, zero
    // recursive gone(P), zero doomed APPLY(childRel/child2Rel), unrelated staged file + pages intact,
    // and sealed standby/copy/ stays untouched at sealedBefore for sole-keeper takeover.
    expect(follower.orders.slice(mark).some((order) => order.channel === STANDBY_FULL_ORDER)).toBe(
      false,
    );
    const sentAfterSwap = applyChangesOf(follower, mark);
    expect(
      sentAfterSwap.some((change) => change.kind === "gone" && change.path === ancestorRel),
    ).toBe(false);
    expect(
      sentAfterSwap.some((change) => change.path === childRel || change.path === child2Rel),
    ).toBe(false);
    expect(
      sentAfterSwap.some((change) => change.kind === "pages" && change.path === "firstmate.db"),
    ).toBe(true);
    expect(existsSync(stagedOther)).toBe(true);
    expect(readFileSync(stagedOther, "utf8")).toBe("unrelated-staged-file\n");
    expect(readStandbyState(follower.workDir)).toEqual(sealedBefore);
    expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);
    expect(settledDone).toBe(false);

    const filesDir = scratchDir("infinitary-standby-staged-swap-to-");
    const askId = `00000000-0000-4000-8000-${String(Date.now() + 7)
      .slice(-12)
      .padStart(12, "0")}`;
    const here = new TakeOverHere({
      workDir: follower.workDir,
      own: async () => ({ deviceId: follower.id, name: "Mac mini" }),
      homeNumber: () => 1,
      inReach: () => false,
      firstMateHere: async () => false,
      filesOf: (move) => join(filesDir, move, "files"),
      arrive: async () => ({ addresses: ["127.0.0.1:7443"] }),
      started: () => {},
      log: () => {},
    });
    closers.push(() => here.dispose());
    writeTakeOverAsk(follower.workDir, { version: 1, id: askId, at: Date.now() });
    here.start();
    await vi.waitFor(
      () => {
        const answer = readTakeOverAnswer(follower.workDir);
        expect(answer?.id).toBe(askId);
        expect(answer?.state).toBe("started");
      },
      { timeout: 4_000, interval: 20 },
    );
    here.dispose();
    const laidDb = new Database(join(filesDir, askId, "files", ...AGY_REL.split("/")), {
      readonly: true,
    });
    try {
      expect(laidDb.prepare("SELECT id, body FROM turns ORDER BY id").all()).toEqual([
        { id: 1, body: "initial" },
      ]);
    } finally {
      laidDb.close();
    }
    const laidFirstmate = new Database(join(filesDir, askId, "files", "firstmate.db"), {
      readonly: true,
    });
    try {
      expect(laidFirstmate.prepare("SELECT id, text FROM items ORDER BY id").all()).toEqual([]);
    } finally {
      laidFirstmate.close();
    }

    // 3. Clearing the unrelated DB refusal lets reconciliation complete cleanly with both children,
    // updated agy.db turns, and live firstmate.db rows.
    refuseAgy = false;
    reach(follower.id, true);
    await vi.waitFor(
      () => {
        expect(
          existsSync(join(follower.workDir, "standby", STANDBY_COPY, ...childRel.split("/"))),
        ).toBe(true);
        expect(
          existsSync(join(follower.workDir, "standby", STANDBY_COPY, ...child2Rel.split("/"))),
        ).toBe(true);
      },
      { timeout: 5_000, interval: 20 },
    );
    await waitSettled;
    await synced(follower.id);
    expect(settledDone).toBe(true);
    expect(
      readFileSync(join(follower.workDir, "standby", STANDBY_COPY, ...childRel.split("/")), "utf8"),
    ).toBe("child-under-replaced-staged-file\n");
    expect(
      readFileSync(
        join(follower.workDir, "standby", STANDBY_COPY, ...child2Rel.split("/")),
        "utf8",
      ),
    ).toBe("second-child-under-staged-file\n");
    expect(
      readFileSync(
        join(follower.workDir, "standby", STANDBY_COPY, ...otherStagedRel.split("/")),
        "utf8",
      ),
    ).toBe("unrelated-staged-file\n");
    expect(readCopyTurns(follower)).toEqual([
      { id: 1, body: "initial" },
      { id: 2, body: "refused-turn" },
    ]);
    const finalFirstmate = new Database(
      join(follower.workDir, "standby", STANDBY_COPY, "firstmate.db"),
      { readonly: true },
    );
    try {
      expect(finalFirstmate.prepare("SELECT id, text FROM items ORDER BY id").all()).toEqual([
        { id: 1, text: "live-page-during-refusal" },
      ]);
    } finally {
      finalFirstmate.close();
    }
    expect(existsSync(join(follower.workDir, "standby", STANDBY_UNSEALED))).toBe(false);

    // 4. Sealed regular file replaced by directory with NO open refusal: reconciles via fullCopy directly
    // without sending a doomed APPLY(nested) that would hit EEXIST on sealed copy/ and dropCopy() to NO_COPY.
    const sealedSwapRel = "crewmates/t1/sealed-swap";
    const sealedChildRel = `${sealedSwapRel}/nested.txt`;
    const sealedSwapAbs = join(home.userData, ...sealedSwapRel.split("/"));
    const sealedChildAbs = join(home.userData, ...sealedChildRel.split("/"));
    writeFileSync(sealedSwapAbs, "sealed-regular-file\n");
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(
      readFileSync(
        join(follower.workDir, "standby", STANDBY_COPY, ...sealedSwapRel.split("/")),
        "utf8",
      ),
    ).toBe("sealed-regular-file\n");

    const sealedMark = follower.orders.length;
    rmSync(sealedSwapAbs, { force: true });
    mkdirSync(sealedSwapAbs, { recursive: true });
    writeFileSync(sealedChildAbs, "child-under-replaced-sealed-file\n");
    await stream.rescan();
    stream.flush();
    await vi.waitFor(
      () => {
        expect(
          existsSync(join(follower.workDir, "standby", STANDBY_COPY, ...sealedChildRel.split("/"))),
        ).toBe(true);
      },
      { timeout: 4_000, interval: 20 },
    );
    await synced(follower.id);

    expect(
      applyChangesOf(follower, sealedMark).some((change) => change.path === sealedChildRel),
    ).toBe(false);
    expect(
      readFileSync(
        join(follower.workDir, "standby", STANDBY_COPY, ...sealedChildRel.split("/")),
        "utf8",
      ),
    ).toBe("child-under-replaced-sealed-file\n");
    stream.dispose();
  });

  it("never lets a real StandbyStream sender resume at a discarded cursor and seal without acked H after a failed rewind (in-process and across restart)", async () => {
    for (const mode of ["in-process-retry", "restart-after-failed-rewind"] as const) {
      const home = createHome();
      const hRel = "crewmates/t1/acked-h.txt";
      const xRel = "crewmates/t1/seal-x.txt";
      const hAbs = join(home.userData, ...hRel.split("/"));
      const xAbs = join(home.userData, ...xRel.split("/"));
      let refuseAgy = false;
      let failStateAndRewind = false;
      let rewindFailedCount = 0;

      const workDir = scratchDir(`infinitary-standby-rewind-${mode}-`);
      const makeKeeper = () =>
        new StandbyKeeper({
          workDir,
          log: () => {},
          failStep: (step) => {
            if (!failStateAndRewind) return;
            if (step === "before-write-rewind") {
              rewindFailedCount += 1;
              throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
            }
            if (step === "before-write-state" || step === "before-write-no-copy") {
              throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
            }
          },
        });
      const follower: Computer = {
        id: `rewind-${mode}`,
        workDir,
        reach: true,
        orders: [],
        keeper: makeKeeper(),
      };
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
      const sealedBefore = readStandbyState(workDir);

      // 1. Open refusal on agy.db, then deliver and ACK file H in standby/unsealed/.
      refuseAgy = true;
      home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(2, "after-h-turn");
      utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      await stream.rescan();
      stream.flush();
      await vi.waitFor(
        () => {
          expect(stream.view(follower.id)?.state).toBe("catching-up");
        },
        { timeout: 3_000, interval: 20 },
      );

      writeFileSync(hAbs, "acked-h-must-never-vanish\n");
      await stream.rescan();
      stream.flush();
      const unsealedH = join(workDir, "standby", STANDBY_UNSEALED, ...hRel.split("/"));
      await vi.waitFor(
        () => {
          expect(existsSync(unsealedH)).toBe(true);
          expect(readStandbyTransportState(workDir).appliedSeq).toBeGreaterThan(sealedBefore.seq);
        },
        { timeout: 3_000, interval: 20 },
      );

      // 2. Clear agy.db refusal and write X so the sender sends a sealing batch that mutates the
      // overlay, while BOTH sealed writeState and abortUnsealed's cursor rewind fail with ENOSPC.
      failStateAndRewind = true;
      refuseAgy = false;
      writeFileSync(xAbs, "seal-x-bytes\n");
      await stream.rescan();
      stream.flush();
      reach(follower.id, true);

      await vi.waitFor(
        () => {
          expect(rewindFailedCount).toBeGreaterThanOrEqual(1);
        },
        { timeout: 4_000, interval: 20 },
      );

      // Sealed copy stays untouched at sealedBefore, and hello() MUST NOT advertise the unbacked
      // discarded cursor (it forces fullCopy instead).
      expect(readStandbyState(workDir)).toEqual(sealedBefore);
      expect(readCopyTurns(follower)).toEqual([{ id: 1, body: "initial" }]);
      expect(existsSync(join(workDir, "standby", STANDBY_COPY, ...hRel.split("/")))).toBe(false);

      if (mode === "restart-after-failed-rewind") {
        // Disconnect, restart keeper while disk is STILL full (checking unbacked cursor persists
        // across restart), verify hello() still forces fullCopy, then clear ENOSPC and reconnect.
        reach(follower.id, false);
        follower.keeper = makeKeeper();
        const helloWhileFull = (await follower.keeper.answer("inf:standby:hello", [])) as {
          stream: string | null;
          seq: number;
        };
        expect(helloWhileFull.stream).toBeNull();
        expect(helloWhileFull.seq).toBe(0);
        expect(readStandbyState(workDir)).toEqual(sealedBefore);

        failStateAndRewind = false;
        follower.keeper = makeKeeper();
        reach(follower.id, true);
      } else {
        failStateAndRewind = false;
        reach(follower.id, true);
      }

      // 3. After ENOSPC clears, real sender reconciles and seals WITH acked H, X, and agy turn 2.
      await vi.waitFor(
        () => {
          expect(existsSync(join(workDir, "standby", STANDBY_COPY, ...hRel.split("/")))).toBe(true);
          expect(existsSync(join(workDir, "standby", STANDBY_COPY, ...xRel.split("/")))).toBe(true);
        },
        { timeout: 5_000, interval: 20 },
      );
      await synced(follower.id);
      expect(readFileSync(join(workDir, "standby", STANDBY_COPY, ...hRel.split("/")), "utf8")).toBe(
        "acked-h-must-never-vanish\n",
      );
      expect(readFileSync(join(workDir, "standby", STANDBY_COPY, ...xRel.split("/")), "utf8")).toBe(
        "seal-x-bytes\n",
      );
      expect(readCopyTurns(follower)).toEqual([
        { id: 1, body: "initial" },
        { id: 2, body: "after-h-turn" },
      ]);
      expect(readStandbyState(workDir).seq).toBeGreaterThan(sealedBefore.seq);
      stream.dispose();
    }
  });
});
