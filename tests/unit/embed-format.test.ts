import { describe, it, expect, afterEach, spyOn } from "bun:test";
import { formatQueryForEmbedding, formatDocForEmbedding, embedFormat, embedModelIdentity, parseEmbedEnvelope } from "../../src/llm.ts";
import { createStore, searchVecDetailedWithVector, VecModelMismatchError, VecReadModelMismatchError } from "../../src/store.ts";
import { hashContent } from "../../src/indexer.ts";
import { runCanaryBattery } from "../../src/canary.ts";
import { seedContent } from "../helpers/seed-content.ts";

const saved = process.env.CLAWMEM_EMBED_FORMAT;
const secret = ["hunter", "two"].join("-");
afterEach(() => {
  if (saved === undefined) delete process.env.CLAWMEM_EMBED_FORMAT;
  else process.env.CLAWMEM_EMBED_FORMAT = saved;
});

describe("CLAWMEM_EMBED_FORMAT", () => {
  it("defaults to the EmbeddingGemma prefixes (unchanged behaviour)", () => {
    delete process.env.CLAWMEM_EMBED_FORMAT;
    expect(embedFormat()).toBe("gemma");
    expect(formatQueryForEmbedding("q")).toBe("task: search result | query: q");
    expect(formatDocForEmbedding("t")).toBe("title: none | text: t");
    expect(formatDocForEmbedding("t", "T")).toBe("title: T | text: t");
  });
  it("qwen3 puts the instruction on the query side only", () => {
    process.env.CLAWMEM_EMBED_FORMAT = "Qwen3";
    expect(formatQueryForEmbedding("嵌入模型")).toMatch(/^Instruct: .+\nQuery:嵌入模型$/);
    expect(formatDocForEmbedding("正文")).toBe("正文");
    expect(formatDocForEmbedding("正文", "标题")).toBe("标题\n正文");
  });
  it("plain wraps nothing", () => {
    process.env.CLAWMEM_EMBED_FORMAT = "plain";
    expect(formatQueryForEmbedding("q")).toBe("q");
    expect(formatDocForEmbedding("t", "none")).toBe("t");
  });
  it("an unknown value falls back to gemma and says so, once", () => {
    process.env.CLAWMEM_EMBED_FORMAT = "bogus";
    const said: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((m: unknown) => { said.push(String(m)); });
    try {
      expect(embedFormat()).toBe("gemma");
      expect(embedFormat()).toBe("gemma");
    } finally { spy.mockRestore(); }
    expect(said).toEqual(['[clawmem] ignoring CLAWMEM_EMBED_FORMAT="bogus" (need gemma, qwen3 or plain); using gemma']);
  });
});

describe("the format is part of the model a vector is stored under", () => {
  const reply = { model: "m", data: [{ index: 0, embedding: [1, 0] }] };
  const modelUnder = (format?: string) => {
    if (format === undefined) delete process.env.CLAWMEM_EMBED_FORMAT; else process.env.CLAWMEM_EMBED_FORMAT = format;
    return parseEmbedEnvelope(reply, 1, ["t"], "fallback").results[0]!.model;
  };

  it("the default keeps the plain name, so existing vaults are unchanged", () => {
    expect(modelUnder()).toBe("m");
    expect(modelUnder("gemma")).toBe("m");
    expect(modelUnder("qwen3")).toBe("m (format qwen3)");
    expect(modelUnder("plain")).toBe("m (format plain)");
    expect(embedModelIdentity("x")).toBe("x (format plain)");
  });

  it("a search under another format is refused, not answered from two vector spaces", () => {
    const store = createStore(":memory:");
    store.ensureVecTable(2);
    const now = new Date().toISOString(), body = "a note", hash = hashContent(body);
    seedContent(store.db, hash, body, now);
    store.insertDocument("c", "a.md", "a", hash, now, now);
    store.insertEmbedding(hash, 0, 0, new Float32Array([1, 0]), modelUnder(), now);
    const search = (endpointModel: string) => searchVecDetailedWithVector(store.db, { embedding: new Float32Array([1, 0]), endpointModel }, 5).results.length;
    expect(search(modelUnder())).toBe(1);
    expect(() => search(modelUnder("qwen3"))).toThrow(VecReadModelMismatchError);
    store.close();
  });

  it("the refusal names both models without the credentials of a URL that stands in for a name", () => {
    const e = new VecReadModelMismatchError(["https://me:s3cret@gw.example"], "https://me:s3cret@gw.example (format qwen3)");
    expect(e.message).toContain('"https://gw.example"');
    expect(e.message).toContain('"https://gw.example (format qwen3)"');
    expect(e.message).not.toContain("s3cret");
    expect(e.storedModels).toEqual(["https://me:s3cret@gw.example"]); // compared as stored
    // The CLI prints the whole error object, fields included.
    // (Its report quotes the source lines too, so the password here is not written out in one piece.)
    const url = `https://me:${secret}@gw.example`;
    for (const err of [new VecReadModelMismatchError([url], url), new VecModelMismatchError(url, "m")]) {
      expect(err.message + Bun.inspect(err)).not.toContain(secret);
      expect(Bun.inspect(err)).toContain("https://gw.example");
    }
  });

  it("the geometry canary keeps a baseline per format, so `embed --force` after a change is not stopped as drift", async () => {
    const keys: string[] = [];
    const embed = async () => ({ embedding: [1, 0], model: modelUnder(process.env.CLAWMEM_EMBED_FORMAT) });
    for (const format of ["gemma", "plain"]) {
      process.env.CLAWMEM_EMBED_FORMAT = format;
      await runCanaryBattery(embed, key => { keys.push(key); return null; });
    }
    expect(keys).toEqual(["v1:m:2", "v1:m (format plain):2"]);
  });
});
