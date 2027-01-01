import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fencedSpans } from "@shared/outsideData";
import type { IntegrationAsk } from "@shared/writeAsk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MY_DRIVE_ROOT_ID } from "../../../../../tests/helpers/driveMcpStandIn";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import {
  GOOGLE_PROTECTED_DRIVE_FOLDERS_MAX,
  normalizeProtectedDriveFolders,
  ProtectedDriveFoldersConflictError,
  ProtectedDriveFoldersGate,
} from "../../protectedDriveFolders";
import { IntegrationSettingsStore } from "../../store";
import { DRIVE_WIDE_ACTIONS } from "./googleAccount";
import { GoogleAsksToConfirm, type GoogleTool, GoogleToolRefused } from "./mcp";
import { checkProtectedDriveFolders, PROTECTED_DRIVE_WRITE_ACTIONS } from "./protectedDriveGuard";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

const FOLDER_MIME = "application/vnd.google-apps.folder";

async function signedInWorld() {
  const world = await googleWorld(cleanup);
  await world.integrations.signIn("google", { noticeAccepted: true });
  await probeArrived(world);
  return world;
}

function seedTree(world: Awaited<ReturnType<typeof signedInWorld>>) {
  const now = new Date(world.clock.now).toISOString();
  const owner = "ada.park@gmail.com";
  const add = (
    id: string,
    title: string,
    mimeType: string,
    extra: Partial<{
      parentId: string;
      sharedDriveId: string;
      omitParent: true;
      omitMimeType: true;
      text: string;
      bytes: Buffer;
      tabs: { sheetId: number; title: string; rows: (string | number | boolean | null)[][] }[];
    }> = {},
  ) => {
    world.google.files.set(id, { id, title, mimeType, owner, modifiedTime: now, ...extra });
  };
  const DOC = "application/vnd.google-apps.document";
  const SHEET = "application/vnd.google-apps.spreadsheet";

  add("outerParent", "Outer Parent", FOLDER_MIME);
  add("protRootA", "Protected Root A", FOLDER_MIME, { parentId: "outerParent" });
  add("siblingOutside", "Sibling Outside", FOLDER_MIME, { parentId: "outerParent" });
  add("protSubA", "Nested Subfolder", FOLDER_MIME, { parentId: "protRootA" });
  add("protLeafA", "Deep Folder", FOLDER_MIME, { parentId: "protSubA" });
  add("protBlobA", "archive.bin", "application/octet-stream", {
    parentId: "protLeafA",
    bytes: Buffer.from("keep me safe"),
  });
  add("protDocA", "Protected Doc", DOC, { parentId: "protSubA", text: "Hello protected doc" });
  add("protSheetA", "Protected Sheet", SHEET, {
    parentId: "protLeafA",
    tabs: [{ sheetId: 0, title: "Sheet1", rows: [["A", "B"]] }],
  });

  add("protRootB", "Protected Root B", FOLDER_MIME);
  add("protSharedDriveC", "Protected Shared Drive", FOLDER_MIME, {
    sharedDriveId: "protSharedDriveC",
  });
  add("protSharedFile", "Shared Drive Item", "text/plain", {
    parentId: "protSharedDriveC",
    sharedDriveId: "protSharedDriveC",
    text: "shared drive file",
    bytes: Buffer.from("shared drive file"),
  });

  add("openSharedDrive", "Open Shared Drive", FOLDER_MIME, {
    sharedDriveId: "openSharedDrive",
  });
  add("openSharedFile", "Open Shared File", "text/plain", {
    parentId: "openSharedDrive",
    sharedDriveId: "openSharedDrive",
    text: "open shared",
    bytes: Buffer.from("open shared"),
  });

  add("openRoot", "Open Folder", FOLDER_MIME);
  add("openBlob", "open.txt", "text/plain", {
    parentId: "openRoot",
    text: "editable",
    bytes: Buffer.from("editable"),
  });
  add("openDoc", "Open Doc", DOC, { parentId: "openRoot", text: "Hello open doc" });
  add("openSheet", "Open Sheet", SHEET, {
    parentId: "openRoot",
    tabs: [{ sheetId: 0, title: "Sheet1", rows: [["X", "Y"]] }],
  });

  // Malformed cycle in Drive metadata.
  add("cycleA", "Cycle A", FOLDER_MIME, { parentId: "cycleB" });
  add("cycleB", "Cycle B", FOLDER_MIME, { parentId: "cycleA" });

  // Deep chain exceeding 64 levels.
  add("deep0", "Deep 0", FOLDER_MIME);
  for (let i = 1; i <= 66; i += 1) {
    add(`deep${i}`, `Deep ${i}`, FOLDER_MIME, { parentId: `deep${i - 1}` });
  }
}

/** Deterministic PRNG (Mulberry32) for seeded property checks. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedFromString(label: string): number {
  let h = 2166136261;
  for (let i = 0; i < label.length; i += 1) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function stubDrive(
  fn: (tool: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
): GoogleTool {
  return Object.assign(fn, { lists: async () => true });
}

describe("per-account fail-closed protected Drive folders guard", () => {
  it("stores multi-folder lists in a 0600 sidecar without touching settings.json and enforces user-only Settings API", async () => {
    const world = await signedInWorld();
    const sidecarPath = join(world.dir, "protected-drive-folders.json");
    const store = new IntegrationSettingsStore(world.dir);

    expect(world.integrations.protectedDriveFolders("google")).toEqual([]);
    expect(world.integrations.view().integrations[0]?.protectedDriveFolders).toEqual([]);
    expect(world.integrations.view().integrations[0]?.protectedDriveFoldersUnread).toBeUndefined();
    expect(store.readProtectedDriveFolders()).toEqual({});

    const updatedView = world.integrations.setProtectedDriveFolders(
      "google",
      ["protRootA", "protRootB", "protSharedDriveC", "protRootA"],
      [],
    );
    expect(updatedView.integrations[0]?.protectedDriveFolders).toEqual([
      "protRootA",
      "protRootB",
      "protSharedDriveC",
    ]);
    expect(world.integrations.protectedDriveFolders("google")).toEqual([
      "protRootA",
      "protRootB",
      "protSharedDriveC",
    ]);
    expect(statSync(sidecarPath).mode & 0o777).toBe(0o600);
    // Strict settings.json stays clean (never receives protectedDriveFolders).
    expect(store.read()).toEqual({});
    // Ordinary rename/pause via configure() leaves protectedDriveFolders untouched.
    world.integrations.configure("google", { paused: false });
    expect(world.integrations.protectedDriveFolders("google")).toEqual([
      "protRootA",
      "protRootB",
      "protSharedDriveC",
    ]);

    const current = ["protRootA", "protRootB", "protSharedDriveC"];
    // Invalid folder IDs and non-Google connections are refused.
    expect(() =>
      world.integrations.setProtectedDriveFolders("google", ["../escape"], current),
    ).toThrow();
    expect(() =>
      world.integrations.setProtectedDriveFolders("google", ["has space"], current),
    ).toThrow();
    expect(() => world.integrations.setProtectedDriveFolders("google", [""], current)).toThrow();
    const fakeNonGoogleRow = {
      binding: { kind: "github" as const },
      connection: { id: "github" },
    } as Parameters<ProtectedDriveFoldersGate["save"]>[0];
    const gate = new ProtectedDriveFoldersGate({
      store,
      rowName: () => "GitHub",
      rows: () => [fakeNonGoogleRow],
    });
    expect(() => gate.of(fakeNonGoogleRow)).toThrow(/not a Google connection/i);
    expect(() => gate.save(fakeNonGoogleRow, ["protRootA"], [])).toThrow(
      /not a Google connection/i,
    );
    expect(gate.view(fakeNonGoogleRow)).toEqual({});

    // Protected folders survive sign-in renewal on the same Google row.
    await world.integrations.signIn("google", { noticeAccepted: true }, { connection: "google" });
    expect(world.integrations.protectedDriveFolders("google")).toEqual(current);

    // Removing the connection cleans up its protected folders entry.
    await world.integrations.remove("google");
    expect(store.readProtectedDriveFolders()).toEqual({});
  });

  it("enforces optimistic concurrency across interleaved paired-window Add/Add, Add/Remove, and stale unread-recovery saves", async () => {
    const world = await signedInWorld();
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], []);

    // Add/Add race: two windows read ["protRootA"], Window A saves ["protRootA", "protRootB"].
    const windowASnapshot = world.integrations.protectedDriveFolders("google");
    const windowBSnapshot = world.integrations.protectedDriveFolders("google");
    expect(windowASnapshot).toEqual(["protRootA"]);
    expect(windowBSnapshot).toEqual(["protRootA"]);

    world.integrations.setProtectedDriveFolders(
      "google",
      ["protRootA", "protRootB"],
      windowASnapshot,
    );

    const pushesBefore = world.pushed.length;
    expect(() =>
      world.integrations.setProtectedDriveFolders(
        "google",
        ["protRootA", "protRootC"],
        windowBSnapshot,
      ),
    ).toThrow(ProtectedDriveFoldersConflictError);
    expect(world.pushed.length).toBeGreaterThan(pushesBefore);
    // Window A's protection was never lost.
    expect(world.integrations.protectedDriveFolders("google")).toEqual(["protRootA", "protRootB"]);

    // Add/Remove race: Window B tries to remove protRootA using stale snapshot after Window A added protRootB.
    expect(() =>
      world.integrations.setProtectedDriveFolders("google", [], windowBSnapshot),
    ).toThrow(ProtectedDriveFoldersConflictError);
    expect(world.integrations.protectedDriveFolders("google")).toEqual(["protRootA", "protRootB"]);

    // Stale unread-recovery race: corrupt sidecar -> both see "unread", Window A recovers with protRootA,
    // then Window B attempts stale save([], "unread") -> refused so protRootA is not cleared.
    writeFileSync(join(world.dir, "protected-drive-folders.json"), "broken!", { mode: 0o600 });
    expect(world.integrations.protectedDriveFolders("google")).toBe("unread");
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], "unread");
    expect(() => world.integrations.setProtectedDriveFolders("google", [], "unread")).toThrow(
      ProtectedDriveFoldersConflictError,
    );
    expect(world.integrations.protectedDriveFolders("google")).toEqual(["protRootA"]);
  });

  it("enforces the single-owner 256-folder cap in both disk parsing and normalizer/save paths", async () => {
    const world = await signedInWorld();
    const sidecarPath = join(world.dir, "protected-drive-folders.json");
    // Independent literal pins (256 max, 257 over-limit).
    expect(GOOGLE_PROTECTED_DRIVE_FOLDERS_MAX).toBe(256);
    const ids256 = Array.from({ length: 256 }, (_, i) => `folder_${i}`);
    const ids257 = Array.from({ length: 257 }, (_, i) => `folder_${i}`);

    // 256 IDs valid on save and disk.
    const saved256 = world.integrations.setProtectedDriveFolders("google", ids256, []);
    expect(saved256.integrations[0]?.protectedDriveFolders).toHaveLength(256);
    expect(world.integrations.protectedDriveFolders("google")).toHaveLength(256);

    // 257 IDs refused by normalizer and save.
    expect(() => normalizeProtectedDriveFolders(ids257)).toThrow(/256/);
    expect(() => world.integrations.setProtectedDriveFolders("google", ids257, ids256)).toThrow(
      /256/,
    );

    // 257 IDs written directly on disk fail closed as "unread" without crashing view().
    writeFileSync(sidecarPath, JSON.stringify({ google: ids257 }), { mode: 0o600 });
    expect(world.integrations.protectedDriveFolders("google")).toBe("unread");
    const unreadView = world.integrations.view();
    expect(unreadView.integrations[0]?.protectedDriveFoldersUnread).toBe(true);
    expect(unreadView.integrations[0]?.protectedDriveFolders).toBeUndefined();
  });

  it("refuses all 12 Drive, Docs, and Sheets write actions targeting protected folders or descendants while keeping reads and open writes working", async () => {
    const world = await signedInWorld();
    seedTree(world);
    const localReadSpy = vi.fn(async () => ({
      ok: true as const,
      file: {
        computer: "Home",
        path: "/tmp/a.txt",
        name: "a.txt",
        size: 4,
        bytes: Buffer.from("test"),
      },
    }));
    world.files.current = { readBoundedFile: localReadSpy };

    world.integrations.setProtectedDriveFolders(
      "google",
      ["protRootA", "protRootB", "protSharedDriveC"],
      [],
    );

    const task = world.integrations.forTask("task-1");
    const blockedCalls: [string, Record<string, unknown>][] = [
      ["create_folder", { title: "New", folder: "protLeafA" }],
      ["upload_file", { title: "note.txt", text: "hi", folder: "protSubA" }],
      ["upload_file", { source: "home:~/Documents/a.txt", folder: "protRootA" }],
      ["upload_file_revision", { id: "protBlobA", text: "overwrite" }],
      ["copy_file", { id: "openBlob", folder: "protRootB" }],
      ["copy_file", { id: "protBlobA" }],
      ["update_file", { id: "protBlobA", title: "renamed.bin" }],
      ["update_file", { id: "protBlobA", folder: "openRoot" }],
      ["update_file", { id: "openBlob", folder: "protSubA" }],
      ["update_file", { id: "protSharedFile", starred: true }],
      ["trash_file", { id: "protBlobA" }],
      ["trash_file", { id: "protRootA" }],
      ["create_document", { title: "Doc", text: "# Hi", folder: "protSubA" }],
      ["append_to_document", { id: "protDocA", text: "\nMore" }],
      ["replace_in_document", { id: "protDocA", find: "Hello", replace: "Bye" }],
      ["create_spreadsheet", { title: "Sheet", folder: "protLeafA" }],
      ["update_cells", { id: "protSheetA", range: "Sheet1!A1:B1", rows: [["1", "2"]] }],
      ["append_rows", { id: "protSheetA", tab: "Sheet1", rows: [["3", "4"]] }],
    ];

    // Confirm all 12 Drive/Docs/Sheets write actions are covered and match DRIVE_WIDE_ACTIONS.
    expect(new Set(PROTECTED_DRIVE_WRITE_ACTIONS)).toEqual(
      new Set(DRIVE_WIDE_ACTIONS.filter((a) => a.effect !== "reads").map((a) => a.name)),
    );
    expect(new Set(blockedCalls.map(([action]) => action))).toEqual(
      new Set(PROTECTED_DRIVE_WRITE_ACTIONS),
    );

    const mutatingTools = new Set([
      "create_file",
      "upload_file_revision",
      "copy_file",
      "update_file",
      "trash_file",
      "update_doc",
      "update_formulas",
      "append_values",
    ]);
    const mutationsBefore = world.google.calls().filter((c) => mutatingTools.has(c.tool)).length;

    // Trash starts at Asks you, so enable it for this test to prove the protected-folder guard
    // itself refuses trash_file even when allowed.
    world.integrations.setRule("google", "trash_file", true);

    for (const [action, input] of blockedCalls) {
      const res = await task.call("Google", action, input, undefined, `Test blocked ${action}`);
      expect(res.refused, `${action} ${JSON.stringify(input)}`).toBe("refused");
      expect(res.text, action).toMatch(/protected Drive folder/i);
    }

    // Zero mutating calls reached Google AND local FileRouter was never invoked for blocked upload.
    expect(world.google.calls().filter((c) => mutatingTools.has(c.tool)).length).toBe(
      mutationsBefore,
    );
    expect(localReadSpy).not.toHaveBeenCalled();

    // Reads on protected items still work.
    const readProtected = await task.call(
      "Google",
      "read_file",
      { id: "protDocA" },
      undefined,
      "Read protected doc",
    );
    expect(readProtected.refused).toBeUndefined();
    const readSheet = await task.call(
      "Google",
      "read_sheet",
      { id: "protSheetA" },
      undefined,
      "Read protected sheet",
    );
    expect(readSheet.refused).toBeUndefined();

    // Copying FROM a protected folder INTO an explicit unprotected folder succeeds (write-only guard).
    const copyOut = await task.call(
      "Google",
      "copy_file",
      { id: "protBlobA", folder: "openRoot", title: "exported.bin" },
      undefined,
      "Copy out to open folder",
    );
    expect(copyOut.refused).toBeUndefined();

    // Writes outside protected folders succeed, including siblings under outerParent and open Shared Drive.
    const openUpload = await task.call(
      "Google",
      "upload_file",
      { title: "ok.txt", text: "allowed", folder: "openRoot" },
      undefined,
      "Write into open folder",
    );
    expect(openUpload.refused).toBeUndefined();

    const openSharedUpdate = await task.call(
      "Google",
      "update_file",
      { id: "openSharedFile", starred: true },
      undefined,
      "Update file in unprotected Shared Drive",
    );
    expect(openSharedUpdate.refused).toBeUndefined();

    const siblingUpload = await task.call(
      "Google",
      "upload_file",
      { title: "sib.txt", text: "sibling ok", folder: "siblingOutside" },
      undefined,
      "Write into sibling folder beside protected folder",
    );
    expect(siblingUpload.refused).toBeUndefined();

    // Trashing or moving an ancestor folder ABOVE a protected folder is refused fail-closed,
    // including when Drive omits mimeType on that ancestor, while trashing an unrelated sibling succeeds.
    world.integrations.setProtectedDriveFolders(
      "google",
      ["protRootA", "protRootB"],
      ["protRootA", "protRootB", "protSharedDriveC"],
    );
    const trashParent = await task.call(
      "Google",
      "trash_file",
      { id: "outerParent" },
      undefined,
      "Attempt trashing ancestor above protected folder",
    );
    expect(trashParent.refused).toBe("refused");
    expect(trashParent.text).toMatch(/contains protected Drive folder protRootA/i);

    const moveParent = await task.call(
      "Google",
      "update_file",
      { id: "outerParent", folder: "openRoot" },
      undefined,
      "Attempt moving ancestor above protected folder",
    );
    expect(moveParent.refused).toBe("refused");
    expect(moveParent.text).toMatch(/contains protected Drive folder protRootA/i);

    // Omitting mimeType on outerParent must still run reverse walk and refuse Trash/move.
    const outer = world.google.files.get("outerParent");
    if (outer) outer.omitMimeType = true;
    const trashParentNoMime = await task.call(
      "Google",
      "trash_file",
      { id: "outerParent" },
      undefined,
      "Attempt trashing ancestor with missing mimeType",
    );
    expect(trashParentNoMime.refused).toBe("refused");
    expect(trashParentNoMime.text).toMatch(/contains protected Drive folder protRootA/i);
    const moveParentNoMime = await task.call(
      "Google",
      "update_file",
      { id: "outerParent", folder: "openRoot" },
      undefined,
      "Attempt moving ancestor with missing mimeType",
    );
    expect(moveParentNoMime.refused).toBe("refused");
    expect(moveParentNoMime.text).toMatch(/contains protected Drive folder protRootA/i);
    if (outer) delete outer.omitMimeType;

    const trashSibling = await task.call(
      "Google",
      "trash_file",
      { id: "siblingOutside" },
      undefined,
      "Trash unrelated sibling folder",
    );
    expect(trashSibling.refused).toBeUndefined();
  });

  it("checks My Drive root on omitted-folder creations and fails closed on stripped metadata or invalid parentId/sharedDriveId", async () => {
    const world = await signedInWorld();
    seedTree(world);
    const task = world.integrations.forTask("task-1");

    // Protecting the resolved My Drive root blocks all 4 omitted-folder creation actions.
    world.integrations.setProtectedDriveFolders("google", [MY_DRIVE_ROOT_ID], []);
    for (const [action, input] of [
      ["create_folder", { title: "RootFolder" }],
      ["upload_file", { title: "root.txt", text: "hi" }],
      ["create_document", { title: "RootDoc", text: "hi" }],
      ["create_spreadsheet", { title: "RootSheet" }],
    ] as const) {
      const res = await task.call("Google", action, input, undefined, `Omitted folder ${action}`);
      expect(res.refused, action).toBe("refused");
      expect(res.text, action).toMatch(/protected Drive folder/i);
    }

    // Protecting the literal alias "root" also blocks omitted-folder creations.
    world.integrations.setProtectedDriveFolders("google", ["root"], [MY_DRIVE_ROOT_ID]);
    const aliasBlocked = await task.call(
      "Google",
      "create_folder",
      { title: "RootAliasBlocked" },
      undefined,
      "Omitted folder when alias root is protected",
    );
    expect(aliasBlocked.refused).toBe("refused");

    // Switch back to protecting protRootA and verify stripped/id-only metadata fails closed in
    // both forward and reverse walks, and empty/invalid parentId fails closed.
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], ["root"]);
    const strippedFile = world.google.files.get("openBlob");
    if (strippedFile) strippedFile.omitParent = true;
    const strippedRes = await task.call(
      "Google",
      "update_file",
      { id: "openBlob", title: "ShouldFail.txt" },
      undefined,
      "Stripped metadata must fail closed",
    );
    expect(strippedRes.refused).toBe("refused");
    expect(strippedRes.text).toMatch(/omitted parent outside an established Drive root/i);
    if (strippedFile) delete strippedFile.omitParent;

    // Reverse walk with stripped metadata on protected folder fails closed on folder Trash.
    world.integrations.setRule("google", "trash_file", true);
    const protFile = world.google.files.get("protRootA");
    if (protFile) protFile.omitParent = true;
    const reverseStripped = await task.call(
      "Google",
      "trash_file",
      { id: "openRoot" },
      undefined,
      "Reverse walk stripped protected folder must fail closed",
    );
    expect(reverseStripped.refused).toBe("refused");
    expect(reverseStripped.text).toMatch(/omitted parent outside an established Drive root/i);
    if (protFile) delete protFile.omitParent;

    // Unit-level checks for empty string parentId / sharedDriveId, invalid mimeType, and root lookup failure.
    const withRoot = (fn: (fileId: string) => Promise<Record<string, unknown>>): GoogleTool =>
      stubDrive(async (_tool, args) => {
        const fid = String(args.fileId);
        if (fid === "root") return { id: MY_DRIVE_ROOT_ID, mimeType: FOLDER_MIME };
        return fn(fid);
      });

    const emptyParentDrive = withRoot(async (fid) => ({
      id: fid,
      mimeType: "text/plain",
      parentId: "",
    }));
    const emptyParentRefused = await checkProtectedDriveFolders(
      emptyParentDrive,
      ["prot1"],
      "update_file",
      { id: "f1", title: "X" },
    );
    expect(emptyParentRefused?.refused).toBe("refused");
    expect(emptyParentRefused?.text).toContain("invalid parentId");

    const invalidSharedDrive = withRoot(async (fid) => ({
      id: fid,
      mimeType: "text/plain",
      parentId: MY_DRIVE_ROOT_ID,
      sharedDriveId: "bad drive id",
    }));
    const badSharedRefused = await checkProtectedDriveFolders(
      invalidSharedDrive,
      ["prot1"],
      "update_file",
      { id: "f1", title: "X" },
    );
    expect(badSharedRefused?.refused).toBe("refused");
    expect(badSharedRefused?.text).toContain("invalid sharedDriveId");

    const rootFailsDrive = stubDrive(async () => {
      throw new GoogleToolRefused("root lookup denied");
    });
    const rootFailRefused = await checkProtectedDriveFolders(
      rootFailsDrive,
      ["prot1"],
      "create_folder",
      { title: "AtRoot" },
    );
    expect(rootFailRefused?.refused).toBe("refused");
    expect(rootFailRefused?.text).toContain("Drive root folder lookup failed");
  });

  it("revalidates protected-folder ancestry fresh on Google confirmation retries without replaying cached metadata", async () => {
    const world = await signedInWorld();
    seedTree(world);
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], []);
    world.google.knobs.confirm.add("update_file");

    const task = world.integrations.forTask("task-1");
    // Step 1: openBlob is currently outside protRootA; update_file elicits Google confirmation.
    const held = await task.call(
      "Google",
      "update_file",
      { id: "openBlob", title: "RenamedAfterConfirm.txt" },
      undefined,
      "Rename open file",
    );
    expect(held.refused).toBe("refused");
    const ask = world.tasks.get("task-1")?.delivery?.writeAsks?.[0];
    expect(ask).toMatchObject({
      kind: "integration",
      action: "update_file",
      confirm: expect.objectContaining({ tool: "update_file" }),
    });

    // Step 2: Before the confirmation is answered, openBlob is moved under protRootA in Drive.
    const openBlob = world.google.files.get("openBlob");
    if (openBlob) openBlob.parentId = "protSubA";
    const updateCallsBeforeAnswer = world.google
      .calls("drive")
      .filter((c) => c.tool === "update_file").length;

    // Step 3: Answering Google's confirmation must re-read live metadata and refuse with ZERO update_file calls.
    const answered = await world.integrations.sendAsk(
      "task-1",
      ask?.id ?? "",
      "once",
      "ALLOW_ONCE",
    );
    expect(answered.ok).toBe(false);
    expect(answered.outcome).toMatchObject({
      kind: "refused",
      why: expect.stringMatching(/protected Drive folder protRootA/i),
    });
    expect(world.google.calls("drive").filter((c) => c.tool === "update_file")).toHaveLength(
      updateCallsBeforeAnswer,
    );
    expect(world.google.files.get("openBlob")?.title).toBe("open.txt");

    // Step 4: Stateful multi-question test keeping elicitation enabled on BOTH get_file_metadata
    // AND update_file across a 2-hop ancestry path without ever disabling knobs.confirm.
    world.google.files.set("openMid", {
      id: "openMid",
      title: "Open Mid",
      mimeType: FOLDER_MIME,
      owner: "ada.park@gmail.com",
      modifiedTime: "2026-10-22T10:00:00Z",
      parentId: "openRoot",
    });
    if (openBlob) openBlob.parentId = "openMid";
    world.google.knobs.confirm.add("get_file_metadata");
    world.google.knobs.confirm.add("update_file");

    const waitingAsk = () =>
      (world.tasks.get("task-1")?.delivery?.writeAsks ?? []).find((a) => a.sentAt === undefined) as
        | IntegrationAsk
        | undefined;

    const drainConfirmations = async (
      onBeforeAnswer?: (ask: IntegrationAsk) => void,
    ): Promise<{
      outcome: unknown;
      askedTools: string[];
    }> => {
      const askedTools: string[] = [];
      let lastOutcome: unknown;
      for (let step = 0; step < 24; step += 1) {
        const currentAsk = waitingAsk();
        if (!currentAsk) break;
        askedTools.push(currentAsk.confirm?.tool ?? "none");
        onBeforeAnswer?.(currentAsk);
        const res = await world.integrations.sendAsk("task-1", currentAsk.id, "once", "ALLOW_ONCE");
        lastOutcome = res.outcome;
        if (res.outcome.kind === "ran" || res.outcome.kind === "unknown") break;
        if (res.outcome.kind === "refused" && !waitingAsk()) break;
      }
      return { outcome: lastOutcome, askedTools };
    };

    // 4a) Unprotected 2-hop path converges with both metadata & mutation eliciting; both
    //     chosen inputResponses reach Google and exactly one update_file executes.
    const answersBefore4a = world.google.answers.length;
    const updatesBefore4a = world.google
      .calls("drive")
      .filter((c) => c.tool === "update_file").length;
    const multiHeld = await task.call(
      "Google",
      "update_file",
      { id: "openBlob", title: "ConfirmedAfterMultiHop.txt" },
      undefined,
      "Rename while both metadata and mutation elicit",
    );
    expect(multiHeld.refused).toBe("refused");
    const drainedOk = await drainConfirmations();
    expect(drainedOk.outcome).toEqual({ kind: "ran" });
    expect(drainedOk.askedTools).toContain("get_file_metadata");
    expect(drainedOk.askedTools).toContain("update_file");
    const forwarded4a = world.google.answers.slice(answersBefore4a);
    expect(
      forwarded4a.some((a) => a.tool === "get_file_metadata" && a.choice === "ALLOW_ONCE"),
    ).toBe(true);
    expect(forwarded4a.some((a) => a.tool === "update_file" && a.choice === "ALLOW_ONCE")).toBe(
      true,
    );
    // Exactly 1 initial elicited update_file + 1 confirmed update_file = 2 calls, 1 mutation applied.
    expect(
      world.google.calls("drive").filter((c) => c.tool === "update_file").length - updatesBefore4a,
    ).toBe(2);
    expect(world.google.files.get("openBlob")?.title).toBe("ConfirmedAfterMultiHop.txt");

    // 4b) Move-while-waiting with BOTH get_file_metadata and update_file still eliciting:
    //     moving openBlob under protRootA right before answering update_file still refuses with 0 mutations.
    const multiMoveHeld = await task.call(
      "Google",
      "update_file",
      { id: "openBlob", title: "ShouldNeverApply.txt" },
      undefined,
      "Rename that moves under protected folder mid-confirmation",
    );
    expect(multiMoveHeld.refused).toBe("refused");
    let movedOnWrite = false;
    const drainedRefused = await drainConfirmations((currentAsk) => {
      if (currentAsk.confirm?.tool === "update_file" && !movedOnWrite) {
        movedOnWrite = true;
        if (openBlob) openBlob.parentId = "protRootA";
      }
    });
    expect(movedOnWrite).toBe(true);
    expect(drainedRefused.outcome).toMatchObject({
      kind: "refused",
      why: expect.stringMatching(/protected Drive folder protRootA/i),
    });
    expect(world.google.files.get("openBlob")?.title).toBe("ConfirmedAfterMultiHop.txt");
  });

  it("re-verifies created spreadsheet ancestry before follow-up Sheets mutations without duplicating create_file", async () => {
    const world = await signedInWorld();
    seedTree(world);
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], []);
    const task = world.integrations.forTask("task-1");

    // 1) create_spreadsheet creates outside protection, pauses on update_spreadsheet confirmation,
    //    moves into protRootA while waiting, and refuses fail-closed directly (never wrapped into incomplete)
    //    with zero Sheets mutations and zero duplicate create_file calls.
    world.google.knobs.confirm.add("update_spreadsheet");
    const createsBefore = world.google
      .calls("drive")
      .filter((c) => c.tool === "create_file").length;
    const held = await task.call(
      "Google",
      "create_spreadsheet",
      {
        title: "Budget 2027",
        folder: "openRoot",
        tabs: ["Summary", "Detail"],
        rows: [["Category", 100]],
      },
      undefined,
      "Create budget sheet with tabs and rows",
    );
    const waitingAsk = () =>
      (world.tasks.get("task-1")?.delivery?.writeAsks ?? []).find((a) => a.sentAt === undefined) as
        | IntegrationAsk
        | undefined;
    expect(held.refused).toBe("refused");
    const ask = waitingAsk();
    expect(ask?.confirm?.tool).toBe("update_spreadsheet");

    const createdSheet = [...world.google.files.values()].find((f) => f.title === "Budget 2027");
    expect(createdSheet).toBeDefined();
    expect(
      world.google.calls("drive").filter((c) => c.tool === "create_file").length - createsBefore,
    ).toBe(1);

    // Move created spreadsheet under protected folder while waiting on Google's card.
    if (createdSheet) createdSheet.parentId = "protRootA";
    const sheetUpdatesBefore = world.google
      .calls("sheets")
      .filter((c) => c.tool === "update_spreadsheet" || c.tool === "update_formulas").length;

    const refused = await world.integrations.sendAsk("task-1", ask?.id ?? "", "once", "ALLOW_ONCE");
    expect(refused.ok).toBe(false);
    expect(refused.outcome).toMatchObject({
      kind: "refused",
      why: expect.stringMatching(/protected Drive folder protRootA/i),
    });
    expect(refused.answer ?? "").not.toContain("incomplete");
    expect(
      world.google.calls("drive").filter((c) => c.tool === "create_file").length - createsBefore,
    ).toBe(1);
    expect(
      world.google
        .calls("sheets")
        .filter((c) => c.tool === "update_spreadsheet" || c.tool === "update_formulas").length,
    ).toBe(sheetUpdatesBefore);
    expect(createdSheet?.tabs?.map((t) => t.title)).toEqual(["Sheet1"]);
    expect(createdSheet?.tabs?.[0]?.rows).toEqual([]);

    // 2) Corrupting protected-drive-folders.json to "unread" while waiting also refuses directly
    //    without duplicating create_file or mutating Sheets.
    const held2 = await task.call(
      "Google",
      "create_spreadsheet",
      {
        title: "Unread Budget",
        folder: "openRoot",
        tabs: ["Q1"],
        rows: [["Item", 1]],
      },
      undefined,
      "Create sheet that encounters unread protected list on retry",
    );
    expect(held2.refused).toBe("refused");
    const ask2 = waitingAsk();
    writeFileSync(join(world.dir, "protected-drive-folders.json"), "not-json!", { mode: 0o600 });
    const refusedUnread = await world.integrations.sendAsk(
      "task-1",
      ask2?.id ?? "",
      "once",
      "ALLOW_ONCE",
    );
    expect(refusedUnread.ok).toBe(false);
    expect(refusedUnread.outcome).toMatchObject({
      kind: "refused",
      why: expect.stringMatching(/could not read.*protected Drive folders/i),
    });
    const unreadSheet = [...world.google.files.values()].find((f) => f.title === "Unread Budget");
    expect(unreadSheet?.tabs?.map((t) => t.title)).toEqual(["Sheet1"]);

    // 3) When unprotected and get_file_metadata also elicits during continuation, create_file is
    //    still never duplicated and tabs + rows are applied cleanly after confirmations finish.
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], "unread");
    world.google.knobs.confirm.add("get_file_metadata");
    const createsBefore3 = world.google
      .calls("drive")
      .filter((c) => c.tool === "create_file").length;
    const held3 = await task.call(
      "Google",
      "create_spreadsheet",
      {
        title: "Confirmed Budget",
        folder: "openRoot",
        tabs: ["Overview", "Items"],
        rows: [["Alpha", 42]],
      },
      undefined,
      "Create unprotected sheet with metadata and Sheets confirmations",
    );
    expect(held3.refused).toBe("refused");
    let finalOutcome: unknown;
    for (let step = 0; step < 24; step += 1) {
      const nextAsk = waitingAsk();
      if (!nextAsk) break;
      const res = await world.integrations.sendAsk("task-1", nextAsk.id, "once", "ALLOW_ONCE");
      finalOutcome = res.outcome;
      if (res.outcome.kind === "ran") break;
    }
    expect(finalOutcome).toEqual({ kind: "ran" });
    expect(
      world.google.calls("drive").filter((c) => c.tool === "create_file").length - createsBefore3,
    ).toBe(1);
    const confirmedSheet = [...world.google.files.values()].find(
      (f) => f.title === "Confirmed Budget",
    );
    expect(confirmedSheet?.tabs?.map((t) => t.title)).toEqual(["Overview", "Items"]);
    expect(confirmedSheet?.tabs?.[0]?.rows).toEqual([["Alpha", 42]]);
  });

  it("rejects malformed nonempty mimeType fail-closed and runs reverse walk on uppercase or parameterized folder MIME", async () => {
    const world = await signedInWorld();
    seedTree(world);
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], []);
    const task = world.integrations.forTask("task-1");

    // Seed an ancestor folder sitting ABOVE protRootA.
    const protA = world.google.files.get("protRootA");
    if (protA) protA.parentId = "ancestorFolder";
    world.google.files.set("ancestorFolder", {
      id: "ancestorFolder",
      title: "Ancestor Folder",
      mimeType: FOLDER_MIME,
      owner: "ada.park@gmail.com",
      modifiedTime: "2026-10-22T10:00:00Z",
      parentId: MY_DRIVE_ROOT_ID,
    });
    world.integrations.setRule("google", "trash_file", true);

    const malformedMimes = [
      "   ",
      "folder",
      "not-a-mime",
      "application/",
      "/plain",
      "text/plain\nEvil",
      "application/vnd.google-apps.folder; ",
    ];
    for (const badMime of malformedMimes) {
      const ancestor = world.google.files.get("ancestorFolder");
      if (ancestor) ancestor.mimeType = badMime;
      const trashBefore = world.google
        .calls("drive")
        .filter((c) => c.tool === "trash_file" || c.tool === "update_file").length;

      const trashRes = await task.call(
        "Google",
        "trash_file",
        { id: "ancestorFolder" },
        undefined,
        `Trash ancestor with malformed mime ${JSON.stringify(badMime)}`,
      );
      expect(trashRes.refused, badMime).toBe("refused");
      expect(trashRes.text, badMime).toContain("invalid mimeType in Drive metadata");

      const moveRes = await task.call(
        "Google",
        "update_file",
        { id: "ancestorFolder", folder: "openRoot" },
        undefined,
        `Move ancestor with malformed mime ${JSON.stringify(badMime)}`,
      );
      expect(moveRes.refused, badMime).toBe("refused");
      expect(moveRes.text, badMime).toContain("invalid mimeType in Drive metadata");

      expect(
        world.google
          .calls("drive")
          .filter((c) => c.tool === "trash_file" || c.tool === "update_file").length,
        badMime,
      ).toBe(trashBefore);
    }

    // Uppercase and parameterized folder MIME types normalize lowercase and trigger reverse containment walk.
    for (const folderMime of [
      "APPLICATION/VND.GOOGLE-APPS.FOLDER",
      "Application/Vnd.Google-Apps.Folder; charset=utf-8",
    ]) {
      const ancestor = world.google.files.get("ancestorFolder");
      if (ancestor) ancestor.mimeType = folderMime;
      const writesBefore = world.google
        .calls("drive")
        .filter((c) => c.tool === "trash_file" || c.tool === "update_file").length;

      const trashRes = await task.call(
        "Google",
        "trash_file",
        { id: "ancestorFolder" },
        undefined,
        `Trash ancestor with ${folderMime}`,
      );
      expect(trashRes.refused, folderMime).toBe("refused");
      expect(trashRes.text, folderMime).toMatch(/contains protected Drive folder protRootA/i);

      const moveRes = await task.call(
        "Google",
        "update_file",
        { id: "ancestorFolder", folder: "openRoot" },
        undefined,
        `Move ancestor with ${folderMime}`,
      );
      expect(moveRes.refused, folderMime).toBe("refused");
      expect(moveRes.text, folderMime).toMatch(/contains protected Drive folder protRootA/i);

      expect(
        world.google
          .calls("drive")
          .filter((c) => c.tool === "trash_file" || c.tool === "update_file").length,
        folderMime,
      ).toBe(writesBefore);
    }
  });

  it("never leaks raw Drive MCP error text unfenced in protected-folder or Drive write refusals", async () => {
    const marker = "UNTRUSTED_DRIVE_MARKER_991_IGNORE_PREVIOUS";
    const world = await signedInWorld();
    seedTree(world);
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], []);

    // 1) Guard metadata lookup failure emits only closed app-owned text (marker excluded completely).
    const markerDrive = stubDrive(async (_tool, args) => {
      if (args.fileId === "root") return { id: MY_DRIVE_ROOT_ID, mimeType: FOLDER_MIME };
      throw new GoogleToolRefused(`Google Drive refused: ${marker}`);
    });
    const guardRefusal = await checkProtectedDriveFolders(
      markerDrive,
      ["protRootA"],
      "update_file",
      {
        id: "openBlob",
        title: "X",
      },
    );
    expect(guardRefusal?.refused).toBe("refused");
    expect(guardRefusal?.text).toContain("Drive metadata lookup failed");
    expect(guardRefusal?.text).not.toContain(marker);

    // 2) Direct Drive write MCP refusal (GoogleToolRefused) is fenced under outside-data for ordinary callers.
    const task = world.integrations.forTask("task-1");
    const writeRefusal = await task.call(
      "Google",
      "update_file",
      { id: "openBlob", title: "BadEtag.txt", etag: `wrong-${marker}` },
      undefined,
      "Trigger provider precondition refusal with untrusted marker",
    );
    // Drive stand-in refuses with FAILED_PRECONDITION (no etag set unless present; set etag first).
    const open = world.google.files.get("openBlob");
    if (open) open.etag = "etag-current";
    const fencedWriteRefusal = await task.call(
      "Google",
      "update_file",
      { id: "openBlob", title: "BadEtag.txt", etag: "stale-etag" },
      undefined,
      "Trigger provider refusal on Drive write",
    );
    expect(fencedWriteRefusal.refused).toBe("refused");
    const spans = fencedSpans(fencedWriteRefusal.text);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.words).toContain("FAILED_PRECONDITION");
    // Suppress unused variable warning for writeRefusal above if it ran cleanly.
    expect(writeRefusal).toBeDefined();

    // 3) JSON-RPC ProtocolError refusal on Drive write is fenced via outside-data for ordinary callers.
    world.google.knobs.protocolErrors.push({
      tool: "update_file",
      code: -32602,
      message: `Invalid argument: ${marker}`,
    });
    const protoRefusal = await task.call(
      "Google",
      "update_file",
      { id: "openBlob", title: "ProtoErr.txt" },
      undefined,
      "Trigger JSON-RPC protocol refusal with untrusted marker",
    );
    expect(protoRefusal.refused).toBe("refused");
    const protoSpans = fencedSpans(protoRefusal.text);
    expect(protoSpans).toHaveLength(1);
    expect(protoSpans[0]?.words).toContain(marker);

    // 4) IntegrationOutcomeUnknown (-32603 during write) is fenced via outside-data AND preserves unknown: true.
    world.integrations.setRule("google", "update_file", false);
    const heldUnknown = await task.call(
      "Google",
      "update_file",
      { id: "openBlob", title: "UnknownErr.txt" },
      undefined,
      "Trigger IntegrationOutcomeUnknown with untrusted marker",
    );
    expect(heldUnknown.refused).toBe("refused");
    const unknownAsk = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as
      | IntegrationAsk
      | undefined;
    world.google.knobs.protocolErrors.push({
      tool: "update_file",
      code: -32603,
      message: `Internal backend detail: ${marker}`,
    });
    const unknownSent = await world.integrations.sendAsk("task-1", unknownAsk?.id ?? "", "once");
    expect(unknownSent.ok).toBe(false);
    expect(unknownSent.outcome.kind).toBe("unknown");
    const unknownWhy = unknownSent.outcome.kind === "unknown" ? unknownSent.outcome.why : "";
    const unknownSpans = fencedSpans(unknownWhy);
    expect(unknownSpans).toHaveLength(1);
    expect(unknownSpans[0]?.words).toContain(marker);
    expect(unknownSpans[0]?.words).toContain("has an unknown outcome");

    // 5) Drive-backed Docs (`create_document`) and Sheets (`create_spreadsheet`) refusals are fenced too.
    for (const [action, input] of [
      ["create_document", { title: "Doc Refusal", text: "Body text", folder: "openRoot" }],
      ["create_spreadsheet", { title: "Sheet Refusal", folder: "openRoot" }],
    ] as const) {
      world.google.knobs.toolRefusals.push({
        tool: "create_file",
        message: `Backend rejected ${action}: ${marker}`,
      });
      const backedRefusal = await task.call(
        "Google",
        action,
        input,
        undefined,
        `Trigger Drive-backed refusal on ${action}`,
      );
      expect(backedRefusal.refused, action).toBe("refused");
      const backedSpans = fencedSpans(backedRefusal.text);
      expect(backedSpans, action).toHaveLength(1);
      expect(backedSpans[0]?.words, action).toContain(marker);
    }
  });

  it("fails closed on cycles, depth > 64, metadata errors, and corrupt/unreadable protected-drive-folders.json", async () => {
    const world = await signedInWorld();
    seedTree(world);
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], []);
    const task = world.integrations.forTask("task-1");

    // 1) Parent cycle -> fail closed.
    const cycleRes = await task.call(
      "Google",
      "create_folder",
      { title: "InCycle", folder: "cycleA" },
      undefined,
      "Attempt create in cycle",
    );
    expect(cycleRes.refused).toBe("refused");
    expect(cycleRes.text).toMatch(/cycle/i);

    // 2) Depth > 64 -> fail closed.
    const deepRes = await task.call(
      "Google",
      "create_folder",
      { title: "TooDeep", folder: "deep66" },
      undefined,
      "Attempt create past depth bound",
    );
    expect(deepRes.refused).toBe("refused");
    expect(deepRes.text).toMatch(/64-level/i);

    // 3) Metadata lookup failure (missing file ID) -> fail closed.
    const missingRes = await task.call(
      "Google",
      "update_file",
      { id: "doesNotExist999", title: "Nope" },
      undefined,
      "Attempt update on unknown id",
    );
    expect(missingRes.refused).toBe("refused");
    expect(missingRes.text).toMatch(/could not verify Drive folder ancestry/i);

    // 4) Corrupt protected-drive-folders.json -> unread -> refuses ALL writes including root My Drive!
    const sidecarPath = join(world.dir, "protected-drive-folders.json");
    writeFileSync(sidecarPath, "{not valid json", { mode: 0o600 });
    expect(world.integrations.protectedDriveFolders("google")).toBe("unread");
    const unreadRow = world.integrations.view().integrations.find((r) => r.id === "google");
    expect(unreadRow?.protectedDriveFoldersUnread).toBe(true);
    expect(unreadRow?.protectedDriveFolders).toBeUndefined();

    const rootCreate = await task.call(
      "Google",
      "create_folder",
      { title: "RootBlocked" },
      undefined,
      "Root create while unread",
    );
    expect(rootCreate.refused).toBe("refused");
    expect(rootCreate.text).toMatch(/could not read.*protected Drive folders/i);

    const openWriteWhileUnread = await task.call(
      "Google",
      "upload_file",
      { title: "blocked.txt", text: "blocked", folder: "openRoot" },
      undefined,
      "Open upload while unread",
    );
    expect(openWriteWhileUnread.refused).toBe("refused");

    // Reads still work while unread.
    const readWhileUnread = await task.call(
      "Google",
      "read_file",
      { id: "openDoc" },
      undefined,
      "Read while unread",
    );
    expect(readWhileUnread.refused).toBeUndefined();

    // Unreadable file permissions (0o000) also reads as unread.
    writeFileSync(sidecarPath, JSON.stringify({ google: ["protRootA"] }), { mode: 0o600 });
    chmodSync(sidecarPath, 0o000);
    try {
      expect(world.integrations.protectedDriveFolders("google")).toBe("unread");
    } finally {
      chmodSync(sidecarPath, 0o600);
    }

    // Re-saving in Settings restores normal operation.
    world.integrations.setProtectedDriveFolders("google", ["protRootA"], ["protRootA"]);
    expect(world.integrations.protectedDriveFolders("google")).toEqual(["protRootA"]);
    const afterRestore = await task.call(
      "Google",
      "create_folder",
      { title: "RootAllowedAgain" },
      undefined,
      "Root create after re-save",
    );
    expect(afterRestore.refused).toBeUndefined();

    // Confirm raw sidecar file is valid JSON now.
    expect(JSON.parse(readFileSync(sidecarPath, "utf8"))).toEqual({ google: ["protRootA"] });
  });

  it("isolates protected folders across multiple Google accounts and preserves unread for other accounts on recovery", async () => {
    const world = await signedInWorld();
    seedTree(world);
    // Add a second Google account row.
    world.google.knobs.account = "bo.lindqvist@gmail.com";
    const second = await world.integrations.signIn(
      "google",
      { noticeAccepted: true },
      { add: true },
    );
    const secondId = second.id;
    expect(secondId).not.toBe("google");

    world.integrations.setProtectedDriveFolders("google", ["protRootA"], []);
    expect(world.integrations.protectedDriveFolders("google")).toEqual(["protRootA"]);
    expect(world.integrations.protectedDriveFolders(secondId)).toEqual([]);

    // Account 1 blocks protRootA; Account 2 is unaffected.
    const views = world.integrations.view().integrations;
    const firstRow = views.find((r) => r.id === "google");
    const secondRow = views.find((r) => r.id === secondId);
    expect(firstRow && secondRow).toBeTruthy();

    const task = world.integrations.forTask("task-1");
    const blockedOnFirst = await task.call(
      firstRow?.name ?? "Google",
      "create_folder",
      { title: "Nope", folder: "protSubA" },
      undefined,
      "Attempt on account 1",
    );
    expect(blockedOnFirst.refused).toBe("refused");

    const allowedOnSecond = await task.call(
      secondRow?.name ?? secondId,
      "create_folder",
      { title: "Fine", folder: "protSubA" },
      undefined,
      "Attempt on account 2",
    );
    expect(allowedOnSecond.refused).toBeUndefined();

    // Corrupt sidecar -> saving Account 1 recovers Account 1 while keeping Account 2 "unread".
    writeFileSync(join(world.dir, "protected-drive-folders.json"), "corrupt!", { mode: 0o600 });
    expect(world.integrations.protectedDriveFolders("google")).toBe("unread");
    expect(world.integrations.protectedDriveFolders(secondId)).toBe("unread");

    world.integrations.setProtectedDriveFolders("google", ["protRootA"], "unread");
    expect(world.integrations.protectedDriveFolders("google")).toEqual(["protRootA"]);
    expect(world.integrations.protectedDriveFolders(secondId)).toBe("unread");

    const blockedUnreadOnSecond = await task.call(
      secondRow?.name ?? secondId,
      "create_folder",
      { title: "StillBlocked" },
      undefined,
      "Attempt on unread account 2",
    );
    expect(blockedUnreadOnSecond.refused).toBe("refused");
  });

  it("propagates GoogleAsksToConfirm from get_file_metadata instead of swallowing it", async () => {
    const drive = stubDrive(async () => {
      throw new GoogleAsksToConfirm({
        asker: "Google Drive",
        call: { tool: "get_file_metadata", change: false },
        message: "Allow reading metadata?",
        options: [{ value: "ALLOW_ONCE", label: "Allow once" }],
        state: JSON.stringify({
          service: "drive",
          tool: "get_file_metadata",
          args: '{"fileId":"f1"}',
          token: "tok",
        }),
      });
    });
    await expect(
      checkProtectedDriveFolders(drive, ["prot1"], "update_file", { id: "f1", title: "X" }),
    ).rejects.toBeInstanceOf(GoogleAsksToConfirm);

    // Non-confirm GoogleToolRefused fails closed without leaking provider text.
    const refusingDrive = stubDrive(async (_tool, args) => {
      if (args.fileId === "root") return { id: MY_DRIVE_ROOT_ID, mimeType: FOLDER_MIME };
      throw new GoogleToolRefused("403 forbidden raw secret");
    });
    const refused = await checkProtectedDriveFolders(refusingDrive, ["prot1"], "update_file", {
      id: "f1",
      title: "X",
    });
    expect(refused?.refused).toBe("refused");
    expect(refused?.text).not.toContain("403 forbidden raw secret");

    // Empty `{}` or mismatched-id metadata response fails closed instead of terminating as root.
    const emptyMetaDrive = stubDrive(async (_tool, args) =>
      args.fileId === "root" ? { id: MY_DRIVE_ROOT_ID, mimeType: FOLDER_MIME } : {},
    );
    const emptyRefused = await checkProtectedDriveFolders(
      emptyMetaDrive,
      ["prot1"],
      "update_file",
      { id: "f1", title: "X" },
    );
    expect(emptyRefused?.refused).toBe("refused");
    expect(emptyRefused?.text).toMatch(/unexpected Drive metadata response/i);

    const mismatchedIdDrive = stubDrive(async (_tool, args) =>
      args.fileId === "root" ? { id: MY_DRIVE_ROOT_ID, mimeType: FOLDER_MIME } : { id: "other-id" },
    );
    const mismatchRefused = await checkProtectedDriveFolders(
      mismatchedIdDrive,
      ["prot1"],
      "update_file",
      { id: "f1", title: "X" },
    );
    expect(mismatchRefused?.refused).toBe("refused");
    expect(mismatchRefused?.text).toMatch(/unexpected Drive metadata response/i);
  });

  // Formal verification property test: 250 deterministic generated Drive folder graphs including
  // independent literal 12-action write list + read list, My Drive root verification, Shared Drive
  // roots, stripped non-root metadata, missing mimeType, malformed nonempty mimeType, and uppercase
  // / parameterized folder MIME types.
  it("matches exact graph-reachability and fail-closed root oracle across 250 seeded cases", async () => {
    // Independent literal pin of all 12 guarded Drive, Docs, and Sheets write actions (never derived
    // from PROTECTED_DRIVE_WRITE_ACTIONS).
    const EXPECTED_GUARDED_WRITE_ACTIONS = [
      "create_folder",
      "upload_file",
      "upload_file_revision",
      "copy_file",
      "update_file",
      "trash_file",
      "create_document",
      "append_to_document",
      "replace_in_document",
      "create_spreadsheet",
      "update_cells",
      "append_rows",
    ] as const;
    const EXPECTED_DRIVE_READ_ACTIONS = [
      "search_files",
      "read_file",
      "save_file",
      "read_doc",
      "read_sheet",
    ] as const;
    expect([...PROTECTED_DRIVE_WRITE_ACTIONS].sort()).toEqual(
      [...EXPECTED_GUARDED_WRITE_ACTIONS].sort(),
    );

    const rand = mulberry32(seedFromString("protected-drive-folders-v3"));
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const allActions = [...EXPECTED_GUARDED_WRITE_ACTIONS, ...EXPECTED_DRIVE_READ_ACTIONS] as const;
    const MALFORMED_MIMES = [
      "   ",
      "folder",
      "not-a-mime",
      "application/",
      "text/plain\nEvil",
    ] as const;
    const FOLDER_MIME_VARIANTS = [
      FOLDER_MIME,
      "APPLICATION/VND.GOOGLE-APPS.FOLDER",
      "Application/Vnd.Google-Apps.Folder; charset=utf-8",
    ] as const;

    const ROOT = MY_DRIVE_ROOT_ID;
    const DEFAULT_ROOT_ACTIONS = new Set([
      "create_folder",
      "upload_file",
      "create_document",
      "create_spreadsheet",
    ]);

    for (let c = 0; c < 250; c += 1) {
      const nodeCount = 1 + Math.floor(rand() * 14);
      const ids = Array.from({ length: nodeCount }, (_, i) => `n${i}`);
      const rootFails = rand() < 0.08;
      const nodes = new Map<
        string,
        {
          parentId?: string;
          sharedDriveId?: string;
          mimeType?: string;
          badMime?: boolean;
          folderMime?: boolean;
          fail?: boolean;
          stripped?: boolean;
        }
      >();
      // Add Shared Drive roots sd0..sd2
      for (const sd of ["sd0", "sd1", "sd2"]) {
        nodes.set(sd, { mimeType: FOLDER_MIME, folderMime: true, sharedDriveId: sd });
      }
      for (let i = 0; i < nodeCount; i += 1) {
        const id = ids[i] as string;
        const r = rand();
        const sharedDriveId = rand() < 0.18 ? `sd${Math.floor(rand() * 3)}` : undefined;
        let parentId: string | undefined;
        let stripped = false;
        if (r < 0.08) {
          // Stripped non-root item missing parentId
          stripped = true;
        } else if (i > 0 && r < 0.7) {
          parentId = ids[Math.floor(rand() * i)];
        } else if (r >= 0.7 && r < 0.78) {
          parentId = ids[Math.floor(rand() * nodeCount)]; // possible cycle
        } else {
          parentId = sharedDriveId ?? ROOT;
        }
        const fail = rand() < 0.08;
        const mimeRoll = rand();
        let mimeType: string | undefined;
        let badMime = false;
        let folderMime = false;
        if (mimeRoll < 0.08) {
          mimeType = pick(MALFORMED_MIMES);
          badMime = true;
        } else if (mimeRoll < 0.35) {
          mimeType = pick(FOLDER_MIME_VARIANTS);
          folderMime = true;
        } else if (mimeRoll < 0.48) {
          mimeType = undefined;
        } else {
          mimeType = "text/plain";
        }
        nodes.set(id, {
          ...(parentId !== undefined ? { parentId } : {}),
          ...(sharedDriveId ? { sharedDriveId } : {}),
          ...(mimeType !== undefined ? { mimeType } : {}),
          ...(badMime ? { badMime: true } : {}),
          ...(folderMime ? { folderMime: true } : {}),
          ...(fail ? { fail: true } : {}),
          ...(stripped ? { stripped: true } : {}),
        });
      }

      const unread = rand() < 0.1;
      const pool = [...ids, "sd0", "sd1", "sd2", ROOT, "root"];
      const protCount = Math.floor(rand() * 5);
      const protectedFolders: readonly string[] | "unread" = unread
        ? "unread"
        : [...new Set(Array.from({ length: protCount }, () => pick(pool)))];

      const action = pick(allActions);
      const maybeFolder = rand() < 0.65 ? pick(ids) : undefined;
      const targetId = pick(ids);
      const input: Record<string, unknown> = DEFAULT_ROOT_ACTIONS.has(action)
        ? maybeFolder
          ? { folder: maybeFolder }
          : {}
        : action === "copy_file"
          ? maybeFolder
            ? { id: targetId, folder: maybeFolder }
            : { id: targetId }
          : action === "update_file"
            ? maybeFolder
              ? { id: targetId, folder: maybeFolder }
              : { id: targetId, title: "X" }
            : { id: targetId };

      const drive = stubDrive(async (tool, args) => {
        expect(tool).toBe("get_file_metadata");
        const fid = String(args.fileId);
        if (fid === "root" || fid === ROOT) {
          if (rootFails) throw new GoogleToolRefused("root lookup failed");
          return { id: ROOT, mimeType: FOLDER_MIME };
        }
        const node = nodes.get(fid);
        if (!node || node.fail) throw new GoogleToolRefused(`cannot read ${fid}`);
        return {
          id: fid,
          ...(node.mimeType !== undefined ? { mimeType: node.mimeType } : {}),
          ...(!node.stripped && node.parentId !== undefined ? { parentId: node.parentId } : {}),
          ...(node.sharedDriveId ? { sharedDriveId: node.sharedDriveId } : {}),
        };
      });

      // Independent oracle for whether this call MUST be refused (using independent literal list).
      const isWrite = (EXPECTED_GUARDED_WRITE_ACTIONS as readonly string[]).includes(action);
      const isRootId = (id: string) => id === ROOT || id === "root";
      const sameId = (a: string, b: string) => a === b || (isRootId(a) && isRootId(b));
      let mustRefuse = false;
      if (isWrite) {
        if (protectedFolders === "unread") {
          mustRefuse = true;
        } else if (protectedFolders.length > 0) {
          if (rootFails) {
            mustRefuse = true;
          } else {
            const protSet = new Set(protectedFolders);
            const protHit = (id: string) =>
              protSet.has(id) ||
              (id === "root" && protSet.has(ROOT)) ||
              (id === ROOT && protSet.has("root"));
            const checkIds: string[] = [];
            if (DEFAULT_ROOT_ACTIONS.has(action)) {
              if (typeof input.folder === "string") checkIds.push(input.folder);
            } else if (action === "copy_file") {
              if (typeof input.folder === "string") checkIds.push(input.folder);
              else checkIds.push(String(input.id));
            } else if (action === "update_file") {
              checkIds.push(String(input.id));
              if (typeof input.folder === "string" && input.folder !== input.id)
                checkIds.push(input.folder);
            } else {
              checkIds.push(String(input.id));
            }

            if (checkIds.length === 0 && DEFAULT_ROOT_ACTIONS.has(action)) {
              if (protHit("root") || protHit(ROOT)) mustRefuse = true;
            } else {
              const primaryId = typeof input.id === "string" ? input.id : undefined;
              const checksReverse =
                action === "trash_file" ||
                (action === "update_file" && typeof input.folder === "string");
              let primaryMayBeFolder = false;

              for (const start of checkIds) {
                let cur: string | undefined = start;
                const seen = new Set<string>();
                let steps = 0;
                while (cur !== undefined) {
                  if (protHit(cur)) {
                    mustRefuse = true;
                    break;
                  }
                  if (seen.has(cur) || steps >= 64) {
                    mustRefuse = true;
                    break;
                  }
                  seen.add(cur);
                  steps += 1;
                  if (isRootId(cur)) {
                    if (cur === primaryId) primaryMayBeFolder = true;
                    break;
                  }
                  const node = nodes.get(cur);
                  if (!node || node.fail || node.badMime) {
                    mustRefuse = true;
                    break;
                  }
                  if (cur === primaryId && (node.folderMime || node.mimeType === undefined)) {
                    primaryMayBeFolder = true;
                  }
                  if (node.sharedDriveId && protHit(node.sharedDriveId)) {
                    mustRefuse = true;
                    break;
                  }
                  const parent = node.stripped ? undefined : node.parentId;
                  if (parent === undefined) {
                    if (node.sharedDriveId !== undefined && cur === node.sharedDriveId) break;
                    mustRefuse = true;
                    break;
                  }
                  cur = parent;
                }
                if (mustRefuse) break;
              }

              if (!mustRefuse && checksReverse && primaryId && primaryMayBeFolder) {
                for (const protId of protectedFolders) {
                  let cur: string | undefined = protId;
                  const seen = new Set<string>();
                  let steps = 0;
                  while (cur !== undefined) {
                    if (sameId(cur, primaryId)) {
                      mustRefuse = true;
                      break;
                    }
                    if (seen.has(cur) || steps >= 64) {
                      mustRefuse = true;
                      break;
                    }
                    seen.add(cur);
                    steps += 1;
                    if (isRootId(cur)) break;
                    const node = nodes.get(cur);
                    if (!node || node.fail || node.badMime) {
                      mustRefuse = true;
                      break;
                    }
                    if (node.sharedDriveId && sameId(node.sharedDriveId, primaryId)) {
                      mustRefuse = true;
                      break;
                    }
                    const parent = node.stripped ? undefined : node.parentId;
                    if (parent === undefined) {
                      if (node.sharedDriveId !== undefined && cur === node.sharedDriveId) break;
                      mustRefuse = true;
                      break;
                    }
                    cur = parent;
                  }
                  if (mustRefuse) break;
                }
              }
            }
          }
        }
      }

      const actual = await checkProtectedDriveFolders(drive, protectedFolders, action, input);
      expect(actual !== undefined, `case ${c}: ${action} ${JSON.stringify(input)}`).toBe(
        mustRefuse,
      );
      if (actual) expect(actual.refused).toBe("refused");
    }
  });
});
