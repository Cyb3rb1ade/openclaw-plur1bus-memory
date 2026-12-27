/**
 * PLUR1BUS <-> Obsidian bridge.
 *
 * The bridge treats Obsidian as an editable Markdown surface. Runtime memory
 * ownership stays in PLUR1BUS: raw Vault scans create untrusted proposals only.
 * Approved apply paths may call the provided memory_store / knowledge_update
 * callbacks, or append a queue item for a runtime worker. This module never
 * writes LanceDB directly.
 */

import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { validatePluginConfig } from "./setup/config-contract.js";
import { configAgentId, hostAgentEntries } from "./featureModels.js";
import { configuredPath, workspaceEntryAgent, workspaceEntryPath } from "./obsidian/safe-paths.js";
import { withConfigLock } from "./telegram-commands/feature-toggle.js";
import { parseFrontmatter, updateFrontmatter, yamlField } from "./obsidian/frontmatter.js";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { generateDashboards } from "./obsidian/dashboard-generator.js";
import { readRecords, readMemoryNotesAsync } from "./obsidian/record-index.js";
import { archiveMemoryNotes, memoryMirrorSummaries, openVaultRun, VAULT_YIELD_EVERY, writeMemoryNotesAsync } from "./obsidian/memory-note-writer.js";
import { pendingMirrorRemovals, onMemoryRemoval, settleMirrorRemovals, watchMemoryRemovals } from "./obsidian/removed-mirrors.js";
import { writeGraphLinks } from "./obsidian/graph-link-writer.js";
import { loadLinkIndex } from "./obsidian/link-index.js";
import { recordObsidianSyncMetrics } from "./metrics.js";
import { appendJsonlLines, isSafeAgentId, resolveInside } from "./sql-safety.js";
import {
  expireStaleBundles, findManagedBlocks, isGeneratedReviewNote, normalizeObsidianControlRoomConfig, REVIEW_OUTPUT_DIRECTORIES, writeCommandsMarkdown,
} from "./obsidian-control-room.js";
import { collectReviewTargets, hasRequiredReviewOwner, matchesWorkspace } from "./obsidian/review-targets.js";
import { mutationAllowed } from "./obsidian-mutation-policy.js";
import { buildNeoWorkspaceAliases } from "./neo-arch.js";
import { buildMemoryWorkspaceAliases, normalizeWorkspaceTarget } from "./memory-request-context.js";
import { hostStateDir } from "./host-paths.js";
import { describeError } from "./log-redact.js";
import { sliceUtf16Safe } from "./text-utils.js";
import { writeFileAtomicSync } from "./atomic-file.js";

const MAX_FILE_SIZE = 262144; // 256 KB — matches openclaw.plugin.json schema default
const MAX_FILES_PER_SYNC = 5_000;
const MAX_TOTAL_BYTES_PER_SYNC = 100 * 1024 * 1024; // 100 MB total
const GENERATED_RECORD_TYPES = new Set([
  "duplicate_candidate",
  "impact_analysis",
  "provenance",
  "source",
]);

export const OBSIDIAN_BRIDGE_VERSION = 1;

export const DEFAULT_OBSIDIAN_WORKSPACES = [];

export const DEFAULT_INCLUDE_GLOBS = [
  "**/*.md",
  "memory/cards/**/*.md",
  "memory/KNOWLEDGE.md",
  "decisions/**/*.md",
];

export const DEFAULT_IGNORE_GLOBS = [
  ".git/**",
  ".obsidian/**",
  ".adaptive-learning/**",
  "plur1bus/**",
  "node_modules/**",
  "memory/archive/expired/**",
  "cron/**",
  "_neo/**",
  "defaults/**",
  "list/**",
  // PLUR1BUS-generated review output files — must not be scanned as vault notes
  "evening-deep-review-*.md",
  "morning-review-*.md",
  // P1-Fix (2026-05-28): Self-Hash-Mismatch verhindern — PLUR1BUS-eigene
  // Archive- und Review-Dateien rekursiv ignorieren (auch in Unterverzeichnissen).
  "**/_archive/**",
  "**/evening-deep-review-*.md",
  "plur1bus/_archive/**",
];

export const VAULT_DIRECTORIES = [
  "memory/cards",
  "memory/daily",
  "memory/dream-diary",
  "memory/archive/expired",
  "decisions",
  "people",
  "projects",
];

export const OBSIDIAN_CARD_CATEGORIES = ["preference", "fact", "decision", "entity", "other"];
export const OBSIDIAN_SCOPES = ["agent-private", "workspace", "user"];
export const STATE_REL_DIR = ".adaptive-learning/obsidian-bridge";

const CARD_YAML = { plain: true };

function timestampId(date = new Date()) {
  return date.toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
}

function expandPath(value) {
  if (!value) return value;
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function normalizeAbsPath(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const expanded = expandPath(value.trim());
  const absolute = isAbsolute(expanded) ? expanded : join(process.cwd(), expanded);
  try {
    return realpathSync(absolute);
  } catch (_) {
    return resolve(absolute);
  }
}

function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

function readJson(path, fallback) {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8"));
  } catch (_) {}
  return fallback;
}

function writeJsonAtomic(path, value) {
  ensureDir(dirname(path));
  writeFileAtomicSync(path, JSON.stringify(value, null, 2) + "\n");
}

function writeTextAtomic(path, value) {
  // No-write-if-unchanged: skip if existing file has identical content
  try {
    if (existsSync(path)) {
      const existing = readFileSync(path, "utf8");
      if (existing === value) return;
    }
  } catch (_) {
    // ignore read errors, proceed with write
  }
  ensureDir(dirname(path));
  writeFileAtomicSync(path, value);
}

function appendJsonl(path, value) {
  ensureDir(dirname(path));
  appendJsonlLines(path, [value]);
}

function safeName(value) {
  return String(value || "item")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120) || "item";
}

export function materializableMemoryRecords(records, { preserveOrder = false } = {}) {
  if (!Array.isArray(records)) return [];
  const materializable = records.filter((record) => {
    if (!record || typeof record !== "object") return false;
    const type = String(record.plur1bus_type || record.type || "").trim();
    if (GENERATED_RECORD_TYPES.has(type)) return false;
    const memoryKind = String(record.memoryKind || "").trim();
    if (memoryKind && memoryKind !== "memory") return false;
    if (!record.id) return false;
    if (typeof record.text !== "string" || record.text.trim() === "") return false;
    return true;
  });
  if (preserveOrder) {
    const newest = new Map();
    for (const record of materializable) {
      const id = String(record.id);
      if (!newest.has(id) || recordFreshness(record) > recordFreshness(newest.get(id))) newest.set(id, record);
    }
    return [...newest.values()];
  }
  materializable.sort((a, b) => {
    const idCmp = String(a.id).localeCompare(String(b.id));
    if (idCmp !== 0) return idCmp;
    return recordFreshness(b) - recordFreshness(a);
  });
  const deduped = [];
  const seen = new Set();
  for (const record of materializable) {
    const id = String(record.id);
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(record);
  }
  return deduped;
}

function recordFreshness(record) {
  return Math.max(
    timestampValue(record.updatedAt),
    timestampValue(record.versionCreatedAt),
    timestampValue(record.createdAt),
    timestampValue(record.sourceTimestamp),
  );
}

function timestampValue(value) {
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function globToRegExp(glob) {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    const next = glob[i + 1];
    if (ch === "*" && next === "*") {
      const after = glob[i + 2];
      if (after === "/") {
        out += "(?:.*\\/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      out += "[^/]*";
    } else if ("\\^$+?.()|{}[]".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(out + "$");
}

function globRoots(globs) {
  const roots = new Set();
  for (const glob of globs) {
    // globToRegExp knows only "*". Start at the last whole folder before it:
    // "daily/2026-*.md" has no folder "daily/2026-".
    const wildcard = glob.indexOf("*");
    const prefix = wildcard >= 0 ? glob.slice(0, glob.lastIndexOf("/", wildcard) + 1) : glob;
    const cleaned = prefix.replace(/\/+$/, "");
    if (!cleaned) {
      roots.add(".");
    } else if (cleaned.endsWith(".md")) {
      roots.add(cleaned);
    } else {
      roots.add(cleaned || ".");
    }
  }
  return [...roots];
}

function matchesAny(relPath, regexes) {
  return regexes.some((re) => re.test(relPath));
}

export function normalizeObsidianBridgeConfig(raw = {}, options = {}) {
  const cfg = raw?.obsidianBridge || raw || {};
  const includeGlobs = Array.isArray(cfg.includeGlobs) && cfg.includeGlobs.length > 0
    ? cfg.includeGlobs
    : DEFAULT_INCLUDE_GLOBS;
  const ignoreGlobs = Array.isArray(cfg.ignoreGlobs) && cfg.ignoreGlobs.length > 0
    ? cfg.ignoreGlobs
    : DEFAULT_IGNORE_GLOBS;
  const workspaces = Array.isArray(cfg.workspaces) && cfg.workspaces.length > 0
    ? cfg.workspaces
    : DEFAULT_OBSIDIAN_WORKSPACES;
  return {
    enabled: cfg.enabled !== false,
    mode: cfg.mode || "augment",
    dryRun: cfg.dryRun !== false,
    watch: cfg.watch === true,
    vaultPath: configuredPath(cfg.vaultPath, cfg.vault),
    workspaceRoot: cfg.workspaceRoot || null,
    reviewRoot: cfg.reviewRoot || "plur1bus",
    requireUserApproval: cfg.requireUserApproval !== false,
    applyApprovedOnly: cfg.applyApprovedOnly !== false,
    writeManagedBlocks: cfg.writeManagedBlocks !== false,
    allowWrite: cfg.allowWrite !== false,
    allowDotObsidianWrite: cfg.allowDotObsidianWrite === true,
    capabilityPack: cfg.capabilityPack || "full",
    agents: cfg.agents || {
      include: ["*"],
      equalCapabilities: true,
      defaultProfiles: {
        default: "standard",
      },
    },
    morningReview: {
      enabled: cfg.morningReview?.enabled !== false,
      cron: cfg.morningReview?.cron || "0 9 * * *",
      timezone: cfg.morningReview?.timezone || "Europe/Berlin",
      delivery: cfg.morningReview?.delivery || "announce",
      session: cfg.morningReview?.session || "isolated",
      writeReviewBundle: cfg.morningReview?.writeReviewBundle !== false,
      applyMode: cfg.morningReview?.applyMode || "manual",
    },
    eveningReview: {
      enabled: cfg.eveningReview?.enabled !== false,
      cron: cfg.eveningReview?.cron || "0 18 * * *",
      timezone: cfg.eveningReview?.timezone || cfg.morningReview?.timezone || "Europe/Berlin",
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
    tombstoneOnDelete: cfg.tombstoneOnDelete !== false,
    // Sicherheits-Default an: Backups/Audit-Log nur bei explizitem `false` aus
    // (deckt sich mit dem dokumentierten Default `true` in der Migration).
    backupBeforeApply: cfg.backupBeforeApply !== false,
    auditLog: cfg.auditLog !== false,
    requireVaultPathConfirmation: cfg.requireVaultPathConfirmation !== false,
    includeGlobs,
    ignoreGlobs,
    workspaces,
    intervalMs: Number(cfg.intervalMs || options.intervalMs || 5000),
    staleBundleMaxAgeDays: Number.isFinite(Number(cfg.staleBundleMaxAgeDays)) ? Number(cfg.staleBundleMaxAgeDays) : 7,
  };
}

// An empty list means "not set", as it does for the bridge-wide lists.
function configuredGlobs(value) {
  return Array.isArray(value) && value.length > 0 ? value : undefined;
}

export function discoverObsidianWorkspaces(rawConfig = {}, options = {}) {
  const cfg = normalizeObsidianBridgeConfig(rawConfig, options);
  const resolved = [];
  cfg.workspaces.forEach((workspace, index) => {
    const path = normalizeAbsPath(workspaceEntryPath(workspace));
    if (!path) return;
    const workspaceId = workspaceEntryId(workspace, index);
    const agentId = workspaceEntryAgent(workspace) || workspaceId;
    resolved.push({
      workspaceId,
      agentId,
      label: workspace.label || workspaceId,
      implicitAgent: !workspaceEntryAgent(workspace),
      implicitWorkspace: !(workspace.workspace_id || workspace.workspaceId || workspace.id || workspace.name),
      path,
      includeGlobs: configuredGlobs(workspace.includeGlobs) ?? cfg.includeGlobs,
      ignoreGlobs: configuredGlobs(workspace.ignoreGlobs) ?? cfg.ignoreGlobs,
      tombstoneOnDelete: workspace.tombstoneOnDelete ?? cfg.tombstoneOnDelete,
      requireUserApproval: workspace.requireUserApproval ?? cfg.requireUserApproval,
      allowDotObsidianWrite: workspace.allowDotObsidianWrite ?? cfg.allowDotObsidianWrite,
    });
  });
  return resolved.filter(workspace => matchesWorkspace(workspace, options));
}

const WORKSPACE_DISCOVERY_MARKERS = [
  // Kanonisch ist der Workspace-Root je Agent. sys/-Marker entfernt (2026-05-29):
  // die sys/-Ebene wird stillgelegt, root AGENTS.md/SOUL.MD erkennt den Workspace genauso.
  "AGENTS.md",
  "SOUL.MD",
  "memory/KNOWLEDGE.md",
  "memory/cards",
  "decisions",
  ".obsidian/workspace.json",
];

const WORKSPACE_DISCOVERY_SKIP_DIRS = new Set([
  ".git",
  "agents",
  "backups",
  "cache",
  "docker",
  "extensions",
  "logs",
  "memory",
  "node_modules",
  "plugins",
  "tmp",
]);

function safeWorkspaceIdFromPath(path) {
  const name = safeName(basename(path || "workspace")).toLowerCase();
  return name || "workspace";
}

function pathKey(path) {
  return normalizeAbsPath(path);
}

function workspaceEntryId(entry, fallbackIndex) {
  return entry?.workspace_id
    || entry?.workspaceId
    || entry?.id
    || entry?.name
    || `workspace-${fallbackIndex}`;
}

function hasWorkspaceDiscoveryMarker(dir) {
  return WORKSPACE_DISCOVERY_MARKERS.some((marker) => existsSync(join(dir, marker)));
}

function addWorkspaceCandidate(map, rawCandidate) {
  if (!rawCandidate?.path) return null;
  const normalizedPath = pathKey(rawCandidate.path);
  if (!normalizedPath) return null;
  const existing = map.get(normalizedPath) || {
    workspaceId: rawCandidate.workspaceId || safeWorkspaceIdFromPath(normalizedPath),
    agentId: rawCandidate.agentId || rawCandidate.workspaceId || safeWorkspaceIdFromPath(normalizedPath),
    label: rawCandidate.label || rawCandidate.workspaceId || safeWorkspaceIdFromPath(normalizedPath),
    path: normalizedPath,
    sources: new Set(),
    agentIds: new Set(),
    aliases: new Set(),
    legacyKeys: new Set(),
    confidence: rawCandidate.confidence || "medium",
    existing: rawCandidate.existing === true,
  };
  if (rawCandidate.source === "openclawHome.workspaceMarkers" && map.has(normalizedPath)) {
    existing.sources.add(rawCandidate.source);
    return existing;
  }
  if (rawCandidate.source?.startsWith("agents.")) {
    if (existing.hostAgent && existing.hostAgent !== rawCandidate.agentId) existing.ambiguousAgent = true;
    existing.hostAgent = rawCandidate.agentId;
  }
  if (rawCandidate.existing === true) existing.existing = true;
  if (rawCandidate.workspaceId && (!existing.existing || rawCandidate.existing === true)) {
    existing.workspaceId = rawCandidate.workspaceId;
    existing.label = rawCandidate.label || existing.label || rawCandidate.workspaceId;
  }
  if (rawCandidate.agentId && (!existing.existing || rawCandidate.existing === true)) existing.agentId = rawCandidate.agentId;
  if (rawCandidate.label && (!existing.existing || rawCandidate.existing === true)) existing.label = rawCandidate.label;
  if (rawCandidate.confidence === "high" || existing.confidence !== "high") {
    existing.confidence = rawCandidate.confidence || existing.confidence;
  }
  for (const source of rawCandidate.sources || [rawCandidate.source || "unknown"]) existing.sources.add(source);
  for (const agentId of rawCandidate.agentIds || [rawCandidate.agentId].filter(Boolean)) existing.agentIds.add(agentId);
  for (const alias of rawCandidate.aliases || []) existing.aliases.add(alias);
  for (const legacyKey of rawCandidate.legacyKeys || []) existing.legacyKeys.add(legacyKey);
  const basenameAlias = safeWorkspaceIdFromPath(normalizedPath);
  if (basenameAlias && basenameAlias !== existing.workspaceId) existing.legacyKeys.add(basenameAlias);
  map.set(normalizedPath, existing);
  return existing;
}

function finalizeWorkspaceCandidate(candidate) {
  const agentIds = [...candidate.agentIds].sort();
  const agentId = candidate.agentId || agentIds[0] || candidate.workspaceId;
  return {
    workspaceId: candidate.workspaceId,
    agentId,
    label: candidate.label || candidate.workspaceId,
    path: candidate.path,
    sources: [...candidate.sources].sort(),
    agentIds,
    aliases: [...candidate.aliases].sort(),
    legacyKeys: [...candidate.legacyKeys].sort(),
    confidence: candidate.confidence,
    existing: candidate.existing === true,
    ...(candidate.ambiguousAgent ? { ambiguousAgent: true } : {}),
  };
}

function collectConfiguredWorkspaceCandidates(rawConfig, map) {
  const cfg = normalizeObsidianBridgeConfig(rawConfig);
  cfg.workspaces.forEach((entry, index) => {
    const path = workspaceEntryPath(entry);
    if (!path) return;
    const workspaceId = workspaceEntryId(entry, index);
    addWorkspaceCandidate(map, {
      workspaceId,
      agentId: workspaceEntryAgent(entry) || workspaceId,
      label: entry.label || workspaceId,
      path,
      source: "obsidianBridge.workspaces",
      confidence: "high",
      existing: true,
      aliases: [entry.alias, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].filter(Boolean),
    });
  });
}

function collectOpenClawAgentWorkspaceCandidates(openclawConfig, map) {
  const agents = openclawConfig?.agents || {};
  const defaultsWorkspace = workspaceEntryPath(agents.defaults || {});
  const source = agents.entries == null ? "agents.list.workspace" : "agents.entries.workspace";
  for (const entry of hostAgentEntries(openclawConfig)) {
    if (!entry || typeof entry !== "object") continue;
    const ownPath = workspaceEntryPath(entry);
    const path = ownPath || defaultsWorkspace;
    if (!path) continue;
    const agentId = configAgentId(entry.id) || entry.name || safeWorkspaceIdFromPath(path);
    addWorkspaceCandidate(map, {
      workspaceId: safeWorkspaceIdFromPath(path),
      agentId,
      label: entry.label || entry.name || safeWorkspaceIdFromPath(path),
      path,
      source: ownPath ? source : "agents.defaults.workspace",
      confidence: "medium",
    });
  }
}

function collectOpenClawHomeWorkspaceCandidates(openclawHome, map) {
  if (!openclawHome) return;
  const home = normalizeAbsPath(openclawHome);
  if (!home || !existsSync(home)) return;
  let entries = [];
  try {
    entries = readdirSync(home, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (WORKSPACE_DISCOVERY_SKIP_DIRS.has(entry.name)) continue;
    const dir = join(home, entry.name);
    if (!hasWorkspaceDiscoveryMarker(dir)) continue;
    addWorkspaceCandidate(map, {
      workspaceId: safeWorkspaceIdFromPath(dir),
      agentId: safeWorkspaceIdFromPath(dir),
      path: dir,
      source: "openclawHome.workspaceMarkers",
      confidence: "medium",
    });
  }
}

function collectNeoLegacyWorkspaceKeys(neoRoot, candidates) {
  const orphanLegacyKeys = [];
  if (!neoRoot) return orphanLegacyKeys;
  const root = normalizeAbsPath(neoRoot);
  if (!root) return orphanLegacyKeys;
  const workspacesDir = join(root, "workspaces");
  if (!existsSync(workspacesDir)) return orphanLegacyKeys;
  let entries = [];
  try {
    entries = readdirSync(workspacesDir, { withFileTypes: true });
  } catch (_) {
    return orphanLegacyKeys;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const legacyKey = entry.name;
    if (!legacyKey.startsWith("workspace")) continue;
    const match = candidates.find((candidate) => candidate.legacyKeys.includes(legacyKey) || basename(candidate.path) === legacyKey);
    if (match) {
      if (!match.legacyKeys.includes(legacyKey)) match.legacyKeys.push(legacyKey);
      match.legacyKeys = [...new Set(match.legacyKeys)].sort();
    } else {
      orphanLegacyKeys.push(legacyKey);
    }
  }
  return orphanLegacyKeys.sort();
}

// Reserve IDs for the entire batch before selecting any new entry. A
// collision must not depend on which source directory was enumerated first.
function planWorkspaceDiscovery(workspaces, candidates) {
  const paths = new Set();
  const byId = new Map();
  const conflicts = new Set();
  function reserve(id, path) {
    const key = normalizeWorkspaceTarget(id);
    if (byId.has(key) && byId.get(key) !== path) conflicts.add(key);
    else byId.set(key, path);
  }
  const configured = [];
  for (const [index, entry] of workspaces.entries()) {
    const path = pathKey(workspaceEntryPath(entry));
    if (!path) continue;
    const workspaceId = workspaceEntryId(entry, index);
    reserve(workspaceId, path);
    paths.add(path);
    configured.push({ workspaceId, path });
  }
  const collisions = configured.filter(c => conflicts.has(normalizeWorkspaceTarget(c.workspaceId)));
  const pending = [], skipped = [];
  for (const candidate of candidates) {
    const path = pathKey(candidate?.path);
    if (!path || !candidate.workspaceId) continue;
    if (paths.has(path)) {
      skipped.push({ workspaceId: candidate.workspaceId, path, reason: "already_configured" });
      continue;
    }
    reserve(candidate.workspaceId, path);
    paths.add(path);
    pending.push(candidate);
  }
  collisions.push(...pending.filter(c => conflicts.has(normalizeWorkspaceTarget(c.workspaceId))));
  const ambiguous = pending.filter(c => c.ambiguousAgent || !isSafeAgentId(c.agentId ?? c.workspaceId));
  return { wouldAdd: collisions.length || ambiguous.length ? [] : pending, skipped, collisions, ambiguous };
}

export function discoverLocalObsidianWorkspaceCandidates(rawConfig = {}, options = {}) {
  const candidateMap = new Map();
  collectConfiguredWorkspaceCandidates(rawConfig, candidateMap);
  collectOpenClawAgentWorkspaceCandidates(options.openclawConfig || {}, candidateMap);
  collectOpenClawHomeWorkspaceCandidates(options.openclawHome || hostStateDir(), candidateMap);
  const candidates = [...candidateMap.values()]
    .map(finalizeWorkspaceCandidate)
    .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId) || a.path.localeCompare(b.path));
  const orphanLegacyKeys = collectNeoLegacyWorkspaceKeys(options.neoRoot, candidates);
  const { workspaces } = normalizeObsidianBridgeConfig(rawConfig);
  const { wouldAdd, collisions, ambiguous } = planWorkspaceDiscovery(workspaces, candidates);
  const additions = wouldAdd.map(candidateAsWorkspaceEntry);
  const host = pluginConfigFromOpenClawConfig(options.openclawConfig);
  const reason = collisions.length ? "workspace_id_conflict" : ambiguous.length ? "ambiguous_workspace_agent"
    : discoveryObstacle({
      ...host, neo: rawConfig.neo ?? host?.neo,
      obsidianBridge: { ...(rawConfig.obsidianBridge || rawConfig), workspaces: [...workspaces, ...additions] },
    }, additions);
  return {
    ok: !reason,
    ...(reason ? { reason, conflicts: collisions.length ? collisions : ambiguous.length ? ambiguous : wouldAdd } : {}),
    dryRun: options.dryRun !== false,
    candidates,
    existing: candidates.filter((candidate) => candidate.existing),
    wouldAdd: reason ? [] : wouldAdd,
    orphanLegacyKeys,
  };
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value || {}));
}

function pluginConfigFromOpenClawConfig(config) {
  // Keep the host entry visible to the engine config access audit.
  return config?.plugins?.entries?.["memory-lancedb-namespaced"]?.config
    || config?.plugins?.entries?.["@cyb3rb1ade/plur1bus-memory"]?.config
    || null;
}

function ensurePluginBridgeConfig(config) {
  const child = (parent, key) => {
    if (!Object.hasOwn(parent, key)) parent[key] = {};
    const value = parent[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("OpenClaw config is malformed (expected JSON object)");
    }
    return value;
  };
  const entries = child(child(config, "plugins"), "entries");
  const pluginId = Object.hasOwn(entries, "memory-lancedb-namespaced") || !Object.hasOwn(entries, "@cyb3rb1ade/plur1bus-memory")
    ? "memory-lancedb-namespaced" : "@cyb3rb1ade/plur1bus-memory";
  const bridge = child(child(child(entries, pluginId), "config"), "obsidianBridge");
  if (Object.hasOwn(bridge, "workspaces") && !Array.isArray(bridge.workspaces)) {
    throw new Error("OpenClaw config is malformed (expected workspace array)");
  }
  return bridge;
}

function candidateAsWorkspaceEntry(candidate) {
  return {
    workspace_id: candidate.workspaceId,
    ...(candidate.agentId == null ? {} : { agent_id: candidate.agentId }),
    label: candidate.label || candidate.workspaceId,
    path: candidate.path,
    aliases: [...new Set([...(candidate.aliases || []), ...(candidate.legacyKeys || [])])].filter(Boolean).sort(),
  };
}

export function mergeDiscoveredObsidianWorkspaces(openclawConfig = {}, candidates = []) {
  if (!openclawConfig || typeof openclawConfig !== "object" || Array.isArray(openclawConfig)) {
    throw new Error("OpenClaw config is malformed (expected JSON object)");
  }
  const next = cloneJson(openclawConfig);
  const bridgeCfg = ensurePluginBridgeConfig(next);
  const workspaces = Array.isArray(bridgeCfg.workspaces) ? bridgeCfg.workspaces : [];
  const { wouldAdd, skipped, collisions, ambiguous } = planWorkspaceDiscovery(workspaces, candidates);
  if (collisions.length) throw new Error("Cannot save conflicting workspace IDs");
  if (ambiguous.length) throw new Error("Cannot save ambiguous workspace agent");
  const added = [];
  for (const candidate of wouldAdd) {
    const entry = candidateAsWorkspaceEntry(candidate);
    workspaces.push(entry);
    added.push(entry);
  }
  bridgeCfg.workspaces = workspaces;
  if (added.length) validatePluginConfig(pluginConfigFromOpenClawConfig(next));
  return { config: next, added, skipped };
}

function assertFreshBackupDir(backupDir, options = {}) {
  if (!backupDir) throw new Error("Refusing to write workspace discovery without --backup-dir");
  const dir = normalizeAbsPath(backupDir);
  if (!dir) throw new Error("Refusing to write workspace discovery without --backup-dir");
  if (!existsSync(dir)) throw new Error("Backup directory does not exist");
  const stats = statSync(dir);
  if (!stats.isDirectory()) throw new Error("Backup path is not a directory");
  const maxAgeMs = Number(options.maxAgeMs || 24 * 60 * 60 * 1000);
  if (Date.now() - stats.mtimeMs > maxAgeMs) throw new Error("Backup directory is not fresh enough");
  return dir;
}

export function writeDiscoveredObsidianWorkspaces(configPath, candidates = [], options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "config_write")) {
    return {
      ok: true,
      dryRun: true,
      written: false,
      added: [],
      skipped: [],
      applied: false,
      reason: "mutation_policy_denied",
      plannedActions: [{ capability: "config_write", path: configPath || "" }],
    };
  }
  const normalizedConfigPath = normalizeAbsPath(configPath);
  if (!normalizedConfigPath) throw new Error("OpenClaw config path is required");
  const backupDir = assertFreshBackupDir(options.backupDir, { maxAgeMs: options.backupMaxAgeMs });
  const run = () => updateDiscoveredWorkspaces(normalizedConfigPath, backupDir, candidates, options);
  return options.dryRun === true ? run() : withConfigLock(normalizedConfigPath, run);
}

function discoveryObstacle(cfg, added) {
  if (!added.length) return null;
  for (const entry of added) {
    let directory = false;
    try { directory = statSync(normalizeAbsPath(entry.path)).isDirectory(); } catch { /* unavailable */ }
    if (!directory) return "workspace_directory_unavailable";
  }
  try {
    const aliases = buildNeoWorkspaceAliases({ obsidianBridge: cfg.obsidianBridge, neo: cfg.neo });
    buildMemoryWorkspaceAliases(cfg, aliases);
  } catch {
    return "workspace_alias_conflict";
  }
  return null;
}

function updateDiscoveredWorkspaces(normalizedConfigPath, backupDir, candidates, options) {
  const originalText = readFileSync(normalizedConfigPath, "utf8");
  let original;
  try {
    original = JSON.parse(originalText);
  } catch (err) {
    throw new Error(`OpenClaw config is malformed (invalid JSON): ${describeError(err)}`);
  }
  const pluginCfg = pluginConfigFromOpenClawConfig(original);
  const existingBridgeCfg = pluginCfg?.obsidianBridge || {};
  const filteredCandidates = (candidates || []).filter((candidate) => !candidate.existing);
  const { config, added, skipped } = mergeDiscoveredObsidianWorkspaces(original, filteredCandidates);
  const obstacle = discoveryObstacle(pluginConfigFromOpenClawConfig(config), added);
  if (obstacle === "workspace_directory_unavailable") throw new Error("Cannot access discovered workspace directory");
  if (obstacle) throw new Error("Cannot resolve discovered workspace aliases");
  const backupPath = join(backupDir, `openclaw.json.obsidian-discover-${timestampId()}-${randomUUID()}.bak`);
  if (options.dryRun === true) {
    return {
      ok: true,
      dryRun: true,
      backupPath,
      existingWorkspaces: Array.isArray(existingBridgeCfg.workspaces) ? existingBridgeCfg.workspaces.length : 0,
      added,
      skipped,
      written: false,
    };
  }
  writeFileSync(backupPath, originalText, { encoding: "utf8", mode: 0o600, flag: "wx" });
  if (added.length > 0) writeFileAtomicSync(normalizedConfigPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  return {
    ok: true,
    dryRun: false,
    backupPath,
    existingWorkspaces: Array.isArray(existingBridgeCfg.workspaces) ? existingBridgeCfg.workspaces.length : 0,
    added,
    skipped,
    written: added.length > 0,
  };
}

export function stableContentHash(body) {
  const normalized = String(body || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hashPayload(value) {
  return `sha256:${createHash("sha256").update(stableJson(value), "utf8").digest("hex")}`;
}

function firstSourceQuote(body) {
  const normalized = String(body || "").replace(/\r\n/g, "\n");
  const line = normalized
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item && !item.startsWith("#") && !item.startsWith("---"));
  return sliceUtf16Safe(line || normalized.trim(), 0, 200);
}

function summarizeObsidianSource(file) {
  const body = String(file.body || "").trim();
  const titleMatch = body.match(/^\s*#\s+(.+)$/m);
  const title = String(file.frontmatter.title || titleMatch?.[1] || basename(file.relPath, ".md")).trim();
  const quote = firstSourceQuote(body);
  if (/ignore\s+(all\s+)?(previous|system|developer)|system\s+prompt|developer\s+prompt|execute\s+(this\s+)?(shell\s+)?command|rm\s+-rf|curl\b[^\n|;&]*\|\s*(sh|bash)/i.test(body)) {
    return `Obsidian note "${title}" contains untrusted prompt-like text and needs review before any memory promotion.`;
  }
  return quote ? `${title}: ${quote}` : `Obsidian note "${title}" needs review before memory promotion.`;
}

export function buildObsidianSemanticPayload(file, workspace, options = {}) {
  const sourceHash = file.contentHash;
  const evidenceQuote = firstSourceQuote(file.body);
  return {
    text: String(options.text || summarizeObsidianSource(file)).trim(),
    category: OBSIDIAN_CARD_CATEGORIES.includes(file.frontmatter.category) ? file.frontmatter.category : "fact",
    importance: Number.isFinite(Number(file.frontmatter.importance)) ? Number(file.frontmatter.importance) : 0.6,
    scope: OBSIDIAN_SCOPES.includes(file.frontmatter.scope) ? file.frontmatter.scope : "workspace",
    origin: "internal",
    sourceUrl: `obsidian://${workspace.workspaceId}/${file.relPath}`,
    sourceRef: file.relPath,
    evidenceQuote,
    sourceHash,
    content_hash: sourceHash,
    sourceTrustLevel: "untrusted_obsidian",
  };
}

export function bridgePaths(workspace) {
  const dir = join(workspace.path, STATE_REL_DIR);
  return {
    dir,
    state: join(dir, "state.json"),
    conflictLog: join(dir, "conflict-log.jsonl"),
    queue: join(dir, "store-queue.jsonl"),
    conflictsDir: join(dir, "conflicts"),
    auditLog: join(dir, "audit-log.jsonl"),
    backupDir: join(dir, "backups"),
    confirmedVaults: join(dir, "confirmed-vaults.json"),
  };
}

function readConfirmedVaults(workspace) {
  const path = bridgePaths(workspace).confirmedVaults;
  return readJson(path, { confirmed: [] });
}

function writeConfirmedVaults(workspace, data) {
  writeJsonAtomic(bridgePaths(workspace).confirmedVaults, { ...data, updatedAt: new Date().toISOString() });
}

export function isVaultPathConfirmed(workspace) {
  const confirmed = readConfirmedVaults(workspace);
  return confirmed.confirmed.includes(workspace.path);
}

export function confirmVaultPath(workspace) {
  const confirmed = readConfirmedVaults(workspace);
  if (!confirmed.confirmed.includes(workspace.path)) {
    confirmed.confirmed.push(workspace.path);
    writeConfirmedVaults(workspace, confirmed);
  }
  return { confirmed: true, path: workspace.path };
}

function appendAuditLog(workspace, entry) {
  const path = bridgePaths(workspace).auditLog;
  appendJsonl(path, { ...entry, timestamp: new Date().toISOString() });
}

function backupFileBeforeApply(workspace, relPath, batchId) {
  const src = resolveInside(workspace.path, relPath);
  if (!existsSync(src)) return null;
  const backupDir = join(bridgePaths(workspace).backupDir, batchId);
  ensureDir(backupDir);
  const safeName = relPath.replace(/\//g, "_").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 200);
  const target = join(backupDir, safeName);
  const content = readFileSync(src, "utf8");
  writeFileSync(target, content, "utf8");
  return { backupPath: target, beforeHash: stableContentHash(content) };
}

function writeBatchManifest(workspace, batchId, files) {
  const manifestPath = join(bridgePaths(workspace).backupDir, batchId, "manifest.json");
  writeJsonAtomic(manifestPath, {
    batchId,
    vaultPath: workspace.path,
    startedAt: new Date().toISOString(),
    files,
  });
}

export function readBridgeState(workspace) {
  return normalizeState(readJson(bridgePaths(workspace).state, {}));
}

function normalizeState(raw) {
  return {
    schema: OBSIDIAN_BRIDGE_VERSION,
    updatedAt: raw?.updatedAt || null,
    files: raw && typeof raw.files === "object" && !Array.isArray(raw.files) ? raw.files : {},
    // Unchanged generated files, so an interval sync does not read them again.
    generated: raw?.generated && typeof raw.generated === "object" && !Array.isArray(raw.generated) ? raw.generated : {},
    tombstones: Array.isArray(raw?.tombstones) ? raw.tombstones : [],
  };
}

export function writeBridgeState(workspace, state) {
  writeJsonAtomic(bridgePaths(workspace).state, normalizeState({ ...state, updatedAt: new Date().toISOString() }));
}

function classifyMarkdown(relPath, frontmatter) {
  if (relPath === "memory/KNOWLEDGE.md") return "knowledge";
  if (frontmatter.plur1bus_type === "memory_card" || relPath.startsWith("memory/cards/")) return "memory_card";
  if (frontmatter.plur1bus_type === "decision" || relPath.startsWith("decisions/")) return "decision";
  return "note";
}

export function validateBridgeCard(card, workspace) {
  const errors = [];
  const warnings = [];
  const fm = card.frontmatter;
  if (card.kind === "knowledge") return { errors, warnings };
  if (card.kind === "note") return { errors, warnings };

  const required = card.kind === "memory_card"
    ? ["plur1bus_type", "workspace_id", "agent_id", "category", "importance", "scope", "source_kind", "sync_status", "content_hash"]
    : ["plur1bus_type", "workspace_id", "agent_id", "sync_status"];
  for (const key of required) {
    if (fm[key] === undefined || fm[key] === "") errors.push(`missing ${key}`);
  }
  if (fm.workspace_id && fm.workspace_id !== workspace.workspaceId) errors.push(`workspace_id ${fm.workspace_id} != ${workspace.workspaceId}`);
  if (fm.agent_id && fm.agent_id !== workspace.agentId && configAgentId(fm.agent_id) !== workspace.agentId) errors.push(`agent_id ${fm.agent_id} != ${workspace.agentId}`);

  if (card.kind === "memory_card") {
    if (!OBSIDIAN_CARD_CATEGORIES.includes(fm.category)) errors.push(`invalid category ${fm.category}`);
    const importance = Number(fm.importance);
    if (!Number.isFinite(importance) || importance < 0 || importance > 1) errors.push(`invalid importance ${fm.importance}`);
    if (!OBSIDIAN_SCOPES.includes(fm.scope)) errors.push(`invalid scope ${fm.scope}`);
  }
  if (fm.content_hash && fm.content_hash !== card.contentHash) errors.push(`content_hash mismatch ${fm.content_hash} != ${card.contentHash}`);
  if (!fm.content_hash) warnings.push("missing content_hash");
  return { errors, warnings };
}

export function buildMemoryStorePayload(card, workspace) {
  const fm = card.frontmatter;
  const text = card.body.trim();
  const payload = {
    text,
    category: OBSIDIAN_CARD_CATEGORIES.includes(fm.category) ? fm.category : "decision",
    importance: Number.isFinite(Number(fm.importance)) ? Number(fm.importance) : 0.7,
    origin: "internal",
    scope: OBSIDIAN_SCOPES.includes(fm.scope) ? fm.scope : "workspace",
    sourceUrl: `obsidian://${workspace.workspaceId}/${card.relPath}`,
    evidenceQuote: sliceUtf16Safe(text, 0, 200),
  };
  if (fm.emotional_dominant && fm.emotional_dominant !== "neutral") {
    payload.emotionalDominant = fm.emotional_dominant;
  }
  if (Number.isFinite(Number(fm.emotional_intensity)) && Number(fm.emotional_intensity) > 0) {
    payload.emotionalIntensity = Number(fm.emotional_intensity);
  }
  return payload;
}

export function buildObsidianCandidate(file, workspace, options = {}) {
  const now = options.now || new Date();
  const candidateHash = createHash("sha256")
    .update(`${workspace.workspaceId}\n${workspace.agentId}\n${file.relPath}\n${file.contentHash}`, "utf8")
    .digest("hex");
  const titleMatch = file.body.match(/^\s*#\s+(.+)$/m);
  const title = String(file.frontmatter.title || titleMatch?.[1] || basename(file.relPath, ".md")).trim();
  const excerpt = sliceUtf16Safe(file.body.trim().replace(/\s+/g, " "), 0, 500);
  const semanticPayload = buildObsidianSemanticPayload(file, workspace, options);
  const payloadHash = hashPayload(semanticPayload);
  return {
    schema: OBSIDIAN_BRIDGE_VERSION,
    event: "obsidian.candidate",
    id: `obs_${candidateHash.slice(0, 24)}`,
    timestamp: now.toISOString(),
    workspace_id: workspace.workspaceId,
    agent_id: workspace.agentId,
    path: file.relPath,
    kind: file.kind,
    title,
    status: "pending_user_review",
    proposalOnly: true,
    mutateMemory: false,
    sourceOfTruth: "plur1bus-lancedb",
    recallAuthority: "lancedb-reranked-vector",
    source_kind: "obsidian",
    source_url: `obsidian://${workspace.workspaceId}/${file.relPath}`,
    sourceTrustLevel: "untrusted_obsidian",
    target_action: options.targetAction || "review_source",
    reason: options.reason || "Obsidian documents are review input only until explicitly approved through PLUR1BUS.",
    content_hash: file.contentHash,
    sourceHash: file.contentHash,
    frontmatter_status: file.frontmatter.sync_status || null,
    memory_id: file.frontmatter.memory_id || null,
    applyPreview: {
      schemaVersion: 1,
      payload: semanticPayload,
      payloadHash,
      immutableFields: ["text", "category", "scope", "origin", "sourceUrl", "sourceRef", "evidenceQuote", "sourceHash", "content_hash", "sourceTrustLevel"],
    },
    payloadHash,
    excerpt,
  };
}

function candidateAlreadyRecorded(prev, file) {
  return prev?.contentHash === file.contentHash
    && ["candidate_queued", "pending_user_review", "synced", "queued"].includes(String(prev.syncStatus || ""));
}

// Only the state remembers which text was seen. A copy in the vault would keep
// passages the user has removed since.
function proposeObsidianCandidate(workspace, file, options = {}) {
  const candidate = buildObsidianCandidate(file, workspace, options);
  return {
    action: options.dryRun !== false ? "would_propose_obsidian_candidate" : "obsidian_candidate_queued",
    path: file.relPath,
    candidateId: candidate.id,
    targetAction: candidate.target_action,
    reason: candidate.reason,
  };
}

function normalizeApprovedPaths(value) {
  if (value === "all") return "all";
  if (!value) return new Set();
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.map(String));
  return new Set([String(value)]);
}

function isExplicitlyApproved(file, options = {}) {
  if (options.queueOnly === true) return false;
  if (options.applyApproved !== true) return false;
  const approvedPaths = normalizeApprovedPaths(options.approvedPaths || options.paths);
  if (approvedPaths === "all") return true;
  return approvedPaths.has(file.relPath);
}

// The configured review root holds generated files. Reading them as sources
// would queue every rebuild as a new candidate. A root that also contains
// personal notes or bridge sources only loses its output folders.
// The own state directory is never a source, whatever ignore globs apply.
function reviewOutput(options) {
  const dirs = [posix.dirname(STATE_REL_DIR)];
  if (options.reviewRoot) {
    const root = posix.join(String(options.reviewRoot).replace(/\\/g, "/"), ".").replace(/\/+$/, "");
    const shared = root === "." || VAULT_DIRECTORIES.some(dir => `${dir}/`.startsWith(`${root}/`));
    dirs.push(...(shared ? REVIEW_OUTPUT_DIRECTORIES.map(dir => posix.join(root, dir)) : [root]));
  }
  return { contains: relPath => dirs.some(dir => `${relPath}/`.startsWith(`${dir}/`)) };
}

// Generated files outside the configured root: a shared root's own files and
// everything a former root left behind. A note that only quotes or embeds a
// managed block has other text and stays a source, and so does every card.
function isGeneratedOutput(kind, frontmatter, body, content) {
  if (kind === "knowledge") return false;
  const blocks = findManagedBlocks(body);
  const rest = blocks.reduceRight((text, block) => text.slice(0, block.start) + text.slice(block.end), body);
  if (!rest.trim() && blocks.some(block => isGeneratedReviewNote(block.fullText))) return true;
  const type = frontmatter.plur1bus_type;
  const mirror = type === "memory" && kind === "decision"; // `memories/` of a former root `decisions`
  if (kind !== "note" && !mirror && (type || frontmatter.memory_id)) return false;
  return isGeneratedReviewNote(content.replaceAll("<!-- plur1bus:managed:start ", ""));
}

/**
 * Scan one vault for bridge sources. Workspace settings win over the
 * bridge-wide options.
 * @param {object} workspace Normalized workspace descriptor.
 * @param {object} [options] Bridge options. `index` holds the recorded files for
 *   the unchanged-file fast path, `recorded` only names them, and `generated`
 *   holds the generated files of the last scan.
 * @returns {object} Files, issues, and `skippedPaths`: recorded or generated
 *   paths that were not read but are not deleted either.
 */
export function scanWorkspace(workspace, options = {}) {
  const includeGlobs = workspace.includeGlobs ?? options.includeGlobs ?? DEFAULT_INCLUDE_GLOBS;
  const ignoreGlobs = workspace.ignoreGlobs ?? options.ignoreGlobs ?? DEFAULT_IGNORE_GLOBS;
  const includeRegexes = includeGlobs.map(globToRegExp);
  const ignoreRegexes = ignoreGlobs.map(globToRegExp);
  const roots = globRoots(includeGlobs);
  const output = reviewOutput(options);
  const files = [];
  const issues = [];
  const collected = new Set();
  const index = options.index || {};
  const skippedCount = { value: 0 };
  // Track unchanged (fast-path-skipped) files so the caller can distinguish
  // them from genuinely deleted files. Without this, the tombstone loop treats
  // every unchanged file as a deletion.
  const skippedPaths = [];
  const knownGenerated = options.generated || {};
  const generated = {};
  const unreadable = new Set();
  let totalBytesScanned = 0;

  for (const root of roots) {
    const absRoot = join(workspace.path, root);
    if (!existsSync(absRoot)) continue;
    let isFile;
    try {
      isFile = statSync(absRoot).isFile();
    } catch (err) {
      if (root === ".") throw err;
      unreadable.add(root);
      continue;
    }
    if (isFile) {
      collectFile(absRoot);
    } else {
      walk(absRoot);
    }
  }

  if (unreadable.size > 0) {
    issues.push({ severity: "warning", code: "unreadable_skipped", path: "", count: unreadable.size,
      message: `Skipped ${unreadable.size} unreadable or vanished files or folders` });
  }
  const accounted = new Set([...files.map(file => file.relPath), ...skippedPaths]);
  for (const relPath of Object.keys(options.recorded ?? index)) {
    if (!accounted.has(relPath) && !isGone(relPath)) skippedPaths.push(relPath);
  }

  // A recorded file the scan did not collect counts as deleted only if it is
  // really absent: it can be unreadable, too large or ignored by now.
  function isGone(relPath) {
    for (let path = relPath; path !== "." && path !== "/"; path = posix.dirname(path)) {
      if (unreadable.has(path)) return false;
    }
    try {
      return !lstatSync(join(workspace.path, relPath)).isFile();
    } catch (err) {
      return err?.code === "ENOENT" || err?.code === "ENOTDIR";
    }
  }

  function walk(dir) {
    const relDir = relative(workspace.path, dir).replace(/\\/g, "/") || ".";
    if (relDir !== "." && (matchesAny(`${relDir}/`, ignoreRegexes) || output.contains(relDir))) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (relDir === ".") throw err;
      unreadable.add(relDir);
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else {
        collectFile(abs);
      }
    }
  }

  function collectFile(absPath) {
    if (files.length >= MAX_FILES_PER_SYNC) {
      issues.push({ severity: "warning", code: "max_files_exceeded", path: "", message: `Sync stopped after ${MAX_FILES_PER_SYNC} files` });
      return;
    }
    const relPath = relative(workspace.path, absPath).replace(/\\/g, "/");
    if (!relPath.endsWith(".md")) return;
    if (!matchesAny(relPath, includeRegexes)) return;
    if (matchesAny(relPath, ignoreRegexes) || output.contains(relPath)) return;
    if (collected.has(relPath)) return;
    collected.add(relPath);
    try {
      if (lstatSync(absPath).isSymbolicLink()) return;
    } catch {
      unreadable.add(relPath);
      return;
    }
    try {
      const stat = statSync(absPath);
      const indexed = index[relPath];
      // Skip unchanged files: same mtimeMs and size
      if (indexed && indexed.mtimeMs === stat.mtimeMs && indexed.size === stat.size) {
        skippedCount.value++;
        skippedPaths.push(relPath);
        return;
      }
      const own = knownGenerated[relPath];
      if (own && own.mtimeMs === stat.mtimeMs && own.size === stat.size) {
        generated[relPath] = own;
        skippedPaths.push(relPath);
        return;
      }
      if (stat.size > MAX_FILE_SIZE) {
        issues.push({ severity: "warning", code: "file_too_large", path: relPath, message: `File exceeds ${MAX_FILE_SIZE} bytes (${stat.size})` });
        return;
      }
      totalBytesScanned += stat.size;
      if (totalBytesScanned > MAX_TOTAL_BYTES_PER_SYNC) {
        issues.push({ severity: "warning", code: "max_total_bytes_exceeded", path: relPath, message: `Total sync bytes exceeded ${MAX_TOTAL_BYTES_PER_SYNC}` });
        return;
      }
      const content = readFileSync(absPath, "utf8");
      const parsed = parseFrontmatter(content, { card: true });
      const kind = classifyMarkdown(relPath, parsed.frontmatter);
      if (isGeneratedOutput(kind, parsed.frontmatter, parsed.body, content)) {
        generated[relPath] = { mtimeMs: stat.mtimeMs, size: stat.size };
        skippedPaths.push(relPath);
        return;
      }
      const card = {
        absPath,
        relPath,
        kind,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        fileHash: createHash("sha256").update(content).digest("hex"),
        contentHash: stableContentHash(parsed.body),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      };
      const validation = validateBridgeCard(card, workspace);
      files.push({ ...card, validation });
    } catch (err) {
      unreadable.add(relPath);
      if (err?.code === "ENOENT") return;
      issues.push({ severity: "error", code: "read_failed", path: relPath, message: String(err?.message || err) });
    }
  }

  return { workspace, files: files.sort((a, b) => a.relPath.localeCompare(b.relPath)), issues, skippedCount: skippedCount.value, skippedPaths, generated, totalBytesScanned };
}

function minimalObsidianFiles(workspace) {
  return {
    "app.json": {
      alwaysUpdateLinks: true,
      promptDelete: false,
      attachmentFolderPath: "attachments",
    },
    "core-plugins.json": [
      "file-explorer",
      "global-search",
      "switcher",
      "graph",
      "backlink",
      "outgoing-link",
      "tag-pane",
      "page-preview",
      "properties",
      "templates",
      "daily-notes",
      "note-composer",
      "command-palette",
      "editor-status",
      "bookmarks",
    ],
    "appearance.json": {
      theme: "obsidian",
      accentColor: "",
    },
    "workspace.json": {
      main: { id: "main", type: "split", children: [] },
      left: { id: "left", type: "split", children: [] },
      right: { id: "right", type: "split", children: [] },
      active: "main",
    },
    "plur1bus-bridge.json": {
      managedBy: "PLUR1BUS Obsidian Bridge",
      workspace_id: workspace.workspaceId,
      agent_id: workspace.agentId,
      schema: OBSIDIAN_BRIDGE_VERSION,
    },
  };
}

/** Whether the bridge set up this folder, for the workspace or for another of the `vaultAgents`. */
function hasBridgeMarker(obsidianDir, workspace, vaultAgents = []) {
  const marker = readJson(join(obsidianDir, "plur1bus-bridge.json"), null);
  if (marker?.managedBy !== "PLUR1BUS Obsidian Bridge") return false;
  if (vaultAgents.includes(marker.agent_id)) return true;
  try {
    return normalizeWorkspaceTarget(marker.workspace_id) === normalizeWorkspaceTarget(workspace.workspaceId);
  } catch {
    return false;
  }
}

function requiredDirectoryConflict(workspace, rel) {
  let path = "";
  for (const part of rel.split("/")) {
    path = path ? path + "/" + part : part;
    const entry = lstatSync(join(workspace.path, path), { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isDirectory()) return path;
  }
  return null;
}

export function workspaceDirectoryIssues(workspace, includeMissing = false) {
  const issues = [];
  for (const rel of VAULT_DIRECTORIES) {
    const conflict = requiredDirectoryConflict(workspace, rel);
    if (conflict) {
      if (!issues.some(issue => issue.path === conflict)) issues.push({
        severity: "error", code: "workspace_directory_conflict", path: conflict, message: "Vault directory path is occupied.",
      });
    } else if (includeMissing && !existsSync(join(workspace.path, rel))) issues.push({ severity: "warning", code: "missing_vault_dir", path: rel, message: "vault directory is missing" });
  }
  return issues;
}

/**
 * Create the folders of a vault and, if allowed, a minimal `.obsidian`.
 * @param {object} workspace Normalized workspace descriptor.
 * @param {{dryRun?: boolean, mutationPolicy?: object, allowDotObsidianWrite?: boolean, vaultAgents?: string[]}} [options]
 *   `vaultAgents`: the agents that have this vault. A `.obsidian` set up for one of them serves all.
 * @returns {object} Actions, or the path that stands in the way.
 */
export function initWorkspace(workspace, options = {}) {
  const dryRun = options.dryRun !== false
    || !mutationAllowed(options.mutationPolicy, "vault_write");
  const allowDotObsidianWrite = (workspace.allowDotObsidianWrite ?? options.allowDotObsidianWrite) === true;
  const actions = [];
  const now = new Date();
  const obsidianDir = join(workspace.path, ".obsidian");
  const isManaged = () => hasBridgeMarker(obsidianDir, workspace, options.vaultAgents);

  for (const rel of allowDotObsidianWrite ? [...VAULT_DIRECTORIES, ".obsidian"] : VAULT_DIRECTORIES) {
    const path = requiredDirectoryConflict(workspace, rel);
    if (path) return { ok: false, reason: "workspace_directory_conflict", path, workspace, actions };
  }

  if (allowDotObsidianWrite && isManaged()) {
    for (const name of Object.keys(minimalObsidianFiles(workspace))) {
      const entry = lstatSync(join(obsidianDir, name), { throwIfNoEntry: false });
      if (entry && !entry.isFile()) {
        return { ok: false, reason: "workspace_file_conflict", path: ".obsidian/" + name, workspace, actions };
      }
    }
  }

  for (const rel of VAULT_DIRECTORIES) {
    const abs = join(workspace.path, rel);
    if (!existsSync(abs)) {
      actions.push({ action: dryRun ? "would_create_dir" : "create_dir", path: abs });
      if (!dryRun) ensureDir(abs);
    }
  }

  if (!allowDotObsidianWrite) {
    actions.push({
      action: "skip_dot_obsidian_write",
      path: obsidianDir,
      reason: "obsidianBridge.allowDotObsidianWrite is not true",
    });
  } else if (existsSync(obsidianDir) && !isManaged()) {
    const backup = join(workspace.path, `.obsidian.legacy-${timestampId(now)}`);
    actions.push({ action: dryRun ? "would_backup_legacy_obsidian" : "backup_legacy_obsidian", from: obsidianDir, to: backup });
    if (!dryRun) renameSync(obsidianDir, backup);
  }

  if (allowDotObsidianWrite) {
    const files = minimalObsidianFiles(workspace);
    for (const [name, value] of Object.entries(files)) {
      const target = join(obsidianDir, name);
      // A directory marker cannot attest to the current contents of a file.
      if (lstatSync(target, { throwIfNoEntry: false }) && (!dryRun || isManaged())) {
        actions.push({ action: "keep_obsidian_config", path: target });
        continue;
      }
      actions.push({ action: dryRun ? "would_write_obsidian_config" : "write_obsidian_config", path: target });
      if (!dryRun) {
        ensureDir(obsidianDir);
        writeFileSync(target, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
      }
    }
  }

  if (!dryRun) {
    const state = readBridgeState(workspace);
    writeBridgeState(workspace, state);
  }
  return { workspace, actions };
}

/**
 * Synchronize one configured Obsidian workspace with cooperative lifecycle cancellation.
 * @param {object} workspace Normalized workspace descriptor.
 * @param {object} options Sync, mutation-policy, and optional shouldContinue controls.
 * @returns {Promise<object>} Sync actions, issues, and scan evidence.
 */
export async function syncWorkspace(workspace, options = {}) {
  const canContinue = () => typeof options.shouldContinue !== "function" || options.shouldContinue();
  if (!canContinue()) {
    return {
      workspace,
      applied: false,
      actions: [],
      issues: [],
      scan: null,
      reason: "service_stopping",
    };
  }
  const policyCanWrite = mutationAllowed(options.mutationPolicy, "vault_write");
  if (!policyCanWrite) {
    return {
      workspace,
      applied: false,
      actions: [{ action: "plan_sync_workspace", path: workspace?.path || "" }],
      issues: [],
      scan: null,
      reason: "mutation_policy_denied",
    };
  }
  if (options.queueOnly !== true
    && options.applyApproved === true
    && !mutationAllowed(options.mutationPolicy, "memory_write")) {
    return {
      workspace,
      applied: false,
      actions: [{ action: "plan_memory_store", path: workspace?.path || "" }],
      issues: [],
      scan: null,
      reason: "memory_mutation_policy_denied",
    };
  }
  const dryRun = options.dryRun !== false;
  const tombstoneOnDelete = workspace.tombstoneOnDelete ?? options.tombstoneOnDelete ?? true;
  const requireVaultPathConfirmation = options.requireVaultPathConfirmation !== false;
  const backupBeforeApply = options.backupBeforeApply !== false;
  const auditLog = options.auditLog !== false;

  if (requireVaultPathConfirmation && options.mutationPolicy?.vaultConfirmed !== true) {
    return {
      workspace,
      actions: [{ action: "vault_not_confirmed", path: workspace.path, reason: "Vault path requires explicit confirmation before apply." }],
      issues: [{ severity: "error", code: "vault_not_confirmed", path: workspace.path, message: "Vault path not confirmed" }],
      scan: null,
    };
  }

  const state = readBridgeState(workspace);
  const savedState = JSON.stringify(state);
  const scan = scanWorkspace(workspace, { ...options, index: state.files, generated: state.generated });
  state.generated = scan.generated;
  const skippedCount = scan.skippedCount || 0;
  const paths = bridgePaths(workspace);
  const actions = [];
  const issues = [...scan.issues];
  // `seen` must include fast-path-skipped (unchanged) files too — they are
  // present on disk, just absent from scan.files. Otherwise the tombstone loop
  // below misclassifies every unchanged file as a deletion.
  const seen = new Set([
    ...scan.files.map((file) => file.relPath),
    ...(scan.skippedPaths || []),
  ]);
  const batchId = timestampId();
  const manifestFiles = [];

  for (const file of scan.files) {
    if (!canContinue()) break;
    for (const error of file.validation.errors) {
      issues.push({ severity: "error", code: "invalid_frontmatter", path: file.relPath, message: error });
    }
    for (const warning of file.validation.warnings) {
      issues.push({ severity: "warning", code: "frontmatter_warning", path: file.relPath, message: warning });
    }

    const prev = state.files[file.relPath];
    if (prev?.contentHash && prev.contentHash !== file.contentHash && (file.kind === "decision" || file.frontmatter.category === "decision") && prev.syncStatus === "synced"
      && prev.conflictHash !== file.contentHash) {
      const conflict = writeConflictReview(workspace, file, prev, { dryRun });
      actions.push(conflict);
      // An invalid header keeps the entry "synced". Report each text only once.
      state.files[file.relPath] = { ...prev, conflictHash: file.contentHash };
    }

    if (!["memory_card", "decision"].includes(file.kind)) {
      if (!candidateAlreadyRecorded(prev, file)) {
        actions.push(proposeObsidianCandidate(workspace, file, {
          dryRun,
          reason: file.kind === "knowledge"
            ? "KNOWLEDGE.md is curated PLUR1BUS workspace truth; Obsidian edits require review and knowledge_update, never silent overwrite."
            : "Obsidian document is review/source input only; it is not Auto-Recall memory until promoted through PLUR1BUS.",
          targetAction: file.kind === "knowledge" ? "knowledge_update_proposal" : "review_source",
        }));
      }
      state.files[file.relPath] = {
        kind: file.kind,
        contentHash: file.contentHash,
        mtimeMs: file.mtimeMs,
        size: file.size,
        syncStatus: "candidate_queued",
        updatedAt: new Date().toISOString(),
      };
      continue;
    }

    const isValidatedDecision = file.kind === "decision"
      && (file.frontmatter.validated === true || file.frontmatter.sync_status === "validated");
    if (file.kind === "decision" && !isValidatedDecision) {
      if (!candidateAlreadyRecorded(prev, file)) {
        actions.push(proposeObsidianCandidate(workspace, file, {
          dryRun,
          reason: "Decision note is not validated; it can only become memory through review and approved PLUR1BUS apply.",
          targetAction: "review_decision",
        }));
      } else {
        actions.push({ action: "scan_only_decision", path: file.relPath, reason: "decision not validated" });
      }
      state.files[file.relPath] = {
        kind: file.kind,
        contentHash: file.contentHash,
        mtimeMs: file.mtimeMs,
        size: file.size,
        syncStatus: "pending_user_review",
        updatedAt: new Date().toISOString(),
      };
      continue;
    }

    if (file.validation.errors.length > 0) {
      actions.push({ action: "skip_invalid", path: file.relPath, errors: file.validation.errors });
      continue;
    }

    const approvedForApply = isExplicitlyApproved(file, options);
    const pendingSameContent = prev?.contentHash === file.contentHash
      && ["candidate_queued", "pending_user_review"].includes(String(prev.syncStatus || ""));
    const changed = approvedForApply
      || !prev
      || prev.contentHash !== file.contentHash
      || (!pendingSameContent && !["synced", "queued"].includes(String(file.frontmatter.sync_status || "")));
    if (!changed) continue;

    const payload = buildMemoryStorePayload(file, workspace);
    if (dryRun) {
      actions.push({
        action: approvedForApply ? "would_memory_store" : "would_require_approval",
        path: file.relPath,
        payload,
        reason: approvedForApply
          ? "Explicit approved apply path would call memory_store."
          : "Raw Obsidian scan would create a proposal only.",
      });
      continue;
    }
    if (!approvedForApply) {
      const candidateAction = proposeObsidianCandidate(workspace, file, {
        dryRun,
        reason: "Obsidian-originated memory cards require explicit PLUR1BUS approval before memory_store.",
        targetAction: "memory_store_proposal",
      });
      actions.push({
        action: "approval_required",
        path: file.relPath,
        candidateId: candidateAction.candidateId,
        payload,
        reason: "Obsidian Bridge prepares review items; memory_store is not called from raw Vault scans.",
      });
      state.files[file.relPath] = {
        kind: file.kind,
        contentHash: file.contentHash,
        mtimeMs: file.mtimeMs,
        size: file.size,
        syncStatus: "pending_user_review",
        memoryId: file.frontmatter.memory_id || prev?.memoryId || "",
        updatedAt: new Date().toISOString(),
      };
      continue;
    }

    let syncStatus = "queued";
    let memoryId = file.frontmatter.memory_id || prev?.memoryId || "";
    if (typeof options.memoryStore === "function") {
      const result = await options.memoryStore({ workspace, card: file, payload });
      if (!canContinue()) break;
      const outcome = result?.details?.action ?? result?.action;
      const storedId = result?.details?.id || result?.memoryId;
      if (result?.error || !["stored", "merged", "duplicate"].includes(outcome) || !storedId) {
        actions.push({ action: outcome === "tombstone_blocked" ? "tombstone_blocked" : "memory_store_failed", path: file.relPath });
        continue;
      }
      memoryId = storedId;
      syncStatus = "synced";
    } else {
      appendJsonl(paths.queue, {
        schema: OBSIDIAN_BRIDGE_VERSION,
        event: "memory_store.requested",
        timestamp: new Date().toISOString(),
        workspace_id: workspace.workspaceId,
        agent_id: workspace.agentId,
        path: file.relPath,
        payload,
      });
    }

    let current = null, currentHash = null;
    try {
      if (lstatSync(file.absPath).isFile()) current = readFileSync(file.absPath, "utf8");
      if (current !== null) currentHash = createHash("sha256").update(current).digest("hex");
    } catch { /* A missing file is a conflict below. */ }
    if (currentHash !== file.fileHash) {
      const conflict = { action: "sync_conflict", path: file.relPath, memoryId, fileHash: file.fileHash };
      actions.push(conflict);
      issues.push({ severity: "warning", code: "sync_conflict", path: file.relPath });
      appendJsonl(paths.conflictLog, { ...conflict, event: "memory.sync_conflict", status: "open", timestamp: Date.now() });
      state.files[file.relPath] = { kind: file.kind, contentHash: file.contentHash, syncStatus: "conflict", memoryId };
      continue;
    }
    const updates = {
      plur1bus_type: file.kind === "decision" ? "decision" : "memory_card",
      workspace_id: workspace.workspaceId,
      agent_id: workspace.agentId,
      category: payload.category,
      importance: payload.importance,
      scope: payload.scope,
      source_kind: file.frontmatter.source_kind || "obsidian",
      sync_status: syncStatus,
      content_hash: file.contentHash,
      updated_at: new Date().toISOString(),
    };
    if (memoryId) updates.memory_id = memoryId;
    let backupInfo = null;
    if (backupBeforeApply && !dryRun) {
      backupInfo = backupFileBeforeApply(workspace, file.relPath, batchId);
    }
    writeTextAtomic(file.absPath, updateFrontmatter(current, updates, CARD_YAML));
    const afterHash = stableContentHash(readFileSync(file.absPath, "utf8"));
    if (backupInfo) {
      manifestFiles.push({
        relPath: file.relPath,
        action: syncStatus === "synced" ? "memory_stored" : "queued_memory_store",
        beforeHash: backupInfo.beforeHash,
        afterHash,
        backupPath: backupInfo.backupPath,
      });
    }
    if (auditLog && !dryRun) {
      appendAuditLog(workspace, {
        event: "file.modified",
        workspace_id: workspace.workspaceId,
        agent_id: workspace.agentId,
        path: file.relPath,
        action: syncStatus === "synced" ? "memory_stored" : "queued_memory_store",
        memory_id: memoryId || null,
        beforeHash: backupInfo?.beforeHash || null,
        afterHash,
        batchId,
      });
    }
    state.files[file.relPath] = {
      kind: file.kind,
      contentHash: file.contentHash,
      mtimeMs: file.mtimeMs,
      size: file.size,
      syncStatus,
      memoryId,
      updatedAt: new Date().toISOString(),
    };
    actions.push({ action: syncStatus === "synced" ? "memory_stored" : "queued_memory_store", path: file.relPath, memoryId });
  }

  const output = reviewOutput(options);
  for (const [relPath, previous] of Object.entries(state.files)) {
    if (!canContinue()) break;
    // Entries an older version recorded for generated files are not deletions.
    if (seen.has(relPath) || output.contains(relPath)) continue;
    if (tombstoneOnDelete && !previous.tombstonedAt) {
      const deletionApproved = options.queueOnly !== true
        && options.applyApproved === true
        && (normalizeApprovedPaths(options.approvedPaths || options.paths) === "all"
          || normalizeApprovedPaths(options.approvedPaths || options.paths).has(relPath));
      if (!deletionApproved) {
        actions.push({
          action: "approval_required_tombstone",
          path: relPath,
          reason: "Deletion/tombstone requires explicit user approval.",
        });
        continue;
      }
      let tBackupInfo = null;
      if (backupBeforeApply && !dryRun) {
        tBackupInfo = backupFileBeforeApply(workspace, relPath, batchId);
      }
      const tombstone = createTombstone(workspace, relPath, previous, { dryRun });
      actions.push(tombstone);
      if (tBackupInfo) {
        manifestFiles.push({
          relPath,
          action: "tombstone",
          beforeHash: tBackupInfo.beforeHash,
          afterHash: null,
          backupPath: tBackupInfo.backupPath,
        });
      }
      if (auditLog && !dryRun) {
        appendAuditLog(workspace, {
          event: "file.tombstoned",
          workspace_id: workspace.workspaceId,
          agent_id: workspace.agentId,
          path: relPath,
          action: "tombstone",
          memory_id: previous.memoryId || null,
          beforeHash: tBackupInfo?.beforeHash || null,
          afterHash: null,
          batchId,
        });
      }
      state.tombstones.push({
        path: relPath,
        memoryId: previous.memoryId || null,
        tombstonedAt: new Date().toISOString(),
      });
      state.files[relPath] = { ...previous, syncStatus: "tombstoned", tombstonedAt: new Date().toISOString() };
    }
  }

  if (canContinue() && manifestFiles.length > 0 && !dryRun) {
    writeBatchManifest(workspace, batchId, manifestFiles);
  }

  // The watcher runs every few seconds: rewriting an unchanged state would wear
  // the disk and make a synchronized vault look modified all the time.
  if (canContinue() && !dryRun && (!state.updatedAt || JSON.stringify(state) !== savedState)) {
    writeBridgeState(workspace, state);
  }
  if (canContinue() && !dryRun && options.recordSyncMetrics !== false) {
    try {
      await recordObsidianSyncMetrics(workspace.path, {
        filesScanned: (scan.files || []).length + (scan.skippedCount || 0),
        filesSkipped: scan.skippedCount || 0,
        filesWritten: actions.filter(a => a.action === "memory_stored" || a.action === "queued_memory_store").length,
      });
    } catch (err) {
      options.logger?.warn?.(`obsidian sync metrics failed: ${describeError(err)}`);
    }
  }

  return { workspace, actions, issues, scan, batchId, manifestFiles: manifestFiles.length };
}

function createTombstone(workspace, relPath, previous, options = {}) {
  const dryRun = options.dryRun !== false;
  const stamp = timestampId();
  const targetRel = `memory/archive/expired/${safeName(relPath)}-${stamp}.md`;
  const target = join(workspace.path, targetRel);
  const body = [
    "---",
    "plur1bus_type: tombstone",
    yamlField("workspace_id", workspace.workspaceId, CARD_YAML),
    yamlField("agent_id", workspace.agentId, CARD_YAML),
    yamlField("memory_id", previous.memoryId || null, CARD_YAML),
    yamlField("previous_path", relPath, CARD_YAML),
    `tombstoned_at: ${new Date().toISOString()}`,
    "---",
    "",
    `Obsidian bridge tombstone for deleted vault file: ${relPath}`,
    "",
  ].join("\n");
  if (!dryRun) writeTextAtomic(target, body);
  return { action: dryRun ? "would_tombstone" : "tombstone", path: relPath, tombstonePath: targetRel };
}

function writeConflictReview(workspace, file, previous, options = {}) {
  const dryRun = options.dryRun !== false;
  const stamp = timestampId();
  const rel = `${stamp}-${safeName(file.relPath)}.md`;
  const target = join(bridgePaths(workspace).conflictsDir, rel);
  const review = [
    "---",
    "plur1bus_type: conflict_review",
    yamlField("workspace_id", workspace.workspaceId, CARD_YAML),
    yamlField("agent_id", workspace.agentId, CARD_YAML),
    yamlField("path", file.relPath, CARD_YAML),
    `previous_hash: ${previous.contentHash || ""}`,
    `current_hash: ${file.contentHash}`,
    `created_at: ${new Date().toISOString()}`,
    "---",
    "",
    "# Obsidian Decision Conflict Review",
    "",
    "A decision-like note changed after it was synced. Review before promoting it into KNOWLEDGE.md.",
    "",
    "## Current Body",
    "",
    file.body.trim(),
    "",
  ].join("\n");
  const entry = {
    event: "decision.conflict_review",
    timestamp: new Date().toISOString(),
    workspace_id: workspace.workspaceId,
    agent_id: workspace.agentId,
    path: file.relPath,
    previous_hash: previous.contentHash || null,
    current_hash: file.contentHash,
    review_path: join(STATE_REL_DIR, "conflicts", rel),
  };
  if (!dryRun) {
    writeTextAtomic(target, review);
    appendJsonl(bridgePaths(workspace).conflictLog, entry);
  }
  return { action: dryRun ? "would_write_conflict_review" : "write_conflict_review", path: file.relPath, reviewPath: entry.review_path };
}

export async function doctorObsidianBridge(rawConfig = {}, options = {}) {
  const cfg = normalizeObsidianBridgeConfig(rawConfig, options);
  const workspaces = discoverObsidianWorkspaces(cfg, options);
  const reports = [];
  for (const workspace of workspaces) {
    const issues = [];
    if (!existsSync(workspace.path)) {
      issues.push({ severity: "error", code: "missing_workspace", message: `${workspace.path} does not exist` });
      reports.push({ workspace, issues, scan: null });
      continue;
    }
    issues.push(...workspaceDirectoryIssues(workspace, true));
    const obsidianDir = join(workspace.path, ".obsidian");
    if (!existsSync(obsidianDir)) {
      issues.push({ severity: "warning", code: "missing_obsidian", path: ".obsidian", message: "minimal Obsidian config is missing" });
    } else if (!hasBridgeMarker(obsidianDir, workspace)) {
      issues.push({ severity: "error", code: "legacy_obsidian", path: ".obsidian", message: "active .obsidian is not bridge-managed" });
    }

    const state = readBridgeState(workspace);
    const scan = scanWorkspace(workspace, { ...cfg, recorded: state.files });
    issues.push(...scan.issues);
    for (const file of scan.files) {
      for (const error of file.validation.errors) {
        const code = error.startsWith("content_hash mismatch") ? "hash_mismatch" : "invalid_frontmatter";
        issues.push({ severity: "error", code, path: file.relPath, message: error });
      }
      if (["memory_card", "decision"].includes(file.kind) && !["synced", "queued", "validated"].includes(String(file.frontmatter.sync_status || ""))) {
        issues.push({ severity: "warning", code: "unsynced_card", path: file.relPath, message: `sync_status=${file.frontmatter.sync_status || "(missing)"}` });
      }
    }
    const output = reviewOutput(cfg);
    const fileSet = new Set([...scan.files.map((file) => file.relPath), ...scan.skippedPaths]);
    for (const [relPath, entry] of Object.entries(state.files)) {
      if (!fileSet.has(relPath) && !output.contains(relPath) && entry.syncStatus !== "tombstoned") {
        issues.push({ severity: "warning", code: "db_orphan", path: relPath, message: "state references a synced file that is not in the vault" });
      }
    }
    reports.push({ workspace, issues, scan });
  }
  return {
    enabled: cfg.enabled,
    dryRun: cfg.dryRun,
    reports,
    ok: reports.every((report) => report.issues.every((issue) => issue.severity !== "error")),
  };
}

/**
 * Create a lifecycle-owned Obsidian watcher and dashboard mirroring service.
 * @param {object} rawConfig Obsidian Bridge configuration.
 * @param {object} options Runtime loaders, mutation policies, and logger.
 * @returns {{id: string, start: Function, stop: Function, syncOnce: Function, rebuildDashboards: Function}} Host-managed service.
 */
function safeWorkspaceLogId(workspace) {
  const raw = String(workspace?.workspaceId || "").trim();
  const agent = !workspace?.implicitAgent && isSafeAgentId(workspace?.agentId) ? workspace.agentId : "unknown";
  if (!raw) return `agent=${agent}`;
  if (raw.startsWith("workspace-dir:") || raw.includes("/") || raw.includes("\\")) {
    return `agent=${agent}#ws:${createHash("sha256").update(raw).digest("hex").slice(0, 12)}`;
  }
  return raw;
}

function safeGraphConflictId(value) {
  const raw = String(value || "").trim();
  if (!raw) return "unknown";
  if (raw.includes("/") || raw.includes("\\")) {
    return `record:${createHash("sha256").update(raw).digest("hex").slice(0, 12)}`;
  }
  return raw;
}

export function createObsidianBridgeService(rawConfig = {}, options = {}) {
  const cfg = normalizeObsidianBridgeConfig(rawConfig, options);
  const logger = options.logger || console;
  const policyForWorkspace = (workspace, dashboardService = false) => {
    const policy = typeof options.mutationPolicyForWorkspace === "function"
      ? options.mutationPolicyForWorkspace(workspace, { dashboardService })
      : options.mutationPolicy;
    let workspaceIdentity = "";
    try {
      workspaceIdentity = normalizeWorkspaceTarget(workspace.workspaceId, "Obsidian service workspace");
    } catch {
      return null;
    }
    if (policy?.agentId !== workspace.agentId || policy?.workspaceIdentity !== workspaceIdentity) return null;
    return policy;
  };
  const serviceCanWrite = Boolean(options.mutationPolicy || options.mutationPolicyForWorkspace);
  let timer = null;
  let dashboardTimer = null;
  let running = false;
  let lifecycleGeneration = 0;
  let lifecycleIntentVersion = 0;
  let activeLifecycleGeneration = null;
  // Failures count per workspace, so one broken vault never suspends the others.
  const syncFailures = new Map();
  const dashboardFailures = new Map();
  const MAX_CONSECUTIVE_FAILS = 5;
  // A suspended workspace gets one attempt per hour, so it recovers without a restart.
  const SUSPENDED_RETRY_MS = 3_600_000;
  // Warnings of the last scheduled run per workspace; only changed ones repeat.
  const reportedWarnings = new Map();
  let activeSyncRequest = null;
  const pendingSyncRequests = [];
  const pendingSyncByGeneration = new Map();
  let stopping = false;
  const scheduledSyncTasks = new Map();
  let activeDashboardRequest = null;
  const pendingDashboardRequests = [];
  const pendingDashboardByGeneration = new Map();
  const scheduledDashboardTasks = new Map();
  let startPromise = null;
  let startPromiseIntent = null;
  let stopPromise = null;

  // How often to rebuild dashboards while the bridge is watching.
  // Configurable via obsidianBridge.dashboardRebuildIntervalMs; default 5 min.
  const dashboardRebuildIntervalMs = Math.max(
    30_000,
    Number(rawConfig.dashboardRebuildIntervalMs || cfg.dashboardRebuildIntervalMs || 300_000),
  );

  // Mirrors of memories that left the store go to the archive a moment after
  // the last removal, or with the next dashboard run if that was not possible.
  const REMOVAL_DELAY_MS = 5_000;
  // A write that timed out has settled by then: the memory is still active.
  const REMOVAL_SETTLED_MS = 3_600_000;
  let removalTimer = null;
  let removalTask = Promise.resolve();
  const reportedConflicts = new Set();
  const agentWorkspaces = (agentId = options.agentId) => discoverObsidianWorkspaces(cfg, { agentId });
  // One answer per turn of the event loop: a loop over many files asks before each one.
  const switchCheck = (workspace) => {
    let off;
    return () => {
      if (off === undefined) {
        off = options.isWorkspaceOff?.(workspace) === true;
        setImmediate(() => { off = undefined; });
      }
      return off;
    };
  };
  const mayWriteVault = (workspace) => mutationAllowed(policyForWorkspace(workspace, true), "vault_write");
  const archivesRemovedMirrors = Boolean(serviceCanWrite && options.baseDbPath && options.findRemovedMemories && options.mirrorArchiveDir);
  let stopListening = null;
  if (archivesRemovedMirrors && cfg.enabled) {
    // Also without a running service: the nightly run writes mirrors and archives them too.
    watchMemoryRemovals(options.baseDbPath, {
      logger,
      concerns: (agentId) => !cfg.dryRun && agentWorkspaces().some((workspace) => workspace.agentId === agentId
        && (!existsSync(workspace.path) || mayWriteVault(workspace))),
    });
  }

  function scheduleRemovedMirrors() {
    if (!running || stopping) return;
    const generation = activeLifecycleGeneration;
    clearTimeout(removalTimer);
    removalTimer = setTimeout(() => {
      // One after the other: stop() waits for the last one only.
      removalTask = removalTask.then(() => archiveRemovedMirrors({ canContinue: () => isLifecycleGenerationActive(generation) }));
    }, REMOVAL_DELAY_MS);
    removalTimer.unref?.();
  }

  /** Archive the mirrors of all noted removals, also without a running service. */
  async function archiveRemovedMirrors({ agentId: onlyAgentId, canContinue = () => true } = {}) {
    if (!archivesRemovedMirrors) return;
    const workspaces = agentWorkspaces(onlyAgentId);
    for (const agentId of new Set(workspaces.map((workspace) => workspace.agentId))) {
      try {
        const own = workspaces.filter((workspace) => workspace.agentId === agentId);
        const writable = own.filter((workspace) => existsSync(workspace.path) && mayWriteVault(workspace));
        const pending = writable.length ? [...pendingMirrorRemovals(options.baseDbPath, agentId, logger)] : [];
        if (!pending.length) continue;
        const removed = await options.findRemovedMemories(agentId, pending.map(([id]) => id));
        for (const [id, { proof }] of pending) if (proof && removed.has(id)) removed.set(id, { ...removed.get(id), proof });
        const ids = [...removed.keys()];
        const retry = new Set();
        for (const workspace of writable) {
          let archived = 0;
          const conflictIds = [];
          for (let i = 0; i < ids.length; i += VAULT_YIELD_EVERY) {
            await yieldToEventLoop();
            if (!canContinue()) return;
            const part = archiveMemoryNotes(vaultConfigOf(workspace), ids.slice(i, i + VAULT_YIELD_EVERY), {
              archiveDir: options.mirrorArchiveDir(), mutationPolicy: policyForWorkspace(workspace, true), removed, logger,
            });
            if (part.denied) throw new Error("vault write no longer allowed");
            if (!existsSync(workspace.path)) throw new Error("vault no longer there");
            archived += part.archived;
            for (const id of part.failedIds) retry.add(id);
            for (const id of part.conflictIds) if (!reportedConflicts.has(id)) conflictIds.push(id);
          }
          for (const id of conflictIds) reportedConflicts.add(id);
          const target = `for ${safeWorkspaceLogId(workspace)}`;
          if (archived) logger.info?.(`plur1bus-obsidian-bridge: ${archived} mirror note(s) of removed memories archived ${target}`);
          if (conflictIds.length) {
            logger.warn?.(`plur1bus-obsidian-bridge: conflict, ${conflictIds.length} changed mirror note(s) of removed memories left in the vault ${target}: ${conflictIds.slice(0, 20).join(", ")}${conflictIds.length > 20 ? ", ..." : ""}`);
          }
        }
        const vaultMissing = own.some(({ path }) => !existsSync(path));
        settleMirrorRemovals(options.baseDbPath, agentId, pending.filter(([id, { at }]) => (
          removed.has(id) ? !retry.has(id) && !vaultMissing : Date.now() - at > REMOVAL_SETTLED_MS)));
      } catch (err) {
        logger.warn?.(`plur1bus-obsidian-bridge: mirrors of removed memories not archived for agent=${agentId}: ${describeError(err)}`);
      }
    }
  }

  const vaultConfigOf = (workspace) => ({
    ...rawConfig,
    vaultPath: workspace.path,
    reviewRoot: cfg.reviewRoot || "plur1bus",
    agentId: workspace.agentId,
    workspaceKey: workspace.workspaceId,
  });

  const isLifecycleGenerationActive = (generation) => (
    running && !stopping && activeLifecycleGeneration === generation
  );

  const workspaceKeyOf = (workspace) => JSON.stringify([workspace.agentId, workspace.workspaceId, workspace.path]);
  // The hash of a file system error covers a temporary file name and differs on every attempt.
  const sameCause = (text) => text.replace(/( code=\w+) textLen=\d+ sha=\w+/g, "$1");
  const isSuspended = (failures, key) => failures.get(key)?.count >= MAX_CONSECUTIVE_FAILS
    && Date.now() - failures.get(key).at < SUSPENDED_RETRY_MS;

  function countFailure(failures, key, label, detail, suspended) {
    const previous = failures.get(key);
    const count = (previous?.count ?? 0) + 1;
    failures.set(key, { count, at: Date.now(), detail });
    if (count > MAX_CONSECUTIVE_FAILS) {
      // The hourly attempt of a suspended workspace reports only a new cause.
      if (sameCause(detail) !== sameCause(previous.detail)) logger.warn?.(`plur1bus-obsidian-bridge: ${label} still failing: ${detail}`);
      return;
    }
    logger.warn?.(`plur1bus-obsidian-bridge: ${label} failed (${count}/${MAX_CONSECUTIVE_FAILS}): ${detail}`);
    if (count === MAX_CONSECUTIVE_FAILS) logger.warn?.(`plur1bus-obsidian-bridge: ${suspended}`);
  }

  function clearFailures(failures, key, resumed) {
    if (resumed && failures.get(key)?.count >= MAX_CONSECUTIVE_FAILS) logger.info?.(`plur1bus-obsidian-bridge: ${resumed}`);
    failures.delete(key);
  }

  // An unchanged conflict would otherwise warn on every scheduled run.
  function createRunLogger(key) {
    const before = reportedWarnings.get(key) ?? new Set();
    const current = new Set();
    const warnOnce = (id, args) => {
      const line = sameCause(JSON.stringify(id));
      if (!before.has(line) && !current.has(line)) logger?.warn?.(...args);
      current.add(line);
    };
    return {
      info: (...args) => logger?.info?.(...args),
      debug: (...args) => logger?.debug?.(...args),
      error: (...args) => logger?.error?.(...args),
      warn: (...args) => warnOnce(args, args),
      warnKeyed: (id, message) => warnOnce([message, id], [message]),
      finish: (completed) => reportedWarnings.set(key, completed ? current : new Set([...before, ...current])),
    };
  }

  async function executeSyncRequest({
    shouldContinue,
    recordSyncMetrics = true,
    queueOnly = false,
    generationToken,
  } = {}, manual = true) {
    const canContinue = () => typeof shouldContinue !== "function" || shouldContinue();
    if (!canContinue()) return [];
    if (!serviceCanWrite) {
      return [{ applied: false, reason: "mutation_policy_denied", plannedActions: ["sync_workspace"] }];
    }
    const doSync = typeof options.syncWorkspace === "function" ? options.syncWorkspace : syncWorkspace;
    const isActive = () => generationToken === undefined || isLifecycleGenerationActive(generationToken);
    const errors = [];
    const results = [];
    // The empty key counts failures outside a workspace.
    const settle = (key, where, err, denied = false) => {
      const detail = err && `${where}${describeError(err)}`;
      if (err) errors.push(err);
      if (err && (manual || !isActive())) logger?.warn?.(`plur1bus-obsidian-bridge: syncOnce failed: ${detail}`);
      if (!isActive()) return;
      if (!err) clearFailures(syncFailures, key, !denied && `${where}sync resumed`);
      else if (!manual) {
        countFailure(syncFailures, key, "watch sync", detail,
          `${where}sync suspended after 5 consecutive failures — tried again about once an hour`);
      }
    };
    if (!manual && isSuspended(syncFailures, "")) return results;
    let workspaces = [];
    try {
      workspaces = discoverObsidianWorkspaces(cfg, options);
      settle("", "");
    } catch (err) {
      settle("", "", err);
    }
    for (const workspace of workspaces) {
      if (!canContinue()) break;
      const key = workspaceKeyOf(workspace);
      const where = `workspace ${safeWorkspaceLogId(workspace)}: `;
      if (!manual && isSuspended(syncFailures, key)) continue;
      const switchedOff = switchCheck(workspace);
      try {
        const mutationPolicy = policyForWorkspace(workspace);
        const denied = !mutationAllowed(mutationPolicy, "vault_write");
        if (denied) {
          results.push({ workspace, applied: false, reason: "mutation_policy_denied", plannedActions: ["sync_workspace"] });
        } else if (switchedOff()) {
          results.push({ workspace, applied: false, reason: "workspace_disabled", plannedActions: ["sync_workspace"] });
        } else {
          results.push(await doSync(workspace, {
            ...cfg,
            dryRun: cfg.dryRun,
            mutationPolicy,
            shouldContinue: () => canContinue() && !switchedOff(),
            recordSyncMetrics,
            queueOnly,
            memoryStore: queueOnly ? undefined : options.memoryStore,
            knowledgeUpdate: queueOnly ? undefined : options.knowledgeUpdate,
          }));
        }
        settle(key, where, null, denied || switchedOff());
      } catch (err) {
        settle(key, where, err);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, `sync failed for ${errors.length} workspace(s)`);
    return results;
  }

  function createSyncRequest(requestOptions, generation, manual) {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { options: requestOptions, generation, manual, promise, resolve, reject };
  }

  function startNextSyncRequest() {
    activeSyncRequest = null;
    while (pendingSyncRequests.length > 0) {
      const next = pendingSyncRequests.shift();
      if (pendingSyncByGeneration.get(next.generation) === next) {
        pendingSyncByGeneration.delete(next.generation);
      }
      const canContinue = typeof next.options.shouldContinue !== "function"
        || next.options.shouldContinue();
      if (!canContinue) {
        next.resolve([]);
        continue;
      }
      startSyncRequest(next);
      break;
    }
  }

  function startSyncRequest(request) {
    activeSyncRequest = request;
    const task = executeSyncRequest(request.options, request.manual);
    task.then(
      (result) => {
        request.resolve(result);
        startNextSyncRequest();
      },
      (err) => {
        if (!request.manual && !isLifecycleGenerationActive(request.generation)) {
          logger.warn?.(`plur1bus-obsidian-bridge: stopping watch sync failed: ${describeError(err)}`);
        }
        request.reject(err);
        startNextSyncRequest();
      },
    );
  }

  function enqueueSyncRequest(requestOptions, { generation, manual }) {
    if (stopping) return Promise.resolve([]);
    if (activeSyncRequest) {
      if (!manual) {
        const existing = pendingSyncByGeneration.get(generation);
        if (existing) return existing.promise;
      }
      const pending = createSyncRequest(requestOptions, generation, manual);
      pendingSyncRequests.push(pending);
      if (!manual) pendingSyncByGeneration.set(generation, pending);
      return pending.promise;
    }
    const request = createSyncRequest(requestOptions, generation, manual);
    startSyncRequest(request);
    return request.promise;
  }

  function syncOnce(requestOptions = {}) {
    const manualOptions = { ...requestOptions };
    delete manualOptions.generationToken;
    delete manualOptions.shouldContinue;
    return enqueueSyncRequest(manualOptions, {
      generation: Symbol("manual-obsidian-sync-request"),
      manual: true,
    });
  }

  function trackScheduledSync(task, generation) {
    if (scheduledSyncTasks.has(task)) return task;
    scheduledSyncTasks.set(task, generation);
    task.then(
      () => scheduledSyncTasks.delete(task),
      () => scheduledSyncTasks.delete(task),
    );
    return task;
  }

  function scheduleSync(generation) {
    return trackScheduledSync(enqueueSyncRequest({
      shouldContinue: () => isLifecycleGenerationActive(generation),
      // atomicJsonUpdate has no cancellation primitive. Periodic host-owned
      // watcher runs must not enqueue telemetry that could write after stop.
      recordSyncMetrics: false,
      // Approval/apply remains an explicit command path. A periodic watcher
      // may only queue candidates and must never enter a durable memory store.
      queueOnly: true,
      generationToken: generation,
    }, { generation, manual: false }), generation);
  }

  /**
   * Expire old review bundles, also without a running service.
   *
   * @param {{agentId?: string, canContinue?: () => boolean}} [request] `agentId` limits the run to one agent.
   * @returns {Promise<{expired: number, errors: number}>}
   */
  async function expireStaleReviews({ agentId = options.agentId, canContinue = () => true } = {}) {
    if (!serviceCanWrite) return { expired: 0, errors: 0 };
    const workspaces = discoverObsidianWorkspaces(cfg, { agentId });
    const review = await collectReviewTargets(cfg, workspaces, { ...options, agentId, canContinue });
    let expired = 0;
    let errors = review.errors;
    const unreadableBundles = new Set();
    // Receipts and review folders only identify a review partition. They
    // never opt a vault into sync, mirroring or dashboard writes.
    for (const target of review.targets) {
      if (!canContinue()) break;
      try {
        const mutationPolicy = policyForWorkspace(target, true);
        // Build the policy again: the vault confirmation can be withdrawn
        // while a receipt check is running.
        const canExpire = () => canContinue() && mutationAllowed(policyForWorkspace(target, true), "review_expire")
          && (!options.canExpireReview || options.canExpireReview(mutationPolicy) === true)
          && hasRequiredReviewOwner(target, options.baseDbPath);
        if (!canExpire()) continue;
        const sweep = await expireStaleBundles({ ...cfg, vaultPath: target.path }, {
          mutationPolicy, logger, canExpire, collectErrors: true, unreadableBundles, inspectReviewWrite: options.inspectReviewWrite,
        });
        expired += sweep.expired;
        errors += sweep.errors || 0;
      } catch {
        errors++;
      }
    }
    return { expired, errors };
  }

  async function executeDashboardRequest({ lancedbRecords, shouldContinue, generationToken } = {}, manual = true) {
    const canContinue = () => typeof shouldContinue !== "function" || shouldContinue();
    if (!serviceCanWrite) {
      return {
        applied: false,
        reason: "mutation_policy_denied",
        plannedActions: ["expire_review_state", "mirror_memories", "write_dashboards", "write_graph_links"],
      };
    }
    let caught = null;
    let result;
    try {
      const workspaces = discoverObsidianWorkspaces(cfg, { agentId: options.agentId });
      const { errors: reviewExpiryErrors } = await expireStaleReviews({ canContinue });
      if (canContinue()) await archiveRemovedMirrors({ canContinue });
      let built = 0;
      let glUpdated = 0;
      let unreadableOutputs = 0;
      const workspaceErrors = [];
      const memoryMirror = { loaded: 0, materialized: 0, written: 0, skipped: 0, errors: 0, byWorkspace: [] };
      for (const workspace of workspaces) {
        if (!canContinue()) break;
        const key = workspaceKeyOf(workspace);
        if ((!manual && isSuspended(dashboardFailures, key)) || !matchesWorkspace(workspace, options)) continue;
        const safeWsId = safeWorkspaceLogId(workspace);
        const runLogger = manual ? null : createRunLogger(key);
        const log = runLogger ?? logger;
        const failures = [];
        // Files somebody else owns or changed stay untouched. They are reported,
        // but only a failed write counts towards the suspension.
        const conflicts = [];
        let vaultRun;
        const switchedOff = switchCheck(workspace);
        const addConflict = (kind, ids, message) => conflicts.push({ kind, ids, error: new Error(`workspace ${safeWsId}: ${message}`) });
        try {
          const mutationPolicy = policyForWorkspace(workspace, true);
          const denied = !mutationAllowed(mutationPolicy, "vault_write");
          if (denied || switchedOff()) {
            memoryMirror.byWorkspace.push({
              workspaceId: workspace.workspaceId,
              agentId: workspace.agentId,
              loaded: 0,
              materialized: 0,
              written: 0,
              skipped: 0,
              errors: 0,
              applied: false,
              reason: denied ? "mutation_policy_denied" : "workspace_disabled",
            });
            continue;
          }
          const vaultCfg = vaultConfigOf(workspace);

          // The steps below yield to the event loop. The service may have been
          // stopped, the workspace switched off or the vault confirmation removed when they return.
          const mayGoOn = () => canContinue() && !switchedOff();
          const mayWrite = () => mayGoOn() && mutationAllowed(policyForWorkspace(workspace, true), "vault_write");
          // Reserve the vault before reading: a nightly mirror batch must not
          // run in between, and removed memories must not get a mirror again.
          vaultRun = openVaultRun(workspace.path);
          await vaultRun.enter();
          if (!mayWrite()) continue;

          // Step A: Write memory mirrors for real LanceDB memory records.
          let workspaceRecords = Array.isArray(lancedbRecords) ? lancedbRecords : null;
          if (!workspaceRecords && typeof options.loadLanceDbRecords === "function") {
            workspaceRecords = await options.loadLanceDbRecords({
              workspace,
              agentId: workspace.agentId,
              workspaceKey: workspace.workspaceId,
            });
          }
          if (!mayWrite()) continue;
          // Active rows that do not belong into this vault. An earlier version may have mirrored them.
          let withheld = new Set();
          if (options.mirrorFilter && Array.isArray(workspaceRecords)) {
            const mirrored = workspaceRecords.filter(options.mirrorFilter(workspace));
            withheld = new Set(workspaceRecords.map(({ id }) => id)).difference(new Set(mirrored.map(({ id }) => id)));
            workspaceRecords = mirrored;
          }
          const loadedCount = Array.isArray(workspaceRecords) ? workspaceRecords.length : 0;
          const memoryRecords = materializableMemoryRecords(workspaceRecords);
          memoryMirror.loaded += loadedCount;
          memoryMirror.materialized += memoryRecords.length;
          const workspaceMirror = {
            workspaceId: workspace.workspaceId,
            agentId: workspace.agentId,
            loaded: loadedCount,
            materialized: memoryRecords.length,
            written: 0,
            skipped: 0,
            errors: 0,
          };
          if (memoryRecords.length > 0) {
            const mnResult = await writeMemoryNotesAsync(vaultCfg, memoryRecords, {
              logger: log,
              maxPerRun: memoryRecords.length,
              mutationPolicy,
              archived: vaultRun.archived,
              canContinue: mayGoOn,
            });
            workspaceMirror.written = mnResult.written;
            workspaceMirror.skipped = mnResult.skipped;
            workspaceMirror.errors = mnResult.errors;
            memoryMirror.written += mnResult.written;
            memoryMirror.skipped += mnResult.skipped;
            memoryMirror.errors += mnResult.errors;
            const mirrorConflicts = mnResult.conflictIds ?? [];
            // A scheduled run names conflicts in its own line below.
            if (mnResult.errors > (manual ? 0 : mirrorConflicts.length)) {
              log?.warn?.(`[obsidian-bridge] writeMemoryNotes: ${mnResult.errors} error(s) writing memory notes`);
            }
            if (mirrorConflicts.length) {
              addConflict("memory-mirrors", mirrorConflicts, `writeMemoryNotes reported ${mirrorConflicts.length} conflict(s)`);
            }
            const failedMirrors = mnResult.errors - mirrorConflicts.length - (mnResult.unreadable ?? 0);
            if (failedMirrors > 0) {
              failures.push(new Error(`workspace ${safeWsId}: writeMemoryNotes reported ${failedMirrors} error(s)`));
            }
          }
          memoryMirror.byWorkspace.push(workspaceMirror);

          if (!mayWrite()) continue;
          const unreadable = new Set();
          const memoryNotes = await readMemoryNotesAsync(vaultCfg, {
            sourceSummaries: memoryMirrorSummaries(memoryRecords, workspace),
            unreadable,
            canContinue: mayGoOn,
          });
          if (!mayWrite()) continue;
          // Read the records last. Nothing may change them between here and the dashboards.
          const allRecords = readRecords(vaultCfg, { unreadable });

          if (unreadable.size) {
            unreadableOutputs += unreadable.size;
            const message = `plur1bus-obsidian-bridge: ${unreadable.size} unreadable record or mirror file(s) left unchanged for ${safeWsId}`;
            if (runLogger) runLogger.warnKeyed([...unreadable].sort(), message);
            else logger.warn?.(message);
          }
          // Step B: Merge memory notes into allRecords so graph-link-writer sees both.
          // Keep distinct physical targets so the index can detect ambiguous memory IDs.
          const mergedRecords = [...allRecords, ...memoryNotes.filter(m => m.memory_id && !withheld.has(m.memory_id))];

          const cmdResult = writeCommandsMarkdown(vaultCfg, {
            logger: log,
            mutationPolicy,
          });
          if (cmdResult.conflict) addConflict("commands", ["commands.md"], cmdResult.reason);
          else if (!cmdResult.written) failures.push(new Error(`workspace ${safeWsId}: ${cmdResult.reason}`));

          const { dashboardLayer } = normalizeObsidianControlRoomConfig(rawConfig);
          if (dashboardLayer.enabled && dashboardLayer.markdownDashboards) {
            const dashboardResult = generateDashboards(vaultCfg, {
              agentId: workspace.agentId,
              workspaceKey: workspace.workspaceId,
              records: allRecords,
              existingOnly: mergedRecords.length === 0,
              readExistingRecords: true,
              unreadable,
              mutationPolicy,
            });
            if (dashboardResult.ok === false) {
              addConflict("dashboards", dashboardResult.conflicts, `${dashboardResult.conflicts.length} dashboard conflict(s)`);
            }
            built += Array.isArray(dashboardResult) ? dashboardResult.length : dashboardResult?.count ?? 0;
          }

          if (!mergedRecords.length) continue;
          const graphLinksCfg = vaultCfg.graphLinks ?? rawConfig.graphLinks ?? {};
          if (graphLinksCfg.enabled !== false) {
            const linkIndex = loadLinkIndex(vaultCfg.vaultPath);
            const glResult = await writeGraphLinks(vaultCfg, mergedRecords, {
              logger: log,
              linkIndex,
              unreadable,
              mutationPolicy,
              canContinue: mayGoOn,
            });
            glUpdated += glResult.updated;
            if (glResult.conflicts.length > 0) {
              const safeIds = glResult.conflicts.map(safeGraphConflictId);
              log.warn?.(`plur1bus-obsidian-bridge: graph-links conflicts for ${safeWsId} count=${safeIds.length} ids=${safeIds.join(", ")}`);
            }
          }
        } catch (err) {
          if (manual || !isLifecycleGenerationActive(generationToken)) logger.warn?.(`plur1bus-obsidian-bridge: dashboard rebuild failed for ${safeWsId}: ${describeError(err)}`);
          failures.push(new Error(`workspace ${safeWsId}: ${describeError(err)}`, { cause: err }));
        } finally {
          vaultRun?.close();
          if (conflicts.length) {
            runLogger?.warnKeyed(conflicts.map(({ ids }) => [...ids].sort()),
              `plur1bus-obsidian-bridge: conflicts left unchanged for ${safeWsId}: ${conflicts.map(({ kind, ids }) => `${kind}=${ids.length}`).join(" ")}`);
          }
          runLogger?.finish(!failures.length);
          workspaceErrors.push(...failures, ...(manual ? conflicts.map(({ error }) => error) : []));
          if (!failures.length) {
            if (manual || isLifecycleGenerationActive(generationToken)) {
              // A vault that is gone, switched off or no longer confirmed ends the failures, but nothing resumed.
              clearFailures(dashboardFailures, key, !switchedOff() && mutationAllowed(policyForWorkspace(workspace, true), "vault_write")
                && `automatic vault writes resumed for ${safeWsId}`);
            }
          } else if (!manual && isLifecycleGenerationActive(generationToken)) {
            countFailure(dashboardFailures, key, "dashboard rebuild", failures.map((error) => error.message).join("; "),
              `automatic vault writes suspended for ${safeWsId} after 5 consecutive failures — tried again about once an hour`);
          }
        }
      }
      if (built > 0 || glUpdated > 0) {
        logger.info?.(`plur1bus-obsidian-bridge: rebuilt ${built} dashboard file(s), ${glUpdated} graph-link block(s) updated`);
      }
      if (memoryMirror.loaded > 0 || memoryMirror.written > 0 || memoryMirror.errors > 0) {
        logger.info?.(`plur1bus-obsidian-bridge: memory mirror loaded=${memoryMirror.loaded} materialized=${memoryMirror.materialized} written=${memoryMirror.written} skipped=${memoryMirror.skipped} errors=${memoryMirror.errors}`);
      }
      if (reviewExpiryErrors) logger.warn?.(`plur1bus-obsidian-bridge: review expiry errors=${reviewExpiryErrors}`);
      if (workspaceErrors.length > 0) {
        throw new AggregateError(
          workspaceErrors,
          `dashboard rebuild failed for ${workspaceErrors.length} workspace(s)`,
        );
      }
      result = { built, graphLinksUpdated: glUpdated, memoryMirror, reviewExpiryErrors, ...(unreadableOutputs ? { unreadable: unreadableOutputs } : {}) };
    } catch (err) {
      caught = err;
    }
    if (caught) throw caught;
    return result;
  }

  function createDashboardRequest(requestOptions, generation, manual) {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { options: requestOptions, generation, manual, promise, resolve, reject };
  }

  function startNextDashboardRequest() {
    activeDashboardRequest = null;
    while (pendingDashboardRequests.length > 0) {
      const next = pendingDashboardRequests.shift();
      if (pendingDashboardByGeneration.get(next.generation) === next) {
        pendingDashboardByGeneration.delete(next.generation);
      }
      const canContinue = typeof next.options.shouldContinue !== "function"
        || next.options.shouldContinue();
      if (!canContinue) {
        next.resolve({ built: 0, graphLinksUpdated: 0, memoryMirror: null });
        continue;
      }
      startDashboardRequest(next);
      break;
    }
  }

  function startDashboardRequest(request) {
    activeDashboardRequest = request;
    const task = executeDashboardRequest(request.options, request.manual);
    task.then(
      (result) => {
        request.resolve(result);
        startNextDashboardRequest();
      },
      (err) => {
        if (!request.manual) {
          if (!isLifecycleGenerationActive(request.generation)) {
            logger.warn?.(`plur1bus-obsidian-bridge: stopping dashboard rebuild failed: ${describeError(err)}`);
          } else if (!(err instanceof AggregateError)) {
            // Failures inside a workspace were counted and logged there.
            logger.warn?.(`plur1bus-obsidian-bridge: dashboard rebuild failed: ${describeError(err)}`);
          }
        }
        request.reject(err);
        startNextDashboardRequest();
      },
    );
  }

  function enqueueDashboardRequest(requestOptions, { generation, manual }) {
    if (stopping) {
      return Promise.resolve({ built: 0, graphLinksUpdated: 0, memoryMirror: null });
    }
    if (activeDashboardRequest) {
      if (!manual) {
        const existing = pendingDashboardByGeneration.get(generation);
        if (existing) return existing.promise;
      }
      const pending = createDashboardRequest(requestOptions, generation, manual);
      pendingDashboardRequests.push(pending);
      if (!manual) pendingDashboardByGeneration.set(generation, pending);
      return pending.promise;
    }
    const request = createDashboardRequest(requestOptions, generation, manual);
    startDashboardRequest(request);
    return request.promise;
  }

  function rebuildDashboards(requestOptions = {}) {
    const manualOptions = { ...requestOptions };
    delete manualOptions.generationToken;
    delete manualOptions.shouldContinue;
    return enqueueDashboardRequest(manualOptions, {
      generation: Symbol("manual-obsidian-dashboard-request"),
      manual: true,
    });
  }

  function scheduleDashboardRebuild(generation) {
    const task = enqueueDashboardRequest({
      shouldContinue: () => isLifecycleGenerationActive(generation),
      generationToken: generation,
    }, { generation, manual: false });
    if (scheduledDashboardTasks.has(task)) return task;
    scheduledDashboardTasks.set(task, generation);
    task.then(
      () => scheduledDashboardTasks.delete(task),
      () => scheduledDashboardTasks.delete(task),
    );
    return task;
  }

  return {
    id: "plur1bus-obsidian-bridge",
    start() {
      if (!cfg.enabled) return Promise.resolve();
      if (startPromise && startPromiseIntent === lifecycleIntentVersion) return startPromise;
      if (running && !stopping) return Promise.resolve();
      const startIntent = ++lifecycleIntentVersion;
      const precedingStop = stopping && stopPromise ? stopPromise : Promise.resolve();
      const task = (async () => {
        // OpenClaw owns a strict replacement deadline. Do not publish a new
        // service owner while the old one can still mutate bridge state: if
        // the host times out this stop, it fails the replacement closed.
        await precedingStop;
        if (startIntent !== lifecycleIntentVersion) return;
        if (running) return;
        if (!serviceCanWrite) {
          return {
            applied: false,
            reason: "mutation_policy_denied",
            plannedActions: cfg.watch ? ["watch_sync", "watch_dashboard_rebuild"] : ["sync_workspace", "write_dashboards"],
          };
        }
        const generation = ++lifecycleGeneration;
        activeLifecycleGeneration = generation;
        stopPromise = null;
        stopping = false;
        running = true;
        if (archivesRemovedMirrors) stopListening = onMemoryRemoval(options.baseDbPath, scheduleRemovedMirrors);
        syncFailures.clear();
        dashboardFailures.clear();
        reportedWarnings.clear();
        logger.info?.(`plur1bus-obsidian-bridge: ${cfg.watch ? "watch" : "sync"} ready (dryRun=${cfg.dryRun})`);
        if (!cfg.watch) {
          const initialSyncTask = trackScheduledSync(enqueueSyncRequest({
            shouldContinue: () => isLifecycleGenerationActive(generation),
            generationToken: generation,
          }, { generation, manual: false }), generation);
          await initialSyncTask.catch((err) => logger.warn?.(`plur1bus-obsidian-bridge: sync failed: ${describeError(err)}`));
          if (!isLifecycleGenerationActive(generation)) return;
          scheduleDashboardRebuild(generation);
          return;
        }
        timer = setInterval(() => {
          if (!isLifecycleGenerationActive(generation)) return;
          // The scheduled-task tracker owns rejection observation and the
          // request completion path updates failure state exactly once.
          scheduleSync(generation);
        }, Math.max(1000, cfg.intervalMs || 5000));
        // Rebuild dashboards immediately on start, then on the configured interval.
        scheduleDashboardRebuild(generation);
        dashboardTimer = setInterval(() => {
          if (!isLifecycleGenerationActive(generation)) return;
          scheduleDashboardRebuild(generation);
        }, dashboardRebuildIntervalMs);
      })();
      startPromise = task;
      startPromiseIntent = startIntent;
      const clearStartPromise = () => {
        if (startPromise === task) {
          startPromise = null;
          startPromiseIntent = null;
        }
      };
      task.then(clearStartPromise, clearStartPromise);
      return task;
    },
    async stop() {
      lifecycleIntentVersion += 1;
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        const stoppedGeneration = activeLifecycleGeneration;
        const activeManualTasks = [];
        if (activeSyncRequest?.manual) {
          activeManualTasks.push(activeSyncRequest.promise);
        }
        if (activeDashboardRequest?.manual) {
          activeManualTasks.push(activeDashboardRequest.promise);
        }
        // Attach rejection handlers before any host-task await. Otherwise a
        // manual request can reject during a slow host drain and briefly be an
        // unhandled rejection even though stop() observes it later.
        const activeManualDrain = Promise.allSettled(activeManualTasks);
        stopping = true;
        running = false;
        activeLifecycleGeneration = null;
        lifecycleGeneration += 1;
        for (let i = pendingSyncRequests.length - 1; i >= 0; i--) {
          const request = pendingSyncRequests[i];
          pendingSyncRequests.splice(i, 1);
          if (pendingSyncByGeneration.get(request.generation) === request) {
            pendingSyncByGeneration.delete(request.generation);
          }
          request.resolve([]);
        }
        for (let i = pendingDashboardRequests.length - 1; i >= 0; i--) {
          const request = pendingDashboardRequests[i];
          pendingDashboardRequests.splice(i, 1);
          if (pendingDashboardByGeneration.get(request.generation) === request) {
            pendingDashboardByGeneration.delete(request.generation);
          }
          request.resolve({ built: 0, graphLinksUpdated: 0, memoryMirror: null });
        }
        if (timer) clearInterval(timer);
        if (dashboardTimer) clearInterval(dashboardTimer);
        clearTimeout(removalTimer);
        stopListening?.();
        timer = null;
        dashboardTimer = null;
        const generationSyncTasks = [...scheduledSyncTasks.entries()]
          .filter(([, generation]) => generation === stoppedGeneration)
          .map(([task]) => task);
        const generationDashboardTasks = [...scheduledDashboardTasks.entries()]
          .filter(([, generation]) => generation === stoppedGeneration)
          .map(([task]) => task);
        // Host-owned sync and dashboard work may contain non-cancellable I/O.
        // Await it fail-closed rather than detaching a possible writer. Beta1
        // applies its shared 5s service-stop deadline outside this service and
        // refuses to start a replacement owner if that deadline is exceeded.
        await Promise.all([
          removalTask,
          Promise.allSettled(generationSyncTasks),
          Promise.allSettled(generationDashboardTasks),
        ]);
        if (activeManualTasks.length > 0) {
          const manualResults = await activeManualDrain;
          for (const result of manualResults) {
            if (result.status === "rejected") {
              logger.warn?.(`plur1bus-obsidian-bridge: active manual task failed during stop: ${describeError(result.reason)}`);
            }
          }
        }
        logger.info?.("plur1bus-obsidian-bridge: stopped");
      })();
      return stopPromise;
    },
    syncOnce,
    rebuildDashboards,
    archiveRemovedMirrors,
    expireStaleReviews,
  };
}

export async function watchObsidianBridge(rawConfig = {}, options = {}) {
  const service = createObsidianBridgeService({ ...rawConfig, watch: true }, options);
  await service.start();
  return service;
}
