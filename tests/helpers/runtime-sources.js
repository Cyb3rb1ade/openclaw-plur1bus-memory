/**
 * tests/helpers/runtime-sources.js
 *
 * One place that knows where the plugin's runtime source files live.
 *
 * A dozen guards read `index.js` as *text* and assert on call sites rather
 * than behaviour. PR-03 moved most of those call sites into `engine/**` and
 * `adapter/openclaw/**`, and each move meant editing a hand-maintained list of
 * file paths in every one of those guards — Tasks 13 to 17 each edited the
 * same lists again. This helper holds the list once.
 *
 * `readRuntimeSources()` returns the file *contents*, not paths:
 *
 *   const { index, engine, adapter, all } = readRuntimeSources();
 *   assert.match(engine.captureTurn, /…/);
 *   assert.ok(all.some((source) => /…/.test(source)));
 *
 * `all` is `[index, ...every engine module, ...every adapter module, ...LIB_PATHS]`,
 * in that order, and is what a guard should reduce over when a call site may
 * live in any of them.
 *
 * The map is checked against the tree on every call: adding a module under
 * `engine/` or `adapter/openclaw/` without listing it here throws, so a new
 * module cannot quietly fall outside every source guard.
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Host-neutral engine modules, by short name. */
const ENGINE_PATHS = Object.freeze({
  assemblePromptContext: "engine/recall/assemble-prompt-context.js",
  captureTurn: "engine/capture/capture-turn.js",
  reminderCapture: "engine/capture/reminder-capture.js",
  lightDreamIdentity: "engine/capture/light-dream-identity.js",
  postTurnWork: "engine/capture/post-turn-work.js",
  turnReplayGuard: "engine/capture/turn-replay-guard.js",
  checkpointStore: "engine/checkpoint/checkpoint-store.js",
  engineConfigSchema: "engine/config/engine-config-schema.js",
  liveConfig: "engine/config/live-config.js",
  events: "engine/events.js",
  principal: "engine/identity/principal.js",
  memoryOpsContext: "engine/memory-ops/context.js",
  memoryOpsErrors: "engine/memory-ops/errors.js",
  memoryOpsRead: "engine/memory-ops/read.js",
  memoryOpsWrite: "engine/memory-ops/write.js",
  memoryOpsShared: "engine/memory-ops/shared.js",
  memoryOpsProposalStore: "engine/memory-ops/proposal-store.js",
  memoryOpsProposals: "engine/memory-ops/proposals.js",
  memoryOpsImportId: "engine/memory-ops/import-id.js",
  memoryOpsImportLedger: "engine/memory-ops/import-ledger.js",
  memoryOpsImportLock: "engine/memory-ops/import-lock.js",
  memoryOpsImport: "engine/memory-ops/import.js",
  memoryOpsRebindLedger: "engine/memory-ops/rebind-ledger.js",
  memoryOpsRebind: "engine/memory-ops/rebind.js",
  memoryOpsImportDigest: "engine/memory-ops/import-digest.js",
  memoryOpsUnimportLedger: "engine/memory-ops/unimport-ledger.js",
  memoryOpsUnimport: "engine/memory-ops/unimport.js",
  memoryOpsLinkLedger: "engine/memory-ops/link-ledger.js",
  memoryOpsLink: "engine/memory-ops/link.js",
  storeAdopt: "engine/stores/adopt.js",
  adminObsidian: "engine/admin/obsidian.js",
  internalJobBodies: "engine/jobs/internal-job-bodies.js",
  jobLedger: "engine/jobs/job-ledger.js",
  jobRegistry: "engine/jobs/job-registry.js",
  jobSpecs: "engine/jobs/job-specs.js",
  memoryTools: "engine/tools/memory-tools.js",
  modelReview: "engine/tools/model-review.js",
  memoryExpand: "engine/tools/memory-expand.js",
  memoryToolOutput: "engine/tools/memory-tool-output.js",
  minimalMaintenance: "engine/recall/minimal-maintenance.js",
  plur1busCommand: "engine/commands/plur1bus-command.js",
  reviewButtons: "engine/commands/review-buttons.js",
  morningReview: "engine/commands/morning-review.js",
  mergeReview: "engine/commands/merge-review.js",
  recallResult: "engine/recall/recall-result.js",
  neoPrelude: "engine/recall/neo-prelude.js",
  recallParams: "engine/recall/recall-params.js",
  warmRecallPath: "engine/recall/warm-recall-path.js",
  systemSupplement: "engine/recall/system-supplement.js",
  remOutcome: "engine/jobs/rem-outcome.js",
  runStateMigration: "engine/jobs/run-state-migration.js",
  agentDbPool: "engine/store/agent-db-pool.js",
  commandHelpers: "engine/commands/command-helpers.js",
  constants: "engine/runtime/constants.js",
  controlHealth: "engine/store/control-health.js",
  fragmentCompactor: "engine/store/fragment-compactor.js",
  debugLog: "engine/runtime/debug-log.js",
  envConfig: "engine/runtime/env-config.js",
  knowledgeCompletion: "engine/knowledge/knowledge-completion.js",
  knowledgePending: "engine/knowledge/knowledge-pending.js",
  lancedbLoader: "engine/store/lancedb-loader.js",
  embeddingService: "engine/providers/embedding-service.js",
  modelReadiness: "engine/providers/model-readiness.js",
  legacyProviders: "engine/providers/legacy-providers.js",
  llmCalls: "engine/runtime/llm-calls.js",
  memoryDb: "engine/store/memory-db.js",
  mediaDb: "engine/store/media-db.js",
  mediaIntake: "engine/capture/media-intake.js",
  mediaEmbedJob: "engine/jobs/media-embed.js",
  mediaDescribeJob: "engine/jobs/media-describe.js",
  mediaCommand: "engine/commands/media-command.js",
  schemaVersion: "engine/store/schema-version.js",
  namespaceRecall: "engine/recall/namespace-recall.js",
  runtimeReranker: "engine/providers/runtime-reranker.js",
  semanticDiscovery: "engine/runtime/semantic-discovery.js",
  createEngine: "engine/create-engine.js",
  statusReporter: "engine/status/status-reporter.js",
  internals: "engine/internals.js",
  closeResources: "engine/lifecycle/close-resources.js",
});

/** Lib modules that source guards should see alongside engine and adapter. */
const LIB_PATHS = Object.freeze({
  subjectScopeAnchors: "lib/subject-scope-anchors.js",
});

/** OpenClaw adapter modules, by short name. */
const ADAPTER_PATHS = Object.freeze({
  captureHook: "adapter/openclaw/register-capture-hook.js",
  captureTranscriptSources: "adapter/openclaw/capture-transcript-sources.js",
  commands: "adapter/openclaw/register-commands.js",
  reviewQuestions: "adapter/openclaw/review-questions.js",
  cron: "adapter/openclaw/register-cron.js",
  gateway: "adapter/openclaw/register-gateway.js",
  joinRecall: "adapter/openclaw/join-recall.js",
  maintenanceHook: "adapter/openclaw/register-maintenance-hook.js",
  promptSupplements: "adapter/openclaw/register-prompt-supplements.js",
  recallHook: "adapter/openclaw/register-recall-hook.js",
  recallPrewarm: "adapter/openclaw/register-recall-prewarm.js",
  localDecisionArchive: "adapter/openclaw/local-decision-archive.js",
  localDecisionSupervisor: "adapter/openclaw/local-decision-supervisor.js",
  localDecision: "adapter/openclaw/register-local-decision.js",
  localInferenceSupervisor: "adapter/openclaw/local-inference-supervisor.js",
  localInference: "adapter/openclaw/register-local-inference.js",
  mediaWorker: "adapter/openclaw/register-media-worker.js",
  mediaApi: "adapter/openclaw/register-media-api.js",
  registerInstanceApi: "adapter/openclaw/register-instance-api.js",
  reminderDelivery: "adapter/openclaw/register-reminder-delivery.js",
  reminderQuestions: "adapter/openclaw/register-reminder-questions.js",
  provedTurnPrincipals: "adapter/openclaw/proved-turn-principals.js",
  tools: "adapter/openclaw/register-tools.js",
  turnRoute: "adapter/openclaw/register-turn-route.js",
  voiceMode: "adapter/openclaw/register-voice-mode.js",
  turnPrincipal: "adapter/openclaw/turn-principal.js",
  hostProbes: "adapter/openclaw/host-probes.js",
  plugin: "adapter/openclaw/plugin.js",
  configSchema: "adapter/openclaw/config-schema.js",
  obsidianReviewCronCommands: "adapter/openclaw/obsidian-review-cron-commands.js",
  afterthoughtHooks: "adapter/openclaw/afterthought-hooks.js",
  afterthoughtHost: "adapter/openclaw/afterthought-host.js",
});

function listJsFiles(relativeDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const next = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (entry.name.endsWith(".js")) out.push(next);
    }
  };
  walk(relativeDir);
  return out.sort();
}

function assertComplete(known) {
  const onDisk = [...listJsFiles("engine"), ...listJsFiles("adapter/openclaw")];
  const missing = onDisk.filter((path) => !known.has(path));
  if (missing.length > 0) {
    throw new Error(
      `tests/helpers/runtime-sources.js is out of date: ${missing.join(", ")} `
      + "is not listed, so the source guards would silently skip it. Add it to "
      + "ENGINE_PATHS or ADAPTER_PATHS.",
    );
  }
}

function read(relativePath) {
  return readFileSync(join(ROOT, ...relativePath.split("/")), "utf8");
}

/**
 * Read `index.js` and every engine and adapter module as text.
 *
 * @returns {{ index: string, engine: Record<string, string>, adapter: Record<string, string>, all: string[] }}
 */
export function readRuntimeSources() {
  assertComplete(new Set([...Object.values(ENGINE_PATHS), ...Object.values(ADAPTER_PATHS)]));
  const index = read("index.js");
  const engine = {};
  for (const [name, path] of Object.entries(ENGINE_PATHS)) engine[name] = read(path);
  const adapter = {};
  for (const [name, path] of Object.entries(ADAPTER_PATHS)) adapter[name] = read(path);
  const lib = {};
  for (const [name, path] of Object.entries(LIB_PATHS)) lib[name] = read(path);
  return {
    index,
    engine,
    adapter,
    lib,
    all: [index, ...Object.values(engine), ...Object.values(adapter), ...Object.values(lib)],
  };
}

/**
 * Absolute path of a runtime source, for tests that need the path rather
 * than the contents.
 *
 * @param {string} relativePath Repo-relative path, e.g. `engine/tools/memory-tools.js`.
 * @returns {string} Absolute path.
 */
export function runtimeSourcePath(relativePath) {
  const absolute = join(ROOT, ...relativePath.split("/"));
  if (relative(ROOT, absolute).startsWith(`..${sep}`)) throw new Error(`outside the repo: ${relativePath}`);
  return absolute;
}
