import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { chmod, lstat, mkdir, readdir, rename, rm } from "../plainFs";
import { sqliteThread, type TruncatedLog } from "../storage/sqliteThread";
import { AGY_OWN_TOKEN_FILE_NAMES, ANTIGRAVITY_APP_DATA_DIR_NAME } from "./antigravityFolder";

/** The crewmate's own program folder, at the top of its record folder. */
export const CREW_HOME_NAME = "antigravity";

/**
 * A crewmate's own folder for the program (`--gemini-dir`), beside its
 * record and shared by the task's sessions, never the person's own
 * Antigravity folder: the program loads the rules, skills, hooks and MCP
 * servers it finds there, which nothing in `agy acp` turns off, and their
 * tools and skills share its 20,000-token budget with the app's own, so a
 * person's skills could make it cut one of the app's tools. For a folder
 * account, `antigravity-cli` stays a real directory inside this folder so
 * each task keeps its own `agy` conversations (`conversations/`, `brain/`),
 * and only `antigravity-cli/antigravity-oauth-token` links to the account's
 * token file (symlink on POSIX, hard link on Windows) without copying it.
 */
export async function antigravityCrewHome(recordDir: string): Promise<string> {
  const home = join(recordDir, CREW_HOME_NAME);
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  return home;
}

/** Where a crewmate's own program folder may hold the account's sign-in, by the path under its record folder. */
const CREW_SIGN_IN_NAMES = new Set(
  AGY_OWN_TOKEN_FILE_NAMES.map((name) =>
    [CREW_HOME_NAME, ANTIGRAVITY_APP_DATA_DIR_NAME, name].join("/").toLowerCase(),
  ),
);

/**
 * Whether a file of a record folder, by its `/`-separated path there, is the
 * sign-in `antigravityCrewHome`'s folder may hold: a link to the account's
 * token, or a token the program wrote there itself. Matched by name alone,
 * since a Windows hard link reads as an ordinary file, and without case,
 * since a Mac or Windows folder answers to any case.
 */
export function isCrewSignIn(recordName: string): boolean {
  return CREW_SIGN_IN_NAMES.has(recordName.toLowerCase());
}

/**
 * Where a crewmate's program keeps its own conversations, by its record
 * folder: the whole of its program folder. Its databases hold every word the
 * crewmate read, in a format Google does not publish, so words from outside
 * leave it only with the folder (docs/task-retention.md, "The Antigravity
 * program's own conversations").
 */
export function crewStore(recordDir: string): string {
  return join(recordDir, CREW_HOME_NAME);
}

/**
 * Whether a file or folder of a record folder, by its `/`-separated path
 * there, is of that store, without case as `isCrewSignIn` reads one.
 */
export function isCrewStore(recordName: string): boolean {
  return recordName.split("/", 1)[0]?.toLowerCase() === CREW_HOME_NAME;
}

/** Whether a program's own folder stands there; a link is none, since what it leads to is not the app's to remove. */
export async function standsStore(store: string): Promise<boolean> {
  try {
    return (await lstat(store)).isDirectory();
  } catch (caught) {
    if (isGone(caught)) return false;
    throw caught;
  }
}

/**
 * Removes a program's own folder that no program runs in now, and answers
 * whether one stood there. It goes whole, since the program lists a
 * conversation it cannot load when only some of its files are gone: with a
 * `trashDir` it moves there in one rename first, so a quit leaves it as it
 * was or gone, and the start's trash sweep finishes the delete. A link in it
 * goes as a link, so an account's sign-in or folder is never reached.
 */
export async function removeStore(store: string, trashDir?: string): Promise<boolean> {
  if (!(await standsStore(store))) return false;
  let at = store;
  if (trashDir !== undefined) {
    await mkdir(trashDir, { recursive: true });
    at = join(trashDir, `${CREW_HOME_NAME}-${randomUUID()}`);
    await rename(store, at);
  }
  await rm(at, { recursive: true, force: true, maxRetries: 3 });
  return true;
}

export type WalCheckpointResult = {
  checkpointed: string[];
  busy: string[];
};

export type WalCheckpointOptions = {
  /**
   * Trusted app-owned ancestor directory (such as `paths.crewmatesDir`): every
   * segment strictly below it up to `antigravity-cli` must be a real directory
   * (never a symbolic link) before any writable SQLite path is opened.
   */
  trustedRoot?: string;
  truncate?: (path: string) => Promise<TruncatedLog>;
};

/**
 * Derives the trusted ancestor directory for a task session record folder
 * (`<crewmatesDir>/<taskId>/sessions` -> `<crewmatesDir>`, otherwise `dirname(recordDir)`).
 */
export function crewRecordTrustedRoot(recordDir: string): string {
  const full = resolve(recordDir);
  return basename(full) === "sessions" ? dirname(dirname(full)) : dirname(full);
}

/**
 * Folds and truncates SQLite write-ahead logs `agy` left inside a program
 * folder (`antigravity-cli/*.db` and `antigravity-cli/conversations/*.db`)
 * once no `agy` process runs in that folder. Runs off the main thread on the
 * shared SQLite worker so idle `-wal` files do not linger on disk or churn
 * standby copies. Never follows symlinks across the validated ancestor chain
 * or leaf paths, keeps busy checkpoints distinct from successes, and never throws.
 */
export async function checkpointAntigravityWals(
  crewHome: string,
  options: WalCheckpointOptions = {},
): Promise<WalCheckpointResult> {
  const truncate = options.truncate ?? ((path: string) => sqliteThread().truncateLog(path));
  const folder = join(crewHome, ANTIGRAVITY_APP_DATA_DIR_NAME);
  try {
    const validAncestors = options.trustedRoot
      ? await realSubdir(options.trustedRoot, folder)
      : (await realFolder(crewHome)) && (await realFolder(folder));
    if (!validAncestors) return { checkpointed: [], busy: [] };
  } catch (caught) {
    if (!isGone(caught)) console.warn(`[antigravity] could not read ${folder}:`, caught);
    return { checkpointed: [], busy: [] };
  }
  const checkpointed: string[] = [];
  const busy: string[] = [];
  for (const dir of [folder, join(folder, "conversations")]) {
    let names: string[];
    try {
      if (!(await realFolder(dir))) continue;
      names = await readdir(dir);
    } catch (caught) {
      if (!isGone(caught)) console.warn(`[antigravity] could not read ${dir}:`, caught);
      continue;
    }
    const entries = new Set(names);
    for (const name of names) {
      if (!name.endsWith("-wal")) continue;
      const dbName = name.slice(0, -"-wal".length);
      if (!entries.has(dbName) || (!dbName.endsWith(".db") && !dbName.endsWith(".sqlite")))
        continue;
      const dbPath = join(dir, dbName);
      const walPath = join(dir, name);
      try {
        if (!(await lstat(dbPath)).isFile()) continue;
        const walStat = await lstat(walPath);
        if (!walStat.isFile() || walStat.size === 0) continue;
        const result = await truncate(dbPath);
        if (result.busy) busy.push(dbPath);
        else checkpointed.push(dbPath);
      } catch (caught) {
        if (isBusySqliteError(caught)) {
          busy.push(dbPath);
        } else if (!isGone(caught)) {
          console.warn(`[antigravity] could not checkpoint ${dbPath}:`, caught);
        }
      }
    }
  }
  return { checkpointed, busy };
}

/** Checkpoints any Antigravity WAL files under a task's session record folder (`antigravity/`). */
export function checkpointCrewWals(
  recordDir: string,
  options: WalCheckpointOptions = {},
): Promise<WalCheckpointResult> {
  return checkpointAntigravityWals(join(recordDir, CREW_HOME_NAME), {
    ...options,
    trustedRoot: options.trustedRoot ?? crewRecordTrustedRoot(recordDir),
  });
}

/** Maximum bounded retries when an idle `agy` home's WAL checkpoint meets a live reader (`busy`). */
export const WAL_CHECKPOINT_RETRY_MAX = 3;
const WAL_CHECKPOINT_RETRY_BASE_MS = 250;

/**
 * Shared idle-home gate for active `agy` processes and post-exit / kept-check
 * WAL checkpoints: renewal can overlap two processes in the same folder, so
 * checkpointing runs only when the active count reaches zero, and a new process
 * cancels any pending busy retry and waits for an in-flight checkpoint first.
 */
const programsInCrewHome = new Map<string, number>();
const checkpointsByHome = new Map<string, Promise<void>>();
const retryTimersByHome = new Map<string, ReturnType<typeof setTimeout>>();

function cancelCrewHomeCheckpointRetry(folder: string): void {
  const timer = retryTimersByHome.get(folder);
  if (!timer) return;
  clearTimeout(timer);
  retryTimersByHome.delete(folder);
}

/** Registers a live `agy` process in `folder` after draining any in-flight WAL checkpoint. */
export async function acquireCrewHome(folder: string): Promise<void> {
  cancelCrewHomeCheckpointRetry(folder);
  while (checkpointsByHome.has(folder)) await checkpointsByHome.get(folder);
  cancelCrewHomeCheckpointRetry(folder);
  programsInCrewHome.set(folder, (programsInCrewHome.get(folder) ?? 0) + 1);
}

/** Releases one `agy` process in `folder`, scheduling WAL checkpointing when the last exits. */
export function releaseCrewHome(folder: string, checkpoint: boolean, trustedRoot?: string): void {
  const left = (programsInCrewHome.get(folder) ?? 1) - 1;
  if (left > 0) {
    programsInCrewHome.set(folder, left);
    return;
  }
  programsInCrewHome.delete(folder);
  if (!checkpoint) return;
  void scheduleIdleCrewHomeCheckpoint(folder, { trustedRoot });
}

/** Resolves once any currently running WAL checkpoint pass in `folder` finishes. */
export async function waitForCrewHomeCheckpoint(folder: string): Promise<void> {
  await checkpointsByHome.get(folder);
}

/**
 * Runs one idle-home WAL checkpoint pass through the shared `programsInCrewHome`
 * / `checkpointsByHome` gate and schedules up to `WAL_CHECKPOINT_RETRY_MAX`
 * exponential-backoff retries when SQLite reports `busy` (a transient reader).
 */
export function scheduleIdleCrewHomeCheckpoint(
  folder: string,
  options: WalCheckpointOptions & { retryBaseMs?: number } = {},
  attempt = 0,
): Promise<void> {
  cancelCrewHomeCheckpointRetry(folder);
  const previous = checkpointsByHome.get(folder);
  const baseMs = options.retryBaseMs ?? WAL_CHECKPOINT_RETRY_BASE_MS;
  const run = (previous ?? Promise.resolve())
    .then(async () => {
      if ((programsInCrewHome.get(folder) ?? 0) > 0) return;
      const result = await checkpointAntigravityWals(folder, options).catch(() => ({
        checkpointed: [],
        busy: [],
      }));
      if (
        result.busy.length > 0 &&
        attempt < WAL_CHECKPOINT_RETRY_MAX &&
        (programsInCrewHome.get(folder) ?? 0) === 0
      ) {
        const delay = baseMs * 2 ** attempt;
        const timer = setTimeout(() => {
          if (retryTimersByHome.get(folder) === timer) retryTimersByHome.delete(folder);
          if ((programsInCrewHome.get(folder) ?? 0) > 0) return;
          void scheduleIdleCrewHomeCheckpoint(folder, options, attempt + 1);
        }, delay);
        timer.unref?.();
        retryTimersByHome.set(folder, timer);
      }
    })
    .finally(() => {
      if (checkpointsByHome.get(folder) === run) checkpointsByHome.delete(folder);
    });
  checkpointsByHome.set(folder, run);
  return run;
}

/**
 * True when `target` is strictly inside `trustedRoot` and every segment below
 * `trustedRoot` up to and including `target` is a real directory (`lstat`),
 * never a symbolic link.
 */
async function realSubdir(trustedRoot: string, target: string): Promise<boolean> {
  const base = resolve(trustedRoot);
  const full = resolve(target);
  const rel = relative(base, full);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  if (!(await stat(base)).isDirectory()) return false;
  let current = base;
  for (const part of rel.split(sep)) {
    if (!part || part === ".") continue;
    current = join(current, part);
    if (!(await realFolder(current))) return false;
  }
  return true;
}

/** A folder as it stands, never through a link: `lstat` reads a link as no folder. */
async function realFolder(path: string): Promise<boolean> {
  return (await lstat(path)).isDirectory();
}

function isBusySqliteError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (
    typeof code === "string" &&
    (code === "SQLITE_BUSY" || code.startsWith("SQLITE_BUSY_") || code === "SQLITE_LOCKED")
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /database (?:is|table is) locked/i.test(message);
}

function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
