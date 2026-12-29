/**
 * Recording the stored-vector health verdict.
 *
 * Three producers record a verdict in the vault's `vault_flags` row `vector-health`:
 *  - "auto": the watcher's automatic check (through the supervisor). It scans only a vault with NO verdict, and at most
 *    AUTO_ATTEMPTS_MAX times: each attempt is RESERVED (committed) before its scan starts, so a scan that is killed
 *    still counts. The scan is paged (short read transactions). A failure records its error; the attempt stays counted.
 *  - "doctor": `clawmem doctor --full`. Always scans (one read transaction, an exact snapshot) and records. Reserves
 *    nothing; a failure leaves the row as it was.
 *  - "repair": `clawmem repair vectors --run`, after its repair: the same as "doctor".
 *
 * Every producer holds the producer lock from before its scan's first read through publication: an OS file lock
 * taken through SQLite on `<realpath(vault)>.vector-health.lock` (BEGIN EXCLUSIVE; the OS releases it when the process
 * dies). It uses ONE connection to the vault for the row read, every page and the publication, and never reopens the
 * path. Publication is a compare-and-swap on the row as read, inside one write transaction that also checks the
 * table's schema version and dimension, and that the vault path still names the file this connection opened.
 */
import { existsSync, realpathSync, statSync } from "fs";
import type { Database } from "bun:sqlite";
import { getVecTableDim, loadVecExtension } from "./store.ts";
import { openDatabase } from "./sqlite-guard.ts";
import { isoNow } from "./clock.ts";
import {
  AUTO_ATTEMPTS_MAX, VECTOR_HEALTH_FLAG, notePublishedHealth, readHealthRow,
  type HealthMarker, type HealthRead, type HealthRow, type HealthVerdict,
} from "./vector-health-verdict.ts";
import {
  scanVectorHealth, scanVectorHealthPaged, schemaVersion, type PagedScanOptions, type VectorScanReport,
} from "./vector-health.ts";
import pkg from "../package.json" with { type: "json" };

export type Producer = "auto" | "doctor" | "repair";

export const LOCK_SUFFIX = ".vector-health.lock";
export const LOCK_WAIT_MS = 60_000;

// ---------------------------------------------------------------------------------------------------------------
// The producer lock
// ---------------------------------------------------------------------------------------------------------------

export interface HealthLock { path: string; release: () => void }

/**
 * Every lock this process holds, until released. Probe (2026-11-28): a lock object nothing references any more can
 * have its SQLite handle finalized by the runtime, which releases the OS lock under a producer that is still running.
 * This set keeps each handle reachable until `release()`.
 */
const heldLocks = new Set<object>();

export function lockPathFor(vaultPath: string): string {
  return realpathSync(vaultPath) + LOCK_SUFFIX;
}

/**
 * Take the producer lock. `waitMs` 0: one try (the automatic producer). Null when another process holds it.
 * The lock file is created once and never unlinked or renamed, so every producer locks the same file.
 */
export function acquireHealthLock(vaultPath: string, waitMs: number): HealthLock | null {
  const path = lockPathFor(vaultPath);
  const db = openDatabase(path, { create: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(waitMs))}`);
    db.exec("BEGIN EXCLUSIVE");
  } catch (e) {
    db.close();
    if (/database is locked|SQLITE_BUSY/i.test((e as Error).message)) return null;
    throw e;
  }
  let held = true;
  const lock: HealthLock & { db: typeof db } = {
    path,
    db,
    release: () => {
      if (!held) return;
      held = false;
      heldLocks.delete(lock);
      try { db.exec("ROLLBACK"); } catch { /* over already */ }
      db.close();
    },
  };
  heldLocks.add(lock);
  return lock;
}

// ---------------------------------------------------------------------------------------------------------------
// The row: compare-and-swap writes
// ---------------------------------------------------------------------------------------------------------------

/** Inside the caller's write transaction: replace the row only if it is still `expected` (null: absent). */
function swapRow(db: Database, expected: string | null, next: HealthRow): boolean {
  const now = isoNow();
  const raw = JSON.stringify(next);
  if (expected === null) {
    return db.prepare(`INSERT OR IGNORE INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)`)
      .run(VECTOR_HEALTH_FLAG, raw, now).changes === 1;
  }
  return db.prepare(`UPDATE vault_flags SET value = ?, updated_at = ? WHERE flag = ? AND value = ?`)
    .run(raw, now, VECTOR_HEALTH_FLAG, expected).changes === 1;
}

function casWrite(db: Database, expected: string | null, next: HealthRow, check?: () => void): boolean {
  let ok = false;
  try {
    db.transaction(() => {
      check?.();
      ok = swapRow(db, expected, next);
    }).immediate();
  } catch (e) {
    if (e instanceof PublishRefused) return false;    // the check refused: the transaction rolled back
    throw e;
  }
  if (ok) notePublishedHealth(db, next);
  return ok;
}

const generationAfter = (read: HealthRead) => (read.row?.generation ?? 0) + 1;

// ---------------------------------------------------------------------------------------------------------------
// The producer
// ---------------------------------------------------------------------------------------------------------------

export type ProducerOutcome =
  | { status: "recorded"; verdict: HealthVerdict; report: VectorScanReport; passMs?: { keys: number; orphans: number } }
  | { status: "skipped"; reason: "verdict-exists" | "attempts-used" | "busy" | "reservation-lost" | "no-vault" }
  | { status: "failed"; error: string; report?: VectorScanReport };

export interface ProducerOptions {
  /** Paged-scan options of the automatic producer (seams and limits for tests). */
  paged?: PagedScanOptions;
  /** The lock wait of doctor/repair (default 60 s). */
  lockWaitMs?: number;
  /** A seam for tests: called after the row read, before the automatic producer's reservation. */
  beforeReserve?: () => void;
  /** A seam for tests: called after the reservation (auto) or the row read (doctor/repair), before the scan. */
  beforeScan?: () => void | Promise<void>;
  /** A seam for tests: called inside the publication transaction, before its checks. */
  beforePublish?: () => void;
}

function vecVersion(db: Database): string {
  try { return (db.prepare(`SELECT vec_version() AS v`).get() as { v: string }).v; } catch { return "unknown"; }
}

/** The file identity of the vault path (the publication refuses when the path names another file). */
function fileId(path: string): string {
  const st = statSync(path);
  return `${st.dev}:${st.ino}`;
}

export async function recordVectorHealth(vaultPath: string, producer: Producer, opts: ProducerOptions = {}): Promise<ProducerOutcome> {
  if (!existsSync(vaultPath)) return { status: "skipped", reason: "no-vault" };
  const lock = acquireHealthLock(vaultPath, producer === "auto" ? 0 : (opts.lockWaitMs ?? LOCK_WAIT_MS));
  if (!lock) {
    if (producer === "auto") return { status: "skipped", reason: "busy" };
    return { status: "failed", error: `another health scan of this vault held the lock for ${Math.round((opts.lockWaitMs ?? LOCK_WAIT_MS) / 1000)} s; nothing was recorded — run it again when that scan has ended` };
  }
  let db: Database | null = null;
  try {
    db = openProducerConnection(vaultPath);
    const opened = fileId(vaultPath);
    const s = { db };
    const read = readHealthRow(s.db);
    const startedAt = isoNow();
    let expected = read.raw;
    let attempts = 0;

    if (producer === "auto") {
      if (read.row?.state === "verdict") return { status: "skipped", reason: "verdict-exists" };
      attempts = read.row?.state === "incomplete" ? read.row.attempts : 0;
      if (attempts >= AUTO_ATTEMPTS_MAX) return { status: "skipped", reason: "attempts-used" };
      // Reserve the attempt BEFORE the scan. No reservation, no scan.
      const reservation: HealthMarker = {
        state: "incomplete", format: 1, generation: generationAfter(read), attempts: attempts + 1,
        lastError: "running", lastAttemptAt: startedAt,
      };
      opts.beforeReserve?.();
      if (!casWrite(s.db, read.raw, reservation)) return { status: "skipped", reason: "reservation-lost" };
      expected = JSON.stringify(reservation);
      attempts += 1;
    }
    await opts.beforeScan?.();

    let report: VectorScanReport;
    let passMs: { keys: number; orphans: number } | undefined;
    let version: number;
    let dimensions: number | null;
    try {
      if (producer === "auto") {
        const paged = await scanVectorHealthPaged(s.db, opts.paged);
        ({ report, passMs } = paged);
        version = paged.schemaVersion;
        dimensions = paged.dimensions;
      } else {
        // doctor / repair: one read transaction, an exact snapshot.
        s.db.exec("BEGIN");
        try {
          version = schemaVersion(s.db);
          dimensions = getVecTableDim(s.db);
          report = scanVectorHealth(s.db, { full: true });
        } finally {
          try { s.db.exec("ROLLBACK"); } catch { /* over already */ }
        }
      }
    } catch (e) {
      const error = (e as Error).message;
      if (producer === "auto") {
        // The attempt stays counted; only its error is written (CAS on our own reservation).
        const current = JSON.parse(expected!) as HealthMarker;
        casWrite(s.db, expected, { ...current, generation: current.generation + 1, lastError: error.slice(0, 500) });
      }
      return { status: "failed", error };
    }

    const verdict: HealthVerdict = {
      state: "verdict", format: 1, generation: (read.row?.generation ?? 0) + (producer === "auto" ? 2 : 1), producer,
      startedAt, finishedAt: isoNow(), clawmemVersion: pkg.version, vecVersion: vecVersion(s.db),
      vectorRows: report.vectorRows, examined: report.examined, bad: report.bad, byKind: report.byKind,
    };
    let refused: string | null = null;
    let published: boolean;
    try {
      published = casWrite(s.db, expected, verdict, () => {
        opts.beforePublish?.();
        if (schemaVersion(s.db) !== version || getVecTableDim(s.db) !== dimensions) {
          refused = "the vector table changed after the scan";
          throw new PublishRefused();
        }
        if (fileId(vaultPath) !== opened) {
          refused = "the vault path names another file than the one scanned (was the vault replaced while ClawMem ran?)";
          throw new PublishRefused();
        }
      });
    } catch (e) {
      // The scan ran; only its publication failed (an I/O error, a lock): report it with the scan, keep the row.
      return { status: "failed", error: `the verdict could not be written: ${(e as Error).message}`, report };
    }
    if (!published) {
      const error = refused ?? "the verdict row changed during the scan (another producer recorded first)";
      if (producer === "auto" && refused !== null) {
        const current = JSON.parse(expected!) as HealthMarker;
        casWrite(s.db, expected, { ...current, generation: current.generation + 1, lastError: error });
      }
      return { status: "failed", error, report };
    }
    return { status: "recorded", verdict, report, ...(passMs ? { passMs } : {}) };
  } catch (e) {
    return { status: "failed", error: (e as Error).message };
  } finally {
    db?.close();
    lock.release();
  }
}

class PublishRefused extends Error {}

/** The vault's schema is not one this producer writes to (it never creates or migrates anything). */
export class UnsupportedVaultSchema extends Error {}

/**
 * The producer's ONE connection to the vault: opened through the guarded factory, the vector extension loaded —
 * and NOTHING else. No schema creation, no migration, no backfill: the producer's only write is the `vector-health`
 * row of `vault_flags`, so a vault whose schema lacks the tables it reads or writes is refused, never upgraded.
 */
export function openProducerConnection(vaultPath: string): Database {
  const db = openDatabase(vaultPath, { readwrite: true, create: false });   // never creates a vault
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const has = (name: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
    const missing = ["vault_flags", "content_vectors"].filter(t => !has(t));
    if (missing.length > 0) {
      throw new UnsupportedVaultSchema(`the vault has no ${missing.join(", ")} table — open it once with this ClawMem version (any command), then check again`);
    }
    loadVecExtension(db);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}
