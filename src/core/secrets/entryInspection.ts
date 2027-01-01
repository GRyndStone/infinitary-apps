import type { CustodyRefusal } from "./custody";
import type { SecretVault } from "./vault";

/**
 * Live per-entry inspection for a host service after a non-missing Secrets failure.
 * Distinguishes confirmed entry damage on an open vault from locked or unavailable
 * custody without ever exposing secret references outside the host boundary.
 */
export type SecretEntriesInspection =
  | { kind: "locked" }
  | { kind: "custody-unavailable" }
  | { kind: "damaged"; unreadable: readonly string[]; missing: readonly string[] }
  | { kind: "ok" };

export type HiddenEntryIdentity =
  | { kind: "entry"; identity: { ref: string; version: number; revision: string } }
  | { kind: "absent" }
  | { kind: "corrupt"; corruptDigest: string }
  | { kind: "io-error" }
  | { kind: "unavailable" };

export type EntryInspectionContext = {
  vault: SecretVault | undefined;
  status: () => Promise<"available" | CustodyRefusal | "tampered">;
  secretGeneration: (ref: string) => string | undefined;
};

/**
 * Re-verifies a prior missing-secret decision against live custody, every
 * required ref's generation, and the current vault entries.
 */
export async function confirmVaultAbsence(
  ctx: EntryInspectionContext,
  expectedGenerations: Readonly<Record<string, string>>,
  expectedMissing: readonly string[],
): Promise<"confirmed" | "locked" | "unreadable" | "changed"> {
  if (!ctx.vault) return "unreadable";
  const liveBefore = await ctx.status().catch(() => "unavailable" as const);
  if (liveBefore === "locked") return "locked";
  if (liveBefore !== "available") return "unreadable";
  const refs = Object.keys(expectedGenerations).sort();
  const wanted = [...new Set(expectedMissing)].sort();
  if (refs.length === 0 || wanted.length === 0) return "changed";
  for (const ref of refs) {
    if (ctx.secretGeneration(ref) !== expectedGenerations[ref]) return "changed";
  }
  const inspected = await ctx.vault.inspectEntries(refs);
  const liveAfter = await ctx.status().catch(() => "unavailable" as const);
  if (liveAfter === "locked") return "locked";
  if (liveAfter !== "available") return "unreadable";
  for (const ref of refs) {
    if (ctx.secretGeneration(ref) !== expectedGenerations[ref]) return "changed";
  }
  if (inspected.kind === "unreadable") return "unreadable";
  if (inspected.kind !== "missing") return "changed";
  if (
    inspected.missing.length !== wanted.length ||
    inspected.missing.some((ref, index) => ref !== wanted[index])
  )
    return "changed";
  return "confirmed";
}

/**
 * Inspects specific vault entries while re-verifying live custody before and
 * after reading, so locked/uninitialized/unavailable custody is never
 * misclassified as confirmed per-entry corruption.
 */
export async function inspectVaultEntries(
  ctx: EntryInspectionContext,
  refs: readonly string[],
): Promise<SecretEntriesInspection> {
  if (!ctx.vault) return { kind: "custody-unavailable" };
  const liveBefore = await ctx.status().catch(() => "unavailable" as const);
  if (liveBefore === "locked") return { kind: "locked" };
  if (liveBefore !== "available") return { kind: "custody-unavailable" };
  const unique = [...new Set(refs)].sort();
  if (unique.length === 0) return { kind: "ok" };
  const inspected = await ctx.vault.inspectEntries(unique);
  const liveAfter = await ctx.status().catch(() => "unavailable" as const);
  if (liveAfter === "locked") return { kind: "locked" };
  if (liveAfter !== "available") return { kind: "custody-unavailable" };
  if (inspected.kind === "unreadable") {
    return { kind: "damaged", unreadable: inspected.unreadable, missing: inspected.missing };
  }
  return { kind: "ok" };
}

/**
 * Typed state of a single hidden entry under live open custody, distinguishing
 * locked/unavailable custody or discoverable user entries (`unavailable`),
 * open-vault read errors (`io-error`), confirmed absence (`absent`), and
 * malformed JSON/metadata-MAC corruption (`corrupt` with SHA-256 digest).
 */
export async function inspectHiddenEntryIdentity(
  ctx: EntryInspectionContext,
  ref: string,
): Promise<HiddenEntryIdentity> {
  if (!ctx.vault) return { kind: "unavailable" };
  const liveBefore = await ctx.status().catch(() => "unavailable" as const);
  if (liveBefore !== "available") return { kind: "unavailable" };
  const inspected = await ctx.vault.inspectFile(ref);
  const liveAfter = await ctx.status().catch(() => "unavailable" as const);
  if (liveAfter !== "available") return { kind: "unavailable" };
  if (inspected.kind === "entry") {
    if (inspected.entry.discoverable) return { kind: "unavailable" };
    return {
      kind: "entry",
      identity: {
        ref: inspected.entry.ref,
        version: inspected.entry.version,
        revision: inspected.entry.revision,
      },
    };
  }
  if (inspected.kind === "missing") return { kind: "absent" };
  if (inspected.kind === "corrupt") {
    return { kind: "corrupt", corruptDigest: inspected.digest };
  }
  return { kind: "io-error" };
}
