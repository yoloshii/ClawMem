/**
 * The deduction writer (v0.44.0): deductions on their own model setting.
 *
 * The stock 1.7B model mostly copies one note, and its validator cuts a stronger model's sentences short. A configured
 * writer gets its own prompt, no stock validator behind it and no fallback to the stock model; the deterministic checks
 * (sources, copies, foreign entities, duplicates) stay. The same notes are not sent twice.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestStore } from "../helpers/test-store.ts";
import { fakeBudgetLlm } from "../helpers/fake-budget-llm.ts";
import { generateDeductiveObservations, runConsolidationTick, startConsolidationWorker, stopConsolidationWorker } from "../../src/consolidation.ts";
import { runHeavyMaintenanceTick, startHeavyMaintenanceWorker } from "../../src/maintenance.ts";
import {
  DEDUCTION_PROMPT, DEFAULT_DEDUCTION_MODEL, citesNoteNumber, draftDeductions, excerptsShown, noteWriterCall, readWriterRecord, resolveDeductionWriter, shownNotes, writerWarning,
} from "../../src/deduction-writer.ts";
import { resolveJudge, type Judge } from "../../src/judge.ts";
import { HALF_LIVES, recencyScore } from "../../src/memory.ts";
import { normalizedContent } from "../../src/text-policy.ts";
import type { Store } from "../../src/store.ts";

const hasClaude = { which: () => "/usr/bin/claude" };
const P = "CLAWMEM_DEDUCTION_";

describe("the setting", () => {
  test.each([
    [{}, "stock"], [{ [P + "PROVIDER"]: "default", [P + "MODEL"]: "x" }, "stock"], [{ [P + "PROVIDER"]: " " }, "stock"],
    [{ [P + "PROVIDER"]: "off" }, "off"], [{ [P + "PROVIDER"]: "OFF", [P + "URL"]: "http://x" }, "off"],
    [{ [P + "PROVIDER"]: "claude-cli" }, "ready"], [{ [P + "PROVIDER"]: "anthropic", ANTHROPIC_API_KEY: "k" }, "ready"],
    [{ [P + "URL"]: "http://x", [P + "MODEL"]: "m" }, "ready"],
    // a judge's own setting does not configure the writer
    [{ CLAWMEM_JUDGE_PROVIDER: "claude-cli", CLAWMEM_JUDGE_MODEL: "m" }, "stock"],
  ] as [Record<string, string>, string][])("%p → %s", (env, status) => {
    expect(resolveDeductionWriter(env, hasClaude).status as string).toBe(status);
  });

  test.each([
    [{ [P + "PROVIDER"]: "haiku" }, "must be default | off | openai | anthropic | claude-cli"],
    [{ [P + "MODEL"]: "m" }, "CLAWMEM_DEDUCTION_MODEL set without CLAWMEM_DEDUCTION_PROVIDER"],
    [{ [P + "API_KEY"]: "k" }, "CLAWMEM_DEDUCTION_API_KEY set without"],
    [{ [P + "URL"]: "http://x" }, "requires CLAWMEM_DEDUCTION_MODEL"],
    [{ [P + "PROVIDER"]: "openai", [P + "MODEL"]: "m" }, "requires CLAWMEM_DEDUCTION_URL"],
    [{ [P + "PROVIDER"]: "anthropic" }, "requires CLAWMEM_DEDUCTION_API_KEY"],
    [{ [P + "URL"]: "gpu-host:8089", [P + "MODEL"]: "m" }, "CLAWMEM_DEDUCTION_URL is not an http(s) address"],
    [{ [P + "PROVIDER"]: "anthropic", [P + "API_KEY"]: "k", [P + "URL"]: "not a url" }, "CLAWMEM_DEDUCTION_URL is not an http(s) address"],
  ] as [Record<string, string>, string][])("%p is an error that names its own variables", (env, text) => {
    const r = resolveDeductionWriter(env, hasClaude);
    expect(r.status).toBe("invalid");
    expect((r as { error: string }).error).toContain(text);
    expect((r as { error: string }).error).not.toContain("JUDGE");
  });

  test("claude-cli without the CLI is an error", () => {
    expect(resolveDeductionWriter({ [P + "PROVIDER"]: "claude-cli" }, { which: () => null }).status).toBe("invalid");
  });

  test.each([["claude-cli", undefined, DEFAULT_DEDUCTION_MODEL], ["anthropic", undefined, DEFAULT_DEDUCTION_MODEL], ["claude-cli", "claude-sonnet-5-6", "claude-sonnet-5-6"]])(
    "%s with model %p uses %s", (provider, model, used) => {
      const r = resolveDeductionWriter({ [P + "PROVIDER"]: provider, [P + "MODEL"]: model, [P + "API_KEY"]: "k" }, hasClaude);
      expect((r as { judge: Judge }).judge.descriptor.model).toBe(used);
    });
});

describe("what the writer is shown and may answer", () => {
  const note = (over: object = {}) => ({ date: "2026-01-02T03:04", type: "decision", title: "T", facts: ["f1", "f2"], narrative: "One. Two.", ...over });

  test("a cut never splits a character, and lines and CJK sentences count as sentences", () => {
    const [n] = shownNotes([note({ facts: ["x".repeat(599) + "😀 and more"], narrative: "甲".repeat(390) + "。" + "乙".repeat(20) + "。" })]);
    expect([n!.facts, n!.narrative]).toEqual([["x".repeat(599)], "甲".repeat(390) + "。"]);
    expect(excerptsShown({ ...n!, facts: [], narrative: "一つ目。二つ目。\nthird line\nfourth" })).toContain("一つ目。二つ目。");
    expect(excerptsShown({ ...n!, facts: ["a", "b", "c"], narrative: "one\ntwo\nthree" })).toEqual(["a", "a b", "a b c", "b", "b c", "c", "one", "one\ntwo", "one\ntwo\nthree", "two", "two\nthree", "three"]);
  });

  test("whole facts and sentences up to the limit, numbered from 1; a first part over the limit is cut", () => {
    const long = "x".repeat(390) + ".";
    const [a, b] = shownNotes([
      note({ facts: ["a".repeat(500), "b".repeat(200), "c"], narrative: `${long} ${long}` }), note({ facts: ["d".repeat(900)] }),
    ]) as [any, any];
    expect([a.n, a.facts, a.narrative]).toEqual([1, ["a".repeat(500)], long]);
    expect([b.n, b.facts, b.narrative]).toEqual([2, ["d".repeat(600)], "One. Two."]);
  });

  test.each([
    ["The blocker in Observation 7 is gone", true], ["as notes 2 and 3 say", true], ["see note #12", true], ["observation [4] says", true],
    ["It fails again (notes: 1 and 2).", true], ["Note # 2 says so", true], ["notes (1) and (2) agree", true], ["It fails on restart (sources: 1 and 2).", true], ["It must return [1, 2].", false], ["It fails again (source 3)", true], ["Source: 4", true],
    ["Build with javac -source 8 for the shared library", false], ["Release note 1.2 names it", false], ["Mirror the source 10.0.0.2 first", false],
    ["Observation 2024 was a good year", false], ["note 0 is empty", false], ["the notes API returns 7 rows", false], ["Port 7 is open", false],
  ])("%p points to a note by number: %p", (text, expected) => {
    expect(citesNoteNumber(text, 20)).toBe(expected);
  });

  const judgeOf = (answer: any, seen: any[] = []): Judge => ({ descriptor: {} as any, judge: async (req, opts) => { seen.push({ req, opts }); return answer; } });
  const two = shownNotes([note(), note({ title: "SECRET-NOTE" })]);
  const good = { conclusion: "c", premises: ["p"], source_indices: [1, 2] };
  const ok = (text: string, truncated = false) => ({ ok: true, text, model: "m", truncated });

  test("the notes travel in the user payload only, inside fresh markers", async () => {
    const seen: any[] = [];
    for (let i = 0; i < 2; i++) await draftDeductions(judgeOf(ok("[]"), seen), two);
    const [{ req, opts }, second] = seen;
    expect(req.system).toBe(DEDUCTION_PROMPT);
    const [, , body] = req.user.match(/^<<DATA-([0-9a-f]{32})>>\n([\s\S]*)\n<<END-DATA-\1>>/)!;
    expect(JSON.parse(body)).toEqual(two);
    expect(second.req.user).not.toBe(req.user);
    expect([opts.timeoutMs, opts.maxTokens, opts.effort]).toEqual([120_000, 8192, "low"]);
  });

  test.each([
    ["a cut reply", ok('[{"conclusion":"c"}]', true)], ["a reply that stops inside the array", ok('[{"conclusion":"c"},{"conc')],
    ["prose", ok("Nothing qualifies.")], ["an object", ok('{"conclusion":"c"}')],
    ["an array inside prose", ok("Nothing qualifies, so: []")], ["an array and the start of another", ok(JSON.stringify([good]) + '\n[{"conclusion"')], ["no text at all", { ok: true, text: [{ type: "text" }], model: "m", truncated: false }],
    ["a number for a draft", ok("[123]")], ["one good and one empty draft", ok(JSON.stringify([good, null]))],
    ["premises that are no list", ok(JSON.stringify([{ ...good, premises: "p" }]))], ["a premise that is no text", ok(JSON.stringify([{ ...good, premises: [1] }]))],
    ["a source that was not shown", ok(JSON.stringify([{ ...good, source_indices: [1, 2, 3] }]))], ["source 0", ok(JSON.stringify([{ ...good, source_indices: [0, 1] }]))],
    ["no sources", ok(JSON.stringify([{ conclusion: "c", premises: [] }]))], ["a failed call", { ok: false, reason: "timeout", detail: "d" }],
  ])("%s is no answer", async (_name, answer) => {
    expect((await draftDeductions(judgeOf(answer), two)).ok).toBe(false);
  });

  test("a fenced array is an answer, and three drafts are the maximum", async () => {
    const r = await draftDeductions(judgeOf(ok("```json\n" + JSON.stringify([good, good, good, good]) + "\n```")), two);
    expect(r).toEqual({ ok: true, drafts: [good, good, good] });
  });

  test("a stop signal ends the running call and keeps a new one from starting", async () => {
    let calls = 0;
    const judge: Judge = { descriptor: {} as any, judge: (_r, o) => new Promise(res => { calls++; o!.signal!.addEventListener("abort", () => res({ ok: false, reason: "aborted", detail: "stopped" })); }) };
    const stop = new AbortController();
    const call = draftDeductions(judge, two, stop.signal);
    stop.abort();
    expect(await call).toEqual({ ok: false, detail: "aborted: stopped" });
    expect(await draftDeductions(judge, two, stop.signal)).toEqual({ ok: false, detail: "the worker is stopping" });
    expect(calls).toBe(1);
  });
});

describe("the pass with a configured writer", () => {
  let store: Store;
  let server: ReturnType<typeof Bun.serve>;
  let requests: any[];
  let reply: (n: number) => Response | Promise<Response>;
  const KEYS = ["PROVIDER", "URL", "MODEL", "API_KEY"].map(k => P + k);
  const saved = KEYS.map(k => process.env[k]);
  const anthropic = (value: unknown, stop_reason = "end_turn") =>
    Response.json({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], stop_reason, model: "m" });
  const draft = (over: object = {}) => ({
    conclusion: "The nightly export fails whenever the billing service restarts, because both share one database lock.",
    premises: ["The export needs the lock", "The restart takes the lock"], source_indices: [1, 2], ...over,
  });

  const add = (path: string, title: string, facts: string[], written: string) => {
    const now = new Date().toISOString();
    const { body, hash } = normalizedContent(`# ${title}\n${path}`);
    store.insertContent(hash, body, now);
    store.db.prepare(
      `INSERT INTO documents (collection, path, title, hash, created_at, modified_at, authored_at, active, content_type, observation_type, facts, narrative)
       VALUES ('test', ?, ?, ?, ?, ?, ?, 1, 'decision', 'decision', ?, 'Some context.')`,
    ).run(path, title, hash, now, now, written, JSON.stringify(facts));
  };
  const stock = () => fakeBudgetLlm({ nCtx: 16384, reply: () => '{"accepted": true, "conclusion": "cut short", "premises": []}' });
  const run = async (llm = stock()) => ({ stats: await generateDeductiveObservations(store, llm.llm as any), stockCalls: llm.calls.length });
  const stored = () => store.db.prepare(`SELECT narrative, source_doc_ids FROM documents WHERE content_type = 'deductive' ORDER BY id`).all() as { narrative: string; source_doc_ids: string }[];

  beforeEach(() => {
    store = createTestStore();
    add("early.md", "Nightly export locks the ledger", ["The export needs the ledger lock"], "2026-01-04T10:00:00.000Z");
    Bun.sleepSync(2);   // filed later, so it is selected first
    add("late.md", "Billing restarts take the ledger lock", ["Restarting billing holds the ledger lock for 40 s"], "2026-01-05T10:00:00.000Z");
    requests = [];
    reply = () => anthropic([draft()]);
    server = Bun.serve({ port: 0, fetch: async (r) => { requests.push(await r.json()); return reply(requests.length); } });
    for (const [k, v] of Object.entries({ PROVIDER: "anthropic", URL: `http://127.0.0.1:${server.port}`, API_KEY: "k" })) process.env[P + k] = v;
  });
  afterEach(async () => {
    await server.stop(true);
    KEYS.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  });

  test("its text is stored as written, with its sources, and the stock model is not asked", async () => {
    const { stats, stockCalls } = await run();
    expect([stats.considered, stats.drafted, stats.accepted, stats.created, stats.validatorFallbackAccepts, stockCalls]).toEqual([2, 1, 1, 1, 0, 0]);
    expect(stored().map(d => d.narrative)).toEqual([draft().conclusion]);
    expect([requests[0].model, requests[0].max_tokens]).toEqual([DEFAULT_DEDUCTION_MODEL, 8192]);
  });

  test("the notes go oldest first by the time they were written, and the numbers mean that order", async () => {
    // filed early, late, third; written early, third, late; selected newest filing first
    Bun.sleepSync(2);
    add("third.md", "Ledger moved to its own host", ["The ledger runs on its own host"], "2026-01-04T12:00:00.000Z");
    reply = () => anthropic([draft({ source_indices: [3, 1, 1] })]);
    await run();
    const shown = JSON.parse(requests[0].messages[0].content.split("\n").slice(1, -3).join("\n"));
    expect(shown.map((n: any) => [n.n, n.date, n.title])).toEqual([
      [1, "2026-01-04T10:00", "Nightly export locks the ledger"], [2, "2026-01-04T12:00", "Ledger moved to its own host"], [3, "2026-01-05T10:00", "Billing restarts take the ledger lock"],
    ]);
    const id = (p: string) => (store.db.prepare(`SELECT id FROM documents WHERE path = ?`).get(p) as { id: number }).id;
    expect(JSON.parse(stored()[0]!.source_doc_ids)).toEqual([id("late.md"), id("early.md")]);
  });

  test.each([
    ["one source", { source_indices: [1, 1] }, "invalidIndexRejects"],
    ["a copy of one note", { conclusion: "Restarting billing holds the ledger lock for 40 s." }, "restatementRejects"],
    ["a note number", { conclusion: "The lock described in note 2 also stops the nightly export every time." }, "placeholderRejects"],
    ["the prompt's skeleton", { conclusion: "{{conclusion}}" }, "placeholderRejects"], ["too short", { conclusion: "Locks." }, "emptyRejects"],
  ])("the deterministic checks stay: %s", async (_name, over, counter) => {
    reply = () => anthropic([draft(over)]);
    const { stats } = await run();
    expect([stats.created, stats.rejected, (stats as any)[counter]]).toEqual([0, 1, 1]);
  });

  test("a premise that points to a note by its number is left out", async () => {
    reply = () => anthropic([draft({ premises: ["Note 1 says so", "The restart takes the lock"] })]);
    await run();
    expect((store.db.prepare(`SELECT facts FROM documents WHERE content_type = 'deductive'`).get() as { facts: string }).facts).toBe('["The restart takes the lock"]');
  });

  test("the same notes are sent once; a new note opens the batch again", async () => {
    reply = () => anthropic([]);
    await run();
    const again = await run();
    expect([requests.length, again.stats.considered, again.stats.nullCalls]).toEqual([1, 0, 0]);
    add("third.md", "Ledger moved to its own host", ["The ledger runs on its own host"], "2026-01-06T10:00:00.000Z");
    await run();
    expect(requests.length).toBe(2);
  });

  test("a batch is remembered per store", async () => {
    reply = () => anthropic([]);
    await run();
    store = createTestStore();
    add("late.md", "Billing restarts take the ledger lock", ["Restarting billing holds the ledger lock for 40 s"], "2026-01-05T10:00:00.000Z");
    add("early.md", "Nightly export locks the ledger", ["The export needs the ledger lock"], "2026-01-04T10:00:00.000Z");
    await run();
    expect(requests.length).toBe(2);
  });

  test.each([
    ["an error status", () => new Response("overloaded", { status: 529 })], ["a cut reply", () => anthropic([draft()], "max_tokens")], ["a refusal, whatever it says", () => anthropic([draft()], "refusal")],
    ["a full context window", () => anthropic([draft()], "model_context_window_exceeded")],
    ["a malformed draft beside a good one", () => anthropic([draft(), null])],
  ])("%s writes nothing, never falls back to the stock model, and is asked again", async (_name, bad) => {
    reply = (n) => (n === 1 ? bad() : anthropic([draft()]));
    const first = await run();
    expect([first.stats.created, first.stats.nullCalls, first.stockCalls]).toEqual([0, 1, 0]);
    expect((await run()).stats.created).toBe(1);
  });

  test("a copy of the excerpt the writer was shown is refused, though the note goes on", async () => {
    const shownPart = "The export of the monthly ledger stops at midnight whenever the billing service holds the shared lock for longer than its own patience allows. " +
      "Nobody notices this before morning, because the alert goes to a mailbox that the night team stopped reading after the last reorganisation of the support rota.";
    store.db.prepare(`UPDATE documents SET narrative = ? WHERE path = 'early.md'`).run(`${shownPart} ${"That was repaired in the next release by moving the lock. ".repeat(3)}`);
    reply = () => anthropic([draft({ conclusion: shownPart })]);
    const { stats } = await run();
    expect([stats.created, stats.restatementRejects]).toEqual([0, 1]);
  });

  test("an openai endpoint: the reply is used, and a filtered or refused one is no answer", async () => {
    for (const [k, v] of Object.entries({ PROVIDER: "openai", MODEL: "m" })) process.env[P + k] = v;
    const chat = (finish_reason: string, refusal: string | null) => Response.json({ choices: [{ message: { content: JSON.stringify([draft()]), refusal }, finish_reason }] });
    reply = (n) => (n === 1 ? chat("content_filter", null) : n === 2 ? chat("stop", "I cannot") : n === 3 ? chat("tool_calls", null) : n === 4 ? chat("error", null) : chat("eos", null));   // some servers have their own word for a finished reply
    for (let i = 0; i < 4; i++) expect((await run()).stats.nullCalls).toBe(1);
    expect((await run()).stats.created).toBe(1);
    expect(requests[0].max_tokens).toBe(8192);
  });

  test("two lanes that select the same notes at once send them once", async () => {
    let open = () => {};
    const gate = new Promise<void>(res => { open = res; });
    reply = async () => { await gate; return anthropic([draft()]); };
    const first = run();
    while (requests.length === 0) await new Promise(res => setTimeout(res, 5));
    const second = await run();
    open();
    expect([(await first).stats.created, second.stats.considered, requests.length]).toEqual([1, 0, 1]);
  });

  test("a deduction that could not be written is asked for again", async () => {
    store.db.exec(`CREATE TRIGGER no_deduction BEFORE INSERT ON documents WHEN NEW.collection = '_clawmem' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect((await run()).stats.created).toBe(0);
    store.db.exec(`DROP TRIGGER no_deduction`);
    expect([(await run()).stats.created, requests.length]).toEqual([1, 2]);
  });

  test.each(["active = 0", "hash = (SELECT hash FROM documents WHERE path = 'early.md')", "title = 'x'", "facts = '[]'", "narrative = 'x'", "content_type = 'handoff'", "observation_type = 'x'", "authored_at = '2020-01-01T00:00:00.000Z'"])(
    "a source with %p while the writer answers carries no deduction, and restored it can", async (change) => {
      const before = store.db.prepare(`SELECT hash, title, facts, narrative, content_type, observation_type, authored_at FROM documents WHERE path = 'late.md'`).get() as Record<string, string>;
      reply = (n) => { if (n === 1) store.db.prepare(`UPDATE documents SET ${change} WHERE path = 'late.md'`).run(); return anthropic([draft()]); };
      expect((await run()).stats.created).toBe(0);
      store.db.prepare(`UPDATE documents SET active = 1, hash = ?, title = ?, facts = ?, narrative = ?, content_type = ?, observation_type = ?, authored_at = ? WHERE path = 'late.md'`)
        .run(before.hash!, before.title!, before.facts!, before.narrative!, before.content_type!, before.observation_type!, before.authored_at!);
      expect((await run()).stats.created).toBe(1);
    });

  test("two facts of one note in a row are a copy of it", async () => {
    store.db.prepare(`UPDATE documents SET facts = ? WHERE path = 'late.md'`).run(JSON.stringify(["Something else entirely", "Restarting billing holds the ledger lock for 40 s.", "The lock is shared with the export."]));
    reply = () => anthropic([draft({ conclusion: "Restarting billing holds the ledger lock for 40 s. The lock is shared with the export." })]);
    expect((await run()).stats.restatementRejects).toBe(1);
  });

  test("a pass that throws after the answer lets the notes be sent again", async () => {
    reply = (n) => { if (n === 1) store.db.exec(`ALTER TABLE documents RENAME COLUMN source_doc_ids TO sources_away`); return anthropic([draft()]); };
    await expect(run()).rejects.toThrow("source_doc_ids");
    store.db.exec(`ALTER TABLE documents RENAME COLUMN sources_away TO source_doc_ids`);
    expect([(await run()).stats.created, requests.length]).toEqual([1, 2]);
  });

  test.each(["light", "heavy"])("stopping the %s worker ends its call, also when its host passed a signal of its own", async (lane) => {
    const real = globalThis.setInterval;
    let tick: () => Promise<void> = async () => {};
    (globalThis as any).setInterval = (fn: () => Promise<void>) => { tick = fn; return { unref() {} }; };
    const signal = new AbortController().signal;
    let stop: () => Promise<void>;
    try {
      if (lane === "light") { startConsolidationWorker(store, stock().llm as any, 60_000, { workerName: "writer-light", signal }); stop = stopConsolidationWorker; }
      else stop = startHeavyMaintenanceWorker(store, stock().llm as any, { workerName: "writer-heavy", signal });
    } finally { globalThis.setInterval = real; }
    reply = () => new Promise(res => setTimeout(() => res(anthropic([draft()])), 1_500));
    const ticks = (async () => { for (let i = 0; i < 3 && requests.length === 0; i++) await tick(); })();
    while (requests.length === 0) await Bun.sleep(5);
    const t0 = performance.now();
    await stop();
    await ticks;
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(stored().length).toBe(0);
  });

  test("both lanes hand on their worker's stop signal", async () => {
    const stopped = AbortSignal.abort();
    for (let i = 0; i < 3; i++) await runConsolidationTick(store, stock().llm as any, { workerName: "writer-stop", signal: stopped });
    await runHeavyMaintenanceTick(store, stock().llm as any, { workerName: "writer-stop-heavy", signal: stopped });
    expect([requests.length, readWriterRecord(store.db)]).toEqual([0, null]);   // a stop is no failure of the writer
  });

  test("calls without an answer are on record for the doctor until one is answered", async () => {
    reply = (n) => (n < 3 ? new Response("limit: Nightly export locks the ledger", { status: 429 }) : anthropic([]));
    await run();
    const since = readWriterRecord(store.db)!.since;
    await Bun.sleep(5);
    await run();
    expect(readWriterRecord(store.db)).toMatchObject({ model: `anthropic/${DEFAULT_DEDUCTION_MODEL}`, failures: 2, since });
    expect(readWriterRecord(store.db)!.detail).toBe("http, HTTP 429");   // and not the server's text, which can repeat the notes
    noteWriterCall(store.db, "other/model", "x");
    expect(readWriterRecord(store.db)!.failures).toBe(1);
    await run();
    expect(readWriterRecord(store.db)).toBeNull();
  });

  test.each([["off", "deductions_off"], ["nonsense", "writer_misconfigured"]])("%s: no model is asked, and the heavy lane's journal says why", async (provider, reason) => {
    process.env[P + "PROVIDER"] = provider;
    const { stats, stockCalls } = await run();
    expect([stats.skipped as string, stats.considered, stockCalls, requests.length]).toEqual([reason, 0, 0, 0]);
    const row = (await runHeavyMaintenanceTick(store, stock().llm as any, { workerName: "writer-test" })).find(r => r.phase === "deductive")!;
    expect([row.status as string, row.reason]).toEqual(["skipped", reason]);
  });

  test("without the setting the stock model drafts and validates as before", async () => {
    KEYS.forEach(k => { delete process.env[k]; });
    const llm = fakeBudgetLlm({ nCtx: 16384, reply: (p) => (p.startsWith("You are analyzing recent observations") ? JSON.stringify([draft()]) : '{"accepted": true, "conclusion": "", "premises": []}') });
    const { stats, stockCalls } = await run(llm);
    expect([stats.created, stockCalls, requests.length, stats.skipped]).toEqual([1, 2, 0, undefined]);
  });
});

describe("the claude -p route", () => {
  test("effort is passed on, and a character split over two chunks survives", async () => {
    const dir = mkdtempSync(join(tmpdir(), "writer-cli-"));
    const path = process.env.PATH;
    try {
      writeFileSync(join(dir, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\ncat > /dev/null\nprintf '[{"conclusion":"caf\\303'\nsleep 0.2\nprintf '\\251","premises":[],"source_indices":[1]}]'\n`);
      chmodSync(join(dir, "claude"), 0o755);
      process.env.PATH = `${dir}:${path}`;
      const r = resolveDeductionWriter({ [P + "PROVIDER"]: "claude-cli" });
      const sent = shownNotes([{ date: "d", type: "decision", title: "payload", facts: [], narrative: "" }]);
      expect(await draftDeductions((r as { judge: Judge }).judge, sent)).toEqual({ ok: true, drafts: [{ conclusion: "café", premises: [], source_indices: [1] }] });
      const args = readFileSync(join(dir, "args"), "utf8");
      expect(args).toContain("--effort\nlow\n");
      expect(args).not.toContain("payload");
      // the contradiction judge keeps its own call
      const j = resolveJudge({ CLAWMEM_JUDGE_PROVIDER: "claude-cli" });
      await (j as { judge: Judge }).judge.judge({ system: "s", user: "u" });
      expect(readFileSync(join(dir, "args"), "utf8")).not.toContain("--effort");
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("a claude that exits before it reads its input is a failed call, not a crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "writer-exit-"));
  const path = process.env.PATH;
  const uncaught: unknown[] = [];
  const note = (e: unknown) => { uncaught.push(e); };
  process.on("uncaughtException", note);
  try {
    writeFileSync(join(dir, "claude"), "#!/bin/sh\necho 'not logged in' >&2\nexit 1\n");
    chmodSync(join(dir, "claude"), 0o755);
    process.env.PATH = `${dir}:${path}`;
    const { judge } = resolveJudge({ CLAWMEM_JUDGE_PROVIDER: "claude-cli" }) as { judge: Judge };
    for (let i = 0; i < 10; i++) {
      const r = await judge.judge({ system: "s", user: "x".repeat(300_000) });   // more than the pipe holds
      expect(r).toMatchObject({ ok: false, detail: "claude -p exit 1: not logged in\n" });
    }
    await Bun.sleep(50);
    expect(uncaught).toEqual([]);
  } finally {
    process.off("uncaughtException", note);
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);

test("the doctor warns from three failed calls on, for a week after the last", () => {
  const r = { model: "claude-cli/m", failures: 3, since: "2026-01-01T00:00:00.000Z", last: "2026-01-02T00:00:00.000Z", detail: "timeout" };
  const day = 24 * 3_600_000, last = Date.parse(r.last);
  expect(writerWarning(r, last + 6 * day)).toContain("last 3 calls to claude-cli/m brought no answer (timeout)");
  expect([writerWarning(null, last), writerWarning({ ...r, failures: 2 }, last), writerWarning(r, last + 7 * day)]).toEqual([null, null, null]);
});

test("a longer limit reaches the claude -p call, and a hanging one ends at it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "writer-hang-"));
  const path = process.env.PATH;
  try {
    writeFileSync(join(dir, "claude"), "#!/bin/sh\nexec sleep 30\n");
    chmodSync(join(dir, "claude"), 0o755);
    process.env.PATH = `${dir}:${path}`;
    const { judge } = resolveJudge({ CLAWMEM_JUDGE_PROVIDER: "claude-cli" }) as { judge: Judge };
    const r = await judge.judge({ system: "s", user: "u" }, { timeoutMs: 300 });
    expect([r.ok, (r as { detail: string }).detail]).toEqual([false, "claude -p exceeded 300ms"]);
  } finally {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

test("a deduction fades: half of its recency after 90 days", () => {
  expect(HALF_LIVES.deductive).toBe(90);
  const now = new Date("2026-06-01T00:00:00Z");
  expect(recencyScore(new Date("2026-03-03T00:00:00Z"), "deductive", now)).toBeCloseTo(0.5, 2);
});
