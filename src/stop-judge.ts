/**
 * 62.1 D3/D8: the contradiction judge, split around Phase B.
 *
 * Phase A (no memory writes; audits of calls that failed or were skipped are written as they happen): candidate
 * retrieval, the pair-memory check, the judge call. Phase B (inside the batch's transaction): each admitted verdict's
 * OLD document is re-read — its hash still equal to the judged one → the effect is applied and the verdict recorded in
 * `judge_pair_verdicts` (D8: the same fact against the same old content is never judged into effect twice); changed →
 * `judge_deferred`, re-judged with backoff by later Stops and the worker (terminal `obsolete` only when the old
 * document is inactive or gone). A replayed range judges only candidates created and last modified at or before its
 * source time, so an earlier decision replayed late never erodes a later one or a body it never saw.
 *
 * A call that brings no usable answer (a timeout, an outage, a cut or unreadable reply) is queued whole in
 * `judge_retries`, one row per call, and the worker repeats it (`retryUnansweredCalls`).
 */

import { createHash, randomUUID } from "crypto";
import type { Store, SearchResult } from "./store.ts";
import { DEFAULT_EMBED_MODEL, warnOnceOnVectorModelMismatch, extractSnippet, parseVirtualPath } from "./store.ts";
import { isoNow, deadlineBefore, remainingForTimeout, shorterThan, duration, signalAfter, evidenceMs, type MonoDeadline, type DurationMs } from "./clock.ts";
import { resolveJudge, buildContradictionPrompt, extractJudgeJson, JUDGE_VERDICT_SCHEMA, JUDGE_PROMPT_VERSION, type JudgeResolution } from "./judge.ts";
import { insertJudgeRunBestEffort, type JudgeRunOutcome } from "./judge-audit.ts";
import { PERSIST_RESERVE_MS, CAUSAL_MIN_BUDGET_MS } from "./causal-writer.ts";
import { hashContent } from "./indexer.ts";
import { lastChanges, nextRetryAt } from "./stop-schema.ts";
import { REJUDGE_DUE_SQL, RETRY_DUE_SQL } from "./stop-due.ts";
import {
  admitContradictionEntries, unwrapContradictionArray, applyContradictionResponse, type ContradictionAuditContext,
} from "./hooks/decision-extractor.ts";

export type JudgePrepared = {
  newFacts: string[];
  candidates: SearchResult[];
  candidateDocIds: (number | null)[];
  /** Each candidate's hash when it was judged — Phase B's re-check operand. */
  candidateHashes: (string | null)[];
  rawJson: unknown;
  audit: ContradictionAuditContext;
  contractVersion: string;
  /** The call brought no usable answer, or was not made for lack of time: the batch queues it (`queueUnansweredCall`) instead of running Phase B. */
  unanswered?: "failed" | "no-budget";
};

export function factFingerprint(fact: string): string {
  return createHash("sha256").update(fact.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase(), "utf8").digest("hex");
}

function pairDecided(store: Store, factFp: string, oldDocId: number, oldHash: string, contract: string): boolean {
  return !!store.db.prepare(
    `SELECT 1 FROM judge_pair_verdicts WHERE fact_fp = ? AND old_doc_id = ? AND old_doc_hash = ? AND contract_version = ?`
  ).get(factFp, oldDocId, oldHash, contract);
}

function docIdOf(store: Store, c: SearchResult): number | null {
  const v = parseVirtualPath(c.filepath);
  return v ? store.findActiveDocument(v.collectionName, v.path)?.id ?? null : null;
}

/**
 * Phase A: retrieve candidates and ask the judge. Null when nothing is to be judged (no judge, no budget, no
 * candidate, every pair already decided). A call that failed or could not be used comes back `unanswered`, audited.
 * `minBudget`: the least time a call may start with (a retry asks for more than the first try, which has no second place).
 */
export async function judgePhaseA(
  store: Store,
  newFacts: string[],
  sessionId: string,
  deadline: MonoDeadline,
  opts?: { sourceTime?: string | null; candidates?: SearchResult[]; candidateDocIds?: number[]; minBudget?: DurationMs; resolution?: JudgeResolution },
): Promise<JudgePrepared | null> {
  if (newFacts.length === 0) return null;
  const resolution = opts?.resolution ?? resolveJudge();
  if (resolution.status !== "ready") {
    insertJudgeRunBestEffort(store.db, {
      sessionId, consumer: "decision-extractor", lane: "none", promptVersion: JUDGE_PROMPT_VERSION,
      newFactCount: newFacts.length, outcome: resolution.status === "unconfigured" ? "no_judge_configured" : "config",
    });
    return null;
  }
  const judge = resolution.judge;
  const phaseDeadline = deadlineBefore(deadline, duration(PERSIST_RESERVE_MS));
  const budgetLeft = () => {
    const r = remainingForTimeout(phaseDeadline);
    return r === null || shorterThan(r, opts?.minBudget ?? duration(CAUSAL_MIN_BUDGET_MS)) ? null : r;
  };
  const skipBudget = (candidateCount?: number) => {
    insertJudgeRunBestEffort(store.db, {
      sessionId, consumer: "decision-extractor", lane: judge.descriptor.lane, model: judge.descriptor.model,
      endpoint: judge.descriptor.endpoint, promptVersion: JUDGE_PROMPT_VERSION, newFactCount: newFacts.length,
      ...(candidateCount !== undefined ? { candidateCount } : {}), outcome: "skipped_budget",
    });
    return null;
  };
  if (!opts?.candidates && !budgetLeft()) return skipBudget();   // given candidates: decided once, just before the call

  let candidates = opts?.candidates;
  if (!candidates) {
    const queryText = newFacts.join(". ");
    let existing: SearchResult[];
    try {
      // The fault-carrying form (82.2 D4). The judge has no reply to mark: a skipped stored vector is
      // named by the once-per-process warning, and a refused query vector falls back as any error does.
      existing = (await store.searchVecWithFaults(queryText, DEFAULT_EMBED_MODEL, 5, undefined, undefined, undefined, phaseDeadline)).results;
    } catch (e) {
      warnOnceOnVectorModelMismatch(e);
      existing = store.searchFTS(queryText, 5);
    }
    const sessionPrefix = sessionId.slice(0, 8);
    candidates = existing.filter(d =>
      (d.displayPath.includes("decisions/") || d.displayPath.includes("observations/")) && !d.displayPath.includes(sessionPrefix)
    );
  }
  let candidateDocIds: (number | null)[] = opts?.candidateDocIds ?? candidates.map(c => docIdOf(store, c));
  if (opts?.sourceTime) {
    // D3 (rev 5/6): a replay judges only candidates that existed, unmodified since, at its source time.
    const keep = candidates.map((c, i) => {
      const id = candidateDocIds[i];
      if (id == null) return false;
      const d = store.db.prepare(`SELECT created_at, modified_at FROM documents WHERE id = ?`).get(id) as { created_at: string; modified_at: string } | null;
      return !!d && d.created_at <= opts.sourceTime! && d.modified_at <= opts.sourceTime!;
    });
    candidates = candidates.filter((_, i) => keep[i]);
    candidateDocIds = candidateDocIds.filter((_, i) => keep[i]);
  }
  if (candidates.length === 0) return null;
  const candidateHashes = candidates.map(c => c.hash ?? null);
  const queryText = newFacts.join(". ");
  const prompt = buildContradictionPrompt({
    newFacts, existingSnippets: candidates.map(c => extractSnippet(c.body || "", queryText, 300).snippet), minConfidence: 0.7,
  });
  // D8: every (fact, old content) pair already decided under this contract — nothing left to ask.
  const facts = newFacts.map(factFingerprint);
  const allDecided = facts.every(f => candidates!.every((_, i) =>
    candidateDocIds[i] != null && candidateHashes[i] != null && pairDecided(store, f, candidateDocIds[i]!, candidateHashes[i]!, prompt.promptVersion)
  ));
  if (allDecided) return null;

  const unanswered = (why: "failed" | "no-budget"): JudgePrepared => ({
    newFacts, candidates: candidates!, candidateDocIds, candidateHashes, rawJson: null, unanswered: why, contractVersion: prompt.promptVersion,
    audit: { sessionId, lane: judge.descriptor.lane, model: judge.descriptor.model, endpoint: judge.descriptor.endpoint, promptVersion: prompt.promptVersion, responseSha256: "" },
  });
  const remaining = budgetLeft();
  if (!remaining) {
    skipBudget(candidates.length);
    return unanswered("no-budget");
  }
  const base = {
    sessionId, consumer: "decision-extractor" as const, lane: judge.descriptor.lane, endpoint: judge.descriptor.endpoint,
    promptVersion: prompt.promptVersion, newFactCount: newFacts.length, candidateCount: candidates.length,
  };
  try {
    const result = await judge.judge({ system: prompt.system, user: prompt.user, schema: JUDGE_VERDICT_SCHEMA }, { signal: signalAfter(remaining) });
    if (!result.ok) {
      insertJudgeRunBestEffort(store.db, { ...base, model: judge.descriptor.model, outcome: result.reason });
      console.warn(`[decision-extractor] contradiction judge ${result.reason} (lane=${judge.descriptor.lane}): ${result.detail} — no contradiction was evaluated by this call; it is retried later.`);
      return unanswered("failed");
    }
    if (result.truncated) {
      insertJudgeRunBestEffort(store.db, { ...base, model: result.model, responseSha256: hashContent(result.text), outcome: "truncated" });
      console.warn(`[decision-extractor] contradiction judge response TRUNCATED — rejected before extraction; no contradiction was evaluated by this call; it is retried later.`);
      return unanswered("failed");
    }
    const rawJson = extractJudgeJson(result.text);
    if (!Array.isArray(unwrapContradictionArray(rawJson))) {
      insertJudgeRunBestEffort(store.db, { ...base, model: result.model, responseSha256: hashContent(result.text), outcome: "parse_reject" });
      console.warn(`[decision-extractor] contradiction judge reply is not a verdict list — no contradiction was evaluated by this call; it is retried later.`);
      return unanswered("failed");
    }
    return {
      newFacts, candidates, candidateDocIds, candidateHashes, rawJson, contractVersion: prompt.promptVersion,
      audit: { sessionId, lane: judge.descriptor.lane, model: result.model, endpoint: judge.descriptor.endpoint, promptVersion: prompt.promptVersion, responseSha256: hashContent(result.text) },
    };
  } catch (err) {
    console.error(`[decision-extractor] Contradiction classification failed (${evidenceMs(remaining)}ms budget):`, err);
    insertJudgeRunBestEffort(store.db, { ...base, model: judge.descriptor.model, outcome: "unavailable" });
    return unanswered("failed");
  }
}

function deferPair(store: Store, factFp: string, oldDocId: number, payload: unknown, sessionId: string, now: string, attempts = 0): void {
  const next = nextRetryAt(now, attempts + 1);
  store.db.prepare(
    `INSERT INTO judge_deferred (fact_fp, old_doc_id, fact_payload, session_id, queued_at, attempts, next_retry_at, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued')
     ON CONFLICT(fact_fp, old_doc_id) DO UPDATE SET fact_payload = excluded.fact_payload, attempts = excluded.attempts,
       next_retry_at = excluded.next_retry_at, state = 'queued'`
  ).run(factFp, oldDocId, JSON.stringify(payload), sessionId, now, attempts, next);
}

export type JudgeApply = { applied: number; deferred: number; remembered: number; contradictions: number };

/**
 * Phase B (inside the batch's transaction): apply the verdicts whose old document still has the judged hash, record
 * them, defer the rest. `retry`: this answer came late, so a document that changed meanwhile is left alone — its content is
 * later than the facts — and so is every document when the fact's own observation is no longer active. `factDocIds[i]` = the new observation document of `newFacts[i]` (null = unattributable).
 */
export function judgePhaseB(store: Store, prepared: JudgePrepared, factDocIds: readonly (number | null)[], sessionId: string, opts?: { attempts?: number; retry?: boolean }): JudgeApply {
  const out: JudgeApply = { applied: 0, deferred: 0, remembered: 0, contradictions: 0 };
  const parsed = unwrapContradictionArray(prepared.rawJson);
  if (!Array.isArray(parsed)) {
    insertJudgeRunBestEffort(store.db, {
      sessionId, consumer: "decision-extractor", lane: prepared.audit.lane, model: prepared.audit.model,
      endpoint: prepared.audit.endpoint, promptVersion: prepared.audit.promptVersion, newFactCount: prepared.newFacts.length,
      candidateCount: prepared.candidates.length, responseSha256: prepared.audit.responseSha256, outcome: "parse_reject",
    });
    return out;
  }
  const { accepted } = admitContradictionEntries(parsed, prepared.candidates.length, prepared.newFacts.length);
  const now = isoNow();
  const excluded = new Set<string>();
  const verdicts: { factFp: string; oldDocId: number; oldHash: string; relation: string }[] = [];
  for (const e of accepted) {
    const oldId = prepared.candidateDocIds[e.old_idx];
    const oldHash = prepared.candidateHashes[e.old_idx];
    if (oldId == null || oldHash == null) {   // never identified: whatever stands at its path now was not judged
      excluded.add(`${e.new_idx}:${e.old_idx}`);
      continue;
    }
    const factFp = factFingerprint(prepared.newFacts[e.new_idx]!);
    if (pairDecided(store, factFp, oldId, oldHash, prepared.contractVersion)) {
      out.remembered++;
      excluded.add(`${e.new_idx}:${e.old_idx}`);
      continue;
    }
    // The effects below address the document by its path: another document may have taken that path since.
    const atPath = docIdOf(store, prepared.candidates[e.old_idx]!);
    if ((atPath !== null && (atPath !== oldId || !isLive(store, oldId))) || (opts?.retry && !isLive(store, factDocIds[e.new_idx] ?? null))) {
      excluded.add(`${e.new_idx}:${e.old_idx}`);
      continue;
    }
    const cur = store.db.prepare(`SELECT hash, active FROM documents WHERE id = ?`).get(oldId) as { hash: string; active: number } | null;
    if (cur && cur.active === 1 && cur.hash !== oldHash) {
      if (opts?.retry) { excluded.add(`${e.new_idx}:${e.old_idx}`); continue; }
      deferPair(store, factFp, oldId, { fact: prepared.newFacts[e.new_idx], factDocId: factDocIds[e.new_idx] ?? null }, sessionId, now, opts?.attempts ?? 0);
      out.deferred++;
      excluded.add(`${e.new_idx}:${e.old_idx}`);
      continue;
    }
    if (atPath === null) continue;   // retired during the call: the apply path audits it, and no verdict is remembered
    verdicts.push({ factFp, oldDocId: oldId, oldHash, relation: e.relation });
  }
  // Only whole numbers can name an excluded pair; anything else goes on to the apply path, which rejects and audits it.
  const toApply = parsed.filter((e: any) => !(Number.isInteger(e?.new_idx) && Number.isInteger(e?.old_idx) && excluded.has(`${e.new_idx}:${e.old_idx}`)));
  if (toApply.length > 0) {
    const r = applyContradictionResponse(store, toApply, prepared.candidates, prepared.newFacts, factDocIds, prepared.audit);
    out.contradictions = r.outcomes.contradictions;
    out.applied = verdicts.length;
  } else {
    // An answer with nothing to apply is an answer: without its row the audit holds every failure but not every success.
    insertJudgeRunBestEffort(store.db, {
      sessionId, consumer: "decision-extractor", lane: prepared.audit.lane, model: prepared.audit.model,
      endpoint: prepared.audit.endpoint, promptVersion: prepared.audit.promptVersion, newFactCount: prepared.newFacts.length,
      candidateCount: prepared.candidates.length, responseSha256: prepared.audit.responseSha256, outcome: "ok",
    });
  }
  const ins = store.db.prepare(
    `INSERT OR IGNORE INTO judge_pair_verdicts (fact_fp, old_doc_id, old_doc_hash, contract_version, verdict, decided_at) VALUES (?, ?, ?, ?, ?, ?)`
  );
  for (const v of verdicts) ins.run(v.factFp, v.oldDocId, v.oldHash, prepared.contractVersion, v.relation, now);
  return out;
}

/** Whether a document still takes part in retrieval. */
function isLive(store: Store, docId: number | null): boolean {
  return docId !== null && !!store.db.prepare(`SELECT 1 FROM documents WHERE id = ? AND active = 1 AND invalidated_at IS NULL`).get(docId);
}

/** A document as a judge candidate (the deferred re-judge's single candidate). */
function candidateOf(store: Store, docId: number): SearchResult | null {
  const d = store.db.prepare(
    `SELECT d.collection, d.path, d.title, d.hash, d.modified_at, c.doc AS body FROM documents d JOIN content c ON c.hash = d.hash WHERE d.id = ? AND d.active = 1 AND d.invalidated_at IS NULL`
  ).get(docId) as { collection: string; path: string; title: string; hash: string; modified_at: string; body: string } | null;
  if (!d) return null;
  return {
    filepath: `clawmem://${d.collection}/${d.path}`, displayPath: `${d.collection}/${d.path}`, title: d.title, context: null,
    hash: d.hash, docid: d.hash.slice(0, 6), collectionName: d.collection, modifiedAt: d.modified_at, bodyLength: d.body.length,
    body: d.body, score: 1, source: "fts",
  } as SearchResult;
}

/**
 * Re-judge due `judge_deferred` pairs (later Stops, bounded, and the worker): an inactive or missing old document →
 * `obsolete`; otherwise the fact is judged against the old document's CURRENT content and applied under the same
 * hash re-check (changed again → deferred again, with backoff). Transaction-gated: only a still-queued row applies.
 */
export async function rejudgeDeferred(store: Store, deadline: MonoDeadline, opts?: { sessionId?: string; limit?: number }): Promise<number> {
  const now = isoNow();
  const rows = store.db.prepare(
    `SELECT fact_fp, old_doc_id, fact_payload, session_id, attempts FROM judge_deferred
     WHERE ${REJUDGE_DUE_SQL}${opts?.sessionId ? " AND session_id = ?" : ""}
     ORDER BY queued_at LIMIT ?`
  ).all(...[now, ...(opts?.sessionId ? [opts.sessionId] : []), opts?.limit ?? 5]) as
    { fact_fp: string; old_doc_id: number; fact_payload: string; session_id: string | null; attempts: number }[];
  let done = 0;
  for (const r of rows) {
    const payload = JSON.parse(r.fact_payload) as { fact: string; factDocId: number | null };
    const candidate = candidateOf(store, r.old_doc_id);
    if (!candidate) {
      store.db.prepare(`UPDATE judge_deferred SET state = 'obsolete' WHERE fact_fp = ? AND old_doc_id = ? AND state = 'queued'`).run(r.fact_fp, r.old_doc_id);
      done++;
      continue;
    }
    const prepared = await judgePhaseA(store, [payload.fact], r.session_id ?? "", deadline, { candidates: [candidate], candidateDocIds: [r.old_doc_id] });
    store.db.transaction(() => {
      const still = store.db.prepare(`SELECT 1 FROM judge_deferred WHERE fact_fp = ? AND old_doc_id = ? AND state = 'queued'`).get(r.fact_fp, r.old_doc_id);
      if (!still) return;
      if (!prepared || prepared.unanswered) {
        const next = nextRetryAt(now, r.attempts + 1);
        store.db.prepare(`UPDATE judge_deferred SET attempts = attempts + 1, next_retry_at = ? WHERE fact_fp = ? AND old_doc_id = ?`).run(next, r.fact_fp, r.old_doc_id);
        return;
      }
      const res = judgePhaseB(store, prepared, [payload.factDocId], r.session_id ?? "", { attempts: r.attempts + 1 });
      if (res.deferred === 0) {
        store.db.prepare(`UPDATE judge_deferred SET state = 'done' WHERE fact_fp = ? AND old_doc_id = ? AND state = 'queued'`).run(r.fact_fp, r.old_doc_id);
        if (lastChanges(store.db) === 1) done++;
      }
    }).immediate();
  }
  return done;
}

// --- Calls without an answer -------------------------------------------------------------------------------------------

/** Failed retries before a call is given up: with the backoff, a little over a day. */
export const JUDGE_RETRY_MAX_ATTEMPTS = 6;
/** A retry starts only with this much time left: a call cut short by the worker's own tick would waste an attempt. */
export const JUDGE_RETRY_MIN_BUDGET_MS = 10_000;
/** Longer than any judge call may take. */
const JUDGE_RETRY_LEASE_MS = 60_000;
/** How long a given-up call's row is kept (without its payload; `next_retry_at` = when) for `clawmem doctor` to count. */
export const JUDGE_ABANDONED_KEEP_MS = 30 * 24 * 3_600_000;

type CallPayload = { facts: { fact: string; docIds: number[] }[]; olds: { docId: number; hash: string }[] };

/**
 * Queue a call that brought no answer, inside the transaction that stores its facts. It throws when the row cannot be
 * written, so the batch rolls back and its range is taken again: the facts are never stored with their check lost.
 * `sources[i]`: the stored observations that state `newFacts[i]`; a fact without one is not in memory and is not queued.
 * The same pair may wait in two calls: once one verdict on it is recorded, the other call leaves it out.
 */
export function queueUnansweredCall(store: Store, prepared: JudgePrepared, sources: readonly number[][], sessionId: string): void {
  const olds = prepared.candidateDocIds.flatMap((docId, i) => {
    const hash = prepared.candidateHashes[i];
    return docId == null || hash == null ? [] : [{ docId, hash }];
  });
  const facts = prepared.newFacts.map((fact, i) => ({ fact, docIds: sources[i] ?? [] })).filter(f => f.docIds.length > 0);
  if (olds.length === 0 || facts.length === 0) return;
  const payload: CallPayload = { facts, olds };
  const now = isoNow();
  store.db.prepare(`INSERT INTO judge_retries (session_id, payload, queued_at, attempts, next_retry_at, state) VALUES (?, ?, ?, 0, ?, 'queued')`)
    .run(sessionId, JSON.stringify(payload), now, nextRetryAt(now, 1));
}

/**
 * Repeat due calls that brought no answer (the worker; bounded by `limit` and the deadline). A call is asked again about
 * the documents that still hold the content it was to compare: one rewritten, retired or gone since then is left out —
 * its content is later than the waiting facts, and an older decision must not erode a newer one. A fact whose observations
 * were all retired is left out too. A settled call's row is deleted. A call that fails again ends the pass, since the next one would meet the same judge; after
 * JUDGE_RETRY_MAX_ATTEMPTS it is `abandoned`. Without a configured judge the calls wait. Returns the calls settled.
 */
export async function retryUnansweredCalls(store: Store, deadline: MonoDeadline, opts?: { limit?: number }): Promise<number> {
  store.db.prepare(`DELETE FROM judge_retries WHERE state = 'abandoned' AND next_retry_at < ?`)
    .run(new Date(Date.parse(isoNow()) - JUDGE_ABANDONED_KEEP_MS).toISOString());
  const resolution = resolveJudge();
  if (resolution.status !== "ready") return 0;
  const minBudget = duration(JUDGE_RETRY_MIN_BUDGET_MS);
  let settled = 0;
  for (let i = 0; i < (opts?.limit ?? 3); i++) {
    const left = remainingForTimeout(deadlineBefore(deadline, duration(PERSIST_RESERVE_MS)));
    if (left === null || shorterThan(left, minBudget)) break;
    const now = isoNow();
    const row = store.db.prepare(
      `SELECT id, session_id, payload, attempts FROM judge_retries WHERE ${RETRY_DUE_SQL} ORDER BY next_retry_at, id LIMIT 1`
    ).get(now, now) as { id: number; session_id: string; payload: string; attempts: number } | null;
    if (!row) break;
    const token = randomUUID();
    // The attempt is charged with the claim, so a process that dies during the call has used it — its last one, perhaps.
    const spent = row.attempts >= JUDGE_RETRY_MAX_ATTEMPTS;
    store.db.prepare(
      `UPDATE judge_retries SET state = 'claimed', claim_token = ?, lease_expires_at = ?, attempts = attempts + ? WHERE id = ? AND ${RETRY_DUE_SQL}`
    ).run(token, new Date(Date.parse(now) + JUDGE_RETRY_LEASE_MS).toISOString(), spent ? 0 : 1, row.id, now, now);
    if (lastChanges(store.db) !== 1) continue;   // another process holds it
    if (spent) { abandon(store, row.id, token, now); continue; }
    const attempts = row.attempts + 1;
    const drop = () => store.db.prepare(`DELETE FROM judge_retries WHERE id = ? AND claim_token = ?`).run(row.id, token);
    const owned = () => !!store.db.prepare(`SELECT 1 FROM judge_retries WHERE id = ? AND claim_token = ?`).get(row.id, token);

    const call = JSON.parse(row.payload) as CallPayload;
    const current = call.olds.flatMap(o => {
      const c = candidateOf(store, o.docId);
      return c && c.hash === o.hash ? [{ ...o, candidate: c }] : [];
    });
    const liveSource = (f: CallPayload["facts"][number]) => f.docIds.find(id => isLive(store, id)) ?? null;
    const live = call.facts.filter(f => liveSource(f) !== null);
    const open = (f: { fact: string }, o: { docId: number; hash: string }) => !pairDecided(store, factFingerprint(f.fact), o.docId, o.hash, JUDGE_PROMPT_VERSION);
    const facts = live.filter(f => current.some(o => open(f, o)));
    const olds = current.filter(o => live.some(f => open(f, o)));
    const prepared = facts.length === 0 ? null
      : await judgePhaseA(store, facts.map(f => f.fact), row.session_id, deadline, { candidates: olds.map(o => o.candidate), candidateDocIds: olds.map(o => o.docId), minBudget, resolution });
    if (!prepared) {   // nothing left to ask
      drop();
      settled++;
      continue;
    }
    if (prepared.unanswered === "no-budget") {   // no call was made: the attempt is given back, and other calls go first
      store.db.prepare(
        `UPDATE judge_retries SET state = 'queued', claim_token = NULL, lease_expires_at = NULL, attempts = ?, next_retry_at = ? WHERE id = ? AND claim_token = ?`
      ).run(row.attempts, nextRetryAt(isoNow(), 1), row.id, token);
      break;
    }
    if (prepared.unanswered) {
      if (attempts >= JUDGE_RETRY_MAX_ATTEMPTS) abandon(store, row.id, token, now);
      else store.db.prepare(
        `UPDATE judge_retries SET state = 'queued', claim_token = NULL, lease_expires_at = NULL, next_retry_at = ? WHERE id = ? AND claim_token = ?`
      ).run(nextRetryAt(isoNow(), attempts + 1), row.id, token);
      break;
    }
    store.db.transaction(() => {
      if (!owned()) return;   // the lease ran out and another process took the call over
      judgePhaseB(store, prepared, facts.map(liveSource), row.session_id, { retry: true });   // the sources as they are now
      drop();
      settled++;
    }).immediate();
  }
  return settled;
}

function abandon(store: Store, id: number, token: string, now: string): void {
  store.db.prepare(
    `UPDATE judge_retries SET state = 'abandoned', payload = '{}', claim_token = NULL, lease_expires_at = NULL, next_retry_at = ? WHERE id = ? AND claim_token = ?`
  ).run(now, id, token);
  if (lastChanges(store.db) === 1) console.warn(`[decision-extractor] a contradiction check was given up after ${JUDGE_RETRY_MAX_ATTEMPTS} failed retries — 'clawmem doctor' tests the judge.`);
}
