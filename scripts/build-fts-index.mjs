#!/usr/bin/env node
/**
 * scripts/build-fts-index.mjs — build the full-text index the lexical recall
 * arm (recall.lexicalArm) needs, once per agent table.
 *
 * The recall never builds an index; without one the arm does nothing. This
 * script creates it with the plugin's own options (lib/recall-lexical-arm.js,
 * LEXICAL_FTS_INDEX_OPTIONS: index on `text`, language-neutral, lower case,
 * ASCII folding, no positions). It is idempotent: a table that already has a
 * full-text index on `text` is left alone unless --replace is given. Rows are
 * never changed; the index adds files and a table version. After the build
 * the nightly LanceDB optimize (dailyConsolidation.lancedbOptimize) keeps the
 * index current; rows written in between are searched unindexed.
 *
 *   node scripts/build-fts-index.mjs --agent main --dry-run
 *   node scripts/build-fts-index.mjs --all --apply
 *   node scripts/build-fts-index.mjs --table-dir /copy/of/store/main --apply --allow-running-gateway
 *
 * Options:
 *   --agent <id>          table under --base (repeatable)
 *   --all                 every table under --base (directories with memories.lance, depth ≤ 3),
 *                         including the shared pools under .plur1bus-shared (7.21.10)
 *   --table-dir <dir>     explicit table directory (repeatable)
 *   --base <dir>          default ~/.openclaw/memory/lancedb-namespaced
 *   --dry-run (default)   list tables, rows, existing index and an estimate
 *   --apply               build the indices (audit log .adaptive-learning/destructive-ops.jsonl in
 *                         <base>/.. for tables under --base, else in the table's parent directory)
 *   --replace             rebuild an existing full-text index
 *   --allow-running-gateway  only for tables outside ~/.openclaw
 *   --json                machine-readable report
 * --apply refuses to run while the gateway is up for a table inside ~/.openclaw.
 *
 * Exit codes: 0 success (or nothing to do), 1 error.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";

import { LEXICAL_FTS_COLUMN, LEXICAL_FTS_INDEX_OPTIONS, buildLexicalFtsIndex } from "../lib/recall-lexical-arm.js";
import { appendDestructiveOpLog, resolveInside, safeAgentId } from "../lib/sql-safety.js";
import { SHARED_ROOT_SEGMENT } from "../lib/shared-memory-pool.js";

const require = createRequire(import.meta.url);

// Measured on LanceDB 0.26.2 (bench, 29.11.2026): 35 452 rows → 4.6 MB in
// 2.8 s; tables of ~700 rows → ~200 KB in 0.2–0.5 s.
const EST_BYTES_PER_ROW = 130;
const EST_MS_PER_ROW = 0.08;
const EST_FIXED_BYTES = 120_000;
const MAX_SCAN_DEPTH = 3;

/**
 * Parse the command line.
 * @param {string[]} argv
 * @returns {{agents: string[], all: boolean, tableDirs: string[], base: string, apply: boolean, replace: boolean, allowRunningGateway: boolean, json: boolean}}
 */
export function parseArgs(argv) {
  const opts = { agents: [], all: false, tableDirs: [], base: join(homedir(), ".openclaw", "memory", "lancedb-namespaced"), apply: false, replace: false, allowRunningGateway: false, json: false };
  const value = (i, flag) => {
    const v = argv[i];
    if (!v || v.startsWith("--")) throw new Error(`${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--agent") opts.agents.push(safeAgentId(value(++i, a)));
    else if (a === "--all") opts.all = true;
    else if (a === "--table-dir") opts.tableDirs.push(resolve(value(++i, a)));
    else if (a === "--base") opts.base = resolve(value(++i, a));
    else if (a === "--apply") opts.apply = true;
    else if (a === "--dry-run") opts.apply = false;
    else if (a === "--replace") opts.replace = true;
    else if (a === "--allow-running-gateway") opts.allowRunningGateway = true;
    else if (a === "--json") opts.json = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!opts.all && opts.agents.length === 0 && opts.tableDirs.length === 0) throw new Error("--agent <id>, --all or --table-dir <dir> is required");
  return opts;
}

function gatewayRunning() {
  let systemd = "unknown";
  try {
    systemd = execFileSync("systemctl", ["--user", "is-active", "openclaw-gateway"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch (error) {
    systemd = String(error?.stdout || "").trim() || "unknown";
  }
  let processes = 0;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").filter(Boolean);
      if (args.includes("gateway") && args.some((part) => /openclaw/.test(part))) processes++;
    } catch { /* process gone */ }
  }
  return ["active", "activating", "reloading", "deactivating"].includes(systemd) || processes > 0;
}

function findTableDirs(base, depth = 0) {
  if (depth > MAX_SCAN_DEPTH || !existsSync(base)) return [];
  if (existsSync(join(base, "memories.lance"))) return [base];
  const out = [];
  for (const name of readdirSync(base).sort()) {
    // 7.21.10: shared pools live under .plur1bus-shared; other dot and
    // underscore directories (_neo, .adaptive-learning, …) hold no tables.
    if ((name.startsWith(".") && name !== SHARED_ROOT_SEGMENT) || name.startsWith("_")) continue;
    const child = join(base, name);
    try {
      if (statSync(child).isDirectory()) out.push(...findTableDirs(child, depth + 1));
    } catch { /* unreadable entry: skipped */ }
  }
  return out;
}

/**
 * Table directories selected by the options (each contains memories.lance).
 * @param {ReturnType<typeof parseArgs>} opts
 * @returns {string[]}
 */
export function selectTableDirs(opts) {
  const dirs = new Set();
  for (const agent of opts.agents) dirs.add(resolveInside(opts.base, agent));
  if (opts.all) for (const dir of findTableDirs(opts.base)) dirs.add(realpathSync(dir));
  for (const dir of opts.tableDirs) dirs.add(existsSync(dir) ? realpathSync(dir) : dir);
  for (const dir of dirs) if (!existsSync(join(dir, "memories.lance"))) throw new Error(`${dir}: memories.lance not found`);
  return [...dirs];
}

const insideOpenClaw = (dir) => {
  const home = join(homedir(), ".openclaw");
  return dir === home || dir.startsWith(`${home}/`);
};

/**
 * Inspect or build the index of one table.
 * @param {object} table LanceDB table
 * @param {{apply: boolean, replace: boolean, Index: object}} opts
 * @returns {Promise<object>}
 */
export async function processTable(table, { apply, replace, Index }) {
  const rows = await table.countRows();
  const indices = await table.listIndices();
  const existing = indices.find((ix) => ["fts", "inverted"].includes(String(ix?.indexType).toLowerCase()) && ix.columns?.includes(LEXICAL_FTS_COLUMN)) || null;
  const report = {
    rows,
    existingIndex: existing ? String(existing.name || "") : null,
    action: existing && !replace ? "keep" : "build",
    estimate: { bytes: EST_FIXED_BYTES + Math.round(rows * EST_BYTES_PER_ROW), ms: Math.round(rows * EST_MS_PER_ROW) },
  };
  if (!apply || report.action === "keep") return report;
  const result = await buildLexicalFtsIndex(table, { Index, replace });
  report.action = result.built ? "built" : "kept";
  report.indexName = result.name;
  report.ms = result.ms;
  if (result.name && typeof table.indexStats === "function") report.stats = await table.indexStats(result.name);
  return report;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dirs = selectTableDirs(opts);
  if (opts.apply && dirs.some(insideOpenClaw)) {
    if (gatewayRunning()) throw new Error("gateway is running; stop it before --apply on tables under ~/.openclaw");
  } else if (opts.apply && !opts.allowRunningGateway && gatewayRunning()) {
    throw new Error("gateway is running; pass --allow-running-gateway for copies outside ~/.openclaw");
  }
  const lancedb = require("@lancedb/lancedb");
  const realBase = existsSync(opts.base) ? realpathSync(opts.base) : opts.base;
  const report = [];
  for (const dir of dirs) {
    // Audit log beside the other maintenance scripts (<base>/..) for tables
    // under --base, otherwise next to the table's parent directory.
    const auditDir = dir.startsWith(`${realBase}/`) ? dirname(realBase) : dirname(dir);
    const table = await (await lancedb.connect(dir)).openTable("memories");
    const audit = (phase, extra = {}) => {
      if (!opts.apply) return true;
      return appendDestructiveOpLog(auditDir, { timestamp: new Date().toISOString(), op: "build-fts-index", phase, table: dir, column: LEXICAL_FTS_COLUMN, options: LEXICAL_FTS_INDEX_OPTIONS, replace: opts.replace, ...extra });
    };
    if (!audit("started")) throw new Error(`audit log not writable under ${auditDir}; nothing built`);
    let result;
    try {
      result = await processTable(table, { apply: opts.apply, replace: opts.replace, Index: lancedb.Index });
    } catch (error) {
      audit("failed", { error: String(error?.message || error).slice(0, 200) });
      throw error;
    }
    audit("committed", { action: result.action, rows: result.rows, ms: result.ms ?? 0 });
    report.push({ table: dir, ...result });
    await table.close?.();
  }
  if (opts.json) {
    console.log(JSON.stringify({ apply: opts.apply, replace: opts.replace, options: LEXICAL_FTS_INDEX_OPTIONS, report }, null, 2));
    return;
  }
  for (const r of report) {
    const tail = opts.apply
      ? `${r.action}${r.ms ? ` in ${r.ms} ms` : ""}`
      : `${r.action} (dry run; estimate ~${Math.ceil(r.estimate.bytes / 1024)} KB, ~${r.estimate.ms} ms)`;
    console.log(`${r.table}: ${r.rows} rows, full-text index ${r.existingIndex || "none"} → ${tail}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { console.error(`build-fts-index: ${error?.message || error}`); process.exit(1); });
}
