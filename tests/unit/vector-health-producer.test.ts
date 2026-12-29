/**
 * Recording the stored-vector health verdict.
 *  - The lock: an OS file lock taken through SQLite; a second producer is refused; a dead holder's lock is free.
 *  - The automatic producer scans only a vault with no verdict, reserves its attempt BEFORE scanning, and stops after
 *    3 attempts; a failure keeps the attempt counted. doctor/repair always scan and keep the row on a failure.
 *  - Publication is a compare-and-swap, refused when the table changed (schema_version, dimension) or the vault path
 *    names another file.
 *  - The paged scan finds what the one-transaction scan finds, orphans included, and aborts on a re-created table.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { renameSync, copyFileSync, readFileSync } from "fs";
import { join } from "path";
import { createStore } from "../../src/store.ts";
import { scanVectorHealth, scanVectorHealthPaged, VectorHealthScanAborted } from "../../src/vector-health.ts";
import { acquireHealthLock, recordVectorHealth } from "../../src/vector-health-producer.ts";
import { doctorStoredVectors } from "../../src/vector-health-doctor.ts";
import {
  AUTO_ATTEMPTS_MAX, VECTOR_HEALTH_FLAG, healthStatusOf, readHealthRow, vectorHealthNote, type HealthMarker,
} from "../../src/vector-health-verdict.ts";
import { BAD, HEALTHY, addDocument, fileVault, setVector } from "../helpers/vector-health-vault.ts";

const ROOT = join(import.meta.dir, "../..");
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function vault(docs: Record<string, readonly (readonly number[])[]>) {
  const v = fileVault(docs);
  v.store.close();
  cleanups.push(v.done);
  return v;
}
function row(path: string) {
  const s = createStore(path, { readonly: true });
  try { return readHealthRow(s.db).row; } finally { s.close(); }
}
const fast = { paged: { pauseMs: 0 } };

/** A process that takes the producer lock and holds it until killed. */
function holder(path: string) {
  const script = `
    import { acquireHealthLock } from ${JSON.stringify(join(ROOT, "src/vector-health-producer.ts"))};
    const lock = acquireHealthLock(${JSON.stringify(path)}, 0);
    console.log(lock ? "held" : "busy");
    // Deliberately NOT referenced again: a lock object nothing references must still hold (regression, 2026-11-28 —
    // before the held-lock set, the runtime finalized the handle and released the lock within a second).
    await Bun.sleep(60_000);
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  cleanups.push(() => { try { proc.kill("SIGKILL"); } catch { /* gone */ } });
  return proc;
}
async function firstLine(proc: ReturnType<typeof holder>): Promise<string> {
  const reader = proc.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(value).trim();
}

describe("the producer lock: an OS file lock through SQLite", () => {
  it("a second process is refused while the lock is held, and a killed holder's lock is free at once", async () => {
    const v = vault({ a: [HEALTHY] });
    const proc = holder(v.path);
    expect(await firstLine(proc)).toBe("held");
    expect(acquireHealthLock(v.path, 0)).toBeNull();
    expect((await recordVectorHealth(v.path, "auto", fast)).status).toBe("skipped");
    proc.kill("SIGKILL");
    await proc.exited;
    const lock = acquireHealthLock(v.path, 0);
    expect(lock).not.toBeNull();
    lock!.release();
  });

  it("doctor waits for the lock, then refuses and records nothing", async () => {
    const v = vault({ a: [HEALTHY] });
    const proc = holder(v.path);
    expect(await firstLine(proc)).toBe("held");
    const started = Date.now();
    const outcome = await recordVectorHealth(v.path, "doctor", { lockWaitMs: 300 });
    expect(outcome.status).toBe("failed");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(row(v.path)).toBeNull();
  });

  it("one process cannot take it twice (the second try is refused), and release frees it", () => {
    const v = vault({ a: [HEALTHY] });
    const one = acquireHealthLock(v.path, 0)!;
    expect(acquireHealthLock(v.path, 0)).toBeNull();
    one.release();
    const two = acquireHealthLock(v.path, 0);
    expect(two).not.toBeNull();
    two!.release();
  });
});

describe("the automatic producer", () => {
  it("records a verdict on a vault with none, then never scans it again", async () => {
    const v = vault({ a: [HEALTHY], b: [BAD.zero], c: [BAD.nan, HEALTHY] });
    const first = await recordVectorHealth(v.path, "auto", fast);
    expect(first.status).toBe("recorded");
    const r = row(v.path)!;
    expect(r.state).toBe("verdict");
    if (r.state !== "verdict") return;
    expect(r.bad).toBe(2);
    expect(r.producer).toBe("auto");
    expect(healthStatusOf(r)).toEqual({ kind: "bad", bad: 2 });
    expect(await recordVectorHealth(v.path, "auto", fast)).toEqual({ status: "skipped", reason: "verdict-exists" });
  });

  it("reserves its attempt (committed) BEFORE it scans", async () => {
    const v = vault({ a: [HEALTHY] });
    let seen: HealthMarker | null = null;
    await recordVectorHealth(v.path, "auto", { ...fast, beforeScan: () => { seen = row(v.path) as HealthMarker; } });
    expect(seen).toMatchObject({ state: "incomplete", attempts: 1, lastError: "running" });
  });

  it("a failed scan keeps its attempt counted; after 3 the vault is not scanned again", async () => {
    const v = vault({ a: [HEALTHY], b: [HEALTHY] });
    const failing = { paged: { pauseMs: 0, insidePage: () => { throw new Error("boom"); } } };
    for (let i = 1; i <= AUTO_ATTEMPTS_MAX; i++) {
      const outcome = await recordVectorHealth(v.path, "auto", failing);
      expect(outcome.status).toBe("failed");
      expect(row(v.path)).toMatchObject({ state: "incomplete", attempts: i, lastError: "boom" });
    }
    expect(await recordVectorHealth(v.path, "auto", fast)).toEqual({ status: "skipped", reason: "attempts-used" });
    // The reader says the attempts are used — never that the check stopped or failed.
    const note = vectorHealthNote(healthStatusOf(row(v.path)))!;
    expect(note).toContain(`automatic attempts used (3 of 3)`);
    expect(note).toContain("clawmem doctor --full");
    expect(note).not.toMatch(/stopped|failed/);
  });

  it("an attempt counts even when its process ends without a word (the marker stays 'running')", async () => {
    const v = vault({ a: [HEALTHY] });
    // The scan never returns to record anything: as a killed process, it leaves only its reservation.
    const p = recordVectorHealth(v.path, "auto", { ...fast, beforeScan: () => { throw new Error("killed"); } });
    expect((await p).status).toBe("failed");
    expect(row(v.path)).toMatchObject({ state: "incomplete", attempts: 1 });
  });

  it("a re-created vector table between pages aborts the scan: nothing published", async () => {
    const v = vault({ a: [HEALTHY], b: [HEALTHY], c: [HEALTHY] });
    const outcome = await recordVectorHealth(v.path, "auto", {
      paged: {
        pageSize: 1, pauseMs: 0,
        betweenPages: (_pass, n) => {
          if (n !== 1) return;
          const s = createStore(v.path);
          s.db.exec(`DROP TABLE vectors_vec`);
          s.ensureVecTable(2);                           // the same dimension: only schema_version tells
          s.close();
        },
      },
    });
    expect(outcome.status).toBe("failed");
    expect(row(v.path)).toMatchObject({ state: "incomplete", attempts: 1 });
    expect((outcome as { error: string }).error).toContain("changed");
  });

  it("a verdict another producer recorded during the scan wins: this one is not published (CAS)", async () => {
    const v = vault({ a: [HEALTHY] });
    const outcome = await recordVectorHealth(v.path, "auto", {
      ...fast,
      beforeScan: async () => {
        // The lock refuses a second producer while this one scans ...
        expect((await recordVectorHealth(v.path, "doctor", { lockWaitMs: 0 })).status).toBe("failed");
        // ... and a row changed behind the lock anyway (a writer that ignores it) is caught by the swap.
        const s = createStore(v.path);
        s.db.prepare(`UPDATE vault_flags SET value = ? WHERE flag = ?`).run(JSON.stringify({ state: "incomplete", format: 1, generation: 9, attempts: 1, lastError: "other", lastAttemptAt: "x" }), VECTOR_HEALTH_FLAG);
        s.close();
      },
    });
    expect(outcome.status).toBe("failed");
    expect(row(v.path)).toMatchObject({ generation: 9, lastError: "other" });
  });

  it("refuses to publish when the vault path names another file (inode check)", async () => {
    const v = vault({ a: [HEALTHY] });
    const outcome = await recordVectorHealth(v.path, "doctor", {
      beforeScan: () => {
        copyFileSync(v.path, v.path + ".copy");
        renameSync(v.path + ".copy", v.path);           // the path now names a new file
      },
    });
    expect(outcome.status).toBe("failed");
    expect((outcome as { error: string }).error).toContain("another file");
  });
});

describe("doctor and repair producers", () => {
  it("doctor always scans and records, even over a verdict and an exhausted marker", async () => {
    const v = vault({ a: [BAD.infinite] });
    expect((await recordVectorHealth(v.path, "doctor")).status).toBe("recorded");
    expect(row(v.path)).toMatchObject({ state: "verdict", bad: 1, producer: "doctor", generation: 1 });
    const s = createStore(v.path);
    setVector(s, (s.db.prepare(`SELECT hash || '_' || seq AS k FROM content_vectors`).get() as { k: string }).k, HEALTHY);
    s.db.prepare(`UPDATE vault_flags SET value = ? WHERE flag = ?`)
      .run(JSON.stringify({ state: "incomplete", format: 1, generation: 5, attempts: 3, lastError: "x", lastAttemptAt: "y" }), VECTOR_HEALTH_FLAG);
    s.close();
    expect((await recordVectorHealth(v.path, "doctor")).status).toBe("recorded");
    expect(row(v.path)).toMatchObject({ state: "verdict", bad: 0, generation: 6 });
  });

  it("a failed doctor scan keeps the recorded verdict", async () => {
    const v = vault({ a: [BAD.zero] });
    await recordVectorHealth(v.path, "doctor");
    const before = row(v.path);
    const outcome = await recordVectorHealth(v.path, "doctor", { beforePublish: () => { throw new Error("disk"); } });
    expect(outcome.status).toBe("failed");
    expect(row(v.path)).toEqual(before);
  });
});

describe("the paged scan", () => {
  it("finds what the one-transaction scan finds, orphans included, in pages of one", async () => {
    const v = fileVault({ a: [HEALTHY], b: [BAD.zero, HEALTHY], c: [BAD.huge] });
    cleanups.push(v.done);
    // Two orphans: a vector row with no metadata row, one bad, one healthy.
    setVector(v.store, "orphanbad_0", BAD.nan);
    setVector(v.store, "orphangood_0", HEALTHY);
    const whole = scanVectorHealth(v.store.db, { full: true });
    const paged = await scanVectorHealthPaged(v.store.db, { pageSize: 1, pauseMs: 0 });
    expect(paged.report.bad).toBe(whole.bad);
    expect(paged.report.byKind).toEqual(whole.byKind);
    expect(paged.report.examined).toBe(whole.examined);
    expect(paged.report.orphans).toBe(2);
    expect(paged.report.findings.map(f => f.hashSeq).sort()).toEqual(whole.findings.map(f => f.hashSeq).sort());
    expect(paged.report.bad).toBe(3);
  });

  it("each page is its own transaction: none is open between pages", async () => {
    const v = fileVault({ a: [HEALTHY], b: [HEALTHY], c: [HEALTHY] });
    cleanups.push(v.done);
    const open: boolean[] = [];
    await scanVectorHealthPaged(v.store.db, { pageSize: 1, pauseMs: 0, betweenPages: () => { open.push(v.store.db.inTransaction); } });
    expect(open.length).toBeGreaterThan(2);
    expect(open.every(o => o === false)).toBe(true);
  });

  it("aborts at the next page when the table is re-created at the same dimension (per-page schema_version)", async () => {
    const v = fileVault({ a: [HEALTHY], b: [HEALTHY], c: [HEALTHY] });
    cleanups.push(v.done);
    let pagesAfter = 0;
    await expect(scanVectorHealthPaged(v.store.db, {
      pageSize: 1, pauseMs: 0,
      betweenPages: (_pass, n) => {
        if (n === 1) { v.store.db.exec(`DROP TABLE vectors_vec`); v.store.ensureVecTable(2); }
        else pagesAfter++;
      },
    })).rejects.toBeInstanceOf(VectorHealthScanAborted);
    expect(pagesAfter).toBe(0);                          // the very next page refused: nothing scanned on the new table
  });

  it("stops at its wall-time cap", async () => {
    const v = fileVault({ a: [HEALTHY], b: [HEALTHY] });
    cleanups.push(v.done);
    let t = 0;
    await expect(scanVectorHealthPaged(v.store.db, { pageSize: 1, pauseMs: 0, capMs: 10, now: () => (t += 20) as never }))
      .rejects.toBeInstanceOf(VectorHealthScanAborted);
  });
});

describe("the supervisor's module graph", () => {
  it("imports node built-ins only — static, side-effect, dynamic and re-exports alike", () => {
    const src = readFileSync(join(ROOT, "src/vector-health-supervisor.ts"), "utf8");
    const specs = new Bun.Transpiler({ loader: "ts" }).scanImports(src).map(i => i.path);
    expect(specs.length).toBeGreaterThan(0);
    for (const spec of specs) expect(spec.startsWith("node:")).toBe(true);
    // The scanner sees every import form (a control, so a blind scanner cannot pass the check above).
    const control = new Bun.Transpiler({ loader: "ts" }).scanImports(`import "a"; export * from "b"; export { c } from "c"; await import("d");`).map(i => i.path).sort();
    expect(control).toEqual(["a", "b", "c", "d"]);
  });
});

describe("publication, cap and schema guards", () => {
  it("a last page that runs past the cap aborts: no verdict from a scan outside its cap", async () => {
    const v = fileVault({ a: [HEALTHY] });
    cleanups.push(v.done);
    let t = 0;
    let inside = 0;
    await expect(scanVectorHealthPaged(v.store.db, {
      pageSize: 1000, pauseMs: 0, capMs: 100, now: () => t as never,
      insidePage: (pass) => { inside++; if (pass === "orphans") t = 1_000; },   // the clock passes the cap inside the LAST page
    })).rejects.toBeInstanceOf(VectorHealthScanAborted);
    expect(inside).toBe(2);                               // one keys page and one orphan page: no page boundary after it
  });

  it("the producer writes ONLY its row: no general migration runs on the vault", async () => {
    const v = vault({ a: [HEALTHY], b: [BAD.zero] });
    // A state the general start-up repair would change: an active document that is archived.
    const s0 = createStore(v.path);
    s0.db.prepare(`UPDATE documents SET archived_at = '2026-01-01T00:00:00Z' WHERE path = 'a.md'`).run();
    s0.close();
    const snapshot = () => {
      const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
      const db = new Database(v.path, { readonly: true });
      try {
        const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'vault_flags' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name`).all() as { name: string }[]).map(t => t.name);
        return tables.map(t => `${t}:${Bun.hash(JSON.stringify(db.prepare(`SELECT * FROM "${t}"`).all(), (_k, val) => val instanceof Uint8Array ? Array.from(val) : val))}`).join("|");
      } finally { db.close(); }
    };
    const before = snapshot();
    expect((await recordVectorHealth(v.path, "auto", fast)).status).toBe("recorded");
    expect(snapshot()).toBe(before);
    const s = createStore(v.path, { readonly: true });
    try {
      expect((s.db.prepare(`SELECT active FROM documents WHERE path = 'a.md'`).get() as { active: number }).active).toBe(1);
    } finally { s.close(); }
  });

  it("refuses a vault whose schema it does not write to, and creates nothing", async () => {
    const v = vault({ a: [HEALTHY] });
    const s = createStore(v.path);
    s.db.exec(`DROP TABLE vault_flags`);
    s.close();
    const outcome = await recordVectorHealth(v.path, "doctor");
    expect(outcome.status).toBe("failed");
    expect((outcome as { error: string }).error).toContain("no vault_flags table");
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(v.path, { readonly: true });
    try { expect(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'vault_flags'`).get()).toBeNull(); } finally { db.close(); }
  });

  it("doctor --full: a clean scan whose verdict was NOT published is a problem (no 'all checks passed')", async () => {
    const v = vault({ a: [HEALTHY] });
    const said = await doctorStoredVectors(v.path, true, { beforePublish: () => { throw new Error("simulated refusal"); } });
    expect(said.clean).toBe(true);
    expect(said.verdict).toMatchObject({ recorded: false });
    expect(said.problem).toBe(true);
    const ok = await doctorStoredVectors(v.path, true);
    expect(ok.verdict).toMatchObject({ recorded: true, bad: 0 });
    expect(ok.problem).toBe(false);
  });
});

describe("row revisions and the reservation's swap", () => {
  it("every write is a new revision: reservation, error, reservation, error, ... verdict", async () => {
    const v = vault({ a: [HEALTHY] });
    const failing = { paged: { pauseMs: 0, insidePage: () => { throw new Error("boom"); } } };
    await recordVectorHealth(v.path, "auto", failing);
    expect(row(v.path)).toMatchObject({ attempts: 1, generation: 2, lastError: "boom" });   // reservation 1, error 2
    await recordVectorHealth(v.path, "auto", failing);
    expect(row(v.path)).toMatchObject({ attempts: 2, generation: 4 });
    await recordVectorHealth(v.path, "auto", fast);
    expect(row(v.path)).toMatchObject({ state: "verdict", generation: 6 });                  // reservation 5, verdict 6
  });

  it("a reservation whose swap finds the row changed: no scan at all, the other writer's row stays", async () => {
    const v = vault({ a: [HEALTHY] });
    let pages = 0;
    const other = JSON.stringify({ state: "incomplete", format: 1, generation: 7, attempts: 1, lastError: "other", lastAttemptAt: "x" });
    const outcome = await recordVectorHealth(v.path, "auto", {
      paged: { pauseMs: 0, insidePage: () => { pages++; } },
      beforeReserve: () => {
        const s = createStore(v.path);
        s.db.prepare(`INSERT INTO vault_flags (flag, value, updated_at) VALUES (?, ?, 'x')`).run(VECTOR_HEALTH_FLAG, other);
        s.close();
      },
    });
    expect(outcome).toEqual({ status: "skipped", reason: "reservation-lost" });
    expect(pages).toBe(0);
    expect(row(v.path)).toMatchObject({ generation: 7, lastError: "other" });
  });

  it("the automatic producer reports each pass's wall time", async () => {
    const v = vault({ a: [HEALTHY], b: [HEALTHY] });
    const outcome = await recordVectorHealth(v.path, "auto", fast);
    expect(outcome.status).toBe("recorded");
    const passMs = (outcome as { passMs?: { keys: number; orphans: number } }).passMs!;
    expect(passMs.keys).toBeGreaterThanOrEqual(0);
    expect(passMs.orphans).toBeGreaterThanOrEqual(0);
  });
});
