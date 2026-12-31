import { formatNumber } from "@shared/i18n/format";
import * as m from "@shared/i18n/messages.generated";
import {
  GOOGLE_DRIVE_ID_PATTERN,
  GOOGLE_PROTECTED_DRIVE_FOLDERS_MAX,
  type GoogleProtectedDriveFoldersExpected,
  type IntegrationsView,
  type IntegrationView,
} from "@shared/integrations";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Button, Input } from "../design";
import { plusIcon } from "./ForgeSection";
import "../accounts/connectChips.css";
import "./forges.css";
import "./integrations.css";

/** Synthetic Drive folder ID placeholder (never a real account's folder). */
const FOLDER_ID_PLACEHOLDER = "1AbC2dEf3GhI4jKl";

/**
 * Whether this row comes from a home that supports per-account protected
 * Google Drive folders (`google-protected-drive-folders` contract change).
 * An older home sends neither field, so Settings omits the section.
 */
export function supportsProtectedDriveFolders(
  integration: Pick<
    IntegrationView,
    "kind" | "protectedDriveFolders" | "protectedDriveFoldersUnread"
  >,
): boolean {
  return (
    integration.kind === "google" &&
    (integration.protectedDriveFolders !== undefined ||
      integration.protectedDriveFoldersUnread === true)
  );
}

/**
 * Per-account protected Google Drive folders inside an open Google row
 * (docs/integrations.md, "Protected Drive folders"): lists configured folder
 * IDs in mono with keyboard-reachable Remove buttons, folds the add form under
 * a quiet "+ Folder ID" chip, and surfaces a fail-closed recovery warning and
 * one-press re-save path when the sidecar file could not be read.
 */
type PendingFocus =
  | { kind: "chip"; removed?: string; clearedUnread?: true }
  | { kind: "remove"; id: string; removed: string };

export function GoogleProtectedDriveFolders({
  integration,
  onSave,
}: {
  integration: IntegrationView;
  onSave: (
    folders: readonly string[],
    expected: GoogleProtectedDriveFoldersExpected,
  ) => Promise<IntegrationsView>;
}) {
  const ids = useId();
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const removeButtons = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocus = useRef<PendingFocus | null>(null);
  const wasAdding = useRef(adding);
  const unread = integration.protectedDriveFoldersUnread === true;
  const folders = integration.protectedDriveFolders ?? [];

  // Closing the add form, by Add, Cancel or Escape, puts focus back on the chip.
  useEffect(() => {
    if (wasAdding.current && !adding) chip.current?.focus();
    wasAdding.current = adding;
  }, [adding]);

  // Restore focus deterministically after Remove (next surviving row, previous row,
  // or + Folder ID chip when empty) and after unread recovery (+ Folder ID chip).
  useEffect(() => {
    const target = pendingFocus.current;
    if (!target || busy !== null || adding) return;
    if (target.removed && folders.includes(target.removed)) return;
    if (target.kind === "chip" && target.clearedUnread && unread) return;
    pendingFocus.current = null;
    if (target.kind === "chip") {
      chip.current?.focus();
    } else {
      (removeButtons.current.get(target.id) ?? chip.current)?.focus();
    }
  }, [folders, unread, adding, busy]);

  if (!supportsProtectedDriveFolders(integration)) return null;

  const typed = draft.trim();
  const expected: GoogleProtectedDriveFoldersExpected = unread ? "unread" : folders;

  const closeForm = () => {
    setAdding(false);
    setDraft("");
    setError(null);
  };

  const persist = async (
    next: readonly string[],
    expectedState: GoogleProtectedDriveFoldersExpected,
    key: string,
    focusOnSuccess?: PendingFocus,
  ): Promise<boolean> => {
    setBusy(key);
    setError(null);
    try {
      await onSave(next, expectedState);
      if (focusOnSuccess) pendingFocus.current = focusOnSuccess;
      return true;
    } catch (caught: unknown) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy !== null || typed === "") return;
    if (!GOOGLE_DRIVE_ID_PATTERN.test(typed)) {
      setError(m.integrationsGoogleProtectedDriveFolderInvalid({ id: typed }));
      return;
    }
    if (!unread && folders.includes(typed)) {
      setError(m.integrationsGoogleProtectedDriveDuplicate({ id: typed }));
      return;
    }
    const next = unread ? [typed] : [...folders, typed];
    if (next.length > GOOGLE_PROTECTED_DRIVE_FOLDERS_MAX) {
      setError(
        m.integrationsGoogleProtectedDriveLimit({
          max: formatNumber(GOOGLE_PROTECTED_DRIVE_FOLDERS_MAX),
        }),
      );
      return;
    }
    if (await persist(next, expected, `add:${typed}`)) {
      setAdding(false);
      setDraft("");
    }
  };

  const removeFolder = async (folderId: string) => {
    if (busy !== null) return;
    const index = folders.indexOf(folderId);
    const next = folders.filter((entry) => entry !== folderId);
    const nextFocus: PendingFocus =
      next.length === 0
        ? { kind: "chip", removed: folderId }
        : index >= 0 && index < next.length
          ? { kind: "remove", id: next[index] as string, removed: folderId }
          : { kind: "remove", id: next[next.length - 1] as string, removed: folderId };
    await persist(next, expected, `remove:${folderId}`, nextFocus);
  };

  const saveEmpty = async () => {
    if (busy !== null) return;
    await persist([], expected, "clear", { kind: "chip", clearedUnread: true });
  };

  return (
    <section
      aria-labelledby={`${ids}-title`}
      className="fm-integrations-protected-drive"
      data-integration-protected-drive={integration.id}
    >
      <div className="fm-integrations-protected-drive-head">
        <div id={`${ids}-title`} className="fm-integrations-protected-drive-title">
          {m.integrationsGoogleProtectedDriveTitle()}
        </div>
        <p className="fm-integrations-protected-drive-lead">
          {m.integrationsGoogleProtectedDriveLead()}
        </p>
      </div>

      {unread && (
        <p
          role="status"
          aria-live="polite"
          className="fm-integrations-protected-drive-error"
          data-integration-protected-drive-unread={integration.id}
        >
          {m.integrationsGoogleProtectedDriveUnread()}
        </p>
      )}

      {!unread && folders.length > 0 && (
        <ul
          className="fm-integrations-protected-drive-list"
          aria-label={m.integrationsGoogleProtectedDriveListLabel({ name: integration.name })}
        >
          {folders.map((folderId) => (
            <li
              key={folderId}
              className="fm-integrations-protected-drive-row"
              data-protected-drive-folder={folderId}
            >
              <code className="fm-integrations-protected-drive-id">{folderId}</code>
              <Button
                ref={(element: HTMLButtonElement | null) => {
                  if (element) removeButtons.current.set(folderId, element);
                  else removeButtons.current.delete(folderId);
                }}
                variant="secondary"
                size="sm"
                aria-label={m.integrationsGoogleProtectedDriveRemoveLabel({ id: folderId })}
                disabled={busy !== null && busy !== `remove:${folderId}`}
                pending={busy === `remove:${folderId}`}
                onClick={() => void removeFolder(folderId)}
              >
                {m.integrationsGoogleProtectedDriveRemove()}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <div className="fm-integrations-protected-drive-foot">
        {adding ? (
          <form
            className="fm-integrations-protected-drive-form"
            data-protected-drive-form={integration.id}
            aria-label={m.integrationsGoogleProtectedDriveOpenLabel()}
            onSubmit={(event) => void submit(event)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              event.stopPropagation();
              closeForm();
            }}
          >
            <div className="fm-forges-field">
              <label htmlFor={`${ids}-field`}>{m.integrationsGoogleProtectedDriveField()}</label>
              <Input
                mono
                id={`${ids}-field`}
                value={draft}
                placeholder={FOLDER_ID_PLACEHOLDER}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                autoFocus
                aria-describedby={`${ids}-hint`}
                aria-invalid={error ? true : undefined}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (error) setError(null);
                }}
              />
            </div>
            <p
              id={`${ids}-hint`}
              role="status"
              aria-live="polite"
              className={
                error
                  ? "fm-integrations-protected-drive-error"
                  : "fm-integrations-protected-drive-hint"
              }
              data-protected-drive-error={error ? "" : undefined}
            >
              {error ?? m.integrationsGoogleProtectedDriveHint()}
            </p>
            <div className="fm-forges-aside-actions">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={typed === "" || busy !== null}
                pending={busy !== null && busy.startsWith("add:")}
              >
                {m.integrationsGoogleProtectedDriveAdd()}
              </Button>
              <Button variant="ghost" size="sm" disabled={busy !== null} onClick={closeForm}>
                {m.integrationsGoogleProtectedDriveCancel()}
              </Button>
            </div>
          </form>
        ) : (
          <>
            {error && (
              <p
                role="status"
                aria-live="polite"
                className="fm-integrations-protected-drive-error"
                data-protected-drive-error=""
              >
                {error}
              </p>
            )}
            <div className="fm-integrations-protected-drive-controls">
              <button
                ref={chip}
                type="button"
                className="fm-connect-chip"
                aria-label={m.integrationsGoogleProtectedDriveOpenLabel()}
                aria-expanded={false}
                disabled={busy !== null}
                data-protected-drive-open={integration.id}
                onClick={() => {
                  setError(null);
                  setAdding(true);
                }}
              >
                {plusIcon}
                <span>{m.integrationsGoogleProtectedDriveOpen()}</span>
              </button>
              {unread && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy !== null && busy !== "clear"}
                  pending={busy === "clear"}
                  data-protected-drive-clear={integration.id}
                  onClick={() => void saveEmpty()}
                >
                  {m.integrationsGoogleProtectedDriveClearResume()}
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}
