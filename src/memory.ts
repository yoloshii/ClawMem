import { toDate, epochNow } from "./clock.ts";
/**
 * ClawMem Memory Module - SAME composite scoring layer
 *
 * Provides recency decay, confidence scoring, and composite scoring
 * that overlays on top of QMD's raw search results.
 */

// =============================================================================
// Content Type Half-Lives (days until score drops to 50%)
// =============================================================================

export const HALF_LIVES: Record<string, number> = {
  handoff: 30,
  progress: 45,
  conversation: 45,
  problem: 60,
  milestone: 60,
  note: 60,
  research: 90,
  project: 120,
  preference: Infinity,
  // §36.11: long-finite so silently-abandoned decisions stop winning ranking
  // (supersession only fires on an explicit contradictory write). Ranking
  // durability only — no deletion/archival; access-freq extension still
  // stretches frequently-resurfaced decisions toward 3×.
  decision: 180,
  // v0.44.0: finite, like research. A deduction is drawn from notes of one week and can stop being true.
  deductive: 90,
  hub: Infinity,
  antipattern: Infinity,
};

// =============================================================================
// Confidence Baselines by Content Type
// =============================================================================

export const TYPE_BASELINES: Record<string, number> = {
  decision: 0.85,
  deductive: 0.85,
  preference: 0.80,
  hub: 0.80,
  antipattern: 0.75,
  problem: 0.75,
  research: 0.70,
  milestone: 0.70,
  project: 0.65,
  handoff: 0.60,
  conversation: 0.55,
  progress: 0.50,
  note: 0.50,
};

// =============================================================================
// Content Type Inference
// =============================================================================

export type ContentType = "decision" | "deductive" | "preference" | "hub" | "research" | "project" | "handoff" | "conversation" | "progress" | "milestone" | "problem" | "note";

export function inferContentType(path: string, explicitType?: string): ContentType {
  if (explicitType && explicitType in TYPE_BASELINES) return explicitType as ContentType;

  const lower = path.toLowerCase();
  if (lower.includes("decision") || lower.includes("adr/") || lower.includes("adr-")) return "decision";
  if (lower.includes("hub") || lower.includes("moc") || lower.match(/\/index\.md$/)) return "hub";
  if (lower.includes("research") || lower.includes("investigation") || lower.includes("analysis")) return "research";
  if (lower.includes("project") || lower.includes("epic") || lower.includes("initiative")) return "project";
  if (lower.includes("handoff") || lower.includes("handover") || lower.includes("session")) return "handoff";
  if (lower.includes("conversation") || lower.includes("convo") || lower.includes("chat") || lower.includes("transcript")) return "conversation";
  if (lower.includes("progress") || lower.includes("status") || lower.includes("standup") || lower.includes("changelog")) return "progress";
  return "note";
}

// =============================================================================
// Memory Type Classification (E10)
// =============================================================================

export type MemoryType = "episodic" | "semantic" | "procedural";

/**
 * Infer memory type from content metadata.
 * - episodic: session events, handoffs, progress (time-bound)
 * - semantic: facts, decisions, knowledge (declarative)
 * - procedural: how-to, patterns, workflows (actionable)
 */
export function inferMemoryType(path: string, contentType: string, body?: string): MemoryType {
  if (["handoff", "progress", "conversation"].includes(contentType)) return "episodic";
  if (["decision", "deductive", "hub", "research"].includes(contentType)) return "semantic";
  if (body && /\b(step\s+\d|workflow|recipe|how\s+to|procedure|runbook|playbook)\b/i.test(body)) return "procedural";
  if (path.includes("sop") || path.includes("runbook") || path.includes("playbook")) return "procedural";
  if (contentType === "antipattern") return "semantic";
  return "semantic";
}

// =============================================================================
// Recency Score
// =============================================================================

/**
 * Compute effective half-life adjusted by access frequency.
 * Frequently accessed memories decay slower (up to 3x base half-life).
 */
function effectiveHalfLife(
  baseHalfLife: number,
  accessCount: number,
  lastAccessedAt?: Date | string | null,
  now: Date = toDate(epochNow())
): number {
  if (!isFinite(baseHalfLife) || accessCount <= 0) return baseHalfLife;

  let freshness = 1.0;
  if (lastAccessedAt) {
    const lastAccess = typeof lastAccessedAt === "string" ? new Date(lastAccessedAt) : lastAccessedAt;
    if (!isNaN(lastAccess.getTime())) {
      const daysSinceAccess = (now.getTime() - lastAccess.getTime()) / (1000 * 60 * 60 * 24);
      freshness = Math.max(0, 1 - daysSinceAccess / 90);
    }
  }

  const extension = baseHalfLife * 0.3 * Math.log1p(accessCount * freshness);
  return Math.min(baseHalfLife * 3, baseHalfLife + extension);
}

export function recencyScore(
  modifiedAt: Date | string,
  contentType: string,
  now: Date = toDate(epochNow()),
  accessCount: number = 0,
  lastAccessedAt?: Date | string | null
): number {
  const baseHalfLife = HALF_LIVES[contentType] ?? 60;
  if (!isFinite(baseHalfLife)) return 1.0;

  const halfLife = effectiveHalfLife(baseHalfLife, accessCount, lastAccessedAt, now);

  const modified = typeof modifiedAt === "string" ? new Date(modifiedAt) : modifiedAt;
  if (isNaN(modified.getTime())) return 0.5;
  const daysSince = (now.getTime() - modified.getTime()) / (1000 * 60 * 60 * 24);
  if (daysSince <= 0) return 1.0;
  const result = Math.pow(0.5, daysSince / halfLife);
  return Number.isFinite(result) ? result : 0;
}

// =============================================================================
// Confidence Score
// =============================================================================

export function confidenceScore(
  contentType: string,
  decayAt: Date | string,
  accessCount: number,
  now: Date = toDate(epochNow()),
  lastAccessedAt?: Date | string | null,
  modifiedAtForBackfill?: Date | string
): number {
  // §51.1 D8 — three time inputs with distinct roles:
  //   decayAt              — content/effective time (authoredAt ?? modifiedAt); drives ONLY the
  //                          internal recency term. Index-time callers pass mtime (stored
  //                          confidence stays operational in every lane).
  //   lastAccessedAt       — operational; attention-decay elapsed time (unchanged).
  //   modifiedAtForBackfill — operational filing time; used ONLY by the backfilled-sentinel
  //                          comparison below (last_accessed_at is backfilled FROM modified_at,
  //                          so the sentinel must compare against filing time, never decayAt).
  //                          Defaults to decayAt for callers with no separate axis.
  const baseline = TYPE_BASELINES[contentType] ?? 0.5;
  const recency = recencyScore(decayAt, contentType, now);
  const safeAccess = Number.isFinite(accessCount) && accessCount >= 0 ? accessCount : 0;
  const accessBoost = Math.min(1.5, 1 + Math.log2(1 + safeAccess) * 0.1);

  // Attention decay: reduce confidence if not accessed recently (5% per week)
  // Only apply to episodic/progress content — skip for durable types (decision, hub, research)
  // Also skip if last_accessed_at was backfilled from modified_at (no real access yet)
  const DECAY_EXEMPT_TYPES = new Set(["decision", "deductive", "hub", "research", "antipattern", "preference"]);
  let attentionDecay = 1.0;
  if (lastAccessedAt && !DECAY_EXEMPT_TYPES.has(contentType)) {
    const lastAccess = typeof lastAccessedAt === "string" ? new Date(lastAccessedAt) : lastAccessedAt;
    const backfillRef = modifiedAtForBackfill ?? decayAt;
    const modified = typeof backfillRef === "string" ? new Date(backfillRef) : backfillRef;
    if (!isNaN(lastAccess.getTime())) {
      // Skip decay if last_accessed_at == modified_at (backfilled, no real access)
      const isBackfilled = Math.abs(lastAccess.getTime() - modified.getTime()) < 1000;
      if (!isBackfilled) {
        const daysSinceAccess = (now.getTime() - lastAccess.getTime()) / (1000 * 60 * 60 * 24);
        if (daysSinceAccess > 0) {
          attentionDecay = Math.max(0.5, Math.pow(0.95, daysSinceAccess / 7));
        }
      }
    }
  }

  const result = Math.min(1.0, baseline * recency * accessBoost * attentionDecay);
  return Number.isFinite(result) ? result : 0;
}

// =============================================================================
// Composite Scoring
// =============================================================================

export type CompositeWeights = {
  search: number;
  recency: number;
  confidence: number;
};

export const DEFAULT_WEIGHTS: CompositeWeights = { search: 0.5, recency: 0.25, confidence: 0.25 };
export const RECENCY_WEIGHTS: CompositeWeights = { search: 0.1, recency: 0.7, confidence: 0.2 };
// Query-tool retrieval weights (Phase B, 2026-06-25). A held-out judged eval (n=199, GLM-5.2 judge,
// quadratic-weighted κ=0.681 vs an independent annotator) showed the default 0.50 search weight
// under-weights topical relevance for a work-memory vault: w_search 0.70 lifts graded NDCG@10 by +0.064
// (paired permutation p<1e-4, robust across precision/exploratory/temporal families) with ZERO freshness regression —
// the newest-correct doc is never demoted in the supersession guard (demotionRate 0), whereas 0.80
// demotes it out of the top-10 in 2/19 cases. Applied ONLY by the `query` tool's full hybrid+rerank
// pipeline (the path the eval mirrored). NOT applied under recency intent — RECENCY_WEIGHTS wins by
// construction in applyCompositeScoring. See BLEND-COMPOSITE-REBALANCE-DESIGN.md §11.12.
export const QUERY_WEIGHTS: CompositeWeights = { search: 0.7, recency: 0.15, confidence: 0.15 };

const RECENCY_PATTERNS = [
  /\brecent(ly)?\b/i,
  /\blatest\b/i,
  /\blast\s+(session|time|week|month|few\s+days)\b/i,
  /\bleft\s+off\b/i,
  /\bwhere\s+(was|were)\s+(we|i)\b/i,
  /\bpick\s+up\b/i,
  /\bcontinue\b/i,
  /\byesterday\b/i,
  /\btoday\b/i,
  /\bwhat\s+(was|were)\s+(we|i)\s+(doing|working)\b/i,
];

export function hasRecencyIntent(query: string): boolean {
  return RECENCY_PATTERNS.some(p => p.test(query));
}

export function compositeScore(
  searchScore: number,
  recency: number,
  confidence: number,
  weights: CompositeWeights = DEFAULT_WEIGHTS
): number {
  // Guard against NaN propagation
  const s = Number.isFinite(searchScore) ? searchScore : 0;
  const r = Number.isFinite(recency) ? recency : 0;
  const c = Number.isFinite(confidence) ? confidence : 0;
  const result = weights.search * s + weights.recency * r + weights.confidence * c;
  return Number.isFinite(result) ? result : 0;
}

// =============================================================================
// Apply Composite Scoring to Search Results
// =============================================================================

export type EnrichedResult = {
  filepath: string;
  displayPath: string;
  title: string;
  score: number;
  body?: string;
  contentType: string;
  modifiedAt: string;
  authoredAt?: string | null;  // §51.1: authorship time; null/absent = unknown → modifiedAt
  accessCount: number;
  confidence: number;
  qualityScore: number;
  pinned: boolean;
  context: string | null;
  hash: string;
  docid: string;
  collectionName: string;
  bodyLength: number;
  source: "fts" | "vec";
  chunkPos?: number;
  fragmentType?: string;
  fragmentLabel?: string;
  lastAccessedAt?: string | null;
  // Engram integration: frequency/evolution metadata
  duplicateCount: number;
  revisionCount: number;
};

/**
 * Per-factor decomposition of one result's composite score (the `memory_rank`
 * explain surface, v0.36.0). Every field is captured from the SAME computation
 * that produced `compositeScore` — never recomputed — so the identity
 *   (weightedBlend × qualityMultiplier × lengthFactor × frequencyBoostMultiplier
 *    × canonicalMultiplier + pinBoost) × coActivationMultiplier === finalComposite
 * holds exactly: `lengthFactor` already reflects the 0.3 floor, and `pinBoost` is
 * the delta actually applied after the 1.0 cap (0 when unpinned).
 */
export type RankBreakdown = {
  weights: CompositeWeights;
  recencyIntent: boolean;
  searchScore: number;
  recencyScore: number;
  computedConfidence: number;
  storedConfidence: number;
  blendedConfidence: number;
  /** weights.search·search + weights.recency·recency + weights.confidence·confidence */
  weightedBlend: number;
  qualityMultiplier: number;
  /** The length multiplier max() ACTUALLY selected: 0.3 when the floor branch won,
   *  else 1/(1+0.5·log2(len/500)). For negative pre-length scores the selection flips
   *  relative to the sign-positive reading — the recorded factor always reproduces the
   *  applied result exactly. */
  lengthFactor: number;
  lengthFloorApplied: boolean;
  frequencyBoostMultiplier: number;
  canonicalMultiplier: number;
  /** Additive pin delta actually applied (post-cap); 0 when unpinned. NEGATIVE when
   *  the 1.0 cap clamps an above-1.0 pre-pin score down — for such docs the pin
   *  branch acts as clamp-to-1.0, not a boost (quality/frequency/canonical
   *  multipliers can push the pre-pin composite to ~1.63). */
  pinBoost: number;
  /** Filled during the co-activation stage; 1 when no boost applied */
  coActivationMultiplier: number;
  /** Recency-intent queries additionally resort handoff/decision/progress first —
   *  an ORDERING effect on the result list, not a score change */
  typePriorityResort: boolean;
  /** Equals the result's compositeScore (kept in sync through co-activation) */
  finalComposite: number;
};

export type ScoredResult = EnrichedResult & {
  compositeScore: number;
  recencyScore: number;
  rankBreakdown?: RankBreakdown;
};

export type CoActivationFn = (path: string) => { path: string; count: number }[];

const STABLE_PROFILE_PATTERNS = [
  /\b(pronouns?|timezone|time\s*zone|location|locale|home\s+base)\b/i,
  /\b(preferences?|prefers?|identity|profile|bio|about\s+me)\b/i,
  /\b(who\s+(am\s+i|is\s+\w+)|what\s+(do\s+i|does\s+\w+)\s+(prefer|use|avoid))\b/i,
];

function hasStableProfileIntent(query: string): boolean {
  return STABLE_PROFILE_PATTERNS.some(p => p.test(query));
}

function canonicalMemoryMultiplier(path: string, contentType: string, query: string): number {
  if (hasRecencyIntent(query) || !hasStableProfileIntent(query)) return 1.0;

  const lower = path.toLowerCase();
  if (/(^|\/)(core\/memory|memory\/core|profile|identity|soul)\.md$/.test(lower)) return 1.14;
  if (/(^|\/)users\/[^/]+\.md$/.test(lower)) return 1.14;
  if (contentType === "preference") return 1.08;
  return 1.0;
}

export type CompositeScoringOptions = {
  /** Query-scoped weights override. Replaces DEFAULT_WEIGHTS; NOT applied under recency intent unless forceWeights. */
  weights?: CompositeWeights;
  /** Injected clock for deterministic scoring (tests/eval). Defaults to toDate(epochNow()). */
  now?: Date;
  /** Test/experiment only: apply `weights` even under recency intent (bypass the RECENCY_WEIGHTS switch). */
  forceWeights?: boolean;
  /** Attach a per-factor RankBreakdown to each result (memory_rank). Zero scoring change. */
  explain?: boolean;
};

export function applyCompositeScoring(
  results: EnrichedResult[],
  query: string,
  coActivationFn?: CoActivationFn,
  options?: CompositeScoringOptions
): ScoredResult[] {
  const recencyIntent = hasRecencyIntent(query);
  // Recency intent keeps RECENCY_WEIGHTS (production contract) unless forceWeights overrides (experiments).
  // A query-scoped `weights` override otherwise replaces DEFAULT_WEIGHTS; absent options => exact prior behavior.
  const weights = (recencyIntent && !options?.forceWeights)
    ? RECENCY_WEIGHTS
    : (options?.weights ?? (recencyIntent ? RECENCY_WEIGHTS : DEFAULT_WEIGHTS));
  const now = options?.now ?? toDate(epochNow());

  const scored = results.map(r => {
    // §51.1: rank recency by content time — authorship when known, filing time
    // otherwise. modifiedAt still rides along for the backfill sentinel.
    const effectiveAt = r.authoredAt ?? r.modifiedAt;
    const recency = recencyScore(effectiveAt, r.contentType, now, r.accessCount, r.lastAccessedAt);
    const computed = confidenceScore(r.contentType, effectiveAt, r.accessCount, now, r.lastAccessedAt, r.modifiedAt);
    // Blend stored confidence (from contradiction lowering, feedback boosts) with computed.
    // Default stored=0.5 → 100% computed. Stored deviations shift the result proportionally.
    const storedConf = r.confidence ?? 0.5;
    const conf = storedConf === 0.5 ? computed : Math.min(1.0, computed * (storedConf / 0.5) * 0.5 + computed * 0.5);
    const composite = compositeScore(r.score, recency, conf, weights);

    // Quality multiplier: 0.5 default → 1.0x (no effect)
    // Range: 0.0 → 0.7x penalty, 1.0 → 1.3x boost
    const qualityMultiplier = 0.7 + 0.6 * (r.qualityScore ?? 0.5);
    let adjusted = composite * qualityMultiplier;

    // Length normalization: penalize verbose entries that dominate via keyword density
    // anchor=500 chars. At anchor → 1.0x, 1000 → 0.75x, 2000 → 0.57x. Never boosts short docs.
    // The two branches are computed explicitly so explain can record the factor max()
    // ACTUALLY selected — for a negative pre-length score (unconstrained stored
    // confidence can drive the blend negative) the selection flips relative to the
    // sign-positive reading, and recording max(0.3, lenFactor) would break the identity.
    const lenRatio = Math.log2(Math.max((r.bodyLength || 500) / 500, 1));
    const lenFactor = 1 / (1 + 0.5 * lenRatio);
    const lenFloorBranch = adjusted * 0.3;
    const lenScaledBranch = adjusted * lenFactor;
    const lenFloorSelected = lenFloorBranch > lenScaledBranch;
    adjusted = Math.max(lenFloorBranch, lenScaledBranch);

    // Engram integration: revision durability signal (Phase 3)
    // revision_count is weighted more heavily than duplicate_count (evolution vs noise).
    // Capped at 10% to prevent runaway amplification.
    const revisions = (r.revisionCount || 1) - 1;
    const duplicates = (r.duplicateCount || 1) - 1;
    const freqSignal = revisions * 2 + duplicates; // revisions weighted 2x
    const freqBoost = freqSignal > 0 ? Math.min(0.10, Math.log1p(freqSignal) * 0.03) : 0;
    adjusted *= (1 + freqBoost);

    const canonicalMult = canonicalMemoryMultiplier(r.displayPath, r.contentType, query);
    adjusted *= canonicalMult;

    // Pin boost: +0.3 additive, capped at 1.0
    const prePin = adjusted;
    if (r.pinned) {
      adjusted = Math.min(1.0, adjusted + 0.3);
    }

    const scoredResult: ScoredResult = { ...r, compositeScore: adjusted, recencyScore: recency };
    if (options?.explain) {
      scoredResult.rankBreakdown = {
        weights,
        recencyIntent,
        searchScore: r.score,
        recencyScore: recency,
        computedConfidence: computed,
        storedConfidence: storedConf,
        blendedConfidence: conf,
        weightedBlend: composite,
        qualityMultiplier,
        lengthFactor: lenFloorSelected ? 0.3 : lenFactor,
        lengthFloorApplied: lenFloorSelected,
        frequencyBoostMultiplier: 1 + freqBoost,
        canonicalMultiplier: canonicalMult,
        pinBoost: adjusted - prePin,
        coActivationMultiplier: 1,
        typePriorityResort: recencyIntent,
        finalComposite: adjusted,
      };
    }
    return scoredResult;
  });

  // Co-activation boost: docs frequently accessed alongside top results get a boost
  if (coActivationFn && scored.length > 1) {
    const topQuartile = Math.max(1, Math.floor(scored.length * 0.25));
    // Co-activations are recorded using displayPath format (collection/path),
    // but scored results use filepath format (clawmem://collection/path).
    // Normalize: strip clawmem:// prefix for lookup, match back via both formats.
    const stripPrefix = (p: string) => p.startsWith("clawmem://") ? p.slice(10) : p;
    const topDisplayPaths = new Set(scored.slice(0, topQuartile).map(r => stripPrefix(r.filepath)));
    const coActivatedCounts = new Map<string, number>();

    for (const topPath of topDisplayPaths) {
      const partners = coActivationFn(topPath);
      for (const p of partners) {
        if (!topDisplayPaths.has(p.path)) {
          coActivatedCounts.set(p.path, (coActivatedCounts.get(p.path) || 0) + p.count);
        }
      }
    }

    if (coActivatedCounts.size > 0) {
      for (const r of scored) {
        const coCount = coActivatedCounts.get(stripPrefix(r.filepath));
        if (coCount) {
          // Boost capped at 15% to prevent runaway amplification
          const coMult = 1 + Math.min(coCount / 10, 0.15);
          r.compositeScore *= coMult;
          if (r.rankBreakdown) {
            r.rankBreakdown.coActivationMultiplier = coMult;
            r.rankBreakdown.finalComposite = r.compositeScore;
          }
        }
      }
    }
  }

  // Sort by composite score descending
  scored.sort((a, b) => b.compositeScore - a.compositeScore);

  // Boost handoff/decision types when recency intent detected
  if (hasRecencyIntent(query)) {
    const priority = new Set<string>(["handoff", "decision", "progress"]);
    scored.sort((a, b) => {
      const aPriority = priority.has(a.contentType) ? 1 : 0;
      const bPriority = priority.has(b.contentType) ? 1 : 0;
      if (aPriority !== bPriority) return bPriority - aPriority;
      return b.compositeScore - a.compositeScore;
    });
  }

  return scored;
}
