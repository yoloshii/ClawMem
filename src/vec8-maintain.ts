/**
 * Fast vector search on a large vault: the writer of the derived tables that vec8.ts reads.
 *
 * It runs in a process of its own (vec8-child.ts). Everything it writes can be written again from `vectors_vec`, so its
 * rules are about not disturbing anybody: at most eight blocks (about 5 MB) per write transaction, all computing outside of
 * them, a pause between two, and an end when somebody keeps the write-ahead log from being emptied.
 *
 * vec0 numbers its rows with AUTOINCREMENT and ClawMem replaces a vector by DELETE and INSERT, so what a rowid stands for
 * never changes while the table lives. Following the table is therefore: append the rows above the highest one stored;
 * clear out blocks whose rows are mostly deleted. A table that was dropped and made again is noticed by its marker
 * (VEC8_MARKER_KEY), a key in vec0's own `_info` table, which goes with it.
 *
 * Two maintainers cannot mix: every write transaction checks that `rev` is the one this run last saw.
 */
import type { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { openDatabase } from "./sqlite-guard.ts";
import { isoNow } from "./clock.ts";
import { storedVector, usableDistance, VecPoisonError } from "./vector-guard.ts";
import { acquireHealthLock, openProducerConnection } from "./vector-health-producer.ts";
import { healthStatusOf, readHealthRow } from "./vector-health-verdict.ts";
import {
  blockColumns, encodeRow, errorInSigmas, nearestRows, paddedWidth, readVec8Meta, scoreAll, TAIL_MAX_CHUNKS, vec8Off, vec8TablesExist, Vec8Fault, Vec8Violation, vectorTableMarker,
  VEC8_FORMAT, VEC8_MARKER_KEY, VEC8_MAX_DIMS, VEC8_MAX_ROWID, VEC8_ROWS, VEC8_SIGMAS, type Vec8Meta,
} from "./vec8.ts";
import { vec8Kernel } from "./vec8-kernel.ts";

const MB = 1024 * 1024;
/** Stored vectors of this size and more get the tables; a full scan of less takes a few tenths of a second. */
export const VEC8_BUILD_BYTES = 512 * MB;
/** Below this they are cleared again. */
export const VEC8_DROP_BYTES = 384 * MB;
const TAIL_ROWS = 1024;
const BLOCKS_PER_WRITE = 8;
/** One read transaction of a build goes through at most this many of sqlite-vec's chunks (1,024 vectors each). Many deleted rows can leave one row in each. */
const CHUNKS_PER_READ = 32;
const PAUSE_MS = 25;
const WAL_LIMIT = 256 * MB;
const WAL_WAIT_MS = 600_000;
const AUDIT_QUERIES = 16;
/** Fewer sample searches than this (the others met too many equal vectors) say too little. */
const AUDIT_MINIMUM = 4;
const AUDIT_DEPTH = 60;
const AUDIT_ROWS = 256;

export interface Vec8Limits { buildBytes: number; dropBytes: number }
/** CLAWMEM_VEC8_MIN_MB moves the threshold (whole megabytes, 0 = every vault with vectors); the lower one follows at three quarters. */
export function vec8Limits(raw = process.env.CLAWMEM_VEC8_MIN_MB): Vec8Limits {
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? { buildBytes: n * MB, dropBytes: Math.floor(n * 0.75) * MB } : { buildBytes: VEC8_BUILD_BYTES, dropBytes: VEC8_DROP_BYTES };
}

export type Vec8Task = "clear" | "start" | "append" | "compact" | "audit";
export interface Vec8Work {
  task: Vec8Task | null;
  /** For the doctor and the log. */
  why: string;
  meta: Vec8Meta | null;
  vectors: number;
  tail: number;
  garbage: number;
  /** The vault is large enough for the tables and they are not switched off. */
  wanted: boolean;
}

interface VectorTable { dims: number; rows: number; top: number; marked: string | null; hasInfo: boolean }

function vectorTable(db: Database): VectorTable | null {
  const ddl = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'vectors_vec'`).get() as { sql: string } | null;
  const dims = Number(ddl?.sql.match(/float\s*\[\s*(\d+)\s*\]/i)?.[1] ?? NaN);
  if (!Number.isInteger(dims)) return null;
  const { rows, top } = db.prepare(`SELECT count(*) AS rows, coalesce(max(rowid), 0) AS top FROM vectors_vec_rowids`).get() as { rows: number; top: number };
  const hasInfo = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vectors_vec_info'`).get();
  return { dims, rows, top, marked: vectorTableMarker(db), hasInfo };
}

/** What the tables need next, and why. The ONE place that decides it: the watcher, `clawmem embed`, the doctor and the child ask here. */
export function vec8Work(db: Database, limits: Vec8Limits = vec8Limits()): Vec8Work {
  return db.transaction((): Vec8Work => {
    const table = vectorTable(db);
    const present = vec8TablesExist(db);
    const meta = readVec8Meta(db);
    const holds = present && !!db.prepare(`SELECT 1 FROM vec8_block LIMIT 1`).get();
    const base = { meta, vectors: table?.rows ?? 0, tail: 0, garbage: 0, wanted: false };
    const none = (why: string): Vec8Work => ({ ...base, task: null, why });
    const clear = (why: string): Vec8Work => holds || meta?.state === "ready" ? { ...base, task: "clear", why } : none(why);
    if (vec8Off()) return none("off (CLAWMEM_VEC8=off)");
    if (!table || table.rows === 0) return clear("no stored vectors");
    const bytes = table.rows * table.dims * 4;
    if (bytes < limits.dropBytes || (bytes < limits.buildBytes && !holds)) return clear(`${Math.round(bytes / MB)} MB of vectors: a full scan is fast`);
    base.wanted = true;
    if (!vec8Kernel()) return none("this engine has no WebAssembly SIMD");
    if (!table.hasInfo) return none("the vector table was made by an older sqlite-vec; `clawmem embed --force` makes it again");
    if (table.dims > VEC8_MAX_DIMS || table.top > VEC8_MAX_ROWID) return clear("the vector table is outside the supported size");
    const identity = !meta ? "not built yet"
      : meta.format !== VEC8_FORMAT ? "another format"
      : meta.dims !== table.dims ? "another dimension"
      : !table.marked || table.marked !== meta.marker ? "the vector table was made again" : null;
    if (identity) return { ...base, task: holds ? "clear" : "start", why: identity };
    if (meta!.state === "stale") return { ...base, task: holds ? "clear" : "start", why: "cleared, to be built again" };
    if (meta!.state === "unfit") {
      const repaired = meta!.blocked !== undefined && !db.prepare(`SELECT 1 FROM vectors_vec_rowids WHERE rowid = ?`).get(meta!.blocked);
      return repaired ? { ...base, task: holds ? "clear" : "start", why: "the damaged vector is gone" } : none(meta!.reason ?? "unfit");
    }
    const { tail, chunks } = db.prepare(`SELECT count(*) AS tail, count(DISTINCT chunk_id) AS chunks FROM vectors_vec_rowids WHERE rowid > ?`).get(meta!.high) as { tail: number; chunks: number };
    const garbage = Math.max(0, meta!.rows - (table.rows - tail));
    const known = { ...base, tail, garbage };
    if (meta!.state === "building") return { ...known, task: tail > 0 ? "append" : "audit", why: tail > 0 ? "being built" : "built, not audited yet" };
    if (tail > TAIL_ROWS || chunks > TAIL_MAX_CHUNKS) return { ...known, task: "append", why: `${tail} new vectors` };
    if (garbage * 4 > meta!.rows) return { ...known, task: "compact", why: `${garbage} of ${meta!.rows} rows deleted` };
    const audit = parseAudit(meta!.audit);
    if (!audit || audit.requested) return { ...known, task: "audit", why: audit ? "a search met a rounding error above the limit" : "not audited" };
    if (meta!.rows > audit.rows * 1.25) return { ...known, task: "audit", why: "grown by a quarter since the last audit" };
    return { ...known, task: null, why: "up to date" };
  })();
}

interface Audit { rows: number; worst: number; at: string; requested?: string; /** The vec0 rowid the request complains about. */ row?: number }
function parseAudit(raw: string | undefined): Audit | null {
  try {
    const value = JSON.parse(raw ?? "null") as Audit | null;
    return value && (value.requested !== undefined || (Number.isFinite(value.rows) && Number.isFinite(value.worst))) ? value : null;
  } catch { return null; }
}

/** One line for the doctor and the log. */
export function describeVec8(work: Vec8Work): string {
  const { meta, tail, garbage } = work;
  if (!meta || meta.state !== "ready") return meta?.state === "unfit" ? `not used: ${meta.reason ?? "unfit"} (\`clawmem repair vec8\` builds it again)` : `not in use: ${work.why}`;
  const audit = parseAudit(meta.audit);
  return `${meta.rows - garbage} vectors, ${tail} newer ones read directly, ${garbage} deleted${audit && !audit.requested ? `; audit: largest rounding error ${audit.worst.toFixed(1)} of ${VEC8_SIGMAS} sigma` : ""}${work.task ? `; next: ${work.why}` : ""}`;
}

export type Vec8Outcome = { status: "done" | "nothing" | "busy" | "taken-over"; why: string; tasks: Vec8Task[] } | { status: "failed"; why: string; tasks: Vec8Task[] };

export interface MaintainOptions {
  limits?: Vec8Limits;
  pauseMs?: number;
  /** `clawmem repair vec8`: forget the present tables, an `unfit` verdict included. */
  rebuild?: boolean;
  walLimit?: number;
  walWaitMs?: number;
  /** TEST-ONLY: called before every write transaction. */
  beforeWrite?: (task: Vec8Task) => void;
  /** TEST-ONLY: called after every committed write. */
  afterWrite?: (task: Vec8Task) => void;
  log?: (line: string) => void;
}

class TakenOver extends Error {}
class WalStuck extends Error {}
class Unfit extends Error { constructor(message: string, readonly rowid: number) { super(message); } }

/**
 * Creating the tables takes the lock of the stored-vector health check for a moment, and an automatic check that found it taken has
 * given up for good. True while a vault with the tables has no verdict and the check has attempts left: the child process then
 * starts the check once more at the end of its run. The watcher asks too, also when the tables need nothing, because a child may
 * have died before it came to that. (Two checks never run at once.)
 */
export function healthCheckOwed(vault: string | Database): boolean {
  let own: Database | null = null;
  try {
    const db = typeof vault === "string" ? own = openDatabase(vault, { readonly: true }) : vault;
    return vec8TablesExist(db) && healthStatusOf(readHealthRow(db).row).kind === "unchecked";
  } catch { return false; } finally { own?.close(); }
}

/** Do everything `vec8Work` names, until it names nothing. Never throws. */
export async function maintainVec8(vaultPath: string, options: MaintainOptions = {}): Promise<Vec8Outcome> {
  const tasks: Vec8Task[] = [];
  let db: Database | null = null;
  try {
    db = openProducerConnection(vaultPath);
    const run = new Maintainer(db, vaultPath, options);
    if (options.rebuild) await run.forget();
    for (let last = ""; ; ) {
      const work = vec8Work(db, options.limits ?? vec8Limits());
      if (!work.task) return { status: tasks.length > 0 ? "done" : "nothing", why: work.why, tasks };
      // The same task with nothing changed in between would go on for ever.
      const state = `${work.task}/${work.meta?.rev}/${work.tail}`;
      if (state === last) return { status: "failed", why: `no progress: ${work.why}`, tasks };
      last = state;
      if (tasks[tasks.length - 1] !== work.task) tasks.push(work.task);
      if (!(await run.do(work))) return { status: "busy", why: "the stored-vector health check is running; next time", tasks };
    }
  } catch (e) {
    if (e instanceof TakenOver) return { status: "taken-over", why: "another process maintains the tables", tasks };
    if (e instanceof WalStuck) return { status: "busy", why: "a long-running reader keeps the write-ahead log from being emptied; next time", tasks };
    const why = (e as Error).message;
    return /SQLITE_BUSY|database is locked/i.test(why) ? { status: "busy", why, tasks } : { status: "failed", why, tasks };
  } finally {
    db?.close();
  }
}

/** The stored vector, or null when the rules for stored vectors (vector-guard.ts) refuse it. */
function usableVector(blob: Uint8Array, dims: number, context: string): Float32Array | null {
  try { return storedVector(blob, dims, { context }); } catch (e) {
    if (e instanceof VecPoisonError) return null;
    throw e;
  }
}

interface NewBlock { n: number; rowids: Int32Array; inv: Float32Array; err: Float32Array; v: Int8Array }

class Maintainer {
  private readonly pauseMs: number;
  constructor(private readonly db: Database, private readonly vaultPath: string, private readonly options: MaintainOptions) {
    this.pauseMs = options.pauseMs ?? PAUSE_MS;
  }

  /** False: could not start now. */
  async do(work: Vec8Work): Promise<boolean> {
    switch (work.task) {
      case "clear": await this.clear(work.meta); return true;
      case "start": return this.start();
      case "append": await this.append(work.meta!); return true;
      case "compact": await this.compact(work.meta!); return true;
      case "audit": this.audit(work.meta!); return true;
      default: return true;
    }
  }

  /**
   * One short write transaction. `meta`: the state this run last saw or made; null: whatever is there. Returns the state it left:
   * the next write is checked against exactly that, so nobody's work in between is taken for this run's own.
   */
  private write(task: Vec8Task, meta: Vec8Meta | null, body: () => void, changes: Partial<Record<"format" | "marker" | "dims" | "high" | "rows" | "state" | "reason" | "blocked" | "audit", string | number | null>>, db: Database = this.db): Vec8Meta {
    this.options.beforeWrite?.(task);
    const after = db.transaction(() => {
      const current = readVec8Meta(db);
      if (meta && (current?.rev !== meta.rev || current.marker !== meta.marker)) throw new TakenOver();
      if (meta && meta.state !== "stale" && task !== "clear" && vectorTableMarker(db) !== meta.marker) throw new TakenOver();
      body();
      const set = db.prepare(`INSERT INTO vec8_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
      const drop = db.prepare(`DELETE FROM vec8_meta WHERE key = ?`);
      for (const [key, value] of Object.entries(changes)) if (value === null) drop.run(key); else set.run(key, String(value));
      set.run("rev", String((current?.rev ?? 0) + 1));
      return readVec8Meta(db);
    }).immediate();
    if (!after) throw new TakenOver();
    this.options.afterWrite?.(task);
    return after;
  }

  /** Between two writes: let others in. */
  private async pause(): Promise<void> {
    await Bun.sleep(this.pauseMs);
    await this.room();
  }

  /**
   * Before a write: wait while a long reader keeps the write-ahead log from being used again. The
   * file's size says nothing (SQLite does not shrink it), so above the limit a checkpoint, which waits for nobody, tells how
   * much of the log is in use and how much of that could be copied back.
   */
  private async room(): Promise<void> {
    const limit = this.options.walLimit ?? WAL_LIMIT;
    const size = () => { try { return statSync(`${this.vaultPath}-wal`).size; } catch { return 0; } };
    const page = (this.db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    for (let waited = 0; size() > limit; waited += 1000) {
      const r = this.db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { log: number; checkpointed: number } | null;
      if (!r || (r.log - r.checkpointed) * page <= limit) return;
      if (waited >= (this.options.walWaitMs ?? WAL_WAIT_MS)) throw new WalStuck();
      await Bun.sleep(1000);
    }
  }

  async forget(): Promise<void> {
    if (vec8TablesExist(this.db)) await this.clear(readVec8Meta(this.db));
  }

  private async clear(meta: Vec8Meta | null): Promise<void> {
    // Unused first, in one small write; the blocks go afterwards.
    await this.room();
    let current = meta?.state === "stale" ? meta
      : this.write("clear", meta, () => { /* only the state */ }, { state: "stale", dims: meta?.dims ?? 0, high: 0, rows: 0, reason: null, blocked: null, audit: null });
    for (;;) {
      const ids = (this.db.prepare(`SELECT id FROM vec8_block ORDER BY id LIMIT ?`).all(BLOCKS_PER_WRITE) as { id: number }[]).map(r => r.id);
      if (ids.length === 0) return;
      const drop = this.db.prepare(`DELETE FROM vec8_block WHERE id = ?`);
      current = this.write("clear", current, () => { for (const id of ids) drop.run(id); }, {});
      await this.pause();
    }
  }

  private start(): boolean {
    if (!vec8TablesExist(this.db)) {
      // The health check gives up when the schema changes under it, and would lose one of its attempts.
      const lock = acquireHealthLock(this.vaultPath, 0);
      if (!lock) return false;
      // While this process holds the check's lock it waits for nobody.
      this.db.exec("PRAGMA busy_timeout = 100");
      try {
        this.db.transaction(() => {
          this.db.exec(`CREATE TABLE IF NOT EXISTS vec8_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
          this.db.exec(`CREATE TABLE IF NOT EXISTS vec8_block (id INTEGER PRIMARY KEY, n INTEGER NOT NULL, rowids BLOB NOT NULL, inv BLOB NOT NULL, err BLOB NOT NULL, v BLOB NOT NULL)`);
        }).immediate();
      } finally {
        lock.release();
        this.db.exec("PRAGMA busy_timeout = 5000");
      }
    }
    const marker = crypto.randomUUID();
    // SQLite guards a virtual table's own tables against writes on every connection that knows its module (Bun opens them in
    // defensive mode). So the marker goes in through a connection that never loads sqlite-vec; to it they are ordinary tables.
    const plain = openDatabase(this.vaultPath, { readwrite: true, create: false });
    try {
      plain.exec("PRAGMA busy_timeout = 5000");
      const meta = readVec8Meta(plain);
      this.write("start", meta?.state === "stale" ? meta : null, () => {
        if (plain.prepare(`SELECT 1 FROM vec8_block LIMIT 1`).get()) throw new TakenOver();
        const table = vectorTable(plain);
        if (!table?.hasInfo) throw new TakenOver();                          // dropped since the look
        plain.prepare(`INSERT INTO vectors_vec_info (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(VEC8_MARKER_KEY, marker);
        plain.prepare(`INSERT INTO vec8_meta (key, value) VALUES ('dims', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(String(table.dims));
      }, { format: VEC8_FORMAT, marker, high: 0, rows: 0, state: "building", reason: null, blocked: null, audit: null }, plain);
    } finally {
      plain.close();
    }
    return true;
  }

  private async append(first: Vec8Meta): Promise<void> {
    const { dims } = first;
    let meta = first;
    await this.room();
    const lastBlock = this.db.prepare(`SELECT id, n, rowids, inv, err, v FROM vec8_block ORDER BY id DESC LIMIT 1`);
    const newer = this.db.prepare(`SELECT rowid AS rowid, id, chunk_id AS chunk, chunk_offset AS place FROM vectors_vec_rowids WHERE rowid > ? ORDER BY rowid LIMIT ?`);
    const chunkOf = this.db.prepare(`SELECT vectors FROM vectors_vec_vector_chunks00 WHERE rowid = ?`);
    for (;;) {
      // The last block is filled up before new ones are made.
      let partial = lastBlock.get() as StoredBlock | null;
      if (partial && partial.n >= VEC8_ROWS) partial = null;
      const room = BLOCKS_PER_WRITE * VEC8_ROWS - (partial?.n ?? 0);
      const { batch, more } = this.db.transaction(() => {
        const rows = newer.all(meta.high, room) as { rowid: number; id: string; chunk: number; place: number }[];
        const batch: { rowid: number; id: string; vector: Float32Array | null }[] = [];
        // One chunk is held at a time (10 MB with 2,560 dimensions), and each vector is copied out of it.
        let chunk = -1, blob: Uint8Array | null = null, read = 0;
        for (const row of rows) {
          if (row.chunk !== chunk) {
            if (read++ === CHUNKS_PER_READ) break;
            chunk = row.chunk;
            blob = (chunkOf.get(chunk) as { vectors: Uint8Array } | null)?.vectors ?? null;
          }
          const from = row.place * dims * 4;
          batch.push({ rowid: row.rowid, id: row.id, vector: blob ? usableVector(blob.slice(from, from + dims * 4), dims, row.id) : null });
        }
        return { batch, more: batch.length < rows.length || rows.length === room };
      })();
      if (batch.length === 0) return;
      const packer = new Packer(dims);
      if (partial) packer.take(partial, () => true);
      try {
        for (const { rowid, id, vector } of batch) {
          if (!vector || !packer.add(rowid, vector)) throw new Unfit(`the stored vector of ${id} is not usable (\`clawmem doctor --vectors --full\` lists such vectors)`, rowid);
        }
      } catch (e) {
        if (!(e instanceof Unfit)) throw e;
        this.write("append", meta, () => { /* only the state */ }, { state: "unfit", reason: e.message, blocked: e.rowid });
        return;
      }
      const blocks = packer.finish(), replaced = partial;
      meta = this.write("append", meta, () => {
        if (replaced) this.db.prepare(`DELETE FROM vec8_block WHERE id = ?`).run(replaced.id);
        this.insert(blocks);
      }, { high: batch[batch.length - 1]!.rowid, rows: meta.rows + batch.length });
      if (!more) return;
      await this.pause();
    }
  }

  private insert(blocks: NewBlock[]): void {
    const bytes = (a: Int32Array | Float32Array | Int8Array) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const put = this.db.prepare(`INSERT INTO vec8_block (id, n, rowids, inv, err, v) VALUES ((SELECT coalesce(max(id), 0) + 1 FROM vec8_block), ?, ?, ?, ?, ?)`);
    for (const b of blocks) put.run(b.n, bytes(b.rowids), bytes(b.inv), bytes(b.err), bytes(b.v));
  }

  /** Rewrite the blocks of which more than a quarter is deleted. */
  private async compact(first: Vec8Meta): Promise<void> {
    let meta = first;
    await this.room();
    const live = new Set((this.db.prepare(`SELECT rowid AS rowid FROM vectors_vec_rowids WHERE rowid <= ?`).all(meta.high) as { rowid: number }[]).map(r => r.rowid));
    const thin: number[] = [];
    for (const b of this.db.prepare(`SELECT id, n, rowids FROM vec8_block ORDER BY id`).iterate() as Iterable<{ id: number; n: number; rowids: Uint8Array }>) {
      const dead = blockColumns({ rowids: b.rowids, inv: b.rowids, err: b.rowids }).rowids.reduce((n, r) => n + (live.has(r) ? 0 : 1), 0);
      if (dead * 4 > b.n) thin.push(b.id);
    }
    const read = this.db.prepare(`SELECT id, n, rowids, inv, err, v FROM vec8_block WHERE id = ?`);
    const drop = this.db.prepare(`DELETE FROM vec8_block WHERE id = ?`);
    for (let at = 0; at < thin.length; at += BLOCKS_PER_WRITE) {
      const ids = thin.slice(at, at + BLOCKS_PER_WRITE);
      const packer = new Packer(meta.dims);
      let before = 0;
      for (const id of ids) {
        const block = read.get(id) as StoredBlock | null;
        if (!block) throw new TakenOver();
        before += block.n;
        packer.take(block, rowid => live.has(rowid));
      }
      const blocks = packer.finish(), after = blocks.reduce((n, b) => n + b.n, 0);
      meta = this.write("compact", meta, () => { for (const id of ids) drop.run(id); this.insert(blocks); }, { rows: meta.rows - before + after });
      await this.pause();
    }
  }

  /**
   * Samples, not a proof: stored vectors (and the query a search complained about) as queries, the fast answer against the
   * full scan's in one snapshot, and the rounding error of rows picked at random, against sqlite-vec's own distances.
   */
  private audit(meta: Vec8Meta): void {
    const db = this.db;
    const queries: Float32Array[] = [];
    const complaint = parseAudit(meta.audit);
    if (complaint?.requested) {
      const query = usableVector(new Uint8Array(Buffer.from(complaint.requested, "base64")), meta.dims, "audit request");
      if (query) queries.push(query);
    }
    const pick = db.prepare(`SELECT id FROM vectors_vec_rowids WHERE rowid >= ? ORDER BY rowid LIMIT 1`);
    const vectorOf = db.prepare(`SELECT embedding FROM vectors_vec WHERE hash_seq = ?`);
    let worst = 0, over = 0, compared = 0;
    let complaintOpen = queries.length > 0 && complaint?.row !== undefined;
    const exact = db.prepare(`SELECT hash_seq, distance FROM vectors_vec WHERE embedding MATCH ? AND k = ?`);
    const keyOf = db.prepare(`SELECT id FROM vectors_vec_rowids WHERE rowid = ?`);
    const distanceOf = db.prepare(`SELECT vec_distance_cosine(embedding, ?) AS d FROM vectors_vec WHERE hash_seq = ?`);
    /** `blocked`: ONE stored vector is the reason, so the tables are built again when it is gone. */
    const fail = (reason: string, blocked: number | null = null) => this.write("audit", meta, () => { /* only the state */ }, { state: "unfit", reason, blocked });
    const uncomparable = (id: string | undefined): Problem => {
      const at = id === undefined ? null : db.prepare(`SELECT rowid AS rowid FROM vectors_vec_rowids WHERE id = ?`).get(id) as { rowid: number } | null;
      return { reason: `a stored vector that cannot be compared${id === undefined ? "" : ` (${id})`}`, ...(at ? { blocked: at.rowid } : {}) };
    };
    for (let i = 0; compared < AUDIT_QUERIES && i < AUDIT_QUERIES * 3; i++) {
      let query = queries[i];
      if (!query) {
        const at = pick.get(1 + Math.floor(Math.random() * Math.max(1, meta.high))) as { id: string } | null;
        const row = at && vectorOf.get(at.id) as { embedding: Uint8Array } | null;
        query = row ? usableVector(row.embedding, meta.dims, "audit") ?? undefined : undefined;
        if (!query) continue;
      }
      const problem = db.transaction((): Problem | null => {
        let scores: ReturnType<typeof scoreAll>;
        try { scores = scoreAll(db, meta, [query!], { sigma: true }); } catch (e) {
          if (e instanceof Vec8Fault) return uncomparable(e.hashSeq);        // among the rows newer than the blocks
          throw e;
        }
        if (!scores || scores === "late") return null;
        const [s] = scores;
        /** False: the row is there and cannot be compared. */
        const check = (at: number): boolean => {
          const key = keyOf.get(s!.rowids[at]!) as { id: string } | null;
          if (!key) return true;                                            // deleted since
          const d = usableDistance((distanceOf.get(query!, key.id) as { d: unknown } | null)?.d);
          if (d === null) return false;
          worst = Math.max(worst, errorInSigmas(1 - d, s!.limit[at]!, s!.sigma![at]!));
          return true;
        };
        const tooFar = (): Problem | null => worst > VEC8_SIGMAS ? { reason: `a rounding error of ${worst.toFixed(1)} sigma` } : null;
        // First the very row a search complained about, wherever it stands in this query's order. (Deleted since: nothing to see.)
        if (complaintOpen && query === queries[0]) {
          const at = s!.rowids.indexOf(complaint!.row!);
          complaintOpen = at >= 0 && at < s!.exactFrom && !check(at);
          if (complaintOpen) return uncomparable((keyOf.get(complaint!.row!) as { id: string } | null)?.id);
          if (tooFar()) return tooFar();
        }
        let fast: ReturnType<typeof nearestRows>;
        try { fast = nearestRows(db, query!, s!, AUDIT_DEPTH); } catch (e) {
          if (e instanceof Vec8Violation) return { reason: "a rounding error above the limit" };
          if (e instanceof Vec8Fault) return uncomparable(e.hashSeq);
          throw e;
        }
        if (fast === null || fast === "late") { over++; return null; }
        const full = exact.all(query!, AUDIT_DEPTH) as { hash_seq: string; distance: number | null }[];
        const damaged = full.find(r => usableDistance(r.distance) === null);
        if (damaged) return uncomparable(damaged.hash_seq);
        if (full.length !== fast.length || full.some((r, n) => Math.abs(r.distance! - (fast as { distance: number }[])[n]!.distance) > 1e-6)) return { reason: "a sample search differs from the full scan" };
        for (let n = 0; n < AUDIT_ROWS && s!.exactFrom > 0; n++) check(Math.floor(Math.random() * s!.exactFrom));
        compared++;
        return tooFar();
      })();
      if (problem) { fail(`the audit found ${problem.reason}`, problem.blocked); return; }
    }
    if (complaintOpen) { fail("the row a search complained about could not be examined"); return; }
    if (compared < AUDIT_MINIMUM) { fail(over > 0 ? "every sample search met too many nearly equal vectors" : "too few sample searches could be made"); return; }
    this.write("audit", meta, () => { /* only the state */ }, { state: "ready", reason: null, audit: JSON.stringify({ rows: meta.rows, worst, at: isoNow() }) });
  }
}

interface Problem { reason: string; blocked?: number }
interface StoredBlock { id: number; n: number; rowids: Uint8Array; inv: Uint8Array; err: Uint8Array; v: Uint8Array }

/** Packs rows into blocks of VEC8_ROWS. */
class Packer {
  private readonly blocks: NewBlock[] = [];
  private readonly width: number;
  constructor(dims: number) { this.width = paddedWidth(dims); }
  private slot(): NewBlock {
    let block = this.blocks[this.blocks.length - 1];
    if (!block || block.n === VEC8_ROWS) {
      block = { n: 0, rowids: new Int32Array(VEC8_ROWS), inv: new Float32Array(VEC8_ROWS), err: new Float32Array(VEC8_ROWS), v: new Int8Array(VEC8_ROWS * this.width) };
      this.blocks.push(block);
    }
    return block;
  }
  /** False: the vector has no direction. */
  add(rowid: number, vector: Float32Array): boolean {
    const block = this.slot(), at = block.n;
    const code = encodeRow(vector, block.v.subarray(at * this.width, (at + 1) * this.width));
    if (!code) return false;
    block.rowids[at] = rowid;
    block.inv[at] = code.inv;
    block.err[at] = code.err;
    block.n++;
    return true;
  }
  take(stored: StoredBlock, keep: (rowid: number) => boolean): void {
    const { rowids, inv, err } = blockColumns(stored);
    const rows = new Int8Array(stored.v.buffer, stored.v.byteOffset, stored.v.byteLength);
    for (let i = 0; i < stored.n; i++) {
      if (!keep(rowids[i]!)) continue;
      const block = this.slot(), at = block.n++;
      block.rowids[at] = rowids[i]!;
      block.inv[at] = inv[i]!;
      block.err[at] = err[i]!;
      block.v.set(rows.subarray(i * this.width, (i + 1) * this.width), at * this.width);
    }
  }
  finish(): NewBlock[] {
    return this.blocks.filter(b => b.n > 0).map(b => ({ n: b.n, rowids: b.rowids.slice(0, b.n), inv: b.inv.slice(0, b.n), err: b.err.slice(0, b.n), v: b.v.slice(0, b.n * this.width) }));
  }
}
