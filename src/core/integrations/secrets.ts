import type { SecretConsumer } from "@shared/secrets";
import type { BrokeredUse, SecretBroker } from "../secrets/brokers";
import type { KeyPlace } from "../secrets/keyPlaces";
import type { SecretEntriesInspection } from "../secrets/protected";
import type { KeyUnavailable, UseState } from "../secrets/requests";

/**
 * Where an integration keeps a key (docs/integrations.md, "Keys"): in
 * Secrets (docs/secrets.md, "App services"), as a hidden entry the crew's
 * catalog never lists, used only through a broker the binding registers -
 * so a value is applied to one checked request, or given to one checked
 * program as it starts, inside the protected owner and never returns to the
 * binding. A sign-in made in the app is its own consent ("App sign-ins"),
 * and so is a key the person gave with a program the binding starts
 * ("Programs that keep running"), so neither use asks. `SecretsSettings`
 * implements it; a run without Secrets keeps no key.
 */
/** Exact identity of one written hidden entry, so delayed cleanup never deletes a reused ref. */
export type HiddenSecretIdentity = {
  ref: string;
  version: number;
  revision: string;
};

/**
 * Typed result of reading one hidden entry's identity under live custody:
 * - `entry`: custody is open and the hidden entry exists with exact `{ ref, version, revision }`.
 * - `absent`: custody is open and the vault entry is confirmed `ENOENT`.
 * - `corrupt`: custody is open and the vault file bytes were read cleanly on disk but failed
 *   JSON, schema, or metadata-MAC authentication, tagged with the raw file's SHA-256 digest.
 * - `io-error`: custody is open, but reading the vault file failed with a non-`ENOENT` OS I/O
 *   error (such as `EACCES` or `EIO`), never mistaken for locked custody or file corruption.
 * - `unavailable`: custody is locked/uninitialized/unavailable or the entry is discoverable,
 *   never mistaken for confirmed absence or file corruption.
 */
export type HiddenEntryIdentityResult =
  | { kind: "entry"; identity: HiddenSecretIdentity }
  | { kind: "absent" }
  | { kind: "corrupt"; corruptDigest: string }
  | { kind: "io-error" }
  | { kind: "unavailable" };

/** Optional version/revision or corrupt-file digest guard for `forgetHidden`. */
export type ForgetHiddenExpected = {
  version?: number;
  revision?: string;
  corruptDigest?: string;
};

export interface IntegrationKeys {
  /** Whether this run keeps Secrets at all; it never opens the storage to answer. */
  shown(): boolean;
  /** A fresh reference for a key about to be kept, so a move can record it first. */
  reference(label: string): Promise<string | undefined>;
  /**
   * Keep a key under its reference (a fresh one without), answering it;
   * undefined when Secrets cannot now. `forProgram` marks a key a program
   * the binding starts receives.
   */
  keepHidden(input: {
    ref?: string;
    label: string;
    value: Buffer;
    forProgram?: true;
    /** The app service it belongs to, when not an Integrations sign-in. */
    consumer?: SecretConsumer;
  }): Promise<string | undefined>;
  /**
   * Like `keepHidden`, returning the written record's exact `{ ref, version, revision }`
   * identity so a caller can later condition `forgetHidden` on that exact staged entry.
   * When `inspectRef` is given, also captures that hidden entry's identity while custody
   * is open during the write.
   */
  keepHiddenEntry?(input: {
    ref?: string;
    label: string;
    value: Buffer;
    forProgram?: true;
    consumer?: SecretConsumer;
    inspectRef?: string;
    avoidRef?: string;
  }): Promise<(HiddenSecretIdentity & { inspected?: HiddenEntryIdentityResult }) | undefined>;
  /**
   * Reads the current typed identity state of one hidden entry under live custody,
   * distinguishing an unavailable/locked read from confirmed absence (`ENOENT`).
   */
  hiddenEntryIdentity?(ref: string): Promise<HiddenEntryIdentityResult>;
  /** Every key kept for a program, so the binding can forget one nothing names; undefined when Secrets cannot answer now. */
  programKeys(): Promise<string[] | undefined>;
  /**
   * Forget a key the integration kept; answers whether it is gone. When `expected`
   * is provided, only deletes the entry if its version/revision still match under
   * open custody (returning true without mutating if already absent or replaced).
   */
  forgetHidden(ref: string, expected?: ForgetHiddenExpected): Promise<boolean>;
  /** Code registered once at composition; never data from an agent or a renderer. */
  registerBroker(broker: SecretBroker): void;
  /**
   * A key field of the service's own that a kept secret can be given to
   * (docs/secrets.md, "The other places a key goes"); absent where no give
   * reaches this run's Secrets.
   */
  registerPlace?(place: KeyPlace): void;
  /**
   * One use through a registered broker, awaited to its end, with the
   * broker's private result, why it was unavailable, and (when requested via
   * `reportMissing`) any vault references confirmed absent while custody was open.
   */
  use(
    input: BrokeredUse,
    options?: { reportMissing?: true },
  ): Promise<{
    state: UseState;
    result?: unknown;
    why?: KeyUnavailable;
    missing?: readonly string[];
    missingGenerations?: Readonly<Record<string, string>>;
  }>;
  /**
   * Re-verifies a prior `reportMissing` absence result against live custody,
   * every required ref's generation, and the current vault entries before
   * committing any cleanup or recovery transition.
   */
  confirmAbsence?(
    expectedGenerations: Readonly<Record<string, string>>,
    expectedMissing: readonly string[],
  ): Promise<"confirmed" | "locked" | "unreadable" | "changed">;
  /**
   * Checks whether specific vault entries are confirmed unreadable while live
   * custody is open, keeping custody outages separate from per-entry damage.
   */
  inspectEntries?(refs: readonly string[]): Promise<SecretEntriesInspection>;
  /**
   * Runs `listener` once live custody is observed open (`available`), so a
   * consumer can finish deleting a specifically tracked rejected staged entry
   * that could not be forgotten while custody was locked.
   */
  onAvailable?(listener: () => Promise<void> | void): () => void;
}

/** The words a key is replaced with wherever it might leave. */
export const REDACTED = "[a kept key]";
