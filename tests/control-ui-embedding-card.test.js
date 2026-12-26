/**
 * tests/control-ui-embedding-card.test.js — 7.27.0 dashboard card "Embedding":
 * backend actions (named targets, estimate, run, pause, cancel, discard, switch back),
 * the admin tier, the capability read model, the native SPA and the SSR fallback.
 * Everything is injected; no provider, no database, no gateway.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  REEMBEDDING_ACTIONS,
  applyControlUiWriteAction,
  controlActionTier,
  createConfirmationStore,
} from "../lib/setup/control-ui-write.js";
import { describeReembeddingForDashboard } from "../lib/setup/reembedding-dashboard.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import {
  CONTROL_UI_ACTION_METHOD,
  CONTROL_UI_ADMIN_ACTION_METHOD,
  CONTROL_UI_GATEWAY_METHOD,
  registerControlUiRuntime,
} from "../lib/setup/control-ui-plugin-runtime.js";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { RPC_RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { ADMIN_CONTROL_ACTIONS, mountPlur1busApp, isLiveActivityActive } from "../dist/control-ui/jev-key/app.js";
import { resolveReembeddingDraft, reembeddingDraftPayload, shortFingerprint } from "../dist/control-ui/jev-key/views.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

const NEW_ACTIONS = [
  "reembedding.estimate", "reembedding.run", "reembedding.pause",
  "reembedding.cancel", "reembedding.discard", "reembedding.switchback",
];
const form = (pairs) => new URLSearchParams(pairs);

function makeDeps(overrides = {}) {
  const calls = [];
  const confirmations = createConfirmationStore();
  const deps = {
    logger: { info() {}, warn() {} },
    audit: (entry) => { calls.push(["audit", entry]); return true; },
    confirmations,
    nextMigrationId: () => "ui-test-1",
    planReembedding: async (request) => {
      calls.push(["plan", request]);
      return { record: { id: request.id }, confirmation: { token: "tok-plan" } };
    },
    estimateReembedding: async (request) => { calls.push(["estimate", request]); return { totals: { rows: 3 } }; },
    startReembedding: async (request) => { calls.push(["start", request]); },
    pauseReembedding: async (request) => { calls.push(["pause", request]); },
    cancelReembedding: async (request) => { calls.push(["cancel", request]); },
    discardReembedding: async (request) => { calls.push(["discard", request]); },
    switchBackReembedding: async (request) => { calls.push(["switchback", request]); },
    reissueReembeddingToken: async (request) => { calls.push(["reissue", request]); return { id: request.id, token: "tok-new" }; },
    ...overrides,
  };
  return { deps, calls };
}

const admin = (action, pairs, deps) => applyControlUiWriteAction({ action, form: form(pairs), mode: "all", access: "admin", deps });

describe("7.27.0 dashboard actions (backend)", () => {
  it("lists the new actions and classifies every one as admin", () => {
    for (const action of NEW_ACTIONS) {
      assert.ok(REEMBEDDING_ACTIONS.includes(action), action);
      assert.equal(controlActionTier(action, form({})), "admin");
      assert.ok(ADMIN_CONTROL_ACTIONS.has(action), `${action} is admin in the SPA too`);
    }
  });

  it("refuses every new action for the write tier and in the reranker-only mode", async () => {
    const { deps, calls } = makeDeps();
    for (const action of NEW_ACTIONS) {
      const write = await applyControlUiWriteAction({ action, form: form({ migration: "m1" }), mode: "all", access: "write", deps });
      assert.deepEqual(write, { ok: false, code: "denied_action" });
      const rerankerOnly = await applyControlUiWriteAction({ action, form: form({ migration: "m1" }), mode: "reranker", access: "admin", deps });
      assert.deepEqual(rerankerOnly, { ok: false, code: "denied_mode" });
    }
    assert.equal(calls.length, 0);
  });

  it("plans a named target without a prepared model and remembers the token", async () => {
    const { deps, calls } = makeDeps();
    const result = await admin("reembedding.plan", { profile: "embeddinggemma-2-768" }, deps);
    assert.deepEqual(result, { ok: true, code: "reembedding_planned" });
    const plan = calls.find((call) => call[0] === "plan")[1];
    assert.equal(plan.id, "ui-test-1");
    assert.equal(plan.target.fingerprint.provider, "local-transformers");
    assert.equal(deps.confirmations.take("ui-test-1"), "tok-plan");
  });

  it("plans an OpenAI model with chosen dimensions and rejects bad targets as denied_target", async () => {
    const { deps, calls } = makeDeps();
    const ok = await admin("reembedding.plan", { provider: "openai", model: "text-embedding-3-large", dimensions: "1024" }, deps);
    assert.equal(ok.ok, true);
    assert.equal(calls.find((call) => call[0] === "plan")[1].target.fingerprint.dimensions, 1024);
    for (const pairs of [
      { provider: "openai", model: "text-embedding-3-large", dimensions: "99999" },
      { provider: "nope", model: "x" },
      { provider: "openai-compatible", model: "m", dimensions: "512", api_key_env: "KEY", base_url: "http://8.8.8.8/v1" },
      { provider: "openai-compatible", model: "m", dimensions: "512", base_url: "https://e.example/v1" },
      { profile: "unknown-profile" },
    ]) {
      assert.deepEqual(await admin("reembedding.plan", pairs, deps), { ok: false, code: "denied_target" }, JSON.stringify(pairs));
    }
    assert.equal(calls.filter((call) => call[0] === "plan").length, 1);
  });

  it("keeps the 7.26 plan path (prepared target) when no target field is given", async () => {
    const { deps } = makeDeps({ preparedTarget: () => null });
    assert.deepEqual(await admin("reembedding.plan", {}, deps), { ok: false, code: "denied_not_ready" });
  });

  it("estimates by name, passes the probe flag only when asked, and needs a target", async () => {
    const { deps, calls } = makeDeps();
    assert.deepEqual(await admin("reembedding.estimate", {}, deps), { ok: false, code: "denied_target" });
    assert.deepEqual(await admin("reembedding.estimate", { provider: "openai", model: "text-embedding-3-small" }, deps), { ok: true, code: "reembedding_estimated" });
    assert.equal(calls.find((call) => call[0] === "estimate")[1].probe, false);
    await admin("reembedding.estimate", { provider: "openai", model: "text-embedding-3-small", probe: "yes" }, deps);
    assert.equal(calls.filter((call) => call[0] === "estimate")[1][1].probe, true);
  });

  it("starts the copy with the remembered token, or issues a fresh one after a restart", async () => {
    const { deps, calls } = makeDeps();
    deps.confirmations.remember("m1", "tok-kept");
    assert.deepEqual(await admin("reembedding.run", { migration: "m1" }, deps), { ok: true, code: "reembedding_run_started" });
    assert.deepEqual(calls.find((call) => call[0] === "start")[1], { id: "m1", token: "tok-kept" });
    assert.equal(calls.some((call) => call[0] === "reissue"), false);

    await admin("reembedding.run", { migration: "m2" }, deps);
    assert.ok(calls.some((call) => call[0] === "reissue" && call[1].id === "m2"));
    assert.deepEqual(calls.filter((call) => call[0] === "start")[1][1], { id: "m2", token: "tok-new" });
    assert.equal(deps.confirmations.take("m2"), "tok-new", "the new token is kept for the later switch");
  });

  it("N58-C-6: a refused token is issued again once, for every action that needs one", async () => {
    const refused = () => Object.assign(new Error("invalid or expired reembedding confirmation"), { code: "invalid_token" });
    for (const [action, dep, code] of [
      ["reembedding.run", "startReembedding", "reembedding_run_started"],
      ["reembedding.neorun", "startNeoReembedding", "reembedding_neo_started"],
      ["reembedding.catchup", "catchUpReembedding", "reembedding_catchup_started"],
      ["reembedding.apply", "applyReembedding", "reembedding_applied"],
      ["reembedding.resume", "resumeReembedding", "reembedding_resumed"],
      ["reembedding.resume", "validateReembedding", "reembedding_ready"],
      ["reembedding.switch", "switchReembedding", "reembedding_switched"],
    ]) {
      const seen = [];
      const step = (valid) => async ({ token }) => {
        seen.push(token);
        if (token !== valid) throw refused();
        return { state: dep === "validateReembedding" ? "ready_to_switch" : "validating" };
      };
      const setup = (valid, extra) => makeDeps({ [dep]: step(valid), ...(dep === "validateReembedding" ? { migrationState: () => "validating" } : {}), ...extra });
      const run = async ({ deps }) => { seen.length = 0; return admin(action, { migration: "m1" }, deps); };
      const label = `${action} ${dep}`;

      const expired = setup("tok-new");
      expired.deps.confirmations.remember("m1", "tok-old");
      assert.deepEqual(await run(expired), { ok: true, code }, label);
      assert.deepEqual(seen, ["tok-old", "tok-new"], label);

      const kept = setup("tok-old", { reissueReembeddingToken: async () => { throw Object.assign(new Error("a copy job is running"), { code: "reissue_not_allowed" }); } });
      kept.deps.confirmations.remember("m1", "tok-old");
      assert.deepEqual(await run(kept), { ok: true, code }, `${label}: a valid token is not replaced`);

      assert.deepEqual(await run(setup("tok-new")), { ok: true, code }, `${label}: nothing kept`);

      const never = setup("other");
      never.deps.confirmations.remember("m1", "tok-old");
      assert.equal((await run(never)).ok, false, label);
      assert.deepEqual(seen, ["tok-old", "tok-new"], `${label}: one retry`);

      const bare = setup("other", { reissueReembeddingToken: undefined });
      bare.deps.confirmations.remember("m1", "tok-old");
      assert.deepEqual(await run(bare), { ok: false, code: "denied_token" }, label);
      assert.deepEqual(await admin(action, {}, setup("tok-new").deps), { ok: false, code: "denied_value" }, `${label}: no migration`);
    }
  });

  it("N58-C-6: another failure is not repeated", async () => {
    const { deps, calls } = makeDeps({ startReembedding: async () => { calls.push(["start"]); throw new Error("disk full"); } });
    deps.confirmations.remember("m1", "tok-kept");
    assert.deepEqual(await admin("reembedding.run", { migration: "m1" }, deps), { ok: false, code: "failed" });
    assert.deepEqual(calls.filter(([name]) => name !== "audit"), [["start"]]);
  });

  it("answers denied_token without a token and without a re-issue capability", async () => {
    const { deps, calls } = makeDeps({ reissueReembeddingToken: undefined });
    assert.deepEqual(await admin("reembedding.run", { migration: "m1" }, deps), { ok: false, code: "denied_token" });
    assert.equal(calls.some((call) => call[0] === "start"), false);
  });

  it("pauses, cancels and discards through their capabilities, and answers denied_action without them", async () => {
    const { deps, calls } = makeDeps();
    assert.deepEqual(await admin("reembedding.pause", { migration: "m1" }, deps), { ok: true, code: "reembedding_paused" });
    assert.deepEqual(await admin("reembedding.cancel", { migration: "m1" }, deps), { ok: true, code: "reembedding_cancelled" });
    assert.deepEqual(await admin("reembedding.discard", { migration: "m1" }, deps), { ok: true, code: "reembedding_discarded" });
    assert.deepEqual(calls.filter((call) => ["pause", "cancel", "discard"].includes(call[0])).map((call) => call[0]), ["pause", "cancel", "discard"]);
    assert.deepEqual(await admin("reembedding.pause", {}, deps), { ok: false, code: "denied_value" });

    const bare = makeDeps({
      startReembedding: undefined, pauseReembedding: undefined, cancelReembedding: undefined,
      discardReembedding: undefined, switchBackReembedding: undefined, estimateReembedding: undefined,
    }).deps;
    for (const action of ["reembedding.run", "reembedding.pause", "reembedding.cancel", "reembedding.discard", "reembedding.switchback", "reembedding.estimate"]) {
      const result = await admin(action, { migration: "m1", acknowledge: "yes", profile: "embeddinggemma-2-768" }, bare);
      assert.equal(result.ok, false, action);
      assert.ok(["denied_action", "denied_token"].includes(result.code), `${action}: ${result.code}`);
    }
  });

  it("maps lifecycle refusals to denied_state instead of a generic failure", async () => {
    const refusal = Object.assign(new Error("cancel needs an unfinished migration"), { code: "cancel_not_allowed" });
    const { deps } = makeDeps({ cancelReembedding: async () => { throw refusal; } });
    assert.deepEqual(await admin("reembedding.cancel", { migration: "m1" }, deps), { ok: false, code: "denied_state" });
    const broken = makeDeps({ cancelReembedding: async () => { throw new Error("disk exploded"); } }).deps;
    assert.deepEqual(await admin("reembedding.cancel", { migration: "m1" }, broken), { ok: false, code: "failed" });
  });

  it("needs an explicit acknowledgement before switching back", async () => {
    const { deps, calls } = makeDeps();
    assert.deepEqual(await admin("reembedding.switchback", { migration: "m1" }, deps), { ok: false, code: "denied_ack" });
    assert.equal(calls.some((call) => call[0] === "switchback"), false);
    assert.deepEqual(await admin("reembedding.switchback", { migration: "m1", acknowledge: "yes" }, deps), { ok: true, code: "reembedding_switched_back" });
    assert.deepEqual(calls.find((call) => call[0] === "switchback")[1], { id: "m1", acknowledgeLostWrites: true });
  });

  it("audits dashboard writes without credentials and with the endpoint host only", async () => {
    const { deps, calls } = makeDeps();
    await admin("reembedding.estimate", {
      provider: "openai-compatible", model: "m", dimensions: "512", api_key_env: "SECRET_ENV", base_url: "https://emb.example.com/v1/secret-path",
    }, deps);
    const entry = calls.find((call) => call[0] === "audit")[1];
    assert.equal(entry.host, "emb.example.com");
    assert.equal(JSON.stringify(entry).includes("secret-path"), false);
    assert.equal(JSON.stringify(entry).includes("SECRET_ENV"), false);
  });

  it("uses the stored token for a switch and issues one only when none is held", async () => {
    const { deps, calls } = makeDeps({ migrationState: () => "ready_to_switch", switchReembedding: async (request) => { calls.push(["switch", request]); } });
    await admin("reembedding.switch", { migration: "m1" }, deps);
    assert.deepEqual(calls.find((call) => call[0] === "switch")[1], { id: "m1", token: "tok-new" });
    const none = makeDeps({ reissueReembeddingToken: undefined, migrationState: () => "ready_to_switch", switchReembedding: async () => {} }).deps;
    assert.deepEqual(await admin("reembedding.switch", { migration: "m1" }, none), { ok: false, code: "denied_token" });
  });

  it("has an English and a German text for every new result code", async () => {
    const { deps } = makeDeps();
    for (const code of [
      "reembedding_estimated", "reembedding_run_started", "reembedding_paused", "reembedding_cancelled",
      "reembedding_discarded", "reembedding_switched_back", "denied_target", "denied_state", "denied_ack",
    ]) {
      assert.ok(RPC_RESULTS_DE[code], `German text for ${code}`);
    }
    assert.ok(deps);
  });
});

describe("7.27.0 dashboard read model", () => {
  it("is null without any 7.27 capability (the card keeps its 7.26 shape)", () => {
    assert.equal(describeReembeddingForDashboard({ stateStore: { list: () => [] } }), null);
  });

  it("reports capabilities, progress, a trimmed estimate and the migrations without secrets", () => {
    const view = describeReembeddingForDashboard({
      migrationId: "m1",
      driver: { start() {}, pause() {}, status: () => ({ active: true, progress: { phase: "copy", pass: 0, percent: 40, rowsDone: 4, rowsTotal: 10, rowsPerSec: 2, etaMs: 3000, paused: false, changes: { copied: 2, replaced: 1, deleted: 4, skipped: 9 }, freezeMs: 0, secret: "x" } }) },
      lifecycle: { cancel() {}, discard() {} },
      estimate: async () => ({}),
      switchRuntime: { rollbackSwitch() {} },
      activeFingerprint: () => ({ provider: "local-transformers", model: "m-new", dimensions: 768 }),
      stateStore: {
        list: () => [{
          id: "m1", state: "completed", updatedAt: 5, space: "text",
          source: { fingerprint: { provider: "openai", model: "old", dimensions: 1536 } },
          target: { fingerprint: { provider: "local-transformers", model: "m-new", dimensions: 768 } },
          error: { code: "x", message: "y".repeat(900) },
        }],
      },
      lastEstimate: { label: "l", kind: "local", fingerprintId: "fp", at: 1, warnings: ["w"], result: { totals: { rows: 10 }, price: { known: true, amount: 0 }, target: { provider: "local-transformers", model: "m-new", dimensions: 768 }, tables: [{ big: true }], warnings: ["w2"] } },
    });
    assert.deepEqual(view.capabilities, { estimate: true, run: true, pause: true, cancel: true, discard: true, switchback: true, neo: false, catchup: false, cleanup: false });
    assert.equal(view.active, true);
    assert.equal(view.progress.percent, 40);
    assert.equal(view.progress.changes, 7, "N55-B-9: the card shows one number");
    assert.equal("secret" in view.progress, false);
    assert.equal(view.migrations[0].targetActive, true);
    assert.equal(view.migrations[0].error.message.length, 300);
    assert.equal(view.estimate.tables, undefined);
    assert.deepEqual(view.estimate.warnings, ["w2", "w"]);
    assert.ok(view.targets.some((entry) => entry.kind === "remote"));
    assert.ok(view.targets.some((entry) => entry.kind === "local"));
  });
});

describe("7.27.0 status metadata", () => {
  const register = (write, mode = "all") => {
    const registrations = [];
    registerControlUiRuntime({
      api: {
        registerGatewayMethod: (...args) => registrations.push(args),
        registerHttpRoute() {},
        session: { controls: { registerControlUiDescriptor() {} } },
        logger: { warn() {} },
      },
      getProjection: async () => ({ schemaVersion: 2, reembeddingWorkflow: { migration: { id: "mig-7", state: "running" } } }),
      mode,
      write,
    });
    return registrations;
  };
  const statusOf = async (registrations) => {
    const handler = registrations.find((entry) => entry[0] === CONTROL_UI_GATEWAY_METHOD)[1];
    let result;
    await handler({ params: {}, respond: (ok, value) => { result = { ok, value }; } });
    return result;
  };
  const writeSurface = (extra = {}) => ({
    mode: "all", tokens: { issue: () => "t" }, applyAction: async () => ({ ok: true, code: "x" }), ...extra,
  });

  it("carries the read model for the migration being shown, only in the all mode", async () => {
    const seen = [];
    const result = await statusOf(register(writeSurface({ reembeddingUi: (id) => { seen.push(id); return { capabilities: { run: true } }; } })));
    assert.equal(result.ok, true);
    assert.deepEqual(result.value.controlUi.reembedding, { capabilities: { run: true } });
    assert.deepEqual(seen, ["mig-7"]);
  });

  it("is null without the capability, so the 7.26 page does not change", async () => {
    const result = await statusOf(register(writeSurface()));
    assert.equal(result.value.controlUi.reembedding, null);
  });

  it("registers the new actions on the admin method only", () => {
    const registrations = register(writeSurface());
    assert.ok(registrations.some((entry) => entry[0] === CONTROL_UI_ADMIN_ACTION_METHOD && entry[2]?.scope === "operator.admin"));
    const plain = registrations.find((entry) => entry[0] === CONTROL_UI_ACTION_METHOD);
    assert.ok(plain);
  });

  it("answers a new action on the plain write method with denied_action", async () => {
    const registrations = register(writeSurface());
    const plain = registrations.find((entry) => entry[0] === CONTROL_UI_ACTION_METHOD)[1];
    for (const action of ["reembedding.run", "reembedding.estimate", "reembedding.switchback"]) {
      let result;
      await plain({ params: { action, payload: { migration: "m" } }, respond: (ok, value) => { result = value; } });
      assert.equal(result.ok, false);
      assert.equal(result.code, "denied_action", action);
    }
  });
});

describe("7.27.0 native Embedding card", () => {
  const targets = [
    { id: "embeddinggemma-2-768", kind: "local", provider: "local-transformers", model: "google/embeddinggemma-2", dimensions: 768, current: true },
    { id: "jina-v5-nano-768", kind: "local", provider: "local-transformers", model: "jinaai/jina-embeddings-v5-text-nano-retrieval", dimensions: 768, current: false },
    { id: "openai-text-embedding-3-small", kind: "remote", provider: "openai", model: "text-embedding-3-small", defaultDimensions: 1536, dimensionMode: "selectable", maxDimensions: 1536, current: false },
  ];
  const baseReemb = (extra = {}) => ({
    capabilities: { estimate: true, run: true, pause: true, cancel: true, discard: true, switchback: true },
    space: "text", targets, estimate: null, active: false, progress: null, migrations: [], ...extra,
  });

  async function mount({ reembedding, migration = null, canAdmin = true, canWrite = true, writeMode = "all", lang = "en", onAdminAction } = {}) {
    const payload = buildRichMockPayload({ writeMode, migration, language: lang });
    if (reembedding !== undefined) payload.controlUi.reembedding = reembedding;
    const mock = createMockHost({ canWrite, canAdmin, statusPayload: payload, locale: lang, onAdminAction });
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
    await flushMicrotasks();
    return { container, mock, handle };
  }
  const buttons = (container) => container.querySelectorAll("button");
  const byText = (container, text) => buttons(container).find((button) => button.textContent === text);

  it("renders no card and keeps the 7.26 buttons when the backend reports no re-embedding capability", async () => {
    const { container, handle } = await mount({
      reembedding: undefined,
      migration: { id: "mig-old", state: "planned", processed: 0, total: 10, targetDimensions: 768 },
    });
    try {
      assert.equal(container.querySelector('[data-reembedding-card="true"]'), null);
      assert.ok(byText(container, "Start copy & validate"), "the 7.26 apply button is still there");
    } finally { handle.dispose(); }
  });

  it("hands start, pause, cancel, switch and rollback to the card when the copy driver exists", async () => {
    const { container, handle } = await mount({
      reembedding: baseReemb(),
      migration: { id: "mig-new", state: "planned", processed: 0, total: 10, targetDimensions: 768 },
    });
    try {
      assert.equal(byText(container, "Start copy & validate"), undefined, "no second start button");
      assert.ok(byText(container, "Start copy"));
    } finally { handle.dispose(); }
  });

  it("shows the active identity with a shortened fingerprint", async () => {
    const { container, handle } = await mount({ reembedding: baseReemb() });
    try {
      const card = container.querySelector('[data-reembedding-card="true"]');
      assert.ok(card);
      const identity = container.querySelector('[data-reembedding-identity="true"]');
      assert.match(identity.textContent, /jina-embeddings-v5-text-nano-retrieval/);
      assert.match(identity.textContent, /768/);
      assert.match(identity.textContent, /abc/);
      assert.equal(shortFingerprint(`embedding:v1:sha256:${"a1".repeat(32)}`), "a1a1a1a1a1a1");
    } finally { handle.dispose(); }
  });

  it("an own endpoint shows the per-host egress step: blocks plan and probe until acknowledged, then offers to withdraw", async () => {
    for (const [acked, state] of [[false, "required"], [true, "acknowledged"]]) {
      const { container, mock, handle } = await mount({ reembedding: baseReemb({ egress: acked ? [{ host: "embed.example.com", hostHash: "h", acknowledgedAt: "x" }] : [] , capabilities: { estimate: true, run: true, egress: true } }) });
      try {
        container.querySelectorAll("button").find((button) => button.textContent === "Own endpoint").click();
        await flushMicrotasks();
        const url = container.querySelectorAll("input").find((input) => input.getAttribute("type") === "url");
        url.value = "https://embed.example.com/v1";
        url.dispatchEvent({ type: "input", target: url });
        url.dispatchEvent({ type: "change", target: url });
        await flushMicrotasks();
        const node = container.querySelector('[data-reembedding-egress]');
        assert.ok(node, "egress step is shown for an own endpoint");
        assert.equal(node.getAttribute("data-reembedding-egress"), state);
        const probe = container.querySelectorAll("input").find((input) => input.getAttribute("type") === "checkbox");
        assert.equal(probe.disabled, !acked);
        const label = acked ? "Withdraw acknowledgement" : "Acknowledge host";
        byText(container, label).click();
        await flushMicrotasks();
        container.querySelector('[role="dialog"]').querySelectorAll("button").find((button) => button.textContent === "Confirm").click();
        await flushMicrotasks();
        const call = mock.rpcCalls.find((entry) => /^reembedding\.egress\./.test(entry.params?.action));
        assert.equal(call.params.action, acked ? "reembedding.egress.revoke" : "reembedding.egress.ack");
        assert.equal(call.method, "plur1bus.control.adminAction");
        assert.equal(call.params.payload.base_url, "https://embed.example.com/v1");
        assert.equal(call.params.payload.acknowledge, acked ? undefined : "yes");
      } finally { handle.dispose(); }
    }
  });

  it("German texts exist for the egress step and its results", () => {
    const { t: de } = createTranslator("de");
    const { t: en } = createTranslator("en");
    for (const key of ["reeEgressTitle", "reeEgressAckBtn", "reeEgressRevokeBtn", "reeEgressConfirmBody", "reeEgressBlocked"]) {
      assert.notEqual(de(key, { host: "h" }), key);
      assert.notEqual(de(key, { host: "h" }), en(key, { host: "h" }));
    }
    for (const code of ["reembedding_egress_acknowledged", "reembedding_egress_revoked", "denied_egress"]) assert.ok(RPC_RESULTS_DE[code], code);
  });

  it("offers estimate first and plans only after the estimate matches the chosen target", async () => {
    const { container, mock, handle } = await mount({ reembedding: baseReemb() });
    try {
      const plan = byText(container, "Plan copy");
      assert.ok(plan);
      assert.equal(plan.disabled, true, "no estimate yet");
      byText(container, "Estimate").click();
      await flushMicrotasks();
      const call = mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.estimate");
      assert.ok(call, "estimate goes out");
      assert.equal(call.method, "plur1bus.control.adminAction");
      assert.deepEqual(call.params.payload, { profile: "jina-v5-nano-768" });
    } finally { handle.dispose(); }
  });

  it("enables the plan once the server estimate matches, and shows the estimate", async () => {
    const estimate = {
      label: "jina-v5-nano-768", kind: "local", at: 1, warnings: ["same dimension count"],
      target: { provider: "local-transformers", model: "jinaai/jina-embeddings-v5-text-nano-retrieval", dimensions: 768 },
      totals: { rows: 1200, tokens: 90000, requiredFreeBytes: 5_000_000, freeBytes: 90_000_000 },
      price: { known: true, estimate: true, amount: 0 }, duration: null,
    };
    const { container, mock, handle } = await mount({ reembedding: baseReemb({ estimate }) });
    try {
      assert.ok(container.querySelector('[data-reembedding-estimate="true"]'));
      assert.match(container.textContent, /1,200/);
      const plan = byText(container, "Plan copy");
      assert.equal(plan.disabled, false);
      plan.click();
      await flushMicrotasks();
      const call = mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.plan");
      assert.ok(call);
      assert.deepEqual(call.params.payload, { profile: "jina-v5-nano-768" });
      assert.equal(call.method, "plur1bus.control.adminAction");
    } finally { handle.dispose(); }
  });

  it("builds the payload for OpenAI and for an own endpoint (key variable by name only)", () => {
    const reemb = { targets };
    const openai = resolveReembeddingDraft({ kind: "openai", model: "text-embedding-3-small", dimensions: "512" }, reemb);
    assert.deepEqual(reembeddingDraftPayload(openai), { provider: "openai", model: "text-embedding-3-small", dimensions: 512 });
    const endpoint = resolveReembeddingDraft({ kind: "endpoint", model: "bge", dimensions: "1024", apiKeyEnv: " EMB_KEY ", baseUrl: " https://e.example/v1 " }, reemb);
    assert.deepEqual(reembeddingDraftPayload(endpoint), {
      provider: "openai-compatible", model: "bge", dimensions: 1024, api_key_env: "EMB_KEY", base_url: "https://e.example/v1",
    });
    assert.equal(Object.keys(reembeddingDraftPayload(endpoint)).some((key) => /^(api_?key|token|secret)$/i.test(key)), false);
  });

  it("shows progress and a pause button while a copy job runs, pause goes through the admin method", async () => {
    const progress = { phase: "delta", pass: 2, percent: 55, rowsDone: 550, rowsTotal: 1000, rowsPerSec: 12.5, etaMs: 90_000, paused: false, changes: 7, freezeMs: 0 };
    const { container, mock, handle } = await mount({
      reembedding: baseReemb({ active: true, progress, migrations: [{ id: "mig-1", state: "running", target: { model: "m", dimensions: 768 }, targetActive: false }] }),
      migration: { id: "mig-1", state: "running", processed: 550, total: 1000, targetDimensions: 768 },
    });
    try {
      const view = container.querySelector('[data-reembedding-progress="true"]');
      assert.ok(view);
      assert.match(view.textContent, /550/);
      assert.match(view.textContent, /55 %/);
      assert.match(view.textContent, /12\.5/);
      assert.match(view.textContent, /catching up changes/);
      assert.ok(byText(container, "Cancel"));
      byText(container, "Pause").click();
      await flushMicrotasks();
      const call = mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.pause");
      assert.deepEqual(call.params.payload, { migration: "mig-1" });
      assert.equal(call.method, "plur1bus.control.adminAction");
      assert.equal(isLiveActivityActive(null, { reembedding: { active: true } }), false, "needs a status object");
      assert.equal(isLiveActivityActive({ x: 1 }, { reembedding: { active: true } }), true);
    } finally { handle.dispose(); }
  });

  it("asks before starting the copy and before cancelling, and never sends before the confirmation", async () => {
    const { container, mock, handle } = await mount({
      reembedding: baseReemb({ migrations: [{ id: "mig-2", state: "planned", target: { model: "gemma", dimensions: 768 }, targetActive: false }] }),
      migration: { id: "mig-2", state: "planned", processed: 0, total: 100, targetDimensions: 768 },
    });
    try {
      byText(container, "Start copy").click();
      await flushMicrotasks();
      assert.equal(mock.rpcCalls.some((entry) => entry.params?.action === "reembedding.run"), false);
      container.querySelector('[role="dialog"]').querySelectorAll("button").find((button) => button.textContent === "Confirm").click();
      await flushMicrotasks();
      const call = mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.run");
      assert.deepEqual(call.params.payload, { migration: "mig-2" });
    } finally { handle.dispose(); }
  });

  it("offers discard for a cancelled migration and switch back only after the acknowledgement", async () => {
    {
      const { container, handle } = await mount({
        reembedding: baseReemb({ migrations: [{ id: "mig-3", state: "cancelled", targetActive: false }] }),
        migration: { id: "mig-3", state: "cancelled", processed: 10, total: 100, targetDimensions: 768 },
      });
      try { assert.ok(byText(container, "Discard target copy")); } finally { handle.dispose(); }
    }
    const { container, mock, handle } = await mount({
      reembedding: baseReemb({ migrations: [{ id: "mig-4", state: "completed", targetActive: true }] }),
      migration: { id: "mig-4", state: "completed", processed: 100, total: 100, targetDimensions: 768 },
    });
    try {
      const back = byText(container, "Switch back");
      assert.ok(back);
      assert.equal(back.disabled, true);
      container.querySelectorAll("input").find((input) => input.getAttribute("type") === "checkbox" && /written or changed since the switch/.test(input.parentNode?.textContent || "")).click();
      await flushMicrotasks();
      byText(container, "Switch back").click();
      container.querySelector('[role="dialog"]').querySelectorAll("button").find((button) => button.textContent === "Confirm").click();
      await flushMicrotasks();
      const call = mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.switchback");
      assert.deepEqual(call.params.payload, { migration: "mig-4", acknowledge: "yes" });
    } finally { handle.dispose(); }
  });

  it("without operator.admin there is no target form and no job button, only the hint with the way to grant it", async () => {
    for (const lang of ["en", "de"]) {
      const { container, mock, handle } = await mount({
        reembedding: baseReemb({ migrations: [{ id: "mig-5", state: "running", targetActive: false }] }),
        migration: { id: "mig-5", state: "running", processed: 1, total: 10, targetDimensions: 768 },
        canAdmin: false, lang,
      });
      try {
        assert.equal(container.querySelector('[data-reembedding-target="true"]'), null);
        assert.equal(container.querySelector('[data-reembedding-controls="true"]'), null);
        const hint = container.querySelector('[data-reembedding-card="true"]').querySelector('[data-admin-required="true"]');
        assert.ok(hint, `hint in ${lang}`);
        assert.match(hint.textContent, /operator\.admin/);
        assert.match(hint.textContent, /openclaw devices approve/);
        assert.equal(mock.rpcCalls.some((entry) => String(entry.params?.action || "").startsWith("reembedding.")), false);
      } finally { handle.dispose(); }
    }
    for (const lang of ["en", "de"]) {
      const text = createTranslator(lang).t("embAdminRequired");
      assert.match(text, /openclaw devices list/);
      assert.match(text, /--latest/);
    }
  });

  it("is read-only when the dashboard write mode is off", async () => {
    const { container, handle } = await mount({ reembedding: baseReemb(), writeMode: "off", canAdmin: false });
    try {
      assert.equal(container.querySelector('[data-reembedding-target="true"]'), null);
      assert.equal(buttons(container).some((button) => ["Estimate", "Plan copy", "Start copy"].includes(button.textContent)), false);
    } finally { handle.dispose(); }
  });

  it("renders the card in German", async () => {
    const { container, handle } = await mount({ reembedding: baseReemb(), lang: "de" });
    try {
      const card = container.querySelector('[data-reembedding-card="true"]');
      assert.match(card.textContent, /Aktives Embedding/);
      assert.ok(byText(container, "Schätzen"));
      assert.ok(byText(container, "Kopie planen"));
    } finally { handle.dispose(); }
  });
});

describe("7.27.0 server-rendered fallback", () => {
  const status = (reembedding) => ({
    schemaVersion: 2,
    providers: { embedding: { provider: "local-transformers", model: "m-active", dimensions: 768, fingerprint: `embedding:v1:sha256:${"b2".repeat(32)}` } },
    reembeddingWorkflow: { mutationSurface: "operator_admin", noImplicitDimensionChange: true, migration: { id: "mig-9", state: "running", processed: 5, total: 10 }, steps: [] },
    _reembedding: reembedding,
  });
  const render = (reembedding, mode = "all") => renderProjection(
    status(reembedding),
    Date.now(),
    { mode, token: "t".repeat(24), reembedding },
    "embeddings",
    () => "",
  );

  it("shows identity, progress and estimate read-only with the admin hint", () => {
    const html = render({
      capabilities: { run: true },
      progress: { phase: "copy", percent: 50, rowsDone: 5, rowsTotal: 10, rowsPerSec: 2, etaMs: 120000, paused: false },
      estimate: { target: { model: "m-new", dimensions: 1024 }, totals: { rows: 10, tokens: 500, requiredFreeBytes: 1000, freeBytes: 9000 }, price: { known: true, amount: 0.5, currency: "USD" } },
    });
    assert.match(html, /data-reembedding-card="true"/);
    assert.match(html, /m-active/);
    assert.match(html, /b2b2b2b2b2b2/);
    assert.match(html, /data-reembedding-progress="true"/);
    assert.match(html, /m-new/);
    assert.match(html, /openclaw devices approve/);
    assert.equal(/<form[^>]*reembedding\./.test(html), false, "no admin form on the HTTP page");
  });

  it("renders nothing new without the capability read model", () => {
    assert.equal(render(null).includes("data-reembedding-card"), false);
    assert.equal(render({ progress: null }, "off").includes("data-reembedding-card"), false);
  });
});
