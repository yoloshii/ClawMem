/**
 * The consolidation worker stores what the observations say, not what its prompt or one observation says.
 *
 * Through v0.43.9 the pattern prompt held a real-looking example value, and the stock 1.7B model answered with it: the
 * echo became a stored pattern, every later echo was judged against it and merged into it, and the observations it
 * was credited with were never offered to the pass again. A second deduction drawn from the same sources on one day
 * had the path of the first, and its insert failed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createTestStore } from "../helpers/test-store.ts";
import { fakeBudgetLlm, type FakeReply } from "../helpers/fake-budget-llm.ts";
import {
  consolidateObservations, generateDeductiveObservations, mergeIntoExistingConsolidation, runConsolidation,
} from "../../src/consolidation.ts";
import { parseHeavyLaneConfigFromEnv, runHeavyMaintenanceTick, startHeavyMaintenanceWorker } from "../../src/maintenance.ts";
import { isOldPatternEcho } from "../../src/schema-placeholder.ts";
import { isNearCopy } from "../../src/text-similarity.ts";
import { normalizedContent } from "../../src/text-policy.ts";
import type { Store } from "../../src/store.ts";

const JUDGE_ENV = ["CLAWMEM_JUDGE_URL", "CLAWMEM_JUDGE_MODEL", "CLAWMEM_JUDGE_PROVIDER", "CLAWMEM_MERGE_GUARD_DRY_RUN"];
const saved: Record<string, string | undefined> = {};
let store: Store;
beforeEach(() => {
  for (const k of JUDGE_ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  store = createTestStore();
});
afterEach(() => {
  for (const k of JUDGE_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

type Seed = { title: string; type?: string; facts?: string[] | string; narrative?: string };
function seed({ title, type = "observation", facts = [`${title}, in full`], narrative = "" }: Seed): number {
  const now = new Date().toISOString();
  const path = `${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}-${Math.random().toString(36).slice(2, 8)}.md`;
  const { body, hash } = normalizedContent(`# ${title}\n${path}`);
  store.insertContent(hash, body, now);
  store.db.prepare(
    `INSERT INTO documents (collection, path, title, hash, created_at, modified_at, active, content_type, observation_type, facts, narrative)
     VALUES ('test', ?, ?, ?, ?, ?, 1, ?, 'decision', ?, ?)`,
  ).run(path, title, hash, now, now, type, typeof facts === "string" ? facts : JSON.stringify(facts), narrative);
  return (store.db.prepare(`SELECT id FROM documents WHERE path = ?`).get(path) as { id: number }).id;
}
const isPatternPrompt = (p: string) => p.includes("identify recurring patterns");
const isDraftPrompt = (p: string) => p.includes("Find logical deductions");
/** The 1-based number under which a prompt shows a title. */
const numberOf = (prompt: string, title: string) => {
  const line = prompt.split("\n").find(l => /^\[?\d+/.test(l) && l.includes(`"${title}"`));
  if (!line) throw new Error(`not shown: ${title}`);
  return Number(line.match(/\d+/)![0]);
};
type Pattern = { observation: string; from: string[] };
async function consolidate(patterns: Pattern[]) {
  const fake = fakeBudgetLlm({
    nCtx: 16384,
    reply: (p): FakeReply => JSON.stringify(!isPatternPrompt(p) ? [] : patterns.map(x => ({
      observation: x.observation, proof_count: x.from.length, source_indices: x.from.map(t => numberOf(p, t)),
    }))),
  });
  await consolidateObservations(store, fake.llm as any);
  return fake.calls.filter(c => isPatternPrompt(c.prompt));
}
const patterns = () => store.db.prepare(`SELECT id, observation, proof_count, status FROM consolidated_observations ORDER BY id`).all() as
  { id: number; observation: string; proof_count: number; status: string }[];
const judgeRuns = () => (store.db.prepare(`SELECT COUNT(*) AS n FROM judge_runs`).get() as { n: number }).n;
const addPattern = (observation: string, sources: number[]) => Number(store.db.prepare(
  `INSERT INTO consolidated_observations (observation, proof_count, source_doc_ids, trend, status, collection) VALUES (?, ?, ?, 'NEW', 'active', 'test')`,
).run(observation, sources.length, JSON.stringify(sources)).lastInsertRowid);

const A = "Router restarts drop the open sessions";
const B = "Session loss after the nightly router update";
const C = "Watcher logs show a slow vector index load";
const REAL = "Open sessions are lost whenever the router process is replaced";

describe("a pattern that repeats the prompt is not stored", () => {
  test.each([
    "Clear statement of the pattern", "clear statement of the pattern.", "Clear statement of the pattern in tests",
    "**Clear  statement of the pattern** in code.", "User works on code", "User frequently modifies X",
    "**Clear statement of the pattern**: in code", "{{pattern}}", "Pattern", "Pattern: {{pattern}} (sources: 1, 2)", "What recurs: {{ Pattern }}",
    "none", "Context: none", "1. Context: none [1, 2]", "Facts: []\n   Context: none", "Rules:",
    "Analyze these 2 session observations and identify recurring patterns or cross-session themes.",
    "Be specific: name the file, tool, component or behavior that recurs", "If nothing recurs, return [].",
    "Write a clear, actionable observation (1-2 sentences)", "patterns that two or more of the observations share",
  ])("%s", async (observation) => {
    seed({ title: A }); seed({ title: B });
    // a stored near-match, so an echo that got past the check would be merged or judged
    const stored = addPattern(`${observation}!`, [9001, 9002]);
    expect((await consolidate([{ observation, from: [A, B] }])).length).toBe(1);
    expect(patterns().map(p => [p.id, p.proof_count])).toEqual([[stored, 2]]);
    expect(judgeRuns()).toBe(0);
  });

  test("a real pattern in the same reply is stored", async () => {
    seed({ title: A }); seed({ title: B });
    await consolidate([{ observation: "Clear statement of the pattern", from: [A, B] }, { observation: REAL, from: [A, B] }]);
    expect(patterns().map(p => p.observation)).toEqual([REAL]);
  });

  test("statements that only share words with the prompt are kept", () => {
    for (const s of ["User works on code review tooling every day", "Clear statement of the patterns a reviewer checks is missing",
      "Clear statement of the pattern in each migration PR reduces review churn", "Clear statement of the pattern in code is missing",
      "User frequently modifies X++", "User frequently modifies `X_`", "User frequently modifies X*", "User frequently modifies X:", "Pattern matching in the parser is slow"]) {
      expect(isOldPatternEcho(s)).toBe(false);
    }
  });

  test("nor is a statement about a template variable", async () => {
    seed({ title: A }); seed({ title: B });
    const about = "The renderer expands {{pattern}} twice whenever a saved filter is opened again";
    await consolidate([{ observation: about, from: [A, B] }]);
    expect(patterns().map(p => p.observation)).toEqual([about]);
  });

  test("a reply with malformed entries still yields its good one", async () => {
    seed({ title: A }); seed({ title: B });
    const fake = fakeBudgetLlm({ nCtx: 16384, reply: () => JSON.stringify([null, 7, { observation: 3, source_indices: [1, 2] },
      { observation: "Half cited", source_indices: [1, 1.5] }, { observation: REAL, proof_count: 2, source_indices: [1, 2] }]) });
    await consolidateObservations(store, fake.llm as any);
    expect(patterns().map(p => p.observation)).toEqual([REAL]);
  });

  test("the prompt offers no value that could pass for an answer", async () => {
    seed({ title: A }); seed({ title: B });
    const [call] = await consolidate([]);
    const examples = [...call!.prompt.matchAll(/"observation": "([^"]*)"/g)].map(m => m[1]!);
    expect(examples.length).toBeGreaterThan(0);
    for (const e of examples) expect(e).toMatch(/^\{\{.*\}\}$/);
    expect(call!.prompt).not.toContain("user works on code");
  });
});

describe("a pattern that copies one observation is not stored", () => {
  test("its fact, or a sentence of it", async () => {
    const fact = "The team must drain connections before an update. Nobody had written that down.";
    seed({ title: A, facts: [fact] }); seed({ title: B });
    await consolidate([{ observation: fact, from: [A, B] }, { observation: "The team must drain connections before an update", from: [A, B] }]);
    expect(patterns()).toEqual([]);
  });

  test("a title that differs in a number, a comparison or a negation says something else", async () => {
    seed({ title: "Retries begin when latency > 500 ms" }); seed({ title: "Retries begin when latency < 500 ms" });
    await consolidate([{ observation: "Retries begin when latency > 500 ms", from: ["Retries begin when latency > 500 ms", "Retries begin when latency < 500 ms"] }]);
    expect(patterns()).toEqual([]);                                 // only one of the two says it
    await consolidate([{ observation: "Retries begin when latency >= 500 ms", from: ["Retries begin when latency > 500 ms", "Retries begin when latency < 500 ms"] }]);
    expect(patterns().map(p => p.observation)).toEqual(["Retries begin when latency >= 500 ms"]);
  });

  test.each([A, `${A}.`, "Router restarts drop the open session"])("%s", async (observation) => {
    seed({ title: A }); seed({ title: B });
    await consolidate([{ observation, from: [A, B] }]);
    expect(patterns()).toEqual([]);
  });

  test("also when the copied observation is not among the cited ones", async () => {
    seed({ title: A }); seed({ title: B }); seed({ title: C });
    await consolidate([{ observation: C, from: [A, B] }]);
    expect(patterns()).toEqual([]);
  });

  test("also when two others say it and neither is cited", async () => {
    seed({ title: A }); seed({ title: B });
    seed({ title: C, facts: ["The pager was silent all night"] }); seed({ title: "Alarm test failed", facts: ["The pager was silent all night"] });
    await consolidate([{ observation: "The pager was silent all night", from: [A, B] }]);
    expect(patterns()).toEqual([]);
  });

  test("a title that two cited observations carry is a recurrence", async () => {
    const one = seed({ title: A });
    const two = seed({ title: A });
    const fake = fakeBudgetLlm({ nCtx: 16384, reply: () => JSON.stringify([{ observation: A, proof_count: 2, source_indices: [1, 2] }]) });
    await consolidateObservations(store, fake.llm as any);
    expect(patterns().map(p => p.observation)).toEqual([A]);
    const sources = (store.db.prepare(`SELECT source_doc_ids AS s FROM consolidated_observations`).get() as { s: string }).s;
    expect((JSON.parse(sources) as number[]).sort((x, y) => x - y)).toEqual([one, two]);
  });

  test.each([
    ["The default production policy must enable the automatic failover during maintenance", "The default production policy must disable the automatic failover during maintenance"],
    ["Allow connections if !blocked", "Allow connections if blocked"],
    ["Access requires read && write", "Access requires read || write"],
    ["Use C++ for new modules", "Use C for new modules"],
    ["The test must return [0]", "The test must return [1]"],
    ["The first row is getRows()[0]", "The first row is getRows()[1]"],
    ["The origin of the grid is matrix[0][0]", "The origin of the grid is matrix[0][1]"],
  ])("two cited titles that differ in meaning do not support each other: %s", async (on, off) => {
    seed({ title: on }); seed({ title: off });
    await consolidate([{ observation: on, from: [on, off] }]);
    expect(patterns()).toEqual([]);
  });

  test("a source that adds a condition does not support the statement without it", async () => {
    const claim = "All production deployments require manual approval";
    const pad = "x".repeat(200 - JSON.stringify([`${claim} `]).length + 2 - 3);
    const facts = [pad, `${claim} only during freezes, otherwise releases are automatic`];
    expect(JSON.stringify(facts).slice(0, 200).endsWith(`${claim} `)).toBe(true);
    seed({ title: A, facts: [claim] }); seed({ title: B, facts });
    await consolidate([{ observation: claim, from: [A, B] }]);
    expect(patterns()).toEqual([]);
  });

  test("nor is the visible beginning of its last fact", async () => {
    const facts = ["The gateway keeps a list of open sessions ".repeat(5).trim(), "The nightly update replaces the router process and drops every session that is still open at that moment, on port 9876"];
    seed({ title: A, facts }); seed({ title: B });
    const visible = JSON.stringify(facts).slice(0, 300).split('","')[1]!;
    expect(visible).not.toContain("9876");
    await consolidate([{ observation: visible, from: [A, B] }]);
    expect(patterns()).toEqual([]);
  });

  test("one observation cited twice is one source", async () => {
    seed({ title: A }); seed({ title: B });
    await consolidate([{ observation: REAL, from: [A, A] }]);
    expect(patterns()).toEqual([]);
  });
});

describe("a pattern said again merges without a judge", () => {
  test("the same words, other whitespace: merged, no audit run", async () => {
    addPattern(REAL, [9001, 9002]);
    seed({ title: A }); seed({ title: B });
    await consolidate([{ observation: REAL.replace(" are ", "  are\n"), from: [A, B] }]);
    expect(patterns().map(p => p.proof_count)).toEqual([4]);
    expect(judgeRuns()).toBe(0);
  });

  test("control: other words are still evaluated", async () => {
    addPattern(REAL, [9001, 9002]);
    seed({ title: A }); seed({ title: B });
    await consolidate([{ observation: `${REAL}s`, from: [A, B] }]);
    expect(patterns().map(p => p.proof_count)).toEqual([4]);
    expect(judgeRuns()).toBe(1);
  });
});

describe("equal statements merge in every script and at every length", () => {
  test("but not in the merge guard's dry run, which keeps the older choice", async () => {
    process.env.CLAWMEM_MERGE_GUARD_DRY_RUN = "true";
    addPattern("API is up", [9001, 9002]);
    seed({ title: A }); seed({ title: B });
    await consolidate([{ observation: "API is up", from: [A, B] }]);
    expect(patterns().map(p => p.proof_count)).toEqual([2, 2]);
  });

  test.each(["API is up", "再起動時に接続が切れる"])("%s", async (observation) => {
    addPattern(observation, [9001, 9002]);
    seed({ title: A }); seed({ title: B });
    await consolidate([{ observation, from: [A, B] }]);
    expect(patterns().map(p => p.proof_count)).toEqual([4]);
    expect(judgeRuns()).toBe(0);
  });

  test("the equal row is taken, not one that differs in punctuation", async () => {
    const dot = addPattern(`${REAL}.`, [9001, 9002]);
    const mark = addPattern(`${REAL}!`, [9003, 9004]);
    seed({ title: A }); seed({ title: B });
    await consolidate([{ observation: `${REAL}!`, from: [A, B] }]);
    expect(patterns().map(p => [p.id, p.observation, p.proof_count])).toEqual([[dot, `${REAL}.`, 2], [mark, `${REAL}!`, 4]]);
    expect(judgeRuns()).toBe(0);
  });
});

describe("a merge uses the row as it is now", () => {
  const changes: [string, string][] = [["retired", "status = 'inactive'"], ["reworded", "observation = 'Open sessions survive a restart'"],
    ["merged into", "source_doc_ids = '[9001,9002,9003]'"]];
  test.each(changes.flatMap(([what, sql]) => [[what, sql, "[]"], [what, sql,
    JSON.stringify([{ new_idx: 0, old_idx: 0, relation: "contradiction", confidence: 0.9, reasoning: "They disagree about the outcome." }])]] as [string, string, string][]))(
    "a pattern that is %s while the judge answers is left alone", async (_what, sql, verdict) => {
      const id = addPattern(REAL, [9001, 9002]);
      seed({ title: A }); seed({ title: B });
      let asked = 0;
      const server = Bun.serve({ port: 0, fetch: () => {
        asked++;
        store.db.exec(`UPDATE consolidated_observations SET ${sql} WHERE id = ${id}`);
        return Response.json({ model: "fake", choices: [{ message: { content: JSON.stringify({ result: JSON.parse(verdict) }) }, finish_reason: "stop" }] });
      } });
      process.env.CLAWMEM_JUDGE_PROVIDER = "openai";
      process.env.CLAWMEM_JUDGE_URL = `http://127.0.0.1:${server.port}`;
      process.env.CLAWMEM_JUDGE_MODEL = "fake";
      try {
        await consolidate([{ observation: `${REAL}s`, from: [A, B] }]);
      } finally { server.stop(true); }
      expect(asked).toBe(1);
      const rows = store.db.prepare(`SELECT id, proof_count, invalidated_by FROM consolidated_observations`).all();
      expect(rows).toEqual([{ id, proof_count: 2, invalidated_by: null }]);
      expect(judgeRuns()).toBe(1);
    });

});

describe("stored echoes are retired", () => {
  test("an invalidated observation is not offered again, and the counts are right", async () => {
    const a = seed({ title: A });
    const b = seed({ title: B });
    const c = seed({ title: C });
    store.db.prepare(`UPDATE documents SET invalidated_at = datetime('now') WHERE id = ?`).run(c);
    addPattern("Clear statement of the pattern", [a, b, c]);
    addPattern(REAL, [9001, 9002]);                                 // the last row is an active one
    const fake = fakeBudgetLlm({ nCtx: 16384, reply: () => "[]" });
    expect((await runConsolidation(store, fake.llm as any, true)).clustersFound).toBe(2);
    expect((await runConsolidation(store, fake.llm as any)).observationsCreated).toBe(0);
    expect(fake.calls.length).toBe(1);
    expect(fake.calls[0]!.prompt).not.toContain(C);
  });

  test("they go inactive and give their observations back; a real pattern keeps its own", async () => {
    const a = seed({ title: A });
    const b = seed({ title: B });
    const c = seed({ title: C });
    const echo = addPattern("Clear statement of the pattern in code", [a, b]);
    const real = addPattern(REAL, [c]);
    const [call] = await consolidate([]);
    expect(patterns().map(p => [p.id, p.status])).toEqual([[echo, "inactive"], [real, "active"]]);
    expect(call!.prompt).toContain(A);
    expect(call!.prompt).toContain(B);
    expect(call!.prompt).not.toContain(C);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

type Draft = { conclusion: string; from: string[] };
async function deduce(drafts: Draft[], validator: (conclusion: string) => string | null = () => null) {
  let validations = 0;
  const fake = fakeBudgetLlm({
    nCtx: 16384,
    reply: (p): FakeReply => isDraftPrompt(p) ? JSON.stringify(drafts.map(d => ({
      conclusion: d.conclusion, premises: [], source_indices: d.from.map(t => numberOf(p, t)),
    }))) : "[]",
  });
  // The validator goes through `generate`, the draft through the budget layer.
  (fake.llm as any).generate = async (p: string) => {
    validations++;
    const hit = drafts.find(d => p.includes(d.conclusion));
    const text = hit ? validator(hit.conclusion) : null;
    return text === null ? null : { text, model: "fake", done: true };
  };
  const stats = await generateDeductiveObservations(store, fake.llm as any);
  return { stats, validations };
}
const deductions = () => store.db.prepare(
  `SELECT id, path, narrative, active FROM documents WHERE content_type = 'deductive' ORDER BY id`,
).all() as { id: number; path: string; narrative: string; active: number }[];
const seedTwo = () => { seed({ title: A, type: "decision" }); seed({ title: B, type: "problem" }); };

const D1 = "Router replacements must wait until every open session has been moved elsewhere";
const D2 = "Nightly maintenance windows explain most customer complaints about dropped logins";

describe("two conclusions from the same sources on one day", () => {
  test("both are stored", async () => {
    seedTwo();
    const { stats } = await deduce([{ conclusion: D1, from: [A, B] }, { conclusion: D2, from: [A, B] }]);
    expect(deductions().map(d => d.narrative)).toEqual([D1, D2]);
    expect(new Set(deductions().map(d => d.path)).size).toBe(2);
    expect(stats.created).toBe(2);
  });

  test("the same one twice is stored once, with no judge", async () => {
    seedTwo();
    const { stats } = await deduce([{ conclusion: D1, from: [A, B] }, { conclusion: D1.replace(" must ", "  must "), from: [A, B] }]);
    expect(deductions().map(d => d.narrative)).toEqual([D1]);
    expect(stats.dedupSkipped).toBe(1);
    expect(judgeRuns()).toBe(0);
  });

  test.each([["named as now", false], ["named as before", true]])("one that was forgotten that day stays forgotten, cited the other way round (%s)", async (_name, oldPath) => {
    seedTwo();
    await deduce([{ conclusion: D1, from: [A, B] }]);
    const [first] = deductions();
    const path = oldPath ? first!.path.replace(/-[0-9a-f]{12}\.md$/, ".md") : first!.path;
    store.db.prepare(`UPDATE documents SET path = ? WHERE id = ?`).run(path, first!.id);
    store.deactivateDocument("_clawmem", path, "forget");
    const { stats } = await deduce([{ conclusion: `${String.fromCharCode(0xfffe)}${D1}`, from: [B, A] }]);
    expect(deductions().map(d => d.active)).toEqual([0]);
    expect(stats.created).toBe(0);
    expect(stats.dedupSkipped).toBe(1);
  });
});

describe("the sources of a deduction", () => {
  test("are listed in the order the draft cited them", async () => {
    seedTwo();
    await deduce([{ conclusion: D1, from: [B, A] }]);
    const body = (store.db.prepare(`SELECT c.doc FROM documents d JOIN content c ON c.hash = d.hash WHERE d.content_type = 'deductive'`).get() as { doc: string }).doc;
    expect(body.indexOf(B)).toBeLessThan(body.indexOf(A));
  });
});

describe("a deduction is stored whole or not at all", () => {
  test("a failure after the insert leaves nothing, and the next pass stores it", async () => {
    seedTwo();
    const real = store.updateObservationFields;
    (store as any).updateObservationFields = () => { throw new Error("disk full"); };
    expect((await deduce([{ conclusion: D1, from: [A, B] }])).stats.created).toBe(0);
    expect((store.db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE path LIKE 'deductions/%'`).get() as { n: number }).n).toBe(0);
    (store as any).updateObservationFields = real;
    expect((await deduce([{ conclusion: D1, from: [A, B] }])).stats.created).toBe(1);
  });

  test("malformed drafts are counted and the good one is stored", async () => {
    seedTwo();
    const fake = fakeBudgetLlm({ nCtx: 16384, reply: () => JSON.stringify([null, { conclusion: 5, source_indices: [1, 2] },
      { conclusion: D2, source_indices: [1, 1.5] }, { conclusion: D1, premises: "one string", source_indices: [2, 1] }]) });
    (fake.llm as any).generate = async () => null;
    const stats = await generateDeductiveObservations(store, fake.llm as any);
    expect(deductions().map(d => d.narrative)).toEqual([D1]);
    expect([stats.drafted, stats.accepted, stats.rejected, stats.created]).toEqual([4, 1, 3, 1]);
  });
});

describe("a long conclusion said again is found as a duplicate", () => {
  test("control: two actions that share their reason are two deductions", async () => {
    seedTwo();
    const why = "before the next scheduled production deployment because every customer depends on continuous access to the shared database";
    const both = [`Back up the database ${why}`, `Rotate service credentials ${why}`];
    await deduce(both.map(conclusion => ({ conclusion, from: [A, B] })));
    expect(deductions().map(d => d.narrative)).toEqual(both);
  });

  test("word for word, whatever its sources", async () => {
    seedTwo();
    seed({ title: C, type: "milestone" });
    const long = "The gateway team should publish a drain schedule before each replacement because support staff currently learn about dropped logins from customers instead of from monitoring";
    const { stats } = await deduce([{ conclusion: long, from: [A, B] }, { conclusion: long, from: [A, C] }]);
    expect(deductions().map(d => d.narrative)).toEqual([long]);
    expect(stats.dedupSkipped).toBe(1);
    expect(judgeRuns()).toBe(0);
  });

  test("control: one that says the opposite is stored", async () => {
    seedTwo();
    const pair = ["enable", "disable"].map(v => `The default production policy must ${v} the automatic failover of every regional database while a scheduled maintenance window is open`);
    await deduce(pair.map(conclusion => ({ conclusion, from: [A, B] })));
    expect(deductions().map(d => d.narrative)).toEqual(pair);
  });
});

describe("a conclusion that copies one source is no deduction", () => {
  const FACT = "The gateway keeps no copy of a session on disk";
  const SENTENCE = "Customers were logged out at two in the morning.";
  const sources = () => {
    seed({ title: A, type: "decision", facts: [FACT, "It listens on port 8443"], narrative: `The team looked at the logs. ${SENTENCE} Nobody was paged.` });
    seed({ title: B, type: "problem", facts: "plain text fact about the update window" });
  };

  test.each([["title", A], ["title as a list item", `1. ${A}`], ["title with a source note", `${A} [1, 2]`], ["title with two", `${A} [1][2]`], ["title with two apart", `${A} [1] (source 2).`], ["fact", FACT], ["sentence", SENTENCE], ["plain-text fact", "Plain text fact about the update window"]])(
    "its %s: refused before the validator is asked", async (_what, conclusion) => {
      sources();
      const { stats, validations } = await deduce([{ conclusion, from: [A, B] }]);
      expect(deductions()).toEqual([]);
      expect(stats.restatementRejects).toBe(1);
      expect(stats.rejected).toBe(1);
      expect(validations).toBe(0);
    });

  test("a fact further back than the prompts show", async () => {
    const facts = [...Array.from({ length: 8 }, (_, i) => `Fact number ${i + 1} is about another part of the gateway altogether`), "The pager was silent because its token had expired"];
    seed({ title: A, type: "decision", facts }); seed({ title: B, type: "problem" });
    expect((await deduce([{ conclusion: facts.at(-1)!, from: [A, B] }])).stats.restatementRejects).toBe(1);
  });

  test("a fact of an observation the draft does not cite", async () => {
    sources();
    seed({ title: C, type: "milestone", facts: ["The index takes four minutes to load from a cold disk"] });
    const { stats, validations } = await deduce([{ conclusion: "The index takes four minutes to load from a cold disk", from: [A, B] }]);
    expect(validations).toBe(0);
    expect(deductions()).toEqual([]);
    expect(stats.restatementRejects).toBe(1);
  });

  test("the part of a long narrative that the prompt shows", async () => {
    const long = "The gateway team looked at every session that ended early during the night and compared the list with the update log of the router and with the notes that the support staff had written down since the beginning of the month and then went on to the next region" +
      ", where a second team had already begun to move the open connections by hand because the first attempt to automate it had failed twice on the same evening";
    seed({ title: A, type: "decision", narrative: long }); seed({ title: B, type: "problem" });
    expect((await deduce([{ conclusion: long.slice(0, 200), from: [A, B] }])).stats.restatementRejects).toBe(1);
  });

  test("a sentence of a narrative written without spaces", async () => {
    seed({ title: A, type: "decision", narrative: "チームは記録を確認した。ルーターの再起動で接続が切れる。担当者は通知を受け取った。" }); seed({ title: B, type: "problem" });
    expect((await deduce([{ conclusion: "ルーターの再起動で接続が切れる", from: [A, B] }])).stats.restatementRejects).toBe(1);
  });

  test("a validator that rewords the conclusion into a source's fact is refused too", async () => {
    sources();
    const { stats, validations } = await deduce([{ conclusion: D1, from: [A, B] }],
      () => JSON.stringify({ accepted: true, conclusion: FACT, premises: [] }));
    expect(validations).toBe(1);
    expect(deductions()).toEqual([]);
    expect(stats.restatementRejects).toBe(1);
    expect(stats.accepted).toBe(0);
  });

  test.each(["1. The parser must return [1, 2]", "The parser must return [1, 2] (source 1)", "The parser must return [1, 2] [1]", "- The parser must return [1, 2] [1][2]."])(
    "a source that ends in an array, copied with marks around it: %s", async (conclusion) => {
      seed({ title: A, type: "decision", facts: ["The parser must return [1, 2]"] }); seed({ title: B, type: "problem" });
      expect((await deduce([{ conclusion, from: [A, B] }])).stats.restatementRejects).toBe(1);
    });

  test("control: one that differs from a source in the array it names is stored", async () => {
    seed({ title: A, type: "decision", facts: ["The parser must return [1, 2]"] }); seed({ title: B, type: "problem" });
    expect((await deduce([{ conclusion: "The parser must return [0, 1]", from: [A, B] }])).stats.created).toBe(1);
  });

  test("control: a conclusion that joins the sources is stored", async () => {
    sources();
    const { stats } = await deduce([{ conclusion: D1, from: [A, B] }]);
    expect(deductions().map(d => d.narrative)).toEqual([D1]);
    expect(stats.restatementRejects).toBe(0);
  });
});

describe("a validator that repeats its prompt refines nothing", () => {
  test.each(["revised or original", "revised or unchanged", "{{conclusion}}", "Result: {{ Conclusion }}", "Revised conclusion", "Conclusion: revised or original", "Source evidence", "Conclusion", "...", "Too short"])("conclusion %s: the draft's own is stored", async (echo) => {
    seedTwo();
    await deduce([{ conclusion: D1, from: [A, B] }], () => JSON.stringify({ accepted: true, conclusion: echo, premises: ["{{premise}}"] }));
    const [stored] = deductions();
    expect(stored!.narrative).toBe(D1);
    const facts = (store.db.prepare(`SELECT facts FROM documents WHERE id = ?`).get(stored!.id) as { facts: string }).facts;
    expect(facts).toBe("[]");
  });

  test("a rewording that names something only an uncited observation knows: the draft's own is stored", async () => {
    seedTwo();
    seed({ title: "Kubernetes rollout finished in Frankfurt", type: "milestone" });
    await deduce([{ conclusion: D1, from: [A, B] }], () => JSON.stringify({ accepted: true, conclusion: "Sessions drop because of the Kubernetes rollout in Frankfurt", premises: ["Kubernetes was rolled out"] }));
    expect(deductions().map(d => d.narrative)).toEqual([D1]);
    expect((store.db.prepare(`SELECT facts FROM documents WHERE content_type = 'deductive'`).get() as { facts: string }).facts).toBe("[]");
  });

  test("a rewording that is the part of a long fact the validator is shown is refused", async () => {
    const fact = "The gateway team looked at every session that ended early during the night and compared the list with the update log of the router and with the notes that the support staff had written down since the beginning of the month, on port 9876";
    seed({ title: A, type: "decision", facts: [fact] }); seed({ title: B, type: "problem" });
    const shown = JSON.stringify([fact]).slice(0, 200).slice(2);
    const { stats } = await deduce([{ conclusion: D1, from: [A, B] }], () => JSON.stringify({ accepted: true, conclusion: shown, premises: [] }));
    expect(stats.restatementRejects).toBe(1);
  });

  test("premises that repeat the prompt are not taken with a good rewording", async () => {
    seedTwo();
    await deduce([{ conclusion: D1, from: [A, B] }], () => JSON.stringify({ accepted: true, conclusion: D2, premises: ["Logins drop at night", "{{premise}}"] }));
    const row = store.db.prepare(`SELECT narrative, facts FROM documents WHERE content_type = 'deductive'`).get();
    expect(row).toEqual({ narrative: D2, facts: "[]" });
  });

  test("premises that come without a conclusion are not taken", async () => {
    seedTwo();
    await deduce([{ conclusion: D1, from: [A, B] }], () => JSON.stringify({ accepted: true, conclusion: "", premises: ["Kubernetes was rolled out"] }));
    expect((store.db.prepare(`SELECT facts FROM documents WHERE content_type = 'deductive'`).get() as { facts: string }).facts).toBe("[]");
  });

  test("control: a real rewording is stored", async () => {
    seedTwo();
    await deduce([{ conclusion: D1, from: [A, B] }], () => JSON.stringify({ accepted: true, conclusion: D2, premises: ["Logins drop at night"] }));
    expect(deductions().map(d => d.narrative)).toEqual([D2]);
  });
});

describe("a draft that repeats its prompt is refused", () => {
  test.each(["{{new conclusion combining 2+ observations, 1-2 sentences}}", "new conclusion combining 2+ observations, 1-2 sentences", "State the conclusion clearly", "Facts: []\n   Narrative: "])("%s", async (conclusion) => {
    seedTwo();
    const { stats, validations } = await deduce([{ conclusion, from: [A, B] }]);
    expect(deductions()).toEqual([]);
    expect(stats.placeholderRejects).toBe(1);
    expect(validations).toBe(0);
  });
});

describe("the heavy lane", () => {
  const HEAVY = ["CLAWMEM_HEAVY_LANE_INTERVAL", "CLAWMEM_HEAVY_LANE_MAX_USAGES", "CLAWMEM_HEAVY_LANE_OBS_LIMIT", "CLAWMEM_HEAVY_LANE_DED_LIMIT"];
  const before = HEAVY.map(k => process.env[k]);
  afterEach(() => HEAVY.forEach((k, i) => { if (before[i] === undefined) delete process.env[k]; else process.env[k] = before[i]; }));

  test.each([["unset", undefined], ["not a number", "often"], ["with a unit", "30m"], ["too large for a timer", "2147483648"]])("starts with the default interval when the variables are %s", async (_name, value) => {
    for (const k of HEAVY) if (value === undefined) delete process.env[k]; else process.env[k] = value;
    const real = globalThis.setInterval;
    const delays: number[] = [];
    (globalThis as any).setInterval = (_fn: unknown, ms: number) => { delays.push(ms); return { unref() {} }; };
    try {
      await startHeavyMaintenanceWorker(store, {} as any, parseHeavyLaneConfigFromEnv())();
    } finally { globalThis.setInterval = real; }
    expect(delays).toEqual([30 * 60 * 1000]);
  });

  test("journals the copies it refused", async () => {
    seedTwo();
    const fake = fakeBudgetLlm({ nCtx: 16384, reply: (p): FakeReply => isDraftPrompt(p) ? JSON.stringify([{ conclusion: A, premises: [], source_indices: [1, 2] }]) : "[]" });
    const runs = await runHeavyMaintenanceTick(store, fake.llm as any, { workerName: "echo-test" });
    expect(JSON.parse(runs.find(r => r.phase === "deductive")!.metrics_json!).restatementRejects).toBe(1);
  });
});

describe("isNearCopy", () => {
  test("a changed number, comparison or negation is another statement", () => {
    expect(isNearCopy("Retries begin when latency > 500 ms", "Retries begin when latency < 500 ms")).toBe(false);
    expect(isNearCopy("The nightly job deletes the old backups after a week", "The nightly job does not delete the old backups after a week")).toBe(false);
    expect(isNearCopy("Move the open connections from port 8080 to port 9090", "Move the open connections from port 9090 to port 8080")).toBe(false);
    for (const [a, b] of [["-10", "10"], [`${String.fromCharCode(0x2212)}10`, "10"], ["١٥", "١٦"]]) {
      expect(isNearCopy(`The freezer raises an alarm at ${a} degrees`, `The freezer raises an alarm at ${b} degrees`)).toBe(false);
    }
    expect(isNearCopy("The first row is getRows()[0]", "The first row is getRows()")).toBe(false);
    expect(isNearCopy("The first row is getRows()[0] [2]", "The first row is getRows()[0]")).toBe(true);
    expect(isNearCopy("The balancer sends every request to servers[0]", "The balancer sends every request to servers[1]")).toBe(false);
    expect(isNearCopy("Turn 11 of the review found 4 defects in the parser", "Turn 12 of the review found 4 defects in the parser")).toBe(false);
  });
  test("letters of every script count", () => {
    expect(isNearCopy("ルーターの再起動で API が止まる", "夜間の更新で API が遅くなる")).toBe(false);
    expect(isNearCopy("ルーターの再起動で API が止まる", "ルーターの再起動で API が止まる。")).toBe(true);
  });
  test("case and punctuation do not", () => {
    expect(isNearCopy("Router restarts: drop sessions!", "router restarts drop sessions")).toBe(true);
    expect(isNearCopy(A, B)).toBe(false);
    expect(isNearCopy("", "")).toBe(false);
    expect(isNearCopy("***", "---")).toBe(false);
  });
});
