import { describe, it, expect, beforeAll, afterAll, afterEach } from "bun:test";
import { LlamaCpp } from "../../src/llm.ts";

/**
 * `embed(text, { remoteSignal })`: the limit is on the request to the server. The in-process model still stands in for a
 * server that is not there, where the settings allow it, and never for one that is slow.
 */

const VECTOR = { embedding: new Float32Array([1, 0]), model: "local" };
let hangs: ReturnType<typeof Bun.serve>;
let deadPort: number;
let requests = 0;
const saved = process.env.CLAWMEM_NO_LOCAL_MODELS;

beforeAll(() => {
  hangs = Bun.serve({ port: 0, fetch: () => { requests++; return new Promise<Response>(() => {}); } });
  const tmp = Bun.serve({ port: 0, fetch: () => new Response("x") });
  deadPort = tmp.port!;
  tmp.stop(true);
});
afterAll(() => { hangs.stop(true); });
afterEach(() => { if (saved === undefined) delete process.env.CLAWMEM_NO_LOCAL_MODELS; else process.env.CLAWMEM_NO_LOCAL_MODELS = saved; });

/** A client whose in-process model is a stub that counts its calls. */
function client(port: number, apiKey?: string): { llm: LlamaCpp; local: () => number } {
  const llm = new LlamaCpp({ remoteEmbedUrl: `http://127.0.0.1:${port}`, ...(apiKey ? { remoteEmbedApiKey: apiKey } : {}) });
  let calls = 0;
  (llm as unknown as { embedLocal: () => Promise<typeof VECTOR> }).embedLocal = async () => { calls++; return VECTOR; };
  return { llm, local: () => calls };
}
const limited = (llm: LlamaCpp) => llm.embed("t", { remoteSignal: AbortSignal.timeout(300) });

describe("embed with a limit on the remote request", () => {
  it("a server that does not answer: the request ends, and no other model answers in its place", async () => {
    delete process.env.CLAWMEM_NO_LOCAL_MODELS;
    const { llm, local } = client(hangs.port!);
    requests = 0;
    expect(await limited(llm)).toBeNull();
    expect([requests, local()]).toEqual([1, 0]);
  });

  it("a server that is not there: the in-process model answers where it is allowed", async () => {
    delete process.env.CLAWMEM_NO_LOCAL_MODELS;
    const allowed = client(deadPort);
    expect((await limited(allowed.llm))?.model).toBe("local");
    process.env.CLAWMEM_NO_LOCAL_MODELS = "true";
    const forbidden = client(deadPort);
    expect(await limited(forbidden.llm)).toBeNull();
    expect(forbidden.local()).toBe(0);
  });

  it("a cloud key rules the in-process model out", async () => {
    delete process.env.CLAWMEM_NO_LOCAL_MODELS;
    const { llm, local } = client(deadPort, "key");
    expect(await limited(llm)).toBeNull();
    expect(local()).toBe(0);
  });
});
