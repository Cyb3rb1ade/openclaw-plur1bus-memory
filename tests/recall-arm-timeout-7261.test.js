/**
 * 7.26.1: an arm's own budget (withTimeout -> TimeoutError) must never abort the
 * whole recall. Only a real abort of the caller's signal may propagate.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { expandSessionNeighbors, runScopeArm } from "../lib/recall-pipeline.js";
import { isCallerAbort } from "../lib/abort.js";
import { TimeoutError } from "../lib/with-timeout.js";

const QUIET = { info() {}, warn() {}, debug() {}, error() {} };
const ACL = { agentId: "a", workspaceAliases: { paths: [], aliases: [] } };
const SK = "agent:a:telegram:default:direct:1";
const T0 = 1_700_000_000_000;

const seeds = [
  { entry: { id: "s1", sessionKey: SK, scope: "agent-private", agentId: "a", createdAt: T0 }, score: 0.8 },
  { entry: { id: "s2", sessionKey: SK, scope: "agent-private", agentId: "a", createdAt: T0 + 1000 }, score: 0.7 },
];

/** A table whose reads all fail with the given error factory. */
function failingTable(makeError, calls = []) {
  const chain = (kind) => {
    const c = {
      where() { return c; },
      limit() { return c; },
      toArray() { calls.push(kind); return Promise.reject(makeError()); },
    };
    return c;
  };
  return { vectorSearch() { return chain("vector"); }, query() { return chain("query"); } };
}

const armTimeout = () => new TimeoutError("recall-pipeline.scopeArm", 300);
const baseArgs = { seedResults: seeds, query: "frage", config: { enabled: true, maxCandidates: 3, timeoutMs: 3000 }, aclCtx: ACL, now: T0 + 1e6, logger: QUIET };

describe("isCallerAbort (7.26.1)", () => {
  it("is false for a local TimeoutError and true for an aborted signal", () => {
    assert.equal(isCallerAbort(null, armTimeout()), false);
    assert.equal(isCallerAbort(new AbortController().signal, armTimeout()), false);
    const ac = new AbortController();
    ac.abort();
    assert.equal(isCallerAbort(ac.signal, armTimeout()), true);
    assert.equal(isCallerAbort(null, new DOMException("x", "AbortError")), true);
    assert.equal(isCallerAbort(null, new Error("boom")), false);
  });
});

describe("scope arm timeout is fail-open (7.26.1)", () => {
  it("returns an empty arm result when the vector read times out", async () => {
    const calls = [];
    const out = await runScopeArm({ ...baseArgs, vector: [1, 0, 0, 0], dbTable: failingTable(armTimeout, calls), signal: new AbortController().signal });
    assert.deepEqual(out.added, []);
    assert.ok(calls.includes("vector"));
  });

  it("returns an empty arm result when the recent-rows read times out (outer catch)", async () => {
    const calls = [];
    const out = await runScopeArm({ ...baseArgs, dbTable: failingTable(armTimeout, calls), signal: new AbortController().signal });
    assert.deepEqual(out.added, []);
    assert.deepEqual(calls.slice(0, 1), ["query"]);
  });

  it("still throws when the caller's signal is aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(runScopeArm({ ...baseArgs, vector: [1, 0, 0, 0], dbTable: failingTable(armTimeout), signal: ac.signal }));
  });
});

describe("neighbor expansion timeout is fail-open (7.26.1)", () => {
  // A plain Error named TimeoutError slips past the inner `instanceof TimeoutError` guard.
  const foreign = () => Object.assign(new Error("local budget"), { name: "TimeoutError", code: "ETIMEOUT" });
  const results = [{ entry: { id: "s1", sessionKey: SK, scope: "agent-private", agentId: "a", createdAt: T0 }, score: 0.9 }];
  const cfg = { enabled: true, window: 1, maxAnchorRecords: 3, maxAddedRecords: 4, timeoutMs: 3000 };

  it("keeps the base results unchanged on an arm timeout", async () => {
    const out = await expandSessionNeighbors(results, failingTable(foreign), { config: cfg, aclCtx: ACL, now: T0 + 1e6, logger: QUIET, signal: new AbortController().signal });
    assert.equal(out.results, results);
    assert.equal(out.addedCount, 0);
  });

  it("still throws when the caller's signal is aborted", async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(expandSessionNeighbors(results, failingTable(foreign), { config: cfg, aclCtx: ACL, now: T0 + 1e6, logger: QUIET, signal: ac.signal }));
  });
});
