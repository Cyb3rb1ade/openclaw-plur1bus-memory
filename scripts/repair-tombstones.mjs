#!/usr/bin/env node
/**
 * scripts/repair-tombstones.mjs — rekonstruiert Tombstones für frühere
 * Hard Deletes aus vorhandenen Quellen (destructive-ops.jsonl + Archive).
 *
 * Idempotent, nicht destruktiv: erzeugt KEINE Löschung, überschreibt nichts,
 * erfindet keine Inhalte. Standard ist Dry-Run; `--apply` muss ausdrücklich
 * gesetzt werden.
 *
 * Eine Sperre gegen erneutes Speichern entsteht nur aus einem /forget, wie in
 * der Engine. Aus memory_forget wird ein Vermerk ohne Sperre, außer das Protokoll
 * nennt für dieselbe Karte auch ein /forget, davor oder danach. Eine
 * Zusammenführung oder zurückgenommene Aufnahme zählt nicht als Löschung.
 *
 * Quellen (Priorität):
 *   1. destructive-ops.jsonl  → "memory.deleted"-Ereignisse (memoryId, archivePath)
 *      im State-Verzeichnis und in den konfigurierten Workspaces außerhalb,
 *      mit `--workspace` nur in den genannten
 *   2. _archive/*.json        → Karteninhalt für Fingerprint/Scope (via archivePath)
 *
 * Nennt das Protokoll für ein /forget kein Archiv und belegt kein anderes
 * Ereignis den Inhalt, entsteht nur ein Vermerk ohne Sperre: Ein Restore löscht
 * die Karte weiterhin, derselbe Text kann aber erneut gespeichert werden. Der
 * Report nennt sie unter `withoutArchive`.
 *
 * Report: rekonstruiert / übersprungen (Duplikat) / konfliktbehaftet / ohne Inhalt.
 *
 * Exit-Codes: 0 vollständig, 1 Fehler (--apply hat nichts oder nicht alles
 * geschrieben), 2 alles Belegbare geplant oder geschrieben, `withoutArchive`
 * ist nicht leer.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import {
  buildTombstone,
  isValidTombstone,
  appendTombstoneToRegistry,
  listRegistryAgents,
  readRemovals,
  readTombstoneRegistry,
  recordRemoval,
  tombstoneRegistryDir,
} from "../lib/tombstone.js";
import { resolveInside, safeAgentId, safeUuid } from "../lib/sql-safety.js";
import { configuredStoreRoot, openclawStateDir, readHostConfigFile, readPluginConfigFile, realPath } from "../lib/store-location.js";
import { parseScriptArgs } from "./lib/cli-args.mjs";
import { describeAgents } from "./lib/installer-config.mjs";

function parseArgs(argv) {
  const { values } = parseScriptArgs(argv, {
    apply: { type: "boolean" }, "base-db-path": { type: "string" }, "archive-dir": { type: "string" },
    workspace: { type: "string", multiple: true },
  });
  return {
    apply: values.apply === true, baseDbPath: values["base-db-path"] ?? null,
    archiveDir: values["archive-dir"] ?? null, workspaces: values.workspace ?? [],
  };
}

const STATE_DIR = openclawStateDir();
const DEFAULT_ARCHIVE = join(STATE_DIR, "memory", "_archive");

function readJsonl(path) {
  const records = [];
  let corruptLines = 0;
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return { records: [], corruptLines: 0, readError: err?.message || String(err) };
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { corruptLines += 1; }
  }
  return { records, corruptLines };
}

function findDestructiveOpsFiles(root, { required = false } = {}) {
  const results = [];
  const errors = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (!(dir === root && !required && err?.code === "ENOENT")) {
        errors.push({ root: dir, error: err?.message || String(err) });
      }
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name === "destructive-ops.jsonl") results.push(full);
    }
  }
  return { files: results, errors };
}

/**
 * The deletion logs of the workspaces the host configuration names. They may
 * lie anywhere and hold many other files, so only the known path is read.
 */
function findConfiguredWorkspaceLogs() {
  const files = [];
  const searched = [];
  const missing = [];
  const errors = [];
  let agents;
  try {
    agents = describeAgents({ stateDir: STATE_DIR, host: readHostConfigFile(STATE_DIR, undefined, { agents: true, allowInclude: true }) });
  } catch (err) {
    return { files, searched, missing, errors: [{ root: STATE_DIR, error: `${err?.message || String(err)}. The workspaces are unknown, name them with --workspace` }] };
  }
  for (const { id, workspace, problem } of agents) {
    if (!workspace) {
      errors.push({ agent: id, error: `workspace unknown: ${problem}` });
      continue;
    }
    if (searched.includes(workspace) || missing.includes(workspace)) continue;
    try {
      readdirSync(workspace);
      searched.push(workspace);
      const log = join(workspace, ".adaptive-learning", "destructive-ops.jsonl");
      if (statSync(log, { throwIfNoEntry: false })) files.push(log);
    } catch (err) {
      if (err?.code === "ENOENT") missing.push(workspace);
      else errors.push({ root: workspace, error: err?.message || String(err) });
    }
  }
  return { files, searched, missing, errors };
}

function findArchiveJsonFiles(archiveDir, { required = false } = {}) {
  const results = [];
  const errors = [];
  const stack = [archiveDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (!(dir === archiveDir && !required && err?.code === "ENOENT")) {
        errors.push({ root: dir, error: err?.message || String(err) });
      }
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith(".json")) results.push(full);
    }
  }
  return { files: results, errors };
}

// Kollisionsbewusste Namenszuordnung: ein Basename darf nur dann verwendet
// werden, wenn er eindeutig ist. Bei mehrdeutigen Dateinamen wird nicht geraten.
function archiveByFilenameMap(files) {
  const map = new Map();
  const collisions = new Set();
  for (const file of files) {
    const name = basename(file);
    if (map.has(name)) {
      collisions.add(name);
      map.delete(name);
    } else if (!collisions.has(name)) {
      map.set(name, file);
    }
  }
  return { map, collisions };
}

const OWNERSHIP_FIELDS = Object.freeze([
  "scope",
  "workspaceId",
  "workspaceKey",
  "ownerUserId",
]);

function hasOwnField(value, field) {
  return Object.prototype.hasOwnProperty.call(value, field)
    && value[field] !== undefined
    && value[field] !== null;
}

function normalizedOwnershipField(value, field) {
  if (field === "scope") return String(value?.scope || "agent-private");
  return String(value?.[field] || "");
}

/**
 * Verify that archive evidence belongs to the delete event and its registry
 * target. Missing legacy bindings are tolerated only when no contradiction is
 * present; supplied bindings must match exactly.
 *
 * @param {{event: object, card: object, memoryId: string, agentId: string}} args
 * @returns {string|null} Conflict reason, or null for compatible evidence.
 */
function archiveBindingConflict({ event, card, memoryId, agentId }) {
  if (String(card.id || "") !== memoryId) return "archive_memory_id_mismatch";

  const cardCanonicalOriginId = String(card.canonicalOriginId || card.id || "");
  if (!cardCanonicalOriginId) return "archive_canonical_origin_missing";
  if (event.canonicalOriginId !== undefined
    && event.canonicalOriginId !== null
    && String(event.canonicalOriginId || "") !== cardCanonicalOriginId) {
    return "archive_canonical_origin_mismatch";
  }
  // An event without its historical origin binding may only use a card whose
  // origin is unambiguous from the event's memory id.
  if ((!event.canonicalOriginId || String(event.canonicalOriginId) === "")
    && cardCanonicalOriginId !== memoryId) {
    return "archive_canonical_origin_unconfirmed";
  }

  const cardAgentId = String(card.agentId || "");
  if (cardAgentId && cardAgentId !== agentId) return "archive_agent_mismatch";
  const cardStoredBy = String(card.storedBy || "");
  if (cardStoredBy && cardStoredBy !== agentId) return "archive_stored_by_mismatch";

  if (hasOwnField(event, "storedBy")) {
    const eventStoredBy = String(event.storedBy || "");
    if (!eventStoredBy || eventStoredBy !== agentId || cardStoredBy !== eventStoredBy) {
      return "archive_stored_by_mismatch";
    }
  }

  const hasOwnershipTarget = OWNERSHIP_FIELDS.some((field) => hasOwnField(event, field));
  if (hasOwnershipTarget) {
    for (const field of OWNERSHIP_FIELDS) {
      if (normalizedOwnershipField(event, field) !== normalizedOwnershipField(card, field)) {
        return `archive_${field}_mismatch`;
      }
    }
  }
  return null;
}

function resolveArchiveCandidate(archiveDir, candidate) {
  try {
    return resolveInside(archiveDir, candidate);
  } catch {
    return null;
  }
}

/**
 * Read every existing registry without repairing torn tails. Apply must not
 * mutate one registry while a different registry or filename is invalid.
 *
 * @param {string} baseDbPath
 * @returns {{byAgent: Map<string, {tombstones: Array<object>, noted: Set<string>}>, errors: Array<object>}}
 */
function readRegistriesForPlan(baseDbPath) {
  const byAgent = new Map();
  const errors = [];
  let agents;
  try {
    agents = listRegistryAgents(baseDbPath);
  } catch (err) {
    errors.push({ registryDir: tombstoneRegistryDir(baseDbPath), error: err?.message || String(err) });
    return { byAgent, errors };
  }

  for (const agent of agents) {
    let safeAgent;
    try {
      safeAgent = safeAgentId(agent);
    } catch {
      errors.push({ agent, error: "invalid registry filename" });
      continue;
    }
    let registry;
    let notes;
    try {
      registry = readTombstoneRegistry(baseDbPath, safeAgent, { repairTornTail: false });
      notes = readRemovals(baseDbPath, safeAgent, { repairTornTail: false });
    } catch (err) {
      errors.push({ agent: safeAgent, error: err?.message || String(err) });
      continue;
    }
    const damaged = [registry, notes].filter((source) => !source.ok || source.corruptLines > 0);
    for (const source of damaged) {
      errors.push({ agent: safeAgent, error: source.ok ? `corrupt registry lines: ${source.corruptLines}` : source.readError });
    }
    if (damaged.length === 0) byAgent.set(safeAgent, { tombstones: registry.tombstones, noted: notes.seen });
  }
  return { byAgent, errors };
}

function hasCommittedOrigin(tombstones, ...originIds) {
  const ids = new Set(originIds.filter((id) => typeof id === "string" && id.length > 0));
  return tombstones.some((tombstone) => tombstone.status === "committed"
    && (ids.has(tombstone.canonicalOriginId) || ids.has(tombstone.memoryId)));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseDbPath = args.baseDbPath || configuredStoreRoot(readPluginConfigFile(STATE_DIR), STATE_DIR);
  const archiveDir = args.archiveDir || DEFAULT_ARCHIVE;

  const sourceErrors = [];
  const workspaceRoots = args.workspaces.length
    ? args.workspaces.map((root) => ({ root, required: true }))
    : [{ root: STATE_DIR, required: false }];
  const destructiveOpsFiles = [];
  for (const { root, required } of workspaceRoots) {
    const discovery = findDestructiveOpsFiles(root, { required });
    destructiveOpsFiles.push(...discovery.files);
    sourceErrors.push(...discovery.errors);
  }
  const searchedWorkspaces = workspaceRoots.map(({ root }) => root);
  const missingWorkspaces = [];
  if (!args.workspaces.length) {
    const configured = findConfiguredWorkspaceLogs();
    const known = new Set(destructiveOpsFiles.map((file) => realPath(file)));
    destructiveOpsFiles.push(...configured.files.filter((file) => !known.has(realPath(file)) && known.add(realPath(file))));
    searchedWorkspaces.push(...configured.searched);
    missingWorkspaces.push(...configured.missing);
    sourceErrors.push(...configured.errors);
  }

  const archiveDiscovery = findArchiveJsonFiles(archiveDir, { required: args.archiveDir !== null });
  const archiveFiles = archiveDiscovery.files;
  sourceErrors.push(...archiveDiscovery.errors);
  const { map: archiveByName, collisions: archiveNameCollisions } = archiveByFilenameMap(archiveFiles);
  const { byAgent: existingRegistries, errors: registryErrors } = readRegistriesForPlan(baseDbPath);

  const planned = [];
  const skipped = [];
  const conflicted = [];
  const missingContent = [];
  const unacceptableEvents = [];
  const withoutArchive = new Map();
  const applyErrors = [];
  let corruptLines = 0;
  let failedEventsSkipped = 0;
  let unconfirmedEventsSkipped = 0;
  const plannedOrigins = new Map();
  // Deletions without a block. A /forget of the same card replaces them, wherever it stands in the log.
  const plannedNotes = new Map();

  // Whitelist: NUR explizit bestätigte oder klar definierte historische Events
  // (ohne result-Feld) werden als committed rekonstruiert. attempted, failed und
  // unbekannte/unbestätigte Zustände werden übersprungen und gemeldet.
  // `recovered` schreibt die Engine, wenn sie ein /forget nach einem Absturz abschließt.
  const RECONSTRUCTABLE_RESULTS = new Set(["committed", "already_tombstoned", "recovered"]);
  // Alte Ereignisse ohne `source` stammen aus /forget.
  const BLOCKING_SOURCES = new Set([undefined, "telegram_forget"]);
  const NOTED_SOURCES = new Set(["memory_forget", "wiki.delete"]);

  const parsedFiles = destructiveOpsFiles.map((opsFile) => ({ opsFile, parsedFile: readJsonl(opsFile) }));
  // A card that a later attempt deleted needs no operator for the failed one.
  const cardKey = (event) => `${event.agentId}/${event.memoryId}`;
  const succeeded = new Set(parsedFiles.flatMap(({ parsedFile }) => parsedFile.records)
    .filter((event) => event?.event === "memory.deleted"
      && (BLOCKING_SOURCES.has(event.source) || NOTED_SOURCES.has(event.source))
      && (event.result === undefined || RECONSTRUCTABLE_RESULTS.has(event.result)))
    .map(cardKey));
  // Also one that failed or stayed uncertain: it may have deleted the card, and up to 7.29.3 the repeated /forget named no archive.
  // A /forget of a card that memory_forget had deleted never names one. The archives of a /forget come first, the newest of them ahead.
  const archivedBy = Map.groupBy([BLOCKING_SOURCES, NOTED_SOURCES].flatMap((sources) => parsedFiles
    .flatMap(({ parsedFile }) => parsedFile.records)
    .filter((event) => event?.event === "memory.deleted" && sources.has(event.source)
      && event.archivePath && typeof event.archivePath === "string")
    .reverse()), cardKey);
  const readCard = (file) => {
    try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
  };
  const reconstruct = ({ memoryId, agentId }, card, archiveRef, deletedAt) => buildTombstone({
    card: { ...card, id: memoryId },
    agentId,
    actor: "repair-tombstones",
    actorType: "system",
    reason: "reconstructed from destructive-ops.jsonl + archive",
    sourceOp: "migration_reconstruction",
    archiveRef,
    previousVersion: String(card.previousVersion || ""),
    deletedAt: deletedAt || new Date().toISOString(),
  });

  for (const { opsFile, parsedFile } of parsedFiles) {
    const { records, corruptLines: fileCorrupt } = parsedFile;
    if (parsedFile.readError) {
      sourceErrors.push({ file: opsFile, error: parsedFile.readError });
      continue;
    }
    corruptLines += fileCorrupt;
    for (const event of records) {
      if (!event || typeof event !== "object" || Array.isArray(event)) {
        const detail = { file: opsFile, reason: "invalid event record" };
        unacceptableEvents.push(detail);
        conflicted.push(detail);
        continue;
      }
      if (event.event !== "memory.deleted") continue;
      if (!BLOCKING_SOURCES.has(event.source) && !NOTED_SOURCES.has(event.source)) {
        skipped.push({ memoryId: event.memoryId, agentId: event.agentId, reason: "not_a_user_deletion" });
        continue;
      }
      const memoryId = event.memoryId;
      const agentId = event.agentId;
      const archivePath = event.archivePath;
      if (!memoryId || !agentId) {
        const detail = { memoryId, agentId, reason: "missing memoryId/agent" };
        conflicted.push(detail);
        unacceptableEvents.push(detail);
        continue;
      }
      try {
        safeUuid(memoryId);
        safeAgentId(agentId);
      } catch {
        const detail = { memoryId, agentId, reason: "invalid id/agent" };
        conflicted.push(detail);
        unacceptableEvents.push(detail);
        continue;
      }

      const { tombstones: existing, noted } = existingRegistries.get(agentId) || { tombstones: [], noted: new Set() };
      if (hasCommittedOrigin(existing, memoryId)) {
        skipped.push({ memoryId, agentId, reason: "already_tombstoned" });
        continue;
      }
      const origins = plannedOrigins.get(agentId) || new Set();
      if (origins.has(memoryId)) {
        skipped.push({ memoryId, agentId, reason: "already_tombstoned" });
        continue;
      }

      const reconstructable = event.result === undefined || RECONSTRUCTABLE_RESULTS.has(event.result);
      if (!reconstructable && (noted.has(memoryId) || succeeded.has(cardKey(event)))) {
        skipped.push({ memoryId, agentId, reason: noted.has(memoryId) ? "already_noted" : "deleted_by_another_event" });
        continue;
      }
      if (event.result === "failed") {
        failedEventsSkipped += 1;
        const detail = { memoryId: event.memoryId, agentId: event.agentId, reason: "failed_event" };
        skipped.push(detail);
        unacceptableEvents.push(detail);
        continue;
      }
      if (!reconstructable) {
        unconfirmedEventsSkipped += 1;
        const detail = {
          memoryId: event.memoryId,
          agentId: event.agentId,
          reason: `unconfirmed_result:${event.result}`,
        };
        skipped.push(detail);
        unacceptableEvents.push(detail);
        continue;
      }
      if (NOTED_SOURCES.has(event.source)) {
        if (noted.has(memoryId)) {
          skipped.push({ memoryId, agentId, reason: "already_noted" });
          continue;
        }
        if (plannedNotes.has(cardKey(event))) skipped.push({ memoryId, agentId, reason: "already_noted" });
        else plannedNotes.set(cardKey(event), { memoryId, agentId, removal: { memoryId, source: event.source } });
        continue;
      }

      // Karteninhalt aus dem Archiv laden (für Fingerprint/Scope). Der
      // explizite archivePath wird kanonisch innerhalb des Archivroots
      // aufgeloest; das blockiert auch Symlink-Escapes. Basename-Fallback nur
      // bei Eindeutigkeit und ebenfalls nur nach derselben Pruefung.
      let archiveFile = null;
      if (archivePath !== undefined && archivePath !== null && typeof archivePath !== "string") {
        const detail = { memoryId, agentId, reason: "invalid archive path" };
        missingContent.push(detail);
        unacceptableEvents.push(detail);
        continue;
      }
      if (archivePath) {
        archiveFile = resolveArchiveCandidate(archiveDir, archivePath);
        if (!archiveFile) {
          const detail = {
            memoryId,
            agentId,
            archivePath,
            reason: "archive path outside archive dir",
          };
          conflicted.push(detail);
          unacceptableEvents.push(detail);
          continue;
        }
        if (!existsSync(archiveFile)) {
          const name = basename(archiveFile);
          if (archiveNameCollisions.has(name)) {
            const detail = { memoryId, agentId, reason: "archive_filename_collision" };
            conflicted.push(detail);
            unacceptableEvents.push(detail);
            continue;
          }
          const fallback = archiveByName.get(name) || null;
          archiveFile = fallback ? resolveArchiveCandidate(archiveDir, fallback) : null;
          if (fallback && !archiveFile) {
            const detail = {
              memoryId,
              agentId,
              archivePath,
              reason: "archive path outside archive dir",
            };
            conflicted.push(detail);
            unacceptableEvents.push(detail);
            continue;
          }
        }
      } else {
        // Up to 7.29.3 a repeated /forget did not name the archive of the first one. Another event of the card may.
        withoutArchive.set(cardKey(event), event);
        continue;
      }
      const card = archiveFile && existsSync(archiveFile) ? readCard(archiveFile) : null;
      if (!card || typeof card.text !== "string" || !card.text) {
        const detail = { memoryId, agentId, reason: "archive content unavailable" };
        missingContent.push(detail);
        unacceptableEvents.push(detail);
        continue;
      }

      const bindingConflict = archiveBindingConflict({ event, card, memoryId, agentId });
      if (bindingConflict) {
        const detail = { memoryId, agentId, archivePath: archiveFile, reason: bindingConflict };
        conflicted.push(detail);
        unacceptableEvents.push(detail);
        continue;
      }

      const canonicalOriginId = String(card.canonicalOriginId || card.id || memoryId);
      if (hasCommittedOrigin(existing, memoryId, canonicalOriginId) || origins.has(canonicalOriginId)) {
        skipped.push({ memoryId, agentId, reason: "already_tombstoned" });
        continue;
      }
      const tombstone = reconstruct(event, card, archiveFile || archivePath || "", event.timestamp);

      if (!isValidTombstone(tombstone, agentId)) {
        const detail = { memoryId, agentId, reason: "invalid reconstructed tombstone" };
        conflicted.push(detail);
        unacceptableEvents.push(detail);
        continue;
      }

      origins.add(memoryId);
      origins.add(canonicalOriginId);
      plannedOrigins.set(agentId, origins);
      planned.push({ memoryId, agentId, tombstone });
    }
  }

  /** The block of a /forget that names no archive, from one that another event of the card names. */
  const reconstructElsewhere = (event) => {
    const { memoryId, agentId } = event;
    for (const other of archivedBy.get(cardKey(event)) ?? []) {
      const named = resolveArchiveCandidate(archiveDir, other.archivePath);
      const moved = named && !existsSync(named) && archiveByName.get(basename(named));
      const file = moved ? resolveArchiveCandidate(archiveDir, moved) : named;
      const card = file && readCard(file);
      // An archive that does not prove the content leaves the card without one, as before.
      if (!card?.text || typeof card.text !== "string" || archiveBindingConflict({ event, card, memoryId, agentId })) continue;
      // memory_forget blocks nothing, the text counts as forgotten since the /forget.
      const deletedAt = BLOCKING_SOURCES.has(other.source) && other.timestamp || event.timestamp;
      const tombstone = reconstruct(event, card, file, deletedAt);
      if (isValidTombstone(tombstone, agentId)) return tombstone;
    }
    return null;
  };
  for (const [key, event] of withoutArchive) {
    const { memoryId, agentId } = event;
    if (plannedOrigins.get(agentId)?.has(memoryId)) {
      withoutArchive.delete(key);
      skipped.push({ memoryId, agentId, reason: "already_tombstoned" });
      continue;
    }
    const tombstone = reconstructElsewhere(event);
    if (tombstone) {
      withoutArchive.delete(key);
      planned.push({ memoryId, agentId, tombstone });
    } else if (!plannedNotes.has(key) && !existingRegistries.get(agentId)?.noted.has(memoryId)) {
      planned.push({ memoryId, agentId, removal: { memoryId, source: "telegram_forget" } });
    }
  }
  const blocked = new Set(planned.filter((item) => item.tombstone).map(cardKey));
  for (const [key, note] of plannedNotes) {
    if (blocked.has(key)) skipped.push({ memoryId: note.memoryId, agentId: note.agentId, reason: "already_tombstoned" });
    else planned.push(note);
  }

  const validationFailed = sourceErrors.length > 0
    || registryErrors.length > 0
    || conflicted.length > 0
    || missingContent.length > 0
    || unacceptableEvents.length > 0
    || corruptLines > 0;
  const reconstructed = [];
  if (!args.apply || !validationFailed) {
    if (!args.apply) {
      reconstructed.push(...planned);
    } else {
      for (const item of planned) {
        try {
          if (item.removal) recordRemoval(baseDbPath, item.agentId, item.removal);
          else appendTombstoneToRegistry(baseDbPath, item.agentId, item.tombstone);
          reconstructed.push(item);
        } catch (err) {
          applyErrors.push({
            memoryId: item.memoryId,
            agentId: item.agentId,
            error: err?.message || String(err),
          });
        }
      }
    }
  }

  const report = {
    mode: args.apply ? "apply" : "dry-run",
    registryDir: tombstoneRegistryDir(baseDbPath),
    searchedWorkspaces,
    missingWorkspaces,
    reconstructed: reconstructed.length,
    planned: planned.length,
    withoutBlock: planned.filter((item) => item.removal).length,
    skipped: skipped.length,
    conflicted: conflicted.length,
    missingContent: missingContent.length,
    withoutArchive: [...withoutArchive.values()].map(({ memoryId, agentId }) => ({ memoryId, agentId })),
    corruptLines,
    failedEventsSkipped,
    unconfirmedEventsSkipped,
    registryErrors,
    sourceErrors,
    unacceptableEvents,
    applyErrors,
    reconstructedIds: reconstructed.map((r) => r.memoryId),
    plannedIds: planned.map((r) => r.memoryId),
    skippedDetails: skipped,
    conflictedDetails: conflicted,
    missingContentDetails: missingContent,
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");

  // No registry write occurs until every source, existing registry, event,
  // archive, and planned tombstone has passed validation.
  if (validationFailed || applyErrors.length > 0) return 1;
  if (withoutArchive.size === 0) return 0;
  process.stderr.write(`repair-tombstones: not complete. The log names no archive for ${withoutArchive.size} forgotten memories (withoutArchive). `
    + "A restore deletes them by their ID, but the same text can be stored again.\n");
  return 2;
}

process.exitCode = main();
