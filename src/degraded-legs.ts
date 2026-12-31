/**
 * What a reply says about a vector leg that did not run as asked. Shared by the MCP tools and the plan runner.
 */
import type { VecDegradedReason } from "./store.ts";
import { markRefusedQuery } from "./vector-fault-provenance.ts";

export type DegradedLeg = { leg: string; reason: VecDegradedReason; vectorFaults?: number };

/** What a detailed vector search says about itself, as far as a reply reports it. */
type VecLegDetail = { degraded: boolean; degradedReason?: DegradedLeg["reason"]; vectorFaults: number; healthFaults?: number };

/**
 * The degraded entries of ONE vector leg (v0.43.7, 82.2 D4): the older reason stays as it
 * is, and stored vectors the scan skipped as unusable are an entry of their own, with the count.
 * A vault whose recorded health verdict counts bad stored vectors (`healthFaults`, internal) gets the
 * `vector-fault` entry too, WITHOUT a count when the scan itself met none — `vectorFaults` counts only rows it met.
 */
export function vectorLegEntries(leg: string, det: VecLegDetail): DegradedLeg[] {
  const entries: DegradedLeg[] = [];
  if (det.degraded && det.degradedReason && det.degradedReason !== "vector-fault") entries.push({ leg, reason: det.degradedReason });
  if (det.vectorFaults > 0) entries.push({ leg, reason: "vector-fault", vectorFaults: det.vectorFaults });
  else if ((det.healthFaults ?? 0) > 0) entries.push({ leg, reason: "vector-fault" });
  return entries;
}

/** The entry of a leg whose QUERY vector the embedding endpoint answered with a malformed vector. */
export const refusedLegEntry = (leg: string): DegradedLeg => markRefusedQuery<DegradedLeg>({ leg, reason: "vector-fault" });
