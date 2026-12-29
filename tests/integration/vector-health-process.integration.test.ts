/**
 * The automatic stored-vector health check, as real processes.
 *  - Every termination of a reserved scan counts as an attempt: SIGKILL (×3, then the 4th start does not scan),
 *    SIGTERM, and the systemd-style cleanup after a watcher failure (SIGTERM to the whole group, then a restart, ×3).
 *  - The supervisor kills a scan stuck inside a page at its limit, also while the process that spawned it blocks its
 *    own event loop, and after that process died outside systemd. The lock is free right after the kill.
 * The check is the real CLI (`clawmem doctor --vectors --full --record --auto`); test seams make its first page block
 * synchronously (a stuck native call) and announce that enumeration started.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore } from "../../src/store.ts";
import { cachedVectorHealth, healthFaultsFor, readHealthRow, vectorHealthNote } from "../../src/vector-health-verdict.ts";
import { acquireHealthLock } from "../../src/vector-health-producer.ts";
import { HEALTHY, addDocument } from "../helpers/vector-health-vault.ts";

const ROOT = join(import.meta.dir, "../..");
const SUPERVISOR = join(ROOT, "src/vector-health-supervisor.ts");
const ENTRY = join(ROOT, "tests/helpers/health-check-entry.ts");
const dirs: string[] = [];
const procs: { kill: (s?: number | NodeJS.Signals) => void }[] = [];
const pids: number[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) { try { p.kill("SIGKILL"); } catch { /* gone */ } }
  for (const pid of pids.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeVault(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "clawmem-vh-proc-"));
  dirs.push(dir);
  const path = join(dir, "vault.sqlite");
  const s = createStore(path);
  s.ensureVecTable(2);
  for (let i = 0; i < 4; i++) addDocument(s, `d${i}`, [HEALTHY]);
  s.close();
  return { dir, path };
}
function row(path: string) {
  const s = createStore(path, { readonly: true });
  try { return readHealthRow(s.db).row; } finally { s.close(); }
}
function env(dir: string, extra: Record<string, string>): Record<string, string> {
  return {
    ...process.env as Record<string, string>,
    HOME: dir, CLAWMEM_CONFIG_DIR: join(dir, ".config", "clawmem"), CLAWMEM_NO_LOCAL_MODELS: "true",
    HEALTH_TEST_PAGE_SIZE: "1", ...extra,
  };
}
/** The check with test seams (the shipped CLI carries none; the CLI itself is tested in vector-health-cli). */
const checkArgs = (path: string) => [process.execPath, ENTRY, path];
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (cond()) return true; await Bun.sleep(25); }
  return cond();
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Run the check directly, wait until it is stuck inside its first page, then send `signal`. */
async function killMidScan(v: { dir: string; path: string }, signal: NodeJS.Signals, n: number): Promise<void> {
  const started = join(v.dir, `started-${signal}-${n}`);
  const proc = Bun.spawn(checkArgs(v.path), { env: env(v.dir, { HEALTH_TEST_BLOCK_MS: "60000", HEALTH_TEST_STARTED: started }), stdout: "ignore", stderr: "ignore" });
  procs.push(proc);
  expect(await waitFor(() => existsSync(started), 20_000)).toBe(true);
  proc.kill(signal);
  await proc.exited;
}

describe("every termination of a reserved scan counts", () => {
  it("SIGKILL three times after enumeration starts: the 4th automatic start does not scan", async () => {
    const v = makeVault();
    for (let i = 1; i <= 3; i++) {
      await killMidScan(v, "SIGKILL", i);
      expect(row(v.path)).toMatchObject({ state: "incomplete", attempts: i, lastError: "running" });
    }
    const fourth = Bun.spawnSync(checkArgs(v.path), { env: env(v.dir, {}) });
    expect(fourth.stdout.toString()).toContain("not scanned (attempts-used)");
    expect(row(v.path)).toMatchObject({ state: "incomplete", attempts: 3 });
  }, 120_000);

  it("SIGTERM counts too: there is no refund", async () => {
    const v = makeVault();
    await killMidScan(v, "SIGTERM", 1);
    expect(row(v.path)).toMatchObject({ state: "incomplete", attempts: 1 });
    // The next start scans (attempts < 3) and records.
    const next = Bun.spawnSync(checkArgs(v.path), { env: env(v.dir, {}) });
    expect(next.stdout.toString()).toContain("verdict recorded");
    expect(row(v.path)).toMatchObject({ state: "verdict", bad: 0 });
  }, 60_000);

  it("watcher failure → SIGTERM to the whole group → restart, three times: the 4th start does not scan", async () => {
    const v = makeVault();
    for (let i = 1; i <= 3; i++) {
      const started = join(v.dir, `started-group-${i}`);
      // A watcher stand-in in its own process group: it spawns the REAL supervisor (which runs the check) and waits.
      const watcher = Bun.spawn([process.execPath, "-e", `
        const { spawnVectorHealthCheck } = await import(${JSON.stringify(SUPERVISOR)});
        spawnVectorHealthCheck(${JSON.stringify(v.path)}, { limitMs: 600000, stdio: "ignore", command: ${JSON.stringify(checkArgs(v.path))} });
        await Bun.sleep(600000);`], { env: env(v.dir, { HEALTH_TEST_BLOCK_MS: "60000", HEALTH_TEST_STARTED: started }), stdout: "ignore", stderr: "ignore" });
      procs.push(watcher);
      expect(await waitFor(() => existsSync(started), 20_000)).toBe(true);
      const child = Number(readFileSync(started, "utf8"));
      pids.push(child);
      // The watcher fails; systemd's cleanup sends SIGTERM to every process of the unit (here: watcher, supervisor, child).
      watcher.kill("SIGKILL");
      for (const pid of supervisorAndChild(child)) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
      expect(await waitFor(() => !alive(child), 10_000)).toBe(true);
      expect(row(v.path)).toMatchObject({ state: "incomplete", attempts: i });
    }
    const fourth = Bun.spawnSync(checkArgs(v.path), { env: env(v.dir, {}) });
    expect(fourth.stdout.toString()).toContain("not scanned (attempts-used)");
  }, 120_000);
});

/** The check's pid and its parent (the supervisor). */
function supervisorAndChild(child: number): number[] {
  try {
    const stat = readFileSync(`/proc/${child}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    return [ppid, child];
  } catch {
    return [child];
  }
}

describe("the supervisor enforces the limit on its own", () => {
  async function stuckCheck(mode: "block-watcher" | "kill-watcher") {
    const v = makeVault();
    const started = join(v.dir, "started");
    const watcher = Bun.spawn([process.execPath, "-e", `
      const { spawnVectorHealthCheck } = await import(${JSON.stringify(SUPERVISOR)});
      spawnVectorHealthCheck(${JSON.stringify(v.path)}, { limitMs: 3000, stdio: "ignore", command: ${JSON.stringify(checkArgs(v.path))} });
      ${mode === "block-watcher" ? "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);" : "await Bun.sleep(600000);"}`],
      { env: env(v.dir, { HEALTH_TEST_BLOCK_MS: "60000", HEALTH_TEST_STARTED: started }), stdout: "ignore", stderr: "ignore" });
    procs.push(watcher);
    expect(await waitFor(() => existsSync(started), 20_000)).toBe(true);
    const child = Number(readFileSync(started, "utf8"));
    pids.push(child);
    const t0 = Date.now();
    if (mode === "kill-watcher") watcher.kill("SIGKILL");      // a watcher started by hand dies outside systemd
    // The child holds its page transaction and the lock; the supervisor kills it at its limit (3 s from its start).
    expect(await waitFor(() => !alive(child), 15_000)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
    if (mode === "block-watcher") expect(alive(watcher.pid)).toBe(true);   // the watcher was blocked the whole time
    // The attempt counts; the lock is free at once (the child has exited).
    expect(row(v.path)).toMatchObject({ state: "incomplete", attempts: 1 });
    const lock = acquireHealthLock(v.path, 0);
    expect(lock).not.toBeNull();
    lock!.release();
  }

  it("kills the stuck check while the process that spawned it blocks its own event loop", async () => {
    await stuckCheck("block-watcher");
  }, 60_000);

  it("kills the stuck check after the process that spawned it died outside systemd", async () => {
    await stuckCheck("kill-watcher");
  }, 60_000);
});

describe("what a stuck or blocked check leaves behind", () => {
  it("a full, undrained stderr pipe cannot stop the supervisor's kill", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clawmem-vh-pipe-"));
    dirs.push(dir);
    const pidFile = join(dir, "pid");
    // The stuck child floods the SHARED stderr pipe (nobody reads it) and then waits forever.
    const child = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stderr.write("x".repeat(1 << 20)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600000);`;
    const sup = Bun.spawn([process.execPath, SUPERVISOR, "1500", process.execPath, "-e", child], { stdout: "ignore", stderr: "pipe" });
    procs.push(sup);
    expect(await waitFor(() => existsSync(pidFile), 15_000)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    pids.push(pid);
    expect(await waitFor(() => !alive(pid), 10_000)).toBe(true);
  }, 30_000);

  it("the WAL checkpoints again once the stuck check is killed", async () => {
    const v = makeVault();
    const started = join(v.dir, "started");
    const sup = Bun.spawn([process.execPath, SUPERVISOR, "4000", ...checkArgs(v.path)],
      { env: env(v.dir, { HEALTH_TEST_BLOCK_MS: "60000", HEALTH_TEST_STARTED: started }), stdout: "ignore", stderr: "ignore" });
    procs.push(sup);
    expect(await waitFor(() => existsSync(started), 20_000)).toBe(true);
    const child = Number(readFileSync(started, "utf8"));
    pids.push(child);
    const w = createStore(v.path);
    try {
      for (let i = 0; i < 20; i++) w.db.prepare(`INSERT INTO vault_flags (flag, value, updated_at) VALUES (?, 'x', 'y')`).run(`wal-probe-${i}`);
      // While the check holds its page transaction, the WAL cannot be checkpointed past its snapshot.
      const held = w.db.prepare(`PRAGMA wal_checkpoint(PASSIVE)`).get() as { busy: number; log: number; checkpointed: number };
      expect(held.checkpointed).toBeLessThan(held.log);
      expect(await waitFor(() => !alive(child), 15_000)).toBe(true);
      const after = w.db.prepare(`PRAGMA wal_checkpoint(TRUNCATE)`).get() as { busy: number; log: number; checkpointed: number };
      expect(after.busy).toBe(0);
      expect(after.checkpointed).toBe(after.log);
    } finally {
      w.close();
    }
  }, 60_000);

  it("while the third attempt runs, readers see 'attempts used (3 of 3)', no fault; its verdict then replaces the marker", async () => {
    const v = makeVault();
    await killMidScan(v, "SIGKILL", 1);
    await killMidScan(v, "SIGKILL", 2);
    const started = join(v.dir, "started-third");
    const third = Bun.spawn(checkArgs(v.path), { env: env(v.dir, { HEALTH_TEST_BLOCK_MS: "2500", HEALTH_TEST_STARTED: started }), stdout: "pipe", stderr: "ignore" });
    procs.push(third);
    expect(await waitFor(() => existsSync(started), 20_000)).toBe(true);
    const marker = row(v.path);
    expect(marker).toMatchObject({ state: "incomplete", attempts: 3, lastError: "running" });
    const reader = createStore(v.path, { readonly: true });
    try {
      const status = cachedVectorHealth(reader.db);
      expect(status).toEqual({ kind: "exhausted", attempts: 3 });
      expect(healthFaultsFor(reader.db)).toBe(0);                 // no marking
      const note = vectorHealthNote(status)!;
      expect(note).toContain("automatic attempts used (3 of 3)");
      expect(note).not.toMatch(/stopped|failed/);
    } finally {
      reader.close();
    }
    expect(await new Response(third.stdout).text()).toContain("verdict recorded");
    expect(row(v.path)).toMatchObject({ state: "verdict", bad: 0 });
  }, 120_000);

  it("a reservation that cannot commit: no enumeration, no row", async () => {
    const v = makeVault();
    const started = join(v.dir, "started-noreserve");
    const { Database } = await import("bun:sqlite");
    const blocker = new Database(v.path);
    blocker.exec("BEGIN IMMEDIATE");                     // another writer holds the write lock past the busy timeout
    try {
      const proc = Bun.spawn(checkArgs(v.path), { env: env(v.dir, { HEALTH_TEST_STARTED: started }), stdout: "ignore", stderr: "pipe" });
      procs.push(proc);
      const err = await new Response(proc.stderr).text();
      expect(await proc.exited).toBe(1);
      expect(err).toContain("no verdict recorded");
      expect(existsSync(started)).toBe(false);
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }
    expect(row(v.path)).toBeNull();
  }, 60_000);
});
