import type { IntegrationAnswer } from "../../binding";
import {
  GOOGLE_DRIVE_ID_PATTERN,
  type ProtectedDriveFoldersState,
} from "../../protectedDriveFolders";
import { GoogleAsksToConfirm, type GoogleTool } from "./mcp";

/**
 * Runtime fail-closed Google Drive protected folders ancestry guard.
 * Enforced before every Drive, Docs, and Sheets write, move, rename,
 * copy-destination, revision, or Trash action (and before reading local
 * files for `upload_file` / `upload_file_revision`).
 */

/** Maximum ancestor hops walked before refusing fail-closed. */
export const PROTECTED_DRIVE_ANCESTRY_MAX = 64;

const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
const MY_DRIVE_ROOT_ALIAS = "root";

/**
 * Strict RFC 9110/6838 `type/subtype` media-type validator allowing optional
 * `; param=value` parameters only after a valid `type/subtype` and rejecting
 * whitespace-only, malformed, or control-character strings. Returns the
 * lowercased base `type/subtype`, or `undefined` when invalid.
 */
const MIME_TOKEN = "[A-Za-z0-9!#$&^_.+-]+";
const MIME_BASE_PATTERN = new RegExp(`^(${MIME_TOKEN}\\/${MIME_TOKEN})(?:\\s*;(.*))?$`);
const MIME_PARAM_PATTERN = new RegExp(
  `^\\s*${MIME_TOKEN}\\s*=\\s*(?:${MIME_TOKEN}|"(?:[^"\\\\]|\\\\.)*")\\s*$`,
);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseMimeTypeBase(value: string): string | undefined {
  if (hasControlChar(value)) return undefined;
  const match = MIME_BASE_PATTERN.exec(value);
  if (!match) return undefined;
  const base = match[1];
  const params = match[2];
  if (!base) return undefined;
  if (params !== undefined) {
    for (const part of params.split(";")) {
      if (!MIME_PARAM_PATTERN.test(part)) return undefined;
    }
  }
  return base.toLowerCase();
}

type TargetInput = { id?: unknown; folder?: unknown };

const nonEmptyId = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const uniqueIds = (...values: unknown[]): string[] => {
  const out: string[] = [];
  for (const value of values) {
    const id = nonEmptyId(value);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
};

/**
 * Creation actions that write into My Drive root when `folder` is omitted.
 */
const DEFAULT_ROOT_CREATION_ACTIONS = new Set([
  "create_folder",
  "upload_file",
  "create_document",
  "create_spreadsheet",
]);

/**
 * Single typed dispatch table mapping every Drive, Docs, and Sheets write action
 * to the Drive item/folder IDs whose ancestry must be verified before execution.
 *
 * - Creation actions write into `folder` when given (or My Drive root when omitted,
 *   verified against resolved root id and `"root"`).
 * - `copy_file` writes into `folder` when given, or into the source `id`'s own parent
 *   when `folder` is omitted (so omitting `folder` checks `id`'s ancestry).
 * - `update_file` mutates `id` AND writes into `folder` when moving, so both are checked.
 * - All other write actions mutate `id`.
 */
const PROTECTED_WRITE_TARGETS: Record<string, (input: TargetInput) => string[]> = {
  create_folder: (v) => uniqueIds(v.folder),
  upload_file: (v) => uniqueIds(v.folder),
  upload_file_revision: (v) => uniqueIds(v.id),
  copy_file: (v) => (nonEmptyId(v.folder) ? uniqueIds(v.folder) : uniqueIds(v.id)),
  update_file: (v) => uniqueIds(v.id, v.folder),
  trash_file: (v) => uniqueIds(v.id),
  create_document: (v) => uniqueIds(v.folder),
  append_to_document: (v) => uniqueIds(v.id),
  replace_in_document: (v) => uniqueIds(v.id),
  create_spreadsheet: (v) => uniqueIds(v.folder),
  update_cells: (v) => uniqueIds(v.id),
  append_rows: (v) => uniqueIds(v.id),
};

/** All 12 Google Drive, Docs, and Sheets write actions guarded by protected Drive folders. */
export const PROTECTED_DRIVE_WRITE_ACTIONS = Object.keys(PROTECTED_WRITE_TARGETS);

type MetadataFailureReason =
  | "provider-error"
  | "unexpected-response"
  | "invalid-parent"
  | "invalid-shared-drive"
  | "invalid-mime-type"
  | "missing-root"
  | "root-lookup-failed";

/**
 * Closed app-owned diagnostic categories so raw provider-origin error text
 * never leaks unfenced into model context on guard refusal.
 */
// i18n-exempt: served to the crew, which stays English
const METADATA_FAILURE_TEXT: Record<MetadataFailureReason, string> = {
  "provider-error": "Drive metadata lookup failed",
  "unexpected-response": "unexpected Drive metadata response",
  "invalid-parent": "invalid parentId in Drive metadata",
  "invalid-shared-drive": "invalid sharedDriveId in Drive metadata",
  "invalid-mime-type": "invalid mimeType in Drive metadata",
  "missing-root": "Drive metadata omitted parent outside an established Drive root",
  "root-lookup-failed": "Drive root folder lookup failed",
};

function refused(text: string): IntegrationAnswer {
  return { text, refused: "refused" };
}

function insideProtectedRefusal(
  targetId: string,
  folderId: string,
  action: string,
): IntegrationAnswer {
  // i18n-exempt: served to the crew, which stays English
  return refused(
    `Not run: target ${targetId} is inside protected Drive folder ${folderId} configured in Settings -> Integrations, so ${action} did not run. Choose an unprotected folder, or ask to update protected Drive folders in Settings -> Integrations.`,
  );
}

type VerifiedMeta = {
  id: string;
  mimeType?: string;
  parentId?: string;
  sharedDriveId?: string;
};

const isMyDriveRoot = (id: string, myDriveRootId: string): boolean =>
  id === MY_DRIVE_ROOT_ALIAS || id === myDriveRootId;

const sameDriveId = (a: string, b: string, myDriveRootId: string): boolean =>
  a === b || (isMyDriveRoot(a, myDriveRootId) && isMyDriveRoot(b, myDriveRootId));

const isEstablishedRoot = (current: string, meta: VerifiedMeta, myDriveRootId: string): boolean =>
  isMyDriveRoot(current, myDriveRootId) ||
  (meta.sharedDriveId !== undefined && current === meta.sharedDriveId);

/**
 * Resolves the signed-in account's My Drive root folder ID once per guard run.
 * Always propagates `GoogleAsksToConfirm`; any other error or malformed response
 * fails closed with an app-owned diagnostic code (never raw provider text).
 */
async function resolveMyDriveRoot(
  drive: GoogleTool,
): Promise<{ ok: true; rootId: string } | { ok: false; reason: MetadataFailureReason }> {
  let raw: Record<string, unknown>;
  try {
    raw = await drive("get_file_metadata", {
      fileId: MY_DRIVE_ROOT_ALIAS,
      excludeContentSnippets: true,
    });
  } catch (error) {
    if (error instanceof GoogleAsksToConfirm) throw error;
    return { ok: false, reason: "root-lookup-failed" };
  }
  if (
    !raw ||
    typeof raw !== "object" ||
    typeof raw.id !== "string" ||
    !GOOGLE_DRIVE_ID_PATTERN.test(raw.id)
  ) {
    return { ok: false, reason: "root-lookup-failed" };
  }
  if (
    raw.mimeType !== undefined &&
    (typeof raw.mimeType !== "string" || parseMimeTypeBase(raw.mimeType) !== FOLDER_MIME_TYPE)
  ) {
    return { ok: false, reason: "root-lookup-failed" };
  }
  if (raw.parentId !== undefined) {
    return { ok: false, reason: "root-lookup-failed" };
  }
  return { ok: true, rootId: raw.id };
}

/**
 * Fetches `get_file_metadata` and validates the response shape strictly so empty
 * `{}`, empty-string `parentId`/`sharedDriveId`, or malformed metadata fails closed
 * instead of terminating the walk as root. Always propagates `GoogleAsksToConfirm`
 * and never interpolates raw provider error text into refusals.
 */
async function readVerifiedMetadata(
  drive: GoogleTool,
  fileId: string,
): Promise<{ ok: true; meta: VerifiedMeta } | { ok: false; reason: MetadataFailureReason }> {
  let raw: Record<string, unknown>;
  try {
    raw = await drive("get_file_metadata", {
      fileId,
      excludeContentSnippets: true,
    });
  } catch (error) {
    if (error instanceof GoogleAsksToConfirm) throw error;
    return { ok: false, reason: "provider-error" };
  }
  if (!raw || typeof raw !== "object" || raw.id !== fileId) {
    return { ok: false, reason: "unexpected-response" };
  }
  let normalizedMimeType: string | undefined;
  if (raw.mimeType !== undefined) {
    if (typeof raw.mimeType !== "string") {
      return { ok: false, reason: "invalid-mime-type" };
    }
    normalizedMimeType = parseMimeTypeBase(raw.mimeType);
    if (normalizedMimeType === undefined) {
      return { ok: false, reason: "invalid-mime-type" };
    }
  }
  if (
    raw.parentId !== undefined &&
    (typeof raw.parentId !== "string" || !GOOGLE_DRIVE_ID_PATTERN.test(raw.parentId))
  ) {
    return { ok: false, reason: "invalid-parent" };
  }
  if (
    raw.sharedDriveId !== undefined &&
    (typeof raw.sharedDriveId !== "string" || !GOOGLE_DRIVE_ID_PATTERN.test(raw.sharedDriveId))
  ) {
    return { ok: false, reason: "invalid-shared-drive" };
  }
  return {
    ok: true,
    meta: {
      id: fileId,
      ...(normalizedMimeType !== undefined ? { mimeType: normalizedMimeType } : {}),
      ...(typeof raw.parentId === "string" ? { parentId: raw.parentId } : {}),
      ...(typeof raw.sharedDriveId === "string" ? { sharedDriveId: raw.sharedDriveId } : {}),
    },
  };
}

/** Returns the deduplicated Drive item/folder IDs whose ancestry must be verified for `action`. */
export function protectedDriveFolderTargets(action: string, input: unknown): string[] {
  const extract = PROTECTED_WRITE_TARGETS[action];
  if (!extract || !input || typeof input !== "object") return [];
  return extract(input as TargetInput);
}

/**
 * Checks whether trashing or moving folder `folderId` would recursively trash or relocate
 * any protected Drive folder by walking upward from each protected ID. Fails closed on
 * cycles, depth overflow, missing-parent non-root metadata, or unverified metadata.
 */
async function checkFolderContainsProtected(
  drive: GoogleTool,
  protectedFolders: readonly string[],
  folderId: string,
  myDriveRootId: string,
  action: string,
): Promise<IntegrationAnswer | undefined> {
  for (const protectedId of protectedFolders) {
    let current: string | undefined = protectedId;
    const visited = new Set<string>();
    let steps = 0;

    while (current !== undefined) {
      if (sameDriveId(current, folderId, myDriveRootId)) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: folder ${folderId} contains protected Drive folder ${protectedId} configured in Settings -> Integrations, so ${action} did not run. Choose an unprotected folder that does not contain a protected folder, or ask to update protected Drive folders in Settings -> Integrations.`,
        );
      }
      if (visited.has(current)) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: could not verify whether folder ${folderId} contains protected Drive folder ${protectedId} because Drive reported a parent folder cycle at ${current}, so ${action} did not run. Update protected Drive folders in Settings -> Integrations or target another item.`,
        );
      }
      if (steps >= PROTECTED_DRIVE_ANCESTRY_MAX) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: Drive folder ancestry for protected folder ${protectedId} exceeded the ${PROTECTED_DRIVE_ANCESTRY_MAX}-level verification bound, so ${action} did not run. Move or trash a narrower unprotected item instead.`,
        );
      }
      visited.add(current);
      steps += 1;

      if (isMyDriveRoot(current, myDriveRootId)) break;

      const looked = await readVerifiedMetadata(drive, current);
      if (!looked.ok) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: could not verify whether folder ${folderId} contains protected Drive folder ${protectedId} (${METADATA_FAILURE_TEXT[looked.reason]}), so ${action} did not run. Retry once Drive responds or target a non-folder item.`,
        );
      }
      if (
        looked.meta.sharedDriveId !== undefined &&
        sameDriveId(looked.meta.sharedDriveId, folderId, myDriveRootId)
      ) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: folder ${folderId} contains protected Drive folder ${protectedId} configured in Settings -> Integrations, so ${action} did not run. Choose an unprotected folder that does not contain a protected folder, or ask to update protected Drive folders in Settings -> Integrations.`,
        );
      }
      if (looked.meta.parentId === undefined) {
        if (isEstablishedRoot(current, looked.meta, myDriveRootId)) break;
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: could not verify whether folder ${folderId} contains protected Drive folder ${protectedId} (${METADATA_FAILURE_TEXT["missing-root"]}), so ${action} did not run. Retry once Drive responds or target a non-folder item.`,
        );
      }
      current = looked.meta.parentId;
    }
  }
  return undefined;
}

/**
 * Re-verifies a specific existing Drive item ID's current ancestry fail-closed
 * before continuing a multi-step write (such as `create_spreadsheet` applying
 * follow-up Sheets mutations after `create_file` completed on an earlier turn).
 */
export async function checkProtectedDriveTarget(
  drive: GoogleTool,
  protectedFolders: ProtectedDriveFoldersState,
  action: string,
  targetId: string,
): Promise<IntegrationAnswer | undefined> {
  return verifyProtectedDriveTargets(drive, protectedFolders, action, [targetId], {
    primaryId: targetId,
    checksFolderAncestor: false,
    defaultRootCreation: false,
  });
}

/**
 * Enforces the per-account protected Drive folders guard before running `action`.
 * Returns `undefined` when the action may proceed, or a fail-closed refusal answer.
 * Propagates `GoogleAsksToConfirm` so user confirmation prompts still relay unaltered.
 */
export async function checkProtectedDriveFolders(
  drive: GoogleTool,
  protectedFolders: ProtectedDriveFoldersState,
  action: string,
  input: unknown,
): Promise<IntegrationAnswer | undefined> {
  if (!Object.hasOwn(PROTECTED_WRITE_TARGETS, action)) return undefined;
  const targets = protectedDriveFolderTargets(action, input);
  const data = (input && typeof input === "object" ? input : {}) as TargetInput;
  const primaryId = nonEmptyId(data.id);
  const checksFolderAncestor =
    action === "trash_file" || (action === "update_file" && nonEmptyId(data.folder) !== undefined);
  return verifyProtectedDriveTargets(drive, protectedFolders, action, targets, {
    primaryId,
    checksFolderAncestor,
    defaultRootCreation: DEFAULT_ROOT_CREATION_ACTIONS.has(action),
  });
}

async function verifyProtectedDriveTargets(
  drive: GoogleTool,
  protectedFolders: ProtectedDriveFoldersState,
  action: string,
  targets: readonly string[],
  options: {
    primaryId: string | undefined;
    checksFolderAncestor: boolean;
    defaultRootCreation: boolean;
  },
): Promise<IntegrationAnswer | undefined> {
  if (protectedFolders === "unread") {
    // i18n-exempt: served to the crew, which stays English
    return refused(
      "Not run: the app could not read this Google account's protected Drive folders list, so Drive, Docs and Sheets write actions are refused until the list is saved again in Settings -> Integrations. Read actions remain available.",
    );
  }
  if (protectedFolders.length === 0) return undefined;

  const root = await resolveMyDriveRoot(drive);
  if (!root.ok) {
    // i18n-exempt: served to the crew, which stays English
    return refused(
      `Not run: could not verify My Drive root before ${action} (${METADATA_FAILURE_TEXT[root.reason]}), so ${action} did not run. Retry once Drive responds.`,
    );
  }
  const myDriveRootId = root.rootId;
  const protectedSet = new Set(protectedFolders);
  const protectedMatch = (id: string): string | undefined => {
    if (protectedSet.has(id)) return id;
    if (id === MY_DRIVE_ROOT_ALIAS && protectedSet.has(myDriveRootId)) return myDriveRootId;
    if (id === myDriveRootId && protectedSet.has(MY_DRIVE_ROOT_ALIAS)) return MY_DRIVE_ROOT_ALIAS;
    return undefined;
  };

  if (targets.length === 0) {
    if (options.defaultRootCreation) {
      const matched = protectedMatch(MY_DRIVE_ROOT_ALIAS) ?? protectedMatch(myDriveRootId);
      if (matched) return insideProtectedRefusal(myDriveRootId, matched, action);
      return undefined;
    }
    return undefined;
  }

  const { primaryId, checksFolderAncestor } = options;
  let primaryMayBeFolder = false;

  for (const targetId of targets) {
    let current: string | undefined = targetId;
    const visited = new Set<string>();
    let steps = 0;

    while (current !== undefined) {
      const matched = protectedMatch(current);
      if (matched) return insideProtectedRefusal(targetId, matched, action);
      if (visited.has(current)) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: could not verify Drive folder ancestry for ${targetId} because Drive reported a parent folder cycle at ${current}, so ${action} did not run. Choose another folder outside the cycle.`,
        );
      }
      if (steps >= PROTECTED_DRIVE_ANCESTRY_MAX) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: Drive folder ancestry for ${targetId} exceeded the ${PROTECTED_DRIVE_ANCESTRY_MAX}-level verification bound, so ${action} did not run. Target a shallower unprotected folder instead.`,
        );
      }
      visited.add(current);
      steps += 1;

      if (isMyDriveRoot(current, myDriveRootId)) {
        if (current === primaryId) primaryMayBeFolder = true;
        break;
      }

      const looked = await readVerifiedMetadata(drive, current);
      if (!looked.ok) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: could not verify Drive folder ancestry for ${targetId} (${METADATA_FAILURE_TEXT[looked.reason]}), so ${action} did not run. Verify the item ID and retry once Drive responds.`,
        );
      }
      if (
        current === primaryId &&
        (looked.meta.mimeType === FOLDER_MIME_TYPE || looked.meta.mimeType === undefined)
      ) {
        primaryMayBeFolder = true;
      }
      if (looked.meta.sharedDriveId !== undefined) {
        const sdMatch = protectedMatch(looked.meta.sharedDriveId);
        if (sdMatch) return insideProtectedRefusal(targetId, sdMatch, action);
      }
      if (looked.meta.parentId === undefined) {
        if (isEstablishedRoot(current, looked.meta, myDriveRootId)) break;
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: could not verify Drive folder ancestry for ${targetId} (${METADATA_FAILURE_TEXT["missing-root"]}), so ${action} did not run. Verify the item ID and retry once Drive responds.`,
        );
      }
      current = looked.meta.parentId;
    }
  }

  // Trashing or moving a folder (or an item whose mimeType Drive omitted) that sits ABOVE
  // a protected folder recursively trashes or relocates that protected folder; walk upward
  // from protected folders to refuse fail-closed.
  if (checksFolderAncestor && primaryId && primaryMayBeFolder) {
    return checkFolderContainsProtected(drive, protectedFolders, primaryId, myDriveRootId, action);
  }
  return undefined;
}
