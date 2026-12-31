/**
 * Neighbours of a document, for MCP `find_similar` and for `memory_retrieve`'s discovery mode when the question names one.
 */
import { DEFAULT_EMBED_MODEL, type Store } from "./store.ts";
import { notLegacyArtifactSql } from "./compaction-state.ts";
import { trimSpace } from "./entity.ts";

export interface SimilarReference {
  filepath: string;
  title: string;
  body: string;
}

/** Vector neighbours of a document (its title and the start of its text), without the document itself. */
export async function searchSimilarTo(store: Store, ref: SimilarReference, limit: number, excludeCollections: string[] | undefined): Promise<Awaited<ReturnType<Store["searchVecDetailed"]>>> {
  const det = await store.searchVecDetailed(`${ref.title}\n${ref.body.slice(0, 1000)}`, DEFAULT_EMBED_MODEL, limit + 1, { excludeCollections });
  return { ...det, results: det.results.filter(r => r.filepath !== ref.filepath).slice(0, limit) };
}

const THINGS = "(?:notes?|docs?|documents?)";
/**
 * The WHOLE question must be one of these. Anything besides — a negation, a second clause — is not a question for the
 * neighbours of X. A space here stands for any run of white space, never a byte-order mark: X is an identifier, taken as
 * it was typed.
 */
const SUBJECT_FORMS = [
  `(?:what else|what other ${THINGS}|anything(?: else)?|show me (?:${THINGS}|anything)|${THINGS})(?: is| are| that is| that are)? (?:related|similar) to (.+)`,
  `(?:what else|what other ${THINGS}|anything(?: else)?) relates? to (.+)`,
  `(?:related|similar) to (.+)`,
  `(?:show me )?more like (.+)`,
].map(form => new RegExp(`^${form.replaceAll(" ", "[^\\S\\uFEFF]+")}$`, "i"));

/** X of "what else relates to X?"; null for every other question. What stands between quote marks is X to the letter. */
export function discoverySubject(query: string): string | null {
  const q = trimSpace(trimSpace(query).replace(/\?$/, ""));
  for (const form of SUBJECT_FORMS) {
    const x = form.exec(q)?.[1];
    if (x) return /^(["'`])(.+)\1$/.exec(x)?.[2] ?? x;
  }
  return null;
}

/**
 * The one document the question names: by docid, by exact path (`collection/path` or `clawmem://…`) or by title. Two
 * candidates are none. Only documents the caller's own policy shows count: an inferred name never opens a collection
 * that the caller left out.
 */
export function resolveDiscoverySubject(store: Store, query: string, excludeCollections: string[] | undefined): (SimilarReference & { displayPath: string }) | null {
  const x = discoverySubject(query);
  if (!x) return null;
  const excluded = excludeCollections ?? [];
  const find = (where: string, value: string) => store.db.prepare(`
    SELECT d.collection, d.path, d.title, c.doc AS body FROM documents d JOIN content c ON c.hash = d.hash
    WHERE d.active = 1 AND d.invalidated_at IS NULL AND ${notLegacyArtifactSql("d")}
      ${excluded.length > 0 ? `AND d.collection NOT IN (${excluded.map(() => "?").join(",")})` : ""}
      AND ${where} LIMIT 2
  `).all(...excluded, value) as { collection: string; path: string; title: string | null; body: string }[];

  const docid = /^#?([0-9a-f]{6,64})$/i.exec(x)?.[1]?.toLowerCase();
  let hits = docid ? find("substr(d.hash, 1, " + docid.length + ") = ?", docid) : [];
  if (hits.length === 0) hits = find("d.collection || '/' || d.path = ?", x.replace(/^clawmem:\/\//, ""));
  if (hits.length === 0) hits = find("lower(d.title) = lower(?)", x);
  if (hits.length !== 1) return null;

  // From the row itself: resolving the path once more would read a trailing ":12" as a line number.
  const doc = hits[0]!, displayPath = `${doc.collection}/${doc.path}`;
  return { filepath: `clawmem://${displayPath}`, title: doc.title || displayPath, body: doc.body, displayPath };
}
