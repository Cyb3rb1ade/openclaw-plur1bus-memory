/**
 * lib/media/view.js: the read-only picture of the media space for the control-plane projection and the server-rendered card.
 *
 * Without a `mediaSpace` block the function returns null and imports nothing, so the projection and the page keep their
 * earlier form. With one it reads only what is already in memory: the normalised configuration, the worker's status, the
 * intake's shadow counters (only while the space is enabled, when the capture hook has loaded that module anyway) and the
 * instance snapshot. No probe and no database access; the worker's status lists the small queue directories, like the state line does. The result carries counters and closed
 * states only: no path, no text, no description, no transcript, no URL, no host.
 */

import { describeError } from "../log-redact.js";

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
const word = (value, max = 32) => (typeof value === "string" && /^[A-Za-z0-9_.:-]+$/.test(value) ? value.slice(0, max) : "");
const WORKER_COUNTERS = ["embedded", "rejected", "deferred", "blobMissing", "failed", "dropped"];

/** Counters of an object as a closed, bounded record of non-negative integers. */
function counters(value, keys = null) {
  const out = {};
  if (!isRecord(value)) return out;
  for (const key of keys ?? Object.keys(value).slice(0, 24)) {
    const name = word(key, 40);
    if (name && (keys || Number.isSafeInteger(value[key]))) out[name] = count(value[key]);
  }
  return out;
}

/** Per-endpoint egress and canary states of the instance snapshot (ids and closed states only). */
function endpointStates(snapshot) {
  const endpoints = isRecord(snapshot?.instance) && Array.isArray(snapshot.instance.endpoints) ? snapshot.instance.endpoints : [];
  return endpoints.filter((e) => isRecord(e) && isRecord(e.media)).slice(0, 16).map((e) => {
    const embedding = isRecord(e.media.embedding) ? e.media.embedding : null;
    const description = isRecord(e.media.description) ? e.media.description : null;
    const verified = (modality) => word(embedding?.capabilities?.[modality]?.verified, 24) || null;
    return {
      id: word(e.id, 32) || "—",
      embedding: embedding ? {
        enabled: embedding.enabled !== false, egress: embedding.egress?.acknowledged === true,
        canary: { image: verified("image"), audio: verified("audio") },
      } : null,
      description: description ? { enabled: description.enabled !== false, egress: description.egress?.acknowledged === true } : null,
    };
  });
}

// Profile ids are code-shaped (same shape as the config schema); a path or text is dropped.
const profileId = (value) => (typeof value === "string" && /^[a-z][a-z0-9._-]{0,47}$/.test(value) ? value : null);

/** One read line of the re-embedding: state, restart flag and numbers (no id, no path, no reason text). */
function reembedLine(block, restartRequired) {
  const latest = isRecord(block.latest) ? block.latest : {};
  const register = isRecord(block.register) ? block.register : {};
  const rows = isRecord(latest.plan?.rows) ? latest.plan.rows : {};
  // Rows that stay behind: counted from the discard preview once there is one, else from the plan (rows that do not move).
  const stranded = isRecord(latest.discardPreview?.stranded) ? Object.values(latest.discardPreview.stranded).reduce((sum, n) => sum + count(n), 0) : Math.max(0, count(rows.total) - count(rows.migratable));
  // A failed read (the block's own error, or an unreadable state file) is a code, never "no migration".
  const errorCode = word(isRecord(block.error) ? block.error.code : "", 40) || word(isRecord(latest.error) && !latest.state ? latest.error.code : "", 40) || null;
  return {
    ...(errorCode ? { error: errorCode } : {}),
    state: word(latest.state, 24) || null,
    restartRequired: restartRequired === true,
    epoch: count(register.epoch),
    ...(isRecord(block.profile) ? { profile: {
      activeId: profileId(block.profile.activeId), configuredId: profileId(block.profile.configuredId),
      mismatch: block.profile.mismatch === true, activeMissing: block.profile.activeMissing === true,
    } } : {}),
    retained: Array.isArray(register.retained) ? register.retained.length : 0,
    rows: { total: count(rows.total), migratable: count(rows.migratable) },
    stranded,
  };
}

/**
 * Summary of the media space for the projection.
 * @param {{raw: unknown, worker?: {status: () => object}|null, instanceSnapshot?: object|null, logger?: {debug?: Function}|null, reembed?: object|null, restartRequired?: boolean}} input
 *   raw is the configured `mediaSpace` block (undefined or null: nothing); `reembed` is the block of `lib/media/reembed-status.js` (only for an enabled space).
 * @returns {Promise<null|object>} null without a block; `{invalid: true}` when the block does not normalise.
 */
export async function describeMediaSpace({ raw, worker = null, instanceSnapshot = null, logger = null, reembed = null, restartRequired = false }) {
  if (raw === undefined || raw === null) return null;
  try {
    const { normalizeMediaSpaceConfig } = await import("./config.js");
    const { missingLimits } = await import("./admin.js");
    const live = normalizeMediaSpaceConfig(raw);
    const enabled = live.enabled === true;
    let status = null;
    try { status = enabled ? worker?.status?.() ?? null : null; } catch (error) { logger?.debug?.(`media view worker: ${describeError(error)}`); }
    let shadow = {};
    if (enabled && live.effective.captureMode === "shadow") {
      try { shadow = (await import("../../engine/capture/media-intake.js")).mediaIntakeSnapshot(); } catch (error) { logger?.debug?.(`media view shadow: ${describeError(error)}`); }
    }
    const shadowTotals = {};
    for (const perAgent of Object.values(isRecord(shadow) ? shadow : {})) {
      for (const [key, value] of Object.entries(counters(perAgent))) shadowTotals[key] = (shadowTotals[key] ?? 0) + value;
    }
    return {
      invalid: false,
      enabled,
      mode: enabled ? live.effective.captureMode : "off",
      modalities: { image: live.modalities.image === true, audio: live.modalities.audio === true },
      chatKinds: { direct: live.effective.chatKinds.direct === true, group: live.effective.chatKinds.group === true },
      describe: { enabled: live.effective.describe === true },
      ffmpeg: { enabled: live.transcode.ffmpeg === true },
      limitsMissing: missingLimits(live),
      recall: { mode: live.recall.mode },
      storage: { retentionDays: live.storage.retentionDays, archiveRetentionDays: live.storage.archiveRetentionDays },
      worker: status ? {
        running: status.running === true,
        counters: counters(status.counters, WORKER_COUNTERS),
        agents: (Array.isArray(status.agents) ? status.agents : []).filter(isRecord).slice(0, 32)
          .map((agent) => ({ agentId: word(agent.agentId, 64) || "—", queued: count(agent.queued), describeQueued: count(agent.describeQueued) })),
      } : null,
      shadow: shadowTotals,
      endpoints: endpointStates(instanceSnapshot),
      ...(enabled && isRecord(reembed) ? { reembed: reembedLine(reembed, restartRequired === true) } : {}),
    };
  } catch (error) {
    logger?.debug?.(`media view: ${describeError(error)}`);
    return { invalid: true };
  }
}
