"use strict";
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

function valence(details) {
  if (!details || typeof details !== "object") return null;
  return (details.joy ?? 0) + (details.trust ?? 0) + (details.anticipation ?? 0)
       - (details.sadness ?? 0) - (details.disgust ?? 0) - (details.anger ?? 0)
       - (details.fear ?? 0);
}

function trendLabel(cur, prev, threshold = 0.05) {
  if (prev === null || prev === undefined) return "→ (unbekannt)";
  const delta = cur - prev;
  if (delta > threshold) return "↗ (steigend)";
  if (delta < -threshold) return "↘ (fallend)";
  return "→ (stabil)";
}

const TREND_WORD = { "↗": "steigend", "↘": "fallend", "→": "stabil" };

function buildMoodBlock(state, prevState = null) {
  const label = state.label || "";
  if (!label) return null;
  const nuances = Array.isArray(state.nuances) && state.nuances.length > 0
    ? `, ${state.nuances.join(", ")}`
    : "";
  const intensity = state.intensity || "niedrig";

  // v6.9: PLUR1BUS schreibt ein eigenes trend-Feld — direkt nutzen.
  // Fallback für alte Dateien: valence-Vergleich mit prev-Snapshot.
  const TREND_MAP = { steigend: "↗ (steigend)", fallend: "↘ (fallend)", stabil: "→ (stabil)" };
  let trend = TREND_MAP[state.trend] || null;
  if (!trend) {
    const curV = valence(state.details);
    const prevV = prevState ? valence(prevState.details) : null;
    trend = curV !== null ? trendLabel(curV, prevV) : "→ (unbekannt)";
  }
  const trendWord = TREND_WORD[trend.split(" ")[0]] || "unbekannt";

  // Bewusst KEIN Event-Framing ("[Stimmungs-Update]"): Der Block beschreibt
  // ambienten Hintergrundzustand. Event-Framing hat Agenten dazu verleitet,
  // echte User-Nachrichten als "Stimmungs-Update vom Cron" zu deuten und mit
  // NO_REPLY zu beantworten (Incident 2026-07-02, Bernd).
  //
  // 1.1.0 (2026-09-10): keine sichtbare Stimmungszeile mehr. Bis dahin
  // verlangte der Block `<i>Stimmung: …</i>` als erste Zeile jeder Antwort;
  // die Stimmung soll nur Ton und Duktus färben und auf Nachfrage
  // benennbar sein — so wie Menschen ihre Laune auch nicht bei jeder
  // Antwort ansagen. Deckt sich mit der Ton-Direktive von PLUR1BUS
  // (lib/mood-style-directive.js: "Nenne deine Stimmung nicht als Label").
  return [
    "[Hintergrund: emotionaler Zustand]",
    "Dies ist ambienter Hintergrundzustand — kein Event, keine Nachricht, kein eigener Anlass zu antworten.",
    "Die eigentliche eingehende Nachricht steht separat am Ende des Prompts und stammt vom dort genannten Absender.",
    `Aktuelle Stimmung: ${label}${nuances}, Intensität ${intensity}. Trend: ${trend}.`,
    "Lass diese Stimmung nur deinen Ton, Duktus und deine Wortwahl färben. Schreibe sie NICHT als Statuszeile, Label oder Vorspann in deine Antwort und erwähne sie nicht unaufgefordert.",
    `Fragt dich jemand nach deiner Stimmung oder Laune, gib ehrlich und in eigenen Worten Auskunft (Grundlage: ${label}${nuances}, ${intensity}, Tendenz ${trendWord}).`,
    "Priorisiere weiterhin Nutzerauftrag, Fakten und Sicherheit.",
    "[/Hintergrund]",
  ].join("\n");
}

// Skip before touching mood files: the incoming owner supplies one congruent directive.
function hasActiveJevOwner(api, agentId) {
  const hostConfig = typeof api.runtime?.config?.current === "function" ? api.runtime.config.current() : api.config;
  const settings = hostConfig?.plugins?.entries?.["memory-lancedb-namespaced"]?.config?.emotion?.jev;
  if (settings && (settings.enabled !== true || settings.mode !== "active")) return false;
  if (settings?.agents && Object.hasOwn(settings.agents, agentId)) return settings.agents[agentId] === true;
  // The config may spell the agent differently; the runtime holds the host's ids.
  const shared = globalThis[Symbol.for("plur1bus.jev-emotion-runtime.v1")];
  return [...(shared?.scopes?.values() || [])].some(scope => scope.enabled?.has(agentId));
}

function register(api) {
  api.on("before_prompt_build", async (_event, ctx) => {
    try {
      if (hasActiveJevOwner(api, ctx?.agentId)) return;
      const workspaceDir = ctx?.workspaceDir;
      if (!workspaceDir) return;
      let state;
      try {
        state = JSON.parse(readFileSync(join(workspaceDir, ".emotional-state.json"), "utf8"));
      } catch {
        return;
      }
      if (!state?.label) return;
      let prevState = null;
      try {
        prevState = JSON.parse(readFileSync(join(workspaceDir, ".emotional-state-prev.json"), "utf8"));
      } catch {
        // prev state absent or unreadable — trend will be "unbekannt"
      }
      const block = buildMoodBlock(state, prevState);
      if (!block) return;
      return { prependContext: block };
    } catch {
      return;
    }
  });
}

module.exports = register;
module.exports.default = register;
module.exports._valence = valence;
module.exports._trendLabel = trendLabel;
