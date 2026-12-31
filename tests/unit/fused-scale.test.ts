/**
 * One score scale for every fused route: `memory_retrieve` complex, `query_plan`, the causal pipeline behind
 * `intent_search`, and discovery that names its document. Real MCP handlers over an in-memory transport, a stub LLM.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "../../src/mcp.ts";
import { createStore, canonicalDocId, type Store } from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { hashContent } from "../../src/indexer.ts";
import { mpfpTraversal } from "../../src/graph-traversal.ts";
import { mergeGraphEvidence, runCausalRetrieval, type CausalStages } from "../../src/causal-retrieval.ts";
import { discoverySubject } from "../../src/find-similar.ts";
import { seedContent } from "../helpers/seed-content.ts";

const DB = `/tmp/clawmem-fused-scale-${process.pid}.sqlite`;
const MODEL = "fused-fake";
const DAY = 86_400_000;

// The embedder reads one marker word per text; everything else is far from all of them.
const AXES = ["northmark", "eastmark", "southmark"];
function vec(text: string): Float32Array {
  const v = new Float32Array(5);
  AXES.forEach((axis, i) => { if (text.includes(axis)) v[i] = 1; });
  if (v.every(x => x === 0)) v[4] = 1;
  const near = /near(\d+)/.exec(text);
  if (near) v[3] = Number(near[1]) / 100;             // a graded distance from the pure axis
  return v;
}
let embed: (text: string) => Promise<{ embedding: Float32Array; model: string } | null>;
let rerankScore: (() => number) | null;   // null: the reranker returns nothing
let reranked: string[] = [];
const llm = {
  embed: (text: string) => embed(text),
  rerank: async (_q: string, docs: { file: string }[]) => {
    reranked = docs.map(d => d.file);
    return { results: rerankScore ? docs.map((d, index) => ({ file: d.file, score: rerankScore!(), index })) : [], model: MODEL };
  },
  query: async () => null,
  expandQuery: async () => [],
} as any;

let store: Store;
let client: Client;
let closeAll: () => void;

function add(col: string, path: string, body: string, o: { title?: string; ageDays?: number; vector?: boolean } = {}): { id: number; hash: string } {
  const hash = hashContent(col + path + body), at = new Date(Date.now() - (o.ageDays ?? 0) * DAY).toISOString();
  seedContent(store.db, hash, body, at);
  store.insertDocument(col, path, o.title ?? path, hash, at, at);
  if (o.vector) store.insertEmbedding(hash, 0, 0, vec(body), MODEL, at, "full", undefined, canonicalDocId(col, path));
  store.markEmbedSynced(hash);
  return { id: (store.db.prepare("SELECT id FROM documents WHERE hash = ?").get(hash) as { id: number }).id, hash };
}
const edge = (from: number, to: number, type = "semantic", weight = 1) =>
  store.db.prepare("INSERT INTO memory_relations (source_id, target_id, relation_type, weight, created_at) VALUES (?, ?, ?, ?, datetime('now'))").run(from, to, type, weight);

type Reply = { structuredContent?: any; content?: { text?: string }[]; isError?: boolean };
const call = async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }) as Reply;
const paths = (r: Reply): string[] => (r.structuredContent?.results ?? []).map((x: any) => String(x.path ?? x.file).replace("clawmem://", ""));

const CONFIG = mkdtempSync(join(tmpdir(), "clawmem-fused-scale-config-"));
const configBefore = Bun.env.CLAWMEM_CONFIG_DIR;
beforeAll(async () => {
  writeFileSync(join(CONFIG, "config.yaml"), `collections:\n  graph:\n    path: ${CONFIG}\n    pattern: "**/*.md"\n    context:\n      "/": the numbat notes\n`);
  Bun.env.CLAWMEM_CONFIG_DIR = CONFIG;
  try { unlinkSync(DB); } catch { /* absent */ }
  Bun.env.INDEX_PATH = DB;
  setDefaultLlamaCpp(llm);
  store = createStore(DB);
  store.ensureVecTable(5);

  // (The reranker is asked once per distinct text, so every text starts with a word of its own.)
  // "quokka": 30 notes that match by word only, each weaker than the one before.
  for (let i = 1; i <= 30; i++) add("rank", `q${String(i).padStart(2, "0")}.md`, `tag${i} ` + "quokka ".repeat(31 - i) + "filler ".repeat(60 + i * 6));
  // "wombat": the best match is 90 days old, the others are of today.
  add("age", "best-old.md", "wombat ".repeat(20) + "burrow", { ageDays: 90 });
  for (let i = 1; i <= 18; i++) add("age", `weak${String(i).padStart(2, "0")}.md`, "wombat burrow " + "padding ".repeat(80 + i * 10));
  // "axolotl": one keyword match; near its vector three notes about something else.
  add("scale", "keyword.md", "axolotl gills are regrown in weeks");
  for (let i = 1; i <= 3; i++) add("scale", `vector${i}.md`, `northmark near${i} something else`, { vector: true });
  // "numbat": 30 keyword hits, 17 near vector hits and a far one, and one note that only an edge from the best hit reaches.
  const seeds = Array.from({ length: 30 }, (_, i) => add("graph", `n${String(i + 1).padStart(2, "0")}.md`, `tag${i} ` + "numbat ".repeat(31 - i) + "why did the numbat move " + "filler ".repeat(60 + i * 6)));
  for (let i = 1; i <= 17; i++) add("graph", `v${String(i).padStart(2, "0")}.md`, `eastmark near${i} unrelated`, { vector: true });
  add("graph", "far.md", "eastmark near150 unrelated", { vector: true });
  const only = add("graph", "only-by-edge.md", "termite mounds in the dry season");
  edge(seeds[0]!.id, only.id);
  // "bilby": an observation on top of two notes that no edge touches.
  add("lane", "b1.md", "tag1 bilby tracks " + "filler ".repeat(40));
  add("lane", "b2.md", "tag2 bilby tracks " + "filler ".repeat(90));
  add("_clawmem", "observations/bilby.md", "bilby tracks bilby tracks southmark near60", { vector: true });
  store.updateObservationFields("observations/bilby.md", "_clawmem", { observation_type: "decision" });
  // "dunnart": the same, with an edge from the first note to the second.
  const d1 = add("lane", "d1.md", "tag3 dunnart burrows " + "filler ".repeat(40)), d2 = add("lane", "d2.md", "tag4 dunnart burrows " + "filler ".repeat(90));
  add("_clawmem", "observations/dunnart.md", "dunnart burrows dunnart burrows southmark near70", { vector: true });
  store.updateObservationFields("observations/dunnart.md", "_clawmem", { observation_type: "decision" });
  edge(d1.id, d2.id);
  // Discovery.
  add("sim", "atlas.md", "southmark reference body", { title: "Atlas Service", vector: true });
  add("sim", "neighbour.md", "southmark near5 the neighbour", { title: "Neighbour", vector: true });
  add("sim", "neighbour2.md", "southmark near30 a farther one", { title: "Farther", vector: true });
  add("sim", "guide.md", "northmark near60 the guide", { title: "Latest Guide", vector: true });
  add("sim", "guide-near.md", "northmark near59 close and old", { title: "Close", vector: true, ageDays: 400 });
  add("sim", "guide-far.md", "northmark near20 farther and new", { title: "Farther still", vector: true });
  add("sim", "lines:12", "eastmark near80 numbered", { title: "Numbered", vector: true });
  add("sim", "lines", "southmark near80 plain", { title: "Plain", vector: true });
  add("sim", "a  b.md", "eastmark near81 two spaces", { title: "Two spaces", vector: true });
  add("sim", "a b.md", "southmark near81 one space", { title: "One space", vector: true });
  add("sim", "twin-a.md", "northmark near40 a", { title: "Twin", vector: true });
  add("sim", "twin-b.md", "northmark near41 b", { title: "twin", vector: true });
  add("_clawmem", "observations/secret.md", "southmark near9 internal", { title: "Internal Plan", vector: true });

  const built = buildMcpServer();
  closeAll = built.closeAllStores;
  const [a, b] = InMemoryTransport.createLinkedPair();
  await built.server.connect(b);
  client = new Client({ name: "fused-scale", version: "0" });
  await client.connect(a);
});
afterAll(() => {
  try { closeAll(); } catch { /* closed */ }
  try { store.close(); } catch { /* closed */ }
  setDefaultLlamaCpp(null);
  delete Bun.env.INDEX_PATH;
  if (configBefore === undefined) delete Bun.env.CLAWMEM_CONFIG_DIR; else Bun.env.CLAWMEM_CONFIG_DIR = configBefore;
  rmSync(CONFIG, { recursive: true, force: true });
  for (const f of [DB, DB + "-wal", DB + "-shm"]) try { unlinkSync(f); } catch { /* gone */ }
});
beforeEach(() => { store.db.run("DELETE FROM llm_cache"); embed = async text => ({ embedding: vec(text), model: MODEL }); rerankScore = null; reranked = []; });

describe("the plan runner behind query_plan and memory_retrieve complex", () => {
  it("query_plan: the best match wins over newer, much weaker ones", async () => {
    embed = async () => null;
    expect(paths(await call("query_plan", { query: "wombat burrow", limit: 5 }))[0]).toBe("age/best-old.md");
  });

  it("complex: a keyword clause and a vector clause are compared by rank and priority, not by raw score", async () => {
    embed = async () => ({ embedding: vec("northmark"), model: MODEL });
    const found = paths(await call("memory_retrieve", { query: "axolotl gills", mode: "complex", limit: 4 }));
    expect(found[0]).toBe("scale/keyword.md");
    expect(found).toContain("scale/vector1.md");
  });

  it("both surfaces give the same list for the same clauses", async () => {
    for (const query of ["wombat burrow", "axolotl gills", "why did the numbat move"]) {
      const plan = paths(await call("query_plan", { query, limit: 10 }));
      expect(plan.length).toBeGreaterThan(0);
      expect(paths(await call("memory_retrieve", { query, mode: "complex", limit: 10 }))).toEqual(plan);
    }
  });

  it("a graph clause of complex mode follows an edge that no search leg finds", async () => {
    const found = paths(await call("memory_retrieve", { query: "why did the numbat move", mode: "complex", limit: 40 }));
    expect(found).toContain("graph/only-by-edge.md");
  });

  it("a document found by the graph and by a search leg is shown with the search leg's row, context included", async () => {
    store.db.prepare("INSERT INTO memory_relations (source_id, target_id, relation_type, weight, created_at) SELECT a.id, b.id, 'semantic', 1, datetime('now') FROM documents a, documents b WHERE a.path = 'n02.md' AND b.path = 'far.md'").run();
    // Last of the vector clause's 20 rows with a cosine of 0.55, outside the graph clause's own 15 anchors: there only
    // the edge finds it, and scores it higher.
    embed = async () => ({ embedding: vec("eastmark"), model: MODEL });
    const plan = await call("query_plan", { query: "why did the numbat move", limit: 40, compact: false });
    const shown = plan.structuredContent.results.find((r: any) => r.file === "clawmem://graph/far.md");
    expect(shown.context).toBe("the numbat notes");
  });

  it("a vector error keeps each surface's own policy: complex drops the clause, query_plan fails; no vector at all is no error", async () => {
    embed = async () => { throw new Error("endpoint down"); };
    expect(paths(await call("memory_retrieve", { query: "wombat burrow", mode: "complex" }))[0]).toBe("age/best-old.md");
    const plan = await call("query_plan", { query: "wombat burrow" }).catch(e => ({ isError: true, content: [{ text: String(e) }] }) as Reply);
    expect(plan.isError).toBe(true);
    embed = async () => null;
    for (const name of ["query_plan", "memory_retrieve"]) {
      const r = await call(name, { query: "wombat burrow", ...(name === "memory_retrieve" ? { mode: "complex" } : {}) });
      expect(r.isError).toBeFalsy();
      expect(paths(r).length).toBeGreaterThan(0);
    }
  });
});

describe("the causal pipeline", () => {
  const OFF: CausalStages = { traversal: false, mpfp: false, entityExpansion: false, rerank: false, causalOneHop: false };
  const run = (query: string, stages: Partial<CausalStages>, forceIntent: "WHAT" | "WHY" | "ENTITY" = "WHAT") =>
    runCausalRetrieval(store, llm, query, { forceIntent, stages: { ...OFF, ...stages }, baseEligibility: {}, whyObservationLane: false });
  const names = (r: { results: { displayPath: string }[] }) => r.results.map(x => x.displayPath);

  it("equal rerank scores keep the first-stage order", async () => {
    embed = async () => null;
    const first = names(await run("quokka", {}));
    expect(first.length).toBe(30);
    rerankScore = () => 0.9;
    expect(names(await run("quokka", { rerank: true }))).toEqual(first);
  });

  it("the document the reranker prefers leads by the reranker's margin, whatever its first-stage rank", async () => {
    embed = async () => null;
    const first = (await run("quokka", {})).results;
    const real = llm.rerank;
    try {
      for (const rank of [1, 2, 5, 17, 30]) {
        const target = first[rank - 1]!;
        store.db.run("DELETE FROM llm_cache");
        llm.rerank = async (_q: string, docs: { file: string }[]) => ({ results: docs.map((d, index) => ({ file: d.file, score: d.file === target.filepath ? 0.95 : 0.45, index })), model: MODEL });
        const r = (await run("quokka", { rerank: true })).results;
        expect(r[0]!.displayPath).toBe(target.displayPath);
        expect(r[0]!.score - r[1]!.score).toBeGreaterThan(0.3);
      }
    } finally { llm.rerank = real; }
  });

  it("a reranker that answers nothing, or fails, changes neither order nor scores, and the caller is told", async () => {
    embed = async () => null;
    const plain = await run("quokka", {});
    const real = llm.rerank;
    try {
      for (const reply of [real, async () => { throw new Error("no local model"); }]) {
        llm.rerank = reply;
        let told = 0;
        const dead = await runCausalRetrieval(store, llm, "quokka", { forceIntent: "WHAT", stages: { ...OFF, rerank: true }, baseEligibility: {}, whyObservationLane: false, onRerankFallback: () => { told++; } });
        expect(dead.results.map(r => [r.displayPath, r.score])).toEqual(plain.results.slice(0, 30).map(r => [r.displayPath, r.score]));
        expect(told).toBe(1);
      }
    } finally { llm.rerank = real; }
  });

  it("a document that only MPFP finds reaches the reranker when more than 30 direct hits exist", async () => {
    embed = async () => ({ embedding: vec("eastmark"), model: MODEL });
    rerankScore = () => 0.5;
    const r = await run("numbat", { mpfp: true, rerank: true }, "WHY");
    expect(reranked.length).toBe(30);
    expect(reranked).toContain("clawmem://graph/only-by-edge.md");
    expect(names(r)).toContain("graph/only-by-edge.md");
  });

  it("every stage combination in use scores on 0..1, and a graph-only document stays below the best direct hit", async () => {
    embed = async () => ({ embedding: vec("eastmark"), model: MODEL });
    rerankScore = () => 0.5;
    for (const stages of [{ traversal: true, mpfp: true, rerank: true }, { traversal: true, causalOneHop: true }, { traversal: true, mpfp: true }, { rerank: true }, {}]) {
      const { results } = await run("numbat", stages, "WHY");
      for (const r of results) { expect(r.score).toBeGreaterThan(0); expect(r.score).toBeLessThanOrEqual(1); }
      const only = results.find(r => r.displayPath === "graph/only-by-edge.md");
      if (stages.traversal) expect(only).toBeDefined();
      if (only) expect(only.score).toBeLessThan(results[0]!.score);
    }
  });

  it("a seed gains nothing from its own entry in the graph results, also when an observation that cannot be a seed leads", async () => {
    embed = async () => ({ embedding: vec("southmark near60"), model: MODEL });
    const lane = async (stages: Partial<CausalStages>) => {
      const r = await runCausalRetrieval(store, llm, "bilby tracks", { forceIntent: "WHY", stages: { ...OFF, ...stages }, baseEligibility: { excludeCollections: ["_clawmem"] }, whyObservationLane: true });
      return new Map(r.results.map(x => [x.displayPath, x.score]));
    };
    const plain = await lane({});
    expect([...plain.keys()][0]).toBe("_clawmem/observations/bilby.md");
    expect(plain.get("lane/b1.md")!).toBeLessThan(0.8);
    for (const stages of [{ traversal: true }, { mpfp: true }]) {
      const graph = await lane(stages);
      for (const p of ["lane/b1.md", "lane/b2.md"]) expect(graph.get(p)).toBeCloseTo(plain.get(p)!, 10);
    }
  });

  it("a seed that another seed reaches counts what arrived, not its own start score on top", async () => {
    embed = async () => ({ embedding: vec("southmark near70"), model: MODEL });
    const go = async (mpfp: boolean) => (await runCausalRetrieval(store, llm, "dunnart burrows", { forceIntent: "WHY", stages: { ...OFF, mpfp }, baseEligibility: { excludeCollections: ["_clawmem"] }, whyObservationLane: true })).results.find(r => r.displayPath === "lane/d2.md")!.score;
    const alone = await go(false), reached = await go(true);
    expect(reached).toBeGreaterThan(alone);
    expect(reached).toBeLessThan(0.6);               // its whole MPFP score would make it 0.75
  });

  it("rerank scores outside 0..1 are used as they come; an all-negative reply leaves the first-stage order", async () => {
    embed = async () => null;
    const first = names(await run("quokka", {}));
    const real = llm.rerank;
    try {
      llm.rerank = async (_q: string, docs: { file: string }[]) => ({ results: docs.map((d, index) => ({ file: d.file, score: index === 20 ? 2 : -1, index })), model: MODEL });
      expect(names(await run("quokka filler filler", { rerank: true }))[0]).toBe(names(await run("quokka filler filler", {}))[20]!);
      llm.rerank = async (_q: string, docs: { file: string }[]) => ({ results: docs.map((d, index) => ({ file: d.file, score: -1 - index, index })), model: MODEL });
      store.db.run("DELETE FROM llm_cache");
      expect(names(await run("quokka", { rerank: true }))).toEqual(first);
    } finally { llm.rerank = real; }
  });
});

describe("mergeGraphEvidence", () => {
  const none = () => ({ traversal: new Map<string, number>(), mpfp: new Map<string, number>(), entity: new Map<string, number>() });
  it("takes the better of the direct score and the graph evidence; entity neighbours only fill gaps", () => {
    const merged = mergeGraphEvidence([{ hash: "a", score: 1 }, { hash: "b", score: 0.3 }], {
      traversal: new Map([["b", 0.5], ["c", 1]]), mpfp: new Map([["c", 1], ["d", 0.4]]), entity: new Map([["b", 1], ["e", 1]]),
    });
    expect(merged.map(m => m.hash)).toEqual(["a", "c", "e", "b", "d"]);
    expect(merged.map(m => Math.round(m.score * 100) / 100)).toEqual([1, 0.8, 0.7, 0.4, 0.3]);
  });
  it("without evidence the direct list comes back as it is; a direct hit leads on a tie", () => {
    expect(mergeGraphEvidence([{ hash: "a", score: 1 }, { hash: "b", score: 0.8 }], none())).toEqual([{ hash: "a", score: 1 }, { hash: "b", score: 0.8 }]);
    expect(mergeGraphEvidence([{ hash: "b", score: 0.8 }], { ...none(), traversal: new Map([["c", 1]]) }).map(m => m.hash)).toEqual(["b", "c"]);
  });
});

describe("mpfpTraversal says what arrived over edges", () => {
  it("nothing for a seed that no edge reaches, the arrived part for a seed that another seed reaches", () => {
    const one = add("mpfp", "one.md", "first seed text"), two = add("mpfp", "two.md", "second seed text"), three = add("mpfp", "three.md", "third seed text");
    store.db.prepare("INSERT INTO memory_relations (source_id, target_id, relation_type, weight, created_at) VALUES (?, ?, 'causal', 1, datetime('now'))").run(one.id, two.id);
    const nodes = new Map(mpfpTraversal(store.db, [{ hash: one.hash, score: 0.14 }, { hash: two.hash, score: 0.03 }, { hash: three.hash, score: 0.1 }], "WHY").map(n => [n.docId, n]));
    expect(nodes.get(three.id)!.propagated).toBe(0);
    expect(nodes.get(one.id)!.propagated).toBe(0);
    expect(nodes.get(two.id)!.propagated!).toBeCloseTo(0.14 * 0.85 * 0.15, 10);
    expect(nodes.get(two.id)!.score).toBeCloseTo(0.03 * 0.15 + 0.14 * 0.85 * 0.15, 10);
  });
});

describe("discovery that names its document", () => {
  it("reads X only from a question that is nothing else", () => {
    for (const [q, x] of [
      ["what else relates to Atlas Service?", "Atlas Service"], ["What else is related to `Atlas Service`", "Atlas Service"], ["similar to sim/atlas.md", "sim/atlas.md"],
      ["show me notes similar to Atlas Service", "Atlas Service"], ["what other notes are related to #abc123?", "#abc123"], ["more like Atlas Service", "Atlas Service"], ["anything similar to \"Atlas\"", "Atlas"],
    ] as const) expect(discoverySubject(q)).toBe(x);
    // An identifier keeps its own white space and marks: inside quote marks all of it, without them all but the padding.
    for (const [q, x] of [['related to "sim/edge.md "?', "sim/edge.md "], ['related to "\uFEFFx.md"', "\uFEFFx.md"], ["related to \uFEFFx.md", "\uFEFFx.md"], ["related  to   x.md  ?", "x.md"]] as const) expect(discoverySubject(q)).toBe(x);
    for (const q of ["what other systems are not like Atlas Service", "anything not related to Atlas", "why is the pump similar to Atlas", "what else", "how do I find notes similar to Atlas"]) expect(discoverySubject(q)).toBeNull();
  });

  const ask = (query: string, more: Record<string, unknown> = {}) => call("memory_retrieve", { query, mode: "discovery", limit: 2, ...more });
  it("title, path and docid give what find_similar gives, and the reply names the reference", async () => {
    const similar = await call("find_similar", { file: "clawmem://sim/atlas.md", limit: 2 });
    const docid = (store.db.prepare("SELECT hash FROM documents WHERE path = 'atlas.md'").get() as { hash: string }).hash.slice(0, 8);
    for (const x of ["atlas service", "sim/atlas.md", "clawmem://sim/atlas.md", `#${docid}`]) {
      const r = await ask(`what else relates to ${x}?`);
      expect(r.structuredContent.reference).toBe("sim/atlas.md");
      expect(paths(r)).toEqual(paths(similar));
      expect(paths(r)).toEqual(["sim/neighbour.md", "sim/neighbour2.md"]);
      expect(paths(r)).not.toContain("sim/atlas.md");
    }
  });

  it("a name is taken as typed: white space inside it, a colon and number at its end", async () => {
    for (const [name, near] of [["sim/a  b.md", "sim/lines:12"], ["sim/a b.md", "sim/lines"], ["sim/lines:12", "sim/a  b.md"], ["sim/lines", "sim/a b.md"]] as const) {
      const r = await ask(`what  else relates to ${name}?`, { limit: 1 });
      expect(r.structuredContent.reference).toBe(name);
      expect(paths(r)).toEqual([near]);
    }
  });

  it("a title with a word like \"latest\" does not turn the neighbours into a search for new documents", async () => {
    const r = await ask("what else relates to Latest Guide?");
    expect(r.structuredContent).toMatchObject({ reference: "sim/guide.md", scoreBasis: "vector-cosine" });
    expect(paths(r)).toEqual(paths(await call("find_similar", { file: "clawmem://sim/guide.md", limit: 2 })));
    expect(paths(r)[0]).toBe("sim/guide-near.md");
  });

  it("an ambiguous title, an unknown name and any other question search as before, without a reference", async () => {
    for (const q of ["what else relates to Twin?", "what else relates to atlas.md?", "what other systems are not like Atlas Service"]) {
      const r = await ask(q);
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent.reference).toBeUndefined();
    }
  });

  it("an internal document is a reference only when the caller asked for internal documents", async () => {
    const shut = await ask("what else relates to Internal Plan?");
    expect(shut.structuredContent.reference).toBeUndefined();
    expect(paths(shut).some(p => p.startsWith("_clawmem/"))).toBe(false);
    expect((await ask("what else relates to Internal Plan?", { includeInternal: true })).structuredContent.reference).toBe("_clawmem/observations/secret.md");
  });
});
