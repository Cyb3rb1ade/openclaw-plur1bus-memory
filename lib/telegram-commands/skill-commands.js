/**
 * lib/telegram-commands/skill-commands.js
 *
 * Telegram command handlers for skill-miner proposals.
 */

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  readProposals,
  markProposalStatus,
  isSkillNameBlocked,
  patchProposal,
} from "../jobs/skill-miner/proposal-writer.js";
import { renderSkillMd } from "../jobs/skill-miner/skill-md-renderer.js";
import { isAutoApplyAuthorizedProposal } from "../jobs/skill-miner/evidence-aggregator.js";
import { safeSlug } from "../obsidian/safe-paths.js";
import { writeTextFsync } from "../fsync-atomic.js";
import { t } from "../i18n.js";
import { checkAccess } from "../acl-middleware.js";
import { createConfirmation } from "../security.js";
import { safeWarn } from "../safe-logging.js";

const WORKSHOP_REVISION_RE = /^[a-f0-9]{64}$/i;
const WORKSHOP_TERMINAL_ACTIONS = new Set(["applied", "rejected"]);

function requireWorkshopLifecycleEvent(event, context) {
  const action = event?.action;
  if (!WORKSHOP_TERMINAL_ACTIONS.has(action)) return null;
  const proposal = event?.proposal;
  if (
    typeof event?.eventId !== "string"
    || !event.eventId.trim()
    || !Number.isSafeInteger(event.sequence)
    || event.sequence < 1
    || !Number.isFinite(Date.parse(event.occurredAt))
    || !proposal
    || typeof proposal !== "object"
    || typeof proposal.id !== "string"
    || !proposal.id.trim()
    || proposal.status !== action
    || !WORKSHOP_REVISION_RE.test(proposal.revisionSha256 || "")
    || typeof proposal.skillName !== "string"
    || typeof proposal.skillKey !== "string"
    || typeof proposal.skillFile !== "string"
    || typeof context?.workspaceDir !== "string"
    || !context.workspaceDir.trim()
    || typeof context?.agentId !== "string"
    || !context.agentId.trim()
  ) {
    throw new Error("invalid Workshop lifecycle event");
  }
  return { action, proposal };
}

function terminalStatusMatches(localProposal, action) {
  if (action === "applied") {
    return localProposal.status === "active"
      && localProposal.openClawWorkshop?.status === "applied";
  }
  return localProposal.status === "rejected"
    && localProposal.openClawWorkshop?.status === "rejected";
}

function validateWorkshopLifecycleBinding(eventWorkspaceDir, agentId, proposal, localProposal) {
  if (localProposal.agentId !== agentId) {
    throw new Error("Workshop agent binding changed");
  }
  const binding = localProposal.openClawWorkshop;
  if (binding?.revisionHash !== proposal.revisionSha256) {
    throw new Error("Workshop revision binding changed");
  }
  const safeName = safeSlug(localProposal.skillName, "skill");
  if (
    safeName !== localProposal.skillName
    || proposal.skillName !== safeName
    || proposal.skillKey !== safeName
  ) {
    throw new Error("Workshop skill binding changed");
  }
  const expectedSkillFile = resolve(eventWorkspaceDir, "skills", safeName, "SKILL.md");
  if (resolve(proposal.skillFile) !== expectedSkillFile) {
    throw new Error("Workshop skill file binding changed");
  }
}

/**
 * Synchronize committed OpenClaw Skill Workshop terminal events with one
 * exactly bound PLUR1BUS proposal.
 * @param {object} options
 * @returns {(event: object, context: object) => Promise<object>}
 */
export function createSkillWorkshopLifecycleSynchronizer({
  onApplied,
  onRejected,
  resolveProposalWorkspaces = ({ context }) => [context.workspaceDir],
} = {}) {
  if (typeof onApplied !== "function" || typeof onRejected !== "function") {
    throw new TypeError("Skill Workshop lifecycle callbacks are required");
  }
  if (typeof resolveProposalWorkspaces !== "function") {
    throw new TypeError("Skill Workshop proposal workspace resolver must be a function");
  }
  const queues = new Map();

  return async function synchronizeSkillWorkshopLifecycle(workshopEvent, context) {
    const parsed = requireWorkshopLifecycleEvent(workshopEvent, context);
    if (!parsed) return { status: "ignored", reason: "non_terminal_event" };
    const eventWorkspaceDir = resolve(context.workspaceDir);
    if (eventWorkspaceDir !== context.workspaceDir) {
      throw new Error("Workshop workspace binding must be absolute and normalized");
    }
    const queueKey = `${eventWorkspaceDir}\0${parsed.proposal.id}`;
    const predecessor = queues.get(queueKey);
    let release;
    const gate = new Promise((resolveGate) => { release = resolveGate; });
    queues.set(queueKey, gate);
    try {
      if (predecessor) await predecessor;
      const rawProposalWorkspaces = await resolveProposalWorkspaces({
        context,
        eventWorkspaceDir,
        workshopEvent,
      });
      if (!Array.isArray(rawProposalWorkspaces) || rawProposalWorkspaces.length === 0) {
        throw new Error("Skill Workshop proposal workspace resolver returned no roots");
      }
      const proposalWorkspaces = [...new Set(rawProposalWorkspaces.map((candidate) => {
        if (typeof candidate !== "string" || !candidate.trim() || resolve(candidate) !== candidate) {
          throw new Error("Skill Workshop proposal workspace must be absolute and normalized");
        }
        return candidate;
      }))];
      const matches = proposalWorkspaces.flatMap((proposalWorkspaceDir) =>
        readProposals(proposalWorkspaceDir)
          .filter((candidate) => candidate?.openClawWorkshop?.proposalId === parsed.proposal.id)
          .map((localProposal) => ({ localProposal, proposalWorkspaceDir })));
      if (matches.length === 0) return { status: "ignored", reason: "foreign_proposal" };
      if (matches.length !== 1) throw new Error("ambiguous local Workshop binding");
      const { localProposal, proposalWorkspaceDir } = matches[0];
      validateWorkshopLifecycleBinding(eventWorkspaceDir, context.agentId, parsed.proposal, localProposal);
      if (terminalStatusMatches(localProposal, parsed.action)) {
        return { status: "already_synchronized", action: parsed.action, localProposalId: localProposal.id };
      }
      if (
        parsed.action === "applied"
        && localProposal.status !== "pending_review"
        && localProposal.status !== "activation_partial"
      ) {
        throw new Error(`local Workshop apply cannot continue from ${localProposal.status}`);
      }
      if (parsed.action === "rejected" && localProposal.status !== "pending_review") {
        throw new Error(`local Workshop rejection cannot continue from ${localProposal.status}`);
      }
      const callback = parsed.action === "applied" ? onApplied : onRejected;
      const callbackResult = await callback({
        workspaceDir: proposalWorkspaceDir,
        eventWorkspaceDir,
        agentId: context.agentId,
        localProposal,
        workshopEvent,
      });
      if (callbackResult?.ok !== true) {
        throw new Error(`local Workshop ${parsed.action} synchronization failed`);
      }
      const persisted = readProposals(proposalWorkspaceDir).filter(
        (candidate) => candidate?.id === localProposal.id
          && candidate?.openClawWorkshop?.proposalId === parsed.proposal.id,
      );
      if (persisted.length !== 1) {
        throw new Error("local Workshop synchronization did not preserve one exact binding");
      }
      const persistedProposal = persisted[0];
      const appliedPersisted = parsed.action === "applied"
        && ["active", "activation_partial"].includes(persistedProposal.status)
        && persistedProposal.openClawWorkshop?.status === "applied";
      const rejectedPersisted = parsed.action === "rejected"
        && persistedProposal.status === "rejected"
        && persistedProposal.openClawWorkshop?.status === "rejected";
      if (!appliedPersisted && !rejectedPersisted) {
        throw new Error(`local Workshop ${parsed.action} synchronization was not persisted`);
      }
      return {
        status: "synchronized",
        action: parsed.action,
        localProposalId: localProposal.id,
        localStatus: persistedProposal.status,
      };
    } finally {
      if (queues.get(queueKey) === gate) queues.delete(queueKey);
      release();
    }
  };
}

function activationResponse(proposal, skillPath, { lang, tone }) {
  const results = { ...(proposal.activation?.evidence || {}) };
  const unfinished = proposal.status === "activation_partial"
    || Object.values(results).some((entry) => entry && entry.ok === false);
  return {
    ok: true,
    partial: unfinished,
    status: unfinished ? "activation_partial" : "active",
    skillPath: proposal.activation?.skillPath || skillPath,
    evidence: results,
    text: unfinished
      ? t("skill.approve_partial", { lang, tone, vars: { title: proposal.skillTitle, name: proposal.skillName } })
      : t("skill.approve_success", { lang, tone, vars: { title: proposal.skillTitle, name: proposal.skillName } }),
  };
}

// Belege des Miners sind teils Dokument-Fakten mit Hash-ID statt UUID; die
// Speicherschicht weist sie ab ("Invalid memory ID format"). Sie sind nicht
// hebbar und gelten deshalb als übersprungen, nicht als Fehlschlag.
const EVIDENCE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Nächster Belegstatus, abhängig von der Stufe des Handelnden.
 *
 * 7.12.52: Beim Auto-Apply handelt der Miner als `system:skill-workshop`, und
 * diese Stufe darf eine Erinnerung ausschließlich nach `corroborated` heben
 * (siehe isLegalEpistemicTransition). Der Zwischenschritt "" → observed wäre
 * illegal; bis 7.12.51 versuchte die Aktivierung ihn trotzdem, scheiterte und
 * ließ jeden automatisch angewandten Skill auf `activation_partial` stehen.
 * @param {*} raw gespeicherter Status
 * @param {string} [actorTier]
 * @returns {"observed"|"corroborated"|"noop"|"skip"}
 */
function nextEvidenceStatus(raw, actorTier = "human") {
  const value = raw == null ? "" : String(raw);
  if (actorTier === "system:skill-workshop") {
    if (value === "observed") return "corroborated";
    if (value === "corroborated" || value === "trusted") return "noop";
    return "skip";
  }
  if (value === "" || value === "observed") return value === "observed" ? "corroborated" : "observed";
  if (value === "corroborated" || value === "trusted") return "noop";
  if (value === "untrusted" || value === "disputed" || value === "invalidated") return "skip";
  return "skip";
}

/** Typed Workshop errors (client `error.code`) that get their own text instead of the generic apply failure. */
const WORKSHOP_TYPED_APPLY_ERRORS = Object.freeze({
  workshop_target_archived: "skill.workshop_target_archived",
  workshop_base_changed: "skill.workshop_base_changed",
  workshop_revision_changed: "skill.workshop_revision_changed",
  workshop_draft_queue_full: "skill.workshop_draft_queue_full",
});

function writeSkillMdAtomic(skillPath, markdown) {
  mkdirSync(dirname(skillPath), { recursive: true, mode: 0o700 });
  writeTextFsync(skillPath, markdown);
}

/**
 * Crash-repairable activation: SKILL.md first, then per-id transitions.
 * @param {string} workspaceDir
 * @param {string} id
 * @param {object} ctx
 * @returns {Promise<object>}
 */
export async function activateSkillProposal(workspaceDir, id, ctx = {}) {
  const { lang = "en", tone = "default" } = ctx;
  const proposals = readProposals(workspaceDir);
  const proposal = proposals.find((p) => p.id === id);
  if (!proposal) {
    return { ok: false, text: t("skill.approve_not_found", { lang, tone, vars: { id } }) };
  }
  if (proposal.status !== "pending_review" && proposal.status !== "activation_partial") {
    return { ok: false, text: t("skill.approve_not_pending", { lang, tone, vars: { id } }) };
  }

  const safeName = safeSlug(proposal.skillName, "skill");
  if (proposal.updateOf && !ctx.skillWorkshop && !ctx.committedWorkshopEvent) {
    return { ok: false, reason: "workshop_binding_missing", text: t("skill.workshop_failed", { lang, tone, vars: { reason: "Skill extensions require OpenClaw Skill Workshop" } }) };
  }
  let skillPath = join(workspaceDir, "skills", safeName, "SKILL.md");
  const committedWorkshopEvent = ctx.committedWorkshopEvent;
  if (committedWorkshopEvent) {
    const binding = proposal.openClawWorkshop;
    const committedProposal = committedWorkshopEvent.proposal;
    if (
      committedWorkshopEvent.action !== "applied"
      || committedProposal?.status !== "applied"
      || committedProposal?.id !== binding?.proposalId
      || committedProposal?.revisionSha256 !== binding?.revisionHash
      || committedProposal?.skillName !== safeName
      || typeof committedProposal?.skillFile !== "string"
    ) {
      return {
        ok: false,
        reason: "workshop_binding_mismatch",
        text: t("skill.workshop_failed", { lang, tone, vars: { reason: "Workshop lifecycle binding mismatch" } }),
      };
    }
    skillPath = resolve(committedProposal.skillFile);
    patchProposal(workspaceDir, id, {
      status: "activation_partial",
      openClawWorkshop: { ...binding, status: "applied" },
      activation: {
        ...(proposal.activation || {}),
        skillPath,
        evidence: proposal.activation?.evidence || {},
      },
    });
  } else if (ctx.skillWorkshop) {
    const binding = proposal.openClawWorkshop;
    const agentId = ctx.agentId || proposal.agentId;
    if (
      !binding
      || typeof binding.proposalId !== "string"
      || typeof binding.revisionHash !== "string"
      || typeof ctx.skillWorkshop.inspectProposal !== "function"
      || typeof ctx.skillWorkshop.applyProposal !== "function"
      || typeof agentId !== "string"
    ) {
      return {
        ok: false,
        reason: "workshop_binding_missing",
        text: t("skill.workshop_failed", { lang, tone, vars: { reason: "Workshop binding unavailable" } }),
      };
    }
    if (proposal.status === "activation_partial" && binding.status === "applied") {
      const savedTarget = workshopSkillTarget(proposal.activation?.skillPath, safeName);
      if (savedTarget) {
        skillPath = savedTarget;
      } else {
        const known = typeof ctx.workshopSkillPath === "function" ? ctx.workshopSkillPath(safeName) : "";
        const target = workshopSkillTarget(known, safeName);
        if (target && existsSync(target)) skillPath = target;
      }
    } else try {
      const inspected = await ctx.skillWorkshop.inspectProposal({
        agentId,
        proposalId: binding.proposalId,
        skillName: safeName,
      });
      if (
        inspected?.proposalId !== binding.proposalId
        || inspected?.skillName !== safeName
      ) {
        return {
          ok: false,
          reason: "workshop_binding_mismatch",
          text: t("skill.workshop_failed", { lang, tone, vars: { reason: "Workshop target mismatch" } }),
        };
      }
      if (inspected.revisionHash !== binding.revisionHash) {
        return {
          ok: false,
          reason: "workshop_revision_changed",
          text: t("skill.workshop_revision_changed", { lang, tone, vars: { name: safeName, id } }),
        };
      }
      // 2026.12: the Workshop curator archives unused skills. An extension of an
      // archived skill cannot be applied (the host would create a new skill and
      // lose the base), so say so before anything is written. Declining stays possible.
      if (
        inspected.status === "pending"
        && inspected.targetArchived === true
        && (binding.operation === "update" || proposal.updateOf)
      ) {
        return {
          ok: false,
          reason: "workshop_target_archived",
          name: safeName,
          text: t(ctx.hostSyncEnabled === true ? "skill.workshop_target_archived_restore" : "skill.workshop_target_archived", { lang, tone, vars: { name: safeName, id } }),
        };
      }
      let applied = null;
      if (inspected.status === "pending") {
        // 7.23.2: Unattended auto-apply must never promote unreviewed, legacy,
        // or group-derived proposals without explicit owner approval.
        const isUnattendedAutoApply = ctx.autoApply === true || ctx.evidenceActorTier === "system:skill-workshop";
        if (isUnattendedAutoApply && !isAutoApplyAuthorizedProposal(proposal, { policy: ctx.autoApplyEvidence })) {
          return {
            ok: false,
            reason: "auto_apply_requires_owner_review",
            text: t("skill.workshop_failed", {
              lang,
              tone,
              vars: { reason: "Automatic activation requires reviewed direct evidence or explicit owner approval" },
            }),
          };
        }
        // Optional confidence floor (default off): unattended only; an owner's approval ignores it.
        if (isUnattendedAutoApply && Number.isFinite(ctx.autoApplyMinConfidence)
          && !(Number(proposal.evidence?.llmConfidence) >= ctx.autoApplyMinConfidence)) {
          return {
            ok: false,
            reason: "low_confidence_for_auto_apply",
            text: t("skill.workshop_failed", {
              lang,
              tone,
              vars: { reason: "Automatic activation requires the configured minimum confidence or explicit owner approval" },
            }),
          };
        }
        applied = await ctx.skillWorkshop.applyProposal({
          agentId,
          proposalId: binding.proposalId,
          expectedRevisionHash: binding.revisionHash,
          inspectedProposal: inspected,
          ...(binding.operation === "update" || proposal.updateOf
            ? {
              expectedOperation: "update",
              ...(binding.baseContentHash !== undefined ? { expectedBaseContentHash: binding.baseContentHash } : {}),
            }
            : { expectedOperation: "create" }),
        });
        if (applied?.proposalId !== binding.proposalId || applied?.status !== "applied") {
          throw new Error("OpenClaw Skill Workshop returned an invalid apply result");
        }
        // 7.12.51: Der Workshop schreibt in sein eigenes Verzeichnis
        // (agents/<id>/agent/workshop-skills/<name>/SKILL.md). Bis 7.12.50
        // verglich PLUR1BUS diesen Pfad mit einem selbst geratenen im
        // Ledger-Verzeichnis — jede Freigabe brach mit "unexpected target" ab,
        // obwohl der Skill bereits angewandt war. Geprueft wird jetzt die
        // Form des Host-Pfads, uebernommen wird er.
        const appliedTarget = workshopSkillTarget(applied.targetSkillFile, safeName);
        if (applied.targetSkillFile && !appliedTarget) {
          throw new Error("OpenClaw Skill Workshop applied the proposal to an unexpected target");
        }
        if (appliedTarget) skillPath = appliedTarget;
      } else if (inspected.status === "applied") {
        // Schon angewandt (z. B. nach einem Fehlschlag beim lokalen
        // Nachziehen): Pfad aus dem Workshop-Verzeichnis des Agenten holen,
        // damit `activation.skillPath` auf die echte Datei zeigt.
        const known = typeof ctx.workshopSkillPath === "function" ? ctx.workshopSkillPath(safeName) : "";
        const target = workshopSkillTarget(known, safeName);
        if (target && existsSync(target)) skillPath = target;
      } else if (inspected.status !== "applied") {
        return {
          ok: false,
          reason: "workshop_not_pending",
          text: t("skill.workshop_failed", { lang, tone, vars: { reason: `Workshop status is ${inspected.status}` } }),
        };
      }
      // 7.12.53: Diese Abkürzung fängt den Fall ab, dass der Lebenszyklus-Hook
      // während unseres apply-Aufrufs schon fertig synchronisiert hat. Sie galt
      // bis 7.12.52 auch für `activation_partial` — damit kehrte jeder zweite
      // Versuch zurück, bevor die Belegschleife lief, und „Freigabe abschließen"
      // im Dashboard bewirkte nichts. Nur ein vollständig aktiver Datensatz ist
      // wirklich fertig.
      const synchronized = readProposals(workspaceDir).find((candidate) => candidate.id === id);
      if (
        synchronized?.openClawWorkshop?.proposalId === binding.proposalId
        && synchronized.openClawWorkshop.status === "applied"
        && synchronized.status === "active"
      ) {
        return activationResponse(synchronized, skillPath, { lang, tone });
      }
      // The host's change id proves the row is ours; kept in the ledger only with the Workshop sync on.
      const provenance = ctx.hostSyncEnabled === true
        ? {
            ...(typeof applied?.changeId === "string" && applied.changeId ? { changeId: applied.changeId } : {}),
            ...(typeof applied?.versionId === "string" && applied.versionId ? { versionId: applied.versionId } : {}),
          }
        : {};
      patchProposal(workspaceDir, id, {
        status: "activation_partial",
        openClawWorkshop: { ...binding, status: "applied", ...provenance },
        activation: {
          ...(proposal.activation || {}),
          skillPath: applied?.targetSkillFile || skillPath,
          evidence: proposal.activation?.evidence || {},
        },
      });
    } catch (error) {
      safeWarn(ctx.logger, "skill-workshop-apply", error, { proposalId: binding.proposalId });
      // Typed host refusals get their own reason and text; everything else keeps the generic one.
      const typedKey = WORKSHOP_TYPED_APPLY_ERRORS[error?.code];
      if (typedKey) {
        return {
          ok: false,
          reason: error.code,
          name: safeName,
          text: t(typedKey, { lang, tone, vars: { name: safeName, id } }),
        };
      }
      return {
        ok: false,
        reason: "workshop_apply_failed",
        text: t("skill.workshop_failed", { lang, tone, vars: { reason: "OpenClaw Skill Workshop apply failed" } }),
      };
    }
  } else if (!existsSync(skillPath)) {
    const md = renderSkillMd(proposal, { approvedAt: new Date().toISOString() });
    writeSkillMdAtomic(skillPath, md);
    patchProposal(workspaceDir, id, {
      status: "activation_partial",
      activation: { ...(proposal.activation || {}), skillPath, evidence: proposal.activation?.evidence || {} },
    });
  } else if (proposal.status === "pending_review") {
    patchProposal(workspaceDir, id, {
      status: "activation_partial",
      activation: { ...(proposal.activation || {}), skillPath, evidence: proposal.activation?.evidence || {} },
    });
  }

  const current = readProposals(workspaceDir).find((p) => p.id === id);
  const evidenceIds = Array.isArray(current.evidence?.memoryIds) ? current.evidence.memoryIds : [];
  const results = { ...(current.activation?.evidence || {}) };
  const loadRecord = typeof ctx.loadEvidenceRecord === "function" ? ctx.loadEvidenceRecord : null;
  const applyStatus = typeof ctx.applyEpistemicStatus === "function" ? ctx.applyEpistemicStatus : null;
  const memoryCtx = ctx.memoryCtx || null;

  const persistEvidence = () => {
    patchProposal(workspaceDir, id, {
      status: "activation_partial",
      activation: { skillPath, evidence: { ...results } },
    });
  };

  const evidenceActorTier = typeof ctx.evidenceActorTier === "string" ? ctx.evidenceActorTier : "human";

  for (const memoryId of evidenceIds) {
    const prior = results[memoryId];
    if (prior && (prior.ok === true || prior.reason === "skipped" || prior.reason === "noop")) continue;
    if (!EVIDENCE_UUID_RE.test(String(memoryId))) {
      results[memoryId] = { ok: true, reason: "skipped", note: "non_uuid_id" };
      persistEvidence();
      continue;
    }
    try {
      const record = loadRecord ? await loadRecord(memoryId, current.aclBindings) : null;
      if (!record) {
        results[memoryId] = { ok: false, reason: "acl_or_missing" };
        persistEvidence();
        continue;
      }
      if (memoryCtx && !checkAccess(memoryCtx, record).allowed) {
        results[memoryId] = { ok: false, reason: "acl_or_missing" };
        persistEvidence();
        continue;
      }
      // Eine gemerkte Absicht aus einem früheren Versuch gilt nur, wenn die
      // jetzige Stufe sie auch ausführen darf — sonst liefe der Wiederholungs-
      // versuch erneut in denselben illegalen Übergang.
      const priorTarget = prior?.to && prior.to !== "noop" && prior.to !== "skip"
        && (evidenceActorTier !== "system:skill-workshop" || prior.to === "corroborated")
        ? prior.to
        : null;
      const intended = priorTarget || nextEvidenceStatus(record.epistemicStatus, evidenceActorTier);
      if (intended === "noop" || String(record.epistemicStatus || "") === intended) {
        results[memoryId] = { ok: true, reason: "noop", from: record.epistemicStatus, to: record.epistemicStatus };
        persistEvidence();
        continue;
      }
      if (intended === "skip") {
        results[memoryId] = { ok: true, reason: "skipped", from: record.epistemicStatus };
        persistEvidence();
        continue;
      }
      if (!applyStatus) {
        results[memoryId] = { ok: false, reason: "adapter_missing" };
        persistEvidence();
        continue;
      }
      results[memoryId] = { ok: false, reason: "pending", from: record.epistemicStatus, to: intended };
      persistEvidence();
      const applied = await applyStatus(memoryId, intended, record);
      if (applied?.ok) {
        results[memoryId] = { ok: true, reason: "transitioned", from: record.epistemicStatus, to: intended };
      } else {
        results[memoryId] = { ok: false, reason: applied?.reason || "transition_failed", from: record.epistemicStatus, to: intended };
      }
      persistEvidence();
    } catch (error) {
      results[memoryId] = { ok: false, reason: String(error?.message || error), to: results[memoryId]?.to };
      persistEvidence();
    }
  }

  const unfinished = Object.values(results).some((entry) => entry && entry.ok === false);
  const nextStatus = unfinished ? "activation_partial" : "active";
  patchProposal(workspaceDir, id, {
    status: nextStatus,
    activation: { skillPath, evidence: results },
  });

  return activationResponse(
    { ...current, status: nextStatus, activation: { skillPath, evidence: results } },
    skillPath,
    { lang, tone },
  );
}

export async function approveProposal(workspaceDir, id, ctx = {}) {
  return activateSkillProposal(workspaceDir, id, ctx);
}

export function rejectSkillProposal(workspaceDir, id, opts = {}) {
  const { lang = "en", tone = "default" } = opts;
  const proposals = readProposals(workspaceDir);
  const proposal = proposals.find((p) => p.id === id);
  if (!proposal) return { ok: false, text: t("skill.reject_not_found", { lang, tone, vars: { id } }) };
  if (proposal.status !== "pending_review") {
    return { ok: false, text: t("skill.approve_not_pending", { lang, tone, vars: { id } }) };
  }
  markProposalStatus(workspaceDir, id, "rejected");
  return {
    ok: true,
    text: t("skill.reject_success", { lang, tone, vars: { title: proposal.skillTitle } }),
  };
}

export function rejectProposal(workspaceDir, id, opts = {}) {
  return rejectSkillProposal(workspaceDir, id, opts);
}

/**
 * Reject a Workshop-bound proposal at its reviewed revision before updating PLUR1BUS.
 * @param {string} workspaceDir
 * @param {string} id
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
export async function rejectSkillProposalWithWorkshop(workspaceDir, id, opts = {}) {
  if (!opts.skillWorkshop) return rejectSkillProposal(workspaceDir, id, opts);
  const { lang = "en", tone = "default" } = opts;
  const proposal = readProposals(workspaceDir).find((entry) => entry.id === id);
  if (!proposal) {
    return { ok: false, text: t("skill.reject_not_found", { lang, tone, vars: { id } }) };
  }
  if (proposal.status !== "pending_review") {
    return { ok: false, text: t("skill.approve_not_pending", { lang, tone, vars: { id } }) };
  }
  const binding = proposal.openClawWorkshop;
  const agentId = opts.agentId || proposal.agentId;
  if (
    !binding
    || typeof binding.proposalId !== "string"
    || typeof binding.revisionHash !== "string"
    || typeof opts.skillWorkshop.inspectProposal !== "function"
    || typeof opts.skillWorkshop.rejectProposal !== "function"
    || typeof agentId !== "string"
  ) {
    return {
      ok: false,
      reason: "workshop_binding_missing",
      text: t("skill.workshop_failed", { lang, tone, vars: { reason: "Workshop binding unavailable" } }),
    };
  }
  try {
    const inspected = await opts.skillWorkshop.inspectProposal({
      agentId,
      proposalId: binding.proposalId,
    });
    if (
      inspected?.proposalId !== binding.proposalId
      || inspected?.skillName !== safeSlug(proposal.skillName, "skill")
      || inspected?.revisionHash !== binding.revisionHash
      || inspected?.status !== "pending"
    ) {
      return {
        ok: false,
        reason: "workshop_revision_changed",
        text: t("skill.workshop_failed", { lang, tone, vars: { reason: "Workshop proposal changed; review it again" } }),
      };
    }
    const rejected = await opts.skillWorkshop.rejectProposal({
      agentId,
      proposalId: binding.proposalId,
      expectedRevisionHash: binding.revisionHash,
      inspectedProposal: inspected,
    });
    if (rejected?.proposalId !== binding.proposalId || rejected?.status !== "rejected") {
      throw new Error("OpenClaw Skill Workshop returned an invalid reject result");
    }
    markProposalStatus(workspaceDir, id, "rejected");
    patchProposal(workspaceDir, id, {
      openClawWorkshop: { ...binding, status: "rejected" },
    });
    return {
      ok: true,
      text: t("skill.reject_success", { lang, tone, vars: { title: proposal.skillTitle } }),
    };
  } catch (error) {
    safeWarn(opts.logger, "skill-workshop-reject", error, { proposalId: binding.proposalId });
    return {
      ok: false,
      reason: "workshop_reject_failed",
      text: t("skill.workshop_failed", { lang, tone, vars: { reason: "OpenClaw Skill Workshop reject failed" } }),
    };
  }
}

/**
 * 7.12.48: Das Vorschlags-Ledger liegt je ACL-Partition unter dem Neo-Store
 * (`_neo/workspaces/acl-owner-v1_agent-private_<agent>_…/.adaptive-learning`),
 * nicht im Agenten-Workspace. Chat-Befehle und Dashboard suchen den Vorschlag
 * daher ueber alle Partitionsverzeichnisse des Agenten; IDs sind UUIDs.
 * @param {string[]} workspaceDirs
 * @param {string} id
 * @returns {string|null} Verzeichnis, dessen Ledger die ID enthaelt.
 */
export function findProposalWorkspace(workspaceDirs, id) {
  if (typeof id !== "string" || !id) return null;
  for (const dir of Array.isArray(workspaceDirs) ? workspaceDirs : []) {
    if (typeof dir !== "string" || !dir) continue;
    try {
      if (readProposals(dir).some((proposal) => proposal?.id === id)) return dir;
    } catch {
      // Ein unlesbares Ledger blockiert die Suche in den uebrigen nicht.
    }
  }
  return null;
}

const RETIRABLE_PARENT_DIRS = new Set(["workshop-skills", "skills"]);

/**
 * Pruefe einen Skill-Pfad des Hosts: <…>/(workshop-skills|skills)/<name>/SKILL.md.
 * @param {string} candidate
 * @param {string} safeName
 * @returns {string} absoluter Pfad oder "" wenn die Form nicht stimmt
 */
function workshopSkillTarget(candidate, safeName) {
  if (typeof candidate !== "string" || !candidate.trim()) return "";
  const resolved = resolve(candidate);
  const skillDir = dirname(resolved);
  if (basename(resolved) !== "SKILL.md") return "";
  if (basename(skillDir) !== safeName) return "";
  if (!RETIRABLE_PARENT_DIRS.has(basename(dirname(skillDir)))) return "";
  return resolved;
}
// Kennung, die skill-md-renderer in jede vom Miner geschriebene SKILL.md setzt.
const MINER_PROVENANCE_MARKER = "Auto-discovered by PLUR1BUS Skill Miner";

function isMinerWrittenSkill(skillPath) {
  try {
    return readFileSync(skillPath, "utf8").includes(MINER_PROVENANCE_MARKER);
  } catch {
    return false;
  }
}

/**
 * 7.12.48: Einen bereits angewandten (aktiven) Skill zurueckziehen.
 *
 * 7.27.0: Ein Workshop-Skill (`workshop-skills/`) wird ueber
 * `skills.workshop.archive` archiviert (wiederherstellbar, Grund und Change-Id
 * im Feed des Hosts) statt per `rmSync` hinter dem Host entfernt. Ohne Client
 * wird nichts geloescht (`workshop_unavailable`). Nur der alte Workspace-Pfad
 * `skills/` (vor 7.12.51, nur vom Miner geschriebene Dateien) kennt kein
 * Workshop-Archiv und bleibt `rmSync`; das steht im Audit als `via: "fs"`.
 * Meldet der Host "is archived", gilt der Skill als erledigt, "No workshop
 * skill named" wie bisher als bereits entfernt. Danach steht der Vorschlag auf
 * `rejected`, der Name ist fuer den Miner gesperrt (skill-rejected.jsonl).
 * @param {string} workspaceDir Ledger-Verzeichnis
 * @param {string} id
 * @param {{logger?: object, agentId?: string, skillWorkshop?: {archiveSkill?: Function}, audit?: (entry: object) => void}} [opts]
 * @returns {Promise<{ok: boolean, reason?: string, removed?: boolean, hostArchived?: boolean, skillPath?: string, via?: string}>}
 */
export async function retireActiveSkill(workspaceDir, id, opts = {}) {
  const proposal = readProposals(workspaceDir).find((entry) => entry.id === id);
  if (!proposal) return { ok: false, reason: "not_found" };
  if (proposal.status !== "active" && proposal.status !== "activation_partial") {
    return { ok: false, reason: "not_active", status: proposal.status };
  }
  const safeName = safeSlug(proposal.skillName, "skill");
  const skillPath = typeof proposal.activation?.skillPath === "string" && proposal.activation.skillPath
    ? resolve(proposal.activation.skillPath)
    : "";
  let removed = false;
  let hostArchived = false;
  let via = "none";
  let changeId;
  let versionId;
  if (skillPath) {
    const skillDir = dirname(skillPath);
    const parentDir = basename(dirname(skillDir));
    if (basename(skillPath) !== "SKILL.md" || basename(skillDir) !== safeName || !RETIRABLE_PARENT_DIRS.has(parentDir)) {
      return { ok: false, reason: "unsafe_skill_path", skillPath };
    }
    if (parentDir === "workshop-skills") {
      const agentId = opts.agentId || proposal.agentId;
      if (typeof opts.skillWorkshop?.archiveSkill !== "function" || typeof agentId !== "string" || !agentId) {
        return { ok: false, reason: "workshop_unavailable", skillPath };
      }
      try {
        const archived = await opts.skillWorkshop.archiveSkill({
          agentId,
          name: safeName,
          reason: `PLUR1BUS skill withdrawn from dashboard (proposal ${id})`,
        });
        changeId = archived?.changeId;
        versionId = archived?.versionId;
        removed = true;
        via = "workshop-archive";
      } catch (error) {
        const text = String(error?.message || "");
        if (error?.code === "workshop_target_archived" || /\bis archived\b/i.test(text)) {
          hostArchived = true; // already archived (curator): nothing left to do at the host
          via = "workshop-archive";
        } else if (/No workshop skill named/i.test(text)) {
          via = "workshop-archive"; // gone already (collection review): same as before
        } else {
          safeWarn(opts.logger, "skill-retire", error, { proposalId: id, skillPath });
          return { ok: false, reason: "archive_failed", skillPath };
        }
      }
    } else {
      // Im Workspace-`skills/` liegen auch handgeschriebene Skills. Eine alte
      // Aktivierung merkt sich den Pfad auch dann, wenn dort schon ein
      // gleichnamiger handgeschriebener Skill lag; geloescht wird nur, was der
      // Miner selbst geschrieben hat. Dieser Pfad hat kein Workshop-Archiv.
      if (existsSync(skillPath) && !isMinerWrittenSkill(skillPath)) {
        return { ok: false, reason: "foreign_skill", skillPath };
      }
      try {
        if (existsSync(skillDir)) {
          rmSync(skillDir, { recursive: true, force: true });
          removed = true;
        }
        via = "fs";
      } catch (error) {
        safeWarn(opts.logger, "skill-retire", error, { proposalId: id, skillPath });
        return { ok: false, reason: "remove_failed", skillPath };
      }
    }
  }
  const marked = markProposalStatus(workspaceDir, id, "rejected");
  if (!marked.ok) return { ok: false, reason: marked.reason || "mark_failed" };
  patchProposal(workspaceDir, id, {
    retiredAt: new Date().toISOString(),
    ...(proposal.openClawWorkshop
      ? {
        openClawWorkshop: {
          ...proposal.openClawWorkshop,
          status: "retired",
          ...(via === "workshop-archive" || via === "fs" ? { retiredVia: via } : {}),
          ...(versionId ? { retireVersionId: versionId } : {}),
          ...(changeId ? { retireChangeId: changeId } : {}),
        },
      }
      : {}),
  });
  if (typeof opts.audit === "function") {
    try {
      opts.audit({
        op: "skill.retire", ts: new Date().toISOString(), agentId: opts.agentId || proposal.agentId,
        proposalId: id, skillName: safeName, via, ...(changeId ? { changeId } : {}), ...(versionId ? { versionId } : {}),
      });
    } catch (error) {
      safeWarn(opts.logger, "skill-retire-audit", error, { proposalId: id });
    }
  }
  return { ok: true, removed, ...(hostArchived ? { hostArchived } : {}), skillPath: skillPath || undefined, via };
}

/**
 * Text of `/plur1bus skills review`: the open proposals with evidence and, from data the caller already holds,
 * a hint for a target archived in the Workshop and for a proposal held back by the confidence floor.
 * @param {string} workspaceDir Ledger directory.
 * @param {{lang?: string, tone?: string, archivedNames?: Set<string>|null}} [opts] `archivedNames`: skills the sync sidecar lists as archived (no host call is made here).
 * @returns {string}
 */
export function listPendingProposals(workspaceDir, opts = {}) {
  const { lang = "en", tone = "default" } = opts;
  const proposals = readProposals(workspaceDir).filter(
    (p) => p.status === "pending_review" || p.status === "activation_partial",
  );
  if (proposals.length === 0) {
    return t("skill.no_proposals", { lang, tone });
  }
  const lines = [t("skill.proposals_header", { lang, tone }), ""];
  for (const p of proposals) {
    lines.push(t("skill.proposal_item", { lang, tone, vars: { title: p.skillTitle, id: p.id } }));
    lines.push(
      t("skill.proposal_evidence", {
        lang,
        tone,
        vars: {
          confidence: p.evidence?.llmConfidence ?? "?",
          evidence: p.evidence?.score ?? "?",
        },
      }),
    );
    if (p.evidence?.grade) lines.push(`  grade: ${p.evidence.grade}`);
    lines.push(`  ${p.description?.slice(0, 80) || ""}`);
    // 7.27.0 hints. Both come from data the caller already holds (the sync sidecar, the proposal's own evidence); no host call.
    if (opts.archivedNames?.has?.(p.skillName) && (p.openClawWorkshop?.operation === "update" || p.updateOf) && p.status === "pending_review") {
      lines.push(`  ${t("skill.proposal_target_archived", { lang, tone, vars: { id: p.id } })}`);
    }
    if (p.evidence?.autoApplyHold === "low_confidence_for_auto_apply" && Number.isFinite(p.evidence.autoApplyMinConfidence)) {
      const have = Number.isFinite(p.evidence.llmConfidence) ? Math.round(p.evidence.llmConfidence * 100) : "?";
      lines.push(`  ${t("skill.proposal_confidence_hold", { lang, tone, vars: { have, floor: Math.round(p.evidence.autoApplyMinConfidence * 100) } })}`);
    }
    lines.push("");
  }
  lines.push(t("skill.proposal_commands", { lang, tone }));
  return lines.join("\n");
}

/**
 * Review payload with optional inline keyboard and confirm tokens.
 * @param {string} workspaceDir
 * @param {object} opts
 * @returns {{text: string, inline_keyboard: Array, confirmations: object[]}}
 */
export function buildSkillReviewPayload(workspaceDir, opts = {}) {
  const text = listPendingProposals(workspaceDir, opts);
  const proposals = readProposals(workspaceDir).filter(
    (p) => p.status === "pending_review" || p.status === "activation_partial",
  );
  const confirmations = [];
  const inline_keyboard = [];
  if (opts.userId && opts.chatId) {
    for (const proposal of proposals) {
      const approve = createConfirmation({
        userId: opts.userId,
        chatId: opts.chatId,
        command: "skills-approve",
        targetId: proposal.id,
      });
      const reject = createConfirmation({
        userId: opts.userId,
        chatId: opts.chatId,
        command: "skills-reject",
        targetId: proposal.id,
      });
      confirmations.push(approve, reject);
      inline_keyboard.push([
        { text: `Approve ${String(proposal.skillTitle || proposal.id).slice(0, 24)}`, callback_data: approve.callbackData },
        { text: "Reject", callback_data: reject.callbackData },
      ]);
    }
  }
  const confirmLines = [];
  if (opts.userId && opts.chatId) {
    confirmLines.push("");
    for (const proposal of proposals) {
      const approve = confirmations.find((c) => c.command === "skills-approve" && c.targetId === proposal.id);
      const reject = confirmations.find((c) => c.command === "skills-reject" && c.targetId === proposal.id);
      if (approve) {
        confirmLines.push(`Approve "${proposal.skillTitle || proposal.id}" (${proposal.id}): /plur1bus skills confirm ${approve.nonce}`);
      }
      if (reject) {
        confirmLines.push(`Reject "${proposal.skillTitle || proposal.id}" (${proposal.id}): /plur1bus skills confirm ${reject.nonce}`);
      }
    }
  }
  return { text: [text, ...confirmLines].join("\n"), inline_keyboard, confirmations };
}

/**
 * Text of `/plur1bus skills list`: the active skills; names the sync sidecar lists as archived are marked.
 * @param {string} workspaceDir Ledger directory.
 * @param {{lang?: string, tone?: string, archivedNames?: Set<string>|null}} [opts]
 * @returns {string}
 */
export function listActiveSkills(workspaceDir, opts = {}) {
  const { lang = "en", tone = "default" } = opts;
  const proposals = readProposals(workspaceDir).filter(
    (p) => p.status === "active" || p.status === "activation_partial",
  );
  if (proposals.length === 0) {
    return t("skill.active_none", { lang, tone });
  }
  const lines = [t("skill.active_header", { lang, tone }), ""];
  for (const p of proposals) {
    lines.push(t("skill.active_item", { lang, tone, vars: { title: p.skillTitle, name: p.skillName } }));
    if (opts.archivedNames?.has?.(p.skillName)) lines.push(`  ${t("skill.active_item_archived", { lang, tone })}`);
  }
  return lines.join("\n");
}

export function showProposal(workspaceDir, id, opts = {}) {
  const { lang = "en", tone = "default" } = opts;
  const proposals = readProposals(workspaceDir);
  const proposal = proposals.find((p) => p.id === id);
  if (!proposal) return { text: t("skill.show_not_found", { lang, tone, vars: { id } }) };
  const lines = [
    `🛠️ ${proposal.skillTitle} (ID: ${proposal.id})`,
    `Status: ${proposal.status}`,
    `Grade: ${proposal.evidence?.grade ?? "?"}`,
    `Confidence: ${proposal.evidence?.llmConfidence ?? "?"}`,
    `Evidence Score: ${proposal.evidence?.score ?? "?"}`,
    "",
    t("skill.show_description", { lang, tone }),
    proposal.description || "(none)",
    "",
    t("skill.show_instructions", { lang, tone }),
    proposal.instructions || "(none)",
    "",
    t("skill.show_examples", { lang, tone }),
    ...(proposal.examples || []).map((e) => `- ${e}`),
  ];
  return { text: lines.join("\n") };
}

export { isSkillNameBlocked };

/** "5 min ago", "2 h ago", "3 days ago": full hours carry no minutes, from a day on days (7.27.0). */
function ageText(minutes, lang) {
  const de = lang === "de";
  if (minutes < 60) return de ? `vor ${minutes} min` : `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return de ? `vor ${days} ${days === 1 ? "Tag" : "Tagen"}` : `${days} ${days === 1 ? "day" : "days"} ago`;
  }
  const rest = minutes % 60;
  if (rest === 0) return de ? `vor ${hours} h` : `${hours} h ago`;
  return de ? `vor ${hours} h ${rest} min` : `${hours} h ${rest} min ago`;
}

/**
 * Text of `/plur1bus skills host`: the sidecar of one agent, read only. Host text in it is untrusted and
 * already bounded by the sync; control characters are stripped again here.
 * @param {object|null} state Sidecar view (`sync.read`), or null when there is none.
 * @param {{lang?: string, tone?: string, nowMs?: number, lastError?: string}} [opts]
 * @returns {string}
 */
export function renderSkillHostStatus(state, { lang = "en", tone = "default", nowMs = Date.now(), lastError = "" } = {}) {
  if (!state || state.lastSyncAt === 0) {
    return t("plur1bus.skills_host_unavailable", { lang, tone, vars: { reason: lastError || "-" } });
  }
  const clean = (value, max = 80) => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim().slice(0, max);
  const minutes = Math.max(0, Math.round((nowMs - state.lastSyncAt) / 60_000));
  const lines = [t("plur1bus.skills_host_header", { lang, tone, vars: { mode: state.hostMode || "?", when: ageText(minutes, lang) } })];
  if (state.lastError) lines.push(t("plur1bus.skills_host_warn", { lang, tone, vars: { what: clean(state.lastError.code) } }));
  if (state.gap) lines.push(t("plur1bus.skills_host_warn", { lang, tone, vars: { what: `feed ${clean(state.gap.kind)}` } }));
  const archived = Object.entries(state.skills || {}).filter(([, entry]) => entry?.state === "archived").map(([name]) => clean(name, 60));
  lines.push(t("plur1bus.skills_host_archived", { lang, tone, vars: { count: archived.length, names: archived.slice(0, 15).join(", ") || t("plur1bus.skills_host_none", { lang, tone }) } }));
  const events = (state.events || []).filter((event) => nowMs - event.createdAtMs <= 7 * 86_400_000);
  lines.push(t("plur1bus.skills_host_events", { lang, tone, vars: { count: events.length } }));
  for (const event of events.slice(0, 10)) {
    lines.push(`- ${clean(event.origin, 12)} ${clean(event.action, 12)} ${clean(event.skillName, 60)}`);
  }
  const drafts = (state.drafts || []).filter((draft) => draft.kind !== "plur1bus");
  lines.push(t("plur1bus.skills_host_drafts", { lang, tone, vars: { count: drafts.length } }));
  for (const draft of drafts.slice(0, 10)) lines.push(`- ${clean(draft.id, 60)} (${clean(draft.skillName, 60)})`);
  return lines.join("\n");
}
