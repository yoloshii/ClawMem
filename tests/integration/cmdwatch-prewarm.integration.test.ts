/**
 * `clawmem watch` while its vectors are still being read from a slow disk
 * (CLAWMEM_TEST_PREWARM_HOLD stands in for the disk: the reader waits while that file exists, so each test decides
 * when the warm-up ends). The warm-up ran on the watcher's own event loop before:
 * the daemon answered nothing and file changes were not seen until it ended.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../../src/store.ts";
import { daemonVecMatch, vectorDaemonHealth } from "../../src/vector-daemon.ts";
import { deadlineAfter, duration, monoNow } from "../../src/clock.ts";

const ENTRY = join(import.meta.dir, "..", "..", "src", "clawmem.ts");
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function startWatcher(opts: { hold: boolean; collections?: boolean; env?: Record<string, string> }) {
  const root = mkdtempSync(join(tmpdir(), "clawmem-watch-prewarm-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, "index.sqlite"), notes = join(root, "notes"), config = join(root, "config"), hold = join(root, "hold");
  if (opts.hold) writeFileSync(hold, "");
  mkdirSync(notes); mkdirSync(config);
  writeFileSync(join(config, "config.yaml"), opts.collections === false ? "collections: {}\n" : `collections:\n  notes:\n    path: ${notes}\n    pattern: '**/*.md'\n`);
  const store = createStore(vault);
  store.ensureVecTable(8);
  const insert = store.db.prepare("INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)");
  for (let i = 0; i < 10; i++) insert.run(`h${i}_0`, new Float32Array(8).fill(i + 1));
  store.close();
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAWMEM_") && k !== "INDEX_PATH")) as Record<string, string>;
  const proc = Bun.spawn([process.execPath, ENTRY, "watch"], {
    cwd: root, stdout: "pipe", stderr: "pipe",
    env: { ...env, INDEX_PATH: vault, CLAWMEM_CONFIG_DIR: config, CLAWMEM_NO_LOCAL_MODELS: "true", NO_COLOR: "1", CLAWMEM_TEST_PREWARM_HOLD: hold,
      CLAWMEM_EMBED_URL: "http://127.0.0.1:1", CLAWMEM_LLM_URL: "http://127.0.0.1:1", CLAWMEM_RERANK_URL: "http://127.0.0.1:1", ...opts.env },
  });
  cleanups.push(async () => { proc.kill("SIGKILL"); await proc.exited; rmSync(hold, { force: true }); });   // a held reader ends too
  let out = "";
  for (const stream of [proc.stdout, proc.stderr]) void (async () => { for await (const chunk of stream) out += Buffer.from(chunk).toString(); })();
  const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 30_000) => {
    const end = Date.now() + ms;
    while (!(await ok())) {
      if (Date.now() > end) throw new Error(`no ${what} in ${ms} ms; output:\n${out}`);
      await Bun.sleep(25);
    }
  };
  return { proc, vault, notes, output: () => out, until, release: () => rmSync(hold) };
}

/** The processes that read this vault's vectors. */
const readersOf = (vault: string) => readdirSync("/proc").filter(p => /^\d+$/.test(p)).filter(p => {
  try { const cmd = readFileSync(`/proc/${p}/cmdline`, "utf8"); return cmd.includes("vector-prewarm-child") && cmd.includes(vault); } catch { return false; }
});
const ask = (vault: string) => daemonVecMatch(vault, { query: "q", model: "m", limit: 5 }, deadlineAfter(monoNow(), duration(2000)));

describe("clawmem watch during its first warm-up", () => {
  it("the daemon answers and a saved note is indexed before the vectors are in memory; the background workers wait", async () => {
    const w = await startWatcher({ hold: true, env: { CLAWMEM_ENABLE_CONSOLIDATION: "true", CLAWMEM_HEAVY_LANE: "true" } });
    await w.until("listening daemon", () => w.output().includes("listening on"));
    expect(await vectorDaemonHealth(w.vault, 1000)).toMatchObject({ status: "live", warming: true });
    expect(await ask(w.vault)).toEqual({ status: "busy" });
    // The file watcher starts right after the daemon and says nothing: save again until a save is seen.
    let n = 0;
    await w.until("indexed note", async () => {
      if (n++ % 40 === 0) writeFileSync(join(w.notes, `early-${n}.md`), `# Early ${n}\n\nWritten while the vectors were still being read.\n`);
      return /\+[1-9]\d* ~0 -0/.test(w.output());
    });
    // They scan vectors on the same event loop, so none may run yet.
    for (const line of ["stop-pipeline worker started", "Starting consolidation worker", "Starting heavy maintenance lane worker"]) expect(w.output()).not.toContain(line);

    w.release();
    await w.until("end of the warm-up", () => w.output().includes("vector cache prewarmed"));
    await w.until("background workers", () => w.output().includes("Starting heavy maintenance lane worker"));
    expect(w.output()).toContain("stop-pipeline worker started");
    expect(w.output()).toContain("Starting consolidation worker");
    expect(await vectorDaemonHealth(w.vault, 1000)).not.toHaveProperty("warming");
    expect((await ask(w.vault)).status).not.toBe("busy");
  }, 90_000);

  it("a watcher without collections warms the vectors too", async () => {
    const w = await startWatcher({ hold: false, collections: false });
    await w.until("end of the warm-up", () => w.output().includes("vector cache prewarmed"));
    await w.until("listening daemon", () => w.output().includes("listening on"));
    await w.until("stop worker", () => w.output().includes("stop-pipeline worker started"));
    expect(await vectorDaemonHealth(w.vault, 1000)).not.toHaveProperty("warming");
  }, 90_000);

  it.if(process.platform === "linux")("SIGTERM in the middle of it exits at once and leaves no reader behind", async () => {
    const w = await startWatcher({ hold: true });
    await w.until("reader", () => readersOf(w.vault).length === 1);
    await w.until("listening daemon", () => w.output().includes("listening on"));
    const t = Date.now();
    w.proc.kill("SIGTERM");
    expect(await w.proc.exited).toBe(0);
    expect(Date.now() - t).toBeLessThan(15_000);
    await w.until("end of the reader", () => readersOf(w.vault).length === 0);   // held: only a kill ends it
    expect(w.output()).not.toContain("warm-up failed");
    expect(w.output()).not.toContain("stop-pipeline worker started");
  }, 90_000);
});
