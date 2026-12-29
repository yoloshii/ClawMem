/**
 * Test fixture: synthetic vaults with known vectors, and an INDEPENDENT oracle for filtered
 * vector search. The oracle selects eligible documents with its own SQL (not the store's predicate
 * builder), ranks every fragment of every eligible document by cosine distance computed in JS from
 * the vectors the fixture inserted (never read back from sqlite-vec), keeps each document's best
 * fragment, and orders by (distance, filepath).
 */
import type { Store } from "../../src/store.ts";
import { isLegacyPrecompactState } from "../../src/compaction-state.ts";
import { normalizedContent } from "../../src/text-policy.ts";

export const DIM = 8;
export const MODEL = "fake-embed";

/** Sound PRNG (mulberry32), seeded — reproducible random geometry. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Unit vector at `angle` from [1,0,…] in the first two dimensions: cos(query, v) = cos(angle). */
export function vecAt(angle: number): Float32Array {
  const v = new Float32Array(DIM);
  v[0] = Math.cos(angle);
  v[1] = Math.sin(angle);
  return v;
}

/** A random unit vector (Gaussian components, normalized) from `rand`. */
export function randomUnit(rand: () => number): Float32Array {
  const v = new Float32Array(DIM);
  let n = 0;
  for (let i = 0; i < DIM; i++) {
    const g = Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
    v[i] = g;
    n += g * g;
  }
  n = Math.sqrt(n);
  for (let i = 0; i < DIM; i++) v[i] = v[i]! / n;
  return v;
}

export function cosineDistance(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export type DocSpec = {
  collection: string;
  path: string;
  /** One vector per fragment; fragment seq = index. Omit for a document with no vectors. */
  vectors?: Float32Array[];
  /** Share this content hash with another document (an alias): body and vectors are the hash's. */
  aliasOfHash?: string;
  /** Insert the fragments in this seq order (default ascending): sqlite-vec's order among equal
   * distances follows insertion, so a test can make a higher seq come back first. */
  insertOrder?: number[];
  body?: string;
  authoredAt?: string;
  modifiedAt?: string;
  observationType?: string;
  invalidated?: boolean;
  inactive?: boolean;
};

let counter = 0;

/** Seeds documents; returns content hash per "collection/path", and records the fixture's vectors. */
export class VecVault {
  readonly vectorsByHash = new Map<string, Float32Array[]>();
  readonly hashByPath = new Map<string, string>();
  constructor(readonly store: Store) {
    store.ensureVecTable(DIM);
  }

  add(spec: DocSpec): string {
    const now = spec.modifiedAt ?? "2026-10-01T00:00:00.000Z";
    let hash = spec.aliasOfHash;
    if (!hash) {
      // v0.43.7: a content row's hash is the hash of its stored body (insertContent refuses anything else).
      const content = normalizedContent(spec.body ?? `body ${spec.collection}/${spec.path} #${++counter}`);
      hash = content.hash;
      this.store.insertContent(hash, content.body, now);
      const vecs = spec.vectors ?? [];
      for (const seq of spec.insertOrder ?? vecs.map((_, i) => i)) this.store.insertEmbedding(hash!, seq, seq * 100, vecs[seq]!, MODEL, now, "section", `frag-${seq}`);
      this.vectorsByHash.set(hash, vecs);
    }
    this.store.insertDocument(spec.collection, spec.path, spec.path, hash, now, now);
    const db = this.store.db;
    if (spec.authoredAt) db.prepare(`UPDATE documents SET authored_at = ? WHERE collection = ? AND path = ?`).run(spec.authoredAt, spec.collection, spec.path);
    if (spec.observationType) db.prepare(`UPDATE documents SET observation_type = ? WHERE collection = ? AND path = ?`).run(spec.observationType, spec.collection, spec.path);
    if (spec.invalidated) db.prepare(`UPDATE documents SET invalidated_at = ? WHERE collection = ? AND path = ?`).run(now, spec.collection, spec.path);
    if (spec.inactive) db.prepare(`UPDATE documents SET active = 0 WHERE collection = ? AND path = ?`).run(spec.collection, spec.path);
    this.hashByPath.set(`${spec.collection}/${spec.path}`, hash);
    return hash;
  }
}

export type OracleFilter = {
  collections?: string[];
  collectionId?: number;
  dateRange?: { start: string; end: string };
  excludeCollections?: string[];
  observationsOnly?: boolean;
};

export type Ranked = { displayPath: string; distance: number; seq: number };

/** The independent oracle: the exact top-`limit` documents under `filter`. */
export function oracle(vault: VecVault, query: Float32Array, limit: number, filter: OracleFilter): Ranked[] {
  return oracleRanking(vault, query, filter).slice(0, limit);
}

/** The oracle's FULL ranking: every eligible document with a vector, at its best distance, by (distance, filepath). */
export function oracleRanking(vault: VecVault, query: Float32Array, filter: OracleFilter): Ranked[] {
  const rows = vault.store.db.prepare(`
    SELECT d.collection, d.path, d.hash, d.authored_at, d.modified_at, d.observation_type, c.doc
    FROM documents d JOIN content c ON c.hash = d.hash
    WHERE d.active = 1 AND d.invalidated_at IS NULL
  `).all() as { collection: string; path: string; hash: string; authored_at: string | null; modified_at: string; observation_type: string | null; doc: string }[];
  const eligible = rows.filter(r => {
    if (isLegacyPrecompactState(r.path, r.doc)) return false;
    if (filter.collections && filter.collections.length > 0) { if (!filter.collections.includes(r.collection)) return false; }
    else if (filter.collectionId) { if (r.collection !== String(filter.collectionId)) return false; }
    if (filter.dateRange) {
      const t = r.authored_at ?? r.modified_at;
      if (!(t >= filter.dateRange.start && t <= filter.dateRange.end)) return false;
    }
    if (filter.excludeCollections && filter.excludeCollections.includes(r.collection)) return false;
    if (filter.observationsOnly && !(r.path.startsWith("observations/") && r.observation_type !== null)) return false;
    return true;
  });
  const ranked: Ranked[] = [];
  for (const r of eligible) {
    const vecs = vault.vectorsByHash.get(r.hash) ?? [];
    let best = Infinity, bestSeq = -1;
    vecs.forEach((v, seq) => { const d = cosineDistance(query, v); if (d < best) { best = d; bestSeq = seq; } });
    if (bestSeq >= 0) ranked.push({ displayPath: `${r.collection}/${r.path}`, distance: best, seq: bestSeq });
  }
  ranked.sort((a, b) => a.distance - b.distance || (a.displayPath < b.displayPath ? -1 : a.displayPath > b.displayPath ? 1 : 0));
  return ranked;
}

/**
 * Exact up to float32 rounding and ties, against the oracle's top documents `expected` and its FULL
 * ranking `full` (oracleRanking): every returned document is eligible, appears once, has a finite
 * score, and that score is its own best distance in `full`; same length as `expected`, and at every
 * rank the distances agree within `eps`; documents may differ only inside a run of equal distances —
 * an inner run's member sets agree, and the run that touches the end of the list (ties cut at
 * `limit`) holds only members of `full`'s whole group at that distance.
 */
export function expectTieEquivalent(actual: { displayPath: string; score: number }[], expected: Ranked[], full: Ranked[], eps = 1e-5): string | null {
  const bestDistance = new Map(full.map(r => [r.displayPath, r.distance]));
  const seen = new Set<string>();
  for (const a of actual) {
    if (!Number.isFinite(a.score)) return `${a.displayPath}: score ${a.score} is not finite`;
    if (seen.has(a.displayPath)) return `${a.displayPath} returned twice`;
    seen.add(a.displayPath);
    const best = bestDistance.get(a.displayPath);
    if (best === undefined) return `${a.displayPath} is not in the eligible ranking`;
    if (Math.abs(1 - a.score - best) > eps) return `${a.displayPath}: distance ${1 - a.score} ≠ its best distance ${best}`;
  }
  if (actual.length !== expected.length) return `length ${actual.length} ≠ ${expected.length}: ${actual.map(a => a.displayPath).join(",")} vs ${expected.map(e => e.displayPath).join(",")}`;
  for (let i = 0; i < actual.length; i++) {
    const d = 1 - actual[i]!.score;
    if (Math.abs(d - expected[i]!.distance) > eps) return `rank ${i}: distance ${d} ≠ ${expected[i]!.distance} (${actual[i]!.displayPath} vs ${expected[i]!.displayPath})`;
  }
  // Member sets per equal-distance run.
  let i = 0;
  while (i < expected.length) {
    let j = i;
    while (j + 1 < expected.length && Math.abs(expected[j + 1]!.distance - expected[i]!.distance) <= eps) j++;
    const a = actual.slice(i, j + 1).map(x => x.displayPath).sort();
    if (j + 1 < expected.length) {
      const e = expected.slice(i, j + 1).map(x => x.displayPath).sort().join(",");
      if (a.join(",") !== e) return `tie run ${i}..${j}: {${a.join(",")}} ≠ {${e}}`;
    } else {
      // The run touching the end may be cut at `limit`: any members of the whole tied group are right, no others.
      const group = new Set(full.filter(r => Math.abs(r.distance - expected[i]!.distance) <= eps).map(r => r.displayPath));
      const stray = a.filter(p => !group.has(p));
      if (stray.length > 0) return `tie run ${i}..${j}: {${stray.join(",")}} outside the tied group {${[...group].sort().join(",")}}`;
    }
    i = j + 1;
  }
  return null;
}
