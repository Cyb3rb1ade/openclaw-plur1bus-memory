/**
 * lib/persona-voice.js — Idiolekt pro Agent: Seed + Datei + Direktive.
 *
 * persona-voice.md im Workspace: Managed-Block zwischen Markern gehört dem
 * Plugin (Seed, akzeptierte Evolutions-Marker); alles außerhalb gehört dem
 * User und wird nie angefasst. Die Direktive wird NUR aus dem Managed-Block
 * gebaut (User-Notizen landen nicht im Prompt).
 *
 * Fail-open: keine Datei / kein LLM → null, Feature inert.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "./atomic-file.js";
import { resolveInside } from "./sql-safety.js";
import { throwIfAborted } from "./abort.js";
import { sliceUtf16Safe } from "./text-utils.js";

export const PERSONA_FILE = "persona-voice.md";
export const MARKER_BEGIN = "<!-- persona:begin -->";
export const MARKER_END = "<!-- persona:end -->";
// Strukturelle Grenze zwischen Seed-Bullets und später gelernten Markern
// innerhalb des Managed Blocks. Nötig, weil der Seed 3-8 Bullets haben kann
// (generatePersonaSeed fragt nach 5-8, akzeptiert ≥3) — eine feste Zählung
// würde große Seeds falsch kappen. Als HTML-Kommentar inert für alle
// Bullet-basierten Konsumenten (Direktive, Palette).
export const SEED_END = "<!-- persona:seed-end -->";
// 7.12.38: Der Block darf bis DEFAULT_PERSONA_MAX_BULLETS Zeilen wachsen
// (Seed + Gelerntes). Der Direktiven-Deckel folgt daraus, damit nie wieder
// gelernte Zeilen unsichtbar am Ende haengen (7.12.37: 400 Zeichen liessen
// bei allen drei Agenten nur 3-4 von 7 Bullets durch). ~130 Zeichen je Zeile
// plus Praefix.
export const DEFAULT_PERSONA_MAX_BULLETS = 24;
export const MIN_PERSONA_MAX_BULLETS = 6;
const DIRECTIVE_CHARS_PER_BULLET = 130;
const DIRECTIVE_CHARS_PREFIX = 80;

export function resolvePersonaMaxBullets(value, fallback = DEFAULT_PERSONA_MAX_BULLETS) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < MIN_PERSONA_MAX_BULLETS) return fallback;
  return Math.floor(n);
}

export function directiveCharsForBullets(maxBullets = DEFAULT_PERSONA_MAX_BULLETS) {
  return resolvePersonaMaxBullets(maxBullets) * DIRECTIVE_CHARS_PER_BULLET + DIRECTIVE_CHARS_PREFIX;
}

export const DEFAULT_MAX_DIRECTIVE_CHARS = directiveCharsForBullets(DEFAULT_PERSONA_MAX_BULLETS);
const MIN_DIRECTIVE_CHARS = 200;
const MAX_DIRECTIVE_CHARS = DEFAULT_MAX_DIRECTIVE_CHARS;
const IDENTITY_FILES = ["SOUL.md", "IDENTITY.md", "AGENT.md"];
// Matches a full ZWJ-composite emoji (e.g. \uD83C\uDFF3\uFE0F\u200D\uD83C\uDF08, \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67) plus skin-tone
// modifiers as ONE unit, not split into its constituent codepoints \u2014 a
// naive per-codepoint pattern splits '\uD83C\uDFF3\uFE0F\u200D\uD83C\uDF08' into ['\uD83C\uDFF3\uFE0F','\uD83C\uDF08'], which lets a
// single composite emoji masquerade as two entries and pass the \u22652-emoji
// palette heuristic below.
const EMOJI_PATTERN = /\p{Extended_Pictographic}\p{Emoji_Modifier}*(?:\uFE0F)?(?:\u200D\p{Extended_Pictographic}\p{Emoji_Modifier}*(?:\uFE0F)?)*/gu;

const directiveCache = new Map(); // path → { contentHash, maxChars, directive }

function personaPath(workspaceDir) {
  return resolveInside(workspaceDir, PERSONA_FILE);
}

export function hasPersonaVoice(workspaceDir) {
  try { return existsSync(personaPath(workspaceDir)); } catch (_) { return false; }
}

/**
 * Generate an initial persona seed without committing it to disk.
 * @param {{agentId?: string, lang?: string, identityText?: string, llmCfg?: object|null, callLlm?: Function|null, signal?: AbortSignal}} [params]
 * @returns {Promise<string|null>}
 */
export async function generatePersonaSeed({ agentId = "agent", lang = "de", identityText = "", llmCfg = null, callLlm = null, signal = null } = {}) {
  try {
    throwIfAborted(signal, "persona seed aborted");
    if (!llmCfg || typeof callLlm !== "function") return null;
    const raw = await callLlm([
      {
        role: "system",
        content:
          `Du entwirfst die Grundstimme eines Chat-Agenten namens "${agentId}" (Sprache: ${lang}). ` +
          "Antworte NUR mit 5-8 Markdown-Bullet-Zeilen (jede beginnt mit \"- \"): Satzlängen-Neigung, 2-3 Lieblingswendungen, Emoji-Palette und -Frequenz, Anrede-Stil, genau eine harmlose Marotte. " +
          "Keine Rollenprosa, keine Überschriften, kein Text außerhalb der Bullets.",
      },
      { role: "user", content: identityText ? `Identitäts-Hinweise:\n${sliceUtf16Safe(identityText, 0, 2000)}` : "Keine weiteren Hinweise — entwirf eine natürliche, unaufdringliche Stimme." },
    ], llmCfg);
    throwIfAborted(signal, "persona seed aborted");
    const lines = String(raw).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- "));
    if (lines.length < 3) return null;
    return lines.slice(0, 8).join("\n");
  } catch (_) {
    throwIfAborted(signal, "persona seed aborted");
    return null;
  }
}

export function writePersonaVoice(workspaceDir, seedMarkdown) {
  try {
    if (!workspaceDir || typeof seedMarkdown !== "string" || !seedMarkdown.trim()) return false;
    const path = personaPath(workspaceDir);
    if (existsSync(path)) return false;
    const content = [
      "# Persona-Voice",
      "",
      "Dieses Profil färbt die Grundstimme des Agenten. Der Block zwischen den",
      "Markern wird vom Plugin verwaltet; alles außerhalb gehört dir.",
      "",
      MARKER_BEGIN,
      seedMarkdown.trim(),
      SEED_END,
      MARKER_END,
      "",
    ].join("\n");
    writeTextAtomic(path, content);
    return true;
  } catch (_) {
    return false;
  }
}

export function readPersonaFile(workspaceDir) {
  try {
    const path = personaPath(workspaceDir);
    if (!existsSync(path)) return null;
    const content = readFileSync(path, "utf8");
    const begin = content.indexOf(MARKER_BEGIN);
    const end = content.indexOf(MARKER_END);
    if (begin === -1 || end === -1 || end <= begin) return { content, managedBlock: null };
    const managedBlock = content.slice(begin + MARKER_BEGIN.length, end).trim();
    return { content, managedBlock };
  } catch (_) {
    return null;
  }
}

const EMOJI_PALETTE_LABEL = /^(?:emoji(?:\s+|\s*[-‐‑–]\s*))?palette(?:\s*(?:und|and|&|\+|\/)\s*[-‐‑–]?\s*(?:emoji(?:\s+|\s*[-‐‑–]\s*))?(?:frequenz|häufigkeit|frequency))?$/i;

function findManagedEmojiPalette(managedBlock) {
  if (typeof managedBlock !== "string" || !managedBlock.trim()) return null;
  const lines = managedBlock
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "));
  for (const line of lines) {
    const body = line.slice(2).trim();
    const parts = body.split(":");
    if (parts.length < 2) continue;
    // "- **Emoji-Palette und -Frequenz:** …": the seed prompt asks for both in
    // one line, and models like to emphasise the label.
    const label = parts.shift().replace(/[*_]/g, "").trim();
    if (!EMOJI_PALETTE_LABEL.test(label)) continue;
    const matches = parts.join(":").match(EMOJI_PATTERN);
    if (!matches || matches.length < 2) continue;
    return [...new Set(matches)].join(" ");
  }
  return null;
}

/**
 * Lädt eine Emoji-Palette ausschließlich aus dem Managed-Block.
 *
 * @param {string} workspaceDir - Workspace-Verzeichnis
 * @returns {string|null} Palette oder null, wenn keine offensichtliche Palette existiert
 */
export function loadPersonaEmojiPalette(workspaceDir) {
  try {
    const parsed = readPersonaFile(workspaceDir);
    return findManagedEmojiPalette(parsed?.managedBlock || null);
  } catch (_) {
    return null;
  }
}

function loadIdentityText(workspaceDir) {
  for (const identityFile of IDENTITY_FILES) {
    try {
      return sliceUtf16Safe(readFileSync(resolveInside(workspaceDir, identityFile), "utf8"), 0, 2000);
    } catch (_) { /* try next */ }
  }
  return "";
}

/**
 * Erzeugt beim Erststart fail-open ein Persona-Profil, falls noch keines existiert.
 *
 * @param {Object} params - Seed-Parameter
 * @param {string} params.workspaceDir - Workspace-Verzeichnis
 * @param {string} [params.agentId] - Agent-ID
 * @param {string} [params.lang] - Sprache
 * @param {Object|null} [params.llmCfg] - LLM-Konfiguration
 * @param {Function|null} [params.callLlm] - LLM-Aufrufer
 * @param {AbortSignal} [params.signal] - scheduler cancellation signal
 * @returns {Promise<boolean>} true nur wenn eine neue Persona-Datei geschrieben wurde
 */
export async function ensurePersonaVoiceSeed({ workspaceDir, agentId = "agent", lang = "de", llmCfg = null, callLlm = null, signal = null } = {}) {
  try {
    throwIfAborted(signal, "persona seed aborted");
    if (!workspaceDir || !llmCfg || typeof callLlm !== "function" || hasPersonaVoice(workspaceDir)) return false;
    if (!statSync(workspaceDir).isDirectory()) return false;
    const seed = await generatePersonaSeed({
      agentId,
      lang,
      identityText: loadIdentityText(workspaceDir),
      llmCfg,
      callLlm,
      signal,
    });
    throwIfAborted(signal, "persona seed aborted");
    if (!seed) return false;
    throwIfAborted(signal, "persona seed aborted");
    return writePersonaVoice(workspaceDir, seed);
  } catch (_) {
    throwIfAborted(signal, "persona seed aborted");
    return false;
  }
}

const PERSONA_SEED_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6h

// Module-level state for the default (production) throttle. Tests inject
// their own Map/Set via the options param to avoid cross-test pollution.
const personaSeedLastAttempt = new Map(); // workspaceDir → ms of last failed attempt
const personaSeedInFlight = new Set(); // workspaceDir currently attempting

/**
 * Fire-and-forget wrapper around ensurePersonaVoiceSeed for the hot path
 * (before_prompt_build recall handler). The LLM call inside
 * ensurePersonaVoiceSeed has its own (potentially long, e.g. 30s) timeout,
 * which must never block prompt assembly running under a much shorter
 * recall timeout (e.g. 8s). This function:
 *   - never returns a promise the caller needs to await to stay non-blocking
 *     (a hanging callLlm never delays the caller's own return);
 *   - guards against concurrent in-flight attempts for the same workspaceDir
 *     (two messages arriving close together must not double-fire the LLM);
 *   - backs off for PERSONA_SEED_BACKOFF_MS after a failed attempt (no seed
 *     written), so a persistently failing LLM doesn't retry every message.
 *
 * @param {Object} params - same shape as ensurePersonaVoiceSeed's params
 * @param {Object} [opts] - test-injectable state
 * @param {number} [opts.now] - current time in ms (defaults to Date.now())
 * @param {Map<string, number>} [opts.attempts] - workspaceDir → last failed attempt ms
 * @param {Set<string>} [opts.inFlight] - workspaceDirs currently attempting
 * @returns {Promise<boolean>|undefined} settles once the (possibly skipped)
 *   attempt is done — callers on the hot path MUST NOT await this.
 */
export function scheduleEnsurePersonaVoiceSeed(params = {}, { now = Date.now(), attempts = personaSeedLastAttempt, inFlight = personaSeedInFlight } = {}) {
  const workspaceDir = params?.workspaceDir;
  const signal = params?.signal;
  throwIfAborted(signal, "persona seed aborted");
  if (!workspaceDir) return undefined;
  if (inFlight.has(workspaceDir)) return undefined;
  const last = attempts.get(workspaceDir);
  if (typeof last === "number" && now - last < PERSONA_SEED_BACKOFF_MS) return undefined;

  inFlight.add(workspaceDir);
  return ensurePersonaVoiceSeed(params)
    .then((wrote) => {
      throwIfAborted(signal, "persona seed aborted");
      if (wrote) attempts.delete(workspaceDir);
      else attempts.set(workspaceDir, now);
      return wrote;
    })
    .catch(() => {
      throwIfAborted(signal, "persona seed aborted");
      attempts.set(workspaceDir, now);
      return false;
    })
    .finally(() => {
      inFlight.delete(workspaceDir);
    });
}

export function loadPersonaDirective(workspaceDir, { maxChars = MAX_DIRECTIVE_CHARS } = {}) {
  try {
    const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) >= MIN_DIRECTIVE_CHARS ? Math.floor(Number(maxChars)) : MAX_DIRECTIVE_CHARS;
    const path = personaPath(workspaceDir);
    if (!existsSync(path)) return null;
    // Keyed on a hash of the file's bytes, not on stat fields: a rewrite
    // inside one timestamp tick (coarse on Windows, ~16 ms) keeps mtime and
    // ctime, and a same-size rewrite keeps the size too. The file is a few KB;
    // reading and hashing it is cheap, parsing is what the cache saves.
    const contentHash = createHash("sha256").update(readFileSync(path)).digest("hex");
    const cached = directiveCache.get(path);
    // 7.12.37: der Cache kannte die Grenze nicht — ein erster Aufruf mit
    // kleinem Deckel praegte den Text fuer alle folgenden Aufrufe.
    if (cached && cached.contentHash === contentHash && cached.maxChars === limit) return cached.directive;

    const parsed = readPersonaFile(workspaceDir);
    if (!parsed?.managedBlock) {
      directiveCache.set(path, { contentHash, maxChars: limit, directive: null });
      return null;
    }
    const markers = parsed.managedBlock
      .split("\n").map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2).trim().replace(/[.;\s]+$/, ""));
    if (markers.length === 0) {
      directiveCache.set(path, { contentHash, maxChars: limit, directive: null });
      return null;
    }
    let directive = `Deine Grundstimme (befolge sie, ohne sie zu benennen): ${markers.join("; ")}.`;
    if (directive.length > limit) directive = sliceUtf16Safe(directive, 0, limit - 1).trimEnd() + "…";
    directiveCache.set(path, { contentHash, maxChars: limit, directive });
    return directive;
  } catch (_) {
    return null;
  }
}

// Auto-Apply lässt den Managed Block sonst unbegrenzt wachsen: max.
// DEFAULT_PERSONA_MAX_BULLETS Bullet-Zeilen (konfigurierbar über
// personaVoice.maxBullets). Der Seed ist strukturell durch die
// SEED_END-Boundary begrenzt: ALLE Bullets vor der Boundary sind geschützt,
// entfernt wird immer die älteste Bullet-Zeile NACH der Boundary.
// Legacy-Fallback (Dateien von vor der Boundary-Einführung, ohne SEED_END im
// Block): die ersten LEGACY_SEED_BULLETS=3 Bullets gelten als Seed — das
// entspricht exakt dem Verhalten vor dieser Änderung und dem Minimum, das
// writePersonaVoice je als Seed akzeptiert hat.
// 7.12.38: von 12 auf 24. Zwölf zählte den Seed mit (7-8 Zeilen), es blieben
// vier bis fünf gelernte Zeilen, die bei taeglicher Evolution binnen zwei
// Wochen rotierten.
const PERSONA_MAX_BULLETS = DEFAULT_PERSONA_MAX_BULLETS;
const LEGACY_SEED_BULLETS = 3;

/**
 * Zerlegt den Managed Block in Seed- und gelernte Bullets (Reihenfolge wie
 * in der Datei). Grundlage fuer Kappung, REPLACE und den Evolutions-Prompt.
 */
export function splitManagedBullets(managedBlock) {
  const lines = String(managedBlock ?? "").split("\n");
  const seedEndLine = lines.findIndex((l) => l.trim() === SEED_END);
  const bullets = [];
  lines.forEach((line, i) => { if (line.trim().startsWith("- ")) bullets.push({ line: line.trim(), index: i }); });
  const seedCount = seedEndLine === -1
    ? Math.min(LEGACY_SEED_BULLETS, bullets.length)
    : bullets.filter((b) => b.index < seedEndLine).length;
  return {
    seed: bullets.slice(0, seedCount).map((b) => b.line),
    learned: bullets.slice(seedCount).map((b) => b.line),
  };
}

function capManagedBlockBullets(content, { maxBullets = PERSONA_MAX_BULLETS } = {}) {
  const beginIdx = content.indexOf(MARKER_BEGIN);
  const endIdx = content.indexOf(MARKER_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) return content;
  const blockStart = beginIdx + MARKER_BEGIN.length;
  const lines = content.slice(blockStart, endIdx).split("\n");
  const seedEndLine = lines.findIndex((l) => l.trim() === SEED_END);

  const indexBullets = () => lines.reduce((acc, line, i) => { if (line.trim().startsWith("- ")) acc.push(i); return acc; }, []);
  let bulletIdx = indexBullets();
  // Anzahl geschützter (Seed-)Bullets: alle vor der Boundary — oder der
  // Legacy-Fallback, wenn keine Boundary existiert.
  const seedCount = seedEndLine === -1
    ? LEGACY_SEED_BULLETS
    : bulletIdx.filter((i) => i < seedEndLine).length;
  const limit = resolvePersonaMaxBullets(maxBullets);
  while (bulletIdx.length > limit && bulletIdx.length > seedCount) {
    lines.splice(bulletIdx[seedCount], 1);
    bulletIdx = indexBullets();
  }
  return `${content.slice(0, blockStart)}${lines.join("\n")}${content.slice(endIdx)}`;
}

// Apply the same cap to automatic evolution and legacy proposal acceptance.
function withAppendedMarker(parsed, markerLine, { maxBullets = PERSONA_MAX_BULLETS } = {}) {
  if (typeof markerLine !== "string" || !markerLine.trim().startsWith("- ") || /[\r\n]/.test(markerLine.trim())) return null;
  if (parsed?.managedBlock == null) return null;
  const trimmed = markerLine.trim();
  const { seed, learned } = splitManagedBullets(parsed.managedBlock);
  if (seed.includes(trimmed) || learned.includes(trimmed)) return parsed.content;
  if (seed.length >= resolvePersonaMaxBullets(maxBullets)) return null;
  const endIdx = parsed.content.indexOf(MARKER_END);
  const updated = parsed.content.slice(0, endIdx).trimEnd() + "\n" + trimmed + "\n" + parsed.content.slice(endIdx);
  return capManagedBlockBullets(updated, { maxBullets });
}

export function appendMarkerToManagedBlock(workspaceDir, markerLine, options = {}) {
  try {
    const parsed = readPersonaFile(workspaceDir);
    const updated = withAppendedMarker(parsed, markerLine, options);
    if (!updated) return false;
    if (updated !== parsed.content) writeTextAtomic(personaPath(workspaceDir), updated);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 7.12.38: Ersetzt die n-te GELERNTE Bullet-Zeile (1-basiert, Reihenfolge wie
 * in der Datei) durch eine neue. Seed-Zeilen sind unerreichbar; eine Nummer
 * ausserhalb des gelernten Bereichs schlaegt fehl (false) und aendert nichts.
 */
export function replaceLearnedMarkerInManagedBlock(workspaceDir, learnedIndex, markerLine) {
  try {
    if (typeof markerLine !== "string" || !markerLine.trim().startsWith("- ")) return false;
    const n = Number(learnedIndex);
    if (!Number.isInteger(n) || n < 1) return false;
    const path = personaPath(workspaceDir);
    const parsed = readPersonaFile(workspaceDir);
    if (!parsed || parsed.managedBlock == null) return false;
    const { seed, learned } = splitManagedBullets(parsed.managedBlock);
    if (n > learned.length) return false;
    const trimmed = markerLine.trim();
    const target = learned[n - 1];
    if (target === trimmed) return true;
    if (seed.includes(trimmed) || learned.includes(trimmed)) return false;
    const beginIdx = parsed.content.indexOf(MARKER_BEGIN);
    const endIdx = parsed.content.indexOf(MARKER_END);
    const blockStart = beginIdx + MARKER_BEGIN.length;
    const lines = parsed.content.slice(blockStart, endIdx).split("\n");
    // Die n-te gelernte Zeile ist die (seed.length + n)-te Bullet-Zeile im Block.
    let seen = 0;
    const lineNo = lines.findIndex((l) => l.trim().startsWith("- ") && ++seen === seed.length + n);
    if (lineNo === -1) return false;
    lines[lineNo] = trimmed;
    writeTextAtomic(path, `${parsed.content.slice(0, blockStart)}${lines.join("\n")}${parsed.content.slice(endIdx)}`);
    return true;
  } catch (_) {
    return false;
  }
}

export const PROPOSAL_HEADER = "## Vorschlag (nicht aktiv)";
export const EVOLUTION_MIN_OUTCOMES = 10;
export const EVOLUTION_MIN_DAYS_BETWEEN = 2;
const EVOLUTION_WINDOW_MS = 7 * 86400000;
const EVOLUTION_MIN_POSITIVE_RATE = 0.5;
const EVO_POSITIVE = new Set(["confirmed_or_continued", "continued_topic", "acknowledged"]);
const EVO_NEGATIVE = new Set(["ignored_or_topic_shifted", "rejected", "corrected"]);
const EVIDENCE_PER_SIDE = 6;
const EVIDENCE_FIELD_CHARS = 240;
export const PERSONA_EVOLUTION_STATE_FILE = ".adaptive-learning/persona-evolution-state.json";

const HEARTBEAT_PROMPT = /^Read\s+(?:the\s+current\s+)?HEARTBEAT\.md(?:\s+in\s+your\s+workspace\s+with\s+the\s+read\s+tool\b|\s+if\s+it\s+exists\b|\s+\(workspace\s+context\))/i;
const NATIVE_HEARTBEAT_PROMPT = /^Follow the heartbeat monitor scratch context when provided\.\s+Recurring tasks are automations;/i;
const HEARTBEAT_WAKE_PROMPT = /^\[OpenClaw heartbeat poll\](?:\s|$)/i;
const INTERNAL_SESSION = /(?:^|:)(?:cron|heartbeat|background|active-memory|subagent|dreaming|promotion)(?::|$)/i;
const INTERNAL_ORIGINS = new Set(["cron", "internal", "internal_system", "heartbeat", "background", "dreaming", "promotion"]);

/**
 * Identify heartbeat outcomes, including injected replies on direct chat sessions.
 * @param {object} entry - Reply outcome with session metadata and conversation text.
 * @returns {boolean}
 */
export function isHeartbeatOutcome(entry) {
  const key = String(entry?.sessionKey || "");
  if (/(^|:)heartbeat(:|$)/i.test(key)) return true;
  if ([entry?.origin, entry?.source, entry?.kind, entry?.type, entry?.trigger]
    .some((value) => String(value || "").trim().toLowerCase() === "heartbeat")) return true;
  // Both sides matter: the next heartbeat can otherwise look like positive
  // user feedback on a genuine earlier prompt in the same direct session.
  return [entry?.userPrompt, entry?.replyText].some((text) => {
    const prompt = String(text || "").trimStart();
    return HEARTBEAT_PROMPT.test(prompt) || NATIVE_HEARTBEAT_PROMPT.test(prompt) || HEARTBEAT_WAKE_PROMPT.test(prompt);
  });
}

/**
 * Exclude internal execution from feedback without matching ordinary topic words.
 * @param {object} entry - Reply outcome with optional origin/kind/trigger metadata.
 * @returns {boolean}
 */
export function isInternalOutcome(entry) {
  if (isHeartbeatOutcome(entry)) return true;
  if (INTERNAL_SESSION.test(String(entry?.sessionKey || ""))) return true;
  const metadata = [entry, entry?.inputProvenance, entry?.provenance, entry?.message?.provenance];
  if (metadata.some((source) => [source?.origin, source?.source, source?.sourceChannel, source?.kind, source?.type, source?.trigger]
    .some((value) => INTERNAL_ORIGINS.has(String(value || "").trim().toLowerCase())))) return true;
  return [entry?.userPrompt, entry?.replyText].some((text) => {
    const prompt = String(text || "").trimStart();
    return /^\[cron:/i.test(prompt)
      || /^\/plur1bus\s+internal\s+/i.test(prompt)
      || /^__openclaw_memory_core_(?:short_term_promotion_dream|light_sleep|rem_sleep)__/i.test(prompt);
  });
}

function evolutionStatePath(workspaceDir) {
  return resolveInside(workspaceDir, PERSONA_EVOLUTION_STATE_FILE);
}

export function readPersonaEvolutionState(workspaceDir) {
  try {
    const raw = JSON.parse(readFileSync(evolutionStatePath(workspaceDir), "utf8"));
    if (!raw || typeof raw !== "object") return {};
    return {
      lastEvolvedAt: Number.isFinite(raw.lastEvolvedAt) ? raw.lastEvolvedAt : null,
      lastRunAt: Number.isFinite(raw.lastRunAt) ? raw.lastRunAt : null,
      lastOutcomeTimestamp: Number.isFinite(raw.lastOutcomeTimestamp) ? raw.lastOutcomeTimestamp : null,
      runs: Number.isFinite(raw.runs) ? raw.runs : 0,
      lastAction: typeof raw.lastAction === "string" ? raw.lastAction : null,
      lastMarker: typeof raw.lastMarker === "string" ? raw.lastMarker : null,
    };
  } catch (_) {
    return {};
  }
}

function writePersonaEvolutionState(workspaceDir, state) {
  try {
    const path = evolutionStatePath(workspaceDir);
    mkdirSync(dirname(path), { recursive: true });
    writeTextAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
    return true;
  } catch (_) {
    return false;
  }
}

function clip(text, max = EVIDENCE_FIELD_CHARS) {
  // Die Emotions-Overlay-Zeile (`<i>Stimmung: …</i>`) steht vor jeder
  // Antwort und sagt nichts ueber die Stimme.
  const t = String(text || "").replace(/<i>\s*Stimmung:[^<]*<\/i>/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? `${sliceUtf16Safe(t, 0, max - 1).trimEnd()}…` : t;
}

/**
 * Waehlt die Belege fuer den Prompt: je Seite bis zu EVIDENCE_PER_SIDE
 * Eintraege, neueste zuerst, bevorzugt solche mit vorhandener Antwort
 * (ohne assistantText kann das Modell nichts ueber die Stimme lernen).
 * @param {Array<object>} outcomes - Reply outcomes, including optional internal turns.
 * @param {{perSide?: number}} [options]
 * @returns {{positive: Array<object>, negative: Array<object>}}
 */
export function selectEvolutionEvidence(outcomes, { perSide = EVIDENCE_PER_SIDE } = {}) {
  const sorted = outcomes.filter((entry) => !isInternalOutcome(entry))
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  const pick = (set) => {
    const withReply = sorted.filter((o) => set.has(o.outcome) && String(o.assistantText || "").trim());
    const rest = sorted.filter((o) => set.has(o.outcome) && !String(o.assistantText || "").trim());
    return [...withReply, ...rest].slice(0, perSide);
  };
  return { positive: pick(EVO_POSITIVE), negative: pick(EVO_NEGATIVE) };
}

function formatEvidence(entries) {
  if (entries.length === 0) return "(keine)";
  return entries.map((o, i) => {
    const parts = [`${i + 1}. [${o.outcome}]`];
    if (o.userPrompt) parts.push(`Nutzer: ${clip(o.userPrompt)}`);
    if (o.assistantText) parts.push(`Agent: ${clip(o.assistantText)}`);
    if (o.replyText) parts.push(`Reaktion: ${clip(o.replyText)}`);
    return parts.join("\n   ");
  }).join("\n");
}

/**
 * Parst die LLM-Antwort: `ADD: - …`, `REPLACE <n>: - …`, `NONE` — oder als
 * Rueckfall eine nackte `- …`-Zeile (= ADD, Verhalten bis 7.12.37).
 */
export function parseEvolutionReply(raw) {
  const lines = String(raw ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^NONE\b/i.test(line)) return { action: "none" };
    let m = /^REPLACE\s+(\d{1,2})\s*:\s*(- .+)$/i.exec(line);
    if (m) return { action: "replace", index: parseInt(m[1], 10), marker: m[2].trim() };
    m = /^ADD\s*:\s*(- .+)$/i.exec(line);
    if (m) return { action: "add", marker: m[1].trim() };
    if (line.startsWith("- ")) return { action: "add", marker: line };
  }
  return null;
}

// Only a standalone legacy heading after the managed profile opens a
// proposal. The next heading belongs to the user, whatever its level.
function proposalSection(content) {
  const searchFrom = content.indexOf(MARKER_END) + MARKER_END.length;
  let idx = -1;
  for (const heading of content.matchAll(/^ {0,3}#{1,6}(?:[ \t]+[^\r\n]*)?\r?$/gm)) {
    if (heading.index < searchFrom) continue;
    if (idx !== -1) return { idx, end: heading.index };
    if (heading[0].trim() === PROPOSAL_HEADER) idx = heading.index;
  }
  return idx === -1 ? null : { idx, end: content.length };
}

/**
 * Persona-Evolution (seit 7.12.38 taeglich statt woechentlich): wendet einen
 * vom LLM vorgeschlagenen Marker DIREKT im Managed Block an (Auto-Apply).
 * Ein Mensch fragt nicht um Erlaubnis, bevor er seinen Sprechstil
 * weiterentwickelt — daher keine Proposal-Sektion, kein Warten auf
 * `/plur1bus persona accept`.
 *
 * Bremsen (7.12.38), Zustand in PERSONA_EVOLUTION_STATE_FILE:
 *   - minDaysBetween: fruehestens N Tage nach der letzten Aenderung;
 *   - minOutcomes: mindestens N NEUE echte Outcomes seit der letzten Aenderung
 *     (Heartbeats zaehlen nicht) — und davon > 50 % positiv;
 *   - Belege statt blindem Vorschlag: das Modell sieht die Zeilen des Blocks
 *     (Seed geschuetzt, gelernte nummeriert) und je bis zu sechs positive und
 *     negative Gespraechsausschnitte (Frage, Antwort, Reaktion) und darf eine
 *     Zeile hinzufuegen (ADD), eine gelernte ersetzen (REPLACE n) oder nichts
 *     tun (NONE).
 *
 * Bestehende (alte) Proposal-Sektionen aus früheren Läufen werden NICHT
 * automatisch übernommen — `accept` kann sie weiterhin manuell übernehmen
 * (Rückwärtskompatibilität, siehe acceptPersonaProposal).
 *
 * @param {{workspaceDir: string, outcomes?: Array<object>, llmCfg?: object|null, callLlm?: Function|null, now?: number, signal?: AbortSignal, maxBullets?: number, minDaysBetween?: number, minOutcomes?: number}} params
 * @returns {Promise<{evolved: boolean, reason?: string, marker?: string, action?: string}>}
 */
export async function evolvePersonaVoice({
  workspaceDir, outcomes = [], llmCfg = null, callLlm = null, now = Date.now(), signal = null,
  maxBullets = PERSONA_MAX_BULLETS, minDaysBetween = EVOLUTION_MIN_DAYS_BETWEEN, minOutcomes = EVOLUTION_MIN_OUTCOMES,
} = {}) {
  try {
    throwIfAborted(signal, "persona evolution aborted");
    const parsed = readPersonaFile(workspaceDir);
    if (!parsed || parsed.managedBlock == null) return { evolved: false, reason: "no_persona_file" };
    if (!llmCfg || typeof callLlm !== "function") return { evolved: false, reason: "no_llm" };

    const state = readPersonaEvolutionState(workspaceDir);
    const brakeMs = Math.max(0, Number(minDaysBetween) || 0) * 86400000;
    if (Number.isFinite(state.lastEvolvedAt) && brakeMs > 0 && now - state.lastEvolvedAt < brakeMs) {
      return { evolved: false, reason: "too_soon", nextEligibleAt: state.lastEvolvedAt + brakeMs };
    }
    const since = Number.isFinite(state.lastOutcomeTimestamp) ? state.lastOutcomeTimestamp : -Infinity;
    const recent = (Array.isArray(outcomes) ? outcomes : []).filter(
      (o) => Number.isFinite(o?.timestamp) && now - o.timestamp <= EVOLUTION_WINDOW_MS && o.timestamp > since && !isInternalOutcome(o),
    );
    const needed = Math.max(1, Number(minOutcomes) || EVOLUTION_MIN_OUTCOMES);
    if (recent.length < needed) return { evolved: false, reason: "too_few_outcomes", outcomes: recent.length, needed };
    const positive = recent.filter((o) => EVO_POSITIVE.has(o.outcome)).length;
    const negative = recent.filter((o) => EVO_NEGATIVE.has(o.outcome)).length;
    if (positive + negative === 0 || positive / (positive + negative) <= EVOLUTION_MIN_POSITIVE_RATE) {
      return { evolved: false, reason: "no_positive_trend", outcomes: recent.length, positive, negative };
    }

    const { seed, learned } = splitManagedBullets(parsed.managedBlock);
    const evidence = selectEvolutionEvidence(recent);
    const profile = [
      "Geschuetzter Kern (nicht aenderbar):",
      ...(seed.length ? seed : ["(keiner)"]),
      "",
      "Gelernte Zeilen (nummeriert, ersetzbar):",
      ...(learned.length ? learned.map((l, i) => `${i + 1}. ${l}`) : ["(noch keine)"]),
    ].join("\n");
    const raw = await callLlm([
      {
        role: "system",
        content:
          "Du pflegst das Stimm-Profil eines Chat-Agenten (Wendungen, Marotten, Emoji-Nuancen, Satzrhythmus). " +
          "Du bekommst den aktuellen Block und Belege aus echten Gespraechen: Antworten, die gut ankamen (positiv), und Antworten, auf die der Nutzer mit Korrektur, Ablehnung oder Themenwechsel reagierte (negativ). " +
          "Leite daraus GENAU EINE kleine Aenderung ab, die die Stimme in Richtung des Gelungenen schaerft oder einen Stolperstein entfernt. " +
          "Antworte NUR mit einer einzigen Zeile in einem dieser Formate:\n" +
          "ADD: - <neue Zeile>\n" +
          "REPLACE <n>: - <Ersatz fuer gelernte Zeile n>\n" +
          "NONE\n" +
          "Keine Erklaerung, keine Rollenprosa, keine Ueberschriften. Der geschuetzte Kern bleibt unangetastet.",
      },
      {
        role: "user",
        content:
          `${sliceUtf16Safe(profile, 0, 4000)}\n\n` +
          `Positive Belege (${positive} von ${recent.length} Outcomes):\n${formatEvidence(evidence.positive)}\n\n` +
          `Negative Belege (${negative} von ${recent.length} Outcomes):\n${formatEvidence(evidence.negative)}`,
      },
    ], llmCfg);
    throwIfAborted(signal, "persona evolution aborted");
    const decision = parseEvolutionReply(raw);
    if (!decision) return { evolved: false, reason: "llm_no_marker" };
    const lastOutcomeTimestamp = Math.max(...recent.map((o) => o.timestamp));
    const baseState = { ...state, lastRunAt: now, lastOutcomeTimestamp, runs: (state.runs || 0) + 1 };
    if (decision.action === "none") {
      // Belege gelten als verbraucht, die Zeit-Bremse bleibt unberuehrt.
      writePersonaEvolutionState(workspaceDir, { ...baseState, lastAction: "none" });
      return { evolved: false, reason: "llm_none", outcomes: recent.length };
    }

    // Ein Marker, der schon im Block steht, waere ueber den idempotenten
    // ADD-Pfad als "evolved" gezaehlt worden und haette die Zeit-Bremse ohne
    // Aenderung gesetzt. Belege gelten als verbraucht, keine Bremse.
    if (seed.includes(decision.marker) || learned.includes(decision.marker)) {
      writePersonaEvolutionState(workspaceDir, { ...baseState, lastAction: "duplicate" });
      return { evolved: false, reason: "duplicate_marker", marker: decision.marker, outcomes: recent.length };
    }

    throwIfAborted(signal, "persona evolution aborted");
    let applied = false;
    if (decision.action === "replace") {
      applied = replaceLearnedMarkerInManagedBlock(workspaceDir, decision.index, decision.marker);
      // Ungueltige Nummer (z. B. Seed gemeint) → als ADD behandeln statt verwerfen.
      if (!applied) decision.action = "add";
    }
    if (decision.action === "add") applied = appendMarkerToManagedBlock(workspaceDir, decision.marker, { maxBullets });
    if (!applied) return { evolved: false, reason: "append_failed" };
    writePersonaEvolutionState(workspaceDir, {
      ...baseState,
      lastEvolvedAt: now,
      lastAction: decision.action === "replace" ? `replace:${decision.index}` : "add",
      lastMarker: decision.marker,
    });
    return {
      evolved: true,
      marker: decision.marker,
      action: decision.action,
      ...(decision.action === "replace" ? { replacedIndex: decision.index } : {}),
      outcomes: recent.length,
      positive,
      negative,
    };
  } catch (_) {
    throwIfAborted(signal, "persona evolution aborted");
    return { evolved: false, reason: "error" };
  }
}

// Rückwärtskompatibilität: alter Funktionsname bleibt als Alias importierbar.
export const proposePersonaEvolution = evolvePersonaVoice;

export function acceptPersonaProposal(workspaceDir, options = {}) {
  try {
    const parsed = readPersonaFile(workspaceDir);
    if (!parsed || parsed.managedBlock == null) return { accepted: false };
    const bounds = proposalSection(parsed.content);
    if (!bounds) return { accepted: false };
    const section = parsed.content.slice(bounds.idx, bounds.end);
    const marker = section.split("\n").map((l) => l.trim()).find((l) => l.startsWith("- "));
    if (!marker) return { accepted: false };
    const cleaned = parsed.content.slice(0, bounds.idx) + parsed.content.slice(bounds.end);
    const updated = withAppendedMarker({ ...parsed, content: cleaned }, marker, options);
    if (!updated) return { accepted: false };
    writeTextAtomic(personaPath(workspaceDir), updated);
    return { accepted: true, marker };
  } catch (_) {
    return { accepted: false };
  }
}
