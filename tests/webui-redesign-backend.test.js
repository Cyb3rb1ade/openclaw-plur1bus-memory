import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  DASHBOARD_SETTINGS,
  canonicalFeatureSpec,
  createSettingMutator,
  dashboardSetting,
  describeDashboardSettingsCatalog,
  pendingChanges,
  settingValue,
} from "../lib/dashboard-settings.js";
import { FEATURE_CARD_DEFINITIONS, buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { createChatModelMutator, projectChatModels, projectSubagentModels } from "../lib/chat-model.js";
import { createCompactionModelMutator, projectCompactionModels } from "../lib/conversation-compaction-model.js";
import { dashboardAgentIds, projectFeatureModels } from "../lib/featureModels.js";
import { FEATURE_DEFINITIONS } from "../lib/feature-definitions.js";
import { resolveEmbeddingCleanTextConfig } from "../lib/embedding-text.js";
import { detectPendingFeatures, recommendedProfile, safeProfile } from "../lib/setup/feature-profiles.js";
import { manifestConfigDefaults, resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import {
  EMBEDDING_PREPARATION_CATALOG,
  RERANKER_CHOICES,
  activeRerankerChoiceId,
  applyControlUiWriteAction,
  createConfirmationStore,
  createRerankerMutator,
  rerankerChoice,
  rerankerConfigPatch,
  rerankerKeyConfigured,
  rerankerKeyStatus,
  writeResultText,
} from "../lib/setup/control-ui-write.js";
import { createObsidianVaultHandlers } from "../lib/setup/obsidian-vault-plugin-runtime.js";
import { embeddingDimensionProfiles } from "../lib/providers/dimensions.js";

const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));

function schemaNode(path) {
  let node = { properties: manifest.configSchema.properties };
  for (const key of path) {
    node = node?.properties?.[key];
    if (!node) return null;
  }
  return node;
}

function makeMutateApi(initialConfig = {}, extraDraft = {}) {
  const draft = structuredClone({
    plugins: {
      entries: {
        "memory-lancedb-namespaced": { config: initialConfig },
      },
    },
    ...extraDraft,
  });
  return {
    draft,
    api: {
      runtime: {
        config: {
          mutateConfigFile: async ({ mutate }) => mutate(draft),
        },
      },
    },
  };
}

describe("WebUI redesign backend switches & canonical feature fixes", () => {
  it("resolves canonicalFeatureSpec for decisionTrace, semanticCompression, morningReview, eveningReview", () => {
    assert.deepEqual([...canonicalFeatureSpec("decisionTrace").path], ["recall", "decisionTrace", "enabled"]);
    assert.equal(canonicalFeatureSpec("decisionTrace").defaultValue, true);
    assert.deepEqual([...canonicalFeatureSpec("semanticCompression").path], ["recall", "semanticCompression", "enabled"]);
    assert.equal(canonicalFeatureSpec("semanticCompression").defaultValue, true);
    assert.deepEqual([...canonicalFeatureSpec("morningReview").path], ["obsidianBridge", "morningReview", "enabled"]);
    assert.equal(canonicalFeatureSpec("morningReview").defaultValue, true);
    assert.deepEqual([...canonicalFeatureSpec("eveningReview").path], ["obsidianBridge", "eveningReview", "enabled"]);
    assert.equal(canonicalFeatureSpec("eveningReview").defaultValue, true);

    const emptyProjection = buildControlPlaneProjection({ config: resolveEffectiveConfig({}) });
    assert.equal(emptyProjection.features.decisionTrace.effective, true);
    assert.equal(emptyProjection.features.semanticCompression.effective, true);
    assert.equal(emptyProjection.features.morningReview.effective, true);
    assert.equal(emptyProjection.features.eveningReview.effective, true);

    const disabledProjection = buildControlPlaneProjection({
      config: resolveEffectiveConfig({
        recall: { decisionTrace: { enabled: false }, semanticCompression: { enabled: false } },
        obsidianBridge: { morningReview: { enabled: false }, eveningReview: { enabled: false } },
      }),
    });
    assert.equal(disabledProjection.features.decisionTrace.effective, false);
    assert.equal(disabledProjection.features.semanticCompression.effective, false);
    assert.equal(disabledProjection.features.morningReview.effective, false);
    assert.equal(disabledProjection.features.eveningReview.effective, false);
  });

  it("validates every setting in DASHBOARD_SETTINGS & describeDashboardSettingsCatalog against openclaw.plugin.json", () => {
    const cards = new Set([...FEATURE_CARD_DEFINITIONS.map((c) => c.id), "llm-tasks"]);
    const catalog = describeDashboardSettingsCatalog();
    assert.equal(catalog.length, DASHBOARD_SETTINGS.length);
    assert.ok(catalog.length >= 150, `expected expanded catalog, saw ${catalog.length}`);

    for (const card of FEATURE_CARD_DEFINITIONS) {
      assert.ok(["core", "recall", "emotion", "consolidation", "obsidian", "runtime"].includes(card.category),
        `card ${card.id} has valid category ${card.category}`);
      assert.ok(typeof card.purpose === "string" && card.purpose.length > 0);
    }

    for (const entry of catalog) {
      assert.ok(cards.has(entry.card), `unknown card ${entry.card} for ${entry.id}`);
      assert.ok(["primary", "advanced"].includes(entry.tier), `invalid tier for ${entry.id}`);
      assert.equal(typeof entry.unit, "string");
      assert.equal(typeof entry.help, "string");
      const node = schemaNode(entry.path);
      assert.ok(node, `${entry.id} (${entry.path.join(".")}) missing in configSchema`);
      const types = [].concat(node.type ?? []);
      if (entry.type === "boolean") assert.ok(types.includes("boolean"), `${entry.id} must be boolean`);
      if (entry.type === "number") {
        assert.ok(types.includes("number") || types.includes("integer"), `${entry.id} must be numeric`);
        if (node.minimum !== undefined) assert.ok(entry.min >= node.minimum, `${entry.id} min < schema minimum`);
        if (node.maximum !== undefined) assert.ok(entry.max <= node.maximum, `${entry.id} max > schema maximum`);
      }
      if (entry.type === "enum" && Array.isArray(node.enum)) {
        for (const val of entry.values) assert.ok(node.enum.includes(val), `${entry.id} value ${val} not in schema enum`);
      }
    }

    // Explicitly forbidden settings remain absent
    for (const forbidden of ["recall.dedupJaccard", "reminders.autoExtract", "controlUi.writeActions", "security.allowedUserIds", "feature.dreamingSidecarCompat"]) {
      assert.equal(dashboardSetting(forbidden), null, `${forbidden} must not be writable`);
    }
    // Non-integer float setting works
    const minStrength = dashboardSetting("gc.minMemoryStrength");
    assert.ok(minStrength);
    assert.equal(minStrength.integer, false);
  });

  it("migrates legacy top-level morningReview/eveningReview aliases cleanly without conflict error", async () => {
    const { api, draft } = makeMutateApi({
      morningReview: { enabled: false, cron: "0 8 * * *" },
      eveningReview: { enabled: false, delivery: "silent" },
    });
    const mutate = createSettingMutator({ api, validate: resolveEffectiveConfig });

    await mutate({ id: "feature.morningReview", value: "true" });
    const cfg = draft.plugins.entries["memory-lancedb-namespaced"].config;
    assert.equal(Object.hasOwn(cfg, "morningReview"), false, "legacy alias deleted");
    assert.equal(cfg.obsidianBridge.morningReview.enabled, true);
    assert.equal(cfg.obsidianBridge.morningReview.cron, "0 8 * * *", "existing legacy field preserved");

    await mutate({ id: "obsidianBridge.eveningReview.delivery", value: "announce" });
    assert.equal(Object.hasOwn(draft.plugins.entries["memory-lancedb-namespaced"].config, "eveningReview"), false);
    assert.equal(draft.plugins.entries["memory-lancedb-namespaced"].config.obsidianBridge.eveningReview.delivery, "announce");
  });

  it("fixes reranker split-brain when enabling feature.reranker while provider is disabled", async () => {
    const { api, draft } = makeMutateApi({
      reranker: { provider: "disabled", enabled: false },
    });
    const mutate = createSettingMutator({ api, validate: resolveEffectiveConfig });
    await mutate({ id: "feature.reranker", value: "true" });
    const reranker = draft.plugins.entries["memory-lancedb-namespaced"].config.reranker;
    assert.equal(reranker.enabled, true);
    assert.equal(reranker.provider, "local-transformers");
  });

  it("tracks reranker, chatModels, modelPreparation.profile, and Jev key presence bit in pendingChanges", () => {
    const running = resolveEffectiveConfig({});
    const changed = resolveEffectiveConfig({
      reranker: { provider: "cohere", enabled: true },
      chatModels: { main: "anthropic/claude-sonnet-4-5" },
      modelPreparation: { profile: "embeddinggemma-2-768" },
      captureChunkingJev: { apiKey: "secret-never-leaked" },
    });
    const diff = pendingChanges(running, changed);
    assert.ok(diff.has("reranker"));
    assert.ok(diff.has("chat:main"));
    assert.ok(diff.has("embedding.profile"));
    assert.ok(diff.has("capture.jevKey"));
    assert.doesNotMatch(JSON.stringify([...diff]), /secret-never-leaked/);
  });
});

describe("Bindings-based agent discovery & async session pins", () => {
  const boundHostConfig = {
    bindings: [
      { agentId: "bernd", channel: "telegram" },
      { agentId: "bernhardine", channel: "telegram" },
    ],
    agents: {
      defaults: {
        workspace: "/ws/bernd",
        model: { primary: "anthropic/claude-sonnet-4-5" },
        models: {
          "anthropic/claude-sonnet-4-5": { alias: "Sonnet" },
          "openai/gpt-5": { alias: "GPT-5" },
        },
        compaction: { model: "openai/gpt-5" },
      },
      entries: {
        bernd: { name: "Bernd", workspace: "/ws/bernd" },
        bernhardine: { name: "Bernhardine", workspace: "/ws/bernhardine" },
        developer: { name: "Developer", workspace: "/ws/bernd" },
        cron: { name: "Cron", workspace: "/ws/cron" },
      },
    },
  };

  it("discovers bound chat agents without heartbeat across chatModels, subagentModels, compactionModels, and featureModels", () => {
    const chat = projectChatModels({}, boundHostConfig);
    assert.deepEqual(chat.agents.map((a) => a.id), ["bernd", "bernhardine"]);

    const subagents = projectSubagentModels({}, boundHostConfig);
    const berndGroup = subagents.workspaces.find((w) => w.id === "bernd");
    assert.deepEqual(berndGroup.agents.map((a) => a.id), ["developer"]);

    const compaction = projectCompactionModels(boundHostConfig);
    assert.deepEqual(compaction.agents.map((a) => a.id), ["bernd", "bernhardine"]);

    const matrixIds = [...dashboardAgentIds(boundHostConfig, {})];
    assert.deepEqual(matrixIds, ["bernd", "bernhardine"]);
    assert.deepEqual(projectFeatureModels({}, boundHostConfig).agents.map((a) => a.id), ["bernd", "bernhardine"]);
  });

  it("supports legacy agents.list fallback in chatModels and compactionModels", async () => {
    const listHost = {
      bindings: [{ agentId: "alpha" }],
      agents: {
        defaults: {
          models: { "anthropic/claude-sonnet-4-5": { alias: "Sonnet" } },
        },
        list: [{ id: "alpha", name: "Alpha", model: { primary: "anthropic/claude-sonnet-4-5" } }],
      },
    };
    assert.deepEqual(projectChatModels({}, listHost).agents.map((a) => a.id), ["alpha"]);
    assert.deepEqual(projectCompactionModels(listHost).agents.map((a) => a.id), ["alpha"]);

    const { api, draft } = makeMutateApi({}, listHost);
    const setCompaction = createCompactionModelMutator({ api });
    await setCompaction({ agentId: "alpha", model: "anthropic/claude-sonnet-4-5" });
    assert.equal(draft.agents.list[0].compaction.model, "anthropic/claude-sonnet-4-5");
  });

  it("prefers listSessionEntriesAsync over deprecated listSessionEntries in releaseSessionPins", async () => {
    let asyncCalled = 0;
    let syncCalled = 0;
    let patched = 0;
    const { api } = makeMutateApi({}, boundHostConfig);
    api.runtime.agent = {
      session: {
        listSessionEntriesAsync: async () => {
          asyncCalled += 1;
          return [{ sessionKey: "agent:bernd:telegram:1", entry: { model: "openai/gpt-5" } }];
        },
        listSessionEntries: () => {
          syncCalled += 1;
          return [];
        },
        patchSessionEntry: async ({ update }) => {
          patched += 1;
          update({ model: "openai/gpt-5" });
        },
      },
    };
    const mutate = createChatModelMutator({
      api,
      getHostConfig: () => boundHostConfig,
      loadModelSession: async () => ({
        isModelSelectionLocked: () => false,
        applyModelOverrideToSessionEntry: () => ({ updated: true }),
      }),
    });
    const res = await mutate({ agentId: "bernd", model: "openai/gpt-5" });
    assert.equal(asyncCalled, 1);
    assert.equal(syncCalled, 0);
    assert.equal(patched, 1);
    assert.equal(res.releasedSessions, 1);
  });
});

describe("Projection licenses, language, liveHostConfig & credentials", () => {
  it("preserves Apache-2.0 license on EmbeddingGemma 2, projects language, and uses liveHostConfig", () => {
    const profiles = embeddingDimensionProfiles({ provider: "local-transformers", model: "google/embeddinggemma-2", dimensions: 768 });
    const projection = buildControlPlaneProjection({
      config: {
        language: "en",
        reranker: { provider: "voyage", enabled: true },
        reminders: { decider: "typesafe" },
      },
      hostConfig: { agents: { entries: { main: { heartbeat: true } } } },
      liveHostConfig: {
        bindings: [{ agentId: "bernd" }],
        agents: { entries: { bernd: { name: "Bernd" } } },
      },
      embeddingDimensionProfiles: profiles,
      env: { VOYAGE_API_KEY: "voy-secret", TYPESAFE_API_KEY: "ts-secret" },
    });

    assert.equal(projection.language, "en");
    const gemma = projection.embeddingDimensionProfiles.find((p) => p.id === "local-embeddinggemma-2");
    assert.equal(gemma.license, "Apache-2.0");
    assert.deepEqual(projection.chatModels.agents.map((a) => a.id), ["bernd"]);
    // The reranker reads only the variable that apiKeyEnv names, so the default variable alone configures nothing.
    assert.deepEqual(projection.credentials.reranker, { status: "missing", source: "env_unused", path: "reranker.apiKeyEnv" });
    assert.deepEqual(projection.credentials.remindersJev, { status: "configured", source: "env_default", path: "TYPESAFE_API_KEY" });
    assert.doesNotMatch(JSON.stringify(projection), /voy-secret|ts-secret/);

    // Remote reranker is keyless when no key is set; apiKeyRef counts as configured
    const remoteProj = buildControlPlaneProjection({ config: { reranker: { provider: "remote", baseUrl: "http://127.0.0.1:8080", enabled: true } } });
    assert.equal(remoteProj.credentials.reranker.status, "not_required");
    const refProj = buildControlPlaneProjection({ config: { reranker: { provider: "jina", apiKeyRef: "jina-key-ref", enabled: true } } });
    assert.deepEqual(refProj.credentials.reranker, { status: "configured", source: "store", path: "reranker.apiKeyRef" });
  });
});

describe("Reranker full 6 providers, 18 embedding profiles & re-embedding resume/rollback", () => {
  it("covers all 7 reranker choices and per-provider key readiness", async () => {
    assert.equal(RERANKER_CHOICES.length, 7);
    assert.equal(activeRerankerChoiceId({ reranker: { provider: "jina", enabled: true } }), "jina");
    assert.equal(activeRerankerChoiceId({ reranker: { provider: "voyage", enabled: true } }), "voyage");
    assert.equal(activeRerankerChoiceId({ reranker: { provider: "remote", enabled: true } }), "remote");

    assert.equal(rerankerKeyConfigured({}, { JINA_API_KEY: "k" }, "jina"), true);
    assert.equal(rerankerKeyConfigured({}, { JINA_API_KEY: "k" }, "voyage"), false);
    assert.equal(rerankerKeyConfigured({ reranker: { apiKeyRef: "my-secret" } }, {}, "cohere"), true);
    assert.equal(rerankerKeyConfigured({}, {}, "remote"), true);
    assert.deepEqual(rerankerKeyStatus({}, { COHERE_API_KEY: "c", VOYAGE_API_KEY: "v" }), {
      cohere: true, jina: false, voyage: true, remote: true,
    });

    const remotePatch = rerankerConfigPatch(rerankerChoice("remote"), {}, { baseUrl: "https://rerank.example.com/v1", protocol: "tei", model: "bge-m3" });
    assert.equal(remotePatch.provider, "remote");
    assert.equal(remotePatch.baseUrl, "https://rerank.example.com/v1");
    assert.equal(remotePatch.protocol, "tei");
    assert.equal(remotePatch.model, "bge-m3");
    assert.throws(() => rerankerConfigPatch(rerankerChoice("remote"), {}), /requires reranker\.baseUrl/);
    assert.throws(() => rerankerConfigPatch(rerankerChoice("remote"), {}, { baseUrl: "https://user:pass@rerank.example.com" }));

    const { api, draft } = makeMutateApi({});
    const setReranker = createRerankerMutator({ api });
    await setReranker(rerankerChoice("voyage"));
    assert.equal(draft.plugins.entries["memory-lancedb-namespaced"].config.reranker.provider, "voyage");
  });

  it("exports all 18 pinned targets in EMBEDDING_PREPARATION_CATALOG", () => {
    assert.equal(EMBEDDING_PREPARATION_CATALOG.length, 18);
    const profiles = new Set(EMBEDDING_PREPARATION_CATALOG.map((e) => e.profile));
    assert.equal(profiles.size, 18);
    const gemma768 = EMBEDDING_PREPARATION_CATALOG.find((e) => e.profile === "embeddinggemma-2-768");
    assert.equal(gemma768.license, "Apache-2.0");
    assert.equal(gemma768.requiresLicenseAck, false);
    assert.equal(gemma768.defaultForNewStores, true);
    const jinaV5 = EMBEDDING_PREPARATION_CATALOG.find((e) => e.profile === "jina-v5-nano-768");
    assert.equal(jinaV5.license, "CC-BY-NC-4.0");
    assert.equal(jinaV5.requiresLicenseAck, true);
    assert.equal(jinaV5.recommended, true);
  });

  it("supports reembedding.apply batching, resume, validating guard on switch, rollback, and has() check", async () => {
    const confirmations = createConfirmationStore();
    confirmations.remember("mig-1", "tok-1");
    assert.equal(confirmations.has("mig-1"), true);
    assert.equal(confirmations.has("missing"), false);

    let state = "planned";
    let rollbackArgs = null;
    const deps = {
      confirmations,
      migrationState: () => state,
      nextMigrationId: () => "mig-rb-1",
      applyReembedding: async () => { state = "running"; return { id: "mig-1", state }; },
      resumeReembedding: async () => { state = "ready_to_switch"; return { id: "mig-1", state }; },
      validateReembedding: async () => { state = "ready_to_switch"; return { id: "mig-1", state }; },
      switchReembedding: async () => { state = "completed"; return { id: "mig-1", state }; },
      rollbackReembedding: async (req) => {
        rollbackArgs = req;
        return { record: { id: req.newMigrationId }, confirmation: { token: "tok-rb" } };
      },
    };

    const applied = await applyControlUiWriteAction({ action: "reembedding.apply", form: new URLSearchParams({ migration: "mig-1" }), mode: "all", access: "admin", deps });
    assert.deepEqual(applied, { ok: true, code: "reembedding_batch_applied" });

    // Prevent switch while state is still validating
    state = "validating";
    const blockedSwitch = await applyControlUiWriteAction({ action: "reembedding.switch", form: new URLSearchParams({ migration: "mig-1" }), mode: "all", access: "admin", deps });
    assert.deepEqual(blockedSwitch, { ok: false, code: "denied_not_ready" });

    // Resume on validating triggers validate -> ready_to_switch
    const resumed = await applyControlUiWriteAction({ action: "reembedding.resume", form: new URLSearchParams({ migration: "mig-1" }), mode: "all", access: "admin", deps });
    assert.deepEqual(resumed, { ok: true, code: "reembedding_ready" });

    // Switch succeeds once ready_to_switch
    const switched = await applyControlUiWriteAction({ action: "reembedding.switch", form: new URLSearchParams({ migration: "mig-1" }), mode: "all", access: "admin", deps });
    assert.deepEqual(switched, { ok: true, code: "reembedding_switched" });
    assert.equal(confirmations.has("mig-1"), false);

    // Rollback plans reverse migration and remembers new confirmation token
    const rb = await applyControlUiWriteAction({ action: "reembedding.rollback", form: new URLSearchParams({ migration: "mig-1" }), mode: "all", access: "admin", deps });
    assert.deepEqual(rb, { ok: true, code: "reembedding_rollback_planned" });
    assert.deepEqual(rollbackArgs, { completedId: "mig-1", newMigrationId: "mig-rb-1" });
    assert.equal(confirmations.has("mig-rb-1"), true);

    for (const code of ["reembedding_batch_applied", "reembedding_resumed", "reembedding_ready", "reembedding_rollback_planned"]) {
      assert.ok(typeof writeResultText(code) === "string" && writeResultText(code).length > 0);
    }
  });

  it("supports apiKey alias on capture.jevKey.save and structured respond() on obsidian RPCs", async () => {
    let saved = null;
    const jevRes = await applyControlUiWriteAction({
      action: "capture.jevKey.save",
      form: new URLSearchParams({ apiKey: "ts-new-key" }),
      mode: "all",
      deps: { setJevApiKey: async (req) => { saved = req; } },
    });
    assert.deepEqual(jevRes, { ok: true, code: "jev_key_saved" });
    assert.deepEqual(saved, { apiKey: "ts-new-key" });

    // Obsidian RPC respond() wrapper: structured ok and error responses
    const handlers = createObsidianVaultHandlers({
      baseDbPath: "/tmp/plur1bus-test-obsidian",
      confirmationStore: new Map(),
      resolveSessionMemoryContext: async () => ({ agentId: "main", workspaceKey: "ws" }),
      getObsidianBridgeConfig: () => ({}),
    });
    const okCalls = [];
    await handlers.detect({ params: {}, respond: (...args) => okCalls.push(args) });
    assert.equal(okCalls.length, 1);
    assert.equal(okCalls[0][0], true);
    assert.equal(typeof okCalls[0][1].obsidianDetected, "boolean");

    const errCalls = [];
    await handlers.prepare({ params: { vaultPath: "/nonexistent/path/for-test" }, respond: (...args) => errCalls.push(args) });
    assert.equal(errCalls.length, 1);
    assert.equal(errCalls[0][0], false);
    assert.equal(errCalls[0][2].code, "plur1bus_obsidian_error");

    // Direct non-respond call still returns value / throws
    const direct = await handlers.detect();
    assert.equal(typeof direct.obsidianDetected, "boolean");
    await assert.rejects(() => handlers.prepare({ vaultPath: "/nonexistent/path/for-test" }));
  });

  it("reads legacy top-level review setting via fallbackPath when unnormalized", () => {
    const setting = dashboardSetting("feature.morningReview");
    assert.equal(settingValue({ morningReview: { enabled: true } }, setting), true);
    assert.equal(settingValue({ obsidianBridge: { morningReview: { enabled: false } }, morningReview: { enabled: true } }, setting), false);
  });

  it("switches each Telegram review setting independently without changing the approval policy", async () => {
    const { api, draft } = makeMutateApi({ security: { requireModelDestructiveConfirmation: true } });
    const mutate = createSettingMutator({ api, validate: resolveEffectiveConfig });
    const entry = draft.plugins.entries["memory-lancedb-namespaced"];
    for (const key of ["mergePush", "modelButtons", "morningButtons"]) {
      const id = "review." + key;
      assert.equal(dashboardSetting(id).defaultValue, true);
      assert.equal(schemaNode(dashboardSetting(id).path).default, true);
      for (const value of [false, true]) {
        await mutate({ id, value: String(value) });
        const effective = resolveEffectiveConfig(entry.config);
        assert.equal(effective.review[key], value);
        assert.equal(effective.review[key === "mergePush" ? "modelButtons" : "mergePush"], true);
        assert.equal(effective.security.requireModelDestructiveConfirmation, true);
      }
    }
  });

  it("exposes and validates all 17 new v7.24.0 recall and embedding switches", async () => {
    const v7240Ids = [
      "embedding.cleanText.contextual",
      "embedding.encodingFormat",
      "recall.scopeArm.enabled",
      "recall.scopeArm.maxScopes",
      "recall.scopeArm.maxCandidates",
      "recall.scopeArm.timeoutMs",
      "recall.neighborExpansion.enabled",
      "recall.neighborExpansion.window",
      "recall.neighborExpansion.maxAnchorRecords",
      "recall.neighborExpansion.maxAddedRecords",
      "recall.neighborExpansion.timeoutMs",
      "recall.chronologicalGrouping",
      "recall.relativeFreshness",
      "recall.temporalSoftBoost",
      "recall.lexicalArm.germanVariants",
      "recall.adaptiveWidth.minAnchorScore",
      "recall.supersession.includeExplicitStores",
    ];
    assert.equal(DASHBOARD_SETTINGS.length, 209);
    for (const id of v7240Ids) {
      const setting = dashboardSetting(id);
      assert.ok(setting, `missing v7.24.0 switch ${id}`);
      assert.ok(schemaNode(setting.path), `schema missing ${id}`);
    }
    assert.equal(dashboardSetting("recall.temporalSoftBoost").integer, false);
    assert.equal(dashboardSetting("recall.adaptiveWidth.minAnchorScore").integer, false);
    assert.equal(dashboardSetting("embedding.cleanText.contextual").tier, "primary");
    assert.equal(dashboardSetting("embedding.encodingFormat").tier, "advanced");

    const { api, draft } = makeMutateApi({});
    const mutate = createSettingMutator({ api, validate: resolveEffectiveConfig });
    await mutate({ id: "embedding.cleanText.contextual", value: "true" });
    await mutate({ id: "embedding.encodingFormat", value: "base64" });
    await mutate({ id: "recall.scopeArm.enabled", value: "true" });
    await mutate({ id: "recall.scopeArm.maxScopes", value: "3" });
    await mutate({ id: "recall.neighborExpansion.enabled", value: "true" });
    await mutate({ id: "recall.neighborExpansion.window", value: "2" });
    await mutate({ id: "recall.chronologicalGrouping", value: "true" });
    await mutate({ id: "recall.relativeFreshness", value: "true" });
    await mutate({ id: "recall.temporalSoftBoost", value: "0.05" });
    await mutate({ id: "recall.lexicalArm.germanVariants", value: "true" });
    await mutate({ id: "recall.adaptiveWidth.minAnchorScore", value: "0.65" });
    await mutate({ id: "recall.supersession.includeExplicitStores", value: "true" });

    const cfg = draft.plugins.entries["memory-lancedb-namespaced"].config;
    assert.equal(cfg.embedding.cleanText.contextual, true);
    assert.equal(cfg.embedding.encodingFormat, "base64");
    assert.equal(cfg.recall.scopeArm.enabled, true);
    assert.equal(cfg.recall.scopeArm.maxScopes, 3);
    assert.equal(cfg.recall.neighborExpansion.enabled, true);
    assert.equal(cfg.recall.neighborExpansion.window, 2);
    assert.equal(cfg.recall.chronologicalGrouping, true);
    assert.equal(cfg.recall.relativeFreshness, true);
    assert.equal(cfg.recall.temporalSoftBoost, 0.05);
    assert.equal(cfg.recall.lexicalArm.germanVariants, true);
    assert.equal(cfg.recall.adaptiveWidth.minAnchorScore, 0.65);
    assert.equal(cfg.recall.supersession.includeExplicitStores, true);

    // Bounds enforcement for float switches
    await assert.rejects(() => mutate({ id: "recall.temporalSoftBoost", value: "0.2" }));
    await assert.rejects(() => mutate({ id: "recall.adaptiveWidth.minAnchorScore", value: "1.1" }));
  });

  it("v7.25.1 enables all 29 PLUR1BUS features and 5 v7.24.0 switches by default behind safety gates", () => {
    const defaults = manifestConfigDefaults();
    const effective = resolveEffectiveConfig({});
    const projection = buildControlPlaneProjection({
      config: effective,
      hooks: { allowConversationAccess: true },
      capabilities: { skillWorkshop: true, cronDispatch: true, reranker: true },
    });

    assert.equal(FEATURE_DEFINITIONS.length, 30);
    for (const def of FEATURE_DEFINITIONS) {
      if (def.name === "dreamingSidecarCompat") {
        assert.equal(def.defaultValue, false);
        assert.equal(projection.features[def.name].effective, false);
        continue;
      }
      assert.equal(def.defaultValue, true, `${def.name} defaultValue`);
      assert.equal(projection.features[def.name].effective, true, `${def.name} effective`);
    }

    // Legacy sidecar compat stays off; safety gates remain fail-closed.
    assert.equal(defaults.dreaming.enabled, false);
    assert.equal(defaults.merging.autoApply, false);
    assert.equal(defaults.merging.backupBeforeApply, true);
    assert.equal(defaults.merging.auditLog, true);
    assert.equal(defaults.obsidianBridge.dryRun, true);
    assert.equal(defaults.obsidianBridge.requireVaultPathConfirmation, true);
    assert.equal(defaults.obsidianBridge.autoApplyLowRisk, false);
    assert.equal(defaults.obsidianBridge.semanticGraph.proposalOnly, true);
    assert.equal(defaults.obsidianBridge.semanticGraph.mutateMemory, false);
    assert.equal(defaults.obsidianBridge.morningReview.status, "pending_setup");
    assert.equal(defaults.obsidianBridge.eveningReview.status, "pending_setup");
    assert.equal(defaults.emotion.t3.onlyWhenProviderAvailable, true);
    assert.equal(defaults.emotion.t3.fallbackOnError, true);
    assert.equal(defaults.reranker.fallbackOnError, true);

    // 5 v7.24.0 recall & embedding switches default to true in schema, effective config, dashboard catalog, and recommendedProfile.
    const v7240Defaults = [
      ["recall.scopeArm.enabled", effective.recall.scopeArm.enabled],
      ["recall.neighborExpansion.enabled", effective.recall.neighborExpansion.enabled],
      ["recall.chronologicalGrouping", effective.recall.chronologicalGrouping],
      ["recall.relativeFreshness", effective.recall.relativeFreshness],
    ];
    for (const [id, val] of v7240Defaults) {
      assert.equal(val, true, `${id} effective`);
      assert.equal(dashboardSetting(id).defaultValue, true, `${id} dashboard default`);
      assert.equal(settingValue({}, dashboardSetting(id)), true, `${id} settingValue({})`);
    }
    // 7.25.3: contextual changes stored vectors, so it stays off unless explicitly true.
    assert.equal(effective.embedding?.cleanText?.contextual, undefined);
    assert.equal(dashboardSetting("embedding.cleanText.contextual").defaultValue, false);
    assert.equal(settingValue({}, dashboardSetting("embedding.cleanText.contextual")), false);
    const rec = recommendedProfile();
    assert.equal(rec.recall.decisionTrace.enabled, true);
    assert.equal(rec.recall.semanticCompression.enabled, true);
    assert.equal(rec.recall.scopeArm.enabled, true);
    assert.equal(rec.recall.neighborExpansion.enabled, true);
    assert.equal(rec.recall.chronologicalGrouping, true);
    assert.equal(rec.recall.relativeFreshness, true);
    assert.equal(rec.conversationReactivationRecall.enabled, true);
    assert.equal(rec.embedding?.cleanText?.contextual, undefined);

    // safeProfile still explicitly disables mutating/advanced features.
    const safe = safeProfile();
    assert.equal(safe.merging.enabled, false);
    assert.equal(safe.dailyConsolidation.enabled, false);
    assert.equal(safe.skillMiner.enabled, false);
    assert.equal(safe.obsidianBridge.enabled, false);
    assert.equal(safe.obsidianBridge.morningReview.enabled, false);
    assert.equal(safe.obsidianBridge.eveningReview.enabled, false);
    assert.equal(safe.reranker.enabled, false);
    assert.equal(safe.emotion.t3.enabled, false);

    // Explicit cleanText.enabled: false suppresses contextual headers even when contextual is true.
    assert.deepEqual(
      resolveEmbeddingCleanTextConfig({ enabled: false, contextual: true }),
      { enabled: false, stripSpeaker: false },
    );

    // Pending setup detection does not escalate default-on reviews/bridge to warn unless explicitly enabled.
    const defaultPending = detectPendingFeatures(effective, { rawConfig: {} });
    assert.ok(defaultPending.length >= 3);
    assert.ok(defaultPending.every((p) => p.explicit === false));
    const explicitPending = detectPendingFeatures(effective, { rawConfig: { obsidianBridge: { enabled: true } } });
    assert.equal(explicitPending.find((p) => p.feature === "obsidianBridge")?.explicit, true);
    assert.equal(explicitPending.find((p) => p.feature === "morningReview")?.explicit, false);
  });
});
