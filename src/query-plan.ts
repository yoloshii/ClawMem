/**
 * Multi-topic retrieval: a query is split into typed clauses, each runs on its own route, and the lists are fused.
 *
 * One implementation behind MCP `query_plan` and `memory_retrieve`'s complex mode. The clauses score on scales that do
 * not compare (the BM25 transform, cosine, the causal pipeline's blend), so only their RANKS are used: reciprocal rank
 * fusion, weighted by clause priority, then scaled to 0..1 — composite scoring weighs the result against recency and
 * confidence, and a raw fusion score (at most a few tenths) would leave the order to those two.
 */
import { DEFAULT_EMBED_MODEL, type SearchResult, type Store } from "./store.ts";
import type { LLM } from "./llm.ts";
import { decomposeQuery } from "./intent.ts";
import { runCausalRetrieval, type CausalAssociation } from "./causal-retrieval.ts";
import { attachRrfScores, reciprocalRankFusion, scaleFusedToUnit, toRanked } from "./search-utils.ts";
import { isRefusedEmbedResponse } from "./vector-guard.ts";
import { carryRefusedMark } from "./vector-fault-provenance.ts";
import { refusedLegEntry, vectorLegEntries, type DegradedLeg } from "./degraded-legs.ts";

export interface QueryPlanOptions {
  /** The caller's visibility policy: the collections to leave out of a clause that names these ones. */
  excludedFor: (collections: string[] | undefined) => string[] | undefined;
  /** Put before `clause<N>:…` in the names of degraded legs. */
  legPrefix: string;
  /** A vector clause failed for another reason than a refused query vector. Throw to fail the plan; return to drop the clause. */
  onVectorError: (e: unknown) => void;
}

export interface QueryPlanResult {
  /** In the order they ran: by priority, 1 first. */
  clauses: { type: string; query: string; priority: number; resultCount: number }[];
  /** Fused over all clauses, best first, scores on 0..1. */
  results: SearchResult[];
  associations: Map<string, CausalAssociation[]>;
  degraded: DegradedLeg[];
}

export async function runQueryPlan(store: Store, llm: LLM, query: string, opts: QueryPlanOptions): Promise<QueryPlanResult> {
  const clauses = [...await decomposeQuery(query, llm, store.db)].sort((a, b) => a.priority - b.priority);
  const lists: SearchResult[][] = [];
  const associations = new Map<string, CausalAssociation[]>();
  const degraded: DegradedLeg[] = [];

  const vectorClauses = clauses.flatMap((clause, i) => clause.type === "vector" ? [i] : []);
  const vectorSearch = await store.searchVecDetailedLegs(vectorClauses.map(i => {
    const { query: text, collections } = clauses[i]!;
    return { query: text, limit: 20, opts: { collections, excludeCollections: opts.excludedFor(collections) } };
  }), DEFAULT_EMBED_MODEL);

  for (const [i, clause] of clauses.entries()) {
    const excluded = opts.excludedFor(clause.collections);
    const leg = `${opts.legPrefix}clause${i}`;
    let results: SearchResult[] = [];
    if (clause.type === "bm25") {
      results = store.searchFTS(clause.query, 20, undefined, clause.collections, undefined, excluded);
    } else if (clause.type === "vector") {
      // A clause whose query vector was refused is dropped alone and listed.
      try {
        const det = await vectorSearch(vectorClauses.indexOf(i));
        results = det.results;
        degraded.push(...vectorLegEntries(`${leg}:vector`, det));
      } catch (e) {
        if (isRefusedEmbedResponse(e)) degraded.push(refusedLegEntry(`${leg}:vector`));
        else opts.onVectorError(e);
      }
    } else if (clause.type === "graph") {
      // The shared causal pipeline in a bounded variant: traversal + one-hop only, smaller budgets, no MPFP, entity or
      // rerank stage (the fusion below ranks). The clause's collections constrain traversal too, not just the anchors.
      const graph = await runCausalRetrieval(store, llm, clause.query, {
        stages: { traversal: true, mpfp: false, entityExpansion: false, rerank: false, causalOneHop: true },
        budgets: { anchorLimit: 15, seedCount: 5, traversalBeam: 3, traversalBudget: 15 },
        baseEligibility: { allowCollections: clause.collections, excludeCollections: excluded },
        whyObservationLane: true,
      });
      results = graph.results;
      for (const d of graph.degraded) {
        degraded.push(carryRefusedMark(d, { leg: `${leg}:graph:${d.leg.replace(/^causal:/, "")}`, reason: d.reason, ...(d.vectorFaults ? { vectorFaults: d.vectorFaults } : {}) }));
      }
      for (const [path, found] of graph.associations) {
        const known = associations.get(path) ?? [];
        for (const a of found) if (!known.some(k => k.anchorDocid === a.anchorDocid && k.direction === a.direction)) known.push(a);
        associations.set(path, known);
      }
    }
    lists.push(results);
  }

  // A document can be in several lists, and the first occurrence below stands for it. A search leg's row carries the
  // document's context, a row that only the graph found does not: search legs first, the better score first.
  const rows = [false, true].flatMap(graph => lists.filter((_, i) => (clauses[i]!.type === "graph") === graph).flat().sort((a, b) => b.score - a.score));
  const fused = reciprocalRankFusion(lists.map(list => list.map(toRanked)), clauses.map(c => 6 - c.priority));
  return {
    clauses: clauses.map((c, i) => ({ type: c.type, query: c.query, priority: c.priority, resultCount: lists[i]!.length })),
    results: scaleFusedToUnit(attachRrfScores(fused, rows)),
    associations,
    degraded,
  };
}
