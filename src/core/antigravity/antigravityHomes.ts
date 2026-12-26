import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chmod, lstat, mkdir, readdir, rename, rm } from "../plainFs";
import { sqliteThread } from "../storage/sqliteThread";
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

/**
 * Folds and truncates SQLite write-ahead logs `agy` left inside a program
 * folder (`antigravity-cli/*.db` and `antigravity-cli/conversations/*.db`)
 * once no `agy` process runs in that folder. Runs off the main thread on the
 * shared SQLite worker so idle `-wal` files do not linger on disk or churn
 * standby copies. Never follows symlinks (a symlinked `antigravity-cli`
 * points to an account's shared folder) and never throws.
 */
export async function checkpointAntigravityWals(
  crewHome: string,
  truncate: (path: string) => Promise<unknown> = (path) => sqliteThread().truncateLog(path),
): Promise<string[]> {
  const folder = join(crewHome, ANTIGRAVITY_APP_DATA_DIR_NAME);
  try {
    if (!(await realFolder(crewHome)) || !(await realFolder(folder))) return [];
  } catch (caught) {
    if (!isGone(caught)) console.warn(`[antigravity] could not read ${folder}:`, caught);
    return [];
  }
  const checkpointed: string[] = [];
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
        await truncate(dbPath);
        checkpointed.push(dbPath);
      } catch (caught) {
        if (!isGone(caught)) console.warn(`[antigravity] could not checkpoint ${dbPath}:`, caught);
      }
    }
  }
  return checkpointed;
}

/** Checkpoints any Antigravity WAL files under a task's session record folder (`antigravity/`). */
export function checkpointCrewWals(
  recordDir: string,
  truncate?: (path: string) => Promise<unknown>,
): Promise<string[]> {
  return checkpointAntigravityWals(join(recordDir, CREW_HOME_NAME), truncate);
}

/** A folder as it stands, never through a link: `lstat` reads a link as no folder. */
async function realFolder(path: string): Promise<boolean> {
  return (await lstat(path)).isDirectory();
}

function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
