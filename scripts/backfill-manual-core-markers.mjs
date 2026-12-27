#!/usr/bin/env node
/**
 * scripts/backfill-manual-core-markers.mjs — rüstet den Core-Schutz für
 * Erinnerungen nach, die der Agent vor 7.3.4 mit `importance = 1.0` markiert hat.
 *
 * `applyDynamicsDefaults` kodiert nur bei neuen Einträgen (`isNew`), deshalb
 * blieben bereits gespeicherte Markierungen wirkungslos: `neverForget = 0`,
 * `memoryClass = "standard"`.
 *
 * Standard ist Dry-Run; `--apply` muss ausdrücklich gesetzt werden. Es werden
 * ausschließlich die Schutzfelder gesetzt — Text, Vektor und Provenienz bleiben
 * unangetastet, und bereits geschützte Zeilen werden nicht angefasst.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { CORE_MEMORY_HALF_LIFE_DAYS, MANUAL_CORE_IMPORTANCE, isLiveRow } from "../lib/memory-dynamics.js";
import { STORE_SCAN_LIMIT } from "../lib/store-limits.js";
import { configuredWriterRoot, openclawStateDir, readPluginConfigFile } from "../lib/store-location.js";
import { listAgentTables } from "./lib/agent-tables.mjs";
import { parseScriptArgs } from "./lib/cli-args.mjs";
import { isMain } from "./lib/is-main.mjs";

/**
 * Zeilen, die der Agent bewusst markiert hat und die den Schutz noch nicht tragen.
 * `neverForget` kommt aus LanceDB als BigInt.
 */
export function selectManualCoreRows(rows = []) {
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!row) return false;
    // 19.09.2026: vorher wurden nur "deleted" und "archived" ausgeschlossen,
    // wodurch "review" durchrutschte — siehe isLiveRow in lib/memory-dynamics.js.
    if (!isLiveRow(row)) return false;
    if (Number(row.importance) < MANUAL_CORE_IMPORTANCE) return false;
    if (String(row.memoryClass ?? "") === "core") return false;
    return Number(row.neverForget ?? 0) === 0;
  });
}

function parseArgs(argv) {
  const { values } = parseScriptArgs(argv, { apply: { type: "boolean" }, "base-db-path": { type: "string" } });
  return { apply: values.apply === true, baseDbPath: values["base-db-path"] ?? null };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stateDir = openclawStateDir();
  const baseDbPath = args.baseDbPath || configuredWriterRoot(readPluginConfigFile(stateDir), stateDir);
  if (!existsSync(baseDbPath)) {
    process.stdout.write(JSON.stringify({ error: `base db path not found: ${baseDbPath}` }, null, 2) + "\n");
    return 1;
  }

  const lancedb = await import("@lancedb/lancedb");
  const { agents, skipped } = listAgentTables(baseDbPath);
  const report = { mode: args.apply ? "apply" : "dry-run", baseDbPath, agents: [], ...(skipped.length ? { skipped } : {}), total: 0, failed: 0 };

  for (const agentId of agents) {
    let table;
    let rows;
    try {
      const db = await lancedb.connect(join(baseDbPath, agentId));
      table = await db.openTable("memories");
      // Fails for a table that has not been opened since before these columns.
      rows = await table.query()
        .select(["id", "importance", "neverForget", "memoryClass", "status"])
        .limit(STORE_SCAN_LIMIT)
        .toArray();
    } catch (err) {
      // Only directories with a table get here, so its cards would silently stay unprotected.
      report.failed += 1;
      report.agents.push({ agentId, error: err?.message || String(err) });
      continue;
    }

    const treffer = selectManualCoreRows(rows);
    if (treffer.length === 0) continue;

    const eintrag = {
      agentId,
      found: treffer.length,
      updated: 0,
      ids: treffer.map((r) => r.id),
    };

    if (args.apply) {
      for (const row of treffer) {
        try {
          await table.update({
            values: {
              memoryClass: "core",
              neverForget: 1,
              coreMemoryScore: 1.0,
              coreMemoryReason: "manual_importance_marker",
              memoryStrength: 1.0,
              halfLifeDays: CORE_MEMORY_HALF_LIFE_DAYS,
              expiresAt: 0,
            },
            where: `id = "${String(row.id)}"`,
          });
          eintrag.updated += 1;
        } catch (err) {
          report.failed += 1;
          eintrag.error = err?.message || String(err);
        }
      }
    }

    report.total += treffer.length;
    report.agents.push(eintrag);
  }

  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  // Fail-closed wie die übrigen Reparaturskripte: ein fehlgeschlagenes Update
  // darf in einem Gate nicht still als Erfolg durchgehen.
  return report.failed > 0 ? 1 : 0;
}

// Nur ausführen, wenn direkt aufgerufen — der Test importiert die reine Auswahl.
if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
