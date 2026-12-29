/**
 * A SENTINEL for a defect of the installed sqlite-vec, not a test of ClawMem's code.
 *
 * In a vec0 table of two chunks (1,024 rows each), a vector with no cosine distance (here a zero vector) stored as the
 * FIRST row of the earlier chunk makes a cosine KNN query skip that whole chunk: the nearer rows in it never come back,
 * and the bad row does not come back either — nothing in the result shows rows were missed. ClawMem cannot see this
 * from a search; it records a full scan's verdict instead and marks vector legs `vector-fault`.
 *
 * This test pins TODAY's behaviour of the installed build. When it FAILS, sqlite-vec has changed: revisit the docs
 * that describe the defect, and whether the verdict marking is still needed. The other admitted
 * build runs the same fixture as a release-checklist step (the suite runs on the installed one only): point
 * CLAWMEM_TEST_SQLITE_VEC_PATH at that build's loadable file and run this file alone, as for sqlite-vec-pin.test.ts.
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";

const unit = (d: number) => { const a = Math.acos(1 - d); return new Float32Array([Math.cos(a), Math.sin(a)]); };

function knn(firstRow: Float32Array): string[] {
  const db = new Database(":memory:");
  try {
    const path = process.env.CLAWMEM_TEST_SQLITE_VEC_PATH;
    if (path) db.loadExtension(path); else sqliteVec.load(db);
    db.exec(`CREATE VIRTUAL TABLE sentinel USING vec0(id TEXT PRIMARY KEY, embedding float[2] distance_metric=cosine)`);
    const ins = db.prepare(`INSERT INTO sentinel (id, embedding) VALUES (?, ?)`);
    db.transaction(() => {
      for (let i = 0; i < 2048; i++) {
        const v = i === 0 ? firstRow : unit(i < 1024 ? 0.1 + i * 1e-5 : 0.9 + i * 1e-5);
        ins.run(`${i < 1024 ? "near" : "far"}_${i}`, v);
      }
    })();
    return (db.prepare(`SELECT id FROM sentinel WHERE embedding MATCH ? AND k = 3`).all(new Float32Array([1, 0])) as { id: string }[]).map(r => r.id);
  } finally {
    db.close();
  }
}

describe("sqlite-vec sentinel: a vector with no cosine distance first in the earlier chunk", () => {
  it("healthy control: the near rows come back", () => {
    expect(knn(unit(0.5))).toEqual(["near_1", "near_2", "near_3"]);
  });

  it("TODAY: the earlier chunk is skipped (the far rows come back, the zero row does not)", () => {
    expect(knn(new Float32Array([0, 0]))).toEqual(["far_1024", "far_1025", "far_1026"]);
  });
});
