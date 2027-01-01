import { createHash, randomUUID } from "node:crypto";
import { servedNumber } from "@shared/i18n/format";
import { cutText } from "@shared/textCut";
import type { IntegrationActionSpec } from "./binding";

/**
 * Bounded in-memory ephemeral hold for large valid inline text payloads on held
 * integration asks (`Asks you` and `GoogleAsksToConfirm`).
 *
 * Keeps multi-kilobyte/megabyte upload payloads out of durable `writeAsks` JSON
 * and rendered card HTML while preserving SHA-256 integrity verification on approval
 * and failing closed if the entry expired, was evicted, or the app restarted.
 */

/** Inline text above this UTF-8 byte size is replaced by a SHA-256 reference in durable asks. */
export const INLINE_ASK_TEXT_MAX = 4096;
/** Maximum preview characters stored in durable ask metadata and card HTML. */
export const INLINE_ASK_PREVIEW_CHARS = 240;
/** Maximum concurrent ephemeral payloads held in memory. */
export const EPHEMERAL_PAYLOAD_MAX_ENTRIES = 32;
/** Maximum total UTF-8 bytes held across all ephemeral payloads in memory. */
export const EPHEMERAL_PAYLOAD_MAX_BYTES = 32 * 1024 * 1024;
/** Ephemeral payload retention before expiring fail-closed (1 hour). */
export const EPHEMERAL_PAYLOAD_TTL_MS = 60 * 60 * 1000;

export type EphemeralTextRef = {
  $infinitaryPayloadRef: string;
  bytes: number;
  sha256: string;
  preview: string;
};

type HeldEntry = {
  text: string;
  bytes: number;
  sha256: string;
  expiresAt: number;
};

export function isEphemeralTextRef(value: unknown): value is EphemeralTextRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.$infinitaryPayloadRef === "string" &&
    candidate.$infinitaryPayloadRef.length > 0 &&
    typeof candidate.bytes === "number" &&
    Number.isInteger(candidate.bytes) &&
    candidate.bytes >= 0 &&
    typeof candidate.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(candidate.sha256) &&
    typeof candidate.preview === "string"
  );
}

/** Human-readable bounded display summary for card HTML (`requestStrips`, `inputLines`). */
export function formatEphemeralTextRef(ref: EphemeralTextRef): string {
  // i18n-exempt: structured technical call strip summary
  return `[inline text held in memory: ${servedNumber(ref.bytes)} bytes, sha256 ${ref.sha256.slice(0, 12)}…, preview: ${JSON.stringify(ref.preview)}]`;
}

/** Replaces any `EphemeralTextRef` property values with human-readable summaries for display. */
export function replaceEphemeralRefsForDisplay(value: unknown): unknown {
  if (isEphemeralTextRef(value)) return formatEphemeralTextRef(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isEphemeralTextRef(entry)) {
      out[key] = formatEphemeralTextRef(entry);
      changed = true;
    } else {
      out[key] = entry;
    }
  }
  return changed ? out : value;
}

function summarize(text: string, refId: string): EphemeralTextRef {
  const bytes = Buffer.byteLength(text, "utf8");
  const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
  const cut = cutText(text, INLINE_ASK_PREVIEW_CHARS);
  const preview = cut.length < text.length ? `${cut}…` : cut;
  return { $infinitaryPayloadRef: refId, bytes, sha256, preview };
}

export class EphemeralPayloadHold {
  private readonly entries = new Map<string, HeldEntry>();
  private totalBytes = 0;

  constructor(private readonly now: () => number = Date.now) {}

  private drop(id: string): void {
    const existing = this.entries.get(id);
    if (!existing) return;
    this.entries.delete(id);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }

  private prune(at: number): void {
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= at) this.drop(id);
    }
    while (
      this.entries.size > EPHEMERAL_PAYLOAD_MAX_ENTRIES ||
      this.totalBytes > EPHEMERAL_PAYLOAD_MAX_BYTES
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
  }

  hold(text: string): EphemeralTextRef {
    const at = this.now();
    this.prune(at);
    const id = `ep_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const ref = summarize(text, id);
    this.entries.set(id, {
      text,
      bytes: ref.bytes,
      sha256: ref.sha256,
      expiresAt: at + EPHEMERAL_PAYLOAD_TTL_MS,
    });
    this.totalBytes += ref.bytes;
    this.prune(at);
    return ref;
  }

  /** Produces durable summary metadata without retaining RAM (for non-executable ask-ahead rows). */
  summarizeOnly(text: string): EphemeralTextRef {
    return summarize(text, "ahead");
  }

  resolve(
    ref: EphemeralTextRef,
  ): { ok: true; text: string; refId: string } | { ok: false; why: string } {
    this.prune(this.now());
    const entry = this.entries.get(ref.$infinitaryPayloadRef);
    if (!entry) {
      // i18n-exempt: served to the crew, which stays English
      return {
        ok: false,
        why: "The held inline upload text is no longer in memory (expired, evicted, or the app restarted), so nothing ran. Run the upload again or upload from a local file path.",
      };
    }
    const actualBytes = Buffer.byteLength(entry.text, "utf8");
    const actualSha = createHash("sha256").update(entry.text, "utf8").digest("hex");
    if (actualBytes !== ref.bytes || actualSha !== ref.sha256) {
      // i18n-exempt: served to the crew, which stays English
      return {
        ok: false,
        why: "The held inline upload text failed SHA-256 verification, so nothing ran. Run the upload again.",
      };
    }
    return { ok: true, text: entry.text, refId: ref.$infinitaryPayloadRef };
  }

  release(refIds: readonly string[]): void {
    for (const id of refIds) this.drop(id);
  }

  /** Clears every held payload (test helper simulating restart). */
  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

/**
 * Whether `input` carries any string field in `spec.largeTextFields` exceeding
 * `INLINE_ASK_TEXT_MAX` (4 KiB), which must stay out of durable asks, card HTML,
 * audit records, and Automatic review prompts.
 */
export function hasLargeAskText(
  spec: Pick<IntegrationActionSpec, "largeTextFields">,
  input: unknown,
): boolean {
  const fields = spec.largeTextFields;
  if (!fields?.length || !input || typeof input !== "object" || Array.isArray(input)) {
    return false;
  }
  const source = input as Record<string, unknown>;
  return fields.some((field) => {
    const val = source[field];
    return typeof val === "string" && Buffer.byteLength(val, "utf8") > INLINE_ASK_TEXT_MAX;
  });
}

/**
 * Statelessly replaces large inline text fields (`> INLINE_ASK_TEXT_MAX`) with
 * bounded metadata + SHA-256 + preview descriptors without retaining anything in RAM
 * (for audit records and defensive redaction).
 */
export function summarizeLargeAskInput(
  spec: Pick<IntegrationActionSpec, "largeTextFields">,
  input: unknown,
): unknown {
  const fields = spec.largeTextFields;
  if (!fields?.length || !input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const source = input as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const field of fields) {
    const val = source[field];
    if (typeof val === "string" && Buffer.byteLength(val, "utf8") > INLINE_ASK_TEXT_MAX) {
      copy ??= { ...source };
      copy[field] = summarize(val, "redacted");
    }
  }
  return copy ?? input;
}

/**
 * Replaces oversized-for-storage string fields listed in `spec.largeTextFields` with
 * bounded `EphemeralTextRef` descriptors before saving to `writeAsks`.
 */
export function redactLargeAskInput(
  spec: Pick<IntegrationActionSpec, "largeTextFields">,
  input: unknown,
  hold: EphemeralPayloadHold,
  options: { store?: boolean } = {},
): unknown {
  const fields = spec.largeTextFields;
  if (!fields?.length || !input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const source = input as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const field of fields) {
    const val = source[field];
    if (typeof val === "string" && Buffer.byteLength(val, "utf8") > INLINE_ASK_TEXT_MAX) {
      copy ??= { ...source };
      copy[field] = options.store === false ? hold.summarizeOnly(val) : hold.hold(val);
    }
  }
  return copy ?? input;
}

/**
 * Resolves any `EphemeralTextRef` descriptors in `rawInput` back into verified inline text
 * before executing an approved ask. Fails closed if missing, expired, or hash-mismatched.
 */
export function resolveLargeAskInput(
  spec: Pick<IntegrationActionSpec, "largeTextFields">,
  rawInput: unknown,
  hold: EphemeralPayloadHold,
  options: { ahead?: boolean } = {},
): { ok: true; input: unknown; refIds: string[] } | { ok: false; why: string } {
  const fields = spec.largeTextFields;
  if (!fields?.length || !rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { ok: true, input: rawInput, refIds: [] };
  }
  const source = rawInput as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  const refIds: string[] = [];
  for (const field of fields) {
    const val = source[field];
    if (!isEphemeralTextRef(val)) continue;
    copy ??= { ...source };
    if (options.ahead) {
      copy[field] = val.preview || "x";
      continue;
    }
    const resolved = hold.resolve(val);
    if (!resolved.ok) return resolved;
    copy[field] = resolved.text;
    refIds.push(resolved.refId);
  }
  return { ok: true, input: copy ?? rawInput, refIds };
}

/** Extracts held ephemeral payload ref IDs from a serialized ask input string (for cleanup on deny). */
export function ephemeralRefIdsIn(serializedInput: string): string[] {
  try {
    const parsed = JSON.parse(serializedInput);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const ids: string[] = [];
    for (const value of Object.values(parsed as Record<string, unknown>)) {
      if (isEphemeralTextRef(value) && value.$infinitaryPayloadRef !== "ahead") {
        ids.push(value.$infinitaryPayloadRef);
      }
    }
    return ids;
  } catch {
    return [];
  }
}
