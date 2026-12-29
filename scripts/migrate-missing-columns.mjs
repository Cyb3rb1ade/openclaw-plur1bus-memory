#!/usr/bin/env node
/**
 * scripts/migrate-missing-columns.mjs
 *
 * Standalone-Migrationsskript für LanceDB-Schema-Updates.
 * Fügt fehlende Spalten zur memories-Tabelle hinzu, ohne Daten zu löschen.
 *
 * Usage:
 *   node scripts/migrate-missing-columns.mjs [dbPath]
 *
 * Exit codes:
 *   0 = Erfolg (alle fehlenden Spalten hinzugefügt oder keine nötig)
 *   1 = Fehler (Tabelle nicht gefunden, addColumns nicht unterstützt, etc.)
 */

import { existsSync, lstatSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { memoryColumns } from "../lib/memory-columns.js";
import { resolveEmbeddingGenerationLayout } from "../lib/reembedding/generation-layout.js";
import { resolveNamespaceLayout } from "../lib/namespace-config.js";
import { resolveInside } from "../lib/sql-safety.js";
import { configuredStoreRoot, openclawStateDir, readPluginConfigFile } from "../lib/store-location.js";
import { listAgentTables } from "./lib/agent-tables.mjs";
import { parseScriptArgs } from "./lib/cli-args.mjs";

async function getLanceDB() {
  const lancedb = await import("@lancedb/lancedb");
  return lancedb;
}

const TABLE_NAME = "memories";
// Directories the plugin keeps next to the agents; without a table they are no target.
const NON_AGENT_DIRS = new Set(["generations", "embedding-cache-v2", "llm-result-cache-v1"]);

function defaultWriter() {
  const home = openclawStateDir();
  const config = readPluginConfigFile(home);
  const base = configuredStoreRoot(config, home);
  const namespaceLayout = resolveNamespaceLayout(base, config?.namespaces, { explicit: config?.namespaces != null });
  return resolveEmbeddingGenerationLayout({ stateRoot: base, namespaceLayout, selection: config?.reembedding }).activeRoot;
}

function selectDefaultTargets(base) {
  if (!existsSync(base)) throw new Error(`LanceDB-Basispfad nicht gefunden: ${base}`);
  if (lstatSync(base).isSymbolicLink()) throw new Error(`Unsicherer LanceDB-Basispfad (Symlink): ${base}`);
  const resolvedBase = resolveInside(base);
  const { agents, skipped, withoutTable, links } = listAgentTables(resolvedBase);
  // An agent folder without a table stays a target: that its table is missing is reported as an error.
  const targets = [...agents, ...withoutTable.filter((name) => !NON_AGENT_DIRS.has(name))].sort()
    .map((agentId) => ({ label: agentId, dbPath: resolveInside(resolvedBase, agentId) }));
  const rejected = links.map((label) => ({ label, error: "unsicheres Symlink-Ziel außerhalb der per-Agent-Auswahl" }));
  return { targets, rejected, skipped };
}

function selectExplicitTarget(inputPath) {
  const absolutePath = resolve(inputPath);
  if (!existsSync(absolutePath)) throw new Error(`Expliziter LanceDB-Pfad nicht gefunden: ${absolutePath}`);
  const targetStat = lstatSync(absolutePath);
  if (targetStat.isSymbolicLink()) throw new Error(`Unsicherer expliziter LanceDB-Symlink: ${absolutePath}`);
  if (!targetStat.isDirectory()) throw new Error(`Expliziter LanceDB-Pfad ist kein Verzeichnis: ${absolutePath}`);
  const dbPath = resolveInside(dirname(absolutePath), basename(absolutePath));
  return { targets: [{ label: dbPath, dbPath }], rejected: [], skipped: [] };
}

async function migrateTarget(lancedb, { label, dbPath }) {
  console.log(`\n[migrate] Ziel ${label}: ${dbPath}`);
  let db, table;
  let ok = false;
  try {
    db = await lancedb.connect(dbPath);
    const tables = await db.tableNames();
    if (!tables.includes(TABLE_NAME)) {
      throw new Error(`Tabelle '${TABLE_NAME}' nicht gefunden (verfügbar: ${tables.join(", ") || "keine"})`);
    }
    table = await db.openTable(TABLE_NAME);
    const beforeRows = await table.countRows();
    const schema = await table.schema();
    const text = schema.fields.find(field => field.name === "text");
    if (!text?.type) throw new Error("Missing authoritative text field");
    const columns = memoryColumns(text.type).map(({ securityCritical, ...column }) => column);
    const fieldNames = new Set(schema.fields.map((field) => field.name));
    const missing = columns.filter((column) => !fieldNames.has(column.name));

    let added = 0;
    let failed = 0;
    for (const column of missing) {
      try {
        await table.addColumns([column]);
        console.log(`[migrate] ${label} + ${column.name}`);
        added++;
      } catch (error) {
        console.error(`[migrate] ${label} ! ${column.name} FEHLER: ${error.message}`);
        failed++;
      }
    }

    const verifySchema = await table.schema();
    const verifyFieldNames = new Set(verifySchema.fields.map((field) => field.name));
    const stillMissing = columns.filter((column) => !verifyFieldNames.has(column.name));
    const afterRows = await table.countRows();
    if (afterRows !== beforeRows) {
      throw new Error(`Zeilenprüfung fehlgeschlagen: vorher ${beforeRows}, nachher ${afterRows}`);
    }
    if (stillMissing.length > 0) {
      throw new Error(`Spalten fehlen weiterhin: ${stillMissing.map((column) => column.name).join(", ")}`);
    }

    console.log(`[migrate] ${label} VERIFIED: ${added} hinzugefügt, ${failed} Add-Versuche fehlgeschlagen, ${afterRows} Zeilen erhalten.`);
    ok = true;
  } catch (error) {
    console.error(`[migrate] ${label} FEHLER: ${error.message}`);
  } finally {
    try { await table?.close(); } catch { ok = false; }
    if (db) {
      try {
        await db.close();
      } catch (error) {
        console.error(`[migrate] ${label} FEHLER beim Schließen der DB: ${error.message}`);
        ok = false;
      }
    }
  }
  return ok;
}

async function main() {
  const [explicitPath] = parseScriptArgs(process.argv.slice(2), {}, { positionals: 1 }).positionals;
  let selection;
  try {
    selection = explicitPath ? selectExplicitTarget(explicitPath) : selectDefaultTargets(defaultWriter());
  } catch (error) {
    console.error(`[migrate] FEHLER: ${error.message}`);
    process.exit(1);
  }

  const lancedb = await getLanceDB();
  if (selection.skipped.length > 0) console.log(`[migrate] übersprungen, kein Agentenname: ${selection.skipped.join(", ")}`);
  let failed = selection.rejected.length;
  for (const rejection of selection.rejected) {
    console.error(`[migrate] ${rejection.label} FEHLER: ${rejection.error}`);
  }
  for (const target of selection.targets) {
    if (!await migrateTarget(lancedb, target)) failed++;
  }

  console.log(`\n[migrate] Ergebnis: ${selection.targets.length} Ziel(e) geprüft, ${failed} Fehler.`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`[migrate] UNERWARTETER FEHLER: ${err.message}`);
  process.exit(1);
});
