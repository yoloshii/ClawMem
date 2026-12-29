import { describe, it, expect, afterEach } from "bun:test";

/**
 * Exact filtered vector search through the eligible-id prefilter
 * (option E): synthetic vaults, each case against the INDEPENDENT oracle in
 * tests/helpers/vec-e-fixture.ts, one snapshot per leg, and the deadline checkpoints
 * at the store API. The surface-level starvation cases (MCP, REST, CLI) that fail on the parent
 * tree live in vec-filtered-starvation.test.ts.
 */

import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { Database } from "bun:sqlite";
import {
  createStore,
  effectiveFilter,
  resetVecCapabilityForTests,
  searchVec,
  searchVecDetailed,
  searchVecDetailedWithVector,
  searchVecWithFaults,
  setVecPhaseHookForTests,
  vecCapability,
  vecFirstRoundK,
  VEC_E_ALLOWLIST,
  VEC_R_MAX,
  type Store,
  type VecSearchDetailedResult,
} from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { monoNow, deadlineAfter, duration } from "../../src/clock.ts";
import {
  DIM, MODEL, VecVault, cosineDistance, expectTieEquivalent, mulberry32, oracleRanking, randomUnit, vecAt,
  type OracleFilter, type Ranked,
} from "../helpers/vec-e-fixture.ts";

const Q = vecAt(0);
const qv = { embedding: Q, endpointModel: MODEL };
const paths = (r: { displayPath: string }[]) => r.map(x => x.displayPath);
const dl = (ms: number) => deadlineAfter(monoNow(), duration(ms));

function vault(): VecVault {
  return new VecVault(createStore(":memory:"));
}

/** Runs the leg and checks it against the oracle; returns the envelope for further assertions. */
function exact(v: VecVault, limit: number, filter: OracleFilter, extra: { escalationCap?: number } = {}): VecSearchDetailedResult {
  const det = searchVecDetailedWithVector(v.store.db, qv, limit, { ...filter, ...extra });
  const full = oracleRanking(v, Q, filter);
  const want = full.slice(0, limit);
  const err = expectTieEquivalent(det.results, det.degradedReason === "round-cap" ? want.slice(0, det.results.length) : want, full);
  if (err) throw new Error(`not exact: ${err}`);
  expect(det.invariantDrops ?? 0).toBe(0); // E and hydration share one predicate and one snapshot
  return det;
}

const savedEnv = { ...process.env };
afterEach(() => {
  setVecPhaseHookForTests(null);
  setDefaultLlamaCpp(null);
  for (const k of ["CLAWMEM_TEST_VEC_VERSION", "CLAWMEM_TEST_VEC_SELFCHECK_FAIL", "CLAWMEM_TEST_VEC_PHASE", "CLAWMEM_TEST_VEC_PHASE_DELAY_MS"]) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
  resetVecCapabilityForTests();
});

/** A dense collection near the query and a small one far from it — the shape that starved the small one. */
function smallFarFromDense(v: VecVault, bulkDocs = 200): void {
  for (let i = 0; i < bulkDocs; i++) v.add({ collection: "bulk", path: `b${i}.md`, vectors: [vecAt(0.001 * i), vecAt(0.001 * i + 0.0003), vecAt(0.001 * i + 0.0006)] });
  for (let j = 0; j < 5; j++) v.add({ collection: "tiny", path: `t${j}.md`, vectors: [vecAt(1.0 + 0.05 * j)] });
}

describe("effectiveFilter", () => {
  it("counts a non-empty collections list, a truthy collectionId, or a date window — nothing else", () => {
    expect(effectiveFilter({})).toBe(false);
    expect(effectiveFilter({ collections: [] })).toBe(false);
    expect(effectiveFilter({ collectionId: 0 })).toBe(false);
    expect(effectiveFilter({ collections: [], collectionId: 0 })).toBe(false);
    expect(effectiveFilter({ collections: ["a"] })).toBe(true);
    expect(effectiveFilter({ collectionId: 7 })).toBe(true);
    expect(effectiveFilter({ dateRange: { start: "2026-01-01", end: "2026-02-01" } })).toBe(true);
  });
});

describe("positive filters run E exactly", () => {
  it("a small collection far from a dense large one fills `limit` exactly", () => {
    const v = vault();
    smallFarFromDense(v);
    const det = exact(v, 3, { collections: ["tiny"] });
    expect(paths(det.results)).toEqual(["tiny/t0.md", "tiny/t1.md", "tiny/t2.md"]);
    expect(det.degraded).toBe(false);
    expect(det.rounds).toBe(1);
    expect(det.invariantDrops).toBe(0);
  });

  it("documents owning > 4096 fragments nearer than everything else → removal rounds fill `limit`", () => {
    const v = vault();
    const N = 4500;
    // Precondition: after round 1 takes k₁ of huge.md's fragments, more than a full round (4,096) of them must
    // remain. Otherwise round 2 scans the rest anyway, and a rule that drops only the hit ids instead of every id
    // of a hit hash passes too: a deliberate breakage did, with 4,200 fragments under today's k₁. Computed
    // from vecFirstRoundK, so a change to the first-round rule fails here instead of silently losing the case.
    const k1 = vecFirstRoundK("positive", 3, N + 5, 4096);
    expect(N - k1).toBeGreaterThan(4096);
    const huge = Array.from({ length: N }, (_, i) => vecAt(0.0001 * i));
    v.add({ collection: "deep", path: "huge.md", vectors: huge });
    for (let j = 0; j < 5; j++) v.add({ collection: "deep", path: `o${j}.md`, vectors: [vecAt(0.5 + 0.01 * j)] });
    v.add({ collection: "other", path: "x.md", vectors: [vecAt(0.00005)] });
    const det = exact(v, 3, { collections: ["deep"] });
    expect(paths(det.results)).toEqual(["deep/huge.md", "deep/o0.md", "deep/o1.md"]);
    expect(det.rounds).toBe(2); // round 1 (k₁ = 177) is all huge.md; its 4,500 ids leave E together, so round 2 reaches o0..o4
  });

  it("R_MAX reached → `round-cap`, holding the exact prefix found so far", () => {
    const v = vault();
    for (let i = 0; i < 20; i++) v.add({ collection: "c", path: `d${String(i).padStart(2, "0")}.md`, vectors: [vecAt(0.01 * i), vecAt(0.01 * i + 0.0001)] });
    // k = 2 per round (escalationCap): each round's two hits are one document's two fragments.
    const det = exact(v, 10, { collections: ["c"] }, { escalationCap: 2 });
    expect(det.degraded).toBe(true);
    expect(det.degradedReason).toBe("round-cap");
    expect(det.rounds).toBe(VEC_R_MAX);
    expect(det.results.length).toBe(VEC_R_MAX);
  });

  it("empty E → [] with no MATCH issued", () => {
    const v = vault();
    smallFarFromDense(v, 10);
    const phases: string[] = [];
    setVecPhaseHookForTests(p => phases.push(p));
    const det = searchVecDetailedWithVector(v.store.db, qv, 5, { collections: ["nonexistent"] });
    expect(det.results).toEqual([]);
    expect(det.degraded).toBe(false);
    expect(det.rounds).toBe(0);
    expect(phases.some(p => p.startsWith("match:"))).toBe(false);
  });

  it("one eligible vector → that document (a one-id list, never the `IN (?)` trap)", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    v.add({ collection: "solo", path: "only.md", vectors: [vecAt(2.0)] });
    const det = exact(v, 5, { collections: ["solo"] });
    expect(paths(det.results)).toEqual(["solo/only.md"]);
  });

  it("date windows: authored_at when known, modified_at otherwise", () => {
    const v = vault();
    smallFarFromDense(v, 50);
    for (let m = 1; m <= 6; m++) {
      v.add({ collection: "dated", path: `a${m}.md`, vectors: [vecAt(0.3 + 0.01 * m)], authoredAt: `2026-0${m}-15T00:00:00.000Z`, modifiedAt: "2026-09-01T00:00:00.000Z" });
      v.add({ collection: "dated", path: `m${m}.md`, vectors: [vecAt(0.305 + 0.01 * m)], modifiedAt: `2026-0${m}-10T00:00:00.000Z` });
    }
    const dateRange = { start: "2026-03-01T00:00:00.000Z", end: "2026-05-31T23:59:59.999Z" };
    const det = exact(v, 10, { dateRange });
    expect(paths(det.results).sort()).toEqual(["dated/a3.md", "dated/a4.md", "dated/a5.md", "dated/m3.md", "dated/m4.md", "dated/m5.md"]);
    exact(v, 2, { dateRange, collections: ["dated"] });
  });

  it("observationsOnly: only `observations/` documents with an observation type", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    v.add({ collection: "_clawmem", path: "observations/a.md", vectors: [vecAt(0.6)], observationType: "decision" });
    v.add({ collection: "_clawmem", path: "observations/b.md", vectors: [vecAt(0.01)] });
    v.add({ collection: "_clawmem", path: "handoffs/c.md", vectors: [vecAt(0.02)], observationType: "decision" });
    v.add({ collection: "_clawmem", path: "observations/d.md", vectors: [vecAt(0.7)], observationType: "bugfix" });
    const det = exact(v, 5, { collections: ["_clawmem"], observationsOnly: true });
    expect(paths(det.results)).toEqual(["_clawmem/observations/a.md", "_clawmem/observations/d.md"]);
  });

  it("multi-collection hashes (aliases): scoped to one alias, or both at one distance ordered by filepath", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    const h = v.add({ collection: "a", path: "x.md", vectors: [vecAt(0.4), vecAt(0.41)] });
    v.add({ collection: "b", path: "y.md", aliasOfHash: h });
    v.add({ collection: "a", path: "z.md", vectors: [vecAt(0.45)] });
    expect(paths(exact(v, 5, { collections: ["a"] }).results)).toEqual(["a/x.md", "a/z.md"]);
    const both = exact(v, 5, { collections: ["a", "b"] });
    expect(paths(both.results)).toEqual(["a/x.md", "b/y.md", "a/z.md"]);
    expect(both.results[0]!.score).toBe(both.results[1]!.score);
  });

  it("collectionId: falsy is ignored, truthy filters, collections take precedence", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    v.add({ collection: "7", path: "seven.md", vectors: [vecAt(0.9)] });
    expect(paths(exact(v, 3, { collectionId: 7 }).results)).toEqual(["7/seven.md"]);
    expect(paths(exact(v, 2, { collections: ["tiny"], collectionId: 7 }).results)).toEqual(["tiny/t0.md", "tiny/t1.md"]);
    // collectionId 0 is no filter at all: today's unfiltered single round (no `rounds` field).
    const unf = searchVecDetailedWithVector(v.store.db, qv, 3, { collectionId: 0 });
    expect(unf.rounds).toBeUndefined();
    expect(paths(unf.results)).toEqual(paths(searchVecDetailedWithVector(v.store.db, qv, 3, {}).results));
  });

  it("the legacy pre-compaction artifact and invalidated or inactive documents never enter E", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    const LEGACY = `# Pre-Compaction State\n\n_Extracted 2026-09-01T10:00:00 before auto-compaction. This is authoritative._\n\nold state\n`;
    v.add({ collection: "mem", path: "p/precompact-state.md", body: LEGACY, vectors: [vecAt(0.001)] });
    v.add({ collection: "mem", path: "q/precompact-state.md", body: "a real note that happens to share the name", vectors: [vecAt(0.002)] });
    v.add({ collection: "mem", path: "gone.md", vectors: [vecAt(0.003)], invalidated: true });
    v.add({ collection: "mem", path: "off.md", vectors: [vecAt(0.004)], inactive: true });
    v.add({ collection: "mem", path: "kept.md", vectors: [vecAt(0.5)] });
    expect(paths(exact(v, 5, { collections: ["mem"] }).results)).toEqual(["mem/q/precompact-state.md", "mem/kept.md"]);
  });
});

describe("hydration plan", () => {
  it("a vault without idx_documents_hash (a read-only open of an older vault) still runs E exactly", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    v.store.db.exec("DROP INDEX idx_documents_hash");
    expect(paths(exact(v, 3, { collections: ["tiny"] }).results)).toEqual(["tiny/t0.md", "tiny/t1.md", "tiny/t2.md"]);
  });
});

describe("tie rules", () => {
  it("ties crossing k: the result is tie-equivalent to the oracle", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    v.add({ collection: "tie", path: "near0.md", vectors: [vecAt(0.1)] });
    v.add({ collection: "tie", path: "near1.md", vectors: [vecAt(0.15)] });
    for (let i = 0; i < 6; i++) v.add({ collection: "tie", path: `t${i}.md`, vectors: [vecAt(0.2)] });
    exact(v, 4, { collections: ["tie"] }, { escalationCap: 3 }); // k = 3 cuts inside the six-way tie
    exact(v, 4, { collections: ["tie"] });
    // Within one round, equal distances order by filepath.
    expect(paths(searchVecDetailedWithVector(v.store.db, qv, 8, { collections: ["tie"] }).results))
      .toEqual(["tie/near0.md", "tie/near1.md", "tie/t0.md", "tie/t1.md", "tie/t2.md", "tie/t3.md", "tie/t4.md", "tie/t5.md"]);
  });

  it("tied fragments with different seq: the lowest seq among the returned hits wins", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    // sqlite-vec returns equal distances newest-inserted first, so seq 2 (inserted after seq 1) comes
    // back FIRST: a first-encountered rule would keep seq 2; the lowest-seq rule keeps seq 1.
    const h = v.add({ collection: "f", path: "d.md", vectors: [vecAt(0.3), vecAt(0.1), vecAt(0.1)], insertOrder: [0, 1, 2] });
    const raw = v.store.db.prepare(`SELECT hash_seq FROM vectors_vec WHERE embedding MATCH ? AND k = 3 AND hash_seq IN (SELECT value FROM json_each(?))`)
      .all(Q, JSON.stringify([`${h}_0`, `${h}_1`, `${h}_2`])) as { hash_seq: string }[];
    expect(raw.map(r => r.hash_seq)).toEqual([`${h}_2`, `${h}_1`, `${h}_0`]); // the precondition the test relies on
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["f"] });
    expect(paths(det.results)).toEqual(["f/d.md"]);
    expect(det.results[0]!.chunkPos).toBe(100); // seq 1 (pos 100), not seq 2
    expect(det.results[0]!.fragmentLabel).toBe("frag-1");
  });

  it("a tied best fragment cut at k is never inspected: the returned one sets the metadata", () => {
    const v = vault();
    smallFarFromDense(v, 30);
    v.add({ collection: "g", path: "n.md", vectors: [vecAt(0.05)] });
    const h = v.add({ collection: "g", path: "d.md", vectors: [vecAt(0.1), vecAt(0.7), vecAt(0.7), vecAt(0.1)] });
    // k = 2 (escalationCap): n.md plus ONE of d.md's tied seq 0 / seq 3 — sqlite-vec picks which.
    const ids = JSON.stringify([`${h}_0`, `${h}_1`, `${h}_2`, `${h}_3`, `${v.hashByPath.get("g/n.md")}_0`]);
    const hits = v.store.db.prepare(`SELECT hash_seq FROM vectors_vec WHERE embedding MATCH ? AND k = 2 AND hash_seq IN (SELECT value FROM json_each(?))`)
      .all(Q, ids) as { hash_seq: string }[];
    // The raw KNN at k = 2 returns n.md and exactly one of the tied pair.
    expect(hits.filter(x => x.hash_seq.startsWith(h)).length).toBe(1);
    const det = searchVecDetailedWithVector(v.store.db, qv, 2, { collections: ["g"], escalationCap: 2 });
    expect(paths(det.results)).toEqual(["g/n.md", "g/d.md"]);
    expect([0, 300]).toContain(det.results[1]!.chunkPos!); // one of the tied best fragments, whichever came back
    expect(det.results[1]!.score).toBeCloseTo(1 - cosineDistance(Q, vecAt(0.1)), 6);
    expect(det.rounds).toBe(1); // filled in round 1: d.md's other tied fragment is never inspected
  });
});

describe("the tie checker itself", () => {
  // A three-way tie at 0.2 cut at limit 3. An earlier checker skipped member identity in the run touching the
  // end of the list, so each wrong result below passed it.
  const r = (displayPath: string, distance: number): Ranked => ({ displayPath, distance, seq: 0 });
  const full = [r("c/a.md", 0.1), r("c/b.md", 0.2), r("c/c.md", 0.2), r("c/d.md", 0.2), r("c/e.md", 0.3)];
  const want = full.slice(0, 3);
  const got = (...docs: [string, number][]) => docs.map(([displayPath, d]) => ({ displayPath, score: 1 - d }));

  it("accepts any members of the tied group cut at the limit", () => {
    expect(expectTieEquivalent(got(["c/a.md", 0.1], ["c/b.md", 0.2], ["c/c.md", 0.2]), want, full)).toBeNull();
    expect(expectTieEquivalent(got(["c/a.md", 0.1], ["c/d.md", 0.2], ["c/c.md", 0.2]), want, full)).toBeNull();
  });

  it("rejects an ineligible document at the tied distance", () => {
    expect(expectTieEquivalent(got(["c/a.md", 0.1], ["c/b.md", 0.2], ["x/stray.md", 0.2]), want, full)).toContain("not in the eligible ranking");
  });

  it("rejects an eligible document reported at a distance that is not its own", () => {
    expect(expectTieEquivalent(got(["c/a.md", 0.1], ["c/b.md", 0.2], ["c/e.md", 0.2]), want, full)).toContain("its best distance");
  });

  it("rejects a document returned twice", () => {
    expect(expectTieEquivalent(got(["c/a.md", 0.1], ["c/b.md", 0.2], ["c/b.md", 0.2]), want, full)).toContain("returned twice");
  });

  it("rejects a non-finite score", () => {
    expect(expectTieEquivalent(got(["c/a.md", 0.1], ["c/b.md", 0.2], ["c/c.md", NaN]), want, full)).toContain("not finite");
  });
});

describe("exclusion-only legs", () => {
  it("round 1 fills → today's result, field for field (no added fields)", () => {
    const v = vault();
    for (let i = 0; i < 5; i++) v.add({ collection: "user", path: `u${i}.md`, vectors: [vecAt(0.01 * i)] });
    for (let i = 0; i < 40; i++) v.add({ collection: "_clawmem", path: `obs/i${i}.md`, vectors: [vecAt(0.5 + 0.001 * i)] });
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["_clawmem"] });
    expect(Object.keys(det)).toEqual(["results", "degraded", "degradedReason", "scannedFragments", "excludedDocsSeen", "vectorFaults"]);
    expect(det.vectorFaults).toBe(0);
    expect(paths(det.results)).toEqual(["user/u0.md", "user/u1.md", "user/u2.md"]);
  });

  it("round 1 underfills → E over the exclusion's eligible set fills exactly", () => {
    const v = vault();
    for (let i = 0; i < 40; i++) v.add({ collection: "_clawmem", path: `obs/i${i}.md`, vectors: [vecAt(0.001 * i)] });
    for (let i = 0; i < 6; i++) v.add({ collection: "user", path: `u${i}.md`, vectors: [vecAt(0.8 + 0.01 * i)] });
    const det = exact(v, 4, { excludeCollections: ["_clawmem"] });
    expect(det.rounds).toBe(2);
    expect(det.excludedDocsSeen).toBe(12); // round 1 (k = 12) saw twelve internal documents
  });

  it("round 1 partially fills → its documents stay, E continues after them", () => {
    const v = vault();
    v.add({ collection: "user", path: "first.md", vectors: [vecAt(0.0001)] });
    for (let i = 0; i < 40; i++) v.add({ collection: "_clawmem", path: `obs/i${i}.md`, vectors: [vecAt(0.001 + 0.001 * i)] });
    for (let i = 0; i < 6; i++) v.add({ collection: "user", path: `u${i}.md`, vectors: [vecAt(0.8 + 0.01 * i)] });
    const det = exact(v, 4, { excludeCollections: ["_clawmem"] });
    expect(paths(det.results)).toEqual(["user/first.md", "user/u0.md", "user/u1.md", "user/u2.md"]);
  });

  it("R_MAX counts the global first round", () => {
    const v = vault();
    for (let i = 0; i < 10; i++) v.add({ collection: "_clawmem", path: `obs/i${i}.md`, vectors: [vecAt(0.0001 * i)] });
    for (let i = 0; i < 20; i++) v.add({ collection: "user", path: `u${String(i).padStart(2, "0")}.md`, vectors: [vecAt(0.1 + 0.01 * i), vecAt(0.1 + 0.01 * i + 0.0001)] });
    const det = exact(v, 10, { excludeCollections: ["_clawmem"] }, { escalationCap: 2 });
    expect(det.degradedReason).toBe("round-cap");
    expect(det.rounds).toBe(VEC_R_MAX);
    expect(det.results.length).toBe(VEC_R_MAX - 1); // seven E rounds, one document each
  });
});

describe("random geometry against the oracle (mulberry32)", () => {
  it("every filter shape, with and without forced removal rounds, is exact up to ties", () => {
    const rand = mulberry32(70_2);
    const v = vault();
    const sizes: [string, number][] = [["big", 200], ["mid", 60], ["small", 25], ["tiny", 10], ["_clawmem", 120]];
    for (const [col, n] of sizes) {
      for (let i = 0; i < n; i++) {
        const frags = 1 + Math.floor(rand() * 6);
        const month = 1 + Math.floor(rand() * 9);
        v.add({
          collection: col,
          path: col === "_clawmem" && i % 3 === 0 ? `observations/o${i}.md` : `d${i}.md`,
          vectors: Array.from({ length: frags }, () => randomUnit(rand)),
          authoredAt: rand() < 0.5 ? `2026-0${month}-0${1 + Math.floor(rand() * 8)}T00:00:00.000Z` : undefined,
          modifiedAt: `2026-0${month}-11T00:00:00.000Z`,
          observationType: col === "_clawmem" && i % 3 === 0 ? "decision" : undefined,
        });
      }
    }
    const filters: OracleFilter[] = [
      { collections: ["tiny"] }, { collections: ["small"] }, { collections: ["mid", "tiny"] },
      { collections: ["big"], excludeCollections: ["_clawmem"] },
      { dateRange: { start: "2026-03-01T00:00:00.000Z", end: "2026-05-31T00:00:00.000Z" } },
      { dateRange: { start: "2026-02-01T00:00:00.000Z", end: "2026-08-31T00:00:00.000Z" }, collections: ["small", "mid"] },
      { collections: ["_clawmem"], observationsOnly: true },
      { excludeCollections: ["_clawmem"] }, { excludeCollections: ["big", "_clawmem"] },
    ];
    let checked = 0;
    for (let qi = 0; qi < 12; qi++) {
      const q = randomUnit(rand);
      for (const f of filters) {
        for (const cap of [undefined, 5]) {
          for (const limit of [3, 10]) {
            const det = searchVecDetailedWithVector(v.store.db, { embedding: q, endpointModel: MODEL }, limit, { ...f, escalationCap: cap });
            const full = oracleRanking(v, q, f);
            const want = full.slice(0, limit);
            const err = expectTieEquivalent(det.results, det.degradedReason === "round-cap" ? want.slice(0, det.results.length) : want, full);
            if (err) throw new Error(`query ${qi} filter ${JSON.stringify(f)} cap ${cap} limit ${limit}: ${err}`);
            expect(det.invariantDrops ?? 0).toBe(0);
            checked++;
          }
        }
      }
    }
    expect(checked).toBe(12 * filters.length * 2 * 2);
  });
});

describe("the capability gate", () => {
  it("the installed build is allowlisted and passes the self-check", () => {
    resetVecCapabilityForTests();
    const store = createStore(":memory:");
    const cap = vecCapability(store.db);
    expect(cap.ok).toBe(true);
    expect(VEC_E_ALLOWLIST).toContain(cap.version!);
  });

  for (const stub of [{ name: "an unknown vec_version()", env: { CLAWMEM_TEST_VEC_VERSION: "v0.1.99" } }, { name: "a failing self-check", env: { CLAWMEM_TEST_VEC_SELFCHECK_FAIL: "1" } }]) {
    it(`${stub.name} → today's path, marked \`vec-capability\` where E would have run`, () => {
      Object.assign(process.env, stub.env);
      resetVecCapabilityForTests();
      const v = vault();
      expect(vecCapability(v.store.db).ok).toBe(false);
      smallFarFromDense(v);
      // Positive filter: today's single unescalated round — starved here — always marked.
      const pos = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["tiny"] });
      expect(pos.degraded).toBe(true);
      expect(pos.degradedReason).toBe("vec-capability");
      expect(pos.results).toEqual([]);
      // Exclusion-only that today's escalation fills, or that covers the whole table: today's result, exact here,
      // and still marked — the verified path did not run.
      const filled = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["tiny"] });
      expect(filled.degraded).toBe(true);
      expect(filled.degradedReason).toBe("vec-capability");
      expect(paths(filled.results)).toEqual(["bulk/b0.md", "bulk/b1.md", "bulk/b2.md"]);
      const exhausted = searchVecDetailedWithVector(v.store.db, qv, 10, { excludeCollections: ["bulk"] });
      expect(exhausted.degraded).toBe(true);
      expect(exhausted.degradedReason).toBe("vec-capability");
      expect(paths(exhausted.results)).toEqual(["tiny/t0.md", "tiny/t1.md", "tiny/t2.md", "tiny/t3.md", "tiny/t4.md"]);
      // Exclusion-only starved by the cap: marked.
      const starved = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["bulk"], escalationCap: 30 });
      expect(starved.degraded).toBe(true);
      expect(starved.degradedReason).toBe("vec-capability");
    });
  }

  it("the first filtered fallback warns once even when it fills, and later ones stay quiet", () => {
    process.env.CLAWMEM_TEST_VEC_VERSION = "v0.1.99";
    resetVecCapabilityForTests();
    const v = vault();
    smallFarFromDense(v);
    const lines: string[] = [];
    const warnings = () => lines.filter(l => l.includes("(degraded: vec-capability)")).length;
    const orig = console.error;
    console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    try {
      const filled = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["tiny"] });
      expect(paths(filled.results)).toEqual(["bulk/b0.md", "bulk/b1.md", "bulk/b2.md"]);
      expect(warnings()).toBe(1); // the filled leg itself warned
      searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["tiny"] });
      searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["tiny"] });
    } finally {
      console.error = orig;
    }
    expect(warnings()).toBe(1);
  });
});

describe("searchVec and searchVecWithFaults", () => {
  function fakeEmbedder(): void {
    setDefaultLlamaCpp({ embed: async () => ({ embedding: Array.from(Q), model: MODEL }) } as any);
  }

  it("searchVec with filters returns the core's results", async () => {
    fakeEmbedder();
    const v = vault();
    smallFarFromDense(v);
    const viaArray = await searchVec(v.store.db, "q", MODEL, 3, undefined, ["tiny"]);
    const viaCore = await searchVecDetailed(v.store.db, "q", MODEL, 3, { collections: ["tiny"] });
    expect(viaArray).toEqual(viaCore.results);
    expect(paths(viaArray)).toEqual(["tiny/t0.md", "tiny/t1.md", "tiny/t2.md"]);
  });

  it("searchVecWithFaults: unfiltered = searchVec's own unfiltered results, no reason; filtered = the core's results and reason", async () => {
    fakeEmbedder();
    const v = vault();
    smallFarFromDense(v);
    const unf = await searchVecWithFaults(v.store.db, "q", MODEL, 4, 0, []);
    expect(unf.results).toEqual(await searchVec(v.store.db, "q", MODEL, 4));
    expect(unf).toEqual({ results: unf.results, vectorFaults: 0 });
    const f = await searchVecWithFaults(v.store.db, "q", MODEL, 3, undefined, ["tiny"]);
    expect(f).toEqual({ results: f.results, vectorFaults: 0 });
    expect(paths(f.results)).toEqual(["tiny/t0.md", "tiny/t1.md", "tiny/t2.md"]);
    expect(f.results).toEqual((await searchVecDetailed(v.store.db, "q", MODEL, 3, { collections: ["tiny"] })).results);
  });
});

describe("one snapshot per leg", () => {
  it("a commit by another connection between eligibility and hydration does not change the leg; the next leg sees it", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawmem-702-snap-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const v = new VecVault(createStore(dbPath));
      smallFarFromDense(v, 20);
      let committed = false;
      setVecPhaseHookForTests(phase => {
        if (phase !== "eligibility" || committed) return;
        const other = new Database(dbPath);
        other.exec("PRAGMA busy_timeout = 2000");
        other.prepare(`UPDATE documents SET invalidated_at = ? WHERE collection = 'tiny' AND path = 't0.md'`).run(new Date().toISOString());
        other.close();
        committed = true;
      });
      const during = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["tiny"] });
      expect(committed).toBe(true);
      expect(paths(during.results)).toEqual(["tiny/t0.md", "tiny/t1.md", "tiny/t2.md"]);
      expect(during.invariantDrops).toBe(0);
      setVecPhaseHookForTests(null);
      const after = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["tiny"] });
      expect(paths(after.results)).toEqual(["tiny/t1.md", "tiny/t2.md", "tiny/t3.md"]);
      v.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a commit before the leg's first read is in its row count too: round 1's whole-table test sees the same table", () => {
    const dir = mkdtempSync(join(tmpdir(), "clawmem-702-count-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const v = new VecVault(createStore(dbPath));
      v.add({ collection: "_clawmem", path: "obs/a.md", vectors: [vecAt(0.001)] });
      v.add({ collection: "_clawmem", path: "obs/b.md", vectors: [vecAt(0.002)] });
      v.add({ collection: "user", path: "near.md", vectors: [vecAt(0.003)] });
      let inserted = false;
      setVecPhaseHookForTests(phase => {
        if (phase !== "begin" || inserted) return;
        const other = new VecVault(createStore(dbPath));
        for (let i = 1; i <= 3; i++) other.add({ collection: "_clawmem", path: `obs/new${i}.md`, vectors: [vecAt(0.0001 * i)] });
        other.store.close();
        inserted = true;
      });
      // The leg reads six rows: limit 3 → k = min(9, 6) = 6, the whole table, user/near.md included. A count taken
      // before the transaction (three rows) gives k = 3: the three new internal rows only, and "k ≥ rows" then ends
      // the leg as if the table were exhausted, with nothing.
      const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["_clawmem"] });
      expect(inserted).toBe(true);
      expect(paths(det.results)).toEqual(["user/near.md"]);
      expect(det.degraded).toBe(false);
      expect(det.scannedFragments).toBe(6);
      expect(det.excludedDocsSeen).toBe(5);
      v.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the capability fallback is one snapshot too: a commit after its MATCH does not change the leg", () => {
    process.env.CLAWMEM_TEST_VEC_VERSION = "v0.1.99";
    resetVecCapabilityForTests();
    const dir = mkdtempSync(join(tmpdir(), "clawmem-702-capsnap-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const v = new VecVault(createStore(dbPath));
      expect(vecCapability(v.store.db).ok).toBe(false);
      for (let j = 0; j < 5; j++) v.add({ collection: "tiny", path: `t${j}.md`, vectors: [vecAt(0.001 * j)] });
      for (let i = 0; i < 20; i++) v.add({ collection: "bulk", path: `b${i}.md`, vectors: [vecAt(0.5 + 0.001 * i)] });
      let committed = false;
      setVecPhaseHookForTests(phase => {
        if (phase !== "match:1" || committed) return;
        const other = new Database(dbPath);
        other.exec("PRAGMA busy_timeout = 2000");
        other.prepare(`UPDATE documents SET invalidated_at = ? WHERE collection = 'tiny' AND path = 't0.md'`).run(new Date().toISOString());
        other.close();
        committed = true;
      });
      const during = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["tiny"] });
      expect(committed).toBe(true);
      expect(paths(during.results)).toEqual(["tiny/t0.md", "tiny/t1.md", "tiny/t2.md"]);
      expect(during.degradedReason).toBe("vec-capability");
      setVecPhaseHookForTests(null);
      const after = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["tiny"] });
      expect(paths(after.results)).toEqual(["tiny/t1.md", "tiny/t2.md", "tiny/t3.md"]);
      v.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("deadline checkpoints (store API)", () => {
  /** A leg needing several rounds: k = 2 per round, one document per round. */
  function multiRound(): VecVault {
    const v = vault();
    for (let i = 0; i < 12; i++) v.add({ collection: "c", path: `d${String(i).padStart(2, "0")}.md`, vectors: [vecAt(0.01 * i), vecAt(0.01 * i + 0.0001)] });
    v.add({ collection: "z", path: "z.md", vectors: [vecAt(0.0)] });
    return v;
  }
  const slowAt = (phase: string) => { process.env.CLAWMEM_TEST_VEC_PHASE = phase; process.env.CLAWMEM_TEST_VEC_PHASE_DELAY_MS = "600"; };

  it("expired before eligibility → [] marked deadline, no round", () => {
    const v = multiRound();
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["c"], escalationCap: 2, deadline: dl(0) });
    expect(det.results).toEqual([]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(0);
  });

  it("expiry during eligibility → [] marked deadline, no round", () => {
    const v = multiRound();
    slowAt("eligibility");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["c"], escalationCap: 2, deadline: dl(300) });
    expect(det.results).toEqual([]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(0);
  });

  it("expiry after a MATCH → that round's hits are not hydrated", () => {
    const v = multiRound();
    slowAt("match:1");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["c"], escalationCap: 2, deadline: dl(300) });
    expect(det.results).toEqual([]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(1);
  });

  it("expiry between rounds → the documents held so far, marked deadline", () => {
    const v = multiRound();
    slowAt("hydrate:2");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["c"], escalationCap: 2, deadline: dl(300) });
    expect(paths(det.results)).toEqual(["c/d00.md", "c/d01.md"]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(2);
  });

  it("expiry during the final hydration → every held document, marked deadline", () => {
    const v = multiRound();
    slowAt("final");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { collections: ["c"], escalationCap: 2, deadline: dl(300) });
    expect(paths(det.results)).toEqual(["c/d00.md", "c/d01.md", "c/d02.md"]);
    expect(det.degradedReason).toBe("deadline");
  });

  /** Round 1 (k = 9) underfills: user/near.md is the only allowed document among its hits. */
  function exclusionUnderfilled(): VecVault {
    const v = vault();
    for (let i = 0; i < 30; i++) v.add({ collection: "_clawmem", path: `obs/i${i}.md`, vectors: [vecAt(0.001 * i)] });
    v.add({ collection: "user", path: "near.md", vectors: [vecAt(0.0005)] });
    for (let i = 0; i < 6; i++) v.add({ collection: "user", path: `u${i}.md`, vectors: [vecAt(0.8 + 0.01 * i)] });
    return v;
  }

  it("exclusion-only: expired before the transaction → [] marked deadline, no round", () => {
    const v = exclusionUnderfilled();
    const phases: string[] = [];
    setVecPhaseHookForTests(p => phases.push(p));
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["_clawmem"], deadline: dl(0) });
    expect(det.results).toEqual([]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(0);
    expect(phases).toEqual([]); // the leg's transaction never opened
  });

  it("exclusion-only: expiry after round 1's MATCH → its hits are not hydrated", () => {
    const v = exclusionUnderfilled();
    slowAt("match:1");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["_clawmem"], deadline: dl(300) });
    expect(det.results).toEqual([]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(1);
  });

  it("exclusion-only: expiry during an underfilled round 1's hydration → round 1's documents, marked deadline", () => {
    const v = exclusionUnderfilled();
    slowAt("hydrate:1");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["_clawmem"], deadline: dl(300) });
    expect(paths(det.results)).toEqual(["user/near.md"]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(1);
  });

  it("exclusion-only: round 1 fills but finishes late → today's documents, marked deadline", () => {
    const v = vault();
    for (let i = 0; i < 5; i++) v.add({ collection: "user", path: `u${i}.md`, vectors: [vecAt(0.01 * i)] });
    for (let i = 0; i < 40; i++) v.add({ collection: "_clawmem", path: `obs/i${i}.md`, vectors: [vecAt(0.5 + 0.001 * i)] });
    slowAt("hydrate:1");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["_clawmem"], deadline: dl(300) });
    expect(paths(det.results)).toEqual(["user/u0.md", "user/u1.md", "user/u2.md"]);
    expect(det.degraded).toBe(true);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(1);
  });

  // The capability fallback (today's escalating scan) keeps the deadline checkpoints too.
  const stubCapability = () => { process.env.CLAWMEM_TEST_VEC_VERSION = "v0.1.99"; resetVecCapabilityForTests(); };

  it("capability fallback: expiry after round 1's MATCH → [] marked deadline, its hits never hydrated", () => {
    stubCapability();
    const v = vault();
    smallFarFromDense(v);
    slowAt("match:1");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["tiny"], deadline: dl(300) });
    expect(det.results).toEqual([]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(1);
    expect(det.scannedFragments).toBe(9); // round 1's MATCH (k = 9) ran; its hits count though never hydrated
  });

  it("capability fallback: expiry after round 2's MATCH → round 1's documents, marked deadline", () => {
    stubCapability();
    const v = vault();
    smallFarFromDense(v);
    v.add({ collection: "user", path: "near.md", vectors: [vecAt(0.00005)] });
    // Excluding `bulk`: round 1 (k = 9) holds only user/near.md, so round 2 (k = 27) runs; its MATCH is where it ends.
    slowAt("match:2");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["bulk"], deadline: dl(300) });
    expect(paths(det.results)).toEqual(["user/near.md"]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(2);
    expect(det.scannedFragments).toBe(27); // round 2's MATCH (k = 27), as the last MATCH counts on today's path
  });

  it("capability fallback: a leg that fills but finishes late → its documents, marked deadline (not vec-capability)", () => {
    stubCapability();
    const v = vault();
    smallFarFromDense(v);
    slowAt("hydrate:1");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["tiny"], deadline: dl(300) });
    expect(paths(det.results)).toEqual(["bulk/b0.md", "bulk/b1.md", "bulk/b2.md"]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(1);
  });

  it("exclusion-only: expiry during eligibility (after an underfilled round 1) → round 1's documents, marked deadline", () => {
    const v = vault();
    for (let i = 0; i < 30; i++) v.add({ collection: "_clawmem", path: `obs/i${i}.md`, vectors: [vecAt(0.001 * i)] });
    v.add({ collection: "user", path: "near.md", vectors: [vecAt(0.0005)] });
    for (let i = 0; i < 6; i++) v.add({ collection: "user", path: `u${i}.md`, vectors: [vecAt(0.8 + 0.01 * i)] });
    slowAt("eligibility");
    const det = searchVecDetailedWithVector(v.store.db, qv, 3, { excludeCollections: ["_clawmem"], deadline: dl(300) });
    expect(paths(det.results)).toEqual(["user/near.md"]);
    expect(det.degradedReason).toBe("deadline");
    expect(det.rounds).toBe(1); // the global round only: no E round ran
  });

  it("searchVecDetailed: deadline gone after the embed → [] marked deadline when filtered, today's unmarked [] when not", async () => {
    setDefaultLlamaCpp({ embed: async () => { await Bun.sleep(30); return { embedding: Array.from(Q), model: MODEL }; } } as any);
    const v = multiRound();
    const f = await searchVecDetailed(v.store.db, "q", MODEL, 3, { collections: ["c"], deadline: dl(10) });
    expect(f.results).toEqual([]);
    expect(f.degradedReason).toBe("deadline");
    const u = await searchVecDetailed(v.store.db, "q", MODEL, 3, { deadline: dl(10) });
    expect(u).toEqual({ results: [], degraded: false, scannedFragments: 0, excludedDocsSeen: 0, vectorFaults: 0 });
  });
});
