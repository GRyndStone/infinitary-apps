import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, win32 } from "node:path";
import type { FileOrderChannel } from "@shared/files";
import { englishOf } from "@shared/i18n/said";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { LOCAL_MACHINE_ID } from "../session/session";
import { deliverHandoverFile, handoverFileName } from "../tasks/handoverFiles";
import { FileReach, privateFolders, protectedPlaces } from "./fileReach";
import { type FileComputer, FileRouter, splitTarget } from "./fileRouter";

/**
 * The home's side of the files command (docs/files.md): every task's list
 * and copy, wherever the task runs and wherever the file is. Each computer
 * here is a real `FileReach` on a scratch home; an order to the computer
 * that runs work crosses as JSON, as it does on the connection.
 */

const MINI = "device-mini";
/** A computer that runs work as another macOS user on the home's own Mac. */
const BUILDER = "device-builder";

function reachOn(name: string) {
  // As the computer names it once links are followed, as a copy's `from` does.
  const home = realpathSync(scratchDir(`infinitary-files-${name}-home-`));
  const userData = join(home, "Library", "Application Support", "infinitary");
  mkdirSync(join(userData, "accounts"), { recursive: true });
  writeFileSync(join(userData, "accounts", "registry.json"), "{}");
  mkdirSync(join(home, "Documents"), { recursive: true });
  const stagingDir = join(scratchDir(`infinitary-files-${name}-staging-`), "set-aside");
  const reach = new FileReach({
    home,
    protectedPlaces: protectedPlaces({ userData, home }),
    privatePlaces: privateFolders(home),
    stagingDir,
  });
  return { home, userData, reach, stagingDir };
}

/**
 * An order's path as a Windows computer reads it, over this disk: its file
 * lies in the scratch home's Documents, whatever folder the path names.
 */
function onWindows(reach: FileReach, home: string) {
  return async (channel: FileOrderChannel, args: unknown) => {
    const [order] = args as [{ path?: string }];
    if (order.path === undefined) return reach.answer(channel, args);
    const answer = await reach.answer(channel, [
      { path: join(home, "Documents", win32.basename(order.path)) },
    ]);
    const path = win32.normalize(order.path.replace(/^~/, "C:\\Users\\sam"));
    return { ...(answer as object), path };
  };
}

function setUp(
  options: { tamper?: boolean; builder?: boolean; renamed?: boolean; windows?: boolean } = {},
) {
  const home = reachOn("home");
  const mini = reachOn("mini");
  // Another macOS user on the home's own Mac: its reader runs as that user, on the same disk.
  const builder = reachOn("builder");
  // Folders of the captain's closed to that user. The test runs as one user, so each is
  // closed while that computer answers, as macOS closes a 0700 folder to every other user.
  const closedToBuilder: string[] = [];
  const tasks = new Map<string, { machine: string; running: boolean }>([
    ["task-home", { machine: LOCAL_MACHINE_ID, running: true }],
    ["task-mini", { machine: MINI, running: true }],
    ["task-builder", { machine: BUILDER, running: true }],
    ["task-closed", { machine: LOCAL_MACHINE_ID, running: false }],
  ]);
  const handover = new Map<string, string>(
    [...tasks.keys()].map((task) => [
      task,
      join(scratchDir(`infinitary-files-${task}-`), "handover"),
    ]),
  );
  const computers: FileComputer[] = [
    // `renamed`: the captain chose "Build box" for it (docs/devices.md, "A name the person chooses").
    options.renamed
      ? {
          id: MINI,
          name: "Build box",
          ownName: "Kun's Mac mini",
          inReach: true,
          answers: true,
          onThisMac: false,
        }
      : { id: MINI, name: "Kun's Mac mini", inReach: true, answers: true, onThisMac: false },
    { id: "device-imac", name: "Old iMac", inReach: true, answers: false, onThisMac: false },
    { id: "device-studio", name: "Studio", inReach: false, answers: true, onThisMac: false },
    ...(options.builder
      ? [{ id: BUILDER, name: "Builder", inReach: true, answers: true, onThisMac: true }]
      : []),
  ];
  const notes: { task: string; text: string }[] = [];
  const asked: FileOrderChannel[] = [];
  const orders: { machine: string; channel: FileOrderChannel; args: unknown }[] = [];
  const fetchedDir = join(scratchDir("infinitary-files-fetched-"), "fetched");
  const router = new FileRouter({
    here: home.reach,
    homeName: () => (options.renamed ? "Desk" : "Kun's MacBook Pro"),
    ...(options.renamed ? { homeOwnName: () => "Kun's MacBook Pro" } : {}),
    computers: () => computers,
    ask: async (machine, channel, args) => {
      expect([MINI, BUILDER]).toContain(machine);
      asked.push(channel);
      orders.push({ machine, channel, args });
      const reader = machine === BUILDER ? builder : mini;
      const closing = machine === BUILDER ? closedToBuilder : [];
      for (const folder of closing) chmodSync(folder, 0o000);
      let said: unknown;
      try {
        const sent = JSON.parse(JSON.stringify(args));
        said = options.windows
          ? await onWindows(reader.reach, reader.home)(channel, sent)
          : await reader.reach.answer(channel, sent);
      } finally {
        for (const folder of closing) chmodSync(folder, 0o700);
      }
      const answer = JSON.parse(JSON.stringify(said));
      if (options.tamper && channel === "inf:files:read") {
        const bytes = Buffer.from(answer.data, "base64");
        bytes[0] = (bytes[0] ?? 0) ^ 0xff;
        answer.data = bytes.toString("base64");
      }
      return answer;
    },
    machineOf: (task) => tasks.get(task)?.machine ?? LOCAL_MACHINE_ID,
    refusal: (task) =>
      tasks.get(task)?.running
        ? undefined
        : "this task is not running, so it has no hand-over folder to save into.",
    deliver: async (task, path, name, sha256) => {
      const file = handoverFileName(name, sha256);
      return { file, path: await deliverHandoverFile(path, handover.get(task) ?? "", file) };
    },
    note: (task, line) =>
      notes.push({ task, text: typeof line === "string" ? line : englishOf(line) }),
    stagingDir: fetchedDir,
  });
  return {
    home,
    mini,
    builder,
    closedToBuilder,
    router,
    notes,
    asked,
    orders,
    handover,
    fetchedDir,
  };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function leftIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe("the files command at the home", () => {
  it("names every computer, which ones are in reach, and the one the task runs on", async () => {
    const { router } = setUp();
    expect(await router.forTask("task-mini").computers()).toEqual({
      data: {
        computers: [
          {
            name: "Kun's MacBook Pro",
            role: "the computer where your first mate lives",
            reach: "in reach",
            thisTask: false,
          },
          { name: "Kun's Mac mini", role: "runs work", reach: "in reach", thisTask: true },
          {
            name: "Old iMac",
            role: "runs work",
            reach: "needs Infinitary updated",
            thisTask: false,
          },
          { name: "Studio", role: "runs work", reach: "out of reach", thisTask: false },
        ],
      },
    });
  });

  // The plan's "both names select the same computer": the name the captain chose and the computer's own.
  it("names a renamed computer by its chosen name with its own beside it, and answers to both", async () => {
    const { home, mini, router } = setUp({ renamed: true });
    writeFileSync(join(mini.home, "Documents", "clips.csv"), "clip,length\n");
    writeFileSync(join(home.home, "Documents", "notes.txt"), "notes\n");
    const files = router.forTask("task-home");
    const { computers } = (await files.computers()).data as { computers: object[] };
    expect(computers.slice(0, 2)).toEqual([
      {
        name: "Desk",
        ownName: "Kun's MacBook Pro",
        role: "the computer where your first mate lives",
        reach: "in reach",
        thisTask: true,
      },
      {
        name: "Build box",
        ownName: "Kun's Mac mini",
        role: "runs work",
        reach: "in reach",
        thisTask: false,
      },
    ]);
    for (const word of ["build box", "Kun's Mac mini"])
      expect((await files.list(`${word}:~/Documents`)).data).toMatchObject({
        computer: "Build box",
        entries: [{ name: "clips.csv", kind: "file" }],
      });
    const there = router.forTask("task-mini");
    for (const word of ["desk", "Kun's MacBook Pro"])
      expect((await there.list(`${word}:~/Documents`)).data).toMatchObject({
        entries: [{ name: "notes.txt", kind: "file" }],
      });
  });

  it("copies a file from a computer that runs work into a home task's hand-over folder, and notes it", async () => {
    const { mini, router, notes, asked, handover, fetchedDir } = setUp();
    const bytes = Buffer.from("clip,length\nintro,12\n".repeat(400_000));
    writeFileSync(join(mini.home, "Documents", "clips.csv"), bytes);
    const files = router.forTask("task-home");
    const listing = await files.list("kuns mac mini:~/Documents");
    expect(listing.data).toMatchObject({
      computer: "Kun's Mac mini",
      entries: [{ name: "clips.csv", kind: "file", size: bytes.length }],
    });
    const copied = await files.copy("Kun's Mac mini:~/Documents/clips.csv");
    const into = join(
      handover.get("task-home") ?? "",
      handoverFileName("clips.csv", sha256(bytes)),
    );
    expect(copied).toEqual({
      data: {
        copied: into,
        from: `Kun's Mac mini:${join(mini.home, "Documents", "clips.csv")}`,
        size: bytes.length,
        sha256: sha256(bytes),
      },
    });
    expect(readFileSync(into).equals(bytes)).toBe(true);
    expect(statSync(into).mode & 0o777).toBe(0o600);
    expect(asked.filter((channel) => channel === "inf:files:read").length).toBeGreaterThan(1);
    expect(asked.at(-1)).toBe("inf:files:release");
    expect(notes).toEqual([
      {
        task: "task-home",
        text: `copied ${join(mini.home, "Documents", "clips.csv")} from Kun's Mac mini into its hand-over folder (8.0 MB)`,
      },
    ]);
    expect(leftIn(mini.stagingDir)).toEqual([]);
    expect(leftIn(fetchedDir)).toEqual([]);
  });

  it("copies the home's database in use for a crewmate on a computer that runs work", async () => {
    const { home, router, handover, asked } = setUp();
    const file = join(home.userData, "firstmate.db");
    const db = new Database(file);
    try {
      db.pragma("journal_mode = WAL");
      db.exec("create table tasks (key text); insert into tasks values ('INF-2468')");
      const copied = await router.forTask("task-mini").copy(`home:${file}`);
      expect(copied.data).toMatchObject({
        from: `Kun's MacBook Pro:${file}`,
        database: "copied through its own backup, so it is complete",
      });
      const kept = String(copied.data?.copied);
      expect(kept.startsWith(handover.get("task-mini") ?? "-")).toBe(true);
      const copy = new Database(kept, { readonly: true });
      try {
        expect(copy.prepare("select key from tasks").all()).toEqual([{ key: "INF-2468" }]);
      } finally {
        copy.close();
      }
    } finally {
      db.close();
    }
    expect(asked).toEqual([]);
    expect(leftIn(home.stagingDir)).toEqual([]);
  });

  it("refuses in words a crewmate can act on, and copies nothing", async () => {
    const { home, mini, router, notes, handover } = setUp();
    writeFileSync(join(home.home, "Documents", "a.txt"), "a");
    writeFileSync(join(mini.home, "Documents", "b.txt"), "b");
    const cases: [string, string, string][] = [
      [
        "task-mini",
        "Kun's Mac mini:~/Documents/b.txt",
        "~/Documents/b.txt is on Kun's Mac mini, where this task runs: read it there with your own tools.",
      ],
      [
        "task-home",
        "Garage PC:~/x",
        "No computer is called Garage PC: name one of Kun's MacBook Pro, Kun's Mac mini, Old iMac, Studio.",
      ],
      ["task-home", "Studio:~/x", "Studio is out of reach now; ask again once it is back."],
      [
        "task-home",
        "Old iMac:~/x",
        "Infinitary on Old iMac must be updated before its files can be read.",
      ],
      [
        "task-home",
        "~/Documents/a.txt",
        "Name a computer and a path, such as home:~/Documents; run infinitary-files-axi for the computers' names.",
      ],
      [
        "task-closed",
        "Kun's Mac mini:~/Documents/b.txt",
        "Nothing was copied: this task is not running, so it has no hand-over folder to save into.",
      ],
      [
        "task-home",
        `Kun's Mac mini:${join(mini.userData, "accounts", "registry.json")}`,
        "is protected. The files command never copies the app's own sign-ins or keys.",
      ],
    ];
    for (const [task, target, words] of cases) {
      const answer = await router.forTask(task).copy(target);
      expect(answer.refused).toBe("refused");
      expect(answer.text).toContain(words);
    }
    expect(notes).toEqual([]);
    for (const dir of handover.values()) expect(leftIn(dir)).toEqual([]);
  });

  it("refuses a copy that did not arrive whole, and delivers nothing", async () => {
    const { mini, router, notes, handover, fetchedDir } = setUp({ tamper: true });
    writeFileSync(join(mini.home, "Documents", "b.txt"), "the real words");
    const answer = await router.forTask("task-home").copy("Kun's Mac mini:~/Documents/b.txt");
    expect(answer).toEqual({
      text: "The copy from Kun's Mac mini did not arrive whole; ask for it again.",
      refused: "refused",
    });
    expect(leftIn(handover.get("task-home") ?? "")).toEqual([]);
    expect(leftIn(fetchedDir)).toEqual([]);
    expect(leftIn(mini.stagingDir)).toEqual([]);
    expect(notes).toEqual([]);
  });

  it("reads a home file for another user on this Mac as that user, never one only the captain can read nor their private folders", async () => {
    const { home, builder, closedToBuilder, router, notes, orders, handover } = setUp({
      builder: true,
    });
    const homeReads = vi.spyOn(home.reach, "snapshot");
    // A file only the captain can read: in a folder of theirs closed to every other user.
    const project = join(home.home, "Projects", "private");
    mkdirSync(project, { recursive: true, mode: 0o700 });
    writeFileSync(join(project, "plan.txt"), "the captain's plan", { mode: 0o600 });
    closedToBuilder.push(project);
    writeFileSync(join(home.home, "Documents", "letter.txt"), "dear");
    mkdirSync(join(home.home, ".ssh"));
    writeFileSync(join(home.home, ".ssh", "id_ed25519"), "key");
    mkdirSync(join(home.home, "Public"));
    const shared = Buffer.from("for everyone on this Mac");
    writeFileSync(join(home.home, "Public", "shared.txt"), shared);
    // A link outside the private folders that leads into one, followed as that user reads it.
    symlinkSync(join(home.home, "Documents"), join(home.home, "Public", "letters"));
    const files = router.forTask("task-builder");

    // What that user can read itself arrives, read on its own computer and noted as the home's.
    const copied = await files.copy("home:~/Public/shared.txt");
    expect(copied.data).toMatchObject({
      from: `Kun's MacBook Pro:${join(home.home, "Public", "shared.txt")}`,
      size: shared.length,
      sha256: sha256(shared),
    });
    expect(
      orders
        .filter((order) => order.channel === "inf:files:snapshot")
        .map((order) => [order.machine, order.args]),
    ).toEqual([[BUILDER, [{ path: join(home.home, "Public", "shared.txt") }]]]);

    const privateWords =
      "is in a private folder - Desktop, Documents, Library or ~/.ssh - which the files command never copies for another user on the same computer.";
    const cases: [string, string][] = [
      ["home:~/Documents/letter.txt", `~/Documents/letter.txt ${privateWords}`],
      ["home:~/.ssh/id_ed25519", `~/.ssh/id_ed25519 ${privateWords}`],
      ["home:~/Public/letters/letter.txt", `~/Public/letters/letter.txt ${privateWords}`],
      [
        `home:${join(home.userData, "accounts", "registry.json")}`,
        "is protected. The files command never copies the app's own sign-ins or keys.",
      ],
    ];
    // macOS closes the captain's 0700 folder to that user; a test run as root reads every folder.
    if (process.getuid?.() !== 0)
      cases.push([
        "home:~/Projects/private/plan.txt",
        `${join(project, "plan.txt")} could not be read: this computer's user may not read it.`,
      ]);
    for (const [target, words] of cases) {
      const answer = await files.copy(target);
      expect(answer.refused).toBe("refused");
      expect(answer.text).toContain(words);
    }
    expect(notes).toEqual([
      {
        task: "task-builder",
        text: `copied ${join(home.home, "Public", "shared.txt")} from Kun's MacBook Pro into its hand-over folder (${shared.length} bytes)`,
      },
    ]);
    expect(leftIn(handover.get("task-builder") ?? "")).toEqual([
      handoverFileName("shared.txt", sha256(shared)),
    ]);
    expect(homeReads).not.toHaveBeenCalled();
    expect(leftIn(builder.stagingDir)).toEqual([]);

    const listing = await files.list("home:~");
    const kinds = Object.fromEntries(
      ((listing.data?.entries ?? []) as { name: string; kind: string }[]).map((entry) => [
        entry.name,
        entry.kind,
      ]),
    );
    expect(kinds).toEqual({
      ".ssh": "protected",
      Documents: "protected",
      Library: "protected",
      Projects: "folder",
      Public: "folder",
    });

    // A task on another Mac keeps the full reach: the file only the captain can read arrives.
    const full = await router.forTask("task-mini").copy("home:~/Projects/private/plan.txt");
    expect(full.data).toMatchObject({
      from: `Kun's MacBook Pro:${join(project, "plan.txt")}`,
      size: "the captain's plan".length,
    });
    expect(homeReads).toHaveBeenCalledTimes(1);
  });

  // Outside issue #1396: the home misread a drive path after a Windows computer's name.
  it("copies a file a Windows computer names by drive, share or home folder, under the file's own name", async () => {
    const { mini, router, orders, handover } = setUp({ windows: true });
    const bytes = Buffer.from("Boiler visit notes\nPressure 0.4 bar, relief valve replaced.\n");
    writeFileSync(join(mini.home, "Documents", "notes.txt"), bytes);
    const files = router.forTask("task-home");
    const paths = [
      "C:\\Users\\sam\\project\\notes.txt",
      "C:/Users/sam/project/notes.txt",
      "\\\\nas\\plans\\notes.txt",
      "~/project\\notes.txt",
    ];
    for (const path of paths) {
      const copied = await files.copy(`Kun's Mac mini:${path}`);
      expect(copied.data, path).toMatchObject({ sha256: sha256(bytes) });
    }
    expect(
      orders.filter((order) => order.channel === "inf:files:snapshot").map((order) => order.args),
    ).toEqual(paths.map((path) => [{ path }]));
    expect(leftIn(handover.get("task-home") ?? "")).toEqual([
      `${sha256(bytes).slice(0, 16)}-notes.txt`,
    ]);
  });

  // docs/files.md, "The command": "A path is absolute, or starts with `~`", on whichever system wrote it.
  it("reads back every computer and path written as one target", () => {
    const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"];
    const paths = [
      ...letters.flatMap((letter) => [`${letter}:\\Users\\sam`, `${letter}:/Users/sam`]),
      "\\\\nas\\plans\\a.txt",
      "/Users/sam/a:b.txt",
      "/",
      "~",
      "~/Documents",
      "~\\Documents",
    ];
    for (const computer of ["home", "Kun's Mac mini", "Studio PC", "lab:1"])
      for (const path of paths)
        expect(splitTarget(`${computer}:${path}`), `${computer}:${path}`).toEqual({
          computer,
          path,
        });
  });

  it("splits a target at the colon that starts its path", () => {
    expect(splitTarget("Kun's Mac mini:~/Documents")).toEqual({
      computer: "Kun's Mac mini",
      path: "~/Documents",
    });
    expect(splitTarget("home:/a:b.txt")).toEqual({ computer: "home", path: "/a:b.txt" });
    expect(splitTarget("home:")).toEqual({ computer: "home", path: "~" });
    expect(splitTarget("lab:1:/data")).toEqual({ computer: "lab:1", path: "/data" });
    expect(splitTarget("~/Documents")).toBeUndefined();
    expect(splitTarget(":/x")).toBeUndefined();
  });

  // Bounded inbound file reader for Drive MCP uploads (home and paired computers).
  it("reads bounded binary files from home and paired computers and cleans staging", async () => {
    const { home, mini, router, asked, fetchedDir } = setUp();
    const homeBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const miniBytes = Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n0 0\x00endobj\n", "latin1");
    writeFileSync(join(home.home, "Documents", "logo.png"), homeBytes);
    writeFileSync(join(mini.home, "Documents", "brief.pdf"), miniBytes);

    const fromHome = await router.readBoundedFile({
      target: "home:~/Documents/logo.png",
      maxBytes: 1024,
      taskId: "task-home",
    });
    expect(fromHome).toMatchObject({
      ok: true,
      file: {
        computer: "Kun's MacBook Pro",
        path: join(home.home, "Documents", "logo.png"),
        name: "logo.png",
        size: homeBytes.length,
      },
    });
    if (fromHome.ok) expect(fromHome.file.bytes.equals(homeBytes)).toBe(true);
    expect(leftIn(home.stagingDir)).toEqual([]);

    const fromMini = await router.readBoundedFile({
      target: "Kun's Mac mini:~/Documents/brief.pdf",
      maxBytes: 1024,
      taskId: "task-mini",
    });
    expect(fromMini).toMatchObject({
      ok: true,
      file: {
        computer: "Kun's Mac mini",
        path: join(mini.home, "Documents", "brief.pdf"),
        name: "brief.pdf",
        size: miniBytes.length,
      },
    });
    if (fromMini.ok) expect(fromMini.file.bytes.equals(miniBytes)).toBe(true);
    expect(asked).toContain("inf:files:snapshot");
    expect(asked).toContain("inf:files:read");
    expect(asked).toContain("inf:files:release");
    expect(leftIn(mini.stagingDir)).toEqual([]);
    expect(leftIn(fetchedDir)).toEqual([]);
  });

  it("refuses empty and oversized files before transferring bytes over inf:files:read", async () => {
    const { home, mini, router, asked, fetchedDir } = setUp();
    writeFileSync(join(home.home, "Documents", "empty.bin"), Buffer.alloc(0));
    writeFileSync(join(home.home, "Documents", "too-big.bin"), Buffer.alloc(200, 0x41));
    writeFileSync(join(mini.home, "Documents", "empty-mini.bin"), Buffer.alloc(0));
    writeFileSync(join(mini.home, "Documents", "too-big-mini.bin"), Buffer.alloc(250, 0x42));

    const emptyHome = await router.readBoundedFile({
      target: "home:~/Documents/empty.bin",
      maxBytes: 128,
    });
    expect(emptyHome).toMatchObject({
      ok: false,
      kind: "empty",
      computer: "Kun's MacBook Pro",
      path: join(home.home, "Documents", "empty.bin"),
    });

    const bigHome = await router.readBoundedFile({
      target: "home:~/Documents/too-big.bin",
      maxBytes: 128,
    });
    expect(bigHome).toMatchObject({
      ok: false,
      kind: "too-large",
      computer: "Kun's MacBook Pro",
      path: join(home.home, "Documents", "too-big.bin"),
      size: 200,
      maxBytes: 128,
    });

    const emptyMini = await router.readBoundedFile({
      target: "Kun's Mac mini:~/Documents/empty-mini.bin",
      maxBytes: 128,
    });
    expect(emptyMini).toMatchObject({
      ok: false,
      kind: "empty",
      computer: "Kun's Mac mini",
    });

    const bigMini = await router.readBoundedFile({
      target: "Kun's Mac mini:~/Documents/too-big-mini.bin",
      maxBytes: 128,
    });
    expect(bigMini).toMatchObject({
      ok: false,
      kind: "too-large",
      computer: "Kun's Mac mini",
      size: 250,
      maxBytes: 128,
    });

    // Size checks happened immediately after snapshot(), so zero byte chunks crossed the wire.
    // empty-mini.bin was refused inside remote snapshot() (nothing staged), and too-big-mini.bin was released.
    expect(asked.filter((channel) => channel === "inf:files:read")).toEqual([]);
    expect(asked.filter((channel) => channel === "inf:files:release")).toHaveLength(1);
    expect(leftIn(home.stagingDir)).toEqual([]);
    expect(leftIn(mini.stagingDir)).toEqual([]);
    expect(leftIn(fetchedDir)).toEqual([]);

    // A paired computer rejecting a >1 GB file during snapshot translates to typed `too-large` without reading bytes.
    const hugeRemote = new FileRouter({
      here: home.reach,
      homeName: () => "Home",
      computers: () => [
        { id: MINI, name: "Kun's Mac mini", inReach: true, answers: true, onThisMac: false },
      ],
      ask: async () => {
        throw new Error(
          "~/Documents/giant.iso is larger than 1 GB, the most a hand-over folder takes.",
        );
      },
      machineOf: () => LOCAL_MACHINE_ID,
      refusal: () => undefined,
      deliver: async () => {
        throw new Error("unused");
      },
      note: () => undefined,
      stagingDir: fetchedDir,
    });
    expect(
      await hugeRemote.readBoundedFile({
        target: "Kun's Mac mini:~/Documents/giant.iso",
        maxBytes: 128,
      }),
    ).toMatchObject({
      ok: false,
      kind: "too-large",
      computer: "Kun's Mac mini",
      path: "~/Documents/giant.iso",
      maxBytes: 128,
    });
  });

  it("enforces FileReach protections, closedToAnotherUser, permissions, and sha256 on bounded reads", async () => {
    const { home, mini, router, closedToBuilder, fetchedDir } = setUp({ builder: true });
    // Protected app data, .credentials.json, ~/.pi, symlink escape, and unreadable OS permissions.
    writeFileSync(join(home.home, "Documents", ".credentials.json"), '{"token":"secret"}');
    mkdirSync(join(home.home, ".pi"), { recursive: true });
    writeFileSync(join(home.home, ".pi", "auth.json"), '{"key":"secret"}');
    symlinkSync(
      join(home.userData, "accounts", "registry.json"),
      join(home.home, "Documents", "escape.json"),
    );
    // Hardlink to a loose protected file at the app data root must be refused by device/inode checks.
    writeFileSync(join(home.userData, "grant.key"), "secret-root-grant");
    linkSync(join(home.userData, "grant.key"), join(home.home, "Documents", "hardlink-escape.key"));
    writeFileSync(join(home.home, "Documents", "private.txt"), "captain private");
    writeFileSync(join(mini.home, "Documents", ".credentials.json"), '{"token":"mini-secret"}');
    // Unreadable files (including 0-byte and oversized) must fail on OS permissions BEFORE leaking size/emptiness.
    const unreadable = join(home.home, "Documents", "locked.txt");
    const unreadableEmpty = join(home.home, "Documents", "locked-empty.txt");
    const unreadableHuge = join(home.home, "Documents", "locked-huge.txt");
    writeFileSync(unreadable, "locked");
    writeFileSync(unreadableEmpty, Buffer.alloc(0));
    writeFileSync(unreadableHuge, Buffer.alloc(2048, 0x41));
    chmodSync(unreadable, 0o000);
    chmodSync(unreadableEmpty, 0o000);
    chmodSync(unreadableHuge, 0o000);
    closedToBuilder.push(join(home.home, "Documents"));

    try {
      for (const target of [
        `home:${join(home.userData, "accounts", "registry.json")}`,
        "home:~/Documents/.credentials.json",
        "home:~/.pi/auth.json",
        "home:~/Documents/escape.json",
        "home:~/Documents/hardlink-escape.key",
        "home:~/Documents/locked.txt",
        "home:~/Documents/locked-empty.txt",
        "home:~/Documents/locked-huge.txt",
        "Kun's Mac mini:~/Documents/.credentials.json",
        "Studio:~/Documents/note.txt",
      ]) {
        const res = await router.readBoundedFile({ target, maxBytes: 1024 });
        expect(res.ok, target).toBe(false);
        if (!res.ok) expect(res.kind, target).toBe("refused");
      }

      // Another macOS user on this Mac cannot read the primary user's Documents via bounded read.
      const asBuilder = await router.readBoundedFile({
        target: "home:~/Documents/private.txt",
        maxBytes: 1024,
        taskId: "task-builder",
      });
      expect(asBuilder).toMatchObject({ ok: false, kind: "refused" });

      // Malformed target is refused as invalid.
      const malformed = await router.readBoundedFile({
        target: "~/Documents/private.txt",
        maxBytes: 1024,
      });
      expect(malformed).toMatchObject({ ok: false, kind: "invalid" });
    } finally {
      chmodSync(unreadable, 0o600);
      chmodSync(unreadableEmpty, 0o600);
      chmodSync(unreadableHuge, 0o600);
    }

    // Tampered sha256 on paired computer transfer is refused and staging is removed.
    const tampered = setUp({ tamper: true });
    writeFileSync(join(tampered.mini.home, "Documents", "good.bin"), Buffer.from("verified bytes"));
    const badHash = await tampered.router.readBoundedFile({
      target: "Kun's Mac mini:~/Documents/good.bin",
      maxBytes: 1024,
    });
    expect(badHash).toMatchObject({ ok: false, kind: "refused" });
    expect(leftIn(tampered.fetchedDir)).toEqual([]);
    expect(leftIn(fetchedDir)).toEqual([]);
  });
});
