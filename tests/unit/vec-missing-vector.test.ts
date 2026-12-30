import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";

/**
 * A fragment whose metadata row (`content_vectors`) has no vector row (`vectors_vec`), which `clawmem doctor`
 * reports. The eligible ids of a filtered search come from the metadata, and sqlite-vec answers with no rows when its
 * id list names an id without a vector: one such fragment emptied every filtered search that covered it, unmarked.
 */

import { createStore, resetVecCapabilityForTests, searchVecDetailedWithVector, setVecPhaseHookForTests, type VecSearchDetailedOpts } from "../../src/store.ts";
import { monoNow, deadlineAfter, duration, isExpired } from "../../src/clock.ts";
import { MODEL, VecVault, vecAt } from "../helpers/vec-e-fixture.ts";

const qv = { embedding: vecAt(0), endpointModel: MODEL };

function setup() {
  const v = new VecVault(createStore(":memory:"));
  const hash = new Map<string, string>();
  const add = (collection: string, path: string, angles: number[]) => hash.set(path, v.add({ collection, path, vectors: angles.map(vecAt) }));
  const lose = (path: string, seq: number) =>
    expect(v.store.db.prepare(`DELETE FROM vectors_vec WHERE hash_seq = ?`).run(`${hash.get(path)}_${seq}`).changes).toBeGreaterThan(0);
  const phases: string[] = [];
  setVecPhaseHookForTests(p => { phases.push(p); });
  const search = (limit: number, opts: VecSearchDetailedOpts) => {
    phases.length = 0;
    const det = searchVecDetailedWithVector(v.store.db, qv, limit, opts);
    return { det, paths: det.results.map(r => r.displayPath) };
  };
  return { v, add, lose, search, phases };
}

beforeEach(() => resetVecCapabilityForTests()); // the warning is once per process
afterEach(() => setVecPhaseHookForTests(null));

describe("filtered search with a fragment that lost its vector", () => {
  it("a positive filter returns every other document, nearest first", () => {
    const t = setup();
    t.add("c", "a.md", [0.1]); t.add("c", "b.md", [0.2]); t.add("c", "d.md", [0.3]);
    t.add("other", "x.md", [0.01]);
    t.lose("b.md", 0);
    const { det, paths } = t.search(5, { collections: ["c"] });
    expect(paths).toEqual(["c/a.md", "c/d.md"]);
    expect(det.degraded).toBe(false);
    expect(det.rounds).toBe(1);
    expect(det.scannedFragments).toBe(2);
  });

  it("the document stays searchable through its other fragments", () => {
    const t = setup();
    t.add("c", "a.md", [0.1, 0.4]); t.add("c", "b.md", [0.3]);
    t.lose("a.md", 0);
    const { det, paths } = t.search(5, { collections: ["c"] });
    expect(paths).toEqual(["c/b.md", "c/a.md"]);
    expect(det.results[1]!.score).toBeCloseTo(Math.cos(0.4), 5);
  });

  it("an exclusion that comes back short continues over the rest", () => {
    const t = setup();
    for (let i = 0; i < 12; i++) t.add("_clawmem", `o${i}.md`, [0.001 * i]);
    t.add("c", "a.md", [0.5]); t.add("c", "b.md", [0.6]); t.add("c", "d.md", [0.7]);
    t.lose("b.md", 0);
    const { det, paths } = t.search(2, { excludeCollections: ["_clawmem"] });
    expect(paths).toEqual(["c/a.md", "c/d.md"]);
    expect(det.degraded).toBe(false);
  });

  it("no eligible fragment has a vector → [] unmarked", () => {
    const t = setup();
    t.add("c", "a.md", [0.1]); t.add("other", "x.md", [0.01]);
    t.lose("a.md", 0);
    const { det, paths } = t.search(5, { collections: ["c"] });
    expect(paths).toEqual([]);
    expect(det.degraded).toBe(false);
    expect(det.rounds).toBe(0);
  });

  it("the ids are checked only after an empty answer, and one check is enough", () => {
    const t = setup();
    for (let i = 0; i < 6; i++) t.add("c", `d${i}.md`, [0.1 * (i + 1), 0.1 * (i + 1) + 0.001]);
    // k = 2 a round: each round holds one document, so the search takes several.
    expect(t.search(4, { collections: ["c"], escalationCap: 2 }).paths.length).toBe(4);
    expect(t.phases.filter(p => p === "absent-ids")).toEqual([]);
    t.lose("d3.md", 0); t.lose("d3.md", 1);
    expect(t.search(4, { collections: ["c"], escalationCap: 2 }).paths).toEqual(["c/d0.md", "c/d1.md", "c/d2.md", "c/d4.md"]);
    expect(t.phases.filter(p => p === "absent-ids").length).toBe(1);
  });

  it("a time budget that runs out before or after the ids are checked → [] marked `deadline`, no further work", () => {
    const t = setup();
    t.add("c", "a.md", [0.1]); t.add("c", "b.md", [0.2]);
    t.lose("b.md", 0);
    // nth: the second `eligibility` is the retry's, after its id list was built again.
    for (const [at, nth, never] of [["absent-ids", 1, "absent-dropped"], ["absent-dropped", 1, "match:1"], ["eligibility", 2, "match:1"]] as const) {
      const until = deadlineAfter(monoNow(), duration(200));
      const seen: string[] = [];
      setVecPhaseHookForTests(p => { seen.push(p); if (p === at && seen.filter(x => x === at).length === nth) while (!isExpired(until)) { /* spend the budget */ } });
      const det = searchVecDetailedWithVector(t.v.store.db, qv, 5, { collections: ["c"], deadline: until });
      expect(det.results).toEqual([]);
      expect(det.degradedReason).toBe("deadline");
      expect(seen.filter(x => x === at).length).toBe(nth);
      expect(seen).not.toContain(never);
    }
  });

  it("the skipped fragments are named on stderr, once per process", () => {
    const t = setup();
    t.add("c", "a.md", [0.1, 0.2]); t.add("c", "b.md", [0.3]);
    const warnings: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((m: unknown) => { warnings.push(String(m)); });
    try {
      t.search(5, { collections: ["c"] });
      expect(warnings).toEqual([]);
      t.lose("a.md", 0); t.lose("a.md", 1);
      t.search(5, { collections: ["c"] });
      t.search(5, { collections: ["c"] });
    } finally { spy.mockRestore(); }
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain("skipped 2 fragment(s) that have no stored vector");
  });
});
