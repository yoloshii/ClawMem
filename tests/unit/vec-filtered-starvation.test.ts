import { describe, it, expect, beforeAll, afterAll } from "bun:test";

/**
 * Filtered vector search starved a small collection on every surface. The vault: a
 * dense internal collection (`_clawmem`, 4,200 fragments, all nearer the query than anything else —
 * past the 4,096 MATCH cap) and a small user collection (`tiny`, five documents) far from the query.
 * Scoped to `tiny`, every surface must return tiny's nearest documents; unscoped with the default
 * `_clawmem` exclusion, the MCP surfaces must too. On the parent tree (v0.43.1 + PR #31) each of these
 * returns nothing or the wrong collection: REST and the core skip escalation, MCP escalates into the
 * cap, and the CLI never forwards --collection. Uses only APIs the parent also has.
 */

import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore, type Store } from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { buildMcpServer } from "../../src/mcp.ts";
import { startServer } from "../../src/server.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DIM, MODEL, vecAt } from "../helpers/vec-e-fixture.ts";
import { normalizedContent } from "../../src/text-policy.ts";

const ROOT = join(import.meta.dir, "../..");
const QUERY = "zzqx starvation probe"; // matches no document body: only the vector leg can find anything
const Q = vecAt(0);
const TINY = ["tiny/t0.md", "tiny/t1.md", "tiny/t2.md"];

let home: string;
let vaultPath: string;
let store: Store;
let client: Client;
let closeAllStores: () => void;
let rest: ReturnType<typeof startServer>;
let embedServer: ReturnType<typeof Bun.serve>;
let deadPort: number;
const savedIndexPath = Bun.env.INDEX_PATH;

function seed(st: Store): void {
  const now = "2026-10-01T00:00:00.000Z";
  st.ensureVecTable(DIM);
  for (let i = 0; i < 1400; i++) {
    // v0.43.7: a content row's hash is the hash of its body (insertContent refuses anything else).
    const hash = normalizedContent(`internal observation ${i} about the gantry`).hash;
    st.insertContent(hash, `internal observation ${i} about the gantry`, now);
    st.insertDocument("_clawmem", `observations/o${i}.md`, `o${i}`, hash, now, now);
    for (let s = 0; s < 3; s++) st.insertEmbedding(hash, s, s * 100, vecAt(0.0002 * i + 0.00005 * s), MODEL, now, "section", `f${s}`);
  }
  for (let j = 0; j < 5; j++) {
    const hash = normalizedContent(`small collection note ${j} on harbour logistics`).hash;
    st.insertContent(hash, `small collection note ${j} on harbour logistics`, now);
    st.insertDocument("tiny", `t${j}.md`, `t${j}`, hash, now, now);
    st.insertEmbedding(hash, 0, 0, vecAt(1.0 + 0.05 * j), MODEL, now, "section", "f0");
  }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "clawmem-702-starve-"));
  vaultPath = join(home, "vault.sqlite");
  const st = createStore(vaultPath);
  st.db.transaction(() => seed(st))(); // one commit: per-row WAL commits make 4,205 fsyncs
  st.close();

  setDefaultLlamaCpp({ embed: async () => ({ embedding: Array.from(Q), model: MODEL }), expandQuery: async () => [], query: async () => null } as any);
  Bun.env.INDEX_PATH = vaultPath;
  store = createStore(vaultPath);

  const built = buildMcpServer();
  closeAllStores = built.closeAllStores;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);
  client = new Client({ name: "starvation-702", version: "0.0.0" });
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
  if (savedIndexPath === undefined) delete Bun.env.INDEX_PATH; else Bun.env.INDEX_PATH = savedIndexPath;
  rmSync(home, { recursive: true, force: true });
});

async function mcp(name: string, args: Record<string, unknown>): Promise<{ structuredContent?: Record<string, any> }> {
  return await client.callTool({ name, arguments: args }) as { structuredContent?: Record<string, any> };
}

async function restPost(path: string, body: Record<string, unknown>): Promise<Record<string, any>> {
  const r = await fetch(`http://127.0.0.1:${rest.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return await r.json() as Record<string, any>;
}

async function cli(...args: string[]): Promise<{ out: string; err: string }> {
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
  await proc.exited;
  return { out, err };
}

describe("scoped to the small collection, every surface finds it (†)", () => {
  it("store.searchVec and store.searchVecDetailed", async () => {
    expect((await store.searchVec(QUERY, MODEL, 3, undefined, ["tiny"])).map(r => r.displayPath)).toEqual(TINY);
    expect((await store.searchVecDetailed(QUERY, MODEL, 3, { collections: ["tiny"] })).results.map(r => r.displayPath)).toEqual(TINY);
  });

  it("MCP vsearch (scoped; the default _clawmem exclusion rides along)", async () => {
    const r = await mcp("vsearch", { query: QUERY, collection: "tiny", limit: 3, compact: true });
    expect(r.structuredContent!.results.map((x: { path: string }) => x.path)).toEqual(TINY);
    expect(r.structuredContent!.degraded).toBeUndefined();
  });

  it("MCP query (hybrid, scoped)", async () => {
    const r = await mcp("query", { query: QUERY, collection: "tiny", limit: 3, compact: true });
    const got = r.structuredContent!.results.map((x: { path: string }) => x.path);
    expect(got.length).toBe(3);
    expect(got.every((p: string) => p.startsWith("tiny/"))).toBe(true);
  });

  it("REST /search and /retrieve (semantic, scoped)", async () => {
    for (const path of ["/search", "/retrieve"]) {
      const r = await restPost(path, { query: QUERY, mode: "semantic", collection: "tiny", limit: 3, compact: true });
      expect(r.count).toBe(3);
      expect(r.results.every((x: { path: string }) => x.path.startsWith("tiny/"))).toBe(true);
    }
  });

  it("CLI vsearch and query forward --collection", async () => {
    for (const cmd of ["vsearch", "query"]) {
      const { out, err } = await cli(cmd, QUERY, "--collection", "tiny", "-n", "3", "--json", "--min-score", "0");
      let rows: { file: string }[];
      try { rows = JSON.parse(out); } catch { throw new Error(`${cmd}: no JSON on stdout\n${out}\n${err}`); }
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(r => r.file.startsWith("tiny/"))).toBe(true);
    }
  }, 60_000);
});

describe("unscoped with the default _clawmem exclusion, MCP surfaces fall back to E (†)", () => {
  it("MCP vsearch", async () => {
    const r = await mcp("vsearch", { query: QUERY, limit: 3, compact: true });
    expect(r.structuredContent!.results.map((x: { path: string }) => x.path)).toEqual(TINY);
    expect(r.structuredContent!.degraded).toBeUndefined();
  });

  it("MCP memory_retrieve (semantic mode)", async () => {
    const r = await mcp("memory_retrieve", { query: QUERY, mode: "semantic", limit: 3, compact: true });
    const got = r.structuredContent!.results.map((x: { path: string }) => x.path);
    expect(got).toEqual(TINY);
  });
});
