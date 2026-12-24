/**
 * What an A-MEM note holds when no model writes it, and how to tell the example values that the prompts of v0.44 and earlier
 * showed ("Brief summary of the document.", "keyword1") from a note. The stock 1.7B model answered with those values.
 */

import { basename } from "path";
import { repeatsPrompt } from "./schema-placeholder.ts";
import { stripLeadingMarks } from "./text-policy.ts";

const EXAMPLE_CONTEXTS = new Set([
  "brief summary of the document", "brief summary of what this document is about", "updated context summary", "updated context incorporating new evidence",
]);
const EXAMPLE_LABEL = /^(?:(?:keyword|tag)\d+|3-7 key concepts or terms|2-5 categorical labels|keyword1, keyword2, keyword3)$/i;

/** True for an example context, alone or with the tail the stock model puts after its full stop ("….: how-it-works"). */
export function isExampleContext(context: string): boolean {
  const plain = stripLeadingMarks(context).trim().replace(/\s+/g, " ").toLowerCase();
  return plain.startsWith("brief summary of the document.:") || EXAMPLE_CONTEXTS.has(plain.replace(/[.:]+$/, ""));
}

/** True when a link's reasoning is the example "Brief explanation", which the stock model also continued ("… of the document's content"). A contradiction is judged only by the example alone. */
export function isExampleReasoning(type: string, reasoning: string): boolean {
  const plain = stripLeadingMarks(reasoning).trim();
  return (type === "contradicts" ? /^brief explanation[\s.]*$/i : /^brief explanation\b/i).test(plain);
}

/** The labels without the prompts' example values, empty ones and repeats; with `prompt`, also without its phrases. */
export function ownLabels(labels: readonly unknown[], prompt?: string): string[] {
  const kept = labels.filter((l): l is string => typeof l === "string").map(l => stripLeadingMarks(l).trim())
    .filter(l => /[^\s\p{P}]/u.test(l) && !EXAMPLE_LABEL.test(l) && !(prompt !== undefined && l.split(/\s+/).length >= 3 && repeatsPrompt(l, prompt)));
  return [...new Set(kept)];
}

/** True when a stored JSON list holds examples and nothing else. */
export function onlyExampleLabels(json: string | null): boolean {
  try {
    const labels = JSON.parse(json ?? "[]");
    return Array.isArray(labels) && labels.length > 0 && labels.every(l => typeof l === "string" && EXAMPLE_LABEL.test(l.trim()));
  } catch {
    return false;
  }
}

/** The labels of a stored JSON column that say something about the document. */
export function storedLabels(json: string | null): string[] {
  try {
    const labels = JSON.parse(json ?? "[]");
    return Array.isArray(labels) ? ownLabels(labels) : [];
  } catch {
    return [];
  }
}

/** A stored context as a prompt may show it; null for an empty one and for an example. */
export function shownContext(context: string | null | undefined): string | null {
  return !context || context.trim() === "" || isExampleContext(context) ? null : context;
}

/** True when a model's text gives back the prompt it answers, what stands there for a missing context, or an example of an old prompt. */
export function repeatsItsPrompt(text: string, prompt: string): boolean {
  return isExampleContext(text) || /^(?:no context available|explanation of why evolution occurred)[\s.]*$/i.test(text.trim()) || repeatsPrompt(text, prompt);
}

const MAX_EXTRACT = 300;

/** At most 300 characters: whole sentences when one ends in reach, else whole words and an ellipsis. */
function shorten(text: string): string {
  if (text.length <= MAX_EXTRACT) return text;
  const head = text.slice(0, MAX_EXTRACT);
  const ends = [...head.matchAll(/[.!?](?=\s)/g)].map(m => m.index! + 1).filter(end => end >= 40);
  if (ends.length > 0) return head.slice(0, ends[ends.length - 1]);
  const space = head.lastIndexOf(" ");
  return `${(space > 40 ? head.slice(0, space) : head.slice(0, MAX_EXTRACT - 1)).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/**
 * The first prose of a document, or its title, or its file name: the context of a note that no model writes. Never empty, so
 * the backfill, which selects documents without a note, does not meet the document again.
 */
export function extractContext(body: string, title: string, path: string): string {
  const text = stripLeadingMarks(body.slice(0, 20_000)).replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "").replace(/<!--[\s\S]*?(?:-->|$)/g, "\n");
  const paragraphs: string[] = [""];
  let fence: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const mark = /^(`{3,}|~{3,})/.exec(line)?.[1]?.[0];
    if (mark && (fence === null || fence === mark)) { fence = fence === null ? mark : null; paragraphs.push(""); continue; }
    if (fence !== null) continue;
    // A heading, a table row, a rule, or the "Session: … | Date: …" line ClawMem writes: no prose.
    if (line === "" || /^(?:#{1,6}(?:\s|$)|\||[-*_=\s]+$|Session: `)/.test(line)) { paragraphs.push(""); continue; }
    const words = line.replace(/^(?:>\s*|[-*+]\s+|\d+[.)]\s+)+/, "");
    paragraphs[paragraphs.length - 1] += (paragraphs[paragraphs.length - 1] ? " " : "") + words;
  }
  let prose = "";
  for (const p of paragraphs) {
    if (!/\p{L}/u.test(p) || isExampleContext(p)) continue;
    prose += (prose ? " " : "") + p;
    if (prose.length >= 60) break;
  }
  for (const candidate of [prose, title, basename(path)]) {
    const context = shorten(candidate.replace(/^[\s\uFEFF\uFFFE]+/, "").replace(/\s+/g, " ").trim());
    if (/[\p{L}\p{N}]/u.test(context) && !isExampleContext(context)) return context;
  }
  return `Document ${path}`.slice(0, MAX_EXTRACT);
}
