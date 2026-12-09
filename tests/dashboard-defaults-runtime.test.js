// 7.26.0: Die Standardwerte, die das Dashboard fuer unkonfigurierte Schalter
// zeigt, muessen dem entsprechen, was die Laufzeit ohne Config rechnet. Das
// Schema traegt fuer diese Schluessel bewusst keinen Default (Rollback- und
// Reranker-Tests); massgeblich ist deshalb der Resolver der Laufzeit. Die zehn
// Abweichungen aus der Analyse zu 7.25.1 sind hier festgenagelt.
import test from "node:test";
import assert from "node:assert/strict";

import { dashboardSetting, settingValue } from "../lib/dashboard-settings.js";
import { resolveContextWeightingConfig } from "../lib/recall-context.js";
import { resolveScopeDisambiguationConfig } from "../lib/subject-scope-anchors.js";
import { resolveQualityWeightingConfig } from "../lib/recall-quality.js";
import { resolveVolatileStateAnnotationConfig } from "../lib/temporal-provenance.js";
import { resolveEmbeddingCleanTextConfig } from "../lib/embedding-text.js";
import { normalizeRerankerConfig } from "../lib/providers/config-normalize.js";
import { NEO_DEFAULT_MAX_REFLECTIONS } from "../lib/neo-arch.js";
import { registerMemoryTools } from "../adapter/openclaw/register-tools.js";

const shown = (id) => settingValue({}, dashboardSetting(id));

test("Dashboard-Standard entspricht dem Resolver der Laufzeit (ohne Config)", () => {
  assert.equal(shown("recall.contextWeighting.enabled"), resolveContextWeightingConfig(undefined).enabled);
  assert.equal(shown("recall.scopeDisambiguation.enabled"), resolveScopeDisambiguationConfig(undefined).enabled);
  assert.equal(shown("recall.qualityWeighting.enabled"), resolveQualityWeightingConfig(undefined).enabled);
  assert.equal(shown("recall.volatileStateAnnotation.enabled"), resolveVolatileStateAnnotationConfig(undefined).enabled);
  assert.equal(shown("embedding.cleanText.stripSpeaker"), resolveEmbeddingCleanTextConfig(undefined).stripSpeaker);
  assert.equal(shown("neo.recall.maxReflections"), NEO_DEFAULT_MAX_REFLECTIONS);
});

test("Standard des Rerankers ohne Schluessel: Rueckfall aus, wie im Normalizer", () => {
  // Der Normalizer gibt den Rueckfall nur fuer local-transformers aus; dort gilt `?? "disabled"`.
  const normalized = normalizeRerankerConfig({ provider: "local-transformers" });
  assert.equal(normalized.fallbackProvider, "disabled");
  assert.equal(shown("reranker.fallbackProvider"), normalized.fallbackProvider);
});

test("memory_expand ist ohne Config angemeldet, und das Dashboard zeigt es als an", () => {
  const registered = [];
  registerMemoryTools({
    cfg: {},
    host: { logger: {} },
    toolFactory: () => [],
    api: { registerTool: (_factory, options) => registered.push(options), on() {}, registerHook() {} },
  });
  assert.ok(registered[0].names.includes("memory_expand"));
  assert.equal(shown("recall.expandTool.enabled"), true);
  const off = [];
  registerMemoryTools({
    cfg: { recall: { expandTool: { enabled: false } } },
    host: { logger: {} },
    toolFactory: () => [],
    api: { registerTool: (_factory, options) => off.push(options), on() {}, registerHook() {} },
  });
  assert.equal(off[0].names.includes("memory_expand"), false);
});

test("captureMaxChars und globaler Neo-Recall: Standard der Laufzeit", () => {
  assert.equal(shown("captureMaxChars"), 15000);
  assert.equal(shown("neo.recall.global.enabled"), true);
});

test("ein ausdruecklich gesetzter Wert ersetzt den Standard in der Anzeige", () => {
  assert.equal(settingValue({ recall: { expandTool: { enabled: false } } }, dashboardSetting("recall.expandTool.enabled")), false);
  assert.equal(settingValue({ captureMaxChars: 9000 }, dashboardSetting("captureMaxChars")), 9000);
});
