import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { googleWorld, probeArrived } from "../../../../../tests/helpers/googleWorld";
import { ProtectedDriveFoldersGate } from "../../protectedDriveFolders";
import { IntegrationSettingsStore } from "../../store";
import { DRIVE_WIDE_ACTIONS } from "./googleAccount";
import { GoogleAsksToConfirm, type GoogleTool, GoogleToolRefused } from "./mcp";
import { checkProtectedDriveFolders, PROTECTED_DRIVE_WRITE_ACTIONS } from "./protectedDriveGuard";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()?.();
});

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
      text: string;
      bytes: Buffer;
      tabs: { sheetId: number; title: string; rows: (string | number | boolean | null)[][] }[];
    }> = {},
  ) => {
    world.google.files.set(id, { id, title, mimeType, owner, modifiedTime: now, ...extra });
  };
  const FOLDER = "application/vnd.google-apps.folder";
  const DOC = "application/vnd.google-apps.document";
  const SHEET = "application/vnd.google-apps.spreadsheet";

  add("outerParent", "Outer Parent", FOLDER);
  add("protRootA", "Protected Root A", FOLDER, { parentId: "outerParent" });
  add("siblingOutside", "Sibling Outside", FOLDER, { parentId: "outerParent" });
  add("protSubA", "Nested Subfolder", FOLDER, { parentId: "protRootA" });
  add("protLeafA", "Deep Folder", FOLDER, { parentId: "protSubA" });
  add("protBlobA", "archive.bin", "application/octet-stream", {
    parentId: "protLeafA",
    bytes: Buffer.from("keep me safe"),
  });
  add("protDocA", "Protected Doc", DOC, { parentId: "protSubA", text: "Hello protected doc" });
  add("protSheetA", "Protected Sheet", SHEET, {
    parentId: "protLeafA",
    tabs: [{ sheetId: 0, title: "Sheet1", rows: [["A", "B"]] }],
  });

  add("protRootB", "Protected Root B", FOLDER);
  add("protSharedFile", "Shared Drive Item", "text/plain", {
    sharedDriveId: "protSharedDriveC",
    text: "shared drive file",
    bytes: Buffer.from("shared drive file"),
  });

  add("openRoot", "Open Folder", FOLDER);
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
  add("cycleA", "Cycle A", FOLDER, { parentId: "cycleB" });
  add("cycleB", "Cycle B", FOLDER, { parentId: "cycleA" });

  // Deep chain exceeding 64 levels.
  add("deep0", "Deep 0", FOLDER);
  for (let i = 1; i <= 66; i += 1) {
    add(`deep${i}`, `Deep ${i}`, FOLDER, { parentId: `deep${i - 1}` });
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

    const updatedView = world.integrations.setProtectedDriveFolders("google", [
      "protRootA",
      "protRootB",
      "protSharedDriveC",
      "protRootA",
    ]);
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

    // Invalid folder IDs and non-Google connections are refused.
    expect(() => world.integrations.setProtectedDriveFolders("google", ["../escape"])).toThrow();
    expect(() => world.integrations.setProtectedDriveFolders("google", ["has space"])).toThrow();
    expect(() => world.integrations.setProtectedDriveFolders("google", [""])).toThrow();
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
    expect(() => gate.save(fakeNonGoogleRow, ["protRootA"])).toThrow(/not a Google connection/i);
    expect(gate.view(fakeNonGoogleRow)).toEqual({});

    // Protected folders survive sign-in renewal on the same Google row.
    await world.integrations.signIn("google", { noticeAccepted: true }, { connection: "google" });
    expect(world.integrations.protectedDriveFolders("google")).toEqual([
      "protRootA",
      "protRootB",
      "protSharedDriveC",
    ]);

    // Removing the connection cleans up its protected folders entry.
    await world.integrations.remove("google");
    expect(store.readProtectedDriveFolders()).toEqual({});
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

    world.integrations.setProtectedDriveFolders("google", [
      "protRootA",
      "protRootB",
      "protSharedDriveC",
    ]);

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

    // Copying FROM a protected folder INTO an explicit unprotected folder succeeds (read-only on source).
    const copyOut = await task.call(
      "Google",
      "copy_file",
      { id: "protBlobA", folder: "openRoot", title: "exported.bin" },
      undefined,
      "Copy out to open folder",
    );
    expect(copyOut.refused).toBeUndefined();

    // Writes outside protected folders succeed, including siblings under outerParent.
    const openUpload = await task.call(
      "Google",
      "upload_file",
      { title: "ok.txt", text: "allowed", folder: "openRoot" },
      undefined,
      "Write into open folder",
    );
    expect(openUpload.refused).toBeUndefined();

    const siblingUpload = await task.call(
      "Google",
      "upload_file",
      { title: "sib.txt", text: "sibling ok", folder: "siblingOutside" },
      undefined,
      "Write into sibling folder beside protected folder",
    );
    expect(siblingUpload.refused).toBeUndefined();

    // Trashing or moving an ancestor folder ABOVE a protected folder is refused fail-closed,
    // while trashing an unrelated sibling folder succeeds.
    world.integrations.setProtectedDriveFolders("google", ["protRootA", "protRootB"]);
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

    const trashSibling = await task.call(
      "Google",
      "trash_file",
      { id: "siblingOutside" },
      undefined,
      "Trash unrelated sibling folder",
    );
    expect(trashSibling.refused).toBeUndefined();
  });

  it("fails closed on cycles, depth > 64, metadata errors, and corrupt/unreadable protected-drive-folders.json", async () => {
    const world = await signedInWorld();
    seedTree(world);
    world.integrations.setProtectedDriveFolders("google", ["protRootA"]);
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
    world.integrations.setProtectedDriveFolders("google", ["protRootA"]);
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

    world.integrations.setProtectedDriveFolders("google", ["protRootA"]);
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

    world.integrations.setProtectedDriveFolders("google", ["protRootA"]);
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

    // Non-confirm GoogleToolRefused fails closed.
    const refusingDrive = stubDrive(async () => {
      throw new GoogleToolRefused("403 forbidden");
    });
    const refused = await checkProtectedDriveFolders(refusingDrive, ["prot1"], "update_file", {
      id: "f1",
      title: "X",
    });
    expect(refused?.refused).toBe("refused");

    // Empty `{}` or mismatched-id metadata response fails closed instead of terminating as root.
    const emptyMetaDrive = stubDrive(async () => ({}));
    const emptyRefused = await checkProtectedDriveFolders(
      emptyMetaDrive,
      ["prot1"],
      "update_file",
      {
        id: "f1",
        title: "X",
      },
    );
    expect(emptyRefused?.refused).toBe("refused");
    expect(emptyRefused?.text).toMatch(/unexpected metadata response/i);

    const mismatchedIdDrive = stubDrive(async () => ({ id: "other-id" }));
    const mismatchRefused = await checkProtectedDriveFolders(
      mismatchedIdDrive,
      ["prot1"],
      "update_file",
      { id: "f1", title: "X" },
    );
    expect(mismatchRefused?.refused).toBe("refused");
  });

  // Formal verification property test: 250 deterministic generated Drive folder graphs.
  it("matches exact graph-reachability and fail-closed oracle across 250 seeded cases", async () => {
    const rand = mulberry32(seedFromString("protected-drive-folders-v1"));
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const allActions = [
      ...PROTECTED_DRIVE_WRITE_ACTIONS,
      "search_files",
      "read_file",
      "save_file",
      "read_sheet",
    ] as const;

    for (let c = 0; c < 250; c += 1) {
      const nodeCount = 1 + Math.floor(rand() * 16);
      const ids = Array.from({ length: nodeCount }, (_, i) => `n${i}`);
      const nodes = new Map<
        string,
        { parentId?: string; sharedDriveId?: string; fail?: boolean }
      >();
      for (let i = 0; i < nodeCount; i += 1) {
        const id = ids[i] as string;
        const r = rand();
        let parentId: string | undefined;
        if (i > 0 && r < 0.72) parentId = ids[Math.floor(rand() * i)];
        else if (r >= 0.72 && r < 0.82) parentId = ids[Math.floor(rand() * nodeCount)]; // possible cycle
        const sharedDriveId = rand() < 0.2 ? `sd${Math.floor(rand() * 3)}` : undefined;
        const fail = rand() < 0.1;
        nodes.set(id, {
          ...(parentId ? { parentId } : {}),
          ...(sharedDriveId ? { sharedDriveId } : {}),
          ...(fail ? { fail: true } : {}),
        });
      }

      const unread = rand() < 0.12;
      const pool = [...ids, "sd0", "sd1", "sd2"];
      const protCount = Math.floor(rand() * 5);
      const protectedFolders: readonly string[] | "unread" = unread
        ? "unread"
        : [...new Set(Array.from({ length: protCount }, () => pick(pool)))];

      const action = pick(allActions);
      const maybeFolder = rand() < 0.7 ? pick(ids) : undefined;
      const targetId = pick(ids);
      const input: Record<string, unknown> =
        action === "create_folder" ||
        action === "upload_file" ||
        action === "create_document" ||
        action === "create_spreadsheet"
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
        const node = nodes.get(fid);
        if (!node || node.fail) throw new GoogleToolRefused(`cannot read ${fid}`);
        return {
          id: fid,
          mimeType: "text/plain",
          ...(node.parentId ? { parentId: node.parentId } : {}),
          ...(node.sharedDriveId ? { sharedDriveId: node.sharedDriveId } : {}),
        };
      });

      // Independent oracle for whether this call MUST be refused.
      const isWrite = (PROTECTED_DRIVE_WRITE_ACTIONS as readonly string[]).includes(action);
      let mustRefuse = false;
      if (isWrite) {
        if (protectedFolders === "unread") {
          mustRefuse = true;
        } else if (protectedFolders.length > 0) {
          const protSet = new Set(protectedFolders);
          const checkIds: string[] = [];
          if (
            action === "create_folder" ||
            action === "upload_file" ||
            action === "create_document" ||
            action === "create_spreadsheet"
          ) {
            if (typeof input.folder === "string") checkIds.push(input.folder);
          } else if (action === "copy_file") {
            if (typeof input.folder === "string") checkIds.push(input.folder);
            else checkIds.push(String(input.id));
          } else if (action === "update_file") {
            checkIds.push(String(input.id));
            if (typeof input.folder === "string") checkIds.push(input.folder);
          } else {
            checkIds.push(String(input.id));
          }

          for (const start of checkIds) {
            let cur: string | undefined = start;
            const seen = new Set<string>();
            let steps = 0;
            while (cur !== undefined) {
              if (protSet.has(cur)) {
                mustRefuse = true;
                break;
              }
              if (seen.has(cur) || steps >= 64) {
                mustRefuse = true;
                break;
              }
              seen.add(cur);
              steps += 1;
              const node = nodes.get(cur);
              if (!node || node.fail) {
                mustRefuse = true;
                break;
              }
              if (node.sharedDriveId && protSet.has(node.sharedDriveId)) {
                mustRefuse = true;
                break;
              }
              cur = node.parentId;
            }
            if (mustRefuse) break;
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
