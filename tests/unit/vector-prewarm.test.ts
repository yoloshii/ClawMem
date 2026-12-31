/**
 * The vector cache warm-up runs in a child process, never on the watcher's event loop.
 *
 * The real reader runs against real sqlite-vec tables here, so a sqlite-vec release that stores its chunks under
 * another name or in another shape fails these tests instead of silently warming nothing.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../../src/store.ts";
import { maintainVec8 } from "../../src/vec8-maintain.ts";
import {
  createVectorPrewarmer, prewarmNote, resolvePrewarmReaders, startPeriodicPrewarm, PREWARM_DEFAULT_READERS, type PrewarmResult,
} from "../../src/vector-prewarm.ts";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "clawmem-prewarm-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A vault file with `rows` stored vectors of `dim` elements (sqlite-vec packs 1024 into a chunk). */
function vaultWith(rows: number, dim: number): string {
  const path = join(tmp(), "index.sqlite");
  const store = createStore(path);
  if (dim > 0) {
    store.ensureVecTable(dim);
    const insert = store.db.prepare("INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)");
    store.db.transaction(() => { for (let i = 0; i < rows; i++) insert.run(`h${i}_0`, new Float32Array(dim).fill(1 + (i % 7))); })();
  }
  store.close();
  return path;
}

const sh = (script: string) => ["/bin/sh", "-c", script];
/** Live processes with `marker` on their command line. */
const processes = (marker: string) => readdirSync("/proc").filter(p => /^\d+$/.test(p)).filter(p => {
  try { return readFileSync(`/proc/${p}/cmdline`, "utf8").includes(marker); } catch { return false; }
}).length;

describe("the reader", () => {
  it("reads every chunk of the stored vectors", async () => {
    const dim = 8;
    const result = await createVectorPrewarmer(vaultWith(2500, dim)).run()!;
    expect(result.status).toBe("warmed");
    // 2500 vectors fill three chunks; each is allocated whole.
    expect((result as { bytes: number }).bytes).toBe(3 * 1024 * dim * 4);
  });

  it("reads the 8-bit copy of a large vault as well, unless it is switched off", async () => {
    const path = vaultWith(1100, 32), chunks = 2 * 1024 * 32 * 4;
    expect(await maintainVec8(path, { limits: { buildBytes: 0, dropBytes: 0 }, pauseMs: 0 })).toMatchObject({ tasks: ["start", "append", "audit"] });
    expect(await createVectorPrewarmer(path).run()!).toMatchObject({ status: "warmed", bytes: chunks + 1100 * 32 });
    process.env.CLAWMEM_VEC8 = "off";
    try { expect(await createVectorPrewarmer(path).run()!).toMatchObject({ status: "warmed", bytes: chunks }); } finally { delete process.env.CLAWMEM_VEC8; }
  });

  it("one reader reads the same as many", async () => {
    const result = await createVectorPrewarmer(vaultWith(2500, 8), { readers: 1 }).run()!;
    expect(result).toMatchObject({ status: "warmed", bytes: 3 * 1024 * 8 * 4 });
  });

  // The point of the reader is the I/O: a query that SQLite answers from the row header alone (`length`) would
  // report the same size and warm nothing. Linux adds the I/O of a child that ended to its parent's own counters.
  it.if(existsSync("/proc/self/io"))("really reads the vectors' bytes from the file", async () => {
    const path = vaultWith(2048, 1024);                 // two chunks of 4 MB
    const rchar = () => Number(/^rchar: (\d+)/m.exec(readFileSync("/proc/self/io", "utf8"))![1]);
    const empty = vaultWith(0, 1024);
    const t0 = rchar();
    await createVectorPrewarmer(empty).run()!;
    const t1 = rchar();
    const result = await createVectorPrewarmer(path).run()!;
    const t2 = rchar();
    const payload = 2 * 1024 * 1024 * 4;
    expect(result).toMatchObject({ status: "warmed", bytes: payload });
    expect((t2 - t1) - (t1 - t0)).toBeGreaterThan(payload * 0.95);
  });

  it("a vault without a vector table, or with an empty one, has nothing to read", async () => {
    expect(await createVectorPrewarmer(vaultWith(0, 0)).run()!).toEqual({ status: "no-vectors" });
    expect(await createVectorPrewarmer(vaultWith(0, 8)).run()!).toEqual({ status: "no-vectors" });
  });

  it("names the error when the vault cannot be opened, and creates no file there", async () => {
    const path = join(tmp(), "missing.sqlite");
    const result = await createVectorPrewarmer(path).run()!;
    expect(result.status).toBe("failed");
    expect((result as { reason: string }).reason).toContain("unable to open");
    expect(existsSync(path)).toBe(false);
  });
});

describe("the watcher's side", () => {
  it.if(process.platform === "linux")("kills a reader that passes the time limit", async () => {
    const marker = `clawmem-prewarm-${process.pid}-${Math.random()}`;
    const p = createVectorPrewarmer("unused", { limitMs: 300, command: ["/bin/sh", "-c", "while :; do sleep 0.05; done", marker] });
    const result = await p.run()!;
    expect(result).toMatchObject({ status: "failed", reason: expect.stringContaining("stopped after") });
    // The result does not wait for the process to go, and no second reader starts beside it.
    expect(p.running()).toBe(true);
    expect(p.run()).toBeNull();
    for (let i = 0; i < 400 && p.running(); i++) await Bun.sleep(25);
    expect(p.running()).toBe(false);
    expect(processes(marker)).toBe(0);
    expect(p.run()).not.toBeNull();
    p.stop();
  });

  it("a reader that dies, prints nonsense or cannot start is a failure with a reason, never a success", async () => {
    const run = (command: string[]) => createVectorPrewarmer("unused", { command }).run()!;
    expect(await run(sh("exit 3"))).toEqual({ status: "failed", reason: "the reader ended with exit code 3" });
    expect(await run(sh("kill -9 $$"))).toEqual({ status: "failed", reason: "the reader ended with SIGKILL" });
    expect((await run(sh("echo hello"))).status).toBe("failed");
    expect((await run(sh("echo null"))).status).toBe("failed");
    expect(await run(sh(`echo '{"chunks":1,"bytes":9}'; exit 1`))).toMatchObject({ status: "failed" });
    const none = createVectorPrewarmer("unused", { command: ["/no/such/program"] });
    expect((await none.run()!).status).toBe("failed");
    expect(none.running()).toBe(false);
  });

  it("two warm-ups never overlap, and a failed one does not block the next", async () => {
    const p = createVectorPrewarmer("unused", { command: sh("sleep 0.2; exit 1") });
    const first = p.run()!;
    expect(p.running()).toBe(true);
    expect(p.run()).toBeNull();
    await first;
    expect(p.running()).toBe(false);
    expect(await p.run()!).toMatchObject({ status: "failed" });
  });

  it("a reader that has exited still blocks the next one until its result is in", async () => {
    const p = createVectorPrewarmer("unused", { command: sh("sleep 1 & exit 1") });   // the pipe closes a second later
    let result: PrewarmResult | null = null;
    void p.run()!.then((r) => { result = r; });
    while (result === null) {
      expect(p.run()).toBeNull();
      await Bun.sleep(10);
    }
    expect(result as PrewarmResult).toEqual({ status: "failed", reason: "the reader ended with exit code 1" });
    expect(p.running()).toBe(false);
  });

  it("stop() kills the running reader and refuses another", async () => {
    const p = createVectorPrewarmer("unused", { command: sh("exec sleep 30") });
    const run = p.run()!;
    p.stop();
    expect(await run).toEqual({ status: "stopped" });
    expect(p.run()).toBeNull();
  });

  it("the time limit and stop() end the wait at once, also when the reader's output stays open", async () => {
    // The grandchild keeps the pipe open after the kill, as a reader stuck in a disk read would.
    const command = sh("sleep 20 & wait");
    const t = Date.now();
    expect(await createVectorPrewarmer("unused", { limitMs: 200, command }).run()!).toMatchObject({ status: "failed" });
    const p = createVectorPrewarmer("unused", { command });
    const run = p.run()!;
    await Bun.sleep(100);
    p.stop();
    expect(await run).toEqual({ status: "stopped" });
    expect(Date.now() - t).toBeLessThan(15_000);
  });

  it("stop() before the first run: no reader starts (the watcher is told to stop while it is still starting)", () => {
    const p = createVectorPrewarmer("unused", { command: sh("exec sleep 30") });
    p.stop();
    expect(p.run()).toBeNull();
    expect(p.running()).toBe(false);
  });

  it("says what happened, and nothing when there is nothing to say", () => {
    expect(prewarmNote({ status: "warmed", bytes: 5_347_737_600, ms: 11_240 })).toBe("vector cache prewarmed (5348 MB in 11.2 s)");
    expect(prewarmNote({ status: "failed", reason: "x" })).toContain("failed: x");
    expect(prewarmNote({ status: "no-vectors" })).toBeNull();
    expect(prewarmNote({ status: "stopped" })).toBeNull();
  });

  it("CLAWMEM_PREWARM_READERS: a whole number from 1 to 32, else the default", () => {
    expect(resolvePrewarmReaders("1")).toBe(1);
    expect(resolvePrewarmReaders("32")).toBe(32);
    for (const raw of [undefined, "", " ", "0", "-1", "33", "2.5", "many"]) expect(resolvePrewarmReaders(raw)).toBe(PREWARM_DEFAULT_READERS);
  });
});

describe("startPeriodicPrewarm — the cache is touched again on an interval", () => {
  const warmed: PrewarmResult = { status: "warmed", bytes: 1, ms: 1 };

  it("is off for an interval of 0, a negative one or NaN", () => {
    for (const ms of [0, -5, NaN]) expect(startPeriodicPrewarm({ run: () => Promise.resolve(warmed) }, ms)).toBeNull();
  });

  it("fires repeatedly, and stops when the handle is cleared", async () => {
    let results = 0;
    const timer = startPeriodicPrewarm({ run: () => Promise.resolve(warmed) }, 15, () => { results++; throw new Error("an observer that throws"); });
    for (let i = 0; i < 400 && results < 2; i++) await Bun.sleep(15);
    expect(results).toBeGreaterThanOrEqual(2);
    clearInterval(timer!);
    const at = results;
    await Bun.sleep(60);
    expect(results).toBe(at);
  });

  it("skips a tick while a warm-up runs", async () => {
    let results = 0;
    const timer = startPeriodicPrewarm({ run: () => null }, 10, () => { results++; });
    await Bun.sleep(50);
    clearInterval(timer!);
    expect(results).toBe(0);
  });
});
