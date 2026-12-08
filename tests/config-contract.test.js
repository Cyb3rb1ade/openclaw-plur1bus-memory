import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  ConfigContractError,
  PLUGIN_CONFIG_PATH,
  manifestConfigDefaults,
  resolveEffectiveConfig,
  validatePluginConfig,
} from "../lib/setup/config-contract.js";
import { isQuietHour, validateHourWindow, validateTimeZone } from "../lib/time-window.js";
import { applyFeatureProfile, recommendedProfile, safeProfile } from "../lib/setup/feature-profiles.js";

function assertConfigError(run, configPath, pattern = /invalid/i) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof ConfigContractError);
    assert.equal(error.name, "ConfigContractError");
    assert.equal(error.code, "INVALID_PLUGIN_CONFIG");
    assert.equal(error.configPath, configPath);
    assert.match(error.message, pattern);
    return true;
  });
}

describe("manifest-derived configuration contract", () => {
  it("accepts the expand tool switch without materializing it in setup defaults", () => {
    assert.doesNotThrow(() => validatePluginConfig({ recall: { expandTool: { enabled: false } } }));
    assert.throws(() => validatePluginConfig({ recall: { expandTool: { enabled: "false" } } }), ConfigContractError);
    assert.equal(Object.hasOwn(manifestConfigDefaults().recall, "expandTool"), false);
    for (const profile of [recommendedProfile(), safeProfile()]) {
      const { config } = applyFeatureProfile({}, profile).plugins.entries["memory-lancedb-namespaced"];
      assert.equal(Object.hasOwn(config.recall ?? {}, "expandTool"), false, profile.setupProfile);
    }
  });

  it("materializes v7.25.1 all-on manifest defaults behind safety gates", () => {
    const cfg = manifestConfigDefaults();

    assert.equal(cfg.autoCapture, true);
    assert.equal(cfg.autoRecall, true);
    assert.equal(cfg.reranker.enabled, true);
    assert.equal(cfg.reranker.timeoutMs, 5000);
    assert.equal(cfg.reranker.fallbackOnError, true);
    assert.equal(cfg.merging.enabled, true);
    assert.equal(cfg.merging.autoApply, false);
    assert.equal(cfg.skillMiner.enabled, true);
    assert.equal(cfg.dailyConsolidation.enabled, true);
    assert.equal(cfg.obsidianBridge.enabled, true);
    assert.equal(cfg.obsidianBridge.dryRun, true);
    assert.equal(cfg.obsidianBridge.requireVaultPathConfirmation, true);
    assert.equal(cfg.obsidianBridge.morningReview.enabled, true);
    assert.equal(cfg.obsidianBridge.morningReview.status, "pending_setup");
    assert.equal(cfg.obsidianBridge.eveningReview.enabled, true);
    assert.equal(cfg.obsidianBridge.eveningReview.status, "pending_setup");
    assert.equal(cfg.emotion.t3.enabled, true);
    assert.equal(cfg.emotion.t3.onlyWhenProviderAvailable, true);
    assert.equal(cfg.dreaming.enabled, false);
    assert.equal(cfg.runtime.recallCacheTtlMs, 120_000);
    assert.equal(cfg.runtime.recallCacheMaxEntries, 128);
  });

  // R16 (Abschluss-Review, Critical 1): das Flag muss den Config-Vertrag
  // tatsächlich durchlaufen — der Root-Schema-Knoten hat
  // additionalProperties:false, ein unregistrierter Top-Level-Key würde
  // sonst entweder beim Validieren geworfen (auf einer echten Deploy-Config)
  // oder beim Materialisieren stillschweigend verworfen, je nachdem wo er
  // auftaucht. Beides macht das in lib/memory-dynamics.js/index.js gelesene
  // Flag zu totem Code.
  it("registers memoryDynamics.flashbulbEncoding in the config contract, default off", () => {
    assert.equal(manifestConfigDefaults().memoryDynamics.flashbulbEncoding, false);
    assert.equal(resolveEffectiveConfig({}).memoryDynamics.flashbulbEncoding, false);
    assert.equal(
      resolveEffectiveConfig({ memoryDynamics: { flashbulbEncoding: true } }).memoryDynamics.flashbulbEncoding,
      true,
    );
    assertConfigError(
      () => validatePluginConfig({ memoryDynamics: { flashbulbEncoding: "yes" } }),
      `${PLUGIN_CONFIG_PATH}.memoryDynamics.flashbulbEncoding`,
      /boolean/,
    );
    assertConfigError(
      () => validatePluginConfig({ memoryDynamics: { unexpectedKey: true } }),
      `${PLUGIN_CONFIG_PATH}.memoryDynamics.unexpectedKey`,
      /unknown/,
    );
  });

  it("preserves explicit values and never mutates the raw input", () => {
    const raw = {
      baseDbPath: "/custom/db",
      embedding: { provider: "openai", model: "text-embedding-3-large", dimensions: 3072 },
      reranker: { enabled: false, timeoutMs: 9_999 },
      runtime: { recallCacheTtlMs: 77, recallCacheMaxEntries: 3 },
      setupProfile: "safe",
      featuresConfirmedAt: "2026-07-19T00:00:00.000Z",
    };
    const before = structuredClone(raw);
    const cfg = resolveEffectiveConfig(raw);

    assert.deepEqual(raw, before);
    assert.notEqual(cfg, raw);
    assert.equal(cfg.baseDbPath, "/custom/db");
    assert.equal(cfg.reranker.enabled, false);
    assert.equal(cfg.reranker.timeoutMs, 9_999);
    assert.equal(cfg.runtime.recallCacheTtlMs, 77);
    assert.equal(cfg.runtime.recallCacheMaxEntries, 3);
    assert.equal(cfg.setupProfile, "safe");
    assert.equal(cfg.featuresConfirmedAt, "2026-07-19T00:00:00.000Z");
  });

  it("validates the strict Decision Trace object and reserved false aliases", () => {
    const valid = resolveEffectiveConfig({
      recall: {
        decisionTrace: {
          enabled: true,
          includeInPrompt: true,
          maxCandidates: 7,
          maxTextPreviewChars: 80,
          persist: false,
          visibleHints: false,
        },
      },
    });
    assert.deepEqual(valid.recall.decisionTrace, {
      enabled: true,
      includeInPrompt: true,
      maxCandidates: 7,
      maxTextPreviewChars: 80,
      persist: false,
      visibleHints: false,
    });

    assertConfigError(
      () => validatePluginConfig({ recall: { decisionTrace: { enabled: "yes" } } }),
      `${PLUGIN_CONFIG_PATH}.recall.decisionTrace.enabled`,
      /boolean/,
    );
    assertConfigError(
      () => validatePluginConfig({ recall: { decisionTrace: { unknown: true } } }),
      `${PLUGIN_CONFIG_PATH}.recall.decisionTrace.unknown`,
      /unknown/,
    );
    for (const key of ["persist", "visibleHints"]) {
      assertConfigError(
        () => validatePluginConfig({ recall: { decisionTrace: { [key]: true } } }),
        `${PLUGIN_CONFIG_PATH}.recall.decisionTrace.${key}`,
        /false/,
      );
    }
  });

  it("makes the safe FA-06 runtime fields schema-reachable", () => {
    const cfg = resolveEffectiveConfig({
      replyOutcomeTracking: { enabled: false, maxAgeMs: 1_000, maxMemoryIds: 2 },
      dreaming: { narrative: { enabled: false, temperature: 0.4, storeAsMemory: false, importanceMax: 0.3 } },
      reminders: { deliveryMode: "webhook", webhookUrl: "${REMINDER_WEBHOOK}" },
      embeddingBatchSize: 4,
      language: "en",
      timezone: null,
      metaCognition: { sessionThreshold: 12, intervalDays: 2 },
    });

    assert.equal(cfg.replyOutcomeTracking.enabled, false);
    assert.equal(cfg.dreaming.narrative.storeAsMemory, false);
    assert.equal(cfg.reminders.deliveryMode, "webhook");
    assert.equal(cfg.embeddingBatchSize, 4);
    assert.equal(cfg.language, "en");
    assert.equal(cfg.timezone, null);
    assert.equal(cfg.metaCognition.sessionThreshold, 12);
    assert.equal(cfg.metaCognition.intervalDays, 2);
  });

  it("constrains merge invariants and does not advertise an unwired run cap", () => {
    const cfg = manifestConfigDefaults();
    assert.equal(cfg.merging.mode, "safe-versioned");
    assert.equal(cfg.merging.autoApplyRisk, "low-only");
    assert.equal(cfg.merging.backupBeforeApply, true);
    assert.equal(cfg.merging.auditLog, true);
    assert.equal(Object.hasOwn(cfg.merging, "maxAutoApplyPerRun"), false);

    for (const [key, value] of [
      ["mode", "unsafe"],
      ["autoApplyRisk", "all"],
      ["backupBeforeApply", false],
      ["auditLog", false],
      ["maxAutoApplyPerRun", 1],
    ]) {
      assertConfigError(
        () => validatePluginConfig({ merging: { [key]: value } }),
        `${PLUGIN_CONFIG_PATH}.merging.${key}`,
      );
    }
  });

  it("accepts strict namespace routing without materializing absent defaults", () => {
    const raw = {
      namespaces: {
        activeWriteNamespace: "ns-write",
        activeRecallNamespaces: ["ns-write", "ns-read"],
        legacyReadOnlyNamespaces: ["ns-old"],
        crossNamespaceRecall: true,
      },
    };
    const cfg = resolveEffectiveConfig(raw);

    assert.deepEqual(cfg.namespaces, raw.namespaces);
    assert.equal(Object.isFrozen(cfg.namespaces), true);
    assert.equal(Object.isFrozen(cfg.namespaces.activeRecallNamespaces), true);
    assert.equal(Object.hasOwn(resolveEffectiveConfig({}), "namespaces"), false);
    assertConfigError(
      () => validatePluginConfig({ namespaces: { unknown: true } }),
      `${PLUGIN_CONFIG_PATH}.namespaces.unknown`,
      /unknown/,
    );
  });

  it("validates namespace identifier patterns at exact leaf and array-index paths", () => {
    assertConfigError(
      () => validatePluginConfig({ namespaces: { activeWriteNamespace: "../escape" } }),
      `${PLUGIN_CONFIG_PATH}.namespaces.activeWriteNamespace`,
      /pattern|match|format/i,
    );
    assertConfigError(
      () => validatePluginConfig({ namespaces: { activeRecallNamespaces: ["ok", "bad/name"] } }),
      `${PLUGIN_CONFIG_PATH}.namespaces.activeRecallNamespaces[1]`,
      /pattern|match|format/i,
    );
    assertConfigError(
      () => validatePluginConfig({ namespaces: { legacyReadOnlyNamespaces: ["ok", "bad name"] } }),
      `${PLUGIN_CONFIG_PATH}.namespaces.legacyReadOnlyNamespaces[1]`,
      /pattern|match|format/i,
    );
    assertConfigError(
      () => validatePluginConfig({ namespaces: { activeRecallNamespaces: [] } }),
      `${PLUGIN_CONFIG_PATH}.namespaces.activeRecallNamespaces`,
      /at least 1 item/i,
    );
  });

  it("validates the active reembedding generation as a closed atomic selection", () => {
    const selection = {
      activeGeneration: "generation-a",
      fingerprintId: `embedding:v1:sha256:${"a".repeat(64)}`,
      dimensions: 768,
    };
    assert.deepEqual(resolveEffectiveConfig({ reembedding: selection }).reembedding, selection);
    for (const value of [
      { ...selection, unknown: true },
      { ...selection, activeGeneration: "../escape" },
      { ...selection, fingerprintId: "moving" },
      { ...selection, dimensions: 0 },
    ]) {
      assert.throws(() => validatePluginConfig({ reembedding: value }), /reembedding/);
    }
  });

  it("accepts only closed automatic model-preparation profiles", () => {
    const selected = resolveEffectiveConfig({
      modelPreparation: {
        profile: "jina-v3-multilingual-256",
        acceptNonCommercialLicense: true,
      },
    });
    assert.deepEqual(selected.modelPreparation, {
      profile: "jina-v3-multilingual-256",
      acceptNonCommercialLicense: true,
    });
    assert.equal(Object.hasOwn(resolveEffectiveConfig({}), "modelPreparation"), false);
    assertConfigError(
      () => validatePluginConfig({ modelPreparation: { profile: "moving-main" } }),
      `${PLUGIN_CONFIG_PATH}.modelPreparation.profile`,
      /one of/i,
    );
    assertConfigError(
      () => validatePluginConfig({ modelPreparation: { profile: "e5-multilingual-384", url: "https://example.invalid" } }),
      `${PLUGIN_CONFIG_PATH}.modelPreparation.url`,
      /unknown/i,
    );
  });

  for (const forbidden of ["retroactiveInterference", "quietHours"]) {
    it(`keeps ${forbidden} schema-unreachable in B11`, () => {
      assertConfigError(
        () => validatePluginConfig({ [forbidden]: {} }),
        `${PLUGIN_CONFIG_PATH}.${forbidden}`,
        /unknown/,
      );
    });
  }

  it("normalizes equal legacy review aliases without rewriting the raw object", () => {
    const legacyReview = { enabled: true, timezone: "UTC", status: "active" };
    const raw = { morningReview: legacyReview };
    const cfg = resolveEffectiveConfig(raw);

    assert.deepEqual(cfg.obsidianBridge.morningReview, {
      ...cfg.obsidianBridge.morningReview,
      enabled: true,
      timezone: "UTC",
      status: "active",
    });
    assert.equal(Object.hasOwn(raw, "obsidianBridge"), false);

    const equal = resolveEffectiveConfig({
      morningReview: legacyReview,
      obsidianBridge: { morningReview: structuredClone(legacyReview) },
    });
    assert.equal(equal.obsidianBridge.morningReview.timezone, "UTC");
  });

  it("rejects conflicting top-level and nested review values with both exact paths", () => {
    assert.throws(
      () => resolveEffectiveConfig({
        eveningReview: { enabled: true },
        obsidianBridge: { eveningReview: { enabled: false } },
      }),
      (error) => {
        assert.equal(error?.code, "INVALID_PLUGIN_CONFIG");
        assert.match(error.message, /plugins\.entries\.memory-lancedb-namespaced\.config\.eveningReview/);
        assert.match(error.message, /plugins\.entries\.memory-lancedb-namespaced\.config\.obsidianBridge\.eveningReview/);
        return true;
      },
    );
  });

  it("validates every supported timezone path and keeps falsy local compatibility", () => {
    const valid = resolveEffectiveConfig({
      timezone: "",
      styleDirective: { timezone: null },
      afterthought: { timezone: "UTC" },
      skillMiner: { timezone: "Europe/Berlin" },
      morningReview: { timezone: "" },
      eveningReview: { timezone: null },
    });
    const nested = resolveEffectiveConfig({
      obsidianBridge: {
        morningReview: { timezone: "UTC" },
        eveningReview: { timezone: "Europe/Berlin" },
      },
    });
    assert.equal(valid.timezone, "");
    assert.equal(valid.styleDirective.timezone, null);
    assert.equal(nested.obsidianBridge.morningReview.timezone, "UTC");

    for (const [partial, suffix] of [
      [{ timezone: "Not/AZone" }, "timezone"],
      [{ styleDirective: { timezone: "   " } }, "styleDirective.timezone"],
      [{ afterthought: { timezone: 42 } }, "afterthought.timezone"],
      [{ skillMiner: { timezone: "Not/AZone" } }, "skillMiner.timezone"],
      [{ morningReview: { timezone: "Not/AZone" } }, "morningReview.timezone"],
      [{ eveningReview: { timezone: "Not/AZone" } }, "eveningReview.timezone"],
      [{ obsidianBridge: { morningReview: { timezone: "Not/AZone" } } }, "obsidianBridge.morningReview.timezone"],
      [{ obsidianBridge: { eveningReview: { timezone: "Not/AZone" } } }, "obsidianBridge.eveningReview.timezone"],
    ]) {
      assertConfigError(
        () => resolveEffectiveConfig(partial),
        `${PLUGIN_CONFIG_PATH}.${suffix}`,
        /timezone|time zone|string/,
      );
    }
  });

  it("rejects malformed objects, non-finite numbers, enums, and prototype-shaped JSON", () => {
    assertConfigError(() => validatePluginConfig([]), PLUGIN_CONFIG_PATH, /object/);
    assertConfigError(() => validatePluginConfig(null), PLUGIN_CONFIG_PATH, /object/);
    assertConfigError(
      () => validatePluginConfig({ runtime: [] }),
      `${PLUGIN_CONFIG_PATH}.runtime`,
      /object/,
    );
    assertConfigError(
      () => validatePluginConfig({ runtime: { recallTimeoutMs: Number.NaN } }),
      `${PLUGIN_CONFIG_PATH}.runtime.recallTimeoutMs`,
      /finite|number/,
    );
    assertConfigError(
      () => validatePluginConfig({ obsidianBridge: { mode: "dry-run" } }),
      `${PLUGIN_CONFIG_PATH}.obsidianBridge.mode`,
      /enum|augment|apply/,
    );
    for (const key of ["__proto__", "prototype", "constructor"]) {
      const raw = JSON.parse(`{"${key}": {"polluted": true}}`);
      assertConfigError(
        () => validatePluginConfig(raw),
        `${PLUGIN_CONFIG_PATH}.${key}`,
        /unknown|unsafe/,
      );
    }
  });
});

describe("path-aware direct time validators", () => {
  it("accepts falsy timezone values and valid IANA zones", () => {
    for (const value of [undefined, null, "", "UTC", "Europe/Berlin"]) {
      assert.equal(validateTimeZone(value, { path: "example.timezone" }), value);
    }
  });

  it("rejects invalid direct bounds with the exact leaf path", () => {
    for (const [window, leaf] of [
      [{ start: -1, end: 8 }, "start"],
      [{ start: 22, end: 24 }, "end"],
      [{ start: 1.5, end: 8 }, "start"],
      [{ start: "22", end: 8 }, "start"],
      [{ start: 22 }, "end"],
      [{ end: 8 }, "start"],
    ]) {
      assert.throws(
        () => validateHourWindow(window, { path: "example.quietHours" }),
        (error) => error?.configPath === `example.quietHours.${leaf}`,
      );
    }
  });

  it("keeps valid wrap-around behavior", () => {
    assert.deepEqual(validateHourWindow({ start: 22, end: 8 }, { path: "example.quietHours" }), { start: 22, end: 8 });
    assert.equal(isQuietHour(23, { start: 22, end: 8 }), true);
    assert.equal(isQuietHour(12, { start: 22, end: 8 }), false);
  });
});
