// Dashboard findings N56-H-2 and N56-H-6 to H-11: protocol, config path, filters, drafts, prices and claims without a source.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { readPluginConfigFile, resolveHostConfigPath } from "../lib/dashboard-settings.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

async function mount({ tab = "features", language = "en", change = () => {}, onAction = async () => ({ ok: true, code: "reranker_switched", message: "ok" }) } = {}) {
  const payload = buildRichMockPayload({ writeMode: "all", language });
  change(payload);
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: payload, locale: language, onAction });
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab } });
  await flushMicrotasks();
  return {
    container, handle, doc,
    sent: () => mock.rpcCalls.filter((entry) => entry.params?.action).map((entry) => entry.params),
    button: (text, node = container) => node.querySelectorAll("button").find((entry) => entry.textContent.trim() === text),
    input: (placeholder) => container.querySelectorAll("input").find((node) => node.getAttribute("placeholder") === placeholder),
    protocol: () => container.querySelectorAll("select").find((node) => node.querySelectorAll("option").some((entry) => entry.textContent === "tei")),
    kpi: (label) => container.querySelectorAll("article").find((node) => /pb-kpi/.test(node.className) && node.textContent.startsWith(label)),
  };
}
const type = (node, value) => { node.value = value; node.dispatchEvent({ type: "input", target: node }); };
const choiceRow = (page, pattern) => page.container.querySelectorAll("li").find((node) => /pb-choice-item/.test(node.className) && pattern.test(node.textContent));

test("N56-H-2: the stored protocol stays unless one is chosen, and N56-H-8: a draft serves one switch", async () => {
  for (const [language, unchanged] of [["en", /unchanged/], ["de", /unverändert/]]) {
    const page = await mount({ language });
    try {
      const remote = () => choiceRow(page, /reranker\.baseUrl/).querySelectorAll("button")[0].click();
      assert.equal(page.protocol().value, "");
      assert.match(page.protocol().querySelectorAll("option")[0].textContent, unchanged);
      type(page.input("https://rerank.example.com/v1/rerank"), "https://own.example/v1");
      remote();
      await flushMicrotasks();
      assert.deepEqual(page.sent().at(-1), { action: "reranker.set", payload: { choice: "remote", baseUrl: "https://own.example/v1" } });

      page.protocol().value = "tei";
      page.protocol().dispatchEvent({ type: "change", target: page.protocol() });
      type(page.input("reranker-model-id"), "my-model");
      remote();
      await flushMicrotasks();
      assert.deepEqual(page.sent().at(-1).payload, { choice: "remote", protocol: "tei", model: "my-model" }, "the address of the first switch is gone");
      choiceRow(page, /COHERE_API_KEY/).querySelectorAll("button")[0].click();
      await flushMicrotasks();
      assert.deepEqual(page.sent().at(-1).payload, { choice: "cohere" }, "the model of the own endpoint does not follow to Cohere");
    } finally { page.handle.dispose(); }
  }
});

test("N56-H-8: a refused switch keeps what was typed", async () => {
  const page = await mount({ onAction: async () => ({ ok: false, code: "denied_value", message: "no" }) });
  try {
    type(page.input("reranker-model-id"), "my-model");
    choiceRow(page, /COHERE_API_KEY/).querySelectorAll("button")[0].click();
    await flushMicrotasks();
    assert.equal(page.input("reranker-model-id").value, "my-model");
  } finally { page.handle.dispose(); }
});

test("N56-H-6: the page reads the config file the host reads", () => {
  const home = resolve("/home/u");
  const at = (env) => resolveHostConfigPath(env, home);
  assert.equal(at({ OPENCLAW_CONFIG_PATH: "~/conf.json" }), join(home, "conf.json"));
  assert.equal(at({ OPENCLAW_STATE_DIR: "~/state" }), join(home, "state", "openclaw.json"));
  assert.equal(at({ OPENCLAW_PROFILE: "dev" }), join(home, ".openclaw-dev", "openclaw.json"));
  assert.equal(at({ OPENCLAW_PROFILE: "default" }), join(home, ".openclaw", "openclaw.json"));
  assert.equal(at({}), join(home, ".openclaw", "openclaw.json"));
  // OPENCLAW_HOME is a home directory for the host; the scripts also name the state directory itself.
  const other = makeTempDir("p1b-r56h-");
  mkdirSync(join(other, ".openclaw"));
  assert.equal(at({ OPENCLAW_HOME: other }), join(other, "openclaw.json"));
  writeFileSync(join(other, ".openclaw", "openclaw.json"), "{}");
  assert.equal(at({ OPENCLAW_HOME: other }), join(other, ".openclaw", "openclaw.json"));
});

test("N56-H-11: a config file with comments is compared, not reported as unreadable", () => {
  const file = join(makeTempDir("p1b-r56h-"), "openclaw.json");
  writeFileSync(file, '{ // by hand\n "plugins": { "entries": { "memory-lancedb-namespaced": { "config": { "autoRecall": false, } } } } }');
  const read = readPluginConfigFile({ path: file });
  assert.equal(read.status, "ok");
  assert.equal(read.config.autoRecall, false);
});

test("N56-H-6: without the config file no page claims to be in sync", async () => {
  for (const [status, banner] of [["missing", /was not found/], ["unreadable", /could not be read/]]) {
    const page = await mount({ tab: "overview", change: (payload) => { payload.status.pending = { status, ids: [], savedAt: null }; } });
    try {
      assert.match(page.container.querySelector(`[data-pending-status="${status}"]`).textContent, banner);
      const kpi = page.kpi("Pending Reloads").textContent;
      assert.match(kpi, /Unknown/);
      assert.doesNotMatch(kpi, /In sync/);
    } finally { page.handle.dispose(); }
    const html = renderProjection({ schemaVersion: 2, pending: { status, ids: [] } }, 0);
    assert.doesNotMatch(html, /In sync|Running matches saved/);
    assert.match(html, status === "missing" ? /No openclaw\.json was found/ : /could not be read/);
  }
  const fine = await mount({ tab: "overview", change: (payload) => { payload.status.pending = { status: "ok", ids: [], savedAt: null }; } });
  try {
    assert.equal(fine.container.querySelector("[data-pending-status]"), null);
    assert.match(fine.kpi("Pending Reloads").textContent, /In sync/);
  } finally { fine.handle.dispose(); }
  assert.match(renderProjection({ schemaVersion: 2, pending: { status: "ok", ids: [] } }, 0), /In sync/);
});

test("N56-H-10: an unreadable gateway log is not reported as all clear", async () => {
  const gateway = { state: "unavailable", attempted: true, readable: false, signals: [] };
  const page = await mount({ tab: "overview", change: (payload) => { payload.status.healthWatch.gateway = gateway; } });
  try {
    assert.match(page.kpi("24h Signals").textContent, /gateway log unreadable/);
    assert.doesNotMatch(page.kpi("24h Signals").textContent, /all clear/);
  } finally { page.handle.dispose(); }
  const strip = (value) => /<span>24h Watch<\/span>[\s\S]*?class="kpi-sub">[^<]*</.exec(renderProjection({ schemaVersion: 2, healthWatch: { gateway: value } }, 0))[0];
  assert.match(strip(gateway), /Gateway log unreadable/);
  assert.doesNotMatch(strip(gateway), />Clear</);
  assert.match(strip({ ...gateway, state: "ready", readable: true }), />Clear</);
  // Switched off is a choice, not a failure.
  assert.match(strip({ ...gateway, attempted: false }), />Clear</);
});

test("N56-H-7: a jump to a card shows it although a filter is left from before", async () => {
  const page = await mount({ change: (payload) => { payload.status.featureCards.forEach((card) => { card.effective = true; card.configured = true; }); } });
  try {
    page.button("Blocked").click();
    await flushMicrotasks();
    assert.equal(choiceRow(page, /COHERE_API_KEY/), undefined, "the filter hides the card");
    page.container.querySelectorAll("button").find((node) => /Overview/.test(node.textContent)).click();
    await flushMicrotasks();
    page.button("Switch").click();
    await flushMicrotasks();
    assert.ok(choiceRow(page, /COHERE_API_KEY/), "the reranker card is on the page");
  } finally { page.handle.dispose(); }
});

test("N56-H-9: the start dialog names no price that was estimated for another target", async () => {
  const body = async (model) => {
    const page = await mount({
      tab: "embeddings",
      change: (payload) => {
        const target = { provider: "openai", model: "text-embedding-3-large", dimensions: 1024 };
        payload.status.reembeddingWorkflow = { ...payload.status.reembeddingWorkflow, migration: { id: "m1", state: "planned", targetDimensions: 1024 } };
        payload.controlUi.reembedding = {
          capabilities: { estimate: true, run: true, cleanup: true }, space: "text", targets: [], active: false, progress: null,
          migrations: [{ id: "m1", state: "planned", target }],
          estimate: { target: { ...target, model }, totals: { rows: 1 }, price: { known: true, amount: 4.5, currency: "USD" } },
        };
      },
    });
    try {
      page.button("Start copy").click();
      return page.container.querySelector('[role="dialog"]').textContent;
    } finally { page.handle.dispose(); }
  };
  assert.match(await body("text-embedding-3-large"), /USD 4\.5/);
  assert.doesNotMatch(await body("text-embedding-3-small"), /4\.5/);
});

test("a value with a dollar sign appears in a text as it is", () => {
  const { t } = createTranslator("en");
  assert.equal(t("kpiLogUnknown", { n: "$& $$ $'" }), "LLM $& $$ $' · gateway log unreadable");
});

test("N56-H-12: sorted by another column, the switch of the partition table claims no order and leads back", async () => {
  const page = await mount({ tab: "overview" });
  try {
    const checked = () => page.container.querySelectorAll("button").filter((node) => node.getAttribute("role") === "radio" && /^Sort by/.test(node.textContent))
      .map((node) => node.getAttribute("aria-checked"));
    assert.deepEqual(checked(), ["true", "false"]);
    page.container.querySelector('[data-sort-col="storage"]').click();
    assert.deepEqual(checked(), ["false", "false"]);
    page.button("Sort by cards").click();
    assert.deepEqual(checked(), ["true", "false"]);
  } finally { page.handle.dispose(); }
});

test("N56-H-12: a second click on Copy does not leave the button at Copied", async (context) => {
  const page = await mount({ tab: "workspaces" });
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const button = page.button("Copy");
    button.click();
    await Promise.resolve().then(() => {});
    button.click();
    await Promise.resolve().then(() => {});
    assert.equal(button.textContent, "Copied!");
    context.mock.timers.tick(2_000);
    assert.equal(button.textContent, "Copy");
  } finally { page.handle.dispose(); }
});
