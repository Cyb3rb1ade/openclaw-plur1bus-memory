import { resolveLocale, t } from "../../lib/i18n.js";
import { channelIdentityUserPrincipal } from "../../lib/memory-request-context.js";
import { claimTelegramDispatch, finishTelegramDispatch, listTelegramDispatchCandidates, nextTelegramAttemptAt } from "../../lib/reminder-store.js";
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
  if (!row || row.storedBy !== agentId || row.origin !== "dm" || typeof row.sessionKey !== "string"
    || !/^agent:[^:]+:telegram:[a-z0-9_-]+:direct:[1-9][0-9]*(?::(?:thread|topic):[0-9]+(?::[0-9]+)*)?$/i.test(row.sessionKey.trim())) return null;
  const sessionKey = normalizeReminderSessionKey(row.sessionKey);
  const match = /^agent:([^:]+):telegram:([a-z0-9_-]+):direct:([1-9][0-9]*)$/.exec(sessionKey);
  if (!match) return null;
  const [, sessionAgent, accountId, to] = match;
  if (sessionAgent !== agentId.toLowerCase() || boundTelegramAccountId(agentId, config) !== accountId) return null;
  const userPrincipal = channelIdentityUserPrincipal("telegram", to, accountId);
  return isReminderVisible(row, { sessionKey, userPrincipal, includeLegacy: false }) ? { to, accountId } : null;
}

/**
 * Send a reminder payload via the selected Telegram bot account.
 * @param {object} args Verified route, effective host config and outbound loader.
 * @returns {Promise<void>}
 */
export async function sendReminderTelegram({ config, target, payload, loadAdapter, signal }) {
  const adapter = await loadAdapter("telegram");
  signal?.throwIfAborted();
  if (typeof adapter?.sendPayload !== "function") throw new Error("telegram_adapter_unavailable");
  await adapter.sendPayload({ cfg: config, ...target, text: payload.text, payload });
}

function configuredAgents(config, cfg) {
  return new Set([
    "main",
    ...Object.keys(cfg.chatModels ?? {}),
    ...(cfg.obsidianBridge?.workspaces ?? []).map(workspace => workspace?.agentId),
    ...(config?.agents?.list ?? []).map(agent => agent?.id),
    ...(config?.bindings ?? []).map(binding => binding?.agentId),
  ].filter(isSafeAgentId));
}

function ambiguousSendFailure(error) {
  for (const cause of [error, error?.cause]) {
    if (["AbortError", "TimeoutError", "HttpError"].includes(cause?.name)
      || /^(?:ETIMEDOUT|ECONNRESET|EPIPE|UND_ERR_)/.test(cause?.code ?? "")) return true;
  }
  return false;
}

/**
 * Register the gateway timer and expose the internal capture and prompt handoffs.
 * @param {object} ctx OpenClaw registration, host logger, engine writer/read pool and config.
 * @returns {{onSaved: Function, canDispatch: Function, stop: Function, gatewayStopped: Function|null, service: object|null}}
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
  const enabled = cfg.reminders?.delivery !== "prompt";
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
      }
    }, Math.max(0, at - clock()));
    entry.timer?.unref?.();
  }

  async function dispatch(agentId, row) {
    try {
      const claim = await pool.withWriteDb(agentId, async (db) => {
        await db.init();
        return stopped || !targetFor(agentId, row) ? null : claimTelegramDispatch(db, row, clock());
      });
      if (!claim || stopped) return 0;
      const cfgNow = config();
      const target = targetFor(agentId, row, cfgNow);
      if (!target) return 0;
      const lang = resolveLocale({ config: cfg.language, messages: [{ role: "user", content: row.text }] });
      const text = t("reminder.telegram_message", { lang, vars: { text: row.text } });
      let sent = false;
      try {
        const timeout = AbortSignal.timeout(SEND_TIMEOUT_MS);
        await raceAbort(sendReminderTelegram({
          config: cfgNow, target, payload: { text }, signal: AbortSignal.any([timeout, stopping.signal]),
          loadAdapter: channel => api.runtime?.channel?.outbound?.loadAdapter?.(channel),
        }), timeout, "Reminder delivery");
        sent = true;
      } catch (error) {
        if (ambiguousSendFailure(error)) {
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
      if (stopped || !boundTelegramAccountId(agentId, config())) return;
      const rows = await pool.withAuthoritativeReadDb(agentId, async (db) => {
        if (await db.init() === false || !db.table) return [];
        return listTelegramDispatchCandidates(db, agentId);
      });
      if (stopped) return;
      const due = [];
      for (const row of rows) {
        const at = nextTelegramAttemptAt(row);
        if (!at || !targetFor(agentId, row)) continue;
        if (at <= clock()) due.push(row);
        else next = Math.min(next, at);
      }

      // Each row has its own conditional claim. A slow send must not hold up
      // the other reminders in the batch.
      for (const retryAt of await Promise.all(due.map(row => dispatch(agentId, row)))) {
        if (retryAt) next = Math.min(next, retryAt);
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
    const entry = { timer: null, wakeAt: Infinity, running: null, savedAt: Infinity };
    entries.set(agentId, entry);
    arm(agentId, entry, clock());
    return entry;
  }

  function onSaved(agentId, row) {
    const at = nextTelegramAttemptAt(row);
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

  const scheduler = { stop, onSaved, canDispatch: (agentId, row) => Boolean(targetFor(agentId, row)) };
  const full = !api.registrationMode || api.registrationMode === "full";
  function activate() {
    if (started || stopped) return;
    started = true;
    const previous = schedulers.get(baseDbPath);
    // Cancels the old timers synchronously. Its in-flight claims remain
    // protected until their result is recorded or left as dispatching.
    previous?.stop().catch(() => warn("telegram_previous_shutdown_failed"));
    if (!enabled || typeof api.runtime?.channel?.outbound?.loadAdapter !== "function") return;
    schedulers.set(baseDbPath, scheduler);
    for (const agentId of configuredAgents(config(), cfg)) {
      if (boundTelegramAccountId(agentId, config())) startAgent(agentId);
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
    onSaved: (agentId, row) => schedulers.get(baseDbPath)?.onSaved(agentId, row),
    canDispatch: (agentId, row) => enabled && schedulers.get(baseDbPath)?.canDispatch(agentId, row) === true,
  };
}
