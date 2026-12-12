/**
 * tests/reembedding-egress.test.js: per-host data-egress acknowledgement for re-embedding targets with their own
 * address (7.27.0). Covers the store (host-bound), the gate at every sending point (plan, dry run, copy driver,
 * provider creation, estimate probe), the admin surfaces (gateway methods, CLI verbs, dashboard actions) and the
 * paths that stay unchanged (OpenAI default, local-transformers, instance targets).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { createCopyDriver } from "../lib/reembedding/copy-driver.js";
import { createEgressAckStore, createEgressGate, embeddingEgressTarget } from "../lib/reembedding/egress-ack.js";
import { estimateReembedding } from "../lib/reembedding/estimate.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { resolveReembeddingTarget } from "../lib/reembedding/targets.js";
import { admitEndpoint } from "../lib/local-inference/endpoint-policy.js";
import { decisionHostHash } from "../lib/decision/url-policy.js";
import {
  createReembeddingGatewayHandlers,
  executeReembeddingCli,
  REEMBEDDING_GATEWAY_METHODS,
} from "../lib/setup/reembedding-plugin-runtime.js";
import { applyControlUiWriteAction, controlActionTier, createConfirmationStore, REEMBEDDING_ACTIONS } from "../lib/setup/control-ui-write.js";
import { describeReembeddingForDashboard } from "../lib/setup/reembedding-dashboard.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const OWN = { provider: "openai-compatible", model: "embed-1", dimensions: 4, baseUrl: "https://embed.example.com/v1", apiKeyEnv: "OWN_EMBED_KEY" };
const ownTarget = (overrides = {}) => resolveReembeddingTarget({ ...OWN, ...overrides }).target;
const code = (value) => (error) => error?.code === value;

function makeStore(overrides = {}) {
  const root = makeTempDir("plur1bus-reembedding-egress-");
  const audit = [];
  const store = createEgressAckStore({ stateRoot: root, appendAudit: (entry) => { audit.push(entry); return true; }, ...overrides });
  return { root, audit, store, gate: createEgressGate(store) };
}

const sourceFingerprint = normalizeEmbeddingFingerprint({ provider: "local-transformers", model: "source-model", revision: "r1", dimensions: 3 }, []);

function fakeBackend() {
  return {
    async inventoryActiveGeneration() {
      return [{ generation: "generation-active", configRevision: "c", fingerprint: sourceFingerprint,
        tables: [{ tableId: "agent-a/memories", version: "v1", rowCount: 1, estimatedBytes: 100, dimensions: 3 }] }];
    },
    async listSourceIds() { return []; },
    async createQuarantinedGeneration() {},
    async describeGeneration() { return { generation: "generation-target", dimensions: 4 }; },
    async readSourceBatch() { return [{ id: "11111111-1111-4111-8111-111111111111", text: "alpha", status: "active", vector: [1, 0, 0] }]; },
    async close() {},
  };
}

function makeCoordinator({ root, gate, probes }) {
  const stateStore = createMigrationStateStore({ stateRoot: root, now: () => 1_000 });
  const coordinator = createReembeddingCoordinator({
    stateStore,
    backend: fakeBackend(),
    createTargetProvider: async () => { probes.push("provider"); return { async embedBatch(texts) { return texts.map(() => [0, 0, 0, 1]); }, async shutdown() {} }; },
    plannerDependencies: {
      now: () => 1_000,
      randomBytes: () => Buffer.alloc(32, 8),
      statDisk: async () => ({ freeBytes: 1_000_000 }),
      probeTargetProvider: async ({ target }) => { probes.push("plan-probe"); return Array.from({ length: target.fingerprint.dimensions }, (_, i) => (i === 0 ? 1 : 0)); },
    },
    runValidationProbes: async () => ({ semanticRecall: true }),
    egressGate: gate,
  });
  return { stateStore, coordinator };
}

describe("embeddingEgressTarget: which targets need an acknowledgement", () => {
  it("applies only to an own address (openai-compatible with baseUrl)", () => {
    assert.equal(embeddingEgressTarget(resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-small" }).target.fingerprint).required, false);
    assert.equal(embeddingEgressTarget(resolveReembeddingTarget({ profile: "embeddinggemma-2-768" }).target.fingerprint).required, false);
    assert.equal(embeddingEgressTarget({ provider: "local-inference", model: "m", dimensions: 4 }).required, false);
    assert.equal(embeddingEgressTarget({ provider: "local-inference", endpoint: "https://x.example/v1" }).required, false);
    const own = embeddingEgressTarget(ownTarget().fingerprint);
    assert.equal(own.required, true);
    assert.equal(own.host, "embed.example.com");
  });

  it("uses the host hash of lib/decision (host with port), not a second scheme", () => {
    const own = embeddingEgressTarget(ownTarget({ baseUrl: "https://embed.example.com:8443/v1" }).fingerprint);
    assert.equal(own.host, "embed.example.com:8443");
    assert.equal(own.hostHash, decisionHostHash("embed.example.com:8443"));
  });

  it("shows that the instance endpoints keep their own acknowledgement (unchanged, egress-blocked without it)", () => {
    const blocked = admitEndpoint({ baseUrl: "http://100.64.0.5:8080" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "egress-blocked");
    const acknowledged = admitEndpoint({ baseUrl: "http://100.64.0.5:8080", acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash("100.64.0.5:8080") });
    assert.equal(acknowledged.ok, true);
  });
});

describe("egress store bound to the host", () => {
  it("acknowledges, audits, and covers exactly that host", () => {
    const { root, store, audit } = makeStore();
    assert.equal(store.isAcknowledged(OWN.baseUrl), false);
    const result = store.acknowledge(OWN.baseUrl);
    assert.equal(result.host, "embed.example.com");
    assert.equal(store.isAcknowledged(ownTarget().fingerprint), true);
    assert.equal(store.isAcknowledged("https://embed.example.com:8443/v1"), false);
    assert.equal(store.isAcknowledged("https://other.example.com/v1"), false);
    assert.equal(audit[0].event, "reembedding.egress.acknowledge");
    assert.equal(audit[0].hostHash, decisionHostHash("embed.example.com"));
    assert.ok(existsSync(join(root, "control", "reembedding-egress.json")));
    assert.doesNotMatch(readFileSync(join(root, "control", "reembedding-egress.json"), "utf8"), /OWN_EMBED_KEY/);
  });

  it("is invalid when the host changes: a record whose hash does not match its host is ignored", () => {
    const { root, store } = makeStore();
    store.acknowledge(OWN.baseUrl);
    const file = join(root, "control", "reembedding-egress.json");
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const [hash] = Object.keys(parsed.hosts);
    parsed.hosts[hash].host = "evil.example.net";
    writeFileSync(file, JSON.stringify(parsed));
    assert.equal(store.isAcknowledged(OWN.baseUrl), false);
    assert.equal(store.isAcknowledged("https://evil.example.net/v1"), false);
    writeFileSync(file, "{not json");
    assert.equal(store.isAcknowledged(OWN.baseUrl), false);
  });

  it("revokes and audits; refuses an acknowledgement when the audit cannot be written", () => {
    const { store, audit } = makeStore();
    store.acknowledge(OWN.baseUrl);
    const revoked = store.revoke(OWN.baseUrl);
    assert.equal(revoked.changed, true);
    assert.equal(store.isAcknowledged(OWN.baseUrl), false);
    assert.equal(audit.at(-1).event, "reembedding.egress.revoke");
    const failing = makeStore({ appendAudit: () => false }).store;
    assert.throws(() => failing.acknowledge(OWN.baseUrl), code("egress_audit_failed"));
    assert.equal(failing.isAcknowledged(OWN.baseUrl), false);
  });

  it("refuses targets without an own address and unacceptable addresses", () => {
    const { store } = makeStore();
    assert.throws(() => store.acknowledge(undefined), code("egress_not_required"));
    assert.throws(() => store.acknowledge("http://8.8.8.8/v1"), code("egress_url_invalid"));
    assert.throws(() => store.acknowledge("https://user:pw@embed.example.com/v1"), code("egress_url_invalid"));
  });
});

describe("gate at every sending point", () => {
  it("blocks plan and dry-run before the provider probe, and allows them after the acknowledgement", async () => {
    const { root, store, gate } = makeStore();
    const probes = [];
    const { coordinator, stateStore } = makeCoordinator({ root, gate, probes });
    const request = { id: "migration-egress-1", targetGeneration: "generation-target", target: ownTarget() };
    await assert.rejects(coordinator.plan(request), (error) => error.code === "egress_unacknowledged" && /acknowledge-egress --base-url https:\/\/embed\.example\.com\/v1/.test(error.message));
    await assert.rejects(coordinator.planPreview(request), code("egress_unacknowledged"));
    assert.deepEqual(probes, []);
    assert.equal(stateStore.list().length, 0);
    store.acknowledge(OWN.baseUrl);
    const planned = await coordinator.plan(request);
    assert.equal(planned.record.state, "planned");
    assert.deepEqual(probes, ["plan-probe"]);
  });

  it("blocks the copy driver start and catch-up without touching the migration state, and the validation provider", async () => {
    const { root, store, gate } = makeStore();
    const probes = [];
    const { coordinator, stateStore } = makeCoordinator({ root, gate, probes });
    store.acknowledge(OWN.baseUrl);
    const planned = await coordinator.plan({ id: "migration-egress-2", targetGeneration: "generation-target", target: ownTarget() });
    store.revoke(OWN.baseUrl);
    const driver = createCopyDriver({
      coordinator, stateStore, backend: fakeBackend(), maintenanceGate: createMemoryMaintenanceGate(),
      runValidationProbes: async () => ({ semanticRecall: true }), egressGate: gate, now: () => 1_000,
    });
    const token = planned.confirmation.token;
    await assert.rejects(driver.start({ id: planned.record.id, token }), code("egress_unacknowledged"));
    await assert.rejects(driver.catchUp({ id: planned.record.id, token }), code("egress_unacknowledged"));
    assert.equal(stateStore.get(planned.record.id).state, "planned");
    await assert.rejects(coordinator.driverKit.targetProvider(stateStore.get(planned.record.id)), code("egress_unacknowledged"));
    assert.equal(probes.includes("provider"), false);
    store.acknowledge(OWN.baseUrl);
    const provider = await coordinator.driverKit.targetProvider(stateStore.get(planned.record.id));
    assert.equal(typeof provider.embedBatch, "function");
    store.revoke(OWN.baseUrl);
    await coordinator.shutdown();
  });

  it("host change: a plan made for one host does not run against another", async () => {
    const { root, store, gate } = makeStore();
    const { coordinator, stateStore } = makeCoordinator({ root, gate, probes: [] });
    store.acknowledge(OWN.baseUrl);
    const planned = await coordinator.plan({ id: "migration-egress-3", targetGeneration: "generation-target", target: ownTarget() });
    store.revoke(OWN.baseUrl);
    store.acknowledge("https://other.example.com/v1");
    await assert.rejects(coordinator.driverKit.targetProvider(stateStore.get(planned.record.id)), code("egress_unacknowledged"));
    await coordinator.shutdown();
  });

  it("leaves the OpenAI default path, local-transformers and instance targets as they were", async () => {
    const { root, gate } = makeStore();
    const probes = [];
    const { coordinator } = makeCoordinator({ root, gate, probes });
    const openai = resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-small" }).target;
    const local = resolveReembeddingTarget({ profile: "embeddinggemma-2-768" }).target;
    assert.equal((await coordinator.plan({ id: "migration-openai", targetGeneration: "generation-t1", target: openai })).record.state, "planned");
    assert.equal((await coordinator.planPreview({ id: "migration-local", targetGeneration: "generation-t2", target: local })).dryRun, true);
    for (const target of [openai, local, { fingerprint: { provider: "local-inference", model: "m", dimensions: 4 } }]) {
      gate.assert(target.fingerprint);
    }
    await coordinator.shutdown();
  });
});

describe("estimate: counting stays allowed, the probe needs the acknowledgement", () => {
  const inventory = { fingerprint: sourceFingerprint, tables: [{ tableId: "agent-a/memories", rowCount: 1, estimatedBytes: 100 }] };
  const backend = {
    async measureSourceText() { return { rows: 1, chars: 5, totalRows: 1, sampled: false }; },
    async readSourceBatch() { return [{ text: "alpha" }]; },
  };

  it("counts without a probe, refuses probe=true for an unacknowledged host, runs it after the acknowledgement", async () => {
    const { store, gate } = makeStore();
    const target = ownTarget();
    let embedded = 0;
    const embedProbe = async () => { embedded += 1; };
    const counted = await estimateReembedding({ inventory, target, backend, embedProbe, egressGate: gate });
    assert.equal(counted.probed, false);
    await assert.rejects(estimateReembedding({ inventory, target, backend, embedProbe, probe: true, egressGate: gate }), code("egress_unacknowledged"));
    assert.equal(embedded, 0);
    store.acknowledge(OWN.baseUrl);
    const probed = await estimateReembedding({ inventory, target, backend, embedProbe, probe: true, egressGate: gate });
    assert.equal(probed.probed, true);
    assert.equal(embedded, 1);
  });

  it("probes an OpenAI target as before", async () => {
    const { gate } = makeStore();
    let embedded = 0;
    const target = resolveReembeddingTarget({ provider: "openai", model: "text-embedding-3-small" }).target;
    await estimateReembedding({ inventory, target, backend, probe: true, egressGate: gate, embedProbe: async () => { embedded += 1; } });
    assert.equal(embedded, 1);
  });
});

describe("admin surfaces", () => {
  const respond = () => { const calls = []; return { calls, respond: (...args) => calls.push(args) }; };
  const switchRuntime = { switchGeneration: async () => ({}), planManualRollback: async () => ({}) };
  const coordinator = { status: async () => null, plan: async () => ({}), apply: async () => ({}), resume: async () => ({}), validate: async () => ({}) };

  it("gateway methods: list is read, acknowledge and revoke are admin-registered and strictly validated", async () => {
    const { store, audit } = makeStore();
    const handlers = createReembeddingGatewayHandlers({ coordinator, switchRuntime, egress: store });
    assert.ok(REEMBEDDING_GATEWAY_METHODS.acknowledgeEgress && REEMBEDDING_GATEWAY_METHODS.revokeEgress && REEMBEDDING_GATEWAY_METHODS.egress);
    const ack = respond();
    await handlers.acknowledgeEgress({ params: { baseUrl: OWN.baseUrl }, respond: ack.respond });
    assert.equal(ack.calls[0][0], true);
    assert.equal(ack.calls[0][1].egress.host, "embed.example.com");
    const bad = respond();
    await handlers.acknowledgeEgress({ params: { baseUrl: OWN.baseUrl, apiKey: "x" }, respond: bad.respond });
    assert.equal(bad.calls[0][0], false);
    const list = respond();
    await handlers.egress({ params: {}, respond: list.respond });
    assert.deepEqual(list.calls[0][1].hosts.map((entry) => entry.host), ["embed.example.com"]);
    const revoke = respond();
    await handlers.revokeEgress({ params: { baseUrl: OWN.baseUrl }, respond: revoke.respond });
    assert.equal(revoke.calls[0][1].egress.acknowledged, false);
    assert.equal(audit.length, 2);
    assert.equal(createReembeddingGatewayHandlers({ coordinator, switchRuntime }).acknowledgeEgress, undefined);
  });

  it("CLI verbs acknowledge-egress and revoke-egress call the admin methods; list is read-scoped", async () => {
    const calls = [];
    const callGateway = async (method, _opts, params, extra) => { calls.push([method, params, extra.scopes]); return { ok: true }; };
    const write = () => {};
    await executeReembeddingCli({ operation: "acknowledge-egress", callGateway, write, options: { baseUrl: OWN.baseUrl } });
    await executeReembeddingCli({ operation: "revoke-egress", callGateway, write, options: { baseUrl: OWN.baseUrl } });
    await executeReembeddingCli({ operation: "egress", callGateway, write, options: {} });
    assert.deepEqual(calls.map((call) => [call[0], call[2]]), [
      [REEMBEDDING_GATEWAY_METHODS.acknowledgeEgress, ["operator.admin"]],
      [REEMBEDDING_GATEWAY_METHODS.revokeEgress, ["operator.admin"]],
      [REEMBEDDING_GATEWAY_METHODS.egress, ["operator.read"]],
    ]);
    assert.deepEqual(calls[0][1], { baseUrl: OWN.baseUrl });
    await assert.rejects(executeReembeddingCli({ operation: "acknowledge-egress", callGateway, write, options: {} }));
  });

  it("dashboard actions are admin tier only, need the confirmation, and map the refusal", async () => {
    const { store, audit } = makeStore();
    const acks = [];
    const deps = {
      logger: { info() {}, warn() {} },
      audit: (entry) => { audit.push(entry); return true; },
      confirmations: createConfirmationStore(),
      acknowledgeReembeddingEgress: async (request) => { acks.push(["ack", request]); return store.acknowledge(request.baseUrl); },
      revokeReembeddingEgress: async (request) => { acks.push(["revoke", request]); return store.revoke(request.baseUrl); },
      planReembedding: async () => { const error = new Error("blocked"); error.code = "egress_unacknowledged"; throw error; },
      nextMigrationId: () => "ui-1",
    };
    const form = (pairs) => new URLSearchParams(pairs);
    for (const action of ["reembedding.egress.ack", "reembedding.egress.revoke"]) {
      assert.ok(REEMBEDDING_ACTIONS.includes(action));
      assert.equal(controlActionTier(action, form({})), "admin");
      assert.deepEqual(await applyControlUiWriteAction({ action, form: form({ base_url: OWN.baseUrl, acknowledge: "yes" }), mode: "all", access: "write", deps }), { ok: false, code: "denied_action" });
    }
    assert.equal(acks.length, 0);
    const run = (action, pairs) => applyControlUiWriteAction({ action, form: form(pairs), mode: "all", access: "admin", deps });
    assert.deepEqual(await run("reembedding.egress.ack", { base_url: OWN.baseUrl }), { ok: false, code: "denied_confirm" });
    assert.deepEqual(await run("reembedding.egress.ack", { acknowledge: "yes" }), { ok: false, code: "denied_target" });
    assert.deepEqual(await run("reembedding.egress.ack", { base_url: OWN.baseUrl, acknowledge: "yes" }), { ok: true, code: "reembedding_egress_acknowledged" });
    assert.ok(audit.some((entry) => entry.event === "dashboard.write" && entry.action === "reembedding.egress.ack" && entry.host === "embed.example.com"));
    assert.deepEqual(await run("reembedding.egress.revoke", { base_url: OWN.baseUrl }), { ok: true, code: "reembedding_egress_revoked" });
    assert.deepEqual(await run("reembedding.plan", { provider: "openai-compatible", model: "m", dimensions: "4", api_key_env: "K", base_url: OWN.baseUrl }), { ok: false, code: "denied_egress" });
    assert.deepEqual(await run("reembedding.egress.ack", { base_url: "http://8.8.8.8/v1", acknowledge: "yes" }), { ok: false, code: "denied_target" });
  });

  it("the card read model lists the acknowledged hosts without being a reason to show the card", () => {
    const { store } = makeStore();
    assert.equal(describeReembeddingForDashboard({ egress: store }), null);
    store.acknowledge(OWN.baseUrl);
    const card = describeReembeddingForDashboard({ estimate: async () => ({}), egress: store });
    assert.equal(card.capabilities.egress, true);
    assert.deepEqual(card.egress.map((entry) => entry.host), ["embed.example.com"]);
    const plain = describeReembeddingForDashboard({ estimate: async () => ({}) });
    assert.equal(plain.egress, undefined);
    assert.equal(plain.capabilities.egress, undefined);
  });
});

describe("the refusal never echoes credentials of an address", () => {
  it("leaves userinfo and query out of the message and the target", () => {
    const { gate } = makeStore();
    const raw = "https://user:SECRETPW@h.example.com/v1?key=sk-abc123456789012345";
    assert.equal(embeddingEgressTarget(raw).url, null);
    assert.throws(
      () => gate.assert({ provider: "openai-compatible", endpoint: raw }, "planning"),
      (error) => error.code === "egress_unacknowledged"
        && !/SECRETPW|sk-abc|user:|key=/.test(error.message)
        && /cannot be acknowledged/.test(error.message),
    );
  });

  it("still names the normalized address for an acceptable host", () => {
    const { gate } = makeStore();
    assert.throws(
      () => gate.assert({ provider: "openai-compatible", endpoint: OWN.baseUrl }, "planning"),
      (error) => error.message.includes("acknowledge-egress --base-url https://embed.example.com/v1"),
    );
  });
});
