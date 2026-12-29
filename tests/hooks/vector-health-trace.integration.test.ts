/**
 * The hook and the stored-vector health verdict, through the REAL context-surfacing handler:
 *  - a bad verdict rides on the leg's ONE trace entry as `storedVectorHealth: "bad"`; `path` (the execution status)
 *    is unchanged, in-process and through the daemon;
 *  - the verdict is read when the store opens: the hook itself runs no SQL for it (a counting seam);
 *  - a clean verdict, or none, adds nothing.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startVectorDaemon, type VectorDaemonHandle } from "../../src/vector-daemon.ts";
import { contextSurfacing } from "../../src/hooks/context-surfacing.ts";
import { newSurfacingTrace } from "../../src/eval/hook-trace.ts";
import { createTestStore, seedDocuments } from "../helpers/test-store.ts";
import type { Store } from "../../src/store.ts";
import { clearConfigCache } from "../../src/config.ts";
import { VECTOR_HEALTH_FLAG, badVectorsWarning, healthSqlCounter, loadVectorHealth, resetHealthWarning } from "../../src/vector-health-verdict.ts";

const ENV_KEYS = ["CLAWMEM_PROFILE", "CLAWMEM_HOOK_DEDUP_WINDOW_SEC", "CLAWMEM_SURFACE_SECONDARY_VAULTS", "CLAWMEM_SESSION_FOCUS", "CLAWMEM_VECTOR_DAEMON_REQUIRED", "CLAWMEM_VAULTS", "XDG_RUNTIME_DIR"] as const;
let saved: Record<string, string | undefined>;
let runtimeDir: string | null = null;
let daemon: VectorDaemonHandle | null = null;
beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.CLAWMEM_HOOK_DEDUP_WINDOW_SEC = "0";
  process.env.CLAWMEM_SURFACE_SECONDARY_VAULTS = "false";
  process.env.CLAWMEM_PROFILE = "balanced";
  delete process.env.CLAWMEM_SESSION_FOCUS;
  delete process.env.CLAWMEM_VECTOR_DAEMON_REQUIRED;
  delete process.env.CLAWMEM_VAULTS;
  runtimeDir = mkdtempSync(join(tmpdir(), "clawmem-vh-trace-"));
  process.env.XDG_RUNTIME_DIR = runtimeDir;
  clearConfigCache();
});
afterEach(() => {
  daemon?.close(); daemon = null;
  if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true });
  runtimeDir = null;
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]!; }
  clearConfigCache();
});

const PROMPT = "deployment pipeline rollback checklist for the release train";
/** A vault whose recorded verdict counts `bad` stored vectors (null: no verdict), as the hook process opens it. */
function vault(bad: number | null): Store {
  const store = createTestStore();
  seedDocuments(store, [
    { path: "m/keyword-hit.md", title: "deployment pipeline rollback checklist", body: "deployment pipeline rollback checklist for the release train operators", contentType: "decision", confidence: 0.9, qualityScore: 0.8 },
  ]);
  if (bad !== null) {
    store.db.prepare(`INSERT INTO vault_flags (flag, value, updated_at) VALUES (?, ?, ?)`).run(VECTOR_HEALTH_FLAG, JSON.stringify({
      state: "verdict", format: 1, generation: 1, producer: "doctor", startedAt: "x", finishedAt: "y", clawmemVersion: "t",
      vecVersion: "t", vectorRows: 1, examined: 1, bad, byKind: { "non-finite": bad, "unsupported-norm": 0, "native-uncomputable": 0, "malformed-blob": 0 },
    }), "y");
  }
  loadVectorHealth(store.db);                           // what createStore does when the hook's store opens
  return store;
}
type Faulty = Store["searchVecWithFaults"];
const primary = (trace: ReturnType<typeof newSurfacingTrace>) => (trace.vectorLegs ?? []).filter(leg => leg.leg === "primary");

describe("the hook trace and the stored-vector health verdict", () => {
  it("a bad verdict: one entry, the field set, the path unchanged, no health SQL inside the hook", async () => {
    const store = vault(2);
    store.searchVecWithFaults = (async () => ({ results: [], vectorFaults: 0 })) as Faulty;
    const trace = newSurfacingTrace();
    const reads = healthSqlCounter.reads;
    await contextSurfacing(store, { prompt: PROMPT, sessionId: "vh-trace-bad" }, { trace });
    expect(healthSqlCounter.reads).toBe(reads);
    expect(primary(trace)).toEqual([{ leg: "primary", path: "absent", storedVectorHealth: "bad" }]);
  }, 20_000);

  it("a bad verdict with observed faults: the count and the field on the same entry", async () => {
    const store = vault(2);
    store.searchVecWithFaults = (async () => ({ results: [], vectorFaults: 1, firstFault: "abc_0" })) as Faulty;
    const trace = newSurfacingTrace();
    await contextSurfacing(store, { prompt: PROMPT, sessionId: "vh-trace-both" }, { trace });
    expect(primary(trace)).toEqual([{ leg: "primary", path: "absent", vectorFaults: 1, storedVectorHealth: "bad" }]);
  }, 20_000);

  it("through a live daemon: the path stays `ok`, one entry, the field set; the warning is written once", async () => {
    const store = vault(1);
    daemon = await startVectorDaemon(store, () => {}, async () => ({ hits: [], vectorFaults: 0, scanned: 3 }));
    const trace = newSurfacingTrace();
    const reads = healthSqlCounter.reads;
    resetHealthWarning();
    const errs: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => { errs.push(a.map(String).join(" ")); });
    try {
      await contextSurfacing(store, { prompt: PROMPT, sessionId: "vh-trace-daemon" }, { trace });
      await contextSurfacing(store, { prompt: PROMPT, sessionId: "vh-trace-daemon-2" }, { trace: newSurfacingTrace() });
    } finally {
      spy.mockRestore();
    }
    expect(errs.filter(e => e.includes(badVectorsWarning(1))).length).toBe(1);
    expect(healthSqlCounter.reads).toBe(reads);
    const entries = primary(trace);
    expect(entries.length).toBe(1);
    expect(entries[0]).toMatchObject({ leg: "primary", path: "ok", storedVectorHealth: "bad" });
  }, 20_000);

  it("a clean verdict, or none: nothing added", async () => {
    for (const bad of [0, null]) {
      const store = vault(bad);
      store.searchVecWithFaults = (async () => ({ results: [], vectorFaults: 0 })) as Faulty;
      const trace = newSurfacingTrace();
      await contextSurfacing(store, { prompt: PROMPT, sessionId: `vh-trace-clean-${bad}` }, { trace });
      expect(primary(trace)).toEqual([{ leg: "primary", path: "absent" }]);
    }
  }, 20_000);
});
