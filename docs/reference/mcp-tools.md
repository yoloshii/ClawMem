# MCP server tools reference

Complete reference for ClawMem's MCP server tools. These let AI agents search, retrieve, and manage persistent memory. All tools accept an optional `vault` parameter for multi-vault setups. Omit for the default vault.

## Retrieval

**Internal-collection visibility (v0.21.0):** the retrieval tools `search`, `vsearch`, `query`, `query_plan`, `memory_retrieve`, and `find_similar` — plus `memory_rank` since v0.36.0 — exclude the system-internal `_clawmem` collection (observations/deductions/handoffs) by default. Opt-ins: pass `includeInternal: true` (all seven tools), or — on the tools that expose a `collection` parameter (`search`, `vsearch`, `query`, `memory_rank`) — name `_clawmem` explicitly in the filter. `find_similar` auto-includes internal results when the REFERENCE document is itself internal. `intent_search`, `find_causal_links`, `kg_query`, `session_log`, and `timeline` are NOT filtered — system memory is their substrate by design.

**Shared causal pipeline + the WHY observation lane (v0.32.0):** the causal surfaces — `memory_retrieve`'s causal mode, `intent_search`, `query_plan`'s graph clauses, and REST `/retrieve`'s causal mode — run one shared intent-aware pipeline (anchors → intent-weighted RRF → bounded one-hop causal traversal in BOTH directions → adaptive traversal → MPFP → rerank, blended 0.9 rerank + 0.1 first stage since v0.48.0), so their behavior no longer drifts; they differ only in declared stages and visibility policy. On the default-filtered callers (`memory_retrieve` causal, `query_plan` graph), a WHY-classified query additionally anchors into `_clawmem` **observation documents only** (`observations/` path with an observation type — never handoffs or deductions) and follows causal edges one bounded hop each way (≤3 per anchor, ≤10 total); one-hop hits carry `causal: [{anchorDocid, direction: "cause"|"effect"}]` in results. Candidate eligibility (active, non-invalidated, effective-time window, collection policy) is enforced inside every anchor/traversal/MPFP query — ineligible rows never consume beam slots or propagation mass. **Exception:** entity co-occurrence expansion derives from provenance-free aggregates and cannot honor row-level eligibility; it is a legacy stage that runs only on direct `intent_search`, pending provenance-aware co-occurrence.

**Scoring regimes (v0.22.0 vector · v0.24.0 FTS):** the direct retrieval routes — `vsearch` and `memory_retrieve`'s semantic/discovery modes (v0.22.0), and `search` (v0.24.0) — rank non-recency queries by their RAW channel score: vector cosine (`scoreBasis: "vector-cosine"`) on the vector routes, the monotonic BM25 transform (`scoreBasis: "fts-bm25"`) on `search`. Raw values are channel-specific and NOT comparable across channels, across embedding models, or to composite scores. Document metadata — including pin — participates only inside groups of exactly-equal raw scores. On these routes `minScore` filters the raw score and has NO default (omitted = no filter; an explicit `0` is honored). Recency-intent queries ("latest…", "recently…", "yesterday…") keep the composite regime and report `scoreBasis: "composite"` — `vsearch`'s recency branch keeps its 0.3 composite default floor, `search`'s keeps 0 — as do `query`, `query_plan`, and `memory_retrieve`'s keyword/hybrid/causal/complex modes. `find_similar` has always ranked by raw cosine. Rationale — both splits are measured, not aesthetic: on judged sets against the live vault, raw cosine ranked 16/19 targets #1 (MRR 0.912) vs composite 1/19 (0.307); raw-FTS ranked 33/43 keyword targets #1 (MRR 0.848) vs composite 6/43 (0.415), with composite losing even on the fresh-doc-favorable slice (0.348 vs 0.801).

**FTS score provenance (v0.23.0):** the raw `score` on BM25/FTS results is the monotonic transform `|bm25|/(1+|bm25|)` of FTS5's negative-is-better `bm25()` value — bounded [0,1), higher is better, stable across queries. (Through v0.22.0 a clamp bug flattened it to a constant 1.0, so composite ranking on FTS surfaces was effectively metadata-only and score-threshold gates never filtered.) FTS-transform scores and vector cosines are **independent monotonic signals, not a calibrated common scale** — compare within a channel, not across channels.

**Filtered vector results and degradation (v0.21.0; exact since v0.46.0):** a vector leg with a filter — a collection scope, a date window, the WHY lane's observations-only scope, or the default `_clawmem` exclusion — returns the nearest documents inside the filter, exactly (on a large vault with an 8-bit copy of its vectors: with exact scores, and the same documents up to a statistical limit, v0.49.0, [architecture](../concepts/architecture.md#fast-vector-search-on-a-large-vault-v0490); a search that this copy answers has no rounds and no `"round-cap"`; one that falls back to the full vectors has both, as below). A collection scope, a date window or the observations-only scope searches only the eligible documents' fragments, in rounds, until it holds `limit` documents or none remain; the default exclusion first runs the ordinary scan and, when that comes back short, continues over the eligible set. Through v0.45 the leg scanned the whole index and filtered afterwards, so a small collection next to a large one could come back short or empty. A leg that cannot finish is marked `degraded: true` with `degradedReason` `"round-cap"` (its round limit came before `limit` documents; those it holds are the nearest, in order) or `"deadline"` (a caller-supplied time budget ran out; no MCP tool passes one). When the loaded sqlite-vec build is not one this search was verified on, or failed its start-up check, EVERY filtered leg is marked `degradedReason` `"vec-capability"` (one that runs out of a caller's time budget is marked `"deadline"` instead): the verified path did not run, the leg ran the older whole-index scan instead, and its result can be incomplete or still complete — an exclusion-only leg that fills `limit` returns the same documents either way (see [troubleshooting](../troubleshooting.md)). `"excluded-dominant"` and `"cap-truncation"` are no longer produced. A leg that met a stored vector whose returned distance is not usable skips it and carries the count as `vectorFaults`; it is marked `degradedReason` `"vector-fault"` when no other reason applies — and since v0.46.0 so is every vector leg of a vault whose recorded stored-vector health verdict counts bad vectors, WITHOUT `vectorFaults` when the leg met none (the note then names the verdict and `clawmem repair vectors --run`; see the [CLI reference](cli.md#stored-vector-health-verdict-v0460)), and a list reply gives that leg a separate `vector-fault` entry beside any other reason it has; a flat reply keeps the first other reason in its field, with `vectorFaults` beside it. Multi-leg routes (`query`, `query_plan`, `memory_retrieve` complex mode) aggregate `degraded = any(leg)` and list per-leg reasons in `structuredContent.degradedLegs`; single-vector routes (`vsearch`, `find_similar`, `memory_retrieve`'s other modes) report the flat `degraded` + `degradedReason` pair. On the verified path, a filter that matches fewer documents than `limit` returns all of them with no marker, unless the round limit stopped the leg first (`"round-cap"`), a caller's deadline expired at any of the leg's checkpoints, including after its final hydration (`"deadline"`), the leg met an unusable stored vector, or the vault's recorded health verdict counts bad vectors (both `"vector-fault"`); exactness also assumes the vault holds no stored vector whose distance cannot be computed, which can hide other vectors without a marker (see [troubleshooting](../troubleshooting.md)); on an unverified sqlite-vec build every filtered leg carries `"vec-capability"` (or `"deadline"`), as above.

### memory_retrieve

**Recommended entry point.** Auto-classifies query and routes to the optimal backend.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Your question or search query |
| `mode` | enum | `auto` | Override: `keyword`, `semantic`, `causal`, `timeline`, `discovery`, `complex`, `hybrid` |
| `limit` | number | 10 | Max results |
| `compact` | boolean | true | Compact output (snippets vs full content) |
| `includeInternal` | boolean | false | Include system-internal `_clawmem` docs |
| `vault` | string | — | Named vault |

Auto-routing:
- Timeline queries ("last session", "yesterday") → session history
- Causal queries ("why did we", "what caused") → the shared intent-aware causal pipeline with graph traversal (behavioral parity with `intent_search`; default-filtered, plus the WHY observation lane)
- Discovery queries ("similar to", "related to") → vector neighbors. When the whole question is of the form "what else relates to X" and X is exactly one visible document (docid, path or title), the neighbors of that document, as `find_similar` finds them; the reply then names it in `reference` (v0.48.0). Otherwise a vector search for the question's text
- Complex queries (multi-topic) → the same plan runner as `query_plan` (v0.48.0)
- Everything else → full hybrid search

### query

Full hybrid pipeline: BM25 + vector + query expansion + cross-encoder reranking.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Search query |
| `limit` | number | 10 | Max results |
| `compact` | boolean | false | Compact output |
| `collection` | string | — | Filter by collection (comma-separated for multi) |
| `intent` | string | — | Domain hint for ambiguous queries (steers expansion, reranking, chunk selection) |
| `candidateLimit` | number | 30 | Candidates for reranking (tune precision vs speed) |
| `includeInternal` | boolean | false | Include system-internal `_clawmem` docs |
| `vault` | string | — | Named vault |

BM25 strong-signal bypass: skips expansion when top BM25 hit >= 0.85 with gap >= 0.15 (disabled when `intent` is provided).

### search

BM25 only. Zero GPU cost. Non-recency queries rank by the RAW BM25 transform (`scoreBasis: "fts-bm25"`, v0.24.0 — see the regimes note above); recency-intent queries use the composite regime.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Search query |
| `limit` | number | 10 | Max results |
| `minScore` | number | — | Score floor. Non-recency: filters the RAW BM25 transform, NO default (omitted = no filter; explicit `0` honored). Recency-intent: composite floor, default 0 |
| `compact` | boolean | false | Compact output |
| `collection` | string | — | Filter by collection |
| `includeInternal` | boolean | false | Include system-internal `_clawmem` docs |
| `vault` | string | — | Named vault |

Score fields: on non-recency queries the reported ranking score IS the raw BM25 transform (compact `score` and non-compact `compositeScore` both carry it; non-compact `score` is the same raw value). On recency-intent queries compact `score` / non-compact `compositeScore` are composite while non-compact `score` stays the raw transform.

### vsearch

Vector only. Semantic similarity. Non-recency queries rank by RAW cosine (`scoreBasis: "vector-cosine"`, v0.22.0); recency-intent queries use the composite regime.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Search query |
| `limit` | number | 10 | Max results |
| `minScore` | number | — | Raw-cosine floor on non-recency queries (no default — omitted means no filter; explicit `0` honored). Recency-intent queries keep the composite-scale 0.3 default. |
| `compact` | boolean | false | Compact output |
| `collection` | string | — | Filter by collection |
| `includeInternal` | boolean | false | Include system-internal `_clawmem` docs |
| `vault` | string | — | Named vault |

### intent_search

Intent-classified search with graph traversal. Use directly for "why", "when", "who" questions.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Search query |
| `limit` | number | 10 | Max results |
| `force_intent` | enum | — | Override: `WHY`, `WHEN`, `ENTITY`, `WHAT` |
| `enable_graph_traversal` | boolean | true | Master graph switch: `false` disables adaptive traversal, MPFP, entity expansion, AND the one-hop causal step (anchor search + rerank remain) |
| `vault` | string | — | Named vault |

### query_plan

Multi-topic decomposition. Use for complex queries spanning multiple subjects. The clauses are fused by rank (RRF, weighted by clause priority) and scaled to 0–1 before composite scoring (v0.48.0; before, the raw fusion score let recency and confidence decide the order).

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Complex or multi-topic query |
| `limit` | number | 10 | Max results |
| `compact` | boolean | true | Compact output |
| `includeInternal` | boolean | false | Include system-internal `_clawmem` docs |
| `vault` | string | — | Named vault |

### memory_rank

Ranking diagnostic (v0.36.0): runs the real FTS + composite scoring pipeline for a query and returns each result's per-factor breakdown plus raw-vs-composite rank shifts. FTS-only candidates — no vector or LLM stage. Read-only; scores and ordering are exactly what production computes.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Query to explain ranking for |
| `limit` | number | 10 | Results to explain per view (1–50, integer) |
| `collection` | string | — | Filter to collection (single name or comma-separated) |
| `weightProfile` | enum | `default` | `default` = hook/`memory_retrieve` weights (0.50/0.25/0.25); `query` = the `query` tool's (0.70/0.15/0.15). Recency-intent queries use the recency weights regardless, as in production |
| `includeInternal` | boolean | false | Include system-internal `_clawmem` docs — excluded by default |
| `vault` | string | — | Named vault; an unknown name returns the available list |

Output is the **union** of the composite top-`limit` and the raw top-`limit`: a raw winner the composite ordering pushed below the cutoff stays visible, flagged `demotedRawWinner` (text marker `⚠ demoted raw winner`) with its true composite rank. Each item carries `searchScore`, `compositeScore`, `compositeRank`, `rawRank` (production raw ordering, including its pin → legacy-composite → path tie contract), `rankShift` (positive = composite promoted the doc), and a `breakdown` with every factor: weights applied, recency and blended-confidence inputs, quality/length/frequency/canonical multipliers, `pinBoost` (signed — negative means the 1.0 pin cap clamped a high scorer down; see [composite-scoring.md](../concepts/composite-scoring.md#pin-boost)), and the co-activation multiplier. The factors are captured inside the scorer, never re-derived, so they reproduce `compositeScore` exactly.

## Document access

### get

Retrieve a single document by path or docid. A path resolves exactly first (the `clawmem://` path, `collection/path`, then a path inside a collection), then as a path suffix. A suffix and a did-you-mean suggestion never resolve to the `precompact-state.md` snapshot ClawMem ≤ v0.39.x left in Claude Code memory dirs; its exact path or docid does.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `file` | string | required | File path or docid (`#abc123`) |
| `fromLine` | number | — | Start line |
| `maxLines` | number | — | Line limit |
| `lineNumbers` | boolean | false | Include line numbers |
| `vault` | string | — | Named vault |

### multi_get

Retrieve multiple documents by glob pattern or comma-separated list. Each listed path resolves as in `get`. A glob never matches the legacy `precompact-state.md` snapshot, even one that spells its name; list its exact path instead.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `pattern` | string | required | Glob pattern or comma-separated paths |
| `maxLines` | number | — | Line limit per document |
| `maxBytes` | number | 10240 | Max total bytes |
| `lineNumbers` | boolean | false | Include line numbers |
| `vault` | string | — | Named vault |

### find_similar

k-NN vector neighbors of a reference document.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `file` | string | required | Path of reference document |
| `limit` | number | 5 | Max results |
| `includeInternal` | boolean | false | Include system-internal `_clawmem` docs (auto-included when the reference doc is itself internal) |
| `vault` | string | — | Named vault |

### find_causal_links

Evidence-preserving directed causal edge traversal from a document. Each result is
an edge record with invariant `sourceDocId`/`targetDocId` (the physical edge) plus
separate traversal provenance (`predecessorDocId`, `depth`, `direction`), carrying
up to 3 fact-pair witnesses (`sourceFactOrdinal`/`targetFactOrdinal`, fact
snapshots, reasoning, confidence, `strongestAt`/`lastSeenAt`) and an honest
`evidenceCount`. Pre-cut edges without stored witnesses surface one synthesized
`legacy` display witness from edge metadata when it is valid.

**Multi-hop CHAIN quality is experimental**: records at `depth > 1` are per-edge
evidence along a traversal, not a verified causal chain.

Bounds: one combined 50-edge budget across both directions with a truthful
`truncated` flag, and the complete serialized result (text and structured copies
together) is capped at 64 KiB — truncation drops whole edges from both
representations symmetrically in the deterministic order
(depth, weight DESC, sourceDocId, targetDocId, direction).

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `docid` | string | required | Document ID |
| `direction` | enum | `both` | `causes`, `caused_by`, or `both` |
| `depth` | number | 5 | Max traversal depth (1-10) |
| `vault` | string | — | Named vault |

### timeline

Temporal neighborhood — what was created/modified before and after a document.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `docid` | string | required | Document ID |
| `before` | number | 5 | Documents to show before (1-20) |
| `after` | number | 5 | Documents to show after (1-20) |
| `same_collection` | boolean | false | Constrain to same collection |
| `vault` | string | — | Named vault |

### memory_evolution_status

Track how a document's A-MEM metadata evolved over time. Entries that may carry the text of a `precompact-state.md` snapshot ClawMem ≤ v0.39.x indexed (from one the snapshot triggered, or one an older ClawMem wrote after the upgrade, up to the note's next `reset:` entry) are not shown; the `reset:` entry is.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `docid` | string | required | Document ID |
| `limit` | number | 10 | Max evolution entries (1-100) |
| `vault` | string | — | Named vault |

### session_log

Recent session history with handoffs and file changes.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `limit` | number | 10 | Max sessions |
| `vault` | string | — | Named vault |

## Mutations

### memory_pin

Pin a memory: lifecycle retention plus prioritization among relevance-equivalent results. On composite surfaces (hooks, `query`) pinned docs get the +0.3 composite boost; on the raw routes (`vsearch`/`memory_retrieve` semantic-discovery v0.22.0, `search` non-recency v0.24.0) pin wins exact raw-score ties but never overrides a relevance difference.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Search query or path to find the memory |
| `unpin` | boolean | false | Set true to unpin |
| `vault` | string | — | Named vault |

### memory_snooze

Temporarily hide a memory from context surfacing.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Search query or path to find the memory |
| `until` | string | — | ISO date (e.g., `2026-04-01`). Omit to unsnooze. |
| `vault` | string | — | Named vault |

### memory_forget

Permanently deactivate a memory.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | required | Search query or path to find the memory |
| `confirm` | boolean | true | False = preview only |
| `vault` | string | — | Named vault |

**Search behavior (v0.2.6+, all three tools):** Query matching cascades through four strategies: exact path match → BM25 full-text → title-token overlap → vector similarity. This prevents "No matching memory found" errors when the document exists but BM25 fails to match (e.g., too many AND'd terms). Path-like queries (containing `/` or ending in `.md`) try the exact path first — `collection/path`, then a bare `path` when a single document has it (a bare path that several collections share returns the candidates instead of acting, for all three tools) — then a path substring. `memory_forget` requires higher confidence to act — ambiguous matches return candidates instead of mutating. A copy of the `precompact-state.md` snapshot ClawMem ≤ v0.39.x left in Claude Code memory dirs is found only by its exact path; no substring, keyword, title or vector match returns it.

**Targeting confidence (v0.23.0):** the confidence gate (`score ≥ 0.7`, or a ≥ 0.2 gap to the runner-up when more than one candidate exists) is now live for BM25 candidates — through v0.22.0 every FTS candidate carried a constant score of 1.0, so `memory_forget` treated ANY keyword match as high-confidence and auto-selected it. Weak matches — including a lone weak match — now return the candidate list for disambiguation instead of acting. Stricter, safer targeting for a destructive operation.

## Lifecycle

### lifecycle_status

Document lifecycle statistics: active, archived, forgotten (deactivated by forget), pinned, snoozed counts, plus every inactive document broken down by deactivation reason — `absent`, `forget`, `archive`, `unknown-legacy` (no recognised reason — in practice deactivated before v0.31.0).

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `vault` | string | — | Named vault |

### lifecycle_sweep

Archive stale documents based on lifecycle policy. **Archives only — never deletes.**

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `dry_run` | boolean | true | Preview only (no action) |
| `vault` | string | — | Named vault |

Archival is reversible via `lifecycle_restore`. Through v0.29.0 a non-dry-run sweep also
permanently deleted every archived row past `purge_after_days` — a set the preview never
listed or counted. As of v0.30.0 ClawMem does not physically delete document rows on any
path, and `purge_after_days` is inert.

### lifecycle_restore

Restore auto-archived documents.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | — | Search archived docs by keyword |
| `collection` | string | — | Restore all from a collection |
| `all` | boolean | false | Restore everything |
| `vault` | string | — | Named vault |

## Maintenance

### status

Quick index health check.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `vault` | string | — | Named vault |

### reindex

Trigger re-scan of all collections. The summary (and `structuredContent`) carries
`enrichAttempted`/`enrichStored` note counters — a run whose every enrichment produced
nothing reports the gap explicitly instead of an unqualified success (v0.37.0).

From v0.43.7 it also carries `refused`: files skipped because their name starts with a byte-order mark (U+FEFF or
U+FFFE). The summary then ends `!N refused (path starts with a byte-order mark; rename the file)`; each file is named
once per process in the server's stderr. A path, selector element, collection or vault name passed to ANY tool that
starts with such a mark is refused with a tool error naming the field, never stripped; a free-text `query` loses its
leading marks. `kg_query`'s `entity` is either: before a NAME a leading mark is removed; before a canonical entity ID
(an argument that, without its leading spaces and marks, is shaped `vault:type:slug` or equals a stored entity ID) it is
refused with a tool error.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `vault` | string | — | Named vault |

### index_stats

Detailed statistics: content type distribution, staleness, embedding coverage.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `vault` | string | — | Named vault |

### memory_stats

Deterministic lifecycle + ranking-metadata aggregates per collection (v0.36.0). Complements `index_stats` (embedding coverage / content types). Pure SQL, fail-loud, read-only. Includes system collections — nothing is filtered.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `collection` | string | — | Restrict to one collection; an unknown name returns the available list |
| `vault` | string | — | Named vault; an unknown name returns the available list |

Per collection: counts by active state; **origin×active cross-tabs** (`fs` / `api` / legacy-`NULL` rows from the v0.34.0 ownership model — each total/active/inactive); pinned count; accrual (created last 7d/30d) and created-at span; and mean/median/min/max distributions over `access_count`, `confidence`, `quality_score`, and **effective-time age in days** (`authored_at ?? modified_at`, the same axis recency ranking decays on). Counts and cross-tabs cover ALL rows; the distributions cover ACTIVE rows only — ranking never sees inactive rows, so mixing them in would misstate the corpus the scorer operates on. Deactivation reasons are grouped at the end (`null` reason = pre-v0.31.0 rows). Empty distributions (e.g. an inactive-only collection) return `null` fields, rendered `n/a` in text.

### build_graphs

Build temporal backbone and semantic graph.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `graph_types` | array | `["all"]` | `temporal`, `semantic`, or `all` |
| `semantic_threshold` | number | 0.7 | Similarity threshold for semantic edges, from 0 to 1. A value outside that range is refused and nothing is built (v0.43.7). |
| `vault` | string | — | Named vault |

**Response** (v0.28.0+):

| Field | Meaning |
|---|---|
| `temporal` / `semantic` | Edges **newly written by this call**. Inserts are idempotent, so a rebuild over an unchanged corpus correctly returns `0`. |
| `temporalTotal` / `semanticTotal` | Edges of that type **currently in the active graph** — both endpoints active. |
| `semanticSkipped` | v0.43.7. Neighbour rows the semantic build skipped because a stored vector gave no usable distance. Present only when above zero; `clawmem doctor --full` finds the vectors and `clawmem repair vectors` removes them. |

Text output reads `Temporal graph: N new edge(s), M total`.

`0 new` does **not** mean the graph is empty — check the total. Before v0.28.0 these counters
reported insert *attempts* rather than rows written, so a call that persisted nothing could
still report a non-zero count. Only the graph types you request appear in the response; the
REST endpoint differs (see [rest-api.md](rest-api.md)).

### profile

Get or rebuild the user profile (static facts + dynamic context).

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `rebuild` | boolean | false | Force rebuild |

### beads_sync

Sync Beads issues from Dolt backend into the search index.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `project_path` | string | cwd | Path to project with `.beads/` directory |

Runs `bd list --json --limit 0` — the full backlog, not bd's default 50-issue page (v0.20.1). The spawned call disables bd usage metrics (`BD_DISABLE_METRICS=1`, ignored by pre-1.1.0 binaries). Issues carrying bd ≥1.1.0 claim-lease fields render a `**Claim Lease**` line in the indexed document (v0.20.1); upstream's removed `quality_score` field is no longer parsed.

## Vault management

### list_vaults

Show configured vault names and paths. Returns empty in single-vault mode.

### vault_sync

Index markdown from a directory into a named vault.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `vault` | string | required | Target vault name |
| `content_root` | string | required | Directory path to index |
| `pattern` | string | `**/*.md` | Glob pattern |
| `collection_name` | string | vault name | Collection name in the vault |

Restricted-path validation rejects sensitive directories (`/etc/`, `/root/`, `.ssh`, `.env`, `credentials`, `.aws`, `.kube`). The summary carries a `Notes: stored/attempted` line with an explicit warning when enrichment produced nothing (v0.37.0).

### kg_query

Query the SPO knowledge graph for an entity's temporal relationships.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `entity` | string | required | Entity name or ID. A byte-order mark before an ID is refused (v0.43.7); one before a name is removed |
| `as_of` | string | — | Date filter (YYYY-MM-DD) — only facts valid at this date |
| `direction` | enum | `both` | `outgoing`, `incoming`, or `both` |
| `vault` | string | — | Named vault |

**Resolution (v0.43.2):** `entity` resolves through the first of these steps that finds an entity:

1. **An existing canonical ID** (`vault:type:slug`). An argument shaped like an ID is never name-searched: when no entity has that ID, the argument itself is the lookup key, and any facts recorded under it are returned.
2. **An exact name.** Every entity whose name equals the argument, ignoring letter case (non-ASCII letters included) and leading or trailing spaces. When several entities share the name, each one's facts are listed under its own ID, the most-mentioned entity first.
3. **A name search** over entity names only, never IDs or types: the most-mentioned entity with a word of the argument in its name, failing that the most-mentioned one with a name word that starts with a word of the argument. A candidate must contain the argument's numbers in the same order, so `Node 207` never resolves to `Node 202`.

Returns triples with subject, predicate, object, valid_from, valid_to, confidence, and current status. The text header names the resolved entity ID (`Knowledge graph for "X" [vault:type:slug] (N facts):`); after a name search it names the entity chosen and the step that chose it. `structuredContent.resolution` holds `via` (`canonical-id`, `exact-name`, `name-word`, `name-prefix`, or `id-as-given`) and `entities` (`entityId`, `name`, `type` and `facts` for each resolved entity; `type` is empty for an ID used as given), and every fact carries the `entityId` it is listed under.

**Evidence (v0.32.0):** each fact carries `evidenceCount` — the number of UNIQUE evidence sources (distinct `(source document, source fact)` pairs; identical re-sightings collapse) — plus up to 5 `sources` of `{ docId, collection, path, fact, at }` ordered most-recent-first. Evidence with no source document renders as `unattributed`. Text output appends `[evidence ×N; sources: …]` when evidence exists.

### diary_write

Write to the agent's diary. For non-hooked environments where hooks don't capture session context automatically.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `entry` | string | required | Diary entry text |
| `topic` | string | `general` | Topic tag (e.g., 'technical', 'user_facts', 'session') |
| `agent` | string | `agent` | Agent name writing the entry |
| `vault` | string | — | Named vault |

Entries stored via `saveMemory()` with ms-resolution paths to prevent dedup of rapid writes.

### diary_read

Read recent diary entries.

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `last_n` | number | 10 | Number of entries to return |
| `agent` | string | — | Filter by agent name |
| `vault` | string | — | Named vault |
