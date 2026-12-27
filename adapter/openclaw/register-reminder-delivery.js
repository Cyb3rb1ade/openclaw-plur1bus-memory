import { transportOutcome, reminderState, ReminderRejection, telegramFailure } from "../../lib/reminder-lifecycle.js";
import { sessionChatRoute } from "../../lib/chat-route.js";
import { sendTelegramVerbatim } from "../../lib/critical-button-delivery.js";
import { agentConfigIds, boundAgentIds, configAgentId, configuredAgentIds } from "../../lib/featureModels.js";
import { resolveLocale, t } from "../../lib/i18n.js";
import { pruneReminderAnswers } from "../../lib/reminder-learning.js";
import { channelIdentityUserPrincipal } from "../../lib/memory-request-context.js";
import { beginTelegramTransport, claimTelegramDispatch, releaseTelegramClaim, expireReminderQuestions, finishTelegramDispatch, listTelegramDispatchCandidates, nextTelegramAttemptAt, reminderQuestionSource } from "../../lib/reminder-store.js";
import { isReminderVisible, normalizeReminderSessionKey } from "../../lib/reminder-visibility.js";
import { boundTelegramAccountId } from "../../lib/setup/feature-cron-plan.js";
import { isSafeAgentId } from "../../lib/sql-safety.js";
import { raceAbort } from "../../lib/abort.js";

const RECONCILE_MS = 5 * 60_000;
const SEND_TIMEOUT_MS = 20_000;
const schedulersKey = Symbol.for("plur1bus.openclaw.reminderSchedulers");
const schedulers = globalThis[schedulersKey] ??= new Map();
const gatewayStartsKey = Symbol.for("plur1bus.openclaw.reminderGatewayStarts");
const gatewayStarts = globalThis[gatewayStartsKey] ??= new Set();

/**
 * Resolve an outbound route from a persisted direct chat and its agent's bot binding.
 * @returns {{to: string, accountId: string}|null}
 */
export function reminderTelegramTarget(row, agentId, config) {
  if (!row || row.storedBy !== agentId || row.origin !== "dm") return null;
  const route = sessionChatRoute(row.sessionKey);
  const { agentId: sessionAgent, accountId, peerId: to, threadId } = route;
  if (route.provider !== "telegram" || route.rawKind !== "direct" || !/^[a-z0-9_-]+$/.test(accountId)
      || !/^[1-9][0-9]*$/.test(to) || (threadId && !/^\d+$/.test(threadId))) return null;
  const sessionKey = normalizeReminderSessionKey(row.sessionKey);
  if (sessionAgent !== agentId.toLowerCase() || boundTelegramAccountId(agentId, config) !== accountId) return null;
  const userPrincipal = channelIdentityUserPrincipal("telegram", to, accountId);
  return isReminderVisible(row, { sessionKey, userPrincipal, includeLegacy: false }) ? { to, accountId } : null;
}

/**
 * Send a reminder payload via the selected Telegram bot account.
 * @param {object} args Verified route, effective host config and outbound loader.
 * @returns {Promise<void>}
 */
export async function sendReminderTelegram({ config, target, payload, loadAdapter, signal, beforeTransport, onTransportStart, timeout }) {
  const adapter = await raceAbort(loadAdapter("telegram"), signal, "Reminder adapter");
  signal?.throwIfAborted();
  if (typeof adapter?.sendPayload !== "function") throw new Error("telegram_adapter_unavailable");
  if (beforeTransport && !await beforeTransport()) return false;
  signal?.throwIfAborted();
  onTransportStart?.();
  const sending = sendTelegramVerbatim(adapter, { cfg: config, ...target, payload });
  const receipt = timeout ? await raceAbort(sending, timeout, "Reminder delivery") : await sending;
  const outcome = transportOutcome(receipt, "telegram");
  if (outcome === "unknown") throw new Error("telegram_outcome_unknown");
  if (outcome === "rejected") throw new ReminderRejection("telegram_send_rejected");
}

/**
 * Compute the oldest allowed creation time for an open question.
 * @returns {number}
 */
export function reminderQuestionCutoff(cfg, now) {
  return Math.max(0, Math.floor(now - (cfg.reminders?.ask?.expireHours ?? 12) * 3_600_000));
}

function configuredAgents(config, cfg) {
  return new Set([
    "main",
    ...agentConfigIds(cfg.chatModels),
    ...(cfg.obsidianBridge?.workspaces ?? []).map(workspace => workspace?.agentId).filter(isSafeAgentId).map(configAgentId),
    ...configuredAgentIds(config),
    ...boundAgentIds(config),
  ].filter(isSafeAgentId));
}

/**
 * Register the gateway timer and expose the internal capture and prompt handoffs.
 * @param {object} ctx OpenClaw registration, host logger, engine writer/read pool and config.
 * @returns {{onSaved: Function, canDispatch: Function, questionTarget: Function, stop: Function, gatewayStopped: Function|null, service: object|null}}
 */
export function registerReminderDelivery({
  api, host, cfg, pool, baseDbPath, automaticWorkspacePolicyDecision,
  clock = Date.now, schedule = setTimeout, clear = clearTimeout,
}) {
  const entries = new Map();
  const stopping = new AbortController();
  const gatewayKey = host.stateDir ?? baseDbPath;
  let started = false;
  let stopped = false;
  const full = !api.registrationMode || api.registrationMode === "full";
  const deliveryEnabled = cfg.reminders?.delivery !== "prompt";
  const maxLateMinutes = cfg.reminders?.deliveryMaxLateMinutes ?? 120;
  const firstAttemptCutoff = (now) => maxLateMinutes === 0 ? 0 : Math.max(0, now - maxLateMinutes * 60_000);
  const reconcileQuestions = full && typeof api.registerInteractiveHandler === "function";
  let canSend = false;
  const config = () => api.config;
  const warn = (code) => host.logger.warn?.(`plur1bus-reminder: code=${code}`);
  function targetFor(agentId, row, hostConfig = config()) {
    const target = reminderTelegramTarget(row, agentId, hostConfig);
    if (!target || !automaticWorkspacePolicyDecision) return target;
    const decision = automaticWorkspacePolicyDecision({}, {
      agentId, workspaceDir: row.workspaceKey, sessionKey: row.sessionKey,
    });
    return decision.allowed ? target : null;
  }

  function arm(agentId, entry, at) {
    if (stopped || (entry.timer && entry.wakeAt <= at)) return;
    if (entry.timer) clear(entry.timer);
    entry.wakeAt = at;
    // The reconciliation deadline also keeps this within Node's timer limit.
    entry.timer = schedule(() => {
      entry.timer = null;
      if (!entry.running && !stopped) {
        // Publish the in-flight task before reconciliation can finish.
        entry.running = Promise.resolve().then(() => reconcile(agentId, entry));
        return entry.running;
      }
    }, Math.max(0, at - clock()));
    entry.timer?.unref?.();
  }

  async function dispatch(agentId, row) {
    try {
      const claim = await pool.withWriteDb(agentId, async (db) => {
        await db.init();
        if (stopped || !targetFor(agentId, row)) return null;
        const now = clock();
        return claimTelegramDispatch(db, row, now, firstAttemptCutoff(now));
      });
      if (!claim) return 0;
      const release = () => pool.withWriteDb(agentId, async db => {
        await db.init();
        await releaseTelegramClaim(db, claim, { neverSent: true });
      });
      let cfgNow, target, text;
      try {
        cfgNow = config();
        target = !stopped && targetFor(agentId, row, cfgNow);
        if (!target) return 0;
        const lang = resolveLocale({ config: cfg.language, messages: [{ role: "user", content: row.text }] });
        text = t("reminder.telegram_message", { lang, vars: { text: row.text } });
        if (!text) return 0;
      } finally {
        if (!text) await release();
      }
      let sent = false, startedTransport = false;
      const timeout = AbortSignal.timeout(SEND_TIMEOUT_MS);
      const signal = AbortSignal.any([timeout, stopping.signal]);
      try {
        const outcome = await sendReminderTelegram({
          config: cfgNow, target, payload: { text }, signal, timeout,
          beforeTransport: () => pool.withWriteDb(agentId, async db => {
            await db.init();
            signal.throwIfAborted();
            return beginTelegramTransport(db, claim);
          }),
          onTransportStart() { startedTransport = true; },
          loadAdapter: channel => api.runtime?.channel?.outbound?.loadAdapter?.(channel),
        });
        if (outcome === false) return 0;
        sent = true;
      } catch (error) {
        // The loader may finish after cancellation, but it can no longer
        // start a send. Once the adapter has been called, wait for proof.
        const action = telegramFailure(error, startedTransport, signal.aborted);
        if (action === "release") {
          await release();
          return 0;
        }
        if (action === "unknown") {
          warn("telegram_outcome_unknown");
          return 0;
        }
        warn("telegram_send_failed");
      }
      return await pool.withWriteDb(agentId, async (db) => {
        await db.init();
        return finishTelegramDispatch(db, claim, { sent, now: clock() });
      });
    } catch {
      warn("telegram_state_failed");
      return 0;
    }
  }

  async function reconcile(agentId, entry) {
    const nextCheck = clock() + RECONCILE_MS;
    let next = nextCheck;
    try {
      if (stopped) return;
      const delivery = canSend && Boolean(boundTelegramAccountId(agentId, config()));
      if (!delivery && !reconcileQuestions) return;
      const now = clock();
      const expireBefore = reconcileQuestions ? reminderQuestionCutoff(cfg, now) : null;
      const rows = await pool.withAuthoritativeReadDb(agentId, async (db) => {
        if (await db.init() === false || !db.table) return [];
        return listTelegramDispatchCandidates(db, agentId, { delivery, expireBefore, firstAttemptNotBefore: firstAttemptCutoff(now) });
      });
      if (stopped) return;
      const due = [];
      for (const row of delivery ? rows : []) {
        const now = clock();
        const at = nextTelegramAttemptAt(row, firstAttemptCutoff(now));
        if (!at || !targetFor(agentId, row)) continue;
        if (at <= now) due.push(row);
        else next = Math.min(next, at);
      }

      // Each row has its own conditional claim. A slow send must not hold up
      // the other reminders in the batch.
      for (const retryAt of await Promise.all(due.map(row => dispatch(agentId, row)))) {
        if (retryAt) next = Math.min(next, retryAt);
      }
      if (stopped) return;
      if (expireBefore !== null && rows.some(row => reminderState(row, { now }).question
          && Number(row.createdAt) <= expireBefore && reminderQuestionSource(row))) {
        await pool.withWriteDb(agentId, async (db) => {
          if (await db.init() !== false && db.table) await expireReminderQuestions(db, agentId, now, expireBefore);
        });
      }
      if (reconcileQuestions && now >= entry.checkAnswerBookAt) {
        entry.checkAnswerBookAt = now + 86_400_000;
        try {
          await pruneReminderAnswers(baseDbPath, agentId, now);
        } catch {
          warn("answer_book_retention_failed");
        }
      }
    } catch {
      warn("telegram_reconcile_failed");
    } finally {
      entry.running = null;
      const wakeAt = Math.min(next, entry.savedAt);
      entry.savedAt = Infinity;
      arm(agentId, entry, wakeAt);
    }
  }

  function startAgent(agentId) {
    if (entries.has(agentId)) return entries.get(agentId);
    const entry = { timer: null, wakeAt: Infinity, running: null, savedAt: Infinity, checkAnswerBookAt: 0 };
    entries.set(agentId, entry);
    arm(agentId, entry, clock());
    return entry;
  }

  function onSaved(agentId, row) {
    if (!canSend) return;
    const at = nextTelegramAttemptAt(row, firstAttemptCutoff(clock()));
    if (!at || !targetFor(agentId, row)) return;
    const entry = startAgent(agentId);
    if (entry.running) entry.savedAt = Math.min(entry.savedAt, at);
    else arm(agentId, entry, Math.min(at, clock() + RECONCILE_MS));
  }

  async function stop() {
    stopped = true;
    stopping.abort();
    if (schedulers.get(baseDbPath) === scheduler) schedulers.delete(baseDbPath);
    for (const entry of entries.values()) if (entry.timer) clear(entry.timer);
    await Promise.all([...entries.values()].map(entry => entry.running));
    entries.clear();
  }

  const scheduler = { stop, onSaved, canDispatch: (agentId, row) =>
    canSend && nextTelegramAttemptAt(row, firstAttemptCutoff(clock())) > 0 && Boolean(targetFor(agentId, row)) };
  function activate() {
    if (started || stopped) return;
    started = true;
    const previous = schedulers.get(baseDbPath);
    // Cancels the old timers synchronously. Its in-flight claims remain
    // protected until their result is recorded or left as dispatching.
    previous?.stop().catch(() => warn("telegram_previous_shutdown_failed"));
    canSend = deliveryEnabled && typeof api.runtime?.channel?.outbound?.loadAdapter === "function";
    if (!canSend && !reconcileQuestions) return;
    schedulers.set(baseDbPath, scheduler);
    for (const agentId of configuredAgents(config(), cfg)) {
      if (reconcileQuestions || boundTelegramAccountId(agentId, config())) startAgent(agentId);
    }
  }

  if (full && typeof api.on === "function") {
    api.on("gateway_start", () => {
      if (stopped) return;
      gatewayStarts.add(gatewayKey);
      activate();
    }, { timeoutMs: 5_000 });
  }
  return {
    stop,
    gatewayStopped: full ? () => { gatewayStarts.delete(gatewayKey); } : null,
    service: full ? {
      id: "plur1bus-reminder-delivery",
      // OpenClaw starts replacement services without another gateway_start.
      start: () => { if (gatewayStarts.has(gatewayKey)) activate(); },
      stop,
    } : null,
    questionTarget: targetFor,
    onSaved: (agentId, row) => { if (deliveryEnabled) schedulers.get(baseDbPath)?.onSaved(agentId, row); },
    canDispatch: (agentId, row) => deliveryEnabled && schedulers.get(baseDbPath)?.canDispatch(agentId, row) === true,
  };
}
