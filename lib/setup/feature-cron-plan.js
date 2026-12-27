import { decodeFeatureCron } from "../feature-cron-decoder.js";
import { hostAccountId as discordAccountId, parseDeliveryRoute } from "../chat-route.js";
import { agentOwners, hostAgentEntries, hostAgentId, isHostAgent, unboundChannelAgentId } from "../featureModels.js";
import { ownersNamePeer } from "../recall-context.js";
import {
  CRON_SAFETY_DISABLED_SUFFIX,
  buildNativeFeatureCommandArgv,
  commandFromNativeFeaturePayload,
  hasShippedFeaturePayload,
  hasShippedAgentTurnShape,
  isInstallerJobName,
  isShippedFeatureName,
  isShippedNativeFeatureCommandPayload,
  isNativeFeatureCommandPayload,
  featureCronCommand,
  planNativeFeaturePayloadMigration,
} from "./feature-cron-native.js";
import {
  MESSAGE_CONTRACT_MIGRATIONS,
  REQUIRED_FEATURE_CRONS,
  isGuardedDirectFeatureCronMessage,
  resolveDirectFeatureCronSpec,
  selectAgentsForCronSetup,
} from "../feature-cron-specs.js";

export {
  MESSAGE_CONTRACT_MIGRATIONS,
  REQUIRED_FEATURE_CRONS,
  isGuardedDirectFeatureCronMessage,
  selectAgentsForCronSetup,
};

/**
 * lib/setup/feature-cron-plan.js — pure planning logic for the feature-cron
 * self-setup. No I/O here — see
 * scripts/setup-feature-crons.mjs for the shell that executes the plan via
 * the `openclaw` CLI.
 *
 * Design:
 * - REQUIRED_FEATURE_CRONS mirrors the real `openclaw cron list --json` job
 *   shape (name + payload.message running "/plur1bus internal <job>"),
 *   observed on a live installation — see the field names below.
 * - planFeatureCrons() is idempotent: re-running it against the current
 *   `openclaw cron list --json` output never proposes a duplicate.
 * - Delivery-needing jobs default to created-but-disabled when no safe,
 *   unanimous target can be derived. Non-delivery jobs pin delivery off.
 * - Multi-agent: planFeatureCrons(existingJobs, specs, { agents }) plans a
 *   per-agent job (`plur1bus <feature> <agentId>`) for every selected spec
 *   and every entry
 *   in `agents` (already filtered/deduped by the caller — see
 *   selectAgentsForCronSetup). Legacy bare-name planning remains
 *   available but uses the same strict agent ownership rules.
 */

const PLUGIN_ID = "memory-lancedb-namespaced";

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const SECRET_PROVIDER_ALIAS_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const ENV_SECRET_REF_ID_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/;
const EXEC_SECRET_REF_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,255}$/;
const REDACTED_SECRET_REF_ID = "__OPENCLAW_REDACTED__";

function isValidFileSecretRefId(value) {
  if (value === "value") return true;
  if (!value.startsWith("/")) return false;
  return value.slice(1).split("/").every((segment) => /^(?:[^~]|~0|~1)*$/.test(segment));
}

function isValidExecSecretRefId(value) {
  if (!EXEC_SECRET_REF_ID_PATTERN.test(value)) return false;
  return value.split("/").every((segment) => segment !== "." && segment !== "..");
}

function isValidTelegramSecretRef(value) {
  if (!isPlainObject(value) || Object.keys(value).length !== 3) return false;
  if (!SECRET_PROVIDER_ALIAS_PATTERN.test(value.provider)) return false;
  if (!["env", "file", "exec"].includes(value.source) || typeof value.id !== "string") return false;
  if (value.id === REDACTED_SECRET_REF_ID) return true;
  if (value.source === "env") return ENV_SECRET_REF_ID_PATTERN.test(value.id);
  if (value.source === "file") return isValidFileSecretRefId(value.id);
  return isValidExecSecretRefId(value.id);
}

function hasTelegramRootAccountEvidence(telegram) {
  const botToken = telegram.botToken;
  const hasBotToken = (typeof botToken === "string" && botToken.trim().length > 0)
    || isValidTelegramSecretRef(botToken);
  const hasTokenFile = typeof telegram.tokenFile === "string" && telegram.tokenFile.trim().length > 0;
  return hasBotToken || hasTokenFile || Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim());
}

function isValidCronExpression(value) {
  if (typeof value !== "string") return false;
  const fields = value.trim().split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return false;
  if (!fields.every((field) => /^[a-z0-9*/?,#lw-]+$/i.test(field))) return false;

  const ranges = fields.length === 6
    ? [[0, 59], [0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]
    : [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const monthIndex = fields.length - 2;
  const dayOfWeekIndex = fields.length - 1;
  const dayOfMonthIndex = fields.length - 3;
  const monthNames = new Set(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]);
  const dayNames = new Set(["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]);
  const monthOrder = [...monthNames];
  const dayOrder = [...dayNames];
  return fields.every((field, index) => {
    const [minimum, maximum] = ranges[index];
    const allowedNames = index === monthIndex
      ? monthNames
      : index === dayOfWeekIndex
        ? dayNames
        : index === dayOfMonthIndex
          ? new Set(["L", "W", "LW"])
          : new Set();
    const alphaTokens = [...field.toUpperCase().matchAll(/[A-Z]+/g)].map(([token]) => (
      index === dayOfWeekIndex && token.length > 1 && token.endsWith("L")
        ? token.slice(0, -1)
        : token
    ));
    if (!alphaTokens.every((token) => allowedNames.has(token) || (index === dayOfWeekIndex && token === "L"))) {
      return false;
    }
    return field.split(",").every((part) => {
      const stepParts = part.split("/");
      if (stepParts.length > 2) return false;
      if (stepParts.length === 2 && !/^[1-9]\d*$/.test(stepParts[1])) return false;
      const maximumStep = index === dayOfWeekIndex ? maximum : maximum - minimum + 1;
      if (stepParts.length === 2 && Number(stepParts[1]) > maximumStep) return false;
      const base = stepParts[0];
      const rangeParts = base.split("-");
      const isAtom = (token) => /^(?:\d+|[A-Z]+)$/i.test(token);
      const resolveEndpoint = (token) => {
        if (/^\d+$/.test(token)) return Number(token);
        const upper = token.toUpperCase();
        if (index === monthIndex) return monthOrder.indexOf(upper) + 1 || null;
        if (index === dayOfWeekIndex) {
          const dayIndex = dayOrder.indexOf(upper);
          return dayIndex >= 0 ? dayIndex : null;
        }
        return null;
      };
      const rangeEndpoints = rangeParts.length === 2 && rangeParts.every(isAtom)
        ? rangeParts.map(resolveEndpoint)
        : null;
      const isRange = Boolean(
        rangeEndpoints
        && rangeEndpoints.every((endpoint) => endpoint !== null)
        && rangeEndpoints[0] <= rangeEndpoints[1],
      );
      const isDayOfMonthModifier = index === dayOfMonthIndex && /^(?:L|LW|\d+W)$/i.test(base);
      const isDayOfWeekModifier = index === dayOfWeekIndex
        && /^(?:(?:[0-7]|SUN|MON|TUE|WED|THU|FRI|SAT)L|(?:\d+|[A-Z]+)#[1-5])$/i.test(base);
      const isBareModifier = (index === dayOfMonthIndex && /^W$/i.test(base))
        || (index === dayOfWeekIndex && /^L$/i.test(base));
      if (!(base === "*" || base === "?" || (isAtom(base) && !isBareModifier) || isRange || isDayOfMonthModifier || isDayOfWeekModifier)) {
        return false;
      }
      if (stepParts.length === 2 && base !== "*" && !isRange) return false;
      return [...base.matchAll(/\d+/g)].every(([digits]) => {
        const numeric = Number(digits);
        return Number.isSafeInteger(numeric) && numeric >= minimum && numeric <= maximum;
      });
    });
  });
}

function isValidTimeZone(value) {
  if (value === null) return true;
  if (typeof value !== "string" || value.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
    return true;
  } catch (_error) {
    return false;
  }
}

/** An active plugin can own review jobs or old agent turns without any enabled feature spec. */
export function pluginConfigured(sourceConfig) {
  const entry = sourceConfig?.plugins?.entries?.[PLUGIN_ID];
  return entry?.enabled !== false && isPlainObject(entry?.config);
}

/**
 * Select cron specifications whose owning features were explicitly enabled in
 * the authored OpenClaw source config. Runtime defaults never provision jobs.
 *
 * @param {object} sourceConfig
 * @returns {Array<object>}
 */
export function selectEnabledFeatureCronSpecs(sourceConfig) {
  if (!isPlainObject(sourceConfig)) return [];
  const entry = sourceConfig.plugins?.entries?.[PLUGIN_ID];
  if (!isPlainObject(entry) || entry.enabled === false || !isPlainObject(entry.config)) return [];
  const cfg = entry.config;
  // PLUR1BUS features are opt-out: an absent switch means on. Only an
  // explicit `enabled: false` keeps a feature and its cron out.
  const explicitlyEnabled = (featureConfig) => featureConfig?.enabled !== false;
  const enabledFeatures = new Set();

  if (explicitlyEnabled(cfg.personaVoice) && explicitlyEnabled(cfg.skillMiner)) {
    enabledFeatures.add("persona-evolve");
  }
  if (explicitlyEnabled(cfg.afterthought) && (explicitlyEnabled(cfg.skillMiner) || explicitlyEnabled(cfg.merging))) {
    enabledFeatures.add("afterthought");
  }
  if (explicitlyEnabled(cfg.dailyConsolidation)) enabledFeatures.add("consolidate-daily");
  // Die Warteschlange existiert nur mit Neo; der Job ist model-frei.
  if (explicitlyEnabled(cfg.neo)) enabledFeatures.add("embedding-drain");
  // emotion-refine haengt an Tier 3 und am Capture-Modus: wer Tier 3 abschaltet
  // oder captureMode "inline" setzt, hat nichts zum Nachbessern.
  if (explicitlyEnabled(cfg.emotion?.t3) && cfg.emotion?.t3?.captureMode !== "inline") {
    enabledFeatures.add("emotion-refine");
  }
  // Die Warteschlange gibt es nur mit Neo und eingeschalteter Verlagerung.
  if (explicitlyEnabled(cfg.neo) && cfg.runtime?.deferPostTurnLlm !== false) enabledFeatures.add("post-turn-refine");
  if (["shadow", "on"].includes(cfg.recall?.supersession?.mode)) enabledFeatures.add("supersession-scan");
  if (explicitlyEnabled(cfg.criticalPush)) {
    enabledFeatures.add("classify-recent");
    // Derselbe Schalter: der Job raeumt liegengebliebene Critical-Karten auf,
    // die ohne Critical-Push gar nicht erst entstehen.
    enabledFeatures.add("auto-accept-stale");
  }
  if (explicitlyEnabled(cfg.merging)) enabledFeatures.add("rem-dream");
  if (explicitlyEnabled(cfg.skillMiner)) enabledFeatures.add("skill-miner");
  if (explicitlyEnabled(cfg.semanticLens ?? cfg.recall?.semanticLens)
    || (explicitlyEnabled(cfg.obsidianBridge) && explicitlyEnabled(cfg.obsidianBridge?.graphLinks?.semanticDiscovery))) {
    enabledFeatures.add("discover-semantic-links");
  }
  // Ohne Policy meldet runGcJob `no_policy` und tut nichts; der Cron entsteht
  // jetzt trotzdem, weil gc wie jedes Feature per Default an ist.
  if (explicitlyEnabled(cfg.gc)) enabledFeatures.add("gc-run");

  const selected = [];
  for (const spec of REQUIRED_FEATURE_CRONS) {
    if (!enabledFeatures.has(spec.feature)) continue;
    if (spec.feature === "skill-miner") {
      // Opt-out means a feature can be on without its config object existing,
      // so the schedule override has to tolerate an absent block.
      const skillMinerCfg = cfg.skillMiner ?? {};
      const cron = skillMinerCfg.cron === undefined ? spec.schedule.expr : skillMinerCfg.cron;
      const timezone = skillMinerCfg.timezone === undefined ? spec.timezone : skillMinerCfg.timezone;
      if (!isValidCronExpression(cron) || !isValidTimeZone(timezone)) continue;
      selected.push({ ...spec, schedule: { kind: "cron", expr: cron.trim() }, timezone });
      continue;
    }
    if (spec.feature === "persona-evolve") {
      // 7.12.38: same override pattern as skill-miner — cadence is operator
      // configurable, invalid values drop the job instead of guessing.
      // The shipped spec carries no timezone (local time); only an explicit
      // override is validated, so the spec shape stays as before.
      const personaCfg = cfg.personaVoice ?? {};
      const cron = personaCfg.cron === undefined ? spec.schedule.expr : personaCfg.cron;
      const timezone = personaCfg.timezone === undefined ? spec.timezone : personaCfg.timezone;
      if (!isValidCronExpression(cron) || (timezone !== undefined && !isValidTimeZone(timezone))) continue;
      selected.push({ ...spec, schedule: { kind: "cron", expr: cron.trim() }, ...(timezone === undefined ? {} : { timezone }) });
      continue;
    }
    selected.push({ ...spec, schedule: { ...spec.schedule } });
  }
  return selected;
}

export { CRON_SAFETY_DISABLED_SUFFIX };

function resolveDirectFeatureCronJobSpec(job) {
  const message = job?.payload?.kind !== "command" && typeof job?.payload?.message === "string"
    ? job.payload.message
    : commandFromNativeFeaturePayload(job?.payload, job?.agentId);
  return resolveDirectFeatureCronSpec(message);
}

/**
 * Plant ein Message-Update für einen existierenden Job, dessen Message noch
 * einen migrierbaren Alt-Contract enthält. Gibt null zurück, wenn nichts zu
 * migrieren ist oder der Job keine id hat (cron edit braucht die id).
 */
export function planMessageMigration(job) {
  if (!job?.id || job.payload?.kind === "command") return null;
  const message = job.payload?.message;
  if (typeof message !== "string") return null;
  const migration = MESSAGE_CONTRACT_MIGRATIONS.find((candidate) => candidate.find === message);
  if (!migration) return null;
  return { id: job.id, name: job.name ?? "", message: migration.replace };
}

/**
 * Select active, unmistakably PLUR1BUS-owned direct feature jobs that must be
 * disabled when the host dispatcher is unavailable.
 *
 * @param {Array<object>} existingJobs
 * @returns {Array<{id: string, name: string, safetyName: string, disable: true}>}
 */
export function planUnsafeDirectCronDisables(existingJobs, { skipped } = {}) {
  const planned = [];
  const seenIds = new Set();
  for (const job of Array.isArray(existingJobs) ? existingJobs : []) {
    if (job?.enabled === false || typeof job?.id !== "string" || job.id.length === 0) continue;
    const spec = resolveDirectFeatureCronJobSpec(job);
    if (!spec) continue;
    const originalName = job?.name?.endsWith?.(CRON_SAFETY_DISABLED_SUFFIX)
      ? job.name.slice(0, -CRON_SAFETY_DISABLED_SUFFIX.length)
      : job?.name;
    if (!isShippedFeatureName(originalName, spec.feature, job.agentId)) continue;
    if (seenIds.has(job.id)) continue;
    seenIds.add(job.id);
    if (!hasShippedFeaturePayload(job, spec)) {
      skipped?.push({ id: job.id, reason: "feature_manual_check" });
      continue;
    }
    planned.push({
      id: job.id,
      name: originalName,
      safetyName: `${originalName}${CRON_SAFETY_DISABLED_SUFFIX}`,
      disable: true,
    });
  }
  return planned;
}

/**
 * Restore only jobs carrying PLUR1BUS's persisted safety-disable marker after
 * the host dispatcher is healthy again.
 *
 * @param {Array<{spec?: object, existingJob?: object}>} scopedSkips
 * @returns {Array<{id: string, name: string, rename: string, enable: true}>}
 */
export function planSafetyDisabledCronRecoveries(scopedSkips) {
  const recoveries = [];
  for (const entry of Array.isArray(scopedSkips) ? scopedSkips : []) {
    const { spec, existingJob: job } = entry || {};
    if (
      entry?.reason === "feature_manual_check"
      || !["afterthought", "classify-recent"].includes(spec?.feature)
      || job?.enabled !== false
      || typeof job?.id !== "string"
      || !job.id
      || typeof job?.name !== "string"
      || !job.name.endsWith(CRON_SAFETY_DISABLED_SUFFIX)
    ) {
      continue;
    }
    if (entry.missingAccount || !normalizeDelivery(job.delivery, true)) continue;
    const originalName = job.name.slice(0, -CRON_SAFETY_DISABLED_SUFFIX.length);
    if (!hasShippedFeaturePayload(job, spec) || resolveDirectFeatureCronJobSpec(job)?.message !== spec.message) continue;
    if (!isShippedFeatureName(originalName, spec.feature, job.agentId)) continue;
    recoveries.push({
      id: job.id,
      name: originalName,
      rename: originalName,
      enable: true,
    });
  }
  return recoveries;
}

function normalize(value) {
  return typeof value === "string" ? value.toLowerCase() : "";
}

const UNSAFE_DELIVERY_SENTINELS = new Set([
  "*",
  "***",
  "last",
  "default",
  "none",
  "null",
  "undefined",
  "auto",
  "__openclaw_redacted__",
]);

function normalizedConcreteString(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!text || UNSAFE_DELIVERY_SENTINELS.has(text.toLowerCase())) return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  if (/\$\{|\{\{|\}\}|<[^>]*>|\[redacted\]/i.test(text)) return null;
  return text;
}

function normalizeAccountId(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const accountId = String(value).trim();
  if (!accountId || /\s/.test(accountId)) return null;
  if (["*", "***", "last", "none", "null", "undefined", "auto", "__openclaw_redacted__"].includes(accountId.toLowerCase())) {
    return null;
  }
  if (/\$\{|\{\{|\}\}|<[^>]*>|\[redacted\]/i.test(accountId)) return null;
  return accountId;
}

function normalizeChannel(value) {
  const channel = normalizedConcreteString(value)?.toLowerCase() || null;
  if (!channel || /\s/.test(channel)) return null;
  return channel;
}

function outboundRoute(channel, value, peerKind = null) {
  if (channel !== "telegram") return null;
  const target = parseDeliveryRoute(normalizedConcreteString(value), {
    provider: channel, source: "outbound", concrete: normalizedConcreteString,
  });
  if (!target) return null;
  if (target.peerKind && peerKind && (target.peerKind === "direct") !== (peerKind === "direct")) return null;
  return target;
}

function normalizeDelivery(delivery, allowOtherChannels = false) {
  if (!isPlainObject(delivery) || delivery.mode !== "announce") return null;
  const channel = normalizeChannel(delivery.channel);
  if (!channel) return null;
  const other = allowOtherChannels && channel !== "telegram" && /^[a-z][a-z0-9_-]+$/.test(channel);
  const user = other && channel === "discord" && typeof delivery.to === "string"
    ? explicitDiscordUser(delivery.to.trim()) : null;
  const route = other ? null : outboundRoute(channel, delivery.to);
  const to = user ? "user:" + user
    : other ? normalizedConcreteString(delivery.to) : route?.to;
  if (!to) return null;
  let accountId;
  if (delivery.accountId !== undefined && delivery.accountId !== null) {
    accountId = other && channel !== "discord" ? normalizeAccountId(delivery.accountId) : deliveryAccountId(delivery.accountId);
    if (!accountId) return null;
  }
  let threadId;
  if (delivery.threadId !== undefined && delivery.threadId !== null) {
    if (typeof delivery.threadId === "number") {
      if (!Number.isSafeInteger(delivery.threadId) || delivery.threadId <= 0) return null;
      threadId = String(delivery.threadId);
    } else if (typeof delivery.threadId === "string") {
      const trimmed = delivery.threadId.trim();
      if (trimmed !== "") {
        if (channel === "telegram") {
          if (!/^[1-9]\d*$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) return null;
        } else if (/\s/.test(trimmed)) {
          return null;
        }
        threadId = trimmed;
      }
    } else {
      return null;
    }
  }
  if (route?.threadId && threadId && route.threadId !== threadId) return null;
  return { channel, to, ...(accountId ? { accountId } : {}), ...(threadId ? { threadId } : {}) };
}

function scheduledInvocation(job) {
  const decoded = decodeFeatureCron(job);
  if (decoded.status !== "runnable" && decoded.status !== "legacy") return null;
  // A basename alone is insufficient proof of an installed package for scheduling.
  return decoded.path === "basename" ? null : decoded;
}

/**
 * Does an existing job satisfy the exact per-agent identity? Ownership is
 * case-sensitive. Consolidation jobs are claimed by their exact command alone:
 * an operator-named job such as `daily-memory-consolidation-main` that runs
 * `/plur1bus internal consolidate-daily` is the consolidation for that agent,
 * and creating a canonical sibling next to it would consolidate twice on the
 * same minute (found live on 04.09.2026). A canonical name with a foreign
 * payload still never claims (impostor guard); schedule migration is limited
 * to canonical names separately (see planConsolidationScheduleMigration).
 * Other jobs retain compatibility with the legacy name-or-command identity.
 */
function matchesPerAgent(job, spec, agentId) {
  const invocation = scheduledInvocation(job);
  if ((invocation?.agentId ?? job?.agentId) !== agentId) return false;
  const canonicalName = `${spec.name} ${agentId}`;
  const firstMessageLine = invocation?.command;
  const nameMatches = job?.name === canonicalName;
  const commandMatches = Boolean(firstMessageLine) && firstMessageLine === spec.command;
  return spec?.feature === "consolidate-daily"
    ? commandMatches
    : nameMatches || commandMatches;
}

function matchesLegacyOwned(job, spec, agentId) {
  const invocation = scheduledInvocation(job);
  if (typeof agentId !== "string" || agentId.length === 0 || (invocation?.agentId ?? job?.agentId) !== agentId) return false;
  const nameMatches = job?.name === spec?.name;
  const commandMatches = invocation?.command === spec?.command;
  return spec?.feature === "consolidate-daily"
    ? commandMatches
    : nameMatches || commandMatches;
}

/**
 * Singleton specs (gc-run) are owned installation-wide: one job on ANY agent
 * satisfies the spec. Matching per agent created a second collector on the
 * first selected agent whenever the existing job belonged to another one.
 */
function matchesSingleton(job, spec, agents) {
  const firstMessageLine = scheduledInvocation(job)?.command;
  if (Boolean(firstMessageLine) && firstMessageLine === spec.command) return true;
  if (job?.name === spec?.name) return true;
  return agents.some((agent) => job?.name === `${spec.name} ${agent.id}`);
}

function isJobEnabled(job) {
  return job?.enabled !== false;
}

/**
 * Among owned-but-disabled jobs, pick the one to re-enable: the canonical
 * per-agent name first, then the bare legacy name, then the first owned job.
 */
function pickEnableCandidate(ownedJobs, spec, agentId) {
  const perAgentName = `${spec.name} ${agentId}`;
  return ownedJobs.find((job) => job?.name === perAgentName)
    ?? ownedJobs.find((job) => job?.name === spec.name)
    ?? ownedJobs[0];
}

/**
 * Is `job` the pre-multi-agent, non-suffixed legacy job for `spec`
 * ("plur1bus persona-evolve" / "plur1bus afterthought", exact name)? Such a
 * job is treated as satisfying the DEFAULT agent's per-agent spec only, so
 * upgrading an existing single-agent install to multi-agent never creates a
 * duplicate alongside it.
 */
function isLegacyExactMatch(job, spec, agentId) {
  if (job?.agentId !== agentId || job?.name !== spec?.name || (scheduledInvocation(job)?.agentId ?? agentId) !== agentId) return false;
  if (spec?.feature === "consolidate-daily") return scheduledInvocation(job)?.command === spec.command;
  return true;
}

/**
 * Stagger a weekly cron schedule deterministically by agent index, so N
 * agents' persona-evolve jobs don't all fire at the same instant
 * (thundering herd against the same LanceDB/embedding backend). Adds
 * `agentIndex * 5` minutes to the base hour:minute, wrapping within the
 * day. Non-cron schedules pass through unchanged.
 */
function staggerCronSchedule(baseSchedule, agentIndex, minutesPerAgent) {
  if (!baseSchedule || baseSchedule.kind !== "cron" || !Number.isFinite(agentIndex)) {
    return baseSchedule;
  }
  const fields = String(baseSchedule.expr ?? "").trim().split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return baseSchedule;
  const seconds = fields.length === 6 ? fields.shift() + " " : "";
  const [minStr, hourStr, ...rest] = fields;
  if (![minStr, hourStr].every(value => /^\d{1,2}$/.test(value))) return baseSchedule;
  const totalMinutes = parseInt(minStr, 10)
    + parseInt(hourStr, 10) * 60
    + Math.max(0, agentIndex) * minutesPerAgent;
  const newHour = Math.floor(totalMinutes / 60) % 24;
  const newMin = totalMinutes % 60;
  return { kind: "cron", expr: `${seconds}${newMin} ${newHour} ${rest.join(" ")}` };
}

export function staggerPersonaEvolveSchedule(baseSchedule, agentIndex) {
  return staggerCronSchedule(baseSchedule, agentIndex, 5);
}

/** Three minutes per agent: a full drain embeds hundreds of records. */
export function staggerEmbeddingDrainSchedule(baseSchedule, agentIndex) {
  return staggerCronSchedule(baseSchedule, agentIndex, 3);
}

/**
 * Staggers the stale-critical auto-accept by 2 minutes per selected agent.
 *
 * Der Job ist kurz; zwei Minuten reichen, damit nicht drei Agenten auf
 * dieselbe Minute fallen und den 60s-Watchdog ausloesen.
 *
 * @param {object} baseSchedule
 * @param {number} agentIndex
 * @returns {object}
 */
export function staggerAutoAcceptStaleSchedule(baseSchedule, agentIndex) {
  return staggerCronSchedule(baseSchedule, agentIndex, 2);
}

/**
 * Staggers daily consolidation by 15 minutes per selected agent.
 *
 * @param {object} baseSchedule
 * @param {number} agentIndex
 * @returns {object}
 */
export function staggerConsolidationSchedule(baseSchedule, agentIndex) {
  return staggerCronSchedule(baseSchedule, agentIndex, 15);
}

/**
 * Staggers the daily skill miner by 15 minutes per selected agent.
 *
 * Ohne Versatz starten alle Agenten-Läufe auf derselben Minute. Live bestätigt
 * (16.08.2026): drei gleichzeitige isolierte Läufe brachen alle am
 * 60-Sekunden-Watchdog ab (`stalled before execution start`), ohne ein einziges
 * Ergebnis zu liefern. 15 Minuten, weil der Job den gesamten Bestand scannt und
 * pro Cluster ein LLM befragt.
 *
 * @param {object} baseSchedule
 * @param {number} agentIndex
 * @returns {object}
 */
export function staggerSkillMinerSchedule(baseSchedule, agentIndex) {
  return staggerCronSchedule(baseSchedule, agentIndex, 15);
}

/**
 * Staggers the nightly REM dream by 15 minutes per selected agent.
 *
 * Derselbe Grund wie beim Skill Miner: die Mustererkennung liest den
 * Wochenbestand und ruft je Cluster ein LLM. Auf dieser Installation war der
 * Versatz von Hand nachgetragen — der Installer hätte alle Agenten auf dieselbe
 * Minute gelegt.
 *
 * @param {object} baseSchedule
 * @param {number} agentIndex
 * @returns {object}
 */
export function staggerRemDreamSchedule(baseSchedule, agentIndex) {
  return staggerCronSchedule(baseSchedule, agentIndex, 15);
}

/**
 * Staggers semantic link discovery by 10 minutes per selected agent.
 *
 * @param {object} baseSchedule
 * @param {number} agentIndex
 * @returns {object}
 */
export function staggerSemanticDiscoverySchedule(baseSchedule, agentIndex) {
  return staggerCronSchedule(baseSchedule, agentIndex, 10);
}

/**
 * Jeder per-Agent geplante Job braucht einen Versatz — sonst starten auf einer
 * Mehr-Agenten-Installation N isolierte Läufe auf derselben Minute und laufen
 * in den 60-Sekunden-Watchdog. Wer hier fehlt, kollidiert; der Test
 * `feature-cron-fresh-install-collisions` prüft das für alle Specs.
 */
const STAGGER_BY_FEATURE = {
  "persona-evolve": staggerPersonaEvolveSchedule,
  "consolidate-daily": staggerConsolidationSchedule,
  "auto-accept-stale": staggerAutoAcceptStaleSchedule,
  "embedding-drain": staggerEmbeddingDrainSchedule,
  "skill-miner": staggerSkillMinerSchedule,
  "rem-dream": staggerRemDreamSchedule,
  "discover-semantic-links": staggerSemanticDiscoverySchedule,
};

/**
 * Derive a delivery target for an `agentId` delivery-required cron from its
 * other existing crons — never guessed or hardcoded. Looks at every existing
 * job belonging to `agentId` with a validated delivery target. Every safe
 * candidate must agree on channel, target, and account; conflicting targets
 * or no candidates return null (caller falls back to created-but-disabled).
 *
 * @param {string} agentId
 * @param {Array<object>} existingJobs
 * @returns {{channel: string, to: string, accountId?: string} | null}
 */
export function deriveAgentDelivery(agentId, existingJobs, config = null) {
  return existingAgentDelivery(agentId, existingJobs, config, false) ?? null;
}

// Only an empty candidate set (undefined) permits a configured fallback.
// A conflict (null) must leave the new job disabled.
function existingAgentDelivery(agentId, existingJobs, config, allowDiscord) {
  const jobs = Array.isArray(existingJobs) ? existingJobs : [];
  if (typeof agentId !== "string" || agentId.length === 0) return null;

  let invalidThread = false;
  const candidates = jobs.flatMap((job) => {
    if (job?.agentId !== agentId) return [];
    // Disabled jobs (e.g. a decommissioned cron the operator turned off
    // rather than deleted) must not seed a "live" delivery target — their
    // `to` may be stale (old chat, departed account). Missing `enabled`
    // counts as enabled (older cron-list shapes never had the field).
    if (job?.enabled === false) return [];
    const invocation = decodeFeatureCron(job);
    if (["invalid", "ambiguous"].includes(invocation.status)
        || (invocation.status === "runnable" && invocation.agentId !== agentId)) return [];
    const delivery = normalizeDelivery(job?.delivery, true);
    if (!delivery && job.delivery?.mode === "announce" && normalizeChannel(job.delivery.channel) === "telegram"
        && (job.delivery.threadId != null || /(?:^|:)-?\d+:/.test(job.delivery.to))) invalidThread = true;
    return delivery ? [{ job, delivery }] : [];
  });
  if (invalidThread) return null;
  if (candidates.length === 0) return undefined;
  if (allowDiscord && candidates.every(({ delivery }) => delivery.channel === "discord")) {
    return boundDiscordDelivery(agentId, candidates, config);
  }
  if (candidates.some(({ delivery }) => delivery.channel !== "telegram")) return null;

  // A missing account is comparable to an explicit one only if the
  // configured bot independently resolves it for this destination.
  if (config && candidates.some(({ delivery }) => delivery.accountId)) {
    for (const { delivery } of candidates) {
      if (delivery.channel !== "telegram" || delivery.accountId) continue;
      const resolved = criticalTelegramAccount(agentId, config, delivery.to);
      if (resolved) delivery.accountId = resolved;
    }
  }
  return uniqueDelivery(candidates.map(({ delivery }) => delivery));
}

// A Discord user target on another live job is reusable only when the
// agent's bindings agree with its account and private destination.
function boundDiscordDelivery(agentId, candidates, config) {
  const bindings = Array.isArray(config?.bindings)
    ? config.bindings.filter(binding => isHostAgent(binding?.agentId, agentId) && binding.type !== "acp") : [];
  if (!bindings.length) return null;
  const onlyDefault = Object.keys(config?.channels?.discord?.accounts ?? {})
    .every(key => key.toLowerCase() === "default");
  const routes = [];
  for (const { delivery } of candidates) {
    if (delivery?.channel !== "discord" || delivery.threadId) return null;
    const accountId = discordDeliveryAccount(config, agentId, delivery.accountId);
    const user = discordReviewRecipient(config, accountId, delivery.to);
    if (!user || !/^[1-9]\d*$/.test(user)) return null;
    for (const { match } of bindings) {
      if (normalizeChannel(match?.channel) !== "discord" || match.guildId || match.teamId || match.roles?.length
          || (match.accountId === undefined && onlyDefault ? "default" : deliveryAccountId(match.accountId)) !== accountId) return null;
      const peer = match.peer;
      if (peer !== undefined && (peer?.kind !== "direct"
          || ![user, "user:" + user, "discord:" + user, "discord:user:" + user].includes(String(peer.id)))) return null;
    }
    routes.push({ channel: "discord", to: "user:" + user, accountId });
  }
  return uniqueDelivery(routes);
}

/**
 * Fallback delivery derivation from OpenClaw's effective runtime config when no
 * existing cron carries a safe target. Sender allowlists are never outbound
 * targets: only a concrete binding peer or effective `defaultTo` is eligible.
 * An agent without a binding that the host gives the unbound messages to uses
 * the `defaultTo` of the default account, but only for a private chat that no
 * other agent answers.
 *
 * @param {string} agentId
 * @param {{bindings?: Array<object>, channels?: object} | null} config
 * @param {{directOnly?: boolean}} [options] Require a positive numeric Telegram DM without a topic.
 * @returns {{channel: string, to: string, accountId: string} | null}
 */
export function deriveDeliveryFromChannelConfig(agentId, config, { directOnly = false } = {}) {
  if (typeof agentId !== "string" || agentId.length === 0 || !isPlainObject(config)) return null;
  const bindings = Array.isArray(config.bindings) ? config.bindings : [];
  // Private reviews have a fixed channel. A catch-all without a peer is
  // not a destination. Keep every concrete Telegram candidate for the
  // agreement check below, including malformed or conflicting peers.
  const relevantBindings = bindings.filter((binding) => {
    if (binding?.type === "acp" || !isHostAgent(binding?.agentId, agentId)) return false;
    if (!directOnly) return true;
    const match = binding.match;
    return normalizeChannel(match?.channel) === "telegram"
      && !(match.accountId === "*" && match.peer === undefined);
  });
  const unbound = relevantBindings.length === 0;
  if (unbound) {
    if (directOnly || unboundChannelAgentId(config) !== hostAgentId(agentId)) return null;
    relevantBindings.push({ match: { channel: "telegram" } });
  }
  const bindingChannels = relevantBindings.map((binding) => normalizeChannel(binding?.match?.channel));
  if (!bindingChannels[0] || !bindingChannels.every((channel) => channel === bindingChannels[0])) return null;
  if (bindingChannels[0] !== "telegram") return null;

  const telegram = config.channels?.telegram;
  if (!isPlainObject(telegram) || telegram.enabled === false) return null;
  const accounts = telegramAccounts(telegram);
  if (!accounts) return null;
  const hasRootAccount = hasTelegramRootAccountEvidence(telegram);
  const implicitDefaultAccount = implicitTelegramAccount(config, accounts);
  if (implicitDefaultAccount === undefined) return null;

  const candidates = [];
  for (const binding of relevantBindings) {
    const rawAccountId = binding.match?.accountId;
    const hasExplicitBindingAccount = isPlainObject(binding.match) && Object.hasOwn(binding.match, "accountId");
    const accountId = !hasExplicitBindingAccount
      ? implicitDefaultAccount
      : deliveryAccountId(rawAccountId);
    if (!accountId) return null;
    const account = accounts.get(accountId);
    if (!account && !(accountId === "default" && hasRootAccount)) return null;
    if (account?.enabled === false) return null;

    const peer = binding.match?.peer;
    let peerKind = null;
    let to = null;
    if (peer !== undefined) {
      if (!isPlainObject(peer) || !["direct", "group", "channel"].includes(peer.kind)) return null;
      peerKind = peer.kind;
      if (directOnly && peerKind !== "direct") return null;
      to = outboundRoute("telegram", peer.id, peerKind)?.to;
    } else {
      const defaultTo = account && Object.hasOwn(account, "defaultTo") ? account.defaultTo : telegram.defaultTo;
      to = outboundRoute("telegram", defaultTo)?.to;
    }
    if (!to || ((directOnly || unbound) && !/^[1-9]\d{0,15}$/.test(to))) return null;
    if (unbound && bindings.some((other) => telegramBindingRank(other, accountId, outboundRoute("telegram", to)) > 0)) return null;
    candidates.push({ channel: "telegram", to, accountId, peerKind: peerKind ?? (/^[1-9]\d{0,15}$/.test(to) ? "direct" : null) });
  }

  const first = candidates[0];
  const firstKey = JSON.stringify([first.channel, first.to, first.accountId, first.peerKind]);
  if (!candidates.every((candidate) =>
    JSON.stringify([candidate.channel, candidate.to, candidate.accountId, candidate.peerKind]) === firstKey)) {
    return null;
  }
  return { channel: first.channel, to: first.to, accountId: first.accountId };
}

// The bot the host uses when a delivery names none: null when that is open,
// undefined when `defaultAccount` cannot be read.
function implicitTelegramAccount(config, accounts) {
  const telegram = config.channels.telegram;
  const ids = new Set(accounts.keys());
  if (hasTelegramRootAccountEvidence(telegram)) ids.add("default");
  // The host also lists accounts bound to other agents. Such a binding
  // alone cannot establish a bot or a private destination.
  const boundDefaults = new Set();
  const defaultAgent = telegramDefaultAgent(config);
  for (const binding of Array.isArray(config.bindings) ? config.bindings : []) {
    if (normalizeChannel(binding?.match?.channel) !== "telegram") continue;
    const id = deliveryAccountId(binding.match.accountId);
    if (!id) continue;
    ids.add(id);
    if (defaultAgent && typeof binding.agentId === "string" && hostAgentId(binding.agentId) === defaultAgent) boundDefaults.add(id);
  }
  const preferred = deliveryAccountId(telegram.defaultAccount);
  if (Object.hasOwn(telegram, "defaultAccount") && !preferred) return undefined;
  return boundDefaults.size > 1 ? null
    : [...boundDefaults][0] || preferred || (ids.has("default") ? "default"
      : ids.size === 1 ? [...ids][0] : null);
}

// Precedence of a binding for a chat of this bot, as in the host's routing:
// 4 this chat, 3 every chat of its kind, 2 the bot, 1 every bot, 0 not at all.
// Infinity: it may take the chat, but that cannot be read from it. An omitted
// account counts so for every bot but `default`: the host and the delivery
// above may mean different default accounts by it.
function telegramBindingRank(binding, accountId, chat) {
  const match = binding?.match;
  if (normalizeChannel(match?.channel) !== "telegram") return 0;
  const account = match.accountId ? deliveryAccountId(match.accountId) : "default";
  if (match.accountId && account && account !== accountId) return 0;
  const readable = binding.type !== "acp" && (account === accountId || match.accountId === "*")
    && !match.guildId && !match.teamId && !match.roles?.length;
  const { peer } = match;
  if (peer == null) return !readable ? Infinity : match.accountId === "*" ? 1 : 2;

  const kind = chat.peerKind === "direct" ? "direct" : "group";
  const bindingKind = { direct: "direct", dm: "direct", group: "group", channel: "group" }[peer.kind];
  if (bindingKind && bindingKind !== kind) return 0;
  if (peer.id === "*") return readable && bindingKind ? 3 : Infinity;
  const bound = isPlainObject(peer) ? outboundRoute("telegram", peer.id, kind) : null;
  // A public name can stand for any group. The topic of a group may be in the
  // job's thread id; the host never routes a private chat by its topic.
  const numeric = /^-?\d+$/.test(chat.peerId);
  const otherTopic = bound?.threadId && bound.threadId !== chat.threadId;
  if (bound && numeric && (bound.peerId !== chat.peerId || (otherTopic && kind === "direct"))) return 0;
  return readable && bindingKind && bound && numeric && !otherTopic ? 4 : Infinity;
}

/** Require a concrete bot and peer consistent with the optional owner list. */
export function telegramReviewOwner(agentId, config, pluginConfig) {
  const target = deriveDeliveryFromChannelConfig(agentId, config, { directOnly: true });
  if (!target || !/^[a-z0-9_-]+$/i.test(target.accountId)) return null;
  const owners = agentOwners(pluginConfig?.recall?.contextWeighting?.owners, agentId);
  if (owners != null && !ownersNamePeer(owners, "telegram", target.to)) return null;
  return target;
}

/** Validate the Telegram DM syntax used by review jobs, before stripping any prefixes. */
export function telegramReviewTarget(delivery) {
  const target = normalizeDelivery(delivery);
  if (!target || target.channel !== "telegram" || !/^[1-9]\d{0,15}$/.test(target.to)
      || String(delivery.threadId ?? "").trim()
      || (target.accountId && !/^[a-z0-9_-]+$/i.test(target.accountId))) return null;
  return target;
}

// Only `cron show` finds a job by its name, `cron edit` and `cron enable` need the id.
function enableSteps(jobName, agentArg = "") {
  return (
    `Find the job id with: openclaw cron show "${jobName}", ` +
    `then: openclaw cron edit <id>${agentArg} --account <account> --announce --channel telegram --to <chatId>, ` +
    `then: openclaw cron enable <id>`
  );
}

function buildLegacyHint(specName) {
  return `Delivery not configured — created disabled. ${enableSteps(specName, " --agent <agentId>")}`;
}

function buildAgentHint(perAgentName, agentId) {
  return (
    `Delivery not configured — created disabled (no consistent delivery target found on ` +
    `${agentId}'s other crons). ${enableSteps(perAgentName)}`
  );
}

function scheduleKey(schedule, timezone) {
  const fields = String(schedule?.expr ?? "").trim().split(/\s+/);
  if (fields.length === 6) fields.shift();
  const expr = fields.map(field => /^\d+$/.test(field) ? String(Number(field)) : field).join(" ");
  return { expr, zone: schedule?.tz ?? timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
}

// Compare the possible differences over a full seasonal cycle. Sample both
// zones at the same instant so simultaneous DST changes cancel out.
function zoneDifferences(left, right, cache) {
  if (left === right) return [0];
  const key = JSON.stringify([left, right]);
  if (cache.has(key)) return cache.get(key);
  const differences = new Set();
  try {
    const clock = zone => {
      const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
      return time => {
        const name = format.formatToParts(time).find(part => part.type === "timeZoneName").value;
        const offset = name.slice(3) || "+00:00";
        return Date.parse("1970-01-01T00:00:00" + offset) / 60000;
      };
    };
    const a = clock(left), b = clock(right);
    const start = Date.now();
    for (let day = 0; day <= 366; day++) {
      const time = start + day * 86400000;
      differences.add(b(time) - a(time));
    }
  } catch {
    differences.add(0);
  }
  cache.set(key, [...differences]);
  return cache.get(key);
}

// Expand only bounded clock fields, including retained custom schedules.
function clockValues(field, max) {
  const values = new Set();
  for (const part of String(field).split(",")) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match) continue;
    const start = match[1] === "*" ? 0 : Number(match[1]);
    const end = match[2] ? Number(match[2]) : match[1] === "*" || match[3] ? max : start;
    const step = Number(match[3] ?? 1);
    if (end > max || !step) continue;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

// Different calendar expressions can still fire on the same day. Reserve
// the minute unless fixed fields prove that the two calendars are disjoint.
function overlapsMinute(left, right, cache) {
  const [m, h, day, month, weekday] = left.expr.split(" ");
  const [mm, hh, otherDay, otherMonth, otherWeekday] = right.expr.split(" ");
  const fixed = value => /^\d+$/.test(value);
  const minutes = clockValues(m, 59), hours = clockValues(h, 23);
  const otherMinutes = [...clockValues(mm, 59)], otherHours = [...clockValues(hh, 23)];
  const distinct = (a, b) => fixed(a) && fixed(b) && a !== b;
  const sameSlot = local => {
    const time = (local + 2880) % 1440;
    if (!minutes.has(time % 60) || !hours.has(Math.floor(time / 60))) return false;
    const shift = Math.floor(local / 1440);
    if (!shift && distinct(month, otherMonth)) return false;
    if (!shift && weekday === "*" && otherWeekday === "*" && distinct(day, otherDay)) return false;
    if (day === "*" && otherDay === "*" && fixed(weekday) && fixed(otherWeekday)) {
      return Number(weekday) % 7 === (Number(otherWeekday) + shift + 7) % 7;
    }
    return true;
  };
  return zoneDifferences(left.zone, right.zone, cache).some(delta =>
    otherHours.some(hour => otherMinutes.some(minute => sameSlot(hour * 60 + minute + delta))));
}

function schedulePosition(occupied, spec, agentEntry, index, zoneCache) {
  const stagger = STAGGER_BY_FEATURE[spec.feature];
  if (!stagger) return { agentIndex: index, schedule: spec.schedule };
  const start = Math.max(0, agentEntry.scheduleIndex ?? index);
  const initial = stagger(spec.schedule, start);
  const tried = new Set();
  const reserved = [...occupied];
  let blocker;
  const available = key => {
    const collision = reserved.find(existing => overlapsMinute(key, existing, zoneCache));
    if (collision) blocker ??= collision.job;
    return !collision;
  };
  for (let offset = 0; ; offset++) {
    const schedule = stagger(spec.schedule, start + offset);
    const key = scheduleKey(schedule, spec.timezone);
    // Custom non-fixed schedules cannot be staggered.
    if (schedule === spec.schedule) return { agentIndex: start, schedule };
    if (tried.has(key.expr)) break;
    tried.add(key.expr);
    if (available(key)) return { agentIndex: start + offset, schedule };
  }
  // The regular grid is full. Search the remaining minutes of the day
  // before requesting manual scheduling, including for migrations.
  for (let minute = 1; minute < 1440; minute++) {
    const schedule = staggerCronSchedule(initial, minute, 1);
    const key = scheduleKey(schedule, spec.timezone);
    if (!tried.has(key.expr) && available(key)) return { agentIndex: 0, schedule, offGrid: true };
  }
  return { scheduleConflict: true, blocker };
}

function scheduleMigration(job, spec) {
  return planConsolidationScheduleMigration(job, spec) || planPersonaEvolveScheduleMigration(job, spec);
}

function reportInvalidRunners(jobs, spec, agentId, skip) {
  if (spec.feature !== "consolidate-daily" || !agentId) return;
  for (const existingJob of jobs) {
    if (existingJob?.agentId === agentId && existingJob.payload?.kind === "command"
        && decodeFeatureCron(existingJob).diagnostic?.command === spec.command) {
      skip.push({ spec: { ...spec, agentId }, reason: "feature_manual_check", existingJob });
    }
  }
}

/**
 * Plan per-agent creates/skips for one spec across all selected agents.
 */
function planSpecForAgents(jobs, spec, agents, channelConfig = null, accountConstraint = null) {
  const create = [];
  const skip = [];
  const enable = [];

  // Singleton-Specs laufen genau einmal, unabhängig von der Agentenzahl:
  // `runGcJob` iteriert selbst über alle Agent-Datenbanken, ein Job je Agent
  // würde denselben Bestand N-mal durcharbeiten — gleichzeitig, zur selben
  // Minute. Der erste (voreingestellte) Agent trägt den Job; ein bestehender
  // Job auf irgendeinem Agenten erfüllt die Spec (matchesSingleton).
  const zielAgenten = spec.singleton ? agents.slice(0, 1) : agents;

  // One agent runs this job for the whole workspace. When another one is
  // chosen, or two workspaces become one, the jobs that already run stay as
  // they are and are reported. Creating, moving or enabling one waits until
  // only the chosen agent's job is left.
  const retainedPeers = new Map();
  if (!spec.singleton && !PER_AGENT_FEATURES.has(spec.feature)) {
    for (const agent of zielAgenten) {
      if (!agent.workspacePeers?.length) continue;
      const running = [...agent.workspacePeers, agent.id].flatMap(agentId =>
        jobs.filter(job => isJobEnabled(job) && matchesPerAgent(job, spec, agentId)).map(job => ({ job, agentId })));
      if (running.some(({ agentId }) => agentId !== agent.id)) retainedPeers.set(agent.id, running);
    }
  }

  // Reserve retained times before assigning new jobs, even if a new agent
  // sorts ahead of the current owner. Migrating jobs reserve their new slot.
  const occupied = new Set();
  const zoneCache = new Map();
  const positions = new Map(zielAgenten.map((agent, index) => [agent.id, Math.max(0, agent.scheduleIndex ?? index)]));
  if (STAGGER_BY_FEATURE[spec.feature]) {
    for (const job of jobs) {
      if (job?.schedule?.kind !== "cron") continue;
      const invocation = scheduledInvocation(job);
      if (!invocation?.agentId || invocation.command !== spec.command) continue;
      const agentIndex = positions.get(invocation.agentId);
      const scoped = { ...spec, agentId: job.agentId, agentIndex };
      if (!retainedPeers.has(job.agentId) && invocation.agentId === job.agentId && agentIndex !== undefined
          && hasShippedFeaturePayload(job, scoped) && scheduleMigration(job, scoped)) continue;
      occupied.add({ ...scheduleKey(job.schedule, job.timezone), job });
    }
  }

  zielAgenten.forEach((agentEntry, index) => {
    const agentId = agentEntry.id;
    const isDefault = Boolean(agentEntry.isDefault);
    const perAgentName = `${spec.name} ${agentId}`;

    if (retainedPeers.has(agentId)) {
      for (const { job: existingJob, agentId: ownerId } of retainedPeers.get(agentId)) {
        skip.push({ spec: { ...spec, agentId: ownerId }, reason: "feature_manual_check", representativeChanged: true, existingJob });
      }
      return;
    }
    reportInvalidRunners(jobs, spec, agentId, skip);
    const ownedJobs = spec.singleton
      ? jobs.filter((job) => matchesSingleton(job, spec, agents))
      : jobs.filter(
        (job) => (isDefault && isLegacyExactMatch(job, spec, agentId)) || matchesPerAgent(job, spec, agentId),
      );
    if (ownedJobs.length > 0) {
      for (const existingJob of ownedJobs) {
        // A singleton owned by another agent keeps that agent's identity, so
        // payload migrations never rewrite its `--agent` argument.
        const ownerAgentId = spec.singleton && typeof existingJob?.agentId === "string" && existingJob.agentId
          ? existingJob.agentId
          : agentId;
        const scoped = { ...spec, name: `${spec.name} ${ownerAgentId}`, agentId: ownerAgentId, agentIndex: positions.get(agentId) };
        const shipped = hasShippedFeaturePayload(existingJob, scoped);
        const planned = shipped && scheduleMigration(existingJob, scoped);
        if (planned) {
          const timezone = planned.timezone ?? existingJob.schedule?.tz ?? existingJob.timezone;
          const selected = schedulePosition(occupied, { ...spec, timezone }, agentEntry, index, zoneCache);
          if (selected.scheduleConflict) {
            skip.push({ spec: scoped, reason: "feature_manual_check", scheduleConflict: true, existingJob });
            occupied.add({ ...scheduleKey(existingJob.schedule, existingJob.timezone), job: existingJob });
            continue;
          }
          scoped.agentIndex = selected.agentIndex;
          if (selected.offGrid) scoped.schedule = selected.schedule;
          occupied.add({ ...scheduleKey(selected.schedule, timezone), job: existingJob });
        }
        skip.push({
          spec: scoped,
          reason: !shipped ? "feature_manual_check"
            : isLegacyExactMatch(existingJob, spec, ownerAgentId) ? "legacy" : "already-exists",
          existingJob,
        });
      }
      // Owned but entirely disabled: the feature silently never runs and the
      // planner would otherwise report "already present" forever (live: the
      // main REM dream since 27.07.2026). Non-delivery features are switched
      // back on; delivery features stay with the safety-recovery contract.
      if (spec.needsDelivery !== true && !ownedJobs.some(isJobEnabled)) {
        const candidate = pickEnableCandidate(ownedJobs.filter(job => hasShippedFeaturePayload(job, spec)
          && !skip.some(entry => entry.scheduleConflict && entry.existingJob === job)), spec, agentId);
        if (typeof candidate?.id === "string" && candidate.id.length > 0) {
          enable.push({ id: candidate.id, name: candidate.name ?? "", enable: true, reason: "disabled-owned" });
        }
      }
      return;
    }

    let enabled = true;
    let delivery = null;
    let hint;
    if (spec.needsDelivery) {
      delivery = existingAgentDelivery(agentId, jobs, channelConfig, ["classify-recent", "afterthought"].includes(spec.feature));
      if (delivery === undefined) delivery = deriveDeliveryFromChannelConfig(agentId, channelConfig);
      if (spec.feature === "classify-recent" && delivery?.channel === "telegram" && !delivery.accountId) {
        const accountId = criticalTelegramAccount(agentId, channelConfig, delivery.to);
        delivery = accountId ? { ...delivery, accountId } : null;
      }
      if (accountConstraint != null && spec.feature === "afterthought" && delivery?.channel === "telegram"
          && !delivery.accountId && !delivery.threadId) {
        const configured = deriveDeliveryFromChannelConfig(agentId, channelConfig);
        if (configured?.to === delivery.to) delivery = configured;
      }
      if (accountConstraint != null && delivery?.accountId !== deliveryAccountId(accountConstraint)) delivery = null;
      if (!delivery) {
        enabled = false;
        hint = buildAgentHint(perAgentName, agentId);
      }
    }

    const selected = schedulePosition(occupied, spec, agentEntry, index, zoneCache);
    if (selected.scheduleConflict) {
      skip.push({ spec: { ...spec, agentId }, reason: "feature_manual_check", scheduleConflict: true,
        existingJob: selected.blocker ?? {} });
      return;
    }
    const { schedule } = selected;
    if (schedule?.kind === "cron") occupied.add(scheduleKey(schedule, spec.timezone));

    create.push({
      name: perAgentName,
      feature: spec.feature,
      command: spec.command,
      message: spec.message,
      description: spec.description,
      schedule,
      timezone: spec.timezone ?? null,
      needsDelivery: spec.needsDelivery,
      enabled,
      agent: agentId,
      account: delivery?.accountId ?? null,
      delivery,
      hint,
    });
  });

  return { create, skip, enable };
}

/**
 * Merge disabled-owned enables into the migration updates by job id. An
 * update that disables the job wins; everything else simply gains `enable`.
 */
function mergeEnablesIntoUpdates(updates, enables) {
  const merged = updates.map((update) => ({ ...update }));
  for (const entry of enables) {
    const existing = merged.find((update) => update.id === entry.id);
    if (!existing) {
      merged.push({ ...entry });
      continue;
    }
    if (existing.disable) continue;
    existing.enable = true;
    if (!existing.name) existing.name = entry.name;
  }
  return merged;
}

// These work on one agent's own database, queue or lens. The others also write
// files of the workspace and run once for it.
const PER_AGENT_FEATURES = new Set([
  "classify-recent", "auto-accept-stale", "afterthought", "emotion-refine", "post-turn-refine", "supersession-scan",
  "discover-semantic-links",
]);

/**
 * Plan which REQUIRED_FEATURE_CRONS specs still need to be created against
 * a list of existing jobs (from `openclaw cron list --json`).
 *
 * Two modes:
 * - Multi-agent (`opts.agents` is a non-empty array of `{id, isDefault}`,
 *   already filtered to bound agents and deduplicated to one per workspace):
 *   plans each selected feature spec for every agent and derives safe
 *   delivery only for specs that require it. `opts.queueAgents` are agents
 *   without a binding whose post-turn queue holds a chat; they get only the job
 *   that drains it.
 * - Legacy single-agent (no `opts.agents`, only `opts.agent`/`opts.account`):
 *   plans bare names but recognizes existing jobs only with an exact target
 *   agent plus exact canonical name or first command line.
 *
 * @param {Array<object>} existingJobs
 * @param {Array<object>} specs
 * @param {{agent?: string|null, account?: string|null, agents?: Array<{id: string, isDefault?: boolean}>|null, deliveryAgents?: Array<{id: string, isDefault?: boolean}>, queueAgents?: Array<{id: string}>, channelConfig?: object|null}} opts
 * @returns {{create: Array<object>, skip: Array<{spec: object, reason: string, existingJob?: object}>, update: Array<{id: string, name: string, message?: string, noDeliver?: boolean, disable?: boolean}>}}
 */
export function planFeatureCrons(existingJobs, specs, opts = {}) {
  const { agent = null, account = null, agents = null, channelConfig = null } = opts || {};
  const jobs = Array.isArray(existingJobs) ? existingJobs : [];

  if (Array.isArray(agents) && agents.length > 0) {
    const create = [];
    const skip = [];
    const enable = [];
    for (const spec of specs) {
      const bound = PER_AGENT_FEATURES.has(spec.feature) && opts?.deliveryAgents?.length ? opts.deliveryAgents : agents;
      const owners = spec.feature === "post-turn-refine" ? [...bound, ...(opts?.queueAgents ?? [])] : bound;
      const planned = planSpecForAgents(jobs, spec, owners, channelConfig, account);
      create.push(...planned.create);
      skip.push(...planned.skip);
      enable.push(...planned.enable);
    }
    return { create, skip, update: mergeEnablesIntoUpdates([...collectMessageMigrations(skip, channelConfig), ...planDuplicateInstallerDisables(jobs, specs)], enable) };
  }

  const create = [];
  const skip = [];

  for (const spec of specs) {
    reportInvalidRunners(jobs, spec, agent, skip);
    const ownedJobs = jobs.filter((job) => matchesLegacyOwned(job, spec, agent));
    if (ownedJobs.length > 0) {
      for (const existingJob of ownedJobs) {
        skip.push({ spec, reason: hasShippedFeaturePayload(existingJob, spec) ? "already-exists" : "feature_manual_check", existingJob });
      }
      continue;
    }

    // Legacy arguments do not prove a concrete recipient. Announce delivery
    // without an explicit channel and target resolves through the unsafe
    // last-active-chat fallback, so delivery jobs remain disabled here.
    const hasDeliveryTarget = false;
    const enabled = spec.needsDelivery ? hasDeliveryTarget : true;

    const planned = {
      name: spec.name,
      feature: spec.feature,
      command: spec.command,
      message: spec.message,
      description: spec.description,
      schedule: spec.schedule,
      timezone: spec.timezone ?? null,
      needsDelivery: spec.needsDelivery,
      enabled,
      agent,
      account,
    };

    if (spec.needsDelivery && !hasDeliveryTarget) {
      planned.hint = buildLegacyHint(spec.name);
    }

    create.push(planned);
  }

  return { create, skip, update: [...collectMessageMigrations(skip, channelConfig), ...planDuplicateInstallerDisables(jobs, specs)] };
}

export function missingFeatureDelivery(job, spec) {
  return spec?.needsDelivery === true && !normalizeDelivery(job?.delivery, ["classify-recent", "afterthought"].includes(spec.feature));
}

/**
 * Plan a fail-closed delivery migration for an owned existing job. Jobs that
 * do not need delivery lose any delivery configuration. Delivery-required
 * jobs with an unsafe configuration are disabled and pinned to no-deliver.
 * Returns null when no migration is required.
 */
export function planDeliveryMigration(job, spec) {
  if (!job?.id) return null;
  const delivery = job.delivery;
  if (spec?.needsDelivery === false) {
    if (delivery === undefined || delivery === null) return null;
    if (isPlainObject(delivery) && delivery.mode === "none") return null;
    return { id: job.id, name: job.name ?? "", noDeliver: true };
  }
  if (!missingFeatureDelivery(job, spec)) return null;
  if (job.enabled === false && (!delivery || delivery.mode === "none")) return null;
  return { id: job.id, name: job.name ?? "", noDeliver: true, disable: true };
}

// Shipped as agent turns before native commands existed. Every one of these jobs
// ends without a model call when its feature is off. That is not true for
// emotion-refine and auto-accept-stale, which never were agent turns.
const AGENT_TURN_FEATURES = new Set([
  "persona-evolve", "afterthought", "consolidate-daily", "classify-recent",
  "rem-dream", "skill-miner", "discover-semantic-links", "gc-run",
]);

/**
 * Old agent turns outside the plan: a feature that is off has no spec in it, and
 * the old installer always used the agent main. The host starts a model for each
 * run. As commands they stay in place and end in the handler, like the native
 * jobs of a feature that is off.
 * @param {Array<object>} jobs - Existing jobs of the host.
 * @param {Array<object>} enabledSpecs - Specs of the features that are on.
 * @returns {Array<object>} Updates for shipped, unchanged and active jobs. Never creates one.
 */
export function planUnplannedAgentTurnMigrations(jobs, enabledSpecs) {
  const enabled = new Set(enabledSpecs.map(spec => spec.feature));
  return REQUIRED_FEATURE_CRONS.filter(spec => AGENT_TURN_FEATURES.has(spec.feature)).flatMap(spec => jobs
    .filter(job => job?.enabled !== false && job?.payload?.kind !== "command"
      && (!enabled.has(spec.feature) || isInstallerJobName(job?.name, spec.feature)))
    .flatMap(job => {
      const migration = planNativeFeaturePayloadMigration(job, spec);
      return migration ? [{ ...planDeliveryMigration(job, spec), ...migration }] : [];
    }));
}

/**
 * An agent can have both the job install-memory-system.sh wrote and the one this
 * setup created for the same feature: two runs at the same minute from the same
 * checkpoint. The installer's job goes, as long as it is unchanged down to its
 * schedule and the other one is a shipped job that is on.
 * @param {Array<object>} jobs - Existing jobs of the host.
 * @param {Array<object>} specs - Specs of the features that are on.
 * @returns {Array<{id: string, name: string, disable: true, reason: string}>}
 */
export function planDuplicateInstallerDisables(jobs, specs) {
  return specs.flatMap(spec => {
    const active = jobs.filter(job => isJobEnabled(job) && hasShippedFeaturePayload(job, { ...spec, agentId: job?.agentId }));
    return active.filter(job => job.id && isInstallerJobName(job.name, spec.feature)
      && job.schedule?.kind === "cron" && job.schedule.expr === spec.schedule.expr
      && (job.schedule.tz ?? job.timezone) === spec.timezone
      && active.some(other => other.agentId === job.agentId && !isInstallerJobName(other.name, spec.feature)))
      .map(job => ({ id: job.id, name: job.name, disable: true, reason: "duplicate-installer-job" }));
  });
}

/**
 * Migrate shipped direct-feature cadences, preserving operator intervals.
 * Operator-defined intervals are intentionally left untouched.
 *
 * @param {object} job
 * @param {object} spec
 * @returns {{id: string, name: string, schedule: object, timezone: string|null} | null}
 */
export function planScheduleMigration(job, spec) {
  if (!job?.id || !["afterthought", "classify-recent"].includes(spec?.feature)) return null;
  if (spec?.schedule?.kind !== "every" || job?.schedule?.kind !== "every") return null;
  const shipped = job.schedule.everyMs === 30 * 60 * 1000
    || (spec.feature === "afterthought" && job.schedule.everyMs === 3 * 60 * 60 * 1000);
  if (!shipped) return null;
  if (job.schedule.everyMs === spec.schedule.everyMs) return null;
  return {
    id: job.id,
    name: job.name ?? "",
    schedule: { ...spec.schedule },
  };
}

const SHIPPED_CONSOLIDATION_SCHEDULES = new Set(["0 3 * * *", "0 4 * * *"]);

/**
 * Migrates only an exact PLUR1BUS-owned shipped consolidation cadence to the
 * deterministic schedule for its selected-agent index.
 *
 * @param {object} job
 * @param {object} spec
 * @returns {{id: string, name: string, schedule: object} | null}
 */
export function planConsolidationScheduleMigration(job, spec) {
  if (!job?.id || spec?.feature !== "consolidate-daily") return null;
  // Only PLUR1BUS-named jobs are eligible: ownership now also comes from the
  // exact command, but an operator-named consolidation keeps its schedule.
  if (!isShippedFeatureName(job.name, spec.feature, job.agentId || spec.agentId)) return null;
  if (job?.schedule?.kind !== "cron" || spec?.schedule?.kind !== "cron") return null;
  if (!SHIPPED_CONSOLIDATION_SCHEDULES.has(job.schedule.expr)) return null;
  const target = staggerConsolidationSchedule(spec.schedule, spec.agentIndex ?? 0);
  const currentTimezone = job.schedule.tz ?? job.timezone ?? null;
  const targetTimezone = spec.timezone ?? null;
  if (job.schedule.expr === target.expr && currentTimezone === targetTimezone) return null;
  return {
    id: job.id,
    name: job.name ?? "",
    schedule: target,
    timezone: targetTimezone,
  };
}

// 7.12.38: die bis 7.12.37 ausgelieferte Wochen-Kadenz (Sonntag 04:15,
// je Agent um fünf Minuten versetzt) — nur genau diese Ausdrücke werden auf
// die tägliche Kadenz migriert; ein vom Operator gesetzter Ausdruck bleibt.
const SHIPPED_WEEKLY_PERSONA_EVOLVE_BASE = { kind: "cron", expr: "15 4 * * 0" };
const SHIPPED_WEEKLY_PERSONA_EVOLVE_SCHEDULES = new Set(
  Array.from({ length: 24 }, (_, i) => staggerPersonaEvolveSchedule(SHIPPED_WEEKLY_PERSONA_EVOLVE_BASE, i).expr),
);

/**
 * Migrates only the exact PLUR1BUS-shipped weekly persona-evolve cadence to
 * the daily schedule for the job's selected-agent index. Operator-defined
 * expressions (including a personaVoice.cron override that still says
 * weekly) are left untouched.
 *
 * @param {object} job
 * @param {object} spec
 * @returns {{id: string, name: string, schedule: object, timezone: string|null} | null}
 */
export function planPersonaEvolveScheduleMigration(job, spec) {
  if (!job?.id || spec?.feature !== "persona-evolve") return null;
  if (!isShippedFeatureName(job.name, spec.feature, job.agentId || spec.agentId)) return null;
  if (job?.schedule?.kind !== "cron" || spec?.schedule?.kind !== "cron") return null;
  if (!SHIPPED_WEEKLY_PERSONA_EVOLVE_SCHEDULES.has(job.schedule.expr)) return null;
  const target = staggerPersonaEvolveSchedule(spec.schedule, spec.agentIndex ?? 0);
  if (job.schedule.expr === target.expr) return null;
  const currentTimezone = job.schedule.tz ?? job.timezone ?? null;
  const targetTimezone = spec.timezone ?? currentTimezone ?? null;
  return {
    id: job.id,
    name: job.name ?? "",
    schedule: target,
    timezone: targetTimezone,
  };
}

/**
 * Sammelt Message- und Delivery-Migrationen über alle geskippten (= bereits
 * existierenden) Jobs, dedupliziert per Job-id — derselbe Job kann mehrere
 * Specs matchen.
 */
function collectMessageMigrations(skip, channelConfig) {
  const byId = new Map();
  const mergeUpdate = (migration) => {
    if (!migration) return;
    byId.set(migration.id, { ...(byId.get(migration.id) || {}), ...migration });
  };
  for (const entry of skip) {
    if (entry.reason === "feature_manual_check") continue;
    if (entry.spec.feature === "classify-recent") {
      const delivery = normalizeDelivery(entry.existingJob.delivery);
      if (delivery && !delivery.accountId && !criticalTelegramAccount(entry.existingJob.agentId, channelConfig, delivery.to)) {
        entry.missingAccount = true;
      }
    }
    mergeUpdate(planMessageMigration(entry.existingJob));
    mergeUpdate(planDeliveryMigration(entry.existingJob, entry.spec));
    mergeUpdate(planScheduleMigration(entry.existingJob, entry.spec));
    mergeUpdate(scheduleMigration(entry.existingJob, entry.spec));
  }
  return [...byId.values()];
}

const OBSIDIAN_REVIEW_MESSAGE = /(?:^|\s)\/plur1bus\s+obsidian\s+(morning|evening)-review(?=$|[\s.,;:!?)])/gm;

/**
 * Plan the migration of agentTurn review jobs ("/plur1bus obsidian
 * morning-review" / "evening-review" in the prompt) to the native runner.
 * Until 7.18.10 PLUR1BUS generated these as agentTurn; the model cannot run
 * plugin commands and improvised a review instead. Only jobs bound to an agent
 * with a concrete direct delivery target are migrated: the native review runs
 * in the name of that chat. Require the exact command and generated job
 * name from the single or workspace generator through 7.18.10.
 *
 * @param {Array<object>} existingJobs
 * @param {{skipped?: object[]}} [options] Collect IDs for manual checks or unsupported targets.
 * @returns {Array<{id: string, name: string, commandArgv: string[]}>}
 */
export function planObsidianReviewCronMigrations(existingJobs, { skipped } = {}) {
  const planned = [];
  for (const job of Array.isArray(existingJobs) ? existingJobs : []) {
    if (typeof job?.id !== "string" || !job.id) continue;
    if (typeof job?.agentId !== "string" || !job.agentId) continue;
    const native = job.payload?.kind === "command";
    const message = native
      ? commandFromNativeFeaturePayload(job.payload, job.agentId)
      : job.payload?.kind === "agentTurn" ? job.payload.message : null;
    if (typeof message !== "string") continue;
    const match = message.matchAll(OBSIDIAN_REVIEW_MESSAGE).next().value;
    if (!match) continue;
    const morning = match[1] === "morning";
    const feature = morning ? "morning-review" : "evening-review";
    const title = morning ? "PLUR1BUS Morning Review" : "PLUR1BUS Evening Deep Review";
    const generatedName = (morning && job.name === title)
      || (typeof job.name === "string" && job.name.startsWith(title + " - ") && job.name.slice(title.length + 3).trim());
    if (native) {
      // Only refresh the two executable paths. Keep delivery and its marker intact.
      const spec = { agentId: job.agentId, feature, command: message };
      if (generatedName && isShippedNativeFeatureCommandPayload(job.payload, spec)
          && !isNativeFeatureCommandPayload(job.payload, spec)) {
        planned.push({
          id: job.id, name: job.name, commandArgv: buildNativeFeatureCommandArgv(spec),
          preserveLimits: true, timeoutSeconds: job.payload.timeoutSeconds, outputMaxBytes: job.payload.outputMaxBytes,
        });
      }
      continue;
    }
    if (!generatedName || message !== featureCronCommand(feature) || !hasShippedAgentTurnShape(job.payload)) {
      skipped?.push({ id: job.id, reason: "review_manual_check" });
      continue;
    }
    if (!telegramReviewTarget(job.delivery)) {
      skipped?.push({ id: job.id, reason: "review_target_unsupported" });
      continue;
    }
    let commandArgv;
    try {
      commandArgv = buildNativeFeatureCommandArgv({ agentId: job.agentId, feature, command: featureCronCommand(feature) });
    } catch {
      continue;
    }
    planned.push({ id: job.id, name: job.name ?? "", commandArgv });
  }
  return planned;
}

/** Shared gateway client names cannot identify the device that owns a morning review. */
export function isReviewDeviceId(value) {
  return typeof value === "string" && /^[a-z0-9_.+@-]{1,128}$/i.test(value)
    && !/^(?:openclaw-.*|webchat(?:-ui)?|cli|gateway-client|node-host|test|fingerprint)$/i.test(value);
}

export { hostAccountId as discordAccountId } from "../chat-route.js";

/** Normalize host account names independently of delivery peer placeholders. */
export { deliveryAccountId as telegramAccountId };
function deliveryAccountId(value) {
  if (typeof value !== "string" || /\*|\$\{|\{\{|\}\}|<[^>]*>|\[redacted\]|__openclaw_redacted__/i.test(value)) return null;
  return discordAccountId(value);
}

// Only a unique default agent can supply a host-wide default binding.
function telegramDefaultAgent(config) {
  const roster = hostAgentEntries(config);
  const candidates = roster.length === 1 ? roster : roster.filter(a => config.agents?.ownership !== "explicit" && a?.default === true);
  return candidates.length === 1 && typeof candidates[0]?.id === "string" ? hostAgentId(candidates[0].id) : null;
}

function telegramAccounts(telegram) {
  const accounts = new Map();
  for (const [key, account] of Object.entries(telegram?.accounts ?? {})) {
    const id = deliveryAccountId(key);
    if (!id || !isPlainObject(account) || accounts.has(id)) return null;
    accounts.set(id, account);
  }
  return accounts;
}

/** Resolve Telegram's inherited capabilities, including empty account arrays. */
export function telegramReviewCapabilities(telegram, accountId) {
  const accounts = telegramAccounts(telegram);
  if (!accounts) return { inlineButtons: "off" };
  const caps = accounts.get(deliveryAccountId(accountId))?.capabilities;
  return Array.isArray(caps) && !caps.length ? telegram?.capabilities : caps ?? telegram?.capabilities;
}

/** Whether private Telegram inline buttons are enabled for this bot account. */
export function telegramDirectInlineButtonsEnabled(config, accountId) {
  const caps = telegramReviewCapabilities(config?.channels?.telegram, accountId);
  if (Array.isArray(caps)) return !caps.length || caps.some(v => String(v).trim().toLowerCase() === "inlinebuttons");
  return !["group", "off"].includes(String(caps?.inlineButtons).trim().toLowerCase());
}

/** Host lookup is case insensitive. Reject collisions and keys the host cannot look up. */
export function discordReviewAccount(config, accountId) {
  const discord = config?.channels?.discord;
  if (!discord || discord.enabled === false || !accountId) return null;
  const keys = Object.keys(discord.accounts ?? {});
  const matches = keys.filter(key => discordAccountId(key) === accountId);
  if (!matches.length) return accountId === "default" ? {} : null;
  if (matches.length !== 1 || matches[0].trim().toLowerCase() !== accountId) return null;
  const account = discord.accounts[matches[0]];
  return account?.enabled === false ? null : account;
}

function discordDeliveryAccount(config, agentId, explicit, implicitDefault) {
  if (explicit != null && explicit !== "") return discordAccountId(explicit);
  const bound = new Set();
  for (const binding of Array.isArray(config?.bindings) ? config.bindings : []) {
    const match = binding?.match;
    if (binding?.type === "acp" || !isHostAgent(binding?.agentId, agentId)
        || normalizeChannel(match?.channel) !== "discord" || !match.accountId || match.accountId === "*"
        || match.guildId || match.teamId || match.roles?.length) continue;
    bound.add(discordAccountId(match.accountId));
  }
  if (bound.size) return bound.size === 1 ? [...bound][0] : null;
  const discord = config?.channels?.discord;
  const ids = Object.keys(discord?.accounts ?? {});
  const preferred = discordAccountId(discord?.defaultAccount);
  if (preferred && ids.some(key => discordAccountId(key) === preferred)) return preferred;
  if (!ids.length || ids.includes("default") || discord?.token || implicitDefault) return "default";
  return ids.length === 1 ? discordAccountId(ids[0]) : null;
}

function explicitDiscordUser(raw) {
  return parseDeliveryRoute(raw, { provider: "discord", source: "outbound" })?.peerId ?? null;
}

/** Resolve only direct Discord destinations, using the host account's outbound allowFrom. */
export function discordReviewRecipient(config, accountId, target) {
  const account = discordReviewAccount(config, accountId);
  if (!account) return null;
  const raw = String(target ?? "").trim();
  const explicit = explicitDiscordUser(raw);
  if (explicit) return explicit;
  if (!/^\d+$/.test(raw)) return null;
  const discord = config?.channels?.discord;
  const allowed = account.allowFrom ?? discord?.allowFrom;
  return Array.isArray(allowed) && allowed.some(entry => {
    const id = String(entry).trim().toLowerCase();
    return [raw, "user:" + raw, "discord:" + raw, "discord:user:" + raw, "<@" + raw + ">", "<@!" + raw + ">"].includes(id);
  }) ? raw : null;
}

/** Enabled jobs and forced runs, including ambiguous shell commands as delivery vetoes. */
export function matchingFeatureCronJobs(jobs, agentId, feature) {
  const command = featureCronCommand(feature);
  const matches = [];
  for (const job of jobs) {
    if (!job || (job.enabled === false && !Number.isFinite(job.state?.runningAtMs))) continue;
    // The host runs stored argv even after a change to the job metadata.
    const decoded = decodeFeatureCron(job);
    if (decoded.status === "ambiguous") {
      if (decoded.agents && (!decoded.agents.includes(agentId) || !decoded.features.includes(feature))) continue;
      matches.push({ ...job, delivery: null });
    } else if (decoded.agentId === agentId && decoded.command === command) matches.push(job);
  }
  return matches;
}

/**
 * Zustellziel eines bestimmten Feature-Crons dieses Agenten, gelesen aus dem
 * eigenen Cron-Job (dem Ziel, an das seine Textausgabe heute geht).
 *
 * @param {Array<object>} jobs - Cron-Jobs des Hosts
 * @param {string} agentId
 * @param {string} feature - z. B. "classify-recent"
 * @returns {{channel: string, to: string, accountId?: string} | null}
 */
export function findFeatureCronDelivery(jobs, agentId, feature, { criticalText = false, config } = {}) {
  if (!Array.isArray(jobs) || typeof agentId !== "string" || !agentId || typeof feature !== "string") return null;
  const matches = matchingFeatureCronJobs(jobs, agentId, feature);
  // Every matching job must belong to this agent and carry an unambiguous target.
  if (matches.length === 0 || matches.some(job => job.agentId !== agentId)) return null;
  const directNote = criticalText && feature === "afterthought";
  const deliveries = matches.map(job => {
    const target = normalizeDelivery(job.delivery, directNote || (criticalText && feature === "classify-recent"));
    if (!directNote || !target) return target;
    if (target.channel === "telegram") return telegramReviewTarget(job.delivery);
    if (target.channel !== "discord" || target.threadId) return null;
    const accountId = discordDeliveryAccount(config, agentId, target.accountId);
    const user = discordReviewRecipient(config, accountId, target.to);
    return user ? { channel: "discord", accountId, to: "user:" + user } : null;
  });
  if (!deliveries.every(Boolean)) return null;
  // Resolve only mixed explicit/implicit Critical routes. A single
  // implicit job keeps the original button and text fallback rules.
  if ((directNote || (criticalText && feature === "classify-recent")) && deliveries.some(d => d.accountId)
      && deliveries.some(d => !d.accountId)) {
    if (deliveries.every(d => d.channel === "telegram")) {
      for (const target of deliveries) {
        target.accountId ??= criticalTelegramAccount(agentId, config, target.to);
        if (!target.accountId) return null;
      }
    } else if (deliveries.every(d => d.channel === "discord" && !d.threadId)) {
      const accountId = discordDeliveryAccount(config, agentId);
      for (const target of deliveries) {
        target.accountId ??= accountId;
        const user = discordReviewRecipient(config, target.accountId, target.to);
        if (!user) return null;
        target.to = "user:" + user;
      }
    }
  }
  return uniqueDelivery(deliveries);
}

function uniqueDelivery(deliveries) {
  if (deliveries.length === 0) return null;
  // Compare effective destinations, preserving the original transport syntax.
  const key = (delivery) => {
    const route = outboundRoute(delivery.channel, delivery.to);
    return JSON.stringify([delivery.channel, route?.peerId ?? delivery.to, delivery.accountId ?? null,
      route?.threadId || delivery.threadId || null]);
  };
  const firstKey = key(deliveries[0]);
  return deliveries.every((delivery) => key(delivery) === firstKey) ? { ...deliveries[0] } : null;
}

/** Select a private card destination only from the resolved morning jobs. */
export function findMorningCardDelivery(matches, agentId, reviewPeer, config, implicitDefault = false, pluginConfig) {
  const deliveries = matches.map(({ delivery }) => {
    const channel = normalizeChannel(delivery?.channel);
    if (delivery?.mode !== "announce" || !channel || !/^[a-z][a-z0-9_-]+$/.test(channel)) return null;
    if (Number.isFinite(delivery.threadId) || (typeof delivery.threadId === "string" && delivery.threadId.trim())) return null;
    if (channel === "telegram") {
      const target = telegramReviewTarget(delivery);
      const owner = telegramReviewOwner(agentId, config, pluginConfig);
      if (!owner || target?.to !== owner.to || (target.accountId && target.accountId.toLowerCase() !== owner.accountId.toLowerCase())) return null;
      return owner;
    }
    if (channel !== "webchat" && channel !== "discord") return null;
    // Never infer a DM from a group/channel target.
    const accountId = channel === "discord"
      ? discordDeliveryAccount(config, agentId, delivery.accountId, implicitDefault)
      : normalizeAccountId(delivery?.accountId ?? "default");
    const to = channel === "discord" ? discordReviewRecipient(config, accountId, delivery?.to)
      : normalizedConcreteString(delivery?.to);
    if (channel === "webchat" && !isReviewDeviceId(to)) return null;
    if (!to || !/^[a-z0-9_.+@-]{1,128}$/i.test(to) || !accountId || !/^[a-z0-9_-]+$/i.test(accountId)
        || !reviewPeer(agentId, channel, accountId, to)) return null;
    return { channel, accountId, to };
  });
  return deliveries.every(Boolean) ? uniqueDelivery(deliveries) : null;
}

/**
 * The Telegram bot for the text of a job that names no account: the bound one,
 * the one of the configured recipient, or the one the host would send with.
 * That last one counts only if the host gives this chat on it to the agent and
 * no configured recipient contradicts the target.
 *
 * @param {string} agentId
 * @param {{bindings?: Array<object>, channels?: object} | null} config
 * @param {string} to - Normalized target of the job
 * @returns {string | null}
 */
export function criticalTelegramAccount(agentId, config, to) {
  const accountId = boundTelegramAccountId(agentId, config);
  if (accountId) return accountId;
  const target = deriveDeliveryFromChannelConfig(agentId, config);
  if (target && target.to === to) return target.accountId;
  return hostTelegramAccount(agentId, config, to);
}

// The host prefers the agent's first bound bot to its default one.
function hostTelegramAccount(agentId, config, to) {
  const telegram = config?.channels?.telegram;
  const chat = outboundRoute("telegram", to);
  if (!chat || !isPlainObject(telegram) || telegram.enabled === false) return null;
  const accounts = telegramAccounts(telegram);
  if (!accounts) return null;
  const bindings = Array.isArray(config.bindings) ? config.bindings : [];
  const isOwn = (binding) => binding?.type !== "acp" && isHostAgent(binding?.agentId, agentId);
  const bound = bindings.find((binding) => isOwn(binding) && normalizeChannel(binding.match?.channel) === "telegram"
    && binding.match.accountId && binding.match.accountId !== "*");
  const accountId = bound ? deliveryAccountId(bound.match.accountId) : implicitTelegramAccount(config, accounts);
  const account = accounts.get(accountId);
  if (!accountId || account?.enabled === false
      || (!account && !(accountId === "default" && hasTelegramRootAccountEvidence(telegram)))) return null;

  let own = 0;
  let other = 0;
  for (const binding of bindings) {
    const rank = telegramBindingRank(binding, accountId, chat);
    if (!isOwn(binding)) other = Math.max(other, rank);
    else if (rank !== Infinity) own = Math.max(own, rank);
  }
  if (own ? other >= own : other > 0 || unboundChannelAgentId(config) !== hostAgentId(agentId)) return null;

  // A binding to this very chat names the recipient. Anything less yields to
  // a different `defaultTo`, and without any binding to one of another bot.
  if (own === 4) return accountId;
  const defaultTo = account && Object.hasOwn(account, "defaultTo") ? account.defaultTo : telegram.defaultTo;
  if (defaultTo != null && defaultTo !== "") return outboundRoute("telegram", defaultTo)?.to === to ? accountId : null;
  return !own && [...accounts.values()].some((entry) => outboundRoute("telegram", entry.defaultTo)?.to === to) ? null : accountId;
}

/**
 * Das Telegram-Konto (der Bot), an das ein Agent gebunden ist. Nur eine
 * ausdrückliche, eindeutige Bindung zählt; Platzhalter wie `*` nicht.
 *
 * @param {string} agentId
 * @param {{bindings?: Array<object>} | null} config
 * @returns {string | null}
 */
export function boundTelegramAccountId(agentId, config) {
  if (typeof agentId !== "string" || !agentId || !isPlainObject(config)) return null;
  const bindings = Array.isArray(config.bindings) ? config.bindings : [];
  const telegram = config.channels?.telegram;
  const configured = telegramAccounts(telegram);
  if (!configured || telegram?.enabled === false) return null;
  const accounts = new Set();
  for (const binding of bindings) {
    if (binding?.type === "acp" || !isHostAgent(binding?.agentId, agentId)) continue;
    if (normalizeChannel(binding?.match?.channel) !== "telegram") continue;
    const raw = binding.match.accountId;
    if (raw == null || raw === "*") continue;
    const accountId = deliveryAccountId(raw);
    if (!accountId || configured.get(accountId)?.enabled === false) return null;
    accounts.add(accountId);
  }
  return accounts.size === 1 ? [...accounts][0] : null;
}
