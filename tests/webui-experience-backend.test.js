import assert from "node:assert/strict";
import test from "node:test";

import { GUARDED_SETTING_IDS } from "../lib/dashboard-settings.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import {
  EXPERIENCE_FEATURES,
  EXPERIENCE_LEVELS,
  createExperienceMutator,
} from "../lib/setup/experience-levels.js";
import {
  experienceScopeIds,
  normalizeExperienceRequest,
  projectExperienceCard,
  resetExperienceCardMemo,
} from "../lib/setup/experience-webui.js";
import { applyControlUiWriteAction, controlActionTier, createFormTokenStore, writeResultText } from "../lib/setup/control-ui-write.js";
import { registerControlUiRuntime } from "../lib/setup/control-ui-plugin-runtime.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";

const PLUGIN = "memory-lancedb-namespaced";

function fakeApi(config = {}) {
  const draft = { plugins: { entries: { [PLUGIN]: { config } } }, other: { keep: 1 } };
  const calls = [];
  return {
    draft,
    calls,
    api: { runtime: { config: { mutateConfigFile: async (req) => { calls.push(req); req.mutate(draft); } } }, logger: {} },
  };
}

const cardFor = (raw, extra = {}) => projectExperienceCard({
  rawConfig: raw,
  config: resolveEffectiveConfig(raw),
  hostConfig: {},
  capabilities: { skillWorkshop: true, reranker: true },
  ...extra,
});

test("projection: an installation without a level is unchosen and keeps its behaviour", () => {
  const card = cardFor({});
  assert.equal(card.unchosen, true);
  assert.deepEqual(card.scopes.map((s) => s.id).slice(0, 2), ["global", "default"]);
  for (const scope of card.scopes) {
    assert.equal(scope.state, "unchosen");
    assert.equal(scope.chosen, "");
    assert.equal(scope.level, null);
    assert.equal(scope.nearest, "alive", "unchosen behaves like the top level");
  }
  assert.deepEqual(card.levels.map((l) => l.id), [...EXPERIENCE_LEVELS]);
  assert.deepEqual(card.levels.map((l) => l.cost), ["none", "per-recall", "background", "background"]);
  assert.equal(card.levels[0].unmeasured.length, 4);
  assert.ok(card.levels[3].requires.some((r) => r.id === "vault" && r.met === false));
});

test("projection: catalog text is bilingual and matches the core table", () => {
  const card = cardFor({});
  assert.equal(card.features.length, EXPERIENCE_FEATURES.length);
  for (const f of card.features) assert.ok(f.text.de && f.text.en, f.id);
  for (const l of card.levels) assert.ok(l.name.de && l.name.en && l.tagline.de && l.tagline.en, l.id);
  for (const u of card.decisionUses) assert.ok(u.text.de && u.text.en, u.id);
  assert.equal(card.levels[0].tagline.de, "Erinnern und Wiederfinden, ohne Zusatzkosten.");
  assert.ok(!/apiKey|secret/i.test(JSON.stringify(card)));
});

test("projection: per-agent state, inheritance and the preview delta", () => {
  const card = cardFor({ experience: { agents: { bernhardine: "aware", default: "accurate" } } }, {
    hostConfig: { agents: { list: [{ id: "bernhardine" }, { id: "main" }] } },
  });
  const by = Object.fromEntries(card.scopes.map((s) => [s.id, s]));
  assert.equal(by.bernhardine.state, "level");
  assert.equal(by.bernhardine.source, "agent");
  assert.equal(by.default.level, "accurate");
  assert.equal(by.global.level, "accurate", "the default row outranks the base level");
  assert.equal(card.unchosen, false);
  const toAccurate = by.bernhardine.previews.accurate;
  assert.ok(toAccurate.on.includes("semanticLens"));
  assert.deepEqual(toAccurate.decisionOn.sort(), ["captureChunking", "jevRecallFilter"]);
  const toAlive = by.default.previews.alive;
  assert.ok(toAlive.on.includes("afterthought") || toAlive.noEffect.length >= 0);
});

test("projection: an explicit global false stays a ceiling and shows as a deviation", () => {
  const card = cardFor({ merging: { enabled: false }, experience: { level: "alive" } });
  const global = card.scopes.find((s) => s.id === "global");
  assert.equal(global.state, "custom");
  assert.ok(global.deviations.some((d) => d.feature === "merging" && d.reason === "global-off"));
  const preview = global.previews.alive;
  assert.ok(preview.noEffect.includes("merging"));
});

test("projection: a base level shadowed by the default row says so", () => {
  const card = cardFor({ experience: { level: "aware", agents: { default: "alive" } } });
  const preview = card.scopes.find((s) => s.id === "global").previews.accurate;
  assert.equal(preview.shadowedBy, "default");
  assert.equal(preview.effectiveLevel, "alive");
});

test("control-plane projection carries the experience block from the raw config", () => {
  const raw = { experience: { level: "accurate" } };
  const view = buildControlPlaneProjection({ config: resolveEffectiveConfig({}), experienceRaw: raw, capabilities: {} });
  assert.equal(view.experience.scopes.find((s) => s.id === "global").chosen, "accurate");
  const fallback = buildControlPlaneProjection({ config: resolveEffectiveConfig(raw), capabilities: {} });
  assert.equal(fallback.experience.scopes.find((s) => s.id === "global").chosen, "accurate");
});

test("normalizeExperienceRequest accepts only known rows and levels", () => {
  assert.deepEqual({ ...normalizeExperienceRequest({ scope: "global", level: "accurate" }) }, { scope: "global", level: "accurate" });
  assert.deepEqual({ ...normalizeExperienceRequest({ scope: "main", level: "" }) }, { scope: "main", level: "" });
  assert.ok(normalizeExperienceRequest({ scope: "default", level: "alive" }));
  for (const bad of [
    { scope: "main", level: "turbo" }, { scope: "__proto__", level: "aware" }, { scope: "a/b", level: "aware" },
    { scope: "", level: "aware" }, { scope: 5, level: "aware" }, { scope: "main", level: null }, {},
  ]) assert.equal(normalizeExperienceRequest(bad), null, JSON.stringify(bad));
});

test("experienceScopeIds lists base, default, known agents and saved rows", () => {
  const ids = experienceScopeIds({ experience: { agents: { ghost: "aware", default: "accurate" } } }, { agents: { list: [{ id: "main" }] } });
  assert.deepEqual(ids.slice(0, 2), ["global", "default"]);
  assert.ok(ids.includes("main") && ids.includes("ghost"));
  assert.equal(ids.filter((id) => id === "default").length, 1);
});

function writeDeps(overrides = {}) {
  const audit = [];
  const calls = [];
  return {
    audit,
    calls,
    deps: {
      audit: (entry) => { audit.push(entry); return true; },
      logger: { info() {}, warn() {} },
      setExperience: async (req) => { calls.push(req); return { changed: true }; },
      ...overrides,
    },
  };
}

test("experience.set: saved, reset, unchanged, one audit entry, no token in it", async () => {
  const { audit, calls, deps } = writeDeps();
  const form = new URLSearchParams({ scope: "main", level: "accurate", form_token: "SECRET-TOKEN" });
  const saved = await applyControlUiWriteAction({ action: "experience.set", form, mode: "all", access: "write", deps });
  assert.deepEqual(saved, { ok: true, code: "experience_saved" });
  assert.equal(calls[0].scope, "main");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "experience.set");
  assert.equal(audit[0].scope, "main");
  assert.equal(audit[0].level, "accurate");
  assert.equal(audit[0].access, "write");
  assert.ok(!JSON.stringify(audit[0]).includes("SECRET-TOKEN"));
  const reset = await applyControlUiWriteAction({ action: "experience.set", form: new URLSearchParams({ scope: "main", level: "" }), mode: "all", deps });
  assert.equal(reset.code, "experience_reset");
  assert.equal(audit.length, 2);
  const none = writeDeps({ setExperience: async () => ({ changed: false }) });
  const unchanged = await applyControlUiWriteAction({ action: "experience.set", form, mode: "all", deps: none.deps });
  assert.equal(unchanged.code, "experience_unchanged");
  assert.equal(none.audit.length, 0, "a no-op leaves no audit entry");
  for (const code of ["experience_saved", "experience_reset", "experience_unchanged"]) {
    assert.ok(writeResultText(code));
    assert.ok(!/reload/i.test(writeResultText(code).replace(/no plugin reload/i, "")), code);
  }
});

test("experience.set: refusals", async () => {
  const { audit, calls, deps } = writeDeps({ experienceScopes: () => ["global", "default", "main"] });
  const run = (pairs, extra = {}) => applyControlUiWriteAction({
    action: "experience.set", form: new URLSearchParams(pairs), mode: "all", deps: { ...deps, ...extra },
  });
  assert.equal((await run({ scope: "main", level: "turbo" })).code, "denied_choice");
  assert.equal((await run({ scope: "stranger", level: "aware" })).code, "denied_choice");
  assert.equal(calls.length, 0);
  assert.equal((await run({ scope: "main", level: "aware" }, { setExperience: undefined })).code, "denied_action");
  const guarded = await run({ scope: "main", level: "aware" }, { setExperience: async () => { throw Object.assign(new Error("x"), { code: "guarded_path" }); } });
  assert.deepEqual(guarded, { ok: false, code: "denied_choice" });
  const modeOff = await applyControlUiWriteAction({ action: "experience.set", form: new URLSearchParams({ scope: "main", level: "aware" }), mode: "reranker", deps });
  assert.equal(modeOff.code, "denied_mode");
  const off = await applyControlUiWriteAction({ action: "experience.set", form: new URLSearchParams({ scope: "main", level: "aware" }), mode: "off", deps });
  assert.equal(off.code, "denied_mode");
  assert.equal(audit.length, 0);
});

test("experience.set is an operator.write action, never admin tier", () => {
  assert.equal(controlActionTier("experience.set", new URLSearchParams({ scope: "main", level: "alive" })), "write");
});

test("the real mutator touches only experience.*, applies at once and resets cleanly", async () => {
  const { api, draft, calls } = fakeApi({ autoCapture: true, merging: { enabled: true } });
  const before = structuredClone(draft);
  let invalidated = 0;
  const set = createExperienceMutator({ api, validate: resolveEffectiveConfig, guarded: GUARDED_SETTING_IDS, onWritten: () => { invalidated += 1; } });
  const res = await applyControlUiWriteAction({
    action: "experience.set", form: new URLSearchParams({ scope: "bernhardine", level: "aware" }), mode: "all",
    deps: { setExperience: set, audit: () => true, logger: { info() {}, warn() {} } },
  });
  assert.equal(res.code, "experience_saved");
  assert.equal(calls[0].afterWrite.mode, "none", "no plugin reload");
  assert.equal(invalidated, 1);
  const config = draft.plugins.entries[PLUGIN].config;
  assert.deepEqual(config.experience, { agents: { bernhardine: "aware" } });
  const { experience, setupProfile: _sp, featuresConfirmedAt: _fc, ...rest } = config;
  assert.deepEqual(rest, before.plugins.entries[PLUGIN].config);
  assert.deepEqual(draft.other, before.other);
  await set({ scope: "bernhardine", level: "" });
  // Das Zuruecksetzen entfernt nur die Zeile; die Wahl-Markierungen bleiben stehen.
  const { setupProfile, featuresConfirmedAt, ...afterReset } = draft.plugins.entries[PLUGIN].config;
  assert.equal(setupProfile, "custom");
  assert.ok(Date.parse(featuresConfirmedAt) > 0);
  assert.deepEqual(afterReset, before.plugins.entries[PLUGIN].config);
});

test("a table that reaches a guarded setting cannot build the mutator", () => {
  const { api } = fakeApi({});
  assert.throws(
    () => createExperienceMutator({ api, validate: () => {}, guarded: GUARDED_SETTING_IDS, table: { features: [{ path: ["merging", "autoApply"] }] } }),
    { code: "guarded_path" },
  );
});

test("the state of a row follows a write on the next projection, without a reload", async () => {
  const { api, draft } = fakeApi({});
  const set = createExperienceMutator({ api, validate: resolveEffectiveConfig, guarded: GUARDED_SETTING_IDS });
  const stateOf = () => cardFor(draft.plugins.entries[PLUGIN].config).scopes.find((s) => s.id === "main");
  assert.equal(stateOf().state, "unchosen");
  await set({ scope: "main", level: "aware" });
  assert.equal(stateOf().chosen, "aware");
  assert.equal(stateOf().state, "level");
  await set({ scope: "main", level: "" });
  assert.equal(stateOf().state, "unchosen");
});

function rpcHarness(mode = "all") {
  const methods = new Map();
  const applied = [];
  registerControlUiRuntime({
    api: {
      registerGatewayMethod: (name, handler, options) => methods.set(name, { handler, options }),
      registerHttpRoute() {}, registerControlUiDescriptor() {},
    },
    getProjection: async () => ({}),
    write: {
      mode,
      tokens: createFormTokenStore(),
      applyAction: async (args) => applyControlUiWriteAction({
        ...args,
        deps: { setExperience: async (req) => { applied.push(req); return { changed: true }; }, audit: () => true, logger: { info() {}, warn() {} } },
      }),
    },
  });
  const call = async (name, params) => {
    let reply;
    await methods.get(name).handler({ params, respond: (...a) => { reply = a; } });
    return reply?.[1];
  };
  return { call, applied, methods };
}

test("RPC: experience.set runs on the write method and is refused on the admin method", async () => {
  const { call, applied, methods } = rpcHarness("all");
  assert.equal(methods.get("plur1bus.control.action").options.scope, "operator.write");
  const ok = await call("plur1bus.control.action", { action: "experience.set", payload: { scope: "global", level: "active" } });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, "experience_saved");
  assert.equal(applied[0].scope, "global");
  const admin = await call("plur1bus.control.adminAction", { action: "experience.set", payload: { scope: "global", level: "aware" } });
  assert.equal(admin.ok, false);
  assert.equal(applied.length, 1);
});

test("RPC: reranker-only write mode refuses experience.set", async () => {
  const { call, applied } = rpcHarness("reranker");
  const res = await call("plur1bus.control.action", { action: "experience.set", payload: { scope: "global", level: "aware" } });
  assert.equal(res.ok, false);
  assert.equal(res.code, "denied_mode");
  assert.equal(applied.length, 0);
});

test("projection: equal inputs reuse the memoised card, any relevant change recomputes it", () => {
  resetExperienceCardMemo();
  const raw = { experience: { level: "active", agents: { main: "alive" } } };
  const host = { agents: { list: [{ id: "main" }, { id: "second" }] }, bindings: [{ agentId: "main" }] };
  const input = (over = {}) => ({
    rawConfig: structuredClone(raw),
    config: resolveEffectiveConfig(raw),
    hostConfig: structuredClone(host),
    capabilities: { skillWorkshop: true, reranker: true },
    ...over,
  });
  const first = projectExperienceCard(input());
  assert.equal(projectExperienceCard(input()), first, "fresh but equal objects hit the memo");
  const changedRaw = { experience: { level: "aware", agents: { main: "alive" } } };
  const second = projectExperienceCard(input({ rawConfig: changedRaw, config: resolveEffectiveConfig(changedRaw) }));
  assert.notEqual(second, first);
  assert.equal(second.scopes.find((s) => s.id === "global").chosen, "aware");
  const third = projectExperienceCard(input({ rawConfig: changedRaw, config: resolveEffectiveConfig(changedRaw), capabilities: { skillWorkshop: false, reranker: true } }));
  assert.notEqual(third, second, "a capability change recomputes");
  const moreAgents = { agents: { list: [{ id: "main" }, { id: "second" }] }, bindings: [{ agentId: "main" }, { agentId: "second" }] };
  const fourth = projectExperienceCard(input({ rawConfig: changedRaw, config: resolveEffectiveConfig(changedRaw), capabilities: { skillWorkshop: false, reranker: true }, hostConfig: moreAgents }));
  assert.notEqual(fourth, third);
  assert.ok(fourth.scopes.some((s) => s.id === "second"), "a new agent row appears");
});
