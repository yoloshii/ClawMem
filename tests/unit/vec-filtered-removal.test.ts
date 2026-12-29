import { describe, it, expect, beforeAll, afterAll } from "bun:test";

/**
 * A document owning more than 4,096 fragments, all nearer the query than anything
 * else in its collection, used to hide every other document there: one MATCH at limit*3 (or the
 * escalation, capped at 4,096) returns only its fragments. E's removal rounds drop every id of a
 * hydrated hash, so the next round reaches the rest. On the parent tree (v0.43.1 + PR #31) the
 * scoped searches below return that one document; uses only APIs the parent also has.
 */

import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore, type Store } from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { buildMcpServer } from "../../src/mcp.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DIM, MODEL, vecAt } from "../helpers/vec-e-fixture.ts";
import { normalizedContent } from "../../src/text-policy.ts";

const QUERY = "zzqx removal probe";
const Q = vecAt(0);
const WANT = ["deep/huge.md", "deep/o0.md", "deep/o1.md"];

let home: string;
let vaultPath: string;
let store: Store;
let client: Client;
let closeAllStores: () => void;
const savedIndexPath = Bun.env.INDEX_PATH;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "clawmem-702-removal-"));
  vaultPath = join(home, "vault.sqlite");
  const st = createStore(vaultPath);
  st.db.transaction(() => {
    const now = "2026-10-01T00:00:00.000Z";
    st.ensureVecTable(DIM);
    // v0.43.7: a content row's hash is the hash of its body (insertContent refuses anything else).
    const huge = normalizedContent("one long document").hash;
    st.insertContent(huge, "one long document", now);
    st.insertDocument("deep", "huge.md", "huge", huge, now, now);
    for (let s = 0; s < 4200; s++) st.insertEmbedding(huge, s, s * 10, vecAt(0.00005 * s), MODEL, now, "section", `f${s}`);
    for (let j = 0; j < 5; j++) {
      const other = normalizedContent(`other note ${j}`).hash;
      st.insertContent(other, `other note ${j}`, now);
      st.insertDocument("deep", `o${j}.md`, `o${j}`, other, now, now);
      st.insertEmbedding(other, 0, 0, vecAt(0.5 + 0.01 * j), MODEL, now, "section", "f0");
    }
  })();
  st.close();

  setDefaultLlamaCpp({ embed: async () => ({ embedding: Array.from(Q), model: MODEL }), expandQuery: async () => [], query: async () => null } as any);
  Bun.env.INDEX_PATH = vaultPath;
  store = createStore(vaultPath);
  const built = buildMcpServer();
  closeAllStores = built.closeAllStores;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await built.server.connect(serverTransport);
  client = new Client({ name: "removal-702", version: "0.0.0" });
  await client.connect(clientTransport);
});

afterAll(() => {
  try { closeAllStores(); } catch { /* closed */ }
  try { store.close(); } catch { /* closed */ }
  setDefaultLlamaCpp(null);
  if (savedIndexPath === undefined) delete Bun.env.INDEX_PATH; else Bun.env.INDEX_PATH = savedIndexPath;
  rmSync(home, { recursive: true, force: true });
});

describe("a document with > 4,096 nearest fragments no longer hides its collection (†)", () => {
  it("store.searchVecDetailed scoped to the collection", async () => {
    expect((await store.searchVecDetailed(QUERY, MODEL, 3, { collections: ["deep"] })).results.map(r => r.displayPath)).toEqual(WANT);
  });

  it("MCP vsearch scoped to the collection (escalation used to stop at the 4,096 cap)", async () => {
    const r = await client.callTool({ name: "vsearch", arguments: { query: QUERY, collection: "deep", limit: 3, compact: true } }) as { structuredContent?: Record<string, any> };
    expect(r.structuredContent!.results.map((x: { path: string }) => x.path)).toEqual(WANT);
    expect(r.structuredContent!.degraded).toBeUndefined();
  });
});
