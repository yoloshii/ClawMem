/**
 * The recorded health of a vault's STORED vectors: one row of `vault_flags`, flag `vector-health`.
 *
 * sqlite-vec scores a stored vector that has no cosine distance (a zero, NaN or infinite vector) as NaN, and in some
 * layouts such a row hides the rows stored next to it from a KNN query, with nothing in the reply to show it. A search
 * cannot see that. A full scan of the stored vectors can: its verdict is recorded here, and every vector leg of a
 * vault whose verdict counts bad vectors is marked `vector-fault`.
 *
 * The row holds EITHER a verdict OR an incomplete marker (the automatic check's attempts). Readers treat anything but a
 * verdict as "no verdict": no marking.
 *
 * This module only READS (and caches). Recording is `vector-health-producer.ts`. A process reads the row once when
 * its store opens; a long-lived process re-reads it at the start of a request when `PRAGMA data_version` moved. A
 * vector leg itself never runs SQL for it: it reads the cache.
 */
import type { Database } from "bun:sqlite";
import type { VectorFaultKind } from "./vector-health.ts";

export const VECTOR_HEALTH_FLAG = "vector-health";
/** The automatic check stops after this many attempts that ended without a verdict. */
export const AUTO_ATTEMPTS_MAX = 3;

export interface HealthVerdict {
  state: "verdict";
  format: 1;
  generation: number;
  /** Who recorded it: the watcher's automatic check, `doctor --full`, or `repair vectors --run`. */
  producer: "auto" | "doctor" | "repair";
  startedAt: string;
  finishedAt: string;
  clawmemVersion: string;
  vecVersion: string;
  vectorRows: number;
  examined: number;
  bad: number;
  byKind: Record<VectorFaultKind, number>;
}
export interface HealthMarker {
  state: "incomplete";
  format: 1;
  generation: number;
  /** Attempts of the automatic check, each reserved BEFORE its scan started (a killed scan still counts). */
  attempts: number;
  lastError: string;
  lastAttemptAt: string;
}
export type HealthRow = HealthVerdict | HealthMarker;

/** The row as stored (`raw`, the compare-and-swap operand) and as understood (`row`; null when absent or unreadable). */
export interface HealthRead { raw: string | null; row: HealthRow | null }

export type HealthStatus =
  | { kind: "bad"; bad: number }
  | { kind: "clean" }
  | { kind: "unchecked" }
  | { kind: "exhausted"; attempts: number };

function parseRow(raw: string): HealthRow | null {
  try {
    const v = JSON.parse(raw) as Partial<HealthRow> | null;
    if (!v || typeof v !== "object" || v.format !== 1) return null;
    if (v.state === "verdict" && typeof (v as HealthVerdict).bad === "number" && Number.isInteger((v as HealthVerdict).bad)
      && (v as HealthVerdict).bad >= 0) return v as HealthVerdict;
    if (v.state === "incomplete" && typeof (v as HealthMarker).attempts === "number") return v as HealthMarker;
    return null;
  } catch {
    return null;
  }
}

/** One PK read. A vault without `vault_flags` (an old vault opened read-only) has no verdict. */
export function readHealthRow(db: Database): HealthRead {
  let found: { value: string } | null;
  try {
    found = db.prepare(`SELECT value FROM vault_flags WHERE flag = ?`).get(VECTOR_HEALTH_FLAG) as { value: string } | null;
  } catch (e) {
    if (/no such table/i.test((e as Error).message)) return { raw: null, row: null };
    throw e;
  }
  if (!found) return { raw: null, row: null };
  return { raw: found.value, row: parseRow(found.value) };
}

export function healthStatusOf(row: HealthRow | null): HealthStatus {
  if (!row) return { kind: "unchecked" };
  if (row.state === "verdict") return row.bad > 0 ? { kind: "bad", bad: row.bad } : { kind: "clean" };
  return row.attempts >= AUTO_ATTEMPTS_MAX ? { kind: "exhausted", attempts: row.attempts } : { kind: "unchecked" };
}

// ---------------------------------------------------------------------------------------------------------------
// The per-connection cache
// ---------------------------------------------------------------------------------------------------------------

interface CacheEntry { dataVersion: number | null; status: HealthStatus }
const cache = new WeakMap<Database, CacheEntry>();

/** A seam for tests: counts the SQL statements this module runs for health. */
export const healthSqlCounter = { reads: 0 };

function dataVersion(db: Database): number | null {
  healthSqlCounter.reads++;
  try {
    return (db.prepare(`PRAGMA data_version`).get() as { data_version: number }).data_version;
  } catch {
    return null;
  }
}

/** Read the row into this connection's cache (at store open). An error leaves the vault "unchecked": never a fault. */
export function loadVectorHealth(db: Database): HealthStatus {
  const version = dataVersion(db);
  let status: HealthStatus;
  try {
    healthSqlCounter.reads++;
    status = healthStatusOf(readHealthRow(db).row);
  } catch {
    status = { kind: "unchecked" };
  }
  cache.set(db, { dataVersion: version, status });
  return status;
}

/**
 * At the start of a request of a long-lived process (never inside a vector leg): re-read the row when another
 * connection committed since the last read. `data_version` does not move on this connection's own commits; a
 * publication through this connection updates the cache itself (`notePublishedHealth`).
 */
export function refreshVectorHealth(db: Database): HealthStatus {
  const entry = cache.get(db);
  if (!entry) return loadVectorHealth(db);
  const version = dataVersion(db);
  if (version !== null && version === entry.dataVersion) return entry.status;
  return loadVectorHealth(db);
}

/** The cached status. No SQL when the connection was opened by `createStore` (it loads the cache). */
export function cachedVectorHealth(db: Database): HealthStatus {
  return cache.get(db)?.status ?? loadVectorHealth(db);
}

/** A producer published through THIS connection: its own commit does not move `data_version`, so set the cache. */
export function notePublishedHealth(db: Database, row: HealthRow): void {
  cache.set(db, { dataVersion: cache.get(db)?.dataVersion ?? null, status: healthStatusOf(row) });
}

let warnedBad = false;
/** For tests: forget that the once-per-process warning was written. */
export function resetHealthWarning(): void { warnedBad = false; }

export function badVectorsWarning(bad: number): string {
  return `${bad} stored vector(s) cannot be scored and can hide others from vector search; run \`clawmem repair vectors --run\``;
}

/**
 * The count a vector leg carries as `healthFaults` (internal: never a reply field): the verdict's bad vectors, 0 when
 * there is no verdict. Writes the warning once per process on stderr when it is above 0. No SQL (cache).
 */
export function healthFaultsFor(db: Database): number {
  const status = cachedVectorHealth(db);
  if (status.kind !== "bad") return 0;
  if (!warnedBad) {
    warnedBad = true;
    console.error(`clawmem: ${badVectorsWarning(status.bad)}`);
  }
  return status.bad;
}

/**
 * What a long-lived process (watcher, MCP server, REST server) says once at start about a vault with no verdict.
 * Null when there is nothing to say (a verdict exists). Never a fault: nothing is marked for it.
 */
export function vectorHealthNote(status: HealthStatus): string | null {
  if (status.kind === "unchecked") return "stored-vector health not checked yet";
  if (status.kind === "exhausted") {
    return `stored-vector health: no verdict; automatic attempts used (${status.attempts} of ${AUTO_ATTEMPTS_MAX}) — run \`clawmem doctor --full\``;
  }
  return null;
}
