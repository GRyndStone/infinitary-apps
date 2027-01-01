import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InfisicalStandIn } from "../../../../tests/helpers/infisicalStandIn";
import { scratchDir } from "../../../../tests/helpers/scratchDirs";
import { RootKeys } from "../custody";
import { SecretVault } from "../vault";
import type { InfisicalTargetBinding } from "./bootstrap";
import { InfisicalClient } from "./client";
import { createInfisicalStore } from "./store";

// Intent: Formal verification (seeded property test) for secret value
// fidelity and zero-exposure through InfisicalVaultStorage:
// Any non-empty secret value saved through the Infisical-backed vault round-trips
// byte-for-byte unchanged without reference expansion or whitespace trimming, and
// never appears in plaintext inside Infisical secret payloads, comments, or metadata.
// Property test is used because the space of arbitrary UTF-8 and binary secret
// values is unbounded (cannot be exhaustively enumerated in a bounded check).

const SEED = 3601;
const CASES = 500;

function prng(seed: number) {
  let state = seed >>> 0;
  return (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % max;
  };
}

const FRAGMENTS = [
  " ",
  "\t",
  "\n",
  "\r\n",
  "${OTHER_SECRET}",
  "${HOME}",
  '"quoted"',
  "'single'",
  "\\backslash\\",
  "token=abc&sig=def",
  "日本語🔑",
  "\x00",
  "==base64==",
  "   leading-and-trailing   ",
];

function generateSecret(next: (n: number) => number, index: number): Buffer {
  const marker = `SEC_MARKER_${index}_${next(100_000)}`;
  const pieces = [marker];
  const count = 1 + next(4);
  for (let i = 0; i < count; i += 1) {
    pieces.push(FRAGMENTS[next(FRAGMENTS.length)] ?? "x");
  }
  const text = pieces.join("");
  if (next(6) === 0) {
    // Include raw non-UTF8 binary bytes alongside marker.
    return Buffer.concat([Buffer.from(text, "utf8"), Buffer.from([0x00, 0xff, 0x80, 0xfe])]);
  }
  return Buffer.from(text, "utf8");
}

describe("Formal verification (property): Infisical vault round-trip fidelity and zero plaintext exposure", () => {
  let standIn: InfisicalStandIn;

  beforeEach(async () => {
    standIn = new InfisicalStandIn();
    await standIn.start();
  });

  afterEach(async () => {
    await standIn.close();
  });

  it("preserves exact secret bytes across 500 seeded cases with zero plaintext leakage in Infisical payloads or comments", async () => {
    const next = prng(SEED);
    const secretsDir = scratchDir("fv-prop-vault-");
    const binding: InfisicalTargetBinding = {
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      flavor: "release",
      custodyPath: "/apps/infinitary/release/custody",
      custodyMetaPath: "/apps/infinitary/release/custody/meta",
      vaultPath: "/apps/infinitary/release/vault",
    };
    const client = new InfisicalClient({
      apiUrl: standIn.apiUrl,
      projectId: standIn.projectId,
      environment: standIn.environment,
      loadCredentials: async () => ({
        clientId: standIn.clientId,
        clientSecret: Buffer.from(standIn.clientSecret, "utf8"),
      }),
    });
    const store = createInfisicalStore({ client, binding, secretsDir });
    const keys = await RootKeys.open(store.custody, { initialize: true, hasRecords: false });
    if (typeof keys === "string") throw new Error(keys);

    const vault = new SecretVault(secretsDir, keys, () => 1_000, store.vaultStorage(secretsDir));
    try {
      for (let i = 0; i < CASES; i += 1) {
        const ref = `prop-ref-${i % 10}`;
        const label = `Property secret ${i % 10}`;
        const secret = generateSecret(next, i);
        const marker = `SEC_MARKER_${i}_`;
        const entry = await vault.put(ref, label, secret, {
          discoverable: i % 2 === 0,
          environment: i % 3 === 0 ? "prod" : undefined,
        });

        const opened = await vault.open(ref);
        expect(opened, `case ${i}`).toBeDefined();
        expect(opened?.value.equals(secret), `byte equality case ${i}`).toBe(true);
        expect(opened?.entry.revision, `revision case ${i}`).toBe(entry.revision);
        opened?.value.fill(0);

        // Verify stored Infisical payload and comment never leak the plaintext marker.
        const rawStored = standIn.allSecrets(binding.vaultPath);
        for (const item of rawStored) {
          expect(item.secretValue, `sealed value case ${i}`).not.toContain(marker);
          expect(item.secretComment, `comment case ${i}`).not.toContain(marker);
          const decoded = Buffer.from(item.secretValue, "base64").toString("utf8");
          expect(decoded, `decoded json case ${i}`).not.toContain(marker);
        }
      }
    } finally {
      keys.destroy();
    }
  });
});
