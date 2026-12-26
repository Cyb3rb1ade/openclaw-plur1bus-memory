#!/usr/bin/env node
/**
 * scripts/sensitivity-backfill.mjs — classify legacy rows by the rules
 * (7.21.2, lib/sensitivity.js).
 *
 * Until it has run, legacy rows carry sensitivity '' (not classified); a
 * foreign unclassified row counts as confidential in the automatic recall,
 * so it only appears in its own chat. This script writes `sensitivity` and
 * `sensitivitySource = 'rules'` for rows with sensitivity ''. Nothing else
 * is touched; no model, no network, no cost.
 *
 *   node scripts/sensitivity-backfill.mjs --agent main --dry-run
 *   node scripts/sensitivity-backfill.mjs --agent main --apply --snapshot ~/.openclaw/.snapshots/plur1bus-YYYYMMDD-HHMMSS
 *
 * Options: --agent <id> (repeatable, required), --dry-run (default) | --apply,
 * --base <dir> (default: the configured store), --snapshot <dir>
 * (required with --apply), --batch <n> (ids per update, default 200), --json,
 * --allow-running-gateway (only for copies outside ~/.openclaw).
 * --apply refuses to run while the gateway is up (systemd or process list), and
 * when that cannot be told.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

import { hostAgentId } from "../lib/featureModels.js";
import { openExistingMemories } from "../lib/providers/dimension-guard.js";
import { classifySensitivityByRules } from "../lib/sensitivity.js";
import { appendDestructiveOpLog, safeAgentId } from "../lib/sql-safety.js";
import { configuredStoreRoot, configuredWriterRoot, liveStoreRoots, openclawStateDir, readPluginConfigFile, snapshotWriterRoots } from "../lib/store-location.js";
import { isInsideDir } from "./neo-origin-backfill.mjs";
import { detectGatewayRunning, gatewayRefusal } from "./lib/gateway-process.mjs";
import { parseScriptArgs, positiveInteger } from "./lib/cli-args.mjs";
import { isMain } from "./lib/is-main.mjs";

const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const { values } = parseScriptArgs(argv, {
    agent: { type: "string", multiple: true }, apply: { type: "boolean" }, "dry-run": { type: "boolean" },
    base: { type: "string" }, snapshot: { type: "string" }, batch: { type: "string" }, json: { type: "boolean" },
    "allow-running-gateway": { type: "boolean" },
  });
  if (values.apply && values["dry-run"]) throw new Error("--dry-run and --apply cannot be combined");
  if (!values.agent) throw new Error("--agent <id> is required");
  return {
    agents: values.agent.map((agent) => hostAgentId(safeAgentId(agent))),
    apply: values.apply === true,
    base: values.base ? resolve(values.base) : "",
    snapshot: values.snapshot ? resolve(values.snapshot) : "",
    batch: Math.min(1000, positiveInteger(values.batch, "--batch") ?? 200),
    json: values.json === true,
    allowRunningGateway: values["allow-running-gateway"] === true,
  };
}

/**
 * Classify the unclassified rows of one agent table; with apply, write them.
 * @param {object} table LanceDB table
 * @param {{apply: boolean, batch: number}} opts
 * @returns {Promise<{rows: number, unclassified: number, byLevel: Record<string, number>, written: number}>}
 */
export async function backfillTable(table, { apply = false, batch = 200 } = {}) {
  const fields = new Set(((await table.schema())?.fields || []).map((f) => f.name));
  if (!fields.has("sensitivity") || !fields.has("sensitivitySource")) throw new Error("table has no sensitivity columns (start 7.21.2 once first)");
  const rows = await table.query().where("sensitivity = '' OR sensitivity IS NULL").select(["id", "text"]).toArray();
  const groups = { banal: [], personal: [], confidential: [] };
  for (const row of rows) groups[classifySensitivityByRules(row.text).sensitivity].push(String(row.id));
  let written = 0;
  if (apply) {
    for (const [level, ids] of Object.entries(groups)) {
      for (let i = 0; i < ids.length; i += batch) {
        const chunk = ids.slice(i, i + batch).filter((id) => /^[A-Za-z0-9_-]{1,80}$/.test(id));
        if (chunk.length === 0) continue;
        await table.update({ where: `id IN (${chunk.map((id) => `'${id}'`).join(",")}) AND (sensitivity = '' OR sensitivity IS NULL)`, values: { sensitivity: level, sensitivitySource: "rules" } });
        written += chunk.length;
      }
    }
  }
  const total = await table.countRows();
  return { rows: total, unclassified: rows.length, byLevel: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])), written };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const home = openclawStateDir();
  let storeRoot = null;
  try {
    const config = readPluginConfigFile(home);
    storeRoot = configuredStoreRoot(config, home);
    opts.base ||= configuredWriterRoot(config, home);
  } catch (error) {
    if (!opts.base) throw error;
    console.error(`sensitivity-backfill: ${error.message}; using --base ${opts.base}`);
  }
  if (opts.apply) {
    // Nur Kopien außerhalb von ~/.openclaw und dem konfigurierten Store dürfen bei laufendem Gateway geschrieben werden.
    const gateway = detectGatewayRunning();
    if (gateway.running && (!opts.allowRunningGateway || liveStoreRoots().some((root) => isInsideDir(root, opts.base)))) throw new Error(gatewayRefusal(gateway));
    if (!opts.snapshot || !existsSync(opts.snapshot)) throw new Error("--apply needs --snapshot <existing snapshot dir> (scripts/backup-snapshot.sh)");
    const roots = snapshotWriterRoots(opts.snapshot, { writerRoot: opts.base, storeRoot: storeRoot ?? opts.base, stateDir: home });
    for (const agent of opts.agents) {
      if (!roots.some((root) => existsSync(join(root, agent, "memories.lance")))) throw new Error(`snapshot ${opts.snapshot} holds no table for agent ${agent}; take one with scripts/backup-snapshot.sh`);
    }
  }
  const lancedb = require("@lancedb/lancedb");
  const report = [];
  for (const agent of opts.agents) {
    const { table } = await openExistingMemories(join(opts.base, agent), lancedb);
    if (opts.apply) appendDestructiveOpLog(join(opts.base, ".."), { timestamp: new Date().toISOString(), op: "sensitivity-backfill", phase: "started", agent, snapshot: opts.snapshot });
    const result = await backfillTable(table, { apply: opts.apply, batch: opts.batch });
    if (opts.apply) appendDestructiveOpLog(join(opts.base, ".."), { timestamp: new Date().toISOString(), op: "sensitivity-backfill", phase: "committed", agent, written: result.written });
    report.push({ agent, ...result });
    await table.close?.();
  }
  if (opts.json) console.log(JSON.stringify({ apply: opts.apply, report }, null, 2));
  else for (const r of report) console.log(`${r.agent}: ${r.rows} rows, ${r.unclassified} unclassified → banal ${r.byLevel.banal}, personal ${r.byLevel.personal}, confidential ${r.byLevel.confidential}${opts.apply ? `, written ${r.written}` : " (dry run)"}`);
}

if (isMain(import.meta.url)) {
  main().catch((error) => { console.error(`sensitivity-backfill: ${error?.message || error}`); process.exit(1); });
}
