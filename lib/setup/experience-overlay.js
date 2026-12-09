// PLUR1BUS-Erlebnis: prozessweites Overlay fuer einen frisch geschriebenen
// experience-Block.
//
// Ein Config-Write mit `afterWrite.mode = "none"` aktualisiert im Gateway weder
// den Runtime-Snapshot noch einen Reload. `runtime.config.current()` liefert
// danach weiter den alten Stand, bis ein spaeterer Reload ihn erneuert. Damit
// ein Stufenwechsel sofort wirkt, legt der Mutator den geschriebenen Block hier
// ab, zusammen mit einem Fingerabdruck des Host-Werts vor dem Schreiben.
// Jede Gate-Instanz bevorzugt das Overlay, solange der Host noch diesen
// vorherigen Wert liefert, und verwirft es, sobald er etwas anderes liefert
// (er hat den Write uebernommen oder jemand hat von aussen geaendert: der Host
// gewinnt). Das Plugin registriert sich aus mehreren Modulkopien; der Zustand
// liegt deshalb in einem Prozess-Singleton (globalThis), nicht im Modul.

import { getProcessSingleton } from "../process-singleton.js";

const KEY = "plur1bus.experience.overlay.v1";
/** Top-Level-Schluessel der Plugin-Config, die ein Stufenwechsel schreibt. */
export const OVERLAY_KEYS = Object.freeze(["experience", "setupProfile", "featuresConfirmedAt"]);

const isRecord = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const shared = () => getProcessSingleton(KEY, () => ({ generation: 0, overlay: null }));

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(",")}}`;
  return JSON.stringify(value === undefined ? null : value);
}

/**
 * Fingerabdruck der Schluessel, die ein Stufenwechsel schreibt.
 * @param {object|null|undefined} raw Roh-Plugin-Config.
 * @returns {string}
 */
export function fingerprintExperienceKeys(raw) {
  const source = isRecord(raw) ? raw : {};
  return stable(Object.fromEntries(OVERLAY_KEYS.map((key) => [key, source[key] ?? null])));
}

/**
 * Zaehler, der bei jeder Aenderung (Overlay, invalidate) steigt. Gate-Caches
 * aller Instanzen vergleichen ihn und lesen dann neu.
 * @returns {number}
 */
export function experienceGeneration() {
  return shared().generation;
}

/** Verwirft die Caches aller Gate-Instanzen im Prozess. */
export function bumpExperienceGeneration() {
  shared().generation += 1;
}

/**
 * Legt den geschriebenen Block ab.
 * @param {object} options
 * @param {object} options.written Geschriebene Schluessel (experience, setupProfile, featuresConfirmedAt); fehlend heisst: entfernt.
 * @param {string} options.hostBefore Fingerabdruck des Host-Werts vor dem Schreiben.
 */
export function publishExperienceOverlay({ written, hostBefore }) {
  const state = shared();
  state.overlay = { written: Object.freeze({ ...pickKeys(written) }), hostBefore: String(hostBefore) };
  state.generation += 1;
}

function pickKeys(source) {
  const out = {};
  for (const key of OVERLAY_KEYS) if (isRecord(source) && source[key] !== undefined) out[key] = source[key];
  return out;
}

/**
 * Wendet das Overlay auf die Roh-Config des Hosts an, falls es noch gilt.
 * Liefert der Host einen anderen Wert als vor dem Schreiben, wird das Overlay
 * verworfen und der Host-Wert zurueckgegeben.
 * @param {object|null} hostRaw Roh-Plugin-Config laut Host (kann null sein).
 * @param {object|null} [fallback] Basis, wenn der Host nichts liefert.
 * @returns {object|null} hostRaw unveraendert oder eine Kopie mit den Overlay-Schluesseln.
 */
export function applyExperienceOverlay(hostRaw, fallback = null) {
  const state = shared();
  const overlay = state.overlay;
  if (!overlay) return hostRaw;
  if (fingerprintExperienceKeys(hostRaw) !== overlay.hostBefore) {
    if (state.overlay === overlay) {
      state.overlay = null;
      state.generation += 1;
    }
    return hostRaw;
  }
  const base = isRecord(hostRaw) ? hostRaw : (isRecord(fallback) ? fallback : {});
  const merged = { ...base };
  for (const key of OVERLAY_KEYS) delete merged[key];
  return { ...merged, ...overlay.written };
}

/** Nur fuer Tests: Overlay und Zaehler zuruecksetzen. */
export function resetExperienceOverlay() {
  const state = shared();
  state.overlay = null;
  state.generation += 1;
}
