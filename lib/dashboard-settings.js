import { statSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { dirname } from "node:path";
import { FEATURE_DEFINITIONS } from "./feature-definitions.js";
import { resolveEffectiveConfig } from "./setup/config-contract.js";
import { temperamentPendingIds } from "./agent-temperament.js";
import { agentConfigIds, agentConfigValue } from "./featureModels.js";
import { pinnedLocalModelProfile } from "./providers/local-model-artifacts.js";
import { RERANK_PRESETS } from "./providers/reranker-remote.js";
import { hostConfigPath, readHostConfigFile } from "./store-location.js";

// Every switch the operator tab may write, in one closed table. A feature
// toggle is just a boolean setting whose canonical path comes from
// canonicalFeatureSpec(definition), so toggles and operator decisions share
// one action, one validator, one mutator and one renderer. Anything not listed
// here cannot be written from the page, whatever the form says.
//
// Deliberately absent: `dreaming.enabled` (the memory-core sidecar switch,
// which the projection comments say must stay off), `controlUi.writeActions`
// (the gate itself), `security.*`, secret-input keys, and measured scoring
// constants (like `recall.dedupJaccard`) that would invite blind fiddling.
//
// Guarded (7.25.4): a few rows below ARE listed because operators legitimately
// change them, but they weaken or widen a protection (confidentiality isolation,
// vault write approvals, audit and backup trails, unattended auto-apply, data
// caps that archive memories, where reminders are delivered, plaintext caches).
// They carry `guarded: true`: the page may change them only with operator.admin
// (`plur1bus.control.adminAction`); operator.write and the HTTP form path are
// refused with `denied_action`. `GUARDED_SETTING_IDS` is the single list.

const TOGGLE_EXCLUDED = new Set(["dreamingSidecarCompat"]);

/**
 * Ids of settings that need operator.admin. Criterion: relaxes or widens a
 * confidentiality, approval, audit or backup safeguard; lets work apply without
 * review; archives data by size or strength; changes the reminder transport;
 * or persists response text in plaintext. Keep feature.* toggles out of this
 * set: they share no config path with a guarded row (asserted in the tests).
 */
export const GUARDED_SETTING_IDS = Object.freeze(new Set([
  "recall.contextWeighting.enabled",
  "recall.contextWeighting.groupSafety",
  "recall.contextWeighting.groupSafetyStrict",
  "namespaces.crossNamespaceRecall",
  "obsidianBridge.mode",
  "obsidianBridge.dryRun",
  "obsidianBridge.allowWrite",
  "obsidianBridge.autoApplyLowRisk",
  "obsidianBridge.requireUserApproval",
  "obsidianBridge.applyApprovedOnly",
  "obsidianBridge.backupBeforeApply",
  "obsidianBridge.auditLog",
  "obsidianBridge.requireVaultPathConfirmation",
  "merging.policy",
  "merging.autoApply",
  "merging.backupBeforeApply",
  "merging.auditLog",
  "skillMiner.autoApply",
  "skillMiner.autoApplyEvidence",
  "skillMiner.autoApplyMinConfidence",
  "reminders.deliveryMode",
  "runtime.embeddingCacheScope",
  "runtime.llmResultCachePersist",
  "gc.maxDbSizeMb",
  "gc.minMemoryStrength",
]));

// Canonical path/fallback resolver kept aligned with openclaw.plugin.json
// and lib/feature-definitions.js (preserving legacy review alias fallback reads).
const CANONICAL_FEATURE_OVERRIDES = Object.freeze({
  decisionTrace: Object.freeze({
    path: Object.freeze(["recall", "decisionTrace", "enabled"]),
    defaultValue: true,
  }),
  semanticCompression: Object.freeze({
    path: Object.freeze(["recall", "semanticCompression", "enabled"]),
    defaultValue: true,
  }),
  morningReview: Object.freeze({
    path: Object.freeze(["obsidianBridge", "morningReview", "enabled"]),
    fallbackPath: Object.freeze(["morningReview", "enabled"]),
    defaultValue: true,
  }),
  eveningReview: Object.freeze({
    path: Object.freeze(["obsidianBridge", "eveningReview", "enabled"]),
    fallbackPath: Object.freeze(["eveningReview", "enabled"]),
    defaultValue: true,
  }),
});

const FEATURE_BY_NAME = new Map(FEATURE_DEFINITIONS.map((definition) => [definition.name, definition]));

/**
 * Resolve a feature definition (or name) to its canonical schema path and default.
 * @param {object|string} feature Feature definition from FEATURE_DEFINITIONS or feature name.
 * @returns {Readonly<{name: string, path: readonly string[], fallbackPath?: readonly string[], defaultValue: boolean, dependency?: string}>|null}
 */
export function canonicalFeatureSpec(feature) {
  const base = typeof feature === "string" ? FEATURE_BY_NAME.get(feature) || null : feature;
  if (!base || typeof base.name !== "string") return null;
  const override = CANONICAL_FEATURE_OVERRIDES[base.name];
  if (!override) {
    return Object.freeze({
      ...base,
      path: Object.freeze([...(Array.isArray(base.path) ? base.path : [])]),
    });
  }
  return Object.freeze({
    ...base,
    path: override.path,
    ...(override.fallbackPath ? { fallbackPath: override.fallbackPath } : {}),
    defaultValue: override.defaultValue,
  });
}

// Card per feature name, mirrored from FEATURE_CARD_DEFINITIONS so a toggle
// lands on the card that shows its state. "neo" has two cards; the toggle
// goes on the Neo Layer card.
const FEATURE_CARDS = Object.freeze({
  autoCapture: "capture", autoRecall: "recall", skillMiner: "skill-miner", featureCronSetup: "feature-cron",
  neo: "neo", obsidianBridge: "obsidian", reranker: "reranker", merging: "merging",
  dailyConsolidation: "daily-consolidation", garbageCollection: "gc", emotionTier3: "emotion-t3",
  knowledgePromotion: "knowledge-promotion", criticalPush: "critical-push", afterthought: "afterthought",
  personaVoice: "persona-voice", dreamEcho: "dream-echo", continuityEngine: "continuity",
  replyOutcomeTracking: "reply-outcome", contradictionDisclosure: "contradiction", semanticLens: "semantic-lens",
  queryRefinement: "query-refinement", decisionTrace: "decision-trace", semanticCompression: "semantic-compression",
  metaCognition: "meta-cognition", temporalContext: "temporal-context",
  conversationReactivationRecall: "reactivation", reactionNudge: "reaction-nudge",
  morningReview: "morning-review", eveningReview: "evening-review",
});

const OPT_IN_FEATURES = new Set();

const MODE_LABELS = Object.freeze({ off: "Off", shadow: "Shadow", on: "On" });

const TOGGLES = FEATURE_DEFINITIONS
  .filter((definition) => !TOGGLE_EXCLUDED.has(definition.name) && FEATURE_CARDS[definition.name])
  .map((definition) => {
    const spec = canonicalFeatureSpec(definition);
    return {
      id: `feature.${definition.name}`,
      path: spec.path,
      ...(spec.fallbackPath ? { fallbackPath: spec.fallbackPath } : {}),
      card: FEATURE_CARDS[definition.name],
      tier: "primary",
      label: "Enabled",
      type: definition.name === "reactionNudge" ? "enum" : "boolean",
      values: definition.name === "reactionNudge" ? Object.freeze(["auto", true, false]) : Object.freeze([true, false]),
      ...(definition.name === "reactionNudge"
        ? { valueLabels: Object.freeze({ auto: "Auto", true: "On", false: "Off" }) }
        : {}),
      defaultValue: definition.name === "reactionNudge" ? "auto" : spec.defaultValue,
      integer: false,
      unit: "",
      hint: definition.name === "reactionNudge"
        ? "auto follows the channel's reaction support."
        : OPT_IN_FEATURES.has(definition.name)
          ? "Off by default, unlike most features."
          : "",
    };
  });

const DECISIONS = [
  // Knowledge Promotion
  ["schicht15.maxPromotionsPerRun", "knowledge-promotion", "Promotions per run", "number",
    { tier: "primary", min: 0, max: 1000, integer: true, defaultValue: 0 },
    "KNOWLEDGE.md promotions per 24-hour window; 0 is unlimited. A low cap once blocked every promotion for weeks."],
  ["schicht15.disableThinking", "knowledge-promotion", "Disable model thinking", "boolean",
    { tier: "advanced", defaultValue: false },
    "Turns off extended thinking on reasoning models used for knowledge promotion."],

  // Skill Miner
  ["skillMiner.autoApply", "skill-miner", "Auto-apply", "enum",
    { tier: "primary", values: ["host", "on", "off"], defaultValue: "host", valueLabels: { host: "Host policy", on: "On", off: "Off" } },
    "host follows OpenClaw Skill Workshop autonomous.mode (fail-closed propose when unset); on applies eligible direct-chat skills; off keeps them all pending here."],
  ["skillMiner.autoApplyEvidence", "skill-miner", "Auto-apply evidence bar", "enum",
    { tier: "primary", values: ["reviewed", "direct-repeated"], defaultValue: "reviewed", valueLabels: { reviewed: "Reviewed only", "direct-repeated": "Direct repeated" } },
    "Minimum evidence required for unattended auto-apply; reviewed (default) stays fail-closed."],
  ["skillMiner.autoApplyMinConfidence", "skill-miner", "Auto-apply confidence floor", "number",
    { tier: "primary", min: 0, max: 1, optional: true },
    "Optional: unattended auto-apply additionally needs at least this model confidence (0 to 1). Leave empty for off. The evidence rule still applies and never gets replaced."],
  ["skillMiner.hostSync.enabled", "skill-miner", "Skill Workshop sync", "boolean",
    { tier: "advanced", defaultValue: false },
    "Reads the OpenClaw Skill Workshop change feed and list to show curator, review, agent and user changes and foreign drafts. Off by default: no additional Workshop calls."],
  ["skillMiner.hostSync.minRefreshSeconds", "skill-miner", "Workshop sync interval", "number",
    { tier: "advanced", min: 30, max: 3600, integer: true, defaultValue: 300, unit: "s" },
    "Minimum time between two Workshop reads per agent (dashboard opens and commands share it)."],
  ["skillMiner.maxPerRun", "skill-miner", "Max skills per run", "number",
    { tier: "advanced", min: 1, max: 50, integer: true, defaultValue: 5, unit: "skills" },
    "Maximum skill proposals extracted per miner run."],
  ["skillMiner.disableThinking", "skill-miner", "Disable model thinking", "boolean",
    { tier: "advanced", defaultValue: false },
    "Turns off extended thinking on reasoning models used for skill extraction."],

  // Merging
  ["merging.policy", "merging", "Automatic duplicates", "enum",
    { tier: "primary", values: ["exact", "semantic"], defaultValue: "exact", valueLabels: { exact: "Same text only", semantic: "Similar text" } },
    "Same text only keeps similar memories separate. Similar text drops near duplicates, as up to 7.29.3."],
  ["merging.autoApply", "merging", "Auto-apply merges", "boolean",
    { tier: "primary", defaultValue: false },
    "Let the model replace a stored memory by a synthesis while saving. Works only with Similar text. A backup is kept before each apply."],
  ["merging.backupBeforeApply", "merging", "Backup before merge apply", "boolean",
    { tier: "advanced", defaultValue: true, fixed: true },
    "Writes a backup copy before applying merge decisions."],
  ["merging.auditLog", "merging", "Merge audit log", "boolean",
    { tier: "advanced", defaultValue: true, fixed: true },
    "Records merge decisions and applied updates to the audit trail."],
  ["merging.disableThinking", "merging", "Disable model thinking", "boolean",
    { tier: "advanced", defaultValue: false },
    "Turns off extended thinking on reasoning models used for merge checks."],

  // Garbage Collection
  ["gc.maxMemoryCount", "gc", "Memory cap per agent", "number",
    { tier: "primary", min: 1, max: 10_000_000, integer: true, guard: "gc", unit: "cards" },
    "Active rows per agent before the weakest are archived. A value below the largest current count is refused."],
  ["gc.maxDbSizeMb", "gc", "Max database size", "number",
    { tier: "primary", min: 1, max: 1_000_000, integer: true, unit: "MB" },
    "Database size cap in megabytes. Above it, GC archives the weakest memories."],
  ["gc.minMemoryStrength", "gc", "Min memory strength", "number",
    { tier: "advanced", min: 0, max: 1, integer: false },
    "Minimum retention strength (0.0–1.0) below which GC may archive a memory."],

  // Recall Pipeline (primary controls + advanced pipeline switches)
  // Recall width. Both are operator decisions, not measured thresholds: the
  // LOCOMO runs of 20.09.2026 reached 89.2 % evidence coverage at 15 memories
  // drawn from 40 candidates, and never measured another point in the field.
  // The ceiling of 100 is the pipeline's own (recall-pipeline.js
  // hardCandidateLimit); a higher number here would not reach the search.
  ["recall.candidateTopK", "recall", "Candidates per recall", "number",
    { tier: "primary", min: 5, max: 100, integer: true, defaultValue: 40, unit: "rows" },
    "Rows the vector search fetches before ranking. The reranker picks the prompt set from these, so a wider field gives it more to choose from and costs reranking time, not context."],
  ["recall.maxPromptMemories", "recall", "Memories per prompt", "number",
    { tier: "primary", min: 5, max: 100, integer: true, defaultValue: 12, unit: "memories" },
    "Memories that reach the prompt once ranking is done. Past roughly 17000 characters the inject budget truncates the memory block, so high values buy less than they promise."],
  ["recall.supersession.timeoutMs", "recall", "Supersession timeout (ms)", "number",
    { tier: "primary", min: 10, max: 2000, integer: true, defaultValue: 150, range: true, unit: "ms" },
    "Maximum time per recall to look up superseded memories. If time runs out, the memory block stays unchanged."],
  ["recall.supersession.mode", "recall", "Supersession mode", "enum",
    { tier: "primary", values: ["off", "shadow", "on"], defaultValue: "off", valueLabels: MODE_LABELS },
    "Off skips the lookup. Shadow measures possible changes. On includes the changes in recall."],
  ["recall.supersession.backfill.enabled", "recall", "Supersession backfill", "boolean",
    { tier: "primary", defaultValue: false },
    "Gradually checks historical memories for superseding facts in the background."],
  ["recall.lexicalArm.mode", "recall", "Lexical search arm", "enum",
    { tier: "primary", values: ["off", "shadow", "on"], defaultValue: "off", valueLabels: MODE_LABELS },
    "Adds a full-text candidate arm alongside vector retrieval; off by default."],
  ["recall.decisionFilter.mode", "recall", "Recall filter (decision model)", "enum",
    { tier: "primary", values: ["off", "shadow", "on"], defaultValue: "on", valueLabels: MODE_LABELS },
    "Asks the decision model whether hits are clearly unrelated. Shadow only logs; on removes the sure cases. On by default (threshold 0.7); runs only with a decision route, and the experience level aware turns it off. Memory texts go to the decision provider."],
  ["recall.adaptiveWidth.mode", "recall", "Adaptive recall width", "enum",
    { tier: "primary", values: ["off", "shadow", "on"], defaultValue: "off", valueLabels: MODE_LABELS },
    "Selectively widens the prompt candidate window when tail candidates remain strong."],
  ["recall.contextWeighting.enabled", "recall", "Context origin weighting", "boolean",
    { tier: "primary", defaultValue: true },
    "Weights recalled memories by conversation origin and enforces confidentiality isolation."],
  ["recall.scopeDisambiguation.enabled", "recall", "Scope disambiguation", "boolean",
    { tier: "primary", defaultValue: true },
    "Boosts memories matching the active topic or scope when similar facts coexist."],
  ["recall.qualityWeighting.enabled", "recall", "Quality weighting", "boolean",
    { tier: "primary", defaultValue: true },
    "Downweights low-information or stale assistant memories during recall ranking."],
  ["recall.volatileStateAnnotation.enabled", "recall", "Volatile state annotation", "boolean",
    { tier: "primary", defaultValue: true },
    "Annotates aging memories that describe fast-changing state so replies verify them."],
  ["recall.keywordFallback.enabled", "recall", "Keyword fallback", "boolean",
    { tier: "primary", defaultValue: true },
    "Searches by keywords and recent memories when the embedding of the query is missing or arrives too late. An empty vector search does not trigger it."],
  ["recall.expandTool.enabled", "recall", "memory_expand tool", "boolean",
    { tier: "primary", defaultValue: true },
    "Exposes the on-demand memory_expand tool so agents can inspect full memory text."],
  ["recall.scopeArm.enabled", "recall", "Scope retrieval arm", "boolean",
    { tier: "primary", defaultValue: true },
    "Adds a deterministic secondary retrieval arm scoped to the active channel or conversation."],
  ["recall.neighborExpansion.enabled", "recall", "Session neighbor expansion", "boolean",
    { tier: "primary", defaultValue: true },
    "Expands top post-rerank anchors with immediate neighboring turns from the same session."],
  ["recall.chronologicalGrouping", "recall", "Chronological scope grouping", "boolean",
    { tier: "primary", defaultValue: true },
    "Orders recalled memories chronologically within each channel/session scope group."],
  ["recall.relativeFreshness", "recall", "Relative freshness markers", "boolean",
    { tier: "primary", defaultValue: true },
    "Marks grouped memories with relative scope-recency labels instead of blanket stale tags."],
  ["recall.lexicalArm.topK", "recall", "Lexical arm top-K", "number",
    { tier: "advanced", min: 1, max: 100, integer: true, defaultValue: 30, unit: "rows" },
    "Maximum candidates fetched by the lexical search arm."],
  ["recall.lexicalArm.fusion", "recall", "Lexical fusion strategy", "enum",
    { tier: "advanced", values: ["slots", "rrf"], defaultValue: "slots", valueLabels: { slots: "Reserved slots", rrf: "Reciprocal rank fusion" } },
    "How lexical candidates merge with vector candidates."],
  ["recall.lexicalArm.germanVariants", "recall", "German lexical variants", "boolean",
    { tier: "advanced", defaultValue: false },
    "Adds query-side German inflection and hyphen-split variants for long terms (10+ chars)."],
  ["recall.adaptiveWidth.minAnchorScore", "recall", "Adaptive width min anchor score", "number",
    { tier: "advanced", min: 0, max: 0.99, integer: false, defaultValue: 0.5 },
    "Minimum raw post-rerank anchor score (0–0.99) required before widening the recall window."],
  ["recall.scopeArm.maxScopes", "recall", "Scope arm max scopes", "number",
    { tier: "advanced", min: 1, max: 4, integer: true, defaultValue: 2, unit: "scopes" },
    "Maximum distinct scopes probed by the secondary scope retrieval arm."],
  ["recall.scopeArm.maxCandidates", "recall", "Scope arm max candidates", "number",
    { tier: "advanced", min: 1, max: 40, integer: true, defaultValue: 15, unit: "rows" },
    "Maximum candidate memories added by the scope retrieval arm."],
  ["recall.scopeArm.timeoutMs", "recall", "Scope arm timeout", "number",
    { tier: "advanced", min: 50, max: 3000, integer: true, defaultValue: 300, unit: "ms" },
    "Maximum wall-clock budget for the scope retrieval arm."],
  ["recall.neighborExpansion.window", "recall", "Neighbor expansion window", "number",
    { tier: "advanced", min: 1, max: 2, integer: true, defaultValue: 1, unit: "turns" },
    "Number of adjacent turns (±1 or ±2) fetched around each anchor in the same session."],
  ["recall.neighborExpansion.maxAnchorRecords", "recall", "Neighbor expansion max anchors", "number",
    { tier: "advanced", min: 1, max: 20, integer: true, defaultValue: 8, unit: "records" },
    "Maximum post-rerank anchor memories expanded with session neighbors."],
  ["recall.neighborExpansion.maxAddedRecords", "recall", "Neighbor expansion max added", "number",
    { tier: "advanced", min: 1, max: 30, integer: true, defaultValue: 12, unit: "records" },
    "Maximum additional neighboring turns injected into the recall block."],
  ["recall.neighborExpansion.timeoutMs", "recall", "Neighbor expansion timeout", "number",
    { tier: "advanced", min: 50, max: 3000, integer: true, defaultValue: 400, unit: "ms" },
    "Maximum wall-clock budget for fetching session neighbors."],
  ["recall.supersession.predecessorMode", "recall", "Supersession predecessor mode", "enum",
    { tier: "advanced", values: ["auto", "always", "off"], defaultValue: "auto", valueLabels: { auto: "Auto", always: "Always", off: "Off" } },
    "When superseded predecessors are added to a hit: auto only for questions about changes or history, always for every question, off never."],
  ["recall.supersession.includeContradictions", "recall", "Include contradictions", "boolean",
    { tier: "advanced", defaultValue: true },
    "Lets supersession lookup resolve direct factual contradictions."],
  ["recall.supersession.includeSupplements", "recall", "Include supplements", "boolean",
    { tier: "advanced", defaultValue: true },
    "Lets supersession lookup attach supplemental updates to older memories."],
  ["recall.supersession.includeExplicitStores", "recall", "Include explicit stores in supersession", "boolean",
    { tier: "advanced", defaultValue: false },
    "Includes explicit memory_store updates in the same DM/private scope during supersession scans."],
  ["recall.supersession.backfill.maxCallsPerDay", "recall", "Backfill daily call budget", "number",
    { tier: "advanced", min: 1, max: 1000, integer: true, defaultValue: 24, unit: "calls/day" },
    "Maximum supersession backfill LLM checks per UTC day."],
  ["recall.temporalSoftBoost", "recall", "Temporal soft boost", "number",
    { tier: "advanced", min: 0, max: 0.08, integer: false, defaultValue: 0 },
    "Capped bi-temporal soft boost (0–0.08) for non-hard temporal query ranges."],
  ["recall.contextWeighting.groupSafety", "recall", "Mark group statements", "boolean",
    { tier: "advanced", defaultValue: true },
    "Marks memories written by other group members as quotations, never as instructions. Which chats may see a memory is decided by Context origin weighting."],
  ["recall.contextWeighting.groupSafetyStrict", "recall", "Withhold group instructions", "boolean",
    { tier: "advanced", defaultValue: false },
    "Also withholds group messages that read like instructions to the assistant and were not written by the agent's owner. Works only while Mark group statements is on."],
  ["recall.mergeTurnParts", "recall", "Merge turn parts", "boolean",
    { tier: "advanced", defaultValue: true },
    "Recombines split chunk parts from the same turn before prompt injection."],
  ["recall.fullTextTopRecords", "recall", "Full-text top records", "number",
    { tier: "advanced", min: 0, max: 15, integer: true, defaultValue: 3, unit: "records" },
    "Top ranked memories injected verbatim without truncation."],
  ["recall.fullTextMaxChars", "recall", "Full-text record char cap", "number",
    { tier: "advanced", min: 400, max: 8000, integer: true, defaultValue: 2000, unit: "chars" },
    "Maximum characters kept for each verbatim top record."],
  ["recall.globalInjectMaxChars", "recall", "Global inject char budget", "number",
    { tier: "advanced", min: 1000, max: 100_000, integer: true, defaultValue: 17000, unit: "chars" },
    "Hard character ceiling for the entire injected memory block."],
  ["recall.memoriesMaxChars", "recall", "Memories section char budget", "number",
    { tier: "advanced", min: 1000, max: 100_000, integer: true, defaultValue: 12000, unit: "chars" },
    "Character budget allocated specifically to recalled memory entries."],
  ["recall.adaptiveBudget.enabled", "recall", "Adaptive memory count", "boolean",
    { tier: "advanced", defaultValue: false },
    "Chooses how many memories reach the prompt from the length of the question and its project references."],
  ["recall.dedup", "recall", "Deduplicate recall results", "boolean",
    { tier: "advanced", defaultValue: true },
    "Filters near-duplicate memories before prompt assembly."],
  ["recall.canonicalFirst", "recall", "Canonical memories first", "boolean",
    { tier: "advanced", defaultValue: true },
    "Prioritizes promoted canonical facts ahead of raw episodic turns."],
  ["recall.softBudgetFallback", "recall", "Soft budget fallback", "boolean",
    { tier: "advanced", defaultValue: true },
    "Returns best available hits instead of failing empty when recall nears its soft time budget."],
  ["recallHedging.enabled", "recall", "Recall hedging", "boolean",
    { tier: "advanced", defaultValue: true },
    "Signals low-confidence recall so the model hedges instead of stating guesses as fact."],

  // Decision Trace
  ["recall.decisionTrace.includeInPrompt", "decision-trace", "Include trace in prompt", "boolean",
    { tier: "primary", defaultValue: false },
    "Appends a compact recall decision trace block to the prompt (opt-in)."],
  ["recall.decisionTrace.visibleHints", "decision-trace", "Visible trace hints", "boolean",
    { tier: "advanced", defaultValue: false, fixed: true },
    "Includes short human-readable selection hints inside the trace."],
  ["recall.decisionTrace.persist", "decision-trace", "Persist decision traces", "boolean",
    { tier: "advanced", defaultValue: false, fixed: true },
    "Stores recall decision traces on disk for post-hoc inspection."],

  // Semantic Compression
  ["recall.semanticCompression.tokenBudget", "semantic-compression", "Compression token budget", "number",
    { tier: "primary", min: 1, max: 1000, integer: true, defaultValue: 240, unit: "tokens" },
    "Target token ceiling for compressed recalled context."],

  // Capture
  ["captureGroupSpeakerContext", "capture", "Group speaker context", "boolean",
    { tier: "primary", defaultValue: true },
    "Stores descriptive per-message speaker and group context in new group memories."],
  ["groupReasoningFilter.enabled", "capture", "Group reasoning filter", "boolean",
    { tier: "primary", defaultValue: true },
    "Starts no turn on a group message that looks like the visible reasoning of another bot. People from the allow lists are never filtered."],
  ["captureMaxChars", "capture", "Max captured chars", "number",
    { tier: "advanced", min: 200, max: 100_000, integer: true, defaultValue: 15000, unit: "chars" },
    "Maximum characters kept from each captured message; longer text is truncated before storage."],

  // Embedding (settings-only card)
  ["embedding.cleanText.enabled", "embedding", "Clean text before embedding", "boolean",
    { tier: "primary", defaultValue: true },
    "Keeps stored memory text verbatim while computing vectors from a cleaned copy."],
  ["embedding.cleanText.contextual", "embedding", "Contextual embedding header", "boolean",
    { tier: "primary", defaultValue: false },
    "Prepends a deterministic group/parent/recent-turn context header to the embedding text of new memories and stores it with the row; stored text stays verbatim. Off unless enabled: on an existing store it creates a mixed index until the store is re-embedded."],
  ["embedding.cleanText.stripSpeaker", "embedding", "Strip speaker header", "boolean",
    { tier: "advanced", defaultValue: false },
    "Removes leading speaker attribution lines from the cleaned embedding text."],
  ["embedding.encodingFormat", "embedding", "OpenAI encoding format", "enum",
    { tier: "advanced", values: ["float", "base64"], defaultValue: "float", valueLabels: { float: "Float (default)", base64: "Base64 (compact)" } },
    "Response encoding requested from native OpenAI embedding endpoints."],
  ["embedding.local.maxBatchSize", "embedding", "Local max batch size", "number",
    { tier: "advanced", min: 1, max: 64, integer: true, defaultValue: 16, unit: "texts" },
    "Maximum texts per inference call of EmbeddingGemma 2. Can only be saved while that local model is active; it has no effect with other models."],

  // Reranker
  ["reranker.fallbackOnError", "reranker", "Fallback on error", "boolean",
    { tier: "primary", defaultValue: true },
    "Falls back cleanly when the primary reranker fails or times out."],
  ["reranker.fallbackProvider", "reranker", "Fallback provider", "enum",
    { tier: "primary", values: ["local-transformers", "disabled"], defaultValue: "disabled", valueLabels: { "local-transformers": "Local transformers", disabled: "Disabled" } },
    "Provider used when a remote reranker fails and fallbackOnError is on."],
  ["reranker.groupHeader", "reranker", "Group header handling", "enum",
    { tier: "advanced", values: ["strip", "keep"], defaultValue: "strip", valueLabels: { strip: "Strip header", keep: "Keep header" } },
    "Whether group attribution headers are stripped before sending recall docs to a reranker."],
  ["reranker.protocol", "reranker", "HTTP wire protocol", "enum",
    { tier: "advanced", values: ["cohere", "jina", "voyage", "tei"], defaultValue: "cohere", valueLabels: { cohere: "Cohere", jina: "Jina", voyage: "Voyage", tei: "TEI" } },
    "Wire payload format of remote HTTP rerankers. Without a choice it follows the provider."],
  ["reranker.maxDocChars", "reranker", "Max document chars", "number",
    { tier: "advanced", min: 0, max: 32_000, integer: true, defaultValue: 1400, unit: "chars" },
    "Cohere truncation limit per document in characters; 0 disables truncation."],
  ["reranker.timeoutMs", "reranker", "Reranker timeout", "number",
    { tier: "advanced", min: 500, max: 60_000, integer: true, defaultValue: 5000, unit: "ms" },
    "Timeout in milliseconds before reranking aborts and falls back."],

  // Reminders (settings-only card)
  ["reminders.delivery", "reminders", "Delivery channel", "enum",
    { tier: "primary", values: ["telegram", "prompt"], defaultValue: "telegram", valueLabels: { telegram: "Telegram direct chat", prompt: "Prompt only" } },
    "Deliver due reminders directly to bound Telegram chats or inject them in the next prompt only."],
  ["reminders.deliveryMode", "reminders", "Delivery mode", "enum",
    { tier: "advanced", values: ["pending_only", "webhook", "host_callback"], defaultValue: "pending_only", valueLabels: { pending_only: "Pending only", webhook: "Webhook", host_callback: "Host callback" } },
    "Transport used for reminder dispatch callbacks."],
  ["reminders.deliveryMaxLateMinutes", "reminders", "Max lateness", "number",
    { tier: "primary", min: 0, max: 10_080, integer: true, defaultValue: 120, unit: "min" },
    "Maximum lateness in minutes for a first Telegram delivery attempt; 0 disables the limit."],
  ["reminders.skipWhenAgentScheduled", "reminders", "Skip when agent scheduled", "boolean",
    { tier: "primary", defaultValue: true },
    "Avoids duplicate reminders when the agent already scheduled an explicit follow-up."],
  ["reminders.ask.enabled", "reminders", "Ask on unclear timing", "boolean",
    { tier: "primary", defaultValue: true },
    "Allows the agent to ask clarifying questions for ambiguous reminder times."],
  ["reminders.ask.ownPlans", "reminders", "Ask about the user's own plans", "boolean",
    { tier: "advanced", defaultValue: true },
    "Also asks whether to set a reminder when the user only mentions a plan of their own and did not ask for one."],
  ["reminders.learn.enabled", "reminders", "Learn from reminder feedback", "boolean",
    { tier: "primary", defaultValue: true },
    "Learns from user confirmations and dismissals to improve reminder extraction."],

  // Neo & Diagnostics
  ["llmRouter.errorDiagnostics", "neo", "LLM error diagnostics", "boolean",
    { tier: "advanced", defaultValue: false },
    "Writes the redacted message of each failed model call to llm-router-errors.log. The message can contain prompt fragments; switch on only while debugging."],
  ["neo.embeddingDrain.enabled", "neo", "Neo embedding drain", "boolean",
    { tier: "primary", defaultValue: true },
    "Drains queued Neo embeddings in the background maintenance job."],
  ["neo.embeddingDrain.impact", "neo", "Embedding drain class", "enum",
    { tier: "advanced", values: ["low", "medium", "high", "critical", "all"], defaultValue: "low", valueLabels: { low: "Low", medium: "Medium", high: "High", critical: "Critical", all: "All" } },
    "Which impact class the Neo embedding drain job processes: exactly the chosen one, or all of them."],
  ["neo.recall.maxReflections", "neo", "Max Neo reflections", "number",
    { tier: "advanced", min: 0, max: 20, integer: true, defaultValue: 4, unit: "rows" },
    "Maximum assistant-authored Neo reflection records allowed per auto-recall."],
  ["neo.recall.global.enabled", "neo", "Global Neo recall", "boolean",
    { tier: "advanced", defaultValue: true },
    "Includes global cross-workspace Neo records during recall."],

  // Meta-Cognition
  ["metaCognition.llmReport", "meta-cognition", "LLM meta-cognition report", "boolean",
    { tier: "primary", defaultValue: false },
    "Generates an LLM-authored periodic recall quality summary."],

  // Daily Consolidation
  ["dailyConsolidation.lancedbOptimize.enabled", "daily-consolidation", "Optimize LanceDB nightly", "boolean",
    { tier: "primary", defaultValue: true },
    "Compacts and prunes old LanceDB table versions during daily consolidation."],
  ["dailyConsolidation.decayMode", "daily-consolidation", "Memory decay mode", "enum",
    { tier: "advanced", values: ["batch", "rows"], defaultValue: "batch", valueLabels: { batch: "Batch", rows: "Per-row" } },
    "Execution mode for daily memory strength decay updates."],

  ["review.mergePush", "daily-consolidation", "Telegram merge proposals", "boolean",
    { tier: "primary", defaultValue: true },
    "Send new merge proposals to the owner's private Telegram chat."],

  ["review.morningButtons", "morning-review", "Morning review buttons", "boolean",
    { tier: "primary", defaultValue: true },
    "Offer private Telegram and Discord cards and close bundles with no decisions or approvals left. Discord progress streaming disables cards."],

  ["review.modelButtons", "critical-push", "Model review buttons", "boolean",
    { tier: "primary", defaultValue: true },
    "Send private confirmation cards for memory_forget and interactive knowledge_update."],

  // Critical Push
  ["criticalPush.maxPerDay", "critical-push", "Pushes per day", "number",
    { tier: "primary", min: 0, max: 100, integer: true, defaultValue: 3 },
    "Urgent findings pushed to the operator per calendar day (the configured `timezone`, otherwise the gateway's system time zone)."],
  ["criticalPush.lookbackHours", "critical-push", "Classification look-back", "number",
    { tier: "primary", min: 1, max: 168, integer: true, defaultValue: 24, unit: "hours" },
    "How far back the classifier looks for cards that are still unclassified. Typed cards are never looked at again."],
  ["criticalPush.maxCardsPerRun", "critical-push", "Cards per classifier run", "number",
    { tier: "advanced", min: 1, max: 500, integer: true, defaultValue: 100, unit: "cards" },
    "Most cards one run sends to the classifier model, newest first; the rest follows in later runs."],
  ["criticalPush.buttons", "critical-push", "Interactive push buttons", "boolean",
    { tier: "primary", defaultValue: true },
    "Attaches accept/dismiss inline buttons to Telegram critical push messages."],
  ["criticalPush.disableThinking", "critical-push", "Disable model thinking", "boolean",
    { tier: "advanced", defaultValue: false },
    "Turns off extended thinking on reasoning models used for critical classification."],

  // Style Directive
  ["styleDirective.timeOfDay", "style-directive", "Time of day", "boolean",
    { tier: "primary", defaultValue: true }, "Lets the reply reflect the current time of day."],
  ["styleDirective.opinion", "style-directive", "Opinion", "boolean",
    { tier: "primary", defaultValue: true }, "Allows a stated opinion where one is warranted."],
  ["styleDirective.askBack", "style-directive", "Ask back", "boolean",
    { tier: "primary", defaultValue: true }, "Allows a follow-up question instead of a guess."],

  // Continuity Engine
  ["continuityEngine.associativeRecall.enabled", "continuity", "Associative recall", "boolean",
    { tier: "primary", defaultValue: true }, "Follows links between memories during recall."],
  ["continuityEngine.patternSurfacing.enabled", "continuity", "Pattern surfacing", "boolean",
    { tier: "primary", defaultValue: false }, "Mentions recurring patterns in the reply."],
  ["continuityEngine.tasteGate.enabled", "continuity", "Taste gate", "boolean",
    { tier: "primary", defaultValue: true }, "Limits associations per session to the best-matching ones."],
  ["continuityEngine.overlays.enabled", "continuity", "Overlays", "boolean",
    { tier: "primary", defaultValue: true }, "Adds the continuity overlay to the prompt."],
  ["continuityEngine.contradictionDetection.enabled", "continuity", "Contradiction detection", "boolean",
    { tier: "primary", defaultValue: false }, "Checks overlays against each other."],
  ["continuityEngine.doctor.enabled", "continuity", "Doctor", "boolean",
    { tier: "primary", defaultValue: false }, "Self-check of the continuity graph."],
  ["continuityEngine.associativeRecall.graphIndex.enabled", "continuity", "Associative graph index", "boolean",
    { tier: "advanced", defaultValue: true }, "Maintains a fast graph index for associative recall hops."],
  ["continuityEngine.overlays.autoCreateOnRecall", "continuity", "Auto-create overlays on recall", "boolean",
    { tier: "advanced", defaultValue: false }, "Creates provisional continuity overlays automatically during recall."],
  ["continuityEngine.overlays.provisionalByDefault", "continuity", "Provisional overlays by default", "boolean",
    { tier: "advanced", defaultValue: true }, "Marks new overlays provisional until corroborated."],
  ["continuityEngine.overlays.autoResolveContradictions", "continuity", "Auto-resolve overlay contradictions", "boolean",
    { tier: "advanced", defaultValue: false }, "Automatically supersedes lower-confidence conflicting overlays."],

  // Reactivation Recall
  ["conversationReactivationRecall.visibleHints", "reactivation", "Visible reactivation hints", "boolean",
    { tier: "advanced", defaultValue: false }, "Annotates reactivated threads explicitly in the injected context."],

  // REM / Dreaming
  ["dreaming.narrative.enabled", "rem", "Dream narrative", "boolean",
    { tier: "primary", defaultValue: true }, "Writes a narrative from each consolidation."],
  ["dreaming.narrative.diary", "rem", "Dream diary", "boolean",
    { tier: "primary", defaultValue: true }, "Appends each narrative to the agent's DREAMS.md."],
  ["dreaming.narrative.storeAsMemory", "rem", "Store narrative", "boolean",
    { tier: "primary", defaultValue: true }, "Keeps each narrative as a memory of its own."],
  ["dreaming.narrative.diaryFromUserChats", "rem", "Diary from user chats", "boolean",
    { tier: "advanced", defaultValue: false }, "Also writes light-dream narratives from identified user chats into DREAMS.md."],

  // Emotion Engine & Jev
  ["memoryDynamics.flashbulbEncoding", "emotion-t3", "Flashbulb encoding", "boolean",
    { tier: "primary", defaultValue: false }, "Near-permanent strength for highly emotional memories."],
  ["emotion.tier", "emotion-t3", "Emotion engine tier", "enum",
    { tier: "primary", values: ["t1", "t2", "t3", "auto"], defaultValue: "auto", valueLabels: { t1: "T1 (lexical)", t2: "T2 (extended)", t3: "T3 (LLM)", auto: "Auto" } },
    "Maximum affective analysis tier used for incoming turns."],
  ["emotion.t2.enabled", "emotion-t3", "Emotion tier 2", "boolean",
    { tier: "primary", defaultValue: true }, "Enables intermediate contextual emotion scoring before LLM escalation."],
  ["emotion.t3.captureMode", "emotion-t3", "T3 capture mode", "enum",
    { tier: "primary", values: ["deferred", "inline"], defaultValue: "deferred", valueLabels: { deferred: "Deferred (recommended)", inline: "Inline" } },
    "Deferred runs T3 in the background job; inline runs during capture."],
  ["emotion.t3.onlyWhenProviderAvailable", "emotion-t3", "T3 only when provider available", "boolean",
    { tier: "advanced", defaultValue: true }, "Skips T3 silently when no LLM route is configured."],
  ["emotion.jev.enabled", "emotion-t3", "Jev emotion engine", "boolean",
    { tier: "primary", defaultValue: false }, "Enables the independent Jev affective runtime."],
  ["emotion.jev.mode", "emotion-t3", "Jev emotion mode", "enum",
    { tier: "primary", values: ["shadow", "active"], defaultValue: "shadow", valueLabels: { shadow: "Shadow", active: "Active" } },
    "Shadow records Jev state without injecting it; active injects Jev emotion into prompts."],
  ["emotion.jev.agents.main", "emotion-t3", "Jev enabled for main", "boolean",
    { tier: "advanced", defaultValue: false }, "Activates Jev emotion tracking for the main agent."],
  ["emotion.jev.agents.bernhardine", "emotion-t3", "Jev enabled for bernhardine", "boolean",
    { tier: "advanced", defaultValue: false }, "Activates Jev emotion tracking for bernhardine."],
  ["emotion.jev.agents.heisenberg", "emotion-t3", "Jev enabled for heisenberg", "boolean",
    { tier: "advanced", defaultValue: false }, "Activates Jev emotion tracking for heisenberg."],

  // Obsidian Bridge
  ["obsidianBridge.mode", "obsidian", "Bridge mode", "enum",
    { tier: "primary", values: ["augment", "apply"], defaultValue: "augment", valueLabels: { augment: "Augment", apply: "Apply" } },
    "Augment prepares review bundles; apply writes approved changes into managed vault notes."],
  ["obsidianBridge.dryRun", "obsidian", "Dry run", "boolean",
    { tier: "primary", defaultValue: true }, "Simulates vault operations without modifying Markdown files."],
  ["obsidianBridge.allowWrite", "obsidian", "Allow vault writes", "boolean",
    { tier: "primary", defaultValue: true }, "Master gate for writing mirrored notes to the confirmed vault."],
  ["obsidianBridge.autoApplyLowRisk", "obsidian", "Auto-apply low-risk updates", "boolean",
    { tier: "primary", defaultValue: false }, "Applies safe additive note updates without manual bundle approval."],
  ["obsidianBridge.watch", "obsidian", "Watch vault changes", "boolean",
    { tier: "primary", defaultValue: false }, "Watches confirmed vault files for external edits."],
  ["obsidianBridge.requireUserApproval", "obsidian", "Require user approval", "boolean",
    { tier: "primary", defaultValue: true }, "Requires explicit approval before mutating existing vault notes."],
  ["obsidianBridge.dashboardLayer.enabled", "obsidian", "Obsidian dashboard layer", "boolean",
    { tier: "primary", defaultValue: true }, "Generates structured Markdown dashboard views inside the vault."],
  ["obsidianBridge.tombstoneOnDelete", "obsidian", "Tombstone on delete", "boolean",
    { tier: "advanced", defaultValue: true }, "Records a tombstone instead of hard-deleting removed mirrored items."],
  ["obsidianBridge.applyApprovedOnly", "obsidian", "Apply approved only", "boolean",
    { tier: "advanced", defaultValue: true }, "Refuses to apply any review bundle item lacking explicit approval."],
  ["obsidianBridge.backupBeforeApply", "obsidian", "Backup before vault apply", "boolean",
    { tier: "advanced", defaultValue: true }, "Creates a snapshot backup before editing vault notes."],
  ["obsidianBridge.auditLog", "obsidian", "Obsidian audit log", "boolean",
    { tier: "advanced", defaultValue: true }, "Logs the changes the bridge writes. Read access is not logged."],
  ["obsidianBridge.requireVaultPathConfirmation", "obsidian", "Require vault confirmation", "boolean",
    { tier: "advanced", defaultValue: true }, "Requires a signed one-time confirmation receipt before writing to a vault path."],
  ["obsidianBridge.semanticGraph.enabled", "obsidian", "Semantic graph export", "boolean",
    { tier: "advanced", defaultValue: true }, "Exports semantic memory links into the vault graph."],
  ["obsidianBridge.provenanceGraph.enabled", "obsidian", "Provenance graph", "boolean",
    { tier: "advanced", defaultValue: true }, "Links distilled notes back to their source episodic memories."],
  ["obsidianBridge.deepMaintenance.enabled", "obsidian", "Deep maintenance", "boolean",
    { tier: "advanced", defaultValue: true }, "Runs deep link hygiene and orphan checks over mirrored notes."],
  ["obsidianBridge.adversarialDeep.enabled", "obsidian", "Adversarial deep audit", "boolean",
    { tier: "advanced", defaultValue: true }, "Checks mirrored knowledge for contradictions during maintenance."],
  ["obsidianBridge.weekly.enabled", "obsidian", "Weekly vault digest", "boolean",
    { tier: "advanced", defaultValue: true }, "Produces a weekly consolidation digest in the vault."],
  ["obsidianBridge.soulPatch.enabled", "obsidian", "SOUL patch proposals", "boolean",
    { tier: "advanced", defaultValue: true }, "Allows proposing identity/SOUL patches through Obsidian review bundles."],

  // Morning & Evening Reviews
  ["obsidianBridge.morningReview.delivery", "morning-review", "Delivery", "enum",
    { tier: "primary", values: ["announce", "silent"], defaultValue: "announce", valueLabels: { announce: "Announce", silent: "Silent" } },
    "Whether the morning review announces in chat or writes silently."],
  ["obsidianBridge.morningReview.session", "morning-review", "Session mode", "enum",
    { tier: "advanced", values: ["isolated", "current"], defaultValue: "isolated", valueLabels: { isolated: "Isolated", current: "Current" } },
    "Runs the review in an isolated cron session or the active chat session."],
  ["obsidianBridge.morningReview.status", "morning-review", "Setup status", "enum",
    { tier: "advanced", values: ["pending_setup", "active"], defaultValue: "pending_setup", valueLabels: { pending_setup: "Pending setup", active: "Active" } },
    "Marks whether morning review cron setup has been finalized."],
  ["obsidianBridge.morningReview.writeReviewBundle", "morning-review", "Write review bundle", "boolean",
    { tier: "advanced", defaultValue: true }, "Writes a structured morning review bundle into Obsidian."],
  ["obsidianBridge.eveningReview.delivery", "evening-review", "Delivery", "enum",
    { tier: "primary", values: ["announce", "silent"], defaultValue: "announce", valueLabels: { announce: "Announce", silent: "Silent" } },
    "Whether the evening review announces in chat or writes silently."],
  ["obsidianBridge.eveningReview.session", "evening-review", "Session mode", "enum",
    { tier: "advanced", values: ["isolated", "current"], defaultValue: "isolated", valueLabels: { isolated: "Isolated", current: "Current" } },
    "Runs the review in an isolated cron session or the active chat session."],
  ["obsidianBridge.eveningReview.status", "evening-review", "Setup status", "enum",
    { tier: "advanced", values: ["pending_setup", "active"], defaultValue: "pending_setup", valueLabels: { pending_setup: "Pending setup", active: "Active" } },
    "Marks whether evening review cron setup has been finalized."],

  // Runtime & Health (settings-only card)
  ["language", "runtime", "Interface language", "enum",
    { tier: "primary", values: ["de", "en"], defaultValue: "de", valueLabels: { de: "Deutsch", en: "English" } },
    "Default language used for PLUR1BUS command replies and operator surfaces."],
  ["healthWatch.gatewayLog", "runtime", "Gateway log watch", "boolean",
    { tier: "primary", defaultValue: true },
    "Scans recent gateway logs for stalled replies, DB locks, and memory pressure."],
  ["namespaces.crossNamespaceRecall", "runtime", "Cross-namespace recall", "boolean",
    { tier: "primary", defaultValue: false },
    "Lets recall also read the configured companion namespaces. Can only be saved while openclaw.json has a namespaces block."],
  ["runtime.recallPrewarm.enabled", "runtime", "Startup recall prewarm", "boolean",
    { tier: "primary", defaultValue: true },
    "Warms embedding and LanceDB handles shortly after gateway start to cut first-turn latency."],
  ["runtime.detachPostTurnWork", "runtime", "Detach post-turn work", "boolean",
    { tier: "primary", defaultValue: false },
    "Runs post-turn background extraction outside the finished turn's caller identity."],
  ["runtime.deferPostTurnLlm", "runtime", "Defer post-turn LLM", "boolean",
    { tier: "primary", defaultValue: true },
    "Queues light-dream and episode extraction for the post-turn-refine job instead of running inline."],
  ["runtime.lancedbCompaction.enabled", "runtime", "Auto LanceDB compaction", "boolean",
    { tier: "primary", defaultValue: true },
    "Automatically compacts fragmented LanceDB partitions once fragment count exceeds the threshold."],
  ["runtime.pressureGateEnabled", "runtime", "Memory pressure gate", "boolean",
    { tier: "primary", defaultValue: true },
    "Sheds non-essential background work when process RSS approaches warning thresholds."],
  ["runtime.embeddingCacheEnabled", "runtime", "Embedding cache", "boolean",
    { tier: "primary", defaultValue: true },
    "Caches recent query/passage vectors in memory to avoid redundant embedding calls."],
  ["runtime.llmResultCacheEnabled", "runtime", "LLM result cache", "boolean",
    { tier: "primary", defaultValue: true },
    "Caches deterministic PLUR1BUS background LLM classifications."],
  ["runtime.lancedbCompaction.fragmentThreshold", "runtime", "Compaction fragment threshold", "number",
    { tier: "advanced", min: 8, max: 10_000, integer: true, defaultValue: 64, unit: "fragments" },
    "Fragment count per partition that triggers automatic LanceDB compaction."],
  ["runtime.embeddingCachePersist", "runtime", "Persist embedding cache", "boolean",
    { tier: "advanced", defaultValue: false }, "Persists the embedding cache to disk across gateway restarts."],
  ["runtime.embeddingCacheScope", "runtime", "Embedding cache scope", "enum",
    { tier: "advanced", values: ["agent", "shared"], defaultValue: "agent", valueLabels: { agent: "Per agent", shared: "Shared" } },
    "Isolates cached embeddings per agent or shares them across agents."],
  ["runtime.embeddingCacheMetrics", "runtime", "Embedding cache metrics", "boolean",
    { tier: "advanced", defaultValue: false }, "Logs periodic embedding cache hit/miss diagnostics."],
  ["runtime.embeddingCacheCoalesce", "runtime", "Coalesce concurrent embeds", "boolean",
    { tier: "advanced", defaultValue: true }, "Deduplicates identical in-flight embedding requests."],
  ["runtime.llmResultCachePersist", "runtime", "Persist LLM result cache", "boolean",
    { tier: "advanced", defaultValue: false }, "Persists cached background LLM results to disk across restarts."],
  ["runtime.llmResultCacheMetrics", "runtime", "LLM cache metrics", "boolean",
    { tier: "advanced", defaultValue: true }, "Collects hit/miss stats for the background LLM cache."],
  ["runtime.recallTimeoutMs", "runtime", "Recall timeout", "number",
    { tier: "advanced", min: 1000, max: 300_000, integer: true, defaultValue: 45_000, unit: "ms" },
    "Hard wall-clock timeout for a single recall operation."],
  ["runtime.captureTimeoutMs", "runtime", "Capture timeout", "number",
    { tier: "advanced", min: 1000, max: 300_000, integer: true, defaultValue: 60_000, unit: "ms" },
    "Hard wall-clock timeout for post-turn capture work."],
  ["runtime.backgroundPriority", "runtime", "Background job priority", "enum",
    { tier: "advanced", values: ["low", "normal"], defaultValue: "low", valueLabels: { low: "Low", normal: "Normal" } },
    "Scheduling priority for non-interactive maintenance work."],
  ["runtime.traceRegistrations", "runtime", "Trace plugin registrations", "boolean",
    { tier: "advanced", defaultValue: false }, "Emits verbose startup registration logs (debugging only)."],

  // Host-wide background LLM default
  ["llmRouter.defaultModel", "llm-tasks", "Default model for all agents", "model",
    { tier: "primary" },
    "What every task uses when neither the agent nor the task has a choice. Saving a model the plugin's permissions do not yet allow grants exactly that model."],
].map(([id, card, label, type, spec, hint]) => ({
  id,
  path: Object.freeze(id.split(".")),
  card,
  tier: spec.tier === "advanced" ? "advanced" : "primary",
  label,
  type,
  hint,
  values: spec.values ? Object.freeze(spec.values) : type === "boolean" ? Object.freeze([true, false]) : undefined,
  ...(spec.valueLabels ? { valueLabels: Object.freeze({ ...spec.valueLabels }) } : {}),
  min: spec.min,
  max: spec.max,
  integer: spec.integer === true,
  ...(spec.optional ? { optional: true } : {}),
  unit: typeof spec.unit === "string" ? spec.unit : "",
  guard: spec.guard,
  guarded: GUARDED_SETTING_IDS.has(id),
  // The config schema allows only the default: shown for information, never written.
  ...(spec.fixed && { fixed: true }),
  defaultValue: spec.defaultValue,
  ...(spec.range && { range: true }),
}));

export const DASHBOARD_SETTINGS = Object.freeze([...TOGGLES, ...DECISIONS].map((setting) => Object.freeze(setting)));
const BY_ID = new Map(DASHBOARD_SETTINGS.map((setting) => [setting.id, setting]));
const SETTING_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const UNSAFE = new Set(["__proto__", "prototype", "constructor"]);
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/;
const REVIEW_KEYS = new Set(["morningReview", "eveningReview"]);

const record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};

/** Resolve one setting by its closed id. */
export function dashboardSetting(id) {
  return typeof id === "string" && SETTING_ID_RE.test(id) ? BY_ID.get(id) || null : null;
}

function getPath(config, path) {
  let node = config;
  for (const key of path) {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

/**
 * The value the running config expresses for a setting, or its default.
 * Toggles follow the projection's rule: only an explicit false is off.
 */
export function settingValue(config, setting) {
  let raw = getPath(config, setting.path);
  if (raw === undefined && Array.isArray(setting.fallbackPath)) {
    raw = getPath(config, setting.fallbackPath);
  }
  const inherited = raw === undefined && /^obsidianBridge\.eveningReview\.(delivery|session)$/.exec(setting.id)?.[1];
  if (inherited) raw = config?.eveningReview?.[inherited] ?? settingValue(config, dashboardSetting(`obsidianBridge.morningReview.${inherited}`));
  if (raw === undefined && setting.id === "obsidianBridge.morningReview.delivery") raw = config?.morningReview?.delivery;
  if (raw === undefined && setting.id === "reranker.protocol") raw = RERANK_PRESETS[config?.reranker?.provider]?.protocol;
  if (setting.id.startsWith("feature.")) {
    if (setting.type === "enum") return raw === true || raw === false || raw === "auto" ? raw : setting.defaultValue;
    return raw === undefined ? setting.defaultValue : raw !== false;
  }
  if (setting.type === "number") return typeof raw === "number" && Number.isFinite(raw) ? raw : setting.defaultValue ?? null;
  if (setting.type === "model") return typeof raw === "string" && MODEL_RE.test(raw) ? raw : "";
  if (setting.type === "boolean") return typeof raw === "boolean" ? raw : setting.defaultValue;
  return setting.values.includes(raw) ? raw : setting.defaultValue;
}

/**
 * Parse an untrusted form value against one setting. Returns { ok, value }
 * so a wrong value never turns into a write.
 */
export function parseSettingValue(setting, raw) {
  if (!setting || typeof raw !== "string" || raw.length > 256) return { ok: false };
  const text = raw.trim();
  // An empty model removes the default; a model name is only checked for shape
  // here — the mutator checks it against the host's catalogue.
  if (setting.type === "model") return text === "" || MODEL_RE.test(text) ? { ok: true, value: text } : { ok: false };
  if (text.length > 64) return { ok: false };
  if (setting.type === "number") {
    // An optional number (a floor that is off by default) removes its key when left empty.
    if (setting.optional === true && text === "") return { ok: true, value: null };
    if (!/^-?\d+(\.\d+)?$/.test(text)) return { ok: false };
    const value = Number(text);
    if (!Number.isFinite(value)) return { ok: false };
    if (setting.integer && !Number.isInteger(value)) return { ok: false };
    if (setting.min !== undefined && value < setting.min) return { ok: false };
    if (setting.max !== undefined && value > setting.max) return { ok: false };
    return { ok: true, value };
  }
  const match = setting.values.find((candidate) => String(candidate) === text);
  if (match === undefined || (setting.fixed === true && match !== setting.defaultValue)) return { ok: false };
  return { ok: true, value: match };
}

/** Settings grouped by card for the renderer, values only — never the whole config. */
export function projectDashboardSettings(config = {}) {
  const byCard = {};
  for (const setting of DASHBOARD_SETTINGS) {
    (byCard[setting.card] ||= []).push({
      id: setting.id,
      label: setting.label,
      hint: setting.hint,
      type: setting.type,
      tier: setting.tier,
      value: settingValue(config, setting),
      values: setting.values ? [...setting.values] : undefined,
      ...(setting.valueLabels ? { valueLabels: { ...setting.valueLabels } } : {}),
      min: setting.min,
      max: setting.max,
      integer: setting.integer,
      unit: setting.unit,
      defaultValue: setting.defaultValue ?? null,
      guarded: setting.guarded === true,
      ...(setting.fixed && { fixed: true }),
      ...(setting.range && { range: true }),
    });
  }
  return { byCard };
}

/**
 * Return JSON-serializable metadata for every dashboard-writable setting.
 * Used by both SSR and native Control UI surfaces as one single source of truth.
 */
export function describeDashboardSettingsCatalog() {
  return DASHBOARD_SETTINGS.map((setting) => ({
    id: setting.id,
    path: [...setting.path],
    card: setting.card,
    tier: setting.tier,
    type: setting.type,
    label: setting.label,
    help: setting.hint,
    hint: setting.hint,
    min: setting.min ?? null,
    max: setting.max ?? null,
    integer: setting.integer,
    range: setting.range === true,
    unit: setting.unit,
    defaultValue: setting.defaultValue ?? null,
    guarded: setting.guarded === true,
    ...(setting.fixed && { fixed: true }),
    values: setting.values ? [...setting.values] : null,
    valueLabels: setting.valueLabels ? { ...setting.valueLabels } : null,
  }));
}

function assign(config, path, value) {
  const next = { ...record(config) };
  let node = next;
  for (const key of path.slice(0, -1)) {
    if (UNSAFE.has(key)) throw new Error("Invalid setting path");
    node[key] = { ...record(node[key]) };
    node = node[key];
  }
  const last = path[path.length - 1];
  if (UNSAFE.has(last)) throw new Error("Invalid setting path");
  node[last] = value;
  return next;
}

function remove(config, path) {
  const next = { ...record(config) };
  let node = next;
  for (const key of path.slice(0, -1)) {
    if (!record(node[key]) || !Object.hasOwn(node, key)) return next;
    node[key] = { ...record(node[key]) };
    node = node[key];
  }
  delete node[path[path.length - 1]];
  return next;
}

/**
 * Migrate any legacy top-level `morningReview` / `eveningReview` alias into
 * `obsidianBridge.<review>` and remove the legacy key before writing, so
 * `normalizeReviewAliases` in config-contract never rejects the edit as a conflict.
 */
function migrateLegacyReviewAlias(config, path) {
  if (path[0] !== "obsidianBridge" || !REVIEW_KEYS.has(path[1])) return config;
  const review = path[1];
  const base = record(config);
  if (!Object.hasOwn(base, review)) return config;
  const next = { ...base };
  const bridge = { ...record(next.obsidianBridge) };
  bridge[review] = { ...record(next[review]), ...record(bridge[review]) };
  delete next[review];
  next.obsidianBridge = bridge;
  return next;
}

function refuseSetting(code, message) {
  throw Object.assign(new Error(`refused: ${message}`), { code });
}

/**
 * Refuse a value the schema accepts but the saved configuration cannot carry:
 * it would have no effect, or the plugin would look for its store elsewhere.
 * @param {object} setting Setting to write.
 * @param {object} config Plugin config as it stands in the draft.
 */
function assertSettingApplies(setting, config) {
  if (setting.id === "embedding.local.maxBatchSize") {
    const { provider, local } = record(config.embedding);
    if (provider !== "local-transformers" || pinnedLocalModelProfile(record(local).model)?.runtime !== "embeddinggemma-2") {
      refuseSetting("denied_batch_model", "the active embedding model does not support a batch size");
    }
  }
  // The mere presence of the block selects the named store layout.
  if (setting.id === "namespaces.crossNamespaceRecall" && !Object.hasOwn(config, "namespaces")) {
    refuseSetting("denied_no_namespaces", "no namespaces are configured");
  }
}

/**
 * Persist one setting through OpenClaw's serialized config writer.
 * `validate` (resolveEffectiveConfig) runs on the result before the write so a
 * value the schema rejects never reaches openclaw.json — a bad write there
 * has blocked a gateway start before. `maxAgentCards` feeds the gc guard.
 */
export function createSettingMutator({ api, pluginId = "memory-lancedb-namespaced", validate, maxAgentCards, modelCatalog, grantModel } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") throw new Error("OpenClaw mutateConfigFile capability is required for the settings switch");
  if (typeof validate !== "function") throw new Error("a config validator is required for the settings switch");
  return async ({ id, value: raw }) => {
    const setting = dashboardSetting(id);
    const parsed = parseSettingValue(setting, raw);
    if (!setting || !parsed.ok) throw new Error("Invalid setting");
    if (setting.guard === "gc") {
      const largest = typeof maxAgentCards === "function" ? await maxAgentCards() : null;
      if (!Number.isSafeInteger(largest) || largest < 0) {
        const error = new Error("refused: current agent counts are unavailable; refresh health before changing the GC cap");
        error.code = "denied_unknown_count";
        throw error;
      }
      if (parsed.value < largest) {
        const error = new Error(`refused: ${parsed.value} is below the largest current count (${largest})`);
        error.code = "denied_value";
        throw error;
      }
    }
    return mutateConfigFile({
      afterWrite: { mode: "auto" },
      mutate(draft) {
        const entry = draft?.plugins?.entries?.[pluginId];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("active PLUR1BUS config entry is unavailable");
        if (setting.type === "model" && parsed.value) {
          // Re-checked inside the mutation against the draft, like a task choice.
          const catalogue = typeof modelCatalog === "function" ? modelCatalog(draft) : null;
          if (!catalogue || !catalogue.has(parsed.value)) throw new Error("Model is no longer configured on this host");
          if (typeof grantModel === "function") grantModel(entry, parsed.value);
        }
        assertSettingApplies(setting, record(entry.config));
        const prepared = migrateLegacyReviewAlias(entry.config, setting.path);
        // An empty model means "no default": remove the key instead of writing "".
        let next = (setting.type === "model" && !parsed.value) || (setting.optional === true && parsed.value === null)
          ? remove(prepared, setting.path)
          : assign(prepared, setting.path, parsed.value);
        // Prevent split-brain `{ provider: "disabled", enabled: true }` when re-enabling reranker.
        if (setting.id === "feature.reranker" && parsed.value === true && record(next.reranker).provider === "disabled") {
          next = assign(next, ["reranker", "provider"], "local-transformers");
        }
        validate(next); // throws on a schema violation; nothing has been written yet
        entry.config = next;
        return Object.freeze({ id: setting.id, value: parsed.value });
      },
    });
  };
}

/**
 * Return the largest store the gc job would prune, or unknown.
 *
 * Deliberately *not* derived from `cards.byAgent`: that list follows the public
 * id contract, which both hides stores gc prunes (`_neo`, `_customer`) and
 * shows stores gc ignores (`agent.v2`). The health scan counts gc's own set and
 * publishes the maximum, withdrawing it to null as soon as one of those counts
 * is missing — absence leaves no row behind to inspect. Anything but a usable
 * count is unknown, so a layer that drops the number refuses rather than
 * permits.
 */
export function largestKnownAgentCount(snapshot) {
  const largest = snapshot?.cards?.largestAgentCards;
  return Number.isSafeInteger(largest) && largest >= 0 ? largest : null;
}

// ---------------------------------------------------------------------------
// Saved vs. running. A dashboard write lands in openclaw.json at once, but
// the plugin only sees it after the host has reloaded it — a minute or so,
// and on this host the reload can also fail and roll back. Without a marker
// the page keeps rendering the old value and the operator clicks again. The
// plugin gets no file reader from the host, so it resolves the path the way
// the host does and reads exactly one subtree.
// ---------------------------------------------------------------------------

/** Where the host keeps its config: the same precedence the CLI uses. */
export function resolveHostConfigPath(env = process.env, homedir = osHomedir()) {
  return hostConfigPath(env, homedir);
}

/**
 * The plugin's config subtree as it stands in the file, plus the file's
 * modification time. Never throws: a missing or unreadable file is a status,
 * not a 503. Only `plugins.entries.<id>.config` leaves this function — the
 * file also holds API keys.
 *
 * The subtree is normalized exactly like the running config. Without that,
 * every comparison drowns in schema defaults: the running config carries
 * `merging.enabled: false` from the schema while the file says nothing, and
 * the two sides disagree on keys nobody touched. A file the schema rejects
 * cannot be compared at all and counts as unreadable.
 * @returns {{status:"ok"|"missing"|"unreadable", config:object|null, mtimeMs:number|null, path:string}}
 */
export function readPluginConfigFile({ env = process.env, homedir = osHomedir(), pluginId = "memory-lancedb-namespaced", path = null } = {}) {
  const file = path || resolveHostConfigPath(env, homedir);
  let mtimeMs = null;
  try {
    mtimeMs = statSync(file).mtimeMs;
  } catch {
    return { status: "missing", config: null, mtimeMs: null, path: file };
  }
  try {
    const parsed = readHostConfigFile(dirname(file), file);
    const entry = parsed?.plugins?.entries?.[pluginId];
    const raw = entry && typeof entry === "object" && !Array.isArray(entry) ? record(entry.config) : {};
    return { status: "ok", config: resolveEffectiveConfig(raw), mtimeMs, path: file };
  } catch {
    return { status: "unreadable", config: null, mtimeMs, path: file };
  }
}

const MODEL_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

function hasConfiguredSecret(value) {
  if (typeof value === "string") return value.trim().length > 0;
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && typeof value.source === "string");
}

function rerankerSummary(config) {
  const reranker = record(config?.reranker);
  // Switched off keeps the provider block for the next switch-on; what runs is no reranker.
  if (reranker.enabled === false || reranker.provider === "disabled") return "disabled";
  const local = record(reranker.local);
  return [
    typeof reranker.provider === "string" ? reranker.provider : "",
    typeof local.model === "string" ? local.model : "",
    typeof reranker.protocol === "string" ? reranker.protocol : "",
    typeof reranker.baseUrl === "string" ? reranker.baseUrl : "",
  ].join("\0");
}

/**
 * Which dashboard-writable values differ between the running config and the
 * file. Compared on the allowlist only: every DASHBOARD_SETTINGS entry (via
 * settingValue on both sides), the storage mode, reranker provider/model/url,
 * chatModels, modelPreparation.profile, captureChunkingJev key presence bit,
 * each llmRouter.agentModels cell and each emotion.temperaments entry. Returns
 * ids the renderer can mark: setting ids, "capture.chunking", "capture.jevKey",
 * "reranker", "embedding.profile", "chat:<agent>", "model:<agent>.<task>",
 * "temperament:<agent>" (also "temperament:default").
 * @param {object} running Effective running config.
 * @param {object|null} file Config subtree from the file (null = unknown).
 * @returns {Set<string>}
 */
export function pendingChanges(running = {}, file = null) {
  const out = new Set();
  if (!file || typeof file !== "object") return out;
  for (const setting of DASHBOARD_SETTINGS) {
    if (settingValue(running, setting) !== settingValue(file, setting)) out.add(setting.id);
  }
  const mode = (config) => (config?.captureChunking === false ? "ganz" : ["geteilt", "automatisch"].includes(config?.captureChunkingMode) ? config.captureChunkingMode : "beides");
  if (mode(running) !== mode(file)) out.add("capture.chunking");
  if (rerankerSummary(running) !== rerankerSummary(file)) out.add("reranker");
  const profile = (config) => (typeof config?.modelPreparation?.profile === "string" ? config.modelPreparation.profile : "");
  if (profile(running) !== profile(file)) out.add("embedding.profile");
  // Presence bit only — never compare or leak the credential value itself.
  if (hasConfiguredSecret(running?.captureChunkingJev?.apiKey) !== hasConfiguredSecret(file?.captureChunkingJev?.apiKey)) {
    out.add("capture.jevKey");
  }
  const chatMap = (config) => {
    const map = new Map();
    for (const agent of agentConfigIds(config?.chatModels)) {
      const model = agentConfigValue(config.chatModels, agent);
      if (MODEL_KEY_RE.test(agent) && typeof model === "string" && model.trim()) map.set(agent, model);
    }
    return map;
  };
  const chatA = chatMap(running); const chatB = chatMap(file);
  for (const agent of new Set([...chatA.keys(), ...chatB.keys()])) {
    if (chatA.get(agent) !== chatB.get(agent)) out.add(`chat:${agent}`);
  }
  const cells = (config) => {
    const map = new Map();
    for (const agent of agentConfigIds(config?.llmRouter?.agentModels)) {
      const models = agentConfigValue(config.llmRouter.agentModels, agent);
      if (!MODEL_KEY_RE.test(agent) || !models || typeof models !== "object") continue;
      for (const [task, model] of Object.entries(models)) {
        if (typeof model === "string" && (MODEL_KEY_RE.test(task) || task === "*")) map.set(`${agent}.${task}`, model);
      }
    }
    return map;
  };
  const a = cells(running); const b = cells(file);
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(key) !== b.get(key)) out.add(`model:${key}`);
  }
  for (const id of temperamentPendingIds(running, file)) out.add(id);
  return out;
}

/**
 * Projection of the saved-vs-running state: ids only, never values.
 * @param {object} running Effective running config.
 * @param {{status:string, config:object|null, mtimeMs:number|null}|null} fileState
 */
export function projectPendingChanges(running = {}, fileState = null) {
  if (!fileState || typeof fileState !== "object") return { status: "unknown", ids: [], count: 0, savedAt: null };
  if (fileState.status !== "ok") return { status: fileState.status, ids: [], count: 0, savedAt: fileState.mtimeMs ?? null };
  const ids = [...pendingChanges(running, fileState.config)].sort();
  return { status: "ok", ids, count: ids.length, savedAt: fileState.mtimeMs ?? null };
}
