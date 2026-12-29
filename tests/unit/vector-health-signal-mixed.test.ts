import { describe, it, expect, beforeAll, afterAll } from "bun:test";

/**
 * A bad stored-vector health verdict TOGETHER with another reason, on every surface: an off-allowlist sqlite-vec version
 * (CLAWMEM_TEST_VEC_VERSION) marks every scoped leg `vec-capability`; the verdict adds its own `vector-fault` entry beside
 * it on list replies, while flat replies keep the other reason in their field (the verdict never displaces it).
 */

import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore, resetVecCapabilityForTests, type Store } from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { buildMcpServer } from "../../src/mcp.ts";
import { startServer } from "../../src/server.ts";
import { VECTOR_HEALTH_FLAG, badVectorsWarning, type HealthVerdict } from "../../src/vector-health-verdict.ts";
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
const saved = { indexPath: Bun.env.INDEX_PATH, vecVersion: process.env.CLAWMEM_TEST_VEC_VERSION };

beforeAll(async () => {
  process.env.CLAWMEM_TEST_VEC_VERSION = "v0.1.99";         // off the allowlist: every scoped leg is vec-capability
  resetVecCapabilityForTests();
  home = mkdtempSync(join(tmpdir(), "clawmem-health-mixed-"));
  vaultPath = join(home, "vault.sqlite");
  const st = createStore(vaultPath);
  st.db.transaction(() => {
    const now = "2026-10-01T00:00:00.000Z";
    st.ensureVecTable(DIM);
    for (let j = 0; j < 8; j++) {
      const body = `stored health note ${j}`;
      const hash = normalizedContent(body).hash;
      st.insertContent(hash, body, now);
      st.insertDocument("tiny", `n${j}.md`, `n${j}`, hash, now, now);
      st.insertEmbedding(hash, 0, 0, vecAt(0.01 * j), MODEL, now, "section", "f0");
    }
  })();
  st.close();
  record(vaultPath, verdict(2, 1));                     // a BAD verdict, recorded before the servers open

  setDefaultLlamaCpp({
    embed: async () => ({ embedding: Array.from(Q), model: MODEL }),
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
  if (saved.vecVersion === undefined) delete process.env.CLAWMEM_TEST_VEC_VERSION; else process.env.CLAWMEM_TEST_VEC_VERSION = saved.vecVersion;
  resetVecCapabilityForTests();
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
const both = (leg: string) => [{ leg, reason: "vec-capability" }, { leg, reason: "vector-fault" }];
const noteOf = (r: ToolResult) => (r.content ?? []).map(c => c.text ?? "").join("\n");
const CAP_NOTE = "failed the filtered-search check";
const VERDICT_NOTE = "2 stored vector(s) in this vault cannot be scored";

describe("a bad verdict beside another reason, on every surface", () => {
  it("MCP vsearch (flat): the other reason keeps the field; both notes", async () => {
    const r = await mcp("vsearch", { query: QUERY, collection: "tiny", limit: 3, compact: true });
    expect(r.structuredContent!.degraded).toBe(true);
    expect(r.structuredContent!.degradedReason).toBe("vec-capability");
    expect(noteOf(r)).toContain(CAP_NOTE);
    expect(noteOf(r)).toContain(VERDICT_NOTE);
  });
  it("MCP query (list): both entries for the leg", async () => {
    const r = await mcp("query", { query: QUERY, collection: "tiny", limit: 3, compact: true });
    const legs = r.structuredContent!.degradedLegs as { leg: string; reason: string }[];
    expect(legs.slice(0, 2)).toEqual(both("vector:original"));
  });
  it("MCP memory_retrieve causal (flat) and intent_search (list)", async () => {
    const causal = await mcp("memory_retrieve", { query: WHY_QUERY, mode: "causal", limit: 3, compact: true });
    expect(causal.structuredContent!.degradedReason).toBe("vec-capability");
    expect(noteOf(causal)).toContain(VERDICT_NOTE);
    const intent = await mcp("intent_search", { query: `${QUERY} yesterday`, limit: 3 });
    const legs = intent.structuredContent!.degradedLegs as { leg: string; reason: string }[];
    for (const e of both("causal:vector")) expect(legs).toContainEqual(e);
  });
  it("REST /search, /retrieve (semantic, hybrid) and /retrieve causal: both entries", async () => {
    for (const path of ["/search", "/retrieve"]) {
      for (const mode of ["semantic", "hybrid"]) {
        const r = await restPost(path, { query: QUERY, mode, collection: "tiny", limit: 3, compact: true });
        expect(r.degradedLegs).toEqual(both("vector"));
      }
    }
    const causal = await restPost("/retrieve", { query: QUERY, mode: "causal", collection: "tiny", limit: 3, compact: true });
    for (const e of both("causal:vector")) expect(causal.degradedLegs).toContainEqual(e);
  });
  it("CLI vsearch and query --collection --json: the other reason; both warnings on stderr", async () => {
    for (const cmd of ["vsearch", "query"]) {
      const { out, err } = await cli(cmd, QUERY, "--collection", "tiny", "-n", "3", "--json", "--min-score", "0");
      const json = JSON.parse(out) as { degraded?: boolean; degradedReason?: string };
      expect(json).toMatchObject({ degraded: true, degradedReason: "vec-capability" });
      expect(err).toContain("degraded: vec-capability");
      expect(err).toContain(badVectorsWarning(2));
    }
  }, 60_000);
});
