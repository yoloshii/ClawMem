/** A file vault with made-up vectors that has every shape the fast route must get right, and the two routes side by side. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, searchVecDetailedWithVector, type Store, type VecSearchDetailedOpts } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import { seedContent } from "./seed-content.ts";

export const MODEL = "test-model";
export const ALL_SIZES = { buildBytes: 0, dropBytes: 0 };

/** Deterministic numbers in (-1, 1). */
export function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return (((t ^ (t >>> 14)) >>> 0) / 2 ** 31) - 1; };
}

export function near(center: Float32Array, spread: number, rand: () => number): Float32Array {
  const v = new Float32Array(center.length);
  let s = 0;
  for (let i = 0; i < v.length; i++) { v[i] = center[i]! + spread * rand(); s += v[i]! ** 2; }
  s = Math.sqrt(s);
  for (let i = 0; i < v.length; i++) v[i]! /= s;
  return v;
}
export const direction = (dims: number, rand: () => number) => near(new Float32Array(dims), 1, rand);

export interface Vault { store: Store; path: string; dims: number; centers: Float32Array[]; rand: () => number; add(collection: string, path: string, vectors: Float32Array[], body?: string): string }

export function emptyVault(dims: number, seed = 1): Vault {
  const path = join(mkdtempSync(join(tmpdir(), "vec8-")), "vault.sqlite");
  const store = createStore(path);
  store.ensureVecTable(dims);
  const rand = random(seed);
  return {
    store, path, dims, rand, centers: Array.from({ length: 6 }, () => direction(dims, rand)),
    add(collection, docPath, vectors, body = `body of ${collection}/${docPath}`) {
      const hash = hashContent(body), at = new Date().toISOString();
      seedContent(store.db, hash, body, at);
      store.insertDocument(collection, docPath, docPath, hash, at, at);
      vectors.forEach((v, seq) => store.insertEmbedding(hash, seq, seq, v, MODEL, at, "section", undefined, `${collection}/${docPath}`));
      return hash;
    },
  };
}

/** About `documents` x 2.5 vectors: clusters, long documents, copies under two paths, equal vectors, mostly `_clawmem`. */
export function mixedVault(documents: number, dims: number, seed = 1): Vault {
  const vault = emptyVault(dims, seed), { rand, centers } = vault;
  vault.store.db.transaction(() => {
    for (let i = 0; i < documents; i++) {
      const collection = i % 5 === 0 ? (i % 3 === 0 ? "notes" : "docs") : "_clawmem";
      const center = centers[Math.floor((rand() + 1) * 3) % 6]!;
      const fragments = i % 40 === 0 ? 25 : 1 + (i % 3);
      vault.add(collection, `d${i}.md`, Array.from({ length: fragments }, () => near(center, i % 7 === 0 ? 0.02 : 0.08, rand)));
      if (i % 50 === 0) vault.add("docs", `copy-of-d${i}.md`, [], `body of ${collection}/d${i}.md`);        // the same content at a second path
    }
    const same = near(centers[0]!, 0.03, rand);
    for (let i = 0; i < 30; i++) vault.add(i % 2 ? "docs" : "_clawmem", `same${i}.md`, [same]);
  })();
  return vault;
}

export const FILTERS: Record<string, VecSearchDetailedOpts> = {
  none: {},
  "without internal": { excludeCollections: ["_clawmem"] },
  "one collection": { collections: ["notes"] },
  "one collection, one excluded": { collections: ["notes", "docs"], excludeCollections: ["docs"] },
  "nothing matches": { collections: ["absent"] },
};

export interface Listed { path: string; score: number }
/** One search by each route: the fast one as the environment has it, the other with it switched off, and that one again with 60 more results (`wide`). */
export function bothRoutes(store: Store, query: Float32Array, limit: number, opts: VecSearchDetailedOpts): { fast: Listed[]; full: Listed[]; wide: Listed[] } {
  const run = (n = limit) => searchVecDetailedWithVector(store.db, { embedding: query, endpointModel: MODEL }, n, opts).results.map(r => ({ path: r.filepath, score: r.score }));
  const fast = run();
  const before = process.env.CLAWMEM_VEC8;
  process.env.CLAWMEM_VEC8 = "off";
  try { return { fast, full: run(), wide: run(limit + 60) }; } finally { if (before === undefined) delete process.env.CLAWMEM_VEC8; else process.env.CLAWMEM_VEC8 = before; }
}

const EQUAL = 1e-6;
/**
 * Null when `a` says what the full scan's list `b` says: each in falling order, every document with its own score in both. At
 * the cut a document may be missing for another one with the same score, if `wide`, the full scan's longer list, has that one with
 * just this score too. Without `wide` the documents must be the same. Otherwise what differs.
 */
export function difference(a: Listed[], b: Listed[], wide: Listed[] = b): string | null {
  if (a.length !== b.length) return `${a.length} against ${b.length} documents`;
  for (const list of [a, b]) {
    for (let i = 0; i < list.length; i++) {
      if (!Number.isFinite(list[i]!.score)) return `place ${i}: no score`;
      if (i > 0 && list[i]!.score > list[i - 1]!.score + EQUAL) return `place ${i} is out of order`;
    }
    if (new Set(list.map(r => r.path)).size !== list.length) return "a document twice";
  }
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]!.score - b[i]!.score) > EQUAL) return `place ${i}: ${a[i]!.score} against ${b[i]!.score}`;
  const last = a.length > 0 ? a[a.length - 1]!.score : 0;
  const known = new Map(wide.map(r => [r.path, r.score]));
  for (const { path, score } of a) {
    const theirs = known.get(path);
    if (theirs === undefined || Math.abs(theirs - score) > EQUAL) return `${path}: ${score} against ${theirs ?? "absent"}`;
  }
  const have = new Set(a.map(r => r.path));
  for (const { path, score } of b) if (!have.has(path) && score - last > EQUAL) return `${path} is missing`;
  return null;
}
