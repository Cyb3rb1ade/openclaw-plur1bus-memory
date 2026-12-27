// Findings N59-H-13 to N59-H-18: jumps, switches and Enter on the gateway page, limits, unknown counts, the own decision server.
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { createReminderDecisionController } from "../adapter/openclaw/register-local-decision.js";
import { mountPlur1busApp } from "../dist/control-ui/jev-key/app.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { renderSubmitScript } from "../lib/setup/control-ui/client-script.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

const settle = () => new Promise((done) => setImmediate(done));

/** The gateway page's own script over a small page: `build` receives the element factory and the body. */
function runPage(build, { fetch = async () => {} } = {}) {
  const { doc } = createFakeDom();
  const make = (tag, attrs = {}, children = []) => {
    const node = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
    for (const child of children) node.appendChild(typeof child === "string" ? doc.createTextNode(child) : child);
    node.closest = (selector) => {
      for (let at = node; at; at = at.parentNode) if (at._matchesSimple?.(selector)) return at;
      return null;
    };
    node.insertBefore = (child) => node.appendChild(child);
    return node;
  };
  const sent = [];
  build(make, doc.body);
  const source = renderSubmitScript({ mode: "all", nonce: "n1" }).match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  const window = { innerWidth: 1440, scrollY: 0, location: { origin: "http://127.0.0.1", search: "", hash: "", replace() {} }, addEventListener() {} };
  runInNewContext(source, {
    document: doc, window, URLSearchParams, Date, console: { warn() {} },
    FormData: class { *[Symbol.iterator]() {} },
    fetch: async (...args) => { sent.push(args); return fetch(); },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
  });
  return { doc, sent };
}

function featurePage() {
  return runPage((make, body) => {
    const chip = (kind, id, active) => make("button", { [`data-feature-${kind}`]: id, class: active ? "chip is-active" : "chip" }, [id]);
    body.appendChild(make("div", { "data-feature-toolbar": "" }, [
      chip("cat", "all", true), chip("cat", "core"), chip("state", "all", true), chip("state", "off"), chip("state", "enabled"),
      make("input", { "data-feature-search": "" }),
    ]));
    body.appendChild(make("li", { class: "feature-card", id: "feature-card-recall", "data-category": "recall", "data-state": "enabled", "data-search": "recall" },
      [make("h3", {}, ["Recall"])]));
    body.appendChild(make("a", { class: "pipe-chip", id: "node", "data-jump-tab": "features", "data-jump-card": "recall" }));
    body.appendChild(make("a", { id: "donut", "data-jump-feature-state": "enabled" }));
    body.appendChild(make("div", { id: "plur1bus-cmdk" }, [make("input", { id: "plur1bus-cmdk-input" }), make("ul", { id: "plur1bus-cmdk-list" })]));
    body.appendChild(make("button", { id: "plur1bus-cmdk-open" }));
  });
}

test("N59-H-13: every jump to a feature card shows the card although a search or filter hides it", () => {
  const ways = {
    pipeline: (doc) => doc.getElementById("node").click(),
    donut: (doc) => doc.getElementById("donut").click(),
    palette: (doc) => {
      doc.getElementById("plur1bus-cmdk-open").click();
      doc.getElementById("plur1bus-cmdk-list").querySelectorAll("button")[0].click();
    },
  };
  for (const [way, jump] of Object.entries(ways)) {
    const { doc } = featurePage();
    const card = doc.getElementById("feature-card-recall");
    const search = doc.querySelector("[data-feature-search]");
    search.value = "reminder";
    search.dispatchEvent({ type: "input" });
    doc.querySelector('[data-feature-cat="core"]').click();
    doc.querySelector('[data-feature-state="off"]').click();
    assert.equal(card.classList.contains("is-filtered-out"), true, `${way}: hidden before`);
    jump(doc);
    assert.equal(card.classList.contains("is-filtered-out"), false, `${way}: visible after`);
    assert.equal(search.value, "");
    const active = doc.querySelectorAll(".is-active").map((node) => node.textContent);
    assert.deepEqual(active, ["all", way === "donut" ? "enabled" : "all"], `${way}: the chips say what is filtered`);
  }
});

function settingPage(options) {
  return runPage((make, body) => {
    const select = make("select", { id: "s", "data-auto-toggle": "boolean" });
    select.value = "false";
    const submit = make("button", { type: "submit" }, ["Save"]);
    const field = make("input", { id: "field" });
    const form = make("form", { method: "post", action: "/plur1bus" }, [select, field, submit]);
    select.form = form;
    field.form = form;
    field.type = "number";
    body.appendChild(form);
  }, options);
}

test("N59-H-14: a switch whose request fails returns to the stored value and stays usable", async () => {
  const failed = settingPage({ fetch: async () => { throw new Error("offline"); } });
  const pill = failed.doc.querySelector(".pill-toggle");
  pill.click();
  assert.equal(pill.getAttribute("aria-checked"), "true");
  await settle();
  assert.equal(failed.sent.length, 1);
  assert.equal(pill.getAttribute("aria-checked"), "false");
  assert.equal(pill.textContent, "Off");
  assert.equal(failed.doc.getElementById("s").value, "false");
  assert.equal(pill.disabled, false);

  const saved = settingPage();
  saved.doc.querySelector(".pill-toggle").click();
  await settle();
  assert.equal(saved.doc.querySelector(".pill-toggle").getAttribute("aria-checked"), "true");
});

test("N59-H-15: Enter while a request is out does not send the spent form token again", async () => {
  const { doc, sent } = settingPage();
  const enter = () => doc.dispatchEvent({ type: "keydown", key: "Enter", target: doc.getElementById("field") });
  enter();
  enter();
  await settle();
  enter();
  assert.equal(sent.length, 1);
});

async function mount({ tab, change }) {
  const payload = buildRichMockPayload({ writeMode: "all" });
  change(payload);
  const mock = createMockHost({ canWrite: true, canAdmin: true, statusPayload: payload, locale: "en" });
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab } });
  await flushMicrotasks();
  return { container, handle };
}

test("N59-H-16: both pages warn about the card cap from 70 percent on, as the gauges and their help say", async () => {
  for (const [usedPct, warns] of [[69, false], [70, true], [89, true]]) {
    const row = { id: "zeta", cards: usedPct, usedPct, dbSizeMb: 1, activeAtGc: null, archivedLastRun: null };
    const html = renderProjection({ schemaVersion: 2, operations: { gc: { enabled: true, maxMemoryCount: 100, agents: [row] } } }, 0);
    assert.equal(/class="headroom is-warning"/.test(html), warns, `gateway page at ${usedPct} %`);
    const page = await mount({ tab: "overview", change: (payload) => { payload.status.operations.gc = { enabled: true, maxMemoryCount: 100, agents: [row] }; } });
    try {
      const line = page.container.querySelectorAll("tr").find((node) => /zeta/.test(node.textContent) && node.childNodes.length === 7);
      assert.equal(line.querySelectorAll(".is-warn").length > 0, warns, `app at ${usedPct} %`);
    } finally { page.handle.dispose(); }
  }
});

test("N59-H-17: without a single counted store the card total is unknown, not zero", async () => {
  const total = async (byAgent) => {
    const page = await mount({ tab: "overview", change: (payload) => { payload.status.memoryHealth.cards.byAgent = byAgent; } });
    try {
      return page.container.querySelectorAll(".pb-kpi-value").map((node) => node.textContent)[0];
    } finally { page.handle.dispose(); }
  };
  assert.equal(await total([]), "—");
  assert.equal(await total([{ id: "main", cards: null }]), "—");
  assert.equal(await total([{ id: "main", cards: 0 }]), "0");
  assert.equal(await total([{ id: "main", cards: null }, { id: "other", cards: 5 }]), "5");
});

test("N59-H-18: a configured own server can be chosen in the app as on the gateway page", async () => {
  const modes = async (mode, custom) => {
    const page = await mount({
      tab: "reminders",
      change: (payload) => Object.assign(payload.status.reminderDecision, { mode, customConfigured: Boolean(custom), decision: { custom } }),
    });
    try {
      const select = page.container.querySelectorAll("select").find((node) => node.getAttribute("aria-label") === "Detection mode" || node.querySelectorAll("option").some((entry) => entry.value === "parser"));
      return select.querySelectorAll("option").map((entry) => entry.value);
    } finally { page.handle.dispose(); }
  };
  const always = ["auto", "typesafe", "local", "parser"];
  assert.deepEqual(await modes("auto", { urlOk: true }), [...always, "custom"]);
  assert.deepEqual(await modes("auto", { urlOk: false }), always);
  assert.deepEqual(await modes("auto", null), always);
  assert.deepEqual(await modes("jev", { urlOk: true }), [...always, "jev"]);
});

function controllerFor(reminders, decisionModel) {
  const patches = [];
  const controller = createReminderDecisionController({
    cfg: { reminders, decisionModel }, env: {}, runtime: {},
    preparation: { status: () => ({ state: "missing", bytesTotal: 1 }), download: async () => {}, prepare: async () => ({}), remove: async () => {}, stop: async () => {} },
    supervisor: { select() {}, restart: () => false, snapshot: () => ({ state: "idle" }), endpoint: async () => null, async stop() {} },
  });
  const write = Object.assign(async (patch) => { patches.push(patch); }, { updateDecisionModel: async (update) => update(decisionModel) });
  return { controller, patches, write };
}

test("N59-H-19: choosing the own server keeps an address that stands in reminders.jev", async () => {
  const legacy = { decider: "auto", jev: { baseUrl: "http://127.0.0.1:18080" } };
  const { controller, patches, write } = controllerFor(legacy);
  assert.equal(controller.snapshot().route, "custom");
  assert.equal((await controller.apply({ operation: "switch", choice: "parser" }, write)).ok, true);
  assert.equal(controller.snapshot().route, "parser");
  assert.equal((await controller.apply({ operation: "switch", choice: "custom" }, write)).ok, true);
  assert.equal(controller.snapshot().route, "custom", "the server is used again");
  assert.deepEqual(patches.at(-1), { choice: "jev", model: undefined, threads: undefined }, "written where the address stands");

  // The administrator's provider choice reads decisionModel.custom only: refuse instead of dropping the address.
  const admin = controllerFor(legacy);
  assert.deepEqual(await admin.controller.applyAdmin({ operation: "provider", provider: "custom" }, admin.write), { ok: false, code: "custom_not_configured" });
  assert.equal(admin.controller.snapshot().route, "custom");

  const own = controllerFor({ decider: "parser" }, { custom: { baseUrl: "http://127.0.0.1:18081" } });
  assert.equal((await own.controller.apply({ operation: "switch", choice: "custom" }, own.write)).ok, true);
  assert.equal(own.controller.snapshot().route, "custom");
  assert.equal(own.patches[0].provider, "custom");
});

test("N60-H-6: automatic never drops an address in reminders.jev, and the answer names what applies", async () => {
  const legacy = { decider: "auto", jev: { baseUrl: "http://127.0.0.1:18080" } };
  const admin = controllerFor(legacy);
  assert.deepEqual(await admin.controller.applyAdmin({ operation: "provider", provider: "auto" }, admin.write),
    { ok: false, code: "legacy_address", address: "reminders.jev.baseUrl", route: "custom" });
  assert.equal(admin.controller.snapshot().route, "custom");
  assert.deepEqual(await admin.controller.applyAdmin({ operation: "provider", provider: "off" }, admin.write),
    { ok: true, code: "provider", route: "parser", ignored: "reminders.jev.baseUrl" });
  assert.deepEqual(await admin.controller.applyAdmin({ operation: "provider", provider: "auto" }, admin.write),
    { ok: true, code: "provider", route: "parser", ignored: "reminders.jev.baseUrl" });

  // The card pauses and resumes the server where its address stands.
  const card = controllerFor(legacy);
  assert.equal((await card.controller.apply({ operation: "switch", choice: "off" }, card.write)).ok, true);
  assert.equal(card.controller.snapshot().route, "parser");
  assert.equal((await card.controller.apply({ operation: "switch", choice: "auto" }, card.write)).ok, true);
  assert.equal(card.controller.snapshot().route, "custom");

  const own = controllerFor({}, { custom: { baseUrl: "http://127.0.0.1:18081" } });
  assert.deepEqual(await own.controller.applyAdmin({ operation: "provider", provider: "auto" }, own.write), { ok: true, code: "provider", route: "custom" });
});

test("N59-H-20: the credential table follows the decision provider that is in use", () => {
  const status = (config) => buildControlPlaneProjection({ config, env: {} }).credentials.remindersJev.status;
  assert.equal(status({ decisionModel: { provider: "jev" } }), "missing");
  assert.equal(status({ reminders: { decider: "typesafe" } }), "missing");
  assert.equal(status({ reminders: { decider: "typesafe" }, decisionModel: { provider: "off" } }), "optional");
  assert.equal(status({ reminders: { decider: "jev", jev: { baseUrl: "http://127.0.0.1:18080" } } }), "optional", "an own server needs no TypeSafe key");
  assert.equal(status({}), "optional");
});
