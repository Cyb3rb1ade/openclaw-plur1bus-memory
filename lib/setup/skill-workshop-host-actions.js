/**
 * lib/setup/skill-workshop-host-actions.js
 *
 * 7.27.0: the write actions of the optional Skill Workshop sync, all admin-only:
 * restore an archived skill and approve the pending extension in one step, and
 * apply or discard a draft that OpenClaw (not the Skill Miner) put in the queue.
 *
 * Every function here checks again, at the moment of the click, what the
 * dialog showed earlier: the sidecar is a display cache, never a proof. Host
 * calls of one agent run inside the sync's queue, so a refresh cannot
 * interleave with them, and each host change id is remembered as ours.
 */

import { createHash } from "node:crypto";
import { readProposals } from "../jobs/skill-miner/proposal-writer.js";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function auditSafely(deps, entry) {
  if (typeof deps.audit !== "function") return;
  try {
    deps.audit({ at: new Date().toISOString(), ...entry });
  } catch (error) {
    deps.logger?.warn?.(`skill-workshop-host-actions: audit of ${entry.op} failed (${String(error?.message || error).slice(0, 120)})`);
  }
}

function syncReady(deps) {
  return deps.sync?.enabled === true && typeof deps.skillWorkshop?.workshopState === "function";
}

/** Refresh inside the held queue; a failure only lowers what the later checks may trust. */
async function refreshHeld(deps, agentId, reason) {
  try {
    return await deps.sync.refresh(agentId, { force: true, held: true, reason, timeoutMs: deps.timeoutMs });
  } catch (error) {
    deps.logger?.warn?.(`skill-workshop-host-actions: refresh after ${reason} failed (${String(error?.message || error).slice(0, 120)})`);
    return { ok: false };
  }
}

function changeIdsOf(response) {
  const rows = Array.isArray(response?.changes) ? response.changes : response?.changeId ? [{ id: response.changeId }] : [];
  return rows.map((change) => change?.id).filter((id) => typeof id === "string" && id);
}

/**
 * Restore the newest archive version of a skill and approve the pending extension for it.
 * Order: checks that change nothing (proposal, archive state, base hash of the archive version),
 * a fresh liveness check right before the restore (the host's restore would replace a live skill),
 * the restore, then the normal activation. If the activation fails the skill stays restored and the
 * proposal stays pending (`workshop_restored_not_applied`); nothing is archived again.
 * @param {string} ledgerDir Ledger directory of the agent.
 * @param {string} id Proposal id.
 * @param {{agentId: string, skillWorkshop: object, sync: object, activate: (ledgerDir: string, id: string) => Promise<object>, audit?: Function, logger?: object, timeoutMs?: number}} deps
 * @returns {Promise<{ok: boolean, reason?: string, restored?: boolean, activation?: object, versionId?: string}>}
 */
export async function restoreAndApproveSkillProposal(ledgerDir, id, deps) {
  if (!syncReady(deps)) return { ok: false, reason: "sync_off" };
  const { agentId, skillWorkshop } = deps;
  return deps.sync.runExclusive(agentId, async () => {
    const proposal = readProposals(ledgerDir).find((entry) => entry.id === id);
    if (!proposal) return { ok: false, reason: "not_found" };
    if (proposal.status !== "pending_review") return { ok: false, reason: "not_pending" };
    const binding = proposal.openClawWorkshop;
    if (typeof binding?.proposalId !== "string" || !binding.proposalId) return { ok: false, reason: "unbound" };
    if (binding.operation !== "update" && !proposal.updateOf) return { ok: false, reason: "target_not_archived" };
    const skillName = proposal.skillName;

    const first = await skillWorkshop.workshopState({ agentId, timeoutMs: deps.timeoutMs });
    if (first.live.some((entry) => entry.name === skillName)) return { ok: false, reason: "target_not_archived" };
    const archived = first.archived.find((entry) => entry.name === skillName);
    if (!archived || archived.versions.length === 0) return { ok: false, reason: "target_not_archived" };
    // The newest version, chosen here and nowhere else; the dialog cannot name one.
    const versionId = archived.versions[0].id;

    const content = await skillWorkshop.readVersionContent({ agentId, name: skillName, versionId, timeoutMs: deps.timeoutMs });
    if (typeof binding.baseContentHash !== "string" || sha256(content) !== binding.baseContentHash) {
      return { ok: false, reason: "workshop_base_changed" };
    }

    // Fresh liveness check, no sidecar and no snapshot: restoring over a skill that came back is a loss.
    const second = await skillWorkshop.workshopState({ agentId, timeoutMs: deps.timeoutMs });
    if (second.live.some((entry) => entry.name === skillName) || !second.archived.some((entry) => entry.name === skillName)) {
      return { ok: false, reason: "target_not_archived" };
    }

    const restored = await skillWorkshop.restoreSkill({ agentId, name: skillName, versionId });
    deps.sync.ownAction(agentId, { op: "restore", changeIds: [restored.changeId] });
    auditSafely(deps, { op: "skill.restore", agentId, proposalId: id, skillName, versionId, changeId: restored.changeId });

    let activation;
    try {
      activation = await deps.activate(ledgerDir, id);
    } catch (error) {
      deps.logger?.warn?.(`skill-workshop-host-actions: approval after restore of ${skillName} failed (${String(error?.message || error).slice(0, 120)})`);
      activation = { ok: false, reason: "workshop_apply_failed" };
    }
    await refreshHeld(deps, agentId, "restore-approve");
    if (activation?.ok !== true) {
      return { ok: false, reason: "workshop_restored_not_applied", restored: true, versionId, activation };
    }
    return { ok: true, restored: true, versionId, activation };
  });
}

/**
 * Checks shared by applying and discarding a foreign draft. Runs inside the queue.
 * @returns {Promise<{ok: false, reason: string}|{ok: true, draft: object, stale: boolean}>}
 */
async function checkForeignDraft(ledgerDir, deps, { draftId, rev }) {
  const { agentId, skillWorkshop } = deps;
  const refreshed = await refreshHeld(deps, agentId, "foreign-draft");
  const state = deps.sync.read(agentId);
  const draft = state?.drafts.find((entry) => entry.id === draftId);
  if (!draft) return { ok: false, reason: "draft_not_found" };
  let bound = draft.kind === "plur1bus";
  try {
    bound = bound || readProposals(ledgerDir).some((proposal) => proposal?.openClawWorkshop?.proposalId === draftId);
  } catch {
    bound = true; // an unreadable ledger fails closed
  }
  if (bound) return { ok: false, reason: "draft_bound" };
  if (typeof rev !== "string" || !/^[a-f0-9]{64}$/.test(rev)) return { ok: false, reason: "draft_changed" };
  let content;
  try {
    content = await skillWorkshop.readDraftContent({ agentId, name: draft.skillName, draftId, timeoutMs: deps.timeoutMs });
  } catch (error) {
    // Only the host's own "No draft ..." answer means the draft is gone; timeouts, missing scopes and
    // an unreachable host must reach the surface under their own code.
    if (!error?.code && /^No draft\b/i.test(String(error?.message || ""))) return { ok: false, reason: "draft_not_found" };
    deps.logger?.warn?.(`skill-workshop-host-actions: reading draft ${draftId} failed (${String(error?.message || error).replace(/[\r\n]+/g, " ").slice(0, 160)})`);
    return { ok: false, reason: "workshop_draft_unavailable" };
  }
  if (sha256(content) !== rev) return { ok: false, reason: "draft_changed" };
  // Without a reliable refresh the stored staleness is not trusted: a live target counts as changed.
  const liveTarget = state?.skills?.[draft.skillName]?.state === "live";
  const stale = draft.kind === "orphan" && !liveTarget
    ? false
    : liveTarget && (refreshed?.ok !== true || draft.staleAgainstLive !== false);
  return { ok: true, draft, stale, targetArchived: state?.skills?.[draft.skillName]?.state === "archived" };
}

/**
 * Apply a draft OpenClaw created. The host applies it over the live skill without a base check, so
 * this refuses (`draft_stale`) when the skill changed after the draft, unless `overwrite` is true.
 * @param {string} ledgerDir
 * @param {{draftId: string, rev: string, overwrite?: boolean}} request
 * @param {{agentId: string, skillWorkshop: object, sync: object, audit?: Function, logger?: object, timeoutMs?: number}} deps
 * @returns {Promise<{ok: boolean, reason?: string, createdNew?: boolean, changeIds?: string[]}>}
 */
export async function applyForeignDraftAction(ledgerDir, request, deps) {
  if (!syncReady(deps) || typeof deps.skillWorkshop.applyForeignDraft !== "function") return { ok: false, reason: "sync_off" };
  const { agentId } = deps;
  return deps.sync.runExclusive(agentId, async () => {
    const checked = await checkForeignDraft(ledgerDir, deps, request);
    if (!checked.ok) return checked;
    if (checked.stale && request.overwrite !== true) return { ok: false, reason: "draft_stale" };
    const response = await deps.skillWorkshop.applyForeignDraft({ agentId, name: checked.draft.skillName, draftId: request.draftId });
    const changeIds = changeIdsOf(response);
    deps.sync.ownAction(agentId, { op: "draft.apply", changeIds });
    auditSafely(deps, { op: "skill.draft.apply", agentId, draftId: request.draftId, skillName: checked.draft.skillName, changeIds, overwrite: checked.stale });
    await refreshHeld(deps, agentId, "draft-apply");
    return { ok: true, createdNew: checked.targetArchived === true, changeIds };
  });
}

/**
 * Discard a draft OpenClaw created. Same checks as applying, except staleness (discarding overwrites nothing).
 * @param {string} ledgerDir
 * @param {{draftId: string, rev: string}} request
 * @param {{agentId: string, skillWorkshop: object, sync: object, audit?: Function, logger?: object, timeoutMs?: number}} deps
 * @returns {Promise<{ok: boolean, reason?: string, changeIds?: string[]}>}
 */
export async function discardForeignDraftAction(ledgerDir, request, deps) {
  if (!syncReady(deps) || typeof deps.skillWorkshop.discardForeignDraft !== "function") return { ok: false, reason: "sync_off" };
  const { agentId } = deps;
  return deps.sync.runExclusive(agentId, async () => {
    const checked = await checkForeignDraft(ledgerDir, deps, request);
    if (!checked.ok) return checked;
    const response = await deps.skillWorkshop.discardForeignDraft({ agentId, name: checked.draft.skillName, draftId: request.draftId });
    const changeIds = changeIdsOf(response);
    deps.sync.ownAction(agentId, { op: "draft.discard", changeIds });
    auditSafely(deps, { op: "skill.draft.discard", agentId, draftId: request.draftId, skillName: checked.draft.skillName, changeIds });
    await refreshHeld(deps, agentId, "draft-discard");
    return { ok: true, changeIds };
  });
}

/** Time limit of the round that runs when the dashboard opens. */
export const DASHBOARD_REFRESH_TIMEOUT_MS = 2500;

/**
 * Optional sync round when the dashboard opens: one throttled round per agent, capped at `timeoutMs`.
 * A slower round keeps running in the background (single flight) and the page shows the stored sidecar.
 * Without the option (`sync.enabled` not true) the host is not asked.
 * @param {{enabled?: boolean, refreshAll?: Function}|null|undefined} sync
 * @param {{timeoutMs?: number, logger?: object}} [options]
 * @returns {Promise<void>}
 */
export async function refreshSkillWorkshopForDashboard(sync, options = {}) {
  if (!sync?.enabled) return;
  const timeoutMs = options.timeoutMs ?? DASHBOARD_REFRESH_TIMEOUT_MS;
  let timer;
  try {
    await Promise.race([
      sync.refreshAll({ reason: "dashboard", timeoutMs }),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
    ]);
  } catch (error) {
    options.logger?.warn?.(`skill-workshop-host-actions: dashboard refresh failed (${String(error?.message || error).slice(0, 120)})`);
  } finally {
    clearTimeout(timer);
  }
}
