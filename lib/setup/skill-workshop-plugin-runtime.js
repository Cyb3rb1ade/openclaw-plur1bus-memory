import { safeAgentId, resolveInside } from "../sql-safety.js";
import { safeDebug } from "../safe-logging.js";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { renderSkillMd } from "../jobs/skill-miner/skill-md-renderer.js";
import { loadOpenClawGatewayRuntime } from "./feature-cron-plugin-runtime.js";

const SKILL_WORKSHOP_TIMEOUT_MS = 60_000;
const SKILL_WORKSHOP_DESCRIPTION_MAX_BYTES = 160;
const SKILL_WORKSHOP_DESCRIPTION_TRUNCATION_SUFFIX = "...";
const SHA256_RE = /^[a-f0-9]{64}$/i;
const NEW_SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const EXISTING_SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,254}$/;
const WORKSHOP_DRAFTS_DIR = ".drafts";
const WORKSHOP_SKILL_FILE = "SKILL.md";
const WORKSHOP_REASON_FILE = ".reason";
/** The host keeps at most this many drafts per agent (2026.12.4, extensions/skill-workshop/index.js `MAX_DRAFTS`). */
const HOST_MAX_DRAFTS = 50;
const WORKSHOP_MAX_SKILL_BYTES = 40_000;
const WORKSHOP_REASON_MAX_CHARS = 240;
/** Fallback when the host changes its limit: matches the host's wording "<n> drafts are already waiting for review". */
const HOST_QUEUE_FULL_RE = /\b\d+ drafts are already waiting\b|queue is full/i;
const HOST_ARCHIVED_RE = /\bis archived\b/i;
/** The retired `skills.proposals.*` probe is remembered per host runtime for this long before it is tried once more. */
const PROPOSALS_RETIRED_MEMO_MS = 6 * 60 * 60 * 1000;
const retiredProposalsByRuntime = new WeakMap();

function isRetiredProposalsError(error) {
  return /proposals are retired/i.test(String(error?.message || error || ""));
}

/**
 * Build an Error that carries a machine-readable `code` for the callers
 * (Telegram, dashboard, miner). Message texts stay as they were.
 * @param {string} code
 * @param {string} message
 * @param {object} [extra]
 * @returns {Error}
 */
function workshopError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

/** Attach a typed code to an untyped host error whose text is known. */
function typeHostError(error) {
  if (!error || typeof error !== "object" || error.code) return error;
  const text = String(error.message || "");
  if (HOST_QUEUE_FULL_RE.test(text)) error.code = "workshop_draft_queue_full";
  return error;
}

function sha256Hex(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function renderWorkshopDraftSkillMd(proposal, skillName) {
  const description = boundUtf8Description(
    String(proposal?.description || proposal?.skillTitle || skillName).replace(/[\r\n]+/g, " ").trim(),
  );
  const body = renderSkillMd(proposal, { proposalMode: true });
  return `---\nname: ${skillName}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}`;
}

function buildDraftReason(proposal, fallback, provenancePrefix = "") {
  const raw = String(proposal?.benefit || proposal?.description || fallback || "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  // The prefix is never cut; the rest is shortened so the whole text stays within the limit.
  const prefix = typeof provenancePrefix === "string" ? provenancePrefix : "";
  return `${prefix}${raw.slice(0, Math.max(0, WORKSHOP_REASON_MAX_CHARS - prefix.length))}`;
}

function requireString(value, name) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`OpenClaw Skill Workshop returned an invalid ${name}`);
  }
  return value.trim();
}

function boundUtf8Description(value) {
  const description = requireString(value, "skill description");
  if (Buffer.byteLength(description, "utf8") <= SKILL_WORKSHOP_DESCRIPTION_MAX_BYTES) {
    return description;
  }
  const suffixBytes = Buffer.byteLength(SKILL_WORKSHOP_DESCRIPTION_TRUNCATION_SUFFIX, "utf8");
  let bounded = "";
  let boundedBytes = 0;
  for (const character of description) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (boundedBytes + characterBytes + suffixBytes > SKILL_WORKSHOP_DESCRIPTION_MAX_BYTES) break;
    bounded += character;
    boundedBytes += characterBytes;
  }
  return `${bounded.trimEnd()}${SKILL_WORKSHOP_DESCRIPTION_TRUNCATION_SUFFIX}`;
}

function requireRevisionHash(value) {
  const revisionHash = requireString(value, "revision hash");
  if (!SHA256_RE.test(revisionHash)) {
    throw new Error("OpenClaw Skill Workshop returned an invalid revision hash");
  }
  return revisionHash.toLowerCase();
}

function normalizeProposalReadResult(response) {
  const proposalId = requireString(response?.record?.id, "proposal id");
  const status = requireString(response?.record?.status, "proposal status");
  const skillName = requireString(
    response?.record?.target?.skillKey || response?.record?.target?.skillName,
    "skill target",
  );
  return {
    proposalId,
    revisionHash: requireRevisionHash(response?.revisionHash),
    status,
    skillName,
  };
}

function normalizeProposalMutationResult(response) {
  const record = response?.record && typeof response.record === "object"
    ? response.record
    : response;
  return {
    proposalId: requireString(record?.id, "proposal id"),
    status: requireString(record?.status, "proposal status"),
    ...(typeof response?.targetSkillFile === "string" && response.targetSkillFile.trim()
      ? { targetSkillFile: response.targetSkillFile.trim() }
      : {}),
  };
}

function proposalEvidenceSummary(proposal) {
  const count = Array.isArray(proposal?.evidence?.memoryIds)
    ? proposal.evidence.memoryIds.length
    : 0;
  const grade = String(proposal?.evidence?.grade || "unknown").slice(0, 80);
  const score = Number.isFinite(proposal?.evidence?.score) ? proposal.evidence.score : "unknown";
  return `PLUR1BUS evidence: ${count} memories; grade=${grade}; score=${score}; localProposal=${proposal.id}`;
}

/**
 * Create an adapter for OpenClaw's public, workspace-resolving Skill Workshop RPCs.
 * @param {{loadGatewayRuntime?: Function, timeoutMs?: number, provenancePrefix?: string, retiredState?: {get: () => ({retired?: boolean, at?: number}|undefined), set: (value: ({retired: boolean, at: number}|undefined)) => void}}} [options]
 *   `provenancePrefix` is put in front of the draft `.reason` (default none).
 *   `retiredState` replaces the per-runtime memory of the retired `skills.proposals.*` API.
 * @returns {{createProposal: Function, updateProposal: Function, inspectProposal: Function, applyProposal: Function, rejectProposal: Function, archiveSkill: Function}}
 */
export function createOpenClawSkillWorkshopClient(options = {}) {
  const loadGatewayRuntime = options.loadGatewayRuntime || loadOpenClawGatewayRuntime;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.trunc(options.timeoutMs))
    : SKILL_WORKSHOP_TIMEOUT_MS;
  let runtimePromise;
  const draftReasonPrefix = typeof options.provenancePrefix === "string" ? options.provenancePrefix : "";
  let ownRetiredEntry;
  const inspectionSnapshots = new WeakMap();
  const INSPECTION_SNAPSHOT_TTL_MS = 10_000;

  const isSymbolicLinkPath = async (targetPath) => {
    try {
      return (await lstat(targetPath)).isSymbolicLink();
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
  };

  const loadRuntime = async () => {
    if (!runtimePromise) {
      runtimePromise = Promise.resolve().then(() => loadGatewayRuntime()).catch((error) => {
        runtimePromise = undefined;
        throw error;
      });
    }
    return runtimePromise;
  };

  // The retired-API memory is shared by every client that talks to the same host
  // runtime object (the module namespace survives plugin reloads), so a reload
  // does not probe skills.proposals.* again. It expires after six hours, and it
  // is never written to disk: an older host still needs that path.
  const retiredStateFor = async () => {
    if (options.retiredState) return options.retiredState;
    const runtime = await loadRuntime();
    if (runtime && (typeof runtime === "object" || typeof runtime === "function")) {
      return {
        get: () => retiredProposalsByRuntime.get(runtime),
        set: (value) => (value ? retiredProposalsByRuntime.set(runtime, value) : retiredProposalsByRuntime.delete(runtime)),
      };
    }
    return { get: () => ownRetiredEntry, set: (value) => { ownRetiredEntry = value; } };
  };
  const isProposalsRetired = async () => {
    const entry = (await retiredStateFor()).get();
    return entry?.retired === true && Number.isFinite(entry.at) && Date.now() - entry.at < PROPOSALS_RETIRED_MEMO_MS;
  };
  const markProposalsRetired = async () => {
    (await retiredStateFor()).set({ retired: true, at: Date.now() });
  };

  const call = async (method, params, scopes, callTimeoutMs) => {
    const runtime = await loadRuntime();
    if (typeof runtime?.callGatewayFromCli !== "function") {
      throw new Error("OpenClaw Skill Workshop public Gateway capability unavailable");
    }
    const effectiveTimeoutMs = Number.isFinite(callTimeoutMs) && callTimeoutMs > 0 ? Math.trunc(callTimeoutMs) : timeoutMs;
    return runtime.callGatewayFromCli(
      method,
      { timeout: String(effectiveTimeoutMs), json: true },
      params,
      { progress: false, scopes },
    );
  };

  const consumeInspectedDraft = (inspectedProposal, agentId, proposalId) => {
    if (!inspectedProposal || typeof inspectedProposal !== "object") return null;
    const cached = inspectionSnapshots.get(inspectedProposal);
    if (!cached) return null;
    inspectionSnapshots.delete(inspectedProposal);
    if (
      cached.agentId !== agentId
      || cached.proposalId !== proposalId
      || cached.status !== "pending"
      || Date.now() - cached.inspectedAt > INSPECTION_SNAPSHOT_TTL_MS
    ) {
      return null;
    }
    return cached;
  };

  /**
   * One `skills.workshop.list` call, normalised. Only entries with `live === false`
   * count as archived: the host also lists live skills that merely have versions.
   */
  const readWorkshopList = async (agentId) => {
    const list = await call("skills.workshop.list", { agentId }, ["operator.read"]);
    const rootDir = resolve(requireString(list?.root, "workshop root"));
    const drafts = Array.isArray(list?.drafts) ? list.drafts : [];
    const skills = Array.isArray(list?.skills) ? list.skills : [];
    const liveNames = new Set(skills.map((entry) => entry?.name).filter((name) => typeof name === "string"));
    const archivedVersions = new Map();
    for (const entry of Array.isArray(list?.archived) ? list.archived : []) {
      if (typeof entry?.name !== "string" || entry.live !== false) continue;
      const versions = Array.isArray(entry.versions) ? entry.versions : [];
      if (versions.length > 0) archivedVersions.set(entry.name, versions);
    }
    return { list, rootDir, drafts, skills, liveNames, archivedNames: new Set(archivedVersions.keys()), archivedVersions };
  };

  const archivedTargetError = (skillName) => workshopError(
    "workshop_target_archived",
    `OpenClaw Skill Workshop skill "${skillName}" is archived`,
  );

  /** Read the live skill; an archive race ("is archived") becomes the typed error. */
  const readLiveSkill = async (agentId, name) => {
    try {
      return await call("skills.workshop.read", { agentId, name }, ["operator.read"]);
    } catch (error) {
      if (!error?.code && HOST_ARCHIVED_RE.test(String(error?.message || ""))) throw archivedTargetError(name);
      throw error;
    }
  };

  const stageWorkshopDraft = async ({ agentId, skillName, content, reason, allowExistingLive, state }) => {
    const namePattern = allowExistingLive ? EXISTING_SKILL_NAME_RE : NEW_SKILL_NAME_RE;
    if (!namePattern.test(skillName)) {
      throw workshopError("workshop_invalid_name", `OpenClaw Skill Workshop rejected invalid skill name "${skillName}"`);
    }
    const contentBytes = Buffer.byteLength(content, "utf8");
    if (contentBytes > WORKSHOP_MAX_SKILL_BYTES) {
      throw workshopError("workshop_too_large", `OpenClaw Skill Workshop SKILL.md exceeds ${WORKSHOP_MAX_SKILL_BYTES} bytes (${contentBytes})`);
    }
    const { rootDir, drafts, liveNames, archivedNames } = state || await readWorkshopList(agentId);
    // A name that only exists in the archive is not re-created behind the
    // owner's back (the archive keeps it restorable, the miner skips it).
    if (!allowExistingLive && archivedNames.has(skillName) && !liveNames.has(skillName)) {
      throw archivedTargetError(skillName);
    }
    if (drafts.length >= HOST_MAX_DRAFTS) {
      throw workshopError(
        "workshop_draft_queue_full",
        `OpenClaw Skill Workshop draft queue is full (${HOST_MAX_DRAFTS} pending drafts)`,
        { draftCount: drafts.length },
      );
    }
    const liveExists = liveNames.has(skillName);
    if (!allowExistingLive && liveExists) {
      throw workshopError("workshop_target_exists", `OpenClaw Skill Workshop skill "${skillName}" already exists`);
    }
    if (await isSymbolicLinkPath(rootDir)) {
      throw new Error("OpenClaw Skill Workshop root directory cannot be a symbolic link");
    }
    const draftsRoot = resolveInside(rootDir, WORKSHOP_DRAFTS_DIR);
    if (await isSymbolicLinkPath(draftsRoot)) {
      throw new Error("OpenClaw Skill Workshop drafts directory cannot be a symbolic link");
    }
    const prefix = skillName.slice(0, 60).replace(/-+$/u, "");
    const draftId = `${prefix}-${randomUUID().slice(0, 8)}`;
    const draftDir = resolveInside(rootDir, WORKSHOP_DRAFTS_DIR, draftId);
    let createdDraftDir = false;
    try {
      await mkdir(draftDir, { recursive: true, mode: 0o700 });
      createdDraftDir = true;
      if (reason) {
        await writeFile(resolveInside(draftDir, WORKSHOP_REASON_FILE), `${reason}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
      }
      await writeFile(resolveInside(draftDir, WORKSHOP_SKILL_FILE), content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      const verified = await call(
        "skills.workshop.read",
        { agentId, name: skillName, draftId },
        ["operator.read"],
      );
      if (verified?.content !== content) {
        throw new Error("OpenClaw Skill Workshop draft verification mismatch");
      }
    } catch (error) {
      if (createdDraftDir) {
        try {
          await rm(draftDir, { recursive: true, force: true });
        } catch (cleanupError) {
          safeDebug(options.logger, "skill-workshop.stage-cleanup", cleanupError, { agentId, draftId });
        }
      }
      throw typeHostError(error);
    }
    return {
      proposalId: draftId,
      revisionHash: sha256Hex(content),
      status: "pending",
      skillName,
    };
  };

  const inspectWorkshopDraft = async ({ agentId, proposalId, skillName: expectedSkillName, allowAppliedFallback = false }) => {
    const { list, rootDir, drafts, skills, archivedNames, liveNames } = await readWorkshopList(agentId);
    const archivedList = [...archivedNames];
    const draft = drafts.find((entry) => entry?.id === proposalId);
    if (!draft) {
      const normalizedExpected = typeof expectedSkillName === "string" ? expectedSkillName.trim() : "";
      if (allowAppliedFallback && normalizedExpected && skills.some((entry) => entry?.name === normalizedExpected)) {
        const live = await call(
          "skills.workshop.read",
          { agentId, name: normalizedExpected },
          ["operator.read"],
        );
        if (typeof live?.content === "string") {
          return {
            proposalId,
            revisionHash: sha256Hex(live.content),
            status: "applied",
            skillName: normalizedExpected,
            rootDir,
            liveSkills: skills,
            archivedNames: archivedList,
            targetArchived: false,
          };
        }
      }
      if (!Array.isArray(list?.drafts)) throw workshopError("workshop_bad_response", "OpenClaw Skill Workshop returned no draft list");
      throw workshopError("workshop_draft_missing", `OpenClaw Skill Workshop draft "${proposalId}" not found`);
    }
    const skillName = requireString(draft.skillName, "skill target");
    const read = await call(
      "skills.workshop.read",
      { agentId, name: skillName, draftId: proposalId },
      ["operator.read"],
    );
    if (typeof read?.content !== "string") {
      throw new Error("OpenClaw Skill Workshop returned invalid draft content");
    }
    return {
      proposalId,
      revisionHash: sha256Hex(read.content),
      status: "pending",
      skillName,
      rootDir,
      liveSkills: skills,
      archivedNames: archivedList,
      targetArchived: archivedNames.has(skillName) && !liveNames.has(skillName),
    };
  };

  return {
    async updateProposal({ agentId, proposal }) {
      const safeAgent = safeAgentId(agentId);
      if (!proposal?.updateOf || proposal.agentId !== safeAgent) {
        throw new Error("PLUR1BUS Skill Workshop update requires a same-agent base proposal");
      }
      const skillName = requireString(proposal.skillName, "skill name");
      // Once the host is known to have retired skills.proposals.*, the list comes
      // first: an archived target is reported with its own code without a failing
      // live read. Before that (first call of a process, or a host that still has
      // the proposals API and no workshop.list) the live read stays first; its
      // "is archived" refusal is typed by readLiveSkill.
      let state = null;
      if (await isProposalsRetired()) {
        state = await readWorkshopList(safeAgent);
        if (state.archivedNames.has(skillName) && !state.liveNames.has(skillName)) throw archivedTargetError(skillName);
      }
      const current = await readLiveSkill(safeAgent, skillName);
      if ((current?.skillKey || current?.name) !== skillName || typeof current?.content !== "string" || !current.content.trim()) {
        throw new Error("OpenClaw Skill Workshop returned invalid current skill content");
      }
      const baseContentHash = sha256Hex(current.content);
      const content = `${current.content}\n\n## PLUR1BUS extension\n\n${requireString(proposal.instructions, "extension instructions")}\n`;
      if (state === null) {
        try {
          const response = await call("skills.proposals.update", {
            agentId: safeAgent,
            skillName,
            content,
            goal: "Extend an existing PLUR1BUS workflow while preserving its current instructions and manual additions.",
            evidence: proposalEvidenceSummary(proposal),
          }, ["operator.admin"]);
          const published = normalizeProposalReadResult(response);
          if (response?.record?.target?.currentContentHash !== baseContentHash || published.skillName !== skillName) {
            // Reject the newly created revision only; the existing skill remains installed.
            try {
              const rejected = await this.rejectProposal({ agentId: safeAgent, proposalId: published.proposalId, expectedRevisionHash: published.revisionHash });
              if (rejected.proposalId !== published.proposalId || rejected.status !== "rejected") {
                throw new Error("OpenClaw Skill Workshop returned an invalid update rollback result");
              }
            } catch (cause) {
              throw Object.assign(new Error(`OpenClaw Skill Workshop update rollback failed: ${cause.message}`, { cause }), { workshopOrphaned: true });
            }
            throw Object.assign(new Error("OpenClaw Skill Workshop update base content changed while drafting"), { workshopPublishRolledBack: true });
          }
          return { ...published, operation: "update", baseContentHash };
        } catch (error) {
          if (!isRetiredProposalsError(error)) throw error;
          await markProposalsRetired();
        }
      }
      const published = await stageWorkshopDraft({
        agentId: safeAgent,
        skillName,
        content,
        reason: buildDraftReason(proposal, proposalEvidenceSummary(proposal), draftReasonPrefix),
        allowExistingLive: true,
        state,
      });
      const latest = await readLiveSkill(safeAgent, skillName);
      if (typeof latest?.content !== "string" || sha256Hex(latest.content) !== baseContentHash) {
        try {
          const rejected = await this.rejectProposal({
            agentId: safeAgent,
            proposalId: published.proposalId,
            expectedRevisionHash: published.revisionHash,
          });
          if (rejected.proposalId !== published.proposalId || rejected.status !== "rejected") {
            throw new Error("OpenClaw Skill Workshop returned an invalid update rollback result");
          }
        } catch (cause) {
          throw Object.assign(new Error(`OpenClaw Skill Workshop update rollback failed: ${cause.message}`, { cause }), { workshopOrphaned: true });
        }
        throw Object.assign(new Error("OpenClaw Skill Workshop update base content changed while drafting"), { workshopPublishRolledBack: true });
      }
      return { ...published, operation: "update", baseContentHash };
    },

    async createProposal({ agentId, proposal }) {
      const safeAgent = safeAgentId(agentId);
      if (!proposal || typeof proposal !== "object") {
        throw new Error("PLUR1BUS Skill Workshop proposal is required");
      }
      const skillName = requireString(proposal.skillName, "skill name");
      if (!await isProposalsRetired()) {
        try {
          const response = await call(
            "skills.proposals.create",
            {
              agentId: safeAgent,
              name: skillName,
              description: boundUtf8Description(proposal.description),
              content: renderSkillMd(proposal, { proposalMode: true }),
              goal: "Review a workflow mined from corroborated PLUR1BUS workspace memory.",
              evidence: proposalEvidenceSummary(proposal),
            },
            ["operator.admin"],
          );
          return normalizeProposalReadResult(response);
        } catch (error) {
          if (!isRetiredProposalsError(error)) throw error;
          await markProposalsRetired();
        }
      }
      return stageWorkshopDraft({
        agentId: safeAgent,
        skillName,
        content: renderWorkshopDraftSkillMd(proposal, skillName),
        reason: buildDraftReason(proposal, proposalEvidenceSummary(proposal), draftReasonPrefix),
        allowExistingLive: false,
      });
    },

    async inspectProposal({ agentId, proposalId, skillName }) {
      const safeAgent = safeAgentId(agentId);
      const safeProposalId = requireString(proposalId, "proposal id");
      if (!await isProposalsRetired()) {
        try {
          const response = await call(
            "skills.proposals.inspect",
            { agentId: safeAgent, proposalId: safeProposalId },
            ["operator.read"],
          );
          return normalizeProposalReadResult(response);
        } catch (error) {
          if (!isRetiredProposalsError(error)) throw error;
          await markProposalsRetired();
        }
      }
      const inspected = await inspectWorkshopDraft({
        agentId: safeAgent,
        proposalId: safeProposalId,
        skillName,
        allowAppliedFallback: true,
      });
      const result = {
        proposalId: inspected.proposalId,
        revisionHash: inspected.revisionHash,
        status: inspected.status,
        skillName: inspected.skillName,
        // Present only when true: the 2026-12 compat test pins the exact shape of a normal result.
        ...(inspected.status === "pending" && inspected.targetArchived === true ? { targetArchived: true } : {}),
      };
      if (inspected.status === "pending") {
        inspectionSnapshots.set(result, {
          ...inspected,
          agentId: safeAgent,
          inspectedAt: Date.now(),
        });
      }
      return result;
    },

    async applyProposal({ agentId, proposalId, expectedRevisionHash, expectedOperation, expectedBaseContentHash, inspectedProposal }) {
      const safeAgent = safeAgentId(agentId);
      const safeProposalId = requireString(proposalId, "proposal id");
      const safeRevisionHash = requireRevisionHash(expectedRevisionHash);
      if (!await isProposalsRetired()) {
        try {
          const response = await call(
            "skills.proposals.apply",
            {
              agentId: safeAgent,
              proposalId: safeProposalId,
              expectedRevisionHash: safeRevisionHash,
              reason: "Approved through the authorized PLUR1BUS Skill Miner review flow.",
            },
            ["operator.admin"],
          );
          return normalizeProposalMutationResult(response);
        } catch (error) {
          if (!isRetiredProposalsError(error)) throw error;
          await markProposalsRetired();
        }
      }
      const inspected = consumeInspectedDraft(inspectedProposal, safeAgent, safeProposalId)
        || await inspectWorkshopDraft({
          agentId: safeAgent,
          proposalId: safeProposalId,
          allowAppliedFallback: false,
        });
      if (inspected.revisionHash !== safeRevisionHash) {
        throw workshopError("workshop_revision_changed", "OpenClaw Skill Workshop draft revision changed");
      }
      const liveHas = inspected.liveSkills.some((entry) => entry?.name === inspected.skillName);
      if (expectedOperation === "create" && liveHas) {
        throw workshopError("workshop_target_exists", `OpenClaw Skill Workshop skill "${inspected.skillName}" already exists`);
      }
      // An extension of a skill that now sits in the archive cannot be applied:
      // the host would create a fresh skill and drop the archived base. This
      // check runs before any live read (which would fail with "is archived").
      // A create draft under an archived name stays applicable (it re-creates).
      const isUpdate = expectedOperation === "update" || expectedBaseContentHash !== undefined;
      if (
        isUpdate
        && !liveHas
        && Array.isArray(inspected.archivedNames)
        && inspected.archivedNames.includes(inspected.skillName)
      ) {
        throw archivedTargetError(inspected.skillName);
      }
      if (expectedBaseContentHash !== undefined) {
        const expectedBase = requireRevisionHash(expectedBaseContentHash);
        const live = await readLiveSkill(safeAgent, inspected.skillName);
        if (typeof live?.content !== "string" || sha256Hex(live.content) !== expectedBase) {
          throw workshopError("workshop_base_changed", "OpenClaw Skill Workshop update base content changed");
        }
      } else if (expectedOperation === "update") {
        // Pre-v7.23.4 pending update proposals do not carry baseContentHash;
        // verify the live target skill exists without crashing on undefined.
        if (!liveHas) {
          throw new Error(`OpenClaw Skill Workshop skill "${inspected.skillName}" not found for update`);
        }
      }
      const applyResponse = await call(
        "skills.workshop.applyDraft",
        {
          agentId: safeAgent,
          name: inspected.skillName,
          draftId: safeProposalId,
        },
        ["operator.admin"],
      );
      // The host names the change it wrote; the id is the proof of origin for
      // later feed matching. Older hosts and fake hosts may not send it.
      const firstChange = Array.isArray(applyResponse?.changes) ? applyResponse.changes[0] : null;
      return {
        proposalId: safeProposalId,
        status: "applied",
        targetSkillFile: resolveInside(inspected.rootDir, inspected.skillName, WORKSHOP_SKILL_FILE),
        ...(typeof firstChange?.id === "string" && firstChange.id ? { changeId: firstChange.id } : {}),
        ...(typeof firstChange?.versionId === "string" && firstChange.versionId ? { versionId: firstChange.versionId } : {}),
      };
    },

    /**
     * Archive a live Workshop skill (restorable in the host). Used by the
     * dashboard withdraw instead of deleting the directory behind the host's back.
     * @param {{agentId: string, name: string, reason?: string}} input
     * @returns {Promise<{changeId?: string, versionId?: string}>}
     */
    async archiveSkill({ agentId, name, reason }) {
      const safeAgent = safeAgentId(agentId);
      const skillName = requireString(name, "skill name");
      if (!EXISTING_SKILL_NAME_RE.test(skillName)) {
        throw workshopError("workshop_invalid_name", `OpenClaw Skill Workshop rejected invalid skill name "${skillName}"`);
      }
      const text = typeof reason === "string" ? reason.replace(/[\r\n]+/g, " ").trim().slice(0, 1000) : "";
      let response;
      try {
        response = await call(
          "skills.workshop.archive",
          { agentId: safeAgent, name: skillName, ...(text ? { reason: text } : {}) },
          ["operator.admin"],
        );
      } catch (error) {
        if (!error?.code && HOST_ARCHIVED_RE.test(String(error?.message || ""))) {
          throw workshopError("workshop_target_archived", String(error.message), { cause: error });
        }
        throw error;
      }
      const change = response?.change;
      return {
        ...(typeof change?.id === "string" && change.id ? { changeId: change.id } : {}),
        ...(typeof change?.versionId === "string" && change.versionId ? { versionId: change.versionId } : {}),
      };
    },

    /**
     * Read-only Workshop snapshot for the optional sync: effective host mode, live
     * and archived skills (only `live === false` counts as archived) and drafts.
     * One `skills.workshop.list` call.
     * @param {{agentId: string, timeoutMs?: number}} input
     * @returns {Promise<{mode: string, live: Array<{name: string, updatedAtMs?: number, lastUsedAtMs?: number}>, archived: Array<{name: string, versions: Array<{id: string, action: string, createdAtMs: number}>}>, drafts: Array<{id: string, skillName: string, summary: string, createdAtMs: number}>}>}
     */
    async workshopState({ agentId, timeoutMs: callTimeoutMs }) {
      const safeAgent = safeAgentId(agentId);
      const list = await call("skills.workshop.list", { agentId: safeAgent }, ["operator.read"], callTimeoutMs);
      if (!Array.isArray(list?.skills)) throw workshopError("workshop_bad_response", "OpenClaw Skill Workshop returned no skill list");
      const finite = (value) => (Number.isFinite(value) ? value : undefined);
      const live = (Array.isArray(list?.skills) ? list.skills : [])
        .filter((entry) => typeof entry?.name === "string")
        .map((entry) => ({
          name: entry.name,
          ...(finite(entry.updatedAtMs) !== undefined ? { updatedAtMs: entry.updatedAtMs } : {}),
          ...(finite(entry.lastUsedAtMs) !== undefined ? { lastUsedAtMs: entry.lastUsedAtMs } : {}),
        }));
      const archived = [];
      for (const entry of Array.isArray(list?.archived) ? list.archived : []) {
        if (typeof entry?.name !== "string" || entry.live !== false) continue;
        const versions = (Array.isArray(entry.versions) ? entry.versions : [])
          .filter((version) => typeof version?.id === "string")
          .map((version) => ({ id: version.id, action: String(version.action ?? ""), createdAtMs: Number.isFinite(version.createdAtMs) ? version.createdAtMs : 0 }));
        if (versions.length > 0) archived.push({ name: entry.name, versions });
      }
      const drafts = (Array.isArray(list?.drafts) ? list.drafts : [])
        .filter((draft) => typeof draft?.id === "string")
        .map((draft) => ({
          id: draft.id,
          skillName: typeof draft.skillName === "string" ? draft.skillName : "",
          summary: typeof draft.summary === "string" ? draft.summary : "",
          createdAtMs: Number.isFinite(draft.createdAtMs) ? draft.createdAtMs : 0,
        }));
      return { mode: typeof list?.mode === "string" ? list.mode : "", live, archived, drafts };
    },

    /**
     * The whole change feed in one call: the host keeps at most 500 rows per agent,
     * so `limit: 500` without `beforeMs` is everything (paging by time would drop rows
     * that share a millisecond).
     * @param {{agentId: string, timeoutMs?: number}} input
     * @returns {Promise<Array<object>>}
     */
    async listChanges({ agentId, timeoutMs: callTimeoutMs }) {
      const response = await call("skills.workshop.changes", { agentId: safeAgentId(agentId), limit: 500 }, ["operator.read"], callTimeoutMs);
      if (!Array.isArray(response?.changes)) throw workshopError("workshop_bad_response", "OpenClaw Skill Workshop returned no change list");
      return response.changes;
    },

    /**
     * Read the SKILL.md of one draft (read-only).
     * @param {{agentId: string, name: string, draftId: string, timeoutMs?: number}} input
     * @returns {Promise<string>}
     */
    async readDraftContent({ agentId, name, draftId, timeoutMs: callTimeoutMs }) {
      const response = await call("skills.workshop.read", { agentId: safeAgentId(agentId), name: requireString(name, "skill name"), draftId: requireString(draftId, "draft id") }, ["operator.read"], callTimeoutMs);
      if (typeof response?.content !== "string") throw workshopError("workshop_bad_response", "OpenClaw Skill Workshop returned no draft content");
      return response.content;
    },

    /**
     * Read the SKILL.md of one archived or older version (read-only; the host's read with a versionId skips the live check).
     * @param {{agentId: string, name: string, versionId: string, timeoutMs?: number}} input
     * @returns {Promise<string>}
     */
    async readVersionContent({ agentId, name, versionId, timeoutMs: callTimeoutMs }) {
      const response = await call("skills.workshop.read", { agentId: safeAgentId(agentId), name: requireString(name, "skill name"), versionId: requireString(versionId, "version id") }, ["operator.read"], callTimeoutMs);
      if (typeof response?.content !== "string") throw workshopError("workshop_bad_response", "OpenClaw Skill Workshop returned no version content");
      return response.content;
    },

    /**
     * Restore an archived skill from one version (operator.admin). The host does not check whether
     * the name is live again: callers check right before.
     * @param {{agentId: string, name: string, versionId: string}} input
     * @returns {Promise<{changeId?: string, versionId?: string}>}
     */
    async restoreSkill({ agentId, name, versionId }) {
      const response = await call(
        "skills.workshop.restore",
        { agentId: safeAgentId(agentId), name: requireString(name, "skill name"), versionId: requireString(versionId, "version id") },
        ["operator.admin"],
      );
      const change = response?.change;
      return {
        ...(typeof change?.id === "string" && change.id ? { changeId: change.id } : {}),
        ...(typeof change?.versionId === "string" && change.versionId ? { versionId: change.versionId } : {}),
      };
    },

    /**
     * Apply a draft PLUR1BUS did not write (operator.admin). The host applies the draft over the live skill
     * without a base check; the caller owns that check.
     * @param {{agentId: string, name: string, draftId: string}} input
     * @returns {Promise<{changes: object[]}>}
     */
    async applyForeignDraft({ agentId, name, draftId }) {
      const response = await call(
        "skills.workshop.applyDraft",
        { agentId: safeAgentId(agentId), name: requireString(name, "skill name"), draftId: requireString(draftId, "draft id") },
        ["operator.admin"],
      );
      return { changes: Array.isArray(response?.changes) ? response.changes : [] };
    },

    /**
     * Discard a draft PLUR1BUS did not write (operator.admin).
     * @param {{agentId: string, name: string, draftId: string}} input
     * @returns {Promise<{changes: object[]}>}
     */
    async discardForeignDraft({ agentId, name, draftId }) {
      const response = await call(
        "skills.workshop.discardDraft",
        { agentId: safeAgentId(agentId), name: requireString(name, "skill name"), draftId: requireString(draftId, "draft id") },
        ["operator.admin"],
      );
      return { changes: Array.isArray(response?.changes) ? response.changes : [] };
    },

    async rejectProposal({ agentId, proposalId, expectedRevisionHash, inspectedProposal }) {
      const safeAgent = safeAgentId(agentId);
      const safeProposalId = requireString(proposalId, "proposal id");
      const safeRevisionHash = requireRevisionHash(expectedRevisionHash);
      if (!await isProposalsRetired()) {
        try {
          const response = await call(
            "skills.proposals.reject",
            {
              agentId: safeAgent,
              proposalId: safeProposalId,
              expectedRevisionHash: safeRevisionHash,
              reason: "Rejected through the authorized PLUR1BUS Skill Miner review flow.",
            },
            ["operator.admin"],
          );
          return normalizeProposalMutationResult(response);
        } catch (error) {
          if (!isRetiredProposalsError(error)) throw error;
          await markProposalsRetired();
        }
      }
      const inspected = consumeInspectedDraft(inspectedProposal, safeAgent, safeProposalId)
        || await inspectWorkshopDraft({
          agentId: safeAgent,
          proposalId: safeProposalId,
          allowAppliedFallback: false,
        });
      if (inspected.revisionHash !== safeRevisionHash) {
        throw workshopError("workshop_revision_changed", "OpenClaw Skill Workshop draft revision changed");
      }
      await call(
        "skills.workshop.discardDraft",
        {
          agentId: safeAgent,
          name: inspected.skillName,
          draftId: safeProposalId,
        },
        ["operator.admin"],
      );
      return {
        proposalId: safeProposalId,
        status: "rejected",
      };
    },
  };
}
