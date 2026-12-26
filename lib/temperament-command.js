/**
 * lib/temperament-command.js — Pure Helpers für /plur1bus temperament.
 *
 * Anzeige der verfügbaren Temperament-Presets und Transformation der
 * geparsten openclaw.json. Datei-I/O und Locking passieren in index.js
 * (analog /plur1bus setup).
 */

import { TEMPERAMENT_PRESETS, DEFAULT_TEMPERAMENTS, configuredTemperament } from "./emotional-state.js";
import { temperamentEntry, withTemperament } from "./agent-temperament.js";

/**
 * Beschreibt ein Preset als Listenzeile.
 */
function describePreset(name, preset) {
  const baseline = preset.baseline
    ? `, Baseline ${Object.entries(preset.baseline).map(([dim, value]) => `${dim}=${value}`).join(" ")}`
    : "";
  return `• ${name} — Sensitivity ${preset.sensitivity}, Decay ×${preset.decayMultiplier}${baseline}`;
}

/**
 * Ermittelt das Label des aktuell wirksamen Temperaments eines Agenten.
 */
function currentTemperamentLabel(agentId, temperamentsCfg) {
  const configured = configuredTemperament(temperamentsCfg, agentId);
  if (configured) return configured.preset || "custom";
  const fallback = Object.hasOwn(DEFAULT_TEMPERAMENTS, agentId) ? DEFAULT_TEMPERAMENTS[agentId] : null;
  if (fallback) {
    const match = Object.entries(TEMPERAMENT_PRESETS).find(([, preset]) =>
      preset.sensitivity === fallback.sensitivity && preset.decayMultiplier === fallback.decayMultiplier);
    return match ? `${match[0]} (Default)` : "default";
  }
  return "ausgewogen (Default)";
}

/**
 * Übersicht: aktuelles Temperament + Preset-Liste + Anleitung.
 *
 * @param {{ agentId: string, temperamentsCfg: object, lang: string }} params
 * @returns {string}
 */
export function renderTemperamentOverview({ agentId, temperamentsCfg = {}, lang = "de" }) {
  const de = lang === "de";
  const current = currentTemperamentLabel(agentId, temperamentsCfg);
  const lines = [
    de ? `🎭 Temperament für ${agentId}: ${current}` : `🎭 Temperament for ${agentId}: ${current}`,
    "",
    de ? "Verfügbare Presets:" : "Available presets:",
    ...Object.entries(TEMPERAMENT_PRESETS).map(([name, preset]) => describePreset(name, preset)),
    "",
    de
      ? "Setzen mit: /plur1bus temperament <preset> (Gateway-Restart nötig)"
      : "Set with: /plur1bus temperament <preset> (gateway restart required)",
  ];
  return lines.join("\n");
}

/**
 * Schreibt ein Preset in eine Kopie der geparsten openclaw.json.
 *
 * @param {object} rawCfg — geparste openclaw.json
 * @param {string} pluginKey — Key unter plugins.entries
 * @param {string} agentId
 * @param {string} presetName
 * @returns {{ ok: true, merged: object } | { error: string }}
 */
export function applyTemperamentToRawConfig(rawCfg, pluginKey, agentId, presetName) {
  // Same entry as the dashboard card writes (deep copy plus name), so the two
  // writers cannot drift apart.
  const entry = temperamentEntry(presetName);
  if (!entry) {
    return { error: `Unbekanntes Preset: ${presetName}. Verfügbar: ${Object.keys(TEMPERAMENT_PRESETS).join(", ")}` };
  }
  const pluginCfg = rawCfg?.plugins?.entries?.[pluginKey]?.config;
  if (!pluginCfg || typeof pluginCfg !== "object") {
    return { error: `Plugin-Config für "${pluginKey}" nicht in openclaw.json gefunden` };
  }
  const merged = structuredClone(rawCfg);
  const target = merged.plugins.entries[pluginKey];
  target.config = withTemperament(target.config, agentId, presetName);
  return { ok: true, merged };
}
