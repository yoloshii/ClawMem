/**
 * The supervisor of the automatic stored-vector health check.
 *
 * The watcher spawns this file detached and does nothing else for the check. This process starts the check as its
 * own child, kills it with SIGKILL when the time limit passes, and exits when the child exits. It must stay able to
 * act while the watcher blocks or after the watcher dies, so its module graph is node built-ins ONLY: no SQLite, no
 * store, nothing that can block its event loop. It never opens the producer lock (only the child does), so killing the
 * child frees the lock.
 *
 * Usage: bun vector-health-supervisor.ts <limit-ms> <command> [args...]
 */
import { spawn } from "node:child_process";
import { write } from "node:fs";
import { join } from "node:path";

/** The supervisor's limit — the scan's own 20-minute cap plus one minute. */
export const AUTO_HEALTH_LIMIT_MS = 21 * 60_000;

/**
 * What the watcher calls: spawn this supervisor DETACHED (its own session), running the automatic
 * check `clawmem doctor --vectors --full --record --auto --vault-path <dbPath>` as its child. Returns at once with the
 * supervisor's pid; the caller never waits on it.
 */
export function spawnVectorHealthCheck(dbPath: string, opts: { limitMs?: number; env?: NodeJS.ProcessEnv; stdio?: "inherit" | "ignore"; command?: string[] } = {}): number | undefined {
  const here = import.meta.dir;
  const stdio = opts.stdio ?? "inherit";
  // `command` replaces the check (process tests run a seam-carrying entry); the default is this CLI's own check.
  const command = opts.command ?? [process.execPath, join(here, "clawmem.ts"), "doctor", "--vectors", "--full", "--record", "--auto", "--vault-path", dbPath];
  const child = spawn(process.execPath, [join(here, "vector-health-supervisor.ts"), String(opts.limitMs ?? AUTO_HEALTH_LIMIT_MS), ...command],
    { detached: true, stdio: ["ignore", stdio, stdio], ...(opts.env ? { env: opts.env } : {}) });
  child.on("error", (e) => console.error(`clawmem: the stored-vector health check could not start (${e.message})`));
  child.unref();
  return child.pid;
}

export function superviseHealthCheck(limitMs: number, command: string[]): void {
  const child = spawn(command[0]!, command.slice(1), { stdio: ["ignore", "inherit", "inherit"] });
  const timer = setTimeout(() => {
    // KILL FIRST: the kill must not wait behind anything. The note goes through the thread pool (fs.write), never a
    // synchronous console write, which a full, undrained stderr pipe would block — with the child still holding its
    // transaction and the lock.
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    write(2, `clawmem: the stored-vector health check passed its time limit (${Math.round(limitMs / 1000)} s) and was stopped; the attempt counts\n`, () => { /* best effort */ });
  }, limitMs);
  child.on("exit", (code, signal) => {
    clearTimeout(timer);
    process.exit(code ?? (signal ? 1 : 0));
  });
  child.on("error", (e) => {
    clearTimeout(timer);
    write(2, `clawmem: the stored-vector health check could not start (${e.message})\n`, () => process.exit(1));
  });
}

if (import.meta.main) {
  const [limit, ...command] = process.argv.slice(2);
  const limitMs = Number(limit);
  if (!Number.isFinite(limitMs) || limitMs <= 0 || command.length === 0) {
    console.error("usage: vector-health-supervisor.ts <limit-ms> <command> [args...]");
    process.exit(2);
  }
  superviseHealthCheck(limitMs, command);
}
