# ClawMem — Agent Quick Reference

On-device retrieval-augmented memory for Claude Code, OpenClaw, and Hermes agents. **Hooks** auto-inject context (~90%); **MCP tools** cover targeted recall (~10%). TypeScript on Bun, MIT.

This file is the **lean root SSOT** — agent-facing essentials only. Deep reference lives in `docs/` (linked throughout, indexed at the bottom). `CLAUDE.md` is an `@AGENTS.md` import; `SKILL.md` is the portable on-demand operating reference.

---

## Inference at a glance

Three services — **embedding**, **LLM** (query expansion / intent / A-MEM / Stop-hook observer), **reranker**. Default: all three as `llama-server` with an in-process `node-llama-cpp` fallback that auto-downloads on first use (works with no GPU). The `bin/clawmem` wrapper points at `localhost:8088/8089/8090`. **Always run via `bin/clawmem`** — it sets the endpoints.

**Choose a stack:**
- **native** (default) — EmbeddingGemma-300M + qmd-query-expansion-1.7B + qwen3-reranker-0.6B · ~4 GB or in-process · **permissive, commercial OK** · zero-config.
- **z / SOTA** — zembed-1 + qmd-query-expansion-1.7B + zerank-2 **Q8_0 GGUF** (carries its score head; or the bf16 seq-cls sidecar) · ~13 GB (~16 GB with the sidecar) · **Apache-2.0, commercial OK** · best recall.
- **cloud embedding** — Jina/OpenAI/Voyage/Cohere · embedding **only** (LLM + reranker stay local) · no local GPU needed.

**Landmines:**
- Most zerank-2 **GGUFs are inert** — llama.cpp's standard converter drops the score head → ranking silently collapses to RRF. Serve the validated **Q8_0 GGUF that carries the head** (`seamon67/Zerank-2-GGUF`, see [inference services](docs/guides/inference-services.md)) or the bf16 **seq-cls sidecar**; verify with `clawmem rerank-health` (liveness ≠ correctness).
- **A squatted port answers HTTP but serves nothing** — an unrelated service on 8088/8089 used to disable enrichment silently forever. Since v0.37.0 persistent HTTP errors trip the 60s cooldown (405/501 instantly, other non-2xx after 3 consecutive) so the fallback engages, and `clawmem doctor` shape-probes `CLAWMEM_LLM_URL` with a real completion.
- `-ub` must equal `-b` for embedding/reranking (non-causal attention) or `llama-server` asserts.
- A model other than EmbeddingGemma usually wants its own prompt format: `CLAWMEM_EMBED_FORMAT=qwen3|plain` (v0.47.0), the same in every process, then `clawmem embed --force`.
- Another LLM behind the same `CLAWMEM_LLM_URL`: cached query expansions follow by themselves in `query` when the server has llama.cpp's `/props`. The prompt hook does not check: change `CLAWMEM_LLM_PROVIDER_ID` with the model (v0.50.0).
- Changing embedding dimensions → `clawmem embed --force` (full re-embed).
- Changing the embedding **model** (even at the same dimension) → `clawmem embed --force`; querying otherwise now throws `VecReadModelMismatchError` instead of serving cosine-meaningless results (v0.18.0).
- `CLAWMEM_NO_LOCAL_MODELS=true` to fail fast instead of silent CPU fallback.

→ Stack decision matrix + server setup: [docs/guides/inference-services.md](docs/guides/inference-services.md) · cloud: [docs/guides/cloud-embedding.md](docs/guides/cloud-embedding.md) · all env vars: [docs/reference/configuration.md](docs/reference/configuration.md).

---

## Install

```bash
npm install -g clawmem                      # or: bun add -g clawmem
clawmem bootstrap ~/notes --name notes      # init + index + embed + hooks + MCP

# Or step by step:
clawmem init
clawmem collection add ~/notes --name notes
clawmem update --embed
clawmem setup hooks && clawmem setup mcp
clawmem doctor                              # full health check (clawmem status = quick)
```

→ Quickstart + index patterns: [docs/quickstart.md](docs/quickstart.md) · hooks/MCP: [docs/guides/setup-hooks.md](docs/guides/setup-hooks.md), [docs/guides/setup-mcp.md](docs/guides/setup-mcp.md) · background services: [docs/guides/systemd-services.md](docs/guides/systemd-services.md) · upgrading: [docs/guides/upgrading.md](docs/guides/upgrading.md).

---

## Memory retrieval (90/10 rule)

### Tier 2 — automatic (hooks, zero agent effort)

| Hook | Trigger | Does |
|------|---------|------|
| `context-surfacing` | UserPromptSubmit | retrieval gate → profile-driven hybrid search → FTS supplement → file-aware search → snooze/noise filters → relevance admission on the ordering key → tiered injection → `<vault-context>` (+ optional `<vault-facts>` SPO triples, `<vault-routing>` hint). Budget/results/vector-timeout/escalation driven by `CLAWMEM_PROFILE`. |
| `postcompact-inject` | SessionStart (compact) | re-injects THIS session's pre-compaction state + recent vault decisions, framed as reference data → `<vault-postcompact>` |
| `curator-nudge` | SessionStart | surfaces curator actions; nudges when the report is stale |
| `precompact-extract` | PreCompact | extracts the last typed request / decisions / file paths / open questions before compaction → the vault's session-keyed `compaction_state` row |
| `decision-extractor` | Stop | LLM → observations + contradiction detection + SPO triples from the turns after its cursor, each turn once (v0.41.0) → the session's own decision/antipattern docs (+ the causal witness writer when `CLAWMEM_CAUSAL_WRITER` is `shadow`/`on` — default `off`) |
| `handoff-generator` | Stop | per-turn digest (no model) + throttled incremental LLM summary → the session's handoff |
| `handoff-generator` | SessionEnd | render-only flush of the handoff's latest turns (v0.41.0; no transcript read, no model) |
| `feedback-loop` | Stop | credits each surfaced note once per turn when that turn verifiably names it → access count, utility signal, recall event, same-turn co-activations |

**Default behavior:** read injected `<vault-context>` first; if sufficient, answer immediately.
**Blind spots (by design):** hooks filter `_clawmem/` artifacts, enforce score thresholds, cap token budget — **absence in `<vault-context>` does NOT mean absence in memory.** If expected memory wasn't surfaced, escalate to Tier 3. Note the default-filtered MCP retrieval tools (`search`, `vsearch`, `query`, `query_plan`, `memory_retrieve`, `find_similar`; `memory_rank` since v0.36.0) exclude `_clawmem` by default since v0.21.0 — pass `includeInternal: true` when system-internal memory (observations/handoffs/deductions) is the target. `intent_search`, `find_causal_links`, `kg_query`, `session_log`, and `timeline` are NOT filtered — system memory is their substrate by design. Since v0.32.0, WHY-classified queries on the filtered causal routes additionally reach `_clawmem` *observation* documents (never handoffs/deductions) through a bounded observation lane, so causal answers can surface their reasoning artifacts without `includeInternal`.
**Profiles:** `speed` / `balanced` (default) / `deep` set the token budget, max results, vector timeout, and `factsTokens`; only `deep` adds query expansion + reranking to the hook path. (Kept-score ratios / activation floors are consulted only by the eval-only composite control arm, `CLAWMEM_ADMISSION_POLICY=composite` — production admission is the profile-independent relevance policy, v0.38.0.) → [docs/concepts/hooks-vs-mcp.md](docs/concepts/hooks-vs-mcp.md).

### Tier 3 — agent-initiated (one targeted MCP call)

**3-rule escalation gate — escalate ONLY when one fires:**
1. **Low-specificity injection** — `<vault-context>` is empty or lacks the specific fact the task requires.
2. **Cross-session question** — "why did we decide X", "what changed since last time", "when did we start Y".
3. **Pre-irreversible check** — before a destructive / hard-to-reverse change, check the vault for prior decisions.

All other retrieval is handled by Tier 2 hooks. **Do NOT call MCP tools speculatively.**

**Routing** — PREFERRED: `memory_retrieve(query)` auto-classifies and routes to the optimal backend.

```
1a. General recall      -> query(query, compact=true, limit=20)
    Full hybrid: BM25 + vector + expansion + deep rerank. Supports compact, collection,
    intent, candidateLimit. BM25 strong-signal bypass skips expansion when top hit >= 0.85
    with gap >= 0.15 (disabled when intent is provided).
1b. Causal/why/when/entity -> intent_search(query, enable_graph_traversal=true)
    MAGMA intent classification + intent-weighted RRF + multi-hop graph traversal.
    Use DIRECTLY (not as a fallback) for "why" / "when" / "how did X lead to Y" / entity links.
    Override: force_intent="WHY"|"WHEN"|"ENTITY"|"WHAT". (1a vs 1b are parallel, chosen by query type.)
1c. Multi-topic         -> query_plan(query, compact=true)
    Decomposes into 2-4 typed clauses (bm25/vector/graph), runs them in parallel, merges via RRF.
2.  Progressive disclosure -> multi_get("path1,path2") for full content of top hits
3.  Spot checks         -> search(query) (BM25, 0 GPU)  or  vsearch(query) (vector, 1 GPU)
4.  Causal edges        -> find_causal_links(docid, direction="both", depth=5)
5.  Entity facts        -> kg_query(entity)  (SPO triples; NOT causal "why" — that's intent_search)
6.  Temporal context    -> timeline(docid, before=5, after=5)
```

| Tool | Purpose |
|------|---------|
| `memory_retrieve` | **Preferred.** Auto-classifies + routes. Use instead of choosing manually. |
| `query` | Full hybrid (BM25 + vector + rerank). General-purpose. WRONG for "why" (→ `intent_search`) or cross-session (→ `session_log`). |
| `intent_search` | "why did we decide X" / "what caused Y" / "who worked on Z". Classifies intent, traverses graph edges — decision chains `query` can't find. |
| `query_plan` | Multi-topic ("X and also Y", "compare A with B"). Splits + routes each clause. |
| `search` | BM25 keyword — exact terms, config names, error codes. Fast, 0 GPU. |
| `vsearch` | Vector semantic — conceptual/fuzzy when vocabulary unknown. ~100ms, 1 GPU. |
| `get` / `multi_get` | Single doc by path/`#docid` / multiple by glob or comma-list. |
| `find_similar` | "what else relates to X" — k-NN vector neighbors beyond keyword overlap. |
| `find_causal_links` | Evidence-preserving causal edge traversal ("what led to X"): directed edge records with fact-pair witnesses + reasoning. Multi-hop CHAIN quality is experimental — depth > 1 is per-edge evidence, not a verified chain. |
| `kg_query` | Entity SPO triples with temporal validity. Entity facts, NOT causal "why". |
| `session_log` | "last time" / "yesterday" / "what did we do". Do NOT use `query` for cross-session. |
| `profile` | User profile (static facts + dynamic context). |
| `memory_pin` | Lifecycle retention + priority among relevance-equivalent results (+0.3 composite boost on composite surfaces; exact-tie precedence on raw routes — vector + `search` non-recency). PROACTIVELY for constraints, architecture decisions, corrections. |
| `memory_snooze` | PROACTIVELY when `<vault-context>` surfaces noise — snooze 30 days. |
| `memory_forget` | Deactivate a memory by closest match. Sparingly — prefer snooze. Weak matches return a disambiguation list instead of acting (v0.23.0). |
| `build_graphs` | Temporal backbone + semantic graph after bulk ingestion. NOT after every reindex. Reports `N new edge(s), M total` — `0 new` on a rebuild is correct, not an empty graph. |
| `timeline` | Temporal neighborhood around a doc. Progressive disclosure: search → timeline → get. |
| `memory_evolution_status` | How a doc's A-MEM metadata evolved over time. |
| `lifecycle_status` / `lifecycle_sweep` / `lifecycle_restore` | Lifecycle stats / archive stale (dry-run default, archives only — ClawMem never deletes rows) / restore. |
| `index_stats` / `status` / `reindex` | Doc counts + embedding coverage / quick health / re-index (does NOT embed). |
| `memory_stats` | Lifecycle + ranking-metadata aggregates per collection: origin×active cross-tabs, pinned, accrual, access/confidence/quality/effective-age distributions. Deeper than `index_stats`; includes system collections. |
| `memory_rank` | "Why did X outrank Y" — real-pipeline composite breakdown per result (weights, recency, confidence, multipliers, signed pinΔ, co-activation) + raw-vs-composite rank shifts; demoted raw winners stay visible. Diagnostic, not a retrieval tool. |
| `beads_sync` / `vault_sync` / `list_vaults` | Beads from Dolt / index a dir into a named vault / list vaults. |
| `diary_write` / `diary_read` | Diary entries — non-hooked envs only (in Claude Code hooks capture this). |

**Multi-vault:** all tools accept an optional `vault` param (omit for single-vault mode). Automatic hook surfacing reads only the general vault unless `retrieval.surface_secondary_vaults` is enabled (default off, v0.35.0). **Progressive disclosure:** ALWAYS `compact=true` first → review snippets/scores → `get` / `multi_get` for full content. → full param docs: [docs/reference/mcp-tools.md](docs/reference/mcp-tools.md).

---

## Query optimization (4 levers)

The pipeline autonomously generates lex/vec/hyde variants, fuses BM25 + vector via RRF, and reranks with a cross-encoder — you do NOT choose search types. Your levers:

1. **Tool selection (highest impact)** — pick the lightest tool: `search` (BM25, 0 GPU, exact terms) < `vsearch` (vector, 1 GPU, fuzzy) < `query` (full hybrid) < `intent_search` (why/entity chains) < `query_plan` (multi-topic).
2. **Query string quality** — keyword recall: 2–5 precise terms, no filler (BM25 ANDs prefix matches, no phrase/negation). Semantic recall: full natural-language question. Do NOT write hypothetical-answer queries (the LLM already generates hyde variants).
3. **Intent (disambiguation)** — `query("performance", intent="web page load times")` steers 5 stages; use when the term is polysemous or the domain is ambiguous; skip when already specific. Disables BM25 strong-signal bypass (correct — intent signals ambiguity).
4. **candidateLimit** — RRF candidates reaching the reranker (default 30). Lower (15) for speed/small vault; higher (50) for broad topics/recall.

→ pipeline internals: [docs/internals/query-pipeline.md](docs/internals/query-pipeline.md), [docs/internals/intent-search-pipeline.md](docs/internals/intent-search-pipeline.md). Deeper operating guidance: `SKILL.md`.

---

## Composite scoring

Applied on the composite surfaces: `query` and `memory_retrieve`'s keyword/hybrid/causal/complex modes. **v0.38.0:** the context-surfacing hook is no longer a composite ordering surface — its injected order and admission run on the channel-aware fusion key; composite sizes the injection tiers (HOT/WARM/COLD) only. **v0.22.0: MCP `vsearch` and `memory_retrieve` semantic/discovery rank non-recency queries by RAW cosine instead** (`scoreBasis: "vector-cosine"`; metadata breaks exact ties only; `minScore` filters raw with no default); recency-intent queries keep composite everywhere. **v0.23.0:** `searchScore` on FTS surfaces is the monotonic `|bm25|/(1+|bm25|)` transform (it was a constant 1.0 through v0.22.0 due to a clamp bug — keyword relevance contributed zero ordering); FTS-transform scores and cosines are independent monotonic signals, not one calibrated scale. **v0.24.0: MCP `search` ranks non-recency queries by the RAW BM25 transform** (`scoreBasis: "fts-bm25"`; metadata breaks exact ties only; `minScore` filters raw with no default) — judged keyword eval: raw MRR 0.848 vs composite 0.415 over 43 targets, composite losing even on the fresh-doc-favorable slice; recency-intent queries keep composite.

```
compositeScore = (0.50·searchScore + 0.25·recencyScore + 0.25·confidenceScore) × qualityMultiplier × coActivationBoost
```

- `qualityMultiplier = 0.7 + 0.6·qualityScore` (0.7× … 1.3×); `coActivationBoost` up to +15% (co-activations = notes verifiably referenced in the same turn, v0.41.0); length-normalized (floor 30%); frequency boost capped +10%; **pinned docs +0.3 additive on composite surfaces** (raw routes — vector + `search` non-recency: pin = exact-tie precedence only).
- **`query` tool (v0.13.0+):** non-recency queries use **0.70·search + 0.15·recency + 0.15·confidence**. `memory_retrieve`'s composite modes, context-surfacing, and `search`'s recency branch keep the 0.50/0.25/0.25 default. (`vsearch` + `memory_retrieve` semantic/discovery use RAW cosine, and `search` uses the RAW BM25 transform, for non-recency queries — v0.22.0/v0.24.0: no composite weights at all.)
- **Recency intent** ("latest"/"recent"/"last session") switches all to **0.10·search + 0.70·recency + 0.20·confidence**.
- **Inspect a live ranking (v0.36.0):** `memory_rank(query)` returns each result's captured per-factor breakdown (weights, recency/confidence inputs, multipliers, signed pinΔ, co-activation) plus raw-vs-composite rank shifts — demoted raw winners stay visible. Diagnose before assuming why something ranked.
- **Effective time (v0.27.0):** recency (and the confidence-internal recency) is measured on `authored_at ?? modified_at` — mined conversations, synthesized facts, and frontmatter-dated notes rank by when the content was WRITTEN, not when it was filed. Temporal filters and the recent-decision windows (postcompact/bootstrap/reflect/profile/directory-context) use the same axis; operational clocks (dedup window, lifecycle, staleness) stay on filing time. Date an existing mined vault via `clawmem mine <dir> -c <col> --backfill-dates [--apply]`.
- **Half-lives:** preference/hub/antipattern = ∞ · decision 180d (§36.11: long-finite so silently-abandoned decisions stop winning ranking; still attention-decay-exempt; this ranking decay does not delete or archive — lifecycle policy is separate) · project 120d · research/deductive 90d (deductive ∞ before v0.44.0) · problem/milestone/note 60d · conversation/progress 45d · handoff 30d (extend up to 3× for frequently-accessed).

→ full derivation: [docs/concepts/composite-scoring.md](docs/concepts/composite-scoring.md).

---

## Indexing rules

- **Indexed** (per collection in `config.yaml`): `**/MEMORY.md` · `**/memory/**` · `**/docs/**` · `**/research/**` · `**/YYYY-MM-DD*` (`.md`/`.txt`).
- **Excluded (always):** `gits/`, `scraped/`, `.git/`, `node_modules/`, `dist/`, `build/`, `vendor/`, plus any `.`-prefixed segment. The `precompact-state.md` snapshot ClawMem ≤ v0.39.x wrote into Claude Code memory dirs is recognised by its header: never indexed, never returned by search, retrieval or a glob (whatever indexed it), never read by enrichment or embedding (in an upgraded process: upgrade every ClawMem that shares the vault), and deactivated by the next index pass; `get` or a lifecycle tool by its exact path or docid still reaches it, and a same-named file with your own content indexes normally. **Never index** credential files (`.env`, `*secrets*`, `*credentials*`) or `gits/`. There is **no exclude key in `config.yaml`** — to exclude your own convention (an archive dir such as `_snapshots/` holding timestamped duplicates of live docs), add it to `EXCLUDED_DIRS` in `src/indexer.ts`, then **restart the watcher**; already-indexed docs deactivate on the next `clawmem update`. → [architecture#adding-your-own](docs/concepts/architecture.md#adding-your-own).
- **Say why a pattern is narrow in a YAML comment beside it.** With no exclude key, a narrowed `pattern` is the exclusion and its comment is the only record of why. `clawmem collection add` and `remove` keep the file's comments (v0.39.1+); earlier versions dropped every comment on each write.
- **Indexing ≠ embedding:** the watcher indexes on `.md` change but does NOT embed; the embed timer (or `clawmem embed`) keeps vectors fresh. Missing embeddings silently degrade vector recall — BM25 still works.
- **The watcher watches at most 500 directories per collection path** (`CLAWMEM_WATCH_MAX_DIRS`, v0.40.1). Past the cap the startup log warns, and changes in the unwatched directories reach the vault only on the collection's next full index pass (for example `clawmem update`). Directories made while the watcher runs count against the cap too (v0.40.3), and a collection path already over it at start watches none of them. → [configuration](docs/reference/configuration.md#file-watcher).
- **Every watcher event rescans its directory** (v0.40.2), so an atomic save (a temp file renamed over the target, as Claude Code's Write and Edit do) and the files of a back-to-back burst re-index even on Bun < 1.4.0, which reports those events under the wrong name or not at all — short of a same-size rewrite inside one filesystem timestamp tick, which leaves nothing for a rescan to see. Bun ≥ 1.4.0 recommended. Since v0.40.3 the rescan also watches a directory made after the watcher started (a new Claude Code project's `memory/` among them) and re-indexes the files it holds, and it watches anew a directory deleted and made again at the same path. → [troubleshooting](docs/troubleshooting.md#indexing).

→ architecture + graph building: [docs/concepts/architecture.md](docs/concepts/architecture.md), [docs/internals/graph-traversal.md](docs/internals/graph-traversal.md).

---

## Memory lifecycle (pin / snooze / forget — manual tools)

- **`memory_pin`** (lifecycle retention + priority among relevance-equivalent results; +0.3 boost on composite surfaces, exact-tie precedence on raw routes) — PROACTIVELY when: user says "remember this"/"important"; an architecture/critical decision was just made; a user preference/constraint should persist. Do NOT pin routine/session-specific items.
- **`memory_snooze`** — PROACTIVELY when a memory keeps surfacing but isn't relevant now, user says "not now"/"later", or content is time-boxed.
- **`memory_forget`** — only when genuinely wrong or permanently obsolete. Prefer snooze for temporary suppression.
- **ClawMem never physically deletes a document row (v0.30.0).** Every lifecycle operation above is reversible: pin/snooze are metadata, forget and archive deactivate, contradiction handling only erodes confidence. Retention archives — `lifecycle_restore` brings it back — and `purge_after_days` is inert. Through v0.29.0 it permanently deleted archived rows from a non-dry-run sweep and from the SessionStart hook, unreported.
- **DB-born memories survive filesystem reconciliation (v0.34.0).** Every row records its lifecycle owner (`origin`: `fs` = filesystem-indexed, `api` = hook/`saveMemory`/beads/REST-born; `NULL` = legacy — exempt and adopted on next touch, never inferred). Absence reconciliation deactivates only `fs` rows, so a hook-written memory sharing a collection with indexed files is never deactivated for lacking a file. Opposite-origin path collisions are rejected visibly in both directions (no silent takeover; `saveMemory` also refuses paths held by inactive documents), and `clawmem mine` imports are additive (`api` rows; a later mine never deactivates earlier batches). One consequence: a row whose file was already deleted before upgrading is no longer auto-deactivated — retire it with `memory_forget` or a lifecycle sweep if unwanted.
- **Forget and archive now survive re-indexing (v0.31.0).** Documents record *why* they were deactivated, and the indexer reactivates only what it deactivated for absence. Through v0.30.0 a forget on a file-backed document was undone by the next `clawmem update` — on a machine running the watcher, that meant the next `.md` change in the collection. Do NOT tell a user to re-run forget after indexing; it sticks.
- **Contradiction auto-resolution (judge-gated, v0.29.0):** contradiction analysis runs ONLY when a judge is configured via `CLAWMEM_JUDGE_*` — with no judge it is DISABLED (audited no-op; the stock expansion model cannot meet the judge contract, so do NOT tell a user erosion happens out of the box). With a judge: a new decision contradicting an old one lowers the old one's confidence automatically (−0.25, floor 0.2). It stays retrievable; only its ranking drops. A judge call that brings no answer is repeated by `clawmem watch` (v0.43.9; by hand: `clawmem repair stop-queue --run`), and `clawmem doctor` warns when many fail. Removing it from retrieval outright (`invalidated_at`) is a separate, **opt-in** step behind `CLAWMEM_CONTRADICTION_INVALIDATE`, and applies **only to `content_type='observation'`** — a superseded decision is eroded, never retired, so do NOT tell a user that contradiction handling will retire a prior decision. Unarmed it logs `WOULD invalidate`, writes a durable `judge_events` row, and mutates nothing further. Do NOT suggest arming it without the vault-specific calibration in [docs/guides/contradiction-invalidation.md](docs/guides/contradiction-invalidation.md). *(Both were inert before v0.28.0 — the hook classified, but two contract defects discarded every verdict before it could mutate a document; before v0.29.0 the prescribed stock model could not emit a valid verdict at all.)*

---

## Operational gotchas

- **Stop pipeline (v0.41.0)** → `decision-extractor` and `handoff-generator` keep a cursor per transcript and `feedback-loop` decides each surfaced turn once, so a turn is extracted, digested and credited once; `clawmem watch` runs the worker that finishes what a missing Stop left, and its FIRST start recomputes the feedback counters from verified references (access counts start near zero; documents recently accessed get a staggered archive grace). Upgrade EVERY process that shares the vault: the fence skips an older ClawMem's Stop-hook writes and its surfacing hook injects nothing (`clawmem doctor` ✗ for 24 h after the last caught write). Re-run `clawmem setup hooks` for the SessionEnd flush; Hermes: copy the plugin again. Queues older than 24 h → `clawmem repair stop-queue --run`. **v0.41.2:** the observer fits each prompt in tokens to the LLM server's own context (`/props`, else `CLAWMEM_LLM_CONTEXT_TOKENS`, else 4096) with room kept for its reply, and runs a long turn as checkpointed windows that resume after a timeout; serve the observer with `-c 8192`. A range whose single message cannot fit is held as `capacity:` (counted by `clawmem doctor`) and replays once the context is raised. **v0.41.4:** only the reply `<none/>` means "nothing" — an empty or prose reply fails the attempt; a held range's reason names its class (`no parseable response: type-not-allowed (tool-role)` …) and `clawmem doctor` groups them; `clawmem repair stop-queue --retry-now held --run` retries held ranges now; on llama-server the observer asks for GBNF-constrained replies (`CLAWMEM_OBSERVER_GRAMMAR=off` to disable; `clawmem doctor` counts replies that break the grammar). **v0.43.0:** a background task's notice, another session's message and a prompt command without arguments each open their own turn; the Stop hooks and PreCompact see a notice as a label (sender, or the task's status and summary), never a message body, and input queued while the assistant worked never opens a turn. → [upgrading](docs/guides/upgrading.md), [architecture](docs/concepts/architecture.md#stop-pipeline).
- **Empty `context-surfacing`** → prompt < 20 chars (short memory-intent queries like "what did I say?" are exempt — they force retrieval), starts with `/`, or nothing scored above threshold. Check `clawmem status` + embedding coverage.
- **Vector search empty but BM25 works** → missing embeddings (the watcher indexes but does NOT embed). Run `clawmem embed`.
- **`intent_search` weak for WHY/ENTITY** → sparse graph. Run `build_graphs`. Don't run it after every reindex (A-MEM links per-doc automatically).
- **Rankings look RRF-flat / reranker suspect** → `clawmem rerank-health`. A mis-served reranker (e.g. a GGUF that drops the score head) returns HTTP 200 but inert scores, silently collapsing ranking to RRF.
- **A-MEM notes without keywords, links all `semantic`** (v0.45.0) → by design: notes are extracts and links are similarities unless `CLAWMEM_AMEM_LLM=true`. Old example text ("Brief summary of the document.") → `clawmem repair notes`. → [inference services](docs/guides/inference-services.md#a-mem-notes-and-links).
- **Index-run summary shows a `✎ notes` gap (or `[amem] LLM returned null` per doc)** → the LLM endpoint is dead, squatted by another service, or misconfigured. Run `clawmem doctor` — it POSTs a real completion to `CLAWMEM_LLM_URL` and validates the response shape. Persistent HTTP errors trip the 60s cooldown and engage the fallback where permitted (v0.37.0); under `CLAWMEM_NO_LOCAL_MODELS=true` enrichment stays empty until the endpoint is fixed. Detail: [docs/troubleshooting.md](docs/troubleshooting.md).
- **`[clawmem] A statement was refused: a bound string starts with a byte-order mark` / doctor ✗ `Stored identifiers`** (v0.43.7) → the vault holds an identifier an older version stored with a leading U+FEFF/U+FFFE. The vault is DEGRADED until cleaned by hand (some calls refused, some replies silently incomplete); `reindex --force` is refused meanwhile. Follow docs/troubleshooting.md "Stored identifiers that start with a byte-order mark" (stop processes, copy the vault, run the statement per listed table by its rowid, `update`). `[inert …]` lines need nothing. Never strip or rename the value in SQL.
- **doctor ✗ `Stored bodies` / ✗ `Stored vectors`** (v0.43.7) → bodies an older version stored altered: `clawmem reindex --force` (after the identifier cleanup; one note-model call per file) repairs active file-backed documents only. Unusable vectors: `clawmem repair vectors --run`, then `clawmem embed`.
- **An identifier argument starting with a byte-order mark** (path, selector, collection, vault) is refused — CLI exit 2, REST 400, MCP tool error naming the field. Retype it without the mark; it is never stripped.
- **Intermittent `UserPromptSubmit hook timed out after 8s — output discarded`** → **fixed in v0.16.0** (upgrade). Root cause was not inference or host RAM alone: the `context-surfacing` vector leg ran a *synchronous* `sqlite-vec` scan that the `Promise.race(vectorTimeout)` guard could not bound (a synchronous call blocks the event loop, so the timer never fires), and every writable hook open ran an unconditional backfill `UPDATE` that could wait out `busy_timeout` under writer contention. v0.16.0 bounds both vector legs with real deadlines + timer cleanup, read-guards the init backfill, caps the init `busy_timeout`, and adds a watcher-side vector prewarm. **v0.20.0** closes the residual with an opt-in vector-query daemon (run `clawmem watch`): it runs the blocking sqlite-vec scan off the hook's event loop, so a cold scan times out fast and falls back to FTS instead of blocking the turn — a true hard cap, not just a probability reduction; when the watcher isn't running, behavior is unchanged. **v0.38.0** completes the cap: result hydration and snippet projection move into the daemon too (the `hydrated-v1` response protocol — bodies never cross the wire), so the hook performs zero synchronous sqlite inside its vector deadline; a cold hydrate can no longer run the leg past its deadline after the scan answered. Requires the watcher restarted on v0.38 (`clawmem vec-daemon-health` reports `live`, advertising both `hydrated-v1` and `deadline-rel-v1`); against an older daemon the hook's vector legs fall back to FTS (classified `skew`, with a once-per-process warning naming the socket) until the watcher is restarted — upgrade the hook and the watcher together, since a v0.38 watcher likewise refuses a pre-v0.38 hook's absolute-deadline requests. A cold OS page cache still adds latency to the first post-boot call, so RAM headroom helps the margin — but on a large vault the scan cost, not RAM, was the dominant trigger. Still seeing it after upgrading? Raise the hook `timeout` in `~/.claude/settings.json` (8s default; no CLI knob) as a secondary margin. Detail: [docs/troubleshooting.md](docs/troubleshooting.md).
- **Large vault: prompts keyword-only, or `query` slow** → upgrade to v0.49.0+: over 512 MB of vectors ClawMem searches an 8-bit copy it builds itself (`clawmem watch` / `clawmem embed`; `clawmem doctor` line `Fast-search tables`; `clawmem repair vec8` rebuilds; `CLAWMEM_VEC8=off`). Scores stay exact. → [architecture](docs/concepts/architecture.md#fast-vector-search-on-a-large-vault-v0490).
- **A known document is absent from `search`/`vsearch`/`query` but `get` by path returns it** → it is invalidated (`documents.invalidated_at IS NULL` is a hard predicate on the FTS and both vector joins, with no query-time signal). On `documents` the only writer is contradiction invalidation, and only when armed — the `invalidated_at` in `consolidation.ts` is a different table. Diagnose + restore: [docs/troubleshooting.md](docs/troubleshooting.md#hooks).
- **Anything setup-shaped** (download blocked, server unreachable, watcher memory bloat, indexer bugs) → [docs/troubleshooting.md](docs/troubleshooting.md).

---

## Anti-patterns

- ❌ Manually pick `query`/`intent_search`/`search` when `memory_retrieve` can auto-route → ✅ `memory_retrieve` first.
- ❌ Call MCP tools every turn → ✅ only when the 3-rule gate fires.
- ❌ Re-search what's already in `<vault-context>`.
- ❌ Run `status` routinely → ✅ only when retrieval feels broken or after large ingestion.
- ❌ Pin everything → ✅ pin only persistent high-priority items.
- ❌ Forget memories to "clean up" → ✅ let decay + contradiction detection handle it.
- ❌ `build_graphs` after every reindex → ✅ only after bulk ingestion or weak graph traversal.
- ❌ `diary_write` in Claude Code → ✅ hooks capture this (diary is for non-hooked envs only).
- ❌ `kg_query` for causal "why" → ✅ `intent_search` (kg_query is entity facts, not reasoning chains).

---

## Curator agent

Maintenance agent for Tier-3 work the main agent neglects. Install: `clawmem setup curator`. Invoke: **"curate memory" / "run curator" / "memory maintenance"**. Six phases: health snapshot → lifecycle triage (pin/snooze/propose-forget, never auto-confirms) → retrieval health probes → reflect + consolidate `--dry-run` → conditional graph rebuild → collection hygiene. Never auto-confirms forget, never runs embed, never edits config.

---

## Integrations

- **Claude Code** — `clawmem setup hooks && clawmem setup mcp`. Hooks = 90% auto; 33 MCP tools = 10%.
- **OpenClaw** — native memory plugin (`kind: memory`, v0.10.0+): `clawmem setup openclaw`. → [docs/guides/openclaw-plugin.md](docs/guides/openclaw-plugin.md).
- **Hermes** — `MemoryProvider` plugin: `clawmem setup hermes` links it into `$HERMES_HOME/plugins/clawmem` (v0.47.0; an upgrade then needs no copy). → [docs/guides/hermes-plugin.md](docs/guides/hermes-plugin.md).
- **REST API** — `clawmem serve [--port 7438]`; every request needs `Authorization: Bearer <token>` (`clawmem serve-token` prints it; v0.42.0) and every POST a JSON body. → [docs/reference/rest-api.md](docs/reference/rest-api.md).

All integrations share the same SQLite vault — decisions captured in one runtime surface in the others.

---

## Tool selection (one-liner)

```
memory_retrieve(query) | query(compact=true) | intent_search(why/when/entity) | query_plan(multi-topic) -> multi_get -> search/vsearch (spot checks)
```

---

## Deep reference (docs/)

| Topic | Path |
|---|---|
| Quickstart / introduction | `docs/quickstart.md`, `docs/introduction.md` |
| Inference stack + server setup | `docs/guides/inference-services.md` |
| Cloud embedding | `docs/guides/cloud-embedding.md` |
| Configuration (env vars) | `docs/reference/configuration.md` |
| Hooks vs MCP | `docs/concepts/hooks-vs-mcp.md` |
| Composite scoring | `docs/concepts/composite-scoring.md` |
| Architecture / multi-vault | `docs/concepts/architecture.md`, `docs/concepts/multi-vault.md` |
| Pipelines / graph / entities | `docs/internals/{query-pipeline,intent-search-pipeline,graph-traversal,entity-resolution}.md` |
| MCP tools / CLI / REST | `docs/reference/{mcp-tools,cli,rest-api}.md` |
| Setup (hooks / mcp / systemd) | `docs/guides/{setup-hooks,setup-mcp,systemd-services}.md` |
| Contradiction invalidation (calibrate before arming) | `docs/guides/contradiction-invalidation.md` |
| Offline eval harness (gold sets, replay metrics) | `docs/guides/eval-harness.md` |
| OpenClaw / Hermes plugins | `docs/guides/openclaw-plugin.md`, `docs/guides/hermes-plugin.md` |
| Troubleshooting | `docs/troubleshooting.md` |
| Upgrading | `docs/guides/upgrading.md` |
| Operating ClawMem at query time (portable skill) | `SKILL.md` |
