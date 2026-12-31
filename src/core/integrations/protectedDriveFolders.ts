import * as m from "@shared/i18n/messages.generated";
import { z } from "zod";
import type { IntegrationRow as Row } from "./connectionNames";
import { IntegrationRefusal } from "./serviceTypes";
import type { IntegrationSettingsStore, SavedProtectedDriveFolders } from "./store";

/**
 * Settings-side storage gate for per-account protected Google Drive folders.
 * Kept separate from the Google provider's runtime ancestry guard
 * (`providers/google/protectedDriveGuard.ts`) so the generic integrations
 * layer never imports provider internals and `IntegrationSettingsStore` keeps
 * a single owner (`homeIntegrations.ts` / `IntegrationsService`).
 */

export const GOOGLE_DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export const googleDriveIdSchema = z.string().regex(GOOGLE_DRIVE_ID_PATTERN);

/** A Google connection's protected Drive folders list, or `"unread"` if the sidecar cannot be read. */
export type ProtectedDriveFoldersState = readonly string[] | "unread";

/** Single shared read rule for a Google connection's protected Drive folders. */
export function readProtectedDriveFoldersFor(
  store: Pick<IntegrationSettingsStore, "readProtectedDriveFolders">,
  connectionId: string,
): ProtectedDriveFoldersState {
  const all = store.readProtectedDriveFolders();
  if (all === undefined) return "unread";
  return all[connectionId] ?? [];
}

/** Validates, trims, and deduplicates protected Drive folder IDs while preserving order. */
export function normalizeProtectedDriveFolders(folders: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of folders) {
    const id = raw.trim();
    if (!GOOGLE_DRIVE_ID_PATTERN.test(id)) {
      throw new IntegrationRefusal(m.integrationsGoogleProtectedDriveFolderInvalid({ id: raw }));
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
        m.integrationsGoogleProtectedDriveFoldersGoogleOnly({ name: this.options.rowName(row) }),
      );
    }
    return readProtectedDriveFoldersFor(this.options.store, row.connection.id);
  }

  save(row: Row, folders: readonly string[]): readonly string[] {
    if (row.binding.kind !== "google") {
      throw new IntegrationRefusal(
        m.integrationsGoogleProtectedDriveFoldersGoogleOnly({ name: this.options.rowName(row) }),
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
