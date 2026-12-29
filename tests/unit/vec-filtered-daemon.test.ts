import { describe, test, expect, afterEach } from "bun:test";

/**
 * The vector daemon path stays UNFILTERED. Both wrappers refuse an effective filter
 * BEFORE any IPC (VecFilterNotSupportedError); the daemon refuses a filtered request with a typed
 * `unsupported-filter` before any scan; the client classifies that answer distinctly. Unfiltered
 * requests — including `collections: []` and `collectionId: 0` — keep the old wire format, so
 * new client + old daemon and old client + new daemon stay unchanged on them. The scan is injected.
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Socket } from "bun";
import {
  startVectorDaemon,
  vecDaemonSocketPath,
  daemonVecMatch,
  searchVecBounded,
  searchVecDaemonRequired,
  VecFilterNotSupportedError,
  type VectorDaemonHandle,
  type VecExecStatus,
} from "../../src/vector-daemon.ts";
import type { Store } from "../../src/store.ts";
import { monoNow, deadlineAfter, duration } from "../../src/clock.ts";
import { HYDRATED_PROTOCOL, HYDRATED_SNIPPET_LENS, HYDRATED_RERANK_TEXT_LEN, HYDRATED_GATE_TEXT_LEN, DEADLINE_PROTOCOL, VECTOR_FAULT_PROTOCOL } from "../../src/vector-protocol.ts";

const dl = (ms: number) => deadlineAfter(monoNow(), duration(ms));
let seq = 0;
function fakeStore(): Store {
  return { dbPath: `/tmp/vd702-test-${process.pid}-${seq++}.sqlite` } as unknown as Store;
}

/** A listener that records every request line and answers with `answer`. */
function recordingServer(sockPath: string, answer: string): { lines: string[]; connections: () => number; stop: () => void } {
  mkdirSync(dirname(sockPath), { recursive: true });
  if (existsSync(sockPath)) rmSync(sockPath, { force: true });
  const lines: string[] = [];
  let connections = 0;
  const srv = Bun.listen<{ buf: string }>({
    unix: sockPath,
    socket: {
      open(s) { connections++; s.data = { buf: "" }; },
      data(s: Socket<{ buf: string }>, d) {
        s.data.buf += d.toString();
        const nl = s.data.buf.indexOf("\n");
        if (nl < 0) return;
        lines.push(s.data.buf.slice(0, nl));
        s.write(answer + "\n");
        s.end();
      },
    },
  });
  return {
    lines,
    connections: () => connections,
    stop() {
      try { srv.stop(true); } catch { /* stopped */ }
      try { if (existsSync(sockPath)) rmSync(sockPath, { force: true }); } catch { /* best-effort */ }
    },
  };
}

function rawRequest(sockPath: string, payload: string, timeoutMs = 2000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("rawRequest timeout")), timeoutMs);
    Bun.connect({
      unix: sockPath,
      socket: {
        open(s) { s.write(payload); },
        data(s, d) {
          buf += d.toString();
          const nl = buf.indexOf("\n");
          if (nl >= 0) { clearTimeout(timer); resolve(buf.slice(0, nl)); s.end(); }
        },
        error(_s, e) { clearTimeout(timer); reject(e); },
        connectError(_s, e) { clearTimeout(timer); reject(e); },
      },
    }).catch((e) => { clearTimeout(timer); reject(e); });
  });
}

const FILTERS: { name: string; collectionId?: number; collections?: string[]; dateRange?: { start: string; end: string } }[] = [
  { name: "collections", collections: ["x"] },
  { name: "collectionId", collectionId: 7 },
  { name: "dateRange", dateRange: { start: "2026-01-01T00:00:00.000Z", end: "2026-02-01T00:00:00.000Z" } },
];
const hydration = { presentationQuery: "q", intent: undefined };

describe("both wrappers refuse an effective filter before any IPC", () => {
  for (const wrapper of [{ name: "searchVecBounded", fn: searchVecBounded }, { name: "searchVecDaemonRequired", fn: searchVecDaemonRequired }]) {
    for (const f of FILTERS) {
      test(`${wrapper.name} + ${f.name} → VecFilterNotSupportedError, no connection`, async () => {
        const store = fakeStore();
        const srv = recordingServer(vecDaemonSocketPath(store.dbPath), JSON.stringify({ error: "busy" }));
        try {
          await expect(wrapper.fn(store, "q", "m", 5, f.collectionId, f.collections, f.dateRange, dl(2000), undefined, hydration))
            .rejects.toBeInstanceOf(VecFilterNotSupportedError);
          expect(srv.connections()).toBe(0);
        } finally { srv.stop(); }
      });
    }

    test(`${wrapper.name}: collections [] and collectionId 0 are unfiltered — the request goes out in the old shape`, async () => {
      const store = fakeStore();
      const srv = recordingServer(vecDaemonSocketPath(store.dbPath), JSON.stringify({ error: "busy" }));
      try {
        const statuses: VecExecStatus[] = [];
        const out = await wrapper.fn(store, "q", "m", 5, 0, [], undefined, dl(2000), s => statuses.push(s), hydration);
        expect(out).toEqual([]);
        expect(statuses).toEqual(["busy"]);
        expect(srv.lines.length).toBe(1);
        const req = JSON.parse(srv.lines[0]!);
        // The hydrated-v1 request field set is unchanged (undefined fields are omitted).
        expect(Object.keys(req).sort()).toEqual(["collectionId", "collections", "gateTextLen", "limit", "model", "presentationQuery", "query", "remainingBudgetMs", "rerankTextLen", "responseProtocol", "snippetLens"]);
        expect(req.collections).toEqual([]);
        expect(req.collectionId).toBe(0);
      } finally { srv.stop(); }
    });
  }
});

describe("the daemon refuses a filtered request with a typed error before any scan", () => {
  let handle: VectorDaemonHandle | null = null;
  afterEach(() => { handle?.close(); handle = null; });

  const hydratedReq = (extra: Record<string, unknown>) => JSON.stringify({
    query: "q", model: "m", limit: 5, remainingBudgetMs: 2000,
    responseProtocol: HYDRATED_PROTOCOL, presentationQuery: "q",
    snippetLens: [...HYDRATED_SNIPPET_LENS], rerankTextLen: HYDRATED_RERANK_TEXT_LEN, gateTextLen: HYDRATED_GATE_TEXT_LEN,
    ...extra,
  }) + "\n";

  for (const f of FILTERS) {
    test(`raw and hydrated requests carrying ${f.name} → {error:"unsupported-filter"}, scan never runs`, async () => {
      const store = fakeStore();
      let scans = 0;
      handle = await startVectorDaemon(store, () => {}, async () => { scans++; return []; });
      const sock = vecDaemonSocketPath(store.dbPath);
      const filter = { collectionId: f.collectionId, collections: f.collections, dateRange: f.dateRange };
      expect(JSON.parse(await rawRequest(sock, JSON.stringify({ query: "q", model: "m", limit: 5, remainingBudgetMs: 2000, ...filter }) + "\n"))).toEqual({ error: "unsupported-filter" });
      expect(JSON.parse(await rawRequest(sock, hydratedReq(filter)))).toEqual({ error: "unsupported-filter" });
      expect(scans).toBe(0);
    });
  }

  test("an unfiltered hydrated request with collections [] and collectionId 0 is served as before", async () => {
    const store = fakeStore();
    let scans = 0;
    handle = await startVectorDaemon(store, () => {}, async () => { scans++; return []; });
    const header = JSON.parse(await rawRequest(vecDaemonSocketPath(store.dbPath), hydratedReq({ collections: [], collectionId: 0 })));
    // v0.43.7: every hydrated reply attests that the daemon screened the distances (vf1).
    expect(header).toEqual({ protocol: HYDRATED_PROTOCOL, count: 0, deadlineProtocol: DEADLINE_PROTOCOL, vectorFaultProtocol: VECTOR_FAULT_PROTOCOL });
    expect(scans).toBe(1);
  });

  test("a malformed hydrated filter field is still `bad_request` (shape validation runs first)", async () => {
    const store = fakeStore();
    handle = await startVectorDaemon(store, () => {}, async () => []);
    expect(JSON.parse(await rawRequest(vecDaemonSocketPath(store.dbPath), hydratedReq({ collections: "x" })))).toEqual({ error: "bad_request" });
  });
});

describe("the client classifies `unsupported-filter` distinctly and falls back", () => {
  test("daemonVecMatch → {status:'unsupported-filter'}; searchVecBounded traces it and returns []", async () => {
    const store = fakeStore();
    const srv = recordingServer(vecDaemonSocketPath(store.dbPath), JSON.stringify({ error: "unsupported-filter" }));
    try {
      expect(await daemonVecMatch(store.dbPath, { query: "q", model: "m", limit: 5 }, dl(2000))).toEqual({ status: "unsupported-filter" });
      const statuses: VecExecStatus[] = [];
      expect(await searchVecBounded(store, "q", "m", 5, undefined, undefined, undefined, dl(2000), s => statuses.push(s), hydration)).toEqual([]);
      expect(await searchVecDaemonRequired(store, "q", "m", 5, undefined, undefined, undefined, dl(2000), s => statuses.push(s), hydration)).toEqual([]);
      expect(statuses).toEqual(["unsupported-filter", "unsupported-filter"]);
    } finally { srv.stop(); }
  });
});
