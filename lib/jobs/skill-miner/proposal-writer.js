/**
 * lib/jobs/skill-miner/proposal-writer.js
 *
 * Read/write skill-proposals.jsonl, deduplicate by skillName, track rejections.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { writeFileAtomicSync } from "../../atomic-file.js";
import { readJsonl } from "../../jsonl-utils.js";
import { withRegistryLock } from "../../registry-lock.js";
import { sameSkillOwnershipTuple } from "./evidence-aggregator.js";
import { resolveInside } from "../../sql-safety.js";
import { describeError } from "../../log-redact.js";

const PROPOSALS_FILE = "skill-proposals.jsonl";
const REJECTED_FILE = "skill-rejected.jsonl";
const PROPOSALS_LOCK_FILE = "skill-proposals.lock";

function readJsonlStrict(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const items = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw Object.assign(new Error("Corrupt JSONL ledger line"), { code: "ECORRUPT" });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw Object.assign(new Error("Invalid JSONL ledger entry"), { code: "ECORRUPT" });
    }
    items.push(parsed);
  }
  return items;
}

function ledgerPath(workspaceDir, ...parts) {
  const base = resolve(workspaceDir);
  let anchor = base;
  while (!existsSync(anchor)) anchor = dirname(anchor);
  return resolveInside(anchor, relative(anchor, base), ...parts);
}

function proposalsPath(workspaceDir) {
  return ledgerPath(workspaceDir, ".adaptive-learning", PROPOSALS_FILE);
}

function rejectedPath(workspaceDir) {
  return ledgerPath(workspaceDir, ".adaptive-learning", REJECTED_FILE);
}

function withProposalsLock(workspaceDir, fn) {
  const dir = ledgerPath(workspaceDir, ".adaptive-learning");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return withRegistryLock(ledgerPath(workspaceDir, ".adaptive-learning", PROPOSALS_LOCK_FILE), fn);
}

/**
 * Read the local skill version history.
 * @param {string} workspaceDir
 * @returns {object[]}
 */
export function readProposals(workspaceDir) {
  return readJsonl(proposalsPath(workspaceDir));
}

/**
 * Whether a proposal belongs to this agent. Agents sharing a workspace share its ledger; rows from
 * versions that stored no agent stay visible to all of them.
 * @param {{agentId?: string}} proposal
 * @param {string} [agentId] Without it every proposal matches.
 * @returns {boolean}
 */
export function isProposalOfAgent(proposal, agentId = "") {
  return !agentId || !proposal.agentId || proposal.agentId === agentId;
}

/**
 * Read the ledgers of all partitions of one agent as one list. An agent-private and a workspace
 * partition keep separate files; every overview has to see both.
 * @param {string|string[]} ledgerDirs Ledger directories, first one wins for a repeated id.
 * @param {{agentId?: string, logger?: object}} [opts] `agentId`: leave out proposals of other agents that share the workspace.
 * @returns {object[]} Proposals, each with the `ledgerDir` it is stored in.
 */
export function readProposalLedgers(ledgerDirs, { agentId = "", logger = null } = {}) {
  const proposals = new Map();
  for (const ledgerDir of new Set([ledgerDirs].flat().filter((dir) => typeof dir === "string" && dir))) {
    let rows = [];
    try {
      rows = readProposals(ledgerDir);
    } catch (error) {
      // One unreadable ledger must not hide the others.
      logger?.warn?.(`skill-proposals: ledger unreadable (${describeError(error)})`);
    }
    for (const row of rows) {
      if (!row || typeof row !== "object" || typeof row.id !== "string" || proposals.has(row.id)) continue;
      if (!isProposalOfAgent(row, agentId)) continue;
      proposals.set(row.id, { ...row, ledgerDir });
    }
  }
  return [...proposals.values()];
}

/**
 * Check existing names and explicit rejections.
 * @param {string} workspaceDir
 * @param {string} skillName
 * @returns {boolean}
 */
export function isSkillNameBlocked(workspaceDir, skillName) {
  const proposals = readJsonlStrict(proposalsPath(workspaceDir));
  if (proposals.some(p => p.skillName === skillName)) return true;
  const rejected = readJsonlStrict(rejectedPath(workspaceDir));
  if (rejected.some(r => r.skillName === skillName)) return true;
  return false;
}

function sameOwner(a, b) {
  const legacyPrivate = !a.aclBindings && (!b.aclBindings || (b.aclBindings.scope === "agent-private" && b.aclBindings.agentId === a.agentId));
  return a.agentId === b.agentId && (legacyPrivate
    || (a.aclBindings && b.aclBindings && sameSkillOwnershipTuple(a.aclBindings, b.aclBindings)));
}

function validUpdate(proposals, proposal) {
  const base = proposals.find(p => p.id === proposal.updateOf);
  return base?.status === "active" && base.skillName === proposal.skillName && sameOwner(base, proposal)
    && proposal.openClawWorkshop?.operation === "update"
    && /^[a-f0-9]{64}$/i.test(proposal.openClawWorkshop.baseContentHash || "")
    && !proposals.some(p => p.skillName === proposal.skillName && ["pending_review", "activation_partial"].includes(p.status));
}

/**
 * Persist a new skill or a version-bound extension.
 * @param {string} workspaceDir
 * @param {object} proposal
 * @returns {object}
 */
export function writeProposal(workspaceDir, proposal) {
  return withProposalsLock(workspaceDir, () => {
    const existing = readJsonlStrict(proposalsPath(workspaceDir));
    const rejected = readJsonlStrict(rejectedPath(workspaceDir));
    if (proposal.updateOf
      ? (!validUpdate(existing, proposal) || rejected.some(r => r.skillName === proposal.skillName))
      : (existing.some(p => p.skillName === proposal.skillName) || rejected.some(r => r.skillName === proposal.skillName))) {
      return { written: false, reason: "already_exists_or_rejected" };
    }

    const path = proposalsPath(workspaceDir);
    if (proposal.updateOf) {
      const base = existing.find(p => p.id === proposal.updateOf);
      proposal.extensionInstructions = proposal.instructions;
      proposal.instructions = `${base.instructions || ""}\n\n${proposal.instructions}`;
    }
    persistProposals(workspaceDir, [...existing, proposal]);
    return { written: true, path };
  });
}

function persistProposals(workspaceDir, proposals) {
  const dir = ledgerPath(workspaceDir, ".adaptive-learning");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const ppath = proposalsPath(workspaceDir);
  const lines = proposals.length > 0 ? proposals.map((p) => JSON.stringify(p)).join("\n") + "\n" : "";
  writeFileAtomicSync(ppath, lines);
}

function persistRejected(workspaceDir, rejected) {
  const dir = ledgerPath(workspaceDir, ".adaptive-learning");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const rpath = rejectedPath(workspaceDir);
  const lines = rejected.length > 0 ? rejected.map((r) => JSON.stringify(r)).join("\n") + "\n" : "";
  writeFileAtomicSync(rpath, lines);
}

function supersedeBase(proposals, target) {
  if (!target.updateOf || target.status !== "active") return;
  const base = proposals.find(p => p.id === target.updateOf);
  if (!base || base.skillName !== target.skillName || !sameOwner(base, target)
    || (base.status !== "active" && base.supersededBy !== target.id)) {
    throw new Error("Cannot supersede a mismatched skill version");
  }
  base.status = "superseded";
  base.supersededBy = target.id;
  base.updatedAt = new Date().toISOString();
}

/**
 * Change a proposal status while retaining version history.
 * @param {string} workspaceDir
 * @param {string} id
 * @param {string} status
 * @returns {object}
 */
export function markProposalStatus(workspaceDir, id, status) {
  return withProposalsLock(workspaceDir, () => {
    const proposals = readJsonlStrict(proposalsPath(workspaceDir));
    const target = proposals.find(p => p.id === id);
    if (!target) return { ok: false, reason: "not_found" };

    if (target.status === status) {
      return { ok: true, idempotent: true, skillName: target.skillName, status };
    }

    // Declining an extension keeps its name usable. Withdrawing a skill in use blocks it.
    if (status === "rejected" && (!target.updateOf || target.status !== "pending_review")) {
      const rejected = readJsonlStrict(rejectedPath(workspaceDir));
      rejected.push({ skillName: target.skillName, rejectedAt: new Date().toISOString() });
      persistRejected(workspaceDir, rejected);
    }

    target.status = status;
    target.updatedAt = new Date().toISOString();
    supersedeBase(proposals, target);
    persistProposals(workspaceDir, proposals);

    return { ok: true, skillName: target.skillName, status };
  });
}

/**
 * Patch one proposal in place and rewrite the JSONL.
 * @param {string} workspaceDir
 * @param {string} id
 * @param {object} patch
 * @returns {{ok: boolean, proposal?: object, reason?: string}}
 */
export function patchProposal(workspaceDir, id, patch) {
  return withProposalsLock(workspaceDir, () => {
    const proposals = readJsonlStrict(proposalsPath(workspaceDir));
    const target = proposals.find((p) => p.id === id);
    if (!target) return { ok: false, reason: "not_found" };
    Object.assign(target, patch, { updatedAt: new Date().toISOString() });
    supersedeBase(proposals, target);
    persistProposals(workspaceDir, proposals);
    return { ok: true, proposal: target };
  });
}

export function getPendingProposals(workspaceDir) {
  return readProposals(workspaceDir).filter(p => p.status === "pending_review");
}

const PRESENTED_FILE = "skill-proposals-presented.jsonl";

function presentedPath(workspaceDir) {
  return ledgerPath(workspaceDir, ".adaptive-learning", PRESENTED_FILE);
}

/**
 * Record which review proposals have been shown.
 * @param {string} workspaceDir
 * @param {string[]} proposalIds
 * @returns {void}
 */
export function recordPresentation(workspaceDir, proposalIds) {
  withProposalsLock(workspaceDir, () => {
    const ppath = presentedPath(workspaceDir);
    const entries = readJsonlStrict(ppath);
    entries.push({ presentedAt: new Date().toISOString(), proposalIds });
    const lines = entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    writeFileAtomicSync(ppath, lines);
  });
}

/**
 * How long ago proposals were last shown.
 * @param {string} workspaceDir
 * @param {string[]|null} [proposalIds] Only presentations that named one of these (another agent's reminder in a shared ledger does not count).
 * @returns {number} Milliseconds, `Infinity` when never.
 */
export function lastPresentationAgeMs(workspaceDir, proposalIds = null) {
  const wanted = proposalIds && new Set(proposalIds);
  const entries = readJsonl(presentedPath(workspaceDir))
    .filter((entry) => !wanted || entry?.proposalIds?.some?.((id) => wanted.has(id)));
  if (entries.length === 0) return Infinity;
  const last = entries[entries.length - 1];
  const lastAt = last?.presentedAt ? new Date(last.presentedAt).getTime() : 0;
  return Date.now() - lastAt;
}
