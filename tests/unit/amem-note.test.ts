/**
 * v0.45.0: A-MEM notes, links and rewrites come from the LLM only with CLAWMEM_AMEM_LLM=true; without it a note is an extract
 * and a link is a similarity. With it, nothing that repeats a prompt is stored and no late answer overwrites newer state.
 * And `clawmem repair notes`: what the example values of the old prompts left in a vault.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { amemUsesLlm, constructMemoryNote, evolveMemories, generateMemoryLinks, postIndexEnrich, storeMemoryNote } from "../../src/amem.ts";
import { extractContext, isExampleContext, ownLabels, shownContext, storedLabels } from "../../src/amem-note.ts";
import { countExampleNotes, repairNotes } from "../../src/note-repair.ts";
import { runConsolidationTick } from "../../src/consolidation.ts";
import { hashContent } from "../../src/indexer.ts";
import { LlamaCpp } from "../../src/llm.ts";
import { acquireWorkerLease } from "../../src/worker-lease.ts";
import { createTestStore, seedDocuments } from "../helpers/test-store.ts";

const PROSE = "The parser reads the header first and then the rows, one at a time.";
const EXAMPLE = "Brief summary of the document.";
const SNAPSHOT = "# Pre-Compaction State\n\n_Extracted 2026-09-01T10:00:00 before auto-compaction. This is authoritative._\n\n## Last User Request\n\nanything\n";
let env: string | undefined;
beforeEach(() => { env = process.env.CLAWMEM_AMEM_LLM; delete process.env.CLAWMEM_AMEM_LLM; });
afterEach(() => { if (env === undefined) delete process.env.CLAWMEM_AMEM_LLM; else process.env.CLAWMEM_AMEM_LLM = env; });
const llmOn = () => { process.env.CLAWMEM_AMEM_LLM = "true"; };

type Reply = string | null | { text: string; finish: string };
function fake(...answers: (Reply | ((prompt: string) => Reply))[]) {
  const prompts: string[] = [];
  return {
    prompts,
    generate: async (prompt: string) => {
      const a = answers[Math.min(prompts.length, answers.length - 1)]!;
      prompts.push(prompt);
      const reply = typeof a === "function" ? a(prompt) : a;
      return reply === null ? null : { model: "m", done: true, ...(typeof reply === "string" ? { text: reply } : reply) };
    },
  } as any;
}
const link = (i: number, type = "supporting", reasoning = "Both describe the upload queue.") => ({ target_idx: i, link_type: type, confidence: 0.9, reasoning });
const linksFor = (reasoning?: string) => (p: string) => JSON.stringify([...p.matchAll(/^(\d+)\. "/gm)].map(m => link(Number(m[1]), "supporting", reasoning)));

type Store = ReturnType<typeof createTestStore>;
function withDocs<T>(docs: { path: string; title: string; body: string }[], use: (store: Store, ids: number[]) => Promise<T>): Promise<T> {
  const store = createTestStore();
  return use(store, seedDocuments(store, docs)).finally(() => store.close());
}
const noteOf = (store: Store, id: number) => store.db.prepare("SELECT amem_keywords AS k, amem_tags AS t, amem_context AS c FROM documents WHERE id = ?").get(id) as { k: string | null; t: string | null; c: string | null };
const setNote = (store: Store, id: number, c: string | null, k: string | null = "[]", t: string | null = "[]") => store.db.prepare("UPDATE documents SET amem_context = ?, amem_keywords = ?, amem_tags = ? WHERE id = ?").run(c, k, t, id);
function setBody(store: Store, id: number, body: string) {
  const hash = hashContent(body);
  store.db.prepare("INSERT OR IGNORE INTO content (hash, doc, created_at) VALUES (?, ?, '2026-01-01')").run(hash, body);
  store.db.prepare("UPDATE documents SET hash = ? WHERE id = ?").run(hash, id);
}
function embed(store: Store, vectors: [number, number[]][]) {
  store.ensureVecTable(2);
  for (const [id, v] of vectors) {
    const { hash } = store.db.prepare("SELECT hash FROM documents WHERE id = ?").get(id) as { hash: string };
    store.insertEmbedding(hash, 0, 0, new Float32Array(v), "test", new Date().toISOString());
  }
}
const relate = (store: Store, s: number, t: number, type: string, reasoning: string | null, weight = 0.92) =>
  store.db.prepare("INSERT INTO memory_relations (source_id, target_id, relation_type, weight, metadata, created_at) VALUES (?, ?, ?, ?, ?, '2026-01-01')").run(s, t, type, weight, reasoning === null ? null : JSON.stringify({ reasoning }));
const links = (store: Store) => store.db.prepare("SELECT source_id AS s, target_id AS t, relation_type AS type, weight AS w, metadata AS m FROM memory_relations ORDER BY 1, 2, 3").all() as { s: number; t: number; type: string; w: number; m: string | null }[];

it("only the literal true turns the LLM on", () => {
  for (const v of ["", "1", "TRUE", "on", "false"]) { process.env.CLAWMEM_AMEM_LLM = v; expect(amemUsesLlm()).toBe(false); }
  llmOn(); expect(amemUsesLlm()).toBe(true);
});

describe("extractContext", () => {
  it.each([
    ["the first prose after frontmatter, heading and session line", `---\ntags: [a]\n---\n# Title\nSession: \`ab\` | Date: 2026-01-01\n\n${PROSE}\n\n## Facts\n- one`, PROSE],
    ["a wrapped paragraph as one line", "The parser reads the header first\nand then the rows, one at a time, in order.", "The parser reads the header first and then the rows, one at a time, in order."],
    ["a short first paragraph with the next one", "Short start.\n\nThe rest of the story follows here.", "Short start. The rest of the story follows here."],
    ["list items without their marks", "# T\n- [x] first thing that was done here\n- second thing that was done after it", "[x] first thing that was done here second thing that was done after it"],
    ["no code, comment or table", `\`\`\`sh\nrm x\n\`\`\`\n<!-- hidden\nnote -->\n| a | b |\n|---|---|\n${PROSE}`, PROSE],
    ["an unclosed fence hides the rest", `${PROSE}\n~~~\ncode`, PROSE],
    ["a mark before the frontmatter", `\uFEFF---\na: b\n---\n${PROSE}`, PROSE],
    ["never an old example", `${EXAMPLE}\n\n${PROSE}`, PROSE],
    ["the title when there is no prose", "# Only a heading\n\n---\n", "Fallback"],
    ["the title for an empty body", "", "Fallback"],
  ])("%s", (_name, body, expected) => { expect(extractContext(body, " Fallback ", "dir/a.md")).toBe(expected); });

  it("without prose and title: the file name; never empty and never an example", () => {
    expect(extractContext("# \n", "  ", "dir/notes-2026.md")).toBe("notes-2026.md");
    expect(extractContext("", EXAMPLE, "dir/a.md")).toBe("a.md");
    expect(extractContext("", "", "-")).toBe("Document -");
  });

  it("ends at a sentence within 300 characters, and marks a cut inside one", () => {
    const cut = extractContext("A sentence of the document that has some length. ".repeat(20), "t", "p");
    expect(cut.length).toBeLessThanOrEqual(300);
    expect(cut.length).toBeGreaterThan(200);
    expect(cut.endsWith("length.")).toBe(true);
    const words = extractContext("word ".repeat(200), "t", "p");
    expect(words.length).toBeLessThanOrEqual(300);
    expect(words.endsWith("word…")).toBe(true);
    const wide = extractContext("ab" + "😀".repeat(400), "t", "p");
    expect(wide.length).toBeLessThanOrEqual(300);
    expect(wide).not.toMatch(/[\uD800-\uDBFF]…$/);
    expect(extractContext("", "T".repeat(560), "p").length).toBeLessThanOrEqual(300);
  });
});

describe("the example values of the old prompts", () => {
  it.each([
    [EXAMPLE, true], ["brief summary of the document", true], ["  Brief  summary of the document. ", true], ["\uFFFE" + EXAMPLE, true], ["Brief summary of the document.:", true],
    ["Brief summary of the document.: how-it-works", true], ["Brief summary of what this document is about.", true], ["updated context summary.", true], ["Updated context incorporating new evidence.", true],
    ["Brief summary of the documentation changes for v3.", false], ["Brief summary of the document. It records the v3 rollout.", false], ["Updated context summary handling in the parser", false], ["A brief summary of the document", false], ["", false],
  ])("context %j: %p", (context, example) => {
    expect(isExampleContext(context)).toBe(example);
    expect(shownContext(context)).toBe(example || context === "" ? null : context);
  });
  it("labels lose the examples, empty ones and repeats; a broken column has none", () => {
    expect(ownLabels(["keyword1", " parser ", "parser", "", "Tag2", "3-7 key concepts or terms", "tag line", "…", 7, "\uFEFFrows"])).toEqual(["parser", "tag line", "rows"]);
    expect(storedLabels('["keyword2","keyword3"]')).toEqual([]);
    expect(storedLabels("{")).toEqual([]);
    expect(storedLabels(null)).toEqual([]);
  });
});

describe("without the LLM", () => {
  it("indexing makes an extract, similarity links and no rewrite; only entities ask the LLM", async () => {
    await withDocs(["s", "near", "near2", "far"].map(t => ({ path: `${t}.md`, title: t, body: `# ${t}\n\n${t}: ${PROSE}` })), async (store, ids) => {
      embed(store, [[ids[0]!, [1, 0]], [ids[1]!, [0.99, 0.1]], [ids[2]!, [0.9, 0.3]], [ids[3]!, [0, 1]]]);
      setNote(store, ids[1]!, "Real context.", '["real"]');
      const llm = fake("[]");
      expect(await postIndexEnrich(store, llm, ids[0]!, true)).toBe("stored");
      expect(llm.prompts.length).toBe(1);
      expect(llm.prompts[0]).toContain("Extract named entities");
      expect(noteOf(store, ids[0]!)).toEqual({ k: "[]", t: "[]", c: `s: ${PROSE}` });
      expect(links(store).map(r => [r.t, r.type, r.m])).toEqual([[ids[1]!, "semantic", null], [ids[2]!, "semantic", null]]);
      expect(links(store)[0]!.w).toBeCloseTo(0.99 / Math.hypot(0.99, 0.1), 4);
      expect(noteOf(store, ids[1]!).c).toBe("Real context.");
      expect(await generateMemoryLinks(store, llm, ids[0]!)).toBe(0);           // nothing new the second time
      expect(await evolveMemories(store, llm, ids[0]!, ids[1]!)).toBe(false);
      expect(llm.prompts.length).toBe(1);
    });
  });
  it("the backfill gets past documents without prose or title", async () => {
    await withDocs([...[1, 2, 3].map(i => ({ path: `e${i}.md`, title: "", body: `# \n<!-- ${i} -->` })), { path: "real.md", title: "Real", body: PROSE }], async (store, ids) => {
      await runConsolidationTick(store, fake(null));
      await runConsolidationTick(store, fake(null));
      expect(ids.map(id => noteOf(store, id).c)).toEqual(["e1.md", "e2.md", "e3.md", PROSE]);
    });
  });
  it("a note about content the document no longer holds is not stored", async () => {
    await withDocs([{ path: "a.md", title: "A", body: PROSE }], async (store, [id]) => {
      const llm = fake("{}");
      const note = await constructMemoryNote(store, llm, id!);
      setBody(store, id!, "Another body.");
      setNote(store, id!, "Learned since.");
      expect(storeMemoryNote(store, id!, note)).toBe(false);
      expect(noteOf(store, id!).c).toBe("Learned since.");
      const now = await constructMemoryNote(store, llm, id!);
      expect(llm.prompts.length).toBe(0);
      store.db.prepare("UPDATE documents SET active = 0 WHERE id = ?").run(id!);
      expect(storeMemoryNote(store, id!, now)).toBe(false);
    });
  });
});

describe("notes by the LLM", () => {
  beforeEach(llmOn);
  const doc = [{ path: "a.md", title: "Parser", body: `# Parser\n\n${PROSE}` }];
  const reply = (over: object = {}) => JSON.stringify({ keywords: ["parser"], tags: ["io"], context: "How the parser reads a file.", ...over });
  const extract = { keywords: [], tags: [], context: PROSE };

  it("a good reply is kept, without example labels; the prompt shows no value to copy", async () => {
    await withDocs(doc, async (store, [id]) => {
      const llm = fake(reply({ keywords: ["parser", "keyword1"], tags: ["tag1", "io"], context: "\uFFFEHow the parser reads a file. " }));
      expect(await constructMemoryNote(store, llm, id!)).toMatchObject({ keywords: ["parser"], tags: ["io"], context: "How the parser reads a file." });
      expect(llm.prompts[0]).toContain(PROSE);
      expect(llm.prompts[0]).not.toMatch(/keyword1|tag1|Brief summary/);
    });
  });
  it.each([[EXAMPLE], ["\uFFFE" + EXAMPLE], ["Analyze this document and extract structured memory metadata."], ["1 or 2 sentences that say what the document records"]])("a context that repeats a prompt (%j) is asked again, then replaced by the extract", async context => {
    await withDocs(doc, async (store, [id]) => {
      const llm = fake(reply({ context }));
      expect(await constructMemoryNote(store, llm, id!)).toMatchObject(extract);
      expect(llm.prompts.length).toBe(3);
      expect(llm.prompts[1]).toContain("repeats the instructions");
      expect(llm.prompts[1]).toContain(PROSE);
      expect(llm.prompts[1].split(context).length).toBe(llm.prompts[0].split(context).length);   // the refused text is not shown again
    });
  });
  it.each([["prose", "I cannot do that."], ["query expansion", "lex: parser design\nhyde: The parser is great."], ["a cut reply", { text: reply(), finish: "length" }], ["an error ending", { text: reply(), finish: "error" }], ["a refusal", { text: reply(), finish: "refusal" }]] as [string, Reply][])("%s becomes the extract", async (_name, answer) => {
    await withDocs(doc, async (store, [id]) => { expect(await constructMemoryNote(store, fake(answer), id!)).toMatchObject(extract); });
  });
  it("prompt phrases are no labels", async () => {
    await withDocs(doc, async (store, [id]) => {
      expect(await constructMemoryNote(store, fake(reply({ keywords: ["array of 3 to 7 key concepts or terms of the document", "C++"], tags: ["2 to 5 categorical labels", "key concepts"] })), id!)).toMatchObject({ keywords: ["C++"], tags: ["key concepts"] });
    });
  });
  it("the in-process model does not stand in for a server that is down, and is not even loaded", async () => {
    const noLocal = process.env.CLAWMEM_NO_LOCAL_MODELS, source = process.env.CLAWMEM_LLM_URL_SOURCE;
    const closed = Bun.serve({ port: 0, fetch: () => new Response("") }), url = `http://127.0.0.1:${closed.port}`;
    closed.stop(true);
    let loads = 0;
    const make = (config: object) => { const llm = new LlamaCpp(config); (llm as any).ensureGenerateModel = async () => { loads++; throw new Error("loaded"); }; return llm; };
    try {
      delete process.env.CLAWMEM_NO_LOCAL_MODELS;
      process.env.CLAWMEM_LLM_URL_SOURCE = "default";                         // the launcher set the address: no exception
      await withDocs(doc, async (store, [id]) => {
        expect(await constructMemoryNote(store, make({ remoteLlmUrl: url }), id!)).toEqual({ keywords: [], tags: [], context: "" });
        expect(loads).toBe(0);
        await constructMemoryNote(store, make({}), id!);                      // no server configured: the in-process model is the one to ask
        expect(loads).toBeGreaterThan(0);
      });
    } finally {
      if (noLocal !== undefined) process.env.CLAWMEM_NO_LOCAL_MODELS = noLocal;
      if (source === undefined) delete process.env.CLAWMEM_LLM_URL_SOURCE; else process.env.CLAWMEM_LLM_URL_SOURCE = source;
    }
  });
  it("a server's ending and refusal reach the note path", async () => {
    const server = Bun.serve({ port: 0, fetch: () => Response.json({ model: "m", choices: [{ message: message, finish_reason: finish }] }) });
    let message: object = { content: reply() }, finish = "length";
    try {
      const llm = new LlamaCpp({ remoteLlmUrl: `http://127.0.0.1:${server.port}` });
      await withDocs(doc, async (store, [id]) => {
        expect(await constructMemoryNote(store, llm, id!)).toMatchObject(extract);
        finish = "stop"; message = { content: reply(), refusal: "I will not." };
        expect(await constructMemoryNote(store, llm, id!)).toMatchObject(extract);
        message = { content: reply() };
        expect((await constructMemoryNote(store, llm, id!)).keywords).toEqual(["parser"]);
      });
    } finally { server.stop(true); }
  });
  it("labels without a context get the extract as the context", async () => {
    await withDocs(doc, async (store, [id]) => { expect(await constructMemoryNote(store, fake('{"keywords":["parser"],"tags":[]}'), id!)).toMatchObject({ keywords: ["parser"], context: PROSE }); });
  });
  it.each([["none", [null]], ["blank ones", ["  \n"]], ["a blank failed one", [{ text: "", finish: "error" }]], ["a blank cut one", [{ text: " ", finish: "length" }]], ["an outage after a malformed reply", ["nonsense", null]]] as [string, Reply[]][])("no usable reply because of %s leaves the stored note", async (_name, answers) => {
    await withDocs(doc, async (store, [id]) => {
      setNote(store, id!, "Learned.", '["real"]');
      expect(await postIndexEnrich(store, fake(...answers), id!, false)).toBe("empty");
      expect(noteOf(store, id!)).toEqual({ k: '["real"]', t: "[]", c: "Learned." });
    });
  });
  it("a reply about a body that changed meanwhile is dropped", async () => {
    await withDocs(doc, async (store, [id]) => {
      const llm = fake(() => { setBody(store, id!, "New body."); setNote(store, id!, "Newer note."); return reply(); });
      expect(await postIndexEnrich(store, llm, id!, false)).toBe("empty");
      expect(noteOf(store, id!).c).toBe("Newer note.");
    });
  });
});

describe("links by the LLM", () => {
  beforeEach(llmOn);
  const docs = ["s", "near", "near2"].map(t => ({ path: `${t}.md`, title: t, body: `${t}: ${PROSE}` }));
  const vectors = (ids: number[]): [number, number[]][] => [[ids[0]!, [1, 0]], [ids[1]!, [0.99, 0.1]], [ids[2]!, [0.9, 0.3]]];

  it("types them, counts only new rows, and is shown no example as a context or a value", async () => {
    await withDocs(docs, async (store, ids) => {
      embed(store, vectors(ids));
      for (const id of ids) setNote(store, id, EXAMPLE);
      const llm = fake(linksFor());
      expect(await generateMemoryLinks(store, llm, ids[0]!)).toBe(2);
      expect(links(store).map(r => r.type)).toEqual(["supporting", "supporting"]);
      expect(await generateMemoryLinks(store, llm, ids[0]!)).toBe(0);
      expect(llm.prompts[0]).not.toMatch(/Brief|"target_idx": \d|0\.\d\d/);
      expect(llm.prompts[0]).toContain("No context available");
    });
  });
  it.each([["Brief explanation"], ["Brief explanation of the document's content"], ["one short sentence that names what the two documents share or where they conflict"], ["General topical similarity, related concepts"], ["Include all 2 neighbors in your response."], ["No context available"]])("a reasoning that repeats a prompt (%s) is refused", async reasoning => {
    await withDocs(docs, async (store, ids) => {
      embed(store, vectors(ids));
      const llm = fake(linksFor(reasoning));
      expect(await generateMemoryLinks(store, llm, ids[0]!)).toBe(0);
      expect(llm.prompts.length).toBe(3);
      expect(links(store)).toEqual([]);
    });
  });
  it("no link from a source that became inactive meanwhile", async () => {
    await withDocs(docs, async (store, ids) => {
      embed(store, vectors(ids));
      const answer = linksFor();
      expect(await generateMemoryLinks(store, fake((p: string) => { store.db.prepare("UPDATE documents SET active = 0 WHERE id = ?").run(ids[0]!); return answer(p); }), ids[0]!)).toBe(0);
      expect(links(store)).toEqual([]);
    });
  });
  it("a reply cut after the first link stores none", async () => {
    await withDocs(docs, async (store, ids) => {
      embed(store, vectors(ids));
      expect(await generateMemoryLinks(store, fake({ text: JSON.stringify([link(1)]).slice(0, -1), finish: "length" }), ids[0]!)).toBe(0);
      expect(links(store)).toEqual([]);
    });
  });
  it.each([["became inactive", (s: Store, id: number) => { s.db.prepare("UPDATE documents SET active = 0 WHERE id = ?").run(id); }], ["changed", (s: Store, id: number) => setBody(s, id, "Something else.")]])("no link to a neighbour that %s while the model answered", async (_name, change) => {
    await withDocs(docs, async (store, ids) => {
      embed(store, vectors(ids));
      const answer = linksFor();
      expect(await generateMemoryLinks(store, fake((p: string) => { change(store, ids[1]!); return answer(p); }), ids[0]!)).toBe(1);
      expect(links(store).map(r => r.t)).toEqual([ids[2]!]);
    });
  });
});

describe("evolution", () => {
  beforeEach(llmOn);
  const evolved = (over: object = {}) => JSON.stringify({ should_evolve: true, new_keywords: ["rows", "keyword1"], new_tags: ["io"], new_context: "The parser now reads rows in parallel.", reasoning: "The evidence says so.", ...over });
  const linked = (use: (store: Store, ids: number[]) => Promise<void>) => withDocs([{ path: "a.md", title: "A", body: "a" }, { path: "b.md", title: "B", body: "b" }], async (store, ids) => {
    for (const id of ids) setNote(store, id, "Real context.", '["old","keyword2"]', '["tag1"]');
    relate(store, ids[0]!, ids[1]!, "semantic", null, 0.9);
    await use(store, ids);
  });
  const history = (store: Store) => (store.db.prepare("SELECT COUNT(*) AS n FROM memory_evolution").get() as { n: number }).n;

  it("rewrites a note; example labels are neither shown nor stored", async () => {
    await linked(async (store, ids) => {
      const llm = fake(evolved({ new_context: "\uFEFFThe parser now reads rows in parallel." }));
      expect(await evolveMemories(store, llm, ids[0]!, ids[1]!)).toBe(true);
      expect(noteOf(store, ids[0]!)).toEqual({ k: '["rows"]', t: '["io"]', c: "The parser now reads rows in parallel." });
      expect(llm.prompts[0]).toContain('Keywords: ["old"]');
      expect(llm.prompts[0]).not.toMatch(/keyword\d|tag\d|Updated context/);
    });
  });
  it.each([["Updated context summary."], ["\uFFFEUpdated context summary."], ["string, 1 or 2 sentences that say what the memory records now"], [""]])("a new context that says nothing (%j) changes nothing", async new_context => {
    await linked(async (store, ids) => {
      const llm = fake(evolved({ new_context }));
      expect(await evolveMemories(store, llm, ids[0]!, ids[1]!)).toBe(false);
      expect(llm.prompts.length).toBe(3);
      expect(noteOf(store, ids[0]!).c).toBe("Real context.");
      expect(history(store)).toBe(0);
    });
  });
  it("shows the five strongest pieces of evidence", async () => {
    await withDocs(Array.from({ length: 8 }, (_, i) => ({ path: `${i}.md`, title: `T${i}`, body: `b${i}` })), async (store, ids) => {
      for (const id of ids) setNote(store, id, "Real.");
      ids.slice(1).forEach((id, i) => relate(store, ids[0]!, id, "semantic", null, 0.5 + i / 100));
      const llm = fake(evolved());
      await evolveMemories(store, llm, ids[0]!, ids[1]!);
      expect([...llm.prompts[0].matchAll(/"(T\d)": Real/g)].map((m: RegExpMatchArray) => m[1])).toEqual(["T7", "T6", "T5", "T4", "T3"]);
    });
  });
  it("a cut reply rewrites nothing", async () => {
    await linked(async (store, ids) => {
      expect(await evolveMemories(store, fake({ text: evolved(), finish: "length" }), ids[0]!, ids[1]!)).toBe(false);
      expect(noteOf(store, ids[0]!).c).toBe("Real context.");
    });
  });
  it("a note or evidence that is only an example is no ground for a rewrite", async () => {
    await linked(async (store, ids) => {
      const llm = fake(evolved());
      setNote(store, ids[1]!, EXAMPLE);
      expect(await evolveMemories(store, llm, ids[0]!, ids[1]!)).toBe(false);
      setNote(store, ids[1]!, "Real."); setNote(store, ids[0]!, EXAMPLE);
      expect(await evolveMemories(store, llm, ids[0]!, ids[1]!)).toBe(false);
      expect(llm.prompts.length).toBe(0);
    });
  });
  it("examples among the evidence do not take the places of real evidence", async () => {
    await withDocs(Array.from({ length: 8 }, (_, i) => ({ path: `${i}.md`, title: `T${i}`, body: `b${i}` })), async (store, ids) => {
      ids.forEach((id, i) => setNote(store, id, i === 0 || i === 7 ? `Real ${i}.` : EXAMPLE));
      ids.slice(1).forEach((id, i) => relate(store, ids[0]!, id, "semantic", null, 0.9 - i / 100));
      const llm = fake(evolved());
      expect(await evolveMemories(store, llm, ids[0]!, ids[1]!)).toBe(true);
      expect(llm.prompts[0]).toContain('"T7": Real 7.');
      expect(llm.prompts[0]).not.toContain("T1");
    });
  });
  it.each([["changed its text", (s: Store, id: number) => setBody(s, id, "Kept for thirty days.")], ["became inactive", (s: Store, id: number) => { s.db.prepare("UPDATE documents SET active = 0 WHERE id = ?").run(id); }], ["was corrected", (s: Store, id: number) => { setNote(s, id, "Corrected."); }]])("an answer from evidence that %s meanwhile is dropped", async (_name, change) => {
    await linked(async (store, ids) => {
      expect(await evolveMemories(store, fake(() => { change(store, ids[1]!); return evolved(); }), ids[0]!, ids[1]!)).toBe(false);
      expect(noteOf(store, ids[0]!).c).toBe("Real context.");
      expect(history(store)).toBe(0);
    });
  });
  it("prompt phrases are stored neither as labels nor as the reason", async () => {
    await linked(async (store, ids) => {
      const llm = fake(evolved({ reasoning: "string, one sentence that says why" }), evolved({ reasoning: "Explanation of why evolution occurred." }), evolved({ new_keywords: ["rows", "the updated keyword list, 3 to 7 items"] }));
      expect(await evolveMemories(store, llm, ids[0]!, ids[1]!)).toBe(true);
      expect(llm.prompts.length).toBe(3);
      expect(noteOf(store, ids[0]!).k).toBe('["rows"]');
    });
  });
  it.each([["note", (s: Store, id: number) => { setNote(s, id, "Newer context."); }], ["body", (s: Store, id: number) => setBody(s, id, "new")]])("an answer about an older %s is dropped", async (_name, change) => {
    await linked(async (store, ids) => {
      expect(await evolveMemories(store, fake(() => { change(store, ids[0]!); return evolved(); }), ids[0]!, ids[1]!)).toBe(false);
      expect(noteOf(store, ids[0]!).k).not.toBe('["rows"]');
      expect(history(store)).toBe(0);
      expect(store.db.inTransaction).toBe(false);
    });
  });
});

describe("repair notes", () => {
  it("dry run changes nothing; a run replaces only the examples, once", async () => {
    await withDocs(Array.from({ length: 7 }, (_, i) => ({ path: `d${i}.md`, title: `D${i}`, body: `# D${i}\n\nDocument ${i}. ${PROSE}` })), async (store, ids) => {
      const [a, b, c, d, e, f, g] = ids as [number, number, number, number, number, number, number];
      embed(store, [[a, [1, 0]], [b, [0.99, 0.1]], [c, [0.99, 0.05]], [e, [0, 1]]]);
      setNote(store, a, EXAMPLE, '["keyword1","keyword2","keyword3"]', '["tag1","tag2"]');
      setNote(store, b, "Brief summary of the documentation changes for v3.", '["docs","keyword1"]', '["tag1","release"]');   // its own, whatever two labels say
      setNote(store, c, null, '["keyword2","keyword3"]', "[]"); store.db.prepare("UPDATE documents SET active = 0 WHERE id = ?").run(c);
      setNote(store, d, "Its own context.", '["keyword1"]', '["tag1"]');
      setNote(store, e, "  updated context summary. ", '["real"]', "[]");
      setNote(store, f, null, null, null);
      setNote(store, g, "Own.", '["++","‼"]', '["tag1","tag2"]');                   // only the tags are examples
      relate(store, a, b, "supporting", "Brief explanation of the relationship");   // near: a similarity
      relate(store, a, c, "supporting", "Brief explanation");                       // the target is inactive: goes
      relate(store, a, d, "semantic", "Brief explanation of D3");                   // no vector: goes
      relate(store, a, e, "supporting", "Brief explanation");                       // far: goes
      relate(store, a, b, "contradicts", "Brief explanation of why TLS 1.2 is disabled");
      relate(store, b, a, "contradicts", "brief explanation.");
      relate(store, b, a, "supporting", "Shares the parser.");
      relate(store, b, g, "supporting", null);
      const state = () => JSON.stringify([links(store), ids.map(id => noteOf(store, id))]);
      const before = state();
      expect(await repairNotes(store.db, { run: false })).toEqual({ run: false, notes: { example: 5, rewritten: 0, labelsCleared: 0 }, links: { example: 5, similarity: 0, removed: 0 } });
      expect(state()).toBe(before);

      let pauses = 0;
      const ran = await repairNotes(store.db, { run: true, between: async () => { pauses++; return true; } });
      expect(ran).toEqual({ run: true, notes: { example: 5, rewritten: 3, labelsCleared: 2 }, links: { example: 5, similarity: 2, removed: 3 } });
      expect(pauses).toBe(2);
      expect(noteOf(store, a)).toEqual({ k: "[]", t: "[]", c: `Document 0. ${PROSE}` });
      expect(noteOf(store, b)).toEqual({ k: '["docs","keyword1"]', t: '["tag1","release"]', c: "Brief summary of the documentation changes for v3." });
      expect(noteOf(store, c).c).toBe(`Document 2. ${PROSE}`);
      expect(noteOf(store, d)).toEqual({ k: "[]", t: "[]", c: "Its own context." });
      expect(noteOf(store, e)).toEqual({ k: '["real"]', t: "[]", c: `Document 4. ${PROSE}` });
      expect(noteOf(store, f).k).toBeNull();
      expect(noteOf(store, g)).toEqual({ k: '["++","‼"]', t: "[]", c: "Own." });
      expect(links(store).map(r => [r.s, r.t, r.type])).toEqual([[a, b, "contradicts"], [a, b, "semantic"], [b, a, "semantic"], [b, a, "supporting"], [b, g, "supporting"]]);
      expect(links(store)[1]!.m).toBeNull();
      expect(countExampleNotes(store.db)).toEqual({ notes: 0, links: 0 });
      const once = state();
      await repairNotes(store.db, { run: true });
      expect(state()).toBe(once);
      expect(store.searchFTS("Document", 10).length).toBeGreaterThan(0);
    });
  });
  it("a pre-compaction snapshot gets no note and no link, as source or as target", async () => {
    await withDocs([{ path: "memory/precompact-state.md", title: "S", body: SNAPSHOT }, { path: "b.md", title: "B", body: PROSE }], async (store, ids) => {
      embed(store, [[ids[0]!, [1, 0]], [ids[1]!, [1, 0]]]);
      setNote(store, ids[0]!, EXAMPLE);
      relate(store, ids[0]!, ids[1]!, "supporting", "Brief explanation");
      relate(store, ids[1]!, ids[0]!, "supporting", "Brief explanation");
      expect((await repairNotes(store.db, { run: true })).links).toEqual({ example: 2, similarity: 0, removed: 2 });
      expect(noteOf(store, ids[0]!).c).toBe(EXAMPLE);
      expect(links(store)).toEqual([]);
    });
  });
  it("a leading mark that the extract would expose does not stop the batch", async () => {
    await withDocs([{ path: "a.md", title: "A", body: `# H\n\n\uFFFE \uFEFF\uFFFE${PROSE}` }, { path: "\u200Bb.md", title: "B", body: PROSE }], async (store, ids) => {
      for (const id of ids) setNote(store, id, EXAMPLE);
      expect((await repairNotes(store.db, { run: true })).notes.rewritten).toBe(2);
      expect(noteOf(store, ids[0]!).c).toBe(PROSE);
    });
  });
  it("a run whose lease another process took changes nothing more", async () => {
    await withDocs([{ path: "a.md", title: "A", body: PROSE }, { path: "b.md", title: "B", body: PROSE + "b" }], async (store, ids) => {
      setNote(store, ids[0]!, EXAMPLE);
      relate(store, ids[0]!, ids[1]!, "supporting", "Brief explanation");
      const token = acquireWorkerLease(store, "embedding", 60_000).token!;
      const take = async () => { store.db.prepare("UPDATE worker_leases SET lease_token = 'other'").run(); return true; };
      const ran = await repairNotes(store.db, { run: true, leaseGuard: { workerName: "embedding", token }, between: take });
      expect(ran).toMatchObject({ stopped: true, notes: { rewritten: 1 }, links: { removed: 0 } });
      expect(links(store).length).toBe(1);
      expect(await repairNotes(store.db, { run: true, leaseGuard: { workerName: "embedding", token } })).toMatchObject({ stopped: true, notes: { rewritten: 0 } });
    });
  });
  it("a lease lost between two link batches keeps the links not yet looked at; a note of example tags alone counts", async () => {
    await withDocs(Array.from({ length: 251 }, (_, i) => ({ path: `d${i}.md`, title: `D${i}`, body: `${i} ${PROSE}` })), async (store, ids) => {
      setNote(store, ids[0]!, null, null, '["tag1"]');
      for (const id of ids.slice(1)) relate(store, ids[0]!, id, "supporting", "Brief explanation");
      const token = acquireWorkerLease(store, "embedding", 60_000).token!;
      const take = async () => { if (links(store).length < 250) store.db.prepare("UPDATE worker_leases SET lease_token = 'other'").run(); return true; };
      const ran = await repairNotes(store.db, { run: true, leaseGuard: { workerName: "embedding", token }, between: take });
      expect(ran).toMatchObject({ stopped: true, notes: { example: 1, rewritten: 1 }, links: { example: 250, removed: 200 } });
      expect(links(store).length).toBe(50);
    });
  });
  it("more rows than one batch; stopped between batches it goes on in the next run", async () => {
    await withDocs(Array.from({ length: 405 }, (_, i) => ({ path: `d${i}.md`, title: `D${i}`, body: `${i} ${PROSE}` })), async (store, ids) => {
      embed(store, [[ids[0]!, [1, 0]], [ids[1]!, [0.99, 0.1]]]);
      for (const id of ids) setNote(store, id, EXAMPLE);
      relate(store, ids[0]!, ids[1]!, "semantic", null, 0.5);
      relate(store, ids[0]!, ids[1]!, "supporting", "Brief explanation");
      const first = await repairNotes(store.db, { run: true, between: async () => false });
      expect(first.stopped).toBe(true);
      expect(countExampleNotes(store.db)).toEqual({ notes: 205, links: 1 });
      const second = await repairNotes(store.db, { run: true });
      expect(second.notes.rewritten).toBe(205);
      expect(second.links).toEqual({ example: 1, similarity: 0, removed: 1 });
      expect(links(store).map(r => [r.type, r.w])).toEqual([["semantic", 0.5]]);  // the link that was there stays as it is
    });
  });
});
