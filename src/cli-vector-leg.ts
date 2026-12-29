/**
 * BACKLOG 82.2, D4 — the vector leg of the CLI search commands (`clawmem vsearch`, `clawmem query`), and what the
 * command says about it.
 *
 * A leg has three outcomes the command must tell apart:
 *  - it answered: the results stand; stored vectors the scan skipped as unusable are counted;
 *  - its QUERY vector was refused (the embedding endpoint answered with a malformed vector): no vector results —
 *    `vsearch` stops with an explicit error, `query` goes on with its lexical results and says so;
 *  - anything else (the endpoint is down, a dimension or model error): thrown, as before this change.
 * `--collection` reaches the vector leg, which then runs the exact filtered search; a filtered leg that
 * comes back degraded for its own reason (`deadline`, `round-cap`, `vec-capability`) says so as well.
 */
import { DEFAULT_EMBED_MODEL, type SearchResult, type Store, type VecDegradedReason } from "./store.ts";
import { isRefusedEmbedResponse } from "./vector-guard.ts";

/** The message of the explicit error (`vsearch`), and the reason given in a warning (`query`). */
export const VECTOR_SEARCH_UNAVAILABLE = "vector search unavailable: the embedding endpoint returned a malformed vector";

export interface CliVectorLeg {
  results: SearchResult[];
  /** The query vector of this leg was refused: the leg has no results. */
  refused: boolean;
  /** Stored vectors the scan skipped as unusable. */
  vectorFaults: number;
  /** A filtered leg's own degradation reason, other than `vector-fault`. */
  degradedReason?: Exclude<VecDegradedReason, "vector-fault">;
  /** Internal, never in the --json reply: the bad stored vectors of the vault's recorded verdict. */
  healthFaults?: number;
}

export async function cliVectorLeg(store: Pick<Store, "searchVecWithFaults">, query: string, limit: number, collections?: string[]): Promise<CliVectorLeg> {
  try {
    const found = await store.searchVecWithFaults(query, DEFAULT_EMBED_MODEL, limit, undefined, collections);
    const own = found.degradedReason && found.degradedReason !== "vector-fault" ? found.degradedReason : undefined;
    const health = (found.healthFaults ?? 0) > 0 ? { healthFaults: found.healthFaults } : {};
    return own
      ? { results: found.results, refused: false, vectorFaults: found.vectorFaults, degradedReason: own, ...health }
      : { results: found.results, refused: false, vectorFaults: found.vectorFaults, ...health };
  } catch (e) {
    if (isRefusedEmbedResponse(e)) return { results: [], refused: true, vectorFaults: 0 };
    throw e;
  }
}

export interface CliVectorReport {
  /** The fields a `--json` reply gains when something was degraded; undefined when nothing was. */
  degraded?: { degraded: true; degradedReason: VecDegradedReason; vectorFaults?: number };
  /**
   * The stderr text about the legs, one line per kind; undefined when there is nothing to say: refused query
   * vectors, and filtered legs degraded for their own reason. Stored vectors that are not usable have
   * their own line already: the scan writes it once per process (`screenVecHits`).
   */
  warning?: string;
}

/**
 * What a command reports for its vector legs. The legs of one command scan the same stored vectors, so the count
 * of unusable ones is the largest any leg met, not their sum. The `--json` reason is the first leg's own reason
 * when one has one, else `vector-fault`; the fault count rides beside it either way (as MCP's flatDegraded).
 */
export function cliVectorReport(legs: CliVectorLeg[]): CliVectorReport {
  const refused = legs.filter(leg => leg.refused).length;
  const faults = legs.reduce((most, leg) => Math.max(most, leg.vectorFaults), 0);
  const own = [...new Set(legs.flatMap(leg => leg.degradedReason ? [leg.degradedReason] : []))];
  // A recorded bad verdict degrades the reply too; its warning is written once by the store.
  const health = legs.some(leg => (leg.healthFaults ?? 0) > 0);
  if (refused === 0 && faults === 0 && own.length === 0 && !health) return {};
  const lines: string[] = [];
  if (refused > 0) {
    lines.push(`Warning: ${VECTOR_SEARCH_UNAVAILABLE} (${refused} of ${legs.length} vector ${legs.length === 1 ? "leg" : "legs"}); ` +
      `${refused === legs.length ? "the results are lexical only" : "the other legs answered"}.`);
  }
  if (own.length > 0) lines.push(`Warning: vector results may be incomplete (degraded: ${own.join(", ")}).`);
  const degradedReason: VecDegradedReason = own[0] ?? "vector-fault";
  return {
    degraded: { degraded: true, degradedReason, ...(faults > 0 ? { vectorFaults: faults } : {}) },
    ...(lines.length > 0 ? { warning: lines.join("\n") } : {}),
  };
}
