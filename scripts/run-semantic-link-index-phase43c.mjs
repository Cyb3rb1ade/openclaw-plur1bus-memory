#!/usr/bin/env node
// Operator tool: prints index results (may contain note titles/paths) on purpose; do not ship its output to shared logs.
import { join } from "node:path";
import { safeAgentId } from "../lib/sql-safety.js";
import { withTrueDistances } from "../lib/score.js";
import { configuredStoreRoot, configuredWriterRoot, openclawStateDir, readHostConfigFile, readPluginConfigFile } from "../lib/store-location.js";
import { openExistingMemories } from "../lib/providers/dimension-guard.js";
import { buildMemoryWorkspaceAliases, resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { buildNeoWorkspaceAliases } from "../lib/neo-arch.js";
import { mirrorFilter } from "../lib/obsidian/memory-note-writer.js";
import { applySemanticLinkIndex } from "../lib/obsidian/semantic-link-discoverer.js";
import { closedMutationGates } from "../lib/obsidian-mutation-policy.js";
import { serviceVaultPolicy } from "../lib/obsidian-vault-authority.js";
import { hostAgentId } from "../lib/featureModels.js";
import { parseScriptArgs } from "./lib/cli-args.mjs";
import { describeAgents } from "./lib/installer-config.mjs";

// Operator-local workspaces. Keep personal IDs/paths out of the public repo.
// Set PLUR1BUS_WORKSPACES as JSON, e.g.:
//   PLUR1BUS_WORKSPACES='[{"name":"main","vaultPath":"/root/.openclaw/workspace","agentId":"main","workspaceKey":"main"}]'
function loadWorkspaces() {
  const env = process.env.PLUR1BUS_WORKSPACES;
  if (!env) throw new Error("PLUR1BUS_WORKSPACES is not set, so there is no vault to index");
  let parsed;
  try {
    parsed = JSON.parse(env);
  } catch {
    // The parser quotes the text around the error.
    parsed = null;
  }
  if (!Array.isArray(parsed)) throw new Error("PLUR1BUS_WORKSPACES must be a JSON array");
  return parsed;
}

const DO_APPLY = parseScriptArgs(process.argv.slice(2), { apply: { type: "boolean" } }).values.apply === true;
const WORKSPACES = loadWorkspaces();

const STATE_DIR = openclawStateDir();
const PLUGIN_CONFIG = readPluginConfigFile(STATE_DIR);
const BASE_LANCEDB_PATH = configuredWriterRoot(PLUGIN_CONFIG, STATE_DIR);
const WORKSPACE_ALIASES = buildMemoryWorkspaceAliases(PLUGIN_CONFIG ?? {}, buildNeoWorkspaceAliases({
  obsidianBridge: PLUGIN_CONFIG?.obsidianBridge, neo: PLUGIN_CONFIG?.neo,
}));
const DRY_SAMPLE = 5;

/** The workspace a chat with this agent acts in, "" when the config does not say. The chat files the vault receipt under it. */
function hostIdentity(agentId) {
  try {
    const host = readHostConfigFile(STATE_DIR, undefined, { agents: true });
    const workspaceDir = describeAgents({ stateDir: STATE_DIR, host }).find(({ id }) => id === hostAgentId(agentId))?.workspace;
    return workspaceDir ? resolveMemoryRequestContext({ agentId, workspaceDir }, { workspaceAliases: WORKSPACE_ALIASES }).workspaceIdentity : "";
  } catch (error) {
    console.error(`The workspace of agent ${agentId} is unknown: ${error.message}`);
    return "";
  }
}

function printSection(label, value) {
  console.log(`\n=== ${label} ===`);
  console.log(JSON.stringify(value, null, 2));
}

function pickSampleEdges(plan) {
  return Object.entries(plan.entries || {})
    .slice(0, DRY_SAMPLE)
    .map(([id, entry]) => ({
      id,
      similarCount: Array.isArray(entry?.similar) ? entry.similar.length : 0,
      sample: Array.isArray(entry?.links) ? entry.links.slice(0, 3) : [],
      scorePreview: Array.isArray(entry?.links) ? entry.links.map((link) => link.score) : [],
    }));
}

function buildSearchCallback(table) {
  return async (record, query = {}) => {
    const vector = record?.vector;
    if (!Array.isArray(vector) && !ArrayBuffer.isView(vector)) return [];
    const rawLimit = Number(query.topK) > 0 ? Number(query.topK) : 20;
    const limit = Math.min(rawLimit, 20);
    const rows = await withTrueDistances(table.search(vector), limit).limit(limit).toArray();
    return Array.isArray(rows) ? rows : [];
  };
}

async function openSearcher(agentId) {
  const { table } = await openExistingMemories(join(BASE_LANCEDB_PATH, safeAgentId(agentId)));
  return buildSearchCallback(table);
}

async function runForWorkspace(ws) {
  const searchSimilar = await openSearcher(ws.agentId);
  const config = {
    vaultPath: ws.vaultPath,
    baseDbPath: BASE_LANCEDB_PATH,
    reviewRoot: "plur1bus",
    agentId: ws.agentId,
    workspaceKey: ws.workspaceKey,
    graphLinks: {
      semanticDiscovery: {
        threshold: 0.78,
        maxLinksPerRecord: 5,
        topK: 20,
      },
    },
  };

  const options = {
    confirm: false,
    threshold: 0.78,
    maxSimilar: 5,
    topK: 20,
    searchSimilar,
    mayMirror: mirrorFilter({ agentId: ws.agentId, workspaceId: ws.workspaceKey, workspaceAliases: WORKSPACE_ALIASES }),
    logger: { warn: (message) => console.error(message) },
  };

  const dryRun = await applySemanticLinkIndex(config, options);
  if (!dryRun.ok && !dryRun.blocked) {
    printSection(`workspace:${ws.name} dry-run`, dryRun);
    return { workspace: ws.name, dryRun, applied: null };
  }

  if (dryRun.plan.errors > 0 || dryRun.plan.reason === "vector_read_failed") {
    process.exitCode = 1;
    const failed = { ok: false, reason: dryRun.plan.reason || "search_failed", failedSearches: dryRun.plan.errors };
    printSection(`workspace:${ws.name} dry-run`, failed);
    return { workspace: ws.name, dryRun: failed, applied: null };
  }

  const result = {
    workspace: ws.name,
    dryRun: {
      vectorMatches: dryRun.plan.vectorMatches,
      indexableRecords: dryRun.plan.indexableRecords,
      entries: Object.keys(dryRun.plan.entries || {}).length,
      searchCalls: dryRun.plan.searchCalls,
      wouldWrite: dryRun.plan.wouldWrite,
      reason: dryRun.plan.reason || null,
      expectedIndexBytes: dryRun.plan.expectedIndexBytes,
      sampleEdges: pickSampleEdges(dryRun.plan),
    },
  };

  if (!DO_APPLY || !dryRun.plan?.wouldWrite) {
    if (DO_APPLY) process.exitCode = 1;
    printSection(`workspace:${ws.name} dry-run`, result.dryRun);
    return { ...result, applied: { ok: false, skipped: true, reason: DO_APPLY ? dryRun.plan.reason || "no_vector_matches" : "confirm-not-requested" } };
  }

  // --apply is the operator's confirmation. The other gates are those of the service.
  const mutationPolicy = serviceVaultPolicy({ agentId: ws.agentId, workspaceId: ws.workspaceKey, path: ws.vaultPath }, {
    baseDbPath: configuredStoreRoot(PLUGIN_CONFIG, STATE_DIR),
    bridge: PLUGIN_CONFIG?.obsidianBridge,
    plan: ["semantic-discovery", "confirm"],
    actionConfirmed: true,
    hostIdentity: () => hostIdentity(ws.agentId),
  });
  const closedGates = closedMutationGates(mutationPolicy);
  // Only the engine can stamp the index with the embedding space of a generation.
  // Without the stamp the gateway discards it.
  if (PLUGIN_CONFIG?.reembedding?.activeGeneration) closedGates.push("reembedding_generation_active");
  if (closedGates.length) {
    process.exitCode = 1;
    const denied = { ok: false, blocked: true, reason: "mutation_policy_denied", closedGates };
    printSection(`workspace:${ws.name} apply`, denied);
    return { ...result, applied: denied };
  }

  const applied = await applySemanticLinkIndex(
    config,
    {
      ...options,
      confirm: true,
      mutationPolicy,
      topK: 20,
      maxSimilar: 5,
      threshold: 0.78,
    },
  );
  if (!applied.ok || applied.errors > 0) process.exitCode = 1;
  printSection(`workspace:${ws.name} apply`, applied);
  return { ...result, applied };
}

const results = [];
for (const ws of WORKSPACES) {
  results.push(await runForWorkspace(ws));
}

console.log("\n=== summary ===");
console.log(JSON.stringify(results, null, 2));
