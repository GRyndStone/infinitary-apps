import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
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
import { expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { createKeyIdentity } from "../devices/identity";
import { packBytes, sha256Of } from "../homeMove/packs";
import {
  BLOB_VERIFY_CHUNK_BYTES,
  readStandbyState,
  STANDBY_COPY,
  STANDBY_DIR,
  StandbyKeeper,
} from "./keeper";
import { StandbyPeers } from "./peers";
import { FULL_PART_BYTES, fullParts } from "./stream";
import { readTakeOverAnswer, TakeOverHere, writeTakeOverAsk } from "./takeOver";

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

it("recovers an interrupted unsealed-to-sealed promotion from redo.json without mutating sealed copy before seal commits", async () => {
  const workDir = scratchDir("infinitary-keeper-unsealed-redo-");
  const at = join(workDir, STANDBY_DIR);
  const keeper = new StandbyKeeper({
    workDir,
    log: (line) => {
      throw new Error(line);
    },
  });
  await untilWhole(
    keeper,
    {
      "crewmates/t1/keep.txt": "sealed-keep",
      "crewmates/t2/child.txt": "sealed-child",
    },
    1,
  );
  // Unsealed partial apply removes t2 and appends to keep.txt in staging without mutating `copy/`.
  const partial = (await keeper.answer(
    STANDBY_APPLY_ORDER,
    [
      {
        stream: STREAM,
        from: 1,
        through: 2,
        at: 2,
        sealed: false,
        changes: [
          { kind: "gone", seq: 2, at: 2, path: "crewmates/t2" },
          {
            kind: "append",
            seq: 2,
            at: 2,
            path: "crewmates/t1/keep.txt",
            offset: "sealed-keep".length,
            data: Buffer.from("-more").toString("base64"),
          },
        ].map((c, idx) => ({ ...c, seq: idx === 0 ? 2 : 3 })),
      },
    ].map((o) => ({ ...o, through: 3 })),
  )) as { ok: boolean; seq: number };
  expect(partial).toEqual({ ok: true, stream: STREAM, seq: 3 });
  expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 1, at: 1 });
  expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
    "sealed-child",
  );
  expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
    "sealed-keep",
  );

  // Simulate a crash mid-promotion: write sealing redo.json after partial promotion deleted copy/t2,
  // before sealed state.json committed, then restart StandbyKeeper.
  const sealPayload = Buffer.from("recreated-child");
  const sealOrder = {
    stream: STREAM,
    from: 3,
    through: 4,
    at: 4,
    changes: [
      {
        kind: "file" as const,
        seq: 4,
        at: 4,
        path: "crewmates/t2/child.txt",
        sha256: sha256Of(sealPayload),
        size: sealPayload.length,
        data: sealPayload.toString("base64"),
      },
    ],
  };
  writeFileSync(join(at, "redo.json"), JSON.stringify(sealOrder));
  rmSync(join(at, STANDBY_COPY, "crewmates", "t2"), { recursive: true, force: true });

  new StandbyKeeper({
    workDir,
    log: (line) => {
      throw new Error(line);
    },
  });
  expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 4, at: 4 });
  expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
    "sealed-keep-more",
  );
  expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
    "recreated-child",
  );
  expect(existsSync(join(at, "unsealed"))).toBe(false);
  expect(existsSync(join(at, "unsealed-gone.jsonl"))).toBe(false);
  expect(existsSync(join(at, "unsealed-gone.json"))).toBe(false);
  expect(existsSync(join(at, "redo.json"))).toBe(false);
});

it("keeps the last complete sealed generation selectable through unsealed staging failure, post-tombstone promotion failure, state write failure with failed NO_COPY, and crash restart across peer and sole-keeper takeover", async () => {
  const modes = [
    "unsealed-state-fail",
    "promote-after-tombstone-fail",
    "promote-state-fail",
    "crash-restart-still-full",
    "crash-restart-recovers",
  ] as const;

  const homeRecord = {
    version: 1 as const,
    stream: STREAM,
    seq: 2,
    at: 2,
    name: "MacBook Pro",
    from: { userData: "/tmp/home", homeDir: "/Users/captain" },
    projects: [],
    signIns: { providers: [], forges: [] },
    homeNumber: 1,
    copies: [],
  };

  const verifyTakeOver = async (
    targetDir: string,
    targetId: string,
    expectedChild: string,
    expectedKeep: string,
    peer?: { id: string; workDir: string },
  ) => {
    let peers: StandbyPeers | undefined;
    if (peer) {
      const key = createKeyIdentity("Mac mini");
      peers = new StandbyPeers({
        workDir: peer.workDir,
        own: { deviceId: peer.id, key: key.key, cert: key.cert },
        hosts: () => [],
        port: 0,
        homeNumber: () => 1,
        log: () => {},
      });
    }
    const filesDir = scratchDir(`infinitary-keeper-to-${targetId}-`);
    const askId = `00000000-0000-4000-8000-${String(Date.now() + Math.floor(Math.random() * 99999))
      .slice(-12)
      .padStart(12, "0")}`;
    const here = new TakeOverHere({
      workDir: targetDir,
      own: async () => ({ deviceId: targetId, name: "Mac Studio" }),
      homeNumber: () => 1,
      inReach: () => false,
      firstMateHere: async () => false,
      filesOf: (move) => join(filesDir, move, "files"),
      arrive: async () => ({ addresses: ["127.0.0.1:7443"] }),
      started: () => {},
      ...(peer && peers
        ? {
            copies: {
              inReach: () => [{ deviceId: peer.id, name: "Mac mini", gathers: true }],
              ask: async (_deviceId, channel, args) =>
                JSON.parse(
                  JSON.stringify(await peers.answerCopy(channel, JSON.parse(JSON.stringify(args)))),
                ),
            },
          }
        : {}),
      log: () => {},
    });
    try {
      writeTakeOverAsk(targetDir, { version: 1, id: askId, at: Date.now() });
      here.start();
      await vi.waitFor(
        () => {
          const answer = readTakeOverAnswer(targetDir);
          expect(answer?.id).toBe(askId);
          expect(answer?.state).toBe("started");
        },
        { timeout: 4_000, interval: 20 },
      );
      const laid = join(filesDir, askId, "files");
      expect(readFileSync(join(laid, "crewmates", "t2", "child.txt"), "utf8")).toBe(expectedChild);
      expect(readFileSync(join(laid, "crewmates", "t1", "keep.txt"), "utf8")).toBe(expectedKeep);
    } finally {
      here.dispose();
      peers?.stop();
    }
  };

  for (const mode of modes) {
    // Seed an older peer at seq 1 so keeper at sealed seq 2 outranks it in peer selection.
    const olderDir = scratchDir(`infinitary-keeper-older-${mode}-`);
    const olderKeeper = new StandbyKeeper({ workDir: olderDir, log: () => {} });
    await untilWhole(
      olderKeeper,
      { "crewmates/t1/keep.txt": "older-keep", "crewmates/t2/child.txt": "older-child" },
      1,
    );
    await olderKeeper.answer(STANDBY_HOME_ORDER, [{ ...homeRecord, seq: 1, at: 1 }]);

    const workDir = scratchDir(`infinitary-keeper-fail-${mode}-`);
    const at = join(workDir, STANDBY_DIR);
    let failStep:
      | ((
          step:
            | "after-tombstone"
            | "after-first-staged"
            | "before-write-state"
            | "before-write-rewind"
            | "before-write-no-copy",
        ) => void)
      | undefined;
    const keeper = new StandbyKeeper({
      workDir,
      log: () => {},
      failStep: (step) => failStep?.(step),
    });
    await untilWhole(
      keeper,
      { "crewmates/t1/keep.txt": "sealed-keep", "crewmates/t2/child.txt": "sealed-child" },
      2,
    );
    await keeper.answer(STANDBY_HOME_ORDER, [homeRecord]);

    if (mode === "unsealed-state-fail") {
      // Failing unsealed state persistence (and NO_COPY) must leave untouched sealed seq 2 intact.
      failStep = (step) => {
        if (step === "before-write-state" || step === "before-write-no-copy") {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
      };
      const res = (await keeper.answer(STANDBY_APPLY_ORDER, [
        {
          stream: STREAM,
          from: 2,
          through: 3,
          at: 3,
          sealed: false,
          changes: [{ kind: "gone", seq: 3, at: 3, path: "crewmates/t2" }],
        },
      ])) as { ok: boolean };
      expect(res.ok).toBe(false);
      failStep = undefined;
      expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
        "sealed-child",
      );
      // Peer selection (olderPeer picking keeper) and sole-keeper takeover both recover sealed seq 2.
      await verifyTakeOver(olderDir, "older", "sealed-child", "sealed-keep", {
        id: "keeper",
        workDir,
      });
      await verifyTakeOver(workDir, "keeper", "sealed-child", "sealed-keep");
      // Restart keeps sealed seq 2 intact.
      new StandbyKeeper({ workDir, log: () => {} });
      expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
        "sealed-child",
      );
      continue;
    }

    // Stage parent tombstone + updated keep.txt in an unsealed partial apply.
    const stagedKeep = Buffer.from("staged-keep");
    const partial = (await keeper.answer(STANDBY_APPLY_ORDER, [
      {
        stream: STREAM,
        from: 2,
        through: 3,
        at: 3,
        sealed: false,
        changes: [{ kind: "gone", seq: 3, at: 3, path: "crewmates/t2" }],
      },
    ])) as { ok: boolean };
    expect(partial.ok).toBe(true);
    const partial2 = (await keeper.answer(STANDBY_APPLY_ORDER, [
      {
        stream: STREAM,
        from: 3,
        through: 4,
        at: 4,
        sealed: false,
        changes: [
          {
            kind: "file",
            seq: 4,
            at: 4,
            path: "crewmates/t1/keep.txt",
            sha256: sha256Of(stagedKeep),
            size: stagedKeep.length,
            data: stagedKeep.toString("base64"),
          },
        ],
      },
    ])) as { ok: boolean };
    expect(partial2.ok).toBe(true);

    const newChild = Buffer.from("recreated-child");
    const sealOrder = {
      stream: STREAM,
      from: 4,
      through: 5,
      at: 5,
      changes: [
        {
          kind: "file" as const,
          seq: 5,
          at: 5,
          path: "crewmates/t2/child.txt",
          sha256: sha256Of(newChild),
          size: newChild.length,
          data: newChild.toString("base64"),
        },
      ],
    };

    if (mode === "promote-after-tombstone-fail" || mode === "promote-state-fail") {
      // Inject low-disk failure AFTER tombstone moved copy/t2 out (or during sealed state persistence)
      // AND fail any NO_COPY write too: rollback must restore sealed copy/t2 bit-for-bit.
      failStep = (step) => {
        if (
          (mode === "promote-after-tombstone-fail" && step === "after-tombstone") ||
          (mode === "promote-state-fail" && step === "before-write-state") ||
          step === "before-write-no-copy"
        ) {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
      };
      const failedSeal = (await keeper.answer(STANDBY_APPLY_ORDER, [sealOrder])) as { ok: boolean };
      expect(failedSeal.ok).toBe(false);
      failStep = undefined;

      expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
        "sealed-child",
      );
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
        "sealed-keep",
      );
      await verifyTakeOver(olderDir, "older", "sealed-child", "sealed-keep", {
        id: "keeper",
        workDir,
      });
      await verifyTakeOver(workDir, "keeper", "sealed-child", "sealed-keep");
      // Restart keeps the restored sealed generation intact.
      new StandbyKeeper({ workDir, log: () => {} });
      expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
        "sealed-child",
      );
      continue;
    }

    // Simulate hard crash mid-promotion after copy/t2 moved to rollback/ and staged keep moved to copy/,
    // before sealed state.json committed.
    writeFileSync(join(at, "redo.json"), JSON.stringify(sealOrder));
    mkdirSync(join(at, "rollback", "crewmates"), { recursive: true });
    renameSync(join(at, STANDBY_COPY, "crewmates", "t2"), join(at, "rollback", "crewmates", "t2"));
    mkdirSync(join(at, "rollback", "crewmates", "t1"), { recursive: true });
    renameSync(
      join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"),
      join(at, "rollback", "crewmates", "t1", "keep.txt"),
    );
    writeFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), stagedKeep);

    if (mode === "crash-restart-still-full") {
      // Restart while disk still refuses state writes: recover() rolls back copy/ to sealed seq 2.
      new StandbyKeeper({
        workDir,
        log: () => {},
        failStep: (step) => {
          if (step === "before-write-state" || step === "before-write-no-copy") {
            throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
          }
        },
      });
      expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
        "sealed-child",
      );
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
        "sealed-keep",
      );
      await verifyTakeOver(olderDir, "older", "sealed-child", "sealed-keep", {
        id: "keeper",
        workDir,
      });
      await verifyTakeOver(workDir, "keeper", "sealed-child", "sealed-keep");
    } else {
      // Clean restart restores rollback baseline and finishes sealing redo.json cleanly.
      new StandbyKeeper({ workDir, log: () => {} });
      expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 5, at: 5 });
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
        "recreated-child",
      );
      expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
        "staged-keep",
      );
      expect(existsSync(join(at, "rollback"))).toBe(false);
      expect(existsSync(join(at, "promote"))).toBe(false);
      expect(existsSync(join(at, "unsealed"))).toBe(false);
      expect(existsSync(join(at, "redo.json"))).toBe(false);
    }
  }
});

it("bounds keeper tombstone visits and writes incremental journal lines across multi-batch bulk deletes before final seal", async () => {
  const workDir = scratchDir("infinitary-keeper-bulk-gone-");
  const at = join(workDir, STANDBY_DIR);
  const batchStats: { tombstoneVisits: number; journalLinesWritten: number }[] = [];
  const keeper = new StandbyKeeper({
    workDir,
    log: (line) => {
      throw new Error(line);
    },
    onUnsealedBatch: (stats) => batchStats.push(stats),
  });
  const seed: Listing = {
    "crewmates/keep.txt": "keep-me",
    "crewmates/t0/a.txt": "drop-a",
    "crewmates/t0/b.txt": "drop-b",
  };
  for (let i = 0; i < 10; i += 1) {
    seed[`crewmates/b1/f${i}.txt`] = `b1-${i}`;
    seed[`crewmates/b2/f${i}.txt`] = `b2-${i}`;
  }
  await untilWhole(keeper, seed, 1);

  // Batch 1: 2,000 unrelated leaf deletions under an open refusal (`sealed: false`).
  let seq = 1;
  const batch1Changes = Array.from({ length: 2_000 }, (_, i) => ({
    kind: "gone" as const,
    seq: ++seq,
    at: seq,
    path: `crewmates/b1/f${i}.txt`,
  }));
  const r1 = (await keeper.answer(STANDBY_APPLY_ORDER, [
    { stream: STREAM, from: 1, through: seq, at: seq, sealed: false, changes: batch1Changes },
  ])) as { ok: boolean; seq: number };
  expect(r1).toEqual({ ok: true, stream: STREAM, seq });
  expect(batchStats[0]?.tombstoneVisits).toBeLessThan(2_500);
  expect(batchStats[0]?.journalLinesWritten).toBe(2_000);

  // Batch 2: 2,000 MORE distinct leaf deletions plus a folder tombstone: visits stay O(|batch|)
  // and only Batch 2's 2,001 new tombstones append to the journal (never rewriting Batch 1's 2,000).
  const from2 = seq;
  const batch2Changes = [
    ...Array.from({ length: 2_000 }, (_, i) => ({
      kind: "gone" as const,
      seq: ++seq,
      at: seq,
      path: `crewmates/b2/f${i}.txt`,
    })),
    { kind: "gone" as const, seq: ++seq, at: seq, path: "crewmates/t0" },
  ];
  const r2 = (await keeper.answer(STANDBY_APPLY_ORDER, [
    { stream: STREAM, from: from2, through: seq, at: seq, sealed: false, changes: batch2Changes },
  ])) as { ok: boolean; seq: number };
  expect(r2).toEqual({ ok: true, stream: STREAM, seq });
  expect(batchStats[1]?.tombstoneVisits).toBeLessThan(2_500);
  expect(batchStats[1]?.journalLinesWritten).toBe(2_001);
  // Sealed copy still holds all original files until seal.
  expect(existsSync(join(at, STANDBY_COPY, "crewmates", "t0", "a.txt"))).toBe(true);
  expect(existsSync(join(at, STANDBY_COPY, "crewmates", "b1", "f0.txt"))).toBe(true);

  // Final seal promotes all accumulated tombstones cleanly and removes journal + overlay.
  const sealFrom = seq;
  const sealPayload = Buffer.from("final-ok");
  const r3 = (await keeper.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: sealFrom,
      through: ++seq,
      at: seq,
      changes: [
        {
          kind: "file",
          seq,
          at: seq,
          path: "crewmates/final.txt",
          sha256: sha256Of(sealPayload),
          size: sealPayload.length,
          data: sealPayload.toString("base64"),
        },
      ],
    },
  ])) as { ok: boolean; seq: number };
  expect(r3).toEqual({ ok: true, stream: STREAM, seq });
  expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq, at: seq });
  expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "keep.txt"), "utf8")).toBe("keep-me");
  expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "final.txt"), "utf8")).toBe("final-ok");
  expect(existsSync(join(at, STANDBY_COPY, "crewmates", "t0"))).toBe(false);
  expect(existsSync(join(at, STANDBY_COPY, "crewmates", "b1", "f0.txt"))).toBe(false);
  expect(existsSync(join(at, STANDBY_COPY, "crewmates", "b2", "f9.txt"))).toBe(false);
  expect(existsSync(join(at, "unsealed"))).toBe(false);
  expect(existsSync(join(at, "unsealed-gone.jsonl"))).toBe(false);
});

it("distinguishes committed vs unbegun renames in restoreFromRollback and preserves complete generation on ordinary sealed double persistence failure", async () => {
  const homeRecord = {
    version: 1 as const,
    stream: STREAM,
    seq: 2,
    at: 2,
    name: "MacBook Pro",
    from: { userData: "/tmp/home", homeDir: "/Users/captain" },
    projects: [],
    signIns: { providers: [], forges: [] },
    homeNumber: 1,
    copies: [],
  };
  const verifyBothTakeovers = async (
    olderDir: string,
    targetDir: string,
    expectedT2: string,
    expectedKeep: string,
  ) => {
    const verifyOne = async (
      runDir: string,
      runId: string,
      peer?: { id: string; workDir: string },
    ) => {
      let peers: StandbyPeers | undefined;
      if (peer) {
        const key = createKeyIdentity("Mac mini");
        peers = new StandbyPeers({
          workDir: peer.workDir,
          own: { deviceId: peer.id, key: key.key, cert: key.cert },
          hosts: () => [],
          port: 0,
          homeNumber: () => 1,
          log: () => {},
        });
      }
      const filesDir = scratchDir(`infinitary-keeper-r6-${runId}-`);
      const askId = `00000000-0000-4000-8000-${String(
        Date.now() + Math.floor(Math.random() * 99999),
      )
        .slice(-12)
        .padStart(12, "0")}`;
      const here = new TakeOverHere({
        workDir: runDir,
        own: async () => ({ deviceId: runId, name: "Mac Studio" }),
        homeNumber: () => 1,
        inReach: () => false,
        firstMateHere: async () => false,
        filesOf: (move) => join(filesDir, move, "files"),
        arrive: async () => ({ addresses: ["127.0.0.1:7443"] }),
        started: () => {},
        ...(peer && peers
          ? {
              copies: {
                inReach: () => [{ deviceId: peer.id, name: "Mac mini", gathers: true }],
                ask: async (_deviceId, channel, args) =>
                  JSON.parse(
                    JSON.stringify(
                      await peers.answerCopy(channel, JSON.parse(JSON.stringify(args))),
                    ),
                  ),
              },
            }
          : {}),
        log: () => {},
      });
      try {
        writeTakeOverAsk(runDir, { version: 1, id: askId, at: Date.now() });
        here.start();
        await vi.waitFor(
          () => {
            const ans = readTakeOverAnswer(runDir);
            expect(ans?.id).toBe(askId);
            expect(ans?.state).toBe("started");
          },
          { timeout: 5_000, interval: 20 },
        );
        expect(
          readFileSync(join(filesDir, askId, "files", "crewmates", "t2", "child.txt"), "utf8"),
        ).toBe(expectedT2);
        expect(
          readFileSync(join(filesDir, askId, "files", "crewmates", "t1", "keep.txt"), "utf8"),
        ).toBe(expectedKeep);
      } finally {
        here.dispose();
        peers?.stop();
      }
    };
    await verifyOne(olderDir, "older", { id: "target", workDir: targetDir });
    await verifyOne(targetDir, "target");
  };

  // 1. Earlier rename cut: crash after copy/t2 moved to rollback/, BEFORE copy/t1/keep.txt is moved.
  //    `promote/crewmates/t1/keep.txt` STILL exists and `rollback/crewmates/t1/keep.txt` does NOT exist.
  //    restoreFromRollback MUST NOT delete untouched `copy/crewmates/t1/keep.txt`!
  const cut1Dir = scratchDir("infinitary-keeper-cut1-");
  const cut1Older = scratchDir("infinitary-keeper-cut1-older-");
  const cut1At = join(cut1Dir, STANDBY_DIR);
  const cut1Keeper = new StandbyKeeper({ workDir: cut1Dir, log: () => {} });
  const cut1OlderKeeper = new StandbyKeeper({ workDir: cut1Older, log: () => {} });
  await untilWhole(
    cut1OlderKeeper,
    { "crewmates/t2/child.txt": "older-c", "crewmates/t1/keep.txt": "older-k" },
    1,
  );
  await untilWhole(
    cut1Keeper,
    { "crewmates/t2/child.txt": "sealed-child", "crewmates/t1/keep.txt": "sealed-keep" },
    2,
  );
  await cut1Keeper.answer(STANDBY_HOME_ORDER, [homeRecord]);
  await cut1OlderKeeper.answer(STANDBY_HOME_ORDER, [{ ...homeRecord, seq: 1, at: 1 }]);

  const stagedA = Buffer.from("staged-keep-v2");
  await cut1Keeper.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 2,
      through: 4,
      at: 4,
      sealed: false,
      changes: [
        { kind: "gone", seq: 3, at: 3, path: "crewmates/t2" },
        {
          kind: "file",
          seq: 4,
          at: 4,
          path: "crewmates/t1/keep.txt",
          sha256: sha256Of(stagedA),
          size: stagedA.length,
          data: stagedA.toString("base64"),
        },
      ],
    },
  ]);
  // Simulate crash right after tombstone `copy/t2 -> rollback/t2`, while `promote/t1/keep.txt` has NOT been moved yet.
  const cut1Seal = { stream: STREAM, from: 4, through: 5, at: 5, changes: [] };
  writeFileSync(join(cut1At, "redo.json"), JSON.stringify(cut1Seal));
  mkdirSync(join(cut1At, "promote", "crewmates", "t1"), { recursive: true });
  writeFileSync(join(cut1At, "promote", "crewmates", "t1", "keep.txt"), stagedA);
  writeFileSync(join(cut1At, "promote-manifest.json"), JSON.stringify(["crewmates/t1/keep.txt"]));
  mkdirSync(join(cut1At, "rollback", "crewmates"), { recursive: true });
  renameSync(
    join(cut1At, STANDBY_COPY, "crewmates", "t2"),
    join(cut1At, "rollback", "crewmates", "t2"),
  );
  // Notice: copy/crewmates/t1/keep.txt STILL has "sealed-keep" and rollback/crewmates/t1/keep.txt does NOT exist.
  new StandbyKeeper({
    workDir: cut1Dir,
    log: () => {},
    failStep: (step) => {
      if (
        step === "before-write-state" ||
        step === "before-write-rewind" ||
        step === "before-write-no-copy"
      ) {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }
    },
  });
  expect(readStandbyState(cut1Dir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
  expect(readFileSync(join(cut1At, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
    "sealed-keep",
  );
  expect(readFileSync(join(cut1At, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
    "sealed-child",
  );
  await verifyBothTakeovers(cut1Older, cut1Dir, "sealed-child", "sealed-keep");
  // Because `cut1Seal` had no overlay mutations (`changes: []`) and rewind failed with ENOSPC,
  // the acknowledged overlay at appliedSeq 4 stayed retained so retrying seal once disk frees
  // promotes the acked staged file and tombstones without losing them.
  const cut1Retry = new StandbyKeeper({ workDir: cut1Dir, log: () => {} });
  const cut1Res = (await cut1Retry.answer(STANDBY_APPLY_ORDER, [cut1Seal])) as { ok: boolean };
  expect(cut1Res.ok).toBe(true);
  expect(readStandbyState(cut1Dir)).toEqual({ stream: STREAM, seq: 5, at: 5 });
  expect(readFileSync(join(cut1At, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
    "staged-keep-v2",
  );
  expect(existsSync(join(cut1At, STANDBY_COPY, "crewmates", "t2"))).toBe(false);

  // 2. Ordinary sealed apply (`sealed` omitted): BOTH (a) mid-apply failure + failed NO_COPY AND
  //    (b) `before-write-state` failure + failed NO_COPY preserve complete sealed generation seq 2.
  for (const kind of ["mid-apply-and-no-copy", "write-state-and-no-copy"] as const) {
    const dir = scratchDir(`infinitary-keeper-sealed-dbl-${kind}-`);
    const olderDir = scratchDir(`infinitary-keeper-sealed-dbl-older-${kind}-`);
    const at = join(dir, STANDBY_DIR);
    let inject = false;
    const keeper = new StandbyKeeper({
      workDir: dir,
      log: () => {},
      failStep: (step) => {
        if (!inject) return;
        if (
          kind === "write-state-and-no-copy" &&
          (step === "before-write-state" || step === "before-write-no-copy")
        ) {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
        if (kind === "mid-apply-and-no-copy" && step === "before-write-no-copy") {
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
      },
    });
    const olderKeeper = new StandbyKeeper({ workDir: olderDir, log: () => {} });
    await untilWhole(
      olderKeeper,
      { "crewmates/t2/child.txt": "older-c", "crewmates/t1/keep.txt": "older-k" },
      1,
    );
    await untilWhole(
      keeper,
      { "crewmates/t2/child.txt": "sealed-child", "crewmates/t1/keep.txt": "sealed-keep" },
      2,
    );
    await keeper.answer(STANDBY_HOME_ORDER, [homeRecord]);
    await olderKeeper.answer(STANDBY_HOME_ORDER, [{ ...homeRecord, seq: 1, at: 1 }]);

    inject = true;
    const nextKeep = Buffer.from("mutated-keep-should-not-stick");
    const order =
      kind === "mid-apply-and-no-copy"
        ? {
            stream: STREAM,
            from: 2,
            through: 5,
            at: 5,
            changes: [
              { kind: "gone" as const, seq: 3, at: 3, path: "crewmates/t2" },
              {
                kind: "file" as const,
                seq: 4,
                at: 4,
                path: "crewmates/t1/keep.txt",
                sha256: sha256Of(nextKeep),
                size: nextKeep.length,
                data: nextKeep.toString("base64"),
              },
              // Fails mid-apply after prior changes staged into promote/ (never touching copy/).
              {
                kind: "append" as const,
                seq: 5,
                at: 5,
                path: "crewmates/missing.log",
                offset: 0,
                data: Buffer.from("x").toString("base64"),
              },
            ],
          }
        : {
            stream: STREAM,
            from: 2,
            through: 4,
            at: 4,
            changes: [
              { kind: "gone" as const, seq: 3, at: 3, path: "crewmates/t2" },
              {
                kind: "file" as const,
                seq: 4,
                at: 4,
                path: "crewmates/t1/keep.txt",
                sha256: sha256Of(nextKeep),
                size: nextKeep.length,
                data: nextKeep.toString("base64"),
              },
            ],
          };
    const res = (await keeper.answer(STANDBY_APPLY_ORDER, [order])) as { ok: boolean };
    expect(res.ok).toBe(false);
    inject = false;

    expect(readStandbyState(dir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
    expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
      "sealed-child",
    );
    expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
      "sealed-keep",
    );
    // Restart preserves exact sealed generation too.
    new StandbyKeeper({ workDir: dir, log: () => {} });
    expect(readStandbyState(dir)).toEqual({ stream: STREAM, seq: 2, at: 2 });
    expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t2", "child.txt"), "utf8")).toBe(
      "sealed-child",
    );
    expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
      "sealed-keep",
    );
    await verifyBothTakeovers(olderDir, dir, "sealed-child", "sealed-keep");
  }
});

it("handles short writes in appendLines and truncates a torn journal tail before appending across two restarts", async () => {
  const workDir = scratchDir("infinitary-keeper-torn-journal-");
  const at = join(workDir, STANDBY_DIR);
  let shortWriteCalls = 0;
  const shortWriter = (fd: number, buf: Buffer, offset: number, length: number): number => {
    shortWriteCalls += 1;
    // Write at most 3 bytes per call to exercise multi-chunk short-write looping.
    return writeSync(fd, buf, offset, Math.min(3, length));
  };
  const keeper1 = new StandbyKeeper({
    workDir,
    log: (line) => {
      throw new Error(line);
    },
    blobIo: { readSync, readFileSync, writeSync: shortWriter },
  });
  await untilWhole(
    keeper1,
    {
      "crewmates/t1/keep.txt": "keep-bytes",
      "crewmates/t1/del1.txt": "drop-one",
      "crewmates/t1/del2.txt": "drop-two",
    },
    1,
  );

  // Batch 1 (unsealed): delete del1.txt through short-writing appendLines.
  const b1 = (await keeper1.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 1,
      through: 2,
      at: 2,
      sealed: false,
      changes: [{ kind: "gone", seq: 2, at: 2, path: "crewmates/t1/del1.txt" }],
    },
  ])) as { ok: boolean; seq: number };
  expect(b1).toEqual({ ok: true, stream: STREAM, seq: 2 });
  expect(shortWriteCalls).toBeGreaterThan(3);

  // Inject an unterminated torn tail (no trailing newline) as an abrupt crash mid-append leaves.
  const journal = join(at, "unsealed-gone.jsonl");
  appendFileSync(journal, '"crewmates/t1/torn-par');
  expect(readFileSync(journal, "utf8")).toBe('"crewmates/t1/del1.txt"\n"crewmates/t1/torn-par');

  // Restart 1: loadUnsealedGone must truncate the torn tail BEFORE appending del2.txt.
  const beforeRestart1Calls = shortWriteCalls;
  const keeper2 = new StandbyKeeper({
    workDir,
    log: (line) => {
      throw new Error(line);
    },
    blobIo: { readSync, readFileSync, writeSync: shortWriter },
  });
  const b2 = (await keeper2.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 2,
      through: 3,
      at: 3,
      sealed: false,
      changes: [{ kind: "gone", seq: 3, at: 3, path: "crewmates/t1/del2.txt" }],
    },
  ])) as { ok: boolean; seq: number };
  expect(b2).toEqual({ ok: true, stream: STREAM, seq: 3 });
  expect(shortWriteCalls).toBeGreaterThan(beforeRestart1Calls + 3);
  expect(readFileSync(journal, "utf8")).toBe('"crewmates/t1/del1.txt"\n"crewmates/t1/del2.txt"\n');

  // Restart 2: must load BOTH del1.txt and del2.txt cleanly and remove both on final seal.
  const keeper3 = new StandbyKeeper({
    workDir,
    log: (line) => {
      throw new Error(line);
    },
  });
  const finalBytes = Buffer.from("sealed-final-bytes");
  const b3 = (await keeper3.answer(STANDBY_APPLY_ORDER, [
    {
      stream: STREAM,
      from: 3,
      through: 4,
      at: 4,
      changes: [
        {
          kind: "file",
          seq: 4,
          at: 4,
          path: "crewmates/t1/final.txt",
          sha256: sha256Of(finalBytes),
          size: finalBytes.length,
          data: finalBytes.toString("base64"),
        },
      ],
    },
  ])) as { ok: boolean; seq: number };
  expect(b3).toEqual({ ok: true, stream: STREAM, seq: 4 });
  expect(readStandbyState(workDir)).toEqual({ stream: STREAM, seq: 4, at: 4 });
  expect(existsSync(join(at, STANDBY_COPY, "crewmates", "t1", "del1.txt"))).toBe(false);
  expect(existsSync(join(at, STANDBY_COPY, "crewmates", "t1", "del2.txt"))).toBe(false);
  expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "keep.txt"), "utf8")).toBe(
    "keep-bytes",
  );
  expect(readFileSync(join(at, STANDBY_COPY, "crewmates", "t1", "final.txt"), "utf8")).toBe(
    "sealed-final-bytes",
  );
  expect(existsSync(journal)).toBe(false);
});
