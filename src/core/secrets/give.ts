import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SECRET_USE_CARD, type SecretConsumer } from "@shared/secrets";
import type { KeyHandOver } from "../integrations/keyHandOver";
import type { ForgetHiddenExpected, HiddenSecretIdentity } from "../integrations/secrets";
import { secretAllowsWhere } from "./approvalCard";
import type { AppServicesHost, HiddenEntryInput } from "./appServices";
import {
  type BrokerInput,
  type GiveFacts,
  NothingChanged,
  type PreparedBroker,
  type SecretBroker,
} from "./brokers";
import { SECRET_GIVE_COMMAND_WORDS as WORDS } from "./commandWords";
import { canonical, sha256 } from "./custody";
import {
  type KeyPlaceNamed,
  KeyPlaces,
  type KeyPlaceTarget,
  placeStands,
  validKeyPlaceNamed,
} from "./keyPlaces";
import type { SecretsAvailability } from "./protected";
import { giveIntent, intentGive, type UseRequesters } from "./requesters";
import { type EndedUseReceipt, mayHoldKey, type UseReceipt } from "./requests";
import type { CopySyncResult } from "./secretGiveCopies";
import type { SecretSource, VaultEntry } from "./vault";

/**
 * Handing a kept secret to a connection (docs/secrets.md, "Handing a kept
 * secret to a connection"): an agent names a kept secret and where it goes, a
 * connection's program and the variable it reads or a key field
 * (`KeyPlace`), and never a value. Infinitary raises its own card, and one
 * Allow copies the secret into a hidden entry of that place's own.
 */
export type SecretGiveRequest = {
  /** The asker's own id: asking again with it answers how the first ask stands. */
  id: string;
  reason: string;
  /** The kept secret's reference. */
  secret: string;
  to: ProgramNamed | KeyPlaceNamed;
};

/** A program connection's variable; `runs`, the program and its arguments, adds the connection with the same press. */
type ProgramNamed = { connection: string; variable: string; runs?: string };

export type SecretGiveRefusal =
  | "secret"
  | "connection"
  | "not-a-program"
  | "variable"
  | "policy"
  | "name"
  | "runs"
  | "place"
  | "never"
  | "id"
  | "cannot-confirm"
  | "not-offered"
  | "unavailable";

/** How a give ended: what its asker hears once, by name and never a value. */
export type SecretGiveEnded = {
  give: string;
  state: "given" | "not-given" | "failed" | "changed" | "withdrawn" | "unknown";
  /** The secret's reference, and the connection and variable it was for; absent when a restart ended it. */
  secret?: string;
  /** The place's id, for a give to a key field: `connection` and `variable` are then its name and the field's. */
  place?: string;
  connection?: string;
  variable?: string;
};

export type SecretGiveStatus = { give: string; state: "waiting" } | SecretGiveEnded;

export type SecretGiveAnswer =
  | SecretGiveStatus
  | { give: string; state: "unavailable"; refused: SecretGiveRefusal; help: string };

/** What a give reaches of the connections. */
export type GiveConnections = Pick<
  KeyHandOver,
  "target" | "stands" | "give" | "holding" | "restart"
>;

/** The give verbs of a task's command (`SecretsCommand`). */
export type SecretGiveCommand = {
  give: (input: SecretGiveRequest) => Promise<SecretGiveAnswer>;
  giveStatus: (id: string) => SecretGiveStatus | undefined | Promise<SecretGiveStatus | undefined>;
  /** Withdraws a waiting give; false when none waits by that id. */
  cancelGive: (id: string) => Promise<boolean>;
};

const BROKER = "secret-give";
/** The one credential a key field's give opens, as its facts name it. */
const KEY = "key";
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validSecretGive(input: SecretGiveRequest): boolean {
  if (!input || typeof input !== "object") return false;
  const { id, reason, secret, to } = input;
  if (!only(input, ["id", "reason", "secret", "to"])) return false;
  if (typeof id !== "string" || !REFERENCE.test(id)) return false;
  if (typeof reason !== "string" || !reason.trim()) return false;
  if (typeof secret !== "string" || !REFERENCE.test(secret)) return false;
  if (!to || typeof to !== "object") return false;
  if ("place" in to) return validKeyPlaceNamed(to);
  if (!only(to, ["connection", "variable", "runs"])) return false;
  return filled(to.connection) && filled(to.variable) && (to.runs === undefined || filled(to.runs));
}

const only = (value: object, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const filled = (value: unknown) => typeof value === "string" && value.trim().length > 0;

/** The prepared input: closed strings, so the use's digest binds each. */
type Input = {
  secret: string;
  task: string | null;
  to:
    | { connection: string; variable: string; runs: string | null }
    | { place: string; name: string | null; field: string | null; with: Record<string, string> };
};

/** Where a give goes, as its card shows it and its press reaches it: a program's variable or a key field. */
type Target = {
  facts: GiveFacts;
  /** What gets the key, by name, and what the key is there. */
  named: { place?: string; connection: string; variable: string };
  /** The address or program shown as the use's destination. */
  destination: string;
  /** What the use's digest binds beside the facts. */
  bound: BrokerInput;
  stands(): boolean;
  give(value: Buffer, keep: Keep): Promise<void>;
  /** Whether what was saved names this copy. */
  holds(copy: string): boolean;
  /** The copy was replaced while the give ran: what uses it takes the new value. */
  replaced(copy: string): void;
};

type Keep = (copy: {
  label: string;
  forProgram?: true;
  consumer?: SecretConsumer;
}) => Promise<string | undefined>;

type Kept = {
  request: string;
  digest: string;
  task: string | null;
  /** What the asker hears beside the state. */
  named: Omit<SecretGiveEnded, "state">;
  ended?: SecretGiveEnded;
  /** Its asker withdrew it, and heard so directly. */
  left?: true;
};

const callerOf = (task: string | null) =>
  task ? ({ kind: "task", taskId: task } as const) : ({ kind: "firstmate" } as const);

const ENDED: Record<EndedUseReceipt["state"], SecretGiveEnded["state"]> = {
  completed: "given",
  denied: "not-given",
  cancelled: "withdrawn",
  expired: "withdrawn",
  invalidated: "changed",
  unavailable: "failed",
  unknown: "unknown",
};

type Owner = NonNullable<Awaited<ReturnType<AppServicesHost["ready"]>>>;

function sameCopy(a: HiddenSecretIdentity, b: HiddenSecretIdentity): boolean {
  return a.ref === b.ref && a.version === b.version && a.revision === b.revision;
}

function isWrittenCopy(value: unknown): value is HiddenSecretIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.ref === "string" &&
    candidate.ref.length > 0 &&
    typeof candidate.version === "number" &&
    Number.isInteger(candidate.version) &&
    candidate.version > 0 &&
    typeof candidate.revision === "string" &&
    candidate.revision.length > 0
  );
}

type PendingCopySync = {
  copy: HiddenSecretIdentity;
  sourceRef: string;
  fromSourceVersion: number;
};

function samePendingSync(a: PendingCopySync, b: PendingCopySync): boolean {
  return (
    sameCopy(a.copy, b.copy) &&
    a.sourceRef === b.sourceRef &&
    a.fromSourceVersion === b.fromSourceVersion
  );
}

function isPendingCopySync(value: unknown): value is PendingCopySync {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isWrittenCopy(candidate.copy) &&
    typeof candidate.sourceRef === "string" &&
    candidate.sourceRef.length > 0 &&
    typeof candidate.fromSourceVersion === "number" &&
    Number.isInteger(candidate.fromSourceVersion) &&
    candidate.fromSourceVersion > 0
  );
}

/**
 * Verifies that the vault entry currently at `copy.ref` is still this Give run's
 * exact written copy (`{ version, revision }`). Unpublished Give copies are excluded
 * from `putWithCopies` advancement while in flight, so a reused ref written by another
 * client or another Give never matches and never passes as `Given`.
 */
function entryMatchesWrittenCopy(
  entry: VaultEntry | undefined,
  copy: HiddenSecretIdentity,
): boolean {
  return (
    entry !== undefined &&
    !entry.discoverable &&
    entry.version === copy.version &&
    entry.revision === copy.revision
  );
}

/**
 * Gives for Settings' controller (`SecretsSettings`): each is a brokered use
 * whose adapter hands the opened secret to the integrations side
 * (`KeyHandOver`) or to a registered place (`KeyPlaces`), so custody, the
 * card, the confirmation and the history are those of every other use. A
 * waiting give ends at a restart, as uses do.
 */
export class SecretGives {
  private readonly gives = new Map<string, Kept>();
  private readonly stagingRefs = new Set<string>();
  private readonly inFlightCopies: HiddenSecretIdentity[] = [];
  private readonly pendingCleanup: HiddenSecretIdentity[] = [];
  private readonly cleanupFile: string | undefined;
  private cleanupLoaded: boolean;
  private cleanupDirty = false;
  private cleanupLoad: Promise<boolean> | undefined;
  private cleanupQueue: Promise<void> = Promise.resolve();
  private cleanupQueued = 0;
  private cleanupVersion = 0;
  private drainingCleanup: Promise<void> | undefined;
  private readonly pendingSync: PendingCopySync[] = [];
  private readonly syncFile: string | undefined;
  private syncLoaded: boolean;
  private syncDirty = false;
  private syncLoad: Promise<boolean> | undefined;
  private syncQueue: Promise<void> = Promise.resolve();
  private syncQueued = 0;
  private syncVersion = 0;
  private drainingSync: Promise<void> | undefined;
  private availableCount = 0;

  constructor(
    private readonly host: Pick<AppServicesHost, "ready" | "offerUse"> & {
      options: {
        asksFile?: string;
        connections?: () => GiveConnections | undefined;
        listening?: (connection: string) => string[];
        gave?: (task: string | null, ended: SecretGiveEnded) => void;
        notGiven?: (secret: string, connection: string, place?: string) => void;
        taskOpen?: (task: string) => boolean;
        readGiveLedger?: (path: string) => Promise<string>;
        renameGiveLedger?: (from: string, to: string) => Promise<void>;
      };
      keepHiddenEntry: (
        input: HiddenEntryInput & {
          onPick?: (ref: string) => void;
          onWritten?: (identity: HiddenSecretIdentity) => void;
          onAbort?: (ref: string) => void;
        },
      ) => Promise<HiddenSecretIdentity | undefined>;
      forgetHidden: (ref: string, expected?: ForgetHiddenExpected) => Promise<boolean>;
      onAvailable?: (listener: () => Promise<void> | void) => () => void;
      requesters: UseRequesters;
    },
  ) {
    this.cleanupFile = host.options.asksFile
      ? join(dirname(host.options.asksFile), "secret-gives-cleanup.json")
      : undefined;
    this.syncFile = host.options.asksFile
      ? join(dirname(host.options.asksFile), "secret-gives-sync.json")
      : undefined;
    this.cleanupLoaded = this.cleanupFile === undefined;
    this.syncLoaded = this.syncFile === undefined;
    host.onAvailable?.(() => {
      this.availableCount += 1;
      return Promise.all([this.drainPendingCleanup(), this.drainPendingSync()]).then(
        () => undefined,
      );
    });
  }

  /** The other places that take a key; each service registers its own (`KeyPlace`). */
  readonly places = new KeyPlaces();

  private get connections(): GiveConnections | undefined {
    return this.host.options.connections?.();
  }

  /** The adapter core composition registers with the protected owner. */
  broker(): SecretBroker {
    return {
      id: BROKER,
      handsOver: true,
      prepare: async (input) => {
        const asked = input as Input;
        const target = await this.target(asked);
        return "refused" in target ? undefined : this.prepared(target, asked.secret);
      },
    };
  }

  /** Where a give points, for its asker, or why no key can go there. */
  private async target({
    to,
    task,
  }: Input): Promise<Target | { refused: SecretGiveRefusal; help?: string }> {
    const caller = callerOf(task);
    if (!("place" in to)) return this.programTarget(to, caller);
    const { place, name, field, with: settings } = to;
    const found = await this.places.find(
      {
        place,
        ...(name === null ? {} : { name }),
        ...(field === null ? {} : { field }),
        ...(Object.keys(settings).length === 0 ? {} : { with: settings }),
      },
      caller,
    );
    return "refused" in found
      ? { refused: "place", help: found.refused }
      : this.placeTarget(place, found);
  }

  private programTarget(
    { connection, variable, runs }: Exclude<Input["to"], { place: string }>,
    caller: ReturnType<typeof callerOf>,
  ): Target | { refused: SecretGiveRefusal } {
    const connections = this.connections;
    if (!connections) return { refused: "not-offered" };
    if (!mayHoldKey(variable)) return { refused: "variable" };
    const target = connections.target({ connection, ...(runs === null ? {} : { runs }) }, caller);
    if ("refused" in target) return target;
    const listens = () =>
      "ref" in target.at ? (this.host.options.listening?.(target.at.ref) ?? []) : [];
    const events = listens();
    return {
      facts: {
        connection: target.name,
        program: target.program,
        variable,
        adds: "runs" in target.at,
        replaces: target.keyed.includes(variable),
        keeps: { ...target.keeps, events },
      },
      named: { connection: target.name, variable },
      destination: target.program,
      bound: { ...target, at: { ...target.at }, variable },
      stands: () => connections.stands(target) && listens().every((rule) => events.includes(rule)),
      give: (_value, keep) =>
        connections.give(target, { variable, keep: (label) => keep({ label, forProgram: true }) }),
      holds: (copy) => connections.holding([copy]).length > 0,
      replaced: (copy) => void connections.restart([copy]).catch(() => undefined),
    };
  }

  private placeTarget(place: string, target: KeyPlaceTarget): Target {
    const { name, field, sentTo, adds, replaces, details = [] } = target;
    const facts = { place, connection: name, field, sentTo, adds, replaces, details };
    const stands = placeStands(target);
    // The place tried the key with its service first, which takes time: a target
    // changed meanwhile is another one, and keeps the key it has.
    const unchanged = () => {
      if (!stands()) throw new NothingChanged();
    };
    return {
      facts,
      named: { place, connection: name, variable: field },
      destination: sentTo.join(", "),
      bound: { place, name, field, sentTo: [...sentTo], adds, replaces, at: target.at() },
      stands,
      give: (value, keep) =>
        target.give({
          value,
          keep: async (label, consumer) => {
            unchanged();
            const ref = await keep({ label, ...(consumer ? { consumer } : {}) });
            if (!ref) throw new NothingChanged();
            unchanged();
            return ref;
          },
        }),
      holds: (copy) => this.places.holding([copy]).length > 0,
      replaced: (copy) => this.places.replaced([copy]),
    };
  }

  private prepared(target: Target, secret: string): PreparedBroker {
    const slot = target.facts.place ? KEY : target.named.variable;
    return {
      facts: {
        broker: BROKER,
        label: target.named.connection,
        destination: target.destination,
        operation: target.named.variable,
        inputDigest: sha256(canonical(target.bound)),
        read: false,
        result: "none",
        secrets: { [slot]: secret },
        give: target.facts,
      },
      stands: target.stands,
      run: async (values, versions) => {
        const value = values[slot];
        const version = versions?.[secret];
        if (!value || version === undefined) throw new NothingChanged();
        const source: SecretSource = { ref: secret, version };
        const copies: HiddenSecretIdentity[] = [];
        let threw = false;
        const releaseInFlight = (copy: HiddenSecretIdentity) => {
          const index = this.inFlightCopies.findIndex((item) => sameCopy(item, copy));
          if (index !== -1) this.inFlightCopies.splice(index, 1);
        };
        try {
          // What was saved, never an error or its absence, says whether a connection
          // or key place holds the key: a post-publication step (such as stopping an
          // earlier program or retiring an old client) can fail once the new entry is
          // saved, and `Given` success is bound to this run's exact written copy identity.
          await target
            .give(value, async (copy) => {
              const kept = await this.host.keepHiddenEntry({
                ...copy,
                value: Buffer.from(value),
                source,
                onPick: (ref) => {
                  this.stagingRefs.add(ref);
                },
                onWritten: (written) => {
                  copies.push(written);
                  this.inFlightCopies.push(written);
                  this.stagingRefs.delete(written.ref);
                },
                onAbort: (ref) => {
                  this.stagingRefs.delete(ref);
                },
              });
              if (kept && !copies.some((existing) => sameCopy(existing, kept))) {
                const identity = { ref: kept.ref, version: kept.version, revision: kept.revision };
                copies.push(identity);
                this.inFlightCopies.push(identity);
              }
              return kept?.ref;
            })
            .catch(() => {
              threw = true;
            });
          const heldByTarget = copies.filter((copy) => target.holds(copy.ref));
          const entries = heldByTarget.length > 0 ? await this.liveMetadata() : undefined;
          const held = heldByTarget.filter((copy) => {
            if (entries !== undefined) {
              const current = entries.find((entry) => entry.ref === copy.ref);
              return entryMatchesWrittenCopy(current, copy);
            }
            // Custody locked after `target.give` settled: accept only when `target.give`
            // completed cleanly, since no replacement entry can be written while locked.
            return !threw;
          });
          for (const copy of copies) {
            if (held.some((kept) => sameCopy(kept, copy))) {
              releaseInFlight(copy);
            } else if (entries === undefined && target.holds(copy.ref)) {
              // Custody is locked while the approved target still names `copy.ref`: never
              // delete or queue deletion of a potentially live published copy.
              releaseInFlight(copy);
            } else {
              await this.discardRefusedCopy(copy);
              releaseInFlight(copy);
            }
          }
          if (held.length === 0) throw new NothingChanged();
          // Replaced while this copy was unpublished: advance the published copy now
          // and tell its target to take the new value. If custody relocked before sync
          // could run, persist a pending sync to drain once custody unlocks.
          for (const copy of held) {
            const seenAvailable = this.availableCount;
            const syncOutcome = await this.syncCopyIfSourceAdvanced(copy, secret, version);
            if (syncOutcome === "unavailable") {
              await this.enqueuePendingSync({
                copy,
                sourceRef: secret,
                fromSourceVersion: version,
              }).catch(() => undefined);
              if (this.availableCount !== seenAvailable) {
                await this.drainPendingSync();
              }
              continue;
            }
            const currentVersion =
              entries?.find((entry) => entry.ref === copy.ref)?.source?.version ??
              (await this.versionOf(copy.ref));
            if (
              syncOutcome === "synced" ||
              (currentVersion !== undefined && currentVersion !== version)
            ) {
              target.replaced(copy.ref);
            }
          }
          return null;
        } finally {
          for (const copy of copies) releaseInFlight(copy);
        }
      },
    };
  }

  /** Ensures the Give cleanup ledger is readable before a source Replace commits. */
  async ensureCleanupLoaded(): Promise<boolean> {
    await this.cleanupQueue.catch(() => undefined);
    return this.loadCleanup();
  }

  /**
   * Whether `entry` is an unpublished in-flight Give copy or a refused Give copy
   * still awaiting unlock drain, so `putWithCopies` never advances its version/revision
   * out from under identity-bound refusal cleanup.
   */
  async skipReplaceCopy(entry: VaultEntry): Promise<boolean> {
    if (this.stagingRefs.has(entry.ref)) return true;
    if (this.inFlightCopies.some((copy) => sameCopy(copy, entry))) return true;
    // An unreadable cleanup ledger is treated conservatively as unavailable so
    // `putWithCopies` never advances a potentially refused copy past it.
    if (!(await this.ensureCleanupLoaded())) return true;
    return this.pendingCleanup.some((copy) => sameCopy(copy, entry));
  }

  private async syncCopyIfSourceAdvanced(
    copy: HiddenSecretIdentity,
    sourceRef: string,
    fromSourceVersion: number,
  ): Promise<CopySyncResult> {
    try {
      const owner = await this.host.ready();
      if (!owner) return "unavailable";
      return await owner.protected.syncCopyFromSource(copy, sourceRef, fromSourceVersion);
    } catch {
      return "unavailable";
    }
  }

  private async liveStatus(): Promise<SecretsAvailability> {
    try {
      const owner = await this.host.ready();
      if (!owner) return "unavailable";
      return await owner.protected.status();
    } catch {
      return "unavailable";
    }
  }

  private async liveMetadata(): Promise<VaultEntry[] | undefined> {
    try {
      const owner = await this.host.ready();
      if (!owner || (await owner.protected.status()) !== "available") return undefined;
      return await owner.protected.metadata();
    } catch {
      return undefined;
    }
  }

  private loadCleanup(): Promise<boolean> {
    const file = this.cleanupFile;
    if (!file || this.cleanupLoaded) return Promise.resolve(true);
    this.cleanupLoad ??= (async () => {
      try {
        const read = this.host.options.readGiveLedger ?? ((path: string) => readFile(path, "utf8"));
        let raw: string;
        try {
          raw = await read(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            this.cleanupLoaded = true;
            return true;
          }
          // Non-ENOENT OS read error: keep unread so the next call retries and never overwrites disk.
          return false;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch {
          // Malformed cleanup ledger: keep unread so the next call retries and never overwrites disk.
          return false;
        }
        if (!Array.isArray(parsed) || !parsed.every(isWrittenCopy)) return false;
        for (const item of parsed) {
          if (!this.pendingCleanup.some((existing) => sameCopy(existing, item))) {
            this.pendingCleanup.push(item);
          }
        }
        this.cleanupLoaded = true;
        return true;
      } finally {
        if (!this.cleanupLoaded) this.cleanupLoad = undefined;
      }
    })();
    return this.cleanupLoad;
  }

  private async saveCleanup(): Promise<void> {
    if (!this.cleanupFile) return;
    if (this.pendingCleanup.length === 0) {
      await rm(this.cleanupFile, { force: true }).catch(() => undefined);
      return;
    }
    await mkdir(dirname(this.cleanupFile), { recursive: true, mode: 0o700 });
    const temp = `${this.cleanupFile}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(this.pendingCleanup, null, 2)}\n`, { mode: 0o600 });
    const commit = this.host.options.renameGiveLedger ?? rename;
    try {
      await commit(temp, this.cleanupFile);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private enqueueCleanup(copy: HiddenSecretIdentity): Promise<void> {
    this.cleanupVersion += 1;
    this.cleanupQueued += 1;
    const next = this.cleanupQueue
      .catch(() => undefined)
      .then(async () => {
        const loaded = await this.loadCleanup();
        if (!this.pendingCleanup.some((existing) => sameCopy(existing, copy))) {
          this.pendingCleanup.push(copy);
        }
        if (loaded) {
          try {
            await this.saveCleanup();
            this.cleanupDirty = false;
          } catch (error) {
            this.cleanupDirty = true;
            throw error;
          }
        } else {
          this.cleanupDirty = true;
        }
      })
      .finally(() => {
        this.cleanupQueued -= 1;
      });
    this.cleanupQueue = next;
    return next;
  }

  private removeCleanup(copy: HiddenSecretIdentity): Promise<void> {
    this.cleanupQueued += 1;
    const next = this.cleanupQueue
      .catch(() => undefined)
      .then(async () => {
        const loaded = await this.loadCleanup();
        const index = this.pendingCleanup.findIndex((existing) => sameCopy(existing, copy));
        if (index === -1) return;
        this.pendingCleanup.splice(index, 1);
        if (loaded) {
          try {
            await this.saveCleanup();
            this.cleanupDirty = false;
          } catch (error) {
            this.cleanupDirty = true;
            throw error;
          }
        } else {
          this.cleanupDirty = true;
        }
      })
      .finally(() => {
        this.cleanupQueued -= 1;
      });
    this.cleanupQueue = next;
    return next;
  }

  private flushCleanup(): Promise<void> {
    this.cleanupQueued += 1;
    const next = this.cleanupQueue
      .catch(() => undefined)
      .then(async () => {
        const loaded = await this.loadCleanup();
        if (!loaded || !this.cleanupDirty) return;
        try {
          await this.saveCleanup();
          this.cleanupDirty = false;
        } catch {
          // Retain dirty flag for a later writable pass.
        }
      })
      .finally(() => {
        this.cleanupQueued -= 1;
      });
    this.cleanupQueue = next;
    return next;
  }

  private async discardRefusedCopy(copy: HiddenSecretIdentity): Promise<void> {
    const seenAvailable = this.availableCount;
    const forgotten = await this.host
      .forgetHidden(copy.ref, { version: copy.version, revision: copy.revision })
      .catch(() => false);
    if (forgotten) return;
    await this.enqueueCleanup(copy).catch(() => undefined);
    if (this.availableCount !== seenAvailable) {
      await this.drainPendingCleanup();
    }
  }

  private drainPendingCleanup(): Promise<void> {
    if (
      this.cleanupLoaded &&
      !this.cleanupDirty &&
      this.cleanupQueued === 0 &&
      this.pendingCleanup.length === 0
    )
      return Promise.resolve();
    const run = async () => {
      for (;;) {
        const version = this.cleanupVersion;
        await this.flushCleanup();
        const snapshot = [...this.pendingCleanup];
        if (snapshot.length === 0) {
          if (this.cleanupVersion === version) return;
          continue;
        }
        for (const entry of snapshot) {
          const forgotten = await this.host
            .forgetHidden(entry.ref, { version: entry.version, revision: entry.revision })
            .catch(() => false);
          if (forgotten) await this.removeCleanup(entry).catch(() => undefined);
        }
        if (this.cleanupVersion === version) return;
      }
    };
    this.drainingCleanup ??= run().finally(() => {
      this.drainingCleanup = undefined;
    });
    return this.drainingCleanup;
  }

  private loadSync(): Promise<boolean> {
    const file = this.syncFile;
    if (!file || this.syncLoaded) return Promise.resolve(true);
    this.syncLoad ??= (async () => {
      try {
        const read = this.host.options.readGiveLedger ?? ((path: string) => readFile(path, "utf8"));
        let raw: string;
        try {
          raw = await read(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
            this.syncLoaded = true;
            return true;
          }
          // Non-ENOENT OS read error: keep unread so the next call retries and never overwrites disk.
          return false;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw) as unknown;
        } catch {
          // Malformed sync ledger: keep unread so the next call retries and never overwrites disk.
          return false;
        }
        if (!Array.isArray(parsed) || !parsed.every(isPendingCopySync)) return false;
        for (const item of parsed) {
          if (!this.pendingSync.some((existing) => samePendingSync(existing, item))) {
            this.pendingSync.push(item);
          }
        }
        this.syncLoaded = true;
        return true;
      } finally {
        if (!this.syncLoaded) this.syncLoad = undefined;
      }
    })();
    return this.syncLoad;
  }

  private async saveSync(): Promise<void> {
    if (!this.syncFile) return;
    if (this.pendingSync.length === 0) {
      await rm(this.syncFile, { force: true }).catch(() => undefined);
      return;
    }
    await mkdir(dirname(this.syncFile), { recursive: true, mode: 0o700 });
    const temp = `${this.syncFile}.${randomUUID()}.tmp`;
    await writeFile(temp, `${JSON.stringify(this.pendingSync, null, 2)}\n`, { mode: 0o600 });
    const commit = this.host.options.renameGiveLedger ?? rename;
    try {
      await commit(temp, this.syncFile);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private enqueuePendingSync(entry: PendingCopySync): Promise<void> {
    this.syncVersion += 1;
    this.syncQueued += 1;
    const next = this.syncQueue
      .catch(() => undefined)
      .then(async () => {
        const loaded = await this.loadSync();
        if (!this.pendingSync.some((existing) => samePendingSync(existing, entry))) {
          this.pendingSync.push(entry);
        }
        if (loaded) {
          try {
            await this.saveSync();
            this.syncDirty = false;
          } catch (error) {
            this.syncDirty = true;
            throw error;
          }
        } else {
          this.syncDirty = true;
        }
      })
      .finally(() => {
        this.syncQueued -= 1;
      });
    this.syncQueue = next;
    return next;
  }

  private removePendingSync(entry: PendingCopySync): Promise<void> {
    this.syncQueued += 1;
    const next = this.syncQueue
      .catch(() => undefined)
      .then(async () => {
        const loaded = await this.loadSync();
        const index = this.pendingSync.findIndex((existing) => samePendingSync(existing, entry));
        if (index === -1) return;
        this.pendingSync.splice(index, 1);
        if (loaded) {
          try {
            await this.saveSync();
            this.syncDirty = false;
          } catch (error) {
            this.syncDirty = true;
            throw error;
          }
        } else {
          this.syncDirty = true;
        }
      })
      .finally(() => {
        this.syncQueued -= 1;
      });
    this.syncQueue = next;
    return next;
  }

  private flushPendingSync(): Promise<void> {
    this.syncQueued += 1;
    const next = this.syncQueue
      .catch(() => undefined)
      .then(async () => {
        const loaded = await this.loadSync();
        if (!loaded || !this.syncDirty) return;
        try {
          await this.saveSync();
          this.syncDirty = false;
        } catch {
          // Retain dirty flag for a later writable pass.
        }
      })
      .finally(() => {
        this.syncQueued -= 1;
      });
    this.syncQueue = next;
    return next;
  }

  /**
   * Drains any published Give copies whose post-publication source sync missed open
   * custody (e.g. relock during old-client retirement or restart while locked),
   * advancing each copy before consumers open it and notifying targets once synced.
   */
  drainPendingSync(): Promise<void> {
    if (
      this.syncLoaded &&
      !this.syncDirty &&
      this.syncQueued === 0 &&
      this.pendingSync.length === 0
    )
      return Promise.resolve();
    const run = async () => {
      const syncedRefs: string[] = [];
      for (;;) {
        const version = this.syncVersion;
        await this.flushPendingSync();
        const snapshot = [...this.pendingSync];
        if (snapshot.length === 0) {
          if (this.syncVersion === version) break;
          continue;
        }
        for (const entry of snapshot) {
          const outcome = await this.syncCopyIfSourceAdvanced(
            entry.copy,
            entry.sourceRef,
            entry.fromSourceVersion,
          );
          if (outcome === "synced") {
            syncedRefs.push(entry.copy.ref);
            await this.removePendingSync(entry).catch(() => undefined);
          } else if (outcome === "current") {
            await this.removePendingSync(entry).catch(() => undefined);
          }
        }
        if (this.syncVersion === version) break;
      }
      return syncedRefs;
    };
    this.drainingSync ??= run()
      .then((syncedRefs) => {
        this.drainingSync = undefined;
        if (syncedRefs.length > 0) this.copiesReplaced(syncedRefs);
      })
      .catch(() => {
        this.drainingSync = undefined;
      });
    return this.drainingSync;
  }

  /**
   * Gates brokered `use()`/`broker()` calls so a stale pre-Replace copy is never
   * opened while any pending source sync remains unresolved or the sync ledger is
   * unread. Retries once if an in-flight drain completed on stale locked/transient
   * state while custody is now open; otherwise refuses as `"locked"` or `"unreadable"`.
   */
  async ensureSyncedForUse(): Promise<"ready" | "locked" | "unreadable"> {
    if (
      this.syncLoaded &&
      !this.syncDirty &&
      this.syncQueued === 0 &&
      this.pendingSync.length === 0
    )
      return "ready";
    const joinedExisting = this.drainingSync !== undefined;
    await this.drainPendingSync();
    if (this.syncLoaded && this.syncQueued === 0 && this.pendingSync.length === 0) return "ready";
    const status = await this.liveStatus();
    if (joinedExisting || status === "available") {
      await this.drainPendingSync();
      if (this.syncLoaded && this.syncQueued === 0 && this.pendingSync.length === 0) return "ready";
    }
    return (await this.liveStatus()) === "locked" ? "locked" : "unreadable";
  }

  /** What holds any of these copies, by name. */
  holding(refs: readonly string[]): string[] {
    return [
      ...(this.connections?.holding(refs) ?? []).map((one) => one.name),
      ...this.places.holding(refs),
    ];
  }

  /** A Replace wrote these copies: each holder takes the new value. */
  copiesReplaced(refs: readonly string[]): void {
    void this.connections?.restart(refs).catch(() => undefined);
    this.places.replaced(refs);
  }

  private async versionOf(copy: string): Promise<number | undefined> {
    const entries = await (await this.host.ready())?.protected.metadata().catch(() => []);
    return entries?.find((entry) => entry.ref === copy)?.source?.version;
  }

  async ask(task: string | null, input: SecretGiveRequest): Promise<SecretGiveAnswer> {
    const copied = structuredClone(input);
    if (!validSecretGive(copied)) throw new Error("Invalid give request.");
    const refuse = (refused: SecretGiveRefusal, help: string = WORDS.refused[refused]) => ({
      give: copied.id,
      state: "unavailable" as const,
      refused,
      help,
    });
    const digest = sha256(canonical(copied));
    const earlier = this.gives.get(giveIntent(task, copied.id));
    if (earlier) return earlier.digest === digest ? this.standing(earlier) : refuse("id");
    if (!this.connections) return refuse("not-offered");
    const owner = await this.host.ready().catch(() => undefined);
    if (!owner || (await owner.protected.status()) !== "available") return refuse("unavailable");
    const kept = (await owner.protected.metadata()).find((entry) => entry.ref === copied.secret);
    if (!kept?.discoverable) return refuse("secret");
    const { to } = copied;
    const asked: Input = {
      secret: copied.secret,
      task,
      to:
        "place" in to
          ? {
              place: to.place,
              name: to.name ?? null,
              field: to.field ?? null,
              with: { ...to.with },
            }
          : { connection: to.connection, variable: to.variable, runs: to.runs ?? null },
    };
    const target = await this.target(asked);
    if ("refused" in target)
      return refuse(target.refused, "help" in target ? target.help : undefined);
    if ((await secretAllowsWhere(owner.protected)) === "nowhere") return refuse("cannot-confirm");
    return this.submit(owner, task, copied, asked, target.named, digest, refuse);
  }

  private async submit(
    owner: Owner,
    task: string | null,
    { id, reason }: SecretGiveRequest,
    asked: Input,
    where: Target["named"],
    digest: string,
    refuse: (refused: SecretGiveRefusal) => SecretGiveAnswer,
  ): Promise<SecretGiveAnswer> {
    const intent = giveIntent(task, id);
    let receipt: UseReceipt;
    try {
      receipt = await owner.requests.broker(
        { id: intent, reason, broker: BROKER, input: asked },
        true,
      );
    } catch {
      // An id spent before a restart answers only the same request.
      return refuse("id");
    }
    const kept: Kept = {
      request: receipt.request,
      digest,
      task,
      named: { give: id, secret: asked.secret, ...where },
    };
    if (receipt.state === "waiting" || receipt.state === "executing") {
      this.gives.set(intent, kept);
      if (task) this.host.requesters.asks(receipt.request, task);
      if (receipt.state === "waiting") await this.host.offerUse(owner, receipt.request);
      return this.standing(kept);
    }
    // Asked before the app last started: the answer is how that give ended.
    if (owner.requests.settledEarlier(receipt.request))
      return { ...kept.named, state: ENDED[receipt.state] };
    // Refused before any card: a saved Never, or a check that no longer passes.
    if (receipt.state === "denied") return refuse("never");
    if (receipt.state === "unavailable") return refuse("unavailable");
    return { ...kept.named, state: ENDED[receipt.state] };
  }

  status(task: string | null, id: string): SecretGiveStatus | undefined {
    const kept = this.gives.get(giveIntent(task, id));
    return kept && this.standing(kept);
  }

  /** The first mate's give's own card, which its turn counts as shown; its gives join no other card. */
  card(id: string): string | undefined {
    const kept = this.gives.get(giveIntent(null, id));
    return kept && `${SECRET_USE_CARD}${kept.request}`;
  }

  async cancel(task: string | null, id: string): Promise<boolean> {
    const kept = this.gives.get(giveIntent(task, id));
    if (!kept || kept.ended) return false;
    const owner = await this.host.ready().catch(() => undefined);
    kept.left = true;
    const receipt = await owner?.requests.cancel(kept.request);
    if (receipt?.state === "cancelled") return true;
    // Already running: its asker still hears how it ends.
    delete kept.left;
    return false;
  }

  /** Whether this use is a give, so its end reaches its asker as one. */
  ended(receipt: EndedUseReceipt): void {
    const kept = [...this.gives.values()].find((one) => one.request === receipt.request);
    if (!kept || kept.ended) return;
    kept.ended = { ...kept.named, state: ENDED[receipt.state] };
    if (kept.ended.state === "failed" && kept.named.secret && kept.named.connection)
      this.host.options.notGiven?.(kept.named.secret, kept.named.connection, kept.named.place);
    if (!kept.left) this.tell(kept.task, kept.ended);
  }

  /** The gives a restart ended, each told to its asker once as Secrets opens. */
  cutOff(cut: { intent: string; receipt: EndedUseReceipt }[]): void {
    for (const { intent, receipt } of cut) {
      const give = intentGive(intent);
      if (give) this.tell(give.task, { give: give.id, state: ENDED[receipt.state] });
    }
  }

  private tell(task: string | null, ended: SecretGiveEnded): void {
    if (task && this.host.options.taskOpen?.(task) === false) return;
    this.host.options.gave?.(task, ended);
  }

  private standing(kept: Kept): SecretGiveStatus {
    return kept.ended ?? { give: kept.named.give, state: "waiting" };
  }
}
