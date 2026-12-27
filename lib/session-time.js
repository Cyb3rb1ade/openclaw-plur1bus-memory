/**
 * lib/session-time.js
 * Persistent session time tracking in run-state.json.
 */

import { readFile, access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { atomicJsonUpdate } from "./atomic-json.js";

const STATE_KEY = "sessionTime";
const sessionHash = key => createHash("sha256").update(String(key)).digest("hex");

// Engine.recall may supply a resolved chat without a host session key.
export function activitySessionKey(event, hookCtx, memoryCtx) {
  const key = hookCtx?.sessionKey || event?.sessionKey || memoryCtx?.sessionKey
    || hookCtx?.sessionId || event?.sessionId || memoryCtx?.sessionId;
  if (key) return key;
  if (!memoryCtx?.chatId) return null;
  return JSON.stringify([memoryCtx.channel, memoryCtx.accountId, memoryCtx.chatKind, memoryCtx.chatId]);
}

async function readState(workspaceDir) {
  const path = join(workspaceDir, "run-state.json");
  try {
    await access(path);
    const data = await readFile(path, "utf8");
    return JSON.parse(data);
  } catch { return {}; }
}

export async function readSessionTimeState(workspaceDir) {
  if (!workspaceDir) return {};
  return readState(workspaceDir);
}

export async function recordActivity(agentId, workspaceKey, workspaceDir, options = {}) {
  if (!workspaceDir || !workspaceKey) return;
  await mkdir(workspaceDir, { recursive: true });
  return atomicJsonUpdate(join(workspaceDir, "run-state.json"), state => {
    state[STATE_KEY] ??= {};
    // "constructor" is a valid agent ID: never write to an inherited object.
    const own = (map, key) => (Object.hasOwn(map, key) ? map[key] ?? (map[key] = {}) : (map[key] = {}));
    const activity = own(own(state[STATE_KEY], workspaceKey), agentId);
    activity.lastActivityAt = Date.now();
    // Keep the workspace stamp for existing readers. Bound per-session state
    // and avoid storing chat identifiers in the shared run state.
    if (options?.sessionKey) {
      const sessions = activity.sessions ??= {};
      const key = sessionHash(options.sessionKey);
      delete sessions[key];
      sessions[key] = activity.lastActivityAt;
      const keys = Object.keys(sessions);
      for (const expired of keys.slice(0, Math.max(0, keys.length - 256))) delete sessions[expired];
    }
    return state;
  });
}

export async function getLastActivity(agentId, workspaceKey, workspaceDir, options = {}) {
  if (!workspaceDir || !workspaceKey) return null;
  const state = options?.state && typeof options.state === "object"
    ? options.state
    : await readState(workspaceDir);
  const activity = state[STATE_KEY]?.[workspaceKey]?.[agentId];
  if (options?.sessionKey) return activity?.sessions?.[sessionHash(options.sessionKey)] || null;
  return activity?.lastActivityAt || null;
}

export async function timeSinceLastActivity(agentId, workspaceKey, workspaceDir, options = {}) {
  const last = Number.isFinite(options?.lastActivityAt) || (options?.lastActivityAt === null && options?.sessionKey)
    ? options.lastActivityAt
    : await getLastActivity(agentId, workspaceKey, workspaceDir, options);
  if (!last) return null;
  const diffMs = Date.now() - last;
  const minutes = Math.floor(diffMs / 60000);
  const hours = Math.floor(diffMs / 3600000);
  if (hours >= 1) return { hours, minutes: minutes % 60 };
  return { minutes };
}

function localTimeStr(timeZone) {
  return new Date().toLocaleString("sv-SE", { timeZone, hour12: false }).slice(0, 16);
}

function utcTimeStr() {
  return new Date().toISOString().slice(0, 16).replace("T", " ");
}

export async function formatTimeContext(agentId, workspaceKey, workspaceDir, lang = "en", options = {}) {
  const elapsed = await timeSinceLastActivity(agentId, workspaceKey, workspaceDir, options);
  const zone = options.timezone || "Europe/Zurich";
  const local = `${localTimeStr(zone)} ${zone}`;
  const utc = utcTimeStr();

  let elapsedStr = "";
  if (!elapsed) {
    if (lang === "de") return `<time-context>\nErste Aktivität. Aktuelle Zeit: ${local} (UTC ${utc}).\n</time-context>`;
    return `<time-context>\nFirst activity. Current time: ${local} (UTC ${utc}).\n</time-context>`;
  }

  if (elapsed.hours) {
    elapsedStr = `${elapsed.hours}h ${elapsed.minutes}m`;
  } else {
    elapsedStr = `${elapsed.minutes}m`;
  }

  if (lang === "de") {
    return `<time-context>\nLetzte Aktivität: vor ${elapsedStr}. Aktuelle Zeit: ${local} (UTC ${utc}).\n</time-context>`;
  }
  return `<time-context>\nLast activity: ${elapsedStr} ago. Current time: ${local} (UTC ${utc}).\n</time-context>`;
}
