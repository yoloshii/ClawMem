/**
 * `clawmem repair notes` (v0.45.0): what v0.44 and earlier stored when the model gave back the example values of a prompt.
 * No model is called and no document text changes.
 *
 * - A note whose context is an example, or whose keywords and tags all are, was not written about its document: it becomes an
 *   extract. A note with a context of its own keeps it and loses only the example labels.
 * - A link whose reasoning starts with the example "Brief explanation" was typed by its place in the list. It becomes a similarity
 *   when the two documents are near enough, else it goes. A contradiction counts only with that example alone as its reasoning.
 */

import type { Database } from "bun:sqlite";
import { MIN_LINK_SIMILARITY } from "./amem.ts";
import { extractContext, isExampleContext, isExampleReasoning, onlyExampleLabels, shownContext } from "./amem-note.ts";
import { isoNow } from "./clock.ts";
import { notLegacyArtifactSql } from "./compaction-state.ts";
import { assertLeaseHeld, EmbedLeaseLostError, type LeaseGuard } from "./store.ts";
import { usableDistance } from "./vector-guard.ts";

export type NoteRepairReport = {
  run: boolean;
  notes: { example: number; rewritten: number; labelsCleared: number };
  links: { example: number; similarity: number; removed: number };
};

type LinkRow = { id: number; source_id: number; target_id: number; type: string; reasoning: string };
/** Candidates; `isExampleReasoning` decides, as it does for a new link. */
const LINKS = `SELECT rowid AS id, source_id, target_id, relation_type AS type, json_extract(metadata, '$.reasoning') AS reasoning FROM memory_relations
  WHERE rowid > ? AND relation_type IN ('semantic', 'supporting', 'contradicts') AND json_valid(metadata)
    AND json_extract(metadata, '$.reasoning') LIKE '%brief explanation%' ORDER BY rowid LIMIT ?`;
const BATCH = 200;

type NoteRow = { id: number; keywords: string | null; tags: string | null; context: string | null };

/** What an old example left in a note: all of it (`note`), only labels beside a context of its own (`labels`), or nothing. */
function exampleIn(row: NoteRow): "note" | "labels" | null {
  if (isExampleContext(row.context ?? "")) return "note";
  // Labels count only when the whole list is examples: "tag1" beside real labels may be a name.
  if (!onlyExampleLabels(row.keywords) && !onlyExampleLabels(row.tags)) return null;
  return shownContext(row.context) === null ? "note" : "labels";
}

const NOTES = `SELECT id, amem_keywords AS keywords, amem_tags AS tags, amem_context AS context FROM documents
  WHERE id > ? AND (amem_context IS NOT NULL OR amem_keywords IS NOT NULL OR amem_tags IS NOT NULL) AND ${notLegacyArtifactSql("documents")} ORDER BY id LIMIT ?`;

export function countExampleNotes(db: Database): { notes: number; links: number } {
  let notes = 0;
  for (const row of db.prepare(NOTES).iterate(0, -1) as Iterable<NoteRow>) if (exampleIn(row)) notes++;
  let links = 0;
  for (const row of db.prepare(LINKS).iterate(0, -1) as Iterable<LinkRow>) if (isExampleReasoning(row.type, row.reasoning)) links++;
  return { notes, links };
}

/**
 * `between` runs after each batch (200 rows looked at), which is one transaction, so other writers get their turn; it returns false to stop. `leaseGuard`
 * is the embedding lease, checked in each transaction: while an embed replaces the vectors, a link would seem to have none.
 */
export async function repairNotes(
  db: Database, opts: { run: boolean; leaseGuard?: LeaseGuard; between?: () => Promise<boolean> },
): Promise<NoteRepairReport & { stopped?: true }> {
  const found = countExampleNotes(db);
  const report: NoteRepairReport = {
    run: opts.run,
    notes: { example: found.notes, rewritten: 0, labelsCleared: 0 },
    links: { example: found.links, similarity: 0, removed: 0 },
  };
  if (!opts.run) return report;
  const between = opts.between ?? (async () => true);

  /** One batch as one transaction; the last row id it looked at, null at the end, "lost" when the lease is another process's. */
  const batch = (work: () => number | null): number | null | "lost" => {
    try {
      return db.transaction(() => { assertLeaseHeld(db, opts.leaseGuard); return work(); }).immediate();
    } catch (err) {
      if (err instanceof EmbedLeaseLostError) return "lost";
      throw err;
    }
  };
  const next = db.prepare(NOTES);
  const text = db.prepare(`SELECT d.title, d.path, c.doc AS body FROM documents d JOIN content c ON c.hash = d.hash WHERE d.id = ?`);
  const setNote = db.prepare(`UPDATE documents SET amem_keywords = ?, amem_tags = ?, amem_context = ? WHERE id = ?`);
  const setLabels = db.prepare(`UPDATE documents SET amem_keywords = ?, amem_tags = ? WHERE id = ?`);
  for (let after = 0; ;) {
    const last = batch(() => {
      const rows = next.all(after, BATCH) as NoteRow[];
      for (const row of rows) {
        const example = exampleIn(row);
        if (!example) continue;
        const [keywords, tags] = [row.keywords, row.tags].map(json => (json === null || onlyExampleLabels(json) ? "[]" : json));
        if (example === "labels") {
          setLabels.run(keywords!, tags!, row.id);
          report.notes.labelsCleared++;
          continue;
        }
        const doc = text.get(row.id) as { title: string; path: string; body: string } | null;
        if (!doc) continue;
        setNote.run(keywords!, tags!, extractContext(doc.body, doc.title, doc.path), row.id);
        report.notes.rewritten++;
      }
      return rows.length > 0 ? rows[rows.length - 1]!.id : null;
    });
    if (last === "lost") return { ...report, stopped: true };
    if (last === null) break;
    after = last;
    if (!(await between())) return { ...report, stopped: true };
  }

  const vectors = !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vectors_vec'`).get();
  const nextLinks = db.prepare(LINKS);
  const distanceOf = vectors ? db.prepare(`
    SELECT vec_distance_cosine(a.embedding, b.embedding) AS distance
    FROM documents s, documents t, vectors_vec a, vectors_vec b
    WHERE s.id = ? AND t.id = ? AND s.active = 1 AND t.active = 1 AND ${notLegacyArtifactSql("s")} AND ${notLegacyArtifactSql("t")}
      AND a.hash_seq = s.hash || '_0' AND b.hash_seq = t.hash || '_0'
  `) : null;
  const removeLink = db.prepare(`DELETE FROM memory_relations WHERE rowid = ?`);
  const addLink = db.prepare(`INSERT OR IGNORE INTO memory_relations (source_id, target_id, relation_type, weight, created_at) VALUES (?, ?, 'semantic', ?, ?)`);
  for (let after = 0; ;) {
    const last = batch(() => {
      const rows = nextLinks.all(after, BATCH) as LinkRow[];
      for (const row of rows) {
        if (!isExampleReasoning(row.type, row.reasoning)) continue;
        const distance = usableDistance((distanceOf?.get(row.source_id, row.target_id) as { distance: unknown } | null | undefined)?.distance);
        removeLink.run(row.id);
        const added = distance !== null && 1 - distance > MIN_LINK_SIMILARITY &&
          addLink.run(row.source_id, row.target_id, 1 - distance, isoNow()).changes > 0;
        if (added) report.links.similarity++; else report.links.removed++;
      }
      return rows.length > 0 ? rows[rows.length - 1]!.id : null;
    });
    if (last === "lost") return { ...report, stopped: true };
    if (last === null) break;
    after = last;
    if (!(await between())) return { ...report, stopped: true };
  }
  return report;
}
