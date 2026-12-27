import { chmodSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import {
  type IdleBudgetSlot,
  MAX_IDLE_BYTES,
  measureDirectoryBytes,
  planIdleBudget,
} from "./worktreePool";

/**
 * Disk-byte budget on `WorktreePool` (`MAX_IDLE_BYTES`, `planIdleBudget`, `measureDirectoryBytes`).
 *
 * Formal verification rule (seeded property test):
 * For every set of idle slots across repositories with arbitrary timestamps and
 * disk sizes, `planIdleBudget` partitions the slots into `keep` and `retire`
 * such that:
 * 1. Every kept slot is within `maxIdleAgeMs`, each repository keeps at most
 *    `idlePerRepo`, total kept is at most `idleTotal`, and the sum of kept slot
 *    bytes never exceeds `maxIdleBytes`.
 * 2. Evaluated newest-first, every retired slot would have violated at least
 *    one of those four bounds if added to the newer kept slots.
 * 3. Slots already exceeding age or count limits are never measured.
 */

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("measureDirectoryBytes", () => {
  it("counts regular files and .asar archives, deduplicates hardlinks, and never follows symlinks", async () => {
    const root = scratchDir("infinitary-measure-dir-");
    const outside = scratchDir("infinitary-measure-outside-");
    const slot = join(root, "slot");
    mkdirSync(join(slot, "node_modules", "electron", "dist"), { recursive: true });

    const payload = Buffer.alloc(64 * 1024, 0x41);
    const asar = join(slot, "node_modules", "electron", "dist", "default_app.asar");
    writeFileSync(asar, payload);
    const singleBytes = await measureDirectoryBytes(slot);
    expect(singleBytes).toBeGreaterThanOrEqual(payload.length);

    // Hardlink inside the same slot should not double-count the same inode.
    linkSync(asar, join(slot, "node_modules", "electron", "dist", "hardlink.asar"));
    expect(await measureDirectoryBytes(slot)).toBe(singleBytes);

    // Symlink to a large outside directory must not be traversed or counted.
    const outsideFile = join(outside, "giant.bin");
    writeFileSync(outsideFile, Buffer.alloc(512 * 1024, 0x42));
    symlinkSync(outside, join(slot, "node_modules", "outside-link"));
    symlinkSync(outsideFile, join(slot, "node_modules", "outside-file-link"));
    expect(await measureDirectoryBytes(slot)).toBe(singleBytes);

    // Adding a second distinct file increases the measured bytes.
    writeFileSync(join(slot, "node_modules", "other.bin"), Buffer.alloc(64 * 1024, 0x43));
    expect(await measureDirectoryBytes(slot)).toBeGreaterThan(singleBytes as number);

    // Unreadable subdirectory makes the scan incomplete (null, never 0 bytes).
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const blocked = join(slot, "node_modules", "unreadable");
      mkdirSync(blocked, { recursive: true });
      writeFileSync(join(blocked, "hidden.bin"), Buffer.alloc(64 * 1024, 0x44));
      chmodSync(blocked, 0o000);
      try {
        expect(await measureDirectoryBytes(slot)).toBeNull();
      } finally {
        chmodSync(blocked, 0o700);
      }
    }

    // Symlink root or missing path returns null (incomplete / not a real slot), never 0 bytes.
    const symlinkRoot = join(root, "root-link");
    symlinkSync(slot, symlinkRoot);
    expect(await measureDirectoryBytes(symlinkRoot)).toBeNull();
    expect(await measureDirectoryBytes(join(root, "missing"))).toBeNull();
  });
});

describe("planIdleBudget seeded property test", () => {
  it("pins MAX_IDLE_BYTES to 4 GiB", () => {
    expect(MAX_IDLE_BYTES).toBe(4 * 1024 * 1024 * 1024);
  });

  it("enforces age, per-repo, total count, byte budget, greedy newest-first optimality, and lazy measurement across 500 seeded pools", async () => {
    const rand = mulberry32(0x7001b0d9);
    const CASES = 500;
    const NOW = 1_750_000_000_000;

    for (let trial = 0; trial < CASES; trial += 1) {
      const repoCount = 1 + Math.floor(rand() * 5);
      const slotCount = Math.floor(rand() * 25);
      const idlePerRepo = Math.floor(rand() * 5); // includes 0 edge case
      const idleTotal = Math.floor(rand() * 12); // includes 0 edge case
      const maxIdleAgeMs = Math.floor(rand() * 10_000);
      const maxIdleBytes = Math.floor(rand() * 10_000);

      const slots: IdleBudgetSlot[] = [];
      const sizes = new Map<string, number | null | "throw">();
      for (let i = 0; i < slotCount; i += 1) {
        const key = `repo-${Math.floor(rand() * repoCount)}`;
        // Include timestamp ties and expired slots.
        const age =
          rand() < 0.2
            ? maxIdleAgeMs + 1 + Math.floor(rand() * 5_000)
            : Math.floor(rand() * (maxIdleAgeMs + 50));
        const parkedAt = NOW - Math.floor(age / 10) * 10;
        const dir = `/pool/${key}/${parkedAt}-${i.toString(16).padStart(8, "0")}`;
        slots.push({ dir, key, parkedAt });
        // Include incomplete scans (null / throw), 0-byte slots, huge slots > maxIdleBytes, and normal slots.
        const roll = rand();
        const size: number | null | "throw" =
          roll < 0.08
            ? null
            : roll < 0.13
              ? "throw"
              : roll < 0.2
                ? 0
                : roll < 0.35
                  ? maxIdleBytes + 1 + Math.floor(rand() * 5_000)
                  : Math.floor(rand() * 4_000);
        sizes.set(dir, size);
      }

      const measured = new Set<string>();
      const result = await planIdleBudget(
        slots,
        { now: NOW, maxIdleAgeMs, idlePerRepo, idleTotal, maxIdleBytes },
        async (dir) => {
          measured.add(dir);
          const value = sizes.get(dir);
          if (value === "throw") throw new Error("EACCES");
          return value === undefined ? 0 : value;
        },
      );

      // Partition completeness: every input slot appears once across keep + retire.
      expect(result.keep.length + result.retire.length, `trial ${trial}`).toBe(slots.length);
      const allOut = new Set([...result.keep, ...result.retire].map((s) => s.dir));
      expect(allOut.size, `trial ${trial}`).toBe(slots.length);

      // Hard limits on kept slots.
      expect(result.keep.length, `trial ${trial}`).toBeLessThanOrEqual(idleTotal);
      const repoCounts = new Map<string, number>();
      let actualBytes = 0;
      for (const slot of result.keep) {
        expect(NOW - slot.parkedAt, `trial ${trial}`).toBeLessThanOrEqual(maxIdleAgeMs);
        repoCounts.set(slot.key, (repoCounts.get(slot.key) ?? 0) + 1);
        const size = sizes.get(slot.dir);
        expect(typeof size, `trial ${trial} kept valid size`).toBe("number");
        actualBytes += size as number;
      }
      for (const count of repoCounts.values()) {
        expect(count, `trial ${trial}`).toBeLessThanOrEqual(idlePerRepo);
      }
      expect(actualBytes, `trial ${trial}`).toBeLessThanOrEqual(maxIdleBytes);
      expect(result.totalBytes, `trial ${trial}`).toBe(actualBytes);

      // Independent verification of greedy newest-first optimality, incomplete-scan retirement, and lazy measurement.
      const keptSet = new Set(result.keep.map((s) => s.dir));
      const sorted = [...slots].sort(
        (a, b) => b.parkedAt - a.parkedAt || b.dir.localeCompare(a.dir),
      );
      const keptBeforeRepo = new Map<string, number>();
      let keptBeforeTotal = 0;
      let keptBeforeBytes = 0;
      for (const slot of sorted) {
        const size = sizes.get(slot.dir);
        const expired = NOW - slot.parkedAt > maxIdleAgeMs;
        const repoFull = (keptBeforeRepo.get(slot.key) ?? 0) >= idlePerRepo;
        const totalFull = keptBeforeTotal >= idleTotal;
        const incomplete = typeof size !== "number";
        const overBytes = typeof size === "number" && keptBeforeBytes + size > maxIdleBytes;
        const shouldRetire = expired || repoFull || totalFull || incomplete || overBytes;
        expect(keptSet.has(slot.dir), `trial ${trial} slot ${slot.dir}`).toBe(!shouldRetire);
        if (expired || repoFull || totalFull) {
          expect(measured.has(slot.dir), `trial ${trial} lazy skip ${slot.dir}`).toBe(false);
        }
        if (!shouldRetire && typeof size === "number") {
          keptBeforeRepo.set(slot.key, (keptBeforeRepo.get(slot.key) ?? 0) + 1);
          keptBeforeTotal += 1;
          keptBeforeBytes += size;
        }
      }
    }
  });
});
