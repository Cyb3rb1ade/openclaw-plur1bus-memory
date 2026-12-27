/**
 * tests/engine-config-schema-openclaw.test.js — E5 Task 4: openclaw.plugin.json's
 * configSchema and configContracts.secretInputs.paths are generated from
 * engine/config/engine-config.schema.json (scripts/gen-openclaw-config-schema.mjs),
 * and --check catches drift.
 *
 * The owner's VPS runs this plugin, so the generated configSchema must validate
 * exactly as the pre-E5 manifest did: the last test compares it with the manifest
 * at 72b6697f (the E5 base) after stripping only descriptions and annotation
 * keywords, and checks that every other manifest field is unchanged. The one
 * allowed schema addition is runtime.lancedbCompaction (E5 Task 6); the one
 * allowed change elsewhere is five new sensitive uiHints (owner ruling on
 * E5-R24: the four `*.headers` maps and reminders.webhookUrl are masked, but
 * they are no secretInputs).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { closeSync, copyFileSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ENGINE_ONLY_KEYWORDS,
  ENGINE_ONLY_ROOT_KEYS,
  applyEngineSchemaToManifest,
  deriveOpenClawConfigSchema,
  deriveSecretInputPaths,
} from "../adapter/openclaw/config-schema.js";
import { loadEngineConfigSchema, readAtOf, secretInputPaths, sensitivePaths } from "../engine/config/engine-config-schema.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const MANIFEST_FILE = fileURLToPath(new URL("../openclaw.plugin.json", import.meta.url));
const SCRIPT = fileURLToPath(new URL("../scripts/gen-openclaw-config-schema.mjs", import.meta.url));
const PRE_E5_COMMIT = "72b6697f";

const readManifest = (file = MANIFEST_FILE) => JSON.parse(readFileSync(file, "utf8"));
function runGenerator(args, outputPath) {
  const stdout = openSync(outputPath, "w");
  let result;
  try {
    result = spawnSyncBounded(process.execPath, [SCRIPT, ...args], {
      cwd: REPO_ROOT, stdio: ["ignore", stdout, "inherit"],
    });
  } finally {
    closeSync(stdout);
  }
  assert.ifError(result.error);
  return { status: result.status, stdout: readFileSync(outputPath, "utf8") };
}

const SECRET_INPUTS = [
  "embedding.apiKey",
  "embedding.fallback.apiKey",
  "reminders.jev.apiKey",
  "captureChunkingJev.apiKey",
  "reranker.apiKey",
  "merging.apiKey",
  "schicht15.apiKey",
  "skillMiner.apiKey",
  "criticalPush.apiKey",
  "emotion.t3.apiKey",
];
// x-sensitive but not a secret input (E5-R24 owner ruling): masked, plain values only.
const SENSITIVE_PLAIN = [
  "embedding.routes",
  "reminders.webhookUrl",
  "merging.headers",
  "schicht15.headers",
  "skillMiner.headers",
  "criticalPush.headers",
];

/** Deep copy without `description` and the engine-only keywords, in every object node. */
function stripAnnotations(node) {
  if (Array.isArray(node)) return node.map(stripAnnotations);
  if (!node || typeof node !== "object") return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "description" || ENGINE_ONLY_KEYWORDS.includes(key)) continue;
    out[key] = stripAnnotations(value);
  }
  return out;
}

describe("openclaw.plugin.json generated from engine-config.schema.json", () => {
  it("the manifest configSchema is derived from the engine schema", () => {
    const manifest = readManifest();
    assert.deepStrictEqual(manifest.configSchema, deriveOpenClawConfigSchema(loadEngineConfigSchema()));
    const text = JSON.stringify(manifest.configSchema);
    for (const word of ["readAt", "x-tier", "x-sensitive", "x-contract"]) {
      assert.ok(!text.includes(word), `configSchema must not contain ${word}`);
    }
    for (const key of ENGINE_ONLY_ROOT_KEYS) assert.ok(!Object.hasOwn(manifest.configSchema, key), key);
    assert.equal(Object.keys(manifest.configSchema.properties).length, 64);
  });

  it("adapter-only keys stay off the engine schema and on the OpenClaw manifest", () => {
    const engine = loadEngineConfigSchema();
    const manifest = readManifest();
    assert.equal(Object.hasOwn(engine.properties, "groupReasoningFilter"), false);
    assert.equal(Object.hasOwn(engine.properties.runtime.properties, "traceRegistrations"), false);
    assert.equal(engine.properties.runtime.properties.deferPostTurnLlm.default, false);
    assert.ok(Object.hasOwn(manifest.configSchema.properties, "groupReasoningFilter"));
    assert.ok(Object.hasOwn(manifest.configSchema.properties.runtime.properties, "traceRegistrations"));
    assert.equal(manifest.configSchema.properties.runtime.properties.deferPostTurnLlm.default, true);
  });

  it("secretInputs follow the $ref secretInput nodes, not every x-sensitive path", () => {
    const schema = loadEngineConfigSchema();
    const paths = readManifest().configContracts.secretInputs.paths;
    assert.deepStrictEqual(paths, deriveSecretInputPaths(schema));
    assert.deepStrictEqual(paths, SECRET_INPUTS.map((path) => ({ path, expected: "string" })));
    assert.deepStrictEqual(paths.map((e) => e.path), secretInputPaths(schema));
    const declared = new Set(paths.map((e) => e.path));
    for (const path of SENSITIVE_PLAIN) {
      assert.ok(sensitivePaths(schema).includes(path), `${path} is x-sensitive`);
      assert.ok(!declared.has(path) && !declared.has(`${path}.*`), `${path} must not be a SecretRef surface`);
    }
  });

  it("uiHints sensitive flags agree with x-sensitive", () => {
    const { uiHints } = readManifest();
    const flagged = Object.entries(uiHints).filter(([, hint]) => hint.sensitive === true).map(([key]) => key);
    assert.deepStrictEqual(flagged, sensitivePaths());
    for (const key of Object.keys(uiHints)) assert.notEqual(readAtOf(key), null, `uiHints key ${key} is not in the schema`);
  });

  it("--check passes on the repository and fails on a drifted copy", () => {
    const dir = makeTempDir("plur1bus-manifest-");
    const output = join(dir, "stdout.log");
    const clean = runGenerator(["--check"], output);
    assert.equal(clean.status, 0, clean.stdout);

    const copy = join(dir, "openclaw.plugin.json");
    copyFileSync(MANIFEST_FILE, copy);
    const drifted = readManifest(copy);
    drifted.configSchema.properties.gc.default = "x";
    writeFileSync(copy, JSON.stringify(drifted, null, 2) + "\n");

    const check = runGenerator(["--check", "--manifest", copy], output);
    assert.equal(check.status, 1);
    assert.match(check.stdout, /out of date/);
    assert.deepStrictEqual(readManifest(copy), drifted, "--check must not write");

    const fix = runGenerator(["--manifest", copy], output);
    assert.equal(fix.status, 0, fix.stdout);
    assert.equal(readFileSync(copy, "utf8"), readFileSync(MANIFEST_FILE, "utf8"));
    assert.equal(runGenerator(["--check", "--manifest", copy], output).status, 0);
  });

  it("deriving is idempotent and leaves the input untouched", () => {
    const schema = loadEngineConfigSchema();
    const first = deriveOpenClawConfigSchema(schema);
    assert.deepStrictEqual(deriveOpenClawConfigSchema(schema), first);
    assert.ok(!Object.isFrozen(first), "the derived schema is a copy");
    assert.ok(Object.isFrozen(schema) && Object.isFrozen(schema.properties.gc));
    assert.equal(schema.properties.gc.readAt, "construction");
    assert.deepStrictEqual(Object.keys(first), ["$defs", "type", "additionalProperties", "properties"]);

    const manifest = readManifest();
    assert.deepStrictEqual(applyEngineSchemaToManifest(manifest, schema), manifest);
    assert.deepStrictEqual(Object.keys(applyEngineSchemaToManifest(manifest, schema)), Object.keys(manifest));
  });

  it("the generated manifest validates exactly as the pre-E5 manifest did", (t) => {
    const git = spawnSyncBounded("git", ["show", `${PRE_E5_COMMIT}:openclaw.plugin.json`], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (git.status !== 0) {
      t.skip(`git show ${PRE_E5_COMMIT} unavailable (shallow clone?)`);
      return;
    }
    const before = JSON.parse(git.stdout);
    const after = readManifest();
    // Allow-list of schema additions since 72b6697f (E5-R25): exactly
    // runtime.lancedbCompaction (E5 Task 6), and from the merged health-watch
    // release line healthWatch (7.18.0) and runtime.detachPostTurnWork
    // (7.18.3). Anything else must still match.
    const afterSchema = structuredClone(after.configSchema);
    // Human review is on by default. Disabling the pre-existing gate
    // still prevents the model from creating a proposal at all.
    for (const key of ["mergePush", "modelButtons", "morningButtons"]) {
      const field = afterSchema.properties.review.properties[key];
      assert.equal(field.type, "boolean");
      assert.equal(field.default, true);
      assert.match(after.uiHints["review." + key].label, /Vorschläge|vorschläge/);
      assert.match(after.uiHints["review." + key].label, /proposals|buttons/);
    }
    delete afterSchema.properties.review;
    // Only the same text disappears automatically. The former policy stays available.
    const merging = afterSchema.properties.merging.properties;
    assert.deepEqual(merging.policy.enum, ["exact", "semantic"]);
    assert.equal(merging.policy.default, "exact");
    delete merging.policy;
    assert.match(merging.autoApply.description, /only with policy semantic/);
    delete merging.autoApply.description;
    // Discovery persists explicit aliases in each workspace entry.
    const workspace = afterSchema.properties.obsidianBridge.properties.workspaces.items.properties;
    assert.deepEqual(workspace.aliases, { type: "array", items: { type: "string" } });
    delete workspace.aliases;
    // An omitted evening value inherits the morning value, an omitted discovery threshold the general one. OpenClaw writes
    // schema defaults into existing blocks, so a default here would hide the inherited value.
    const review = afterSchema.properties.obsidianBridge.properties;
    for (const [block, key, source, former] of [
      [review.eveningReview, "delivery", "morningReview.delivery", "announce"],
      [review.eveningReview, "session", "morningReview.session", "isolated"],
      [review.eveningReview, "timezone", "morningReview.timezone", "Europe/Berlin"],
      [review.graphLinks.properties.semanticDiscovery, "threshold", "graphLinks.semanticThreshold", 0.78],
    ]) {
      const setting = block.properties[key];
      assert.equal(Object.hasOwn(setting, "default"), false, source);
      assert.ok(setting.description.includes(source), source);
      delete setting.description;
      setting.default = former;
    }
    // The same for the language: a default would make an unset one look chosen to the chat commands.
    const { language } = afterSchema.properties;
    assert.equal(Object.hasOwn(language, "default"), false);
    assert.match(language.description, /Without a value/);
    Object.assign(language, before.configSchema.properties.language);
    const security = afterSchema.properties.security.properties;
    assert.equal(security.requireModelDestructiveConfirmation.type, "boolean");
    assert.equal(security.requireModelDestructiveConfirmation.default, true);
    delete security.requireModelDestructiveConfirmation;
    assert.match(security.allowModelDestructiveMemoryOps.description, /False disables both tools/);
    security.allowModelDestructiveMemoryOps.description = before.configSchema.properties.security.properties.allowModelDestructiveMemoryOps.description;
    // 7.26.0 adds exactly the experience block and lets emotion.jev.agents name any agent.
    delete afterSchema.properties.experience;
    // 7.26.2 adds exactly the decisionModel block.
    delete afterSchema.properties.decisionModel;
    // 7.27.0 adds exactly the localInference block, the embedding provider local-inference and embedding.instance.
    delete afterSchema.properties.localInference;
    // 7.27.0 media space: exactly the mediaSpace block (opt-in, off by default).
    delete afterSchema.properties.mediaSpace;
    delete afterSchema.properties.embedding.properties.instance;
    afterSchema.properties.embedding.properties.provider.enum = afterSchema.properties.embedding.properties.provider.enum.filter(value => value !== "local-inference");
    delete afterSchema.properties.embedding.properties.provider.description;
    // 7.27.0 skill workshop sync and confidence floor: exactly skillMiner.hostSync and skillMiner.autoApplyMinConfidence (both off by default).
    delete afterSchema.properties.skillMiner.properties.hostSync;
    delete afterSchema.properties.skillMiner.properties.autoApplyMinConfidence;
    // 7.27.2: only the global knowledge cap defaults. Agent rows inherit it.
    const promotion = afterSchema.properties.schicht15.properties;
    const override = promotion.agents.additionalProperties.properties.knowledgeMaxTokens;
    assert.equal(promotion.knowledgeMaxTokens.default, 32000);
    assert.equal(override.default, undefined);
    for (const limit of [promotion.knowledgeMaxTokens, override]) {
      assert.equal(limit.type, "integer");
      assert.equal(limit.minimum, 4000);
      assert.equal(limit.maximum, 128000);
    }
    assert.deepEqual(promotion.knowledgeFallbackModels.default, []);
    const models = promotion.agents.additionalProperties.properties.knowledgeFallbackModels;
    assert.equal(models.default, undefined);
    assert.deepEqual(models.items, promotion.knowledgeFallbackModels.items);
    delete promotion.knowledgeFallbackModels;
    delete promotion.knowledgeMaxTokens;
    delete promotion.agents;
    // 7.26.2 also adds recall.decisionFilter.
    delete afterSchema.properties.recall.properties.decisionFilter;
    delete afterSchema.properties.emotion.properties.jev.properties.agents.additionalProperties;
    afterSchema.properties.emotion.properties.jev.properties.agents.additionalProperties = false;
    // PR-10 adds vector-space routing only; the remaining adapter schema is frozen.
    for (const key of ["routes", "rrfK", "revision", "normalization", "dtype", "prefixScheme", "instruction"]) {
      assert.ok(Object.hasOwn(afterSchema.properties.embedding.properties, key));
      delete afterSchema.properties.embedding.properties[key];
    }
    // Contract 1.15.0 adds exactly the host secret references (apiKeyRef) and the
    // configurable HTTP reranker (baseUrl, protocol, size limits, three presets).
    for (const node of [
      afterSchema.properties.embedding,
      afterSchema.properties.merging,
      afterSchema.properties.schicht15,
      afterSchema.properties.skillMiner,
      afterSchema.properties.criticalPush,
      afterSchema.properties.emotion.properties.t3,
      afterSchema.properties.reranker,
    ]) {
      assert.ok(Object.hasOwn(node.properties, "apiKeyRef"));
      delete node.properties.apiKeyRef;
    }
    // 7.26.1 adds exactly the classify-recent look-back and per-run card cap.
    for (const key of ["lookbackHours", "maxCardsPerRun"]) {
      assert.ok(Object.hasOwn(afterSchema.properties.criticalPush.properties, key));
      delete afterSchema.properties.criticalPush.properties[key];
    }
    for (const key of ["baseUrl", "protocol", "maxDocuments", "maxRequestBytes", "maxResponseBytes"]) {
      assert.ok(Object.hasOwn(afterSchema.properties.reranker.properties, key));
      delete afterSchema.properties.reranker.properties[key];
    }
    assert.deepStrictEqual(afterSchema.properties.reranker.properties.provider.enum,
      ["cohere", "jina", "voyage", "remote", "local-transformers", "disabled"]);
    afterSchema.properties.reranker.properties.provider.enum = ["cohere", "local-transformers", "disabled"];
    assert.ok(Object.hasOwn(afterSchema.properties.runtime.properties, "lancedbCompaction"));
    delete afterSchema.properties.runtime.properties.lancedbCompaction;
    assert.ok(Object.hasOwn(afterSchema.properties.runtime.properties, "detachPostTurnWork"));
    delete afterSchema.properties.runtime.properties.detachPostTurnWork;
    assert.ok(Object.hasOwn(afterSchema.properties.runtime.properties, "traceRegistrations"));
    delete afterSchema.properties.runtime.properties.traceRegistrations;
    assert.ok(Object.hasOwn(afterSchema.properties.runtime.properties, "deferPostTurnLlm"));
    delete afterSchema.properties.runtime.properties.deferPostTurnLlm;
    assert.ok(Object.hasOwn(afterSchema.properties.dreaming.properties.narrative.properties, "diaryFromUserChats"));
    delete afterSchema.properties.dreaming.properties.narrative.properties.diaryFromUserChats;
    assert.ok(Object.hasOwn(afterSchema.properties.recall.properties, "fullTextTopRecords"));
    delete afterSchema.properties.recall.properties.fullTextTopRecords;
    assert.ok(Object.hasOwn(afterSchema.properties.recall.properties, "fullTextMaxChars"));
    delete afterSchema.properties.recall.properties.fullTextMaxChars;
    assert.ok(Object.hasOwn(afterSchema.properties.recall.properties, "expandTool"));
    delete afterSchema.properties.recall.properties.expandTool;
    assert.ok(Object.hasOwn(afterSchema.properties, "captureChunkingJev"));
    delete afterSchema.properties.captureChunkingJev;
    assert.ok(Object.hasOwn(afterSchema.properties, "groupReasoningFilter"));
    delete afterSchema.properties.groupReasoningFilter;
    assert.deepEqual(afterSchema.properties.captureChunkingMode.enum.slice().sort(), ["automatisch", "beides", "geteilt"]);
    afterSchema.properties.captureChunkingMode.enum = ["beides", "geteilt"];
    afterSchema.properties.captureChunkingMode.description = "What a split capture stores: \"beides\" keeps the original row and adds its parts next to it, \"geteilt\" stores only the parts; it has no effect when captureChunking is off.";
    assert.ok(Object.hasOwn(afterSchema.properties, "healthWatch"));
    delete afterSchema.properties.healthWatch;
    // 7.19.0 (ported): the independent Jev emotion owner, emotion.jev.
    assert.ok(Object.hasOwn(afterSchema.properties.emotion.properties, "jev"));
    delete afterSchema.properties.emotion.properties.jev;
    // EmbeddingGemma 2 (pinned dtype variants, bounded sub-batches) added exactly these two local-model options.
    const localEmbeddingProperties = afterSchema.properties.embedding.properties.local.properties;
    assert.ok(Object.hasOwn(localEmbeddingProperties, "dtype"));
    delete localEmbeddingProperties.dtype;
    assert.ok(Object.hasOwn(localEmbeddingProperties, "maxBatchSize"));
    delete localEmbeddingProperties.maxBatchSize;
    // ... and the four EmbeddingGemma 2 preparation profiles at the end of the model-preparation enum.
    const preparationProfiles = afterSchema.properties.modelPreparation.properties.profile.enum;
    const egemma2Profiles = ["embeddinggemma-2-128", "embeddinggemma-2-256", "embeddinggemma-2-512", "embeddinggemma-2-768"];
    assert.deepStrictEqual(preparationProfiles.slice(-4), egemma2Profiles);
    preparationProfiles.length -= 4;
    // 7.20.10 (ported): exactly these config keys, all without schema defaults.
    for (const [node, key] of [
      [afterSchema.properties.embedding, "cleanText"],
      [afterSchema.properties.neo.properties.recall, "maxReflections"],
      [afterSchema.properties.neo.properties.recall, "laneMinRelevance"],
      [afterSchema.properties.reranker, "maxDocChars"],
      [afterSchema.properties.recall, "qualityWeighting"],
      [afterSchema.properties.recall, "volatileStateAnnotation"],
      // 7.21.1: keyword/recent fallback and the start-up warm recall.
      [afterSchema.properties.recall, "keywordFallback"],
      [afterSchema.properties.runtime, "recallPrewarm"],
      [afterSchema.properties.recall, "mergeTurnParts"],
      // 7.21.2: origin weighting and confidentiality.
      [afterSchema.properties.recall, "contextWeighting"],
      // Lexical (full-text) candidate arm, off by default, no schema defaults.
      [afterSchema.properties.recall, "lexicalArm"],
      // Selective adaptive recall width, off by default, no schema defaults.
      [afterSchema.properties.recall, "adaptiveWidth"],
      [afterSchema.properties.recall, "supersession"],
      [afterSchema.properties.recall, "scopeDisambiguation"],
      [afterSchema, "captureGroupSpeakerContext"],
      // 7.21.16: group headers are stripped at runtime unless configured to stay.
      [afterSchema.properties.reranker, "groupHeader"],
      [afterSchema.properties.reminders, "autoExtract"],
      [afterSchema.properties.reminders, "delivery"],
      [afterSchema.properties.reminders, "deliveryMaxLateMinutes"],
      [afterSchema.properties.reminders, "decider"],
      [afterSchema.properties.reminders, "local"],
      [afterSchema.properties.reminders, "jev"],
      [afterSchema.properties.reminders, "skipWhenAgentScheduled"],
      [afterSchema.properties.reminders, "ask"],
      [afterSchema.properties.reminders, "learn"],
      // 7.24.0: opt-in base64 embedding encodingFormat, scopeArm, neighborExpansion,
      // chronological/relativeFreshness rendering, and capped bi-temporal soft boost.
      [afterSchema.properties.embedding, "encodingFormat"],
      [afterSchema.properties.recall, "scopeArm"],
      [afterSchema.properties.recall, "neighborExpansion"],
      [afterSchema.properties.recall, "chronologicalGrouping"],
      [afterSchema.properties.recall, "relativeFreshness"],
      [afterSchema.properties.recall, "temporalSoftBoost"],
      // 7.25.3: guaranteed processing share of the soft budget after the queue wait.
      [afterSchema.properties.recall, "softBudgetMinProcessingRatio"],
    ]) {
      assert.ok(Object.hasOwn(node.properties, key), key);
      delete node.properties[key];
    }
    const bridge = afterSchema.properties.obsidianBridge.properties;
    // Older configurations with 0 or a fraction must stay valid; the runtime falls back to 200.
    assert.deepEqual(bridge.maxItems, { type: "number", default: 200 });
    delete bridge.noteImportExclude;
    delete bridge.noteImportExcludeReplaceDefaults;
    // 7.21.1: the CRR timeout default moved from 50 to 250 ms.
    assert.equal(afterSchema.properties.conversationReactivationRecall.properties.timeoutMs.default, 250);
    afterSchema.properties.conversationReactivationRecall.properties.timeoutMs.default = 50;
    // 7.23.2 + 7.23.4: skillMiner.autoApply documents fail-closed host default and direct-evidence gate,
    // and skillMiner.autoApplyEvidence defaults fail-closed to "reviewed" with explicit "direct-repeated" opt-in.
    assert.match(afterSchema.properties.skillMiner.properties.autoApply.description, /missing, "propose", or "off" leaves drafts pending/);
    afterSchema.properties.skillMiner.properties.autoApply.description = before.configSchema.properties.skillMiner.properties.autoApply.description;
    assert.deepStrictEqual(afterSchema.properties.skillMiner.properties.autoApplyEvidence?.enum, ["reviewed", "direct-repeated"]);
    assert.equal(afterSchema.properties.skillMiner.properties.autoApplyEvidence?.default, "reviewed");
    delete afterSchema.properties.skillMiner.properties.autoApplyEvidence;
    // 7.25.1: all 12 previously default-false PLUR1BUS features default to true
    // behind their safety gates; legacy OpenClaw dreaming.enabled stays false.
    assert.equal(afterSchema.properties.dreaming.properties.enabled.default, false);
    for (const [node, label] of [
      [afterSchema.properties.merging.properties.enabled, "merging.enabled"],
      [afterSchema.properties.dailyConsolidation.properties.enabled, "dailyConsolidation.enabled"],
      [afterSchema.properties.skillMiner.properties.enabled, "skillMiner.enabled"],
      [afterSchema.properties.obsidianBridge.properties.enabled, "obsidianBridge.enabled"],
      [afterSchema.properties.reranker.properties.enabled, "reranker.enabled"],
      [afterSchema.properties.emotion.properties.t3.properties.enabled, "emotion.t3.enabled"],
      [afterSchema.properties.schicht15.properties.enabled, "schicht15.enabled"],
      [afterSchema.properties.recall.properties.decisionTrace.properties.enabled, "recall.decisionTrace.enabled"],
      [afterSchema.properties.recall.properties.semanticCompression.properties.enabled, "recall.semanticCompression.enabled"],
      [afterSchema.properties.conversationReactivationRecall.properties.enabled, "conversationReactivationRecall.enabled"],
      [afterSchema.properties.obsidianBridge.properties.morningReview.properties.enabled, "obsidianBridge.morningReview.enabled"],
      [afterSchema.properties.obsidianBridge.properties.eveningReview.properties.enabled, "obsidianBridge.eveningReview.enabled"],
    ]) {
      assert.equal(node.default, true, `${label} must default to true in v7.25.1`);
      node.default = false;
    }

    assert.deepStrictEqual(stripAnnotations(afterSchema), stripAnnotations(before.configSchema));
    assert.deepStrictEqual(Object.keys(afterSchema.properties), Object.keys(before.configSchema.properties));

    // 7.18.25 (ported): the Jev key dashboard is a control-UI entry right after `kind`.
    assert.deepStrictEqual(after.controlUi, { entry: "dist/control-ui/jev-key/index.js" });
    assert.deepStrictEqual(Object.keys(after).filter((key) => key !== "controlUi"), Object.keys(before));
    // Allow-list of uiHints additions since 72b6697f (E5-R24 owner ruling):
    // exactly the five plain-only sensitive paths, each sensitive and advanced.
    const afterHints = structuredClone(after.uiHints);
    delete afterHints["review.mergePush"];
    delete afterHints["review.modelButtons"];
    delete afterHints["review.morningButtons"];
    for (const path of SENSITIVE_PLAIN) {
      assert.ok(!Object.hasOwn(before.uiHints, path), `${path} was not hinted before`);
      assert.equal(afterHints[path]?.sensitive, true, path);
      assert.equal(afterHints[path]?.advanced, true, path);
      delete afterHints[path];
    }
    for (const path of ["captureChunkingJev.apiKey", "reminders.jev.apiKey"]) {
      assert.ok(!Object.hasOwn(before.uiHints, path));
      assert.equal(afterHints[path]?.sensitive, true);
      assert.equal(afterHints[path]?.advanced, true);
      delete afterHints[path];
    }
    assert.ok(!Object.hasOwn(before.uiHints, "captureGroupSpeakerContext"));
    assert.ok(Object.hasOwn(afterHints, "captureGroupSpeakerContext"));
    delete afterHints.captureGroupSpeakerContext;
    for (const path of ["schicht15.knowledgeMaxTokens", "schicht15.knowledgeFallbackModels", "schicht15.agents"]) {
      assert.equal(afterHints[path]?.advanced, true, path);
      delete afterHints[path];
    }
    // 7.27.0: two hints for the new off-by-default skillMiner keys.
    for (const path of ["skillMiner.hostSync.enabled", "skillMiner.autoApplyMinConfidence"]) {
      assert.ok(!Object.hasOwn(before.uiHints, path));
      assert.equal(afterHints[path]?.advanced, true, path);
      delete afterHints[path];
    }
    assert.match(afterHints["skillMiner.enabled"]?.help || "", /fail-closed to pending review/);
    afterHints["skillMiner.enabled"] = structuredClone(before.uiHints["skillMiner.enabled"]);
    assert.deepStrictEqual(afterHints, before.uiHints);
    assert.deepStrictEqual(Object.keys(afterHints), Object.keys(before.uiHints));
    // Allow-list of cliCommands additions since 72b6697f (HM1-R5): exactly
    // the maintenance root `plur1bus` with selftest and Decision management.
    const selftestRoot = after.cliCommands.filter((entry) => entry.name === "plur1bus");
    assert.deepStrictEqual(selftestRoot, [{ name: "plur1bus", description: "PLUR1BUS maintenance commands (selftest and decision)", hasSubcommands: true }]);
    const afterCli = after.cliCommands.filter((entry) => entry.name !== "plur1bus");
    // The release version moves with every release (HM1 Task 10); it must equal package.json, nothing else.
    assert.equal(after.version, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    // Allow-list of contracts additions: the EmbeddingGemma 2 adapter and memory_expand.
    const afterContracts = structuredClone(after.contracts);
    assert.equal(afterContracts.embeddingProviders[0], "plur1bus-embeddinggemma-2");
    afterContracts.embeddingProviders.shift();
    assert.equal(afterContracts.tools.filter(tool => tool === "memory_expand").length, 1);
    afterContracts.tools = afterContracts.tools.filter(tool => tool !== "memory_expand");
    const afterConfigContracts = structuredClone(after.configContracts);
    afterConfigContracts.secretInputs.paths = afterConfigContracts.secretInputs.paths
      .filter((entry) => !["captureChunkingJev.apiKey", "reminders.jev.apiKey"].includes(entry.path));
    const allowed = { cliCommands: afterCli, contracts: afterContracts, configContracts: afterConfigContracts };
    for (const key of Object.keys(before)) {
      if (key === "configSchema" || key === "uiHints" || key === "version") continue;
      assert.deepStrictEqual(Object.hasOwn(allowed, key) ? allowed[key] : after[key], before[key], `manifest field ${key} changed`);
    }
  });
});
