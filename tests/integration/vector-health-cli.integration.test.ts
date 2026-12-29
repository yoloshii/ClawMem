/**
 * The SHIPPED stored-vector health check, end to end (no test seams):
 *  - the watcher's spawn → the real supervisor → `clawmem doctor --vectors --full --record --auto` records a verdict;
 *  - run again, or while another producer holds the lock, the automatic check is silent and exits 0;
 *  - `repair vectors --run`: a verdict that could not be recorded is reported in --json, and does NOT change the
 *    command's exit status (that follows the repair phases).
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createStore } from "../../src/store.ts";
import { readHealthRow } from "../../src/vector-health-verdict.ts";
import { spawnVectorHealthCheck } from "../../src/vector-health-supervisor.ts";
import { HEALTHY, BAD, addDocument } from "../helpers/vector-health-vault.ts";

const ROOT = join(import.meta.dir, "../..");
const dirs: string[] = [];
const procs: { kill: (s?: number | NodeJS.Signals) => void }[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) { try { p.kill("SIGKILL"); } catch { /* gone */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function makeVault(vectors: readonly (readonly number[])[] = [HEALTHY, HEALTHY]) {
  const dir = mkdtempSync(join(tmpdir(), "clawmem-vh-cli-"));
  dirs.push(dir);
  const path = join(dir, "vault.sqlite");
  const s = createStore(path);
  s.ensureVecTable(2);
  vectors.forEach((v, i) => addDocument(s, `d${i}`, [v]));
  s.close();
  return { dir, path };
}
function row(path: string) {
  const s = createStore(path, { readonly: true });
  try { return readHealthRow(s.db).row; } finally { s.close(); }
}
const env = (dir: string, path: string) => ({
  ...process.env as Record<string, string>, HOME: dir, CLAWMEM_CONFIG_DIR: join(dir, ".config", "clawmem"),
  CLAWMEM_NO_LOCAL_MODELS: "true", INDEX_PATH: path,
});
function cli(dir: string, path: string, ...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(ROOT, "src/clawmem.ts"), ...args], { cwd: ROOT, env: env(dir, path) });
  return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
}
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (cond()) return true; await Bun.sleep(50); }
  return cond();
}
function holdLock(path: string) {
  const script = `
    import { acquireHealthLock } from ${JSON.stringify(join(ROOT, "src/vector-health-producer.ts"))};
    console.log(acquireHealthLock(${JSON.stringify(path)}, 0) ? "held" : "busy");
    await Bun.sleep(600_000);`;
  const p = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  procs.push(p);
  return p;
}
async function firstLine(p: ReturnType<typeof holdLock>) {
  const r = p.stdout.getReader(); const { value } = await r.read(); r.releaseLock();
  return new TextDecoder().decode(value).trim();
}

describe("the shipped automatic check", () => {
  it("the watcher's spawn → supervisor → CLI records a verdict", async () => {
    const v = makeVault([HEALTHY, BAD.zero]);
    spawnVectorHealthCheck(v.path, { stdio: "ignore", env: env(v.dir, v.path) });
    expect(await waitFor(() => row(v.path)?.state === "verdict", 30_000)).toBe(true);
    expect(row(v.path)).toMatchObject({ state: "verdict", producer: "auto", bad: 1 });
  }, 60_000);

  it("records once, then is silent; silent (exit 0) when another producer holds the lock", async () => {
    const v = makeVault();
    const first = cli(v.dir, v.path, "doctor", "--vectors", "--full", "--record", "--auto", "--vault-path", v.path);
    expect(first.code).toBe(0);
    expect(first.out).toContain("verdict recorded");
    expect(first.out).toMatch(/keys pass [0-9.]+ s, orphan pass [0-9.]+ s/);
    const again = cli(v.dir, v.path, "doctor", "--vectors", "--full", "--record", "--auto", "--vault-path", v.path);
    expect(again).toMatchObject({ code: 0, out: "" });

    const w = makeVault();
    const holder = holdLock(w.path);
    expect(await firstLine(holder)).toBe("held");
    const busy = cli(w.dir, w.path, "doctor", "--vectors", "--full", "--record", "--auto", "--vault-path", w.path);
    expect(busy).toMatchObject({ code: 0, out: "" });
    expect(row(w.path)).toBeNull();
  }, 60_000);
});

describe("repair vectors --run and the verdict", () => {
  it("a verdict that could not be recorded is in --json; the exit status follows the repair phases", async () => {
    const v = makeVault([HEALTHY, BAD.nan]);
    const holder = holdLock(v.path);                     // the verdict cannot be recorded: the lock stays held 60 s+
    expect(await firstLine(holder)).toBe("held");
    const r = cli(v.dir, v.path, "repair", "vectors", "--run", "--json");
    const json = JSON.parse(r.out) as { exit: number; vectors: { deleted: number }; healthVerdict: { recorded: boolean; error?: string } };
    expect(json.vectors.deleted).toBe(1);
    expect(json.healthVerdict.recorded).toBe(false);
    expect(json.healthVerdict.error).toContain("held the lock");
    expect(r.code).toBe(json.exit);                       // 0: both repair phases completed
    expect(r.code).toBe(0);
  }, 120_000);
});
