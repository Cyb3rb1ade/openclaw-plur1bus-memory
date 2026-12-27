/**
 * lib/episodes.js — Episoden-Engine für PLUR1BUS.
 *
 * Gruppiert Turns zu Episoden (Geschichten statt isolierter Fakten).
 * Jede Episode hat eine narrative Struktur: Setup → Wendepunkt → Auflösung.
 *
 * Abhängigkeiten: Phase 1 (Emotionale Valenz), Phase 2 (Light Dreaming)
 */

import { createHash, randomUUID } from "node:crypto";
import {
  LLM_RESULT_CACHE_PURPOSES,
  withLlmCallContext,
  withLlmResultCacheContext,
} from "./llm-result-cache.js";
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { generatedBody, outputDirectory, outputFile, publishGenerated } from "./vault-output.js";
import { realPath } from "./store-location.js";
import { describeError } from "./log-redact.js";
import { safeWarnLlmFailure } from "./llm-failure.js";
import { classifySensitivityByRules } from "./sensitivity.js";
import { sessionChatRoute } from "./chat-route.js";
import { throwIfAborted } from "./abort.js";
import { EMOTION_DIMENSIONS } from "./emotion.js";
import { yamlScalar } from "./obsidian/frontmatter.js";
import { sliceUtf16Safe } from "./text-utils.js";

/** Longest pause inside an episode; a later turn starts a new one. */
export const EPISODE_MAX_GAP_MINUTES = 30;
// 7.12.40: 2 statt 5. Jeder agent_end liefert nur die neuen Turns seit dem
// Watermark (meist 2-4), die Anreicherung feuerte also nie — jede Karte
// hiess "Gespraech vom …" mit "2 Turns, 0 Min" (Bernd, 10.09.2026 21:07).
const MIN_TURNS_FOR_LLM_NARRATIVE = 2;
const MAX_EPISODE_TURNS = 50;
const LLM_EMOTIONS = new Set([...EMOTION_DIMENSIONS, "neutral"]);
const ENRICH_TURN_CHARS = 600;
const ENRICH_TOTAL_CHARS = 6000;
const MAX_TOPICS = 5;
const MAX_PEOPLE = 5;

/**
 * Gruppiert Turns in Episoden basierend auf zeitlicher Nähe.
 *
 * @param {Array} turns — Turn-Events (mit createdAt als ISO-String)
 * @param {Object} opts — { maxGapMinutes, maxEpisodeTurns }
 * @returns {Array<Array>} — Gruppen von Turns
 */
export function groupTurnsIntoEpisodes(turns, opts = {}) {
  if (!turns || turns.length === 0) return [];

  const maxGapMs = (opts.maxGapMinutes || EPISODE_MAX_GAP_MINUTES) * 60 * 1000;
  const maxEpisodeTurns = Number.isFinite(opts.maxEpisodeTurns)
    ? Math.max(1, Math.floor(opts.maxEpisodeTurns))
    : MAX_EPISODE_TURNS;

  // Sortiere nach Zeit
  const sorted = [...turns].sort((a, b) => {
    const ta = new Date(a.createdAt || 0).getTime();
    const tb = new Date(b.createdAt || 0).getTime();
    return ta - tb;
  });

  const episodes = [];
  let current = [sorted[0]];

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const curr = sorted[i];
    const prevTime = new Date(prev.createdAt || 0).getTime();
    const currTime = new Date(curr.createdAt || 0).getTime();

    if (currTime - prevTime > maxGapMs || current.length >= maxEpisodeTurns) {
      // Neue Episode
      episodes.push(current);
      current = [curr];
    } else {
      current.push(curr);
    }
  }

  if (current.length > 0) episodes.push(current);
  return episodes;
}

const participantNameCache = new Map(); // workspaceDir → { key, names }

function readNameFromFile(path) {
  try {
    const text = readFileSync(path, "utf8").slice(0, 4000);
    const m = /\*\*Name:\*\*\s*([^\n]+)/.exec(text);
    if (!m) return null;
    const name = m[1].replace(/[*_`]/g, "").trim();
    return name && name !== "—" && name !== "-" ? sliceUtf16Safe(name, 0, 60) : null;
  } catch (_) {
    return null;
  }
}

/**
 * 7.12.40: Teilnehmer heissen wie die Menschen und Agenten, nicht wie
 * grossgeschriebene Woerter. Quelle: `USER.md` (`**Name:** Christian`) und
 * `IDENTITY.md` (`**Name:** Bernd dasBot`) im Workspace, gecacht nach mtime.
 * Rueckfall: "Nutzer" und die Agent-ID.
 */
export function resolveParticipantNames(workspaceDir, { agentId = "agent" } = {}) {
  const fallback = { user: "Nutzer", assistant: agentId || "agent" };
  if (!workspaceDir) return fallback;
  try {
    const userPath = join(workspaceDir, "USER.md");
    const identityPath = join(workspaceDir, "IDENTITY.md");
    const stamp = (path) => { try { return String(statSync(path).mtimeMs); } catch (_) { return "-"; } };
    const key = `${agentId}|${stamp(userPath)}|${stamp(identityPath)}`;
    const cached = participantNameCache.get(workspaceDir);
    if (cached && cached.key === key) return cached.names;
    const names = {
      user: readNameFromFile(userPath) || fallback.user,
      assistant: readNameFromFile(identityPath) || fallback.assistant,
    };
    participantNameCache.set(workspaceDir, { key, names });
    return names;
  } catch (_) {
    return fallback;
  }
}

/**
 * Teilnehmer aus den Sprecherrollen der Turns (plus Personen, die das
 * Modell im Gespraech erkannt hat). Der fruehere Regex auf grossgeschriebene
 * Woerter lieferte Satzanfaenge und Nomen ("Endlich, Aber, Test, Kumpel").
 */
// 7.12.42: participants = wer gesprochen hat; Personen, ueber die gesprochen
// wurde, stehen getrennt in `mentioned` (Bernd 10.09.2026 22:1x: „Erwaehnung
// ≠ Anwesenheit", sonst falsch-positive Treffer bei „wann war X dabei?").
function extractParticipants(turns, { names = null, voiceSpeakers = [] } = {}) {
  const labels = names || { user: "Nutzer", assistant: "agent" };
  const out = [];
  const push = (value) => {
    const v = String(value || "").trim();
    if (v && !out.some((x) => x.toLowerCase() === v.toLowerCase())) out.push(v);
  };
  // In a group the user turns come from several people.
  for (const turn of turns) if (turn.role === "user") push(turn.speakerName || labels.user);
  if (turns.some((t) => t.role === "assistant")) push(labels.assistant);
  for (const speaker of Array.isArray(voiceSpeakers) ? voiceSpeakers : []) push(speaker);
  return out.slice(0, 10);
}

/** Everybody who wrote a user turn, for the model prompt. */
const humanNames = (turns, fallback) => [...new Set(turns.filter((t) => t.role === "user").map((t) => t.speakerName || fallback))];

// Woerter, die in Transkripten vor einem Doppelpunkt stehen, aber keine
// Sprecher sind (Ueberschriften, Metadaten des Bots, Cron-Prosa).
const VOICE_LABEL_STOP = new Set([
  "stimmung", "source", "hinweis", "achtung", "beispiel", "frage", "antwort", "thema",
  "status", "kommentar", "titel", "fazit", "notiz", "update", "ergebnis", "info", "betreff",
  "sprecher", "speaker", "transcript", "audio", "note", "warnung", "tipp", "kurz", "wichtig",
  "zusammenfassung", "link", "quelle", "datum", "uhrzeit", "ort", "name", "nutzer", "user",
]);
const VOICE_LABEL_RE = /(?:^|\n|"\s*|\|\s*|\.\s+|\?\s+|!\s+)([\p{Lu}][\p{Ll}]+(?:[ -][\p{Lu}][\p{Ll}]+)?):\s/gu;

/**
 * 7.12.43: Mitsprecher aus diarisierten Sprachnachrichten. Die STT-Bruecke
 * stellt erkannte Stimmen als `Name: …` vor den Text (`Eva: …`); wer per
 * Stimmprofil erkannt wurde, hat also gesprochen und gehoert zu den
 * Teilnehmern, nicht zu den Erwaehnten (Bernd 10.09.2026 23:3x). Unerkannte
 * Stimmen (`Sprecher 1`) bleiben aussen vor.
 */
export function extractVoiceSpeakers(turns, { names = null } = {}) {
  const own = new Set([names?.user, names?.assistant].filter(Boolean).map((x) => x.toLowerCase()));
  const out = [];
  for (const turn of Array.isArray(turns) ? turns : []) {
    if (turn?.role !== "user") continue;
    const text = String(turn.content || "");
    if (!/\[Audio transcript/i.test(text)) continue;
    for (const match of text.matchAll(VOICE_LABEL_RE)) {
      const name = match[1].trim();
      const lower = name.toLowerCase();
      if (VOICE_LABEL_STOP.has(lower) || VOICE_LABEL_STOP.has(lower.split(/[ -]/)[0])) continue;
      if (own.has(lower)) continue;
      if (!out.some((x) => x.toLowerCase() === lower)) out.push(name);
      if (out.length >= MAX_PEOPLE) break;
    }
  }
  return out;
}

const TOPIC_NOISE = new Set([
  "visible", "thinking", "transcript", "audio", "media", "attached", "caption",
  "nicht", "morgen", "reden", "wieder", "soweit", "brauche", "haben", "hatte",
  "hattest", "werden", "wurde", "wurden", "worden", "koennen", "können", "konnte",
  "machen", "gemacht", "sagen", "gesagt", "gehen", "kommen", "geben", "sehen",
  "wissen", "denke", "glaube", "einfach", "eigentlich", "gerade", "heute",
  "gestern", "jetzt", "dieser", "diese", "dieses", "jener", "keine", "keinen",
  "meine", "meinen", "deine", "deinen", "seine", "seinen", "ihre", "ihren",
  "unsere", "eure", "etwas", "nichts", "alles", "wirklich", "natürlich",
  "vielleicht", "sowieso", "irgendwie", "irgendwas", "okay", "danke", "bitte",
  "hallo", "moin", "servus", "genau", "gerne", "super", "prima", "sicher",
  "wollen", "wollte", "sollen", "sollte", "müssen", "muessen", "musste",
  "dürfen", "duerfen", "würde", "wuerde", "wären", "waere", "wäre", "waren",
  "damit", "dabei", "dafür", "dafuer", "davon", "dazu", "darauf", "darin",
  "welche", "welcher", "welches", "diesem", "diesen", "einem", "einen", "einer",
  "eines", "unter", "ueber", "zwischen", "weiter", "weitere", "anderen",
  "user", "assistant", "agent", "system", "reply", "message", "nachricht",
]);

function cleanTopicText(text) {
  return String(text || "")
    .replace(/\[(?:audio transcript|media attached|user sent media|voice message)[^\]]*\]/gi, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/<[^>]{1,80}>/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/[\p{Extended_Pictographic}]/gu, " ");
}

/**
 * Themen ohne Modell: bevorzugt im Original grossgeschriebene, nicht
 * satzinitiale Woerter (deutsche Nomen), streicht Platzhalter, URLs, Markup,
 * Zahlen und Rauschwoerter. Mit Modell ersetzt `enrichEpisodeNarratively`
 * das Ergebnis durch dessen `topics`.
 */
function extractTopics(turns) {
  const score = new Map();
  const bump = (word, weight) => score.set(word, (score.get(word) || 0) + weight);
  for (const turn of turns) {
    if (turn.role === "tool") continue;
    const text = cleanTopicText(turn.content);
    const sentences = text.split(/[.!?\n]+/);
    for (const sentence of sentences) {
      const tokens = sentence.replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/).filter(Boolean);
      tokens.forEach((token, index) => {
        if (/\d/.test(token) || token.length < 5 || token.length > 30) return;
        const lower = token.toLowerCase();
        if (isStopWord(lower) || TOPIC_NOISE.has(lower)) return;
        const capitalized = /^\p{Lu}\p{Ll}+/u.test(token);
        // Satzanfang zaehlt nicht als Nomen-Indiz.
        bump(lower, capitalized && index > 0 ? 3 : 1);
      });
    }
  }
  return [...score.entries()]
    .filter(([, weight]) => weight >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_TOPICS)
    .map(([w]) => w);
}

function isStopWord(w) {
  const stops = new Set([
    "dass", "weil", "wenn", "dann", "aber", "oder", "und", "mit", "für", "von", "auf",
    "nach", "bei", "über", "unter", "vor", "hinter", "zwischen", "durch", "gegen",
    "ohne", "um", "bis", "seit", "während", "trotz", "wegen", "statt", "trotzdem",
    "jedoch", "dennoch", "also", "somit", "deshalb", "deswegen", "daher", "darum",
    "this", "that", "with", "from", "have", "been", "were", "they", "their", "what",
    "when", "where", "which", "while", "about", "would", "could", "should", "there",
    "here", "than", "then", "them", "these", "those", "very", "just", "only", "also",
    "well", "like", "know", "think", "make", "want", "come", "take", "see", "look",
    "find", "give", "tell", "work", "call", "try", "ask", "need", "feel", "become",
    "leave", "put", "mean", "keep", "let", "begin", "seem", "help", "show", "hear",
    "play", "run", "move", "live", "believe", "bring", "happen", "write", "provide",
    "sit", "stand", "lose", "pay", "meet", "include", "continue", "set", "learn",
    "change", "lead", "understand", "watch", "follow", "stop", "create", "speak",
    "read", "allow", "add", "spend", "grow", "open", "walk", "offer", "remember",
    "love", "consider", "appear", "buy", "wait", "serve", "die", "send", "expect",
    "build", "stay", "fall", "cut", "reach", "kill", "remain", "suggest", "raise",
    "pass", "sell", "require", "report", "decide", "pull", "auch", "noch", "schon",
    "immer", "schon", "mal", "ganz", "sehr", "viel", "mehr", "mich", "dich", "sich",
    "euch", "uns", "mein", "dein", "sein", "ihr", "unser", "euer", "kein", "jeder",
    "alle", "manche", "viele", "wenige", "meiste", "andere", "solche", "welche",
  ]);
  return stops.has(w);
}

/**
 * Emotionaler Ton einer Episode.
 *
 * 7.12.40: Turn-Events tragen keine Valenz (createTurnEvent setzt keine),
 * die Mittelung ueber Turns lieferte deshalb immer Null — und die aelteren
 * Karten mit "fear 0,14" stammten aus winzigen Restwerten. Quelle ist jetzt
 * der Stimmungs-Snapshot der EmotionEngine zum Zeitpunkt des agent_end
 * (`describeMood()`: label, dominant, intensity hoch/mittel/niedrig, details).
 * Dominant nur bei mittel/hoch, sonst neutral; Intensitaet = staerkste
 * Dimension statt Mittel ueber alle.
 */
function computeEpisodeEmotion(turns, mood = null) {
  const tone = {};
  for (const d of EMOTION_DIMENSIONS) tone[d] = 0;
  if (mood && typeof mood === "object" && mood.details && typeof mood.details === "object") {
    for (const d of EMOTION_DIMENSIONS) {
      const v = Number(mood.details[d]);
      tone[d] = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
    }
    const strong = mood.intensity === "hoch" || mood.intensity === "mittel";
    const dominant = strong && EMOTION_DIMENSIONS.includes(mood.dominant) ? mood.dominant : "neutral";
    return { tone, dominant, intensity: Math.max(...EMOTION_DIMENSIONS.map((d) => tone[d])) };
  }
  // Rueckfall: Valenzen an den Turns (aeltere Aufrufer/Tests).
  let count = 0;
  for (const turn of turns) {
    if (!turn.emotionalValence) continue;
    const valence = typeof turn.emotionalValence === "string"
      ? parseSimpleValence(turn.emotionalValence)
      : turn.emotionalValence;
    if (!valence) continue;
    for (const d of EMOTION_DIMENSIONS) tone[d] += valence[d] || 0;
    count++;
  }
  if (count > 0) for (const d of EMOTION_DIMENSIONS) tone[d] /= count;
  const [topDim, topVal] = Object.entries(tone).reduce((a, b) => (a[1] >= b[1] ? a : b), ["neutral", 0]);
  return { tone, dominant: topVal >= 0.25 ? topDim : "neutral", intensity: topVal };
}

export function locationFromSessionKey(sessionKey) {
  const key = String(sessionKey || "");
  const { kind, provider, peerKind } = sessionChatRoute(key);
  // dmScope main and per-peer: the host leaves the channel out for direct chats only.
  if (kind === "direct" || provider === "") return "dm";
  if (kind === "group" || peerKind === "supergroup") return "group";
  if (kind === "channel") return "channel";
  if (/:heartbeat/.test(key)) return "heartbeat";
  if (/:cron/.test(key)) return "cron";
  return "session";
}

function parseSimpleValence(str) {
  if (!str || typeof str !== "string") return null;
  const out = {};
  for (const part of str.split(",")) {
    const [k, v] = part.split(":");
    if (k && v) out[k.trim()] = parseFloat(v.trim()) || 0;
  }
  return out;
}

/**
 * Berechnet die Vividness (Erinnerungs-Stärke) einer Episode.
 */
export function calculateVividness(episode) {
  // Always by 7: episodes from before `disgust` was added keep their rank.
  const intensity = episode.emotionalTone?.emotionalIntensity ||
    Object.values(episode.emotionalTone || {}).reduce((a, b) => a + b, 0) / 7 || 0;

  // Use startTime, then createdAt, then epoch (very old) — never Date.now()
  // because that would make missing-timestamp episodes appear fresh forever.
  const timeAnchor = episode.startTime || episode.createdAt || 0;
  const ageDays = (Date.now() - new Date(timeAnchor).getTime()) / 86400000;
  const recencyBoost = Math.max(0, 1 - ageDays / 30); // 1.0 bei heute, 0 bei 30 Tagen

  const replayCount = episode.replayCount || 0;
  const replayBoost = Math.min(replayCount / 10, 1); // Max +1.0 bei 10 Replays

  const durationMinutes = episode.durationMinutes || 0;
  const durationFactor = Math.min(durationMinutes / 60, 1); // Max +1.0 bei 60 Min

  return intensity * 0.3 + recencyBoost * 0.3 + replayBoost * 0.2 + durationFactor * 0.2;
}

// A failed commit runs again, by then often with more turns. The ID hangs on
// the first turn, so the repeat becomes a revision and not a second episode.
function episodeIdFor(firstTurn) {
  if (!firstTurn?.id) return randomUUID();
  const hex = createHash("sha256").update(`episode\n${firstTurn.id}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Erstellt eine Episode aus einer Gruppe von Turns.
 */
export function createEpisode(turns, opts = {}) {
  if (!turns || turns.length === 0) return null;

  const startTime = new Date(turns[0].createdAt || Date.now());
  const endTime = new Date(turns[turns.length - 1].createdAt || Date.now());
  const durationMs = endTime.getTime() - startTime.getTime();
  const durationMinutes = Math.round(durationMs / 60000);

  const voiceSpeakers = extractVoiceSpeakers(turns, { names: opts.participantNames || null });
  const participants = extractParticipants(turns, { names: opts.participantNames || null, voiceSpeakers });
  const topics = extractTopics(turns);
  const emotion = computeEpisodeEmotion(turns, opts.mood || null);
  const emotionalTone = emotion.tone;

  return {
    id: randomUUID(),
    mentioned: [],
    voiceSpeakers,
    workspaceKey: opts.workspaceKey || turns[0]?.workspaceKey || "default",
    agentId: opts.agentId || turns[0]?.agentId || "default",
    title: opts.title || `Gespräch vom ${startTime.toISOString().slice(0, 10)}`,
    summary: opts.summary || `${turns.length} Turns, ${durationMinutes} Min`,
    startTime: startTime.toISOString(),
    endTime: endTime.toISOString(),
    durationMinutes,
    participants,
    topics,
    memoryIds: opts.memoryIds || turns.map(t => t.id).filter(Boolean),
    emotionalTone,
    emotionalDominant: emotion.dominant,
    emotionalIntensity: emotion.intensity,
    location: opts.location || locationFromSessionKey(opts.sessionKey),
    vaultRestricted: turns.some(turn => restrictedEpisodeSource(turn)
      || classifySensitivityByRules(turn.text || turn.content || "").sensitivity === "confidential"),
    importance: opts.importance || 0.6,
    narrativeArc: opts.narrativeArc || "exploration",
    turningPoint: opts.turningPoint || "",
    vividness: 0, // Wird nach der Berechnung gesetzt
    replayCount: opts.replayCount || 0,
    lastReplayed: opts.lastReplayed || null,
    createdAt: new Date().toISOString(),
    turnCount: turns.length,
    visibility: opts.visibility || {
      scope: "agent_private",
      agentId: opts.agentId || turns[0]?.agentId || "default",
      workspaceIdentity: opts.workspaceKey || turns[0]?.workspaceKey || "",
      ownerUserId: opts.ownerUserId || "",
    },
  };
}

/**
 * Erzeugt narrative Metadaten (Titel, Arc, Wendepunkt) via LLM.
 * Nur für Episoden mit >= MIN_TURNS_FOR_LLM_NARRATIVE Turns.
 * @param {object} episode
 * @param {Array<object>} turns
 * @param {object} llmCfg
 * @param {Function} callLlm
 * @param {object} [opts]
 * @param {string} [opts.agentId]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<object>}
 */
export async function enrichEpisodeNarratively(episode, turns, llmCfg, callLlm, opts = {}) {
  throwIfAborted(opts.signal, "episode extraction aborted");
  if (!turns || turns.length < MIN_TURNS_FOR_LLM_NARRATIVE) {
    return { ...episode, narrativeArc: episode.narrativeArc || "exploration" };
  }

  const names = opts.participantNames || { user: "Nutzer", assistant: episode.agentId || "Agent" };
  // Budget von hinten fuellen: bei einer fortgeschriebenen Episode zaehlen
  // die neuesten Turns, der Anfang darf abgeschnitten sein.
  let budget = ENRICH_TOTAL_CHARS;
  const lines = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (t.role === "tool") continue;
    const speaker = t.role === "user" ? t.speakerName || names.user : names.assistant;
    const text = sliceUtf16Safe(cleanTopicText(t.content).replace(/\s+/g, " ").trim(), 0, ENRICH_TURN_CHARS);
    if (!text) continue;
    const line = `[${speaker}] ${text}`;
    if (line.length > budget) break;
    budget -= line.length;
    lines.unshift(line);
  }
  if (lines.length === 0) return episode;
  const sessionText = lines.join("\n");

  const voiceSpeakers = Array.isArray(episode.voiceSpeakers) ? episode.voiceSpeakers : [];
  const voiceLine = voiceSpeakers.length > 0
    ? `\nPer Stimme erkannte Mitsprecher (haben selbst gesprochen, zählen NICHT als „people"): ${voiceSpeakers.join(", ")}.`
    : "";
  const humans = humanNames(turns, names.user);
  if (humans.length === 0) humans.push(names.user);
  const prompt = `Analysiere das folgende Gespräch zwischen ${humans.map((name) => `${name} (Mensch)`).join(", ")} und ${names.assistant} (Agent) und beschreibe es als Geschichte.${voiceLine}

Gespräch:
${sessionText}

Antworte NUR mit diesem JSON-Format (keine Code-Zäune, kein Text davor oder danach):
{
  "title": "Kurzer, konkreter Titel (max 60 Zeichen, nennt das Thema)",
  "summary": "2-3 Sätze Zusammenfassung: worum ging es, was kam heraus",
  "narrativeArc": "setup-conflict-resolution|exploration|decision|emotional",
  "turningPoint": "Der Wendepunkt oder leer",
  "topics": ["3-5 Themen als deutsche Nomen oder kurze Nominalphrasen, z. B. Schulterschmerzen, Milchsuppe, Gateway-Neustart"],
  "people": ["Personen, ÜBER die gesprochen wurde (abwesend) — ohne ${humans.join(", ")} und ${names.assistant}; sonst leer"],
  "emotion": "Grundstimmung, wie sie im Gespräch spürbar ist — auch bei sachlichem Thema, wenn es jemanden berührt: joy|trust|anticipation|sadness|anger|fear|surprise|disgust; neutral nur, wenn keine Gefühlsregung erkennbar ist",
  "emotionIntensity": "niedrig = klingt an, mittel = prägt Teile des Gesprächs, hoch = bestimmt das Gespräch"
}

Wenn kein klarer Wendepunkt existiert, setze narrativeArc auf "exploration" und turningPoint auf "".`;

  try {
    const agentId = opts.agentId || episode.agentId || "default";
    const callContext = llmCfg?.callContext || {};
    const response = await callLlm(
      [{ role: "user", content: prompt }],
      withLlmCallContext(
        withLlmResultCacheContext(
          { ...llmCfg, maxTokens: 750, temperature: 0 },
          agentId,
          LLM_RESULT_CACHE_PURPOSES.EPISODE_ANALYSIS,
        ),
        callContext.agentId || (typeof callContext.runtimeLlm?.complete === "function" ? undefined : agentId),
        LLM_RESULT_CACHE_PURPOSES.EPISODE_ANALYSIS,
        { runtimeLlm: callContext.runtimeLlm, signal: callContext.signal },
      )
    );
    throwIfAborted(opts.signal, "episode extraction aborted");

    const parsed = parseEpisodeJson(response);
    if (!parsed) return episode;
    return applyEnrichment(episode, parsed, { turns, names });
  } catch (err) {
    throwIfAborted(opts.signal, "episode extraction aborted");
    // The episode stays complete without the model: its turns, times and a title from the text.
    safeWarnLlmFailure(opts.logger, "episodes.llm-narrative", err);
    return episode;
  }
}

/**
 * Nimmt die Modellantwort auch mit Code-Zaun oder Vorspann an — Kimi liefert
 * gern ```json … ```; bis 7.12.39 scheiterte daran jede Anreicherung still.
 */
export function parseEpisodeJson(response) {
  if (typeof response !== "string" || !response.trim()) return null;
  let text = response.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_) { /* weiter unten */ }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_) {
    return null;
  }
}

const NARRATIVE_ARCS = new Set(["setup-conflict-resolution", "exploration", "decision", "emotional"]);

function cleanStringList(value, { max, minLen = 2, maxLen = 60, exclude = [] } = {}) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const lowerExclude = exclude.map((x) => String(x).toLowerCase());
  for (const item of value) {
    if (typeof item !== "string") continue;
    const v = item.replace(/\s+/g, " ").trim();
    if (v.length < minLen || v.length > maxLen || /^[\d\s.,-]+$/.test(v)) continue;
    if (lowerExclude.includes(v.toLowerCase())) continue;
    if (out.some((x) => x.toLowerCase() === v.toLowerCase())) continue;
    out.push(v);
    if (out.length >= max) break;
  }
  return out;
}

const EMOTION_INTENSITY_VALUE = { niedrig: 0.3, mittel: 0.55, hoch: 0.8 };

/**
 * Uebernimmt nur valide Felder: Titel/Summary/Arc/Wendepunkt wie bisher,
 * dazu topics (bis 5), mentioned (bis 5, ohne die beiden Sprecher) und die
 * Gespraechs-Emotion samt Staerke.
 *
 * 7.12.42: Das Modell hat das Gespraech gelesen, die EmotionEngine kennt
 * nur den inneren Zustand des Agenten (Bernds Karte trug „sadness 0,76"
 * fuer einen sachlichen Testabend). Deshalb gilt die Modell-Emotion; die
 * Engine bleibt Rueckfall ohne Modell.
 */
export function applyEnrichment(episode, parsed, { turns = [], names = null } = {}) {
  const title = typeof parsed.title === "string" ? sliceUtf16Safe(parsed.title.replace(/\s+/g, " ").trim(), 0, 80) : "";
  const summary = typeof parsed.summary === "string" ? sliceUtf16Safe(parsed.summary.trim(), 0, 600) : "";
  const arc = NARRATIVE_ARCS.has(parsed.narrativeArc) ? parsed.narrativeArc : "exploration";
  const turningPoint = typeof parsed.turningPoint === "string" ? sliceUtf16Safe(parsed.turningPoint.trim(), 0, 300) : "";
  const topics = cleanStringList(parsed.topics, { max: MAX_TOPICS, maxLen: 40 });
  const voiceSpeakers = Array.isArray(episode.voiceSpeakers) ? episode.voiceSpeakers : [];
  const speakerNames = [...(names ? [...humanNames(turns, names.user), names.assistant] : []), ...voiceSpeakers];
  const mentioned = cleanStringList(parsed.people, { max: MAX_PEOPLE, maxLen: 60, exclude: speakerNames });
  const llmEmotion = typeof parsed.emotion === "string" && LLM_EMOTIONS.has(parsed.emotion.trim().toLowerCase())
    ? parsed.emotion.trim().toLowerCase()
    : null;
  const rawIntensity = typeof parsed.emotionIntensity === "string" ? parsed.emotionIntensity.trim().toLowerCase() : parsed.emotionIntensity;
  let intensity = Number.isFinite(Number(rawIntensity)) ? Math.max(0, Math.min(1, Number(rawIntensity))) : EMOTION_INTENSITY_VALUE[rawIntensity];
  const out = {
    ...episode,
    title: title || episode.title,
    summary: summary || episode.summary,
    narrativeArc: arc,
    turningPoint,
    topics: topics.length > 0 ? topics : episode.topics,
    participants: extractParticipants(turns, { names, voiceSpeakers }),
    mentioned,
  };
  if (llmEmotion) {
    if (llmEmotion === "neutral") {
      out.emotionalDominant = "neutral";
      out.emotionalIntensity = Number.isFinite(intensity) ? Math.min(intensity, 0.3) : 0.1;
    } else {
      if (!Number.isFinite(intensity)) intensity = EMOTION_INTENSITY_VALUE.mittel;
      out.emotionalDominant = llmEmotion;
      out.emotionalIntensity = intensity;
      out.emotionalTone = { ...episode.emotionalTone, [llmEmotion]: Math.max(episode.emotionalTone?.[llmEmotion] || 0, intensity) };
    }
  }
  return out;
}

/**
 * Haupt-Funktion: Extrahiert Episoden aus Turns.
 *
 * @param {Array} turns — Turn-Events
 * @param {Object} opts — { maxGapMinutes, llmCfg, callLlm, workspaceKey, agentId, signal }
 * @param {string} [opts.agentId]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<Array>} — Episoden
 */
export async function extractEpisodesFromTurns(turns, opts = {}) {
  const { episodes } = await extractEpisodesWithState(turns, opts);
  return episodes;
}

function turnSnapshot(turn) {
  return {
    id: turn.id,
    role: turn.role,
    content: sliceUtf16Safe(turn.content || "", 0, ENRICH_TURN_CHARS),
    createdAt: turn.createdAt,
    ...(turn.speakerName ? { speakerName: turn.speakerName } : {}),
  };
}

/**
 * 7.12.40: Episoden werden ueber Turn-Abschluesse hinweg FORTGESCHRIEBEN.
 * Jeder agent_end liefert nur die neuen Turns; bisher wurde daraus jedes Mal
 * eine eigene Zwei-Turn-Episode (Bernd: "Folge-Turns landen nicht in der
 * Karte"). Jetzt haengen neue Turns an der zuletzt geschriebenen Episode,
 * solange die Pause zu ihr unter maxGapMinutes liegt und die Episode nicht
 * voll ist — dieselbe Karte (gleiche id) wird mit allen Turns neu gebaut.
 *
 * @param {Array} turns — neue Turn-Events
 * @param {Object} opts — wie extractEpisodesFromTurns, dazu
 *   `openEpisode` ({ id, endTime, createdAt, vaultPath, turns: [Snapshots] }) aus dem Hook-Zustand
 * @returns {Promise<{episodes: Array, openEpisode: object|null, continuedId: string|null, skippedEpisodedSpans: number}>}
 */
export async function extractEpisodesWithState(turns, opts = {}) {
  throwIfAborted(opts.signal, "episode extraction aborted");
  const fresh = Array.isArray(turns) ? turns.filter((t) => t && typeof t === "object") : [];
  if (fresh.length === 0) {
    return {
      episodes: [],
      openEpisode: opts.openEpisode || null,
      continuedId: null,
      skippedEpisodedSpans: 0,
    };
  }
  const maxGapMs = (opts.maxGapMinutes || EPISODE_MAX_GAP_MINUTES) * 60 * 1000;
  const maxEpisodeTurns = Number.isFinite(opts.maxEpisodeTurns) ? Math.max(1, Math.floor(opts.maxEpisodeTurns)) : MAX_EPISODE_TURNS;

  const open = opts.openEpisode && typeof opts.openEpisode === "object" && Array.isArray(opts.openEpisode.turns) && opts.openEpisode.turns.length > 0
    ? opts.openEpisode
    : null;
  const createdAtOf = (turn) => new Date(turn.createdAt || 0).getTime();
  const openEndAt = open ? new Date(open.endTime || 0).getTime() : NaN;
  const knownIds = new Set(open ? open.turns.map((t) => t.id) : []);
  const novel = open ? fresh.filter((t) => !knownIds.has(t.id)) : fresh;
  // A message sent while the agent was still answering carries its arrival time and
  // so lies before the end of the open episode. Only its start is a lower bound:
  // turns from before it get an episode of their own and never move that start.
  const sameSession = Boolean(open) && (opts.sessionKey || "") === (open.sessionKey || "");
  const openStartAt = sameSession ? Math.min(...open.turns.map(createdAtOf)) : NaN;
  const late = novel.filter((t) => createdAtOf(t) < openStartAt);
  const following = novel.filter((t) => !late.includes(t));
  const firstNewAt = Math.min(...following.map(createdAtOf));
  const inside = following.filter((t) => createdAtOf(t) < openEndAt).length;
  const continueOpen = sameSession
    && following.length > 0
    && Number.isFinite(openEndAt)
    && firstNewAt - openEndAt <= maxGapMs
    && open.turns.length < maxEpisodeTurns
    // The turn limit cuts from the end; it must not push known turns out of their episode.
    && open.turns.length + inside <= maxEpisodeTurns;
  const onlyLate = late.length > 0 && following.length === 0;
  const lateGroups = continueOpen || onlyLate ? groupTurnsIntoEpisodes(late, { ...opts, maxEpisodeTurns }) : [];

  const groups = onlyLate ? lateGroups : [
    ...lateGroups,
    ...groupTurnsIntoEpisodes(continueOpen ? [...open.turns, ...following] : fresh, { ...opts, maxEpisodeTurns }),
  ];
  const episodes = [];
  const participantNames = opts.participantNames
    || resolveParticipantNames(opts.workspaceDir, { agentId: opts.agentId || "agent" });
  // 7.12.55: Bereits episodierte Turns kennt der Aufrufer; ohne die Angabe
  // bleibt es beim bisherigen Verhalten.
  const episodedTurnIds = opts.episodedTurnIds instanceof Set
    ? opts.episodedTurnIds
    : new Set(Array.isArray(opts.episodedTurnIds) ? opts.episodedTurnIds : []);
  let skippedEpisodedSpans = 0;
  let continuedId = null;
  let lastGroupAlreadyEpisoded = false;
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index];
    const continuing = continueOpen && index === lateGroups.length;
    let episode = createEpisode(group, {
      workspaceKey: opts.workspaceKey,
      agentId: opts.agentId,
      participantNames,
      mood: opts.mood || null,
      sessionKey: opts.sessionKey,
    });
    if (!continuing) episode.id = episodeIdFor(group[0]);
    if (continuing) {
      episode = { ...episode, vaultRestricted: episode.vaultRestricted || restrictedEpisodeSource(open), id: open.id, createdAt: open.createdAt || episode.createdAt, continued: true, revision: (Number(open.revision) || 0) + 1 };
      continuedId = open.id;
    }

    // 7.12.55: Spannen, deren Turns alle schon episodiert sind, verwirft der
    // Aufrufer ohnehin (filterAlreadyEpisoded). Bis hierher zahlte jede von
    // ihnen trotzdem einen Modellaufruf — am 12.09.2026 waren das nach einem
    // Turn 15 Anreicherungen für 16 verworfene Spannen. Der Abgleich gehoert
    // vor die Anreicherung.
    const alreadyEpisoded = episodedTurnIds.size > 0
      && group.length > 0
      && group.every((turn) => turn?.id && episodedTurnIds.has(turn.id));
    if (alreadyEpisoded) skippedEpisodedSpans += 1;
    lastGroupAlreadyEpisoded = index === groups.length - 1 && alreadyEpisoded;

    // LLM-basierte narrative Anreicherung
    if (!alreadyEpisoded && group.length >= MIN_TURNS_FOR_LLM_NARRATIVE && opts.llmCfg && opts.callLlm) {
      episode = await enrichEpisodeNarratively(episode, group, opts.llmCfg, opts.callLlm, { ...opts, participantNames });
      throwIfAborted(opts.signal, "episode extraction aborted");
    }

    episode.vividness = calculateVividness(episode);
    throwIfAborted(opts.signal, "episode extraction aborted");
    episodes.push(episode);
  }

  const lastGroup = groups[groups.length - 1];
  const lastEpisode = episodes[episodes.length - 1];
  // A skipped final group is already persisted by the caller. Rebuilding an
  // open state from that group would invent a fresh episode id and make the
  // next continuation append under an episode that was never written. Keep
  // the caller's persisted state, including for mixed new/known groups.
  const openEpisode = lastGroupAlreadyEpisoded || onlyLate
    ? (opts.openEpisode || null)
    : lastEpisode
    ? {
      id: lastEpisode.id,
      sessionKey: opts.sessionKey || "",
      vaultRestricted: restrictedEpisodeSource(lastEpisode),
      endTime: lastEpisode.endTime,
      createdAt: lastEpisode.createdAt,
      revision: lastEpisode.revision || 0,
      vaultPath: continuedId === lastEpisode.id && open ? open.vaultPath || null : null,
      turns: lastGroup.slice(-maxEpisodeTurns).map(turnSnapshot),
    }
    : (opts.openEpisode || null);
  return { episodes, openEpisode, continuedId, skippedEpisodedSpans };
}

/**
 * 7.12.43: Baut eine bestehende Episode aus ihren Turns neu (gleiche id,
 * gleiche Erstellzeit, Fassung +1) — fuer die Nachmigration aelterer Karten
 * auf das aktuelle Schema (`mentioned`, `voice_speakers`, Modell-Emotion).
 */
export async function rebuildEpisode(episode, turns, opts = {}) {
  const sorted = [...turns].sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  if (sorted.length === 0) return null;
  const participantNames = opts.participantNames
    || resolveParticipantNames(opts.workspaceDir, { agentId: opts.agentId || episode.agentId || "agent" });
  let rebuilt = createEpisode(sorted, {
    workspaceKey: episode.workspaceKey,
    agentId: episode.agentId,
    participantNames,
    mood: opts.mood || null,
    location: episode.location,
    importance: episode.importance,
    replayCount: episode.replayCount,
    lastReplayed: episode.lastReplayed,
    visibility: episode.visibility,
  });
  rebuilt = { ...rebuilt, vaultRestricted: rebuilt.vaultRestricted || restrictedEpisodeSource(episode), id: episode.id, createdAt: episode.createdAt || rebuilt.createdAt, revision: (Number(episode.revision) || 0) + 1, rebuilt: true };
  if (sorted.length >= MIN_TURNS_FOR_LLM_NARRATIVE && opts.llmCfg && opts.callLlm) {
    rebuilt = await enrichEpisodeNarratively(rebuilt, sorted, opts.llmCfg, opts.callLlm, { ...opts, participantNames });
    throwIfAborted(opts.signal, "episode rebuild aborted");
  }
  rebuilt.vividness = calculateVividness(rebuilt);
  return rebuilt;
}

function restrictedEpisodeSource(source) {
  // Every user turn is workspace_shared, and the vault is that workspace.
  const agentScope = scope => scope == null || ["agent", "agent_private", "agent-private", "workspace_shared"].includes(scope);
  return source.vaultRestricted || source.sensitivity === "confidential" || source.location === "dm"
    || [source.sessionKey, source.origin?.sessionKey].some(key => locationFromSessionKey(key) === "dm")
    || !agentScope(source.scope) || !agentScope(source.visibility?.scope) || !agentScope(source.origin?.scope)
    || Boolean(source.ownerUserId || source.visibility?.ownerUserId);
}

// The vault belongs to the whole workspace: only a proved group or channel
// may write there. An unknown session could be somebody's direct chat.
const vaultAllowed = episode => ["group", "channel"].includes(episode.location) && !restrictedEpisodeSource(episode);

function singleEpisode(body, id) {
  const ids = body?.match(/^episode_id: .+$/gm);
  return ids?.length === 1 && ids[0] === `episode_id: ${id}`;
}

/**
 * Sucht die Kartendatei einer Episode im Vault (Monatsordner ihres
 * Starttags). Liefert den Pfad nur, wenn die Datei genau diese eine Episode
 * enthaelt — Sammeldateien aelterer Versionen werden nicht ersetzt.
 * @param {object} episode
 * @param {string} workspaceDir
 * @param {string|null} [knownPath] card written for the previous revision, checked before the folder
 * @returns {string|null}
 */
export function findEpisodeCardPath(episode, workspaceDir, knownPath = null) {
  try {
    if (!vaultAllowed(episode)) return null;
    const date = new Date(episode.startTime).toISOString().slice(0, 10);
    const dir = outputDirectory(workspaceDir, ["memory", "episodes", date.slice(0, 4), date.slice(5, 7)], false);
    if (!dir) return null;
    const files = readdirSync(dir).filter(file => file.endsWith(".md"));
    const known = knownPath && realPath(dirname(knownPath)) === dir ? basename(knownPath) : "";
    if (files.includes(known)) files.unshift(known);
    for (const file of files) {
      // The plain search is cheap, the checks of path and checksum are not.
      if (!readFileSync(join(dir, file), "utf8").includes(`episode_id: ${episode.id}`)) continue;
      const path = outputFile(dir, file);
      if (singleEpisode(generatedBody(path), episode.id)) return path;
    }
    return null;
  } catch (_) {
    return null;
  }
}

/**
 * Schreibt eine Episode in den Obsidian-Vault.
 */
export function writeEpisodeToVault(episode, workspaceDir, { replacePath = null } = {}) {
  try {
    const date = new Date(episode.startTime).toISOString().slice(0, 10);
    const year = date.slice(0, 4);
    const month = date.slice(5, 7);
    if (!vaultAllowed(episode)) return { written: false, reason: "scope_disallowed" };

    const slug = episode.title
      .toLowerCase()
      .replace(/[^\wäöüß\s-]/g, "")
      .replace(/\s+/g, "-")
      .slice(0, 60);

    const lines = [];
    lines.push("---");
    lines.push(`episode_id: ${episode.id}`);
    lines.push(`date: ${date}`);
    lines.push(`duration: ${episode.durationMinutes}min`);
    lines.push(`turn_count: ${episode.turnCount}`);
    if (episode.participants?.length > 0) {
      lines.push(`participants: [${episode.participants.map(value => yamlScalar(value)).join(", ")}]`);
    }
    if (episode.voiceSpeakers?.length > 0) {
      lines.push(`voice_speakers: [${episode.voiceSpeakers.map(value => yamlScalar(value)).join(", ")}]`);
    }
    if (episode.mentioned?.length > 0) {
      lines.push(`mentioned: [${episode.mentioned.map(value => yamlScalar(value)).join(", ")}]`);
    }
    if (episode.topics?.length > 0) {
      lines.push(`topics: [${episode.topics.map(value => yamlScalar(value)).join(", ")}]`);
    }
    lines.push(`narrative_arc: ${yamlScalar(episode.narrativeArc)}`);
    if (episode.turningPoint) {
      lines.push(`turning_point: ${yamlScalar(episode.turningPoint)}`);
    }
    lines.push(`vividness: ${episode.vividness.toFixed(2)}`);
    lines.push(`emotional_dominant: ${episode.emotionalDominant}`);
    lines.push(`emotional_intensity: ${episode.emotionalIntensity.toFixed(2)}`);
    lines.push(`importance: ${episode.importance}`);
    lines.push(`created_at: ${episode.createdAt}`);
    lines.push("---");
    lines.push("");
    lines.push(`# ${episode.title}`);
    lines.push("");

    if (episode.summary) {
      lines.push(episode.summary);
      lines.push("");
    }

    // Narrative Sections
    if (episode.narrativeArc === "setup-conflict-resolution") {
      lines.push("## Setup");
      lines.push("*Kontext und Ausgangssituation des Gesprächs.*");
      lines.push("");
      lines.push("## Wendepunkt");
      lines.push(episode.turningPoint || "*Kein klarer Wendepunkt erkannt.*");
      lines.push("");
      lines.push("## Auflösung");
      lines.push("*Ergebnis oder nächste Schritte.*");
      lines.push("");
    } else if (episode.narrativeArc === "decision") {
      lines.push("## Entscheidung");
      lines.push("*Was wurde beschlossen?*");
      lines.push("");
      lines.push("## Begründung");
      lines.push("*Warum wurde diese Entscheidung getroffen?*");
      lines.push("");
    } else if (episode.narrativeArc === "emotional") {
      lines.push("## Emotionale Dynamik");
      lines.push("*Wie entwickelte sich die Stimmung im Gespräch?*");
      lines.push("");
    } else if (!episode.summary || /^\d+ Turns, \d+ Min$/.test(episode.summary)) {
      lines.push("## Verlauf");
      lines.push("*Exploratives Gespräch ohne klaren Arc.*");
      lines.push("");
    }

    // Enthaltene Turns / Memory-Links
    if (episode.memoryIds?.length > 0) {
      lines.push("## Enthaltene Erinnerungen");
      for (const mid of episode.memoryIds.slice(0, 20)) {
        lines.push(`- ${mid}`);
      }
      lines.push("");
    }

    lines.push("---");
    lines.push(`_Episode generiert am ${new Date().toISOString()}${episode.revision ? ` (Fassung ${episode.revision + 1})` : ""}_`);
    const body = lines.join("\n") + "\n";

    if (classifySensitivityByRules(body).sensitivity === "confidential"
      || lines.some(line => classifySensitivityByRules(line).sensitivity === "confidential")) {
      return { written: false, reason: "confidential" };
    }
    const dir = outputDirectory(workspaceDir, ["memory", "episodes", year, month]);
    if (replacePath) {
      if (realPath(dirname(replacePath)) !== dir || !replacePath.endsWith(".md")) throw new Error("Invalid episode path");
      replacePath = outputFile(dir, basename(replacePath));
    }
    const own = path => (existsSync(path) ? generatedBody(path) : null);
    const previous = replacePath ? own(replacePath) : null;
    const replaced = singleEpisode(previous, episode.id);
    // One file per episode. A name taken by another episode, by a collection of
    // an older version or by an edited card stays as it is.
    const names = ["", `-${String(episode.id).replace(/[^\w-]/g, "").slice(0, 8)}`, `-${randomUUID()}`].map(suffix => outputFile(dir, `${date}-${slug}${suffix}.md`));
    const path = names.find(name => !existsSync(name) || singleEpisode(own(name), episode.id));
    publishGenerated(path, body, own(path));
    if (replaced && path !== replacePath && generatedBody(replacePath) === previous) unlinkSync(replacePath);
    return { path, written: true, replaced };
  } catch (err) {
    return { written: false, error: describeError(err) };
  }
}

/**
 * Episodischer Recall: Sucht nach passenden Episoden und liefert
 * die darin enthaltenen Memories.
 *
 * Vorbereitet für Phase 4 (Memory-Graph).
 */
export async function recallEpisodically(query, db, episodes, opts = {}) {
  if (!episodes || episodes.length === 0) return [];

  // Einfache Text-Suche auf Episode-Titeln und Summaries
  const queryLower = query.toLowerCase();
  const scored = episodes.map(ep => {
    const text = `${ep.title} ${ep.summary} ${ep.topics.join(" ")}`.toLowerCase();
    let score = 0;
    if (text.includes(queryLower)) score += 0.5;
    // Topic-Match
    for (const topic of ep.topics) {
      if (queryLower.includes(topic.toLowerCase())) score += 0.3;
    }
    // Participant-Match (Sprecher) und Erwaehnte (schwaecher)
    for (const p of ep.participants || []) {
      if (queryLower.includes(p.toLowerCase())) score += 0.2;
    }
    for (const p of ep.mentioned || []) {
      if (queryLower.includes(p.toLowerCase())) score += 0.1;
    }
    // Vividness-Boost
    score += (ep.vividness || 0) * 0.2;
    return { episode: ep, score: Math.min(score, 1.0) };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, opts.limit || 3).filter(s => s.score > (opts.minScore || 0.2));

  // Für jede Episode: hole verknüpfte Memories
  const enriched = [];
  for (const { episode, score } of top) {
    const memories = [];
    if (db && episode.memoryIds?.length > 0) {
      for (const mid of episode.memoryIds.slice(0, 10)) {
        try {
          // MemoryDB hat keine getById Methode direkt — wir nutzen search mit leerem Vektor
          // oder überspringen für jetzt. In Phase 4 wird das über den Graph gelöst.
          memories.push({ id: mid, placeholder: true });
        } catch (_) {}
      }
    }
    enriched.push({ episode, score, memories });
  }

  return enriched;
}

/** Resolve all sources of an episode before replacing a stored revision.
 * @param {object} episode
 * @param {Map<string,object>} turnsById
 * @param {object[]} allTurns User and assistant turns for legacy window matching
 * @returns {{turns: object[], byWindow: boolean}}
 */
export function episodeRebuildSources(episode, turnsById, allTurns) {
  const ids = Array.isArray(episode.memoryIds) ? episode.memoryIds : [];
  const turns = ids.map(id => turnsById.get(String(id))).filter(Boolean);
  const expected = episode.turnCount || ids.length;
  const missing = { turns: [], byWindow: false };
  if (!expected || turns.length && (turns.length !== ids.length || turns.length !== expected)) return missing;
  if (turns.length) return { turns, byWindow: false };
  // Pre-7.12.44 cards may carry IDs with a different identity basis.
  const from = Date.parse(episode.startTime);
  const to = Date.parse(episode.endTime);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return missing;
  const candidates = allTurns.filter(turn => {
    const time = Date.parse(turn.createdAt);
    return time >= from - 2000 && time <= to + 2000;
  });
  const sessions = new Set(candidates.map(turn => turn.origin?.sessionKey || turn.sessionId));
  if (candidates.length !== expected || sessions.size !== 1 || ![...sessions][0]) return missing;
  if (!candidates.some(turn => Math.abs(Date.parse(turn.createdAt) - from) <= 2000)
      || !candidates.some(turn => Math.abs(Date.parse(turn.createdAt) - to) <= 2000)) return missing;
  return { turns: candidates, byWindow: true };
}
