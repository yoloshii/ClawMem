/**
 * The reader behind the watcher's vector cache warm-up (see vector-prewarm.ts, which spawns this file).
 *
 * It brings the stored vectors into the OS page cache, which every process shares, so the first vector search after a
 * start does not read them from disk. sqlite-vec keeps the vectors in chunks of 1024, one BLOB each, in the ordinary
 * table `vectors_vec_vector_chunks00`. A cold KNN scan reads those BLOBs one 4 KB page at a time, so most of its time
 * is waiting. Here several threads, each with its own read-only connection, take one chunk at a time.
 *
 * Nothing is computed and nothing is written. The process prints ONE JSON line on stdout and exits:
 *   {"chunks":N,"bytes":N}   the vectors were read (chunks 0: there are none)
 *   {"error":"..."}          with exit code 1
 *
 * Usage: bun vector-prewarm-child.ts <db-path> <limit-ms> <readers>
 */
import { existsSync } from "node:fs";
import { openDatabase } from "./sqlite-guard.ts";

declare const self: Worker;                             // the global scope of a reader thread

/** `substr` loads the whole BLOB; `length` alone is answered from the row header and would read none of it. */
const READ_CHUNK_SQL = `SELECT length(vectors) AS bytes, substr(vectors, -1) AS last FROM vectors_vec_vector_chunks00 WHERE _rowid_ = ?`;
/** The rest of what a scan reads for every chunk: its row ids and its map of used slots. */
const READ_MAPS_SQL = `SELECT count(substr(validity, -1)) + count(substr(rowids, -1)) AS n FROM vectors_vec_chunks`;

type Job = { dbPath: string; ids: number[]; next: SharedArrayBuffer };
type Reply = { chunks: number; bytes: number } | { error: string };

function open(dbPath: string) {
  const db = openDatabase(dbPath, { readonly: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

function readChunks(job: Job): Reply {
  const db = open(job.dbPath);
  try {
    const next = new Int32Array(job.next);
    const read = db.prepare(READ_CHUNK_SQL);
    let chunks = 0, bytes = 0;
    for (let i = Atomics.add(next, 0, 1); i < job.ids.length; i = Atomics.add(next, 0, 1)) {
      const row = read.get(job.ids[i]!) as { bytes: number } | null; // null: a chunk deleted since the list was made
      if (row) { chunks++; bytes += row.bytes; }
    }
    return { chunks, bytes };
  } finally {
    db.close();
  }
}

async function main(dbPath: string, readers: number): Promise<Reply> {
  // TEST-ONLY seam (CLAWMEM_TEST_PREWARM_HOLD): stands in for a slow disk — nothing is read while this file exists.
  const hold = process.env.CLAWMEM_TEST_PREWARM_HOLD;
  while (hold && existsSync(hold)) await Bun.sleep(20);
  const db = open(dbPath);
  let ids: number[];
  try {
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'vectors_vec'`).get()) return { chunks: 0, bytes: 0 };
    ids = (db.prepare(`SELECT _rowid_ AS id FROM vectors_vec_vector_chunks00`).all() as { id: number }[]).map(r => r.id);
    db.prepare(READ_MAPS_SQL).get();
  } finally {
    db.close();
  }
  const next = new SharedArrayBuffer(4);
  const replies = await Promise.all(Array.from({ length: Math.min(readers, ids.length) }, () => new Promise<Reply>((resolve) => {
    const worker = new Worker(import.meta.path);
    worker.onmessage = (e: MessageEvent) => resolve(e.data as Reply);
    worker.onerror = (e: ErrorEvent) => resolve({ error: e.message });
    worker.postMessage({ dbPath, ids, next } satisfies Job);
  })));
  let chunks = 0, bytes = 0;
  for (const r of replies) {
    if ("error" in r) return r;
    chunks += r.chunks;
    bytes += r.bytes;
  }
  return { chunks, bytes };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

if (Bun.isMainThread) {
  const [dbPath, limit, readers] = process.argv.slice(2);
  // The watcher kills this process at the same limit; the timer is for a watcher that died first.
  setTimeout(() => process.exit(1), Number(limit));
  const reply = await main(dbPath!, Number(readers)).catch((e): Reply => ({ error: message(e) }));
  console.log(JSON.stringify(reply));
  process.exit("error" in reply ? 1 : 0);
} else {
  self.onmessage = (e: MessageEvent) => {
    let reply: Reply;
    try { reply = readChunks(e.data as Job); } catch (err) { reply = { error: message(err) }; }
    postMessage(reply);
  };
}
