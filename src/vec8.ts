/**
 * Fast vector search on a large vault: the reader.
 *
 * sqlite-vec compares a query with every stored vector, and on a large vault most of that time goes into reading them. Two
 * derived tables hold each vector a second time as 8-bit integers, a quarter of the size, in blocks of 256 rows
 * (vec8-maintain.ts writes them). A search scores ALL rows from the blocks in one pass, which gives every row an upper
 * limit on its similarity, and walks the rows from the highest limit down. It reads the stored float vector only while a
 * row's limit still reaches the result, and every distance it returns is sqlite-vec's own.
 *
 * WHAT IS PROMISED: exact distances; membership and order as the full scan would give them unless the rounding error of a
 * row is more than SIGMAS times its expected size. That is a statistical statement about the output of embedding models, not
 * a proof. The largest error seen in 2.3 million pairs of real queries and rows was 5.4. The maintainer audits each vault by samples, and a search that
 * meets a larger error answers from the full scan and asks for a new audit.
 *
 * Every function here returns null (or "native") when the full scan has to answer; the caller then runs it as before. A
 * vault below the size threshold has no such tables and never gets past the first check.
 */
import type { Database } from "bun:sqlite";
import { isExpired, type MonoDeadline } from "./clock.ts";
import { storedFloats, usableDistance } from "./vector-guard.ts";
import { vec8Kernel } from "./vec8-kernel.ts";

export const VEC8_FORMAT = "1";
export const VEC8_ROWS = 256;
/** A row's limit is its approximate similarity plus this many times the expected size of its rounding error. */
export const VEC8_SIGMAS = 7;
const ROW_STEPS = 127;
const QUERY_STEPS = 1023;
/** Room for the float32 arithmetic of sqlite-vec's own distance and of the stored factors: part of every limit. */
const FLOAT_SLACK = 1e-5;

/** The limit on a row's similarity. The search and the audit both go by this one line. */
const limitOf = (score: number, sigma: number) => score + VEC8_SIGMAS * sigma + FLOAT_SLACK;
/** How many sigmas the exact similarity is away from the approximate one behind `limit`. Above VEC8_SIGMAS exactly when it exceeds the limit (or falls short of the score by as much). */
export function errorInSigmas(exact: number, limit: number, sigma: number): number {
  const score = limit - VEC8_SIGMAS * sigma - FLOAT_SLACK;
  const beyond = Math.abs(exact - score) - FLOAT_SLACK;
  return beyond <= 0 ? 0 : beyond / sigma;                                  // sigma 0: Infinity
}
/** 127 * 1023 * dims has to stay below 2^31. */
export const VEC8_MAX_DIMS = Math.floor((2 ** 31 - 1) / (ROW_STEPS * QUERY_STEPS));
export const VEC8_MAX_ROWID = 2 ** 31 - 1;

/** Rows newer than the blocks are scored from the stored vectors, at most this many of sqlite-vec's chunks of 1,024. */
export const TAIL_MAX_CHUNKS = 16;
/** Beyond this work the full scan is the cheaper answer (many equal or nearly equal vectors). */
const MAX_POINT_READS = 1000;
const MAX_WALKED = 32768;
/** A filtered search looks at this many rows in similarity order before it asks which rows the filter allows at all. */
const WALK_BEFORE_ELIGIBILITY = 16384;
const SLICE = 256;

/** The key the maintainer writes into vec0's own `_info` table: it disappears with the vector table, whoever drops it. */
export const VEC8_MARKER_KEY = "CLAWMEM_VEC8";

export const paddedWidth = (dims: number): number => Math.ceil(dims / 32) * 32;

// ---------------------------------------------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------------------------------------------

/**
 * Scale a vector to whole numbers of at most `steps` and write them to `out` (padded with zeros). Returns 1/|out| and the
 * distance between the two directions, or null when the vector has none (zero or not finite).
 */
export function encodeVector(vector: ArrayLike<number>, out: Int8Array | Int16Array, steps: number): { inv: number; err: number } | null {
  const n = vector.length;
  let largest = 0, squares = 0;
  for (let i = 0; i < n; i++) {
    const x = vector[i]!;
    const size = Math.abs(x);
    if (size > largest) largest = size;
    squares += x * x;
  }
  if (!(largest > 0) || !Number.isFinite(squares) || squares === 0) return null;
  const scale = steps / largest;
  let outSquares = 0;
  for (let i = 0; i < n; i++) {
    const q = Math.round(vector[i]! * scale);
    out[i] = q;
    outSquares += q * q;
  }
  out.fill(0, n);
  const length = Math.sqrt(squares), inv = 1 / Math.sqrt(outSquares);
  let apart = 0;
  for (let i = 0; i < n; i++) {
    const d = vector[i]! / length - out[i]! * inv;
    apart += d * d;
  }
  return { inv, err: Math.sqrt(apart) };
}

export const encodeRow = (vector: ArrayLike<number>, out: Int8Array) => encodeVector(vector, out, ROW_STEPS);

// ---------------------------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------------------------

export type Vec8State = "building" | "ready" | "stale" | "unfit";
export interface Vec8Meta {
  format: string; marker: string; dims: number; high: number; rows: number; rev: number; state: Vec8State;
  /** Why the state is `unfit`. */
  reason?: string;
  /** `unfit` because of ONE stored vector: its rowid. When that vector is gone, the tables are built again. */
  blocked?: number;
  audit?: string;
}

export function vec8Off(): boolean {
  return (process.env.CLAWMEM_VEC8 ?? "").trim().toLowerCase() === "off";
}

export function vec8TablesExist(db: Database): boolean {
  return (db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('vec8_meta', 'vec8_block')`).get() as { n: number }).n === 2;
}

/** Null when the tables are missing or say nothing readable. */
export function readVec8Meta(db: Database): Vec8Meta | null {
  if (!vec8TablesExist(db)) return null;
  const all = new Map((db.prepare(`SELECT key, value FROM vec8_meta`).all() as { key: string; value: string }[]).map(r => [r.key, r.value]));
  const number = (key: string) => { const v = all.get(key); return v === undefined ? NaN : Number(v); };
  const meta = { format: all.get("format") ?? "", marker: all.get("marker") ?? "", dims: number("dims"), high: number("high"), rows: number("rows"), rev: number("rev"), state: all.get("state") as Vec8State };
  if (![meta.dims, meta.high, meta.rows, meta.rev].every(Number.isSafeInteger)) return null;
  if (!["building", "ready", "stale", "unfit"].includes(meta.state)) return null;
  const reason = all.get("reason"), audit = all.get("audit"), blocked = number("blocked");
  return { ...meta, ...(reason === undefined ? {} : { reason }), ...(Number.isSafeInteger(blocked) ? { blocked } : {}), ...(audit === undefined ? {} : { audit }) };
}

/** The marker inside the live vector table; null when it has none (or its sqlite-vec kept no `_info` table). */
export function vectorTableMarker(db: Database): string | null {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vectors_vec_info'`).get()) return null;
  const row = db.prepare(`SELECT value FROM vectors_vec_info WHERE key = ?`).get(VEC8_MARKER_KEY) as { value: unknown } | null;
  return typeof row?.value === "string" ? row.value : null;
}

/** How an audit request begins: while one is open no process uses the tables. */
const AUDIT_REQUEST = '{"requested":';

/** Table contents this process has stopped trusting: the marker and revision a search met a violation in. */
const distrusted = new Set<string>();
const contentKey = (meta: Vec8Meta) => `${meta.marker}/${meta.rev}`;
export function resetVec8ForTests(): void { distrusted.clear(); }

/** The metadata when a search may use the tables. Call it inside the search's own read transaction. */
export function usableVec8(db: Database, dims: number): Vec8Meta | null {
  if (vec8Off()) return null;
  const meta = readVec8Meta(db);
  if (!meta || meta.state !== "ready" || meta.audit?.startsWith(AUDIT_REQUEST) || meta.format !== VEC8_FORMAT || meta.dims !== dims || meta.rows === 0) return null;
  if (distrusted.has(contentKey(meta)) || vectorTableMarker(db) !== meta.marker) return null;
  return vec8Kernel() ? meta : null;
}

/** A search met a row whose exact similarity is above its limit. */
export class Vec8Violation extends Error {
  constructor(readonly query: Float32Array, readonly rowid: number) { super("vec8: a rounding error above the limit"); }
}
/** A search met a stored vector whose distance is not usable: the full scan answers, and the fault is reported with its answer. */
export class Vec8Fault extends Error {
  constructor(readonly hashSeq: string) { super(`the distance of ${hashSeq} is not usable`); }
}

// ---------------------------------------------------------------------------------------------------------------
// One pass over the blocks
// ---------------------------------------------------------------------------------------------------------------

/** Every row's place: `rowids[i]` is the vec0 rowid, `limit[i]` the most its similarity to the query can be. Rows from `exactFrom` on carry the exact one. */
export interface Vec8Scores {
  count: number;
  exactFrom: number;
  rowids: Int32Array;
  limit: Float64Array;
  /** Only when asked for (the audit): one expected rounding error per row. */
  sigma?: Float64Array;
}

const int32Of = (blob: Uint8Array) => blob.byteOffset % 4 === 0 ? new Int32Array(blob.buffer, blob.byteOffset, blob.byteLength >> 2) : new Int32Array(blob.slice().buffer);
export const blockColumns = (block: { rowids: Uint8Array; inv: Uint8Array; err: Uint8Array }) =>
  ({ rowids: int32Of(block.rowids), inv: storedFloats(block.inv), err: storedFloats(block.err) });

const grown = <T extends Int32Array | Float64Array>(array: T, size: number): T => {
  const next = new (array.constructor as { new(n: number): T })(size);
  next.set(array as never);
  return next;
};

/**
 * Score every stored vector against each query. "late": the deadline passed on the way. Null: the full scan has to answer
 * (too many rows newer than the blocks, a distance that is not usable, a table that is not as described).
 */
export function scoreAll(db: Database, meta: Vec8Meta, queries: Float32Array[], opts: { deadline?: MonoDeadline; sigma?: boolean } = {}): Vec8Scores[] | "late" | null {
  const kernel = vec8Kernel();
  if (!kernel || queries.length === 0) return null;
  const late = () => opts.deadline !== undefined && isExpired(opts.deadline);
  const width = paddedWidth(meta.dims);
  const views = kernel.reserve(width, VEC8_ROWS, queries.length);
  const encoded = queries.map((query, i) => query.length === meta.dims ? encodeVector(query, views.query(i), QUERY_STEPS) : null);
  if (encoded.some(e => e === null)) return null;

  const tail = tailRows(db, meta.high);
  if (!tail) return null;
  let room = meta.rows + tail.length;
  let rowids = new Int32Array(room);
  let limits = queries.map(() => new Float64Array(room));
  let sigmas = opts.sigma ? queries.map(() => new Float64Array(room)) : null;
  let count = 0;

  const perDim = 1 / Math.sqrt(meta.dims);
  // Finalized on every way out: on Bun 1.3 a loop left early leaves the statement open, and with it the snapshot it reads.
  const blocks = db.prepare(`SELECT n, rowids, inv, err, v FROM vec8_block ORDER BY id`);
  try {
    for (const block of blocks.iterate() as Iterable<{ n: number; rowids: Uint8Array; inv: Uint8Array; err: Uint8Array; v: Uint8Array }>) {
      if (late()) return "late";
      const { n } = block;
      if (!(n > 0 && n <= VEC8_ROWS) || block.v.byteLength !== n * width || block.rowids.byteLength !== n * 4 || block.inv.byteLength !== n * 4 || block.err.byteLength !== n * 4) return null;
      if (count + n + tail.length > room) {
        room = Math.max(room * 2, count + n + tail.length);
        rowids = grown(rowids, room);
        limits = limits.map(a => grown(a, room));
        sigmas = sigmas && sigmas.map(a => grown(a, room));
      }
      const { rowids: ids, inv, err } = blockColumns(block);
      for (let i = 0; i < n; i++) if (!(inv[i]! > 0 && inv[i]! < Infinity && err[i]! >= 0 && err[i]! < Infinity)) return null; // damaged
      rowids.set(ids, count);
      views.rows.set(block.v);
      for (let q = 0; q < queries.length; q++) {
        const { inv: queryInv, err: queryErr } = encoded[q]!;
        const dots = kernel.dots(q, n), limit = limits[q]!, sigma = sigmas?.[q];
        for (let i = 0; i < n; i++) {
          const expected = Math.sqrt(err[i]! * err[i]! + queryErr * queryErr) * perDim;
          const most = limitOf(dots[i]! * inv[i]! * queryInv, expected);
          if (!(most > -2 && most < 4)) return null;                        // nonsense must not drop the row, nor lead the walk
          limit[count + i] = most;
          if (sigma) sigma[count + i] = expected;
        }
      }
      count += n;
    }
  } finally {
    blocks.finalize();
  }

  const exactFrom = count;
  if (tail.length > 0) {
    const chunkOf = db.prepare(`SELECT vectors FROM vectors_vec_vector_chunks00 WHERE rowid = ?`);
    const distance = db.prepare(`SELECT vec_distance_cosine(?, ?) AS d`);
    let chunk = -1, vectors: Uint8Array | null = null;
    for (const row of tail) {
      if (row.chunk !== chunk) {
        if (late()) return "late";
        chunk = row.chunk;
        vectors = (chunkOf.get(chunk) as { vectors: Uint8Array } | null)?.vectors ?? null;
      }
      const from = row.place * meta.dims * 4;
      if (!vectors || vectors.byteLength < from + meta.dims * 4) return null;
      const stored = vectors.slice(from, from + meta.dims * 4);
      rowids[count] = row.rowid;
      for (let q = 0; q < queries.length; q++) {
        const d = usableDistance((distance.get(stored, queries[q]!) as { d: unknown }).d);
        if (d === null) throw new Vec8Fault(row.id);
        limits[q]![count] = 1 - d;
      }
      count++;
    }
  }
  return limits.map((limit, q) => ({ count, exactFrom, rowids, limit, ...(sigmas ? { sigma: sigmas[q]! } : {}) }));
}

/** The rows newer than the blocks, chunk by chunk; null when they lie in more chunks than a search should read. */
function tailRows(db: Database, high: number): { rowid: number; id: string; chunk: number; place: number }[] | null {
  const chunks = db.prepare(`SELECT count(DISTINCT chunk_id) AS n, max(rowid) AS top FROM vectors_vec_rowids WHERE rowid > ?`).get(high) as { n: number; top: number | null };
  if (chunks.n > TAIL_MAX_CHUNKS || (chunks.top ?? 0) > VEC8_MAX_ROWID) return null;
  if (chunks.n === 0) return [];
  return db.prepare(`SELECT rowid AS rowid, id, chunk_id AS chunk, chunk_offset AS place FROM vectors_vec_rowids WHERE rowid > ? ORDER BY chunk_id, chunk_offset`).all(high) as { rowid: number; id: string; chunk: number; place: number }[];
}

// ---------------------------------------------------------------------------------------------------------------
// Rows in falling order of their limit
// ---------------------------------------------------------------------------------------------------------------

/**
 * Indices of `limit` from the highest value down, without sorting what is never asked for: the values fall into 4,096 bands,
 * and a batch is the next bands that hold at least as many rows as wanted, sorted. `only` restricts it to some rows.
 */
export function* fallingOrder(limit: Float64Array, count: number, only?: Uint8Array): Generator<number> {
  let low = Infinity, high = -Infinity;
  for (let i = 0; i < count; i++) {
    if (only && !only[i]) continue;
    const x = limit[i]!;
    if (x < low) low = x;
    if (x > high) high = x;
  }
  if (high === -Infinity) return;
  const BANDS = 4096;
  const scale = high > low ? (BANDS - 1) / (high - low) : 0;
  const band = (i: number) => Math.floor((limit[i]! - low) * scale);
  const sizes = new Uint32Array(BANDS);
  for (let i = 0; i < count; i++) if (!only || only[i]) sizes[band(i)]!++;
  let above = BANDS, wanted = 1024;                                         // bands >= above are given out
  while (above > 0) {
    let from = above, size = 0;
    while (from > 0 && size < wanted) size += sizes[--from]!;
    const batch = new Uint32Array(size);
    let n = 0;
    for (let i = 0; i < count && n < size; i++) {
      if (only && !only[i]) continue;
      const b = band(i);
      if (b >= from && b < above) batch[n++] = i;
    }
    batch.sort((x, y) => limit[y]! - limit[x]! || x - y);
    yield* batch;
    above = from;
    wanted *= 4;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The walks
// ---------------------------------------------------------------------------------------------------------------

/** Point reads against one query, with the shared rules: budget (null), faults and violations (thrown). */
class ExactReader {
  reads = 0;
  private readonly idOf;
  private readonly distanceOf;
  constructor(db: Database, private readonly query: Float32Array, private readonly scores: Vec8Scores) {
    this.idOf = db.prepare(`SELECT id FROM vectors_vec_rowids WHERE rowid = ?`);
    this.distanceOf = db.prepare(`SELECT vec_distance_cosine(embedding, ?) AS d FROM vectors_vec WHERE hash_seq = ?`);
  }
  /** The row's key in this snapshot; null: deleted since it was stored. */
  key(index: number): string | null {
    return (this.idOf.get(this.scores.rowids[index]!) as { id: string } | null)?.id ?? null;
  }
  /** The exact distance; null: the full scan has to answer. */
  distance(index: number, key: string): number | null {
    if (index >= this.scores.exactFrom) return 1 - this.scores.limit[index]!;
    if (++this.reads > MAX_POINT_READS) return null;
    const d = usableDistance((this.distanceOf.get(this.query, key) as { d: unknown } | null)?.d);
    if (d === null) throw new Vec8Fault(key);
    if (1 - d > this.scores.limit[index]!) throw new Vec8Violation(this.query, this.scores.rowids[index]!);
    return d;
  }
}

/**
 * The `k` nearest stored vectors, nearest first, as `embedding MATCH ? AND k = ?` returns them (equal distances: by rowid).
 * Null: the full scan has to answer.
 */
export function nearestRows(db: Database, query: Float32Array, scores: Vec8Scores, k: number, deadline?: MonoDeadline): { hash_seq: string; distance: number }[] | "late" | null {
  const reader = new ExactReader(db, query, scores);
  const held: { hash_seq: string; distance: number; rowid: number }[] = [];
  const before = (a: { distance: number; rowid: number }, b: { distance: number; rowid: number }) => a.distance - b.distance || a.rowid - b.rowid;
  let step = 0;
  for (const index of fallingOrder(scores.limit, scores.count)) {
    if (held.length >= k && scores.limit[index]! < 1 - held[k - 1]!.distance) break;
    if (++step % 16 === 0 && deadline !== undefined && isExpired(deadline)) return "late";
    if (step > MAX_WALKED) return null;
    const key = reader.key(index);
    if (key === null) continue;
    const distance = reader.distance(index, key);
    if (distance === null) return null;
    const row = { hash_seq: key, distance, rowid: scores.rowids[index]! };
    if (held.length >= k && before(row, held[k - 1]!) >= 0) continue;
    let at = held.length;
    while (at > 0 && before(row, held[at - 1]!) < 0) at--;
    held.splice(at, 0, row);
    if (held.length > k) held.pop();
  }
  return held.map(({ hash_seq, distance }) => ({ hash_seq, distance }));
}

export interface WalkedDocument<Row> { row: Row; dist: number }
export interface FilteredWalk<Row> {
  documents: WalkedDocument<Row>[];
  /** Rows looked at. */
  walked: number;
  /** 1, or 2 when the filter's own rows had to be listed. */
  rounds: 1 | 2;
  /** The deadline passed: `documents` holds only those no unseen row can displace. */
  late: boolean;
}

/**
 * The `limit` nearest DOCUMENTS that pass a filter, each with its best fragment. `hydrate` returns the rows of the given
 * fragments whose document passes; `eligible` lists the vec0 rowids of all fragments that do, and is asked only when the
 * filter is narrow. Null: the full scan has to answer.
 */
export function nearestDocumentsIn<Row extends { hash_seq: string; seq: number; filepath: string }>(
  db: Database, query: Float32Array, scores: Vec8Scores, limit: number,
  hydrate: (hits: { hash_seq: string }[]) => Row[], eligible: () => Iterable<number>, deadline?: MonoDeadline,
): FilteredWalk<Row> | null {
  const reader = new ExactReader(db, query, scores);
  const best = new Map<string, WalkedDocument<Row>>();
  const byDistance = (a: WalkedDocument<Row>, b: WalkedDocument<Row>) => a.dist - b.dist || (a.row.filepath < b.row.filepath ? -1 : a.row.filepath > b.row.filepath ? 1 : 0);
  let ranked: WalkedDocument<Row>[] = [];
  let changed = false;
  /** The similarity a row has to reach; -Infinity until `limit` documents are held. */
  const bar = (): number => {
    if (changed) { ranked = [...best.values()].sort(byDistance); changed = false; }
    return ranked.length >= limit ? 1 - ranked[limit - 1]!.dist : -Infinity;
  };
  const expired = () => deadline !== undefined && isExpired(deadline);
  const seen = new Uint8Array(scores.count);
  let walked = 0;
  let rounds: 1 | 2 = 1;

  /** "done", "more" (stopped by `until`), "late", or null. `next` = the highest limit not dealt with. */
  let next = Infinity;
  const walk = (order: Iterable<number>, until: number): "done" | "more" | "late" | null => {
    let slice: number[] = [];
    const flush = (): "done" | "late" | "go" | null => {
      if (slice.length === 0) return "go";
      const keys = new Map<string, number>();
      for (const index of slice) { const key = reader.key(index); if (key !== null) keys.set(key, index); }
      const rows = new Map<string, Row[]>();
      for (const row of hydrate([...keys.keys()].map(hash_seq => ({ hash_seq })))) {
        const same = rows.get(row.hash_seq);
        if (same) same.push(row); else rows.set(row.hash_seq, [row]);
      }
      let read = 0;
      for (const [key, index] of keys) {                                    // in falling order, as sliced
        next = scores.limit[index]!;
        if (next < bar()) return "done";
        const documents = rows.get(key);
        if (!documents) continue;
        if (++read % 16 === 0 && expired()) return "late";
        const dist = reader.distance(index, key);
        if (dist === null) return null;
        for (const row of documents) {
          const held = best.get(row.filepath);
          if (!held || dist < held.dist || (dist === held.dist && row.seq < held.row.seq)) { best.set(row.filepath, { row, dist }); changed = true; }
        }
      }
      walked += slice.length;
      slice = [];
      return "go";
    };
    for (const index of order) {
      if (seen[index]) continue;
      if (slice.length === 0) {
        next = scores.limit[index]!;
        if (next < bar()) return "done";
        if (walked >= until) return "more";
        if (expired()) return "late";
      }
      seen[index] = 1;
      slice.push(index);
      if (slice.length < SLICE) continue;
      const state = flush();
      if (state !== "go") return state;
    }
    const state = flush();
    if (state === "go") next = -Infinity;
    return state === "go" ? "done" : state;
  };

  let state = walk(fallingOrder(scores.limit, scores.count), WALK_BEFORE_ELIGIBILITY);
  if (state === "more" && expired()) state = "late";
  if (state === "more") {
    rounds = 2;
    const allowed = new Set(eligible());
    if (expired()) state = "late";
    else {
      const only = new Uint8Array(scores.count);
      for (let i = 0; i < scores.count; i++) if (!seen[i] && allowed.has(scores.rowids[i]!)) only[i] = 1;
      state = walk(fallingOrder(scores.limit, scores.count, only), MAX_WALKED);
    }
  }
  if (state === null || state === "more") return null;
  bar();
  const settled = state === "late" ? ranked.filter(d => 1 - d.dist > next) : ranked;
  return { documents: settled.slice(0, limit), walked, rounds, late: state === "late" };
}

// ---------------------------------------------------------------------------------------------------------------
// Violations
// ---------------------------------------------------------------------------------------------------------------

let warned = false;

/** This process stops using the tables' present content. */
export function distrustVec8(meta: Vec8Meta): void {
  distrusted.add(contentKey(meta));
  if (warned) return;
  warned = true;
  console.error("[clawmem] fast vector search met a rounding error above its limit; searches use the full scan until the tables are checked again (`clawmem doctor` shows their state)");
}

/**
 * Ask the maintainer for a new audit that includes this query. Best effort, after the search's transaction, never waiting for
 * a lock: a read-only or busy vault only leaves the request out.
 */
export function requestVec8Audit(db: Database, meta: Vec8Meta, query: Float32Array, rowid: number): void {
  if (db.inTransaction) return;
  let wait: number | null = null;
  try {
    wait = (db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;
    db.exec("PRAGMA busy_timeout = 0");
    const request = JSON.stringify({ requested: Buffer.from(query.buffer, query.byteOffset, query.byteLength).toString("base64"), row: rowid });
    // Only for the very content the search saw (`rev` changes with every write of the maintainer), and only the first request.
    // It takes a new `rev` itself: an audit that is under way must not report a result over it.
    db.transaction(() => {
      const posted = db.prepare(`
      UPDATE vec8_meta SET value = ? WHERE key = 'audit' AND substr(value, 1, ?) <> ?
        AND (SELECT count(*) FROM vec8_meta WHERE (key = 'rev' AND value = ?) OR (key = 'marker' AND value = ?) OR (key = 'state' AND value = 'ready')) = 3
      `).run(request, AUDIT_REQUEST.length, AUDIT_REQUEST, String(meta.rev), meta.marker);
      if (posted.changes > 0) db.prepare(`UPDATE vec8_meta SET value = ? WHERE key = 'rev'`).run(String(meta.rev + 1));
    }).immediate();
  } catch { /* the next violation asks again */ } finally {
    if (wait !== null) try { db.exec(`PRAGMA busy_timeout = ${wait}`); } catch { /* closed */ }
  }
}
