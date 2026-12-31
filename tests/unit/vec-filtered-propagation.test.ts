import { describe, it, expect, beforeAll, afterAll } from "bun:test";

/**
 * Surface propagation. No public surface passes a
 * deadline into its vector legs, so a `deadline` reason cannot arise there; the deadline checkpoints themselves are
 * tested at the store API (vec-filtered-exact.test.ts). This file checks that a reason that CAN arise reaches every
 * surface's public response: a stubbed off-allowlist sqlite-vec (CLAWMEM_TEST_VEC_VERSION) makes filtered legs run
 * today's path, marked `vec-capability` — scoped legs always, the exclusion-only legs (memory_retrieve, find_similar,
 * query_plan) because they are starved at the 4,096 cap (4,200 internal fragments nearer the query than any user
 * document). intent_search's own scope is unfiltered, but a time word in the query gives its vector leg a date range
 * (the intent classifier's dates, else extractTemporalConstraint), so it is tested with one, and without one as the
 * unmarked control. The WHY observation lane (always scoped) is reached through query_plan's graph clause.
 */

import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore, resetVecCapabilityForTests, type Store } from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { buildMcpServer } from "../../src/mcp.ts";
import { startServer } from "../../src/server.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DIM, MODEL, vecAt } from "../helpers/vec-e-fixture.ts";
import { normalizedContent } from "../../src/text-policy.ts";

const ROOT = join(import.meta.dir, "../..");
const QUERY = "zzqx propagation probe";
const WHY_QUERY = "why did zzqx probe fail"; // WHY intent; five words, so query_plan keeps one graph + one vector clause
const Q = vecAt(0);
const NOTE = "failed the filtered-search check";
const CLI_WARNING = "Warning: vector results may be incomplete (degraded: vec-capability).";

let home: string;
let vaultPath: string;
let store: Store;
let client: Client;
let closeAllStores: () => void;
let rest: ReturnType<typeof startServer>;
let embedServer: ReturnType<typeof Bun.serve>;
let deadPort: number;
const saved = { indexPath: Bun.env.INDEX_PATH, vecVersion: process.env.CLAWMEM_TEST_VEC_VERSION };

beforeAll(async () => {
  process.env.CLAWMEM_TEST_VEC_VERSION = "v0.1.99"; // off the allowlist: the gate fails at store open
  resetVecCapabilityForTests();
  home = mkdtempSync(join(tmpdir(), "clawmem-702-prop-"));
  vaultPath = join(home, "vault.sqlite");
  const st = createStore(vaultPath);
  st.db.transaction(() => {
    const now = "2026-10-01T00:00:00.000Z";
    st.ensureVecTable(DIM);
    // v0.43.7: a content row's hash is the hash of its body (insertContent refuses anything else).
    for (let i = 0; i < 1400; i++) {
      const hash = normalizedContent(`internal observation ${i}`).hash;
      st.insertContent(hash, `internal observation ${i}`, now);
      st.insertDocument("_clawmem", `observations/o${i}.md`, `o${i}`, hash, now, now);
      for (let s = 0; s < 3; s++) st.insertEmbedding(hash, s, s * 100, vecAt(0.0002 * i + 0.00005 * s), MODEL, now, "section", `f${s}`);
    }
    for (let j = 0; j < 5; j++) {
      const hash = normalizedContent(`small collection note ${j}`).hash;
      st.insertContent(hash, `small collection note ${j}`, now);
      st.insertDocument("tiny", `t${j}.md`, `t${j}`, hash, now, now);
      st.insertEmbedding(hash, 0, 0, vecAt(1.0 + 0.05 * j), MODEL, now, "section", "f0");
    }
  })();
  st.close();

  setDefaultLlamaCpp({
    embed: async () => ({ embedding: Array.from(Q), model: MODEL }),
    expandQuery: async () => [],
    query: async () => null,
    // A uniform score per document (compaction-mcp.test.ts's stub): the causal pipeline's rerank stage runs through.
    rerank: async (_q: string, documents: { file: string }[]) => ({ results: documents.map((d, index) => ({ file: d.file, score: 0.5, index })), model: MODEL }),
  } as any);
  Bun.env.INDEX_PATH = vaultPath;
  store = createStore(vaultPath);
  const built = buildMcpServer();
  closeAllStores = built.closeAllStores;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);
  client = new Client({ name: "propagation-702", version: "0.0.0" });
  await client.connect(clientTransport);
  rest = (startServer as (...a: unknown[]) => ReturnType<typeof startServer>)(store, 0, "127.0.0.1", { noToken: true });
  embedServer = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (new URL(req.url).pathname !== "/v1/embeddings") return new Response("not found", { status: 404 });
      const body = await req.json() as { input: string | string[] };
      const list = Array.isArray(body.input) ? body.input : [body.input];
      return Response.json({ data: list.map((_, index) => ({ embedding: Array.from(Q), index })), model: MODEL });
    },
  });
  const dead = Bun.serve({ port: 0, fetch: () => new Response("x") });
  deadPort = dead.port!;
  dead.stop(true);
});

afterAll(() => {
  try { closeAllStores(); } catch { /* closed */ }
  try { rest.stop(true); } catch { /* stopped */ }
  try { embedServer.stop(true); } catch { /* stopped */ }
  try { store.close(); } catch { /* closed */ }
  setDefaultLlamaCpp(null);
  if (saved.indexPath === undefined) delete Bun.env.INDEX_PATH; else Bun.env.INDEX_PATH = saved.indexPath;
  if (saved.vecVersion === undefined) delete process.env.CLAWMEM_TEST_VEC_VERSION; else process.env.CLAWMEM_TEST_VEC_VERSION = saved.vecVersion;
  resetVecCapabilityForTests();
  rmSync(home, { recursive: true, force: true });
});

type ToolResult = { structuredContent?: Record<string, any>; content?: { text?: string }[] };
async function mcp(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return await client.callTool({ name, arguments: args }) as ToolResult;
}
const noteOf = (r: ToolResult) => (r.content ?? []).map(c => c.text ?? "").join("\n");
async function restPost(path: string, body: Record<string, unknown>): Promise<Record<string, any>> {
  const r = await fetch(`http://127.0.0.1:${rest.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return await r.json() as Record<string, any>;
}
async function cli(...args: string[]): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn([process.execPath, "src/clawmem.ts", ...args], {
    cwd: ROOT,
    env: {
      ...process.env, // carries CLAWMEM_TEST_VEC_VERSION into the CLI process
      HOME: home,
      CLAWMEM_CONFIG_DIR: join(home, ".config", "clawmem"),
      INDEX_PATH: vaultPath,
      CLAWMEM_EMBED_URL: `http://127.0.0.1:${embedServer.port}`,
      CLAWMEM_LLM_URL: `http://127.0.0.1:${deadPort}`,
      CLAWMEM_RERANK_URL: `http://127.0.0.1:${deadPort}`,
      CLAWMEM_NO_LOCAL_MODELS: "true",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  return { out, err, code };
}

describe("a degraded vector leg reaches every public surface", () => {
  it("MCP vsearch (scoped): structuredContent + guidance note", async () => {
    const r = await mcp("vsearch", { query: QUERY, collection: "tiny", limit: 3, compact: true });
    expect(r.structuredContent!.degraded).toBe(true);
    expect(r.structuredContent!.degradedReason).toBe("vec-capability");
    expect(noteOf(r)).toContain(NOTE);
  });

  it("MCP query (scoped): degradedLegs names every degraded vector leg, the original first", async () => {
    const r = await mcp("query", { query: QUERY, collection: "tiny", limit: 3, compact: true });
    expect(r.structuredContent!.degraded).toBe(true);
    const legs = r.structuredContent!.degradedLegs as { leg: string; reason: string }[];
    expect(legs[0]).toEqual({ leg: "vector:original", reason: "vec-capability" });
    expect(legs.every(l => l.reason === "vec-capability")).toBe(true); // expansion legs are scoped too
    expect(noteOf(r)).toContain(NOTE);
  });

  it("MCP memory_retrieve semantic and hybrid (default exclusion, starved at the cap)", async () => {
    for (const mode of ["semantic", "hybrid"]) {
      const r = await mcp("memory_retrieve", { query: QUERY, mode, limit: 3, compact: true });
      expect(r.structuredContent!.degraded).toBe(true);
      expect(r.structuredContent!.degradedReason).toBe("vec-capability");
      expect(noteOf(r)).toContain(NOTE);
    }
  });

  it("MCP memory_retrieve causal (flat shape) and complex (per-clause legs)", async () => {
    const causal = await mcp("memory_retrieve", { query: WHY_QUERY, mode: "causal", limit: 3, compact: true });
    expect(causal.structuredContent!.degraded).toBe(true);
    expect(causal.structuredContent!.degradedReason).toBe("vec-capability");
    expect(noteOf(causal)).toContain(NOTE);
    const complex = await mcp("memory_retrieve", { query: WHY_QUERY, mode: "complex", limit: 3, compact: true });
    expect(complex.structuredContent!.degraded).toBe(true);
    expect(complex.structuredContent!.degradedLegs).toEqual([
      // The first clause is a graph clause: it runs the causal pipeline, whose vector legs report for themselves.
      { leg: "complex:clause0:graph:vector", reason: "vec-capability" },
      { leg: "complex:clause0:graph:observation-vector", reason: "vec-capability" },
      { leg: "complex:clause1:vector", reason: "vec-capability" },
    ]);
    expect(noteOf(complex)).toContain(NOTE);
  });

  it("MCP find_similar (default exclusion, starved at the cap)", async () => {
    const r = await mcp("find_similar", { file: "tiny/t0.md", limit: 3 });
    expect(r.structuredContent!.degraded).toBe(true);
    expect(r.structuredContent!.degradedReason).toBe("vec-capability");
    expect(noteOf(r)).toContain(NOTE);
  });

  it("MCP intent_search: a time word scopes its vector leg by date, so it is marked; without one it is not", async () => {
    const dated = await mcp("intent_search", { query: `${QUERY} yesterday`, limit: 3 });
    expect(dated.structuredContent!.degraded).toBe(true);
    expect(dated.structuredContent!.degradedLegs).toEqual([{ leg: "causal:vector", reason: "vec-capability" }]);
    expect(noteOf(dated)).toContain(NOTE);
    const plain = await mcp("intent_search", { query: QUERY, limit: 3 });
    expect(plain.structuredContent!.degraded).toBeUndefined();
    expect(plain.structuredContent!.degradedLegs).toBeUndefined();
    expect(noteOf(plain)).not.toContain(NOTE);
  });

  it("MCP query_plan: the graph clause's WHY observation lane reports its own leg", async () => {
    const r = await mcp("query_plan", { query: WHY_QUERY, limit: 3, compact: true });
    expect(r.structuredContent!.degraded).toBe(true);
    const legs = r.structuredContent!.degradedLegs as { leg: string; reason: string }[];
    expect(legs).toContainEqual({ leg: "clause0:graph:observation-vector", reason: "vec-capability" });
    expect(legs.every(l => l.reason === "vec-capability")).toBe(true);
    expect(noteOf(r)).toContain(NOTE);
  });

  it("REST /search and /retrieve (semantic and hybrid, scoped)", async () => {
    for (const path of ["/search", "/retrieve"]) {
      for (const mode of ["semantic", "hybrid"]) {
        const r = await restPost(path, { query: QUERY, mode, collection: "tiny", limit: 3, compact: true });
        // REST lists degraded legs (v0.43.7's shape); there is no top-level reason field.
        expect(r.degraded).toBe(true);
        expect(r.degradedLegs).toEqual([{ leg: "vector", reason: "vec-capability" }]);
        expect(r.degradedReason).toBeUndefined();
      }
    }
  });

  it("REST /retrieve (causal, scoped): the causal pipeline's vector leg", async () => {
    const r = await restPost("/retrieve", { query: QUERY, mode: "causal", collection: "tiny", limit: 3, compact: true });
    expect(r.degraded).toBe(true);
    expect(r.degradedLegs).toEqual([{ leg: "causal:vector", reason: "vec-capability" }]);
    expect(r.degradedReason).toBeUndefined();
  });

  it("CLI vsearch and query (--collection): one stderr warning, stdout stays the results", async () => {
    for (const cmd of ["vsearch", "query"]) {
      const { out, err } = await cli(cmd, QUERY, "--collection", "tiny", "-n", "3", "--json", "--min-score", "0");
      expect(err).toContain(CLI_WARNING);
      const json = JSON.parse(out) as { degraded?: boolean; degradedReason?: string; results?: unknown[] };
      expect(json.degraded).toBe(true);                       // --json carries the reason (v0.43.7's CLI shape)
      expect(json.degradedReason).toBe("vec-capability");
      expect(Array.isArray(json.results)).toBe(true);
    }
  }, 60_000);

  it("CLI --collection: a name that starts with a byte-order mark is refused (exit 2), as every identifier is", async () => {
    // v0.43.7: collection names are split by src/selector.ts alone, which refuses a marked element.
    for (const cmd of ["vsearch", "query"]) {
      const { out, code } = await cli(cmd, QUERY, "--collection", "tiny,\uFEFFtiny", "-n", "3", "--json");
      expect(code).toBe(2);
      expect(out).toBe("");
    }
  }, 60_000);
});
