import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { FileOrderChannel } from "@shared/files";
import { servedNumber } from "@shared/i18n/format";
import { fencedSpans } from "@shared/outsideData";
import { afterEach, describe, expect, it } from "vitest";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { FileReach, privateFolders, protectedPlaces } from "../../../files/fileReach";
import { type FileComputer, FileRouter } from "../../../files/fileRouter";
import { LOCAL_MACHINE_ID } from "../../../session/session";
import { seedTask } from "../../../tasks/seedTask";
import { DRIVE_UPLOAD_BYTES } from "./drive";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

const MINI = "device-mini";
const BUILDER = "device-builder";

function reachOn(name: string) {
  const home = realpathSync(scratchDir(`fm-drive-upload-${name}-home-`));
  const userData = join(home, "Library", "Application Support", "infinitary");
  mkdirSync(join(userData, "accounts"), { recursive: true });
  writeFileSync(join(userData, "accounts", "registry.json"), '{"secret":true}');
  mkdirSync(join(home, "Documents"), { recursive: true });
  const stagingDir = join(scratchDir(`fm-drive-upload-${name}-staging-`), "set-aside");
  const reach = new FileReach({
    home,
    protectedPlaces: protectedPlaces({ userData, home }),
    privatePlaces: privateFolders(home),
    stagingDir,
  });
  return { home, userData, reach, stagingDir };
}

function leftIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

function makeRouter() {
  const home = reachOn("home");
  const mini = reachOn("mini");
  const builder = reachOn("builder");
  const closedToBuilder: string[] = [join(home.home, "Documents")];
  const asked: FileOrderChannel[] = [];
  const fetchedDir = join(scratchDir("fm-drive-upload-fetched-"), "fetched");
  const computers: FileComputer[] = [
    { id: MINI, name: "Kun's Mac mini", inReach: true, answers: true, onThisMac: false },
    { id: BUILDER, name: "Builder", inReach: true, answers: true, onThisMac: true },
  ];
  const taskMachines = new Map<string, string>([
    ["task-1", LOCAL_MACHINE_ID],
    ["task-mini", MINI],
    ["task-builder", BUILDER],
  ]);
  const router = new FileRouter({
    here: home.reach,
    homeName: () => "Home Mac",
    computers: () => computers,
    ask: async (machine, channel, args) => {
      asked.push(channel);
      const reader = machine === BUILDER ? builder : mini;
      const closing = machine === BUILDER ? closedToBuilder : [];
      for (const folder of closing) chmodSync(folder, 0o000);
      try {
        return JSON.parse(JSON.stringify(await reader.reach.answer(channel, args)));
      } finally {
        for (const folder of closing) chmodSync(folder, 0o700);
      }
    },
    machineOf: (taskId) => taskMachines.get(taskId) ?? LOCAL_MACHINE_ID,
    refusal: () => undefined,
    deliver: async () => {
      throw new Error("deliver is not used by Drive uploads");
    },
    note: () => undefined,
    stagingDir: fetchedDir,
  });
  return { home, mini, builder, asked, fetchedDir, router };
}

async function signedInWorld() {
  const world = await googleWorld(cleanup);
  const files = makeRouter();
  world.files.current = files.router;
  seedTask(world.tasks, { id: "task-mini", title: "Upload from mini", status: "idle" });
  seedTask(world.tasks, { id: "task-builder", title: "Builder task", status: "idle" });
  await world.integrations.signIn("google", { noticeAccepted: true });
  await probeArrived(world);
  return { world, files };
}

function parsed<T = Record<string, unknown>>(answer: string): T {
  const [span] = fencedSpans(answer);
  if (!span) throw new Error(`Not fenced as data from outside: ${answer.slice(0, 120)}`);
  return JSON.parse(span.words) as T;
}

describe("Google Drive local-file uploads through FileRouter", () => {
  it("uploads binary files from home and paired computers byte-for-byte without exposing bytes", async () => {
    const { world, files } = await signedInWorld();
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xde, 0xad, 0xbe, 0xef,
    ]);
    const pdfV1 = Buffer.from("%PDF-1.7\n%\x80\x81\x82\x00body-v1\n", "latin1");
    const pdfV2 = Buffer.from("%PDF-1.7\n%\x80\x81\x82\x00body-v2-updated\n", "latin1");
    writeFileSync(join(files.home.home, "Documents", "chart.png"), pngBytes);
    writeFileSync(join(files.mini.home, "Documents", "deck.pdf"), pdfV1);

    const homeUpload = await world.integrations
      .forTask("task-1")
      .call(
        "Google",
        "upload_file",
        { source: "home:~/Documents/chart.png" },
        undefined,
        "Upload chart PNG",
      );
    expect(homeUpload.refused).toBeUndefined();
    expect(homeUpload.text).not.toContain(pngBytes.toString("base64"));
    const homeData = parsed<{
      id: string;
      name: string;
      type: string;
      size: number;
    }>(homeUpload.text);
    expect(homeData).toMatchObject({ name: "chart.png", type: "image/png", size: pngBytes.length });
    expect(world.google.files.get(homeData.id)?.bytes?.equals(pngBytes)).toBe(true);

    const folderRes = await world.integrations
      .forTask("task-1")
      .call(
        "Google",
        "create_folder",
        { title: "Uploads" },
        undefined,
        "Create upload destination",
      );
    expect(folderRes.refused).toBeUndefined();
    const folderId = parsed<{ id: string }>(folderRes.text).id;

    // An extensionless explicit title preserves the source file's inferred MIME type.
    const miniUpload = await world.integrations
      .forTask("task-mini")
      .call(
        "Google",
        "upload_file",
        { source: "Kun's Mac mini:~/Documents/deck.pdf", title: "Q4 Deck", folder: folderId },
        undefined,
        "Upload deck PDF from Mac mini",
      );
    expect(miniUpload.refused).toBeUndefined();
    expect(miniUpload.text).not.toContain(pdfV1.toString("base64"));
    const miniData = parsed<{
      id: string;
      name: string;
      type: string;
      etag: string;
    }>(miniUpload.text);
    expect(miniData).toMatchObject({ name: "Q4 Deck", type: "application/pdf" });
    expect(world.google.files.get(miniData.id)?.bytes?.equals(pdfV1)).toBe(true);

    writeFileSync(join(files.mini.home, "Documents", "deck.pdf"), pdfV2);
    const rev = await world.integrations.forTask("task-1").call(
      "Google",
      "upload_file_revision",
      {
        id: miniData.id,
        source: "Kun's Mac mini:~/Documents/deck.pdf",
        etag: miniData.etag,
      },
      undefined,
      "Upload updated deck PDF revision",
    );
    expect(rev.refused).toBeUndefined();
    expect(rev.text).not.toContain(pdfV2.toString("base64"));
    expect(world.google.files.get(miniData.id)?.bytes?.equals(pdfV2)).toBe(true);

    expect(leftIn(files.home.stagingDir)).toEqual([]);
    expect(leftIn(files.mini.stagingDir)).toEqual([]);
    expect(leftIn(files.fetchedDir)).toEqual([]);
  });

  it("refuses oversized, empty, and protected local files before inf:files:read and Drive MCP", async () => {
    const { world, files } = await signedInWorld();
    const callsBefore = world.google.calls().length;
    writeFileSync(
      join(files.mini.home, "Documents", "huge.bin"),
      Buffer.alloc(DRIVE_UPLOAD_BYTES + 1, 0x55),
    );
    writeFileSync(join(files.mini.home, "Documents", "zero.bin"), Buffer.alloc(0));
    writeFileSync(join(files.home.home, "Documents", ".credentials.json"), '{"secret":"no"}');
    writeFileSync(join(files.home.home, "Documents", "private.txt"), "private");
    symlinkSync(
      join(files.home.userData, "accounts", "registry.json"),
      join(files.home.home, "Documents", "escape.json"),
    );

    const tooBig = await world.integrations
      .forTask("task-1")
      .call(
        "Google",
        "upload_file",
        { source: "Kun's Mac mini:~/Documents/huge.bin" },
        undefined,
        "Upload oversized binary",
      );
    expect(tooBig.refused).toBe("refused");
    expect(tooBig.text).toContain(`${servedNumber(DRIVE_UPLOAD_BYTES + 1)} bytes`);
    expect(tooBig.text).toContain(`${servedNumber(DRIVE_UPLOAD_BYTES)}-byte`);
    expect(files.asked.filter((c) => c === "inf:files:read")).toEqual([]);

    const empty = await world.integrations
      .forTask("task-1")
      .call(
        "Google",
        "upload_file",
        { source: "Kun's Mac mini:~/Documents/zero.bin" },
        undefined,
        "Upload empty binary",
      );
    expect(empty.refused).toBe("invalid");
    expect(files.asked.filter((c) => c === "inf:files:read")).toEqual([]);

    for (const source of [
      `home:${join(files.home.userData, "accounts", "registry.json")}`,
      "home:~/Documents/.credentials.json",
      "home:~/Documents/escape.json",
    ]) {
      const blocked = await world.integrations
        .forTask("task-1")
        .call("Google", "upload_file", { source }, undefined, "Attempt protected upload");
      expect(blocked.refused, source).toBe("refused");
    }

    const builderBlocked = await world.integrations
      .forTask("task-builder")
      .call(
        "Google",
        "upload_file",
        { source: "home:~/Documents/private.txt" },
        undefined,
        "Builder tries home Documents",
      );
    expect(builderBlocked.refused).toBe("refused");

    // Nothing reached Google Drive MCP.
    expect(world.google.calls().length).toBe(callsBefore);
    expect(leftIn(files.home.stagingDir)).toEqual([]);
    expect(leftIn(files.mini.stagingDir)).toEqual([]);
    expect(leftIn(files.fetchedDir)).toEqual([]);
  });

  it("keeps binary bytes out of persisted Google confirm state and cleans staging on MCP failure", async () => {
    const { world, files } = await signedInWorld();
    const secretBin = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x42, 0x43, 0x44]);
    const b64 = secretBin.toString("base64");
    writeFileSync(join(files.mini.home, "Documents", "payload.bin"), secretBin);

    // 1) GoogleAsksToConfirm fires on create_file: persisted task ask must NOT contain base64 bytes.
    world.google.knobs.confirm.add("create_file");
    const asked = await world.integrations
      .forTask("task-1")
      .call(
        "Google",
        "upload_file",
        { source: "Kun's Mac mini:~/Documents/payload.bin" },
        undefined,
        "Upload payload binary",
      );
    expect(asked.refused).toBe("refused");
    const kept = world.tasks.get("task-1")?.delivery?.writeAsks ?? [];
    expect(kept.length).toBe(1);
    expect(JSON.stringify(kept)).not.toContain(b64);

    // Confirming replays cleanly and uploads exact binary bytes.
    const askId = kept[0]?.id ?? "";
    const decided = await world.integrations.sendAsk("task-1", askId, "once", "ALLOW_ONCE");
    expect(decided.outcome).toEqual({ kind: "ran" });
    const uploaded = parsed<{ id: string }>(decided.answer ?? "");
    expect(world.google.files.get(uploaded.id)?.bytes?.equals(secretBin)).toBe(true);

    // 2) Drive MCP failure still cleans staging directories.
    world.google.knobs.confirm.delete("create_file");
    world.google.knobs.afterTaking.push(500);
    const failed = await world.integrations
      .forTask("task-1")
      .call(
        "Google",
        "upload_file",
        { source: "Kun's Mac mini:~/Documents/payload.bin" },
        undefined,
        "Upload when Drive errors",
      );
    expect(failed.refused).toBe("refused");
    expect(leftIn(files.home.stagingDir)).toEqual([]);
    expect(leftIn(files.mini.stagingDir)).toEqual([]);
    expect(leftIn(files.fetchedDir)).toEqual([]);
  });
});
