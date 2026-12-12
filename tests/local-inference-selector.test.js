import { test } from "node:test";
import assert from "node:assert/strict";
import { createSelector, isBreakerCode, isCapabilityCode } from "../lib/local-inference/selector.js";
import { fakeClock } from "./helpers/local-inference-fake.js";

const FP = "embedding:v1:sha256:" + "1".repeat(64);
const OTHER_FP = "embedding:v1:sha256:" + "2".repeat(64);
const caps = (extra = {}) => ({ chat: true, systemone: true, embeddings: { ok: false, dimensions: null, verified: "unverified" }, vision: "unknown", audio: "unknown", estimateMs: 100, checkedAt: 0, ...extra });
const embCaps = (verified = "declared+probed") => caps({ embeddings: { ok: true, dimensions: 4, verified } });
const ext = (id, extra = {}) => ({ id, kind: "external", priority: 10, ...extra });
const local = (slot, extra = {}) => ({ id: `local:${slot}`, kind: "local", slotState: "running", ...extra });

function setup(candidates, probe = {}, rnd = () => 0.5) {
  const clock = fakeClock();
  const selector = createSelector({ probe: { unhealthyAfter: 3, backoffMs: 1000, maxBackoffMs: 8000, returnAfter: 2, intervalMs: 30000, deepTtlMs: 600000, ...probe }, clock, random: rnd });
  selector.sync(candidates);
  return { selector, clock };
}
function healthy(selector, id, c = caps()) {
  selector.beginProbe(id);
  selector.recordProbe(id, { ok: true, latencyMs: 5, modelsKey: "m" });
  selector.recordCaps(id, c);
}

test("unknown -> probing -> healthy; degraded without any usable capability", () => {
  const { selector } = setup([ext("a")]);
  assert.equal(selector.get("a").state, "unknown");
  selector.beginProbe("a");
  assert.equal(selector.get("a").state, "probing");
  selector.recordProbe("a", { ok: true, latencyMs: 5, modelsKey: "m" });
  assert.equal(selector.get("a").state, "probing", "healthy only once the deep probe is in");
  selector.recordCaps("a", caps());
  assert.equal(selector.get("a").state, "healthy");
  selector.recordCaps("a", caps({ chat: false, systemone: false }));
  assert.equal(selector.get("a").state, "degraded");
  assert.equal(selector.pick("decision", "gpu", "chat"), null);
});

test("disabled and blocked candidates are never chosen", () => {
  const { selector } = setup([ext("off", { enabled: false }), ext("egress", { blocked: "egress-blocked" }), ext("ok")]);
  for (const id of ["off", "egress", "ok"]) healthy(selector, id);
  assert.equal(selector.get("off").state, "disabled");
  assert.equal(selector.get("egress").state, "blocked");
  assert.equal(selector.get("egress").blocked, "egress-blocked");
  assert.equal(selector.pick("decision", "gpu", "systemone").id, "ok");
  selector.setBlocked("ok", "no-credential");
  assert.equal(selector.get("ok").state, "blocked");
  assert.equal(selector.pick("decision", "gpu", "systemone"), null);
  selector.setBlocked("ok", null);
  assert.equal(selector.pick("decision", "gpu", "systemone").id, "ok");
});

test("priority: smaller first; position breaks ties", () => {
  const { selector } = setup([ext("late", { priority: 50 }), ext("x", { priority: 10 }), ext("y", { priority: 10 })]);
  for (const id of ["late", "x", "y"]) healthy(selector, id);
  assert.equal(selector.pick("decision", "gpu", "chat").id, "x");
  const { selector: s2 } = setup([ext("late", { priority: 50 }), ext("x", { priority: 10 }), local("chat")]);
  for (const id of ["late", "x", "local:chat"]) healthy(s2, id);
  assert.equal(s2.pick("decision", "local", "chat").id, "local:chat");
  assert.equal(s2.pick("decision", "off", "chat"), null);
  assert.equal(s2.pick("embeddingTarget", "auto", "chat").id, "x");
});

test("the breaker opens after unhealthyAfter failures; backoff doubles with jitter and caps", () => {
  const { selector, clock } = setup([ext("a")], {}, () => 0.5);
  healthy(selector, "a");
  const fail = (code = "timeout") => { selector.beginProbe("a"); selector.recordProbe("a", { ok: false, code }); };
  fail(); fail();
  assert.equal(selector.get("a").state, "healthy", "two failures do not open it");
  fail();
  assert.equal(selector.get("a").state, "down");
  assert.equal(selector.get("a").nextAttemptAt - clock(), 1000);
  fail();
  assert.equal(selector.get("a").nextAttemptAt - clock(), 2000);
  fail(); fail(); fail();
  assert.equal(selector.get("a").nextAttemptAt - clock(), 8000, "capped at maxBackoffMs");
  assert.equal(selector.pick("decision", "gpu", "chat"), null);
});

test("backoff jitter stays within +-20 percent", () => {
  for (const [r, expected] of [[0, 800], [1, 1200]]) {
    const { selector, clock } = setup([ext("a")], { unhealthyAfter: 1 }, () => r);
    selector.beginProbe("a");
    selector.recordProbe("a", { ok: false, code: "transport" });
    assert.equal(selector.get("a").nextAttemptAt - clock(), expected);
  }
});

test("one successful light probe closes the breaker; the deep probe is repeated", () => {
  const { selector, clock } = setup([ext("a")], { unhealthyAfter: 1 });
  healthy(selector, "a");
  selector.recordProbe("a", { ok: false, code: "timeout" });
  assert.equal(selector.get("a").state, "down");
  assert.deepEqual(selector.dueProbes(clock()), []);
  clock.advance(1100);
  assert.deepEqual(selector.dueProbes(clock()), [{ id: "a", deep: false }]);
  selector.recordProbe("a", { ok: true, latencyMs: 3, modelsKey: "m" });
  assert.equal(selector.get("a").state, "healthy");
  assert.equal(selector.get("a").deepNeeded, true);
  assert.equal(selector.get("a").failures, 0);
});

test("only breaker codes count: capability and policy failures do not open it", () => {
  assert.equal(["timeout", "transport", "dns", "credential-rejected", "http-500", "http-503", "http-429"].every(isBreakerCode), true);
  assert.equal(["http-400", "http-404", "invalid-response", "too-large", "busy", "no-candidate", "aborted"].some(isBreakerCode), false);
  assert.equal(["invalid-response", "too-large", "capability-missing", "identity-unverified", "dimension-mismatch"].every(isCapabilityCode), true);
  const { selector } = setup([ext("a")], { unhealthyAfter: 1 });
  healthy(selector, "a");
  selector.recordRequest("a", { ok: false, code: "http-400" });
  selector.recordRequest("a", { ok: false, code: "invalid-response", need: "chat" });
  assert.equal(selector.get("a").state, "healthy");
  assert.equal(selector.pick("decision", "gpu", "chat"), null, "the capability that returned garbage is withdrawn");
  assert.equal(selector.pick("decision", "gpu", "systemone").id, "a");
  assert.equal(selector.get("a").deepNeeded, true);
  selector.beginProbe("a");
  selector.recordProbe("a", { ok: false, code: "no-credential" });
  assert.equal(selector.get("a").failures, 0, "a missing credential is not a health problem");
  selector.recordRequest("a", { ok: false, code: "timeout" });
  assert.equal(selector.get("a").state, "down");
});

test("the choice is sticky and the next candidate takes over when it fails", () => {
  const { selector } = setup([ext("a", { priority: 10 }), ext("b", { priority: 20 })], { unhealthyAfter: 1 });
  healthy(selector, "b");
  assert.equal(selector.pick("decision", "gpu", "chat").id, "b");
  healthy(selector, "a");
  assert.equal(selector.pick("decision", "gpu", "chat").id, "b", "a better external does not pull a working choice away");
  selector.recordRequest("b", { ok: false, code: "http-500" });
  assert.equal(selector.pick("decision", "gpu", "chat").id, "a");
  assert.deepEqual(selector.chosen(), { "decision:chat": "a" });
  selector.recordRequest("a", { ok: false, code: "timeout" });
  assert.equal(selector.pick("decision", "gpu", "chat"), null);
  assert.deepEqual(selector.chosen(), {});
});

test("exclude skips a candidate for failover and leaves the sticky choice alone", () => {
  const { selector } = setup([ext("a", { priority: 10 }), ext("b", { priority: 20 })]);
  healthy(selector, "a");
  healthy(selector, "b");
  assert.equal(selector.pick("decision", "gpu", "chat").id, "a");
  assert.equal(selector.pick("decision", "gpu", "chat", { exclude: ["a"] }).id, "b");
  assert.deepEqual(selector.chosen(), { "decision:chat": "a" });
  assert.equal(selector.pick("decision", "gpu", "chat", { exclude: ["a", "b"] }), null);
});

test("return from the local fallback needs returnAfter successes and a fresh deep probe", () => {
  const { selector, clock } = setup([ext("gpu", { priority: 10 }), local("chat")], { unhealthyAfter: 1, returnAfter: 2 });
  healthy(selector, "local:chat");
  assert.equal(selector.pick("decision", "auto", "chat").id, "local:chat", "gpu is unknown, the fallback serves");
  healthy(selector, "gpu");
  assert.equal(selector.get("gpu").successes, 1);
  assert.equal(selector.pick("decision", "auto", "chat").id, "local:chat", "one success is not enough");
  selector.beginProbe("gpu");
  selector.recordProbe("gpu", { ok: true, latencyMs: 4, modelsKey: "m" });
  assert.equal(selector.pick("decision", "auto", "chat").id, "gpu");
  // A failure after returning moves back; recovering again repeats the hysteresis.
  selector.recordRequest("gpu", { ok: false, code: "timeout" });
  assert.equal(selector.pick("decision", "auto", "chat").id, "local:chat");
  clock.advance(1200);
  selector.recordProbe("gpu", { ok: true, latencyMs: 4, modelsKey: "m" });
  assert.equal(selector.get("gpu").deepNeeded, true);
  selector.recordProbe("gpu", { ok: true, latencyMs: 4, modelsKey: "m" });
  assert.equal(selector.pick("decision", "auto", "chat").id, "local:chat", "no return before the deep probe is fresh");
  selector.recordCaps("gpu", caps());
  assert.equal(selector.pick("decision", "auto", "chat").id, "gpu");
});

test("fallback probing: down externals are probed every min(backoff, 15 s) while a local choice serves", () => {
  const { selector, clock } = setup([ext("gpu"), local("chat")], { unhealthyAfter: 1, backoffMs: 60000, maxBackoffMs: 300000, intervalMs: 30000 }, () => 0.5);
  healthy(selector, "gpu");
  healthy(selector, "local:chat");
  selector.recordRequest("gpu", { ok: false, code: "timeout" });
  assert.equal(selector.pick("decision", "auto", "chat").id, "local:chat");
  selector.beginProbe("gpu");
  selector.recordProbe("gpu", { ok: false, code: "timeout" });
  const due = () => selector.dueProbes(clock()).map(d => d.id);
  clock.advance(14_000);
  assert.deepEqual(due().filter(id => id === "gpu"), []);
  clock.advance(1_500);
  assert.deepEqual(due().filter(id => id === "gpu"), ["gpu"], "after 15 s although the backoff is a minute");
  // Without a local choice the backoff rules.
  const { selector: s2, clock: c2 } = setup([ext("gpu")], { unhealthyAfter: 1, backoffMs: 60000 }, () => 0.5);
  healthy(s2, "gpu");
  s2.recordProbe("gpu", { ok: false, code: "timeout" });
  c2.advance(20_000);
  assert.deepEqual(s2.dueProbes(c2()), []);
  c2.advance(41_000);
  assert.equal(s2.dueProbes(c2()).length, 1);
});

test("probes are due on the interval; deep when the cache is stale or the model list changed", () => {
  const { selector, clock } = setup([ext("a")], { intervalMs: 30000, deepTtlMs: 100000 });
  assert.deepEqual(selector.dueProbes(clock()), [{ id: "a", deep: true }]);
  healthy(selector, "a");
  selector.recordProbe("a", { ok: true, latencyMs: 1, modelsKey: "m" });
  assert.deepEqual(selector.dueProbes(clock()), []);
  clock.advance(30_001);
  assert.deepEqual(selector.dueProbes(clock()), [{ id: "a", deep: false }]);
  selector.recordProbe("a", { ok: true, latencyMs: 1, modelsKey: "m2" });
  assert.equal(selector.get("a").deepNeeded, true, "a changed model list asks for a deep probe");
  selector.recordCaps("a", caps());
  clock.advance(100_001);
  assert.deepEqual(selector.dueProbes(clock()), [{ id: "a", deep: true }]);
  selector.beginProbe("a");
  assert.deepEqual(selector.dueProbes(clock()), [], "never two probes at once");
  selector.endProbe("a");
});

test("embeddings: only a candidate with the same fingerprint id and a verified identity", () => {
  const { selector } = setup([ext("same", { identityId: FP, priority: 20 }), ext("other", { identityId: OTHER_FP, priority: 10 }), ext("none", { priority: 5 }), local("embedding", { identityId: FP })]);
  for (const id of ["same", "other", "none", "local:embedding"]) healthy(selector, id, embCaps());
  assert.equal(selector.pick("embeddingTarget", "auto", "embeddings", { fingerprintId: FP }).id, "same");
  assert.equal(selector.pick("embeddingTarget", "auto", "embeddings", { fingerprintId: OTHER_FP }).id, "other");
  assert.equal(selector.pick("embeddingTarget", "gpu", "embeddings", { fingerprintId: "embedding:v1:sha256:" + "9".repeat(64) }), null);
  assert.equal(selector.pick("embeddingTarget", "gpu", "embeddings"), null, "no fingerprint asked, no vector space promised");
  selector.recordCaps("same", embCaps("unverified"));
  assert.equal(selector.pick("embeddingTarget", "gpu", "embeddings", { fingerprintId: FP }), null, "unverified never serves");
  assert.equal(selector.pick("embeddingTarget", "auto", "embeddings", { fingerprintId: FP }).id, "local:embedding");
});

test("sync: a changed signature resets a candidate; a slot that starts running starts as unknown; removed ids vanish", () => {
  const { selector } = setup([ext("a", { signature: "1" }), local("chat", { slotState: "starting" })]);
  assert.equal(selector.get("local:chat").state, "probing");
  healthy(selector, "a");
  selector.sync([ext("a", { signature: "1" }), local("chat", { slotState: "running" })]);
  assert.equal(selector.get("a").state, "healthy");
  assert.equal(selector.get("local:chat").state, "unknown");
  healthy(selector, "local:chat");
  selector.sync([ext("a", { signature: "2" }), local("chat")]);
  assert.equal(selector.get("a").state, "unknown");
  assert.equal(selector.get("local:chat").state, "healthy");
  selector.sync([local("chat", { slotState: "failed" })]);
  assert.equal(selector.get("a"), null);
  assert.equal(selector.get("local:chat").state, "down");
  selector.sync([local("chat", { slotState: "idle" })]);
  assert.equal(selector.get("local:chat").state, "disabled");
  selector.sync([local("chat", { slotState: "not-installed" })]);
  assert.equal(selector.get("local:chat").state, "disabled");
});

test("onChange fires on state and choice changes, not on repeats", () => {
  const { selector } = setup([ext("a")]);
  const events = [];
  const off = selector.onChange(e => events.push(e.type));
  healthy(selector, "a");
  const afterHealthy = events.length;
  assert.ok(afterHealthy >= 2);
  selector.pick("decision", "gpu", "chat");
  assert.equal(events.at(-1), "choice");
  const n = events.length;
  selector.pick("decision", "gpu", "chat");
  selector.recordRequest("a", { ok: true });
  assert.equal(events.length, n);
  off();
  selector.recordRequest("a", { ok: false, code: "http-500" });
});

test("a request key counts a failing request once: one broken job retried does not open the breaker, different requests do", () => {
  const { selector } = setup([ext("a")], { unhealthyAfter: 3 });
  healthy(selector, "a");
  for (let i = 0; i < 6; i += 1) selector.recordRequest("a", { ok: false, code: "http-500", key: "job-1" });
  assert.equal(selector.get("a").failures, 1, "the same request is one failure however often it is retried");
  assert.equal(selector.get("a").state, "healthy");
  selector.recordRequest("a", { ok: false, code: "http-503", key: "job-2" });
  assert.equal(selector.get("a").failures, 2);
  selector.recordRequest("a", { ok: false, code: "timeout", key: "job-3" });
  assert.equal(selector.get("a").state, "down", "three different failing requests still open it");
});

test("the request key only dedupes 5xx: the same key with a timeout or a transport error keeps counting (13a-11)", () => {
  const { selector } = setup([ext("a")], { unhealthyAfter: 3 });
  healthy(selector, "a");
  selector.recordRequest("a", { ok: false, code: "timeout", key: "job-1" });
  selector.recordRequest("a", { ok: false, code: "timeout", key: "job-1" });
  assert.equal(selector.get("a").failures, 2, "a timeout is no poison-request signal: every one counts");
  selector.recordRequest("a", { ok: false, code: "transport", key: "job-1" });
  assert.equal(selector.get("a").state, "down", "a constant timeout or connection loss still opens the breaker");
});

test("a request without a key counts every time (unchanged), and a success forgets the keys", () => {
  const { selector } = setup([ext("a")], { unhealthyAfter: 3 });
  healthy(selector, "a");
  selector.recordRequest("a", { ok: false, code: "http-500" });
  selector.recordRequest("a", { ok: false, code: "http-500" });
  assert.equal(selector.get("a").failures, 2);
  selector.recordRequest("a", { ok: true });
  selector.recordRequest("a", { ok: false, code: "http-500", key: "job-1" });
  selector.recordRequest("a", { ok: true });
  selector.recordRequest("a", { ok: false, code: "http-500", key: "job-1" });
  assert.equal(selector.get("a").failures, 1, "after a success the same key counts again, from zero");
});

const mediaCaps = (verified, modality = "image") => caps({ mediaEmbeddings: { [modality]: { ok: true, dimensions: 4, verified } } });

test("media: each space (fingerprint) has its own holder; a target profile without a canary is plannable and does not displace the source", () => {
  const { selector } = setup([ext("src", { mediaIdentityId: FP, priority: 10 }), ext("dst", { mediaIdentityId: OTHER_FP, priority: 20 })]);
  healthy(selector, "src", mediaCaps("canary"));
  healthy(selector, "dst", mediaCaps("declared+probed"));
  const pick = fp => selector.pick("mediaEmbedding", "auto", "mediaEmbeddings", { fingerprintId: fp, modality: "image" })?.id ?? null;
  assert.equal(pick(FP), "src");
  assert.equal(pick(OTHER_FP), "dst", "planning the target needs no stored canary");
  assert.equal(pick(FP), "src", "the worker of the active profile keeps its endpoint while another profile is planned or copied");
  assert.equal(pick(OTHER_FP), "dst");
});

test("media: within one space a change of holder still needs a passed canary", () => {
  const { selector } = setup([ext("a", { mediaIdentityId: FP, priority: 10 }), ext("b", { mediaIdentityId: FP, priority: 20 })]);
  healthy(selector, "a", mediaCaps("canary"));
  healthy(selector, "b", mediaCaps("declared+probed"));
  const pick = () => selector.pick("mediaEmbedding", "auto", "mediaEmbeddings", { fingerprintId: FP, modality: "image" })?.id ?? null;
  assert.equal(pick(), "a");
  selector.recordProbe("a", { ok: false, code: "transport" });
  selector.recordProbe("a", { ok: false, code: "transport" });
  selector.recordProbe("a", { ok: false, code: "transport" });
  assert.equal(pick(), null, "b has no canary and may not take the space over from a");
  selector.recordCaps("b", mediaCaps("canary"));
  assert.equal(pick(), "b");
});
