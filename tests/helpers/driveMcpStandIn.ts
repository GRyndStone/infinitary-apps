/**
 * Google's Drive MCP server, as the Google stand-in serves it
 * (`googleStandIn.ts`): the four read tools the Google row calls and
 * create_file, which makes a new doc or sheet, by
 * Google's own name, input fields and answer shapes, as `tools/list` on
 * drivemcp.googleapis.com gave them (their `inputSchema` and
 * `outputSchema`), over the SDK's 2026-07-28 server. Every answer carries
 * `structuredContent`, as Google's do. Google lists no `outputSchema` for
 * download_file_content, so its `{ id, title, mimeType, content }` answer,
 * with the content base64-encoded as its description says, is assumed here;
 * only a call to Google's own server proves it.
 *
 * Only what Google's list and descriptions state is modelled: search takes
 * Drive's query words joined by `and` (`title contains`, `fullText
 * contains`, `'<id>' in ancestors`, `mimeType =`, `mimeType contains`,
 * `trashed =`), with a value in single quotes whose quote and backslash are
 * escaped by a backslash; a file's size is a string of bytes; a Google
 * Doc, Sheet or Slides deck downloads only as an export, and its content
 * comes base64-encoded. create_file makes one of Google's own types
 * named in `contentMimeType` with no content, and converts a text upload to
 * a Doc, as its description says; how Google's Markdown import reads the
 * text is assumed here (heading and bold marks dropped). Each tool answers
 * a key granted none of Drive's permissions Google's insufficient-scopes
 * refusal.
 */

import { randomBytes } from "node:crypto";
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ApprovalWorld, askingFirst } from "./googleMcpStandIn";

/** Default synthetic My Drive root folder ID modeled by `driveMcpServer`. */
export const MY_DRIVE_ROOT_ID = "0AMyDriveRoot0001";

/** One file in the stand-in's Drive. */
export type StandInDriveFile = {
  id: string;
  title: string;
  mimeType: string;
  owner: string;
  modifiedTime: string;
  /** The folder it sits in; absent defaults to My Drive root (`MY_DRIVE_ROOT_ID`) or `sharedDriveId`. */
  parentId?: string;
  /** Optional Shared Drive root id. */
  sharedDriveId?: string;
  /** Test hook: omit `parentId` from `get_file_metadata` responses to simulate stripped metadata. */
  omitParent?: true;
  /** Test hook: omit `mimeType` from `get_file_metadata` responses. */
  omitMimeType?: true;
  description?: string;
  starred?: boolean;
  etag?: string;
  trashed?: boolean;
  /** The text Drive reads from it; absent, Drive reads none (an image, a zip). */
  text?: string;
  /** Its bytes, for a file that is not one of Google's own types. */
  bytes?: Buffer;
  /** A Google Sheet's tabs, in order (`docsSheetsMcpStandIn.ts`). */
  tabs?: StandInTab[];
  /** Shared with the signed-in account to view only, so Docs refuses an edit to it. */
  viewOnly?: boolean;
};

/** One tab of a stand-in Google Sheet: its id, its name and its cells' values, row by row. */
export type StandInTab = {
  sheetId: number;
  title: string;
  rows: (string | number | boolean | null)[][];
};

export type DriveWorld = {
  files: Map<string, StandInDriveFile>;
  /** Optional override for this stand-in account's My Drive root folder ID. */
  rootId?: string;
  /** The signed-in account, the owner of a file create_file makes. */
  owner: () => string;
  /** The permissions the request's key was granted. */
  granted: () => string[];
  /** Google's question before the tools it names, as Gmail's stand-in asks it. */
  asks?: ApprovalWorld;
  /** Called once a mutating Drive tool has taken effect (`knobs.afterTaking`). */
  took?: () => void;
};

/** What Google's own types export as, by Drive's export type: the stand-in's bytes for each. */
const EXPORTED: Record<string, (file: StandInDriveFile) => Buffer> = {
  "application/pdf": (file) =>
    Buffer.from(`%PDF-1.7\n% ${file.title}\n${file.text ?? ""}\n%%EOF\n`),
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": (file) =>
    Buffer.from(`PK\u0003\u0004word/document.xml ${file.text ?? ""}`),
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": (file) =>
    Buffer.from(`PK\u0003\u0004xl/workbook.xml ${file.text ?? ""}`),
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": (file) =>
    Buffer.from(`PK\u0003\u0004ppt/presentation.xml ${file.text ?? ""}`),
};

/** Which exports each of Google's own types takes, as Drive's export list names them. */
const EXPORTS_OF: Record<string, string[]> = {
  "application/vnd.google-apps.document": [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ],
  "application/vnd.google-apps.spreadsheet": [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ],
  "application/vnd.google-apps.presentation": [
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ],
};

const ANSWER = z.looseObject({});
const FILES_A_PAGE = 100;

const text = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
  structuredContent: value as Record<string, unknown>,
});
const refused = (words: string): CallToolResult => ({
  content: [{ type: "text", text: words }],
  isError: true,
});

const isTextMimeType = (mimeType: string) =>
  mimeType.startsWith("text/") || mimeType === "application/json";

const sizeOf = (file: StandInDriveFile) =>
  file.bytes
    ? String(file.bytes.length)
    : file.mimeType.startsWith("application/vnd.google-apps.")
      ? undefined
      : "0";

function described(file: StandInDriveFile, rootId: string) {
  const size = sizeOf(file);
  const isRoot =
    file.id === rootId ||
    file.id === "root" ||
    (file.sharedDriveId !== undefined && file.id === file.sharedDriveId);
  const effectiveParent = file.omitParent
    ? undefined
    : file.parentId !== undefined
      ? file.parentId
      : isRoot
        ? undefined
        : (file.sharedDriveId ?? rootId);
  return {
    id: file.id,
    title: file.title,
    ...(!file.omitMimeType ? { mimeType: file.mimeType } : {}),
    owner: file.owner,
    modifiedTime: file.modifiedTime,
    ...(size !== undefined ? { fileSize: size } : {}),
    ...(file.description !== undefined ? { description: file.description } : {}),
    ...(file.starred !== undefined ? { starred: file.starred } : {}),
    viewUrl: `https://drive.google.com/file/d/${file.id}/view`,
    ...(effectiveParent !== undefined ? { parentId: effectiveParent } : {}),
    ...(file.sharedDriveId !== undefined ? { sharedDriveId: file.sharedDriveId } : {}),
    ...(file.etag ? { etag: file.etag } : {}),
  };
}

const nextEtag = () => `etag-${randomBytes(8).toString("hex")}`;

/** One quoted value of Drive's query words, with its escapes undone. */
const QUOTED = String.raw`'((?:[^'\\]|\\.)*)'`;
const unquote = (value: string) => value.replace(/\\(.)/g, "$1");

/** Drive's query words split at each `and` outside a quoted value. */
function clausesOf(query: string): string[] {
  const clauses: string[] = [];
  let current = "";
  let quoted = false;
  for (let at = 0; at < query.length; at += 1) {
    const char = query[at] ?? "";
    if (quoted && char === "\\") {
      current += char + (query[at + 1] ?? "");
      at += 1;
      continue;
    }
    if (char === "'") quoted = !quoted;
    if (!quoted && query.startsWith(" and ", at)) {
      clauses.push(current);
      current = "";
      at += 4;
      continue;
    }
    current += char;
  }
  return [...clauses, current];
}

/** Whether a file matches Drive's query words; throws Google's words for a clause it does not take. */
function matches(
  file: StandInDriveFile,
  query: string,
  files: Map<string, StandInDriveFile>,
  rootId: string,
): boolean {
  return clausesOf(query).every((raw) => {
    const clause = raw.trim();
    let found = new RegExp(String.raw`^title contains ${QUOTED}$`).exec(clause);
    if (found) return file.title.toLowerCase().includes(unquote(found[1] ?? "").toLowerCase());
    found = new RegExp(String.raw`^fullText contains ${QUOTED}$`).exec(clause);
    if (found) {
      const words = unquote(found[1] ?? "").toLowerCase();
      return `${file.title} ${file.text ?? ""}`.toLowerCase().includes(words);
    }
    found = new RegExp(String.raw`^${QUOTED} in ancestors$`).exec(clause);
    if (found) {
      const folder = unquote(found[1] ?? "");
      const target = folder === "root" ? rootId : folder;
      const seen = new Set<string>();
      const parentOf = (entry: StandInDriveFile | undefined): string | undefined => {
        if (!entry) return undefined;
        if (entry.parentId !== undefined)
          return entry.parentId === "root" ? rootId : entry.parentId;
        if (
          entry.id === rootId ||
          entry.id === "root" ||
          (entry.sharedDriveId !== undefined && entry.id === entry.sharedDriveId)
        )
          return undefined;
        return entry.sharedDriveId ?? rootId;
      };
      for (let at = parentOf(file); at && !seen.has(at); at = parentOf(files.get(at))) {
        seen.add(at);
        if (at === target) return true;
      }
      return false;
    }
    found = new RegExp(String.raw`^mimeType = ${QUOTED}$`).exec(clause);
    if (found) return file.mimeType === unquote(found[1] ?? "");
    found = new RegExp(String.raw`^mimeType contains ${QUOTED}$`).exec(clause);
    if (found) return file.mimeType.includes(unquote(found[1] ?? ""));
    found = /^trashed = (true|false)$/.exec(clause);
    if (found) return (file.trashed === true) === (found[1] === "true");
    throw new Error(`Invalid Value: ${clause}`);
  });
}

/** Drive's MCP server, one per request, over the stand-in's files. */
export function driveMcpServer(world: DriveWorld): McpServer {
  const server = askingFirst(new McpServer({ name: "drivemcp", version: "ESF" }), world.asks);
  const scoped = (): CallToolResult | undefined =>
    world
      .granted()
      .some((scope) =>
        ["drive", "drive.readonly"].some(
          (name) => scope === `https://www.googleapis.com/auth/${name}`,
        ),
      )
      ? undefined
      : refused("Request had insufficient authentication scopes.");
  const rootId = world.rootId ?? MY_DRIVE_ROOT_ID;
  const find = (id: string) => world.files.get(id);
  const isFolderId = (id: string) =>
    id === "root" || id === rootId || world.files.get(id)?.mimeType === FOLDER;
  const normalizeParent = (id: string | undefined) => (id === "root" ? rootId : id);
  const myDriveRoot = () => ({
    id: rootId,
    title: "My Drive",
    mimeType: FOLDER,
    owner: world.owner(),
    modifiedTime: "2026-01-01T00:00:00.000Z",
    viewUrl: "https://drive.google.com/drive/my-drive",
  });
  server.registerTool(
    "search_files",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({
        query: z.string().optional(),
        pageSize: z.number().int().min(1).max(FILES_A_PAGE).optional(),
        pageToken: z.string().optional(),
        excludeContentSnippets: z.boolean().optional(),
        orderBy: z.string().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, pageSize, pageToken }) => {
      const scope = scoped();
      if (scope) return scope;
      let listed: StandInDriveFile[];
      try {
        listed = [...world.files.values()].filter((file) =>
          query ? matches(file, query, world.files, rootId) : !file.trashed,
        );
      } catch (error) {
        return refused((error as Error).message);
      }
      const offset = Number(pageToken ?? 0);
      const size = pageSize ?? FILES_A_PAGE;
      return text({
        files: listed.slice(offset, offset + size).map((file) => described(file, rootId)),
        ...(offset + size < listed.length ? { nextPageToken: String(offset + size) } : {}),
      });
    },
  );
  server.registerTool(
    "get_file_metadata",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({
        fileId: z.string(),
        excludeContentSnippets: z.boolean().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ fileId }) => {
      const scope = scoped();
      if (scope) return scope;
      const file = find(fileId) ?? (fileId === "root" ? find(rootId) : undefined);
      if (file) return text(described(file, rootId));
      if (fileId === "root" || fileId === rootId) return text(myDriveRoot());
      return refused(`File not found: ${fileId}.`);
    },
  );
  server.registerTool(
    "read_file_content",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({ fileId: z.string(), includeComments: z.boolean().optional() }),
      annotations: { readOnlyHint: true },
    },
    async ({ fileId }) => {
      const scope = scoped();
      if (scope) return scope;
      const file = find(fileId);
      if (!file) return refused(`File not found: ${fileId}.`);
      const view = {
        title: file.title,
        viewUrl: described(file, rootId).viewUrl,
        ...(file.etag ? { etag: file.etag } : {}),
      };
      return text(
        file.text === undefined
          ? { ...view, textFormattingNotSupported: true }
          : { ...view, fileContent: file.text },
      );
    },
  );
  server.registerTool(
    "download_file_content",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({
        fileId: z.string(),
        exportMimeType: z.string().optional(),
        revisionId: z.string().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ fileId, exportMimeType }) => {
      const scope = scoped();
      if (scope) return scope;
      const file = find(fileId);
      if (!file) return refused(`File not found: ${fileId}.`);
      const exports = EXPORTS_OF[file.mimeType];
      if (exports) {
        const exporting = exportMimeType ? EXPORTED[exportMimeType] : undefined;
        if (!exportMimeType || !exports.includes(exportMimeType) || !exporting)
          return refused(
            `Only files with binary content can be downloaded. Use Export with Docs Editors files.`,
          );
        return text({
          id: file.id,
          title: file.title,
          mimeType: exportMimeType,
          content: exporting(file).toString("base64"),
        });
      }
      if (exportMimeType) return refused(`Export only supports Docs Editors files.`);
      return text({
        id: file.id,
        title: file.title,
        mimeType: file.mimeType,
        content: (file.bytes ?? Buffer.alloc(0)).toString("base64"),
      });
    },
  );
  server.registerTool(
    "create_file",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({
        title: z.string(),
        textContent: z.string().optional(),
        base64Content: z.string().optional(),
        contentMimeType: z.string().optional(),
        disableConversionToGoogleType: z.boolean().optional(),
        parentId: z.string().optional(),
        pregeneratedId: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({
      title,
      textContent,
      base64Content,
      contentMimeType,
      disableConversionToGoogleType,
      parentId,
      pregeneratedId,
    }) => {
      const scope = scoped();
      if (scope) return scope;
      if (textContent !== undefined && base64Content !== undefined)
        return refused("Cannot set both textContent and base64Content.");
      if (parentId && !isFolderId(parentId)) return refused(`File not found: ${parentId}.`);
      const resolvedParent = normalizeParent(parentId);
      const made = (mimeType: string, more: Partial<StandInDriveFile>): StandInDriveFile => ({
        id: pregeneratedId ?? `1nEw${randomBytes(9).toString("base64url")}`,
        title,
        mimeType,
        owner: world.owner(),
        modifiedTime: new Date().toISOString(),
        etag: nextEtag(),
        ...(resolvedParent ? { parentId: resolvedParent } : {}),
        ...more,
      });
      let file: StandInDriveFile;
      if (textContent !== undefined) {
        if (!contentMimeType) return refused("contentMimeType is required with content.");
        if (disableConversionToGoogleType) {
          file = made(contentMimeType, {
            text: textContent,
            bytes: Buffer.from(textContent, "utf8"),
          });
        } else {
          file = made(DOCUMENT, { text: imported(textContent) });
        }
      } else if (base64Content !== undefined) {
        if (!contentMimeType) return refused("contentMimeType is required with content.");
        const bytes = Buffer.from(base64Content, "base64");
        file = made(contentMimeType, {
          bytes,
          ...(isTextMimeType(contentMimeType) ? { text: bytes.toString("utf8") } : {}),
        });
      } else if (contentMimeType === FOLDER) file = made(FOLDER, {});
      else if (contentMimeType === DOCUMENT) file = made(DOCUMENT, { text: "" });
      else if (contentMimeType === SPREADSHEET)
        file = made(SPREADSHEET, { tabs: [{ sheetId: 0, title: "Sheet1", rows: [] }] });
      else
        return refused(
          `Cannot create a file of type ${contentMimeType ?? "(none)"} without content.`,
        );
      world.files.set(file.id, file);
      world.took?.();
      return text(described(file, rootId));
    },
  );
  server.registerTool(
    "upload_file_revision",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({
        fileId: z.string(),
        base64Content: z.string().optional(),
        textContent: z.string().optional(),
        contentMimeType: z.string(),
        etag: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ fileId, base64Content, textContent, contentMimeType, etag }) => {
      const scope = scoped();
      if (scope) return scope;
      if ((textContent === undefined) === (base64Content === undefined))
        return refused("Either base64Content or textContent must be set, but not both.");
      const file = find(fileId);
      if (!file) return refused(`File not found: ${fileId}.`);
      if (file.mimeType.startsWith("application/vnd.google-apps."))
        return refused(`upload_file_revision only supports blob files, not ${file.mimeType}.`);
      if (etag !== undefined && file.etag !== undefined && file.etag !== etag)
        return refused(`FAILED_PRECONDITION: etag mismatch for file ${fileId}.`);
      const bytes =
        textContent !== undefined
          ? Buffer.from(textContent, "utf8")
          : Buffer.from(base64Content ?? "", "base64");
      const modifiedTime = new Date().toISOString();
      const fileEtag = nextEtag();
      file.mimeType = contentMimeType;
      file.bytes = bytes;
      file.text =
        textContent !== undefined
          ? textContent
          : isTextMimeType(contentMimeType)
            ? bytes.toString("utf8")
            : undefined;
      file.modifiedTime = modifiedTime;
      file.etag = fileEtag;
      world.took?.();
      return text({
        id: `rev-${randomBytes(6).toString("hex")}`,
        mimeType: contentMimeType,
        modifiedTime,
        lastModifyingUserName: world.owner(),
        pinned: false,
        canDownload: true,
        fileEtag,
      });
    },
  );
  server.registerTool(
    "copy_file",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({
        fileId: z.string(),
        title: z.string().optional(),
        parentId: z.string().optional(),
        pregeneratedId: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ fileId, title, parentId, pregeneratedId }) => {
      const scope = scoped();
      if (scope) return scope;
      const original = find(fileId);
      if (!original) return refused(`File not found: ${fileId}.`);
      if (parentId && !isFolderId(parentId)) return refused(`File not found: ${parentId}.`);
      const destParent = normalizeParent(parentId) ?? original.parentId;
      const copy: StandInDriveFile = {
        ...original,
        id: pregeneratedId ?? `1cPy${randomBytes(9).toString("base64url")}`,
        title: title && title.length > 0 ? title : `Copy of ${original.title}`,
        owner: world.owner(),
        modifiedTime: new Date().toISOString(),
        etag: nextEtag(),
        ...(destParent ? { parentId: destParent } : { parentId: undefined }),
        ...(original.bytes ? { bytes: Buffer.from(original.bytes) } : {}),
        ...(original.tabs ? { tabs: structuredClone(original.tabs) } : {}),
      };
      if (!destParent) delete copy.parentId;
      world.files.set(copy.id, copy);
      world.took?.();
      return text(described(copy, rootId));
    },
  );
  server.registerTool(
    "update_file",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({
        fileId: z.string(),
        title: z.string().optional(),
        parentId: z.string().optional(),
        description: z.string().optional(),
        starred: z.boolean().optional(),
        folderColorRgb: z.string().optional(),
        etag: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async ({ fileId, title, parentId, description, starred, etag }) => {
      const scope = scoped();
      if (scope) return scope;
      const file = find(fileId);
      if (!file) return refused(`File not found: ${fileId}.`);
      if (title !== undefined && title.length === 0) return refused("title must not be empty.");
      if (parentId !== undefined) {
        if (parentId.length === 0) return refused("parentId must not be empty.");
        if (!isFolderId(parentId)) return refused(`File not found: ${parentId}.`);
      }
      if (etag !== undefined && file.etag !== undefined && file.etag !== etag)
        return refused(`FAILED_PRECONDITION: etag mismatch for file ${fileId}.`);
      if (title !== undefined) file.title = title;
      if (parentId !== undefined) file.parentId = normalizeParent(parentId);
      if (description !== undefined) file.description = description;
      if (starred !== undefined) file.starred = starred;
      file.modifiedTime = new Date().toISOString();
      file.etag = nextEtag();
      world.took?.();
      return text(described(file, rootId));
    },
  );
  server.registerTool(
    "trash_file",
    {
      outputSchema: ANSWER,
      inputSchema: z.strictObject({
        fileId: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ fileId }) => {
      const scope = scoped();
      if (scope) return scope;
      const file = find(fileId);
      if (!file) return refused(`File not found: ${fileId}.`);
      file.trashed = true;
      file.modifiedTime = new Date().toISOString();
      file.etag = nextEtag();
      world.took?.();
      return text({});
    },
  );
  return server;
}

const FOLDER = "application/vnd.google-apps.folder";
const DOCUMENT = "application/vnd.google-apps.document";
const SPREADSHEET = "application/vnd.google-apps.spreadsheet";

/** A Markdown upload's text as the Doc it becomes reads: heading and bold marks become formatting. */
function imported(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => line.replace(/^#{1,6}\s+/, "").replaceAll("**", ""))
    .join("\n");
}
