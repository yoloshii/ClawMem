# Inference services — choosing and running your stack

ClawMem uses three inference services: **embedding**, **LLM** (query expansion / intent classification / A-MEM enrichment / the Stop hooks' observer), and **reranker** (cross-encoder). In the **default** stack all three run as `llama-server` (llama.cpp) instances, each with an in-process `node-llama-cpp` fallback that auto-downloads on first use — so ClawMem works with no manual setup and no dedicated GPU. The `bin/clawmem` wrapper points the three endpoint vars at `localhost:8088` (embedding), `localhost:8089` (LLM), `localhost:8090` (reranker) by default.

> **Always run ClawMem via the `bin/clawmem` wrapper.** It exports the endpoint defaults. Invoking `bun run src/clawmem.ts` directly skips them and silently falls back to in-process inference through `node-llama-cpp` (slow without a GPU it can use). For remote GPU, add the same vars to your systemd units — see [systemd-services.md](systemd-services.md).

## Choosing your inference stack

Three stacks, picked by hardware, license, and quality needs. This is the decision; the rest of this guide is how to run each.

| Stack | Models | VRAM | License | Retrieval quality / context | Pick when |
|---|---|---|---|---|---|
| **QMD native** (default) | EmbeddingGemma-300M (768d) + qmd-query-expansion-1.7B + qwen3-reranker-0.6B | ~4 GB total, or **in-process** (Metal/Vulkan/CPU) | **Permissive — commercial OK** | Good · 2K embed context | Any GPU **or no GPU**; zero-config start (auto-downloads) |
| **z / SOTA** | zembed-1 (2560d, zELO-distilled from zerank-2) + qmd-query-expansion-1.7B + zerank-2 (**Q8_0 GGUF** that carries its score head) | ~13 GB (4.4 + 2.2 + 6); ~16 GB with the bf16 sidecar reranker | **Apache-2.0 — commercial OK** | Best (zerank-2 NDCG@10 ahead of Cohere rerank-3.5) · 32K embed context | 16 GB+ GPU; want top recall |
| **Cloud embedding** | Jina v5-text-small (1024d, rec.) / OpenAI / Voyage / Cohere — **embedding only** | none (embedding) | provider ToS | provider-dependent · up to 128K (Cohere) | No local GPU for embedding, or prefer managed. **LLM + reranker still run local/in-process.** |

**Decision axes:** VRAM budget · retrieval quality · context length. Both local stacks allow commercial use; cloud embedding follows the provider's terms. The default native stack is the right starting point for most users; upgrade to the z-stack with a 16 GB+ GPU when you want top recall; use cloud embedding when you have no local GPU to spare for embeddings.

## Landmines (read before serving)

- **Most zerank-2 GGUFs are inert.** llama.cpp's standard converter drops zerank's CrossEncoder/LogitScore head, so a GGUF built with it — including the `zerank-2-Q4_K_M` GGUF ClawMem recommended before v0.11.3 — returns HTTP 200 under `--reranking` with near-zero, non-discriminating scores, and the final ordering silently collapses to RRF. Serve the SOTA reranker as the **Q8_0 GGUF that carries the head** ([below](#zerank-2-reranker-the-q8_0-gguf-or-the-bf16-sidecar)) or as the bf16 **seq-cls sidecar** (`extras/rerankers/zerank-2-seq/`). Run `clawmem rerank-health` to confirm a reranker actually discriminates (liveness ≠ correctness). Since v0.38.0 a passing probe also **attests the served provider's behavioral fingerprint**, which is what enables remote rerank-score caching (`CLAWMEM_RERANK_PROVIDER_ID` optionally refines the identity; attestations expire after 7 days, and a failed or unfingerprintable probe revokes them — see [configuration](../reference/configuration.md)).
- **`-ub` must equal `-b`** for embedding/reranking models (non-causal attention) or `llama-server` asserts (`non-causal attention requires n_ubatch >= n_tokens`). The zerank-2 sidecar is transformers-served and exempt; the qwen3-reranker GGUF does not need it. See [llama.cpp#12836](https://github.com/ggml-org/llama.cpp/issues/12836).
- **Changing embedding dimensions requires a full re-embed:** `clawmem embed --force` (idempotent, safe to interrupt/resume).
- **Set `CLAWMEM_NO_LOCAL_MODELS=true`** for remote-only / dedicated-server setups to fail fast on an unreachable endpoint instead of silently auto-downloading multi-GB GGUFs and running them in-process.
- **A squatted port is not a healthy endpoint.** If an unrelated service occupies a configured port (the default range 8088–8090 is popular), it answers HTTP while serving nothing — through v0.36.0 that disabled enrichment silently and permanently. Since v0.37.0 persistent HTTP errors trip the same 60s cooldown as transport failures (405/501 instantly, other non-2xx after 3 consecutive), and `clawmem doctor` POSTs a real completion to `CLAWMEM_LLM_URL` and validates the response shape — reachability is not correctness.

## Default stack — QMD native (any GPU or in-process)

Total ~4 GB VRAM, or runs in-process via `node-llama-cpp` (Metal on Apple Silicon, Vulkan where available, CPU as last resort — fast with GPU acceleration, significantly slower CPU-only). All three auto-download on first use if no server is running. In-process Metal on Apple Silicon needs `node-llama-cpp` 3.20.0 or newer (bundled llama.cpp b10361): 3.15.1 (llama.cpp b7836) was observed to fail its Metal shader compile on macOS 26.6.2 with an M5 Pro and then ran without the GPU. See [troubleshooting](../troubleshooting.md#embedding--gpu).

| Service | Port | Model | VRAM | Purpose |
|---|---|---|---|---|
| Embedding | 8088 | [EmbeddingGemma-300M-Q8_0](https://huggingface.co/ggml-org/embeddinggemma-300M-GGUF) (314 MB, 768d, 2K ctx) | ~400 MB | Vector search, indexing, context-surfacing |
| LLM | 8089 | [qmd-query-expansion-1.7B-q4_k_m](https://huggingface.co/tobil/qmd-query-expansion-1.7B-gguf) (~1.1 GB) | ~2.2 GB | Intent classification, query expansion, A-MEM, Stop-hook observer |
| Reranker | 8090 | [qwen3-reranker-0.6B-Q8_0](https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF) (~600 MB) | ~1.3 GB | Cross-encoder reranking |

```bash
# Embedding (--embeddings flag required)
llama-server -m embeddinggemma-300M-Q8_0.gguf \
  --embeddings --port 8088 --host 0.0.0.0 -ngl 99 -c 2048 --batch-size 2048

# LLM (QMD finetuned model). -c 8192: room for the Stop-hook observer's prompt AND its answer (see "LLM server")
llama-server -m qmd-query-expansion-1.7B-q4_k_m.gguf \
  --port 8089 --host 0.0.0.0 -ngl 99 -c 8192 --batch-size 512

# Reranker
llama-server -m Qwen3-Reranker-0.6B-Q8_0.gguf \
  --reranking --port 8090 --host 0.0.0.0 -ngl 99 -c 2048 --batch-size 512
```

On CPU, omit `-ngl 99`. If the LLM endpoint (self-hosted or cloud) or the self-hosted embedding server is unreachable (ECONNREFUSED/ETIMEDOUT), or keeps answering HTTP errors (405 or 501 at once; any other non-2xx except 429 after three in a row, since v0.37.0), ClawMem pauses that endpoint for 60 seconds and uses in-process inference meanwhile, except with `CLAWMEM_NO_LOCAL_MODELS=true` and for a query-path embedding or expansion that carries its own deadline. A user-cancelled request does not start a pause, and the reranker has no such pause. Since v0.43.5, with `CLAWMEM_NO_LOCAL_MODELS=true` and no embedding API key, `clawmem embed` first waits for the embedding server to answer (120 s by default, `CLAWMEM_EMBED_WAIT_SEC`) and skips the run's embedding when it does not, rather than failing every document during the pause.

## SOTA stack — z models (16 GB+ GPU, Apache-2.0)

ZeroEntropy's distillation-paired stack — best retrieval quality, total ~13 GB VRAM with the zerank-2 Q8_0 GGUF (~16 GB with the bf16 sidecar instead). zembed-1 is distilled from zerank-2 via [zELO](https://docs.zeroentropy.dev), so the pair is mutually optimal. ZeroEntropy relicensed both models from CC-BY-NC-4.0 to Apache-2.0 on 2026-07-24, so commercial use is allowed, and their Hugging Face repos are no longer gated.

| Service | Port | Model | VRAM | Purpose |
|---|---|---|---|---|
| Embedding | 8088 | [zembed-1-Q4_K_M](https://huggingface.co/Abhiray/zembed-1-Q4_K_M-GGUF) (2.4 GB, 2560d, 32K ctx) | ~4.4 GB | SOTA embedding |
| LLM | 8089 | qmd-query-expansion-1.7B-q4_k_m | ~2.2 GB | (same as default) |
| Reranker | 8090 | [zerank-2 Q8_0 GGUF](https://huggingface.co/seamon67/Zerank-2-GGUF) (4.3 GB, carries the score head) | ~6 GB | SOTA reranker |

```bash
# Embedding (zembed-1) — -ub MUST equal -b for non-causal attention.
# --pooling last: zembed-1 is a last-token model; declare it explicitly.
# --override-kv ...add_eos_token: last-token models read the embedding at their EOS
# anchor. If the GGUF conversion lost add_eos_token, the server never appends the
# terminator and similarity collapses to last-token identity (see troubleshooting →
# "Vector search returns weak or irrelevant results"). The override restores it and
# is a no-op when the metadata is already correct. Do NOT add these two flags to
# mean-pooling models like the default EmbeddingGemma.
llama-server -m zembed-1-Q4_K_M.gguf \
  --embeddings --pooling last \
  --override-kv tokenizer.ggml.add_eos_token=bool:true \
  --port 8088 --host 0.0.0.0 -ngl 99 -c 8192 -b 2048 -ub 2048

# Reranker (zerank-2) — the Q8_0 GGUF that carries zerank's score head, pinned to the
# revision validated below. Check the hash: most other zerank-2 GGUFs have no head.
wget -O Zerank-2-4B-Q8_0.gguf \
  https://huggingface.co/seamon67/Zerank-2-GGUF/resolve/bc7449f38bc0ea3ecc36ef75bdedd1575927607f/Zerank-2-4B-Q8_0.gguf
echo "0c59e6160ac5ff1637ce7879cae8ee58ec613e974929f709d394edcaad1f7165  Zerank-2-4B-Q8_0.gguf" | sha256sum -c
llama-server -m Zerank-2-4B-Q8_0.gguf \
  --reranking --port 8090 --host 0.0.0.0 -ngl 99 -c 2048 -b 2048 -ub 2048 --parallel 1
```

### zerank-2 reranker: the Q8_0 GGUF or the bf16 sidecar

[`seamon67/Zerank-2-GGUF`](https://huggingface.co/seamon67/Zerank-2-GGUF) is a community conversion (Apache-2.0) that adds what llama.cpp's standard converter leaves out: a classification head on zerank's single `Yes` token, rank pooling, and zerank's own chat template. llama.cpp then returns scores on zerank's native `sigmoid(logit/5)` scale, so the `clawmem rerank-health` thresholds apply unchanged.

Check that it scores like zerank-2 before you point ClawMem at it:

```bash
curl -s -X POST localhost:8090/v1/rerank -H 'Content-Type: application/json' \
  -d '{"query":"What is the capital of France?","documents":["The capital of France is Paris.","Bananas are rich in potassium and grow in tropical climates."]}'
# -> ~0.96 for Paris, ~0.08 for bananas. A GGUF without the head scores both near zero.
clawmem rerank-health
```

**Measured against the bf16 sidecar** on 240 query–document pairs from a real vault (24 queries): the same top document for 24 of 24 queries, the same top-three set for 24 of 24, mean Kendall τ 0.994, and scores within 0.021 (mean 0.005). That run used an early-2026 llama.cpp-based build; upstream llama.cpp b11347 then served the same GGUF on the same 240 pairs and ranked them exactly as that build did (τ 1.000), with scores within 0.013 of it. On an RTX 3090 the GGUF used ~6 GB of VRAM with `--parallel 1`, against the sidecar's ~9 GB, and it was slower per document: 42 vs 33 ms at ClawMem's request shape (400-character documents, four per request).

- **Use Q8_0.** The same repo's Q4_K_M (~4.3 GB VRAM) changed the top document for 2 of 24 queries and moved scores by up to 0.10.
- **`-c 2048` fits ordinary queries.** ClawMem sends a remote reranker at most the first 400 characters of each document, but sends the query (with any intent prefix) whole, and llama-server refuses a pair that does not fit. With `--parallel 1` one pair can use all 2,048 tokens; if you rerank very long queries, raise `-c`, `-b` and `-ub` together. A larger `-ub` grows the compute buffer (about 2.5 GB at 4096).
- **Re-run `clawmem rerank-health` after any llama.cpp upgrade.** The GGUF was validated on llama.cpp b11347.

**The bf16 sidecar** ([`extras/rerankers/zerank-2-seq/`](../../extras/rerankers/zerank-2-seq/)) serves the original weights through transformers and ships a reproducible correctness gate. It is the reference the GGUF was measured against: use it when you want the unquantized model, or a gate you can re-run yourself.

```bash
cd extras/rerankers/zerank-2-seq
docker compose build
docker compose run --rm convert                   # download + convert + verify (all gates must pass)
docker compose up -d reranker                      # serves /v1/rerank on :8090
```

## Embedding (detail)

ClawMem calls the OpenAI-compatible `/v1/embeddings` endpoint for all embedding operations — works with local `llama-server` and cloud providers alike.

- **GPU with VRAM to spare:** zembed-1 (Option above) — SOTA, multilingual out of the box.
- **No GPU / limited VRAM:** EmbeddingGemma-300M-Q8_0 (Option above). For a lightweight multilingual alternative use [granite-embedding-278m-multilingual-Q6_K](https://huggingface.co/bartowski/granite-embedding-278m-multilingual-GGUF) (314 MB; set `CLAWMEM_EMBED_MAX_CHARS=1100` for its 512-token context).
- **Cloud:** any OpenAI-compatible `/v1/embeddings` provider — Jina (recommended `jina-embeddings-v5-text-small`, 1024d), OpenAI, Voyage, Cohere. Full provider matrix, batch/TPM behavior, and per-provider params are in [cloud-embedding.md](cloud-embedding.md).

```bash
# Verify an embedding endpoint is reachable
curl $CLAWMEM_EMBED_URL/v1/embeddings \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $CLAWMEM_EMBED_API_KEY" \
  -d "{\"input\":\"test\",\"model\":\"$CLAWMEM_EMBED_MODEL\"}"
```

## LLM server

Intent classification, query expansion, A-MEM extraction and the Stop hooks' observer (`decision-extractor`'s observations, `handoff-generator`'s summary) use [qmd-query-expansion-1.7B](https://huggingface.co/tobil/qmd-query-expansion-1.7B-gguf) — a Qwen3-1.7B finetuned by QMD for generating search-expansion terms (hyde, lexical, vector variants). ~1.1 GB at q4_k_m, served on port 8089. If `CLAWMEM_LLM_URL` is unset, `node-llama-cpp` auto-downloads it.

- **Performance (RTX 3090):** intent classification ~27 ms; query expansion ~333 tok/s; VRAM ~2.2–2.8 GB.
- **Qwen3 `/no_think`:** Qwen3 emits thinking tokens by default; ClawMem appends `/no_think` to all prompts automatically for structured output.
- **Dual-path intent:** a heuristic regex classifier handles strong why/when/who signals instantly (0.8+ confidence); the LLM refines only ambiguous queries below that threshold.
- **Context size (`-c`) — 8192 recommended (v0.41.2).** The Stop hooks' observer sizes its prompts in TOKENS against the server's own context: before each call it reads `-c` from the server's `/props` (the per-request slot context, `-c` divided by `--parallel`), counts the exact prompt the chat endpoint will see (`/apply-template`, then `/tokenize`), and keeps room for the answer — 40% of the context, at least 768 tokens, at most the 2,000 the observer allows. A turn too large for one prompt is read in several windows, each with its own answer room, and a window's progress is kept, so a later Stop or the watcher resumes it. Measured on this model's server, the fixed part of the prompt is 794 tokens (684 through v0.41.3), so at `-c 4096` a window holds about 1,250–1,660 tokens of transcript (less the context section's share) and a tool-heavy turn takes several calls; at `-c 8192` about 4,980–5,400, and most turns take one. One observation's answer measured 360 tokens. Measured cost of 8192 over 4096 for this model: about +470 MiB of VRAM (2,144 → 2,612 MiB). `clawmem doctor` reports the context it read, how it counts, and the nominal transcript allowance of one window — computed from `/props` before the context section and before any remembered ceiling (below), so an actual window can be smaller. Since v0.41.4, when the server refuses a prompt as larger than its context while `/props` claimed more room, the observer remembers the server's own figure for that `/props` value for 7 days, so later runs fit from their first call; a `/props` value with no record (a server restarted with another `-c`) is used as read, and returning to a value whose record has not expired reuses its ceiling ([architecture](../concepts/architecture.md#stop-pipeline)). Through v0.41.1 the prompt was bounded in characters (8,000), and a dense turn — paths, hashes, tool output — filled 4,072 of 4,096 tokens, so the answer was cut after a few words (see [troubleshooting](../troubleshooting.md#hooks)).
- **The observer's grammar (v0.41.4).** On llama-server (a `/props` that names the model, chat template and build) and on the in-process model, the Stop hooks' observer sends a GBNF grammar with each request that admits only well-formed `<observation>` blocks — every type, predicate and concept enumerated, the fields bounded — or `<none/>`: a server that honours the `grammar` field can return nothing else. Measured on this model against three ranges that had failed for days: with the grammar, all 93 replies were structurally valid (81 held at least one observation, 12 were `<none/>`); without it, 4 of 39 replies parsed with v0.41.4's first prompt draft and 15 of 29 with the shipped one. The grammar fixes structure, not content: this 1.7B query-expansion finetune still writes thin observations, and answers `<none/>` for about one window in eight that holds real work (a stronger observer model is being evaluated). A server that refuses a grammar request (HTTP 400; in process, a grammar that does not compile) gets none for 24 hours and until a grammarless request reaches it. Enforcement is not verified in advance: a server that ignores the field is counted by `clawmem doctor`. `CLAWMEM_OBSERVER_GRAMMAR=off` turns it off.
- **A server without `/props`, `/tokenize` or `/apply-template`** (another OpenAI-compatible server, a cloud endpoint): set `CLAWMEM_LLM_CONTEXT_TOKENS` to its context, or ClawMem assumes 4096. Without `/apply-template` the chat template's tokens are measured once from a one-token probe; without `/tokenize`, prompts are estimated conservatively (dense characters at one token each). Fits are then best-effort — a refusal for size, or an answer cut short, makes the next attempt smaller — and the doctor says so.

```bash
llama-server -m qmd-query-expansion-1.7B-q4_k_m.gguf \
  --port 8089 --host 0.0.0.0 -ngl 99 -c 8192 --batch-size 512
```

For better entity-extraction quality, point `CLAWMEM_LLM_URL` at a 7B+ model or cloud API before documents are first indexed: `reindex --enrich` does not re-extract unchanged documents (see [../internals/entity-resolution.md](../internals/entity-resolution.md#enrichment-lifecycle)).

The background consolidation worker needs a stronger model too. On 42 groups of recorded observations the stock 1.7B model returned 37 patterns,
each a copy or near-copy of one observation's title; of 36 deductions it drafted, 22 copied one observation and 8 were stored. The worker refuses such copies (v0.43.10), so
with the stock model it stores no pattern worth the name and few deductions. On 9 of those groups `claude-haiku-5-5` wrote 35 patterns, none of them a copy.
For the deductions alone there is a setting of its own (v0.44.0): the [deduction writer](#deduction-writer). Patterns still use `CLAWMEM_LLM_URL`.

## Contradiction judge

**Capability floor, stated plainly:** the stock query-expansion model above cannot do
contradiction classification. Verified with a live contract probe at the production seam,
it returns an object where the contract requires an array, echoes the schema's enum text
back as a value, and fabricates confident relations between unrelated facts. That failure is
deterministic, not a tuning issue — the model is a search-expansion finetune, and judging is
a different task.

ClawMem therefore ships contradiction analysis **disabled until you configure a judge**
(v0.29.0). Without one, the `decision-extractor` hook writes an audited `no_judge_configured` run and
mutates nothing, and the merge-time gate's LLM layer is off — its deterministic heuristic
still runs (audited as `lane='heuristic'` runs), constrained to the non-deactivating `link`
policy. Nothing ever falls
back to the stock model for judging.

| Variable | Default | Effect |
|---|---|---|
| `CLAWMEM_JUDGE_URL` | (none) | Endpoint base URL. Setting it activates the judge (`openai` lane unless `_PROVIDER` says otherwise). |
| `CLAWMEM_JUDGE_PROVIDER` | `openai` when `_URL` set | `openai` \| `anthropic` \| `claude-cli`. |
| `CLAWMEM_JUDGE_MODEL` | provider-specific | **Required** on `openai`; defaults to `claude-sonnet-5-6` on `anthropic`/`claude-cli` (`claude-haiku-4-5` through v0.43.8). |
| `CLAWMEM_JUDGE_API_KEY` | (none) | Bearer / `x-api-key`. On `anthropic`, falls back to `ANTHROPIC_API_KEY`. |
| `CLAWMEM_JUDGE_NO_THINK` | `false` | Judge-lane `/no_think` — only useful for a local Qwen-family judge. |
| `CLAWMEM_JUDGE_STRUCTURED` | `false` on `openai`, `true` otherwise | Schema-constrained output where the lane supports it. |

Three lanes:

```bash
# 1. Any OpenAI-compatible endpoint — cloud (OpenRouter, OpenAI, Groq, …) or
#    self-hosted (vLLM, ollama, llama-server serving a capable instruct model):
export CLAWMEM_JUDGE_URL=https://openrouter.ai/api
export CLAWMEM_JUDGE_MODEL=your-chosen-model
export CLAWMEM_JUDGE_API_KEY=YOUR_KEY_PLACEHOLDER

# 2. Anthropic Messages API directly:
export CLAWMEM_JUDGE_PROVIDER=anthropic
export CLAWMEM_JUDGE_API_KEY=YOUR_KEY_PLACEHOLDER   # or rely on ANTHROPIC_API_KEY

# 3. Your Claude Code subscription — no API key. Runs a sandboxed headless
#    `claude -p` (--safe-mode, no tools, no MCP, no session persistence):
export CLAWMEM_JUDGE_PROVIDER=claude-cli
```

**Recommended judge: `claude-sonnet-5-6`** (the `anthropic`/`claude-cli` default since v0.43.9) — the task
is a short pairwise classification (~2K tokens in, a few hundred out; roughly $0.01 per
evaluation at API list pricing). Measured through the `claude-cli` lane: it passes every gate of
the judge evaluation suite (`eval-bundles/judge-override-2026-08-01/`, artifact
`sonnet56-claude-cli-run1.json`), and on 32 batches of recorded decisions it answered in 3.8 s at
the median and 7.6 s at most, with 7 of its 8 `update`/`contradiction` verdicts repeated by a
larger model. The `anthropic` lane sends the same prompt and schema to the same model; it was not
measured separately.

**Do not use `claude-haiku-4-5`**, the default through v0.43.8. On the `claude-cli` lane it thinks
for thousands of tokens on this prompt and took 23 to 85 s on recorded decisions, so most calls ran
into the lane's 20-second limit; with thinking off, which is how the `anthropic` lane calls it, it
reports relations between unrelated decisions. If you set `CLAWMEM_JUDGE_MODEL` to it, remove the
setting. `claude-haiku-5-5` is fast and cheap, but about half of its `update`/`contradiction`
verdicts on the same 32 batches were not repeated by the larger model.

Any sufficiently capable instruct model works through the `openai` lane — run
`clawmem doctor` to smoke-test whatever you configure.

**When a call brings no answer** (a timeout, an outage, a cut or unreadable reply), the check is not
lost (v0.43.9): the new facts are stored, and `clawmem watch` repeats the call, with a growing pause.
After six failed repeats, a little over a day, it gives the check up. Without the watcher, run
`clawmem repair stop-queue --run`. `clawmem doctor` shows the calls that wait and the checks given up,
and warns when a fifth or more of the last 7 days' checks of new decisions (at least 10) got no answer.

**What configuring a judge activates:** confidence erosion on contradicted/superseded
decisions (−0.25 / −0.15, floored, reversible) goes live. Removing documents from retrieval
(`invalidated_at`) stays separately opt-in behind `CLAWMEM_CONTRADICTION_INVALIDATE`, and
`supersede` merge policy becomes available. Every mutation-authorizing evaluation commits its
audit rows in the same transaction as the mutation; Phase-3 deductive checks commit a
precondition audit first, and non-mutating outcomes write standalone rows —
[calibration guide](contradiction-invalidation.md).

**Data egress:** a cloud or subscription judge receives the new decisions and the retrieved
candidate snippets for each evaluation. Untrusted vault content travels JSON-encoded inside
per-request nonce fencing and is never passed as instructions, but it does leave the machine
— use a self-hosted `openai`-lane judge if that is unacceptable.

`clawmem doctor` runs a three-scenario **smoke test** against the configured judge (a
designed contradiction must be detected, an unrelated control must come back empty, the
merge single-pair contract must be actionable). It is an installation check, not capability
certification — precision is measured from your vault's audit rows.

## Deduction writer

With the background workers on (`CLAWMEM_ENABLE_CONSOLIDATION`, `CLAWMEM_HEAVY_LANE`), ClawMem draws deductions: conclusions that
follow from two or three recent decisions, preferences, milestones and problems together. By default the LLM behind
`CLAWMEM_LLM_URL` writes them, and the stock 1.7B model is not up to it. Since v0.44.0 another model can do only this job:

| Variable | Default | Effect |
|---|---|---|
| `CLAWMEM_DEDUCTION_PROVIDER` | `openai` when `_URL` is set, else `default` | `default` (the LLM behind `CLAWMEM_LLM_URL`) \| `claude-cli` \| `anthropic` \| `openai` \| `off` (no new deductions). |
| `CLAWMEM_DEDUCTION_MODEL` | `claude-haiku-5-5` on `claude-cli` and `anthropic` | **Required** on `openai`. |
| `CLAWMEM_DEDUCTION_URL` | (none) | Endpoint base URL. Required on `openai`. |
| `CLAWMEM_DEDUCTION_API_KEY` | (none) | Bearer / `x-api-key`. On `anthropic`, falls back to `ANTHROPIC_API_KEY`. |

```bash
export CLAWMEM_DEDUCTION_PROVIDER=claude-cli   # your Claude Code subscription, no API key
```

Set it for the process that hosts the workers, usually the watcher's systemd unit, and restart that process. The three routes are
the [contradiction judge](#contradiction-judge)'s; the two settings are independent.

**What changes with a configured writer:**
- It gets a prompt of its own: the notes oldest first with their dates, and the order to write only what will still help in
  weeks. Zero to three deductions per call.
- The stock model does not check its text. That validator accepted everything in our tests and cut 19 of 114 longer texts short. The
  deterministic checks stay: at least two sources, no copy of one note, no name that only an uncited note holds, no
  duplicate. They do not prove a conclusion right, so treat a deduction as a lead and look at the sources it lists.
- A call that fails, is refused, or whose reply is cut or malformed writes nothing, and a later pass asks again with the notes it then selects. It
  never falls back to the stock model. `clawmem doctor` names a configuration error, which stops deductions, and warns for a week when the last three calls or more brought no answer.
- A process does not send the same selection twice, unless the call failed or a deduction could not be stored. The light lane makes at most one call
  every third tick (15 minutes at the default interval), the heavy lane one per tick; without new notes they soon stop, once the calls are answered.
- An `openai` endpoint needs a context of about 16K tokens for the light lane and 24K for the heavy one: nothing is fitted to a smaller one.

**Measured** on recorded notes, 20 per call: the stock model stored 12 deductions from 40 calls, and none of the 12 was both new and
supported. `claude-haiku-5-5` on `claude-cli`, 40 calls on other notes, stored 98; of 30 read against their sources, 24 were new and supported, 3 added
little and 3 were not supported. The scores are another AI model's, which read them mixed with unmarked outputs of an earlier prompt; no person checked them. A call took 27 s at the median and 42 s at most.
The `anthropic` and `openai` routes were not measured.

**Data egress:** a cloud or subscription writer receives the title, type, date, facts and narrative of up to 20 notes per call, in the heavy lane up to `CLAWMEM_HEAVY_LANE_DED_LIMIT` (40). They travel as data
inside per-request markers, never as instructions, but they leave the machine. Use a self-hosted `openai` endpoint if that is unacceptable.

## A-MEM notes and links

When ClawMem indexes a document it stores a note (keywords, tags, a one- or two-sentence context) and links the document to its
nearest neighbours. Through v0.44 the LLM behind `CLAWMEM_LLM_URL` wrote the notes, typed the links, and rewrote the notes of the neighbours. The stock
1.7B model is not up to it: it stored the prompt's example as the note, and typed links by their place in the list. A better prompt did not
change that.

Since v0.45.0 no model does this unless you say so:

| | Default | `CLAWMEM_AMEM_LLM=true` |
|---|---|---|
| Note | the first prose of the document, up to 300 characters; no keywords or tags | keywords, tags and a context by the LLM; a reply that repeats the prompt is asked again, one that stays unusable becomes the extract |
| Links | `semantic`, with the cosine similarity as weight, for the eight nearest neighbours above 0.7 (the floor of `build_graphs`) | `semantic`, `supporting` or `contradicts`, with a reason |
| Rewriting neighbours' notes | no | yes |

Set it only with a model clearly stronger than the stock one, for every process that indexes: the watcher, `clawmem serve`, the shell you run `clawmem update` in. To see whether a model can
do it, look at the links it writes: types that alternate through a document's links are typed by place. When the LLM gives no answer, nothing is written. The background worker asks again for documents that have no note yet; a stored note
stays as it is until the document changes or you run `clawmem reindex --enrich`, which also asks for links again. The in-process model does not stand in for the server at `CLAWMEM_LLM_URL`, which `bin/clawmem` sets to `http://localhost:8089` when you do not.

Links need the document's embedding. A document that is indexed before it is embedded, as with `clawmem update --embed`, gets none then: run `build_graphs` after
embedding, or `clawmem reindex --enrich`.

Entity extraction, query expansion and the Stop hooks' observer use the LLM as before.

What older versions stored stays until you replace it: [`clawmem repair notes`](../reference/cli.md#repair-notes).

## Reranker server

Cross-encoder reranking for the `query` (4000-char context, deep) and `intent_search` (200-char context, fast) pipelines on port 8090, via the `/v1/rerank` endpoint. Those contexts are the text each pipeline selects per candidate; a remote reranker receives at most the first 400 characters of it.

- **GPU with VRAM to spare:** zerank-2 — the Q8_0 GGUF (~6 GB) or the bf16 seq-cls sidecar (~9 GB), both [above](#zerank-2-reranker-the-q8_0-gguf-or-the-bf16-sidecar). **Apache-2.0.**
- **CPU / limited VRAM:** qwen3-reranker-0.6B-Q8_0 (~600 MB, ~1.3 GB VRAM), the QMD native reranker — auto-downloaded if no server is running.

```bash
llama-server -m Qwen3-Reranker-0.6B-Q8_0.gguf \
  --reranking --port 8090 --host 0.0.0.0 -ngl 99 -c 2048 --batch-size 512
```

See the landmines above: most zerank-2 **GGUFs are inert** (serve the Q8_0 GGUF that carries the head, or the sidecar), and verify discrimination with `clawmem rerank-health`.

## Remote GPU

If the GPU lives on a separate machine, point the env vars at it and disable local fallback:

```bash
export CLAWMEM_EMBED_URL=http://gpu-host:8088
export CLAWMEM_LLM_URL=http://gpu-host:8089
export CLAWMEM_LLM_MODEL=qwen3
export CLAWMEM_RERANK_URL=http://gpu-host:8090
export CLAWMEM_NO_LOCAL_MODELS=true   # fail fast instead of auto-downloading multi-GB GGUFs
```

## Verify endpoints

```bash
curl http://host:8088/v1/embeddings -d '{"input":"test","model":"embedding"}' -H 'Content-Type: application/json'
curl http://host:8089/v1/models
curl http://host:8090/v1/models
```

## See also

- **Cloud embedding** — provider matrix, batch embedding, TPM-aware pacing, per-provider params → [cloud-embedding.md](cloud-embedding.md)
- **All environment variables** (endpoints, profiles, consolidation, merge gates) → [../reference/configuration.md](../reference/configuration.md)
- **Keeping servers up** (systemd units, GPU env in services) → [systemd-services.md](systemd-services.md)
- **Reranker health** — the degenerate-reranker failure mode and `clawmem rerank-health` → [../troubleshooting.md](../troubleshooting.md)
