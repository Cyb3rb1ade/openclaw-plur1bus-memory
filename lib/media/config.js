/**
 * lib/media/config.js: normalisation and defaults of the `mediaSpace` block (spec v2 3.2 and 3.3).
 *
 * This module is loaded only after the raw config holds a `mediaSpace` block (dynamic `import()` behind the gate), never
 * statically. It reads nothing, starts nothing and touches no file: it turns the raw block into a frozen object or throws a
 * TypeError that names the config path. Nothing is guessed and no value is repaired silently.
 *
 * Two kinds of values (spec 3.3): measured thresholds (relative gate, minScore, maxSlots, arm timeout, warm window) stay `null`
 * until the first measurement run; operating limits (file, blob and store sizes, audio length, pixels, describe rate) are set by
 * the administrator. `capture.mode: "on"` is refused without the operating limits and `capture.sinceMs`, `recall.mode: "on"` without the thresholds.
 * `enabled: false` makes every mode, chat kind and storage switch ineffective: read them from `effective`.
 */

/** Modes of capture and recall. `shadow` counts or logs only. */
export const MEDIA_MODES = Object.freeze(["off", "shadow", "on"]);
/** Default days a deleted medium stays in the archive (owner decision O-28). */
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 30;
/** Hard ceiling for media documents in the rerank window (decision B-19). */
export const MAX_RERANK_DOCS = 4;

const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const fail = (path, message) => { throw new TypeError(`mediaSpace${path ? `.${path}` : ""} ${message}`); };

function section(raw, key, allowed) {
  const value = raw[key] === undefined ? {} : raw[key];
  if (!isRecord(value)) fail(key, "must be an object");
  for (const name of Object.keys(value)) if (!allowed.includes(name)) fail(key, `unknown key ${name}`);
  return value;
}

function readBool(value, path, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") fail(path, "must be a boolean");
  return value;
}

function readInt(value, path, [min, max], fallback) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(path, `must be an integer of ${min} to ${max}`);
  return value;
}

function readNumber(value, path, [min, max], { exclusiveMin = false } = {}) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value > max || (exclusiveMin ? value <= min : value < min)) {
    fail(path, `must be a number ${exclusiveMin ? "above" : "of at least"} ${min} and at most ${max}`);
  }
  return value;
}

function readMode(value, path) {
  if (value === undefined) return "off";
  if (!MEDIA_MODES.includes(value)) fail(path, `must be one of ${MEDIA_MODES.join(", ")}`);
  return value;
}

function readFfmpegPath(value, path) {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value) || !/^([/\\]|[A-Za-z]:[/\\])/.test(value)
    || value.split(/[\\/]/).includes("..")) fail(path, "must be an absolute path without control characters or `..`");
  return value;
}

/**
 * Normalise the `mediaSpace` block of the plugin config.
 * @param {unknown} raw The block as configured, or undefined/null (everything off).
 * @returns {Readonly<object>} Frozen configuration: `configured`, `enabled`, `modalities`, `capture`, `blob`, `transcode`, `describe`,
 *   `recall`, `storage`, `reconcile` and `effective` (the values that count: modes, chat kinds, snapshot and archive retention are
 *   only in effect while `enabled` is true). Thresholds and limits not set are `null`.
 * @throws {TypeError} For any invalid or inconsistent value; the message names the config path, never a value.
 */
export function normalizeMediaSpaceConfig(raw) {
  const configured = raw !== undefined && raw !== null;
  if (configured && !isRecord(raw)) fail("", "must be an object");
  const block = configured ? raw : {};
  for (const key of Object.keys(block)) {
    if (!["enabled", "modalities", "capture", "blob", "transcode", "describe", "recall", "storage", "reconcile"].includes(key)) fail("", `unknown key ${key}`);
  }
  const enabled = readBool(block.enabled, "enabled", false);

  const mod = section(block, "modalities", ["image", "audio"]);
  const modalities = { image: readBool(mod.image, "modalities.image", false), audio: readBool(mod.audio, "modalities.audio", false) };

  const cap = section(block, "capture", ["mode", "sinceMs", "chatKinds", "maxFileBytes", "maxAudioSeconds", "maxImagePixels", "queueCap", "maxAttempts"]);
  const kinds = cap.chatKinds === undefined ? {} : cap.chatKinds;
  if (!isRecord(kinds)) fail("capture.chatKinds", "must be an object");
  for (const name of Object.keys(kinds)) if (name !== "direct" && name !== "group") fail("capture.chatKinds", `unknown key ${name} (channels and unknown chats are never taken)`);
  const capture = {
    mode: readMode(cap.mode, "capture.mode"),
    sinceMs: readInt(cap.sinceMs, "capture.sinceMs", [0, Number.MAX_SAFE_INTEGER], null),
    chatKinds: Object.freeze({ direct: readBool(kinds.direct, "capture.chatKinds.direct", true), group: readBool(kinds.group, "capture.chatKinds.group", false) }),
    maxFileBytes: readInt(cap.maxFileBytes, "capture.maxFileBytes", [1, 1_073_741_824], null),
    maxAudioSeconds: readInt(cap.maxAudioSeconds, "capture.maxAudioSeconds", [1, 86_400], null),
    maxImagePixels: readInt(cap.maxImagePixels, "capture.maxImagePixels", [1, 1_000_000_000], null),
    queueCap: readInt(cap.queueCap, "capture.queueCap", [1, 100_000], 200),
    maxAttempts: readInt(cap.maxAttempts, "capture.maxAttempts", [1, 20], null),
  };

  const blobRaw = section(block, "blob", ["imageMaxEdgePx", "maxBlobBytes", "maxStoreBytes"]);
  const blob = {
    imageMaxEdgePx: readInt(blobRaw.imageMaxEdgePx, "blob.imageMaxEdgePx", [64, 8192], 1024),
    maxBlobBytes: readInt(blobRaw.maxBlobBytes, "blob.maxBlobBytes", [1, 1_073_741_824], null),
    maxStoreBytes: readInt(blobRaw.maxStoreBytes, "blob.maxStoreBytes", [1, 1_099_511_627_776], null),
  };

  const tr = section(block, "transcode", ["ffmpeg", "ffmpegPath"]);
  const transcode = { ffmpeg: readBool(tr.ffmpeg, "transcode.ffmpeg", false), ffmpegPath: readFfmpegPath(tr.ffmpegPath, "transcode.ffmpegPath") };

  const de = section(block, "describe", ["enabled", "maxPerHour"]);
  const describe = { enabled: readBool(de.enabled, "describe.enabled", false), maxPerHour: readInt(de.maxPerHour, "describe.maxPerHour", [1, 100_000], null) };

  const rc = section(block, "recall", ["mode", "maxRerankDocs", "rerankDocChars", "maxSlots", "relativeGate", "minScore", "armTimeoutMs", "warmWindowMs"]);
  const ms = rc.minScore === undefined ? {} : rc.minScore;
  if (!isRecord(ms)) fail("recall.minScore", "must be an object");
  for (const name of Object.keys(ms)) if (name !== "image" && name !== "audio") fail("recall.minScore", `unknown key ${name}`);
  const recall = {
    mode: readMode(rc.mode, "recall.mode"),
    maxRerankDocs: readInt(rc.maxRerankDocs, "recall.maxRerankDocs", [0, MAX_RERANK_DOCS], MAX_RERANK_DOCS),
    rerankDocChars: readInt(rc.rerankDocChars, "recall.rerankDocChars", [1, 1400], 300),
    maxSlots: readInt(rc.maxSlots, "recall.maxSlots", [1, 20], null),
    relativeGate: readNumber(rc.relativeGate, "recall.relativeGate", [0, 1], { exclusiveMin: true }),
    minScore: Object.freeze({ image: readNumber(ms.image, "recall.minScore.image", [-1, 1]), audio: readNumber(ms.audio, "recall.minScore.audio", [-1, 1]) }),
    armTimeoutMs: readInt(rc.armTimeoutMs, "recall.armTimeoutMs", [50, 60_000], null),
    warmWindowMs: readInt(rc.warmWindowMs, "recall.warmWindowMs", [1000, 86_400_000], null),
  };

  const st = section(block, "storage", ["retentionDays", "archiveRetentionDays", "snapshot"]);
  const storage = {
    retentionDays: readInt(st.retentionDays, "storage.retentionDays", [1, 36_500], null),
    archiveRetentionDays: readInt(st.archiveRetentionDays, "storage.archiveRetentionDays", [1, 3650], DEFAULT_ARCHIVE_RETENTION_DAYS),
    snapshot: readBool(st.snapshot, "storage.snapshot", true),
  };

  const rec = section(block, "reconcile", ["enabled"]);
  const reconcile = { enabled: readBool(rec.enabled, "reconcile.enabled", false) };

  // Consistency (spec 3.3). Refused whether or not the block is enabled: a config that contradicts itself is not repaired.
  if (capture.mode === "on") {
    // sinceMs (time of activation) is stamped by the administrator action; a hand-edited config without it would take the whole session backlog.
    const missing = [["capture.sinceMs", capture.sinceMs], ["capture.maxFileBytes", capture.maxFileBytes], ["blob.maxBlobBytes", blob.maxBlobBytes], ["blob.maxStoreBytes", blob.maxStoreBytes],
      ...(modalities.audio ? [["capture.maxAudioSeconds", capture.maxAudioSeconds]] : []),
      ...(modalities.image ? [["capture.maxImagePixels", capture.maxImagePixels]] : [])].filter(([, value]) => value === null).map(([name]) => name);
    if (missing.length) fail("capture.mode", `on needs ${missing.join(", ")}`);
  }
  if (describe.enabled && describe.maxPerHour === null) fail("describe.maxPerHour", "is required while describe.enabled is true");
  if (recall.mode === "on") {
    if (recall.maxRerankDocs === 0) fail("recall.maxRerankDocs", "must not be 0 while recall.mode is on");
    const missing = [["recall.maxSlots", recall.maxSlots], ["recall.relativeGate", recall.relativeGate],
      ...(modalities.image ? [["recall.minScore.image", recall.minScore.image]] : []),
      ...(modalities.audio ? [["recall.minScore.audio", recall.minScore.audio]] : [])].filter(([, value]) => value === null).map(([name]) => name);
    if (missing.length) fail("recall.mode", `on needs the measured thresholds ${missing.join(", ")}`);
  }

  const effective = Object.freeze({
    captureMode: enabled ? capture.mode : "off",
    recallMode: enabled ? recall.mode : "off",
    chatKinds: Object.freeze({ direct: enabled && capture.chatKinds.direct, group: enabled && capture.chatKinds.group }),
    describe: enabled && describe.enabled,
    reconcile: enabled && reconcile.enabled,
    snapshot: enabled ? storage.snapshot : true,
    archiveRetentionDays: enabled ? storage.archiveRetentionDays : null,
  });

  return Object.freeze({
    configured, enabled,
    modalities: Object.freeze(modalities),
    capture: Object.freeze(capture),
    blob: Object.freeze(blob),
    transcode: Object.freeze(transcode),
    describe: Object.freeze(describe),
    recall: Object.freeze(recall),
    storage: Object.freeze(storage),
    reconcile: Object.freeze(reconcile),
    effective,
  });
}
