import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  watch,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  STANDBY_APPLY_ORDER,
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
  BATCH_STAGING_MAX_BYTES,
  backupDatabaseTo,
  DatabaseDebounce,
  ExternalWalWatchers,
  OTHER_DB_DEBOUNCE_MS,
  OTHER_DB_MAX_WAIT_MS,
  resolveBatchPrefix,
  SnapshotRefused,
} from "./databaseChanges";
import { readStandbyState, STANDBY_COPY, StandbyKeeper } from "./keeper";
import { StandbyStream, type StandbyStreamHost } from "./stream";

const folderWatchControl = vi.hoisted(() => ({ silent: false }));
vi.mock("./watchThread", async () => {
  const actual = await vi.importActual<typeof import("./watchThread")>("./watchThread");
  return {
    ...actual,
    watchHere: (
      ...args: Parameters<typeof actual.watchHere>
    ): ReturnType<typeof actual.watchHere> =>
      folderWatchControl.silent ? () => {} : actual.watchHere(...args),
  };
});

/**
 * StandbyStream batch prefix resolution, local staging quotas, deferred blob
 * uploads, wire-byte cutoff narrowing, and `settled()` obligation retention
 * across log eviction, local full-copy staging failures, and reachable keeper
 * APPLY refusals.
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
  orders: { channel: string; args: unknown }[];
  holdNextApplyReply?: {
    match?: (changes: StandbyChange[]) => boolean;
    reached: () => void;
    release: Promise<void>;
  } | null;
  holdNextPiece?: {
    reached: () => void;
    release: Promise<void>;
  } | null;
};

const closers: (() => void)[] = [];
afterEach(() => {
  folderWatchControl.silent = false;
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) close();
});

function createHome(): Home {
  const userData = scratchDir("infinitary-standby-batch-home-");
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

function createComputer(
  id: string,
  keeperOptions?: Partial<ConstructorParameters<typeof StandbyKeeper>[0]>,
): Computer {
  const workDir = scratchDir(`infinitary-standby-batch-${id}-`);
  return {
    id,
    workDir,
    reach: true,
    orders: [],
    keeper: new StandbyKeeper({ workDir, log: () => {}, ...keeperOptions }),
  };
}

function createStream(
  home: Home,
  computers: Computer[],
  overrides: Partial<
    Pick<
      StandbyStreamHost,
      | "dbDebounceMs"
      | "dbMaxWaitMs"
      | "backupDatabase"
      | "maxStagingBytes"
      | "maxExternalWalWatchers"
    >
  > = {},
) {
  const listeners = new Set<(deviceId: string) => void>();
  let views: StandbyView[] = [];
  let gone = false;
  const stagingDir = join(scratchDir("infinitary-standby-batch-staging-"), "standby-stream");
  const stream = new StandbyStream({
    userData: home.userData,
    claudeDir: null,
    stagingDir,
    watchApart: false,
    dbDebounceMs: overrides.dbDebounceMs ?? OTHER_DB_DEBOUNCE_MS,
    dbMaxWaitMs: overrides.dbMaxWaitMs ?? OTHER_DB_MAX_WAIT_MS,
    ...(overrides.backupDatabase ? { backupDatabase: overrides.backupDatabase } : {}),
    ...(overrides.maxStagingBytes !== undefined
      ? { maxStagingBytes: overrides.maxStagingBytes }
      : {}),
    ...(overrides.maxExternalWalWatchers !== undefined
      ? { maxExternalWalWatchers: overrides.maxExternalWalWatchers }
      : {}),
    pagesDatabases: () => [
      { path: "firstmate.db", connection: () => home.db },
      { path: "knowledge/knowledge.db", connection: () => home.knowledge },
    ],
    ask: async (deviceId, channel, args) => {
      const there = computers.find((each) => each.id === deviceId);
      if (gone || !there?.reach) throw new DeviceOutOfReachError();
      const order = JSON.parse(JSON.stringify(args));
      there.orders.push({ channel, args: order });
      if (channel === STANDBY_PIECE_ORDER && there.holdNextPiece) {
        const hold = there.holdNextPiece;
        there.holdNextPiece = null;
        hold.reached();
        await hold.release;
        if (gone || !there.reach) throw new DeviceOutOfReachError();
      }
      const answer = await there.keeper.answer(channel as StandbyOrderChannel, order);
      if (channel === STANDBY_APPLY_ORDER && there.holdNextApplyReply) {
        const [{ changes }] = order as [{ changes: StandbyChange[] }];
        if (!there.holdNextApplyReply.match || there.holdNextApplyReply.match(changes)) {
          const hold = there.holdNextApplyReply;
          there.holdNextApplyReply = null;
          hold.reached();
          await hold.release;
        }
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

const AGY_REL = "crewmates/t1/sessions/antigravity/antigravity-cli/conversations/c1.db";

function applyChangesOf(computer: Computer, fromIndex = 0): StandbyChange[] {
  return computer.orders
    .slice(fromIndex)
    .filter((o) => o.channel === STANDBY_APPLY_ORDER)
    .flatMap((o) => (o.args as [{ changes: StandbyChange[] }])[0]?.changes ?? []);
}

describe("StandbyStream batch staging, cutoff, deferred uploads, and settlement", () => {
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

  it("converges [Q, H, Q] under a real one-snapshot shared quota across narrowing passes and preferFirstPath probes with bounded total bytes", async () => {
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
      const qDb = makeLargeDb("a-q.db", "q0");
      const hDb = makeLargeDb("b-h.db", "h0");

      // One-snapshot quota: fits either ~2.6 MiB backup alone, never both (~5.2 MiB) together.
      const QUOTA_BYTES = Math.floor(PLACED_COPY_CHUNK_BYTES * 0.95);
      let quotaEnabled = false;
      let peakLocalScratch = 0;
      let totalLocalBackupBytes = 0;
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
      const follower = createComputer(`qhq-${mode}`);
      const { stream, stagingDir, reach, synced } = createStream(home, [follower], {
        dbDebounceMs: 2_000,
        dbMaxWaitMs: 60_000,
        maxStagingBytes:
          mode === "proactive-cap"
            ? Math.floor(PLACED_COPY_CHUNK_BYTES * 0.6)
            : BATCH_STAGING_MAX_BYTES,
        backupDatabase: async (abs, dest) => {
          const result = await backupDatabaseTo(abs, dest);
          if (quotaEnabled && result.kind === "ok") {
            totalLocalBackupBytes += result.size;
            const live = liveScratchBytes();
            if (live > QUOTA_BYTES) {
              rmSync(result.copy, { force: true });
              return {
                kind: "refused",
                transient: false,
                error: "ENOSPC: one-snapshot quota exceeded",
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

      // Pause follower while queueing exact [Q, H, Q] entries in one candidate batch.
      reach(follower.id, false);
      await vi.waitFor(() => expect(stream.view(follower.id)?.state).toBe("away"), {
        timeout: 2_000,
        interval: 10,
      });
      const makePayload = (tag: string) =>
        `${tag}-`.repeat(Math.ceil((PLACED_COPY_CHUNK_BYTES * 0.65) / (tag.length + 1)));
      qDb.db.prepare("UPDATE items SET body = ? WHERE id = 1").run(makePayload("q1"));
      utimesSync(qDb.dbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
      await stream.rescan();
      stream.flush();

      hDb.db.prepare("UPDATE items SET body = ? WHERE id = 1").run(makePayload("h1"));
      utimesSync(hDb.dbPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
      await stream.rescan();
      stream.flush();

      qDb.db.prepare("UPDATE items SET body = ? WHERE id = 1").run(makePayload("q2"));
      utimesSync(qDb.dbPath, new Date(Date.now() + 15_000), new Date(Date.now() + 15_000));
      await stream.rescan();
      stream.flush();

      const mark = follower.orders.length;
      quotaEnabled = true;
      reach(follower.id, true);
      await synced(follower.id);

      const copyQ = join(
        follower.workDir,
        "standby",
        STANDBY_COPY,
        "crewmates/t1/sessions/antigravity/antigravity-cli/conversations/a-q.db",
      );
      const copyH = join(
        follower.workDir,
        "standby",
        STANDBY_COPY,
        "crewmates/t1/sessions/antigravity/antigravity-cli/conversations/b-h.db",
      );
      const readBody = (p: string) => {
        const ro = new Database(p, { readonly: true });
        try {
          return (ro.prepare("SELECT body FROM items WHERE id = 1").get() as { body: string }).body;
        } finally {
          ro.close();
        }
      };
      expect(readBody(copyQ).startsWith("q2-")).toBe(true);
      expect(readBody(copyH).startsWith("h1-")).toBe(true);
      expect(peakLocalScratch).toBeLessThanOrEqual(QUOTA_BYTES);
      expect(liveScratchBytes()).toBe(0);
      const oneDbSize = statSync(copyQ).size;
      // Bounded local backups (including any failed attempt): converges in one pass without looping.
      expect(totalLocalBackupBytes).toBeLessThanOrEqual(oneDbSize * 6);
      const pieceBytes = follower.orders
        .slice(mark)
        .filter((o) => o.channel === STANDBY_PIECE_ORDER)
        .reduce((sum, o) => {
          const data = (o.args as [{ data?: string }])[0]?.data ?? "";
          return sum + Buffer.from(data, "base64").length;
        }, 0);
      expect(pieceBytes).toBe(statSync(copyQ).size + statSync(copyH).size);
      const blobsDir = join(follower.workDir, "standby", "blobs");
      expect(existsSync(blobsDir) ? readdirSync(blobsDir) : []).toEqual([]);
      stream.dispose();
    }

    // Also verify preferFirstPath probe leasing Q@3 under a one-snapshot quota releases its
    // probe lease when H@2 needs scratch and converges instead of ping-ponging.
    const ONE_SNAP = 3_500_000;
    let liveLeased = 0;
    let totalAttemptedBytes = 0;
    const prefix = await resolveBatchPrefix({
      entries: [
        { kind: "touch", seq: 1, at: 1, path: "crewmates/t1/q.db", bytes: 18 },
        { kind: "touch", seq: 2, at: 2, path: "crewmates/t1/h.db", bytes: 18 },
        { kind: "touch", seq: 3, at: 3, path: "crewmates/t1/q.db", bytes: 18 },
      ],
      ack: 0,
      initialAt: 0,
      pieceBytes: PLACED_COPY_CHUNK_BYTES,
      maxStagingBytes: BATCH_STAGING_MAX_BYTES,
      preferFirstPath: "crewmates/t1/q.db",
      readPages: () => Buffer.alloc(0),
      fileChange: async (entry, sentNow, onRelease) => {
        const size = 2_600_000;
        totalAttemptedBytes += size;
        if (liveLeased + size > ONE_SNAP) {
          throw new SnapshotRefused(entry.path, "ENOSPC: one-snapshot quota");
        }
        liveLeased += size;
        let released = false;
        onRelease(async () => {
          if (released) return;
          released = true;
          liveLeased -= size;
        });
        sentNow.markSet(entry.path, { size, sha256: `sha-${entry.path}-${entry.seq}` });
        return {
          change: {
            kind: "file",
            seq: entry.seq,
            at: entry.at,
            path: entry.path,
            sha256: `sha-${entry.path}-${entry.seq}`,
            size,
          },
          blob: {
            kind: "file",
            sha256: `sha-${entry.path}-${entry.seq}`,
            path: `/tmp/${entry.seq}`,
            size,
          },
        };
      },
    });
    expect(prefix.last).toBe(1);
    expect(prefix.changes.map((c) => `${c.seq}:${c.path}`)).toEqual(["1:crewmates/t1/q.db"]);
    expect(liveLeased).toBe(2_600_000);
    await prefix.releaseAll();
    expect(liveLeased).toBe(0);
    expect(totalAttemptedBytes).toBeLessThanOrEqual(2_600_000 * 4);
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

  it("holds settled() when a reachable synced keeper refuses APPLY without disconnecting, releasing only on replacement catch-up or loss of reach", async () => {
    const home = createHome();
    let failNextWriteSync = false;
    let refuseAgy = false;
    const follower = createComputer("one", {
      blobIo: {
        readSync,
        readFileSync,
        writeSync: ((
          fd: number,
          buffer: NodeJS.ArrayBufferView,
          offset?: number,
          length?: number,
          position?: number | null,
        ) => {
          if (failNextWriteSync) {
            failNextWriteSync = false;
            return 0;
          }
          return writeSync(fd, buffer, offset ?? 0, length ?? buffer.byteLength, position ?? null);
        }) as typeof writeSync,
      },
    });
    const neverSeeded = createComputer("two");
    const { stream, reach, synced } = createStream(home, [follower, neverSeeded], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
      backupDatabase: async (abs, dest) => {
        if (refuseAgy && abs === home.agyDbPath) {
          return { kind: "refused", transient: false, error: "ENOSPC: hold replacement fullCopy" };
        }
        return backupDatabaseTo(abs, dest);
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);

    // Never-seeded copy stays nonblocking.
    refuseAgy = true;
    stream.name(neverSeeded.id, true);
    await vi.waitFor(() => expect(stream.view(neverSeeded.id)?.state).toBe("copying"), {
      timeout: 3_000,
      interval: 15,
    });
    await stream.settled();

    // Subcase A: Real keeper APPLY write failure returns { ok: false } without changing reach.
    // settled() stays held across HELLO and replacement fullCopy retries, then releases on catch-up.
    failNextWriteSync = true;
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(1, "after-apply-refusal");
    stream.flush();
    let settledA = false;
    const waitA = stream.settled().then(() => {
      settledA = true;
    });
    await vi.waitFor(() => expect(readStandbyState(follower.workDir).stream).toBeNull(), {
      timeout: 3_000,
      interval: 15,
    });
    expect(follower.reach).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settledA).toBe(false);

    refuseAgy = false;
    reach(follower.id, true);
    await waitA;
    expect(settledA).toBe(true);
    const copyMain = new Database(join(follower.workDir, "standby", STANDBY_COPY, "firstmate.db"), {
      readonly: true,
    });
    try {
      expect(copyMain.prepare("SELECT id, text FROM items ORDER BY id").all()).toEqual([
        { id: 1, text: "after-apply-refusal" },
      ]);
    } finally {
      copyMain.close();
    }

    // Subcase B: Same keeper APPLY refusal releases settled() only upon genuine loss of reach.
    refuseAgy = true;
    failNextWriteSync = true;
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(2, "before-reach-loss");
    stream.flush();
    let settledB = false;
    const waitB = stream.settled().then(() => {
      settledB = true;
    });
    await vi.waitFor(() => expect(readStandbyState(follower.workDir).stream).toBeNull(), {
      timeout: 3_000,
      interval: 15,
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(settledB).toBe(false);

    reach(follower.id, false);
    await waitB;
    expect(settledB).toBe(true);
  });

  it("holds settled() across restartStream() on home log-write refusal, ignores late old-stream APPLY replies, and releases only after replacement FULL with B or loss of reach", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    for (const mode of ["replacement-full", "loss-of-reach"] as const) {
      const home = createHome();
      let refuseAgy = false;
      const follower = createComputer(`rot-one-${mode}`);
      const neverSeeded = createComputer(`rot-two-${mode}`);
      const { stream, stagingDir, reach, synced } = createStream(home, [follower, neverSeeded], {
        dbDebounceMs: 2_000,
        dbMaxWaitMs: 60_000,
        backupDatabase: async (abs, dest) => {
          if (refuseAgy && abs === home.agyDbPath) {
            return {
              kind: "refused",
              transient: false,
              error: "ENOSPC: hold replacement fullCopy",
            };
          }
          return backupDatabaseTo(abs, dest);
        },
      });
      stream.start();
      stream.name(follower.id, true);
      await synced(follower.id);

      // Never-seeded copy remains nonblocking across stream rotation.
      refuseAgy = true;
      stream.name(neverSeeded.id, true);
      await vi.waitFor(() => expect(stream.view(neverSeeded.id)?.state).toBe("copying"), {
        timeout: 3_000,
        interval: 15,
      });
      await stream.settled();

      const readCopyItems = () => {
        const copyMain = new Database(
          join(follower.workDir, "standby", STANDBY_COPY, "firstmate.db"),
          { readonly: true },
        );
        try {
          return copyMain.prepare("SELECT id, text FROM items ORDER BY id").all() as {
            id: number;
            text: string;
          }[];
        } finally {
          copyMain.close();
        }
      };

      const oldStream = readStandbyState(follower.workDir).stream;
      expect(oldStream).not.toBeNull();

      // Hold the reply to the old-stream APPLY carrying save-A after the keeper applies it.
      let markHeld = () => {};
      const replyHeld = new Promise<void>((resolve) => {
        markHeld = resolve;
      });
      let releaseReply = () => {};
      const releaseGate = new Promise<void>((resolve) => {
        releaseReply = resolve;
      });
      follower.holdNextApplyReply = {
        match: (changes) =>
          changes.some((change) => change.kind === "pages" && change.path === "firstmate.db"),
        reached: markHeld,
        release: releaseGate,
      };

      home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(10, "save-A");
      stream.flush();
      await replyHeld;
      expect(readCopyItems()).toEqual([{ id: 10, text: "save-A" }]);

      // Save B and start a before-act settled() wait while the old APPLY reply for A is pending.
      home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(11, "save-B");
      let settledDone = false;
      const waitSettled = stream.settled().then(() => {
        settledDone = true;
      });
      expect(settledDone).toBe(false);

      // Refuse the home pages-log write so keepPages() calls restartStream().
      const logDir = join(stagingDir, "log");
      chmodSync(logDir, 0o500);
      try {
        home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(12, "rotate-C");
        stream.flush();
      } finally {
        chmodSync(logDir, 0o700);
      }

      // settled() must stay held across stream rotation.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settledDone).toBe(false);

      // Release the late old-stream APPLY reply for A: sendBatch() must ignore it rather than
      // installing its old seq on the new stream and declaring the keeper in-sync without B.
      releaseReply();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(settledDone).toBe(false);
      expect(stream.view(follower.id)?.state).not.toBe("in-sync");
      expect(readStandbyState(follower.workDir).stream).toBe(oldStream);
      expect(readCopyItems()).toEqual([{ id: 10, text: "save-A" }]);

      if (mode === "replacement-full") {
        refuseAgy = false;
        reach(follower.id, true);
        await waitSettled;
        expect(settledDone).toBe(true);
        const afterState = readStandbyState(follower.workDir);
        expect(afterState.stream).not.toBeNull();
        expect(afterState.stream).not.toBe(oldStream);
        expect(readCopyItems()).toEqual([
          { id: 10, text: "save-A" },
          { id: 11, text: "save-B" },
          { id: 12, text: "rotate-C" },
        ]);
      } else {
        reach(follower.id, false);
        await waitSettled;
        expect(settledDone).toBe(true);
      }
      stream.dispose();
    }
  });

  it("keys SharedDatabaseBackups by (stream, seq, path) so a held old-stream lease at seq n never serves stale snapshot A at new-stream seq n", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const home = createHome();
    const makeBigBody = (tag: string) =>
      `${tag}-`.repeat(Math.ceil((PLACED_COPY_CHUNK_BYTES * 0.65) / (tag.length + 1)));
    home.agyDb.prepare("UPDATE turns SET body = ? WHERE id = 1").run(makeBigBody("init"));

    const keeperX = createComputer("x");
    const keeperY = createComputer("y");
    const { stream, stagingDir, reach, synced } = createStream(home, [keeperX, keeperY], {
      dbDebounceMs: 2_000,
      dbMaxWaitMs: 60_000,
    });
    stream.start();
    stream.name(keeperX.id, true);
    stream.name(keeperY.id, true);
    await synced(keeperX.id);
    await synced(keeperY.id);

    const oldStream = readStandbyState(keeperY.workDir).stream;
    expect(oldStream).not.toBeNull();
    // Pause keeperY while keeperX starts uploading snapshot A at old-stream seq n.
    reach(keeperY.id, false);
    await vi.waitFor(() => expect(stream.view(keeperY.id)?.state).toBe("away"), {
      timeout: 2_000,
      interval: 10,
    });

    const seqBeforeA = readStandbyState(keeperX.workDir).seq;
    const targetSeq = seqBeforeA + 1;

    let markXPieceHeld = () => {};
    const xPieceHeld = new Promise<void>((resolve) => {
      markXPieceHeld = resolve;
    });
    let releaseXPiece = () => {};
    const xPieceGate = new Promise<void>((resolve) => {
      releaseXPiece = resolve;
    });
    keeperX.holdNextPiece = { reached: markXPieceHeld, release: xPieceGate };

    // Save snapshot A and flush at old-stream seq = targetSeq so keeperX holds a live
    // SharedDatabaseBackups lease for (oldStream, targetSeq, c1.db) with snapshot A.
    home.agyDb.prepare("UPDATE turns SET body = ? WHERE id = 1").run(makeBigBody("snap-A"));
    utimesSync(home.agyDbPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    await stream.rescan();
    stream.flush();
    await xPieceHeld;

    // Trigger restartStream() via real home log-write refusal while keeperX still holds its lease.
    const logDir = join(stagingDir, "log");
    chmodSync(logDir, 0o500);
    try {
      home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(1, "rotate-stream");
      stream.flush();
    } finally {
      chmodSync(logDir, 0o700);
    }

    // Bring keeperY back so it completes replacement FULL on the new stream holding snapshot A.
    reach(keeperY.id, true);
    await vi.waitFor(
      () => {
        const st = readStandbyState(keeperY.workDir);
        expect(st.stream).not.toBeNull();
        expect(st.stream).not.toBe(oldStream);
        expect(stream.view(keeperY.id)?.state).toBe("in-sync");
      },
      { timeout: 4_000, interval: 15 },
    );
    const newStream = readStandbyState(keeperY.workDir).stream;
    expect(readCopyTurns(keeperY)[0]?.body.startsWith("snap-A-")).toBe(true);

    // Advance newStream to seq = targetSeq - 1 so saving B lands on the exact same numeric seq n
    // while keeperX's old-stream lease for (seq n, c1.db) with snapshot A is STILL held.
    let currentYSeq = readStandbyState(keeperY.workDir).seq;
    let nextItemId = 2;
    while (currentYSeq < targetSeq - 1) {
      home.db
        .prepare("INSERT INTO items (id, text) VALUES (?, ?)")
        .run(nextItemId, `pad-${nextItemId}`);
      nextItemId += 1;
      stream.flush();
      const wantSeq = currentYSeq + 1;
      await vi.waitFor(
        () => expect(readStandbyState(keeperY.workDir).seq).toBeGreaterThanOrEqual(wantSeq),
        {
          timeout: 3_000,
          interval: 15,
        },
      );
      currentYSeq = readStandbyState(keeperY.workDir).seq;
    }
    expect(currentYSeq).toBe(targetSeq - 1);

    // Hold keeperY's APPLY reply at newStream seq = targetSeq so we can observe settlement holding
    // after dropping keeperX, while keeperX still holds the old-stream lease during Y's backup acquire.
    let markYApplyHeld = () => {};
    const yApplyHeld = new Promise<void>((resolve) => {
      markYApplyHeld = resolve;
    });
    let releaseYApply = () => {};
    const yApplyGate = new Promise<void>((resolve) => {
      releaseYApply = resolve;
    });
    keeperY.holdNextApplyReply = { reached: markYApplyHeld, release: yApplyGate };

    // Save snapshot B and flush at newStream seq = targetSeq.
    home.agyDb.prepare("UPDATE turns SET body = ? WHERE id = 1").run(makeBigBody("snap-B"));
    utimesSync(home.agyDbPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
    await stream.rescan();
    let settledDone = false;
    const waitSettled = stream.settled().then(() => {
      settledDone = true;
    });
    await yApplyHeld;

    // Drop keeperX (releasing its old-stream piece upload) and confirm settled() still holds
    // until keeperY's APPLY for snapshot B finishes.
    reach(keeperX.id, false);
    releaseXPiece();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(settledDone).toBe(false);

    releaseYApply();
    await waitSettled;
    expect(settledDone).toBe(true);
    const finalYState = readStandbyState(keeperY.workDir);
    expect(finalYState.stream).toBe(newStream);
    expect(finalYState.seq).toBeGreaterThanOrEqual(targetSeq);
    expect(readCopyTurns(keeperY)[0]?.body.startsWith("snap-B-")).toBe(true);
  });

  it("detects passive external SQLite WAL appends with unchanged parent .db mtime via bounded WAL watcher and debounces into bounded backups without copying sidecars", async () => {
    // Silence recursive folder watches to model macOS APFS where in-place WAL appends
    // emit zero recursive FSEvents and only direct -wal inode watching or LookThread sees them.
    folderWatchControl.silent = true;
    const home = createHome();
    const follower = createComputer("passive-wal");
    let backupCalls = 0;
    const { stream, synced } = createStream(home, [follower], {
      dbDebounceMs: 120,
      dbMaxWaitMs: 350,
      backupDatabase: async (abs, dest) => {
        backupCalls += 1;
        return backupDatabaseTo(abs, dest);
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);

    const seedBackups = backupCalls;
    const markPostSeed = follower.orders.length;
    const dbStatBefore = statSync(home.agyDbPath);
    const walBefore = statSync(`${home.agyDbPath}-wal`).size;

    // Perform 10 real SQLite WAL commits without modifying parent .db mtime, calling rescan(), or calling flush().
    for (let id = 2; id <= 11; id += 1) {
      home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(id, `passive-wal-${id}`);
      await new Promise((resolve) => setTimeout(resolve, 18));
    }
    const dbStatAfter = statSync(home.agyDbPath);
    expect(dbStatAfter.mtimeMs).toBe(dbStatBefore.mtimeMs);
    expect(dbStatAfter.size).toBe(dbStatBefore.size);
    expect(statSync(`${home.agyDbPath}-wal`).size).toBeGreaterThan(walBefore);

    // Wait for replication to finish BEFORE opening the keeper copy with SQLite (which would create local WAL sidecars).
    await vi.waitFor(
      () => {
        expect(
          applyChangesOf(follower, markPostSeed).some(
            (c) => c.kind === "file" && c.path === AGY_REL,
          ),
        ).toBe(true);
        expect(stream.view(follower.id)?.state).toBe("in-sync");
      },
      { timeout: 3_000, interval: 25 },
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    await vi.waitFor(() => expect(stream.view(follower.id)?.state).toBe("in-sync"), {
      timeout: 2_000,
      interval: 25,
    });
    const postSeedBackups = backupCalls - seedBackups;
    expect(postSeedBackups).toBeGreaterThanOrEqual(1);
    expect(postSeedBackups).toBeLessThanOrEqual(3);

    const copyDir = join(
      follower.workDir,
      "standby",
      STANDBY_COPY,
      "crewmates",
      "t1",
      "sessions",
      "antigravity",
      "antigravity-cli",
      "conversations",
    );
    expect(readdirSync(copyDir).sort()).toEqual(["c1.db"]);
    expect(
      applyChangesOf(follower, 0).some((c) => c.path.endsWith("-wal") || c.path.endsWith("-shm")),
    ).toBe(false);

    const turns = readCopyTurns(follower);
    expect(turns).toHaveLength(11);
    expect(turns.at(-1)).toEqual({ id: 11, body: "passive-wal-11" });

    // Verify bounded LRU eviction, symlink refusal, and subtree unwatch on ExternalWalWatchers.
    const capDir = scratchDir("infinitary-external-wal-cap-");
    const touched: string[] = [];
    const watchers = new ExternalWalWatchers((p) => touched.push(p), {
      watchFile: (file, listener) => watch(file, { persistent: false }, listener),
      maxWatchers: 2,
    });
    try {
      for (const name of ["a.db", "b.db", "c.db"]) {
        const dbFile = join(capDir, name);
        writeFileSync(dbFile, "db");
        writeFileSync(`${dbFile}-wal`, "wal");
        watchers.ensure(`crewmates/t1/${name}`, dbFile);
      }
      expect(watchers.size()).toBe(2);
      if (process.platform !== "win32") {
        const symDb = join(capDir, "sym.db");
        writeFileSync(symDb, "db");
        symlinkSync(join(capDir, "a.db-wal"), `${symDb}-wal`);
        watchers.ensure("crewmates/t1/sym.db", symDb);
        expect(watchers.size()).toBe(2);
      }
      watchers.unwatchSubtree("crewmates/t1");
      expect(watchers.size()).toBe(0);
    } finally {
      watchers.clear();
    }
  });

  it("falls back to LookThread -wal tracking when external WAL watchers are unavailable, routing through debounce with bounded backups and quiet subsequent scans", async () => {
    folderWatchControl.silent = true;
    const home = createHome();
    const follower = createComputer("look-wal-fallback");
    let backupCalls = 0;
    const { stream, synced } = createStream(home, [follower], {
      dbDebounceMs: 120,
      dbMaxWaitMs: 500,
      maxExternalWalWatchers: 0,
      backupDatabase: async (abs, dest) => {
        backupCalls += 1;
        return backupDatabaseTo(abs, dest);
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);

    const seedBackups = backupCalls;
    const markPostSeed = follower.orders.length;
    const dbStatBefore = statSync(home.agyDbPath);
    for (let id = 2; id <= 6; id += 1) {
      home.agyDb.prepare("INSERT INTO turns (id, body) VALUES (?, ?)").run(id, `look-wal-${id}`);
    }
    expect(statSync(home.agyDbPath).mtimeMs).toBe(dbStatBefore.mtimeMs);
    expect(statSync(home.agyDbPath).size).toBe(dbStatBefore.size);

    // Without rescan, neither silenced recursive watch nor disabled external WAL watcher fires.
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(backupCalls).toBe(seedBackups);

    // Periodic LookThread scan detects the -wal change and feeds the parent .db into DatabaseDebounce.
    await stream.rescan();
    expect(backupCalls).toBe(seedBackups);

    await vi.waitFor(
      () => {
        expect(
          applyChangesOf(follower, markPostSeed).some(
            (c) => c.kind === "file" && c.path === AGY_REL,
          ),
        ).toBe(true);
        expect(stream.view(follower.id)?.state).toBe("in-sync");
      },
      { timeout: 3_000, interval: 25 },
    );
    expect(backupCalls).toBe(seedBackups + 1);

    const copyDir = join(
      follower.workDir,
      "standby",
      STANDBY_COPY,
      "crewmates",
      "t1",
      "sessions",
      "antigravity",
      "antigravity-cli",
      "conversations",
    );
    expect(readdirSync(copyDir).sort()).toEqual(["c1.db"]);
    expect(
      applyChangesOf(follower, 0).some((c) => c.path.endsWith("-wal") || c.path.endsWith("-shm")),
    ).toBe(false);

    const turns = readCopyTurns(follower);
    expect(turns).toHaveLength(6);
    expect(turns.at(-1)).toEqual({ id: 6, body: "look-wal-6" });

    // Subsequent scan with no further writes is quiet because flushDue updated LookThread.seen() wal stats.
    await stream.rescan();
    stream.flush();
    await stream.settled();
    expect(backupCalls).toBe(seedBackups + 1);
  });

  it("does not reopen external WAL watchers after fullCopy awaits a backup across turning off the last standby", async () => {
    const home = createHome();
    const follower = createComputer("stop-during-backup");
    let markBackupReady = () => {};
    const backupReady = new Promise<void>((resolve) => {
      markBackupReady = resolve;
    });
    let releaseBackup = () => {};
    const backupGate = new Promise<void>((resolve) => {
      releaseBackup = resolve;
    });
    let heldOnce = false;
    const { stream } = createStream(home, [follower], {
      backupDatabase: async (abs, dest) => {
        const result = await backupDatabaseTo(abs, dest);
        if (!heldOnce && abs === home.agyDbPath && result.kind === "ok") {
          heldOnce = true;
          markBackupReady();
          await backupGate;
        }
        return result;
      },
    });
    stream.start();
    stream.name(follower.id, true);
    await backupReady;

    // Turn off the last standby while fullCopy is awaiting backupDatabase, triggering unfollow + deactivate.
    stream.name(follower.id, false);
    expect(stream.externalWalWatcherCount()).toBe(0);

    // Release the held backup result; fullCopy must check stop/active state before ensuring WAL watchers.
    releaseBackup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stream.externalWalWatcherCount()).toBe(0);
  });

  it("registers a bulk LookThread database scan in O(N) deadline visits with one timer arm while letting a later pages update cross cleanly", async () => {
    folderWatchControl.silent = true;
    const home = createHome();
    const follower = createComputer("bulk-scan-debounce");
    const { stream, synced } = createStream(home, [follower], {
      dbDebounceMs: 20_000,
      dbMaxWaitMs: 60_000,
    });
    stream.start();
    stream.name(follower.id, true);
    await synced(follower.id);

    const bulkDir = join(dirname(home.agyDbPath), "bulk");
    mkdirSync(bulkDir, { recursive: true });
    const bulkCount = 2_048;
    for (let i = 0; i < bulkCount; i += 1) {
      writeFileSync(join(bulkDir, `conv-${i}.db`), "SQLite format 3\0");
    }

    const proto = DatabaseDebounce.prototype as unknown as {
      deadlineOf: (entry: unknown) => number;
      arm: (now: number) => void;
      armAt: (now: number, earliest: number) => void;
    };
    const deadlineSpy = vi.spyOn(proto, "deadlineOf");
    const armSpy = vi.spyOn(proto, "arm");
    const armAtSpy = vi.spyOn(proto, "armAt");
    try {
      await stream.rescan();
      expect(deadlineSpy.mock.calls.length).toBeGreaterThanOrEqual(bulkCount);
      expect(deadlineSpy.mock.calls.length).toBeLessThanOrEqual(bulkCount * 2);
      expect(armSpy.mock.calls.length).toBe(0);
      expect(armAtSpy.mock.calls.length).toBe(1);
    } finally {
      deadlineSpy.mockRestore();
      armSpy.mockRestore();
      armAtSpy.mockRestore();
    }

    // A later pages-database commit still crosses immediately via watchLogs without waiting on dbDebounceMs.
    home.db.prepare("INSERT INTO items (id, text) VALUES (?, ?)").run(77, "pages-after-bulk-scan");
    const readCopyItems = () => {
      const copyDb = new Database(join(follower.workDir, "standby", STANDBY_COPY, "firstmate.db"), {
        readonly: true,
      });
      try {
        return copyDb.prepare("SELECT id, text FROM items ORDER BY id").all() as {
          id: number;
          text: string;
        }[];
      } finally {
        copyDb.close();
      }
    };
    await vi.waitFor(
      () => expect(readCopyItems()).toContainEqual({ id: 77, text: "pages-after-bulk-scan" }),
      { timeout: 2_500, interval: 20 },
    );
  });
});
