# Protected Google Drive folders

Per-account protected Google Drive folders live in their own sidecar file,
`userData/integrations/protected-drive-folders.json` (0600),
keyed by Google connection id beside `settings.json` (`src/core/integrations/store.ts`,
`src/core/integrations/protectedDriveFolders.ts`).
Each entry holds either an array of validated Google Drive folder IDs parsed with `googleProtectedDriveFoldersSchema` (`GOOGLE_DRIVE_ID_PATTERN`,
up to `GOOGLE_PROTECTED_DRIVE_FOLDERS_MAX` of 256) or the sentinel `"unread"`.
`settings.json` keeps its strict schema untouched, so no database migration or `PERSISTED_FORMAT_REVISION` bump runs and older builds open the profile unchanged.
An older build ignores `protected-drive-folders.json` (and does not expose Drive write actions); a current build reads a missing sidecar as no protected folders.
When the sidecar is corrupt, exceeds 256 entries, or cannot be opened,
every Google connection reads as `"unread"` and fails closed on all twelve Drive,
Docs and Sheets write actions while keeping reads available (`docs/integrations.md`,
"Protected Drive folders").
Saves through `inf:integrations:protected-drive-folders` pass the saving window's prior `expected` state (`string[] | "unread"`) for optimistic concurrency so stale paired windows are refused with a refreshed view instead of silently dropping protections;
re-saving one Google account from `"unread"` through Settings writes that account's new list while marking any other connected Google accounts `"unread"` until the captain re-saves them too;
removing a Google connection removes its entry from the sidecar.
