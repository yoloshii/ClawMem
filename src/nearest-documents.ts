/**
 * The documents nearest to one document, by the cosine distance of their first fragments: what an A-MEM link is made from.
 *
 * On a vault whose health check found no damaged vector, sqlite-vec's KNN query answers it: the nearest fragments of the whole
 * index, deeper each round, until the list is full. Every fragment it did not return is at least as far as the last one it
 * did, so a full list is the right one.
 *
 * Otherwise one statement compares every document. That is right on any vault, and on a large one it takes most of a
 * minute, in which the process does nothing else. A damaged vector can hide others from a KNN query with nothing in the
 * reply to show it (vector-health-verdict.ts), and a link is written once: a list that is only probably right will not do.
 *
 * Synchronous, in one read transaction, the verdict included: a distance between a vector of before an embed run and one of
 * after it means nothing.
 */
import type { Database } from "bun:sqlite";
import { notLegacyArtifactSql, notLegacyTaintedNoteSql } from "./compaction-state.ts";
import { usableDistance } from "./vector-guard.ts";
import { healthStatusOf, readHealthRow } from "./vector-health-verdict.ts";

export type NearDocument = { target_id: number; target_hash: string; target_title: string; target_context: string | null; distance: number };

/** The depths of the KNN rounds; sqlite-vec takes no `k` above 4096. */
const DEPTHS = [64, 512, 4096];

const COLUMNS = `d2.id AS target_id, d2.hash AS target_hash, d2.title AS target_title,
  CASE WHEN ${notLegacyTaintedNoteSql("d2")} THEN d2.amem_context END AS target_context`;
const ELIGIBLE = `d2.id != ? AND d2.active = 1 AND ${notLegacyArtifactSql("d2")}`;

/**
 * Up to `limit` documents, nearest first, without the source itself; null when the source has no vector. `distance` is as
 * sqlite-vec returned it. `within`: the caller has no use for a document at this distance or farther, so the search may stop there.
 */
export function nearestDocuments(db: Database, source: { id: number; hash: string }, limit: number, within = Infinity): NearDocument[] | null {
  return db.transaction(() => {
    const sound = healthStatusOf(readHealthRow(db).row).kind === "clean";
    const vector = (db.prepare(`SELECT embedding FROM vectors_vec WHERE hash_seq = ?`).get(`${source.hash}_0`) as { embedding: Uint8Array } | null)?.embedding;
    if (!vector) return null;
    return (sound ? nearestByIndex(db, source.id, vector, limit, within) : null) ?? nearestByComparison(db, source, limit);
  })();
}

/** Null when no round settled the list, or a distance was not usable. */
function nearestByIndex(db: Database, id: number, vector: Uint8Array, limit: number, within: number): NearDocument[] | null {
  // Rows come nearest first. No JOIN with a MATCH: sqlite-vec can hang on it.
  const knn = db.prepare(`SELECT hash_seq, distance FROM vectors_vec WHERE embedding MATCH ? AND k = ?`);
  const documentsOf = db.prepare(`SELECT ${COLUMNS} FROM documents d2 WHERE d2.hash = ? AND ${ELIGIBLE}`);
  for (const depth of DEPTHS) {
    const rows = knn.all(vector, depth) as { hash_seq: string; distance: number }[];
    if (rows.some(row => usableDistance(row.distance) === null)) return null;
    const documents = rows.filter(row => row.hash_seq.endsWith("_0")).flatMap(row =>
      (documentsOf.all(row.hash_seq.slice(0, -2), id) as Omit<NearDocument, "distance">[]).map(document => ({ ...document, distance: row.distance })));
    if (rows.length < depth || documents.length >= limit || rows[rows.length - 1]!.distance >= within) {
      return documents.slice(0, limit);
    }
  }
  return null;
}

/** v0.43.7 (82.2 D4): a NULL distance takes no place. A row whose distance is otherwise not usable does; the caller drops it. */
function nearestByComparison(db: Database, source: { id: number; hash: string }, limit: number): NearDocument[] {
  return db.prepare(`
    SELECT ${COLUMNS}, vec_distance_cosine(v1.embedding, v2.embedding) AS distance
    FROM vectors_vec v1, vectors_vec v2
    JOIN documents d2 ON v2.hash_seq = d2.hash || '_0'
    WHERE v1.hash_seq = ? || '_0'
      AND ${ELIGIBLE}
      AND vec_distance_cosine(v1.embedding, v2.embedding) IS NOT NULL
    ORDER BY distance
    LIMIT ?
  `).all(source.hash, source.id, limit) as NearDocument[];
}
