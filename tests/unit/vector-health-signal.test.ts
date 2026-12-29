import { describe, it, expect, beforeAll, afterAll } from "bun:test";

/**
 * a vault whose recorded stored-vector health verdict counts bad vectors marks EVERY vector leg
 * `vector-fault` — on every surface — even when the search itself met no unusable row (`vectorFaults` 0, so it stays
 * absent: it counts only rows a search met). The verdict's count is internal (`healthFaults`): no reply carries it.
 * A long-lived process re-reads the verdict at the start of a request when another connection committed.
 */

import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore, type Store } from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { buildMcpServer, vectorLegEntries, flatDegraded } from "../../src/mcp.ts";
import { startServer } from "../../src/server.ts";
import { cliVectorReport } from "../../src/cli-vector-leg.ts";
import { VECTOR_HEALTH_FLAG, badVectorsWarning, cachedVectorHealth, vectorHealthNote, type HealthVerdict } from "../../src/vector-health-verdict.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DIM, MODEL, vecAt } from "../helpers/vec-e-fixture.ts";
import { normalizedContent } from "../../src/text-policy.ts";

const ROOT = join(import.meta.dir, "../..");
const QUERY = "zzqx stored health probe";
const WHY_QUERY = "why did zzqx probe fail";
const Q = vecAt(0);

const verdict = (bad: number, generation: number): HealthVerdict => ({
  state: "verdict", format: 1, generation, producer: "doctor", startedAt: "2026-11-28T00:00:00.000Z",
  finishedAt: "2026-11-28T00:00:01.000Z", clawmemVersion: "test", vecVersion: "test", vectorRows: 8, examined: 8, bad,
  byKind: { "non-finite": bad, "unsupported-norm": 0, "native-uncomputable": 0, "malformed-blob": 0 },
});
/** Record a verdict through ANOTHER connection, as a producer process would. */
function record(path: string, v: HealthVerdict): void {
  const s = createStore(path);
  s.db.prepare(`INSERT INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(flag) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(VECTOR_HEALTH_FLAG, JSON.stringify(v), "2026-11-28T00:00:01.000Z");
  s.close();
}

let home: string;
let vaultPath: string;
let store: Store;
let client: Client;
let closeAllStores: () => void;
let rest: ReturnType<typeof startServer>;
let embedServer: ReturnType<typeof Bun.serve>;
let deadPort: number;
/** When set, the embedding stub answers with a malformed QUERY vector (NaN): "all" refuses every vector leg, "graph"
 *  only the causal graph expansion's own embedding. */
let refuseQuery: "all" | "graph" | null = null;
const saved = { indexPath: Bun.env.INDEX_PATH };

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "clawmem-health-signal-"));
  vaultPath = join(home, "vault.sqlite");
  const st = createStore(vaultPath);
  st.db.transaction(() => {
    const now = "2026-10-01T00:00:00.000Z";
    st.ensureVecTable(DIM);
    for (let j = 0; j < 8; j++) {
      const body = `stored health note ${j}`;
      const hash = normalizedContent(body).hash;
      st.insertContent(hash, body, now);
      st.insertDocument("notes", `n${j}.md`, `n${j}`, hash, now, now);
      st.insertEmbedding(hash, 0, 0, vecAt(0.01 * j), MODEL, now, "section", "f0");
    }
  })();
  st.close();
  record(vaultPath, verdict(2, 1));                     // a BAD verdict, recorded before the servers open

  setDefaultLlamaCpp({
    // The anchor searches embed through the store (with options); the causal graph expansion calls embed(query) bare.
    embed: async (_text: string, opts?: unknown) => ({
      embedding: refuseQuery === "all" || (refuseQuery === "graph" && opts === undefined) ? [NaN, ...Array.from(Q).slice(1)] : Array.from(Q),
      model: MODEL,
    }),
    expandQuery: async () => [],
    query: async () => null,
    rerank: async (_q: string, documents: { file: string }[]) => ({ results: documents.map((d, index) => ({ file: d.file, score: 0.5, index })), model: MODEL }),
  } as any);
  Bun.env.INDEX_PATH = vaultPath;
  store = createStore(vaultPath);
  const built = buildMcpServer();
  closeAllStores = built.closeAllStores;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);
  client = new Client({ name: "health-signal", version: "0.0.0" });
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
  rmSync(home, { recursive: true, force: true });
});

type ToolResult = { structuredContent?: Record<string, any>; content?: { text?: string }[] };
async function mcp(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return await client.callTool({ name, arguments: args }) as ToolResult;
}
async function restPost(path: string, body: Record<string, unknown>): Promise<Record<string, any>> {
  const r = await fetch(`http://127.0.0.1:${rest.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return await r.json() as Record<string, any>;
}
async function cli(...args: string[]): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn([process.execPath, "src/clawmem.ts", ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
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
const noHealthField = (reply: unknown) => expect(JSON.stringify(reply)).not.toContain("healthFaults");

describe("a bad verdict marks every vector leg vector-fault, with no observed faults", () => {
  it("MCP vsearch, memory_retrieve semantic/hybrid, find_similar: flat reason vector-fault, no count field", async () => {
    const replies = [
      await mcp("vsearch", { query: QUERY, limit: 3, compact: true }),
      await mcp("memory_retrieve", { query: QUERY, mode: "semantic", limit: 3, compact: true }),
      await mcp("memory_retrieve", { query: QUERY, mode: "hybrid", limit: 3, compact: true }),
      await mcp("find_similar", { file: "notes/n0.md", limit: 3 }),
    ];
    for (const r of replies) {
      expect(r.structuredContent!.degraded).toBe(true);
      expect(r.structuredContent!.degradedReason).toBe("vector-fault");
      expect(r.structuredContent!.vectorFaults).toBeUndefined();
      noHealthField(r);
      // The note names the recorded verdict, and does not claim a skipped vector or a malformed query vector.
      const note = (r.content ?? []).map(c => c.text ?? "").join("\n");
      expect(note).toContain("2 stored vector(s) in this vault cannot be scored");
      expect(note).not.toContain("malformed vector");
    }
  });

  it("MCP query: the vector leg is listed as vector-fault, without a count", async () => {
    const r = await mcp("query", { query: QUERY, limit: 3, compact: true });
    expect(r.structuredContent!.degraded).toBe(true);
    // Every vector leg of the query is marked (the original first; expansion legs too), none with a count.
    const legs = r.structuredContent!.degradedLegs as { leg: string; reason: string; vectorFaults?: number }[];
    expect(legs[0]).toEqual({ leg: "vector:original", reason: "vector-fault" });
    expect(legs.every(l => l.reason === "vector-fault" && l.vectorFaults === undefined)).toBe(true);
    noHealthField(r);
  });

  it("MCP intent_search, memory_retrieve causal, query_plan: their vector legs are marked", async () => {
    const intent = await mcp("intent_search", { query: QUERY, limit: 3 });
    expect(intent.structuredContent!.degraded).toBe(true);
    expect(intent.structuredContent!.degradedLegs).toContainEqual({ leg: "causal:vector", reason: "vector-fault" });
    const causal = await mcp("memory_retrieve", { query: WHY_QUERY, mode: "causal", limit: 3, compact: true });
    expect(causal.structuredContent!.degraded).toBe(true);
    expect(causal.structuredContent!.degradedReason).toBe("vector-fault");
    const plan = await mcp("query_plan", { query: WHY_QUERY, limit: 3, compact: true });
    expect(plan.structuredContent!.degraded).toBe(true);
    const legs = plan.structuredContent!.degradedLegs as { leg: string; reason: string }[];
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.every(l => l.reason === "vector-fault")).toBe(true);
    for (const r of [intent, causal, plan]) noHealthField(r);
  });

  it("REST /search and /retrieve (semantic, hybrid, causal)", async () => {
    for (const path of ["/search", "/retrieve"]) {
      for (const mode of ["semantic", "hybrid"]) {
        const r = await restPost(path, { query: QUERY, mode, limit: 3, compact: true });
        expect(r.degraded).toBe(true);
        expect(r.degradedLegs).toEqual([{ leg: "vector", reason: "vector-fault" }]);
        noHealthField(r);
      }
    }
    const causal = await restPost("/retrieve", { query: QUERY, mode: "causal", limit: 3, compact: true });
    expect(causal.degraded).toBe(true);
    expect(causal.degradedLegs).toContainEqual({ leg: "causal:vector", reason: "vector-fault" });
    noHealthField(causal);
  });

  it("CLI vsearch and query --json: an object with reason vector-fault; the warning once on stderr", async () => {
    for (const cmd of ["vsearch", "query"]) {
      const { out, err, code } = await cli(cmd, QUERY, "-n", "3", "--json", "--min-score", "0");
      expect(code).toBe(0);
      const json = JSON.parse(out) as { degraded?: boolean; degradedReason?: string; vectorFaults?: number; results?: unknown[] };
      expect(json.degraded).toBe(true);
      expect(json.degradedReason).toBe("vector-fault");
      expect(json.vectorFaults).toBeUndefined();
      expect(Array.isArray(json.results)).toBe(true);
      noHealthField(json);
      expect(err.split(badVectorsWarning(2)).length - 1).toBe(1);
    }
  }, 60_000);

  it("a clean verdict recorded by another process clears the marking at the next request (data_version)", async () => {
    record(vaultPath, verdict(0, 2));
    const r = await mcp("vsearch", { query: QUERY, limit: 3, compact: true });
    expect(r.structuredContent!.degraded).toBeUndefined();
    const s = await restPost("/search", { query: QUERY, mode: "semantic", limit: 3, compact: true });
    expect(s.degraded).toBeUndefined();
    record(vaultPath, verdict(3, 3));                   // and a bad one marks again
    const again = await mcp("vsearch", { query: QUERY, limit: 3, compact: true });
    expect(again.structuredContent!.degradedReason).toBe("vector-fault");
  });
});

describe("a refused query vector on a bad-verdict vault keeps its own note (causal routes rebuild entries)", () => {
  // (vsearch answers a refused query vector with an explicit error, as released: no degraded note to compare.)
  it("intent_search, memory_retrieve causal, query_plan: both notes", async () => {
    refuseQuery = "all";
    try {
      for (const [tool, args] of [
        ["intent_search", { query: QUERY, limit: 3 }],
        ["memory_retrieve", { query: WHY_QUERY, mode: "causal", limit: 3, compact: true }],
        ["query_plan", { query: WHY_QUERY, limit: 3, compact: true }],
      ] as const) {
        const r = await mcp(tool, args as Record<string, unknown>);
        const note = (r.content ?? []).map(c => c.text ?? "").join("\n");
        expect(note).toContain("malformed vector");
        expect(note).toContain("stored vector(s) in this vault cannot be scored");
        noHealthField(r);
      }
    } finally {
      refuseQuery = null;
    }
  });

  it("a refusal of the graph expansion's embedding ALONE keeps its note too (intent_search, memory_retrieve causal)", async () => {
    refuseQuery = "graph";
    try {
      for (const [tool, args] of [
        ["intent_search", { query: WHY_QUERY, limit: 3 }],
        ["memory_retrieve", { query: WHY_QUERY, mode: "causal", limit: 3, compact: true }],
      ] as const) {
        const r = await mcp(tool, args as Record<string, unknown>);
        const note = (r.content ?? []).map(c => c.text ?? "").join("\n");
        expect(JSON.stringify(r.structuredContent)).toContain("vector-fault");
        expect(note).toContain("malformed vector");
        expect(note).toContain("stored vector(s) in this vault cannot be scored");
      }
    } finally {
      refuseQuery = null;
    }
  });
});

describe("while the third automatic attempt runs (attempts 3, no verdict yet): no surface marks anything", () => {
  it("MCP, REST and CLI replies are unmarked; no bad-vector warning; the note says attempts used", async () => {
    const s = createStore(vaultPath);
    s.db.prepare(`UPDATE vault_flags SET value = ? WHERE flag = ?`).run(JSON.stringify({
      state: "incomplete", format: 1, generation: 9, attempts: 3, lastError: "running", lastAttemptAt: "2026-11-29T00:00:00.000Z",
    }), VECTOR_HEALTH_FLAG);
    s.close();
    const v = await mcp("vsearch", { query: QUERY, limit: 3, compact: true });
    expect(v.structuredContent!.degraded).toBeUndefined();
    const q = await mcp("query", { query: QUERY, limit: 3, compact: true });
    expect(q.structuredContent!.degradedLegs).toBeUndefined();
    const r = await restPost("/search", { query: QUERY, mode: "semantic", limit: 3, compact: true });
    expect(r.degraded).toBeUndefined();
    const { out, err } = await cli("vsearch", QUERY, "-n", "3", "--json", "--min-score", "0");
    expect(Array.isArray(JSON.parse(out))).toBe(true);    // not wrapped: nothing degraded
    expect(err).not.toContain("cannot be scored");
    const note = vectorHealthNote(cachedVectorHealth(store.db))!;
    expect(note).toContain("automatic attempts used (3 of 3)");
    expect(note).not.toMatch(/stopped|failed/);
  }, 60_000);
});

describe("the adapters compose the verdict with other reasons and observed faults", () => {
  it("health alone: one vector-fault entry without a count", () => {
    expect(vectorLegEntries("vector", { degraded: false, vectorFaults: 0, healthFaults: 4 })).toEqual([{ leg: "vector", reason: "vector-fault" }]);
    expect(flatDegraded(vectorLegEntries("vector", { degraded: false, vectorFaults: 0, healthFaults: 4 })))
      .toEqual({ degraded: true, degradedReason: "vector-fault" });
  });
  it("health with another reason: both entries; the flat reason is the other one", () => {
    const entries = vectorLegEntries("vector", { degraded: true, degradedReason: "round-cap", vectorFaults: 0, healthFaults: 1 });
    expect(entries).toEqual([{ leg: "vector", reason: "round-cap" }, { leg: "vector", reason: "vector-fault" }]);
    expect(flatDegraded(entries)).toEqual({ degraded: true, degradedReason: "round-cap" });
  });
  it("health with observed faults: one entry, the count is the observed one", () => {
    expect(vectorLegEntries("vector", { degraded: true, degradedReason: "vector-fault", vectorFaults: 2, healthFaults: 9 }))
      .toEqual([{ leg: "vector", reason: "vector-fault", vectorFaults: 2 }]);
  });
  it("no verdict and no observed faults: nothing", () => {
    expect(vectorLegEntries("vector", { degraded: false, vectorFaults: 0, healthFaults: 0 })).toEqual([]);
  });
  it("CLI report: health alone, and with vec-capability", () => {
    expect(cliVectorReport([{ results: [], refused: false, vectorFaults: 0, healthFaults: 3 }]).degraded)
      .toEqual({ degraded: true, degradedReason: "vector-fault" });
    expect(cliVectorReport([{ results: [], refused: false, vectorFaults: 0, healthFaults: 3, degradedReason: "vec-capability" }]).degraded)
      .toEqual({ degraded: true, degradedReason: "vec-capability" });
    expect(cliVectorReport([{ results: [], refused: false, vectorFaults: 0, healthFaults: 0 }])).toEqual({});
  });
});
