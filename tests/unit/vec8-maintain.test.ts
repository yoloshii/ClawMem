import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { describeVec8, healthCheckOwed, maintainVec8, vec8Limits, vec8Work, type Vec8Task } from "../../src/vec8-maintain.ts";
import { readVec8Meta, requestVec8Audit, resetVec8ForTests, usableVec8, vec8TablesExist } from "../../src/vec8.ts";
import { createVec8Runner } from "../../src/vec8-supervisor.ts";
import { acquireHealthLock, recordVectorHealth } from "../../src/vector-health-producer.ts";
import { loadVectorHealth } from "../../src/vector-health-verdict.ts";
import { clearAllEmbeddings } from "../../src/store.ts";
import { ALL_SIZES, bothRoutes, difference, direction, emptyVault, FILTERS, mixedVault, MODEL, near, type Vault } from "../helpers/vec8-vault.ts";

const options = { limits: ALL_SIZES, pauseMs: 0 };
const work = (v: Vault) => vec8Work(v.store.db, ALL_SIZES);
const blocks = (v: Vault) => (v.store.db.prepare(`SELECT count(*) AS blocks, coalesce(sum(n), 0) AS rows FROM vec8_block`).get() as { blocks: number; rows: number });
/** The fast tables are ready, cover every vector once, and answer as the full scan does. */
function sound(v: Vault): void {
  const { db } = v.store;
  expect(work(v)).toMatchObject({ task: null, why: "up to date" });
  const stored: number[] = [];
  for (const b of db.prepare(`SELECT n, rowids FROM vec8_block`).all() as { n: number; rowids: Uint8Array }[]) stored.push(...new Int32Array(b.rowids.slice().buffer));
  expect(new Set(stored).size).toBe(stored.length);
  expect(readVec8Meta(db)!.rows).toBe(stored.length);
  const have = new Set(stored), high = readVec8Meta(db)!.high;
  for (const { rowid } of db.prepare(`SELECT rowid AS rowid FROM vectors_vec_rowids WHERE rowid <= ?`).all(high) as { rowid: number }[]) if (!have.has(rowid)) throw new Error(`row ${rowid} is missing`);
  expect(usableVec8(db, v.dims)).not.toBeNull();
  for (let i = 0; i < 4; i++) for (const opts of Object.values(FILTERS)) {
    const { fast, full, wide } = bothRoutes(v.store, near(v.centers[i]!, 0.1, v.rand), 10, opts);
    expect(difference(fast, full, wide)).toBeNull();
  }
}
const addMany = (v: Vault, n: number, name: string) => v.store.db.transaction(() => { for (let i = 0; i < n; i++) v.add(i % 2 ? "docs" : "_clawmem", `${name}${i}.md`, [near(v.centers[i % 6]!, 0.1, v.rand)]); })();
const remove = (v: Vault, where: string) => {
  v.store.db.prepare(`DELETE FROM vectors_vec WHERE hash_seq IN (SELECT id FROM vectors_vec_rowids WHERE ${where})`).run();
  v.store.db.prepare(`DELETE FROM content_vectors WHERE hash || '_' || seq NOT IN (SELECT id FROM vectors_vec_rowids)`).run();
};

afterEach(() => { resetVec8ForTests(); delete process.env.CLAWMEM_VEC8; delete process.env.CLAWMEM_VEC8_MIN_MB; });

describe("which vaults get the tables", () => {
  it("none by default on a small vault, and nothing is written", async () => {
    const v = mixedVault(50, 32);
    expect(await maintainVec8(v.path)).toMatchObject({ status: "nothing" });
    expect(vec8TablesExist(v.store.db)).toBe(false);
    expect(vec8Limits(undefined)).toEqual({ buildBytes: 512 * 2 ** 20, dropBytes: 384 * 2 ** 20 });
    expect(vec8Limits("100")).toEqual({ buildBytes: 100 * 2 ** 20, dropBytes: 75 * 2 ** 20 });
    expect(vec8Limits("nonsense")).toEqual(vec8Limits(undefined));
    v.store.close();
  });
  it("cleared below the lower threshold, kept between the two, and at rest afterwards", async () => {
    const v = mixedVault(200, 32), bytes = (work(v).vectors) * 32 * 4;
    await maintainVec8(v.path, options);
    expect(vec8Work(v.store.db, { buildBytes: bytes + 1, dropBytes: bytes - 1 })).toMatchObject({ task: null, why: "up to date" });
    const small = { limits: { buildBytes: bytes + 2, dropBytes: bytes + 1 }, pauseMs: 0 };
    expect(await maintainVec8(v.path, small)).toMatchObject({ status: "done", tasks: ["clear"] });
    expect(blocks(v)).toEqual({ blocks: 0, rows: 0 });
    expect(await maintainVec8(v.path, small)).toMatchObject({ status: "nothing" });
    // Between the thresholds a cleared vault stays cleared.
    expect(vec8Work(v.store.db, { buildBytes: bytes + 1, dropBytes: bytes - 1 }).task).toBeNull();
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  });
  it("off means off", async () => {
    const v = mixedVault(50, 32);
    process.env.CLAWMEM_VEC8 = "off";
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "nothing", why: "off (CLAWMEM_VEC8=off)" });
    v.store.close();
  });
});

describe("following the vectors", () => {
  it("appends what is new, fills the last block, compacts what is mostly deleted", async () => {
    const v = mixedVault(600, 32);
    await maintainVec8(v.path, options);
    sound(v);
    const before = blocks(v);
    addMany(v, 300, "few");
    expect(work(v)).toMatchObject({ task: null, tail: 300 });                  // read directly until there are more
    addMany(v, 900, "more");
    expect(work(v).task).toBe("append");
    await maintainVec8(v.path, options);
    sound(v);
    expect(blocks(v).rows).toBe(before.rows + 1200);
    expect((v.store.db.prepare(`SELECT count(*) AS n FROM vec8_block WHERE n < 256`).get() as { n: number }).n).toBeLessThanOrEqual(1);
    remove(v, "rowid < 1400 AND rowid % 4 <> 0");
    expect(work(v)).toMatchObject({ task: "compact" });
    expect((await maintainVec8(v.path, options)).tasks).toContain("compact");
    sound(v);
    expect(work(v).garbage * 4).toBeLessThanOrEqual(readVec8Meta(v.store.db)!.rows);
    v.store.close();
  }, 60_000);

  it("a vector table made again is noticed, by this version's embed --force and by a plain DROP", async () => {
    const v = mixedVault(200, 32);
    await maintainVec8(v.path, options);
    clearAllEmbeddings(v.store.db);
    expect(work(v)).toMatchObject({ task: "clear", why: "no stored vectors" });
    v.store.ensureVecTable(32);
    addMany(v, 1500, "again");
    expect(usableVec8(v.store.db, 32)).toBeNull();
    expect((await maintainVec8(v.path, options)).tasks).toEqual(["clear", "start", "append", "audit"]);
    sound(v);
    clearAllEmbeddings(v.store.db);
    v.store.ensureVecTable(64);
    v.store.db.transaction(() => { for (let i = 0; i < 50; i++) v.add("docs", `wide${i}.md`, [direction(64, v.rand)]); })();
    await maintainVec8(v.path, options);
    expect(readVec8Meta(v.store.db)).toMatchObject({ state: "ready", dims: 64 });
    v.store.close();
  }, 60_000);

  it("a damaged vector: not used while it is there, built again when it is gone", async () => {
    const v = mixedVault(100, 32);
    const bad = new Float32Array(32).fill(NaN);
    v.store.db.prepare(`INSERT INTO vectors_vec (hash_seq, embedding) VALUES ('bad_0', ?)`).run(bad);
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "done", tasks: ["start", "append"] });
    expect(readVec8Meta(v.store.db)).toMatchObject({ state: "unfit" });
    expect(describeVec8(work(v))).toContain("bad_0");
    expect(usableVec8(v.store.db, 32)).toBeNull();
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "nothing" });
    v.store.db.prepare(`DELETE FROM vectors_vec WHERE hash_seq = 'bad_0'`).run();
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  }, 60_000);
});

describe("interruptions", () => {
  it("stopped after any write, the next run finishes, and no search ever goes wrong", async () => {
    class Stop extends Error {}
    /** Run a whole life of the tables; `stopAt`: the write after which the maintainer dies. Returns the number of writes. */
    const life = async (stopAt: number): Promise<number> => {
      const v = mixedVault(500, 32, 9);
      let writes = 0;
      const run = async () => {
        for (let tries = 0; tries < 3; tries++) {
          const outcome = await maintainVec8(v.path, { ...options, afterWrite: () => { if (++writes === stopAt) throw new Stop("killed"); } });
          if (outcome.status !== "failed") { sound(v); return; }
          expect(outcome.why).toBe("killed");
          for (const opts of [{}, FILTERS["without internal"]!]) { const { fast, full, wide } = bothRoutes(v.store, near(v.centers[1]!, 0.1, v.rand), 10, opts); expect(difference(fast, full, wide)).toBeNull(); }
        }
        throw new Error("did not finish");
      };
      await run();
      addMany(v, 1100, "later");
      await run();
      remove(v, "rowid % 3 <> 0");
      await run();
      clearAllEmbeddings(v.store.db); v.store.ensureVecTable(32); addMany(v, 1100, "fresh");
      await run();
      v.store.close();
      return writes;
    };
    const total = await life(Infinity);
    expect(total).toBeGreaterThan(8);
    for (let at = 1; at <= total; at++) await life(at);
  }, 300_000);

  it("two maintainers: one finishes, the other gives way", async () => {
    const v = mixedVault(1500, 32);
    const outcomes = await Promise.all([maintainVec8(v.path, { ...options, pauseMs: 1 }), maintainVec8(v.path, { ...options, pauseMs: 1 })]);
    expect(outcomes.some(o => o.status === "failed")).toBe(false);
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  }, 60_000);

  it("the vector table is dropped while the maintainer works", async () => {
    const v = mixedVault(1500, 32);
    let once = true;
    const outcome = await maintainVec8(v.path, { ...options, afterWrite: (task: Vec8Task) => { if (task === "append" && once) { once = false; clearAllEmbeddings(v.store.db); v.store.ensureVecTable(32); addMany(v, 40, "new"); } } });
    expect(["taken-over", "done"]).toContain(outcome.status);
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  }, 60_000);

  it("the vector table is made again between reading its rows and writing them down: they are not written", async () => {
    const v = mixedVault(1500, 32);
    let once = true;
    const outcome = await maintainVec8(v.path, { ...options, beforeWrite: (task: Vec8Task) => { if (task === "append" && once) { once = false; clearAllEmbeddings(v.store.db); v.store.ensureVecTable(32); addMany(v, 40, "new"); } } });
    expect(outcome).toMatchObject({ status: "taken-over", tasks: ["start", "append"] });
    expect(v.store.db.prepare(`SELECT count(*) AS n FROM vec8_block`).get()).toEqual({ n: 0 });
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  }, 60_000);

  it("a long reader: the maintainer waits, then leaves the rest for the next run", async () => {
    const v = mixedVault(1500, 64);
    const reader = new Database(v.path, { readonly: true });
    reader.exec("BEGIN"); reader.prepare("SELECT count(*) FROM documents").get();
    const outcome = await maintainVec8(v.path, { ...options, walLimit: 200_000, walWaitMs: 0 });
    expect(outcome).toMatchObject({ status: "busy" });
    // A run that would add only a little checks too, before it writes.
    const rev = readVec8Meta(v.store.db)!.rev;
    expect(await maintainVec8(v.path, { ...options, walLimit: 200_000, walWaitMs: 0 })).toMatchObject({ status: "busy" });
    expect(readVec8Meta(v.store.db)!.rev).toBe(rev);
    reader.exec("COMMIT"); reader.close();
    // The log file is still large. Its size alone must not stop the next run.
    expect(await maintainVec8(v.path, { ...options, walLimit: 200_000, walWaitMs: 0 })).toMatchObject({ status: "done" });
    sound(v);
    v.store.close();
  }, 60_000);
});

describe("another process in between", () => {
  /** Another maintainer rebuilds everything at the first write of `task`. */
  const rebuiltAt = async (task: Vec8Task, prepare: (v: Vault) => void) => {
    const v = mixedVault(1600, 32);
    await maintainVec8(v.path, options);
    prepare(v);
    let left = 2, other: Promise<unknown> | null = null;
    const outcome = await maintainVec8(v.path, { ...options, pauseMs: 30, afterWrite: (t) => { if (t === task && --left === 1) other = maintainVec8(v.path, { ...options, rebuild: true }); } });
    expect(other).not.toBeNull();
    await other;
    expect(["taken-over", "done"]).toContain(outcome.status);
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  };
  it("any write in between ends this run: the next one starts from what is there", async () => {
    for (const task of ["append", "compact", "clear"] as const) {
      const v = mixedVault(1600, 32);
      await maintainVec8(v.path, options);
      if (task === "append") addMany(v, 5000, "many");
      if (task === "compact") remove(v, "rowid % 3 <> 0");
      if (task === "clear") { v.store.db.prepare(`UPDATE vec8_meta SET value = '0' WHERE key = 'format'`).run(); }
      let once = true;
      // Right after this run's own write, before it does anything else.
      const outcome = await maintainVec8(v.path, { ...options, afterWrite: (t) => { if (t === task && once) { once = false; v.store.db.prepare(`UPDATE vec8_meta SET value = value + 1 WHERE key = 'rev'`).run(); } } });
      expect(once).toBe(false);
      expect(outcome).toMatchObject({ status: "taken-over" });
      await maintainVec8(v.path, options);
      sound(v);
      v.store.close();
    }
  }, 60_000);
  it("rebuilds while this one compacts: the old plan is dropped", () => rebuiltAt("compact", v => remove(v, "rowid % 3 <> 0")), 60_000);
  it("rebuilds while this one appends", () => rebuiltAt("append", v => addMany(v, 5000, "many")), 60_000);
  it("reports a violation while this one audits: the request stays and is answered", async () => {
    const v = mixedVault(300, 32), { db } = v.store;
    await maintainVec8(v.path, options);
    db.prepare(`UPDATE vec8_meta SET value = json_set(value, '$.rows', 1) WHERE key = 'audit'`).run();     // an audit is due, the tables stay in use
    const meta = usableVec8(db, 32)!;
    let once = true;
    const outcome = await maintainVec8(v.path, { ...options, beforeWrite: (t) => { if (t === "audit" && once) { once = false; requestVec8Audit(db, meta, v.centers[0]!, 5); } } });
    expect(outcome).toMatchObject({ status: "taken-over" });
    expect(work(v)).toMatchObject({ task: "audit", why: "a search met a rounding error above the limit" });
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  }, 60_000);
  it("the row a search complained about is examined, wherever it ranks", async () => {
    const v = mixedVault(1200, 32), { db } = v.store;
    await maintainVec8(v.path, options);
    const query = v.centers[0]!, block = db.prepare(`SELECT id, n, rowids, inv FROM vec8_block WHERE id = 3`).get() as { id: number; rowids: Uint8Array; inv: Uint8Array };
    // One row's factor is wrong. The row is far from the query, so no list of the nearest shows it.
    const row = new Int32Array(block.rowids.slice().buffer)[17]!, inv = new Float32Array(block.inv.slice().buffer);
    inv[17]! *= -1;
    db.prepare(`UPDATE vec8_block SET inv = ? WHERE id = 3`).run(new Uint8Array(inv.buffer));
    requestVec8Audit(db, usableVec8(db, 32)!, query, row);
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "done" });
    expect(readVec8Meta(db)).toMatchObject({ state: "unfit" });
    v.store.close();
  }, 60_000);
});

describe("a complaint about a query that meets too many equal vectors", () => {
  it("is examined all the same", async () => {
    const v = emptyVault(32), same = direction(32, v.rand);
    v.store.db.transaction(() => { for (let i = 0; i < 1300; i++) v.add("docs", `e${i}.md`, [same]); for (let i = 0; i < 1300; i++) v.add("docs", `o${i}.md`, [direction(32, v.rand)]); })();
    await maintainVec8(v.path, options);
    const { db } = v.store, meta = usableVec8(db, 32)!;
    const block = db.prepare(`SELECT id, rowids, inv FROM vec8_block ORDER BY id DESC LIMIT 1`).get() as { id: number; rowids: Uint8Array; inv: Uint8Array };
    const inv = new Float32Array(block.inv.slice().buffer);
    inv[2]! *= 1.5;
    db.prepare(`UPDATE vec8_block SET inv = ? WHERE id = ?`).run(new Uint8Array(inv.buffer), block.id);
    requestVec8Audit(db, meta, same, new Int32Array(block.rowids.slice().buffer)[2]!);
    await maintainVec8(v.path, options);
    expect(readVec8Meta(db)).toMatchObject({ state: "unfit" });
    v.store.close();
  }, 60_000);
});

describe("a complaint about a row that cannot be compared", () => {
  it("is not taken for settled", async () => {
    const v = mixedVault(1200, 32), { db } = v.store;
    await maintainVec8(v.path, options);
    const meta = usableVec8(db, 32)!, { id, rowid } = db.prepare(`SELECT id, rowid AS rowid FROM vectors_vec_rowids WHERE rowid = 400`).get() as { id: string; rowid: number };
    db.prepare(`UPDATE vectors_vec SET embedding = ? WHERE hash_seq = ?`).run(new Float32Array(32).fill(NaN), id);
    requestVec8Audit(db, meta, v.centers[0]!, rowid);
    await maintainVec8(v.path, options);
    expect(readVec8Meta(db)).toMatchObject({ state: "unfit", reason: `the audit found a stored vector that cannot be compared (${id})`, blocked: rowid });
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "nothing" });
    // Taken out by the repair of the vectors: the tables come back by themselves.
    remove(v, `rowid = ${rowid}`);
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "done", tasks: ["clear", "start", "append", "audit"] });
    sound(v);
    v.store.close();
  }, 60_000);
  it("nor one among the rows newer than the blocks", async () => {
    const v = mixedVault(300, 32), { db } = v.store;
    await maintainVec8(v.path, options);
    const meta = usableVec8(db, 32)!;
    db.prepare(`INSERT INTO vectors_vec (hash_seq, embedding) VALUES ('bad_0', ?)`).run(new Float32Array(32).fill(NaN));
    const { rowid } = db.prepare(`SELECT rowid AS rowid FROM vectors_vec_rowids WHERE id = 'bad_0'`).get() as { rowid: number };
    requestVec8Audit(db, meta, v.centers[0]!, 1);
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "done" });
    expect(readVec8Meta(db)).toMatchObject({ state: "unfit", reason: "the audit found a stored vector that cannot be compared (bad_0)", blocked: rowid });
    remove(v, `rowid = ${rowid}`);
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  }, 60_000);
});

describe("beside the stored-vector health check", () => {
  it("says that a check is owed as long as there is no verdict, also after a run that died right after it created the tables", async () => {
    const v = mixedVault(50, 32);
    expect(healthCheckOwed(join(v.path, "absent"))).toBe(false);
    expect(healthCheckOwed(v.path)).toBe(false);                              // no tables, nothing taken from anybody
    await maintainVec8(v.path, { ...options, beforeWrite: () => { throw new Error("killed"); } });
    expect(vec8TablesExist(v.store.db)).toBe(true);
    expect(healthCheckOwed(v.path)).toBe(true);
    await maintainVec8(v.path, options);
    expect(healthCheckOwed(v.path)).toBe(true);
    await recordVectorHealth(v.path, "auto");
    expect(healthCheckOwed(v.path)).toBe(false);
    v.store.close();
  });
  it("a run that died after its last write: the next look still starts that check, until its attempts are used up", async () => {
    const v = mixedVault(50, 32), { db } = v.store;
    await maintainVec8(v.path, options);                                      // all written, and nobody left to start the check
    process.env.CLAWMEM_VEC8_MIN_MB = "0";
    expect(vec8Work(db).task).toBeNull();
    expect(healthCheckOwed(db)).toBe(true);
    expect(await createVec8Runner(v.path).run()).toMatchObject({ status: "nothing" });
    for (let i = 0; i < 300 && healthCheckOwed(db); i++) await Bun.sleep(100);
    expect(healthCheckOwed(db)).toBe(false);
    expect(loadVectorHealth(db)).toEqual({ kind: "clean" });
    db.prepare(`UPDATE vault_flags SET value = ? WHERE flag = 'vector-health'`).run(JSON.stringify({ state: "incomplete", format: 1, generation: 1, attempts: 2, lastError: "", lastAttemptAt: "" }));
    expect(healthCheckOwed(db)).toBe(true);
    db.prepare(`UPDATE vault_flags SET value = ? WHERE flag = 'vector-health'`).run(JSON.stringify({ state: "incomplete", format: 1, generation: 1, attempts: 3, lastError: "", lastAttemptAt: "" }));
    expect(healthCheckOwed(db)).toBe(false);
    v.store.close();
  }, 60_000);
  it("holds that check's lock only for a moment, also when the vault is being written", async () => {
    const v = mixedVault(50, 32);
    const writer = new Database(v.path);
    writer.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "busy" });
    expect(performance.now() - started).toBeLessThan(450);
    writer.exec("ROLLBACK"); writer.close();
    acquireHealthLock(v.path, 0)!.release();
    await maintainVec8(v.path, options);
    sound(v);
    v.store.close();
  });
  it("creates its tables only when that check is not running, and the check waits for that moment", async () => {
    const v = mixedVault(50, 32);
    const lock = acquireHealthLock(v.path, 0)!;
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "busy" });
    expect(vec8TablesExist(v.store.db)).toBe(false);
    lock.release();
    await maintainVec8(v.path, options);
    sound(v);
    expect(await recordVectorHealth(v.path, "auto")).toMatchObject({ status: "recorded" });
    v.store.close();
  });
});

describe("an audit request", () => {
  it("closes the tables to every process, counts once, only for the content the search saw, and waits for no lock", async () => {
    const v = mixedVault(200, 32), { db } = v.store, query = direction(32, v.rand);
    await maintainVec8(v.path, options);
    const meta = usableVec8(db, 32)!;
    requestVec8Audit(db, { ...meta, rev: meta.rev - 1 }, query, 1);
    requestVec8Audit(db, { ...meta, marker: "another" }, query, 1);
    expect(work(v).task).toBeNull();
    const writer = new Database(v.path);
    writer.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    requestVec8Audit(db, meta, query, 1);
    expect(performance.now() - started).toBeLessThan(500);
    writer.exec("ROLLBACK"); writer.close();
    expect(work(v).task).toBeNull();
    db.exec("BEGIN"); requestVec8Audit(db, meta, query, 1); db.exec("COMMIT");
    expect(work(v).task).toBeNull();                                          // never inside a caller's transaction
    requestVec8Audit(db, meta, query, 1);
    const first = readVec8Meta(db)!.audit;
    requestVec8Audit(db, meta, direction(32, v.rand), 2);
    expect(readVec8Meta(db)!.audit).toBe(first!);
    expect(usableVec8(db, 32)).toBeNull();
    expect((db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout).toBeGreaterThan(0);
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "done", tasks: ["audit"] });
    sound(v);
    v.store.close();
  });
  it("a vault of equal vectors ends without the tables, not in an endless audit", async () => {
    const v = emptyVault(32), same = direction(32, v.rand);
    v.store.db.transaction(() => { for (let i = 0; i < 1500; i++) v.add("docs", `e${i}.md`, [same]); })();
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "done" });
    expect(readVec8Meta(v.store.db)).toMatchObject({ state: "unfit", reason: "every sample search met too many nearly equal vectors" });
    expect(await maintainVec8(v.path, options)).toMatchObject({ status: "nothing" });
    v.store.close();
  }, 60_000);
});

describe("several searches of one call", () => {
  it("one pass, and each leg gets what it would get alone, an error included", async () => {
    const v = mixedVault(400, 32), { store } = v;
    const vectors: Record<string, Float32Array | "refuse"> = { a: near(v.centers[0]!, 0.1, v.rand), b: near(v.centers[1]!, 0.1, v.rand), c: "refuse" };
    const { LlamaCpp, setDefaultLlamaCpp } = await import("../../src/llm.ts");
    const { VecPoisonError } = await import("../../src/vector-guard.ts");
    const llm = new LlamaCpp({});
    let embeds = 0;
    llm.embed = (async (text: string) => {
      embeds++;
      const v = vectors[text.trim().slice(-1)]!;
      if (v === "refuse") throw new (VecPoisonError as unknown as new (...a: unknown[]) => Error)("endpoint", "norm", { context: "query" }, "x");
      return { embedding: v, model: MODEL };
    }) as never;
    setDefaultLlamaCpp(llm);
    try {
      const legs = [
        { query: "a", limit: 5, opts: {} }, { query: "b", limit: 20, opts: { excludeCollections: ["_clawmem"] } },
        { query: "c", limit: 5, opts: {} }, { query: "a", limit: 7, opts: { collections: ["notes"] } },
      ];
      const listed = (r: { results: { filepath: string; score: number }[] }) => r.results.map(x => ({ path: x.filepath, score: x.score }));
      const alone = await Promise.all(legs.map(l => store.searchVecDetailed(l.query, MODEL, l.limit, l.opts).catch(e => e as Error)));
      const wide = await Promise.all(legs.map(l => store.searchVecDetailed(l.query, MODEL, l.limit + 60, l.opts).then(listed, () => [])));
      const passes = () => { let n = 0; const p = store.db.prepare; (store.db as { prepare: unknown }).prepare = function (sql: string) { if (/FROM vec8_block ORDER BY id/.test(sql) && !/LIMIT/.test(sql)) n++; return p.call(store.db, sql); }; return () => { (store.db as { prepare: unknown }).prepare = p; return n; }; };
      for (const built of [false, "closed", true]) {
        if (built) await maintainVec8(v.path, options);
        if (built === "closed") requestVec8Audit(store.db, usableVec8(store.db, 32)!, v.centers[0]!, 1);
        embeds = 0;
        const count = passes();
        const answer = await store.searchVecDetailedLegs(legs, MODEL);
        expect(embeds).toBe(built === true ? 3 : 0);
        for (const [i, want] of alone.entries()) {
          if (want instanceof Error) { expect(answer(i)).rejects.toThrow(want.message); continue; }
          const got = await answer(i);
          expect(difference(listed(got), listed(want), wide[i])).toBeNull();
        }
        expect(embeds).toBe(built === true ? 3 : legs.length);                 // never twice for one leg
        expect(count()).toBe(built === true ? 1 : 0);
      }
      // No embedding: empty, with the vault's recorded health, as alone.
      llm.embed = (async () => null) as never;
      store.db.prepare(`INSERT INTO vault_flags (flag, value, updated_at) VALUES ('vector-health', ?, '')`).run(JSON.stringify({ state: "verdict", format: 1, generation: 1, producer: "doctor", startedAt: "", finishedAt: "", clawmemVersion: "", vecVersion: "", vectorRows: 9, examined: 9, bad: 2, byKind: {} }));
      loadVectorHealth(store.db);
      const quiet = await store.searchVecDetailedLegs(legs, MODEL);
      expect(await quiet(0)).toMatchObject({ results: [], healthFaults: 2 });
      expect(await quiet(0)).toEqual(await store.searchVecDetailed("a", MODEL, 5, {}));
    } finally { setDefaultLlamaCpp(null as never); store.close(); }
  }, 60_000);
});

describe("clawmem repair vec8", () => {
  it("exits 0 when the vault has the tables afterwards or is to have none, else 1", () => {
    const repair = (v: Vault, minMb: string, more: Record<string, string> = {}) => {
      const ran = Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/clawmem.ts"), "repair", "vec8"], { env: { ...process.env, INDEX_PATH: v.path, CLAWMEM_VEC8_MIN_MB: minMb, CLAWMEM_NO_LOCAL_MODELS: "true", NO_COLOR: "1", ...more } });
      return { code: ran.exitCode, says: ran.stdout.toString() };
    };
    const v = mixedVault(60, 32);
    expect(repair(v, "0")).toMatchObject({ code: 0, says: expect.stringContaining("vectors, 0 newer ones") });
    const lock = acquireHealthLock(v.path, 5000)!;
    expect(repair(v, "0").code).toBe(0);                                      // the tables exist: that lock is not needed
    lock.release();
    // The old tables are in use, and this run could not replace them: it says so.
    const holder = new Database(v.path);
    holder.exec("BEGIN IMMEDIATE");
    expect(repair(v, "0")).toMatchObject({ code: 1, says: expect.stringContaining("busy") });
    holder.exec("ROLLBACK"); holder.close();
    expect(usableVec8(v.store.db, 32)).not.toBeNull();
    // Ready by its state, and closed by an open request: a run that could do nothing about it says so.
    requestVec8Audit(v.store.db, usableVec8(v.store.db, 32)!, v.centers[0]!, 1);
    const writer = new Database(v.path);
    writer.exec("BEGIN IMMEDIATE");
    expect(repair(v, "0")).toMatchObject({ code: 1, says: expect.stringContaining("busy") });
    writer.exec("ROLLBACK"); writer.close();
    expect(readVec8Meta(v.store.db)!.state).toBe("ready");
    expect(repair(v, "0").code).toBe(0);
    expect(repair(v, "0", { CLAWMEM_VEC8: "off" })).toMatchObject({ code: 0, says: expect.stringContaining("off") });
    expect(blocks(v).rows).toBe(0);
    expect(repair(v, "512")).toMatchObject({ code: 0, says: expect.stringContaining("a full scan is fast") });
    v.store.close();
    const equal = emptyVault(32), same = direction(32, equal.rand);
    equal.store.db.transaction(() => { for (let i = 0; i < 1500; i++) equal.add("docs", `e${i}.md`, [same]); })();
    expect(repair(equal, "0")).toMatchObject({ code: 1, says: expect.stringContaining("not used: every sample search met") });
    equal.store.close();
    const held = mixedVault(60, 32), other = acquireHealthLock(held.path, 0)!;
    expect(repair(held, "0")).toMatchObject({ code: 1, says: expect.stringContaining("busy") });
    other.release();
    held.store.close();
  }, 120_000);
});

describe("the child process", () => {
  it("builds, reports, and is started once at a time", async () => {
    const v = mixedVault(100, 32);
    process.env.CLAWMEM_VEC8_MIN_MB = "0";
    const runner = createVec8Runner(v.path);
    const first = runner.run();
    expect(runner.run()).toBeNull();
    expect(await first).toMatchObject({ status: "done", tasks: ["start", "append", "audit"] });
    sound(v);
    expect(await runner.run({ rebuild: true })).toMatchObject({ status: "done", tasks: ["start", "append", "audit"] });
    runner.stop();
    expect(runner.run()).toBeNull();
    expect(await createVec8Runner(v.path, [process.execPath, "-e", "process.exit(3)"]).run()).toMatchObject({ status: "failed", why: "exit code 3" });
    expect(await createVec8Runner(join(v.path, "absent")).run()).toMatchObject({ status: "failed" });
    const missing = createVec8Runner(v.path, ["/nonexistent/bun"]);
    expect(await missing.run()).toMatchObject({ status: "failed" });
    expect(await missing.run()).toMatchObject({ status: "failed" });           // the first failure left nothing behind
    const slow = createVec8Runner(v.path, ["sleep", "30"]);
    const stopped = slow.run()!;
    slow.stop();
    expect(await stopped).toMatchObject({ status: "failed", why: "stopped by SIGTERM" });
    v.store.close();
  }, 60_000);
});
