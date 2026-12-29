import { describe, it, expect } from "bun:test";

/**
 * Exclusion-only fallback and an ORPHAN vector row (a `vectors_vec` row with no `content_vectors` row, which
 * `clawmem doctor --full` reports). Round 1's global MATCH can return such a row; it cannot hydrate. The document
 * that owns the hash must stay searchable through its other, valid fragments: removing the hash of every raw hit
 * from the eligible set would drop it.
 */

import { createStore, searchVecDetailedWithVector, type Store } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import { seedContent } from "../helpers/seed-content.ts";

const MODEL = "test-model";
const DIM = 4;
const vecAt = (a: number) => new Float32Array([Math.cos(a), Math.sin(a), 0, 0]);
const qv = { embedding: vecAt(0), endpointModel: MODEL };

function seed(store: Store, col: string, path: string, angles: number[]): string {
  const hash = hashContent(`body of ${col}/${path}`);
  const now = new Date().toISOString();
  seedContent(store.db, hash, `body of ${col}/${path}`, now);
  store.insertDocument(col, path, path, hash, now, now);
  store.ensureVecTable(DIM);
  angles.forEach((a, seq) => store.insertEmbedding(hash, seq, seq, vecAt(a), MODEL, now, "section", undefined, `${col}/${path}`));
  return hash;
}

describe("exclusion-only fallback: an orphan vector row in round 1", () => {
  it("does not drop the eligible document that owns the orphan's hash", () => {
    const store = createStore(":memory:");
    // limit 2 → round 1 asks for k = 6. Nearest: A's fragment 0 (orphaned below), then five excluded documents.
    const a = seed(store, "user", "a.md", [0.005, 0.5]);
    for (let i = 0; i < 5; i++) seed(store, "_clawmem", `obs/i${i}.md`, [0.01 + i * 0.01]);
    seed(store, "user", "b.md", [0.3]);
    store.db.prepare(`DELETE FROM content_vectors WHERE hash = ? AND seq = 0`).run(a);   // orphan A_0

    // The exact eligible ranking by usable fragments: b.md (0.3), then a.md at its fragment 1 (0.5).
    const det = searchVecDetailedWithVector(store.db, qv, 2, { excludeCollections: ["_clawmem"] });
    expect(det.results.map(r => r.displayPath)).toEqual(["user/b.md", "user/a.md"]);
  });

  it("removes round 1's hydrated documents from E by hash, so a crowded prefix costs no extra E round", () => {
    const store = createStore(":memory:");
    // limit 2 → round 1 asks for k = 6: A_0, C's orphaned fragment 0, then four excluded documents. Round 1 hydrates
    // A only (one of two) → the fallback runs E. A owns seven more near fragments: if A's hash stayed in E, the first
    // E round (k = min(6, |E|)) would return only A again and a third round would be needed.
    seed(store, "user", "a.md", [0.001, 0.02, 0.021, 0.022, 0.023, 0.024, 0.025, 0.026]);
    const c = seed(store, "user", "c.md", [0.002, 0.3]);
    for (let i = 0; i < 4; i++) seed(store, "_clawmem", `obs/j${i}.md`, [0.003 + i * 0.001]);
    seed(store, "user", "b.md", [0.4]);
    store.db.prepare(`DELETE FROM content_vectors WHERE hash = ? AND seq = 0`).run(c);   // orphan C_0

    const det = searchVecDetailedWithVector(store.db, qv, 2, { excludeCollections: ["_clawmem"] });
    // Exact: A (0.001), then C at its usable fragment 1 (0.3) ahead of B (0.4).
    expect(det.results.map(r => r.displayPath)).toEqual(["user/a.md", "user/c.md"]);
    expect(det.degraded).toBe(false);
    expect(det.rounds).toBe(2);   // the global round + ONE E round
  });
});
