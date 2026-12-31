/** Starts the maintainer of the fast-search tables (vec8-child.ts), one at a time, and stops it. Touches no database. */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { Vec8Outcome } from "./vec8-maintain.ts";

export interface Vec8Runner {
  /** Null while the last run is not over or after `stop()`. Never rejects. */
  run(options?: { rebuild?: boolean }): Promise<Vec8Outcome> | null;
  stop(): void;
}

export function createVec8Runner(dbPath: string, command: string[] = [process.execPath, join(import.meta.dir, "vec8-child.ts"), dbPath]): Vec8Runner {
  let child: ChildProcess | null = null;
  let busy = false, stopped = false;
  return {
    run(options = {}) {
      if (busy || stopped) return null;
      busy = true;
      return new Promise<Vec8Outcome>((resolve) => {
        let out = "", over = false;
        /** This run is over, once: a late event of its child must not end the next run. */
        const end = (outcome: Vec8Outcome) => { if (over) return; over = true; busy = false; child = null; resolve(outcome); };
        const failed = (why: string): Vec8Outcome => ({ status: "failed", why, tasks: [] });
        let started: ChildProcess;
        try {
          started = spawn(command[0]!, [...command.slice(1), ...(options.rebuild ? ["--rebuild"] : [])], { stdio: ["ignore", "pipe", "inherit"] });
        } catch (e) { end(failed((e as Error).message)); return; }
        child = started;
        started.stdout!.on("data", (chunk) => { out += String(chunk); });
        // A child that never started has no "close"; one that did is waited for.
        started.on("error", (e) => { if (started.pid === undefined) end(failed(e.message)); });
        started.on("close", (code, signal) => {
          try { end(JSON.parse(out.trim().split("\n").pop() ?? "") as Vec8Outcome); }
          catch { end(failed(signal ? `stopped by ${signal}` : `exit code ${code}`)); }
        });
      });
    },
    stop() { stopped = true; child?.kill("SIGTERM"); },
  };
}
