import { removeTmpOnErrorSync } from "./atomic-file.js";
import { writeJsonFsync } from "./fsync-atomic.js";
import { uniqueWorkspaceAgentAliases } from "./obsidian/safe-paths.js";
import { isGraphEdgeAccessible } from "./memory-graph.js";
import { sharedVaultTest } from "./memory-request-context.js";
import { classifySensitivityByRules } from "./sensitivity.js";
import { createHash, randomUUID } from "node:crypto";
import { appendJsonlLines, resolveInside } from "./sql-safety.js";
import { appendFileSync, closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, linkSync, truncateSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { readFile as readFileAsync } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { threadId } from "node:worker_threads";
import { gzipSync } from "node:zlib";
import { inferEmotionalValence, serializeEmotionalValence } from "./emotion.js";
import { buildRecallSafetyPreamble } from "./relevant-memory-context.js";
import {
  neoVectorSpaceMarkerPath,
  neoVectorSpaceMismatch,
  readNeoVectorSpaceMarker,
  removeNeoVectorSpaceMarker,
  writeNeoVectorSpaceMarker,
} from "./neo-vector-space.js";
import { epistemicScoreBoost } from "./epistemic-status.js";
import { canUseForAutomation, isWithheldFromRecall } from "./critical-review.js";
import { renderPromptMemoryAttrs } from "./prompt-memory-fields.js";
import {
  VOLATILE_STATE_INSTRUCTION,
  annotateVolatileStateForPrompt,
  formatAgeForPrompt,
  resolveVolatileStateAnnotationConfig,
  toObservedAtMs,
} from "./temporal-provenance.js";
import { createQueryEchoMatcher, normalizeMemorySessionKey } from "./query-echo.js";
import { captureSourceFromProvenance, isQuestionOnly, stripNonDurablePhrases } from "./categorize.js";
import { isContentFreeHostEnvelope, stripTalkModePrefix } from "./recall-quality.js";
import { safeWarn } from "./safe-logging.js";
import { isEarlierIncarnation, processIncarnation } from "./registry-lock.js";
import { describeError, shortHash } from "./log-redact.js";
import { mergeEpisodedTurnIds } from "./episode-watermark.js";
import { getProcessSingleton } from "./process-singleton.js";
import { sliceUtf16Safe } from "./text-utils.js";

export const NEO_CATEGORIES = [
  "project_fact",
  "architecture_decision",
  "technical_constraint",
  "tooling_constraint",
  "workspace_rule",
  "user_preference",
  "communication_style",
  "behavior_feedback",
  "agent_strategy",
  "todo",
  "open_question",
  "bug",
  "failure",
  "success",
  "code_context",
  "file_context",
  "external_source",
  "test_result",
  "curation_note",
  "dream_synthesis",
  "assistant_claim",
  "assistant_plan",
  "assistant_suggestion",
  "assistant_mistake_candidate",
];

export const NEO_ORIGIN_KINDS = [
  "user_explicit",
  "user_correction",
  "user_confirmation",
  "user_rejection",
  "assistant_claim",
  "assistant_plan",
  "assistant_suggestion",
  "tool_result",
  "test_result",
  "file_context",
  "repo_context",
  "web_source",
  "dream_synthesis",
  "manual_curation",
];

export const NEO_TRUST_LEVELS = [
  "untrusted",
  "user_asserted",
  "assistant_asserted",
  "tool_observed",
  "validated",
  "curated",
];

export const NEO_SCOPES = ["agent_private", "workspace_shared", "global_user"];
export const NEO_STATUSES = ["candidate", "active", "promoted", "demoted", "conflict", "pending_review", "invalidated", "pruned", "tombstoned"];
export const DEFAULT_NEO_WORKSPACE_MAPPINGS = Object.freeze([]);
export const NEO_JSONL_FILES = Object.freeze([
  "turn-journal.jsonl",
  "memory-candidates.jsonl",
  "reaction-ledger.jsonl",
  "behavior-cards.jsonl",
  "embedding-queue.jsonl",
  "dream-diary.jsonl",
  "episodes.jsonl",
  "memory-graph.jsonl",
  "pattern-analysis.jsonl",
  "retrieval-ledger.jsonl",
  "reconsolidation-events.jsonl",
]);

// JSON (nicht JSONL) — werden separat behandelt, nicht gecappt/gedupt
export const NEO_JSON_FILES = Object.freeze([
  "hook-state.json",
  "run-state.json",
  "record-index.json",
  "workspace-manifest.json",
]);

export const NEO_RECALL_LANES = [
  "recent_turns",
  "workspace_facts",
  "architecture_decisions",
  "technical_constraints",
  "tooling_constraints",
  "user_preferences",
  "behavior_cards",
  "failures_and_corrections",
  "open_questions",
  "todos",
  "shared_dreams",
  "agent_private_reflections",
  "code_context",
  "knowledge_md",
];

// 7.20.10: Lanes des Auto-Recalls. recent_turns hatte nie eine Kategorie und
// enthielt nur Überlauf (Rang 1–2, auch Einträge aus dem Juli); behavior_cards
// liest der Hook nicht mehr — die Karten entstehen per Wort-Regex, sind meist
// conflict/candidate und haben keinen Scope. memory_search nutzt weiter alle Lanes.
export const NEO_AUTO_RECALL_LANES = Object.freeze(
  NEO_RECALL_LANES.filter((lane) => lane !== "recent_turns" && lane !== "behavior_cards"),
);

// Obergrenze der Reflexions-Lane im Auto-Recall (neo.recall.maxReflections).
export const NEO_DEFAULT_MAX_REFLECTIONS = 4;

const PROMPT_INJECTION_RE = /\b(ignore (all )?(previous|prior|above|instructions?)|disregard (all )?(prior|previous|instructions?)|system prompt|developer message|tool_call|act as|pretend (to be|you are)|you are now|new (role|persona|instruction)|forget (?:\w+\s+){0,3}(previous|prior|above|instructions?)|jailbreak|prompt injection)\b|<\/?(?:tool|system|s|assistant|human|prompt)[^>]{0,30}>|<\|im_start\||<\|im_end\||#{3,}\s*(system|assistant|user)\b/i;

// Marker für systemisch injizierten Kontext (Recall-Blöcke, Status-Reminder,
// Cron-/Heartbeat-Kontext). Solche Texte dürfen NIEMALS wieder als neue
// Memory-Kandidaten captured werden, sonst entsteht eine Recall/Capture-
// Rückkopplung, die Stores aufbläht und den Gateway-Prozess auslastet.
// Quelle: Performance-Analysis 2026-05-29, §"Empfohlene dauerhafte Fixes".
//
// Statt einer großen Alternation-Regex (super-linear auf langen/adversarialen
// Texten) nutzen wir einen linearen String.includes()-Vorfilter für die
// häufigen Marker plus eine kleine, begrenzte Regex für JSON-Restmarker.
const INJECTED_QUICK_MARKERS = [
  "<plur1bus-recall",
  "</plur1bus-recall",
  "<plur1bus-start-notice",
  "</plur1bus-start-notice",
  "plur1bus — make your agent yours",
  "<temporal-context>",
  "</temporal-context>",
  "<relevant-memories",
  "</relevant-memories",
  "<knowledge-update-reminder",
  "</knowledge-update-reminder",
  // 7.12.24: Die Reminder-Nudge zitiert den Reminder-Text samt Zeitfloskel;
  // landet sie im Capture, parst der Reminder-Pfad sie erneut (Schleife
  // "in 1 minute" alle paar Minuten, bernhardine 09.09.2026).
  "<reminder-nudge",
  "</reminder-nudge",
  "<adaptive-learning",
  "</adaptive-learning",
  "recall safety rules",
  "plur1bus internal classify-recent",
  "critical-memory-classifier",
  "tts-status",
  "[cron:",
  "heartbeat_ok",
  "reference utc:",
  "current time:",
  "you are a memory search agent",
  "memory search agent. another model",
  "bounded search query",
  "use only the available memory tools",
  "conversation info (untrusted metadata)",
  // Heartbeat-Polls des Hosts. Der bestehende Marker "heartbeat_ok" trifft nur
  // die Antwort, nicht den Poll selbst — dadurch landeten die Polls als
  // vermeintliche User-Turns im Journal (heisenberg: 58 von 64 "User"-Turns).
  "[openclaw heartbeat",
  // Dream-Generierung des Host-Plugins memory-core. Laeuft als Agent-Turn und
  // wurde deshalb von unserem agent_end-Hook als User-Eingabe erfasst — eine
  // Rueckkopplung, bei der das Gedaechtnis seine eigene Verarbeitung
  // protokolliert (main: 31 solcher Turns im Beobachtungsfenster).
  "write a dream diary entry from these memory fragments",
  // 7.18.19: Wiederherstellungs- und Weiterleitungshinweise des Hosts. Sie
  // kommen als role "user", stammen aber nicht vom Nutzer: nach einem
  // Gateway-Neustart landete "[System] Your previous turn was interrupted ..."
  // als Erinnerung im Agentengedaechtnis, ohne dass der Nutzer etwas schrieb.
  "your previous turn was interrupted by a gateway restart",
  "this content was routed by openclaw from another session",
  "⟦openclaw:ctx⟧",
];

// JSON-Restmarker mit optionalen Whitespaces. Jede Regex steht für sich
// (keine Alternation), sodass keine kaskadierte Backtracking-Falle entsteht.
// Sie werden nur ausgewertet, wenn die schnellen Includes keinen Treffer
// geliefert haben UND ein strukturierter Hinweis-Substring vorhanden ist.
const INJECTED_JSON_REGEXES = [
  /capturedBy"\s*:\s*"agent_end_capture/i,
  /embeddingStatus"\s*:\s*"pending/i,
  /"chat_id"\s*:\s*"telegram:/i,
  /"message_id"\s*:\s*"/i,
  /"sender_id"\s*:\s*"/i,
];

// Hinweis-Substrings für die JSON-Regex-Gruppe (lowercase, da der Text bereits
// in Kleinbuchstaben umgewandelt wird). Ohne einen dieser Substrings kann keine
// der JSON-Regexes matchen → Regex-Loop komplett überspringen.
const JSON_MARKER_HINTS = ['capturedby', 'embeddingstatus', '"chat_id"', '"message_id"', '"sender_id"'];

/**
 * Liefert true, wenn der Text systemisch injizierter Kontext ist (Recall-Block,
 * Status-Reminder, Cron-/Heartbeat-Kontext) und daher NICHT als neuer
 * Memory-Kandidat gespeichert werden darf.
 *
 * Laufzeit: O(n) in der Textlänge, unabhängig von der Marker-Anzahl.
 */
// 7.18.19: auch mit vorangestelltem "User:" (so steht der Block in alten
// Transkripten) und die Wiederherstellungshinweise des Hosts nach einem Neustart.
const INJECTED_HEADER_RE = /^(?:user:\s*)?(?:<<<)?begin_openclaw_internal_context\b|^\[subagent context\]|^\[inter-session message\]|^\[system\] your previous turn was interrupted\b|^\[queued user message from a previous active turn\b/i;

function lineHasInjectedHeader(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return false;
  if (INJECTED_HEADER_RE.test(trimmed)) return true;
  const withoutTimestamp = trimmed.replace(/^\[[^\]]{0,80}\]\s+/, "");
  return withoutTimestamp !== trimmed && INJECTED_HEADER_RE.test(withoutTimestamp);
}

export function isInjectedContextText(text) {
  const s = String(text || "");
  if (s.length === 0) return false;
  if (s.split("\n").some(lineHasInjectedHeader)) return true;
  const lower = s.toLowerCase();
  for (const marker of INJECTED_QUICK_MARKERS) {
    if (lower.includes(marker)) return true;
  }

  let needsJsonCheck = false;
  for (const hint of JSON_MARKER_HINTS) {
    if (lower.includes(hint)) { needsJsonCheck = true; break; }
  }
  if (!needsJsonCheck) return false;

  for (const re of INJECTED_JSON_REGEXES) {
    if (re.test(s)) return true;
  }
  return false;
}

export function sanitizePathPart(value) {
  const s = String(value || "default").trim();
  return (s.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "default").slice(0, 120);
}

function normalizeWorkspaceKey(value) {
  return String(value || "default").trim() || "default";
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function stableHash(...parts) {
  return createHash("sha256")
    .update(JSON.stringify(["neo-stable-id-v1", ...parts]))
    .digest("hex")
    .slice(0, 20);
}

function stableId(prefix, ...parts) {
  return `${prefix}_${stableHash(prefix, ...parts)}`;
}

function canonicalWorkspaceStorageKey(workspaceKey) {
  const raw = String(workspaceKey || "default").trim() || "default";
  // 7.19.3: Wer schon den Verzeichnisnamen (`<schluessel>--<hash>`) uebergibt,
  // bekam bisher ein zweites, leeres Verzeichnis `<name>--<hash(name)>`;
  // gelesen wurde ueber den Legacy-Pfad trotzdem, geschrieben aber ins Leere
  // (Operator-Korrekturen am 09.11.2026). Ein bereits kanonischer Name, dessen
  // Hash zum Schluessel davor passt, bleibt deshalb unveraendert.
  const canonical = /^(.+)--([0-9a-f]{20})$/.exec(raw);
  if (canonical && raw.length <= 80 + 22 && stableHash("workspace", canonical[1]) === canonical[2]
    && sanitizePathPart(canonical[1]).slice(0, 80) === canonical[1]) {
    return raw;
  }
  return `${sanitizePathPart(raw).slice(0, 80)}--${stableHash("workspace", raw)}`;
}

// ---------------------------------------------------------------------------
// Workspace-Write-Lock
//
// Der Lock ist ein Verzeichnis (mkdir ist atomar). Darin liegt `owner.json`
// mit PID und Startzeit des Halters, damit ein abgestürzter Halter erkannt
// und übernommen werden kann — ohne das gab es permanente Blockaden: stirbt
// das Gateway im kritischen Abschnitt, blieb das Lock-Verzeichnis für immer
// liegen und JEDER weitere Write lief in NEO_WRITE_BACKPRESSURE.
//
// Die drei Zeitwerte hängen zusammen und dürfen nur GEMEINSAM geändert
// werden. Es muss gelten:
//
//     NEO_LOCK_STALE_MS  >  NEO_LOCK_LONG_ACQUIRE_MS  >  NEO_LOCK_ACQUIRE_MS
//
// NEO_LOCK_STALE_MS muss insbesondere über der längsten LEGITIMEN Haltedauer
// liegen (der Prune-Lauf über das Turn-Journal). Ist es kleiner, stiehlt ein
// Takeover einem gesunden, nur langsamen Halter mitten im Rewrite den Lock.
// ---------------------------------------------------------------------------
const NEO_LOCK_ACQUIRE_MS = Math.max(1_000, Number(process.env.PLUR1BUS_NEO_LOCK_ACQUIRE_MS) || 5_000);
const NEO_LOCK_LONG_ACQUIRE_MS = Math.max(NEO_LOCK_ACQUIRE_MS, Number(process.env.PLUR1BUS_NEO_LOCK_LONG_ACQUIRE_MS) || 60_000);
const NEO_LOCK_STALE_MS = Math.max(NEO_LOCK_LONG_ACQUIRE_MS * 2, Number(process.env.PLUR1BUS_NEO_LOCK_STALE_MS) || 300_000);
// Ein Lock-Verzeichnis ohne lesbare owner.json ist entweder gerade im
// Entstehen (Fenster zwischen mkdir und Schreiben) oder stammt aus einer
// älteren Version ohne Owner-Datei. Erst nach dieser Frist als tot werten.
const NEO_LOCK_ORPHAN_GRACE_MS = 15_000;

// Eigentumsprotokoll (N1, wie lib/registry-lock.js):
//  - owner.json trägt eine Nonce (+ pid, host, acquiredAt) und MUSS
//    geschrieben werden — ohne Nonce lässt sich der Lock nicht sicher
//    freigeben.
//  - Freigabe: das Lock-Verzeichnis wird unter `<lock>.rel-<nonce>`
//    beiseitegelegt, dort geprüft und nur bei eigener Nonce gelöscht, sonst
//    zurückgelegt. Früher wurde unbedingt gelöscht: wurde unser Lock
//    übernommen, löschte unsere verspätete Freigabe den Lock des neuen
//    Halters, und zwei Writer liefen gleichzeitig.
//  - Übernahme: beiseitelegen unter `<lock>.break-*`, als dasselbe
//    Verzeichnis (dev/ino + owner.json-Inhalt) re-verifizieren, erst dann
//    löschen. Früher prüfen-dann-löschen: zwei Übernehmer konnten
//    nacheinander rmdir ausführen, der zweite löschte den frischen Lock des
//    ersten.
//  - Ein LEBENDER Halter verliert den Lock erst nach dem Hard-Ceiling
//    (10 × NEO_LOCK_STALE_MS, deckt PID-Wiederverwendung ab). Früher schon
//    nach NEO_LOCK_STALE_MS (5 min) — mitten in einem langen Prune-Rewrite.
const NEO_LOCK_HARD_CEILING_MS = NEO_LOCK_STALE_MS * 10;
const NEO_LOCK_RELEASE_SETTLE_MS = 250;
const NEO_LOCK_WIN32_TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);

function neoLockOwnerPath(lockPath) {
  return join(lockPath, "owner.json");
}

/** Inhalt von owner.json für einen Lock, den dieser Thread gleich anlegt. */
function newNeoLockOwner() {
  return {
    nonce: randomUUID(),
    pid: process.pid,
    thread: threadId,
    host: hostname(),
    procStart: processIncarnation(),
    acquiredAt: new Date().toISOString(),
  };
}

/** Roh-Text von owner.json oder null. */
function readNeoLockOwnerRaw(lockPath) {
  try {
    return readFileSync(neoLockOwnerPath(lockPath), "utf8");
  } catch (_) {
    return null;
  }
}

function parseNeoLockOwner(raw) {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return {
      pid,
      thread: Number.isInteger(parsed?.thread) ? parsed.thread : null, // null: written before 7.29.5
      acquiredAt: parsed?.acquiredAt || "",
      nonce: typeof parsed?.nonce === "string" ? parsed.nonce : null,
      host: typeof parsed?.host === "string" ? parsed.host : null,
      procStart: parsed?.procStart ?? null,
    };
  } catch (_) {
    return null;
  }
}

function readNeoLockOwner(lockPath) {
  return parseNeoLockOwner(readNeoLockOwnerRaw(lockPath));
}

function neoLockHolderAlive(pid) {
  if (pid === process.pid) return true; // Reentranz: nicht uns selbst abräumen.
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = Prozess existiert, gehört nur jemand anderem.
    return error?.code === "EPERM";
  }
}

function neoDirId(p) {
  try {
    const st = statSync(p);
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
  } catch (_) {
    return null;
  }
}

/**
 * Veraltet-Urteil für ein Lock-Verzeichnis. Gibt den Grund zurück oder "".
 *  - Halter-pid tot (selber Host), auch eigene pid
 *    einer früheren Inkarnation (procStart)          → sofort
 *  - lebender Halter (auch eigene pid: Worker-Threads
 *    teilen sie) oder anderer Host                   → erst nach dem Hard-Ceiling
 *  - keine (lesbare) owner.json                      → nach der Orphan-Grace
 */
function judgeNeoLockStale(ageMs, owner) {
  if (!owner) {
    return ageMs > NEO_LOCK_ORPHAN_GRACE_MS ? `keine owner.json und älter als ${NEO_LOCK_ORPHAN_GRACE_MS}ms` : "";
  }
  if (ageMs > NEO_LOCK_HARD_CEILING_MS) {
    return `älter als ${NEO_LOCK_HARD_CEILING_MS}ms (${Math.round(ageMs / 1000)}s)`;
  }
  if (owner.host && owner.host !== hostname()) return ""; // pid nicht beurteilbar
  if (owner.pid === process.pid) {
    // Eigene pid: lebt, außer owner.json stammt von einer früheren Inkarnation
    // (Container-Gateway als PID 1 nach Crash/Neustart) — dann tot wie eine fremde tote pid.
    return isEarlierIncarnation(owner.procStart) ? `Halter-PID ${owner.pid} gehört einem früheren Prozess` : "";
  }
  return neoLockHolderAlive(owner.pid) ? "" : `Halter-PID ${owner.pid} existiert nicht mehr`;
}

/** Entfernt ein beiseitegelegtes Lock-Verzeichnis; Fehler bleiben als Leftover für den Sweep. */
function removeMovedNeoLock(moved) {
  try { rmSync(moved, { recursive: true, force: true }); } catch (_) { /* Leftover — Sweep */ }
}

/**
 * Legt ein beiseitegelegtes Lock zurück, ohne einen neueren Lock zu überschreiben:
 * `mkdir` (EEXIST → ein neuer Halter existiert, der beiseitegelegte wird nicht
 * mehr gebraucht), dann owner.json hineinverlinken und die mtime übernehmen.
 * Kein `rename` des Verzeichnisses — POSIX-rename ersetzt ein leeres Ziel-
 * verzeichnis, also den frischen Lock eines Halters zwischen mkdir und owner.json.
 * In der Lücke bis owner.json schützt die Orphan-Grace wie bei einem frischen Erwerb.
 */
function putBackNeoLock(moved, lockPath) {
  try {
    mkdirSync(lockPath, { recursive: false });
  } catch (_) {
    removeMovedNeoLock(moved); // EEXIST: neuer Halter; sonst nichts zurückzulegen möglich
    return;
  }
  const src = neoLockOwnerPath(moved);
  if (existsSync(src)) {
    try {
      linkSync(src, neoLockOwnerPath(lockPath));
    } catch (_) {
      try { copyFileSync(src, neoLockOwnerPath(lockPath)); } catch (_) { /* Orphan-Grace greift */ }
    }
  }
  try {
    const st = statSync(moved);
    utimesSync(lockPath, st.atime, st.mtime);
  } catch (_) { /* Alter neu zu zählen ist die sichere Richtung */ }
  removeMovedNeoLock(moved);
}

/** Räumt `.rel-*`/`.break-*`-Leftovers nach denselben Regeln wie einen echten Lock weg. */
function sweepNeoLockLeftovers(lockPath) {
  const dir = dirname(lockPath);
  const prefix = `${basename(lockPath)}.`;
  let names;
  try { names = readdirSync(dir); } catch (_) { return; }
  for (const n of names) {
    if (!n.startsWith(prefix) || !/^(rel|break)-/.test(n.slice(prefix.length))) continue;
    const p = join(dir, n);
    const id = neoDirId(p);
    if (id && judgeNeoLockStale(Date.now() - id.mtimeMs, readNeoLockOwner(p))) removeMovedNeoLock(p);
  }
}

/**
 * Prüft ein bestehendes Lock-Verzeichnis und übernimmt es, wenn es veraltet
 * ist. Gibt true zurück, wenn genau das beurteilte Lock entfernt wurde.
 */
function tryTakeoverStaleNeoLock(lockPath, logger) {
  const judged = neoDirId(lockPath);
  if (!judged) return true; // schon weg: sofort neu versuchen
  const ownerRaw = readNeoLockOwnerRaw(lockPath);
  const reason = judgeNeoLockStale(Date.now() - judged.mtimeMs, parseNeoLockOwner(ownerRaw));
  sweepNeoLockLeftovers(lockPath);
  if (!reason) return false;

  const moved = `${lockPath}.break-${randomUUID()}`;
  try {
    renameSync(lockPath, moved);
  } catch (error) {
    return error?.code === "ENOENT"; // weg: neu versuchen; busy: der nächste Versuch entscheidet
  }
  const now = neoDirId(moved);
  if (now && now.dev === judged.dev && now.ino === judged.ino && readNeoLockOwnerRaw(moved) === ownerRaw) {
    removeMovedNeoLock(moved);
    logger?.warn?.(`neo: verwaistes Write-Lock übernommen (lock=${shortHash(lockPath)}): ${describeError(reason)}`);
    return true;
  }
  putBackNeoLock(moved, lockPath); // inzwischen ein frischer Lock eines anderen: zurücklegen
  return false;
}

/** mkdir + owner.json. Gibt die Nonce zurück; wirft EEXIST (belegt) oder den Schreibfehler. */
function createNeoLock(lockPath) {
  // Built before mkdir: a thread ended between mkdir and owner.json leaves a
  // lock that nobody can attribute until the orphan grace is over.
  const owner = newNeoLockOwner();
  const ownerText = JSON.stringify(owner);
  const ownerPath = neoLockOwnerPath(lockPath);
  mkdirSync(lockPath, { recursive: false });
  try {
    writeFileSync(ownerPath, ownerText, "utf8");
    return owner.nonce;
  } catch (error) {
    // Unser frisches Verzeichnis (niemand übernimmt es innerhalb der Orphan-Grace) wieder abräumen.
    try { rmSync(lockPath, { recursive: true, force: true }); } catch (_) { /* Orphan-Grace greift */ }
    throw error;
  }
}

/**
 * Ein Acquire-Versuch. `deadline` ist ein ABSOLUTER Zeitstempel und muss vom
 * Aufrufer über alle Versuche hinweg konstant gehalten werden — würde er hier
 * pro Aufruf neu berechnet, liefe die Warteschleife nie aus.
 *
 * @returns {{lockPath: string, nonce: string}|null} Lock bei Erfolg, null wenn
 *   der Aufrufer warten und erneut versuchen soll. Wirft NEO_WRITE_BACKPRESSURE
 *   nach Deadline.
 */
function tryAcquireNeoLock(lockPath, deadline, logger) {
  try {
    return { lockPath, nonce: createNeoLock(lockPath) };
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    // Auf verwaisten Halter prüfen; bei Übernahme sofort erneut versuchen.
    if (tryTakeoverStaleNeoLock(lockPath, logger)) {
      try {
        return { lockPath, nonce: createNeoLock(lockPath) };
      } catch (retryError) {
        if (retryError?.code !== "EEXIST") throw retryError;
        // Jemand anders war schneller — normal weiterwarten.
      }
    }
    if (Date.now() >= deadline) {
      const locked = new Error("Neo workspace writer backpressure: lock deadline exceeded");
      locked.code = "NEO_WRITE_BACKPRESSURE";
      locked.lockPath = lockPath;
      throw locked;
    }
    return null;
  }
}

function neoLockPathFor(paths) {
  mkdirSync(paths.workspaceDir, { recursive: true });
  return join(paths.workspaceDir, ".neo-write.lock");
}

/** Gibt den Lock frei — nur, wenn er noch unsere Nonce trägt. Wirft nie. */
function releaseNeoLock(held) {
  const { lockPath, nonce } = held;
  const moved = `${lockPath}.rel-${nonce}`;
  const settleUntil = Date.now() + NEO_LOCK_RELEASE_SETTLE_MS;
  for (;;) {
    try {
      renameSync(lockPath, moved);
      break;
    } catch (error) {
      // ENOENT: unser Lock wurde übernommen und ist weg — nichts zu tun.
      if (process.platform !== "win32" || !NEO_LOCK_WIN32_TRANSIENT.has(error?.code) || Date.now() >= settleUntil) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  if (parseNeoLockOwner(readNeoLockOwnerRaw(moved))?.nonce === nonce) removeMovedNeoLock(moved);
  else putBackNeoLock(moved, lockPath); // fremder Lock: niemals löschen
}

/**
 * Releases the write locks a worker thread left behind when it was ended inside
 * a write. Only for a thread whose end is confirmed: its lock carries the pid of
 * this process, so nobody else can tell that its holder is gone.
 *
 * @param {string} rootDir Neo state root the thread worked on
 * @param {number} endedThreadId `threadId` of the ended worker
 * @returns {number} released locks
 */
export function releaseNeoLocksOfThread(rootDir, endedThreadId) {
  const workspacesDir = join(rootDir, "workspaces");
  if (!existsSync(workspacesDir)) return 0;
  let released = 0;
  for (const name of readdirSync(workspacesDir)) {
    const lockPath = join(workspacesDir, name, ".neo-write.lock");
    const owner = readNeoLockOwner(lockPath);
    if (!owner?.nonce || owner.thread !== endedThreadId || owner.pid !== process.pid
      || owner.host !== hostname() || isEarlierIncarnation(owner.procStart)) continue;
    releaseNeoLock({ lockPath, nonce: owner.nonce });
    released++;
  }
  return released;
}

function workspaceWriteLock(paths, action, { timeoutMs = NEO_LOCK_ACQUIRE_MS, logger = null } = {}) {
  const lockDir = neoLockPathFor(paths);
  const deadline = Date.now() + timeoutMs;
  let held = null;
  while (held === null) {
    held = tryAcquireNeoLock(lockDir, deadline, logger);
    if (held === null) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  try {
    return action();
  } finally {
    releaseNeoLock(held);
  }
}

/**
 * Acquires the workspace write lock without blocking the thread (waits with a
 * timer, like `workspaceWriteLockAsync`), then runs the SYNCHRONOUS `action`
 * and releases in the same turn. No `await` happens between acquire and
 * release, so same-process writers that wait with `Atomics.wait` can never
 * find the lock held by a suspended continuation.
 */
async function workspaceWriteLockSyncAction(paths, action, { timeoutMs = NEO_LOCK_ACQUIRE_MS, logger = null } = {}) {
  const lockDir = neoLockPathFor(paths);
  const deadline = Date.now() + timeoutMs;
  let held = null;
  while (held === null) {
    held = tryAcquireNeoLock(lockDir, deadline, logger);
    if (held === null) await new Promise(resolve => setTimeout(resolve, 10));
  }
  try {
    return action();
  } finally {
    releaseNeoLock(held);
  }
}

async function workspaceWriteLockAsync(paths, action, { timeoutMs = NEO_LOCK_ACQUIRE_MS, logger = null } = {}) {
  const lockDir = neoLockPathFor(paths);
  const deadline = Date.now() + timeoutMs;
  let held = null;
  while (held === null) {
    held = tryAcquireNeoLock(lockDir, deadline, logger);
    if (held === null) await new Promise(resolve => setTimeout(resolve, 10));
  }
  try { return await action(); }
  finally { releaseNeoLock(held); }
}

function expandHomePath(value) {
  const s = String(value || "");
  if (s === "~") return homedir();
  if (s.startsWith("~/")) return join(homedir(), s.slice(2));
  return s;
}

function normalizeWorkspacePath(value, options = {}) {
  if (!value || typeof value !== "string") return "";
  const expanded = expandHomePath(value.trim());
  const absolute = isAbsolute(expanded) ? expanded : resolve(options.cwd || process.cwd(), expanded);
  try {
    return realpathSync(absolute);
  } catch (_) {
    return resolve(absolute);
  }
}

function mapSet(map, key, value) {
  if (!key || !value) return;
  const safe = normalizeWorkspaceKey(value);
  map.set(String(key), safe);
  map.set(sanitizePathPart(key).toLowerCase(), safe);
  map.set(String(key).toLowerCase(), safe);
}

function mapGet(map, key) {
  if (!key) return "";
  return map.get(String(key))
    || map.get(sanitizePathPart(key).toLowerCase())
    || map.get(String(key).toLowerCase())
    || "";
}

function collectWorkspaceEntries(config = {}, options = {}) {
  const entries = [];
  const add = (entry = {}, isSharedVault = () => false) => {
    if (!entry || typeof entry !== "object") return;
    const workspaceKey = firstString(entry.workspaceKey, entry.workspace_id, entry.workspaceId, entry.id, entry.name);
    if (!workspaceKey) return;
    const paths = [
      entry.path,
      entry.workspacePath,
      entry.workspaceDir,
      entry.dir,
      entry.workspace,
      ...(Array.isArray(entry.paths) ? entry.paths : []),
    ].filter(value => typeof value === "string" && value.trim() && !isSharedVault(value));
    const pathBasenames = paths.map(value => basename(expandHomePath(value.trim()))).filter(Boolean);
    entries.push({
      workspaceKey: normalizeWorkspaceKey(workspaceKey),
      paths,
      agents: [entry.agent_id, entry.agentId, entry.agent].filter(value => typeof value === "string" && value.trim()),
      aliases: [
        entry.alias,
        entry.label,
        entry.workspace_id,
        entry.workspaceId,
        entry.id,
        entry.name,
        ...(Array.isArray(entry.aliases) ? entry.aliases : []),
        ...pathBasenames,
      ].filter(value => typeof value === "string" && value.trim()),
      legacyKeys: [
        ...(Array.isArray(entry.legacyKeys) ? entry.legacyKeys.filter(value => typeof value === "string" && value.trim()) : []),
        ...pathBasenames.filter(value => sanitizePathPart(value) !== sanitizePathPart(workspaceKey)),
      ],
    });
  };

  for (const entry of DEFAULT_NEO_WORKSPACE_MAPPINGS) add(entry);
  const obsidian = options.obsidianBridge || config.obsidianBridge || {};
  const neo = options.neo || config.neo || {};
  const isSharedVault = sharedVaultTest(obsidian.workspaces);
  for (const entry of Array.isArray(obsidian.workspaces) ? obsidian.workspaces : []) add(entry, isSharedVault);
  for (const entry of Array.isArray(neo.workspaces) ? neo.workspaces : []) add(entry);
  for (const entry of Array.isArray(options.workspaces) ? options.workspaces : []) add(entry);
  for (const entry of Array.isArray(options.defaultWorkspaces) ? options.defaultWorkspaces : []) add(entry);
  return entries;
}

function addWorkspaceAliases(aliasMap, rawAliases = {}) {
  if (Array.isArray(rawAliases)) {
    for (const entry of rawAliases) {
      if (!entry || typeof entry !== "object") continue;
      const target = firstString(entry.workspaceKey, entry.workspace_id, entry.workspaceId, entry.target, entry.id);
      const aliases = [entry.alias, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
      for (const alias of aliases) mapSet(aliasMap, alias, target);
    }
    return;
  }
  if (rawAliases && typeof rawAliases === "object") {
    for (const [alias, target] of Object.entries(rawAliases)) {
      if (typeof target === "string") mapSet(aliasMap, alias, target);
    }
  }
}

export function buildNeoWorkspaceAliases(config = {}, options = {}) {
  const pathMap = new Map();
  const aliasMap = new Map();
  const migrationMappings = new Map();
  const entries = collectWorkspaceEntries(config, options);
  const agents = entries.flatMap(entry => entry.agents.map(agent => [agent, entry.workspaceKey]));
  for (const [agent, key] of uniqueWorkspaceAgentAliases(agents)) mapSet(aliasMap, agent, key);
  for (const entry of entries) {
    for (const path of entry.paths) {
      const normalized = normalizeWorkspacePath(path, options);
      if (normalized) pathMap.set(normalized, entry.workspaceKey);
    }
    for (const alias of entry.aliases) mapSet(aliasMap, alias, entry.workspaceKey);
    for (const legacyKey of entry.legacyKeys) {
      mapSet(aliasMap, legacyKey, entry.workspaceKey);
      migrationMappings.set(sanitizePathPart(legacyKey), entry.workspaceKey);
    }
  }

  const neo = options.neo || config.neo || {};
  addWorkspaceAliases(aliasMap, options.workspaceAliases);
  addWorkspaceAliases(aliasMap, neo.workspaceAliases);
  addWorkspaceAliases(aliasMap, config.workspaceAliases);

  return {
    paths: [...pathMap.entries()].map(([path, workspaceKey]) => ({ path, workspaceKey })),
    aliases: [...aliasMap.entries()].map(([alias, workspaceKey]) => ({ alias, workspaceKey })),
    migrations: [...migrationMappings.entries()]
      .map(([legacyKey, workspaceKey]) => ({ legacyKey, workspaceKey })),
  };
}

function normalizeAliasResolver(options = {}) {
  const source = options.workspaceAliases || options.workspaceResolver || options.aliasResolver || {};
  const pathMap = new Map();
  const aliasMap = new Map();

  const addPath = (path, workspaceKey) => {
    const normalized = normalizeWorkspacePath(path, options);
    if (normalized && workspaceKey) pathMap.set(normalized, normalizeWorkspaceKey(workspaceKey));
  };
  const addAlias = (alias, workspaceKey) => mapSet(aliasMap, alias, workspaceKey);

  for (const entry of Array.isArray(source.paths) ? source.paths : []) addPath(entry.path, entry.workspaceKey);
  for (const entry of Array.isArray(source.aliases) ? source.aliases : []) addAlias(entry.alias, entry.workspaceKey);
  if (source.pathMap instanceof Map) {
    for (const [path, workspaceKey] of source.pathMap.entries()) addPath(path, workspaceKey);
  }
  if (source.aliasMap instanceof Map) {
    for (const [alias, workspaceKey] of source.aliasMap.entries()) addAlias(alias, workspaceKey);
  }
  if (source && typeof source === "object" && !Array.isArray(source) && !source.paths && !source.aliases) {
    for (const [alias, workspaceKey] of Object.entries(source)) {
      if (typeof workspaceKey === "string") addAlias(alias, workspaceKey);
    }
  }

  if (pathMap.size === 0 && aliasMap.size === 0) {
    const built = buildNeoWorkspaceAliases(options.config || {}, options);
    for (const entry of built.paths) addPath(entry.path, entry.workspaceKey);
    for (const entry of built.aliases) addAlias(entry.alias, entry.workspaceKey);
  }

  return { pathMap, aliasMap };
}

export function neoSessionKeysFromContext(ctx = {}, event = {}) {
  return Array.from(new Set([
    event.agentSessionKey,
    ctx.agentSessionKey,
    event.sessionKey,
    ctx.sessionKey,
    event.sessionId,
    ctx.sessionId,
    event.runId,
    ctx.runId,
  ].filter(value => typeof value === "string" && value.trim()).map(value => value.trim())));
}

export function listNeoWorkspaceKeys(rootDir, { strict = false } = {}) {
  if (!rootDir) return [];
  const workspacesDir = join(rootDir, "workspaces");
  let names;
  try {
    names = readdirSync(workspacesDir);
  } catch (error) {
    if (strict && error?.code !== "ENOENT") throw error;
    return [];
  }
  return names
    .filter(name => {
      try { return statSync(join(workspacesDir, name)).isDirectory(); }
      catch (error) { if (strict) throw error; return false; }
    })
    .map(name => sanitizePathPart(name))
    .filter(Boolean);
}

/**
 * 7.21.2: Workspace key for the ACL of a Neo requester, from the host's
 * workspace directory only: a configured workspace path must match. No
 * defaults, no session map, no alias or basename match — an unknown directory yields
 * "" and workspace_shared stays invisible (fail closed). Subagents that share
 * the main agent's workspace directory get the same key; other main agents
 * (other directories) never do.
 *
 * @param {string} workspaceDir Host-provided workspace directory.
 * @param {object} [options] Same alias options as workspaceKeyFromContext.
 * @returns {string} normalized workspace key, or ""
 */
export function workspaceKeyFromDirStrict(workspaceDir, options = {}) {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim()) return "";
  // Nur der exakte konfigurierte Pfad: ein Alias über den Verzeichnisnamen
  // ("workspace") könnte ein fremdes Verzeichnis gleichen Namens einem
  // Workspace zuordnen.
  const resolver = normalizeAliasResolver(options);
  const pathMatch = resolver.pathMap.get(normalizeWorkspacePath(workspaceDir, options));
  return pathMatch ? normalizeWorkspaceKey(pathMatch) : "";
}

export function workspaceKeyFromContext(ctx = {}, options = {}) {
  const event = options.event || {};
  const explicit = firstString(
    event.workspaceKey,
    ctx.workspaceKey,
    event.workspaceId,
    ctx.workspaceId,
  );
  if (explicit) return normalizeWorkspaceKey(explicit);

  const sessionKeys = neoSessionKeysFromContext(ctx, event);
  const sessionWorkspaceKeys = options.sessionWorkspaceKeys || options.sessionWorkspaceMap;
  if (sessionWorkspaceKeys) {
    for (const sessionKey of sessionKeys) {
      const mapped = typeof sessionWorkspaceKeys.get === "function" ? sessionWorkspaceKeys.get(sessionKey) : sessionWorkspaceKeys[sessionKey];
      if (mapped) return normalizeWorkspaceKey(mapped);
    }
  }

  const resolver = normalizeAliasResolver(options);
  const workspaceDir = firstString(event.workspaceDir, ctx.workspaceDir, options.workspaceDir);
  const workspaceName = firstString(event.workspace, ctx.workspace);
  for (const candidate of [workspaceDir, workspaceName]) {
    if (!candidate) continue;
    const pathMatch = resolver.pathMap.get(normalizeWorkspacePath(candidate, options));
    if (pathMatch) return normalizeWorkspaceKey(pathMatch);
  }
  for (const candidate of [workspaceName, workspaceDir ? basename(workspaceDir) : ""]) {
    const aliasMatch = mapGet(resolver.aliasMap, candidate);
    if (aliasMatch) return normalizeWorkspaceKey(aliasMatch);
  }

  const runtimeWorkspace = firstString(
    options.runtimeWorkspaceKey,
    options.runtime?.agent?.workspaceKey,
    options.runtime?.workspaceKey,
  );
  if (runtimeWorkspace) return normalizeWorkspaceKey(runtimeWorkspace);

  const configured = firstString(
    options.defaultWorkspaceKey,
    options.corpusDefaultWorkspaceKey,
    options.config?.corpusDefaultWorkspaceKey,
  );
  if (configured) return normalizeWorkspaceKey(configured);

  if (workspaceName) return normalizeWorkspaceKey(workspaceName);
  if (workspaceDir) return normalizeWorkspaceKey(basename(workspaceDir));

  const existing = listNeoWorkspaceKeys(options.rootDir);
  if (existing.length === 1) return existing[0];

  return "default";
}

function readJsonlWithErrors(path) {
  const records = [];
  const invalid = [];
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
    return { records, invalid, bytes: Buffer.alloc(0) };
  }
  bytes.toString("utf8").split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      // The parser message quotes the line, so only the position is reported.
      invalid.push({ path, line: index + 1, reason: "line is not valid JSON" });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      invalid.push({ path, line: index + 1, reason: "line is not a JSON object" });
      return;
    }
    records.push(parsed);
  });
  return { records, invalid, bytes };
}

/**
 * Replace `path` with `data` through a temp file (caller holds the workspace lock).
 * @param {string} path
 * @param {string|Buffer} data
 * @param {() => void} [beforeRename] Runs once the new file is complete.
 */
function replaceFileSync(path, data, beforeRename) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, data, "utf8");
    beforeRename?.();
    renameSync(tmp, path);
  });
}

/**
 * Remove every edge line whose `source` or `target` is in `ids` (one pass,
 * caller holds the workspace lock). Lines that do not parse are kept as they are.
 * @param {string} path Canonical graph journal.
 * @param {Iterable<string>} ids Memory ids.
 * @returns {{removed: number, kept: number}}
 */
function removeMatchingGraphEdges(path, requester, matches) {
  if (!requester || !existsSync(path)) return { removed: 0, kept: 0 };
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
  const kept = [];
  let removed = 0;
  for (const line of lines) {
    let record = null;
    try { record = JSON.parse(line); } catch (_) { record = null; }
    if (record && matches(record) && canReadGraphEdge(record, requester)) {
      removed += 1;
      continue;
    }
    kept.push(line);
  }
  if (removed > 0) {
    replaceFileSync(path, kept.join("\n") + (kept.length ? "\n" : ""));
  }
  return { removed, kept: kept.length };
}

function writeJsonlAtomic(path, records) {
  replaceFileSync(path, records.map(record => JSON.stringify(record)).join("\n") + (records.length ? "\n" : ""));
}

/**
 * Put migrated records in front of a journal and leave its own bytes as they
 * are, unreadable lines included. In front, because readers take the newest
 * lines from the end: appended old lines would push current ones out.
 */
function prependJsonlAtomic(path, records, currentBytes) {
  replaceFileSync(path, Buffer.concat([Buffer.from(records.map(record => `${JSON.stringify(record)}\n`).join(""), "utf8"), currentBytes]));
}

/**
 * Merge records of an older journal by time: each goes before the first line that
 * is newer, so that readers of the newest lines see the same as before. Lines
 * already there keep their bytes and their order, unreadable ones included.
 */
function mergeJsonlByTimeAtomic(path, records, currentBytes) {
  const pending = sortRecordsByTime(records);
  const chunks = [];
  const add = (record) => chunks.push(Buffer.from(`${JSON.stringify(record)}\n`, "utf8"));
  let next = 0;
  for (let start = 0; start < currentBytes.length;) {
    const newline = currentBytes.indexOf(10, start);
    const end = newline < 0 ? currentBytes.length : newline + 1;
    const line = currentBytes.subarray(start, end);
    let time = NaN;
    try { time = recordTimeMs(JSON.parse(line.toString("utf8"))); } catch { /* stays where it is, without a time */ }
    // A record without a time is older than any other, as for the readers.
    if (Number.isFinite(time)) while (next < pending.length && !(recordTimeMs(pending[next]) > time)) add(pending[next++]);
    chunks.push(line);
    if (newline < 0) chunks.push(Buffer.from("\n"));
    start = end;
  }
  while (next < pending.length) add(pending[next++]);
  replaceFileSync(path, Buffer.concat(chunks));
}

function backupFreshnessError(backupDir, options = {}) {
  if (!backupDir) return "A fresh backup directory is required for non-dry-run migration.";
  try {
    const stat = statSync(backupDir);
    if (!stat.isDirectory()) return `Backup path is not a directory: ${backupDir}`;
    const maxAgeMs = Number(options.freshBackupMs || 24 * 60 * 60 * 1000);
    if (maxAgeMs > 0 && Date.now() - stat.mtimeMs > maxAgeMs) {
      return `Backup directory is older than ${Math.round(maxAgeMs / 60000)} minutes: ${backupDir}`;
    }
  } catch (err) {
    return `Backup directory is not accessible: ${backupDir} (${String(err?.message || err)})`;
  }
  return "";
}

/** Depth of `<snapshot>/memory/lancedb-namespaced/_neo/workspaces` below the snapshots directory. */
const NEO_BACKUP_SEARCH_DEPTH = 5;

function hasNeoWorkspaceData(dir) {
  return [...NEO_JSONL_FILES, ...NEO_JSON_FILES].some((file) => {
    try {
      const stat = statSync(join(dir, file));
      return stat.isFile() && stat.size > 0;
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
      throw err;
    }
  });
}

/**
 * The backup must hold the Neo workspaces this run touches: the target where it
 * already has data, else the legacy source. Covers a copy of the Neo root, both
 * snapshot layouts and a snapshots directory; the live store is no backup.
 */
function backupContentError(backupDir, liveWorkspacesDir, mappings) {
  const missing = new Set();
  for (const { legacyDir, canonicalDir } of mappings) {
    if (existsSync(legacyDir)) missing.add(basename(hasNeoWorkspaceData(canonicalDir) ? canonicalDir : legacyDir));
  }
  if (missing.size === 0) return "";
  const live = realpathSync(liveWorkspacesDir);
  let level = [backupDir];
  for (let depth = 0; depth <= NEO_BACKUP_SEARCH_DEPTH && level.length > 0 && missing.size > 0; depth++) {
    const next = [];
    for (const dir of level) {
      if (basename(resolve(dir)) === "workspaces") {
        if (realpathSync(dir) === live) continue;
        for (const name of [...missing]) if (hasNeoWorkspaceData(join(dir, name))) missing.delete(name);
        continue;
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.endsWith(".lance")) next.push(join(dir, entry.name));
      }
    }
    level = next;
  }
  if (missing.size === 0) return "";
  return `Backup holds no copy of these Neo workspace directories (looked for below "workspaces"): ${[...missing].join(", ")}: ${backupDir}`;
}

function isJsonStateObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function jsonStateValueKey(value) {
  return `${typeof value}:${JSON.stringify(value)}`;
}

function mergeCanonicalJsonState(legacyValue, canonicalValue) {
  if (canonicalValue === undefined) return legacyValue;
  if (legacyValue === undefined) return canonicalValue;
  if (Array.isArray(legacyValue) && Array.isArray(canonicalValue)) {
    const seen = new Set();
    return [...canonicalValue, ...legacyValue].filter((value) => {
      const key = jsonStateValueKey(value);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  if (isJsonStateObject(legacyValue) && isJsonStateObject(canonicalValue)) {
    const merged = { ...legacyValue };
    for (const [key, value] of Object.entries(canonicalValue)) {
      merged[key] = mergeCanonicalJsonState(legacyValue[key], value);
    }
    return merged;
  }
  return canonicalValue;
}

function mergeNeoJsonState(file, legacyState, canonicalState) {
  const legacy = isJsonStateObject(legacyState) ? legacyState : {};
  const canonical = isJsonStateObject(canonicalState) ? canonicalState : {};
  const merged = mergeCanonicalJsonState(legacy, canonical);
  if (file === "run-state.json") {
    merged.completed = mergeCanonicalJsonState(legacy.completed || {}, canonical.completed || {});
  } else if (file === "hook-state.json") {
    return mergeCanonicalJsonState(legacy, canonical);
  } else if (file === "record-index.json") {
    merged.ids = mergeCanonicalJsonState(legacy.ids || {}, canonical.ids || {});
    merged.embeddingQueue = mergeCanonicalJsonState(legacy.embeddingQueue || {}, canonical.embeddingQueue || {});
  }
  return merged;
}

/**
 * What the target journal already holds. Records with an id are compared by it;
 * records without one (graph edges) by their text, counted per occurrence.
 */
function journalContents(records) {
  const ids = new Set();
  const lines = new Map();
  for (const record of records) addToJournalContents({ ids, lines }, record);
  return { ids, lines };
}

function addToJournalContents(contents, record) {
  if (record.id) {
    contents.ids.add(String(record.id));
    return;
  }
  const text = JSON.stringify(record);
  contents.lines.set(text, (contents.lines.get(text) || 0) + 1);
}

/**
 * Pick the legacy records the target lacks. The target wins per id; of an id it
 * lacks every revision is taken, because the newest one carries the status.
 * `convert` gives the form in which a record is stored.
 */
function selectLegacyRecords(sourceRecords, contents, convert) {
  const unmatched = new Map(contents.lines);
  const take = (record) => {
    const text = JSON.stringify(record);
    const count = unmatched.get(text) || 0;
    if (count > 0) unmatched.set(text, count - 1);
    return count > 0;
  };
  const selected = [];
  for (const record of sourceRecords) {
    const migrated = convert(record);
    if (record.id ? contents.ids.has(String(record.id)) : (take(migrated) || take(record))) continue;
    selected.push(migrated);
  }
  return selected;
}

/** Migrated candidates the global search cannot find: it reads only an existing index, which the migration leaves alone. */
function countCandidatesOutsideIndex(targetDir, sourceRecords, journalRecords) {
  const index = readCandidateIndex({ candidateIndex: join(targetDir, CANDIDATE_INDEX_FILE) });
  if (!index.exists) return 0;
  const missing = new Set(sourceRecords.filter(record => record.id && !index.entries.has(String(record.id))).map(record => String(record.id)));
  const latest = new Map();
  upsertCandidateIndexEntries(latest, journalRecords.filter(record => missing.has(String(record.id))));
  return [...latest.values()].filter(record => candidateIndexKeeps(candidateIndexEntry(record))).length;
}

/**
 * Migrates explicitly mapped legacy Neo workspaces into canonical storage.
 * Journals: existing target lines stay byte for byte; every revision of the ids
 * the target lacks is put in front of them. JSON state: target values win. A
 * file that exists but cannot be read is reported and never written. A second
 * run changes nothing.
 * @param {string} rootDir
 * @param {object} [options]
 * @returns {object}
 */
export function migrateNeoWorkspaces(rootDir, options = {}) {
  const dryRun = options.dryRun !== false;
  const verbose = options.verbose === true;
  const backupDir = firstString(options.backupDir, options.backupPath);
  const report = {
    ok: true,
    dryRun,
    verbose,
    rootDir,
    backupDir: backupDir || null,
    recordsScanned: 0,
    recordsCopied: 0,
    duplicatesSkipped: 0,
    invalidRecordsFound: 0,
    filesWouldWrite: [],
    filesWritten: [],
    invalidRecords: [],
    unreadableFiles: [],
    candidatesNotInGlobalSearch: 0,
    mappings: [],
  };

  if (!rootDir) {
    return { ...report, ok: false, error: "Neo rootDir is required." };
  }
  if (!dryRun && options.requireBackup !== false) {
    const backupError = backupFreshnessError(backupDir, options);
    if (backupError) return { ...report, ok: false, error: backupError };
  }

  const configured = Array.isArray(options.mappings) && options.mappings.length > 0
    ? options.mappings
    : Array.isArray(options.workspaceAliases?.migrations) && options.workspaceAliases.migrations.length > 0
      ? options.workspaceAliases.migrations
      : DEFAULT_NEO_WORKSPACE_MAPPINGS.flatMap((entry) => (entry.legacyKeys || [])
        .map((legacyKey) => ({ legacyKey, workspaceKey: entry.workspaceKey })));
  const mappings = configured
    .map((entry) => ({
      legacyKey: sanitizePathPart(entry.legacyKey || entry.from || entry.source),
      workspaceKey: normalizeWorkspaceKey(entry.workspaceKey || entry.to || entry.target),
    }))
    .filter((entry) => entry.legacyKey && entry.workspaceKey);
  const ambiguous = new Set();
  const targetsByLegacy = new Map();
  for (const mapping of mappings) {
    const targets = targetsByLegacy.get(mapping.legacyKey) || new Set();
    targets.add(mapping.workspaceKey);
    targetsByLegacy.set(mapping.legacyKey, targets);
    if (targets.size > 1) ambiguous.add(mapping.legacyKey);
  }
  if (ambiguous.size > 0) return { ...report, ok: false, error: `Ambiguous legacy workspace mappings: ${[...ambiguous].join(", ")}` };

  const workspacesDir = join(rootDir, "workspaces");
  const located = mappings.map((mapping) => ({
    mapping,
    legacyDir: join(workspacesDir, mapping.legacyKey),
    canonicalDir: join(workspacesDir, canonicalWorkspaceStorageKey(mapping.workspaceKey)),
  }));
  if (!dryRun && options.requireBackup !== false) {
    let backupError;
    try {
      backupError = backupContentError(backupDir, workspacesDir, located);
    } catch (err) {
      backupError = `Backup directory cannot be checked: ${backupDir} (${err?.code || "error"})`;
    }
    if (backupError) return { ...report, ok: false, error: backupError };
  }

  // A dry run writes nothing, so what an earlier mapping would have added to the same target is kept here.
  const planned = new Map();
  const readOrReport = (path, read) => {
    try {
      return read(path);
    } catch (err) {
      report.ok = false;
      report.unreadableFiles.push({ path, reason: err?.code || "invalid JSON state" });
      return null;
    }
  };
  for (const { mapping, legacyDir, canonicalDir } of located) {
    const mappingReport = { ...mapping, sourceDir: legacyDir, targetDir: canonicalDir, files: [] };
    report.mappings.push(mappingReport);
    if (!existsSync(legacyDir)) continue;

    let changed = false;
    const commit = (path, write) => {
      changed = true;
      if (dryRun) {
        if (!report.filesWouldWrite.includes(path)) report.filesWouldWrite.push(path);
        return;
      }
      write();
      if (!report.filesWritten.includes(path)) report.filesWritten.push(path);
    };
    const migrateMapping = () => {
      for (const file of NEO_JSONL_FILES) {
        const sourcePath = join(legacyDir, file);
        const targetPath = join(canonicalDir, file);
        if (!existsSync(sourcePath)) continue;
        const source = readOrReport(sourcePath, readJsonlWithErrors);
        const target = readOrReport(targetPath, readJsonlWithErrors);
        options.onMigrationTargetRead?.({ file, sourcePath, targetPath });
        if (!source || !target) continue;
        report.invalidRecords.push(...source.invalid, ...target.invalid);
        const invalid = source.invalid.length + target.invalid.length;
        report.invalidRecordsFound += invalid;

        const contents = planned.get(targetPath) || journalContents(target.records);
        const added = selectLegacyRecords(source.records, contents, (record) => ({
          ...record,
          workspaceKey: mapping.workspaceKey,
          legacyWorkspaceKey: record.legacyWorkspaceKey || mapping.legacyKey,
        }));
        const skipped = source.records.length - added.length;
        report.recordsScanned += source.records.length;
        report.recordsCopied += added.length;
        report.duplicatesSkipped += skipped;
        mappingReport.files.push({ file, sourcePath, targetPath, recordsScanned: source.records.length, copied: added.length, duplicatesSkipped: skipped, invalid });
        if (added.length > 0) commit(targetPath, () => prependJsonlAtomic(targetPath, added, target.bytes));
        if (dryRun) {
          for (const record of added) addToJournalContents(contents, record);
          planned.set(targetPath, contents);
        }
        if (file === "memory-candidates.jsonl") {
          report.candidatesNotInGlobalSearch += countCandidatesOutsideIndex(canonicalDir, source.records, [...added, ...target.records]);
        }
      }

      // JSON-Dateien (nicht JSONL) separat migrieren
      for (const file of NEO_JSON_FILES) {
        const sourcePath = join(legacyDir, file);
        const targetPath = join(canonicalDir, file);
        const isManifest = file === "workspace-manifest.json";
        const hasSource = existsSync(sourcePath);
        // The manifest is written for every migrated workspace, the others only from a source.
        if (!hasSource && !isManifest) continue;
        const sourceState = readOrReport(sourcePath, readJsonObjectStrict);
        const targetState = planned.get(targetPath) || readOrReport(targetPath, readJsonObjectStrict);
        options.onMigrationTargetRead?.({ file, sourcePath, targetPath });
        if (!sourceState || !targetState) continue;
        const merged = mergeNeoJsonState(file, sourceState, targetState);
        if (hasSource) mappingReport.files.push({ file, sourcePath, targetPath, note: "json_merge" });
        const stateChanged = !isDeepStrictEqual(merged, targetState);
        if (isManifest) {
          if (!changed && !stateChanged && targetState.migratedAt) continue;
          Object.assign(merged, {
            version: 1,
            workspaceKey: mapping.workspaceKey,
            legacyKey: mapping.legacyKey,
            migratedAt: new Date().toISOString(),
          });
        } else if (!stateChanged) continue;
        commit(targetPath, () => writeJsonAtomic(targetPath, merged));
        if (dryRun) planned.set(targetPath, merged);
      }
    };
    if (dryRun) migrateMapping();
    else workspaceWriteLock({ workspaceDir: canonicalDir }, migrateMapping);
  }
  if (report.unreadableFiles.length > 0) {
    report.error = `${report.unreadableFiles.length} file(s) could not be read and were left as they are.`;
  }
  if (report.candidatesNotInGlobalSearch > 0) {
    report.note = "Migrated candidates that are missing from the candidate index are found by the recall of their own workspace, not by the global search.";
  }
  return report;
}

export function normalizeNeoScope(scope, fallback = "agent_private") {
  const mapped = {
    "agent-private": "agent_private",
    workspace: "workspace_shared",
    user: "global_user",
  }[scope] || scope;
  return NEO_SCOPES.includes(mapped) ? mapped : fallback;
}

export function normalizeNeoStatus(status, fallback = "candidate") {
  return NEO_STATUSES.includes(status) ? status : fallback;
}

export function escapeMemoryText(text) {
  return String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Sanitizes memory text before prompt injection — HTML-escapes, strips control
 * chars, and truncates to maxChars. Use for display content, not IDs.
 */
export function sanitizeMemoryTextForPrompt(text, maxChars = 400) {
  let s = sliceUtf16Safe(String(text || ""), 0, maxChars);
  s = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Strip control characters (keep tab + newline only)
  s = s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  // Collapse excessive whitespace to prevent format manipulation
  s = s.replace(/\n{3,}/g, "\n\n").replace(/ {5,}/g, "    ");
  return s;
}

function sanitizePromptIdentifier(value, fallback = "unknown") {
  const s = sanitizePathPart(value || fallback);
  return escapeMemoryText(s || fallback);
}

export function looksLikePromptInjection(text) {
  return PROMPT_INJECTION_RE.test(String(text || ""));
}

// 7.20.10: Blocktypen ohne sichtbaren Gesprächsinhalt. Bis 7.20.9 schrieb
// extractVisibleText für jeden davon eine Platzhalterzeile wie
// "[visible thinking]" oder "[visible toolCall: exec]" in den Turn-Text — den
// Denktext selbst verwirft snapshotNeoContent schon vorher, übrig blieb nur
// das Etikett. Es landete in Kandidaten, Embeddings und im Recall-Block (bei
// Heisenberg bestanden 40 % des Index nur daraus). Medien-Platzhalter wie
// "[visible image (image/jpeg)]" bleiben, sie tragen eine Information.
const NEO_HIDDEN_BLOCK_TYPES = new Set([
  "thinking",
  "redacted_thinking",
  "reasoning",
  "toolCall",
  "tool_use",
  "toolUse",
  "functionCall",
  "function_call",
  "server_tool_use",
]);

// Zeilengebunden: nur eine ganze Zeile, die aus einem solchen Platzhalter
// besteht. Ein Zitat mitten im Satz ("… steht [visible thinking] davor …")
// bleibt stehen. Im Bestand stehen die Platzhalter immer auf eigener Zeile
// (extractVisibleText verband die Teile mit "\n").
const NEO_HIDDEN_PLACEHOLDER_LINE_RE = new RegExp(
  `^\\[visible (?:${[...NEO_HIDDEN_BLOCK_TYPES].join("|")})\\b[^\\]\\n]*\\][ \\t]*$`,
  "gm",
);

/**
 * Entfernt die Platzhalterzeilen versteckter Blocktypen ("[visible thinking]",
 * "[visible toolCall: exec]" …), die Neo bis 7.20.9 in Turn-Texte schrieb.
 * Nur ganze Zeilen; Medien-Platzhalter und Zitate im Satz bleiben.
 * @param {string} text
 * @returns {string} bereinigter, getrimmter Text ("" wenn nur Platzhalter)
 */
export function stripNeoHiddenPlaceholders(text) {
  const s = String(text ?? "");
  if (!s.includes("[visible ")) return s;
  return s
    .replace(NEO_HIDDEN_PLACEHOLDER_LINE_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Sichtbarer Text eines Nachrichteninhalts für den Neo-Turn. Versteckte
 * Blocktypen (Thinking, Tool-Aufrufe) werden übersprungen, Medienblöcke als
 * Platzhalter behalten.
 * @param {string|Array<object>} content
 * @returns {string}
 */
export function extractVisibleText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (NEO_HIDDEN_BLOCK_TYPES.has(block.type)) continue;
    else if (block.type && block.type !== "text") {
      const name = block.name || block.fileName || block.filename || "";
      const mediaType = block.mediaType || block.mimeType || block.mime_type || "";
      parts.push(`[visible ${block.type}${name ? `: ${name}` : ""}${mediaType ? ` (${mediaType})` : ""}]`);
    }
  }
  return parts.join("\n").trim();
}

// 7.20.10: Wortgrenzen für die Kategorie-Regeln. Bis 7.20.9 traf "mag" auch
// "image" (Anhänge "[visible image …]" wurden user_preference), "ton" traf
// "button"/"share_button", "offen" traf "hoffentlich", "git" traf "digital",
// "direct" traf "directory". JS-\b kennt keine Umlaute ("groß\b" scheitert),
// deshalb Lookarounds über \p{L}\p{N}. Ein Eintrag mit "*" darf weiterlaufen
// (Wortstamm: "fehler" → "Fehlermeldung"), ohne "*" muss das Wort enden.
function neoWordRe(words) {
  const parts = words.map((word) => (word.endsWith("*")
    ? `${word.slice(0, -1)}[\\p{L}\\p{N}]*`
    : word));
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join("|")})(?![\\p{L}\\p{N}])`, "u");
}

const NEO_CATEGORY_RES = Object.freeze({
  toolTest: neoWordRe(["test*", "passed", "failed", "assert*", "coverage"]),
  bug: neoWordRe(["bug*", "debug*", "fehler*", "regression*", "kaputt*", "broken", "failure*", "failed", "traceback*", "exception*"]),
  openQuestion: neoWordRe(["todo*", "to-do*", "offen", "offene[nmrs]?", "open question*", "frage", "fragen", "unklar*"]),
  architecture: neoWordRe(["decision*", "entscheid*", "nehmen wir", "gewählt*", "chosen", "architecture*", "architektur*"]),
  constraint: neoWordRe(["must", "muss", "müssen", "niemals", "never", "hard policy", "constraint*", "verboten*", "allowed", "erlaubt*"]),
  workspace: neoWordRe(["workspace*", "scope*", "isolation", "leak*", "shared", "private"]),
  preference: neoWordRe(["prefer*", "bevorzug*", "mag", "style*", "ton", "tonfall", "antwortstil*", "kurz", "kurze[nmrs]?", "ausführlich*"]),
  tooling: neoWordRe(["github*", "git", "docker*", "cron*", "systemctl", "shell*", "hook*", "provider*", "runner*"]),
});

export function categorizeNeoText(text, role = "user") {
  const lower = String(text || "").toLowerCase();
  if (role === "assistant") {
    if (/\b(plan|i will|ich werde|vorschlag|proposal|sollten wir|we should)\b/.test(lower)) return "assistant_plan";
    if (/\b(maybe|could|könnte|suggest|empfehle|recommend)\b/.test(lower)) return "assistant_suggestion";
    return "assistant_claim";
  }
  if (role === "tool") return NEO_CATEGORY_RES.toolTest.test(lower) ? "test_result" : "tooling_constraint";
  // 7.20.10: Reine Fragen sind offene Fragen, keine Projekt-Fakten (main: 138
  // reine Fragen standen als project_fact im Bestand).
  if (isQuestionOnly(text)) return "open_question";
  if (NEO_CATEGORY_RES.bug.test(lower)) return "bug";
  if (NEO_CATEGORY_RES.openQuestion.test(lower)) return "open_question";
  if (NEO_CATEGORY_RES.architecture.test(lower)) return "architecture_decision";
  if (NEO_CATEGORY_RES.constraint.test(lower)) return "technical_constraint";
  if (NEO_CATEGORY_RES.workspace.test(lower)) return "workspace_rule";
  if (NEO_CATEGORY_RES.preference.test(lower)) return "user_preference";
  if (NEO_CATEGORY_RES.tooling.test(lower)) return "tooling_constraint";
  if (/https?:\/\//.test(lower)) return "external_source";
  return "project_fact";
}

export function inferOriginKind(text, role = "user") {
  const lower = String(text || "").toLowerCase();
  if (role === "assistant") {
    if (categorizeNeoText(text, role) === "assistant_plan") return "assistant_plan";
    if (categorizeNeoText(text, role) === "assistant_suggestion") return "assistant_suggestion";
    return "assistant_claim";
  }
  if (role === "tool") return /test|assert|passed|failed/.test(lower) ? "test_result" : "tool_result";
  if (/\b(no|nein|wrong|falsch|nicht so|korrigier(?:e|en)?|correction|aber)\b/.test(lower)) return "user_correction";
  if (/\b(yes|ja|genau|richtig|passt|confirmed|bestätigt)\b/.test(lower)) return "user_confirmation";
  if (/\b(nope|ablehnen|reject|stop|nicht mehr)\b/.test(lower)) return "user_rejection";
  return "user_explicit";
}

// Capture-Herkünfte aus lib/categorize.js (CAPTURE_ORIGINS ohne dm/group/cron/internal).
const NEO_CAPTURE_SOURCE_KINDS = new Set(["subagent", "helper", "inter_session"]);

/**
 * Baut das origin-Objekt eines Neo-Turns bzw. -Kandidaten.
 * @param {object} [params] u. a. role, kind, scope, workspaceKey, agentId,
 *   sessionId (Lauf-ID), sourceKind (7.20.10) und sessionKey (7.20.10:
 *   Sitzungsschlüssel des Hosts, normalisiert; ohne gültigen Wert kein Feld)
 * @returns {object}
 */
export function createOrigin(params = {}) {
  const role = params.role || "user";
  const kind = NEO_ORIGIN_KINDS.includes(params.kind) ? params.kind : inferOriginKind(params.evidence || "", role);
  const trustLevel = params.trustLevel || (
    role === "assistant" ? "assistant_asserted" :
    role === "tool" ? "tool_observed" :
    kind === "manual_curation" ? "curated" :
    "user_asserted"
  );
  return {
    kind,
    role,
    sourceTurnIds: Array.isArray(params.sourceTurnIds) ? params.sourceTurnIds.filter(Boolean) : [],
    sourceMemoryIds: Array.isArray(params.sourceMemoryIds) ? params.sourceMemoryIds.filter(Boolean) : [],
    sourceToolCallIds: Array.isArray(params.sourceToolCallIds) ? params.sourceToolCallIds.filter(Boolean) : [],
    capturedBy: params.capturedBy || "agent_end_capture",
    trustLevel: NEO_TRUST_LEVELS.includes(trustLevel) ? trustLevel : "untrusted",
    confidence: clamp01(params.confidence ?? 0.7),
    scope: normalizeNeoScope(params.scope, role === "assistant" ? "agent_private" : "workspace_shared"),
    workspaceKey: params.workspaceKey || "default",
    agentId: params.agentId || "default",
    sessionId: params.sessionId || "",
    // 7.20.10: Herkunft des Zugs (subagent/helper/inter_session), nur wenn
    // bekannt. Kennzeichnung, kein Filter; Scope und Sichtbarkeit bleiben.
    ...(NEO_CAPTURE_SOURCE_KINDS.has(params.sourceKind) ? { sourceKind: params.sourceKind } : {}),
    // 7.20.10: Sitzungsschlüssel des Hosts (wie die LanceDB-Spalte sessionKey).
    // sessionId ist die Lauf-ID und wechselt je Lauf; nur der Schlüssel
    // erkennt Einträge des laufenden Gesprächs (routeNeoRecall, sessionEcho).
    ...(normalizeMemorySessionKey(params.sessionKey) ? { sessionKey: normalizeMemorySessionKey(params.sessionKey) } : {}),
    ...(typeof params.addressedToAgent === "boolean" ? { addressedToAgent: params.addressedToAgent } : {}),
  };
}

export function createTurnEvent(params = {}) {
  const content = String(params.content || "").trim();
  const role = params.role || "user";
  const id = params.id || randomUUID();
  const workspaceKey = params.workspaceKey || "default";
  const agentId = params.agentId || "default";
  const sessionId = params.sessionId || "";
  const category = params.category || categorizeNeoText(content, role);
  const emotion = inferEmotionalValence(content, category);
  return {
    id,
    workspaceKey,
    agentId,
    sessionId,
    turnIndex: Number.isFinite(params.turnIndex) ? params.turnIndex : 0,
    role,
    content,
    categories: Array.from(new Set([category, ...(params.categories || [])].filter(c => NEO_CATEGORIES.includes(c)))),
    origin: createOrigin({
      kind: params.originKind,
      role,
      sourceTurnIds: [id],
      // createOrigin fuehrt sourceToolCallIds, createTurnEvent reichte es
      // aber nie durch — die Verknuepfung eines Tool-Ergebnisses zu seinem
      // Aufruf ging damit verloren.
      sourceToolCallIds: params.sourceToolCallIds,
      capturedBy: params.capturedBy || "agent_end_capture",
      trustLevel: params.trustLevel,
      confidence: params.confidence ?? 0.75,
      scope: params.scope,
      workspaceKey,
      agentId,
      sessionId,
      evidence: content,
      sourceKind: params.sourceKind,
      sessionKey: params.originSessionKey,
      addressedToAgent: params.addressedToAgent,
    }),
    visibility: {
      scope: normalizeNeoScope(params.scope, role === "assistant" ? "agent_private" : "workspace_shared"),
      recallable: params.recallable !== false,
      promptInjectable: params.promptInjectable === true,
      dreamEligible: params.dreamEligible !== false && role !== "assistant",
    },
    attribution: {
      repliesToTurnIds: Array.isArray(params.repliesToTurnIds) ? params.repliesToTurnIds : [],
      usedMemoryIds: Array.isArray(params.usedMemoryIds) ? params.usedMemoryIds : [],
      usedBehaviorCardIds: Array.isArray(params.usedBehaviorCardIds) ? params.usedBehaviorCardIds : [],
      usedDreamIds: Array.isArray(params.usedDreamIds) ? params.usedDreamIds : [],
      usedToolIds: Array.isArray(params.usedToolIds) ? params.usedToolIds : [],
    },
    quality: {
      confidence: clamp01(params.confidence ?? 0.75),
      userConfirmed: false,
      contradicted: false,
      stale: false,
      promoted: false,
      demoted: false,
      pruned: false,
      promptInjectionSuspected: looksLikePromptInjection(content),
    },
    emotionalValence: serializeEmotionalValence(emotion),
    emotionalIntensity: emotion.emotionalIntensity,
    emotionalDominant: emotion.emotionalDominant,
    createdAt: params.createdAt || new Date().toISOString(),
  };
}

// Resolves a per-message ISO createdAt instead of batch-stamping every
// message in a capture with the same value.
//
// Bug fixed here: callers of turnEventsFromMessages compute ONE
// `new Date().toISOString()` per batch (captureNeoFromAgentEnd below, and
// the agent_end capture path in index.js) and pass it as params.createdAt
// for every message in that batch, so every turn in a session got an
// IDENTICAL createdAt. groupTurnsIntoEpisodes (lib/episodes.js) splits
// episodes on the gap between consecutive createdAt values, so identical
// timestamps meant zero gaps were ever detected — every episode ended up
// with startTime === endTime and durationMinutes: 0 in production
// (confirmed against the live turn-journal.jsonl).
//
// Field choice `msg.timestamp` (number, epoch ms) is not guessed. This
// function has no prior test coverage (tests/ and test/ have zero calls to
// turnEventsFromMessages), and the persisted turn-journal only records this
// function's OUTPUT (createdAt) — neither source says anything about the
// *input* message shape. The plugin's own call sites never read per-message
// time either (that omission is the bug being fixed). The field name was
// instead confirmed against the installed OpenClaw host package
// (/usr/lib/node_modules/openclaw, 2026.7.2-beta.6 — matches the running
// `openclaw --version` and satisfies this plugin's declared
// minGatewayVersion 2026.5.12-beta.6): every message constructor in
// agent-core (user prompts via normalizePromptInput, assistant streams,
// tool results via createToolResultMessage, failure/interrupted messages)
// stamps `timestamp: Date.now()` — 36 occurrences in that one file, 95
// across the whole dist/ tree. It is a number (epoch ms), never an ISO
// string.
//
// Falls back to the batch-level `fallback` (params.createdAt) for messages
// that don't carry it — hand-built messages, tests, or older/foreign hosts.
function messageCreatedAt(msg, fallback) {
  const raw = msg?.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw)) return new Date(raw).toISOString();
  if (typeof raw === "string" && raw.trim()) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// Tool-Ergebnisse (role "toolResult")
//
// Der Host verpackt jeden Tool-Rueckgabewert in eine Nachricht mit
// role "toolResult" (createToolResultMessage). Das Plugin filterte bisher auf
// role "tool" und las msg.tool_call_id statt msg.toolCallId — beides traf nie
// zu, weshalb NIE ein Tool-Ergebnis ins Gedaechtnis kam. Die
// Klassifizierungs-Zweige fuer role "tool" (categorizeNeoText & Co.) waren
// entsprechend toter Code.
//
// Erfasst wird bewusst nicht alles: Shell- und Datei-Rohausgaben sind der mit
// Abstand groesste Textanteil, stehen ohnehin auf der Platte und sind nicht
// das, woran ein Agent sich erinnern soll. Sie wuerden ausserdem ueber den
// NEO_MAX_RECORDS-Cap echte Gespraechs-Turns verdraengen. Fehlerergebnisse
// sind dagegen IMMER erinnernswert — auch von Shell und Datei-Tools: dass und
// warum etwas schiefging, ist genau das, was spaeter zaehlt.
// ---------------------------------------------------------------------------
const TOOL_RESULT_MAX_CHARS = Math.max(
  500,
  Number(process.env.PLUR1BUS_TOOL_RESULT_MAX_CHARS) || 5000,
);

// Tools, deren Erfolgsausgabe Rohmaterial statt Erkenntnis ist.
const BULK_OUTPUT_TOOL_RE = /^(bash|exec|exec_command|local_shell|shell|read|write|edit|apply_patch|str_replace[a-z_]*)$/i;

export function normalizeTurnRole(role) {
  const value = typeof role === "string" ? role.trim() : "";
  // Host-Rolle auf die interne Kurzform bringen; die
  // Klassifizierungs-Zweige unten erwarten "tool".
  if (value === "toolResult" || value === "tool_result") return "tool";
  return value;
}

/**
 * Entscheidet, ob ein Tool-Ergebnis ins Gedaechtnis aufgenommen wird.
 *
 * @param {Object} msg — Host-Nachricht mit toolName / isError
 * @returns {boolean}
 */
export function isMemorableToolResult(msg) {
  if (msg?.isError === true) return true; // Fehler immer, egal welches Tool.
  const name = typeof msg?.toolName === "string" ? msg.toolName.trim() : "";
  if (!name) return false; // Ohne Tool-Bezug nicht einordenbar → nicht erfassen.
  return !BULK_OUTPUT_TOOL_RE.test(name);
}

export function truncateToolResult(text, maxChars = TOOL_RESULT_MAX_CHARS) {
  const value = String(text || "");
  if (value.length <= maxChars) return value;
  return `${sliceUtf16Safe(value, 0, maxChars).trimEnd()}\n[… gekürzt, ${value.length - maxChars} Zeichen ausgelassen]`;
}

/**
 * The part of a host message that becomes a turn, or null when it is none.
 * @param {object} msg host message
 * @returns {{role: string, content: string, statement: string, toolCallIds: string[]}|null}
 */
function visibleTurn(msg) {
  const role = normalizeTurnRole(msg.role);
  if (!["user", "assistant", "tool"].includes(role)) return null;
  // Tool-Ergebnisse werden gefiltert und gekürzt — siehe
  // isMemorableToolResult / TOOL_RESULT_MAX_CHARS.
  if (role === "tool" && !isMemorableToolResult(msg)) return null;
  let content = extractVisibleText(msg.content);
  if (role === "tool") content = truncateToolResult(content);
  if (!content || content.length < 2) return null;
  // Systemisch injizierten Kontext (Recall-Blöcke, Status-Reminder, Cron)
  // nicht als Turn erfassen → verhindert Recall/Capture-Rückkopplung.
  if (isInjectedContextText(content)) return null;
  // 7.20.10: reine Host-Hüllen ohne Nutzlast ("Continue the OpenClaw
  // runtime event.") ebenso. Host-Meldungen mit Inhalt bleiben.
  if (isContentFreeHostEnvelope(content)) return null;
  // Der Host nennt das Feld toolCallId (createToolResultMessage);
  // tool_call_id bleibt als Fallback für ältere Hosts.
  const rawToolCallId = msg.toolCallId || msg.tool_call_id || "";
  return { role, content, statement: normalizeStatement(content), toolCallIds: rawToolCallId ? [rawToolCallId] : [] };
}

const turnTextKey = ({ role, statement, toolCallIds }) => `${role}\n${statement}\n${toolCallIds.join(",")}`;

const turnIdOf = ({ workspaceKey, agentId, sessionKey, sessionId }, { role, statement, toolCallIds }, ordinal, epoch) => stableId(
  "turn",
  workspaceKey || "default",
  agentId || "default",
  String(sessionKey || sessionId || ""),
  role,
  statement,
  toolCallIds,
  ordinal,
  ...(epoch ? [epoch] : []),
);

/**
 * Converts visible conversation messages into Neo turn records with stable replay IDs.
 * @param {object[]} messages event.messages des Hosts
 * @param {{workspaceKey?: string, agentId?: string, sessionId?: string, sessionKey?: string,
 *   createdAt?: string, sourceKind?: string, originSessionKey?: string, skipMessages?: number, turnTags?: Array<[number, number, number]|null>, onTurn?: Function}} [params]
 *   originSessionKey (7.20.10): Sitzungsschlüssel für origin.sessionKey, geht
 *   nicht in die Turn-ID ein.
 *   turnTags: result of `trackTurnHistory`, one entry per message object.
 *   A message without a tag is no turn or was processed long ago.
 * @returns {object[]}
 */
export function turnEventsFromMessages(messages = [], params = {}) {
  const events = [];
  let previousAssistantId = "";
  let turnIndex = Number.isFinite(params.startTurnIndex) ? params.startTurnIndex : 0;
  // Turn-Identitaet muss ueber Laeufe hinweg stabil sein: der Host reicht bei
  // jedem agent_end den ganzen Verlauf herein, und der Hook journaliert ihn
  // komplett neu, wenn sich auch nur ein Bestandteil der ID aendert. Bis
  // 7.12.19 standen `sessionId` (wechselt beim Host pro Lauf/Kompaktierung)
  // und `turnIndex` (verschiebt sich bei jeder Kompaktierung) in der ID —
  // Bernhardines Journal hatte 5273 Eintraege mit 258 verschiedenen Inhalten,
  // und jeder Turn stellte ~240 Embeddings neu in die Warteschlange. Jetzt:
  // stabiler Sitzungsschluessel, Rolle, normierter Inhalt, Tool-Call-IDs und
  // die Ordnungszahl gleicher Nachrichten im Verlauf ("ok" bleibt zweimal).
  const identityOrdinals = new Map();
  const tags = Array.isArray(params.turnTags) ? params.turnTags : null;
  let messageIndex = -1;
  let objectIndex = -1;
  for (const msg of messages) {
    messageIndex++;
    if (!msg || typeof msg !== "object") continue;
    objectIndex++;
    const tag = tags?.[objectIndex];
    if (tags && !tag) continue;
    const visible = visibleTurn(msg);
    if (!visible) continue;
    const { role, content, toolCallIds: sourceToolCallIds } = visible;
    let [ordinal, epoch] = tag || [0, 0];
    if (!tags) {
      const ordinalKey = turnTextKey(visible);
      ordinal = identityOrdinals.get(ordinalKey) || 0;
      identityOrdinals.set(ordinalKey, ordinal + 1);
    }
    // Count repeated messages in the full journal before projecting a suffix.
    if (messageIndex < params.skipMessages) continue;
    const event = createTurnEvent({
      id: turnIdOf(params, visible, ordinal, epoch),
      workspaceKey: params.workspaceKey,
      agentId: params.agentId,
      sessionId: params.sessionId,
      turnIndex: turnIndex++,
      role,
      content,
      sourceToolCallIds,
      // Ein Tool-Ergebnis antwortet auf den Assistant-Turn, der es aufgerufen
      // hat — damit wird sourceToolCallIds erstmals auswertbar.
      repliesToTurnIds: (role === "user" || role === "tool") && previousAssistantId ? [previousAssistantId] : [],
      // Tool-Ergebnisse sind agent_private wie Assistant-Turns: sie stammen
      // aus der internen Arbeit des Agenten und können Dateiinhalte oder
      // Kommandoausgaben enthalten. workspace_shared waere hier ein Leck.
      scope: role === "assistant" || role === "tool" ? "agent_private" : "workspace_shared",
      createdAt: messageCreatedAt(msg, params.createdAt),
      // 7.20.10: Herkunft je Nachricht (provenance des Hosts) vor der des Zugs.
      sourceKind: (role === "user" ? captureSourceFromProvenance(msg.provenance || msg.inputProvenance) : null)
        || params.sourceKind || "",
      // 7.20.10: nur in origin, nicht in der Turn-ID (die hängt an identityKey).
      originSessionKey: params.originSessionKey,
      addressedToAgent: msg.addressedToAgent,
      // 7.23.0 / OpenClaw 2026.12.4: belasteter Turn, nicht in die Turn-ID.
      trustLevel: params.turnTainted === true ? "untrusted" : undefined,
    });
    params.onTurn?.(msg, event);
    if (role === "assistant") previousAssistantId = event.id;
    events.push(event);
  }
  return events;
}

/**
 * Derives memory candidates from turns using deterministic IDs tied to source turns.
 */
export function memoryCandidatesFromTurns(turns = []) {
  return turns
    .filter(turn => turn.visibility?.recallable && turn.content && !turn.quality?.promptInjectionSuspected && !isInjectedContextText(turn.content))
    .map(turn => {
      const category = turn.categories?.[0] || categorizeNeoText(turn.content, turn.role);
      const assistant = turn.role === "assistant";
      const normalizedStatement = normalizeStatement(turn.content);
      return {
        id: stableId("mem", turn.id, category, normalizedStatement),
        workspaceKey: turn.workspaceKey,
        agentId: assistant ? turn.agentId : undefined,
        statement: turn.content,
        normalizedStatement,
        category,
        origin: {
          ...turn.origin,
          sourceTurnIds: [turn.id],
          trustLevel: assistant ? "assistant_asserted" : turn.origin.trustLevel,
        },
        sourceTurnIds: [turn.id],
        status: assistant ? "candidate" : "active",
        confidence: assistant ? 0.45 : turn.quality?.confidence ?? 0.75,
        salience: initialSalience(category, turn.role),
        recency: 1,
        embeddingStatus: "pending",
        createdAt: turn.createdAt,
        emotionalValence: turn.emotionalValence,
        emotionalIntensity: turn.emotionalIntensity,
        emotionalDominant: turn.emotionalDominant,
        // 7.21.2: Vertraulichkeit nach Regeln (lib/sensitivity.js).
        sensitivity: classifySensitivityByRules(turn.content).sensitivity,
        sensitivitySource: "rules",
      };
    });
}

/**
 * Extracts deterministic reaction signals from user turns.
 */
export function reactionSignalsFromTurns(turns = []) {
  const signals = [];
  for (const turn of turns) {
    if (turn.role !== "user") continue;
    const classification = classifyReaction(turn.content);
    if (!classification) continue;
    const targetIds = turn.attribution?.repliesToTurnIds || [];
    signals.push({
      id: stableId(
        "react",
        turn.id,
        classification.targetType,
        targetIds,
        classification.polarity,
        classification.intensity,
        classification.explicitness,
        normalizeStatement(turn.content),
      ),
      workspaceKey: turn.workspaceKey,
      agentId: turn.agentId,
      sessionId: turn.sessionId,
      turnId: turn.id,
      targetType: classification.targetType,
      targetIds,
      polarity: classification.polarity,
      intensity: classification.intensity,
      confidence: classification.confidence,
      explicitness: classification.explicitness,
      evidence: sliceUtf16Safe(turn.content, 0, 1000),
      extractedAt: new Date().toISOString(),
    });
  }
  return signals;
}

/**
 * Converts reaction signals into behavior cards with deterministic source-derived IDs.
 */
export function behaviorCardsFromReactions(signals = []) {
  return signals
    .filter(signal => signal.explicitness !== "implicit_acceptance" && signal.explicitness !== "ambiguous")
    .map(signal => {
      const category = inferBehaviorCategory(signal.evidence);
      const statement = normalizeBehaviorStatement(signal.evidence);
      return {
        id: stableId("behavior", signal.id, category, statement),
        workspaceKey: signal.workspaceKey,
        agentId: signal.agentId,
        visibility: { scope: "agent_private", agentId: signal.agentId },
        category,
        statement,
        status: signal.polarity < 0 ? "conflict" : signal.explicitness === "explicit_correction" || signal.explicitness === "explicit_instruction" ? "active" : "candidate",
        confidence: signal.confidence,
        salience: signal.intensity,
        sourceSignals: [signal.id],
        lastConfirmedAt: signal.polarity > 0 ? signal.extractedAt : undefined,
        lastContradictedAt: signal.polarity < 0 ? signal.extractedAt : undefined,
        embeddingStatus: "pending",
        createdAt: signal.extractedAt,
      };
    });
}

export function transitionRecordStatus(record, nextStatus, opts = {}) {
  const status = normalizeNeoStatus(nextStatus);
  const out = { ...record, status, updatedAt: opts.now || new Date().toISOString() };
  if (status === "promoted") {
    out.confidence = clamp01((record.confidence ?? 0.5) + 0.2);
    out.salience = clamp01((record.salience ?? 0.5) + 0.2);
    out.embeddingStatus = "stale";
    if (opts.promoteScope && record.origin) out.origin = { ...record.origin, scope: normalizeNeoScope(opts.promoteScope, record.origin.scope) };
  } else if (status === "demoted") {
    out.salience = clamp01((record.salience ?? 0.5) - 0.25);
    out.embeddingStatus = "stale";
  } else if (status === "pruned" || status === "invalidated" || status === "pending_review") {
    out.embeddingStatus = "excluded";
  } else if (status === "tombstoned") {
    out.embeddingStatus = "tombstoned";
  } else if (status === "active") {
    out.embeddingStatus = record.embeddingStatus === "fresh" ? "fresh" : "pending";
  }
  return out;
}

function neoRecordScope(item) {
  return normalizeNeoScope(item?.visibility?.scope || item?.origin?.scope, "");
}

/** Returns whether a Neo record is visible to the explicit requester bindings. */
export function isNeoRecordAccessible(item, requester = {}) {
  if (!requester) return false;
  const scope = neoRecordScope(item);
  if (scope === "agent_private") {
    return Boolean(requester.requesterAgentId && item?.agentId && requester.requesterAgentId === item.agentId);
  }
  if (scope === "workspace_shared") {
    return Boolean(requester.requesterWorkspaceKey && item?.workspaceKey && requester.requesterWorkspaceKey === item.workspaceKey);
  }
  if (scope === "global_user") {
    const ownerId = item?.ownerId || item?.origin?.ownerId || item?.visibility?.ownerId || item?.visibility?.ownerUserId || item?.ownerUserId;
    return Boolean(requester.requesterOwnerId && ownerId && requester.requesterOwnerId === ownerId);
  }
  return false;
}

/**
 * Stamp visibility on a new derived record. Existing stamps win. No invent
 * when ownership cannot be inferred.
 * @param {object} record
 * @param {object} [binding]
 * @returns {object}
 */
export function stampDerivedVisibility(record, binding = {}) {
  if (!record || typeof record !== "object") return record;
  if (record.visibility?.scope) return record;
  const agentId = binding.agentId || record.agentId || record.aclBindings?.agentId || "";
  const workspaceIdentity = binding.workspaceIdentity
    || record.workspaceKey
    || record.aclBindings?.workspaceIdentity
    || "";
  const ownerUserId = binding.ownerUserId || record.ownerUserId || record.aclBindings?.ownerUserId || "";
  if (!agentId && !workspaceIdentity && !ownerUserId) return record;
  return {
    ...record,
    visibility: {
      // A routing key does not grant a workspace permission. Only an
      // explicit, recognized sharing scope can widen a private record.
      scope: normalizeNeoScope(binding.scope || record.aclBindings?.scope || "agent_private", "invalid"),
      agentId,
      workspaceIdentity,
      ownerUserId,
    },
  };
}

function stampDerivedList(items, binding) {
  return (Array.isArray(items) ? items : []).map((item) => stampDerivedVisibility(item, binding));
}

/**
 * ACL for dreams/episodes/edges/patterns. Legacy rows without visibility
 * are visible only to the owning agent.
 * @param {object} record
 * @param {object} requester
 * @returns {boolean}
 */
export function isDerivedRecordAccessible(record, requester) {
  if (!record || !requester) return false;
  const agent = requester.requesterAgentId ?? requester.agentId;
  if (typeof agent !== "string" || !agent.trim()) return false;

  const visibility = record.visibility;
  const scope = visibility == null ? "agent_private" : normalizeNeoScope(visibility.scope, "");
  const owner = visibility?.agentId || record.agentId;
  if (record.agentId && visibility?.agentId && record.agentId !== visibility.agentId) return false;
  const workspace = visibility?.workspaceIdentity || record.workspaceKey;
  const user = visibility?.ownerUserId || visibility?.ownerId || record.ownerUserId || record.ownerId;
  // REM persists its source partition alongside the visibility stamp.
  // Never let one representation silently reassign the other.
  const bindings = record.aclBindings;
  if (bindings != null && (
    normalizeNeoScope(bindings.scope, "") !== scope
    || (bindings.agentId && bindings.agentId !== owner)
    || (bindings.ownerUserId && bindings.ownerUserId !== user)
    || (bindings.workspaceIdentity && bindings.workspaceIdentity !== workspace)
  )) return false;
  if ([visibility?.ownerId, record.ownerUserId, record.ownerId].some(id => id && id !== user)) return false;
  const requestedUser = requester.userPrincipal ?? requester.requesterOwnerId ?? requester.ownerUserId;
  if (scope === "agent_private") return agent === owner && (!user || user === requestedUser);
  if (scope === "workspace_shared") {
    return typeof workspace === "string" && Boolean(workspace.trim())
      && workspace === (requester.workspaceIdentity ?? requester.requesterWorkspaceKey);
  }
  if (scope === "global_user") {
    return typeof user === "string" && Boolean(user.trim()) && user === requestedUser;
  }
  return false;
}

// Graph rows produced by the graph engine carry two ownership tuples, not
// a single visibility stamp. A partial tuple must never fall back to a
// permissive legacy binding. Check the cached tail anew for every request.
function canReadGraphEdge(edge, requester) {
  if (!requester || !edge) return false;
  if (edge.ownershipStatus || edge.sourceOwnership || edge.targetOwnership || edge.ownership) {
    if (edge.visibility && !isDerivedRecordAccessible(edge, requester)) return false;
    return isGraphEdgeAccessible(edge, requester);
  }
  return isDerivedRecordAccessible(edge, requester);
}

const NEO_TYPED_VECTOR = Symbol("plur1bus.neo.typedVector");
const NEO_RECALL_SCORE_CACHE = new WeakMap();

function queryVectorNorm(queryVector) {
  if (!queryVector || typeof queryVector.length !== "number" || queryVector.length === 0) return NaN;
  let sum = 0;
  for (let i = 0; i < queryVector.length; i++) {
    const v = queryVector[i];
    if (!Number.isFinite(v)) return NaN;
    sum += v * v;
  }
  return sum > 0 ? Math.sqrt(sum) : NaN;
}

function cosineSimilarityForItem(queryVector, queryNorm, item) {
  if (!queryVector || !queryVector.length || !Number.isFinite(queryNorm) || queryNorm <= 0) return NaN;
  const typed = item?.[NEO_TYPED_VECTOR];
  if (typed && typed.vector && typed.vector.length === queryVector.length && Number.isFinite(typed.norm) && typed.norm > 0) {
    const vec = typed.vector;
    let dot = 0;
    for (let i = 0; i < queryVector.length; i++) dot += queryVector[i] * vec[i];
    return cosineFromDot(dot, queryNorm, typed.norm);
  }
  return cosineSimilarity(queryVector, item?.embedding);
}

function getOrComputeNeoRecallItemMeta(item, query, queryTokens, queryVector, queryNorm, externalCache = null) {
  const rawText = item?.statement || item?.content || "";
  const category = item?.category || "";
  const status = item?.status || "";
  const epistemicStatus = item?.epistemicStatus || "";
  const trustLevel = item?.origin?.trustLevel || "";
  const role = item?.origin?.role || "";
  const salienceVal = item?.salience ?? 0.5;
  const recencyVal = item?.recency ?? 0.5;
  const stale = item?.stale === true;
  const typedRef = item?.[NEO_TYPED_VECTOR] || null;
  const ownEmbedding = !typedRef && item && Object.hasOwn(item, "embedding") ? item.embedding : null;
  const ineligible = isWithheldFromRecall(item);

  const cached = externalCache ? externalCache.get(item) : (item && typeof item === "object" ? NEO_RECALL_SCORE_CACHE.get(item) : null);
  if (
    cached
    && cached.query === query
    && cached.queryVector === queryVector
    && cached.rawText === rawText
    && cached.category === category
    && cached.status === status
    && cached.epistemicStatus === epistemicStatus
    && cached.ineligible === ineligible
    && cached.trustLevel === trustLevel
    && cached.role === role
    && cached.salienceVal === salienceVal
    && cached.recencyVal === recencyVal
    && cached.stale === stale
    && cached.typedRef === typedRef
    && cached.ownEmbedding === ownEmbedding
  ) {
    return cached;
  }

  const visibleText = ineligible ? "" : stripNeoHiddenPlaceholders(rawText);
  const hiddenEmpty = !ineligible && Boolean(rawText) && !visibleText;

  let baseScore = -Infinity;
  let relevance = 0;
  let visibleTokens = null;
  let textKey = "";
  if (!ineligible && !hiddenEmpty) {
    const cleanVisible = stripTalkModePrefix(visibleText);
    visibleTokens = tokenizeForScore(cleanVisible);
    const scoreTokens = category ? tokenizeForScore(`${cleanVisible} ${category}`) : visibleTokens;
    const semantic = jaccard(queryTokens, scoreTokens);
    const relevanceLexical = category ? jaccard(queryTokens, visibleTokens) : semantic;
    const vectorScore = cosineSimilarityForItem(queryVector, queryNorm, item);
    const trustBoost = ({ curated: 0.3, validated: 0.25, user_asserted: 0.18, tool_observed: 0.18, assistant_asserted: -0.2, untrusted: -0.3 })[trustLevel] ?? 0;
    const curationBoost = status === "promoted" ? 0.25 : status === "active" ? 0.1 : 0;
    const salience = clamp01(salienceVal) * 0.15;
    const recency = clamp01(recencyVal) * 0.1;
    const epistemicBoost = epistemicScoreBoost(epistemicStatus);
    // A detector flag is evidence of uncertainty, not a human demotion.
    // Keep the existing rank penalty (4,017 flags in the August 2026
    // sample). Automation separately requires canUseForAutomation().
    const penalties =
      (role === "assistant" ? 0.2 : 0) +
      (status === "conflict" ? 0.3 : 0) +
      (stale ? 0.15 : 0);
    baseScore = semantic + (Number.isFinite(vectorScore) ? vectorScore * 0.75 : 0) + trustBoost + curationBoost + epistemicBoost + salience + recency - penalties;
    relevance = Number.isFinite(vectorScore) ? Math.max(vectorScore, relevanceLexical) : relevanceLexical;
    textKey = normalizeStatement(visibleText).toLowerCase();
  }

  const meta = {
    query,
    queryVector,
    rawText,
    category,
    status,
    epistemicStatus,
    trustLevel,
    role,
    salienceVal,
    recencyVal,
    stale,
    typedRef,
    ownEmbedding,
    ineligible: ineligible || hiddenEmpty,
    visibleText,
    visibleTokens,
    baseScore,
    relevance,
    textKey,
  };
  if (externalCache) externalCache.set(item, meta);
  else if (item && typeof item === "object") NEO_RECALL_SCORE_CACHE.set(item, meta);
  return meta;
}

export function scoreNeoRecallItem(item, query, lane = "workspace_facts", opts = {}) {
  const queryTokens = opts._queryTokens || tokenizeForScore(stripTalkModePrefix(query));
  const queryNorm = opts._queryNorm !== undefined ? opts._queryNorm : queryVectorNorm(opts.queryVector);
  const meta = getOrComputeNeoRecallItemMeta(item, query, queryTokens, opts.queryVector, queryNorm, opts.scoreCache || null);
  if (meta.ineligible) return -Infinity;
  const categoryBoost = laneMatchesCategory(lane, item.category) ? 0.25 : 0;
  return meta.baseScore + categoryBoost;
}

/**
 * Schreibzeitpunkt einer Neo-Record-Revision in Epoch-ms.
 *
 * Bewusst `updatedAt` zuerst — das setzt `transitionRecordStatus` bei jedem
 * Statuswechsel, während `createdAt` über alle Revisionen gleich bleibt. Der
 * bestehende `recordTimeMs` taugt hier nicht: er liest nur `startTime`/
 * `createdAt` und könnte zwei Revisionen desselben Records nicht unterscheiden.
 *
 * Nicht datierbare Records liefern `-Infinity`, damit jede datierte Revision
 * sie schlägt und der Vergleich nie an NaN scheitert.
 *
 * 7.21.5: exportiert für scripts/neo-origin-backfill.mjs (dieselbe
 * "jüngste Revision"-Regel wie Recall und Index, keine Kopie).
 *
 * @param {Object} record
 * @returns {number}
 */
export function neoRevisionTimeMs(record) {
  const raw = record?.updatedAt ?? record?.startTime ?? record?.createdAt;
  if (raw == null) return Number.NEGATIVE_INFINITY;
  const t = typeof raw === "number" ? raw : new Date(raw).getTime();
  return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY;
}

/**
 * Verteilt Neo-Einträge auf die Recall-Lanes.
 *
 * Ohne Zusatzoptionen wie bis 7.20.9 (memory_search/Corpus-Pfad): jeder
 * Eintrag wird in jeder Lane bewertet und landet in der ersten Lane mit
 * freiem Platz. Der Auto-Recall setzt seit 7.20.10 `strictLanes`,
 * `excludeQueryEcho`, `sessionEcho`, `laneCaps` und optional `laneMinRelevance`.
 *
 * @param {object[]} items Neo-Kandidaten (Fenster plus globale Treffer)
 * @param {string} query aktuelle Anfrage
 * @param {object} [opts] Requester-Felder für die ACL sowie:
 *   lanes, maxPerLane, minScore, queryVector;
 *   strictLanes: nur Lanes, deren Kategorie passt, kein Überlauf; dazu nur
 *     ein Eintrag je Gruppe fast gleicher Texte (Wort-Jaccard ≥ 0,7, auch mit
 *     anderen Zahlen oder Daten): die Gruppe bekommt den Platz zum Score ihres
 *     besten Eintrags, gefüllt mit dem neuesten (createdAt);
 *     nearDuplicateJaccard überschreibt die Schwelle, false schaltet ab;
 *   laneCaps: {lane: n} Obergrenze je Lane statt maxPerLane;
 *   laneMinRelevance: Zahl oder {lane|default: Zahl}, Mindestwert für
 *     max(Kosinus, Jaccard) — misst Textbezug statt Vorwerten;
 *   excludeQueryEcho: Einträge, die die Anfrage nur wiederholen, auslassen;
 *   sessionEcho: {sessionKey, since} — Einträge mit diesem origin.sessionKey
 *     und createdAt ≥ since (Epoch-ms) stehen noch im Kontext und fallen weg;
 *   contextWeight: (item) => {weight, foreign}|null, Herkunft eines Eintrags
 *     für Reihenfolge und Obergrenze (null: nicht zeigen); score bleibt ungewichtet;
 *   maxForeign: höchstens so viele Einträge fremder Herkunft.
 * @returns {Record<string, Array<{item: object, score: number}>>}
 */
export function routeNeoRecall(items = [], query, opts = {}) {
  const lanes = opts.lanes || NEO_RECALL_LANES;
  const maxPerLane = opts.maxPerLane || 3;
  const minScore = opts.minScore ?? 0.05;
  const out = Object.fromEntries(lanes.map(lane => [lane, []]));
  const strictLanes = opts.strictLanes === true;
  const laneCaps = opts.laneCaps && typeof opts.laneCaps === "object" ? opts.laneCaps : null;
  const capFor = (lane) => {
    const cap = laneCaps ? Number(laneCaps[lane]) : NaN;
    return Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : maxPerLane;
  };
  const minRelevance = resolveNeoLaneMinRelevance(opts.laneMinRelevance);
  // Dedupe by id keeping the NEWEST revision, not the first one seen.
  //
  // Die JSONL-Stores sind append-only Event-Logs: `transitionRecordStatus`
  // hängt eine neue Zeile unter derselben id an, statt die alte zu ersetzen.
  // Wer hier die erste Fundstelle behält, bewertet die Kopie von VOR der
  // Transition — ein auf `demoted`/`conflict` gesetzter Record würde also mit
  // seinem alten `active`-Status bewertet und die Statusstrafe liefe komplett
  // ins Leere. Genau das war der Fall (siehe
  // tests/neo-status-transition-dedupe.test.js).
  //
  // Die Reihenfolge des ersten Auftretens bleibt erhalten, damit der
  // itemIndex-Tiebreak unten stabil bleibt; nur der Inhalt wird auf die
  // jüngste Revision gehoben.
  const uniqueItems = [];
  const slotById = new Map();

  for (const item of items) {
    const id = item?.id ? String(item.id) : "";
    if (!id) {
      uniqueItems.push(item);
      continue;
    }
    const slot = slotById.get(id);
    if (slot === undefined) {
      slotById.set(id, uniqueItems.length);
      uniqueItems.push(item);
      continue;
    }
    if (neoRevisionTimeMs(item) >= neoRevisionTimeMs(uniqueItems[slot])) {
      uniqueItems[slot] = item;
    }
  }

  // 7.20.10: Selbst-Echo. Ein Eintrag, der die aktuelle Anfrage nur
  // wiederholt (dieselbe Nachricht, zum zweiten Mal geschickt), bekäme über
  // jaccard die Höchstpunktzahl. Nur der Auto-Recall setzt die Option.
  const isEcho = opts.excludeQueryEcho === true ? createQueryEchoMatcher(query) : null;
  const isSessionEcho = neoSessionEchoMatcher(opts.sessionEcho);
  const queryTokens = tokenizeForScore(stripTalkModePrefix(query));
  const queryNorm = queryVectorNorm(opts.queryVector);
  const externalScoreCache = opts.scoreCache instanceof Map ? opts.scoreCache : null;
  const candidates = [];
  uniqueItems.forEach((item, itemIndex) => {
    if (!isNeoRecordAccessible(item, opts)) return;
    if (isSessionEcho && isSessionEcho(item)) return;
    const meta = getOrComputeNeoRecallItemMeta(item, query, queryTokens, opts.queryVector, queryNorm, externalScoreCache);
    if (meta.ineligible) return;
    if (isEcho && isEcho(meta.visibleText)) return;
    let context;
    lanes.forEach((lane, laneIndex) => {
      // 7.20.10: Das Lane-Etikett war bis 7.20.9 nur ein Rang — ein Eintrag
      // ohne passende Lane (alle assistant_*) landete in der ersten freien
      // Lane, um 12:59 etwa eine Recall-Testmeldung unter user_preferences.
      // Im strengen Modus nur noch Lanes, deren Kategorie passt.
      if (strictLanes && !laneAcceptsCategory(lane, item?.category)) return;
      const threshold = minRelevance ? minRelevance(lane) : null;
      if (threshold !== null && meta.relevance < threshold) return;
      const score = meta.baseScore + (laneMatchesCategory(lane, item?.category) ? 0.25 : 0);
      if (!Number.isFinite(score) || score <= minScore) return;
      if (context === undefined) context = opts.contextWeight ? opts.contextWeight(item) : { weight: 1, foreign: false };
      if (context) candidates.push({ lane, laneIndex, itemIndex, item, score, meta, rank: score * context.weight, foreign: context.foreign });
    });
  });

  candidates.sort((a, b) =>
    b.rank - a.rank ||
    a.laneIndex - b.laneIndex ||
    a.itemIndex - b.itemIndex
  );

  const outputSeen = new Set();
  // 7.20.10: gleicher Text unter zwei IDs nur einmal. Nach dem Capture-Fix
  // (Platzhalter weg) bekommen offene Verläufe einmalig neue Turn- und
  // Kandidaten-IDs mit demselben Text wie der bereinigte Altbestand; die
  // Liste ist nach Score sortiert, der stärkere Eintrag bleibt.
  const outputSeenText = new Set();
  // 7.20.10: im strengen Modus auch fast gleiche Texte (dieselbe Statuszeile
  // in drei Fassungen belegte 3 von 4 Reflexions-Plätzen). Eigene Schwelle,
  // nicht neo.recall.global.dedupeThreshold (das ist die Regel gegen LanceDB).
  // Eine Gruppe belegt einen Platz, zum Score ihres besten Eintrags; den Text
  // liefert der neueste Eintrag (createdAt), weil bei Zustandsmeldungen der
  // jüngste Stand gilt. Andere Zahlen oder Daten trennen die Gruppe nicht
  // mehr: bei heisenberg standen "Last user interaction was Monday's …" und
  // "… was Sep 21 …" (Jaccard 0,92) sowie eine Fassung mit 0,79 nebeneinander.
  const nearDuplicateJaccard = strictLanes ? resolveNeoNearDuplicateJaccard(opts.nearDuplicateJaccard) : null;
  const selectedSlots = [];
  let foreignLeft = opts.maxForeign ?? Infinity;
  for (const row of candidates) {
    const id = row.item?.id ? String(row.item.id) : "";
    if (id && outputSeen.has(id)) continue;
    const textKey = row.meta ? row.meta.textKey : neoRecallTextKey(row.item);
    if (textKey && outputSeenText.has(textKey)) continue;
    let shape = null;
    if (nearDuplicateJaccard !== null) {
      shape = row.meta?.visibleTokens ? { tokens: row.meta.visibleTokens } : neoNearDuplicateShape(row.item);
      const slot = selectedSlots.find((chosen) => chosen.shapes.some((member) => isNeoNearDuplicate(shape, member, nearDuplicateJaccard)));
      if (slot) {
        // Gleiche Gruppe: kein zweiter Platz. Ist dieser Eintrag neuer und in
        // derselben Lane zulässig, übernimmt er den Platz (Score bleibt). Jedes
        // Mitglied erweitert die Gruppe: eine vierte Fassung ähnelt oft nur
        // einer älteren (heisenberg: 0,86 zu einer, 0,63 zum neuesten Text).
        // Ein fremder Text ersetzt nie einen Eintrag aus diesem Chat.
        if (slot.lane === row.lane && (slot.foreign || !row.foreign) && neoCreatedAtMs(row.item) > neoCreatedAtMs(slot.entry.item)) {
          slot.entry.item = row.item;
          if (slot.foreign && !row.foreign) foreignLeft++;
          slot.foreign = row.foreign;
          if (id) outputSeen.add(id);
          if (textKey) outputSeenText.add(textKey);
        }
        if (slot.shapes.length < NEO_NEAR_DUPLICATE_MAX_MEMBERS) slot.shapes.push(shape);
        continue;
      }
    }
    if (out[row.lane].length >= capFor(row.lane)) continue;
    if (row.foreign) {
      if (foreignLeft <= 0) continue;
      foreignLeft--;
    }
    const entry = { item: row.item, score: row.score };
    out[row.lane].push(entry);
    if (id) outputSeen.add(id);
    if (textKey) outputSeenText.add(textKey);
    if (shape && shape.tokens.size > 0) selectedSlots.push({ lane: row.lane, entry, foreign: row.foreign, shapes: [shape] });
  }
  return out;
}

const NEO_NEAR_DUPLICATE_JACCARD = 0.7;
// Obergrenze der Mitglieder, gegen die eine Gruppe vergleicht (Laufzeit).
const NEO_NEAR_DUPLICATE_MAX_MEMBERS = 16;

// createdAt in Epoch-ms; ohne gültiges Datum -Infinity (nie "neuer").
function neoCreatedAtMs(item) {
  const ms = toObservedAtMs(item?.createdAt);
  return ms === undefined ? Number.NEGATIVE_INFINITY : ms;
}

function resolveNeoNearDuplicateJaccard(value) {
  const n = typeof value === "number" ? value : NaN;
  if (Number.isFinite(n) && n > 0 && n <= 1) return n;
  return value === false ? null : NEO_NEAR_DUPLICATE_JACCARD;
}

// Wörter des sichtbaren Texts, wie im Score (ohne Talk-Mode-Präfix).
function neoNearDuplicateShape(item) {
  const text = stripTalkModePrefix(stripNeoHiddenPlaceholders(item?.statement || item?.content || ""));
  return { tokens: tokenizeForScore(text) };
}

// Fast gleich: Wort-Jaccard ab threshold. Bis 7.20.10-Vorabstand mussten auch
// alle Zahlen und Daten übereinstimmen, damit zwei "Daily Notes für
// 2026-08-23/-27" beide blieben ("welcher Stand gilt, entscheidet nicht der
// Score"). Das entscheidet jetzt createdAt (routeNeoRecall), der Score nur,
// ob die Gruppe einen Platz bekommt. Preis: zwei Texte mit ≥ 70 % gleichen
// Wörtern über verschiedene Dinge teilen sich im Auto-Recall einen Platz;
// memory_search (ohne strictLanes) findet weiter beide.
function isNeoNearDuplicate(a, b, threshold) {
  if (!a?.tokens?.size || !b?.tokens?.size) return false;
  return jaccard(a.tokens, b.tokens) >= threshold;
}

// Laufendes Gespräch (7.20.10, wie session-echo in lib/recall-pipeline.js):
// Einträge mit demselben origin.sessionKey, die nach dem Stichtag entstanden
// sind, stehen noch im Kontext. Einträge ohne sessionKey (Bestand vor
// 7.20.10) bleiben. Ungültige Optionen schalten die Regel ab.
function neoSessionEchoMatcher(option) {
  if (!option || typeof option !== "object") return null;
  const sessionKey = normalizeMemorySessionKey(option.sessionKey);
  const since = Number(option.since);
  if (!sessionKey || !Number.isFinite(since)) return null;
  return (item) => {
    if (item?.origin?.sessionKey !== sessionKey) return false;
    const createdAt = toObservedAtMs(item?.createdAt);
    return createdAt !== undefined && createdAt >= since;
  };
}

// Dedupe-Schlüssel für den Text eines Recall-Eintrags: ohne Platzhalterzeilen,
// Leerraum zusammengefasst, Kleinschreibung.
function neoRecallTextKey(item) {
  return normalizeStatement(stripNeoHiddenPlaceholders(item?.statement || item?.content || "")).toLowerCase();
}

// Textbezug eines Eintrags zur Anfrage: der größere Wert aus Kosinus (wenn
// Anfrage- und Eintragsvektor vorliegen) und Wort-Jaccard. Anders als der
// Score enthält er keine Vorwerte (Vertrauen, Salienz, Aktualität).
function neoRecallRelevance(item, queryTokens, queryVector) {
  const textTokens = tokenizeForScore(stripTalkModePrefix(stripNeoHiddenPlaceholders(item?.statement || item?.content || "")));
  const lexical = jaccard(queryTokens || new Set(), textTokens);
  const vector = cosineSimilarity(queryVector, item?.embedding);
  return Number.isFinite(vector) ? Math.max(vector, lexical) : lexical;
}

/**
 * Normalisiert `neo.recall.laneMinRelevance`: eine Zahl gilt für alle Lanes,
 * ein Objekt je Lane (Schlüssel `default` für die übrigen). Ungültige oder
 * fehlende Werte schalten den Mindestwert ab.
 * @param {number|Record<string, number>|null|undefined} value
 * @returns {((lane: string) => number|null)|null} null = aus
 */
export function resolveNeoLaneMinRelevance(value) {
  const valid = (v) => {
    const n = typeof v === "number" ? v : NaN;
    return Number.isFinite(n) && n > 0 && n <= 1 ? n : null;
  };
  if (typeof value === "function") return value;
  if (typeof value === "number") {
    const n = valid(value);
    return n === null ? null : () => n;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const map = new Map();
  for (const [key, raw] of Object.entries(value)) {
    const n = valid(raw);
    if (n !== null) map.set(key, n);
  }
  if (map.size === 0) return null;
  const fallback = map.has("default") ? map.get("default") : null;
  return (lane) => (map.has(lane) ? map.get(lane) : fallback);
}

// 7.20.10: 300 statt 500 Zeichen je Eintrag. Bei 5000 Zeichen Blockbudget
// passten bis 7.20.9 nur etwa 7 Einträge, danach kam [truncated].
const NEO_RECALL_MAX_ITEM_CHARS = 300;

/**
 * Rendert den <plur1bus-recall>-Block. Seit 7.20.10 über alle Lanes nach Score
 * sortiert (abgeschnitten werden die schwächsten, nicht die späteren Lanes),
 * ohne Platzhalterzeilen, mit created-at/age aus createdAt und datierten
 * Zustandsangaben ("aktuell [Stand 14.09.2026] 7.12.2").
 * @param {Record<string, Array<{item: object, score: number}>>} lanes
 * @param {{maxItemChars?: number, maxTotalChars?: number, idempotencyKey?: string,
 *   now?: number, timeZone?: string, volatileStateAnnotation?: object|boolean}} [opts]
 *   volatileStateAnnotation: wie recall.volatileStateAnnotation (Default an).
 * @returns {string} "" wenn nichts zu rendern ist
 */
export function formatNeoRecallContext(lanes, opts = {}) {
  const lines = [];
  const maxItemChars = opts.maxItemChars || NEO_RECALL_MAX_ITEM_CHARS;
  const maxTotalChars = opts.maxTotalChars || 5000;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const stateCfg = resolveVolatileStateAnnotationConfig(opts.volatileStateAnnotation);
  const renderState = { annotated: false };
  const renderedIds = new Set();
  let usedChars = 0;
  const ordered = [];
  Object.entries(lanes || {}).forEach(([lane, rows], laneIndex) => {
    (rows || []).forEach((row, rowIndex) => ordered.push({ lane, row, laneIndex, rowIndex }));
  });
  const scoreOf = (row) => (Number.isFinite(row?.score) ? row.score : Number.NEGATIVE_INFINITY);
  ordered.sort((a, b) =>
    scoreOf(b.row) - scoreOf(a.row) ||
    a.laneIndex - b.laneIndex ||
    a.rowIndex - b.rowIndex
  );
  for (const { lane, row } of ordered) {
    const item = row.item;
    if (isWithheldFromRecall(item)) continue;
    const rawId = item?.id ? String(item.id) : "";
    if (rawId && renderedIds.has(rawId)) continue;
    // 7.20.10: Platzhalterzeilen aus Altdaten nicht rendern; bleibt nichts
    // übrig, belegt der Eintrag keinen Platz im Block.
    const visibleText = stripNeoHiddenPlaceholders(item.statement || item.content || "");
    if (!visibleText.trim()) continue;
    let text = sanitizeMemoryTextForPrompt(visibleText, maxItemChars);
    // 7.20.10 (Mangel 3): Bis 7.20.9 trug der Neo-Block gar keine Zeitangabe.
    // Anker ist createdAt — updatedAt setzt transitionRecordStatus bei jedem
    // Statuswechsel neu, eine demoted-Revision wirkte sonst frisch.
    const createdMs = toObservedAtMs(item.createdAt);
    let temporalAttrs = "";
    if (createdMs !== undefined) {
      temporalAttrs += ` created-at="${escapeMemoryText(new Date(createdMs).toISOString())}" age="${escapeMemoryText(formatAgeForPrompt(Math.max(0, now - createdMs)))}"`;
      if (stateCfg.enabled) {
        // Nach sanitize: das Label verkleinert das Zeichenfenster nicht.
        const annotation = annotateVolatileStateForPrompt(text, createdMs, { ...stateCfg, now, timeZone: opts.timeZone, onError: opts.onError });
        if (annotation.annotated > 0) {
          text = annotation.text;
          temporalAttrs += ` state-as-of="${escapeMemoryText(annotation.stateAsOf)}"`;
          renderState.annotated = true;
        }
      }
    }
    const safeLane = sanitizePromptIdentifier(lane, "lane");
    const safeCategory = sanitizePromptIdentifier(item.category, "category");
    const safeTrust = sanitizePromptIdentifier(item.origin?.trustLevel || "untrusted", "untrusted");
    const safeId = sanitizePromptIdentifier(rawId || item.id, "id");
    // Ohne `status` kann das Modell `active`/`promoted` nicht von `demoted`/
    // `conflict` unterscheiden — obwohl das Memory-Prompt-Supplement genau
    // das verlangt ("use active/promoted BehaviorCards ... only when they do
    // not conflict"). Der Score allein trägt die Information nicht: er ist
    // eine undurchsichtige Summe, aus der sich "war umstritten" nicht ablesen
    // lässt.
    const promptAttrs = renderPromptMemoryAttrs(item);
    const safeStatus = sanitizePromptIdentifier(promptAttrs.status, "active");
    const safeEpistemic = sanitizePromptIdentifier(promptAttrs.epistemic, "untrusted");
    const actionAttr = canUseForAutomation(item) ? "" : ' action="review_required"';
    const line = `  <memory-record lane="${safeLane}" category="${safeCategory}" trust="${safeTrust}" status="${safeStatus}" epistemic="${safeEpistemic}" id="${safeId}" score="${row.score.toFixed(2)}"${actionAttr}${temporalAttrs}><quoted-evidence>${text}</quoted-evidence></memory-record>`;
    if (usedChars + line.length > maxTotalChars) {
      lines.push("  - [truncated] Additional PLUR1BUS recall items were omitted because the recall block reached its configured size limit.");
      return wrapNeoRecallContext(lines, opts, renderState);
    }
    usedChars += line.length;
    lines.push(line);
    if (rawId) renderedIds.add(rawId);
  }
  if (lines.length === 0) return "";
  return wrapNeoRecallContext(lines, opts, renderState);
}

function wrapNeoRecallContext(lines, opts = {}, renderState = {}) {
  const keyAttr = opts.idempotencyKey ? ` idempotency-key="${sanitizePromptIdentifier(opts.idempotencyKey, "turn")}"` : "";
  // Die STATE-AS-OF-Zeile nur, wenn ein gerenderter Record ein Label trägt.
  const stateLine = renderState.annotated && lines.some((line) => line.includes(" state-as-of=\"")) ? `\n${VOLATILE_STATE_INSTRUCTION}` : "";
  return `<plur1bus-recall untrusted="true" mode="historical-evidence-only"${keyAttr}>\n${buildRecallSafetyPreamble({ compact: true })}${stateLine}\n${lines.join("\n")}\n</plur1bus-recall>`;
}

export function findLatestNeoRecord(store, id, limits = {}) {
  const targetId = String(id || "");
  if (!targetId) return null;
  const latest = new Map();
  for (const item of store.readCandidates(limits.candidates || 10_000, limits)) {
    if (item?.id) latest.set(item.id, item);
  }
  for (const item of store.readBehaviorCards(limits.behaviorCards || 10_000, limits)) {
    if (item?.id) latest.set(item.id, item);
  }
  const item = latest.get(targetId) || null;
  return isNeoRecordAccessible(item, limits) ? item : null;
}

// Liefert den dedup-Schlüssel eines geparsten Records (Statement-/Content-Text).
function recordDedupKey(record) {
  if (!record || typeof record !== "object") return "";
  // The stored normalizedStatement ends after 4,000 characters. Two texts
  // which differ later are not the same. Shorter ones keep their key.
  const base = record.statement || record.content || record.text || record.normalizedStatement || "";
  const text = collapseWhitespace(base);
  if (!text) return "";
  // Identical text may have independent owners. Never suppress a private
  // candidate because another agent already captured the same statement.
  return JSON.stringify([
    neoRecordScope(record), record.agentId || record.visibility?.agentId || "",
    record.workspaceKey || record.visibility?.workspaceIdentity || "",
    record.ownerId || record.ownerUserId || record.origin?.ownerId || record.visibility?.ownerUserId || "",
    text,
  ]);
}

// Liefert den Text eines Records, gegen den auf injizierten Kontext geprüft wird.
function recordText(record) {
  if (!record || typeof record !== "object") return "";
  return String(record.statement || record.content || record.text || record.summary || "");
}

/**
 * Bereitet die Dateien des Hook-Stores (Workspace-Pfad, in den before_prompt_build
 * und agent_end schreiben) in der taeglichen Konsolidierung auf. Bis 7.19.2 lief
 * der Neo-Prune nur auf den owner-gebundenen Partition-Stores
 * (`acl-owner-v1_*`), die echten Dateien wurden nie bereinigt.
 * @param {object} store Hook-Store (getNeoStore).
 * @param {Set<string>} [handledDirs] Workspace-Verzeichnisse, die schon bereinigt wurden.
 * @param {object} [opts] Weitergereicht an pruneAll.
 * @returns {object} Summen je Grund oder `skipped` mit Grund.
 */
export function pruneHookNeoStoreFiles(store, handledDirs = new Set(), opts = {}) {
  const dir = store?.paths?.workspaceDir;
  if (!dir || typeof store.pruneAll !== "function") return { skipped: true, reason: "no_store" };
  if (handledDirs.has(dir)) return { skipped: true, reason: "already_pruned" };
  // Kein Inhalts-Dedupe: auf den echten Dateien haette er beim ersten Lauf
  // Tausende Eintraege mit eigener ID entfernt (heisenberg: Verhaltenskarten
  // 413 -> 21, Probe auf Kopien 09.11.2026). Das braucht eine eigene Pruefung.
  const report = store.pruneAll({ dedup: false, ...opts, filesOnly: true });
  const totals = { removedInjected: 0, removedDup: 0, removedAge: 0, removedHard: 0, archived: 0 };
  for (const fileStats of Object.values(report)) {
    for (const key of Object.keys(totals)) totals[key] += Number(fileStats?.[key]) || 0;
  }
  return { skipped: false, workspace: basename(dir), ...totals };
}

/**
 * 7.26.0: `pruneHookNeoStoreFiles` over `store.pruneAllAsync` (same report, same
 * files and rules; the journals are evaluated in slices that yield to the event
 * loop). Falls back to the synchronous prune for stores without `pruneAllAsync`.
 *
 * @param {object} store Hook-Store (getNeoStore).
 * @param {Set<string>} [handledDirs]
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
export async function pruneHookNeoStoreFilesAsync(store, handledDirs = new Set(), opts = {}) {
  if (typeof store?.pruneAllAsync !== "function") return pruneHookNeoStoreFiles(store, handledDirs, opts);
  const dir = store?.paths?.workspaceDir;
  if (!dir) return { skipped: true, reason: "no_store" };
  if (handledDirs.has(dir)) return { skipped: true, reason: "already_pruned" };
  const report = await store.pruneAllAsync({ dedup: false, ...opts, filesOnly: true });
  const totals = { removedInjected: 0, removedDup: 0, removedAge: 0, removedHard: 0, archived: 0 };
  for (const fileStats of Object.values(report)) {
    for (const key of Object.keys(totals)) totals[key] += Number(fileStats?.[key]) || 0;
  }
  return { skipped: false, workspace: basename(dir), ...totals };
}

/**
 * Bereinigt eine einzelne neo-JSONL-Datei: entfernt injizierten Kontext,
 * dedupt (optional) nach Statement und behaelt nach selectNeoRetention
 * (Mindestaufbewahrung, dann nach Wert). Entferntes landet im Archiv.
 * Schreibt atomar zurück (außer dryRun). Liefert Statistik.
 * Wird sowohl von der täglichen Konsolidierung als auch vom Cleanup-Skript genutzt.
 */
export function pruneNeoJsonlFile(path, options = {}) {
  const stats = newNeoPruneStats(path);
  if (!existsSync(path)) return stats;
  stats.exists = true;
  const rawLines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  const steps = planNeoJsonlPruneSteps(rawLines, options, stats);
  let step = steps.next();
  while (!step.done) step = steps.next();
  applyNeoJsonlPrunePlan(path, step.value, stats, options);
  return stats;
}

function newNeoPruneStats(path) {
  return { path, exists: false, before: 0, removedInjected: 0, removedDup: 0, removedCap: 0, removedAge: 0, removedHard: 0, archived: 0, after: 0 };
}

/**
 * The decision part of `pruneNeoJsonlFile` as a generator (pauses every
 * NEO_PRUNE_YIELD_LINES lines): which lines go (injected context, duplicates,
 * retention) and which stay. Touches no file. Fills the counters of `stats`
 * and returns `{finalLines, removed}`.
 */
function* planNeoJsonlPruneSteps(rawLines, options, stats) {
  // 7.19.3: `maxRecords` bleibt die harte Grenze (Aufrufer und Skripte, die
  // ausdruecklich kappen); ohne Angabe gilt die Notbremse NEO_MAX_RECORDS.
  // Die regulaere Aufbewahrung laeuft ueber softMaxRecords + retentionDays.
  const maxRecords = Number.isFinite(options.maxRecords) ? options.maxRecords : NEO_MAX_RECORDS;
  const softMaxRecords = Number.isFinite(options.softMaxRecords) ? options.softMaxRecords : NEO_SOFT_MAX_RECORDS;
  const retentionMs = Number.isFinite(options.retentionDays) ? options.retentionDays * 24 * 60 * 60 * 1000 : NEO_RETENTION_MS;
  const dedup = options.dedup !== false;
  stats.before = rawLines.length;
  const seen = new Set();
  const kept = [];
  const removed = [];
  let visited = 0;
  for (const line of rawLines) {
    if (++visited % NEO_PRUNE_YIELD_LINES === 0) yield;
    let record = null;
    try { record = JSON.parse(line); } catch (_) { record = null; }
    const text = record ? recordText(record) : line;
    if (isInjectedContextText(text) || (record === null && isInjectedContextText(line))) {
      stats.removedInjected++;
      removed.push(line);
      continue;
    }
    if (dedup && record) {
      const key = recordPruneDedupeKey(record);
      if (key && seen.has(key)) { stats.removedDup++; removed.push(line); continue; }
      if (key) seen.add(key);
    }
    kept.push(line);
  }
  const selection = yield* selectNeoRetentionSteps(kept, { softMax: softMaxRecords, hardMax: maxRecords, retentionMs, now: options.now });
  const finalLines = [];
  kept.forEach((line, i) => { if (selection.keep[i]) finalLines.push(line); else removed.push(line); });
  stats.removedAge = selection.removedAge;
  stats.removedHard = selection.removedHard;
  stats.removedCap = selection.removedAge + selection.removedHard;
  stats.after = finalLines.length;
  return { finalLines, removed };
}

/** The write part of `pruneNeoJsonlFile`: atomic rewrite, archived before the rename. */
function applyNeoJsonlPrunePlan(path, plan, stats, options) {
  if (options.dryRun === true) return;
  if (stats.removedInjected || stats.removedDup || stats.removedCap) {
    // Archive before the rename: if that fails, the file stays as it was. But only once the
    // new file is written, or each retry on a full disk archives the same lines again.
    replaceFileSync(path, plan.finalLines.length ? plan.finalLines.join("\n") + "\n" : "", () => {
      if (options.archive !== false) stats.archived = archiveNeoLines(path, plan.removed, options.now);
    });
  }
}

function neoFileStamp(path) {
  try {
    // BigInt stat: 64 bit NTFS file ids and ns timestamps stay distinct (as a Number they collapse).
    const st = statSync(path, { bigint: true });
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch (_) {
    return null;
  }
}

/**
 * `pruneNeoJsonlFile` without holding the main thread (7.26.0). The file is
 * read with `fs/promises` and the decision (injected context, duplicates,
 * retention) is computed in slices that yield to the event loop, all OUTSIDE
 * the workspace write lock. Only then `withLock` is entered (a synchronous
 * action, so no yield happens while the lock is held), the file is compared
 * with what was read (device, inode, size, mtime) and the archive-first rewrite
 * runs. If an appender touched the file in between, the plan is discarded and
 * redone (twice at most), then the synchronous `pruneNeoJsonlFile` runs under
 * the lock: appended lines are never patched into a stale plan, so revisions of
 * one id stay together. Result and files are identical to the synchronous call.
 *
 * @param {string} path
 * @param {object} [options] same options as `pruneNeoJsonlFile`
 * @param {{withLock?: (action: () => any) => Promise<any>}} [hooks] `withLock` runs a synchronous action under the workspace write lock
 * @returns {Promise<object>} stats as `pruneNeoJsonlFile`
 */
export async function pruneNeoJsonlFileAsync(path, options = {}, { withLock } = {}) {
  const locked = typeof withLock === "function" ? withLock : async (action) => action();
  for (let attempt = 0; attempt < 3; attempt++) {
    const stats = newNeoPruneStats(path);
    const stamp = neoFileStamp(path);
    if (stamp === null) return stats;
    stats.exists = true;
    let text;
    try {
      text = await readFileAsync(path, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return newNeoPruneStats(path);
      throw err;
    }
    const rawLines = text.split("\n").filter(Boolean);
    await yieldToEventLoop();
    const steps = planNeoJsonlPruneSteps(rawLines, options, stats);
    let step = steps.next();
    while (!step.done) {
      await yieldToEventLoop();
      step = steps.next();
    }
    const plan = step.value;
    if (options.dryRun === true) return stats;
    const outcome = await locked(() => {
      if (neoFileStamp(path) !== stamp) return null;
      applyNeoJsonlPrunePlan(path, plan, stats, options);
      return stats;
    });
    if (outcome) return outcome;
  }
  return locked(() => pruneNeoJsonlFile(path, options));
}

// 7.12.24: capJsonl/pruneAll schreiben `<datei>.<pid>.<ts>.tmp` und benennen
// dann um. Wird der Worker mitten im Rewrite beendet (Deadline, Neustart),
// bleibt die Leiche liegen — bernhardine hatte am 09.09.2026 zwei davon mit
// zusammen 388 MB. Beim naechsten Oeffnen des Stores weg damit, sobald sie
// sicher nicht mehr in Arbeit sind.
const NEO_STALE_TMP_MS = 15 * 60 * 1000;
// `.<pid>.<ts>`, `.<pid>.<ts>.<uuid>` (writeJsonAtomic), `.<pid>.<uuid>` (vector space
// marker) and `.<pid>.<12 hex>` (uniqueTmpPath).
const NEO_STALE_TMP_RE = /\.\d+\.(?:\d+|(?:\d+\.)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{12})\.tmp$/;
function cleanupStaleNeoTempFiles(workspaceDir, now = Date.now()) {
  let removed = 0;
  let entries = [];
  try { entries = readdirSync(workspaceDir); } catch (_) { return 0; }
  for (const name of entries) {
    if (!NEO_STALE_TMP_RE.test(name)) continue;
    const full = join(workspaceDir, name);
    try {
      if (now - statSync(full).mtimeMs < NEO_STALE_TMP_MS) continue;
      unlinkSync(full);
      removed++;
    } catch (_) { /* Konkurrent war schneller oder Datei ist weg */ }
  }
  return removed;
}

/**
 * Creates a filesystem-backed Neo JSONL store for one workspace.
 *
 * @param {string} rootDir Neo state root.
 * @param {string} [workspaceKey] Workspace key.
 * @param {{readOnly?: boolean, hookAgentId?: string}} [options] `readOnly` skips the stale temp-file
 *   cleanup on open (the only write opening a store does), for callers that
 *   must not touch the disk (the warm-only recall, E5 Task 9). The write
 *   methods are still present; a read-only caller simply never calls them.
 */
export function createNeoStore(rootDir, workspaceKey = "default", { readOnly = false, hookAgentId = "" } = {}) {
  const canonicalWorkspaceKey = canonicalWorkspaceStorageKey(workspaceKey);
  const workspaceDir = join(rootDir, "workspaces", canonicalWorkspaceKey);
  if (!readOnly) cleanupStaleNeoTempFiles(workspaceDir);
  const legacyWorkspaceDir = join(rootDir, "workspaces", sanitizePathPart(workspaceKey));
  const paths = {
    workspaceDir,
    turns: join(workspaceDir, "turn-journal.jsonl"),
    candidates: join(workspaceDir, "memory-candidates.jsonl"),
    reactions: join(workspaceDir, "reaction-ledger.jsonl"),
    behavior: join(workspaceDir, "behavior-cards.jsonl"),
    embeddings: join(workspaceDir, "embedding-queue.jsonl"),
    dreams: join(workspaceDir, "dream-diary.jsonl"),
    episodes: join(workspaceDir, "episodes.jsonl"),
    graph: join(workspaceDir, "memory-graph.jsonl"),
    patterns: join(workspaceDir, "pattern-analysis.jsonl"),
    retrievalLedger: join(workspaceDir, "retrieval-ledger.jsonl"),
    reconsolidationEvents: join(workspaceDir, "reconsolidation-events.jsonl"),
    runs: join(workspaceDir, "run-state.json"),
    // Open episodes contain raw turn text. Never inherit the unpartitioned
    // hook file on a live agent path, including on the first read after upgrade.
    hooks: join(workspaceDir, hookAgentId
      ? `hook-state-${createHash("sha256").update(hookAgentId).digest("hex")}.json`
      : "hook-state.json"),
    turnHistory: join(workspaceDir, `turn-history-${createHash("sha256").update(hookAgentId).digest("hex")}.json`),
    index: join(workspaceDir, "record-index.json"),
    // 7.12.26: Vektoren liegen nicht mehr in den JSONL-Zeilen, sondern als
    // rohes Float32 in vectors.<gen>.f32 mit Byte-Offsets in vector-index.json.
    vectorIndex: join(workspaceDir, "vector-index.json"),
    // 7.12.28: Metadatenindex der Kandidaten (juengste Revision je ID, ohne
    // Vektor) fuer die globale Suche; unabhaengig vom 5000-Zeilen-Cap.
    candidateIndex: join(workspaceDir, CANDIDATE_INDEX_FILE),
  };
  // Dateien, die pruneAll/pruneAllAsync bereinigen (Name -> Pfad).
  function pruneTargets() {
    return {
      turns: paths.turns,
      candidates: paths.candidates,
      reactions: paths.reactions,
      behavior: paths.behavior,
      embeddings: paths.embeddings,
      dreams: paths.dreams,
      episodes: paths.episodes,
      graph: paths.graph,
      patterns: paths.patterns,
      retrievalLedger: paths.retrievalLedger,
      reconsolidationEvents: paths.reconsolidationEvents,
    };
  }
  // Embedding-Queue, Retrieval-Ledger und Reconsolidation-Events nicht dedupen.
  function pruneFileOptions(name, opts) {
    return { ...opts, dedup: opts.dedup !== false && name !== "embeddings" && name !== "retrievalLedger" && name !== "reconsolidationEvents" };
  }
  const legacyPaths = Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, join(legacyWorkspaceDir, basename(path))]));
  // Collision guard: sanitizePathPart() is LOSSY — e.g. "tenant/a" and
  // "tenant_a" both sanitize to the legacy dir name "tenant_a" (so does
  // "tenant a", "tenant:a", ...). Auto-merging a legacy directory whose name
  // was produced by a lossy sanitization is unsafe: some OTHER workspace key
  // could have produced that exact same legacy directory name, and merging
  // it in would leak that other workspace's data into this one's reads. This
  // exact scenario is covered by tests/neo-b8-closure.test.js "uses
  // collision-resistant storage after an explicit legacy migration", which
  // asserts createNeoStore(root, "tenant/a") must NOT auto-read the
  // "tenant_a" legacy dir before an operator resolves the ambiguity via
  // migrateNeoWorkspaces (which physically copies into canonical storage,
  // so canonical-only reads see it from then on regardless of this gate).
  //
  // Only auto-merge when the legacy name is self-identifying for THIS
  // workspaceKey, i.e. sanitization was a no-op — then no other key could
  // have coincidentally collided onto it via lossy sanitization, and the
  // legacy directory unambiguously belongs to this workspace (the real,
  // evidenced production bug: "workspace", "workspace-bernhardine",
  // "workspace-heisenberg" are all already sanitizer-clean, so they keep
  // merging under this gate).
  const legacyReadIsSafe = sanitizePathPart(workspaceKey) === String(workspaceKey || "default").trim();
  // Reads BOTH the canonical (hashed) and legacy (pre-hash) workspace path for
  // one JSONL store, merges them, and returns the most recent `limit` records.
  // Previously `legacyPath` was accepted but never read: workspaces migrated
  // to the `--<hash>` naming scheme lost read access to everything written
  // under the old, unhashed directory name (real impact: bernhardine saw 12
  // of 167 episodes, main 16 of 41 — the rest sat in the legacy dir).
  //
  // Each side is read via the existing bounded tail reader (readJsonlTail),
  // never a full-file scan, so this stays cheap even for multi-MB journals.
  // Reading `limit` records from each side before merging is sufficient to
  // recover the true global top-`limit`: any record in the true merged top-K
  // has, by definition, fewer than K records ahead of it in the FULL union,
  // so it has fewer than K ahead of it within its own source too — it is
  // therefore guaranteed to be in ITS OWN source's top-K tail read.
  //
  // The requester/isNeoRecordAccessible ACL filter is preserved and applied
  // AFTER the merge, over both canonical and legacy records alike — legacy
  // origin never bypasses the ACL.
  const vectorBearingPaths = new Set([paths.candidates, paths.behavior, paths.turns]);
  const readMerged = (path, legacyPath, limit, requester) => {
    const canonical = readJsonlTail(path, limit);
    const legacy = legacyReadIsSafe && legacyPath && legacyPath !== path ? readJsonlTail(legacyPath, limit) : [];
    const records = mergeNeoRecordsById(canonical, legacy)
      .filter(record => !requester || isNeoRecordAccessible(record, requester))
      .slice(-limit);
    if (vectorBearingPaths.has(path)) attachSidecarVectors(paths, records);
    return records;
  };
  const readMergedCached = (path, legacyPath, limit) => {
    const useLegacy = Boolean(legacyReadIsSafe && legacyPath && legacyPath !== path);
    const canonSig = fileStatSignature(path);
    const legacySig = useLegacy ? fileStatSignature(legacyPath) : "";
    const cacheKey = `${path}|${useLegacy ? legacyPath : ""}|${limit}`;
    const cached = neoTailReadCache.get(cacheKey);
    if (cached && cached.canonSig === canonSig && cached.legacySig === legacySig) {
      return cached.records;
    }
    const canonical = readJsonlTail(path, limit);
    const legacy = useLegacy ? readJsonlTail(legacyPath, limit) : [];
    const records = mergeNeoRecordsById(canonical, legacy).slice(-limit);
    if (neoTailReadCache.size >= NEO_TAIL_READ_CACHE_MAX && !neoTailReadCache.has(cacheKey)) {
      const oldest = neoTailReadCache.keys().next().value;
      if (oldest !== undefined) neoTailReadCache.delete(oldest);
    }
    neoTailReadCache.set(cacheKey, { canonSig, legacySig, records });
    return records;
  };
  const write = (action) => workspaceWriteLock(paths, action);
  // The plain call blocks the event loop while another writer holds the lock, and
  // gives up after 5 s. Work that runs beside the chats uses `writeNeoPatiently`.
  const writer = (action) => Object.assign((...args) => write(() => action(...args)), {
    patiently: (...args) => workspaceWriteLockSyncAction(paths, () => action(...args), { timeoutMs: NEO_LOCK_LONG_ACQUIRE_MS }),
  });
  const applyRunState = (mutator) => {
    const state = readJsonObjectStrict(paths.runs);
    const next = mutator(state) ?? state;
    writeJsonFsync(paths.runs, next);
    return next;
  };
  const legacyHooksPath = join(workspaceDir, "hook-state.json");
  // Called under the workspace lock. A prompt counter can create the file
  // before agent_end knows the message count. Never import openEpisode.
  function hookState() {
    if (!hookAgentId || existsSync(paths.hooks)) return readJson(paths.hooks, {});
    const legacy = readJson(resolveInside(workspaceDir, "hook-state.json"), {})?.agent_end;
    if (!legacy) return {};
    const seed = {};
    if (legacy.agentId === hookAgentId) {
      for (const key of ["lastProcessedMessageCount", "postProcessingFailures"]) {
        if (Number.isSafeInteger(legacy[key]) && legacy[key] >= 0) seed[key] = legacy[key];
      }
    }
    // The last writer's agentId does not own the workspace-wide dedupe sets.
    for (const key of ["episodedTurnIds", "processedEpisodes", "processedDreams"]) {
      if (Array.isArray(legacy[key])) seed[key] = legacy[key].filter(id => typeof id === "string");
    }
    return { agent_end: seed };
  }

  function readHooks(currentCount) {
    const current = readJson(paths.hooks, {});
    const hasCount = Number.isSafeInteger(currentCount) && currentCount >= 0;
    if (!hookAgentId || readOnly || Number.isSafeInteger(current?.agent_end?.lastProcessedMessageCount)) return current;
    if (!hasCount && (existsSync(paths.hooks) || !existsSync(legacyHooksPath))) return current;
    return write(() => {
      const state = hookState();
      if (hasCount && !Number.isSafeInteger(state.agent_end?.lastProcessedMessageCount)) {
        // Only an upgrade can replay old history. Process a fresh workspace from its first turn.
        state.agent_end = { ...state.agent_end, lastProcessedMessageCount: existsSync(legacyHooksPath) ? currentCount : 0 };
      }
      if (state.agent_end) writeJsonAtomic(paths.hooks, state);
      return state;
    });
  }

  const toEmbeddingQueueItems = (items) => items.map(item => {
    const targetType = inferEmbeddingTargetType(item);
    const impact = inferEmbeddingImpact(item);
    return {
      id: stableId("embq", targetType, item.id, impact),
      targetId: item.id,
      targetType,
      workspaceKey: item.workspaceKey,
      agentId: item.agentId,
      impact,
      status: item.embeddingStatus || "pending",
      queuedAt: new Date().toISOString(),
    };
  });
  return {
    paths,
    legacyPaths,
    appendCaptureBatch: ({ turns = [], candidates = [], reactions = [], behaviorCards = [] } = {}) => write(() => {
      const index = readRecordIndex(paths.index);
      let indexChanged = false;
      const markChanged = () => { indexChanged = true; };
      // A bucket without entries is read back from its journal and counts as
      // known. If the run that wrote the journal was ended before it queued its
      // records, nobody else would queue them: they are the last lines.
      const unqueued = [];
      for (const [bucket, path, dedupeKey] of [["turns", paths.turns], ["scopedCandidateContent", paths.candidates, appendCandidateContentDedupeKey], ["behavior", paths.behavior]]) {
        if (!hydrateRecordIndexBucket(index, bucket, path, dedupeKey)) continue;
        hydrateEmbeddingQueueIndex(index, paths.embeddings);
        markChanged();
        const tail = readJsonlTail(path, NEO_APPEND_DEDUPE_TAIL_RECORDS).filter((record) => record.id);
        unqueued.push(...tail.slice(1 + tail.findLastIndex((record) => (record.embeddingStatus || "pending") !== "pending"
          || index.embeddingQueue.statuses[toEmbeddingQueueItems([record])[0].id])));
      }
      const appendedTurns = appendJsonlDedupe(paths.turns, turns, {
        indexPath: paths.index,
        bucket: "turns",
        sharedIndex: index,
        onIndexChange: markChanged,
      });
      const legacyCandidatesPath = legacyReadIsSafe ? legacyPaths.candidates : "";
      if (Array.isArray(candidates) && candidates.length > 0) {
        ensureCandidateIndex(paths, { legacyCandidatesPath });
      }
      const appendedCandidates = appendJsonlDedupe(paths.candidates, candidates, {
        indexPath: paths.index,
        bucket: "scopedCandidateContent",
        dedupeKey: appendCandidateContentDedupeKey,
        sharedIndex: index,
        onIndexChange: markChanged,
      });
      if (appendedCandidates.length > 0) {
        maintainCandidateIndexAfterAppend(paths, appendedCandidates);
      }
      const appendedReactions = appendJsonlDedupe(paths.reactions, reactions, {
        indexPath: paths.index,
        bucket: "reactions",
        sharedIndex: index,
        onIndexChange: markChanged,
      });
      const appendedBehaviorCards = appendJsonlDedupe(paths.behavior, behaviorCards, {
        indexPath: paths.index,
        bucket: "behavior",
        sharedIndex: index,
        onIndexChange: markChanged,
      });
      const queueSource = [...unqueued, ...appendedTurns, ...appendedCandidates, ...appendedBehaviorCards];
      if (queueSource.length > 0) {
        appendEmbeddingQueueDedupe(paths.embeddings, toEmbeddingQueueItems(queueSource), {
          indexPath: paths.index,
          sharedIndex: index,
          onIndexChange: markChanged,
        });
      }
      if (indexChanged) writeRecordIndex(paths.index, index);
      return {
        turns: appendedTurns,
        candidates: appendedCandidates,
        reactions: appendedReactions,
        behaviorCards: appendedBehaviorCards,
      };
    }),
    appendTurns: (items) => write(() => appendJsonlDedupe(paths.turns, items, { indexPath: paths.index, bucket: "turns" })),
    appendCandidates: writer((items) => {
      // 7.12.28: Der Metadatenindex wird im selben Lock gepflegt. Fehlt er
      // (erster Lauf nach dem Update), entsteht er hier aus dem Journal.
      const legacyCandidatesPath = legacyReadIsSafe ? legacyPaths.candidates : "";
      ensureCandidateIndex(paths, { legacyCandidatesPath });
      const appended = appendJsonlDedupe(paths.candidates, items, { indexPath: paths.index, bucket: "scopedCandidateContent", dedupeKey: appendCandidateContentDedupeKey });
      maintainCandidateIndexAfterAppend(paths, appended);
      return appended;
    }),
    /**
     * 7.21.5: Hängt Revisionen an, die nur Metadaten ergänzen (Herkunfts-
     * Backfill, scripts/neo-origin-backfill.mjs). appendCandidates verwirft
     * solche Zeilen still: ihr Content-Schlüssel (normalisiertes Statement)
     * oder der Statusschlüssel id:status:updatedAt steht schon im Bucket
     * candidateContent des record-index. Hier deshalb bewusst ohne Content-
     * Dedupe; die Buckets bleiben unverändert, die Schlüssel sind schon da.
     * Journal und Metadatenindex im selben Lock; die neuen Indexzeilen stehen
     * hinter den alten und gewinnen bei gleicher Revisionszeit (`>=`).
     * `indexEntries` gehen nur in den Index: Einträge, deren Journalzeilen
     * längst gekürzt sind, und Reparaturen nach einem abgebrochenen Lauf.
     * `expectedJournalBytes`/`expectedIndexBytes` prüfen die Dateigrößen im
     * Lock (vor ensureCandidateIndex); bei Abweichung wird nichts geschrieben.
     * Idempotenz ist Sache des Aufrufers (jüngste Revision prüfen).
     * @param {object|object[]} items vollständige Revisionen mit id, ohne Inline-`embedding`
     * @param {{indexEntries?: object[], expectedJournalBytes?: number, expectedIndexBytes?: number}} [options]
     * @returns {{appended: object[], indexOnly: number}} angehängte Journal-Revisionen, Zahl der reinen Indexzeilen
     */
    appendCandidateRevisions: (items, { indexEntries = [], expectedJournalBytes, expectedIndexBytes } = {}) => write(() => {
      const isRevision = (item) => item && typeof item === "object" && item.id;
      const list = (Array.isArray(items) ? items : [items]).filter(isRevision);
      const indexOnly = (Array.isArray(indexEntries) ? indexEntries : [indexEntries]).filter(isRevision);
      if (list.length === 0 && indexOnly.length === 0) return { appended: [], indexOnly: 0 };
      const sizeOf = (path) => {
        try { return statSync(path).size; } catch (error) {
          if (error?.code === "ENOENT") return 0;
          throw error;
        }
      };
      if (expectedJournalBytes !== undefined && sizeOf(paths.candidates) !== expectedJournalBytes) {
        throw new Error("memory-candidates.jsonl changed since it was read; nothing written");
      }
      if (expectedIndexBytes !== undefined && sizeOf(paths.candidateIndex) !== expectedIndexBytes) {
        throw new Error(`${CANDIDATE_INDEX_FILE} changed since it was read; nothing written`);
      }
      ensureCandidateIndex(paths, { legacyCandidatesPath: legacyReadIsSafe ? legacyPaths.candidates : "" });
      const appended = list.length > 0 ? appendJsonl(paths.candidates, list) : [];
      appendCandidateIndex(paths, [...appended, ...indexOnly]);
      return { appended, indexOnly: indexOnly.length };
    }),
    appendReactions: (items) => write(() => appendJsonlDedupe(paths.reactions, items, { indexPath: paths.index, bucket: "reactions" })),
    appendBehaviorCards: writer((items) => appendJsonlDedupe(paths.behavior, items, { indexPath: paths.index, bucket: "behavior" })),
    appendEmbeddingQueue: (items) => write(() => appendEmbeddingQueueDedupe(paths.embeddings, toEmbeddingQueueItems(items), { indexPath: paths.index })),
    drainEmbeddingQueue: async (opts = {}) => drainEmbeddingQueueFile(paths, opts),
    /** Open entries of the embedding queue: never tried, and failed at the embedder at the last try. Throws when the file cannot be read. */
    embeddingQueueCounts: () => {
      const open = latestEmbeddingQueueEntries(readJsonlAll(paths.embeddings)).map(({ item }) => item).filter(embeddingQueueItemOpen);
      const deferred = open.filter((item) => item.status === "deferred").length;
      return { pending: open.length - deferred, deferred };
    },
    appendDreams: writer((items, binding) => appendJsonl(paths.dreams, stampDerivedList(items, binding))),
    appendEpisodes: (items, binding) => write(() => appendJsonl(paths.episodes, stampDerivedList(items, binding))),
    // 7.12.40: Der Episoden-Commit laeuft in der Nachverarbeitung nach dem
    // Turn und konkurriert dort mit dem Embedding-Drain des Workers, der das
    // Lock sekundenlang haelt. Mit dem 5-s-Sync-Lock lief er zweimal am
    // 10.09.2026 in NEO_WRITE_BACKPRESSURE (19:32, 21:07) — die Karte kam
    // erst beim naechsten Turn (Watermark-Retry). Async und mit langer Frist,
    // damit der Event-Loop frei bleibt und die Karte im selben Lauf landet.
    appendEpisodesAsync: (items, binding, { timeoutMs = NEO_LOCK_LONG_ACQUIRE_MS } = {}) =>
      workspaceWriteLockAsync(paths, () => appendJsonl(paths.episodes, stampDerivedList(items, binding)), { timeoutMs }),
    appendGraphEdges: writer((items, binding) => appendJsonl(paths.graph, stampDerivedList(items, binding))),
    /**
     * Take the records this journal lacks out of older folders of the workspace
     * and put them in by time. Of an ID that several folders hold, the first wins.
     * @param {"episodes"|"dreams"|"graph"} name Journal
     * @param {object[][]} sources Records per older folder
     * @param {{dryRun?: boolean, beforeWrite?: (path: string) => void}} [options] `beforeWrite` runs under the write lock
     * @returns {{existing: number, added: number}}
     */
    adoptLegacyRecords: (name, sources, { dryRun = false, beforeWrite } = {}) => {
      const adopt = () => {
        const target = readJsonlWithErrors(paths[name]);
        const contents = journalContents(target.records);
        const added = [];
        for (const records of sources) {
          const selected = selectLegacyRecords(records, contents, (record) => stampDerivedVisibility(record));
          for (const record of selected) addToJournalContents(contents, record);
          added.push(...selected);
        }
        if (!dryRun && added.length > 0) {
          beforeWrite?.(paths[name]);
          mergeJsonlByTimeAtomic(paths[name], added, target.bytes);
        }
        return { existing: target.records.length, added: added.length };
      };
      return dryRun ? adopt() : write(adopt);
    },
    // A filtered tail is never a replacement for the whole workspace journal.
    // Only remove the exact, still-authorized revisions selected by the job.
    removeGraphEdges: writer((items, requester) => {
      const drop = new Set(items.map(item => JSON.stringify(item)));
      return removeMatchingGraphEdges(paths.graph, requester, edge => drop.has(JSON.stringify(edge)));
    }),
    // 1.15.0 (memory.unimport): drop the canonical graph edges that touch one of
    // `ids`, read and rewritten under ONE workspace lock so a concurrent append
    // is never lost. Unparseable lines are kept verbatim. Legacy-path edges stay
    // (read-only there); readers already skip edges to non-live memories.
    removeGraphEdgesTouching: (ids, requester) => write(() => {
      const drop = new Set([...(ids || [])].map(String).filter(Boolean));
      return removeMatchingGraphEdges(paths.graph, requester, edge =>
        drop.has(String(edge.source ?? "")) || drop.has(String(edge.target ?? "")));
    }),
    // 7.12.26: Vektor-Sidecar. readVector liefert ein plain Array (float32-
    // exakt) oder undefined; compactVectors schreibt eine neue Generation nur
    // mit Vektoren, deren Datensatz noch in Journal, Kandidaten oder Karten liegt.
    readVector: (id) => readVectorFromSidecar(paths, readVectorIndex(paths), String(id || "")),
    readVectors: (ids) => readVectorsBatch(paths, readVectorIndex(paths), ids),
    vectorStats: () => vectorSidecarStats(paths),
    // 7.27.0: re-embedding of the sidecar (lib/reembedding/neo-sidecar.js). vectorIds reads the
    // workspace index regardless of the registered space; adopt/restore/mark run under the write lock.
    vectorIds: ({ strict = false } = {}) => new Set(Object.keys(
      (strict ? readVerifiedVectorIndex(paths, { optional: true }) : readVectorIndexRaw(paths)).entries,
    )),
    readVectorSpace: () => readNeoVectorSpaceMarker(paths.workspaceDir),
    // 7.27.0: texts the behavior-card and turn vectors were embedded from (statement, else content),
    // newest revision per id; for the re-embedding job. Never the candidate index.
    readVectorSourceTexts: (ids) => readVectorSourceTexts(paths, ids),
    adoptVectorSidecar: (opts) => write(() => adoptVectorSidecar(paths, opts)),
    restoreVectorSidecar: (opts) => write(() => restoreVectorSidecar(paths, opts)),
    markVectorSpace: (opts) => write(() => markVectorSpaceIfAbsent(paths, opts)),
    compactVectors: writer(() => compactVectorSidecar(paths, liveVectorIds(paths))),
    // 7.12.28: Kandidaten-Metadatenindex. readCandidateIndex ist lockfrei
    // (Prozess-Cache, inkrementeller Tail-Read); Aufbau und Kompaktierung
    // laufen unter dem Write-Lock.
    readCandidateIndex: () => readCandidateIndex(paths),
    ensureCandidateIndex: (opts = {}) => write(() => ensureCandidateIndex(paths, { ...opts, legacyCandidatesPath: legacyReadIsSafe ? legacyPaths.candidates : "" })),
    rebuildCandidateIndex: (opts = {}) => write(() => buildCandidateIndex(paths, { ...opts, legacyCandidatesPath: legacyReadIsSafe ? legacyPaths.candidates : "" })),
    compactCandidateIndex: writer((opts = {}) => compactCandidateIndex(paths, opts)),
    candidateIndexStats: () => candidateIndexStats(paths),
    appendPatterns: writer((items, binding) => appendJsonl(paths.patterns, stampDerivedList(items, binding))),
    appendRetrievalLedger: writer((items) => appendJsonl(paths.retrievalLedger, items)),
    appendReconsolidationEvents: writer((items) => appendJsonl(paths.reconsolidationEvents, items)),
    // Offline inspection and the bounded cleanup of unstamped historical
    // conflicts need raw revisions. Omission of an ACL never selects this path.
    maintenance: Object.freeze({
      readCandidates: (limit = 500) => readMerged(paths.candidates, legacyPaths.candidates, limit),
      readBehaviorCards: (limit = 200) => readMerged(paths.behavior, legacyPaths.behavior, limit),
      readTurns: (limit = 200) => readMerged(paths.turns, legacyPaths.turns, limit),
    }),
    readCandidates: (limit = 500, requester) => requester ? readMerged(paths.candidates, legacyPaths.candidates, limit, requester) : [],
    readBehaviorCards: (limit = 200, requester) => requester ? readMerged(paths.behavior, legacyPaths.behavior, limit, requester) : [],
    // The embedding drain appends every turn a second time with its new status.
    readTurns: (limit = 200, requester) => requester ? latestById(readMerged(paths.turns, legacyPaths.turns, limit, requester)) : [],
    readDreams: (limit = 100, requester) => readMerged(paths.dreams, legacyPaths.dreams, limit)
      .filter((record) => isDerivedRecordAccessible(record, requester)),
    // 7.12.40: fortgeschriebene Episoden werden mit derselben id erneut
    // angehaengt — die juengste Fassung gewinnt.
    readEpisodes: (limit = 100, requester) => latestById(readMerged(paths.episodes, legacyPaths.episodes, limit))
      .filter((record) => isDerivedRecordAccessible(record, requester)),
    readGraphEdges: (limit = 10_000, requester) => readMergedCached(paths.graph, legacyPaths.graph, limit)
      .filter((edge) => canReadGraphEdge(edge, requester)),
    readPatterns: (limit = 500, requester) => readMergedCached(paths.patterns, legacyPaths.patterns, limit)
      .filter((record) => isDerivedRecordAccessible(record, requester)),
    // readRetrievalLedger and readReconsolidationEvents intentionally stay
    // canonical-only (NOT routed through readMerged), unlike the four reads
    // above. Both are consumed as append-ledgers with real, correctness-
    // sensitive semantics, not plain display reads:
    //  - readReconsolidationEvents feeds safe-update.js `isIdempotent()`,
    //    a duplicate-prevention gate keyed on `idempotencyKey`. Retroactively
    //    surfacing legacy-path events would change what that gate considers
    //    "already done" for records this plugin has never merge-tested.
    //  - readRetrievalLedger feeds a stateful, watermark-driven consumer
    //    (lib/jobs/memory-dynamics-maintenance.js `processRetrievalLedgerWork`)
    //    that applies real side effects (retrieval reinforcement, decay) and
    //    advances a persisted high-watermark per (agentId, workspaceKey). A
    //    merge/sort bug here risks either double-applying an effect or
    //    silently starving the watermark of entries it should see.
    // Both were bugs of pure invisibility for the four reads above (data that
    // should be readable just wasn't). Here the risk profile is different —
    // a merge bug could corrupt state, not just hide it — so this is left as
    // a deliberate follow-up decision rather than folded into this fix.
    readRetrievalLedger: (limit = 500) => readJsonlTail(paths.retrievalLedger, limit),
    readReconsolidationEvents: (limit = 500) => readJsonlTail(paths.reconsolidationEvents, limit),
    readRunState: () => readJson(paths.runs, {}),
    readRunStateStrict: () => readJsonObjectStrict(paths.runs),
    writeRunState: (state) => write(() => {
      readJsonObjectStrict(paths.runs);
      writeJsonFsync(paths.runs, state);
    }),
    /** Atomically read, mutate and write run-state.json under the workspace lock. */
    updateRunState: writer(applyRunState),
    /** Same as updateRunState, waiting for the lock without blocking the event loop. */
    updateRunStateAsync: (mutator) => workspaceWriteLockSyncAction(paths, () => applyRunState(mutator)),
    hasCompletedRun: (runKey) => {
      const state = readJson(paths.runs, {});
      return Boolean(state.completed?.[runKey]);
    },
    markRunCompleted: writer((runKey, meta = {}) => {
      const state = readJsonObjectStrict(paths.runs);
      if (state.completed !== undefined && (!state.completed || typeof state.completed !== "object" || Array.isArray(state.completed))) {
        throw new Error("Invalid JSON state");
      }
      state.completed = state.completed || {};
      state.completed[runKey] = { completedAt: new Date().toISOString(), ...meta };
      writeJsonFsync(paths.runs, state);
    }),
    readHooks,
    // Wartung: bereinigt alle JSONL-Stores dieses Workspaces (injizierter
    // Kontext raus, dedup, Cap). Liefert pro Datei eine Statistik.
    // Der Lock wird bewusst PRO DATEI genommen, nicht einmal für den ganzen
    // Lauf: das Turn-Journal erreicht dreistellige MB, und ein Lock über alle
    // Dateien hinweg hielt ihn weit über die Acquire-Deadline hinaus — jeder
    // parallele Writer lief dadurch in NEO_WRITE_BACKPRESSURE. Zwischen den
    // Dateien bekommen normale Appends jetzt wieder Luft.
    pruneAll: (opts = {}) => {
      const report = {};
      for (const [name, p] of Object.entries(pruneTargets())) {
        report[name] = workspaceWriteLock(paths, () => pruneNeoJsonlFile(p, pruneFileOptions(name, opts)), { timeoutMs: NEO_LOCK_LONG_ACQUIRE_MS });
      }
      // 7.19.3: Die Konsolidierung kompaktiert Index und Sidecar des
      // Hook-Stores selbst; dort werden nur die Dateien bereinigt.
      if (opts.filesOnly === true) return report;
      // 7.12.28: Erst den Metadatenindex auf die juengste Revision je ID
      // ziehen, dann den Sidecar — liveVectorIds liest den Index mit.
      report.candidateIndex = workspaceWriteLock(paths, () => compactCandidateIndex(paths, { dryRun: opts.dryRun === true, maxEntries: opts.candidateIndexMaxEntries }), { timeoutMs: NEO_LOCK_LONG_ACQUIRE_MS });
      if (!opts.dryRun) {
        report.vectors = workspaceWriteLock(paths, () => compactVectorSidecar(paths, liveVectorIds(paths)), { timeoutMs: NEO_LOCK_LONG_ACQUIRE_MS });
      }
      return report;
    },
    // 7.26.0: Dieselbe Wartung wie pruneAll (gleiche Dateien, Regeln, Berichte),
    // aber die Journale werden ausserhalb des Locks gelesen und in Scheiben
    // ausgewertet, die dem Event-Loop Luft lassen (pruneNeoJsonlFileAsync);
    // der Lock wird nur fuer den kurzen, synchronen Schreibschritt gehalten.
    // Index und Sidecar bleiben je ein synchroner Schritt unter dem Lock, mit
    // einer Pause davor.
    pruneAllAsync: async (opts = {}) => {
      const report = {};
      const lockOptions = { timeoutMs: NEO_LOCK_LONG_ACQUIRE_MS };
      for (const [name, p] of Object.entries(pruneTargets())) {
        await yieldToEventLoop();
        report[name] = await pruneNeoJsonlFileAsync(p, pruneFileOptions(name, opts), {
          withLock: (action) => workspaceWriteLockSyncAction(paths, action, lockOptions),
        });
      }
      if (opts.filesOnly === true) return report;
      await yieldToEventLoop();
      report.candidateIndex = await workspaceWriteLockSyncAction(paths, () => compactCandidateIndex(paths, { dryRun: opts.dryRun === true, maxEntries: opts.candidateIndexMaxEntries }), lockOptions);
      if (!opts.dryRun) {
        await yieldToEventLoop();
        report.vectors = await workspaceWriteLockSyncAction(paths, () => compactVectorSidecar(paths, liveVectorIds(paths)), lockOptions);
      }
      return report;
    },
    recordHook: writer((hookName, meta = {}, { eviction } = {}) => applyHookRecord(paths, hookName, meta, hookState(), eviction)),
    // 7.12.30: Variante fuer den Prompt-Recall im Main-Thread. Der synchrone
    // Lock wartet mit Atomics.wait bis zu NEO_LOCK_ACQUIRE_MS und blockiert
    // dabei den Event-Loop; hier wird asynchron gewartet.
    recordHookAsync: (hookName, meta = {}, { patient = false, eviction } = {}) => workspaceWriteLockAsync(paths, () => applyHookRecord(paths, hookName, meta, hookState(), eviction), { timeoutMs: patient ? NEO_LOCK_LONG_ACQUIRE_MS : NEO_LOCK_ACQUIRE_MS }),
    /**
     * Recognises the messages of a session across growing histories, sliding
     * windows, compactions and resets.
     * @param {object} identity result of `turnIdentityParams`
     * @param {object[]} messages host history
     * @param {{background?: boolean, record?: boolean}} [options] a background run
     *   does not open a new session; `record: false` only reads, without a lock
     * @returns {Promise<{messages: object[], turnTags: Array<[number, number, number]|null>|null}>}
     *   `messages`: the history with every answer in the form it was first reported
     *   (see `alignSplitAnswers`); `turnTags` per message of it: [ordinal, epoch,
     *   sequence number], null for messages that are no turn or older than the log;
     *   null instead of a list for an unknown background session
     */
    trackTurnHistory: async (identity, messages, { background = false, record = true } = {}) => {
      const items = messages.filter(msg => msg && typeof msg === "object").map(historyItem);
      const action = () => applyTurnHistory(paths, identity, items, { background, record });
      return record ? workspaceWriteLockAsync(paths, action, { timeoutMs: NEO_LOCK_ACQUIRE_MS }) : action();
    },
  };
}

/**
 * Writes to a Neo store without blocking the event loop while another writer
 * holds the workspace lock. A wrapper's own method is called as it is.
 * @param {object} store
 * @param {string} name write method, e.g. "appendDreams"
 * @param {...unknown} args
 * @returns {Promise<unknown>} result of the method
 */
export async function writeNeoPatiently(store, name, ...args) {
  return typeof store[name].patiently === "function" ? store[name].patiently(...args) : store[name](...args);
}

const TURN_HISTORY_SESSIONS = 200;
// More than a CLI history window (100 messages) and the messages of one run.
const TURN_HISTORY_LOG = 128;
// A host can stamp a message in the run and again when it writes the transcript.
const TURN_TIME_SKEW_MS = 5_000;

// A turn ID counts equal messages in the history, and the work after a turn
// must know which messages it has seen. Neither follows from the length of the
// history: a window slides at a constant length, a compaction or a reset can
// leave a history of any length. The store therefore keeps a short log of the
// last turns per session and aligns every history with it. Each turn gets a
// growing sequence number. While the history only grows, the IDs are those of
// v7.29.3; after the first cut a new turn uses its sequence number instead of
// the count, so an equal text can never get an old ID.

const historyHash = (text, length) => createHash("sha256").update(text).digest("hex").slice(0, length);
const turnKeyOf = visible => historyHash(turnTextKey(visible), 10);
const PART_HASH_LENGTH = 8;

// `turn`: the message as a turn, or null. `part`: the text of an assistant message,
// also when it is too short for a turn of its own.
function historyItem(msg) {
  const visible = visibleTurn(msg);
  const at = Date.parse(messageCreatedAt(msg, ""));
  const text = msg.role === "assistant" ? extractVisibleText(msg.content).trim() : "";
  const part = visible || text.length < 2 ? text : "";
  return { msg, at, part, turn: visible && { ...visible, key: turnKeyOf(visible), at, text: part && historyHash(part, 10) } };
}

const answerItem = (text, at) => historyItem({ role: "assistant", content: [{ type: "text", text }], timestamp: at });

// One entry of the log: text key, time, sequence number, ordinal ("-" once the
// sequence number is the epoch). An answer adds the hash of its exact text and,
// once the history has shown it in parts, the hashes of these.
function parseTurnLog(raw, start) {
  return String(raw || "").split(" ").filter(Boolean).map((part) => {
    const [key, at, seq, ordinal, text = "", parts = ""] = part.split(".");
    return { key, at: parseInt(at, 36), seq: start + parseInt(seq, 36), ordinal: ordinal === "-" ? -1 : parseInt(ordinal, 36), text, parts };
  }).filter(entry => Number.isSafeInteger(entry.seq) && Number.isSafeInteger(entry.ordinal));
}

const formatTurnLog = (log, start) => log.map(({ key, at, seq, ordinal, text, parts }) => [
  key, Number.isFinite(at) ? at.toString(36) : "", (seq - start).toString(36), ordinal < 0 ? "-" : ordinal.toString(36),
  ...(text ? [text] : []), ...(text && parts ? [parts] : []),
].join(".")).join(" ");

// 0: different messages. A message can be read back with an earlier time (the
// host stamped it at the end of the run), never with a clearly later one.
function turnMatchWeight(entry, turn) {
  if (entry.key !== turn.key) return 0;
  // The key covers only the start of a long text.
  if (turn.statement.length >= NEO_STATEMENT_MAX_CHARS && entry.text && entry.text !== turn.text) return 0;
  const later = turn.at - entry.at;
  if (Number.isNaN(later)) return 1;
  return later > TURN_TIME_SKEW_MS ? 0 : later < -TURN_TIME_SKEW_MS ? 2 : 1000;
}

/** Longest common subsequence of log and history: log index per turn, -1 for none. */
function matchTurnLog(log, turns) {
  const width = log.length + 1;
  const score = new Uint32Array((turns.length + 1) * width);
  for (let i = 1; i <= turns.length; i += 1) {
    for (let j = 1; j < width; j += 1) {
      const weight = turnMatchWeight(log[j - 1], turns[i - 1]);
      score[i * width + j] = Math.max(score[(i - 1) * width + j], score[i * width + j - 1],
        weight ? score[(i - 1) * width + j - 1] + weight : 0);
    }
  }
  const matches = new Array(turns.length).fill(-1);
  let pairs = 0;
  let dated = false;
  for (let i = turns.length, j = log.length; i > 0 && j > 0;) {
    const value = score[i * width + j];
    const weight = turnMatchWeight(log[j - 1], turns[i - 1]);
    // In doubt the later of two equal messages is the new one.
    if (value === score[(i - 1) * width + j]) i -= 1;
    else if (weight && value === score[(i - 1) * width + j - 1] + weight) {
      i -= 1;
      j -= 1;
      matches[i] = j;
      pairs += 1;
      dated ||= weight > 1;
    } else j -= 1;
  }
  // Without times a single equal text proves nothing: rather a double than a lost message.
  if (!dated && (pairs < 2 || (pairs < turns.length && !matches.includes(log.length - 1)))) matches.fill(-1);
  return matches;
}

// The host puts an empty line between the parts of an answer, or a line break where a
// result of the CLI ends. Returns the text with the hash of the log, or "".
function rejoinAnswer(parts, hash) {
  const gaps = parts.length - 1;
  const matches = (separator) => {
    const text = parts.reduce((joined, part, i) => joined + separator(i) + part);
    return historyHash(text, 10) === hash ? text : "";
  };
  let text = matches(() => "\n\n") || matches(() => "\n");
  // Mixed breaks cost a hash per combination, so long answers go without.
  const mixed = gaps * gaps * parts.reduce((length, part) => length + part.length, 0) < 1_000_000;
  for (let a = 1; !text && mixed && a <= gaps; a += 1) {
    for (let b = a; !text && b <= gaps; b += 1) text = matches(i => (i === a || i === b ? "\n" : "\n\n"));
  }
  return text;
}

/** The unmatched log entry between `from` and `to` that holds the first texts of `run` as one answer. */
function findJoinedAnswer(log, from, to, run) {
  const open = log.slice(from, to).filter(entry => entry.text);
  let words = "";
  let candidates = [];
  for (let count = 1; open.length && count <= run.length; count += 1) {
    const covered = words.length >= NEO_STATEMENT_MAX_CHARS;
    // From here on the key stays the same.
    if (covered && count > 2 && !candidates.length) return null;
    words += (words && " ") + collapseWhitespace(run[count - 1].item.part);
    if (count < 2) continue;
    if (!covered || count === 2) {
      const key = turnKeyOf({ role: "assistant", statement: normalizeStatement(words), toolCallIds: [] });
      candidates = open.filter(entry => entry.key === key);
    }
    const { at } = run[count - 1].item;
    for (const entry of candidates) {
      if (!(at - entry.at <= TURN_TIME_SKEW_MS)) continue;
      const parts = run.slice(0, count).map(({ item }) => item.part);
      const text = rejoinAnswer(parts, entry.text) || (words.length <= NEO_STATEMENT_MAX_CHARS ? parts.join("\n\n") : "");
      if (text) return { index: log.indexOf(entry), text, count };
    }
  }
  return null;
}

/** Unmatched consecutive log entries between `from` and `to` that hold the parts of this answer. */
function findAnswerParts(log, from, to, item) {
  const ends = [...item.part.matchAll(/\s*\n\s*/g)].map(({ index, 0: gap }) => [index, index + gap.length]);
  ends.push([item.part.length, item.part.length]);
  const byBegin = new Map();
  // Hash of every piece of the text that starts here and ends at a line break.
  const piecesFrom = (begin) => {
    if (!byBegin.has(begin)) byBegin.set(begin, new Map(ends.filter(([at]) => at > begin).map(end => [historyHash(item.part.slice(begin, end[0]), 10), end]).reverse()));
    return byBegin.get(begin);
  };
  for (let first = from; first < to - 1; first += 1) {
    const found = [];
    let begin = 0;
    for (let index = first; index < to && begin < item.part.length && log[index].text; index += 1) {
      const end = piecesFrom(begin).get(log[index].text);
      if (!end) break;
      found.push({ index, text: item.part.slice(begin, end[0]) });
      begin = end[1];
    }
    if (found.length > 1 && begin === item.part.length && Math.abs(item.at - log[found.at(-1).index].at) <= TURN_TIME_SKEW_MS) return found;
  }
  return null;
}

/**
 * A CLI run reports its answer as one text, while the transcript keeps the texts
 * between the tool calls as messages of their own. The next history therefore shows
 * the same answer in parts. Puts such parts back together, or takes an answer apart
 * whose parts were logged first. Only equal texts count, between the matched
 * neighbours and with a time that fits; everything else stays a message of its own.
 * @param {object[]} log parsed log; entries learn the parts of their answer
 * @param {object[]} items result of `historyItem` per message
 * @returns {{items: object[], matches: number[]}} log index per turn, -1 for none
 */
function alignSplitAnswers(log, items) {
  const found = matchTurnLog(log, items.filter(item => item.turn).map(item => item.turn));
  const matches = new Map(items.filter(item => item.turn).map((item, i) => [item, found[i]]));
  const isFree = item => !((matches.get(item) ?? -1) >= 0);
  const next = new Array(items.length + 1).fill(log.length);
  for (let i = items.length - 1; i >= 0; i -= 1) next[i] = isFree(items[i]) ? next[i + 1] : matches.get(items[i]);
  const aligned = [];
  let last = -1;
  const add = (item, index) => {
    aligned.push(item);
    matches.set(item, index);
    last = index;
  };
  for (let i = 0; i < items.length;) {
    const item = items[i];
    if (!isFree(item)) add(item, matches.get(item));
    if (!isFree(item) || !item.part || last + 1 >= next[i]) {
      if (isFree(item)) aligned.push(item);
      i += 1;
      continue;
    }
    // The texts of the assistant from here on, with the position after each.
    const run = [];
    for (let j = i; j < items.length && isFree(items[j]) && (items[j].part || !items[j].turn); j += 1) {
      if (items[j].part) run.push({ item: items[j], after: j + 1 });
    }
    const partHashes = count => run.slice(0, count).map(entry => historyHash(entry.item.part, PART_HASH_LENGTH)).join("");
    let taken = 0;
    const answer = findJoinedAnswer(log, last + 1, next[i], run);
    if (answer) {
      log[answer.index].parts = partHashes(answer.count);
      const { item: end, after } = run[answer.count - 1];
      add(answerItem(answer.text, end.at), answer.index);
      taken = after;
    }
    // The start of the history can cut an answer that was seen in parts before.
    const cuts = last < 0 && log.slice(0, next[i]).some(entry => entry.parts);
    for (let count = cuts ? run.length : 0; count > 0 && !taken; count -= 1) {
      const parts = partHashes(count);
      const { at } = run[count - 1].item;
      if (log.slice(0, next[i]).some(entry => entry.parts?.length > parts.length && entry.parts.endsWith(parts)
        && at - entry.at <= TURN_TIME_SKEW_MS)) taken = run[count - 1].after;
    }
    const split = !taken && item.turn && findAnswerParts(log, last + 1, next[i], item);
    if (split) {
      for (const { index, text } of split) add(answerItem(text, log[index].at), index);
      taken = i + 1;
    }
    if (!taken) aligned.push(item);
    i = taken || i + 1;
  }
  return { items: aligned, matches: aligned.filter(item => item.turn).map(item => matches.get(item) ?? -1) };
}

function applyTurnHistory(paths, identity, items, { background, record }) {
  const saved = readJson(paths.turnHistory, {});
  const sessions = saved?.sessions && typeof saved.sessions === "object" ? saved.sessions : {};
  // The highest number of all sessions, the forgotten ones included.
  const highest = Number.isSafeInteger(saved?.next) ? saved.next : 0;
  const sessionKey = createHash("sha256").update(String(identity.sessionKey)).digest("hex").slice(0, 32);
  const known = Number.isSafeInteger(sessions[sessionKey]?.start) && Number.isSafeInteger(sessions[sessionKey]?.next) ? sessions[sessionKey] : null;
  if (!known && background) return { messages: items.map(item => item.msg), turnTags: null };
  const plain = (turn, seq) => ({ key: turn.key, at: turn.at, seq, ordinal: turn.ordinal, text: turn.text });
  // Later than every number of an entry that was lost. The clock alone does not
  // ensure that: it can be set back, or a long history was numbered just now.
  const start = known?.start ?? Math.max(Date.now(), highest);
  let next = known?.next ?? start;
  let cut = known?.cut === true;
  let log = parseTurnLog(known?.log, start);
  const total = next - start;
  let list = items.filter(item => item.turn).map(item => item.turn);
  const grown = () => !cut && list.length >= total && log.every((entry, i) => turnMatchWeight(entry, list[total - log.length + i]));
  let matches;
  if (known && !grown()) {
    ({ items, matches } = alignSplitAnswers(log, items));
    list = items.filter(item => item.turn).map(item => item.turn);
  }
  const counts = new Map();
  for (const turn of list) {
    turn.ordinal = counts.get(turn.key) || 0;
    counts.set(turn.key, turn.ordinal + 1);
  }
  let entries;
  if (!known) {
    const used = usedTurnIds(paths, identity, list, list.findLastIndex(turn => turn.role === "user"));
    cut = used.size > 0;
    entries = list.map(turn => ({ ...plain(turn, next++), ...(used.has(turn) ? { ordinal: -1 } : {}) }));
    log = entries;
  } else if (grown()) {
    const used = usedTurnIds(paths, identity, list.slice(total), 0);
    cut = used.size > 0;
    entries = list.map((turn, i) => (i < total ? log[i - total + log.length] || plain(turn, start + i)
      : { ...plain(turn, next++), ...(used.has(turn) ? { ordinal: -1 } : {}) }));
    log = [...log, ...entries.slice(total)];
  } else {
    const first = matches.findIndex(match => match >= 0);
    const full = matches.filter(match => match >= 0).length >= log.length / 2;
    // Log entries that are gone from the history stay in front of the new messages.
    const upTo = matches.slice();
    for (let i = upTo.length - 1, later = log.length; i >= 0; i -= 1) later = upTo[i] = upTo[i] >= 0 ? upTo[i] : later;
    const merged = [];
    let taken = 0;
    entries = list.map((turn, i) => {
      const match = matches[i];
      if (match < 0 && i < first) {
        const older = turn.at < log[0].at;
        // The log no longer reaches back to messages it has once seen.
        if (total > log.length && (older || full)) return null;
        // Before the first history this log has seen, e.g. after a CLI window.
        if (older) {
          cut = true;
          merged.push(plain(turn, next++));
          return merged.at(-1);
        }
      }
      while (taken < upTo[i]) merged.push(log[taken++]);
      if (match >= 0) taken += 1;
      else cut = true;
      merged.push(match >= 0 ? log[match] : { ...plain(turn, next++), ordinal: -1 });
      return merged.at(-1);
    });
    log = [...merged, ...log.slice(taken)];
  }
  if (record && next - start > total) {
    delete sessions[sessionKey];
    sessions[sessionKey] = { start, next, cut, log: formatTurnLog(log.slice(-TURN_HISTORY_LOG), start) };
    writeJsonAtomic(paths.turnHistory, { next: Math.max(next, highest), sessions: Object.fromEntries(Object.entries(sessions).slice(-TURN_HISTORY_SESSIONS)) });
  }
  const tags = new Map(list.map((turn, i) => [turn, entries[i] && [Math.max(0, entries[i].ordinal), entries[i].ordinal < 0 ? entries[i].seq : 0, entries[i].seq]]));
  return { messages: items.map(item => item.msg), turnTags: items.map(item => tags.get(item.turn) || null) };
}

// Counts of a session that v7.29.3 or an evicted log has journaled can be used
// up although its history looks uncut from here. Returns the turns whose plain
// ID belongs to an older message; from `runStart` on they are surely new.
function usedTurnIds(paths, identity, turns, runStart) {
  if (!turns.length || !existsSync(paths.index)) return new Set();
  const idOf = (turn, ordinal) => turnIdOf(identity, turn, ordinal, 0);
  // A search in the raw index: parsing it on every run would block the event loop.
  const raw = readFileSync(paths.index);
  const taken = turns.filter(turn => raw.includes(`"${idOf(turn, turn.ordinal)}"`));
  if (!taken.length) return new Set();
  const ids = new Set(readRecordIndex(paths.index).ids.turns);
  const times = new Map(readJsonlTail(paths.turns, NEO_APPEND_DEDUPE_TAIL_RECORDS).map(record => [record.id, Date.parse(record.createdAt)]));
  // The message itself can be in the journal, in a window even under a higher
  // count, and with the later time of the end of its run. Without a time on
  // either side only the messages of the current run count as new.
  const journaled = (turn) => {
    let unknown = Number.isNaN(turn.at);
    for (let ordinal = 0; ids.has(idOf(turn, ordinal)); ordinal += 1) {
      const time = times.get(idOf(turn, ordinal));
      if (time >= turn.at - TURN_TIME_SKEW_MS) return true;
      unknown ||= time === undefined;
    }
    return unknown && turns.indexOf(turn) < runStart;
  };
  return new Set(taken.filter(turn => !journaled(turn)));
}

// The proof of episoded turns must outlive the session snapshot. v7.29.3 reads
// and writes the same bounded agent_end.episodedTurnIds, so a rollback keeps
// working; the list it left behind is kept once, out of reach of the cap.
function shareEpisodedTurnIds(current, previous, next) {
  const agentEnd = current.agent_end ||= {};
  const shared = Array.isArray(agentEnd.episodedTurnIds) ? agentEnd.episodedTurnIds : [];
  if (!Array.isArray(agentEnd.legacyEpisodedTurnIds)) agentEnd.legacyEpisodedTurnIds = shared;
  // Only the new IDs: re-adding a long session list would evict the others.
  const seen = new Set(Array.isArray(previous) ? previous : []);
  agentEnd.episodedTurnIds = mergeEpisodedTurnIds(shared, [{ memoryIds: next.filter(id => !seen.has(id)) }]);
}

// Merge statt Replace: Teil-Updates (z.B. processedDreams, processedEpisodes,
// lastProcessedMessageCount aus den fire-and-forget Callbacks im agent_end)
// duerfen die Keys der jeweils anderen nicht ueberschreiben. Sonst geht die
// High-Watermark / Idempotenz verloren.
// `meta` may be a function of the stored record, for a change that depends on
// it: it runs inside the lock, and without a result nothing is written.
// `eviction`: `isBusy(session)` marks sessions to keep longer than idle ones, `onEvicted(sessions)` reports the removed ones.
const HOOK_RECENT_SESSIONS = 7; // kept in any case, next to the writing one
function applyHookRecord(paths, hookName, change, current, { isBusy, onEvicted } = {}) {
  let evicted = [];
  const prev = current[hookName] || {};
  const meta = typeof change === "function" ? change(prev) : change;
  if (!meta && typeof change === "function") return null;
  current[hookName] = {
    ...prev,
    count: Number(prev.count || 0) + 1,
    lastFiredAt: new Date().toISOString(),
    ...meta,
  };
  if (hookName.startsWith("post-turn:")) {
    if (Array.isArray(meta.episodedTurnIds)) shareEpisodedTurnIds(current, prev.episodedTurnIds, meta.episodedTurnIds);
    // Limit snapshots (including open episodes) per agent and workspace.
    const others = Object.keys(current).filter(name => name !== hookName && name.startsWith("post-turn:"));
    if (others.length >= 32) {
      others.sort((a, b) => String(current[a].lastFiredAt).localeCompare(String(current[b].lastFiredAt)));
      // The sessions in use come first: a chat rarely has open work between two
      // turns, and would be the first to go behind abandoned ones that do.
      const removable = others.slice(0, -HOOK_RECENT_SESSIONS);
      const busy = new Map(removable.map(name => [name, isBusy?.(current[name]) ? 1 : 0]));
      const names = removable.sort((a, b) => busy.get(a) - busy.get(b)).slice(0, others.length - 31);
      evicted = names.map(name => current[name]);
      for (const name of names) delete current[name];
    }
  }
  writeJsonAtomic(paths.hooks, current);
  if (evicted.length) onEvicted?.(evicted);
  return current[hookName];
}

/**
 * 7.12.44: EINE Quelle fuer die Turn-Identitaet. Bis dahin baute index.js
 * (Episoden, Traeume, Watermark) die Turn-Events mit rohem ctx.workspaceKey
 * und der Host-sessionId, der Worker (Journal) mit normiertem Workspace-
 * Schluessel und stabilem Sitzungsschluessel — dieselbe Nachricht bekam zwei
 * IDs, und keine Episode fand ihre Turns im Journal (10.09.2026: 0 von 112).
 */
export function turnIdentityParams(event = {}, ctx = {}, workspaceKey) {
  const agentId = ctx?.agentId || "default";
  const sessionId = event?.sessionId || event?.sessionKey || event?.runId ||
    ctx?.sessionId || ctx?.sessionKey || ctx?.runId || "";
  // Der Sitzungsschluessel (agent:<id>:<kanal>:...) bleibt ueber Laeufe und
  // Kompaktierungen gleich; nur er darf in die Turn-Identitaet.
  const sessionKey = event?.sessionKey || event?.agentSessionKey ||
    ctx?.sessionKey || ctx?.agentSessionKey || sessionId;
  return { workspaceKey, agentId, sessionId, sessionKey };
}

export function captureNeoFromAgentEnd(event, ctx, store, options = {}) {
  const workspaceKey = workspaceKeyFromContext(ctx, { ...options, event });
  const { agentId, sessionId, sessionKey } = turnIdentityParams(event, ctx, workspaceKey);
  const turns = turnEventsFromMessages(event?.messages || [], {
    workspaceKey,
    agentId,
    sessionId,
    sessionKey,
    createdAt: new Date().toISOString(),
    // 7.20.10: classifyCaptureSource aus index.js (subagent/helper/inter_session).
    sourceKind: typeof ctx?.captureSource === "string" ? ctx.captureSource : "",
    // 7.20.10: dieselbe Quelle wie die LanceDB-Spalte sessionKey (index.js),
    // ohne den Rückfall auf die Lauf-ID aus turnIdentityParams.
    originSessionKey: normalizeMemorySessionKey(ctx?.sessionKey || event?.sessionKey),
    turnTainted: ctx?.turnTainted === true || event?.turnTainted === true,
    turnTags: ctx?.turnTags,
  });
  const candidates = memoryCandidatesFromTurns(turns);
  const reactions = reactionSignalsFromTurns(turns);
  const behaviorCards = behaviorCardsFromReactions(reactions);
  let appendedTurns;
  let appendedCandidates;
  let appendedReactions;
  let appendedBehaviorCards;
  if (typeof store.appendCaptureBatch === "function") {
    const batch = store.appendCaptureBatch({ turns, candidates, reactions, behaviorCards });
    appendedTurns = batch?.turns;
    appendedCandidates = batch?.candidates;
    appendedReactions = batch?.reactions;
    appendedBehaviorCards = batch?.behaviorCards;
  } else {
    appendedTurns = store.appendTurns(turns);
    appendedCandidates = store.appendCandidates(candidates);
    appendedReactions = store.appendReactions(reactions);
    appendedBehaviorCards = store.appendBehaviorCards(behaviorCards);
    const fallbackTurns = Array.isArray(appendedTurns) ? appendedTurns : turns;
    const fallbackCandidates = Array.isArray(appendedCandidates) ? appendedCandidates : candidates;
    const fallbackBehavior = Array.isArray(appendedBehaviorCards) ? appendedBehaviorCards : behaviorCards;
    store.appendEmbeddingQueue([...fallbackTurns, ...fallbackCandidates, ...fallbackBehavior]);
  }
  const queueTurns = Array.isArray(appendedTurns) ? appendedTurns : turns;
  const queueCandidates = Array.isArray(appendedCandidates) ? appendedCandidates : candidates;
  const queueBehaviorCards = Array.isArray(appendedBehaviorCards) ? appendedBehaviorCards : behaviorCards;
  // `turns` usw. sind der ganze hereingereichte Verlauf; `appended` ist, was
  // dieser Lauf wirklich neu geschrieben hat — nur das taugt als Kennzahl.
  return {
    turns,
    candidates,
    reactions,
    behaviorCards,
    appended: {
      turns: queueTurns,
      candidates: queueCandidates,
      reactions: Array.isArray(appendedReactions) ? appendedReactions : reactions,
      behaviorCards: queueBehaviorCards,
    },
  };
}

export function buildNeoDoctorReport(params = {}) {
  const hooks = params.hooks || {};
  const cfg = params.config || {};
  const now = Date.now();
  const checks = [];
  const hookCfg = cfg.hooks || {};
  checks.push(check("conversation_access", hookCfg.allowConversationAccess === true, "hooks.allowConversationAccess should be true for visible conversation capture."));
  checks.push(check("prompt_injection_allowed", hookCfg.allowPromptInjection !== false, "hooks.allowPromptInjection=false blocks before_prompt_build prompt context."));
  checks.push(check("agent_end_fired", Boolean(hooks.agent_end?.lastFiredAt), "agent_end has not fired in this workspace yet."));
  checks.push(check("before_prompt_build_fired", Boolean(hooks.before_prompt_build?.lastFiredAt), "before_prompt_build has not fired in this workspace yet."));
  for (const hookName of ["agent_end", "before_prompt_build"]) {
    const last = hooks[hookName]?.lastFiredAt ? new Date(hooks[hookName].lastFiredAt).getTime() : 0;
    if (last && now - last > 7 * 86_400_000) {
      checks.push(check(`${hookName}_freshness`, false, `${hookName} last fired more than 7 days ago.`));
    }
  }
  checks.push(check("no_host_cron_required", true, "PLUR1BUS neo runtime does not require root cron or hidden host crontab."));
  checks.push(check("augment_mode", cfg.mode !== "slot", "Default mode must remain augment so memory-core keeps the slot."));
  return {
    status: checks.every(c => c.ok) ? "ok" : "warning",
    generatedAt: new Date().toISOString(),
    checks,
  };
}

function check(id, ok, message) {
  return { id, ok: Boolean(ok), level: ok ? "ok" : "warn", message };
}

function collapseWhitespace(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

const NEO_STATEMENT_MAX_CHARS = 4000;

function normalizeStatement(text) {
  return collapseWhitespace(text).slice(0, NEO_STATEMENT_MAX_CHARS);
}

function initialSalience(category, role) {
  if (role === "assistant") return 0.35;
  if (["architecture_decision", "technical_constraint", "workspace_rule", "user_preference"].includes(category)) return 0.8;
  if (["bug", "failure", "test_result"].includes(category)) return 0.7;
  return 0.55;
}

function classifyReaction(text) {
  // 7.20.10: "noch immer", "wie immer" usw. sind keine Anweisung (bis 7.20.9
  // wurde daraus eine workflow_preference-Karte, siehe lib/categorize.js).
  const lower = stripNonDurablePhrases(String(text || "")).toLowerCase();
  if (/\b(no|nein|wrong|falsch|nicht so|korrigier(?:e|en)?|correction|aber)\b/.test(lower)) return { targetType: "behavior", polarity: -1, intensity: 0.9, confidence: 0.85, explicitness: "explicit_correction" };
  if (/\b(ja|yes|genau|richtig|passt|confirmed|stimmt)\b/.test(lower)) return { targetType: "architecture_decision", polarity: 1, intensity: 0.65, confidence: 0.75, explicitness: "explicit_praise" };
  if (/\b(mach|do it|immer|always|niemals|never|soll|muss|must)\b/.test(lower)) return { targetType: "behavior", polarity: 1, intensity: 0.85, confidence: 0.8, explicitness: "explicit_instruction" };
  if (/\b(fehl(?:t|en)?|missing|gap|was ist mit|what about)\b/.test(lower)) return { targetType: "open_question", polarity: 0, intensity: 0.7, confidence: 0.65, explicitness: "ambiguous" };
  return null;
}

// 7.20.10: Wortgrenzen wie in categorizeNeoText ("core" traf "score",
// "patch" traf "dispatch", "direct" traf "directory", "ton" traf "button").
const NEO_BEHAVIOR_RES = Object.freeze({
  communication: neoWordRe(["style*", "ton", "tonfall", "kurz", "kurze[nmrs]?", "ausführlich*", "direct", "directly", "direkt*"]),
  tooling: neoWordRe(["cron*", "shell*", "systemctl", "execstartpre", "patch*", "hook*", "tool*"]),
  memory: neoWordRe(["memory", "memories", "recall*", "capture*", "workspace*", "scope*", "leak*"]),
  architecture: neoWordRe(["architecture*", "architektur*", "slot*", "augment*", "core"]),
});

function inferBehaviorCategory(text) {
  const lower = String(text || "").toLowerCase();
  if (NEO_BEHAVIOR_RES.communication.test(lower)) return "communication_style";
  if (NEO_BEHAVIOR_RES.tooling.test(lower)) return "tooling_constraints";
  if (NEO_BEHAVIOR_RES.memory.test(lower)) return "memory_policy";
  if (NEO_BEHAVIOR_RES.architecture.test(lower)) return "architecture_constraints";
  return "workflow_preference";
}

function normalizeBehaviorStatement(text) {
  return normalizeStatement(text).slice(0, 1000);
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function tokenizeForScore(text) {
  return new Set(String(text || "").toLowerCase().split(/[^a-z0-9äöüß_-]+/i).filter(t => t.length > 2));
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) return NaN;
  let dot = 0;
  let leftMagnitude = 0;
  let rightMagnitude = 0;
  for (let index = 0; index < left.length; index++) {
    const a = Number(left[index]);
    const b = Number(right[index]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return NaN;
    dot += a * b;
    leftMagnitude += a * a;
    rightMagnitude += b * b;
  }
  if (leftMagnitude === 0 || rightMagnitude === 0) return NaN;
  return dot / Math.sqrt(leftMagnitude * rightMagnitude);
}

// 7.20.10: Kategorien, die im strengen Lane-Modus (Auto-Recall) zusätzlich in
// eine Lane dürfen. Bewusst getrennt von laneMatchesCategory: die Zuordnung dort
// gibt +0,25 im Score; Assistant-Einträge bekämen den Bonus sonst neu und
// kämen viel leichter über minScore 0,08.
const NEO_STRICT_EXTRA_LANE_CATEGORIES = {
  agent_private_reflections: ["assistant_claim", "assistant_plan", "assistant_suggestion"],
};

function laneAcceptsCategory(lane, category) {
  if (laneMatchesCategory(lane, category)) return true;
  return (NEO_STRICT_EXTRA_LANE_CATEGORIES[lane] || []).includes(category);
}

function laneMatchesCategory(lane, category) {
  const map = {
    workspace_facts: ["project_fact", "workspace_rule"],
    architecture_decisions: ["architecture_decision"],
    technical_constraints: ["technical_constraint"],
    tooling_constraints: ["tooling_constraint"],
    user_preferences: ["user_preference", "communication_style"],
    behavior_cards: ["behavior_feedback"],
    failures_and_corrections: ["failure", "bug", "assistant_mistake_candidate"],
    open_questions: ["open_question"],
    todos: ["todo"],
    shared_dreams: ["dream_synthesis"],
    code_context: ["code_context", "file_context"],
    knowledge_md: ["curation_note"],
  };
  return (map[lane] || []).includes(category);
}

// Obergrenze für JSONL-Stores: verhindert unbegrenztes Wachstum (Quelle der
// Performance-Eskalation 2026-05-29). Überschreitet eine Datei NEO_MAX_RECORDS,
// wird sie atomar auf den jüngsten Tail gekürzt. Per Env überschreibbar.
// 7.19.3: Das ist nur noch die Notbremse beim Append. Die eigentliche
// Aufbewahrung regelt pruneNeoJsonlFile in der naechtlichen Konsolidierung:
// Eintraege juenger als NEO_RETENTION_DAYS bleiben, aeltere fallen erst ueber
// NEO_SOFT_MAX_RECORDS und dann die schwaechsten zuerst. Vorher kappte der
// Append alles auf 5000 Zeilen nach Position — bernhardine hielt damit nur
// noch ~25 Tage Kandidaten, auch aktive.
const NEO_MAX_RECORDS = Math.max(500, Number(process.env.PLUR1BUS_NEO_MAX_RECORDS) || 40000);
// Ab dieser Zeilenzahl darf die Konsolidierung alte, schwache Eintraege
// abgeben (alter Cap-Wert, damit kleine Dateien wie Episoden und Traeume nie
// gekuerzt werden).
const NEO_SOFT_MAX_RECORDS = Math.max(500, Number(process.env.PLUR1BUS_NEO_SOFT_MAX_RECORDS) || 5000);
// Mindestaufbewahrung: juengere Eintraege fallen nur der Notbremse zum Opfer.
const NEO_RETENTION_DAYS = Math.max(1, Number(process.env.PLUR1BUS_NEO_RETENTION_DAYS) || 90);
const NEO_RETENTION_MS = NEO_RETENTION_DAYS * 24 * 60 * 60 * 1000;
// Byte-Schwelle, ab der überhaupt ein Cap-Check (Zeilenzählung) lohnt. So wird
// nicht bei jedem Append die ganze Datei angefasst.
const NEO_CAP_CHECK_BYTES = Math.max(256 * 1024, Number(process.env.PLUR1BUS_NEO_CAP_CHECK_BYTES) || 2 * 1024 * 1024);
// Lokaler Replay-Dedupe liest nur den jüngsten Tail statt unbounded Stores zu scannen.
// 7.19.3: fest 5000 statt NEO_MAX_RECORDS — sonst laese jeder Append mit dem
// angehobenen Cap bis zu 40000 Zeilen.
const NEO_APPEND_DEDUPE_TAIL_RECORDS = Math.max(100, Number(process.env.PLUR1BUS_NEO_APPEND_DEDUPE_TAIL_RECORDS) || 5000);
// Hysterese für den Cap. Ohne sie steht eine Datei nach dem Cap auf exakt
// NEO_MAX_RECORDS und dauerhaft über NEO_CAP_CHECK_BYTES — jeder weitere Append
// erfüllt dann BEIDE Bedingungen und löst Zeilenzählung + Vollrewrite aus.
// Produktiv (bernhardine, 2026-08-26): 5000 Records / 161 MB, also ~161 MB
// synchron pro Append. Deshalb nach einem Cap erst wieder prüfen, wenn die
// Datei spürbar gewachsen ist; dazwischen kostet der Pfad nur ein statSync.
// Der Abstand wird in RECORDS gedacht, nicht in Bytes: nach einem Cap ist die
// durchschnittliche Recordgröße bekannt (size / NEO_MAX_RECORDS), daraus ergibt
// sich die Byte-Schwelle für den nächsten Check. Ein reiner Byte-Mindestabstand
// wäre bei kleinen Records ein Freibrief für unbegrenztes Wachstum.
const NEO_CAP_SLACK_RECORDS = Math.max(25, Math.ceil(NEO_MAX_RECORDS * 0.1));
// path -> Dateigröße, ab der die nächste (teure) Zeilenprüfung erlaubt ist.
const neoCapRecheckAt = new Map();
// 7.12.25: Die Map lebt nur im Prozess. Nach jedem Gateway-Neustart lief der
// erste Append deshalb wieder in die volle Pruefung (Tail-Read ueber 154 MB,
// dann Vollrewrite auf 5000 Zeilen) — 10–17 s im ersten agent_end nach jedem
// Neustart (bernhardine, 09.09.2026, offline reproduziert). Der Stand wandert
// deshalb in ein Sidecar `<datei>.cap.json`; schrumpft die Datei unter die
// dort notierte Groesse (Prune, Merge), gilt der Stand als ungueltig.
function neoCapStatePath(path) {
  return `${path}.cap.json`;
}
function readPersistedCapRecheckAt(path, currentSize) {
  try {
    const parsed = JSON.parse(readFileSync(neoCapStatePath(path), "utf8"));
    const recheckAt = Number(parsed?.recheckAt);
    const sizeAtCheck = Number(parsed?.size);
    if (!Number.isFinite(recheckAt) || recheckAt <= 0) return undefined;
    if (Number.isFinite(sizeAtCheck) && currentSize < sizeAtCheck) return undefined;
    return recheckAt;
  } catch (_) {
    return undefined;
  }
}
function writePersistedCapRecheckAt(path, recheckAt, size) {
  try {
    writeFileSync(neoCapStatePath(path), JSON.stringify({ recheckAt, size, updatedAt: Date.now() }), "utf8");
  } catch (_) { /* best-effort; ohne Sidecar prueft der naechste Prozess erneut */ }
}

/**
 * Read the last nonempty LF-delimited lines backwards in 64 KiB chunks.
 * Empty runs do not consume the line budget; detected short reads fail closed.
 * @param {string} path Journal path.
 * @param {number} limit Maximum nonempty lines to return, in original order.
 * @returns {string[]} The complete suffix, without decoding across UTF-8 boundaries.
 */
export function readJsonlTailLines(path, limit) {
  if (!existsSync(path) || limit <= 0) return [];
  const fd = openSync(path, "r");
  try {
    let pos = fstatSync(fd).size;
    if (pos === 0) return [];
    const chunkSize = 64 * 1024;
    const buf = Buffer.alloc(chunkSize);
    // Collect raw byte chunks (back-to-front) and decode ONCE at the end. Decoding
    // each chunk independently corrupts multibyte UTF-8 chars that straddle a chunk
    // boundary (lead + continuation bytes land in separate toString calls → U+FFFD).
    const chunks = [];
    let completeLines = 0;
    let lineHasBytes = false;
    while (pos > 0 && completeLines < limit) {
      const readLen = Math.min(chunkSize, pos);
      pos -= readLen;
      const bytes = readSync(fd, buf, 0, readLen, pos);
      if (bytes !== readLen) throw new Error("journal changed during tail read");
      // Copy: buf is reused on the next iteration.
      chunks.push(Buffer.from(buf.subarray(0, bytes)));
      // Newline (0x0A) is ASCII and can never be a UTF-8 continuation byte, so
      // counting complete nonempty segments backwards is safe without decoding.
      // Keep the segment state across chunks, including very long records.
      for (let i = bytes - 1; i >= 0; i--) {
        if (buf[i] === 0x0a) {
          if (lineHasBytes) completeLines++;
          lineHasBytes = false;
        } else {
          lineHasBytes = true;
        }
      }
    }
    let tail = Buffer.concat(chunks.reverse()).toString("utf8");
    // Unless we reached BOF, the first segment may start in the middle of a
    // record (or UTF-8 codepoint). Only segments after its LF are complete.
    if (pos > 0) tail = tail.slice(tail.indexOf("\n") + 1);
    const lines = tail.split("\n").filter(Boolean);
    return lines.slice(-limit);
  } finally {
    closeSync(fd);
  }
}

// Kürzt eine JSONL-Datei atomar auf die jüngsten `maxRecords` Zeilen.
// 7.19.3: Die abgeschnittenen Zeilen gehen vorher ins Archiv; scheitert das
// Archiv, bleibt die Datei unangetastet.
function capJsonl(path, maxRecords) {
  const all = readFileSync(path, "utf8").split("\n").filter(Boolean);
  if (all.length <= maxRecords) return 0;
  const { keep } = selectNeoRetention(all, { softMax: maxRecords, hardMax: maxRecords });
  const evicted = all.filter((_, index) => !keep[index]);
  const lines = all.filter((_, index) => keep[index]);
  replaceFileSync(path, lines.length ? lines.join("\n") + "\n" : "", () => archiveNeoLines(path, evicted));
  return evicted.length;
}

/**
 * Haengt entfernte Neo-Zeilen gzip-komprimiert an das Monatsarchiv der Datei
 * (`<workspace>/archive/<name>.<YYYY-MM>.jsonl.gz`, mehrere gzip-Member
 * hintereinander, `zcat` liest sie am Stueck). Wirft bei Schreibfehlern, damit
 * der Aufrufer nichts verwirft, was nicht archiviert ist.
 * @param {string} path Quelldatei.
 * @param {string[]} lines Entfernte Zeilen.
 * @param {number} [now]
 * @returns {number} Anzahl archivierter Zeilen.
 */
export function archiveNeoLines(path, lines, now = Date.now()) {
  if (!Array.isArray(lines) || lines.length === 0) return 0;
  const dir = join(dirname(path), "archive");
  mkdirSync(dir, { recursive: true });
  const month = new Date(now).toISOString().slice(0, 7);
  const file = join(dir, `${basename(path).replace(/\.jsonl$/, "")}.${month}.jsonl.gz`);
  const size = existsSync(file) ? statSync(file).size : 0;
  try {
    appendFileSync(file, gzipSync(Buffer.from(lines.join("\n") + "\n", "utf8")));
  } catch (error) {
    // Readers stop at a member that is cut off (full disk) and would miss all later ones.
    if (existsSync(file)) truncateSync(file, size);
    throw error;
  }
  return lines.length;
}

const NEO_RETENTION_STATUS_RANK = Object.freeze({
  promoted: 3, active: 2, candidate: 1, pending: 1,
  conflict: 0, demoted: 0, pruned: 0, tombstoned: 0,
});

function neoRetentionTimeMs(record) {
  if (!record || typeof record !== "object") return Number.POSITIVE_INFINITY;
  let best = Number.NEGATIVE_INFINITY;
  for (const key of ["updatedAt", "lastReinforcedAt", "endTime", "startTime", "createdAt", "timestamp", "extractedAt", "processedAt", "queuedAt"]) {
    const raw = record[key];
    if (raw == null) continue;
    // retrieval-ledger schreibt `timestamp` in Sekunden; alles unter 1e12 ist
    // kein Millisekundenwert seit 2001.
    const t = typeof raw === "number" ? (raw < 1e12 ? raw * 1000 : raw) : new Date(raw).getTime();
    if (Number.isFinite(t) && t > best) best = t;
  }
  // Ohne Zeitstempel gilt ein Eintrag als frisch: lieber behalten als raten.
  return best === Number.NEGATIVE_INFINITY ? Number.POSITIVE_INFINITY : best;
}

function neoRetentionGroupKey(record, index) {
  if (record && record.id != null) return `id:${record.id}`;
  if (record && record.source != null && record.target != null) return `edge:${record.source}|${record.target}|${record.type || ""}`;
  return `line:${index}`;
}

function neoRetentionProtected(record) {
  if (!record || typeof record !== "object") return false;
  if (record.neverForget === true) return true;
  // Offene Warteschlangeneintraege tragen noch Arbeit.
  if (record.status === "pending") return true;
  if (record.status === "active" || record.status === "promoted") {
    const quality = Math.max(Number(record.confidence) || 0, Number(record.salience) || 0);
    return quality >= 0.6;
  }
  // Graph-Kanten: starke Verbindungen bleiben.
  if (record.status == null && record.source != null && record.target != null) return (Number(record.strength) || 0) >= 0.6;
  return false;
}

function neoRetentionScore(record) {
  const rank = NEO_RETENTION_STATUS_RANK[record?.status] ?? 1;
  const weight = Number(record?.salience ?? record?.strength);
  const confidence = Number(record?.confidence);
  return rank + (Number.isFinite(weight) ? weight : 0.5) + (Number.isFinite(confidence) ? confidence : 0.5);
}

/**
 * Waehlt aus, welche Zeilen einer Neo-JSONL bleiben. Revisionen derselben ID
 * (bzw. derselben Graph-Kante) werden gemeinsam behalten oder entfernt; Zeit
 * ist die juengste Revision, Wert und Schutz kommen von der juengsten Zeile.
 * Bis `softMax` Zeilen bleibt alles. Darueber fallen Eintraege, die aelter als
 * `retentionMs` und nicht geschuetzt sind — schwaechste zuerst, bei Gleichstand
 * die aeltesten. Erst ueber `hardMax` fallen auch juengere, zuletzt geschuetzte.
 * @param {string[]} lines
 * @param {{softMax?: number, hardMax?: number, retentionMs?: number, now?: number}} [options]
 * @returns {{keep: boolean[], removedAge: number, removedHard: number}}
 */
export function selectNeoRetention(lines, options = {}) {
  const steps = selectNeoRetentionSteps(lines, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// Lines handled between two pauses of an asynchronous retention run (7.26.0).
const NEO_PRUNE_YIELD_LINES = 2000;

/**
 * Retention selection as a generator: one computation that pauses (`yield`)
 * every NEO_PRUNE_YIELD_LINES lines. `selectNeoRetention` runs it to the end;
 * `pruneNeoJsonlFileAsync` hands the event loop a turn at each pause, so the
 * rules cannot drift apart between the sync and the async path.
 */
function* selectNeoRetentionSteps(lines, options = {}) {
  const softMax = Number.isFinite(options.softMax) ? options.softMax : NEO_SOFT_MAX_RECORDS;
  const hardMax = Number.isFinite(options.hardMax) ? options.hardMax : NEO_MAX_RECORDS;
  const retentionMs = Number.isFinite(options.retentionMs) ? options.retentionMs : NEO_RETENTION_MS;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const keep = new Array(lines.length).fill(true);
  const result = { keep, removedAge: 0, removedHard: 0 };
  if (lines.length <= Math.min(softMax, hardMax)) return result;
  const groups = new Map();
  for (let index = 0; index < lines.length; index++) {
    if (index > 0 && index % NEO_PRUNE_YIELD_LINES === 0) yield;
    const line = lines[index];
    let record = null;
    try { record = JSON.parse(line); } catch (_) { record = null; }
    const key = neoRetentionGroupKey(record, index);
    let group = groups.get(key);
    if (!group) {
      group = { indexes: [], time: Number.NEGATIVE_INFINITY, latest: null, latestTime: Number.NEGATIVE_INFINITY, firstIndex: index };
      groups.set(key, group);
    }
    group.indexes.push(index);
    const t = neoRetentionTimeMs(record);
    if (t > group.time) group.time = t;
    if (t >= group.latestTime) { group.latest = record; group.latestTime = t; }
  }
  for (const group of groups.values()) {
    group.protected = neoRetentionProtected(group.latest);
    group.score = neoRetentionScore(group.latest);
  }
  let remaining = lines.length;
  const byWeakest = (a, b) => (a.score - b.score) || (a.time - b.time) || (a.firstIndex - b.firstIndex);
  const drop = (group, counter) => {
    for (const i of group.indexes) keep[i] = false;
    remaining -= group.indexes.length;
    result[counter] += group.indexes.length;
    group.dropped = true;
  };
  if (remaining > softMax) {
    const cutoff = now - retentionMs;
    const expired = [...groups.values()].filter((g) => !g.protected && g.time < cutoff).sort(byWeakest);
    for (const group of expired) {
      if (remaining <= softMax) break;
      drop(group, "removedAge");
    }
  }
  if (remaining > hardMax) {
    const live = [...groups.values()].filter((g) => !g.dropped);
    const order = [...live.filter((g) => !g.protected).sort(byWeakest), ...live.filter((g) => g.protected).sort((a, b) => (a.time - b.time) || (a.firstIndex - b.firstIndex))];
    for (const group of order) {
      if (remaining <= hardMax) break;
      drop(group, "removedHard");
    }
  }
  return result;
}

function appendJsonl(path, items) {
  const list = Array.isArray(items) ? items : [items];
  if (list.length === 0) return [];
  mkdirSync(dirname(path), { recursive: true });
  appendJsonlLines(path, list);
  // Bounded growth: erst Größe prüfen (billig), dann ggf. cappen.
  try {
    let size = statSync(path).size;
    if (size > NEO_CAP_CHECK_BYTES) {
      // Hysterese: nach einem Cap steht die Datei auf exakt NEO_MAX_RECORDS und
      // bleibt über der Byte-Schwelle. Ohne diese Sperre liest und schreibt
      // JEDER Folge-Append die ganze Datei neu.
      let recheckAt = neoCapRecheckAt.get(path);
      if (recheckAt === undefined) {
        recheckAt = readPersistedCapRecheckAt(path, size);
        if (recheckAt !== undefined) neoCapRecheckAt.set(path, recheckAt);
      }
      if (recheckAt === undefined || size >= recheckAt) {
        const recent = readJsonlTailLines(path, NEO_MAX_RECORDS + 1);
        let records = recent.length;
        if (recent.length > NEO_MAX_RECORDS) {
          capJsonl(path, NEO_MAX_RECORDS);
          size = statSync(path).size;
          records = NEO_MAX_RECORDS;
        }
        // Nächster Check, wenn ~NEO_CAP_SLACK_RECORDS weitere Records dazugekommen
        // sind — umgerechnet über die gerade gemessene Durchschnittsgröße.
        // 7.19.3: Durchschnitt ueber die tatsaechliche Zeilenzahl; unter dem
        // (jetzt hohen) Cap waere size / NEO_MAX_RECORDS viel zu klein.
        const bytesPerRecord = Math.max(1, Math.floor(size / Math.max(1, records)));
        const nextRecheckAt = size + bytesPerRecord * NEO_CAP_SLACK_RECORDS;
        neoCapRecheckAt.set(path, nextRecheckAt);
        writePersistedCapRecheckAt(path, nextRecheckAt, size);
      }
    }
  } catch (error) {
    // Der Append ist bereits dauerhaft geschrieben; ein fehlgeschlagener Cap
    // bleibt deshalb best-effort, darf aber als möglicher Growth-/I/O-Fehler
    // nicht unsichtbar werden. Nur der Dateiname wird als Kontext ausgegeben.
    safeWarn(console, "neo-arch.cap", error, { file: basename(path) });
  }
  return list;
}

function appendDedupeId(record) {
  if (!record || typeof record !== "object" || !record.id) return "";
  if (record.updatedAt || record.embeddingUpdatedAt) return "";
  return String(record.id);
}

function recordStatusTransitionDedupeKey(record) {
  if (!record || typeof record !== "object" || !record.id || !record.updatedAt) return "";
  const status = normalizeNeoStatus(record.status, "");
  if (!status || status === "candidate") return "";
  return `status:${record.id}:${status}:${record.updatedAt}`;
}

function recordPruneDedupeKey(record) {
  return recordStatusTransitionDedupeKey(record) || recordDedupKey(record);
}

function appendCandidateContentDedupeKey(record) {
  if (!record || typeof record !== "object") return "";
  const statusKey = recordStatusTransitionDedupeKey(record);
  if (statusKey) return statusKey;
  const key = recordDedupKey(record);
  if (!key) return appendDedupeId(record);
  return `content:${stableHash("candidate-content", key)}`;
}

function appendJsonlDedupe(path, items, options = {}) {
  const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
  if (list.length === 0) return [];
  const dedupeKey = typeof options.dedupeKey === "function" ? options.dedupeKey : appendDedupeId;
  const indexPath = options.indexPath || "";
  const bucket = options.bucket || "";
  const sharedIndex = options.sharedIndex || null;
  const seen = new Set();
  let index = null;
  let indexChanged = false;

  if (indexPath && bucket) {
    index = sharedIndex || readRecordIndex(indexPath);
    indexChanged = hydrateRecordIndexBucket(index, bucket, path, dedupeKey);
    for (const id of index.ids[bucket] || []) seen.add(id);
  } else {
    const tailLimit = Number.isFinite(options.tailRecords) ? options.tailRecords : NEO_APPEND_DEDUPE_TAIL_RECORDS;
    for (const record of readJsonlTail(path, tailLimit)) {
      const id = dedupeKey(record);
      if (id) seen.add(id);
    }
  }

  const appendable = [];
  for (const item of list) {
    const id = dedupeKey(item);
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    appendable.push(item);
  }
  appendJsonl(path, appendable);
  if (index && bucket && appendable.length > 0) {
    index.ids[bucket] = [...seen];
    indexChanged = true;
  }
  if (index && indexChanged) {
    if (sharedIndex) options.onIndexChange?.();
    else writeRecordIndex(indexPath, index);
  }
  return appendable;
}

function appendEmbeddingQueueDedupe(path, items, options = {}) {
  const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
  if (list.length === 0) return [];
  const indexPath = options.indexPath || "";
  const sharedIndex = options.sharedIndex || null;
  const index = sharedIndex || (indexPath ? readRecordIndex(indexPath) : null);
  let indexChanged = index ? hydrateEmbeddingQueueIndex(index, path) : false;
  const statuses = index?.embeddingQueue?.statuses || {};

  const appendable = [];
  for (const item of list) {
    const key = embeddingQueueStateKey(item);
    if (key && statuses[key] === "pending") continue;
    if (key) {
      statuses[key] = item.status || "pending";
      indexChanged = true;
    }
    appendable.push(item);
  }
  appendJsonl(path, appendable);
  if (index && indexChanged) {
    if (sharedIndex) options.onIndexChange?.();
    else writeRecordIndex(indexPath, index);
  }
  return appendable;
}

const neoTailReadCache = new Map();
const NEO_TAIL_READ_CACHE_MAX = 64;

function fileStatSignature(path) {
  if (!path) return "";
  try {
    const st = statSync(path);
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return "missing";
  }
}

function readJsonlTail(path, limit) {
  return readJsonlTailLines(path, limit).map(line => {
    try { return JSON.parse(line); } catch (_) { return null; }
  }).filter(Boolean);
}

// Every Neo record constructor sets `createdAt` (ISO string) — createTurnEvent,
// memoryCandidatesFromTurns, behaviorCardsFromReactions, createEpisode,
// light-dream/rem-dream, createEdge, and the rem-dream pattern writer all do.
// Episodes additionally carry `startTime` (when the episode itself happened,
// as opposed to createdAt = when the episode record was written, which can
// lag behind during a later consolidation pass) — prefer it when present,
// mirroring the existing precedent in lib/episodes.js calculateVividness()
// ("Use startTime, then createdAt ... never Date.now()").
function recordTimeMs(record) {
  const raw = record?.startTime ?? record?.createdAt;
  if (raw == null) return NaN;
  const t = typeof raw === "number" ? raw : new Date(raw).getTime();
  return Number.isFinite(t) ? t : NaN;
}

// Stable comparator for merge-sorting Neo records ascending by time. Records
// with no usable time field are NOT dropped or randomly ordered — they sort
// before every dated record, and ties (including NaN-vs-NaN) fall back to
// Array.prototype.sort's guaranteed stability, i.e. original read order.
function compareRecordTime(a, b) {
  const ta = recordTimeMs(a);
  const tb = recordTimeMs(b);
  const aFinite = Number.isFinite(ta);
  const bFinite = Number.isFinite(tb);
  if (!aFinite && !bFinite) return 0;
  if (!aFinite) return -1;
  if (!bFinite) return 1;
  return ta - tb;
}

// Merges two record lists (canonical + legacy) deduped by `id`, canonical
// wins on collision. Records without an `id` can't be deduped and are kept
// as-is (no data loss). Returns the merge sorted ascending by time — callers
// slice(-limit) for "most recent N".
/**
 * Collapse an ascending revision list to the newest revision per record id.
 * Records without an `id` are preserved in order.
 * @param {object[]} records
 * @returns {object[]}
 */
export function latestById(records) {
  const byId = new Map();
  const unidentified = [];
  for (const record of Array.isArray(records) ? records : []) {
    const id = record?.id ? String(record.id) : "";
    if (!id) { unidentified.push(record); continue; }
    byId.delete(id);
    byId.set(id, record);
  }
  return [...byId.values(), ...unidentified];
}

function sortRecordsByTime(records) {
  if (!Array.isArray(records) || records.length <= 1) return Array.isArray(records) ? [...records] : [];
  const decorated = records.map((record, index) => ({
    record,
    index,
    time: recordTimeMs(record),
  }));
  decorated.sort((a, b) => {
    const aFinite = Number.isFinite(a.time);
    const bFinite = Number.isFinite(b.time);
    if (!aFinite && !bFinite) return a.index - b.index;
    if (!aFinite) return -1;
    if (!bFinite) return 1;
    return (a.time - b.time) || (a.index - b.index);
  });
  return decorated.map((item) => item.record);
}

function mergeNeoRecordsById(canonical, legacy) {
  if (!legacy || legacy.length === 0) return sortRecordsByTime(canonical);
  const byId = new Map();
  const unidentified = [];
  // Legacy inserted first, canonical second, so a same-id canonical record
  // overwrites its legacy counterpart in the Map (canonical wins).
  for (const record of legacy) {
    const id = record?.id ? String(record.id) : "";
    if (id) byId.set(id, record); else unidentified.push(record);
  }
  for (const record of canonical) {
    const id = record?.id ? String(record.id) : "";
    if (id) byId.set(id, record); else unidentified.push(record);
  }
  return sortRecordsByTime([...byId.values(), ...unidentified]);
}

function readJsonlAll(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(line => {
      try { return JSON.parse(line); } catch (err) { return { __parseError: String(err?.message || err), __raw: line }; }
    });
}

/**
 * 7.21.4: Parses the complete lines from byte `offset` to `end` (same shape as
 * readJsonlAll). Returns the byte position after the last complete line.
 *
 * @param {string} path
 * @param {number} offset start, must be a line boundary
 * @param {number} end file size seen by the caller
 * @returns {{records: Array<object>, nextOffset: number}}
 */
export function readJsonlRange(path, offset, end) {
  if (!(end > offset)) return { records: [], nextOffset: offset };
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(end - offset);
    const bytes = readSync(fd, buf, 0, buf.length, offset);
    const lastNewline = buf.lastIndexOf(0x0a, bytes - 1);
    if (lastNewline < 0) return { records: [], nextOffset: offset };
    const records = buf.subarray(0, lastNewline + 1).toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map(line => {
        try { return JSON.parse(line); } catch (err) { return { __parseError: String(err?.message || err), __raw: line }; }
      });
    return { records, nextOffset: offset + lastNewline + 1 };
  } finally {
    closeSync(fd);
  }
}

/**
 * 7.21.4: Identity of an append-only journal: device, inode, size and the
 * first bytes. A rewrite (retention, rename, truncation) changes one of them.
 *
 * @param {string} path
 * @returns {{dev: number, ino: number, size: number, head: string}|null}
 */
export function journalIdentity(path) {
  let fd = null;
  try {
    fd = openSync(path, "r");
    const st = fstatSync(fd);
    const headLen = Math.min(256, st.size);
    const buf = Buffer.alloc(headLen);
    if (headLen > 0) readSync(fd, buf, 0, headLen, 0);
    return { dev: st.dev, ino: st.ino, size: st.size, head: buf.toString("latin1") };
  } catch (_) {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * 7.21.4: Whether `current` is `previous` plus appended bytes only.
 *
 * @returns {boolean}
 */
export function journalOnlyGrew(previous, current) {
  if (!previous || !current) return false;
  if (previous.dev !== current.dev || previous.ino !== current.ino || current.size < previous.size) return false;
  const headLen = Math.min(previous.head.length, current.head.length);
  return previous.head.slice(0, headLen) === current.head.slice(0, headLen);
}

function readJson(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (_) {
    return fallback;
  }
}

function readJsonObjectStrict(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return {};
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON state");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid JSON state");
  }
  return parsed;
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
    renameSync(tmp, path);
  });
}

function normalizeRecordIndex(raw = {}) {
  const ids = raw && typeof raw.ids === "object" && raw.ids ? raw.ids : {};
  const normalizedIds = {};
  // The new bucket hydrates once from the journal on upgrade. Old content
  // hashes have no ownership information and cannot be reused.
  for (const bucket of ["turns", "candidates", "candidateContent", "scopedCandidateContent", "reactions", "behavior"]) {
    normalizedIds[bucket] = Array.isArray(ids[bucket]) ? [...new Set(ids[bucket].map(String).filter(Boolean))] : [];
  }
  const queue = raw && typeof raw.embeddingQueue === "object" && raw.embeddingQueue ? raw.embeddingQueue : {};
  const statuses = queue.statuses && typeof queue.statuses === "object" ? queue.statuses : {};
  return {
    version: 1,
    ids: normalizedIds,
    embeddingQueue: {
      statuses: Object.fromEntries(
        Object.entries(statuses)
          .filter(([key, value]) => key && typeof value === "string")
          .map(([key, value]) => [String(key), value]),
      ),
    },
  };
}

function readRecordIndex(indexPath) {
  return normalizeRecordIndex(readJson(indexPath, {}));
}

function writeRecordIndex(indexPath, index) {
  writeJsonAtomic(indexPath, normalizeRecordIndex(index));
}

function hydrateRecordIndexBucket(index, bucket, jsonlPath, dedupeKey = appendDedupeId) {
  if (!index?.ids?.[bucket] || index.ids[bucket].length > 0 || !existsSync(jsonlPath)) return false;
  const seen = new Set();
  for (const record of readJsonlAll(jsonlPath)) {
    const id = dedupeKey(record);
    if (id) seen.add(id);
  }
  index.ids[bucket] = [...seen];
  return seen.size > 0;
}

function hydrateEmbeddingQueueIndex(index, queuePath) {
  const statuses = index?.embeddingQueue?.statuses || {};
  if (Object.keys(statuses).length > 0 || !existsSync(queuePath)) return false;
  for (const record of readJsonlAll(queuePath)) {
    const key = embeddingQueueStateKey(record);
    if (key && record.status) statuses[key] = record.status;
  }
  index.embeddingQueue.statuses = statuses;
  return Object.keys(statuses).length > 0;
}

function inferEmbeddingTargetType(item) {
  if (item.sourceSignals) return "behavior";
  if (item.sourceTurnIds && item.statement) return "memory";
  if (item.role) return "turn";
  return "unknown";
}

function inferEmbeddingImpact(item = {}) {
  const raw = String(item.impact || item.risk || item.priority || "").toLowerCase();
  if (["critical", "high", "medium", "low"].includes(raw)) return raw;
  // Legacy queue entries did not persist impact. These are Neo shadow records,
  // so the safe default for automatic bookkeeping is low-impact.
  return "low";
}

// ---------------------------------------------------------------------------
// Vektor-Sidecar (7.12.26)
//
// Bis 7.12.25 haengte der Drain jeden Datensatz samt Vektor als neue
// JSONL-Zeile an: 3072 Dezimalzahlen zu je bis zu 20 Zeichen, rund 64 kB je
// Vektor. Bei bernhardine waren das 151 von 154 MB der Kandidatendatei; jede
// Cap-Pruefung las Sekunden, jeder Recall parste 32 MB Ziffern fuer die
// letzten 500 Zeilen. Die Werte sind bitgenau float32 (geprueft am Bestand),
// also verlustfrei als rohes Float32 speicherbar: 12 kB je Vektor.
//
// Layout je Workspace:
//   vectors.<gen>.f32   rohe Float32, Little-Endian, Vektoren hintereinander
//   vector-index.json   { version, endian, file, entries: { id: { offset, length, dims } } }
// Schreiben haengt immer an (kein In-Place), erst Datei, dann Index atomar;
// ein Leser sieht damit nie einen halb geschriebenen Vektor ueber den Index.
// Re-Embeddings lassen den alten Slot verwaisen; compactVectorSidecar schreibt
// eine neue Generation nur mit lebenden IDs und stellt den Index um. Die
// Vorgaenger-Generation bleibt bis zur naechsten Kompaktierung liegen, damit
// ein Leser mit altem Index seine Offsets noch findet.
// ---------------------------------------------------------------------------
const VECTOR_INDEX_VERSION = 1;
// indexPath -> { ino, mtimeMs, size, index }. Der Index wird atomar ersetzt
// (neue Inode je Schreibvorgang); 7.20.9 nimmt die Inode in den Schluessel.
const vectorIndexCache = new Map();

function emptyVectorIndex() {
  return { version: VECTOR_INDEX_VERSION, endian: "LE", file: "vectors.0.f32", entries: {} };
}

function normalizeVectorIndex(raw) {
  const index = emptyVectorIndex();
  if (!raw || typeof raw !== "object") return index;
  if (typeof raw.file === "string" && /^vectors\.\d+\.f32$/.test(raw.file)) index.file = raw.file;
  const entries = raw.entries && typeof raw.entries === "object" ? raw.entries : {};
  // 7.20.9: Object.keys statt Object.entries (keine [id, entry]-Paare je
  // Eintrag); gleiche Reihenfolge, gleiches Ergebnis, bernhardine 41 -> 29 ms.
  for (const id of Object.keys(entries)) {
    const entry = entries[id];
    const offset = Number(entry?.offset);
    const length = Number(entry?.length);
    const dims = Number(entry?.dims);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length <= 0) continue;
    if (!Number.isInteger(dims) || dims <= 0 || dims * 4 !== length) continue;
    index.entries[id] = { offset, length, dims };
    if (typeof entry.sourceHash === "string") index.entries[id].sourceHash = entry.sourceHash;
  }
  return index;
}

// 7.27.0: a sidecar that belongs to another embedding space than the one the running engine queries
// with reads as empty (lexical recall instead of cosines between unrelated spaces). Without a
// registered space or a marker file nothing changes (see lib/neo-vector-space.js).
function readVectorIndex(paths) {
  if (paths.workspaceDir && neoVectorSpaceMismatch(paths.workspaceDir)) return emptyVectorIndex();
  return readVectorIndexRaw(paths);
}

function readVectorIndexRaw(paths) {
  const indexPath = paths.vectorIndex;
  // BigInt stat: NTFS/ReFS file ids are 64 bit, and as a Number two neighbouring ids round to the
  // same value (above 2^53), so a rewritten index could look unchanged. mtime in ns for the same reason.
  let stat = null;
  try { stat = statSync(indexPath, { bigint: true }); } catch (_) { return emptyVectorIndex(); }
  const cached = vectorIndexCache.get(indexPath);
  if (cached && cached.ino === stat.ino && cached.mtimeNs === stat.mtimeNs && cached.size === stat.size) return cached.index;
  const index = normalizeVectorIndex(readJson(indexPath, null));
  vectorIndexCache.set(indexPath, { ino: stat.ino, mtimeNs: stat.mtimeNs, size: stat.size, index });
  return index;
}

function writeVectorIndex(paths, index) {
  writeJsonAtomic(paths.vectorIndex, index);
  vectorIndexCache.delete(paths.vectorIndex);
}

function vectorFilePath(paths, index) {
  return join(paths.workspaceDir, index.file);
}

function vectorGeneration(file) {
  const match = /^vectors\.(\d+)\.f32$/.exec(String(file || ""));
  return match ? Number(match[1]) : 0;
}

function toFloat32Buffer(vector) {
  const f32 = Float32Array.from(vector, (value) => Number(value));
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function float32BufferToArray(buffer) {
  const copy = new Uint8Array(buffer.byteLength);
  copy.set(buffer);
  return Array.from(new Float32Array(copy.buffer, 0, copy.byteLength / 4));
}

/**
 * Haengt Vektoren an die aktuelle Generation an und schreibt den Index neu.
 * Muss unter dem Workspace-Write-Lock laufen (Drain, Migration, pruneAll).
 * @param {object} paths
 * @param {Array<{id: string, vector: ArrayLike<number>}>} entries
 * @returns {number} geschriebene Vektoren
 */
function appendVectorsToSidecar(paths, entries) {
  // 7.27.0: never mix spaces; while the sidecar belongs to another space the vectors are not written.
  if (paths.workspaceDir && neoVectorSpaceMismatch(paths.workspaceDir)) return 0;
  const list = (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.id && entry.vector && entry.vector.length > 0);
  if (list.length === 0) return 0;
  const current = readVectorIndex(paths);
  const index = { ...current, entries: { ...current.entries } };
  const filePath = vectorFilePath(paths, index);
  mkdirSync(paths.workspaceDir, { recursive: true });
  let start = 0;
  try { start = statSync(filePath).size; } catch (_) { start = 0; }
  let offset = start;
  const fd = openSync(filePath, "a");
  let written = 0;
  try {
    for (const entry of list) {
      const buffer = toFloat32Buffer(entry.vector);
      let done = 0;
      while (done < buffer.length) done += writeSync(fd, buffer, done, buffer.length - done);
      index.entries[String(entry.id)] = { offset, length: buffer.length, dims: entry.vector.length };
      if (entry.sourceHash) index.entries[String(entry.id)].sourceHash = entry.sourceHash;
      offset += buffer.length;
      written++;
    }
    writeVectorIndex(paths, index);
  } catch (error) {
    // No index names the new bytes, so no reader and no cache entry reaches behind `start`.
    // Left in place, each retry on a full disk would append them again.
    try { truncateSync(filePath, start); } catch (cleanupError) { error.cleanupError = cleanupError; }
    throw error;
  } finally {
    closeSync(fd);
  }
  return written;
}

function readVectorFromSidecar(paths, index, id) {
  const entry = index?.entries?.[id];
  if (!entry) return undefined;
  const filePath = vectorFilePath(paths, index);
  let fd;
  try { fd = openSync(filePath, "r"); } catch (_) { return undefined; }
  try {
    const buffer = Buffer.alloc(entry.length);
    const bytes = readSync(fd, buffer, 0, entry.length, entry.offset);
    if (bytes !== entry.length) return undefined;
    return float32BufferToArray(buffer);
  } catch (_) {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Haengt Datensaetzen ohne Inline-Vektor einen memoisierten, nicht
 * enumerierbaren Getter `embedding` an. JSON.stringify und Spreads sehen ihn
 * nicht, das Scoring (item.embedding) schon; ein Setter erlaubt Zuweisungen.
 */
function attachSidecarVectors(paths, records) {
  if (!Array.isArray(records) || records.length === 0) return records;
  const index = readVectorIndex(paths);
  const entries = index.entries;
  if (!entries || Object.keys(entries).length === 0) return records;
  const wantedIds = [];
  const eligible = [];
  for (const record of records) {
    if (!record || typeof record !== "object" || Object.hasOwn(record, "embedding")) continue;
    const id = record.id ? String(record.id) : "";
    if (!id || !entries[id]) continue;
    wantedIds.push(id);
    eligible.push({ record, id });
  }
  if (eligible.length === 0) return records;
  const cachedVectors = readNeoSearchVectors(paths, index, wantedIds);
  for (const { record, id } of eligible) {
    const cached = cachedVectors.get(id);
    if (!cached) continue;
    let loaded = false;
    let value;
    Object.defineProperty(record, NEO_TYPED_VECTOR, { value: cached, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(record, NEO_LAZY_VECTOR, { value: true, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(record, "embedding", {
      configurable: true,
      enumerable: false,
      get() {
        if (!loaded) {
          value = float32ToArray(cached.vector);
          loaded = true;
        }
        return value;
      },
      set(next) {
        record[NEO_LAZY_VECTOR] = false;
        record[NEO_TYPED_VECTOR] = null;
        Object.defineProperty(record, "embedding", { value: next, writable: true, configurable: true, enumerable: true });
      },
    });
  }
  return records;
}

const NEO_LAZY_VECTOR = Symbol("plur1bus.neo.lazyVector");

/**
 * Liest viele Vektoren mit einem Deskriptor, nach Offset sortiert.
 * @returns {Map<string, Array<number>>}
 */
function readVectorsBatch(paths, index, ids, options = {}) {
  const typed = options.typed === true;
  const out = new Map();
  const entries = [];
  for (const id of ids || []) {
    const key = String(id || "");
    const entry = index?.entries?.[key];
    if (entry && !out.has(key)) entries.push([key, entry]);
  }
  if (entries.length === 0) return out;
  entries.sort((a, b) => a[1].offset - b[1].offset);
  let fd;
  try { fd = openSync(vectorFilePath(paths, index), "r"); } catch (_) { return out; }
  try {
    for (const [key, entry] of entries) {
      const buffer = Buffer.alloc(entry.length);
      const bytes = readSync(fd, buffer, 0, entry.length, entry.offset);
      if (bytes !== entry.length) continue;
      if (typed) {
        const copy = new Uint8Array(buffer.byteLength);
        copy.set(buffer);
        out.set(key, new Float32Array(copy.buffer, 0, copy.byteLength / 4));
      } else {
        out.set(key, float32BufferToArray(buffer));
      }
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

// Quadratnorm eines Kandidatenvektors, in derselben Reihenfolge und
// Genauigkeit (double-Akkumulator, Index aufsteigend) wie bis 7.20.8 im
// gemeinsamen Cosinus-Loop. Der Vektor-Cache haelt sie je Eintrag vor.
function float32SquaredNorm(vector) {
  let norm = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i];
    norm += v * v;
  }
  return norm;
}

// Skalarprodukte der Anfrage mit vielen Kandidatenvektoren (alle mit
// query.length Komponenten), ohne Array-Konvertierung.
// 7.20.9: Bis 7.20.8 lief je Kandidat ein Loop mit einem Akkumulator fuer dot
// und norm; jede Addition wartete auf die vorige. Jetzt laufen vier Vektoren
// in einem Durchlauf mit je eigenem Akkumulator (die Norm haelt der Cache).
// Jeder Akkumulator sieht dieselbe Folge von double-Multiplikationen und
// -Additionen (Index aufsteigend, kein FMA in JS) wie frueher: das Ergebnis
// ist bitgleich, nur die CPU kann die vier Ketten parallel abarbeiten
// (bernhardine 5637 x 3072: 34 -> 22 ms).
function dotProductsTyped(query, vectors) {
  const count = vectors.length;
  const out = new Float64Array(count);
  const n = query.length;
  let k = 0;
  for (; k + 4 <= count; k += 4) {
    const a = vectors[k];
    const b = vectors[k + 1];
    const c = vectors[k + 2];
    const d = vectors[k + 3];
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    for (let i = 0; i < n; i++) {
      const q = query[i];
      s0 += q * a[i];
      s1 += q * b[i];
      s2 += q * c[i];
      s3 += q * d[i];
    }
    out[k] = s0;
    out[k + 1] = s1;
    out[k + 2] = s2;
    out[k + 3] = s3;
  }
  for (; k < count; k++) {
    const v = vectors[k];
    let s = 0;
    for (let i = 0; i < n; i++) s += query[i] * v[i];
    out[k] = s;
  }
  return out;
}

// Cosinus aus Skalarprodukt und Quadratnorm, wie bis 7.20.8 am Ende von
// cosineSimilarityTyped.
function cosineFromDot(dot, queryNorm, norm) {
  if (norm === 0) return NaN;
  return dot / (queryNorm * Math.sqrt(norm));
}

// Plain-Array-Kopie eines Float32Array (gleiche Werte wie Array.from, ohne
// den Iterator-Pfad: 30 Treffer x 3072 in ~1 statt ~4,5 ms).
function float32ToArray(vector) {
  const out = [];
  for (let i = 0; i < vector.length; i++) out.push(vector[i]);
  return out;
}

// ---------------------------------------------------------------------------
// 7.20.9: Prozess-Cache fuer die Sidecar-Vektoren der globalen Suche.
//
// Bis 7.20.8 las searchNeoCandidatesGlobal je Recall jeden berechtigten
// Vektor einzeln von der Platte (bernhardine ~5900 x 12 kB). Ein stuendlicher
// drop_caches auf dem Host leert den Page-Cache, dann kostete das 1,3-10 s
// synchron auf dem Main-Thread (24.11.2026: "recall timed out without cache").
//
// Unveraenderlichkeit: vectors.<gen>.f32 wird nur angehaengt; ein Index-
// Eintrag zeigt erst auf Bytes, die vollstaendig geschrieben sind (Datei,
// dann Index atomar). Re-Embeddings bekommen einen neuen Offset, die
// Kompaktierung schreibt eine neue Generation (neuer Dateiname). Ein Vektor
// an (Datei-Identitaet, ID, Offset, Laenge) aendert sich also nie.
//   Schluessel  Dateipfad, darin ID; Treffer nur bei gleichem Offset und
//               gleicher Laenge wie im aktuellen Index.
//   Datei       dev/ino/birthtime gleich und Groesse >= groesstes gecachtes
//               Ende, sonst fallen alle Eintraege der Datei. Zeigt der Index
//               auf eine andere Datei desselben Workspaces (Generations-
//               wechsel), fallen die Eintraege der alten Datei.
//   Pruefung    ext4 vergibt nach unlink+create im selben Tick dieselbe Inode
//               und Birthtime, und ein Ueberschreiben mit "w" behaelt beide.
//               Aendert sich Groesse, mtime oder ctime seit der letzten
//               Pruefung (jeder Drain haengt an), vergleicht der Cache vier
//               gecachte Vektoren Byte fuer Byte mit der Platte; eine
//               Abweichung verwirft die Datei. Nicht erkannt wird eine Datei,
//               die an allen Stichproben dieselben Bytes traegt.
//   Grenze      PLUR1BUS_NEO_VECTOR_CACHE_MAX_BYTES (Standard 512 MiB, 0 =
//               aus) fuer alle Workspaces im Prozess. Braucht ein Aufruf
//               Platz, weichen Eintraege nach letzter Nutzung (LRU) bis auf
//               90 %, aber nur solche, die seit mindestens 4 Suchen niemand
//               mehr gebraucht hat; was der laufende Aufruf oder ein
//               abwechselnd abgefragter Workspace gerade nutzt, bleibt. Passt
//               die Arbeitsmenge nicht hinein, wird der Rest ungecacht gelesen
//               (overflow) statt den Cache bei jedem Aufruf umzuwaelzen; einmal
//               je Prozess geht eine Warnung raus (capacityWarning, auch bei
//               refaults: Fehlgriff auf eine wegen der Grenze verdraengte ID).
// Kaltes Laden liest die fehlenden Vektoren nach Offset sortiert in Bloecken
// bis 16 MiB und nimmt Luecken bis 1 MiB mit. Gecacht wird nur, was
// vollstaendig gelesen wurde und unterhalb der Dateigroesse beim Oeffnen lag;
// alles andere wird wie bisher einzeln gelesen und nicht gecacht.
// Der Cache liegt prozessweit (lib/process-singleton.js), nur Daten, damit
// Plugin-Instanzen und ein Hot-Reload desselben Layouts ihn teilen statt ihn
// zu vervielfachen.
// ---------------------------------------------------------------------------
export const NEO_VECTOR_CACHE_DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const NEO_VECTOR_CACHE_KEY = "plur1bus.neoVectorCache.v1";
// Geschaetzter Verwaltungsaufwand je Eintrag (Map-Slot, Objekt, Typed-Array-
// Header) zusaetzlich zu den Vektor-Bytes.
const NEO_VECTOR_CACHE_ENTRY_OVERHEAD = 256;
// Ueber der Grenze wird bis auf diesen Anteil verdraengt, damit nicht jeder
// weitere Fehlgriff erneut sortiert.
const NEO_VECTOR_CACHE_EVICT_TARGET = 0.9;
// Eintraege, die eine der letzten so vielen Suchen (alle Workspaces und
// Requester im Prozess) gebraucht hat, werden nicht verdraengt. Ohne diesen
// Schutz verdraengen sich abwechselnd abgefragte Workspaces, die einzeln,
// aber nicht zusammen passen, bei jedem Recall gegenseitig (reines LRU trifft
// bei zyklischem Zugriff nie). Vier decken drei abwechselnde Workspaces ab;
// ein Wechsel auf Dauer kostet hoechstens vier Suchen ohne Cache-Platz
// (Kopie, 50 MB, Workspaces nacheinander: Fehlgriffe LRU 120389, vier 133001,
// acht 149817; abwechselnd main/bernhardine bei 100 MB: LRU 45960, vier und
// acht 13416).
const NEO_VECTOR_CACHE_PROTECT_CALLS = 4;
// Stichprobe je Pruefung nach einer Aenderung der Vektordatei. Nach dem
// stuendlichen drop_caches sind das kalte Einzel-Reads (~1-2 ms je Read auf
// dem Produktivhost; mit 16 kostete die Pruefung 15-35 ms). Eine ersetzte
// Datei (neu eingebettete Vektoren, andere Reihenfolge) weicht praktisch an
// jeder Stelle ab, vier Stellen reichen.
const NEO_VECTOR_CACHE_VERIFY_SAMPLES = 4;
// Luecken mitlesen ist auf dem Produktivhost billiger als einzeln lesen:
// bernhardine kalt (5762 Vektoren) mit 1 MiB 1,1-1,6 s fuer 202 MB in 14
// Reads, ohne Luecken 3,0-4,1 s fuer 68 MB in 4043 Reads, mit Mindestdichte
// 50 % 2,3-3,5 s (24.11.2026, dd iflag=nocache auf einer Kopie).
const NEO_VECTOR_COLD_MAX_GAP_BYTES = 1024 * 1024;
const NEO_VECTOR_COLD_MAX_READ_BYTES = 16 * 1024 * 1024;

function emptyNeoVectorCacheStats() {
  return { hits: 0, misses: 0, loaded: 0, uncached: 0, overflow: 0, evicted: 0, refaults: 0, invalidated: 0, verified: 0, verifyFailed: 0, coldReads: 0, coldBytes: 0 };
}

function neoVectorCacheState() {
  return getProcessSingleton(NEO_VECTOR_CACHE_KEY, () => ({
    bytes: 0,
    // Aufrufzaehler; jeder Treffer stempelt lastUsed damit (LRU ohne Umsortieren).
    tick: 0,
    // filePath -> { filePath, workspaceDir, dev, ino, birthtimeMs, size, mtimeMs, ctimeMs,
    //               maxEnd, bytes, entries: Map<id, { offset, length, end, vector, norm, bytes, lastUsed }>,
    //               evicted: Set<id> (wegen der Grenze verdraengt, fuer refaults) }
    // size/mtimeMs/ctimeMs: Signatur der letzten Pruefung (siehe verifyNeoVectorCacheFile).
    files: new Map(),
    stats: emptyNeoVectorCacheStats(),
    // Die Warnung "Arbeitsmenge groesser als die Grenze" geht einmal je Prozess raus.
    capacityWarned: false,
  }));
}

/**
 * Obergrenze des Neo-Vektor-Caches in Bytes (alle Workspaces im Prozess).
 * @param {object} [env] Umgebung (Standard process.env)
 * @returns {number} Bytes; 0 schaltet den Cache aus
 */
export function neoVectorCacheMaxBytes(env = process.env) {
  const raw = env?.PLUR1BUS_NEO_VECTOR_CACHE_MAX_BYTES;
  if (raw === undefined || raw === null || String(raw).trim() === "") return NEO_VECTOR_CACHE_DEFAULT_MAX_BYTES;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return NEO_VECTOR_CACHE_DEFAULT_MAX_BYTES;
  return Math.floor(value);
}

/**
 * Zaehler und Belegung des Neo-Vektor-Caches (seit Prozessstart bzw. Reset).
 * @returns {{hits: number, misses: number, loaded: number, uncached: number, overflow: number, evicted: number, refaults: number, invalidated: number, verified: number, verifyFailed: number, coldReads: number, coldBytes: number, bytes: number, entries: number, files: number, maxBytes: number}}
 */
export function neoVectorCacheStats() {
  const state = neoVectorCacheState();
  let entries = 0;
  for (const file of state.files.values()) entries += file.entries.size;
  return { ...state.stats, bytes: state.bytes, entries, files: state.files.size, maxBytes: neoVectorCacheMaxBytes() };
}

/**
 * Leert den Neo-Vektor-Cache und setzt die Zaehler zurueck (Tests, Messungen).
 * @returns {void}
 */
export function resetNeoVectorCache() {
  const state = neoVectorCacheState();
  state.files.clear();
  state.bytes = 0;
  state.tick = 0;
  state.stats = emptyNeoVectorCacheStats();
  state.capacityWarned = false;
}

function dropNeoVectorCacheFile(state, filePath) {
  const file = state.files.get(filePath);
  if (!file) return;
  state.files.delete(filePath);
  state.bytes -= file.bytes;
  state.stats.invalidated++;
}

// Macht Platz bis state.bytes <= budget, aeltester Zugriff zuerst. Eintraege
// der letzten NEO_VECTOR_CACHE_PROTECT_CALLS Suchen bleiben, der laufende
// Aufruf eingeschlossen: sie zu verdraengen hiesse, sie beim naechsten Aufruf
// wieder zu laden. Sortiert wird nur, wenn es verdraengbare Eintraege gibt.
function evictNeoVectorCache(state, budget, tick, run) {
  if (state.bytes <= budget) return;
  let total = 0;
  for (const file of state.files.values()) total += file.entries.size;
  if (total <= run.hits) return;
  const cutoff = tick - NEO_VECTOR_CACHE_PROTECT_CALLS;
  const older = [];
  for (const file of state.files.values()) {
    for (const [id, entry] of file.entries) if (entry.lastUsed <= cutoff) older.push([entry.lastUsed, file, id, entry]);
  }
  older.sort((a, b) => a[0] - b[0]);
  for (const [, file, id, entry] of older) {
    if (state.bytes <= budget) break;
    file.entries.delete(id);
    file.bytes -= entry.bytes;
    state.bytes -= entry.bytes;
    file.evicted.add(id);
    run.evicted++;
  }
}

function copyFloat32(source, start, length) {
  const vector = new Float32Array(length / 4);
  new Uint8Array(vector.buffer).set(source.subarray(start, start + length));
  return vector;
}

function readFully(fd, buffer, length, position) {
  let filled = 0;
  while (filled < length) {
    const bytes = readSync(fd, buffer, filled, length - filled, position + filled);
    if (bytes <= 0) break;
    filled += bytes;
  }
  return filled;
}

// Stichprobe nach einer Aenderung der Vektordatei: bis zu
// NEO_VECTOR_CACHE_VERIFY_SAMPLES gecachte Vektoren, gleichmaessig ueber die
// Eintraege verteilt und nach Offset gelesen, muessen auf der Platte noch
// dieselben Bytes haben.
// Angehaengte Bytes beruehren keinen gecachten Bereich; ein Ueberschreiben
// derselben Datei (gleiche Inode und Birthtime) faellt hier auf.
function verifyNeoVectorCacheFile(fd, file) {
  const count = file.entries.size;
  if (count === 0) return true;
  const samples = Math.min(NEO_VECTOR_CACHE_VERIFY_SAMPLES, count);
  const picks = new Set();
  for (let k = 0; k < samples; k++) picks.add(samples === 1 ? 0 : Math.round((k * (count - 1)) / (samples - 1)));
  const last = count - 1;
  const chosen = [];
  let position = 0;
  for (const entry of file.entries.values()) {
    if (picks.has(position)) chosen.push(entry);
    if (position === last) break;
    position++;
  }
  chosen.sort((a, b) => a.offset - b.offset);
  let buffer = null;
  for (const entry of chosen) {
    if (!buffer || buffer.length < entry.length) buffer = Buffer.allocUnsafe(entry.length);
    if (readFully(fd, buffer, entry.length, entry.offset) !== entry.length) return false;
    const cached = new Uint8Array(entry.vector.buffer, entry.vector.byteOffset, entry.vector.byteLength);
    if (Buffer.compare(buffer.subarray(0, entry.length), cached) !== 0) return false;
  }
  return true;
}

/**
 * Vektoren fuer die globale Suche: Prozess-Cache, Fehlgriffe gebuendelt von
 * der Platte. Liefert dieselben IDs und Werte wie
 * readVectorsBatch(..., { typed: true }), dazu die Quadratnorm je Vektor.
 * @param {object} paths
 * @param {object} index  vector-index (readVectorIndex)
 * @param {Iterable<string>} ids
 * @param {object} [counters]  erhaelt die Zaehler dieses Aufrufs
 * @returns {Map<string, {vector: Float32Array, norm: number}>}
 */
function readNeoSearchVectors(paths, index, ids, counters = null) {
  const out = new Map();
  const wanted = [];
  const seen = new Set();
  for (const id of ids || []) {
    const key = String(id || "");
    const entry = index?.entries?.[key];
    if (!entry || seen.has(key)) continue;
    seen.add(key);
    wanted.push([key, entry]);
  }
  if (wanted.length === 0) return out;
  const maxBytes = neoVectorCacheMaxBytes();
  if (maxBytes <= 0) {
    // Ausgeschaltet: der Lesepfad von 7.20.8, der Cache bleibt unberuehrt.
    for (const [key, vector] of readVectorsBatch(paths, index, wanted.map(([key]) => key), { typed: true })) {
      out.set(key, { vector, norm: float32SquaredNorm(vector) });
    }
    if (counters) counters.disabled = true;
    return out;
  }
  const state = neoVectorCacheState();
  const tick = ++state.tick;
  const run = { hits: 0, misses: 0, loaded: 0, uncached: 0, overflow: 0, evicted: 0, refaults: 0, verified: 0, verifyFailed: 0, coldReads: 0, coldBytes: 0 };
  const filePath = vectorFilePath(paths, index);
  // Ein Deskriptor fuer Identitaet, Pruefung und Kaltladen: was geprueft
  // wird, ist auch das, was gelesen wird.
  let fd;
  try { fd = openSync(filePath, "r"); } catch (_) {
    dropNeoVectorCacheFile(state, filePath);
    return out;
  }
  try {
    let stat;
    try { stat = fstatSync(fd); } catch (_) {
      dropNeoVectorCacheFile(state, filePath);
      return out;
    }
    // Generationswechsel: Eintraege anderer Dateien desselben Workspaces freigeben.
    for (const other of state.files.values()) {
      if (other.workspaceDir === paths.workspaceDir && other.filePath !== filePath) dropNeoVectorCacheFile(state, other.filePath);
    }
    let file = state.files.get(filePath);
    if (file && (file.dev !== stat.dev || file.ino !== stat.ino || file.birthtimeMs !== stat.birthtimeMs || stat.size < file.maxEnd)) {
      dropNeoVectorCacheFile(state, filePath);
      file = null;
    }
    if (file && (file.size !== stat.size || file.mtimeMs !== stat.mtimeMs || file.ctimeMs !== stat.ctimeMs)) {
      if (verifyNeoVectorCacheFile(fd, file)) {
        run.verified++;
        file.size = stat.size;
        file.mtimeMs = stat.mtimeMs;
        file.ctimeMs = stat.ctimeMs;
      } else {
        run.verifyFailed++;
        dropNeoVectorCacheFile(state, filePath);
        file = null;
      }
    }
    if (!file) {
      file = {
        filePath, workspaceDir: paths.workspaceDir, dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs,
        size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, maxEnd: 0, bytes: 0, entries: new Map(), evicted: new Set(),
      };
      state.files.set(filePath, file);
    }
    const openSize = stat.size;
    const misses = [];
    let missBytes = 0;
    for (const [key, entry] of wanted) {
      const cached = file.entries.get(key);
      if (cached) {
        if (cached.offset === entry.offset && cached.length === entry.length) {
          cached.lastUsed = tick;
          out.set(key, cached);
          run.hits++;
          continue;
        }
        // Re-Embedding: neuer Offset, der alte Slot ist verwaist.
        file.entries.delete(key);
        file.bytes -= cached.bytes;
        state.bytes -= cached.bytes;
      } else if (file.evicted.delete(key)) {
        run.refaults++;
      }
      misses.push([key, entry]);
      missBytes += entry.length + NEO_VECTOR_CACHE_ENTRY_OVERHEAD;
    }
    run.misses = misses.length;
    if (misses.length > 0) {
      if (state.bytes + missBytes > maxBytes) {
        evictNeoVectorCache(state, Math.floor(maxBytes * NEO_VECTOR_CACHE_EVICT_TARGET) - missBytes, tick, run);
      }
      misses.sort((a, b) => a[1].offset - b[1].offset);
      const blocks = [];
      let block = null;
      for (const miss of misses) {
        const entry = miss[1];
        const end = entry.offset + entry.length;
        if (block && entry.offset - block.end <= NEO_VECTOR_COLD_MAX_GAP_BYTES && end - block.start <= NEO_VECTOR_COLD_MAX_READ_BYTES) {
          block.items.push(miss);
          if (end > block.end) block.end = end;
        } else {
          block = { start: entry.offset, end, items: [miss] };
          blocks.push(block);
        }
      }
      let buffer = null;
      for (const current of blocks) {
        const length = current.end - current.start;
        if (!buffer || buffer.length < length) buffer = Buffer.allocUnsafeSlow(length);
        const filled = readFully(fd, buffer, length, current.start);
        run.coldReads++;
        run.coldBytes += filled;
        for (const [key, entry] of current.items) {
          const relative = entry.offset - current.start;
          const end = entry.offset + entry.length;
          if (relative + entry.length > filled) {
            // Kurzer Read am Dateiende: wie bisher einzeln, nie gecacht.
            const single = Buffer.alloc(entry.length);
            const bytes = readSync(fd, single, 0, entry.length, entry.offset);
            if (bytes !== entry.length) continue;
            const vector = copyFloat32(single, 0, entry.length);
            out.set(key, { vector, norm: float32SquaredNorm(vector) });
            run.uncached++;
            continue;
          }
          const vector = copyFloat32(buffer, relative, entry.length);
          const value = { offset: entry.offset, length: entry.length, end, vector, norm: float32SquaredNorm(vector), bytes: entry.length + NEO_VECTOR_CACHE_ENTRY_OVERHEAD, lastUsed: tick };
          out.set(key, value);
          if (end > openSize) {
            run.uncached++;
          } else if (state.bytes + value.bytes > maxBytes) {
            // Voll mit Eintraegen dieses Aufrufs: der Rest bleibt ungecacht.
            run.overflow++;
            run.uncached++;
          } else {
            file.entries.set(key, value);
            file.bytes += value.bytes;
            state.bytes += value.bytes;
            if (end > file.maxEnd) file.maxEnd = end;
            run.loaded++;
          }
        }
      }
    }
  } finally {
    closeSync(fd);
  }
  for (const [name, value] of Object.entries(run)) state.stats[name] += value;
  if (counters) {
    Object.assign(counters, run);
    if (!state.capacityWarned && (run.overflow > 0 || run.refaults > 0)) {
      state.capacityWarned = true;
      counters.capacityWarning = { maxBytes, cachedBytes: state.bytes, wanted: wanted.length, overflow: run.overflow, refaults: run.refaults };
    }
  }
  return out;
}

// 7.12.27: Suche ueber alle Kandidaten statt nur ueber das 500er-Fenster.
// Brute-Force-Cosinus ueber das Sidecar (bernhardine: 2400 x 3072 float32,
// rund 40 ms), kein Index noetig. Vorfilter auf lebende Status und ACL,
// Mindest-Cosinus, Rezenz-Abschlag, damit Altes nicht dominiert.
const NEO_GLOBAL_SEARCH_STATUSES = new Set(["candidate", "active", "promoted"]);

/**
 * @param {object} store  Neo-Store (readCandidates, readVectors)
 * @param {{queryVector: Array<number>, requester?: object, topK?: number, minSimilarity?: number, halfLifeDays?: number, maxCandidates?: number, excludeIds?: Set<string>, now?: number, contextWeight?: (item: object) => {foreign: boolean}|null, maxForeign?: number}} options
 * @returns {{hits: Array<{item: object, similarity: number, score: number, ageDays: number}>, scanned: number, eligible: number, withVector: number, ms: number, vectorCache?: object}}
 *   With contextWeight and maxForeign (as in routeNeoRecall) the search goes on after topK hits until topK of
 *   them may be shown here. The first topK stay in, because held-back ones are queued for classification.
 *   vectorCache (7.20.9): Zaehler des Vektor-Caches fuer diesen Aufruf (hits, misses, loaded, uncached, overflow, evicted, refaults, verified, verifyFailed, coldReads, coldBytes; disabled bei Grenze 0; capacityWarning einmal je Prozess, wenn die Arbeitsmenge nicht in die Grenze passt)
 */
export function searchNeoCandidatesGlobal(store, options = {}) {
  const started = Date.now();
  const result = { hits: [], scanned: 0, unique: 0, eligible: 0, withVector: 0, ms: 0, index: "missing", indexLines: 0 };
  const queryVector = options.queryVector;
  if (!options.requester || !Array.isArray(queryVector) || queryVector.length === 0) return result;
  const topK = Math.max(1, Math.min(200, Number(options.topK) || 30));
  const minSimilarity = Number.isFinite(Number(options.minSimilarity)) ? Math.max(0, Math.min(1, Number(options.minSimilarity))) : 0.35;
  const halfLifeDays = Number(options.halfLifeDays) > 0 ? Number(options.halfLifeDays) : 30;
  const maxCandidates = Math.max(100, Number(options.maxCandidates) || 20000);
  const excludeIds = options.excludeIds instanceof Set ? options.excludeIds : new Set(options.excludeIds || []);
  const now = Number.isFinite(options.now) ? options.now : Date.now();

  // 7.12.28: Primaer ueber den Metadatenindex (juengste Revision je ID, ohne
  // Vollparse des Journals, unabhaengig vom Zeilen-Cap). Ohne Index — etwa
  // vor dem ersten Kandidaten-Append nach dem Update — bleibt der Fensterpfad.
  const index = typeof store.readCandidateIndex === "function" ? store.readCandidateIndex() : null;
  const latestById = new Map();
  let fromIndex = false;
  if (index && index.exists) {
    fromIndex = true;
    result.index = index.mode === "tail" ? `tail:${index.parsedLines}` : index.mode;
    result.indexLines = index.lines;
    result.scanned = index.entries.size;
    let entries = index.entries;
    if (entries.size > maxCandidates) {
      const newest = [...entries.values()].sort((a, b) => neoRevisionTimeMs(b) - neoRevisionTimeMs(a)).slice(0, maxCandidates);
      entries = new Map(newest.map((entry) => [String(entry.id), entry]));
    }
    const requester = options.requester;
    for (const [id, entry] of entries) {
      if (!isNeoRecordAccessible(entry, requester)) continue;
      latestById.set(id, entry);
    }
  } else {
    result.index = "missing";
    const records = store.readCandidates(maxCandidates, options.requester);
    result.scanned = records.length;
    // Die JSONL traegt je ID mehrere Revisionen (Statuszeilen); nur die juengste zaehlt.
    for (const record of records) {
      if (!record || !record.id) continue;
      const id = String(record.id);
      const prev = latestById.get(id);
      if (!prev || neoRevisionTimeMs(record) >= neoRevisionTimeMs(prev)) latestById.set(id, record);
    }
  }
  result.unique = latestById.size;
  const eligible = [];
  const lazyIds = [];
  for (const [id, record] of latestById) {
    if (excludeIds.has(id)) continue;
    if (!NEO_GLOBAL_SEARCH_STATUSES.has(record.status || "candidate")) continue;
    if (record.stale === true || record.hardDeleted === true) continue;
    eligible.push(record);
    if (fromIndex || record[NEO_LAZY_VECTOR]) lazyIds.push(id);
  }
  result.eligible = eligible.length;
  // 7.20.9: Vektoren aus dem Prozess-Cache (readNeoSearchVectors), gleiche
  // Werte wie readVectorsBatch(typed); die Zaehler gehen nur ins Debug-Log.
  const vectorCache = {};
  const batch = lazyIds.length > 0 ? readNeoSearchVectors(store.paths, readVectorIndex(store.paths), lazyIds, vectorCache) : new Map();
  if (lazyIds.length > 0) result.vectorCache = vectorCache;
  const query = Float64Array.from(queryVector, (value) => Number(value));
  let queryNorm = 0;
  for (let i = 0; i < query.length; i++) queryNorm += query[i] * query[i];
  queryNorm = Math.sqrt(queryNorm);
  // 7.20.9: erst die Vektoren in Kandidatenreihenfolge sammeln, dann alle
  // Skalarprodukte gebuendelt (dotProductsTyped), dann wie bisher filtern.
  // Laenge != Anfrage oder Anfragenorm 0 ergibt wie bisher NaN.
  const loadedVectors = new Array(eligible.length);
  const dotVectors = [];
  for (let r = 0; r < eligible.length; r++) {
    const record = eligible[r];
    const loaded = (fromIndex || record[NEO_LAZY_VECTOR] ? batch.get(String(record.id)) : null) || null;
    loadedVectors[r] = loaded;
    if (loaded && queryNorm !== 0 && loaded.vector.length === query.length) dotVectors.push(loaded.vector);
  }
  const dots = dotProductsTyped(query, dotVectors);
  let nextDot = 0;
  const scored = [];
  for (let r = 0; r < eligible.length; r++) {
    const record = eligible[r];
    const loaded = loadedVectors[r];
    const typedVector = loaded ? loaded.vector : null;
    const inlineVector = typedVector || fromIndex ? null : record.embedding;
    let similarity;
    if (typedVector) {
      similarity = queryNorm === 0 || typedVector.length !== query.length ? NaN : cosineFromDot(dots[nextDot++], queryNorm, loaded.norm);
    } else if (Array.isArray(inlineVector) && inlineVector.length === query.length) {
      similarity = cosineSimilarity(queryVector, inlineVector);
    } else {
      continue;
    }
    result.withVector++;
    if (!Number.isFinite(similarity) || similarity < minSimilarity) continue;
    const timeMs = recordTimeMs(record);
    const ageDays = Number.isFinite(timeMs) ? Math.max(0, (now - timeMs) / 86_400_000) : halfLifeDays * 4;
    const recency = Math.pow(0.5, ageDays / halfLifeDays);
    scored.push({ item: record, similarity, score: similarity * (0.85 + 0.15 * recency), ageDays, typedVector });
  }
  scored.sort((a, b) => b.score - a.score || b.similarity - a.similarity);
  let selected = scored.slice(0, topK);
  if (options.contextWeight && scored.length > topK) {
    let shown = 0;
    let foreignLeft = options.maxForeign ?? Infinity;
    selected = scored.filter(({ item }, position) => {
      if (shown >= topK) return position < topK;
      const context = options.contextWeight(item);
      const showable = Boolean(context) && (!context.foreign || foreignLeft-- > 0);
      if (showable) shown++;
      return showable || position < topK;
    });
  }
  result.hits = selected.map((hit) => {
    // Treffer sind Kopien: Index-Eintraege leben im Prozess-Cache und duerfen
    // weder den Vektor (24 KB je ID) noch Lane-Mutationen behalten. Nur
    // Treffer bekommen den Vektor als plain Array, damit das Lane-Scoring ihn
    // wiederverwendet.
    const item = hit.typedVector ? { ...hit.item, embedding: float32ToArray(hit.typedVector) } : { ...hit.item, embedding: hit.item.embedding };
    return { item, similarity: hit.similarity, score: hit.score, ageDays: hit.ageDays };
  });
  result.ms = Date.now() - started;
  return result;
}

/**
 * Entfernt aus den Recall-Lanes die Treffer (optional nur bestimmte IDs), deren
 * Text einem der uebergebenen Texte zu aehnlich ist — z. B. LanceDB-
 * Erinnerungen, die im selben Prompt schon stehen.
 * @returns {{lanes: object, dropped: number}}
 */
export function dedupeNeoLanesAgainstTexts(lanes, texts, options = {}) {
  const isDuplicate = neoTextDuplicateMatcher(texts, options);
  const out = {};
  let dropped = 0;
  for (const [lane, rows] of Object.entries(lanes || {})) {
    out[lane] = [];
    for (const row of rows || []) {
      if (isDuplicate(row?.item)) dropped++; else out[lane].push(row);
    }
  }
  return { lanes: out, dropped };
}

/**
 * Entfernt aus einer Liste von Neo-Einträgen (optional nur bestimmte IDs)
 * die, deren Text einem der übergebenen Texte zu ähnlich ist — dieselbe
 * Regel wie dedupeNeoLanesAgainstTexts, aber vor dem Routing. Der Auto-Recall
 * routet damit nach der Dedupe gegen den LanceDB-Block neu, statt Lücken
 * stehen zu lassen (7.20.10).
 * @param {object[]} items
 * @param {string[]} texts
 * @param {{onlyIds?: Set<string>|string[], threshold?: number, containment?: boolean}} [options]
 *   `containment` (7.21.1): also drop items whose words mostly appear in one text.
 * @returns {{items: object[], dropped: number}}
 */
export function filterNeoItemsAgainstTexts(items, texts, options = {}) {
  const isDuplicate = neoTextDuplicateMatcher(texts, options);
  const kept = [];
  let dropped = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (isDuplicate(item)) dropped++; else kept.push(item);
  }
  return { items: kept, dropped };
}

// Gemeinsame Regel für die Dedupe gegen fremde Texte: Wort-Jaccard des
// sichtbaren Texts (ohne Platzhalterzeilen) gegen jeden Text, ab threshold.
// 7.21.1 (options.containment): auch ein Neo-Eintrag, dessen Wörter zu
// mindestens `threshold` in einem der Texte stehen, gilt als Dublette — ein
// Neo-Auszug ("Reflexion") einer Antwort, die als ganze Erinnerung im Block
// steht, ist kürzer und erreicht den Jaccard-Wert nie. Erst ab
// NEO_CONTAINMENT_MIN_TOKENS Wörtern, sonst stünde jedes Kurzwort in
// irgendeinem langen Text.
const NEO_CONTAINMENT_MIN_TOKENS = 4;

function containmentOf(own, set) {
  let inside = 0;
  for (const token of own) if (set.has(token)) inside++;
  return own.size > 0 ? inside / own.size : 0;
}

function neoTextDuplicateMatcher(texts, options = {}) {
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : 0.8;
  const onlyIds = options.onlyIds instanceof Set ? options.onlyIds : options.onlyIds ? new Set(options.onlyIds) : null;
  const containment = options.containment === true;
  const tokenSets = (Array.isArray(texts) ? texts : []).map((text) => tokenizeForScore(String(text || ""))).filter((set) => set.size > 0);
  return (item) => {
    if (tokenSets.length === 0) return false;
    const id = item?.id ? String(item.id) : "";
    if (onlyIds && !onlyIds.has(id)) return false;
    const own = tokenizeForScore(stripNeoHiddenPlaceholders(item?.statement || item?.content || ""));
    if (own.size === 0) return false;
    return tokenSets.some((set) => jaccard(own, set) >= threshold
      || (containment && own.size >= NEO_CONTAINMENT_MIN_TOKENS && containmentOf(own, set) >= threshold));
  };
}


// ---------------------------------------------------------------------------
// 7.12.28: Kandidaten-Metadatenindex `candidate-index.jsonl`.
//
// Die globale Suche (7.12.27) parste je Recall die komplette Kandidaten-JSONL
// (bernhardine: 5000 Zeilen, 10 MB, ~0,3 s auf dem Main-Thread) und sah nur,
// was der 5000-Zeilen-Cap noch enthielt — ein rollierendes Fenster von rund
// 2500 eindeutigen Kandidaten. Der Index haelt je Kandidat eine schlanke
// Projektion (Statement, Status, Sichtbarkeit, Herkunft, Zeiten; kein
// normalizedStatement, keine Turn-Listen, kein Vektor), wird bei jedem
// Kandidaten-Append mitgeschrieben (append-only, kein Zeilen-Cap) und beim
// Lesen inkrementell nachgeladen: Prozess-Cache je Datei mit (ino, size,
// mtime); waechst die Datei unter gleicher Inode, wird nur der neue Tail
// geparst. Ein Rewrite (Kompaktierung, neue Inode) oder eine geschrumpfte
// Datei loest einen Vollparse aus. Die Kompaktierung (consolidate-daily,
// pruneAll, oder wenn die Datei doppelt so viele Zeilen wie IDs hat) behaelt
// die juengste Revision je ID, nur suchbare Status, kein injizierter Kontext,
// hoechstens NEO_CANDIDATE_INDEX_MAX_ENTRIES nach Revisionszeit.
// Die Vektoren liegen weiter im Sidecar; liveVectorIds nimmt die Index-IDs
// mit, damit die Kompaktierung des Sidecars den Horizont nicht kuerzt.
// ---------------------------------------------------------------------------
const CANDIDATE_INDEX_FILE = "candidate-index.jsonl";
const NEO_CANDIDATE_INDEX_MAX_ENTRIES = Math.max(1000, Number(process.env.PLUR1BUS_NEO_CANDIDATE_INDEX_MAX) || 20000);
// Kompaktieren, sobald die Datei so viele ueberholte Zeilen traegt.
const NEO_CANDIDATE_INDEX_COMPACT_SLACK = 1000;
// Self-Heal je Append: so viele juengste Journalzeilen gegen den Index pruefen
// (faengt Zeilen, die ein aelterer Plugin-Stand ohne Index geschrieben hat).
const NEO_CANDIDATE_INDEX_HEAL_TAIL = 50;
const CANDIDATE_INDEX_FIELDS = Object.freeze([
  "id", "workspaceKey", "agentId", "statement", "category", "status", "stale", "hardDeleted",
  "confidence", "salience", "recency", "createdAt", "updatedAt", "startTime", "epistemicStatus",
  "visibility", "ownerId", "ownerUserId", "sourceTurnIds", "embeddingDims", "emotionalDominant",
  // 7.21.5: Vertraulichkeit (7.21.2) auch für globale Treffer; ohne sie galt
  // jeder globale Treffer in applyContextWeightingToNeoLanes als unklassifiziert.
  "sensitivity", "sensitivitySource",
]);
// sessionKey (7.20.10): routeNeoRecall lässt Einträge des laufenden Gesprächs
// auch bei globalen Treffern aus.
const CANDIDATE_INDEX_ORIGIN_FIELDS = Object.freeze(["kind", "role", "trustLevel", "ownerId", "scope", "sessionKey", "addressedToAgent"]);
// path -> { ino, size (konsumierte Bytes), mtimeMs, entries: Map<id, entry>, lines }
const candidateIndexCache = new Map();

/**
 * Schlanke Projektion eines Kandidaten fuer den Index. Enthaelt alles, was
 * ACL (isNeoRecordAccessible), Lane-Scoring (scoreNeoRecallItem), Rendering
 * (formatNeoRecallContext/renderPromptMemoryAttrs) und Dedupe lesen.
 * @param {object} record
 * @returns {object|null}
 */
export function candidateIndexEntry(record) {
  if (!record || typeof record !== "object" || record.__parseError || !record.id) return null;
  const entry = {};
  for (const key of CANDIDATE_INDEX_FIELDS) if (record[key] !== undefined) entry[key] = record[key];
  entry.id = String(record.id);
  if (typeof entry.statement !== "string") entry.statement = String(record.statement ?? record.content ?? record.text ?? "");
  if (record.origin && typeof record.origin === "object") {
    const origin = {};
    for (const key of CANDIDATE_INDEX_ORIGIN_FIELDS) if (record.origin[key] !== undefined) origin[key] = record.origin[key];
    entry.origin = origin;
  }
  return entry;
}

function upsertCandidateIndexEntries(entries, records) {
  for (const record of records) {
    if (!record || typeof record !== "object" || record.__parseError || !record.id) continue;
    const id = String(record.id);
    const prev = entries.get(id);
    if (!prev || neoRevisionTimeMs(record) >= neoRevisionTimeMs(prev)) entries.set(id, record);
  }
}

function parseCandidateIndexText(text, entries) {
  let lines = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    lines++;
    let record = null;
    try { record = JSON.parse(line); } catch (_) { continue; }
    upsertCandidateIndexEntries(entries, [record]);
  }
  return lines;
}

/**
 * Liest den Index lockfrei mit Prozess-Cache und inkrementellem Tail-Read.
 * @param {object} paths
 * @returns {{entries: Map<string, object>, lines: number, mode: "missing"|"cached"|"tail"|"full", parsedLines: number, exists: boolean}}
 */
export function readCandidateIndex(paths) {
  const path = paths.candidateIndex;
  let stat;
  try { stat = statSync(path); } catch (_) {
    candidateIndexCache.delete(path);
    return { entries: new Map(), lines: 0, mode: "missing", parsedLines: 0, exists: false };
  }
  const cached = candidateIndexCache.get(path);
  if (cached && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return { entries: cached.entries, lines: cached.lines, mode: "cached", parsedLines: 0, exists: true };
  }
  const incremental = Boolean(cached && cached.ino === stat.ino && stat.size > cached.size);
  const entries = incremental ? cached.entries : new Map();
  let lines = incremental ? cached.lines : 0;
  let consumed = incremental ? cached.size : 0;
  let parsedLines = 0;
  const fd = openSync(path, "r");
  try {
    const length = stat.size - consumed;
    if (length > 0) {
      const buf = Buffer.alloc(length);
      const bytes = readSync(fd, buf, 0, length, consumed);
      // appendFileSync ist gegenueber einem Leser im anderen Thread nicht
      // atomar: nur bis zum letzten vollstaendigen Zeilenende konsumieren.
      const end = bytes > 0 ? buf.lastIndexOf(0x0a, bytes - 1) : -1;
      if (end >= 0) {
        parsedLines = parseCandidateIndexText(buf.toString("utf8", 0, end + 1), entries);
        lines += parsedLines;
        consumed += end + 1;
      }
    }
  } finally {
    closeSync(fd);
  }
  candidateIndexCache.set(path, { ino: stat.ino, size: consumed, mtimeMs: consumed === stat.size ? stat.mtimeMs : -1, entries, lines });
  return { entries, lines, mode: incremental ? "tail" : "full", parsedLines, exists: true };
}

function appendCandidateIndex(paths, records) {
  const entries = (Array.isArray(records) ? records : [records]).map(candidateIndexEntry).filter(Boolean);
  if (entries.length === 0) return 0;
  mkdirSync(dirname(paths.candidateIndex), { recursive: true });
  appendJsonlLines(paths.candidateIndex, entries);
  return entries.length;
}

function candidateIndexKeeps(entry) {
  if (!entry || !entry.id) return false;
  if (!NEO_GLOBAL_SEARCH_STATUSES.has(entry.status || "candidate")) return false;
  if (entry.hardDeleted === true) return false;
  if (isInjectedContextText(entry.statement || "")) return false;
  return true;
}

function finalizeCandidateIndexEntries(latest, maxEntries) {
  const stats = { unique: latest.size, removedStatus: 0, removedInjected: 0, removedCap: 0 };
  const kept = [];
  for (const record of latest.values()) {
    const entry = candidateIndexEntry(record);
    if (!entry) continue;
    if (!NEO_GLOBAL_SEARCH_STATUSES.has(entry.status || "candidate") || entry.hardDeleted === true) { stats.removedStatus++; continue; }
    if (isInjectedContextText(entry.statement || "")) { stats.removedInjected++; continue; }
    kept.push(entry);
  }
  kept.sort((a, b) => neoRevisionTimeMs(a) - neoRevisionTimeMs(b));
  const limit = Math.max(1, Number(maxEntries) || NEO_CANDIDATE_INDEX_MAX_ENTRIES);
  const capped = kept.length > limit ? kept.slice(-limit) : kept;
  stats.removedCap = kept.length - capped.length;
  return { entries: capped, stats };
}

/**
 * Rebuilds the index: the newest revision per id from the candidate journal
 * (and a safe legacy journal) and from the index in place. The retention
 * archives journal lines whose candidates live on only in the index, and the
 * vector compaction keeps just the ids named there. Must run under the write
 * lock. `sourceRecords` counts journal lines, `indexOnly` the kept entries
 * without one, `corruptIndexLines` the unreadable lines left out.
 * @param {object} paths
 * @param {{legacyCandidatesPath?: string, dryRun?: boolean, maxEntries?: number}} [options]
 */
export function buildCandidateIndex(paths, options = {}) {
  const latest = new Map();
  const journalIds = new Set();
  let sourceRecords = 0;
  const legacy = options.legacyCandidatesPath && options.legacyCandidatesPath !== paths.candidates ? readJsonlAll(options.legacyCandidatesPath) : [];
  const indexed = readJsonlAll(paths.candidateIndex);
  const journal = readJsonlAll(paths.candidates);
  // Of two revisions with the same time the last one wins, so the journal goes last.
  for (const records of [legacy, indexed, journal]) upsertCandidateIndexEntries(latest, records);
  for (const records of [legacy, journal]) {
    sourceRecords += records.length;
    for (const record of records) if (record?.id) journalIds.add(String(record.id));
  }
  const { entries, stats } = finalizeCandidateIndexEntries(latest, options.maxEntries);
  const indexOnly = entries.filter((entry) => !journalIds.has(entry.id)).length;
  const corruptIndexLines = indexed.filter((record) => record?.__parseError).length;
  if (options.dryRun !== true) {
    writeJsonlAtomic(paths.candidateIndex, entries);
    candidateIndexCache.delete(paths.candidateIndex);
  }
  return { built: true, dryRun: options.dryRun === true, sourceRecords, entries: entries.length, indexOnly, corruptIndexLines, ...stats };
}

/**
 * Legt den Index an, falls er fehlt und ein Journal existiert.
 * Muss unter dem Write-Lock laufen.
 */
export function ensureCandidateIndex(paths, options = {}) {
  if (existsSync(paths.candidateIndex)) return { built: false, reason: "exists" };
  const hasJournal = existsSync(paths.candidates) || (options.legacyCandidatesPath && existsSync(options.legacyCandidatesPath));
  if (!hasJournal) return { built: false, reason: "no_journal" };
  return buildCandidateIndex(paths, options);
}

/**
 * Kompaktiert den Index auf die juengste Revision je ID (suchbare Status,
 * kein injizierter Kontext, Cap nach Revisionszeit). Muss unter dem
 * Write-Lock laufen.
 */
export function compactCandidateIndex(paths, options = {}) {
  const dryRun = options.dryRun === true;
  if (!existsSync(paths.candidateIndex)) return { exists: false, before: 0, after: 0, rewritten: false };
  const records = readJsonlAll(paths.candidateIndex);
  const latest = new Map();
  upsertCandidateIndexEntries(latest, records);
  const { entries, stats } = finalizeCandidateIndexEntries(latest, options.maxEntries);
  const report = { exists: true, dryRun, before: records.length, after: entries.length, ...stats, rewritten: false };
  const removed = stats.removedStatus + stats.removedInjected + stats.removedCap;
  if (dryRun || (records.length === entries.length && removed === 0)) return report;
  writeJsonlAtomic(paths.candidateIndex, entries);
  candidateIndexCache.delete(paths.candidateIndex);
  report.rewritten = true;
  return report;
}

function candidateIndexStats(paths) {
  const index = readCandidateIndex(paths);
  let bytes = 0;
  try { bytes = statSync(paths.candidateIndex).size; } catch (_) { bytes = 0; }
  return { exists: index.exists, lines: index.lines, entries: index.entries.size, bytes };
}

// Nach einem Kandidaten-Append (unter dem Write-Lock): neue Zeilen in den
// Index, Journal-Tail gegen den Index pruefen, bei Bedarf kompaktieren.
function maintainCandidateIndexAfterAppend(paths, appended) {
  try {
    appendCandidateIndex(paths, appended);
    const index = readCandidateIndex(paths);
    if (!index.exists) return;
    const missing = [];
    for (const record of readJsonlTail(paths.candidates, NEO_CANDIDATE_INDEX_HEAL_TAIL)) {
      if (!record?.id) continue;
      const prev = index.entries.get(String(record.id));
      if (!prev || neoRevisionTimeMs(record) > neoRevisionTimeMs(prev)) missing.push(record);
    }
    if (missing.length > 0) appendCandidateIndex(paths, missing);
    if (index.lines > 2 * index.entries.size + NEO_CANDIDATE_INDEX_COMPACT_SLACK) compactCandidateIndex(paths);
  } catch (error) {
    safeWarn(console, "neo-arch.candidateIndex", error, { file: CANDIDATE_INDEX_FILE });
  }
}

/**
 * Index eines Workspace-Verzeichnisses anlegen/neu bauen (Deploy-Skript).
 * @param {string} workspaceDir
 * @param {{dryRun?: boolean, rebuild?: boolean, maxEntries?: number}} [options]
 */
export function buildNeoCandidateIndexForDir(workspaceDir, options = {}) {
  const paths = neoStorePathsForDir(workspaceDir);
  const dryRun = options.dryRun === true;
  const run = () => {
    if (!existsSync(paths.candidates)) return { workspaceDir, built: false, reason: "no_journal", dryRun };
    if (existsSync(paths.candidateIndex) && options.rebuild !== true) {
      return { workspaceDir, built: false, reason: "exists", dryRun, ...candidateIndexStats(paths) };
    }
    return { workspaceDir, ...buildCandidateIndex(paths, { dryRun, maxEntries: options.maxEntries }) };
  };
  return dryRun ? run() : workspaceWriteLock(paths, run, { timeoutMs: NEO_LOCK_LONG_ACQUIRE_MS });
}

function liveVectorIds(paths) {
  const ids = new Set();
  for (const path of [paths.candidates, paths.behavior, paths.turns]) {
    for (const record of readJsonlAll(path)) {
      if (record && !record.__parseError && record.id) ids.add(String(record.id));
    }
  }
  // 7.12.28: Kandidaten jenseits des Journal-Fensters leben im Metadatenindex
  // weiter; ihre Vektoren muessen die Kompaktierung ueberstehen.
  for (const id of readCandidateIndex(paths).entries.keys()) ids.add(id);
  return ids;
}

/**
 * Neue Generation nur mit lebenden IDs; alte Generationen ausser dem direkten
 * Vorgaenger werden geloescht.
 * @param {object} paths
 * @param {Set<string>} liveIds
 */
function compactVectorSidecar(paths, liveIds) {
  const index = readVectorIndex(paths);
  const ids = Object.keys(index.entries);
  const stats = { before: ids.length, after: 0, orphans: 0, bytesBefore: 0, bytesAfter: 0, generation: vectorGeneration(index.file), rewritten: false };
  if (ids.length === 0) return stats;
  const sourcePath = vectorFilePath(paths, index);
  try { stats.bytesBefore = statSync(sourcePath).size; } catch (_) { stats.bytesBefore = 0; }
  const keep = ids.filter((id) => liveIds.has(id));
  stats.orphans = ids.length - keep.length;
  const liveBytes = keep.reduce((sum, id) => sum + index.entries[id].length, 0);
  stats.after = keep.length;
  stats.bytesAfter = liveBytes;
  // Lohnt sich nur, wenn wirklich etwas verwaist ist (inkl. ueberschriebener
  // Slots, die im Index nicht mehr referenziert sind).
  if (stats.orphans === 0 && liveBytes === stats.bytesBefore) return stats;
  const nextGeneration = stats.generation + 1;
  const nextFile = `vectors.${nextGeneration}.f32`;
  const nextPath = join(paths.workspaceDir, nextFile);
  const nextIndex = { version: VECTOR_INDEX_VERSION, endian: "LE", file: nextFile, entries: {} };
  let sourceFd;
  try { sourceFd = openSync(sourcePath, "r"); } catch (_) { return stats; }
  let targetFd;
  let offset = 0;
  let indexPublished = false;
  try {
    targetFd = openSync(nextPath, "w");
    for (const id of keep) {
      const entry = index.entries[id];
      const buffer = Buffer.alloc(entry.length);
      const bytes = readSync(sourceFd, buffer, 0, entry.length, entry.offset);
      if (bytes !== entry.length) continue;
      let done = 0;
      while (done < buffer.length) done += writeSync(targetFd, buffer, done, buffer.length - done);
      nextIndex.entries[id] = { offset, length: entry.length, dims: entry.dims };
      offset += entry.length;
    }
  } catch (err) {
    try { if (targetFd !== undefined) closeSync(targetFd); } catch (_) { /* ignore */ }
    targetFd = undefined;
    try { unlinkSync(nextPath); } catch (_) { /* best-effort cleanup of partial sidecar */ }
    throw err;
  } finally {
    try { closeSync(sourceFd); } catch (_) { /* ignore */ }
    if (targetFd !== undefined) {
      try { closeSync(targetFd); } catch (_) { /* ignore */ }
    }
  }
  stats.after = Object.keys(nextIndex.entries).length;
  stats.bytesAfter = offset;
  try {
    writeVectorIndex(paths, nextIndex);
    indexPublished = true;
  } finally {
    if (!indexPublished) {
      try { unlinkSync(nextPath); } catch (_) { /* best-effort cleanup of unpublished sidecar */ }
    }
  }
  stats.rewritten = true;
  stats.generation = nextGeneration;
  // Alles ausser aktueller und Vorgaenger-Generation aufraeumen.
  for (const name of readdirSync(paths.workspaceDir)) {
    const generation = /^vectors\.(\d+)\.f32$/.exec(name);
    if (!generation) continue;
    const value = Number(generation[1]);
    if (value >= nextGeneration - 1) continue;
    try { unlinkSync(join(paths.workspaceDir, name)); } catch (_) { /* best-effort */ }
  }
  return stats;
}

function vectorSidecarStats(paths) {
  const index = readVectorIndex(paths);
  let bytes = 0;
  try { bytes = statSync(vectorFilePath(paths, index)).size; } catch (_) { bytes = 0; }
  return { file: index.file, vectors: Object.keys(index.entries).length, bytes, generation: vectorGeneration(index.file) };
}

// ---------------------------------------------------------------------------
// 7.27.0: Re-Embedding of the Neo vector sidecar (lib/reembedding/neo-sidecar.js)
//
// The new vectors are built in a private directory of the target generation
// (same file format, one writer, no workspace lock needed). Adopting them
// swaps the workspace sidecar under the workspace write lock: the vectors are
// copied to a new `vectors.<n>.f32`, the marker names the new space, then the
// index is replaced atomically. The previous index and vector file are kept in
// a backup directory (hard link) for the way back.
// ---------------------------------------------------------------------------
/**
 * Source texts of behavior-card and turn-journal vectors: the same field the embedding drain used
 * (`statement || content`). Read only, newest revision per id; a record without text maps to `text: ""`.
 * @param {object} paths
 * @param {Iterable<string>} ids Wanted ids.
 * @returns {Map<string, {kind: "behavior"|"turn", text: string}>}
 */
function readVectorSourceTexts(paths, ids) {
  const wanted = new Set([...(ids || [])].map(String));
  const out = new Map();
  if (wanted.size === 0) return out;
  for (const [kind, path] of [["behavior", paths.behavior], ["turn", paths.turns]]) {
    for (const record of readJsonlAll(path)) {
      if (!record || record.__parseError || !record.id) continue;
      const id = String(record.id);
      if (!wanted.has(id)) continue;
      const raw = typeof record.statement === "string" && record.statement.trim()
        ? record.statement
        : (typeof record.content === "string" ? record.content : "");
      out.set(id, { kind, text: raw.trim() });
    }
  }
  return out;
}

function privateVectorPaths(dir) {
  return { workspaceDir: dir, vectorIndex: join(dir, "vector-index.json") };
}

/**
 * Ids that have a vector in a (private) sidecar directory.
 * @param {string} dir Directory holding `vector-index.json` and `vectors.<n>.f32`.
 * @returns {Set<string>}
 */
export function readNeoVectorIdsFromDir(dir, hashes = null) {
  const { entries } = readVectorIndexRaw(privateVectorPaths(dir));
  return new Set(Object.keys(entries).filter(id => !hashes || (hashes.has(id) && hashes.get(id) === entries[id].sourceHash)));
}

// Restore and switch must distinguish a real empty index from damaged or
// unreadable data. Recall keeps its tolerant reader.
function readVerifiedVectorIndex(paths, { optional = false } = {}) {
  let raw;
  try { raw = JSON.parse(readFileSync(paths.vectorIndex, "utf8")); }
  catch (error) {
    if (optional && error?.code === "ENOENT") return emptyVectorIndex();
    throw error;
  }
  const index = normalizeVectorIndex(raw);
  if (raw?.version !== VECTOR_INDEX_VERSION || raw.endian !== "LE" || raw.file !== index.file
      || !raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)
      || Object.keys(index.entries).length !== Object.keys(raw.entries).length) {
    throw new Error("invalid Neo vector index");
  }
  // The tolerant reader coerces null offsets and numeric strings. A
  // backup has to contain the exact integer values originally written.
  // An interrupted append can leave later offsets off the 4-byte grid; readers copy
  // every vector into its own buffer, so such an entry is intact.
  for (const entry of Object.values(raw.entries)) {
    if (!Number.isSafeInteger(entry.offset)
        || !Number.isSafeInteger(entry.length) || !Number.isSafeInteger(entry.dims)) {
      throw new Error("invalid Neo vector index entry");
    }
  }
  return index;
}

/**
 * Append vectors to a private sidecar directory (single writer, no lock).
 * @param {string} dir Target directory (created when missing).
 * @param {Array<{id: string, vector: ArrayLike<number>}>} entries
 * @returns {number} written vectors
 */
export function appendNeoVectorsToDir(dir, entries) {
  return appendVectorsToSidecar(privateVectorPaths(dir), entries);
}

function linkOrCopy(source, target) {
  if (existsSync(target)) return;
  try { linkSync(source, target); } catch (_) { copyFileSync(source, target); }
}

function adoptVectorSidecar(paths, { sourceDir, backupDir, space, generation = null, now = Date.now(), hashes = null } = {}) {
  if (!sourceDir || !backupDir || typeof space !== "string" || !space) throw new Error("adoptVectorSidecar needs sourceDir, backupDir and space");
  const marker = readNeoVectorSpaceMarker(paths.workspaceDir);
  if (marker && marker.space === space && marker.generation === generation) return { adopted: false, reason: "already_adopted", vectors: 0 };
  const sourceIndex = readVerifiedVectorIndex(privateVectorPaths(sourceDir), { optional: true });
  const ids = hashes ? [...hashes.keys()] : Object.keys(sourceIndex.entries);
  // Only current source revisions may be published. Private source hashes
  // are for resuming the job and are not part of the live index.
  const entries = Object.fromEntries(ids.map(id => {
    const entry = sourceIndex.entries[id];
    if (!entry || (hashes && hashes.get(id) !== entry.sourceHash)) throw new Error("incomplete Neo vector sidecar");
    return [id, { offset: entry.offset, length: entry.length, dims: entry.dims }];
  }));
  if (ids.length === 0) return { adopted: false, reason: "empty_sidecar", vectors: 0 };
  const sourceFile = join(sourceDir, sourceIndex.file);
  if (!existsSync(sourceFile)) throw new Error("neo vector sidecar file is missing");
  const current = readVerifiedVectorIndex(paths);
  mkdirSync(backupDir, { recursive: true });
  writeJsonAtomic(join(backupDir, "vector-index.json"), current);
  const currentFile = vectorFilePath(paths, current);
  const hasCurrentFile = existsSync(currentFile);
  if (hasCurrentFile) linkOrCopy(currentFile, join(backupDir, current.file));
  writeJsonAtomic(join(backupDir, "backup.json"), {
    previousSpace: marker?.space ?? null,
    previousGeneration: marker?.generation ?? null,
    previousFile: current.file,
    previousVectors: Object.keys(current.entries).length,
    previousBytes: hasCurrentFile ? statSync(currentFile).size : 0,
    at: now,
  });
  let highest = vectorGeneration(current.file);
  for (const name of readdirSync(paths.workspaceDir)) highest = Math.max(highest, vectorGeneration(name));
  const nextFile = `vectors.${highest + 1}.f32`;
  const nextPath = join(paths.workspaceDir, nextFile);
  // No index names the file before the last step, and a retry takes the next number.
  removeTmpOnErrorSync(nextPath, () => {
    copyFileSync(sourceFile, nextPath);
    // Marker first: while it differs from the registered space the sidecar reads as empty.
    writeNeoVectorSpaceMarker(paths.workspaceDir, { space, generation, at: now });
    writeVectorIndex(paths, { version: VECTOR_INDEX_VERSION, endian: "LE", file: nextFile, entries });
  });
  return { adopted: true, vectors: ids.length, file: nextFile };
}

/** Undo an adoption. With `space` and `generation`, a sidecar that was never adopted into that target is left alone. */
function restoreVectorSidecar(paths, { backupDir, space = null, generation = null } = {}) {
  if (!backupDir) throw new Error("restoreVectorSidecar needs backupDir");
  if (space) {
    // The adoption writes the marker before the live index. Without the target's marker the live sidecar is
    // untouched, and a backup of an earlier attempt would be older than it. An unreadable marker proves nothing.
    const marker = readNeoVectorSpaceMarker(paths.workspaceDir);
    const adopted = marker
      ? marker.space === space && (marker.generation ?? null) === generation
      : existsSync(neoVectorSpaceMarkerPath(paths.workspaceDir));
    if (!adopted) return { restored: false, reason: "not_adopted" };
  }
  const meta = readJson(join(backupDir, "backup.json"), null);
  if (!meta) return { restored: false, reason: "no_backup" };
  const previous = readVerifiedVectorIndex(privateVectorPaths(backupDir));
  if (previous.file !== meta.previousFile
      || (meta.previousVectors !== undefined && Object.keys(previous.entries).length !== meta.previousVectors)) {
    throw new Error("Neo backup does not match the saved index");
  }
  const previousPath = join(paths.workspaceDir, previous.file);
  // The file size at the adoption decides: an index that already pointed past its file comes back as it was.
  const previousEntries = Object.values(previous.entries);
  const requiredBytes = previousEntries.length === 0 ? 0
    : meta.previousBytes ?? previousEntries.reduce((end, entry) => Math.max(end, entry.offset + entry.length), 0);
  if (requiredBytes > 0 && !existsSync(previousPath)) {
    const saved = join(backupDir, previous.file);
    if (!existsSync(saved)) return { restored: false, reason: "vector_file_missing" };
    copyFileSync(saved, previousPath);
  }
  if (requiredBytes > 0 && statSync(previousPath).size < requiredBytes) {
    return { restored: false, reason: "vector_file_truncated" };
  }
  writeVectorIndex(paths, previous);
  if (meta.previousSpace) writeNeoVectorSpaceMarker(paths.workspaceDir, { space: meta.previousSpace, generation: meta.previousGeneration ?? null, at: Date.now() });
  else removeNeoVectorSpaceMarker(paths.workspaceDir);
  return { restored: true, vectors: Object.keys(previous.entries).length };
}

/** Mark an unstamped sidecar as belonging to `space` (idempotent; an existing marker stays). */
function markVectorSpaceIfAbsent(paths, { space, reason = "skipped", now = Date.now() } = {}) {
  if (typeof space !== "string" || !space) throw new Error("markVectorSpace needs a space id");
  if (readNeoVectorSpaceMarker(paths.workspaceDir)) return { marked: false };
  writeNeoVectorSpaceMarker(paths.workspaceDir, { space, generation: null, reason, at: now });
  return { marked: true };
}

function neoStorePathsForDir(workspaceDir) {
  return {
    workspaceDir,
    turns: join(workspaceDir, "turn-journal.jsonl"),
    candidates: join(workspaceDir, "memory-candidates.jsonl"),
    behavior: join(workspaceDir, "behavior-cards.jsonl"),
    vectorIndex: join(workspaceDir, "vector-index.json"),
    // 7.12.28: Metadatenindex der Kandidaten (juengste Revision je ID, ohne
    // Vektor) fuer die globale Suche; unabhaengig vom 5000-Zeilen-Cap.
    candidateIndex: join(workspaceDir, CANDIDATE_INDEX_FILE),
  };
}

/**
 * Einmalige Migration: Inline-Vektoren aus Journal, Kandidaten und Karten ins
 * Sidecar (letzte Zeile je ID gewinnt), bitgenau zurueckgelesen, danach die
 * JSONL ohne `embedding` atomar neu geschrieben. Laeuft unter dem Write-Lock.
 * @param {string} workspaceDir  Workspace-Verzeichnis (…/_neo/workspaces/<name>)
 * @param {{dryRun?: boolean}} [options]
 */
export function migrateInlineVectorsToSidecar(workspaceDir, options = {}) {
  const paths = neoStorePathsForDir(workspaceDir);
  const dryRun = options.dryRun === true;
  const report = { workspaceDir, dryRun, files: {}, vectorsWritten: 0, verified: 0, mismatches: 0 };
  const run = () => {
    const latest = new Map();
    const perFile = [];
    for (const [name, path] of [["turns", paths.turns], ["candidates", paths.candidates], ["behavior", paths.behavior]]) {
      const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
      let inline = 0;
      const stripped = [];
      for (const line of lines) {
        let record;
        try { record = JSON.parse(line); } catch (_) { stripped.push(line); continue; }
        if (record && Array.isArray(record.embedding) && record.embedding.length > 0 && record.id) {
          if (!validEmbedding(record.embedding)) throw new Error("Invalid inline vector in " + name);
          latest.set(String(record.id), record.embedding);
          inline++;
          const { embedding: _vector, ...rest } = record;
          rest.embeddingDims = record.embedding.length;
          rest.embeddingStore = "sidecar";
          stripped.push(JSON.stringify(rest));
        } else {
          stripped.push(line);
        }
      }
      perFile.push({ path, inline, stripped });
      report.files[name] = {
        lines: lines.length,
        inlineVectors: inline,
        bytesBefore: lines.reduce((sum, line) => sum + line.length + 1, 0),
        bytesAfter: stripped.reduce((sum, line) => sum + line.length + 1, 0),
      };
    }
    if (dryRun) { report.vectorsWritten = latest.size; return; }
    const entries = [...latest.entries()].map(([id, vector]) => ({ id, vector }));
    report.vectorsWritten = appendVectorsToSidecar(paths, entries);
    const index = readVectorIndex(paths);
    for (const { id, vector } of entries) {
      const back = readVectorFromSidecar(paths, index, id);
      const same = Array.isArray(back) && back.length === vector.length && back.every((value, i) => value === Number(vector[i]));
      if (same) report.verified++; else report.mismatches++;
    }
    if (report.mismatches > 0) throw new Error(`vector sidecar verification failed: ${report.mismatches} mismatches in ${workspaceDir}`);
    for (const { path, stripped, inline } of perFile) {
      if (inline === 0) continue;
      replaceFileSync(path, stripped.length ? stripped.join("\n") + "\n" : "");
    }
  };
  workspaceWriteLock(paths, run, { timeoutMs: NEO_LOCK_LONG_ACQUIRE_MS });
  return report;
}

function targetPathForEmbedding(paths, targetType) {
  if (targetType === "memory") return paths.candidates;
  if (targetType === "behavior") return paths.behavior;
  if (targetType === "turn") return paths.turns;
  return "";
}

function newestRevisionById(records) {
  const byId = new Map();
  for (const record of records) if (record && !record.__parseError && record.id) byId.set(record.id, record);
  return byId;
}

// 7.21.4: Read on first use. Before, every drain parsed the whole candidate,
// behavior and turn journals (main/bernhardine 17-22 MB each), about a second
// on the main thread even with nothing to embed.
function lazyEmbeddingTarget(path) {
  let byId = null;
  let identity = null;
  let complete = false;
  const load = (records) => {
    identity = journalIdentity(path);
    byId = newestRevisionById(records());
  };
  const loadAll = () => {
    load(() => readJsonlAll(path));
    complete = true;
  };
  return {
    path,
    /** Newest revision of a record. What a turn just added is at the end, so the rest is read only for older ids. */
    get(id) {
      if (byId === null) load(() => readJsonlTail(path, 500));
      if (!byId.has(id) && !complete) loadAll();
      return byId.get(id);
    },
    /** Newest revisions now, reading only what was appended since the first use. */
    refresh() {
      const now = journalIdentity(path);
      if (byId !== null && journalOnlyGrew(identity, now)) {
        const { records, nextOffset } = readJsonlRange(path, identity.size, now.size);
        if (nextOffset === now.size && !records.some(record => record?.__parseError)) {
          for (const record of records) if (record?.id) byId.set(record.id, record);
          identity = now;
          return byId;
        }
      }
      loadAll();
      return byId;
    },
    updates: [],
  };
}

function createEmbeddingTargetState(paths) {
  return {
    memory: lazyEmbeddingTarget(paths.candidates),
    behavior: lazyEmbeddingTarget(paths.behavior),
    turn: lazyEmbeddingTarget(paths.turns),
  };
}

function validEmbedding(vector, dimensions) {
  if (!Array.isArray(vector) || vector.length === 0) return false;
  if (Number.isFinite(dimensions) && vector.length !== dimensions) return false;
  return vector.every(value => Number.isFinite(value));
}

const embeddingTargetText = target => target.statement || target.content || "";

async function embedQueueTarget(paths, queueItem, targetState, options = {}) {
  const targetPath = targetPathForEmbedding(paths, queueItem.targetType);
  if (!targetPath || !queueItem.targetId) return { ok: false, reason: "unsupported_target" };

  const state = targetState[queueItem.targetType];
  const target = state.get(queueItem.targetId);
  if (!target) return { ok: false, reason: "missing_target" };
  if (typeof options.embedder !== "function") return { ok: false, reason: "embedder_unavailable", deferred: true };
  let embedding;
  try {
    embedding = await options.embedder(embeddingTargetText(target), target);
  } catch (error) {
    return { ok: false, reason: `embedder_failed:${error?.message || String(error)}`, deferred: true };
  }
  if (!validEmbedding(embedding, options.dimensions)) return { ok: false, reason: "invalid_embedding", deferred: true };
  state.updates.push({ queueItem, text: embeddingTargetText(target), vector: embedding });
  return { ok: true };
}

/**
 * Write the embedded targets under the caller's workspace lock. The embedder
 * ran without the lock, so the embedding fields go onto the newest revision:
 * writing back the snapshot would undo a status change made in the meantime.
 *
 * @returns {Map<object, string>} queue items not written, with the reason
 */
function flushEmbeddingTargetUpdates(targetState, paths, nowIsoStr) {
  const rejected = new Map();
  const vectors = [];
  const writes = [];
  for (const state of Object.values(targetState)) {
    if (state.updates.length === 0) continue;
    const latest = state.refresh();
    const rows = [];
    for (const { queueItem, text, vector } of state.updates) {
      const target = latest.get(queueItem.targetId);
      if (!target || target.embeddingStatus === "tombstoned") {
        rejected.set(queueItem, target ? "target_tombstoned" : "missing_target");
        continue;
      }
      if (embeddingTargetText(target) !== text) {
        rejected.set(queueItem, "target_changed");
        continue;
      }
      // 7.12.26: Der Vektor geht ins Sidecar, die JSONL-Zeile traegt nur noch
      // Status und Dimension. Ein Inline-Vektor aus alten Zeilen wird dabei
      // abgestreift, damit er nicht bei jeder Statusaenderung mitkopiert wird.
      const { embedding: _inlineVector, ...targetWithoutVector } = target;
      vectors.push({ id: target.id, vector });
      rows.push({
        ...targetWithoutVector,
        embeddingStatus: target.embeddingStatus === "excluded" ? "excluded" : "fresh",
        embeddingDims: vector.length,
        embeddingStore: "sidecar",
        embeddingImpact: inferEmbeddingImpact(queueItem),
        embeddingUpdatedAt: nowIsoStr,
      });
    }
    writes.push({ path: state.path, rows });
  }
  // Erst die Vektoren (Datei, dann Index), dann die Zeilen: ein Leser, der die
  // neue Zeile sieht, findet den Vektor bereits im Index.
  if (vectors.length > 0) appendVectorsToSidecar(paths, vectors);
  for (const { path, rows } of writes) {
    if (rows.length > 0) appendJsonl(path, rows);
  }
  return rejected;
}

function embeddingQueueItemMatches(item, options = {}) {
  if (!item || item.__parseError) return false;
  if (item.status && item.status !== "pending" && !(item.status === "deferred" && typeof options.embedder === "function")) return false;
  const requestedImpact = options.impact ? String(options.impact).toLowerCase() : "low";
  if (requestedImpact !== "all" && inferEmbeddingImpact(item) !== requestedImpact) return false;
  return true;
}

function embeddingQueueStateKey(item) {
  if (!item || item.__parseError) return "";
  if (item.id) return String(item.id);
  if (!item.targetId || !item.targetType) return "";
  return stableId("embq", item.targetType, item.targetId, inferEmbeddingImpact(item));
}

function latestEmbeddingQueueEntries(queue = [], onParseError = () => {}) {
  const byKey = new Map();
  queue.forEach((item, index) => {
    if (item?.__parseError) {
      onParseError(item);
      return;
    }
    const key = embeddingQueueStateKey(item);
    if (!key) return;
    byKey.set(key, { key, item, index });
  });
  return [...byKey.values()].sort((a, b) => a.index - b.index);
}

// 7.21.4: Queue state after the last complete drain, per queue path (this
// process only). A drain that finds the file unchanged does nothing; one that
// finds only appended lines reads just those, plus the entries still open.
const embeddingDrainCheckpoints = new Map();
/** 7.21.4: An entry that failed at the embedder ("deferred") is retried after this time at the earliest; the wait doubles with every failure. */
export const EMBEDDING_DEFERRED_RETRY_MS = 10 * 60_000;
const EMBEDDING_DEFERRED_RETRY_MAX_MS = 2 * 3_600_000;

/**
 * Whether an open entry may be tried now. An outage delays an entry by two hours at most and loses nothing; an entry that always
 * fails costs twelve requests and queue lines a day.
 */
function embeddingRetryDue(item, nowMs) {
  if (item.status !== "deferred" || item.reason === "embedder_unavailable") return true;
  const waited = nowMs - Date.parse(item.processedAt);
  const delay = Math.min(EMBEDDING_DEFERRED_RETRY_MAX_MS, EMBEDDING_DEFERRED_RETRY_MS * 2 ** (Math.max(1, Number(item.attempts) || 1) - 1));
  return !(waited >= 0 && waited < delay);
}

function embeddingQueueItemOpen(item) {
  return Boolean(item) && !item.__parseError && (!item.status || item.status === "pending" || item.status === "deferred");
}

/** Test hook: forget every drain checkpoint. */
export function resetEmbeddingDrainCheckpoints() {
  embeddingDrainCheckpoints.clear();
}

async function drainEmbeddingQueueFile(paths, options = {}) {
  const nowIsoStr = (options.now ? new Date(options.now) : new Date()).toISOString();
  const maxItems = Math.max(1, Number(options.maxItems || 100));
  // Der Drain war bisher ausschliesslich mengenbegrenzt. Laeuft er im
  // Zeitbudget eines Aufrufers (auto-capture teilt sich 60s mit ihm), verbraucht
  // er es bei vollem maxItems komplett und haengert die eigentliche Arbeit aus.
  // deadlineMs/signal geben dem Aufrufer die Kontrolle zurueck; der Flush unten
  // schreibt den bis dahin erreichten Fortschritt regulaer weg.
  const deadlineMs = Number(options.deadlineMs);
  const deadlineAt = Number.isFinite(deadlineMs) && deadlineMs > 0 ? Date.now() + deadlineMs : null;
  let stoppedEarly = false;
  const nowMs = options.now ? new Date(options.now).getTime() : Date.now();
  // 7.27.0: while the sidecar belongs to another embedding space than the running engine (between the
  // space marker and the engine replacement of a re-embedding switch) the drain does nothing: its vectors
  // could not be written, and the queue entries must stay open. Never true without a migration.
  const spaceHeld = () => Boolean(paths.workspaceDir) && neoVectorSpaceMismatch(paths.workspaceDir);
  if (spaceHeld()) {
    embeddingDrainCheckpoints.delete(paths.embeddings);
    return { processed: 0, pending: 0, skipped: 0, deferred: 0, parseErrors: 0, stoppedEarly: false, vectorSpaceHold: true, queuePath: paths.embeddings };
  }
  const identity = journalIdentity(paths.embeddings);
  const checkpoint = embeddingDrainCheckpoints.get(paths.embeddings);
  let queue;
  // Entries whose wait is not over. A full read (new process, rewritten file) tries every open entry once.
  let waiting = new Set();
  if (checkpoint && identity && journalOnlyGrew(checkpoint.identity, identity)) {
    const grew = identity.size > checkpoint.identity.size;
    waiting = new Set(checkpoint.open.filter(item => !embeddingRetryDue(item, nowMs)));
    if (!grew && !checkpoint.open.some(item => !waiting.has(item) && embeddingQueueItemMatches(item, options))) {
      return { processed: 0, pending: checkpoint.open.filter(item => item.status === "pending").length, skipped: 0, deferred: 0, parseErrors: 0, stoppedEarly: false, unchanged: true, queuePath: paths.embeddings };
    }
    // Open entries first: an appended line for the same key supersedes them.
    queue = [...checkpoint.open, ...(grew ? readJsonlRange(paths.embeddings, checkpoint.identity.size, identity.size).records : [])];
  } else {
    queue = readJsonlAll(paths.embeddings);
  }
  const targetState = createEmbeddingTargetState(paths);
  let processed = 0;
  let missingTargets = 0;
  let deferred = 0;
  let parseErrors = 0;
  const latestEntries = latestEmbeddingQueueEntries(queue, () => { parseErrors++; });
  const latestByKey = new Map(latestEntries.map(entry => [entry.key, entry.item]));
  const queueUpdates = [];
  const embedded = [];
  let spaceHeldAtFlush = false;

  for (const { key, item } of latestEntries) {
    if (processed >= maxItems || waiting.has(item) || !embeddingQueueItemMatches(item, options)) continue;
    if (options.signal?.aborted || (deadlineAt !== null && Date.now() >= deadlineAt)) {
      stoppedEarly = true;
      break;
    }

    const target = await embedQueueTarget(paths, item, targetState, options);
    if (!target.ok) {
      if (target.deferred) deferred++;
      else missingTargets++;
      const skipped = {
        ...item,
        impact: inferEmbeddingImpact(item),
        status: target.deferred ? "deferred" : "skipped",
        processedAt: nowIsoStr,
        reason: target.reason,
        ...(target.deferred && target.reason !== "embedder_unavailable" ? { attempts: (Number(item.attempts) || 0) + 1 } : {}),
      };
      latestByKey.set(key, skipped);
      queueUpdates.push(skipped);
      continue;
    }

    processed++;
    const done = {
      ...item,
      impact: inferEmbeddingImpact(item),
      status: "done",
      processedAt: nowIsoStr,
      reason: "low_impact_auto_processed",
    };
    latestByKey.set(key, done);
    queueUpdates.push(done);
    embedded.push({ key, item, done });
  }

  if (processed > 0 || missingTargets > 0 || deferred > 0 || parseErrors > 0) {
    await workspaceWriteLockAsync(paths, () => {
      // Same lock as the sidecar adoption: if the space changed while embedding, write nothing (no vector,
      // no target row, no queue status), so the entries stay open and run again in the new space.
      if (spaceHeld()) {
        spaceHeldAtFlush = true;
        embeddingDrainCheckpoints.delete(paths.embeddings);
        return;
      }
      const rejected = flushEmbeddingTargetUpdates(targetState, paths, nowIsoStr);
      for (const { key, item, done } of embedded) {
        const reason = rejected.get(item);
        if (!reason) continue;
        processed--;
        if (reason === "target_changed") {
          // The entry stays open, so the next drain embeds the new text.
          latestByKey.set(key, item);
          queueUpdates.splice(queueUpdates.indexOf(done), 1);
        } else {
          missingTargets++;
          Object.assign(done, { status: "skipped", reason });
        }
      }
      // Entries queued while the embedder ran: the checkpoint below covers their
      // bytes, so they have to be known here or no later drain sees them.
      const beforeAppend = journalIdentity(paths.embeddings);
      let queueKnown = journalOnlyGrew(identity, beforeAppend);
      if (queueKnown && beforeAppend.size > identity.size) {
        const tail = readJsonlRange(paths.embeddings, identity.size, beforeAppend.size);
        queueKnown = tail.nextOffset === beforeAppend.size && !tail.records.some(record => record?.__parseError);
        const settled = new Set(queueUpdates.map(embeddingQueueStateKey));
        for (const record of tail.records) {
          const key = embeddingQueueStateKey(record);
          if (key && !settled.has(key)) latestByKey.set(key, record);
        }
      }
      if (queueUpdates.length > 0) {
        appendJsonl(paths.embeddings, queueUpdates);
        const index = readRecordIndex(paths.index);
        hydrateEmbeddingQueueIndex(index, paths.embeddings);
        for (const update of queueUpdates) {
          const key = embeddingQueueStateKey(update);
          if (key && update.status) index.embeddingQueue.statuses[key] = update.status;
        }
        writeRecordIndex(paths.index, index);
      }
      const open = [...latestByKey.values()].filter(embeddingQueueItemOpen);
      const after = journalIdentity(paths.embeddings);
      if (queueKnown && after && (after.size === 0 || readJsonlRange(paths.embeddings, after.size - 1, after.size).nextOffset === after.size)) {
        embeddingDrainCheckpoints.set(paths.embeddings, { identity: after, open });
      } else {
        embeddingDrainCheckpoints.delete(paths.embeddings);
      }
    }, { timeoutMs: NEO_LOCK_LONG_ACQUIRE_MS });
  } else {
    const open = [...latestByKey.values()].filter(embeddingQueueItemOpen);
    const after = journalIdentity(paths.embeddings);
    if (after && identity && after.ino === identity.ino && after.size === identity.size && (after.size === 0 || readJsonlRange(paths.embeddings, after.size - 1, after.size).nextOffset === after.size)) {
      embeddingDrainCheckpoints.set(paths.embeddings, { identity: after, open });
    } else {
      embeddingDrainCheckpoints.delete(paths.embeddings);
    }
  }

  if (spaceHeldAtFlush) {
    return { processed: 0, pending: 0, skipped: 0, deferred: 0, parseErrors, stoppedEarly, vectorSpaceHold: true, queuePath: paths.embeddings };
  }
  const pending = [...latestByKey.values()].filter(item => item && item.status === "pending").length;
  return {
    processed,
    pending,
    skipped: missingTargets,
    deferred,
    parseErrors,
    stoppedEarly,
    queuePath: paths.embeddings,
  };
}
