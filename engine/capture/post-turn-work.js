/**
 * engine/capture/post-turn-work.js — Light-Traum and episode extraction
 * shared by capture (inline or queued) and the post-turn-refine job.
 *
 * Hosts that revoke caller identity after the turn refuse plugin LLM calls
 * made from capture. Those hosts set runtime.deferPostTurnLlm and declare
 * host.capabilities.postTurnRefineScheduled so capture can enqueue the work
 * for the post-turn-refine job. The engine default is inline
 * (deferPostTurnLlm=false).
 */

/** Fixed log reason when defer is on but the host has not scheduled the drain. */
export const POST_TURN_REFINE_UNSCHEDULED_REASON = "post-turn-refine-unscheduled";

/**
 * Whether capture should enqueue light-dream and episode work.
 * Requires a true configured default or call-local override, and a host that
 * has scheduled `post-turn-refine`. Otherwise the inline path runs.
 *
 * @param {object} [cfg]
 * @param {object} [host]
 * @param {boolean} [override] Call-local choice; omitted keeps the configured default.
 * @returns {boolean}
 */
export function shouldDeferPostTurnLlm(cfg, host, override) {
  if ((typeof override === "boolean" ? override : cfg?.runtime?.deferPostTurnLlm) !== true) return false;
  if (host?.capabilities?.postTurnRefineScheduled === true) return true;
  const source = typeof override === "boolean" ? "capture option deferPostTurnLlm" : "runtime.deferPostTurnLlm";
  host?.logger?.warn?.(
    `memory-lancedb-namespaced: ${source}=true but post-turn-refine is not scheduled; running light dream and episodes inline (reason=${POST_TURN_REFINE_UNSCHEDULED_REASON})`,
  );
  return false;
}

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { buildEpisodeAnchorEdges } from "../../lib/memory-graph.js";
import { join } from "node:path";
import { throwIfAborted } from "../../lib/abort.js";
import { LIGHT_DREAM_MODEL_FAILED, lightDream, writeLightDreamToVault } from "../../lib/dreaming/light-dream.js";
import { lightDreamIdentity } from "./light-dream-identity.js";
import { recordLightDreamRun } from "../../lib/dreaming/dreaming-status-provider.js";
import { filterAlreadyEpisoded, mergeEpisodedTurnIds } from "../../lib/episode-watermark.js";
import { EPISODE_MAX_GAP_MINUTES, extractEpisodesWithState, findEpisodeCardPath, writeEpisodeToVault } from "../../lib/episodes.js";
import { withLlmCallContext } from "../../lib/llm-result-cache.js";
import { describeError } from "../../lib/log-redact.js";
import { resolveMemoryRequestContext } from "../../lib/memory-request-context.js";
import { writeNeoPatiently } from "../../lib/neo-arch.js";
import { sliceUtf16Safe } from "../../lib/text-utils.js";
import { EPISODED_TURN_ID_MEMORY } from "../runtime/constants.js";

/**
 * The hook-context fields the two post-turn runs read. Stored on the queue
 * entry so the cron can reconstruct the work without the original event.
 *
 * @param {object} [ctx]
 * @returns {object}
 */
export function postTurnContext(ctx = {}) {
  const pick = (value) => (typeof value === "string" || typeof value === "number" ? value : undefined);
  return {
    workspaceDir: pick(ctx?.workspaceDir),
    workspaceKey: pick(ctx?.workspaceKey),
    sessionKey: pick(ctx?.sessionKey),
    userId: pick(ctx?.userId),
    senderId: pick(ctx?.senderId),
    channel: pick(ctx?.channel),
    messageProvider: pick(ctx?.messageProvider),
    accountId: pick(ctx?.accountId ?? ctx?.channelContext?.accountId),
    chatId: pick(ctx?.chatId),
    // 7.21.1: the user principal the recall proved for this turn (or "").
    provedUserPrincipal: pick(ctx?.provedUserPrincipal),
  };
}

/** Fewest turns a light dream reflects on. Smaller runs wait for the next ones. */
const LIGHT_DREAM_MIN_TURNS = 3;
/** Most turns of one dream, of one run and of the waiting list. */
const LIGHT_DREAM_MAX_TURNS = 50;
/** The dream quotes 300 characters of a turn; the rest only serves the pattern search. */
const OPEN_DREAM_TURN_CHARS = 600;
const OPEN_DREAM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DREAMED_TURN_ID_MEMORY = 200;
/** Waits between the attempts to dream about the same turns. After the last one they are given up. */
const DREAM_RETRY_WAITS_MS = [10, 60, 6 * 60, 24 * 60].map((minutes) => minutes * 60_000);

/** Notes a failed attempt on a waiting turn (`failedAt`: the next one has to wait). */
function failedDreamTurn(turn, mustWait) {
  const attempts = (Number(turn.attempts) || 0) + 1;
  return { ...turn, attempts, failedAt: mustWait || attempts > 1 ? Date.now() : undefined };
}

/** Whether the last failure of a waiting turn is too recent for another attempt. */
function dreamRetryPending(turn, now) {
  const waited = now - turn.failedAt;
  return waited >= 0 && waited < DREAM_RETRY_WAITS_MS[turn.attempts - 1];
}

/**
 * Who and where the turns of a run come from, as a hash. One session can carry
 * several senders, chats or accounts, and a dream is bound to a single one.
 */
function dreamIdentityKey(ctx, requestContext, aclBindings) {
  const identity = [
    aclBindings?.scope, aclBindings?.ownerUserId,
    requestContext?.workspaceIdentity ?? ctx?.workspaceKey,
    requestContext?.userId || ctx?.userId || ctx?.senderId,
    requestContext?.channel || ctx?.channel || ctx?.messageProvider,
    requestContext?.accountId || ctx?.accountId || ctx?.channelContext?.accountId,
    requestContext?.chatId || ctx?.chatId,
  ].map((part) => String(part ?? ""));
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 16);
}

/**
 * Adds the turns of a run to the waiting ones and picks those of its identity.
 * @param {object} state session state (`openDreamTurns`, `dreamedTurnIds`)
 * @param {object[]} turns turn events of the run
 * @param {string} identity see `dreamIdentityKey`
 * @returns {{batch: object[], open: object[], retryPending: boolean, added: number, expired: number, dropped: number, skipped: number}}
 *   `open`: the list to store; `skipped`: size of a run that is too large for a dream
 */
function collectDreamTurns(state, turns, identity, now = Date.now()) {
  const dreamed = new Set(state.dreamedTurnIds || []);
  const stored = (Array.isArray(state.openDreamTurns) ? state.openDreamTurns : []).filter((turn) => turn?.id && !dreamed.has(turn.id));
  const held = stored.filter((turn) => now - turn.heldAt < OPEN_DREAM_TTL_MS);
  const heldIds = new Set(held.map((turn) => turn.id));
  let fresh = turns.filter((turn) => !dreamed.has(turn.id) && !heldIds.has(turn.id));
  const skipped = fresh.length > LIGHT_DREAM_MAX_TURNS ? fresh.length : 0;
  if (skipped) fresh = [];
  const all = [...held, ...fresh.map((turn) => ({
    id: turn.id,
    role: turn.role,
    content: sliceUtf16Safe(turn.content || "", 0, OPEN_DREAM_TURN_CHARS),
    createdAt: turn.createdAt,
    identity,
    heldAt: now,
  }))];
  const open = all.slice(-LIGHT_DREAM_MAX_TURNS);
  const complete = new Map(turns.map((turn) => [turn.id, turn]));
  const own = open.filter((turn) => turn.identity === identity);
  const batch = own.map((turn) => complete.get(turn.id)
    || { ...turn, agentId: turns[0]?.agentId, workspaceKey: turns[0]?.workspaceKey });
  return { batch, open, retryPending: own.some((turn) => dreamRetryPending(turn, now)), added: fresh.length, expired: stored.length - held.length, dropped: all.length - open.length, skipped };
}

/**
 * @param {object} deps engine capture/job context
 * @returns {{runLightDreamPostTurn: Function, runEpisodePostTurn: Function}}
 */
export function createPostTurnWorkers(deps) {
  const {
    embeddings,
    conversationInsightsLlmCfg,
    dreamNarrativeLlmCfg,
    dreamEchoLlmCfg,
    personaVoiceLlmCfg,
    skillMinerEnabled,
    mergingEnabled,
    experienceGate = null,
    callLlm,
    logger,
    dreamNarrativeCfg,
    resolveTemperamentName,
    cfg,
    memoryWorkspaceAliases,
    baseDbPath,
    emotionalPool,
    episodeExtractionLlmCfg,
  } = deps;

  // 7.26.0 Erlebnis-Stufe je Agent: ohne Stufe der Wert des Aufrufers.
  const xp = (agentId, feature, current) => (experienceGate ? experienceGate.enabled(agentId, feature, current) : current);

  /**
   * Light dream for one finished run. Turns wait in the session state until the
   * batch is large enough, so a run counts as done once its turns are stored.
   * @param {object} params
   * @param {object|null} [params.memoryCtx] Caller-resolved memory context (Engine path)
   * @param {((work: () => Promise<boolean>) => Promise<boolean>)|null} [params.run] wraps the dream itself, not the waiting
   * @returns {Promise<boolean>} false: the same turns have to be handed over again
   */
  const runLightDreamPostTurn = ({ agentId, ctx, memoryCtx = null, neoStore, db, normalizedTurns, digestHash, signal = null, run = null }) => exclusiveInSession("light-dream", neoStore, async () => {
    const state = neoStore.readHooks().agent_end || {};
    if ((state.processedDreams || []).includes(digestHash)) {
      logger.info?.(`memory-lancedb-namespaced: light dream already processed for this session (digest=${digestHash})`);
      return true;
    }
    const { requestContext: lightRequestContext, aclBindings: lightAclBindings } = lightDreamIdentity(memoryCtx, () => resolveMemoryRequestContext({
      agentId,
      workspaceDir: ctx?.workspaceDir,
      workspaceKey: ctx?.workspaceKey,
      userId: ctx?.userId ?? ctx?.senderId,
      channel: ctx?.channel ?? ctx?.messageProvider,
      accountId: ctx?.accountId ?? ctx?.channelContext?.accountId,
      chatId: ctx?.chatId,
    }, { workspaceAliases: memoryWorkspaceAliases }), { provedUserPrincipal: ctx?.provedUserPrincipal });
    const { batch, open, retryPending, added, expired, dropped, skipped } = collectDreamTurns(
      state, normalizedTurns, dreamIdentityKey(ctx, lightRequestContext, lightAclBindings),
    );
    if (skipped) logger.info?.(`memory-lancedb-namespaced: skipping light dream - too many turns (${skipped})`);
    if (expired || dropped) logger.info?.(`memory-lancedb-namespaced: waiting light dream turns discarded (agent=${agentId}, expired=${expired}, over limit=${dropped})`);
    if (added || expired || dropped) {
      // Stored before the dream: after a failure or a restart the turns are
      // still there, bound to the sender they came from.
      try {
        await commitPostTurn(neoStore, { openDreamTurns: open });
      } catch (holdErr) {
        logger.warn?.(`memory-lancedb-namespaced: light dream turns not stored: ${describeError(holdErr)}`);
        return false;
      }
    }
    if (skipped) return true;
    if (batch.length < LIGHT_DREAM_MIN_TURNS) {
      if (batch.length) logger.info?.(`memory-lancedb-namespaced: light dream waits for more turns (${batch.length})`);
      return true;
    }
    if (retryPending) {
      logger.info?.(`memory-lancedb-namespaced: light dream waits after a failed attempt (agent=${agentId}, turns=${batch.length})`);
      return true;
    }
    const batchIds = new Set(batch.map((turn) => turn.id));
    const recordFailure = async (error) => {
      const latest = neoStore.readHooks()?.agent_end || {};
      const turns = (latest.openDreamTurns || []).map((turn) => (batchIds.has(turn?.id)
        ? failedDreamTurn(turn, error?.code === LIGHT_DREAM_MODEL_FAILED) : turn));
      const givenUp = turns.filter((turn) => turn?.attempts > DREAM_RETRY_WAITS_MS.length).map((turn) => turn.id);
      await commitPostTurn(neoStore, {
        openDreamTurns: turns.filter((turn) => !givenUp.includes(turn?.id)),
        ...(givenUp.length ? { dreamedTurnIds: [...(latest.dreamedTurnIds || []), ...givenUp].slice(-DREAMED_TURN_ID_MEMORY) } : {}),
      });
      if (givenUp.length) logger.warn?.(`memory-lancedb-namespaced: light dream given up after ${DREAM_RETRY_WAITS_MS.length + 1} attempts (agent=${agentId}, turns=${givenUp.length})`);
    };
    const dream = async () => {
      let personaIdentityText = "";
      if (ctx?.workspaceDir) {
        for (const identityFile of ["SOUL.md", "IDENTITY.md", "AGENT.md"]) {
          try {
            personaIdentityText = sliceUtf16Safe(readFileSync(join(ctx.workspaceDir, identityFile), "utf8"), 0, 2000);
            break;
          } catch (_) { /* try next */ }
        }
      }
      const dreamResult = await lightDream({
        turns: batch,
        neoStore,
        db,
        embeddings,
        insightLlmCfg: withLlmCallContext(
          conversationInsightsLlmCfg,
          agentId,
          "conversation-insights",
          { signal },
        ),
        narrativeLlmCfg: withLlmCallContext(
          dreamNarrativeLlmCfg,
          agentId,
          "dream-narrative",
          { signal },
        ),
        echoLlmCfg: withLlmCallContext(
          dreamEchoLlmCfg,
          agentId,
          "dream-echo",
          { signal },
        ),
        personaLlmCfg: (xp(agentId, "skillMiner", skillMinerEnabled) || xp(agentId, "merging", mergingEnabled)) && xp(agentId, "personaVoice", true) ? withLlmCallContext(
          personaVoiceLlmCfg,
          agentId,
          "persona-voice",
          { signal },
        ) : null,
        callLlm,
        logger,
        narrativeCfg: dreamNarrativeCfg,
        workspaceDir: ctx?.workspaceDir || null,
        temperamentName: resolveTemperamentName(agentId),
        personaSeedCfg: xp(agentId, "personaVoice", (cfg.personaVoice?.enabled ?? true) !== false)
          ? { agentId, lang: cfg.language || "de", identityText: personaIdentityText }
          : null,
        requestContext: lightRequestContext,
        aclBindings: lightAclBindings,
        signal,
        // Before the dream is stored: a dream that fails half-way must not be
        // dreamed and stored a second time.
        markDreamed: () => {
          // Read again: the dream took a while and other work commits here as well.
          const latest = neoStore.readHooks()?.agent_end || {};
          return commitPostTurn(neoStore, {
            processedDreams: [...(latest.processedDreams || []).slice(-100), digestHash],
            dreamedTurnIds: [...(latest.dreamedTurnIds || []), ...batchIds].slice(-DREAMED_TURN_ID_MEMORY),
            openDreamTurns: (latest.openDreamTurns || []).filter((turn) => !batchIds.has(turn?.id)),
          });
        },
      });
      if (ctx?.workspaceDir) {
        const diary = writeLightDreamToVault(dreamResult, ctx.workspaceDir, batch, {
          narrativeCfg: dreamNarrativeCfg,
          aclBindings: lightAclBindings,
        });
        if (diary.error) logger.warn?.("light_dream_vault_failed");
      }
      // Light sleep has no schedule; its last run is the only time the Memory
      // page can show for it.
      recordLightDreamRun({ baseDbPath, agentId }).catch((runErr) => {
        logger.debug?.(`memory-lancedb-namespaced: light dream run not recorded: ${describeError(runErr)}`);
      });
      return true;
    };
    const work = () => dream().catch(async (dreamErr) => {
      if (!signal?.aborted) {
        await recordFailure(dreamErr).catch((stateErr) => {
          logger.warn?.(`memory-lancedb-namespaced: failed light dream attempt not recorded (agent=${agentId}): ${describeError(stateErr)}`);
        });
      }
      throw dreamErr;
    });
    if (run) return run(work);
    return work().catch((dreamErr) => {
      logger.warn?.(`memory-lancedb-namespaced: light dream failed: ${describeError(dreamErr)}`);
      return false;
    });
  });

  // The edges only decorate episodes that are already committed. A failure
  // must not report the work as undone: a retry would write the episodes again.
  const appendEpisodeEdges = async (agentId, neoStore, episodes, episodeSources) => {
    if (!episodeSources.length || typeof neoStore.appendGraphEdges !== "function") return;
    let edges = [];
    try {
      edges = episodes.flatMap(ep => {
        const ids = new Set(ep.memoryIds);
        return buildEpisodeAnchorEdges([ep], episodeSources.filter(source => ids.has(source.turnId)));
      });
      if (edges.length) await writeNeoPatiently(neoStore, "appendGraphEdges", edges);
    } catch (edgeErr) {
      logger.warn?.(`memory-lancedb-namespaced: ${edges.length} episode anchor edge(s) not written (agent=${agentId}, episodes=${episodes.length}): ${describeError(edgeErr)}`);
    }
  };

  const runEpisodePostTurn = ({ agentId, ctx, sessionKey, neoStore, normalizedTurns, digestHash, episodeSources = [], signal = null }) => exclusiveInSession("episodes", neoStore, () => {
    const hooks = neoStore.readHooks();
    const processedEpisodes = hooks?.agent_end?.processedEpisodes || [];
    const sessionTurnIds = hooks?.agent_end?.episodedTurnIds || [];
    const episodedTurnIds = hooks?.knownEpisodedTurnIds || new Set(sessionTurnIds);
    // A reset watermark or an earlier queue entry can hand over turns that
    // already have an episode, next to new ones in the same span.
    const newTurns = normalizedTurns.filter(turn => !episodedTurnIds.has(turn?.id));
    if (newTurns.length < normalizedTurns.length) {
      logger.info(`memory-lancedb-namespaced: ${normalizedTurns.length - newTurns.length} bereits episodierte Turn(s) uebersprungen (agent=${agentId})`);
    }
    const openEpisodeState = hooks?.agent_end?.openEpisode || null;
    return extractEpisodesWithState(newTurns, {
      episodedTurnIds,
      workspaceKey: ctx?.workspaceKey,
      workspaceDir: ctx?.workspaceDir,
      sessionKey: sessionKey || "",
      mood: (() => { try { return emotionalPool.describe(agentId); } catch (_) { return null; } })(),
      openEpisode: openEpisodeState,
      agentId,
      llmCfg: xp(agentId, "merging", mergingEnabled) ? withLlmCallContext(
        episodeExtractionLlmCfg,
        agentId,
        "episode-extraction",
        { signal },
      ) : null,
      callLlm,
      logger,
      signal,
    }).then(async ({ episodes, openEpisode: nextOpenEpisode, continuedId }) => {
      throwIfAborted(signal, "episode commit aborted");
      const { fresh, skipped } = filterAlreadyEpisoded(episodes, episodedTurnIds);
      if (skipped > 0) {
        logger.info(`memory-lancedb-namespaced: ${skipped} bereits episodierte Spanne(n) uebersprungen (agent=${agentId})`);
      }
      const vaultPaths = new Map();
      if (fresh.length > 0) {
        throwIfAborted(signal, "episode commit aborted");
        if (typeof neoStore.appendEpisodesAsync === "function") await neoStore.appendEpisodesAsync(fresh);
        else neoStore.appendEpisodes(fresh);
        // Past this point an abort would leave written episodes without their
        // turn IDs, and the retry would write them again.
        const continuedCount = fresh.filter((ep) => ep.id === continuedId).length;
        logger.info(`memory-lancedb-namespaced: ${fresh.length} episode(s) extracted for agent=${agentId} (continued=${continuedCount}, turns=${fresh.map((ep) => ep.turnCount).join("/")})`);
        if (ctx?.workspaceDir) {
          for (const ep of fresh) {
            const replacePath = findEpisodeCardPath(ep, ctx.workspaceDir, ep.id === continuedId ? openEpisodeState?.vaultPath : null);
            const written = writeEpisodeToVault(ep, ctx.workspaceDir, { replacePath });
            if (written?.written) vaultPaths.set(ep.id, written.path);
            else if (written?.error) logger.warn?.(`memory-lancedb-namespaced: episode card not written: ${describeError(written.error)}`);
          }
        }
      }
      const mergedEpisodes = [...processedEpisodes.slice(-100), digestHash];
      const openEpisodeRecord = nextOpenEpisode
        ? { ...nextOpenEpisode, vaultPath: vaultPaths.get(nextOpenEpisode.id) || nextOpenEpisode.vaultPath || null }
        : null;
      await commitPostTurn(neoStore, {
        processedEpisodes: mergedEpisodes,
        episodedTurnIds: mergeEpisodedTurnIds(sessionTurnIds, fresh, EPISODED_TURN_ID_MEMORY),
        openEpisode: openEpisodeRecord,
      });
      await appendEpisodeEdges(agentId, neoStore, fresh, episodeSources);
      return true;
    }).catch((epErr) => {
      logger.warn?.(`memory-lancedb-namespaced: episode extraction failed: ${describeError(epErr)}`);
      return false;
    });
  });

  return { runLightDreamPostTurn, runEpisodePostTurn };
}

/**
 * Record finished post-turn work without blocking the event loop on the lock.
 * If this fails, the work counts as undone and runs again.
 * @param {object} neoStore
 * @param {object} meta
 * @returns {Promise<object|null>}
 */
export async function commitPostTurn(neoStore, meta) {
  return (neoStore.recordHookAsync ?? neoStore.recordHook)("agent_end", meta);
}

const postTurnTails = new Map();

/**
 * Inline post-turn work outlives its capture. The next capture of the session
 * must not read the hook state before that work has recorded its result, or
 * both would write an episode for the same turns.
 *
 * @param {string} key agent, workspace and session
 * @param {() => Promise<{settled: Promise<unknown>}>} start `settled` ends with the background work
 * @returns {{started: Promise<unknown>, waiting: boolean}} `waiting`: an earlier capture is still at work
 */
export function chainPostTurn(key, start) {
  const previous = postTurnTails.get(key);
  const started = previous ? previous.then(start) : start();
  // The caller reports a failed start; the chain only needs to know it ended.
  const tail = started.then((run) => run?.settled).then(() => {}, () => {});
  postTurnTails.set(key, tail);
  tail.then(() => { if (postTurnTails.get(key) === tail) postTurnTails.delete(key); });
  return { started, waiting: Boolean(previous) };
}

/**
 * One dream and one episode extraction per session at a time. The queue cron
 * and inline work can meet; both read the session state, work for a while and
 * write it back. `work` has to read that state itself.
 */
async function exclusiveInSession(kind, neoStore, work) {
  if (!neoStore.postTurnSession) return work();
  const { settled } = await chainPostTurn(`${kind}:${neoStore.postTurnSession}`, async () => ({ settled: work() })).started;
  return settled;
}

/** What a session loses with its snapshot: turns waiting for a dream, an episode that can still grow. */
function openPostTurnWork(session, now = Date.now()) {
  const turns = (Array.isArray(session?.openDreamTurns) ? session.openDreamTurns : []).filter((turn) => now - turn?.heldAt < OPEN_DREAM_TTL_MS).length;
  const episodes = Math.abs(now - Date.parse(session?.openEpisode?.endTime)) <= EPISODE_MAX_GAP_MINUTES * 60_000 ? 1 : 0;
  return { turns, episodes };
}

/** Share a session-specific hook snapshot between capture and queued work.
 * @param {object} store Agent-bound Neo store
 * @param {string} sessionKey Stable session key
 * @param {object} [logger] Reports open work lost with an evicted session
 * @returns {object} Store with isolated post-turn hook reads and writes
 */
export function postTurnStore(store, sessionKey, logger) {
  if (!sessionKey) return { ...store, readHooks: () => ({}), recordHook: () => null, recordHookAsync: async () => null };
  const name = "post-turn:" + createHash("sha256").update(String(sessionKey)).digest("hex");
  const eviction = {
    isBusy: (session) => { const { turns, episodes } = openPostTurnWork(session); return turns + episodes > 0; },
    onEvicted(sessions) {
      const lost = sessions.map((session) => openPostTurnWork(session));
      const sum = (field) => lost.reduce((total, work) => total + work[field], 0);
      if (sum("turns") + sum("episodes") > 0) {
        logger?.warn?.(`memory-lancedb-namespaced: session state evicted with open work (sessions=${sessions.length}, waiting light dream turns=${sum("turns")}, open episodes=${sum("episodes")})`);
      }
    },
  };
  return {
    ...store,
    postTurnSession: JSON.stringify([store.paths?.hooks, name]),
    readHooks() {
      const state = store.readHooks();
      const session = state?.[name];
      const hooks = session ? { agent_end: session } : {};
      // The session snapshot can be evicted, and its watermark with it. Turn IDs
      // contain the session key, so the agent-wide lists (applyHookRecord) prove
      // the work without mixing sessions.
      const shared = state?.agent_end;
      hooks.knownEpisodedTurnIds = new Set([shared?.legacyEpisodedTurnIds, shared?.episodedTurnIds, session?.episodedTurnIds]
        .flatMap(ids => (Array.isArray(ids) ? ids : [])));
      return hooks;
    },
    recordHook: (_hookName, meta) => store.recordHook(name, meta, { eviction }),
    // Commits of finished work wait as long as the append before them did.
    recordHookAsync: (_hookName, meta) => store.recordHookAsync(name, meta, { patient: true, eviction }),
  };
}
