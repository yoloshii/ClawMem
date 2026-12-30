import { describe, it, expect } from "bun:test";
import { displayEndpoint, displayModel, normalizeEndpointRoot, normalizeEndpointEnv } from "../../src/endpoint-env.ts";

describe("normalizeEndpointRoot", () => {
  const embed = ["/v1/embeddings", "/v1"];
  it("keeps a bare root", () => {
    expect(normalizeEndpointRoot("http://localhost:11434", embed)).toBe("http://localhost:11434");
  });
  it("strips trailing slashes", () => {
    expect(normalizeEndpointRoot("http://localhost:8088///", embed)).toBe("http://localhost:8088");
  });
  it("strips a pasted /v1/embeddings path", () => {
    expect(normalizeEndpointRoot("http://localhost:11434/v1/embeddings", embed)).toBe("http://localhost:11434");
  });
  it("strips /v1 (cloud bases)", () => {
    expect(normalizeEndpointRoot("https://api.jina.ai/v1/", embed)).toBe("https://api.jina.ai");
  });
  it("is case-insensitive on the suffix and keeps the host case", () => {
    expect(normalizeEndpointRoot("http://Host:1/V1/Embeddings", embed)).toBe("http://Host:1");
  });
  it("reading its own result changes nothing: a ClawMem process inherits the rewritten value from another", () => {
    for (const url of ["https://gw.example.com/v1/v1/v1/embeddings", "https://gw.example.com/v1/v1/embeddings", "https://gw.example.com/openai/v1", "http://localhost:8088"]) {
      const once = normalizeEndpointRoot(url, embed);
      expect(normalizeEndpointRoot(once, embed)).toBe(once);
    }
  });
  it("keeps a gateway sub-path", () => {
    expect(normalizeEndpointRoot("https://gw.example.com/openai/v1", embed)).toBe("https://gw.example.com/openai");
  });
});

describe("normalizeEndpointEnv", () => {
  it("rewrites only the endpoint vars and reports each rewrite", () => {
    const env: Record<string, string | undefined> = {
      CLAWMEM_EMBED_URL: "http://127.0.0.1:8005/v1/embeddings",
      CLAWMEM_RERANK_URL: "http://127.0.0.1:8005/v1/rerank",
      CLAWMEM_LLM_URL: "http://127.0.0.1:8005/v1/chat/completions",
    };
    const notes = normalizeEndpointEnv(env);
    expect(env.CLAWMEM_EMBED_URL).toBe("http://127.0.0.1:8005");
    expect(env.CLAWMEM_RERANK_URL).toBe("http://127.0.0.1:8005");
    expect(env.CLAWMEM_LLM_URL).toBe("http://127.0.0.1:8005/v1/chat/completions");
    expect(notes.length).toBe(2);
  });
  it("never prints the credentials a URL carries, and keeps them for the requests", () => {
    const env: Record<string, string | undefined> = { CLAWMEM_EMBED_URL: "https://me:s3cret@gw.example.com/openai/v1/embeddings" };
    const [note] = normalizeEndpointEnv(env);
    expect(env.CLAWMEM_EMBED_URL).toBe("https://me:s3cret@gw.example.com/openai");
    expect(note).toContain('CLAWMEM_EMBED_URL="https://gw.example.com/openai/v1/embeddings" was read as "https://gw.example.com/openai"');
    expect(note).not.toContain("s3cret");
    for (const [url, shown] of [
      ["http://token@host:8088", "http://host:8088"],
      ["host:8088/x?api_key=s3cret#frag", "host:8088/x"],
      ["https://me:s3cret/part@gw.example/v1", "https://gw.example/v1"], // a password with an unescaped slash
      ["https://me:s3cret@part@gw.example/v1?k=s3cret", "https://gw.example/v1"],
      ["https://me:s3cret#part@gw.example/v1", "https://(not shown: it holds an @ after a ? or #)"],
      ["https://gw.example/v1?key=a@s3cret", "https://(not shown: it holds an @ after a ? or #)"],
    ] as const) expect(displayEndpoint(url)).toBe(shown);
  });
  it("a URL recorded as a model name is printed the same way; a real name is untouched", () => {
    expect(displayModel("https://me:s3cret@gw.example.com (format qwen3)")).toBe("https://gw.example.com (format qwen3)");
    expect(displayModel("me:s3cret@gw.example.com")).toBe("gw.example.com");
    for (const name of ["embeddinggemma-300M-Q8_0.gguf", "hf:org/repo/file.gguf (format plain)", "bge-m3?x"]) expect(displayModel(name)).toBe(name);
  });
  it("leaves a URL that only ends in a slash as it is: vectors and attestations are recorded under it", () => {
    const env: Record<string, string | undefined> = { CLAWMEM_EMBED_URL: "https://gw.example.com/", CLAWMEM_RERANK_URL: "http://localhost:8090//" };
    expect(normalizeEndpointEnv(env)).toEqual([]);
    expect(env).toEqual({ CLAWMEM_EMBED_URL: "https://gw.example.com/", CLAWMEM_RERANK_URL: "http://localhost:8090//" });
  });
  it("is idempotent and silent for roots", () => {
    const env: Record<string, string | undefined> = { CLAWMEM_EMBED_URL: "http://localhost:8088" };
    expect(normalizeEndpointEnv(env)).toEqual([]);
    expect(env.CLAWMEM_EMBED_URL).toBe("http://localhost:8088");
  });
});
