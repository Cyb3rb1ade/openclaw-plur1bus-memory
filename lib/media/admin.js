/**
 * lib/media/admin.js: administrator operations and status of the media space (spec v2 chapter 10, package B1-10).
 *
 * Loaded only by a dynamic `import()` from `adapter/openclaw/register-media-api.js`, and only when a gateway method of the media space
 * is called. Reads show counters and states, never content, paths or message texts. Writes run behind the config writer and the
 * Gateway scope `operator.admin`; nothing here is reachable from chat.
 *
 * A config write does not change the running engine: `mediaSpace` is read when the engine is built. Every write therefore reports
 * `restartRequired: true` until the gateway restarts, and status says so.
 */

import { normalizeMediaSpaceConfig } from "./config.js";
import { detectFfmpeg, probeFfmpegOggOpus } from "./transcode.js";
import { MEDIA_QUEUE_CAP, clearMediaJobs, countMediaJobs, countMediaQueueFull, listMediaJobs, listMediaQueueAgents, resetMediaJobAttempts } from "./queue.js";
import { safeAgentId } from "../sql-safety.js";
import { safeDebug, safeWarn } from "../safe-logging.js";

/** Operating limits `capture.mode: on` needs (spec 3.3), by the key the administrator passes. */
export const LIMIT_KEYS = Object.freeze({
  maxFileBytes: ["capture", "maxFileBytes"],
  maxAudioSeconds: ["capture", "maxAudioSeconds"],
  maxImagePixels: ["capture", "maxImagePixels"],
  maxBlobBytes: ["blob", "maxBlobBytes"],
  maxStoreBytes: ["blob", "maxStoreBytes"],
});

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const reject = (code, extra = {}) => Object.assign(new Error(code), { rejection: { code, ...extra } });

/**
 * Operating limits still missing for `capture.mode: on`.
 * @param {object} normalized Normalised `mediaSpace` config.
 * @returns {string[]} Limit keys (`maxFileBytes`, ...).
 */
export function missingLimits(normalized) {
  const missing = [];
  if (normalized.capture.maxFileBytes === null) missing.push("maxFileBytes");
  if (normalized.blob.maxBlobBytes === null) missing.push("maxBlobBytes");
  if (normalized.blob.maxStoreBytes === null) missing.push("maxStoreBytes");
  if (normalized.modalities.audio && normalized.capture.maxAudioSeconds === null) missing.push("maxAudioSeconds");
  if (normalized.modalities.image && normalized.capture.maxImagePixels === null) missing.push("maxImagePixels");
  return missing;
}

/** What forgetting a text did to the media of its messages: a memory merged from several takes all of theirs along. `outcome` is the result or the error. */
function forgottenMedia(outcome) {
  if (!outcome?.media) return {};
  const { snapshots: _snapshots, taken: _taken, ...media } = outcome.media;
  return { media };
}

/** Of several forgotten texts an earlier one can name a medium as kept that a later one took along. */
function withoutTaken({ media, ...entry }, taken) {
  const kept = media?.kept?.filter((id) => !taken.has(id));
  if (!media || kept?.length === media.kept?.length) return { ...entry, ...(media ? { media } : {}) };
  const { kept: _kept, ...rest } = media;
  return { ...entry, media: { ...rest, ...(kept.length > 0 ? { kept } : {}) } };
}

/** Closed failure class of a queued job: the stored reason is free text and never leaves this function as such. */
const failureClass = (value) => (typeof value === "string" && /^[a-z0-9_-]{1,40}$/.test(value) ? value : value ? "other" : "");

/**
 * Create the administrator surface of the media space.
 * @param {object} deps
 * @param {() => unknown} deps.liveConfig Raw `mediaSpace` block the engine runs with (undefined without one).
 * @param {{updateMediaSpace: Function}|null} deps.writer Config writer; null while the host offers none.
 * @param {string} deps.baseDbPath Base database path (the queue lives below it).
 * @param {() => object|null} [deps.worker] Media worker (`status()`, `retryNow`), or null.
 * @param {() => object|null} [deps.instance] Instance handle (`snapshot()`, `probe()`).
 * @param {() => Promise<object|null>} [deps.lifecycle] Media lifecycle (`lib/media/delete.js`), or null while the media space is off.
 * @param {(agentId: string) => Promise<string>} [deps.workspaceDirOf] Workspace of an agent (audit log of a delete).
 * @param {() => string} [deps.archiveDir] Archive root.
 * @param {() => {stateDir: string, snapshotsDir?: string}|null} [deps.snapshots] Where the snapshots live.
 * @param {(q: {agentId: string, sourceMessageId: string}) => Promise<string[]>} [deps.findLinkedText] Text rows of one source message.
 * @param {(q: {agentId: string, id: string}) => Promise<object>} [deps.forgetText] `/forget` of one text row. Its `media` (`forgetLinkedMedia` in
 *   `engine/memory-ops/write.js`), on the error too when only the audit line is missing, tells what became of the media.
 * @param {() => Promise<object|null>} [deps.reembed] The media re-embedding runtime (`lib/media/reembed-runtime.js`), or null without a media space.
 * @param {() => Promise<string|null>|string|null} [deps.reembedRunningId] Id of the media migration whose copy job runs in this process, or null.
 * @param {() => Record<string, Record<string, number>>} [deps.shadowCounters] Shadow counters of the intake, per agent.
 * @param {() => Promise<boolean>|boolean} [deps.restartRequired] True when the media room register moved past the epoch the store was built with (B1-13).
 * @param {() => number} [deps.now]
 * @param {object|null} [deps.logger]
 * @returns {{status: Function, queueView: Function, apply: Function, restartRequired: () => boolean}}
 */
export function createMediaAdmin(deps) {
  const now = deps.now ?? Date.now;
  const logger = deps.logger ?? null;
  let changed = false;

  function liveNormalized() {
    try {
      return normalizeMediaSpaceConfig(deps.liveConfig());
    } catch (error) {
      safeDebug(logger, "media.admin.config", error);
      return null;
    }
  }

  /** Rewrite the stored block through `edit(clone, note, configured)`; `edit` returns the next block or throws `reject(...)`. The result is validated first. */
  async function writeBlock(edit) {
    if (typeof deps.writer?.updateMediaSpace !== "function") throw reject("config_write_unavailable");
    let meta = {};
    const stored = await deps.writer.updateMediaSpace((current) => {
      const next = edit(structuredClone(isRecord(current) ? current : {}), (value) => { meta = { ...meta, ...value }; }, current !== undefined && current !== null);
      try {
        normalizeMediaSpaceConfig(next);
      } catch (error) {
        throw reject("denied_value", { detail: String(error?.message ?? "invalid").slice(0, 200) });
      }
      return next;
    });
    changed = true;
    return { stored, meta };
  }

  /** Shadow counters of the intake: the module is cached when a capture ran; without the block nothing is imported. */
  async function shadow() {
    if (typeof deps.shadowCounters === "function") return deps.shadowCounters();
    try {
      return (await import("../../engine/capture/media-intake.js")).mediaIntakeSnapshot();
    } catch (error) {
      safeDebug(logger, "media.admin.shadow", error);
      return {};
    }
  }

  const agentIds = () => {
    try { return listMediaQueueAgents(deps.baseDbPath); } catch (error) { safeDebug(logger, "media.admin.agents", error); return []; }
  };
  const agentOf = (value) => (value === undefined ? undefined : safeAgentId(value));

  /**
   * Counters, states and the effective configuration. No content, no path, no text.
   * @returns {Promise<object>}
   */
  async function status() {
    const live = liveNormalized();
    const worker = deps.worker?.() ?? null;
    const ffmpegCfg = live?.transcode ?? { ffmpeg: false, ffmpegPath: "" };
    const detected = detectFfmpeg({ ffmpegPath: ffmpegCfg.ffmpegPath || undefined });
    const instance = (() => {
      try { return deps.instance?.()?.snapshot?.() ?? null; } catch (error) { safeDebug(logger, "media.admin.instance", error); return null; }
    })();
    const inst = instance?.instance ?? null;
    // A switched media generation applies with the next start: the register moved past the epoch the store was built with (B1-13).
    let registerMoved = false;
    try { registerMoved = (await deps.restartRequired?.()) === true; } catch (error) { safeDebug(logger, "media.admin.restart", error); }
    const queued = Object.fromEntries(agentIds().map((id) => [id, countMediaJobs(deps.baseDbPath, id)]));
    const queueFull = Object.fromEntries(agentIds().map((id) => [id, countMediaQueueFull(deps.baseDbPath, id)]));
    const queueCap = live?.capture.queueCap ?? MEDIA_QUEUE_CAP;
    // The re-embedding block exists only for an enabled space; its module is imported then and never otherwise.
    let reembed;
    if (live?.enabled === true) {
      try {
        const { readReembedStatus } = await import("./reembed-status.js");
        reembed = readReembedStatus({
          baseDbPath: deps.baseDbPath, builtEpoch: deps.builtEpoch?.() ?? null, builtRoom: deps.builtRoom?.() ?? null, sealed: deps.sealed?.() === true,
          queue: { waiting: Object.values(queued).reduce((sum, n) => sum + n, 0), cap: queueCap, full: Object.values(queueFull).reduce((sum, n) => sum + n, 0) },
          profile: deps.profileState?.() ?? null, targets: (await deps.reembedTargets?.()) ?? [], runningId: (await deps.reembedRunningId?.()) ?? null,
        });
      } catch (error) {
        safeDebug(logger, "media.admin.reembed-status", error);
        reembed = { configured: true, error: { code: "failed" } };
      }
    }
    return {
      ok: true,
      configured: live?.configured ?? false,
      enabled: live?.enabled ?? false,
      ...(reembed ? { reembed } : {}),
      restartRequired: changed || registerMoved,
      config: live ? {
        modalities: { ...live.modalities },
        capture: { mode: live.effective.captureMode, chatKinds: { ...live.effective.chatKinds }, sinceMs: live.capture.sinceMs },
        recall: { mode: live.effective.recallMode },
        describe: { enabled: live.effective.describe, maxPerHour: live.describe.maxPerHour },
        transcode: { ffmpeg: live.transcode.ffmpeg },
        storage: { retentionDays: live.storage.retentionDays, archiveRetentionDays: live.effective.archiveRetentionDays, snapshot: live.effective.snapshot },
        limits: {
          maxFileBytes: live.capture.maxFileBytes, maxAudioSeconds: live.capture.maxAudioSeconds, maxImagePixels: live.capture.maxImagePixels,
          maxBlobBytes: live.blob.maxBlobBytes, maxStoreBytes: live.blob.maxStoreBytes, missing: missingLimits(live),
        },
        reconcile: live.effective.reconcile,
      } : null,
      worker: worker ? (() => { const s = worker.status(); return { running: s.running, capture: s.capture, counters: s.counters, agents: s.agents }; })() : null,
      shadow: await shadow(),
      ffmpeg: { enabled: ffmpegCfg.ffmpeg, available: detected.available, source: detected.source },
      instance: inst ? {
        uses: { mediaEmbedding: inst.uses?.mediaEmbedding ?? "off", imageDescription: inst.uses?.imageDescription ?? "off" },
        endpoints: (inst.endpoints ?? []).filter((endpoint) => endpoint.media).map((endpoint) => ({
          id: endpoint.id, host: endpoint.host, state: endpoint.state, backend: ["llama-server", "litert-lm", "other"].includes(endpoint.backend) ? endpoint.backend : "other", media: endpoint.media,
        })),
        slots: (inst.local ?? []).filter((slot) => slot.slot === "media" || slot.slot === "vision").map((slot) => ({
          slot: slot.slot, state: slot.state, slotState: slot.slotState, model: slot.model,
        })),
      } : null,
      queued,
      // Media the queue refused at the cap since this start (not taken): numbers only.
      queueFull,
      queueCap,
    };
  }

  /**
   * Waiting jobs without paths, session keys or texts.
   * @param {{agent?: string, limit?: number}} [query]
   * @returns {Promise<object>}
   */
  async function queueView({ agent, limit = 50 } = {}) {
    const ids = agent ? [agentOf(agent)] : agentIds();
    const agents = ids.map((agentId) => ({
      agentId,
      total: countMediaJobs(deps.baseDbPath, agentId),
      jobs: listMediaJobs(deps.baseDbPath, agentId, { limit: Math.min(limit, 200), logger }).map((job) => ({
        id: job.id, kind: job.kind === "audio" ? "audio" : "image", attempts: Number(job.attempts) || 0,
        lastFailure: failureClass(job.lastFailure), enqueuedAt: Number(String(job.file ?? "").slice(0, 13)) || null,
      })),
    }));
    return { ok: true, agents };
  }

  const MODALITIES = ["image", "audio"];

  /** What a stored block takes in: `<modality>:<chat kind>` pairs, empty while capture is not on. A block that is not valid takes nothing. */
  function captured(block) {
    let cfg;
    try {
      cfg = normalizeMediaSpaceConfig(block);
    } catch (error) {
      safeDebug(logger, "media.admin.captured", error);
      return [];
    }
    if (cfg.effective.captureMode !== "on") return [];
    return MODALITIES.filter((name) => cfg.modalities[name]).flatMap((name) => ["direct", "group"].filter((kind) => cfg.effective.chatKinds[kind]).map((kind) => `${name}:${kind}`));
  }

  const operations = {
    async enable(request) {
      if (request.agent !== undefined) return { ok: false, code: "agent_scope_unsupported" };
      const shadowNow = await shadow();
      const { meta } = await writeBlock((block, note) => {
        const previous = isRecord(block.capture) ? block.capture.mode : undefined;
        const before = captured(block);
        block.enabled = true;
        block.modalities = isRecord(block.modalities) ? block.modalities : {};
        if (request.modality) block.modalities[request.modality] = true;
        else if (!MODALITIES.some((name) => block.modalities[name] === true)) for (const name of MODALITIES) block.modalities[name] = true;
        block.capture = isRecord(block.capture) ? block.capture : {};
        if (request.chatKind) {
          block.capture.chatKinds = isRecord(block.capture.chatKinds) ? block.capture.chatKinds : {};
          block.capture.chatKinds[request.chatKind] = true;
        }
        for (const [key, [section, name]] of Object.entries(LIMIT_KEYS)) {
          if (request.limits?.[key] === undefined) continue;
          block[section] = isRecord(block[section]) ? block[section] : {};
          block[section][name] = request.limits[key];
        }
        const mode = request.mode ?? (previous === "on" || previous === "shadow" ? previous : "shadow");
        if (mode === "on") {
          const missing = missingLimits(normalizeMediaSpaceConfig({ ...block, capture: { ...block.capture, mode: "shadow" } }));
          if (missing.length) throw reject("limits_required", { missing });
          if (previous !== "on" && request.evaluatedShadow !== true) throw reject("shadow_not_evaluated", { counters: shadowNow });
        }
        block.capture.mode = mode;
        if (request.sinceMs !== undefined) {
          if (mode !== "on") throw reject("denied_value", { detail: "sinceMs needs capture mode on" });
          block.capture.sinceMs = request.sinceMs;
        } else if (mode === "on") {
          // `agent_end` offers the whole session history: whatever this request newly takes in starts now, not at an earlier activation.
          // The stored start stays while nothing new is taken in, and a start in the future always stays.
          const since = Number.isSafeInteger(block.capture.sinceMs) ? block.capture.sinceMs : null;
          const start = now();
          if (since === null || (since < start && captured(block).some((pair) => !before.includes(pair)))) block.capture.sinceMs = start;
        }
        note({ mode });
        return block;
      });
      return {
        ok: true, code: "enabled", mode: meta.mode, restartRequired: true,
        notices: meta.mode === "on" ? ["restart_required"] : ["restart_required", "evaluate_shadow_counters"],
      };
    },

    async disable(request) {
      if (request.agent !== undefined) return { ok: false, code: "agent_scope_unsupported" };
      // The stored block decides: the running one does not show a change that waits for the restart.
      await writeBlock((block, _note, configured) => {
        if (!configured) throw reject("already_off", { ok: true, ...(liveNormalized()?.enabled ? { restartRequired: true } : {}) });
        if (request.modality) {
          block.modalities = isRecord(block.modalities) ? block.modalities : {};
          block.modalities[request.modality] = false;
        } else if (request.chatKind) {
          block.capture = isRecord(block.capture) ? block.capture : {};
          block.capture.chatKinds = isRecord(block.capture.chatKinds) ? block.capture.chatKinds : {};
          block.capture.chatKinds[request.chatKind] = false;
        } else {
          block.enabled = false;
        }
        return block;
      });
      // The running engine keeps capturing until it restarts: say so instead of reporting "off".
      return { ok: true, code: "disabled", restartRequired: true };
    },

    async describe(request) {
      await writeBlock((block) => {
        block.describe = isRecord(block.describe) ? block.describe : {};
        if (request.maxPerHour !== undefined) block.describe.maxPerHour = request.maxPerHour;
        if (request.on && !(Number.isInteger(block.describe.maxPerHour) && block.describe.maxPerHour > 0)) throw reject("limits_required", { missing: ["maxPerHour"] });
        block.describe.enabled = request.on;
        return block;
      });
      return { ok: true, code: request.on ? "describe_on" : "describe_off", restartRequired: true };
    },

    async ffmpeg(request) {
      if (request.action === "detect") {
        const found = detectFfmpeg({ ffmpegPath: request.path ?? liveNormalized()?.transcode.ffmpegPath ?? undefined });
        return { ok: true, code: "ffmpeg_detected", available: found.available, source: found.source };
      }
      await writeBlock((block) => {
        block.transcode = isRecord(block.transcode) ? block.transcode : {};
        if (request.action === "on" && !detectFfmpeg({ ffmpegPath: request.path ?? block.transcode.ffmpegPath }).available) throw reject("ffmpeg_unavailable");
        block.transcode.ffmpeg = request.action === "on";
        if (request.path !== undefined) block.transcode.ffmpegPath = request.path;
        return block;
      });
      return { ok: true, code: request.action === "on" ? "ffmpeg_on" : "ffmpeg_off", restartRequired: true };
    },

    async detect() {
      const live = liveNormalized();
      const found = detectFfmpeg({ ffmpegPath: live?.transcode.ffmpegPath || undefined });
      // The depth probe runs ffmpeg on a fixed 1.4 KB sample and only when the administrator switched ffmpeg on.
      const deep = live?.transcode.ffmpeg ? await probeFfmpegOggOpus({ ffmpeg: { enabled: true, path: live.transcode.ffmpegPath || undefined } }) : null;
      let endpoints = [];
      try {
        const reports = await deps.instance?.()?.probe?.({ deep: true });
        endpoints = (reports ?? []).map((report) => ({ id: report.id, state: report.state, ok: report.ok, code: report.code, media: report.capabilities?.mediaEmbeddings ?? null }));
      } catch (error) {
        safeWarn(logger, "media.admin.detect", error);
      }
      return { ok: true, code: "detected", ffmpeg: { available: found.available, source: found.source, oggOpusToWav: deep?.oggOpusToWav ?? null, state: deep?.state ?? "off" }, endpoints };
    },

    async queue(request) {
      const ids = request.agent ? [agentOf(request.agent)] : agentIds();
      const worker = deps.worker?.() ?? null;
      let affected = 0;
      for (const id of ids) {
        const run = () => Promise.resolve(request.action === "clear" ? clearMediaJobs(deps.baseDbPath, id) : resetMediaJobAttempts(deps.baseDbPath, id));
        affected += await (worker?.withPaused ? worker.withPaused(id, run) : run());
      }
      if (request.action === "retry" && worker?.retryNow) void Promise.resolve(worker.retryNow(request.agent ? { agentId: agentOf(request.agent) } : {})).catch((error) => safeWarn(logger, "media.admin.retry", error));
      return { ok: true, code: request.action === "clear" ? "queue_cleared" : "queue_retried", affected };
    },

    async purge(request) {
      const lifecycle = await deps.lifecycle?.();
      if (!lifecycle) return { ok: false, code: "runtime_unavailable" };
      const ids = request.agent ? [agentOf(request.agent)] : agentIds();
      const results = [];
      for (const agentId of ids) {
        const workspaceDir = await deps.workspaceDirOf?.(agentId);
        if (!workspaceDir) { results.push({ agentId, ok: false, code: "workspace_unknown" }); continue; }
        // Rows whose removal was not verified (`delete_incomplete`) are checked again first; their rows are gone, so a second `media delete` cannot reach them.
        const retry = typeof lifecycle.retryIncomplete === "function" ? await lifecycle.retryIncomplete({ agentId, archiveDir: deps.archiveDir(), workspaceDir }) : null;
        const outcome = await lifecycle.purgeExpired({ agentId, archiveDir: deps.archiveDir(), workspaceDir, olderThanDays: request.olderThanDays ?? null });
        results.push({
          agentId, ok: outcome.ok && (retry ? retry.ok || retry.busy === true : true), selected: outcome.selected, deleted: outcome.results.filter((r) => r.state === "deleted").length,
          ...(retry ? { verified: retry.completed.length, stillIncomplete: retry.stillIncomplete.length } : {}),
        });
      }
      return { ok: results.every((entry) => entry.ok), code: "purged", results };
    },

    async delete(request) {
      const lifecycle = await deps.lifecycle?.();
      if (!lifecycle) return { ok: false, code: "runtime_unavailable" };
      const agentId = agentOf(request.agent);
      const workspaceDir = await deps.workspaceDirOf?.(agentId);
      if (!workspaceDir) return { ok: false, code: "workspace_unknown" };
      // ctx stays null: the caller holds operator.admin and is not a chat principal; the audit entry names the source.
      const outcome = await lifecycle.deleteMedia({
        agentId, ids: [request.id], archiveDir: deps.archiveDir(), workspaceDir, source: "media.delete", actor: "admin:operator",
        reason: "media delete", snapshots: request.listSnapshots === true ? (deps.snapshots?.() ?? null) : null, findLinkedText: deps.findLinkedText ?? null,
      });
      const linked = outcome.linkedText ?? [];
      let text = null;
      if (request.withText === true && linked.length && typeof deps.forgetText === "function") {
        text = [];
        const taken = new Set();
        const note = (outcome) => { for (const id of outcome?.media?.taken ?? []) taken.add(id); return forgottenMedia(outcome); };
        for (const entry of linked) {
          try {
            const forgotten = await deps.forgetText({ agentId, id: entry.id });
            text.push({ id: entry.id, ok: Boolean(forgotten), ...note(forgotten) });
          } catch (error) {
            safeWarn(logger, "media.admin.forget-text", error, { agentId });
            text.push({ id: entry.id, ok: false, ...(error?.detail?.committed === "true" ? { committed: true } : {}), ...note(error) });
          }
        }
        text = text.map((entry) => withoutTaken(entry, taken));
      }
      return {
        ok: outcome.ok, code: outcome.code ?? (outcome.results[0]?.state ?? "not_found"), results: outcome.results.map((r) => ({ id: r.id, state: r.state })),
        snapshots: outcome.snapshots ?? null, linkedText: linked.map((entry) => entry.id), forgottenText: text,
      };
    },

    async reembed(request) {
      const runtime = await deps.reembed?.();
      if (!runtime) return { ok: false, code: "runtime_unavailable" };
      const action = request.action ?? "report";
      // An explicit admin action, never automatic: `plan` writes a planned record, `run` is the only one that sends bytes anywhere.
      switch (action) {
        case "report": return runtime.report();
        case "plan": return runtime.plan({ profile: request.profile });
        case "run": return runtime.run({ id: request.id, token: request.token });
        case "pause": return runtime.pause({ id: request.id });
        case "status": return runtime.status({ id: request.id });
        // B1-13b: lifecycle after the copy. All of them are explicit administrator actions (operator.admin).
        case "token": return runtime.token({ id: request.id, for: request.for, ...(request.scope ? { scope: request.scope } : {}) });
        case "catchup": return runtime.catchup({ id: request.id, token: request.token });
        case "cancel": return runtime.cancel({ id: request.id });
        case "switch": return runtime.switch({ id: request.id, token: request.token });
        case "switchbackPreview": return runtime.switchbackPreview({ id: request.id });
        case "switchback": return runtime.switchback({ id: request.id, acknowledgeLostWrites: request.acknowledgeLostWrites === true });
        case "rollback": return runtime.rollback({ id: request.id });
        case "discard":
          return runtime.discard({
            id: request.id, ...(request.scope ? { scope: request.scope } : {}), ...(request.token ? { token: request.token } : {}),
            deleteStranded: request.deleteStranded === true, confirmUniqueRows: request.confirmUniqueRows === true, listSnapshots: request.listSnapshots === true,
          });
        case "cleanup": return runtime.cleanup({ ...(request.graceDays !== undefined ? { graceDays: request.graceDays } : {}), apply: request.apply === true });
        default: return { ok: false, code: "denied_value" };
      }
    },
  };

  /**
   * Run one validated administrator request.
   * @param {object} request A request that passed `validateMediaRequest`.
   * @returns {Promise<object>} `{ok, code, ...}`; never throws for an expected refusal.
   */
  async function apply(request) {
    const run = operations[request.operation];
    if (!run) return { ok: false, code: "denied_value" };
    try {
      return await run(request);
    } catch (error) {
      if (error?.rejection) return { ok: false, ...error.rejection };
      safeWarn(logger, "media.admin", error, { operation: request.operation });
      return { ok: false, code: "failed" };
    }
  }

  return { status, queueView, apply, restartRequired: () => changed };
}
