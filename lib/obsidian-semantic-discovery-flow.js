/**
 * One-time, identity/scope/digest-bound Semantic Discovery confirmation flow.
 */

import { createHash, randomUUID } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

import { checkAccess } from "./acl-middleware.js";
import { assertMutationAllowed } from "./obsidian-mutation-policy.js";
import { createConfirmation, validateConfirmation } from "./security.js";
import { maxDistanceFor, nearestNeighbours, QUERIES_PER_PASS, VECTOR_SCAN_BATCH } from "./nearest-neighbours.js";
import { buildPriorityQueue, computeContentHash, loadLinkIndexAsync } from "./obsidian/link-index.js";
import { resolveReviewPath } from "./obsidian/safe-paths.js";
import { replaceLinkIndexEntries, resolveDiscoveryConfig } from "./obsidian/semantic-link-discoverer.js";

// Exact neighbours for all cards of a large workspace take far longer than
// anyone waits for a preview. The cards that need it most come first; the
// first pass always finishes.
const PREVIEW_BUDGET_MS = 180_000;
const YIELD_EVERY = 500;

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function configBinding(rawConfig = {}) {
  return {
    vaultPath: String(rawConfig.vaultPath || ""),
    reviewRoot: String(rawConfig.reviewRoot || ""),
    graphLinks: rawConfig.graphLinks || {},
    baseDbPath: String(rawConfig.baseDbPath || rawConfig.lanceDbBasePath || ""),
  };
}

function identityBinding(memoryCtx = {}) {
  return {
    userId: String(memoryCtx.userId || ""),
    userPrincipal: String(memoryCtx.userPrincipal || ""),
    conversationPrincipal: String(memoryCtx.conversationPrincipal || memoryCtx.chatId || ""),
    agentId: String(memoryCtx.agentId || ""),
    workspaceIdentity: String(memoryCtx.workspaceIdentity || memoryCtx.workspaceId || ""),
  };
}

function authorized(memoryCtx, row) {
  try {
    return checkAccess(memoryCtx, row).allowed === true;
  } catch {
    return false;
  }
}

/** Hash of the plan, entry by entry: as one string a large plan exceeds the longest string there is. */
async function planDigest({ sourceIds, entries, ...plan }) {
  const hash = createHash("sha256").update(canonicalJson(plan), "utf8");
  for (const [index, id] of sourceIds.entries()) {
    hash.update(canonicalJson([id, entries[id]]), "utf8");
    if (index % YIELD_EVERY === 0) await yieldToEventLoop();
  }
  return hash.digest("hex");
}

/** Content hash of every card that the requester may read. */
async function readableCards(scan, memoryCtx, { withVectors }) {
  const cards = new Map();
  for await (const batch of scan({ batchSize: VECTOR_SCAN_BATCH, withVectors })) {
    for (const row of batch) {
      if (!row.id || (withVectors && !row.vector?.length) || !authorized(memoryCtx, row)) continue;
      cards.set(row.id, computeContentHash(row));
    }
    await yieldToEventLoop();
  }
  return cards;
}

function confirmationKey(callbackData) {
  const parts = String(callbackData || "").split(":");
  if (parts.length !== 4 || parts[0] !== "semantic-discovery" || parts[1] !== "confirm") return null;
  return { nonce: parts[2], targetId: parts[3], key: `${parts[2]}:${parts[3]}` };
}

/**
 * Resolve one full UUID nonce to its exact pending callback without consuming it.
 *
 * @param {Map<string, object>} confirmationStore
 * @param {string} nonce
 * @returns {string}
 */
export function semanticConfirmationCallbackForNonce(confirmationStore, nonce) {
  if (!(confirmationStore instanceof Map)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(nonce || ""))) {
    return "";
  }
  for (const pending of confirmationStore.values()) {
    if (pending?.command === "semantic-discovery" && pending?.nonce === nonce) {
      return pending.callbackData || "";
    }
  }
  return "";
}

/**
 * Compute an ACL-filtered in-memory discovery plan and create one pending
 * confirmation. This function performs no filesystem or external mutation.
 *
 * The plan holds IDs and hashes, never texts or vectors. `deferred` counts the
 * cards that did not fit into `budgetMs`; their present entries stay.
 *
 * @param {object} options
 * @param {(options: {batchSize: number, withVectors: boolean}) => AsyncIterable<object[]>} options.scan
 *   Active cards of the agent in batches; called once per pass
 * @returns {Promise<object>}
 */
export async function prepareSemanticDiscovery({
  rawConfig = {},
  memoryCtx,
  scan,
  confirmationStore,
  expiryMinutes = 10,
  budgetMs = PREVIEW_BUDGET_MS,
  clock = Date.now,
} = {}) {
  if (!(confirmationStore instanceof Map)) throw new TypeError("Semantic Discovery confirmationStore must be a Map");
  if (typeof scan !== "function") throw new TypeError("Semantic Discovery scan must be a function");
  const binding = identityBinding(memoryCtx);
  if (!binding.userId || !binding.conversationPrincipal || !binding.agentId || !binding.workspaceIdentity) {
    return { ok: false, reason: "identity_binding_required" };
  }
  const vaultPath = String(rawConfig.vaultPath || "");
  const startedAt = clock();
  const cards = await readableCards(scan, memoryCtx, { withVectors: true });
  const index = vaultPath ? await loadLinkIndexAsync(resolveReviewPath(rawConfig, ".").vaultPath) : { entries: {} };
  const current = ({ id }) => index.entries[id]?.contentHash === cards.get(id)
    && (index.entries[id].similar ?? []).every((other) => cards.has(other));
  const byAge = buildPriorityQueue([...cards.keys()].sort().map((id) => ({ id })), index);
  const queue = [...byAge.filter((card) => !current(card)), ...byAge.filter(current)].map(({ id }) => id);

  const { threshold, maxLinksPerRecord } = resolveDiscoveryConfig(rawConfig);
  const found = new Map();
  let queries = new Map();
  let passMs = 0;
  // Each pass answers its queries and collects the vectors of the next ones; the first only collects.
  for (let next = 0; next < queue.length || queries.size; next += QUERIES_PER_PASS) {
    const passStartedAt = clock();
    if (found.size && passStartedAt - startedAt + passMs > budgetMs) break;
    const wanted = new Set(queue.slice(next, next + QUERIES_PER_PASS));
    const upcoming = new Map();
    const answers = await nearestNeighbours({
      batches: scan({ batchSize: VECTOR_SCAN_BATCH, withVectors: true }), queries,
      limit: Math.max(1, Number(maxLinksPerRecord)), maxDistance: maxDistanceFor(threshold),
      accept: (row, vector) => {
        if (!cards.has(row.id) || !authorized(memoryCtx, row)) return false;
        if (wanted.has(row.id)) upcoming.set(row.id, vector);
        return true;
      },
    });
    for (const [id, similar] of answers) found.set(id, similar);
    queries = upcoming;
    passMs = clock() - passStartedAt;
  }
  const entries = Object.create(null);
  const now = new Date().toISOString();
  for (const id of [...found.keys()].sort()) {
    entries[id] = Object.freeze({
      similar: Object.freeze(found.get(id)),
      contentHash: cards.get(id),
      firstDiscoveredAt: index.entries[id]?.firstDiscoveredAt || now,
      // The next preview goes on with the cards that waited longest.
      lastCheckedAt: now,
    });
  }
  const plan = Object.freeze({
    version: 2,
    vaultPath,
    sourceIds: Object.freeze(Object.keys(entries)),
    entries: Object.freeze(entries),
    deferred: cards.size - found.size,
  });
  const planId = randomUUID();
  const pending = createConfirmation({
    userId: binding.userId,
    chatId: binding.conversationPrincipal,
    command: "semantic-discovery",
    targetId: planId,
    expiryMinutes,
  });
  const configDigest = digest(configBinding(rawConfig));
  const exactPlanDigest = await planDigest(plan);
  const stored = Object.freeze({
    ...pending,
    binding: Object.freeze(binding),
    configDigest,
    exactPlanDigest,
    plan,
  });
  confirmationStore.set(`${pending.nonce}:${pending.targetId}`, stored);
  return {
    ok: true,
    nonce: pending.nonce,
    callbackData: pending.callbackData,
    expiresAt: pending.expiresAt,
    configDigest,
    exactPlanDigest,
    plan,
  };
}

/**
 * Redeem one exact confirmation and write the already ACL-filtered plan once.
 * A card that changed or lost a neighbour since the preview keeps its present
 * entry (`changed`); the nightly run searches for it again.
 *
 * @param {object} options
 * @returns {Promise<object>}
 */
export async function confirmSemanticDiscovery({
  callbackData,
  confirmationStore,
  memoryCtx,
  rawConfig = {},
  policy,
  scan,
  writeIndex,
} = {}) {
  if (!(confirmationStore instanceof Map)) return { ok: false, reason: "missing_confirmation_store" };
  const parsed = confirmationKey(callbackData);
  if (!parsed) return { ok: false, reason: "invalid_format" };
  const pending = confirmationStore.get(parsed.key);
  if (!pending) return { ok: false, reason: "not_found_or_expired" };
  const binding = identityBinding(memoryCtx);
  if (canonicalJson(binding) !== canonicalJson(pending.binding)) {
    return { ok: false, reason: "binding_mismatch" };
  }
  if (digest(configBinding(rawConfig)) !== pending.configDigest) {
    return { ok: false, reason: "digest_mismatch" };
  }
  if (await planDigest(pending.plan) !== pending.exactPlanDigest) {
    return { ok: false, reason: "plan_digest_mismatch" };
  }
  if (policy?.agentId !== binding.agentId || policy?.workspaceIdentity !== binding.workspaceIdentity) {
    return { ok: false, reason: "policy_scope_mismatch" };
  }
  try {
    assertMutationAllowed(policy, "semantic_index_write");
    assertMutationAllowed(policy, "vault_write");
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) };
  }
  const { plan } = pending;
  const cards = await readableCards(scan, memoryCtx, { withVectors: false });
  const isCurrent = (id) => cards.get(id) === plan.entries[id].contentHash && plan.entries[id].similar.every((other) => cards.has(other));
  const sourceIds = plan.sourceIds.filter(isCurrent);
  const entries = Object.fromEntries(sourceIds.map((id) => [id, plan.entries[id]]));
  const validation = validateConfirmation(callbackData, confirmationStore, {
    userId: binding.userId,
    chatId: binding.conversationPrincipal,
  });
  if (!validation.valid) return { ok: false, reason: validation.reason };

  const writer = typeof writeIndex === "function"
    ? writeIndex
    : (applied) => replaceLinkIndexEntries(rawConfig, applied.entries, {
      agentId: binding.agentId, workspaceId: binding.workspaceIdentity, mutationPolicy: policy,
      // Every other card that is still there. The entry of a removed one goes.
      keep: new Set(cards.keys()),
    });
  const write = await writer({ ...plan, sourceIds, entries }, { policy });
  if (write && write.written === false) {
    return {
      ok: false,
      applied: false,
      reason: write.reason || "write_failed",
      write,
    };
  }
  return {
    ok: true,
    applied: true,
    changed: plan.sourceIds.length - sourceIds.length,
    sourceIds,
    entries,
    write,
  };
}
