/**
 * ClawMem Consolidation Worker
 *
 * Three-phase background worker:
 * 1. A-MEM backfill: enriches documents missing memory notes
 * 2. 3-tier consolidation: synthesizes clusters of related observations
 *    into higher-order consolidated observations with proof counts and trends
 * 3. Deductive synthesis: combines related recent observations into
 *    first-class deductive documents with source provenance
 *
 * Pattern H from ENHANCEMENT-PLAN.md (source: Hindsight consolidator.py)
 * Deductive synthesis inspired by Honcho's Dreamer deduction specialist.
 */

import type { Store } from "./store.ts";
import { monoNow, deadlineAfter, duration, isExpired, isoNow, epochNow, epochMs, timeoutSignal, sleep, type MonoDeadline } from "./clock.ts";
import { budgetLayerOf, type LlamaCpp, type BudgetLlm, type LlmBackendId, type LlmCapacity, type ChatTokenCount } from "./llm.ts";
import { MAX_LLM_GENERATE_TIMEOUT_MS } from "./limits.ts";
import { extractJsonFromLLM } from "./amem.ts";
import { shownContext } from "./amem-note.ts";
import { isOldPatternEcho, repeatsPrompt } from "./schema-placeholder.ts";
import { normalizedContent, stripLeadingMarks } from "./text-policy.ts";
import { flatStatement, isNearCopy, isSameWording, passesMergeSafety, sameStatement } from "./text-similarity.ts";
import { hashContent } from "./indexer.ts";
import { withWorkerLease } from "./worker-lease.ts";
import { notLegacyArtifactSql, notLegacyTaintedNoteSql, resetLegacyDerivedNotes } from "./compaction-state.ts";
import {
  evaluateMergeContradiction,
  persistMergeEvaluation,
  persistMergeEvaluationBestEffort,
  resolveEffectiveContradictionPolicy,
  isActionableContradiction,
  CONTRADICTION_MIN_CONFIDENCE,
  type ContradictionPolicy,
  type ContradictionResult,
} from "./merge-guards.ts";
import { resolveJudge } from "./judge.ts";
import { pruneJudgeRuns } from "./judge-audit.ts";
import { insertJudgeEvent } from "./judge-audit.ts";
import { storedVector, usableDistance } from "./vector-guard.ts";
import {
  validateDeductiveDraft,
  type DeductiveDraft,
  type DocLike,
} from "./deductive-guardrails.ts";
import {
  DEDUCTION_PROMPT, citesNoteNumber, draftDeductions, excerptsShown, noteWriterCall, resolveDeductionWriter, shownNotes, type Draft, type ShownNote,
} from "./deduction-writer.ts";
import type { Judge } from "./judge.ts";

// =============================================================================
// Types
// =============================================================================

interface DocumentToEnrich {
  id: number;
  hash: string;
  title: string;
}

export type TrendEnum = 'NEW' | 'STABLE' | 'STRENGTHENING' | 'WEAKENING' | 'STALE';

/**
 * Phase 3 deductive synthesis stats. Each counter is incremented at a
 * specific decision point in `generateDeductiveObservations`, giving
 * operators per-rejection-reason visibility into why drafts didn't land.
 */
export interface DeductiveSynthesisStats {
  /** Final number of deductive documents written to disk + indexed */
  created: number;
  /** Recent observations passed to the draft-generation LLM */
  considered: number;
  /** Drafts returned by the draft-generation LLM (before validation) */
  drafted: number;
  /** Drafts accepted by validation (pre-dedupe count) */
  accepted: number;
  /** Drafts rejected by validation (sum of all reject reasons) */
  rejected: number;
  /** LLM `generate()` returned null (cooldown / remote down) — draft-gen + validation */
  nullCalls: number;
  /** Drafts rejected because the conclusion mentioned a non-source entity */
  contaminationRejects: number;
  /** Drafts rejected because sourceIndices didn't resolve to ≥2 unique source docs */
  invalidIndexRejects: number;
  /** Drafts rejected because the LLM validator said `accepted: false` */
  unsupportedRejects: number;
  /** Drafts rejected because the conclusion was empty/trivial */
  emptyRejects: number;
  /** Drafts rejected because the conclusion echoed the schema skeleton residue (anti-parrot) */
  placeholderRejects: number;
  /** Drafts rejected because the conclusion copies a title, a fact or a sentence of one observation */
  restatementRejects: number;
  /** Accepted drafts that were then skipped as deductive dedupe duplicates */
  dedupSkipped: number;
  /**
   * Accepted drafts that went through the validator fail-open path
   * (LLM null/throw/malformed JSON). These passed the deterministic
   * pre-checks but were NOT affirmed by the LLM validator. A high
   * ratio of this counter to `accepted` means the LLM path is
   * effectively offline and deductions are only gated by the
   * deterministic guardrails (empty, invalid_indices, contamination).
   */
  validatorFallbackAccepts: number;
  /** Why no model was asked, when a setting is the reason (v0.44.0): deductions are switched off, or their writer is misconfigured */
  skipped?: "deductions_off" | "writer_misconfigured";
}

function emptyDeductiveStats(considered: number = 0): DeductiveSynthesisStats {
  return {
    created: 0,
    considered,
    drafted: 0,
    accepted: 0,
    rejected: 0,
    nullCalls: 0,
    contaminationRejects: 0,
    invalidIndexRejects: 0,
    unsupportedRejects: 0,
    emptyRejects: 0,
    placeholderRejects: 0,
    restatementRejects: 0,
    dedupSkipped: 0,
    validatorFallbackAccepts: 0,
  };
}

export interface ConsolidatedObservation {
  id: number;
  observation: string;
  proof_count: number;
  source_doc_ids: number[];
  trend: TrendEnum;
  status: string;
  created_at: string;
  updated_at: string;
  collection: string | null;
}

interface ObservationCluster {
  docs: { id: number; title: string; facts: string; context: string; modified_at: string }[];
  collection: string;
}

/**
 * Phase 2 consolidation option bag (v0.8.0 Ext 5). All fields optional;
 * omitting the bag reproduces pre-Ext-5 behavior exactly.
 *
 *  - `maxDocs`       override for the observation batch size (default 50)
 *  - `guarded`       when true, force merge-safety enforcement regardless of
 *                    the `CLAWMEM_MERGE_GUARD_DRY_RUN` env var. Heavy-lane
 *                    callers pass this so experimenting operators cannot
 *                    weaken the heavy-lane gate by toggling an env flag.
 *  - `staleOnly`     when true, order observations by
 *                    `recall_stats.last_recalled_at ASC` (with
 *                    `documents.last_accessed_at` fallback) so least-recalled
 *                    documents are processed first instead of most-recent.
 *  - `candidateIds`  when non-empty, restricts the Phase 2 candidate set to
 *                    exactly these document ids. Heavy lane uses this to
 *                    plumb surprisal-selector output into consolidation so
 *                    `useSurprisalSelector: true` actually feeds anomaly-first
 *                    candidates instead of just relabeling the default batch.
 */
export interface ConsolidateOptions {
  maxDocs?: number;
  guarded?: boolean;
  staleOnly?: boolean;
  candidateIds?: number[];
}

/**
 * Phase 3 deductive synthesis option bag (v0.8.0 Ext 5). All fields optional;
 * omitting the bag reproduces pre-Ext-5 behavior exactly.
 *
 *  - `maxRecent`  override for the recent-observation window size (default 20)
 *  - `guarded`    forward-compat marker; currently a no-op because the Phase 3
 *                 deductive guardrails always enforce their deterministic
 *                 pre-checks + LLM validator regardless of this flag
 *  - `staleOnly`  when true, order candidate observations by
 *                 `recall_stats.last_recalled_at ASC` with
 *                 `documents.last_accessed_at` fallback
 */
export interface DeductiveOptions {
  maxRecent?: number;
  guarded?: boolean;
  staleOnly?: boolean;
  /** Ends a configured writer's call, and keeps a new one from starting (v0.44.0): the worker is stopping. */
  signal?: AbortSignal;
}

// =============================================================================
// Worker State
// =============================================================================

let consolidationTimer: Timer | null = null;
let consolidationStop: AbortController | null = null;
let isRunning = false;
let tickCount = 0;

/**
 * DB-backed worker lease name for the light consolidation lane (v0.8.2).
 * Distinct from the heavy-maintenance lane's lease so both lanes can hold
 * independent exclusivity against the same SQLite vault without colliding.
 */
export const DEFAULT_LIGHT_LANE_WORKER_NAME = "light-consolidation";

/**
 * Default worker-lease TTL for the light lane (10 min). A tick normally
 * finishes in seconds, but Phase 2 consolidation + Phase 3 deductive
 * synthesis can stack many LLM calls under worst-case conditions. A 10-min
 * ceiling covers that case without leaving a stranded lease forever if the
 * process is SIGKILL'd mid-tick — the next worker reclaims it atomically
 * via the single-statement upsert in `acquireWorkerLease` once the TTL
 * has elapsed.
 */
export const DEFAULT_LIGHT_LANE_LEASE_TTL_MS = 10 * 60 * 1000;

/**
 * Options for a single consolidation tick (v0.8.2). All fields optional;
 * omitting the bag reproduces pre-v0.8.2 behavior except for the newly
 * added DB-backed lease wrap, which is always on.
 *
 *  - `workerName`   override the lease name (default "light-consolidation").
 *                   Tests should pass a unique name to avoid cross-test
 *                   contention with other suites running in the same bun
 *                   process.
 *  - `leaseTtlMs`   override the lease TTL. Tests use short TTLs (e.g.
 *                   100 ms with a past `now`) to exercise expiry reclaim
 *                   without real delay.
 *  - `signal`       the worker's stop signal (see `DeductiveOptions`).
 */
export interface ConsolidationTickOptions {
  workerName?: string;
  leaseTtlMs?: number;
  signal?: AbortSignal;
}

// =============================================================================
// Worker Functions
// =============================================================================

/**
 * Starts the consolidation worker that enriches documents missing A-MEM
 * metadata and periodically consolidates observations.
 *
 * v0.8.2 — every tick is wrapped in a DB-backed worker lease (see
 * `runConsolidationTick`), so multiple host processes running this worker
 * against the same vault cannot run Phase 2 merge / Phase 3 deductive
 * synthesis concurrently. The tick still uses an in-process `isRunning`
 * reentrancy guard that fires before the lease round-trip, so the common
 * case (single process, overlapping timer fires) is handled without
 * touching SQLite.
 *
 * @param store      - Store instance with A-MEM methods
 * @param llm        - LLM instance for memory note construction
 * @param intervalMs - Tick interval in milliseconds (default 300000 = 5 min)
 * @param opts       - Optional lease overrides (worker name, TTL)
 */
export function startConsolidationWorker(
  store: Store,
  llm: LlamaCpp,
  intervalMs: number = 300000,
  opts: ConsolidationTickOptions = {},
): void {
  // Clamp interval to minimum 15 seconds
  const interval = Math.max(15000, intervalMs);

  console.log(`[consolidation] Starting worker with ${interval}ms interval`);

  // Set up periodic tick
  const stop = consolidationStop = new AbortController();
  consolidationTimer = setInterval(async () => {
    await runConsolidationTick(store, llm, { ...opts, signal: AbortSignal.any([stop.signal, ...(opts.signal ? [opts.signal] : [])]) });
  }, interval);

  // Use unref() to avoid blocking process exit
  consolidationTimer.unref();

  console.log("[consolidation] Worker started");
}

/**
 * Stops the consolidation worker. Async since v0.8.2 — clears the interval
 * AND awaits any in-flight tick before resolving, so callers (signal
 * handlers, test fixtures) can safely close the store afterward without
 * yanking the DB out from under a mid-tick worker. The wait is bounded by
 * `STOP_DRAIN_TIMEOUT_MS` (15s) so a pathologically stuck tick cannot
 * wedge shutdown indefinitely; if the timeout fires, the function logs
 * and returns anyway (the next process will reclaim the stale lease via
 * the v0.8.0 `worker_leases` TTL upsert).
 */
export async function stopConsolidationWorker(): Promise<void> {
  if (consolidationTimer) {
    clearInterval(consolidationTimer);
    consolidationTimer = null;
    console.log("[consolidation] Worker stop signaled — draining in-flight tick");
  }
  consolidationStop?.abort();
  const deadline = deadlineAfter(monoNow(), duration(STOP_DRAIN_TIMEOUT_MS));
  while (isRunning && !isExpired(deadline)) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  if (isRunning) {
    console.log(
      `[consolidation] Worker stop drain timed out after ${STOP_DRAIN_TIMEOUT_MS}ms — tick still running`,
    );
  } else {
    console.log("[consolidation] Worker stopped");
  }
}

/**
 * v0.8.2 — bounded wait for in-flight light-lane tick during shutdown.
 * 15 seconds is more than enough for Phase 1 + Phase 4 to drain (the
 * cheap phases) and lets Phase 2/3 mid-flight LLM calls finish naturally
 * in most environments. Stuck-tick scenarios (e.g. unreachable LLM with
 * no socket timeout) fall back to the v0.8.0 worker_leases TTL reclaim.
 */
const STOP_DRAIN_TIMEOUT_MS = 15_000;

/**
 * Run one consolidation tick: Phase 1 (A-MEM backfill) → Phase 2 (observation
 * consolidation, every 6th tick) → Phase 3 (deductive synthesis, every 3rd
 * tick) → Phase 4 (recall stats recomputation, every tick).
 *
 * v0.8.2 — wrapped in a DB-backed worker lease so at most one host process
 * ticks at a time against the same vault, symmetric with the v0.8.0 heavy
 * maintenance lane's `worker_leases` exclusivity pattern. Phase 2 is the
 * race-sensitive phase Codex flagged in the v0.8.2 pre-rollout review:
 * without the lease, two concurrent workers could both INSERT a new
 * consolidated observation for the same cluster, or both merge into the
 * same existing row and lose source_ids from the read-modify-write update
 * in `mergeIntoExistingConsolidation`.
 *
 * An in-process reentrancy guard (`isRunning`) fires before the lease
 * round-trip, so overlapping setInterval timer fires from the same process
 * do not incur a SQLite round-trip per skip.
 *
 * Returns `{ acquired }` so integration tests (and the setInterval wrapper)
 * can distinguish ticks that did real work from ticks skipped by the lease
 * or reentrancy gate.
 *
 * Exported in v0.8.2 so tests can drive individual ticks directly without
 * spinning up the setInterval loop.
 */
export async function runConsolidationTick(
  store: Store,
  llm: LlamaCpp,
  opts: ConsolidationTickOptions = {},
): Promise<{ acquired: boolean }> {
  // In-process reentrancy guard: catches overlapping setInterval fires in
  // the same process before we hit SQLite. Cheap; the lease is the
  // cross-process authority.
  if (isRunning) {
    console.log("[consolidation] Skipping tick (already running in-process)");
    return { acquired: false };
  }

  const workerName = opts.workerName ?? DEFAULT_LIGHT_LANE_WORKER_NAME;
  const leaseTtlMs = opts.leaseTtlMs ?? DEFAULT_LIGHT_LANE_LEASE_TTL_MS;

  isRunning = true;
  try {
    const lease = await withWorkerLease(
      store,
      workerName,
      leaseTtlMs,
      async () => {
        tickCount++;
        try {
          // Phase 1: A-MEM backfill (every tick)
          await backfillAmem(store, llm);

          // Phase 2: Observation consolidation (every 6th tick — ~30 min
          // at default interval). Race-sensitive — see doc comment above.
          if (tickCount % 6 === 0) {
            await consolidateObservations(store, llm);
          }

          // Phase 3: Deductive synthesis (every 3rd tick — ~15 min).
          // Writes are mostly idempotent on the hash-stable path but the
          // anti-contamination validator still burns LLM calls, so
          // running two workers in parallel is pure cost.
          if (tickCount % 3 === 0) {
            await generateDeductiveObservations(store, llm, { signal: opts.signal });
          }

          // Phase 4: Recall stats recomputation (every tick — lightweight
          // SQL aggregation). Non-critical — recall stats are
          // informational, not retrieval-blocking.
          try {
            const updated = store.recomputeRecallStats();
            if (updated > 0) {
              console.log(`[consolidation] Phase 4: recomputed recall_stats for ${updated} docs`);
            }
          } catch (err) {
            console.error("[consolidation] Phase 4 recall stats failed:", err);
          }
        } catch (err) {
          console.error("[consolidation] Tick failed:", err);
        }
      },
    );

    if (!lease.acquired) {
      console.log(
        `[consolidation] Skipping tick (lease '${workerName}' held by another worker)`,
      );
    }
    return { acquired: lease.acquired };
  } finally {
    isRunning = false;
    // Judge-audit retention (§J7, t3 finding 1): the light lane also creates
    // Phase-2/Phase-3 judge rows — prune here so light-lane-only deployments
    // honor the cap. Pair-aware, best-effort.
    try {
      pruneJudgeRuns(store.db);
    } catch { /* retention is best-effort */ }
  }
}

/** Between two documents of one backfill: long enough for a waiting search to embed its query and scan. */
const ENRICH_PAUSE = duration(250);

/**
 * Phase 1: Find and enrich up to 3 documents missing A-MEM metadata. The legacy pre-compaction
 * snapshot is never selected (62.2): it is no enrichment input, and a selected row that can never
 * gain a note would hold its slot on every run.
 */
async function backfillAmem(store: Store, llm: LlamaCpp): Promise<void> {
  // A long-lived worker resets notes a legacy snapshot shaped since this store opened (62.2), so the
  // selection below rebuilds them from their own text.
  resetLegacyDerivedNotes(store.db);
  const docs = store.db
    .prepare<DocumentToEnrich, []>(
      `SELECT id, hash, title
       FROM documents
       WHERE amem_keywords IS NULL AND active = 1 AND ${notLegacyArtifactSql("documents")}
       ORDER BY created_at ASC
       LIMIT 3`
    )
    .all();

  if (docs.length === 0) return;

  console.log(`[consolidation] Enriching ${docs.length} documents`);

  for (const [i, doc] of docs.entries()) {
    try {
      // Linking searches the vector index in one synchronous call. The pause lets the searches that waited for it run before the next.
      if (i > 0) await sleep(ENRICH_PAUSE);
      const note = await store.constructMemoryNote(llm, doc.id);
      // A refused (empty) note leaves amem_* NULL, which is exactly the state this backfill
      // selects on — so skip the link pass and say so, rather than reporting an enrichment
      // that did not happen and will be retried on the next run.
      const noteStored = await store.storeMemoryNote(doc.id, note);
      if (!noteStored) {
        console.log(`[consolidation] Skipped doc ${doc.id} (${doc.title}) — enrichment produced nothing; still eligible for backfill`);
        continue;
      }
      await store.generateMemoryLinks(llm, doc.id);
      console.log(`[consolidation] Enriched doc ${doc.id} (${doc.title})`);
    } catch (err) {
      console.error(`[consolidation] Failed to enrich doc ${doc.id}:`, err);
    }
  }
}

// =============================================================================
// Phase 2: 3-Tier Observation Consolidation
// =============================================================================

/**
 * Find clusters of related observations and synthesize into consolidated observations.
 * Runs per-collection to prevent cross-vault false merges.
 *
 * `opts` (v0.8.0 Ext 5) lets the heavy-maintenance lane override batch size,
 * force merge-safety enforcement, and switch to stale-first ordering. The
 * zero-arg call path (internal light-lane tick) preserves pre-Ext-5 behavior.
 */
export async function consolidateObservations(
  store: Store,
  llm: LlamaCpp,
  opts: ConsolidateOptions = {},
): Promise<void> {
  const maxDocs = opts.maxDocs && opts.maxDocs > 0 ? opts.maxDocs : 50;
  const staleOnly = opts.staleOnly === true;
  const guarded = opts.guarded === true;
  const candidateIds = opts.candidateIds && opts.candidateIds.length > 0
    ? opts.candidateIds
    : null;

  // Early exit when caller passed candidateIds: [] explicitly. An empty
  // array means "the selector found nothing" — not "select everything".
  if (opts.candidateIds && opts.candidateIds.length === 0) {
    console.log("[consolidation] Empty candidateIds array — nothing to consolidate");
    return;
  }

  console.log(
    `[consolidation] Starting observation consolidation (maxDocs=${maxDocs}, ` +
      `staleOnly=${staleOnly}, guarded=${guarded}, ` +
      `candidateIds=${candidateIds ? candidateIds.length : "null"})`,
  );

  retireEchoedPatterns(store);

  // Base SELECT — observation-type docs not yet consolidated.
  // Stale-first ordering joins recall_stats.last_recalled_at ASC with a
  // documents.last_accessed_at fallback so long-unseen docs bubble up first.
  // Default ordering (modified_at DESC) preserves pre-Ext-5 light-lane semantics.
  const orderBy = staleOnly
    ? `ORDER BY
         d.collection,
         COALESCE(rs.last_recalled_at, d.last_accessed_at, d.modified_at) ASC,
         d.modified_at ASC`
    : `ORDER BY d.collection, d.modified_at DESC`;

  const joinClause = staleOnly
    ? `LEFT JOIN recall_stats rs ON rs.doc_id = d.id`
    : ``;

  // When candidateIds is provided, restrict the SELECT to those docs. This
  // is how the heavy lane plumbs surprisal-selector output into Phase 2:
  // select anomaly-first IDs via computeSurprisalScores, then ask
  // consolidateObservations to limit its pattern detection to that subset.
  const candidateFilter = candidateIds
    ? `AND d.id IN (${candidateIds.map(() => "?").join(",")})`
    : ``;

  const sqlParams: (number | string)[] = candidateIds
    ? [...candidateIds, maxDocs]
    : [maxDocs];

  const observations = store.db.prepare(`
    SELECT d.id, d.title, d.facts, CASE WHEN ${notLegacyTaintedNoteSql("d")} THEN d.amem_context END as context, d.modified_at, d.collection
    FROM documents d
    ${joinClause}
    WHERE d.active = 1
      AND d.invalidated_at IS NULL
      AND d.content_type = 'observation'
      AND d.facts IS NOT NULL
      AND ${notLegacyArtifactSql("d")}
      ${candidateFilter}
      AND d.id NOT IN (
        SELECT value FROM (
          SELECT json_each.value as value
          FROM consolidated_observations co, json_each(co.source_doc_ids)
          WHERE co.status = 'active'
        )
      )
    ${orderBy}
    LIMIT ?
  `).all(...sqlParams) as { id: number; title: string; facts: string; context: string; modified_at: string; collection: string }[];

  if (observations.length === 0) {
    console.log("[consolidation] No unconsolidated observations found");
    return;
  }

  // Group by collection
  const clusters = new Map<string, ObservationCluster>();
  for (const obs of observations) {
    if (!clusters.has(obs.collection)) {
      clusters.set(obs.collection, { docs: [], collection: obs.collection });
    }
    clusters.get(obs.collection)!.docs.push(obs);
  }

  // Process each collection cluster
  for (const [collection, cluster] of clusters) {
    if (cluster.docs.length < 2) continue; // Need at least 2 observations to consolidate

    try {
      await synthesizeCluster(store, llm, cluster, { guarded });
    } catch (err) {
      console.error(`[consolidation] Failed to consolidate cluster for ${collection}:`, err);
    }
  }

  // Update trends on existing consolidated observations
  updateTrends(store);

  console.log("[consolidation] Observation consolidation complete");
}

/**
 * Retires the stored patterns that repeat the old prompt's example. Each held every observation the model had credited to
 * it, and an observation credited to an active pattern is never offered to this pass again. The row stays, as a
 * superseded one does: only its status changes.
 */
function retireEchoedPatterns(store: Store): void {
  const retire = store.db.prepare(
    `UPDATE consolidated_observations SET status = 'inactive', updated_at = datetime('now') WHERE id = ? AND status = 'active' AND observation = ?`,
  );
  for (const row of echoedPatterns(store)) {
    if (retire.run(row.id, row.observation).changes === 0) continue;
    console.log(
      `[consolidation] Retired pattern #${row.id} "${row.observation.slice(0, 60)}": it repeats the old prompt's example ` +
        `(${safeParseDocIds(row.source_doc_ids).length} observations can be consolidated again)`,
    );
  }
}

function echoedPatterns(store: Store): { id: number; observation: string; source_doc_ids: string }[] {
  return (store.db.prepare(
    `SELECT id, observation, source_doc_ids FROM consolidated_observations WHERE status = 'active'`,
  ).all() as { id: number; observation: string; source_doc_ids: string }[]).filter(r => isOldPatternEcho(r.observation));
}

/**
 * True while a stored pattern still is what the merge was decided on: its text for the judge, its sources for the merge
 * guard. Another worker, or an older ClawMem, may have retired or changed it during the judge's call; then nothing is
 * written, and a later pass decides again. Call it inside the transaction that writes.
 */
function isStillAsRead(store: Store, existing: { id: number; observation: string; source_doc_ids: string }): boolean {
  const row = store.db.prepare(`SELECT observation, source_doc_ids, status FROM consolidated_observations WHERE id = ?`)
    .get(existing.id) as { observation: string; source_doc_ids: string; status: string } | null;
  if (row?.status === "active" && row.observation === existing.observation && row.source_doc_ids === existing.source_doc_ids) return true;
  console.log(`[consolidation] Pattern #${existing.id} changed while its merge was decided — nothing written`);
  return false;
}

/**
 * The characters of the facts (the two passes, the validator) and of a narrative or context that the prompts show; a copy
 * can end where the excerpt does.
 */
const SHOWN_FACTS_CHARS = [300, 200];
const SHOWN_TEXT_CHARS = 200;
const SENTENCE_END = /(?<=[.!?])\s+|(?<=[。！？])|\n+/u;

type Observation = { title?: string | null; facts?: string | null; text?: string | null };
const withSentences = (texts: string[]) => texts.flatMap(t => [t, ...t.split(SENTENCE_END)]);

/** Everything one observation states: its title, each fact, its text, and every sentence of those. */
function statementsOf(o: Observation): string[] {
  return withSentences([o.title ?? "", ...parseFacts(o.facts), o.text ?? ""]);
}

/**
 * Its beginnings as the prompts show them, which a copy can repeat. No statements: the cut can take the condition off one. The
 * facts are shown as the stored JSON, so their last element can be the beginning of a fact.
 */
function excerptsOf(o: Observation): string[] {
  return withSentences([
    ...SHOWN_FACTS_CHARS.flatMap(n => (o.facts ?? "").slice(0, n).split(/"\s*,\s*"/)), (o.text ?? "").slice(0, SHOWN_TEXT_CHARS),
  ]);
}

/** True when `statement` copies the observation, or a part of it that the prompts show. */
function copies(statement: string, o: Observation): boolean {
  return [...statementsOf(o), ...excerptsOf(o)].some(t => isNearCopy(statement, t));
}

/** An observation's facts: a JSON array of strings, or plain text in older rows. */
function parseFacts(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === "string") : [raw];
  } catch {
    return [raw];
  }
}

/** True when one observation already says `conclusion`. */
function restatesOneObservation(conclusion: string, observations: readonly DocLike[]): boolean {
  return observations.some(o => copies(conclusion, { title: o.title, facts: o.facts, text: o.narrative }));
}

/** The 1-based source numbers of a reply, as distinct ids of the observations it was shown. */
function citedIds(indices: readonly unknown[], shown: readonly { id: number }[]): number[] {
  return [...new Set(indices
    .filter((i): i is number => Number.isInteger(i) && (i as number) >= 1 && (i as number) <= shown.length)
    .map(i => shown[i - 1]!.id))];
}

/** v0.41.4 (BACKLOG 68.6): the reply room consolidation's two prompts reserve — what their `generate()` calls asked. */
const CONSOLIDATION_REPLY_TOKENS = 500;

type FittedSources<T> = {
  prompt: string; kept: T[]; llm: BudgetLlm; backend: LlmBackendId; cap: LlmCapacity; count: ChatTokenCount; deadline: MonoDeadline;
};

/**
 * v0.41.4 (BACKLOG 68.6, DESIGN-v0414.md §6.1): the longest leading run of `sources` whose prompt and the reply fit the
 * backend's context — read fresh and counted as the chat endpoint will see it — with that prompt and that run. The
 * caller numbers, bounds and maps indices over `kept` only. Null when fewer than two sources fit or no backend answers
 * (fail-open: no synthesis this tick, as before).
 */
async function fitSources<T>(llm: LlamaCpp, sources: readonly T[], build: (kept: readonly T[]) => string): Promise<FittedSources<T> | null> {
  if (sources.length < 2) return null;
  const b = budgetLayerOf(llm);
  const backend = b.activeLlmBackend();
  if (!backend) return null;
  const deadline = deadlineAfter(monoNow(), duration(MAX_LLM_GENERATE_TIMEOUT_MS));
  const cap = await b.llmCapacity(backend, { deadline });
  const budget = cap.nCtx - CONSOLIDATION_REPLY_TOKENS;
  const at = async (k: number) => {
    const prompt = build(sources.slice(0, k));
    return { k, prompt, count: await b.countChatTokens(b.outboundChatContent(prompt, backend), cap, { deadline }) };
  };
  const fits = (c: ChatTokenCount) => c.tokens + c.margin <= budget;
  let best = await at(sources.length);
  if (!fits(best.count)) {
    best = await at(2);
    if (!fits(best.count)) return null;
    let hi = sources.length;   // known not to fit
    while (hi - best.k > 1) {
      const mid = await at(Math.floor((best.k + hi) / 2));
      if (fits(mid.count)) best = mid; else hi = mid.k;
    }
  }
  return { prompt: best.prompt, kept: sources.slice(0, best.k), llm: b, backend, cap, count: best.count, deadline };
}

/**
 * One fitted consolidation call: its text, or why there is none — the call failed, the reply did not finish (a cut
 * reply is no answer), or the fitting used up the deadline and no call was made (codex T7-13: an expired deadline never
 * becomes a call without a timeout).
 */
async function generateFitted<T>(f: FittedSources<T>, temperature: number): Promise<{ text: string } | { failed: "call" | "cut" | "deadline" }> {
  const signal = timeoutSignal(f.deadline);
  if (signal === null) return { failed: "deadline" };
  const maxTokens = Math.max(1, Math.min(CONSOLIDATION_REPLY_TOKENS, f.cap.nCtx - f.count.tokens - f.count.margin));
  const r = await f.llm.generateDetailed(f.prompt, { maxTokens, temperature, backend: f.backend, signal });
  if (!r.ok) return { failed: "call" };
  if (r.finish !== "stop") return { failed: "cut" };
  return { text: r.text };
}

/**
 * Synthesize a cluster of observations into consolidated observations using LLM.
 *
 * `opts.guarded` (v0.8.0 Ext 5) forces merge-safety enforcement inside
 * `findSimilarConsolidation` regardless of `CLAWMEM_MERGE_GUARD_DRY_RUN`.
 */
async function synthesizeCluster(
  store: Store,
  llm: LlamaCpp,
  cluster: ObservationCluster,
  opts: { guarded?: boolean } = {},
): Promise<void> {
  // v0.41.4 (68.6): the prompt holds the sources that fit the context; numbering and index mapping use exactly those.
  const clusterPrompt = (docs: readonly ObservationCluster["docs"][number][], shown?: string) => {
    const docsText = shown ?? docs.map((d, i) =>
      `${i + 1}. [${d.modified_at}] "${d.title}"\n   Facts: ${d.facts?.slice(0, 300) || 'none'}\n   Context: ${shownContext(d.context)?.slice(0, 200) || 'none'}`
    ).join('\n\n');

    return `Analyze these ${docs.length} session observations and identify recurring patterns or cross-session themes.

Observations:
${docsText}

For each pattern you identify:
1. Write a clear, actionable observation (1-2 sentences)
2. Count how many source observations support it (proof_count)
3. List which source numbers (1-indexed) contribute

Return ONLY a JSON array in this shape (structure only: replace {{pattern}} with a real pattern, never emit it literally):
[
  {"observation": "{{pattern}}", "proof_count": 2, "source_indices": [1, 2]}
]

Rules:
- Only include patterns that two or more of the observations share; never restate a single observation
- Be specific: name the file, tool, component or behavior that recurs
- 1-5 patterns maximum
- If nothing recurs, return []
Return ONLY the JSON array. /no_think`;
  };

  const fitted = await fitSources(llm, cluster.docs, clusterPrompt);
  if (!fitted) return;
  const docs = fitted.kept;
  const result = await generateFitted(fitted, 0.3);
  if ("failed" in result) return;

  const parsed = extractJsonFromLLM(result.text) as Array<{
    observation: string;
    proof_count: number;
    source_indices: number[];
  }> | null;

  if (!Array.isArray(parsed)) return;

  const fixedPrompt = clusterPrompt(docs, "");
  let echoes = 0;
  let restatements = 0;
  for (const pattern of parsed) {
    if (typeof pattern?.observation !== "string" || !Array.isArray(pattern.source_indices)) continue;
    // 82.3 D7: the observation is a normalised field — a leading byte-order mark is removed HERE, before the
    // similarity search builds its deduplication key from the text and before any writer stores it.
    pattern.observation = stripLeadingMarks(pattern.observation);
    if (isOldPatternEcho(pattern.observation) || repeatsPrompt(pattern.observation, fixedPrompt)) { echoes++; continue; }

    // Map source indices to doc IDs — over the sources the prompt showed (v0.41.4: an index past them is refused)
    const sourceDocIds = citedIds(pattern.source_indices, docs);
    if (sourceDocIds.length < 2) continue;

    // What one observation says is no pattern, whatever sources the reply cites — unless two of the cited ones say it.
    const shown = docs.map(d => ({ id: d.id, title: d.title, facts: d.facts, text: shownContext(d.context) ?? "" }));
    const saidBy = shown.filter(o => sourceDocIds.includes(o.id) && statementsOf(o).some(t => isSameWording(pattern.observation, t)));
    if (saidBy.length < 2 && shown.some(o => copies(pattern.observation, o))) { restatements++; continue; }

    // Check for existing similar consolidated observation (avoid duplicates).
    // Two-stage gate: Jaccard shortlist + name-aware merge safety (Ext 3).
    // `guarded` forces gate enforcement when the heavy lane calls us.
    const existing = findSimilarConsolidation(
      store,
      pattern.observation,
      cluster.collection,
      sourceDocIds,
      opts.guarded === true,
    );
    if (existing && sameStatement(existing.observation, pattern.observation)) {
      // A statement cannot contradict itself: the merge needs no verdict, so no judge call and no audit run.
      store.db.transaction(() => {
        if (!isStillAsRead(store, existing)) return;
        const { mergedIds } = mergeIntoExistingConsolidation(store, existing, sourceDocIds, pattern.observation);
        console.log(`[consolidation] Updated observation #${existing.id}: proof_count=${mergedIds.length}`);
      }).immediate();
    } else if (existing) {
      // Ext 2 (judge-gated, v0.29.0): before merging into an existing consolidation,
      // check whether the new observation contradicts the existing one — through the
      // configured judge per the §J7 failure matrix (judge failure falls back to an
      // AUDITED heuristic pair; `aborted` defers the candidate). Every completed
      // evaluation commits its run/events atomically WITH the chosen mutation.
      const resolution = resolveJudge();
      const evaluation = await evaluateMergeContradiction(
        resolution,
        existing.observation,
        pattern.observation,
        CONTRADICTION_MIN_CONFIDENCE,
      );
      if (evaluation.kind === "aborted") {
        persistMergeEvaluationBestEffort(store.db, "merge-phase2", null, evaluation);
        console.warn(
          `[consolidation] contradiction evaluation aborted — merge decision deferred ` +
          `for existing #${existing.id} in ${cluster.collection}`,
        );
        continue;
      }

      // Authorization keys on the classifier that actually DECIDED, not on judge
      // configuration: a configured judge that failed over to the heuristic must
      // never authorize destructive supersede (code-review t1 finding 1).
      const effective = resolveEffectiveContradictionPolicy(evaluation.result.source === "llm");
      if (isActionableContradiction(evaluation.result)) {
        // On actionable contradiction we do NOT merge; instead we insert the new row
        // as a separate consolidation and apply the EFFECTIVE policy (link, or
        // supersede when a judge authorizes it — §J1 blocked-supersede loudness).
        let appliedNewId = 0;
        store.db.transaction(() => {
          const runId = persistMergeEvaluation(store.db, "merge-phase2", null, evaluation);
          if (!isStillAsRead(store, existing)) return;
          const { newId } = applyContradictoryConsolidationCore(
            store,
            existing,
            pattern.observation,
            sourceDocIds,
            cluster.collection,
            effective.policy,
          );
          appliedNewId = newId;
          insertJudgeEvent(store.db, {
            runId,
            eventType: "verdict",
            newRef: `cons:${newId}`,
            oldRef: `cons:${existing.id}`,
            relation: "contradiction",
            confidence: evaluation.result.confidence,
            action: effective.policy === "supersede" ? "merge_supersede" : "merge_link",
          });
          if (effective.supersedeBlocked) {
            insertJudgeEvent(store.db, {
              runId,
              eventType: "verdict",
              newRef: `cons:${newId}`,
              oldRef: `cons:${existing.id}`,
              action: "merge_supersede_blocked",
            });
          }
        })();
        if (appliedNewId === 0) continue;
        console.log(
          `[consolidation] contradiction detected (policy=${effective.policy} ` +
            `source=${evaluation.result.source} confidence=${evaluation.result.confidence.toFixed(2)}): ` +
            `existing #${existing.id} + new #${appliedNewId} — reason="${evaluation.result.reason ?? ""}"`,
        );
      } else {
        // Ordinary merge — still an audit-coupled mutation (§J7: the previously bare
        // UPDATE gains a transaction wrapping run + events + UPDATE).
        store.db.transaction(() => {
          const runId = persistMergeEvaluation(store.db, "merge-phase2", null, evaluation);
          if (!isStillAsRead(store, existing)) return;
          const { mergedIds } = mergeIntoExistingConsolidation(
            store,
            existing,
            sourceDocIds,
            pattern.observation
          );
          insertJudgeEvent(store.db, {
            runId,
            eventType: "verdict",
            oldRef: `cons:${existing.id}`,
            action: "merge_allowed",
          });
          console.log(`[consolidation] Updated observation #${existing.id}: proof_count=${mergedIds.length}`);
        })();
      }
    } else {
      // Insert new consolidated observation
      store.db.prepare(`
        INSERT INTO consolidated_observations (observation, proof_count, source_doc_ids, trend, status, collection)
        VALUES (?, ?, ?, 'NEW', 'active', ?)
      `).run(pattern.observation, sourceDocIds.length, JSON.stringify(sourceDocIds), cluster.collection);

      console.log(`[consolidation] Created new observation: "${pattern.observation.slice(0, 60)}..." (proof=${sourceDocIds.length})`);
    }
  }
  if (echoes + restatements > 0) {
    console.log(
      `[consolidation] Refused ${echoes + restatements} of ${parsed.length} patterns for ${cluster.collection}: ` +
        `${echoes} repeat the prompt, ${restatements} copy one observation`,
    );
  }
}

/**
 * Handle a contradictory Phase 2 merge attempt.
 *
 * Inserts the new observation as a separate active consolidation row and
 * applies the resolved contradiction policy, atomically:
 *
 *  - **link** (default): old row stays active (`status='active'`); sets
 *    `invalidated_by = newId` as a backlink so operators can find the
 *    contradiction via `SELECT * FROM consolidated_observations WHERE
 *    invalidated_by IS NOT NULL AND invalidated_at IS NULL`.
 *  - **supersede**: sets `invalidated_at = now`, `invalidated_by = newId`,
 *    `superseded_by = newId`, **AND `status = 'inactive'`** — the old
 *    row stops surfacing via every consolidation reader (all of which
 *    filter by `status = 'active'`). Subsequent recalls and merge
 *    matches see only the new row.
 *
 * The INSERT + UPDATE pair runs inside a SQLite transaction so a
 * failure on the UPDATE side rolls back the new row, preventing a
 * dangling active consolidation with no backlink.
 *
 * v0.29.0 (§J1/C21): the EFFECTIVE policy arrives as a parameter — this
 * mutation code never reads `CLAWMEM_CONTRADICTION_POLICY` itself. Resolve it
 * upstream via `resolveEffectiveContradictionPolicy(judgeReady)`.
 *
 * Returns the new consolidation's id and the policy used.
 */
export function applyContradictoryConsolidation(
  store: Store,
  existing: { id: number; observation: string; source_doc_ids: string },
  newObservation: string,
  newSourceDocIds: number[],
  collection: string,
  contradiction: ContradictionResult,
  policy: ContradictionPolicy,
): { newId: number; policy: "link" | "supersede" } {
  const tx = store.db.transaction(() =>
    applyContradictoryConsolidationCore(store, existing, newObservation, newSourceDocIds, collection, policy)
  );
  const applied = tx();

  console.log(
    `[consolidation] contradiction detected (policy=${policy} source=${contradiction.source} ` +
      `confidence=${contradiction.confidence.toFixed(2)}): ` +
      `existing #${existing.id} + new #${applied.newId} — reason="${contradiction.reason ?? ""}"`
  );

  return applied;
}

/**
 * Transaction-free core of `applyContradictoryConsolidation` — the Phase-2 call
 * site wraps it in ITS OWN transaction together with the evaluation's audit
 * rows and action events (§J7), so the audit and the mutation commit or roll
 * back as one.
 */
export function applyContradictoryConsolidationCore(
  store: Store,
  existing: { id: number; observation: string; source_doc_ids: string },
  newObservation: string,
  newSourceDocIds: number[],
  collection: string,
  policy: ContradictionPolicy,
): { newId: number; policy: "link" | "supersede" } {
  newObservation = stripLeadingMarks(newObservation);              // 82.3 D7: every caller is covered
  let newId = 0;
  {
    // Insert the new consolidation as a separate active row
    const insertResult = store.db
      .prepare(
        `INSERT INTO consolidated_observations
           (observation, proof_count, source_doc_ids, trend, status, collection)
         VALUES (?, ?, ?, 'NEW', 'active', ?)`
      )
      .run(
        newObservation,
        newSourceDocIds.length,
        JSON.stringify(newSourceDocIds),
        collection
      );
    newId = Number(insertResult.lastInsertRowid);

    // Apply the policy to the old row
    if (policy === "supersede") {
      // Mark the old row as fully inactive so existing readers
      // (filter on `status = 'active'`) stop surfacing it, and set
      // all three invalidation columns for operator queries.
      store.db
        .prepare(
          `UPDATE consolidated_observations
           SET invalidated_at = datetime('now'),
               invalidated_by = ?,
               superseded_by = ?,
               status = 'inactive'
           WHERE id = ?`
        )
        .run(newId, newId, existing.id);
    } else {
      // link: old row stays active, set backlink only
      store.db
        .prepare(
          `UPDATE consolidated_observations
           SET invalidated_by = ?
           WHERE id = ?`
        )
        .run(newId, existing.id);
    }
  }

  return { newId, policy };
}

/**
 * Find an existing consolidated observation similar to the given text.
 *
 * Two-stage gate (Ext 3 — name-aware merge safety):
 *  1. Jaccard > 0.5 on long-word sets — cheap candidate shortlist
 *  2. Name-aware dual-threshold merge safety gate — entity-first, lexical
 *     fallback, strictest default when both sides have no anchors
 *
 * Returns the highest-scoring candidate that passes BOTH gates, or null
 * when no candidate passes. Previously the function returned the first
 * Jaccard hit, which allowed semantic-collision merges between topics
 * sharing vocabulary but referring to different subjects (e.g. "Dan" vs
 * "Dad"). The second gate blocks those.
 *
 * Respects `CLAWMEM_MERGE_GUARD_DRY_RUN=true` — in dry-run mode the gate
 * logs its decision for each candidate but does NOT block the merge; the
 * first Jaccard hit is returned (legacy behavior). Use during rollout to
 * observe gate decisions before enforcement.
 */
export function findSimilarConsolidation(
  store: Store,
  observation: string,
  collection: string,
  candidateSourceDocIds: number[],
  forceEnforce: boolean = false,
): { id: number; observation: string; source_doc_ids: string } | null {
  // ORDER BY id ASC makes "first shortlist hit" deterministic across
  // SQLite plan changes — the dry-run legacy parity case relies on
  // iterating rows in a stable insertion order.
  const existing = store.db.prepare(`
    SELECT id, observation, source_doc_ids
    FROM consolidated_observations
    WHERE status = 'active' AND collection = ?
    ORDER BY id ASC
  `).all(collection) as { id: number; observation: string; source_doc_ids: string }[];

  const queryWords = new Set(observation.toLowerCase().split(/\s+/).filter(w => w.length > 3));

  // `forceEnforce` (v0.8.0 Ext 5) lets the heavy lane override the env
  // `CLAWMEM_MERGE_GUARD_DRY_RUN` so operators can experiment with dry-run
  // in the light lane without weakening heavy-lane guarantees.
  const dryRun = forceEnforce
    ? false
    : process.env.CLAWMEM_MERGE_GUARD_DRY_RUN === "true";

  // Stage 1: Jaccard shortlist (broad candidate generation)
  const shortlist: Array<{ row: typeof existing[number]; jaccard: number }> = [];
  for (const obs of existing) {
    const obsWords = new Set(obs.observation.toLowerCase().split(/\s+/).filter(w => w.length > 3));
    const intersection = [...queryWords].filter(w => obsWords.has(w)).length;
    const union = new Set([...queryWords, ...obsWords]).size;
    const jaccard = union > 0 ? intersection / union : 0;

    // An equal statement is a candidate whatever its words: a short one has no word that counts here. Not in dry run, which
    // keeps the choice made before the merge guard.
    if (jaccard > 0.5 || (!dryRun && sameStatement(observation, obs.observation))) {
      shortlist.push({ row: obs, jaccard });
    }
  }

  if (shortlist.length === 0) return null;

  // Dry-run: preserve EXACT legacy behavior — return the first shortlist
  // hit (the pre-Ext-3 code iterated the SELECT rows in order and returned
  // on first Jaccard > 0.5), while still logging every candidate's gate
  // decision for operator observation.
  if (dryRun) {
    for (const candidate of shortlist) {
      const existingSourceIds = safeParseDocIds(candidate.row.source_doc_ids);
      const result = passesMergeSafety(
        store,
        observation,
        candidateSourceDocIds,
        candidate.row.observation,
        existingSourceIds
      );
      console.log(
        `[consolidation] merge-safety[dry-run] id=${candidate.row.id} ` +
        `jaccard=${candidate.jaccard.toFixed(2)} ` +
        `score=${result.score.toFixed(3)} threshold=${result.threshold} ` +
        `method=${result.method} accepted=${result.accepted} reason="${result.reason}"`
      );
    }
    const first = shortlist[0]!;
    return {
      id: first.row.id,
      observation: first.row.observation,
      source_doc_ids: first.row.source_doc_ids,
    };
  }

  // Stage 2: Merge safety gate — keep best candidate that passes
  let best: { row: typeof existing[number]; gateScore: number } | null = null;
  for (const candidate of shortlist) {
    const existingSourceIds = safeParseDocIds(candidate.row.source_doc_ids);
    const result = passesMergeSafety(
      store,
      observation,
      candidateSourceDocIds,
      candidate.row.observation,
      existingSourceIds
    );

    if (!result.accepted) {
      console.log(
        `[consolidation] merge-safety rejected id=${candidate.row.id} ` +
        `method=${result.method} score=${result.score.toFixed(3)} ` +
        `threshold=${result.threshold} reason="${result.reason}"`
      );
      continue;
    }

    // Statements that differ in punctuation can score 1 too: the equal one goes first.
    const gateScore = sameStatement(observation, candidate.row.observation) ? 2 : result.score;
    if (!best || gateScore > best.gateScore) {
      best = { row: candidate.row, gateScore };
    }
  }

  if (!best) return null;
  return {
    id: best.row.id,
    observation: best.row.observation,
    source_doc_ids: best.row.source_doc_ids,
  };
}

/**
 * Safely parse a JSON array of doc IDs from a stored string column.
 * Returns an empty array on any parse failure (null, empty string,
 * malformed JSON, non-array JSON). Exported so tests can drive the
 * exact parse path that the merge-update helper and findSimilarConsolidation
 * both rely on.
 */
export function safeParseDocIds(raw: string | null | undefined): number[] {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === "number") : [];
  } catch {
    return [];
  }
}

/**
 * Merge a new set of source doc IDs into an existing consolidated
 * observation row. Idempotent: deduplicates source IDs, updates proof
 * count to the final de-duplicated size, refreshes observation text.
 *
 * Uses `safeParseDocIds` so a corrupted `source_doc_ids` value on the
 * existing row (NULL, empty string, malformed JSON, non-array JSON)
 * cannot crash the merge path. A corrupted existing row is treated as
 * if it had no prior source IDs, and the merged list contains only the
 * new IDs — recovering the row instead of losing the entire cluster.
 *
 * Extracted from `synthesizeCluster` so the update-path safety can be
 * unit-tested directly (Ext 3 Low finding — review Turn 5).
 */
export function mergeIntoExistingConsolidation(
  store: Store,
  existing: { id: number; source_doc_ids: string },
  newSourceDocIds: number[],
  newObservation: string
): { mergedIds: number[] } {
  newObservation = stripLeadingMarks(newObservation);              // 82.3 D7: every caller is covered
  const existingSourceIds = safeParseDocIds(existing.source_doc_ids);
  const mergedIds = [...new Set([...existingSourceIds, ...newSourceDocIds])];

  store.db
    .prepare(
      `UPDATE consolidated_observations
       SET proof_count = ?,
           source_doc_ids = ?,
           updated_at = datetime('now'),
           observation = ?
       WHERE id = ?`
    )
    .run(mergedIds.length, JSON.stringify(mergedIds), newObservation, existing.id);

  return { mergedIds };
}

/**
 * Update trend labels on consolidated observations based on evidence timestamps.
 * Trends: NEW (< 7 days), STRENGTHENING (proof growing), WEAKENING (no new evidence 30+ days),
 * STABLE (steady), STALE (60+ days without new evidence).
 */
function updateTrends(store: Store): void {
  const observations = store.db.prepare(`
    SELECT id, proof_count, source_doc_ids, trend, created_at, updated_at
    FROM consolidated_observations
    WHERE status = 'active'
  `).all() as {
    id: number; proof_count: number; source_doc_ids: string;
    trend: string; created_at: string; updated_at: string;
  }[];

  const now = epochMs(epochNow());
  const DAY_MS = 86400000;

  for (const obs of observations) {
    const createdAge = (now - new Date(obs.created_at).getTime()) / DAY_MS;
    const updatedAge = (now - new Date(obs.updated_at).getTime()) / DAY_MS;

    let newTrend: TrendEnum;
    if (createdAge < 7) {
      newTrend = 'NEW';
    } else if (updatedAge > 60) {
      newTrend = 'STALE';
    } else if (updatedAge > 30) {
      newTrend = 'WEAKENING';
    } else if (obs.proof_count >= 4 && updatedAge < 14) {
      newTrend = 'STRENGTHENING';
    } else {
      newTrend = 'STABLE';
    }

    if (newTrend !== obs.trend) {
      store.db.prepare(`UPDATE consolidated_observations SET trend = ? WHERE id = ?`).run(newTrend, obs.id);
    }
  }
}

// =============================================================================
// Phase 3: Deductive Observation Synthesis
// =============================================================================

/** Per store, the batches a configured writer has answered or is answering: the same notes would bring the same answer again. */
const askedBatches = new WeakMap<Store, Set<string>>();

/**
 * The writer's drafts for `notes`. `drafts` is null when the call brought no answer, "asked" when these notes were sent
 * before, by either lane. `forget` lets them be sent again: after a failed call, or when a draft could not be stored.
 */
async function askDeductionWriter(store: Store, judge: Judge, notes: readonly ShownNote[], signal?: AbortSignal): Promise<{ drafts: Draft[] | "asked" | null; forget: () => void }> {
  const { lane, model } = judge.descriptor;
  const batch = hashContent(`${lane}|${model}|${JSON.stringify(notes)}`);
  if (!askedBatches.has(store)) askedBatches.set(store, new Set());
  const asked = askedBatches.get(store)!;
  const forget = () => { asked.delete(batch); };
  if (asked.has(batch)) return { drafts: "asked", forget };
  asked.add(batch);
  const answer = await draftDeductions(judge, notes, signal);
  if (!signal?.aborted) noteWriterCall(store.db, `${lane}/${model}`, answer.ok ? null : answer.detail);
  if (answer.ok) return { drafts: answer.drafts, forget };
  forget();
  console.error(`[deductive] ${lane}/${model} gave no answer (${answer.detail}); a later pass asks again`);
  return { drafts: null, forget };
}

/**
 * Find pairs/groups of recent high-confidence observations that can be combined
 * into higher-level deductive conclusions. Creates first-class documents with
 * content_type='deductive' and source_doc_ids provenance.
 *
 * Only considers decision/preference/milestone/problem observations from the
 * last 7 days that haven't already been used as sources for deductions.
 *
 * `opts` (v0.8.0 Ext 5):
 *  - `maxRecent`  override batch size (default 20)
 *  - `staleOnly`  order by recall_stats.last_recalled_at ASC with
 *                 documents.last_accessed_at fallback instead of
 *                 modified_at DESC
 *  - `guarded`    forward-compat marker — no-op in v0.8.0 because the Phase 3
 *                 guardrails always enforce their gates regardless
 */
export async function generateDeductiveObservations(
  store: Store,
  llm: LlamaCpp,
  opts: DeductiveOptions = {},
): Promise<DeductiveSynthesisStats> {
  const batch = { forget: () => {} };
  try {
    return await deductivePass(store, llm, opts, batch);
  } catch (error) {
    batch.forget();   // the notes were sent, and their deductions are not stored
    throw error;
  }
}

/** The pass itself. `batch.forget` lets a configured writer be asked for these notes again. */
async function deductivePass(
  store: Store,
  llm: LlamaCpp,
  opts: DeductiveOptions,
  batch: { forget: () => void },
): Promise<DeductiveSynthesisStats> {
  const maxRecent = opts.maxRecent && opts.maxRecent > 0 ? opts.maxRecent : 20;
  const staleOnly = opts.staleOnly === true;
  const stats = emptyDeductiveStats();
  const writer = resolveDeductionWriter();
  if (writer.status === "off") {
    console.log("[deductive] switched off (CLAWMEM_DEDUCTION_PROVIDER=off)");
    return { ...stats, skipped: "deductions_off" };
  }
  if (writer.status === "invalid") {
    console.error(`[deductive] no deductions: ${writer.error}`);
    return { ...stats, skipped: "writer_misconfigured" };
  }
  // Find recent high-value observations not yet used in deductions
  const DEDUCTIVE_TYPES = ['decision', 'preference', 'milestone', 'problem'];

  const orderBy = staleOnly
    ? `ORDER BY COALESCE(rs.last_recalled_at, d.last_accessed_at, d.modified_at) ASC, d.modified_at ASC`
    : `ORDER BY d.modified_at DESC`;
  const joinClause = staleOnly
    ? `LEFT JOIN recall_stats rs ON rs.doc_id = d.id`
    : ``;

  const selectedObs = store.db.prepare(`
    SELECT d.id, d.hash, d.title, d.facts, d.narrative, d.observation_type, d.content_type,
           d.collection, d.path, d.modified_at, COALESCE(d.authored_at, d.modified_at) AS written_at
    FROM documents d
    ${joinClause}
    WHERE d.active = 1
      AND d.content_type IN (${DEDUCTIVE_TYPES.map(() => '?').join(',')})
      AND d.observation_type IS NOT NULL
      AND d.facts IS NOT NULL
      AND ${notLegacyArtifactSql("d")}
      AND d.modified_at >= datetime('now', '-7 days')
      AND d.id NOT IN (
        SELECT value FROM (
          SELECT json_each.value as value
          FROM documents dd, json_each(dd.source_doc_ids)
          WHERE dd.content_type = 'deductive' AND dd.active = 1
        )
      )
    ${orderBy}
    LIMIT ?
  `).all(...DEDUCTIVE_TYPES, maxRecent) as {
    id: number; hash: string; title: string; facts: string; narrative: string;
    observation_type: string; content_type: string; collection: string;
    path: string; modified_at: string; written_at: string;
  }[];

  if (selectedObs.length < 2) {
    stats.considered = selectedObs.length;
    return stats;
  }

  // Build context for LLM — v0.41.4 (68.6): only the sources whose prompt fits the context; everything below (indices,
  // validation context, document mapping, the statistics) uses exactly that array.
  const deductivePrompt = (sources: readonly typeof selectedObs[number][]) => {
    const obsText = sources.map((o, i) =>
      `[${i + 1}] (${o.content_type}/${o.observation_type}) "${o.title}"\n   Facts: ${(o.facts || '').slice(0, 300)}\n   Narrative: ${(o.narrative || '').slice(0, 200)}`
    ).join('\n\n');

    return `You are analyzing recent observations from a developer's work sessions. Find logical deductions that can be drawn by combining 2-3 observations.

A deduction combines facts from different observations into a NEW conclusion that isn't stated in any single observation alone.

Observations:
${obsText}

For each valid deduction:
1. State the conclusion clearly (1-2 sentences)
2. List the premises (which observations support it)
3. List the source indices (1-indexed)

Return ONLY a JSON array in this shape (structure only — replace every {{...}} with real content
drawn from the observations above; never emit the {{...}} tokens or any schema text literally):
[
  {
    "conclusion": "{{new conclusion combining 2+ observations, 1-2 sentences}}",
    "premises": ["{{fact from one source observation}}", "{{fact from another}}"],
    "source_indices": [1, 3]
  }
]

Rules:
- Each deduction MUST combine 2+ different observations (not restate a single one)
- Only include conclusions with genuine logical basis
- Maximum 3 deductions
- If no valid deductions exist, return []
Return ONLY the JSON array. /no_think`;
  };

  let recentObs: typeof selectedObs;
  let parsed: Draft[];
  let fixedPrompt: string;
  let shown: ShownNote[] = [];
  if (writer.status === "ready") {
    // Oldest first: which of two notes came later decides what still holds.
    recentObs = [...selectedObs].sort((a, b) => (a.written_at < b.written_at ? -1 : a.written_at > b.written_at ? 1 : a.id - b.id));
    shown = shownNotes(recentObs.map(o => ({
      date: o.written_at.slice(0, 16), type: o.content_type, title: o.title, facts: parseFacts(o.facts), narrative: o.narrative ?? "",
    })));
    const { drafts, forget } = await askDeductionWriter(store, writer.judge, shown, opts.signal);
    if (drafts === "asked") return stats;
    stats.considered = recentObs.length;
    if (drafts === null) {
      stats.nullCalls++;
      return stats;
    }
    parsed = drafts;
    batch.forget = forget;
    fixedPrompt = DEDUCTION_PROMPT;
  } else {
    const fitted = await fitSources(llm, selectedObs, deductivePrompt);
    // `considered` counts the sources the model was shown: none when fewer than two fit or the deadline went first (codex
    // T7-9, T7-13).
    if (!fitted) {
      console.log(`[deductive] fewer than two of ${selectedObs.length} observations fit the LLM's context (or no backend) — skipping Phase 3 tick`);
      return stats;
    }
    recentObs = fitted.kept;
    const result = await generateFitted(fitted, 0.3);
    if ("failed" in result && result.failed === "deadline") {
      console.log(`[deductive] fitting the prompt used up the deadline; no call made — skipping Phase 3 tick`);
      return stats;
    }
    stats.considered = recentObs.length;
    if ("failed" in result || !result.text) {
      stats.nullCalls++;
      console.log(`[deductive] draft-generation ${"failed" in result && result.failed === "cut" ? "reply cut before it finished" : "LLM null"} — skipping Phase 3 tick`);
      return stats;
    }
    const reply = extractJsonFromLLM(result.text) as Draft[] | null;
    if (!Array.isArray(reply)) return stats;
    parsed = reply;
    fixedPrompt = deductivePrompt([]);
  }
  /** A configured writer never points to a note by its number: the reader of the stored text has no numbers. */
  const unreadable = (s: string) => repeatsPrompt(s, fixedPrompt) || (writer.status === "ready" && citesNoteNumber(s, recentObs.length));
  stats.drafted = parsed.length;

  const timestamp = isoNow();
  const dateStr = timestamp.slice(0, 10);

  for (const deduction of parsed) {
    if (typeof deduction?.conclusion !== "string" || !Array.isArray(deduction.source_indices)) {
      stats.rejected++;
      stats.invalidIndexRejects++;
      continue;
    }
    deduction.conclusion = stripLeadingMarks(deduction.conclusion).trim();

    // Anti-parrot: reject a draft whose conclusion gives back the prompt before the expensive validator runs. Premises
    // that do are filtered (non-fatal — the conclusion carries the deduction).
    if (unreadable(deduction.conclusion)) {
      stats.rejected++;
      stats.placeholderRejects++;
      continue;
    }
    deduction.premises = (Array.isArray(deduction.premises) ? deduction.premises : [])
      .filter(p => typeof p === "string" && !unreadable(p));

    const sourceDocIds = citedIds(deduction.source_indices, recentObs);

    if (sourceDocIds.length < 2) {
      stats.rejected++;
      stats.invalidIndexRejects++;
      continue;
    }

    // Ext 1: Anti-contamination validation. Build the source doc
    // subset from recentObs, then run the guardrails:
    //  1. Deterministic pre-checks (non-trivial conclusion, ≥2 sources)
    //  2. Entity-aware / lexical-fallback contamination scan
    //  3. LLM validation/refinement with filtered evidence + relation
    //     context — on null/malformed, fall back to deterministic accept
    //     (skipped for a configured writer: the stock model does not check it)
    const sourceDocs: DocLike[] = sourceDocIds
      .map(id => recentObs.find(o => o.id === id))
      .filter((d): d is typeof recentObs[number] => Boolean(d))
      .map(d => ({
        id: d.id,
        title: d.title,
        facts: d.facts,
        narrative: d.narrative,
      }));

    // A conclusion that one observation already states is no deduction, whether the draft cites that observation or credits
    // others with it. Checked before the validator, which costs a call.
    if (restatesOneObservation(deduction.conclusion, recentObs) || shown.some(n => excerptsShown(n).some(t => isNearCopy(deduction.conclusion, t)))) {
      stats.rejected++;
      stats.restatementRejects++;
      console.log(`[deductive] rejected as a copy of one observation: "${deduction.conclusion.slice(0, 60)}..."`);
      continue;
    }

    const draft: DeductiveDraft = {
      conclusion: deduction.conclusion,
      premises: deduction.premises ?? [],
      sourceIndices: deduction.source_indices,
    };

    const validation = await validateDeductiveDraft(
      store,
      writer.status === "ready" ? null : llm,
      draft,
      sourceDocs,
      recentObs.map(r => ({
        id: r.id,
        title: r.title,
        facts: r.facts,
        narrative: r.narrative,
      }))
    );

    if (!validation.accepted) {
      stats.rejected++;
      switch (validation.reason) {
        case "contamination":
          stats.contaminationRejects++;
          console.log(
            `[deductive] rejected for contamination (method=${validation.contaminationMethod}): ` +
              `hits=${(validation.contaminationHits ?? []).join(",")} — ` +
              `"${deduction.conclusion.slice(0, 60)}..."`
          );
          break;
        case "invalid_indices":
          stats.invalidIndexRejects++;
          break;
        case "unsupported":
          stats.unsupportedRejects++;
          console.log(
            `[deductive] rejected as unsupported by LLM validator: ` +
              `"${deduction.conclusion.slice(0, 60)}..."`
          );
          break;
        case "empty":
          stats.emptyRejects++;
          break;
      }
      continue;
    }
    // The validator may reword the conclusion into what one observation says.
    if (validation.conclusion && restatesOneObservation(validation.conclusion, recentObs)) {
      stats.rejected++;
      stats.restatementRejects++;
      console.log(`[deductive] rejected as a copy of one observation: "${validation.conclusion.slice(0, 60)}..."`);
      continue;
    }

    stats.accepted++;
    if (validation.fallbackAccepted) {
      stats.validatorFallbackAccepts++;
    }
    // Use validated (possibly LLM-refined) conclusion + premises from
    // here on. This replaces the draft's original text for dedupe,
    // persistence, and the sourceRefs block.
    deduction.conclusion = validation.conclusion ?? deduction.conclusion;
    deduction.premises = validation.premises ?? deduction.premises;

    // Check for duplicate deduction (Jaccard on conclusion text) →
    // contradiction gate (Ext 2). Evaluate ALL near-duplicates, not
    // just the first one, so the decision is order-independent:
    //
    //  - If ANY existing deduction is a non-contradictory duplicate,
    //    skip the new deduction (something already says this).
    //  - Else if ANY existing deduction is an actionable contradiction,
    //    KEEP the new deduction and link to EVERY contradictory match
    //    via `contradicts` relations.
    //  - Else (no Jaccard matches at all) → insert as new.
    const existingDedups = store.db.prepare(`
      SELECT id, title, narrative FROM documents
      WHERE content_type = 'deductive' AND active = 1 AND ${notLegacyArtifactSql("documents")}
      ORDER BY created_at DESC LIMIT 20
    `).all() as { id: number; title: string; narrative: string | null }[];

    // Word for word a stored conclusion, or one drawn that day from the same sources, in whatever order they were cited, and
    // retired since (a forgotten deduction stays forgotten): no judge is needed.
    const sourceSet = [...sourceDocIds].sort((a, b) => a - b);
    const sameDay = store.db.prepare(`
      SELECT narrative, source_doc_ids FROM documents
      WHERE collection = '_clawmem' AND path GLOB ? AND content_type = 'deductive'
    `).all(`deductions/${dateStr}-*`) as { narrative: string | null; source_doc_ids: string | null }[];
    if (
      existingDedups.some(d => sameStatement(d.narrative || d.title, deduction.conclusion)) ||
      sameDay.some(d => sameStatement(d.narrative ?? "", deduction.conclusion) &&
        safeParseDocIds(d.source_doc_ids).sort((a, b) => a - b).join() === sourceSet.join())
    ) {
      stats.dedupSkipped++;
      continue;
    }

    const conclusionWords = new Set(deduction.conclusion.toLowerCase().split(/\s+/).filter(w => w.length > 3));
    const jaccardDuplicates = existingDedups.filter(d => {
      const titleWords = new Set(d.title.toLowerCase().split(/\s+/).filter(w => w.length > 3));
      const intersection = [...conclusionWords].filter(w => titleWords.has(w)).length;
      const union = new Set([...conclusionWords, ...titleWords]).size;
      return union > 0 && intersection / union > 0.5;
    });

    // §J7 two-step contract (v0.29.0): each candidate's classification audit
    // COMMITS FIRST as a standalone precondition; only then may the verdict
    // influence the skip/create decision. Audit-write failure (or a terminal
    // `aborted`) disables the gate for this deduction and the pure-similarity
    // dedup rule — the pre-gate default — applies instead.
    const resolution = resolveJudge();
    const contradictoryDuplicates: { id: number; confidence: number; reason?: string; runId: number }[] = [];
    let hasNonContradictoryDuplicate = false;
    let nonContradictoryRunId: number | null = null;
    let gateUnavailable = false;
    for (const candidate of jaccardDuplicates) {
      const evaluation = await evaluateMergeContradiction(
        resolution,
        candidate.title,
        deduction.conclusion,
        CONTRADICTION_MIN_CONFIDENCE,
      );
      if (evaluation.kind === "aborted") {
        persistMergeEvaluationBestEffort(store.db, "merge-phase3", null, evaluation);
        gateUnavailable = true;
        break;
      }
      let runId: number;
      try {
        runId = store.db.transaction(() =>
          persistMergeEvaluation(store.db, "merge-phase3", null, evaluation)
        )();
      } catch (e) {
        console.error(
          `[deductive] classification audit failed — contradiction gate disabled for this ` +
          `deduction, pure-similarity dedup applies: ${e instanceof Error ? e.message : String(e)}`,
        );
        gateUnavailable = true;
        break;
      }
      if (isActionableContradiction(evaluation.result)) {
        contradictoryDuplicates.push({
          id: candidate.id,
          confidence: evaluation.result.confidence,
          reason: evaluation.result.reason,
          runId,
        });
      } else {
        hasNonContradictoryDuplicate = true;
        nonContradictoryRunId = runId;
        // Don't break — keep scanning to give operator full log coverage,
        // but we already know we'll skip.
      }
    }

    if (gateUnavailable) {
      // Pure-similarity fallback (the pre-gate default, C27): any Jaccard match ⇒
      // skip the new deduction, with NO judge or heuristic influence. The loop only
      // runs when jaccardDuplicates is non-empty, so this always skips.
      stats.dedupSkipped++;
      continue;
    }

    // Skip rule: if ANY non-contradictory duplicate exists, the new
    // deduction is redundant regardless of any contradictions.
    if (hasNonContradictoryDuplicate) {
      stats.dedupSkipped++;
      // The skip decision mutates nothing — record it on the committed
      // precondition run, best-effort (§J7: dedup_skip lives in the precondition).
      if (nonContradictoryRunId != null) {
        try {
          insertJudgeEvent(store.db, {
            runId: nonContradictoryRunId,
            eventType: "verdict",
            action: "dedup_skip",
          });
        } catch { /* best-effort — no mutation to couple */ }
      }
      continue;
    }
    // Otherwise we either have no matches (fall through to insert as new)
    // or only contradictory matches (insert + link).

    // Build the deductive document
    const premisesText = (deduction.premises || []).map(p => `- ${p}`).join('\n');
    const sourceRefs = sourceDocIds.map(id => {
      const obs = recentObs.find(o => o.id === id);
      return obs ? `- "${obs.title}" (${obs.content_type})` : `- doc#${id}`;
    }).join('\n');

    const body = [
      `---`,
      `content_type: deductive`,
      `tags: [auto-deduced, consolidation]`,
      `---`,
      ``,
      `# ${deduction.conclusion.slice(0, 80)}`,
      ``,
      deduction.conclusion,
      ``,
      `## Premises`,
      ``,
      premisesText,
      ``,
      `## Sources`,
      ``,
      sourceRefs,
      ``,
    ].join('\n');

    // The conclusion is part of the name: two conclusions from the same sources on one day are two documents.
    const conclusionKey = hashContent(flatStatement(deduction.conclusion)).slice(0, 12);
    const dedPath = `deductions/${dateStr}-${sourceSet.join('-')}-${conclusionKey}.md`;
    const { body: dedBody, hash } = normalizedContent(body);

    try {
      // One transaction: a failure on the way leaves no half-made document behind.
      const doc = store.db.transaction(() => {
        // The model took its time: a source forgotten, archived or rewritten meanwhile carries no new deduction.
        const asRead = store.db.prepare(`SELECT 1 FROM documents WHERE id = ? AND active = 1 AND hash IS ? AND title IS ? AND facts IS ? AND narrative IS ?
          AND content_type IS ? AND observation_type IS ? AND COALESCE(authored_at, modified_at) IS ?`);
        if (!sourceDocIds.every(id => { const o = recentObs.find(o => o.id === id)!; return asRead.get(id, o.hash, o.title, o.facts, o.narrative, o.content_type, o.observation_type, o.written_at); })) return null;
        store.insertContent(hash, dedBody, timestamp);
        store.insertDocument("_clawmem", dedPath, deduction.conclusion.slice(0, 80), hash, timestamp, timestamp);
        const inserted = store.findActiveDocument("_clawmem", dedPath);
        if (!inserted) throw new Error(`not found after its insert: ${dedPath}`);
        store.updateDocumentMeta(inserted.id, {
          content_type: "deductive",
          confidence: 0.85,
        });
        store.updateObservationFields(dedPath, "_clawmem", {
          observation_type: "deductive",
          facts: JSON.stringify(deduction.premises || []),
          narrative: deduction.conclusion,
        });
        // Store source provenance
        store.db.prepare(`UPDATE documents SET source_doc_ids = ? WHERE id = ?`)
          .run(JSON.stringify(sourceDocIds), inserted.id);
        return inserted;
      })();
      if (!doc) {
        batch.forget();
        console.log(`[deductive] a source was retired or rewritten meanwhile — nothing stored`);
        continue;
      }
      // Create supporting edges in memory_relations
      for (const sourceId of sourceDocIds) {
        try {
          store.db.prepare(`
            INSERT OR IGNORE INTO memory_relations (source_id, target_id, relation_type, weight, created_at)
            VALUES (?, ?, 'supporting', 0.85, datetime('now'))
          `).run(sourceId, doc.id);
        } catch { /* non-fatal */ }
      }

      // Ext 2: If we kept this deduction because it contradicts one
      // or more existing deductive docs, link them ALL via
      // `contradicts` relations so operators can find every conflict
      // via `SELECT * FROM memory_relations WHERE relation_type = 'contradicts'`.
      // Uses the A-MEM convention plural form (P0-enforced).
      if (contradictoryDuplicates.length > 0) {
        const relStmt = store.db.prepare(
          `INSERT OR IGNORE INTO memory_relations
             (source_id, target_id, relation_type, weight, contradict_confidence, metadata, created_at)
           VALUES (?, ?, 'contradicts', 0, ?, ?, datetime('now'))`
        );
        for (const contra of contradictoryDuplicates) {
          try {
            // §J7: the contradicts-edge insert and its audit event commit or roll
            // back together, referencing the candidate's committed precondition
            // run — replacing the old swallowed-failure path for THIS decision.
            store.db.transaction(() => {
              relStmt.run(
                doc.id,
                contra.id,
                contra.confidence,
                JSON.stringify({ reason: contra.reason ?? "" })
              );
              insertJudgeEvent(store.db, {
                runId: contra.runId,
                eventType: "verdict",
                newRef: `doc:${doc.id}`,
                oldRef: `doc:${contra.id}`,
                relation: "contradiction",
                confidence: contra.confidence,
                action: "contradicts_edge",
              });
            })();
            console.log(
              `[deductive] contradiction linked: new #${doc.id} contradicts existing #${contra.id} ` +
                `(confidence=${contra.confidence.toFixed(2)})`
            );
          } catch (e) {
            // The edge AND its event rolled back together — the deduction itself
            // still landed. Loud, not swallowed (§J7).
            console.error(
              `[deductive] contradicts-edge write failed (edge + audit event rolled back) ` +
                `for new #${doc.id} vs existing #${contra.id}: ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        }
      }

      stats.created++;
      console.log(`[deductive] Created: "${deduction.conclusion.slice(0, 60)}..." from ${sourceDocIds.length} sources`);
    } catch (err) {
      batch.forget();
      console.error(`[deductive] Failed to create deduction:`, err);
    }
  }

  return stats;
}

/**
 * Manually trigger deductive synthesis (for CLI or MCP tool).
 */
export async function runDeductiveSynthesis(
  store: Store,
  llm: LlamaCpp,
): Promise<DeductiveSynthesisStats> {
  return await generateDeductiveObservations(store, llm);
}

// =============================================================================
// Surprisal Scoring (k-NN density anomaly detection)
// =============================================================================

export interface SurprisalResult {
  docId: number;
  title: string;
  path: string;
  collection: string;
  contentType: string;
  avgNeighborDistance: number;  // higher = more anomalous
  neighborCount: number;
}

/**
 * Compute surprisal scores for observation documents using k-NN average
 * neighbor distance in embedding space. High-surprisal observations are
 * anomalous — they don't fit existing patterns and deserve curator attention.
 *
 * Uses sqlite-vec's built-in KNN query (vec0 virtual table) for efficiency.
 * Only scores documents that have embeddings (content_vectors + vectors_vec).
 */
export function computeSurprisalScores(
  store: Store,
  options?: { collection?: string; limit?: number; k?: number; minScore?: number }
): SurprisalResult[] {
  const k = options?.k ?? 5;
  const limit = options?.limit ?? 20;
  const minScore = options?.minScore ?? 0;

  // Get observation documents with embeddings (seq=0 = primary fragment)
  let sql = `
    SELECT d.id, d.title, d.path, d.collection, d.content_type,
           cv.hash || '_0' as hash_seq
    FROM documents d
    JOIN content_vectors cv ON d.hash = cv.hash AND cv.seq = 0
    WHERE d.active = 1
      AND d.observation_type IS NOT NULL
      AND ${notLegacyArtifactSql("d")}
  `;
  const params: any[] = [];
  if (options?.collection) {
    sql += ` AND d.collection = ?`;
    params.push(options.collection);
  }
  sql += ` ORDER BY d.modified_at DESC LIMIT 100`;

  const docs = store.db.prepare(sql).all(...params) as {
    id: number; title: string; path: string; collection: string;
    content_type: string; hash_seq: string;
  }[];

  if (docs.length < k + 1) return []; // Not enough docs for meaningful k-NN

  // For each doc, query its k nearest neighbors and compute average distance
  const results: SurprisalResult[] = [];

  // Check if vectors_vec exists
  const vecTable = store.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'`).get();
  if (!vecTable) return [];

  for (const doc of docs) {
    try {
      // Get this doc's embedding from vectors_vec (vec0 returns it as a BLOB, a Uint8Array; storedVector decodes it)
      const vecRow = store.db.prepare(
        `SELECT embedding FROM vectors_vec WHERE hash_seq = ?`
      ).get(doc.hash_seq) as { embedding: Uint8Array } | null;

      if (!vecRow?.embedding) continue;
      // v0.43.7 (82.2 D4): the seed is a STORED vector — decoded and validated before it is used as a query (a
      // malformed blob throws, and this document is skipped by the catch below, as any failed lookup is).
      const seedVector = storedVector(vecRow.embedding, undefined, { context: `surprisal seed ${doc.hash_seq}` });

      // Query k+1 nearest neighbors (first result is the doc itself)
      const neighbors = (store.db.prepare(`
        SELECT distance
        FROM vectors_vec
        WHERE embedding MATCH ?
        ORDER BY distance
        LIMIT ?
      `).all(seedVector, k + 1) as { distance: unknown }[])
        // the one distance predicate: a row whose distance is not usable is not a neighbour
        .map(n => usableDistance(n.distance))
        .filter((d): d is number => d !== null)
        .map(distance => ({ distance }));

      // Skip the first result (self, distance ≈ 0) and compute average
      const nonSelf = neighbors.filter(n => n.distance > 0.001);
      if (nonSelf.length === 0) continue;

      const avgDist = nonSelf.reduce((sum, n) => sum + n.distance, 0) / nonSelf.length;

      if (avgDist >= minScore) {
        results.push({
          docId: doc.id,
          title: doc.title,
          path: doc.path,
          collection: doc.collection,
          contentType: doc.content_type,
          avgNeighborDistance: avgDist,
          neighborCount: nonSelf.length,
        });
      }
    } catch {
      // Skip docs that fail vector lookup (missing embedding, dimension mismatch)
      continue;
    }
  }

  // Sort by surprisal (highest first) and limit
  results.sort((a, b) => b.avgNeighborDistance - a.avgNeighborDistance);
  return results.slice(0, limit);
}

// =============================================================================
// Public API for MCP / CLI
// =============================================================================

/**
 * Get consolidated observations, optionally filtered.
 */
export function getConsolidatedObservations(
  store: Store,
  options?: { collection?: string; trend?: TrendEnum; minProof?: number; limit?: number }
): ConsolidatedObservation[] {
  let sql = `SELECT * FROM consolidated_observations WHERE status = 'active'`;
  const params: any[] = [];

  if (options?.collection) {
    sql += ` AND collection = ?`;
    params.push(options.collection);
  }
  if (options?.trend) {
    sql += ` AND trend = ?`;
    params.push(options.trend);
  }
  if (options?.minProof) {
    sql += ` AND proof_count >= ?`;
    params.push(options.minProof);
  }

  sql += ` ORDER BY proof_count DESC, updated_at DESC LIMIT ?`;
  params.push(options?.limit || 20);

  return store.db.prepare(sql).all(...params) as ConsolidatedObservation[];
}

/**
 * Manually trigger consolidation (for CLI or MCP tool).
 */
export async function runConsolidation(
  store: Store,
  llm: LlamaCpp,
  dryRun: boolean = false
): Promise<{ clustersFound: number; observationsCreated: number }> {
  if (dryRun) {
    // Count unconsolidated observations
    const count = store.db.prepare(`
      SELECT COUNT(*) as cnt FROM documents
      WHERE active = 1 AND invalidated_at IS NULL AND content_type = 'observation' AND facts IS NOT NULL
        AND id NOT IN (
          SELECT value FROM (
            SELECT json_each.value as value
            FROM consolidated_observations co, json_each(co.source_doc_ids)
            WHERE co.status = 'active'
              AND co.id NOT IN (SELECT value FROM json_each(?))   -- the pass retires these first
          )
        )
    `).get(JSON.stringify(echoedPatterns(store).map(p => p.id))) as { cnt: number };

    return { clustersFound: count.cnt, observationsCreated: 0 };
  }

  const last = store.db.prepare(`SELECT COALESCE(MAX(id), 0) AS id FROM consolidated_observations`).get() as { id: number };
  await consolidateObservations(store, llm);
  const created = store.db.prepare(`SELECT COUNT(*) AS cnt FROM consolidated_observations WHERE id > ? AND status = 'active'`).get(last.id) as { cnt: number };

  return { clustersFound: 0, observationsCreated: created.cnt };
}
