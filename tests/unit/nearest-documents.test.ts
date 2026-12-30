/**
 * v0.46.1: the neighbours of a note come from sqlite-vec's index where the vault is known to be sound, not from a distance
 * computed for every document in one statement (which held a large vault's watcher for most of a minute per note). The list
 * must stay the one that statement gave: it is the oracle here.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateMemoryLinks } from "../../src/amem.ts";
import { notLegacyArtifactSql } from "../../src/compaction-state.ts";
import { runConsolidationTick } from "../../src/consolidation.ts";
import { nearestDocuments } from "../../src/nearest-documents.ts";
import { createStore } from "../../src/store.ts";
import { createTestStore } from "../helpers/test-store.ts";

let env: string | undefined;
beforeEach(() => { env = process.env.CLAWMEM_AMEM_LLM; delete process.env.CLAWMEM_AMEM_LLM; });
afterEach(() => { if (env === undefined) delete process.env.CLAWMEM_AMEM_LLM; else process.env.CLAWMEM_AMEM_LLM = env; });

type Store = ReturnType<typeof createTestStore>;
const NOW = "2026-01-01T00:00:00.000Z";
/** The unit vector at an angle; the zero vector, which has no cosine distance, for NaN. */
const at = (angle: number) => Number.isNaN(angle) ? new Float32Array([0, 0]) : new Float32Array([Math.cos(angle), Math.sin(angle)]);

/** One document per entry, its fragments at the given angles (the first is fragment 0). Documents of one `body` share a hash. */
type Doc = { angles: number[]; body?: string; active?: boolean };
function vault(docs: Doc[], use: (store: Store, ids: number[]) => Promise<void>): Promise<void> {
  const store = createTestStore();
  return fill(store, docs, ids => use(store, ids)).finally(() => store.close());
}
function fill(store: Store, docs: Doc[], use: (ids: number[]) => Promise<void>): Promise<void> {
  store.ensureVecTable(2);
  const content = store.db.prepare("INSERT OR IGNORE INTO content (hash, doc, created_at) VALUES (?, ?, ?)");
  const document = store.db.prepare("INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active) VALUES ('c', ?, ?, ?, ?, ?, ?) RETURNING id");
  const vector = store.db.prepare("INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)");
  const ids: number[] = [];
  store.db.transaction(() => {
    const seen = new Set<string>();
    for (const [i, { angles, body = `body ${i}`, active = true }] of docs.entries()) {
      const hash = Bun.hash(body).toString(16).padStart(64, "0");
      content.run(hash, body, NOW);
      ids.push((document.get(`d${i}.md`, `d${i}`, hash, NOW, NOW, active ? 1 : 0) as { id: number }).id);
      if (!seen.has(hash)) for (const [seq, angle] of angles.entries()) vector.run(`${hash}_${seq}`, at(angle));
      seen.add(hash);
    }
  })();
  return use(ids);
}

const oracle = (store: Store, id: number, limit: number) => store.db.prepare(`
  SELECT d2.id AS id, vec_distance_cosine(v1.embedding, v2.embedding) AS distance
  FROM documents d1 JOIN vectors_vec v1 ON v1.hash_seq = d1.hash || '_0', vectors_vec v2 JOIN documents d2 ON v2.hash_seq = d2.hash || '_0'
  WHERE d1.id = ? AND d2.id <> d1.id AND d2.active = 1 AND ${notLegacyArtifactSql("d2")} AND vec_distance_cosine(v1.embedding, v2.embedding) IS NOT NULL
  ORDER BY distance, d2.id LIMIT ?`).all(id, limit) as { id: number; distance: number }[];

const verdict = (store: Store, bad: number) => store.db.prepare("INSERT OR REPLACE INTO vault_flags (flag, value, updated_at) VALUES ('vector-health', ?, ?)")
  .run(JSON.stringify({ state: "verdict", format: 1, bad }), NOW);
const hashOf = (store: Store, id: number) => (store.db.prepare("SELECT hash FROM documents WHERE id = ?").get(id) as { hash: string }).hash;
const setVector = (store: Store, id: number, vector: Float32Array) =>
  store.db.prepare("UPDATE vectors_vec SET embedding = ? WHERE hash_seq = ?").run(vector, `${hashOf(store, id)}_0`);

/** What `use` gives, and which of the two queries it prepared. */
async function watched<T>(store: Store, use: () => T | Promise<T>): Promise<{ value: T; index: number; comparison: number }> {
  const prepared: string[] = [];
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = ((sql: string) => { prepared.push(sql); return prepare(sql); }) as typeof store.db.prepare;
  try {
    const value = await use();
    return { value, index: prepared.filter(sql => sql.includes("embedding MATCH")).length, comparison: prepared.filter(sql => sql.includes("vec_distance_cosine")).length };
  } finally { store.db.prepare = prepare; }
}
async function near(store: Store, id: number, limit: number, within?: number) {
  const { value, ...queries } = await watched(store, () => nearestDocuments(store.db, { id, hash: hashOf(store, id) }, limit, within));
  return { list: value!.map(d => ({ id: d.target_id, distance: d.distance })), ...queries };
}

const crowd = (n: number, from: number) => Array.from({ length: n }, (_, i) => from + i * 1e-5);

describe("the nearest documents", () => {
  it.each([
    ["in the first round", 10, 0],
    ["behind 200 nearer later fragments", 200, 0],
    ["behind 3,000 nearer later fragments", 3000, 0],
    ["behind more nearer fragments than the deepest round returns", 4200, 1],
  ])("%s: the list of the full comparison", async (_name, nearer, comparison) => {
    // One far document whose later fragments crowd the source; the eight neighbours lie behind them.
    const docs = [{ angles: [0] }, { angles: [1.4, ...crowd(nearer, 0.001)] }, ...Array.from({ length: 12 }, (_, i) => ({ angles: [0.3 + ((i * 7) % 12) * 0.02, 0.0005] }))];
    await vault(docs, async (store, ids) => {
      verdict(store, 0);
      const found = await near(store, ids[0]!, 8);
      expect(found).toEqual({ list: oracle(store, ids[0]!, 8), index: 1, comparison });
      expect(found.list.length).toBe(8);
    });
  });

  it("copies of one text each count, the document itself and inactive ones do not", async () => {
    const docs = [{ angles: [0], body: "same" }, { angles: [0], body: "same" }, { angles: [0.1], body: "twin" }, { angles: [0.1], body: "twin" }, { angles: [0.05], active: false }, { angles: [0.2] }];
    await vault(docs, async (store, ids) => {
      verdict(store, 0);
      const expected = [ids[1]!, ids[2]!, ids[3]!, ids[5]!];
      const found = await near(store, ids[0]!, 8);
      expect(found).toEqual({ list: oracle(store, ids[0]!, 8), index: 1, comparison: 0 });
      expect(found.list.map(d => d.id)).toEqual(expected);
      expect((await near(store, ids[0]!, 2)).list.map(d => d.id)).toEqual(expected.slice(0, 2));
    });
  });

  it("a distance just below zero is nearer than zero", async () => {
    await vault([{ angles: [0] }, { angles: [0] }, { angles: [0.5] }], async (store, ids) => {
      setVector(store, ids[2]!, new Float32Array([1e6, 0]));                  // sqlite-vec: -2.048e-9
      verdict(store, 0);
      const found = await near(store, ids[0]!, 1);
      expect(found).toEqual({ list: oracle(store, ids[0]!, 1), index: 1, comparison: 0 });
      expect(found.list[0]!.id).toBe(ids[2]!);
    });
  });

  it("stops where the caller has no use for more, and misses nothing nearer", async () => {
    await vault([{ angles: [0] }, { angles: [0.1] }, ...Array.from({ length: 5000 }, (_, i) => ({ angles: [1.5 + i * 1e-6], active: false }))], async (store, ids) => {
      verdict(store, 0);
      const found = await near(store, ids[0]!, 8, 0.3);
      expect(found).toEqual({ list: oracle(store, ids[0]!, 8), index: 1, comparison: 0 });
      expect(found.list.map(d => d.id)).toEqual([ids[1]!]);
      expect(await near(store, ids[0]!, 8)).toEqual({ ...found, comparison: 1 });
    });
  });

  it.each([["not checked yet", null], ["checked, with damaged vectors", 1]])("a vault %s is not asked by index: a damaged vector hides no neighbour", async (_name, bad) => {
    // A zero vector first in its chunk makes sqlite-vec skip the chunk: the KNN query alone returns none of the three.
    await vault([{ angles: [NaN] }, ...Array.from({ length: 2047 }, (_, i) => ({ angles: [(i < 1023 ? 0.1 : 1) + i * 1e-5] })), { angles: [0] }], async (store, ids) => {
      const source = ids[ids.length - 1]!;
      if (bad !== null) verdict(store, bad);
      const found = await near(store, source, 3);
      expect(found).toEqual({ list: oracle(store, source, 3), index: 0, comparison: 1 });
      expect(found.list.map(d => d.id)).toEqual(ids.slice(1, 4));
      verdict(store, 0);
      expect((await near(store, source, 3)).list.map(d => d.id)).not.toEqual(ids.slice(1, 4));     // what the index would have given
    });
  });

  it("an unusable distance met in the index sends the search to the full comparison", async () => {
    await vault([{ angles: [0] }, ...[0.1, 0.2, 0.3, 0.4].map(a => ({ angles: [a] }))], async (store, ids) => {
      setVector(store, ids[1]!, new Float32Array([1e-40, 0]));               // sqlite-vec: -Infinity, sorted first
      verdict(store, 0);
      expect(await near(store, ids[0]!, 3)).toEqual({ list: oracle(store, ids[0]!, 3), index: 1, comparison: 1 });
    });
  });

  it("the source has no vector: null", async () => {
    await vault([{ angles: [] }, { angles: [0.1] }], async (store, ids) => {
      expect(nearestDocuments(store.db, { id: ids[0]!, hash: hashOf(store, ids[0]!) }, 8)).toBeNull();
    });
  });

  it("the verdict is of the state that is searched: one published as the search starts counts", async () => {
    await vault([{ angles: [0] }, { angles: [0.1] }], async (store, ids) => {
      verdict(store, 0);
      const transaction = store.db.transaction.bind(store.db);
      store.db.transaction = ((work: () => unknown) => { verdict(store, 1); return transaction(work); }) as typeof store.db.transaction;
      expect(await near(store, ids[0]!, 1)).toMatchObject({ index: 0, comparison: 1 });
    });
  });

  it("an embed run between two rounds is not seen: the list is of one state of the index", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawmem-near-"));
    try {
      const store = createStore(join(dir, "v.sqlite")), other = createStore(join(dir, "v.sqlite"));
      try {
        await fill(store, [{ angles: [0] }, { angles: [1.4, ...crowd(200, 0.001)] }, { angles: [0.3] }, { angles: [0.4] }], async (ids) => {
          const expected = oracle(store, ids[0]!, 1);
          verdict(store, 0);
          const prepare = store.db.prepare.bind(store.db);
          let written = false;
          store.db.prepare = ((sql: string) => {
            const statement = prepare(sql);
            if (sql.includes("embedding MATCH")) {
              const all = statement.all.bind(statement);
              (statement as any).all = (...args: []) => { const rows = all(...args); if (!written) { written = true; setVector(other, ids[3]!, at(0)); } return rows; };
            }
            return statement;
          }) as typeof store.db.prepare;
          const found = nearestDocuments(store.db, { id: ids[0]!, hash: hashOf(other, ids[0]!) }, 1)!;
          store.db.prepare = prepare;
          expect(written).toBe(true);
          expect(found.map(d => ({ id: d.target_id, distance: d.distance }))).toEqual(expected);
          expect(oracle(store, ids[0]!, 1)[0]!.id).toBe(ids[3]!);            // the change is there for the next search
        });
      } finally { store.close(); other.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the links of a backfill", () => {
  it("ask the index once per document, and let waiting work run between two documents", async () => {
    await vault(Array.from({ length: 12 }, (_, i) => ({ angles: [i * 0.01] })), async (store, ids) => {
      verdict(store, 0);
      const events: string[] = [];
      const real = store.generateMemoryLinks;
      let waiting: Promise<unknown> = Promise.resolve();
      store.generateMemoryLinks = async (llm, id, k) => {
        const n = await real(llm, id, k);
        events.push("linked");
        waiting = Bun.sleep(50).then(() => events.push("search"));        // a search that arrived during the scan: its embedding takes 50 ms
        return n;
      };
      const { index, comparison } = await watched(store, () => runConsolidationTick(store, {} as never));
      await waiting;
      expect(events).toEqual(["linked", "search", "linked", "search", "linked", "search"]);
      expect({ index, comparison }).toEqual({ index: 3, comparison: 0 });
      const linked = store.db.prepare("SELECT source_id AS s, count(*) AS n FROM memory_relations WHERE relation_type = 'semantic' GROUP BY 1").all();
      expect(linked).toEqual(ids.slice(0, 3).map(s => ({ s, n: 8 })));
    });
  });

  it.each([["", ""], [" with a distance column", ", distance REAL"]])("a vector table that is not sqlite-vec's%s gives no links and no error", async (_name, column) => {
    await vault([{ angles: [0] }], async (store, ids) => {
      store.db.exec("DROP TABLE vectors_vec");
      store.db.exec("CREATE TABLE vectors_vec (hash_seq TEXT PRIMARY KEY, embedding BLOB" + column + ")");
      store.db.prepare("INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)").run(`${hashOf(store, ids[0]!)}_0`, at(0));
      verdict(store, 0);
      expect(await generateMemoryLinks(store, {} as never, ids[0]!)).toBe(0);
    });
  });
});
