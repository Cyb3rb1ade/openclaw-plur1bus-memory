import test from "node:test";
import assert from "node:assert/strict";

import {
  EXPERIENCE_FEATURES, EXPERIENCE_LEVELS, JOB_MIN_LEVEL, applyExperiencePatch, buildExperiencePatch,
  classifyExperienceState, createExperienceGate, createExperienceMutator, decisionUseEnabled,
  featureEnabled, guardedPathsIn, jobAllowed, levelValue, previewExperienceLevel,
  resolveExperienceLevel,
} from "../lib/setup/experience-levels.js";
import { GUARDED_SETTING_IDS } from "../lib/dashboard-settings.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { JOB_NAMES } from "../engine/jobs/job-specs.js";

const effective = (raw = {}) => resolveEffectiveConfig(raw);

test("resolve: agent > default > global > unset", () => {
  const raw = { experience: { level: "accurate", agents: { default: "active", main: "aware" } } };
  assert.deepEqual(resolveExperienceLevel(raw, "main"), { level: "aware", source: "agent" });
  assert.deepEqual(resolveExperienceLevel(raw, "bern"), { level: "active", source: "default" });
  assert.deepEqual(resolveExperienceLevel({ experience: { level: "accurate" } }, "x"), { level: "accurate", source: "global" });
  assert.deepEqual(resolveExperienceLevel({}, "x"), { level: null, source: "unset" });
  assert.deepEqual(resolveExperienceLevel({ experience: { level: "bogus" } }, "x"), { level: null, source: "unset" });
  assert.deepEqual(resolveExperienceLevel({ experience: { agents: { __proto__x: "aware" } } }, "__proto__"), { level: null, source: "unset" });
});

test("featureEnabled: unset returns the derived value untouched", () => {
  const cfg = effective({});
  assert.equal(featureEnabled(cfg, "main", "reranker"), true);
  assert.equal(featureEnabled(cfg, "main", "merging", { current: false }), false);
  assert.equal(featureEnabled(cfg, "main", "merging", { current: true }), true);
});

test("featureEnabled: levels switch features by rank", () => {
  const raw = { experience: { level: "aware" } };
  const cfg = effective(raw);
  assert.equal(featureEnabled(cfg, "a", "autoRecall", { raw }), true);
  assert.equal(featureEnabled(cfg, "a", "reranker", { raw }), false);
  assert.equal(featureEnabled(cfg, "a", "merging", { raw }), false);
  const accurate = { experience: { level: "accurate" } };
  assert.equal(featureEnabled(cfg, "a", "reranker", { raw: accurate }), true);
  assert.equal(featureEnabled(cfg, "a", "criticalPush", { raw: accurate }), false);
  assert.equal(featureEnabled(cfg, "a", "emotionT3", { raw: { experience: { level: "active" } } }), true);
});

test("featureEnabled: explicit global false is a ceiling", () => {
  const raw = { reranker: { enabled: false }, experience: { level: "alive" } };
  assert.equal(featureEnabled(effective(raw), "a", "reranker", { raw }), false);
});

test("featureEnabled: a level turns on an unset, runtime-switchable feature but not a construction-bound one", () => {
  const raw = { experience: { level: "alive" } };
  const cfg = { ...effective(raw), recall: { scopeArm: { enabled: false } }, reranker: { enabled: false } };
  assert.equal(featureEnabled(cfg, "a", "scopeArm", { raw }), true);
  assert.equal(featureEnabled(cfg, "a", "reranker", { raw }), false);
});

test("featureEnabled: requirements", () => {
  const raw = { experience: { level: "alive" } };
  const cfg = effective(raw);
  assert.equal(featureEnabled(cfg, "a", "skillMiner", { raw, capabilities: { skillWorkshop: false } }), false);
  assert.equal(featureEnabled(cfg, "a", "personaVoice", { raw, capabilities: { skillWorkshop: false } }), false);
  assert.equal(featureEnabled(cfg, "a", "personaVoice", { raw }), true);
  assert.equal(featureEnabled(cfg, "a", "morningReview", { raw }), false, "no vault configured");
  const withVault = effective({ obsidianBridge: { vaultPath: "/v" } });
  assert.equal(featureEnabled(withVault, "a", "morningReview", { raw }), true);
});

test("featureEnabled: per-agent rows and global-only features", () => {
  const raw = { experience: { level: "alive", agents: { main: "aware" } } };
  const cfg = effective(raw);
  assert.equal(featureEnabled(cfg, "main", "afterthought", { raw }), false);
  assert.equal(featureEnabled(cfg, "other", "afterthought", { raw }), true);
  // obsidianBridge is not per agent: the agent row is ignored
  const withVault = effective({ obsidianBridge: { vaultPath: "/v" } });
  assert.equal(featureEnabled(withVault, "main", "obsidianBridge", { raw }), true);
});

test("decision uses and jobs follow the level", () => {
  const aware = { experience: { level: "aware" } };
  assert.equal(decisionUseEnabled(aware, "a", "reminder"), true);
  assert.equal(decisionUseEnabled(aware, "a", "captureChunking"), false);
  assert.equal(decisionUseEnabled({ experience: { level: "accurate" } }, "a", "jevRecallFilter"), true);
  assert.equal(decisionUseEnabled({ experience: { level: "accurate" } }, "a", "jevEmotion"), false);
  assert.equal(decisionUseEnabled({}, "a", "jevEmotion"), true);
  assert.equal(jobAllowed(aware, "a", "consolidate-daily"), true, "maintenance job runs on every level");
  assert.equal(jobAllowed(aware, "a", "emotion-refine"), false);
  assert.equal(jobAllowed(aware, "a", "embedding-drain"), true);
  assert.equal(jobAllowed(aware, "a", "gc-run"), true);
  assert.equal(jobAllowed({ experience: { level: "active" } }, "a", "afterthought"), false);
  assert.equal(jobAllowed({ experience: { level: "alive" } }, "a", "afterthought"), true);
  assert.equal(jobAllowed({}, "a", "afterthought"), true);
  for (const name of Object.keys(JOB_MIN_LEVEL)) assert.ok(JOB_NAMES.includes(name), name);
});

test("levelValue: schicht15 promotions only when not explicitly set", () => {
  const raw = { experience: { level: "active" } };
  assert.equal(levelValue(effective(raw), "a", "schicht15.maxPromotionsPerRun", 0, { raw }), 8);
  const explicit = { schicht15: { maxPromotionsPerRun: 3 }, experience: { level: "active" } };
  assert.equal(levelValue(effective(explicit), "a", "schicht15.maxPromotionsPerRun", 3, { raw: explicit }), 3);
  assert.equal(levelValue({}, "a", "schicht15.maxPromotionsPerRun", 0, { raw: {} }), 0);
  assert.equal(levelValue(effective(raw), "a", "schicht15.maxPromotionsPerRun", 0, { raw: { experience: { level: "accurate" } } }), 0);
});

test("preview lists on/off/unchanged/noEffect and warnings", () => {
  const cfg = effective({});
  const p = previewExperienceLevel(cfg, "aware", "main");
  assert.ok(p.off.includes("reranker") && p.off.includes("merging"));
  assert.ok(p.unchanged.includes("autoRecall"));
  assert.equal(p.decision.reminder, true);
  assert.equal(p.decision.captureChunking, false);
  const capped = effective({ reranker: { enabled: false } });
  const q = previewExperienceLevel(capped, "accurate", "main", { raw: { reranker: { enabled: false } } });
  assert.ok(q.noEffect.includes("reranker"));
  assert.ok(q.warnings.some((w) => w.feature === "reranker"));
  assert.throws(() => previewExperienceLevel(cfg, "nope", "main"), TypeError);
});

test("classify: alive without a vault stays a level; a missing prerequisite is a hint, not a custom choice", () => {
  const raw = { experience: { level: "alive" } };
  const state = classifyExperienceState(effective(raw), "main", { raw });
  assert.equal(state.state, "level");
  assert.ok(state.deviations.some((d) => d.reason === "requires-vault"), JSON.stringify(state.deviations));
  const off = { experience: { level: "alive" }, metaCognition: { enabled: false } };
  assert.equal(classifyExperienceState(effective(off), "main", { raw: off }).state, "custom");
});

test("classify: unchosen, level, custom", () => {
  const cfg = effective({});
  const un = classifyExperienceState(cfg, "main");
  assert.equal(un.state, "unchosen");
  assert.equal(un.nearest, "alive");
  const raw = { experience: { level: "accurate" } };
  assert.equal(classifyExperienceState(cfg, "main", { raw }).state, "level");
  const rawCapped = { experience: { level: "accurate" }, semanticLens: { enabled: false } };
  const custom = classifyExperienceState(effective(rawCapped), "main", { raw: rawCapped });
  assert.equal(custom.state, "custom");
  assert.equal(custom.nearest, "accurate");
  assert.deepEqual(custom.deviations.map((d) => d.feature), ["semanticLens"]);
});

test("table never touches a guarded setting", () => {
  assert.deepEqual(guardedPathsIn({}, GUARDED_SETTING_IDS), []);
  assert.deepEqual(guardedPathsIn({ features: [{ path: ["merging", "autoApply"] }] }, GUARDED_SETTING_IDS), ["merging.autoApply"]);
  assert.deepEqual(guardedPathsIn({ values: [{ path: ["gc", "maxDbSizeMb"] }] }, GUARDED_SETTING_IDS), ["gc.maxDbSizeMb"]);
  assert.ok(EXPERIENCE_FEATURES.every((f) => !GUARDED_SETTING_IDS.has(f.path.join("."))));
});

test("table defaults match the manifest defaults", () => {
  const cfg = effective({});
  for (const f of EXPERIENCE_FEATURES) {
    const v = f.path.reduce((a, k) => a?.[k], cfg);
    if (v === undefined) continue;
    assert.equal(v !== false && v !== "off", f.defaultValue, f.id);
  }
});

test("patch building", () => {
  assert.deepEqual(buildExperiencePatch("accurate", "global"), { path: ["experience", "level"], value: "accurate", remove: false });
  assert.deepEqual(buildExperiencePatch("", "main").remove, true);
  assert.deepEqual(buildExperiencePatch("aware", "default").path, ["experience", "agents", "default"]);
  assert.throws(() => buildExperiencePatch("zzz", "main"), { code: "denied_choice" });
  assert.throws(() => buildExperiencePatch("aware", "../x"), { code: "denied_choice" });
  const c1 = applyExperiencePatch({ a: 1 }, buildExperiencePatch("accurate", "main"));
  assert.deepEqual(c1, { a: 1, experience: { agents: { main: "accurate" } } });
  assert.deepEqual(applyExperiencePatch(c1, buildExperiencePatch("", "main")), { a: 1 });
});

function fakeApi(config) {
  const draft = { plugins: { entries: { "memory-lancedb-namespaced": { config } } } };
  const calls = [];
  return {
    draft, calls,
    api: { runtime: { config: { mutateConfigFile: async (req) => { calls.push(req); req.mutate(draft); } } }, logger: {} },
  };
}

test("mutator writes without reload, validates first, audits, skips no-ops", async () => {
  const { api, draft, calls } = fakeApi({ autoCapture: true });
  const audit = [];
  let written = 0;
  const validate = (c) => resolveEffectiveConfig(c);
  const set = createExperienceMutator({ api, validate, guarded: GUARDED_SETTING_IDS, audit: (e) => audit.push(e), onWritten: () => { written += 1; } });
  const res = await set({ scope: "main", level: "accurate", actor: "u1" });
  assert.equal(res.changed, true);
  assert.equal(calls[0].afterWrite.mode, "none");
  const cfg = draft.plugins.entries["memory-lancedb-namespaced"].config;
  assert.deepEqual(cfg.experience, { agents: { main: "accurate" } });
  assert.equal(cfg.autoCapture, true, "no single switch is written");
  assert.equal(audit.length, 1);
  assert.equal(audit[0].previous, "");
  assert.equal(written, 1);
  assert.equal((await set({ scope: "main", level: "accurate" })).changed, false);
  assert.equal(audit.length, 1);
  const reset = await set({ scope: "main", level: "" });
  assert.equal(reset.changed, true);
  assert.equal("experience" in draft.plugins.entries["memory-lancedb-namespaced"].config, false);
});

test("mutator refuses a bad level or a failing validation and leaves the config alone", async () => {
  const { api, draft } = fakeApi({});
  const set = createExperienceMutator({ api, validate: () => { throw new Error("schema"); }, guarded: GUARDED_SETTING_IDS });
  await assert.rejects(set({ scope: "main", level: "accurate" }), /schema/);
  assert.deepEqual(draft.plugins.entries["memory-lancedb-namespaced"].config, {});
  await assert.rejects(set({ scope: "main", level: "x" }), { code: "denied_choice" });
});

test("mutator rejects a table with a guarded path", () => {
  const { api } = fakeApi({});
  assert.throws(
    () => createExperienceMutator({ api, validate: () => {}, guarded: GUARDED_SETTING_IDS, table: { features: [{ path: ["obsidianBridge", "allowWrite"] }] } }),
    { code: "guarded_path" },
  );
  assert.throws(() => applyExperiencePatch({}, { path: ["merging", "autoApply"], value: "x", remove: false }), { code: "guarded_path" });
});

test("gate re-reads experience.* with a TTL cache and no restart", () => {
  let raw = { experience: { level: "aware" } };
  let reads = 0;
  let clock = 1000;
  const cfg = effective({});
  const gate = createExperienceGate({ cfg, readRaw: () => { reads += 1; return raw; }, ttlMs: 1000, now: () => clock });
  assert.equal(gate.enabled("a", "merging", true), false);
  assert.equal(gate.enabled("a", "reranker", true), false);
  assert.equal(reads, 1, "cached within the TTL");
  raw = { experience: { level: "alive" } };
  assert.equal(gate.enabled("a", "merging", true), false, "still cached");
  clock += 1500;
  assert.equal(gate.enabled("a", "merging", true), true);
  raw = { experience: { agents: { a: "accurate" } } };
  gate.invalidate();
  assert.equal(gate.level("a").level, "accurate");
  assert.equal(gate.enabled("a", "merging", true), false);
  assert.equal(gate.enabled("b", "merging", true), true, "b is unset: derived value untouched");
  raw = {};
  gate.invalidate();
  assert.equal(gate.active(), false);
  assert.equal(gate.enabled("a", "merging", false), false);
  assert.equal(gate.enabled("a", "merging", true), true);
});

test("gate survives a throwing or missing reader", () => {
  const cfg = effective({ experience: { level: "aware" } });
  const gate = createExperienceGate({ cfg, readRaw: () => { throw new Error("x"); } });
  assert.equal(gate.enabled("a", "merging", true), false);
  assert.equal(createExperienceGate({ cfg: effective({}) }).enabled("a", "merging", true), true);
});

test("levels are ordered", () => {
  assert.deepEqual([...EXPERIENCE_LEVELS], ["aware", "accurate", "active", "alive"]);
});

test("mutator write is visible to the gate on the next read without a reload", async () => {
  const { api, draft, calls } = fakeApi({});
  const entry = () => draft.plugins.entries["memory-lancedb-namespaced"].config;
  const gate = createExperienceGate({ cfg: effective({}), readRaw: entry, ttlMs: 60_000 });
  assert.equal(gate.enabled("a", "reranker", true), true);
  const set = createExperienceMutator({ api, validate: (c) => resolveEffectiveConfig(c), guarded: GUARDED_SETTING_IDS, onWritten: () => gate.invalidate() });
  await set({ scope: "a", level: "aware" });
  assert.equal(calls[0].afterWrite.mode, "none");
  assert.equal(gate.enabled("a", "reranker", true), false);
  assert.equal(gate.enabled("b", "reranker", true), true);
});

test("agent ids: global and default are row names, never agents", async () => {
  const { isExperienceAgentId, resolveExperienceLevel, buildExperiencePatch } = await import("../lib/setup/experience-levels.js");
  const { experienceScopeIds } = await import("../lib/setup/experience-webui.js");
  const { resolveEffectiveConfig } = await import("../lib/setup/config-contract.js");
  for (const id of ["global", "Global", "GLOBAL", "default", "Default", "__proto__", "", "a b"]) assert.equal(isExperienceAgentId(id), false, id);
  for (const id of ["main", "bernhardine", "agent_1", "global2"]) assert.equal(isExperienceAgentId(id), true, id);
  // An agent called "global" does not pick up a row of that name; it falls through to the default row.
  const raw = { experience: { level: "aware", agents: { default: "active" } } };
  assert.deepEqual(resolveExperienceLevel(raw, "global"), { level: "active", source: "default" });
  assert.deepEqual(resolveExperienceLevel({ experience: { level: "aware", agents: { global: "alive" } } }, "global"), { level: "aware", source: "global" });
  // The write path only reaches the global field through the scope "global".
  assert.deepEqual(buildExperiencePatch("alive", "global").path, ["experience", "level"]);
  assert.throws(() => buildExperiencePatch("alive", "Global"), /Invalid experience scope/);
  // Projection rows list "global" and "default" once each, even when the host names such an agent.
  const host = { agents: { list: [{ id: "main" }, { id: "global" }, { id: "default" }] }, bindings: [{ agentId: "global" }, { agentId: "default" }, { agentId: "main" }] };
  const ids = experienceScopeIds({ experience: { agents: { Global: "aware" } } }, host);
  assert.equal(ids.filter((id) => id === "global").length, 1);
  assert.equal(ids.filter((id) => id === "default").length, 1);
  assert.ok(!ids.includes("Global"));
  // The config contract rejects such an agent key.
  assert.throws(() => resolveEffectiveConfig({ experience: { agents: { global: "aware" } } }), /experience\.agents\.global/);
  assert.throws(() => resolveEffectiveConfig({ experience: { agents: { Global: "aware" } } }), /experience\.agents\.Global/);
  assert.doesNotThrow(() => resolveEffectiveConfig({ experience: { agents: { default: "aware", main: "alive" } } }));
});

test("preview: an unknown Skill Workshop source is a visible warning, not a silent ok", async () => {
  const { previewExperienceLevel, CAPABILITY_UNKNOWN_CODE, featureEnabled } = await import("../lib/setup/experience-levels.js");
  const { projectExperienceCard } = await import("../lib/setup/experience-webui.js");
  const raw = {};
  const cfg = resolveEffectiveConfig(raw);
  const unknown = previewExperienceLevel(cfg, "alive", null, { raw });
  const warning = unknown.warnings.find((w) => w.code === CAPABILITY_UNKNOWN_CODE);
  assert.ok(warning, "warning present when the capability is unknown");
  assert.equal(warning.feature, "skillMiner");
  assert.ok(warning.text.de && warning.text.en);
  assert.ok(!unknown.noEffect.includes("skillMiner"), "the warning does not change what the level does");
  // Known either way: no unknown-warning
  for (const skillWorkshop of [true, false]) {
    const known = previewExperienceLevel(cfg, "alive", null, { raw, capabilities: { skillWorkshop } });
    assert.ok(!known.warnings.some((w) => w.code === CAPABILITY_UNKNOWN_CODE), String(skillWorkshop));
  }
  // Below alive nothing depends on it; an explicitly off switch stays quiet
  assert.ok(!previewExperienceLevel(cfg, "active", null, { raw }).warnings.some((w) => w.code === CAPABILITY_UNKNOWN_CODE));
  const off = previewExperienceLevel(cfg, "alive", null, { raw: { skillMiner: { enabled: false } } });
  assert.ok(!off.warnings.some((w) => w.code === CAPABILITY_UNKNOWN_CODE && w.feature === "skillMiner"));
  // Runtime behaviour is unchanged: unknown still counts as available.
  assert.equal(featureEnabled(cfg, "a", "skillMiner", { raw: { experience: { level: "alive" } } }), true);
  // WebUI: the requirement is "unknown" (null), not met
  const card = (capabilities) => projectExperienceCard({ rawConfig: raw, config: cfg, hostConfig: {}, capabilities });
  assert.equal(card({}).levels.find((l) => l.id === "alive").requires.find((r) => r.id === "skillWorkshop").met, null);
  assert.equal(card({ skillWorkshop: true }).levels.find((l) => l.id === "alive").requires.find((r) => r.id === "skillWorkshop").met, true);
  assert.equal(card({ skillWorkshop: false }).levels.find((l) => l.id === "alive").requires.find((r) => r.id === "skillWorkshop").met, false);
  assert.ok(card({}).scopes[0].previews.alive.warnings.some((w) => w.code === CAPABILITY_UNKNOWN_CODE));
  assert.ok(!card({ skillWorkshop: true }).scopes[0].previews.alive.warnings.some((w) => w.code === CAPABILITY_UNKNOWN_CODE));
});
