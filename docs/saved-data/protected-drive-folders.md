# Protected Google Drive folders

Per-account protected Google Drive folders live in their own sidecar file,
`userData/integrations/protected-drive-folders.json` (0600),
keyed by Google connection id beside `settings.json` (`src/core/integrations/store.ts`,
`src/core/integrations/protectedDriveFolders.ts`).
Each entry holds either an array of validated Google Drive folder IDs (`GOOGLE_DRIVE_ID_PATTERN`, up to `GOOGLE_PROTECTED_DRIVE_FOLDERS_MAX`) or the sentinel `"unread"`.
`settings.json` keeps its strict schema untouched, so no database migration or `PERSISTED_FORMAT_REVISION` bump runs and older builds open the profile unchanged.
An older build ignores `protected-drive-folders.json` (and does not expose Drive write actions); a current build reads a missing sidecar as no protected folders.
When the sidecar is corrupt or cannot be opened,
every Google connection reads as `"unread"` and fails closed on all twelve Drive,
Docs and Sheets write actions while keeping reads available (`docs/integrations.md`,
"Protected Drive folders").
Re-saving one Google account through Settings writes that account's new list while marking any other connected Google accounts `"unread"` until the captain re-saves them too;
removing a Google connection removes its entry from the sidecar.
