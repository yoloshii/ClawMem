import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { resolve } from "path";
import { describeEmbedEndpoint } from "../../src/embed-readiness.ts";
import { hashContent } from "../../src/indexer.ts";
import { canonicalDocId, createStore } from "../../src/store.ts";
import { seedContent } from "../helpers/seed-content.ts";

/**
 * `clawmem doctor`'s embedding endpoint check, through the real CLI against live local servers: a URL pasted with its
 * API path reaches the server, a server that answers something else is a fault, and a server that is not running is a
 * fault only where nothing can stand in for it.
 */

const BIN = resolve(import.meta.dir, "../../bin/clawmem");

let workDir: string;
let server: ReturnType<typeof Bun.serve>;
let deadPort: number;
const paths: string[] = [];

beforeAll(() => {
  workDir = mkdtempSync(resolve(tmpdir(), "clawmem-doctor-embed-"));
  server = Bun.serve({
    port: 0,
    fetch: req => {
      const { pathname } = new URL(req.url);
      paths.push(pathname);
      if ((pathname === "/stalls/v1/embeddings" || pathname === "/errs/v1/embeddings") && paths.filter(p => p === pathname).length > 1) return new Promise<Response>(() => {});
      if (pathname === "/errs/v1/embeddings") return new Response("starting", { status: 503 });
      if (pathname === "/v1/embeddings" || pathname === "/stalls/v1/embeddings") return Response.json({ model: "fixture", data: [{ index: 0, embedding: [0.6, 0.8, 0] }] });
      if (pathname === "/hangs/v1/embeddings") return new Promise<Response>(() => {});
      if (pathname === "/shape/v1/embeddings") return Response.json({ ok: true });
      return new Response("nothing here", { status: 404 });
    },
  });
  const tmp = Bun.serve({ port: 0, fetch: () => new Response("x") });
  deadPort = tmp.port!;
  tmp.stop(true);
});

afterAll(() => {
  server?.stop(true);
  rmSync(workDir, { recursive: true, force: true });
});

// Async spawn: the fixture server lives in this process.
async function doctor(embedUrl: string, extra: Record<string, string> = {}): Promise<{ line: string; notes: string[]; lines: string[] }> {
  const dead = `http://127.0.0.1:${deadPort}`;
  const proc = Bun.spawn([BIN, "doctor"], {
    env: {
      ...process.env, HOME: workDir, INDEX_PATH: resolve(workDir, "scratch.sqlite"), CLAWMEM_CONFIG_DIR: workDir, CLAWMEM_EMBED_API_KEY: "",
      CLAWMEM_EMBED_URL: embedUrl, CLAWMEM_LLM_URL: dead, CLAWMEM_RERANK_URL: dead, CLAWMEM_NO_LOCAL_MODELS: "true", NO_COLOR: "1", ...extra,
    },
    stdout: "pipe", stderr: "pipe",
  });
  const [out] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  const lines = out.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  const line = lines.find(l => l.includes("Embedding endpoint:"));
  expect(line).toBeDefined();
  return { line: line!, notes: lines.filter(l => l.includes("Endpoint URL:")), lines };
}

describe("doctor embedding endpoint check", () => {
  it("a URL pasted with its API path reaches the server; the note does not print its credentials", async () => {
    paths.length = 0;
    const { line, notes } = await doctor(`http://me:s3cret@127.0.0.1:${server.port}/v1/embeddings`);
    expect(line).toContain("✓");
    expect(line).toContain("3 dimensions");
    expect(new Set(paths.filter(p => p.includes("embeddings")))).toEqual(new Set(["/v1/embeddings"]));
    expect(notes.length).toBe(1);
    expect(notes[0]! + line).not.toContain("s3cret");
  }, 60000);

  it("a server that answers 404, or 200 without an embedding, is a fault", async () => {
    paths.length = 0;
    const http = await doctor(`http://127.0.0.1:${server.port}/other`);
    expect(paths.filter(p => p === "/other/v1/embeddings").length).toBe(2); // the check, then the canary's first request: no second try without a limit
    expect(http.line).toContain("✗");
    expect(http.line).toContain("answered HTTP 404");
    const shape = await doctor(`http://127.0.0.1:${server.port}/shape`);
    expect(shape.line).toContain("✗");
    expect(shape.line).toContain("answered 200 without an embedding");
  }, 60000);

  it("a server that is not running is a fault where nothing can stand in for it", async () => {
    const { line } = await doctor(`http://127.0.0.1:${deadPort}`);
    expect(line).toContain("✗");
    expect(line).toContain("There is no fallback");
  }, 60000);

  it("a server that stops answering, at once or after the first request, does not hang doctor and is not asked again", async () => {
    // A vault with a vector, so that the canary and the sampled validation both have something to ask about.
    const vault = resolve(workDir, "with-vector.sqlite");
    const store = createStore(vault), now = new Date().toISOString(), body = "The tank filter is cleaned every week.", hash = hashContent(body);
    seedContent(store.db, hash, body, now);
    store.insertDocument("c", "a.md", "a", hash, now, now);
    store.ensureVecTable(3);
    store.insertEmbedding(hash, 0, 0, new Float32Array([1, 0, 0]), "fixture", now, "full", undefined, canonicalDocId("c", "a.md"));
    store.markEmbedSynced(hash);
    store.close();
    // The connection drops once, then a server accepts and never answers.
    let connections = 0;
    const flaky = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(s) { if (++connections === 1) s.end(); }, data() {} } });
    try {
      const { line, lines } = await doctor(`http://127.0.0.1:${flaky.port}`, { CLAWMEM_EMBED_PROBE_TIMEOUT_MS: "1500", INDEX_PATH: vault });
      expect(line).toContain("could not be reached");
      for (const check of ["Geometry canary:", "Sampled vectors:"]) expect(lines.find(l => l.includes(check))).toContain("INCOMPLETE");
      expect(connections).toBe(2);
    } finally { flaky.stop(true); }
    for (const [path, says, requests] of [["/hangs", "did not answer in time", 1], ["/stalls", "3 dimensions", 2], ["/errs", "HTTP 503", 2]] as const) {
      paths.length = 0;
      const { line, lines } = await doctor(`http://127.0.0.1:${server.port}${path}`, { CLAWMEM_EMBED_PROBE_TIMEOUT_MS: "1500", INDEX_PATH: vault });
      expect(line).toContain(says);
      for (const check of ["Geometry canary:", "Sampled vectors:"]) expect(lines.find(l => l.includes(check))).toContain("INCOMPLETE");
      expect(paths.filter(p => p.includes("embeddings")).length).toBe(requests);
    }
  }, 60000);

  it("with the in-process fallback allowed, a server that is not running is a note; a wrong answer stays a fault", () => {
    const say = (probe: Parameters<typeof describeEmbedEndpoint>[1], fallback: boolean) => describeEmbedEndpoint("http://h/v1/embeddings", probe, fallback, 4);
    expect(say({ kind: "transport", detail: "refused" }, true).level).toBe("note");
    expect(say({ kind: "timeout" }, true).level).toBe("note");
    expect(say({ kind: "timeout" }, false).level).toBe("fault");
    for (const fallback of [true, false]) {
      expect(say({ kind: "http", status: 404 }, fallback).level).toBe("fault");
      expect(say({ kind: "instant-trip", status: 501 }, fallback).level).toBe("fault");
      expect(say({ kind: "malformed", status: 200, detail: "the body is not JSON" }, fallback).level).toBe("fault");
    }
  });
});
