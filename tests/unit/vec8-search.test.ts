import { afterEach, describe, expect, it } from "bun:test";
import { maintainVec8, vec8Work } from "../../src/vec8-maintain.ts";
import { Database } from "bun:sqlite";
import { storedVector } from "../../src/vector-guard.ts";
import { deadlineAfter, duration, isExpired, monoNow, type MonoDeadline } from "../../src/clock.ts";
import { encodeRow, encodeVector, errorInSigmas, fallingOrder, nearestDocumentsIn, readVec8Meta, resetVec8ForTests, nearestRows, scoreAll, usableVec8, VEC8_SIGMAS, type Vec8Scores } from "../../src/vec8.ts";
import { setVec8KernelForTests, vec8Kernel } from "../../src/vec8-kernel.ts";
import { ALL_SIZES, bothRoutes, difference, direction, emptyVault, FILTERS, mixedVault, MODEL, near, random } from "../helpers/vec8-vault.ts";
import { hydrateVecResults, searchVecDetailedWithVector } from "../../src/store.ts";

const build = (path: string) => maintainVec8(path, { limits: ALL_SIZES, pauseMs: 0 });
/** Counts the full scans that really run. */
function withoutFullScan<T>(db: { prepare: (sql: string) => unknown }, run: () => T): { result: T; scans: number } {
  const original = db.prepare;
  let scans = 0;
  db.prepare = function (this: unknown, sql: string) {
    const statement = original.call(db, sql) as { all: (...args: unknown[]) => unknown };
    if (/FROM vectors_vec\s+WHERE embedding MATCH/.test(sql)) { const all = statement.all; statement.all = (...args) => { scans++; return all.apply(statement, args); }; }
    return statement;
  } as never;
  try { return { result: run(), scans }; } finally { db.prepare = original; }
}

afterEach(() => { setVec8KernelForTests(undefined); resetVec8ForTests(); delete process.env.CLAWMEM_VEC8; });

describe("the kernel", () => {
  it("gives the dot products a plain loop gives, for every width and row count", () => {
    const kernel = vec8Kernel()!, rand = random(3);
    expect(kernel).not.toBeNull();
    for (const width of [32, 64, 768, 2560]) for (const rows of [1, 2, 255, 256]) {
      const views = kernel.reserve(width, 256, 2);
      const v = new Int8Array(views.rows.buffer, views.rows.byteOffset, rows * width);
      for (let i = 0; i < v.length; i++) v[i] = Math.round(rand() * 127);
      for (const index of [0, 1]) { const q = views.query(index); for (let i = 0; i < width; i++) q[i] = Math.round(rand() * 1023); }
      for (const index of [0, 1]) {
        const q = views.query(index).slice(), got = kernel.dots(index, rows).slice();
        for (const r of [0, rows >> 1, rows - 1]) { let want = 0; for (let i = 0; i < width; i++) want += q[i]! * v[r * width + i]!; expect(got[r]).toBe(want); }
      }
    }
  });
  it("holds the largest values without overflow", () => {
    const kernel = vec8Kernel()!, width = 16512, views = kernel.reserve(width, 1, 1);
    views.query(0).fill(-1023);
    new Int8Array(views.rows.buffer, views.rows.byteOffset, width).fill(127);
    expect(kernel.dots(0, 1)[0]).toBe(-1023 * 127 * width);
  });
});

describe("encoding", () => {
  it("states the distance between the vector and its code", () => {
    const rand = random(5);
    for (const dims of [40, 768]) {
      const x = direction(dims, rand).map(v => v * 3) as Float32Array, out = new Int8Array(Math.ceil(dims / 32) * 32).fill(9);
      const { inv, err } = encodeRow(x, out)!;
      const length = Math.hypot(...x);
      expect(err).toBeCloseTo(Math.hypot(...Array.from(x, (v, i) => v / length - out[i]! * inv)), 12);
      expect(Math.max(...out.map(Math.abs))).toBe(127);
      expect([...out.slice(dims)].every(v => v === 0)).toBe(true);
    }
  });
  it("refuses a vector without a direction", () => {
    expect(encodeVector(new Float32Array(32), new Int8Array(32), 127)).toBeNull();
    expect(encodeVector(new Float32Array(32).fill(NaN), new Int8Array(32), 127)).toBeNull();
    expect(encodeVector(new Float32Array(32).fill(Infinity), new Int8Array(32), 127)).toBeNull();
  });
});

describe("fallingOrder", () => {
  it("is the sorted order, whole or restricted", () => {
    const rand = random(7), limit = Float64Array.from({ length: 20_000 }, () => Math.round(rand() * 3000) / 3000);
    const want = (keep: (i: number) => boolean) => Array.from(limit.keys()).filter(keep).sort((a, b) => limit[b]! - limit[a]! || a - b);
    expect([...fallingOrder(limit, limit.length)]).toEqual(want(() => true));
    const only = Uint8Array.from(limit, (_, i) => (i % 3 === 0 ? 1 : 0));
    expect([...fallingOrder(limit, limit.length, only)]).toEqual(want(i => i % 3 === 0));
    expect([...fallingOrder(limit, 0)]).toEqual([]);
    expect([...fallingOrder(new Float64Array(5).fill(0.5), 5)]).toEqual([0, 1, 2, 3, 4]);
  });
});

describe("both routes give the same lists", () => {
  for (const dims of [96, 100]) it(`${dims} dimensions, every filter, new and deleted rows on top`, async () => {
    const vault = mixedVault(1500, dims, dims), { store, path, centers, rand } = vault;
    expect(await build(path)).toMatchObject({ status: "done", tasks: ["start", "append", "audit"] });
    expect(readVec8Meta(store.db)).toMatchObject({ state: "ready" });
    const compare = (when: string) => {
      for (let i = 0; i < 12; i++) {
        const query = i % 4 === 3 ? direction(dims, rand) : near(centers[i % 6]!, 0.1, rand);
        for (const [name, opts] of Object.entries(FILTERS)) for (const limit of [1, 5, 20]) {
          const { result, scans } = withoutFullScan(store.db as never, () => searchVecDetailedWithVector(store.db, { embedding: query, endpointModel: MODEL }, limit, opts));
          if (scans > 0) throw new Error(`${when}, ${name}: the full scan answered`);
          const { fast, full, wide } = bothRoutes(store, query, limit, opts);
          expect(result.results.length).toBe(fast.length);
          const differs = difference(fast, full, wide);
          if (differs) throw new Error(`${when}, query ${i}, ${name}, limit ${limit}: ${differs}`);
        }
      }
    };
    compare("built");
    store.db.transaction(() => { for (let i = 0; i < 60; i++) vault.add(i % 2 ? "docs" : "_clawmem", `new${i}.md`, [near(centers[i % 6]!, 0.05, rand)]); })();
    compare("with newer rows");
    store.db.prepare(`DELETE FROM vectors_vec WHERE hash_seq IN (SELECT id FROM vectors_vec_rowids WHERE rowid % 9 = 0)`).run();
    store.db.prepare(`DELETE FROM content_vectors WHERE hash || '_' || seq NOT IN (SELECT id FROM vectors_vec_rowids)`).run();
    store.db.prepare(`UPDATE documents SET active = 0 WHERE id % 11 = 0`).run();
    compare("with deleted rows");
    store.close();
  }, 120_000);
});

describe("the walk", () => {
  it("ends by the limits, not when it holds enough: the nearest rows come last", () => {
    const vault = emptyVault(32), { store, rand } = vault, query = vault.centers[0]!;
    store.db.transaction(() => { for (let i = 0; i < 600; i++) vault.add("docs", `w${i}.md`, [direction(32, rand)]); })();
    const nearest = store.db.prepare(`SELECT r.rowid AS rowid, v.hash_seq AS hash_seq, vec_distance_cosine(v.embedding, ?) AS d FROM vectors_vec v JOIN vectors_vec_rowids r ON r.id = v.hash_seq ORDER BY d, r.rowid`).all(query) as { rowid: number; hash_seq: string; d: number }[];
    const farFirst = nearest.toReversed();
    // Every limit is above every similarity, and the row that is really the nearest has the lowest one.
    const scores: Vec8Scores = { count: 600, exactFrom: 600, rowids: Int32Array.from(farFirst, r => r.rowid), limit: Float64Array.from(farFirst, (_, i) => 2 - i * 1e-6) };
    const want = nearest.slice(0, 5).map(r => r.hash_seq);
    const load = (hits: { hash_seq: string }[]) => hits.map(h => ({ ...h, seq: 0, filepath: h.hash_seq }));
    const walk = nearestDocumentsIn(store.db, query, scores, 5, load, () => [])!;
    expect(walk.documents.map(d => d.row.hash_seq)).toEqual(want);
    expect(nearestRows(store.db, query, scores, 5)).toMatchObject(want.map(hash_seq => ({ hash_seq })));
    // Cut short, it gives only what no row still unseen can displace: here nothing, with tight limits what it has settled.
    const cut = (s: Vec8Scores, k: number) => {
      const soon = deadlineAfter(monoNow(), duration(200));
      return nearestDocumentsIn(store.db, query, s, k, hits => { while (!isExpired(soon)) { /* slow */ } return load(hits); }, () => [], soon)!;
    };
    expect(cut(scores, 5)).toMatchObject({ late: true, documents: [] });
    // With tight limits it reads a handful of vectors.
    const tight = { ...scores, rowids: Int32Array.from(nearest, r => r.rowid), limit: Float64Array.from(nearest, r => 1 - r.d + 1e-9) };
    const { db } = store, prepare = db.prepare;
    let reads = 0;
    (db as { prepare: unknown }).prepare = function (sql: string) {
      const statement = prepare.call(db, sql);
      if (/^SELECT vec_distance_cosine\(embedding/.test(sql)) { const get = statement.get; statement.get = ((...args: []) => { reads++; return get.apply(statement, args); }) as typeof get; }
      return statement;
    };
    try { expect(nearestDocumentsIn(db, query, tight, 5, load, () => [])!.documents.map(d => d.row.hash_seq)).toEqual(want); } finally { (db as { prepare: unknown }).prepare = prepare; }
    expect(reads).toBe(5);
    const settled = cut(tight, 100);
    expect(settled.late).toBe(true);
    expect(settled.documents.length).toBeGreaterThan(0);
    expect(settled.documents.map(d => d.row.hash_seq)).toEqual(nearest.slice(0, settled.documents.length).map(r => r.hash_seq));
    store.close();
  });
  it("gives a document's earlier fragment when two are equally near", () => {
    const vault = emptyVault(32), { store } = vault, same = vault.centers[1]!, hash = vault.add("docs", "a.md", [same, same, same]);
    const rowid = (seq: number) => (store.db.prepare(`SELECT rowid AS r FROM vectors_vec_rowids WHERE id = ?`).get(`${hash}_${seq}`) as { r: number }).r;
    const scores: Vec8Scores = { count: 3, exactFrom: 3, rowids: Int32Array.of(rowid(2), rowid(0), rowid(1)), limit: Float64Array.of(1.3, 1.2, 1.1) };
    const walk = nearestDocumentsIn(store.db, same, scores, 5, hits => hits.map(h => ({ ...h, seq: Number(h.hash_seq.split("_")[1]), filepath: "a.md" })), () => [])!;
    expect(walk.documents.map(d => d.row.seq)).toEqual([0]);
    store.close();
  });
  it("scores newer rows from the stored vectors up to 16 of sqlite-vec's chunks", async () => {
    const vault = mixedVault(60, 32), { store } = vault, { db } = store;
    await build(vault.path);
    const meta = readVec8Meta(db)!, chunks = () => (db.prepare(`SELECT count(DISTINCT chunk_id) AS n FROM vectors_vec_rowids WHERE rowid > ?`).get(meta.high) as { n: number }).n;
    const insert = db.prepare(`INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)`);
    let made = 0;
    const grow = (to: number) => db.transaction(() => { while (chunks() < to) for (let i = 0; i < 256; i++) insert.run(`more_${made++}`, vault.centers[made % 6]!); })();
    grow(16);
    expect(scoreAll(db, meta, [vault.centers[0]!])).toMatchObject([{ count: meta.rows + made }]);
    grow(17);
    expect(scoreAll(db, meta, [vault.centers[0]!])).toBeNull();
    // One row left in each of the 17: few rows, and still too many places to read.
    db.prepare(`DELETE FROM vectors_vec WHERE hash_seq IN (SELECT id FROM vectors_vec_rowids r WHERE rowid > ? AND rowid <> (SELECT max(rowid) FROM vectors_vec_rowids x WHERE x.chunk_id = r.chunk_id))`).run(meta.high);
    expect(chunks()).toBe(17);
    expect(scoreAll(db, meta, [vault.centers[0]!])).toBeNull();
    expect(vec8Work(db, ALL_SIZES)).toMatchObject({ task: "append", tail: 17 });
    await build(vault.path);
    expect(vec8Work(db, ALL_SIZES)).toMatchObject({ task: null, tail: 0 });
    const after = readVec8Meta(db)!;
    expect(scoreAll(db, after, [vault.centers[0]!])).toMatchObject([{ count: after.rows }]);
    // The same in 40 chunks: read in two parts of at most 32, and the blocks are as full as ever.
    const many = after.high, places = () => (db.prepare(`SELECT count(DISTINCT chunk_id) AS n FROM vectors_vec_rowids WHERE rowid > ?`).get(many) as { n: number }).n;
    db.transaction(() => { while (places() < 40) for (let i = 0; i < 1024; i++) insert.run(`more_${made++}`, vault.centers[made % 6]!); })();
    db.prepare(`DELETE FROM vectors_vec WHERE hash_seq IN (SELECT id FROM vectors_vec_rowids r WHERE rowid > ? AND rowid <> (SELECT max(rowid) FROM vectors_vec_rowids x WHERE x.chunk_id = r.chunk_id))`).run(many);
    const reads: number[] = [];
    await maintainVec8(vault.path, { limits: ALL_SIZES, pauseMs: 0, afterWrite: task => { if (task === "append") reads.push(readVec8Meta(db)!.rows - after.rows); } });
    expect(reads).toEqual([32, 40]);
    expect(vec8Work(db, ALL_SIZES)).toMatchObject({ task: null, tail: 0 });
    const sizes = (db.prepare(`SELECT n FROM vec8_block ORDER BY id`).all() as { n: number }[]).map(b => b.n);
    expect(sizes.slice(0, -1).every(n => n === 256)).toBe(true);
    expect(scoreAll(db, readVec8Meta(db)!, [vault.centers[0]!])).toMatchObject([{ count: after.rows + 40 }]);
    store.close();
  }, 60_000);
});

describe("a search that ends early", () => {
  it("leaves no snapshot open, whether late or refused", async () => {
    const vault = mixedVault(400, 64), { store } = vault, query = near(vault.centers[1]!, 0.05, vault.rand);
    await build(vault.path);
    const meta = readVec8Meta(store.db)!;
    const seesNewWrites = () => {
      const other = new Database(vault.path);
      other.prepare(`INSERT INTO vault_flags (flag, value, updated_at) VALUES (?, '', '')`).run(crypto.randomUUID());
      const want = (other.prepare(`SELECT count(*) AS n FROM vault_flags`).get() as { n: number }).n;
      other.close();
      return (store.db.prepare(`SELECT count(*) AS n FROM vault_flags`).get() as { n: number }).n === want;
    };
    expect(scoreAll(store.db, meta, [query], { deadline: deadlineAfter(monoNow(), duration(0)) })).toBe("late");
    expect(seesNewWrites()).toBe(true);
    store.db.prepare(`UPDATE vec8_block SET v = substr(v, 1, length(v) - 1) WHERE id = 1`).run();
    expect(scoreAll(store.db, meta, [query])).toBeNull();
    expect(seesNewWrites()).toBe(true);
    store.close();
  });
});

describe("numbers", () => {
  it("errorInSigmas crosses the limit exactly where a search does, a sigma of 0 included", () => {
    const score = 0.5, limit = (sigma: number) => score + VEC8_SIGMAS * sigma + 1e-5;
    for (const sigma of [1e-6, 1e-3]) {
      expect(errorInSigmas(limit(sigma) + 1e-9, limit(sigma), sigma)).toBeGreaterThan(VEC8_SIGMAS);
      expect(errorInSigmas(limit(sigma) - 1e-9, limit(sigma), sigma)).toBeLessThan(VEC8_SIGMAS);
      expect(errorInSigmas(score, limit(sigma), sigma)).toBe(0);
    }
    expect(errorInSigmas(0.5, limit(0), 0)).toBe(0);
    expect(errorInSigmas(0.6, limit(0), 0)).toBe(Infinity);
  });
  it("a damaged factor hands the search to the full scan", async () => {
    const vault = mixedVault(200, 64), { store } = vault, query = near(vault.centers[1]!, 0.05, vault.rand);
    await build(vault.path);
    const good = store.db.prepare(`SELECT inv, err FROM vec8_block WHERE id = 1`).get() as { inv: Uint8Array; err: Uint8Array };
    for (const [column, value] of [["inv", NaN], ["inv", 1e30], ["inv", 0], ["inv", "negated"], ["err", NaN], ["err", Infinity], ["err", "negated"]] as const) {
      const bad = new Float32Array(good[column].slice().buffer); bad[3] = value === "negated" ? -bad[3]! : value;
      store.db.prepare(`UPDATE vec8_block SET ${column} = ? WHERE id = 1`).run(new Uint8Array(bad.buffer));
      expect(scoreAll(store.db, readVec8Meta(store.db)!, [query])).toBeNull();
      const { fast, full, wide } = bothRoutes(store, query, 10, {});
      expect(difference(fast, full, wide)).toBeNull();
      store.db.prepare(`UPDATE vec8_block SET inv = ?, err = ? WHERE id = 1`).run(good.inv, good.err);
    }
    store.close();
  });
  it("a stored vector whose distance is not usable: the full scan answers and the fault is reported", async () => {
    const vault = mixedVault(200, 64), { store } = vault, query = near(vault.centers[1]!, 0.05, vault.rand);
    await build(vault.path);
    store.db.prepare(`INSERT INTO vectors_vec (hash_seq, embedding) VALUES ('bad_0', ?)`).run(new Float32Array(64).fill(NaN));
    for (const opts of [{}, { excludeCollections: ["_clawmem"] }, { collections: ["docs"] }]) {
      const got = searchVecDetailedWithVector(store.db, { embedding: query, endpointModel: MODEL }, 10, opts);
      expect(got).toMatchObject({ degraded: true, degradedReason: "vector-fault" });
      expect(got.vectorFaults).toBeGreaterThanOrEqual(1);
      expect(got.results).toHaveLength(10);
    }
    store.close();
  });
});

describe("the comparison itself", () => {
  it("finds a wrong document, a wrong score, a wrong order and a wrong stand-in at the cut", () => {
    const list = (...rows: [string, number][]) => rows.map(([path, score]) => ({ path, score }));
    const full = list(["a", 0.9], ["b", 0.8]), wide = list(["a", 0.9], ["b", 0.8], ["c", 0.8], ["d", 0.7]);
    expect(difference(full, full, wide)).toBeNull();
    expect(difference(list(["a", 0.9], ["c", 0.8]), full, wide)).toBeNull();
    for (const wrong of [list(["a", 0.9], ["x", 0.8]), list(["a", 0.9], ["d", 0.8]), list(["b", 0.9], ["a", 0.8]), list(["a", 0.9]), list(["a", 0.9], ["b", NaN]), list(["b", 0.8], ["a", 0.9]), list(["a", 0.9], ["a", 0.8]), list(["c", 0.8], ["b", 0.8])]) {
      expect(difference(wrong, full, wide)).not.toBeNull();
    }
  });
});

describe("a deadline", () => {
  it("is looked at after the last slice, before the filter's rows are listed", () => {
    const vault = emptyVault(32), { store } = vault;
    // 20,000 rows that are not in the table any more: the walk goes through all of them and finds nothing.
    const count = 20_000, scores = { count, exactFrom: count, rowids: Int32Array.from({ length: count }, (_, i) => 1_000_000 + i), limit: new Float64Array(count).fill(0.5) };
    let slices = 0, listed = 0;
    const soon = deadlineAfter(monoNow(), duration(400));
    const result = nearestDocumentsIn(store.db, vault.centers[0]!, scores, 5, () => { if (++slices === 64) while (!isExpired(soon)) { /* the last slice before the switch is slow */ } return []; }, () => { listed++; return []; }, soon);
    expect(slices).toBe(64);
    expect(result).toMatchObject({ late: true, rounds: 1 });
    expect(listed).toBe(0);
    store.close();
  });
  it("is looked at when the tables turn out not to be usable, and a fault met on the way is still reported", async () => {
    const vault = mixedVault(200, 64), { store } = vault, query = { embedding: near(vault.centers[1]!, 0.05, vault.rand), endpointModel: MODEL };
    await build(vault.path);
    const { db } = store, prepare = db.prepare;
    /** The first statement that matches takes longer than the search has. */
    const slow = <T>(sql: RegExp, run: (deadline: MonoDeadline) => T): T => {
      const deadline = deadlineAfter(monoNow(), duration(150));
      (db as { prepare: unknown }).prepare = function (text: string) { if (sql.test(text)) while (!isExpired(deadline)) { /* slow */ } return prepare.call(db, text); };
      try { return run(deadline); } finally { (db as { prepare: unknown }).prepare = prepare; }
    };
    const search = (sql: RegExp) => [{}, { excludeCollections: ["_clawmem"] }].map(opts => slow(sql, deadline => withoutFullScan(db as never, () => searchVecDetailedWithVector(db, query, 10, { ...opts, deadline }))));
    db.prepare(`UPDATE vec8_meta SET value = 'unfit' WHERE key = 'state'`).run();
    for (const { result, scans } of search(/FROM vec8_meta/)) { expect(scans).toBe(0); expect(result.results).toEqual([]); }
    db.prepare(`UPDATE vec8_meta SET value = 'ready' WHERE key = 'state'`).run();
    // The nearest stored vector is damaged in place; time runs out just before it is read.
    const nearest = (db.prepare(`SELECT hash_seq FROM vectors_vec v JOIN documents d ON d.hash || '_0' = v.hash_seq WHERE d.collection = 'docs' ORDER BY vec_distance_cosine(embedding, ?) LIMIT 1`).get(query.embedding) as { hash_seq: string }).hash_seq;
    query.embedding = storedVector((db.prepare(`SELECT embedding FROM vectors_vec WHERE hash_seq = ?`).get(nearest) as { embedding: Uint8Array }).embedding, 64, { context: "test" });
    db.prepare(`UPDATE vectors_vec SET embedding = ? WHERE hash_seq = ?`).run(new Float32Array(64).fill(NaN), nearest);
    for (const { result, scans } of [search(/SELECT vec_distance_cosine\(embedding/)[0]!, search(/json_extract/)[1]!]) {
      expect(scans).toBe(0);
      expect(result).toMatchObject({ results: [], degraded: true, vectorFaults: 1, firstFault: nearest });
    }
    store.close();
  });
  it("is looked at before the filter's rows are listed and before a full scan starts", async () => {
    const vault = mixedVault(400, 64), { store } = vault, query = near(vault.centers[1]!, 0.05, vault.rand);
    await build(vault.path);
    const scores = (scoreAll(store.db, readVec8Meta(store.db)!, [query]) as Vec8Scores[])[0]!;
    let listed = 0;
    const deadline = deadlineAfter(monoNow(), duration(40));
    const walk = nearestDocumentsIn(store.db, query, { ...scores, count: scores.count }, 5, () => { Bun.sleepSync(50); return []; }, () => { listed++; return []; }, deadline);
    expect(walk).toMatchObject({ late: true });
    expect(listed).toBe(0);
    // Refused by the fast route (a damaged block) after the deadline: no full scan.
    store.db.prepare(`UPDATE vec8_block SET v = substr(v, 1, length(v) - 1) WHERE id = 3`).run();
    const past = deadlineAfter(monoNow(), duration(1));
    Bun.sleepSync(5);
    const { result, scans } = withoutFullScan(store.db as never, () => [{}, { excludeCollections: ["_clawmem"] }].map(opts => searchVecDetailedWithVector(store.db, { embedding: query, endpointModel: MODEL }, 10, { ...opts, deadline: past })));
    expect(scans).toBe(0);
    expect(result.map(r => r.results.length)).toEqual([0, 0]);
    store.close();
  });
});

describe("loading the results", () => {
  it("a vector row whose key only looks like a fragment's is ignored, on every vault", () => {
    const vault = emptyVault(32), { store } = vault, hash = vault.add("docs", "a.md", [vault.centers[0]!, vault.centers[1]!]);
    for (const odd of ["_01", "_1.0", "_1e0", "_", "_ 1"]) store.db.prepare(`INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)`).run(hash + odd, vault.centers[0]!);
    for (const opts of [{}, { excludeCollections: ["_clawmem"] }, { collections: ["docs"] }]) {
      const got = searchVecDetailedWithVector(store.db, { embedding: vault.centers[0]!, endpointModel: MODEL }, 5, opts);
      expect(got.results.map(r => r.filepath)).toEqual(["clawmem://docs/a.md"]);
    }
    expect(hydrateVecResults(store.db, [{ hash_seq: `${hash}_01`, distance: 0 }])).toEqual([]);
    expect(hydrateVecResults(store.db, [{ hash_seq: `${hash}_1`, distance: 0 }])).toHaveLength(1);
    store.close();
  });
});

describe("when the full scan answers", () => {
  it("many equal vectors: over the work limit", async () => {
    const vault = emptyVault(32), same = near(vault.centers[0]!, 0.01, vault.rand);
    vault.store.db.transaction(() => { for (let i = 0; i < 1300; i++) vault.add("docs", `e${i}.md`, [same]); for (let i = 0; i < 1300; i++) vault.add("docs", `o${i}.md`, [direction(32, vault.rand)]); })();
    await build(vault.path);
    expect(readVec8Meta(vault.store.db)).toMatchObject({ state: "ready" });
    const { result, scans } = withoutFullScan(vault.store.db as never, () => searchVecDetailedWithVector(vault.store.db, { embedding: same, endpointModel: MODEL }, 20, {}));
    expect(scans).toBeGreaterThan(0);
    expect(result.results).toHaveLength(20);
    vault.store.close();
  }, 60_000);

  it("no SIMD, switched off, not built, a vector table made again, a wrong block", async () => {
    const vault = mixedVault(200, 64), { store } = vault, query = near(vault.centers[1]!, 0.05, vault.rand);
    const scans = () => withoutFullScan(store.db as never, () => { const { fast, full, wide } = bothRoutes(store, query, 10, {}); expect(difference(fast, full, wide)).toBeNull(); }).scans;
    expect(scans()).toBe(3);
    await build(vault.path);
    expect(scans()).toBe(2);                                                 // only the comparison
    setVec8KernelForTests(null);
    expect(scans()).toBe(3);
    setVec8KernelForTests(undefined);
    store.db.prepare(`UPDATE vec8_block SET v = substr(v, 1, length(v) - 1) WHERE id = 1`).run();
    expect(scans()).toBe(3);
    await maintainVec8(vault.path, { limits: ALL_SIZES, pauseMs: 0, rebuild: true });
    expect(scans()).toBe(2);
    // An older ClawMem's `embed --force`: same keys, other vectors, the sequence starts again, our tables stay behind.
    const rows = store.db.prepare(`SELECT hash_seq FROM vectors_vec`).all() as { hash_seq: string }[];
    store.db.exec(`DROP TABLE vectors_vec`);
    store.ensureVecTable(64);
    store.db.transaction(() => { for (const r of rows) store.db.prepare(`INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)`).run(r.hash_seq, near(vault.centers[2]!, 0.3, vault.rand)); })();
    expect(scans()).toBe(3);
    expect(vec8Work(store.db, ALL_SIZES)).toMatchObject({ task: "clear", why: "the vector table was made again" });
    await build(vault.path);
    expect(scans()).toBe(2);
    store.close();
  }, 60_000);

  it("tables that appear while a search is starting are not used by it", async () => {
    const vault = mixedVault(200, 64), { db } = vault.store, query = near(vault.centers[1]!, 0.05, vault.rand), prepare = db.prepare;
    await build(vault.path);
    for (const opts of [{}, { excludeCollections: ["_clawmem"] }, { collections: ["docs"] }]) {
      let looks = 0;
      const { result, scans } = withoutFullScan(db as never, () => {
        const counted = db.prepare;
        // The search's first look finds no tables, so it opens no snapshot; the later ones do.
        (db as { prepare: unknown }).prepare = function (sql: string) { return /name IN \('vec8_meta', 'vec8_block'\)/.test(sql) && looks++ === 0 ? { get: () => ({ n: 0 }) } : counted.call(db, sql); };
        try { return searchVecDetailedWithVector(db, { embedding: query, endpointModel: MODEL }, 10, opts); } finally { db.prepare = counted; }
      });
      expect(looks).toBeGreaterThan(0);
      expect(scans).toBeGreaterThan(0);
      const { full, wide } = bothRoutes(vault.store, query, 10, opts);
      expect(difference(result.results.map(r => ({ path: r.filepath, score: r.score })), full, wide)).toBeNull();
    }
    expect(db.prepare).toBe(prepare);
    vault.store.close();
  }, 60_000);

  it("a rounding error above the limit: right answer, no more trust, an audit asked for", async () => {
    const vault = mixedVault(200, 64), { store } = vault, query = near(vault.centers[1]!, 0.05, vault.rand);
    await build(vault.path);
    // Every stored factor a little too small: every limit is too low.
    for (const b of store.db.prepare(`SELECT id, inv, err FROM vec8_block`).all() as { id: number; inv: Uint8Array; err: Uint8Array }[]) {
      store.db.prepare(`UPDATE vec8_block SET inv = ?, err = ? WHERE id = ?`).run(new Uint8Array(new Float32Array(b.inv.slice().buffer).map(x => x * 0.98).buffer), new Uint8Array(b.err.length), b.id);
    }
    for (const opts of [{}, { excludeCollections: ["_clawmem"] }]) {
      resetVec8ForTests();
      const { fast, full, wide } = bothRoutes(store, query, 10, opts);
      expect(difference(fast, full, wide)).toBeNull();
      const again = withoutFullScan(store.db as never, () => bothRoutes(store, query, 10, opts));
      expect(again.scans).toBeGreaterThanOrEqual(3);
    }
    // Where the request cannot be stored (a busy vault here), this process still stops using what the tables hold.
    await Bun.sleep(0);
    store.db.prepare(`UPDATE vec8_meta SET value = '{}' WHERE key = 'audit'`).run();
    resetVec8ForTests();
    const busy = new Database(vault.path);
    busy.exec("BEGIN IMMEDIATE");
    expect(usableVec8(store.db, 64)).not.toBeNull();
    bothRoutes(store, query, 10, {});
    await Bun.sleep(0);
    busy.exec("ROLLBACK");
    busy.close();
    expect(readVec8Meta(store.db)!.audit).toBe("{}");
    expect(usableVec8(store.db, 64)).toBeNull();
    resetVec8ForTests();
    bothRoutes(store, query, 10, {});
    await Bun.sleep(0);
    expect(vec8Work(store.db, ALL_SIZES)).toMatchObject({ task: "audit", why: "a search met a rounding error above the limit" });
    await build(vault.path);
    expect(readVec8Meta(store.db)).toMatchObject({ state: "unfit" });
    await maintainVec8(vault.path, { limits: ALL_SIZES, pauseMs: 0, rebuild: true });
    expect(readVec8Meta(store.db)).toMatchObject({ state: "ready" });
    store.close();
  }, 60_000);
});
