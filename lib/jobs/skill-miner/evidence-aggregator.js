import { hasGroupSessionHint } from "../../chat-route.js";
/**
 * lib/jobs/skill-miner/evidence-aggregator.js
 *
 * Extracts keywords from memory objects, clusters them by Jaccard keyword
 * overlap, and computes an evidence score per cluster.
 */

import { createHash } from "node:crypto";
import { checkAccess, validateOwnershipTuple } from "../../acl-middleware.js";
import { normalizeEpistemicStatus } from "../../epistemic-status.js";
import { canUseForAutomation } from "../../critical-review.js";
import { isCreatedAtBeforeCutoff } from "../../epistemic-cutoff.js";
import { isInjectedContextText, looksLikePromptInjection } from "../../neo-arch.js";
import { jaccardSimilarity } from "../../text-utils.js";

const SKILL_OWNERSHIP_SCOPES = new Set(["agent-private", "workspace", "user"]);
const EMPTY_WORKSPACE_ALIASES = Object.freeze({ paths: Object.freeze([]), aliases: Object.freeze([]) });

function partitionCandidate(bindings) {
  const workspaceIdentity = bindings?.workspaceIdentity
    || bindings?.workspaceId
    || bindings?.workspaceKey
    || "";
  return {
    scope: bindings?.scope,
    agentId: bindings?.agentId || "",
    storedBy: bindings?.storedBy || bindings?.agentId || "",
    workspaceId: workspaceIdentity,
    workspaceKey: workspaceIdentity,
    ownerUserId: bindings?.ownerUserId || "",
  };
}

/**
 * Resolve the exact canonical ownership tuple for a memory row.
 * @param {object} memory Memory row or normalized evidence item.
 * @param {object} [workspaceAliases] Trusted workspace alias snapshot.
 * @returns {{scope: string, agentId: string, workspaceIdentity: string, ownerUserId: string}|null}
 */
export function skillOwnershipTuple(memory, workspaceAliases = EMPTY_WORKSPACE_ALIASES) {
  const scope = memory?.scope || "agent-private";
  if (!SKILL_OWNERSHIP_SCOPES.has(scope)) return null;
  const candidate = memory?.workspaceIdentity && memory?.workspaceId === undefined && memory?.workspaceKey === undefined
    ? partitionCandidate(memory)
    : memory;
  const ownership = validateOwnershipTuple(candidate, workspaceAliases);
  if (!ownership.ok) return null;
  return Object.freeze({
    scope,
    agentId: ownership.bindings.agentId,
    workspaceIdentity: ownership.bindings.workspaceIdentity,
    ownerUserId: ownership.bindings.ownerUserId,
  });
}

/**
 * Compare two rows using their normalized canonical ownership tuple.
 * @param {object} left First memory row.
 * @param {object} right Second memory row or partition.
 * @param {object} [workspaceAliases] Trusted workspace alias snapshot.
 * @returns {boolean} Whether both values belong to the exact same tuple.
 */
export function sameSkillOwnershipTuple(left, right, workspaceAliases = EMPTY_WORKSPACE_ALIASES) {
  const a = skillOwnershipTuple(left, workspaceAliases);
  const b = skillOwnershipTuple(right, workspaceAliases);
  return Boolean(a && b
    && a.scope === b.scope
    && a.agentId === b.agentId
    && a.workspaceIdentity === b.workspaceIdentity
    && a.ownerUserId === b.ownerUserId);
}

/**
 * Build one authorized skill-miner partition for a canonical request context.
 * @param {object} bindings Requested canonical ownership bindings.
 * @param {object} requestContext Canonical authenticated memory context.
 * @returns {object} Normalized partition with a stable key.
 */
export function buildSkillMiningPartition(bindings, requestContext) {
  const candidate = partitionCandidate(bindings);
  if (!SKILL_OWNERSHIP_SCOPES.has(candidate.scope)) {
    throw new Error("invalid skill-miner ACL partition scope");
  }
  const workspaceAliases = requestContext?.workspaceAliases || EMPTY_WORKSPACE_ALIASES;
  const normalized = skillOwnershipTuple(candidate, workspaceAliases);
  if (!normalized || !checkAccess(requestContext, candidate).allowed) {
    throw new Error("invalid skill-miner ACL partition binding");
  }
  const key = createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 20);
  return Object.freeze({ ...normalized, key });
}

/**
 * Check whether one row belongs to an authorized skill-miner partition.
 * @param {object} memory Memory row.
 * @param {object} requestContext Canonical authenticated memory context.
 * @param {object} partition Normalized partition.
 * @returns {boolean} Whether ACL and exact tuple checks both pass.
 */
export function isSkillMemoryInPartition(memory, requestContext, partition) {
  if (!requestContext || !partition) return false;
  const aliases = requestContext.workspaceAliases || EMPTY_WORKSPACE_ALIASES;
  return checkAccess(requestContext, memory).allowed
    && sameSkillOwnershipTuple(memory, partitionCandidate(partition), aliases);
}

function rawEpistemicStatus(row) {
  return row?.epistemicStatus == null ? "" : String(row.epistemicStatus);
}

function isLegacyEmptyStatus(raw) {
  return raw === "";
}

/**
 * Whether a LanceDB memory is sufficiently reviewed to earn the trust bonus.
 * @param {object} row memory or normalized evidence row
 * @returns {boolean}
 */
export function isTrustedSkillEvidence(row) {
  return ["corroborated", "trusted"].includes(
    normalizeEpistemicStatus(row?.epistemicStatus),
  );
}

/**
 * Whether a row may enter skill-proposal clustering.
 * Uses the raw stored status so legacy "" is not collapsed to untrusted.
 * @param {object} row
 * @param {{cutoff?: number, legacyOpen?: boolean}} [opts]
 * @returns {boolean}
 */
export function isAdmissibleSkillEvidence(row, opts = {}) {
  if (!canUseForAutomation(row)) return false;
  const raw = rawEpistemicStatus(row);
  if (raw === "untrusted" || raw === "disputed" || raw === "invalidated") return false;
  if (raw === "observed" || raw === "corroborated" || raw === "trusted") return true;
  if (!isLegacyEmptyStatus(raw)) return false;
  if (opts.legacyOpen !== true) return false;
  const role = String(row?.sourceMessageRole || "");
  if (role !== "user" && role !== "") return false;
  return isCreatedAtBeforeCutoff(row?.createdAt, opts.cutoff);
}

const GRADE_RANK = Object.freeze({
  "unreviewed-legacy-norole": 0,
  "unreviewed-legacy": 1,
  observed: 2,
  corroborated: 3,
  trusted: 4,
});

const AUTO_APPLY_ALLOWED_GRADES = new Set(["corroborated", "trusted"]);
const DIRECT_REPEATED_MIN_MEMORIES = 2;
const GROUP_EVIDENCE_ORIGINS = new Set(["group", "group_chat", "supergroup", "channel", "public"]);
const NON_DIRECT_USER_ORIGINS = new Set([
  "cron", "internal", "dream", "tool", "system", "assistant",
  "inter_session", "subagent", "helper",
]);

function rowOriginTokens(row) {
  const tokens = [];
  const msgId = row?.sourceMessageId == null ? "" : String(row.sourceMessageId).trim();
  if (msgId) tokens.push(`msg:${msgId}`);
  const turnId = row?.sourceTurnId == null ? "" : String(row.sourceTurnId).trim();
  if (turnId) tokens.push(`turn:${turnId}`);
  const chunkGroup = row?.chunkGroupId == null ? "" : String(row.chunkGroupId).trim();
  if (chunkGroup) tokens.push(`chunk:${chunkGroup}`);
  if (tokens.length === 0) {
    const rowId = row?.id == null ? "" : String(row.id).trim();
    if (rowId) tokens.push(`id:${rowId}`);
  }
  return tokens;
}

/**
 * Group memory rows by independent message origin (`sourceMessageId`,
 * `sourceTurnId`, `chunkGroupId`, falling back to `row.id` only when no
 * message/turn/chunk provenance is present). Rows without any verifiable
 * identifier are excluded from independent origin counts (R-NEU-3).
 *
 * @param {object[]} memories
 * @returns {{count: number, keys: string[], groups: object[][]}}
 */
export function collectIndependentEvidenceOrigins(memories = []) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return { count: 0, keys: [], groups: [] };
  }
  const identified = [];
  for (const row of memories) {
    const tokens = rowOriginTokens(row);
    if (tokens.length === 0) continue;
    identified.push({ row, tokens });
  }
  if (identified.length === 0) {
    return { count: 0, keys: [], groups: [] };
  }
  const n = identified.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (i, j) => {
    const ri = find(i);
    const rj = find(j);
    if (ri !== rj) parent[ri] = rj;
  };
  const firstByToken = new Map();
  for (let i = 0; i < n; i++) {
    for (const token of identified[i].tokens) {
      const prev = firstByToken.get(token);
      if (prev === undefined) firstByToken.set(token, i);
      else union(prev, i);
    }
  }
  const byRoot = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    let bucket = byRoot.get(root);
    if (!bucket) {
      bucket = { rows: [], tokens: new Set() };
      byRoot.set(root, bucket);
    }
    bucket.rows.push(identified[i].row);
    for (const token of identified[i].tokens) bucket.tokens.add(token);
  }
  const tokenRank = (token) => (token.startsWith("msg:") ? 0 : token.startsWith("turn:") ? 1 : token.startsWith("chunk:") ? 2 : 3);
  const keys = [];
  const groups = [];
  for (const bucket of byRoot.values()) {
    const sortedTokens = [...bucket.tokens].sort((a, b) => tokenRank(a) - tokenRank(b) || a.localeCompare(b));
    keys.push(sortedTokens[0]);
    groups.push(bucket.rows);
  }
  keys.sort();
  return { count: groups.length, keys, groups };
}

const NON_DIRECT_SESSION_SEGMENTS = new Set([
  "cron", "subagent", "hook", "acp", "heartbeat", "internal",
]);

function rowSessionKeys(row) {
  const keys = [];
  for (const candidate of [row?.sourceSessionKey, row?.sessionKey]) {
    const normalized = String(candidate || "").trim().toLowerCase();
    if (normalized) keys.push(normalized);
  }
  return keys;
}

function isGroupOrChannelMemory(row) {
  const origin = String(row?.origin || "").trim().toLowerCase();
  if (GROUP_EVIDENCE_ORIGINS.has(origin) || origin.includes("group")) return true;
  if (String(row?.groupTitle || "").trim()) return true;
  return rowSessionKeys(row).some(hasGroupSessionHint);
}

function isNonDirectSessionMemory(row) {
  return rowSessionKeys(row).some((sessionKey) => (
    sessionKey.split(":").some((segment) => NON_DIRECT_SESSION_SEGMENTS.has(segment))
  ));
}

function isDirectObservedEvidenceRow(row) {
  if (rawEpistemicStatus(row) !== "observed") return false;
  const explicitOrigin = (row?.rawOrigin !== undefined ? String(row.rawOrigin) : String(row?.origin || ""))
    .trim()
    .toLowerCase();
  if (explicitOrigin !== "dm") return false;
  const explicitRole = String(row?.sourceMessageRole || "").trim().toLowerCase();
  if (explicitRole !== "user") return false;
  if (row?.contradictory === true) return false;
  const text = String(row?.text || "");
  if (isInjectedContextText(text) || looksLikePromptInjection(text)) return false;
  return true;
}

/**
 * Whether a single memory row satisfies the individual authority checks for
 * unattended auto-apply under the given policy.
 *
 * @param {object} row
 * @param {{policy?: "reviewed"|"direct-repeated"}} [opts]
 * @returns {boolean}
 */
export function isAutoApplyEligibleEvidenceRow(row, opts = {}) {
  if (!row || typeof row !== "object") return false;
  if (isGroupOrChannelMemory(row)) return false;
  const origin = String(row?.origin || "").trim().toLowerCase();
  if (NON_DIRECT_USER_ORIGINS.has(origin) || isNonDirectSessionMemory(row)) return false;
  const role = String(row?.sourceMessageRole || "").trim().toLowerCase();
  if (role && role !== "user") return false;
  if (isTrustedSkillEvidence(row)) return true;
  if (opts?.policy !== "direct-repeated") return false;
  return isDirectObservedEvidenceRow(row);
}

/**
 * Assess whether a proposal's supporting memories satisfy the unattended
 * auto-apply authority bar.
 *
 * Default policy `"reviewed"` requires non-empty corroborated/trusted direct
 * user evidence (never group/channel, non-direct, observed, or legacy rows).
 * Explicit opt-in policy `"direct-repeated"` additionally accepts at least two
 * independent, non-contradictory, untainted direct 1:1 DM user `observed`
 * memories (still rejecting group/channel, non-DM, non-user, legacy, or
 * prompt-injection-like rows).
 *
 * @param {object[]} memories
 * @param {{policy?: "reviewed"|"direct-repeated"}} [opts]
 * @returns {{eligible: boolean, reason: string}}
 */
export function assessAutoApplyEvidenceEligibility(memories = [], opts = {}) {
  if (!Array.isArray(memories) || memories.length === 0) {
    return { eligible: false, reason: "missing_evidence" };
  }
  const policy = opts?.policy === "direct-repeated" ? "direct-repeated" : "reviewed";
  let allReviewed = true;
  for (const row of memories) {
    if (!isTrustedSkillEvidence(row)) {
      allReviewed = false;
      if (policy !== "direct-repeated") {
        return { eligible: false, reason: "unreviewed_evidence" };
      }
      const raw = rawEpistemicStatus(row);
      if (raw !== "observed") {
        return { eligible: false, reason: "unreviewed_evidence" };
      }
    }
    if (isGroupOrChannelMemory(row)) {
      return { eligible: false, reason: "group_evidence" };
    }
    const origin = String(row?.origin || "").trim().toLowerCase();
    if (NON_DIRECT_USER_ORIGINS.has(origin) || isNonDirectSessionMemory(row)) {
      return { eligible: false, reason: "non_direct_user_evidence" };
    }
    const role = String(row?.sourceMessageRole || "").trim().toLowerCase();
    if (role && role !== "user") {
      return { eligible: false, reason: "non_direct_user_evidence" };
    }
  }
  if (allReviewed) {
    return { eligible: true, reason: "trusted_direct_evidence" };
  }
  // Opt-in direct-repeated policy: strict defense-in-depth checks for observed rows.
  for (const row of memories) {
    const explicitOrigin = (row?.rawOrigin !== undefined ? String(row.rawOrigin) : String(row?.origin || ""))
      .trim()
      .toLowerCase();
    if (explicitOrigin !== "dm") {
      return { eligible: false, reason: "non_direct_user_evidence" };
    }
    const explicitRole = String(row?.sourceMessageRole || "").trim().toLowerCase();
    if (explicitRole !== "user") {
      return { eligible: false, reason: "non_direct_user_evidence" };
    }
    if (row?.contradictory === true) {
      return { eligible: false, reason: "contradictory_evidence" };
    }
    const text = String(row?.text || "");
    if (isInjectedContextText(text) || looksLikePromptInjection(text)) {
      return { eligible: false, reason: "injected_or_untrusted_text" };
    }
  }
  const origins = collectIndependentEvidenceOrigins(memories);
  if (origins.count < DIRECT_REPEATED_MIN_MEMORIES) {
    return { eligible: false, reason: "insufficient_repeated_evidence" };
  }
  return { eligible: true, reason: "repeated_direct_user_evidence" };
}

/**
 * Verify that a persisted skill proposal carries the metadata required for
 * unattended auto-apply through the OpenClaw Skill Workshop.
 *
 * @param {object} proposal
 * @param {{policy?: "reviewed"|"direct-repeated"}} [opts]
 * @returns {boolean}
 */
export function isAutoApplyAuthorizedProposal(proposal, opts = {}) {
  const evidence = proposal?.evidence;
  if (!evidence || typeof evidence !== "object") return false;
  if (!Array.isArray(evidence.memoryIds) || evidence.memoryIds.length === 0) return false;
  if (evidence.autoApplyEligible !== true) return false;
  const grade = String(evidence.grade || "");
  if (AUTO_APPLY_ALLOWED_GRADES.has(grade)) return true;
  const distinctMemoryIds = new Set(
    evidence.memoryIds.map((id) => String(id ?? "").trim()).filter(Boolean),
  );
  if (
    opts?.policy === "direct-repeated"
    && grade === "observed"
    && evidence.autoApplyEligibilityReason === "repeated_direct_user_evidence"
    && distinctMemoryIds.size >= DIRECT_REPEATED_MIN_MEMORIES
  ) {
    if (Array.isArray(evidence.independentOrigins)) {
      const distinctOrigins = new Set(
        evidence.independentOrigins.map((origin) => String(origin ?? "").trim()).filter(Boolean),
      );
      if (distinctOrigins.size < DIRECT_REPEATED_MIN_MEMORIES) return false;
    }
    if (
      evidence.independentOriginCount !== undefined
      && (!Number.isInteger(evidence.independentOriginCount) || evidence.independentOriginCount < DIRECT_REPEATED_MIN_MEMORIES)
    ) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Weakest evidence grade in a cluster.
 * @param {object[]} memories
 * @returns {string}
 */
export function skillEvidenceGrade(memories = []) {
  let weakest = "trusted";
  let weakestRank = GRADE_RANK.trusted;
  for (const row of memories) {
    const raw = rawEpistemicStatus(row);
    let grade;
    if (isLegacyEmptyStatus(raw)) {
      grade = String(row?.sourceMessageRole || "") === ""
        ? "unreviewed-legacy-norole"
        : "unreviewed-legacy";
    } else if (raw === "observed") grade = "observed";
    else if (raw === "corroborated") grade = "corroborated";
    else if (raw === "trusted") grade = "trusted";
    else continue;
    const rank = GRADE_RANK[grade];
    if (rank < weakestRank) {
      weakest = grade;
      weakestRank = rank;
    }
  }
  return weakest;
}

/**
 * Evidence score of a group: every independent message origin counts once, so
 * the chunks of one long message never look like repeated evidence.
 * @param {object[]} memories
 * @returns {number}
 */
export function skillEvidenceScore(memories) {
  let score = 0;
  const { groups: originGroups } = collectIndependentEvidenceOrigins(memories);
  const scoreUnits = originGroups.length > 0 ? originGroups : memories.map((m) => [m]);
  for (const unitRows of scoreUnits) {
    score += 1; // +1 per independent message origin
    if (unitRows.some((m) => isTrustedSkillEvidence(m))) {
      score += 2;
    }
    if (unitRows.some((m) => ["workspace_rule", "user_preference"].includes(m.category))) {
      score += 1;
    }
    if (unitRows.some((m) => (m.retrievalCount || 0) >= 3)) {
      score += 1;
    }
    if (unitRows.every((m) => m.contradictory === true)) {
      score -= 1;
    }
  }
  return score;
}

function extractKeywords(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\wäöüß\s]/g, " ")
    .split(/\s+/)
    .filter(w => w.length >= 4);
}

/**
 * Aggregate memories into evidence groups based on keyword overlap.
 *
 * @param {Array<{id, text, category, origin, epistemicStatus, retrievalCount, contradictory}>} memories
 * @param {{trustedOnly?: boolean, workspaceAliases?: object, requestContext?: object, aclPartition?: object}} [options]
 * @returns {Array<{memories, keywords, score, topics, ownership}>}
 */
export function aggregateEvidence(memories, options = {}) {
  if (!memories || memories.length === 0) return [];

  const workspaceAliases = options.workspaceAliases || EMPTY_WORKSPACE_ALIASES;
  const trustedOnly = options.trustedOnly === true;
  const authorized = (memory) => !options.requestContext
    ? true
    : Boolean(options.aclPartition && isSkillMemoryInPartition(memory, options.requestContext, options.aclPartition));

  // 1. Build keyword sets for each memory
  const items = memories.map(m => ({
    memory: m,
    keywords: extractKeywords(m.text),
    ownership: skillOwnershipTuple(m, workspaceAliases),
  })).filter(item => item.keywords.length > 0
    && item.ownership
    && authorized(item.memory)
    && (!trustedOnly || isTrustedSkillEvidence(item.memory)));

  // 2. Cluster by connected components where keyword Jaccard overlap >= 0.4
  const n = items.length;
  const parent = Array.from({ length: n }, (_, i) => i);

  function find(i) {
    if (parent[i] !== i) parent[i] = find(parent[i]);
    return parent[i];
  }

  function union(i, j) {
    const ri = find(i);
    const rj = find(j);
    if (ri !== rj) parent[ri] = rj;
  }

  // 7.18.2: The former all-pairs loop built two Sets and re-validated both
  // ownership tuples for every pair — 121 s of blocked gateway for 2496
  // memories on 01.10.2026. Same result, cheaper path:
  // - ownership is compared by its precomputed tuple (what
  //   sameSkillOwnershipTuple computes per call), so only rows of one owner
  //   are ever paired;
  // - a pair without a shared keyword has Jaccard 0, so candidates come from
  //   an inverted keyword index;
  // - the Jaccard keeps its exact shape: keyword multiplicity of the lower
  //   index row over the distinct keywords of both rows.
  const profiles = items.map((item) => {
    const counts = new Map();
    for (const keyword of item.keywords) counts.set(keyword, (counts.get(keyword) || 0) + 1);
    const o = item.ownership;
    return { counts, ownerKey: `${o.scope}\u0000${o.agentId}\u0000${o.workspaceIdentity}\u0000${o.ownerUserId}` };
  });
  const postings = new Map();
  for (let i = 0; i < n; i++) {
    for (const keyword of profiles[i].counts.keys()) {
      const key = `${profiles[i].ownerKey}\u0000${keyword}`;
      const list = postings.get(key);
      if (list) list.push(i);
      else postings.set(key, [i]);
    }
  }
  // Per row i, accumulate over its keywords' postings: the summed multiplicity
  // of i's shared keywords and the number of distinct shared keywords for
  // every later row j of the same owner. Typed arrays, reset via touched list.
  const intersection = new Float64Array(n);
  const sharedDistinct = new Int32Array(n);
  const touched = [];
  for (let i = 0; i < n; i++) {
    const a = profiles[i];
    for (const [keyword, count] of a.counts) {
      const list = postings.get(`${a.ownerKey}\u0000${keyword}`);
      // Postings are ascending; start after i.
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (list[mid] <= i) lo = mid + 1;
        else hi = mid;
      }
      for (let p = lo; p < list.length; p++) {
        const j = list[p];
        if (sharedDistinct[j] === 0) touched.push(j);
        intersection[j] += count;
        sharedDistinct[j] += 1;
      }
    }
    for (const j of touched) {
      const unionSize = a.counts.size + profiles[j].counts.size - sharedDistinct[j];
      if (intersection[j] / unionSize >= 0.4) union(i, j);
      intersection[j] = 0;
      sharedDistinct[j] = 0;
    }
    touched.length = 0;
  }

  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(items[i]);
  }

  // 3. Compute scores and build result
  const results = [];
  for (const groupItems of groups.values()) {
    const groupMemories = groupItems.map(g => g.memory);

    // Aggregate keywords by frequency
    const freq = new Map();
    for (const gi of groupItems) {
      for (const kw of gi.keywords) {
        freq.set(kw, (freq.get(kw) || 0) + 1);
      }
    }
    const sortedKeywords = Array.from(freq.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([kw]) => kw);

    const score = skillEvidenceScore(groupMemories);
    if (score < 1) continue;

    results.push({
      memories: groupMemories,
      keywords: sortedKeywords,
      score,
      topics: sortedKeywords.slice(0, 5),
      ownership: skillOwnershipTuple(groupMemories[0], workspaceAliases),
    });
  }

  return results;
}
