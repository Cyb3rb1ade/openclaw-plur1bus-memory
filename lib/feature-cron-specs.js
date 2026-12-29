/**
 * lib/feature-cron-specs.js — host-neutral feature-cron job specs.
 *
 * REQUIRED_FEATURE_CRONS is the shipped job table (name, schedule, message).
 * OpenClaw native argv and CLI planning live in lib/setup/feature-cron-*.js;
 * engine/** imports this file so it never reaches those modules.
 */

import { fallbackAgentId, isHostAgent, knownAgents, unboundChannelAgentId } from "./featureModels.js";

export const REQUIRED_FEATURE_CRONS = [
  {
    name: "plur1bus persona-evolve",
    feature: "persona-evolve",
    command: "/plur1bus internal persona-evolve",
    message: "/plur1bus internal persona-evolve",
    description: "Daily persona-voice evolution, auto-applied (low-traffic slot); brakes in personaVoice.minDaysBetween/minOutcomes.",
    // 7.12.38: daily 04:15 instead of Sunday 04:15. The weekly slot plus a
    // single marker per run made the profile evolve at most once a week; the
    // brakes now live in evolvePersonaVoice (state file), not in the cadence.
    // Per-agent installs stagger off this base — see staggerPersonaEvolveSchedule.
    // Override via personaVoice.cron / personaVoice.timezone.
    schedule: { kind: "cron", expr: "15 4 * * *" },
    needsDelivery: false,
  },
  {
    name: "plur1bus afterthought",
    feature: "afterthought",
    command: "/plur1bus internal afterthought",
    // OpenClaw cron payload.message is what the job actually runs; keep
    // message equal to command.
    message: "/plur1bus internal afterthought",
    description: "Checks durable 15–120 minute conversation-idle deadlines; model calls happen only when due.",
    schedule: { kind: "every", everyMs: 60 * 1000 },
    needsDelivery: true,
  },
  {
    name: "plur1bus consolidate-daily",
    feature: "consolidate-daily",
    command: "/plur1bus internal consolidate-daily",
    message: "/plur1bus internal consolidate-daily",
    description: "Daily memory consolidation and proposal generation.",
    schedule: { kind: "cron", expr: "0 4 * * *" },
    timezone: "Europe/Berlin",
    needsDelivery: false,
  },
  {
    name: "plur1bus auto-accept-stale",
    feature: "auto-accept-stale",
    command: "/plur1bus internal auto-accept-stale",
    message: "/plur1bus internal auto-accept-stale",
    description: "Turn critical cards left without a review for more than 24 hours into plain notes.",
    schedule: { kind: "cron", expr: "50 4 * * *" },
    timezone: "Europe/Berlin",
    needsDelivery: false,
  },
  {
    name: "plur1bus embedding-drain",
    feature: "embedding-drain",
    command: "/plur1bus internal embedding-drain",
    message: "/plur1bus internal embedding-drain",
    description: "Drain the Neo embedding queue outside the agent_end hook budget.",
    schedule: { kind: "cron", expr: "20 3 * * *" },
    timezone: "Europe/Berlin",
    needsDelivery: false,
  },
  {
    name: "plur1bus emotion-refine",
    feature: "emotion-refine",
    command: "/plur1bus internal emotion-refine",
    message: "/plur1bus internal emotion-refine",
    description: "Refine capture-time emotion scores with the tier-3 LLM classifier outside the agent_end hook.",
    schedule: { kind: "every", everyMs: 60 * 60 * 1000 },
    needsDelivery: false,
  },
  {
    name: "plur1bus post-turn-refine",
    feature: "post-turn-refine",
    command: "/plur1bus internal post-turn-refine",
    message: "/plur1bus internal post-turn-refine",
    description: "Run the queued post-turn light dreams and episode extraction outside the finished turn.",
    schedule: { kind: "every", everyMs: 20 * 60 * 1000 },
    needsDelivery: false,
  },
  {
    name: "plur1bus supersession-scan",
    feature: "supersession-scan",
    command: "/plur1bus internal supersession-scan",
    message: "/plur1bus internal supersession-scan",
    description: "Classify related chat memories in a per-agent supersession sidecar.",
    schedule: { kind: "every", everyMs: 60 * 60 * 1000 },
    needsDelivery: false,
  },
  {
    name: "plur1bus classify-recent",
    feature: "classify-recent",
    command: "/plur1bus internal classify-recent",
    message: "/plur1bus internal classify-recent",
    description: "Classify recent critical memories and deliver approved push messages.",
    schedule: { kind: "every", everyMs: 3 * 60 * 60 * 1000 },
    needsDelivery: true,
  },
  {
    name: "plur1bus rem-dream",
    feature: "rem-dream",
    command: "/plur1bus internal rem-dream",
    message: "/plur1bus internal rem-dream",
    description: "Nightly REM pattern and narrative processing.",
    schedule: { kind: "cron", expr: "15 1 * * *" },
    timezone: "Europe/Berlin",
    needsDelivery: false,
  },
  {
    name: "plur1bus skill-miner",
    feature: "skill-miner",
    command: "/plur1bus internal skill-miner",
    message: "/plur1bus internal skill-miner",
    description: "Mine reusable skills from durable memory evidence.",
    schedule: { kind: "cron", expr: "0 5 * * *" },
    timezone: "Europe/Berlin",
    needsDelivery: false,
  },
  {
    name: "plur1bus discover-semantic-links",
    feature: "discover-semantic-links",
    command: "/plur1bus internal discover-semantic-links",
    message: "/plur1bus internal discover-semantic-links",
    description: "Refresh the private Semantic Lens and run confirmed Obsidian semantic-link discovery when configured.",
    schedule: { kind: "cron", expr: "0 2 * * *" },
    timezone: "Europe/Berlin",
    needsDelivery: false,
  },
  {
    name: "plur1bus gc-run",
    feature: "gc-run",
    command: "/plur1bus internal gc-run",
    message: "/plur1bus internal gc-run",
    description: "Archive garbage-collectable memories once the daily consolidation has run.",
    schedule: { kind: "cron", expr: "45 4 * * *" },
    timezone: "Europe/Berlin",
    needsDelivery: false,
    singleton: true,
  },
];

export const MESSAGE_CONTRACT_MIGRATIONS = [
  {
    find:
      "/plur1bus internal afterthought\n\n" +
      "Delivery contract: the job returns JSON. If it has a `text` field, " +
      "send exactly that text as the message, verbatim, with no additional " +
      "commentary. If `skipped` is true, output NOTHING at all.",
    replace: "/plur1bus internal afterthought",
  },
  {
    find:
      "/plur1bus internal afterthought\n\n" +
      "Delivery contract: the job returns JSON. If it has a `text` field, " +
      "send exactly that text as the message, verbatim, with no additional " +
      "commentary. If `skipped` is true, reply with exactly NO_REPLY and " +
      "nothing else — do not invent content.",
    replace: "/plur1bus internal afterthought",
  },
  {
    find:
      "/plur1bus internal classify-recent\n\n" +
      "Delivery contract: the job returns JSON. If `pushMessages` is a non-empty array, " +
      "send each array entry verbatim as a separate message, with no additional commentary. " +
      "If `pushMessages` is absent or empty, reply with exactly NO_REPLY and nothing else — " +
      "do not invent content.",
    replace: "/plur1bus internal classify-recent",
  },
];

const LEGACY_HOST_RESULT_SEPARATOR = "\n\n[PLUR1BUS] ";

/**
 * @param {unknown} message
 * @returns {object|null}
 */
export function resolveDirectFeatureCronSpec(message) {
  if (typeof message !== "string") return null;
  const canonicalMessage =
    MESSAGE_CONTRACT_MIGRATIONS.find((candidate) => candidate.find === message)?.replace
    ?? message;
  return REQUIRED_FEATURE_CRONS.find(
    (spec) =>
      (spec.feature === "afterthought" || spec.feature === "classify-recent")
      && spec.message === canonicalMessage,
  ) ?? null;
}

/**
 * Match shipped direct-feature messages, including exact legacy carrier
 * contracts and the result envelope injected by PLUR1BUS's previous host
 * dispatcher before it incorrectly continued into the model. Deliberately
 * does not trim or accept other custom prefixes/suffixes.
 *
 * @param {unknown} message
 * @returns {boolean}
 */
export function isGuardedDirectFeatureCronMessage(message) {
  if (resolveDirectFeatureCronSpec(message)) return true;
  if (typeof message !== "string") return false;
  const shippedMessages = new Set([
    ...REQUIRED_FEATURE_CRONS
      .filter((spec) => spec.feature === "afterthought" || spec.feature === "classify-recent")
      .map((spec) => spec.message),
    ...MESSAGE_CONTRACT_MIGRATIONS.map((migration) => migration.find),
  ]);
  for (const shippedMessage of shippedMessages) {
    const envelopePrefix = `${shippedMessage}${LEGACY_HOST_RESULT_SEPARATOR}`;
    if (message.startsWith(envelopePrefix) && message.length > envelopePrefix.length) return true;
  }
  return false;
}

/** Whether people reach this agent through a channel: by a binding, or because the host gives it the unbound messages. */
export const hasChannel = (agent, unboundAgentId = null) => Number(agent?.bindings) > 0 || (Boolean(agent?.id) && agent.id === unboundAgentId);

/**
 * Select which agents get feature crons: agents with a channel only (see
 * hasChannel; subagents never get crons, both because the user doesn't want
 * automation running against them and for compute-cost reasons), deduplicated
 * to exactly one agent per workspace.
 *
 * Ausnahme: ist überhaupt kein Agent gebunden (CLI-/API-only-Installation),
 * fällt die Auswahl auf den Hauptagenten zurück — sonst bekäme eine solche
 * Installation stillschweigend gar keine Feature-Crons.
 *
 * All PLUR1BUS state these crons touch (.proactive-governor.json,
 * persona-voice.md, .dream-echoes.jsonl, .afterthought-state.json, ...) is
 * keyed by workspaceDir, not agentId — two crons on agents sharing one
 * workspace would double-fire against the same state files. Deterministic
 * tiebreak per workspace: an agent with a binding before the one that gets
 * the unbound messages, then `isDefault: true`, else the bound agent with the
 * most bindings, else alphabetically-first id.
 *
 * @param {Array<{id: string, workspace?: string, bindings?: number, isDefault?: boolean}>} agents
 * @param {{defaultAgentId?: string, unboundAgentId?: string|null}} [options] fallback for unbound
 *   installations; the agent that gets the unbound messages (unboundChannelAgentId)
 * @returns {Array<{id: string, isDefault: boolean}>} deterministically
 *   ordered (isDefault first, then alphabetical by id) — also the order
 *   used as the stagger index for persona-evolve.
 */
export function selectAgentsForCronSetup(agents, options = {}) {
  const all = (Array.isArray(agents) ? agents : []).filter((a) => a?.id);
  let bound = all.filter((a) => hasChannel(a, options?.unboundAgentId));

  // Eine Installation ganz ohne Kanalbindungen — reiner CLI- oder API-Betrieb —
  // hat keinen einzigen gebundenen Agenten. Ohne Rückfall entstünden dort
  // stillschweigend null Feature-Crons: PLUR1BUS läuft, lernt aber nie nach.
  // Beobachtet 12.09.26 auf einer fremden Installation.
  //
  // Der Rückfall greift NUR, wenn niemand über einen Kanal erreichbar ist, und NUR auf einen
  // Agenten, der sich zweifelsfrei als Hauptagent ausweist: als Standard
  // markiert, vom Aufrufer benannt, oder OpenClaws konventionelles `main`.
  // Ein beliebiger Agent käme nicht in Frage — sonst bekäme in einer
  // Installation mit Subagenten ausgerechnet einer von ihnen die Crons, und
  // genau das soll der bindings-Filter verhindern.
  if (bound.length === 0 && all.length > 0) {
    const fallback = all.find((a) => a.isDefault)
      ?? (typeof options?.defaultAgentId === "string" && options.defaultAgentId
        ? all.find((a) => a.id === options.defaultAgentId)
        : undefined)
      ?? all.find((a) => a.id === "main");
    if (fallback) bound = [fallback];
  }

  const byWorkspace = new Map();
  for (const a of bound) {
    const wsKey = a.workspace || ` no-workspace:${a.id}`;
    const existing = byWorkspace.get(wsKey);
    if (!existing) {
      byWorkspace.set(wsKey, a);
      continue;
    }
    const aIsDefault = Boolean(a.isDefault);
    const eIsDefault = Boolean(existing.isDefault);
    let preferA = false;
    if ((Number(a.bindings) > 0) !== (Number(existing.bindings) > 0)) {
      preferA = Number(a.bindings) > 0;
    } else if (aIsDefault !== eIsDefault) {
      preferA = aIsDefault;
    } else {
      const aBindings = Number(a.bindings) || 0;
      const eBindings = Number(existing.bindings) || 0;
      if (aBindings !== eBindings) {
        preferA = aBindings > eBindings;
      } else {
        preferA = String(a.id) < String(existing.id);
      }
    }
    if (preferA) byWorkspace.set(wsKey, a);
  }

  const selected = [...byWorkspace.values()].map((a) => ({ id: a.id, isDefault: Boolean(a.isDefault) }));

  // `openclaw agents list --json` may flag no agent as default at all (seen
  // live on 2026.9.1 with directory-defined agents). Without a default the
  // stagger order turned alphabetical, legacy single-agent jobs stopped
  // counting for anybody, and the singleton collector moved to whichever
  // agent sorted first. Fall back to the operator-supplied id, then to
  // OpenClaw's conventional `main`.
  if (!selected.some((a) => a.isDefault)) {
    const preferred = [options?.defaultAgentId, "main"].filter((id) => typeof id === "string" && id.length > 0);
    const fallback = preferred.map((id) => selected.find((a) => a.id === id)).find(Boolean);
    if (fallback) fallback.isDefault = true;
  }

  return selected.sort((x, y) => {
    if (x.isDefault !== y.isDefault) return x.isDefault ? -1 : 1;
    return x.id.localeCompare(y.id);
  });
}

/**
 * Every agent whose store or queue the jobs of single agents work on, also when
 * several share a workspace.
 *
 * @param {object} hostConfig OpenClaw config
 * @returns {string[]} agent ids of the running host
 */
export function cronAgentIds(hostConfig) {
  // Counted like `agents list`, which the setup reads.
  const bindings = (Array.isArray(hostConfig?.bindings) ? hostConfig.bindings : []).filter((binding) => binding?.type !== "acp");
  const defaultAgentId = fallbackAgentId(hostConfig);
  // Without workspaces: selecting then keeps every agent, not one per workspace.
  const agents = knownAgents(hostConfig).map(({ id }) => ({
    id, isDefault: id === defaultAgentId, bindings: bindings.filter((binding) => isHostAgent(binding?.agentId, id)).length,
  }));
  return selectAgentsForCronSetup(agents, { unboundAgentId: unboundChannelAgentId(hostConfig) }).map(({ id }) => id);
}
