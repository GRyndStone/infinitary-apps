# Bounded local file reads for Drive uploads

`FileRouter.readBoundedFile` (`src/core/files/fileRouter.ts`) reads a single bounded local file (`<computer>:<path>`) on the home computer or an in-reach paired work computer for Google Drive's `upload_file` and `upload_file_revision` actions (`docs/integrations.md`,
"Google").
It resolves the target computer and path through the same `FileReach` guard used by `infinitary-files-axi`,
checks size and type before staging or transferring bytes,
and refuses empty (0-byte) files,
directories,
symlinks to protected places,
and files larger than `DRIVE_UPLOAD_BYTES` (5 MB) with the measured byte count and alternative upload guidance.
Files on a paired work computer are set aside via `inf:files:snapshot`,
fetched in chunks via `inf:files:read`,
verified against SHA-256,
and released via `inf:files:release` in `finally` without leaving a copy in any task hand-over folder.
`FileReach` blocks Infinitary's own app and work data folders,
`~/.pi`,
system keychains (`~/Library/Keychains`,
`~/.local/share/keyrings`),
and `.credentials.json` files (plus Desktop,
Documents,
Library and `~/.ssh` when another macOS user accesses the home computer);
same-user access to other local folders such as `~/.ssh` and `~/.gnupg` relies on operating system file permissions rather than `FileReach` alone.
