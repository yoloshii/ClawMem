/**
 * searchFTS reads the keyword index first, whatever filter comes with it. The other order (every document of the
 * collection, a MATCH for each) gives the same rows and takes minutes on a large collection.
 */
import { describe, it, expect } from "bun:test";
import { createStore, searchFTS, insertDocument } from "../../src/store.ts";
import { seedContent } from "../helpers/seed-content.ts";

type Args = Parameters<typeof searchFTS> extends [unknown, ...infer R] ? R : never;
const range = { start: "2026-01-01T00:00:00.000Z", end: "2026-12-31T23:59:59.999Z" };
const cases: [string, Args][] = [
  ["no filter", ["alpha", 5]],
  ["one collection", ["alpha", 5, undefined, ["_clawmem"]]],
  ["two collections", ["alpha", 5, undefined, ["_clawmem", "notes"]]],
  ["a date range", ["alpha", 5, undefined, undefined, range]],
  ["an exclusion", ["alpha", 5, undefined, undefined, undefined, ["_clawmem"]]],
  ["the observation lane", ["alpha", 5, undefined, ["_clawmem"], range, undefined, { observationsOnly: true }]],
];

describe("searchFTS query plan", () => {
  for (const [name, args] of cases) {
    it(`starts at the keyword index: ${name}`, () => {
      const store = createStore(":memory:");
      const prepare = store.db.prepare.bind(store.db);
      const plans: string[][] = [];
      store.db.prepare = ((sql: string) => {
        if (sql.includes("documents_fts MATCH")) {
          const blanks = Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => "alpha");
          plans.push((prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...blanks) as { detail: string }[]).map(r => r.detail));
        }
        return prepare(sql);
      }) as typeof store.db.prepare;
      searchFTS(store.db, ...args);
      expect(plans).toHaveLength(1);
      expect(plans[0]![0]).toStartWith("SCAN f VIRTUAL TABLE");
      store.close();
    });
  }

  it("equal scores stand in the order of their ids, and the cut follows it", () => {
    const store = createStore(":memory:");
    const now = "2026-06-01T00:00:00.000Z";
    for (const name of ["d", "b", "c", "a"]) {
      seedContent(store.db, `hash-${name}`, "alpha", now);
      insertDocument(store.db, "notes", `${name}.md`, "same title", `hash-${name}`, now, now);
    }
    // The filename is indexed too; make every indexed column equal.
    store.db.run("DELETE FROM documents_fts");
    store.db.run("INSERT INTO documents_fts (rowid, filepath, title, body) SELECT id, 'x', 'same title', 'alpha' FROM documents ORDER BY id DESC");
    const found = searchFTS(store.db, "alpha", 3, undefined, ["notes"]);
    expect(new Set(found.map(r => r.score)).size).toBe(1);
    expect(found.map(r => r.displayPath)).toEqual(["notes/d.md", "notes/b.md", "notes/c.md"]);
    store.close();
  });

  it("the observation lane still finds its documents, and only those", () => {
    const store = createStore(":memory:");
    const now = "2026-06-01T00:00:00.000Z";
    const add = (path: string, type: string | null) => {
      const hash = `hash-${path}`;
      seedContent(store.db, hash, `alpha ${path}`, now);
      insertDocument(store.db, "_clawmem", path, path, hash, now, now);
      if (type) store.db.prepare("UPDATE documents SET observation_type = ? WHERE path = ?").run(type, path);
    };
    add("observations/a.md", "decision");
    add("observations/b.md", null);
    add("handoffs/c.md", "decision");
    const found = searchFTS(store.db, "alpha", 5, undefined, ["_clawmem"], range, undefined, { observationsOnly: true });
    expect(found.map(r => r.displayPath)).toEqual(["_clawmem/observations/a.md"]);
    store.close();
  });
});
