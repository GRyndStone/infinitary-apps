import { chmodSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { lstat, readdir } from "../plainFs";
import {
  type DirectorySizeResult,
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
    const first = await measureDirectoryBytes(slot);
    expect(first.kind).toBe("ok");
    const singleBytes = first.kind === "ok" ? first.bytes : 0;
    expect(singleBytes).toBeGreaterThanOrEqual(payload.length);

    // Hardlink inside the same slot should not double-count the same inode.
    linkSync(asar, join(slot, "node_modules", "electron", "dist", "hardlink.asar"));
    expect(await measureDirectoryBytes(slot)).toEqual({ kind: "ok", bytes: singleBytes });

    // Symlink to a large outside directory must not be traversed or counted.
    const outsideFile = join(outside, "giant.bin");
    writeFileSync(outsideFile, Buffer.alloc(512 * 1024, 0x42));
    symlinkSync(outside, join(slot, "node_modules", "outside-link"));
    symlinkSync(outsideFile, join(slot, "node_modules", "outside-file-link"));
    expect(await measureDirectoryBytes(slot)).toEqual({ kind: "ok", bytes: singleBytes });

    // Adding a second distinct file increases the measured bytes.
    writeFileSync(join(slot, "node_modules", "other.bin"), Buffer.alloc(64 * 1024, 0x43));
    const grown = await measureDirectoryBytes(slot);
    expect(grown.kind).toBe("ok");
    expect(grown.kind === "ok" ? grown.bytes : 0).toBeGreaterThan(singleBytes);

    // Controlled nested device boundary returns device-boundary rather than 0 bytes or unreadable.
    const mounted = join(slot, "node_modules", "mounted-vol");
    mkdirSync(mounted, { recursive: true });
    writeFileSync(join(mounted, "sentinel.txt"), "keep-me");
    const boundaryResult = await measureDirectoryBytes(slot, {
      readdir: (p) => readdir(p),
      lstat: async (p, opts) => {
        const real = await lstat(p, opts);
        if (resolve(p) === resolve(mounted)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            dev: real.dev + 99n,
          });
        }
        return real;
      },
    });
    expect(boundaryResult).toEqual({ kind: "device-boundary" });

    // Unreadable subdirectory makes the scan unreadable (never 0 bytes).
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const blocked = join(slot, "node_modules", "unreadable");
      mkdirSync(blocked, { recursive: true });
      writeFileSync(join(blocked, "hidden.bin"), Buffer.alloc(64 * 1024, 0x44));
      chmodSync(blocked, 0o000);
      try {
        expect(await measureDirectoryBytes(slot)).toEqual({ kind: "unreadable" });
      } finally {
        chmodSync(blocked, 0o700);
      }
    }

    // Symlink root is unreadable; missing path is missing (never 0 bytes).
    const symlinkRoot = join(root, "root-link");
    symlinkSync(slot, symlinkRoot);
    expect(await measureDirectoryBytes(symlinkRoot)).toEqual({ kind: "unreadable" });
    expect(await measureDirectoryBytes(join(root, "missing"))).toEqual({ kind: "missing" });
  });
});

describe("planIdleBudget seeded property test and explicit ordering", () => {
  it("pins MAX_IDLE_BYTES to 4 GiB", () => {
    expect(MAX_IDLE_BYTES).toBe(4 * 1024 * 1024 * 1024);
  });

  it("keeps newest fitting slots by explicit expected order across ties, refusals, missing slots, and smaller older slots that still fit", async () => {
    const NOW = 10_000;
    const slots: IdleBudgetSlot[] = [
      // Expired: retired without calling measure.
      { dir: "/pool/r1/1000-expired", key: "r1", parkedAt: 1_000 },
      // Timestamp tie at 9000: dir "b" sorts ahead of "a".
      { dir: "/pool/r1/9000-a", key: "r1", parkedAt: 9_000 },
      { dir: "/pool/r1/9000-b", key: "r1", parkedAt: 9_000 },
      // Device boundary at 8500: refused (never kept as 0 bytes, never sent to retire).
      { dir: "/pool/r2/8500-mount", key: "r2", parkedAt: 8_500 },
      // Unreadable at 8400: refused (never kept as 0 bytes, never sent to retire).
      { dir: "/pool/r2/8400-eacces", key: "r2", parkedAt: 8_400 },
      // Missing at 8300: retired to prune stale metadata.
      { dir: "/pool/r2/8300-missing", key: "r2", parkedAt: 8_300 },
      // Oversized newer slot at 8000 (does not fit remaining 400 bytes -> retired).
      { dir: "/pool/r2/8000-big", key: "r2", parkedAt: 8_000 },
      // Older smaller slot at 7000 (300 bytes -> still fits remaining 400 bytes -> kept!).
      { dir: "/pool/r2/7000-small", key: "r2", parkedAt: 7_000 },
    ];
    const table = new Map<string, DirectorySizeResult>([
      ["/pool/r1/9000-b", { kind: "ok", bytes: 600 }],
      ["/pool/r1/9000-a", { kind: "ok", bytes: 500 }], // 600 + 500 > 1000 -> retired
      ["/pool/r2/8500-mount", { kind: "device-boundary" }],
      ["/pool/r2/8400-eacces", { kind: "unreadable" }],
      ["/pool/r2/8300-missing", { kind: "missing" }],
      ["/pool/r2/8000-big", { kind: "ok", bytes: 450 }], // 600 + 450 > 1000 -> retired
      ["/pool/r2/7000-small", { kind: "ok", bytes: 300 }], // 600 + 300 <= 1000 -> kept
    ]);
    const measured: string[] = [];
    const result = await planIdleBudget(
      slots,
      { now: NOW, maxIdleAgeMs: 5_000, idlePerRepo: 3, idleTotal: 5, maxIdleBytes: 1_000 },
      async (dir) => {
        measured.push(dir);
        return table.get(dir) ?? { kind: "missing" };
      },
    );

    expect(result.keep.map((s) => s.dir)).toEqual(["/pool/r1/9000-b", "/pool/r2/7000-small"]);
    expect(result.retire.map((s) => s.dir)).toEqual([
      "/pool/r1/9000-a",
      "/pool/r2/8300-missing",
      "/pool/r2/8000-big",
      "/pool/r1/1000-expired",
    ]);
    expect(result.refused).toEqual([
      { slot: slots[3], reason: "device-boundary" },
      { slot: slots[4], reason: "unreadable" },
    ]);
    expect(result.totalBytes).toBe(900);
    // Expired slot was never measured; measured order matches newest-first with dir tie-break.
    expect(measured).toEqual([
      "/pool/r1/9000-b",
      "/pool/r1/9000-a",
      "/pool/r2/8500-mount",
      "/pool/r2/8400-eacces",
      "/pool/r2/8300-missing",
      "/pool/r2/8000-big",
      "/pool/r2/7000-small",
    ]);
  });

  it("enforces partition completeness, age/count/byte bounds, refusal isolation, and lazy skip across 500 seeded pools", async () => {
    const rand = mulberry32(0x7001b0d9);
    const CASES = 500;
    const NOW = 1_750_000_000_000;

    for (let trial = 0; trial < CASES; trial += 1) {
      const repoCount = 1 + Math.floor(rand() * 5);
      const slotCount = Math.floor(rand() * 25);
      const idlePerRepo = Math.floor(rand() * 5);
      const idleTotal = Math.floor(rand() * 12);
      const maxIdleAgeMs = Math.floor(rand() * 10_000);
      const maxIdleBytes = Math.floor(rand() * 10_000);

      const slots: IdleBudgetSlot[] = [];
      const outcomes = new Map<string, DirectorySizeResult | "throw">();
      for (let i = 0; i < slotCount; i += 1) {
        const key = `repo-${Math.floor(rand() * repoCount)}`;
        const age =
          rand() < 0.2
            ? maxIdleAgeMs + 1 + Math.floor(rand() * 5_000)
            : Math.floor(rand() * (maxIdleAgeMs + 50));
        const parkedAt = NOW - Math.floor(age / 10) * 10;
        const dir = `/pool/${key}/${parkedAt}-${i.toString(16).padStart(8, "0")}`;
        slots.push({ dir, key, parkedAt });
        const roll = rand();
        const outcome: DirectorySizeResult | "throw" =
          roll < 0.06
            ? { kind: "device-boundary" }
            : roll < 0.11
              ? { kind: "unreadable" }
              : roll < 0.14
                ? "throw"
                : roll < 0.18
                  ? { kind: "missing" }
                  : roll < 0.24
                    ? { kind: "ok", bytes: 0 }
                    : roll < 0.36
                      ? { kind: "ok", bytes: maxIdleBytes + 1 + Math.floor(rand() * 5_000) }
                      : { kind: "ok", bytes: Math.floor(rand() * 4_000) };
        outcomes.set(dir, outcome);
      }

      const measured = new Set<string>();
      const result = await planIdleBudget(
        slots,
        { now: NOW, maxIdleAgeMs, idlePerRepo, idleTotal, maxIdleBytes },
        async (dir) => {
          measured.add(dir);
          const value = outcomes.get(dir);
          if (value === "throw") throw new Error("EACCES");
          return value ?? { kind: "missing" };
        },
      );

      // Independent partition completeness across keep + retire + refused.
      expect(
        result.keep.length + result.retire.length + result.refused.length,
        `trial ${trial}`,
      ).toBe(slots.length);
      const allOut = new Set([
        ...result.keep.map((s) => s.dir),
        ...result.retire.map((s) => s.dir),
        ...result.refused.map((r) => r.slot.dir),
      ]);
      expect(allOut.size, `trial ${trial}`).toBe(slots.length);

      // Independent hard bounds on kept slots.
      expect(result.keep.length, `trial ${trial}`).toBeLessThanOrEqual(idleTotal);
      const repoCounts = new Map<string, number>();
      let actualBytes = 0;
      for (const slot of result.keep) {
        expect(NOW - slot.parkedAt, `trial ${trial}`).toBeLessThanOrEqual(maxIdleAgeMs);
        repoCounts.set(slot.key, (repoCounts.get(slot.key) ?? 0) + 1);
        const outcome = outcomes.get(slot.dir);
        expect(outcome && outcome !== "throw" && outcome.kind === "ok", `trial ${trial}`).toBe(
          true,
        );
        if (outcome && outcome !== "throw" && outcome.kind === "ok") actualBytes += outcome.bytes;
      }
      for (const count of repoCounts.values()) {
        expect(count, `trial ${trial}`).toBeLessThanOrEqual(idlePerRepo);
      }
      expect(actualBytes, `trial ${trial}`).toBeLessThanOrEqual(maxIdleBytes);
      expect(result.totalBytes, `trial ${trial}`).toBe(actualBytes);

      // Expired slots are never measured; refused slots are never retired and never kept.
      for (const slot of slots) {
        if (NOW - slot.parkedAt > maxIdleAgeMs) {
          expect(measured.has(slot.dir), `trial ${trial} expired skip`).toBe(false);
        }
      }
      for (const { slot } of result.refused) {
        const outcome = outcomes.get(slot.dir);
        expect(
          outcome === "throw" ||
            (outcome !== undefined &&
              (outcome.kind === "device-boundary" || outcome.kind === "unreadable")),
          `trial ${trial} refused reason`,
        ).toBe(true);
      }
      // Every measured device-boundary or unreadable slot lands in refused, never retire or keep.
      const refusedSet = new Set(result.refused.map((r) => r.slot.dir));
      for (const dir of measured) {
        const outcome = outcomes.get(dir);
        if (
          outcome === "throw" ||
          (outcome !== undefined &&
            (outcome.kind === "device-boundary" || outcome.kind === "unreadable"))
        ) {
          expect(refusedSet.has(dir), `trial ${trial} refused ${dir}`).toBe(true);
        }
      }
    }
  });
});
