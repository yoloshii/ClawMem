/**
 * Query expansion, backend by backend: what an expansion is cached under, who may read it, and when nothing is written.
 *
 * The LLM server is a fake `fetch` that answers `/props` (what it serves) and `/v1/chat/completions`; the in-process
 * model is replaced where it would be loaded, so a test that starts it by mistake fails.
 */
import { describe, it, expect, beforeEach, afterEach, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore, expandQueryCacheKey, type Store } from "../../src/store.ts";
import { LlamaCpp, sanitizeExpandedQueries, setDefaultLlamaCpp, type LlamaCppConfig } from "../../src/llm.ts";
import { deadlineAfter, duration, monoNow } from "../../src/clock.ts";

const Q = "solmarine cadence";
const ENV = ["CLAWMEM_LLM_PROVIDER_ID", "CLAWMEM_NO_LOCAL_MODELS"] as const;
const soon = () => deadlineAfter(monoNow(), duration(5_000));
const past = () => deadlineAfter(monoNow(), duration(0));

type Served = { model_path: string; chat_template: string; build_info: string };
const MODEL_A: Served = { model_path: "/models/a.gguf", chat_template: "tpl", build_info: "b1" };

/** The LLM server. `served: null` = no `/props`; `down` = refuses connections; `onChat` runs while a reply is generated. */
class Server {
  served: Served | null = MODEL_A;
  down = false;
  status = 200;
  reply = "lex: solmarine rhythm\nvec: cadence of the solmarine";
  /** Takes requests and never answers them. */
  hangs = false;
  hangsOnProps = true;
  onHang: (() => void) | null = null;
  /** Names its model but refuses to generate. */
  refusesChat = false;
  delayMs = 0;
  onChat: (() => void) | null = null;
  props = 0;
  chats: string[] = [];
  fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const isProps = String(url).endsWith("/props");
    if (isProps) this.props++; else this.chats.push(String(init?.body));
    if (this.hangs && !isProps) this.onHang?.();
    if (this.hangs && (!isProps || this.hangsOnProps)) return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    if (this.down) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    if (isProps) return this.served ? Response.json({ default_generation_settings: { n_ctx: 4096 }, ...this.served }) : new Response("no", { status: 404 });
    if (this.refusesChat) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    if (this.delayMs) await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, this.delayMs);
      init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); });
    });
    this.onChat?.();
    return this.status === 200 ? Response.json({ choices: [{ message: { content: this.reply } }] }) : new Response("no", { status: this.status });
  }) as unknown as typeof fetch;
}

describe("query expansion — one cache lane per backend", () => {
  let dir: string, store: Store, server: Server, local: { loads: number; reply: string | null };
  const saved: Record<string, string | undefined> = {};
  const realFetch = globalThis.fetch;

  /** An LLM as a new process would build it. Its in-process model answers `local.reply`, or fails the test when null. */
  function newLlm(config: Partial<LlamaCppConfig> = {}): LlamaCpp {
    const llm = new LlamaCpp({ remoteLlmUrl: "http://llm.test:1", ...config });
    const seams = llm as unknown as Record<string, unknown>;
    seams.expandInProcess = async () => {
      local.loads++;
      if (local.reply === null) throw new Error("the in-process model was started");
      return [{ type: "lex", text: local.reply }];
    };
    seams.ensureGenerateModel = async () => { throw new Error("the in-process model was loaded"); };
    setDefaultLlamaCpp(llm);
    return llm;
  }
  const rows = () => (store.db.prepare("SELECT hash FROM llm_cache ORDER BY hash").all() as { hash: string }[]).map(r => r.hash);
  /** The rows of `queries` as a caller without a deadline writes them: what the server says it serves, and the declared name. */
  const written = async (llm: LlamaCpp, ...queries: string[]) => {
    const [lane] = llm.expansionLanes();
    const names = [await lane!.namespace(), await lane!.namespace({ declared: true })];
    return queries.flatMap(q => names.map(n => expandQueryCacheKey(q, n))).sort();
  };
  const texts = (x: { query: string }[]) => x.map(e => e.query);

  beforeEach(() => {
    for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
    dir = mkdtempSync(join(tmpdir(), "clawmem-lanes-"));
    store = createStore(join(dir, "v.sqlite"));
    server = new Server();
    local = { loads: 0, reply: null };
    globalThis.fetch = server.fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    setSystemTime();
    setDefaultLlamaCpp(null);
    store.close();
    rmSync(dir, { recursive: true, force: true });
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  it("caches under the lane's namespace and reads it back without a generation or a model load", async () => {
    const llm = newLlm();
    const first = await store.expandQuery(Q);
    expect(texts(first)).toEqual(["solmarine rhythm", "cadence of the solmarine"]);
    expect(rows()).toEqual(await written(llm, Q));
    newLlm();
    expect(await store.expandQuery(Q)).toEqual(first);
    expect(server.chats.length).toBe(1);
    expect(local.loads).toBe(0);
  });

  it("an intent goes to the server and has rows of its own, apart from the bare query's and another intent's", async () => {
    const llm = newLlm();
    const asked = () => server.chats.map(c => JSON.parse(c).messages[0].content);
    const bare = `/no_think Expand this search query: ${Q}`;
    await store.expandQuery(Q);
    await store.expandQuery(Q, { intent: "tidal music" });
    await store.expandQuery(Q, { intent: "sea level" });
    expect(asked()).toEqual([bare, `${bare}\nQuery intent: tidal music`, `${bare}\nQuery intent: sea level`]);
    const [lane] = llm.expansionLanes();
    const names = [await lane!.namespace(), await lane!.namespace({ declared: true })];
    expect(rows()).toEqual([undefined, "tidal music", "sea level"].flatMap(i => names.map(n => expandQueryCacheKey(Q, n, i))).sort());
    for (const intent of [undefined, "", "tidal music", "sea level"]) await store.expandQuery(Q, { intent });
    expect(server.chats.length).toBe(3);
  });

  it("while the server is away, only an expansion made for the same intent stands in", async () => {
    newLlm();
    server.reply = "lex: music of tides\n";
    await store.expandQuery(Q, { intent: "tidal music" });
    server.down = true;
    newLlm();
    expect(texts(await store.expandQuery(Q, { intent: "tidal music" }))).toEqual(["music of tides"]);
    local.reply = "level of the sea";
    expect(texts(await store.expandQuery(Q, { intent: "sea level" }))).toEqual(["level of the sea"]);
    expect(texts(await store.expandQuery(Q))).toEqual(["level of the sea"]);
    expect(local.loads).toBe(2);
  });

  it("the key follows the query and the namespace", () => {
    expect(expandQueryCacheKey(Q, "a")).toBe(expandQueryCacheKey(Q, "a"));
    expect(expandQueryCacheKey(Q, "a")).not.toBe(expandQueryCacheKey(Q, "b"));
    expect(expandQueryCacheKey(Q, "a")).not.toBe(expandQueryCacheKey(Q, "a", "b"));
    expect(expandQueryCacheKey(Q, "a")).not.toBe(expandQueryCacheKey("other", "a"));
  });

  for (const field of ["model_path", "chat_template", "build_info"] as const) {
    it(`another ${field} behind the same URL starts a new namespace`, async () => {
      newLlm();
      await store.expandQuery(Q);
      server.served = { ...MODEL_A, [field]: "changed" };
      server.reply = "lex: from the new model";
      newLlm();
      expect(texts(await store.expandQuery(Q))).toEqual(["from the new model"]);
      expect(rows().length).toBe(3);         // one for each model, and the declared name's, which is the newest
      expect(texts(await store.expandQuery(Q, { deadline: soon() }))).toEqual(["from the new model"]);
    });
  }

  it("everything that decides which model answers, and how, starts a new namespace, with and without a deadline", async () => {
    const names = async () => {
      const seen: string[] = [];
      for (const make of [
        () => newLlm(),
        () => newLlm({ remoteLlmModel: "other" }),
        () => newLlm({ remoteLlmUrl: "http://llm.test:2" }),
        () => newLlm({ remoteLlmUrl: "http://llm.test:1/chat/completions" }),   // another path than …/v1/chat/completions
        () => newLlm({ remoteLlmApiKey: "account-one" }),
        () => newLlm({ remoteLlmApiKey: "account-two" }),
        () => newLlm({ remoteLlmReasoningEffort: "low" }),
        () => newLlm({ remoteLlmNoThink: false }),
        () => { process.env.CLAWMEM_LLM_PROVIDER_ID = "rev-2"; return newLlm(); },
      ]) {
        const llm = make();
        seen.push(await llm.expansionLanes()[0]!.namespace(), await llm.expansionLanes({ deadline: soon() })[0]!.namespace());
      }
      return seen;
    };
    const seen = await names();
    expect(new Set(seen).size).toBe(18);
    expect(seen.join()).not.toContain("account-");
    const one = (remoteLlmUrl: string) => newLlm({ remoteLlmUrl }).expansionLanes()[0]!.namespace();
    delete process.env.CLAWMEM_LLM_PROVIDER_ID;
    expect(await one("http://llm.test:1/v1/")).toBe(await one("http://llm.test:1"));   // the same address, written differently
  });

  it("CLAWMEM_LLM_PROVIDER_ID also separates the in-process model's expansions", async () => {
    const before = await newLlm({ remoteLlmUrl: undefined }).expansionLanes()[0]!.namespace();
    process.env.CLAWMEM_LLM_PROVIDER_ID = "rev-2";
    expect(await newLlm({ remoteLlmUrl: undefined }).expansionLanes()[0]!.namespace()).not.toBe(before);
  });

  it("reads what the server serves once per 10 minutes on hits, and again after each generation", async () => {
    newLlm();
    await store.expandQuery(Q);
    expect(server.props).toBe(2);          // before the lookup, and fresh before the write
    await store.expandQuery(Q);
    await store.expandQuery(Q);
    expect(server.props).toBe(2);
    await store.expandQuery("another question");
    expect(server.props).toBe(3);
    setSystemTime(new Date(Date.now() + 9 * 60_000));
    await store.expandQuery(Q);
    expect(server.props).toBe(3);
    setSystemTime(new Date(Date.now() + 2 * 60_000));
    server.served = { ...MODEL_A, model_path: "/models/b.gguf" };
    server.reply = "lex: from the new model";
    expect(texts(await store.expandQuery(Q))).toEqual(["from the new model"]);
    expect(server.chats.length).toBe(3);
  });

  it("lookups at the same time share one reading", async () => {
    const [lane] = newLlm().expansionLanes();
    const names = await Promise.all([lane!.namespace(), lane!.namespace(), lane!.namespace()]);
    expect(new Set(names).size).toBe(1);
    expect(server.props).toBe(1);
    // A fresh one does not take an answer from before it asked.
    const [other] = newLlm().expansionLanes();
    await Promise.all([other!.namespace(), other!.namespace({ fresh: true })]);
    expect(server.props).toBe(3);
  });

  it("a model changed during the generation: the expansion is returned, not written, and the next call uses the new name", async () => {
    newLlm();
    server.onChat = () => { server.served = { ...MODEL_A, model_path: "/models/b.gguf" }; };
    expect(texts(await store.expandQuery(Q))).toContain("solmarine rhythm");
    expect(rows()).toEqual([]);
    server.onChat = null;
    await store.expandQuery(Q);
    expect(rows().length).toBe(2);
    expect(server.chats.length).toBe(2);
  });

  it("a server that does not say what it serves is cached under its declared identity", async () => {
    server.served = null;
    newLlm();
    await store.expandQuery(Q);
    newLlm();
    await store.expandQuery(Q);
    expect(server.chats.length).toBe(1);
  });

  it("when the server stops saying what it serves, the newest expansion under these settings is used", async () => {
    server.served = null;
    newLlm();
    await store.expandQuery(Q);              // model A, unnamed
    server.served = MODEL_A;
    server.reply = "lex: from the new model";
    newLlm();
    await store.expandQuery(Q);              // the server names its model now
    server.down = true;
    newLlm();
    expect(texts(await store.expandQuery(Q))).toEqual(["from the new model"]);
    expect(texts(await store.expandQuery(Q, { deadline: soon() }))).toEqual(["from the new model"]);
    expect(rows().length).toBe(2);
  });

  it("a server that goes silent between the lookup and the write: not written", async () => {
    newLlm();
    server.onChat = () => { server.served = null; };
    await store.expandQuery(Q);
    expect(rows()).toEqual([]);
  });

  describe("the in-process fallback", () => {
    it("writes under its own name, never the server's, and is read back while the server stays away", async () => {
      server.down = true;
      local.reply = "from the in-process model";
      const llm = newLlm();
      expect(texts(await store.expandQuery(Q))).toEqual(["from the in-process model"]);
      const [, own] = llm.expansionLanes();
      expect(rows()).toEqual([expandQueryCacheKey(Q, await own!.namespace())]);
      // A new process, no cooldown yet: it tries the server, then finds the in-process expansion instead of making it again.
      newLlm();
      expect(texts(await store.expandQuery(Q))).toEqual(["from the in-process model"]);
      expect(local.loads).toBe(1);
      // The server is back: its own expansion, not the fallback's.
      server.down = false;
      newLlm();
      expect(texts(await store.expandQuery(Q))).toContain("solmarine rhythm");
      expect(rows().length).toBe(3);
    });

    it("a new process finds what the server wrote before, while the server is away, fails or hangs", async () => {
      newLlm();
      await store.expandQuery(Q);
      const limits = LlamaCpp as unknown as { EXPANSION_SPARE_MS: number; AUX_REQUEST_MAX_MS: number };
      const before = [limits.EXPANSION_SPARE_MS, limits.AUX_REQUEST_MAX_MS] as const;
      [limits.EXPANSION_SPARE_MS, limits.AUX_REQUEST_MAX_MS] = [50, 50];
      try {
        // The last one: another model is served and fails, so only the expansion under these settings is left.
        for (const trouble of [{ down: true }, { status: 500, served: null }, { hangs: true }, { status: 500, served: { ...MODEL_A, build_info: "b2" } }]) {
          Object.assign(server, { down: false, status: 200, served: MODEL_A, hangs: false }, trouble);
          newLlm();
          const asked = server.chats.length;
          expect(texts(await store.expandQuery(Q))).toContain("solmarine rhythm");
          expect(server.chats.length - asked).toBe("served" in trouble && trouble.served ? 1 : 0);
        }
      } finally { [limits.EXPANSION_SPARE_MS, limits.AUX_REQUEST_MAX_MS] = before; }
      expect(local.loads).toBe(0);
    });

    it("does not start while the server's own last expansion is at hand", async () => {
      newLlm();
      await store.expandQuery(Q);
      server.served = { ...MODEL_A, build_info: "b2" };
      server.refusesChat = true;
      local.reply = "from the in-process model";
      newLlm();
      expect(texts(await store.expandQuery(Q))).toContain("solmarine rhythm");
      expect(local.loads).toBe(0);
    });

    it("the short wait is only for a caller that has something else to use", async () => {
      const limits = LlamaCpp as unknown as { EXPANSION_SPARE_MS: number };
      const before = limits.EXPANSION_SPARE_MS;
      limits.EXPANSION_SPARE_MS = 30;
      server.delayMs = 150;
      try {
        newLlm();
        expect(texts(await store.expandQuery(Q))).toContain("solmarine rhythm");
      } finally { limits.EXPANSION_SPARE_MS = before; }
    });

    it("does not start when a request ran out of time, also when another call has just found the server away", async () => {
      local.reply = "from the in-process model";
      const limits = LlamaCpp as unknown as { EXPANSION_MAX_MS: number };
      const before = limits.EXPANSION_MAX_MS;
      const llm = newLlm();
      server.hangs = true;
      server.onHang = () => { (llm as unknown as { markRemoteLlmDown(): void }).markRemoteLlmDown(); };
      limits.EXPANSION_MAX_MS = 50;
      server.hangsOnProps = false;
      try {
        expect(texts(await store.expandQuery(Q))).toEqual([`Information about ${Q}`]);
      } finally { limits.EXPANSION_MAX_MS = before; }
      expect(local.loads).toBe(0);
      expect(rows()).toEqual([]);
    });

    it("a generation that outlasts the cooldown still writes under the in-process name only", async () => {
      server.down = true;
      const llm = newLlm();
      (llm as unknown as Record<string, unknown>).expandInProcess = async () => {
        setSystemTime(new Date(Date.now() + 5 * 60_000));   // the 60 s cooldown has passed
        server.down = false;
        return [{ type: "lex", text: "from the in-process model" }];
      };
      await store.expandQuery(Q);
      expect(rows()).toEqual([expandQueryCacheKey(Q, await llm.expansionLanes()[1]!.namespace())]);
    });

    it("in the cooldown the server's earlier expansions are still read, and the server is not asked", async () => {
      newLlm();
      await store.expandQuery(Q);
      server.down = true;
      local.reply = "from the in-process model";
      await store.expandQuery("starts the cooldown");
      const asked = server.props + server.chats.length;
      expect(texts(await store.expandQuery(Q))).toContain("solmarine rhythm");
      expect(server.props + server.chats.length).toBe(asked);
    });

    it("in the cooldown the server is not asked what it serves, also when nothing is known about it", async () => {
      const llm = newLlm();
      (llm as unknown as { markRemoteLlmDown(): void }).markRemoteLlmDown();
      const [lane] = llm.expansionLanes();
      expect(await lane!.namespace()).toBe(await lane!.namespace({ declared: true }));
      expect(server.props).toBe(0);
    });

    it("its cached expansion does not wait for a server that hangs or fails", async () => {
      server.down = true;
      local.reply = "from the in-process model";
      newLlm();
      await store.expandQuery(Q);
      server.down = false;
      server.status = 500;
      newLlm();
      expect(texts(await store.expandQuery(Q))).toEqual(["from the in-process model"]);
      server.hangs = true;
      const limits = LlamaCpp as unknown as { EXPANSION_SPARE_MS: number; AUX_REQUEST_MAX_MS: number };
      const before = [limits.EXPANSION_SPARE_MS, limits.AUX_REQUEST_MAX_MS] as const;
      [limits.EXPANSION_SPARE_MS, limits.AUX_REQUEST_MAX_MS] = [50, 50];
      try {
        newLlm();
        expect(texts(await store.expandQuery(Q))).toEqual(["from the in-process model"]);
      } finally { [limits.EXPANSION_SPARE_MS, limits.AUX_REQUEST_MAX_MS] = before; }
      expect(local.loads).toBe(1);
      expect(rows().length).toBe(1);
    });

    it("a server that hangs and nothing cached: the typed fallback after the limit, unwritten", async () => {
      server.hangs = true;
      const limits = LlamaCpp as unknown as { EXPANSION_MAX_MS: number; AUX_REQUEST_MAX_MS: number };
      const before = [limits.EXPANSION_MAX_MS, limits.AUX_REQUEST_MAX_MS] as const;
      [limits.EXPANSION_MAX_MS, limits.AUX_REQUEST_MAX_MS] = [50, 50];
      try {
        newLlm();
        expect(texts(await store.expandQuery(Q))).toEqual([`Information about ${Q}`]);
      } finally { [limits.EXPANSION_MAX_MS, limits.AUX_REQUEST_MAX_MS] = before; }
      expect(rows()).toEqual([]);
    });

    it("the model itself gets the query and the intent, and its keyword lines without a content word are dropped", async () => {
      const prompts: string[] = [];
      let reply = "lex: what is the\nlex: tidal rhythm\nvec: a rhythm of tides\n";
      const llm = new LlamaCpp({});
      Object.assign(llm, {
        ensureLlama: async () => ({ createGrammar: async () => ({}) }),
        ensureGenerateModel: async () => {},
        generateModel: { createContext: async () => ({ dispose: async () => {} }) },
        localChatSession: async () => ({ promptWithMeta: async (p: string) => { prompts.push(p); return { responseText: reply, stopReason: "eog" }; } }),
      });
      setDefaultLlamaCpp(llm);
      expect(await store.expandQuery(Q)).toEqual([{ type: "lex", query: "tidal rhythm" }, { type: "vec", query: "a rhythm of tides" }]);
      expect(rows().length).toBe(1);
      store.db.exec("DELETE FROM llm_cache");
      await store.expandQuery(Q, { intent: "tidal music" });
      expect(prompts[0]).toContain(`Original Query: ${Q}\n`);
      expect(prompts[0]).not.toContain("Query intent:");
      expect(prompts[1]).toContain(`Original Query: ${Q}\n\nQuery intent: tidal music\n`);
      reply = "nothing typed";
      expect(texts(await store.expandQuery("another question"))).toEqual(["Information about another question"]);
      expect(rows().length).toBe(1);
    });

    it("does not replace a server that answered: one HTTP error or an empty reply gives the typed fallback, unwritten", async () => {
      newLlm();
      server.status = 500;
      expect(texts(await store.expandQuery(Q))).toEqual([`Information about ${Q}`]);
      server.status = 200;
      server.reply = "";
      expect(texts(await store.expandQuery(Q))).toEqual([`Information about ${Q}`]);
      server.reply = "no typed line";
      expect(texts(await store.expandQuery(Q))).toEqual([`Information about ${Q}`]);
      expect(local.loads).toBe(0);
      expect(rows()).toEqual([]);
    });

    it("CLAWMEM_NO_LOCAL_MODELS=true: a server that is away gives the typed fallback, unwritten", async () => {
      process.env.CLAWMEM_NO_LOCAL_MODELS = "true";
      server.down = true;
      const llm = newLlm();
      expect(llm.expansionLanes().length).toBe(1);
      expect(texts(await store.expandQuery(Q))).toEqual([`Information about ${Q}`]);
      expect(rows()).toEqual([]);
    });
  });

  describe("a caller with a deadline", () => {
    it("never asks what the server serves: warm hit, warm miss, and the write under the declared name", async () => {
      const llm = newLlm();
      await store.expandQuery(Q, { deadline: soon() });
      expect(rows()).toEqual([expandQueryCacheKey(Q, await llm.expansionLanes({ deadline: soon() })[0]!.namespace())]);
      await store.expandQuery(Q, { deadline: soon() });
      expect(server.chats.length).toBe(1);
      expect(server.props).toBe(0);
    });

    it("reads what a caller without one has written", async () => {
      newLlm();
      await store.expandQuery(Q);
      newLlm();
      expect(texts(await store.expandQuery(Q, { deadline: soon() }))).toContain("solmarine rhythm");
      expect(server.chats.length).toBe(1);
    });

    it("reads an in-process expansion but never starts one", async () => {
      newLlm({ remoteLlmUrl: undefined });
      expect(texts(await store.expandQuery(Q, { deadline: soon() }))).toEqual([`Information about ${Q}`]);
      expect(local.loads).toBe(0);
      expect(rows()).toEqual([]);
      local.reply = "from the in-process model";
      await store.expandQuery(Q);
      expect(texts(await store.expandQuery(Q, { deadline: soon() }))).toEqual(["from the in-process model"]);
      expect(local.loads).toBe(1);
    });

    it("ends the request to a server that hangs", async () => {
      server.hangs = true;
      newLlm();
      const start = monoNow();
      expect(texts(await store.expandQuery(Q, { deadline: deadlineAfter(monoNow(), duration(100)) }))).toEqual([`Information about ${Q}`]);
      expect(monoNow() - start).toBeLessThan(5_000);
    });

    it("already passed: a cached row is served, otherwise the typed fallback; no request and no write", async () => {
      newLlm();
      expect(texts(await store.expandQuery(Q, { deadline: past() }))).toEqual([`Information about ${Q}`]);
      expect(server.chats.length + server.props).toBe(0);
      expect(rows()).toEqual([]);
      await store.expandQuery(Q, { deadline: soon() });
      expect(texts(await store.expandQuery(Q, { deadline: past() }))).toContain("solmarine rhythm");
      expect(server.chats.length).toBe(1);
    });

    it("holds for any LLM with lanes: no generation past it, and no write when it passes in the check before the write", async () => {
      let generations = 0;
      setDefaultLlamaCpp({ expansionLanes: () => [{
        namespace: async (o?: { fresh?: boolean }) => { if (o?.fresh) await Bun.sleep(60); return "injected"; },
        generate: async () => { generations++; return [{ type: "lex", text: "in time" }]; },
      }] } as never);
      expect(texts(await store.expandQuery(Q, { deadline: past() }))).toEqual([`Information about ${Q}`]);
      expect(generations).toBe(0);
      expect(texts(await store.expandQuery(Q, { deadline: deadlineAfter(monoNow(), duration(30)) }))).toEqual(["in time"]);
      expect(rows()).toEqual([]);
      await store.expandQuery(Q);
      expect(rows()).toEqual([expandQueryCacheKey(Q, "injected")]);
    });

    it("passing during the generation: returned, not written", async () => {
      const llm = newLlm();
      (llm as unknown as Record<string, unknown>).expandOnRemote = async () => {
        await Bun.sleep(60);
        return [{ type: "lex", text: "late" }];
      };
      expect(texts(await store.expandQuery(Q, { deadline: deadlineAfter(monoNow(), duration(30)) }))).toEqual(["late"]);
      expect(rows()).toEqual([]);
    });
  });

  it("a server that answers without content: the in-process expansion stands in, and only for the same intent", async () => {
    server.down = true;
    local.reply = "rhythm of the tides";
    newLlm();
    await store.expandQuery(Q);
    server.down = false;
    server.status = 500;
    newLlm();
    expect(texts(await store.expandQuery(Q))).toEqual(["rhythm of the tides"]);
    expect(texts(await store.expandQuery(Q, { intent: "tidal music" }))).toEqual([`Information about ${Q}`]);
    expect(local.loads).toBe(1);
  });

  it("an injected LLM without lanes is given the intent", async () => {
    const given: unknown[] = [];
    setDefaultLlamaCpp({ expandQuery: async (_q: string, o: unknown) => { given.push(o); return [{ type: "lex", text: "injected" }]; } } as never);
    await store.expandQuery(Q, { intent: "tidal music" });
    expect(given).toEqual([{ intent: "tidal music" }]);
  });

  it("an injected LLM without lanes is used and never cached", async () => {
    let calls = 0;
    setDefaultLlamaCpp({ expandQuery: async () => { calls++; return [{ type: "lex", text: "injected" }]; } } as never);
    expect(texts(await store.expandQuery(Q))).toEqual(["injected"]);
    expect(texts(await store.expandQuery(Q))).toEqual(["injected"]);
    expect(calls).toBe(2);
    expect(texts(await store.expandQuery(Q, { deadline: past() }))).toEqual([`Information about ${Q}`]);
    expect(calls).toBe(2);
    expect(rows()).toEqual([]);
  });

  describe("keyword lines without a content word", () => {
    const kept = (type: "lex" | "vec" | "hyde", text: string) => sanitizeExpandedQueries([{ type, text }]).length === 1;
    it("are dropped", () => {
      for (const t of ["what is the", "What are the", "how can i", "what is the?", "it", "who is it for"]) expect([t, kept("lex", t)]).toEqual([t, false]);
    });
    it("stay with one other word, and when the letters say it can be a name", () => {
      for (const t of ["what is the cadence", "rhythm", "Go", "go", "AI", "ai", "IT", "It", "C++", "42", "qt", "r", '"Go"', "The Who", "how does u", "что это", "什么是"]) {
        expect([t, kept("lex", t)]).toEqual([t, true]);
      }
    });
    it("stay as a vector text: only keyword search matches such a line with everything", () => {
      expect(kept("vec", "what is the")).toBe(true);
      expect(kept("hyde", "what is the")).toBe(true);
    });
    it("are not cached with the rest, and nothing but such lines is a failed expansion", async () => {
      newLlm();
      server.reply = "lex: what is the\nlex: solmarine rhythm\nvec: what is the";
      expect(await store.expandQuery(Q)).toEqual([{ type: "lex", query: "solmarine rhythm" }, { type: "vec", query: "what is the" }]);
      expect(rows().length).toBe(2);
      server.reply = "lex: what is the\nlex: how can i";
      expect(texts(await store.expandQuery("another question"))).toEqual(["Information about another question"]);
      expect(rows().length).toBe(2);
    });
  });

  it("the original query is never among the expansions, and a reply that is only the typed fallback is not cached", async () => {
    newLlm();
    server.reply = `lex: ${Q}\nvec: a rhythm of tides`;
    expect(texts(await store.expandQuery(Q))).toEqual(["a rhythm of tides"]);
    const other = "another question";
    const before = rows().length;
    server.reply = `lex: ${other}\nvec: ${other}\nhyde: Information about ${other}`;
    expect(texts(await store.expandQuery(other))).toEqual([`Information about ${other}`]);
    expect(rows().length).toBe(before);
    // Also when the query has no content word, so that its own keyword line is dropped.
    const bare = "what is the";
    server.reply = `lex: ${bare}\nvec: ${bare}\nhyde: Information about ${bare}`;
    await store.expandQuery(bare);
    expect(rows().length).toBe(before);
    server.reply = "vec: a useful line";
    expect(texts(await store.expandQuery(bare))).toEqual(["a useful line"]);
  });

  it("LlamaCpp.expandQuery: the typed fallback for a reply without content, and no keyword line when none is wanted", async () => {
    const llm = newLlm();
    server.reply = "";
    expect((await llm.expandQuery(Q)).map(q => q.type)).toEqual(["lex", "vec", "hyde"]);
    server.reply = "lex: tidal rhythm\nvec: a rhythm of tides";
    expect((await llm.expandQuery(Q, { includeLexical: false })).map(q => q.type)).toEqual(["vec"]);
    server.reply = "lex: tidal rhythm";
    expect((await llm.expandQuery(Q, { includeLexical: false })).map(q => q.type)).toEqual(["vec", "hyde"]);
  });

  it("without a server and with downloads blocked, the error that names the settings is not swallowed", async () => {
    process.env.CLAWMEM_NO_LOCAL_MODELS = "true";
    const llm = new LlamaCpp({});
    Object.assign(llm, { ensureLlama: async () => ({}) });
    setDefaultLlamaCpp(llm);
    await expect(store.expandQuery(Q)).rejects.toThrow("Local model download blocked");
  });

  it("a cached row that sanitizing would change is made again", async () => {
    const llm = newLlm();
    const key = expandQueryCacheKey(Q, await llm.expansionLanes()[0]!.namespace());
    for (const bad of ["not json", "[]", '[{"type":"lex","query":"a </think> b"}]', '[{"type":"odd","query":"x"}]', '[{"type":"lex","query":"what is the"},{"type":"lex","query":"x"}]', "[null]"]) {
      store.db.prepare("INSERT OR REPLACE INTO llm_cache (hash, result, created_at) VALUES (?, ?, ?)").run(key, bad, new Date().toISOString());
      expect(texts(await store.expandQuery(Q))).toContain("solmarine rhythm");
    }
  });
});
