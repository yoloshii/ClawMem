/**
 * 62.1 D3/D8: the judge split around Phase B, its pair memory and its deferral queue (design test 12).
 *
 * Baseline (8e2579a): every Stop re-judges the same decisions against the same old documents and applies each verdict
 * again (a contradiction erodes −0.25 per Stop until the floor); a verdict is applied to whatever the old document holds
 * at apply time, even when it was rewritten after the judge read it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createHash } from "crypto";
import { canonicalDocId, DEFAULT_EMBED_MODEL, type Store } from "../../src/store.ts";
import { createTestStore } from "../helpers/test-store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { decisionExtractor } from "../../src/hooks/decision-extractor.ts";
import { monoNow, deadlineAfter, duration } from "../../src/clock.ts";
import { human, assistant, writeTranscriptFile, appendEntries } from "./stop-fixtures.ts";

import { seedContent } from "../helpers/seed-content.ts";
let server: ReturnType<typeof Bun.serve>;
let hits = 0;
/** What the judge server answers: verdicts, or an HTTP status / a raw reply / a computed one when a test sets it. */
let answer: { status?: number; content?: string; reply?: () => string } = {};
let lastPrompt = "";
const VERDICT = [{ new_idx: 0, old_idx: 0, relation: "contradiction", confidence: 0.9, reasoning: "The new decision reverses the earlier runtime choice." }];
beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      hits++;
      lastPrompt = ((await req.json()) as { messages: { content: string }[] }).messages.at(-1)!.content;
      if (answer.status) return new Response("judge down", { status: answer.status });
      return Response.json({ choices: [{ message: { content: answer.reply?.() ?? answer.content ?? JSON.stringify(VERDICT) }, finish_reason: "stop" }], model: "test-judge" });
    },
  });
});
afterAll(() => server.stop(true));

const ENV = ["CLAWMEM_JUDGE_URL", "CLAWMEM_JUDGE_PROVIDER", "CLAWMEM_JUDGE_MODEL", "CLAWMEM_CAUSAL_WRITER"];
let saved: Record<string, string | undefined>;
const dirs: string[] = [];
beforeEach(() => {
  saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
  process.env.CLAWMEM_JUDGE_URL = `http://127.0.0.1:${server.port}`;
  process.env.CLAWMEM_JUDGE_PROVIDER = "openai";
  process.env.CLAWMEM_JUDGE_MODEL = "test-judge";
  delete process.env.CLAWMEM_CAUSAL_WRITER;
  hits = 0;
  answer = {};
  facts = ["The team adopted bun as the build runtime"];
  secondTitle = "";
  setDefaultLlamaCpp({
    generate: async (prompt: string) => {
      if (!prompt.includes("Extract observations:")) return { text: "", model: "fake", done: true };
      return {
        text: ["Adopt bun for the build", secondTitle].filter(Boolean).map(title => `<observation><type>decision</type><title>${title}</title><facts>${facts.map(f => `<fact>${f}</fact>`).join("")}</facts><narrative>Faster installs.</narrative></observation>`).join("\n"),
        model: "fake", done: true,
      };
    },
    embed: async () => ({ embedding: new Float32Array([1, 0, 0, 0]), model: DEFAULT_EMBED_MODEL }),
    rerank: async () => ({ results: [] }),
  } as any);
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  setDefaultLlamaCpp(null);
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(): string { const d = mkdtempSync(join(tmpdir(), "clawmem-621-judge-")); dirs.push(d); return d; }

/** The facts of the one decision the fake observer reports, and a second decision with the same facts when titled. */
let facts: string[] = [];
let secondTitle = "";

/** A prior-session decision the judge's vector search finds (every text embeds to one vector). */
function priorDecision(store: Store, path = "decisions/2026-08-01-othersess.md", body = "The team adopted node as the build runtime — prior decision record."): number {
  const hash = createHash("sha256").update(body).digest("hex");
  seedContent(store.db, hash, body, "2026-08-01T00:00:00.000Z");
  store.insertDocument("_clawmem", path, "Decisions 2026-08-01", hash, "2026-08-01T00:00:00.000Z", "2026-08-01T00:00:00.000Z");
  const id = store.findActiveDocument("_clawmem", path)!.id;
  store.db.prepare(`UPDATE documents SET content_type = 'decision', confidence = 0.8 WHERE id = ?`).run(id);
  (store as any).ensureVecTable(4);
  (store as any).insertEmbedding(hash, 0, 0, new Float32Array([1, 0, 0, 0]), DEFAULT_EMBED_MODEL, new Date().toISOString(), "full", undefined,
    canonicalDocId("_clawmem", path));
  return id;
}
const confidence = (store: Store, id: number) => (store.db.prepare(`SELECT confidence FROM documents WHERE id = ?`).get(id) as { confidence: number }).confidence;
const turn = (n: number, t: number) => [human(`question for turn ${n}`, t), assistant(`For turn ${n} we decided to adopt bun as the build runtime, replacing node.`, t + 5)];

describe("D3/D8 the judge applies a verdict once, to the content it judged (test 12)", () => {
  it("the same (fact, old content) judged again erodes once: pair memory skips the second call", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    const path = writeTranscriptFile(tmp(), "s.jsonl", turn(1, 100));
    await decisionExtractor(store, { sessionId: "sess0001-a", transcriptPath: path });
    expect(hits).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
    expect((store.db.prepare(`SELECT COUNT(*) AS n FROM judge_pair_verdicts`).get() as { n: number }).n).toBe(1);
    appendEntries(path, turn(2, 200));   // the observer re-emits the same decision fact
    await decisionExtractor(store, { sessionId: "sess0001-a", transcriptPath: path });
    expect(hits).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
  });

  it("an old document rewritten between Phase A and Phase B is deferred, then re-judged against its current content", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    const path = writeTranscriptFile(tmp(), "s.jsonl", turn(1, 100));
    const { runDecisionExtraction } = await import("../../src/stop-extract.ts");
    await runDecisionExtraction(store, {
      sessionId: "sess0001-a", transcriptPath: path,
      beforePhaseB: () => {
        const body = "The team adopted node as the build runtime — revised record with a new rationale.";
        const hash = createHash("sha256").update(body).digest("hex");
        seedContent(store.db, hash, body, new Date().toISOString());
        store.updateDocument(prior, "Decisions 2026-08-01", hash, new Date().toISOString());
      },
    });
    expect(confidence(store, prior)).toBeCloseTo(0.8, 6);   // nothing applied to content the judge never saw
    const q = store.db.prepare(`SELECT state, old_doc_id FROM judge_deferred`).all() as { state: string; old_doc_id: number }[];
    expect(q).toEqual([{ state: "queued", old_doc_id: prior }]);

    const { rejudgeDeferred } = await import("../../src/stop-judge.ts");
    const deadline = deadlineAfter(monoNow(), duration(30_000));
    expect(await rejudgeDeferred(store, deadline)).toBe(0);   // not due yet (backoff)
    store.db.prepare(`UPDATE judge_deferred SET next_retry_at = '2000-01-01T00:00:00.000Z'`).run();
    expect(await rejudgeDeferred(store, deadline)).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
    expect((store.db.prepare(`SELECT state FROM judge_deferred`).get() as { state: string }).state).toBe("done");
  });

  it("a deferred pair whose old document is no longer active becomes obsolete", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    store.db.prepare(
      `INSERT INTO judge_deferred (fact_fp, old_doc_id, fact_payload, session_id, queued_at, attempts, next_retry_at, state)
       VALUES ('fp', ?, '{"fact":"x","factDocId":null}', 's', '2026-09-30T00:00:00.000Z', 0, NULL, 'queued')`
    ).run(prior);
    store.archiveDocuments([prior]);
    const { rejudgeDeferred } = await import("../../src/stop-judge.ts");
    expect(await rejudgeDeferred(store, deadlineAfter(monoNow(), duration(30_000)))).toBe(1);
    expect((store.db.prepare(`SELECT state FROM judge_deferred`).get() as { state: string }).state).toBe("obsolete");
    expect(hits).toBe(0);
  });
});

type Retry = { state: string; attempts: number };
const retries = (store: Store) => store.db.prepare(`SELECT state, attempts FROM judge_retries ORDER BY id`).all() as Retry[];
const makeDue = (store: Store) => store.db.prepare(`UPDATE judge_retries SET next_retry_at = '2000-01-01T00:00:00.000Z' WHERE state = 'queued'`).run();
const outcomes = (store: Store) => (store.db.prepare(`SELECT outcome FROM judge_runs ORDER BY id`).all() as { outcome: string }[]).map(r => r.outcome);
const retry = async (store: Store, ms = 30_000, limit = 3) => {
  const { retryUnansweredCalls } = await import("../../src/stop-judge.ts");
  return retryUnansweredCalls(store, deadlineAfter(monoNow(), duration(ms)), { limit });
};
const stopOnce = async (store: Store, sessionId = "sess0001-a") => {
  await decisionExtractor(store, { sessionId, transcriptPath: writeTranscriptFile(tmp(), "s.jsonl", turn(1, 100)) });
};
const rewrite = (store: Store, id: number, body: string) => {
  const hash = createHash("sha256").update(body).digest("hex");
  seedContent(store.db, hash, body, new Date().toISOString());
  store.updateDocument(id, "Decisions 2026-08-01", hash, new Date().toISOString());
};
/** Index of the NEW or OLD item that holds `text` in the prompt the judge last received. */
const promptIndex = (kind: "NEW" | "OLD", text: string) =>
  Number(lastPrompt.split("\n").find(l => l.startsWith(`[${kind}-`) && l.includes(text))!.match(/^\[(?:NEW|OLD)-(\d+)\]/)![1]);

describe("a judge call without an answer is repeated, not dropped", () => {
  // Through v0.43.8 a timed-out or failed call was audited and forgotten: the decision was never compared.
  it("a failed call is queued with the batch; the repeat applies the verdict once and deletes its row", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    expect(hits).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
    expect(retries(store)).toEqual([{ state: "queued", attempts: 0 }]);
    expect(outcomes(store)).toEqual(["http"]);
    answer = {};
    expect(await retry(store)).toBe(0);   // not due yet
    makeDue(store);
    expect(await retry(store)).toBe(1);
    expect(hits).toBe(2);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
    expect(retries(store)).toEqual([]);
    // The verdict names the new observation, as it would have at the Stop.
    const ev = store.db.prepare(`SELECT new_ref, old_ref FROM judge_events WHERE action = 'eroded'`).get() as { new_ref: string; old_ref: string };
    const obs = store.db.prepare(`SELECT id FROM documents WHERE path LIKE 'observations/%' AND active = 1`).get() as { id: number };
    expect(ev).toEqual({ new_ref: `doc:${obs.id}`, old_ref: `doc:${prior}` });
  });

  for (const [name, content] of [
    ["an unreadable reply", "I could not decide."],
    ["an object where the verdict list belongs", '{"verdict": "none"}'],
    ["a wrapper cut before its end", `{"result": ${JSON.stringify(VERDICT)}`],
  ] as const) {
    it(`${name} is repeated like a failed call`, async () => {
      const store = createTestStore();
      const prior = priorDecision(store);
      answer = { content };
      await stopOnce(store);
      expect(outcomes(store)).toEqual(["parse_reject"]);
      expect(retries(store)).toEqual([{ state: "queued", attempts: 0 }]);
      expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
    });
  }

  it("a failed batch is repeated in ONE call, each verdict on its own pair", async () => {
    const store = createTestStore();
    const a = priorDecision(store);
    const b = priorDecision(store, "decisions/2026-08-02-othersess.md", "Release notes are written in English — prior decision record.");
    facts = ["The team adopted bun as the build runtime", "The nightly job moved to 02:00"];
    answer = { status: 503 };
    await stopOnce(store);
    expect(retries(store).length).toBe(1);
    makeDue(store);
    hits = 0;
    answer = { reply: () => JSON.stringify([{ ...VERDICT[0], new_idx: promptIndex("NEW", "nightly job"), old_idx: promptIndex("OLD", "Release notes") }]) };
    expect(await retry(store)).toBe(1);
    expect(hits).toBe(1);
    expect(confidence(store, a)).toBeCloseTo(0.8, 6);
    expect(confidence(store, b)).toBeCloseTo(0.55, 6);
    const { factFingerprint } = await import("../../src/stop-judge.ts");
    expect(store.db.prepare(`SELECT fact_fp, old_doc_id FROM judge_pair_verdicts`).all()).toEqual([{ fact_fp: factFingerprint(facts[1]!), old_doc_id: b }]);
  });

  it("a judge that never answers: a failed call ends the pass, and each call is given up after six repeats", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store, "sess0001-a");
    facts = ["The team moved the build to deno"];
    await stopOnce(store, "sess0002-b");
    makeDue(store);
    hits = 0;
    await retry(store);
    expect(hits).toBe(1);
    expect(retries(store).map(r => r.attempts)).toEqual([1, 0]);
    for (let i = 0; i < 20; i++) { makeDue(store); await retry(store); }
    expect(hits).toBe(12);
    expect(retries(store).map(r => r.state)).toEqual(["abandoned", "abandoned"]);
    expect(store.db.prepare(`SELECT DISTINCT payload FROM judge_retries`).all()).toEqual([{ payload: "{}" }]);
    expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
    const { stopPipelineHealth } = await import("../../src/stop-health.ts");
    const h = stopPipelineHealth(store.db);
    expect([h.judgeRetries.count, h.judgeAbandoned]).toEqual([0, 2]);
    // One given up over 30 days ago is not counted, and the next pass sweeps it.
    store.db.prepare(`UPDATE judge_retries SET next_retry_at = '2020-01-01T00:00:00.000Z' WHERE id = 1`).run();
    expect(stopPipelineHealth(store.db).judgeAbandoned).toBe(1);
    await retry(store);
    expect(retries(store).length).toBe(1);
  });

  it("the waits are 1 min, 5 min, 30 min, 2 h, 12 h and 12 h; waiting one out is not a stale queue", async () => {
    const store = createTestStore();
    priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    const { stopPipelineHealth, isStale } = await import("../../src/stop-health.ts");
    const wait = () => (Date.parse((store.db.prepare(`SELECT next_retry_at AS t FROM judge_retries`).get() as { t: string }).t) - Date.now()) / 60_000;
    const waits = [wait()];
    for (let i = 0; i < 5; i++) { makeDue(store); await retry(store); waits.push(wait()); }
    expect(waits.map(w => Math.round(w))).toEqual([1, 5, 30, 120, 720, 720]);
    store.db.prepare(`UPDATE judge_retries SET queued_at = '2020-01-01T00:00:00.000Z'`).run();
    expect(isStale(stopPipelineHealth(store.db).judgeRetries)).toBe(false);
    makeDue(store);
    expect(isStale(stopPipelineHealth(store.db).judgeRetries)).toBe(true);
  });

  it("too little time left spends neither a call nor an attempt", async () => {
    const store = createTestStore();
    priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    makeDue(store);
    hits = 0;
    expect(await retry(store, 11_000)).toBe(0);   // 2 s are kept for writing the result
    expect(hits).toBe(0);
    expect(retries(store)).toEqual([{ state: "queued", attempts: 0 }]);
  });

  it("time that runs out between the claim and the call gives the attempt back", async () => {
    const store = createTestStore();
    priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    makeDue(store);
    hits = 0;
    // Preparing the documents takes 200 ms; the pass starts with 100 ms above its minimum.
    const prepare = store.db.prepare;
    (store.db as any).prepare = function (sql: string, ...rest: unknown[]) {
      if (sql.includes("JOIN content c")) Bun.sleepSync(200);
      return (prepare as any).call(store.db, sql, ...rest);
    };
    try { expect(await retry(store, 12_100)).toBe(0); } finally { (store.db as any).prepare = prepare; }
    expect(hits).toBe(0);
    expect(retries(store)).toEqual([{ state: "queued", attempts: 0 }]);
    expect(await retry(store)).toBe(0);   // it went to the back of the queue
    expect(hits).toBe(0);
  });

  it("without a configured judge the calls wait", async () => {
    const store = createTestStore();
    priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    makeDue(store);
    for (const k of ENV) delete process.env[k];
    for (let i = 0; i < 8; i++) expect(await retry(store)).toBe(0);
    expect(retries(store)).toEqual([{ state: "queued", attempts: 0 }]);
    expect(outcomes(store)).toEqual(["http"]);
  });

  it("a document rewritten while the call waited is left alone: its content is newer than the fact", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    rewrite(store, prior, "The team went back to node: bun is no longer the build runtime.");
    answer = {};
    makeDue(store);
    hits = 0;
    expect(await retry(store)).toBe(1);
    expect(hits).toBe(0);
    expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
    expect(retries(store)).toEqual([]);
  });

  it("the same when it is rewritten DURING the repeated call, and nothing is deferred", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    makeDue(store);
    answer = { reply: () => { rewrite(store, prior, "The team went back to node: bun is no longer the build runtime."); return JSON.stringify(VERDICT); } };
    expect(await retry(store)).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
    expect(retries(store)).toEqual([]);
    expect(store.db.prepare(`SELECT COUNT(*) AS n FROM judge_deferred`).get()).toEqual({ n: 0 });
    expect(outcomes(store)).toEqual(["http", "ok"]);
  });

  it("a pair decided while the call waited is not asked again", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store, "sess0001-a");
    answer = {};
    await stopOnce(store, "sess0002-b");   // the same fact, judged in another session
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
    makeDue(store);
    hits = 0;
    expect(await retry(store)).toBe(1);
    expect(hits).toBe(0);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
    expect(retries(store)).toEqual([]);
  });

  it("two processes never make the same call; a claim whose owner died is taken over", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    makeDue(store);
    answer = {};
    hits = 0;
    expect((await Promise.all([retry(store), retry(store)])).reduce((a, b) => a + b)).toBe(1);
    expect(hits).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);

    const other = createTestStore();
    priorDecision(other);
    answer = { status: 500 };
    await stopOnce(other);
    other.db.prepare(`UPDATE judge_retries SET state = 'claimed', claim_token = 'dead', attempts = 1, lease_expires_at = '2999-01-01T00:00:00.000Z'`).run();
    answer = {};
    expect(await retry(other)).toBe(0);
    other.db.prepare(`UPDATE judge_retries SET lease_expires_at = '2000-01-01T00:00:00.000Z'`).run();
    expect(await retry(other)).toBe(1);
  });

  it("an owner that lost its claim writes nothing", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    makeDue(store);
    answer = { reply: () => { store.db.prepare(`UPDATE judge_retries SET claim_token = 'taken over'`).run(); return JSON.stringify(VERDICT); } };
    expect(await retry(store, 30_000, 1)).toBe(0);
    expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
    expect(retries(store).length).toBe(1);
  });
});

describe("the queue of unanswered calls", () => {
  it("a call that cannot be queued rolls its batch back: no fact is stored with its check lost", async () => {
    const store = createTestStore();
    priorDecision(store);
    store.db.exec(`CREATE TRIGGER no_queue BEFORE INSERT ON judge_retries BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`);
    answer = { status: 500 };
    const path = writeTranscriptFile(tmp(), "s.jsonl", turn(1, 100));
    await decisionExtractor(store, { sessionId: "sess0001-a", transcriptPath: path }).catch(() => {});
    expect(store.db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE path LIKE 'observations/%'`).get()).toEqual({ n: 0 });
    store.db.exec(`DROP TRIGGER no_queue`);
    await decisionExtractor(store, { sessionId: "sess0001-a", transcriptPath: path });
    expect(retries(store).length).toBe(1);
    expect(store.db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE path LIKE 'observations/%'`).get()).toEqual({ n: 1 });
  });

  for (const when of ["while the call waited", "during the repeat"] as const) it(`a fact two observations state lives as long as one of them (one retired ${when})`, async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    secondTitle = "Use bun everywhere";
    answer = { status: 500 };
    await stopOnce(store);
    const obs = (store.db.prepare(`SELECT id FROM documents WHERE path LIKE 'observations/%' ORDER BY id`).all() as { id: number }[]).map(r => r.id);
    expect(obs.length).toBe(2);
    const retire = () => store.db.prepare(`UPDATE documents SET active = 0 WHERE id = ?`).run(obs[0]!);
    if (when === "while the call waited") retire();
    answer = { reply: () => { if (when === "during the repeat") retire(); return JSON.stringify(VERDICT); } };
    makeDue(store);
    expect(await retry(store)).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
    expect((store.db.prepare(`SELECT new_ref FROM judge_events WHERE action = 'eroded'`).get() as { new_ref: string }).new_ref).toBe(`doc:${obs[1]}`);
  });

  it("a repeated observation is queued under the document that already holds it", async () => {
    const store = createTestStore();
    const path = writeTranscriptFile(tmp(), "s.jsonl", turn(1, 100));
    await decisionExtractor(store, { sessionId: "sess0001-a", transcriptPath: path });
    expect(hits).toBe(0);   // nothing older to compare with yet
    const prior = priorDecision(store);
    answer = { status: 500 };
    appendEntries(path, turn(2, 200));
    await decisionExtractor(store, { sessionId: "sess0001-a", transcriptPath: path });
    expect(retries(store).length).toBe(1);
    answer = {};
    makeDue(store);
    expect(await retry(store)).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
  });

  it("the same pair waiting in two calls takes effect once, and the second call is not made", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    const path = writeTranscriptFile(tmp(), "s.jsonl", turn(1, 100));
    await decisionExtractor(store, { sessionId: "sess0001-a", transcriptPath: path });
    appendEntries(path, turn(2, 200));   // the observer reports the same decision again
    await decisionExtractor(store, { sessionId: "sess0001-a", transcriptPath: path });
    expect(retries(store).length).toBe(2);
    answer = {};
    makeDue(store);
    hits = 0;
    expect(await retry(store)).toBe(2);
    expect(hits).toBe(1);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
    expect(retries(store)).toEqual([]);
  });

  it("an older document invalidated while the call waited is left out", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    store.db.prepare(`UPDATE documents SET invalidated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`).run(prior);
    answer = {};
    makeDue(store);
    hits = 0;
    expect(await retry(store)).toBe(1);
    expect(hits).toBe(0);
    expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
  });

  it("a document the call could not identify is not changed, whatever stands at its path later", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    const { judgePhaseA, judgePhaseB } = await import("../../src/stop-judge.ts");
    const body = (store.db.prepare(`SELECT doc FROM content JOIN documents d ON d.hash = content.hash WHERE d.id = ?`).get(prior) as { doc: string }).doc;
    const candidate = { filepath: "clawmem://_clawmem/decisions/2026-08-01-othersess.md", displayPath: "_clawmem/decisions/2026-08-01-othersess.md", hash: "h", body } as any;
    store.db.prepare(`UPDATE documents SET active = 0 WHERE id = ?`).run(prior);
    const p = await judgePhaseA(store, facts, "sess0001-a", deadlineAfter(monoNow(), duration(30_000)), { candidates: [candidate] });
    store.db.prepare(`UPDATE documents SET active = 1 WHERE id = ?`).run(prior);
    store.db.transaction(() => judgePhaseB(store, p!, [null], "sess0001-a")).immediate();
    expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
  });

  for (const when of ["while the call waited", "during the repeat"] as const) {
    it(`a new observation retired ${when} drives no change`, async () => {
      const store = createTestStore();
      const prior = priorDecision(store);
      answer = { status: 500 };
      await stopOnce(store);
      const obs = (store.db.prepare(`SELECT id FROM documents WHERE path LIKE 'observations/%'`).get() as { id: number }).id;
      const retire = () => store.db.prepare(`UPDATE documents SET active = 0 WHERE id = ?`).run(obs);
      if (when === "while the call waited") retire();
      answer = { reply: () => { if (when === "during the repeat") retire(); return JSON.stringify(VERDICT); } };
      makeDue(store);
      hits = 0;
      expect(await retry(store)).toBe(1);
      expect(hits).toBe(when === "during the repeat" ? 1 : 0);
      expect(confidence(store, prior)).toBeCloseTo(0.8, 6);
    });
  }

  it("a last attempt lost with its process is given up without a seventh", async () => {
    const store = createTestStore();
    priorDecision(store);
    answer = { status: 500 };
    await stopOnce(store);
    store.db.prepare(`UPDATE judge_retries SET state = 'claimed', claim_token = 'dead', attempts = 6, lease_expires_at = '2000-01-01T00:00:00.000Z'`).run();
    hits = 0;
    expect(await retry(store)).toBe(0);
    expect(hits).toBe(0);
    expect(retries(store)).toEqual([{ state: "abandoned", attempts: 6 }]);
  });

  it("documents whose every pair is decided are left out of the repeat", async () => {
    const store = createTestStore();
    const a = priorDecision(store);
    priorDecision(store, "decisions/2026-08-02-othersess.md", "Release notes are written in English — prior decision record.");
    answer = { status: 500 };
    await stopOnce(store);
    const { factFingerprint } = await import("../../src/stop-judge.ts");
    const { JUDGE_PROMPT_VERSION } = await import("../../src/judge.ts");
    store.db.prepare(`INSERT INTO judge_pair_verdicts (fact_fp, old_doc_id, old_doc_hash, contract_version, verdict, decided_at) SELECT ?, id, hash, ?, 'same', '' FROM documents WHERE id = ?`)
      .run(factFingerprint(facts[0]!), JUDGE_PROMPT_VERSION, a);
    answer = { content: "[]" };
    makeDue(store);
    expect(await retry(store)).toBe(1);
    expect(lastPrompt).toContain("Release notes");
    expect(lastPrompt).not.toContain("adopted node");
  });
});

describe("what one answer may do", () => {
  it("a fact stated by two observations of one turn is judged once", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    secondTitle = "Use bun everywhere";
    answer = { content: JSON.stringify([0, 1].map(n => ({ ...VERDICT[0], new_idx: n }))) };
    await stopOnce(store);
    expect(store.db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE path LIKE 'observations/%'`).get()).toEqual({ n: 2 });
    expect(lastPrompt).toContain("[NEW-0]");
    expect(lastPrompt).not.toContain("[NEW-1]");
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
  });

  it("an index that is not a number is rejected and audited; the rest of the reply counts", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { content: JSON.stringify([{ ...VERDICT[0], new_idx: { toString: 0 } }, VERDICT[0]]) };
    await stopOnce(store);
    expect(confidence(store, prior)).toBeCloseTo(0.55, 6);
    expect((store.db.prepare(`SELECT entries_admitted AS a, entries_rejected AS r FROM judge_runs`).get())).toEqual({ a: 1, r: 1 });
  });

  it("a document that takes over the judged one's path during the call is not touched", async () => {
    const store = createTestStore();
    const prior = priorDecision(store);
    answer = { reply: () => {
      store.db.prepare(`UPDATE documents SET path = 'decisions/moved.md' WHERE id = ?`).run(prior);
      priorDecision(store);
      return JSON.stringify(VERDICT);
    } };
    await stopOnce(store);
    const taker = store.findActiveDocument("_clawmem", "decisions/2026-08-01-othersess.md")!.id;
    expect(taker).not.toBe(prior);
    expect(confidence(store, taker)).toBeCloseTo(0.8, 6);
    expect((store.db.prepare(`SELECT COUNT(*) AS n FROM judge_pair_verdicts`).get() as { n: number }).n).toBe(0);
  });

  it("an answer that finds nothing related is audited as ok", async () => {
    const store = createTestStore();
    priorDecision(store);
    answer = { content: "[]" };
    await stopOnce(store);
    expect(outcomes(store)).toEqual(["ok"]);
    expect(retries(store)).toEqual([]);
  });
});
