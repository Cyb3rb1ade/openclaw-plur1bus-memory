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
const WORKSHOP_MAX_DRAFTS = 50;
const WORKSHOP_MAX_SKILL_BYTES = 40_000;

function isRetiredProposalsError(error) {
  return /proposals are retired/i.test(String(error?.message || error || ""));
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

function buildDraftReason(proposal, fallback) {
  const raw = String(proposal?.benefit || proposal?.description || fallback || "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  return raw.slice(0, 240);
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
 * @param {{loadGatewayRuntime?: Function, timeoutMs?: number}} [options]
 * @returns {{createProposal: Function, updateProposal: Function, inspectProposal: Function, applyProposal: Function, rejectProposal: Function}}
 */
export function createOpenClawSkillWorkshopClient(options = {}) {
  const loadGatewayRuntime = options.loadGatewayRuntime || loadOpenClawGatewayRuntime;
  const timeoutMs = Number.isFinite(options.timeoutMs)
    ? Math.max(1, Math.trunc(options.timeoutMs))
    : SKILL_WORKSHOP_TIMEOUT_MS;
  let runtimePromise;
  let proposalsRetired = false;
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

  const call = async (method, params, scopes) => {
    if (!runtimePromise) {
      runtimePromise = Promise.resolve().then(() => loadGatewayRuntime()).catch((error) => {
        runtimePromise = undefined;
        throw error;
      });
    }
    const runtime = await runtimePromise;
    if (typeof runtime?.callGatewayFromCli !== "function") {
      throw new Error("OpenClaw Skill Workshop public Gateway capability unavailable");
    }
    return runtime.callGatewayFromCli(
      method,
      { timeout: String(timeoutMs), json: true },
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

  const stageWorkshopDraft = async ({ agentId, skillName, content, reason, allowExistingLive }) => {
    const namePattern = allowExistingLive ? EXISTING_SKILL_NAME_RE : NEW_SKILL_NAME_RE;
    if (!namePattern.test(skillName)) {
      throw new Error(`OpenClaw Skill Workshop rejected invalid skill name "${skillName}"`);
    }
    const contentBytes = Buffer.byteLength(content, "utf8");
    if (contentBytes > WORKSHOP_MAX_SKILL_BYTES) {
      throw new Error(`OpenClaw Skill Workshop SKILL.md exceeds ${WORKSHOP_MAX_SKILL_BYTES} bytes (${contentBytes})`);
    }
    const list = await call("skills.workshop.list", { agentId }, ["operator.read"]);
    const rootDir = resolve(requireString(list?.root, "workshop root"));
    const drafts = Array.isArray(list?.drafts) ? list.drafts : [];
    if (drafts.length >= WORKSHOP_MAX_DRAFTS) {
      throw new Error(`OpenClaw Skill Workshop draft queue is full (${WORKSHOP_MAX_DRAFTS} pending drafts)`);
    }
    const skills = Array.isArray(list?.skills) ? list.skills : [];
    const liveExists = skills.some((entry) => entry?.name === skillName);
    if (!allowExistingLive && liveExists) {
      throw new Error(`OpenClaw Skill Workshop skill "${skillName}" already exists`);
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
      throw error;
    }
    return {
      proposalId: draftId,
      revisionHash: sha256Hex(content),
      status: "pending",
      skillName,
    };
  };

  const inspectWorkshopDraft = async ({ agentId, proposalId, skillName: expectedSkillName, allowAppliedFallback = false }) => {
    const list = await call("skills.workshop.list", { agentId }, ["operator.read"]);
    const rootDir = resolve(requireString(list?.root, "workshop root"));
    const drafts = Array.isArray(list?.drafts) ? list.drafts : [];
    const skills = Array.isArray(list?.skills) ? list.skills : [];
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
          };
        }
      }
      throw new Error(`OpenClaw Skill Workshop draft "${proposalId}" not found`);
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
    };
  };

  return {
    async updateProposal({ agentId, proposal }) {
      const safeAgent = safeAgentId(agentId);
      if (!proposal?.updateOf || proposal.agentId !== safeAgent) {
        throw new Error("PLUR1BUS Skill Workshop update requires a same-agent base proposal");
      }
      const skillName = requireString(proposal.skillName, "skill name");
      const current = await call("skills.workshop.read", { agentId: safeAgent, name: skillName }, ["operator.read"]);
      if ((current?.skillKey || current?.name) !== skillName || typeof current?.content !== "string" || !current.content.trim()) {
        throw new Error("OpenClaw Skill Workshop returned invalid current skill content");
      }
      const baseContentHash = sha256Hex(current.content);
      const content = `${current.content}\n\n## PLUR1BUS extension\n\n${requireString(proposal.instructions, "extension instructions")}\n`;
      if (!proposalsRetired) {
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
          proposalsRetired = true;
        }
      }
      const published = await stageWorkshopDraft({
        agentId: safeAgent,
        skillName,
        content,
        reason: buildDraftReason(proposal, proposalEvidenceSummary(proposal)),
        allowExistingLive: true,
      });
      const latest = await call("skills.workshop.read", { agentId: safeAgent, name: skillName }, ["operator.read"]);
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
      if (!proposalsRetired) {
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
          proposalsRetired = true;
        }
      }
      return stageWorkshopDraft({
        agentId: safeAgent,
        skillName,
        content: renderWorkshopDraftSkillMd(proposal, skillName),
        reason: buildDraftReason(proposal, proposalEvidenceSummary(proposal)),
        allowExistingLive: false,
      });
    },

    async inspectProposal({ agentId, proposalId, skillName }) {
      const safeAgent = safeAgentId(agentId);
      const safeProposalId = requireString(proposalId, "proposal id");
      if (!proposalsRetired) {
        try {
          const response = await call(
            "skills.proposals.inspect",
            { agentId: safeAgent, proposalId: safeProposalId },
            ["operator.read"],
          );
          return normalizeProposalReadResult(response);
        } catch (error) {
          if (!isRetiredProposalsError(error)) throw error;
          proposalsRetired = true;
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
      if (!proposalsRetired) {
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
          proposalsRetired = true;
        }
      }
      const inspected = consumeInspectedDraft(inspectedProposal, safeAgent, safeProposalId)
        || await inspectWorkshopDraft({
          agentId: safeAgent,
          proposalId: safeProposalId,
          allowAppliedFallback: false,
        });
      if (inspected.revisionHash !== safeRevisionHash) {
        throw new Error("OpenClaw Skill Workshop draft revision changed");
      }
      if (expectedOperation === "create" && inspected.liveSkills.some((entry) => entry?.name === inspected.skillName)) {
        throw new Error(`OpenClaw Skill Workshop skill "${inspected.skillName}" already exists`);
      }
      if (expectedBaseContentHash !== undefined) {
        const expectedBase = requireRevisionHash(expectedBaseContentHash);
        const live = await call(
          "skills.workshop.read",
          { agentId: safeAgent, name: inspected.skillName },
          ["operator.read"],
        );
        if (typeof live?.content !== "string" || sha256Hex(live.content) !== expectedBase) {
          throw new Error("OpenClaw Skill Workshop update base content changed");
        }
      } else if (expectedOperation === "update") {
        // Pre-v7.23.4 pending update proposals do not carry baseContentHash;
        // verify the live target skill exists without crashing on undefined.
        if (!inspected.liveSkills.some((entry) => entry?.name === inspected.skillName)) {
          throw new Error(`OpenClaw Skill Workshop skill "${inspected.skillName}" not found for update`);
        }
      }
      await call(
        "skills.workshop.applyDraft",
        {
          agentId: safeAgent,
          name: inspected.skillName,
          draftId: safeProposalId,
        },
        ["operator.admin"],
      );
      return {
        proposalId: safeProposalId,
        status: "applied",
        targetSkillFile: resolveInside(inspected.rootDir, inspected.skillName, WORKSHOP_SKILL_FILE),
      };
    },

    async rejectProposal({ agentId, proposalId, expectedRevisionHash, inspectedProposal }) {
      const safeAgent = safeAgentId(agentId);
      const safeProposalId = requireString(proposalId, "proposal id");
      const safeRevisionHash = requireRevisionHash(expectedRevisionHash);
      if (!proposalsRetired) {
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
          proposalsRetired = true;
        }
      }
      const inspected = consumeInspectedDraft(inspectedProposal, safeAgent, safeProposalId)
        || await inspectWorkshopDraft({
          agentId: safeAgent,
          proposalId: safeProposalId,
          allowAppliedFallback: false,
        });
      if (inspected.revisionHash !== safeRevisionHash) {
        throw new Error("OpenClaw Skill Workshop draft revision changed");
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
