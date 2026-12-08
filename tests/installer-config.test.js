import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  applyInstallerFeaturePolicy,
  buildInstallLogEvent,
  createFeatureUpdatePlan,
  detectExistingInstall,
  parseInstallLog,
} from "../scripts/lib/installer-config.mjs";

const installerSource = readFileSync(
  new URL("../scripts/install-memory-system.sh", import.meta.url),
  "utf8",
);

describe("installer feature config policy", () => {
  it("requires explicit Jina license acceptance and emits the matching preparation profile", () => {
    const choiceStart = installerSource.indexOf("  jina)");
    const choiceEnd = installerSource.indexOf("  custom)", choiceStart);
    assert.ok(choiceStart >= 0 && choiceEnd > choiceStart, "Jina installer choice must be present");
    const choice = installerSource.slice(choiceStart, choiceEnd);
    assert.match(choice, /confirm\s+"[^"]*CC BY-NC 4\.0[^"]*"\s+"n"/);
    assert.match(choice, /JINA_LICENSE_ACCEPTED="true"/);
    assert.match(choice, /MODEL_PREPARATION_PROFILE="jina-v3-multilingual-1024"/);
    assert.match(choice, /exit 1/);

    const configStart = installerSource.indexOf('  if [[ "$JINA_LICENSE_ACCEPTED" == "true" ]]');
    const configEnd = installerSource.indexOf("\nfi\n\nPLUGIN_POLICY_INPUT", configStart);
    assert.ok(configStart >= 0 && configEnd > configStart, "plugin config generation must be present");
    const generated = installerSource.slice(configStart, configEnd);
    assert.match(generated, /--argjson model_preparation/);
    assert.match(generated, /"modelPreparation":\s*\$model_preparation/);
    assert.match(generated, /acceptNonCommercialLicense/);
  });

  it("offers EmbeddingGemma 2 (Apache-2.0) without a license question or a non-commercial preparation block", () => {
    const choiceStart = installerSource.indexOf("  gemma2)");
    const choiceEnd = installerSource.indexOf("  custom)", choiceStart);
    assert.ok(choiceStart >= 0 && choiceEnd > choiceStart, "EmbeddingGemma 2 installer choice must be present");
    const choice = installerSource.slice(choiceStart, choiceEnd);
    assert.match(choice, /EMBEDDING_LOCAL_MODEL="google\/embeddinggemma-2"/);
    assert.match(choice, /EMBEDDING_LOCAL_REVISION="daa72c51243991dfcaf9f9137d2c573d8f7790c0"/);
    assert.match(choice, /EMBEDDING_LOCAL_QUERY_PREFIX="task: search result \| query: "/);
    assert.match(choice, /EMBEDDING_LOCAL_PASSAGE_PREFIX="title: none \| text: "/);
    assert.match(choice, /EMBEDDING_DIMENSIONS=768/);
    assert.doesNotMatch(choice, /confirm\s|JINA_LICENSE_ACCEPTED|MODEL_PREPARATION_PROFILE=|exit 1/);
    assert.match(installerSource, /prompt_choice EMBEDDING_PROVIDER_MODE [^\n]*"gemma2"/);
    // EmbeddingGemma 2 is the recommendation and the default; the other choices stay available.
    assert.match(installerSource, /prompt_choice EMBEDDING_PROVIDER_MODE [^\n]* "gemma2" "gemma2" "jina5" "openai" "local" "jina" "custom"/);
    const list = installerSource.slice(installerSource.indexOf('info "Embedding-Provider-Auswahl:"'), installerSource.indexOf("prompt_choice EMBEDDING_PROVIDER_MODE"));
    assert.match(list, /1\) Local google\/embeddinggemma-2 — empfohlen/);
    assert.match(list, /2\) Local JinaAI jina-embeddings-v5-text-nano — wählbar/);
    assert.match(list, /4\) Local multilingual-e5-small/);
    assert.equal((list.match(/empfohlen/g) ?? []).length, 1, "only one option is recommended");
  });

  it("leaves chat model selection to OpenClaw and never copies the merging route into Schicht 1.5", () => {
    const promptStart = installerSource.indexOf('if confirm "LLM-Merging aktivieren?');
    const promptEnd = installerSource.indexOf("\nfi\n\nelse", promptStart);
    assert.ok(promptStart >= 0 && promptEnd > promptStart, "merging prompt block must be present");
    const promptBlock = installerSource.slice(promptStart, promptEnd);
    assert.doesNotMatch(promptBlock, /MERGING_(?:MODEL|BASEURL|KEY|DISABLE_THINKING|USER_AGENT)/);
    assert.doesNotMatch(promptBlock, /explizites Modell|OpenAI-kompatibler Chat-Completions-Endpunkt/i);

    const routeStart = installerSource.indexOf("  # Merging-Block aufbauen");
    const routeEnd = installerSource.indexOf("  # Embedding Fallback Block", routeStart);
    assert.ok(routeStart >= 0 && routeEnd > routeStart, "generated chat route block must be present");
    const routeBlock = installerSource.slice(routeStart, routeEnd);
    assert.doesNotMatch(routeBlock, /MERGING_(?:MODEL|BASEURL|KEY|DISABLE_THINKING|USER_AGENT)/);
    assert.doesNotMatch(routeBlock, /\"(?:model|baseUrl|apiKey|headers|disableThinking)\"/);
    assert.match(routeBlock, /SCHICHT15_BLOCK/);
  });

  it("preserve changes only the mandatory conversation-hook permission", () => {
    for (const original of [
      {},
      { enabled: true },
      { enabled: false, config: { reranker: { enabled: false } } },
    ]) {
      const entry = applyInstallerFeaturePolicy(original, { mode: "preserve" });
      assert.deepEqual(entry, {
        ...original,
        hooks: { allowConversationAccess: true },
      });
      assert.notEqual(entry, original);
    }
  });

  it("preserve retains provider, path, runtime, rollback, and feature opt-outs", () => {
    const original = {
      enabled: false,
      config: {
        baseDbPath: "/custom/memory",
        embedding: {
          provider: "local-transformers",
          local: { model: "intfloat/multilingual-e5-small", dimensions: 384 },
        },
        reranker: { enabled: false, timeoutMs: 9999 },
        runtime: { recallCacheTtlMs: 77, recallCacheMaxEntries: 4 },
      },
      rollback: { previousBackend: "memory-lancedb", backup: "/backup/state" },
    };
    const entry = applyInstallerFeaturePolicy(original, { mode: "preserve" });

    assert.deepEqual(entry, {
      ...original,
      hooks: { allowConversationAccess: true },
    });
    assert.equal(entry.enabled, false);
    assert.equal(entry.config.reranker.enabled, false);
    assert.equal(entry.config.runtime.recallCacheTtlMs, 77);
    assert.deepEqual(entry.rollback, original.rollback);
  });

  it("explicit Safe creates/enables an entry and applies only schema-valid Safe", () => {
    const entry = applyInstallerFeaturePolicy(
      {
        enabled: false,
        config: {
          embedding: { provider: "openai", apiKey: "${OPENAI_API_KEY}", model: "text-embedding-3-large" },
          baseDbPath: "/openclaw/memory/lancedb-namespaced",
        },
      },
      { mode: "safe", confirmedAt: "2026-07-19T12:00:00.000Z" },
    );

    assert.equal(entry.enabled, true);
    assert.equal(entry.config.autoCapture, true);
    assert.equal(entry.config.autoRecall, true);
    assert.equal(entry.config.reranker.enabled, false);
    assert.equal(entry.config.merging.enabled, false);
    assert.equal(entry.config.skillMiner.enabled, false);
    assert.equal(entry.config.dailyConsolidation.enabled, false);
    assert.equal(entry.config.criticalPush.enabled, false);
    assert.equal(entry.config.obsidianBridge.allowWrite, false);
    assert.equal(entry.config.obsidianBridge.dryRun, true);
    assert.equal(entry.config.setupProfile, "safe");
    assert.equal(entry.config.featuresConfirmedAt, "2026-07-19T12:00:00.000Z");
    assert.deepEqual(entry.config.embedding, {
      provider: "openai",
      apiKey: "${OPENAI_API_KEY}",
      model: "text-embedding-3-large",
      cleanText: { contextual: true },
    });
  });

  it("explicit Recommended enables missing advanced features but preserves opt-outs", () => {
    const entry = applyInstallerFeaturePolicy(
      {
        enabled: true,
        config: {
          baseDbPath: "/custom/memory",
          reranker: { enabled: false, timeoutMs: 9999 },
          temporalContext: { enabled: false },
        },
      },
      { mode: "recommended", confirmedAt: "2026-07-19T12:00:00.000Z" },
    );

    assert.equal(entry.config.baseDbPath, "/custom/memory");
    assert.equal(entry.config.reranker.enabled, false);
    assert.equal(entry.config.reranker.timeoutMs, 5000);
    assert.equal(entry.config.temporalContext.enabled, false);
    assert.equal(entry.config.dailyConsolidation.enabled, true);
    assert.equal(entry.config.obsidianBridge.enabled, true);
    assert.equal(entry.config.merging.autoApply, false);
    assert.equal(entry.config.setupProfile, "recommended");
    assert.equal(entry.config.featuresConfirmedAt, "2026-07-19T12:00:00.000Z");
  });

  it("migrates legacy config.hooks only for explicit profile application", () => {
    const legacyHooks = { allowConversationAccess: false, timeouts: { agent_end: 1234 } };
    const migrated = applyInstallerFeaturePolicy(
      { enabled: true, config: { hooks: legacyHooks } },
      { mode: "safe", confirmedAt: "2026-07-19T12:00:00.000Z" },
    );
    assert.equal(migrated.hooks.allowConversationAccess, true);
    assert.equal(migrated.hooks.timeouts.agent_end, 1234);
    assert.equal(Object.hasOwn(migrated.config, "hooks"), false);

    const explicitHooks = { allowConversationAccess: true };
    const retained = applyInstallerFeaturePolicy(
      { enabled: true, hooks: explicitHooks, config: { hooks: legacyHooks } },
      { mode: "recommended", confirmedAt: "2026-07-19T12:00:00.000Z" },
    );
    assert.equal(retained.hooks.allowConversationAccess, true);
    assert.equal(Object.hasOwn(retained.config, "hooks"), false);
  });

  it("always enables required conversation access while preserving other explicit hook values", () => {
    for (const mode of ["safe", "recommended"]) {
      const fresh = applyInstallerFeaturePolicy({}, { mode });
      assert.deepEqual(fresh.hooks, {
        allowConversationAccess: true,
        allowPromptInjection: true,
        timeouts: { before_prompt_build: 90000, agent_end: 60000 },
      });
    }

    const explicit = applyInstallerFeaturePolicy(
      {
        hooks: {
          allowConversationAccess: false,
          allowPromptInjection: false,
          timeouts: { before_prompt_build: 123, agent_end: 456, custom: 789 },
        },
      },
      { mode: "safe" },
    );
    assert.deepEqual(explicit.hooks, {
      allowConversationAccess: true,
      allowPromptInjection: false,
      timeouts: { before_prompt_build: 123, agent_end: 456, custom: 789 },
    });

    const legacy = applyInstallerFeaturePolicy(
      {
        config: {
          hooks: {
            allowConversationAccess: false,
            timeouts: { agent_end: 1234 },
          },
        },
      },
      { mode: "recommended" },
    );
    assert.deepEqual(legacy.hooks, {
      allowConversationAccess: true,
      allowPromptInjection: true,
      timeouts: { before_prompt_build: 90000, agent_end: 1234 },
    });
  });

  it("plans around legacy config.hooks in preserve mode while enforcing top-level access", () => {
    const legacyHooks = { allowConversationAccess: false };
    const config = { hooks: legacyHooks, reranker: { enabled: false } };
    const original = { enabled: false, config };

    assert.deepEqual(applyInstallerFeaturePolicy(original, { mode: "preserve" }), {
      ...original,
      hooks: { allowConversationAccess: true },
    });
    const plan = createFeatureUpdatePlan({
      existingPluginEntry: original,
      existingPluginConfig: config,
      proposedPluginConfig: config,
      mode: "preserve",
    });

    assert.equal(plan.after.missing.length, 0);
    assert.equal(Object.hasOwn(plan.afterConfig, "hooks"), false);
    assert.deepEqual(original.config.hooks, legacyHooks);
  });

  for (const mode of ["fresh", "force", "enable-all"]) {
    it(`rejects implicit ${mode} activation inside the helper`, () => {
      assert.throws(
        () => applyInstallerFeaturePolicy({}, { mode }),
        /preserve|safe|recommended/,
      );
    });
  }
});

describe("installer install log planning", () => {
  it("detects existing installs from either config or the install log", () => {
    const log = `${JSON.stringify({ kind: "plur1bus_install", schemaVersion: 1, featureSummary: { active: ["autoCapture"] } })}\n`;

    assert.deepEqual(detectExistingInstall({ existingPluginEntry: null, installLogContent: "" }).detectedBy, {
      config: false,
      log: false,
    });
    assert.equal(detectExistingInstall({ existingPluginEntry: { enabled: true }, installLogContent: "" }).isUpdate, true);
    assert.equal(detectExistingInstall({ existingPluginEntry: null, installLogContent: log }).isUpdate, true);
  });

  it("parses valid install-log lines and ignores unrelated or malformed lines", () => {
    const parsed = parseInstallLog([
      "not json",
      JSON.stringify({ kind: "other_event" }),
      JSON.stringify({ kind: "plur1bus_install", schemaVersion: 1, featureSummary: { active: ["autoRecall"] } }),
    ].join("\n"));

    assert.equal(parsed.events.length, 1);
    assert.deepEqual(parsed.lastEvent.featureSummary.active, ["autoRecall"]);
    assert.equal(parsed.ignoredLines, 2);
  });

  it("summarizes update changes before prompting the user", () => {
    const plan = createFeatureUpdatePlan({
      existingPluginConfig: {
        reranker: { enabled: false },
        temporalContext: { enabled: false },
      },
      proposedPluginConfig: {
        reranker: { enabled: false },
        temporalContext: { enabled: false },
      },
      installLogContent: JSON.stringify({ kind: "plur1bus_install", schemaVersion: 1 }),
      mode: "preserve",
    });

    assert.equal(plan.isUpdate, true);
    assert.equal(plan.detectedBy.log, true);
    assert.equal(plan.newlyActivated.some((feature) => feature.key === "dailyConsolidation"), true);
    assert.ok(plan.preservedDisabled.some((feature) => feature.key === "reranker"));
    assert.ok(plan.preservedDisabled.some((feature) => feature.key === "temporalContext"));
    assert.equal(plan.after.missing.length, 0);
  });

  it("uses preserve policy in update plans so explicit opt-outs are not reported as reactivated", () => {
    const config = {
      reranker: { enabled: true },
      emotion: {
        t2: { enabled: false },
        t3: { enabled: false },
      },
      metaCognition: {
        enabled: false,
        llmReport: false,
      },
    };

    const plan = createFeatureUpdatePlan({
      existingPluginEntry: { enabled: true, config },
      existingPluginConfig: config,
      proposedPluginConfig: config,
      mode: "preserve",
    });

    assert.ok(plan.preservedDisabled.some((feature) => feature.key === "emotionT2"));
    assert.ok(plan.preservedDisabled.some((feature) => feature.key === "emotionT3"));
    assert.ok(plan.preservedDisabled.some((feature) => feature.key === "metaCognition"));
    assert.ok(plan.preservedDisabled.some((feature) => feature.key === "metaCognitionLlmReport"));
    assert.equal(plan.reactivated.some((feature) => feature.key === "emotionT2"), false);
    assert.equal(plan.reactivated.some((feature) => feature.key === "metaCognition"), false);
  });

  it("treats an existing plugin entry with empty config as an update", () => {
    const plan = createFeatureUpdatePlan({
      existingPluginEntry: { enabled: true, config: {} },
      existingPluginConfig: {},
      proposedPluginConfig: {},
      installLogContent: "",
      mode: "preserve",
    });

    assert.equal(plan.isUpdate, true);
    assert.equal(plan.detectedBy.config, true);
  });

  it("builds a secret-free install event for the append-only ledger", () => {
    const event = buildInstallLogEvent({
      packageVersion: "6.8.1",
      installMode: "update",
      featureMode: "preserve",
      detectedBy: { config: true, log: true },
      beforeConfig: { reranker: { enabled: false } },
      reminderModel: { choice: "jev", status: "configured", apiKey: "sk-secret" },
      afterConfig: {
        embedding: { apiKey: "sk-secret" },
        reminders: { jev: { apiKey: "sk-secret" } },
        reranker: { enabled: false },
        temporalContext: { enabled: true },
      },
      createdAt: "2026-06-27T00:00:00.000Z",
    });

    const serialized = JSON.stringify(event);
    assert.equal(event.kind, "plur1bus_install");
    assert.equal(event.packageVersion, "6.8.1");
    assert.deepEqual(event.reminderModel, { choice: "jev", status: "configured" });
    assert.equal(event.dataSafety.memoryDataDeleted, false);
    assert.ok(event.featureSummary.active.includes("temporalContext"));
    assert.ok(event.featureSummary.disabled.includes("reranker"));
    assert.equal(serialized.includes("sk-secret"), false);
    assert.equal(serialized.includes("apiKey"), false);
  });
});
