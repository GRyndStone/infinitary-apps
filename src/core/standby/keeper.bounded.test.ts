import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  STANDBY_APPLY_ORDER,
  STANDBY_FULL_ORDER,
  STANDBY_HELLO_ORDER,
  STANDBY_HOME_ORDER,
  STANDBY_LACKS_ORDER,
  STANDBY_PACK_ORDER,
  type StandbyFile,
} from "@shared/standby";
import { COPY_WHERE_ORDER } from "@shared/standbyPeers";
import { expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { writePrivate } from "../devices/identity";
import { packBytes, sha256Of } from "../homeMove/packs";
import { CopyAccess } from "./copyAccess";
import {
  BLOB_VERIFY_CHUNK_BYTES,
  readStandbyState,
  STANDBY_COPY,
  STANDBY_DIR,
  StandbyKeeper,
} from "./keeper";
import { StandbyPeers } from "./peers";
import { FULL_PART_BYTES, fullParts } from "./stream";
import { askTakeOver, readTakeOver, TakeOverHere } from "./takeOver";

// Outside issue #1061 (INF-12550): a full copy the home gave up was built
// again from nothing, each time holding the thread that answers the home.

const STREAM = "2b0f5a0e-1f63-4a35-9d5b-1c1f6a3f0c11";
type Listing = Record<string, string>;

const filesOf = (listing: Listing): StandbyFile[] =>
  Object.entries(listing).map(([path, text]) => ({
    path,
    size: Buffer.byteLength(text),
    sha256: sha256Of(Buffer.from(text)),
  }));

/** Where the home stops hearing the copy: before its files cross, after them, or after a part put in place. */
type Cut = "listed" | "crossed" | number;

/** One full copy as the home asks it, one file to a part; answers whether the copy took it, or null once cut. */
async function attempt(
  keeper: StandbyKeeper,
  listing: Listing,
  seq: number,
  cut?: Cut,
): Promise<boolean | null> {
  await keeper.answer(STANDBY_HELLO_ORDER, []);
  const files = filesOf(listing);
  const { lacks } = (await keeper.answer(STANDBY_LACKS_ORDER, [{ files }])) as { lacks: number[] };
  if (cut === "listed") return null;
  const sent = lacks.map((index) => files[index] as StandbyFile);
  if (sent.length)
    await keeper.answer(STANDBY_PACK_ORDER, [
      {
        files: sent,
        ...(await packBytes(
          Buffer.concat(sent.map(({ path }) => Buffer.from(listing[path] ?? ""))),
        )),
      },
    ]);
  if (cut === "crossed") return null;
  for (const [part, file] of files.entries()) {
    const { ok } = (await keeper.answer(STANDBY_FULL_ORDER, [
      { stream: STREAM, seq, at: seq, part, last: part === files.length - 1, files: [file] },
    ])) as { ok: boolean };
    if (!ok) return false;
    if (cut === part) return null;
  }
  return true;
}

/** Asks again after a refusal or a failure, as the home does; answers how many attempts it took. */
async function untilWhole(keeper: StandbyKeeper, listing: Listing, seq: number): Promise<number> {
  for (let tries = 1; tries <= 2; tries++)
    if (await attempt(keeper, listing, seq).catch(() => false)) return tries;
  throw new Error("the copy took no full copy in two attempts");
}

function textsUnder(dir: string, at = ""): Listing {
  const found: Listing = {};
  for (const entry of readdirSync(join(dir, at), { withFileTypes: true })) {
    const path = at ? `${at}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const inside = textsUnder(dir, path);
      if (Object.keys(inside).length) Object.assign(found, inside);
      else found[path] = "an empty folder";
    } else found[path] = readFileSync(join(dir, path), "utf8");
  }
  return found;
}

const keeperIn = (workDir: string) =>
  new StandbyKeeper({
    workDir,
    log: (line) => {
      throw new Error(line);
    },
  });

// The rule, from the issue and docs/devices.md, "A full copy": whatever a
// full copy given up before left, and whatever changed or restarted since,
// the copy put in place holds exactly the files and bytes last listed.
//
// Every pair of these records, each one a way a record differs from the
// others: the attempt given up on the first, at each of its cuts, on a
// computer with a copy or none, the app there restarted after it or not.
const RECORDS: Listing[] = [
  { "tasks/a": "one", "tasks/b": "two", "tasks/c": "three" },
  { "tasks/a": "one", "tasks/b": "two, changed", "tasks/c": "three" },
  { "tasks/a": "one", "tasks/c": "three" },
  { "tasks/a": "three", "tasks/b": "one", "tasks/new/d": "one" },
  // A file where a folder was, and a name in other letters.
  { tasks: "a file", "notes/a": "one", "notes/b": "two" },
  { "tasks/A": "one", "tasks/b": "two", "tasks/c": "three" },
];
const CUTS: Cut[] = ["listed", "crossed", 0, 1];

it("a full copy after one given up at any point holds exactly what was listed last, and keeps no blob it does not name", async () => {
  let cases = 0;
  const wrong: string[] = [];
  for (const [first, before] of RECORDS.entries())
    for (const [then, after] of RECORDS.entries())
      for (const cut of CUTS)
        for (const had of [false, true])
          for (const restarted of [false, true]) {
            cases += 1;
            const label = JSON.stringify({ first, then, cut, had, restarted });
            const workDir = scratchDir("infinitary-standby-resume-");
            let keeper = keeperIn(workDir);
            if (had) await untilWhole(keeper, RECORDS[0] as Listing, 1);
            // A path in the way of a new one may refuse the attempt; the copy there stays as it was.
            await attempt(keeper, before, 2, cut).catch(() => null);
            if (restarted) keeper = keeperIn(workDir);

            await attempt(keeper, after, 3, "listed");
            const blobs = join(workDir, STANDBY_DIR, "blobs");
            const needed = new Set(filesOf(after).map(({ sha256 }) => sha256));
            for (const name of existsSync(blobs) ? readdirSync(blobs) : [])
              if (!needed.has(name)) wrong.push(`${label}: kept a blob it does not name`);

            await untilWhole(keeper, after, 3);
            const copy = textsUnder(join(workDir, STANDBY_DIR, STANDBY_COPY));
            const expected = Object.entries(after).sort();
            if (JSON.stringify(Object.entries(copy).sort()) !== JSON.stringify(expected))
              wrong.push(`${label}: holds ${JSON.stringify(copy)}`);
            if (readStandbyState(workDir).seq !== 3) wrong.push(`${label}: is not at change 3`);
          }
  expect(wrong).toEqual([]);
  expect(cases).toBe(6 * 6 * 4 * 2 * 2);
}, 60_000);

it("a full copy asked again leaves each file the attempt before already put in place as it is", async () => {
  const workDir = scratchDir("infinitary-standby-kept-");
  const keeper = keeperIn(workDir);
  const listing = { "tasks/a": "one", "tasks/b": "two", "tasks/c": "three" };
  await attempt(keeper, listing, 1, 1);
  const changedAt = (folder: string, path: string) =>
    statSync(join(workDir, STANDBY_DIR, folder, path), { bigint: true }).ctimeNs;
  const put = changedAt("incoming", "tasks/a");

  expect(await attempt(keeper, { ...listing, "tasks/b": "two, changed" }, 2)).toBe(true);

  expect(changedAt(STANDBY_COPY, "tasks/a")).toBe(put);
  expect(textsUnder(join(workDir, STANDBY_DIR, STANDBY_COPY))).toEqual({
    ...listing,
    "tasks/b": "two, changed",
  });
});

it("a file an attempt could not replace is still let go once the record no longer names it", async () => {
  const workDir = scratchDir("infinitary-standby-refused-");
  const keeper = keeperIn(workDir);
  await attempt(keeper, { "tasks/a": "one", "tasks/b": "two", "tasks/c": "three" }, 1, 1);
  const changed = { "tasks/a": "one", "tasks/b": "two, changed", "tasks/c": "three" };
  await attempt(keeper, changed, 2, "crossed");
  renameSync(
    join(workDir, STANDBY_DIR, "blobs", sha256Of(Buffer.from("two, changed"))),
    join(workDir, "lost"),
  );
  const [a, b] = filesOf(changed) as [StandbyFile, StandbyFile];
  const order = { stream: STREAM, seq: 2, at: 2, part: 0, last: false, files: [a, b] };
  expect(await keeper.answer(STANDBY_FULL_ORDER, [order])).toEqual({ ok: false });

  const listing = { "tasks/a": "one", "tasks/c": "three" };
  await untilWhole(keeper, listing, 3);

  expect(textsUnder(join(workDir, STANDBY_DIR, STANDBY_COPY))).toEqual(listing);
});

it("the computer goes on answering between any two files a full copy puts in place, and while what it replaced is removed", async () => {
  const workDir = scratchDir("infinitary-standby-answering-");
  const keeper = keeperIn(workDir);
  const FILES = 300;
  const listing = Object.fromEntries(
    Array.from({ length: FILES }, (_, index) => [`many/${index}`, `file ${index}`]),
  );
  await attempt(keeper, listing, 1, "crossed");

  const at = join(workDir, STANDBY_DIR);
  const count = (dir: string) => {
    try {
      return readdirSync(dir).length;
    } catch {
      return 0;
    }
  };
  /** Files put in place, then files removed, as each turn of the event loop finds them. */
  const seen = { placed: [0], left: [FILES] };
  let watching = true;
  const look = () => {
    if (!watching) return;
    const placed = count(join(at, "incoming", "many"));
    if (placed) seen.placed.push(placed);
    const aside = readdirSync(at).find((name) => name.startsWith("going-"));
    if (aside) seen.left.push(count(join(at, aside)));
    setImmediate(look);
  };
  setImmediate(look);
  await keeper.answer(STANDBY_FULL_ORDER, [
    { stream: STREAM, seq: 1, at: 1, part: 0, last: true, files: filesOf(listing) },
  ]);
  await expect.poll(() => readdirSync(at).sort()).toEqual([STANDBY_COPY, "state.json"]);
  watching = false;

  const most = (counts: number[]) =>
    Math.max(...counts.slice(1).map((next, index) => Math.abs(next - (counts[index] as number))));
  expect(seen.placed.at(-1)).toBeGreaterThan(FILES - 3);
  expect(most(seen.placed)).toBeLessThanOrEqual(2);
  expect(seen.left.at(-1)).toBeLessThan(3);
  expect(most(seen.left)).toBeLessThanOrEqual(2);
});

it("a folder a stop left on its way out is removed at the next start", async () => {
  const workDir = scratchDir("infinitary-standby-left-");
  const listing = { "tasks/a": "one" };
  await untilWhole(keeperIn(workDir), listing, 1);
  const at = join(workDir, STANDBY_DIR);
  mkdirSync(join(at, "blobs", "deep"), { recursive: true });
  writeFileSync(join(at, "blobs", "deep", "x"), "x");
  renameSync(join(at, "blobs"), join(at, "going-0"));

  keeperIn(workDir);

  await expect.poll(() => readdirSync(at).sort()).toEqual([STANDBY_COPY, "state.json"]);
  expect(textsUnder(join(at, STANDBY_COPY))).toEqual(listing);
});

it("an order of a full copy names at most a gigabyte, but for one larger file, and every file once in order", () => {
  const GIB = 1024 ** 3;
  expect(FULL_PART_BYTES).toBe(GIB);
  const sizes = [GIB / 2, GIB / 2, 1, 3 * GIB, 0, 5];
  expect(fullParts(sizes.map((size) => ({ size }))).map((part) => part.map((f) => f.size))).toEqual(
    [[GIB / 2, GIB / 2], [1], [3 * GIB], [0, 5]],
  );
  const small = Array.from({ length: 4097 }, () => ({ size: 1 }));
  expect(fullParts(small).map((part) => part.length)).toEqual([4096, 1]);
  expect(fullParts([])).toEqual([[]]);
});

it("restart recovery validates whole-file blobs by streaming and refuses corrupt or wrong-size blobs", async () => {
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) & 0xff;
  const sha256 = sha256Of(payload);

  // 1. Corrupt blob on disk is rejected during recover() and never written to the copy.
  const corruptDir = scratchDir("infinitary-standby-redo-corrupt-");
  await untilWhole(keeperIn(corruptDir), { "tasks/a": "one" }, 1);
  const corruptAt = join(corruptDir, STANDBY_DIR);
  mkdirSync(join(corruptAt, "blobs"), { recursive: true });
  const bad = Buffer.from(payload);
  bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 0xff;
  writeFileSync(join(corruptAt, "blobs", sha256), bad);
  writeFileSync(
    join(corruptAt, "redo.json"),
    JSON.stringify({
      stream: STREAM,
      from: 1,
      through: 2,
      at: 2,
      changes: [
        {
          kind: "file",
          seq: 2,
          at: 2,
          path: "crewmates/t9/blob.bin",
          sha256,
          size: payload.length,
        },
      ],
    }),
  );
  const logs: string[] = [];
  new StandbyKeeper({ workDir: corruptDir, log: (line) => logs.push(line) });
  expect(readStandbyState(corruptDir)).toEqual({ stream: null, seq: 0, at: null });
  expect(existsSync(join(corruptAt, STANDBY_COPY, "crewmates", "t9", "blob.bin"))).toBe(false);
  expect(logs.some((line) => line.includes("could not be recovered"))).toBe(true);

  // 2. Valid SHA-256 blob with mismatched declared size in redo.json is rejected.
  const wrongSizeDir = scratchDir("infinitary-standby-redo-size-");
  await untilWhole(keeperIn(wrongSizeDir), { "tasks/a": "one" }, 1);
  const wrongSizeAt = join(wrongSizeDir, STANDBY_DIR);
  mkdirSync(join(wrongSizeAt, "blobs"), { recursive: true });
  writeFileSync(join(wrongSizeAt, "blobs", sha256), payload);
  writeFileSync(
    join(wrongSizeAt, "redo.json"),
    JSON.stringify({
      stream: STREAM,
      from: 1,
      through: 2,
      at: 2,
      changes: [
        {
          kind: "file",
          seq: 2,
          at: 2,
          path: "crewmates/t9/blob.bin",
          sha256,
          size: payload.length - 1,
        },
      ],
    }),
  );
  const wrongSizeLogs: string[] = [];
  new StandbyKeeper({ workDir: wrongSizeDir, log: (line) => wrongSizeLogs.push(line) });
  expect(readStandbyState(wrongSizeDir)).toEqual({ stream: null, seq: 0, at: null });
  expect(existsSync(join(wrongSizeAt, STANDBY_COPY, "crewmates", "t9", "blob.bin"))).toBe(false);
  expect(wrongSizeLogs.some((line) => line.includes("another size"))).toBe(true);

  // 3. Valid multi-chunk blob recovers via bounded readSync chunks and never calls readFileSync on the blob.
  const validDir = scratchDir("infinitary-standby-redo-valid-");
  await untilWhole(keeperIn(validDir), { "tasks/a": "one" }, 1);
  const validAt = join(validDir, STANDBY_DIR);
  mkdirSync(join(validAt, "blobs"), { recursive: true });
  writeFileSync(join(validAt, "blobs", sha256), payload);
  writeFileSync(
    join(validAt, "redo.json"),
    JSON.stringify({
      stream: STREAM,
      from: 1,
      through: 2,
      at: 2,
      changes: [
        {
          kind: "file",
          seq: 2,
          at: 2,
          path: "crewmates/t9/blob.bin",
          sha256,
          size: payload.length,
        },
      ],
    }),
  );
  const wholeBlobReads: string[] = [];
  const chunkLengths: number[] = [];
  new StandbyKeeper({
    workDir: validDir,
    log: (line) => {
      throw new Error(line);
    },
    blobIo: {
      readFileSync: ((path: Parameters<typeof readFileSync>[0], options?: never) => {
        wholeBlobReads.push(String(path));
        return readFileSync(path, options);
      }) as typeof readFileSync,
      readSync: ((
        fd: number,
        buffer: NodeJS.ArrayBufferView,
        offset: number,
        length: number,
        position: number | bigint | null,
      ) => {
        chunkLengths.push(length);
        return readSync(fd, buffer, offset, length, position);
      }) as typeof readSync,
    },
  });
  expect(wholeBlobReads).toEqual([]);
  expect(chunkLengths.length).toBeGreaterThanOrEqual(payload.length / BLOB_VERIFY_CHUNK_BYTES);
  expect(Math.max(...chunkLengths)).toBeLessThanOrEqual(BLOB_VERIFY_CHUNK_BYTES);
  const recovered = join(validAt, STANDBY_COPY, "crewmates", "t9", "blob.bin");
  expect(readFileSync(recovered).equals(payload)).toBe(true);
  expect(readStandbyState(validDir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
  expect(existsSync(join(validAt, "redo.json"))).toBe(false);
  expect(existsSync(join(validAt, "blobs", sha256))).toBe(false);
});

it("applies pages and append deltas in place on standby/copy without copying the whole file", async () => {
  const workDir = scratchDir("infinitary-standby-inplace-delta-");
  const keeper = keeperIn(workDir);
  const pageSize = 4096;
  const initialDb = Buffer.alloc(pageSize * 8, 0x11).toString("latin1");
  const initialLog = "line-1\n";
  await untilWhole(keeper, { "firstmate.db": initialDb, "tasks/log.jsonl": initialLog }, 1);
  await expect
    .poll(() => readdirSync(join(workDir, STANDBY_DIR)).sort())
    .toEqual([STANDBY_COPY, "state.json"]);
  const copyDir = join(workDir, STANDBY_DIR, STANDBY_COPY);
  const dbPath = join(copyDir, "firstmate.db");
  const logPath = join(copyDir, "tasks/log.jsonl");
  const dbInoBefore = statSync(dbPath, { bigint: true }).ino;
  const logInoBefore = statSync(logPath, { bigint: true }).ino;

  const updatedPage = Buffer.alloc(pageSize, 0x22);
  const appended = Buffer.from("line-2\n", "utf8");
  const answer = await keeper.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 1,
      through: 3,
      at: 3,
      changes: [
        {
          kind: "pages",
          seq: 2,
          at: 2,
          path: "firstmate.db",
          pageSize,
          dbPages: 8,
          pages: [{ pgno: 2, data: updatedPage.toString("base64") }],
        },
        {
          kind: "append",
          seq: 3,
          at: 3,
          path: "tasks/log.jsonl",
          offset: Buffer.byteLength(initialLog),
          data: appended.toString("base64"),
        },
      ],
    },
  ]);
  expect(answer).toEqual({ ok: true, stream: STREAM, seq: 3 });
  expect(statSync(dbPath, { bigint: true }).ino).toBe(dbInoBefore);
  expect(statSync(logPath, { bigint: true }).ino).toBe(logInoBefore);
  expect(
    readFileSync(dbPath)
      .subarray(pageSize, pageSize * 2)
      .equals(updatedPage),
  ).toBe(true);
  expect(readFileSync(logPath, "utf8")).toBe("line-1\nline-2\n");
  expect(readdirSync(join(workDir, STANDBY_DIR)).sort()).toEqual([STANDBY_COPY, "state.json"]);
});

it("dropCopy writes NO_COPY before deleting redo.json and copy readers reject an unresolved redo.json on peer and sole-keeper takeover", async () => {
  const baseListing: Listing = {
    "tasks/a": "one",
    "tasks/b": "two",
    "devices/standbys.json": JSON.stringify({
      version: 1,
      standbys: [
        { deviceId: "peer-a", copyAt: 1 },
        { deviceId: "peer-b", copyAt: 1 },
      ],
      dropping: [],
    }),
    "devices/returning.json": JSON.stringify({ version: 1, deviceId: "old-home", name: "Home" }),
    "devices/names.json": JSON.stringify({
      version: 1,
      names: { "peer-a": "Peer A", "peer-b": "Peer B" },
    }),
  };
  const homeInfo = {
    name: "Home",
    from: { userData: "/tmp/home-user-data", homeDir: "/tmp/home" },
    projects: [],
    signIns: { providers: [], forges: [] },
    homeNumber: 1,
    stream: STREAM,
    seq: 1,
    at: 1,
    copies: [],
  };

  // 1. Normal dropCopy() writes NO_COPY while redo.json is STILL present, then deletes redo.json.
  const orderDir = scratchDir("infinitary-standby-drop-order-");
  await untilWhole(keeperIn(orderDir), baseListing, 1);
  let redoPresentDuringNoCopyWrite: boolean | null = null;
  const orderKeeper = new StandbyKeeper({
    workDir: orderDir,
    log: () => {},
    writeState: (file, content) => {
      if (JSON.parse(content).stream === null) {
        redoPresentDuringNoCopyWrite = existsSync(join(orderDir, STANDBY_DIR, "redo.json"));
      }
      writePrivate(file, content);
    },
  });
  const missingSha = sha256Of(Buffer.from("missing-blob"));
  const dropRes = await orderKeeper.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 1,
      through: 2,
      at: 2,
      changes: [
        {
          kind: "file",
          seq: 2,
          at: 2,
          path: "tasks/a",
          sha256: missingSha,
          size: 12,
        },
      ],
    },
  ]);
  expect(dropRes).toEqual({ ok: false, stream: null, seq: 0 });
  expect(redoPresentDuringNoCopyWrite).toBe(true);
  expect(existsSync(join(orderDir, STANDBY_DIR, "redo.json"))).toBe(false);
  expect(readStandbyState(orderDir)).toEqual({ stream: null, seq: 0, at: null });

  // 2. Failed NO_COPY write after partial mutation leaves redo.json on disk and blocks both
  // sole-keeper takeover and peer selection (even when raw state.json has a higher seq).
  const peerADir = scratchDir("infinitary-standby-peera-");
  const peerBDir = scratchDir("infinitary-standby-peerb-");
  const seedA = keeperIn(peerADir);
  await untilWhole(seedA, baseListing, 5);
  await seedA.answer(STANDBY_HOME_ORDER, [homeInfo]);
  const seedB = keeperIn(peerBDir);
  await untilWhole(seedB, baseListing, 1);
  await seedB.answer(STANDBY_HOME_ORDER, [homeInfo]);

  const keeperA = new StandbyKeeper({
    workDir: peerADir,
    log: () => {},
    writeState: (file, content) => {
      if (JSON.parse(content).stream === null) throw new Error("ENOSPC: state write failed");
      writePrivate(file, content);
    },
  });
  const mutatedBytes = Buffer.from("mutated-half", "utf8");
  const partialRes = await keeperA.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 5,
      through: 7,
      at: 7,
      changes: [
        {
          kind: "file",
          seq: 6,
          at: 6,
          path: "tasks/a",
          sha256: sha256Of(mutatedBytes),
          size: mutatedBytes.length,
          data: mutatedBytes.toString("base64"),
        },
        {
          kind: "file",
          seq: 7,
          at: 7,
          path: "tasks/b",
          sha256: missingSha,
          size: 12,
        },
      ],
    },
  ]);
  expect(partialRes).toEqual({ ok: false, stream: null, seq: 0 });
  // Copy was mutated partway and raw state.json still holds seq 5, while redo.json remains.
  expect(readFileSync(join(peerADir, STANDBY_DIR, STANDBY_COPY, "tasks", "a"), "utf8")).toBe(
    "mutated-half",
  );
  expect(JSON.parse(readFileSync(join(peerADir, STANDBY_DIR, "state.json"), "utf8")).seq).toBe(5);
  expect(existsSync(join(peerADir, STANDBY_DIR, "redo.json"))).toBe(true);
  // Every reader rejects the copy because redo.json is unresolved.
  expect(readStandbyState(peerADir)).toEqual({ stream: null, seq: 0, at: null });
  expect(await keeperA.answer(STANDBY_HELLO_ORDER, [])).toEqual({
    stream: null,
    seq: 0,
    at: null,
  });

  // Sole-keeper takeover on Peer A refuses.
  let arrivedA = 0;
  const soleA = new TakeOverHere({
    workDir: peerADir,
    own: async () => ({ deviceId: "peer-a", name: "Peer A" }),
    homeNumber: () => 1,
    inReach: () => false,
    firstMateHere: async () => false,
    arrive: async () => {
      arrivedA += 1;
      return { addresses: [] };
    },
    filesOf: (move) => join(scratchDir("infinitary-takeover-a-"), move),
    started: () => {},
    log: () => {},
    lookMs: 10,
  });
  soleA.start();
  try {
    const soleAnswer = await askTakeOver(peerADir, "11111111-1111-4111-8111-111111111111", {
      look: () => soleA.look(),
      lookMs: 10,
    });
    expect(soleAnswer.state).toBe("refused");
    expect(arrivedA).toBe(0);
  } finally {
    soleA.dispose();
  }

  // Peer takeover on Peer B asks Peer A via StandbyPeers; Peer A advertises stream: null so
  // Peer B keeps its own intact seq 1 copy instead of importing Peer A's half-mutated seq 5.
  const peersA = new StandbyPeers({
    workDir: peerADir,
    own: { deviceId: "peer-a", key: "", cert: "" },
    hosts: () => [],
    port: 0,
    homeNumber: () => 1,
    log: () => {},
  });
  try {
    expect(await peersA.answerCopy(COPY_WHERE_ORDER, [])).toEqual({
      stream: null,
      seq: 0,
      at: null,
      homeNumber: 1,
    });
    const laidOutRoot = scratchDir("infinitary-takeover-b-");
    let laidOutMove = "";
    const peerB = new TakeOverHere({
      workDir: peerBDir,
      own: async () => ({ deviceId: "peer-b", name: "Peer B" }),
      homeNumber: () => 1,
      inReach: () => false,
      firstMateHere: async () => false,
      copies: {
        inReach: () => [{ deviceId: "peer-a", name: "Peer A", gathers: true }],
        ask: (_id, channel, args) => peersA.answerCopy(channel, args),
      },
      arrive: async ({ move }) => {
        laidOutMove = move;
        return { addresses: ["127.0.0.1:1"] };
      },
      filesOf: (move) => join(laidOutRoot, move),
      started: () => {},
      log: () => {},
      lookMs: 10,
    });
    peerB.start();
    try {
      const peerAnswer = await askTakeOver(peerBDir, "22222222-2222-4222-8222-222222222222", {
        look: () => peerB.look(),
        lookMs: 10,
      });
      expect(peerAnswer.state).toBe("started");
      expect(readFileSync(join(laidOutRoot, laidOutMove, "tasks", "a"), "utf8")).toBe("one");
    } finally {
      peerB.dispose();
    }
  } finally {
    peersA.stop();
  }

  // 3. Crash cut: unresolved redo.json on disk before dropCopy runs is rejected by readStandbyState,
  // StandbyPeers, and sole-keeper TakeOverHere alike.
  const crashDir = scratchDir("infinitary-standby-crash-cut-");
  const seedCrash = keeperIn(crashDir);
  await untilWhole(seedCrash, baseListing, 5);
  await seedCrash.answer(STANDBY_HOME_ORDER, [homeInfo]);
  writeFileSync(join(crashDir, STANDBY_DIR, STANDBY_COPY, "tasks", "a"), "crashed-half");
  writeFileSync(
    join(crashDir, STANDBY_DIR, "redo.json"),
    JSON.stringify({ stream: STREAM, from: 5, through: 6, at: 6, changes: [] }),
  );
  expect(readStandbyState(crashDir)).toEqual({ stream: null, seq: 0, at: null });
  const peersCrash = new StandbyPeers({
    workDir: crashDir,
    own: { deviceId: "peer-c", key: "", cert: "" },
    hosts: () => [],
    port: 0,
    homeNumber: () => 1,
    log: () => {},
  });
  try {
    expect(await peersCrash.answerCopy(COPY_WHERE_ORDER, [])).toEqual({
      stream: null,
      seq: 0,
      at: null,
      homeNumber: 1,
    });
  } finally {
    peersCrash.stop();
  }
  const soleCrash = new TakeOverHere({
    workDir: crashDir,
    own: async () => ({ deviceId: "peer-c", name: "Peer C" }),
    homeNumber: () => 1,
    inReach: () => false,
    firstMateHere: async () => false,
    arrive: async () => ({ addresses: [] }),
    filesOf: (move) => join(scratchDir("infinitary-takeover-c-"), move),
    started: () => {},
    log: () => {},
    lookMs: 10,
  });
  soleCrash.start();
  try {
    const crashAnswer = await askTakeOver(crashDir, "33333333-3333-4333-8333-333333333333", {
      look: () => soleCrash.look(),
      lookMs: 10,
    });
    expect(crashAnswer.state).toBe("refused");
  } finally {
    soleCrash.dispose();
  }
});

it("loops writeSync on positive short writes for pages and append deltas and fails cleanly on zero progress", async () => {
  const pageSize = 4096;
  const initialDb = Buffer.alloc(pageSize * 4, 0x11).toString("latin1");
  const initialLog = "line-1\n";

  // 1. Positive short writes (capped to 1000 bytes for pages, 3 bytes for append) complete in full.
  const okDir = scratchDir("infinitary-standby-shortwrite-ok-");
  await untilWhole(
    keeperIn(okDir),
    { "firstmate.db": initialDb, "tasks/log.jsonl": initialLog },
    1,
  );
  const copyDir = join(okDir, STANDBY_DIR, STANDBY_COPY);
  const dbPath = join(copyDir, "firstmate.db");
  const logPath = join(copyDir, "tasks/log.jsonl");
  const dbIno = statSync(dbPath, { bigint: true }).ino;
  const logIno = statSync(logPath, { bigint: true }).ino;
  const writeSizes: number[] = [];
  const shortKeeper = new StandbyKeeper({
    workDir: okDir,
    log: (line) => {
      throw new Error(line);
    },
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
        const requested = length ?? buffer.byteLength;
        const cap = requested > 64 ? 1000 : 3;
        const slice = Math.min(requested, cap);
        writeSizes.push(slice);
        return writeSync(fd, buffer, offset ?? 0, slice, position ?? null);
      }) as typeof writeSync,
    },
  });
  const pagePayload = Buffer.alloc(pageSize);
  for (let i = 0; i < pageSize; i += 1) pagePayload[i] = (i * 17 + 3) & 0xff;
  const appendPayload = Buffer.from("0123456789", "utf8");
  const okRes = await shortKeeper.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 1,
      through: 3,
      at: 3,
      changes: [
        {
          kind: "pages",
          seq: 2,
          at: 2,
          path: "firstmate.db",
          pageSize,
          dbPages: 4,
          pages: [{ pgno: 2, data: pagePayload.toString("base64") }],
        },
        {
          kind: "append",
          seq: 3,
          at: 3,
          path: "tasks/log.jsonl",
          offset: Buffer.byteLength(initialLog),
          data: appendPayload.toString("base64"),
        },
      ],
    },
  ]);
  expect(okRes).toEqual({ ok: true, stream: STREAM, seq: 3 });
  expect(writeSizes).toEqual([1000, 1000, 1000, 1000, 96, 3, 3, 3, 1]);
  expect(
    readFileSync(dbPath)
      .subarray(pageSize, pageSize * 2)
      .equals(pagePayload),
  ).toBe(true);
  expect(readFileSync(logPath, "utf8")).toBe("line-1\n0123456789");
  expect(statSync(dbPath, { bigint: true }).ino).toBe(dbIno);
  expect(statSync(logPath, { bigint: true }).ino).toBe(logIno);
  expect(existsSync(join(okDir, STANDBY_DIR, "redo.json"))).toBe(false);

  // 2. Positive short write followed by 0-byte progress throws before fsync/state advance on both pages and append.
  for (const kind of ["pages", "append"] as const) {
    const zeroDir = scratchDir(`infinitary-standby-shortwrite-zero-${kind}-`);
    await untilWhole(
      keeperIn(zeroDir),
      { "firstmate.db": initialDb, "tasks/log.jsonl": initialLog },
      1,
    );
    let calls = 0;
    const zeroKeeper = new StandbyKeeper({
      workDir: zeroDir,
      log: () => {},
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
          calls += 1;
          if (calls === 1) {
            const first = Math.min(length ?? buffer.byteLength, 2);
            return writeSync(fd, buffer, offset ?? 0, first, position ?? null);
          }
          return 0;
        }) as typeof writeSync,
      },
    });
    const change =
      kind === "pages"
        ? {
            kind: "pages" as const,
            seq: 2,
            at: 2,
            path: "firstmate.db",
            pageSize,
            dbPages: 4,
            pages: [{ pgno: 2, data: pagePayload.toString("base64") }],
          }
        : {
            kind: "append" as const,
            seq: 2,
            at: 2,
            path: "tasks/log.jsonl",
            offset: Buffer.byteLength(initialLog),
            data: appendPayload.toString("base64"),
          };
    const res = await zeroKeeper.answer(STANDBY_APPLY_ORDER, [
      { stream: STREAM, from: 1, through: 2, at: 2, changes: [change] },
    ]);
    expect(res).toEqual({ ok: false, stream: null, seq: 0 });
    expect(readStandbyState(zeroDir)).toEqual({ stream: null, seq: 0, at: null });
    expect(calls).toBe(2);
  }
});

it("TakeOverHere validates and lays out the local copy inside a shared CopyAccess boundary across own(), firstMateHere(), and concurrent apply", async () => {
  const baseListing: Listing = {
    "tasks/a": "keep-me",
    "tasks/b": "two",
    "devices/standbys.json": JSON.stringify({
      version: 1,
      standbys: [{ deviceId: "peer-a", copyAt: 5 }],
      dropping: [],
    }),
    "devices/returning.json": JSON.stringify({ version: 1, deviceId: "old-home", name: "Home" }),
    "devices/names.json": JSON.stringify({ version: 1, names: { "peer-a": "Peer A" } }),
  };
  const homeInfo = {
    name: "Home",
    from: { userData: "/tmp/home-user-data", homeDir: "/tmp/home" },
    projects: [],
    signIns: { providers: [], forges: [] },
    homeNumber: 1,
    stream: STREAM,
    seq: 5,
    at: 5,
    copies: [],
  };
  const missingSha = sha256Of(Buffer.from("missing-b"));

  // Orders A & B: queued failing APPLY removes tasks/a and fails on tasks/b (with NO_COPY write
  // refused so redo.json remains) while TakeOverHere is suspended in own() or firstMateHere().
  for (const pauseAt of ["own", "firstMateHere"] as const) {
    const workDir = scratchDir(`infinitary-takeover-race-${pauseAt}-`);
    const access = new CopyAccess();
    const seed = new StandbyKeeper({ workDir, access, log: () => {} });
    await untilWhole(seed, baseListing, 5);
    await seed.answer(STANDBY_HOME_ORDER, [homeInfo]);

    const keeper = new StandbyKeeper({
      workDir,
      access,
      log: () => {},
      writeState: (file, content) => {
        if (JSON.parse(content).stream === null) throw new Error("ENOSPC: NO_COPY refused");
        writePrivate(file, content);
      },
    });
    let arrived = 0;
    let applyRan = false;
    const runFailingApply = async () => {
      if (applyRan) return;
      applyRan = true;
      const res = await keeper.answer(STANDBY_APPLY_ORDER, [
        {
          stream: STREAM,
          from: 5,
          through: 7,
          at: 7,
          changes: [
            { kind: "gone", seq: 6, at: 6, path: "tasks/a" },
            { kind: "file", seq: 7, at: 7, path: "tasks/b", sha256: missingSha, size: 9 },
          ],
        },
      ]);
      expect(res).toEqual({ ok: false, stream: null, seq: 0 });
    };
    const takeOver = new TakeOverHere({
      workDir,
      access,
      own: async () => {
        if (pauseAt === "own") await runFailingApply();
        return { deviceId: "peer-a", name: "Peer A" };
      },
      homeNumber: () => 1,
      inReach: () => false,
      firstMateHere: async () => {
        if (pauseAt === "firstMateHere") await runFailingApply();
        return false;
      },
      arrive: async () => {
        arrived += 1;
        return { addresses: [] };
      },
      filesOf: (move) => join(scratchDir(`infinitary-takeover-out-${pauseAt}-`), move),
      started: () => {},
      log: () => {},
      lookMs: 10,
    });
    takeOver.start();
    try {
      const answer = await askTakeOver(
        workDir,
        pauseAt === "own"
          ? "44444444-4444-4444-8444-444444444444"
          : "55555555-5555-4555-8555-555555555555",
        { look: () => takeOver.look(), lookMs: 10 },
      );
      expect(applyRan).toBe(true);
      expect(existsSync(join(workDir, STANDBY_DIR, STANDBY_COPY, "tasks", "a"))).toBe(false);
      expect(existsSync(join(workDir, STANDBY_DIR, "redo.json"))).toBe(true);
      expect(answer.state).toBe("refused");
      expect(arrived).toBe(0);
    } finally {
      takeOver.dispose();
    }
  }

  // Order C: a valid complete APPLY advancing seq 5 -> 6 finishes during own(); TakeOverHere
  // lays out the new seq 6 generation and stamps take-over.json with seq 6 (never stale seq 5).
  const advDir = scratchDir("infinitary-takeover-race-adv-");
  const advAccess = new CopyAccess();
  const advKeeper = new StandbyKeeper({ workDir: advDir, access: advAccess, log: () => {} });
  await untilWhole(advKeeper, baseListing, 5);
  await advKeeper.answer(STANDBY_HOME_ORDER, [homeInfo]);
  const v6Bytes = Buffer.from("v6-complete", "utf8");
  const advOut = scratchDir("infinitary-takeover-out-adv-");
  let advMove = "";
  const advTakeOver = new TakeOverHere({
    workDir: advDir,
    access: advAccess,
    own: async () => {
      const res = await advKeeper.answer(STANDBY_APPLY_ORDER, [
        {
          stream: STREAM,
          from: 5,
          through: 6,
          at: 6,
          changes: [
            {
              kind: "file",
              seq: 6,
              at: 6,
              path: "tasks/a",
              sha256: sha256Of(v6Bytes),
              size: v6Bytes.length,
              data: v6Bytes.toString("base64"),
            },
          ],
        },
      ]);
      expect(res).toEqual({ ok: true, stream: STREAM, seq: 6 });
      return { deviceId: "peer-a", name: "Peer A" };
    },
    homeNumber: () => 1,
    inReach: () => false,
    firstMateHere: async () => false,
    arrive: async ({ move }) => {
      advMove = move;
      return { addresses: ["127.0.0.1:1"] };
    },
    filesOf: (move) => join(advOut, move),
    started: () => {},
    log: () => {},
    lookMs: 10,
  });
  advTakeOver.start();
  try {
    const advAnswer = await askTakeOver(advDir, "66666666-6666-4666-8666-666666666666", {
      look: () => advTakeOver.look(),
      lookMs: 10,
    });
    expect(advAnswer.state).toBe("started");
    expect(readFileSync(join(advOut, advMove, "tasks", "a"), "utf8")).toBe("v6-complete");
    expect(readTakeOver(join(advOut, advMove))?.seq).toBe(6);
  } finally {
    advTakeOver.dispose();
  }

  // Order D: a StandbyKeeper APPLY arriving while CopyAccess.read is held for local layout waits
  // behind CopyAccess so laid-out files and stamped seq stay mutually consistent.
  const concDir = scratchDir("infinitary-takeover-race-conc-");
  const concAccess = new CopyAccess();
  const concKeeper = new StandbyKeeper({ workDir: concDir, access: concAccess, log: () => {} });
  await untilWhole(concKeeper, baseListing, 5);
  await concKeeper.answer(STANDBY_HOME_ORDER, [homeInfo]);
  let releaseGate = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const holdRead = concAccess.read(async () => {
    await gate;
  });
  // Queue a destructive APPLY while CopyAccess.read is held: keeper MUST wait until read releases.
  const queuedApply = concKeeper.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 5,
      through: 6,
      at: 6,
      changes: [{ kind: "gone", seq: 6, at: 6, path: "tasks/a" }],
    },
  ]);
  const concOut = scratchDir("infinitary-takeover-out-conc-");
  let concMove = "";
  const concTakeOver = new TakeOverHere({
    workDir: concDir,
    access: concAccess,
    own: async () => ({ deviceId: "peer-a", name: "Peer A" }),
    homeNumber: () => 1,
    inReach: () => false,
    firstMateHere: async () => false,
    arrive: async ({ move }) => {
      concMove = move;
      return { addresses: ["127.0.0.1:1"] };
    },
    filesOf: (move) => join(concOut, move),
    started: () => {},
    log: () => {},
    lookMs: 10,
  });
  concTakeOver.start();
  try {
    const takeoverPromise = askTakeOver(concDir, "77777777-7777-4777-8777-777777777777", {
      look: () => concTakeOver.look(),
      lookMs: 10,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseGate();
    await holdRead;
    await queuedApply;
    const concAnswer = await takeoverPromise;
    expect(concAnswer.state).toBe("started");
    const stampedSeq = readTakeOver(join(concOut, concMove))?.seq;
    const hasA = existsSync(join(concOut, concMove, "tasks", "a"));
    // Whichever serialized order won, stamped seq and laid-out tasks/a MUST match one complete generation.
    expect(stampedSeq === 5 ? hasA : !hasA).toBe(true);
  } finally {
    concTakeOver.dispose();
  }
});

it("settles or invalidates prior full.json before a new full attempt writes incoming/, preventing incomplete B promotion on restart", async () => {
  const listingA: Listing = {
    "tasks/a": "A-one",
    "tasks/b": "A-two",
    "devices/standbys.json": JSON.stringify({
      version: 1,
      standbys: [{ deviceId: "peer-a", copyAt: 5 }],
      dropping: [],
    }),
    "devices/returning.json": JSON.stringify({ version: 1, deviceId: "old-home", name: "Home" }),
    "devices/names.json": JSON.stringify({ version: 1, names: { "peer-a": "Peer A" } }),
  };
  const listingB: Listing = {
    ...listingA,
    "tasks/a": "B-partial",
    "tasks/b": "B-missing-from-part0",
  };
  const homeInfo = {
    name: "Home",
    from: { userData: "/tmp/home-user-data", homeDir: "/tmp/home" },
    projects: [],
    signIns: { providers: [], forges: [] },
    homeNumber: 1,
    stream: STREAM,
    seq: 5,
    at: 5,
    copies: [],
  };

  const runScenario = async (mode: "both-fail" | "a-recovers" | "no-copy-only") => {
    const workDir = scratchDir(`infinitary-standby-full-marker-${mode}-`);
    let writePolicy: "fail-all" | "fail-marked-only" | "ok" = "fail-all";
    const keeper = new StandbyKeeper({
      workDir,
      log: () => {},
      writeState: (file, content) => {
        const parsed = JSON.parse(content) as { stream: string | null };
        if (writePolicy === "fail-all") throw new Error("ENOSPC: state write failed");
        if (writePolicy === "fail-marked-only" && parsed.stream !== null) {
          throw new Error("ENOSPC: marked state write failed");
        }
        writePrivate(file, content);
      },
    });
    await keeper.answer(STANDBY_HOME_ORDER, [homeInfo]);

    // Step 1: Full copy A (seq 5) swaps incoming -> copy, then fails state.json write leaving full.json(A).
    await expect(attempt(keeper, listingA, 5)).rejects.toThrow("ENOSPC");
    expect(existsSync(join(workDir, STANDBY_DIR, "full.json"))).toBe(true);
    expect(existsSync(join(workDir, STANDBY_DIR, "incoming"))).toBe(false);
    expect(readFileSync(join(workDir, STANDBY_DIR, STANDBY_COPY, "tasks", "a"), "utf8")).toBe(
      "A-one",
    );
    expect(readStandbyState(workDir)).toEqual({ stream: null, seq: 0, at: null });

    // Step 2: Home retries with full copy B (seq 8), sending ONLY non-final part 0 (tasks/a = "B-partial").
    writePolicy =
      mode === "both-fail" ? "fail-all" : mode === "a-recovers" ? "ok" : "fail-marked-only";
    const filesB = filesOf(listingB);
    await keeper.answer(STANDBY_HELLO_ORDER, []);
    await keeper.answer(STANDBY_LACKS_ORDER, [{ files: filesB }]);
    await keeper.answer(STANDBY_PACK_ORDER, [
      {
        files: filesB,
        ...(await packBytes(
          Buffer.concat(filesB.map(({ path }) => Buffer.from(listingB[path] ?? ""))),
        )),
      },
    ]);
    const part0 = [
      {
        stream: STREAM,
        seq: 8,
        at: 8,
        part: 0,
        last: false,
        files: [filesB[0] as StandbyFile],
      },
    ];
    if (mode === "both-fail") {
      await expect(keeper.answer(STANDBY_FULL_ORDER, part0)).rejects.toThrow("ENOSPC");
      // Must NOT have created incoming/ while full.json(A) remained on disk.
      expect(existsSync(join(workDir, STANDBY_DIR, "incoming"))).toBe(false);
    } else {
      expect(await keeper.answer(STANDBY_FULL_ORDER, part0)).toEqual({ ok: true });
      // Prior full.json(A) MUST have been retired before incoming/ received B's part 0.
      expect(existsSync(join(workDir, STANDBY_DIR, "full.json"))).toBe(false);
    }

    // Step 3: Restart with home unavailable (no further home orders), then inspect files + peer/local takeover.
    new StandbyKeeper({
      workDir,
      log: () => {},
      writeState: (file, content) => {
        if (mode === "both-fail") throw new Error("ENOSPC: still full on restart");
        writePrivate(file, content);
      },
    });
    const peers = new StandbyPeers({
      workDir,
      own: { deviceId: "peer-a", key: "", cert: "" },
      hosts: () => [],
      port: 0,
      homeNumber: () => 1,
      log: () => {},
    });
    const outRoot = scratchDir(`infinitary-takeover-full-marker-${mode}-`);
    let moveId = "";
    const takeOver = new TakeOverHere({
      workDir,
      own: async () => ({ deviceId: "peer-a", name: "Peer A" }),
      homeNumber: () => 1,
      inReach: () => false,
      firstMateHere: async () => false,
      arrive: async ({ move }) => {
        moveId = move;
        return { addresses: ["127.0.0.1:1"] };
      },
      filesOf: (move) => join(outRoot, move),
      started: () => {},
      log: () => {},
      lookMs: 10,
    });
    takeOver.start();
    try {
      const where = await peers.answerCopy(COPY_WHERE_ORDER, []);
      const answer = await askTakeOver(
        workDir,
        mode === "both-fail"
          ? "88888888-8888-4888-8888-888888888888"
          : mode === "a-recovers"
            ? "99999999-9999-4999-8999-999999999999"
            : "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        { look: () => takeOver.look(), lookMs: 10 },
      );
      if (mode === "a-recovers") {
        // Complete generation A survived intact; incomplete B part 0 was NEVER promoted under seq 5.
        expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 5, at: 5 });
        expect(where).toEqual({ stream: STREAM, seq: 5, at: 5, homeNumber: 1 });
        expect(readFileSync(join(workDir, STANDBY_DIR, STANDBY_COPY, "tasks", "a"), "utf8")).toBe(
          "A-one",
        );
        expect(readFileSync(join(workDir, STANDBY_DIR, STANDBY_COPY, "tasks", "b"), "utf8")).toBe(
          "A-two",
        );
        expect(answer.state).toBe("started");
        expect(readFileSync(join(outRoot, moveId, "tasks", "a"), "utf8")).toBe("A-one");
        expect(readFileSync(join(outRoot, moveId, "tasks", "b"), "utf8")).toBe("A-two");
      } else {
        // Neither peer nor local takeover may select an unverified or incomplete copy.
        expect(readStandbyState(workDir)).toEqual({ stream: null, seq: 0, at: null });
        expect(where).toEqual({ stream: null, seq: 0, at: null, homeNumber: 1 });
        expect(answer.state).toBe("refused");
        expect(readFileSync(join(workDir, STANDBY_DIR, STANDBY_COPY, "tasks", "a"), "utf8")).toBe(
          "A-one",
        );
      }
    } finally {
      takeOver.dispose();
      peers.stop();
    }
  };

  await runScenario("both-fail");
  await runScenario("a-recovers");
  await runScenario("no-copy-only");
});
