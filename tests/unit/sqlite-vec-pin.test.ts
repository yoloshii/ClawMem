import { describe, it, expect, beforeAll, afterAll } from "bun:test";

/**
 * sqlite-vec pin tests. E (the eligible-id prefilter) relies on exact semantics of the
 * `hash_seq IN (SELECT value FROM json_each(?))` KNN form. These pin them on the LOADED build against
 * a JS brute force over ≥ 100,000 distinct vectors (mulberry32; sizes asserted). Run before each release
 * on EVERY build package.json's sqlite-vec range admits, and on any build before it joins the range:
 * point CLAWMEM_TEST_SQLITE_VEC_PATH at that build's loadable file (its own getLoadablePath()) and run
 * this file alone. Unset, the installed package's build is pinned. A build that changes any of these
 * fails this file and is not released: it stays out of the range and the allowlist. ClawMem has no CI;
 * the release checklist runs this file on every admitted build.
 */

import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";
import { VEC_E_ALLOWLIST } from "../../src/store.ts";
import { mulberry32 } from "../helpers/vec-e-fixture.ts";

const N = 100_000;
const D = 8;
let db: Database;
let vectors: Float32Array[];
let ids: string[];
let version = "";

function unit(rand: () => number): Float32Array {
  const v = new Float32Array(D);
  let n = 0;
  for (let i = 0; i < D; i++) { const g = Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand()); v[i] = g; n += g * g; }
  n = Math.sqrt(n);
  for (let i = 0; i < D; i++) v[i] = v[i]! / n;
  return v;
}

function cosDist(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < D; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Brute-force top-k over `subset` (indices), ordered by distance. */
function brute(q: Float32Array, subset: number[], k: number): { id: string; d: number }[] {
  return subset.map(i => ({ id: ids[i]!, d: cosDist(q, vectors[i]!) })).sort((a, b) => a.d - b.d).slice(0, k);
}

const knnSql = `SELECT hash_seq, distance FROM pin WHERE embedding MATCH ? AND k = ? AND hash_seq IN (SELECT value FROM json_each(?))`;
function knn(q: Float32Array, k: number, subset: number[]): { hash_seq: string; distance: number }[] {
  return db.prepare(knnSql).all(q, k, JSON.stringify(subset.map(i => ids[i]))) as { hash_seq: string; distance: number }[];
}

/** Same ids in the same order, except adjacent swaps whose distances differ by < 1e-6 (float32 vs double). */
function sameUpToFloatTies(got: { hash_seq: string; distance: number }[], want: { id: string; d: number }[]): void {
  expect(got.length).toBe(want.length);
  for (let i = 0; i < got.length; i++) {
    expect(Math.abs(got[i]!.distance - want[i]!.d)).toBeLessThan(1e-5);
    if (got[i]!.hash_seq !== want[i]!.id) {
      // Allowed only inside a run of (nearly) equal distances.
      const run = want.filter(w => Math.abs(w.d - want[i]!.d) < 1e-6).map(w => w.id);
      expect(run).toContain(got[i]!.hash_seq);
    }
  }
  // As sets, after excluding the boundary run (ties cut at k may pick different members).
  const last = want[want.length - 1]?.d ?? 0;
  const inner = (xs: string[], ds: number[]) => xs.filter((_, i) => Math.abs(ds[i]! - last) >= 1e-6).sort().join(",");
  expect(inner(got.map(g => g.hash_seq), got.map(g => g.distance))).toBe(inner(want.map(w => w.id), want.map(w => w.d)));
}

function sample(rand: () => number, size: number): number[] {
  const picked = new Set<number>();
  while (picked.size < size) picked.add(Math.floor(rand() * N));
  return [...picked];
}

beforeAll(() => {
  db = new Database(":memory:");
  const path = process.env.CLAWMEM_TEST_SQLITE_VEC_PATH;
  if (path) db.loadExtension(path); else sqliteVec.load(db);
  version = (db.prepare(`SELECT vec_version() AS v`).get() as { v: string }).v;
  db.exec(`CREATE VIRTUAL TABLE pin USING vec0(hash_seq TEXT PRIMARY KEY, embedding float[${D}] distance_metric=cosine)`);
  const rand = mulberry32(4_096);
  vectors = [];
  ids = [];
  const seen = new Set<string>();
  const ins = db.prepare(`INSERT INTO pin (hash_seq, embedding) VALUES (?, ?)`);
  db.transaction(() => {
    for (let i = 0; i < N; i++) {
      const v = unit(rand);
      seen.add(Buffer.from(v.buffer).toString("base64"));
      const id = `h${i.toString(16).padStart(6, "0")}_0`;
      vectors.push(v);
      ids.push(id);
      ins.run(id, v);
    }
  })();
  expect(seen.size).toBe(N); // DISTINCT vectors (a degenerate PRNG would repeat)
  expect((db.prepare(`SELECT count(*) AS c FROM pin`).get() as { c: number }).c).toBe(N);
});

afterAll(() => db.close());

describe(`sqlite-vec pin`, () => {
  it("the loaded build is on the E allowlist", () => {
    console.error(`[sqlite-vec-pin] vec_version() = ${version}${process.env.CLAWMEM_TEST_SQLITE_VEC_PATH ? ` from ${process.env.CLAWMEM_TEST_SQLITE_VEC_PATH}` : " (installed package)"}`);
    expect(VEC_E_ALLOWLIST).toContain(version);
  });

  it("json_each prefilter is exact against brute force at 1, 2 and 60,000 ids, k = 60 and 4096", () => {
    const rand = mulberry32(60_347);
    for (let qi = 0; qi < 3; qi++) {
      const q = unit(rand);
      for (const size of [1, 2, 60_000]) {
        const subset = sample(rand, size);
        expect(new Set(subset).size).toBe(size);
        for (const k of [60, 4096]) sameUpToFloatTies(knn(q, k, subset), brute(q, subset, k));
      }
    }
  });

  it("an empty id list returns 0 rows; k > |E| returns all of E", () => {
    const rand = mulberry32(17);
    const q = unit(rand);
    expect(knn(q, 60, []).length).toBe(0);
    const subset = sample(rand, 37);
    sameUpToFloatTies(knn(q, 4096, subset), brute(q, subset, 37));
  });

  it("five removal rounds of 4096 over 60,000 ids equal the brute-force top 20,480", () => {
    const rand = mulberry32(5);
    const q = unit(rand);
    let remaining = sample(rand, 60_000);
    const want = brute(q, remaining, 5 * 4096);
    const got: { hash_seq: string; distance: number }[] = [];
    for (let r = 0; r < 5; r++) {
      const hits = knn(q, 4096, remaining);
      expect(hits.length).toBe(4096);
      got.push(...hits);
      const drop = new Set(hits.map(h => h.hash_seq));
      remaining = remaining.filter(i => !drop.has(ids[i]!));
      expect(remaining.length).toBe(60_000 - 4096 * (r + 1));
    }
    sameUpToFloatTies(got, want);
  });

  it("the traps E never uses stay as pinned: `hash_seq = ?` and a one-value bound `IN (?)` with MATCH return 0 rows", () => {
    const q = unit(mulberry32(9));
    expect((db.prepare(`SELECT hash_seq FROM pin WHERE embedding MATCH ? AND k = 10 AND hash_seq = ?`).all(q, ids[42]!) as unknown[]).length).toBe(0);
    expect((db.prepare(`SELECT hash_seq FROM pin WHERE embedding MATCH ? AND k = 10 AND hash_seq IN (?)`).all(q, ids[42]!) as unknown[]).length).toBe(0);
  });

  it("a list that names an id without a vector returns 0 rows wherever the id stands (the core drops such ids and asks again)", () => {
    const rand = mulberry32(23);
    const q = unit(rand);
    const known = sample(rand, 5_000).map(i => ids[i]!);
    const ask = (list: string[]) => (db.prepare(knnSql).all(q, 60, JSON.stringify(list)) as unknown[]).length;
    expect(ask(known)).toBe(60);
    for (const at of [0, 2_500, 5_000]) expect(ask([...known.slice(0, at), "no-such-fragment_0", ...known.slice(at)])).toBe(0);
  });

  it("the key table lists exactly the ids that have a vector, also after a delete (the core reads it to find the absent ones)", () => {
    const keys = () => (db.prepare(`SELECT count(*) AS c FROM main.pin_rowids WHERE id = ?`).get("key-check_0") as { c: number }).c;
    expect(keys()).toBe(0);
    db.prepare(`INSERT INTO pin (hash_seq, embedding) VALUES (?, ?)`).run("key-check_0", unit(mulberry32(29)));
    expect(keys()).toBe(1);
    db.prepare(`DELETE FROM pin WHERE hash_seq = ?`).run("key-check_0");
    expect(keys()).toBe(0);
  });

  it("k above 4096 is rejected (the per-round cap E relies on)", () => {
    const q = unit(mulberry32(11));
    expect(() => db.prepare(`SELECT hash_seq FROM pin WHERE embedding MATCH ? AND k = 4097`).all(q)).toThrow();
  });
});
