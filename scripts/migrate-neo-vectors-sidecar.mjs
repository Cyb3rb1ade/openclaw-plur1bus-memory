#!/usr/bin/env node
/**
 * scripts/migrate-neo-vectors-sidecar.mjs (7.12.26)
 *
 * Einmalige Migration der Inline-Vektoren aus turn-journal.jsonl,
 * memory-candidates.jsonl und behavior-cards.jsonl in das Vektor-Sidecar
 * (vectors.<gen>.f32 + vector-index.json) je Neo-Workspace. Verlustfrei:
 * die Werte werden als Float32 geschrieben, zurueckgelesen und bitgenau
 * gegen die JSON-Werte geprueft, erst danach werden die JSONL-Dateien ohne
 * `embedding` neu geschrieben.
 *
 *   node scripts/migrate-neo-vectors-sidecar.mjs [--root <neoRoot>] [--workspace <dirname>] [--dry-run] [--json]
 *
 * Bei laufendem Gateway nur mit Vorsicht: die Migration haelt den
 * Workspace-Write-Lock, ein gleichzeitiger Drain wartet darauf.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { migrateInlineVectorsToSidecar } from "../lib/neo-arch.js";
import { configuredNeoRoot, openclawStateDir, readPluginConfigFile } from "../lib/store-location.js";
import { parseScriptArgs } from "./lib/cli-args.mjs";

function parseArgs(argv) {
  const { values } = parseScriptArgs(argv, {
    root: { type: "string" }, workspace: { type: "string" }, "dry-run": { type: "boolean" },
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  });
  return { root: values.root ?? "", workspace: values.workspace ?? "", dryRun: values["dry-run"] === true, json: values.json === true, help: values.help };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write("usage: migrate-neo-vectors-sidecar.mjs [--root <neoRoot>] [--workspace <dirname>] [--dry-run] [--json]\n");
    return 0;
  }
  if (!args.root) {
    const home = openclawStateDir();
    args.root = configuredNeoRoot(readPluginConfigFile(home), home);
  }
  const workspacesDir = join(args.root, "workspaces");
  if (!existsSync(workspacesDir)) throw new Error(`no workspaces directory under ${args.root}`);
  const names = args.workspace
    ? [args.workspace]
    : readdirSync(workspacesDir).filter((name) => {
      try { return statSync(join(workspacesDir, name)).isDirectory(); } catch (_) { return false; }
    });
  const reports = [];
  for (const name of names) {
    const dir = join(workspacesDir, name);
    const started = Date.now();
    const report = migrateInlineVectorsToSidecar(dir, { dryRun: args.dryRun });
    report.ms = Date.now() - started;
    reports.push(report);
    if (!args.json) {
      const files = Object.entries(report.files).map(([file, f]) => `${file}: ${f.inlineVectors} inline, ${(f.bytesBefore / 1e6).toFixed(1)} → ${(f.bytesAfter / 1e6).toFixed(1)} MB`).join("; ");
      process.stdout.write(`${args.dryRun ? "[dry-run] " : ""}${name}: vectors=${report.vectorsWritten} verified=${report.verified} ${files} (${report.ms} ms)\n`);
    }
  }
  if (args.json) process.stdout.write(`${JSON.stringify({ dryRun: args.dryRun, root: args.root, workspaces: reports }, null, 2)}\n`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`migrate-neo-vectors-sidecar: ${error?.message || error}\n`);
  process.exitCode = 1;
}
