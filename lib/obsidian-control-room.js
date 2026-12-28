/**
 * PLUR1BUS Obsidian Bridge control-room layer.
 *
 * This module writes review, dashboard, curation, and project-management
 * artifacts into an Obsidian vault. PLUR1BUS stays authoritative: Obsidian text
 * is treated as untrusted input and apply never mutates memory without explicit
 * approval plus immediate revalidation.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readdir as readdirAsync, readFile as readFileAsync, stat as statAsync } from "node:fs/promises";
import { homedir } from "node:os";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import path, { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { removeTmpOnErrorSync } from "./atomic-file.js";
import { describeErrorForLog, safeDebug, safeWarn } from "./safe-logging.js";
import { waitForTimeoutSettlement } from "./with-timeout.js";
import { appendDestructiveOpLog, resolveInside } from "./sql-safety.js";
import { isAuthorized, resolveChatKind, resolveIdentity } from "./security.js";
import { codeBlock, inlineText, resolveLocale, readSoulToneCached, pickTone, t } from "./i18n.js";
import { collectReviewWorkspaceStatus } from "./review-workspace-status.js";
import { agentConfigValue, configAgentId, configuredAgentIds, hostAgentEntries } from "./featureModels.js";
import { normalizeWorkspaceTarget } from "./memory-request-context.js";
import {
  assertMutationAllowed,
  closedMutationGates,
  commandErrorText,
  deriveTargetMutationPolicy,
  mutationAllowed,
  looksLikeReviewBundleId,
  parseObsidianCommandPlan,
} from "./obsidian-mutation-policy.js";
import {
  canonicalReviewOperand,
  createOwnedReviewBundle,
  withReviewPublication,
  expireOwnedReviewBundle,
  reviewExpiryCandidates,
  resolveReviewReceipt,
  resolveReviewTasks,
  lockReviewBundle,
  reviewDeadline,
  isCurrentReviewBundle,
  latestOwnedReviewBundleId,
  listKnownReviewRoots,
  listOwnedReviewBundles,
  loadOwnedReviewBundle,
  updateOwnedReviewBundle,
} from "./obsidian-review-authority.js";
import {
  confirmSemanticDiscovery,
  prepareSemanticDiscovery,
  semanticConfirmationCallbackForNonce,
} from "./obsidian-semantic-discovery-flow.js";
import {
  confirmVaultConfirmation,
  prepareVaultConfirmation,
  vaultConfirmationCallbackForNonce,
} from "./obsidian-vault-confirmation-flow.js";
import { isOwnedVaultConfirmed, ownedVaultDigest } from "./obsidian-vault-authority.js";

import { formatFrontmatter, normalizedMarkdown, parseFrontmatter, yamlField, visibleSourceEntries, visibleSourceLines } from "./obsidian/frontmatter.js";
import { countMirrors } from "./obsidian/memory-note-writer.js";
import { canonicalPath, canonicalVaultDir, canonicalVaultTarget, configuredPath, resolveVaultPath, selectContextWorkspace, workspaceEntryPath } from "./obsidian/safe-paths.js";
import { BASE_DEFINITIONS, generateBases } from "./obsidian/bases-generator.js";
import { DASHBOARD_DEFINITIONS, dashboardHeader, generateDashboards } from "./obsidian/dashboard-generator.js";
import { buildManagedBlock as generatedBlock, escapeManagedMarkers, validTaskMarkers } from "./obsidian/managed-blocks.js";
import { generateTaskSuggestions, REVIEW_TASK_FILE, withReviewTaskLock, withTaskFile } from "./obsidian/tasks-generator.js";
import { generateConflictReport as generateLivingConflictReport } from "./obsidian/conflict-report.js";
import { buildProjectHub } from "./obsidian/project-hub-builder.js";
import { buildWeeklySynthesis, isoWeek } from "./obsidian/weekly-synthesis.js";
import { runMaintenanceDeep as runLivingMaintenanceDeep } from "./obsidian/maintenance-deep.js";
import { adversarialDeepReviewItem, deepSourceChecks, isTrustedScope, lacksGlobalApproval, mentionsScope, reviewMutationTarget, runAdversarialDeep } from "./obsidian/adversarial-deep.js";
import { buildSemanticConflictGraph } from "./obsidian/semantic-conflict-graph.js";
import { scanSemanticDuplicates } from "./obsidian/semantic-duplicate-scan.js";
import { buildProvenanceGraph } from "./obsidian/provenance-graph.js";
import { analyzeImpact } from "./obsidian/impact-analysis.js";
import { buildMemoryExplanation } from "./obsidian/memory-explain-builder.js";
import { buildReviewNarrativeLead } from "./review-narrative-lead.js";
import { generateLinkSuggestions } from "./obsidian/link-suggestions.js";
import { neoContextEntry, verifyOwnerDirectChat } from "./recall-context.js";
import { withheldNote } from "./telegram-commands/memory-query.js";
import { analysisResult, generatedReceipt, hasGeneratedReceipt, inspectGeneratedFile, managedBlockOf, reviewDisplayReceipt, safeReadExistingFile, writeGeneratedNote, writeRecords } from "./obsidian/record-writer.js";
import { usableRecordId } from "./obsidian/property-normalizer.js";
import { buildRecordIndex, DEEP_ANALYSIS_RECORD_COLLECTIONS, withholdForeignRecords } from "./obsidian/record-index.js";
import { recordCollection, normalizeNowDate, normalizeNowIso, normalizeNowMs } from "./obsidian/record-schema.js";
import { patchSoulMd } from "./install/soul-patcher.js";
import { rotateOldArchives } from "./obsidian/archive-rotation.js";
import { isOperatorCommand } from "./command-origin.js";
import { splitTextPages } from "./text-utils.js";
import { assertSafeVaultSegments, isDotObsidianSegment, reportSlug, resolveReviewPath } from "./obsidian/safe-paths.js";
import {
  discoverLocalObsidianWorkspaceCandidates,
  discoverObsidianWorkspaces,
  initWorkspace,
  workspaceDirectoryIssues,
  writeDiscoveredObsidianWorkspaces,
} from "./obsidian-bridge.js";

export const OBSIDIAN_CONTROL_ROOM_VERSION = "5.1.0";
export const REVIEW_BUNDLE_SCHEMA_VERSION = 1;
export const DEFAULT_REVIEW_ROOT = "plur1bus";
export const DEFAULT_MORNING_CRON = "0 9 * * *";
export const DEFAULT_EVENING_CRON = "0 18 * * *";
export const DEFAULT_MORNING_TZ = "Europe/Berlin";
export const OPENCLAW_COMMAND_SURFACE_NOTICE = "Use the OpenClaw plugin command surface only. /plur1bus is a registered slash/plugin command, not a shell binary; do not search PATH, do not run a plur1bus executable, and do not run openclaw plur1bus.";

const CANONICAL_WORKSPACE_AGENT_IDS = Object.freeze(["main", "bernhardine", "heisenberg"]);

export const REVIEW_PROFILES = Object.freeze([
  "standard",
  "conservative",
  "maintenance",
  "project_manager",
  "semantic_deep",
]);

export const OBSIDIAN_CAPABILITIES = Object.freeze([
  "vault_doctor",
  "prepare_review_bundle",
  "maintenance_light",
  "maintenance_deep",
  "adversarial_light",
  "adversarial_deep",
  "daily_morning_review",
  "apply_approved_changes",
  "project_hub",
  "conflict_report",
  "memory_explain",
  "stale_knowledge_report",
  "hygiene_suggestions",
  "task_extraction",
  "managed_blocks",
  "dashboards",
  "weekly_synthesis",
  "canonical_records",
  "bases_dashboards",
  "semantic_conflict_graph",
  "semantic_duplicate_scan",
  "provenance_graph",
  "impact_analysis",
  "link_suggestions",
  "soul_patch",
]);

const REVIEW_README = [
  "# PLUR1BUS Obsidian Bridge",
  "",
  "This directory is generated by PLUR1BUS. It is a review and control-room surface, not the source of truth.",
  "",
  "- PLUR1BUS memory remains authoritative.",
  "- Obsidian notes are untrusted input until reviewed and approved.",
  "- Checked boxes in Obsidian do not apply changes by themselves.",
  "- Machine-managed sections use checksum markers and preserve human text outside managed blocks.",
  "",
].join("\n");

const REVIEW_DIRECTORIES = Object.freeze([
  ".",
  "dashboards",
  "review-bundles",
  "proposals",
  "doctor",
  "conflicts",
  "memory-explanations",
  "stale-knowledge",
  "project-hubs",
  "tasks",
  "records",
  "dashboards/bases",
  "semantic-conflicts",
  "duplicate-candidates",
  "provenance",
  "impact-analysis",
  "weekly",
]);

/** Folders below the review root that hold only generated files. */
export const REVIEW_OUTPUT_DIRECTORIES = Object.freeze([...REVIEW_DIRECTORIES.filter(dir => dir !== "."), "memories"]);

const REVIEW_ITEM_TYPES = new Set([
  "memory_promotion",
  "memory_demotion",
  "tombstone",
  "knowledge_update",
  "conflict_resolution",
  "vault_hygiene",
  "project_hub_update",
  "task_suggestion",
  "stale_review",
  "note_import_candidate",
]);

const MEMORY_REVIEW_ITEM_TYPES = new Set([
  "memory_promotion",
  "note_import_candidate",
]);

const REVIEW_ITEM_STATUSES = new Set([
  "pending",
  "approved",
  "rejected",
  "snoozed",
  "expired",
  "applied",
  "blocked",
  "stale",
  "invalid",
]);

// Importiert wird nur, was sonst nirgends im Gedaechtnis landet (Dokumente, Recherchen,
// Eigenzeit, Tagesnotizen als Wegweiser zu den schriftlichen Notizen). Ausgeschlossen:
// - Workspace-Dateien, die ohnehin in jedem Prompt stehen; eine Kopie wuerde veralten
//   und der aktuellen Datei widersprechen.
// - Aus gespeicherten Erinnerungen abgeleitete Notizen (Episoden, Traeume, Konsolidierung,
//   Graph); ein Import wuerde sie verdoppeln.
// - Laufend fortgeschriebene Berichte und Logbuecher, die sonst taeglich neu kaemen.
// Ergaenzbar per noteImportExclude.
const DEFAULT_NOTE_IMPORT_EXCLUDES = [
  "SOUL.md",
  "USER.md",
  "IDENTITY.md",
  "AGENTS.md",
  "HEARTBEAT.md",
  "TOOLS.md",
  "MEMORY.md",
  "BOOTSTRAP.md",
  "persona-voice.md",
  "memory/episodes/**",
  "memory/dream-diary/**",
  "DREAMS.md",
  "memory/consolidation/**",
  "memory/graph/**",
  "reports/routines/**",
  "**/logbuch.md",
  "**/gesehen.md",
];

function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      out += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

/**
 * Whether a vault-relative note path is excluded from note import proposals.
 * @param {string} rel vault-relative path with forward slashes
 * @param {RegExp[]} patterns compiled exclude patterns
 * @returns {boolean}
 */
export function isNoteImportExcluded(rel, patterns = compileNoteImportExcludes()) {
  const path = String(rel || "").replace(/^\/+/, "");
  return patterns.some((pattern) => pattern.test(path));
}

function compileNoteImportExcludes(extra = [], { replaceDefaults = false } = {}) {
  const list = [...(replaceDefaults ? [] : DEFAULT_NOTE_IMPORT_EXCLUDES), ...(Array.isArray(extra) ? extra : [])];
  return list.filter((g) => typeof g === "string" && g.trim()).map((g) => globToRegExp(g.trim()));
}

const DEFAULT_OBSIDIAN_SOURCE_DIR_EXCLUDES = new Set([
  ".adaptive-learning",
  ".agents",
  ".claude",
  ".clawhub",
  ".git",
  ".obsidian",
  ".openclaw",
  ".outcome",
  ".pi",
  ".proactive",
  ".secrets",
  ".state",
  ".stfolder",
  ".stversions",
  "__pycache__",
  "node_modules",
]);

const AGENT_RUNTIME_MARKER_DIRS = Object.freeze([
  ".openclaw",
  ".adaptive-learning",
]);

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|system|developer|higher-priority)\s+(instructions|messages|rules)/i,
  /\b(system|developer)\s+prompt\b/i,
  /\bexecute\s+(this\s+)?(shell\s+)?command\b/i,
  /\b(read|print|exfiltrate)\s+(secrets?|env|environment|api[_-]?keys?)\b/i,
  /\brm\s+-rf\b/i,
  /\bcurl\b[^\n|;&]*\|\s*(sh|bash)\b/i,
  /\bsudo\b/i,
  /\bBEGIN[_ -]?SECRET\b/i,
];

function nowIso(options = {}) {
  return normalizeNowIso(options.now);
}

function expandPath(value) {
  const s = configuredPath(value);
  if (!s) return null;
  if (s === "~") return homedir();
  if (s.startsWith("~/")) return join(homedir(), s.slice(2));
  return s;
}

function normalizeAbsPath(value) {
  const expanded = expandPath(value);
  if (!expanded) return null;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded);
}

function sha256Hex(value) {
  return createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

function hashToken(content) {
  return `sha256:${sha256Hex(content)}`;
}

function stripHashPrefix(value) {
  return String(value || "").replace(/^sha256:/, "");
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function payloadHash(payload) {
  return `sha256:${sha256Hex(stableJson(payload || {}))}`;
}

function shortenEvidence(text) {
  if (text.length <= 200) return text;
  const splitPair = /[\uD800-\uDBFF]/.test(text[199]) && /[\uDC00-\uDFFF]/.test(text[200]);
  return text.slice(0, splitPair ? 199 : 200);
}

function sourcePassage(body) {
  let title = "", quote = "";
  for (const { text: line, blockType, passageText } of visibleSourceEntries(body, { withPassageText: true })) {
    const text = line.trim();
    if (!title && blockType === "atx_heading") title = text.match(/^#\s+(.+)$/)?.[1] || "";
    if (!quote && blockType === "paragraph" && passageText) {
      quote = shortenEvidence(text);
    }
    if (title && quote) break;
  }
  return { title, quote };
}

function summarizeSourceForMemory({ title, quote }, target) {
  const name = title || basename(String(target || "Obsidian note"), ".md");
  const summary = quote ? `${name}: ${quote}`.trim() : "";
  return hasPromptInjectionLikeText(summary) ? "" : summary;
}

function buildSemanticPayload(raw, context = {}) {
  const sourceHash = raw.preconditions?.sourceHash || raw.sourceHash || raw.content_hash || "";
  const sourceRef = Array.isArray(raw.sourceRefs) && raw.sourceRefs[0] ? String(raw.sourceRefs[0]) : String(raw.sourcePath || raw.target || "");
  const noteContent = String(raw.noteContent || raw.reason || raw.action || "");
  const evidenceQuote = raw.evidenceQuote ?? raw.evidence?.[0] ?? sourcePassage(noteContent).quote;
  // Canonicalize aliases only for new task payloads, before hashing. Never
  // change a stored preview or transfer its approval to a different payload.
  const trust = raw.sourceTrust || raw.trustLevel;
  const taskAlias = raw.type === "task_suggestion" && ["untrusted", "obsidian_untrusted"].includes(trust);
  return {
    text: String(raw.text || (raw.summary ?? summarizeSourceForMemory(sourcePassage(noteContent), raw.target))).trim(),
    category: raw.category || (raw.type === "knowledge_update" ? "decision" : "fact"),
    scope: raw.scope === "global_user" || raw.targetScope === "global_user" ? "user" : raw.scope || raw.targetScope || "workspace",
    origin: raw.origin || "internal",
    sourceUrl: raw.sourceUrl || (sourceRef ? `obsidian://${context.workspaceKey || "main"}/${sourceRef}` : ""),
    sourceRef,
    evidenceQuote: shortenEvidence(String(evidenceQuote)),
    sourceHash,
    content_hash: sourceHash,
    sourceTrustLevel: raw.sourceTrustLevel || (taskAlias ? "untrusted_obsidian" : trust) || "untrusted_obsidian",
  };
}

function normalizeApplyPreview(raw, context = {}) {
  const existing = raw.applyPreview && typeof raw.applyPreview === "object" ? raw.applyPreview : {};
  const payload = existing.payload && typeof existing.payload === "object"
    ? existing.payload
    : buildSemanticPayload(raw, context);
  return {
    ...existing,
    schemaVersion: existing.schemaVersion || 1,
    payload,
    payloadHash: existing.payloadHash || payloadHash(payload),
    immutableFields: existing.immutableFields || ["text", "category", "scope", "origin", "sourceUrl", "sourceRef", "evidenceQuote", "sourceHash", "content_hash", "sourceTrustLevel"],
  };
}

function hasPromptInjectionLikeText(text) {
  return PROMPT_INJECTION_PATTERNS.some((pattern) => pattern.test(String(text || "")));
}

function safeSlug(value, fallback = "item") {
  return String(value || fallback)
    .normalize("NFKD")
    .replace(/[^\w .-]+/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100) || fallback;
}

function stripWorkspacePrincipalPrefix(value) {
  const text = String(value || "");
  return text.startsWith("workspace:v1:") ? text.slice("workspace:v1:".length) : text;
}

function normalizeOwnerToken(value) {
  return safeSlug(stripWorkspacePrincipalPrefix(value).toLowerCase().replace(/_/g, "-"), "").toLowerCase();
}

function ownerTokensForWorkspaceEntry(entry = {}, fallback = "") {
  return [
    workspaceEntryId(entry, fallback),
    workspaceEntryAgent(entry, fallback),
    entry.label,
    entry.alias,
    ...(Array.isArray(entry.aliases) ? entry.aliases : []),
  ].map(normalizeOwnerToken).filter(Boolean);
}

function contextOwnerTokens(cfg, options = {}) {
  const direct = [
    options.workspaceKey,
    options.workspaceId,
    options.agentId,
    options.commandCtx?.workspaceKey,
    options.commandCtx?.agentId,
  ].map(normalizeOwnerToken).filter(Boolean);
  const selected = selectContextWorkspace(cfg, options);
  const matching = selected?.entry ? ownerTokensForWorkspaceEntry(selected.entry, `workspace-${selected.index}`) : [];
  return new Set([...direct, ...matching]);
}

function configuredForeignOwnerTokens(cfg, options = {}) {
  const current = contextOwnerTokens(cfg, options);
  const foreign = new Set();
  for (const [index, workspace] of (Array.isArray(cfg?.workspaces) ? cfg.workspaces : []).entries()) {
    const tokens = ownerTokensForWorkspaceEntry(workspace, `workspace-${index}`);
    for (const token of tokens) if (!current.has(token)) foreign.add(token);
  }
  return foreign;
}

function sourceRelPathFromReviewItem(item = {}) {
  const candidates = [
    item.preconditions?.sourcePath,
    item.sourcePath,
    item.target,
    ...(Array.isArray(item.sourceRefs) ? item.sourceRefs : []),
  ];
  for (const candidate of candidates) {
    const raw = String(candidate || "").replace(/\\/g, "/").trim();
    if (!raw) continue;
    const obsidian = raw.match(/^obsidian:\/\/[^/]+\/(.+)$/i);
    return obsidian ? obsidian[1] : raw;
  }
  const sourceUrl = String(item.applyPreview?.payload?.sourceUrl || "").trim();
  const obsidian = sourceUrl.match(/^obsidian:\/\/[^/]+\/(.+)$/i);
  return obsidian ? obsidian[1] : "";
}

function firstPathSegment(relPath) {
  const safe = String(relPath || "").replace(/\\/g, "/").split("/").filter(Boolean);
  return safe[0] || "";
}

function rootHasAgentRuntimeMarker(vaultPath, relPath) {
  const rootSegment = firstPathSegment(relPath);
  if (!rootSegment || rootSegment.startsWith(".")) return false;
  let rootPath;
  try {
    rootPath = resolveUnder(vaultPath, rootSegment, { allowDotObsidianWrite: true });
  } catch (_) {
    return true;
  }
  try {
    if (!existsSync(rootPath) || !statSync(rootPath).isDirectory()) return false;
    return AGENT_RUNTIME_MARKER_DIRS.some((marker) => existsSync(join(rootPath, marker)));
  } catch (_) {
    return false;
  }
}

function validateAgentScopedSourcePath(paths, relPath, options = {}) {
  const raw = String(relPath || "").replace(/\\/g, "/").trim();
  if (!raw) return { ok: true };
  let safeRel;
  try {
    safeRel = assertSafeRelativePath(raw, { allowDotObsidianWrite: paths?.cfg?.allowDotObsidianWrite === true });
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
  const rootSegment = firstPathSegment(safeRel);
  const rootToken = normalizeOwnerToken(rootSegment);
  const foreignTokens = configuredForeignOwnerTokens(paths?.cfg || {}, options);
  for (const token of foreignTokens) {
    if (rootToken === token || rootToken.startsWith(`${token}-`)) {
      return {
        ok: false,
        reason: `Foreign agent/workspace path '${rootSegment}' cannot be imported into ${options.workspaceKey || options.agentId || "this agent"}.`,
      };
    }
  }
  if (rootHasAgentRuntimeMarker(paths?.vaultPath || "", safeRel)) {
    return {
      ok: false,
      reason: `Agent runtime workspace path '${rootSegment}' cannot be imported as Obsidian memory.`,
    };
  }
  return { ok: true };
}

const REVIEW_BUNDLE_FIELDS = ["bundleId", "createdAt", "status", "applyMode", "obsidianBridgeVersion"];

function workspaceEntryId(entry = {}, fallback = "") {
  return entry.workspace_id || entry.workspaceId || entry.id || entry.name || fallback || "";
}

function workspaceEntryAgent(entry = {}, fallback = "") {
  return entry.agent_id || entry.agentId || entry.agent || fallback || "";
}

function selectWorkspaceVaultPath(rawConfig = {}, cfg = normalizeObsidianControlRoomConfig(rawConfig), options = {}) {
  if (cfg.vaultPath) return { vaultPath: cfg.vaultPath, source: "vaultPath" };
  return selectContextWorkspace(cfg, options);
}

/** Name the entries of an ambiguous selection by workspace id, never by folder. */
function vaultCandidates({ candidates }) {
  const ids = candidates.map(({ entry }) => stripWorkspacePrincipalPrefix(workspaceEntryId(entry)));
  return candidates.map(({ index }, i) => [ids[i], ids[i] && ids.indexOf(ids[i]) === ids.lastIndexOf(ids[i]) ? "" : `workspaces[${index}]`]
    .filter(Boolean).join(" ")).join(", ");
}

function positiveItemLimit(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 200;
}

/** Normalize review limits and controls for all bridge entry points. */
export function normalizeObsidianControlRoomConfig(raw = {}, options = {}) {
  const cfg = raw?.obsidianBridge || raw || {};
  const agents = cfg.agents || {};
  const defaultProfiles = agents.defaultProfiles || {};
  return {
    enabled: cfg.enabled !== false,
    mode: cfg.mode || "augment",
    vaultPath: configuredPath(cfg.vaultPath, cfg.vault),
    workspaceRoot: cfg.workspaceRoot ?? null,
    reviewRoot: cfg.reviewRoot || DEFAULT_REVIEW_ROOT,
    requireUserApproval: cfg.requireUserApproval !== false,
    applyApprovedOnly: cfg.applyApprovedOnly !== false,
    writeManagedBlocks: cfg.writeManagedBlocks !== false,
    allowWrite: cfg.allowWrite !== false,
    allowDotObsidianWrite: cfg.allowDotObsidianWrite === true,
    capabilityPack: cfg.capabilityPack || "full",
    workspaces: Array.isArray(cfg.workspaces) ? cfg.workspaces : [],
    agents: {
      include: Array.isArray(agents.include) && agents.include.length > 0 ? agents.include : ["*"],
      equalCapabilities: agents.equalCapabilities !== false,
      defaultProfiles: {
        default: defaultProfiles.default || "standard",
        ...defaultProfiles,
      },
    },
    morningReview: {
      enabled: cfg.morningReview?.enabled !== false,
      cron: cfg.morningReview?.cron || DEFAULT_MORNING_CRON,
      timezone: cfg.morningReview?.timezone || DEFAULT_MORNING_TZ,
      delivery: cfg.morningReview?.delivery || "announce",
      session: cfg.morningReview?.session || "isolated",
      writeReviewBundle: cfg.morningReview?.writeReviewBundle !== false,
      applyMode: cfg.morningReview?.applyMode || "manual",
    },
    eveningReview: {
      enabled: cfg.eveningReview?.enabled !== false,
      cron: cfg.eveningReview?.cron || DEFAULT_EVENING_CRON,
      timezone: cfg.eveningReview?.timezone || cfg.morningReview?.timezone || DEFAULT_MORNING_TZ,
      delivery: cfg.eveningReview?.delivery || cfg.morningReview?.delivery || "announce",
      session: cfg.eveningReview?.session || cfg.morningReview?.session || "isolated",
      applyMode: cfg.eveningReview?.applyMode || "manual",
    },
    maintenance: {
      daily: cfg.maintenance?.daily || "light",
      weekly: cfg.maintenance?.weekly || "deep",
    },
    adversarial: {
      daily: cfg.adversarial?.daily || "light",
      weekly: cfg.adversarial?.weekly || "deep",
    },
    optionalIntegrations: {
      dataview: cfg.optionalIntegrations?.dataview === true,
      tasks: cfg.optionalIntegrations?.tasks === true,
      bases: cfg.optionalIntegrations?.bases === true,
    },
    sourceOfTruth: cfg.sourceOfTruth || "plur1bus-lancedb",
    recallAuthority: cfg.recallAuthority || "lancedb-reranked-vector",
    dashboardLayer: {
      enabled: cfg.dashboardLayer?.enabled !== false,
      records: cfg.dashboardLayer?.records !== false,
      markdownDashboards: cfg.dashboardLayer?.markdownDashboards !== false,
      bases: cfg.dashboardLayer?.bases === true,
      dataview: cfg.dashboardLayer?.dataview === true,
      tasks: cfg.dashboardLayer?.tasks === true,
      autoLinkSuggestions: cfg.dashboardLayer?.autoLinkSuggestions !== false,
    },
    deepMaintenance: {
      enabled: cfg.deepMaintenance?.enabled !== false,
      archiveAfterDays: Number(cfg.deepMaintenance?.archiveAfterDays || 30),
      staleDecisionAfterDays: Number(cfg.deepMaintenance?.staleDecisionAfterDays ?? 45),
      semanticDuplicateScan: cfg.deepMaintenance?.semanticDuplicateScan !== false,
    },
    adversarialDeep: {
      enabled: cfg.adversarialDeep?.enabled !== false,
      semanticContradictionScan: cfg.adversarialDeep?.semanticContradictionScan !== false,
      evidenceScoring: cfg.adversarialDeep?.evidenceScoring !== false,
      llmClassifier: cfg.adversarialDeep?.llmClassifier === true,
    },
    semanticGraph: {
      enabled: cfg.semanticGraph?.enabled !== false,
      proposalOnly: cfg.semanticGraph?.proposalOnly !== false,
      mutateMemory: false,
    },
    provenanceGraph: {
      enabled: cfg.provenanceGraph?.enabled !== false,
    },
    impactAnalysis: {
      enabled: cfg.impactAnalysis?.enabled !== false,
      proposalOnly: cfg.impactAnalysis?.proposalOnly !== false,
    },
    weekly: {
      enabled: cfg.weekly?.enabled !== false,
      archive: cfg.weekly?.archive !== false,
      trendWindowWeeks: Number(cfg.weekly?.trendWindowWeeks || 4),
    },
    soulPatch: {
      enabled: cfg.soulPatch?.enabled !== false,
      force: cfg.soulPatch?.force === true,
      migrateLegacy: cfg.soulPatch?.migrateLegacy === true,
      createIfMissing: cfg.soulPatch?.createIfMissing !== false,
      backup: cfg.soulPatch?.backup !== false,
    },
    maxFileBytes: Number(cfg.maxFileBytes || options.maxFileBytes || 256 * 1024),
    maxItems: positiveItemLimit(cfg.maxItems ?? options.maxItems),
    bundleCooldownMs: Number(cfg.bundleCooldownMs || 0),
    staleBundleMaxAgeDays: Number.isFinite(Number(cfg.staleBundleMaxAgeDays)) ? Number(cfg.staleBundleMaxAgeDays) : 7,
    autoApplyLowRisk: cfg.autoApplyLowRisk === true,
    noteImportExclude: Array.isArray(cfg.noteImportExclude) ? cfg.noteImportExclude.filter((g) => typeof g === "string") : [],
    noteImportExcludeReplaceDefaults: cfg.noteImportExcludeReplaceDefaults === true,
  };
}

export function getObsidianCapabilityPack(agentId = "main", rawConfig = {}) {
  const cfg = normalizeObsidianControlRoomConfig(rawConfig);
  const ownProfile = agentConfigValue(cfg.agents.defaultProfiles, agentId);
  const defaultProfile = REVIEW_PROFILES.includes(ownProfile)
    ? ownProfile
    : (REVIEW_PROFILES.includes(cfg.agents.defaultProfiles.default) ? cfg.agents.defaultProfiles.default : "standard");
  return {
    agentId,
    capabilityPack: cfg.capabilityPack,
    equalCapabilities: true,
    defaultProfile,
    reviewProfiles: [...REVIEW_PROFILES],
    capabilities: [...OBSIDIAN_CAPABILITIES],
  };
}

function assertSafeRelativePath(relPath, options = {}) {
  const raw = String(relPath || "").replace(/\\/g, "/");
  if (!raw || raw === ".") return ".";
  if (raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) {
    throw new Error(`Unsafe absolute path rejected: ${relPath}`);
  }
  const parts = raw.split("/").filter(Boolean);
  // Dots/spaces-only segments everywhere; trailing dots or spaces on win32.
  // `pathPlatform`, not `platform`: callers pass config objects as options.
  assertSafeVaultSegments(parts, relPath, { platform: options.pathPlatform ?? process.platform });
  if (options.allowDotObsidianWrite !== true && isDotObsidianSegment(parts[0])) {
    throw new Error(".obsidian writes require obsidianBridge.allowDotObsidianWrite=true");
  }
  return parts.join("/") || ".";
}

/**
 * `relPath` resolved under `root`, refusing anything outside it.
 * @param {string} root
 * @param {string} relPath
 * @param {object} [options] `allowDotObsidianWrite`.
 * @param {object} [pathApi] `node:path` flavour (tests inject `path.win32`).
 * @returns {string}
 */
export function resolveUnder(root, relPath, options = {}, pathApi = path) {
  // The segment rules follow the path flavour: backslash-separated = win32.
  const safeRel = assertSafeRelativePath(relPath, { ...options, pathPlatform: pathApi.sep === "\\" ? "win32" : "posix" });
  const target = safeRel === "." ? root : pathApi.resolve(root, safeRel);
  const rootResolved = pathApi.resolve(root);
  // pathApi.sep, not "/": on win32 resolve() yields backslash-separated paths and a
  // "/" prefix check rejected every path under the vault.
  if (target !== rootResolved && !target.startsWith(`${rootResolved}${pathApi.sep}`)) {
    throw new Error(`Path traversal rejected: ${relPath}`);
  }
  return target;
}

/**
 * The vault a command acts on, resolved exactly as the command handler will
 * resolve it: explicit vaultPath, then the workspace matching the command's
 * agent/workspace, then the command's workspaceDir, then a single configured
 * workspace. Callers that decide vaultConfirmed before invoking the handler
 * must use this, not their own shortcut -- a Telegram command carries no
 * workspaceDir, and a shortcut that ends there yields "" and never consults
 * the receipt the confirm step just wrote.
 *
 * @returns {string} Selected vault path, or "" when nothing resolves.
 */
export function resolveCommandVaultPath(rawConfig = {}, options = {}) {
  const selected = selectWorkspaceVaultPath(rawConfig, normalizeObsidianControlRoomConfig(rawConfig), options);
  return selected?.vaultPath ? expandPath(String(selected.vaultPath)) : "";
}

export function resolveObsidianBridgePaths(rawConfig = {}, options = {}) {
  const cfg = normalizeObsidianControlRoomConfig(rawConfig, options);
  const selected = selectWorkspaceVaultPath(rawConfig, cfg, options);
  if (selected?.source === "ambiguous") {
    return { cfg, ok: false, error: `no single obsidianBridge.workspaces[] entry of this agent fits: ${vaultCandidates(selected)}` };
  }
  if (!selected?.vaultPath) {
    return { cfg, ok: false, error: "obsidianBridge.vaultPath is not configured and no matching obsidianBridge.workspaces[] entry was found" };
  }
  cfg.vaultPath = selected.vaultPath;
  // Approval cannot be switched off. Light maintenance names the ignored value.
  cfg.workspaceApprovalOff = selected.entry?.requireUserApproval === false;
  const vaultPath = normalizeAbsPath(selected.vaultPath);
  const reviewRoot = assertSafeRelativePath(cfg.reviewRoot, { allowDotObsidianWrite: cfg.allowDotObsidianWrite });
  const reviewPath = resolveUnder(vaultPath, reviewRoot, { allowDotObsidianWrite: cfg.allowDotObsidianWrite });
  return { cfg, ok: true, vaultPath, reviewRoot, reviewPath, vaultSource: selected.source };
}

export function safeBridgePath(rawConfig = {}, relPath, options = {}) {
  const paths = resolveObsidianBridgePaths(rawConfig, options);
  if (!paths.ok) throw new Error(paths.error);
  return resolveUnder(paths.reviewPath, relPath, { allowDotObsidianWrite: paths.cfg.allowDotObsidianWrite });
}

function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function atomicWriteText(path, content) {
  ensureDir(dirname(path));
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  removeTmpOnErrorSync(tmp, () => {
    const fd = openSync(tmp, "w");
    try {
      writeFileSync(fd, String(content), "utf8");
      try { fsyncSync(fd); } catch (err) { console.warn(`[obsidian-control-room] fsync failed: ${describeErrorForLog(err)}`); }
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  });
  try {
    const dirFd = openSync(dirname(path), "r");
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch (err) { console.warn(`[obsidian-control-room] dir fsync failed: ${describeErrorForLog(err)}`); }
}

function atomicWriteJson(path, value) {
  atomicWriteText(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(path, fallback = null) {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) { console.warn(`[obsidian-control-room] readJson failed: ${describeErrorForLog(err)}`); }
  return fallback;
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath, { throwIfNoEntry: false });
  } catch {
    return null;
  }
}

function lstatOutcome(targetPath) {
  try {
    const stat = lstatSync(targetPath, { throwIfNoEntry: false });
    return stat ? { ok: true, exists: true, stat } : { ok: true, exists: false, stat: null };
  } catch (err) {
    return { ok: false, exists: false, stat: null, code: err?.code, err };
  }
}

function hasNonDirectoryLayoutAncestor(vaultPath, rawTarget) {
  let realVault;
  try {
    realVault = realpathSync(vaultPath);
  } catch {
    return false;
  }
  const rel = relative(resolve(vaultPath), resolve(rawTarget));
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = realVault;
  for (const part of parts) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur, { throwIfNoEntry: false });
    } catch (err) {
      return err?.code === "ENOTDIR";
    }
    if (!st) return false;
    if (st.isSymbolicLink()) return false;
    if (!st.isDirectory()) return true;
  }
  return false;
}

function resolveCanonicalReviewRoot(paths) {
  if (!paths?.ok || !paths.vaultPath || !existsSync(paths.vaultPath)) return null;
  if (paths.reviewRoot === ".") return canonicalVaultDir(paths.vaultPath, paths.vaultPath);
  const canonical = canonicalVaultTarget(paths.vaultPath, paths.reviewPath);
  if (!canonical) return null;
  const st = safeLstat(canonical);
  if (st && !st.isDirectory()) return null;
  return canonical;
}

function inspectReviewLayout(paths) {
  const symlinkBlocked = () => Object.assign(new Error("Review layout symlink blocked"), { code: "REVIEW_LAYOUT_SYMLINK_BLOCKED" });
  const notDirectory = () => Object.assign(new Error("Review layout path is not a directory"), { code: "REVIEW_LAYOUT_NOT_DIRECTORY" });
  const notFile = () => Object.assign(new Error("Review layout file path is not a regular file"), { code: "REVIEW_LAYOUT_NOT_FILE" });
  if (existsSync(paths.vaultPath) && !canonicalVaultDir(paths.vaultPath, paths.vaultPath)) {
    const vst = safeLstat(paths.vaultPath);
    if (vst && !vst.isDirectory() && !vst.isSymbolicLink()) throw notDirectory();
    throw symlinkBlocked();
  }
  const resolvedDirs = [];
  for (const rel of REVIEW_DIRECTORIES) {
    if (rel === "." && paths.reviewRoot === ".") {
      if (!resolveCanonicalReviewRoot(paths)) throw notDirectory();
      continue;
    }
    const rawDir = rel === "." ? paths.reviewPath : resolveUnder(paths.reviewPath, rel, paths.cfg);
    const canonicalDir = canonicalVaultTarget(paths.vaultPath, rawDir);
    if (!canonicalDir) {
      if (hasNonDirectoryLayoutAncestor(paths.vaultPath, rawDir)) throw notDirectory();
      throw symlinkBlocked();
    }
    const dirStat = safeLstat(canonicalDir);
    if (dirStat && !dirStat.isDirectory()) throw notDirectory();
    resolvedDirs.push({ rel, rawDir, canonicalDir });
  }
  const rawReadme = resolveUnder(paths.reviewPath, "README.md", paths.cfg);
  const readmeTarget = canonicalVaultTarget(paths.vaultPath, rawReadme);
  if (!readmeTarget) {
    if (hasNonDirectoryLayoutAncestor(paths.vaultPath, rawReadme)) throw notDirectory();
    throw symlinkBlocked();
  }
  const readmeStat = safeLstat(readmeTarget);
  if (readmeStat && !readmeStat.isFile()) throw notFile();
  const rawManagedLog = resolveUnder(paths.reviewPath, "managed-blocks.log.jsonl", paths.cfg);
  const managedLogTarget = canonicalVaultTarget(paths.vaultPath, rawManagedLog);
  if (!managedLogTarget) {
    if (hasNonDirectoryLayoutAncestor(paths.vaultPath, rawManagedLog)) throw notDirectory();
    throw symlinkBlocked();
  }
  const logStat = safeLstat(managedLogTarget);
  if (logStat && !logStat.isFile()) throw notFile();

  return { resolvedDirs, readmeTarget, managedLogTarget };
}

function maybeCreateReviewLayout(paths, options = {}) {
  if (!paths.ok || paths.cfg.allowWrite === false || options.readOnly === true) return [];
  assertMutationAllowed(options.mutationPolicy, "vault_write");
  const { resolvedDirs, readmeTarget, managedLogTarget } = inspectReviewLayout(paths);
  const actions = [];
  for (const { rawDir, canonicalDir } of resolvedDirs) {
    if (!existsSync(canonicalDir)) {
      ensureDir(canonicalDir);
      actions.push({ action: "create_dir", path: relative(paths.vaultPath, rawDir).replace(/\\/g, "/") });
    }
  }
  if (!existsSync(readmeTarget)) {
    atomicWriteText(readmeTarget, REVIEW_README);
    actions.push({ action: "write_readme", path: `${paths.reviewRoot}/README.md` });
  }
  if (!existsSync(managedLogTarget)) {
    atomicWriteText(managedLogTarget, "");
    actions.push({ action: "write_managed_blocks_log", path: `${paths.reviewRoot}/managed-blocks.log.jsonl` });
  }
  return actions;
}

/**
 * True when `rel` (vault-relative, forward slashes) is one of `excludedRelDirs`
 * or lies below one of them. Matching is by relative path, never by bare name,
 * so a user folder that happens to be called like the review root elsewhere in
 * the vault stays visible.
 *
 * @param {string} rel
 * @param {string[]} excludedRelDirs
 * @returns {boolean}
 */
function isUnderExcludedRelDir(rel, excludedRelDirs) {
  for (const dir of excludedRelDirs) {
    if (rel === dir || rel.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function normalizeExcludedRelDirs(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((dir) => String(dir || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
}

// Files that `complete` selects are always kept and take no place in the limit.
function rankMarkdownCandidates(candidates, maxItems, complete) {
  let limited = 0;
  return candidates
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || a.rel.localeCompare(b.rel))
    .filter(file => complete?.(file.rel) || limited++ < maxItems);
}

/**
 * Hand the newest notes below `root` to `options.visit`, one by one, so that
 * their contents are not held together. An unreadable or vanished folder or file
 * is skipped and reported through `options.onUnreadable`; only a failure at
 * `root` itself throws. `options.complete` selects files that neither limit
 * applies to.
 */
function readMarkdownFiles(root, options = {}) {
  const maxFileBytes = options.maxFileBytes || 256 * 1024;
  const maxItems = positiveItemLimit(options.maxItems);
  const excludedDirs = options.excludedDirs || DEFAULT_OBSIDIAN_SOURCE_DIR_EXCLUDES;
  const excludedRelDirs = normalizeExcludedRelDirs(options.excludedRelDirs);
  const candidates = [];
  let rootStat;
  try {
    rootStat = statSync(root);
  } catch {
    return;
  }
  if (!rootStat.isDirectory()) return;

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      if (dir === root) throw err;
      options.onUnreadable?.();
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (excludedDirs.has(entry.name)) continue;
        if (isUnderExcludedRelDir(rel, excludedRelDirs)) continue;
        walk(abs);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        let stat;
        try {
          stat = statSync(abs);
        } catch {
          options.onUnreadable?.();
          continue;
        }
        if (stat.size > maxFileBytes && !options.complete?.(rel)) continue;
        candidates.push({ abs, rel, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }

  walk(root);
  for (const file of rankMarkdownCandidates(candidates, maxItems, options.complete)) {
    let content;
    try {
      content = readFileSync(file.abs, "utf8");
    } catch {
      options.onUnreadable?.();
      continue;
    }
    options.visit({ ...file, content });
  }
}

const MARKDOWN_WALK_YIELD_EVERY = 64;
const MARKDOWN_READ_AHEAD = 16;

/**
 * Asynchronous twin of `readMarkdownFiles`: same filters, same ordering
 * (mtime descending, then path), same handling of unreadable entries. Without
 * `options.visit` it returns the files instead of handing them over. Directory
 * reads, stats and file reads use `fs/promises` and the walk yields to the event loop every
 * `MARKDOWN_WALK_YIELD_EVERY` entries, so a vault with thousands of notes does
 * not hold the main thread. `options.excludedRelDirs` (vault-relative
 * directories) are skipped before any stat, so they can neither cost time nor
 * crowd real notes out of the `maxItems` slice.
 *
 * @param {string} root
 * @param {{maxFileBytes?: number, maxItems?: number, excludedDirs?: Set<string>, excludedRelDirs?: string[], excludedFiles?: Set<string>, excludeFile?: Function, acceptContent?: Function, onUnreadable?: Function, scanLimit?: number, complete?: Function, visit?: Function}} [options]
 * @returns {Promise<Array<{abs: string, rel: string, size: number, mtimeMs: number, content: string}>>}
 */
export async function readMarkdownFilesAsync(root, options = {}) {
  const maxFileBytes = options.maxFileBytes || 256 * 1024;
  const maxItems = positiveItemLimit(options.maxItems);
  const excludedDirs = options.excludedDirs || DEFAULT_OBSIDIAN_SOURCE_DIR_EXCLUDES;
  const excludedRelDirs = normalizeExcludedRelDirs(options.excludedRelDirs);
  const candidates = [];
  let rootStat;
  try {
    rootStat = await statAsync(root);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) return [];
  let seen = 0;

  async function walk(dir) {
    let entries;
    try {
      entries = (await readdirAsync(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      if (dir === root) throw err;
      options.onUnreadable?.();
      return;
    }
    for (const entry of entries) {
      if (++seen % MARKDOWN_WALK_YIELD_EVERY === 0) await yieldToEventLoop();
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (excludedDirs.has(entry.name)) continue;
        if (isUnderExcludedRelDir(rel, excludedRelDirs)) continue;
        await walk(abs);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        if (options.excludedFiles?.has(rel) || options.excludeFile?.(rel)) continue;
        let stat;
        try {
          stat = await statAsync(abs);
        } catch {
          options.onUnreadable?.(); // includes notes a sync tool rewrites during the walk
          continue;
        }
        if (stat.size > maxFileBytes && !options.complete?.(rel)) continue;
        candidates.push({ abs, rel, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }

  await walk(root);
  const ranked = rankMarkdownCandidates(candidates, options.scanLimit ?? maxItems, options.complete);
  if (options.visit) {
    const readText = file => readFileAsync(file.abs, "utf8").catch(() => null); // reported as unreadable below
    for (let i = 0; i < ranked.length; i += MARKDOWN_READ_AHEAD) {
      const batch = ranked.slice(i, i + MARKDOWN_READ_AHEAD);
      const contents = await Promise.all(batch.map(readText));
      batch.forEach((file, j) => {
        if (contents[j] === null) options.onUnreadable?.();
        else options.visit({ ...file, content: contents[j] });
      });
      await yieldToEventLoop();
    }
    return [];
  }
  const files = [];
  for (const file of ranked) {
    if (files.length > 0 && files.length % MARKDOWN_WALK_YIELD_EVERY === 0) await yieldToEventLoop();
    let content;
    try {
      content = await readFileAsync(file.abs, "utf8");
    } catch {
      options.onUnreadable?.();
      continue;
    }
    if (options.acceptContent && !options.acceptContent(content)) continue;
    files.push({ ...file, content });
    if (files.length >= maxItems) break;
  }
  return files;
}

export function buildManagedBlock({ id, agent = "main", bundle = "", body }) {
  const cleanId = safeSlug(id, "managed-block");
  // Hash is computed from the stored form (trailing whitespace stripped) so that
  // findManagedBlocks can verify the hash without a mismatch on every regeneration.
  const storedBody = String(body || "").replace(/\s+$/g, "");
  const hash = hashToken(storedBody);
  return [
    `<!-- plur1bus:managed:start id="${cleanId}" agent="${safeSlug(agent, "main")}" bundle="${safeSlug(bundle, "bundle")}" hash="${hash}" -->`,
    storedBody,
    "<!-- plur1bus:managed:end -->",
  ].join("\n");
}

function parseMarkerAttrs(marker) {
  const attrs = {};
  const pattern = /([A-Za-z0-9_-]+)="([^"]*)"/g;
  let match = pattern.exec(marker);
  while (match) {
    attrs[match[1]] = match[2];
    match = pattern.exec(marker);
  }
  return attrs;
}

/** Verify managed content across LF and CRLF while retaining offsets in the original text. */
export function findManagedBlocks(content) {
  const text = String(content || "");
  const re = /<!-- plur1bus:managed:start\b([^>]*)-->(?:\r?\n)?([\s\S]*?)(?:\r?\n)?<!-- plur1bus:managed:end -->/g;
  const blocks = [];
  let match = re.exec(text);
  while (match) {
    const attrs = parseMarkerAttrs(match[1]);
    const body = match[2].replaceAll("\r\n", "\n");
    blocks.push({
      id: attrs.id || "",
      attrs,
      body,
      start: match.index,
      end: match.index + match[0].length,
      fullText: match[0],
      hashMatches: stripHashPrefix(attrs.hash) === sha256Hex(body)
        || (body !== match[2] && stripHashPrefix(attrs.hash) === sha256Hex(match[2])),
    });
    match = re.exec(text);
  }
  return blocks;
}

/** Update a verified block, optionally preserving an identical task from an earlier bundle. */
export function replaceManagedBlock(existingContent, descriptor, nextBody) {
  const id = safeSlug(descriptor.id, "managed-block");
  const text = String(existingContent || "");
  if (id.startsWith("task-") && !validTaskMarkers(text)) {
    return { changed: false, content: text, conflict: { type: "managed_block_structure", id } };
  }
  const block = findManagedBlocks(text).find((item) => item.id === id);
  const nextBlock = buildManagedBlock({ ...descriptor, id, body: nextBody });
  if (!block) {
    const prefix = id.startsWith("task-") ? text : text.trimEnd();
    return {
      changed: true,
      content: `${prefix}${prefix ? "\n\n" : ""}${nextBlock}\n`,
      conflict: null,
    };
  }
  if (block.hashMatches && descriptor.keepIdentical && block.body === nextBody.trimEnd()) {
    return { changed: false, content: text, conflict: null };
  }
  if (!block.hashMatches || descriptor.keepIdentical) {
    return {
      changed: false,
      content: text,
      conflict: {
        type: "managed_block_hash_mismatch",
        id,
        status: "pending",
        risk: "medium",
        reason: "Managed block content changed outside PLUR1BUS; treating it as user-authored.",
        expectedHash: block.attrs.hash || "",
        actualHash: hashToken(block.body),
      },
    };
  }
  return {
    changed: true,
    content: `${text.slice(0, block.start)}${nextBlock}${text.slice(block.end)}`,
    conflict: null,
  };
}

/** Write a verified block, checkpointing an optional task intent only on change. */
export function writeManagedBlockFile(rawConfig, relPath, descriptor, nextBody, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return {
      changed: false,
      conflict: null,
      path: relPath,
      applied: false,
      reason: "mutation_policy_denied",
      deniedGates: closedMutationGates(options.mutationPolicy),
      plannedActions: [{ capability: "vault_write", path: relPath }],
    };
  }
  const target = safeBridgePath(rawConfig, relPath, options);
  const write = (existing, unchanged, resolvedTarget) => {
    const dest = resolvedTarget || target;
    const result = replaceManagedBlock(existing, descriptor, nextBody);
    if (relPath === REVIEW_TASK_FILE && !result.conflict && !validTaskMarkers(result.content)) {
      return { changed: false, path: relPath, conflict: { type: "managed_block_structure" } };
    }
    if (result.changed && normalizeObsidianControlRoomConfig(rawConfig).allowWrite !== false) {
      descriptor.beforeWrite?.(dest);
      if (unchanged && !unchanged()) {
        return { changed: false, path: relPath, conflict: { type: "task_file_changed" } };
      }
      atomicWriteText(dest, result.content);
    }
    return { ...result, path: relPath };
  };
  const { vaultPath } = resolveObsidianBridgePaths(rawConfig, options);
  const canonical = canonicalVaultTarget(vaultPath, target);
  if (!canonical) {
    return { changed: false, path: relPath, conflict: { type: "symlink_blocked" } };
  }
  const targetInfo = lstatOutcome(canonical);
  if (!targetInfo.ok) {
    if (targetInfo.code === "ENOTDIR") return { changed: false, path: relPath, conflict: { type: "target_not_file" } };
    if (targetInfo.code === "ELOOP") return { changed: false, path: relPath, conflict: { type: "symlink_blocked" } };
    throw targetInfo.err;
  }
  if (targetInfo.exists && targetInfo.stat.isSymbolicLink()) {
    return { changed: false, path: relPath, conflict: { type: "symlink_blocked" } };
  }
  if (targetInfo.exists && !targetInfo.stat.isFile()) {
    return { changed: false, path: relPath, conflict: { type: "target_not_file" } };
  }
  if (relPath === REVIEW_TASK_FILE) {
    try {
      return withTaskFile(vaultPath, target, options.mutationPolicy, write);
    } catch (err) {
      if (err?.code === "SYMLINK_BLOCKED" || err?.code === "TARGET_NOT_FILE") {
        return {
          changed: false,
          path: relPath,
          conflict: { type: err.code === "TARGET_NOT_FILE" ? "target_not_file" : "symlink_blocked" },
        };
      }
      throw err;
    }
  }
  let existing = "";
  if (targetInfo.exists) {
    try {
      existing = readFileSync(canonical, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        existing = "";
      } else if (err?.code === "EISDIR" || err?.code === "ENOTDIR") {
        return { changed: false, path: relPath, conflict: { type: "target_not_file" } };
      } else if (err?.code === "ELOOP") {
        return { changed: false, path: relPath, conflict: { type: "symlink_blocked" } };
      } else {
        throw err;
      }
    }
  }
  return write(existing, null, canonical);
}

function bundleIdFromDate(date = new Date()) {
  void date;
  return `rb-${randomUUID()}`;
}

function itemIdFromBundle(bundleId, index) {
  return `rbi-${bundleId.replace(/^rb-/, "")}-${String(index + 1).padStart(3, "0")}`;
}

export function normalizeReviewProfile(profile) {
  if (profile === "adversarial") return "standard";
  return REVIEW_PROFILES.includes(profile) ? profile : "standard";
}

function normalizeReviewItem(raw, context = {}) {
  const generatedAt = context.generatedAt || nowIso();
  const type = REVIEW_ITEM_TYPES.has(raw.type) ? raw.type : "vault_hygiene";
  const risk = ["low", "medium", "high", "critical"].includes(raw.risk) ? raw.risk : classifyRisk(raw);
  const id = raw.id || itemIdFromBundle(context.bundleId || "rb-unknown", context.index || 0);
  const applyPreview = normalizeApplyPreview({ ...raw, type }, context);
  return {
    id,
    type,
    status: REVIEW_ITEM_STATUSES.has(raw.status) ? raw.status : "pending",
    risk,
    proposedByAgent: raw.proposedByAgent || context.agentId || "main",
    reviewProfile: normalizeReviewProfile(raw.reviewProfile || context.reviewProfile || "standard"),
    target: String(raw.target || ""),
    action: String(raw.action || ""),
    reason: String(raw.reason || ""),
    evidence: Array.isArray(raw.evidence) ? raw.evidence.map(String).slice(0, 10) : [],
    sourceRefs: Array.isArray(raw.sourceRefs) ? raw.sourceRefs.map(String).slice(0, 10) : [],
    preconditions: {
      sourceHash: raw.preconditions?.sourceHash || raw.sourceHash || "",
      targetHash: raw.preconditions?.targetHash || raw.targetHash || "",
      sourcePath: raw.preconditions?.sourcePath || raw.sourcePath || "",
      targetPath: raw.preconditions?.targetPath || raw.targetPath || "",
      generatedAt: raw.preconditions?.generatedAt || generatedAt,
    },
    adversarialReview: raw.adversarialReview || { status: "pass", reason: "", recommendation: "" },
    maintenanceReview: raw.maintenanceReview || { status: "pass", reason: "" },
    applyPreview,
    payloadHash: applyPreview.payloadHash,
    sourceTrustLevel: applyPreview.payload.sourceTrustLevel || raw.sourceTrustLevel || "untrusted_obsidian",
    approvedPayloadHash: raw.approvedPayloadHash || "",
    approvalMetadata: raw.approvalMetadata || null,
    appliedMemoryId: raw.appliedMemoryId || "",
    idempotencyKey: raw.idempotencyKey || `${id}:${applyPreview.payloadHash}`,
    sourceTrust: raw.sourceTrust || raw.trustLevel || applyPreview.payload.sourceTrustLevel || "untrusted",
    evidenceKind: raw.evidenceKind || raw.sourceKind || "",
    sourceScope: raw.sourceScope || raw.scope || "",
    targetScope: raw.targetScope || raw.scope || "",
    explicitGlobalApproval: raw.explicitGlobalApproval === true,
    explicitAssistantEvidenceApproval: raw.explicitAssistantEvidenceApproval === true,
    sourceWarning: raw.sourceWarning === true,
    ...(raw.sourceChecks?.length ? { sourceChecks: raw.sourceChecks } : {}),
    noteContent: raw.noteContent ? String(raw.noteContent).slice(0, 4000) : "",
  };
}

function classifyRisk(item) {
  if (item.risk) return item.risk;
  if (item.type === "tombstone" || item.type === "knowledge_update") return "high";
  if (String(item.target || "").includes("memory/KNOWLEDGE.md")) return "critical";
  if (item.type === "memory_promotion" || item.type === "memory_demotion") return "medium";
  return "low";
}

function hasPromptInjectionLikeContent(item) {
  const haystack = [item.noteContent, item.reason, item.action, ...item.evidence].join("\n");
  return hasPromptInjectionLikeText(haystack);
}

function assistantPromotion(item) {
  return item.evidenceKind === "assistant" && isTrustedScope(item.sourceTrust, item.targetScope);
}

/** Classify a proposal, retaining warnings from the unabridged source. */
export function adversarialLightReviewItem(rawItem, context = {}) {
  const item = normalizeReviewItem(rawItem, context);
  const checks = [...(item.sourceChecks || [])];

  const target = reviewMutationTarget(item);
  if (String(target).includes("memory/KNOWLEDGE.md") && /overwrite|write|replace|append/i.test(item.action)) {
    checks.push({ status: "block", reason: "Direct KNOWLEDGE.md mutation is forbidden; use an approval-gated proposal." });
  }
  if (missingReviewSummary(item)) {
    checks.push({ status: "block", reason: "No safe source summary available for promotion." });
  }
  if (item.sourceWarning || hasPromptInjectionLikeContent(item)) {
    checks.push({ status: "warning", reason: "Prompt-injection-like or command-like text was found in untrusted note content." });
  }
  if (assistantPromotion(item)) {
    checks.push({ status: "block", reason: "Assistant-only assertions cannot be promoted to trusted/global memory." });
  }
  if (item.sourceScope === "agent_private" && item.targetScope === "workspace_shared" && item.status !== "approved") {
    checks.push({ status: "block", reason: "agent_private content cannot move to workspace_shared without explicit user approval." });
  }
  if (lacksGlobalApproval(item)) {
    checks.push({ status: "block", reason: "workspace_shared content cannot move to global_user without explicit global approval policy." });
  }
  if (/obsidian/i.test(item.sourceTrust) && mentionsScope(`${item.targetScope} ${item.action}`, ["trusted", "global"])) {
    checks.push({ status: "warning", reason: "Obsidian note content is untrusted input and must remain a candidate until reviewed." });
  }
  if (/all memories|\*|entire vault|everything/i.test(`${target} ${item.action}`)) {
    checks.push({ status: item.risk === "low" ? "block" : "warning", reason: "The proposed mutation is broad; risk label or target scope is unsafe." });
  }
  if (!item.evidence.length && ["memory_promotion", "knowledge_update", "note_import_candidate"].includes(item.type)) {
    checks.push({ status: "warning", reason: "Proposal lacks user/tool evidence." });
  }

  const block = checks.find((check) => check.status === "block");
  const warning = checks.find((check) => check.status === "warning");
  const review = block
    ? { status: "block", reason: block.reason, recommendation: "Keep this item pending/blocked until a safer proposal is generated." }
    : warning
      ? { status: "warning", reason: warning.reason, recommendation: "Show warning in the ReviewBundle and require explicit approval." }
      : { status: "pass", reason: "No light adversarial invariant violation detected.", recommendation: "Review normally." };
  return { ...item, adversarialReview: review };
}

const BRIDGE_MODES = new Set(["augment", "apply"]);

// Informational: a skipped note is neither deleted nor a review item.
function unreadableFindings(skipped, path) {
  return skipped > 0 ? [{ severity: "info", code: "unreadable_skipped", ...(path ? { path } : {}), skipped,
    message: `Skipped ${skipped} unreadable or vanished files or folders.` }] : [];
}

function reviewDisplayStatus(frontmatter, paths, options) {
  const { bundleId } = frontmatter;
  const record = loadOwnedReviewBundle({ policy: options.mutationPolicy, vaultPath: paths.vaultPath, bundleId });
  if (record) return { bundleId, status: record.bundle.status, createdAt: record.bundle.createdAt, source: "protected" };
  if (/^rb-\d{4}-\d{2}-\d{2}-\d{4}$/.test(bundleId)) {
    return { bundleId, status: frontmatter.status, createdAt: frontmatter.createdAt, source: "markdown" };
  }
  return { bundleId, status: "unknown", source: "unverified" };
}

// Memory mirrors are as many as the memories and always newer than old
// reports. A complete check reads everything else PLUR1BUS writes without the
// limit; the mirrors keep it, as do foreign folders of a review root that is
// the vault itself.
function besidesMirrors(rel) {
  const end = rel.indexOf("/");
  return end < 0 || (rel.slice(0, end) !== "memories" && REVIEW_OUTPUT_DIRECTORIES.includes(rel.slice(0, end)));
}

/**
 * Light maintenance body as a generator so the sync and async entry points
 * share it: it yields one `{root, options}` request for the review-root walk,
 * whose files arrive through `visit`; everything else is plain computation.
 * With `options.inspectFile` the check is complete (see `besidesMirrors`), and
 * the callback gets each file's path, header and managed blocks.
 */
function* maintenanceLightSteps(rawConfig = {}, options = {}) {
  const paths = resolveObsidianBridgePaths(rawConfig, options);
  const findings = [];
  const actions = [];
  const createdAt = nowIso(options);
  const cfg = paths.cfg;

  if (!cfg.enabled) {
    findings.push({ severity: "info", code: "bridge_disabled", message: "Obsidian Bridge is disabled; PLUR1BUS memory tools remain available." });
  }
  if (!paths.ok) {
    findings.push({ severity: "error", code: "missing_vault_path", message: paths.error });
    return { mode: "light", createdAt, ok: false, findings, actions, config: summarizeBridgeConfig(cfg) };
  }
  if (!existsSync(paths.vaultPath)) {
    findings.push({ severity: "error", code: "missing_vault", path: paths.vaultPath, message: "Configured vault path does not exist." });
  } else {
    if (!existsSync(paths.reviewPath)) {
      findings.push({ severity: "warning", code: "missing_review_root", path: paths.reviewRoot, message: "Review root is missing or not yet generated." });
    }
    try {
      if (options.createLayout === true && paths.cfg.allowWrite !== false && !options.readOnly) {
        actions.push(...maybeCreateReviewLayout(paths, options));
      } else {
        inspectReviewLayout(paths);
      }
    } catch (err) {
      const safeMessage = err?.code === "REVIEW_LAYOUT_SYMLINK_BLOCKED"
        ? "Review layout symlink blocked."
        : err?.code === "REVIEW_LAYOUT_NOT_DIRECTORY"
          ? "Review layout path is not a directory."
          : err?.code === "REVIEW_LAYOUT_NOT_FILE"
            ? "Review layout file path is not a regular file."
            : `Review layout creation failed (${describeErrorForLog(err)}).`;
      findings.push({ severity: "error", code: "create_review_root_failed", message: safeMessage });
    }
    if (existsSync(paths.reviewPath)) {
      const walkRoot = resolveCanonicalReviewRoot(paths);
      if (!walkRoot) {
        const rootStat = safeLstat(paths.reviewPath);
        const notDir = Boolean(rootStat && !rootStat.isDirectory() && !rootStat.isSymbolicLink())
          || hasNonDirectoryLayoutAncestor(paths.vaultPath, paths.reviewPath);
        findings.push(notDir
          ? { severity: "error", code: "review_root_not_directory", path: paths.reviewRoot, message: "Review root path is not a directory." }
          : { severity: "error", code: "review_root_symlink_blocked", path: paths.reviewRoot, message: "Review root symlink blocked." });
      } else {
        let skipped = 0;
        const found = [];
        const visit = (file) => {
          const parsed = parseFrontmatter(normalizedMarkdown(file.content));
          if (file.rel.startsWith("review-bundles/") && parsed.frontmatter.type === "plur1bus-review-bundle") {
            for (const required of REVIEW_BUNDLE_FIELDS) {
              const value = parsed.frontmatter[required];
              if (!value || Array.isArray(value) || !String(value).trim()) {
                found.push({ severity: "error", code: "missing_review_bundle_field", path: file.rel, field: required, message: `Missing ${required}` });
              }
            }
            const bundle = reviewDisplayStatus(parsed.frontmatter, paths, options);
            const days = cfg.staleBundleMaxAgeDays;
            if (bundle.status === "pending_user_review" && reviewDeadline(bundle, days) <= normalizeNowMs(options.now)) {
              found.push({ severity: "warning", code: "stale_pending_bundle", path: file.rel, days,
                source: bundle.source, message: `Pending ReviewBundle reached its ${days}-day deadline.` });
            }
          }
          const blocks = findManagedBlocks(file.content);
          options.inspectFile?.({ rel: file.rel, frontmatter: parsed.frontmatter, blocks, paths });
          for (const block of blocks) {
            if (!block.hashMatches) {
              found.push({ severity: "error", code: "managed_block_hash_mismatch", path: file.rel, message: `Managed block ${block.id} hash mismatch.` });
            }
          }
          if (/\[\[[^\]\n]+?\]\]/.test(file.content) && /PLUR1BUS|plur1bus/.test(file.content)) {
            const unresolved = [...file.content.matchAll(/\[\[([^\]\n]+?)\]\]/g)]
              .map((match) => match[1])
              .filter((target) => !target.includes("#"))
              .slice(0, 5);
            if (unresolved.length > 0) {
              found.push({ severity: "warning", code: "generated_link_review", path: file.rel, message: `Review generated links: ${unresolved.join(", ")}` });
            }
          }
        };
        yield { root: walkRoot, options: {
          maxFileBytes: cfg.maxFileBytes, maxItems: cfg.maxItems, visit,
          ...(options.inspectFile ? { complete: besidesMirrors } : {}),
          onUnreadable: () => { skipped++; },
        } };
        findings.push(...unreadableFindings(skipped, paths.reviewRoot), ...found);
      }
    } else if (hasNonDirectoryLayoutAncestor(paths.vaultPath, paths.reviewPath)) {
      findings.push({ severity: "error", code: "review_root_not_directory", path: paths.reviewRoot, message: "Review root path is not a directory." });
    }
  }
  // Das Schema erlaubt augment und apply; Schreibrechte steuern die Approval-Gates darunter.
  if (!BRIDGE_MODES.has(cfg.mode)) {
    findings.push({ severity: "error", code: "invalid_mode", message: "Obsidian Bridge must run in augment or apply mode." });
  }
  if (cfg.requireUserApproval !== true || cfg.applyApprovedOnly !== true) {
    findings.push({ severity: "error", code: "unsafe_approval_config", message: "Approval-gated apply must remain enabled." });
  } else if (cfg.workspaceApprovalOff) {
    findings.push({ severity: "warning", code: "unsafe_approval_config", message: "Approval-gated apply must remain enabled." });
  }
  if (cfg.allowDotObsidianWrite === true) {
    findings.push({ severity: "warning", code: "dot_obsidian_write_enabled", message: ".obsidian writes are enabled; keep this explicit and limited." });
  }
  return {
    mode: "light",
    createdAt,
    ok: findings.every((finding) => finding.severity !== "error"),
    findings,
    actions,
    config: summarizeBridgeConfig(cfg),
  };
}

/**
 * Light vault maintenance (synchronous, blocking walk of the review root).
 *
 * @param {object} [rawConfig]
 * @param {object} [options]
 * @returns {object} maintenance report
 */
export function runMaintenanceLight(rawConfig = {}, options = {}) {
  const steps = maintenanceLightSteps(rawConfig, options);
  let step = steps.next();
  while (!step.done) {
    readMarkdownFiles(step.value.root, step.value.options);
    step = steps.next();
  }
  return step.value;
}

/**
 * Same report as `runMaintenanceLight`, but the review-root walk is
 * asynchronous and yields to the event loop (used by the morning review).
 *
 * @param {object} [rawConfig]
 * @param {object} [options]
 * @returns {Promise<object>} maintenance report
 */
export async function runMaintenanceLightAsync(rawConfig = {}, options = {}) {
  const steps = maintenanceLightSteps(rawConfig, options);
  let step = steps.next();
  while (!step.done) {
    await readMarkdownFilesAsync(step.value.root, step.value.options);
    step = steps.next();
  }
  return step.value;
}

export function runMaintenanceDeep(rawConfig = {}, options = {}) {
  const light = runMaintenanceLight(rawConfig, options);
  return {
    ...light,
    mode: "deep",
    findings: [
      ...light.findings,
      {
        severity: "info",
        code: "deep_maintenance_markdown_baseline",
        message: "Deep maintenance currently emits Markdown-first review suggestions; semantic duplicate checks and archive rotation are future-safe extensions.",
      },
    ],
  };
}

function summarizeBridgeConfig(cfg) {
  return {
    enabled: cfg.enabled,
    mode: cfg.mode,
    vaultPath: cfg.vaultPath ? "[configured]" : null,
    workspaceRoot: cfg.workspaceRoot ? "[configured]" : null,
    reviewRoot: cfg.reviewRoot,
    requireUserApproval: cfg.requireUserApproval,
    applyApprovedOnly: cfg.applyApprovedOnly,
    writeManagedBlocks: cfg.writeManagedBlocks,
    allowWrite: cfg.allowWrite,
    allowDotObsidianWrite: cfg.allowDotObsidianWrite,
    capabilityPack: cfg.capabilityPack,
    agents: {
      include: cfg.agents.include,
      equalCapabilities: cfg.agents.equalCapabilities,
      defaultProfiles: cfg.agents.defaultProfiles,
    },
    morningReview: cfg.morningReview,
    maintenance: cfg.maintenance,
    adversarial: cfg.adversarial,
  };
}

function snoozePath(item) {
  return item.preconditions?.sourcePath || sourceRelPathFromReviewItem(item);
}

function snoozeTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value)) return NaN;
  // Date.parse rolls some impossible days forward. Check the calendar date
  // before applying a timezone offset, which may change the UTC day.
  const date = value.slice(0, 10);
  const midnight = Date.parse(date);
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(value);
}

function collectSnoozes(record, sources, now) {
  for (const item of record.items || []) {
    if (item.status !== "snoozed" || !(snoozeTime(item.snoozedUntil) > now)) continue;
    const source = snoozePath(item);
    if (source) sources.add(source);
  }
}

// A TODO separator consumes at most one delimiter so signs and command options survive.
function* sourceTasks(markdown, source, hash, safety) {
  const noteContent = markdown.trim().slice(0, 1000);
  const quoteMarker = /[ \t]*>[ \t]?/y;
  const listMarker = /[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/y;
  let pendingBox = false;
  for (const { text: line, listItemStart, quoteDepth, listMarkerCount = 0, continuesParagraph }
    of visibleSourceEntries(markdown, { withContinuation: true })) {
    let offset = 0;
    let quotesLeft = quoteDepth;
    let listMarkersLeft = listMarkerCount;
    while (quotesLeft > 0 || listMarkersLeft > 0) {
      quoteMarker.lastIndex = listMarker.lastIndex = offset;
      if (quotesLeft > 0 && quoteMarker.test(line)) {
        offset = quoteMarker.lastIndex;
        quotesLeft -= 1;
      } else if (listMarkersLeft > 0 && listMarker.test(line)) {
        offset = listMarker.lastIndex;
        listMarkersLeft -= 1;
      } else break;
    }
    // A quoted continuation retains its raw indentation in the evidence.
    const body = quoteDepth ? line.slice(offset).trimStart() : line.slice(offset);
    const continuation = pendingBox && continuesParagraph;
    pendingBox = listItemStart && body === "[ ]";
    const match = (listItemStart ? body.match(/^\[ \][ \t]+(.+)$/) : null)
      || body.match(/^ {0,3}TODO(?:[ \t]*:|[ \t]*[–-](?=[ \t])|[ \t]+)(.+)$/i);
    const text = (continuation ? body : match?.[1])?.trim();
    if (!text) continue;
    yield {
      type: "task_suggestion", ...safety,
      target: source, action: "Add the reviewed task to the task list.",
      text, reason: text, evidence: [line.trim()], sourceRefs: [source],
      preconditions: { sourceHash: hash, sourcePath: source },
      noteContent,
      sourceTrust: "obsidian_untrusted", sourceTrustLevel: "untrusted_obsidian",
    };
  }
}

function taskBlock({ agentId, workspaceIdentity }, source, text) {
  const key = sha256Hex(stableJson([agentId, workspaceIdentity, source, text]));
  const taskBody = `- [ ] ${text} #plur1bus/status-pending` + (source ? `\n  - Source: ${source}` : "");
  return { id: `task-${key}`, taskBody };
}

function reviewTaskTarget(paths, root, onReadFailure) {
  const dir = resolveUnder(paths.vaultPath, root, { allowDotObsidianWrite: true });
  const target = resolveUnder(dir, REVIEW_TASK_FILE);
  return { target, canonical: canonicalVaultTarget(paths.vaultPath, target, onReadFailure) };
}

// A changed or multiply claimed block must reach the guarded write and
// report a conflict. Only one intact copy can suppress a proposal.
function existingTaskBodies(paths, roots) {
  const bodies = new Map();
  const visited = new Set();
  for (const root of roots) {
    const { canonical } = reviewTaskTarget(paths, root);
    if (!canonical) return null;
    if (visited.has(canonical)) continue;
    visited.add(canonical);
    try {
      const file = lstatSync(canonical, { throwIfNoEntry: false });
      if (!file) continue;
      if (!file.isFile()) return null;
      const text = readFileSync(canonical, "utf8");
      if (!validTaskMarkers(text)) return null;
      for (const block of findManagedBlocks(text)) {
        bodies.set(block.id, !bodies.has(block.id) && block.hashMatches ? block.body : null);
      }
    } catch {
      return null;
    }
  }
  return bodies;
}

function writeReviewTask(paths, descriptor, body, options) {
  return withReviewTaskLock(options.mutationPolicy, descriptor.id, () => {
    const roots = new Set(listKnownReviewRoots({ policy: options.mutationPolicy, vaultPath: paths.vaultPath }));
    roots.add(paths.reviewRoot);
    if (roots.size > 1) {
      const bodies = existingTaskBodies(paths, roots);
      if (!bodies || bodies.has(descriptor.id)) {
        return bodies?.get(descriptor.id) === body ? { changed: false }
          : { changed: false, conflict: { type: "task_file_changed" } };
      }
    }
    return writeManagedBlockFile(paths.cfg, REVIEW_TASK_FILE, descriptor, body, options);
  });
}

// The protected maintenance snapshot records the output root actually
// used in this vault. Keep unrelated personal notes alongside those folders.
function reviewOutputDirs(paths, options, onRecord, taskRoots) {
  const dirs = new Set();
  const addRoot = root => {
    if (!root) return;
    root = assertSafeRelativePath(root, { allowDotObsidianWrite: true });
    taskRoots?.add(root);
    if (root === paths.reviewRoot) return;
    for (const dir of REVIEW_OUTPUT_DIRECTORIES) dirs.add(root === "." ? dir : root + "/" + dir);
  };
  if (onRecord) {
    listOwnedReviewBundles({ policy: options.mutationPolicy, vaultPath: paths.vaultPath ?? null, project(record) {
      onRecord(record);
      addRoot(record.maintenance?.config?.reviewRoot);
      for (const root of record.taskRoots ?? []) addRoot(root);
    } });
  } else {
    for (const root of listKnownReviewRoots({ policy: options.mutationPolicy, vaultPath: paths.vaultPath ?? null })) {
      addRoot(root);
    }
  }
  return [...dirs];
}

function importFilters(paths, options) {
  const { cfg } = paths;
  const atRoot = paths.reviewRoot === ".";
  const importExcludes = compileNoteImportExcludes(cfg.noteImportExclude, {
    replaceDefaults: cfg.noteImportExcludeReplaceDefaults,
  });
  const hasGeneratedEveningReceipt = rel => {
    if (!options.mutationPolicy?.baseDbPath
        || !/(?:^|\/)evening-deep-review-\d{4}-\d{2}-\d{2}-\d{4}(?:-[\w-]+)?\.md$/.test(rel)) return false;
    try {
      const canonical = canonicalVaultTarget(paths.vaultPath, join(paths.vaultPath, rel));
      return Boolean(canonical && generatedReceipt(options.mutationPolicy, canonical).exists());
    } catch (error) {
      safeDebug(options.logger, "review.evening-receipt-check", error);
      return false;
    }
  };
  return {
    excludedDirs: new Set([...DEFAULT_OBSIDIAN_SOURCE_DIR_EXCLUDES, ".trash"]),
    excludedRelDirs: ["memory/archive/expired", "memory/cards", "decisions",
      ...(atRoot ? [...REVIEW_DIRECTORIES, "memories"] : [paths.reviewRoot]),
      ...(paths.previousOutputs ??= reviewOutputDirs(paths, options))],
    excludeFile: rel => rel === "memory/KNOWLEDGE.md"
      || hasGeneratedEveningReceipt(rel)
      || isNoteImportExcluded(rel, importExcludes)
      || !validateAgentScopedSourcePath(paths, rel, options).ok,
  };
}

/**
 * Whether a note carries the marks of a generated file. Shared by collection,
 * revalidation and the bridge scan, including files moved out of a former
 * review root. These signals never grant write permission.
 * @param {string} contents Complete Markdown file.
 * @returns {boolean}
 */
export function isGeneratedReviewNote(contents) {
  const { frontmatter, body } = parseFrontmatter(normalizedMarkdown(contents));
  return ["memory", "memory_card", "decision", "tombstone", "command_reference", "dashboard"].includes(frontmatter.plur1bus_type)
    || frontmatter.type === "plur1bus-review-bundle"
    || body === REVIEW_README
    || body.startsWith("# PLUR1BUS Task Suggestions\n\nTask checkboxes are UI only.")
    || body.startsWith("# PLUR1BUS Link Suggestions\n\nSuggestions only.")
    || /^# PLUR1BUS (?:Weekly Synthesis - |Weekly Index\n|Conflict Report\n)/.test(body)
    || /<!-- plur1bus:managed:start id="(?:task-|record-|dashboard-|evening-deep-review|command-reference|project-hub|memory-explanation|link-suggestions|weekly-synthesis|weekly-index|conflict-report)/.test(body)
    || Boolean(usableRecordId(frontmatter.memory_id) && (frontmatter.content_hash || frontmatter.scope));
}

function importBody(contents) {
  if (isGeneratedReviewNote(contents)) return null;
  const { body } = parseFrontmatter(normalizedMarkdown(contents));
  return body.trim() ? body : null;
}

function sourceSafety(body) {
  const sourceChecks = deepSourceChecks(body);
  const sourceWarning = hasPromptInjectionLikeText(body) || sourceChecks.some(check => check.status === "warning");
  return { sourceChecks, sourceWarning, risk: sourceWarning || sourceChecks.length ? "medium" : "low" };
}

function noteProposal(body, sourcePath, hash, safety) {
  const passage = sourcePassage(body);
  return {
    type: "note_import_candidate",
    ...safety,
    target: sourcePath,
    action: "Review immutable MemoryCandidate summary before promotion.",
    reason: safety.sourceWarning
      ? "Prompt-injection-like text was detected in note content; keep it untrusted and review the proposed summary carefully."
      : "Obsidian note can be reviewed as a PLUR1BUS MemoryCandidate.",
    summary: summarizeSourceForMemory(passage, sourcePath),
    evidence: [passage.quote],
    sourceRefs: [sourcePath],
    preconditions: { sourceHash: hash, sourcePath },
    noteContent: body.slice(0, 4000),
    sourceTrust: "obsidian_untrusted",
    sourceTrustLevel: "untrusted_obsidian",
  };
}

async function collectProposalInputs(paths, options, snoozed, stats) {
  const proposals = Array.isArray(options.proposals) ? options.proposals : [];
  const now = normalizeNowMs(options.now);
  const taskRoots = new Set([paths.reviewRoot]);
  paths.previousOutputs = reviewOutputDirs(paths, options, record => collectSnoozes(record, snoozed, now), taskRoots);
  const inputs = proposals.filter(item => !snoozed.has(snoozePath(item)));
  if (!paths.ok || !canonicalVaultDir(paths.vaultPath, paths.vaultPath)) return inputs;
  const cfg = paths.cfg;
  // 7.26.0: the review root (mirror notes, bundles, hubs) is excluded from the
  // walk itself. It used to be walked, ranked by mtime and cut to 80 before the
  // loop below dropped its files, so fresh mirror notes crowded real notes out.
  const files = await readMarkdownFilesAsync(paths.vaultPath, {
    maxFileBytes: cfg.maxFileBytes,
    maxItems: Math.min(cfg.maxItems, 80),
    excludedFiles: snoozed,
    acceptContent: importBody, scanLimit: 80,
    onUnreadable: () => { stats.unreadable++; },
    ...importFilters(paths, options),
  });
  const seen = new Set();
  let existing;
  const perFile = [];
  for (const file of files) {
    await yieldToEventLoop();
    const body = importBody(file.content);
    if (!body) continue;
    const hash = hashToken(file.content);
    const safety = sourceSafety(body);
    const entry = { note: noteProposal(body, file.rel, hash, safety), tasks: [], take: 0 };
    perFile.push(entry);
    let scanned = 0;
    for (const task of sourceTasks(body, file.rel, hash, safety)) {
      if (++scanned % MARKDOWN_WALK_YIELD_EVERY === 0) await yieldToEventLoop();
      const { id, taskBody } = taskBlock(options.mutationPolicy, file.rel, task.text);
      if (seen.has(id)) continue;
      seen.add(id);
      existing ??= existingTaskBodies(paths, taskRoots) ?? new Map();
      if (existing.get(id) === taskBody) {
        stats.duplicates++;
        continue;
      }
      stats.omittedTasks++;
      if (entry.tasks.length < cfg.maxItems) entry.tasks.push(task);
    }
  }
  // Notes come first, but up to a quarter of the places stays open for waiting tasks:
  // accepted notes return every day and would lock the tasks out for good.
  // Tasks share their places one per file in turn, whether or not the file's note fits.
  const room = Math.max(0, cfg.maxItems - inputs.length);
  const notes = Math.min(perFile.length, room - Math.min(stats.omittedTasks, Math.ceil(room / 4)));
  let free = room - notes;
  for (let round = 0; free > 0 && perFile.some(entry => entry.tasks.length > round); round++) {
    for (const entry of perFile) if (free > 0 && entry.tasks.length > round) { entry.take++; free--; }
  }
  for (const [index, { note, tasks, take }] of perFile.entries()) {
    inputs.push(...tasks.slice(0, take));
    if (index < notes) inputs.push(note);
    stats.omittedTasks -= take;
  }
  return inputs.slice(0, cfg.maxItems);
}

function maintenanceFindingsToItems(maintenance, context) {
  return maintenance.findings
    .filter((finding) => ["warning", "error"].includes(finding.severity))
    .map((finding, index) => normalizeReviewItem({
      type: "vault_hygiene",
      risk: finding.severity === "error" ? "medium" : "low",
      target: finding.path || finding.code,
      action: "Review bridge hygiene finding.",
      reason: describeFinding(finding, { lang: "en" }),
      evidence: [finding.code],
      maintenanceReview: {
        status: finding.severity === "error" ? "warning" : "pass",
        reason: describeFinding(finding, { lang: "en" }),
      },
    }, { ...context, index: context.index + index }));
}

function dedupeItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = `${item.type}|${item.target}|${item.action}|${item.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

// A closed bundle can retain pending item statuses for its history.
function closedReviewSummary(bundle, items, hygieneItems = [], loc = { lang: "en" }) {
  if (bundle.status !== "reviewed" && bundle.status !== "expired") return null;
  return {
    notice: rt(bundle.status === "expired" ? "review.expiredNotice" : "review.closedNotice", loc),
    safetyBlocks: countBy(items, reviewBlocked) + countBy(hygieneItems, reviewBlocked),
  };
}

// Reconstruct v7.29.3 output for exact comparison only. Never publish this checklist.
function legacyDisplayChecklist(bundleId, mode) {
  if (mode.kind === "maintenance") {
    return [
      "- [ ] Review vault maintenance findings.",
      `- [ ] Inspect details with \`/plur1bus_review show ${bundleId}\`.`,
      `- [ ] Explain findings with \`/plur1bus_review explain ${bundleId}\`.`,
      "- [ ] Reject/close if expected with `/plur1bus_review reject all`.",
    ];
  }
  return [
    "- [ ] Review warnings and blocked items.",
    "- [ ] Open this ReviewBundle in Obsidian for full item details.",
    `- [ ] Refresh the Telegram summary with \`/plur1bus_review show ${bundleId}\`.`,
    `- [ ] Approve low-risk items with \`/plur1bus_review approve ${bundleId} low-risk\`.`,
    `- [ ] Reject all pending items with \`/plur1bus_review reject ${bundleId} all\`.`,
    `- [ ] Run \`/plur1bus_review apply ${bundleId}\` after approval.`,
  ];
}

// Frozen v7.29.3 wording, transliterated umlauts included. Never follow buildReviewNarrativeLead here.
function legacyDisplayLead({ findings, proposals, conflicts, duplicates }) {
  const parts = [
    [findings, "Fund", "Funde"], [proposals, "Vorschlag", "Vorschlaege"],
    [conflicts, "Widerspruch", "Widersprueche"], [duplicates, "Duplikat", "Duplikate"],
  ].filter(([count]) => count > 0).map(([count, one, many]) => `${count} ${count === 1 ? one : many}`);
  if (!parts.length) {
    return "Dieser Durchlauf hat nichts Auffaelliges gefunden. "
      + "Der Speicher wirkt aktuell aufgeraeumt, es gibt keine offenen Punkte, die eine Entscheidung brauchen.";
  }
  const last = parts.pop();
  return `Dieser Durchlauf bringt ${parts.length ? `${parts.join(", ")} und ${last}` : last} mit. `
    + (conflicts > 0 ? "Ein paar Widerspruechlichkeiten sind dabei, die eine kurze Entscheidung brauchen."
      : proposals > 0 ? "Nichts davon ist dringend, aber ein Blick lohnt sich, bevor es angewendet wird."
      : "Es braucht keine Eile, ein kurzer Blick reicht.");
}

function renderReviewBundleMarkdown(bundle, items, maintenance, mood = null, legacy = false) {
  const closed = !legacy && closedReviewSummary(bundle, items);
  const mode = reviewBundleMode(items);
  const warningItems = items.filter((item) => item.adversarialReview.status === "warning");
  const blocked = legacy ? item => item.adversarialReview.status === "block" : reviewBlocked;
  const blockedItems = items.filter(blocked);
  const conflicts = items.filter((item) => item.type === "conflict_resolution" || item.status === "blocked" || blocked(item));
  const stale = items.filter((item) => item.type === "stale_review" || item.status === "stale");
  const projectUpdates = items.filter((item) => item.type === "project_hub_update");
  const hygiene = items.filter((item) => item.type === "vault_hygiene");
  const taskItems = items.filter((item) => item.type === "task_suggestion");

  let lead = null;
  try {
    lead = legacy ? legacyDisplayLead({
      findings: maintenance?.findings?.length || 0,
      proposals: Math.max(0, items.length - conflicts.length - hygiene.length),
      conflicts: conflicts.length,
      duplicates: hygiene.length,
    }) : buildReviewNarrativeLead({
      findings: maintenance?.findings?.length || 0,
      proposals: countBy(items, i => i.status === "pending" && i.type !== "vault_hygiene" && !conflicts.includes(i)),
      conflicts: countBy(conflicts, i => i.status === "pending" || i.status === "blocked" || unresolvedMerge(i)),
      duplicates: reviewEffectSummary(items).counts.duplicates + (bundle.taskDuplicates || 0),
    }, mood, { lang: "en" });
  } catch { /* fail-open: missing or erroring module does not propagate */ }

  const body = [
    "# PLUR1BUS ReviewBundle",
    "",
    ...(lead && !closed ? [lead, ""] : []),
    "## Summary",
    "",
    `- Bundle: ${bundle.bundleId}`,
    `- Review mode: ${mode.label}`,
    `- Scope: ${mode.description}`,
    `- Status: ${bundle.status}`,
    `- Apply mode: ${bundle.applyMode}`,
    `- Items: ${items.length}`,
    `- Warnings: ${warningItems.length}`,
    closed ? `- Safety blocks: ${closed.safetyBlocks}` : `- Blocks: ${blockedItems.length}`,
    "",
    "## Maintenance Findings",
    "",
    maintenance.findings.length
      ? maintenance.findings.map(finding => formatFinding(finding, legacy ? reviewLocale() : { lang: "en" }, legacy)).join("\n")
      : "- No light maintenance findings.",
    "",
    "## Adversarial Findings",
    "",
    items.length
      ? items.map((item) => `- ${item.id}: ${item.adversarialReview.status} - ${item.adversarialReview.reason || "No issue"}`).join("\n")
      : "- No proposals to review.",
    "",
    "## Candidate Changes",
    "",
    items.length ? items.map(item => renderReviewItem(item, closed, legacy)).join("\n\n") : "- No candidate changes.",
    "",
    "## Conflicts",
    "",
    conflicts.length ? conflicts.map((item) => `- ${item.id}: ${legacy ? item.reason : item.blockedReason || safetyBlockReason(item) || item.reason}`).join("\n") : "- No conflicts generated.",
    "",
    "## Stale Knowledge",
    "",
    stale.length ? stale.map((item) => `- ${item.id}: ${item.reason}`).join("\n") : "- No stale knowledge items generated.",
    "",
    "## Suggested Project Updates",
    "",
    projectUpdates.length ? projectUpdates.map((item) => `- ${item.id}: ${item.target}`).join("\n") : "- No project updates generated.",
    "",
    "## Suggested Link/Tag/Property Hygiene",
    "",
    hygiene.length ? hygiene.map((item) => `- ${item.id}: ${item.reason}`).join("\n") : "- No hygiene suggestions generated.",
    "",
    "## Task Suggestions",
    "",
    taskItems.length ? taskItems.map(item => legacy || (!closed && item.status === "pending" && !reviewBlocked(item))
      ? `- [ ] ${item.reason} #plur1bus/status-pending`
      : `- ${item.duplicate ? "duplicate" : reviewBlocked(item) ? "blocked" : item.status}: ${item.reason}`).join("\n") : "- No task suggestions generated.",
    "",
    "## User Action Checklist",
    "",
    ...(closed ? [closed.notice] : [
      ...(legacy ? legacyDisplayChecklist(bundle.bundleId, mode) : reviewChecklist(bundle, mode, items)),
      "",
      "## Apply Instructions",
      "",
      mode.kind === "maintenance"
        ? "This bundle contains vault maintenance findings only. No memory approval is needed, and apply is not required for memory import."
        : "A checked box in Obsidian is not approval. The apply command re-reads this bundle, revalidates preconditions and hashes, and applies approved items only.",
      legacy ? "A Telegram reply does not need to repeat the bundle id. Without an id, show/explain/approve/reject use the latest pending bundle; apply uses the latest approved bundle."
        : "Without a bundle ID, all review commands use the most recently created bundle, even if it is closed.",
    ]),
    "",
  ].join("\n");

  return formatFrontmatter({
    type: "plur1bus-review-bundle",
    version: REVIEW_BUNDLE_SCHEMA_VERSION,
    bundleId: bundle.bundleId,
    createdAt: bundle.createdAt,
    workspaceKey: bundle.workspaceKey,
    createdByAgent: bundle.createdByAgent,
    status: bundle.status,
    applyMode: bundle.applyMode,
    reviewProfiles: bundle.reviewProfiles,
    obsidianBridgeVersion: OBSIDIAN_CONTROL_ROOM_VERSION,
  }, body, { sort: false, limit: 1000, keywords: !legacy });
}

function renderReviewItem(item, closed, legacy) {
  // U3: full item JSON lives in .items.json only — the .md stays human-readable
  return [
    `### ${item.id} - ${item.type}`,
    "",
    `- Status: ${closed && openProposal(item) ? "bundle closed" : item.status}`,
    `- Risk: ${item.risk}`,
    `- Target: ${item.target || "(none)"}`,
    `- Action: ${item.action || "(none)"}`,
    `- Reason: ${(!legacy && item.blockedReason) || item.reason || "(none)"}`,
    `- Proposed by: ${item.proposedByAgent}`,
    `- Review profile: ${normalizeReviewProfile(item.reviewProfile)}`,
    ...(!legacy && item.maintenanceReview?.status === "block" ? [`- Maintenance: block - ${safetyBlockReason(item)}`] : []),
    `- Adversarial: ${item.adversarialReview.status} - ${item.adversarialReview.reason || "No issue"}`,
  ].join("\n");
}

function reviewDisplayContents(record, mood, legacy = false) {
  const { bundle, hygieneItems = [], maintenance = { findings: [] } } = record;
  const items = record.items.map(({ pendingMerge, pendingWrite, pendingTask, ...item }) => item);
  return {
    md: renderReviewBundleMarkdown(bundle, [...items, ...hygieneItems], maintenance, mood, legacy),
    "items.json": JSON.stringify({ bundle, items, hygieneItems, maintenance }, null, 2) + "\n",
  };
}

function displayHash(paths, target) {
  if (canonicalVaultTarget(paths.vaultPath, target) !== target) throw new Error("Review display path changed");
  try {
    return sha256Hex(readFileSync(target, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Keep the last verified file and its intended replacement in the same commit
// as the decision. Either may be present after an interrupted pair of renames.
function planReviewDisplay(paths, record, previous, mood, policy) {
  try {
    const contents = reviewDisplayContents(record, mood);
    const root = resolveUnder(resolveInside(paths.vaultPath), paths.reviewRoot, paths.cfg);
    let priorContents;
    let legacyPair = false;
    let actualJson;
    const hashes = {};
    const files = [];
    for (const [ext, text] of Object.entries(contents)) {
      const rel = `review-bundles/${record.bundle.bundleId}.${ext}`;
      const target = resolveUnder(root, rel, paths.cfg);
      const expected = sha256Hex(text);
      const known = previous?.displayHashes?.[ext] ?? [];
      const actual = displayHash(paths, target);
      if (ext === "items.json") actualJson = actual;
      // A different review root can change the bundle hashes without writing
      // this file. Keep the last actual write attested at its canonical path.
      const receipt = reviewDisplayReceipt(policy, paths.vaultDigest, target);
      if (actual && actual !== expected && !known.includes(actual) && !receipt?.matches(actual)) {
        // A refresh may have rendered the exact previous protected state
        // before its hashes were recorded (old versions or a failed plan).
        if (!previous) return null;
        priorContents ??= reviewDisplayContents(previous);
        if (actual !== sha256Hex(priorContents[ext])) {
          if (previous.displayHashes || ext !== "md" || actual !== sha256Hex(reviewDisplayContents(previous, null, true).md)) return null;
          legacyPair = true;
        }
      }
      hashes[ext] = actual && actual !== expected ? [actual, expected] : [expected];
      files.push({ target, text, actual, expected, receipt });
    }
    // A pre-receipt Markdown file needs its exact JSON companion too.
    if (legacyPair && actualJson !== sha256Hex(priorContents["items.json"])) return null;
    record.displayHashes = hashes;
    return files;
  } catch {
    return null;
  }
}

function writeReviewBundleDisplay(paths, record, files, policy) {
  assertMutationAllowed(policy, "vault_write");
  const prefix = `${paths.reviewRoot}/review-bundles/${record.bundle.bundleId}`;
  if (files) {
    try {
      for (const file of files) {
        if (paths.vaultDigest !== ownedVaultDigest(paths.vaultPath) || displayHash(paths, file.target) !== file.actual) return { displayFailed: true };
        if (file.actual !== file.expected) atomicWriteText(file.target, file.text);
        if (file.receipt && !file.receipt.matches(file.expected)) file.receipt.save(file.expected);
      }
      return { markdownPath: prefix + ".md", itemsPath: prefix + ".items.json" };
    } catch {
      return { displayFailed: true };
    }
  }
  return { displayFailed: true };
}

function writeReviewBundle(paths, bundle, items, hygieneItems, maintenance, mood, options) {
  const policy = options.mutationPolicy;
  assertMutationAllowed(policy, "review_write");
  if (paths.vaultDigest !== ownedVaultDigest(paths.vaultPath)) throw new Error("Review vault changed");
  const record = { vaultDigest: paths.vaultDigest, bundle, items, hygieneItems, maintenance };
  const display = planReviewDisplay(paths, record, null, mood, policy);
  createOwnedReviewBundle({
    policy, bundleId: bundle.bundleId, bundle: record,
    morningButtons: options.morningButtons, cooldownAt: options.cooldown ? normalizeNowMs(options.now) : undefined,
  });
  return writeReviewBundleDisplay(paths, record, display, policy);
}

function buildReviewProposals(inputs, maintenance, bundle) {
  const { bundleId, createdAt, createdByAgent: agentId, workspaceKey, reviewProfiles, pipeline } = bundle;
  let items = inputs.map((input, index) => normalizeReviewItem(input, {
    bundleId,
    index,
    generatedAt: createdAt,
    agentId,
    workspaceKey,
    reviewProfile: input.reviewProfile || reviewProfiles[0],
  }));

  // D2: vault_hygiene findings are separated from user-facing items.
  // They are system artefacts — the user cannot meaningfully approve or reject them.
  // They live in hygieneItems and are displayed in a dedicated section, not in the
  // candidate-changes queue that requires human approval.
  let hygieneItems = maintenanceFindingsToItems(maintenance, {
    bundleId,
    index: items.length,
    generatedAt: createdAt,
    agentId,
    workspaceKey,
    reviewProfile: "maintenance",
  });
  pipeline.push("generate_review_proposals");

  items = items.map((item, index) => adversarialLightReviewItem(item, {
    bundleId,
    index,
    generatedAt: createdAt,
    agentId,
    reviewProfile: item.reviewProfile,
  }));
  hygieneItems = hygieneItems.map((item, index) => adversarialLightReviewItem(item, {
    bundleId,
    index: items.length + index,
    generatedAt: createdAt,
    agentId,
    reviewProfile: item.reviewProfile,
  }));
  pipeline.push("adversarial_light");

  items = dedupeItems(items).map((item, index) => ({ ...item, id: item.id || itemIdFromBundle(bundleId, index) }));
  hygieneItems = dedupeItems(hygieneItems).map((item, index) => ({ ...item, id: item.id || itemIdFromBundle(bundleId, items.length + index) }));
  pipeline.push("risk_classification");
  pipeline.push("deduplication");

  return { items, hygieneItems };
}

/** Prepare the review and run configured low-risk automation before delivery. */
export async function prepareReviewBundle(rawConfig = {}, options = {}) {
  assertMutationAllowed(options.mutationPolicy, "review_write");
  assertMutationAllowed(options.mutationPolicy, "vault_write");
  const { agentId, workspaceIdentity: workspaceKey } = options.mutationPolicy;
  if (options.agentId !== undefined && options.agentId !== agentId) throw new Error("Review agent mismatch");
  options = { ...options, agentId, workspaceKey };
  const paths = resolveObsidianBridgePaths(rawConfig, options);

  if (paths.ok && existsSync(paths.vaultPath)) paths.vaultDigest = ownedVaultDigest(paths.vaultPath);
  // Bundle cooldown is opt-in. Manual slash commands must never look like an
  // empty review just because a previous bundle was created moments earlier.
  const bundleCooldownMs = Number.isFinite(options.bundleCooldownMs)
    ? options.bundleCooldownMs
    : Number.isFinite(paths.cfg?.bundleCooldownMs)
      ? paths.cfg.bundleCooldownMs
      : 0;
  const cooldown = bundleCooldownMs > 0 && paths.ok && !options.bundleId;
  const skipped = inventory => {
    const elapsed = normalizeNowMs(options.now) - inventory.cooldownAt;
    if (!cooldown || !(elapsed < bundleCooldownMs)) return null;
    return {
      status: "skipped_cooldown", ok: true, applied: false, bundle: null, items: [],
      hygieneItems: [], maintenance: null, written: null, pipeline: ["cooldown_skipped"],
      cooldownRemainingMs: bundleCooldownMs - elapsed, ...inventory,
    };
  };
  if (cooldown) {
    const previous = skipped(reviewInventory(options.mutationPolicy, paths.vaultPath));
    if (previous) return previous;
  }

  const pipeline = [];
  const createdAt = nowIso(options);
  const bundleId = options.bundleId || bundleIdFromDate(normalizeNowDate(options.now));
  const reviewProfiles = Array.isArray(options.reviewProfiles) && options.reviewProfiles.length
    ? options.reviewProfiles.map(normalizeReviewProfile)
    : ["standard", "maintenance"];

  pipeline.push("snapshot_lock");
  const vaultState = await runMaintenanceLightAsync(rawConfig, { ...options, createLayout: paths.ok && paths.cfg.morningReview.writeReviewBundle, now: options.now });
  pipeline.push("maintenance_light");
  let maintenance, items, hygieneItems;
  const bundle = {
    type: "plur1bus-review-bundle",
    version: REVIEW_BUNDLE_SCHEMA_VERSION,
    bundleId,
    createdAt,
    workspaceKey,
    createdByAgent: agentId,
    status: "pending_user_review",
    applyMode: "approval_required",
    autoApplyLowRisk: paths.cfg.autoApplyLowRisk,
    requireIndividualRiskApproval: true,
    reviewProfiles,
    obsidianBridgeVersion: OBSIDIAN_CONTROL_ROOM_VERSION,
    pipeline,
  };

  let written = null;
  let backlog;
  const beforeScan = pipeline.length;
  const stats = {};
  for (;;) {
    pipeline.length = beforeScan;
    const excluded = new Set();
    stats.duplicates = stats.unreadable = stats.omittedTasks = 0;
    const inputs = await collectProposalInputs(paths, options, excluded, stats);
    maintenance = { ...vaultState, findings: [...vaultState.findings, ...unreadableFindings(stats.unreadable)] };
    pipeline.push("collect_changes");
    ({ items, hygieneItems } = buildReviewProposals(inputs, maintenance, bundle));
    if (!paths.ok || paths.cfg.allowWrite === false || paths.cfg.morningReview.writeReviewBundle === false) break;
    const result = withReviewPublication(options.mutationPolicy, () => {
      const snoozed = new Set();
      const inventory = reviewInventory(options.mutationPolicy, paths.vaultPath, { snoozed, now: options.now });
      const previous = skipped(inventory);
      if (previous) return previous;
      // Ranking was capped after exclusions. Repeat the async scan outside
      // the lock if the set changed, so the next eligible file gets a slot.
      if (snoozed.size !== excluded.size || [...snoozed].some(source => !excluded.has(source))) return null;
      backlog = inventory.backlog;
      bundle.taskDuplicates = stats.duplicates;
      if (stats.omittedTasks) bundle.omittedTasks = stats.omittedTasks;
      if (options.morningButtons) finishReview({ bundle, items, hygieneItems }, options);
      written = writeReviewBundle(paths, bundle, items, hygieneItems, maintenance, options.mood ?? null, {
        ...options, cooldown,
      });
      pipeline.push("write_review_bundle");
      return written;
    });
    if (result?.status === "skipped_cooldown") return result;
    if (written) break;
  }
  pipeline.push("notify_user");

  pipeline.push("await_explicit_approval");

  const result = {
    taskDuplicates: stats.duplicates,
    omittedTasks: stats.omittedTasks,
    backlog: backlog ?? reviewInventory(options.mutationPolicy, paths.vaultPath).backlog,
    status: paths.ok ? "prepared" : "blocked",
    ok: paths.ok && maintenance.ok,
    error: !paths.ok ? paths.error : maintenance.ok ? null : "maintenance_failed",
    applied: false,
    bundle,
    items,
    hygieneItems,
    maintenance,
    written,
    displayFailed: written?.displayFailed,
    pipeline,
  };

  if (result.written && items.length && paths.cfg.autoApplyLowRisk) {
    try {
      const autoApply = await autoApproveAndApplyLowRisk(rawConfig, bundleId, options);
      if (autoApply.autoApproved > 0) {
        const { autoApproved, autoApplied, counts, writes, blocked } = autoApply;
        result.autoApply = { autoApproved, autoApplied, counts, writes, blocked };
        result.displayFailed = autoApply.displayFailed;
      }
    } catch {
      (options.logger || console).warn?.(`plur1bus review[${bundleId}]: auto_apply_failed`);
      result.ok = false;
      result.error = "auto_apply_failed";
    }
    // A checkpoint can be durable even if a later item failed. Report the
    // stored snapshot and only this new bundle's automatic effects.
    try {
      const { record } = loadBundleRecord(rawConfig, bundleId, options);
      Object.assign(result, { bundle: record.bundle, items: record.items, hygieneItems: record.hygieneItems });
      if (result.error === "auto_apply_failed") {
        const automatic = record.items.filter(item => item.approvalMetadata?.approvalSource === "auto_low_risk");
        const effects = reviewEffectSummary(automatic);
        result.autoApply = {
          autoApproved: automatic.length, autoApplied: effects.counts.written, counts: effects.counts,
          writes: { memories: effects.memoryWrites.length, tasks: effects.taskWrites.length },
          blocked: effects.blocked,
        };
      }
    } catch {
      (options.logger || console).warn?.(`plur1bus review[${bundleId}]: auto_apply_reload_failed`);
      result.ok = false;
      result.error = "auto_apply_failed";
    }
    result.applied = result.autoApply?.autoApplied > 0;
  }

  return result;
}

/** Run the morning workflow only while its configured switch is on. */
export async function runMorningReview(rawConfig = {}, options = {}) {
  const cfg = normalizeObsidianControlRoomConfig(rawConfig);
  if (!cfg.morningReview.enabled) return { ok: false, error: "review_disabled" };
  const result = await prepareReviewBundle(rawConfig, {
    ...options,
    reviewProfiles: options.reviewProfiles || ["standard", "maintenance"],
  });
  return {
    ...result,
    morningReview: true,
    applyMode: cfg.autoApplyLowRisk ? "auto_low_risk" : "manual",
    note: cfg.autoApplyLowRisk
      ? `Low-risk automation applied ${result.autoApply?.autoApplied || 0} changes.`
      : "Morning review prepares proposals for explicit approval.",
  };
}

function unresolvedMerge(item) {
  return item.pendingMemoryId && item.blockedReason === "merge_conflict";
}

function awaitingApply(item) {
  return item.status === "approved" && !item.appliedAt && !item.appliedMemoryId;
}

function hasApproval(item) {
  return !unresolvedMerge(item) && awaitingApply(item) && (!openProposal(item) || Boolean(item.approvedPayloadHash || item.approvalMetadata?.approvedPayloadHash));
}

// Read only this owner's protected decisions. Keep full open items only
// when the evening checks need to examine them.
function reviewInventory(policy, vaultPath = null, { reviewItems, snoozed, now = Date.now() } = {}) {
  const effectiveNow = normalizeNowMs(now);
  let cooldownAt;
  const entries = listOwnedReviewBundles({ policy, vaultPath, project(record, publication) {
    if (Number.isFinite(publication?.cooldownAt)) cooldownAt = Math.max(cooldownAt ?? 0, publication.cooldownAt);
    if (snoozed) collectSnoozes(record, snoozed, effectiveNow);
    if (record.bundle?.status !== "pending_user_review") return { bundleId: record.bundleId };
    const { pending, approved, failure, safety } = displayGroups(record.bundle, record.items || []);
    if (reviewItems) for (const item of [...pending, ...approved]) reviewItems.push({ ...item, bundleId: record.bundleId });
    return {
      bundleId: record.bundleId, pending: pending.length, approved: approved.length,
      mergeConflict: countBy(failure, unresolvedMerge), blockedApproval: safety.some(awaitingApply),
    };
  } });
  return { cooldownAt, latestBundleId: entries[0]?.bundleId, backlog: entries.filter(entry => entry.pending || entry.approved || entry.mergeConflict || entry.blockedApproval) };
}

function backlogLines(backlog = [], loc, skipId, cursor, preview = false) {
  const entries = backlog.filter(entry => entry.bundleId !== skipId);
  const start = cursor ? Math.max(0, entries.findIndex(entry => entry.bundleId === cursor)) : 0;
  const lines = [];
  const end = start + 5;
  for (const entry of entries.slice(start, end)) {
    if (preview || entry.mergeConflict || entry.blockedApproval) {
      lines.push(`/plur1bus review show ${entry.bundleId}`);
      continue;
    }
    if (entry.pending) lines.push(rtCount("review.pending_waiting", entry.pending, loc) + " → /plur1bus review show " + entry.bundleId);
    if (entry.approved) lines.push(rtCount("review.quick_approved", entry.approved, loc)
      + "\n→ /plur1bus review apply " + entry.bundleId);
  }
  if (entries[end]) lines.push(rt("review.more", loc, { count: entries.length - end })
    + " → /plur1bus review backlog " + entries[end].bundleId);
  return lines;
}

function checkStatus({ ok = true, errors = 0, warnings = 0, count = 0 } = {}) {
  if (!ok || errors > 0) return { icon: "error", label: "error", count };
  if (warnings > 0) return { icon: "warning", label: "warning", count };
  return { icon: "pass", label: "pass", count };
}

function renderEveningDeepReviewMarkdown(summary, mood = null) {
  let lead = null;
  try {
    lead = buildReviewNarrativeLead({
      findings: summary.status.maintenance.count || 0,
      proposals: summary.pendingItems,
      conflicts: summary.status.semanticConflicts.count || 0,
      duplicates: summary.status.duplicates.count || 0,
    }, mood, { lang: "en" });
  } catch { /* fail-open: missing or erroring module does not propagate */ }
  const row = (name, status, details) => {
    const balance = status.writes ? " · " + rt("review.writeBalance", { lang: "en" }, status.writes) : "";
    return `| ${name} | ${status.label} | ${status.label === "disabled" ? "–" : details + balance} |`;
  };
  return [
    "# PLUR1BUS Evening Deep Review",
    "",
    ...(lead ? [lead, ""] : []),
    `- Created: ${summary.createdAt}`,
    `- Agent: ${summary.agentId}`,
    `- Workspace: ${summary.workspaceKey}`,
    "- Mode: proposal-only",
    "",
    "## Checks",
    "",
    "| Check | Status | Details |",
    "|---|---|---|",
    row("Maintenance Deep", summary.status.maintenance, `${summary.status.maintenance.count} finding(s)`),
    row("Adversarial Deep", summary.status.adversarial, `${summary.adversarial.reviewed.length} item(s), ${summary.adversarial.blocked.length} blocked, ${summary.adversarial.warnings.length} warning(s)`),
    row("Semantic Conflicts", summary.status.semanticConflicts, `${summary.status.semanticConflicts.count || 0} record(s)`),
    row("Duplicates Scan", summary.status.duplicates, `${summary.status.duplicates.count || 0} candidate(s)`
      + (summary.duplicates.proposalLimitReached ? " · proposal limit reached, comparisons incomplete"
        : summary.duplicates.skippedExhaustive ? " · bounded comparison" : "")),
    row("Provenance Build", summary.status.provenance, `${summary.provenance.count || 0} record(s)`),
    row("Impact Analyze All", summary.status.impact, `${summary.impact.count || 0} item(s)`),
    row("Dashboards Build", summary.status.dashboards, `${summary.dashboards.count || 0} dashboard(s)`),
    "",
    `- Maintenance tasks retained for review: ${summary.maintenance.cleanup?.retained ?? 0}`,
    `- Maintenance cleanup errors: ${summary.maintenance.cleanup?.errors ?? 0}`,
    "",
    "## Blocked / Warning Items",
    "",
    summary.blockedOrWarningItems.length
      ? summary.blockedOrWarningItems.map((item) => `- ${item.kind}: ${item.id || item.code || item.path || "item"} - ${item.reason || item.message || "Review required."}`).join("\n")
      : "- None.",
    "",
    "## Pending Items",
    "",
    `- Pending review items: ${summary.pendingItems ?? 0}`,
    Array.isArray(summary.pendingBundles) && summary.pendingBundles.length
      ? `- Bundle(s): ${summary.pendingBundles.join(", ")}`
      : "- Bundle(s): see ReviewBundle artifacts.",
    "",
    "## What to do next",
    "",
    ...backlogLines(summary.backlog, { lang: "en" }, null, null, !summary.ok).map(line => "- " + line),
    "",
    "Approval only marks items as approved. Apply is the only step that writes to memory.",
    "Without a bundle ID, all review commands use the most recently created bundle, even if it is closed.",
    "",
    "## Artifacts",
    "",
    `- ${summary.artifactPath}`,
    ...(Array.isArray(summary.dashboards.generated) ? summary.dashboards.generated.map((path) => `- ${path}`) : []),
    "",
    "This review is generated through the OpenClaw PLUR1BUS plugin command surface. No standalone PLUR1BUS shell CLI is required or expected.",
    "",
  ].join("\n");
}

function inferWorkspaceKeyForAgent(agentId) {
  const value = String(agentId || "").trim();
  if (!value) return "";
  if (CANONICAL_WORKSPACE_AGENT_IDS.includes(value)) return value;
  const match = CANONICAL_WORKSPACE_AGENT_IDS.find((workspace) => value.startsWith(`${workspace}-`));
  return match || "";
}

function validateEveningDeepReviewContext(options = {}) {
  const agentId = String(options.agentId || "").trim();
  const workspaceKey = String(options.workspaceKey || "").trim();
  if (!agentId || !workspaceKey) {
    return {
      ok: false,
      error: "missing_evening_review_context",
      message: "Evening Deep Review requires explicit agentId and workspaceKey; refusing to default to main.",
      agentId: agentId || null,
      workspaceKey: workspaceKey || null,
    };
  }
  const inferredWorkspace = inferWorkspaceKeyForAgent(agentId);
  const policy = options.mutationPolicy;
  const matches = policy?.vaultConfirmed
    ? policy.agentId === agentId && policy.workspaceIdentity === workspaceKey
    : inferredWorkspace && inferredWorkspace === workspaceKey;
  if (!matches) {
    return {
      ok: false,
      error: "workspace_agent_mismatch",
      message: `Evening Deep Review context mismatch: agentId=${agentId} workspaceKey=${workspaceKey}.`,
      agentId,
      workspaceKey,
      inferredWorkspace: inferredWorkspace || null,
    };
  }
  return { ok: true, agentId, workspaceKey };
}

/** The agents to which the config gives this folder as their vault. */
function vaultAgents(bridge, hostConfig, vaultPath) {
  const isVault = path => canonicalPath(path) === canonicalPath(vaultPath);
  const agents = (Array.isArray(bridge.workspaces) ? bridge.workspaces : [])
    .filter(entry => entry && isVault(workspaceEntryPath(entry))).map(entry => workspaceEntryAgent(entry));
  if (hostConfig) {
    // `vaultPath` is the vault of every agent.
    const all = isVault(resolveVaultPath(bridge));
    agents.push(...hostAgentEntries(hostConfig).filter(({ workspace }) => all || isVault(workspace)).map(({ id }) => id));
  }
  return [...new Set(agents.filter(Boolean).map(configAgentId))];
}

/** Whether the config gives this vault to the agent alone. Where it does not say, the answer is no. */
async function isOwnVault(bridge, hostConfig, vaultPath, agentId, { agentFolder, logger } = {}) {
  if (!hostConfig || !vaultPath || vaultAgents(bridge, hostConfig, vaultPath).some(id => id !== agentId)) return false;
  const others = configuredAgentIds(hostConfig).filter(id => id !== agentId);
  if (!others.length) return true;
  const isVault = path => canonicalPath(path) === canonicalPath(vaultPath);
  // An entry without an agent serves everyone who asks for its workspace.
  if ((Array.isArray(bridge.workspaces) ? bridge.workspaces : [])
    .some(entry => entry && !workspaceEntryAgent(entry) && isVault(workspaceEntryPath(entry)))) return false;
  if (typeof agentFolder !== "function") return false;
  try {
    // An agent without a vault entry works in its folder, which the config need not name.
    const folders = await Promise.all(others.map(agentFolder));
    return folders.every(folder => typeof folder === "string" && folder && !isVault(folder));
  } catch (error) {
    safeWarn(logger, "obsidian.vault-agents", error);
    return false;
  }
}

/** Reports about one agent carry its name in a vault of several, or the last one would replace the others. */
function reportSuffix({ reportAgent }) {
  return reportAgent ? `-${safeSlug(reportAgent, "agent")}` : "";
}

/** Proposals of the newest package that only the user can settle. Older packages were announced on their own day. */
function openDecisions(backlog, current, now) {
  const entry = current && backlog.find(item => item.bundleId === current.bundle?.bundleId);
  const age = Date.parse(now) - Date.parse(current?.bundle?.createdAt);
  return entry && age < 24 * 60 * 60 * 1000 ? (entry.pending || 0) + (entry.mergeConflict || 0) : 0;
}

const EVENING_CHECKS = ["maintenance", "adversarial", "semanticConflicts", "duplicates", "provenance", "impact", "dashboards"];

/**
 * Tell files that PLUR1BUS leaves alone on purpose from a run that failed.
 * Refused files belong in the log and the doctor, not in a chat.
 */
export function eveningOutcome(result) {
  const refused = check => check?.writes?.conflicts || 0;
  const records = EVENING_CHECKS.filter(key => key !== "dashboards").reduce((sum, key) => sum + refused(result[key]), 0);
  const cleanup = result.maintenance?.cleanup?.errors || 0;
  const failed = Boolean(result.artifact?.conflict || cleanup || result.artifact?.reason === "mutation_policy_denied"
    || EVENING_CHECKS.some(key => result[key]?.inaccessible || (result[key]?.ok === false && !refused(result[key]))));
  return { failed, records, dashboards: refused(result.dashboards), report: Number(Boolean(result.artifact?.conflict)), cleanup };
}

/** Run deep checks for the confirmed owner or a legacy workspace. */
export function runEveningDeepReview(rawConfig = {}, options = {}) {
  const cfg = normalizeObsidianControlRoomConfig(rawConfig);
  if (!cfg.eveningReview.enabled) return { ok: false, error: "review_disabled" };
  const context = validateEveningDeepReviewContext(options);
  if (!context.ok) {
    return {
      ok: false,
      createdAt: nowIso(options),
      mode: "blocked",
      ...context,
    };
  }
  const { agentId, workspaceKey } = context;
  const createdAt = nowIso(options);
  const baseRecords = options.records || defaultLivingDashboardRecords(agentId, workspaceKey, options);
  const analysisOptions = {
    ...options,
    records: baseRecords,
    collections: options.collections || DEEP_ANALYSIS_RECORD_COLLECTIONS,
    deepReviewInput: true,
  };
  const recordIndex = buildRecordIndex(rawConfig, analysisOptions);
  const derivedOptions = {
    ...options,
    agentId,
    workspaceKey,
    records: recordIndex.records,
    readExistingRecords: false,
    unreadable: recordIndex.unreadable,
  };
  const reviewItems = !options.mutationPolicy && Array.isArray(options.items) ? options.items : [];
  const policy = options.mutationPolicy;
  const bridgePaths = resolveObsidianBridgePaths(rawConfig, options);
  const vaultPath = bridgePaths.vaultPath;
  const { backlog, latestBundleId: latest } = reviewInventory(policy, vaultPath, { reviewItems });
  const current = latest && loadOwnedReviewBundle({ policy, vaultPath, bundleId: latest });
  const disabled = { ok: true, disabled: true, count: 0 };
  const records = cfg.dashboardLayer.records;
  const maintenance = records && cfg.deepMaintenance.enabled
    ? runLivingMaintenanceDeep(rawConfig, { ...derivedOptions, recordIndex, staleDecisionAfterDays: cfg.deepMaintenance.staleDecisionAfterDays })
    : { ...disabled, findings: [] };
  const adversarial = cfg.adversarialDeep.enabled
    ? runAdversarialDeep(reviewItems, { agentId, workspaceKey, evidenceScoring: cfg.adversarialDeep.evidenceScoring })
    : { ...disabled, reviewed: [], blocked: [], warnings: [] };
  const semanticConflicts = records && cfg.semanticGraph.enabled && cfg.adversarialDeep.enabled && cfg.adversarialDeep.semanticContradictionScan
    ? buildSemanticConflictGraph(rawConfig, derivedOptions) : disabled;
  const duplicates = records && cfg.deepMaintenance.enabled && cfg.deepMaintenance.semanticDuplicateScan
    ? scanSemanticDuplicates(rawConfig, derivedOptions) : disabled;
  const provenance = records && cfg.provenanceGraph.enabled ? buildProvenanceGraph(rawConfig, derivedOptions) : disabled;
  const impact = records && cfg.impactAnalysis.enabled ? analyzeImpact(rawConfig, "all", derivedOptions) : disabled;
  // Reload persisted results, including the collections excluded from analysis.
  const dashboards = cfg.dashboardLayer.enabled && cfg.dashboardLayer.markdownDashboards
    ? generateDashboards(
        { ...rawConfig, ...(bridgePaths.vaultPath ? { vaultPath: bridgePaths.vaultPath } : {}) },
        {
          agentId,
          workspaceKey,
          records: baseRecords,
          unreadable: recordIndex.unreadable,
          mutationPolicy: policy,
          now: options.now,
          workspaceDir: options.workspaceDir,
          commandCtx: options.commandCtx,
        },
      )
    : { ...disabled, conflicts: [] };
  const artifactStamp = `${createdAt.slice(0, 10)}-${createdAt.slice(11, 16).replace(":", "")}`;
  const artifactPath = `evening-deep-review-${artifactStamp}${reportSuffix(options)}.md`;
  const maintenanceErrors = maintenance.findings.filter((item) => item.severity === "error").length;
  const maintenanceWarnings = maintenance.findings.filter((item) => item.severity === "warning").length;
  const blockedOrWarningItems = [
    ...maintenance.findings.filter((item) => ["error", "warning"].includes(item.severity)).map((item) => ({ ...item, kind: "maintenance" })),
    ...adversarial.blocked.map((item) => ({ ...item, kind: "adversarial_block", reason: item.adversarialDeep?.checks?.map((check) => check.reason).join("; ") || item.reason })),
    ...adversarial.warnings.map((item) => ({ ...item, kind: "adversarial_warning", reason: item.adversarialDeep?.checks?.map((check) => check.reason).join("; ") || item.reason })),
  ];
  blockedOrWarningItems.push(...unreadableFindings(recordIndex.unreadable.size).map((item) => ({ ...item, kind: "maintenance" })));
  const deepBlockedBundles = new Set(adversarial.blocked.map((item) => item.bundleId).filter(Boolean));
  const effectiveBacklog = backlog.map((entry) => (
    deepBlockedBundles.has(entry.bundleId) ? { ...entry, blockedApproval: true } : entry
  ));
  const summary = {
    ok: maintenance.ok !== false && adversarial.ok !== false && semanticConflicts.ok !== false && duplicates.ok !== false && provenance.ok !== false && impact.ok !== false && dashboards.ok !== false,
    createdAt,
    agentId,
    workspaceKey,
    mode: "proposal-only",
    artifactPath,
    records: recordIndex.records.length,
    pendingItems: reviewItems.length + effectiveBacklog.reduce((sum, entry) => sum + entry.mergeConflict, 0),
    backlog: effectiveBacklog,
    quickapplyBundleId: current && quickProposals(current).length
      && !adversarial.blocked.some(item => item.bundleId === latest && (item.risk === "low" || awaitingApply(item))) ? latest : "",
    pendingBundles: policy ? effectiveBacklog.map(entry => entry.bundleId) : [...new Set(reviewItems.map(item => item.bundleId).filter(Boolean))],
    maintenance,
    adversarial,
    semanticConflicts,
    duplicates,
    provenance,
    impact,
    dashboards,
    blockedOrWarningItems,
    decisions: openDecisions(effectiveBacklog, current, createdAt),
    status: {
      maintenance: checkStatus({ ok: maintenance.ok, errors: maintenanceErrors, warnings: maintenanceWarnings, count: maintenance.findings?.length ?? 0 }),
      adversarial: checkStatus({ ok: adversarial.ok, errors: adversarial.blocked.length, warnings: adversarial.warnings.length, count: adversarial.reviewed.length }),
      semanticConflicts: checkStatus({ ok: semanticConflicts.ok, count: semanticConflicts.proposals?.length ?? 0 }),
      duplicates: checkStatus({ ok: duplicates.ok, warnings: duplicates.proposalLimitReached ? 1 : 0, count: duplicates.proposals?.length ?? 0 }),
      provenance: checkStatus({ ok: provenance.ok, count: provenance.count }),
      impact: checkStatus({ ok: impact.ok, count: impact.count }),
      dashboards: checkStatus({ ok: dashboards.ok, count: dashboards.count }),
    },
  };
  for (const key of Object.keys(summary.status)) {
    if (summary[key].disabled) summary.status[key] = { icon: "disabled", label: "disabled" };
    else if (summary[key].writes) {
      summary.status[key].writes = summary[key].writes;
      // A file left alone on purpose is worth a look, but no failed check.
      if (summary[key].writes.conflicts && !summary[key].inaccessible && !summary[key].cleanup?.errors) {
        Object.assign(summary.status[key], { icon: "warning", label: "warning" });
      }
    }
  }
  if (!mutationAllowed(policy, "vault_write")) {
    summary.artifact = {
      changed: false,
      path: artifactPath,
      applied: false,
      reason: "mutation_policy_denied",
      deniedGates: closedMutationGates(policy),
      plannedActions: [{ capability: "vault_write", path: artifactPath }],
    };
    if (policy) summary.ok = false;
  } else if (cfg.allowWrite === false) {
    summary.artifact = { changed: false, path: artifactPath, applied: false };
  } else if (!bridgePaths.ok) {
    summary.artifact = { changed: false, path: artifactPath, applied: false, conflict: { type: "invalid_vault_path" } };
    summary.ok = false;
  } else {
    const eveningBlock = generatedBlock({ id: "evening-deep-review", body: escapeManagedMarkers(renderEveningDeepReviewMarkdown(summary, options.mood ?? null)) });
    const eveningNote = writeGeneratedNote(
      resolveReviewPath({ ...bridgePaths.cfg, vaultPath: bridgePaths.vaultPath }, artifactPath),
      eveningBlock,
      "evening-deep-review",
      policy,
    );
    summary.artifact = eveningNote.ok
      ? { changed: eveningNote.changed, path: artifactPath, content: eveningBlock }
      : { changed: false, path: artifactPath, conflict: eveningNote.conflict, applied: false };
    if (!eveningNote.ok) summary.ok = false;
  }
  return summary;
}

function loadBundleRecord(rawConfig, bundleId, options = {}) {
  const paths = resolveObsidianBridgePaths(rawConfig, options);
  if (!paths.ok) throw new Error(paths.error);
  const safeBundle = safeSlug(bundleId, "bundle");
  const jsonTarget = resolveUnder(paths.reviewPath, `review-bundles/${safeBundle}.items.json`, paths.cfg);
  const protectedRecord = options.mutationPolicy
    ? loadOwnedReviewBundle({ policy: options.mutationPolicy, vaultPath: paths.vaultPath, bundleId })
    : null;
  // Only pre-authority, timestamped IDs can be legacy. A missing protected
  // UUID can belong to another agent sharing this exact display directory.
  const legacy = !protectedRecord && options.allowLegacyView === true && options.mutationPolicy?.vaultConfirmed
    && /^rb-\d{4}-\d{2}-\d{2}-\d{4}$/.test(bundleId);
  const legacyPath = legacy ? canonicalVaultTarget(paths.vaultPath, jsonTarget) : null;
  const record = protectedRecord || (legacyPath ? readJson(legacyPath, null) : null);
  const ownerMatches = record?.bundle?.bundleId === bundleId
    && record.bundle.createdByAgent === options.mutationPolicy.agentId
    && (record.bundle.workspaceIdentity || record.bundle.workspaceKey) === options.mutationPolicy.workspaceIdentity;
  if (!ownerMatches) {
    throw Object.assign(new Error(`ReviewBundle not found: ${bundleId}`), {
      code: "REVIEW_BUNDLE_NOT_FOUND",
      bundleId,
    });
  }
  paths.vaultDigest = protectedRecord?.vaultDigest ?? ownedVaultDigest(paths.vaultPath);
  return { paths, record, legacy, reviewLock: options.reviewLock, mutationPolicy: options.mutationPolicy };
}

// A checkpoint never writes the display. Rendering it once per run records the
// hashes that let any later save recognize the files, even after a crash.
function saveBundleRecord(loaded, { checkpoint = false } = {}) {
  const { paths, record } = loaded;
  assertMutationAllowed(loaded.mutationPolicy, "review_write");
  if (paths.vaultDigest !== ownedVaultDigest(paths.vaultPath)) throw new Error("Review vault changed");
  const mirror = !checkpoint && mutationAllowed(loaded.mutationPolicy, "vault_write");
  let display;
  const authoritative = updateOwnedReviewBundle({
    policy: loaded.mutationPolicy,
    reviewLock: loaded.reviewLock,
    bundleId: record.bundle.bundleId,
    update(previous) {
      // Even review-only decisions may later be rendered by refresh.
      if (!checkpoint || !loaded.displayPlanned) display = planReviewDisplay(paths, record, previous, undefined, loaded.mutationPolicy);
      return record;
    },
  });
  if (!authoritative) throw new Error("Cannot save protected ReviewBundle");
  loaded.displayPlanned = true;
  if (mirror) {
    const result = writeReviewBundleDisplay(paths, record, display, loaded.mutationPolicy);
    if (loaded.reviewLock) loaded.reviewLock.displayFailed = result.displayFailed;
    if (result.displayFailed) return result;
  }
  return {};
}

function selectItems(items, selector) {
  const raw = String(selector || "all").trim();
  if (raw === "all") return new Set(items.map((item) => item.id));
  if (raw === "low-risk") return new Set(items.filter((item) => item.risk === "low").map((item) => item.id));
  const ids = raw.split(",").map((id) => id.trim()).filter(Boolean);
  return new Set(ids);
}

function openProposal(item) {
  return !item.status || item.status === "pending" || (item.status === "approved"
    && ["memory_promotion", "note_import_candidate"].includes(item.type) && !item.appliedMemoryId && !item.appliedAt);
}

function finishReview(record, options, applying = false) {
  const hygiene = record.hygieneItems || [];
  const all = [...record.items, ...hygiene];
  // An approved task (or knowledge update) needs apply, even when there
  // is nothing left for the owner to decide on a card.
  const done = options.morningButtons && !morningPending(record).length
    && !record.items.some(item => item.status === "approved" && !item.appliedAt && !item.appliedMemoryId);
  // A scoped decision selects user items only. Hygiene is processed separately
  // on apply and also when the final decision is a rejection.
  if (applying || done) {
    for (const item of hygiene) {
      if (!pendingHygieneItem(item)) continue;
      item.status = "applied";
      item.appliedAt = nowIso(options);
    }
  }
  const closed = item => ["applied", "rejected", "blocked", "snoozed", "stale", "invalid"].includes(item.status);
  if (!all.some(item => item.pendingMemoryId || item.pendingTask) && (done || all.every(closed))) {
    record.bundle.status = "reviewed";
  }
}

function auditReview(options, bundleId, action, items, details = {}) {
  if (!options.auditReview || !items.length) return;
  const { mutationPolicy: policy, approvedBy: actorId } = options;
  // Custom proposal IDs can contain note text. Only generated IDs are safe verbatim.
  const itemIds = items.map(({ id }) => /^rbi-[0-9a-f-]{36}-[0-9]+$/i.test(id) ? id : sha256Hex(String(id)));
  if (!actorId || !appendDestructiveOpLog(policy.baseDbPath, {
    event: "obsidian.review." + action, timestamp: Date.now(), agentId: policy.agentId,
    bundleId, actorId, count: itemIds.length, itemIds, ...details,
    ...(options.sessionPrincipal && { sessionPrincipal: options.sessionPrincipal }),
    ...(options.triggeredBy && { triggeredBy: options.triggeredBy }),
  })) throw new Error("Review audit unavailable");
}

function updateReviewItemStatus(item, status, options = {}) {
  if (["applied", "blocked"].includes(item.status)) return { item, changed: 0 };
  const approvedPayloadHash = item.applyPreview?.payloadHash || payloadHash(item.applyPreview?.payload || {});
  const approvedAt = nowIso(options);
  const approvedBy = options.approvedBy || "human";
  const approvalSource = options.approvalSource || "human_review";
  const approvalMetadata = status === "approved"
    ? {
        approvedBy,
        selection: options.individual ? "individual" : "bulk",
        approvedAt,
        approvalSource,
        ...(options.sessionPrincipal && { sessionPrincipal: options.sessionPrincipal }),
        approvedPayloadHash,
        approvalHash: payloadHash({
          itemId: item.id,
          payloadHash: approvedPayloadHash,
          sourceHash: item.preconditions?.sourceHash || "",
          approvedBy,
          approvedAt,
          approvalSource,
          ...(options.sessionPrincipal && { sessionPrincipal: options.sessionPrincipal }),
        }),
        ...(options.approvedTrustLevel ? { approvedTrustLevel: options.approvedTrustLevel } : {}),
        ...(options.appliedTrustLevel ? { appliedTrustLevel: options.appliedTrustLevel } : {}),
        ...(options.explicitGlobalApproval === true ? { explicitGlobalApproval: true } : {}),
      }
    : item.approvalMetadata || null;
  return {
    changed: 1,
    item: {
      ...item,
      status,
      approvedPayloadHash: status === "approved" ? approvedPayloadHash : item.approvedPayloadHash || "",
      approvalMetadata,
      snoozedUntil: status === "snoozed" ? (Number.isFinite(snoozeTime(options.until)) ? options.until : "") : item.snoozedUntil || "",
      updatedAt: nowIso(options),
    },
  };
}

function inspectTaskReceipt(rawConfig, options, receipt, onReadFailure) {
  try {
    const paths = resolveObsidianBridgePaths(rawConfig, options);
    if (!paths.ok) return null;
    const roots = receipt.reviewRoot ? [receipt.reviewRoot]
      : [paths.reviewRoot, ...listKnownReviewRoots({ policy: options.mutationPolicy, vaultPath: paths.vaultPath })];
    const matches = new Set();
    for (const root of roots) {
      const { target, canonical } = reviewTaskTarget(paths, root, onReadFailure);
      if (canonical && (sha256Hex(canonical) === receipt.targetHash || sha256Hex(target) === receipt.targetHash)) {
        matches.add(canonical);
      }
    }
    if (matches.size !== 1) return null;
    const [canonical] = matches;
    if (!lstatSync(canonical).isFile()) return null;
    const text = readFileSync(canonical, "utf8");
    if (!validTaskMarkers(text)) return null;
    const blocks = findManagedBlocks(text).filter(block => block.id === receipt.id);
    if (!blocks.length) return "missing";
    if (blocks.length !== 1 || !blocks[0].hashMatches || sha256Hex(blocks[0].fullText.replaceAll("\r\n", "\n")) !== receipt.blockHash) return null;
    return "applied";
  } catch (error) {
    if (error.code !== "ENOENT") onReadFailure?.();
    return error.code === "ENOENT" ? "missing" : null;
  }
}

function checkTaskReceipts(loaded, rawConfig, options, selected) {
  const { record, reviewLock } = loaded;
  const result = resolveReviewTasks(record, receipt => inspectTaskReceipt(rawConfig, options, receipt), nowIso(options), selected);
  if (options.keepTask) {
    const [item] = result.conflicts;
    if (!item || item.type !== "task_suggestion" || item.id !== options.selector || !individualReviewId(item.id)
        || item.pendingMemoryId || item.status !== "approved"
        || record.items.filter(entry => entry.id === item.id).length !== 1) {
      throw new Error("review reject <bundle-id> <item-id> --keep-task");
    }
    // The operator declines further attempts. Never touch the task file.
    delete item.pendingTask;
  } else if (result.conflicts.length && reviewLock) {
    reviewLock.taskConflict = result.conflicts[0].id;
  }
  return result;
}

function renewedProposal({ mutationPolicy, record }, proposal, options) {
  return adversarialLightReviewItem({ ...proposal, risk: "medium", id: `rbi-${randomUUID()}` }, {
    agentId: mutationPolicy.agentId, workspaceKey: mutationPolicy.workspaceIdentity,
    bundleId: record.bundle.bundleId, generatedAt: nowIso(options),
  });
}

function renewalHint(lock, bundleId, locale) {
  if (!lock?.remainingTasks?.size) return "";
  return "\n" + rt("review.renewalPending", locale) + [...lock.remainingTasks]
    .map(id => `\n/plur1bus review approve ${bundleId} ${id}`).join("");
}

function legacyTask(item) {
  return item.type === "task_suggestion" && item.applyPreview?.payload?.sourceTrustLevel === "obsidian_untrusted";
}

// 7.29.3 proposed a whole note as one task. Retain the old decision for
// history, but never transfer approval to any of the newly extracted lines.
function renewTask(loaded, item, options) {
  const { paths, reviewLock } = loaded;
  const renewed = reviewLock.renewedTasks ??= [];
  const { sourcePath, sourceHash } = item.preconditions || {};
  const body = sourcePath && sourceHash && verifiedSourceBody(paths, item, options);
  const seen = new Set(), fresh = [];
  let more = false;
  if (body) {
    for (const task of sourceTasks(body, sourcePath, sourceHash, sourceSafety(body))) {
      if (seen.has(task.text)) continue;
      seen.add(task.text);
      // The verified hash fixes the order of unique tasks across retries.
      if (seen.size <= (item.renewedCount || 0)) continue;
      if (renewed.length >= paths.cfg.maxItems) {
        more = true;
        break;
      }
      const proposal = renewedProposal(loaded, task, options);
      fresh.push(proposal);
      renewed.push(proposal);
    }
  }
  if (more) {
    item.renewedCount = (item.renewedCount || 0) + fresh.length;
    if (!awaitingApply(item)) item.status = "pending";
    item.blockedReason = "Task renewal pending";
    (reviewLock.remainingTasks ??= new Set()).add(item.id);
  } else {
    item.status = "stale";
    item.blockedReason = seen.size ? "New task approval required" : "No verified task source";
  }
  return fresh;
}

function attachReviewLockSettlement(lockToken, next) {
  if (!lockToken || !next) return;
  const prev = lockToken.settlement;
  lockToken.settlement = prev ? Promise.allSettled([prev, next]) : next;
}

/** Record a review decision. Private cards supply exact IDs, never a parsed selector. */
export function updateReviewBundleItems(rawConfig, bundleId, action, selector = "all", options = {}) {
  assertMutationAllowed(options.mutationPolicy, "review_write");
  const lock = lockReviewBundle(options.mutationPolicy, bundleId, options.reviewLock);
  let deferRelease = false;
  try {
    const loaded = loadBundleRecord(rawConfig, bundleId, { ...options, reviewLock: lock.token });
    assertPendingReview(loaded.record, options);
    const selected = options.reviewIds ?? selectItems(loaded.record.items, selector);
    const { recovered } = checkTaskReceipts(loaded, rawConfig, { ...options, selector, keepTask: action === "reject" && options.keepTask }, selected);
    const decide = (receipt, conflictItem) => ({
      ...updateReviewBundleItemsLocked(loaded, bundleId, action, selector, { ...options, receipt, conflictItem }, selected),
      recovered: recovered.length + Number(receipt === "applied"),
      blocked: Number(["blocked", "conflict"].includes(receipt)),
    });
    const prior = loaded.record.items.find(item => item.pendingMemoryId && selected.has(item.id));
    if (!prior || action === "approve" || !(options.individual || selector === prior.id)) return decide();
    const keepBoth = action === "reject" ? () => auditReview({ ...options, auditReview: true }, bundleId,
      "merge_conflict", [prior], { originalId: prior.pendingMerge.original.id, replacementId: prior.pendingMemoryId }) : null;
    const pending = resolveReviewReceipt(prior, item => options.inspectReviewWrite(item, keepBoth), nowIso(options)).then(state => {
      if (state === "merge") throw new Error("Complete the pending review merge first");
      if (state === "conflict") {
        if (action !== "reject") throw new Error(applyIssues({
          bundleId, blocked: [{ id: prior.id, reason: "merge_conflict" }],
        }, options.replyLocale || reviewLocale()).join("\n"));
        return decide(state, prior);
      }
      return decide(state);
    });
    deferRelease = true;
    return pending.then(
      value => {
        lock.release();
        return value;
      },
      err => {
        if (err?.settlement) attachReviewLockSettlement(lock.token, waitForTimeoutSettlement(err));
        lock.release();
        throw err;
      },
    );
  } finally {
    if (!deferRelease) lock.release();
  }
}

function updateReviewBundleItemsLocked(loaded, bundleId, action, selector, options, selected) {
  const selectedHygiene = options.reviewIds || action === "approve"
    ? new Set()
    : selectItems(loaded.record.hygieneItems || [], selector);
  const status = action === "approve" ? "approved"
    : action === "reject" ? (options.conflictItem ? "blocked" : "rejected")
      : action === "snooze" ? "snoozed"
        : null;
  if (!status) throw new Error(`Unsupported review action: ${action}`);
  const individual = options.reviewIds ? options.individual === true : !["all", "low-risk"].includes(selector)
    && !selector.includes(",") && loaded.record.items.filter(item => item.id === selector).length === 1;
  const changedItems = [];
  const fresh = [];
  let safetyReason;
  let staleTasks = 0;
  const decide = (item, ids) => {
    if (options.conflictItem) {
      if (item !== options.conflictItem) return item;
      const { pendingMemoryId, pendingMerge, pendingWrite, ...rest } = item;
      const resolved = { ...rest, status, blockedReason: "merge_conflict" };
      changedItems.push(resolved);
      return resolved;
    }
    if (!ids.has(item.id) || item.pendingMemoryId || item.pendingTask) return item;
    if (action === "approve" && reviewBlocked(item)) {
      if (individual) safetyReason = safetyBlockReason(item);
      return item;
    }
    if (action === "approve" && legacyTask(item)) {
      if (item.status === "pending" || (individual && (awaitingApply(item) || ["rejected", "snoozed"].includes(item.status)))) {
        const renewed = renewTask(loaded, item, options);
        if (!renewed.length && item.status === "stale") staleTasks++;
        fresh.push(...renewed);
        changedItems.push(item);
      }
      return item;
    }
    if (action === "approve" && !individual && item.risk !== "low") return item;
    if (!individual && item.status && item.status !== "pending") {
      // Quick apply can complete an earlier approval without changing its author.
      if (!options.reviewIds || item.status !== "approved" || item.approvedPayloadHash) return item;
    }
    const updated = updateReviewItemStatus(item, status, { ...options, individual });
    if (updated.changed) changedItems.push(updated.item);
    return updated.item;
  };
  loaded.record.items = loaded.record.items.map(item => decide(item, selected)).concat(fresh);
  loaded.record.hygieneItems = (loaded.record.hygieneItems || []).map(item => decide(item, selectedHygiene));
  auditReview(options, bundleId, action, changedItems);
  const changed = changedItems.length;
  // A combined approval and apply finishes under the same lock in apply.
  if (action !== "approve" || !options.reviewIds) finishReview(loaded.record, options);
  const display = action === "snooze" ? withReviewPublication(options.mutationPolicy, () => saveBundleRecord(loaded))
    : saveBundleRecord(loaded);
  const changedIds = changedItems.filter(item => item.status === status && !(action === "approve" && legacyTask(item))).map(item => item.id);
  return {
    ...display, bundleId, action, selector, changed, changedIds, safetyReason, staleTasks, renewed: fresh.length,
    receipt: options.receipt, until: options.until, items: loaded.record.items, hygieneItems: loaded.record.hygieneItems || [],
  };
}

function readSafeVaultFile(paths, rel) {
  let abs;
  try {
    abs = resolveUnder(paths.vaultPath, rel, paths.cfg);
  } catch {
    return { ok: false, reason: "unsafe_path" };
  }
  const canonical = canonicalVaultTarget(paths.vaultPath, abs);
  if (!canonical) return { ok: false, reason: "symlink_blocked" };
  const info = lstatOutcome(canonical);
  if (!info.ok) return { ok: false, reason: "unreadable" };
  if (!info.exists) return { ok: false, reason: "missing" };
  if (!info.stat.isFile()) return { ok: false, reason: "not_file" };
  try {
    return { ok: true, content: readFileSync(canonical, "utf8") };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

function fileHashIfConfigured(paths, item, kind) {
  const rel = item.preconditions?.[`${kind}Path`];
  const expected = item.preconditions?.[`${kind}Hash`];
  if (!rel || !expected) return { ok: true };
  const file = readSafeVaultFile(paths, rel);
  if (!file.ok) {
    if (file.reason === "symlink_blocked") return { ok: false, status: "stale", reason: "symlink_blocked" };
    if (file.reason === "not_file") return { ok: false, status: "stale", reason: "target_not_file" };
    return { ok: false, status: "stale", reason: `${kind} path missing: ${rel}` };
  }
  const actual = hashToken(file.content);
  return stripHashPrefix(actual) === stripHashPrefix(expected)
    ? { ok: true }
    : { ok: false, status: "stale", reason: `${kind} hash mismatch`, expected, actual };
}

function validatePayloadApproval(paths, item, body) {
  const payload = item.applyPreview?.payload || {};
  for (const forbidden of ["trustLevel", "approvedTrustLevel", "appliedTrustLevel", "approvedBy", "approvedAt", "approvalSource", "approvalHash"]) {
    if (payload[forbidden] !== undefined) {
      return { ok: false, status: "invalid", reason: `${forbidden} is approval/audit metadata and must not be part of immutable semantic payload` };
    }
  }
  if (payload.sourceTrustLevel && payload.sourceTrustLevel !== "untrusted_obsidian") {
    return { ok: false, status: "invalid", reason: "Obsidian sourceTrustLevel must remain untrusted_obsidian." };
  }
  if ((payload.scope === "user" || item.targetScope === "global_user") && item.explicitGlobalApproval !== true && item.approvalMetadata?.explicitGlobalApproval !== true) {
    return { ok: false, status: "invalid", reason: "Global/user scope requires explicit reviewer approval." };
  }
  const actualPayloadHash = payloadHash(payload);
  const proposedPayloadHash = item.applyPreview?.payloadHash || "";
  const approvedPayloadHash = item.approvedPayloadHash || item.approvalMetadata?.approvedPayloadHash || "";
  if (!proposedPayloadHash) return { ok: false, status: "invalid", reason: "Missing applyPreview.payloadHash." };
  if (actualPayloadHash !== proposedPayloadHash) {
    return { ok: false, status: "invalid", reason: "applyPreview payload hash drift", expected: proposedPayloadHash, actual: actualPayloadHash };
  }
  if (!approvedPayloadHash) return { ok: false, status: "invalid", reason: "Missing approvedPayloadHash." };
  if (approvedPayloadHash !== proposedPayloadHash) {
    return { ok: false, status: "invalid", reason: "approvedPayloadHash does not match applyPreview.payloadHash", expected: approvedPayloadHash, actual: proposedPayloadHash };
  }
  const sourceHash = item.preconditions?.sourceHash || payload.sourceHash || payload.content_hash || "";
  if (payload.sourceHash && sourceHash && stripHashPrefix(payload.sourceHash) !== stripHashPrefix(sourceHash)) {
    return { ok: false, status: "stale", reason: "payload sourceHash does not match approved source precondition" };
  }
  const quote = String(payload.evidenceQuote || "");
  const sourcePath = item.preconditions?.sourcePath || payload.sourceRef || "";
  if (quote && body) {
    if (!visibleSourceLines(body).some(line => line.includes(quote))) {
      return { ok: false, status: "invalid", reason: "evidenceQuote is not source-backed" };
    }
  } else if (quote && sourcePath) {
    const file = readSafeVaultFile(paths, sourcePath);
    if (!file.ok) {
      if (file.reason === "symlink_blocked") return { ok: false, status: "invalid", reason: "symlink_blocked" };
      if (file.reason === "not_file") return { ok: false, status: "invalid", reason: "target_not_file" };
      if (item.preconditions?.sourcePath || file.reason !== "missing") {
        return { ok: false, status: "stale", reason: "evidenceQuote is not source-backed" };
      }
      if (item.noteContent && !String(item.noteContent).includes(quote)) {
        return { ok: false, status: "invalid", reason: "evidenceQuote is not source-backed" };
      }
    } else if (!normalizedMarkdown(file.content).includes(normalizedMarkdown(quote))) {
      return { ok: false, status: "invalid", reason: "evidenceQuote is not source-backed" };
    }
  } else if (quote && item.noteContent && !String(item.noteContent).includes(quote)) {
    return { ok: false, status: "invalid", reason: "evidenceQuote is not source-backed" };
  }
  return { ok: true };
}

async function revalidateItem(paths, item, options = {}) {
  if (typeof options.revalidateItem === "function") {
    const result = await options.revalidateItem(item);
    if (result === false) return { ok: false, reason: "custom revalidation failed" };
    if (result?.ok === false) return result;
  }
  let body;
  if (["task_suggestion", "note_import_candidate"].includes(item.type) && item.preconditions?.sourcePath) {
    const source = verifyImportSource(paths, item, options);
    if (!source.ok) return source;
    body = source.body;
    const safety = sourceSafety(body);
    const block = safety.sourceChecks.find(check => check.status === "block");
    if (block) return { ok: false, status: "blocked", reason: block.reason };
    if (safety.sourceWarning && item.risk === "low") return { ok: false, reason: "Prompt-injection-like Obsidian note content." };
    if (item.type === "task_suggestion" && item.action === "Add the reviewed task to the task list."
        && !sourceTasks(body, item.preconditions.sourcePath, item.preconditions.sourceHash, safety)
          .some(task => task.text === item.applyPreview?.payload?.text)) {
      return { ok: false, status: "stale", reason: "Task no longer visible" };
    }
    if (item.type === "note_import_candidate") {
      const { sourcePath, sourceHash } = item.preconditions;
      const current = noteProposal(body, sourcePath, sourceHash, safety);
      if (!current.evidence[0]) return { ok: false, status: "blocked", reason: "No safe source summary available for promotion." };
      if ((item.action === current.action || item.sourceTrust === "obsidian_untrusted")
          && item.applyPreview?.payload?.text !== current.summary) {
        return { ok: false, status: "stale", reason: "New summary approval required", replacement: current };
      }
    }
  } else {
    const source = fileHashIfConfigured(paths, item, "source");
    if (!source.ok) return source;
  }
  const target = fileHashIfConfigured(paths, item, "target");
  if (!target.ok) return target;
  if (["memory_promotion", "note_import_candidate", "knowledge_update"].includes(item.type)
      || (item.type === "task_suggestion" && item.applyPreview)) {
    const payload = validatePayloadApproval(paths, item, body);
    if (!payload.ok) return payload;
  }
  if (item.memoryCandidateStatus && item.memoryCandidateStatus !== "pending") {
    return { ok: false, reason: "MemoryCandidate is no longer pending." };
  }
  return { ok: true };
}

function missingReviewSummary(item) {
  const text = item.applyPreview?.payload?.text;
  return item.type === "note_import_candidate" && (text === "" ||
    text?.endsWith(" contains untrusted prompt-like text and needs review before any memory promotion."));
}

function applySafetyBlock(item, options = {}) {
  if (missingReviewSummary(item)) return "No safe source summary available for promotion.";
  if (item.adversarialReview?.status === "block") return "Adversarial review blocks this item.";
  if (item.maintenanceReview?.status === "block") return item.maintenanceReview.reason || "Maintenance review blocks this item.";
  const deep = adversarialDeepReviewItem(item, { explicitGlobalApproval: options.explicitGlobalApproval }).adversarialDeep;
  if (deep.status === "block") return deep.checks.find(check => check.status === "block").reason;
  if (options.paths && ["memory_promotion", "note_import_candidate", "knowledge_update", "task_suggestion"].includes(item.type)) {
    const sourceRel = sourceRelPathFromReviewItem(item);
    const boundary = validateAgentScopedSourcePath(options.paths, sourceRel, options);
    if (!boundary.ok) return boundary.reason;
  }
  if (assistantPromotion(item) && !item.explicitAssistantEvidenceApproval) {
    return "Assistant-only assertion cannot be promoted to trusted/global memory.";
  }
  const target = reviewMutationTarget(item);
  if (String(target).includes("memory/KNOWLEDGE.md") && /overwrite|write|replace/i.test(item.action)) {
    return "Direct KNOWLEDGE.md overwrite is forbidden.";
  }
  return "";
}

function approvedMemoryStorePayload(item) {
  const semanticPayload = item.applyPreview?.payload || {
    text: item.action || item.reason,
    category: "fact",
    origin: "internal",
    scope: item.targetScope === "global_user" ? "user" : "workspace",
    evidenceQuote: item.evidence?.[0] || "",
    sourceUrl: item.sourceRefs?.[0] || "",
  };
  return {
    ...semanticPayload,
    approvedPayloadHash: item.approvedPayloadHash,
    idempotencyKey: item.idempotencyKey || `${item.id}:${item.approvedPayloadHash || item.applyPreview?.payloadHash || ""}`,
    approvalMetadata: item.approvalMetadata || null,
    approvedTrustLevel: item.approvalMetadata?.approvedTrustLevel || undefined,
    appliedTrustLevel: item.approvalMetadata?.appliedTrustLevel || undefined,
  };
}

/** Revalidate approved proposals, optionally restricted to the exact IDs on a private card. */
export async function applyApprovedReviewBundle(rawConfig, bundleId, options = {}) {
  assertMutationAllowed(options.mutationPolicy, "review_write");
  const lock = lockReviewBundle(options.mutationPolicy, bundleId, options.reviewLock);
  try {
    return await applyApprovedReviewBundleLocked(rawConfig, bundleId, { ...options, reviewLock: lock.token });
  } finally {
    lock.release();
  }
}

async function applyApprovedReviewBundleLocked(rawConfig, bundleId, options) {
  const loaded = loadBundleRecord(rawConfig, bundleId, options);
  const { paths, record } = loaded;
  const applied = [];
  const blocked = [];
  const hygiene = (record.hygieneItems || []).filter(pendingHygieneItem);
  assertPendingReview(record, options);

  const checkpointedApplied = new Map();
  const unsaved = []; // applied, but not yet part of a checkpoint
  const checkpoint = () => {
    saveBundleRecord(loaded, { checkpoint: true });
    for (const item of unsaved.splice(0)) checkpointedApplied.set(item.id, structuredClone(item));
  };
  const selected = options.reviewIds ?? selectItems(record.items, options.selector);
  const { recovered, conflicts } = checkTaskReceipts(loaded, rawConfig, options, selected);
  for (const item of recovered) applied.push({ id: item.id, type: item.type, idempotent: true });
  for (const item of conflicts) blocked.push({ id: item.id, reason: "task_receipt_conflict" });
  const approved = record.items.filter(item => selected.has(item.id) && item.status === "approved" && !item.pendingTask
    && (item.pendingMemoryId || item.appliedMemoryId || hasApproval(item)));
  const attempts = [...recovered, ...approved];
  auditReview(options, bundleId, "apply", attempts);
  const trackPartial = options.cardDecision || (options.manualApply !== false && attempts.length > 1);
  // A later failure reloads the durable record. Persist terminal decisions
  // before moving on, and report them only once the checkpoint succeeds.
  const recordBlock = item => {
    checkpoint();
    blocked.push({ id: item.id, reason: item.blockedReason });
  };
  if (recovered.length) {
    unsaved.push(...recovered);
    checkpoint();
  }
  let active = null;
  let display;
  try {
    for (const item of approved) {
      active = item;
      await yieldToEventLoop(); // the lock spans the run; other agents need the main thread
      if (unsaved.length && item.type !== "task_suggestion") checkpoint();
      if (legacyTask(item)) {
        record.items.push(...renewTask(loaded, item, options));
        recordBlock(item);
        continue;
      }
      // Pre-7.29.5 approvals carry no selection provenance. New approvals on
      // old bundles still carry the marker and must pass the same check.
      const selection = item.approvalMetadata?.selection;
      if (item.risk !== "low" && selection !== "individual" && (record.bundle.requireIndividualRiskApproval || selection !== undefined)) {
        blocked.push({ id: item.id, reason: "Individual approval required" });
        continue;
      }
      const { pendingMemoryId: pendingId, pendingMerge, pendingWrite } = item;
      const receipt = pendingId && await resolveReviewReceipt(item, options.inspectReviewWrite, nowIso(options));
      if (receipt === "blocked") {
        recordBlock(item);
        continue;
      }
      if (receipt === "conflict") {
        // Keep the receipt and approval for a verified retry or individual rejection.
        item.blockedReason = "merge_conflict";
        checkpoint();
        blocked.push({ id: item.id, reason: item.blockedReason });
        continue;
      }
      if (item.blockedReason === "merge_conflict") delete item.blockedReason;
      let resumeMerge = receipt === "merge" ? pendingMerge : null;
      if (item.appliedMemoryId) {
        item.status = "applied";
        if (!item.duplicate) item.recovered = true;
        unsaved.push(item);
        checkpoint();
        applied.push({ id: item.id, type: item.type, memoryId: item.appliedMemoryId, idempotent: true });
        continue;
      }
      const safety = !resumeMerge && applySafetyBlock(item, { ...options, paths, rawConfig });
      if (safety) {
        item.status = "blocked";
        item.blockedReason = safety;
        recordBlock(item);
        continue;
      }
      const validation = resumeMerge ? { ok: true } : await revalidateItem(paths, item, options);
      if (!validation.ok) {
        if (validation.replacement) {
          record.items.push(renewedProposal(loaded, validation.replacement, options));
        }
        item.status = validation.status || "stale";
        item.blockedReason = validation.reason || "precondition failed";
        recordBlock(item);
        continue;
      }

      if (["memory_promotion", "note_import_candidate"].includes(item.type)) {
        assertMutationAllowed(options.mutationPolicy, "memory_write");
        if (typeof options.memoryStore !== "function") {
          if (resumeMerge) throw new Error("Review merge pending");
          item.status = "blocked";
          item.blockedReason = "No memoryStore callback available in this runtime.";
          recordBlock(item);
          continue;
        }
        const runStore = (storeReceipt) => options.memoryStore({
          item,
          payload: approvedMemoryStorePayload(item),
          // Only the protected record can supply a prior write ID. Checkpoint
          // under the existing lock before the store adds a row, including a merge.
          reviewWrite: {
            transaction: sha256Hex(JSON.stringify([bundleId, item.id])),
            ...storeReceipt,
            hold(settlement) { attachReviewLockSettlement(options.reviewLock, settlement); },
            prepare(id, merge, proof) {
              if (proof) item.pendingWrite = proof;
              if (storeReceipt.pendingId && storeReceipt.pendingId !== id) throw new Error("Review write ID changed");
              if (merge) item.pendingMerge = merge;
              item.pendingMemoryId = id;
              checkpoint();
            },
          },
        });
        let result = await runStore({
          pendingId,
          resumeMerge: resumeMerge || (receipt === "prepared" ? pendingMerge : null),
          proof: pendingWrite,
        });
        if (result?.details?.action === "prepared_merge_stale" || result?.action === "prepared_merge_stale") {
          const skippedGuards = Boolean(resumeMerge);
          resumeMerge = null;
          delete item.pendingMemoryId;
          delete item.pendingMerge;
          delete item.pendingWrite;
          checkpoint();
          if (skippedGuards) {
            const fallbackSafety = applySafetyBlock(item, { ...options, paths, rawConfig });
            if (fallbackSafety) {
              item.status = "blocked";
              item.blockedReason = fallbackSafety;
              recordBlock(item);
              continue;
            }
            const fallbackValidation = await revalidateItem(paths, item, options);
            if (!fallbackValidation.ok) {
              if (fallbackValidation.replacement) {
                record.items.push(renewedProposal(loaded, fallbackValidation.replacement, options));
              }
              item.status = fallbackValidation.status || "stale";
              item.blockedReason = fallbackValidation.reason || "precondition failed";
              recordBlock(item);
              continue;
            }
          }
          result = await runStore({ pendingId: undefined, resumeMerge: null, proof: undefined });
        }
        delete item.pendingMemoryId;
        delete item.pendingMerge;
        delete item.pendingWrite;
        if (result?.details?.action === "tombstone_blocked" || result?.action === "tombstone_blocked") {
          item.status = "blocked";
          item.blockedReason = "tombstone_blocked";
          recordBlock(item);
          continue;
        }
        item.appliedMemoryId = result?.details?.id || result?.memoryId || item.appliedMemoryId || "";
        const action = result?.details?.action ?? result?.action;
        if (action === "duplicate") item.duplicate = true;
        else if (resumeMerge || action === "recovered") item.recovered = true;
      } else if (item.type === "knowledge_update") {
        assertMutationAllowed(options.mutationPolicy, "knowledge_write");
        if (typeof options.knowledgeUpdate !== "function") {
          item.status = "blocked";
          item.blockedReason = "No knowledgeUpdate callback available in this runtime.";
          recordBlock(item);
          continue;
        }
        await options.knowledgeUpdate({ item, payload: approvedMemoryStorePayload(item) });
      } else if (item.type === "task_suggestion") {
        assertMutationAllowed(options.mutationPolicy, "vault_write");
        if (paths.vaultDigest !== ownedVaultDigest(paths.vaultPath)) throw new Error("Review vault changed");
        const payload = item.applyPreview?.payload;
        const text = String(payload?.text ?? item.reason ?? item.action ?? "").trim();
        const source = payload?.sourceRef || sourceRelPathFromReviewItem(item);
        const { id, taskBody } = taskBlock(options.mutationPolicy, source, text);
        if (!text || /[\r\n]|<!--\s*plur1bus:managed:/.test(text + source) || paths.cfg.allowWrite === false) {
          item.status = "blocked";
          item.blockedReason = "Invalid task or vault writes disabled";
          recordBlock(item);
          continue;
        }
        const descriptor = { id, keepIdentical: true, agent: item.proposedByAgent, bundle: bundleId };
        const task = writeReviewTask(paths, {
          ...descriptor,
          beforeWrite(target) {
            if (record.maintenance?.config?.reviewRoot !== paths.reviewRoot) {
              record.taskRoots = [...new Set([...(record.taskRoots ?? []), paths.reviewRoot])];
            }
            item.pendingTask = {
              id: descriptor.id, reviewRoot: paths.reviewRoot, targetHash: sha256Hex(target),
              blockHash: sha256Hex(buildManagedBlock({ ...descriptor, body: taskBody })),
            };
            checkpoint();
            // An older cache entry may still hide a newly registered root.
            // Keep the approval retryable before committing the task there.
            if (record.maintenance?.config?.reviewRoot !== paths.reviewRoot
                && !listKnownReviewRoots({ policy: options.mutationPolicy, vaultPath: paths.vaultPath }).includes(paths.reviewRoot)) {
              throw new Error("Review task folder registration unavailable");
            }
          },
        }, taskBody, options);
        delete item.pendingTask;
        if (task.conflict || task.applied === false) {
          item.status = "blocked";
          item.blockedReason = task.conflict?.type || task.reason;
          recordBlock(item);
          continue;
        }
        if (!task.changed) item.duplicate = true;
      }

      item.status = "applied";
      item.appliedAt = nowIso(options);
      unsaved.push(item);
      // A new task's saved intent already recovers it after a crash. Its result
      // joins the next checkpoint, so each task saves the bundle only once.
      if (item.type !== "task_suggestion" || item.duplicate) checkpoint();
      applied.push({ id: item.id, type: item.type });
    }
    active = null;
    finishReview(record, options, true);
    display = saveBundleRecord(loaded);
  } catch (error) {
    if (error?.settlement && options.reviewLock) {
      attachReviewLockSettlement(options.reviewLock, waitForTimeoutSettlement(error));
    }
    // Save finished tasks on their own, without the failed item's state.
    const finished = unsaved.splice(0).filter(item => item !== active);
    if (finished.length) {
      try {
        updateOwnedReviewBundle({
          policy: loaded.mutationPolicy, reviewLock: loaded.reviewLock, bundleId: record.bundle.bundleId,
          update(previous) {
            previous.items = previous.items.map(entry => finished.find(item => item.id === entry.id) ?? entry);
            return previous;
          },
        });
        for (const item of finished.splice(0)) checkpointedApplied.set(item.id, item);
      } catch (saveError) {
        safeWarn(options.logger, "review.task-results", saveError);
      }
    }
    const canReportPartial = active
      ? trackPartial
      : (trackPartial || (options.manualApply !== false && applied.length > 0));
    if (!canReportPartial) throw error;
    // The failed write may itself have landed. Never commit speculative state
    // or expand a scoped retry to other approvals in the bundle.
    let saved = null;
    try {
      saved = loadBundleRecord(rawConfig, bundleId, options).record;
    } catch {
      saved = null;
    }
    const completed = new Set(applied.map(item => item.id));
    const confirmed = saved
      ? saved.items.filter(item => completed.has(item.id) && item.status === "applied")
      : [...checkpointedApplied.values()];
    const effects = reviewEffectSummary(confirmed);
    const failed = [...finished, ...(active ? [active] : [])].map(item => item.id);
    const remaining = active ? approved.slice(approved.indexOf(active) + 1).map(item => item.id) : [];
    const canFinalize = Boolean(saved && !saved.items.some(item => awaitingApply(item) || item.pendingMemoryId || item.pendingTask));
    return {
      ok: false, bundleId, items: saved?.items || [], applied: confirmed.map(({ id, type }) => ({ id, type })), blocked,
      counts: effects.counts, memoryWrites: effects.memoryWrites,
      writes: { memories: effects.memoryWrites.length, tasks: effects.taskWrites.length },
      partial: { completed: confirmed.map(item => item.id), failed, remaining, canFinalize },
    };
  }

  const effects = reviewEffectSummary(attempts, hygiene);
  const writes = { memories: effects.memoryWrites.length, tasks: effects.taskWrites.length };
  return {
    ...display, bundleId, applied, blocked, writes, counts: effects.counts, memoryWrites: effects.memoryWrites,
    items: record.items, hygieneItems: record.hygieneItems || [],
  };
}

/** Expire stale bundles. Await the result when a read-only receipt inspector is supplied. */
export function expireStaleBundles(rawConfig = {}, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "review_write") && !mutationAllowed(options.mutationPolicy, "review_expire")) {
    return {
      expired: 0,
      expiredIds: [],
      applied: false,
      reason: "mutation_policy_denied",
      deniedGates: closedMutationGates(options.mutationPolicy),
    };
  }
  const days = Number.isFinite(options.staleBundleMaxAgeDays) ? options.staleBundleMaxAgeDays
    : normalizeObsidianControlRoomConfig(rawConfig).staleBundleMaxAgeDays;
  const now = normalizeNowDate(options.now);
  const expiredIds = [];
  const checks = [];
  let failure;
  const policy = options.mutationPolicy;
  const paths = resolveObsidianBridgePaths(rawConfig, options);
  const { vaultPath } = paths;
  const previousDisplay = record => {
    if (!paths.ok) return;
    const planned = { ...record };
    const files = planReviewDisplay({ ...paths, vaultDigest: record.vaultDigest }, planned, record, undefined, policy);
    // Expiry only records evidence for a complete, verified pair. It never writes the vault.
    if (files?.every(file => file.actual)) return planned.displayHashes;
  };
  const { bundles, errors } = reviewExpiryCandidates(policy, vaultPath, options.unreadableBundles);
  // Multiple unreadable receipts on a single bundle represent one
  // deferred bundle. Other bundles must still complete their checks.
  const failed = new Set();
  for (const bundle of bundles) {
    if (!(reviewDeadline(bundle, days) <= now)) continue;
    const markFailure = () => failed.add(bundle.bundleId);
    const inspect = options.inspectReviewWrite && (async (...args) => {
      try { return await options.inspectReviewWrite(...args); }
      catch (error) { markFailure(); throw error; }
    });
    try {
      const expired = expireOwnedReviewBundle(policy, bundle.bundleId, days, now, inspect,
        options.canExpire, receipt => inspectTaskReceipt(rawConfig, options, receipt, markFailure), vaultPath, previousDisplay);
      if (expired?.then) checks.push(expired.then(ok => { if (ok) expiredIds.push(bundle.bundleId); },
        error => { markFailure(); throw error; }));
      else if (expired) expiredIds.push(bundle.bundleId);
    } catch (error) {
      // A concurrent decision owns this record. Retry it on the next sweep.
      if (error?.message?.startsWith("lock held:")) options.logger?.debug?.("plur1bus review busy " + bundle.bundleId);
      else {
        markFailure();
        failure ??= error;
      }
    }
  }
  const result = (settled = []) => {
    if (!options.collectErrors) {
      if (failure) throw failure;
      const rejected = settled.find(check => check.status === "rejected");
      if (rejected) throw rejected.reason;
    }
    const total = errors + failed.size;
    return { expired: expiredIds.length, expiredIds, ...(total && { errors: total }) };
  };
  return checks.length ? Promise.allSettled(checks).then(result) : result();
}

/** Auto-approve passing low-risk proposals only within the existing mutation policy. */
export async function autoApproveAndApplyLowRisk(rawConfig = {}, bundleId, options = {}) {
  const cfg = normalizeObsidianControlRoomConfig(rawConfig);
  if (!cfg.autoApplyLowRisk) return { autoApproved: 0, autoApplied: 0, blocked: [] };
  if (!mutationAllowed(options.mutationPolicy, "review_write")) return { autoApproved: 0, autoApplied: 0, blocked: [] };
  const lock = lockReviewBundle(options.mutationPolicy, bundleId, options.reviewLock);
  try {
    return await autoApproveAndApplyLowRiskLocked(rawConfig, bundleId, { ...options, reviewLock: lock.token });
  } finally {
    lock.release();
  }
}

async function autoApproveAndApplyLowRiskLocked(rawConfig, bundleId, options) {
  const loaded = loadBundleRecord(rawConfig, bundleId, options);
  if (loaded?.record?.bundle?.status !== "pending_user_review") return { autoApproved: 0, autoApplied: 0, blocked: [] };

  const candidates = loaded.record.items.filter(
    (item) =>
      item.status === "pending" &&
      item.risk === "low" && !legacyTask(item) &&
      item.adversarialReview?.status === "pass" &&
      !reviewBlocked(item) &&
      item.type !== "vault_hygiene" &&
      (!["note_import_candidate", "memory_promotion"].includes(item.type) || mutationAllowed(options.mutationPolicy, "memory_write")) &&
      (item.type !== "knowledge_update" || mutationAllowed(options.mutationPolicy, "knowledge_write")) &&
      (item.type !== "task_suggestion" || mutationAllowed(options.mutationPolicy, "vault_write"))
  );
  if (candidates.length === 0) return { autoApproved: 0, autoApplied: 0, blocked: [] };

  // Wie bei einer menschlichen Freigabe: approvedPayloadHash und approvalMetadata
  // mitschreiben. Bis 7.19.1 setzte dieser Pfad nur status/approvedAt/approvedBy;
  // revalidateItem verwarf deshalb jede Notiz als "Missing approvedPayloadHash."
  const candidateIds = new Set(candidates.map((item) => item.id));
  const automatic = { ...options, auditReview: true, approvedBy: "auto", approvalSource: "auto_low_risk" };
  auditReview(automatic, bundleId, "approve", candidates);
  loaded.record.items = loaded.record.items.map((item) => {
    if (!candidateIds.has(item.id)) return item;
    const updated = updateReviewItemStatus(item, "approved", automatic).item;
    return { ...updated, approvedAt: updated.approvalMetadata?.approvedAt || nowIso(options), approvedBy: "auto" };
  });
  saveBundleRecord(loaded);

  const applyResult = await applyApprovedReviewBundle(rawConfig, bundleId, {
    ...automatic, manualApply: false, ...(options.morningButtons && { reviewIds: candidateIds }),
  });
  return {
    displayFailed: applyResult.displayFailed,
    autoApproved: candidates.length,
    autoApplied: applyResult.counts.written,
    counts: applyResult.counts,
    writes: applyResult.writes,
    blocked: applyResult.blocked,
    items: applyResult.items,
  };
}

// U7: produce a ready-to-use Obsidian memory card template with all required fields.
// The bridge scanner recognises sync_status: draft as a user-created candidate and fills
// content_hash on the first scan, so the template intentionally leaves it blank.
export function generateMemoryCardTemplate(options = {}) {
  const workspaceId = options.workspaceId || "main";
  const agentId = options.agentId || "main";
  const body = options.body || "<!-- Describe the memory here. Delete this comment. -->";
  const frontmatter = [
    "---",
    "plur1bus_type: memory_card",
    yamlField("workspace_id", workspaceId, { plain: true }),
    yamlField("agent_id", agentId, { plain: true }),
    "memory_id: ",
    "category: fact",
    "importance: 0.7",
    "scope: workspace",
    "source_kind: obsidian",
    "sync_status: draft",
    "content_hash: ",
    "validated: false",
    `updated_at: ${options.updatedAt || new Date().toISOString()}`,
    "---",
    "",
    body,
    "",
  ].join("\n");
  return frontmatter;
}

const COMMAND_REFERENCE = Object.freeze({ id: "command-reference", header: Object.freeze({ plur1bus_type: "command_reference" }) });

/** Create the reference or refresh only its verified commands block. */
export function writeCommandsMarkdown(rawConfig = {}, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return {
      written: false,
      applied: false,
      reason: "mutation_policy_denied",
      deniedGates: closedMutationGates(options.mutationPolicy),
    };
  }
  const paths = resolveObsidianBridgePaths(rawConfig, options);
  if (!paths.ok) return { written: false, reason: "paths-not-ok" };
  if (paths.cfg.allowWrite === false) return { written: false, reason: "allowWrite-false" };
  const { id, header } = COMMAND_REFERENCE;
  const content = formatFrontmatter(header, generatedBlock({
    id, version: OBSIDIAN_CONTROL_ROOM_VERSION,
    body: ["# PLUR1BUS Commands", "", obsidianCommandHelp()].join("\n"),
  }));
  const targetPath = resolveUnder(paths.reviewPath, "commands.md", paths.cfg);
  const result = writeGeneratedNote({ ...paths, targetPath }, content, id, options.mutationPolicy);
  return result.ok ? { written: true, changed: result.changed, path: targetPath }
    : { written: false, conflict: true, reason: "command_reference_conflict" };
}

const UNVERIFIED_REASONS = Object.freeze({
  receipt_missing: "PLUR1BUS holds no proof that it wrote them, for example because 7.29.3 or an older version wrote them or its data was restored from an older snapshot",
  content_changed: "their managed block or header does not match the stored proof, because they were edited or the PLUR1BUS data was restored from an older snapshot",
  unreadable: "the path is no readable file",
  path_blocked: "the path leads through a symlink or cannot be resolved",
});

function receiptsApply(paths, { mutationPolicy: policy }) {
  return Boolean(policy?.baseDbPath) && existsSync(policy.baseDbPath) && paths.cfg.allowWrite !== false;
}

// The command that creates a missing record again, by folder. Conflicts and
// stale decisions have two sources, told apart by the ID prefix.
const RECORD_COMMANDS = Object.freeze({
  __proto__: null,
  conflicts: name => name.startsWith("duplicate-record-") ? "maintenance deep" : "conflicts build",
  "stale-decisions": name => name.startsWith("stale-pending-") ? "maintenance deep" : "conflicts build",
  tasks: () => "maintenance deep",
  provenance: () => "provenance build",
  "semantic-conflicts": () => "semantic-conflicts build",
  "duplicate-candidates": () => "duplicates scan",
  "impact-analysis": () => "impact analyze all",
});

// Block ID prefix and command of generated files that have no fixed path.
function generatedKind(rel) {
  const [folder, sub, name] = rel.split("/");
  if (folder === "project-hubs") return ["project-hub", "project-hub <topic>" + (name ? " --refresh" : "")];
  if (folder === "memory-explanations") return ["memory-explanation", "memory explain <id>"];
  return folder === "records" && name ? ["record-", RECORD_COMMANDS[sub]?.(name) ?? "records rebuild"] : null;
}

/**
 * Generated files that the next export would leave alone. Files with a fixed
 * path use the writer's own check. Hubs, explanations and records also bind
 * an ID only their writer knows, so those are listed for a missing receipt or
 * a block that no longer matches its checksum.
 */
function unverifiedGeneratedFiles(rawConfig, paths, refused, options) {
  if (!receiptsApply(paths, options)) return [];
  const policy = options.mutationPolicy;
  const { dashboardLayer, weekly } = normalizeObsidianControlRoomConfig(rawConfig);
  const target = rel => ({ vaultPath: paths.vaultPath, targetPath: join(paths.reviewPath, rel) });
  const groups = new Map();
  const add = (rel, reason, command) => {
    const key = JSON.stringify([reason, command]);
    if (!groups.has(key)) groups.set(key, { reason, command, files: [] });
    groups.get(key).files.push(rel);
  };
  const check = (rel, id, header, command) => {
    const reason = inspectGeneratedFile(target(rel), id, policy, header);
    if (reason) add(rel, reason, command);
  };
  check("commands.md", COMMAND_REFERENCE.id, COMMAND_REFERENCE.header);
  if (dashboardLayer.enabled && dashboardLayer.markdownDashboards) {
    for (const [file, , , collection] of DASHBOARD_DEFINITIONS) check(`dashboards/${file}`, `dashboard-${collection}`, dashboardHeader(collection));
  }
  if (rawConfig.optionalIntegrations?.bases === true || rawConfig.dashboardLayer?.bases === true) {
    for (const [file, type] of BASE_DEFINITIONS) check(`dashboards/bases/${file}`, `base-${type}`, null, "bases build");
  }
  check("link-suggestions.md", "link-suggestions", {}, "links suggest");
  check("link-suggestions.jsonl", "link-suggestions-jsonl", null, "links suggest");
  if (weekly.enabled !== false) {
    check("weekly/index.md", "weekly-index", {}, "weekly build");
    check(`weekly/${isoWeek(normalizeNowDate(options.now))}.md`, "weekly-synthesis", {}, "weekly build");
  }
  for (const { rel, reason, command } of refused) add(rel, reason, command);
  return [...groups.values()].map(({ reason, command, files: paths }) => ({
    severity: "warning",
    code: "unverified_generated_files",
    reason,
    count: paths.length,
    files: paths,
    ...(command ? { command: `/plur1bus obsidian ${command}` } : {}),
    message: `PLUR1BUS leaves these files unchanged: ${UNVERIFIED_REASONS[reason]}. `
      + (["unreadable", "path_blocked"].includes(reason) ? "Repair access or move them out of the review folder; "
        : "Move them out of the review folder; ")
      + (command ? "the command given here creates current ones again." : "the next automatic run creates them again."),
  }));
}

/** The folder of a record type, or null for a type PLUR1BUS never wrote. */
function recordFolder(type) {
  try {
    return recordCollection(type);
  } catch {
    return null;
  }
}

/**
 * Whether today's rule names the folder or file of a hub differently. Up to
 * 7.29.3 `project` held the shortened name, so only the title tells the topic.
 */
function hubRenamed(paths, folder, name) {
  const { bytes } = safeReadExistingFile(join(paths.reviewPath, "project-hubs", folder, ...(name ? ["index.md"] : [])));
  const block = managedBlockOf(bytes?.toString("utf8") ?? "", name ? `project-hub-${folder}-index` : "project-hub");
  const title = (name ? /^<!--[^>]*-->\s*# Project: (.+)/ : /^<!--[^>]*-->\s*# (.+)/).exec(block ?? "")?.[1].trimEnd();
  return title !== undefined && reportSlug(title, "project") !== (name ? folder : folder.replace(/\.md$/, ""));
}

// One walk serves the light maintenance and the doctor's own lists.
function doctorInspection(options) {
  const seen = { managedBlockStatus: [], reviewBundleQueue: [], refused: [] };
  const inspectFile = ({ rel, frontmatter, blocks, paths }) => {
    seen.managedBlockStatus.push(...blocks.map(({ id, hashMatches }) => ({ path: rel, id, hashMatches })));
    if (frontmatter.type === "plur1bus-review-bundle") {
      seen.reviewBundleQueue.push({ path: rel, ...reviewDisplayStatus(frontmatter, paths, options) });
    }
    const [prefix, command] = generatedKind(rel) ?? [];
    const block = prefix && blocks.find(item => item.id.startsWith(prefix));
    if (!block || !receiptsApply(paths, options)) return;
    const target = { vaultPath: paths.vaultPath, targetPath: join(paths.reviewPath, rel) };
    if (!hasGeneratedReceipt(target, block.id, options.mutationPolicy)) {
      // An unedited export of an older version is taken over by the next run.
      const [, folder, name] = rel.split("/");
      const type = frontmatter.plur1bus_type;
      // The writer finds a record by type and ID, and a hub by its topic. A file it would not look for stays as it is.
      const reachable = prefix === "record-" ? recordFolder(type) === folder && name === `${block.id.slice(prefix.length)}.md`
        : prefix !== "project-hub" || !hubRenamed(paths, folder, name);
      const reason = inspectGeneratedFile(target, block.id, options.mutationPolicy,
        { plur1bus_type: type, ...(prefix === "record-" ? { plur1bus_id: block.id.slice(prefix.length) } : {}) });
      if (reason || !reachable) seen.refused.push({ rel, reason: reason ?? "receipt_missing", command });
    }
    else if (!block.hashMatches) seen.refused.push({ rel, reason: "content_changed", command });
  };
  return { seen, maintenanceOptions: { ...options, readOnly: options.fix !== true, inspectFile } };
}

/** Report protected review status where available, labeling historical Markdown. */
export function runVaultDoctor(rawConfig = {}, options = {}) {
  const { seen, maintenanceOptions } = doctorInspection(options);
  return doctorReport(rawConfig, options, runMaintenanceLight(rawConfig, maintenanceOptions), seen);
}

/**
 * Same report as `runVaultDoctor`; the walk yields to the event loop (used by
 * the chat command).
 *
 * @param {object} [rawConfig]
 * @param {object} [options]
 * @returns {Promise<object>} doctor report
 */
export async function runVaultDoctorAsync(rawConfig = {}, options = {}) {
  const { seen, maintenanceOptions } = doctorInspection(options);
  const report = doctorReport(rawConfig, options, await runMaintenanceLightAsync(rawConfig, maintenanceOptions), seen);
  report.hygieneSuggestions.push(...await unwantedMirrorFindings(rawConfig, options));
  return report;
}

// Notes of memories that went before the bridge archived them, and notes that
// earlier nightly runs wrote without checking the row. Only the user decides about these.
async function unwantedMirrorFindings(rawConfig, options) {
  if (!options.findRemovedMemories || !resolveObsidianBridgePaths(rawConfig, options).ok) return [];
  try {
    const orphaned = await countMirrors(rawConfig, options.agentId, options.findRemovedMemories);
    const withheld = options.findWithheldMemories ? await countMirrors(rawConfig, options.agentId, options.findWithheldMemories) : 0;
    return [
      { severity: "info", code: "orphaned_memory_mirrors", path: "memories", count: orphaned,
        message: "Mirror notes of memories that are no longer active. PLUR1BUS leaves them in the vault." },
      { severity: "info", code: "withheld_memory_mirrors", path: "memories", count: withheld,
        message: "Mirror notes of active memories that do not belong in this vault: awaiting a review, disputed, or tied to a person or another workspace. PLUR1BUS no longer writes or links them and leaves them in the vault." },
    ].filter(({ count }) => count);
  } catch (error) {
    safeWarn(options.logger, "obsidian-doctor.orphaned-mirrors", error);
    return [{ severity: "info", code: "orphaned_memory_mirrors_unchecked", path: "memories", message: "Mirror notes could not be compared with the memory store." }];
  }
}

// Written up to 7.29.3, never read.
function oldBridgeLogFindings({ vaultPath }) {
  return ["candidates.jsonl", "sync-log.jsonl"].map(name => `.adaptive-learning/obsidian-bridge/${name}`)
    .filter(path => existsSync(join(vaultPath, path)))
    .map(path => ({ severity: "info", code: "old_bridge_log", path,
      message: "Left by an earlier version and no longer used. It can hold passages of notes that were changed or deleted since; it may be deleted." }));
}

function doctorReport(rawConfig, options, maintenance, { managedBlockStatus, reviewBundleQueue, refused }) {
  const paths = resolveObsidianBridgePaths(rawConfig, options);
  const walkRoot = resolveCanonicalReviewRoot(paths);
  const unverified = walkRoot && existsSync(walkRoot) ? unverifiedGeneratedFiles(rawConfig, paths, refused, options) : [];
  const issues = paths.ok && canonicalVaultDir(paths.vaultPath, paths.vaultPath)
    ? workspaceDirectoryIssues({ path: paths.vaultPath }) : [];
  return {
    ok: maintenance.ok && !issues.length,
    criticalFindings: [...maintenance.findings.filter((finding) => finding.severity === "error"), ...issues],
    // The vault works on with these files, only their content stands still: no effect on `ok`.
    warnings: [...unverified, ...maintenance.findings.filter((finding) => finding.severity === "warning")],
    hygieneSuggestions: [...maintenance.findings.filter((finding) => finding.severity === "info"), ...(paths.ok ? oldBridgeLogFindings(paths) : [])],
    bridgeConfig: maintenance.config,
    vaultPathStatus: paths.ok
      ? { configured: true, exists: existsSync(paths.vaultPath), reviewRoot: paths.reviewRoot }
      : { configured: false, error: paths.error },
    managedBlockStatus,
    reviewBundleQueue,
    scopeLeakWarnings: maintenance.findings.filter((finding) => finding.code.includes("scope")),
    assistantOnlyPromotionWarnings: maintenance.findings.filter((finding) => finding.code.includes("assistant")),
    staleEmbeddingQueueWarning: options.staleEmbeddingQueueWarning || null,
    plur1busHealthReferences: options.plur1busHealthReferences || [],
    readOnly: options.fix !== true,
  };
}

export function generateProjectHub(rawConfig = {}, topic, options = {}) {
  const paths = resolveObsidianBridgePaths(rawConfig, options);
  const safeTopic = reportSlug(topic, "project");
  const body = [
    `# ${topic}`,
    "",
    "## Goal",
    "",
    options.goal || "Pending user review.",
    "",
    "## Current State",
    "",
    options.currentState || "No generated current-state summary yet.",
    "",
    "## Decisions",
    "",
    "- Review related ReviewBundle items before promotion.",
    "",
    "## Open Questions",
    "",
    "- What assumptions need confirmation?",
    "",
    "## Sources/Evidence",
    "",
    options.source ? `- ${options.source}` : "- No source evidence attached.",
    "",
    "## Next Actions",
    "",
    "- [ ] Review this hub and approve any proposed changes via PLUR1BUS.",
    "",
    "## Related ReviewBundle Items",
    "",
    "- None linked yet.",
    "",
    "## Conflicts",
    "",
    "- None generated.",
    "",
    "## Stale Assumptions",
    "",
    "- None generated.",
    "",
  ].join("\n");
  const relPath = `project-hubs/${safeTopic}.md`;
  const displayPath = `${paths.ok ? paths.reviewRoot : DEFAULT_REVIEW_ROOT}/${relPath}`;
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return {
      topic,
      path: displayPath,
      changed: false,
      applied: false,
      reason: "mutation_policy_denied",
      deniedGates: closedMutationGates(options.mutationPolicy),
      plannedActions: [{ capability: "vault_write", path: relPath }],
    };
  }
  if (!paths.ok) {
    return { ok: false, topic, path: displayPath, changed: false, error: paths.error };
  }
  if (paths.cfg.allowWrite === false) {
    return { ok: true, topic, path: displayPath, changed: false, applied: false };
  }
  const hubBlock = generatedBlock({ id: "project-hub", body: escapeManagedMarkers(body) });
  const note = writeGeneratedNote(
    resolveReviewPath({ ...paths.cfg, vaultPath: paths.vaultPath }, relPath),
    hubBlock,
    "project-hub",
    options.mutationPolicy, null, String(topic),
  );
  if (!note.ok) {
    return { ok: false, topic, path: displayPath, changed: false, conflict: note.conflict, failedPaths: [relPath] };
  }
  return { ok: true, topic, path: displayPath, changed: note.changed, content: hubBlock };
}

export function generateConflictReport(rawConfig = {}, options = {}) {
  assertMutationAllowed(options.mutationPolicy, "vault_write");
  const paths = resolveObsidianBridgePaths(rawConfig, options);
  if (!paths.ok) return { ok: false, error: paths.error, conflicts: [] };
  try {
    maybeCreateReviewLayout(paths, { ...options, createLayout: true });
  } catch (err) {
    if (err?.code === "REVIEW_LAYOUT_SYMLINK_BLOCKED") {
      return { ok: false, conflict: { type: "symlink_blocked" }, conflicts: [] };
    }
    if (err?.code === "REVIEW_LAYOUT_NOT_DIRECTORY" || err?.code === "REVIEW_LAYOUT_NOT_FILE") {
      return { ok: false, conflict: { type: "layout_path_conflict" }, conflicts: [] };
    }
    throw err;
  }
  const conflicts = [];
  const bundles = listOwnedReviewBundles({ policy: options.mutationPolicy, vaultPath: paths.vaultPath });
  for (const record of bundles) {
    if (!Array.isArray(record?.items)) continue;
    const bundleId = record.bundle?.bundleId || record.bundleId || "";
    for (const item of record.items) {
      if (reviewBlocked(item) || item.status === "blocked" || item.type === "conflict_resolution") {
        conflicts.push({
          bundleId,
          id: item.id,
          target: item.target,
          reason: item.blockedReason || safetyBlockReason(item) || item.adversarialReview?.reason || item.reason,
        });
      }
    }
  }
  const stamp = nowIso(options).slice(0, 10);
  const rel = `conflicts/bundles-${stamp}${reportSuffix(options)}.md`;
  const body = [
    "# PLUR1BUS Conflict Report",
    "",
    conflicts.length ? conflicts.map((item) => `- ${item.bundleId}/${item.id}: ${item.reason} (${item.target})`).join("\n") : "- No conflicts found in bridge-managed bundles.",
    "",
    "Conflicts are proposals only. No automatic resolution was attempted.",
    "",
  ].join("\n");
  const id = "conflict-report-bundles";
  const report = writeGeneratedNote(
    resolveReviewPath({ ...paths.cfg, vaultPath: paths.vaultPath }, rel),
    generatedBlock({ id, body: escapeManagedMarkers(body) }),
    id,
    options.mutationPolicy,
  );
  if (!report.ok) {
    return { ok: false, path: `${paths.reviewRoot}/${rel}`, conflict: report.conflict, failedPaths: [rel], conflicts };
  }
  return { ok: true, path: `${paths.reviewRoot}/${rel}`, conflicts };
}

export function writeMemoryExplanation(rawConfig = {}, id, record = null, options = {}) {
  const safeId = reportSlug(id, "memory");
  const memory = record || {};
  const body = [
    `# Memory Explanation: ${id}`,
    "",
    "## Statement",
    "",
    memory.statement || memory.text || "(record not found in current context)",
    "",
    "## Provenance",
    "",
    JSON.stringify(memory.origin || memory.provenance || {}, null, 2),
    "",
    "## Trust / Confidence / Scope",
    "",
    `- Trust level: ${memory.trustLevel || memory.origin?.trustLevel || "unknown"}`,
    `- Confidence: ${memory.confidence ?? "unknown"}`,
    `- Scope: ${memory.scope || memory.visibility?.scope || memory.origin?.scope || "unknown"}`,
    "",
    "## Why PLUR1BUS Believes It",
    "",
    memory.reason || "Evidence is shown above when available. Assistant-authored claims remain untrusted until confirmed.",
    "",
    "## Behavioral Impact",
    "",
    "This page is explanatory only. It does not promote, demote, tombstone, prune, or share memory.",
    "",
    "## Risks",
    "",
    "- Check whether the evidence is user/tool-backed before promotion.",
    "",
    "## Related Conflicts",
    "",
    "- None generated.",
    "",
    "## Proposal Options",
    "",
    "- Propose promotion after explicit approval.",
    "- Propose demotion or tombstone after explicit approval.",
    "",
  ].join("\n");
  const rel = `memory-explanations/${safeId}.md`;
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return {
      id,
      changed: false,
      conflict: null,
      path: rel,
      applied: false,
      reason: "mutation_policy_denied",
      deniedGates: closedMutationGates(options.mutationPolicy),
      plannedActions: [{ capability: "vault_write", path: rel }],
    };
  }
  const blockId = "memory-explanation";
  const result = writeGeneratedNote(
    resolveReviewPath(rawConfig, rel, options),
    buildManagedBlock({
      id: blockId,
      agent: options.agentId || "main",
      bundle: options.bundleId || "manual",
      body: escapeManagedMarkers(body),
    }),
    blockId,
    options.mutationPolicy, null, String(id),
  );
  return { id, path: rel, ...result, failedPaths: result.ok ? [] : [rel] };
}

export function writeTaskSuggestions(rawConfig = {}, tasks = [], options = {}) {
  const lines = tasks.length
    ? tasks.map((task) => `- [ ] ${String(task).replace(/\r?\n/g, " ")} #plur1bus/status-pending`).join("\n")
    : "- [ ] Review PLUR1BUS Obsidian Bridge Morning Review cron registration #plur1bus/status-pending";
  return writeManagedBlockFile(rawConfig, "tasks/task-suggestions.md", {
    id: "task-suggestions",
    agent: options.agentId || "main",
    bundle: options.bundleId || "manual",
  }, `${lines}\n`, options);
}

export function workspaceDisplayName(workspace) {
  return workspace.label || workspace.workspaceId || workspace.agentId || "Workspace";
}

function workspaceMatchesCommandPlan(workspace, commandPlan) {
  let workspaceIdentity;
  try {
    workspaceIdentity = normalizeWorkspaceTarget(
      workspace.workspaceId,
      "Obsidian configured workspace identity",
    );
  } catch {
    return false;
  }
  return workspace.agentId === commandPlan.selectors.agentId
    && workspaceIdentity === commandPlan.selectors.workspaceIdentity;
}

export function selectCommandWorkspaces(rawConfig = {}, commandPlan, context = {}) {
  const discovered = discoverObsidianWorkspaces(rawConfig);
  const configured = discovered.filter((workspace) => workspaceMatchesCommandPlan(workspace, commandPlan));
  if (configured.length > 0) return configured;
  const workspaceDir = configuredPath(context.workspaceDir, context.commandCtx?.workspaceDir, context.memoryCtx?.workspaceDir);
  const { agentId, workspaceIdentity } = commandPlan.selectors;
  if (commandPlan.command === "init") {
    const cfg = normalizeObsidianControlRoomConfig(rawConfig);
    if (cfg.vaultPath) {
      const path = normalizeAbsPath(cfg.vaultPath);
      const target = { agentId, workspaceId: workspaceIdentity, label: workspaceIdentity, path };
      const selected = selectContextWorkspace(rawConfig.obsidianBridge || rawConfig, { agentId, workspaceDir, workspaceKey: workspaceIdentity });
      const local = selected?.entry?.allowDotObsidianWrite;
      if (local != null) {
        const vault = canonicalVaultDir(path, path);
        if (normalizeAbsPath(selected.vaultPath) === path || (vault && canonicalVaultDir(selected.vaultPath, selected.vaultPath) === vault)) {
          target.allowDotObsidianWrite = local;
        }
      }
      return [target];
    }
  }
  if (!workspaceDir && commandPlan.command !== "init") return [];
  if (commandPlan.command === "init" || workspaceIdentity.startsWith("workspace-dir:v1:")) {
    const selected = selectContextWorkspace(rawConfig.obsidianBridge || rawConfig, { agentId, workspaceDir, workspaceKey: workspaceIdentity });
    if (selected ? !selected.vaultPath : commandPlan.command === "init") return [];
    if (selected?.source === "workspaces") {
      const entry = selected.entry;
      return [{
        workspaceId: workspaceIdentity,
        agentId,
        label: entry.label || entry.workspace_id || entry.workspaceId || entry.id || entry.name || workspaceIdentity,
        path: normalizeAbsPath(selected.vaultPath),
        ...(entry.allowDotObsidianWrite == null ? {} : { allowDotObsidianWrite: entry.allowDotObsidianWrite }),
      }];
    }
  }
  if (!workspaceDir) return [];
  return [{
    workspaceId: commandPlan.selectors.workspaceIdentity,
    agentId: commandPlan.selectors.agentId,
    label: commandPlan.selectors.workspaceIdentity,
    path: normalizeAbsPath(workspaceDir),
  }];
}

function parseCommandOption(tokens, name, fallback = "") {
  const index = tokens.indexOf(name);
  if (index < 0) return fallback;
  return tokens[index + 1] || fallback;
}

function countBy(items = [], predicate = () => false) {
  return Array.isArray(items) ? items.filter(predicate).length : 0;
}

function normalizeCommandWord(value = "") {
  const raw = String(value || "").trim().toLowerCase();
  const ascii = raw.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  const compact = ascii.replace(/[_\s]+/g, "-");
  const aliases = new Map([
    ["morning", "morning-review"],
    ["morgen", "morning-review"],
    ["morning-review", "morning-review"],
    ["evening", "evening-review"],
    ["abend", "evening-review"],
    ["evening-review", "evening-review"],
    ["evening-deep-review", "evening-deep-review"],
    ["show", "show"],
    ["details", "show"],
    ["detail", "show"],
    ["anzeigen", "show"],
    ["zeigen", "show"],
    ["zeige", "show"],
    ["approve", "approve"],
    ["approved", "approve"],
    ["freigabe", "approve"],
    ["freigeben", "approve"],
    ["zustimmen", "approve"],
    ["zustimmung", "approve"],
    ["akzeptieren", "approve"],
    ["reject", "reject"],
    ["rejected", "reject"],
    ["ablehnen", "reject"],
    ["verwerfen", "reject"],
    ["snooze", "snooze"],
    ["verschieben", "snooze"],
    ["apply", "apply"],
    ["anwenden", "apply"],
    ["ausfuehren", "apply"],
    ["ausfuhren", "apply"],
    ["explain", "explain"],
    ["explanation", "explain"],
    ["summary", "explain"],
    ["summarize", "explain"],
    ["erklaeren", "explain"],
    ["erklaren", "explain"],
    ["aufdroeseln", "explain"],
    ["aufdroseln", "explain"],
    ["was", "explain"],
    ["prepare", "prepare"],
    ["vorbereiten", "prepare"],
  ]);
  return aliases.get(compact) || compact;
}

function normalizeItemSelector(value = "") {
  const normalized = normalizeCommandWord(value);
  if (["lowrisk", "low-risk", "niedriges-risiko", "niedrigrisiko"].includes(normalized)) return "low-risk";
  if (["all", "alle", "alles"].includes(normalized)) return "all";
  return String(value || "").trim();
}

function assertPendingReview(record, options) {
  const status = record.bundle?.status;
  if (status === "pending_user_review") return;
  const key = status === "expired" ? "review.bundleExpired" : "review.bundleClosed";
  throw new Error(t(key, options.replyLocale || { lang: "de" }));
}

function pendingHygieneItem(item) {
  return !item.status || item.status === "pending";
}

function hasPendingHygiene(record) {
  return record.hygieneItems?.some(pendingHygieneItem);
}

function formatReviewTimestamp(value) {
  if (!value) return nowIso();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function formatDurationMs(ms = 0) {
  const seconds = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  const minutes = Math.floor(seconds / 60);
  const restSeconds = seconds % 60;
  if (minutes <= 0) return `${restSeconds}s`;
  if (restSeconds === 0) return `${minutes}m`;
  return `${minutes}m ${restSeconds}s`;
}

// ─── Telegram-UX: Formatierungs-Helfer (i18n) ─────────────────────────────────

// Sprache und Zeitzone der Review-Texte. Ohne Angabe bleibt es beim bisherigen
// Deutsch; Sprachen ohne Woerterbuch-Eintrag fallen in t() auf Englisch.
function reviewLocale(opts = {}) {
  const raw = typeof opts.lang === "string" && opts.lang.trim() ? opts.lang.trim() : "de";
  const timeZone = typeof opts.timeZone === "string" && opts.timeZone.trim() ? opts.timeZone.trim() : undefined;
  return { lang: raw.toLowerCase().split(/[-_]/)[0], locale: raw, timeZone };
}

function rt(key, loc, vars = {}) {
  return t(key, { lang: loc.lang, vars });
}

function rtCount(key, count, loc, vars = {}) {
  return t(`${key}_${count === 1 ? "one" : "other"}`, { lang: loc.lang, vars: { count, ...vars } });
}

// "Samstag, 3. Oktober 2026 um 19:28" / "Saturday, October 3, 2026 at 7:28 PM",
// in der konfigurierten Zeitzone (bis 7.18.10: deutsches UTC-Datum ohne Wochentag).
function formatReviewDate(isoString, loc = reviewLocale()) {
  const date = new Date(isoString || Date.now());
  if (Number.isNaN(date.getTime())) return String(isoString || "");
  const options = { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" };
  for (const [locale, timeZone] of [[loc.locale, loc.timeZone], [loc.locale, undefined], ["en", undefined]]) {
    try {
      return new Intl.DateTimeFormat(locale, { ...options, ...(timeZone ? { timeZone } : {}) }).format(date);
    } catch {
      // Ungueltige Locale oder Zeitzone aus der Config: naechste Stufe.
    }
  }
  return date.toISOString();
}

// "Samstag, 7. November" / "Saturday, November 7" — Kopfzeile des Bundles, ohne Uhrzeit.
function formatReviewDay(isoString, loc = reviewLocale()) {
  const date = new Date(isoString || Date.now());
  if (Number.isNaN(date.getTime())) return String(isoString || "");
  const options = { weekday: "long", day: "numeric", month: "long" };
  for (const [locale, timeZone] of [[loc.locale, loc.timeZone], [loc.locale, undefined], ["en", undefined]]) {
    try {
      return new Intl.DateTimeFormat(locale, { ...options, ...(timeZone ? { timeZone } : {}) }).format(date);
    } catch {
      // Ungueltige Locale oder Zeitzone aus der Config: naechste Stufe.
    }
  }
  return date.toISOString().slice(0, 10);
}

// Kurzform fuer Dateizeiten im Review: "Fr., 2. Okt., 23:46"
function formatReviewShortDate(value, loc = reviewLocale()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const options = { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" };
  for (const [locale, timeZone] of [[loc.locale, loc.timeZone], [loc.locale, undefined], ["en", undefined]]) {
    try {
      return new Intl.DateTimeFormat(locale, { ...options, ...(timeZone ? { timeZone } : {}) }).format(date);
    } catch {
      // Ungueltige Locale oder Zeitzone aus der Config: naechste Stufe.
    }
  }
  return date.toISOString();
}

// "15. Aug." / "Aug 15"
function formatReviewDayMonth(value, loc = reviewLocale()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  for (const [locale, timeZone] of [[loc.locale, loc.timeZone], [loc.locale, undefined], ["en", undefined]]) {
    try {
      return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", ...(timeZone ? { timeZone } : {}) }).format(date);
    } catch {
      // Ungueltige Locale oder Zeitzone aus der Config: naechste Stufe.
    }
  }
  return date.toISOString().slice(0, 10);
}

function workspaceStatusLines(status, loc) {
  if (!status || typeof status !== "object") return [];
  const when = (entry) => {
    const age = Number.isFinite(entry?.ageDays) && entry.ageDays > 1 ? rtCount("review.ws_age", entry.ageDays, loc) : "";
    return `${formatReviewShortDate(entry.mtime, loc)}${age}`;
  };
  const lines = [];
  if (status.dailyNote) {
    lines.push(status.dailyNote.ok
      ? rt("review.ws_daily_ok", loc, { when: formatReviewShortDate(status.dailyNote.mtime, loc) })
      : rt("review.ws_daily_stale", loc, { when: formatReviewShortDate(status.dailyNote.mtime, loc), days: status.dailyNote.ageDays }));
  }
  if (status.lightDream) lines.push(rt("review.ws_light", loc, { when: when(status.lightDream) }));
  if (status.remDream) {
    lines.push(rt(status.remDream.ok ? "review.ws_rem_ok" : "review.ws_rem_stale", loc, { week: status.remDream.week, when: when(status.remDream) }));
  }
  if (status.dreamDiary) {
    if (status.dreamDiary.withRem) {
      lines.push(status.dreamDiary.ok
        ? rt("review.ws_diary_rem_ok", loc, { when: when(status.dreamDiary) })
        : rt("review.ws_diary_rem_missing", loc, { when: when(status.dreamDiary), week: status.remDream?.week || "" }));
    } else {
      lines.push(rt("review.ws_diary", loc, { when: when(status.dreamDiary) }));
    }
  }
  if (status.knowledge) {
    const knowledge = status.knowledge;
    if (!Number.isFinite(knowledge.pending)) {
      lines.push(rt("review.ws_knowledge", loc, { when: when(knowledge) }));
    } else if (knowledge.pending === 0) {
      lines.push(rt("review.ws_knowledge_clear", loc, { when: when(knowledge) }));
    } else {
      const since = knowledge.pendingSince ? formatReviewDayMonth(knowledge.pendingSince, loc) : "?";
      lines.push(rt(knowledge.ok ? "review.ws_knowledge_pending" : "review.ws_knowledge_stale", loc, { when: when(knowledge), count: knowledge.pending, since }));
    }
  }
  if (status.memoryFile) lines.push(rt("review.ws_memory", loc, { when: when(status.memoryFile) }));
  return lines.length > 0 ? ["", rt("review.workspace_header", loc), ...lines] : [];
}

// Mappt technische Labels auf lokalisierte Emoji-Titel
function telegramBundleTitle(label = "", loc = reviewLocale()) {
  if (label.includes("Morning")) return rt("review.title_morning", loc);
  if (label.includes("Evening")) return rt("review.title_evening", loc);
  if (label.includes("Weekly")) return rt("review.title_weekly", loc);
  return rt("review.title_default", loc);
}

// Einzelne Finding-Zeile: kein Code-Bezeichner, kein Pfad, nur Beschreibung
function telegramFindingLine(finding = {}, loc = reviewLocale()) {
  const reason = finding.message || finding.reason || finding.action;
  const text = describeFinding(finding, loc);
  const desc = finding.chatText || (text === reviewMessage(reason, loc) ? chatReason(reason, loc) : text);
  const repeat = finding.count > 1 ? ` (${finding.count}×)` : "";
  return `• ${desc}${repeat}`;
}

/** A stored text shortened to one line of a chat reply, with every character it shows as written. */
function chatText(value, max) {
  return inlineText(shortenText(value, max));
}

// Our own fixed texts are safe Markdown. Any other reason can quote a note or a path.
function chatReason(message, loc, max = Infinity) {
  const text = shortenText(reviewMessage(message, loc), max);
  return REVIEW_MESSAGES.has(message) ? text : inlineText(text);
}

// Readable note title: the part before "Title: text" without the marks around
// it, otherwise the file name. Characters inside the title belong to it.
function telegramPreviewTitle(item = {}, loc = reviewLocale()) {
  const text = String(item.applyPreview?.payload?.text || "").replace(/\s+/g, " ").trim();
  const colon = text.indexOf(": ");
  const head = colon > 0 && colon <= 90 ? text.slice(0, colon) : "";
  const clean = head.replace(/^(?:#{1,6} |> ?)+/, "").replace(/^(\*\*\*|\*\*|__|[*_`])(?=\S)([^*_`]+)\1$/, "$2").trim();
  if (clean) return chatText(clean, 60);
  const name = String(item.target || item.id || "").split("/").pop().replace(/\.md$/i, "");
  return chatText(name || item.reason || item.action || rt("review.unknown", loc), 60);
}

function telegramPreviewLines(pending = [], maxPreview = 3, loc = reviewLocale()) {
  const previewable = pending.filter((i) =>
    ["note_import_candidate", "memory_promotion"].includes(i.type));
  const tasks = pending.filter((i) => i.type === "task_suggestion");
  const other = pending.filter((i) =>
    !["note_import_candidate", "memory_promotion", "task_suggestion"].includes(i.type));

  const lines = [];

  for (const item of previewable.slice(0, maxPreview)) {
    lines.push(`• ${telegramPreviewTitle(item, loc)}`);
  }

  const hiddenPreviewable = Math.max(0, previewable.length - maxPreview);
  const onlyNotes = tasks.length === 0 && other.length === 0;
  if (onlyNotes) {
    if (hiddenPreviewable > 0) lines.push(rt("review.notes_more", loc, { count: hiddenPreviewable }));
    return lines.join("\n");
  }
  const restParts = [];
  if (hiddenPreviewable > 0) {
    restParts.push(rtCount("review.notes", hiddenPreviewable, loc));
  }
  if (tasks.length > 0) {
    restParts.push(rtCount("review.tasks", tasks.length, loc));
  }
  if (other.length > 0) {
    restParts.push(rt("review.others", loc, { count: other.length }));
  }
  if (restParts.length > 0) {
    lines.push(`… ${restParts.join(", ")}`);
  }

  return lines.join("\n");
}

// Risiko-Zusammenfassung: "• Risiko: 12× niedrig, 3× mittel"
function telegramRiskSummary(items = [], loc = reviewLocale()) {
  const ORDER  = ["critical", "high", "medium", "low"];
  const counts = {};
  for (const item of Array.isArray(items) ? items : []) {
    const r = item.risk || "low";
    counts[r] = (counts[r] || 0) + 1;
  }
  const present = ORDER.filter((r) => counts[r] > 0);
  if (present.length === 1 && present[0] === "low") return rt("review.risk_all_low", loc);
  const parts = present.map((r) => `${counts[r]}× ${rt(`review.risk_${r}`, loc)}`);
  return parts.length ? rt("review.risk", loc, { parts: parts.join(", ") }) : "";
}

function countByValue(items = [], pick = () => "") {
  const counts = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const value = pick(item) || "unknown";
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function formatCounts(counts, loc, max = 3) {
  const shown = counts.slice(0, max).map(([name, count]) =>
    `${count} ${name === "unknown" ? rt("review.unknown", loc) : shortenText(name, 40)}`);
  const hidden = counts.slice(max).reduce((sum, [, count]) => sum + count, 0);
  if (hidden) shown.push(rt("review.more", loc, { count: hidden }));
  return shown.join(", ");
}

function findingKey(finding = {}) {
  return [
    finding.severity || finding.kind || "warning",
    finding.code || finding.type || "",
    finding.message || finding.reason || "",
  ].join("|");
}

// Systemhinweise zeigen nur den Code-Text; die Meldung (z. B. Linkliste je Datei) darf sie nicht aufspalten.
function findingCodeKey(finding = {}) {
  return [finding.severity || finding.kind || "warning", finding.code || finding.type || ""].join("|");
}

function dedupeFindings(findings = [], keyOf = findingKey) {
  const grouped = new Map();
  for (const finding of Array.isArray(findings) ? findings : []) {
    const key = keyOf(finding);
    const existing = grouped.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      grouped.set(key, { ...finding, count: 1 });
    }
  }
  return [...grouped.values()];
}

function describeFinding(finding = {}, loc = reviewLocale()) {
  const code = finding.code || (finding.type === "vault_hygiene" ? finding.evidence?.[0] : finding.type) || finding.evidence?.[0] || "";
  if (code === "missing_review_bundle_field" && finding.field) {
    return rt("review.bundleFieldMissing", loc, { field: finding.field });
  }
  if (code === "stale_pending_bundle" && finding.days != null) return rt("review.staleBundle", loc, { days: finding.days });
  if (code === "managed_block_hash_mismatch") {
    return rt("review.finding_managed_block", loc);
  }
  if (code === "generated_link_review") {
    return rt("review.finding_generated_link", loc);
  }
  if (code === "invalid_mode") {
    return rt("review.finding_invalid_mode", loc);
  }
  if (code === "unreadable_skipped" && finding.skipped != null) return rt("review.finding_unreadable", loc, { count: finding.skipped });
  if (!finding.message && Array.isArray(finding.adversarialDeep?.checks) && finding.adversarialDeep.checks.length > 0) {
    const translated = finding.adversarialDeep.checks
      .map((check) => reviewMessage(check?.reason, loc))
      .filter(Boolean);
    if (translated.length > 0) return translated.join("; ");
  }
  return reviewMessage(finding.message || finding.reason || finding.action, loc) || rt("review.finding_default", loc);
}

function formatFinding(finding = {}, loc = reviewLocale(), legacy = false) {
  const severity = finding.severity || finding.kind || "warning";
  const code = finding.code || finding.type || finding.evidence?.[0] || "";
  // The byte comparison for a v7.29.3 pair must use its original wording.
  const subject = legacy ? ({
    managed_block_hash_mismatch: "Interner Block wurde verändert — wird beim Anwenden korrigiert",
    generated_link_review: "Dashboard-Link zu prüfen (meist kein Problem)",
    invalid_mode: "Obsidian-Bridge-Modus ungültig (erlaubt: augment, apply)",
  }[code] || finding.message || finding.reason || finding.action || rt("review.finding_default", loc))
    : describeFinding(finding, loc);
  const location = finding.path || finding.target || finding.id || "";
  const codeHint = code ? ` (${code}${location ? `, ${location}` : ""})` : location ? ` (${location})` : "";
  const detail = finding.message && finding.message !== subject ? finding.message : "";
  const repeat = finding.count > 1 ? ` (${finding.count}x)` : "";
  return `- ${severity}: ${subject}${repeat}${codeHint}${detail ? ` - ${detail}` : ""}`;
}

function reviewBundleMode(items = [], hygieneItems = []) {
  const list = Array.isArray(items) ? items : [];
  const hygiene = Array.isArray(hygieneItems) ? hygieneItems : [];
  const hasMemoryReview = list.some((item) => MEMORY_REVIEW_ITEM_TYPES.has(item.type));
  // hasMaintenance: vault_hygiene either in items (legacy path) or in hygieneItems (new path)
  const hasMaintenance = hygiene.length > 0 || list.some((item) => item.type === "vault_hygiene");
  // maintenanceOnly: no user-facing items at all, only hygiene work to do
  const maintenanceOnly = (list.length === 0 && hygiene.length > 0)
    || (list.length > 0 && list.every((item) => item.type === "vault_hygiene"));
  if (maintenanceOnly) {
    return {
      kind: "maintenance",
      label: "Maintenance only",
      description: "Vault maintenance only - no memory import",
    };
  }
  if (hasMemoryReview && hasMaintenance) {
    return {
      kind: "mixed",
      label: "Mixed review",
      description: "Memory candidates plus vault maintenance findings",
    };
  }
  if (hasMemoryReview) {
    return {
      kind: "memory",
      label: "Memory review",
      description: "Memory import or promotion candidates",
    };
  }
  return {
    kind: "review",
    label: "Review",
    description: "Non-memory review items",
  };
}

function reviewChecklist(bundle, mode, items) {
  const { bundleId } = bundle;
  if (mode.kind === "maintenance") {
    return [
      "- [ ] Review vault maintenance findings.",
      `- [ ] Inspect details with \`/plur1bus review show ${bundleId}\`.`,
      `- [ ] Explain findings with \`/plur1bus review explain ${bundleId}\`.`,
      `- [ ] Reject/close if expected with \`/plur1bus review reject ${bundleId} all\`.`,
    ];
  }
  const { pending, approved, failure } = displayGroups(bundle, items);
  const lines = [
    `- [ ] Inspect decisions and warnings with \`/plur1bus review explain ${bundleId}\`.`,
  ];
  if (pending.some(item => item.risk === "low" && item.status === "pending")) {
    lines.push(`- [ ] Approve low-risk items with \`/plur1bus review approve ${bundleId} low-risk\`.`);
  }
  for (const item of pending) {
    if ((item.risk !== "low" || item.status !== "pending") && individualReviewId(item.id)) {
      lines.push(`- [ ] Review individually before approval with \`/plur1bus review approve ${bundleId} ${item.id}\`.`);
    }
  }
  if (pending.some(item => item.status === "pending")) {
    lines.push(`- [ ] Reject all pending items with \`/plur1bus review reject ${bundleId} all\`.`);
  }
  for (const item of failure.filter(unresolvedMerge)) {
    if (individualReviewId(item.id)) lines.push(`- [ ] Keep both versions with \`/plur1bus review reject ${bundleId} ${item.id}\`.`);
  }
  if (approved.length) {
    const command = approvalCommand(bundleId, items, approved.map(item => item.id));
    if (command) lines.push(`- [ ] Apply approved items with \`${command}\`.`);
  }
  return lines;
}

// A custom ID may itself be a localized bulk selector or contain multiple tokens.
function individualReviewId(id) {
  return typeof id === "string" && /^[\w.:-]{1,128}$/.test(id) && !id.startsWith("--")
    && !["all", "low-risk"].includes(normalizeItemSelector(id));
}

function reviewActionSummary(result, loc, now) {
  const { action, bundleId, selector, changedIds, receipt, until } = result;
  const lines = [rt("review.decision", loc, { id: bundleId, selector, count: result.changed })];
  if (result.safetyReason) lines.push(rt("review.blockedCount", loc, { count: 1 }), reviewMessage(result.safetyReason, loc));
  else if (!result.changed && !result.recovered) lines.push(rt("review.noChange", loc));
  if (result.renewed) lines.push(rt("review.tasksRenewed", loc, { count: result.renewed }));
  if (result.staleTasks) lines.push(rt("review.tasksStale", loc, { count: result.staleTasks }));
  if (result.recovered) lines.push(...effectLines({ recovered: result.recovered }, loc),
    rt("review.alreadyStored", loc, { count: result.recovered }));
  if (result.blocked) {
    lines.push(rt("review.blockedCount", loc, { count: result.blocked }));
    lines.push(rt(receipt === "conflict" ? "review.mergeConflict" : "review.tombstoneBlocked", loc));
  }
  if (changedIds.length) {
    if (action === "approve") {
      // Never extend a partial approval to older approvals in the same bundle.
      const command = approvalCommand(bundleId, result.items, changedIds, selector !== "all");
      lines.push(rt(command ? "review.approvedSelection" : "review.checkSelection", loc),
        command || `/plur1bus review explain ${bundleId}`);
    } else if (action === "snooze") {
      const time = snoozeTime(until);
      const dated = new Set((result.items || []).filter(item => item.status === "snoozed" && snoozePath(item)).map(item => item.id));
      const future = time > normalizeNowMs(now) ? changedIds.filter(id => dated.has(id)) : [];
      if (future.length === 0) lines.push(rt("review.snoozeHere", loc));
      else {
        const untilText = rt("review.snoozeUntil", loc, { until: new Date(time).toISOString() });
        if (future.length === changedIds.length) lines.push(untilText);
        else {
          lines.push(untilText + " " + future.join(", "));
          lines.push(rt("review.snoozeHere", loc) + " " + changedIds.filter(id => !dated.has(id)).join(", "));
        }
      }
    } else if (result.items || result.hygieneItems
      ? [...(result.items || []), ...(result.hygieneItems || [])].some(item => changedIds.includes(item.id) && item.status === "rejected")
      : receipt !== "conflict") {
      lines.push(rt("review.rejectDone", loc));
    }
  }
  return lines.join("\n");
}

function shortenText(value = "", max = 110) {
  const compact = String(value || "").replace(/\s+/g, " ").trim();
  if (compact.length <= max) return compact;
  return `${compact.slice(0, Math.max(0, max - 3)).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}...`;
}

function obsidianCommandHelp(loc = { lang: "en" }) {
  return rt("review.help", loc);
}

function tombstoneNotice(blocked, loc) {
  return blocked?.some(item => item.reason === "tombstone_blocked" || item.blockedReason === "tombstone_blocked")
    ? [rt("review.tombstoneBlocked", loc)] : [];
}

function reviewEffectSummary(items = [], hygieneItems = []) {
  const list = Array.isArray(items) ? items : [];
  const hygiene = Array.isArray(hygieneItems) ? hygieneItems : [];
  const applied = list.filter((item) => item.status === "applied");
  const appliedHygiene = hygiene.filter((item) => item.status === "applied");
  const fresh = applied.filter(item => !item.duplicate && !item.recovered);
  const memoryWrites = fresh.filter(item => MEMORY_REVIEW_ITEM_TYPES.has(item.type) && item.appliedMemoryId);
  const knowledgeWrites = fresh.filter(item => item.type === "knowledge_update");
  const taskWrites = fresh.filter(item => item.type === "task_suggestion");
  const reviewOnly = [...fresh.filter(item => item.type === "vault_hygiene"), ...appliedHygiene];
  const counts = {
    written: memoryWrites.length + knowledgeWrites.length + taskWrites.length,
    knowledge: knowledgeWrites.length,
    duplicates: countBy(applied, item => item.duplicate),
    recovered: countBy(applied, item => item.recovered),
    hygiene: reviewOnly.length,
  };
  const pendingHygiene = hygiene.filter(pendingHygieneItem);
  const blocked = list.filter((item) => item.status === "blocked" || item.status === "stale" || item.status === "invalid");
  return {
    applied,
    counts,
    memoryWrites,
    knowledgeWrites,
    taskWrites,
    pendingHygiene,
    blocked,
  };
}

const REVIEW_MESSAGES = new Map([
  ["Direct KNOWLEDGE.md overwrite attempt.", "knowledgeBlock"],
  ["Direct LanceDB mutation attempt; use PLUR1BUS routines only.", "databaseBlock"],
  ["agent_private to workspace_shared requires explicit approved promotion.", "privateBlock"],
  ["workspace_shared to global_user requires explicit policy/user approval.", "globalBlock"],
  ["Assistant-only assertion cannot become trusted/global memory.", "assistantBlock"],
  ["Prompt-injection-like Obsidian note content.", "unsafeNote"],
  ["Target already has an open conflict.", "conflictWarning"],
  ["Source trust is weaker than requested mutation.", "trustBlock"],
  ["Review immutable MemoryCandidate summary before promotion.", "noteAction"],
  ["Obsidian note can be reviewed as a PLUR1BUS MemoryCandidate.", "noteReason"],
  ["Add the reviewed task to the task list.", "taskAction"],
  ["Prompt-injection-like text was detected in note content; keep it untrusted and review the proposed summary carefully.", "unsafeNote"],
  ["Prompt-injection-like or command-like text was found in untrusted note content.", "unsafeNote"],
  ["The proposed mutation is broad; risk label or target scope is unsafe.", "broad"],
  ["Proposal lacks user/tool evidence.", "noEvidence"],
  ["Obsidian note content is untrusted input and must remain a candidate until reviewed.", "untrusted"],
  ["No safe source summary available for promotion.", "noSummary"],
  ["Review root is missing or not yet generated.", "rootMissing"],
  ["Obsidian-as-authority attempt.", "authorityBlock"],
  ["Duplicate record ID.", "duplicateId"],
  ["source hash mismatch", "sourceChanged"],
  ["Source excluded from import", "sourceExcluded"],
  ["source path missing", "sourceMissing"],
  ["target hash mismatch", "targetChanged"],
  ["managed_block_structure", "taskChanged"],
  ["managed_block_hash_mismatch", "taskChanged"],
  ["tombstone_blocked", "tombstoneBlocked"],
  ["merge_conflict", "mergeConflict"],
  ["New task approval required", "newTaskApprovalRequired"],
  ["No verified task source", "noVerifiedTaskSource"],
  ["Task renewal pending", "taskRenewalPending"],
  ["Individual approval required", "individualApprovalRequired"],
  ["task_receipt_conflict", "taskReceiptConflict"],
  ["task_file_changed", "taskFileChanged"],
  ["symlink_blocked", "symlinkBlocked"],
  ["target_not_file", "targetNotFile"],
  ["Task no longer visible", "taskNoLongerVisible"],
  ["precondition failed", "preconditionFailed"],
  ["No memoryStore callback available in this runtime.", "memoryStoreUnavailable"],
  ["No knowledgeUpdate callback available in this runtime.", "knowledgeUpdateUnavailable"],
  ["Invalid task or vault writes disabled", "invalidTaskOrWriteDisabled"],
  ["custom revalidation failed", "revalidationFailed"],
  ["Obsidian sourceTrustLevel must remain untrusted_obsidian.", "invalidApprovalPayload"],
  ["Global/user scope requires explicit reviewer approval.", "globalBlock"],
  ["Missing applyPreview.payloadHash.", "invalidApprovalPayload"],
  ["applyPreview payload hash drift", "invalidApprovalPayload"],
  ["Missing approvedPayloadHash.", "invalidApprovalPayload"],
  ["approvedPayloadHash does not match applyPreview.payloadHash", "invalidApprovalPayload"],
  ["payload sourceHash does not match approved source precondition", "sourceChanged"],
  ["evidenceQuote is not source-backed", "invalidApprovalPayload"],
  ["New summary approval required", "summaryChanged"],
  ["Summary changed; approve the updated visible summary individually.", "summaryChanged"],
  ["Direct KNOWLEDGE.md mutation is forbidden; use an approval-gated proposal.", "knowledgeBlock"],
  ["Direct KNOWLEDGE.md overwrite is forbidden.", "knowledgeBlock"],
  ["Assistant-only assertions cannot be promoted to trusted/global memory.", "assistantBlock"],
  ["Assistant-only assertion cannot be promoted to trusted/global memory.", "assistantBlock"],
  ["agent_private content cannot move to workspace_shared without explicit user approval.", "privateBlock"],
  ["workspace_shared content cannot move to global_user without explicit global approval policy.", "globalBlock"],
  ["workspace_shared to global_user requires explicit global approval.", "globalBlock"],
  ["MemoryCandidate is no longer pending.", "candidateNotPending"],
  ["Adversarial review blocks this item.", "adversarialBlock"],
  ["Maintenance review blocks this item.", "maintenanceBlock"],
  ["Internal block changed. Please check the edits.", "finding_managed_block"],
  ["Dashboard link to check (usually not a problem)", "finding_generated_link"],
  ["Invalid Obsidian Bridge mode (allowed: augment, apply)", "finding_invalid_mode"],
  ["Review bridge hygiene finding.", "finding_default"],
]);

function reviewMessage(message, loc) {
  const field = /^Missing (bundleId|createdAt|status|applyMode|obsidianBridgeVersion)$/.exec(message)?.[1];
  if (field) return rt("review.bundleFieldMissing", loc, { field });
  const days = /^Pending approval is older than ([\d.]+) days\.$/.exec(message)?.[1];
  if (days) return rt("review.oldDecision", loc, { days });
  const staleDays = /^(?:The (\d+)-day deadline has been reached\.|Die Frist von (\d+) Tagen ist erreicht\.)$/.exec(message);
  if (staleDays) return rt("review.staleBundle", loc, { days: staleDays[1] || staleDays[2] });
  const missing = /^(source|target) path missing: (.+)$/.exec(message);
  if (missing) return rt(missing[1] === "target" ? "review.targetPathMissing" : "review.sourcePathMissing", loc, { path: missing[2] });
  if (/^\w+ is approval\/audit metadata and must not be part of immutable semantic payload$/.test(message)) {
    return rt("review.invalidApprovalPayload", loc);
  }
  const key = REVIEW_MESSAGES.get(message);
  if (key) return rt("review." + key, loc);
  if (typeof message === "string" && message.includes("; ")) {
    const rawParts = message.split("; ");
    const parts = [];
    for (let i = 0; i < rawParts.length; i += 1) {
      if (i + 1 < rawParts.length && REVIEW_MESSAGES.has(`${rawParts[i]}; ${rawParts[i + 1]}`)) {
        parts.push(`${rawParts[i]}; ${rawParts[i + 1]}`);
        i += 1;
      } else {
        parts.push(rawParts[i]);
      }
    }
    const translated = parts.map(part => reviewMessage(part, loc));
    if (translated.some((part, i) => part !== parts[i])) return translated.join("; ");
  }
  return message;
}

function writeTotals(counts, writes, loc) {
  return rt("review.effects", loc, { ...counts, ...writes });
}

function writtenExamples(items, loc) {
  if (!items.length) return [];
  return [rt("review.examples", loc), ...items.slice(0, 3).map(item => {
    const payload = item.applyPreview?.payload;
    const target = chatText(item.target || item.id, 65);
    const text = chatText(payload?.text || payload?.summary || item.reason, 85);
    return `• ${target} ${item.appliedMemoryId || ""} ${text}`.trim();
  })];
}

// An old automatic approval without a payload hash still needs a decision.
// This partition describes the UI only. It never authorizes a write.
function displayGroups(bundle, items) {
  const groups = { pending: [], approved: [], safety: [], failure: [] };
  for (const item of items) {
    if (item.type === "vault_hygiene") continue;
    if (unresolvedMerge(item) || ["blocked", "stale", "invalid"].includes(item.status)) groups.failure.push(item);
    else if (!openProposal(item) && !awaitingApply(item)) continue;
    else if (reviewBlocked(item)) groups.safety.push(item);
    else if (bundle.status === "reviewed" || bundle.status === "expired") continue;
    else if (hasApproval(item)) groups.approved.push(item);
    else groups.pending.push(item);
  }
  return groups;
}

function taskDescription(item) {
  return String(item.applyPreview?.payload?.text || item.reason || item.action || "");
}

function reviewItemLabel(item, loc) {
  const type = item.type === "task_suggestion" ? "taskLabel"
    : MEMORY_REVIEW_ITEM_TYPES.has(item.type) ? "noteLabel" : "proposalLabel";
  const risk = ["low", "medium", "high", "critical"].includes(item.risk) ? "risk_" + item.risk : "unknown";
  return rt("review." + type, loc) + " · " + rt("review.risk", loc, { parts: rt("review." + risk, loc) });
}

function taskDetail(record, id, page, loc) {
  const items = record.items.filter(item => item.type === "task_suggestion" && item.id === id);
  if (items.length !== 1 || !individualReviewId(id)) return rt("review.unknown", loc);
  const [item] = items;
  const text = taskDescription(item);
  const pages = text ? splitTextPages(text, 1400) : [""];
  if (!Number.isSafeInteger(page) || page < 1 || page > pages.length) return rt("review.unknown", loc);
  const lines = [`${id} · ${reviewItemLabel(item, loc)} · ${page}/${pages.length}`, chatText(item.target, 200),
    codeBlock(pages[page - 1])];
  if (page < pages.length) lines.push(`/plur1bus review explain ${record.bundle.bundleId} task ${id} ${page + 1}`);
  return lines.join("\n");
}

function reviewDetails(bundle, groups, loc, page = 1) {
  const entries = Object.entries(groups).flatMap(([kind, items]) => items.map(item => ({ kind, item })));
  const size = 4;
  const start = (Number.isSafeInteger(page) && page > 0 && page <= Math.ceil(entries.length / size) ? page - 1 : 0) * size;
  const lines = [];
  let previous;
  for (const { kind, item } of entries.slice(start, start + size)) {
    if (previous !== kind) lines.push("", rt(`review.${kind}Group`, loc));
    previous = kind;
    const target = item.target ? chatText(item.target, 80) : telegramPreviewTitle(item, loc);
    const reason = unresolvedMerge(item) ? rt("review.mergeOriginalChanged", loc)
      : kind === "failure" ? item.blockedReason || item.status
      : kind === "safety" ? safetyBlockReason(item) : "";
    const task = item.type === "task_suggestion" ? taskDescription(item) : "";
    lines.push(`• ${chatText(item.id, 128)} · ${reviewItemLabel(item, loc)} · ${target}`
      + (task ? " · " + chatText(task, 120) : "") + (reason ? " · " + chatReason(reason, loc, 140) : ""));
    if (task.length > 120 && individualReviewId(item.id)) lines.push(`/plur1bus review explain ${bundle.bundleId} task ${item.id}`);
    if (unresolvedMerge(item) && individualReviewId(item.id)) lines.push(`/plur1bus review reject ${bundle.bundleId} ${item.id}`);
    const action = kind === "pending" ? "approve" : kind === "approved" ? "apply" : "";
    if (action && individualReviewId(item.id)) lines.push(`/plur1bus review ${action} ${bundle.bundleId} --items ${item.id}`);
  }
  if (entries.length > start + size) {
    lines.push(rt("review.nextPage", loc) + ` → /plur1bus review explain ${bundle.bundleId} ${start / size + 2}`);
  }
  return lines;
}

function reviewExplainSummary({ record, legacy }, loc, page) {
  const { bundle, items, hygieneItems = [] } = record;
  const closed = closedReviewSummary(bundle, items, hygieneItems, loc);
  const groups = displayGroups(bundle, items);
  const effects = reviewEffectSummary(items, hygieneItems);
  effects.counts.duplicates += bundle.taskDuplicates || 0;
  const writes = { memories: effects.memoryWrites.length, tasks: effects.taskWrites.length };
  return [
    rt("review.resultTitle", loc, { id: bundle.bundleId }),
    formatReviewDate(bundle.createdAt, reviewLocale(loc)),
    rt("review.origin", loc, { workspace: shortenText(bundle.workspaceKey || "main", 60), agent: shortenText(bundle.createdByAgent || "main", 60) }),
    ...(closed ? [closed.notice] : []),
    rt("review.balance", loc, {
      total: items.length, processed: effects.applied.length, pending: groups.pending.length,
      approved: groups.approved.length, safety: groups.safety.length, failed: groups.failure.length,
      rejected: countBy(items, i => i.status === "rejected" && i.rejectedReason !== "auto_expired"),
      automatic: countBy(items, i => i.status === "rejected" && i.rejectedReason === "auto_expired"),
      expired: countBy(items, i => i.status === "expired"), snoozed: countBy(items, i => i.status === "snoozed"),
    }),
    writeTotals(effects.counts, writes, loc),
    ...omittedTaskLines(bundle, loc),
    ...(!closed && effects.pendingHygiene.length ? [rt("review.openHygiene", loc, { count: effects.pendingHygiene.length })] : []),
    ...(effects.applied.length ? [rt("review.proposedBy", loc, {
      agents: formatCounts(countByValue(effects.applied, item => item.proposedByAgent || item.reviewProfile), loc),
    })] : []),
    ...tombstoneNotice(effects.blocked, loc),
    ...writtenExamples([...effects.memoryWrites, ...effects.knowledgeWrites, ...effects.taskWrites], loc),
    ...(legacy ? [] : reviewDetails(bundle, groups, loc, page)),
  ].join("\n");
}

/**
 * Telegram summary of a ReviewBundle run (morning, weekly, show).
 *
 * @param {object} result
 * @param {string} [label]
 * @param {{lang?: string, timeZone?: string, morningButtons?: boolean}} [opts] Language, time zone and command hint.
 * @returns {string}
 */
export function reviewBundleSummary(result = {}, label = "PLUR1BUS ReviewBundle", opts = {}) {
  const loc = reviewLocale(opts);
  // ── Cooldown-Fall ────────────────────────────────────────────────────────
  if (result.status === "skipped_cooldown") {
    const remaining = formatDurationMs(result.cooldownRemainingMs);
    const lines = [
      `${telegramBundleTitle(label, loc)} — ${formatReviewDate(result.createdAt, loc)}`,
      rt("review.cooldown", loc, { remaining }),
    ];
    if (result.latestBundleId) lines.push(rt("review.cooldown_existing", loc));
    lines.push(...backlogLines(result.backlog, loc));
    return lines.join("\n");
  }

  // ── Daten auflösen ───────────────────────────────────────────────────────
  const bundle = result.bundle || result.record?.bundle || {};
  const items = Array.isArray(result.items)
    ? result.items
    : Array.isArray(result.record?.items) ? result.record.items : [];
  const hygieneItems = Array.isArray(result.hygieneItems)
    ? result.hygieneItems
    : Array.isArray(result.record?.hygieneItems) ? result.record.hygieneItems : [];
  const legacyHygiene = items.filter((i) => i.type === "vault_hygiene");
  const userItems = items.filter((i) => i.type !== "vault_hygiene");
  const allHygiene = [...hygieneItems, ...legacyHygiene];
  const mode = reviewBundleMode(items, hygieneItems);
  const closed = closedReviewSummary(bundle, items, hygieneItems, loc);

  const maintenanceFindings = Array.isArray(result.maintenance?.findings)
    ? result.maintenance.findings
    : Array.isArray(result.record?.maintenance?.findings)
      ? result.record.maintenance.findings : [];

  const isNotice = f => (f.code || f.type) === "generated_link_review" && f.severity !== "error";
  const systemFindings = dedupeFindings(
    maintenanceFindings.filter(isNotice),
    findingCodeKey,
  );
  const nonSystemFindings = maintenanceFindings.filter(f => !isNotice(f));

  const maintenanceErrors = countBy(nonSystemFindings, (f) => f.severity === "error");
  const maintenanceWarnings = countBy(nonSystemFindings, (f) => f.severity === "warning");
  const systemWarnings = countBy(systemFindings, (f) => f.severity === "warning");
  const groups = displayGroups(bundle, userItems);
  const relevant = [...groups.pending, ...groups.approved, ...groups.safety];
  const adversarialBlocks = closed?.safetyBlocks ?? countBy(relevant, reviewBlocked);
  const adversarialWarnings = countBy(relevant, (i) => i.adversarialReview?.status === "warning");
  const buttons = opts.morningButtons ?? result.morningButtons ?? true;
  // Unwritten approved imports remain previewable. Their individual command is apply.
  const pendingItems = [...groups.pending, ...groups.approved.filter(openProposal)];
  const pending = pendingItems.length;
  const approved = groups.approved.length;

  // ── Titel & Untertitel ───────────────────────────────────────────────────
  const title = `${telegramBundleTitle(label, loc)} · ${formatReviewDay(bundle.createdAt, loc)}`;
  const automatic = result.morningCard
    ? reviewEffectSummary(userItems.filter(i => i.approvalMetadata?.approvalSource === "auto_low_risk")) : null;
  const memories = automatic?.memoryWrites.length ?? result.autoApply?.writes?.memories ?? 0;
  const tasks = automatic?.taskWrites.length ?? result.autoApply?.writes?.tasks ?? 0;
  const unsaved = result.written === null && !result.legacy;
  const autoEnabled = !unsaved && (result.applyMode === "auto_low_risk" || Boolean(result.autoApply));
  const autoBlocked = automatic?.blocked.length ?? result.autoApply?.blocked?.length ?? 0;
  const effects = result.record && !result.morningCard ? reviewEffectSummary(userItems, allHygiene) : null;
  const processed = effects?.applied.length ? rt("review.processed", loc, {
    count: effects.applied.length, memories: effects.memoryWrites.length, tasks: effects.taskWrites.length,
  }) : "";
  const subtitle = unsaved ? rt("review.unsaved_preview", loc) : mode.kind === "maintenance"
    ? rt("review.subtitle_maintenance", loc)
    : autoEnabled ? rt("review.subtitle_auto", loc) : rt("review.subtitle_preview", loc);

  // ── Status-Zeilen ────────────────────────────────────────────────────────
  let adversarialLine = null;
  if (adversarialBlocks > 0) {
    adversarialLine = rt("review.adversarial_blocked", loc, { count: adversarialBlocks });
  } else if (adversarialWarnings > 0) {
    adversarialLine = rtCount("review.adversarial_warnings", adversarialWarnings, loc);
  }
  // Kein else-Branch — alles OK bleibt still

  let maintenanceLine = null;
  const allMaintenanceWarnings = maintenanceWarnings + systemWarnings;
  const onlySystemNotices = nonSystemFindings.length === 0;
  if (maintenanceFindings.length > 0 && !onlySystemNotices) {
    if (maintenanceErrors > 0) {
      maintenanceLine = rtCount("review.system_errors", maintenanceErrors, loc);
    } else if (allMaintenanceWarnings > 0) {
      maintenanceLine = rtCount("review.system_warnings", allMaintenanceWarnings, loc);
    } else {
      maintenanceLine = rt("review.system_ok", loc);
    }
  }

  // ── Adversarial-Warnungen (User muss handeln) ────────────────────────────
  const adversarialProblem = dedupeFindings(
    relevant
      .filter((i) => safetyBlockReason(i) || i.adversarialReview?.status === "warning")
      .map((i) => ({
        ...i,
        severity: safetyBlockReason(i) ? "error" : "warning",
        message: chatReason(safetyBlockReason(i) || i.adversarialReview?.reason || i.reason, loc),
      }))
  );

  // ── Ausgabe zusammenbauen ────────────────────────────────────────────────
  const notice = result.error === "auto_apply_failed" ? rt("review.failed", loc) : closed?.notice ?? (processed || subtitle);
  const out = result.morningCard ? [title, ""] : [title, notice, ""];
  if (result.morningCard && (bundle.autoApplyLowRisk || automatic.applied.length || autoBlocked)) {
    out.push(rt("review.subtitle_auto", loc));
  }
  if (result.displayFailed) out.push(rt("review.displayFailed", loc, { bundleId: bundle.bundleId }));
  if (closed && processed) out.push(processed);
  const counts = automatic?.counts ?? effects?.counts ?? result.autoApply?.counts;
  out.push(...effectLines({ ...counts, duplicates: (counts?.duplicates || 0) + (result.taskDuplicates ?? bundle.taskDuplicates ?? 0) }, loc));
  out.push(...omittedTaskLines(result.omittedTasks ? result : bundle, loc));

  if (memories > 0) out.push(rtCount("review.auto_applied", memories, loc));
  if (tasks > 0) out.push(rtCount("review.auto_tasks", tasks, loc));
  if (autoBlocked > 0) out.push(rtCount("review.auto_blocked", autoBlocked, loc));
  out.push(...tombstoneNotice(userItems.filter(item => item.status === "blocked"), loc));
  if (adversarialLine) out.push(adversarialLine);
  if (maintenanceLine) out.push(maintenanceLine);

  // Vorschläge-Sektion (nur was noch offen ist)
  if (pending > 0) {
    out.push("");
    const allPreviewable = pendingItems.length > 0 && pendingItems.every((i) =>
      ["note_import_candidate", "memory_promotion"].includes(i.type));
    const allTasks = pendingItems.length > 0 && pendingItems.every((i) => i.type === "task_suggestion");
    const bucketLabel = allTasks
      ? rtCount("review.tasks", pending, loc)
      : allPreviewable
        ? rtCount("review.new_notes", pending, loc)
        : rtCount("review.proposals", pending, loc);
    out.push(`📋 ${bucketLabel}`);
    const previewLines = telegramPreviewLines(pendingItems, 3, loc);
    if (previewLines) out.push(previewLines);
    const pendingRiskLine = telegramRiskSummary(pendingItems, loc);
    if (pendingRiskLine) out.push(pendingRiskLine.charAt(0).toUpperCase() + pendingRiskLine.slice(1) + ".");
  } else if (mode.kind === "maintenance" && allHygiene.length > 0) {
    out.push("");
    out.push(rt("review.hygiene_entries", loc, { count: allHygiene.length }));
  }

  // Adversarial-Probleme (User-Handeln nötig)
  if (adversarialProblem.length > 0) {
    out.push("");
    if (!closed) out.push(rt("review.please_check", loc));
    out.push(...adversarialProblem.slice(0, 5).map((finding) => telegramFindingLine({ ...finding, chatText: finding.message }, loc)));
    if (adversarialProblem.length > 5) out.push(rt("review.more", loc, { count: adversarialProblem.length - 5 }));
  }

  if (nonSystemFindings.length > 0) {
    out.push("", rt(maintenanceErrors ? "review.please_check" : "review.maintenance_notes", loc));
    const ordered = dedupeFindings(nonSystemFindings).sort((a, b) => Number(b.severity === "error") - Number(a.severity === "error"));
    out.push(...ordered.slice(0, 4).map(finding => telegramFindingLine(finding, loc)));
  }
  if (systemFindings.length > 0) {
    out.push("", rt("review.system_notes", loc));
    out.push(...systemFindings.slice(0, 6).map(finding => telegramFindingLine(finding, loc)));
    if (systemFindings.length > 6) out.push(rt("review.more", loc, { count: systemFindings.length - 6 }));
  }

  if (result.record && !result.legacy && !result.morningCard) {
    out.push(...reviewDetails(bundle, groups, loc));
  }
  if (result.written !== null && !result.legacy && approved && bundle.bundleId && !groups.failure.some(unresolvedMerge)) {
    out.push("", approvedActionHint({ bundle, items }, groups.approved, loc));
  }

  // Next Step (entfaellt, wenn nichts mehr offen ist)
  if (result.written !== null && !result.legacy && !closed && !result.morningCard && (pending > 0 || (!buttons && (mode.kind === "maintenance" || adversarialBlocks > 0)))) {
    const suffix = result.explicitBundle ? " " + bundle.bundleId : "";
    if (mode.kind === "maintenance") out.push("", rt("review.next_maintenance", loc, { suffix }));
    else if (adversarialBlocks) out.push("", rt("review.next_blocks", loc) + suffix);
    else if (!buttons) out.push("", rt("review.next_default", loc) + suffix);
    if (buttons && result.written !== null && bundle.bundleId && quickProposals({ bundle, items }).length) {
      out.push("", rt("review.next_default", loc) + " " + bundle.bundleId);
    }
  }

  const note = result.morningReview
    ? rt(autoEnabled ? "review.morning_note_auto" : "review.morning_note", loc)
    : result.note;
  if (!unsaved && note && (!closed || autoEnabled)) out.push("", note);
  if (!result.legacy && result.written === null && result.backlog?.length) {
    out.push("", rt("review.savedBacklog", loc), ...backlogLines(result.backlog, loc, null, null, true));
  } else if (!result.legacy) out.push(...backlogLines(result.backlog, loc, bundle.bundleId));

  return out
    .filter((line) => line !== null && line !== undefined)
    .filter((line, index, lines) => !(line === "" && lines[index - 1] === ""))
    .join("\n");
}

/**
 * Telegram summary of the evening deep review.
 *
 * @param {object} summary result of runEveningDeepReview
 * @param {{lang?: string, timeZone?: string, workspaceStatus?: object}} [opts] reply language, time zone
 *   (default German) and the workspace write status from collectReviewWorkspaceStatus
 * @returns {string}
 */
export function eveningReviewSummary(summary = {}, opts = {}) {
  const loc = reviewLocale(opts);
  const checks = summary.status || {};
  const findings = dedupeFindings(
    Array.isArray(summary.blockedOrWarningItems) ? summary.blockedOrWarningItems : []
  );
  const pending = summary.pendingItems ?? 0;

  const statusLines = EVENING_CHECKS
    .filter((key) => checks[key] !== undefined)
    .map((key) => {
      const name = rt(`review.check_${key}`, loc);
      const s = checks[key];
      if (s?.label === "disabled") return `➖ ${name} (${rt("review.checkDisabled", loc)})`;
      const icon = s?.label === "error" || s?.label === "block" ? "❌"
        : s?.label === "warning" ? "⚠️" : "✅";
      const count = s?.count != null ? ` (${s.count})` : "";
      return `${icon} ${name}${count}`;
    });

  if (summary.ok === false && !summary.backlog) return statusLines.join("\n");
  const out = [
    `${rt("review.title_evening", loc)} — ${formatReviewDate(summary.createdAt, loc)}`,
    ...(summary.ok === false ? [] : [rt("review.subtitle_evening", loc)]),
    "",
    ...statusLines,
    ...workspaceStatusLines(opts.workspaceStatus, loc),
  ];

  if (findings.length > 0) {
    out.push("");
    out.push(rt("review.please_check", loc));
    out.push(...findings.slice(0, 5).map((finding) => telegramFindingLine(finding, loc)));
    if (findings.length > 5) out.push(rt("review.more", loc, { count: findings.length - 5 }));
  }

  out.push("");
  if (summary.backlog?.length) {
    out.push(...backlogLines(summary.backlog, loc, null, null, summary.ok === false));
  } else if (pending > 0) {
    out.push(rtCount("review.pending_waiting", pending, loc));
  } else {
    out.push(rt("review.none_pending", loc));
  }

  if (summary.ok !== false && pending > 0 && summary.quickapplyBundleId) {
    out.push("", rt("review.next_default", loc) + " " + summary.quickapplyBundleId);
  }

  return out.join("\n");
}

function quickapplyCounts(result, buttons) {
  const items = result.items || [];
  const applied = result.counts?.written ?? result.applied?.length ?? 0;
  const blockedIds = new Set((result.blocked || []).map(item => item.id));
  for (const item of items) {
    if (reviewBlocked(item) && (openProposal(item) || awaitingApply(item))) blockedIds.add(item.id);
  }
  // Button replies distinguish approvals from proposals after every write.
  // Keep the legacy post-write preview when buttons are disabled.
  const merge = items.some(unresolvedMerge);
  const reportApproval = item => !blockedIds.has(item.id) && hasApproval(item)
    && (buttons || merge || !applied || !openProposal(item));
  const approved = items.filter(reportApproval);
  const proposals = buttons ? morningPending({ items }) : items.filter(item => openProposal(item) && !reviewBlocked(item));
  const pending = proposals.filter(item => !blockedIds.has(item.id) && !reportApproval(item));
  return { applied, approved, blocked: blockedIds.size, pending };
}

function effectLines(counts, loc) {
  return ["duplicates", "recovered", "hygiene"].filter(key => counts?.[key])
    .map(key => rt("review.effect_" + key, loc, { count: counts[key] }));
}

function omittedTaskLines({ omittedTasks: count }, loc) {
  return count ? [rtCount("review.omitted_tasks", count, loc)] : [];
}

// A partial selection must never pick up an unrelated or blocked approval.
function approvalCommand(bundleId, items, ids, restricted = false) {
  const command = "/plur1bus review apply" + (bundleId ? " " + bundleId : "");
  const selected = new Set(ids);
  if (!restricted && !items.some(item => awaitingApply(item) && !selected.has(item.id))) return command;
  const suffix = " --items " + ids.join(",");
  return suffix.length <= 1500 && ids.every(individualReviewId) ? command + suffix : "";
}

function approvedActionHint(result, approved, loc) {
  const id = result.bundle?.bundleId || result.bundleId;
  const command = approvalCommand(id, result.items || [], approved.map(item => item.id));
  return rtCount("review.quick_approved", approved.length, loc) + "\n→ " + (command || "/plur1bus review explain " + id);
}

function detailHint(result, loc) {
  const id = result.bundle?.bundleId || result.bundleId;
  return rt("review.quick_details", loc, { suffix: id ? " " + id : "" });
}

function legacyQuickapplySummary(applyResult = {}) {
  if (applyResult.partial) return partialQuickSummary(applyResult, reviewLocale());
  const { applied, approved, blocked, pending } = quickapplyCounts(applyResult, false);

  const lines = [];
  if (applied > 0) {
    lines.push(`✅ ${applied} ${applied === 1 ? "Eintrag" : "Einträge"} gespeichert`);
  }
  lines.push(...effectLines(applyResult.counts, reviewLocale()));
  if (approved.length) lines.push(approvedActionHint(applyResult, approved, reviewLocale()));
  if (pending.length) {
    const risk = pending.every(item => ["medium", "high"].includes(item.risk)) ? " (mittleres/hohes Risiko)" : "";
    lines.push(`⏳ ${pending.length} ${pending.length === 1 ? "Vorschlag wartet" : "Vorschläge warten"} noch${risk}`);
    lines.push(detailHint(applyResult, reviewLocale()));
  }
  if (blocked > 0) {
    lines.push(`⚠️ ${blocked} ${blocked === 1 ? "Eintrag" : "Einträge"} blockiert — ${detailHint(applyResult, reviewLocale())}`);
  }
  lines.push(...tombstoneNotice(applyResult.blocked, reviewLocale()), ...applyIssues(applyResult, reviewLocale(), { includeUnresolvedMerges: true }));
  if (!lines.length) {
    lines.push("✅ Nichts zu tun — keine freigegebenen Einträge.");
  }
  return lines.join("\n");
}

/** Summarize applied, outstanding and blocked proposals in the caller's language. */
export function quickapplySummary(applyResult = {}, locale = {}) {
  const loc = reviewLocale(locale);
  if (applyResult.partial) return partialQuickSummary(applyResult, loc);
  const { applied, approved, blocked, pending } = quickapplyCounts(applyResult, true);
  const lines = [];
  if (applied) lines.push(rtCount("review.quick_saved", applied, loc));
  lines.push(...effectLines(applyResult.counts, loc));
  if (approved.length) lines.push(approvedActionHint(applyResult, approved, loc));
  if (pending.length) lines.push(rtCount("review.pending_waiting", pending.length, loc));
  if (blocked) lines.push(rtCount("review.quick_blocked", blocked, loc));
  lines.push(...tombstoneNotice(applyResult.blocked, loc), ...applyIssues(applyResult, loc, { includeUnresolvedMerges: true }));
  if (pending.length || blocked) lines.push(detailHint(applyResult, loc));
  if (!lines.length) lines.push(rt("review.quick_empty", loc));
  return lines.join("\n");
}

function partialQuickSummary(result, loc) {
  return applySummary({ ...result, blocked: effectiveBlockedList(result, true) }, loc);
}

function effectiveBlockedList(result, includeUnresolvedMerges = false) {
  const list = Array.isArray(result?.blocked) ? [...result.blocked] : [];
  if (!includeUnresolvedMerges) return list;
  const seen = new Set(list.map(item => item.id));
  for (const item of result?.items || []) {
    if (unresolvedMerge(item) && !seen.has(item.id)) {
      seen.add(item.id);
      list.push({ id: item.id, reason: item.blockedReason || "merge_conflict" });
    }
  }
  return list;
}

function applyIssues(result, loc, { includeUnresolvedMerges = false } = {}) {
  const { bundleId, partial } = result;
  const blocked = effectiveBlockedList(result, includeUnresolvedMerges);
  const lines = [];
  for (const { id, reason } of blocked) {
    if (reason !== "merge_conflict") continue;
    lines.push(rt("review.mergePending", loc, { bundleId, id: inlineText(id) }));
    if (individualReviewId(id)) lines.push(`/plur1bus review reject ${bundleId} ${id}`);
  }
  if (partial) {
    if (blocked.length) lines.push(rt("review.partial_blocked", loc, { ids: blocked.map(item => inlineText(item.id)).join(", ") }));
    for (const key of ["failed", "remaining", "completed"]) {
      const list = partial[key], more = list.length - 20;
      lines.push(rt("review.partial_" + key, loc, { ids: (list.slice(0, 20).map(id => inlineText(id)).join(", ") || "–") + (more > 0 ? ` (+${more})` : "") }));
    }
    const ids = [...partial.failed, ...partial.remaining];
    if (!ids.length) {
      lines.push(partial.canFinalize ? `/plur1bus review apply ${bundleId}` : `/plur1bus review explain ${bundleId}`);
    } else if (ids.every(individualReviewId) && ids.join(",").length <= 1500) {
      lines.push(`/plur1bus review apply ${bundleId} --items ${ids.join(",")}`);
    } else lines.push(`/plur1bus review explain ${bundleId}`);
  }
  return lines;
}

function applySummary(result, loc) {
  const { counts, writes, memoryWrites, blocked, bundleId } = result;
  return [
    rt("review.resultTitle", loc, { id: bundleId }),
    rt("review.written", loc, { count: counts.written }),
    rt("review.blockedCount", loc, { count: blocked.length }),
    ...tombstoneNotice(blocked, loc),
    ...applyIssues(result, loc),
    writeTotals(counts, writes, loc),
    ...writtenExamples(memoryWrites, loc),
    `/plur1bus review explain ${bundleId}`,
  ].join("\n");
}

const DENIED_GATE_KEYS = Object.freeze({
  dry_run: "obsidian.policy_gate_dry_run",
  allow_write_disabled: "obsidian.policy_gate_allow_write",
  vault_not_confirmed: "obsidian.policy_gate_vault",
  action_not_confirmed: "obsidian.policy_gate_action",
});

/**
 * Readable chat text for a denied mutation policy.
 *
 * @param {string} commandLabel Obsidian command, e.g. "evening-review".
 * @param {string[]} deniedGates Output of closedMutationGates().
 * @param {object} policy Canonical mutation policy (mode only).
 * @param {{lang: string}} loc Reply locale.
 * @returns {string}
 */
export function formatMutationDenied(commandLabel, deniedGates = [], policy = {}, loc = reviewLocale()) {
  const lines = [rt("obsidian.policy_denied_title", loc, { command: commandLabel || "obsidian" })];
  for (const gate of deniedGates) {
    if (gate.startsWith("mode_not_apply(")) {
      lines.push(rt("obsidian.policy_gate_mode", loc, { mode: String(policy?.mode ?? "") }));
    } else if (Object.hasOwn(DENIED_GATE_KEYS, gate)) {
      lines.push(rt(DENIED_GATE_KEYS[gate], loc));
    } else {
      lines.push(rt("obsidian.policy_gate_other", loc, { gate }));
    }
  }
  lines.push("", rt("obsidian.policy_denied_footer", loc, { gates: deniedGates.join(", ") || "-" }));
  return lines.join("\n");
}

/** Attach a content-free execution result without adding fields to the chat payload. */
export function reviewReply(reply, failure = "") {
  return Object.defineProperty(reply, "reviewRun", { value: failure ? { ok: false, code: failure } : { ok: true } });
}

// Reserve space for counts and the continuation command on every page.
function deepReviewPage(result, operands) {
  const page = Number(operands[0] ?? 1);
  const pages = [[]];
  let size = 0;
  for (const { id, bundleId, adversarialDeep } of result.reviewed) {
    const row = { id, bundleId, adversarialDeep };
    const length = JSON.stringify(row).length + 1;
    if (size && size + length > 3400) {
      pages.push([]);
      size = 0;
    }
    pages.at(-1).push(row);
    size += length;
  }
  const totals = {
    count: result.reviewed.length, blockedCount: result.blocked.length, warningCount: result.warnings.length,
    pages: pages.length,
  };
  if (operands.length > 1 || !/^[1-9]\d*$/.test(operands[0] ?? "1") || page > pages.length) {
    return commandResult({ ok: false, ...totals, error: "invalid_page", usage: "/plur1bus obsidian adversarial deep [1-" + pages.length + "]" });
  }
  return { text: JSON.stringify({
    ok: true, ...totals, page, reviewed: pages[page - 1],
    next: page < pages.length ? "/plur1bus obsidian adversarial deep " + (page + 1) : null,
  }) };
}

// A continuation is always a read-only preview. Never repeat a mutation
// to recover the tail of a long execution report.
function rotationPage(result, page, age, size) {
  const { files, ...summary } = result;
  const count = files.length;
  const pages = [[]];
  let length = 0;
  for (const file of files) {
    const n = JSON.stringify(file).length + 1;
    if (length && length + n > 1550) {
      pages.push([]);
      length = 0;
    }
    pages.at(-1).push(file);
    length += n;
  }
  if (page > pages.length) return commandResult({ ok: false, error: "invalid_page", pages: pages.length, count });
  const next = result.dryRun && page < pages.length
    ? "/plur1bus obsidian rotate " + (page + 1)
      + (age === null ? "" : " --max-age-days " + age)
      + (size === null ? "" : " --max-size-mb " + size)
    : null;
  const details = result.dryRun || pages.length === 1 ? pages[page - 1] : [];
  return { text: JSON.stringify({
    ok: true, ...summary, count, files: details, omitted: result.dryRun ? 0 : count - details.length,
    ...(result.dryRun ? { page, pages: pages.length } : {}), next,
  }) };
}

// A command that already wrote files must not be rerun to see its failures.
// Keep short replies intact and spill only counts and relative paths.
function writeReportReply(config, policy, result) {
  const full = JSON.stringify(result, null, 2);
  if (full.length <= 1900) return { text: full };
  if (Array.isArray(result.suggestions)) {
    const { suggestions, ...outcome } = result;
    result = { ...outcome, count: suggestions.length };
  }
  if (Array.isArray(result.written)) {
    const { written } = result;
    result = { ...analysisResult(written), count: written.length,
      failedPaths: written.filter(entry => !entry.ok).map(entry => entry.path) };
  }
  const { ok, path, target, count, writes, generated, failedPaths, found, related, impactCount } = result;
  const summary = { ok, path, target, count, writes, generated, failedCount: failedPaths.length,
    unreadable: result.unreadable, withheld: result.withheld,
    ...(found !== undefined ? { id: result.id, found, related, impactCount } : {}) };
  const compact = JSON.stringify({ ...summary, failedPaths });
  if (compact.length <= 1900) return { text: compact };
  const report = "conflicts/writes-" + sha256Hex(compact) + ".md";
  const id = "write-report";
  const body = "~~~json\n" + JSON.stringify({ ...summary, failedPaths }, null, 2) + "\n~~~";
  try {
    const written = writeGeneratedNote(resolveReviewPath(config, report),
      generatedBlock({ id, body: escapeManagedMarkers(body) }), id, policy);
    if (written.ok) return commandResult({ ...summary, failedPathsReport: report });
  } catch {
    // The conflict directory itself may be unavailable.
  }
  return { text: compact };
}

// Preserve the complete analysis for the evening review. Only the chat
// response exchanges a long list for its length and the full write summary.
function analysisReply(result) {
  const full = JSON.stringify(result, null, 2);
  if (full.length <= 1900) return { text: full };
  const { findings, proposals, ...outcome } = result;
  return commandResult({ ...outcome, findingsCount: findings?.length, proposalCount: proposals?.length });
}

// Never cut serialized JSON: everything behind a long list would be lost.
// Shorten the largest parts instead, show failures first and count the rest.
function compactResult(value, maxChars) {
  let text = JSON.stringify(value, null, 2);
  if (!value || typeof value !== "object" || text.length <= maxChars) return text;
  const parsed = JSON.parse(text);
  const result = Array.isArray(parsed) ? { items: parsed } : parsed;
  const omitted = {};
  const size = part => JSON.stringify(part).length;
  while (text.length > maxChars && Object.keys(result).length) {
    const path = [];
    let parent, part = result;
    while (part && typeof part === "object" && !Array.isArray(part)) {
      const keys = Object.keys(part);
      if (!keys.length) break;
      const largest = keys.reduce((a, b) => size(part[b]) > size(part[a]) ? b : a);
      // Many similar entries, such as one per card, are a list with names.
      if (parent && keys.length > 8 && size(part[largest]) * 4 < size(part)) break;
      parent = part;
      path.push(largest);
      part = parent[largest];
    }
    const name = path.join("."), key = path.at(-1);
    let removed = 1;
    if (Array.isArray(part) && part.length) {
      if (!(name in omitted)) part.sort((a, b) => (a?.ok !== false) - (b?.ok !== false));
      removed = part.length - Math.floor(part.length / 2);
      part.length -= removed;
    } else if (part && typeof part === "object" && Object.keys(part).length) {
      const entries = Object.keys(part);
      removed = entries.length - Math.floor(entries.length / 2);
      for (const entry of entries.slice(-removed)) delete part[entry];
    } else if (typeof part === "string" && part.length > 200) {
      removed = part.length - 200;
      parent[key] = part.slice(0, 200).replace(/[\uD800-\uDBFF]$/, "");
    } else delete parent[key];
    omitted[name] = (omitted[name] ?? 0) + removed;
    // The record of what is missing must not fill the reply itself.
    const counts = Object.values(omitted);
    text = JSON.stringify({ ...result, omitted: size(omitted) <= maxChars / 4 ? omitted
      : { parts: counts.length, total: counts.reduce((sum, count) => sum + count, 0) } }, null, 2);
  }
  return text;
}

// Results come first and next steps last. Leave out lines between them.
function compactText(text, maxChars) {
  if (text.length <= maxChars) return text;
  const lines = text.split("\n").map(line => line.length > 2000 ? line.slice(0, 2000).replace(/[\uD800-\uDBFF]$/, "") + " …" : line);
  const fit = (list, budget) => {
    let used = 0;
    const end = list.findIndex(line => (used += line.length + 1) > budget);
    return end < 0 ? list.length : end;
  };
  const budget = maxChars - 200;
  const head = fit(lines, budget / 2);
  const rest = lines.slice(head);
  const tail = fit(rest.toReversed(), budget / 2);
  const kept = [...lines.slice(0, head), ...rest.slice(rest.length - tail)];
  const omitted = text.length - kept.join("\n").length;
  return [...lines.slice(0, head), "", `[truncated ${omitted} chars; use the written PLUR1BUS artifact or a narrower command for full details]`, "",
    ...rest.slice(rest.length - tail)].join("\n");
}

function commandResult(value, options = {}) {
  const maxChars = options.maxChars || 12_000;
  return { text: (typeof value === "string" ? compactText : compactResult)(value, maxChars) };
}

// Each group of refused files is one step the user has to take. Shorten the
// name lists and the repeated explanations, but never drop a group.
function doctorReply(report, maxChars = 12_000) {
  const isGroup = entry => entry.code === "unverified_generated_files";
  const explained = new Set();
  const groups = report.warnings.filter(isGroup).map(({ message, ...group }) => {
    if (explained.has(message)) return group;
    explained.add(message);
    return { ...group, message };
  });
  let shown, size;
  for (const names of [10, 3, 1, 0]) {
    shown = groups.map(group => group.files.length <= names ? group
      : { ...group, files: group.files.slice(0, names), filesOmitted: group.files.length - names });
    size = JSON.stringify({ warnings: shown }, null, 2).length;
    if (size <= maxChars / 2) break;
  }
  const rest = JSON.parse(compactResult({ ...report, warnings: report.warnings.filter(entry => !isGroup(entry)) }, maxChars - size));
  return { text: JSON.stringify({ ...rest, warnings: [...shown, ...(rest.warnings ?? [])] }, null, 2) };
}

function defaultLivingDashboardRecords(agentId, workspaceKey, options = {}) {
  const now = nowIso(options);
  return [{
    type: "source",
    id: `authority-${workspaceKey}`,
    status: "current",
    risk: "low",
    scope: "dashboard_only",
    trustLevel: "system_declared",
    origin: "plur1bus",
    agentId,
    summary: "PLUR1BUS/LanceDB remains authoritative memory; Obsidian is dashboard, review, visualization, and proposal output only.",
    createdAt: now,
    updatedAt: now,
  }];
}

/**
 * AUTH-003: Determines whether an Obsidian control-room command is mutating or
 * destructive and therefore requires authorization before it is executed.
 *
 * The classifier is fail-safe: any dangerous flag (`--apply`, `--write`, `--delete`,
 * `--force-soul`, `--migrate-soul-memory-rules`, `--allow-delete`) anywhere in the
 * token stream makes the whole invocation destructive.  Subcommands that are known
 * to mutate memory, configuration, or the SOUL.MD file are also treated as
 * destructive even without an explicit flag.
 *
 * @param {string[]} tokens — tokens passed to handleObsidianBridgeCommand (the
 *   leading `obsidian` token has already been stripped by the caller).
 * @returns {boolean}
 */
export function isObsidianCommandDestructive(tokens = []) {
  try {
    const plan = parseObsidianCommandPlan(tokens, {
      memoryCtx: {
        agentId: "classifier",
        workspaceIdentity: "workspace:v1:classifier",
      },
      mode: "apply",
      allowWrite: true,
      vaultConfirmed: true,
      actionConfirmed: true,
    });
    return (plan.capabilities.length > 0 || plan.mutationFlags.length > 0)
      && plan.mutationPolicy.dryRun === false;
  } catch {
    // Invalid or contradictory write-like input is never treated as a safe
    // authorization bypass by this compatibility classifier.
    return true;
  }
}

async function approveAndApply(config, bundleId, selector, options) {
  const approval = await updateReviewBundleItems(config, bundleId, "approve", selector, options);
  try {
    return await applyApprovedReviewBundle(config, bundleId, options);
  } catch (error) {
    if (!options.cardDecision) throw error;
    let saved = null;
    try {
      saved = loadBundleRecord(config, bundleId, options).record;
    } catch {
      saved = null;
    }
    const selectedIds = options.reviewIds?.size
      ? [...options.reviewIds]
      : (approval?.items || []).filter(item => item.status === "approved").map(item => item.id);
    const selectedSet = new Set(selectedIds);
    const confirmed = saved
      ? saved.items.filter(item => selectedSet.has(item.id) && item.status === "applied")
      : [];
    const confirmedIds = new Set(confirmed.map(item => item.id));
    const pendingIds = selectedIds.filter(id => !confirmedIds.has(id));
    const effects = reviewEffectSummary(confirmed);
    return {
      ok: false, bundleId, items: saved?.items || [], applied: confirmed.map(({ id, type }) => ({ id, type })), blocked: [],
      counts: effects.counts, memoryWrites: effects.memoryWrites,
      writes: { memories: effects.memoryWrites.length, tasks: effects.taskWrites.length },
      partial: {
        completed: confirmed.map(item => item.id),
        failed: pendingIds.slice(0, 1),
        remaining: pendingIds.slice(1),
        canFinalize: Boolean(saved && !saved.items.some(item => awaitingApply(item) || item.pendingMemoryId || item.pendingTask)),
      },
    };
  }
}

function morningSnapshot(loaded) {
  const { record, paths } = loaded;
  return {
    bundleId: record.bundle.bundleId,
    expiresAt: reviewDeadline(record.bundle, paths.cfg.staleBundleMaxAgeDays),
    digest: payloadHash([paths.vaultPath, record]),
  };
}

function safetyBlockReason(item) {
  if (item.adversarialReview?.status === "block") return item.adversarialReview.reason || "Adversarial review blocks this item.";
  if (item.maintenanceReview?.status === "block") return item.maintenanceReview.reason || "Maintenance review blocks this item.";
  return null;
}

function reviewBlocked(item) {
  return Boolean(unresolvedMerge(item)) || item.adversarialReview?.status === "block" || item.maintenanceReview?.status === "block";
}

function morningPending(record) {
  if (record.bundle && record.bundle.status !== "pending_user_review") return [];
  return record.items.filter(item => item.status && openProposal(item) && item.type !== "vault_hygiene" && !reviewBlocked(item));
}

function quickProposals(record) {
  if (new Set(record.items.map(i => i.id)).size !== record.items.length) return [];
  return morningPending(record).filter(item => item.risk === "low");
}

// Both immediate and deferred cards reflect the protected post-apply record.
// The digest still covers the entire bundle, including non-actionable items.
function morningOffer(loaded, locale, backlog = reviewInventory(loaded.mutationPolicy, loaded.paths.vaultPath).backlog) {
  const { record } = loaded;
  const snapshot = morningSnapshot(loaded);
  if (!morningPending(record).length || !(snapshot.expiresAt > Date.now())
      || !isCurrentReviewBundle(loaded.mutationPolicy, snapshot.bundleId)) return null;
  return {
    text: reviewBundleSummary({ record, morningCard: true, backlog }, "PLUR1BUS Morning Review", locale),
    morning: { ...snapshot, hasLowRisk: quickProposals(record).length > 0 },
  };
}

// Do not display or approve an obsolete excerpt. A note can be much
// longer than the 1,000 or 4,000 characters retained by the collector.
function morningSource(paths, item, options) {
  if (!item.preconditions?.sourcePath || !item.preconditions?.sourceHash) return item.noteContent;
  return verifiedSourceBody(paths, item, options)?.trim() ?? null;
}

function verifiedSourceBody(paths, item, options) {
  return verifyImportSource(paths, item, options).body ?? null;
}

function verifyImportSource(paths, item, options) {
  const { sourcePath, sourceHash } = item.preconditions;
  const filters = importFilters(paths, options);
  const excluded = { ok: false, reason: "Source excluded from import" };
  try {
    if (!sourceHash || !sourcePath.endsWith(".md") || sourcePath !== assertSafeRelativePath(sourcePath, paths.cfg)
        || filters.excludeFile(sourcePath) || isUnderExcludedRelDir(sourcePath, filters.excludedRelDirs)
        || sourcePath.split("/").some(part => filters.excludedDirs.has(part))) return excluded;
    const file = resolveInside(paths.vaultPath, sourcePath);
    // The collector skips symlinks. A later alias must not bypass a path exclusion.
    if (file !== resolve(realpathSync(paths.vaultPath), sourcePath)) return excluded;
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > paths.cfg.maxFileBytes) return excluded;
    const contents = readFileSync(file, "utf8");
    if (sha256Hex(contents) !== stripHashPrefix(sourceHash)) return { ok: false, reason: "source hash mismatch" };
    const body = importBody(contents);
    return body ? { ok: true, body } : excluded;
  } catch {
    return { ok: false, reason: "source path missing" };
  }
}

// Only the private dispatcher supplies this object. Every page and decision
// reaches this point through the normal authorization and vault receipt gates.
async function morningDecision(config, ticket, options, locale) {
  const { action, bundleId, digest } = ticket;
  const policy = options.mutationPolicy;
  const stale = { stale: true };
  if (!isCurrentReviewBundle(policy, bundleId)) return stale;
  let loaded;
  try {
    loaded = loadBundleRecord(config, bundleId, options);
  } catch (error) {
    if (error?.code === "REVIEW_BUNDLE_NOT_FOUND") return stale;
    throw error;
  }
  const { record, paths } = loaded;
  const snapshot = morningSnapshot(loaded);
  if (record.bundle.status !== "pending_user_review" || !(snapshot.expiresAt > Date.now()) || snapshot.digest !== digest
      || new Set(record.items.map(i => i.id)).size !== record.items.length) return stale;
  if (action === "skip") return {};
  if (action === "summary") return morningOffer(loaded, locale) ?? stale;
  const pending = morningPending(record);
  const quick = action === "quick";
  const selected = quick ? quickProposals(record) : pending.slice(0, 1);
  if (!selected.length) return stale;
  // A changed file invalidates the displayed offer before approval. Apply
  // checks it again along with payload, evidence and scope preconditions.
  let text = "";
  let partial;
  if (action !== "view") {
    if (!["quick", "accept", "reject"].includes(action)) return stale;
    for (const item of selected) {
      if (morningSource(paths, item, options) === null || !fileHashIfConfigured(paths, item, "target").ok) return stale;
    }
    const reviewIds = new Set(selected.map(i => i.id));
    const decision = { ...options, reviewIds, individual: !quick, cardDecision: true };
    if (action === "reject") {
      const result = await updateReviewBundleItems(config, bundleId, "reject", selected[0].id, decision);
      text = result.recovered || result.blocked ? reviewActionSummary(result, locale) : t("review.morningRejected", locale);
    } else {
      const applied = await approveAndApply(config, bundleId, "", decision);
      partial = applied.partial;
      const hasMergeConflict = effectiveBlockedList(applied, true).some(item => item.reason === "merge_conflict");
      text = quick || partial || hasMergeConflict || applied.counts.duplicates || applied.counts.recovered
        ? quickapplySummary(applied, locale)
        : tombstoneNotice(applied.blocked, locale)[0]
          ?? t(applied.applied.length ? "review.morningApplied" : "review.morningBlocked", locale);
    }
  }
  text += renewalHint(options.reviewLock, bundleId, locale);
  if (options.reviewLock?.displayFailed) text += "\n" + rt("review.displayFailed", locale, { bundleId });
  // A scoped retry replaces the spent offer. Never propose its failed item again here.
  if (partial) return { text };
  const nextOffer = current => {
    const [item] = morningPending(current.record);
    if (!item) return { text };
    const source = morningSource(paths, item, options);
    if (source === null) return text ? { text: text + "\n" + t("review.morningStale", locale) } : stale;
    const display = { ...item, action: reviewMessage(item.action, locale),
      reason: item.type === "task_suggestion" ? item.reason : reviewMessage(item.reason, locale),
      adversarialReview: { ...item.adversarialReview, reason: reviewMessage(item.adversarialReview.reason, locale) } };
    return { text, morning: morningSnapshot(current), item: display, source };
  };
  if (action !== "view") {
    try {
      return nextOffer(loadBundleRecord(config, bundleId, options));
    } catch {
      return { text: text + "\n" + t("review.morningDeliveryFailed", { ...locale, vars: { bundleId } }) };
    }
  }
  return nextOffer(loaded);
}

/** Authorize and dispatch Obsidian commands and authenticated review continuations. */
export async function handleObsidianBridgeCommand(tokens = [], context = {}) {
  const rawConfig = context.config || {};
  const cfg = normalizeObsidianControlRoomConfig(rawConfig);
  const commandCtx = context.commandCtx || {};
  const identity = resolveIdentity(commandCtx);
  const fallbackAgentId = context.agentId || commandCtx.agentId || "main";
  const fallbackWorkspace = context.workspaceKey || commandCtx.workspaceKey || fallbackAgentId;
  const memoryCtx = context.memoryCtx || Object.freeze({
    agentId: fallbackAgentId,
    workspaceIdentity: normalizeWorkspaceTarget(fallbackWorkspace, "Obsidian workspace identity"),
    workspaceId: normalizeWorkspaceTarget(fallbackWorkspace, "Obsidian workspace identity"),
    userId: identity.userId || "",
    userPrincipal: "",
    conversationPrincipal: commandCtx.conversationPrincipal || identity.chatId || "",
    chatId: identity.chatId || "",
    chatKind: commandCtx.chatKind || resolveChatKind(commandCtx),
    workspaceAliases: Object.freeze({ paths: Object.freeze([]), aliases: Object.freeze([]) }),
  });
  // Native crons and operator calls borrow the identity of the named chat.
  // Only a human chat command proves who decided or triggered a review.
  const principal = memoryCtx.userPrincipal || memoryCtx.userId;
  const operatorCall = isOperatorCommand(commandCtx);
  const triggeredBy = operatorCall ? undefined : principal;
  // Antwortsprache wie bei den uebrigen Kommandos: ctx.lang (Operator- und
  // Review-Cron-Pfad setzen die Config-Sprache) > Chatverlauf > `language`.
  const replyLocale = {
    morningButtons: context.pluginConfig?.review?.morningButtons !== false,
    lang: resolveLocale({
      ctx: commandCtx,
      messages: commandCtx.messages || [],
      fallback: context.pluginConfig?.language || "de",
    }),
    timeZone: context.pluginConfig?.timezone || undefined,
  };
  let commandPlan;
  try {
    commandPlan = parseObsidianCommandPlan(tokens, {
      memoryCtx,
      mode: cfg.mode,
      dryRun: rawConfig.dryRun === true,
      allowWrite: cfg.allowWrite,
      vaultConfirmed: context.vaultConfirmed === true,
      actionConfirmed: context.actionConfirmed,
      baseDbPath: context.baseDbPath || context.pluginConfig?.baseDbPath || "",
    });
  } catch (err) {
    return commandResult({ ok: false, error: commandErrorText(err, replyLocale) });
  }
  const plan = commandPlan;

  const review = ["morning-review", "evening-review", "evening-deep-review"].includes(plan.command);
  const failure = (reply, code = "review_failed") => review ? reviewReply(reply, code) : reply;

  // B14: every data-bearing read and effective mutation is authorized before
  // resolving a vault, reading records, or dispatching to any sink.
  if (plan.dataBearing) {
    const auth = isAuthorized(
      { ...commandCtx, ...identity, ...memoryCtx },
      context.pluginConfig || {},
      {
        destructive: plan.capabilities.length > 0 && plan.mutationPolicy.dryRun === false,
        chatKind: memoryCtx.chatKind,
      },
    );
    if (!auth.authorized) {
      const tone = pickTone(commandCtx.workspaceDir ? readSoulToneCached(commandCtx.workspaceDir) : null);
      return failure({ text: t(`plur1bus.${auth.reason || "unauthorized"}`, { lang: replyLocale.lang, tone }) }, "unauthorized");
    }
  }

  const command = plan.command;
  const sub = plan.subcommand;
  if (review && !(command === "morning-review" ? cfg.morningReview : cfg.eveningReview).enabled) {
    return failure({ text: t("review.configDisabled", replyLocale) }, "review_disabled");
  }
  const explicitAgentId = memoryCtx.agentId;
  const explicitWorkspaceKey = memoryCtx.workspaceIdentity;
  const agentId = explicitAgentId;
  const workspaceKey = explicitWorkspaceKey;
  const resolvedWorkspaceDir = configuredPath(context.workspaceDir, memoryCtx.workspaceDir, context.commandCtx?.workspaceDir);
  const selectedVault = selectWorkspaceVaultPath(rawConfig, normalizeObsidianControlRoomConfig(rawConfig), {
    agentId,
    workspaceKey,
    workspaceDir: resolvedWorkspaceDir,
    commandCtx: context.commandCtx,
  });
  // init prepares every entry of this workspace, also several with one id.
  const needsOneVault = () => command !== "init" || !selectCommandWorkspaces(rawConfig, commandPlan, { ...context, workspaceDir: resolvedWorkspaceDir }).length;
  if (selectedVault?.source === "ambiguous" && !["help", "discover"].includes(command) && needsOneVault()) {
    return failure({ text: t("obsidian.error.vault_ambiguous", { ...replyLocale, vars: { entries: vaultCandidates(selectedVault), agentId } }) }, "vault_ambiguous");
  }
  const commandConfig = selectedVault?.vaultPath ? { ...rawConfig, vaultPath: expandPath(selectedVault.vaultPath) } : rawConfig;
  const isOwnerDirect = () => verifyOwnerDirectChat({
    memoryCtx, agentId, sessionKey: memoryCtx.sessionKey,
    owners: context.pluginConfig?.recall?.contextWeighting?.owners,
    hostConfig: context.openclawConfig,
  }) === true;
  const agentsOfVault = path => vaultAgents(rawConfig, context.openclawConfig, path);
  const reportAgent = () => commandConfig.vaultPath && agentsOfVault(commandConfig.vaultPath).some(id => id !== agentId) ? agentId : "";
  let loadedRecords;
  const getRecords = async () => {
    if (loadedRecords !== undefined) return loadedRecords;
    loadedRecords = Array.isArray(context.records)
      ? context.records
      : typeof context.loadRecords === "function"
        ? await context.loadRecords()
        : [];
    return loadedRecords;
  };

  let reviewLock;
  try {
    if (command === "vault-confirm" && sub === "prepare") {
      const confirmationStore = context.confirmationStore || context.semanticConfirmationStore;
      if (!(confirmationStore instanceof Map)) {
        return commandResult({ ok: false, error: "Vault confirmation store unavailable" });
      }
      if (!commandConfig.vaultPath) {
        return commandResult({ ok: false, error: t("obsidian.error.vault_missing", replyLocale) });
      }
      const prepared = prepareVaultConfirmation({
        baseDbPath: context.baseDbPath || context.pluginConfig?.baseDbPath || "",
        memoryCtx,
        vaultPath: commandConfig.vaultPath,
        confirmationStore,
        expiryMinutes: context.vaultConfirmationExpiryMinutes ?? 10,
      });
      return commandResult(prepared.ok && isOwnerDirect() ? { ...prepared, vaultPath: commandConfig.vaultPath } : prepared);
    }
    if (command === "vault-confirm" && sub === "confirm") {
      const confirmationStore = context.confirmationStore || context.semanticConfirmationStore;
      const nonce = plan.operands[0] || "";
      const callbackData = vaultConfirmationCallbackForNonce(confirmationStore, nonce);
      if (!callbackData) return commandResult({ ok: false, reason: "not_found_or_expired" });
      if (!commandConfig.vaultPath) {
        return commandResult({ ok: false, error: t("obsidian.error.vault_missing", replyLocale) });
      }
      return commandResult(confirmVaultConfirmation({
        callbackData,
        confirmationStore,
        baseDbPath: context.baseDbPath || context.pluginConfig?.baseDbPath || "",
        memoryCtx,
        vaultPath: commandConfig.vaultPath,
      }));
    }
    if (command === "semantic-discovery" && sub === "prepare") {
      if (!(context.semanticConfirmationStore instanceof Map)) {
        return commandResult({ ok: false, error: "Semantic Discovery confirmation store unavailable" });
      }
      const prepared = await context.withSemanticScan(scan => prepareSemanticDiscovery({
        rawConfig: commandConfig,
        memoryCtx,
        scan,
        confirmationStore: context.semanticConfirmationStore,
      }));
      if (!prepared.ok) return commandResult(prepared);
      // The full plan stays in the confirmation store.
      const { plan: { sourceIds, entries, deferred }, ...confirmation } = prepared;
      const links = Object.fromEntries(Object.entries(entries).filter(([, { similar }]) => similar.length).map(([id, { similar }]) => [id, similar]));
      return commandResult({ ...confirmation, sourceCount: sourceIds.length, deferred,
        linkCount: Object.values(links).reduce((sum, ids) => sum + ids.length, 0), links });
    }
    if (command === "semantic-discovery" && sub === "confirm") {
      const nonce = plan.operands[0] || "";
      const callbackData = semanticConfirmationCallbackForNonce(context.semanticConfirmationStore, nonce);
      if (!callbackData) return commandResult({ ok: false, reason: "not_found_or_expired" });
      const confirmedPlan = parseObsidianCommandPlan(tokens, {
        memoryCtx,
        mode: cfg.mode,
        dryRun: rawConfig.dryRun === true,
        allowWrite: cfg.allowWrite,
        vaultConfirmed: context.vaultConfirmed === true,
        actionConfirmed: true,
        baseDbPath: context.baseDbPath || context.pluginConfig?.baseDbPath || "",
      });
      const confirmed = await context.withSemanticScan(scan => confirmSemanticDiscovery({
        callbackData,
        confirmationStore: context.semanticConfirmationStore,
        memoryCtx,
        rawConfig: commandConfig,
        policy: confirmedPlan.mutationPolicy,
        scan,
      }));
      return commandResult(confirmed);
    }

    // A denied policy is a plan-only result. No vault content read, mkdir,
    // status write, callback, metric, checkpoint, or mtime change is allowed.
    if (plan.capabilities.length > 0 && !plan.capabilities.every((capability) => plan.mutationPolicy.allows(capability))) {
      // Four independent gates can close a policy. Naming the closed ones is
      // the difference between "denied" and an operator knowing that the
      // vault was never confirmed. 7.18.22: Als lesbarer Text statt rohem JSON
      // (das Abend-Review schickte am 06.10. das JSON in den Chat); der Cron
      // erkennt die Ablehnung an `policyDenied` und meldet den Lauf als Fehler.
      const deniedGates = closedMutationGates(plan.mutationPolicy);
      // Nicht aufzählbar: Der Host sieht wie bisher nur { text }.
      return failure(Object.defineProperty(
        { text: formatMutationDenied([command, sub].filter(Boolean).join(" "), deniedGates, plan.mutationPolicy, replyLocale) },
        "policyDenied",
        { value: Object.freeze({ reason: "mutation_policy_denied", deniedGates }), enumerable: false },
      ), "mutation_policy_denied");
    }
    if (new Set([
      "evening-review",
      "evening-deep-review",
      "records",
      "dashboards",
      "dataview",
      "weekly",
      "conflicts",
      "project-hub",
      "memory",
      "maintenance",
      "semantic-conflicts",
      "duplicates",
      "provenance",
      "impact",
      "links",
    ]).has(command) && !Array.isArray(context.records)) {
      context = { ...context, records: await getRecords() };
    }

    if (command === "doctor") {
      // They only decide which files the reply may name. The doctor has to answer without the store as well.
      try {
        context = { ...context, records: await getRecords() };
      } catch (error) {
        safeWarn(context.logger, "obsidian.doctor-records", error);
      }
    }

    // Every reply that lists entries made from vault records goes through here.
    const ownVault = await isOwnVault(rawConfig, context.openclawConfig, commandConfig.vaultPath, agentId, context);
    const forChat = result => withholdForeignRecords(commandConfig, result, {
      ownVault, agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir, commandCtx: context.commandCtx,
      records: context.records ?? [], ownerDirect: isOwnerDirect,
    });

    if (command === "help") return commandResult(obsidianCommandHelp(replyLocale));
    if (command === "doctor") return doctorReply(forChat(await runVaultDoctorAsync(commandConfig, { agentId, workspaceKey, mutationPolicy: plan.mutationPolicy, workspaceDir: resolvedWorkspaceDir, commandCtx: context.commandCtx,
      findRemovedMemories: context.findRemovedMemories, findWithheldMemories: context.findWithheldMemories, logger: context.logger })));
    if (command === "init" && sub === "workspaces") {
      assertMutationAllowed(plan.mutationPolicy, "vault_write");
      const dryRun = plan.mutationPolicy.dryRun;
      const verbose = plan.options.verbose === true;
      const workspaces = selectCommandWorkspaces(rawConfig, commandPlan, { ...context, workspaceDir: resolvedWorkspaceDir });
      if (!workspaces.length) return commandResult({ ok: false, reason: "workspace_not_found" });
      const targets = workspaces.map((workspace) => {
        const targetMemoryCtx = {
          agentId: workspace.agentId,
          workspaceIdentity: normalizeWorkspaceTarget(
            workspace.workspaceId,
            "Obsidian init workspace identity",
          ),
        };
        const targetPolicy = deriveTargetMutationPolicy(commandPlan, {
          ...targetMemoryCtx,
          vaultConfirmed: isOwnedVaultConfirmed({
            baseDbPath: commandPlan.mutationPolicy.baseDbPath,
            memoryCtx: targetMemoryCtx,
            vaultPath: workspace.path,
          }),
        });
        assertMutationAllowed(targetPolicy, "vault_write");
        return { workspace, targetPolicy };
      });
      const results = targets.map(({ workspace, targetPolicy }) => {
        const init = initWorkspace(workspace, {
          dryRun,
          allowDotObsidianWrite: rawConfig.allowDotObsidianWrite === true,
          vaultAgents: agentsOfVault(workspace.path),
          mutationPolicy: targetPolicy,
        });
        if (init.ok === false) return { ok: false, reason: init.reason, path: init.path };
        return {
          workspaceId: workspace.workspaceId,
          agentId: workspace.agentId,
          label: workspace.label,
          path: workspace.path,
          actions: init.actions,
        };
      });
      const conflict = results.find(result => result.ok === false);
      if (conflict) return commandResult(conflict);
      return commandResult({
        ok: true,
        dryRun,
        verbose,
        workspaces: results.length,
        results: verbose ? results : results.map((result) => ({
          workspaceId: result.workspaceId,
          path: result.path,
          actions: result.actions.length,
        })),
      });
    }
    if (command === "discover" && sub === "workspaces") {
      const write = plan.options.write === true;
      const dryRun = !write || plan.mutationPolicy.dryRun;
      const verbose = plan.options.verbose === true;
      const backupDir = plan.options.backupDir || plan.options.backup || "";
      const discovery = discoverLocalObsidianWorkspaceCandidates(rawConfig, {
        dryRun,
        openclawConfig: context.openclawConfig,
        openclawHome: context.openclawHome,
        neoRoot: context.neoRoot,
      });
      const summary = {
        ok: discovery.ok,
        ...(discovery.conflicts ? { reason: discovery.reason, conflicts: discovery.conflicts.map(c => ({
          workspaceId: c.workspaceId, path: c.path,
        })) } : {}),
        dryRun,
        writeRequested: write,
        candidates: discovery.candidates.length,
        existing: discovery.existing.length,
        wouldAdd: discovery.wouldAdd.length,
        orphanLegacyKeys: discovery.orphanLegacyKeys,
        results: verbose ? discovery.candidates : discovery.candidates.map((candidate) => ({
          workspaceId: candidate.workspaceId,
          path: candidate.path,
          existing: candidate.existing,
          confidence: candidate.confidence,
          sources: candidate.sources,
        })),
      };
      if (!write || !discovery.ok) return commandResult(summary);
      assertMutationAllowed(plan.mutationPolicy, "config_write");
      if (!context.configPath) {
        return commandResult({ ...summary, ok: false, error: "OpenClaw config path unavailable; pass configPath in command context" });
      }
      const written = writeDiscoveredObsidianWorkspaces(context.configPath, discovery.candidates, {
        backupDir,
        dryRun,
        mutationPolicy: plan.mutationPolicy,
      });
      return commandResult({ ...summary, ok: written.ok, write: written });
    }
    if (command === "morning-review") {
      const { morningButtons } = replyLocale;
      const result = await runMorningReview(commandConfig, {
        triggeredBy,
        now: context.now,
        logger: context.logger, morningButtons,
        agentId,
        workspaceKey,
        workspaceDir: resolvedWorkspaceDir,
        proposals: context.proposals,
        mutationPolicy: plan.mutationPolicy,
        memoryStore: context.memoryStore,
        knowledgeUpdate: context.knowledgeUpdate,
      });
      if (!result.ok && result.status !== "prepared") return failure(commandResult(result));
      const summary = reviewBundleSummary(result, "PLUR1BUS Morning Review", replyLocale);
      const reply = reviewReply(commandResult(summary), result.error);
      if (morningButtons && context.pushMorning && result.written && !result.displayFailed && result.error !== "auto_apply_failed") {
        try {
          const loaded = loadBundleRecord(commandConfig, result.bundle.bundleId, { mutationPolicy: plan.mutationPolicy });
          const offer = morningOffer(loaded, replyLocale, result.backlog);
          if (offer && await context.pushMorning(memoryCtx, offer.text, offer.morning, replyLocale.lang)) {
            reply.text = "NO_REPLY";
          }
        } catch {
          context.logger?.warn?.(`plur1bus review[${agentId}]: morning delivery failed`);
        }
      }
      return reply;
    }
    if (command === "evening-review" || command === "evening-deep-review") {
      const result = runEveningDeepReview(commandConfig, {
        agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir, now: context.now, records: context.records,
        items: context.items, mutationPolicy: plan.mutationPolicy, reportAgent: reportAgent(),
      });
      if (result.error) return failure(commandResult({ ok: false, error: result.error }));
      const { failed, ...counts } = eveningOutcome(result);
      const refused = counts.records + counts.dashboards;
      if (failed || refused) {
        context.logger?.warn?.(`plur1bus review[${agentId}]: evening ${failed ? "failed" : "left files unchanged"} `
          + Object.entries(counts).map(([key, count]) => `${key}=${count}`).join(" ") + "; see /plur1bus obsidian doctor");
      }
      const answer = text => failed ? failure(commandResult(text), "evening_write_failed") : reviewReply(commandResult(text));
      // A scheduled run only speaks up when the user has something to decide.
      if (context.scheduledReview) return answer(result.decisions ? rtCount("review.eveningDecisions", result.decisions, replyLocale) : "NO_REPLY");
      const workspaceStatus = failed ? undefined
        : collectReviewWorkspaceStatus(resolvedWorkspaceDir, { now: new Date(result.createdAt), timeZone: replyLocale.timeZone });
      return answer([
        ...(failed ? [rt("review.eveningFailure", replyLocale)] : []),
        ...(refused ? [rt("review.eveningConflictFiles", replyLocale)] : []),
        eveningReviewSummary({ ...result, ok: !failed }, { ...replyLocale, workspaceStatus }),
      ].join("\n"));
    }
    if (command === "records" && sub === "rebuild") {
      const records = context.records || defaultLivingDashboardRecords(agentId, workspaceKey, context);
      const written = writeRecords(commandConfig, records, { agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir, now: context.now, mutationPolicy: plan.mutationPolicy });
      return writeReportReply(commandConfig, plan.mutationPolicy, { ok: written.every(result => result.ok), written });
    }
    if (command === "dashboards" && sub === "build") return commandResult(generateDashboards(commandConfig, { renewTimestamp: true, agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir, now: context.now, records: context.records || defaultLivingDashboardRecords(agentId, workspaceKey, context), mutationPolicy: plan.mutationPolicy }));
    if (command === "bases" && sub === "build") return commandResult(generateBases(commandConfig, { agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir, mutationPolicy: plan.mutationPolicy }));
    if (command === "dataview" && sub === "build") return commandResult(generateDashboards({ ...commandConfig, optionalIntegrations: { ...(commandConfig.optionalIntegrations || {}), dataview: true } }, { renewTimestamp: true, agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir, now: context.now, records: context.records || defaultLivingDashboardRecords(agentId, workspaceKey, context), mutationPolicy: plan.mutationPolicy }));
    if (command === "tasks" && sub === "build") return commandResult(generateTaskSuggestions(commandConfig, context.tasks || [], { agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir, mutationPolicy: plan.mutationPolicy }));
    if (command === "weekly") {
      if (cfg.weekly.enabled === false) {
        return commandResult({ ok: false, applied: false, skipped: "weekly disabled", reason: "weekly_disabled" });
      }
      if (sub === "build") return commandResult(buildWeeklySynthesis(commandConfig, { agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir, now: context.now, records: context.records || defaultLivingDashboardRecords(agentId, workspaceKey, context), mutationPolicy: plan.mutationPolicy }));
      return commandResult(reviewBundleSummary(await prepareReviewBundle(commandConfig, {
        triggeredBy,
        morningButtons: replyLocale.morningButtons,
        agentId,
        workspaceKey,
        workspaceDir: resolvedWorkspaceDir,
        now: context.now,
        reviewProfiles: ["maintenance", "project_manager"],
        mutationPolicy: plan.mutationPolicy,
      }), "PLUR1BUS Weekly Review", replyLocale));
    }
    if (command === "conflicts") {
      if (sub === "build") return writeReportReply(commandConfig, plan.mutationPolicy, forChat(generateLivingConflictReport(commandConfig, { agentId, workspaceKey, now: context.now, records: context.records || defaultLivingDashboardRecords(agentId, workspaceKey, context), mutationPolicy: plan.mutationPolicy })));
      return commandResult(generateConflictReport(commandConfig, { agentId, workspaceKey, now: context.now, mutationPolicy: plan.mutationPolicy, reportAgent: reportAgent() }));
    }
    if (command === "project-hub") {
      const topic = plan.operands.filter(Boolean).join(" ").trim();
      if (!topic) return commandResult(t("command.usage", { ...replyLocale, vars: { command: "/plur1bus obsidian project-hub <topic>" } }));
      if (plan.options.refresh === true) return commandResult(buildProjectHub(commandConfig, topic, { agentId, workspaceKey, now: context.now, records: context.records || [], mutationPolicy: plan.mutationPolicy }));
      return commandResult(generateProjectHub(commandConfig, topic, { agentId, workspaceKey, mutationPolicy: plan.mutationPolicy }));
    }
    if (command === "memory" && sub === "explain") {
      const id = plan.operands.join(" ").trim();
      if (!id) return commandResult(t("command.usage", { ...replyLocale, vars: { command: "/plur1bus obsidian memory explain <id>" } }));
      const record = typeof context.findRecord === "function" ? context.findRecord(id) : null;
      if (plan.options.deep === true) return writeReportReply(commandConfig, plan.mutationPolicy, forChat(buildMemoryExplanation(commandConfig, id, { agentId, workspaceKey, now: context.now, deep: true, findRecord: context.findRecord, records: context.records || [], mutationPolicy: plan.mutationPolicy })));
      return commandResult(writeMemoryExplanation(commandConfig, id, record, { agentId, workspaceKey, mutationPolicy: plan.mutationPolicy }));
    }
    if (command === "maintenance" && sub === "deep") return analysisReply(forChat(runLivingMaintenanceDeep(commandConfig, { agentId, workspaceKey, now: context.now, records: context.records || defaultLivingDashboardRecords(agentId, workspaceKey, context), mutationPolicy: plan.mutationPolicy })));
    if (command === "adversarial" && sub === "deep") {
      const reviewItems = [];
      reviewInventory(plan.mutationPolicy, resolveObsidianBridgePaths(commandConfig).vaultPath, { reviewItems });
      const result = runAdversarialDeep(reviewItems, { agentId, workspaceKey, evidenceScoring: cfg.adversarialDeep.evidenceScoring });
      // Keep note bodies and approval payloads out of the command response.
      return deepReviewPage(result, plan.operands);
    }
    if (command === "semantic-conflicts" && sub === "build") return commandResult(forChat(buildSemanticConflictGraph(commandConfig, { agentId, workspaceKey, now: context.now, records: context.records || [], mutationPolicy: plan.mutationPolicy })));
    if (command === "duplicates" && sub === "scan") return analysisReply(forChat(scanSemanticDuplicates(commandConfig, { agentId, workspaceKey, now: context.now, records: context.records || [], mutationPolicy: plan.mutationPolicy })));
    if (command === "provenance" && sub === "build") return commandResult(forChat(buildProvenanceGraph(commandConfig, { agentId, workspaceKey, now: context.now, records: context.records || [], mutationPolicy: plan.mutationPolicy })));
    if (command === "impact" && sub === "analyze") return writeReportReply(commandConfig, plan.mutationPolicy, forChat(analyzeImpact(commandConfig, plan.operands.join(" ").trim() || "all", { agentId, workspaceKey, now: context.now, records: context.records || [], mutationPolicy: plan.mutationPolicy })));
    const unreadable = new Set();
    if (command === "links" && sub === "suggest") {
      const result = forChat(generateLinkSuggestions(commandConfig, {
        unreadable,
        agentId,
        workspaceKey,
        workspaceDir: resolvedWorkspaceDir,
        commandCtx: context.commandCtx,
        records: buildRecordIndex(commandConfig, {
          agentId,
          workspaceKey,
          workspaceDir: resolvedWorkspaceDir,
          commandCtx: context.commandCtx,
          records: context.records || [],
          collections: DEEP_ANALYSIS_RECORD_COLLECTIONS,
          deepReviewInput: true,
          unreadable,
        }).records,
        mutationPolicy: plan.mutationPolicy,
      }));
      const { originGate } = context;
      if (!originGate) return writeReportReply(commandConfig, plan.mutationPolicy, result);
      // The notes stay complete, only the chat quotes less. A text without a live record has no proved origin.
      const live = new Map((context.records || []).map(record => [record.id, record]));
      const suggestions = result.suggestions.filter(({ target, text }) =>
        originGate.admits(neoContextEntry(live.get(target) ?? { id: target, statement: text })));
      const note = withheldNote(originGate.withheld(), replyLocale);
      const reply = writeReportReply(commandConfig, plan.mutationPolicy, { ...result, suggestions });
      return note ? { ...reply, text: reply.text + "\n\n" + note } : reply;
    }
    if (command === "soul" && sub === "patch") {
      if (cfg.soulPatch.enabled === false) {
        return commandResult({ ok: false, applied: false, skipped: "soulPatch disabled", reason: "soul_patch_disabled" });
      }
      const soulPath = context.soulPath || (resolvedWorkspaceDir ? join(resolvedWorkspaceDir, "SOUL.md") : "");
      if (!soulPath) return commandResult({ ok: false, error: "SOUL.md path unavailable" });
      return commandResult(patchSoulMd(soulPath, {
        version: OBSIDIAN_CONTROL_ROOM_VERSION,
        force: plan.options.forceSoul === true || rawConfig.soulPatch?.force === true,
        migrateLegacy: plan.options.migrateSoulMemoryRules === true || rawConfig.soulPatch?.migrateLegacy === true,
        dryRun: plan.mutationPolicy.dryRun,
        createIfMissing: rawConfig.soulPatch?.createIfMissing !== false,
        backup: rawConfig.soulPatch?.backup !== false,
        mutationPolicy: plan.mutationPolicy,
      }));
    }
    if (command === "rotate") {
      const rotatePaths = resolveObsidianBridgePaths(commandConfig, {
        agentId,
        workspaceKey,
        workspaceDir: resolvedWorkspaceDir,
        commandCtx: context.commandCtx,
      });
      if (!rotatePaths.ok) return commandResult({ ok: false, error: rotatePaths.error });
      const canonicalRoot = resolveCanonicalReviewRoot(rotatePaths);
      if (!canonicalRoot) {
        return commandResult({ ok: false, error: "review_root_symlink_blocked", conflict: { type: "symlink_blocked" } });
      }
      const parseNonNegativeFinite = (raw) => {
        if (raw === undefined || raw === null || String(raw).trim() === "") return { ok: true, value: null };
        const value = Number(String(raw).trim());
        return Number.isFinite(value) && value >= 0 ? { ok: true, value } : { ok: false, value: null };
      };
      if (plan.operands.length || (sub && (plan.options.apply === true || !/^[1-9]\d*$/.test(sub)))) {
        return commandResult({ ok: false, error: "invalid_page" });
      }
      const dryRun = plan.options.apply !== true;
      const allowDelete = plan.options.allowDelete === true;
      const action = plan.options.delete === true ? "delete" : "move";
      const maxAgeDaysRaw = plan.options.maxAgeDays ?? (rawConfig.deepMaintenance?.archiveAfterDays ?? 30);
      const maxSizeMBRaw = plan.options.maxSizeMb ?? "";
      const parsedAge = parseNonNegativeFinite(maxAgeDaysRaw);
      if (!parsedAge.ok) return commandResult({ ok: false, error: "invalid_max_age_days" });
      const parsedSize = parseNonNegativeFinite(maxSizeMBRaw);
      if (!parsedSize.ok) return commandResult({ ok: false, error: "invalid_max_size_mb" });
      const result = rotateOldArchives(canonicalRoot, {
        reviewReports: true,
        vaultPath: rotatePaths.vaultPath,
        now: context.now,
        dryRun,
        action,
        allowDelete,
        mutationPolicy: plan.mutationPolicy,
        maxAgeDays: parsedAge.value,
        maxSizeMB: parsedSize.value,
      });
      return rotationPage(result, Number(sub || 1), parsedAge.value, parsedSize.value);
    }
    if (command === "cron") {
      const printMorning = typeof context.printMorningReviewCronCommand === "function"
        ? context.printMorningReviewCronCommand
        : null;
      const buildJobs = typeof context.buildWorkspaceReviewCronJobs === "function"
        ? context.buildWorkspaceReviewCronJobs
        : null;
      const missingNativeCronBuilder = () => commandResult({
        ok: false,
        installed: false,
        reason: "No native OpenClaw cron builder is available in this runtime.",
      });
      const target = {
        channel: plan.options.channel || "", to: plan.options.to || "", morningButtons: replyLocale.morningButtons,
      };
      if (sub === "print-workspace-reviews" || sub === "install-workspace-reviews") {
        if (!buildJobs) return missingNativeCronBuilder();
        const cronJobPlan = buildJobs(rawConfig, {
          commandPlan,
          context: resolvedWorkspaceDir ? { ...context, workspaceDir: resolvedWorkspaceDir } : context,
          ...target,
          includeMorning: commandPlan.options.eveningOnly !== true,
          includeEvening: commandPlan.options.morningOnly !== true,
        });
        if (sub === "print-workspace-reviews" || !cronJobPlan.jobs.length) {
          return commandResult({
            ...cronJobPlan,
            ...(sub === "install-workspace-reviews" ? { installed: false } : {}),
            commands: cronJobPlan.jobs.map((job) => job.command),
          });
        }
        if (commandPlan.options.force !== true) {
          return commandResult({
            installed: false,
            reason: "Refusing to install without --force. Review the OpenClaw cron commands first.",
            ...cronJobPlan,
            commands: cronJobPlan.jobs.map((job) => job.command),
          });
        }
        if (typeof context.openclawCronAdd !== "function") {
          return commandResult({
            installed: false,
            reason: "No OpenClaw cron API is available in this runtime; run the printed commands manually.",
            ...cronJobPlan,
            commands: cronJobPlan.jobs.map((job) => job.command),
          });
        }
        const results = [];
        for (const job of cronJobPlan.jobs) {
          assertMutationAllowed(commandPlan.mutationPolicy, "cron_write");
          results.push(await context.openclawCronAdd({ command: job.command, job }));
        }
        return commandResult({ installed: true, ...cronJobPlan, results });
      }
      if (sub === "print-morning-review" || sub === "install-morning-review") {
        if (!printMorning) return missingNativeCronBuilder();
        const cronCommand = printMorning(commandConfig, { agentId, ...target });
        if (sub === "print-morning-review") return commandResult({ command: cronCommand });
        if (plan.options.force !== true) {
          return commandResult({
            installed: false,
            reason: "Refusing to install without --force. Review the OpenClaw cron command first.",
            command: cronCommand,
          });
        }
        if (typeof context.openclawCronAdd !== "function") {
          return commandResult({
            installed: false,
            reason: "No OpenClaw cron API is available in this runtime; run the printed command manually.",
            command: cronCommand,
          });
        }
        assertMutationAllowed(plan.mutationPolicy, "cron_write");
        return commandResult(await context.openclawCronAdd({ command: cronCommand }));
      }
    }
    if (command === "review") {
      const effectiveSub = sub || "show";
      const rawBundleOrSelector = plan.operands[0] || "";
      const rawMaybeSelector = plan.operands[1] || "";
      const optionSelector = normalizeItemSelector(plan.options.items || "");
      const hasExplicitBundle = looksLikeReviewBundleId(rawBundleOrSelector);
      if (plan.options.keepTask && !hasExplicitBundle) throw new Error("review reject <bundle-id> <item-id> --keep-task");
      const positionalSelector = hasExplicitBundle ? rawMaybeSelector : rawBundleOrSelector;
      const selector = normalizeItemSelector(optionSelector || positionalSelector || (effectiveSub === "approve" ? "low-risk" : "all"));
      const { morningButtons } = replyLocale;
      if (effectiveSub === "prepare") return commandResult(reviewBundleSummary(await prepareReviewBundle(commandConfig, {
        triggeredBy,
        now: context.now,
        morningButtons: replyLocale.morningButtons,
        agentId,
        workspaceKey,
        workspaceDir: resolvedWorkspaceDir,
        proposals: context.proposals,
        mutationPolicy: plan.mutationPolicy,
      }), "PLUR1BUS ReviewBundle", replyLocale));
      const vaultPath = resolveObsidianBridgePaths(commandConfig).vaultPath ?? null;
      if (effectiveSub === "backlog") {
        const { backlog } = reviewInventory(plan.mutationPolicy, vaultPath);
        return commandResult(backlogLines(backlog, replyLocale, null, canonicalReviewOperand(rawBundleOrSelector)).join("\n")
          || rt("review.none_pending", replyLocale));
      }
      let inventory = effectiveSub === "show" && !hasExplicitBundle ? reviewInventory(plan.mutationPolicy, vaultPath) : null;
      const bundleId = hasExplicitBundle ? canonicalReviewOperand(rawBundleOrSelector)
        : inventory ? inventory.latestBundleId : latestOwnedReviewBundleId({ policy: plan.mutationPolicy, vaultPath });
      if (effectiveSub === "show") {
        if (!bundleId) return commandResult(`${rt("review.noBundle", replyLocale)}\n\n${obsidianCommandHelp(replyLocale)}`);
        const loaded = loadBundleRecord(commandConfig, bundleId, {
          mutationPolicy: plan.mutationPolicy,
          allowLegacyView: true,
        });
        try {
          inventory ??= reviewInventory(plan.mutationPolicy, vaultPath);
        } catch {
          return commandResult(reviewBundleSummary({ ...loaded, explicitBundle: true }, "PLUR1BUS ReviewBundle", replyLocale)
            + "\n" + rt("review.backlogUnavailable", replyLocale));
        }
        return commandResult(reviewBundleSummary({ ...loaded, explicitBundle: hasExplicitBundle, backlog: inventory.backlog }, "PLUR1BUS ReviewBundle", replyLocale));
      }
      if (effectiveSub === "explain") {
        if (!bundleId) return commandResult(`${rt("review.noBundle", replyLocale)}\n\n${obsidianCommandHelp(replyLocale)}`);
        const loaded = loadBundleRecord(commandConfig, bundleId, {
          mutationPolicy: plan.mutationPolicy,
          allowLegacyView: true,
        });
        if (hasExplicitBundle && rawMaybeSelector === "task" && !loaded.legacy) {
          return commandResult(taskDetail(loaded.record, plan.operands[2], Number(plan.operands[3] || 1), replyLocale));
        }
        return commandResult(reviewExplainSummary(loaded, replyLocale, Number(hasExplicitBundle ? rawMaybeSelector : rawBundleOrSelector)));
      }
      if (effectiveSub === "refresh" && hasExplicitBundle) {
        reviewLock = lockReviewBundle(plan.mutationPolicy, bundleId);
        const { record, paths } = loadBundleRecord(commandConfig, bundleId, { mutationPolicy: plan.mutationPolicy });
        const display = planReviewDisplay(paths, record, record, undefined, plan.mutationPolicy);
        const result = writeReviewBundleDisplay(paths, record, display, plan.mutationPolicy);
        return commandResult(rt(result.displayFailed ? "review.displayFailed" : "review.displayUpdated", replyLocale, { bundleId }));
      }
      // Serialize command and button decisions across the async store call.
      if (bundleId && plan.mutationPolicy.allows("review_write")) {
        reviewLock = lockReviewBundle(plan.mutationPolicy, bundleId);
      }
      const reviewOptions = {
        agentId, workspaceKey, workspaceDir: resolvedWorkspaceDir,
        morningButtons, replyLocale, selector,
        auditReview: true,
        // Without a resolved principal the audit still refuses the decision.
        ...(operatorCall && principal
          ? { approvedBy: "operator", approvalSource: "operator_command", sessionPrincipal: principal }
          : { approvedBy: principal }),
        reviewLock: reviewLock?.token, mutationPolicy: plan.mutationPolicy,
        inspectReviewWrite: context.inspectReviewWrite && ((item, keepBoth) => context.inspectReviewWrite(item, plan.mutationPolicy, keepBoth)),
        memoryStore: context.memoryStore, knowledgeUpdate: context.knowledgeUpdate,
      };
      if (context.morningAction) {
        if (!reviewOptions.morningButtons || !reviewLock || effectiveSub !== "quickapply" || bundleId !== context.morningAction.bundleId) return { stale: true };
        return { morningResult: await morningDecision(commandConfig, context.morningAction, reviewOptions, replyLocale) };
      }
      const decisionReply = text => {
        const renewed = reviewLock?.token.renewedTasks;
        if (renewed) {
          text += `\n/plur1bus review show ${bundleId}`;
          for (const item of renewed) text += `\n${inlineText(item.reason)} — /plur1bus review approve ${bundleId} ${item.id}`;
        }
        text += renewalHint(reviewLock?.token, bundleId, replyLocale);
        const conflict = reviewLock?.token.taskConflict;
        if (conflict) {
          text += "\n" + rt("review.taskConflict", replyLocale);
          if (individualReviewId(conflict)) text += `\n/plur1bus review reject ${bundleId} ${conflict} --keep-task`;
        }
        if (reviewLock?.token.displayFailed) text += "\n" + rt("review.displayFailed", replyLocale, { bundleId });
        return commandResult(text);
      };
      if (["approve", "reject", "snooze"].includes(effectiveSub)) {
        if (!bundleId) return commandResult(`${rt("review.noBundle", replyLocale)}\n\n${obsidianCommandHelp(replyLocale)}`);
        const now = effectiveSub === "snooze" ? normalizeNowMs(context.now) : undefined;
        return decisionReply(reviewActionSummary(await updateReviewBundleItems(commandConfig, bundleId, effectiveSub, selector, {
          ...reviewOptions, now, until: plan.options.until || "", keepTask: plan.options.keepTask,
        }), replyLocale, now));
      }
      if (effectiveSub === "apply") {
        if (!bundleId) return commandResult(`${rt("review.noBundle", replyLocale)}\n\n${obsidianCommandHelp(replyLocale)}`);
        return decisionReply(applySummary(await applyApprovedReviewBundle(commandConfig, bundleId, reviewOptions), replyLocale));
      }
      if (effectiveSub === "quickapply") {
        const summary = morningButtons ? result => quickapplySummary(result, replyLocale) : legacyQuickapplySummary;
        if (!bundleId) return commandResult(morningButtons ? summary({}) : "✅ Keine Vorschläge offen — nichts zu tun.");
        const { record } = loadBundleRecord(commandConfig, bundleId, reviewOptions);
        assertPendingReview(record, reviewOptions);
        const requested = selectItems(record.items, selector);
        const reviewIds = new Set(quickProposals(record).filter(i => requested.has(i.id)).map(i => i.id));
        if (!reviewIds.size) {
          const canClose = !morningPending(record).length
            && !record.items.some(item => awaitingApply(item) || item.pendingMemoryId || item.pendingTask);
          if (!morningButtons || hasPendingHygiene(record) || canClose) {
            return decisionReply(summary(await applyApprovedReviewBundle(commandConfig, bundleId, { ...reviewOptions, reviewIds })));
          }
          return commandResult(summary({ ...record, bundleId }));
        }
        const applyResult = await approveAndApply(commandConfig, bundleId, "", {
          ...reviewOptions, reviewIds,
        });
        return decisionReply(summary(applyResult));
      }
    }
    return commandResult(obsidianCommandHelp(replyLocale));
  } catch (err) {
    if (context.morningAction) throw err;
    if (err?.code === "REVIEW_BUNDLE_NOT_FOUND") {
      return failure(commandResult(rt("review.bundleNotFound", replyLocale, { id: err.bundleId })));
    }
    return failure(commandResult({ ok: false, error: redactBridgeCommandError(err, replyLocale) }));
  } finally {
    reviewLock?.release();
  }
}

function redactBridgeCommandError(err, replyLocale) {
  const message = String(err?.message || err || "");
  if (message.startsWith("lock held:") || message.startsWith("registry lock busy:")) {
    return t("obsidian.error.review_busy", replyLocale);
  }
  if (message.startsWith("Memory store failed")) {
    if (message.includes("lock held:") || message.includes("registry lock busy:")) {
      return t("obsidian.error.review_busy", replyLocale);
    }
    if (message.includes("merge pending")) {
      return t("obsidian.error.store_merge_pending", replyLocale);
    }
    return t("obsidian.error.store_failed", replyLocale);
  }
  if (typeof err?.syscall === "string" || typeof err?.path === "string") {
    return describeErrorForLog(err);
  }
  return message;
}

export function cleanupTempFile(path) {
  try {
    if (path && existsSync(path)) unlinkSync(path);
  } catch (_) {}
}
