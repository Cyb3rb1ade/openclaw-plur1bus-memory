import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { atomicJsonUpdate } from "../../lib/atomic-json.js";
import { isInjectedContextText } from "../../lib/neo-arch.js";
import { isContentFreeHostEnvelope } from "../../lib/recall-quality.js";
import { normalizeDecisionConfig } from "../../lib/decision/config.js";
import { createReminderDecider, customReminderRequestTimeout, reminderDecisionRoute } from "../../lib/reminder-decider.js";
import { readReminderAnswers, selectReminderExamples, suppressReminderPlans } from "../../lib/reminder-learning.js";
import { offeredReminderText, planReminderExtraction, reminderMessage, reminderTextWithTopic, stripReminderNudge } from "../../lib/reminder-extraction.js";
import { parseReminderIntent } from "../../lib/reminder-parser.js";
import { DEFAULT_CAPTURE_TIMEOUT_MS } from "../../lib/runtime-scheduler.js";
import { stripMediaOutputIdToken } from "../../lib/speaker-segment-schema.js";
import { isSafeAgentId, resolveInside, safeAgentId } from "../../lib/sql-safety.js";
import { sliceUtf16Safe } from "../../lib/text-utils.js";

const MAX_TURN_MESSAGES = 6;
const MAX_ENTRIES = 2000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const TOOL_CALL_TYPES = new Set(["toolCall", "tool_use", "toolUse", "functionCall", "function_call"]);
const hash = (text) => createHash("sha256").update(text).digest("hex");

function idempotencyKey(message) {
  const key = message.idempotencyKey ?? message.__openclaw?.idempotencyKey;
  return typeof key === "string" && key.length ? key : null;
}

function textBlocks(message) {
  if (typeof message?.content === "string") return [message.content];
  if (!Array.isArray(message?.content)) return [];
  return message.content.filter(block => block?.type === "text" && typeof block.text === "string").map(block => block.text);
}

function reminderMessageText(message) {
  return textBlocks(message).map(block => stripMediaOutputIdToken(stripReminderNudge(block)))
    .filter(text => !isInjectedContextText(text) && !isContentFreeHostEnvelope(text)).map(reminderMessage).join("\n").trim();
}

/** Identify eligible human inputs using transcript metadata and command markers.
 * @param {object} message Transcript message.
 * @returns {boolean}
 */
export function isReminderUserMessage(message) {
  if (message?.role !== "user" || message.messageSource || message.provenance || message.inputProvenance
    || message.__openclaw?.provenance || idempotencyKey(message)?.startsWith("command-input:")) return false;
  const sender = message.__openclaw?.senderIdentity;
  return (sender == null || sender.senderKind === "human") && !textBlocks(message).join("\n").trimStart().startsWith("/");
}

function senderId(message) {
  const identityId = message.__openclaw?.senderIdentity?.id;
  return identityId == null || identityId === "" ? message.__openclaw?.senderId : identityId;
}

/** Find the current run's last six user messages and keep eligible human inputs.
 * @param {object[]} messages Transcript messages ending at the current run.
 * @param {number} inboundIndex Index of its last user message.
 * @returns {{message: object, text: string, index: number}[]}
 */
export function reminderTurnMessages(messages, inboundIndex) {
  const inbound = messages[inboundIndex];
  if (!inbound) return [];
  const candidates = [];
  const inboundSender = senderId(inbound);
  for (let index = inboundIndex, users = 0; index >= 0 && users < MAX_TURN_MESSAGES; index--) {
    if (index !== inboundIndex && !inbound.__openclaw) break;
    const message = messages[index];
    if (message?.role === "assistant") break;
    if (message?.role !== "user") continue;
    users++;
    if (!isReminderUserMessage(message)) continue;
    const sender = senderId(message);
    // An inbound principal applies only to candidates with the same sender ID.
    if (inboundSender != null && inboundSender !== "" && sender !== inboundSender) continue;
    const text = reminderMessageText(message);
    if (text) candidates.push({ message, text, index });
  }
  return candidates.reverse();
}

function toolArguments(call) {
  const args = call.arguments ?? call.input ?? call.function?.arguments;
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    return null;
  }
}

function unquote(token) {
  return token?.replace(/^(["'`])([\s\S]*)\1$/, "$2") ?? "";
}

function createsCronFromCommand(command) {
  const tokens = command.match(/"(?:\\.|[^"\\])*"|'[^']*'|[;&|\n]+|[^\s"';&|]+/g) ?? [];
  let segment = [];
  for (const token of [...tokens, ";"]) {
    if (!/^[;&|\n]+$/.test(token)) {
      segment.push(unquote(token));
      continue;
    }
    const executable = segment.findIndex(part => !/^(?:sudo|env|command|npx|[\w]+=[^\s]*)$/u.test(part));
    if (executable >= 0 && /(?:^|[/\\])openclaw$/.test(segment[executable])
      && segment[executable + 1] === "cron" && ["add", "create"].includes(segment[executable + 2])
      && !segment.slice(executable + 3).some(arg => arg === "-h" || /^--help(?:=|$)/.test(arg))) return true;
    segment = [];
  }
  return false;
}

const IDENTIFIER = /^[\w$]+$/u;

function addsAutomation(tokens, start) {
  let depth = 1;
  for (let index = start; index < tokens.length && depth > 0; index++) {
    const token = tokens[index];
    if (depth === 1 && ["{", ","].includes(tokens[index - 1]) && unquote(token) === "action" && tokens[index + 1] === ":") {
      return /^["'`]add["'`]$/.test(tokens[index + 2] ?? "") && [",", "}"].includes(tokens[index + 3]);
    }
    if (["{", "[", "("].includes(token)) depth++;
    if (["}", "]", ")"].includes(token)) depth--;
  }
  return false;
}

function createsAutomationFromCode(code) {
  const tokens = (code.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/g) ?? [])
    .filter(token => !token.startsWith("//") && !token.startsWith("/*"));
  const names = new Set(["automations"]);
  for (const [index, token] of tokens.entries()) {
    if (token === "catalog" && tokens[index + 1] === "." && tokens[index + 2] === "search" && tokens[index + 3] === "("
      && /^["'`]automations\b/i.test(tokens[index + 4] ?? "")) {
      let equals = index - 1;
      if (tokens[equals] === "await") equals--;
      if (tokens[equals] === "(") equals--;
      if (tokens[equals] === "=") {
        const binding = tokens[equals - 1] === "]" ? tokens[equals - 2] : tokens[equals - 1];
        if (IDENTIFIER.test(binding ?? "")) names.add(binding);
      }
    }
    if (!names.has(token)) continue;
    const call = tokens[index + 1] === "[" && tokens[index + 3] === "]" ? index + 4 : index + 1;
    if (tokens[call] === "(" && tokens[call + 1] === "{" && addsAutomation(tokens, call + 2)) return true;
    // A named handle can be assigned from a catalog search result by index.
    if (call !== index + 1 && tokens[index - 1] === "=" && IDENTIFIER.test(tokens[index - 2] ?? "")) names.add(tokens[index - 2]);
  }
  return false;
}

/** Detect automation creation calls in assistant messages after the current user inputs.
 * @param {object[]} messages Transcript messages.
 * @param {number} firstIndex Index to start examining (inclusive).
 * @returns {boolean}
 */
export function agentScheduledReminder(messages, firstIndex = 0) {
  for (let index = firstIndex; index < messages.length; index++) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const calls = [
      ...(Array.isArray(message.content) ? message.content.filter(block => TOOL_CALL_TYPES.has(block?.type)) : []),
      ...(Array.isArray(message.toolCalls) ? message.toolCalls : []),
      ...(Array.isArray(message.tool_calls) ? message.tool_calls : []),
    ];
    for (const call of calls) {
      if (!call) continue;
      const name = call.name ?? call.function?.name;
      const args = toolArguments(call);
      if (name === "cron" && ["add", "create"].includes(args?.action)) return true;
      if (name === "exec" && ((typeof args?.command === "string" && createsCronFromCommand(args.command))
        || (typeof args?.code === "string" && createsAutomationFromCode(args.code)))) return true;
    }
  }
  return false;
}

function messageTimestamp(message) {
  return Number.isFinite(message.timestamp) && Number.isFinite(new Date(message.timestamp).getTime()) ? message.timestamp : null;
}

async function claimMessages(baseDbPath, agentId, sessionKey, candidates) {
  if (!candidates.length) return [];
  const file = resolveInside(baseDbPath, "_reminder-decisions", `${encodeURIComponent(safeAgentId(agentId))}.json`);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const claimed = [];
  await atomicJsonUpdate(file, (data) => {
    const now = Date.now();
    const entries = Array.isArray(data?.entries) ? data.entries.filter(entry => typeof entry?.key === "string"
      && Number.isFinite(entry.at) && entry.at > now - RETENTION_MS) : [];
    const seen = new Set(entries.map(entry => entry.key));
    for (const candidate of candidates) {
      const { message } = candidate;
      const stable = idempotencyKey(message);
      const identity = stable ? ["id", stable] : ["text", messageTimestamp(message), hash(textBlocks(message).join("\n"))];
      const key = hash(JSON.stringify([sessionKey, identity]));
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ key, at: now });
      claimed.push({ ...candidate, key });
    }
    return { entries: entries.slice(-MAX_ENTRIES) };
  });
  return claimed;
}

function priorText(messages, index, role) {
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const message = messages[cursor];
    if (message?.role !== role || (role === "user" && !isReminderUserMessage(message))) continue;
    const text = reminderMessageText(message);
    if (text) return text;
  }
  return "";
}

const oneLine = text => text.replace(/\s+/g, " ").trim();

/** Extend a capture job's budget for up to two local decisions per candidate. */
export function reminderCaptureJobTimeoutMs(cfg = {}, captureTimeoutMs = DEFAULT_CAPTURE_TIMEOUT_MS, localReady = false) {
  const requestMs = cfg.reminders?.autoExtract === false ? null : customReminderRequestTimeout(cfg.reminders, localReady, cfg.decisionModel);
  if (requestMs === null) return captureTimeoutMs;
  const startupMs = reminderDecisionRoute(cfg.reminders, localReady, process.env, cfg.decisionModel) === "local" ? 60_000 : 0;
  return Math.min(2_147_478_647, captureTimeoutMs + startupMs + MAX_TURN_MESSAGES * 2 * requestMs);
}

/** Decide and persist reminders for an already eligible direct turn.
 * @param {object} args Capture configuration, messages, sidecar root, and reminder writer.
 * @returns {Promise<void>}
 */
export async function captureTurnReminders({ cfg, messages, inboundIndex, items, agentId, baseDbPath, sessionKey,
  signal, save, ask, ownerUserId, waitForTimeoutSettlement, logger, fetchImpl, localDecision }) {
  const counts = { checked: 0, reminder: 0, unsure: 0, none: 0 };
  let scheduled = false;
  let fallback = "-";
  async function store(text, remindAt) {
    if (!text || signal?.aborted) return;
    try {
      await save({ text, remindAt, initialStatus: "scheduled" });
    } catch (error) {
      const settlement = await waitForTimeoutSettlement(error);
      if (settlement.status === "rejected") logger?.warn?.("plur1bus-reminder: late store settlement failed");
      logger?.warn?.("plur1bus-reminder: store failed");
    }
  }

  const canAsk = Boolean(ask) && cfg.reminders?.ask?.enabled !== false;
  async function askUser({ text, remindAt, key, kind = "request", message }) {
    if (!text || signal?.aborted) return;
    try {
      const sent = await ask({ text, remindAt: remindAt ?? 0, initialStatus: "pending_confirmation",
        question: { key, kind, text: sliceUtf16Safe(oneLine(message), 0, 300) } });
      if (sent === false) logger?.info?.("plur1bus-reminder: code=question_unavailable");
    } catch (error) {
      await waitForTimeoutSettlement(error);
      logger?.warn?.("plur1bus-reminder: code=question_capture_failed");
    }
  }

  try {
    const candidates = reminderTurnMessages(messages, inboundIndex);
    if (!candidates.length || signal?.aborted) return;
    scheduled = cfg.reminders?.skipWhenAgentScheduled !== false && agentScheduledReminder(messages, candidates[0].index + 1);
    let decider;
    let configurationFallback = "-";
    if (!scheduled) {
      try {
        decider = createReminderDecider(cfg, { fetchImpl, localDecision });
        if (!decider && normalizeDecisionConfig(cfg).provider !== "off") configurationFallback = "no-key";
      } catch {
        configurationFallback = "configuration";
      }
    }
    // Claim before calling Jev or initiating a reminder write. Capture retries can
    // then neither reclassify the message nor repeat a possibly committed write.
    const claimed = await claimMessages(baseDbPath, agentId, sessionKey, scheduled || decider
      ? candidates : candidates.filter(candidate => candidate.index === inboundIndex));
    if (scheduled || signal?.aborted || claimed.length === 0) return;
    fallback = configurationFallback;
    const checkedAt = Date.now();
    if (decider) {
      const learn = cfg.reminders?.learn;
      const askSettings = cfg.reminders?.ask;
      let answers = [];
      if (learn?.enabled !== false && ownerUserId) {
        try {
          answers = await readReminderAnswers(baseDbPath, agentId, ownerUserId, checkedAt);
        } catch {
          logger?.warn?.("plur1bus-reminder: code=answers_read_failed");
        }
      }
      const plansAllowed = askSettings?.ownPlans !== false && !suppressReminderPlans(answers, askSettings?.ownPlansMuteAfter);
      const check = async ({ text, index, message }) => {
        counts.checked++;
        try {
          return await decider({ text, timestamp: messageTimestamp(message), previousAssistant: priorText(messages, index, "assistant"),
            previousUser: priorText(messages, index, "user"),
            earlierDecisions: selectReminderExamples(answers, text, learn?.examples) }, signal);
        } catch {
          return { fallback: "invalid-response" };
        }
      };
      let results;
      if (cfg.reminders?.jev?.baseUrl || normalizeDecisionConfig(cfg).custom?.baseUrl
        || reminderDecisionRoute(cfg.reminders, localDecision?.ready, process.env, cfg.decisionModel) === "local") {
        results = [];
        for (const candidate of claimed) {
          if (signal?.aborted) return;
          results.push(await check(candidate));
        }
      } else {
        results = await Promise.all(claimed.map(check));
      }
      fallback = results.find(result => result.fallback)?.fallback ?? "-";
      if (signal?.aborted) return;
      for (const [index, result] of results.entries()) {
        if (result.fallback) continue;
        counts[result.verdict]++;
        const { questionKind, dueAt } = result;
        const wantsQuestion = canAsk && result.verdict === "unsure"
          && (questionKind === "request" || (questionKind === "plan" && plansAllowed));
        if (result.verdict !== "reminder" && !wantsQuestion) continue;
        const { message, text, key, index: position } = claimed[index];
        const { evidence } = parseReminderIntent(text, { now: messageTimestamp(message) ?? checkedAt });
        const offered = questionKind === "plan" ? null
          : offeredReminderText(text, priorText(messages, position, "assistant"), result.offer === true);
        const reminderText = offered ?? reminderTextWithTopic(text, evidence).text;
        if (wantsQuestion) await askUser({ text: reminderText, remindAt: dueAt, key, kind: questionKind, message: offered ?? text });
        else await store(reminderText, dueAt);
      }
      const inboundResult = results[claimed.findIndex(candidate => candidate.index === inboundIndex)];
      if (!inboundResult?.fallback) return;
    }
    const inbound = claimed.find(candidate => candidate.index === inboundIndex);
    if (!inbound) return;
    if (!decider) counts.checked++;
    const now = messageTimestamp(inbound.message) ?? checkedAt;
    const foreign = items.some(item => item.msg === inbound.message && item.messageSource);
    // Not the text of the items: those leave out short messages such as "Weck mich um 7".
    const plan = foreign ? { skip: true } : planReminderExtraction({ role: "user", text: inbound.text }, { now, timeZone: cfg.timezone });
    if (plan.skip) {
      counts.none++;
    } else if (plan.parsed.requiresConfirmation) {
      // Where nobody can be asked, no reminder is better than one at a wrong time.
      counts.unsure++;
      if (canAsk) await askUser({ text: plan.reminderText, remindAt: plan.parsed.remindAt, key: inbound.key, message: inbound.text });
    } else {
      counts.reminder++;
      await store(plan.reminderText, plan.parsed.remindAt);
    }
  } catch {
    fallback = "capture-error";
  } finally {
    if (counts.checked > 0 || scheduled || fallback !== "-") {
      const safeId = isSafeAgentId(agentId) ? agentId : "invalid";
      logger?.info?.(`plur1bus-reminder: decide agent=${safeId} checked=${counts.checked} reminder=${counts.reminder} unsure=${counts.unsure} none=${counts.none} agent_scheduled=${Number(scheduled)} fallback=${fallback}`);
    }
  }
}
