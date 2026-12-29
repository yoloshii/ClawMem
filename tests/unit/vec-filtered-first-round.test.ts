import { describe, it, expect, afterEach } from "bun:test";

/**
 * The first E round's size. A positive leg's first round
 * asks for limit · max(6, ⌈2¹⁸/|E|⌉) fragments, at most |E| and the round cap; the exclusion-only fallback's first E
 * round asks for limit×3. k₁ moves cost between rounds and never changes a COMPLETED leg's result;
 * a degraded leg (deadline, round-cap) returns a prefix of the completed ranking whose length may differ by policy.
 * Policies are compared through setVecFirstRoundKForTests, every result against the independent oracle.
 */

import {
  createStore,
  searchVecDetailedWithVector,
  setVecFirstRoundKForTests,
  vecFirstRoundK,
  VEC_K1_BUDGET,
  VEC_K1_PER_DOC,
  VEC_R_MAX,
  type VecSearchDetailedResult,
} from "../../src/store.ts";
import { monoNow, deadlineAfter, duration } from "../../src/clock.ts";
import {
  MODEL, VecVault, expectTieEquivalent, mulberry32, oracleRanking, randomUnit, vecAt,
  type OracleFilter,
} from "../helpers/vec-e-fixture.ts";

const Q = vecAt(0);
const qv = { embedding: Q, endpointModel: MODEL };
const paths = (r: { displayPath: string }[]) => r.map(x => x.displayPath);
const vault = () => new VecVault(createStore(":memory:"));
const dl = (ms: number) => deadlineAfter(monoNow(), duration(ms));

/** An older policy's first rounds, for the comparison: limit*3 on a positive leg, min(cap, |E|) on the fallback. */
const oldPolicy = (mode: "positive" | "exclusion-only", limit: number, eSize: number, cap: number): number =>
  mode === "positive" ? Math.min(limit * 3, eSize, cap) : Math.min(cap, eSize);

/** The leg against the oracle: exact up to ties when it completed, an exact prefix when it degraded. */
function checked(v: VecVault, q: Float32Array, limit: number, filter: OracleFilter, extra: Record<string, unknown> = {}): VecSearchDetailedResult {
  const det = searchVecDetailedWithVector(v.store.db, { embedding: q, endpointModel: MODEL }, limit, { ...filter, ...extra });
  const full = oracleRanking(v, q, filter);
  const want = full.slice(0, limit);
  const err = expectTieEquivalent(det.results, det.degraded ? want.slice(0, det.results.length) : want, full);
  if (err) throw new Error(`${JSON.stringify(filter)} limit ${limit}: ${err}`);
  expect(det.invariantDrops ?? 0).toBe(0);
  return det;
}

const savedEnv = { ...process.env };
afterEach(() => {
  setVecFirstRoundKForTests(null);
  for (const k of ["CLAWMEM_TEST_VEC_PHASE", "CLAWMEM_TEST_VEC_PHASE_DELAY_MS"]) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

describe("vecFirstRoundK", () => {
  it("positive: limit·6 on a large E, limit·⌈2¹⁸/|E|⌉ on a small one, at most |E| and the cap", () => {
    expect(VEC_K1_PER_DOC).toBe(6);
    expect(VEC_K1_BUDGET).toBe(262_144);
    expect(vecFirstRoundK("positive", 30, 57_889, 4096)).toBe(180);   // ⌈4.53⌉ = 5 < 6: six per document
    expect(vecFirstRoundK("positive", 20, 47_959, 4096)).toBe(120);   // ⌈5.47⌉ = 6
    expect(vecFirstRoundK("positive", 5, 30_786, 4096)).toBe(45);     // ⌈8.52⌉ = 9
    expect(vecFirstRoundK("positive", 30, 3_302, 4096)).toBe(2_400);  // ⌈79.4⌉ = 80
    expect(vecFirstRoundK("positive", 20, 290, 4096)).toBe(290);      // the whole E
    expect(vecFirstRoundK("positive", 300, 10_000, 4096)).toBe(4096); // 300 · 27 = 8,100 → the cap
    expect(vecFirstRoundK("positive", 10, 100_000, 2)).toBe(2);       // escalationCap caps it too
  });

  it("exclusion-only fallback: limit×3, at most |E| and the cap", () => {
    expect(vecFirstRoundK("exclusion-only", 30, 59_295, 4096)).toBe(90);
    expect(vecFirstRoundK("exclusion-only", 30, 50, 4096)).toBe(50);
    expect(vecFirstRoundK("exclusion-only", 4, 100, 8)).toBe(8);
  });
});

describe("the core asks for k₁", () => {
  it("positive leg on a 2,000-id collection: one round of 5 · ⌈2¹⁸/2,000⌉ = 660 hits", () => {
    const v = vault();
    for (let i = 0; i < 2000; i++) v.add({ collection: "c", path: `d${String(i).padStart(4, "0")}.md`, vectors: [vecAt(0.0005 * i)] });
    v.add({ collection: "z", path: "z.md", vectors: [vecAt(0.0001)] });
    const det = checked(v, Q, 5, { collections: ["c"] });
    expect(det.rounds).toBe(1);
    expect(det.scannedFragments).toBe(660);
    expect(paths(det.results)).toEqual(["c/d0000.md", "c/d0001.md", "c/d0002.md", "c/d0003.md", "c/d0004.md"]);
  });

  it("exclusion-only fallback: its first E round asks for limit×3, not min(cap, |E|)", () => {
    const v = vault();
    for (let i = 0; i < 40; i++) v.add({ collection: "_clawmem", path: `obs/i${i}.md`, vectors: [vecAt(0.001 * i)] });
    for (let i = 0; i < 100; i++) v.add({ collection: "user", path: `u${String(i).padStart(3, "0")}.md`, vectors: [vecAt(0.8 + 0.001 * i)] });
    const det = checked(v, Q, 4, { excludeCollections: ["_clawmem"] });
    expect(det.rounds).toBe(2);              // the global round + one E round
    expect(det.scannedFragments).toBe(24);   // 12 (global, limit*3) + 12 (E, limit*3)
    setVecFirstRoundKForTests(oldPolicy);
    const old = checked(v, Q, 4, { excludeCollections: ["_clawmem"] });
    expect(old.scannedFragments).toBe(112);  // the first E round took all 100 ids of E
    expect(paths(old.results)).toEqual(paths(det.results));
  });
});

describe("completed legs agree under both policies", () => {
  it("random geometry, every filter shape: the old and the current first round give the oracle's ranking up to ties", () => {
    const rand = mulberry32(10_70_2);
    const v = vault();
    const sizes: [string, number][] = [["big", 150], ["mid", 50], ["small", 20], ["_clawmem", 80]];
    for (const [col, n] of sizes) {
      for (let i = 0; i < n; i++) {
        const month = 1 + Math.floor(rand() * 9);
        v.add({
          collection: col,
          path: col === "_clawmem" && i % 3 === 0 ? `observations/o${i}.md` : `d${i}.md`,
          vectors: Array.from({ length: 1 + Math.floor(rand() * 12) }, () => randomUnit(rand)),
          modifiedAt: `2026-0${month}-11T00:00:00.000Z`,
          observationType: col === "_clawmem" && i % 3 === 0 ? "decision" : undefined,
        });
      }
    }
    const filters: OracleFilter[] = [
      { collections: ["small"] }, { collections: ["mid", "small"] }, { collections: ["big"], excludeCollections: ["_clawmem"] },
      { dateRange: { start: "2026-03-01T00:00:00.000Z", end: "2026-06-30T00:00:00.000Z" } },
      { collections: ["_clawmem"], observationsOnly: true }, { excludeCollections: ["_clawmem"] },
    ];
    let legs = 0, differingWork = 0;
    for (let qi = 0; qi < 8; qi++) {
      const q = randomUnit(rand);
      for (const f of filters) {
        for (const limit of [3, 10, 30]) {
          setVecFirstRoundKForTests(null);
          const a = checked(v, q, limit, f);
          setVecFirstRoundKForTests(oldPolicy);
          const b = checked(v, q, limit, f);
          expect(a.degraded).toBe(false);
          expect(b.degraded).toBe(false);
          if (a.rounds !== b.rounds || a.scannedFragments !== b.scannedFragments) differingWork++;
          legs++;
        }
      }
    }
    expect(legs).toBe(8 * filters.length * 3);
    expect(differingWork).toBeGreaterThan(0); // the two policies really did different work
  });
});

describe("degraded legs return prefixes whose length may differ by policy", () => {
  /** Twelve documents of twenty fragments each, doc i's fragments at 0.01·i + 0.0001·j: the old first round (k = 30)
   * holds two documents; the current one (k = 240 = all of E) holds every one. */
  function crowded(): VecVault {
    const v = vault();
    for (let i = 0; i < 12; i++) v.add({ collection: "c", path: `d${String(i).padStart(2, "0")}.md`, vectors: Array.from({ length: 20 }, (_, j) => vecAt(0.01 * i + 0.0001 * j)) });
    v.add({ collection: "z", path: "z.md", vectors: [vecAt(0.0)] });
    return v;
  }

  it("deadline after the first hydration: the current first round holds all ten (finished late), the old one two", () => {
    const v = crowded();
    process.env.CLAWMEM_TEST_VEC_PHASE = "hydrate:1";
    process.env.CLAWMEM_TEST_VEC_PHASE_DELAY_MS = "600";
    const r5 = checked(v, Q, 10, { collections: ["c"] }, { deadline: dl(300) });
    expect(r5.degradedReason).toBe("deadline");
    expect(r5.results.length).toBe(10);
    setVecFirstRoundKForTests(oldPolicy);
    const old = checked(v, Q, 10, { collections: ["c"] }, { deadline: dl(300) });
    expect(old.degradedReason).toBe("deadline");
    expect(paths(old.results)).toEqual(["c/d00.md", "c/d01.md"]);
    expect(paths(r5.results).slice(0, 2)).toEqual(paths(old.results));
  });

  it("R_MAX: with later rounds capped at 2, the current policy stops at round-cap holding a prefix; a 6-hit first round completes", () => {
    const v = vault();
    for (let i = 0; i < 20; i++) v.add({ collection: "c", path: `d${String(i).padStart(2, "0")}.md`, vectors: [vecAt(0.01 * i), vecAt(0.01 * i + 0.0001)] });
    const r5 = checked(v, Q, 10, { collections: ["c"] }, { escalationCap: 2 }); // k₁ = min(…, 40, 2) = 2
    expect(r5.degradedReason).toBe("round-cap");
    expect(r5.rounds).toBe(VEC_R_MAX);
    expect(r5.results.length).toBe(VEC_R_MAX); // one document per round
    setVecFirstRoundKForTests(() => 6);        // three documents in round 1, then one per round
    const six = checked(v, Q, 10, { collections: ["c"] }, { escalationCap: 2 });
    expect(six.degraded).toBe(false);
    expect(six.results.length).toBe(10);
    expect(paths(six.results).slice(0, VEC_R_MAX)).toEqual(paths(r5.results));
  });
});
