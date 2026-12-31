import type { IntegrationAnswer } from "../../binding";
import type { ProtectedDriveFoldersState } from "../../protectedDriveFolders";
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
 * Single typed dispatch table mapping every Drive, Docs, and Sheets write action
 * to the Drive item/folder IDs whose ancestry must be verified before execution.
 *
 * - Creation actions write into `folder` when given (or My Drive root when omitted).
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

/**
 * Fetches `get_file_metadata` and validates the response shape strictly so empty
 * `{}` or malformed metadata fails closed instead of terminating the walk as root.
 * Always propagates `GoogleAsksToConfirm`.
 */
async function readVerifiedMetadata(
  drive: GoogleTool,
  fileId: string,
): Promise<{ ok: true; meta: VerifiedMeta } | { ok: false; detail: string }> {
  let raw: Record<string, unknown>;
  try {
    raw = await drive("get_file_metadata", {
      fileId,
      excludeContentSnippets: true,
    });
  } catch (error) {
    if (error instanceof GoogleAsksToConfirm) throw error;
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  if (!raw || typeof raw !== "object" || raw.id !== fileId) {
    // i18n-exempt: served to the crew, which stays English
    return { ok: false, detail: `unexpected metadata response for ${fileId}` };
  }
  if (raw.parentId !== undefined && typeof raw.parentId !== "string") {
    // i18n-exempt: served to the crew, which stays English
    return { ok: false, detail: `invalid parentId in metadata for ${fileId}` };
  }
  if (raw.sharedDriveId !== undefined && typeof raw.sharedDriveId !== "string") {
    // i18n-exempt: served to the crew, which stays English
    return { ok: false, detail: `invalid sharedDriveId in metadata for ${fileId}` };
  }
  return {
    ok: true,
    meta: {
      id: fileId,
      ...(typeof raw.mimeType === "string" ? { mimeType: raw.mimeType } : {}),
      ...(typeof raw.parentId === "string" && raw.parentId.length > 0
        ? { parentId: raw.parentId }
        : {}),
      ...(typeof raw.sharedDriveId === "string" && raw.sharedDriveId.length > 0
        ? { sharedDriveId: raw.sharedDriveId }
        : {}),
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
 * cycles, depth overflow, or unverified metadata.
 */
async function checkFolderContainsProtected(
  drive: GoogleTool,
  protectedFolders: readonly string[],
  folderId: string,
  action: string,
): Promise<IntegrationAnswer | undefined> {
  for (const protectedId of protectedFolders) {
    let current: string | undefined = protectedId;
    const visited = new Set<string>();
    let steps = 0;

    while (current !== undefined) {
      if (current === folderId) {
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

      const looked = await readVerifiedMetadata(drive, current);
      if (!looked.ok) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: could not verify whether folder ${folderId} contains protected Drive folder ${protectedId} (${looked.detail}), so ${action} did not run. Retry once Drive responds or target a non-folder item.`,
        );
      }
      current = looked.meta.parentId;
    }
  }
  return undefined;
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
  if (protectedFolders === "unread") {
    // i18n-exempt: served to the crew, which stays English
    return refused(
      "Not run: the app could not read this Google account's protected Drive folders list, so Drive, Docs and Sheets write actions are refused until the list is saved again in Settings -> Integrations. Read actions remain available.",
    );
  }
  if (protectedFolders.length === 0) return undefined;

  const targets = protectedDriveFolderTargets(action, input);
  if (targets.length === 0) return undefined;

  const protectedSet = new Set(protectedFolders);
  const data = (input && typeof input === "object" ? input : {}) as TargetInput;
  const primaryId = nonEmptyId(data.id);
  const checksFolderAncestor =
    action === "trash_file" || (action === "update_file" && nonEmptyId(data.folder) !== undefined);
  let primaryIsFolder = false;

  for (const targetId of targets) {
    let current: string | undefined = targetId;
    const visited = new Set<string>();
    let steps = 0;

    while (current !== undefined) {
      if (protectedSet.has(current)) return insideProtectedRefusal(targetId, current, action);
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

      const looked = await readVerifiedMetadata(drive, current);
      if (!looked.ok) {
        // i18n-exempt: served to the crew, which stays English
        return refused(
          `Not run: could not verify Drive folder ancestry for ${targetId} (${looked.detail}), so ${action} did not run. Verify the item ID and retry once Drive responds.`,
        );
      }
      if (current === primaryId && looked.meta.mimeType === FOLDER_MIME_TYPE) {
        primaryIsFolder = true;
      }
      if (looked.meta.sharedDriveId && protectedSet.has(looked.meta.sharedDriveId)) {
        return insideProtectedRefusal(targetId, looked.meta.sharedDriveId, action);
      }
      current = looked.meta.parentId;
    }
  }

  // Trashing or moving a folder that sits ABOVE a protected folder recursively trashes or
  // relocates that protected folder; walk upward from protected folders to refuse fail-closed.
  if (checksFolderAncestor && primaryId && primaryIsFolder) {
    return checkFolderContainsProtected(drive, protectedFolders, primaryId, action);
  }
  return undefined;
}
