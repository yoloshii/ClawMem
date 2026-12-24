# Composite Scoring

Composite scoring blends multiple signals beyond raw search relevance. **It applies to the hook pipeline (context surfacing), the `query` hybrid pipeline, and `memory_retrieve`'s keyword/hybrid/causal/complex modes.** The direct retrieval routes do NOT use it for non-recency queries: since v0.22.0 MCP `vsearch` and `memory_retrieve` semantic/discovery rank by raw vector cosine (`scoreBasis: "vector-cosine"`), and since v0.24.0 MCP `search` ranks by the raw BM25 transform (`scoreBasis: "fts-bm25"`) — metadata (including pin) breaks exact score ties only on all of them. Both splits are measured, not aesthetic: on judged sets against the live vault, raw cosine ranked 16/19 targets #1 (MRR 0.912) vs composite 1/19 (MRR 0.307, 14/19 pushed below the old minScore floor), and raw-FTS ranked 33/43 keyword targets #1 (MRR 0.848) vs composite 6/43 (MRR 0.415) — composite lost even on the fresh-doc-favorable slice (0.348 vs 0.801), so the multipliers below bury keyword relevance rather than refine it. Recency-intent queries keep composite (the Recency column) on every route that had it.

## Formula

```
compositeScore = (w_search * searchScore + w_recency * recencyScore + w_confidence * confidenceScore)
                 * qualityMultiplier * coActivationBoost
```

### Weights

| Signal | Normal (default) | `query` tool | Recency intent |
|--------|------------------|--------------|----------------|
| searchScore | 0.50 | 0.70 | 0.10 |
| recencyScore | 0.25 | 0.15 | 0.70 |
| confidenceScore | 0.25 | 0.15 | 0.20 |

Recency intent is detected automatically when queries contain "latest", "recent", "last session", etc. — and **takes precedence over the `query`-tool weights**: a recency-phrased `query` call still uses the Recency-intent column.

The **`query` tool** uses retrieval-tuned weights (search 0.70) derived from a held-out judged-relevance eval (v0.13.0) — more weight on topical relevance measurably improves graded NDCG@10 without demoting the newest-correct version of evolving docs. The composite `memory_retrieve` modes, the context-surfacing hook, and `search`'s recency branch **keep the Normal column**. The v0.21.0 `retrieval.mcp_direct_tuned_weights` knob is **superseded as of v0.22.0 and has no effect** — the direct-pipeline eval it was gated on measured tuned weights at 1/19 hit@1, and the direct routes moved to raw ordering instead. The key is still parsed (a once-per-process warning is logged if set) so existing configs don't break.

Threshold note: EOS-anchored last-token embedding models (e.g. zembed-1 served correctly) produce a **compressed-high similarity band** — unrelated pairs sit near ~0.4 rather than ~0.2. Relative ordering is what matters; treat absolute `minScore` cutoffs as model-dependent rather than universal.

`searchScore` provenance (v0.23.0): on FTS/BM25 surfaces the input is the monotonic transform `|bm25|/(1+|bm25|)` of FTS5's negative-is-better `bm25()` (through v0.22.0 a clamp bug flattened it to a constant 1.0, which made composite ranking on those surfaces metadata-only); on vector surfaces it is the raw cosine. The two are independent monotonic signals on an uncalibrated common range — composite blends them where pools mix (hooks, REST hybrid), which removes the old unconditional FTS-over-vector dominance but does not make the channels numerically comparable.

## Signal breakdown

### Search score (0.0 - 1.0)

Raw relevance from the search backend — BM25, vector cosine similarity, or RRF-fused hybrid score.

### Recency score (0.0 - 1.0)

Exponential decay based on document age and content type half-life. **Age is measured on effective time (v0.27.0): `authored_at` — when the content was originally written — when known, `modified_at` otherwise.** Mined conversations and synthesized facts carry `authored_at` from their source transcripts, and any vault file can declare it in frontmatter, so historical content ranks by its true age instead of its filing date. The confidence signal's internal recency uses the same effective date; all operational clocks (the dedup window, lifecycle sweeps, the attention-decay access sentinel) stay on filing/update time.

| Content type | Half-life | Behavior |
|-------------|-----------|----------|
| preference, hub | Infinite | Never decay |
| antipattern | Infinite | Never decay |
| decision | 180 days | Very slow decay — silently-abandoned decisions stop winning ranking (§36.11); still attention-decay-exempt; this ranking decay does not delete or archive (lifecycle policy is separate) |
| project | 120 days | Slow decay |
| research, deductive | 90 days | Moderate decay (deductive never decayed before v0.44.0) |
| problem, milestone, note | 60 days | Default |
| conversation, progress | 45 days | Faster decay |
| handoff | 30 days | Fast decay — recent matters most |

Half-lives extend up to 3x for frequently-accessed memories (access reinforcement decays over 90 days). An access is a verified reference (v0.41.0): `feedback-loop` counts one when a turn the document was injected into names it, once per turn. Through v0.40.3 every Stop counted every mention in the session again, and v0.41.0 recomputed the counts once from verified references (see [upgrading](../guides/upgrading.md)).

### Confidence score (0.0 - 1.0)

Starts at 0.5 for new documents. Adjusted by:

- **Contradiction detection** (judge-gated since v0.29.0 — requires `CLAWMEM_JUDGE_*`) — when `decision-extractor` finds a new decision contradicting an old one, the old decision's confidence is lowered. The consolidation worker applies an additional merge-time contradiction gate (v0.7.1): before merging a new pattern into an existing consolidated observation with other words, it checks for contradictions via the configured judge (deterministic heuristic only, `link`-constrained, without one). Contradictory merges are blocked and either linked via the old row's `invalidated_by` backlink (default) or supersede the old row with `status='inactive'` (judge required; see [consolidation safety](architecture.md#consolidation-safety-v071)).
- **Feedback loop** — verified references raise the access count, which boosts confidence (`1 + 0.1·log2(1 + access_count)`, capped at 1.5×)
- **Attention decay** — non-durable types (handoff, progress, conversation, note, project) lose 5% confidence per week without access. Decision, deductive, preference, hub, research, and antipattern types are exempt.

### Quality multiplier (0.7 - 1.3)

```
qualityMultiplier = 0.7 + 0.6 * qualityScore
```

Quality score (0.0 - 1.0) is computed during indexing based on:
- Document length
- Structural elements (headings, lists)
- Decision keywords
- Correction keywords
- Frontmatter richness

A document with headings, structured lists, decision-related terms ("decided", "chose", "tradeoff"), and YAML frontmatter will score near the top of the range. A single paragraph with no structure scores near the bottom and gets penalized to 0.7x in every search result.

### Writing documents that score well

Structure your notes the way you'd want to read them later. Use headings to separate topics — each heading creates a separate fragment that can be embedded and retrieved independently. Bullet lists score better than run-on paragraphs. If a document records a decision, say so explicitly ("We decided X because Y") rather than burying it in narrative.

Frontmatter adds 0.2 to the quality score. Even minimal frontmatter helps:

```yaml
---
title: Switch from REST to gRPC for internal services
type: decision
date: 2026-03-15
---
```

This is not about gaming the scoring system. Documents that score well are also documents that agents (and humans) can actually use — they have structure, they state their purpose, and they're findable by the terms you'd naturally search for.

### Co-activation boost (1.0 - 1.15)

```
coActivationBoost = 1 + min(coCount / 10, 0.15)
```

Documents the agent verifiably referenced together in one turn get up to 15% boost. Since v0.41.0 a co-activation is recorded only by `feedback-loop`, once per pair of documents referenced in the same turn; injection records none (through v0.40.3 `session-bootstrap` and `staleness-check` recorded one for every pair they injected), and v0.41.0 rebuilt the table from verified references.

**Where co-activation is applied depends on the caller.** The composite MCP surfaces (`query`, plus `search` and `vsearch` on recency-intent queries only) pass a co-activation function into `applyCompositeScoring()`, so the boost is part of the composite score used for ranking and — on `vsearch` and `search`, the tools that expose `minScore` — for `minScore` filtering. On the non-recency (raw) regimes of `vsearch` (v0.22.0) and `search` (v0.24.0), co-activation contributes only to the exact-tie key, never to ranking or filtering. The context-surfacing hook does not use co-activation at all since v0.38.0 — the injected order and the admission decision both run on the channel-aware fusion key, and the former post-threshold spreading-activation step was removed (an injection-time rich-get-richer signal trained on the hook's own injections). In the hook, composite scores size the injection tiers (HOT/WARM/COLD) only, so co-activation, pins, and every other composite modifier on this page affect hook output presentation at most — never which documents surface or in what order.

## Additional modifiers

### Pin boost

On composite surfaces, pinned documents receive a +0.3 additive boost (capped at 1.0 total). Pin's contract is **lifecycle retention + prioritization among relevance-equivalent results** — on the raw routes (the vector tools since v0.22.0, and non-recency `search` since v0.24.0) it therefore breaks exact raw-score ties only and never lifts a document over a more relevant one.

**Known cap inversion (v0.36.0 finding):** the 1.0 cap can bind. Quality (×1.3), frequency (×1.10), and canonical (×1.14) multipliers can push a pre-pin composite above 1.0, and `min(1.0, score + 0.3)` then CLAMPS the pinned document DOWN — an unpinned twin with the same signals would outrank it. (Co-activation applies after the cap, so a co-activated pinned doc can still exceed 1.0.) `memory_rank` reports this truthfully as a negative `pinΔ`. A fix is queued behind a judged golden set; until then, treat pins on very-high-scoring documents as retention guarantees, not ranking guarantees.

### Length normalization

```
lengthPenalty = 1 / (1 + 0.5 * log2(max(bodyLength / 500, 1)))
```

Penalizes verbose entries. Floor at 30% of original score.

### Frequency boost

```
freqSignal = (revisions - 1) * 2 + (duplicates - 1)
freqBoost = min(0.10, log1p(freqSignal) * 0.03)
```

Revision count weighted 2x vs duplicate count. Capped at 10%.

### MMR diversity filter

After scoring, results pass through Maximal Marginal Relevance filtering. Documents with Jaccard bigram similarity > 0.6 to a higher-ranked result are demoted (not removed).

## Score distribution and adaptive thresholds

Absolute composite scores vary across vaults due to several factors:

- **Vault size** — smaller vaults produce higher BM25 scores per hit because IDF (inverse document frequency) is less diluted. A 30-doc vault may score 0.8 on a good match while a 3000-doc vault scores 0.4 for equal relevance.
- **Quality multiplier** — ranges 0.7x to 1.3x based on document structure. A vault of well-structured docs with headings, lists, and frontmatter gets systematically higher composite scores than a vault of flat text notes.
- **Embedding model** — zembed-1 (2560d) and EmbeddingGemma (768d) produce different cosine similarity distributions. Higher-dimensional embeddings tend toward lower absolute cosine scores but better relative ordering.
- **Content age** — recency accounts for 25% of composite score. A vault of recent docs (< 30 days old) has minimal decay. A vault of 6-month-old research notes gets significant recency penalties even on strong search relevance.

Since v0.38.0 the context-surfacing hook no longer admits on composite scores at all: relevance admission judges candidates on the fused ordering key — a rank-derived, scale-free signal — with a relative floor (≥ 50% of the top candidate's fused mass; the ratio is per-basis and calibrated by the judged evaluation) and query-level abstention, so vault-to-vault score-scale differences cannot change what the hook surfaces. See [relevance admission](hooks-vs-mcp.md#relevance-admission). The composite score's remaining hook role is sizing the injection tiers. (The pre-v0.38.0 adaptive composite thresholds — best-score ratio + activation floor per profile — survive only as the eval control arm behind `CLAWMEM_ADMISSION_POLICY=composite`.)

MCP tools use fixed absolute `minScore` thresholds since agents control those limits directly.

## Inspecting a live ranking

Since v0.36.0 the `memory_rank` MCP tool runs the real FTS + composite pipeline for a query and returns every factor on this page as numbers — the weights applied, recency and blended-confidence inputs, quality/length/frequency/canonical multipliers, signed pin delta, and co-activation — plus each result's raw-vs-composite rank shift, with raw winners the composite ordering demoted kept visible. The factors are captured inside the scorer (they reproduce the composite score exactly), so the explanation cannot drift from the implementation. See [mcp-tools.md](../reference/mcp-tools.md#memory_rank).
