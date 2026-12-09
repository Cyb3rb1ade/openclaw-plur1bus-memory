import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { mountPlur1busApp, isAdminControlAction } from "../dist/control-ui/jev-key/app.js";
import { RPC_RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import { createTranslator, localizeExperienceReason } from "../dist/control-ui/jev-key/i18n.js";
import { projectExperienceCard } from "../lib/setup/experience-webui.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import { buildRichMockPayload, createFakeDom, createMockHost, flushMicrotasks } from "./helpers/native-spa-harness.js";

function payloadWith(raw, { language = "en", agents = [{ id: "main" }, { id: "bernhardine" }] } = {}) {
  const payload = buildRichMockPayload({ language });
  payload.status.experience = projectExperienceCard({
    rawConfig: raw,
    config: resolveEffectiveConfig(raw),
    hostConfig: { agents: { list: agents } },
    capabilities: { skillWorkshop: true, reranker: true },
  });
  return payload;
}

async function mount({ raw = {}, locale = "en", onAction, tab = "models" } = {}) {
  const { doc } = createFakeDom();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const mock = createMockHost({ locale, statusPayload: payloadWith(raw, { language: locale === "de-DE" ? "de" : "en" }), onAction });
  const handle = mountPlur1busApp(container, { host: mock.host, props: { tab } });
  await flushMicrotasks();
  return { container, mock, handle };
}

const click = (node) => node.click();

describe("native SPA: PLUR1BUS Experience card", () => {
  it("is a write action, never admin tier", () => {
    assert.equal(isAdminControlAction("experience.set", { scope: "main", level: "komplett" }), false);
  });

  it("shows four level cards with cost, unmeasured note and the unchosen banner", async () => {
    const { container, handle } = await mount();
    try {
      const panel = container.querySelector('[data-exp-panel]');
      assert.ok(panel, "experience panel renders in the Models tab");
      assert.ok(container.querySelector('[data-exp-banner="unchosen"]'));
      const scope = container.querySelector('[data-exp-scope="global"]');
      assert.deepEqual(scope.querySelectorAll("[data-exp-level]").map((n) => n.getAttribute("data-exp-level")), ["leicht", "genau", "mitdenkend", "komplett"]);
      assert.equal(scope.querySelector('[data-exp-level="leicht"]').querySelector("[data-exp-cost]").getAttribute("data-exp-cost"), "none");
      assert.ok(scope.querySelector('[data-exp-level="leicht"]').querySelector("[data-exp-unmeasured]"));
      assert.ok(scope.querySelector('[data-exp-level="komplett"]').querySelector("[data-exp-req]"));
      assert.ok(container.textContent.includes("Takes effect immediately"));
      assert.equal(scope.querySelector("[data-exp-state]").getAttribute("data-exp-state"), "unchosen");
    } finally { handle.dispose(); }
  });

  it("previews first and only writes after confirming, through the write RPC", async () => {
    const { container, mock, handle } = await mount({ onAction: async () => ({ ok: true, code: "experience_saved", message: "saved" }) });
    try {
      const before = mock.rpcCalls.length;
      click(container.querySelector('[data-exp-scope="global"]').querySelector('[data-exp-level="genau"]'));
      const preview = container.querySelector('[data-exp-preview="global"]');
      assert.ok(preview, "a preview appears");
      assert.equal(mock.rpcCalls.slice(before).filter((c) => c.method.includes("Action") || c.method.endsWith(".action")).length, 0, "nothing written yet");
      click(preview.querySelector('[data-exp-cancel]'));
      assert.equal(container.querySelector('[data-exp-preview="global"]'), null);
      click(container.querySelector('[data-exp-scope="global"]').querySelector('[data-exp-level="genau"]'));
      click(container.querySelector('[data-exp-apply="global"]'));
      await flushMicrotasks();
      const call = mock.rpcCalls.find((c) => c.params?.action === "experience.set");
      assert.ok(call);
      assert.equal(call.method, "plur1bus.control.action");
      assert.deepEqual(call.params.payload, { scope: "global", level: "genau" });
      assert.equal(container.querySelector('[data-exp-preview="global"]'), null, "preview closes after a successful write");
    } finally { handle.dispose(); }
  });

  it("selects one agent from the pill bar and resets its own choice", async () => {
    const { container, mock, handle } = await mount({ raw: { experience: { agents: { bernhardine: "leicht" } } } });
    try {
      const pill = container.querySelectorAll(".pb-pill").find((p) => p.textContent.includes("bernhardine"));
      assert.ok(pill, "the agent shows up in the pill bar");
      click(pill);
      const scope = container.querySelector('[data-exp-scope="bernhardine"]');
      assert.ok(scope);
      assert.equal(scope.querySelector("[data-exp-state]").getAttribute("data-exp-state"), "level");
      assert.equal(container.querySelector('[data-exp-scope="global"]'), null);
      click(scope.querySelector('[data-exp-reset="bernhardine"]'));
      await flushMicrotasks();
      const call = mock.rpcCalls.find((c) => c.params?.action === "experience.set");
      assert.deepEqual(call.params.payload, { scope: "bernhardine", level: "" });
    } finally { handle.dispose(); }
  });

  it("lists deviations for an own selection and has no banner once a level is set", async () => {
    const { container, handle } = await mount({ raw: { merging: { enabled: false }, experience: { level: "komplett" } } });
    try {
      assert.equal(container.querySelector('[data-exp-banner="unchosen"]'), null);
      const state = container.querySelector('[data-exp-scope="global"]').querySelector("[data-exp-state]");
      assert.equal(state.getAttribute("data-exp-state"), "custom");
      assert.match(state.textContent, /Own selection \(nearest level Complete, \d+ deviations\)/);
      assert.ok(container.querySelector("[data-exp-deviations]"));
    } finally { handle.dispose(); }
  });

  it("shows a short card in the Overview that opens the Models tab", async () => {
    const { container, handle } = await mount({ tab: "overview" });
    try {
      const summary = container.querySelector("[data-exp-summary]");
      assert.ok(summary);
      assert.ok(summary.querySelector('[data-exp-banner="unchosen"]'));
      click(summary.querySelector("[data-exp-open]"));
      assert.ok(container.querySelector("[data-exp-panel]"));
    } finally { handle.dispose(); }
  });

  it("is German with natural texts and a German save toast", async () => {
    const { container, handle } = await mount({ locale: "de-DE", onAction: async () => ({ ok: true, code: "experience_saved" }) });
    try {
      const text = container.textContent;
      assert.ok(text.includes("PLUR1BUS-Erlebnis"));
      assert.ok(text.includes("Wirkt sofort"));
      assert.ok(text.includes("Noch keine Stufe gewählt"));
      assert.ok(text.includes("Erinnern und Wiederfinden, ohne Zusatzkosten."));
      assert.ok(text.includes("Ohne Zusatzkosten"));
      assert.ok(text.includes("ungemessen"));
      click(container.querySelector('[data-exp-scope="global"]').querySelector('[data-exp-level="mitdenkend"]'));
      assert.ok(container.textContent.includes("Wird ausgeschaltet"));
      click(container.querySelector('[data-exp-apply="global"]'));
      await flushMicrotasks();
      assert.ok((container.querySelector(".pb-toast")?.textContent || "").includes("Erlebnis-Stufe gespeichert"));
    } finally { handle.dispose(); }
  });

  it("has German result texts, none of them promising a reload", () => {
    for (const code of ["experience_saved", "experience_reset", "experience_unchanged"]) {
      assert.ok(RPC_RESULTS_DE[code], code);
      assert.ok(!/Reload|neu geladen/.test(RPC_RESULTS_DE[code]), code);
    }
  });

  it("translates reason codes in both languages", () => {
    assert.equal(localizeExperienceReason("global-off", "de"), "ein Einzelschalter ist ausdrücklich aus");
    assert.equal(localizeExperienceReason("requires-vault", "en", () => "a vault"), "needs a vault");
    assert.equal(localizeExperienceReason("nonsense", "en"), "differs from the level");
    assert.ok(createTranslator("de").t("expApply") !== createTranslator("en").t("expApply"));
  });
});

describe("SSR fallback: PLUR1BUS Experience panel", () => {
  const status = (raw) => ({ ...buildRichMockPayload().status, experience: projectExperienceCard({ rawConfig: raw, config: resolveEffectiveConfig(raw), hostConfig: {}, capabilities: {} }) });

  it("renders four levels per row with previews and apply forms when writable", () => {
    const html = renderProjection(status({}), Date.now(), { mode: "all", token: "tok", result: "", nonce: "n" }, {}, () => "");
    assert.match(html, /data-exp-banner="unchosen"/);
    assert.match(html, /data-exp-scope="global"/);
    for (const level of ["leicht", "genau", "mitdenkend", "komplett"]) assert.match(html, new RegExp(`data-exp-level="${level}"`));
    assert.match(html, /data-action="experience\.set"/);
    assert.match(html, /name="scope" value="global"/);
    assert.match(html, /Takes effect immediately/);
    assert.match(html, /data-exp-unmeasured/);
    assert.match(html, /href="#experience-title"/);
    assert.doesNotMatch(html, /name="level" value="komplett"[^]*?experience-title/);
  });

  it("is read-only without write actions and shows the chosen state", () => {
    const html = renderProjection(status({ experience: { level: "genau" } }), Date.now(), null, {}, () => "");
    assert.doesNotMatch(html, /data-action="experience\.set"/);
    assert.match(html, /data-exp-state="level"/);
    assert.doesNotMatch(html, /data-exp-banner="unchosen"/);
    assert.match(html, /Level: Precise/);
  });

  it("offers a reset form only for a row with its own choice", () => {
    const html = renderProjection(status({ experience: { agents: { main: "leicht" } } }), Date.now(), { mode: "all", token: "tok", result: "", nonce: "n" }, {}, () => "");
    assert.match(html, /data-exp-reset="main"/);
    assert.doesNotMatch(html, /data-exp-reset="global"/);
  });
});
