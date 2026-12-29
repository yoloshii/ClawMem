/**
 * A process-test stand-in for `clawmem doctor --vectors --full --record --auto --vault-path P`: the same producer, with
 * TEST seams the shipped CLI does not carry. Usage: bun health-check-entry.ts <vault path>. Environment (tests only):
 *  HEALTH_TEST_PAGE_SIZE — the page size (the pause between pages becomes 0);
 *  HEALTH_TEST_BLOCK_MS — block SYNCHRONOUSLY inside the first page's transaction (a stuck native call);
 *  HEALTH_TEST_STARTED — a file to write (this pid) when enumeration starts.
 * It prints what the CLI prints.
 */
import { writeFileSync } from "fs";
import { recordVectorHealth } from "../../src/vector-health-producer.ts";

const path = process.argv[2]!;
const pageSize = Number(process.env.HEALTH_TEST_PAGE_SIZE);
const blockMs = Number(process.env.HEALTH_TEST_BLOCK_MS);
const started = process.env.HEALTH_TEST_STARTED;
const outcome = await recordVectorHealth(path, "auto", {
  paged: {
    ...(pageSize ? { pageSize, pauseMs: 0 } : {}),
    insidePage: (pass, page) => {
      if (page !== 1 || pass !== "keys") return;
      if (started) writeFileSync(started, String(process.pid));
      if (blockMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
    },
  },
});
if (outcome.status === "recorded") console.log(`[vector-health] ${path}: verdict recorded (generation ${outcome.verdict.generation}) — ${outcome.verdict.bad} bad among ${outcome.verdict.examined} examined`);
else if (outcome.status === "skipped") { if (outcome.reason !== "verdict-exists" && outcome.reason !== "busy") console.log(`[vector-health] ${path}: not scanned (${outcome.reason})`); }
else { console.error(`[vector-health] ${path}: no verdict recorded — ${outcome.error}`); process.exitCode = 1; }
