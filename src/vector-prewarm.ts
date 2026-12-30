/**
 * The watcher's vector cache warm-up, in a process of its own.
 *
 * The warm-up used to be a KNN scan on the watcher's own connection. That call is synchronous, and the watcher also
 * answers the hooks' vector searches and follows file changes: for as long as the scan read a cold index from disk —
 * minutes, on a vault of several GB — it did neither. The OS page cache is shared between processes, so a child can
 * fill it as well, and it reads the chunks in parallel (vector-prewarm-child.ts).
 *
 * This module only starts the child, waits for it and stops it. It never touches the database.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { elapsed, evidenceMs, monoNow } from "./clock.ts";

/** A warm-up that takes longer is stopped: a disk this slow must not keep vector search off. */
export const PREWARM_LIMIT_MS = 600_000;
/** Threads the child reads with, unless CLAWMEM_PREWARM_READERS says otherwise. */
export const PREWARM_DEFAULT_READERS = 8;
const PREWARM_MAX_READERS = 32;

/** CLAWMEM_PREWARM_READERS: a whole number from 1 to 32; anything else is the default. */
export function resolvePrewarmReaders(raw: string | undefined): number {
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= PREWARM_MAX_READERS ? n : PREWARM_DEFAULT_READERS;
}

export type PrewarmResult =
  | { status: "warmed"; bytes: number; ms: number }
  | { status: "no-vectors" }
  | { status: "failed"; reason: string }
  /** `stop()` ended it. */
  | { status: "stopped" };

export interface VectorPrewarmer {
  /** Start a warm-up. Null while the last one is not over (they never overlap) or after `stop()`. Never rejects. */
  run(): Promise<PrewarmResult> | null;
  running(): boolean;
  /** Kill a running child and refuse further runs. */
  stop(): void;
}

export function createVectorPrewarmer(dbPath: string, opts: { limitMs?: number; readers?: number; command?: string[] } = {}): VectorPrewarmer {
  const limitMs = opts.limitMs ?? PREWARM_LIMIT_MS;
  const readers = opts.readers ?? resolvePrewarmReaders(process.env.CLAWMEM_PREWARM_READERS);
  // `command` replaces the reader (tests: a child that hangs, dies or prints nonsense).
  const command = opts.command ?? [process.execPath, join(import.meta.dir, "vector-prewarm-child.ts"), dbPath, String(limitMs), String(readers)];
  let child: ChildProcess | null = null;
  let endNow: ((result: PrewarmResult) => void) | null = null;
  let stopped = false;

  return {
    run() {
      if (child || endNow || stopped) return null;
      const startedAt = monoNow();
      return new Promise<PrewarmResult>((resolve) => {
        let out = "";
        let settled = false;
        let proc: ChildProcess;
        try {
          proc = spawn(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "inherit"] });
        } catch (e) {
          return resolve({ status: "failed", reason: e instanceof Error ? e.message : String(e) });
        }
        child = proc;
        const settle = (result: PrewarmResult) => {
          if (settled) return;                          // `close` also follows the limit, stop() and a spawn error
          settled = true;
          clearTimeout(timer);
          endNow = null;
          resolve(result);
        };
        endNow = settle;
        // Settled here, not when the process is gone: a read from a disk that hangs can hold off even SIGKILL.
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          settle({ status: "failed", reason: `stopped after ${Math.round(limitMs / 1000)} s` });
        }, limitMs);
        proc.stdout!.on("data", (d: Buffer) => { out += d.toString("utf8"); });
        // A run is over when its result is settled (`endNow`) AND the reader is gone (`child`), in either order: the next
        // one must not start beside a reader that a hanging disk keeps alive, nor before this one's `close`.
        proc.on("exit", () => { child = null; });
        proc.on("error", (e) => {
          if (proc.pid === undefined) child = null;       // it never started, so no `exit` follows
          settle({ status: "failed", reason: e.message });
        });
        proc.on("close", (code, signal) => {
          let reply: { chunks?: unknown; bytes?: unknown; error?: unknown } = {};
          try { reply = JSON.parse(out) ?? {}; } catch { /* not a reply: the exit is the reason */ }
          if (code === 0 && typeof reply.chunks === "number" && typeof reply.bytes === "number") {
            return settle(reply.chunks === 0 ? { status: "no-vectors" } : { status: "warmed", bytes: reply.bytes, ms: evidenceMs(elapsed(startedAt)) });
          }
          settle({ status: "failed", reason: typeof reply.error === "string" ? reply.error : `the reader ended with ${signal ?? `exit code ${code}`}` });
        });
      });
    },
    running: () => child !== null || endNow !== null,
    stop() {
      stopped = true;
      child?.kill("SIGKILL");
      endNow?.({ status: "stopped" });
    },
  };
}

/** The line the watcher logs for a warm-up; null when there is nothing to say. */
export function prewarmNote(result: PrewarmResult): string | null {
  if (result.status === "warmed") return `vector cache prewarmed (${(result.bytes / 1e6).toFixed(0)} MB in ${(result.ms / 1000).toFixed(1)} s)`;
  if (result.status === "failed") return `vector cache warm-up failed: ${result.reason} — the next vector searches may have to read the index from disk`;
  return null;
}

/**
 * Warm again on an interval. On a host under memory pressure the kernel can evict the vectors between two prompts;
 * touching them keeps them resident more often (a better chance, not a guarantee). A tick that finds a warm-up still
 * running is skipped. Returns the interval handle — the caller clears it on shutdown — or null when disabled
 * (intervalMs <= 0 or not finite). The handle is unref'd, so it never keeps the process alive.
 */
export function startPeriodicPrewarm(
  prewarmer: Pick<VectorPrewarmer, "run">,
  intervalMs: number,
  onResult?: (result: PrewarmResult) => void,
): ReturnType<typeof setInterval> | null {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null;
  const timer = setInterval(() => {
    void prewarmer.run()?.then((result) => {
      try { onResult?.(result); } catch { /* the observer must never break the timer */ }
    });
  }, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}
