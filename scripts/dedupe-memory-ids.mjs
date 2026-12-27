#!/usr/bin/env node
/**
 * scripts/dedupe-memory-ids.mjs — räumt Zeilenpaare auf, die der alte,
 * nicht-atomare Legacy-Pfad in `MemoryDB.update()` (index.js) hinterlassen
 * hat.
 *
 * Wurzelursache (bereits gefunden, dieses Skript repariert nur die Folgen):
 * bevor LanceDB 0.26.2 `table.update` mitbrachte, machte `update()` ein
 * `delete(id)` gefolgt von `add(updatedRow)`; schlug das `add` fehl, wurde
 * best-effort die alte Zeile wiederhergestellt. Das Problem: der Fehlschlag
 * war manchmal nur ein Client-Timeout, während das `add` serverseitig schon
 * angekommen war. Ergebnis: zwei Zeilen mit derselben id — die aktualisierte
 * und die wiederhergestellte alte. Der Pfad ist seit LanceDB 0.26.2 tot (der
 * moderne In-Place-Zweig über `table.update` wird immer genommen); die
 * letzte betroffene Zeile stammt aus Juli 2026. Dieses Skript räumt nur die
 * Altlast auf, es fasst den Code-Pfad nicht an.
 *
 * Beweislage (main, bernhardine, 2026-09-19): Duplikate kommen ausschließlich
 * paarweise vor, nie in Dreier- oder größeren Gruppen; die Zwillinge teilen
 * sich meist createdAt bis auf die Millisekunde. 74 main-Paare unterscheiden
 * sich nur im vector (ein Re-Embedding-Lauf im März), 64 nur in
 * memoryStrength (Dynamics-Pflege), 45 sind in jedem verglichenen Feld
 * identisch. developer und heisenberg sind sauber.
 *
 * Auswahlregel für die überlebende Zeile eines Paars: das erste Feld, das
 * sich unterscheidet, entscheidet (größerer Wert gewinnt), in der
 * Reihenfolge lastDynamicsAt, lastStrengthenedAt, updatedAt, createdAt,
 * retrievalCount. Sind alle fünf gleich, sind die Zeilen für unsere Zwecke
 * austauschbar — dann gewinnt deterministisch die erste in
 * Tabellenreihenfolge, aber als "arbitrary" gezählt, damit sichtbar bleibt,
 * wie oft die Wahl beliebig war statt begründet.
 *
 * Die Reparatur selbst hat dieselbe nicht-atomare Form wie der Defekt:
 * `delete("id = …")` löscht in LanceDB per Prädikat, trifft also BEIDE
 * Zwillinge; die Zeile muss danach mit `add()` zurückgeschrieben werden. Sie
 * läuft deshalb defensiv: pro Gruppe frisch aus der Tabelle lesen (nicht die
 * Dry-Run-Momentaufnahme von vor Minuten), schreiben, sofort per
 * Read-after-Write verifizieren (Zeilenzahl, text, vector) — kein Vertrauen
 * auf die bloße Abwesenheit einer Exception. Bei jeder Abweichung sofort
 * abbrechen, laut melden, keinen zweiten Versuch unternehmen.
 *
 * Dry-Run ist Standard. `--apply` muss ausdrücklich gesetzt werden.
 *
 * Vor der ersten Reparatur (nur bei `--apply`) schreibt der Lauf einen
 * JSONL-Export jeder betroffenen Zeile (beide Zwillinge, alle Spalten
 * inklusive vollem vector) — ein zusätzliches Sicherheitsnetz neben dem
 * Verzeichnis-Backup der Kontrolle. Ein Verzeichnis-Backup einer laufenden
 * LanceDB kann einen halb geschriebenen Zustand einfangen und stellt nur
 * alles-oder-nichts wieder her; dieser Export liest über die Tabellen-API
 * einen konsistenten Snapshot und lässt jede einzelne betroffene Zeile für
 * sich rekonstruieren.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { openExistingMemories } from "../lib/providers/dimension-guard.js";
import { sqlString } from "../lib/sql-safety.js";
import { ROW_VERSION_FIELDS, rowVersionDifference } from "../lib/memory-columns.js";
import { STORE_SCAN_LIMIT } from "../lib/store-limits.js";
import { configuredWriterRoot, openclawStateDir, readPluginConfigFile } from "../lib/store-location.js";
import { toPlainRow } from "./importance-phase1-reset.mjs";
import { agentsToProcess } from "./lib/agent-tables.mjs";
import { parseScriptArgs } from "./lib/cli-args.mjs";
import { isMain } from "./lib/is-main.mjs";

/** Reihenfolge der Entscheidungsfelder: dieselbe, nach der das Plugin beim Lesen die neuere Fassung nimmt. */
export const SELECTION_FIELD_ORDER = ROW_VERSION_FIELDS;

/**
 * Reine Auswahlregel für genau ein Duplikat-Paar (gleiche id, zwei aktive
 * Zeilen). `rowA` gilt per Konvention des Aufrufers als "zuerst in
 * Tabellenreihenfolge".
 *
 * Sind alle Entscheidungsfelder gleich, sind die Zeilen für unsere Zwecke
 * austauschbar: `rowA` gewinnt deterministisch (derselbe Lauf liefert also
 * immer dasselbe Ergebnis), aber `arbitrary: true` macht das sichtbar, damit
 * der Aufrufer zählen kann, wie oft die Wahl beliebig war statt begründet.
 */
export function selectSurvivingRow(rowA, rowB) {
  const difference = rowVersionDifference(rowA, rowB);
  if (difference) {
    const aWins = difference.order > 0;
    return {
      survivor: aWins ? rowA : rowB,
      discarded: aWins ? rowB : rowA,
      decidedBy: difference.field,
      arbitrary: false,
    };
  }
  return { survivor: rowA, discarded: rowB, decidedBy: null, arbitrary: true };
}

/**
 * Gruppiert aktive Zeilen nach id, in Tabellenreihenfolge. Liefert nur
 * Gruppen mit mehr als einer aktiven Zeile — die eigentlichen Duplikate.
 */
export function findDuplicateGroups(rows) {
  const active = (Array.isArray(rows) ? rows : []).filter(
    (row) => row && String(row.status ?? "active") === "active",
  );
  const byId = new Map();
  for (const row of active) {
    if (!byId.has(row.id)) byId.set(row.id, []);
    byId.get(row.id).push(row);
  }
  return [...byId.values()].filter((group) => group.length > 1);
}

/**
 * ids in mehreren Zeilen, die kein Paar aus genau zwei aktiven Zeilen sind,
 * je mit den Status ihrer Zeilen: Dreiergruppen und jede Gruppe mit einer
 * nicht-aktiven Zeile, auch eine aktive neben einer archivierten. Das Skript
 * fasst sie nicht an: `delete("id = …")` träfe jede dieser Zeilen, und welche
 * bleiben soll, entscheidet die Auswahlregel nur für zwei aktive Fassungen.
 */
export function findUnrepairableIds(rows) {
  const statusesById = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    if (!statusesById.has(row.id)) statusesById.set(row.id, []);
    statusesById.get(row.id).push(String(row.status ?? "active"));
  }
  return [...statusesById]
    .filter(([, statuses]) => statuses.length > 2 || (statuses.length === 2 && statuses.some((status) => status !== "active")))
    .map(([id, statuses]) => ({ id, statuses }));
}

/**
 * Baut den vollständigen Reparaturplan aus einem Zeilen-Snapshot: eine
 * Entscheidung je sauberem Duplikat-Paar, plus die ids, die die Annahmen
 * verletzen und deshalb NICHT angefasst werden. `groupCount` zählt beide;
 * 0 heißt, dass jede id genau einmal vorkommt.
 */
export function buildDedupePlan(rows) {
  const anomalies = findUnrepairableIds(rows);
  const anomalyIds = new Set(anomalies.map((anomaly) => anomaly.id));
  const decisions = findDuplicateGroups(rows)
    .filter((group) => !anomalyIds.has(group[0].id))
    .map((group) => {
      const { survivor, discarded, decidedBy, arbitrary } = selectSurvivingRow(group[0], group[1]);
      return { id: group[0].id, survivor, discarded, decidedBy, arbitrary };
    });
  return { groupCount: decisions.length + anomalies.length, decisions, anomalies };
}

/**
 * Macht eine Zeile JSON-sicher, ohne ihre Bedeutung zu verändern.
 * LanceDB liefert Int64-Spalten aus `toArray()` als JS BigInt zurück —
 * `JSON.stringify` wirft darauf (`Do not know how to serialize a BigInt`,
 * live am eigenen Inspektionsskript gesehen). Und die Vektorspalte kommt als
 * iterierbares Arrow-Objekt, nicht als Array (dieselbe Eigenart, die
 * `toPlainRow` in importance-phase1-reset.mjs vor dem Zurückschreiben
 * entpackt). Beides wird hier in eine rundtrip-feste Form überführt: BigInt
 * → Dezimal-String (welche Spalten im heutigen Schema betroffen sind, steht
 * im Bericht — die Erkennung selbst ist schema-unabhängig, sie prüft den
 * Laufzeittyp, nicht den Spaltennamen), jedes andere iterierbare
 * Nicht-Array (der vector) → echtes Array. Ein Float32-Wert, der als Array
 * von JS-Zahlen (Float64) durch `JSON.stringify`/`JSON.parse` läuft, kommt
 * bitgenau zurück — JS' Number-zu-String-Konvertierung ist rundtrip-treu,
 * und die Aufweitung Float32→Float64 beim Lesen ist verlustfrei.
 *
 * Eine Zahl darf NIE still zu `null` werden: `JSON.stringify(NaN)` und
 * `JSON.stringify(Infinity)` liefern beide klanglos `null` — für ein
 * Skalarfeld (memoryStrength, importance, ...) genauso wie für ein Element
 * mitten in einem 3072-dimensionalen vector, wo genau dieses `null` später
 * beim Zurückschreiben abgelehnt würde. Deshalb wirft diese Funktion, statt
 * eine Backup-Datei auszuliefern, die genau die Werte verschluckt, die sie
 * schützen soll — geprüft für jeden Skalar UND jedes Vektor-Element.
 */
export function toJsonSafeRow(row) {
  const assertFinite = (key, n) => {
    if (!Number.isFinite(n)) {
      throw new Error(`toJsonSafeRow: nicht-endlicher Wert in Spalte "${key}" (${n}) — Export abgebrochen, nichts geschrieben.`);
    }
    return n;
  };
  const out = {};
  for (const [key, value] of Object.entries(row ?? {})) {
    if (typeof value === "bigint") {
      out[key] = value.toString();
    } else if (typeof value === "number") {
      out[key] = assertFinite(key, value);
    } else if (Array.isArray(value)) {
      // Bereits ein Array (z. B. eine Überlebende, deren vector schon vor
      // dem Export entpackt wurde) — trotzdem elementweise prüfen, nicht
      // nur den Arrow-Zweig unten.
      out[key] = value.map((v, i) => (typeof v === "number" ? assertFinite(`${key}[${i}]`, v) : v));
    } else if (value && typeof value !== "string" && typeof value[Symbol.iterator] === "function") {
      out[key] = Array.from(value).map((v, i) => (typeof v === "number" ? assertFinite(`${key}[${i}]`, v) : v));
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * JSONL-Zeilen für den Export: zwei Zeilen je Gruppe (Überlebende und
 * Verworfene), je eine valide JSON-Zeile mit Metadaten (id, Rolle,
 * Entscheidungsgrund) plus der vollständigen Original-Zeile.
 */
export function buildExportLines(decisions) {
  const lines = [];
  for (const d of Array.isArray(decisions) ? decisions : []) {
    for (const [role, row] of [["survivor", d.survivor], ["discarded", d.discarded]]) {
      lines.push(JSON.stringify({
        meta: { id: d.id, role, decidedBy: d.decidedBy, arbitrary: d.arbitrary },
        row: toJsonSafeRow(row),
      }));
    }
  }
  return lines;
}

/** ISO-Zeitstempel ohne Doppelpunkte/Punkte — dateisystemsicher auf allen Plattformen. */
function safeTimestampForFilename(date) {
  return date.toISOString().replace(/[:.]/g, "-");
}

/**
 * Pfad der Export-Datei für einen Agenten. `now` ist injizierbar (Tests,
 * deterministische Dry-Run-Vorschau).
 */
export function buildExportPath({ exportDir, agentId, now = new Date() }) {
  return join(exportDir, `${agentId}-${safeTimestampForFilename(now)}.jsonl`);
}

/**
 * Schreibt den Export — einmalig, bevor irgendetwas repariert wird.
 * Verweigert, eine bestehende Export-Datei zu überschreiben: ein zweiter
 * Lauf darf nie stillschweigend das Sicherheitsnetz eines vorherigen Laufs
 * ersetzen. Schreibt nichts und wirft, wenn die Datei schon existiert —
 * der Aufrufer muss das als Abbruchgrund für den GESAMTEN Lauf behandeln,
 * nicht nur für diesen Agenten.
 */
export function writeExport({ exportDir, agentId, decisions, now = new Date() }) {
  const path = buildExportPath({ exportDir, agentId, now });
  if (existsSync(path)) {
    throw new Error(
      `Export-Datei existiert bereits: ${path} — vorheriger Lauf? Nichts geschrieben, nichts repariert.`,
    );
  }
  mkdirSync(exportDir, { recursive: true });
  const lines = buildExportLines(decisions);
  writeFileSync(path, lines.length > 0 ? `${lines.join("\n")}\n` : "", "utf8");
  return path;
}

/**
 * Liest die Gruppe direkt nach dem Schreiben aus der Tabelle zurück — kein
 * Vertrauen auf die bloße Abwesenheit einer Exception. Erwartet genau eine
 * Zeile mit dieser id, deren text und vector zur beabsichtigten
 * Überlebenden passen.
 */
export async function verifyRepair(table, id, survivor) {
  const rows = await table.query().where(`id = ${sqlString(id)}`).toArray();
  if (rows.length !== 1) {
    return { ok: false, reason: `erwartet genau 1 Zeile nach dem Schreiben, gefunden ${rows.length}` };
  }
  const row = rows[0];
  if (String(row.text ?? "") !== String(survivor.text ?? "")) {
    return { ok: false, reason: "text weicht von der beabsichtigten Überlebenden ab" };
  }
  const gotVector = row.vector ? Array.from(row.vector) : null;
  const wantVector = survivor.vector ? Array.from(survivor.vector) : null;
  if (gotVector || wantVector) {
    if (!gotVector || !wantVector || gotVector.length !== wantVector.length) {
      return { ok: false, reason: "vector fehlt oder hat die falsche Länge" };
    }
    for (let i = 0; i < gotVector.length; i += 1) {
      if (Math.abs(gotVector[i] - wantVector[i]) > 1e-6) {
        return { ok: false, reason: `vector weicht an Index ${i} ab` };
      }
    }
  }
  return { ok: true };
}

/**
 * Repariert genau eine Duplikat-Gruppe (eine id). Liest die Gruppe frisch
 * aus der Tabelle — nicht die Dry-Run-Momentaufnahme, die Kontrolle kann
 * Minuten zwischen Dry-Run und `--apply` verstreichen lassen — trifft die
 * Auswahl auf diesem frischen Stand, löscht per id (trifft beide
 * Zwillinge) und schreibt die Überlebende zurück. Verifiziert sofort danach
 * per Read-after-Write. Wirft bei jeder Abweichung sofort — kein zweiter
 * Versuch, kein Weiterlaufen.
 */
export async function repairGroup(table, id) {
  const fresh = await table.query().where(`id = ${sqlString(id)}`).toArray();
  const freshActive = fresh.filter((row) => String(row.status ?? "active") === "active");
  if (freshActive.length !== 2) {
    throw new Error(
      `${id}: frischer Lesezugriff zeigt ${freshActive.length} aktive Zeile(n) statt 2 — abgebrochen, nichts geschrieben.`,
    );
  }
  if (fresh.length !== freshActive.length) {
    throw new Error(
      `${id}: zusätzliche nicht-aktive Zeile(n) mit derselben id im frischen Lesezugriff — abgebrochen, nichts geschrieben.`,
    );
  }

  const { survivor, decidedBy, arbitrary } = selectSurvivingRow(freshActive[0], freshActive[1]);

  await table.delete(`id = ${sqlString(id)}`);
  await table.add([toPlainRow(survivor)]);

  const verified = await verifyRepair(table, id, survivor);
  if (!verified.ok) {
    throw new Error(
      `${id}: Verifikation nach dem Schreiben fehlgeschlagen — ${verified.reason}. Lauf abgebrochen, kein zweiter Versuch.`,
    );
  }
  return { id, decidedBy, arbitrary };
}

function describeRow(row) {
  return SELECTION_FIELD_ORDER.map((f) => `${f}=${row[f] ?? 0}`).join(" ");
}

function parseArgs(argv) {
  const { values, positionals } = parseScriptArgs(argv, {
    apply: { type: "boolean" }, "base-db-path": { type: "string" }, "export-dir": { type: "string" },
  }, { positionals: Infinity });
  return { apply: values.apply === true, baseDbPath: values["base-db-path"] ?? null, exportDir: values["export-dir"] ?? null, agents: positionals };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stateDir = openclawStateDir();
  const baseDbPath = args.baseDbPath || configuredWriterRoot(readPluginConfigFile(stateDir), stateDir);
  const exportDir = args.exportDir || join(process.cwd(), "dedupe-exports");
  const agentIds = agentsToProcess(args.agents, baseDbPath);

  if (agentIds.length === 0) {
    console.log(
      "Nutzung: node scripts/dedupe-memory-ids.mjs [<agentId> ...] [--apply] [--base-db-path <pfad>] "
      + "[--export-dir <pfad>]",
    );
    console.log(`Keine Agent-IDs übergeben und keine Stores unter ${baseDbPath} gefunden.`);
    return 1;
  }

  const lancedb = await import("@lancedb/lancedb");
  let failed = 0;

  for (const agentId of agentIds) {
    let table;
    try {
      ({ table } = await openExistingMemories(join(baseDbPath, agentId), lancedb));
    } catch (err) {
      console.log(`${agentId}: kein memories-Table (${err?.message || err})`);
      failed += 1;
      continue;
    }

    const rows = await table.query().limit(STORE_SCAN_LIMIT).toArray();
    const plan = buildDedupePlan(rows);

    if (plan.groupCount === 0) {
      // Kein stiller No-Op: eine leere Trefferliste ist entweder ein Store,
      // der schon sauber ist (developer, heisenberg), oder eine falsch
      // getippte Agent-ID, die zufällig einen anderen, sauberen Store trifft.
      // Beides soll sichtbar sein, nicht stillschweigend übersprungen werden.
      console.log(`${agentId}: keine Duplikate gefunden — Lauf verweigert (Tippfehler in der Agent-ID prüfen?)`);
      failed += 1;
      continue;
    }

    const decidedByCounts = {};
    let arbitraryCount = 0;
    for (const d of plan.decisions) {
      if (d.arbitrary) arbitraryCount += 1;
      else decidedByCounts[d.decidedBy] = (decidedByCounts[d.decidedBy] || 0) + 1;
    }

    console.log(
      `${agentId}: ${plan.groupCount} Duplikat-Gruppe(n), ${plan.decisions.length} sauber (Paar), `
      + `${plan.anomalies.length} Anomalie(n)`,
    );
    console.log(`   entschieden durch: ${JSON.stringify(decidedByCounts)} — beliebig (voll gleich): ${arbitraryCount}`);
    if (plan.anomalies.length > 0) {
      console.log(
        `   ACHTUNG: ${plan.anomalies.length} id(s) in mehreren Zeilen sind kein Paar aus zwei aktiven Zeilen. `
        + "Diese werden NICHT angefasst, welche Zeile bleibt, muss von Hand entschieden werden:",
      );
      for (const { id, statuses } of plan.anomalies) console.log(`   - id=${id} status=${statuses.join(",")}`);
    }
    if (plan.decisions.length === 0) {
      console.log("   Kein Paar aus zwei aktiven Zeilen — nichts zu reparieren, nichts geschrieben.");
      failed += 1;
      continue;
    }
    console.log("   Beispiele:");
    for (const d of plan.decisions.slice(0, 5)) {
      console.log(`   - id=${d.id} entschieden durch=${d.decidedBy ?? "(beliebig — erste in Tabellenreihenfolge)"}`);
      console.log(`       behalten:  ${describeRow(d.survivor)}`);
      console.log(`       verworfen: ${describeRow(d.discarded)}`);
    }

    if (!args.apply) {
      const previewPath = buildExportPath({ exportDir, agentId });
      console.log(
        `   Export würde geschrieben nach: ${previewPath} (${plan.decisions.length * 2} Zeilen — `
        + "Zeitstempel wird beim echten Lauf neu gesetzt, kein Schreibzugriff im Dry-Run)",
      );
      console.log("   Dry-Run — mit --apply ausführen");
      continue;
    }

    // Export ZUERST, vor jeder Reparatur — beide Zwillinge jeder betroffenen
    // Gruppe, alle Spalten, als konsistenter Snapshot über die Tabellen-API
    // (kein Verzeichnis-Backup, das einen halb geschriebenen Zustand
    // einfangen könnte). Schlägt der Export fehl (z. B. weil die Datei schon
    // existiert), wird für diesen Agenten und den Rest des Laufs nichts
    // repariert.
    let exportPath;
    try {
      exportPath = writeExport({ exportDir, agentId, decisions: plan.decisions });
    } catch (err) {
      console.log(`   FEHLER beim Export: ${err?.message || err}`);
      console.log(`   ABBRUCH: kein Export geschrieben, keine Gruppe für ${agentId} angefasst.`);
      return 1;
    }
    console.log(`   Export geschrieben: ${exportPath} (${plan.decisions.length * 2} Zeilen)`);

    let repaired = 0;
    for (const d of plan.decisions) {
      try {
        await repairGroup(table, d.id);
        repaired += 1;
      } catch (err) {
        console.log(`   FEHLER: ${err?.message || err}`);
        console.log(
          `   ABBRUCH: ${repaired} von ${plan.decisions.length} Gruppen für ${agentId} repariert, dann gestoppt. `
          + "Restliche Gruppen dieses Stores und alle weiteren Agenten wurden NICHT angefasst.",
        );
        return 1;
      }
    }
    console.log(`   ${agentId}: ${repaired} Gruppe(n) repariert.`);
  }

  return failed > 0 ? 1 : 0;
}

// Nur ausführen, wenn direkt aufgerufen — die Tests importieren die reinen Funktionen.
if (isMain(import.meta.url)) {
  process.exitCode = await main();
}
