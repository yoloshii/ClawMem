/**
 * The doctor's stored-vector section (`clawmem doctor`, `clawmem doctor --full`), apart from its printing.
 *
 * Without `--full`: a bounded sample, read-only, nothing recorded. With `--full`: the "doctor" producer — a full scan
 * under the producer lock, its verdict recorded in the vault. A scan that ran but whose verdict was NOT published (the
 * lock, the row, the table or the vault file changed) is a problem of its own: the vault keeps its previous verdict, so
 * the doctor must not report success.
 */
import { createStore } from "./store.ts";
import { describeVectorScan, scanVectorHealth, type VectorScanReport } from "./vector-health.ts";
import { recordVectorHealth, type ProducerOptions } from "./vector-health-producer.ts";

export interface DoctorVectorsResult {
  report: VectorScanReport;
  /** describeVectorScan's lines: the first is the count. */
  lines: string[];
  /** The scan found no stored vector that is not usable. */
  clean: boolean;
  /** --full only: what happened to the verdict. */
  verdict?: { recorded: true; generation: number; bad: number } | { recorded: false; error: string };
  /** Something for the doctor to count: a bad vector, or a verdict that was not recorded. */
  problem: boolean;
}

/** Throws when the vectors could not be examined at all ("could not examine": never a finding). */
export async function doctorStoredVectors(dbPath: string, full: boolean, opts: ProducerOptions = {}): Promise<DoctorVectorsResult> {
  if (!full) {
    const reader = createStore(dbPath, { readonly: true });
    let report: VectorScanReport;
    try {
      report = scanVectorHealth(reader.db, { full: false });
    } finally {
      reader.close();
    }
    const said = describeVectorScan(report);
    return { report, lines: said.lines, clean: said.ok, problem: !said.ok };
  }
  const outcome = await recordVectorHealth(dbPath, "doctor", opts);
  if (outcome.status === "skipped") throw new Error(`no vault at ${dbPath}`);
  if (outcome.status === "failed" && !outcome.report) throw new Error(outcome.error);
  const report = outcome.report!;
  const said = describeVectorScan(report);
  const verdict = outcome.status === "recorded"
    ? { recorded: true as const, generation: outcome.verdict.generation, bad: outcome.verdict.bad }
    : { recorded: false as const, error: outcome.error };
  return { report, lines: said.lines, clean: said.ok, verdict, problem: !said.ok || !verdict.recorded };
}
