/**
 * lib/feature-crons-hint.js — the feature-cron setup marker path, the
 * fail-open doctor/status hint derived from it, and the bootstrap script's
 * stdout parser. Was index.js:3254-3275 (featureCronsMarkerPath,
 * getFeatureCronsSetupHint), :287 (its cache) and :3528-3552
 * (parseFeatureCronBootstrapLastPlanCreateCount).
 */

import { join } from "node:path";

import { readJsonSafe, writeJsonAtomic } from "./atomic-file.js";
import { t } from "./i18n.js";
import { PLUGIN_VERSION } from "./plugin-meta.js";

// Feature-cron setup hint cache (see getFeatureCronsSetupHint below), fail-open,
// never throws. Only "done" is kept: a setup run by hand resolves the hint in
// another process.
let _featureCronsDone = false;

/**
 * Path to the feature-cron setup marker file under baseDbPath (user-scoped,
 * same base the plugin already uses for everything else — never a
 * hardcoded system path), so this works identically for root and non-root
 * installs.
 */
export function featureCronsMarkerPath(baseDbPath) {
  return join(baseDbPath, ".feature-crons-setup.json");
}

/**
 * Record a finished setup run over all agents.
 *
 * @param {string} baseDbPath
 * @param {{lastPlanCreateCount: number, postTurnAgents?: string[]}} run
 */
export function recordFeatureCronsSetup(baseDbPath, { lastPlanCreateCount, postTurnAgents = [] }) {
  writeJsonAtomic(featureCronsMarkerPath(baseDbPath), {
    pluginVersion: PLUGIN_VERSION,
    lastRunAt: new Date().toISOString(),
    lastPlanCreateCount,
    ...(postTurnAgents.length > 0 ? { postTurnAgents } : {}),
  }, { pretty: true });
}

/**
 * Doctor/status hint, derived purely from marker contents — never from
 * "have we shown this before" bookkeeping.
 *
 * @param {{pluginVersion?: string, lastPlanCreateCount?: number}|null|undefined} marker
 * @param {string} pluginVersion
 * @param {string} [lang]
 * @returns {string|null}
 */
export function featureCronsHintFromMarker(marker, pluginVersion, lang = "de") {
  const done = marker && typeof marker === "object" && marker.pluginVersion === pluginVersion
    && Number.isFinite(marker.lastPlanCreateCount) && marker.lastPlanCreateCount <= 0;
  return done ? null : t("plur1bus.feature_crons_hint", { lang });
}

/**
 * Fail-open, condition-derived doctor/status
 * hint: does the feature-cron setup marker show anything still worth
 * running? The marker is written by the gateway_start deferred bootstrap
 * and by scripts/setup-feature-crons.mjs itself — this function only
 * *reads* it, it never writes ("checked" and "resolved" must stay
 * distinct signals; see featureCronsHintFromMarker).
 * @param {string} baseDbPath
 * @param {string} [lang]
 * @returns {string|null}
 */
export function getFeatureCronsSetupHint(baseDbPath, lang) {
  if (_featureCronsDone) return null;
  try {
    const hint = featureCronsHintFromMarker(readJsonSafe(featureCronsMarkerPath(baseDbPath), null), PLUGIN_VERSION, lang || "de");
    _featureCronsDone = hint === null;
    return hint;
  } catch (_e) {
    return null;
  }
}

/** Forget the cached hint so the next read re-derives it (after a bootstrap run). */
export function resetFeatureCronsHintCache() {
  _featureCronsDone = false;
}

/**
 * Parse the deferred feature-cron setup script's `--json` stdout into the
 * marker-facing pending count.
 *
 * Rules:
 * - Explicit numeric `lastPlanCreateCount` from the script wins.
 * - Otherwise preserve the legacy normal-path calculation:
 *   failed creates + disabled delivery-needing creates.
 * - If stdout is empty, unparseable, or parses to a non-object, return `1`
 *   so the marker keeps the doctor/status hint visible instead of looking
 *   like a success marker.
 *
 * @param {string} stdout
 * @returns {number}
 */
export function parseFeatureCronBootstrapLastPlanCreateCount(stdout) {
  try {
    const parsed = typeof stdout === "string" && stdout.trim() ? JSON.parse(stdout.trim()) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return 1;
    }
    if (Number.isFinite(parsed.lastPlanCreateCount)) {
      return parsed.lastPlanCreateCount;
    }

    const failedCreates = Array.isArray(parsed.results)
      ? parsed.results.filter((r) => !r?.ok).length
      : 0;
    // Delivery-pflichtige Jobs, die mangels ableitbarem Ziel nur disabled
    // angelegt wurden, gelten weiterhin als "pending": der doctor/status-
    // Hinweis soll sichtbar bleiben, bis der Operator sie aktiviert hat
    // (README verspricht genau das).
    const disabledDeliveryCreates = Array.isArray(parsed.plan?.create)
      ? parsed.plan.create.filter((c) => c?.needsDelivery && c?.enabled === false).length
      : 0;
    return failedCreates + disabledDeliveryCreates;
  } catch (_e) {
    return 1;
  }
}
