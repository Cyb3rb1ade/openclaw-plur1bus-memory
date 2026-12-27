#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { hostAgentId } from "../lib/featureModels.js";
import { buildMemoryWorkspaceAliases } from "../lib/memory-request-context.js";
import { resolveNamespaceLayout } from "../lib/namespace-config.js";
import { buildNeoWorkspaceAliases } from "../lib/neo-arch.js";
import { formatErrorForLog } from "../lib/log-redact.js";
import { resolveInside, safeAgentId } from "../lib/sql-safety.js";
import { agentTablesRoot } from "../lib/store-location.js";
import { resolveSupersessionConfig } from "../lib/supersession-recall.js";
import { dryRunSupersessionBackfill, supersessionScanReads } from "../lib/supersession-scan.js";
import { listAgentTables } from "./lib/agent-tables.mjs";

const USAGE = "node scripts/supersession-backfill.mjs --base <baseDbPath> (--agent <id> | --all) [--config <JSON>] [--dry-run]";

function errorType(error) {
  if (Number.isInteger(error?.errcode)) return `sqlite_errcode=${error.errcode}`;
  return formatErrorForLog({ name: error?.name, code: error?.code, message: "read_failed" });
}

function localPath(value) {
  const path = resolve(value);
  return resolveInside(dirname(path), basename(path));
}

function pluginConfig(path) {
  if (!path) return {};
  const input = JSON.parse(readFileSync(localPath(path), "utf8"));
  const config = input?.plugins ? input.plugins.entries?.["memory-lancedb-namespaced"]?.config : input;
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("invalid plugin config");
  return config;
}

async function estimateAgent(root, agentId, options) {
  const path = resolveInside(root, agentId);
  if (!existsSync(path) || !existsSync(resolveInside(path, "memories.lance"))) {
    return { agentId, error: "missing_table" };
  }
  const { connect } = await import("@lancedb/lancedb");
  const connection = await connect(path);
  try {
    const table = await connection.openTable("memories");
    try {
      await table.checkout(await table.version());
      const fieldNames = new Set((await table.schema()).fields.map(field => field.name));
      const reads = supersessionScanReads(table, fieldNames, options.config);
      if (!reads.vectorSearchAvailable || !fieldNames.has("sourceMessageRole")) {
        return { agentId, error: "unsupported_table" };
      }
      return await dryRunSupersessionBackfill({ ...options, ...reads, agentId });
    } finally {
      table.close();
    }
  } finally {
    connection.close();
  }
}

/**
 * Collect text-free backfill estimates from existing agent tables and sidecars.
 * @param {object} options
 * @returns {Promise<{agents: object[], skipped?: string[]}>} `skipped` are folders beside the agents
 */
export async function buildSupersessionBackfillEstimate({ base, agent, all, config: configPath }) {
  if (!base || Boolean(agent) === Boolean(all)) throw new Error("select a store and one agent or all agents");
  const baseDir = localPath(base);
  const cfg = pluginConfig(configPath);
  const layout = resolveNamespaceLayout(baseDir, cfg.namespaces, { explicit: Object.hasOwn(cfg, "namespaces") });
  const namespace = layout.activeWriteNamespace ?? "";
  const flatRoot = namespace ? resolveInside(layout.baseDir, namespace) : baseDir;
  const root = agentTablesRoot(baseDir, flatRoot, { namespace, ...(configPath ? { config: cfg } : {}) });
  const options = {
    baseDir, namespace, config: resolveSupersessionConfig(cfg.recall?.supersession),
    memoryCtx: { workspaceAliases: buildMemoryWorkspaceAliases(cfg, buildNeoWorkspaceAliases({
      obsidianBridge: cfg.obsidianBridge, neo: cfg.neo,
    })) },
  };
  const listed = all ? listAgentTables(root) : { agents: [hostAgentId(safeAgentId(agent))], skipped: [] };
  const agentIds = all ? listed.agents.filter(id => existsSync(resolveInside(root, id, "memories.lance"))) : listed.agents;
  const agents = [];
  for (const agentId of agentIds) {
    try {
      agents.push(await estimateAgent(root, agentId, options));
    } catch (error) {
      const sqliteCode = error?.errcode & 0xff;
      agents.push({ agentId, error: sqliteCode === 5 || sqliteCode === 6 ? "sidecar_busy" : "read_failed",
        cause: errorType(error) });
    }
  }
  return { agents, ...(listed.skipped.length > 0 ? { skipped: listed.skipped } : {}) };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      base: { type: "string" },
      agent: { type: "string" },
      all: { type: "boolean" },
      config: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" },
    } });
    if (values.help) console.log(USAGE);
    else {
      const estimate = await buildSupersessionBackfillEstimate(values);
      console.log(JSON.stringify(estimate, null, 2));
      if (estimate.agents.some(entry => entry.error)) process.exitCode = 1;
    }
  } catch (error) {
    console.error(`Supersession backfill estimate unavailable (${errorType(error)}). ${USAGE}`);
    process.exitCode = 1;
  }
}
