/**
 * The exact filtered vector search meets the fault screen (v0.43.7): every MATCH the E core runs passes
 * `screenVecHits`. A faulted row is dropped and counted, and only ITS id leaves the eligible set — the document's
 * other fragments stay eligible, because its best usable fragment is not known from a fault. E rounds query disjoint
 * ids, so their counts add. A leg that met faults is marked `vector-fault` when no other reason applies; the count
 * rides beside any other reason.
 *
 * Distances measured on sqlite-vec with the query `[1, 0]` (vector-fault-signal.test.ts): `[1e-40, 0]` and
 * `[1e-30, 0]` return -Infinity and sort FIRST.
 */
import { describe, it, expect, afterEach } from "bun:test";
import {
  createStore, resetVecCapabilityForTests, searchVecDetailedWithVector, searchVecWithFaults, setVecFirstRoundKForTests,
  type Store,
} from "../../src/store.ts";
import { setDefaultLlamaCpp } from "../../src/llm.ts";
import { seedContent } from "../helpers/seed-content.ts";

const MODEL = "m1";
const NOW = "2026-10-01T00:00:00.000Z";
const query = { embedding: new Float32Array([1, 0]), endpointModel: MODEL };
const FAULT_A = [1e-40, 0];
const FAULT_B = [1e-30, 0];

/** A document with one stored vector per entry of `vectors`; fragment seq = index. Vectors go in raw (past the
 * insert backstop), so a fault can be planted. */
function doc(store: Store, collection: string, name: string, vectors: number[][]): string {
  const hash = `h-${collection}-${name}`;
  seedContent(store.db, hash, `body of ${collection}/${name}`, NOW);
  store.insertDocument(collection, `${name}.md`, name, hash, NOW, NOW);
  vectors.forEach((v, seq) => {
    store.insertEmbedding(hash, seq, seq * 10, new Float32Array([0.6, 0.8]), MODEL, NOW);
    store.db.prepare(`DELETE FROM vectors_vec WHERE hash_seq = ?`).run(`${hash}_${seq}`);
    store.db.prepare(`INSERT INTO vectors_vec (hash_seq, embedding) VALUES (?, ?)`).run(`${hash}_${seq}`, new Float32Array(v));
  });
  return hash;
}

function vault(): Store {
  const store = createStore(":memory:");
  store.ensureVecTable(2);
  // A dense, nearer collection the filter must see past.
  for (let i = 0; i < 20; i++) doc(store, "dense", `d${i}`, [[1, 0.0001 * (i + 1)]]);
  return store;
}

const titles = (r: { results: { title: string }[] }) => r.results.map(x => x.title);

afterEach(() => {
  setVecFirstRoundKForTests(null);
  setDefaultLlamaCpp(null);
  delete process.env.CLAWMEM_TEST_VEC_SELFCHECK_FAIL;
  resetVecCapabilityForTests();
});

describe("faults inside the exact filtered search", () => {
  it("a clean filtered leg reports zero faults and is not degraded", () => {
    const store = vault();
    doc(store, "tiny", "a", [[1, 0.2]]);
    doc(store, "tiny", "b", [[1, 0.4]]);
    const r = searchVecDetailedWithVector(store.db, query, 2, { collections: ["tiny"] });
    expect(titles(r)).toEqual(["a", "b"]);
    expect(r.vectorFaults).toBe(0);
    expect(r.degraded).toBe(false);
    expect(r.firstFault).toBeUndefined();
  });

  it("a faulted fragment drops only its own id: the document still ranks through its usable fragment", () => {
    const store = vault();
    const a = doc(store, "tiny", "a", [FAULT_A, [1, 0.3]]);    // seq 0 faulted (sorts first), seq 1 usable
    doc(store, "tiny", "b", [[1, 0.5]]);
    setVecFirstRoundKForTests(() => 1);                       // round 1 returns the fault alone
    const r = searchVecDetailedWithVector(store.db, query, 2, { collections: ["tiny"] });
    expect(titles(r)).toEqual(["a", "b"]);                     // dropping a's whole hash would lose "a"
    expect(r.vectorFaults).toBe(1);
    expect(r.firstFault).toBe(`${a}_0`);
    expect(r.degradedReason).toBe("vector-fault");
    expect(r.rounds).toBe(2);
    expect(r.results[0]!.score).toBeCloseTo(1 - (1 - Math.cos(Math.atan2(0.3, 1))), 6); // seq 1's own distance
  });

  it("fault counts add across E rounds (each round queries other ids)", () => {
    const store = vault();
    doc(store, "tiny", "f1", [FAULT_A]);
    doc(store, "tiny", "f2", [FAULT_B]);
    doc(store, "tiny", "ok", [[1, 0.3]]);
    setVecFirstRoundKForTests(() => 1);                       // round 1: one fault; round 2: the other and "ok"
    const r = searchVecDetailedWithVector(store.db, query, 1, { collections: ["tiny"] });
    expect(titles(r)).toEqual(["ok"]);
    expect(r.vectorFaults).toBe(2);
    expect(r.degradedReason).toBe("vector-fault");
  });

  it("a fault that fills a slot does not stop E early, and an exhausted E ends without round-cap", () => {
    const store = vault();
    doc(store, "tiny", "bad", [FAULT_A]);
    doc(store, "tiny", "only", [[1, 0.3]]);
    const r = searchVecDetailedWithVector(store.db, query, 5, { collections: ["tiny"] });
    expect(titles(r)).toEqual(["only"]);
    expect(r.vectorFaults).toBe(1);
    expect(r.degradedReason).toBe("vector-fault");             // exhausted, not round-cap
    expect(r.scannedFragments).toBe(2);                        // the fault counts as a returned row
  });

  it("an exclusion-only leg whose round 1 fills keeps today's fields and reports a fault it met", () => {
    const store = createStore(":memory:");
    store.ensureVecTable(2);
    doc(store, "c", "bad", [FAULT_A]);
    for (let i = 0; i < 4; i++) doc(store, "c", `u${i}`, [[1, 0.01 * (i + 1)]]);
    const r = searchVecDetailedWithVector(store.db, query, 2, { excludeCollections: ["hidden"] });
    expect(titles(r)).toEqual(["u0", "u1"]);
    expect(r.vectorFaults).toBe(1);
    expect(r.degraded).toBe(true);
    expect(r.degradedReason).toBe("vector-fault");
    expect(r.rounds).toBeUndefined();                          // round 1 answered: no round fields
  });

  it("another reason holds the slot and the count rides beside it (round-cap)", () => {
    const store = vault();
    doc(store, "tiny", "bad", [FAULT_A]);
    for (let i = 0; i < 12; i++) doc(store, "tiny", `t${i}`, [[1, 0.1 + 0.01 * i]]);
    // Every round asks for one id: 8 rounds (VEC_R_MAX) cannot fill 12.
    setVecFirstRoundKForTests(() => 1);
    const r = searchVecDetailedWithVector(store.db, query, 12, { collections: ["tiny"], escalationCap: 1 });
    expect(r.degradedReason).toBe("round-cap");
    expect(r.vectorFaults).toBe(1);
    expect(r.results.length).toBe(7);                          // 8 rounds, one of them the fault
  });

  it("searchVecWithFaults (filtered) carries the core's reason and count", async () => {
    setDefaultLlamaCpp({ embed: async () => ({ embedding: [1, 0], model: MODEL }) } as any);
    const store = vault();
    doc(store, "tiny", "bad", [FAULT_A]);
    doc(store, "tiny", "ok", [[1, 0.3]]);
    const r = await searchVecWithFaults(store.db, "q", MODEL, 3, undefined, ["tiny"]);
    expect(titles(r)).toEqual(["ok"]);
    expect(r.vectorFaults).toBe(1);
    expect(r.degradedReason).toBe("vector-fault");
    expect(r.firstFault).toBe("h-tiny-bad_0");
  });
});
