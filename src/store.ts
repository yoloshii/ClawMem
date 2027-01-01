/**
 * ClawMem Store - Core data access and retrieval functions
 *
 * Forked from QMD store with SAME agent memory extensions:
 * - Extended documents table (domain, workstream, tags, content_type, confidence, access_count)
 * - Session tracking (session_log table)
 * - Context usage tracking (context_usage table)
 *
 * Usage:
 *   const store = createStore("/path/to/db.sqlite");
 *   // or use default path:
 *   const store = createStore();
 */

import { monoNow, deadlineAfter, duration, earliest, isExpired, timeoutSignal, type DurationMs, type MonoDeadline, isoNow, toDate, epochNow, epochMs } from "./clock.ts";
import { COMPACTION_STATE_DDL, fenceEvolutionWriters, notLegacyArtifactSql, notLegacyTaintedEvolutionSql, resetLegacyDerivedNotes } from "./compaction-state.ts";
import { clampRelationWeight, assertSemanticThreshold } from "./relation-weight.ts";
import { freshStamp, hasStopStamps, installStopPipelineSchema, stampAssign, stampInsert } from "./stop-schema.ts";
import { reconcileRestoredSessionDocs } from "./stop-session-docs.ts";
import { Database } from "bun:sqlite";
import { openDatabase } from "./sqlite-guard.ts";
import { distrustVec8, nearestDocumentsIn, nearestRows, requestVec8Audit, scoreAll, usableVec8, Vec8Fault, vec8TablesExist, Vec8Violation, type FilteredWalk, type Vec8Meta, type Vec8Scores } from "./vec8.ts";
import { displayEndpoint, displayModel } from "./endpoint-env.ts";
import { healthFaultsFor, loadVectorHealth } from "./vector-health-verdict.ts";
import { normalizedContent, refuseLeadingMark, stripLeadingMarks } from "./text-policy.ts";
import { parseSelectorList, refuseMarkedSelector, trimAsciiSpace } from "./selector.ts";
import { insertContent } from "./content-insert.ts";
export { insertContent, ContentContractError } from "./content-insert.ts";
import { Glob } from "bun";
import { realpathSync, existsSync } from "node:fs";
import * as sqliteVec from "sqlite-vec";
import {
  LlamaCpp,
  type LLM,
  getDefaultLlamaCpp,
  formatQueryForEmbedding,
  formatDocForEmbedding,
  sanitizeExpandedQueries,
  expansionFallback,
  isFallbackExpansion,
  type Queryable,
  type RerankDocument,
} from "./llm.ts";
import { normalizeIsoTimestamp } from "./normalize.ts";
// Projection-scan dependencies (codex #28 t86 hydrated-v1): the daemon computes every
// body-derived field the hook consumes with the hook's OWN functions — one implementation,
// zero forks. All three modules are import-free (no cycles).
import { sanitizeSnippet } from "./promptguard.ts";
import { isRetrievedNoise } from "./retrieval-gate.ts";
import { docGateTokens } from "./hooks/gate-tokens.ts";
import {
  findContextForPath as collectionsFindContextForPath,
  addContext as collectionsAddContext,
  removeContext as collectionsRemoveContext,
  listAllContexts as collectionsListAllContexts,
  getCollection,
  listCollections as collectionsListCollections,
  addCollection as collectionsAddCollection,
  renameCollection as collectionsRenameCollection,
  setGlobalContext,
  loadConfig as collectionsLoadConfig,
  type NamedCollection,
} from "./collections.ts";
import { getVaultPath } from "./config.ts";
import {
  queryBeadsList,
  formatBeadsIssueAsMarkdown,
  detectBeadsProject,
  type BeadsIssue,
} from "./beads.ts";
import {
  constructMemoryNote,
  storeMemoryNote,
  generateMemoryLinks,
  evolveMemories,
  postIndexEnrich,
  type EnrichOutcome,
} from "./amem.ts";
import { parseLegacyEdgeWitness } from "./causal-reader.ts";
import {
  enrichDocumentEntities,
  searchEntities,
  getEntityGraphNeighbors,
} from "./entity.ts";

// =============================================================================
// Configuration
// =============================================================================

const HOME = Bun.env.HOME || "/tmp";
export const DEFAULT_EMBED_MODEL = "granite";
export const DEFAULT_RERANK_MODEL = "ExpedientFalcon/qwen3-reranker:0.6b-q8_0";
export const DEFAULT_QUERY_MODEL = "tobil/qmd-query-expansion-1.7B";
export const DEFAULT_GLOB = "**/*.md";
export const DEFAULT_MULTI_GET_MAX_BYTES = 10 * 1024; // 10KB

// Chunking: 800 tokens per chunk with 15% overlap
export const CHUNK_SIZE_TOKENS = 800;
export const CHUNK_OVERLAP_TOKENS = Math.floor(CHUNK_SIZE_TOKENS * 0.15);  // 120 tokens (15% overlap)
// Fallback char-based approximation for sync chunking (~4 chars per token)
export const CHUNK_SIZE_CHARS = CHUNK_SIZE_TOKENS * 4;  // 3200 chars
export const CHUNK_OVERLAP_CHARS = CHUNK_OVERLAP_TOKENS * 4;  // 480 chars

// =============================================================================
// Path utilities
// =============================================================================

export function homedir(): string {
  return HOME;
}

export function resolve(...paths: string[]): string {
  if (paths.length === 0) {
    throw new Error("resolve: at least one path segment is required");
  }
  let result = paths[0]!.startsWith('/') ? '' : Bun.env.PWD || process.cwd();
  for (const p of paths) {
    if (p.startsWith('/')) {
      result = p;
    } else {
      result = result + '/' + p;
    }
  }
  const parts = result.split('/').filter(Boolean);
  const normalized: string[] = [];
  for (const part of parts) {
    if (part === '..') normalized.pop();
    else if (part !== '.') normalized.push(part);
  }
  return '/' + normalized.join('/');
}

// Flag to indicate production mode (set by qmd.ts at startup)
let _productionMode = false;

export function enableProductionMode(): void {
  _productionMode = true;
}

export function getDefaultDbPath(indexName: string = "index"): string {
  // Always allow override via INDEX_PATH (for testing)
  if (Bun.env.INDEX_PATH) {
    return Bun.env.INDEX_PATH;
  }

  // In non-production mode (tests), require explicit path
  if (!_productionMode) {
    throw new Error(
      "Database path not set. Tests must set INDEX_PATH env var or use createStore() with explicit path. " +
      "This prevents tests from accidentally writing to the global index."
    );
  }

  const cacheDir = Bun.env.XDG_CACHE_HOME || resolve(homedir(), ".cache");
  const clawmemCacheDir = resolve(cacheDir, "clawmem");
  try { Bun.spawnSync(["mkdir", "-p", clawmemCacheDir]); } catch { }
  return resolve(clawmemCacheDir, `${indexName}.sqlite`);
}

export function getPwd(): string {
  return process.env.PWD || process.cwd();
}

export function getRealPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// =============================================================================
// Virtual Path Utilities (clawmem://)
// =============================================================================

export type VirtualPath = {
  collectionName: string;
  path: string;  // relative path within collection
};

/**
 * Normalize explicit virtual path formats to standard clawmem:// format.
 * Only handles paths that are already explicitly virtual:
 * - clawmem://collection/path.md (already normalized)
 * - clawmem:////collection/path.md (extra slashes - normalize)
 * - //collection/path.md (missing clawmem: prefix - add it)
 *
 * Does NOT handle:
 * - collection/path.md (bare paths - could be filesystem relative)
 * - :linenum suffix (should be parsed separately before calling this)
 */
export function normalizeVirtualPath(input: string): string {
  // 82.3 D7: identity-preserving — only ASCII padding is stripped. `String.trim()` also removes U+FEFF, which
  // would read a mark-led name as the name without it.
  let path = trimAsciiSpace(input);

  // Handle clawmem:// with extra slashes: clawmem:////collection/path -> clawmem://collection/path
  if (path.startsWith('clawmem:')) {
    // Remove clawmem: prefix and normalize slashes
    // "clawmem:".length === 8
    path = path.slice(8);
    // Remove leading slashes and re-add exactly two
    path = path.replace(/^\/+/, '');
    // Collapse any internal multiple slashes to single
    path = path.replace(/\/\/+/g, '/');
    return `clawmem://${path}`;
  }

  // Handle //collection/path (missing clawmem: prefix)
  if (path.startsWith('//')) {
    path = path.replace(/^\/+/, '');
    return `clawmem://${path}`;
  }

  // Return as-is for other cases (filesystem paths, docids, bare collection/path, etc.)
  return path;
}

/**
 * Parse a virtual path like "clawmem://collection-name/path/to/file.md"
 * into its components.
 * Also supports collection root: "clawmem://collection-name/" or "clawmem://collection-name"
 */
export function parseVirtualPath(virtualPath: string): VirtualPath | null {
  // Normalize the path first
  const normalized = normalizeVirtualPath(virtualPath);

  // Match: clawmem://collection-name[/optional-path]
  // Allows: clawmem://name, clawmem://name/, clawmem://name/path
  const match = normalized.match(/^clawmem:\/\/([^\/]+)\/?(.*)$/);
  if (!match?.[1]) return null;
  return {
    collectionName: match[1],
    path: match[2] ?? '',  // Empty string for collection root
  };
}

/**
 * Build a virtual path from collection name and relative path.
 */
export function buildVirtualPath(collectionName: string, path: string): string {
  return `clawmem://${collectionName}/${path}`;
}

/**
 * Check if a path is explicitly a virtual path.
 * Only recognizes explicit virtual path formats:
 * - clawmem://collection/path.md
 * - //collection/path.md
 *
 * Does NOT consider bare collection/path.md as virtual - that should be
 * handled separately by checking if the first component is a collection name.
 */
export function isVirtualPath(path: string): boolean {
  const trimmed = trimAsciiSpace(path);                                   // 82.3 D7: see normalizeVirtualPath

  // Explicit clawmem:// prefix (with any number of slashes)
  if (trimmed.startsWith('clawmem:')) return true;

  // //collection/path format (missing clawmem: prefix)
  if (trimmed.startsWith('//')) return true;

  return false;
}

/**
 * Resolve a virtual path to absolute filesystem path.
 */
export function resolveVirtualPath(db: Database, virtualPath: string): string | null {
  const parsed = parseVirtualPath(virtualPath);
  if (!parsed) return null;

  const coll = getCollectionByName(db, parsed.collectionName);
  if (!coll) return null;

  return resolve(coll.pwd, parsed.path);
}

/**
 * Convert an absolute filesystem path to a virtual path.
 * Returns null if the file is not in any indexed collection.
 */
export function toVirtualPath(db: Database, absolutePath: string): string | null {
  // Get all collections from YAML config
  const collections = collectionsListCollections();

  // Find which collection this absolute path belongs to
  for (const coll of collections) {
    if (absolutePath.startsWith(coll.path + '/') || absolutePath === coll.path) {
      // Extract relative path
      const relativePath = absolutePath.startsWith(coll.path + '/')
        ? absolutePath.slice(coll.path.length + 1)
        : '';

      // Verify this document exists in the database
      const doc = db.prepare(`
        SELECT d.path
        FROM documents d
        WHERE d.collection = ? AND d.path = ? AND d.active = 1
        LIMIT 1
      `).get(coll.name, relativePath) as { path: string } | null;

      if (doc) {
        return buildVirtualPath(coll.name, relativePath);
      }
    }
  }

  return null;
}

// =============================================================================
// Database initialization
// =============================================================================

// On macOS, Apple's built-in libsqlite3 — which Bun uses by default — is
// compiled WITHOUT extension-loading support, so sqliteVec.load() fails with
// "This build of sqlite3 does not support dynamic extension loading" (Issue #20).
// Point Bun at an extension-capable SQLite (Homebrew's) via setCustomSQLite()
// BEFORE the first Database is opened. setCustomSQLite() must receive a path
// that EXISTS — an invalid path hard-crashes Bun (oven-sh/bun#18811) — so every
// candidate is existence-checked first. The resolved path (or null) is recorded
// so loadVecExtension() can emit an actionable error when no extension-capable
// SQLite is installed, instead of the cryptic extension-loading failure.

/** macOS only: the extension-capable SQLite activated via setCustomSQLite, or null if none was found. */
let macosCustomSqlitePath: string | null = null;

if (process.platform === "darwin") {
  const candidates = [
    "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib", // Homebrew (Apple Silicon)
    "/usr/local/opt/sqlite/lib/libsqlite3.dylib",    // Homebrew (Intel)
  ];
  // For a non-standard Homebrew prefix, ask brew directly — but only when the
  // standard paths are absent, so the common case pays no subprocess cost.
  if (!candidates.some(p => existsSync(p))) {
    try {
      const brew = Bun.spawnSync(["brew", "--prefix", "sqlite"], { stdout: "pipe", stderr: "ignore" });
      const prefix = brew.success ? brew.stdout.toString().trim() : "";
      if (prefix) candidates.push(`${prefix}/lib/libsqlite3.dylib`);
    } catch { /* brew not installed — nothing more to probe */ }
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      Database.setCustomSQLite(candidate);
      macosCustomSqlitePath = candidate;
      break;
    } catch { /* not usable — try the next candidate */ }
  }
}

/**
 * Translate a sqlite-vec load failure into an actionable error on macOS, where
 * the default system SQLite cannot load extensions (Issue #20). Pure + exported
 * for tests: pass `platform` / `foundPath` explicitly to exercise either branch.
 * Non-macOS, or any unrelated error, is returned unchanged.
 */
export function explainVecLoadError(
  err: unknown,
  platform: string = process.platform,
  foundPath: string | null = macosCustomSqlitePath,
): Error {
  const original = err instanceof Error ? err : new Error(String(err));
  const isExtensionError = /does not support dynamic extension loading/i.test(original.message);
  if (platform !== "darwin" || !isExtensionError) return original;

  const detail = foundPath === null
    ? "No Homebrew SQLite was found at the standard locations (/opt/homebrew or /usr/local)."
    : `A custom SQLite was set from ${foundPath}, but it still cannot load extensions — try 'brew reinstall sqlite'.`;
  return new Error(
    "ClawMem could not load the sqlite-vec extension: macOS's built-in SQLite is " +
    "compiled without extension support.\n" +
    "Fix: install an extension-capable SQLite with Homebrew, then re-run:\n" +
    "    brew install sqlite\n" +
    `${detail}\n` +
    "More detail: docs/troubleshooting.md (\"Bun runtime\" -> sqlite-vec on macOS), Yoloshii/ClawMem#20.\n" +
    `Original error: ${original.message}`,
  );
}

/** Load the sqlite-vec extension, surfacing an actionable error on macOS (Issue #20). */
export function loadVecExtension(db: Database): void {
  try {
    sqliteVec.load(db);
  } catch (err) {
    throw explainVecLoadError(err);
  }
}

function initializeDatabase(db: Database, busyTimeoutMs: number = 15000): void {
  // Set busy_timeout FIRST so subsequent PRAGMAs (journal_mode in particular,
  // which acquires a write lock when switching or initializing WAL state) wait
  // instead of returning SQLITE_BUSY when concurrent Stop hooks
  // (decision-extractor, handoff-generator, feedback-loop) — and the parallel
  // before_reset hook fan-out in src/openclaw/engine.ts — open the DB
  // simultaneously. busy_timeout is a connection-level setting that only
  // governs *subsequent* statements (default busy handler is NULL → SQLITE_BUSY
  // returns immediately), so it must precede the contending PRAGMAs. The init
  // busy_timeout defaults to 15s (well within the 30s Stop hook timeout) but is
  // capped to the caller's opts.busyTimeout — hook opens pass 5000 so init cannot
  // wait out the 8-15s UserPromptSubmit budget. createStore() resets to operational
  // value (5000ms or opts.busyTimeout) after DDL completes. Issue #13.
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  loadVecExtension(db);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");

  // Drop legacy tables that are now managed in YAML
  db.exec(`DROP TABLE IF EXISTS path_contexts`);
  db.exec(`DROP TABLE IF EXISTS collections`);

  // Content-addressable storage - the source of truth for document content
  db.exec(`
    CREATE TABLE IF NOT EXISTS content (
      hash TEXT PRIMARY KEY,
      doc TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  // Documents table - file system layer mapping virtual paths to content hashes
  // Extended with SAME agent memory metadata columns
  db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collection TEXT NOT NULL,
      path TEXT NOT NULL,
      title TEXT NOT NULL,
      hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      modified_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      domain TEXT,
      workstream TEXT,
      tags TEXT,
      content_type TEXT NOT NULL DEFAULT 'note',
      review_by TEXT,
      confidence REAL NOT NULL DEFAULT 0.5,
      access_count INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT,
      origin TEXT,
      FOREIGN KEY (hash) REFERENCES content(hash) ON DELETE CASCADE,
      UNIQUE(collection, path)
    )
  `);

  // Migration: add SAME columns to existing databases
  const docCols = db.prepare("PRAGMA table_info(documents)").all() as { name: string }[];
  const colNames = new Set(docCols.map(c => c.name));
  const migrations: [string, string][] = [
    ["domain", "ALTER TABLE documents ADD COLUMN domain TEXT"],
    ["workstream", "ALTER TABLE documents ADD COLUMN workstream TEXT"],
    ["tags", "ALTER TABLE documents ADD COLUMN tags TEXT"],
    ["content_type", "ALTER TABLE documents ADD COLUMN content_type TEXT NOT NULL DEFAULT 'note'"],
    ["review_by", "ALTER TABLE documents ADD COLUMN review_by TEXT"],
    ["confidence", "ALTER TABLE documents ADD COLUMN confidence REAL NOT NULL DEFAULT 0.5"],
    ["access_count", "ALTER TABLE documents ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0"],
    ["content_hash", "ALTER TABLE documents ADD COLUMN content_hash TEXT"],
    ["quality_score", "ALTER TABLE documents ADD COLUMN quality_score REAL NOT NULL DEFAULT 0.5"],
    ["pinned", "ALTER TABLE documents ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0"],
    ["snoozed_until", "ALTER TABLE documents ADD COLUMN snoozed_until TEXT"],
    ["last_accessed_at", "ALTER TABLE documents ADD COLUMN last_accessed_at TEXT"],
    ["archived_at", "ALTER TABLE documents ADD COLUMN archived_at TEXT"],
    ["memory_type", "ALTER TABLE documents ADD COLUMN memory_type TEXT DEFAULT 'semantic'"],
    // Engram integration: dedup + topic key columns
    ["normalized_hash", "ALTER TABLE documents ADD COLUMN normalized_hash TEXT"],
    ["duplicate_count", "ALTER TABLE documents ADD COLUMN duplicate_count INTEGER NOT NULL DEFAULT 1"],
    ["last_seen_at", "ALTER TABLE documents ADD COLUMN last_seen_at TEXT"],
    ["topic_key", "ALTER TABLE documents ADD COLUMN topic_key TEXT"],
    ["revision_count", "ALTER TABLE documents ADD COLUMN revision_count INTEGER NOT NULL DEFAULT 1"],
    ["authored_at", "ALTER TABLE documents ADD COLUMN authored_at TEXT"],
    // §55.6 D9: WHY a row was deactivated. `active` is written by three unrelated owners —
    // absence reconciliation, forget, and archival — and the indexer used to reactivate all
    // three indiscriminately, so a forget on a file-backed document was silently undone by
    // the next reindex. NULL = legacy row (pre-migration), treated as 'absent'.
    ["deactivated_reason", "ALTER TABLE documents ADD COLUMN deactivated_reason TEXT"],
    // Origin-aware reconciliation: WHO owns the row's lifecycle. 'fs' = created/maintained
    // by the filesystem indexer (reconciled against disk); 'api' = DB-born (hooks,
    // saveMemory, beads sync, REST) — these have no backing file BY DESIGN, so the absence
    // reconciler must never deactivate them. NULL = ambiguous legacy row; exempt, adopted by
    // the next writer to TOUCH it (indexer → 'fs', saveMemory → 'api'), never inferred —
    // content_hash proves nothing about ownership (mined imports write it too).
    ["origin", "ALTER TABLE documents ADD COLUMN origin TEXT"],
  ];
  for (const [col, sql] of migrations) {
    if (!colNames.has(col)) {
      try { db.exec(sql); } catch { /* column may already exist */ }
    }
  }

  // The loop above swallows every ALTER error, so a real failure (SQLITE_BUSY, disk) is
  // indistinguishable from "already there" — and the follow-up query would then raise
  // `no such column`, which the handler below treats as benign. Check explicitly instead,
  // or a genuinely failed migration ships as silence.
  const hasDeactivationReason = (
    db.prepare("PRAGMA table_info(documents)").all() as { name: string }[]
  ).some(c => c.name === "deactivated_reason");
  if (!hasDeactivationReason) {
    console.warn(
      `[clawmem] could not add the deactivated_reason column on this open. Forget and archival ` +
      `remain reversible by indexing until it succeeds; it is retried on the next open.`,
    );
  }

  // §55.6 D9 migration. Both halves are read-guarded so an already-migrated DB takes NO
  // write lock here (same reason as the last_accessed_at backfill below).
  try {
    if (!hasDeactivationReason) throw new Error("deactivated_reason column absent");
    // (a) Backfill provenance for rows archival already marked. Legacy rows deactivated by
    //     forget are indistinguishable from absence at this point, so they stay NULL and keep
    //     today's reactivate-on-return behaviour rather than being stranded — from here
    //     forward, forget is durable.
    const needsReasonBackfill = db.prepare(
      `SELECT 1 FROM documents WHERE active = 0 AND archived_at IS NOT NULL AND deactivated_reason IS NULL LIMIT 1`
    ).get();
    if (needsReasonBackfill) {
      db.exec(`UPDATE documents SET deactivated_reason = 'archive' WHERE active = 0 AND archived_at IS NOT NULL AND deactivated_reason IS NULL`);
    }
    // (b) REPAIR, not merely prevent: released versions could reactivate an archived row while
    //     leaving archived_at set — an internally inconsistent state with no legitimate meaning.
    //     Restore those to a consistent archived state and report, since silently re-archiving
    //     rows a user may have been reading would be its own surprise.
    //
    //     Count and update run in ONE transaction: two processes opening the store concurrently
    //     would otherwise both read the same count while only one performed the repair, and the
    //     loser would report a repair it did not make.
    const repaired = db.transaction(() => {
      const row = db.prepare(
        `SELECT COUNT(*) AS n FROM documents WHERE active = 1 AND archived_at IS NOT NULL`
      ).get() as { n: number } | undefined;
      const n = row?.n ?? 0;
      if (n > 0) {
        db.prepare(`UPDATE documents SET active = 0, deactivated_reason = 'archive' WHERE active = 1 AND archived_at IS NOT NULL`).run();
      }
      return n;
    })();
    if (repaired > 0) {
      console.warn(
        `[clawmem] repaired ${repaired} archived document(s) that a previous reindex had ` +
        `reactivated while still marked archived. Use lifecycle_restore to bring any of them back.`,
      );
    }
  } catch (err) {
    // Do NOT fail open silently. A read-only handle or a pre-migration schema is expected and
    // benign; anything else (SQLITE_BUSY, a genuine SQL fault) means this process is running
    // WITHOUT the migration, and the user needs to know rather than discovering it as behaviour.
    const msg = err instanceof Error ? err.message : String(err);
    // A missing column is NOT benign here — it is already reported above with its own message,
    // so absorbing it a second time would double-report; anything else that is not a read-only
    // handle or a pre-migration table is a real failure the user must see.
    const alreadyReported = /deactivated_reason column absent/.test(msg);
    const benign = alreadyReported || /readonly|read-only|no such table/i.test(msg);
    if (!benign) {
      console.warn(
        `[clawmem] deactivation-provenance migration did not run on this open (${msg}). ` +
        `Forget/archive may still be reversible by indexing until it succeeds; it is retried on ` +
        `the next open.`,
      );
    }
  }

  // Backfill last_accessed_at from modified_at for existing docs.
  // Guarded by a read first: on an already-backfilled DB the UPDATE is skipped, so a writable
  // open takes NO write lock here and cannot wait on busy_timeout under concurrent writers.
  // (The unconditional UPDATE previously ran on EVERY writable open — including the
  // context-surfacing UserPromptSubmit hook — and could block up to busy_timeout when another
  // process held the write lock, pushing the hook past its 8-15s deadline.)
  try {
    const needsBackfill = db.prepare(`SELECT 1 FROM documents WHERE last_accessed_at IS NULL LIMIT 1`).get();
    if (needsBackfill) {
      // 62.1 D9: on a fenced vault the backfill is a counter write like any other, so it carries a fresh stamp.
      const st = stampAssign(db, "counter_stamp");
      db.prepare(`UPDATE documents SET last_accessed_at = modified_at${st.sql} WHERE last_accessed_at IS NULL`).run(...st.args);
    }
  } catch { /* ignore if already backfilled */ }

  // Origin migration verification. Verified explicitly like deactivated_reason above: the
  // migration loop swallows ALTER errors, and reconciliation semantics must never silently
  // depend on a column that never arrived. There is deliberately NO content_hash-based
  // backfill: mined imports (`clawmem mine`) also write content_hash through the indexing
  // pipeline, so its presence proves nothing about ownership — a backfill would mis-stamp
  // DB-born imports as 'fs' (1,353 such rows measured in one live vault). Legacy rows stay
  // NULL (exempt) and are adopted by the next writer to TOUCH them: the indexer stamps its
  // origin on every path including unchanged files; saveMemory stamps 'api'.
  const hasOrigin = (
    db.prepare("PRAGMA table_info(documents)").all() as { name: string }[]
  ).some(c => c.name === "origin");
  if (!hasOrigin) {
    console.warn(
      `[clawmem] could not add the origin column on this open. Filesystem-absence ` +
      `reconciliation is disabled until it succeeds; it is retried on the next open.`,
    );
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_collection ON documents(collection, active)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_hash ON documents(hash)`);

  // Engram integration: indexes for dedup, topic key, timeline
  // Re-check columns after migration (handles concurrent processes where ALTER TABLE
  // may race with PRAGMA table_info snapshot taken earlier)
  const postMigrationCols = new Set(
    (db.prepare("PRAGMA table_info(documents)").all() as { name: string }[]).map(c => c.name)
  );
  if (postMigrationCols.has("normalized_hash")) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_dedup ON documents(collection, content_type, normalized_hash, created_at DESC) WHERE active = 1 AND normalized_hash IS NOT NULL`);
  }
  if (postMigrationCols.has("topic_key")) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_topic_key ON documents(topic_key, collection) WHERE active = 1 AND topic_key IS NOT NULL`);
  }
  // Timeline indexes use existing columns (modified_at, id) — always safe
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_timeline ON documents(modified_at, id) WHERE active = 1`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_timeline_coll ON documents(collection, modified_at, id) WHERE active = 1`);
  // §51.1: temporal predicates filter on effective time (authorship when known, filing time otherwise)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_effective_time ON documents(COALESCE(authored_at, modified_at)) WHERE active = 1`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_path ON documents(path, active)`);

  // Cache table for LLM API calls
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_cache (
      hash TEXT PRIMARY KEY,
      result TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);

  // Content vectors
  const cvInfo = db.prepare(`PRAGMA table_info(content_vectors)`).all() as { name: string }[];
  const hasSeqColumn = cvInfo.some(col => col.name === 'seq');
  if (cvInfo.length > 0 && !hasSeqColumn) {
    db.exec(`DROP TABLE IF EXISTS content_vectors`);
    db.exec(`DROP TABLE IF EXISTS vectors_vec`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS content_vectors (
      hash TEXT NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      pos INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL,
      embedded_at TEXT NOT NULL,
      PRIMARY KEY (hash, seq)
    )
  `);

  // Geometry-canary baseline (VSEARCH-TRUST-HARDENING (d)): per-profile probe vectors +
  // measured pair-margins from the last healthy embed run. NOT content_vectors — canary
  // probes must never pollute retrieval.
  db.exec(`
    CREATE TABLE IF NOT EXISTS embed_canary (
      probe_id TEXT NOT NULL,
      profile_key TEXT NOT NULL,
      embedding BLOB NOT NULL,
      pair_margins TEXT NOT NULL,
      embedded_at TEXT NOT NULL,
      PRIMARY KEY (probe_id, profile_key)
    )
  `);

  // Durable vault health flags (T8-M1): e.g. embed_geometry_taint — a detected mid-run
  // geometry change must survive the process so doctor stays nonzero until a verified
  // full rebuild clears it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_flags (
      flag TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);

  // FTS - index filepath (collection/path), title, and content
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
      filepath, title, body,
      tokenize='porter unicode61'
    )
  `);

  // Triggers to keep FTS in sync
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS documents_ai AFTER INSERT ON documents
    WHEN new.active = 1
    BEGIN
      INSERT INTO documents_fts(rowid, filepath, title, body)
      SELECT
        new.id,
        new.collection || '/' || new.path,
        new.title,
        (SELECT doc FROM content WHERE hash = new.hash)
      WHERE new.active = 1;
    END
  `);

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS documents_ad AFTER DELETE ON documents BEGIN
      DELETE FROM documents_fts WHERE rowid = old.id;
    END
  `);

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS documents_au AFTER UPDATE ON documents
    BEGIN
      -- Delete from FTS if no longer active
      DELETE FROM documents_fts WHERE rowid = old.id AND new.active = 0;

      -- Update FTS if still/newly active
      INSERT OR REPLACE INTO documents_fts(rowid, filepath, title, body)
      SELECT
        new.id,
        new.collection || '/' || new.path,
        new.title,
        (SELECT doc FROM content WHERE hash = new.hash)
      WHERE new.active = 1;
    END
  `);

  // 62.2: the session-keyed pre-compaction state (compaction-state.ts): one row per session id.
  db.exec(COMPACTION_STATE_DDL);

  // 62.2: the pre-compaction snapshot ClawMem ≤ v0.39.x wrote into Claude Code memory dirs and then
  // indexed is never returned by retrieval (`notLegacyArtifactSql`, a read-side predicate on every
  // ranked retrieval path), and the indexer deactivates each indexed copy whose file it finds. Nothing
  // is migrated here. This version's first writable open records the upgrade time in vault_flags
  // (read-guarded, written once, never updated): `clawmem doctor` uses it to spot a legacy file written
  // after the upgrade — the mark of an older ClawMem process still running. A failure (a busy or
  // read-only vault) leaves it for the next open.
  try {
    const since = "migration:retire-legacy-precompact-state";
    if (!db.prepare(`SELECT 1 FROM vault_flags WHERE flag = ?`).get(since)) {
      db.prepare(`INSERT OR IGNORE INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)`).run(since, "0", isoNow());
    }
  } catch { /* the next open records it */ }

  // SAME: Session tracking
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_log (
      session_id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      handoff_path TEXT,
      machine TEXT,
      files_changed TEXT,
      summary TEXT
    )
  `);

  // SAME: Context usage tracking (feedback loop)
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      timestamp TEXT NOT NULL,
      hook_name TEXT NOT NULL,
      injected_paths TEXT NOT NULL DEFAULT '[]',
      estimated_tokens INTEGER NOT NULL DEFAULT 0,
      was_referenced INTEGER NOT NULL DEFAULT 0,
      turn_index INTEGER NOT NULL DEFAULT 0,
      query_text TEXT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_context_usage_session ON context_usage(session_id)`);

  // Migration: add turn_index to existing context_usage
  let cuCols = db.prepare("PRAGMA table_info(context_usage)").all() as { name: string }[];
  if (!cuCols.some(c => c.name === "turn_index")) {
    try { db.exec(`ALTER TABLE context_usage ADD COLUMN turn_index INTEGER NOT NULL DEFAULT 0`); } catch { /* exists */ }
    cuCols = db.prepare("PRAGMA table_info(context_usage)").all() as { name: string }[];
  }

  // v0.8.1 Ext 6b: add nullable query_text column to existing context_usage
  // so multi-turn lookback can persist the raw prompt alongside turn_index.
  // The column is nullable and defaults to NULL — pre-migration rows are
  // treated as "no prior query" by buildMultiTurnSurfacingQuery, preserving
  // the current-prompt-only fallback for any session that predates v0.8.1.
  if (!cuCols.some(c => c.name === "query_text")) {
    try { db.exec(`ALTER TABLE context_usage ADD COLUMN query_text TEXT`); } catch { /* exists */ }
  }
  // t62 (codex F61-4): idempotency key for drainer-written VAULT MIRROR rows.
  // NULL for every ordinary writer; the partial unique index + INSERT OR
  // IGNORE in insertUsageFn make a keyed re-insert reuse the existing row,
  // so a bookkeeping retry after a crash-mid-unit cannot duplicate the
  // mirror.
  if (!cuCols.some(c => c.name === "dedupe_key")) {
    try { db.exec(`ALTER TABLE context_usage ADD COLUMN dedupe_key TEXT`); } catch { /* exists */ }
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_context_usage_dedupe ON context_usage(dedupe_key) WHERE dedupe_key IS NOT NULL`);
  // Cache the column presence for insertUsageFn so it can build the INSERT
  // statement without running PRAGMA table_info on every write path.
  const cuColsFinal = db.prepare("PRAGMA table_info(context_usage)").all() as { name: string }[];
  contextUsageHasQueryTextCache.set(db, cuColsFinal.some(c => c.name === "query_text"));
  contextUsageHasDedupeKeyCache.set(db, cuColsFinal.some(c => c.name === "dedupe_key"));

  // Hook prompt dedupe: suppress duplicate/heartbeat prompts to reduce GPU churn.
  db.exec(`
    CREATE TABLE IF NOT EXISTS hook_dedupe (
      hook_name TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      prompt_preview TEXT,
      last_seen_at TEXT NOT NULL,
      PRIMARY KEY (hook_name, prompt_hash)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_hook_dedupe_last_seen ON hook_dedupe(last_seen_at)`);

  // Co-activation tracking: documents accessed together in the same injection
  db.exec(`
    CREATE TABLE IF NOT EXISTS co_activations (
      doc_a TEXT NOT NULL,
      doc_b TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      last_seen TEXT NOT NULL,
      PRIMARY KEY (doc_a, doc_b)
    )
  `);

  // Migration: add fragment columns to content_vectors
  const cvCols = db.prepare("PRAGMA table_info(content_vectors)").all() as { name: string }[];
  const cvColNames = new Set(cvCols.map(c => c.name));
  const cvMigrations: [string, string][] = [
    ["fragment_type", "ALTER TABLE content_vectors ADD COLUMN fragment_type TEXT"],
    ["fragment_label", "ALTER TABLE content_vectors ADD COLUMN fragment_label TEXT"],
    ["canonical_id", "ALTER TABLE content_vectors ADD COLUMN canonical_id TEXT"],
    // Embed-input fingerprint (VSEARCH-TRUST-HARDENING (d).4 / T4-M2): SHA-256 over the
    // UTF-8 bytes of the exact final formatDocForEmbedding(...) string. Rows without it
    // (legacy) are title-unverifiable at doctor time until their next re-embed.
    ["embed_input_fp", "ALTER TABLE content_vectors ADD COLUMN embed_input_fp TEXT"],
  ];
  for (const [col, sql] of cvMigrations) {
    if (!cvColNames.has(col)) {
      try { db.exec(sql); } catch { /* column may already exist */ }
    }
  }

  // Migration: add observation columns to documents
  const obsMigrations: [string, string][] = [
    ["observation_type", "ALTER TABLE documents ADD COLUMN observation_type TEXT"],
    ["facts", "ALTER TABLE documents ADD COLUMN facts TEXT"],
    ["narrative", "ALTER TABLE documents ADD COLUMN narrative TEXT"],
    ["concepts", "ALTER TABLE documents ADD COLUMN concepts TEXT"],
    ["files_read", "ALTER TABLE documents ADD COLUMN files_read TEXT"],
    ["files_modified", "ALTER TABLE documents ADD COLUMN files_modified TEXT"],
    ["skill_name", "ALTER TABLE documents ADD COLUMN skill_name TEXT"],
    ["obs_quality_score", "ALTER TABLE documents ADD COLUMN obs_quality_score REAL"],
    ["failure_reason", "ALTER TABLE documents ADD COLUMN failure_reason TEXT"],
    ["source_doc_ids", "ALTER TABLE documents ADD COLUMN source_doc_ids TEXT"],
    ["embed_state", "ALTER TABLE documents ADD COLUMN embed_state TEXT DEFAULT 'pending'"],
    ["embed_error", "ALTER TABLE documents ADD COLUMN embed_error TEXT"],
    ["embed_attempts", "ALTER TABLE documents ADD COLUMN embed_attempts INTEGER DEFAULT 0"],
  ];
  for (const [col, sql] of obsMigrations) {
    if (!colNames.has(col)) {
      try { db.exec(sql); } catch { /* column may already exist */ }
    }
  }

  // Centralize the embed-lifecycle reset on content change: ANY path that updates
  // documents.hash (updateDocument, reactivateDocument, indexer reactivation,
  // decision/antipattern merges, saveMemory, beads sync, …) gets the doc's embed
  // state reset, so the new content is re-embedded with a fresh retry budget and is
  // never excluded by the OLD content's exhausted embed_attempts. One trigger covers
  // every caller (codex HIGH, INCIDENT-2026-06-22). It fires only on an actual change
  // (`IS NOT` is null-safe) and does not touch hash, so it cannot recurse. Created
  // right after the embed_* column migrations above, so the columns it references
  // exist. NOT wrapped in try/catch: a creation failure means this load-bearing
  // reset is silently absent, so let it surface loudly rather than hide a footgun.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS reset_embed_on_hash_change
    AFTER UPDATE OF hash ON documents
    FOR EACH ROW WHEN OLD.hash IS NOT NEW.hash
    BEGIN
      UPDATE documents SET embed_state = 'pending', embed_attempts = 0, embed_error = NULL WHERE id = NEW.id;
    END;
  `);

  // Migration: add A-MEM columns to documents
  const amemMigrations: [string, string][] = [
    ["amem_keywords", "ALTER TABLE documents ADD COLUMN amem_keywords TEXT"],
    ["amem_tags", "ALTER TABLE documents ADD COLUMN amem_tags TEXT"],
    ["amem_context", "ALTER TABLE documents ADD COLUMN amem_context TEXT"],
  ];
  for (const [col, sql] of amemMigrations) {
    if (!colNames.has(col)) {
      try { db.exec(sql); } catch { /* column may already exist */ }
    }
  }

  // Migration: observation invalidation columns (Pattern I)
  const invalidationMigrations: [string, string][] = [
    ["invalidated_at", "ALTER TABLE documents ADD COLUMN invalidated_at TEXT"],
    ["invalidated_by", "ALTER TABLE documents ADD COLUMN invalidated_by INTEGER"],
    ["superseded_by", "ALTER TABLE documents ADD COLUMN superseded_by INTEGER"],
  ];
  for (const [col, sql] of invalidationMigrations) {
    if (!colNames.has(col)) {
      try { db.exec(sql); } catch { /* column may already exist */ }
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_documents_invalidated ON documents(invalidated_at) WHERE invalidated_at IS NOT NULL`);

  // Beads integration tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS beads_issues (
      beads_id TEXT PRIMARY KEY,
      doc_id INTEGER,
      issue_type TEXT,
      status TEXT,
      priority INTEGER,
      tags TEXT,
      assignee TEXT,
      parent_id TEXT,
      created_at TEXT,
      closed_at TEXT,
      last_synced_at TEXT,
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_beads_status ON beads_issues(status, priority)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_beads_parent ON beads_issues(parent_id)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS beads_dependencies (
      source_id TEXT NOT NULL,
      target_id TEXT NOT NULL,
      dep_type TEXT NOT NULL,
      created_at TEXT,
      PRIMARY KEY (source_id, target_id, dep_type),
      FOREIGN KEY (source_id) REFERENCES beads_issues(beads_id) ON DELETE CASCADE,
      FOREIGN KEY (target_id) REFERENCES beads_issues(beads_id) ON DELETE CASCADE
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_beads_deps_target ON beads_dependencies(target_id, dep_type)`);

  // MAGMA: Multi-graph relational memory
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_relations (
      source_id INTEGER NOT NULL,
      target_id INTEGER NOT NULL,
      relation_type TEXT NOT NULL,
      weight REAL DEFAULT 1.0,
      metadata TEXT,
      created_at TEXT,
      PRIMARY KEY (source_id, target_id, relation_type),
      FOREIGN KEY (source_id) REFERENCES documents(id) ON DELETE CASCADE,
      FOREIGN KEY (target_id) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_relations_source ON memory_relations(source_id, relation_type)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_relations_target ON memory_relations(target_id, relation_type)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_relations_weight ON memory_relations(weight DESC) WHERE weight > 0.5`);
  // MPFP composite index for efficient neighbor loading (GPT 5.4 recommendation)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_relations_mpfp ON memory_relations(source_id, relation_type, weight DESC, target_id)`);

  // s342 causal writer (C4′): per-invocation audit runs. run_key is UNIQUE NOT
  // NULL so a key collision fails loudly BEFORE inference results are written.
  db.exec(`
    CREATE TABLE IF NOT EXISTS causal_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_key TEXT NOT NULL UNIQUE,
      session_id TEXT,
      source TEXT NOT NULL,
      mode TEXT NOT NULL,
      model TEXT,
      prompt_version TEXT,
      prompt_sha256 TEXT,
      response_sha256 TEXT,
      outcome TEXT NOT NULL,
      new_doc_count INTEGER NOT NULL DEFAULT 0,
      window_doc_count INTEGER NOT NULL DEFAULT 0,
      candidate_count INTEGER NOT NULL DEFAULT 0,
      admitted_count INTEGER NOT NULL DEFAULT 0,
      edges_written INTEGER NOT NULL DEFAULT 0,
      edges_refused INTEGER NOT NULL DEFAULT 0,
      edges_errored INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      duration_ms INTEGER
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_causal_runs_ts ON causal_runs(started_at DESC, id DESC)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS causal_run_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES causal_runs(id) ON DELETE CASCADE,
      scope TEXT NOT NULL CHECK (scope IN ('document','pair','write')),
      event_type TEXT NOT NULL,
      source_doc_id INTEGER,
      target_doc_id INTEGER,
      source_fact_ordinal INTEGER,
      target_fact_ordinal INTEGER,
      confidence REAL,
      detail TEXT,
      created_at TEXT NOT NULL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_causal_run_events_run ON causal_run_events(run_id, id)`);

  // s342: append-only fact-pair witness sightings on causal edges. Identity is
  // the ORDINAL pair (facts are display snapshots); a live row must carry
  // visible evidence + full attribution; legacy rows (ordinals = -1) keep their
  // explicitly different compatibility contract. Witnesses are dependent
  // evidence of the edge — the composite FK cascades with it, never a second
  // lifecycle identity. Audit retention deletes runs only: run_id detaches via
  // SET NULL while denormalized model/prompt/run_key attribution survives.
  db.exec(`
    CREATE TABLE IF NOT EXISTS causal_witness_sightings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      target_id INTEGER NOT NULL,
      relation_type TEXT NOT NULL DEFAULT 'causal' CHECK (relation_type = 'causal'),
      source_fact_ordinal INTEGER NOT NULL,
      target_fact_ordinal INTEGER NOT NULL,
      source_fact TEXT,
      target_fact TEXT,
      reasoning TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
      model_identity TEXT NOT NULL DEFAULT '',
      prompt_version TEXT NOT NULL DEFAULT '',
      run_key TEXT NOT NULL,
      run_id INTEGER REFERENCES causal_runs(id) ON DELETE SET NULL,
      legacy INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      CHECK ((legacy = 0 AND source_fact_ordinal >= 0 AND target_fact_ordinal >= 0)
          OR (legacy = 1 AND source_fact_ordinal = -1 AND target_fact_ordinal = -1)),
      CHECK (legacy = 1 OR (length(COALESCE(source_fact,'')) > 0
                        AND length(COALESCE(target_fact,'')) > 0
                        AND length(reasoning) > 0
                        AND length(model_identity) > 0
                        AND length(prompt_version) > 0
                        AND length(run_key) > 0)),
      FOREIGN KEY (source_id, target_id, relation_type)
        REFERENCES memory_relations(source_id, target_id, relation_type) ON DELETE CASCADE
    )
  `);
  // ONE live sighting per (edge, ordinal pair, invocation); recurrence across
  // runs APPENDS under its own run_key. Plain columns — a valid targeted
  // ON CONFLICT target for the partial-index upsert.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_cws_live ON causal_witness_sightings
    (source_id, target_id, source_fact_ordinal, target_fact_ordinal, run_key)
    WHERE legacy = 0`);
  // EXACTLY ONE legacy row per physical edge — repeated materialization throws.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_cws_one_legacy ON causal_witness_sightings
    (source_id, target_id) WHERE legacy = 1`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cws_edge ON causal_witness_sightings
    (source_id, target_id, confidence DESC, created_at DESC, id DESC)`);

  // s342: NON-PRUNED archive for operator-retired causal edges — the supported,
  // reversible restoration path (`clawmem migrate causal-witnesses --restore-edge`).
  // Full row image, no FKs: the archive must survive everything, including audit
  // retention. An archive table (vs a retired_at column) keeps every existing
  // graph reader predicate unchanged.
  db.exec(`
    CREATE TABLE IF NOT EXISTS retired_causal_edges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id INTEGER NOT NULL,
      target_id INTEGER NOT NULL,
      relation_type TEXT NOT NULL,
      weight REAL,
      metadata TEXT,
      created_at TEXT,
      contradict_confidence REAL,
      retired_at TEXT NOT NULL,
      retired_run_key TEXT NOT NULL,
      operator_note TEXT,
      fingerprint TEXT NOT NULL
    )
  `);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_retired_causal_edge ON retired_causal_edges
    (source_id, target_id, relation_type)`);

  // A-MEM: Memory evolution tracking
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_evolution (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER NOT NULL,
      triggered_by INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      previous_keywords TEXT,
      new_keywords TEXT,
      previous_context TEXT,
      new_context TEXT,
      reasoning TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (memory_id) REFERENCES documents(id) ON DELETE CASCADE,
      FOREIGN KEY (triggered_by) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);
  // 62.2 (codex T11 #1, T12 #1): which ClawMem wrote an evolution entry. This version stamps every entry it
  // writes (`writer`); an older one cannot. The column and the evolution-writer floor are created together
  // in one transaction (never in the CREATE above), so an unstamped entry above the floor came from an older
  // process still running against the vault. Read-guarded; fail-closed: when it cannot commit, the open fails.
  fenceEvolutionWriters(db);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_evolution_memory_id ON memory_evolution(memory_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_evolution_triggered_by ON memory_evolution(triggered_by)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_evolution_created_at ON memory_evolution(created_at)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_nodes (
      entity_id TEXT PRIMARY KEY,
      entity_type TEXT,
      name TEXT,
      description TEXT,
      created_at TEXT,
      mention_count INTEGER DEFAULT 0,
      last_seen TEXT,
      canonical_id TEXT,
      vault TEXT DEFAULT 'default'
    )
  `);

  // Migrate existing entity_nodes tables (add new columns if missing)
  try { db.exec(`ALTER TABLE entity_nodes ADD COLUMN mention_count INTEGER DEFAULT 0`); } catch { /* column exists */ }
  try { db.exec(`ALTER TABLE entity_nodes ADD COLUMN last_seen TEXT`); } catch { /* column exists */ }
  try { db.exec(`ALTER TABLE entity_nodes ADD COLUMN canonical_id TEXT`); } catch { /* column exists */ }
  try { db.exec(`ALTER TABLE entity_nodes ADD COLUMN vault TEXT DEFAULT 'default'`); } catch { /* column exists */ }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_nodes_type ON entity_nodes(entity_type)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_nodes_vault ON entity_nodes(vault)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_nodes_mentions ON entity_nodes(mention_count DESC)`);
  // §11.1 (v0.9.0): expression index backing the `LOWER(name) IN (...) AND vault = ?`
  // batch lookup used by the context-surfacing entity-detection hot path.
  // Without this index the batch query devolves into a full scan on large vaults.
  // Idempotent via IF NOT EXISTS — existing vaults pick it up on next open.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_nodes_lower_name ON entity_nodes(LOWER(name), vault)`);

  // Entity mentions: entity ↔ document junction table
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_mentions (
      entity_id TEXT NOT NULL,
      doc_id INTEGER NOT NULL,
      mention_text TEXT,
      created_at TEXT,
      PRIMARY KEY (entity_id, doc_id),
      FOREIGN KEY (entity_id) REFERENCES entity_nodes(entity_id) ON DELETE CASCADE,
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_mentions_doc ON entity_mentions(doc_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_mentions_entity ON entity_mentions(entity_id)`);

  // Entity co-occurrences: pairs of entities appearing in the same document
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_cooccurrences (
      entity_a TEXT NOT NULL,
      entity_b TEXT NOT NULL,
      count INTEGER DEFAULT 1,
      last_cooccurred TEXT,
      PRIMARY KEY (entity_a, entity_b)
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_cooccurrences_a ON entity_cooccurrences(entity_a)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_cooccurrences_b ON entity_cooccurrences(entity_b)`);

  // SPO knowledge graph: temporal entity-relationship triples
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_triples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject_entity_id TEXT NOT NULL,
      predicate TEXT NOT NULL,
      object_entity_id TEXT,
      object_literal TEXT,
      valid_from TEXT,
      valid_to TEXT,
      confidence REAL DEFAULT 1.0,
      source_doc_id INTEGER,
      source_fact TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (subject_entity_id) REFERENCES entity_nodes(entity_id),
      FOREIGN KEY (object_entity_id) REFERENCES entity_nodes(entity_id),
      FOREIGN KEY (source_doc_id) REFERENCES documents(id)
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_triples_subject ON entity_triples(subject_entity_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_triples_object ON entity_triples(object_entity_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_triples_predicate ON entity_triples(predicate)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_entity_triples_valid ON entity_triples(valid_from, valid_to)`);

  // Per-source evidence for SPO triples (v0.32.0). One row per distinct
  // (triple, source_doc, source_fact) — the base row's inline source_doc_id/source_fact stay
  // frozen as the first sighting. Uniqueness is null-normalized: a plain UNIQUE treats NULLs as
  // distinct, which would let unattributed evidence duplicate unboundedly.
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_triple_provenance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      triple_id INTEGER NOT NULL REFERENCES entity_triples(id),
      source_doc_id INTEGER REFERENCES documents(id),
      source_fact TEXT,
      created_at TEXT NOT NULL
    )
  `);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_etp_evidence ON entity_triple_provenance
    (triple_id, COALESCE(source_doc_id, -1), COALESCE(source_fact, ''))`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_etp_triple_recent ON entity_triple_provenance
    (triple_id, created_at DESC, id DESC)`);
  // Idempotent backfill, READ-GUARDED (v0.16.0 discipline: a writable open on a healthy DB
  // must not wait on busy_timeout) — the INSERT runs only when at least one triple still lacks
  // a provenance row, so steady-state opens perform zero writes here. EVERY legacy triple gets
  // a row: one whose inline evidence is entirely NULL gets a single unattributed row (the
  // null-normalized unique index caps it at one), so evidenceCount is honest for legacy facts.
  const needsEvidenceBackfill = db.prepare(`
    SELECT 1 FROM entity_triples t
    WHERE NOT EXISTS (SELECT 1 FROM entity_triple_provenance p WHERE p.triple_id = t.id)
    LIMIT 1
  `).get();
  if (needsEvidenceBackfill) {
    db.exec(`
      INSERT OR IGNORE INTO entity_triple_provenance (triple_id, source_doc_id, source_fact, created_at)
      SELECT id, source_doc_id, source_fact, COALESCE(created_at, datetime('now'))
      FROM entity_triples
    `);
  }

  // Entity FTS5 for fuzzy name lookup
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS entities_fts USING fts5(entity_id, name, entity_type)`);

  // Entity enrichment state: tracks what input was used for extraction (idempotent --enrich)
  db.exec(`
    CREATE TABLE IF NOT EXISTS entity_enrichment_state (
      doc_id INTEGER PRIMARY KEY,
      input_hash TEXT NOT NULL,
      enriched_at TEXT NOT NULL,
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);

  // 3-tier consolidation: observations synthesized from clusters of related facts
  db.exec(`
    CREATE TABLE IF NOT EXISTS consolidated_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      observation TEXT NOT NULL,
      proof_count INTEGER NOT NULL DEFAULT 1,
      source_doc_ids TEXT NOT NULL DEFAULT '[]',
      trend TEXT NOT NULL DEFAULT 'NEW',
      status TEXT NOT NULL DEFAULT 'active',
      invalidated_at TEXT,
      invalidated_by INTEGER,
      superseded_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      collection TEXT
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_consolidated_obs_status ON consolidated_observations(status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_consolidated_obs_trend ON consolidated_observations(trend)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_consolidated_obs_proof ON consolidated_observations(proof_count DESC)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS intent_classifications (
      query_hash TEXT PRIMARY KEY,
      query_text TEXT,
      intent TEXT,
      confidence REAL,
      temporal_start TEXT,
      temporal_end TEXT,
      cached_at TEXT
    )
  `);

  db.exec(`CREATE INDEX IF NOT EXISTS idx_intent_cache_time ON intent_classifications(cached_at)`);

  // Recall tracking: append-only event log for every doc surfaced by retrieval
  // usage_id is informational (no FK) — links to context_usage.id in the same vault
  // but may reference a different vault's row in cross-vault scenarios.
  // Cross-vault linkage uses session_id + turn_index instead.
  db.exec(`
    CREATE TABLE IF NOT EXISTS recall_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id INTEGER NOT NULL,
      query_hash TEXT NOT NULL,
      search_score REAL NOT NULL,
      session_id TEXT NOT NULL,
      usage_id INTEGER,
      turn_index INTEGER NOT NULL DEFAULT 0,
      surfaced_at TEXT NOT NULL DEFAULT (datetime('now')),
      was_referenced INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);
  // Migration: add usage_id + turn_index columns to existing recall_events tables
  const reCols = db.prepare("PRAGMA table_info(recall_events)").all() as { name: string }[];
  const reColNames = new Set(reCols.map(c => c.name));
  if (!reColNames.has("usage_id")) {
    try { db.exec(`ALTER TABLE recall_events ADD COLUMN usage_id INTEGER`); } catch { /* exists */ }
  }
  if (!reColNames.has("turn_index")) {
    try { db.exec(`ALTER TABLE recall_events ADD COLUMN turn_index INTEGER NOT NULL DEFAULT 0`); } catch { /* exists */ }
  }
  // t61 (codex F60-3): idempotency key for drainer-written events. NULL for
  // every non-drainer writer (plain inserts, pre-t61 rows); the partial
  // unique index makes a keyed re-insert a no-op (INSERT OR IGNORE), so a
  // bookkeeping retry after a partial apply cannot duplicate events.
  if (!reColNames.has("dedupe_key")) {
    try { db.exec(`ALTER TABLE recall_events ADD COLUMN dedupe_key TEXT`); } catch { /* exists */ }
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_recall_events_dedupe ON recall_events(dedupe_key) WHERE dedupe_key IS NOT NULL`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_recall_events_usage ON recall_events(usage_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_recall_events_doc ON recall_events(doc_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_recall_events_session ON recall_events(session_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_recall_events_surfaced ON recall_events(surfaced_at)`);

  // Recall stats: derived summary recomputed by background worker
  db.exec(`
    CREATE TABLE IF NOT EXISTS recall_stats (
      doc_id INTEGER PRIMARY KEY,
      recall_count INTEGER NOT NULL DEFAULT 0,
      unique_queries INTEGER NOT NULL DEFAULT 0,
      recall_days INTEGER NOT NULL DEFAULT 0,
      total_score REAL NOT NULL DEFAULT 0,
      max_score REAL NOT NULL DEFAULT 0,
      first_recalled_at TEXT,
      last_recalled_at TEXT,
      diversity_score REAL NOT NULL DEFAULT 0,
      spacing_score REAL NOT NULL DEFAULT 0,
      negative_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE
    )
  `);

  // Migration: add contradict_confidence to memory_relations
  const mrCols = db.prepare("PRAGMA table_info(memory_relations)").all() as { name: string }[];
  const mrColNames = new Set(mrCols.map(c => c.name));
  if (!mrColNames.has("contradict_confidence")) {
    try { db.exec(`ALTER TABLE memory_relations ADD COLUMN contradict_confidence REAL`); } catch { /* column exists */ }
  }

  // v0.8.0 Ext 5: Heavy maintenance lane journal. Every scheduled attempt
  // writes one row — including skips — so operators can reconstruct why a
  // lane did or did not run on any tick.
  db.exec(`
    CREATE TABLE IF NOT EXISTS maintenance_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lane TEXT NOT NULL,
      phase TEXT NOT NULL,
      status TEXT NOT NULL,
      reason TEXT,
      selected_count INTEGER NOT NULL DEFAULT 0,
      processed_count INTEGER NOT NULL DEFAULT 0,
      created_count INTEGER NOT NULL DEFAULT 0,
      updated_count INTEGER NOT NULL DEFAULT 0,
      rejected_count INTEGER NOT NULL DEFAULT 0,
      null_call_count INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT,
      metrics_json TEXT
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_maintenance_runs_lane_started ON maintenance_runs(lane, started_at DESC)`);

  // v0.8.0 Ext 5: DB-backed worker lease table for multi-process exclusivity
  // on the heavy lane. Lease holders fence via random token; expired leases
  // are reclaimed via atomic upsert inside a transaction.
  db.exec(`
    CREATE TABLE IF NOT EXISTS worker_leases (
      worker_name TEXT PRIMARY KEY,
      lease_token TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )
  `);

  // v0.29.0: durable contradiction-judge audit. One judge_runs row per evaluation
  // (a provider-failure→heuristic fallback is TWO rows linked by fallback_from_run_id,
  // pruned as a unit via the self-FK cascade); judge_events carries per-verdict /
  // per-reject / per-error facts. Interactive hosts do not persist hook stderr, so
  // these rows are the only durable evidence erosion calibration can read.
  db.exec(`
    CREATE TABLE IF NOT EXISTS judge_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL DEFAULT (datetime('now')),
      session_id TEXT,
      consumer TEXT NOT NULL,
      lane TEXT NOT NULL,
      model TEXT,
      endpoint TEXT,
      prompt_version TEXT,
      new_fact_count INTEGER NOT NULL DEFAULT 0,
      candidate_count INTEGER NOT NULL DEFAULT 0,
      response_sha256 TEXT,
      outcome TEXT NOT NULL,
      fallback_from_run_id INTEGER REFERENCES judge_runs(id) ON DELETE CASCADE,
      entries_admitted INTEGER NOT NULL DEFAULT 0,
      entries_rejected INTEGER NOT NULL DEFAULT 0,
      entries_duplicate INTEGER NOT NULL DEFAULT 0,
      entries_inconsistent INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_judge_runs_consumer_ts ON judge_runs(consumer, ts DESC)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_judge_runs_fallback ON judge_runs(fallback_from_run_id)`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS judge_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES judge_runs(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      new_idx INTEGER,
      old_idx INTEGER,
      new_ref TEXT,
      old_ref TEXT,
      relation TEXT,
      confidence REAL,
      reasoning_head TEXT,
      reason_code TEXT,
      action TEXT,
      evidence_head TEXT,
      score_before REAL,
      score_after REAL
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_judge_events_run ON judge_events(run_id)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_judge_events_action ON judge_events(action)`);

  // 62.2 (codex T9 #3, T12 #2): an A-MEM note a legacy pre-compaction snapshot shaped (and one an older
  // ClawMem evolved again after its reset) is cleared for a rebuild from its own document, and marked in its
  // evolution history (compaction-state.ts). Read-guarded and fail-open: nothing to reset means no write.
  resetLegacyDerivedNotes(db);

  // 62.1 D10: the stop-pipeline tables and the writer fence (stop-schema.ts), LAST, so every table it alters or
  // fences exists. Read-guarded; a failure leaves the store open with Stop work disabled for this connection.
  installStopPipelineSchema(db);
}


// v0.8.1 Ext 6b: per-database cache for the query_text column presence on
// context_usage. Set once at migration time so insertUsageFn can pick the
// correct INSERT shape without running PRAGMA on every write. Falls back
// to `false` (safe — equivalent to pre-migration behavior) when absent.
const contextUsageHasQueryTextCache = new WeakMap<Database, boolean>();
const contextUsageHasDedupeKeyCache = new WeakMap<Database, boolean>();

/**
 * Fatal, non-recoverable vector-store errors. These abort the embed run rather
 * than being swallowed as per-fragment failures. A dimension/schema mismatch must
 * NEVER silently drop an existing table — the only path that clears vectors is the
 * explicit clearAllEmbeddings (gated behind `embed --force`). See
 * INCIDENT-2026-06-22 §12 + EMBED-LEASE-RENEWAL-DESIGN.md.
 */
import { FatalVectorError, VecPoisonError, EmbedEnvelopeError, assertStorableTyped, storedVector, storableVector, usableDistance } from "./vector-guard.ts";
export { FatalVectorError, VecPoisonError, EmbedEnvelopeError };

/**
 * Rethrow a fatal vector error (dimension / model / schema mismatch) so a searchVec() fallback
 * catch surfaces it instead of silently degrading to BM25. Transient conditions (timeout, absent
 * vectors) are NOT FatalVectorError and remain swallowed by the caller, as before. Apply this at the
 * FTS-fallback catch sites that wrap searchVec.
 */
export function rethrowIfFatalVectorError(e: unknown): void {
  if (e instanceof FatalVectorError) throw e;
}

export class VecDimensionMismatchError extends FatalVectorError {
  constructor(public readonly existingDim: number, public readonly requestedDim: number) {
    super(`Embedding dimension changed: vectors_vec is float[${existingDim}] but the model now returns float[${requestedDim}]. Run 'clawmem embed --force' to clear and rebuild the full vault.`);
    this.name = "VecDimensionMismatchError";
  }
}

export class VecSchemaError extends FatalVectorError {
  constructor(message: string) {
    super(message);
    this.name = "VecSchemaError";
  }
}

/** Give an error its raw model names without listing them: a console prints an error's enumerable fields next to its
 * message, and a URL recorded as a model name can hold credentials. */
function hideFields(error: Error, fields: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(fields)) Object.defineProperty(error, name, { value, enumerable: false });
}

export class VecModelMismatchError extends FatalVectorError {
  declare readonly expectedModel: string;
  declare readonly actualModel: string;
  constructor(expectedModel: string, actualModel: string) {
    super(`Embedding model changed mid-run: the vault is being built with "${displayModel(expectedModel)}" but the endpoint now returns "${displayModel(actualModel)}". Mixing different models in one vector space (even at the same dimension) makes cosine similarity meaningless. Run 'clawmem embed --force' to rebuild with the current model.`);
    this.name = "VecModelMismatchError";
    hideFields(this, { expectedModel, actualModel });
  }
}

/**
 * Read-path sibling of VecModelMismatchError. VecModelMismatchError fires only mid-embed-run; this
 * one fires on the QUERY path when the vault's stored vectors were embedded with one model but the
 * active embedding endpoint now returns a different model at the SAME dimension (so the dimension
 * guard cannot catch it). Matching the new model's query vector against the old model's stored
 * vectors is cosine-meaningless, so searchVec throws this rather than serving corrupted results.
 */
export class VecReadModelMismatchError extends FatalVectorError {
  declare readonly storedModels: string[];
  declare readonly activeModel: string;
  constructor(storedModels: string[], activeModel: string) {
    super(`Embedding model mismatch on the query path: the vault's vectors were embedded with ${storedModels.map(m => `"${displayModel(m)}"`).join(", ")} but the active embedding endpoint now returns "${displayModel(activeModel)}". At the same dimension the dimension guard cannot catch this, and matching the new model's query vector against the old model's stored vectors makes cosine similarity meaningless. Run 'clawmem embed --force' to rebuild the vault with the current model.`);
    this.name = "VecReadModelMismatchError";
    hideFields(this, { storedModels, activeModel });
  }
}

// Fail-open surfacing for a read-path model mismatch: warn LOUDLY once per process, then let the
// caller degrade to BM25. For hooks that MUST NOT throw — context-surfacing (UserPromptSubmit) and
// the Stop hooks (decision-extractor) — a throwing hook breaks that turn. Explicit query paths use
// rethrowIfFatalVectorError instead. The once-flag is process-global so the warning fires exactly
// once no matter which hook trips it first.
let _warnedVectorModelMismatch = false;
export function warnOnceOnVectorModelMismatch(e: unknown): void {
  if (e instanceof VecReadModelMismatchError && !_warnedVectorModelMismatch) {
    _warnedVectorModelMismatch = true;
    console.warn(`[clawmem] ${e.message}`);
  }
}

// A FatalVectorError so it propagates out of the per-fragment catch and aborts the
// embed run. Thrown both by cmdEmbed (between fragments) and INSIDE insertEmbedding's
// write transaction (atomic lease-token fence) when the lease was reclaimed.
export class EmbedLeaseLostError extends FatalVectorError {
  constructor() {
    super("Embedding lease lost (another embed process took over). Re-run 'clawmem embed'.");
    this.name = "EmbedLeaseLostError";
  }
}

/** A held embedding-lease identity, passed into vector mutations so each can verify
 *  ownership before mutating — a process that lost the lease cannot wipe/recreate/write
 *  the vector store under the new holder. */
export type LeaseGuard = { workerName: string; token: string };

/**
 * Throw EmbedLeaseLostError if the caller no longer holds the named lease. Call as the
 * FIRST statement inside a write transaction (before any mutation), so the check and
 * the writes are atomic under SQLite's single-writer serialization — no other holder
 * can interleave a reclaim between the check and the mutation. No-op when leaseGuard
 * is omitted (non-embed callers).
 */
export function assertLeaseHeld(db: Database, leaseGuard?: LeaseGuard): void {
  if (!leaseGuard) return;
  const row = db.prepare(`SELECT lease_token FROM worker_leases WHERE worker_name = ?`).get(leaseGuard.workerName) as { lease_token: string } | null;
  if (!row || row.lease_token !== leaseGuard.token) {
    throw new EmbedLeaseLostError();
  }
}

/**
 * Single source of truth for vectors_vec schema validation. Reads the table DDL
 * and returns:
 *   - null      → table ABSENT
 *   - <integer> → table VALID (vec0 schema: hash_seq + float[N] + cosine); the N
 *   - throws VecSchemaError → table PRESENT but its schema is unexpected
 *     (missing float[N], hash_seq, or distance_metric=cosine; malformed/legacy DDL).
 * No caching: a stale per-process dim cache could bypass this validation when
 * another process changed the table. The embed lease serializes embeds, and the
 * old cache fast-path is removed so validation is unconditional on every call.
 * Case-insensitive, whitespace-tolerant.
 */
function readVecTableDim(db: Database): number | null {
  const info = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='vectors_vec'`).get() as { sql: string } | null;
  if (!info) return null;
  const m = info.sql.match(/float\s*\[\s*(\d+)\s*\]/i);
  const hasHashSeq = /\bhash_seq\b/i.test(info.sql);
  const hasCosine = /distance_metric\s*=\s*cosine/i.test(info.sql);
  if (!m || !hasHashSeq || !hasCosine) {
    throw new VecSchemaError(`vectors_vec exists but its schema is unexpected (need hash_seq + float[N] + distance_metric=cosine): ${info.sql}`);
  }
  return parseInt(m[1]!, 10);
}

function ensureVecTableInternal(db: Database, dimensions: number, leaseGuard?: LeaseGuard): void {
  const existing = readVecTableDim(db); // null=absent, N=valid, throws VecSchemaError if malformed
  if (existing !== null) {
    // NEVER drop an existing table on a dimension mismatch — that silently destroys
    // the vault's vectors while the metadata-based worklist skips the now-vectorless
    // docs (INCIDENT-2026-06-22). Throw; the run aborts. Clear+rebuild happens only
    // via clearAllEmbeddings (`embed --force`).
    if (existing !== dimensions) throw new VecDimensionMismatchError(existing, dimensions);
    return; // exists at the right dim + valid schema → nothing to do
  }
  // Table absent → create it ATOMICALLY. The lease assertion, a RE-CHECK of absence,
  // and the CREATE run in ONE immediate-write-lock transaction, so no other process
  // can clear/recreate between the check and the CREATE (closes the TOCTOU): a process
  // that lost its lease cannot create an empty table at the wrong dimension under the
  // new holder, and two creators cannot race. (vec0 CREATE works inside a transaction.)
  db.transaction(() => {
    assertLeaseHeld(db, leaseGuard);
    const recheck = readVecTableDim(db);
    if (recheck !== null) {
      // Another holder created it while we waited for the write lock.
      if (recheck !== dimensions) throw new VecDimensionMismatchError(recheck, dimensions);
      return;
    }
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vectors_vec USING vec0(hash_seq TEXT PRIMARY KEY, embedding float[${dimensions}] distance_metric=cosine)`);
  }).immediate();
}

/**
 * Public accessor for the vectors_vec dimension. Returns null if absent, the
 * integer dimension if valid, or throws VecSchemaError if the table exists with
 * a malformed/unexpected schema (see readVecTableDim).
 */
export function getVecTableDim(db: Database): number | null {
  return readVecTableDim(db);
}

/**
 * Prewarm the sqlite-vec payload into OS page cache with a single brute-force MATCH using a ZERO
 * query vector. Decoupled from the embedding server on purpose — it works when the embed server is
 * down at boot or CLAWMEM_NO_LOCAL_MODELS=true, unlike a searchVec()-based prewarm (which embeds
 * first and would silently no-op). Returns true ONLY if a scan actually ran (a vector table with a
 * known dimension exists), so callers never log a false-positive "warmed". The k-NN MATCH is
 * brute-force, so it touches every vector chunk — exactly the payload we want cache-resident.
 *
 * SYNCHRONOUS: on a cold index of several GB it blocks its process for minutes. Only the eval harness's own daemon
 * child uses it, before it reports ready; the watcher warms the cache in a child process (vector-prewarm.ts).
 */
export function prewarmVectors(db: Database): boolean {
  const dim = getVecTableDim(db);
  if (!dim || dim <= 0) return false;
  const zero = new Float32Array(dim);
  db.prepare(`SELECT hash_seq FROM vectors_vec WHERE embedding MATCH ? AND k = ?`).all(zero, 1);
  return true;
}

/** Floor for the periodic re-prewarm interval. Below this, a large-vault (~1.5 GB) brute-force scan
 *  runs near-continuously and can saturate the I/O, so any smaller positive
 *  request is clamped UP to this value. */
export const PREWARM_MIN_INTERVAL_MS = 60_000;
/** Default periodic re-prewarm interval when CLAWMEM_PREWARM_INTERVAL_MS is unset or unparseable. */
export const PREWARM_DEFAULT_INTERVAL_MS = 600_000;

/**
 * Resolve the raw CLAWMEM_PREWARM_INTERVAL_MS env value into a SAFE interval for the watcher. This
 * policy is kept OUT of the permissive `startPeriodicPrewarm` mechanism (vector-prewarm.ts) (so unit tests can still use
 * tiny intervals) and applied only on the production env path.
 *   - unset / empty / unparseable → default (600000). Garbage must NOT silently disable the
 *     mitigation, nor be read as a tiny interval.
 *   - exactly 0 → 0 (the documented off switch; `startPeriodicPrewarm` then returns null).
 *   - negative → default (nonsensical; neither an intentional disable nor a fast loop).
 *   - 0 < n < floor → clamped UP to the 60s floor. Prevents the near-continuous scan loop that e.g.
 *     "1" or "1e3" would otherwise schedule. NOTE: `Number("1e3") === 1000` whereas
 *     `parseInt("1e3", 10) === 1`, so `Number()` is used deliberately (parseInt silently truncates
 *     at the "e").
 *   - n >= floor → floored to an integer and used as-is.
 */
export function resolvePrewarmIntervalMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return PREWARM_DEFAULT_INTERVAL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return PREWARM_DEFAULT_INTERVAL_MS;
  if (n === 0) return 0;
  if (n < 0) return PREWARM_DEFAULT_INTERVAL_MS;
  return Math.max(PREWARM_MIN_INTERVAL_MS, Math.floor(n));
}

/**
 * The DISTINCT non-empty embedding models stored in the vault (empty array if no
 * embeddings exist). Used to detect model drift BETWEEN runs — a different model at
 * the SAME dimension produces a heterogeneous vector space that dimension checks
 * cannot catch. Returning ALL distinct models (not just the majority) lets callers
 * also detect an ALREADY-heterogeneous vault (length > 1) instead of hiding the
 * minority behind a majority match. The implicit embed path aborts and requires
 * `embed --force` on any drift.
 */
export function getVecModels(db: Database): string[] {
  // Join to ACTIVE documents so stale/orphaned content_vectors rows (an obsolete
  // model on an inactive hash, not yet cleaned) cannot trigger a permanent
  // "mixed models" abort that would block the very cleanup that removes them.
  const rows = db.prepare(
    `SELECT DISTINCT cv.model
     FROM content_vectors cv
     JOIN documents d ON d.hash = cv.hash AND d.active = 1
     WHERE cv.model IS NOT NULL AND cv.model != ''
     ORDER BY cv.model`
  ).all() as { model: string }[];
  return rows.map(r => r.model);
}

// =============================================================================
// Store Factory
// =============================================================================

export type Store = {
  db: Database;
  dbPath: string;
  close: () => void;
  ensureVecTable: (dimensions: number, leaseGuard?: LeaseGuard) => void;
  getVecTableDim: () => number | null;
  getVecModels: () => string[];

  // Index health
  getHashesNeedingEmbedding: () => number;
  getIndexHealth: () => IndexHealthInfo;
  getStatus: () => IndexStatus;

  // Caching
  getCacheKey: typeof getCacheKey;
  getCachedResult: (cacheKey: string) => string | null;
  setCachedResult: (cacheKey: string, result: string) => void;
  clearCache: () => void;

  // Cleanup and maintenance
  deleteLLMCache: () => number;
  cleanupOrphanedContent: () => number;
  vacuumDatabase: () => void;

  // Context
  getContextForFile: (filepath: string) => string | null;
  getContextForPath: (collectionName: string, path: string) => string | null;
  getCollectionByName: (name: string) => { name: string; pwd: string; glob_pattern: string } | null;
  getCollectionsWithoutContext: () => { name: string; pwd: string; doc_count: number }[];
  getTopLevelPathsWithoutContext: (collectionName: string) => string[];

  // Virtual paths
  parseVirtualPath: typeof parseVirtualPath;
  buildVirtualPath: typeof buildVirtualPath;
  isVirtualPath: typeof isVirtualPath;
  resolveVirtualPath: (virtualPath: string) => string | null;
  toVirtualPath: (absolutePath: string) => string | null;

  // Search
  searchFTS: (query: string, limit?: number, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, excludeCollections?: string[], opts?: { observationsOnly?: boolean }) => SearchResult[];
  searchVec: (query: string, model: string, limit?: number, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, deadline?: MonoDeadline) => Promise<SearchResult[]>;
  searchVecWithFaults: (query: string, model: string, limit?: number, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, deadline?: MonoDeadline) => Promise<VecSearchResult>;
  searchVecDetailed: (query: string, model: string, limit?: number, opts?: VecSearchDetailedOpts) => Promise<VecSearchDetailedResult>;
  searchVecDetailedLegs: (legs: VecLeg[], model: string) => Promise<(i: number) => Promise<VecSearchDetailedResult>>;

  // Query expansion & reranking
  expandQuery: (query: string, opts?: { intent?: string; deadline?: MonoDeadline }) => Promise<ExpandedQuery[]>;
  rerank: (query: string, documents: { file: string; text: string }[], model?: string, intent?: string, options?: RerankProbeOptions) => Promise<{ file: string; score: number }[]>;

  // Document retrieval
  findDocument: (filename: string, options?: { includeBody?: boolean }) => DocumentResult | DocumentNotFound;
  getDocumentBody: (doc: DocumentResult | { filepath: string }, fromLine?: number, maxLines?: number) => string | null;
  findDocuments: (pattern: string, options?: { includeBody?: boolean; maxBytes?: number }) => { docs: MultiGetResult[]; errors: string[] };

  // Fuzzy matching and docid lookup
  findSimilarFiles: (query: string, maxDistance?: number, limit?: number) => string[];
  matchFilesByGlob: (pattern: string) => { filepath: string; displayPath: string; bodyLength: number }[];
  findDocumentByDocid: (docid: string) => { filepath: string; hash: string } | null;

  // Document indexing operations
  insertContent: (hash: string, content: string, createdAt: string) => void;
  insertDocument: (collectionName: string, path: string, title: string, hash: string, createdAt: string, modifiedAt: string, origin?: DocumentOrigin) => void;
  findActiveDocument: (collectionName: string, path: string) => { id: number; hash: string; title: string; pinned: number; snoozed_until: string | null; confidence: number } | null;
  findAnyDocument: (collectionName: string, path: string) => { id: number; hash: string; title: string; active: number } | null;
  reactivateDocument: (documentId: number, title: string, hash: string, modifiedAt: string) => boolean;
  updateDocumentTitle: (documentId: number, title: string, modifiedAt: string) => void;
  updateDocument: (documentId: number, title: string, hash: string, modifiedAt: string) => void;
  deactivateDocument: (collectionName: string, path: string, reason: DeactivationReason) => void;
  getActiveDocumentPaths: (collectionName: string) => string[];
  getReconcilableDocumentPaths: (collectionName: string) => string[];

  // Vector/embedding operations
  getHashesForEmbedding: () => { hash: string; body: string; path: string }[];
  getHashesNeedingFragments: () => { hash: string; body: string; path: string; title: string; collection: string }[];
  clearAllEmbeddings: (leaseGuard?: LeaseGuard) => void;
  getVectorConsistency: () => { cvCount: number; vvCount: number; cvMissingVv: number; vvOrphan: number; pending: number };
  insertEmbedding: (hash: string, seq: number, pos: number, embedding: Float32Array, model: string, embeddedAt: string, fragmentType?: string, fragmentLabel?: string, canonicalId?: string, leaseGuard?: LeaseGuard, embedInputFp?: string) => void;
  cleanStaleEmbeddings: (leaseGuard?: LeaseGuard) => number;
  saveCanaryBaseline: (profileKey: string, probes: { probeId: string; embedding: Float32Array }[], pairMargins: Record<string, number>, leaseGuard?: LeaseGuard) => void;
  getCanaryBaseline: (profileKey: string) => { probes: Map<string, Float32Array>; pairMargins: Record<string, number>; embeddedAt: string } | null;
  setVaultFlag: (flag: string, value: string, leaseGuard?: LeaseGuard) => void;
  getVaultFlag: (flag: string) => string | null;
  clearVaultFlag: (flag: string, leaseGuard?: LeaseGuard) => void;

  // SAME: Observation metadata
  updateObservationFields: (docPath: string, collectionName: string, fields: { observation_type?: string; facts?: string; narrative?: string; concepts?: string; files_read?: string; files_modified?: string }) => void;

  // SAME: Session tracking
  insertSession: (sessionId: string, startedAt: string, machine?: string) => void;
  updateSession: (sessionId: string, updates: { endedAt?: string; handoffPath?: string; filesChanged?: string[]; summary?: string }) => void;
  getSession: (sessionId: string) => SessionRecord | null;
  getRecentSessions: (limit: number) => SessionRecord[];

  // SAME: Context usage tracking
  insertUsage: (usage: UsageRecord) => number;
  /** BUILD-5 t60/t61 (F59-2, F60-5): fill the injected paths/tokens onto an alignment row written at retrieval-commit time. Guarded — the UPDATE applies only when the row still matches the expected session/turn identity for the context-surfacing hook, and the return reports whether exactly that row changed. Off-process drainer path — never called from the hook's blocking lifetime. */
  updateUsageInjection: (id: number, injectedPaths: string[], estimatedTokens: number, expect: { sessionId: string; turnIndex: number }) => boolean;
  getUsageForSession: (sessionId: string) => UsageRow[];
  markUsageReferenced: (id: number) => void;

  // SAME: Document metadata operations
  updateDocumentMeta: (docId: number, meta: { domain?: string; workstream?: string; tags?: string; content_type?: string; review_by?: string; confidence?: number; quality_score?: number; authored_at?: string | null }) => void;
  incrementAccessCount: (paths: string[]) => void;
  getDocumentsByType: (contentType: string, limit?: number, opts?: { orderBy?: "operational" | "effective" }) => DocumentRow[];
  getStaleDocuments: (beforeDate: string) => DocumentRow[];
  pinDocument: (collection: string, path: string, pinned: boolean) => void;
  snoozeDocument: (collection: string, path: string, until: string | null) => void;

  // Embed state tracking
  /** v0.43.7 (BACKLOG 82.2): returns the ids of the document rows whose `embed_attempts` it incremented — the charge receipt. */
  markEmbedStart: (hash: string, leaseGuard?: LeaseGuard) => number[];
  /**
   * v0.43.7 (BACKLOG 82.2): give back ONE attempt and record `error` on exactly the rows of a charge receipt that
   * still have that hash, are active and are `pending`. One immediate transaction that asserts the lease. Returns
   * the number of rows refunded.
   */
  refundEmbedAttempt: (hash: string, chargedIds: number[], error: string, leaseGuard?: LeaseGuard) => number;
  markEmbedSynced: (hash: string, leaseGuard?: LeaseGuard) => void;
  markEmbedFailed: (hash: string, error: string, leaseGuard?: LeaseGuard) => void;
  getEmbedStats: () => { pending: number; synced: number; failed: number };

  // Beads integration
  syncBeadsIssues: (projectDir: string) => Promise<{ synced: number; created: number; newDocIds: number[] }>;
  detectBeadsProject: (cwd: string) => string | null;

  // MAGMA graph building
  buildTemporalBackbone: () => number;
  countActiveRelations: (relationType: string) => number;
  buildSemanticGraph: (threshold?: number) => Promise<number>;
  /** As `buildSemanticGraph`, with the count of neighbour rows skipped for an unusable distance (82.2 D4). */
  buildSemanticGraphDetailed: (threshold?: number) => Promise<SemanticGraphBuild>;

  // A-MEM: Self-Evolving Memory
  constructMemoryNote: (llm: LlamaCpp, docId: number) => Promise<any>;
  storeMemoryNote: (docId: number, note: any) => boolean;
  generateMemoryLinks: (llm: LlamaCpp, docId: number, kNeighbors?: number) => Promise<number>;
  evolveMemories: (llm: LlamaCpp, memoryId: number, triggeredBy: number) => Promise<boolean>;
  postIndexEnrich: (llm: LlamaCpp, docId: number, isNew: boolean) => Promise<EnrichOutcome>;
  findCausalLinks: (docId: number, direction?: 'causes' | 'caused_by' | 'both', maxDepth?: number) => CausalEdgesResult;
  getEvolutionTimeline: (docId: number, limit?: number) => EvolutionEntry[];

  // Entity resolution + co-occurrence
  enrichDocumentEntities: (llm: LLM, docId: number, vault?: string) => Promise<number>;
  searchEntities: (query: string, limit?: number) => { entity_id: string; name: string; type: string; mention_count: number; cooccurrence_count: number }[];
  getEntityGraphNeighbors: (seedDocIds: number[], limit?: number) => { docId: number; score: number; viaEntity: string }[];

  // SPO knowledge graph
  addTriple: (subjectEntityId: string, predicate: string, objectEntityId: string | null, objectLiteral: string | null, options?: { validFrom?: string; validTo?: string; confidence?: number; sourceDocId?: number; sourceFact?: string }) => number;
  invalidateTriple: (subjectEntityId: string, predicate: string, objectEntityId: string | null, objectLiteral: string | null, endedDate?: string) => number;
  queryEntityTriples: (entityId: string, options?: { asOf?: string; direction?: "outgoing" | "incoming" | "both"; includeProvenance?: boolean; provenanceLimit?: number }) => { id: number; direction: string; subject: string; predicate: string; object: string; validFrom: string | null; validTo: string | null; confidence: number; current: boolean; evidenceCount?: number; sources?: { docId: number | null; collection: string | null; path: string | null; fact: string | null; at: string }[] }[];
  getTripleStats: () => { totalTriples: number; currentFacts: number; expiredFacts: number; predicateTypes: string[] };

  // Recall tracking
  insertRecallEvents: (events: { docId: number; queryHash: string; searchScore: number; sessionId: string; usageId?: number; turnIndex?: number; wasReferenced?: boolean; dedupeKey?: string }[]) => number;
  recomputeRecallStats: () => number;
  getRecallStats: (docId: number) => RecallStatsRow | null;
  getRecallStatsAll: (minRecallCount?: number) => RecallStatsRow[];
  markRecallEventsReferenced: (sessionId: string, docIds: number[]) => void;

  // Co-activation tracking
  recordCoActivation: (paths: string[]) => void;
  getCoActivated: (path: string, limit?: number) => { path: string; count: number }[];

  // Usage relation tracking
  insertRelation: (fromDoc: number, toDoc: number, relType: string, weight?: number) => void;

  // Engram integration: unified save API for hook-generated memories
  saveMemory: (params: SaveMemoryParams) => SaveMemoryResult;
  hashNormalized: typeof hashNormalized;

  // Engram integration: temporal timeline
  timeline: (docId: number, options?: { before?: number; after?: number; sameCollection?: boolean }) => TimelineResult;

  // Document archival & lifecycle
  archiveDocuments: (ids: number[]) => number;
  getArchiveCandidates: (policy: import("./collections.ts").LifecyclePolicy) => { id: number; collection: string; path: string; title: string; modified_at: string; last_accessed_at: string | null; content_type: string }[];
  restoreArchivedDocuments: (filter: { ids?: number[]; collection?: string; sinceDate?: string }) => number;
  getLifecycleStats: () => { active: number; archived: number; forgotten: number; pinned: number; snoozed: number; neverAccessed: number; oldestAccess: string | null; deactivation_reasons: { absent: number; forget: number; archive: number; unknown_legacy: number } };
  searchArchived: (query: string, limit?: number) => { id: number; collection: string; path: string; title: string; archived_at: string; score: number }[];
};

/**
 * Create a new store instance with the given database path.
 * If no path is provided, uses the default path (~/.cache/qmd/index.sqlite).
 *
 * @param dbPath - Path to the SQLite database file
 * @returns Store instance with all methods bound to the database
 */
export function createStore(dbPath?: string, opts?: { readonly?: boolean; busyTimeout?: number }): Store {
  const resolvedPath = dbPath || getDefaultDbPath();
  const db = opts?.readonly
    ? openDatabase(resolvedPath, { readonly: true })
    : openDatabase(resolvedPath);
  if (!opts?.readonly) {
    initializeDatabase(db, opts?.busyTimeout ?? 15000);
  } else {
    // Readonly: set busy_timeout FIRST so the journal_mode PRAGMA below
    // doesn't race when concurrent processes open the DB. PRAGMA
    // journal_mode=WAL can contend when switching or initializing WAL
    // state, even on readonly handles. Public-API hardening — no
    // production caller in this repo currently passes readonly:true,
    // but the ordering invariant should hold regardless. Issue #13.
    db.exec(`PRAGMA busy_timeout = ${opts?.busyTimeout ?? 5000}`);
    loadVecExtension(db);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA query_only = ON");
  }
  // For the writable branch: initializeDatabase() set opts.busyTimeout (default 15000) during DDL —
  // reset to operational value here. For readonly: already set inside the
  // branch above; this assignment is a no-op rewrite to the same value.
  db.exec(`PRAGMA busy_timeout = ${opts?.busyTimeout ?? 5000}`);
  // The filtered-search capability gate is decided at store open (memoized per process).
  vecCapability(db);
  // The stored-vector health verdict is read ONCE here, before any timed leg; legs read the cache.
  loadVectorHealth(db);

  return {
    db,
    dbPath: resolvedPath,
    close: () => db.close(),
    ensureVecTable: (dimensions: number, leaseGuard?: LeaseGuard) => ensureVecTableInternal(db, dimensions, leaseGuard),
    getVecTableDim: () => getVecTableDim(db),
    getVecModels: () => getVecModels(db),

    // Index health
    getHashesNeedingEmbedding: () => getHashesNeedingEmbedding(db),
    getIndexHealth: () => getIndexHealth(db),
    getStatus: () => getStatus(db),

    // Caching
    getCacheKey,
    getCachedResult: (cacheKey: string) => getCachedResult(db, cacheKey),
    setCachedResult: (cacheKey: string, result: string) => setCachedResult(db, cacheKey, result),
    clearCache: () => clearCache(db),

    // Cleanup and maintenance
    deleteLLMCache: () => deleteLLMCache(db),
    cleanupOrphanedContent: () => cleanupOrphanedContent(db),
    vacuumDatabase: () => vacuumDatabase(db),

    // Context
    getContextForFile: (filepath: string) => getContextForFile(db, filepath),
    getContextForPath: (collectionName: string, path: string) => getContextForPath(db, collectionName, path),
    getCollectionByName: (name: string) => getCollectionByName(db, name),
    getCollectionsWithoutContext: () => getCollectionsWithoutContext(db),
    getTopLevelPathsWithoutContext: (collectionName: string) => getTopLevelPathsWithoutContext(db, collectionName),

    // Virtual paths
    parseVirtualPath,
    buildVirtualPath,
    isVirtualPath,
    resolveVirtualPath: (virtualPath: string) => resolveVirtualPath(db, virtualPath),
    toVirtualPath: (absolutePath: string) => toVirtualPath(db, absolutePath),

    // Search
    searchFTS: (query: string, limit?: number, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, excludeCollections?: string[], opts?: { observationsOnly?: boolean }) => searchFTS(db, query, limit, collectionId, collections, dateRange, excludeCollections, opts),
    searchVec: (query: string, model: string, limit?: number, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, deadline?: MonoDeadline) => searchVec(db, query, model, limit, collectionId, collections, dateRange, deadline),
    searchVecWithFaults: (query: string, model: string, limit?: number, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, deadline?: MonoDeadline) => searchVecWithFaults(db, query, model, limit, collectionId, collections, dateRange, deadline),
    searchVecDetailed: (query: string, model: string, limit?: number, opts?: VecSearchDetailedOpts) => searchVecDetailed(db, query, model, limit, opts),
    searchVecDetailedLegs: (legs: VecLeg[], model: string) => searchVecDetailedLegs(db, legs, model),

    // Query expansion & reranking
    expandQuery: (query: string, opts?: { intent?: string; deadline?: MonoDeadline }) => expandQuery(query, db, opts),
    rerank: (query: string, documents: { file: string; text: string }[], model?: string, intent?: string, options?: RerankProbeOptions) => rerank(query, documents, model, db, intent, options),

    // Document retrieval
    findDocument: (filename: string, options?: { includeBody?: boolean }) => findDocument(db, filename, options),
    getDocumentBody: (doc: DocumentResult | { filepath: string }, fromLine?: number, maxLines?: number) => getDocumentBody(db, doc, fromLine, maxLines),
    findDocuments: (pattern: string, options?: { includeBody?: boolean; maxBytes?: number }) => findDocuments(db, pattern, options),

    // Fuzzy matching and docid lookup
    findSimilarFiles: (query: string, maxDistance?: number, limit?: number) => findSimilarFiles(db, query, maxDistance, limit),
    matchFilesByGlob: (pattern: string) => matchFilesByGlob(db, pattern),
    findDocumentByDocid: (docid: string) => findDocumentByDocid(db, docid),

    // Document indexing operations
    insertContent: (hash: string, content: string, createdAt: string) => insertContent(db, hash, content, createdAt),
    insertDocument: (collectionName: string, path: string, title: string, hash: string, createdAt: string, modifiedAt: string, origin?: DocumentOrigin) => insertDocument(db, collectionName, path, title, hash, createdAt, modifiedAt, origin),
    findActiveDocument: (collectionName: string, path: string) => findActiveDocument(db, collectionName, path),
    findAnyDocument: (collectionName: string, path: string) => findAnyDocument(db, collectionName, path),
    reactivateDocument: (documentId: number, title: string, hash: string, modifiedAt: string) => reactivateDocument(db, documentId, title, hash, modifiedAt),
    updateDocumentTitle: (documentId: number, title: string, modifiedAt: string) => updateDocumentTitle(db, documentId, title, modifiedAt),
    updateDocument: (documentId: number, title: string, hash: string, modifiedAt: string) => updateDocument(db, documentId, title, hash, modifiedAt),
    deactivateDocument: (collectionName: string, path: string, reason: DeactivationReason) => deactivateDocument(db, collectionName, path, reason),
    getActiveDocumentPaths: (collectionName: string) => getActiveDocumentPaths(db, collectionName),
    getReconcilableDocumentPaths: (collectionName: string) => getReconcilableDocumentPaths(db, collectionName),

    // Vector/embedding operations
    getHashesForEmbedding: () => getHashesForEmbedding(db),
    getHashesNeedingFragments: () => getHashesNeedingFragments(db),
    clearAllEmbeddings: (leaseGuard?: LeaseGuard) => clearAllEmbeddings(db, leaseGuard),
    getVectorConsistency: () => getVectorConsistency(db),
    insertEmbedding: (hash: string, seq: number, pos: number, embedding: Float32Array, model: string, embeddedAt: string, fragmentType?: string, fragmentLabel?: string, canonicalId?: string, leaseGuard?: LeaseGuard, embedInputFp?: string) => insertEmbedding(db, hash, seq, pos, embedding, model, embeddedAt, fragmentType, fragmentLabel, canonicalId, leaseGuard, embedInputFp),
    cleanStaleEmbeddings: (leaseGuard?: LeaseGuard) => cleanStaleEmbeddings(db, leaseGuard),
    saveCanaryBaseline: (profileKey: string, probes: { probeId: string; embedding: Float32Array }[], pairMargins: Record<string, number>, leaseGuard?: LeaseGuard) => {
      const marginsJson = JSON.stringify(pairMargins);
      const now = isoNow();
      db.transaction(() => {
        assertLeaseHeld(db, leaseGuard);
        // v0.43.7 (BACKLOG 82.2) backstop, BEFORE the DELETE: a refused save leaves the previous baseline as it was.
        // (`JSON.stringify` stores a NaN margin as `null`, which the reader refuses.)
        for (const p of probes) assertStorableTyped(p.embedding, { context: `canary probe ${p.probeId}` });
        for (const [name, value] of Object.entries(pairMargins)) {
          if (typeof value !== "number" || !Number.isFinite(value)) {
            throw new VecPoisonError("non-finite", "endpoint", { context: `canary margin ${name}` });
          }
        }
        db.prepare(`DELETE FROM embed_canary WHERE profile_key = ?`).run(profileKey);
        const ins = db.prepare(`INSERT INTO embed_canary (probe_id, profile_key, embedding, pair_margins, embedded_at) VALUES (?, ?, ?, ?, ?)`);
        for (const p of probes) {
          ins.run(p.probeId, profileKey, new Uint8Array(p.embedding.buffer.slice(p.embedding.byteOffset, p.embedding.byteOffset + p.embedding.byteLength)), marginsJson, now);
        }
      }).immediate();
    },
    getCanaryBaseline: (profileKey: string) => {
      const rows = db.prepare(`SELECT probe_id, embedding, pair_margins, embedded_at FROM embed_canary WHERE profile_key = ?`).all(profileKey) as { probe_id: string; embedding: Uint8Array; pair_margins: string; embedded_at: string }[];
      if (rows.length === 0) return null;
      const probes = new Map<string, Float32Array>();
      // v0.43.7 (BACKLOG 82.2): a stored baseline is read strictly — a probe that is not a usable vector, or a
      // margin that is not a finite number, is refused (source "stored"), never compared against.
      for (const r of rows) {
        probes.set(r.probe_id, storedVector(r.embedding, undefined, { context: `canary baseline probe ${r.probe_id}` }));
      }
      let pairMargins: Record<string, number> = {};
      try { pairMargins = JSON.parse(rows[0]!.pair_margins); } catch { /* malformed → empty */ }
      if (!pairMargins || typeof pairMargins !== "object" || Array.isArray(pairMargins)) pairMargins = {};
      for (const [name, value] of Object.entries(pairMargins)) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new VecPoisonError("non-finite", "stored", { context: `canary baseline margin ${name}` });
        }
      }
      return { probes, pairMargins, embeddedAt: rows[0]!.embedded_at };
    },
    // Lease-fenced (T9-M4): a holder reclaimed during an async end probe must not set or
    // clear taint written by its successor — ownership check and mutation share one txn.
    setVaultFlag: (flag: string, value: string, leaseGuard?: LeaseGuard) => {
      db.transaction(() => {
        assertLeaseHeld(db, leaseGuard);
        db.prepare(`INSERT OR REPLACE INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)`).run(flag, value, isoNow());
      }).immediate();
    },
    getVaultFlag: (flag: string) => {
      const row = db.prepare(`SELECT value FROM vault_flags WHERE flag = ?`).get(flag) as { value: string } | undefined;
      return row?.value ?? null;
    },
    clearVaultFlag: (flag: string, leaseGuard?: LeaseGuard) => {
      db.transaction(() => {
        assertLeaseHeld(db, leaseGuard);
        db.prepare(`DELETE FROM vault_flags WHERE flag = ?`).run(flag);
      }).immediate();
    },

    // SAME: Observation metadata
    updateObservationFields: (docPath: string, collectionName: string, fields) => updateObservationFieldsFn(db, docPath, collectionName, fields),

    // SAME: Session tracking
    insertSession: (sessionId: string, startedAt: string, machine?: string) => insertSessionFn(db, sessionId, startedAt, machine),
    updateSession: (sessionId: string, updates) => updateSessionFn(db, sessionId, updates),
    getSession: (sessionId: string) => getSessionFn(db, sessionId),
    getRecentSessions: (limit: number) => getRecentSessionsFn(db, limit),

    // SAME: Context usage tracking
    insertUsage: (usage: UsageRecord) => insertUsageFn(db, usage) as number,
    updateUsageInjection: (id: number, injectedPaths: string[], estimatedTokens: number, expect: { sessionId: string; turnIndex: number }) => updateUsageInjectionFn(db, id, injectedPaths, estimatedTokens, expect),
    getUsageForSession: (sessionId: string) => getUsageForSessionFn(db, sessionId),
    markUsageReferenced: (id: number) => markUsageReferencedFn(db, id),

    // SAME: Document metadata operations
    updateDocumentMeta: (docId: number, meta) => updateDocumentMetaFn(db, docId, meta),
    incrementAccessCount: (paths: string[]) => incrementAccessCountFn(db, paths),
    getDocumentsByType: (contentType: string, limit?: number, opts?: { orderBy?: "operational" | "effective" }) => getDocumentsByTypeFn(db, contentType, limit, opts),
    getStaleDocuments: (beforeDate: string) => getStaleDocumentsFn(db, beforeDate),
    pinDocument: (collection: string, path: string, pinned: boolean) => pinDocumentFn(db, collection, path, pinned),
    snoozeDocument: (collection: string, path: string, until: string | null) => snoozeDocumentFn(db, collection, path, until),

    // Embed state tracking — lease-fenced (VSEARCH-TRUST-HARDENING (f).5): the ownership
    // check and the state write share one transaction, so a reclaimed old holder cannot
    // overwrite a successor's document state after its last fragment.
    markEmbedStart: (hash: string, leaseGuard?: LeaseGuard) => {
      // Increment embed_attempts exactly ONCE per attempt, at the start, and set
      // 'pending' so a crash mid-document leaves the doc retryable (and selected by
      // getHashesNeedingFragments). The completion setters below are state-only — no
      // further increment — so a start + a failure for the same attempt cannot
      // double-count the retry budget.
      let charged: number[] = [];
      db.transaction(() => {
        assertLeaseHeld(db, leaseGuard);
        charged = (db.prepare(`UPDATE documents SET embed_state = 'pending', embed_error = NULL, embed_attempts = COALESCE(embed_attempts, 0) + 1 WHERE hash = ? AND active = 1 RETURNING id`).all(hash) as { id: number }[]).map(r => r.id);
      }).immediate();
      return charged;
    },
    refundEmbedAttempt: (hash: string, chargedIds: number[], error: string, leaseGuard?: LeaseGuard) => {
      let refunded = 0;
      db.transaction(() => {
        assertLeaseHeld(db, leaseGuard);
        // RETURNING, not `changes`: the documents triggers add their own row changes to that count.
        const stmt = db.prepare(`UPDATE documents SET embed_attempts = MAX(COALESCE(embed_attempts, 0) - 1, 0), embed_error = ? WHERE id = ? AND hash = ? AND active = 1 AND embed_state = 'pending' RETURNING id`);
        for (const id of chargedIds) refunded += stmt.all(error, id, hash).length;
      }).immediate();
      return refunded;
    },
    markEmbedSynced: (hash: string, leaseGuard?: LeaseGuard) => {
      // Success resets the retry budget: embed_attempts counts CONSECUTIVE failures
      // of the current content, so a successful (re-)embed must clear it — otherwise
      // a doc re-embedded many times (repeated content edits) accumulates attempts
      // and is wrongly excluded by the worklist's `embed_attempts < 3` guard.
      db.transaction(() => {
        assertLeaseHeld(db, leaseGuard);
        db.prepare(`UPDATE documents SET embed_state = 'synced', embed_attempts = 0, embed_error = NULL WHERE hash = ? AND active = 1`).run(hash);
      }).immediate();
    },
    markEmbedFailed: (hash: string, error: string, leaseGuard?: LeaseGuard) => {
      db.transaction(() => {
        assertLeaseHeld(db, leaseGuard);
        db.prepare(`UPDATE documents SET embed_state = 'failed', embed_error = ? WHERE hash = ? AND active = 1`).run(error, hash);
      }).immediate();
    },
    getEmbedStats: () => {
      const stats = db.prepare(`
        SELECT
          SUM(CASE WHEN embed_state = 'pending' OR embed_state IS NULL THEN 1 ELSE 0 END) as pending,
          SUM(CASE WHEN embed_state = 'synced' THEN 1 ELSE 0 END) as synced,
          SUM(CASE WHEN embed_state = 'failed' THEN 1 ELSE 0 END) as failed
        FROM documents WHERE active = 1
      `).get() as { pending: number; synced: number; failed: number };
      return { pending: stats.pending || 0, synced: stats.synced || 0, failed: stats.failed || 0 };
    },

    // Beads integration
    syncBeadsIssues: (projectDir: string) => syncBeadsIssues(db, projectDir),
    detectBeadsProject,

    // MAGMA graph building
    buildTemporalBackbone: () => buildTemporalBackbone(db),
    countActiveRelations: (relationType: string) => countActiveRelations(db, relationType),
    buildSemanticGraph: (threshold?: number) => buildSemanticGraph(db, threshold),
    buildSemanticGraphDetailed: (threshold?: number) => buildSemanticGraphDetailed(db, threshold),

    // A-MEM: Self-Evolving Memory
    constructMemoryNote: (llm: LlamaCpp, docId: number) => constructMemoryNote({ db, dbPath: resolvedPath } as Store, llm, docId),
    storeMemoryNote: (docId: number, note: any) => storeMemoryNote({ db, dbPath: resolvedPath } as Store, docId, note),
    generateMemoryLinks: (llm: LlamaCpp, docId: number, kNeighbors?: number) => generateMemoryLinks({ db, dbPath: resolvedPath } as Store, llm, docId, kNeighbors),
    evolveMemories: (llm: LlamaCpp, memoryId: number, triggeredBy: number) => evolveMemories({ db, dbPath: resolvedPath } as Store, llm, memoryId, triggeredBy),
    postIndexEnrich: (llm: LlamaCpp, docId: number, isNew: boolean) => postIndexEnrich({ db, dbPath: resolvedPath } as Store, llm, docId, isNew),
    findCausalLinks: (docId: number, direction?: 'causes' | 'caused_by' | 'both', maxDepth?: number) => findCausalLinks(db, docId, direction, maxDepth),
    getEvolutionTimeline: (docId: number, limit?: number) => getEvolutionTimeline(db, docId, limit),

    // Entity resolution + co-occurrence
    enrichDocumentEntities: (llm: LLM, docId: number, vault?: string) => enrichDocumentEntities(db, llm, docId, vault),
    searchEntities: (query: string, limit?: number) => searchEntities(db, query, limit),
    getEntityGraphNeighbors: (seedDocIds: number[], limit?: number) => getEntityGraphNeighbors(db, seedDocIds, limit),

    // SPO knowledge graph
    addTriple: (subjectEntityId: string, predicate: string, objectEntityId: string | null, objectLiteral: string | null, options?: { validFrom?: string; validTo?: string; confidence?: number; sourceDocId?: number; sourceFact?: string }) => {
      // 82.3 D7: the predicate, the object literal and the provenance fact are normalised fields — every leading
      // byte-order mark is removed BEFORE the canonical form and the dedup lookup are built (`\s` matches U+FEFF,
      // so an unstripped one would become a leading underscore of the predicate).
      const pred = stripLeadingMarks(predicate).toLowerCase().replace(/\s+/g, "_");
      if (objectLiteral !== null) objectLiteral = stripLeadingMarks(objectLiteral);
      const sourceFact = options?.sourceFact == null ? null : stripLeadingMarks(options.sourceFact);
      const now = isoNow();
      const objClause = objectEntityId
        ? "object_entity_id = ? AND object_literal IS NULL"
        : "object_entity_id IS NULL AND object_literal = ?";
      const objParam = objectEntityId ?? objectLiteral;
      // Evidence rides in the same transaction as the base row — a triple must never exist
      // without a provenance row. An entirely-unattributed sighting still writes its
      // null-normalized row (the unique index collapses repeats to one), so evidenceCount
      // stays honest rather than under-reporting unattributed corroboration as zero.
      const insertEvidence = (tripleId: number) => {
        db.prepare(`
          INSERT OR IGNORE INTO entity_triple_provenance (triple_id, source_doc_id, source_fact, created_at)
          VALUES (?, ?, ?, ?)
        `).run(tripleId, options?.sourceDocId ?? null, sourceFact, now);
      };
      const txn = db.transaction(() => {
        const existing = db.prepare(
          `SELECT id FROM entity_triples WHERE subject_entity_id = ? AND predicate = ? AND ${objClause} AND valid_to IS NULL`
        ).get(subjectEntityId, pred, objParam) as { id: number } | null;
        if (existing) {
          insertEvidence(existing.id);
          return existing.id;
        }

        const result = db.prepare(`
          INSERT INTO entity_triples (subject_entity_id, predicate, object_entity_id, object_literal, valid_from, valid_to, confidence, source_doc_id, source_fact, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          subjectEntityId, pred, objectEntityId, objectLiteral,
          options?.validFrom ?? null, options?.validTo ?? null,
          options?.confidence ?? 1.0, options?.sourceDocId ?? null,
          sourceFact, now
        );
        const tripleId = Number(result.lastInsertRowid);
        insertEvidence(tripleId);
        return tripleId;
      });
      return txn.immediate() as number;
    },

    invalidateTriple: (subjectEntityId: string, predicate: string, objectEntityId: string | null, objectLiteral: string | null, endedDate?: string) => {
      const pred = stripLeadingMarks(predicate).toLowerCase().replace(/\s+/g, "_");   // 82.3 D7: the same key as addTriple
      if (objectLiteral !== null) objectLiteral = stripLeadingMarks(objectLiteral);
      const ended = endedDate || isoNow().slice(0, 10);
      const objClause = objectEntityId
        ? "object_entity_id = ? AND object_literal IS NULL"
        : "object_entity_id IS NULL AND object_literal = ?";
      const objParam = objectEntityId ?? objectLiteral;
      const result = db.prepare(
        `UPDATE entity_triples SET valid_to = ? WHERE subject_entity_id = ? AND predicate = ? AND ${objClause} AND valid_to IS NULL`
      ).run(ended, subjectEntityId, pred, objParam);
      return result.changes;
    },

    queryEntityTriples: (entityId: string, options?: { asOf?: string; direction?: "outgoing" | "incoming" | "both"; includeProvenance?: boolean; provenanceLimit?: number }) => {
      const direction = options?.direction ?? "both";
      const asOf = options?.asOf;
      const results: { id: number; direction: string; subject: string; predicate: string; object: string; validFrom: string | null; validTo: string | null; confidence: number; current: boolean; evidenceCount?: number; sources?: { docId: number | null; collection: string | null; path: string | null; fact: string | null; at: string }[] }[] = [];

      if (direction === "outgoing" || direction === "both") {
        let query = `SELECT t.id, t.predicate, t.object_entity_id, t.object_literal, t.valid_from, t.valid_to, t.confidence,
                      COALESCE(s.name, t.subject_entity_id) as sub_name, COALESCE(o.name, t.object_literal, t.object_entity_id) as obj_name
                     FROM entity_triples t
                     LEFT JOIN entity_nodes s ON t.subject_entity_id = s.entity_id
                     LEFT JOIN entity_nodes o ON t.object_entity_id = o.entity_id
                     WHERE t.subject_entity_id = ?`;
        const params: any[] = [entityId];
        if (asOf) {
          query += " AND (t.valid_from IS NULL OR t.valid_from <= ?) AND (t.valid_to IS NULL OR t.valid_to >= ?)";
          params.push(asOf, asOf);
        }
        for (const row of db.prepare(query).all(...params) as any[]) {
          results.push({ id: row.id, direction: "outgoing", subject: row.sub_name, predicate: row.predicate, object: row.obj_name, validFrom: row.valid_from, validTo: row.valid_to, confidence: row.confidence, current: row.valid_to === null });
        }
      }

      if (direction === "incoming" || direction === "both") {
        let query = `SELECT t.id, t.predicate, t.valid_from, t.valid_to, t.confidence,
                      COALESCE(s.name, t.subject_entity_id) as sub_name, COALESCE(o.name, t.object_literal, t.object_entity_id) as obj_name
                     FROM entity_triples t
                     LEFT JOIN entity_nodes s ON t.subject_entity_id = s.entity_id
                     LEFT JOIN entity_nodes o ON t.object_entity_id = o.entity_id
                     WHERE t.object_entity_id = ?`;
        const params: any[] = [entityId];
        if (asOf) {
          query += " AND (t.valid_from IS NULL OR t.valid_from <= ?) AND (t.valid_to IS NULL OR t.valid_to >= ?)";
          params.push(asOf, asOf);
        }
        for (const row of db.prepare(query).all(...params) as any[]) {
          results.push({ id: row.id, direction: "incoming", subject: row.sub_name, predicate: row.predicate, object: row.obj_name, validFrom: row.valid_from, validTo: row.valid_to, confidence: row.confidence, current: row.valid_to === null });
        }
      }

      // Provenance is OPT-IN: the context-surfacing hook calls this per detected prompt entity
      // and discards evidence fields — the default path must not pay these two queries.
      if (options?.includeProvenance && results.length > 0) {
        const provLimit = Math.max(1, options.provenanceLimit ?? 5);
        const tripleIds = [...new Set(results.map(r => r.id))];
        const ph = tripleIds.map(() => "?").join(",");
        const counts = new Map<number, number>();
        for (const row of db.prepare(
          `SELECT triple_id, COUNT(*) AS n FROM entity_triple_provenance WHERE triple_id IN (${ph}) GROUP BY triple_id`
        ).all(...tripleIds) as { triple_id: number; n: number }[]) {
          counts.set(row.triple_id, row.n);
        }
        const sourcesByTriple = new Map<number, { docId: number | null; collection: string | null; path: string | null; fact: string | null; at: string }[]>();
        for (const row of db.prepare(`
          SELECT triple_id, source_doc_id, source_fact, created_at, collection, path FROM (
            SELECT p.triple_id, p.source_doc_id, p.source_fact, p.created_at,
                   d.collection AS collection, d.path AS path,
                   ROW_NUMBER() OVER (PARTITION BY p.triple_id ORDER BY p.created_at DESC, p.id DESC) AS rn
            FROM entity_triple_provenance p
            LEFT JOIN documents d ON d.id = p.source_doc_id
            WHERE p.triple_id IN (${ph})
          ) WHERE rn <= ? ORDER BY triple_id, rn
        `).all(...tripleIds, provLimit) as { triple_id: number; source_doc_id: number | null; source_fact: string | null; created_at: string; collection: string | null; path: string | null }[]) {
          const list = sourcesByTriple.get(row.triple_id) ?? [];
          list.push({ docId: row.source_doc_id, collection: row.collection, path: row.path, fact: row.source_fact, at: row.created_at });
          sourcesByTriple.set(row.triple_id, list);
        }
        for (const r of results) {
          r.evidenceCount = counts.get(r.id) ?? 0;
          r.sources = sourcesByTriple.get(r.id) ?? [];
        }
      }

      return results;
    },

    getTripleStats: () => {
      const total = (db.prepare("SELECT COUNT(*) as n FROM entity_triples").get() as any).n;
      const current = (db.prepare("SELECT COUNT(*) as n FROM entity_triples WHERE valid_to IS NULL").get() as any).n;
      const predicates = db.prepare("SELECT DISTINCT predicate FROM entity_triples ORDER BY predicate").all().map((r: any) => r.predicate);
      return { totalTriples: total, currentFacts: current, expiredFacts: total - current, predicateTypes: predicates };
    },

    // Co-activation tracking
    // Recall tracking: batch insert surfacing events
    insertRecallEvents: (events: { docId: number; queryHash: string; searchScore: number; sessionId: string; usageId?: number; turnIndex?: number; wasReferenced?: boolean; dedupeKey?: string }[]) => {
      if (events.length === 0) return 0;
      // t61 (codex F60-3): rows carrying a dedupeKey are idempotent — the
      // partial unique index on dedupe_key turns a retried insert into a
      // no-op via OR IGNORE, and the return counts rows ACTUALLY inserted.
      // Keyless rows (every non-drainer caller) keep the plain INSERT.
      const stmt = db.prepare(`
        INSERT OR IGNORE INTO recall_events (doc_id, query_hash, search_score, session_id, usage_id, turn_index, surfaced_at, was_referenced, dedupe_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const now = isoNow();
      let inserted = 0;
      const tx = db.transaction(() => {
        for (const e of events) {
          stmt.run(e.docId, e.queryHash, e.searchScore, e.sessionId, e.usageId ?? null, e.turnIndex ?? 0, now, e.wasReferenced ? 1 : 0, e.dedupeKey ?? null);
          const c = (db.prepare("SELECT changes() AS c").get() as { c: number }).c;
          inserted += c;
        }
      });
      tx();
      return inserted;
    },

    // Recall tracking: recompute derived stats from events
    // Uses SQL GROUP BY for aggregation (O(1) queries), then JS for diversity/spacing formulas
    recomputeRecallStats: () => {
      const aggregated = db.prepare(`
        SELECT
          doc_id,
          COUNT(*) AS recall_count,
          COUNT(DISTINCT query_hash) AS unique_queries,
          COUNT(DISTINCT date(surfaced_at, 'utc')) AS recall_days,
          SUM(search_score) AS total_score,
          MAX(search_score) AS max_score,
          SUM(CASE WHEN was_referenced = 0 THEN 1 ELSE 0 END) AS negative_count,
          MIN(surfaced_at) AS first_recalled_at,
          MAX(surfaced_at) AS last_recalled_at,
          GROUP_CONCAT(DISTINCT date(surfaced_at, 'utc')) AS day_list
        FROM recall_events
        GROUP BY doc_id
      `).all() as {
        doc_id: number; recall_count: number; unique_queries: number; recall_days: number;
        total_score: number; max_score: number; negative_count: number;
        first_recalled_at: string; last_recalled_at: string; day_list: string;
      }[];

      if (aggregated.length === 0) return 0;

      const upsert = db.prepare(`
        INSERT INTO recall_stats (doc_id, recall_count, unique_queries, recall_days, total_score, max_score,
          first_recalled_at, last_recalled_at, diversity_score, spacing_score, negative_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET
          recall_count = excluded.recall_count,
          unique_queries = excluded.unique_queries,
          recall_days = excluded.recall_days,
          total_score = excluded.total_score,
          max_score = excluded.max_score,
          first_recalled_at = excluded.first_recalled_at,
          last_recalled_at = excluded.last_recalled_at,
          diversity_score = excluded.diversity_score,
          spacing_score = excluded.spacing_score,
          negative_count = excluded.negative_count,
          updated_at = excluded.updated_at
      `);

      const now = isoNow();
      const tx = db.transaction(() => {
        for (const row of aggregated) {
          // Diversity: clamped max(uniqueQueries, recallDays) / 5
          const diversityScore = Math.min(1, Math.max(row.unique_queries, row.recall_days) / 5);

          // Spacing: multi-day spread
          let spacingScore = 0;
          if (row.recall_days > 1 && row.day_list) {
            const days = row.day_list.split(",").sort();
            const spacing = Math.min(1, Math.log1p(days.length - 1) / Math.log1p(4));
            const firstDay = new Date(days[0]! + "T00:00:00Z").getTime();
            const lastDay = new Date(days[days.length - 1]! + "T00:00:00Z").getTime();
            const spanDays = Math.max(0, (lastDay - firstDay) / (24 * 60 * 60 * 1000));
            const span = Math.min(1, spanDays / 7);
            spacingScore = Math.min(1, 0.55 * spacing + 0.45 * span);
          } else if (row.recall_days === 1) {
            spacingScore = 0.2;
          }

          upsert.run(
            row.doc_id, row.recall_count, row.unique_queries, row.recall_days,
            row.total_score, row.max_score,
            row.first_recalled_at, row.last_recalled_at,
            diversityScore, spacingScore, row.negative_count, now
          );
        }
      });
      tx();
      return aggregated.length;
    },

    getRecallStats: (docId: number) => {
      const row = db.prepare(`SELECT * FROM recall_stats WHERE doc_id = ?`).get(docId) as any;
      if (!row) return null;
      return {
        docId: row.doc_id,
        recallCount: row.recall_count,
        uniqueQueries: row.unique_queries,
        recallDays: row.recall_days,
        totalScore: row.total_score,
        maxScore: row.max_score,
        firstRecalledAt: row.first_recalled_at,
        lastRecalledAt: row.last_recalled_at,
        diversityScore: row.diversity_score,
        spacingScore: row.spacing_score,
        negativeCount: row.negative_count,
        updatedAt: row.updated_at,
      } as RecallStatsRow;
    },

    getRecallStatsAll: (minRecallCount: number = 1) => {
      return (db.prepare(`
        SELECT rs.*, d.collection, d.path, d.title
        FROM recall_stats rs
        JOIN documents d ON rs.doc_id = d.id
        WHERE rs.recall_count >= ? AND d.active = 1
        ORDER BY rs.recall_count DESC
      `).all(minRecallCount) as any[]).map(row => ({
        docId: row.doc_id,
        recallCount: row.recall_count,
        uniqueQueries: row.unique_queries,
        recallDays: row.recall_days,
        totalScore: row.total_score,
        maxScore: row.max_score,
        firstRecalledAt: row.first_recalled_at,
        lastRecalledAt: row.last_recalled_at,
        diversityScore: row.diversity_score,
        spacingScore: row.spacing_score,
        negativeCount: row.negative_count,
        updatedAt: row.updated_at,
        collection: row.collection,
        path: row.path,
        title: row.title,
      } as RecallStatsRow));
    },

    markRecallEventsReferenced: (sessionId: string, docIds: number[]) => {
      if (docIds.length === 0) return;
      // Mark only the LATEST event per doc in this session, not all events.
      // This preserves negative signals: if a doc was surfaced across 5 prompts
      // but only cited once, 4 events stay was_referenced=0 (genuine negatives).
      const stmt = db.prepare(`
        UPDATE recall_events SET was_referenced = 1
        WHERE id = (
          SELECT id FROM recall_events
          WHERE session_id = ? AND doc_id = ?
          ORDER BY surfaced_at DESC
          LIMIT 1
        )
      `);
      const tx = db.transaction(() => {
        for (const docId of docIds) {
          stmt.run(sessionId, docId);
        }
      });
      tx();
    },

    recordCoActivation: (paths: string[]) => {
      if (paths.length < 2) return;
      const now = isoNow();
      // 62.1 D9: a fenced write — the stamp tells this version's rows from an older ClawMem's.
      const st = stampInsert(db, "stamp");
      const stmt = db.prepare(`
        INSERT INTO co_activations (doc_a, doc_b, count, last_seen${st.cols})
        VALUES (?, ?, 1, ?${st.vals})
        ON CONFLICT(doc_a, doc_b) DO UPDATE SET
          count = count + 1,
          last_seen = excluded.last_seen${st.cols ? ", stamp = excluded.stamp" : ""}
      `);
      // Record all pairs (order-independent: always store sorted).
      // ONE transaction, not N*(N-1)/2 autocommit upserts: the per-pair
      // autocommit fsync (~45 pairs for a 10-doc injection) dominated the
      // post-output injection tail at ~3s under host I/O load, blowing both
      // the finalization reserve and the internal hook budget (BUILD-3d.4,
      // codex turn-47 finding 2). Collapsing to a single commit is one fsync.
      const tx = db.transaction(() => {
        for (let i = 0; i < paths.length; i++) {
          for (let j = i + 1; j < paths.length; j++) {
            const sorted = [paths[i]!, paths[j]!].sort();
            stmt.run(sorted[0]!, sorted[1]!, now, ...st.args);
          }
        }
      });
      tx();
    },
    getCoActivated: (path: string, limit: number = 5) => {
      return db.prepare(`
        SELECT
          CASE WHEN doc_a = ? THEN doc_b ELSE doc_a END as path,
          count
        FROM co_activations
        WHERE doc_a = ? OR doc_b = ?
        ORDER BY count DESC
        LIMIT ?
      `).all(path, path, path, limit) as { path: string; count: number }[];
    },

    // Usage relation tracking — records relations between documents
    insertRelation: (fromDoc: number, toDoc: number, relType: string, weight: number = 1.0) => {
      // v0.8.3 (§1.3): reject self-loops at the API boundary. A document
      // relating to itself has no informational value for graph traversal
      // and would pollute intent_search/find_similar neighborhoods.
      if (fromDoc === toDoc) return;
      // 62.1 D7 (CM-19): the weight is bounded to [0, 1] — the input is clamped and an upsert keeps the larger of
      // the stored and the new weight. It used to add them, so a pair re-recorded on every Stop grew without bound.
      // 62.1 D9: stamped, so a `usage` relation passes the fence (every type carries it; only `usage` is fenced).
      const st = stampInsert(db, "stamp");
      db.prepare(`
        INSERT INTO memory_relations (source_id, target_id, relation_type, weight, created_at${st.cols})
        VALUES (?, ?, ?, ?, ?${st.vals})
        ON CONFLICT(source_id, target_id, relation_type) DO UPDATE SET
          weight = MIN(1.0, MAX(COALESCE(weight, 0.0), excluded.weight)),
          created_at = excluded.created_at${st.cols ? ", stamp = excluded.stamp" : ""}
      `).run(fromDoc, toDoc, relType, clampRelationWeight(weight), isoNow(), ...st.args);
    },

    // Engram integration: unified save API for hook-generated memories
    saveMemory: (params: SaveMemoryParams) => saveMemory(db, params),
    hashNormalized,

    // Engram integration: temporal timeline
    timeline: (docId: number, options?) => timeline(db, docId, options),

    // Document archival — deactivates documents by ID
    archiveDocuments: (ids: number[]) => {
      if (ids.length === 0) return 0;
      const now = isoNow();
      const placeholders = ids.map(() => "?").join(",");
      // `result.changes` is NOT the number of documents archived: the `documents_fts`
      // triggers fire on this UPDATE and their shadow-table writes inflate the count
      // (3 documents reported as 16). Count the matching rows explicitly, in the same
      // transaction, so the number returned is the outcome rather than a side-effect total.
      return db.transaction(() => {
        const row = db.prepare(`
          SELECT COUNT(*) AS n FROM documents WHERE id IN (${placeholders}) AND active = 1
        `).get(...ids) as { n: number } | undefined;
        db.prepare(`
          UPDATE documents SET active = 0, archived_at = ?, deactivated_reason = 'archive'
          WHERE id IN (${placeholders}) AND active = 1
        `).run(now, ...ids);
        return row?.n ?? 0;
      })();
    },

    // Lifecycle management
    getArchiveCandidates: (policy) => getArchiveCandidatesFn(db, policy),
    restoreArchivedDocuments: (filter) => restoreArchivedDocumentsFn(db, filter),
    getLifecycleStats: () => getLifecycleStatsFn(db),
    searchArchived: (query, limit?) => searchArchivedFn(db, query, limit),
  };
}

// =============================================================================
// Core Document Type
// =============================================================================

/**
 * Unified document result type with all metadata.
 * Body is optional - use getDocumentBody() to load it separately if needed.
 */
export type DocumentResult = {
  filepath: string;           // Full filesystem path
  displayPath: string;        // Short display path (e.g., "docs/readme.md")
  title: string;              // Document title (from first heading or filename)
  context: string | null;     // Folder context description if configured
  hash: string;               // Content hash for caching/change detection
  docid: string;              // Short docid (first 6 chars of hash) for quick reference
  collectionName: string;     // Parent collection name
  modifiedAt: string;         // Last modification timestamp
  bodyLength: number;         // Body length in bytes (useful before loading)
  body?: string;              // Document body (optional, load with getDocumentBody)
};

/**
 * Extract short docid from a full hash (first 6 characters).
 */
export function getDocid(hash: string): string {
  return hash.slice(0, 6);
}

/**
 * Handelize a filename to be more token-friendly.
 * - Convert triple underscore `___` to `/` (folder separator)
 * - Convert to lowercase
 * - Replace sequences of non-word chars (except /) with single dash
 * - Remove leading/trailing dashes from path segments
 * - Preserve folder structure (a/b/c/d.md stays structured)
 * - Preserve file extension
 */
export function handelize(path: string): string {
  if (!path || path.trim() === '') {
    throw new Error('handelize: path cannot be empty');
  }

  // Check for paths that are just extensions or only dots/special chars
  // A valid path must have at least one letter or digit (including Unicode)
  const segments = path.split('/').filter(Boolean);
  const lastSegment = segments[segments.length - 1] || '';
  const filenameWithoutExt = lastSegment.replace(/\.[^.]+$/, '');
  const hasValidContent = /[\p{L}\p{N}]/u.test(filenameWithoutExt);
  if (!hasValidContent) {
    throw new Error(`handelize: path "${path}" has no valid filename content`);
  }

  const result = path
    .replace(/___/g, '/')       // Triple underscore becomes folder separator
    .toLowerCase()
    .split('/')
    .map((segment, idx, arr) => {
      const isLastSegment = idx === arr.length - 1;

      if (isLastSegment) {
        // For the filename (last segment), preserve the extension
        const extMatch = segment.match(/(\.[a-z0-9]+)$/i);
        const ext = extMatch ? extMatch[1] : '';
        const nameWithoutExt = ext ? segment.slice(0, -ext.length) : segment;

        const cleanedName = nameWithoutExt
          .replace(/[^\p{L}\p{N}]+/gu, '-')  // Replace non-letter/digit chars with dash
          .replace(/^-+|-+$/g, ''); // Remove leading/trailing dashes

        return cleanedName + ext;
      } else {
        // For directories, just clean normally
        return segment
          .replace(/[^\p{L}\p{N}]+/gu, '-')
          .replace(/^-+|-+$/g, '');
      }
    })
    .filter(Boolean)
    .join('/');

  if (!result) {
    throw new Error(`handelize: path "${path}" resulted in empty string after processing`);
  }

  return result;
}

/**
 * Search result extends DocumentResult with score and source info
 */
export type SearchResult = DocumentResult & {
  score: number;              // Relevance score (0-1)
  source: "fts" | "vec";      // Search source (full-text or vector)
  chunkPos?: number;          // Character position of matching chunk (for vector search)
  fragmentType?: string;      // Fragment type (section, list, code, frontmatter, fact, narrative)
  fragmentLabel?: string;     // Fragment label (heading text, fm key, etc.)
};

/**
 * Ranked result for RRF fusion (simplified, used internally)
 */
export type RankedResult = {
  file: string;
  displayPath: string;
  title: string;
  body: string;
  score: number;
};

/**
 * Error result when document is not found
 */
export type DocumentNotFound = {
  error: "not_found";
  query: string;
  similarFiles: string[];
};

/**
 * Result from multi-get operations
 */
export type MultiGetResult = {
  doc: DocumentResult;
  skipped: false;
} | {
  doc: Pick<DocumentResult, "filepath" | "displayPath">;
  skipped: true;
  skipReason: string;
};

export type CollectionInfo = {
  name: string;
  path: string;
  pattern: string;
  documents: number;
  lastUpdated: string;
};

export type IndexStatus = {
  totalDocuments: number;
  needsEmbedding: number;
  hasVectorIndex: boolean;
  collections: CollectionInfo[];
};

// =============================================================================
// SAME: Agent Memory Types
// =============================================================================

export type SessionRecord = {
  sessionId: string;
  startedAt: string;
  endedAt: string | null;
  handoffPath: string | null;
  machine: string | null;
  filesChanged: string[];
  summary: string | null;
};

export type UsageRecord = {
  /** t62 (codex F61-4): idempotency key for drainer-written vault MIRROR rows. When present AND the dedupe_key column exists, the insert is OR IGNORE and a conflict returns the EXISTING row's id — retry-idempotent. Ad-hoc DBs without the column silently drop it (pre-t62 shape). */
  dedupeKey?: string;
  sessionId: string;
  timestamp: string;
  hookName: string;
  injectedPaths: string[];
  estimatedTokens: number;
  wasReferenced: number;
  turnIndex?: number;
  /**
   * v0.8.1 Ext 6b: raw user prompt for this turn. Written when the caller
   * wants the row to be usable for multi-turn lookback retrieval. Persisted
   * via `insertUsageFn` only when the `query_text` column is present on
   * `context_usage` (pre-migration stores degrade to "no prior query").
   */
  queryText?: string;
  /** 62.1 D1: the turn's identity (context-surfacing rows and their mirrors). Written only where the columns exist. */
  promptSha?: string | null;
  transcriptKey?: string | null;
  host?: string | null;
  sessionKey?: string | null;
  /** 62.1 D6 (rev 15): a named-vault mirror's general-vault alignment row. */
  sourceUsageId?: number | null;
};

export type UsageRow = {
  id: number;
  sessionId: string;
  timestamp: string;
  hookName: string;
  injectedPaths: string;
  estimatedTokens: number;
  wasReferenced: number;
  turnIndex: number;
};

export type RecallStatsRow = {
  docId: number;
  recallCount: number;
  uniqueQueries: number;
  recallDays: number;
  totalScore: number;
  maxScore: number;
  firstRecalledAt: string | null;
  lastRecalledAt: string | null;
  diversityScore: number;
  spacingScore: number;
  negativeCount: number;
  updatedAt: string;
  // Joined from documents (only populated by getRecallStatsAll)
  collection?: string;
  path?: string;
  title?: string;
};

export type DocumentRow = {
  id: number;
  collection: string;
  path: string;
  title: string;
  hash: string;
  modifiedAt: string;
  authoredAt: string | null;  // §51.1: authorship time; null = unknown
  effectiveAt: string;        // §51.1: COALESCE(authored_at, modified_at) — content time
  domain: string | null;
  workstream: string | null;
  tags: string | null;
  contentType: string;
  reviewBy: string | null;
  confidence: number;
  accessCount: number;
  bodyLength: number;
  pinned: number;
};

// =============================================================================
// Index health
// =============================================================================

export function getHashesNeedingEmbedding(db: Database): number {
  // Mirrors the embedding worklists: the legacy pre-compaction snapshot is never embedded (62.2).
  const result = db.prepare(`
    SELECT COUNT(DISTINCT d.hash) as count
    FROM documents d
    LEFT JOIN content_vectors v ON d.hash = v.hash AND v.seq = 0
    WHERE d.active = 1 AND v.hash IS NULL AND ${notLegacyArtifactSql("d")}
  `).get() as { count: number };
  return result.count;
}

export type IndexHealthInfo = {
  needsEmbedding: number;
  totalDocs: number;
  daysStale: number | null;
};

export function getIndexHealth(db: Database): IndexHealthInfo {
  const needsEmbedding = getHashesNeedingEmbedding(db);
  const totalDocs = (db.prepare(`SELECT COUNT(*) as count FROM documents WHERE active = 1`).get() as { count: number }).count;

  const mostRecent = db.prepare(`SELECT MAX(modified_at) as latest FROM documents WHERE active = 1`).get() as { latest: string | null };
  let daysStale: number | null = null;
  if (mostRecent?.latest) {
    const lastUpdate = new Date(mostRecent.latest);
    daysStale = Math.floor((epochMs(epochNow()) - lastUpdate.getTime()) / (24 * 60 * 60 * 1000));
  }

  return { needsEmbedding, totalDocs, daysStale };
}

// =============================================================================
// Caching
// =============================================================================

export function getCacheKey(url: string, body: object): string {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(url);
  hash.update(JSON.stringify(body));
  return hash.digest("hex");
}

export function getCachedResult(db: Database, cacheKey: string): string | null {
  const row = db.prepare(`SELECT result FROM llm_cache WHERE hash = ?`).get(cacheKey) as { result: string } | null;
  return row?.result || null;
}

export function setCachedResult(db: Database, cacheKey: string, result: string): void {
  const now = isoNow();
  db.prepare(`INSERT OR REPLACE INTO llm_cache (hash, result, created_at) VALUES (?, ?, ?)`).run(cacheKey, result, now);
  if (Math.random() < 0.01) {
    db.exec(`DELETE FROM llm_cache WHERE hash NOT IN (SELECT hash FROM llm_cache ORDER BY created_at DESC LIMIT 1000)`);
  }
}

export function clearCache(db: Database): void {
  db.exec(`DELETE FROM llm_cache`);
}

// =============================================================================
// Cleanup and maintenance operations
// =============================================================================

/**
 * Delete cached LLM API responses.
 * Returns the number of cached responses deleted.
 */
export function deleteLLMCache(db: Database): number {
  const result = db.prepare(`DELETE FROM llm_cache`).run();
  return result.changes;
}

// NOTE: `deleteInactiveDocuments` was removed in v0.30.0. It ran
// `DELETE FROM documents WHERE active = 0` — strictly broader than the retention purge,
// since it destroyed every inactive row (archived AND forgotten) with no age restriction
// and no authorization. It had no callers, but sat on the public `Store` interface, so any
// holder of a store could invoke it. Deactivation must stay reversible; see the retention
// note on the removed purge helper below.

/**
 * Remove content rows that no document references at all.
 *
 * The predicate must consider EVERY document, not just active ones. `documents.hash` is
 * `ON DELETE CASCADE` on `content(hash)`, so deleting content still referenced by an
 * archived or forgotten document destroys that document row too — a hard delete reached
 * indirectly, which is exactly what the retention rule forbids. Scoping to `active = 1`
 * did that: one archived document plus a cleanup call left zero documents.
 *
 * With the predicate below no cascade is possible, because nothing references the rows it
 * removes. Returns the number of orphaned content rows deleted.
 */
export function cleanupOrphanedContent(db: Database): number {
  const result = db.prepare(`
    DELETE FROM content
    WHERE hash NOT IN (SELECT DISTINCT hash FROM documents)
  `).run();
  return result.changes;
}

// (Removed cleanupOrphanedVectors — an exposed, unfenced, non-transactional vector
// mutation with no production caller. Use cleanStaleEmbeddings, which is lease-fenced
// and atomic. See INCIDENT-2026-06-22 / codex review.)

/**
 * Run VACUUM to reclaim unused space in the database.
 * This operation rebuilds the database file to eliminate fragmentation.
 */
export function vacuumDatabase(db: Database): void {
  db.exec(`VACUUM`);
}

// =============================================================================
// Canonical Document Identity
// =============================================================================

/**
 * Deterministic document identity hash: hash(collection + "/" + path).
 * Stable across content changes — tracks document identity, not content.
 */
export function canonicalDocId(collection: string, path: string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(collection + "/" + path);
  return h.digest("hex").slice(0, 16);
}

/**
 * Remove stale embeddings: content_vectors rows whose hash no longer belongs
 * to any active document. Also cleans the corresponding vectors_vec rows.
 * Returns the number of stale embeddings removed.
 */
export function cleanStaleEmbeddings(db: Database, leaseGuard?: LeaseGuard): number {
  // Atomic + lease-fenced: the ownership check and the deletes share one transaction
  // so a process that lost its lease cannot delete vectors out from under the new holder.
  return db.transaction(() => {
    assertLeaseHeld(db, leaseGuard);
    // Find orphaned hashes in content_vectors that have no active document
    const staleRows = db.prepare(`
      SELECT DISTINCT cv.hash
      FROM content_vectors cv
      LEFT JOIN documents d ON d.hash = cv.hash AND d.active = 1
      WHERE d.id IS NULL
    `).all() as { hash: string }[];

    if (staleRows.length === 0) return 0;

    const staleHashes = staleRows.map(r => r.hash);

    // Get all hash_seq keys for stale rows to clean vectors_vec
    const placeholders = staleHashes.map(() => '?').join(',');
    const staleVecKeys = db.prepare(`
      SELECT hash || '_' || seq as hash_seq FROM content_vectors WHERE hash IN (${placeholders})
    `).all(...staleHashes) as { hash_seq: string }[];

    // Delete from vectors_vec
    if (staleVecKeys.length > 0) {
      const vecPlaceholders = staleVecKeys.map(() => '?').join(',');
      db.prepare(`DELETE FROM vectors_vec WHERE hash_seq IN (${vecPlaceholders})`).run(...staleVecKeys.map(r => r.hash_seq));
    }

    // Delete from content_vectors
    db.prepare(`DELETE FROM content_vectors WHERE hash IN (${placeholders})`).run(...staleHashes);

    return staleVecKeys.length;
  }).immediate(); // immediate write lock: assert ownership under the lock before the deletes
}

// =============================================================================
// Document helpers
// =============================================================================

export async function hashContent(content: string): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(content);
  return hash.digest("hex");
}

export function extractTitle(content: string, filename: string): string {
  const match = content.match(/^##?\s+(.+)$/m);
  if (match) {
    const title = (match[1] ?? "").trim();
    if (title === "📝 Notes" || title === "Notes") {
      const nextMatch = content.match(/^##\s+(.+)$/m);
      if (nextMatch?.[1]) return nextMatch[1].trim();
    }
    return title;
  }
  return filename.replace(/\.md$/, "").split("/").pop() || filename;
}

// =============================================================================
// Document indexing operations
// =============================================================================

/**
 * Insert a new document into the documents table.
 */
/**
 * Who owns a document row's lifecycle (origin-aware reconciliation).
 * 'fs'  — created/maintained by the filesystem indexer; reconciled against disk.
 * 'api' — DB-born (hooks, saveMemory, beads sync, REST); no backing file BY DESIGN, so
 *         filesystem absence means nothing and the reconciler must never deactivate it.
 * NULL  — ambiguous legacy row (pre-migration); exempt from reconciliation, adopted by the
 *         next writer to touch it (indexer → 'fs', saveMemory → 'api'). Never inferred.
 */
export type DocumentOrigin = "fs" | "api";

export function insertDocument(
  db: Database,
  collectionName: string,
  path: string,
  title: string,
  hash: string,
  createdAt: string,
  modifiedAt: string,
  origin: DocumentOrigin = "api"
): void {
  // Guard: gray-matter can coerce YAML values to Date/boolean/null — SQLite rejects these
  const safeTitle = stripLeadingMarks((typeof title === "string") ? title : String(title ?? "Untitled"));   // 82.3 D7: normalised
  // origin defaults to 'api': a caller this parameter has not reached yet becomes exempt
  // from filesystem reconciliation — stale-active at worst, never a destroyed DB-born row.
  // 62.1 D9: every document this version writes carries a doc stamp (the fence checks it on the Stop hooks' paths).
  const st = stampInsert(db, "doc_stamp");
  db.prepare(`
    INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active, origin${st.cols})
    VALUES (?, ?, ?, ?, ?, ?, 1, ?${st.vals})
  `).run(collectionName, path, safeTitle, hash, createdAt, modifiedAt, origin, ...st.args);
}

// =============================================================================
// Engram Integration: Dedup Hash & Unified Save API
// =============================================================================

/**
 * Compute a normalized hash for dedup comparison.
 * Lowercases, collapses whitespace, trims — so cosmetic formatting changes
 * don't create false negatives.
 */
export function hashNormalized(content: string): string {
  const normalized = content.toLowerCase().replace(/\s+/g, " ").trim();
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(normalized);
  return hasher.digest("hex");
}

/**
 * Parameters for the unified saveMemory API.
 * Used by hooks (decision-extractor, handoff-generator) to write
 * agent-generated observations with dedup protection.
 */
export type SaveMemoryParams = {
  collection: string;
  path: string;
  title: string;
  body: string;
  contentType: string;
  confidence?: number;
  qualityScore?: number;
  /** Stable semantic payload for dedup hashing. If omitted, uses body. */
  semanticPayload?: string;
  /** Topic key for future upsert support (Phase 2). */
  topicKey?: string;
  /**
   * §51.1: when the content was originally written (UTC ISO), as opposed to
   * created_at/modified_at which stay filing/update time. Validated strictly;
   * invalid values are treated as absent. Advances monotonically on dedup and
   * path-conflict updates (a newer repeated assertion moves it forward;
   * reprocessing older evidence never regresses it).
   */
  authoredAt?: string;
};

export type SaveMemoryResult = {
  action: 'inserted' | 'deduplicated' | 'updated';
  docId: number;
  duplicateCount?: number;
  revisionCount?: number;
};

/**
 * Unified save API for agent-generated memories (hook output).
 *
 * Dedup logic (from Engram's AddObservation pattern):
 * 1. Compute normalized_hash from semanticPayload (or body)
 * 2. Check dedup window: same normalized_hash + collection + content_type
 *    within DEDUP_WINDOW_MINUTES → increment duplicate_count, skip insert
 * 3. Otherwise insert new document with metadata
 *
 * This function does NOT apply to file-backed indexing (indexer.ts).
 * File-backed docs use the existing insertDocument/updateDocument path
 * which preserves path-based identity.
 */
const DEDUP_WINDOW_MINUTES = 30;

export function saveMemory(db: Database, params: SaveMemoryParams): SaveMemoryResult {
  const now = isoNow();
  const authoredAt = normalizeIsoTimestamp(params.authoredAt);
  // BACKLOG 82.3, D7 — the body, the title and the dedup payload are normalised fields: every leading byte-order
  // mark is removed BEFORE a hash or a dedup key is built, so the hash is the hash of what is stored.
  const { body, hash: bodyHash } = normalizedContent(params.body);
  const title = stripLeadingMarks(params.title);
  const payload = stripLeadingMarks(params.semanticPayload ?? "") || body;
  const normHash = hashNormalized(payload);

  // --- Ownership + lifecycle preflight (before ANY write, including dedup's counters) ---
  // Rejecting later would leak writes: an orphaned content row on a rejected insert, or a
  // dedup counter bump on a row the caller had no claim to. Rules: an ACTIVE
  // filesystem-owned row is never overwritten (this function's contract excludes file-backed
  // indexing — API content masquerading as the unchanged file would never be re-read past
  // the indexer's content-hash short-circuit, and file removal would absence-deactivate it).
  // An INACTIVE row at the path is a lifecycle state — forget/archive are memory decisions
  // (§55.6 D9) and an absence-deactivated row's recovery is a deliberate operation — so it
  // is neither overwritten nor resurrected; it also occupies UNIQUE(collection, path), where
  // a blind insert would orphan the content row on the rethrow. NULL-origin ACTIVE rows are
  // claimable — saveMemory touching one IS the proof of API ownership; content_hash proves
  // nothing (mined imports write it too).
  const pathRow = db.prepare(
    `SELECT origin, active, deactivated_reason FROM documents WHERE collection = ? AND path = ?`
  ).get(params.collection, params.path) as
    { origin: string | null; active: number; deactivated_reason: string | null } | null;
  if (pathRow) {
    if (pathRow.active === 1 && pathRow.origin === "fs") {
      throw new Error(
        `saveMemory: path collision with a filesystem-owned document ` +
        `(${params.collection}/${params.path}) — refusing to overwrite. ` +
        `Write API memories to a path the filesystem indexer does not own.`,
      );
    }
    if (pathRow.active === 0) {
      throw new Error(
        `saveMemory: path is occupied by an inactive document ` +
        `(${params.collection}/${params.path}, deactivated_reason=${pathRow.deactivated_reason ?? "null"}) — ` +
        `lifecycle decisions are not overwritten. Write to a new path, or restore the ` +
        `document deliberately first.`,
      );
    }
  }

  // --- Dedup check: same normalized_hash within window ---
  // Candidates are restricted to API-claimable rows: a filesystem-owned row is never a dedup
  // target (it also never carries a normalized_hash today — belt and suspenders), and a
  // NULL-origin candidate is adopted 'api' by the counter update (touch-adoption).
  const dedupRow = db.prepare(`
    SELECT id, duplicate_count, hash
    FROM documents
    WHERE active = 1
      AND collection = ?
      AND content_type = ?
      AND normalized_hash = ?
      AND (origin IS NULL OR origin = 'api')
      AND datetime(created_at) >= datetime('now', ?)
    ORDER BY created_at DESC
    LIMIT 1
  `).get(
    params.collection,
    params.contentType,
    normHash,
    `-${DEDUP_WINDOW_MINUTES} minutes`
  ) as { id: number; duplicate_count: number; hash: string } | null;

  if (dedupRow) {
    // Increment duplicate_count and update last_seen_at. §51.1: a validated
    // incoming authorship advances authored_at monotonically (CASE, not scalar
    // MAX — MAX(NULL, x) is NULL in SQLite and could never populate an
    // initially unknown row); absent incoming leaves the column untouched.
    //
    // The UPDATE re-checks ownership ATOMICALLY: between the SELECT above and this
    // statement, another process (the indexer) may adopt a NULL candidate as 'fs' —
    // stamping 'api' over that fresh declaration would be a silent ownership overwrite.
    // Zero changes means the candidate was claimed mid-flight; the call falls through to
    // the transactional write phase, which revalidates the requested path (insert, an
    // API-owned update, or rejection via the conflict handling).
    let dedupChanges: number;
    if (authoredAt) {
      dedupChanges = db.prepare(`
        UPDATE documents
        SET duplicate_count = duplicate_count + 1,
            last_seen_at = ?,
            origin = 'api',
            authored_at = CASE WHEN authored_at IS NULL OR authored_at < ? THEN ? ELSE authored_at END
        WHERE id = ? AND active = 1 AND (origin IS NULL OR origin = 'api')
      `).run(now, authoredAt, authoredAt, dedupRow.id).changes;
    } else {
      dedupChanges = db.prepare(`
        UPDATE documents
        SET duplicate_count = duplicate_count + 1,
            last_seen_at = ?,
            origin = 'api'
        WHERE id = ? AND active = 1 AND (origin IS NULL OR origin = 'api')
      `).run(now, dedupRow.id).changes;
    }

    if (dedupChanges > 0) {
      // (Codex T2 S1) a memory whose body row an older version stored with other bytes under this very hash is
      // repaired here too — insertContent rewrites it (and its search rows) only when its bytes differ.
      if (dedupRow.hash === bodyHash) insertContent(db, bodyHash, body, now);
      return {
        action: 'deduplicated',
        docId: dedupRow.id,
        duplicateCount: dedupRow.duplicate_count + 1,
      };
    }
    // Candidate lost to a concurrent ownership claim — fall through to the write phase.
  }

  // --- Write phase (transactional) ---
  // Content insert + document insert + the conflict path run in ONE transaction, so a race
  // rejection (the indexer claiming the path between preflight and insert) rolls the content
  // row back instead of leaking an orphan. Bun's Database.transaction nests via savepoints,
  // so a caller-held transaction is safe.
  const writePhase = db.transaction((): SaveMemoryResult => {
    // Store content
    insertContent(db, bodyHash, body, now);

    // Insert document row (62.1 D9: doc-stamped, like every document write of this version)
    const st = stampInsert(db, "doc_stamp");
    try {
      db.prepare(`
        INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active,
                               content_type, confidence, quality_score, normalized_hash,
                               duplicate_count, revision_count, last_seen_at, topic_key, authored_at,
                               origin${st.cols})
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1, 1, ?, ?, ?, 'api'${st.vals})
      `).run(
        params.collection,
        params.path,
        title,
        bodyHash,
        now,
        now,
        params.contentType,
        params.confidence ?? 0.5,
        params.qualityScore ?? 0.5,
        normHash,
        now,
        params.topicKey ?? null,
        authoredAt,
        ...st.args,
      );
    } catch (err: any) {
      // UNIQUE(collection, path) conflict — update existing row
      if (err?.message?.includes("UNIQUE constraint")) {
        const existing = db.prepare(
          "SELECT id, origin FROM documents WHERE collection = ? AND path = ? AND active = 1"
        ).get(params.collection, params.path) as { id: number; origin: string | null } | null;

        if (existing) {
          // Race guard for the ownership preflight above: the indexer may have claimed this
          // path between the preflight and the insert. Same rule — an explicit 'fs' owner is
          // never overwritten (the throw rolls this transaction back, content row included);
          // NULL stays claimable and the update below stamps 'api'.
          if (existing.origin === "fs") {
            throw new Error(
              `saveMemory: path collision with a filesystem-owned document ` +
              `(${params.collection}/${params.path}) — refusing to overwrite. ` +
              `Write API memories to a path the filesystem indexer does not own.`,
            );
          }
          // §51.1: same monotonic authored_at advancement as the dedup branch. The update
          // also stamps origin='api': saveMemory touching the row IS proof of API ownership,
          // healing legacy NULL-origin rows on their next write.
          const authoredSet = authoredAt
            ? ", authored_at = CASE WHEN authored_at IS NULL OR authored_at < ? THEN ? ELSE authored_at END"
            : "";
          const stu = stampAssign(db, "doc_stamp");
          const updateVals: (string | number | null)[] = [
            bodyHash, title, now, params.contentType,
            params.confidence ?? 0.5, params.qualityScore ?? 0.5, normHash,
            now,
          ];
          if (authoredAt) updateVals.push(authoredAt, authoredAt);
          updateVals.push(...stu.args);
          updateVals.push(existing.id);
          db.prepare(`
            UPDATE documents
            SET hash = ?, title = ?, modified_at = ?, content_type = ?,
                confidence = ?, quality_score = ?, normalized_hash = ?,
                revision_count = revision_count + 1, last_seen_at = ?, origin = 'api'${authoredSet}${stu.sql}
            WHERE id = ?
          `).run(...updateVals);

          const updated = db.prepare("SELECT revision_count FROM documents WHERE id = ?")
            .get(existing.id) as { revision_count: number } | null;

          return {
            action: 'updated',
            docId: existing.id,
            revisionCount: updated?.revision_count ?? 1,
          };
        }
      }
      throw err;
    }

    // Get the inserted row ID
    const newDoc = db.prepare(
      "SELECT id FROM documents WHERE collection = ? AND path = ? AND active = 1"
    ).get(params.collection, params.path) as { id: number } | null;

    return {
      action: 'inserted',
      docId: newDoc?.id ?? -1,
    };
  });
  return writePhase();
}

// =============================================================================
// Engram Integration: Timeline
// =============================================================================

export type TimelineEntry = {
  id: number;
  collection: string;
  path: string;
  title: string;
  contentType: string;
  modifiedAt: string;
  isFocus: boolean;
};

export type TimelineResult = {
  focus: TimelineEntry;
  before: TimelineEntry[];
  after: TimelineEntry[];
  totalInRange: number;
  sessionId?: string;
  sessionSummary?: string;
};

/**
 * Get the temporal neighborhood around a document.
 * Returns N documents before and after the focus, ordered by (modified_at, id).
 * Optionally constrained to the same collection (like Engram's session scoping).
 */
export function timeline(
  db: Database,
  docId: number,
  options?: { before?: number; after?: number; sameCollection?: boolean }
): TimelineResult {
  const before = options?.before ?? 5;
  const after = options?.after ?? 5;
  const sameCollection = options?.sameCollection ?? false;

  // 1. Get focus document
  const focusRow = db.prepare(`
    SELECT id, collection, path, title, content_type, modified_at
    FROM documents WHERE id = ? AND active = 1
  `).get(docId) as { id: number; collection: string; path: string; title: string; content_type: string; modified_at: string } | null;

  if (!focusRow) {
    throw new Error(`Timeline: document #${docId} not found or inactive`);
  }

  const focus: TimelineEntry = {
    id: focusRow.id,
    collection: focusRow.collection,
    path: focusRow.path,
    title: focusRow.title,
    contentType: focusRow.content_type,
    modifiedAt: focusRow.modified_at,
    isFocus: true,
  };

  // 2. Build collection filter (split queries per Codex review — avoid OR NULL in WHERE)
  const collFilter = sameCollection ? "AND collection = ?" : "";
  const collArgs = sameCollection ? [focusRow.collection] : [];

  // 62.2: the neighbours never include the legacy pre-compaction artifact (compaction-state.ts); the
  // focus is the caller's own choice and is returned whatever it is.
  // 3. Before: documents modified before focus, closest first, compound ordering
  const beforeRows = db.prepare(`
    SELECT id, collection, path, title, content_type, modified_at
    FROM documents
    WHERE active = 1
      AND (modified_at < ? OR (modified_at = ? AND id < ?))
      AND ${notLegacyArtifactSql("documents")}
      ${collFilter}
    ORDER BY modified_at DESC, id DESC
    LIMIT ?
  `).all(focusRow.modified_at, focusRow.modified_at, focusRow.id, ...collArgs, before) as typeof focusRow[];

  // Reverse to chronological order (oldest first)
  beforeRows.reverse();

  // 4. After: documents modified after focus, closest first
  const afterRows = db.prepare(`
    SELECT id, collection, path, title, content_type, modified_at
    FROM documents
    WHERE active = 1
      AND (modified_at > ? OR (modified_at = ? AND id > ?))
      AND ${notLegacyArtifactSql("documents")}
      ${collFilter}
    ORDER BY modified_at ASC, id ASC
    LIMIT ?
  `).all(focusRow.modified_at, focusRow.modified_at, focusRow.id, ...collArgs, after) as typeof focusRow[];

  // 5. Count total in range (same collection or all)
  const countSql = sameCollection
    ? "SELECT COUNT(*) as cnt FROM documents WHERE active = 1 AND collection = ?"
    : "SELECT COUNT(*) as cnt FROM documents WHERE active = 1";
  const countRow = (sameCollection
    ? db.prepare(countSql).get(focusRow.collection)
    : db.prepare(countSql).get()
  ) as { cnt: number };

  // 6. Session correlation: check if focus falls within a tracked session
  const sessionRow = db.prepare(`
    SELECT session_id, summary FROM session_log
    WHERE started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
    LIMIT 1
  `).get(focusRow.modified_at, focusRow.modified_at) as { session_id: string; summary: string | null } | null;

  const toEntry = (r: typeof focusRow): TimelineEntry => ({
    id: r.id, collection: r.collection, path: r.path,
    title: r.title, contentType: r.content_type,
    modifiedAt: r.modified_at, isFocus: false,
  });

  return {
    focus,
    before: beforeRows.map(toEntry),
    after: afterRows.map(toEntry),
    totalInRange: countRow.cnt,
    sessionId: sessionRow?.session_id,
    sessionSummary: sessionRow?.summary ?? undefined,
  };
}

/**
 * Find an active document by collection name and path.
 */
export function findActiveDocument(
  db: Database,
  collectionName: string,
  path: string
): { id: number; hash: string; title: string; pinned: number; snoozed_until: string | null; confidence: number } | null {
  return db.prepare(`
    SELECT id, hash, title, pinned, snoozed_until, confidence FROM documents
    WHERE collection = ? AND path = ? AND active = 1
  `).get(collectionName, path) as { id: number; hash: string; title: string; pinned: number; snoozed_until: string | null; confidence: number } | null;
}

/**
 * Find a document by collection and path, regardless of active status.
 * Used to detect inactive rows that block re-insertion (UNIQUE constraint).
 */
export function findAnyDocument(
  db: Database,
  collectionName: string,
  path: string
): { id: number; hash: string; title: string; active: number } | null {
  return db.prepare(`
    SELECT id, hash, title, active FROM documents
    WHERE collection = ? AND path = ?
  `).get(collectionName, path) as { id: number; hash: string; title: string; active: number } | null;
}

/**
 * Reactivate an inactive document with updated content.
 */
export function reactivateDocument(
  db: Database,
  documentId: number,
  title: string,
  hash: string,
  modifiedAt: string
): boolean {
  const safeTitle = stripLeadingMarks((typeof title === "string") ? title : String(title ?? "Untitled"));   // 82.3 D7: normalised
  // The reset_embed_on_hash_change trigger resets embed_state/attempts/error iff the
  // hash actually changes, so re-adding unchanged content preserves its valid vectors.
  //
  // §55.6 D9: every successful active=1 writer clears the deactivation provenance — but this
  // generic reactivator must not overrule a lifecycle decision. `updateProfile` calls it on any
  // inactive profile row during a routine `clawmem update` (src/profile.ts), so without the
  // predicate a forgotten profile came back on the next index — and an archived one came back
  // still carrying `archived_at`, recreating the exact inconsistent state the migration repairs.
  // Restoring an archived document is `restoreArchivedDocuments`' job, not this function's.
  const st = stampAssign(db, "doc_stamp");   // 62.1 D9
  const result = db.prepare(
    `UPDATE documents SET active = 1, title = ?, hash = ?, modified_at = ?, deactivated_reason = NULL${st.sql}
     WHERE id = ? AND (deactivated_reason IS NULL OR deactivated_reason = 'absent')`,
  ).run(safeTitle, hash, modifiedAt, ...st.args, documentId);
  return result.changes > 0;
}

/**
 * Update the title and modified_at timestamp for a document.
 */
export function updateDocumentTitle(
  db: Database,
  documentId: number,
  title: string,
  modifiedAt: string
): void {
  db.prepare(`UPDATE documents SET title = ?, modified_at = ? WHERE id = ?`)
    .run(stripLeadingMarks(title), modifiedAt, documentId);   // 82.3 D7: a title is a normalised field
}

/**
 * Update an existing document's hash, title, and modified_at timestamp.
 * Used when content changes but the file path stays the same.
 */
export function updateDocument(
  db: Database,
  documentId: number,
  title: string,
  hash: string,
  modifiedAt: string
): void {
  const safeTitle = stripLeadingMarks((typeof title === "string") ? title : String(title ?? "Untitled"));   // 82.3 D7: normalised
  // The reset_embed_on_hash_change trigger resets embed_state/attempts/error when the
  // hash actually changes, so this only needs to set the content fields.
  const st = stampAssign(db, "doc_stamp");   // 62.1 D9
  db.prepare(`UPDATE documents SET title = ?, hash = ?, modified_at = ?${st.sql} WHERE id = ?`)
    .run(safeTitle, hash, modifiedAt, ...st.args, documentId);
}

/**
 * Why a document was deactivated (§55.6 D9). Only `'absent'` is reversible by the indexer;
 * `'forget'` and `'archive'` are lifecycle decisions it must never undo.
 */
export type DeactivationReason = "absent" | "forget" | "archive";

/**
 * Deactivate a document (mark as inactive but don't delete).
 *
 * `reason` is required because this one function serves two unrelated owners — the indexer's
 * absence loop and the MCP/REST forget path — and the indexer's reactivate branch keys on it.
 * Defaulting it would silently re-open the bug it exists to close.
 */
export function deactivateDocument(
  db: Database,
  collectionName: string,
  path: string,
  reason: DeactivationReason,
): void {
  db.prepare(`UPDATE documents SET active = 0, deactivated_reason = ? WHERE collection = ? AND path = ? AND active = 1`)
    .run(reason, collectionName, path);
}

/**
 * Get all active document paths for a collection.
 */
export function getActiveDocumentPaths(db: Database, collectionName: string): string[] {
  const rows = db.prepare(`
    SELECT path FROM documents WHERE collection = ? AND active = 1
  `).all(collectionName) as { path: string }[];
  return rows.map(r => r.path);
}

/**
 * Paths eligible for filesystem-absence reconciliation: active rows the filesystem indexer
 * owns (origin = 'fs'). DB-born rows (origin = 'api' — hooks, saveMemory, beads, REST) have
 * no backing file BY DESIGN; treating their absence from disk as deletion destroyed
 * hook-written memories (measured in one production vault: 2,430 of 2,437 DB-born rows
 * deactivated). NULL-origin legacy rows are exempt too — fail-safe.
 *
 * Failure posture is fail-SAFE: on a pre-migration schema (the one error this function
 * recognizes) it returns NO paths — reconciliation simply does not run until the migration
 * lands, and the open-time warning reports that state. There is no inference fallback:
 * content_hash proves nothing about ownership (mined imports write it too). Every other
 * error propagates (the caller's transaction rolls back); no failure may widen the
 * enumeration.
 */
export function getReconcilableDocumentPaths(db: Database, collectionName: string): string[] {
  try {
    const rows = db.prepare(`
      SELECT path FROM documents WHERE collection = ? AND active = 1 AND origin = 'fs'
    `).all(collectionName) as { path: string }[];
    return rows.map(r => r.path);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such column.*origin/i.test(msg)) throw err;
    return [];
  }
}

export { formatQueryForEmbedding, formatDocForEmbedding };

export function chunkDocument(content: string, maxChars: number = CHUNK_SIZE_CHARS, overlapChars: number = CHUNK_OVERLAP_CHARS): { text: string; pos: number }[] {
  if (content.length <= maxChars) {
    return [{ text: content, pos: 0 }];
  }

  const chunks: { text: string; pos: number }[] = [];
  let charPos = 0;

  while (charPos < content.length) {
    // Calculate end position for this chunk
    let endPos = Math.min(charPos + maxChars, content.length);

    // If not at the end, try to find a good break point
    if (endPos < content.length) {
      const slice = content.slice(charPos, endPos);

      // Look for break points in the last 30% of the chunk
      const searchStart = Math.floor(slice.length * 0.7);
      const searchSlice = slice.slice(searchStart);

      // Priority: paragraph > sentence > line > word
      let breakOffset = -1;
      const paragraphBreak = searchSlice.lastIndexOf('\n\n');
      if (paragraphBreak >= 0) {
        breakOffset = searchStart + paragraphBreak + 2;
      } else {
        const sentenceEnd = Math.max(
          searchSlice.lastIndexOf('. '),
          searchSlice.lastIndexOf('.\n'),
          searchSlice.lastIndexOf('? '),
          searchSlice.lastIndexOf('?\n'),
          searchSlice.lastIndexOf('! '),
          searchSlice.lastIndexOf('!\n')
        );
        if (sentenceEnd >= 0) {
          breakOffset = searchStart + sentenceEnd + 2;
        } else {
          const lineBreak = searchSlice.lastIndexOf('\n');
          if (lineBreak >= 0) {
            breakOffset = searchStart + lineBreak + 1;
          } else {
            const spaceBreak = searchSlice.lastIndexOf(' ');
            if (spaceBreak >= 0) {
              breakOffset = searchStart + spaceBreak + 1;
            }
          }
        }
      }

      if (breakOffset > 0) {
        endPos = charPos + breakOffset;
      }
    }

    // Ensure we make progress
    if (endPos <= charPos) {
      endPos = Math.min(charPos + maxChars, content.length);
    }

    chunks.push({ text: content.slice(charPos, endPos), pos: charPos });

    // Move forward, but overlap with previous chunk
    // For last chunk, don't overlap (just go to the end)
    if (endPos >= content.length) {
      break;
    }
    charPos = endPos - overlapChars;
    const lastChunkPos = chunks.at(-1)!.pos;
    if (charPos <= lastChunkPos) {
      // Prevent infinite loop - move forward at least a bit
      charPos = endPos;
    }
  }

  return chunks;
}

/**
 * Chunk a document by actual token count using the LLM tokenizer.
 * More accurate than character-based chunking but requires async.
 */
export async function chunkDocumentByTokens(
  content: string,
  maxTokens: number = CHUNK_SIZE_TOKENS,
  overlapTokens: number = CHUNK_OVERLAP_TOKENS
): Promise<{ text: string; pos: number; tokens: number }[]> {
  const llm = getDefaultLlamaCpp();

  // Tokenize once upfront
  const allTokens = await llm.tokenize(content);
  const totalTokens = allTokens.length;

  if (totalTokens <= maxTokens) {
    return [{ text: content, pos: 0, tokens: totalTokens }];
  }

  const chunks: { text: string; pos: number; tokens: number }[] = [];
  const step = maxTokens - overlapTokens;
  const avgCharsPerToken = content.length / totalTokens;
  let tokenPos = 0;

  while (tokenPos < totalTokens) {
    const chunkEnd = Math.min(tokenPos + maxTokens, totalTokens);
    const chunkTokens = allTokens.slice(tokenPos, chunkEnd);
    let chunkText = await llm.detokenize(chunkTokens);

    // Find a good break point if not at end of document
    if (chunkEnd < totalTokens) {
      const searchStart = Math.floor(chunkText.length * 0.7);
      const searchSlice = chunkText.slice(searchStart);

      let breakOffset = -1;
      const paragraphBreak = searchSlice.lastIndexOf('\n\n');
      if (paragraphBreak >= 0) {
        breakOffset = paragraphBreak + 2;
      } else {
        const sentenceEnd = Math.max(
          searchSlice.lastIndexOf('. '),
          searchSlice.lastIndexOf('.\n'),
          searchSlice.lastIndexOf('? '),
          searchSlice.lastIndexOf('?\n'),
          searchSlice.lastIndexOf('! '),
          searchSlice.lastIndexOf('!\n')
        );
        if (sentenceEnd >= 0) {
          breakOffset = sentenceEnd + 2;
        } else {
          const lineBreak = searchSlice.lastIndexOf('\n');
          if (lineBreak >= 0) {
            breakOffset = lineBreak + 1;
          }
        }
      }

      if (breakOffset >= 0) {
        chunkText = chunkText.slice(0, searchStart + breakOffset);
      }
    }

    // Approximate character position based on token position
    const charPos = Math.floor(tokenPos * avgCharsPerToken);
    chunks.push({ text: chunkText, pos: charPos, tokens: chunkTokens.length });

    // Move forward
    if (chunkEnd >= totalTokens) break;

    // Advance by step tokens (maxTokens - overlap)
    tokenPos += step;
  }

  return chunks;
}

// =============================================================================
// Fuzzy matching
// =============================================================================

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost
      );
    }
  }
  return dp[m]![n]!;
}

/**
 * Find a document by its short docid (first 6 characters of hash).
 * Returns the document's virtual path if found, null otherwise.
 * If multiple documents match the same short hash (collision), returns the first one.
 */
export function findDocumentByDocid(db: Database, docid: string): { filepath: string; hash: string } | null {
  refuseLeadingMark(docid, "docid");                                      // 82.3 D7: a selector — refused, never stripped
  // Normalize: remove leading # if present
  const shortHash = docid.startsWith('#') ? docid.slice(1) : docid;

  // Structural validation BEFORE the value reaches LIKE: a docid is a hex
  // prefix of a sha256 hash, 6–64 chars (the documented short-docid contract).
  // Anything else returns not-found — this closes real holes on EVERY docid
  // surface (destructive REST forget included): `_`/`%` are LIKE wildcards
  // that matched arbitrary documents, a 1-char prefix is ambiguity-by-design,
  // and an unbounded value made SQLite's LIKE throw ("pattern too complex")
  // instead of answering.
  if (!/^[0-9a-fA-F]{6,64}$/.test(shortHash)) return null;

  // Look up documents where hash starts with the short hash
  const doc = db.prepare(`
    SELECT 'clawmem://' || d.collection || '/' || d.path as filepath, d.hash
    FROM documents d
    WHERE d.hash LIKE ? AND d.active = 1
    LIMIT 1
  `).get(`${shortHash}%`) as { filepath: string; hash: string } | null;

  return doc;
}

export function findSimilarFiles(db: Database, query: string, maxDistance: number = 3, limit: number = 5): string[] {
  // Suggestions are discovery by name: the legacy snapshot is never suggested (62.2).
  const allFiles = db.prepare(`
    SELECT d.path
    FROM documents d
    WHERE d.active = 1 AND ${notLegacyArtifactSql("d")}
  `).all() as { path: string }[];
  const queryLower = query.toLowerCase();
  const scored = allFiles
    .map(f => ({ path: f.path, dist: levenshtein(f.path.toLowerCase(), queryLower) }))
    .filter(f => f.dist <= maxDistance)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, limit);
  return scored.map(f => f.path);
}

export function matchFilesByGlob(db: Database, pattern: string): { filepath: string; displayPath: string; bodyLength: number }[] {
  // A glob is discovery by pattern, even one that spells the snapshot's name: the legacy snapshot is
  // never matched (62.2). An exact path or docid still reaches it (findDocument / findDocuments).
  const allFiles = db.prepare(`
    SELECT
      'clawmem://' || d.collection || '/' || d.path as virtual_path,
      LENGTH(content.doc) as body_length,
      d.path,
      d.collection
    FROM documents d
    JOIN content ON content.hash = d.hash
    WHERE d.active = 1 AND ${notLegacyArtifactSql("d", "content.doc")}
  `).all() as { virtual_path: string; body_length: number; path: string; collection: string }[];

  const glob = new Glob(pattern);
  return allFiles
    .filter(f => glob.match(f.virtual_path) || glob.match(f.path))
    .map(f => ({
      filepath: f.virtual_path,  // Virtual path for precise lookup
      displayPath: f.path,        // Relative path for display
      bodyLength: f.body_length
    }));
}

// =============================================================================
// Context
// =============================================================================

/**
 * Get context for a file path using hierarchical inheritance.
 * Contexts are collection-scoped and inherit from parent directories.
 * For example, context at "/talks" applies to "/talks/2024/keynote.md".
 *
 * @param db Database instance (unused - kept for compatibility)
 * @param collectionName Collection name
 * @param path Relative path within the collection
 * @returns Context string or null if no context is defined
 */
export function getContextForPath(db: Database, collectionName: string, path: string): string | null {
  const config = collectionsLoadConfig();
  const coll = getCollection(collectionName);

  if (!coll) return null;

  // Collect ALL matching contexts (global + all path prefixes)
  const contexts: string[] = [];

  // Add global context if present
  if (config.global_context) {
    contexts.push(config.global_context);
  }

  // Add all matching path contexts (from most general to most specific)
  if (coll.context) {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;

    // Collect all matching prefixes
    const matchingContexts: { prefix: string; context: string }[] = [];
    for (const [prefix, context] of Object.entries(coll.context)) {
      const normalizedPrefix = prefix.startsWith("/") ? prefix : `/${prefix}`;
      if (normalizedPath.startsWith(normalizedPrefix)) {
        matchingContexts.push({ prefix: normalizedPrefix, context });
      }
    }

    // Sort by prefix length (shortest/most general first)
    matchingContexts.sort((a, b) => a.prefix.length - b.prefix.length);

    // Add all matching contexts
    for (const match of matchingContexts) {
      contexts.push(match.context);
    }
  }

  // Join all contexts with double newline
  return contexts.length > 0 ? contexts.join('\n\n') : null;
}

/**
 * Get context for a file path (virtual or filesystem).
 * Resolves the collection and relative path using the YAML collections config.
 */
export function getContextForFile(db: Database, filepath: string): string | null {
  // Handle undefined or null filepath
  if (!filepath) return null;

  // Get all collections from YAML config
  const collections = collectionsListCollections();
  const config = collectionsLoadConfig();

  // Parse virtual path format: clawmem://collection/path
  let collectionName: string | null = null;
  let relativePath: string | null = null;

  const parsedVirtual = filepath.startsWith('clawmem://') ? parseVirtualPath(filepath) : null;
  if (parsedVirtual) {
    collectionName = parsedVirtual.collectionName;
    relativePath = parsedVirtual.path;
  } else {
    // Filesystem path: find which collection this absolute path belongs to
    for (const coll of collections) {
      // Skip collections with missing paths
      if (!coll || !coll.path) continue;

      if (filepath.startsWith(coll.path + '/') || filepath === coll.path) {
        collectionName = coll.name;
        // Extract relative path
        relativePath = filepath.startsWith(coll.path + '/')
          ? filepath.slice(coll.path.length + 1)
          : '';
        break;
      }
    }

    if (!collectionName || relativePath === null) return null;
  }

  // Get the collection from config
  const coll = getCollection(collectionName);
  if (!coll) return null;

  // Verify this document exists in the database
  const doc = db.prepare(`
    SELECT d.path
    FROM documents d
    WHERE d.collection = ? AND d.path = ? AND d.active = 1
    LIMIT 1
  `).get(collectionName, relativePath) as { path: string } | null;

  if (!doc) return null;

  // Collect ALL matching contexts (global + all path prefixes)
  const contexts: string[] = [];

  // Add global context if present
  if (config.global_context) {
    contexts.push(config.global_context);
  }

  // Add all matching path contexts (from most general to most specific)
  if (coll.context) {
    const normalizedPath = relativePath.startsWith("/") ? relativePath : `/${relativePath}`;

    // Collect all matching prefixes
    const matchingContexts: { prefix: string; context: string }[] = [];
    for (const [prefix, context] of Object.entries(coll.context)) {
      const normalizedPrefix = prefix.startsWith("/") ? prefix : `/${prefix}`;
      if (normalizedPath.startsWith(normalizedPrefix)) {
        matchingContexts.push({ prefix: normalizedPrefix, context });
      }
    }

    // Sort by prefix length (shortest/most general first)
    matchingContexts.sort((a, b) => a.prefix.length - b.prefix.length);

    // Add all matching contexts
    for (const match of matchingContexts) {
      contexts.push(match.context);
    }
  }

  // Join all contexts with double newline
  return contexts.length > 0 ? contexts.join('\n\n') : null;
}

/**
 * Get collection by name from YAML config.
 * Returns collection metadata from ~/.config/qmd/index.yml
 */
export function getCollectionByName(db: Database, name: string): { name: string; pwd: string; glob_pattern: string } | null {
  const collection = getCollection(name);
  if (!collection) return null;

  return {
    name: collection.name,
    pwd: collection.path,
    glob_pattern: collection.pattern,
  };
}

/**
 * List all collections with document counts from database.
 * Merges YAML config with database statistics.
 */
export function listCollections(db: Database): { name: string; pwd: string; glob_pattern: string; doc_count: number; active_count: number; last_modified: string | null }[] {
  const collections = collectionsListCollections();

  // Get document counts from database for each collection
  const result = collections.map(coll => {
    const stats = db.prepare(`
      SELECT
        COUNT(d.id) as doc_count,
        SUM(CASE WHEN d.active = 1 THEN 1 ELSE 0 END) as active_count,
        MAX(d.modified_at) as last_modified
      FROM documents d
      WHERE d.collection = ?
    `).get(coll.name) as { doc_count: number; active_count: number; last_modified: string | null } | null;

    return {
      name: coll.name,
      pwd: coll.path,
      glob_pattern: coll.pattern,
      doc_count: stats?.doc_count || 0,
      active_count: stats?.active_count || 0,
      last_modified: stats?.last_modified || null,
    };
  });

  return result;
}

/**
 * NOTE: the store-level `removeCollection` was removed in v0.30.0. It ran
 * `DELETE FROM documents WHERE collection = ?` — an unauthorized hard delete of an entire
 * collection's documents. It had no callers: `clawmem collection remove` goes through
 * `collections.ts`'s `removeCollection`, which edits the YAML config only and leaves the
 * indexed rows to deactivate on the next update. That is the reversible path and remains
 * the only one. Do not reintroduce a row-destroying variant here.
 */

/**
 * Rename a collection.
 * Updates both YAML config and database documents table.
 */
export function renameCollection(db: Database, oldName: string, newName: string): void {
  // Update all documents with the new collection name in database
  db.prepare(`UPDATE documents SET collection = ? WHERE collection = ?`)
    .run(newName, oldName);

  // Rename in YAML config
  collectionsRenameCollection(oldName, newName);
}

// =============================================================================
// Context Management Operations
// =============================================================================

/**
 * Delete a context for a specific collection and path prefix.
 * Returns the number of contexts deleted.
 */
export function deleteContext(db: Database, collectionName: string, pathPrefix: string): number {
  // Use collections.ts to remove context
  const success = collectionsRemoveContext(collectionName, pathPrefix);
  return success ? 1 : 0;
}

/**
 * Delete all global contexts (contexts with empty path_prefix).
 * Returns the number of contexts deleted.
 */
export function deleteGlobalContexts(db: Database): number {
  let deletedCount = 0;

  // Remove global context
  setGlobalContext(undefined);
  deletedCount++;

  // Remove root context (empty string) from all collections
  const collections = collectionsListCollections();
  for (const coll of collections) {
    const success = collectionsRemoveContext(coll.name, '');
    if (success) {
      deletedCount++;
    }
  }

  return deletedCount;
}

/**
 * List all contexts, grouped by collection.
 * Returns contexts ordered by collection name, then by path prefix length (longest first).
 */
export function listPathContexts(db: Database): { collection_name: string; path_prefix: string; context: string }[] {
  const allContexts = collectionsListAllContexts();

  // Convert to expected format and sort
  return allContexts.map(ctx => ({
    collection_name: ctx.collection,
    path_prefix: ctx.path,
    context: ctx.context,
  })).sort((a, b) => {
    // Sort by collection name first
    if (a.collection_name !== b.collection_name) {
      return a.collection_name.localeCompare(b.collection_name);
    }
    // Then by path prefix length (longest first)
    if (a.path_prefix.length !== b.path_prefix.length) {
      return b.path_prefix.length - a.path_prefix.length;
    }
    // Then alphabetically
    return a.path_prefix.localeCompare(b.path_prefix);
  });
}

/**
 * Get all collections (name only - from YAML config).
 */
export function getAllCollections(db: Database): { name: string }[] {
  const collections = collectionsListCollections();
  return collections.map(c => ({ name: c.name }));
}

/**
 * Check which collections don't have any context defined.
 * Returns collections that have no context entries at all (not even root context).
 */
export function getCollectionsWithoutContext(db: Database): { name: string; pwd: string; doc_count: number }[] {
  // Get all collections from YAML config
  const yamlCollections = collectionsListCollections();

  // Filter to those without context
  const collectionsWithoutContext: { name: string; pwd: string; doc_count: number }[] = [];

  for (const coll of yamlCollections) {
    // Check if collection has any context
    if (!coll.context || Object.keys(coll.context).length === 0) {
      // Get doc count from database
      const stats = db.prepare(`
        SELECT COUNT(d.id) as doc_count
        FROM documents d
        WHERE d.collection = ? AND d.active = 1
      `).get(coll.name) as { doc_count: number } | null;

      collectionsWithoutContext.push({
        name: coll.name,
        pwd: coll.path,
        doc_count: stats?.doc_count || 0,
      });
    }
  }

  return collectionsWithoutContext.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Get top-level directories in a collection that don't have context.
 * Useful for suggesting where context might be needed.
 */
export function getTopLevelPathsWithoutContext(db: Database, collectionName: string): string[] {
  // Get all paths in the collection from database
  const paths = db.prepare(`
    SELECT DISTINCT path FROM documents
    WHERE collection = ? AND active = 1
  `).all(collectionName) as { path: string }[];

  // Get existing contexts for this collection from YAML
  const yamlColl = getCollection(collectionName);
  if (!yamlColl) return [];

  const contextPrefixes = new Set<string>();
  if (yamlColl.context) {
    for (const prefix of Object.keys(yamlColl.context)) {
      contextPrefixes.add(prefix);
    }
  }

  // Extract top-level directories (first path component)
  const topLevelDirs = new Set<string>();
  for (const { path } of paths) {
    const parts = path.split('/').filter(Boolean);
    if (parts.length > 1) {
      const dir = parts[0];
      if (dir) topLevelDirs.add(dir);
    }
  }

  // Filter out directories that already have context (exact or parent)
  const missing: string[] = [];
  for (const dir of topLevelDirs) {
    let hasContext = false;

    // Check if this dir or any parent has context
    for (const prefix of contextPrefixes) {
      if (prefix === '' || prefix === dir || dir.startsWith(prefix + '/')) {
        hasContext = true;
        break;
      }
    }

    if (!hasContext) {
      missing.push(dir);
    }
  }

  return missing.sort();
}

// =============================================================================
// FTS Search
// =============================================================================

// Split on any run of non-token chars so query tokenization mirrors the FTS
// index tokenizer (unicode61) which treats _ - . / ' and all punctuation as
// token boundaries. Stripping the separators (the old behavior) concatenated
// word-parts into a token that was never indexed — e.g. "before_compaction"
// became "beforecompaction" and matched nothing. Shared with entities_fts in
// entity.ts. Must stay a hoisted `function` declaration: entity.ts imports it
// across the store<->entity module cycle, which only resolves for hoisted
// bindings (it is called at runtime, never at module-eval time).
export function tokenizeForFTS5(query: string): string[] {
  return query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 0);
}

function buildFTS5Query(query: string): string | null {
  const terms = tokenizeForFTS5(query);
  if (terms.length === 0) return null;
  if (terms.length === 1) return `"${terms[0]}"*`;
  return terms.map(t => `"${t}"*`).join(' AND ');
}

/**
 * Convert an FTS5 bm25() value into a stable [0,1) relevance score where higher is better.
 *
 * FTS5's bm25() is negative-is-better: it returns -1 × the BM25 score, so it is ≤ 0 for
 * every match. The transform is per-row and monotonic in match strength (|bm25|/(1+|bm25|))
 * with no per-query normalization, so cross-query comparisons, minScore filters, and the
 * strong-signal bypass all stay meaningful. A hypothetical positive input clamps to 0
 * rather than inverting the ordering.
 */
export function ftsScoreFromBm25(bm25Score: number): number {
  const m = Math.max(0, -bm25Score);
  return m / (1 + m);
}

export function searchFTS(db: Database, query: string, limit: number = 20, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, excludeCollections?: string[], opts?: { observationsOnly?: boolean }): SearchResult[] {
  const ftsQuery = buildFTS5Query(query);
  if (!ftsQuery) return [];

  // CROSS JOIN fixes the order: the keyword index first, then its documents. With a plain JOIN, SQLite chose the other
  // order for the observation lane: every document of `_clawmem`, and the MATCH anew for each. Minutes on 50,000 documents.
  let sql = `
    SELECT
      'clawmem://' || d.collection || '/' || d.path as filepath,
      d.collection || '/' || d.path as display_path,
      d.title,
      content.doc as body,
      d.hash,
      d.modified_at,
      bm25(documents_fts, 10.0, 1.0) as bm25_score
    FROM documents_fts f
    CROSS JOIN documents d ON d.id = f.rowid
    CROSS JOIN content ON content.hash = d.hash
    WHERE documents_fts MATCH ? AND d.active = 1 AND d.invalidated_at IS NULL
      AND ${notLegacyArtifactSql("d", "content.doc")}
  `;
  const params: (string | number)[] = [ftsQuery];

  if (collections && collections.length > 0) {
    // SQL-level collection filtering — avoids full-table scan + post-filter
    const placeholders = collections.map(() => '?').join(',');
    sql += ` AND d.collection IN (${placeholders})`;
    params.push(...collections);
  } else if (collectionId) {
    // Legacy parameter — kept for backward compatibility
    sql += ` AND d.collection = ?`;
    params.push(String(collectionId));
  }

  // Temporal filter: restrict to date range (UTC ISO timestamps from extractTemporalConstraint).
  // §51.1: content-time predicate — authorship when known, filing time otherwise.
  if (dateRange) {
    sql += ` AND COALESCE(d.authored_at, d.modified_at) >= ? AND COALESCE(d.authored_at, d.modified_at) <= ?`;
    params.push(dateRange.start, dateRange.end);
  }

  // Visibility exclusion (VSEARCH-TRUST-HARDENING (b).1): excluded collections never enter
  // the candidate pool, so `limit` is satisfied with allowed content by construction.
  if (excludeCollections && excludeCollections.length > 0) {
    const exPlaceholders = excludeCollections.map(() => '?').join(',');
    sql += ` AND d.collection NOT IN (${exPlaceholders})`;
    params.push(...excludeCollections);
  }

  // WHY observation lane (v0.32.0): the structural predicate is applied IN the candidate
  // selection, so `limit` is satisfied with eligible observation documents by construction —
  // a post-filter over a fixed overfetch could be starved by higher-ranked non-observation
  // internal artifacts.
  if (opts?.observationsOnly) {
    sql += ` AND d.path LIKE 'observations/%' AND d.observation_type IS NOT NULL`;
  }

  // bm25 lower is better; sort ascending. Equal scores stand in the order of their ids, so the cut does not depend on the plan.
  sql += ` ORDER BY bm25_score ASC, d.id ASC LIMIT ?`;
  params.push(limit);

  const rows = db.prepare(sql).all(...params) as { filepath: string; display_path: string; title: string; body: string; hash: string; modified_at: string; bm25_score: number }[];
  return rows.map(row => {
    const collectionName = row.filepath.split('//')[1]?.split('/')[0] || "";
    const score = ftsScoreFromBm25(row.bm25_score);
    return {
      filepath: row.filepath,
      displayPath: row.display_path,
      title: row.title,
      hash: row.hash,
      docid: getDocid(row.hash),
      collectionName,
      modifiedAt: row.modified_at || "",
      bodyLength: row.body.length,
      body: row.body,
      context: getContextForFile(db, row.filepath),
      score,
      source: "fts" as const,
    };
  });
}

// =============================================================================
// Vector Search
// =============================================================================

// W1 read-path model-consistency cache, keyed on SQLite's `data_version` so a CROSS-PROCESS vault
// rebuild invalidates a stale OK verdict. `data_version` changes whenever ANOTHER connection commits
// (e.g. a separate `clawmem embed --force` process re-embeds with a different model) — exactly the
// multi-process staleness case — and is a cheap header read (no scan), unlike the getVecModels()
// DISTINCT+JOIN it guards. Same-connection writes don't bump it, but in-process model swaps are
// already blocked by the embed-time VecModelMismatchError / clearAllEmbeddings drop.
const verifiedQueryEmbedModels = new WeakMap<Database, { dataVersion: number; model: string }>();

/**
 * Guard the query path against a same-dimension embedding-model swap. Compares the ENDPOINT-returned
 * model (NOT the caller's DEFAULT_EMBED_MODEL arg, which is a local alias unrelated to what the
 * endpoint actually serves) against the models the vault's active vectors were embedded with. The
 * vault is consistent ONLY when it holds EXACTLY ONE model equal to the endpoint's — a heterogeneous
 * vault (length > 1) is cosine-corrupt even if the endpoint matches one of the models, because the
 * other model's vectors still pollute the space. Throws VecReadModelMismatchError otherwise; no-ops
 * when the vault has no vectors yet.
 */
export function assertQueryEmbedModelConsistent(db: Database, endpointModel: string): void {
  const dataVersion = (db.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
  const cached = verifiedQueryEmbedModels.get(db);
  if (cached && cached.dataVersion === dataVersion && cached.model === endpointModel) return;

  const storedModels = getVecModels(db);
  if (storedModels.length === 0) return; // nothing embedded yet — nothing to be inconsistent with

  if (!(storedModels.length === 1 && storedModels[0] === endpointModel)) {
    throw new VecReadModelMismatchError(storedModels, endpointModel);
  }

  // Consistent — memoize under the current data_version. A cross-process rebuild bumps data_version,
  // invalidating this entry so the next query re-reads content_vectors.
  verifiedQueryEmbedModels.set(db, { dataVersion, model: endpointModel });
}

/** One row of a vector scan whose distance `usableDistance` accepted (already clamped into [0, 2]). */
export type VecHit = { hash_seq: string; distance: number };

/**
 * What a vector scan returns (v0.43.7, BACKLOG 82.2 D4): the usable hits AND the count of rows whose returned
 * distance was not usable (NULL, an infinity, outside [0, 2]) — carried in the value, so no adapter can lose it.
 * `scanned` is the UNFILTERED row count the MATCH returned (what exhaustion is decided on).
 */
export type VecScan = { hits: VecHit[]; vectorFaults: number; firstFault?: string; scanned: number };

export const emptyVecScan = (): VecScan => ({ hits: [], vectorFaults: 0, scanned: 0 });

let vectorFaultWarned = false;

/** The one place a returned distance is judged: unusable rows are dropped and counted; one warning per process. */
export function screenVecHits(rows: readonly { hash_seq: string; distance: unknown }[]): VecScan {
  const hits: VecHit[] = [];
  let vectorFaults = 0;
  let firstFault: string | undefined;
  for (const row of rows) {
    const distance = usableDistance(row.distance);
    if (distance === null) {
      if (vectorFaults++ === 0) firstFault = row.hash_seq;
      continue;
    }
    hits.push({ hash_seq: row.hash_seq, distance });
  }
  if (firstFault === undefined) return { hits, vectorFaults, scanned: rows.length };
  if (!vectorFaultWarned) {
    vectorFaultWarned = true;
    console.warn(`[clawmem] vector search skipped ${vectorFaults} stored vector(s) whose distance is not usable (first: ${firstFault}); \`clawmem doctor\` lists them`);
  }
  return { hits, vectorFaults, firstFault, scanned: rows.length };
}

/** The distances a hydrate path may use. A hit that was not screened is a programming fault: it throws, it is
 *  never published as a score. */
function screenedDistances(vecResults: readonly { hash_seq: string; distance: number }[]): Map<string, number> {
  const distances = new Map<string, number>();
  for (const hit of vecResults) {
    const distance = usableDistance(hit.distance);
    if (distance === null) throw new Error(`vector hydrate: unusable distance for ${hit.hash_seq} (a hit that was not screened)`);
    distances.set(hit.hash_seq, distance);
  }
  return distances;
}

/** The hydrate queries are restricted to the keys they were given, so a missing key is a programming fault. */
function distanceOf(distances: Map<string, number>, hashSeq: string): number {
  const distance = distances.get(hashSeq);
  if (distance === undefined) throw new Error(`vector hydrate: no distance for ${hashSeq} (a row outside the keys the query was given)`);
  return distance;
}

/** The filter fields a vector leg accepts on every surface (in-process, REST, CLI, daemon wrappers). */
export type VecFilterOpts = { collectionId?: number; collections?: string[]; dateRange?: { start: string; end: string } };

/**
 * The ONE rule for what counts as a positive filter — a NON-EMPTY `collections`, else a
 * truthy `collectionId`, or a `dateRange`. `collections: []` and `collectionId: 0` stay unfiltered,
 * exactly as every hydration site has always treated them.
 */
export function effectiveFilter(opts: VecFilterOpts): boolean {
  return (Array.isArray(opts.collections) && opts.collections.length > 0) || !!opts.collectionId || !!opts.dateRange;
}

/** A leg's filter fields WITHOUT its deadline — what effectiveFilter and vecPredicateSql take (seam audit: a
 * MonoDeadline is never erased into a parameter typed without it). */
function vecFilterOf(opts: VecFilterOpts & { excludeCollections?: string[]; observationsOnly?: boolean; deadline?: MonoDeadline }): VecFilterOpts & { excludeCollections?: string[]; observationsOnly?: boolean } {
  return { collectionId: opts.collectionId, collections: opts.collections, dateRange: opts.dateRange, excludeCollections: opts.excludeCollections, observationsOnly: opts.observationsOnly };
}

/** The document join shared by every vector hydration/projection site and by E. */
const VEC_DOC_JOIN_SQL = `JOIN documents d ON d.hash = cv.hash AND d.active = 1 AND d.invalidated_at IS NULL
    JOIN content ON content.hash = d.hash`;

/**
 * The join that hydrates given hits: VEC_DOC_JOIN_SQL's, written out with a fixed order. The hit list drives (CROSS JOIN), each
 * hit's fragment comes from content_vectors' primary key and its documents from the hash index. Asking for
 * `cv.hash || '_' || cv.seq IN (…)` alone reads every fragment of the vault, 0.3 to 0.7 s on 335,000 of them. `param` is the
 * statement's FIRST parameter. ClawMem keeps no planner statistics, hence the hint; a read-only open of an older vault may
 * lack the index, and a hint naming a missing one is an SQL error.
 */
function vecHitJoin(db: Database, hashSeqs: readonly string[]): { sql: string; param: string } {
  const hint = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_documents_hash'`).get()
    ? " INDEXED BY idx_documents_hash" : "";
  return {
    sql: `FROM json_each(?) j
    CROSS JOIN content_vectors cv ON cv.hash = json_extract(j.value, '$[0]') AND cv.seq = json_extract(j.value, '$[1]')
      AND cv.hash || '_' || cv.seq = json_extract(j.value, '$[2]')
    CROSS JOIN documents d${hint} ON d.hash = cv.hash AND d.active = 1 AND d.invalidated_at IS NULL
    CROSS JOIN content ON content.hash = d.hash`,
    param: JSON.stringify([...new Set(hashSeqs)].map(key => { const cut = key.lastIndexOf("_"); return [key.slice(0, cut), Number(key.slice(cut + 1)), key]; })),
  };
}

/**
 * The ONE eligibility predicate. It follows `AND ${notLegacyArtifactSql("d", "content.doc")}`
 * over VEC_DOC_JOIN_SQL at every site — E (the eligible ids), E-round hydration, hydrateVecResults,
 * hydrateVecResultsClassified and projectVecResults — so they cannot drift. Clause text and order are
 * the hydration sites' own (collections, else a truthy collectionId; date window; observations).
 * Exclusions enter the SQL only where the caller asks: E and its hydration; the exclusion-only first
 * round keeps today's in-JS classification (its excluded-document count is part of the result).
 */
function vecPredicateSql(
  opts: VecFilterOpts & { excludeCollections?: string[]; observationsOnly?: boolean },
  exclusionsInSql: boolean,
): { sql: string; params: string[] } {
  let sql = "";
  const params: string[] = [];
  if (opts.collections && opts.collections.length > 0) {
    sql += ` AND d.collection IN (${opts.collections.map(() => '?').join(',')})`;
    params.push(...opts.collections);
  } else if (opts.collectionId) {
    sql += ` AND d.collection = ?`;
    params.push(String(opts.collectionId));
  }
  // Temporal filter: restrict to date range (UTC ISO timestamps from extractTemporalConstraint).
  // Content-time predicate — authorship when known, filing time otherwise.
  if (opts.dateRange) {
    sql += ` AND COALESCE(d.authored_at, d.modified_at) >= ? AND COALESCE(d.authored_at, d.modified_at) <= ?`;
    params.push(opts.dateRange.start, opts.dateRange.end);
  }
  if (exclusionsInSql && opts.excludeCollections && opts.excludeCollections.length > 0) {
    sql += ` AND d.collection NOT IN (${opts.excludeCollections.map(() => '?').join(',')})`;
    params.push(...opts.excludeCollections);
  }
  if (opts.observationsOnly) {
    sql += ` AND d.path LIKE 'observations/%' AND d.observation_type IS NOT NULL`;
  }
  return { sql, params };
}

// ─────────────────────────────────────────────────────────────────────────────
// The fast route on a large vault (vec8.ts). Every function here answers null when the full scan has to: the derived
// tables are missing (every small vault), not ready, or cannot settle this search.
// ─────────────────────────────────────────────────────────────────────────────

let vec8FailureWarned = false;
/** The scores of several searches from one pass over the vectors, by the query's own array. Set only for the length of one
 * synchronous stretch inside one read transaction (searchVecDetailedLegs). */
let sharedScores: Map<Float32Array, Vec8Scores> | null = null;

/** A vault with fast-search tables answers a search, the full scan it may fall back to included, from one snapshot. Any other vault runs as it always did. */
function inVec8Snapshot<T>(db: Database, run: () => T): T {
  return vec8TablesExist(db) ? db.transaction(run)() : run();
}

/**
 * Run `search` on this snapshot's scores. Must be called inside a read transaction. Null: the full scan has to answer; `onFault` is
 * told the stored vector that made it so, if one did. "late" also when the full scan would have to start after the deadline.
 */
function withVec8Scores<T>(db: Database, embedding: Float32Array, deadline: MonoDeadline | undefined, onFault: (hashSeq: string) => void, search: (scores: Vec8Scores) => T): T | "late" | null {
  if (!db.inTransaction || !vec8TablesExist(db)) return null;              // tables made since inVec8Snapshot looked: next time
  const meta = readUsableVec8(db, embedding.length);
  const found = meta && tryVec8Scores(db, meta, embedding, deadline, onFault, search);
  return found ?? (deadline !== undefined && isExpired(deadline) ? "late" : null);
}

function readUsableVec8(db: Database, dims: number): Vec8Meta | null {
  try { return usableVec8(db, dims); } catch (e) { warnVec8Failure(e); return null; }
}

function warnVec8Failure(e: unknown): void {
  if (vec8FailureWarned) return;
  vec8FailureWarned = true;
  console.error(`[clawmem] fast vector search failed (${(e as Error).message}); the full scan answers`);
}

function tryVec8Scores<T>(db: Database, meta: Vec8Meta, embedding: Float32Array, deadline: MonoDeadline | undefined, onFault: (hashSeq: string) => void, search: (scores: Vec8Scores) => T): T | "late" | null {
  try {
    const shared = sharedScores?.get(embedding);
    if (shared) return search(shared);
    const scores = scoreAll(db, meta, [embedding], { deadline });
    return scores === "late" || scores === null ? scores : search(scores[0]!);
  } catch (e) {
    if (e instanceof Vec8Fault) onFault(e.hashSeq);
    else if (e instanceof Vec8Violation) {
      const { query, rowid } = e;
      distrustVec8(meta);
      queueMicrotask(() => requestVec8Audit(db, meta, query, rowid)); // after this search's transaction
    } else warnVec8Failure(e);
    return null;
  }
}

// Step 1 of vector search — the expensive, off-loadable half: embed the query, guard the monotonic
// deadline (O1), then run the SYNCHRONOUS sqlite-vec MATCH. Returns raw {hash_seq, distance} hits;
// collection/date filtering is a Step-2 concern. Split out (BACKLOG Source 46) so the vector-query
// daemon can run this half on the long-lived watcher — and, under hydrated-v1 (the primary path,
// codex #28), the Step-2 projection too (projectVecResults above), so the hook does zero synchronous
// sqlite on its timed path. Client-side hydrateVecResults() survives on the raw-hit path (a raw
// request answered by an attesting daemon — a legacy daemon's raw answer is `skew` since O1 §4) and
// in the in-process fallback. In-process searchVec() below composes the two halves, so its public
// contract is unchanged.
export async function searchVecMatch(db: Database, query: string, model: string, limit: number = 20, deadline?: MonoDeadline): Promise<VecScan> {
  const tableExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'`).get();
  if (!tableExists) return emptyVecScan();

  const embedResult = await getEmbedding(query, model, true, deadline);
  if (!embedResult) return emptyVecScan();

  const embedding = embedResult.embedding;
  return inVec8Snapshot(db, () => {
    // W1: read-path embedding-model consistency gate + dimension check via the SHARED guard
    // (same guard the eval-only precomputed-vector entry runs — the two paths cannot diverge).
    // On a same-dimension model swap this throws VecReadModelMismatchError rather than serving
    // cosine-meaningless results. Cached per (db, model) — the DISTINCT runs at most once per
    // model per process.
    assertQueryVectorCompatible(db, embedResult.model, embedding.length);

    // Guard-defect fix: the caller's Promise.race(vectorTimeout) cannot interrupt the SYNCHRONOUS
    // sqlite-vec MATCH below (bun:sqlite blocks the event loop) and does NOT cancel this promise.
    // If the budget already elapsed during the async embed above, bail here so a timed-out
    // vector leg cannot resume and re-block the hook after it fell back to FTS.
    if (deadline !== undefined && isExpired(deadline)) return emptyVecScan();

    // IMPORTANT: We use a two-step query approach here because sqlite-vec virtual tables
    // hang indefinitely when combined with JOINs in the same query. Do NOT try to
    // "optimize" this by combining into a single query with JOINs - it will break.
    // See: https://github.com/tobi/qmd/pull/23

    // Step 1: Get vector matches from sqlite-vec (no JOINs allowed)
    const matchStmt = db.prepare(`
      SELECT hash_seq, distance
      FROM vectors_vec
      WHERE embedding MATCH ? AND k = ?
    `);
    const wanted = limit * 3;
    let metFault: string | undefined;
    const fast = withVec8Scores(db, embedding, deadline, id => { metFault = id; }, scores => nearestRows(db, embedding, scores, wanted, deadline));
    if (fast === "late") return metFault === undefined ? emptyVecScan() : { ...emptyVecScan(), vectorFaults: 1, firstFault: metFault };
    if (fast) return screenVecHits(fast);
    let k = wanted;
    let scan = screenVecHits(matchStmt.all(embedding, k) as { hash_seq: string; distance: unknown }[]);
    // v0.43.7: rows whose distance is not usable can take the FIRST places of a scan
    // (a -Infinity distance sorts first). A scan that met one rescans deeper until it holds what a healthy scan would
    // give — inside the escalation cap and the caller's deadline. A healthy vault is scanned once, as before.
    // The fault count and the first fault are STICKY across rounds, as in the detailed path: a later round
    // can return other rows (a concurrent repair between two statements) and must not erase what an earlier one met.
    let vectorFaults = Math.max(scan.vectorFaults, metFault === undefined ? 0 : 1);
    let firstFault = scan.firstFault ?? metFault;
    while (vectorFaults > 0 && scan.hits.length < wanted && scan.scanned >= k && k < VEC_ESCALATION_HARD_CAP
      && !(deadline !== undefined && isExpired(deadline))) {
      k = Math.min(k * 3, VEC_ESCALATION_HARD_CAP);
      scan = screenVecHits(matchStmt.all(embedding, k) as { hash_seq: string; distance: unknown }[]);
      vectorFaults = Math.max(vectorFaults, scan.vectorFaults);
      firstFault ??= scan.firstFault;
    }
    return firstFault === undefined ? { ...scan, vectorFaults } : { ...scan, vectorFaults, firstFault };
  });
}

// Step 2 of vector search: hydrate raw {hash_seq, distance} hits into SearchResult[] via indexed
// JOINs, collection/date filtering, and per-doc dedup. Primary-key lookups, but a SYNCHRONOUS sqlite
// read on the caller's event loop: a race timer cannot interrupt it, and a cold first-touch here is
// what produced the late-`ok` daemon-required legs (codex t80 P1 — Path A's root defect). The hook's
// timed path therefore takes DAEMON-SIDE projection (hydrated-v1); this runs client-side only on the
// raw-hit path and in the in-process fallback, never as the hook's bounded primary route.
export function hydrateVecResults(db: Database, vecResults: { hash_seq: string; distance: number }[], limit: number = 20, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }): SearchResult[] {
  if (vecResults.length === 0) return [];

  // Step 2: Get chunk info and document data
  const hashSeqs = vecResults.map(r => r.hash_seq);
  const distanceMap = screenedDistances(vecResults);

  // Build query for document lookup (includes fragment metadata); the filter is the shared eligibility predicate.
  const hits = vecHitJoin(db, hashSeqs);
  const pred = vecPredicateSql({ collectionId, collections, dateRange }, false);
  const docSql = `
    SELECT
      cv.hash || '_' || cv.seq as hash_seq,
      cv.hash,
      cv.pos,
      cv.fragment_type,
      cv.fragment_label,
      'clawmem://' || d.collection || '/' || d.path as filepath,
      d.collection || '/' || d.path as display_path,
      d.title,
      d.modified_at,
      content.doc as body
    ${hits.sql}
    WHERE ${notLegacyArtifactSql("d", "content.doc")}${pred.sql}
  `;
  const params: string[] = [hits.param, ...pred.params];

  const docRows = db.prepare(docSql).all(...params) as {
    hash_seq: string; hash: string; pos: number; filepath: string;
    display_path: string; title: string; body: string; modified_at: string;
    fragment_type: string | null; fragment_label: string | null;
  }[];

  // Combine with distances and dedupe by filepath (keep best-scoring fragment per doc)
  const seen = new Map<string, { row: typeof docRows[0]; bestDist: number }>();
  for (const row of docRows) {
    const distance = distanceOf(distanceMap, row.hash_seq);
    const existing = seen.get(row.filepath);
    if (!existing || distance < existing.bestDist) {
      seen.set(row.filepath, { row, bestDist: distance });
    }
  }

  return Array.from(seen.values())
    .sort((a, b) => a.bestDist - b.bestDist)
    .slice(0, limit)
    .map(({ row, bestDist }) => {
      const collectionName = row.filepath.split('//')[1]?.split('/')[0] || "";
      return {
        filepath: row.filepath,
        displayPath: row.display_path,
        title: row.title,
        hash: row.hash,
        docid: getDocid(row.hash),
        collectionName,
        modifiedAt: row.modified_at || "",
        bodyLength: row.body.length,
        body: row.body,
        context: getContextForFile(db, row.filepath),
        score: 1 - bestDist,  // Cosine similarity = 1 - cosine distance
        source: "vec" as const,
        chunkPos: row.pos,
        fragmentType: row.fragment_type ?? undefined,
        fragmentLabel: row.fragment_label ?? undefined,
      };
    });
}

// ─────────────────────────────────────────────────────────────────────────────
// Projection-complete daemon hydration (codex #28 t83–t88, hydrated-v1)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A vector result as the DAEMON projects it: everything the hook's timed path
 * consumes, with the body itself never leaving the daemon. Every field is
 * computed with the hook's own functions on the same inputs, so a projected
 * candidate is result-equivalent to the body path per CONSUMER:
 *  - `snippets`      → buildContext's extractSnippet(sanitizeSnippet(body),
 *                      presentationQuery, len, chunkPos, intent).snippet
 *  - `rerankText`    → the rerank lane's exact `body.slice(0, 2000)` transmit
 *  - `noise`         → the injection filter's isRetrievedNoise(body)
 *  - `hasBody`       → the `!r.body` truthiness branch
 *  - `gateTokens`    → passesCurrentQueryGate's docGateTokens derivation
 *  - `bodyLength`    → UTF-16 `body.length`, byte-identical to in-process
 *                      hydration (t87 F3: UTF-8 bytes are ONLY the admission
 *                      ceiling, never the projected length)
 */
export type ProjectedVecResult = Omit<SearchResult, "body"> & {
  projected: true;
  /** extractSnippet(...).snippet per requested length (HOT 300 / WARM 150), keyed by length. Empty strings when sanitizeFiltered. */
  snippets: Record<number, string>;
  /** Raw `body.slice(0, rerankTextLen)` — the identical rerank transmit slice, so rerankTextHash and the draw-binding manifests are unchanged. */
  rerankText: string;
  /** isRetrievedNoise(body) — precomputed for the injection noise filter. */
  noise: boolean;
  /** body.length > 0 — drives the hook's `!r.body` truthiness branch. */
  hasBody: boolean;
  /** Deduped docGateTokens(title, body, gateTextLen) for passesCurrentQueryGate (set semantics — dedup is sound for an existential prefix match). */
  gateTokens: string[];
  /** sanitizeSnippet(body) returned the filtered marker — the hook skips the entry exactly as the body path does. */
  sanitizeFiltered: boolean;
};

/** Type guard: a hook candidate that carries the daemon projection instead of a body.
 * ProjectedVecResult is a STRUCTURAL SUBTYPE of SearchResult (body is optional there), so
 * projected results flow through every existing SearchResult signature; the five hook
 * consumer sites branch on this guard (codex #28 t86). */
export function isProjectedVecResult<T extends object>(r: T): r is T & ProjectedVecResult {
  return (r as { projected?: boolean }).projected === true;
}

/** Phase-1 admission refusal (t87 F1): a SELECTED result's stored body exceeds the source ceiling — refused BEFORE any body fetch; the daemon answers `oversized` and the hook falls back to FTS (vector-candidate loss, traced distinctly). */
export class HydratedBodyOversizedError extends Error {
  constructor(public readonly bodyBytes: number, public readonly ceiling: number) {
    super(`stored body is ${bodyBytes} bytes > hydrated source ceiling ${ceiling}`);
    this.name = "HydratedBodyOversizedError";
  }
}

/**
 * The daemon-side projection scan (the shared "hydratedScan" factory of the
 * t84 design — the eval daemon child and the production watcher both serve
 * exactly this). Two phases inside ONE read transaction (consistent WAL
 * snapshot, t85):
 *
 *  PHASE 1 (metadata only, no body materialization): the hydrateVecResults
 *  SELECT with `content.doc` replaced by `length(CAST(content.doc AS BLOB))`
 *  — dedupe by filepath keeping the best-distance fragment, order by
 *  distance, slice to `limit`. A selected row whose body_bytes exceeds
 *  `maxSourceBodyBytes` throws HydratedBodyOversizedError BEFORE its body is
 *  fetched — the genuine finite bound on peak allocation (t87 F1).
 *
 *  PHASE 2 (per-row, one body at a time): fetch ONE body, compute the
 *  projection, release the body before the next fetch. Peak allocation =
 *  one admitted body (≤ ceiling) + the accumulated projected entries.
 *
 * Dedup/order/score/chunkPos mirror hydrateVecResults exactly — locked by
 * the cross-topology equivalence suite.
 */
export function projectVecResults(
  db: Database,
  vecResults: { hash_seq: string; distance: number }[],
  opts: {
    limit: number;
    presentationQuery: string;
    intent?: string;
    snippetLens: readonly number[];
    rerankTextLen: number;
    gateTextLen: number;
    maxSourceBodyBytes: number;
    collectionId?: number;
    collections?: string[];
    dateRange?: { start: string; end: string };
  }
): ProjectedVecResult[] {
  if (vecResults.length === 0) return [];

  const hashSeqs = vecResults.map(r => r.hash_seq);
  const distanceMap = screenedDistances(vecResults);

  const run = db.transaction(() => {
    // PHASE 1 — metadata + byte length only; content.doc is NEVER selected here.
    const hits = vecHitJoin(db, hashSeqs);
    const pred = vecPredicateSql({ collectionId: opts.collectionId, collections: opts.collections, dateRange: opts.dateRange }, false);
    const docSql = `
      SELECT
        cv.hash || '_' || cv.seq as hash_seq,
        cv.hash,
        cv.pos,
        cv.fragment_type,
        cv.fragment_label,
        'clawmem://' || d.collection || '/' || d.path as filepath,
        d.collection || '/' || d.path as display_path,
        d.title,
        d.modified_at,
        length(CAST(content.doc AS BLOB)) as body_bytes
      ${hits.sql}
      WHERE ${notLegacyArtifactSql("d", "content.doc")}${pred.sql}
    `;
    const params: string[] = [hits.param, ...pred.params];
    const docRows = db.prepare(docSql).all(...params) as {
      hash_seq: string; hash: string; pos: number; filepath: string;
      display_path: string; title: string; modified_at: string;
      fragment_type: string | null; fragment_label: string | null;
      body_bytes: number;
    }[];

    // Dedup by filepath keeping the best-scoring fragment — hydrateVecResults' exact rule.
    const seen = new Map<string, { row: typeof docRows[0]; bestDist: number }>();
    for (const row of docRows) {
      const distance = distanceOf(distanceMap, row.hash_seq);
      const existing = seen.get(row.filepath);
      if (!existing || distance < existing.bestDist) {
        seen.set(row.filepath, { row, bestDist: distance });
      }
    }
    const selected = Array.from(seen.values())
      .sort((a, b) => a.bestDist - b.bestDist)
      .slice(0, opts.limit);

    // Admission ceiling BEFORE any body fetch (t87 F1).
    for (const { row } of selected) {
      if (row.body_bytes > opts.maxSourceBodyBytes) {
        throw new HydratedBodyOversizedError(row.body_bytes, opts.maxSourceBodyBytes);
      }
    }

    // PHASE 2 — one body at a time; the body dies before the next fetch.
    const bodyStmt = db.prepare(`SELECT doc FROM content WHERE hash = ?`);
    return selected.map(({ row, bestDist }) => {
      const body = (bodyStmt.get(row.hash) as { doc: string } | null)?.doc ?? "";
      const collectionName = row.filepath.split('//')[1]?.split('/')[0] || "";
      const sanitized = sanitizeSnippet(body);
      const sanitizeFiltered = sanitized === "[content filtered for security]";
      const snippets: Record<number, string> = {};
      for (const len of opts.snippetLens) {
        snippets[len] = sanitizeFiltered ? "" : extractSnippet(sanitized, opts.presentationQuery, len, row.pos, opts.intent).snippet;
      }
      return {
        projected: true as const,
        filepath: row.filepath,
        displayPath: row.display_path,
        title: row.title,
        hash: row.hash,
        docid: getDocid(row.hash),
        collectionName,
        modifiedAt: row.modified_at || "",
        bodyLength: body.length,  // UTF-16 code units — byte-identical to hydrateVecResults (t87 F3)
        context: getContextForFile(db, row.filepath),
        score: 1 - bestDist,
        source: "vec" as const,
        chunkPos: row.pos,
        fragmentType: row.fragment_type ?? undefined,
        fragmentLabel: row.fragment_label ?? undefined,
        snippets,
        rerankText: body.slice(0, opts.rerankTextLen),
        noise: isRetrievedNoise(body),
        hasBody: body.length > 0,
        gateTokens: docGateTokens(row.title, body, opts.gateTextLen),
        sanitizeFiltered,
      };
    });
  });
  return run() as ProjectedVecResult[];
}

// In-process vector search — Step 1 (MATCH) + Step 2 (hydrate) composed. Public contract unchanged;
// the daemon-backed hook path (context-surfacing) instead receives DAEMON-SIDE projected results
// (hydrated-v1: the scan AND a hydrateVecResults-equivalent projection both run in the daemon),
// falling back to client-side hydrateVecResults only on the raw-hit path — so neither the
// blocking MATCH nor, under hydrated-v1, the hydration ever runs on the hook's event loop.
//
// v0.43.7 (82.2 D4): `searchVecWithFaults` is the form every route under `src/` calls — it
// returns the results WITH the count of stored vectors the scan skipped as unusable, so the route can say so.
// `searchVec` keeps its list return for callers outside this tree; it drops the count (the once-per-process warning
// still prints), and the call-site census refuses a caller of it under `src/`.
//
// A FILTERED call (effectiveFilter) runs the exact filtered core through searchVecDetailed and carries
// why its leg is degraded, if it is; an UNFILTERED call is the two halves above, unchanged.
export interface VecSearchResult {
  results: SearchResult[];
  /** Stored vectors this scan met whose returned distance was not usable — dropped, never scored. */
  vectorFaults: number;
  firstFault?: string;
  /** Set only on a FILTERED call whose leg is degraded: the core's reason (`deadline`, `round-cap`, `vec-capability`,
   *  or `vector-fault` when faults are the only cause). An unfiltered call reports faults through `vectorFaults` alone. */
  degradedReason?: VecDegradedReason;
  /** INTERNAL, never a reply field: the bad stored vectors of the vault's recorded health verdict
   *  (0 when there is none). The adapters mark the leg `vector-fault` when it is above 0. */
  healthFaults?: number;
}

export async function searchVecWithFaults(db: Database, query: string, model: string, limit: number = 20, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, deadline?: MonoDeadline): Promise<VecSearchResult> {
  const found = await searchVecWithFaultsInner(db, query, model, limit, collectionId, collections, dateRange, deadline);
  const healthFaults = healthFaultsFor(db);
  return healthFaults > 0 ? { ...found, healthFaults } : found;   // absent when 0: a healthy vault's result is unchanged
}

async function searchVecWithFaultsInner(db: Database, query: string, model: string, limit: number, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, deadline?: MonoDeadline): Promise<VecSearchResult> {
  if (effectiveFilter({ collectionId, collections, dateRange })) {
    const det = await searchVecDetailed(db, query, model, limit, { collectionId, collections, dateRange, deadline });
    return {
      results: det.results,
      vectorFaults: det.vectorFaults,
      ...(det.firstFault === undefined ? {} : { firstFault: det.firstFault }),
      ...(det.degraded && det.degradedReason ? { degradedReason: det.degradedReason } : {}),
    };
  }
  const scan = await searchVecMatch(db, query, model, limit, deadline);
  const results = hydrateVecResults(db, scan.hits, limit, collectionId, collections, dateRange);
  return scan.firstFault === undefined ? { results, vectorFaults: scan.vectorFaults } : { results, vectorFaults: scan.vectorFaults, firstFault: scan.firstFault };
}

export async function searchVec(db: Database, query: string, model: string, limit: number = 20, collectionId?: number, collections?: string[], dateRange?: { start: string; end: string }, deadline?: MonoDeadline): Promise<SearchResult[]> {
  return (await searchVecWithFaults(db, query, model, limit, collectionId, collections, dateRange, deadline)).results;
}

// =============================================================================
// Detailed vector search — visibility exclusion + escalation (VSEARCH-TRUST-HARDENING (b).1)
// =============================================================================

/**
 * Shared query-vector compatibility guard — model consistency (W1) + dimension-vs-table
 * validation, called by BOTH the production embed path and the eval-only precomputed-vector
 * entry so the two can never diverge (design (e), T4-M4).
 */
function assertQueryVectorCompatible(db: Database, endpointModel: string, dim: number): void {
  assertQueryEmbedModelConsistent(db, endpointModel);
  const tableDim = getVecTableDim(db);
  if (tableDim !== null && tableDim !== dim) throw new VecDimensionMismatchError(tableDim, dim);
}

export interface VecSearchDetailedOpts {
  collectionId?: number;
  collections?: string[];
  excludeCollections?: string[];
  dateRange?: { start: string; end: string };
  /** O1: monotonic deadline — the post-embed guard and every checkpoint of a filtered leg stop at it. */
  deadline?: MonoDeadline;
  /** Override the hard MATCH-depth cap (default 4096): the first round of an unfiltered or
   * exclusion-only leg, and the per-round k of every E round. Primarily for tests. */
  escalationCap?: number;
  /** WHY observation lane (v0.32.0): restrict candidates to `_clawmem` observation documents
   * (path 'observations/%' + observation_type set) inside the eligibility SQL, so `limit` is
   * filled with eligible observations by construction. A positive filter. */
  observationsOnly?: boolean;
}

/** Why a vector leg is marked degraded. The exact filtered search produces `deadline` (a checkpoint found the
 * leg's deadline passed: the result is what was held), `round-cap` (R_MAX rounds without filling
 * `limit`) and `vec-capability` (the loaded sqlite-vec failed the allowlist or the self-check:
 * today's unfiltered-scan path ran instead of the verified one — on EVERY filtered leg that finishes in time, so
 * the result may still be complete; a fallback leg cut by its deadline is marked `deadline`, as in the core).
 * `vector-fault` (v0.43.7): the scan skipped stored vectors whose distance was not usable; it is the reason only
 * when no other one applies, and `vectorFaults` carries the count either way.
 * `excluded-dominant` / `cap-truncation` are no longer produced;
 * they stay for consumers that switch on them. */
export type VecDegradedReason = "excluded-dominant" | "cap-truncation" | "deadline" | "round-cap" | "vec-capability" | "vector-fault";

export interface VecSearchDetailedResult {
  results: SearchResult[];
  degraded: boolean;
  degradedReason?: VecDegradedReason;
  scannedFragments: number;
  excludedDocsSeen: number;
  /** v0.43.7 (82.2 D4): stored vectors this scan met whose returned distance was not usable — dropped, never scored. */
  vectorFaults: number;
  /** The `hash_seq` of the first of them (for the warning and the doctor). */
  firstFault?: string;
  /** KNN rounds the leg ran — set on filtered and exclusion-only legs only. */
  rounds?: number;
  /** E hits that failed hydration inside the leg's own snapshot (an invariant
   * violation, logged once per process) — set on legs that ran an E round. */
  invariantDrops?: number;
  /** INTERNAL, never a reply field: see VecSearchResult.healthFaults. */
  healthFaults?: number;
}

// Hard MATCH-depth cap for exclusion escalation. Exhausting a 60k+ table per query is a
// hot-path perf cliff; past this the result carries an explicit degraded marker instead.
const VEC_ESCALATION_HARD_CAP = 4096;

// Hydration + visibility classification for one escalation round. Include-collections and
// dateRange are SQL predicates (a row failing them was never a candidate); EXCLUSION is
// classified in JS because the excluded-doc count is part of the degraded contract (T5-M2).
function hydrateVecResultsClassified(
  db: Database,
  vecResults: { hash_seq: string; distance: number }[],
  limit: number,
  opts: VecSearchDetailedOpts,
  exclude: Set<string>
): { results: SearchResult[]; allowedDocs: number; excludedDocsSeen: number } {
  if (vecResults.length === 0) return { results: [], allowedDocs: 0, excludedDocsSeen: 0 };

  const hashSeqs = vecResults.map(r => r.hash_seq);
  const distanceMap = screenedDistances(vecResults);
  const hits = vecHitJoin(db, hashSeqs);
  const pred = vecPredicateSql(vecFilterOf(opts), false); // exclusions stay classified in JS below, to be counted
  const docSql = `
    SELECT
      cv.hash || '_' || cv.seq as hash_seq,
      cv.hash,
      cv.pos,
      cv.fragment_type,
      cv.fragment_label,
      d.collection,
      'clawmem://' || d.collection || '/' || d.path as filepath,
      d.collection || '/' || d.path as display_path,
      d.title,
      d.modified_at,
      content.doc as body
    ${hits.sql}
    WHERE ${notLegacyArtifactSql("d", "content.doc")}${pred.sql}
  `;
  const params: string[] = [hits.param, ...pred.params];

  const docRows = db.prepare(docSql).all(...params) as {
    hash_seq: string; hash: string; pos: number; collection: string; filepath: string;
    display_path: string; title: string; body: string; modified_at: string;
    fragment_type: string | null; fragment_label: string | null;
  }[];

  const excludedDocs = new Set<string>();
  const seen = new Map<string, { row: typeof docRows[0]; bestDist: number }>();
  for (const row of docRows) {
    if (exclude.has(row.collection)) {
      excludedDocs.add(row.filepath);
      continue;
    }
    const distance = distanceOf(distanceMap, row.hash_seq);
    const existing = seen.get(row.filepath);
    if (!existing || distance < existing.bestDist) {
      seen.set(row.filepath, { row, bestDist: distance });
    }
  }

  const results = Array.from(seen.values())
    .sort((a, b) => a.bestDist - b.bestDist)
    .slice(0, limit)
    .map(({ row, bestDist }) => ({
      filepath: row.filepath,
      displayPath: row.display_path,
      title: row.title,
      hash: row.hash,
      docid: getDocid(row.hash),
      collectionName: row.collection,
      modifiedAt: row.modified_at || "",
      bodyLength: row.body.length,
      body: row.body,
      context: getContextForFile(db, row.filepath),
      score: 1 - bestDist,
      source: "vec" as const,
      chunkPos: row.pos,
      fragmentType: row.fragment_type ?? undefined,
      fragmentLabel: row.fragment_label ?? undefined,
    }));

  return { results, allowedDocs: seen.size, excludedDocsSeen: excludedDocs.size };
}

/**
 * Today's detailed vector search, unchanged: one MATCH at limit*3, and the ×3 escalation loop
 * when an exclusion or `observationsOnly` is set. It stays in use for UNFILTERED calls (one round,
 * byte-identical) and as "today's path" when the loaded sqlite-vec fails the E capability
 * gate. For that caller only (it passes `phase`) it adds the after-MATCH deadline checkpoint: `cut`
 * reports a leg stopped there, holding the previous round's documents.
 */
function legacyVecDetailed(
  db: Database,
  queryVec: { embedding: Float32Array },
  limit: number,
  opts: VecSearchDetailedOpts,
  tableRows: number,
  phase?: (p: string) => void, // the capability fallback's checkpoints; unfiltered calls pass none
  fast: { rows?: { hash_seq: string; distance: number }[] | null; metFault?: string } = {}, // what the fast route found: the first round's rows, or the fault it gave up at (unfiltered calls only)
): { result: VecSearchDetailedResult; rounds: number; cut: boolean } {
  const exclude = new Set(opts.excludeCollections ?? []);
  const hardCap = opts.escalationCap ?? VEC_ESCALATION_HARD_CAP;
  const effectiveCap = Math.min(hardCap, tableRows);

  const matchStmt = db.prepare(`SELECT hash_seq, distance FROM vectors_vec WHERE embedding MATCH ? AND k = ?`);

  let k = Math.min(limit * 3, effectiveCap);
  let scan = emptyVecScan();
  let vectorFaults = fast.metFault === undefined ? 0 : 1;
  let firstFault = fast.metFault;
  let classified: ReturnType<typeof hydrateVecResultsClassified> = { results: [], allowedDocs: 0, excludedDocsSeen: 0 };
  let rounds = 0;
  let cut = false;

  // Escalation loop (filtering callers only): grow MATCH depth x3 until `limit` allowed
  // DOCUMENTS (post-dedup) hydrate, the effective cap is hit, or the deadline passes.
  // `observationsOnly` filters in the hydration SQL exactly like a collection exclusion does,
  // so it engages the same escalation — otherwise nearer non-observation internals could
  // starve the observation lane out of its first limit*3 raw candidates. Without any
  // filtering this runs exactly once at limit*3 — today's semantics.
  //
  // v0.43.7 (82.2 D4): a row whose returned distance is not usable is dropped by the screen and counted. Such rows
  // can take the FIRST places of a scan (a -Infinity distance sorts first), so a scan that met one refills like a
  // filtering one — inside the same cap and deadline. The count is sticky across rounds; exhaustion is decided on
  // the UNFILTERED row count.
  const filteringActive = exclude.size > 0 || !!opts.observationsOnly;
  for (;;) {
    scan = screenVecHits(rounds === 0 && fast.rows ? fast.rows : matchStmt.all(queryVec.embedding, k) as { hash_seq: string; distance: unknown }[]);
    vectorFaults = Math.max(vectorFaults, scan.vectorFaults);
    firstFault ??= scan.firstFault;
    rounds++;
    phase?.(`match:${rounds}`);
    // The deadline on the capability fallback: one that passed by this MATCH leaves its hits unhydrated; what is
    // held is the previous round's documents. Only the fallback passes `phase`, so unfiltered calls are unchanged.
    // The faults this MATCH met are counted before the cut: the scan met them whether or not its hits are used.
    if (phase && opts.deadline !== undefined && isExpired(opts.deadline)) { cut = true; break; }
    classified = hydrateVecResultsClassified(db, scan.hits, limit, opts, exclude);
    phase?.(`hydrate:${rounds}`);
    const done =
      !(filteringActive || vectorFaults > 0) ||
      classified.allowedDocs >= limit ||
      k >= effectiveCap ||
      scan.scanned < k || // MATCH returned fewer than requested: table exhausted below k
      (opts.deadline !== undefined && isExpired(opts.deadline));
    if (done) break;
    k = Math.min(k * 3, effectiveCap);
  }

  // Degraded contract (T4-M1 + T5-M2): only the HARD cap preventing an exhaustive scan
  // counts — scanning the whole (sub-cap) table is ordinary corpus exhaustion, no marker.
  const scannedFragments = scan.scanned; // the last MATCH's rows, hydrated or cut (as the E core counts them)
  let degraded = false;
  let degradedReason: VecSearchDetailedResult["degradedReason"];
  const underfilled = classified.allowedDocs < limit;
  const hardCapPreventedExhaustion = tableRows > hardCap && k >= hardCap;
  if (filteringActive && underfilled && hardCapPreventedExhaustion) {
    degraded = true;
    degradedReason = classified.excludedDocsSeen >= (limit - classified.allowedDocs)
      ? "excluded-dominant"
      : "cap-truncation";
  }
  if (vectorFaults > 0) {
    degraded = true;
    degradedReason ??= "vector-fault";
  }

  return {
    result: {
      results: classified.results,
      degraded,
      degradedReason,
      scannedFragments,
      excludedDocsSeen: classified.excludedDocsSeen,
      vectorFaults,
      ...(firstFault === undefined ? {} : { firstFault }),
    },
    rounds,
    cut,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Exact filtered vector search: the eligible-id prefilter (option E)
// ─────────────────────────────────────────────────────────────────────────────

/** Hard cap on KNN rounds per leg, counting the global first round of an exclusion-only leg. */
export const VEC_R_MAX = 8;

/** The first E round's size: a positive leg asks for at least VEC_K1_PER_DOC fragments per
 * requested document, and on a small E for limit·⌈VEC_K1_BUDGET / |E|⌉, so the KNN's k·|E| work stays bounded while
 * crowded small sets rarely need a second scan of E. The exclusion-only fallback's first E round asks for limit×3.
 * Later rounds ask for min(cap, |E|). k₁ moves cost between rounds; it never changes a completed
 * leg's result. The constants were calibrated on one vault and one machine. */
export const VEC_K1_PER_DOC = 6;
export const VEC_K1_BUDGET = 2 ** 18;

export function vecFirstRoundK(mode: "positive" | "exclusion-only", limit: number, eSize: number, roundCap: number): number {
  const want = mode === "positive"
    ? limit * Math.max(VEC_K1_PER_DOC, Math.ceil(VEC_K1_BUDGET / Math.max(1, eSize)))
    : limit * 3;
  return Math.min(want, eSize, roundCap);
}

/** The sqlite-vec builds that passed the pin tests. A newer build joins this list and package.json's
 * range together, after the pin tests pass on it (release checklist). */
export const VEC_E_ALLOWLIST: readonly string[] = ["v0.1.7-alpha.2", "v0.1.9"];

export type VecCapability = { ok: boolean; version: string | null; reason?: string };

let vecCapabilityVerdict: VecCapability | null = null;
let vecCapabilityWarned = false;
let vecInvariantWarned = false;
let vecAbsentWarned = false;
let vecPhaseTestHook: ((phase: string) => void) | null = null;
let vecFirstRoundKTestOverride: typeof vecFirstRoundK | null = null;

/** Test seam: run the core under another first-round policy (e.g. limit*3 / min(cap, |E|))
 * to check that completed legs agree and degraded legs return prefixes. `null` restores vecFirstRoundK. */
export function setVecFirstRoundKForTests(fn: typeof vecFirstRoundK | null): void {
  vecFirstRoundKTestOverride = fn;
}

/** In-memory self-check of E's query shape on the loaded build: four rows; the `json_each`
 * form must return the exact top-k of its id set, and a one-id list exactly one row. A list that names an id
 * without a vector must return no rows or the right ones, never a part of them: the core repairs only the
 * empty answer. */
function vecSelfCheck(): boolean {
  const m = openDatabase(":memory:");
  try {
    loadVecExtension(m);
    m.exec(`CREATE VIRTUAL TABLE selfcheck USING vec0(hash_seq TEXT PRIMARY KEY, embedding float[2] distance_metric=cosine)`);
    const ins = m.prepare(`INSERT INTO selfcheck (hash_seq, embedding) VALUES (?, ?)`);
    const points: [string, number][] = [["a_0", 0], ["b_0", 0.3], ["c_0", 0.6], ["d_0", 0.9]];
    for (const [id, angle] of points) ins.run(id, new Float32Array([Math.cos(angle), Math.sin(angle)]));
    const knn = m.prepare(`SELECT hash_seq FROM selfcheck WHERE embedding MATCH ? AND k = ? AND hash_seq IN (SELECT value FROM json_each(?))`);
    const q = new Float32Array([1, 0]);
    const topTwo = (knn.all(q, 2, JSON.stringify(["d_0", "b_0", "c_0"])) as { hash_seq: string }[]).map(r => r.hash_seq);
    const one = (knn.all(q, 4, JSON.stringify(["c_0"])) as { hash_seq: string }[]).map(r => r.hash_seq);
    const allOrNothing = [["x_0", "c_0", "b_0"], ["c_0", "x_0", "b_0"], ["c_0", "b_0", "x_0"]].every(ids => {
      const got = (knn.all(q, 4, JSON.stringify(ids)) as { hash_seq: string }[]).map(r => r.hash_seq).join(",");
      return got === "" || got === "b_0,c_0";
    });
    return topTwo.join(",") === "b_0,c_0" && one.join(",") === "c_0" && allOrNothing;
  } finally {
    m.close();
  }
}

/**
 * The runtime guard, evaluated at store open (createStore) and memoized for the process: every
 * connection in a process loads the same sqlite-vec file. E runs only when the vault connection's
 * `vec_version()` is on VEC_E_ALLOWLIST AND the in-memory self-check passes; otherwise every
 * filtered leg takes today's path, marked `vec-capability`. TEST-ONLY seams: CLAWMEM_TEST_VEC_VERSION
 * (a pretend version) and CLAWMEM_TEST_VEC_SELFCHECK_FAIL=1, re-read after resetVecCapabilityForTests().
 */
export function vecCapability(db: Database): VecCapability {
  if (vecCapabilityVerdict) return vecCapabilityVerdict;
  let verdict: VecCapability;
  try {
    const version = process.env.CLAWMEM_TEST_VEC_VERSION
      || (db.prepare(`SELECT vec_version() AS v`).get() as { v: string }).v;
    if (!VEC_E_ALLOWLIST.includes(version)) {
      verdict = { ok: false, version, reason: `sqlite-vec ${version} is not on the filtered-search allowlist (${VEC_E_ALLOWLIST.join(", ")})` };
    } else if (process.env.CLAWMEM_TEST_VEC_SELFCHECK_FAIL === "1" || !vecSelfCheck()) {
      verdict = { ok: false, version, reason: `sqlite-vec ${version} failed the filtered-search self-check` };
    } else {
      verdict = { ok: true, version };
    }
  } catch (e) {
    verdict = { ok: false, version: null, reason: `the filtered-search self-check could not run: ${(e as Error).message}` };
  }
  vecCapabilityVerdict = verdict;
  return verdict;
}

/** TEST-ONLY: forget the memoized capability verdict and the one-time warnings of the filtered search. */
export function resetVecCapabilityForTests(): void {
  vecCapabilityVerdict = null;
  vecCapabilityWarned = false;
  vecAbsentWarned = false;
}

function warnOnceVecCapability(cap: VecCapability): void {
  if (vecCapabilityWarned) return;
  vecCapabilityWarned = true;
  console.error(`[clawmem] filtered vector search falls back to the unfiltered scan and can return fewer results than asked (degraded: vec-capability): ${cap.reason ?? "capability check failed"}`);
}

/**
 * TEST-ONLY phase seams. A hook set here runs at every checkpoint phase (a test's
 * concurrent commit); CLAWMEM_TEST_VEC_PHASE=<phase> with CLAWMEM_TEST_VEC_PHASE_DELAY_MS=<ms>
 * busy-waits at one phase so a deadline test lands expiry exactly there. Phases: `eligibility`
 * (after E and the first id list are built, again when ids without a vector left it), `absent-ids` (after a MATCH that returned nothing, before its ids are
 * checked), `absent-dropped` (after the ids without a vector left E), `match:<n>` (after round n's MATCH), `hydrate:<n>`
 * (after round n's hydration), `final` (inside the final hydration). Both are no-ops unless set.
 */
export function setVecPhaseHookForTests(hook: ((phase: string) => void) | null): void {
  vecPhaseTestHook = hook;
}

function vecPhase(phase: string): void {
  if (vecPhaseTestHook) vecPhaseTestHook(phase);
  if (process.env.CLAWMEM_TEST_VEC_PHASE !== phase) return;
  const ms = Number(process.env.CLAWMEM_TEST_VEC_PHASE_DELAY_MS);
  if (!Number.isFinite(ms) || ms <= 0) return;
  const until = deadlineAfter(monoNow(), duration(ms));
  while (!isExpired(until)) { /* synchronous — models a slow phase; no timer can fire */ }
}

/** "<hash>_<seq>" → hash. `seq` is an integer, so the last underscore separates them. */
function vecHashOf(hashSeq: string): string {
  return hashSeq.slice(0, hashSeq.lastIndexOf("_"));
}

type VecERow = {
  hash_seq: string; hash: string; seq: number; pos: number;
  fragment_type: string | null; fragment_label: string | null;
  collection: string; filepath: string; display_path: string; title: string; modified_at: string;
};

/** E: the eligible ids, grouped by content hash so a round can drop every id of a hash at once.
 * DISTINCT: a hash with several eligible documents (aliases) lists each fragment once. */
function vecEligibleSet(db: Database, opts: VecSearchDetailedOpts): Map<string, number[]> {
  const pred = vecPredicateSql(vecFilterOf(opts), true);
  const rows = db.prepare(`
    SELECT DISTINCT cv.hash AS hash, cv.seq AS seq
    FROM content_vectors cv
    ${VEC_DOC_JOIN_SQL}
    WHERE ${notLegacyArtifactSql("d", "content.doc")}${pred.sql}
  `).all(...pred.params) as { hash: string; seq: number }[];
  const byHash = new Map<string, number[]>();
  for (const r of rows) {
    const seqs = byHash.get(r.hash);
    if (seqs) seqs.push(r.seq); else byHash.set(r.hash, [r.seq]);
  }
  return byHash;
}

/** E as vec0 rowids: what the fast route asks for when a filter turns out to be narrow. */
function vecEligibleRowids(db: Database, opts: VecSearchDetailedOpts): number[] {
  const pred = vecPredicateSql(vecFilterOf(opts), true);
  return (db.prepare(`
    SELECT r.rowid AS rowid FROM (
      SELECT DISTINCT cv.hash AS hash, cv.seq AS seq
      FROM content_vectors cv
      ${VEC_DOC_JOIN_SQL}
      WHERE ${notLegacyArtifactSql("d", "content.doc")}${pred.sql}
    ) e CROSS JOIN vectors_vec_rowids r ON r.id = e.hash || '_' || e.seq
  `).all(...pred.params) as { rowid: number }[]).map(r => r.rowid);
}

/** One E round's hydration, metadata only (bodies come once, for the kept documents): the hits'
 * fragments joined to their documents under the SAME predicate as E, in the leg's snapshot. */
function hydrateVecERound(db: Database, hits: { hash_seq: string }[], opts: VecSearchDetailedOpts): VecERow[] {
  if (hits.length === 0) return [];
  const pred = vecPredicateSql(vecFilterOf(opts), true);
  const join = vecHitJoin(db, hits.map(h => h.hash_seq));
  return db.prepare(`
    SELECT
      cv.hash || '_' || cv.seq AS hash_seq,
      cv.hash, cv.seq, cv.pos, cv.fragment_type, cv.fragment_label,
      d.collection,
      'clawmem://' || d.collection || '/' || d.path AS filepath,
      d.collection || '/' || d.path AS display_path,
      d.title,
      d.modified_at
    ${join.sql}
    WHERE ${notLegacyArtifactSql("d", "content.doc")}${pred.sql}
  `).all(join.param, ...pred.params) as VecERow[];
}

/**
 * The core for filtered and exclusion-only legs, inside ONE read transaction so E,
 * every KNN round and every hydration see one snapshot:
 *  - positive filter (collections, collectionId, dateRange, observationsOnly; exclusions may ride
 *    along): E from round 1, k = vecFirstRoundK (limit · max(6, ⌈2¹⁸/|E|⌉), at most |E| and cap), then
 *    min(cap, |E|);
 *  - exclusion only: round 1 is today's global MATCH + classified hydration — filled or exhausted,
 *    it returns today's result unchanged; underfilled, E over the exclusion's eligible set
 *    (minus the hash of every document round 1 hydrated) replaces today's ×3 escalation, its first E round at
 *    min(limit*3, |E|, cap), then min(cap, |E|).
 * Each E round keeps a document's best fragment (ties: lowest seq among the returned hits), adds new
 * documents by (distance, filepath), then drops every id of every hash it hit. Stops when `limit` is
 * held, E is exhausted, or VEC_R_MAX rounds ran (`round-cap`). Deadline checkpoints after
 * eligibility, after each MATCH, between rounds and after the final hydration return what is held,
 * marked `deadline`.
 */
function vecSearchCore(
  db: Database,
  queryVec: { embedding: Float32Array; endpointModel: string },
  limit: number,
  opts: VecSearchDetailedOpts,
  mode: "positive" | "exclusion-only"
): VecSearchDetailedResult {
  const deadline = opts.deadline;
  const expired = (): boolean => deadline !== undefined && isExpired(deadline);
  const roundCap = Math.min(opts.escalationCap ?? VEC_ESCALATION_HARD_CAP, VEC_ESCALATION_HARD_CAP);
  const knnStmt = db.prepare(`SELECT hash_seq, distance FROM vectors_vec WHERE embedding MATCH ? AND k = ? AND hash_seq IN (SELECT value FROM json_each(?))`);

  const leg = db.transaction((): VecSearchDetailedResult => {
    // Nothing has been read inside the transaction at this seam, so a commit made here (a concurrent writer in the
    // tests) lands before the leg's snapshot. The compatibility reads and the count below then see exactly the table
    // every round sees: round 1's "whole table seen" test cannot act on a stale count.
    vecPhase("begin");
    assertQueryVectorCompatible(db, queryVec.endpointModel, queryVec.embedding.length);
    const nothing: VecSearchDetailedResult = { results: [], degraded: false, scannedFragments: 0, excludedDocsSeen: 0, vectorFaults: 0 };
    if (limit <= 0) return nothing;
    let rounds = 0;
    let scanned = 0;
    let invariantDrops = 0;
    // v0.43.7 inside the core: every MATCH's rows pass screenVecHits. A faulted row is dropped and counted,
    // and its id leaves E alone (its document's best usable fragment is not known from it), so no round asks for it
    // again. Rounds query disjoint ids, so the counts ADD (the global rescans of legacyVecDetailed take the max).
    let vectorFaults = 0;
    let firstFault: string | undefined;
    const countFaults = (scan: VecScan): void => {
      vectorFaults += scan.vectorFaults;
      firstFault ??= scan.firstFault;
    };
    /** A fault the fast route gave up at. The rounds that follow usually meet it again and count it; when they do not, it still counts. */
    let metFault: string | undefined;
    const faultFields = (): { vectorFaults: number; firstFault?: string } => {
      const first = firstFault ?? metFault;
      return first === undefined ? { vectorFaults } : { vectorFaults: Math.max(vectorFaults, 1), firstFault: first };
    };
    /** Screen one MATCH's rows; also name every faulted id (VecScan names only the first). */
    const screenRound = (rows: { hash_seq: string; distance: unknown }[]): { scan: VecScan; faulted: string[] } => {
      const scan = screenVecHits(rows);
      countFaults(scan);
      if (scan.vectorFaults === 0) return { scan, faulted: [] };
      const usable = new Set(scan.hits.map(h => h.hash_seq));
      return { scan, faulted: rows.filter(r => !usable.has(r.hash_seq)).map(r => r.hash_seq) };
    };
    /** Drop from E every id that has no vector row. True when there was one. */
    const dropAbsentIds = (idsJson: string): boolean => {
      const absent = new Set((db.prepare(`
        SELECT j.value AS id FROM json_each(?) j
        WHERE NOT EXISTS (SELECT 1 FROM main.vectors_vec_rowids r WHERE r.id = j.value)
      `).all(idsJson) as { id: string }[]).map(r => r.id));
      if (absent.size === 0) return false;
      if (!vecAbsentWarned) {
        vecAbsentWarned = true;
        console.error(`[clawmem] filtered vector search skipped ${absent.size} fragment(s) that have no stored vector; \`clawmem doctor\` counts them, \`clawmem embed --force\` rebuilds them`);
      }
      for (const [hash, seqs] of byHash) {
        const kept = seqs.filter(seq => !absent.has(`${hash}_${seq}`));
        if (kept.length > 0) byHash.set(hash, kept); else byHash.delete(hash);
      }
      return true;
    };
    /** Drop ONE id from E: `hash`'s other fragments stay eligible. */
    const dropId = (hashSeq: string): void => {
      const cut = hashSeq.lastIndexOf("_");
      const hash = hashSeq.slice(0, cut);
      const seq = Number(hashSeq.slice(cut + 1));
      const seqs = byHash.get(hash);
      if (!seqs) return;
      const kept = seqs.filter(x => x !== seq);
      if (kept.length > 0) byHash.set(hash, kept); else byHash.delete(hash);
    };
    let excludedDocsSeen = 0;
    let prefix: SearchResult[] = [];             // exclusion-only round 1's documents, today's order
    const held: { row: VecERow; dist: number }[] = []; // E documents, bodies fetched at the end
    const heldPaths = new Set<string>();
    let byHash: Map<string, number[]>;

    const finish = (reason?: VecDegradedReason): VecSearchDetailedResult => {
      vecPhase("final");
      const bodyStmt = db.prepare(`SELECT doc FROM content WHERE hash = ?`);
      const eResults: SearchResult[] = held.map(({ row, dist }) => {
        const body = (bodyStmt.get(row.hash) as { doc: string } | null)?.doc ?? "";
        return {
          filepath: row.filepath,
          displayPath: row.display_path,
          title: row.title,
          hash: row.hash,
          docid: getDocid(row.hash),
          collectionName: row.collection,
          modifiedAt: row.modified_at || "",
          bodyLength: body.length,
          body,
          context: getContextForFile(db, row.filepath),
          score: 1 - dist,
          source: "vec" as const,
          chunkPos: row.pos,
          fragmentType: row.fragment_type ?? undefined,
          fragmentLabel: row.fragment_label ?? undefined,
        };
      });
      // After the final hydration: a leg that finished late is marked, its documents kept. A leg that met
      // faults is marked `vector-fault` when no other reason applies; `vectorFaults` carries the count either way.
      const degradedReason = reason ?? (expired() ? "deadline" : faultFields().vectorFaults > 0 ? "vector-fault" : undefined);
      return {
        results: [...prefix, ...eResults].slice(0, limit),
        degraded: degradedReason !== undefined,
        degradedReason,
        scannedFragments: scanned,
        excludedDocsSeen,
        rounds,
        invariantDrops,
        ...faultFields(),
      };
    };

    // On a large vault the derived 8-bit tables answer both modes: the nearest documents that pass, each by its best
    // fragment, exactly as the rounds below would hold them. Null: the rounds run, in this same snapshot.
    const fast: FilteredWalk<VecERow> | "late" | null = opts.escalationCap === undefined && vec8TablesExist(db)
      ? withVec8Scores(db, queryVec.embedding, deadline, id => { metFault = id; }, scores => nearestDocumentsIn(db, queryVec.embedding, scores, limit,
        hits => hydrateVecERound(db, hits, opts), () => vecEligibleRowids(db, opts), deadline))
      : null;
    if (fast === "late") return finish("deadline");
    if (fast) {
      held.push(...fast.documents);
      rounds = fast.rounds;
      scanned = fast.walked;
      return finish(fast.late ? "deadline" : undefined);
    }
    const tableRows = (db.prepare(`SELECT count(*) as c FROM vectors_vec`).get() as { c: number }).c;
    if (tableRows === 0) return nothing;

    if (mode === "exclusion-only") {
      const exclude = new Set(opts.excludeCollections ?? []);
      const effectiveCap = Math.min(opts.escalationCap ?? VEC_ESCALATION_HARD_CAP, tableRows);
      const k = Math.min(limit * 3, effectiveCap);
      const { scan: scan1, faulted: faulted1 } = screenRound(db.prepare(`SELECT hash_seq, distance FROM vectors_vec WHERE embedding MATCH ? AND k = ?`)
        .all(queryVec.embedding, k) as { hash_seq: string; distance: unknown }[]);
      vecPhase("match:1");
      // After the MATCH, before hydration. Reachable only with a deadline: calls without one keep today's
      // result field for field.
      if (expired()) { rounds = 1; scanned = scan1.scanned; return finish("deadline"); }
      const classified = hydrateVecResultsClassified(db, scan1.hits, limit, opts, exclude);
      vecPhase("hydrate:1");
      // Filled, or the whole table seen: today's result, field for field; a leg that got here after its
      // deadline keeps those documents, marked `deadline` like every other late leg. A round 1 that met faults
      // and is neither filled nor exhausted continues in E, like any other underfilled round 1.
      if (classified.allowedDocs >= limit || scan1.scanned < k || k >= tableRows) {
        if (expired()) return { results: classified.results, degraded: true, degradedReason: "deadline", scannedFragments: scan1.scanned, excludedDocsSeen: classified.excludedDocsSeen, rounds: 1, invariantDrops: 0, ...faultFields() };
        if (faultFields().vectorFaults > 0) return { results: classified.results, degraded: true, degradedReason: "vector-fault", scannedFragments: scan1.scanned, excludedDocsSeen: classified.excludedDocsSeen, ...faultFields() };
        return { results: classified.results, degraded: false, degradedReason: undefined, scannedFragments: scan1.scanned, excludedDocsSeen: classified.excludedDocsSeen, vectorFaults: 0 };
      }
      rounds = 1;
      scanned = scan1.scanned;
      excludedDocsSeen = classified.excludedDocsSeen;
      prefix = classified.results;
      for (const r of prefix) heldPaths.add(r.filepath);
      if (expired()) return finish("deadline");
      // Round 1's documents are an exact prefix of the allowed ranking (any allowed vector it missed
      // is at least as far as its k-th hit); E continues after them.
      byHash = vecEligibleSet(db, opts);
      // Remove only the hashes whose documents HYDRATED in round 1 (all held, since round 1 underfilled). A raw hit
      // that did not hydrate — an orphan vector row with no fragment metadata — must not remove its hash: the
      // document's other, usable fragments stay eligible.
      for (const r of prefix) byHash.delete(r.hash);
      for (const id of faulted1) dropId(id);
    } else {
      byHash = vecEligibleSet(db, opts);
    }
    if (byHash.size === 0) return finish(); // E empty (or wholly seen by round 1): no MATCH issued

    let firstERound = true; // the first E round's k comes from vecFirstRoundK, on both paths
    let eligibilityChecked = false;
    for (;;) {
      if (rounds >= VEC_R_MAX) return finish("round-cap");
      const ids: string[] = [];
      for (const [hash, seqs] of byHash) for (const seq of seqs) ids.push(`${hash}_${seq}`);
      const idsJson = JSON.stringify(ids);
      if (!eligibilityChecked) {
        // Checkpoint after eligibility + the first id list, on BOTH paths.
        eligibilityChecked = true;
        vecPhase("eligibility");
      }
      if (expired()) return finish("deadline"); // before every MATCH, with the list built
      const k = firstERound
        ? (vecFirstRoundKTestOverride ?? vecFirstRoundK)(mode, limit, ids.length, roundCap)
        : Math.min(roundCap, ids.length);
      const { scan, faulted } = screenRound(knnStmt.all(queryVec.embedding, k, idsJson) as { hash_seq: string; distance: unknown }[]);
      // sqlite-vec answers with NO rows when the id list names one that has no vector. A fragment can lose its vector
      // (doctor's "metadata row(s) missing a vector"), and E comes from the metadata. So an empty answer is checked:
      // the absent ids leave E and the same round is asked again. A healthy vault never pays for the check.
      if (scan.scanned === 0) {
        vecPhase("absent-ids");
        if (expired()) return finish("deadline");
        if (dropAbsentIds(idsJson)) {
          vecPhase("absent-dropped");
          if (byHash.size === 0) return finish();
          eligibilityChecked = false; // a new first list: its checkpoint runs again
          continue;
        }
      }
      const hits = scan.hits;
      rounds++;
      scanned += scan.scanned;
      vecPhase(`match:${rounds}`);
      if (expired()) return finish("deadline");

      const rows = hydrateVecERound(db, hits, opts);
      vecPhase(`hydrate:${rounds}`);
      const dist = new Map(hits.map(h => [h.hash_seq, h.distance]));
      const hydratedIds = new Set<string>();
      const best = new Map<string, { row: VecERow; dist: number }>();
      for (const row of rows) {
        hydratedIds.add(row.hash_seq);
        const d = dist.get(row.hash_seq);
        if (d === undefined) continue;
        const cur = best.get(row.filepath);
        if (!cur || d < cur.dist || (d === cur.dist && row.seq < cur.row.seq)) best.set(row.filepath, { row, dist: d });
      }
      const drops = hits.filter(h => !hydratedIds.has(h.hash_seq)).length;
      if (drops > 0) {
        invariantDrops += drops;
        if (!vecInvariantWarned) {
          vecInvariantWarned = true;
          console.error(`[clawmem] filtered vector search: ${drops} eligible hit(s) failed hydration inside the leg's own snapshot (invariant violation; counted in invariantDrops, not retried)`);
        }
      }
      const fresh = [...best.values()]
        .filter(b => !heldPaths.has(b.row.filepath))
        .sort((a, b) => a.dist - b.dist || (a.row.filepath < b.row.filepath ? -1 : a.row.filepath > b.row.filepath ? 1 : 0));
      for (const b of fresh) {
        if (prefix.length + held.length >= limit) break;
        held.push(b);
        heldPaths.add(b.row.filepath);
      }
      for (const h of hits) byHash.delete(vecHashOf(h.hash_seq));
      for (const id of faulted) dropId(id);

      if (prefix.length + held.length >= limit) return finish();
      if (scan.scanned < k || byHash.size === 0) return finish(); // E exhausted (a faulted row counts as a returned one)
      if (expired()) return finish("deadline");
      firstERound = false;
    }
  });
  return leg();
}

/**
 * Detailed vector search from a PRECOMPUTED query vector — eval-only entry and the internal core
 * every detailed caller reaches. Runs the SAME shared compatibility guard as the production path
 * — the endpointModel MUST come from the actual embed response that produced the
 * vector. Synchronous (MATCH + hydration only); writes nothing.
 *
 * An unfiltered call is today's single round; a positive filter or an exclusion runs
 * the E core — or, when the loaded sqlite-vec fails the capability gate, today's path marked
 * `vec-capability`.
 */
export function searchVecDetailedWithVector(
  db: Database,
  queryVec: { embedding: Float32Array; endpointModel: string },
  limit: number = 20,
  opts: VecSearchDetailedOpts = {}
): VecSearchDetailedResult {
  const empty: VecSearchDetailedResult = { results: [], degraded: false, scannedFragments: 0, excludedDocsSeen: 0, vectorFaults: 0 };
  const tableExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'`).get();
  if (!tableExists) return empty;

  const positive = effectiveFilter(vecFilterOf(opts)) || !!opts.observationsOnly;
  const exclusionOnly = !positive && (opts.excludeCollections?.length ?? 0) > 0;
  if (!positive && !exclusionOnly) {
    // Unfiltered: today's single round, unchanged; its rows come from the fast route where there is one.
    return inVec8Snapshot(db, () => {
      assertQueryVectorCompatible(db, queryVec.endpointModel, queryVec.embedding.length);
      const depth = Math.min(limit * 3, opts.escalationCap ?? VEC_ESCALATION_HARD_CAP);
      let metFault: string | undefined;
      const rows = withVec8Scores(db, queryVec.embedding, opts.deadline, id => { metFault = id; }, scores => nearestRows(db, queryVec.embedding, scores, depth, opts.deadline));
      if (rows === "late") return metFault === undefined ? empty : { ...empty, degraded: true, degradedReason: "vector-fault", vectorFaults: 1, firstFault: metFault };
      // The count only bounds the depth of a full scan; the fast rows are in hand.
      const tableRows = rows ? Number.MAX_SAFE_INTEGER : (db.prepare(`SELECT count(*) as c FROM vectors_vec`).get() as { c: number }).c;
      if (tableRows === 0) return empty;
      return legacyVecDetailed(db, queryVec, limit, opts, tableRows, undefined, { rows, metFault }).result;
    });
  }

  // A filtered leg whose deadline passed before its transaction opens runs no round.
  if (opts.deadline !== undefined && isExpired(opts.deadline)) return { ...empty, degraded: true, degradedReason: "deadline", rounds: 0 };

  const cap = vecCapability(db);
  if (!cap.ok) {
    // Today's path, in ONE read transaction like the E core: the compatibility reads, the count, every
    // MATCH and its hydration share one snapshot. EVERY filtered leg is marked `vec-capability` (filled or exhausted
    // ones too: the exact path did not run) and the warning is given once. The deadline checkpoints hold here as in the
    // core: a leg cut after a MATCH, or finishing after its deadline, returns what it holds marked `deadline`.
    const fallback = db.transaction((): VecSearchDetailedResult => {
      vecPhase("begin");
      assertQueryVectorCompatible(db, queryVec.endpointModel, queryVec.embedding.length);
      const tableRows = (db.prepare(`SELECT count(*) as c FROM vectors_vec`).get() as { c: number }).c;
      if (tableRows === 0 || limit <= 0) return empty;
      const { result, rounds, cut } = legacyVecDetailed(db, queryVec, limit, opts, tableRows, vecPhase);
      warnOnceVecCapability(cap);
      const late = cut || (opts.deadline !== undefined && isExpired(opts.deadline));
      const reason: VecDegradedReason = late ? "deadline" : "vec-capability";
      return { ...result, degraded: true, degradedReason: reason, rounds };
    });
    return fallback();
  }
  return vecSearchCore(db, queryVec, limit, opts, positive ? "positive" : "exclusion-only");
}

/**
 * Detailed vector search — embeds the query, then delegates to the precomputed-vector core.
 * The entry for every exclusion-enabled caller; carries the FULL searchVec parameter surface
 * (collections / collectionId / dateRange / deadline) so temporal RRF is never contaminated
 * by dropped filters. A filtered or exclusion-only leg whose deadline passed
 * before round 1 returns [] marked `deadline`; an unfiltered one keeps today's unmarked [].
 */
export async function searchVecDetailed(
  db: Database,
  query: string,
  model: string,
  limit: number = 20,
  opts: VecSearchDetailedOpts = {}
): Promise<VecSearchDetailedResult> {
  const det = await searchVecDetailedInner(db, query, model, limit, opts);
  const healthFaults = healthFaultsFor(db);
  return healthFaults > 0 ? { ...det, healthFaults } : det;       // absent when 0: a healthy vault's result is unchanged
}

/** One search of a call that makes several. */
export interface VecLeg { query: string; limit: number; opts: VecSearchDetailedOpts }

/**
 * Several detailed searches of one call. The returned function gives leg `i` what `searchVecDetailed` would, its error included.
 *
 * On a large vault with fast-search tables all texts are embedded first, and then scored in ONE pass over the vectors and
 * ranked one after the other in one snapshot: reading the vectors is most of a search's time. Otherwise nothing happens here, and
 * each leg is searched when it is asked for.
 */
export async function searchVecDetailedLegs(db: Database, legs: VecLeg[], model: string): Promise<(i: number) => Promise<VecSearchDetailedResult>> {
  const alone = (i: number) => searchVecDetailed(db, legs[i]!.query, model, legs[i]!.limit, legs[i]!.opts);
  // A leg with a deadline keeps it to itself: a pass for all of them would spend it on the others.
  let timed = false;
  for (let i = 0; i < legs.length; i++) if (legs[i]!.opts.deadline !== undefined) timed = true;
  if (legs.length < 2 || timed || !vec8TablesExist(db)) return alone;
  const dims = getVecTableDim(db);
  if (dims === null || !readUsableVec8(db, dims)) return alone;

  type Embedded = { vector: { embedding: Float32Array; endpointModel: string } | null } | { error: unknown };
  const embedded = new Map<string, Embedded>();
  for (let i = 0; i < legs.length; i++) {
    const { query } = legs[i]!;
    if (embedded.has(query)) continue;
    try {
      const got = await getEmbedding(query, model, true);
      embedded.set(query, { vector: got && { embedding: got.embedding, endpointModel: got.model } });
    } catch (error) {
      embedded.set(query, { error });
    }
  }
  const outcomes = db.transaction(() => {
    const queries = [...embedded.values()].flatMap(e => "vector" in e && e.vector ? [e.vector.embedding] : []);
    try {
      const meta = queries.length > 0 ? readUsableVec8(db, queries[0]!.length) : null;
      const scores = meta && scoreAll(db, meta, queries);
      if (scores && scores !== "late") sharedScores = new Map(queries.map((q, n) => [q, scores[n]!]));
    } catch { /* each leg scores for itself below, and reports what it meets */ }
    try {
      const healthFaults = healthFaultsFor(db);
      return legs.map((leg): { result: VecSearchDetailedResult } | { error: unknown } => {
        const text = embedded.get(leg.query)!;
        if ("error" in text) return text;
        try {
          const det: VecSearchDetailedResult = text.vector ? searchVecDetailedWithVector(db, text.vector, leg.limit, leg.opts)
            : { results: [], degraded: false, scannedFragments: 0, excludedDocsSeen: 0, vectorFaults: 0 };
          return { result: healthFaults > 0 ? { ...det, healthFaults } : det };
        } catch (error) {
          return { error };
        }
      });
    } finally {
      sharedScores = null;
    }
  })();
  return async (i) => {
    const outcome = outcomes[i]!;
    if ("error" in outcome) throw outcome.error;
    return outcome.result;
  };
}

async function searchVecDetailedInner(
  db: Database,
  query: string,
  model: string,
  limit: number,
  opts: VecSearchDetailedOpts
): Promise<VecSearchDetailedResult> {
  const empty: VecSearchDetailedResult = { results: [], degraded: false, scannedFragments: 0, excludedDocsSeen: 0, vectorFaults: 0 };
  const tableExists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'`).get();
  if (!tableExists) return empty;

  const filtered = effectiveFilter(vecFilterOf(opts)) || !!opts.observationsOnly || (opts.excludeCollections?.length ?? 0) > 0;
  const lateEmpty = (): VecSearchDetailedResult => filtered
    ? { ...empty, degraded: true, degradedReason: "deadline", rounds: 0 }
    : empty;

  const embedResult = await getEmbedding(query, model, true, opts.deadline);
  if (!embedResult) return opts.deadline !== undefined && isExpired(opts.deadline) ? lateEmpty() : empty;
  if (opts.deadline !== undefined && isExpired(opts.deadline)) return lateEmpty();

  return searchVecDetailedWithVector(
    db,
    { embedding: embedResult.embedding, endpointModel: embedResult.model },
    limit,
    opts
  );
}

// =============================================================================
// Embeddings
// =============================================================================

async function getEmbedding(text: string, model: string, isQuery: boolean, deadline?: MonoDeadline): Promise<{ embedding: Float32Array; model: string } | null> {
  const llm = getDefaultLlamaCpp();
  // Format text using the appropriate prompt template
  const formattedText = isQuery ? formatQueryForEmbedding(text) : formatDocForEmbedding(text);
  // B4: bound the remote embed fetch + its 429 backoff to the caller's monotonic
  // deadline (O1). Under the context-surfacing hook's race the abandoned embed
  // promise otherwise keeps its fetch + retry sleeps running; the timeout signal
  // actually cancels them, so a slow/rate-limited embed can no longer outlive the
  // hook budget. `timeoutSignal` is null exactly when the deadline has passed —
  // the embed is skipped entirely rather than started to be aborted.
  let signal: AbortSignal | undefined;
  if (deadline !== undefined) {
    const bounded = timeoutSignal(deadline);
    if (bounded === null) return null; // deadline already elapsed — skip the embed entirely
    signal = bounded;
  }
  const result = await llm.embed(formattedText, { model, isQuery, signal, context: isQuery ? "query" : "document" });
  if (!result?.embedding) return null;
  // v0.43.7 (BACKLOG 82.2): `llm.ts` validated this at the response boundary. Judged again here so an LLM that is
  // not `LlamaCpp` (an injected one) cannot hand the MATCH an array nobody looked at; a validated array passes as it is.
  return { embedding: storableVector(result.embedding, { context: isQuery ? "query" : "document" }), model: result.model };
}

/**
 * Get all unique content hashes that need embeddings (from active documents).
 * Returns hash, document body, and a sample path for display purposes. The legacy pre-compaction
 * snapshot is never sent to an embedding model (62.2).
 */
export function getHashesForEmbedding(db: Database): { hash: string; body: string; path: string }[] {
  return db.prepare(`
    SELECT d.hash, c.doc as body, MIN(d.path) as path
    FROM documents d
    JOIN content c ON d.hash = c.hash
    LEFT JOIN content_vectors v ON d.hash = v.hash AND v.seq = 0
    WHERE d.active = 1 AND v.hash IS NULL AND ${notLegacyArtifactSql("d", "c.doc")}
    GROUP BY d.hash
  `).all() as { hash: string; body: string; path: string }[];
}

/**
 * Get all unique content hashes that need fragment-level embeddings.
 * Returns hashes that have no content_vectors row with fragment_type set.
 */
export function getHashesNeedingFragments(db: Database): { hash: string; body: string; path: string; title: string; collection: string }[] {
  // Select docs that either have no fragments at all OR are missing the primary (seq=0) fragment.
  // The seq=0 embedding is critical — surprisal scoring, semantic graph, and health checks depend on it.
  // Also retry docs left 'pending' (crash mid-doc) or 'failed' (partial fragment failure) so partial
  // embeds are not permanently silent — bounded by embed_attempts < 3. The OR-branch is parenthesized
  // so embed_attempts < 3 and d.active = 1 always apply to every selected row (SQL precedence).
  // The (collection, path, title) tuple must be ONE REAL document row (T9-M1): independent
  // MIN() per column can synthesize a tuple belonging to no document, which then produces a
  // canonicalDocId that matches nothing at doctor time. min(collection||'/'||path) picks a
  // deterministic real alias; the correlated join recovers that row's actual columns.
  // The legacy pre-compaction snapshot is never sent to an embedding model, as a candidate or as the
  // alias a shared hash is embedded under (62.2).
  return db.prepare(`
    SELECT g.hash, c.doc as body, d.path as path, d.title as title, d.collection as collection
    FROM (
      SELECT dd.hash, MIN(dd.collection || '/' || dd.path) as canon_key
      FROM documents dd
      LEFT JOIN content_vectors v ON dd.hash = v.hash AND v.fragment_type IS NOT NULL
      LEFT JOIN content_vectors v0 ON dd.hash = v0.hash AND v0.seq = 0
      WHERE dd.active = 1
        AND COALESCE(dd.embed_attempts, 0) < 3
        AND ((v.hash IS NULL OR v0.hash IS NULL) OR dd.embed_state IN ('pending', 'failed'))
        AND ${notLegacyArtifactSql("dd")}
      GROUP BY dd.hash
    ) g
    JOIN documents d ON d.hash = g.hash AND d.active = 1 AND (d.collection || '/' || d.path) = g.canon_key
    JOIN content c ON g.hash = c.hash
  `).all() as { hash: string; body: string; path: string; title: string; collection: string }[];
}

/**
 * Clear all embeddings from the database (force re-index).
 * Deletes all rows from content_vectors and drops the vectors_vec table.
 */
export function clearAllEmbeddings(db: Database, leaseGuard?: LeaseGuard): void {
  // Atomic: the lease check + DELETE content_vectors + DROP vectors_vec + reset
  // embed_state all commit together. The in-transaction assertLeaseHeld means a
  // `--force` process that lost its lease during the endpoint probe cannot wipe the
  // vault out from under the new holder (the destructive op is the highest-risk
  // mutation, so it MUST be fenced). A crash/concurrent reader never observes a
  // half-cleared state.
  db.transaction(() => {
    assertLeaseHeld(db, leaseGuard);
    db.exec(`DELETE FROM content_vectors`);
    db.exec(`DROP TABLE IF EXISTS vectors_vec`);
    // Reset embed state so failed docs get retried after force re-embed
    try { db.exec(`UPDATE documents SET embed_state = 'pending', embed_error = NULL, embed_attempts = 0 WHERE active = 1`); } catch { /* column may not exist yet */ }
  }).immediate(); // immediate write lock: assert ownership under the lock before this destructive op
}

/**
 * Vault-wide content_vectors ↔ vectors_vec consistency snapshot for `doctor`.
 * Computes BOTH key-set differences (not just counts — one missing + one orphan
 * cancel in a count check) under a single read transaction so both scans see the
 * same committed snapshot. Any nonzero cvMissingVv / vvOrphan is an invariant
 * violation (every content_vectors row must have a vectors_vec entry and vice-versa).
 * `pending` is reported separately (pending docs are in neither table, so they are
 * not a desync). See INCIDENT-2026-06-22 §12.
 */
export function getVectorConsistency(db: Database): {
  cvCount: number; vvCount: number; cvMissingVv: number; vvOrphan: number; pending: number;
} {
  return db.transaction(() => {
    const cvKeys = new Set<string>(
      (db.prepare(`SELECT hash || '_' || seq AS k FROM content_vectors`).all() as { k: string }[]).map(r => r.k)
    );
    let vvKeys = new Set<string>();
    try {
      vvKeys = new Set<string>(
        (db.prepare(`SELECT hash_seq FROM vectors_vec`).all() as { hash_seq: string }[]).map(r => r.hash_seq)
      );
    } catch { /* vectors_vec absent → empty set (cvMissingVv will surface it) */ }
    let cvMissingVv = 0;
    for (const k of cvKeys) if (!vvKeys.has(k)) cvMissingVv++;
    let vvOrphan = 0;
    for (const k of vvKeys) if (!cvKeys.has(k)) vvOrphan++;
    // Mirrors the worklist: a legacy snapshot copy is never embedded, so it is never "pending" (62.2).
    const pending = (db.prepare(
      `SELECT COUNT(*) AS n FROM documents WHERE active = 1 AND (embed_state = 'pending' OR embed_state IS NULL)
         AND ${notLegacyArtifactSql("documents")}`
    ).get() as { n: number }).n;
    return { cvCount: cvKeys.size, vvCount: vvKeys.size, cvMissingVv, vvOrphan, pending };
  })();
}

/**
 * Insert a single embedding into both content_vectors and vectors_vec tables.
 * The hash_seq key is formatted as "hash_seq" for the vectors_vec table.
 */
export function insertEmbedding(
  db: Database,
  hash: string,
  seq: number,
  pos: number,
  embedding: Float32Array,
  model: string,
  embeddedAt: string,
  fragmentType?: string,
  fragmentLabel?: string,
  canonicalId?: string,
  leaseGuard?: LeaseGuard,
  embedInputFp?: string
): void {
  const hashSeq = `${hash}_${seq}`;
  // Atomic vec0 + metadata write: the DELETE (vec0's "upsert" — no INSERT OR
  // REPLACE on vec0), the vector INSERT, and the content_vectors UPSERT commit
  // together, so an interruption can never leave a vector without its metadata
  // row or vice-versa (the cv↔vv invariant the doctor check enforces).
  // ensureVecTable is always called before this and now throws (never drops)
  // on a dimension mismatch, so vectors_vec reliably exists here — the old
  // DELETE error-suppression for the "table missing mid-migration" case is gone.
  //
  // leaseGuard (optional): an in-transaction embedding-lease fence. The token
  // check and the writes share ONE transaction, so a process that lost the lease
  // while awaiting the model (between its loop-level leaseLost check and this
  // write) cannot commit a stale vector — SQLite serializes the transaction, so
  // no other holder can interleave a reclaim between the check and the INSERTs.
  db.transaction(() => {
    assertLeaseHeld(db, leaseGuard);
    // v0.43.7 (BACKLOG 82.2) backstop, BEFORE the DELETE: a caller that did not come through `llm.ts` cannot store
    // poison, and a refused write leaves the row it would have replaced.
    assertStorableTyped(embedding, { context: hashSeq });
    db.prepare(`DELETE FROM vectors_vec WHERE hash_seq = ?`).run(hashSeq);
    db.prepare(`INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)`).run(hashSeq, embedding);
    db.prepare(
      `INSERT OR REPLACE INTO content_vectors (hash, seq, pos, model, embedded_at, fragment_type, fragment_label, canonical_id, embed_input_fp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(hash, seq, pos, model, embeddedAt, fragmentType ?? null, fragmentLabel ?? null, canonicalId ?? null, embedInputFp ?? null);
  }).immediate(); // immediate write lock: the lease assert reads under the lock, so a lost-lease write can't slip through
}

// =============================================================================
// Query expansion
// =============================================================================

/**
 * A typed query-expansion result. Decoupled from llm.ts's internal Queryable —
 * same information, but store.ts owns its own public API type and field name.
 *
 * Routing contract (every consumer MUST honor it):
 *   - lex  → FTS (BM25) only
 *   - vec  → vector only
 *   - hyde → vector only (hypothetical-document embedding)
 * The original query is searched on BOTH backends and is NOT included here —
 * callers add it explicitly with the 2× RRF anchor weight.
 */
export type ExpandedQuery = {
  type: 'lex' | 'vec' | 'hyde';
  query: string;
};

// Cache version + provider fingerprint for query expansion. Bumping the version
// invalidates every stale entry automatically: old newline-format and pre-terse-
// prompt garbage simply never hit again and age out of llm_cache via LRU (no manual
// purge). The provider fingerprint will distinguish qmd from a future zegen lex
// provider (P4) so a provider swap also invalidates the cache by construction.
const EXPAND_CACHE_VERSION = "v4-lanes";
const EXPAND_PROVIDER_FINGERPRINT = "qmd-terse";

/**
 * The EXACT llm_cache key expandQuery reads and writes for one backend; `namespace` is its `ExpansionLane.namespace()`.
 * Exported for tests and eval harnesses: delete, seed or verify expansion rows without replicating the key construction.
 */
export function expandQueryCacheKey(query: string, namespace: string, intent?: string): string {
  return getCacheKey(`expandQuery:${EXPAND_CACHE_VERSION}`, {
    query,
    namespace,
    provider: EXPAND_PROVIDER_FINGERPRINT,
    ...(intent && { intent }),
  });
}

/**
 * A cached expansion, or null. Accepts ONLY a fully valid, already clean typed payload: a shape error on ANY element, an
 * empty array, or anything sanitization would drop or rewrite makes the row stale (never partial or dirty cached data).
 */
function cachedExpansion(db: Database, cacheKey: string): ExpandedQuery[] | null {
  const cached = getCachedResult(db, cacheKey);
  if (!cached) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(cached); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  if (!parsed.every(r => r !== null && typeof r === "object" && typeof r.query === "string" && (r.type === "lex" || r.type === "vec" || r.type === "hyde"))) return null;
  const rows = parsed as ExpandedQuery[];
  const clean = sanitizeExpandedQueries(rows.map(r => ({ type: r.type, text: r.query })));
  return clean.length === rows.length && clean.every((c, i) => c.type === rows[i]!.type && c.text === rows[i]!.query) ? rows : null;
}

/** What a generation gave, without the original query, or null when nothing usable is left or it is the typed fallback. */
function usableExpansion(results: Queryable[], query: string): ExpandedQuery[] | null {
  const cleaned = sanitizeExpandedQueries(results).filter(r => r.text !== query);
  if (cleaned.length === 0 || isFallbackExpansion(results, query)) return null;
  return cleaned.map(r => ({ type: r.type, query: r.text }));
}

/**
 * Expand a query into typed variants (the original is not among them). Backend by backend (`ExpansionLane`): its cached
 * expansion, else a generation, which is cached under that same backend. The typed fallback is returned when none gives
 * anything usable and is never cached: a passing failure must not poison the cache.
 *
 * `intent` goes into the prompt and the key, so an expansion made for one meaning of a query is never served for another.
 * `deadline` gives the request a REAL abort, rules out in-process inference and keeps the identity check off the network.
 */
export async function expandQuery(query: string, db: Database, opts?: { intent?: string; deadline?: MonoDeadline }): Promise<ExpandedQuery[]> {
  const expired = () => opts?.deadline !== undefined && isExpired(opts.deadline);
  const fallback = (): ExpandedQuery[] => expansionFallback(query)
    .filter(r => r.text !== query)   // expansions-only per the ExpandedQuery contract
    .map(r => ({ type: r.type, query: r.text }));
  const llm: Pick<LLM, "expandQuery" | "expansionLanes"> = getDefaultLlamaCpp();

  // An injected LLM that names no backends: nothing to cache its expansions under.
  if (typeof llm.expansionLanes !== "function") {
    return expired() ? fallback() : usableExpansion(await llm.expandQuery(query, opts), query) ?? fallback();
  }

  const keyUnder = (namespace: string) => expandQueryCacheKey(query, namespace, opts?.intent);
  const lanes = llm.expansionLanes({ deadline: opts?.deadline });
  for (const [i, lane] of lanes.entries()) {
    const namespace = await lane.namespace();
    const cacheKey = keyUnder(namespace);
    const cached = cachedExpansion(db, cacheKey);
    if (cached) return cached;
    // Used if this backend does not answer: the last it wrote under these settings, else what a later backend wrote.
    const declaredKey = keyUnder(await lane.namespace({ declared: true }));
    let spare = declaredKey === cacheKey ? null : cachedExpansion(db, declaredKey);
    for (const later of lanes.slice(i + 1)) spare ??= cachedExpansion(db, keyUnder(await later.namespace()));
    const results = expired() ? null : await lane.generate(query, { ...opts, spare: spare !== null });   // no LLM call past the deadline
    const expanded = results && usableExpansion(results, query);
    if (!expanded) {
      if (spare) return spare;
      if (results === null) continue;
      return fallback();
    }
    // Returned but not cached: when the server was given another model since its identity was read (the row would carry the
    // wrong name), and at or past the deadline (the caller has moved on, and in the eval a late write would change llm_cache
    // after its cleanup or the freeze audit). The clock is read last, with nothing awaited between it and the write.
    if (await lane.namespace({ fresh: true }) !== namespace || expired()) return expanded;
    // Under the declared identity too: a caller with a deadline reads that one, and so does anyone while the server is away.
    for (const key of new Set([cacheKey, declaredKey])) setCachedResult(db, key, JSON.stringify(expanded));
    return expanded;
  }
  return fallback();
}

// =============================================================================
// Reranking
// =============================================================================

/**
 * Monotonic revision of the rerank REQUEST construction — spanning BOTH
 * layers that shape what the reranker sees: the context-surfacing handler's
 * per-candidate payload (`{file: candidateKey, text: body.slice(0, 2000)}`,
 * id scheme, query/topic inputs) and this module's transport projection
 * (rerankTransmittedText). Recorded in expansion-draw bindings AND in every
 * rerank cache key (BUILD-3b) so cached scores produced under one request
 * construction are never served under another: corpus content alone does not
 * determine transmitted text across code revisions (codex turn-19 finding 2).
 * Bump on ANY change to the payload construction, the transport truncation,
 * or their inputs. The cache-key change itself (BUILD-3b) did NOT bump the
 * rev: the transmitted request is byte-identical — old draw FILES are
 * refused by the binding v3 schema instead.
 *
 * Rev 2 (t61, codex F60-1): the context-surfacing hook no longer supplies a
 * session-topic intent, so the transmitted rerank query for focused sessions
 * changed (the `intent\n\nquery` prefix is gone from the hook path). Frozen
 * eval draws are unaffected in content — the harness clears
 * CLAWMEM_SESSION_FOCUS, so no draw ever carried an intent prefix — but the
 * construction inputs changed and the rev pins construction.
 */
export const RERANK_REQUEST_REV = 2;

/**
 * What an in-process (node-llama-cpp) rerank score MEANS, versioned. It is part
 * of the local cache namespace (`rerankIdentityState`), so a score computed under
 * a different local scoring stack never serves under the current one (cold
 * start, no migration; llm_cache self-prunes). 2: node-llama-cpp 3.20 returns
 * the Qwen3 reranker's probability; 3.15.1 passed it through a second sigmoid,
 * which squeezed every score into about 0.50-0.73 (issue #26). Bump it whenever
 * the local scoring stack changes what a score means.
 */
export const LOCAL_RERANK_SCORE_REV = 2;

/**
 * Revision of what a REMOTE rerank cache namespace admits. 2: only scores the
 * configured endpoint itself returned. Before v0.39 the in-process fallback also
 * wrote under the endpoint's namespace whenever the endpoint failed, so a v0.38
 * cache can hold local (under node-llama-cpp 3.15.1, squeezed-scale) scores
 * labelled as the endpoint's. The revision makes those entries unreachable
 * (cold start, no migration; llm_cache self-prunes).
 */
export const REMOTE_RERANK_NAMESPACE_REV = 2;

/**
 * The EXACT text transmitted to the rerank endpoint for a candidate —
 * truncated to ~400 chars to fit the server's 512-token context (query +
 * document must share one pair; ~2 chars/token for mixed content). Single
 * definition: the transport site, the cache key, and the eval's
 * transmitted-text manifest all call this, so "what the reranker scored" and
 * "what the cache/manifest identify" can never drift (BUILD-3b).
 */
export function rerankTransmittedText(text: string): string {
  return text.slice(0, 400);
}

/** sha256 (hex) of the transmitted projection of a candidate's text — the content-true member of the rerank cache key and of draw-binding manifests. */
export function rerankTextHash(text: string): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(rerankTransmittedText(text));
  return h.digest("hex");
}

/**
 * Which SERVICE produced a rerank score — the cache-key namespace (codex
 * turn-29 SPEC finding 4).
 *
 * The nominal `model` constant identifies nothing the endpoint honors: the
 * rerank request transmits only `{query, documents}`, so whatever the URL is
 * serving decides the scores. Two consequences the pre-BUILD-3b/3c key could
 * not survive: a model swapped behind the SAME url served the previous
 * provider's cached scores, and the remote endpoint shared one namespace with
 * the in-process local fallback (two genuinely different scorers).
 *
 * `CLAWMEM_RERANK_PROVIDER_ID` is the operator's declared identity for what a
 * URL currently serves — bump it when you change the model behind an
 * unchanged endpoint. Absent it, the URL itself is the namespace.
 *
 * HONEST RESIDUAL: a same-URL model swap with no provider-id bump cannot be
 * detected on the hot path by construction — detection needs a probe, and the
 * hook's budget forbids one (`clawmem rerank-health` is that probe, run out of
 * band). The provider id is the knob that makes the swap declarable.
 */
export function rerankProviderNamespace(kind: "remote" | "local", model: string, db?: Database): string | null {
  return rerankIdentityState(kind, model, db).namespace;
}

/**
 * What a rerank provider's identity is recorded under: the endpoint, plus the model the requests name when
 * `CLAWMEM_RERANK_MODEL` is set (one multi-model server is then several providers). The health check that records or
 * revokes an identity and the lookup that reads it must both use this key.
 */
export function rerankEndpointKey(url: string): string {
  const servedModel = Bun.env.CLAWMEM_RERANK_MODEL?.trim();
  return servedModel ? `${url}#model=${servedModel}` : url;
}

/**
 * The provider identity STATE of an endpoint — a cache namespace when one
 * exists, and otherwise a token naming WHY there is none (codex turn-36 SPEC
 * finding 1). `null` was previously overloaded as "identity irrelevant", but
 * it is also the normal state for a never-attested, revoked, or expired
 * endpoint: an invocation that began unidentified and finished attested (a
 * concurrent health workflow, possibly following a deployment change) passed
 * the atomicity guard for no better reason than that it started at null. The
 * token changes on EVERY state transition, so the guard compares tokens.
 */
export function rerankIdentityState(kind: "remote" | "local", model: string, db?: Database): { namespace: string | null; token: string } {
  if (kind === "local") {
    const ns = `local:${model}#score-rev${LOCAL_RERANK_SCORE_REV}`;
    return { namespace: ns, token: ns };
  }
  const url = rerankEndpointKey(Bun.env.CLAWMEM_RERANK_URL?.trim() || "unset");
  if (!db) return { namespace: null, token: `no-db:${url}` };
  // ONE SNAPSHOT (codex turn-38): generation, tombstone and fingerprint are
  // read by a SINGLE query. Reading them separately left a window in which a
  // concurrent health process could complete A→B→A between the reads, so the
  // function reconstructed the ORIGINAL token from an old generation and a
  // final-A fingerprint and reported "unchanged". Writers commit the
  // fingerprint/tombstone and the generation bump in one transaction, so no
  // snapshot can observe a half-applied attestation.
  let rows: { flag: string; value: string; updated_at: string }[];
  try {
    rows = db.prepare(`SELECT flag, value, updated_at FROM vault_flags WHERE flag IN (?, ?, ?)`)
      .all(rerankGenerationFlag(url), rerankRevokedFlag(url), rerankProviderFlag(url)) as { flag: string; value: string; updated_at: string }[];
  } catch {
    return { namespace: null, token: `no-db:${url}` };
  }
  if (typeof rerankStateReadHook === "function") rerankStateReadHook();
  const byFlag = new Map(rows.map(r => [r.flag, r]));
  const genRow = byFlag.get(rerankGenerationFlag(url));
  const genNum = Number(genRow?.value);
  const gen = Number.isFinite(genNum) ? genNum : 0;
  const stamp = (t: string): string => `${t}|g${gen}`;
  if (byFlag.get(rerankRevokedFlag(url))?.value === "revoked") return { namespace: null, token: stamp(`revoked:${url}`) };
  const raw = byFlag.get(rerankProviderFlag(url));
  if (!raw) return { namespace: null, token: stamp(`absent:${url}`) };
  const age = epochMs(epochNow()) - new Date(raw.updated_at).getTime();
  const fresh = Number.isFinite(age) && age <= RERANK_PROVIDER_ATTESTATION_TTL_MS;
  const observed = raw.value?.trim();
  if (!fresh || !observed) return { namespace: null, token: stamp(`expired:${url}#${raw.value}`) };
  const declared = Bun.env.CLAWMEM_RERANK_PROVIDER_ID?.trim();
  const base = declared ? `remote:${url}#${declared}@${observed}` : `remote:${url}#${observed}`;
  const ns = `${base}#ns-rev${REMOTE_RERANK_NAMESPACE_REV}`;
  return { namespace: ns, token: stamp(ns) };
}

/**
 * TEST-ONLY seam fired immediately after the single state-snapshot query
 * (codex turn-38 asked for a deterministic read-interleaving regression). A
 * test mutates the identity here to prove the computed state came from the
 * snapshot, not from re-reads that could straddle a concurrent write.
 */
let rerankStateReadHook: (() => void) | null = null;
export function _setRerankStateReadHook(fn: (() => void) | null): void { rerankStateReadHook = fn; }

/** vault_flags key holding the monotonic attestation GENERATION for an endpoint. */
const rerankGenerationFlag = (url: string): string => `rerank_provider_gen:${url}`;

/**
 * Monotonic attestation generation — bumped on EVERY attestation and every
 * revocation (codex turn-37 SPEC finding 1). The provider namespace and the
 * attestation generation are different objects: an A→B→A sequence returns to
 * the original namespace, so a namespace-derived token said "unchanged" while
 * an invocation had in fact been scored across two providers. The generation
 * never returns to a previous value, and it participates ONLY in the
 * invocation-state token — the namespace keeps its content-addressed meaning
 * so cache reuse across processes is unaffected. A counter, not a timestamp:
 * two writes in the same millisecond must still differ.
 */
export function readRerankProviderGeneration(db: Database, url: string): number {
  try {
    const row = db.prepare(`SELECT value FROM vault_flags WHERE flag = ?`).get(rerankGenerationFlag(url)) as { value: string } | null;
    const n = Number(row?.value);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

function bumpRerankProviderGeneration(db: Database, url: string): void {
  const next = readRerankProviderGeneration(db, url) + 1;
  db.prepare(`INSERT OR REPLACE INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)`)
    .run(rerankGenerationFlag(url), String(next), isoNow());
}

/** Raw attestation row (value + updated_at) with no expiry applied — the state token needs to see an EXPIRED attestation, which the read helper hides. */
function rawRerankProviderRow(db: Database, url: string): { value: string; updated_at: string } | null {
  try {
    return (db.prepare(`SELECT value, updated_at FROM vault_flags WHERE flag = ?`).get(rerankProviderFlag(url)) as { value: string; updated_at: string } | null) ?? null;
  } catch {
    return null;
  }
}

/** vault_flags key holding the last observed behavioral fingerprint for a rerank endpoint. */
const rerankProviderFlag = (url: string): string => `rerank_provider:${url}`;

/**
 * The durable provider identity for a rerank endpoint: the behavioral
 * fingerprint `clawmem rerank-health` observed the last time it probed this
 * URL. Written out of band by the probe (never on the hook's hot path) and
 * consulted here as a single indexed row read — so a model swapped behind an
 * unchanged URL changes the namespace at the next health run, and every score
 * the old model produced is left behind in its own namespace.
 */
export function readRerankProviderFingerprint(db: Database, url: string): string | null {
  try {
    const row = db.prepare(`SELECT value, updated_at FROM vault_flags WHERE flag = ?`).get(rerankProviderFlag(url)) as { value: string; updated_at: string } | null;
    const value = row?.value?.trim();
    if (!value) return null;
    // EXPIRING ATTESTATION (codex turn-31 SPEC finding 2): a behavioral
    // observation is evidence about the deployment that answered it, and it
    // decays — nothing stops a swap that nobody re-probes. Past the TTL the
    // identity is treated as ABSENT, so caching switches off until a fresh
    // `clawmem rerank-health` re-attests. The contract is therefore
    // explicitly "correct after a successful health refresh", enforced
    // rather than documented.
    const age = epochMs(epochNow()) - new Date(row!.updated_at).getTime();
    if (!Number.isFinite(age) || age > RERANK_PROVIDER_ATTESTATION_TTL_MS) return null;
    return value;
  } catch {
    return null; // pre-migration vault: no identity, therefore no cache
  }
}

/**
 * How long a behavioral attestation is honored before the cache switches off
 * pending a fresh probe. A swapped deployment that nobody re-probes is
 * undetectable from an old observation alone, so the identity EXPIRES instead
 * of being trusted indefinitely (codex turn-31 SPEC-2).
 */
export const RERANK_PROVIDER_ATTESTATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Record the behavioral fingerprint observed for a rerank endpoint (health probe only, out of band). */
export function writeRerankProviderFingerprint(db: Database, url: string, fingerprint: string): void {
  // ONE transaction: fingerprint, tombstone clear and generation bump commit
  // together, so no reader can snapshot a half-applied attestation (codex
  // turn-38).
  const apply = db.transaction(() => {
    db.prepare(`INSERT OR REPLACE INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)`)
      .run(rerankProviderFlag(url), fingerprint, isoNow());
    // A successful re-attestation is the ONLY thing that clears a tombstone.
    db.prepare(`DELETE FROM vault_flags WHERE flag = ?`).run(rerankRevokedFlag(url));
    bumpRerankProviderGeneration(db, url);
  });
  apply();
}

/**
 * REVOKE a recorded identity — called when a health probe fails or cannot
 * fingerprint the endpoint (codex turn-31 SPEC-2: leaving the previous flag
 * intact let an unhealthy replacement's scores be written under the old
 * provider's identity). Revocation disables caching until a healthy probe
 * re-attests.
 */
export function revokeRerankProviderFingerprint(db: Database, url: string): void {
  // A TOMBSTONE, not just a deletion: it overrides a declared
  // CLAWMEM_RERANK_PROVIDER_ID as well as the observed fingerprint, and only
  // a successful re-attestation clears it.
  const now = isoNow();
  const apply = db.transaction(() => {
    db.prepare(`DELETE FROM vault_flags WHERE flag = ?`).run(rerankProviderFlag(url));
    db.prepare(`INSERT OR REPLACE INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)`)
      .run(rerankRevokedFlag(url), "revoked", now);
    bumpRerankProviderGeneration(db, url);
  });
  apply();
  // VERIFY, never assume (codex turn-32 finding 3): swallowing a busy or
  // read-only failure while the CLI printed "revoked" would leave a stale
  // identity active invisibly. A failure propagates.
  const back = db.prepare(`SELECT value FROM vault_flags WHERE flag = ?`).get(rerankRevokedFlag(url)) as { value: string } | null;
  if (back?.value !== "revoked") {
    throw new Error(`failed to revoke the rerank provider identity for ${url} — the tombstone did not persist, so the previous identity may still be serving cached scores`);
  }
}

/** vault_flags key marking an endpoint's identity REVOKED until a healthy re-attestation. */
const rerankRevokedFlag = (url: string): string => `rerank_provider_revoked:${url}`;

/** True while an endpoint's identity is revoked — overrides both declared and observed identities. */
export function isRerankProviderRevoked(db: Database, url: string): boolean {
  try {
    const row = db.prepare(`SELECT value FROM vault_flags WHERE flag = ?`).get(rerankRevokedFlag(url)) as { value: string } | null;
    return row?.value === "revoked";
  } catch {
    return true; // cannot read the revocation state ⇒ do not cache
  }
}

/**
 * Content-true rerank cache key (BUILD-3b, the turn-18 F2 full contract):
 * {rev, provider, model, query, candidateKey, textHash}. A same-path content
 * change produces a NEW key, so a stale cached score for edited content is
 * structurally impossible — the pre-BUILD-3b key ({query, file, model})
 * served whatever score the path last had, regardless of what the document
 * says now. `provider` namespaces the key by the service that actually
 * scores (codex turn-29 SPEC-4). Old-key entries simply never hit again
 * (cold start, no migration; llm_cache self-prunes).
 */
export function rerankCacheKey(
  rerankQuery: string,
  file: string,
  model: string,
  text: string,
  provider: string,
  rev: number = RERANK_REQUEST_REV,
): string {
  return getCacheKey("rerank", { rev, provider, model, query: rerankQuery, file, textHash: rerankTextHash(text) });
}

/** Options for the reranker health probe and coverage-strict callers. Production QUERY callers omit all of these. */
export type RerankProbeOptions = {
  /** Skip the rerank cache entirely — forces a live endpoint call (health probes). */
  noCache?: boolean;
  /**
   * Throw RerankCoverageError if any input doc was not scored by the reranker
   * (checked before zero-fill). Set by health probes AND by the
   * context-surfacing hook (BUILD-2): the hook's rerank ordering lane applies
   * only under full coverage, and the default zero-fill would disguise a
   * partial remote response as full coverage.
   */
  requireLiveCoverage?: boolean;
  /** Abort signal for the remote fetch. */
  signal?: AbortSignal;
  /** Convenience: derive AbortSignal.timeout(timeoutMs) for the remote fetch when no signal is given. */
  timeoutMs?: DurationMs;
  /**
   * BUILD-3a (C2c/C3), O1: the caller's MONOTONIC deadline. Every remote
   * batch is bounded to the remaining window (recomputed per batch), batches
   * stop when the deadline passes, and the untimed local node-llama fallback
   * is DISABLED — a deadline-carrying caller (the context-surfacing hook)
   * must never start unbounded CPU inference; unscored docs surface as a
   * RerankCoverageError under requireLiveCoverage and the caller's failure
   * guard arbitrates.
   */
  deadline?: MonoDeadline;
  /**
   * Forbid the in-process local fallback for this call (codex turn-32
   * finding 1). The health probe attesting a REMOTE url must fail when that
   * url fails: otherwise a dead remote receives a "healthy" fingerprint
   * derived from local inference and it is persisted under the remote's
   * identity — violating both "remote and local never share an identity" and
   * "the provider behind this url passed health".
   */
  requireRemote?: boolean;
};

/** Thrown by rerank() when requireLiveCoverage is set and the reranker did not score every input doc. */
export class RerankCoverageError extends Error {
  constructor(public readonly missing: string[]) {
    super(`rerank coverage incomplete: ${missing.length} document(s) not scored by the reranker`);
    this.name = "RerankCoverageError";
  }
}

/**
 * Thrown by rerank() when requireLiveCoverage is set and the reranker's raw response violates the
 * coverage contract: wrong result count, duplicate/out-of-range index, or a non-finite score. A
 * malformed-but-responding reranker is exactly the failure a health probe must catch — it must not
 * be silently accepted (and a duplicate index can otherwise leave a doc unscored, or an out-of-range
 * index can crash the score apply).
 */
export class RerankMalformedResponseError extends Error {
  constructor(public readonly problems: string[]) {
    super(`rerank response malformed: ${problems.join("; ")}`);
    this.name = "RerankMalformedResponseError";
  }
}

const _rerankHttpWarned = new Set<string>();
/**
 * Name a non-2xx reranker reply once per process instead of dropping it silently. A 405 means the server has no
 * rerank route at all (Ollama serves no /v1/rerank); a 404 means that or a model name the server does not know.
 */
function warnRerankHttpOnce(url: string, status: number): void {
  const key = `${url}#${status}`;
  if (_rerankHttpWarned.has(key)) return;
  _rerankHttpWarned.add(key);
  const hint = status === 404 || status === 405
    ? " — the server has no rerank route there (Ollama serves none; use llama-server --reranking, oMLX, vLLM or a Jina-compatible gateway), or it does not know the model CLAWMEM_RERANK_MODEL names"
    : status === 400 || status === 422
      ? " — the server rejected the request; a multi-model server needs CLAWMEM_RERANK_MODEL"
      : "";
  console.error(`[clawmem] reranker ${displayEndpoint(url)}/v1/rerank answered HTTP ${status}${hint}`);
}

export async function rerank(query: string, documents: { file: string; text: string }[], model: string = DEFAULT_RERANK_MODEL, db: Database, intent?: string, options?: RerankProbeOptions): Promise<{ file: string; score: number }[]> {
  // Prepend intent to rerank query so the reranker scores with domain context
  const rerankQuery = intent ? `${intent}\n\n${query}` : query;
  const noCache = options?.noCache === true;
  const deadline = options?.deadline;
  // Health probes thread a whole-call timeout; the hook threads a monotonic
  // deadline (BUILD-3a, O1). Both become monotonic deadlines here — timeoutMs
  // keeps its original whole-call meaning — and every remote batch is
  // bounded to the remaining window, recomputed per batch so an earlier
  // batch cannot spend a later batch's time.
  const timeoutDeadline = options?.timeoutMs !== undefined ? deadlineAfter(monoNow(), options.timeoutMs) : undefined;
  const effectiveDeadline = timeoutDeadline !== undefined && deadline !== undefined
    ? earliest(timeoutDeadline, deadline)
    : (timeoutDeadline ?? deadline);
  // Cache namespace for the LOOKUP: a configured rerank URL means the remote
  // service will score (and write) these keys; without one the local fallback
  // does. Remote and local are different scorers and never share a namespace
  // (codex turn-29 SPEC-4).
  // ONE namespace decision per call, captured at request start and used for
  // both lookup and write. noCache (health probes) yields null — "no cache in
  // either direction" is exactly an absent namespace, so the probe can never
  // write the scores it is judging.
  const identityKind = Bun.env.CLAWMEM_RERANK_URL ? "remote" : "local";
  const startIdentity = noCache ? null : rerankIdentityState(identityKind, model, db);
  const lookupProvider = startIdentity?.namespace ?? null;
  const batchSignal = (): AbortSignal | undefined => {
    if (options?.signal) return options.signal;
    if (effectiveDeadline === undefined) return undefined;
    // The loop re-checks expiry before each batch; a deadline crossed between that check and
    // this call yields an already-aborted signal rather than a 1 ms timer.
    return timeoutSignal(effectiveDeadline) ?? AbortSignal.abort();
  };

  // Deduplicate identical chunk texts — same content from different files shares a single score
  const textToFiles = new Map<string, string[]>();
  const uniqueDocs: RerankDocument[] = [];
  for (const doc of documents) {
    const existing = textToFiles.get(doc.text);
    if (existing) {
      existing.push(doc.file);
    } else {
      textToFiles.set(doc.text, [doc.file]);
      uniqueDocs.push(doc);
    }
  }

  const cachedResults: Map<string, number> = new Map();
  const uncachedDocs: RerankDocument[] = [];
  // Which files were served from the CACHE — the scores whose trustworthiness
  // depends on the provider identity not having moved (codex turn-34 SPEC
  // finding 2).
  const cacheServed = new Set<string>();
  /** Is the provider identity still the one this invocation started under? */
  // Compares STATE TOKENS, so an unidentified→attested transition is caught
  // too (codex turn-36 SPEC-1). Only an explicit health probe (noCache), which
  // deliberately has no identity relationship, bypasses the comparison.
  const identityUnchanged = (): boolean =>
    startIdentity === null || rerankIdentityState(identityKind, model, db).token === startIdentity.token;

  // Check cache for each unique document. noCache (health probes) skips the cache entirely so the
  // call always exercises the live endpoint — a cached probe would mask an endpoint silently
  // reverted to a broken reranker.
  // lookupProvider === null: the endpoint has no durable identity, so the
  // cache is bypassed in BOTH directions for this call (codex turn-30 SPEC-1).
  if (noCache || lookupProvider === null) {
    for (const doc of uniqueDocs) uncachedDocs.push({ file: doc.file, text: doc.text });
  } else {
    for (const doc of uniqueDocs) {
      // The lookup namespace must match whichever service will write it: a
      // configured URL means the remote scorer, otherwise the local fallback.
      const cacheKey = rerankCacheKey(rerankQuery, doc.file, model, doc.text, lookupProvider);
      const cached = getCachedResult(db, cacheKey);
      if (cached !== null) {
        const score = parseFloat(cached);
        // Apply score to all files sharing this text
        for (const file of textToFiles.get(doc.text)!) { cachedResults.set(file, score); cacheServed.add(file); }
      } else {
        uncachedDocs.push({ file: doc.file, text: doc.text });
      }
    }
  }

  // INVOCATION ATOMICITY (codex turn-34 SPEC finding 2): a concurrent
  // re-attestation between the lookup and the live calls would otherwise let
  // this call MIX old-provider cached scores with new-provider live ones — or
  // return old-provider scores outright when everything hit the cache. On any
  // change, every cached score is discarded and the complete set is scored
  // live under the current reality.
  if (cacheServed.size > 0 && !identityUnchanged()) {
    for (const file of cacheServed) cachedResults.delete(file);
    cacheServed.clear();
    for (const doc of uniqueDocs) {
      if (!uncachedDocs.some(d => d.file === doc.file)) uncachedDocs.push({ file: doc.file, text: doc.text });
    }
  }

  // Rerank uncached documents (remote GPU preferred, local node-llama-cpp fallback)
  // Cap parallelism at 4 to prevent VRAM exhaustion
  if (uncachedDocs.length > 0) {
    const rerankUrl = Bun.env.CLAWMEM_RERANK_URL;
    const rerankApiKey = Bun.env.CLAWMEM_RERANK_API_KEY;
    // Multi-model servers (oMLX, vLLM routers, Jina-compatible gateways) need the model named
    // in the request; single-model llama-server ignores the field.
    const rerankModelName = Bun.env.CLAWMEM_RERANK_MODEL?.trim();
    let scored = false;

    // Try remote GPU reranker first
    // Truncate to ~400 chars per doc to fit within server's 512-token context
    // (query + document must fit in one pair; ~2 chars/token for mixed content)
    if (rerankUrl) {
      // Independent of the embed/LLM keys — the rerank endpoint may be a different
      // authenticated host. Sent as Authorization: Bearer when CLAWMEM_RERANK_API_KEY is set.
      const rerankHeaders: Record<string, string> = { "Content-Type": "application/json" };
      if (rerankApiKey) rerankHeaders["Authorization"] = `Bearer ${rerankApiKey}`;
      try {
        // Process in batches of 4 to prevent VRAM exhaustion
        for (let i = 0; i < uncachedDocs.length; i += 4) {
          // BUILD-3a: stop starting batches once the deadline has passed —
          // already-scored docs keep their scores; the rest surface as a
          // coverage error under requireLiveCoverage.
          if (effectiveDeadline !== undefined && isExpired(effectiveDeadline)) break;
          const batch = uncachedDocs.slice(i, i + 4);
          const resp = await fetch(`${rerankUrl}/v1/rerank`, {
            method: "POST",
            headers: rerankHeaders,
            body: JSON.stringify({
              ...(rerankModelName ? { model: rerankModelName } : {}),
              query: rerankQuery,
              documents: batch.map(d => rerankTransmittedText(d.text)),
            }),
            signal: batchSignal(),
          });
          if (resp.ok) {
            let data: { results: { index: number; relevance_score: number }[] };
            try {
              data = await resp.json() as { results: { index: number; relevance_score: number }[] };
            } catch {
              // Invalid JSON from a 200 response. For a probe this is a malformed remote → surface it;
              // for production treat it like a transport failure and fall through to local.
              if (options?.requireLiveCoverage) throw new RerankMalformedResponseError(["response body is not valid JSON"]);
              break;
            }
            // Strict contract for health probes: a results array of exactly batch.length, each with a
            // unique in-range integer index and a finite numeric score. A malformed-but-responding
            // reranker (including a null/primitive body) must surface, not be silently accepted.
            if (options?.requireLiveCoverage) {
              const problems: string[] = [];
              if (data === null || typeof data !== "object" || !Array.isArray(data.results)) {
                problems.push("response is not an object with a results array");
              } else {
                if (data.results.length !== batch.length) {
                  problems.push(`batch expected ${batch.length} results, got ${data.results.length}`);
                }
                const seen = new Set<number>();
                for (const r of data.results) {
                  if (!Number.isInteger(r?.index) || r.index < 0 || r.index >= batch.length) problems.push(`index ${r?.index} out of range`);
                  else if (seen.has(r.index)) problems.push(`duplicate index ${r.index}`);
                  else seen.add(r.index);
                  if (typeof r?.relevance_score !== "number" || !Number.isFinite(r.relevance_score)) problems.push(`non-finite score at index ${r?.index}`);
                }
              }
              if (problems.length > 0) throw new RerankMalformedResponseError(problems);
            }
            // Defensive (all callers): guard a non-array body, and skip out-of-range/non-finite entries
            // so a malformed response can never crash the score apply or store garbage. Under
            // requireLiveCoverage the strict check above has already thrown; here a skipped entry just
            // leaves the doc unscored (→ coverage error for probes, → zero-fill for production).
            for (const r of (Array.isArray(data?.results) ? data.results : [])) {
              const doc = batch[r.index];
              if (!doc || typeof r.relevance_score !== "number" || !Number.isFinite(r.relevance_score)) continue;
              // Write under the namespace captured at REQUEST START, and only
              // while the persisted identity is still that one (codex turn-31
              // finding 1): re-reading the namespace per response let a
              // concurrent health update file an in-flight OLD-provider
              // response under the NEW provider's identity.
              if (lookupProvider !== null && identityUnchanged()) {
                setCachedResult(db, rerankCacheKey(rerankQuery, doc.file, model, doc.text, lookupProvider), r.relevance_score.toString());
              }
              // Apply score to all files sharing this text
              for (const file of textToFiles.get(doc.text)!) cachedResults.set(file, r.relevance_score);
            }
          } else {
            warnRerankHttpOnce(rerankUrl, resp.status);
            break; // Remote failed mid-batch, fall through to local
          }
        }
        scored = cachedResults.size > 0;
      } catch (e) {
        // Network/transport failure → fall through to local. But a malformed-response error (only
        // raised under requireLiveCoverage) is a probe FINDING about the remote endpoint — propagate
        // it instead of masking it with the local fallback.
        if (e instanceof RerankMalformedResponseError) throw e;
      }
    }

    // Fallback to local node-llama-cpp. DISABLED for deadline-carrying
    // callers (BUILD-3a: no untimed local fallback — local CPU inference
    // cannot be bounded mid-run; the hook's unscored docs surface as a
    // coverage error and its failure guard arbitrates).
    if (!scored && deadline === undefined && options?.requireRemote !== true) {
      const remaining = uncachedDocs.filter(d => !cachedResults.has(d.file));
      if (remaining.length > 0) {
        const llm = getDefaultLlamaCpp();
        const rerankResult = await llm.rerank(rerankQuery, remaining, { model });
        for (const result of rerankResult.results) {
          const doc = remaining.find(d => d.file === result.file);
          // Content-true key needs the doc's text (BUILD-3b) — a result whose
          // file matches no input doc cannot be content-addressed, so it is
          // applied for this call but never cached.
          // Same rule for the local fallback: the namespace captured at
          // request start, or no write at all. And only in LOCAL mode: when
          // this call started against a configured endpoint, the captured
          // namespace names that endpoint, and a local score written there
          // would later serve as the endpoint's (codex v0.39 turn 8).
          if (doc && lookupProvider !== null && identityKind === "local" && identityUnchanged()) {
            setCachedResult(db, rerankCacheKey(rerankQuery, doc.file, model, doc.text, lookupProvider), result.score.toString());
          }
          // Apply score to all files sharing this text
          if (doc) {
            for (const file of textToFiles.get(doc.text)!) cachedResults.set(file, result.score);
          } else {
            cachedResults.set(result.file, result.score);
          }
        }
      }
    }
  }

  // INVOCATION ATOMICITY, unconditionally (codex turn-35 SPEC finding 2): the
  // guard must cover the whole scored invocation, not just cache-derived
  // entries. An all-live pool larger than one batch can be scored by provider
  // A, re-attested to B mid-run, and finish "fully covered" with a MIXED A/B
  // ordering that even a strict caller would accept. If the identity moved at
  // any point, the ENTIRE result set is discarded — strict callers then get
  // RerankCoverageError and their failure guard arbitrates.
  if (!identityUnchanged()) {
    cachedResults.clear();
    cacheServed.clear();
  }

  // Coverage check BEFORE the zero-fill below (health probes + the hook's BUILD-2 ordering
  // seam, via requireLiveCoverage). After the map, an omitted score and a true 0 are
  // indistinguishable, so a partial endpoint would otherwise look fully covered. See
  // RERANKER-HEALTH-GUARD-DESIGN.md §5 (H1/M4).
  if (options?.requireLiveCoverage) {
    const missing = documents.filter(doc => !cachedResults.has(doc.file)).map(doc => doc.file);
    if (missing.length > 0) throw new RerankCoverageError(missing);
  }

  // Return all results sorted by score
  return documents
    .map(doc => ({ file: doc.file, score: cachedResults.get(doc.file) || 0 }))
    .sort((a, b) => b.score - a.score);
}

// =============================================================================
// Document retrieval
// =============================================================================

type DbDocRow = {
  virtual_path: string;
  display_path: string;
  title: string;
  hash: string;
  collection: string;
  path: string;
  modified_at: string;
  body_length: number;
  body?: string;
};

/**
 * Find a document by filename/path, docid (#hash), or with fuzzy matching.
 * Returns document metadata without body by default.
 *
 * Supports:
 * - Virtual paths: clawmem://collection/path/to/file.md
 * - Absolute paths: /path/to/file.md
 * - Relative paths: path/to/file.md
 * - Short docid: #abc123 (first 6 chars of hash)
 */
/** The active document whose display path (`collection/path`) is exactly `displayPath`, or null. */
function findByDisplayPath(db: Database, selectCols: string, displayPath: string): DbDocRow | null {
  return db.prepare(`
    SELECT ${selectCols}
    FROM documents d
    JOIN content ON content.hash = d.hash
    WHERE d.collection || '/' || d.path = ? AND d.active = 1
    LIMIT 1
  `).get(displayPath) as DbDocRow | null;
}

export function findDocument(db: Database, filename: string, options: { includeBody?: boolean } = {}): DocumentResult | DocumentNotFound {
  // 82.3 D7: a selector follows the identifier policy — refused (BomLeadingIdentifierError), never stripped, when the
  // whole text, its collection or its path starts with a byte-order mark. Nothing below changes a code point of it.
  refuseMarkedSelector(filename);
  let filepath = filename;
  const colonMatch = filepath.match(/:(\d+)$/);
  if (colonMatch) {
    filepath = filepath.slice(0, -colonMatch[0].length);
  }

  // Check if this is a docid lookup (#hash or just 6-char hex)
  if (filepath.startsWith('#') || /^[a-f0-9]{6}$/i.test(filepath)) {
    const docidMatch = findDocumentByDocid(db, filepath);
    if (docidMatch) {
      filepath = docidMatch.filepath;
    } else {
      return { error: "not_found", query: filename, similarFiles: [] };
    }
  }

  if (filepath.startsWith('~/')) {
    filepath = homedir() + filepath.slice(1);
  }

  const bodyCol = options.includeBody ? `, content.doc as body` : ``;

  // Build computed columns
  // Note: absoluteFilepath is computed from YAML collections after query
  const selectCols = `
    'clawmem://' || d.collection || '/' || d.path as virtual_path,
    d.collection || '/' || d.path as display_path,
    d.title,
    d.hash,
    d.collection,
    d.modified_at,
    LENGTH(content.doc) as body_length
    ${bodyCol}
  `;

  // Try to match by virtual path first
  let doc = db.prepare(`
    SELECT ${selectCols}
    FROM documents d
    JOIN content ON content.hash = d.hash
    WHERE 'clawmem://' || d.collection || '/' || d.path = ? AND d.active = 1
  `).get(filepath) as DbDocRow | null;

  // Then by the display path (collection/path), exactly
  if (!doc) doc = findByDisplayPath(db, selectCols, filepath);

  // Try fuzzy match by virtual path. A suffix is discovery by pattern: it never resolves to the
  // legacy snapshot, which the exact forms above and below still reach (62.2).
  if (!doc) {
    doc = db.prepare(`
      SELECT ${selectCols}
      FROM documents d
      JOIN content ON content.hash = d.hash
      WHERE 'clawmem://' || d.collection || '/' || d.path LIKE ? AND d.active = 1
        AND ${notLegacyArtifactSql("d", "content.doc")}
      LIMIT 1
    `).get(`%${filepath}`) as DbDocRow | null;
  }

  // Try to match by absolute path (requires looking up collection paths from YAML)
  if (!doc && !filepath.startsWith('clawmem://')) {
    const collections = collectionsListCollections();
    for (const coll of collections) {
      let relativePath: string | null = null;

      // If filepath is absolute and starts with collection path, extract relative part
      if (filepath.startsWith(coll.path + '/')) {
        relativePath = filepath.slice(coll.path.length + 1);
      }
      // Otherwise treat filepath as relative to collection
      else if (!filepath.startsWith('/')) {
        relativePath = filepath;
      }

      if (relativePath) {
        refuseLeadingMark(relativePath, "path");                          // 82.3 D7: the component this reader binds
        doc = db.prepare(`
          SELECT ${selectCols}
          FROM documents d
          JOIN content ON content.hash = d.hash
          WHERE d.collection = ? AND d.path = ? AND d.active = 1
        `).get(coll.name, relativePath) as DbDocRow | null;
        if (doc) break;
      }
    }
  }

  if (!doc) {
    const similar = findSimilarFiles(db, filepath, 5, 5);
    return { error: "not_found", query: filename, similarFiles: similar };
  }

  // Get context using virtual path
  const virtualPath = doc.virtual_path || `clawmem://${doc.collection}/${doc.display_path}`;
  const context = getContextForFile(db, virtualPath);

  return {
    filepath: virtualPath,
    displayPath: doc.display_path,
    title: doc.title,
    context,
    hash: doc.hash,
    docid: getDocid(doc.hash),
    collectionName: doc.collection,
    modifiedAt: doc.modified_at,
    bodyLength: doc.body_length,
    ...(options.includeBody && doc.body !== undefined && { body: doc.body }),
  };
}

/**
 * Get the body content for a document
 * Optionally slice by line range
 */
export function getDocumentBody(db: Database, doc: DocumentResult | { filepath: string }, fromLine?: number, maxLines?: number): string | null {
  const filepath = doc.filepath;

  // Try to resolve document by filepath (absolute or virtual)
  let row: { body: string } | null = null;

  // Try virtual path first
  if (filepath.startsWith('clawmem://')) {
    row = db.prepare(`
      SELECT content.doc as body
      FROM documents d
      JOIN content ON content.hash = d.hash
      WHERE 'clawmem://' || d.collection || '/' || d.path = ? AND d.active = 1
    `).get(filepath) as { body: string } | null;
  }

  // Try absolute path by looking up in YAML collections
  if (!row) {
    const collections = collectionsListCollections();
    for (const coll of collections) {
      if (filepath.startsWith(coll.path + '/')) {
        const relativePath = filepath.slice(coll.path.length + 1);
        row = db.prepare(`
          SELECT content.doc as body
          FROM documents d
          JOIN content ON content.hash = d.hash
          WHERE d.collection = ? AND d.path = ? AND d.active = 1
        `).get(coll.name, relativePath) as { body: string } | null;
        if (row) break;
      }
    }
  }

  // Try collection/path format (e.g., "_clawmem/decisions/foo.md")
  if (!row) {
    const slashIdx = filepath.indexOf('/');
    if (slashIdx > 0) {
      const collection = filepath.slice(0, slashIdx);
      const path = filepath.slice(slashIdx + 1);
      row = db.prepare(`
        SELECT content.doc as body
        FROM documents d
        JOIN content ON content.hash = d.hash
        WHERE d.collection = ? AND d.path = ? AND d.active = 1
      `).get(collection, path) as { body: string } | null;
    }
  }

  if (!row) return null;

  let body = row.body;
  if (fromLine !== undefined || maxLines !== undefined) {
    const lines = body.split('\n');
    const start = (fromLine || 1) - 1;
    const end = maxLines !== undefined ? start + maxLines : lines.length;
    body = lines.slice(start, end).join('\n');
  }

  return body;
}

/**
 * Find multiple documents by glob pattern or comma-separated list
 * Returns documents without body by default (use getDocumentBody to load)
 */
export function findDocuments(
  db: Database,
  pattern: string,
  options: { includeBody?: boolean; maxBytes?: number } = {}
): { docs: MultiGetResult[]; errors: string[] } {
  const isCommaSeparated = pattern.includes(',') && !pattern.includes('*') && !pattern.includes('?');
  const errors: string[] = [];
  const maxBytes = options.maxBytes ?? DEFAULT_MULTI_GET_MAX_BYTES;

  const bodyCol = options.includeBody ? `, content.doc as body` : ``;
  const selectCols = `
    'clawmem://' || d.collection || '/' || d.path as virtual_path,
    d.collection || '/' || d.path as display_path,
    d.title,
    d.hash,
    d.collection,
    d.modified_at,
    LENGTH(content.doc) as body_length
    ${bodyCol}
  `;

  let fileRows: DbDocRow[];

  if (isCommaSeparated) {
    // 82.3 D7: identity-preserving parsing — ASCII padding only is stripped, and EVERY element is checked before
    // the first lookup, so a list with one marked element returns nothing at all.
    const names = parseSelectorList(pattern).map(refuseMarkedSelector);
    fileRows = [];
    for (const name of names) {
      let doc = db.prepare(`
        SELECT ${selectCols}
        FROM documents d
        JOIN content ON content.hash = d.hash
        WHERE 'clawmem://' || d.collection || '/' || d.path = ? AND d.active = 1
      `).get(name) as DbDocRow | null;
      if (!doc) doc = findByDisplayPath(db, selectCols, name);
      if (!doc) {
        // A suffix is discovery by pattern: never the legacy snapshot (62.2).
        doc = db.prepare(`
          SELECT ${selectCols}
          FROM documents d
          JOIN content ON content.hash = d.hash
          WHERE 'clawmem://' || d.collection || '/' || d.path LIKE ? AND d.active = 1
            AND ${notLegacyArtifactSql("d", "content.doc")}
          LIMIT 1
        `).get(`%${name}`) as DbDocRow | null;
      }
      if (doc) {
        fileRows.push(doc);
      } else {
        const similar = findSimilarFiles(db, name, 5, 3);
        let msg = `File not found: ${name}`;
        if (similar.length > 0) {
          msg += ` (did you mean: ${similar.join(', ')}?)`;
        }
        errors.push(msg);
      }
    }
  } else {
    // Glob pattern match
    refuseMarkedSelector(pattern);                                        // 82.3 D7: a glob is a selector too
    const matched = matchFilesByGlob(db, pattern);
    if (matched.length === 0) {
      errors.push(`No files matched pattern: ${pattern}`);
      return { docs: [], errors };
    }
    const virtualPaths = matched.map(m => m.filepath);
    const placeholders = virtualPaths.map(() => '?').join(',');
    fileRows = db.prepare(`
      SELECT ${selectCols}
      FROM documents d
      JOIN content ON content.hash = d.hash
      WHERE 'clawmem://' || d.collection || '/' || d.path IN (${placeholders}) AND d.active = 1
    `).all(...virtualPaths) as DbDocRow[];
  }

  const results: MultiGetResult[] = [];

  for (const row of fileRows) {
    // Get context using virtual path
    const virtualPath = row.virtual_path || `clawmem://${row.collection}/${row.display_path}`;
    const context = getContextForFile(db, virtualPath);

    if (row.body_length > maxBytes) {
      results.push({
        doc: { filepath: virtualPath, displayPath: row.display_path },
        skipped: true,
        skipReason: `File too large (${Math.round(row.body_length / 1024)}KB > ${Math.round(maxBytes / 1024)}KB)`,
      });
      continue;
    }

    results.push({
      doc: {
        filepath: virtualPath,
        displayPath: row.display_path,
        title: row.title || row.display_path.split('/').pop() || row.display_path,
        context,
        hash: row.hash,
        docid: getDocid(row.hash),
        collectionName: row.collection,
        modifiedAt: row.modified_at,
        bodyLength: row.body_length,
        ...(options.includeBody && row.body !== undefined && { body: row.body }),
      },
      skipped: false,
    });
  }

  return { docs: results, errors };
}

// =============================================================================
// Status
// =============================================================================

export function getStatus(db: Database): IndexStatus {
  // Load collections from YAML
  const yamlCollections = collectionsListCollections();

  // Get document counts and last update times for each collection
  const collections = yamlCollections.map(col => {
    const stats = db.prepare(`
      SELECT
        COUNT(*) as active_count,
        MAX(modified_at) as last_doc_update
      FROM documents
      WHERE collection = ? AND active = 1
    `).get(col.name) as { active_count: number; last_doc_update: string | null };

    return {
      name: col.name,
      path: col.path,
      pattern: col.pattern,
      documents: stats.active_count,
      lastUpdated: stats.last_doc_update || isoNow(),
    };
  });

  // Sort by last update time (most recent first)
  collections.sort((a, b) => {
    if (!a.lastUpdated) return 1;
    if (!b.lastUpdated) return -1;
    return new Date(b.lastUpdated).getTime() - new Date(a.lastUpdated).getTime();
  });

  const totalDocs = (db.prepare(`SELECT COUNT(*) as c FROM documents WHERE active = 1`).get() as { c: number }).c;
  const needsEmbedding = getHashesNeedingEmbedding(db);
  const hasVectors = !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'`).get();

  return {
    totalDocuments: totalDocs,
    needsEmbedding,
    hasVectorIndex: hasVectors,
    collections,
  };
}

// =============================================================================
// Snippet extraction
// =============================================================================

export type SnippetResult = {
  line: number;           // 1-indexed line number of best match
  snippet: string;        // The snippet text with diff-style header
  linesBefore: number;    // Lines in document before snippet
  linesAfter: number;     // Lines in document after snippet
  snippetLines: number;   // Number of lines in snippet
};

// Stop words filtered from intent strings before tokenization
const INTENT_STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for",
  "of", "with", "by", "from", "is", "are", "was", "were", "be", "been",
  "being", "have", "has", "had", "do", "does", "did", "will", "would",
  "could", "should", "may", "might", "shall", "can", "about", "how",
  "what", "when", "where", "which", "who", "whom", "why", "this", "that",
  "these", "those", "it", "its", "not", "no", "so", "if", "then", "than",
]);

/** Weight for intent terms relative to query terms (1.0) in snippet scoring */
const INTENT_SNIPPET_WEIGHT = 0.3;

/** Weight for intent terms relative to query terms (1.0) in chunk selection */
export const INTENT_CHUNK_WEIGHT = 0.5;

/**
 * Extract meaningful terms from an intent string, filtering stop words and punctuation.
 */
export function extractIntentTerms(intent: string): string[] {
  return intent.toLowerCase().split(/\s+/)
    .filter(w => w.length > 1 && !INTENT_STOP_WORDS.has(w))
    .map(w => w.replace(/[^a-z0-9-]/g, ""))
    .filter(w => w.length > 1);
}

export function extractSnippet(body: string, query: string, maxLen = 500, chunkPos?: number, intent?: string): SnippetResult {
  const totalLines = body.split('\n').length;
  let searchBody = body;
  let lineOffset = 0;

  if (chunkPos && chunkPos > 0) {
    const contextStart = Math.max(0, chunkPos - 100);
    const contextEnd = Math.min(body.length, chunkPos + maxLen + 100);
    searchBody = body.slice(contextStart, contextEnd);
    if (contextStart > 0) {
      lineOffset = body.slice(0, contextStart).split('\n').length - 1;
    }
  }

  const lines = searchBody.split('\n');
  const queryTerms = query.toLowerCase().split(/\s+/).filter(t => t.length > 0);
  const intentTerms = intent ? extractIntentTerms(intent) : [];
  let bestLine = 0, bestScore = -1;

  for (let i = 0; i < lines.length; i++) {
    const lineLower = (lines[i] ?? "").toLowerCase();
    let score = 0;
    for (const term of queryTerms) {
      if (lineLower.includes(term)) score++;
    }
    // Intent terms nudge snippet selection toward intent-relevant lines
    for (const term of intentTerms) {
      if (lineLower.includes(term)) score += INTENT_SNIPPET_WEIGHT;
    }
    if (score > bestScore) {
      bestScore = score;
      bestLine = i;
    }
  }

  const start = Math.max(0, bestLine - 1);
  const end = Math.min(lines.length, bestLine + 3);
  const snippetLines = lines.slice(start, end);
  let snippetText = snippetLines.join('\n');

  // If we focused on a chunk window and it produced an empty/whitespace-only snippet,
  // fall back to a full-document snippet so we always show something useful.
  if (chunkPos && chunkPos > 0 && snippetText.trim().length === 0) {
    return extractSnippet(body, query, maxLen, undefined, intent);
  }

  if (snippetText.length > maxLen) snippetText = snippetText.substring(0, maxLen - 3) + "...";

  const absoluteStart = lineOffset + start + 1; // 1-indexed
  const snippetLineCount = snippetLines.length;
  const linesBefore = absoluteStart - 1;
  const linesAfter = totalLines - (absoluteStart + snippetLineCount - 1);

  // Format with diff-style header: @@ -start,count @@ (linesBefore before, linesAfter after)
  const header = `@@ -${absoluteStart},${snippetLineCount} @@ (${linesBefore} before, ${linesAfter} after)`;
  const snippet = `${header}\n${snippetText}`;

  return {
    line: lineOffset + bestLine + 1,
    snippet,
    linesBefore,
    linesAfter,
    snippetLines: snippetLineCount,
  };
}

// =============================================================================
// SAME: Session Tracking
// =============================================================================

function insertSessionFn(db: Database, sessionId: string, startedAt: string, machine?: string): void {
  db.prepare(`
    INSERT OR IGNORE INTO session_log (session_id, started_at, machine)
    VALUES (?, ?, ?)
  `).run(sessionId, startedAt, machine ?? null);
}

function updateSessionFn(db: Database, sessionId: string, updates: { endedAt?: string; handoffPath?: string; filesChanged?: string[]; summary?: string }): void {
  const sets: string[] = [];
  const vals: (string | null)[] = [];
  if (updates.endedAt !== undefined) { sets.push("ended_at = ?"); vals.push(updates.endedAt); }
  if (updates.handoffPath !== undefined) { sets.push("handoff_path = ?"); vals.push(updates.handoffPath); }
  if (updates.filesChanged !== undefined) { sets.push("files_changed = ?"); vals.push(JSON.stringify(updates.filesChanged)); }
  if (updates.summary !== undefined) { sets.push("summary = ?"); vals.push(stripLeadingMarks(updates.summary)); }   // 82.3 D7: a session summary is normalised
  if (sets.length === 0) return;
  vals.push(sessionId);
  db.prepare(`UPDATE session_log SET ${sets.join(", ")} WHERE session_id = ?`).run(...vals);
}

function getSessionFn(db: Database, sessionId: string): SessionRecord | null {
  const row = db.prepare(`SELECT * FROM session_log WHERE session_id = ?`).get(sessionId) as any;
  if (!row) return null;
  return {
    sessionId: row.session_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    handoffPath: row.handoff_path,
    machine: row.machine,
    filesChanged: row.files_changed ? JSON.parse(row.files_changed) : [],
    summary: row.summary,
  };
}

function getRecentSessionsFn(db: Database, limit: number): SessionRecord[] {
  const rows = db.prepare(`SELECT * FROM session_log ORDER BY started_at DESC LIMIT ?`).all(limit) as any[];
  return rows.map(row => ({
    sessionId: row.session_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    handoffPath: row.handoff_path,
    machine: row.machine,
    filesChanged: row.files_changed ? JSON.parse(row.files_changed) : [],
    summary: row.summary,
  }));
}

// =============================================================================
// SAME: Context Usage Tracking
// =============================================================================

function insertUsageFn(db: Database, usage: UsageRecord): number {
  // v0.8.1 Ext 6b: write query_text when the column is present AND the
  // caller provided one. The column presence is cached at migration time
  // in contextUsageHasQueryTextCache — missing entries default to false
  // so ad-hoc DBs constructed outside createStore() degrade gracefully
  // to the pre-v0.8.1 INSERT shape.
  const hasQueryText = contextUsageHasQueryTextCache.get(db) ?? false;
  // t62 (codex F61-4): keyed idempotent insert for vault mirror rows. OR
  // IGNORE + the partial unique index turn a retried insert into a no-op,
  // and the conflict path returns the EXISTING row's id so recall events
  // link to the one true mirror.
  const hasDedupe = contextUsageHasDedupeKeyCache.get(db) ?? false;
  const keyed = !!usage.dedupeKey && hasDedupe;
  const cols = ["session_id", "timestamp", "hook_name", "injected_paths", "estimated_tokens", "was_referenced", "turn_index"];
  const vals: (string | number | null)[] = [
    usage.sessionId, usage.timestamp, usage.hookName, JSON.stringify(usage.injectedPaths),
    usage.estimatedTokens, usage.wasReferenced, usage.turnIndex ?? 0,
  ];
  // 82.3 D7: the query text is a normalised field — no leading byte-order mark is stored.
  if (hasQueryText || keyed) { cols.push("query_text"); vals.push(usage.queryText == null ? null : stripLeadingMarks(usage.queryText)); }
  if (keyed) { cols.push("dedupe_key"); vals.push(usage.dedupeKey!); }
  // 62.1 D9 (rev 21/22): every row this version writes carries a writer stamp — on a fenced vault an unstamped insert
  // (an older ClawMem's) fails — and D1's identity columns, which arrive in the same migration.
  if (hasStopStamps(db)) {
    cols.push("writer_stamp", "prompt_sha", "transcript_key", "host", "session_key", "source_usage_id");
    vals.push(freshStamp(), usage.promptSha ?? null, usage.transcriptKey ?? null, usage.host ?? null,
      usage.sessionKey ?? null, usage.sourceUsageId ?? null);
  }
  db.prepare(
    `INSERT ${keyed ? "OR IGNORE " : ""}INTO context_usage (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`
  ).run(...vals);
  if (keyed) {
    const changed = (db.prepare("SELECT changes() AS c").get() as { c: number }).c;
    if (changed !== 1) {
      const existing = db.prepare("SELECT id FROM context_usage WHERE dedupe_key = ?").get(usage.dedupeKey!) as { id: number } | undefined;
      return existing?.id ?? -1;
    }
  }
  // Return the rowid of the just-inserted row for recall event linkage
  const row = db.prepare("SELECT last_insert_rowid() as id").get() as { id: number };
  return row.id;
}

function getUsageForSessionFn(db: Database, sessionId: string): UsageRow[] {
  return db.prepare(`
    SELECT id, session_id AS sessionId, timestamp, hook_name AS hookName,
           injected_paths AS injectedPaths, estimated_tokens AS estimatedTokens,
           was_referenced AS wasReferenced, turn_index AS turnIndex
    FROM context_usage WHERE session_id = ? ORDER BY turn_index, timestamp
  `).all(sessionId) as UsageRow[];
}

function markUsageReferencedFn(db: Database, id: number): void {
  db.prepare(`UPDATE context_usage SET was_referenced = 1 WHERE id = ?`).run(id);
}

/**
 * BUILD-5 t60 (codex F59-2): the surfacing hook writes the alignment/query-
 * history row EARLY (at retrieval commit, paths=[] tokens=0) so turn_index and
 * query_text survive a deadline-skip; the injected paths/tokens are filled in
 * later by the off-process bookkeeping drainer via this UPDATE. Touching only
 * injected_paths/estimated_tokens keeps was_referenced/turn_index/query_text
 * authoritative from their own writers.
 */
function updateUsageInjectionFn(db: Database, id: number, injectedPaths: string[], estimatedTokens: number, expect: { sessionId: string; turnIndex: number }): boolean {
  db.prepare(`UPDATE context_usage SET injected_paths = ?, estimated_tokens = ?
                WHERE id = ? AND session_id = ? AND turn_index = ? AND hook_name = 'context-surfacing'`)
    .run(JSON.stringify(injectedPaths), estimatedTokens, id, expect.sessionId, expect.turnIndex);
  const c = (db.prepare("SELECT changes() AS c").get() as { c: number }).c;
  return c === 1;
}

// =============================================================================
// SAME: Document Metadata Operations
// =============================================================================

function updateDocumentMetaFn(db: Database, docId: number, meta: { domain?: string; workstream?: string; tags?: string; content_type?: string; review_by?: string; confidence?: number; quality_score?: number; authored_at?: string | null }): void {
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  if (meta.domain !== undefined) { sets.push("domain = ?"); vals.push(meta.domain); }
  if (meta.workstream !== undefined) { sets.push("workstream = ?"); vals.push(meta.workstream); }
  if (meta.tags !== undefined) { sets.push("tags = ?"); vals.push(meta.tags); }
  if (meta.content_type !== undefined) { sets.push("content_type = ?"); vals.push(meta.content_type); }
  if (meta.review_by !== undefined) { sets.push("review_by = ?"); vals.push(meta.review_by); }
  if (meta.confidence !== undefined) { sets.push("confidence = ?"); vals.push(meta.confidence); }
  if (meta.quality_score !== undefined) { sets.push("quality_score = ?"); vals.push(meta.quality_score); }
  // §51.1: undefined = leave untouched; explicit null = CLEAR (file-backed
  // frontmatter is authoritative — a removed/invalid authored_at clears the row).
  if (meta.authored_at !== undefined) { sets.push("authored_at = ?"); vals.push(meta.authored_at); }
  if (sets.length === 0) return;
  vals.push(docId);
  db.prepare(`UPDATE documents SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
}

function pinDocumentFn(db: Database, collection: string, path: string, pinned: boolean): void {
  db.prepare(
    "UPDATE documents SET pinned = ? WHERE collection = ? AND path = ? AND active = 1"
  ).run(pinned ? 1 : 0, collection, path);
}

function snoozeDocumentFn(db: Database, collection: string, path: string, until: string | null): void {
  db.prepare(
    "UPDATE documents SET snoozed_until = ? WHERE collection = ? AND path = ? AND active = 1"
  ).run(until, collection, path);
}

function incrementAccessCountFn(db: Database, paths: string[]): void {
  if (paths.length === 0) return;
  const now = isoNow();
  const placeholders = paths.map(() => "?").join(",");
  const st = stampAssign(db, "counter_stamp");   // 62.1 D9: a fenced counter write
  db.prepare(`
    UPDATE documents SET access_count = access_count + 1, last_accessed_at = ?${st.sql}
    WHERE active = 1 AND (collection || '/' || path) IN (${placeholders})
  `).run(now, ...st.args, ...paths);
}

function getDocumentsByTypeFn(db: Database, contentType: string, limit: number = 10, opts?: { orderBy?: "operational" | "effective" }): DocumentRow[] {
  // §51.1 D13: "effective" orders/limits by content time (authorship when known).
  // Content-currency callers must use the returned effectiveAt — not modifiedAt —
  // for ordering, cutoff filtering, and displayed dates. Default stays operational.
  const orderExpr = opts?.orderBy === "effective"
    ? "COALESCE(d.authored_at, d.modified_at)"
    : "d.modified_at";
  return db.prepare(`
    SELECT d.id, d.collection, d.path, d.title, d.hash, d.modified_at as modifiedAt,
           d.authored_at as authoredAt,
           COALESCE(d.authored_at, d.modified_at) as effectiveAt,
           d.domain, d.workstream, d.tags, d.content_type as contentType,
           d.review_by as reviewBy, d.confidence, d.access_count as accessCount,
           LENGTH(c.doc) as bodyLength, d.pinned
    FROM documents d
    JOIN content c ON c.hash = d.hash
    WHERE d.active = 1 AND d.content_type = ? AND ${notLegacyArtifactSql("d", "c.doc")}
    ORDER BY ${orderExpr} DESC
    LIMIT ?
  `).all(contentType, limit) as DocumentRow[];
}

function updateObservationFieldsFn(
  db: Database,
  docPath: string,
  collectionName: string,
  fields: { observation_type?: string; facts?: string; narrative?: string; concepts?: string; files_read?: string; files_modified?: string; skill_name?: string; quality_score?: string; failure_reason?: string }
): void {
  const sets: string[] = [];
  const vals: (string | null)[] = [];
  // 82.3 D7: the scalars are normalised fields — every leading byte-order mark is removed HERE, so every caller is
  // covered and no refusal can follow the insert of the document. The JSON lists start with `[` and need nothing.
  if (fields.observation_type !== undefined) { sets.push("observation_type = ?"); vals.push(stripLeadingMarks(fields.observation_type)); }
  if (fields.facts !== undefined) { sets.push("facts = ?"); vals.push(fields.facts); }
  if (fields.narrative !== undefined) { sets.push("narrative = ?"); vals.push(stripLeadingMarks(fields.narrative)); }
  if (fields.concepts !== undefined) { sets.push("concepts = ?"); vals.push(fields.concepts); }
  if (fields.files_read !== undefined) { sets.push("files_read = ?"); vals.push(fields.files_read); }
  if (fields.files_modified !== undefined) { sets.push("files_modified = ?"); vals.push(fields.files_modified); }
  if (fields.skill_name !== undefined) { sets.push("skill_name = ?"); vals.push(stripLeadingMarks(fields.skill_name)); }
  if (fields.quality_score !== undefined) { sets.push("obs_quality_score = ?"); vals.push(stripLeadingMarks(fields.quality_score)); }
  if (fields.failure_reason !== undefined) { sets.push("failure_reason = ?"); vals.push(stripLeadingMarks(fields.failure_reason)); }
  if (sets.length === 0) return;
  vals.push(collectionName, docPath);
  db.prepare(`UPDATE documents SET ${sets.join(", ")} WHERE collection = ? AND path = ? AND active = 1`).run(...vals);
}

function getStaleDocumentsFn(db: Database, beforeDate: string): DocumentRow[] {
  // Staleness review stays on operational time (§51.1) — authoredAt/effectiveAt
  // are hydrated only so the returned rows satisfy the DocumentRow contract.
  return db.prepare(`
    SELECT d.id, d.collection, d.path, d.title, d.hash, d.modified_at as modifiedAt,
           d.authored_at as authoredAt,
           COALESCE(d.authored_at, d.modified_at) as effectiveAt,
           d.domain, d.workstream, d.tags, d.content_type as contentType,
           d.review_by as reviewBy, d.confidence, d.access_count as accessCount,
           LENGTH(c.doc) as bodyLength
    FROM documents d
    JOIN content c ON c.hash = d.hash
    WHERE d.active = 1 AND d.review_by IS NOT NULL AND d.review_by != '' AND d.review_by <= ?
      AND ${notLegacyArtifactSql("d", "c.doc")}
    ORDER BY d.review_by ASC
  `).all(beforeDate) as DocumentRow[];
}

// =============================================================================
// Beads Integration
// =============================================================================

/**
 * Sync Beads issues from .beads/beads.jsonl into ClawMem.
 * Returns count of synced and newly created issues.
 */
export async function syncBeadsIssues(
  db: Database,
  projectDir: string
): Promise<{ synced: number; created: number; newDocIds: number[] }> {
  const issues = queryBeadsList(projectDir);
  if (issues.length === 0) {
    console.warn(`[beads] No issues returned from bd list in ${projectDir}`);
    return { synced: 0, created: 0, newDocIds: [] };
  }

  let synced = 0;
  let created = 0;
  const newDocIds: number[] = [];

  for (const issue of issues) {
    const docPath = `_clawmem/beads/${issue.id}.md`;
    const { body: docBody, hash } = normalizedContent(formatBeadsIssueAsMarkdown(issue));

    const existingDoc = findActiveDocument(db, 'beads', docPath);

    if (existingDoc) {
      if (existingDoc.hash !== hash) {
        insertContent(db, hash, docBody, isoNow());
        db.prepare(`UPDATE documents SET hash = ?, modified_at = ? WHERE id = ?`)
          .run(hash, isoNow(), existingDoc.id);
      }

      db.prepare(`
        UPDATE beads_issues
        SET status = ?, priority = ?, assignee = ?, last_synced_at = ?
        WHERE beads_id = ?
      `).run(
        issue.status,
        issue.priority,
        issue.assignee || null,
        isoNow(),
        issue.id
      );
      synced++;
    } else {
      insertContent(db, hash, docBody, issue.created_at);
      insertDocument(db, 'beads', docPath, issue.title, hash, issue.created_at, issue.created_at);

      const newDoc = findActiveDocument(db, 'beads', docPath);
      if (!newDoc) {
        console.warn(`[beads] Failed to insert document for ${issue.id}`);
        continue;
      }

      db.prepare(`
        INSERT INTO beads_issues (
          beads_id, doc_id, issue_type, status, priority, tags,
          assignee, parent_id, created_at, closed_at, last_synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        issue.id,
        newDoc.id,
        issue.type || issue.issue_type || "task",
        issue.status,
        issue.priority,
        JSON.stringify(issue.labels || issue.tags || []),
        issue.assignee || null,
        issue.parent || null,
        issue.created_at,
        issue.closed_at || null,
        isoNow()
      );

      newDocIds.push(newDoc.id);
      created++;
    }
  }

  // Second pass: insert all dependencies from Dolt (richer than legacy blocks-only)
  for (const issue of issues) {
    if (!issue.dependencies || issue.dependencies.length === 0) continue;
    for (const dep of issue.dependencies) {
      db.prepare(`
        INSERT OR IGNORE INTO beads_dependencies (source_id, target_id, dep_type, created_at)
        VALUES (?, ?, ?, ?)
      `).run(dep.issue_id, dep.depends_on_id, dep.type, dep.created_at || isoNow());
    }
  }

  // Third pass: bridge beads_dependencies → memory_relations for MAGMA graph traversal
  const depTypeMap: Record<string, string> = {
    'blocks': 'causal',
    'conditional-blocks': 'causal',
    'waits-for': 'causal',
    'caused-by': 'causal',
    'discovered-from': 'supporting',
    'supersedes': 'supporting',
    'duplicates': 'supporting',
    'relates-to': 'semantic',
    'related': 'semantic',
    'parent-child': 'semantic',
  };

  const allDeps = db.prepare(`SELECT source_id, target_id, dep_type FROM beads_dependencies`).all() as {
    source_id: string; target_id: string; dep_type: string;
  }[];

  for (const dep of allDeps) {
    const relationType = depTypeMap[dep.dep_type] || 'semantic';

    const sourceRow = db.prepare(`SELECT doc_id FROM beads_issues WHERE beads_id = ?`).get(dep.source_id) as { doc_id: number } | undefined;
    const targetRow = db.prepare(`SELECT doc_id FROM beads_issues WHERE beads_id = ?`).get(dep.target_id) as { doc_id: number } | undefined;

    if (sourceRow && targetRow) {
      // v0.8.3 (§1.3): mirror of insertRelation self-loop guard. Beads can
      // theoretically express a self-dependency (e.g. a `relates-to` edge
      // from an issue to itself); skip those before they land in the graph.
      if (sourceRow.doc_id === targetRow.doc_id) continue;
      db.prepare(`
        INSERT OR IGNORE INTO memory_relations (source_id, target_id, relation_type, weight, metadata, created_at)
        VALUES (?, ?, ?, 1.0, ?, ?)
      `).run(
        sourceRow.doc_id,
        targetRow.doc_id,
        relationType,
        JSON.stringify({ origin: 'beads', dep_type: dep.dep_type }),
        isoNow()
      );
    }
  }

  return { synced, created, newDocIds };
}

/**
 * Export for MCP tool registration.
 */
export { detectBeadsProject };

// =============================================================================
// MAGMA Graph Building
// =============================================================================

/**
 * Build temporal backbone - connect documents in chronological order.
 * Returns number of edges created.
 */
/**
 * Count edges of one relation type whose BOTH endpoints are still active.
 *
 * The graph builders only ever operate on active documents, so a raw `COUNT(*)` over
 * `memory_relations` reports edges the live graph no longer contains — deactivating one
 * endpoint left the reported total unchanged while the active graph had shrunk. Counting the
 * same population the builders work on is what makes "N new, M total" internally consistent.
 *
 * Lives here rather than inline at each caller so the MCP tool and the REST endpoint cannot
 * drift apart: they previously carried separate copies of this query.
 */
export function countActiveRelations(db: Database, relationType: string): number {
  return (db.prepare(
    `SELECT COUNT(*) c FROM memory_relations r
       JOIN documents src ON src.id = r.source_id AND src.active = 1
       JOIN documents tgt ON tgt.id = r.target_id AND tgt.active = 1
     WHERE r.relation_type = ?`,
  ).get(relationType) as { c: number }).c;
}

export function buildTemporalBackbone(db: Database): number {
  // Get all documents ordered by creation time. The legacy pre-compaction snapshot is never a graph
  // node (62.2): the backbone steps over it.
  const docs = db.prepare(`
    SELECT id, created_at, modified_at
    FROM documents
    WHERE active = 1 AND ${notLegacyArtifactSql("documents")}
    ORDER BY created_at ASC
  `).all() as { id: number; created_at: string; modified_at: string }[];

  let edges = 0;

  // Create temporal edges between consecutive documents
  for (let i = 1; i < docs.length; i++) {
    const prev = docs[i - 1]!;
    const curr = docs[i]!;

    // Count rows SQLite actually wrote — `INSERT OR IGNORE` suppresses conflicts,
    // so an attempt counter reports edges that were never persisted.
    edges += db.prepare(`
      INSERT OR IGNORE INTO memory_relations (source_id, target_id, relation_type, weight, created_at)
      VALUES (?, ?, 'temporal', 1.0, ?)
    `).run(prev.id, curr.id, isoNow()).changes;
  }

  return edges;
}

/**
 * Build semantic graph from existing embeddings.
 * Connects documents with similarity > threshold.
 * Returns number of edges created.
 */
/**
 * What a build of the similarity links did (v0.43.7, 82.2 D4): the edges written, and the neighbour rows whose
 * distance was not usable — skipped and counted (a row SQL itself excluded, a NULL distance, is not counted).
 */
export interface SemanticGraphBuild { edges: number; vectorFaults: number }

export async function buildSemanticGraph(db: Database, threshold: number = 0.7): Promise<number> {
  const built = await buildSemanticGraphDetailed(db, threshold);
  if (built.vectorFaults > 0) {
    console.warn(`[clawmem] the similarity-link build skipped ${built.vectorFaults} neighbour row(s) whose distance is not usable; \`clawmem doctor\` lists the stored vectors`);
  }
  return built.edges;
}

export async function buildSemanticGraphDetailed(
  db: Database,
  threshold: number = 0.7
): Promise<SemanticGraphBuild> {
  // v0.43.7 (82.2 D5): the threshold has its documented domain [0, 1]. Outside it nothing is built — a negative
  // threshold is the only way a negative similarity was ever stored as a relation weight.
  assertSemanticThreshold(threshold);
  // Query all documents with embeddings. The legacy pre-compaction snapshot is never a graph node,
  // as a source or as a neighbour (62.2).
  const docs = db.prepare(`
    SELECT DISTINCT d.id, d.hash
    FROM documents d
    JOIN content_vectors cv ON d.hash = cv.hash
    WHERE d.active = 1 AND cv.seq = 0 AND ${notLegacyArtifactSql("d")}
  `).all() as { id: number; hash: string }[];

  let edges = 0;
  let vectorFaults = 0;

  // For each document, find similar neighbors
  for (let i = 0; i < docs.length; i++) {
    const doc1 = docs[i]!;

    // Find similar documents above threshold
    const similar = db.prepare(`
      SELECT
        d2.id as target_id,
        vec_distance_cosine(v1.embedding, v2.embedding) as distance
      FROM vectors_vec v1, vectors_vec v2
      JOIN documents d2 ON v2.hash_seq = d2.hash || '_0'
      WHERE v1.hash_seq = ? || '_0'
        AND d2.id != ?
        AND d2.active = 1
        AND ${notLegacyArtifactSql("d2")}
        AND vec_distance_cosine(v1.embedding, v2.embedding) IS NOT NULL
        AND vec_distance_cosine(v1.embedding, v2.embedding) < ?
      ORDER BY distance
      LIMIT 10
    `).all(doc1.hash, doc1.id, 1 - threshold) as { target_id: number; distance: unknown }[];

    for (const sim of similar) {
      // v0.43.7 (82.2 D4): the one distance predicate. What it refuses (an infinity, a value outside [0, 2]) is
      // skipped and counted; what it accepts is clamped, so the stored weight is a similarity in [-1, 1].
      const distance = usableDistance(sim.distance);
      if (distance === null) { vectorFaults++; continue; }
      const similarity = 1 - distance;
      // Count rows SQLite actually wrote, matching buildTemporalBackbone — the two
      // counters feed one `build_graphs` response and must report the same unit.
      edges += db.prepare(`
        INSERT OR IGNORE INTO memory_relations (source_id, target_id, relation_type, weight, created_at)
        VALUES (?, ?, 'semantic', ?, ?)
      `).run(doc1.id, sim.target_id, similarity, isoNow()).changes;
    }
  }

  return { edges, vectorFaults };
}

// =============================================================================
// A-MEM: Causal Graph Traversal
// =============================================================================

/** One projected fact-pair witness on a causal edge (s342). Legacy witnesses
 *  (ordinals = -1) carry pre-cut evidence whose fact ordinals are unknowable. */
export type CausalWitness = {
  sourceFactOrdinal: number;
  targetFactOrdinal: number;
  sourceFact: string | null;
  targetFact: string | null;
  reasoning: string;
  confidence: number;
  /** created_at of the max-confidence sighting for this ordinal pair. */
  strongestAt: string;
  /** most recent sighting created_at for this ordinal pair — distinct from strongestAt. */
  lastSeenAt: string;
  legacy: boolean;
};

/** Directed causal edge record: invariant physical edge identity
 *  (sourceDocId → targetDocId) with traversal provenance kept SEPARATE
 *  (predecessorDocId/depth/direction) — consumers never invert fields. */
export type CausalEdgeRecord = {
  sourceDocId: number;
  targetDocId: number;
  /** The far endpoint this hop reached (== targetDocId outbound, sourceDocId inbound). */
  docId: number;
  title: string;
  filepath: string;
  predecessorDocId: number;
  depth: number;
  direction: 'causes' | 'caused_by';
  weight: number;
  /** Distinct ordinal-pair witnesses on this edge (witnesses lists the top 3). */
  evidenceCount: number;
  witnesses: CausalWitness[];
  /** true when witnesses were synthesized in-memory from pre-cut edge metadata. */
  legacy: boolean;
};

export type CausalEdgesResult = { edges: CausalEdgeRecord[]; truncated: boolean };

/** Combined budget across BOTH directions; the reader fetches budget+1 per
 *  direction as an overflow probe so `truncated` is truthful. */
export const CAUSAL_READER_MAX_EDGES = 50;
export const CAUSAL_READER_MAX_WITNESSES = 3;

type RawEdge = {
  sourceDocId: number;
  targetDocId: number;
  docId: number;
  title: string;
  filepath: string;
  predecessorDocId: number;
  depth: number;
  direction: 'causes' | 'caused_by';
  weight: number;
  metadata: string | null;
  edgeCreatedAt: string | null;
};

/** Deterministic total order for results AND truncation:
 *  (depth, weight DESC, sourceDocId, targetDocId, direction). */
function compareCausalEdges(a: RawEdge, b: RawEdge): number {
  return a.depth - b.depth
    || b.weight - a.weight
    || a.sourceDocId - b.sourceDocId
    || a.targetDocId - b.targetDocId
    || a.direction.localeCompare(b.direction);
}

/** Iterative bounded traversal, level-synchronous across BOTH directions so the
 *  retained set is the globally-first `probeLimit` edges under the reader's
 *  total order — (depth, weight DESC, sourceDocId, targetDocId, direction) —
 *  never an ID-arrival-order sample of one direction. Per level, each
 *  direction's SQL contributes its top `remaining` edges by weight (sufficient:
 *  the global top-R at one depth needs at most R from either direction), the
 *  level competes as one pool, and only KEPT edges extend the next frontier —
 *  a dropped edge never sponsors deeper traversal it wouldn't explain.
 *
 *  Eligibility (`active = 1 AND invalidated_at IS NULL`) is enforced on EVERY
 *  expansion, so an invalidated document stops traversal through it — never
 *  just hidden from output. Each node expands at most once per direction
 *  (cycle-safe); distinct edges all surface, so diamond paths keep every real
 *  edge. Titles are display-bounded so base responses stay under the wire
 *  ceiling by construction. */
function collectCausalEdges(
  db: Database,
  anchorId: number,
  dirs: Array<'causes' | 'caused_by'>,
  maxDepth: number,
  probeLimit: number,
): RawEdge[] {
  const edges: RawEdge[] = [];
  const seen = new Set<string>();
  const state = dirs.map(dir => ({
    dir,
    frontier: [anchorId] as number[],
    expanded: new Set<number>([anchorId]),
  }));

  for (let depth = 1; depth <= maxDepth && edges.length < probeLimit; depth++) {
    const remaining = probeLimit - edges.length;
    const level: RawEdge[] = [];
    for (const st of state) {
      if (st.frontier.length === 0) continue;
      const outbound = st.dir === 'causes';
      const nearCol = outbound ? 'source_id' : 'target_id';
      const farCol = outbound ? 'target_id' : 'source_id';
      const placeholders = st.frontier.map(() => '?').join(',');
      const rows = db.prepare(
        `SELECT mr.source_id, mr.target_id, mr.weight, mr.metadata,
                mr.created_at AS edge_created_at,
                d.title, d.collection || '/' || d.path AS filepath
         FROM memory_relations mr
         JOIN documents d ON d.id = mr.${farCol}
         WHERE mr.${nearCol} IN (${placeholders})
           AND mr.relation_type = 'causal'
           AND d.active = 1 AND d.invalidated_at IS NULL
           AND ${notLegacyArtifactSql("d")}
         ORDER BY COALESCE(mr.weight, 1.0) DESC, mr.source_id, mr.target_id
         LIMIT ?`,
      ).all(...st.frontier, remaining) as Array<{
        source_id: number; target_id: number; weight: number | null;
        metadata: string | null; edge_created_at: string | null;
        title: string; filepath: string;
      }>;
      for (const row of rows) {
        const far = outbound ? row.target_id : row.source_id;
        const near = outbound ? row.source_id : row.target_id;
        level.push({
          sourceDocId: row.source_id,
          targetDocId: row.target_id,
          docId: far,
          title: row.title.slice(0, 300),
          filepath: row.filepath,
          predecessorDocId: near,
          depth,
          direction: st.dir,
          weight: row.weight ?? 1.0,
          metadata: row.metadata,
          edgeCreatedAt: row.edge_created_at,
        });
      }
    }

    // One pool per level: both directions compete under the total order.
    level.sort(compareCausalEdges);
    const kept: RawEdge[] = [];
    for (const e of level) {
      if (edges.length + kept.length >= probeLimit) break;
      const key = `${e.sourceDocId}:${e.targetDocId}:${e.direction}`;
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(e);
    }
    edges.push(...kept);

    let anyFrontier = false;
    for (const st of state) {
      const next: number[] = [];
      for (const e of kept) {
        if (e.direction !== st.dir) continue;
        if (!st.expanded.has(e.docId)) {
          st.expanded.add(e.docId);
          next.push(e.docId);
        }
      }
      next.sort((a, b) => a - b);
      st.frontier = next;
      if (next.length > 0) anyFrontier = true;
    }
    if (!anyFrontier) break;
  }
  return edges;
}

type ProjectedWitnessRow = {
  source_id: number; target_id: number;
  source_fact_ordinal: number; target_fact_ordinal: number;
  source_fact: string | null; target_fact: string | null;
  reasoning: string; confidence: number; legacy: number;
  created_at: string; last_seen_at: string;
  pair_rank: number; evidence_count: number;
};

/** SQL-side witness projection: per ordinal pair the max-confidence sighting
 *  wins (tie → latest created_at, then highest id), pairs rank by projected
 *  confidence, and only the top CAUSAL_READER_MAX_WITNESSES rows per edge —
 *  plus an honest per-edge evidence_count — cross into JS. Sightings are
 *  append-only forever (recurrence appends by design), so the reader must
 *  never hydrate an edge's complete history into memory. */
function projectedWitnessSql(edgeTupleCount: number): string {
  const valueTuples = Array.from({ length: edgeTupleCount }, () => '(?, ?)').join(',');
  return `
    WITH pair_proj AS (
      SELECT source_id, target_id, source_fact_ordinal, target_fact_ordinal,
             source_fact, target_fact, reasoning, confidence, legacy, created_at,
             ROW_NUMBER() OVER (
               PARTITION BY source_id, target_id, source_fact_ordinal, target_fact_ordinal
               ORDER BY confidence DESC, created_at DESC, id DESC) AS rn,
             MAX(created_at) OVER (
               PARTITION BY source_id, target_id, source_fact_ordinal, target_fact_ordinal) AS last_seen_at
      FROM causal_witness_sightings
      WHERE (source_id, target_id) IN (VALUES ${valueTuples})
    ),
    ranked AS (
      SELECT *,
             ROW_NUMBER() OVER (
               PARTITION BY source_id, target_id
               ORDER BY confidence DESC, source_fact_ordinal, target_fact_ordinal) AS pair_rank,
             COUNT(*) OVER (PARTITION BY source_id, target_id) AS evidence_count
      FROM pair_proj WHERE rn = 1
    )
    SELECT source_id, target_id, source_fact_ordinal, target_fact_ordinal,
           source_fact, target_fact, reasoning, confidence, legacy, created_at,
           last_seen_at, pair_rank, evidence_count
    FROM ranked WHERE pair_rank <= ${CAUSAL_READER_MAX_WITNESSES}`;
}

/** Lazy read-through for untouched pre-cut edges: synthesize one legacy display
 *  witness — via the SAME validity rule the writer and census apply
 *  (`parseLegacyEdgeWitness`), so no surface calls an edge valid that another
 *  refuses. Never written; invalid evidence yields NO witness. */
function synthesizeLegacyWitness(edge: RawEdge): CausalWitness | null {
  const parsed = parseLegacyEdgeWitness({ weight: edge.weight, metadata: edge.metadata });
  if (!parsed) return null;
  return {
    sourceFactOrdinal: -1,
    targetFactOrdinal: -1,
    sourceFact: parsed.sourceFact,
    targetFact: parsed.targetFact,
    reasoning: parsed.reasoning,
    confidence: parsed.confidence,
    strongestAt: edge.edgeCreatedAt ?? '',
    lastSeenAt: edge.edgeCreatedAt ?? '',
    legacy: true,
  };
}

/**
 * s342 causal reader: evidence-preserving directed edge traversal.
 *
 * Returns directed edge records — invariant sourceDocId/targetDocId with
 * traversal predecessor/depth/direction separate — each carrying up to
 * CAUSAL_READER_MAX_WITNESSES projected fact-pair witnesses. One combined
 * CAUSAL_READER_MAX_EDGES budget spans both directions, with an overflow probe
 * for a truthful `truncated` flag. Multi-hop CHAIN quality is explicitly
 * experimental (canon fence): depth > 1 records are per-edge evidence, never a
 * verified chain.
 */
export function findCausalLinks(
  db: Database,
  docId: number,
  direction: 'causes' | 'caused_by' | 'both' = 'both',
  maxDepth: number = 5
): CausalEdgesResult {
  if (maxDepth < 1) maxDepth = 1;
  if (maxDepth > 10) maxDepth = 10;

  // Anchor eligibility: an inactive or invalidated anchor yields nothing.
  const anchor = db.prepare(
    `SELECT 1 FROM documents WHERE id = ? AND active = 1 AND invalidated_at IS NULL`,
  ).get(docId);
  if (!anchor) return { edges: [], truncated: false };

  const probeLimit = CAUSAL_READER_MAX_EDGES + 1;
  const dirs: Array<'causes' | 'caused_by'> =
    direction === 'both' ? ['causes', 'caused_by'] : [direction];

  const collected = collectCausalEdges(db, docId, dirs, maxDepth, probeLimit);
  collected.sort(compareCausalEdges);
  const truncated = collected.length > CAUSAL_READER_MAX_EDGES;
  const kept = truncated ? collected.slice(0, CAUSAL_READER_MAX_EDGES) : collected;

  // Witness hydration: ONE query over the retained edge set, projected in SQL —
  // at most CAUSAL_READER_MAX_WITNESSES rows per edge reach JS regardless of
  // how many sightings history has accumulated.
  const witnessesByEdge = new Map<string, ProjectedWitnessRow[]>();
  const distinctEdges = [...new Map(kept.map(e => [`${e.sourceDocId}:${e.targetDocId}`, e])).values()];
  if (distinctEdges.length > 0) {
    const params = distinctEdges.flatMap(e => [e.sourceDocId, e.targetDocId]);
    const rows = db.prepare(projectedWitnessSql(distinctEdges.length)).all(...params) as ProjectedWitnessRow[];
    for (const row of rows) {
      const key = `${row.source_id}:${row.target_id}`;
      const list = witnessesByEdge.get(key) ?? [];
      list.push(row);
      witnessesByEdge.set(key, list);
    }
  }

  const edges: CausalEdgeRecord[] = kept.map(edge => {
    const projected = witnessesByEdge.get(`${edge.sourceDocId}:${edge.targetDocId}`);
    if (projected && projected.length > 0) {
      projected.sort((a, b) => a.pair_rank - b.pair_rank);
      return {
        sourceDocId: edge.sourceDocId,
        targetDocId: edge.targetDocId,
        docId: edge.docId,
        title: edge.title,
        filepath: edge.filepath,
        predecessorDocId: edge.predecessorDocId,
        depth: edge.depth,
        direction: edge.direction,
        weight: edge.weight,
        evidenceCount: projected[0]!.evidence_count,
        witnesses: projected.map(w => ({
          sourceFactOrdinal: w.source_fact_ordinal,
          targetFactOrdinal: w.target_fact_ordinal,
          sourceFact: w.source_fact,
          targetFact: w.target_fact,
          reasoning: w.reasoning,
          confidence: w.confidence,
          strongestAt: w.created_at,
          lastSeenAt: w.last_seen_at,
          legacy: w.legacy === 1,
        })),
        legacy: false,
      };
    }
    const synthesized = synthesizeLegacyWitness(edge);
    return {
      sourceDocId: edge.sourceDocId,
      targetDocId: edge.targetDocId,
      docId: edge.docId,
      title: edge.title,
      filepath: edge.filepath,
      predecessorDocId: edge.predecessorDocId,
      depth: edge.depth,
      direction: edge.direction,
      weight: edge.weight,
      evidenceCount: synthesized ? 1 : 0,
      witnesses: synthesized ? [synthesized] : [],
      legacy: true,
    };
  });

  return { edges, truncated };
}

// =============================================================================
// A-MEM: Memory Evolution Timeline
// =============================================================================

export type EvolutionEntry = {
  version: number;
  triggeredBy: {
    docId: number;
    title: string;
    filepath: string;
  };
  previousKeywords: string[] | null;
  newKeywords: string[] | null;
  previousContext: string | null;
  newContext: string | null;
  reasoning: string | null;
  createdAt: string;
};

export function getEvolutionTimeline(
  db: Database,
  docId: number,
  limit: number = 10
): EvolutionEntry[] {
  if (limit < 1) limit = 1;
  if (limit > 100) limit = 100;

  // Naming the focus document does not name its triggers: an entry the legacy snapshot triggered is
  // dropped before the limit, and so is every later entry until the note's reset marker, since those
  // carried the snapshot's text forward (62.2, `notLegacyTaintedEvolutionSql`).
  const query = `
    SELECT
      e.version,
      e.triggered_by,
      d.title as trigger_title,
      d.collection || '/' || d.path as trigger_filepath,
      e.previous_keywords,
      e.new_keywords,
      e.previous_context,
      e.new_context,
      e.reasoning,
      e.created_at
    FROM memory_evolution e
    JOIN documents d ON d.id = e.triggered_by
    WHERE e.memory_id = ?
      AND d.active = 1
      AND ${notLegacyTaintedEvolutionSql("e")}
    ORDER BY e.created_at DESC
    LIMIT ?
  `;

  const rows = db.prepare(query).all(docId, limit) as Array<{
    version: number;
    triggered_by: number;
    trigger_title: string;
    trigger_filepath: string;
    previous_keywords: string | null;
    new_keywords: string | null;
    previous_context: string | null;
    new_context: string | null;
    reasoning: string | null;
    created_at: string;
  }>;

  return rows.map(row => {
    // Parse JSON keywords if present
    let prevKeywords: string[] | null = null;
    let newKeywords: string[] | null = null;

    try {
      prevKeywords = row.previous_keywords ? JSON.parse(row.previous_keywords) : null;
    } catch (e) {
      console.error('[amem] Failed to parse previous_keywords:', e);
    }

    try {
      newKeywords = row.new_keywords ? JSON.parse(row.new_keywords) : null;
    } catch (e) {
      console.error('[amem] Failed to parse new_keywords:', e);
    }

    return {
      version: row.version,
      triggeredBy: {
        docId: row.triggered_by,
        title: row.trigger_title,
        filepath: row.trigger_filepath,
      },
      previousKeywords: prevKeywords,
      newKeywords: newKeywords,
      previousContext: row.previous_context,
      newContext: row.new_context,
      reasoning: row.reasoning,
      createdAt: row.created_at,
    };
  });
}

// ---------------------------------------------------------------------------
// Lifecycle management functions
// ---------------------------------------------------------------------------

function getArchiveCandidatesFn(
  db: Database,
  policy: import("./collections.ts").LifecyclePolicy
): { id: number; collection: string; path: string; title: string; modified_at: string; last_accessed_at: string | null; content_type: string }[] {
  const now = toDate(epochNow());
  const defaultDays = policy.archive_after_days;
  // 62.1 D9: the recompute's staggered grace — a document whose access_grace_until is still ahead is not access-stale
  // (the recompute reset access to verified references only; the grace keeps recently used documents from archiving).
  const graced = hasStopStamps(db);

  const rows = db.prepare(`
    SELECT id, collection, path, title, modified_at, last_accessed_at, content_type${graced ? ", access_grace_until" : ""}
    FROM documents
    WHERE active = 1 AND pinned = 0
      AND (snoozed_until IS NULL OR snoozed_until = '' OR snoozed_until <= ?)
  `).all(now.toISOString()) as any[];

  const candidates: any[] = [];
  for (const row of rows) {
    if (policy.exempt_collections.includes(row.collection)) continue;

    const typeOverride = policy.type_overrides[row.content_type];
    if (typeOverride === null) continue;
    const thresholdDays = typeOverride ?? defaultDays;

    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - thresholdDays);
    const cutoffStr = cutoff.toISOString();

    const modifiedStale = row.modified_at <= cutoffStr;
    const inGrace = typeof row.access_grace_until === "string" && row.access_grace_until > now.toISOString();
    const accessedStale = !inGrace && (!row.last_accessed_at || row.last_accessed_at <= cutoffStr);

    if (modifiedStale && accessedStale) {
      const { access_grace_until: _grace, ...candidate } = row;
      candidates.push(candidate);
    }
  }

  return candidates;
}

function restoreArchivedDocumentsFn(
  db: Database,
  filter: { ids?: number[]; collection?: string; sinceDate?: string }
): number {
  let where = "WHERE active = 0 AND archived_at IS NOT NULL";
  const params: any[] = [];

  if (filter.ids?.length) {
    const placeholders = filter.ids.map(() => "?").join(",");
    where += ` AND id IN (${placeholders})`;
    params.push(...filter.ids);
  }
  if (filter.collection) {
    where += " AND collection = ?";
    params.push(filter.collection);
  }
  if (filter.sinceDate) {
    where += " AND archived_at >= ?";
    params.push(filter.sinceDate);
  }

  // Same trigger-inflation problem as archiveDocuments: `.changes` counts the
  // `documents_fts` shadow writes too. Count the matching rows explicitly instead.
  return db.transaction(() => {
    const ids = (db.prepare(`SELECT id FROM documents ${where}`).all(...params) as { id: number }[]).map(r => r.id);
    db.prepare(`UPDATE documents SET active = 1, archived_at = NULL, deactivated_reason = NULL ${where}`).run(...params);
    // 62.1 D4: a restored session document is brought up to date from its items (a handoff is marked render_needed).
    if (ids.length > 0 && hasStopStamps(db)) reconcileRestoredSessionDocs(db, ids);
    return ids.length;
  })();
}

// NOTE: `purgeArchivedDocumentsFn` was removed in v0.30.0. It ran
// `DELETE FROM documents WHERE active = 0 AND archived_at <= ?` — the only operation in
// ClawMem that destroyed a row rather than deactivating it, and therefore the only one
// with no restore path. It was reachable from an agent-invoked MCP tool, from an
// unattended SessionStart hook, and from the CLI.
//
// ClawMem no longer physically deletes document rows from ANY code path. Retention is
// archival, which `restoreArchivedDocuments` reverses. Reclaiming disk space is an
// out-of-band operator action on the SQLite file, explicitly outside ClawMem's mutation
// contract — deliberately NOT an affordance this package offers, because any in-process
// or CLI credential is equally available to the coding agent the package serves.
//
// A supported retention design (reversible quarantine with a protected window) is tracked
// separately. Do not reintroduce a hard delete here without it.

function getLifecycleStatsFn(db: Database): {
  active: number; archived: number; forgotten: number;
  pinned: number; snoozed: number;
  neverAccessed: number; oldestAccess: string | null;
  deactivation_reasons: { absent: number; forget: number; archive: number; unknown_legacy: number };
} {
  // Reason-aware contract: `forgotten` counts the rows deactivated by forget (deactivated_reason
  // 'forget'). It used to count every inactive row without archived_at, which also swept in
  // documents whose file disappeared ('absent') and rows deactivated before v0.31.0 recorded a
  // cause. `deactivation_reasons` partitions the inactive rows exhaustively and disjointly:
  // absent · forget · archive (reason 'archive', or no recognised reason with archived_at set) ·
  // unknown_legacy (no recognised reason, no archived_at). A legacy row is reported as unknown
  // rather than reclassified: that its file is absent now says nothing about why it was deactivated.
  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) as active,
      SUM(CASE WHEN active = 0 AND archived_at IS NOT NULL THEN 1 ELSE 0 END) as archived,
      SUM(CASE WHEN active = 0 AND deactivated_reason = 'forget' THEN 1 ELSE 0 END) as forgotten,
      SUM(CASE WHEN active = 0 AND deactivated_reason = 'absent' THEN 1 ELSE 0 END) as r_absent,
      SUM(CASE WHEN active = 0 AND (deactivated_reason = 'archive' OR ((deactivated_reason IS NULL OR deactivated_reason NOT IN ('absent','forget')) AND archived_at IS NOT NULL)) THEN 1 ELSE 0 END) as r_archive,
      SUM(CASE WHEN active = 0 AND archived_at IS NULL AND (deactivated_reason IS NULL OR deactivated_reason NOT IN ('absent','forget','archive')) THEN 1 ELSE 0 END) as r_unknown,
      SUM(CASE WHEN active = 1 AND pinned = 1 THEN 1 ELSE 0 END) as pinned,
      SUM(CASE WHEN active = 1 AND snoozed_until IS NOT NULL AND snoozed_until > datetime('now') THEN 1 ELSE 0 END) as snoozed,
      SUM(CASE WHEN active = 1 AND last_accessed_at IS NULL THEN 1 ELSE 0 END) as neverAccessed,
      MIN(CASE WHEN active = 1 AND last_accessed_at IS NOT NULL THEN last_accessed_at END) as oldestAccess
    FROM documents
  `).get() as any;

  return {
    active: row?.active ?? 0,
    archived: row?.archived ?? 0,
    forgotten: row?.forgotten ?? 0,
    pinned: row?.pinned ?? 0,
    snoozed: row?.snoozed ?? 0,
    neverAccessed: row?.neverAccessed ?? 0,
    oldestAccess: row?.oldestAccess ?? null,
    deactivation_reasons: {
      absent: row?.r_absent ?? 0,
      forget: row?.forgotten ?? 0,
      archive: row?.r_archive ?? 0,
      unknown_legacy: row?.r_unknown ?? 0,
    },
  };
}

function searchArchivedFn(
  db: Database,
  query: string,
  limit: number = 20
): { id: number; collection: string; path: string; title: string; archived_at: string; score: number }[] {
  const likePattern = `%${query}%`;
  const rows = db.prepare(`
    SELECT d.id, d.collection, d.path, d.title, d.archived_at
    FROM documents d
    LEFT JOIN content c ON c.hash = d.hash
    WHERE d.active = 0 AND d.archived_at IS NOT NULL
      AND (d.title LIKE ? OR d.path LIKE ? OR d.collection LIKE ? OR c.doc LIKE ?)
    LIMIT ?
  `).all(likePattern, likePattern, likePattern, likePattern, limit) as any[];

  return rows.map((r: any) => ({
    id: r.id, collection: r.collection, path: r.path, title: r.title,
    archived_at: r.archived_at, score: 1.0,
  }));
}

// =============================================================================
// Vault-aware store resolution
// =============================================================================

/**
 * Resolve a store by vault name. If no vault is specified, returns the default store.
 * Named vaults are configured via config.yaml or CLAWMEM_VAULTS env var.
 *
 * @param vault  - Named vault (e.g., "work", "personal"). Omit for default.
 * @param opts   - Store options (readonly, busyTimeout)
 */
export function resolveStore(
  vault?: string,
  opts?: { readonly?: boolean; busyTimeout?: number }
): Store {
  if (!vault) {
    return createStore(undefined, opts);
  }

  const vaultPath = getVaultPath(vault);
  if (!vaultPath) {
    throw new Error(
      `Unknown vault: "${vault}". Configure it via CLAWMEM_VAULTS env var ` +
      `or in ~/.config/clawmem/config.yaml under "vaults:".`
    );
  }

  return createStore(vaultPath, opts);
}
