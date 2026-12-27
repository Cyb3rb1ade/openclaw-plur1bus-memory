/**
 * lib/tombstone.js — kanonischer Tombstone-Vertrag für PLUR1BUS.
 *
 * Ein `/forget` entfernt eine Erinnerung NICHT physisch. Stattdessen wird die
 * LanceDB-Zeile soft-deleted (`status="deleted"`, `epistemicStatus="invalidated"`)
 * und ein dauerhafter, versionierter Tombstone persistiert:
 *
 *   - in-place als `tombstone`-JSON-Spalte auf der gelöschten Zeile, und
 *   - zusätzlich in einer append-only JSONL-Registry (überlebt Restore,
 *     Migration und Re-Embedding und ist per Content-Fingerprint abfragbar).
 *
 * Der Tombstone dupliziert niemals sensible Inhalte — er speichert nur
 * normalisierte Fingerprints statt Klartext.
 */

import { randomUUID, createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, appendFileSync, statSync, truncateSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { appendDestructiveOpLog, safeAgentId, safeUuid, safeStatus } from "./sql-safety.js";
import { withRegistryLock } from "./registry-lock.js";
import { makeBoundedCache } from "./bounded-cache.js";
import { groupSpeakerBody } from "./group-speaker-context.js";

/**
 * Geparste Registry je Datei. Validiert über `mtimeMs` + Größe — beide
 * Schreibpfade (Append, Torn-Tail-Kürzung) ändern beides, eine zusätzliche
 * Invalidierung ist deshalb nicht nötig.
 *
 * Grund: `findBlockingTombstoneForCapture` läuft synchron auf dem
 * memory_store-Hotpath und las zuvor bei JEDER Erfassung die vollständige,
 * append-only wachsende Datei neu ein und parste sie zeilenweise.
 */
const registryCache = makeBoundedCache(50);

export const TOMBSTONE_SCHEMA_VERSION = 1;

export const TOMBSTONE_SOURCE_OPS = Object.freeze([
  "forget",
  "memory_forget",
  "obsidian_tombstone",
  "neo_tombstone",
  "migration_reconstruction",
  "restore",
]);

export const TOMBSTONE_STATUSES = Object.freeze(["attempted", "committed", "failed"]);

/**
 * Normalisiert Text für einen stabilen Content-Fingerprint. Konservativ:
 * nur NFKC + lowercase + Whitespace-Kollaps — erlaubt exakte, normalisierte
 * Übereinstimmung ohne semantische Aggressivität.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeContentForFingerprint(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * SHA-256-Fingerprint des normalisierten Inhalts.
 *
 * @param {string} text
 * @returns {string} 64-stelliger Hex-String.
 */
export function contentFingerprint(text) {
  return createHash("sha256").update(normalizeContentForFingerprint(text)).digest("hex");
}

/**
 * Fingerprint of what a card says. A group statement counts without its
 * speaker header.
 * @param {object} card
 * @returns {string}
 */
export function cardFingerprint(card) {
  const text = card?.origin === "group" ? groupSpeakerBody(card) : card?.text;
  return contentFingerprint(String(text || card?.summary || ""));
}

/**
 * Stabile kanonische Ursprungs-ID einer Karte.
 *
 * @param {object} card
 * @returns {string}
 */
export function resolveCanonicalOriginId(card = {}) {
  return String(card?.canonicalOriginId || card?.id || "");
}

/**
 * Baut einen kanonischen Tombstone aus einer Karte + Löschkontext.
 * Der Fingerprint einer Gruppenaussage folgt ihrem Text ohne Sprecherkopf.
 *
 * @param {object} args
 * @returns {object}
 */
export function buildTombstone({
  card,
  agentId,
  actor,
  actorType = "human",
  reason = "",
  sourceOp = "forget",
  archiveRef = "",
  previousVersion = "",
  previousVersions = [],
  refs = {},
  deletedAt = new Date().toISOString(),
}) {
  const safeAgent = safeAgentId(agentId || "default");
  const memoryId = safeUuid(card?.id);
  return {
    schemaVersion: TOMBSTONE_SCHEMA_VERSION,
    tombstoneId: randomUUID(),
    memoryId,
    canonicalOriginId: resolveCanonicalOriginId(card),
    agentId: safeAgent,
    scope: String(card?.scope || "agent-private"),
    workspaceId: String(card?.workspaceId || card?.workspaceKey || ""),
    workspaceKey: String(card?.workspaceKey || ""),
    ownerUserId: String(card?.ownerUserId || ""),
    storedBy: String(card?.storedBy || ""),
    deletedAt,
    actor: String(actor || ""),
    actorType: String(actorType || "human"),
    reason: String(reason || "").slice(0, 500),
    sourceOp,
    archiveRef: String(archiveRef || ""),
    previousVersion: String(previousVersion || previousVersions[0] || ""),
    contentFingerprint: cardFingerprint(card),
    sourceFingerprint: String(card?.sourceTurnId || card?.evidenceQuote || "")
      ? createHash("sha256").update(String(card?.sourceTurnId || card?.evidenceQuote || "")).digest("hex")
      : "",
    refs: { ...(refs && typeof refs === "object" ? refs : {}), ...(previousVersions.length > 1 ? { previousVersions } : {}) },
    status: "committed",
  };
}

/**
 * Prüft, ob ein Tombstone die Speicherung einer gleichlautenden Erinnerung im
 * selben autorisierten Scope blockiert. Scope-gebunden: ein Tombstone aus
 * Agent A / Workspace W / User U blockiert nur genau diesen Scope.
 *
 * @param {object} tombstone
 * @param {object} ctx — { agentId, scope, workspaceIdentity, ownerUserId }
 * @returns {boolean}
 */
export function tombstoneBlocksCapture(tombstone = {}, ctx = {}) {
  if (!tombstone || tombstone.status === "failed") return false;
  if (String(tombstone.agentId || "") !== String(ctx?.agentId || "")) return false;
  const scope = String(tombstone.scope || "agent-private");
  const ctxScope = String(ctx?.scope || "agent-private");
  if (scope === "agent-private") {
    // Exakte Scope-Typ-Bindung: agent-private blockiert NUR agent-private.
    return ctxScope === "agent-private";
  }
  if (scope === "workspace") {
    if (ctxScope !== "workspace") return false;
    const tombWorkspace = tombstone.workspaceId || tombstone.workspaceKey || "";
    const ctxWorkspace = ctx?.workspaceIdentity || ctx?.workspaceKey || "";
    return Boolean(tombWorkspace) && tombWorkspace === ctxWorkspace;
  }
  if (scope === "user") {
    if (ctxScope !== "user") return false;
    const tombUser = tombstone.ownerUserId || "";
    const ctxUser = ctx?.ownerUserId || ctx?.userPrincipal || "";
    return Boolean(tombUser) && tombUser === ctxUser;
  }
  // Unbekannter Scope → fail-closed blockieren (konservativ).
  return true;
}

/**
 * Prüft die Registry auf bestätigte und offene menschliche Löschungen, die eine
 * gleichlautende Neuerfassung im selben Scope blockiert.
 *
 * Fail-closed: Lesefehler oder beschädigte JSONL-Zeilen werden NICHT als
 * „kein Tombstone vorhanden" interpretiert, sondern blockieren konservativ
 * (die Referenz wird mit `_blockReason` diagnostiziert zurückgegeben).
 *
 * Es werden ALLE committed Tombstones mit passendem Fingerprint geprüft,
 * nicht nur der global neueste — ein Workspace-Tombstone darf nicht durch einen
 * späteren agent-private-Tombstone „verdeckt" werden.
 *
 * @param {string} baseDbPath
 * @param {object} opts — { agentId, text, scope, workspaceIdentity, ownerUserId }
 * @returns {object|null} Blockierender Tombstone oder null.
 */
export function findBlockingTombstoneForCapture(baseDbPath, opts = {}) {
  const text = String(opts?.text || "");
  if (!text) return null;
  const agentId = opts?.agentId || "";
  const result = readTombstoneRegistry(baseDbPath, agentId);
  if (!result.ok) {
    return {
      schemaVersion: TOMBSTONE_SCHEMA_VERSION,
      memoryId: "",
      canonicalOriginId: "",
      agentId,
      scope: "agent-private",
      status: "committed",
      contentFingerprint: "",
      _blockReason: "registry_read_error",
      _diagnostic: result.readError,
    };
  }
  if (result.corruptLines > 0) {
    return {
      schemaVersion: TOMBSTONE_SCHEMA_VERSION,
      memoryId: "",
      canonicalOriginId: "",
      agentId,
      scope: "agent-private",
      status: "committed",
      contentFingerprint: "",
      _blockReason: "registry_corrupt_lines",
      // Aufgeschlüsselt, damit ein künftiger Schema-Bump (vollständiges JSON,
      // das die Validierung nicht besteht) an einer Logzeile erkennbar ist und
      // nicht wie eine kaputte Datei aussieht.
      _diagnostic: `corrupt lines: ${result.corruptLines}`
        + ` (unparseable: ${result.corruptDetail?.unparseable ?? 0},`
        + ` invalid: ${result.corruptDetail?.invalid ?? 0})`,
    };
  }
  const fingerprint = contentFingerprint(text);
  const pending = new Map();
  for (const tombstone of result.tombstones) {
    if (tombstone.contentFingerprint !== fingerprint) continue;
    if (tombstone.sourceOp === "forget" && tombstone.status === "attempted") pending.set(tombstone.tombstoneId, tombstone);
    else pending.delete(tombstone.tombstoneId);
    if (tombstone.status === "committed" && tombstoneBlocksCapture(tombstone, opts)) return tombstone;
  }
  for (const tombstone of pending.values()) {
    if (tombstoneBlocksCapture(tombstone, opts)) return tombstone;
  }
  return null;
}

// ─── Append-only Registry ──────────────────────────────────────────────────

/**
 * Registry-Verzeichnis: Geschwister des LanceDB-Stammverzeichnisses, damit ein
 * Snapshot-Restore (rm+cp des lancedb-namespaced) die Registry nicht löscht.
 *
 * @param {string} baseDbPath
 * @returns {string}
 */
export function tombstoneRegistryDir(baseDbPath) {
  return join(dirname(String(baseDbPath || "")), "_tombstones");
}

// Not `.jsonl`: earlier versions take every such file for an agent's registry.
const REMOVALS_SUFFIX = ".removals.log";

function registryFile(baseDbPath, agentId, suffix = ".jsonl") {
  const safeAgent = safeAgentId(agentId);
  return join(tombstoneRegistryDir(baseDbPath), `${safeAgent}${suffix}`);
}

/**
 * Ablage für beweissicher ausgelagerte Fragmente abgebrochener Appends.
 *
 * Endet BEWUSST nicht auf `.jsonl`: `reapply-tombstones.mjs` leitet die
 * Agent-Liste aus den Dateinamen im Registry-Verzeichnis ab und würde sonst
 * einen Phantom-Agenten `<agent>.corrupt` erfinden und das Restore
 * fail-closed abbrechen.
 *
 * @param {string} registryPath Pfad der zugehörigen Registry-Datei.
 * @returns {string}
 */
export function quarantineFileForRegistry(registryPath) {
  return `${String(registryPath).replace(/\.(?:jsonl|log)$/, "")}.corrupt.log`;
}

/**
 * Hängt einen Tombstone atomar an die append-only Registry an.
 *
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {object} tombstone
 * @returns {string} Pfad der Registry-Datei.
 */
export function appendTombstoneToRegistry(baseDbPath, agentId, tombstone) {
  return appendRegistryLine(registryFile(baseDbPath, agentId), agentId, tombstone, isValidTombstone);
}

function appendRegistryLine(file, agentId, record, isValid) {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // Unter demselben Lock wie die Torn-Tail-Reparatur: endet die Datei auf einem
  // abgebrochenen Append, würde ein blindes O_APPEND die neue Zeile an das
  // Fragment kleben und damit aus einem reparierbaren Rest echte Korruption
  // machen. Erst auslagern, dann anhängen.
  withRegistryLock(`${file}.lock`, () => {
    let lead = "";
    if (existsSync(file)) {
      repairTornTailLocked(file, safeAgentId(agentId), isValid);
      // A complete last record may lack only its newline; appending right after it would destroy both.
      const current = readFileSync(file);
      if (current.length > 0 && current.at(-1) !== 0x0a) lead = "\n";
    }
    appendFileSync(file, `${lead}${JSON.stringify(record)}\n`, "utf8");
  });
  return file;
}

function isValidRemoval(parsed, agentId) {
  try {
    if (parsed?.schemaVersion !== TOMBSTONE_SCHEMA_VERSION || parsed.agentId !== agentId) return false;
    safeUuid(parsed.memoryId);
    if (parsed.replacedBy) safeUuid(parsed.replacedBy);
    return ["removed", "restored"].includes(parsed.status) && Array.isArray(parsed.previousVersions);
  } catch {
    return false;
  }
}

/**
 * Whether a parsed line of a registry file is a record that its reader accepts.
 * @param {string} name File name in the registry directory
 * @param {object} record
 * @returns {boolean}
 */
export function isRegistryRecord(name, record) {
  return name.endsWith(REMOVALS_SUFFIX) ? isValidRemoval(record, name.slice(0, -REMOVALS_SUFFIX.length))
    : isValidTombstone(record, name.replace(/\.jsonl$/, ""));
}

/**
 * Note a deletion that must survive a restore but must not block the content
 * from being stored again: `memory_forget`, a retracted shared copy, an undone
 * import. Only the restore reconciliation reads these notes.
 *
 * @param {string} baseDbPath
 * @param {string} agentId Agent that deleted the card
 * @param {object} note
 * @param {string} note.memoryId
 * @param {string} note.source
 * @param {string[]} [note.previousVersions] Earlier versions of the card
 * @param {boolean} [note.shared] The card is a copy in a shared pool
 * @param {string} [note.replacedBy] Newer copy; the note counts once that one is removed too
 * @param {{sourceMessageId: string, mediaSha256: string, blobPaths: string[]}} [note.media] The row belongs to the media space
 * @param {boolean} [note.restored] Withdraw an earlier note, the card is live again
 * @returns {string} Path of the file
 */
export function recordRemoval(baseDbPath, agentId, { memoryId, source, previousVersions = [], shared = false, replacedBy = "", media = null, restored = false }) {
  const agent = safeAgentId(agentId);
  return appendRegistryLine(registryFile(baseDbPath, agent, REMOVALS_SUFFIX), agent, {
    schemaVersion: TOMBSTONE_SCHEMA_VERSION,
    memoryId: safeUuid(memoryId),
    agentId: agent,
    status: restored ? "restored" : "removed",
    source: String(source || ""),
    at: new Date().toISOString(),
    previousVersions,
    ...(shared ? { shared: true } : {}),
    ...(replacedBy ? { replacedBy: safeUuid(replacedBy) } : {}),
    ...(media ? { media } : {}),
  }, isValidRemoval);
}

/**
 * Read the removals of an agent that still hold. Stores written by earlier
 * versions have none.
 *
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {{repairTornTail?: boolean}} [opts]
 * @returns {{ok: boolean, removals: Array<object>, seen: Set<string>, corruptLines: number, readError: string|null}}
 *   `seen` also names withdrawn notes
 */
export function readRemovals(baseDbPath, agentId, opts = {}) {
  const { tombstones, ...result } = readRegistry(registryFile(baseDbPath, agentId, REMOVALS_SUFFIX), agentId, isValidRemoval, opts);
  const latest = new Map(tombstones.map(note => [note.memoryId, note]));
  const holds = (note, depth = 0) => note?.status === "removed"
    && (!note.replacedBy || (depth < 50 && holds(latest.get(note.replacedBy), depth + 1)));
  return { ...result, removals: [...latest.values()].filter(note => holds(note)), seen: new Set(latest.keys()) };
}

/**
 * List the agents with recorded deletions.
 * @param {string} baseDbPath
 * @returns {string[]} Names as found, not validated
 */
export function listRegistryAgents(baseDbPath) {
  const dir = tombstoneRegistryDir(baseDbPath);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).map(name => [REMOVALS_SUFFIX, ".jsonl"]
    .filter(suffix => name.endsWith(suffix)).map(suffix => name.slice(0, -suffix.length))[0]);
  return [...new Set(names.filter(name => name !== undefined))];
}

/**
 * Liest alle Tombstones eines Agents aus der Registry.
 *
 * @param {string} baseDbPath
 * @param {string} agentId
 * @returns {Array<object>}
 * @throws {Error} bei Lesefehler (fail-closed — Caller dürfen dies nicht als
 *   „leere Registry" interpretieren).
 */
export function readTombstonesFromRegistry(baseDbPath, agentId, opts = {}) {
  const result = readTombstoneRegistry(baseDbPath, agentId, opts);
  if (!result.ok) {
    throw new Error(`tombstone registry read failed for agent '${agentId}': ${result.readError}`);
  }
  if (result.corruptLines > 0) {
    throw new Error(`tombstone registry has ${result.corruptLines} corrupt line(s) for agent '${agentId}'`);
  }
  return result.tombstones;
}

/**
 * Strukturiertes Lesen der Tombstone-Registry. Unterscheidet explizit zwischen
 * „leer/ok", „Lesefehler" und „beschädigte Zeilen" — damit sicherheitsrelevante
 * Pfade konservativ blockieren statt still „kein Tombstone" anzunehmen.
 *
 * ACHTUNG: schreibt im Normalfall. Ein echter abgebrochener Append am Dateiende
 * wird ausgelagert und die Datei gekürzt (siehe repairTornTail). Read-only-
 * Aufrufer setzen `{ repairTornTail: false }` und bekommen den Tail stattdessen
 * als beschädigte Zeile gemeldet.
 *
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {{repairTornTail?: boolean}} [opts]
 * @returns {{ok: boolean, tombstones: Array<object>, corruptLines: number, corruptDetail?: object, readError: string|null}}
 */
export function readTombstoneRegistry(baseDbPath, agentId, opts = {}) {
  return readRegistry(registryFile(baseDbPath, agentId), agentId, isValidTombstone, opts);
}

function readRegistry(file, agentId, isValid, opts) {
  if (!existsSync(file)) {
    return { ok: true, tombstones: [], corruptLines: 0, readError: null };
  }
  let classified;
  try {
    classified = classifyRegistryCached(file, agentId, isValid);
  } catch (err) {
    return { ok: false, tombstones: [], corruptLines: 0, readError: err?.message || String(err) };
  }

  if (!classified.tornTail) return toRegistryResult(classified);

  // Read-only-Aufrufer (z. B. der Dry-Run von reapply-tombstones.mjs) dürfen
  // die Registry nicht verändern — sie sehen den Tail als Korruption und
  // melden ihn, statt ihn stillschweigend zu reparieren.
  if (opts.repairTornTail === false) {
    return {
      ok: true,
      tombstones: classified.tombstones.slice(),
      corruptLines: classified.corruptLines + 1,
      corruptDetail: { ...classified.corruptDetail, tornTail: 1 },
      readError: null,
    };
  }

  // Echter abgebrochener Append: beweissicher quarantänieren, Registry kürzen,
  // danach vollständig neu validieren. Jeder Fehlschlag bleibt fail-closed.
  const repair = repairTornTail(file, agentId, isValid);
  if (!repair.ok) {
    return { ok: false, tombstones: [], corruptLines: 0, readError: `torn-tail repair failed: ${repair.error}` };
  }
  let revalidated;
  try {
    revalidated = classifyRegistryCached(file, agentId, isValid);
  } catch (err) {
    return { ok: false, tombstones: [], corruptLines: 0, readError: err?.message || String(err) };
  }
  // Nach der Reparatur darf kein Rest bleiben — sonst konservativ blockieren.
  if (revalidated.tornTail) {
    return { ok: false, tombstones: [], corruptLines: 0, readError: "torn-tail persisted after repair" };
  }
  return toRegistryResult(revalidated);
}

function toRegistryResult(classified) {
  return {
    ok: true,
    // Kopie: der Aufrufer darf den Cache-Inhalt nicht mutieren können.
    tombstones: classified.tombstones.slice(),
    corruptLines: classified.corruptLines,
    corruptDetail: classified.corruptDetail,
    readError: null,
  };
}

/**
 * Liest und klassifiziert die Registry, solange sich `mtimeMs` und Größe seit
 * dem letzten Mal nicht geändert haben, aus dem Cache.
 *
 * Nicht fail-open: kann die Datei nicht gestattet oder gelesen werden, wirft
 * diese Funktion und der Aufrufer meldet einen Lesefehler (= blockiert).
 *
 * @throws {Error} bei stat-/Lesefehler.
 */
function classifyRegistryCached(file, agentId, isValid) {
  const stat = statSync(file);
  const cached = registryCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.agentId === agentId) {
    return cached.classified;
  }
  const classified = classifyRegistryText(readFileSync(file, "utf8"), agentId, isValid);
  registryCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, agentId, classified });
  return classified;
}

/**
 * Zerlegt den Rohinhalt einer Registry-Datei in gültige Tombstones, beschädigte
 * Zeilen und — höchstens — einen abgebrochenen Append am Dateiende.
 *
 * Als `tornTail` gilt ausschließlich: die LETZTE physische Zeile, ohne
 * abschließendes `\n`, syntaktisch unvollständiges JSON, bei ansonsten
 * vollständig gültiger Datei. Eine syntaktisch vollständige, aber semantisch
 * ungültige letzte Zeile ist KEIN torn write (der Schreibvorgang war fertig) —
 * ebensowenig eine beschädigte Zeile mit abschließendem Newline.
 *
 * @param {string} text
 * @param {string} agentId
 * @param {Function} isValid
 * @returns {{tombstones: Array<object>, corruptLines: number, corruptDetail: object, tornTail: {fragment: string, validLength: number}|null}}
 */
function classifyRegistryText(text, agentId, isValid) {
  const endsWithNewline = text.endsWith("\n");
  const rawLines = text.split("\n");
  if (endsWithNewline) rawLines.pop();

  const tombstones = [];
  let corruptLines = 0;
  // Getrennt gezählt, damit ein künftiger Schema-Bump (vollständiges JSON, das
  // die Validierung nicht besteht) in einer Logzeile erkennbar ist statt als
  // Rätsel — er blockiert weiterhin, siehe isValidTombstone.
  const corruptDetail = { unparseable: 0, invalid: 0 };
  let tornTail = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (!line.trim()) continue;
    const isLast = i === rawLines.length - 1;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (isLast && !endsWithNewline && corruptLines === 0) {
        tornTail = { fragment: line, validLength: Buffer.byteLength(text, "utf8") - Buffer.byteLength(line, "utf8") };
        continue;
      }
      corruptLines += 1;
      corruptDetail.unparseable += 1;
      continue;
    }
    if (isValid(parsed, agentId)) tombstones.push(parsed);
    else {
      corruptLines += 1;
      corruptDetail.invalid += 1;
    }
  }

  // Kein nachträgliches Entwerten nötig: `tornTail` wird nur in der letzten
  // Iteration und nur bei corruptLines === 0 gesetzt — eine beschädigte Zeile
  // weiter vorn verhindert die Tail-Toleranz also bereits an Ort und Stelle.
  return { tombstones, corruptLines, corruptDetail, tornTail };
}

/**
 * Quarantäniert einen abgebrochenen Append unter Lock: Fragment beweissicher
 * nach `<agent>.corrupt.log`, dann die Registry auf die letzte gültige Länge
 * kürzen. Gekürzt wird per `truncate` (nicht rename) — der Inode bleibt
 * erhalten, damit ein paralleler O_APPEND-Deskriptor nicht ins Leere schreibt.
 *
 * Innerhalb des Locks wird frisch gelesen; ist der Tail inzwischen weg (anderer
 * Prozess war schneller, oder ein Append hat die Zeile vervollständigt), ist der
 * Aufruf ein No-op — dadurch ist die Reparatur idempotent.
 *
 * @returns {{ok: boolean, repaired?: boolean, error?: string}}
 */
function repairTornTail(file, agentId, isValid) {
  try {
    return withRegistryLock(`${file}.lock`, () => ({ ok: true, repaired: repairTornTailLocked(file, agentId, isValid) }));
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Kern der Reparatur — setzt voraus, dass der Registry-Lock bereits gehalten
 * wird. Wirft bei jedem Fehlschlag (der Aufrufer bleibt damit fail-closed).
 *
 * @returns {boolean} true, wenn tatsächlich ein Fragment ausgelagert wurde.
 */
function repairTornTailLocked(file, agentId, isValid) {
  const fresh = readFileSync(file, "utf8");
  const classified = classifyRegistryText(fresh, agentId, isValid);
  if (!classified.tornTail) return false;

  const { fragment, validLength } = classified.tornTail;
  const fd = openSync(quarantineFileForRegistry(file), "a");
  try {
    writeSync(fd, `${fragment}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  truncateSync(file, validLength);
  return true;
}

const VALID_SCOPES = new Set(["agent-private", "workspace", "user"]);
const FINGERPRINT_RE = /^[0-9a-f]{64}$/i;

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Vollständige Schema-/Enum-/UUID-/Principal-Validierung einer Tombstone-Zeile.
 * Eine Zeile mit nur `schemaVersion` (ohne memoryId/agentId/scope/status) gilt
 * als beschädigt und wird nicht akzeptiert.
 *
 * @param {object} parsed
 * @param {string} [expectedAgentId] Der Agent der gelesenen Registry-Datei —
 *   `parsed.agentId` muss exakt übereinstimmen (Registry-Agent-Bindung).
 * @returns {boolean}
 */
export function isValidTombstone(parsed, expectedAgentId = null) {
  if (!parsed || typeof parsed !== "object") return false;
  if (parsed.schemaVersion !== TOMBSTONE_SCHEMA_VERSION) return false;
  if (typeof parsed.memoryId !== "string") return false;
  try { safeUuid(parsed.memoryId); } catch { return false; }
  if (typeof parsed.agentId !== "string") return false;
  try { safeAgentId(parsed.agentId); } catch { return false; }
  // Registry-Agent-Bindung: die Zeile gehört exakt zum Agenten der Datei.
  if (expectedAgentId !== null && parsed.agentId !== expectedAgentId) return false;
  if (!VALID_SCOPES.has(parsed.scope)) return false;
  // Principal-Bindung: getrimmter, nicht leerer STRING (kein Typ-/Whitespace-Bypass).
  if (parsed.scope === "workspace"
    && !nonEmptyString(parsed.workspaceId)
    && !nonEmptyString(parsed.workspaceKey)) {
    return false;
  }
  if (parsed.scope === "user" && !nonEmptyString(parsed.ownerUserId)) return false;
  if (!TOMBSTONE_STATUSES.includes(parsed.status)) return false;
  if (typeof parsed.contentFingerprint !== "string") return false;
  if (!FINGERPRINT_RE.test(parsed.contentFingerprint)) return false;
  return true;
}

/**
 * Findet den neuesten committed Tombstone für eine kanonische Ursprungs-ID.
 * Nur "committed" blockiert Capture — "attempted" ohne Commit ist keine Löschung.
 *
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} originId
 * @returns {object|null}
 * @throws {Error} bei Registry-Lesefehler.
 */
export function findTombstoneByOriginId(baseDbPath, agentId, originId, opts = {}) {
  const list = readTombstonesFromRegistry(baseDbPath, agentId, opts)
    .filter((t) => t.status === "committed");
  const matches = list.filter((t) => t.canonicalOriginId === originId || t.memoryId === originId);
  return matches.length > 0 ? matches[matches.length - 1] : null;
}

/**
 * Findet den neuesten committed Tombstone für einen Content-Fingerprint.
 *
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {string} fingerprint
 * @returns {object|null}
 * @throws {Error} bei Registry-Lesefehler.
 */
export function findTombstoneByFingerprint(baseDbPath, agentId, fingerprint) {
  const list = readTombstonesFromRegistry(baseDbPath, agentId)
    .filter((t) => t.status === "committed");
  const matches = list.filter((t) => t.contentFingerprint && t.contentFingerprint === fingerprint);
  return matches.length > 0 ? matches[matches.length - 1] : null;
}

/**
 * Stellt sicher, dass für eine bereits soft-deleted Karte ein committed Tombstone
 * existiert (Crash-Recovery/Idempotenz). Existiert bereits einer, wird nichts
 * angehängt; andernfalls wird ein committed Tombstone nachgetragen.
 *
 * @param {string} baseDbPath
 * @param {object} card
 * @param {object} args — { agentId, actor, actorType, reason, sourceOp, archiveRef, previousVersion }
 * @returns {{alreadyCommitted: boolean, tombstone: object}}
 * @throws {Error} bei Registry-Lesefehler (fail-closed).
 */
export function backfillCommittedTombstone(baseDbPath, card, args = {}) {
  const agentId = args.agentId || "default";
  const existing = findTombstoneByOriginId(baseDbPath, agentId, String(card?.id || ""));
  if (existing) return { alreadyCommitted: true, tombstone: existing };
  // The interrupted call that deleted the card has archived it.
  const interrupted = openForgetIntents(readTombstonesFromRegistry(baseDbPath, agentId))
    .findLast(op => op.memoryId === card?.id && isForgetApplied(op, card, agentId));
  const tombstone = buildTombstone({
    card,
    agentId,
    actor: args.actor,
    actorType: args.actorType,
    reason: args.reason,
    sourceOp: args.sourceOp,
    archiveRef: args.archiveRef || interrupted?.archiveRef,
    previousVersion: args.previousVersion,
    previousVersions: args.previousVersions,
  });
  appendTombstoneToRegistry(baseDbPath, agentId, { ...tombstone, status: "committed" });
  return { alreadyCommitted: false, tombstone };
}

/** Newest record of every human delete that has not reported its outcome yet. */
export function openForgetIntents(tombstones) {
  const latest = new Map();
  for (const op of tombstones) if (op.sourceOp === "forget") latest.set(op.tombstoneId, op);
  return [...latest.values()].filter(op => op.status === "attempted");
}

/** Whether the row an open delete named is deleted and still the one it meant. */
export function isForgetApplied(op, row, agentId) {
  if (!row || row.status !== "deleted") return false;
  const actual = buildTombstone({ card: row, agentId });
  return actual.contentFingerprint === op.contentFingerprint && actual.scope === op.scope
    && actual.workspaceId === op.workspaceId && actual.ownerUserId === op.ownerUserId;
}

/**
 * Reconcile interrupted human deletes on the first subsequent content write.
 * @param {string} root Canonical registry base
 * @param {string} agentId
 * @param {object} db Authoritative store
 * @param {Function} workspaceDir Trusted workspace resolver
 * @param {Function} [readOriginal] Read a routed intent from its original table
 * @returns {Promise<void>}
 */
export async function recoverForgetIntents(root, agentId, db, workspaceDir, readOriginal) {
  for (const op of openForgetIntents(readTombstonesFromRegistry(root, agentId))) {
    const row = op.refs?.route && readOriginal
      ? await readOriginal(op.refs.route, op.memoryId) : await db.getById(op.memoryId);
    if (!isForgetApplied(op, row, agentId)) continue;
    const dir = await workspaceDir();
    if (readTombstonesFromRegistry(root, agentId).some(t => t.tombstoneId === op.tombstoneId && t.status !== "attempted")) continue;
    if (!appendDestructiveOpLog(dir, {
      event: "memory.deleted", source: "telegram_forget", result: "recovered",
      agentId, memoryId: op.memoryId, canonicalOriginId: op.canonicalOriginId,
      ...(op.archiveRef ? { archivePath: op.archiveRef } : {}), tombstoneId: op.tombstoneId, timestamp: Date.now(),
    })) throw new Error("Forget recovery audit unavailable");
    appendTombstoneToRegistry(root, agentId, { ...op, status: "committed" });
  }
}

/** Card IDs of a merge lineage: `[id, "valid-time:..."]`, or IDs only. */
function mergeSources(mergedFrom) {
  if (!mergedFrom || mergedFrom === "[]") return [];
  const sources = Array.isArray(mergedFrom) ? mergedFrom : JSON.parse(mergedFrom);
  return Array.isArray(sources) ? sources.filter(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) : [];
}

/**
 * List what a card was made from: its earlier versions and the cards merged
 * into it, newest first. A restore has to close them too, an older snapshot
 * may hold one of them as the active version.
 * @param {(id: string) => Promise<object|null>} readRow Raw row reader
 * @param {string} memoryId Card to delete
 * @param {object} [logger]
 * @returns {Promise<string[]>}
 */
export async function listPreviousVersions(readRow, memoryId, logger) {
  const ids = [];
  const pending = [memoryId];
  const add = (id) => {
    if (!id || id === memoryId || ids.includes(id)) return;
    ids.push(id);
    pending.push(id);
  };
  while (pending.length && ids.length < 50) {
    try {
      const row = await readRow(pending.shift());
      add(String(row?.previousVersion || ""));
      mergeSources(row?.mergedFrom).forEach(add);
    } catch (error) {
      // The deletion itself must not depend on the older versions.
      logger?.warn?.(`tombstone: earlier versions of ${memoryId} not fully listed (${error?.name || "Error"})`);
    }
  }
  return ids;
}

/** Perform the complete soft delete as one settlement, including the uniqueness check. */
export async function tombstoneUniqueRow(table, id, makePatch) {
  const safe = safeUuid(id);
  const where = 'id = "' + safe + '"';
  const read = () => table.query().where(where).limit(2).toArray();
  const rows = await read();
  if (!rows.length) return { ok: false, notFound: true, id: safe };
  if (rows.length !== 1) throw new Error("Ambiguous tombstone target");
  if (rows[0].status === "deleted") return { ok: true, alreadyTombstoned: true, id: safe };
  if (rows[0].status === "superseded") throw new Error("Stale tombstone target");
  const values = { ...makePatch(rows[0]), status: safeStatus("deleted"), epistemicStatus: "invalidated" };
  let failure;
  try {
    const result = await table.update({ where, values });
    if (Number(result?.rowsUpdated) === 1) return { ok: true, id: safe };
  } catch (error) {
    failure = error;
  }
  let current;
  try {
    current = await read();
  } catch (error) {
    throw Object.assign(new Error("Tombstone verification unavailable", { cause: error }), { uncertain: true });
  }
  if (current.length !== 1 || current[0].status !== "deleted" || current[0].epistemicStatus !== "invalidated") {
    throw Object.assign(failure || new Error("Unexpected tombstone count"), { uncertain: current.length !== 1 || current[0].status === "deleted" });
  }
  return { ok: true, id: safe };
}
