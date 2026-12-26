import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { FreezeLine } from "./freezeRecorder";
import {
  type FreezeLocation,
  FreezeTally,
  LIVE_LOCATIONS_MAX,
  SUMMARY_LOCATIONS_MAX,
  type VersionTally,
} from "./freezeTally";

/**
 * Live location cap on `FreezeTally` (`LIVE_LOCATIONS_MAX`).
 *
 * Formal verification rule (seeded property test):
 * Across arbitrary stall sequences with new, repeated, and tied locations
 * (and reloads of oversized legacy tallies), every version in `freeze-tally.json`
 * keeps at most `liveLocationsMax` live locations, every `takeEarlier()` summary
 * lists at most `summaryLocationsMax` locations, and `sum(locations) + otherLocations`
 * equals the version's total `stalls`, `stallMs`, and `cpuMs` (with `otherLocations`
 * absent whenever zero locations were evicted).
 */

const CURRENT = "0.8.23-alpha.280";
const NEXT = "0.8.23-alpha.281";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function stallLine(
  index: number,
  stackId: number,
  wallMs: number,
  cpuMs: number,
  version = CURRENT,
): FreezeLine {
  return {
    incidentId: `fz-${version}-${index}`,
    status: "completed",
    at: new Date(Date.parse("2026-12-26T00:00:00.000Z") + index * 1_000).toISOString(),
    build: {
      computer: "a computer",
      version,
      commit: "1111111111111111111111111111111111111111",
      mutable: false,
    },
    wallMs,
    cpuMs,
    frames: [
      {
        name: `fn_${stackId}`,
        file: "file:///app/index.js",
        line: 100 + stackId,
        column: 1,
      },
    ],
  };
}

function rawLocation(place: number, stallMs: number): FreezeLocation {
  return {
    frames: [{ name: `legacy_${place}`, file: "index.js", line: place, column: 1 }],
    stalls: 1 + (place % 4),
    stallMs,
    cpuMs: Math.floor(stallMs / 2),
    gcMs: 0,
    longestMs: stallMs,
    firstAt: "2026-12-26T00:00:00.000Z",
    lastAt: "2026-12-26T00:00:00.000Z",
    waited: 0,
    late: 0,
  };
}

describe("FreezeTally live location cap", () => {
  it("caps live locations to LIVE_LOCATIONS_MAX on load of an oversized legacy tally and preserves exact summary totals", async () => {
    const path = join(scratchDir("infinitary-freeze-cap-legacy-"), "freeze-tally.json");
    const locations = Array.from({ length: LIVE_LOCATIONS_MAX + 350 }, (_, place) =>
      rawLocation(place, 50 + ((place * 73) % 5_000)),
    );
    const totalStalls = locations.reduce((sum, loc) => sum + loc.stalls, 0);
    const totalStallMs = locations.reduce((sum, loc) => sum + loc.stallMs, 0);
    const totalCpuMs = locations.reduce((sum, loc) => sum + loc.cpuMs, 0);
    const legacy: VersionTally = {
      version: CURRENT,
      runs: 2,
      runningMs: 120_000,
      stalls: totalStalls,
      stallMs: totalStallMs,
      cpuMs: totalCpuMs,
      interrupted: 0,
      locations,
      example: stallLine(0, 0, 5_049, 2_500),
    };
    writeFileSync(path, JSON.stringify({ versions: [legacy] }));

    const live = new FreezeTally(path, CURRENT);
    live.ran(1_000);
    await live.stop();

    const saved = JSON.parse(readFileSync(path, "utf8")) as { versions: VersionTally[] };
    const [kept] = saved.versions;
    if (!kept) throw new Error("expected saved version");
    expect(kept.locations).toHaveLength(LIVE_LOCATIONS_MAX);
    expect(kept.otherLocations).toBeDefined();
    expect(kept.otherLocations?.locations).toBe(350);
    expect(
      kept.locations.reduce((s, l) => s + l.stalls, 0) + (kept.otherLocations?.stalls ?? 0),
    ).toBe(totalStalls);
    expect(
      kept.locations.reduce((s, l) => s + l.stallMs, 0) + (kept.otherLocations?.stallMs ?? 0),
    ).toBe(totalStallMs);
    expect(
      kept.locations.reduce((s, l) => s + l.cpuMs, 0) + (kept.otherLocations?.cpuMs ?? 0),
    ).toBe(totalCpuMs);
    // No evicted location had more stallMs than any kept location.
    const sortedExpected = locations.map((l) => l.stallMs).sort((a, b) => b - a);
    expect(kept.locations.map((l) => l.stallMs)).toEqual(
      sortedExpected.slice(0, LIVE_LOCATIONS_MAX),
    );

    // Upgrading to NEXT merges live otherLocations + overflow beyond SUMMARY_LOCATIONS_MAX.
    const next = new FreezeTally(path, NEXT);
    const [summary] = await next.takeEarlier();
    await next.stop();
    if (!summary) throw new Error("expected summary");
    expect(summary.locations).toHaveLength(SUMMARY_LOCATIONS_MAX);
    expect(summary.locations.map((l) => l.stallMs)).toEqual(
      sortedExpected.slice(0, SUMMARY_LOCATIONS_MAX),
    );
    expect(summary.otherLocations?.locations).toBe(locations.length - SUMMARY_LOCATIONS_MAX);
    expect(
      summary.locations.reduce((s, l) => s + l.stallMs, 0) + (summary.otherLocations?.stallMs ?? 0),
    ).toBe(totalStallMs);
  });

  // Seeded property test across 15 multi-restart live sequences (varying cap sizes,
  // repeats, ties, restarts, and summary caps) on real FreezeTally worker threads.
  it("preserves cap bounds and exact stall/time/cpu conservation across 15 seeded multi-restart sequences", async () => {
    const rand = mulberry32(0x5eed2026);
    const CASES = 15;
    for (let trial = 0; trial < CASES; trial += 1) {
      const liveMax = 1 + Math.floor(rand() * 12);
      const summaryMax = 1 + Math.floor(rand() * 16);
      const distinctStacks = 1 + Math.floor(rand() * 24);
      const stallCount = Math.floor(rand() * 55);
      const restartAt = stallCount > 2 ? 1 + Math.floor(rand() * (stallCount - 1)) : -1;

      const path = join(scratchDir("infinitary-freeze-cap-prop-"), "freeze-tally.json");
      let tally = new FreezeTally(path, CURRENT, undefined, {
        liveLocationsMax: liveMax,
        summaryLocationsMax: summaryMax,
      });
      tally.startRun();

      let expectedStalls = 0;
      let expectedStallMs = 0;
      let expectedCpuMs = 0;
      const seenDistinct = new Set<number>();

      for (let i = 0; i < stallCount; i += 1) {
        if (i === restartAt) {
          await tally.stop();
          tally = new FreezeTally(path, CURRENT, undefined, {
            liveLocationsMax: liveMax,
            summaryLocationsMax: summaryMax,
          });
          tally.startRun();
        }
        const stackId = Math.floor(rand() * distinctStacks);
        // Deliberately include ties (50, 100, 150) alongside varied values.
        const wallMs =
          rand() < 0.35 ? 50 * (1 + Math.floor(rand() * 3)) : 50 + Math.floor(rand() * 900);
        const cpuMs = Math.floor(wallMs * rand());
        seenDistinct.add(stackId);
        expectedStalls += 1;
        expectedStallMs += wallMs;
        expectedCpuMs += cpuMs;
        tally.add(stallLine(i, stackId, wallMs, cpuMs));
      }
      await tally.stop();

      const saved = JSON.parse(readFileSync(path, "utf8")) as { versions: VersionTally[] };
      const [liveVersion] = saved.versions;
      if (!liveVersion) throw new Error(`missing saved version on trial ${trial}`);

      expect(liveVersion.locations.length, `trial ${trial}`).toBeLessThanOrEqual(liveMax);
      expect(liveVersion.stalls, `trial ${trial}`).toBe(expectedStalls);
      expect(liveVersion.stallMs, `trial ${trial}`).toBe(expectedStallMs);
      expect(liveVersion.cpuMs, `trial ${trial}`).toBe(expectedCpuMs);
      const liveSum = (field: "stalls" | "stallMs" | "cpuMs") =>
        liveVersion.locations.reduce((sum, loc) => sum + loc[field], 0) +
        (liveVersion.otherLocations?.[field] ?? 0);
      expect(liveSum("stalls"), `trial ${trial}`).toBe(expectedStalls);
      expect(liveSum("stallMs"), `trial ${trial}`).toBe(expectedStallMs);
      expect(liveSum("cpuMs"), `trial ${trial}`).toBe(expectedCpuMs);
      expect(liveVersion.otherLocations !== undefined, `trial ${trial}`).toBe(
        seenDistinct.size > liveMax,
      );

      // Verify takeEarlier preserves totals even when summaryMax > liveMax or summaryMax < liveMax.
      const next = new FreezeTally(path, NEXT, undefined, {
        liveLocationsMax: liveMax,
        summaryLocationsMax: summaryMax,
      });
      const summaries = await next.takeEarlier();
      await next.stop();

      if (stallCount === 0) {
        expect(summaries, `trial ${trial}`).toEqual([]);
        continue;
      }
      expect(summaries, `trial ${trial}`).toHaveLength(1);
      const [summary] = summaries;
      if (!summary) throw new Error("missing summary");
      expect(summary.locations.length, `trial ${trial}`).toBeLessThanOrEqual(
        Math.min(liveMax, summaryMax),
      );
      const sumSummary = (field: "stalls" | "stallMs" | "cpuMs") =>
        summary.locations.reduce((sum, loc) => sum + loc[field], 0) +
        (summary.otherLocations?.[field] ?? 0);
      expect(sumSummary("stalls"), `trial ${trial}`).toBe(expectedStalls);
      expect(sumSummary("stallMs"), `trial ${trial}`).toBe(expectedStallMs);
      expect(sumSummary("cpuMs"), `trial ${trial}`).toBe(expectedCpuMs);
      expect(summary.otherLocations !== undefined, `trial ${trial}`).toBe(
        seenDistinct.size > Math.min(liveMax, summaryMax),
      );
      // Summary locations must be sorted non-increasing by stallMs.
      for (let k = 1; k < summary.locations.length; k += 1) {
        expect(summary.locations[k - 1]?.stallMs).toBeGreaterThanOrEqual(
          summary.locations[k]?.stallMs ?? 0,
        );
      }
    }
  });

  // Seeded property test across 200 distinct version stall histories in one FreezeTally worker.
  it("keeps live and summary caps and exact totals across 200 seeded version histories", async () => {
    const rand = mulberry32(0x11223344);
    const liveMax = 10;
    const summaryMax = 5;
    const path = join(scratchDir("infinitary-freeze-cap-200-"), "freeze-tally.json");
    const tally = new FreezeTally(path, NEXT, undefined, {
      liveLocationsMax: liveMax,
      summaryLocationsMax: summaryMax,
    });
    const expected = new Map<
      string,
      { stalls: number; stallMs: number; cpuMs: number; distinct: Set<number> }
    >();
    let seq = 0;
    for (let v = 0; v < 200; v += 1) {
      const version = `0.8.23-alpha.seed-${v}`;
      const distinctStacks = 1 + Math.floor(rand() * 25);
      const count = 1 + Math.floor(rand() * 40);
      const totals = { stalls: 0, stallMs: 0, cpuMs: 0, distinct: new Set<number>() };
      expected.set(version, totals);
      for (let i = 0; i < count; i += 1) {
        const stackId = Math.floor(rand() * distinctStacks);
        const wallMs = rand() < 0.3 ? 100 : 50 + Math.floor(rand() * 1_000);
        const cpuMs = Math.floor(wallMs * rand());
        totals.stalls += 1;
        totals.stallMs += wallMs;
        totals.cpuMs += cpuMs;
        totals.distinct.add(stackId);
        tally.add(stallLine(seq++, stackId, wallMs, cpuMs, version));
      }
    }
    tally.flush();
    const summaries = await tally.takeEarlier();
    await tally.stop();

    expect(summaries).toHaveLength(200);
    for (const summary of summaries) {
      const exp = expected.get(summary.version);
      if (!exp) throw new Error(`unexpected version ${summary.version}`);
      expect(summary.locations.length).toBeLessThanOrEqual(summaryMax);
      expect(summary.otherLocations !== undefined).toBe(exp.distinct.size > summaryMax);
      const sumField = (field: "stalls" | "stallMs" | "cpuMs") =>
        summary.locations.reduce((s, l) => s + l[field], 0) +
        (summary.otherLocations?.[field] ?? 0);
      expect(sumField("stalls")).toBe(exp.stalls);
      expect(sumField("stallMs")).toBe(exp.stallMs);
      expect(sumField("cpuMs")).toBe(exp.cpuMs);
      for (let k = 1; k < summary.locations.length; k += 1) {
        expect(summary.locations[k - 1]?.stallMs).toBeGreaterThanOrEqual(
          summary.locations[k]?.stallMs ?? 0,
        );
      }
    }
  });
});
