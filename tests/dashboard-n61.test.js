/** Dashboard findings N61-H-6 to N61-H-12: unknown KPI samples, buttons waiting for a text field, the backfill bar, German labels, cancelled migrations. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { renderSparkline, renderSupersessionChart } from "../dist/control-ui/jev-key/charts.js";
import { createTranslator, statusLabel } from "../dist/control-ui/jev-key/i18n.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { renderSsrSupersessionChartSvg } from "../lib/setup/control-ui/charts.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

async function mount(tab, { payload = buildRichMockPayload({ writeMode: "all", language: "de" }), answer = null } = {}) {
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: () => payload, locale: "de" });
  const base = mock.host.request.bind(mock.host);
  mock.host.request = async (method, params) => answer?.(method, params) ?? base(method, params);
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab } });
  await flushMicrotasks();
  return { container, doc, handle, payload };
}

test("N61-H-6: a KPI value that is not known yet adds no zero to the trend line", async () => {
  const { doc } = createFakeDom();
  const samples = (values) => renderSparkline(doc, { values }).getAttribute("data-sparkline-samples");
  assert.equal(samples([null, 5, undefined, 7]), "2");
  assert.equal(samples([0, 5]), "2", "a measured zero stays");

  const payload = buildRichMockPayload({ writeMode: "all", language: "de" });
  const status = payload.status ?? payload;
  const { byAgent } = status.memoryHealth.cards;
  status.memoryHealth.cards.byAgent = [];
  status.pending = { status: "unreadable", ids: [], count: 0, savedAt: null };
  const { container, handle } = await mount("overview", { payload });
  try {
    const counts = () => container.querySelectorAll("[data-sparkline-samples]").map((node) => node.getAttribute("data-sparkline-samples"));
    assert.deepEqual(counts(), ["0", "1", "0", "1"], "cards and pending changes are unknown, features and signals are known");
    status.memoryHealth.cards.byAgent = byAgent;
    status.pending = { status: "ok", ids: [], count: 0, savedAt: null };
    container.querySelectorAll("button").find((button) => button.textContent === createTranslator("de").t("refresh")).click();
    await flushMicrotasks();
    assert.deepEqual(counts(), ["1", "2", "1", "2"]);
  } finally { handle.dispose(); }
});

test("N61-H-7: a button that waits for a text field opens while the field is being filled", async () => {
  const media = {
    ok: true, configured: true, enabled: true, restartRequired: false,
    config: { modalities: { image: true }, capture: { mode: "shadow", chatKinds: {} }, recall: { mode: "off" }, describe: {}, storage: {}, limits: {} },
    worker: { counters: {} }, shadow: {}, queued: {}, ffmpeg: { enabled: true, available: true },
    instance: { uses: {}, slots: [], endpoints: [{ id: "gpu1", host: "gpu1.example:8443", media: { description: { enabled: true, egress: { acknowledged: true } } } }] },
  };
  const { container, doc, handle } = await mount("embeddings", {
    answer: (method) => (method === "plur1bus.media.status" ? media : method === "plur1bus.instance.status" ? { configured: false } : null),
  });
  try {
    for (const [name, key] of [["model:gpu1:description", "model-gpu1-description"], ["ffmpegPath", "ffmpeg-on"]]) {
      const field = () => container.querySelectorAll("input").find((node) => node.getAttribute("data-media-field") === name);
      const button = () => container.querySelector(`[data-media-action="${key}"]`);
      const type = (value) => { field().value = value; field().focus(); field().dispatchEvent({ type: "input", target: { value } }); };
      assert.equal(button().disabled, true, key);
      type("/a");
      assert.equal(button().disabled, false, `${key} after typing`);
      assert.equal(field().value, "/a");
      assert.equal(doc.activeElement, field(), "the field keeps the focus");
      const same = field();
      type("/ab");
      assert.equal(field(), same, "further typing redraws nothing");
      type(" ");
      assert.equal(button().disabled, true, `${key} after clearing`);
    }
  } finally { handle.dispose(); }
});

test("N61-H-8: the backfill bar claims no progress it cannot know", () => {
  // `eligibleRows` counts eligible rows among the checked ones, so checked / eligible is never below 100 %.
  const summary = (backfill) => ({ byAgent: [{ agentId: "main", recalls: 4, avgMs: 10, maxMs: 20, timeouts: 0, timeoutRate: 0, backfill: { enabled: true, callsToday: 3, ...backfill } }] });
  const running = summary({ checkedRows: 1250, eligibleRows: 40, done: false });
  const done = summary({ checkedRows: 7, eligibleRows: 0, done: true });
  const ssr = (value) => renderSsrSupersessionChartSvg(value);
  assert.match(ssr(running), /Backfill 1,250 checked</);
  assert.doesNotMatch(ssr(running), /fill="var\(--ok\)"/);
  assert.match(ssr(done), /Backfill done</);
  assert.match(ssr(done), /fill="var\(--ok\)"/);

  const { doc } = createFakeDom();
  const app = (value) => renderSupersessionChart(doc, { supersessionRecall: value, t: createTranslator("de").t, lang: "de" });
  assert.match(app(running).textContent, /Backfill 1\.250 geprüft \(3\/d\)/);
  assert.equal(app(running).querySelector("[data-backfill-done]"), null);
  assert.match(app(done).textContent, /Backfill fertig \(3\/d\)/);
  assert.ok(app(done).querySelector("[data-backfill-done]"));
});

test("N61-H-9: the German app has no English chart details and field names", async () => {
  const { doc } = createFakeDom();
  const chart = renderSupersessionChart(doc, {
    supersessionRecall: { byAgent: [{ agentId: "main", recalls: 4, avgMs: 10, maxMs: 20, timeouts: 1, timeoutRate: 0.25 }] }, t: createTranslator("de").t, lang: "de",
  });
  chart.querySelector("[data-supersession-bar]").dispatchEvent({ type: "focus" });
  assert.match(chart.textContent, /main: Ø 10\.0 ms · Max 20 ms · Timeouts 25\.0%/);
  for (const tab of ["overview", "features", "models", "embeddings"]) {
    const { container, handle } = await mount(tab);
    try {
      const labels = [];
      const walk = (node) => {
        const label = node.getAttribute?.("aria-label");
        if (label) labels.push(label);
        for (const child of node.childNodes ?? []) walk(child);
      };
      walk(container);
      assert.ok(labels.length > 5, tab);
      assert.deepEqual(labels.filter((label) => /\b(?:for|by|views|navigation|categories|dimensions|samples|Sort|Language)\b/.test(label)), [], tab);
    } finally { handle.dispose(); }
  }
});

test("N61-H-11: a migration the operator cancelled is not shown as a failure", () => {
  const workflow = (state, failureCode) => {
    const { reembeddingWorkflow: { migration, steps } } = buildControlPlaneProjection({ migration: { id: "mig-1", state, failureCode } });
    return { failureCode: migration.failureCode, steps: steps.map((step) => step.state) };
  };
  const planned = ["complete", "complete", "complete"];
  assert.deepEqual(workflow("cancelled", "cancelled"), { failureCode: null, steps: [...planned, "cancelled", "pending", "pending", "pending"] });
  assert.deepEqual(workflow("failed", "probe_mismatch"), { failureCode: "probe_mismatch", steps: [...planned, "failed", "pending", "pending", "pending"] });
});

test("N61-H-12: the German app names every state of a migration in German", () => {
  for (const state of ["planned", "confirmed", "running", "validating", "ready_to_switch", "switching", "completed", "failed",
    "rollback_planned", "rolling_back", "rolled_back", "cancelled", "attention", "starting", "restarting"]) {
    assert.notEqual(statusLabel(state, "de"), statusLabel(state, "en"), state);
    assert.doesNotMatch(statusLabel(state, "de"), /_/, state);
  }
  assert.equal(statusLabel("ready_to_switch", "en"), "ready to switch");
});
