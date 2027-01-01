import { readFileSync } from "node:fs";
import { servedNumber } from "@shared/i18n/format";
import { NOTICE_ACCEPTED } from "@shared/integrations";
import { fencedSpans } from "@shared/outsideData";
import type { IntegrationAsk } from "@shared/writeAsk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StandInDriveFile } from "../../../../../tests/helpers/driveMcpStandIn";
import { STAND_IN_PROJECT } from "../../../../../tests/helpers/googleStandIn";
import {
  type GoogleWorld,
  type GoogleWorldOptions,
  googleWorld,
  probeArrived,
} from "../../../../../tests/helpers/googleWorld";
import { allowIntegrationReads } from "../../../../../tests/helpers/integrationApprovals";
import { integrationApprovalCard } from "../../../orchestrator/integrationApprovalCard";
import { actionSignature } from "../../../yeses/integrationYeses";
import { IntegrationSettingsStore } from "../../store";
import { GOOGLE_SCOPES } from "./client";
import { DRIVE_ACTIONS, DRIVE_UPLOAD_BYTES } from "./drive";

/**
 * Drive on the Google row through Google's Drive MCP server: read actions
 * (`search_files`, `read_file`, `save_file`) and file-management plus
 * reversible Trash actions (`create_folder`, `upload_file`,
 * `upload_file_revision`, `copy_file`, `update_file`, `trash_file`), never
 * exposing sharing, permissions, download restrictions, permanent deletion,
 * or emptying Trash.
 *
 * Google is the stand-in (`tests/helpers/googleStandIn.ts`, its Drive
 * server in `tests/helpers/driveMcpStandIn.ts`), answering in the shapes
 * Drive's MCP server lists.
 */

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

const DRIVE = "https://www.googleapis.com/auth/drive";
const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** A studio's Drive: a folder with a Doc in it, a Sheet, a photo, a PDF and a trashed Doc. */
const FILES: StandInDriveFile[] = [
  {
    id: "1FoLdEr0rtiz",
    title: "Ortiz Studio",
    mimeType: "application/vnd.google-apps.folder",
    owner: "ada.park@gmail.com",
    modifiedTime: "2026-10-01T09:00:00.000Z",
  },
  {
    id: "1DoCsHoTlIsT",
    title: "October shoot shot list",
    mimeType: "application/vnd.google-apps.document",
    owner: "ada.park@gmail.com",
    modifiedTime: "2026-10-20T17:12:00.000Z",
    parentId: "1FoLdEr0rtiz",
    text: "Roof at 6am, then the courtyard. Lena brings the 85mm.",
  },
  {
    id: "1ShEeTbUdGeT",
    title: "Shoot budget",
    mimeType: "application/vnd.google-apps.spreadsheet",
    owner: "lena@ortiz-studio.com",
    modifiedTime: "2026-10-18T11:30:00.000Z",
    text: "Item,Cost\nLights,420\nPermits,180",
  },
  {
    id: "1PhOtOrOoF",
    title: "roof.jpg",
    mimeType: "image/jpeg",
    owner: "ada.park@gmail.com",
    modifiedTime: "2026-10-21T06:05:00.000Z",
    bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
  },
  {
    id: "1InVoIcE2214",
    title: "Invoice 2214.pdf",
    mimeType: PDF,
    owner: "lena@ortiz-studio.com",
    modifiedTime: "2026-10-22T08:00:00.000Z",
    text: "Invoice 2214 for the October shoot",
    bytes: Buffer.from("%PDF-1.7\nInvoice 2214\n%%EOF\n"),
  },
  {
    id: "1OlDdRaFt",
    title: "Old shot list draft",
    mimeType: "application/vnd.google-apps.document",
    owner: "ada.park@gmail.com",
    modifiedTime: "2026-09-01T10:00:00.000Z",
    trashed: true,
    text: "Roof at 7am",
  },
];

type Fixture = GoogleWorld;
const fixture = (...args: GoogleWorldOptions) => googleWorld(cleanup, ...args);

/** Signed in with every box ticked, Drive filled, reads allowed and the sign-in's probe answered. */
async function signedIn(grant: readonly string[] = GOOGLE_SCOPES): Promise<Fixture> {
  const world = await fixture();
  for (const file of FILES) world.google.files.set(file.id, file);
  world.google.knobs.consent.grant = [...grant];
  await world.integrations.signIn("google", NOTICE_ACCEPTED);
  await probeArrived(world);
  allowIntegrationReads(world.integrations);
  return world;
}

/** An answer's JSON, read from the one span Google's words are fenced in. */
function parsed(text: string) {
  const [span] = fencedSpans(text);
  if (!span) throw new Error(`Not fenced as data from outside: ${text.slice(0, 120)}`);
  return JSON.parse(span.words) as Record<string, unknown>;
}

const call = (world: Fixture, action: string, input: unknown) =>
  world.integrations.forTask("task-1").call("Google", action, input, undefined, "For the shoot.");

describe("Drive on the Google row", () => {
  it("searches by name, words, folder and type, leaving trashed files out, and lists each file's facts", async () => {
    const world = await signedIn();
    const found = parsed(
      (await call(world, "search_files", { words: "roof", type: "document", max: 10 })).text,
    );
    expect(found).toEqual({
      files: [
        {
          id: "1DoCsHoTlIsT",
          name: "October shoot shot list",
          type: "application/vnd.google-apps.document",
          owner: "ada.park@gmail.com",
          modified: "2026-10-20T17:12:00.000Z",
          link: "https://drive.google.com/file/d/1DoCsHoTlIsT/view",
        },
      ],
    });
    expect(world.google.calls("drive").at(-1)?.args).toEqual({
      query:
        "fullText contains 'roof' and mimeType = 'application/vnd.google-apps.document' and trashed = false",
      pageSize: 10,
      excludeContentSnippets: true,
    });

    const inFolder = parsed(
      (await call(world, "search_files", { folder: "1FoLdEr0rtiz", max: 10 })).text,
    );
    expect((inFolder.files as { id: string }[]).map((file) => file.id)).toEqual(["1DoCsHoTlIsT"]);

    // A quote in a name stays inside Drive's quoted value.
    await call(world, "search_files", { name: "Lena's", max: 5 });
    expect(world.google.calls("drive").at(-1)?.args.query).toBe(
      "title contains 'Lena\\'s' and trashed = false",
    );
  });

  it("pages a long search with next_page", async () => {
    const world = await signedIn();
    const first = parsed((await call(world, "search_files", { name: "o", max: 2 })).text);
    expect(first.files).toHaveLength(2);
    expect(first.next_page).toBe("2");
    const next = parsed(
      (await call(world, "search_files", { name: "o", max: 2, page: String(first.next_page) }))
        .text,
    );
    expect(world.google.calls("drive").at(-1)?.args).toMatchObject({
      pageToken: "2",
      query: "title contains 'o' and trashed = false",
    });
    expect((next.files as unknown[]).length).toBeGreaterThan(0);

    // Google's page token continues the search that made it, so a page
    // given without that search's words would list other files.
    const before = world.google.calls("drive").length;
    expect(
      await call(world, "search_files", { max: 2, page: String(first.next_page) }),
    ).toMatchObject({ refused: "invalid" });
    expect(world.google.calls("drive")).toHaveLength(before);
  });

  it("refuses a search that names nothing to search by", async () => {
    const world = await signedIn();
    const before = world.google.calls("drive").length;
    const answer = await call(world, "search_files", { max: 5 });
    expect(answer.refused).toBe("invalid");
    expect(world.google.calls("drive")).toHaveLength(before);
  });

  it("reads a file's text, says when Drive reads none, and cuts a long one saying so", async () => {
    const world = await signedIn();
    expect(parsed((await call(world, "read_file", { id: "1DoCsHoTlIsT" })).text)).toEqual({
      id: "1DoCsHoTlIsT",
      name: "October shoot shot list",
      link: "https://drive.google.com/file/d/1DoCsHoTlIsT/view",
      content: "Roof at 6am, then the courtyard. Lena brings the 85mm.",
    });
    expect(parsed((await call(world, "read_file", { id: "1PhOtOrOoF" })).text)).toEqual({
      id: "1PhOtOrOoF",
      name: "roof.jpg",
      link: "https://drive.google.com/file/d/1PhOtOrOoF/view",
      note: "Drive reads no text from this file. save_file saves it whole.",
    });

    // A transcript of 150,000 characters: the answer keeps the first 100,000.
    const long = "a".repeat(150_000);
    world.google.files.set("1LoNgNoTeS", {
      id: "1LoNgNoTeS",
      title: "Interview transcript",
      mimeType: "application/vnd.google-apps.document",
      owner: "ada.park@gmail.com",
      modifiedTime: "2026-10-22T09:00:00.000Z",
      text: long,
    });
    const cut = parsed((await call(world, "read_file", { id: "1LoNgNoTeS" })).text);
    expect(String(cut.content)).toHaveLength(100_000);
    expect(cut).toMatchObject({ cut: true, length: 150_000 });
  });

  it("saves an ordinary file byte for byte, and a Doc as PDF or Word into the task's hand-over folder", async () => {
    const world = await signedIn();
    const invoice = await call(world, "save_file", { id: "1InVoIcE2214" });
    expect(invoice.refused).toBeUndefined();
    const saved = parsed(invoice.text);
    expect(saved).toMatchObject({ name: "Invoice 2214.pdf", type: PDF });
    expect(readFileSync(String(saved.path)).equals(FILES[4]?.bytes ?? Buffer.alloc(1))).toBe(true);

    const asPdf = parsed((await call(world, "save_file", { id: "1DoCsHoTlIsT" })).text);
    expect(asPdf).toMatchObject({ name: "October shoot shot list.pdf", type: PDF });
    expect(world.google.calls("drive").at(-1)).toMatchObject({
      tool: "download_file_content",
      args: { fileId: "1DoCsHoTlIsT", exportMimeType: PDF },
    });
    expect(readFileSync(String(asPdf.path), "utf8").startsWith("%PDF-")).toBe(true);

    const asWord = parsed(
      (await call(world, "save_file", { id: "1DoCsHoTlIsT", as: "docx" })).text,
    );
    expect(asWord).toMatchObject({ name: "October shoot shot list.docx", type: DOCX });

    // A slash in a Drive title is part of the name, never a folder.
    world.google.files.set("1BuDgEt1022", {
      id: "1BuDgEt1022",
      title: "Budget 10/22",
      mimeType: "application/vnd.google-apps.document",
      owner: "ada.park@gmail.com",
      modifiedTime: "2026-10-22T09:00:00.000Z",
      text: "Lenses, roof permit, lunch.",
    });
    const dated = parsed((await call(world, "save_file", { id: "1BuDgEt1022" })).text);
    expect(dated).toMatchObject({ name: "Budget 10-22.pdf", type: PDF });
  });

  it("refuses a folder, an export the type does not take and a format for an ordinary file, downloading nothing", async () => {
    const world = await signedIn();
    const downloads = () =>
      world.google.calls("drive").filter((entry) => entry.tool === "download_file_content");
    expect(await call(world, "save_file", { id: "1FoLdEr0rtiz" })).toMatchObject({
      refused: "invalid",
    });
    expect(await call(world, "save_file", { id: "1DoCsHoTlIsT", as: "xlsx" })).toEqual({
      text: "File 1DoCsHoTlIsT exports as pdf or docx, not xlsx.",
      refused: "invalid",
    });
    expect(await call(world, "save_file", { id: "1PhOtOrOoF", as: "pdf" })).toMatchObject({
      refused: "invalid",
    });
    expect(downloads()).toEqual([]);
  });

  it("refuses a file past 25 MB before downloading it", async () => {
    const world = await signedIn();
    world.google.files.set("1BiGvIdEo", {
      id: "1BiGvIdEo",
      title: "roof timelapse.mov",
      mimeType: "video/quicktime",
      owner: "ada.park@gmail.com",
      modifiedTime: "2026-10-21T07:00:00.000Z",
      bytes: Buffer.alloc(25 * 1024 * 1024 + 1),
    });
    expect(await call(world, "save_file", { id: "1BiGvIdEo" })).toEqual({
      text: "File 1BiGvIdEo is 26 MB, past the 25 MB save_file saves, so nothing was saved. Ask the captain to download it from Drive.",
      refused: "refused",
    });
    expect(world.google.calls("drive").map((entry) => entry.tool)).not.toContain(
      "download_file_content",
    );
  });

  // The captain's answer 2a on INF-6447: "Keep Gmail and Calendar; Drive waits for a new sign-in".
  it("keeps a sign-in that leaves Drive out, says so on the row, and refuses Drive before any card while Gmail works", async () => {
    const world = await signedIn(GOOGLE_SCOPES.filter((scope) => scope !== DRIVE));
    const { google, integrations, tasks } = world;
    const row = integrations.view().integrations[0];
    expect(row).toMatchObject({ id: "google", health: "ok" });
    expect(row?.client?.withoutDrive).toBe(true);

    // Even with no rule allowing it, the refusal comes before the captain is asked.
    integrations.setRule("google", "search_files", false);
    const refused = await call(world, "search_files", { name: "shot", max: 5 });
    expect(refused).toEqual({
      text: "Not run: Drive, Docs and Sheets were not added to the captain's Google sign-in, so nothing reached Google. The captain chooses Sign in again on the Google row in Settings -> Integrations and presses Select all on Google's page; Gmail and Calendar keep working meanwhile.",
      refused: "refused",
    });
    expect(tasks.get("task-1")?.delivery?.writeAsks ?? []).toEqual([]);
    expect(google.calls("drive")).toEqual([]);

    expect((await call(world, "search_mail", { max: 1 })).refused).toBeUndefined();
  });

  it("names Drive's MCP service when it is off, with Google's page that turns it on", async () => {
    const world = await signedIn();
    world.google.knobs.off.add("drive");
    const refused = await call(world, "read_file", { id: "1DoCsHoTlIsT" });
    expect(refused.refused).toBe("refused");
    const mcp = world.integrations.view().integrations[0]?.client?.mcp;
    expect(mcp).toEqual({
      refused: "service",
      off: ["drive"],
      link: `https://console.cloud.google.com/flows/enableapi?apiid=drivemcp.googleapis.com&project=${STAND_IN_PROJECT}&authuser=ada.park%40gmail.com`,
    });
    expect(mcp).not.toHaveProperty("services");
  });
});

describe("Drive write and reversible Trash actions on the Google row", () => {
  it("creates folders, uploads raw text files without Docs conversion, uploads revisions with etag, copies, updates metadata, and reversibly trashes after Infinitary approval", async () => {
    const world = await signedIn();
    const row = () => world.integrations.view().integrations.find((entry) => entry.id === "google");
    for (const action of [
      "create_folder",
      "upload_file",
      "upload_file_revision",
      "copy_file",
      "update_file",
    ])
      expect(row()?.actions.find((a) => a.name === action)).toMatchObject({
        effect: "changes",
        rule: "allow",
      });
    expect(row()?.actions.find((a) => a.name === "trash_file")).toMatchObject({
      effect: "changes",
      destructive: true,
      rule: "ask",
    });

    // 1. create_folder at root and nested inside it.
    const folder = parsed(
      (await call(world, "create_folder", { title: "Deliverables", folder: "1FoLdEr0rtiz" })).text,
    );
    const folderId = String(folder.id);
    expect(folder).toMatchObject({
      id: folderId,
      name: "Deliverables",
      type: "application/vnd.google-apps.folder",
      folder: "1FoLdEr0rtiz",
      link: `https://drive.google.com/file/d/${folderId}/view`,
    });
    expect(world.google.calls("drive").at(-1)).toMatchObject({
      tool: "create_file",
      args: {
        title: "Deliverables",
        contentMimeType: "application/vnd.google-apps.folder",
        parentId: "1FoLdEr0rtiz",
      },
    });

    // 2. upload_file (inline text) preserves raw MIME type via disableConversionToGoogleType: true.
    const uploaded = parsed(
      (
        await call(world, "upload_file", {
          title: "manifest.json",
          text: '{"version":1}',
          mime_type: "application/json",
          folder: folderId,
        })
      ).text,
    );
    const fileId = String(uploaded.id);
    expect(uploaded).toMatchObject({
      id: fileId,
      name: "manifest.json",
      type: "application/json",
      folder: folderId,
      link: `https://drive.google.com/file/d/${fileId}/view`,
    });
    expect(typeof uploaded.etag).toBe("string");
    expect(world.google.calls("drive").at(-1)).toMatchObject({
      tool: "create_file",
      args: {
        title: "manifest.json",
        contentMimeType: "application/json",
        textContent: '{"version":1}',
        disableConversionToGoogleType: true,
        parentId: folderId,
      },
    });
    expect(world.google.files.get(fileId)).toMatchObject({
      mimeType: "application/json",
      text: '{"version":1}',
    });

    // 3. upload_file_revision propagates optional etag and refuses stale etag.
    const firstEtag = String(uploaded.etag);
    const rev = parsed(
      (
        await call(world, "upload_file_revision", {
          id: fileId,
          text: '{"version":2}',
          mime_type: "application/json",
          etag: firstEtag,
        })
      ).text,
    );
    expect(rev).toMatchObject({
      id: fileId,
      type: "application/json",
      link: `https://drive.google.com/file/d/${fileId}/view`,
    });
    expect(typeof rev.revision).toBe("string");
    expect(typeof rev.etag).toBe("string");
    expect(rev.etag).not.toBe(firstEtag);
    expect(world.google.calls("drive").at(-1)).toMatchObject({
      tool: "upload_file_revision",
      args: {
        fileId,
        contentMimeType: "application/json",
        textContent: '{"version":2}',
        etag: firstEtag,
      },
    });
    const staleRev = await call(world, "upload_file_revision", {
      id: fileId,
      text: '{"version":3}',
      mime_type: "application/json",
      etag: firstEtag,
    });
    expect(staleRev.refused).toBe("refused");
    expect(staleRev.text).toContain("FAILED_PRECONDITION");

    // 4. copy_file with new title and folder.
    const copied = parsed(
      (
        await call(world, "copy_file", {
          id: fileId,
          title: "manifest-copy.json",
          folder: "1FoLdEr0rtiz",
        })
      ).text,
    );
    const copyId = String(copied.id);
    expect(copied).toMatchObject({
      id: copyId,
      name: "manifest-copy.json",
      type: "application/json",
      folder: "1FoLdEr0rtiz",
    });
    expect(world.google.calls("drive").at(-1)).toMatchObject({
      tool: "copy_file",
      args: { fileId, title: "manifest-copy.json", parentId: "1FoLdEr0rtiz" },
    });

    // 5. update_file renames, moves, sets description and starred, and enforces etag.
    const currentEtag = String(rev.etag);
    const updated = parsed(
      (
        await call(world, "update_file", {
          id: fileId,
          title: "manifest-v2.json",
          folder: "1FoLdEr0rtiz",
          description: "Current release manifest",
          starred: true,
          etag: currentEtag,
        })
      ).text,
    );
    expect(updated).toMatchObject({
      id: fileId,
      name: "manifest-v2.json",
      folder: "1FoLdEr0rtiz",
      description: "Current release manifest",
      starred: true,
    });
    expect(world.google.calls("drive").at(-1)).toMatchObject({
      tool: "update_file",
      args: {
        fileId,
        title: "manifest-v2.json",
        parentId: "1FoLdEr0rtiz",
        description: "Current release manifest",
        starred: true,
        etag: currentEtag,
      },
    });
    const staleUpdate = await call(world, "update_file", {
      id: fileId,
      title: "stale.json",
      etag: currentEtag,
    });
    expect(staleUpdate.refused).toBe("refused");
    expect(staleUpdate.text).toContain("FAILED_PRECONDITION");

    // 6. trash_file waits for Infinitary approval card by default, then moves to reversible Trash.
    const callsBeforeTrash = world.google.calls("drive").length;
    const asked = await call(world, "trash_file", { id: copyId });
    expect(asked.refused).toBe("refused");
    expect(world.google.calls("drive")).toHaveLength(callsBeforeTrash);
    const ask = world.tasks.get("task-1")?.delivery?.writeAsks?.[0];
    expect(ask).toMatchObject({ kind: "integration", action: "trash_file", always: "none" });
    const trashed = await world.integrations.sendAsk("task-1", ask?.id ?? "", "once");
    expect(trashed.outcome).toEqual({ kind: "ran" });
    expect(parsed(trashed.answer ?? "")).toEqual({
      id: copyId,
      trashed: true,
      link: `https://drive.google.com/file/d/${copyId}/view`,
    });
    expect(world.google.files.get(copyId)?.trashed).toBe(true);
    // Trashed item is hidden from ordinary search_files (trashed = false).
    const afterTrash = parsed(
      (await call(world, "search_files", { name: "manifest-copy.json", max: 10 })).text,
    );
    expect(afterTrash.files).toEqual([]);
  });

  it("never exposes sharing or permanent delete actions and rejects forbidden metadata fields across every Drive write action", async () => {
    const world = await signedIn();
    const names =
      world.integrations
        .view()
        .integrations.find((entry) => entry.id === "google")
        ?.actions.map((a) => a.name) ?? [];
    for (const forbidden of [
      "share_file",
      "delete_file",
      "empty_trash",
      "permanently_delete",
      "update_permissions",
    ])
      expect(names).not.toContain(forbidden);

    const forbiddenFields = [
      ["writersCanShare", true],
      ["inheritedPermissionsDisabled", true],
      ["downloadRestriction", { restrictedReader: true }],
      ["permissions", []],
      ["trashed", true],
      ["readOnly", true],
      ["readOnlyReason", "locked"],
      ["addAppProperties", []],
      ["upsertAppProperties", []],
      ["removeAppProperties", []],
    ] as const;

    const validInputs: [string, Record<string, unknown>][] = [
      ["create_folder", { title: "Folder" }],
      ["upload_file", { title: "a.txt", text: "hi" }],
      ["upload_file_revision", { id: "1InVoIcE2214", text: "hi" }],
      ["copy_file", { id: "1InVoIcE2214" }],
      ["update_file", { id: "1InVoIcE2214", title: "Renamed.pdf" }],
      ["trash_file", { id: "1InVoIcE2214" }],
    ];

    const driveBefore = world.google.calls("drive").length;
    for (const [action, base] of validInputs) {
      expect(names).toContain(action);
      for (const [field, value] of forbiddenFields) {
        const res = await call(world, action, { ...base, [field]: value });
        expect(res.refused, `${action} with ${field}`).toBe("invalid");
        expect(res.text, `${action} with ${field}`).toContain("That input does not fit");
      }
    }
    expect(world.google.calls("drive")).toHaveLength(driveBefore);
  });

  it("rejects zero-byte, ambiguous, and oversized inline payloads before calling Drive MCP, naming exact bytes, limit, and alternative path", async () => {
    const world = await signedIn();
    const driveBefore = world.google.calls("drive").length;

    // Empty string rejected on upload_file and upload_file_revision.
    expect(await call(world, "upload_file", { title: "empty.txt", text: "" })).toMatchObject({
      refused: "invalid",
    });
    expect(
      await call(world, "upload_file_revision", { id: "1InVoIcE2214", text: "" }),
    ).toMatchObject({ refused: "invalid" });

    // Both text and source, neither text nor source, missing title for text, empty update_file.
    expect(
      await call(world, "upload_file", {
        title: "both.txt",
        text: "abc",
        source: "home:/tmp/a.txt",
      }),
    ).toMatchObject({ refused: "invalid" });
    expect(await call(world, "upload_file", { title: "neither.txt" })).toMatchObject({
      refused: "invalid",
    });
    expect(await call(world, "upload_file", { text: "no title" })).toMatchObject({
      refused: "invalid",
    });
    expect(await call(world, "update_file", { id: "1InVoIcE2214" })).toMatchObject({
      refused: "invalid",
    });

    // Empty inline text (`text: ""`) reaches checkInlineDriveUploadInput and refuses with
    // exact 0-byte diagnostic BEFORE approval holding (under both Asks you and GoogleAsksToConfirm).
    world.integrations.setRule("google", "upload_file", false);
    world.google.knobs.confirm.add("upload_file_revision");
    for (const [action, input] of [
      ["upload_file", { title: "empty.txt", text: "" }],
      ["upload_file_revision", { id: "1InVoIcE2214", text: "" }],
    ] as const) {
      const emptyRes = await call(world, action, input);
      expect(emptyRes.refused, action).toBe("invalid");
      expect(emptyRes.text).toContain("0 bytes");
      expect(emptyRes.text).toContain(action);
    }

    // Independent literal pin for Infinitary's local raw-byte upload limit (5 MiB = 5,242,880 bytes;
    // local limit pending live Drive MCP calibration).
    const LOCAL_DRIVE_UPLOAD_CEILING_BYTES = 5_242_880;
    expect(DRIVE_UPLOAD_BYTES).toBe(LOCAL_DRIVE_UPLOAD_CEILING_BYTES);

    // Oversized UTF-8 text (multi-byte characters where byteLength > 5,242,880).
    const multiByteChar = "🚀"; // 4 UTF-8 bytes
    const overText = multiByteChar.repeat(Math.floor(LOCAL_DRIVE_UPLOAD_CEILING_BYTES / 4) + 1);
    const overBytes = Buffer.byteLength(overText, "utf8");
    expect(overBytes).toBe(5_242_884);

    // Must refuse BEFORE keepAsk / keepConfirm / ask-ahead (under both Asks you and Google asks),
    // describing 5,242,880 bytes (5 MiB) accurately as Infinitary's local upload limit.
    for (const [action, input] of [
      ["upload_file", { title: "big.txt", text: overText }],
      ["upload_file_revision", { id: "1InVoIcE2214", text: overText }],
    ] as const) {
      const res = await call(world, action, input);
      expect(res.refused, action).toBe("refused");
      expect(res.text).toContain(servedNumber(overBytes));
      expect(res.text).toContain(
        `Infinitary's local ${servedNumber(LOCAL_DRIVE_UPLOAD_CEILING_BYTES)}-byte (5 MiB) upload limit`,
      );
      expect(res.text).not.toContain("accepts over Drive MCP");
      expect(res.text.toLowerCase()).toContain("google drive");
    }
    const aheadOver = await world.integrations.forTask("task-1").ahead?.([
      {
        name: "Google",
        action: "upload_file",
        input: { title: "big.txt", text: overText },
        reason: "Oversized ahead row",
      },
    ]);
    expect(aheadOver?.data?.rows).toEqual([
      expect.objectContaining({
        state: "refused",
        why: expect.stringContaining(servedNumber(LOCAL_DRIVE_UPLOAD_CEILING_BYTES)),
      }),
    ]);

    expect(world.tasks.get("task-1")?.delivery?.writeAsks ?? []).toEqual([]);
    expect(world.google.calls("drive")).toHaveLength(driveBefore);
  });

  it("enforces one-time Infinitary approval on trash_file across card presentation, ask-ahead, task grants, and repeat Trash", async () => {
    const world = await signedIn();
    const taskRef = { id: "task-1", title: "Clean up Drive" };
    const task = world.integrations.forTask("task-1");

    // 1) ask-ahead refuses trash_file with a clear one-time-only refusal and keeps zero asks.
    const ahead = await task.ahead?.([
      {
        name: "Google",
        action: "trash_file",
        input: { id: "1InVoIcE2214" },
        reason: "Pre-approve trashing invoice",
      },
    ]);
    expect(ahead?.data?.rows).toEqual([
      expect.objectContaining({
        action: "trash_file",
        state: "refused",
        why: expect.stringMatching(/one-time approval/i),
      }),
    ]);
    expect(world.tasks.get("task-1")?.delivery?.writeAsks ?? []).toEqual([]);

    // 2) Calling trash_file raises an approval card with removal title and ONLY Only this time + Not now.
    const held1 = await call(world, "trash_file", { id: "1InVoIcE2214" });
    expect(held1.refused).toBe("refused");
    const ask1 = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as IntegrationAsk | undefined;
    expect(ask1).toMatchObject({
      kind: "integration",
      action: "trash_file",
      always: "none",
      oneTime: true,
    });
    const card = integrationApprovalCard(ask1 as IntegrationAsk, taskRef);
    expect(card.title).toBe("Allow a removal on Google?");
    expect(card.actions?.map((a) => a.id)).toEqual(["deny", "once"]);
    expect(card.body).not.toContain("Allow for this task");
    expect(card.body).not.toContain("data-inf-ask-first");

    // 3) Attempting sendAsk(..., "task") is refused with zero Drive MCP calls and zero stored allowances.
    const callsBefore = world.google.calls("drive").length;
    const taskAttempt = await world.integrations.sendAsk("task-1", ask1?.id ?? "", "task");
    expect(taskAttempt.ok).toBe(false);
    expect(taskAttempt.outcome).toMatchObject({
      kind: "refused",
      why: expect.stringMatching(/one-time approval/i),
    });
    expect(world.google.calls("drive")).toHaveLength(callsBefore);
    expect(world.tasks.get("task-1")?.delivery?.integrationAllowances ?? []).toEqual([]);

    // 4) Pre-existing task allowance for trash_file seeded with the REAL connection ref,
    // real actionSignature(trashSpec), real scope, and current ruleMark is still never honored.
    const settingsStore = new IntegrationSettingsStore(world.dir);
    const realRef = settingsStore.connections().google?.ref;
    const trashSpec = DRIVE_ACTIONS.find((spec) => spec.name === "trash_file");
    expect(realRef).toBeTruthy();
    expect(trashSpec).toBeDefined();
    const realMark = settingsStore.ruleMarks()[realRef ?? ""]?.trash_file ?? "";
    world.tasks.delivery.allowIntegration("task-1", {
      connection: realRef ?? "",
      action: "trash_file",
      signature: actionSignature(trashSpec as (typeof DRIVE_ACTIONS)[number]),
      scope: "trash 1InVoIcE2214",
      words: "moving Drive item 1InVoIcE2214 to Trash",
      mark: realMark,
      at: world.clock.now,
      card: "prior-card",
    });
    const held2 = await call(world, "trash_file", { id: "1InVoIcE2214" });
    expect(held2.refused).toBe("refused");
    const ask2 = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as IntegrationAsk | undefined;
    expect(ask2?.id).not.toBe(ask1?.id);

    // 5) Approving once runs Trash, restoring the file, and calling trash_file again requires a fresh card.
    const trashedOnce = await world.integrations.sendAsk("task-1", ask2?.id ?? "", "once");
    expect(trashedOnce.outcome).toEqual({ kind: "ran" });
    expect(world.google.files.get("1InVoIcE2214")?.trashed).toBe(true);
    const restored = world.google.files.get("1InVoIcE2214");
    if (restored) restored.trashed = false;

    const held3 = await call(world, "trash_file", { id: "1InVoIcE2214" });
    expect(held3.refused).toBe("refused");
    const ask3 = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as IntegrationAsk | undefined;
    expect(ask3?.id).not.toBe(ask2?.id);

    // 6) Explicit per-action Settings rule still applies when explicitly enabled.
    world.integrations.setRule("google", "trash_file", true);
    const explicitAllowed = await call(world, "trash_file", { id: "1InVoIcE2214" });
    expect(explicitAllowed.refused).toBeUndefined();
    expect(world.google.files.get("1InVoIcE2214")?.trashed).toBe(true);
  });

  it("keeps large valid inline upload text out of durable writeAsks and card HTML under Asks you and GoogleAsksToConfirm, verifying SHA-256 and failing closed on expiry", async () => {
    const world = await signedIn();
    const taskRef = { id: "task-1", title: "Upload large text" };
    const sentinel = "MID_BODY_SENTINEL_MUST_NOT_ENTER_WRITE_ASKS_OR_CARD_HTML";
    const largeText = `${"HEADER-LINE ".repeat(30)}\n${sentinel}\n${"BODY-PAYLOAD-DATA ".repeat(1200)}`;
    const largeBytes = Buffer.byteLength(largeText, "utf8");
    expect(largeBytes).toBeGreaterThan(20_000);
    expect(largeBytes).toBeLessThan(5_242_880);

    // 1) Asks you path: persisted writeAsks JSON and rendered card HTML omit raw body and mid-body sentinel.
    world.integrations.setRule("google", "upload_file", false);
    const heldAsk = await call(world, "upload_file", {
      title: "large-notes.txt",
      text: largeText,
    });
    expect(heldAsk.refused).toBe("refused");
    const ask = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as IntegrationAsk | undefined;
    expect(ask).toBeDefined();
    expect(ask?.input).not.toContain(sentinel);
    expect(ask?.input.length).toBeLessThan(1024);
    expect(ask?.input).toContain("$infinitaryPayloadRef");
    expect(ask?.input).toContain(String(largeBytes));

    const askCard = integrationApprovalCard(ask as IntegrationAsk, taskRef);
    expect(askCard.body).not.toContain(sentinel);
    expect(askCard.body).toContain(servedNumber(largeBytes));
    expect(askCard.body).toContain("sha256");

    // Approving resolves the exact original bytes from ephemeral memory and uploads them to Drive MCP.
    const uploadedAsk = await world.integrations.sendAsk("task-1", ask?.id ?? "", "once");
    expect(uploadedAsk.outcome).toEqual({ kind: "ran" });
    const uploadedId = String(parsed(uploadedAsk.answer ?? "").id);
    expect(world.google.files.get(uploadedId)?.text).toBe(largeText);

    // 2) GoogleAsksToConfirm path: persisted writeAsks JSON and confirm card HTML also omit raw body.
    world.integrations.setRule("google", "upload_file", true);
    world.google.knobs.confirm.add("create_file");
    const heldConfirm = await call(world, "upload_file", {
      title: "large-confirm.txt",
      text: largeText,
    });
    expect(heldConfirm.refused).toBe("refused");
    const confirmAsk = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as
      | IntegrationAsk
      | undefined;
    expect(confirmAsk?.confirm?.tool).toBe("create_file");
    expect(confirmAsk?.input).not.toContain(sentinel);
    expect(confirmAsk?.input.length).toBeLessThan(1024);

    const confirmCard = integrationApprovalCard(confirmAsk as IntegrationAsk, taskRef);
    expect(confirmCard.body).not.toContain(sentinel);
    expect(confirmCard.body).toContain(servedNumber(largeBytes));

    const confirmedUpload = await world.integrations.sendAsk(
      "task-1",
      confirmAsk?.id ?? "",
      "once",
      "ALLOW_ONCE",
    );
    expect(confirmedUpload.outcome).toEqual({ kind: "ran" });
    const confirmedId = String(parsed(confirmedUpload.answer ?? "").id);
    expect(world.google.files.get(confirmedId)?.text).toBe(largeText);

    // 3) Expiry / restart fail-closed: advancing clock past 1h TTL refuses with zero Drive calls.
    world.google.knobs.confirm.delete("create_file");
    world.integrations.setRule("google", "upload_file", false);
    await call(world, "upload_file", { title: "expired.txt", text: largeText });
    const expiredAsk = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as
      | IntegrationAsk
      | undefined;
    const driveCallsBeforeExpiry = world.google.calls("drive").length;
    world.clock.now += 61 * 60 * 1000;
    const expiredRes = await world.integrations.sendAsk("task-1", expiredAsk?.id ?? "", "once");
    expect(expiredRes.ok).toBe(false);
    expect(expiredRes.outcome).toMatchObject({
      kind: "refused",
      why: expect.stringMatching(/no longer in memory/i),
    });
    expect(world.google.calls("drive")).toHaveLength(driveCallsBeforeExpiry);

    // 4) SHA-256 mismatch fails closed with zero Drive calls.
    await call(world, "upload_file", { title: "tampered.txt", text: largeText });
    const tamperedAsk = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as
      | IntegrationAsk
      | undefined;
    const tamperedInput = JSON.parse(tamperedAsk?.input ?? "{}") as {
      text: { sha256: string };
    };
    tamperedInput.text.sha256 = "0".repeat(64);
    const tamperedRes = await world.integrations.sendTaken(
      "task-1",
      { ask: { ...(tamperedAsk as IntegrationAsk), input: JSON.stringify(tamperedInput) } },
      "once",
    );
    expect(tamperedRes.ok).toBe(false);
    expect(tamperedRes.outcome).toMatchObject({
      kind: "refused",
      why: expect.stringMatching(/SHA-256/i),
    });
    expect(world.google.calls("drive")).toHaveLength(driveCallsBeforeExpiry);
  });

  it("keeps >4 KiB inline upload bodies out of Automatic review and callAudit while letting <=4 KiB and source uploads reach Automatic review", async () => {
    const world = await signedIn();
    const sentinel = "AUTO_REVIEW_BODY_SENTINEL_NEVER_LEAK_7731";
    const largeText = `${"PREFACE ".repeat(30)}\n${sentinel}\n${"PAYLOAD_CHUNK ".repeat(1600)}`;
    expect(Buffer.byteLength(largeText, "utf8")).toBeGreaterThan(20_000);

    const reviewCalls: { taskId: string; tool: string; input: string }[] = [];
    const reviewSpy = vi.fn(async (taskId: string, callArgs: { tool: string; input: string }) => {
      reviewCalls.push({ taskId, ...callArgs });
      return "allow" as const;
    });
    world.crew.mode = "auto";
    world.crew.review = reviewSpy;
    world.files.current = {
      readBoundedFile: async () => ({
        ok: true as const,
        file: {
          computer: "Home",
          path: "/tmp/small.bin",
          name: "small.bin",
          size: 4,
          bytes: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
        },
      }),
    };

    // 1) 20 KiB inline upload_file and upload_file_revision under Automatic review:
    //    reviewer model is NEVER invoked, call is NEVER auto-approved, falls back to bounded approval card,
    //    and callAudit records contain zero raw body sentinel.
    for (const [action, input] of [
      ["upload_file", { title: "auto-large.txt", text: largeText }],
      ["upload_file_revision", { id: "1InVoIcE2214", text: largeText }],
    ] as const) {
      const res = await call(world, action, input);
      expect(res.refused, action).toBe("refused");
      expect(reviewSpy).toHaveBeenCalledTimes(0);
      const ask = world.tasks.get("task-1")?.delivery?.writeAsks?.[0] as IntegrationAsk | undefined;
      expect(ask?.action).toBe(action);
      expect(ask?.input).not.toContain(sentinel);
      expect(ask?.input).toContain("$infinitaryPayloadRef");
      expect(JSON.stringify(world.audit)).not.toContain(sentinel);

      // Approving the fallback card uploads the exact 20 KiB text and keeps post-approval audit bounded too.
      const sent = await world.integrations.sendAsk("task-1", ask?.id ?? "", "once");
      expect(sent.outcome).toEqual({ kind: "ran" });
      expect(JSON.stringify(world.audit)).not.toContain(sentinel);
      const uploadedId =
        action === "upload_file" ? String(parsed(sent.answer ?? "").id) : "1InVoIcE2214";
      expect(world.google.files.get(uploadedId)?.text).toBe(largeText);
    }

    // 2) Small (<= 4 KiB) inline text upload still reaches Automatic review and runs when allowed.
    const smallText = "Short reviewable text under 4 KiB.";
    const smallRes = await call(world, "upload_file", {
      title: "auto-small.txt",
      text: smallText,
    });
    expect(smallRes.refused).toBeUndefined();
    expect(reviewSpy).toHaveBeenCalledTimes(1);
    expect(reviewCalls[0]?.input).toContain(smallText);

    // 3) Local `source:` upload reaches Automatic review with metadata path only (zero binary bytes).
    const sourceRes = await call(world, "upload_file", {
      source: "home:~/Documents/small.bin",
    });
    expect(sourceRes.refused).toBeUndefined();
    expect(reviewSpy).toHaveBeenCalledTimes(2);
    expect(reviewCalls[1]?.input).toContain("home:~/Documents/small.bin");
    expect(reviewCalls[1]?.input).not.toContain("3q2+7w==");
  });

  it("relays GoogleAsksToConfirm unaltered on Drive write calls and refuses mutating unknown outcomes without silent retries", async () => {
    const world = await signedIn();
    world.google.knobs.confirm.add("create_file");

    const held = await call(world, "create_folder", { title: "Needs Confirm" });
    expect(held.refused).toBe("refused");
    const ask = world.tasks.get("task-1")?.delivery?.writeAsks?.[0];
    expect(ask).toMatchObject({
      kind: "integration",
      action: "create_folder",
      confirm: expect.objectContaining({
        asker: "Google Drive",
        tool: "create_file",
      }),
    });
    const allowed = await world.integrations.sendAsk("task-1", ask?.id ?? "", "once", "ALLOW_ONCE");
    expect(allowed.outcome).toEqual({ kind: "ran" });
    const created = parsed(allowed.answer ?? "");
    expect(created).toMatchObject({ name: "Needs Confirm" });

    // Unknown outcome on mutating call (connection drop after Drive took the mutation).
    world.google.knobs.confirm.delete("create_file");
    world.google.knobs.afterTaking.push("drop");
    const dropped = await call(world, "update_file", {
      id: String(created.id),
      title: "Dropped Rename",
    });
    expect(dropped.refused).toBe("refused");
    expect(dropped.text).toContain("has an unknown outcome");
    expect(dropped.text).toContain("Do not repeat this call");
    // Only one update_file call was sent (never retried).
    expect(world.google.calls("drive").filter((c) => c.tool === "update_file")).toHaveLength(1);
  });

  it("refuses all new Drive write actions before any card when the sign-in left Drive out", async () => {
    const world = await signedIn(GOOGLE_SCOPES.filter((scope) => scope !== DRIVE));
    for (const [action, input] of [
      ["create_folder", { title: "New" }],
      ["upload_file", { title: "a.txt", text: "hello" }],
      ["upload_file_revision", { id: "1InVoIcE2214", text: "hello" }],
      ["copy_file", { id: "1InVoIcE2214" }],
      ["update_file", { id: "1InVoIcE2214", title: "b.txt" }],
      ["trash_file", { id: "1InVoIcE2214" }],
    ] as const) {
      const res = await call(world, action, input);
      expect(res.refused, action).toBe("refused");
      expect(res.text).toContain("Drive, Docs and Sheets were not added");
    }
    expect(world.tasks.get("task-1")?.delivery?.writeAsks ?? []).toEqual([]);
    expect(world.google.calls("drive")).toEqual([]);
  });

  // Surface optional etag in search_files and read_file when Drive MCP returns it (`docs/integrations.md`).
  it("surfaces optional etag in search_files and read_file when Drive MCP returns it and omits it when absent", async () => {
    const world = await signedIn();
    world.google.files.set("1EtAgTeXt", {
      id: "1EtAgTeXt",
      title: "Tagged notes.txt",
      mimeType: "text/plain",
      owner: "ada.park@gmail.com",
      modifiedTime: "2026-10-22T10:00:00.000Z",
      etag: "etag-text-01",
      text: "Hello with etag",
      bytes: Buffer.from("Hello with etag"),
    });
    world.google.files.set("1EtAgBiN", {
      id: "1EtAgBiN",
      title: "Tagged photo.jpg",
      mimeType: "image/jpeg",
      owner: "ada.park@gmail.com",
      modifiedTime: "2026-10-22T10:05:00.000Z",
      etag: "etag-bin-02",
      bytes: Buffer.from([0xff, 0xd8, 0xff]),
    });

    const foundTagged = parsed(
      (await call(world, "search_files", { name: "Tagged", max: 10 })).text,
    );
    expect(foundTagged.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "1EtAgTeXt", etag: "etag-text-01" }),
        expect.objectContaining({ id: "1EtAgBiN", etag: "etag-bin-02" }),
      ]),
    );

    const foundUntagged = parsed(
      (await call(world, "search_files", { name: "October shoot shot list", max: 5 })).text,
    );
    const untaggedFile = (foundUntagged.files as Record<string, unknown>[])[0];
    expect(untaggedFile?.id).toBe("1DoCsHoTlIsT");
    expect("etag" in (untaggedFile ?? {})).toBe(false);

    const readTagged = parsed((await call(world, "read_file", { id: "1EtAgTeXt" })).text);
    expect(readTagged).toEqual({
      id: "1EtAgTeXt",
      name: "Tagged notes.txt",
      link: "https://drive.google.com/file/d/1EtAgTeXt/view",
      etag: "etag-text-01",
      content: "Hello with etag",
    });

    const readBinTagged = parsed((await call(world, "read_file", { id: "1EtAgBiN" })).text);
    expect(readBinTagged).toEqual({
      id: "1EtAgBiN",
      name: "Tagged photo.jpg",
      link: "https://drive.google.com/file/d/1EtAgBiN/view",
      etag: "etag-bin-02",
      note: "Drive reads no text from this file. save_file saves it whole.",
    });

    const readUntagged = parsed((await call(world, "read_file", { id: "1DoCsHoTlIsT" })).text);
    expect("etag" in readUntagged).toBe(false);
  });
});
