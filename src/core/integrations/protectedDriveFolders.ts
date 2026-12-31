import type { IntegrationAnswer } from "./binding";
import type { IntegrationRow as Row } from "./connectionNames";
import { GoogleAsksToConfirm, type GoogleTool } from "./providers/google/mcp";
import { IntegrationRefusal } from "./serviceTypes";
import type { IntegrationSettingsStore, SavedProtectedDriveFolders } from "./store";

/**
 * Per-account protected Google Drive folders guard (fail-closed):
 * a Google connection may list zero or more Drive folder IDs (or Shared Drive IDs)
 * in the `protected-drive-folders.json` sidecar (0600, never touching strict
 * `settings.json`). Before any Drive, Docs, or Sheets write, move, rename,
 * copy-destination, revision, or Trash action runs, this guard walks the target
 * ancestry via `get_file_metadata` (`excludeContentSnippets: true`) and refuses
 * fail-closed on a direct match, descendant match, Shared Drive match, parent
 * cycle, depth exceeding 64 levels, metadata lookup error, or an unreadable
 * (`unread`) sidecar file. Read actions are never blocked.
 */

export const PROTECTED_DRIVE_FOLDER_ID = /^[A-Za-z0-9_-]{1,256}$/;

/** Maximum ancestor hops walked before refusing fail-closed. */
export const ANCESTRY_STEPS_BOUND = 64;

/** All 12 Google Drive, Docs, and Sheets write actions guarded by protected Drive folders. */
export const PROTECTED_DRIVE_WRITE_ACTIONS = [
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

const PROTECTED_WRITE_SET = new Set<string>(PROTECTED_DRIVE_WRITE_ACTIONS);

/** A Google connection's protected Drive folders list, or `"unread"` if the sidecar cannot be read. */
export type ProtectedDriveFoldersState = readonly string[] | "unread";

/**
 * Returns the deduplicated Drive item/folder IDs whose ancestry must be verified
 * before executing `action` with validated `input`.
 *
 * - Creation actions (`create_folder`, `upload_file`, `create_document`, `create_spreadsheet`)
 *   write into `folder` when specified (or My Drive root when omitted).
 * - `copy_file` writes into `folder` when specified, or into the source `id`'s own parent
 *   when `folder` is omitted (so omitting `folder` checks `id`'s ancestry).
 * - `update_file` mutates `id` (rename, metadata, or move out) AND writes into `folder`
 *   when moving into a destination folder, so both are checked.
 * - All other write actions mutate `id`.
 */
export function protectedDriveFolderTargets(action: string, input: unknown): string[] {
  if (!PROTECTED_WRITE_SET.has(action) || !input || typeof input !== "object") return [];
  const data = input as { id?: unknown; folder?: unknown };
  const ids: string[] = [];
  const push = (value: unknown) => {
    if (typeof value === "string" && value.length > 0 && !ids.includes(value)) ids.push(value);
  };
  switch (action) {
    case "create_folder":
    case "upload_file":
    case "create_document":
    case "create_spreadsheet":
      push(data.folder);
      break;
    case "copy_file":
      if (typeof data.folder === "string" && data.folder.length > 0) push(data.folder);
      else push(data.id);
      break;
    case "update_file":
      push(data.id);
      push(data.folder);
      break;
    case "upload_file_revision":
    case "trash_file":
    case "append_to_document":
    case "replace_in_document":
    case "update_cells":
    case "append_rows":
      push(data.id);
      break;
    default:
      break;
  }
  return ids;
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
  if (!PROTECTED_WRITE_SET.has(action)) return undefined;
  if (protectedFolders === "unread") {
    return {
      // i18n-exempt: served to the crew, which stays English
      text: "Not run: the app could not read this Google account's protected Drive folders list, so Drive, Docs and Sheets write actions are refused until the list is saved again in Settings -> Integrations.",
      refused: "refused",
    };
  }
  if (protectedFolders.length === 0) return undefined;

  const targets = protectedDriveFolderTargets(action, input);
  if (targets.length === 0) return undefined;

  const protectedSet = new Set(protectedFolders);
  for (const targetId of targets) {
    let current: string | undefined = targetId;
    const visited = new Set<string>();
    let steps = 0;

    while (current !== undefined) {
      if (protectedSet.has(current)) {
        return {
          // i18n-exempt: served to the crew, which stays English
          text: `Not run: target ${targetId} is inside protected Drive folder ${current} configured in Settings -> Integrations, so ${action} did not run.`,
          refused: "refused",
        };
      }
      if (visited.has(current)) {
        return {
          // i18n-exempt: served to the crew, which stays English
          text: `Not run: could not verify Drive folder ancestry for ${targetId} because Drive reported a parent folder cycle at ${current}, so ${action} did not run.`,
          refused: "refused",
        };
      }
      if (steps >= ANCESTRY_STEPS_BOUND) {
        return {
          // i18n-exempt: served to the crew, which stays English
          text: `Not run: Drive folder ancestry for ${targetId} exceeded the ${ANCESTRY_STEPS_BOUND}-level verification bound, so ${action} did not run.`,
          refused: "refused",
        };
      }
      visited.add(current);
      steps += 1;

      let meta: Record<string, unknown>;
      try {
        meta = await drive("get_file_metadata", {
          fileId: current,
          excludeContentSnippets: true,
        });
      } catch (error) {
        if (error instanceof GoogleAsksToConfirm) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        return {
          // i18n-exempt: served to the crew, which stays English
          text: `Not run: could not verify Drive folder ancestry for ${targetId} (${detail}), so ${action} did not run.`,
          refused: "refused",
        };
      }

      if (typeof meta.sharedDriveId === "string" && protectedSet.has(meta.sharedDriveId)) {
        return {
          // i18n-exempt: served to the crew, which stays English
          text: `Not run: target ${targetId} is inside protected Drive folder ${meta.sharedDriveId} configured in Settings -> Integrations, so ${action} did not run.`,
          refused: "refused",
        };
      }
      current =
        typeof meta.parentId === "string" && meta.parentId.length > 0 ? meta.parentId : undefined;
    }
  }
  return undefined;
}

/** Validates, trims, and deduplicates protected Drive folder IDs while preserving order. */
export function normalizeProtectedDriveFolders(folders: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of folders) {
    const id = raw.trim();
    if (!PROTECTED_DRIVE_FOLDER_ID.test(id)) {
      // i18n-exempt: served to Settings / caller validation
      throw new IntegrationRefusal(
        `Invalid Google Drive folder id "${raw}": expected 1-256 letters, digits, hyphens, or underscores.`,
      );
    }
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/**
 * Per-account protected Drive folders storage gate owned by `IntegrationsService`.
 * Mirrors `ConnectionUseOnGate`: user-only Settings writes, fail-closed `unread`
 * recovery that keeps other Google connections refused until re-saved, and cleanup on remove.
 */
export class ProtectedDriveFoldersGate {
  constructor(
    private readonly options: {
      store: IntegrationSettingsStore;
      rowName: (row: Row) => string;
      rows: () => Row[];
    },
  ) {}

  of(row: Row): ProtectedDriveFoldersState {
    if (row.binding.kind !== "google") {
      throw new IntegrationRefusal(
        // i18n-exempt: served to Settings / caller validation
        `${this.options.rowName(row)} is not a Google connection and has no protected Drive folders.`,
      );
    }
    const all = this.options.store.readProtectedDriveFolders();
    if (all === undefined) return "unread";
    return all[row.connection.id] ?? [];
  }

  save(row: Row, folders: readonly string[]): readonly string[] {
    if (row.binding.kind !== "google") {
      throw new IntegrationRefusal(
        // i18n-exempt: served to Settings / caller validation
        `${this.options.rowName(row)} is not a Google connection and takes no protected Drive folders.`,
      );
    }
    const normalized = normalizeProtectedDriveFolders(folders);
    const all: Record<string, SavedProtectedDriveFolders> =
      this.options.store.readProtectedDriveFolders() ??
      Object.fromEntries(
        this.options
          .rows()
          .filter((other) => other.binding.kind === "google")
          .map((other) => [other.connection.id, "unread" as const]),
      );
    if (normalized.length > 0) all[row.connection.id] = normalized;
    else delete all[row.connection.id];
    this.options.store.writeProtectedDriveFolders(all);
    return normalized;
  }

  forget(row: Row): void {
    const all = this.options.store.readProtectedDriveFolders();
    if (!all?.[row.connection.id]) return;
    delete all[row.connection.id];
    this.options.store.writeProtectedDriveFolders(all);
  }
}
