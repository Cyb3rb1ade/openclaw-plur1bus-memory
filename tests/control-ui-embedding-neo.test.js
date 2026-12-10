/**
 * tests/control-ui-embedding-neo.test.js — 7.27.0 dashboard: Neo vector step, catch-up and cleanup
 * in the Embedding card (backend actions, read model, native card, SSR fallback). Everything is injected.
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
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { RPC_RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { ADMIN_CONTROL_ACTIONS, mountPlur1busApp, isLiveActivityActive } from "../dist/control-ui/jev-key/app.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

const NEW_ACTIONS = ["reembedding.neorun", "reembedding.neopause", "reembedding.neoskip", "reembedding.catchup", "reembedding.cleanup"];
const form = (pairs) => new URLSearchParams(pairs);

function makeDeps(overrides = {}) {
  const calls = [];
  const confirmations = createConfirmationStore();
  const deps = {
    logger: { info() {}, warn() {} },
    audit: () => true,
    confirmations,
    startNeoReembedding: async (request) => { calls.push(["neoStart", request]); },
    pauseNeoReembedding: async (request) => { calls.push(["neoPause", request]); },
    skipNeoReembedding: async (request) => { calls.push(["neoSkip", request]); },
    catchUpReembedding: async (request) => { calls.push(["catchUp", request]); },
    cleanupReembedding: async (request) => { calls.push(["cleanup", request]); return { dryRun: !request.apply, candidates: [], kept: [], removed: [], failed: [] }; },
    reissueReembeddingToken: async (request) => { calls.push(["reissue", request]); return { id: request.id, token: "tok-new" }; },
    ...overrides,
  };
  return { deps, calls };
}
const admin = (action, pairs, deps) => applyControlUiWriteAction({ action, form: form(pairs), mode: "all", access: "admin", deps });

describe("7.27.0 Neo, catch-up and cleanup actions (backend)", () => {
  it("lists every action as admin tier, in the server and in the SPA", () => {
    for (const action of NEW_ACTIONS) {
      assert.ok(REEMBEDDING_ACTIONS.includes(action), action);
      assert.equal(controlActionTier(action, form({})), "admin");
      assert.ok(ADMIN_CONTROL_ACTIONS.has(action), action);
    }
  });

  it("refuses them for the write tier and in the reranker-only mode", async () => {
    const { deps, calls } = makeDeps();
    for (const action of NEW_ACTIONS) {
      assert.deepEqual(await applyControlUiWriteAction({ action, form: form({ migration: "m1", apply: "yes", acknowledge: "yes" }), mode: "all", access: "write", deps }), { ok: false, code: "denied_action" });
      assert.deepEqual(await applyControlUiWriteAction({ action, form: form({ migration: "m1" }), mode: "reranker", access: "admin", deps }), { ok: false, code: "denied_mode" });
    }
    assert.equal(calls.length, 0);
  });

  it("answers denied_action without the capability", async () => {
    const { deps } = makeDeps({ startNeoReembedding: undefined, pauseNeoReembedding: undefined, skipNeoReembedding: undefined, catchUpReembedding: undefined, cleanupReembedding: undefined });
    for (const action of NEW_ACTIONS) {
      assert.deepEqual(await admin(action, { migration: "m1", acknowledge: "yes" }, deps), { ok: false, code: "denied_action" }, action);
    }
  });

  it("starts the Neo step with the remembered token or a re-issued one", async () => {
    const { deps, calls } = makeDeps();
    deps.confirmations.remember("m1", "tok-kept");
    assert.deepEqual(await admin("reembedding.neorun", { migration: "m1" }, deps), { ok: true, code: "reembedding_neo_started" });
    assert.deepEqual(calls[0], ["neoStart", { id: "m1", token: "tok-kept" }]);
    assert.deepEqual(await admin("reembedding.neorun", { migration: "m2" }, deps), { ok: true, code: "reembedding_neo_started" });
    assert.deepEqual(calls.at(-1), ["neoStart", { id: "m2", token: "tok-new" }]);
    assert.deepEqual(await admin("reembedding.neorun", {}, deps), { ok: false, code: "denied_value" });
    const none = makeDeps({ reissueReembeddingToken: undefined }).deps;
    assert.deepEqual(await admin("reembedding.neorun", { migration: "m1" }, none), { ok: false, code: "denied_token" });
  });

  it("pauses without a token and skips only with the confirmation", async () => {
    const { deps, calls } = makeDeps();
    assert.deepEqual(await admin("reembedding.neopause", { migration: "m1" }, deps), { ok: true, code: "reembedding_neo_paused" });
    assert.deepEqual(await admin("reembedding.neoskip", { migration: "m1" }, deps), { ok: false, code: "denied_confirm" });
    assert.equal(calls.some((call) => call[0] === "neoSkip"), false);
    assert.deepEqual(await admin("reembedding.neoskip", { migration: "m1", acknowledge: "yes" }, deps), { ok: true, code: "reembedding_neo_skipped" });
    assert.deepEqual(calls.at(-1), ["neoSkip", { id: "m1" }]);
  });

  it("maps Neo and catch-up state refusals to denied_state", async () => {
    for (const [action, dep, code] of [
      ["reembedding.neorun", "startNeoReembedding", "neo_sidecar_busy"],
      ["reembedding.neoskip", "skipNeoReembedding", "neo_sidecar_adopted"],
      ["reembedding.catchup", "catchUpReembedding", "catchup_not_allowed"],
    ]) {
      const { deps } = makeDeps({ [dep]: async () => { throw Object.assign(new Error("x"), { code }); } });
      deps.confirmations.remember("m1", "tok");
      assert.deepEqual(await admin(action, { migration: "m1", acknowledge: "yes" }, deps), { ok: false, code: "denied_state" }, action);
    }
  });

  it("catches up with a token", async () => {
    const { deps, calls } = makeDeps();
    deps.confirmations.remember("m1", "tok-kept");
    assert.deepEqual(await admin("reembedding.catchup", { migration: "m1" }, deps), { ok: true, code: "reembedding_catchup_started" });
    assert.deepEqual(calls[0], ["catchUp", { id: "m1", token: "tok-kept" }]);
    assert.deepEqual(await admin("reembedding.catchup", {}, deps), { ok: false, code: "denied_value" });
  });

  it("cleans up as a dry run by default and deletes only with apply and confirmation", async () => {
    const { deps, calls } = makeDeps();
    assert.deepEqual(await admin("reembedding.cleanup", {}, deps), { ok: true, code: "reembedding_cleanup_dry" });
    assert.deepEqual(calls[0], ["cleanup", { graceDays: 14, apply: false }]);
    assert.deepEqual(await admin("reembedding.cleanup", { grace_days: "30" }, deps), { ok: true, code: "reembedding_cleanup_dry" });
    assert.deepEqual(calls[1], ["cleanup", { graceDays: 30, apply: false }]);
    assert.deepEqual(await admin("reembedding.cleanup", { apply: "yes" }, deps), { ok: false, code: "denied_confirm" });
    assert.equal(calls.length, 2);
    assert.deepEqual(await admin("reembedding.cleanup", { apply: "yes", acknowledge: "yes", grace_days: "0" }, deps), { ok: true, code: "reembedding_cleanup_applied" });
    assert.deepEqual(calls[2], ["cleanup", { graceDays: 0, apply: true }]);
    for (const bad of ["-1", "abc", "99999", "1.5"]) {
      assert.deepEqual(await admin("reembedding.cleanup", { grace_days: bad }, deps), { ok: false, code: "denied_value" }, bad);
    }
    assert.equal(calls.length, 3);
  });

  it("has English and German texts for every new result code", () => {
    for (const code of ["denied_confirm", "reembedding_neo_started", "reembedding_neo_paused", "reembedding_neo_skipped", "reembedding_catchup_started", "reembedding_cleanup_dry", "reembedding_cleanup_applied"]) {
      assert.ok(RPC_RESULTS_DE[code], `German text for ${code}`);
    }
    for (const lang of ["en", "de"]) {
      const { t } = createTranslator(lang);
      for (const key of ["reeNeoTitle", "reeNeoRunBtn", "reeNeoSkipBtn", "reeNeoPauseBtn", "reeCleanupTitle", "reeCleanupDryBtn", "reeCleanupApplyBtn", "reeCatchUpBtn", "reeConfirmNeoSkipBody"]) {
        assert.notEqual(t(key), key, `${lang} ${key}`);
      }
    }
  });
});

describe("7.27.0 Neo, catch-up and cleanup read model", () => {
  const neoStatus = {
    id: "m1", state: "running", active: true, adopted: false, revertIncomplete: false, rowsDone: 5, rowsTotal: 20, percent: 25,
    rowsPerSec: 2, etaMs: 7500, error: null, secret: "x",
    workspaces: { main: { total: 20, done: 5, behavior: 3, turn: 2, stale: 1, missing: 0, missingIds: ["a"] } },
    unmigratedVectors: { main: 4 },
  };

  it("reports the capabilities and stays null without any capability", () => {
    assert.equal(describeReembeddingForDashboard({ stateStore: { list: () => [] } }), null);
    const view = describeReembeddingForDashboard({
      driver: { start() {}, catchUp() {} }, lifecycle: { cleanup() {} }, neoSidecar: { start() {}, status: () => null }, stateStore: { list: () => [] },
    });
    assert.equal(view.capabilities.neo, true);
    assert.equal(view.capabilities.catchup, true);
    assert.equal(view.capabilities.cleanup, true);
    assert.equal(view.neo, null);
    assert.equal(view.cleanup, null);
  });

  it("trims the Neo status and the cleanup report without secrets", () => {
    const view = describeReembeddingForDashboard({
      migrationId: "m1", driver: { start() {} }, neoSidecar: { start() {}, status: (id) => (id === "m1" ? neoStatus : null) }, stateStore: { list: () => [] },
      lastCleanup: { at: 1, result: { graceDays: 14, dryRun: true, candidates: [{ generation: "g1", bytes: 10, ageDays: 20, migrations: ["x"], path: "/secret" }], kept: [{ generation: "g2", reason: "active" }, { generation: "g3", reason: "grace" }], removed: [], failed: [] } },
    });
    assert.equal(view.neo.state, "running");
    assert.equal(view.neo.active, true);
    assert.equal("secret" in view.neo, false);
    assert.deepEqual(view.neo.workspaces, [{ name: "main", total: 20, done: 5, behavior: 3, turn: 2, stale: 1, missing: 0, unmigrated: 4 }]);
    assert.equal(view.cleanup.dryRun, true);
    assert.equal(view.cleanup.candidateCount, 1);
    assert.deepEqual(view.cleanup.candidates, [{ generation: "g1", bytes: 10, ageDays: 20 }]);
    assert.deepEqual(view.cleanup.kept, { active: 1, grace: 1 });
    assert.equal(JSON.stringify(view).includes("/secret"), false);
  });

  it("counts a running Neo job as live activity", () => {
    assert.equal(isLiveActivityActive({}, { reembedding: { neo: { active: true } } }), true);
    assert.equal(isLiveActivityActive({}, { reembedding: { neo: { active: false } } }), false);
  });
});

describe("7.27.0 native card: Neo step, catch-up and cleanup", () => {
  const baseReemb = (extra = {}) => ({
    capabilities: { estimate: true, run: true, pause: true, cancel: true, discard: true, switchback: true, neo: true, catchup: true, cleanup: true },
    space: "text", targets: [], estimate: null, active: false, progress: null, migrations: [], neo: null, cleanup: null, ...extra,
  });
  async function mount({ reembedding, migration, canAdmin = true, lang = "en" }) {
    const payload = buildRichMockPayload({ writeMode: "all", migration, language: lang });
    payload.controlUi.reembedding = reembedding;
    const mock = createMockHost({ canWrite: true, canAdmin, statusPayload: payload, locale: lang });
    const { doc } = createFakeDom();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const handle = mountPlur1busApp(container, { host: mock.host, props: { tab: "embeddings" } });
    await flushMicrotasks();
    return { container, mock, handle };
  }
  const byText = (container, text) => container.querySelectorAll("button").find((button) => button.textContent === text);
  const confirm = async (container) => {
    container.querySelector('[role="dialog"]').querySelectorAll("button").find((button) => button.textContent === "Confirm").click();
    await flushMicrotasks();
  };
  const readyMigration = { id: "mig-n", state: "ready_to_switch", processed: 10, total: 10, targetDimensions: 768 };
  const neoPending = { state: "pending", active: false, adopted: false, rowsDone: 0, rowsTotal: 0, percent: 0, workspaces: [] };

  it("starts the Neo step only after a confirmation", async () => {
    const { container, mock, handle } = await mount({ reembedding: baseReemb({ neo: neoPending }), migration: readyMigration });
    try {
      assert.ok(container.querySelector('[data-reembedding-neo="true"]'));
      byText(container, "Re-embed Neo vectors").click();
      await flushMicrotasks();
      assert.equal(mock.rpcCalls.some((entry) => entry.params?.action === "reembedding.neorun"), false);
      await confirm(container);
      const call = mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.neorun");
      assert.deepEqual(call.params.payload, { migration: "mig-n" });
    } finally { handle.dispose(); }
  });

  it("skips only after the dialog and sends the acknowledgement", async () => {
    const { container, mock, handle } = await mount({ reembedding: baseReemb({ neo: neoPending }), migration: readyMigration });
    try {
      byText(container, "Skip Neo vectors").click();
      await flushMicrotasks();
      assert.equal(mock.rpcCalls.some((entry) => entry.params?.action === "reembedding.neoskip"), false);
      await confirm(container);
      const call = mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.neoskip");
      assert.deepEqual(call.params.payload, { migration: "mig-n", acknowledge: "yes" });
    } finally { handle.dispose(); }
  });

  it("shows progress and a pause button while the Neo job runs, and no start or skip", async () => {
    const neo = { state: "running", active: true, adopted: false, rowsDone: 5, rowsTotal: 20, percent: 25, rowsPerSec: 2, etaMs: 7500, workspaces: [{ name: "main", total: 20, done: 5, behavior: 3, turn: 2, stale: 1, missing: 0 }] };
    const { container, mock, handle } = await mount({ reembedding: baseReemb({ neo }), migration: readyMigration });
    try {
      assert.match(container.querySelector('[data-reembedding-neo="true"]').textContent, /5 \/ 20/);
      assert.match(container.querySelector('[data-reembedding-neo="true"]').textContent, /main: 5 of 20/);
      assert.equal(byText(container, "Skip Neo vectors"), undefined);
      byText(container, "Pause Neo").click();
      await flushMicrotasks();
      assert.ok(mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.neopause"));
    } finally { handle.dispose(); }
  });

  it("offers catch-up for a ready migration, behind a confirmation", async () => {
    const { container, mock, handle } = await mount({ reembedding: baseReemb(), migration: readyMigration });
    try {
      byText(container, "Catch up").click();
      await flushMicrotasks();
      assert.equal(mock.rpcCalls.some((entry) => entry.params?.action === "reembedding.catchup"), false);
      await confirm(container);
      assert.deepEqual(mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.catchup").params.payload, { migration: "mig-n" });
    } finally { handle.dispose(); }
    const running = await mount({ reembedding: baseReemb(), migration: { ...readyMigration, state: "running" } });
    try { assert.equal(byText(running.container, "Catch up"), undefined); } finally { running.handle.dispose(); }
  });

  it("runs a cleanup dry run directly and offers the delete only after a dry run with candidates, behind a confirmation", async () => {
    const { container, mock, handle } = await mount({ reembedding: baseReemb(), migration: null });
    try {
      assert.equal(byText(container, "Delete").disabled, true);
      byText(container, "Dry run").click();
      await flushMicrotasks();
      assert.deepEqual(mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.cleanup").params.payload, { grace_days: "14" });
    } finally { handle.dispose(); }
    const report = { at: 1, dryRun: true, graceDays: 14, candidates: [{ generation: "gen-old", bytes: 2048, ageDays: 30 }], candidateCount: 1, removed: [], removedCount: 0, failed: [], kept: { active: 1 } };
    const second = await mount({ reembedding: baseReemb({ cleanup: report }), migration: null });
    try {
      assert.match(second.container.querySelector('[data-reembedding-cleanup-report="true"]').textContent, /gen-old/);
      assert.equal(byText(second.container, "Delete").disabled, false);
      byText(second.container, "Delete").click();
      await flushMicrotasks();
      assert.equal(second.mock.rpcCalls.some((entry) => entry.params?.action === "reembedding.cleanup"), false);
      await confirm(second.container);
      assert.deepEqual(second.mock.rpcCalls.find((entry) => entry.params?.action === "reembedding.cleanup").params.payload, { grace_days: "14", apply: "yes", acknowledge: "yes" });
    } finally { second.handle.dispose(); }
  });

  it("shows no admin button without operator.admin, but still the Neo status", async () => {
    const { container, handle } = await mount({ reembedding: baseReemb({ neo: neoPending }), migration: readyMigration, canAdmin: false });
    try {
      assert.ok(container.querySelector('[data-reembedding-neo="true"]'));
      for (const text of ["Re-embed Neo vectors", "Skip Neo vectors", "Catch up", "Dry run", "Delete"]) assert.equal(byText(container, text), undefined, text);
    } finally { handle.dispose(); }
  });

  it("renders in German", async () => {
    const { container, handle } = await mount({ reembedding: baseReemb({ neo: neoPending }), migration: readyMigration, lang: "de" });
    try {
      assert.ok(byText(container, "Neo-Vektoren neu einbetten"));
      assert.ok(byText(container, "Neo-Vektoren überspringen"));
      assert.ok(byText(container, "Nachziehen"));
      assert.ok(byText(container, "Trockenlauf"));
    } finally { handle.dispose(); }
  });
});

describe("7.27.0 server-rendered fallback stays read-only", () => {
  it("shows the Neo state and the last cleanup without any form", () => {
    const html = renderProjection(
      { schemaVersion: 2, providers: { embedding: { provider: "p", model: "m", dimensions: 8, fingerprint: `embedding:v1:sha256:${"b2".repeat(32)}` } }, reembeddingWorkflow: { migration: { id: "m1", state: "running" }, steps: [] } },
      Date.now(),
      { mode: "all", token: "t".repeat(24), reembedding: { capabilities: { neo: true }, neo: { state: "running", rowsDone: 5, rowsTotal: 20, percent: 25, adopted: false }, cleanup: { dryRun: true, candidateCount: 2, removedCount: 0 } } },
      "embeddings",
      () => "",
    );
    assert.match(html, /data-reembedding-neo="true"/);
    assert.match(html, /5 of 20/);
    assert.match(html, /data-reembedding-cleanup="true"/);
    assert.equal(/<form[^>]*reembedding\.(neo|catchup|cleanup)/.test(html), false);
  });
});
