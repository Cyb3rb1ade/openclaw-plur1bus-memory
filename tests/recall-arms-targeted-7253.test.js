/**
 * Targeted reads for recall.scopeArm and recall.neighborExpansion (7.25.3).
 *
 * Both arms used to read their candidates with an unsorted `limit()`: in a
 * large session the anchor or the newest rows were simply not among the rows
 * loaded. These tests run against a real LanceDB table (createdAt is Int64 and
 * comes back as BigInt), because a mock accepts any predicate and ignores the
 * limit.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { connect } from "@lancedb/lancedb";
import { expandSessionNeighbors, projectRecallEntry, runRecallPipeline, runScopeArm } from "../lib/recall-pipeline.js";
import { chatContextFromSessionKey, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DIM = 4;
const T0 = 1_700_000_000_000;
const QUIET = { info() {}, warn() {}, debug() {}, error() {} };
const ACL = { agentId: "a", workspaceAliases: { paths: [], aliases: [] } };
const SK = "agent:a:telegram:default:direct:1";

const dirs = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });

let counter = 0;
function row(id, fields = {}) {
  const { createdAt = T0, vector = [1, 0, 0, 0], ...rest } = fields;
  return {
    id, text: `Erinnerung ${id}`, summary: `Erinnerung ${id}`, category: "fact", origin: "dm", status: "active",
    importance: 0.5, memoryStrength: 1.0, scope: "agent-private", agentId: "a", storedBy: "a",
    workspaceId: "", workspaceKey: "", ownerUserId: "", sessionKey: SK, groupTitle: "",
    sensitivity: "", sensitivitySource: "", expiresAt: 0, validFrom: 0n, validUntil: 0n,
    vector, createdAt: BigInt(createdAt),
    ...rest,
  };
}

async function table(rows) {
  const dir = await makeTempDir("arms7253");
  dirs.push(dir);
  const db = await connect(dir);
  return db.createTable(`t${counter++}`, rows);
}

const entryOf = (rows, id) => projectRecallEntry(rows.find((r) => r.id === id));
const idsOf = (list) => list.map((r) => r.entry.id);

/** 300 rows of one session, one per second, with a noise session interleaved. */
function bigSession() {
  const rows = [];
  for (let i = 0; i < 300; i++) rows.push(row(`s${String(i).padStart(3, "0")}`, { createdAt: T0 + i * 1000 }));
  for (let i = 0; i < 300; i += 3) rows.push(row(`n${i}`, { createdAt: T0 + i * 1000 + 500, sessionKey: "agent:a:telegram:default:direct:2" }));
  return rows;
}

describe("neighborExpansion reads around the anchor (7.25.3)", () => {
  it("finds the neighbours of an anchor at the end of a session with more than 120 rows", async () => {
    const rows = bigSession();
    const t = await table(rows);
    const anchor = { entry: entryOf(rows, "s280"), score: 0.9, rerankScore: 0.9, source: "vector" };
    const out = await expandSessionNeighbors([anchor], t, {
      config: { enabled: true, window: 1, maxAnchorRecords: 5, maxAddedRecords: 10, timeoutMs: 3000 }, aclCtx: ACL, now: T0 + 1e7, logger: QUIET,
    });
    assert.deepEqual(idsOf(out.results).slice(1).sort(), ["s279", "s281"]);
    assert.equal(out.addedCount, 2);
  });

  it("honours window 2 and skips non-live rows when counting adjacency", async () => {
    const rows = bigSession();
    rows.find((r) => r.id === "s201").status = "archived";
    const t = await table(rows);
    const anchor = { entry: entryOf(rows, "s200"), score: 0.9, source: "vector" };
    const out = await expandSessionNeighbors([anchor], t, {
      config: { enabled: true, window: 2, maxAnchorRecords: 5, maxAddedRecords: 10, timeoutMs: 3000 }, aclCtx: ACL, now: T0 + 1e7, logger: QUIET,
    });
    assert.deepEqual(idsOf(out.results).slice(1).sort(), ["s198", "s199", "s202", "s203"]);
  });

  it("works for several anchors in different sessions, never mixing sessions", async () => {
    const rows = bigSession();
    const t = await table(rows);
    const anchors = [
      { entry: entryOf(rows, "s250"), score: 0.9, source: "vector" },
      { entry: entryOf(rows, "n150"), score: 0.8, source: "vector" },
    ];
    const out = await expandSessionNeighbors(anchors, t, {
      config: { enabled: true, window: 1, maxAnchorRecords: 5, maxAddedRecords: 10, timeoutMs: 3000 }, aclCtx: ACL, now: T0 + 1e7, logger: QUIET,
    });
    const added = out.results.slice(2);
    assert.deepEqual(added.filter((r) => r.neighborOf === "s250").map((r) => r.entry.id).sort(), ["s249", "s251"]);
    assert.deepEqual(added.filter((r) => r.neighborOf === "n150").map((r) => r.entry.id).sort(), ["n147", "n153"]);
  });

  it("never returns non-adjacent rows when the read is truncated (burst of identical timestamps)", async () => {
    const burst = Array.from({ length: 400 }, (_, i) => row(`b${String(i).padStart(3, "0")}`, { createdAt: T0 }));
    const t = await table(burst);
    const anchor = { entry: entryOf(burst, "b200"), score: 0.9, source: "vector" };
    const out = await expandSessionNeighbors([anchor], t, {
      config: { enabled: true, window: 1, maxAnchorRecords: 5, maxAddedRecords: 10, timeoutMs: 3000 }, aclCtx: ACL, now: T0 + 1e7, logger: QUIET,
    });
    assert.equal(out.addedCount, 0);
  });

  it("skips an anchor without a usable createdAt instead of guessing", async () => {
    const rows = bigSession();
    const t = await table(rows);
    const entry = { ...entryOf(rows, "s100"), createdAt: 0 };
    const out = await expandSessionNeighbors([{ entry, score: 0.9, source: "vector" }], t, {
      config: { enabled: true, window: 1 }, aclCtx: ACL, now: T0 + 1e7, logger: QUIET,
    });
    assert.equal(out.addedCount, 0);
  });

  it("keeps the last complete window when a wider window times out mid-query", async () => {
    const rows = [row("m1", { createdAt: T0 + 1000 }), row("m2", { createdAt: T0 + 2000 }), row("m3", { createdAt: T0 + 3000 })];
    let calls = 0;
    const dbTable = {
      query() {
        return {
          where() { return this; },
          limit() { return this; },
          toArray() {
            calls += 1;
            return calls === 1 ? Promise.resolve([rows[0], rows[1]]) : new Promise(() => {});
          },
        };
      },
    };
    const anchor = { entry: projectRecallEntry(rows[1]), score: 0.9, source: "vector" };
    const out = await expandSessionNeighbors([anchor], dbTable, {
      config: { enabled: true, window: 2, maxAnchorRecords: 2, maxAddedRecords: 5, timeoutMs: 100 }, aclCtx: ACL, now: T0 + 1e7, logger: QUIET,
    });
    assert.equal(calls, 2);
    assert.deepEqual(idsOf(out.results).slice(1), ["m1"]);
  });

  it("defaults the neighbour read budget to 400 ms", async () => {
    const { normalizeNeighborExpansionConfig } = await import("../lib/recall-pipeline.js");
    assert.equal(normalizeNeighborExpansionConfig({ enabled: true }).timeoutMs, 400);
    assert.equal(normalizeNeighborExpansionConfig({ enabled: true, timeoutMs: 1000 }).timeoutMs, 1000);
    assert.equal(normalizeNeighborExpansionConfig({ enabled: true, timeoutMs: 10 }).timeoutMs, 50);
  });

  it("does nothing and reads nothing when switched off", async () => {
    const results = [{ entry: { id: "x", sessionKey: SK, createdAt: T0 }, score: 1 }];
    const dbTable = { query() { throw new Error("must not read"); } };
    const out = await expandSessionNeighbors(results, dbTable, { config: { enabled: false }, aclCtx: ACL, logger: QUIET });
    assert.equal(out.results, results);
    assert.equal(out.addedCount, 0);
  });
});

describe("scopeArm reads the scope targeted (7.25.3)", () => {
  const needleRows = () => {
    const rows = [];
    for (let i = 0; i < 300; i++) {
      rows.push(row(`s${String(i).padStart(3, "0")}`, {
        createdAt: T0 + i * 1000,
        vector: i === 250 ? [1, 0, 0, 0] : [0, 1, i / 300, 0],
        text: i === 250 ? "Der Fisch heisst Zebrafisch" : `Allerlei Gespraech ${i}`,
        summary: i === 250 ? "Der Fisch heisst Zebrafisch" : `Allerlei Gespraech ${i}`,
      }));
    }
    return rows;
  };
  const seeds = (rows) => [{ entry: entryOf(rows, "s010"), score: 0.8 }, { entry: entryOf(rows, "s011"), score: 0.7 }];

  it("takes the scope rows most similar to the query when it has the vector", async () => {
    const rows = needleRows();
    const t = await table(rows);
    const out = await runScopeArm({
      dbTable: t, seedResults: seeds(rows), query: "welcher Fisch", vector: [1, 0, 0, 0],
      config: { enabled: true, maxCandidates: 3, timeoutMs: 3000 }, aclCtx: ACL, now: T0 + 1e7, logger: QUIET,
    });
    assert.ok(idsOf(out.added).includes("s250"), `got ${idsOf(out.added)}`);
    assert.ok(out.added.every((r) => r.retrievalArm === "scope"));
  });

  it("falls back to the newest rows of the scope without a vector", async () => {
    const rows = needleRows();
    const t = await table(rows);
    const out = await runScopeArm({
      dbTable: t, seedResults: seeds(rows), query: "irgendetwas",
      config: { enabled: true, maxCandidates: 3, timeoutMs: 3000 }, aclCtx: ACL, now: T0 + 400_000, logger: QUIET,
    });
    assert.deepEqual(idsOf(out.added), ["s299", "s298", "s297"]);
  });

  it("adds nothing when switched off", async () => {
    const out = await runScopeArm({ dbTable: { query() { throw new Error("no"); } }, seedResults: [{ entry: { id: "x", sessionKey: SK }, score: 1 }], query: "q", config: { enabled: false }, aclCtx: ACL });
    assert.deepEqual(out, { added: [], scopes: [] });
  });
});

describe("scopeArm candidates reach the reranker (7.25.3)", () => {
  async function setup() {
    const rows = [];
    // 20 close hits, all in the session of the later scope candidate.
    for (let i = 0; i < 20; i++) rows.push(row(`h${String(i).padStart(2, "0")}`, { createdAt: T0 + i * 1000, vector: [1, i / 1000, 0, 0], text: `Treffer ${i}`, summary: `Treffer ${i}` }));
    for (let i = 0; i < 40; i++) rows.push(row(`f${String(i).padStart(2, "0")}`, { createdAt: T0 + 100_000 + i * 1000, vector: [0.2, 1, i / 100, 0], text: `Fuellstoff ${i}`, summary: `Fuellstoff ${i}` }));
    rows.push(row("upd", { createdAt: T0 + 500_000, vector: [0.2, 1, 5, 0], text: "Der Plan wurde geaendert: jetzt Variante B", summary: "Der Plan wurde geaendert: jetzt Variante B" }));
    return { rows, t: await table(rows) };
  }
  const embeddings = { dim: DIM, async embed() { return [1, 0, 0, 0]; }, async embedQuery() { return [1, 0, 0, 0]; } };
  const params = (t, seen, extra = {}) => ({
    query: "Welcher Plan gilt", dbTable: t, embeddings, agentId: "a", topN: 5, candidateTopK: 20, rerankCandidates: 10,
    recallMinScore: 0.01, importanceBoost: 0, canonicalEnabled: false, associativeEnabled: false, dedupEnabled: false,
    logger: QUIET, now: T0 + 1e7,
    reranker: { async rerank(_q, docs) { seen.push(docs); return docs.map((_, i) => ({ index: i, relevance_score: 1 - i / 100 })); } },
    ...extra,
  });

  it("reserves a few reranker slots without growing the reranker input", async () => {
    const { t } = await setup();
    const withArm = [];
    await runRecallPipeline(params(t, withArm, { scopeArm: { enabled: true, maxCandidates: 15, timeoutMs: 3000 } }));
    assert.equal(withArm.length, 1);
    assert.equal(withArm[0].length, 10, "reranker input stays at rerankCandidates");
    assert.ok(withArm[0].some((d) => d.includes("Variante B")), "a scope candidate reached the reranker");
    const scopeDocs = withArm[0].filter((d) => /Fuellstoff|Variante B/.test(d));
    assert.ok(scopeDocs.length >= 1 && scopeDocs.length <= 3, `reserve is small: ${scopeDocs.length}`);
  });

  it("with the arm off the reranker input is exactly the one without the key", async () => {
    const { t } = await setup();
    const off = [];
    const none = [];
    await runRecallPipeline(params(t, off, { scopeArm: { enabled: false } }));
    await runRecallPipeline(params(t, none));
    assert.deepEqual(off[0], none[0]);
    assert.ok(!off[0].some((d) => d.includes("Variante B")));
  });
});

describe("arms keep the context rules of the main path (7.25.3)", () => {
  const embeddings = { dim: DIM, async embed() { return [1, 0, 0, 0]; }, async embedQuery() { return [1, 0, 0, 0]; } };
  const basis = {
    query: "frage", embeddings, agentId: "a", topN: 20, budget: 20, candidateTopK: 20, rerankCandidates: 20,
    recallMinScore: 0.01, importanceBoost: 0, canonicalEnabled: false, associativeEnabled: false, dedupEnabled: false,
    logger: QUIET, now: T0 + 1e7, scopeArm: { enabled: true, maxCandidates: 15, timeoutMs: 3000 }, neighborExpansion: { enabled: true, window: 2, maxAddedRecords: 20, timeoutMs: 3000 },
  };
  const far = [0, 0, 1, 1];
  const run = async (rows, requestKey) => {
    const t = await table(rows);
    const contextPolicy = { request: chatContextFromSessionKey(requestKey), config: resolveContextWeightingConfig({}) };
    const result = await runMergedNamespaceRecall([{ sourceKind: "private", db: { table: t } }], { ...basis, contextPolicy });
    return result.memories.map((m) => m.entry.id);
  };

  it("neighbours from a foreign DM: harmless rows pass, confidential and unclassified ones never do", async () => {
    const dm = "agent:a:telegram:default:direct:2";
    const mk = (id, i, extra) => row(id, { sessionKey: dm, createdAt: T0 + i * 1000, vector: id === "anchor" ? [1, 0, 0, 0] : far, ...extra });
    const rows = [
      mk("n-ok", 1, { sensitivity: "banal", sensitivitySource: "rules" }),
      mk("anchor", 2, { sensitivity: "banal", sensitivitySource: "rules" }),
      mk("n-conf", 3, { sensitivity: "confidential", sensitivitySource: "llm" }),
      mk("n-unclassified", 4, {}),
      mk("n-ok2", 0, { sensitivity: "personal", sensitivitySource: "rules" }),
    ];
    const ids = await run(rows, SK);
    assert.ok(ids.includes("anchor"));
    assert.ok(ids.includes("n-ok"), "the arm does reach adjacent rows (control)");
    assert.ok(!ids.includes("n-conf"));
    assert.ok(!ids.includes("n-unclassified"));
  });

  it("neighbours from a foreign group in a group chat need an LLM verdict", async () => {
    const otherGroup = "agent:a:telegram:default:group:-77";
    const mk = (id, i, extra) => row(id, { sessionKey: otherGroup, origin: "group", createdAt: T0 + i * 1000, vector: id === "anchor" ? [1, 0, 0, 0] : far, ...extra });
    const rows = [
      mk("n-llm", 1, { sensitivity: "banal", sensitivitySource: "llm" }),
      mk("anchor", 2, { sensitivity: "banal", sensitivitySource: "llm" }),
      mk("n-rules", 3, { sensitivity: "banal", sensitivitySource: "rules" }),
      mk("n-conf", 4, { sensitivity: "confidential", sensitivitySource: "llm" }),
    ];
    const ids = await run(rows, "agent:a:telegram:default:group:-42");
    assert.ok(ids.includes("anchor"));
    assert.ok(ids.includes("n-llm"), "control");
    assert.ok(!ids.includes("n-rules"));
    assert.ok(!ids.includes("n-conf"));
  });

  it("scope arm via groupTitle never pulls confidential or unclassified rows of other chats", async () => {
    const mk = (id, fields) => row(id, { groupTitle: "Projekt Phoenix", vector: far, ...fields });
    const rows = [
      mk("seed1", { sessionKey: "", origin: "group", vector: [1, 0, 0, 0], sensitivity: "banal", sensitivitySource: "rules", text: "Projekt Phoenix Stand", summary: "Projekt Phoenix Stand" }),
      mk("seed2", { sessionKey: "", origin: "group", vector: [0.99, 0, 0, 0], sensitivity: "banal", sensitivitySource: "rules", text: "Projekt Phoenix Termin", summary: "Projekt Phoenix Termin" }),
      mk("g-ok", { sessionKey: "agent:a:telegram:default:group:-77", origin: "group", sensitivity: "banal", sensitivitySource: "rules", text: "Phoenix Plan geaendert jetzt", summary: "Phoenix Plan geaendert jetzt" }),
      mk("g-conf", { sessionKey: "agent:a:telegram:default:group:-77", origin: "group", sensitivity: "confidential", sensitivitySource: "llm", text: "Phoenix Plan geaendert geheim", summary: "Phoenix Plan geaendert geheim" }),
      mk("dm-unclassified", { sessionKey: "agent:a:telegram:default:direct:2", origin: "dm", text: "Phoenix Plan geaendert privat", summary: "Phoenix Plan geaendert privat" }),
    ];
    const ids = await run(rows, SK);
    assert.ok(ids.includes("g-ok"), "the arm reaches rows of the scope (control)");
    assert.ok(!ids.includes("g-conf"));
    assert.ok(!ids.includes("dm-unclassified"));
  });

  it("rows of another agent never come back through either arm", async () => {
    const mk = (id, i, extra) => row(id, { createdAt: T0 + i * 1000, vector: id === "anchor" ? [1, 0, 0, 0] : far, ...extra });
    const rows = [
      mk("anchor", 2, {}),
      mk("mine", 3, {}),
      mk("foreign-agent", 1, { agentId: "other", storedBy: "other" }),
    ];
    const ids = await run(rows, SK);
    assert.ok(ids.includes("mine"));
    assert.ok(!ids.includes("foreign-agent"));
  });
});

describe("neighborExpansion bundles its reads (7.25.3)", () => {
  const SK2 = "agent:a:telegram:default:direct:2";
  const H = 3_600_000;
  /** Table mock that applies the where-clause window and limit like LanceDB would (sessionKey + createdAt ranges). */
  function countingTable(rows, { onQuery } = {}) {
    const queries = [];
    return {
      queries,
      query() {
        const q = { where: "", limit: Infinity };
        return {
          where(w) { q.where = w; return this; },
          limit(n) { q.limit = n; return this; },
          async toArray() {
            queries.push({ ...q });
            if (onQuery) return onQuery(q, queries.length);
            const sk = /sessionKey = '([^']*)'/.exec(q.where)[1];
            const ranges = [...q.where.matchAll(/createdAt >= (\d+) AND createdAt <= (\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
            return rows
              .filter((r) => r.sessionKey === sk && ranges.some(([lo, hi]) => Number(r.createdAt) >= lo && Number(r.createdAt) <= hi))
              .slice(0, q.limit);
          },
        };
      },
    };
  }
  const cfg = (extra = {}) => ({ enabled: true, window: 1, maxAnchorRecords: 8, maxAddedRecords: 30, timeoutMs: 3000, ...extra });
  const anchorOf = (rows, id) => ({ entry: entryOf(rows, id), score: 0.9, source: "vector" });
  const run = (anchors, t, extra) => expandSessionNeighbors(anchors, t, { config: cfg(extra), aclCtx: ACL, now: T0 + 1e9, logger: QUIET });

  it("issues exactly one query per session in the first round", async () => {
    const rows = [];
    for (let i = 0; i < 40; i++) rows.push(row(`a${i}`, { createdAt: T0 + i * 60_000 }));
    for (let i = 0; i < 40; i++) rows.push(row(`b${i}`, { createdAt: T0 + i * 60_000, sessionKey: SK2 }));
    const t = countingTable(rows);
    const anchors = [anchorOf(rows, "a5"), anchorOf(rows, "a20"), anchorOf(rows, "a30"), anchorOf(rows, "b10")];
    const out = await run(anchors, t);
    assert.equal(t.queries.length, 2, JSON.stringify(t.queries.map((q) => q.where)));
    const bySession = t.queries.map((q) => /sessionKey = '([^']*)'/.exec(q.where)[1]).sort();
    assert.deepEqual(bySession, [SK, SK2].sort());
    assert.equal(t.queries.find((q) => q.where.includes(SK2) && !q.where.includes(`${SK}'`)).limit, 80);
    assert.equal(t.queries.find((q) => q.where.includes(`'${SK}'`)).limit, 240);
    const added = out.results.slice(4);
    assert.deepEqual(added.filter((r) => r.neighborOf === "a20").map((r) => r.entry.id).sort(), ["a19", "a21"]);
    assert.deepEqual(added.filter((r) => r.neighborOf === "b10").map((r) => r.entry.id).sort(), ["b11", "b9"]);
  });

  it("extends only anchors without enough neighbours, bundled per session", async () => {
    const rows = [
      row("near1", { createdAt: T0 }), row("near2", { createdAt: T0 + 60_000 }), row("near3", { createdAt: T0 + 120_000 }),
      row("far1", { createdAt: T0 + 10 * H }), row("far2", { createdAt: T0 + 30 * H }),
    ];
    const t = countingTable(rows);
    const out = await run([anchorOf(rows, "near2"), anchorOf(rows, "far1")], t);
    assert.equal(t.queries.length, 2, "round 1 plus one bundled extension");
    const second = t.queries[1].where;
    assert.ok(second.includes(String(T0 + 10 * H - 3 * 24 * H)), "only the lonely anchor widened");
    assert.ok(!second.includes(String(T0 + 60_000 - 3 * 24 * H)), "the satisfied anchor is not part of round 2");
    const added = out.results.slice(2);
    assert.deepEqual(added.filter((r) => r.neighborOf === "near2").map((r) => r.entry.id).sort(), ["near1", "near3"]);
    // near3 is already taken by near2 (dedupe), so far1 only adds far2 from the wider round.
    assert.deepEqual(added.filter((r) => r.neighborOf === "far1").map((r) => r.entry.id), ["far2"]);
  });

  it("never picks neighbours from a truncated read; falls back to small windows alone", async () => {
    // 100 rows in the same second-burst region: the bundled read (limit 80) is truncated.
    const rows = [];
    for (let i = 0; i < 100; i++) rows.push(row(`x${String(i).padStart(3, "0")}`, { createdAt: T0 + i * 20_000 }));
    const t = countingTable(rows);
    const out = await run([anchorOf(rows, "x050")], t);
    assert.equal(t.queries[0].limit, 80);
    const ids = idsOf(out.results).slice(1);
    // small 30 s window holds x049..x051 only: the true neighbours, not rows from the 80 loaded ones.
    assert.deepEqual(ids.sort(), ["x049", "x051"]);
    assert.ok(t.queries.slice(1).every((q) => /createdAt >= \d+ AND createdAt <= \d+/.test(q.where)));
  });

  it("adds nothing when even the small windows are truncated", async () => {
    const burst = Array.from({ length: 200 }, (_, i) => row(`b${String(i).padStart(3, "0")}`, { createdAt: T0 }));
    const t = countingTable(burst);
    const out = await run([anchorOf(burst, "b100")], t);
    assert.equal(out.addedCount, 0);
  });

  it("keeps the last complete result when a later round times out", async () => {
    const rows = [row("m1", { createdAt: T0 + 1000 }), row("m2", { createdAt: T0 + 2000 })];
    const t = countingTable(rows, { onQuery: (q, n) => (n === 1 ? [rows[0], rows[1]] : new Promise(() => {})) });
    const out = await run([anchorOf(rows, "m2")], t, { window: 2, timeoutMs: 100 });
    assert.equal(t.queries.length, 2);
    assert.deepEqual(idsOf(out.results).slice(1), ["m1"]);
  });
});
