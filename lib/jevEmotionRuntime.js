import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { securePath } from './platform.js';
import { resolve } from 'node:path';
import { createEmotionalStatePool, formatMoodFile, extractMessageText } from './emotional-state.js';
import { agentConfigIds, agentConfigValue } from './featureModels.js';
import { createJevEmotionAssessor, validJevText, EMOTION_DIMENSIONS } from './jevEmotion.js';
import { getProcessSingleton } from './process-singleton.js';
import { safeAgentId, resolveInside } from './sql-safety.js';
import { safeDebug } from './safe-logging.js';
import { shouldSkipAutoCaptureForInternalTurn } from './runtime-scheduler.js';
import { loadPersonaDirective } from './persona-voice.js';
import { buildJevMoodDirective } from './mood-style-directive.js';

const SINGLETON = 'plur1bus.jev-emotion-runtime.v1';
const ASSESSMENT_REASONS = new Set(['invalid_input', 'input_too_large', 'missing_key', 'aborted', 'timeout', 'http_error', 'malformed', 'request_failed', 'egress_blocked', 'unsupported_route', 'invalid_or_uncertain_answer']);
const RUN_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 1024;
const MAX_RETIRED_SESSIONS = 2048;
const MAX_HISTORIES = 1024;
// Agents that always get a timed-mood slot; any further agent id named in
// emotion.jev.agents (7.26.0) is added when it validates as a safe agent id.
const ALLOWED_AGENTS = ['main', 'bernhardine', 'heisenberg'];

/**
 * The agent ids the Jev emotion runtime may serve for one settings block: the
 * three built-in ids plus every safe id the settings name.
 * @param {object} settings `emotion.jev`.
 * @returns {string[]} Agent ids.
 */
export function jevEmotionAgentIds(settings = {}) {
  const named = agentConfigIds(settings?.agents)
    .filter(id => /^[A-Za-z0-9_-]{1,64}$/.test(id) && !['__proto__', 'prototype', 'constructor'].includes(id));
  return [...new Set([...ALLOWED_AGENTS, ...named])];
}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identity = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 512 ? value : null;
const registry = () => getProcessSingleton(SINGLETON, () => ({ scopes: new Map() }));
const scopeKey = config => resolve(config.baseDbPath || '.');

function scopeFor(config) {
  const key = scopeKey(config);
  const all = registry().scopes;
  if (!all.has(key)) all.set(key, { pool: null, profile: null, configKey: null, generation: 0, runs: new Map(), tombstones: new Map(), admissions: new Map(), sessions: new Map(), retiredSessions: new Set(), histories: new Map(), queues: new Map(), committed: new Map(), sequence: 0, enabled: new Set() });
  const scope = all.get(key);
  // Additive initialization also supports another loaded copy of this runtime.
  scope.sessionEpochs ??= new Map();
  scope.sessionTouchedAt ??= new Map();
  scope.retiredSessionAt ??= new Map();
  scope.historyTouchedAt ??= new Map();
  return scope;
}

function retireSession(scope, session, timestamp) {
  scope.retiredSessions.add(session);
  scope.retiredSessionAt.set(session, timestamp);
}

function touchHistory(scope, session, entries, timestamp) {
  scope.histories.delete(session);
  scope.histories.set(session, entries);
  scope.historyTouchedAt.delete(session);
  scope.historyTouchedAt.set(session, timestamp);
}

function deleteHistory(scope, session) {
  scope.histories.delete(session);
  scope.historyTouchedAt.delete(session);
}

/**
 * Share the authoritative emotional pool across plugin instances for a state root.
 * @param {object} config Normalized plugin configuration.
 * @returns {object} The shared EmotionalState pool, also used by recall readers.
 */
export function createSharedJevEmotionalPool(config = {}) {
  const scope = scopeFor(config);
  const options = { temperaments: config.emotion?.temperaments || {}, moodInfluence: config.emotion?.moodInfluence ?? 0.3 };
  const profile = hash(options);
  if (!scope.pool || scope.profile !== profile) {
    for (const run of scope.runs.values()) closeRun(scope, run);
    scope.pool = createEmotionalStatePool(options);
    scope.profile = profile;
    scope.configKey = null;
  }
  return scope.pool;
}

function privateWrite(workspaceDir, parts, text) {
  const target = resolveInside(workspaceDir, ...parts);
  const temporary = resolveInside(workspaceDir, ...parts.slice(0, -1), `${parts.at(-1)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, target);
  } finally {
    if (existsSync(temporary)) unlinkSync(resolveInside(workspaceDir, ...parts.slice(0, -1), temporary));
  }
  return target;
}

// Never forward arbitrary assessor fields or uncertain dimensions into diagnostics.
function proposalSummary(result) {
  const accepted = result?.ok === true;
  const reaction = {};
  if (accepted) for (const dimension of EMOTION_DIMENSIONS) {
    const known = result.reactionDimensions === undefined || (Array.isArray(result.reactionDimensions) && result.reactionDimensions.includes(dimension));
    const value = result.reaction?.[dimension];
    if (known && typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) reaction[dimension] = value;
  }
  return {
    outcome: accepted ? 'accepted' : 'rejected',
    reason: accepted ? 'accepted' : ASSESSMENT_REASONS.has(result?.reason) ? result.reason : 'rejected',
    elapsedMs: Number.isFinite(result?.elapsedMs) && result.elapsedMs >= 0 ? Math.min(1000, result.elapsedMs) : null,
    reaction,
  };
}

function closeRun(scope, run, logger) {
  // Tombstone and abort synchronously: deletion must never reopen authority.
  scope.runs.delete(run.key);
  scope.tombstones.set(run.key, run.expiresAt);
  clearTimeout(run.timer);
  run.closed = true;
  run.admission?.runs.delete(run);
  if (run.admission && run.admission.runs.size === 0) run.admission.controller.abort();
  if (run.path) {
    try { unlinkSync(resolveInside(run.workspaceDir, run.path)); }
    catch (error) { if (error.code !== 'ENOENT') safeDebug(logger, 'jev-runtime', 'context_cleanup_failed'); }
  }
  run.context = [];
  run.persona = '';
}

function trim(scope, now, logger) {
  for (const run of scope.runs.values()) if (run.expiresAt <= now) closeRun(scope, run, logger);
  for (const [key, expiry] of scope.tombstones) if (expiry <= now) scope.tombstones.delete(key);
  for (const [key, admission] of scope.admissions) if (admission.observedAt + RUN_TTL_MS <= now && admission.runs.size === 0) scope.admissions.delete(key);
  // Limit admission history without evicting a live in-flight assessment.
  for (const [key, admission] of scope.admissions) {
    if (scope.admissions.size <= 512) break;
    if (admission.runs.size === 0) scope.admissions.delete(key);
  }
  const activeSessions = new Set();
  const activeSlots = new Set();
  for (const run of scope.runs.values()) {
    activeSessions.add(run.session);
    activeSlots.add(hash([run.agentId, run.sessionKey]));
  }
  // Expire and bound retiredSessions so long-running processes do not leak memory.
  for (const session of scope.retiredSessions) {
    const retiredAt = scope.retiredSessionAt.get(session);
    if (retiredAt !== undefined && retiredAt + SESSION_TTL_MS <= now) {
      scope.retiredSessions.delete(session);
      scope.retiredSessionAt.delete(session);
    }
  }
  for (const session of scope.retiredSessions) {
    if (scope.retiredSessions.size <= MAX_RETIRED_SESSIONS) break;
    scope.retiredSessions.delete(session);
    scope.retiredSessionAt.delete(session);
  }
  // Expire and bound idle sessions + sessionEpochs.
  for (const [slot, session] of scope.sessions) {
    if (activeSlots.has(slot) || activeSessions.has(session)) continue;
    const touchedAt = scope.sessionTouchedAt.get(slot);
    if (touchedAt !== undefined && touchedAt + SESSION_TTL_MS <= now) {
      scope.sessions.delete(slot);
      scope.sessionEpochs.delete(slot);
      scope.sessionTouchedAt.delete(slot);
      deleteHistory(scope, session);
    }
  }
  for (const [slot, session] of scope.sessions) {
    if (scope.sessions.size <= MAX_SESSIONS) break;
    if (activeSlots.has(slot) || activeSessions.has(session)) continue;
    scope.sessions.delete(slot);
    scope.sessionEpochs.delete(slot);
    scope.sessionTouchedAt.delete(slot);
    deleteHistory(scope, session);
  }
  if (scope.sessionEpochs.size > MAX_SESSIONS) {
    for (const slot of scope.sessionEpochs.keys()) {
      if (scope.sessionEpochs.size <= MAX_SESSIONS) break;
      if (activeSlots.has(slot) || scope.sessions.has(slot)) continue;
      scope.sessionEpochs.delete(slot);
      scope.sessionTouchedAt.delete(slot);
    }
  }
  // Expire and bound per-session prompt histories.
  for (const session of scope.histories.keys()) {
    if (activeSessions.has(session)) continue;
    const touchedAt = scope.historyTouchedAt.get(session);
    if (touchedAt !== undefined && touchedAt + SESSION_TTL_MS <= now) {
      deleteHistory(scope, session);
    }
  }
  for (const session of scope.histories.keys()) {
    if (scope.histories.size <= MAX_HISTORIES) break;
    if (activeSessions.has(session)) continue;
    deleteHistory(scope, session);
  }
}

// A per-agent Promise queue serializes state commits; network work stays outside it.
async function serialized(scope, agentId, task, logger) {
  const previous = scope.queues.get(agentId) || Promise.resolve();
  const current = (async () => {
    try { await previous; } catch (error) { safeDebug(logger, 'jev-runtime', 'previous_commit_failed'); }
    return task();
  })();
  scope.queues.set(agentId, current);
  try { return await current; }
  finally { if (scope.queues.get(agentId) === current) scope.queues.delete(agentId); }
}

/**
 * Own incoming Jev assessment, timed state commits and strictly run-bound speech context.
 * @param {object} options Optional host hook registrar (`registerHook(name, handler, options?)`), config, shared pool, optional offline assessor, policy, clock and logger. The returned `hooks` list is what the host registers.
 * @returns {{beforePrompt:Function,resolveExecEnv:Function,endRun:Function,isEnabled:Function,captureLegacyOwnership:Function,hooks:Array,bindDecisionClient:Function}} Hook handlers; exec returns a plain environment record.
 */
export function createJevEmotionRuntime({ registerHook = null, config = {}, emotionalPool, assessor, isEligible = () => false, now = Date.now, logger, experienceGate = null } = {}) {
  const scope = scopeFor(config);
  const settings = config.emotion?.jev || {};
  const agentIds = jevEmotionAgentIds(settings);
  const pool = emotionalPool || createSharedJevEmotionalPool(config);
  if (!scope.pool) scope.pool = pool;
  if (scope.pool !== pool) throw new Error('Jev runtime requires the shared emotional pool');
  const configKey = hash({ settings, profile: scope.profile, transport: config.captureChunkingJev || {} });
  if (scope.configKey !== configKey) {
    for (const run of scope.runs.values()) closeRun(scope, run, logger);
    scope.configKey = configKey;
    scope.generation++;
    scope.admissions.clear();
    scope.enabled = new Set(agentIds.filter(id => settings.enabled === true && agentConfigValue(settings.agents, id) === true && settings.mode === 'active'));
    for (const id of agentIds) pool.get(id).configureTimedMood({ ...settings, enabled: scope.enabled.has(id) });
  }
  const generation = scope.generation;
  let decisionClientGetter = null;
  const assess = assessor || createJevEmotionAssessor({ ...config.captureChunkingJev, timeoutMs: settings.timeoutMs ?? 1000, logger, decisionCfg: config,
    getClient: () => (decisionClientGetter ? decisionClientGetter() : null) });
  /**
   * Hand the assessor the live decision client of the controller (it exists after the engine).
   * @param {(() => object|null)|null} getter Returns the current client.
   * @returns {void}
   */
  const bindDecisionClient = getter => { decisionClientGetter = typeof getter === 'function' ? getter : null; };
  const configured = id => settings.enabled === true && ['shadow', 'active'].includes(settings.mode) && agentIds.includes(id) && agentConfigValue(settings.agents, id) === true
    // Erlebnis-Stufe (7.26.0): JEV-Emotion erst ab "active"; ohne Stufe unveraendert.
    && (experienceGate ? experienceGate.decision(id, 'jevEmotion') : true);
  // Erlebnis-Stufe (7.26.0): Unter "active" gehoert die Stimmung dem
  // Altpfad, nicht dem Jev-Besitzer. Sonst stuende sie still: der Altpfad
  // schriebe nichts, weil der Agent im Modus "active" konfiguriert ist, und Jev
  // liefe nicht.
  const levelAllows = id => (experienceGate ? experienceGate.decision(id, 'jevEmotion') : true);
  const isEnabled = id => scope.enabled.has(id) && levelAllows(id);

  /**
   * Capture a generation-bound guard for legacy mutation and persistence.
   * @param {string} agentId Agent whose legacy state writer requests ownership.
   * @returns {Function} Predicate invalidated permanently by owner/pool replacement.
   */
  function captureLegacyOwnership(agentId) {
    safeAgentId(agentId);
    return () => generation === scope.generation && pool === scope.pool && !isEnabled(agentId);
  }

  function coordinates(ctx = {}) {
    const agentId = identity(ctx.agentId);
    if (!agentId) return null;
    safeAgentId(agentId);
    const sessionKey = identity(ctx.sessionKey);
    const sessionId = identity(ctx.sessionId);
    const runId = identity(ctx.runId);
    const workspaceDir = typeof ctx.workspaceDir === 'string' && ctx.workspaceDir ? resolveInside(ctx.workspaceDir, '.') : null;
    return { agentId, sessionKey, sessionId, runId, workspaceDir, session: hash([agentId, sessionKey, sessionId]), key: hash([agentId, sessionKey, sessionId, runId]) };
  }
  function assertCurrent(ctx, run, invocation = false) {
    if (generation !== scope.generation || run?.closed || (run && scope.runs.get(run.key) !== run) || (run && run.expiresAt <= now())) throw new Error('inactive');
    if (run) {
      const current = coordinates(ctx);
      if (!current || current.key !== run.key || current.workspaceDir !== run.workspaceDir) throw new Error('identity_changed');
    }
    ctx.assertMemoryAudienceCurrent?.();
    if (invocation) ctx.hookInvocation?.assertActive?.();
  }
  async function eligible(event, ctx) {
    if (shouldSkipAutoCaptureForInternalTurn(event, ctx)) return false;
    const provenance = ctx.inputProvenance || event.inputProvenance;
    if (provenance && (provenance.kind !== 'external_user' || provenance.sourceRole === 'subagent')) return false;
    if (/:subagent(?::|$)/i.test(ctx.sessionKey || '')) return false;
    return (await isEligible(event, ctx)) === true;
  }
  function bindSession(c) {
    const slot = hash([c.agentId, c.sessionKey]);
    if (scope.retiredSessions.has(c.session) || scope.retiredSessions.has(hash([c.agentId, null, c.sessionId]))) return false;
    const timestamp = now();
    const previous = scope.sessions.get(slot);
    if (previous && previous !== c.session) {
      retireSession(scope, previous, timestamp);
      deleteHistory(scope, previous);
      for (const run of scope.runs.values()) if (run.session === previous) closeRun(scope, run, logger);
    }
    if (previous !== c.session) scope.sessionEpochs.set(slot, (scope.sessionEpochs.get(slot) || 0) + 1);
    scope.sessions.delete(slot);
    scope.sessions.set(slot, c.session);
    scope.sessionTouchedAt.set(slot, timestamp);
    return true;
  }
  function snapshot(run) {
    assertCurrent(run.ctx, run);
    const dir = resolveInside(run.workspaceDir, '.plur1bus');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    securePath(dir, { mode: 0o700 });
    const contextDir = resolveInside(run.workspaceDir, '.plur1bus', 'speech-context');
    mkdirSync(contextDir, { recursive: true, mode: 0o700 });
    securePath(contextDir, { mode: 0o700 });
    const data = { version: 1, agentId: run.agentId, runId: run.runId, sessionId: run.sessionId, createdAt: run.createdAt, expiresAt: run.expiresAt, mood: pool.snapshot(run.agentId), persona: run.persona, context: run.context.slice(-2) };
    run.path = privateWrite(run.workspaceDir, ['.plur1bus', 'speech-context', `${run.key}.json`], JSON.stringify(data));
    return run.path;
  }

  async function beforePrompt(event = {}, ctx = {}) {
    let run;
    try {
      const c = coordinates(ctx);
      if (!c || !configured(c.agentId) || !c.workspaceDir || generation !== scope.generation) return;
      // The host has no typed proof that legacy event.prompt is authored text.
      const text = event.currentUserMessage;
      if (!validJevText(text) || !text.trim()) return;
      const observedAt = now();
      trim(scope, observedAt, logger);
      assertCurrent(ctx, null, true);
      const sessionSlot = hash([c.agentId, c.sessionKey]);
      const sessionEpoch = scope.sessionEpochs.get(sessionSlot) || 0;
      if (!await eligible(event, ctx)) return;
      assertCurrent(ctx, null, true);
      // A replacement can arrive before this admission has ever bound a run.
      // Same-incarnation replays may proceed; an obsolete admission must not
      // bind over the replacement, including on a later retry of this hook.
      if ((scope.sessionEpochs.get(sessionSlot) || 0) !== sessionEpoch && scope.sessions.get(sessionSlot) !== c.session) {
        retireSession(scope, c.session, now());
        return;
      }
      const stable = Boolean(c.sessionKey && c.sessionId && c.runId && identity(event.currentUserMessageId));
      if (c.sessionKey && c.sessionId && !bindSession(c)) return;
      if (c.runId && scope.tombstones.has(c.key)) return;
      const admissionKey = stable ? hash([c.agentId, c.sessionKey, c.sessionId, event.currentUserMessageId]) : null;
      let admission = admissionKey ? scope.admissions.get(admissionKey) : null;
      if (admission && admission.textHash !== hash(text)) return;
      const state = pool.get(c.agentId);
      // Configuration precedes hydration; disk metadata never activates timed mode.
      state.configureTimedMood({ ...settings, enabled: isEnabled(c.agentId) });
      if (stable) state.hydrateOnce(resolveInside(c.workspaceDir, '.emotional-state.json'));
      const persona = config.personaVoice?.enabled === false ? '' : (loadPersonaDirective(c.workspaceDir, { maxChars: 2400 }) || '');
      if (!admission) {
        const context = (scope.histories.get(c.session) || []).slice(-2);
        admission = { observedAt, sequence: ++scope.sequence, textHash: hash(text), controller: new AbortController(), runs: new Set(), context, promise: null };
        if (admissionKey) {
          scope.admissions.set(admissionKey, admission);
          touchHistory(scope, c.session, [...context, { role: 'user', content: text }].slice(-2), observedAt);
        }
      }
      if (stable) {
        run = scope.runs.get(c.key);
        if (run && (run.workspaceDir !== c.workspaceDir || run.admission !== admission)) return;
        if (!run) {
          run = { ...c, ctx: { ...ctx, hookInvocation: undefined }, event: { currentUserMessageId: event.currentUserMessageId }, admission, createdAt: observedAt, expiresAt: observedAt + RUN_TTL_MS, persona, context: [...admission.context, { role: 'user', content: text }].slice(-2), closed: false };
          scope.runs.set(c.key, run);
          admission.runs.add(run);
          run.timer = setTimeout(() => closeRun(scope, run, logger), RUN_TTL_MS);
          run.timer.unref?.();
        }
      }
      if (!admission.promise) admission.promise = assess({ text, context: admission.context, persona, mood: pool.snapshot(c.agentId), signal: admission.controller.signal });
      const result = await admission.promise;
      assertCurrent(ctx, run, true);
      if (!await eligible(event, ctx)) { if (run) closeRun(scope, run, logger); return; }
      assertCurrent(ctx, run, true);
      if (!isEnabled(c.agentId)) {
        safeDebug(logger, 'jev-runtime', result?.ok === true ? 'shadow_accepted' : 'shadow_rejected', proposalSummary(result));
        if (run) snapshot(run);
        return;
      }
      return await serialized(scope, c.agentId, async () => {
        if (!await eligible(event, ctx)) return;
        assertCurrent(ctx, run, true);
        if (run && resolveInside(ctx.workspaceDir, '.') !== run.workspaceDir) return;
        if (stable && result?.ok === true && !admission.controller.signal.aborted && admission.sequence > (scope.committed.get(c.agentId) || 0)) {
          const accepted = state.applyTimedEvidence(result.reaction, { eventId: admissionKey, observedAt: admission.observedAt, now: now(), dimensions: result.reactionDimensions });
          if (accepted) {
            scope.committed.set(c.agentId, admission.sequence);
            const mood = state.describeMood();
            privateWrite(c.workspaceDir, ['.emotional-state.json'], JSON.stringify({ ...mood, agentId: c.agentId, ts: now(), state: state.serializeState() }));
            privateWrite(c.workspaceDir, ['.current-mood.txt'], formatMoodFile(mood, c.agentId, now()));
          }
        }
        if (run) snapshot(run);
        assertCurrent(ctx, run, true);
        return { prependContext: buildJevMoodDirective(pool.describe(c.agentId), result?.ok === true ? Object.fromEntries(
          EMOTION_DIMENSIONS.filter(dim => (result.reactionDimensions === undefined || (Array.isArray(result.reactionDimensions) && result.reactionDimensions.includes(dim)))).map(dim => [dim, result.reaction[dim]])
        ) : null) };
      }, logger);
    } catch (error) {
      safeDebug(logger, 'jev-runtime', 'prompt_skipped');
      if (run) closeRun(scope, run, logger);
      return undefined;
    }
  }

  async function resolveExecEnv(event = {}, ctx = {}) {
    let run;
    try {
      const c = coordinates(ctx);
      if (!c?.sessionKey || !c.sessionId || !c.runId || !c.workspaceDir || !configured(c.agentId) || generation !== scope.generation) return {};
      trim(scope, now(), logger);
      run = scope.runs.get(c.key);
      if (!run || run.workspaceDir !== c.workspaceDir || !run.path) return {};
      if (event.sessionKey && event.sessionKey !== c.sessionKey) return {};
      if (!await eligible(event, ctx)) { closeRun(scope, run, logger); return {}; }
      assertCurrent(ctx, run);
      const path = snapshot(run);
      return { PLUR1BUS_SPEECH_CONTEXT_FILE: path, PLUR1BUS_SPEECH_RUN_ID: c.runId };
    } catch (error) {
      safeDebug(logger, 'jev-runtime', 'exec_context_skipped');
      if (run) closeRun(scope, run, logger);
      return {};
    }
  }

  async function endRun(event = {}, ctx = {}) {
    const agentId = identity(ctx.agentId ?? event.agentId);
    const sessionKey = identity(ctx.sessionKey ?? event.sessionKey);
    const sessionId = identity(ctx.sessionId ?? event.sessionId);
    const runId = identity(ctx.runId ?? event.runId);
    if (!agentId || (!runId && !sessionKey && !sessionId)) return;
    const endedAt = now();
    if (!runId && sessionId) {
      const endedSession = hash([agentId, sessionKey, sessionId]);
      retireSession(scope, endedSession, endedAt);
      deleteHistory(scope, endedSession);
    }
    if (runId && sessionKey && sessionId) scope.tombstones.set(hash([agentId, sessionKey, sessionId, runId]), endedAt + RUN_TTL_MS);
    for (const run of scope.runs.values()) {
      if (run.agentId !== agentId || (sessionKey && run.sessionKey !== sessionKey) || (sessionId && run.sessionId !== sessionId) || (runId && run.runId !== runId)) continue;
      // Only assistant-authored visible text, never tools, system or injected user context.
      // A run that ended without an answer must not repeat the previous one.
      const messages = Array.isArray(event.messages) ? event.messages : [];
      const assistant = messages.slice(messages.findLastIndex(message => message?.role === 'user') + 1).findLast(message => message?.role === 'assistant');
      const text = assistant ? extractMessageText(assistant) : '';
      if (validJevText(text) && text.trim()) touchHistory(scope, run.session, [...(scope.histories.get(run.session) || []), { role: 'assistant', content: text }].slice(-2), endedAt);
      if (!runId) { retireSession(scope, run.session, endedAt); deleteHistory(scope, run.session); }
      closeRun(scope, run, logger);
    }
  }

  // main: the host registers these (adapter/openclaw/plugin.js); a caller
  // that already holds a host hook registrar may pass it as `registerHook`.
  const hooks = Object.freeze([
    ['before_prompt_build', beforePrompt, { priority: 100 }],
    ['resolve_exec_env', resolveExecEnv],
    ['agent_end', endRun, { priority: 100 }],
    ['session_start', (event = {}, ctx = {}) => {
      const agentId = identity(ctx.agentId ?? event.agentId);
      const sessionKey = identity(ctx.sessionKey ?? event.sessionKey);
      const sessionId = identity(ctx.sessionId ?? event.sessionId);
      if (agentId && sessionKey && sessionId && configured(agentId) && generation === scope.generation) {
        bindSession({ agentId, sessionKey, sessionId, session: hash([agentId, sessionKey, sessionId]) });
      }
    }, { priority: 100 }],
    ['session_end', (event, ctx) => endRun({ ...event, runId: undefined }, { ...ctx, runId: undefined }), { priority: 100 }],
    ['before_reset', (event, ctx) => endRun({ ...event, runId: undefined }, { ...ctx, runId: undefined }), { priority: 100 }],
    ['gateway_stop', () => {
      for (const run of scope.runs.values()) closeRun(scope, run, logger);
      scope.histories.clear();
      scope.historyTouchedAt.clear();
    }],
  ].map(entry => Object.freeze(entry)));
  if (typeof registerHook === 'function') {
    for (const [name, handler, options] of hooks) {
      if (options) registerHook(name, handler, options); else registerHook(name, handler);
    }
  }
  return { beforePrompt, resolveExecEnv, endRun, isEnabled, captureLegacyOwnership, hooks, bindDecisionClient };
}
