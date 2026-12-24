/**
 * A-MEM: Self-Evolving Memory System
 *
 * Constructs memory notes, generates typed links, and tracks memory evolution.
 * All operations are non-fatal and log errors with [amem] prefix.
 */

import { stripLeadingMarks } from "./text-policy.ts";
import type { Database } from "bun:sqlite";
import { isoNow } from "./clock.ts";
import type { LlamaCpp } from "./llm.ts";
import { withRetryAndFeedback, type RetryLlm } from "./llm-retry.ts";
import type { Store } from "./store.ts";
import { enrichDocumentEntities } from "./entity.ts";
import { EVOLUTION_WRITER, notLegacyArtifactSql, notLegacyTaintedNoteSql } from "./compaction-state.ts";
import { relWeightSql } from "./relation-weight.ts";
import { usableDistance } from "./vector-guard.ts";
import { runExact } from "./stored-copy.ts";
import { extractContext, isExampleReasoning, ownLabels, repeatsItsPrompt, shownContext, storedLabels } from "./amem-note.ts";

/**
 * Whether the LLM behind `CLAWMEM_LLM_URL` writes notes, types links and rewrites notes (v0.45.0). Off by default: the stock 1.7B
 * model answered with the example values of the prompts, and typed links by their place in the list. Without it a note is an
 * extract of its document, a link is a similarity, and no note is rewritten.
 */
export function amemUsesLlm(): boolean {
  return process.env.CLAWMEM_AMEM_LLM === "true";
}

/** Endings of a reply that is not whole; one without a reported ending counts as whole. */
const BROKEN_ENDINGS = new Set(["length", "content_filter", "refusal", "error", "tool_calls", "function_call"]);

/**
 * The LLM with broken replies made empty, so that no JSON repair completes them. `answered`: the last call brought text, usable
 * or not. No reply or a blank one is an outage; the in-process model does not stand in for a server that is down.
 */
function wholeReplies(llm: RetryLlm): RetryLlm & { answered: () => boolean } {
  let answered = false;
  return {
    answered: () => answered,
    generate: async (prompt, options) => {
      answered = false;
      const reply = await llm.generate(prompt, { ...options, noStandIn: true });
      if (!reply) return null;
      answered = reply.text.trim() !== "";
      return reply.finish !== undefined && BROKEN_ENDINGS.has(reply.finish) ? { ...reply, text: "" } : reply;
    },
  };
}

/** A retry's prompt: what was wrong, without the refused reply, which may hold the very text the model should not repeat. */
const retryWithout = (prompt: string) => (feedback: string): string => {
  const from = feedback.indexOf("Previous response (first"), to = feedback.lastIndexOf("Return only the expected");
  return `${prompt}\n\n${from >= 0 && to > from ? feedback.slice(0, from) + feedback.slice(to) : feedback}`;
};

export interface MemoryNote {
  keywords: string[];
  tags: string[];
  context: string;
  /** The content the note describes: `storeMemoryNote` writes it only while the document still holds that content. */
  hash?: string;
}

const EMPTY_NOTE: MemoryNote = {
  keywords: [],
  tags: [],
  context: ""
};

type LinkRelationType = 'semantic' | 'supporting' | 'contradicts';

type ParsedLinkGeneration = {
  target_idx: number;
  link_type: LinkRelationType;
  confidence: number;
  reasoning: string;
};


function isLinkRelationType(value: unknown): value is LinkRelationType {
  return value === 'semantic' || value === 'supporting' || value === 'contradicts';
}

function isUnitIntervalNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isParsedLinkGeneration(value: unknown): value is ParsedLinkGeneration {
  if (!value || typeof value !== 'object') return false;
  const link = value as Record<string, unknown>;
  return Number.isInteger(link.target_idx) &&
    (link.target_idx as number) > 0 &&
    isLinkRelationType(link.link_type) &&
    isUnitIntervalNumber(link.confidence) &&
    typeof link.reasoning === 'string';
}

export function parseMemoryNoteFromLLM(raw: string): MemoryNote | null {
  const parsed = extractJsonFromLLM(raw) as Partial<MemoryNote> | null;
  if (parsed && Array.isArray(parsed.keywords)) {
    return {
      keywords: parsed.keywords.filter((v): v is string => typeof v === 'string'),
      tags: Array.isArray(parsed.tags) ? parsed.tags.filter((v): v is string => typeof v === 'string') : [],
      context: typeof parsed.context === 'string' ? parsed.context : '',
    };
  }

  // The query-expansion format of the stock model ("lex:", "hyde:") is no note: its text is invented.
  return null;
}

export function parseLinkGenerationFromLLM(raw: string): ParsedLinkGeneration[] | null {
  const parsed = extractJsonFromLLM(raw) as { result?: unknown } | unknown[] | null;
  const wrapped = parsed && typeof parsed === 'object' ? parsed as { result?: unknown } : null;
  const items = Array.isArray(parsed)
    ? parsed
    : wrapped && Array.isArray(wrapped.result)
      ? wrapped.result
      : null;

  if (!items) return null;
  const validItems = items.filter(isParsedLinkGeneration);
  return validItems.length === items.length ? validItems : null;
}

function tryParseJsonWithCommaRepair(text: string): any | null {
  // Repair missing commas between object fields without rewriting adjacent array strings.
  const repaired = text.replace(
    /(\]|\}|"(?:[^"\\]|\\.)*"|-?\d(?:[\d.eE+-])*|true|false|null)(\s*"[^"\n]+"\s*:)/g,
    '$1,$2'
  );
  if (repaired === text) return null;
  try {
    return JSON.parse(repaired);
  } catch {
    return null;
  }
}

function extractBalancedJsonCandidate(text: string): string | null {
  if (text[0] !== '{' && text[0] !== '[') return null;

  const stack: string[] = [text[0]!];
  let inString = false;
  let escaped = false;

  for (let i = 1; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{' || ch === '[') {
      stack.push(ch);
      continue;
    }

    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (stack[stack.length - 1] !== expected) return null;
      stack.pop();
      if (stack.length === 0) return text.slice(0, i + 1);
    }
  }

  return null;
}

function parseBalancedJsonValue(candidate: string): any | null {
  try {
    return JSON.parse(candidate);
  } catch {
    return tryParseJsonWithCommaRepair(candidate);
  }
}

function jsonStartsAtTrimmedLineStart(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  return text.slice(lineStart, index).trim().length === 0;
}

function findLineStartJsonAfter(text: string, index: number): number {
  for (let i = index; i < text.length; i++) {
    if ((text[i] === '{' || text[i] === '[') && jsonStartsAtTrimmedLineStart(text, i)) return i;
  }
  return -1;
}

function isLikelyInlineProseLiteral(text: string, index: number): boolean {
  return !jsonStartsAtTrimmedLineStart(text, index) && !hasPayloadCueBefore(text, index);
}

function collectParseableBalancedJsonCandidates(
  text: string,
  startIndex: number
): Array<{ start: number; parsed: any }> {
  const candidates: Array<{ start: number; parsed: any }> = [];
  for (let i = startIndex; i < text.length; i++) {
    if (text[i] !== '{' && text[i] !== '[') continue;

    const balancedCandidate = extractBalancedJsonCandidate(text.slice(i));
    if (!balancedCandidate) continue;

    const parsed = parseBalancedJsonValue(balancedCandidate);
    if (parsed !== null) candidates.push({ start: i, parsed });

    i += balancedCandidate.length - 1;
  }
  return candidates;
}

function selectBalancedJsonCandidate(text: string, candidates: Array<{ start: number; parsed: any }>): any | null {
  if (candidates.length === 0) return null;

  const payloadCandidate = candidates.find((candidate) => hasPayloadCueBefore(text, candidate.start));
  if (payloadCandidate) return payloadCandidate.parsed;

  const first = candidates[0]!;
  if (candidates.length > 1 && (hasExampleCueBefore(text, first.start) || isLikelyInlineProseLiteral(text, first.start))) {
    const laterPayload = candidates.find((candidate) =>
      !hasExampleCueBefore(text, candidate.start) && !isLikelyInlineProseLiteral(text, candidate.start)
    );
    if (laterPayload) return laterPayload.parsed;
  }

  return first.parsed;
}

function parseJsonCandidate(raw: string): any | null {
  const trimmed = raw.trim();
  const arrStart = trimmed.indexOf('[');
  const objStart = trimmed.indexOf('{');
  if (arrStart === -1 && objStart === -1) return null;

  const start = arrStart === -1 ? objStart : objStart === -1 ? arrStart : Math.min(arrStart, objStart);
  const text = trimmed.slice(start);

  try {
    return JSON.parse(text);
  } catch {
    // Try extracting balanced JSON values before lighter repairs.
  }

  const firstBalancedCandidate = extractBalancedJsonCandidate(text);
  if (firstBalancedCandidate) {
    if (hasExampleCueBefore(trimmed, start) || isLikelyInlineProseLiteral(trimmed, start)) {
      const laterLineStartJson = findLineStartJsonAfter(trimmed, start + firstBalancedCandidate.length);
      if (laterLineStartJson !== -1) {
        const laterParsed = parseJsonCandidate(trimmed.slice(laterLineStartJson));
        if (laterParsed !== null) return laterParsed;
      }
    }
    const balancedParsed = selectBalancedJsonCandidate(
      trimmed,
      collectParseableBalancedJsonCandidates(trimmed, start)
    );
    if (balancedParsed !== null) return balancedParsed;
  }

  const commaRepaired = tryParseJsonWithCommaRepair(text);
  if (commaRepaired !== null) return commaRepaired;

  if (text.startsWith('[')) {
    const lastBrace = text.lastIndexOf('}');
    if (lastBrace > 0) {
      const repaired = text.slice(0, lastBrace + 1) + ']';
      try { return JSON.parse(repaired); } catch { /* continue */ }
    }
    try { return JSON.parse(text.replace(/,\s*$/, '') + ']'); } catch { /* continue */ }
  }

  if (text.startsWith('{')) {
    for (let i = text.length - 1; i > 0; i--) {
      if (text[i] === '}' || text[i] === '"' || text[i] === '0' || text[i] === '1' ||
          text[i] === '2' || text[i] === '3' || text[i] === '4' || text[i] === '5' ||
          text[i] === '6' || text[i] === '7' || text[i] === '8' || text[i] === '9' ||
          text[i] === 'e' || text[i] === 'l') {
        const candidate = text.slice(0, i + 1) + '}';
        try { return JSON.parse(candidate); } catch { /* continue */ }
      }
    }
  }

  return null;
}

function collectFenceBlocks(text: string): Array<{ start: number; end: number; tag: string | null; body: string }> {
  const lines = text.split('\n');
  const fences: Array<{ start: number; end: number; tag: string | null; body: string }> = [];
  let offset = 0;
  let open: { start: number; tag: string | null; bodyLines: string[] } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const lineStart = offset;
    const lineEnd = offset + line.length;

    if (!open) {
      const match = trimmed.match(/^```([^\s`]*)?\s*$/);
      if (match) {
        open = { start: lineStart, tag: match[1] || null, bodyLines: [] };
      }
    } else if (trimmed === '```') {
      fences.push({
        start: open.start,
        end: Math.min(text.length, lineEnd + 1),
        tag: open.tag,
        body: open.bodyLines.join('\n').trim(),
      });
      open = null;
    } else {
      open.bodyLines.push(line);
    }

    offset = lineEnd + 1;
  }

  if (open) {
    fences.push({
      start: open.start,
      end: text.length,
      tag: open.tag,
      body: open.bodyLines.join('\n').trim(),
    });
  }

  return fences;
}

function stripAnyFences(text: string): string {
  const ranges = collectAnyFenceRanges(text);
  if (ranges.length === 0) return text.trim();

  let out = '';
  let cursor = 0;
  for (const range of ranges) {
    out += text.slice(cursor, range.start);
    cursor = range.end;
  }
  out += text.slice(cursor);
  return out.trim();
}

function collectStructuralFences(text: string): Array<{ body: string; isJson: boolean; start: number; end: number }> {
  return collectFenceBlocks(text)
    .filter((fence) => fence.tag === null || fence.tag === 'json')
    .map((fence) => ({
      body: fence.body,
      isJson: fence.tag === 'json',
      start: fence.start,
      end: fence.end,
    }));
}

function collectAnyFenceRanges(text: string): Array<{ start: number; end: number }> {
  return collectFenceBlocks(text).map((fence) => ({ start: fence.start, end: fence.end }));
}

function findFirstJsonStartOutsideFences(
  text: string,
  fences: Array<{ start: number; end: number }>
 ): number {
  let fenceIndex = 0;
  for (let i = 0; i < text.length; i++) {
    while (fenceIndex < fences.length && i >= fences[fenceIndex]!.end) {
      fenceIndex++;
    }
    if (fenceIndex < fences.length) {
      const fence = fences[fenceIndex]!;
      if (i >= fence.start && i < fence.end) {
        i = fence.end - 1;
        continue;
      }
    }
    if (text[i] === '[' || text[i] === '{') return i;
  }
  return -1;
}

function hasExampleCueBefore(text: string, index: number): boolean {
  let end = index;
  while (end > 0 && /\s/.test(text[end - 1]!)) end--;
  const lineStart = text.lastIndexOf('\n', end - 1) + 1;
  const cue = text.slice(lineStart, end).toLowerCase();
  return cue.includes('example') || cue.includes('e.g.') || cue.includes('schema');
}

function hasPayloadCueBefore(text: string, index: number): boolean {
  let end = index;
  while (end > 0 && /\s/.test(text[end - 1]!)) end--;
  const lineStart = text.lastIndexOf('\n', end - 1) + 1;
  const cue = text.slice(lineStart, end).trim().toLowerCase();
  return /^(actual|result|final|answer)(?:\s+(json|answer|response|payload))?[:\-]?$/.test(cue);
}
/**
 * Extract and parse JSON from LLM output, handling:
 * - Markdown code blocks (```json ... ```)
 * - Leading/trailing prose around JSON
 * - Truncated JSON from token limits (repairs arrays/objects)
 */
export function extractJsonFromLLM(raw: string): any | null {
  const text = raw.trim();
  if (!text) return null;

  const fences = collectStructuralFences(text);
  const jsonFences = fences.filter((fence) => fence.isJson);
  const anyFenceRanges = collectAnyFenceRanges(text);
  const outsideJsonStart = findFirstJsonStartOutsideFences(text, anyFenceRanges);
  const outsideLooksLikeExample = outsideJsonStart !== -1 && hasExampleCueBefore(text, outsideJsonStart);
  const outsideLooksLikePayload = outsideJsonStart !== -1 && hasPayloadCueBefore(text, outsideJsonStart);
  const preferredJsonFences = jsonFences.filter((fence) =>
    !hasExampleCueBefore(text, fence.start) &&
    !(text.startsWith('```') && fence.start === fences[0]?.start && outsideLooksLikePayload)
  );
  const preferredUntaggedFences = fences.filter((fence) => !fence.isJson && !hasExampleCueBefore(text, fence.start));
  const firstPreferredJsonFence = preferredJsonFences[0] ?? null;
  const firstPreferredUntaggedFence = preferredUntaggedFences[0] ?? null;
  const untaggedFenceLooksLikeExample = firstPreferredUntaggedFence ? hasExampleCueBefore(text, firstPreferredUntaggedFence.start) : false;
  const outsidePrecedesPreferredJsonFence = !!firstPreferredJsonFence && outsideJsonStart < firstPreferredJsonFence.start;
  const tryOutsideBeforeJsonFences = outsideJsonStart !== -1 &&
    !outsideLooksLikeExample &&
    (!outsidePrecedesPreferredJsonFence || outsideLooksLikePayload);

  if (text.startsWith('```') && fences[0]?.start === 0 && !outsideLooksLikePayload && (fences[0]!.isJson || preferredJsonFences.length === 0)) {
    const parsedLeadingFence = parseJsonCandidate(fences[0]!.body);
    if (parsedLeadingFence !== null) return parsedLeadingFence;
  }

  const tryOutsideFences = () => {
    const withoutFences = stripAnyFences(text);
    if (!withoutFences || withoutFences === text) return null;
    return parseJsonCandidate(withoutFences);
  };

  if (!text.startsWith('```') && !firstPreferredJsonFence && firstPreferredUntaggedFence && outsideLooksLikeExample && !untaggedFenceLooksLikeExample) {
    const parsedUntaggedFence = parseJsonCandidate(firstPreferredUntaggedFence.body);
    if (parsedUntaggedFence !== null) return parsedUntaggedFence;
  }

  if (tryOutsideBeforeJsonFences) {
    const parsedOutsideFences = tryOutsideFences();
    if (parsedOutsideFences !== null) return parsedOutsideFences;
  }

  for (const fence of preferredJsonFences) {
    const parsedJsonFence = parseJsonCandidate(fence.body);
    if (parsedJsonFence !== null) return parsedJsonFence;
  }

  if (!tryOutsideBeforeJsonFences) {
    const parsedOutsideFences = tryOutsideFences();
    if (parsedOutsideFences !== null) return parsedOutsideFences;
  }

  if (fences.length === 0) {
    const parsedRaw = parseJsonCandidate(text);
    if (parsedRaw !== null) return parsedRaw;
  }

  const fallbackFences = preferredJsonFences.length === 0
    ? [
        ...preferredUntaggedFences,
        ...jsonFences.filter((fence) => hasExampleCueBefore(text, fence.start)),
        ...(text.startsWith('```')
          ? fences.slice(1).filter((fence) => !fence.isJson && hasExampleCueBefore(text, fence.start))
          : fences.filter((fence) => !fence.isJson && hasExampleCueBefore(text, fence.start))),
      ]
    : [
        ...jsonFences.filter((fence) => hasExampleCueBefore(text, fence.start)),
        ...(text.startsWith('```')
          ? fences.slice(1).filter((fence) => !fence.isJson)
          : fences.filter((fence) => !fence.isJson)),
      ];
  for (const fence of fallbackFences) {
    const parsedFence = parseJsonCandidate(fence.body);
    if (parsedFence !== null) return parsedFence;
  }

  return null;
}

const notePrompt = (doc: { title: string; collection: string; path: string }, content: string) => `Analyze this document and extract structured memory metadata.

Title: ${doc.title}
Path: ${doc.collection}/${doc.path}

Content:
${content}

Return ONLY a JSON object with three keys:
- "keywords": array of 3 to 7 key concepts or terms of the document
- "tags": array of 2 to 5 categorical labels
- "context": string, 1 or 2 sentences that say what the document records

Return ONLY the JSON object. /no_think`;
const NOTE_PROMPT = notePrompt({ title: "", collection: "", path: "" }, "");

/**
 * Construct a memory note for a document: an extract of its text, or with `CLAWMEM_AMEM_LLM=true` keywords, tags and a context
 * summary by the LLM. Empty when the LLM gave no answer: a later pass asks again. A reply that says nothing about the document
 * is replaced by the extract.
 *
 * @param store - Store instance
 * @param llm - LLM instance
 * @param docId - Document numeric ID
 * @returns Memory note with keywords, tags, and context
 */
export async function constructMemoryNote(
  store: Store,
  llm: LlamaCpp,
  docId: number
): Promise<MemoryNote> {
  try {
    // Get document info. The legacy pre-compaction snapshot is never an enrichment input (62.2).
    const doc = store.db.prepare(`
      SELECT d.collection, d.path, d.title, d.hash, c.doc as body
      FROM documents d
      JOIN content c ON c.hash = d.hash
      WHERE d.id = ? AND d.active = 1 AND ${notLegacyArtifactSql("d", "c.doc")}
    `).get(docId) as { collection: string; path: string; title: string; hash: string; body: string } | null;

    if (!doc) {
      console.log(`[amem] Document ${docId} not found or inactive`);
      return EMPTY_NOTE;
    }

    const extract = extractContext(doc.body, doc.title, doc.path);
    if (!amemUsesLlm()) return { keywords: [], tags: [], context: extract, hash: doc.hash };

    const writer = wholeReplies(llm);
    const prompt = notePrompt(doc, doc.body.slice(0, 2000));
    const parsed = await withRetryAndFeedback({
      initialPrompt: prompt,
      retryPrompt: retryWithout(prompt),
      llm: writer,
      maxTokens: 300,
      temperature: 0.3,
      label: `amem.constructMemoryNote(doc ${docId})`,
      parse: (text) => {
        const reply = parseMemoryNoteFromLLM(text);
        if (!reply) {
          return {
            ok: false,
            error:
              "Response was not the expected JSON object with keywords/tags/context. Return ONLY that JSON object.",
          };
        }
        const context = stripLeadingMarks(reply.context).trim();
        if (context !== "" && repeatsItsPrompt(context, NOTE_PROMPT)) {
          return { ok: false, error: "The context repeats the instructions. Say what this document records." };
        }
        return { ok: true, value: { keywords: ownLabels(reply.keywords, NOTE_PROMPT), tags: ownLabels(reply.tags, NOTE_PROMPT), context } };
      },
    });

    if (!parsed) {
      if (!writer.answered()) return EMPTY_NOTE;
      console.log(`[amem] No usable note for docId ${docId} after retries: its context is an extract`);
      return { keywords: [], tags: [], context: extract, hash: doc.hash };
    }

    return {
      keywords: parsed.keywords,
      tags: parsed.tags,
      context: parsed.context || extract,
      hash: doc.hash,
    };
  } catch (err) {
    console.log(`[amem] Error constructing memory note for docId ${docId}:`, err);
    return EMPTY_NOTE;
  }
}

/**
 * A note carrying no information. Blank entries do not count: the parser preserves
 * whitespace-only strings inside the arrays, so `{keywords: [" "], tags: [], context: " "}`
 * would otherwise be written over NULL and permanently mask the row from backfill.
 * A note with ONE real keyword, tag, or context is information and is kept.
 */
function isEmptyNote(note: MemoryNote): boolean {
  const hasText = (xs: string[]) => xs.some(x => typeof x === "string" && x.trim().length > 0);
  return !hasText(note.keywords) && !hasText(note.tags) && !note.context.trim();
}

/**
 * Store memory note in the documents table.
 * Updates amem_keywords, amem_tags, and amem_context columns.
 *
 * §55.6 D8.2 — FAIL-CLOSED. An empty note is never written, whatever the row currently holds:
 *
 *  - Over a learned note, the empty write destroyed it. `constructMemoryNote` fails OPEN to an
 *    empty note when inference is unavailable, and this write used to be unconditional, so a
 *    transient outage during a routine reindex blanked A-MEM on every document it touched
 *    (measured: `["LEARNED"]` -> `[]` on a reactivation with an identical body).
 *  - Over a NULL row it was worse in a quieter way: it makes a FAILURE indistinguishable from
 *    completed enrichment, and `backfillAmem`'s `amem_keywords IS NULL` predicate then never
 *    retries it. NULL is the retryable state and must survive a failed attempt.
 *
 * @returns whether the note was actually written — so callers cannot report success after a no-op.
 */
export function storeMemoryNote(
  store: Store,
  docId: number,
  note: MemoryNote
): boolean {
  if (isEmptyNote(note)) return false;
  try {
    const result = store.db.prepare(`
      UPDATE documents
      SET amem_keywords = ?,
          amem_tags = ?,
          amem_context = ?
      WHERE id = ?${note.hash === undefined ? "" : " AND hash = ? AND active = 1"}
    `).run(
      JSON.stringify(note.keywords),
      JSON.stringify(note.tags),
      stripLeadingMarks(note.context),                                 // 82.3 D7: a normalised field (model output)
      docId,
      ...(note.hash === undefined ? [] : [note.hash])                  // the document changed meanwhile: its next pass writes the note
    );
    // `.changes` is inflated by the documents_fts triggers and is NOT a row count — but zero
    // is still unambiguous: no row matched, so nothing landed.
    return result.changes > 0;
  } catch (err) {
    console.log(`[amem] Error storing memory note for docId ${docId}:`, err);
    return false;
  }
}

export interface MemoryLink {
  target_id: number;
  link_type: 'semantic' | 'supporting' | 'contradicts';
  confidence: number;
  reasoning: string;
}

function isVectorIndexUnavailable(error: unknown): boolean {
  const message = String((error as any)?.message ?? error).toLowerCase();
  return message.includes("no such table: vectors_vec") ||
    message.includes("no such column: hash_seq") ||
    message.includes("no such column: embedding") ||
    message.includes("no such column: v1.embedding") ||
    message.includes("no such column: v2.embedding") ||
    message.includes("no such function: vec_distance_cosine") ||
    message.includes("no such module: vec0");
}

function isSqlSchemaError(error: unknown): boolean {
  const message = String((error as any)?.message ?? error).toLowerCase();
  return message.includes("no such column:") ||
    message.includes("no such table:") ||
    message.includes("no such function:") ||
    message.includes("no such module:");
}

/** The least cosine similarity of a link that no model typed: the floor of `build_graphs`. */
export const MIN_LINK_SIMILARITY = 0.7;

type LinkNeighbor = { target_id: number; target_hash: string; target_title: string; target_context: string | null; distance: number };

/** Writes one link while both documents are active and hold the content the link was made from. True when a row was added. */
function insertLink(db: Database, source: { id: number; hash: string }, target: LinkNeighbor, type: string, weight: number, metadata: string | null): boolean {
  return db.prepare(`
    INSERT OR IGNORE INTO memory_relations (source_id, target_id, relation_type, weight, metadata, created_at)
    SELECT s.id, t.id, ?, ?, ?, ? FROM documents s, documents t
    WHERE s.id = ? AND s.hash = ? AND s.active = 1 AND t.id = ? AND t.hash = ? AND t.active = 1
  `).run(type, weight, metadata, isoNow(), source.id, source.hash, target.target_id, target.target_hash).changes > 0;
}

const linkPrompt = (source: { title: string; context: string | null }, neighbors: { title: string; context: string | null }[]) => `Analyze the relationship between a source document and its semantic neighbors.

Source Document:
Title: ${source.title}
Context: ${source.context ?? "No context available"}

Semantically Similar Documents:
${neighbors.map((n, i) => `${i + 1}. "${n.title}": ${n.context ?? "No context available"}`).join("\n")}

For each neighbor, determine the relationship type:
- "semantic": General topical similarity, related concepts
- "supporting": Provides evidence, examples, or elaboration for the source
- "contradicts": Presents conflicting information or opposing views

Return ONLY a JSON array with one object for each neighbor. Each object has four keys:
- "target_idx": the neighbor's number
- "link_type": one of the three types
- "confidence": a number from 0.0 to 1.0
- "reasoning": one short sentence that names what the two documents share or where they conflict

Include all ${neighbors.length} neighbors in your response.`;

/**
 * Generate memory links for a document based on semantic similarity.
 * Finds k-nearest neighbors. Each link is a similarity; with `CLAWMEM_AMEM_LLM=true` the LLM types them.
 *
 * @param store - Store instance
 * @param llm - LLM instance
 * @param docId - Source document numeric ID
 * @param kNeighbors - Number of neighbors to find (default 8)
 * @returns Number of links created
 */
export async function generateMemoryLinks(
  store: Store,
  llm: LlamaCpp,
  docId: number,
  kNeighbors: number = 8
): Promise<number> {
  try {
    // Get source document info. The legacy pre-compaction snapshot is never linked, and a note it shaped
    // lends no context until its reset rebuilds it (62.2).
    const sourceDoc = store.db.prepare(`
      SELECT d.id, d.hash, d.title, d.collection, d.path,
        CASE WHEN ${notLegacyTaintedNoteSql("d")} THEN d.amem_context END AS amem_context
      FROM documents d
      WHERE d.id = ? AND d.active = 1 AND ${notLegacyArtifactSql("d")}
    `).get(docId) as { id: number; hash: string; title: string; collection: string; path: string; amem_context: string | null } | null;

    if (!sourceDoc) {
      console.log(`[amem] Source document ${docId} not found or inactive`);
      return 0;
    }

    // Indexing may run before vector tables/embeddings are ready.
    // Degrade quietly here instead of surfacing misleading SQL errors.
    const vecTableExists = !!store.db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='vectors_vec'`
    ).get();
    if (!vecTableExists) return 0;

    // Find k-nearest neighbors using vector similarity
    let neighbors: LinkNeighbor[] = [];
    try {
      const sourceVectorExists = !!store.db.prepare(
        `SELECT 1 FROM vectors_vec WHERE hash_seq = ? LIMIT 1`
      ).get(`${sourceDoc.hash}_0`);
      if (!sourceVectorExists) return 0;

      neighbors = store.db.prepare(`
        SELECT
          d2.id as target_id,
          d2.hash as target_hash,
          d2.title as target_title,
          CASE WHEN ${notLegacyTaintedNoteSql("d2")} THEN d2.amem_context END as target_context,
          vec_distance_cosine(v1.embedding, v2.embedding) as distance
        FROM vectors_vec v1, vectors_vec v2
        JOIN documents d2 ON v2.hash_seq = d2.hash || '_0'
        WHERE v1.hash_seq = ? || '_0'
          AND d2.id != ?
          AND d2.active = 1
          AND ${notLegacyArtifactSql("d2")}
          AND vec_distance_cosine(v1.embedding, v2.embedding) IS NOT NULL
        ORDER BY distance
        LIMIT ?
      `).all(sourceDoc.hash, sourceDoc.id, kNeighbors) as LinkNeighbor[];
      // v0.43.7 (82.2 D4): a NULL distance takes no place (the query excludes it). A row SQL returned whose
      // distance is not usable (an infinity, a value outside [0, 2]) is not a neighbour: skipped and counted.
      const returned = neighbors.length;
      neighbors = neighbors.filter(n => usableDistance(n.distance) !== null);
      if (neighbors.length < returned) {
        console.warn(`[amem] skipped ${returned - neighbors.length} neighbour row(s) of docId ${docId} whose distance is not usable; \`clawmem doctor\` lists the stored vectors`);
      }
    } catch (error) {
      if (isVectorIndexUnavailable(error)) return 0;
      throw error;
    }

    if (neighbors.length === 0) {
      console.log(`[amem] No neighbors found for docId ${docId}`);
      return 0;
    }

    if (!amemUsesLlm()) {
      let created = 0;
      for (const neighbor of neighbors) {
        const similarity = 1 - usableDistance(neighbor.distance)!;
        if (similarity > MIN_LINK_SIMILARITY && insertLink(store.db, sourceDoc, neighbor, 'semantic', similarity, null)) created++;
      }
      return created;
    }

    const prompt = linkPrompt(
      { title: sourceDoc.title, context: shownContext(sourceDoc.amem_context) },
      neighbors.map(n => ({ title: n.target_title, context: shownContext(n.target_context) })),
    );
    const ownWords = linkPrompt({ title: "", context: "" }, neighbors.map(() => ({ title: "", context: "" })));
    const parsed = await withRetryAndFeedback({
      initialPrompt: prompt,
      retryPrompt: retryWithout(prompt),
      llm: wholeReplies(llm),
      maxTokens: 500,
      temperature: 0.3,
      label: `amem.generateMemoryLinks(doc ${docId})`,
      parse: (text) => {
        const linkGen = parseLinkGenerationFromLLM(text);
        if (!linkGen) {
          return {
            ok: false,
            error:
              "Response was not the expected JSON array of link objects (target_idx, link_type, confidence, reasoning). Return ONLY that JSON array.",
          };
        }
        if (linkGen.some(link => isExampleReasoning(link.link_type, link.reasoning) || repeatsItsPrompt(stripLeadingMarks(link.reasoning).trim(), ownWords))) {
          return { ok: false, error: "A reasoning repeats the instructions. Name what the two documents share or where they conflict." };
        }
        return { ok: true, value: linkGen };
      },
    });

    if (!parsed) {
      console.log(`[amem] Invalid/unparseable JSON for link generation docId ${docId} after retries`);
      return 0;
    }


    // Insert links into memory_relations
    let linksCreated = 0;
    const linkedTargetIndexes = new Set<number>();

    for (const link of parsed) {
      const neighbor = neighbors[link.target_idx - 1];
      if (!neighbor) {
        console.log(`[amem] Skipping out-of-range link target ${link.target_idx} for docId ${docId}`);
        continue;
      }
      if (linkedTargetIndexes.has(link.target_idx)) {
        console.log(`[amem] Skipping duplicate link target ${link.target_idx} for docId ${docId}`);
        continue;
      }
      linkedTargetIndexes.add(link.target_idx);

      const metadata = JSON.stringify({ reasoning: stripLeadingMarks(link.reasoning) });
      if (insertLink(store.db, sourceDoc, neighbor, link.link_type, link.confidence, metadata)) linksCreated++;
    }

    console.log(`[amem] Created ${linksCreated} links for docId ${docId}`);
    return linksCreated;
  } catch (err) {
    if (isSqlSchemaError(err) && !isVectorIndexUnavailable(err)) {
      throw err;
    }
    console.log(`[amem] Error generating memory links for docId ${docId}:`, err);
    return 0;
  }
}

const evolutionPrompt = (memory: { title: string; keywords: string[]; tags: string[]; context: string }, evidence: string) => `Analyze if a memory note should evolve based on new evidence from linked documents.

Current Memory:
Title: ${memory.title}
Keywords: ${JSON.stringify(memory.keywords)}
Tags: ${JSON.stringify(memory.tags)}
Context: ${memory.context}

Linked Evidence:
${evidence}

Determine if the memory should evolve based on:
1. New contradictory information that changes understanding
2. Supporting evidence that strengthens or refines the context
3. New concepts that should be incorporated

Return ONLY a JSON object with five keys:
- "should_evolve": true or false
- "new_keywords": the updated keyword list, 3 to 7 items, empty when nothing changes
- "new_tags": the updated tags, 2 to 5 items, empty when nothing changes
- "new_context": string, 1 or 2 sentences that say what the memory records now, empty when nothing changes
- "reasoning": string, one sentence that says why

Return ONLY the JSON object. /no_think`;
const EVOLUTION_PROMPT = evolutionPrompt({ title: "", keywords: [], tags: [], context: "" }, "");

export interface MemoryEvolution {
  should_evolve: boolean;
  new_keywords: string[];
  new_tags: string[];
  new_context: string;
  reasoning: string;
}

/**
 * Evolve a memory note based on new evidence from linked neighbors.
 * Tracks evolution history in memory_evolution table.
 *
 * @param store - Store instance
 * @param llm - LLM instance
 * @param memoryId - Memory document numeric ID
 * @param triggeredBy - Document ID that triggered this evolution
 * @returns True if evolution occurred, false otherwise
 */
export async function evolveMemories(
  store: Store,
  llm: LlamaCpp,
  memoryId: number,
  triggeredBy: number
): Promise<boolean> {
  // A note is never evidence for itself (62.2: a self-triggered entry is also the shape a reset marker takes).
  if (memoryId === triggeredBy) return false;
  if (!amemUsesLlm()) return false;
  try {
    // Get current memory state. Neither the memory nor any evidence below is the legacy
    // pre-compaction snapshot, or a note it shaped that no reset has rebuilt yet (62.2).
    const readMemory = store.db.prepare(`
      SELECT id, hash, title, amem_keywords, amem_tags, amem_context
      FROM documents
      WHERE id = ? AND active = 1 AND ${notLegacyArtifactSql("documents")} AND ${notLegacyTaintedNoteSql("documents")}
    `);
    const memory = readMemory.get(memoryId) as {
      id: number;
      hash: string;
      title: string;
      amem_keywords: string | null;
      amem_tags: string | null;
      amem_context: string | null;
    } | null;

    const currentContext = shownContext(memory?.amem_context);
    if (!memory || !currentContext) {
      console.log(`[amem] Memory ${memoryId} not found or has no context`);
      return false;
    }

    // Get linked neighbors for context
    const evidenceRows = store.db.prepare(`
      SELECT
        d.id,
        d.hash,
        d.title,
        d.amem_context,
        mr.relation_type,
        ${relWeightSql("mr")} AS weight
      FROM memory_relations mr
      JOIN documents d ON d.id = mr.target_id
      WHERE mr.source_id = ?
        AND d.active = 1
        AND d.amem_context IS NOT NULL
        AND ${notLegacyArtifactSql("d")}
        AND ${notLegacyTaintedNoteSql("d")}
      ORDER BY ${relWeightSql("mr")} DESC
    `);
    const readEvidence = () => (evidenceRows.all(memoryId) as Array<{
      id: number;
      title: string;
      amem_context: string;
      relation_type: string;
      weight: number;
    }>).filter(n => shownContext(n.amem_context) !== null).slice(0, 5);
    const neighbors = readEvidence();

    if (neighbors.length === 0) {
      console.log(`[amem] No linked neighbors for memory ${memoryId}`);
      return false;
    }

    const evidence = neighbors.map((n, idx) =>
      `${idx + 1}. [${n.relation_type}, conf=${n.weight.toFixed(2)}] "${n.title}": ${n.amem_context}`
    ).join('\n');

    const prompt = evolutionPrompt(
      { title: memory.title, keywords: storedLabels(memory.amem_keywords), tags: storedLabels(memory.amem_tags), context: currentContext }, evidence,
    );
    const evolution = await withRetryAndFeedback<MemoryEvolution>({
      initialPrompt: prompt,
      retryPrompt: retryWithout(prompt),
      llm: wholeReplies(llm),
      maxTokens: 400,
      temperature: 0.4,
      label: `amem.evolveMemories(memory ${memoryId})`,
      parse: (text) => {
        const value = extractJsonFromLLM(text) as MemoryEvolution | null;
        if (!value || typeof value.should_evolve !== "boolean") {
          return {
            ok: false,
            error:
              'Response was not the expected JSON object with a boolean "should_evolve" field. Return ONLY that JSON object.',
          };
        }
        // Structural validation of the evolution payload lives INSIDE the
        // parse closure so a malformed should_evolve=true response triggers a
        // corrective retry instead of a silent post-loop rejection.
        if (value.should_evolve &&
            (!Array.isArray(value.new_keywords) ||
             !Array.isArray(value.new_tags) ||
             typeof value.new_context !== "string" ||
             typeof value.reasoning !== "string")) {
          return {
            ok: false,
            error:
              'When "should_evolve" is true, the object must include "new_keywords" (array), "new_tags" (array), "new_context" (string), and "reasoning" (string). Return ONLY the corrected JSON object.',
          };
        }
        if (!value.should_evolve) return { ok: true, value };
        const new_context = stripLeadingMarks(value.new_context).trim();
        if (new_context === "" || repeatsItsPrompt(new_context, EVOLUTION_PROMPT)) {
          return { ok: false, error: 'The "new_context" says nothing about the memory. Say what it records now.' };
        }
        const reasoning = stripLeadingMarks(value.reasoning).trim();
        if (repeatsItsPrompt(reasoning, EVOLUTION_PROMPT)) {
          return { ok: false, error: 'The "reasoning" repeats the instructions. Say why the memory changes.' };
        }
        return {
          ok: true,
          value: { ...value, new_context, reasoning, new_keywords: ownLabels(value.new_keywords, EVOLUTION_PROMPT), new_tags: ownLabels(value.new_tags, EVOLUTION_PROMPT) },
        };
      },
    });

    if (!evolution) {
      console.log(`[amem] Invalid evolution JSON for memory ${memoryId} after retries`);
      return false;
    }

    if (!evolution.should_evolve) {
      console.log(`[amem] No evolution needed for memory ${memoryId}`);
      return false;
    }

    // Payload structure already validated inside the parse closure (§13.1).

    // Get current version number
    const versionRow = store.db.prepare(`
      SELECT COALESCE(MAX(version), 0) as max_version
      FROM memory_evolution
      WHERE memory_id = ?
    `).get(memoryId) as { max_version: number } | null;

    const nextVersion = (versionRow?.max_version || 0) + 1;

    // Perform transactional update
    const updateStmt = store.db.prepare(`
      UPDATE documents
      SET amem_keywords = ?,
          amem_tags = ?,
          amem_context = ?
      WHERE id = ?
    `);

    // Stamped with this version's writer (62.2): an unstamped entry after the upgrade marks an older writer.
    // 82.3 D7: previous_context is a copy of the stored context — bound as its bytes (`?T`)
    const historySql = `
      INSERT INTO memory_evolution (
        memory_id,
        triggered_by,
        version,
        previous_keywords,
        new_keywords,
        previous_context,
        new_context,
        reasoning,
        writer
      ) VALUES (?, ?, ?, ?, ?, ?T, ?, ?, '${EVOLUTION_WRITER}')
    `;

    // 82.3 D7: the context and the reasoning are normalised fields (model output): no leading byte-order mark.
    const newContext = stripLeadingMarks(evolution.new_context);
    try {
      store.db.exec("BEGIN IMMEDIATE");

      if (JSON.stringify([readMemory.get(memoryId), readEvidence()]) !== JSON.stringify([memory, neighbors])) {
        // The document, its note or the evidence changed while the model answered: the answer is about something that is gone.
        store.db.exec("ROLLBACK");
        console.log(`[amem] Memory ${memoryId} changed meanwhile; its evolution is dropped`);
        return false;
      }
      updateStmt.run(
        JSON.stringify(evolution.new_keywords),
        JSON.stringify(evolution.new_tags),
        newContext,
        memoryId
      );

      runExact(store.db, historySql, [
        memoryId,
        triggeredBy,
        nextVersion,
        memory.amem_keywords,
        JSON.stringify(evolution.new_keywords),
        memory.amem_context,
        newContext,
        stripLeadingMarks(evolution.reasoning),
      ]);

      store.db.exec("COMMIT");
      console.log(`[amem] Evolved memory ${memoryId} to version ${nextVersion}`);
      return true;
    } catch (err) {
      store.db.exec("ROLLBACK");
      console.log(`[amem] Transaction failed for memory ${memoryId}:`, err);
      return false;
    }
  } catch (err) {
    console.log(`[amem] Error evolving memory ${memoryId}:`, err);
    return false;
  }
}

/**
 * Post-index enrichment orchestrator.
 * Runs A-MEM processing after document indexing.
 *
 * For new documents:
 *   - Construct memory note
 *   - Generate memory links
 *   - Evolve memories based on new evidence
 *
 * For updated documents:
 *   - Refresh memory note only (skip links/evolution to avoid churn)
 *
 * All operations are non-fatal and gated by CLAWMEM_ENABLE_AMEM feature flag.
 *
 * @param store - Store instance
 * @param llm - LLM instance
 * @param docId - Document numeric ID
 * @param isNew - True if this is a new document, false if update
 */
/**
 * Outcome of one post-index enrichment attempt. The metric is the NOTE WRITE
 * — the one phase every enrichment attempt runs — and callers label it as
 * such ("✎stored/attempted notes"), never as whole-pipeline success (codex
 * turn-2 finding 1). "stored" means the note was durably written, and holds
 * even when a LATER phase (entities/links/evolution) fails — those failures
 * keep their own log lines. "empty" means the note phase produced nothing
 * usable (outage, squatted endpoint, refused empty note) — the state issue
 * #24 showed can persist invisibly, so callers aggregate these into the
 * update summary instead of letting per-doc log lines be the only trace.
 * "error" is reserved for a failure BEFORE a note could be stored.
 */
export type EnrichOutcome = "stored" | "empty" | "disabled" | "error";

export async function postIndexEnrich(
  store: Store,
  llm: LlamaCpp,
  docId: number,
  isNew: boolean
): Promise<EnrichOutcome> {
  // Hoisted so the outer catch can report a durably-stored note as "stored"
  // even when a later phase throws — the metric describes the note write.
  let noteStored = false;
  try {
    // Check feature flag
    if (Bun.env.CLAWMEM_ENABLE_AMEM === 'false') {
      return "disabled";
    }

    console.log(`[amem] Starting enrichment for docId ${docId} (isNew=${isNew})`);

    // Step 1: Construct and store memory note (always attempted)
    const note = await constructMemoryNote(store, llm, docId);
    // §55.6 D8.2: report what actually happened. An empty note is refused, and saying
    // "Completed note refresh" after a refused write is how a silent inference outage used to
    // read as success in the logs.
    noteStored = storeMemoryNote(store, docId, note);
    if (!noteStored) {
      // "note phase", not "enrichment": for new documents the entity and link
      // phases still run below and can succeed — the note-write metric must
      // not be narrated as whole-pipeline failure (codex turn-3 finding 1).
      console.log(`[amem] No note stored for docId ${docId} (note phase produced nothing — existing note, if any, left intact)`);
    }

    // For updated documents, stop here to avoid churn
    if (!isNew) {
      console.log(
        noteStored
          ? `[amem] Completed note refresh for docId ${docId}`
          : `[amem] Note refresh for docId ${docId} made no change`,
      );
      return noteStored ? "stored" : "empty";
    }

    // Step 2: Entity extraction + resolution + co-occurrence (new documents only)
    try {
      const entityCount = await enrichDocumentEntities(store.db, llm, docId);
      if (entityCount > 0) {
        console.log(`[amem] Resolved ${entityCount} entities for docId ${docId}`);
      }
    } catch (err) {
      console.log(`[amem] Entity enrichment failed for docId ${docId}:`, err);
    }

    // Step 3: Generate memory links (new documents only)
    const linksCreated = await generateMemoryLinks(store, llm, docId);
    console.log(`[amem] Created ${linksCreated} links for docId ${docId}`);

    // Step 4: Evolve memories based on new evidence (new documents only)
    // The new document triggers evolution of its linked neighbors
    if (linksCreated > 0) {
      // Get neighbors this new document links to (outbound links from generateMemoryLinks)
      const neighbors = store.db.prepare(`
        SELECT DISTINCT target_id
        FROM memory_relations
        WHERE source_id = ?
      `).all(docId) as Array<{ target_id: number }>;

      for (const neighbor of neighbors) {
        await evolveMemories(store, llm, neighbor.target_id, docId);
      }
    }

    console.log(`[amem] Completed full enrichment for docId ${docId}`);
    return noteStored ? "stored" : "empty";
  } catch (err) {
    console.log(`[amem] Error in postIndexEnrich for docId ${docId}:`, err);
    // A stored note stays "stored": the metric is the note write, and a
    // later-phase failure must not erase a durable write from the count
    // (codex turn-2 finding 1). "error" = nothing was stored before the throw.
    return noteStored ? "stored" : "error";
  }
}

/**
 * Observation with document ID for causal inference and SPO triple extraction.
 *
 * Populated by the decision-extractor hook after an observation is successfully
 * persisted. Consumed by:
 *   - `runCausalStep` (causal-writer) — uses docId + facts
 *   - `insertObservationTriples` (decision-extractor) — uses docId + obsType + triples
 */
export interface ObservationWithDoc {
  docId: number;
  facts: string[];
  obsType?: string;
  triples?: Array<{ subject: string; predicate: string; object: string }>;
}