import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createOpenClawSkillWorkshopClient } from "../../lib/setup/skill-workshop-plugin-runtime.js";

/** Wording of the 2026.12.4 host (extensions/skill-workshop/index.js:110), used verbatim by the queue-full tests. */
export const HOST_QUEUE_FULL_TEXT = "50 drafts are already waiting for review. Save nothing; the user reviews drafts with /learn drafts.";

const RETIRED_ERROR = "Skill Workshop proposals are retired. Workshop changes apply immediately and are undoable: use skills.workshop.list/changes/read/archive/restore (CLI: openclaw skills workshop ...).";

/**
 * Fake OpenClaw 2026.12 Skill Workshop gateway with a real draft directory.
 * Live skills and archive versions live in memory; drafts are directories under
 * `<rootDir>/.drafts` because the PLUR1BUS client writes them itself.
 * @param {{rootDir: string, live?: Record<string,string>, archived?: Record<string, Array<{id?: string, content?: string}>>, extraDrafts?: number, mode?: string, onCall?: Function}} options
 * @returns {{client: object, calls: Array<{method: string, params: object}>, live: Map<string,string>, archived: Map<string, Array<object>>, methods: () => string[], count: (method: string) => number, runtime: object, rootDir: string, setOnCall: (fn: Function|null) => void, extraDrafts: {count: number}}}
 */
export function createFakeWorkshopHost({ rootDir, live = {}, archived = {}, extraDrafts = 0, mode = "auto", onCall = null, runtime = null, clientOptions = {} }) {
  mkdirSync(rootDir, { recursive: true });
  const liveSkills = new Map(Object.entries(live));
  const archive = new Map(Object.entries(archived).map(([name, versions]) => [
    name,
    versions.map((version, index) => ({
      id: version.id || `v-${name}-${index + 1}`,
      action: version.action || "archive",
      createdAtMs: version.createdAtMs || 1_000 + index,
      content: version.content ?? `# ${name}\n`,
    })),
  ]));
  const calls = [];
  const draftTimes = new Map();
  /** Change feed rows (any order); `skills.workshop.changes` returns them newest first, at most `limit`. */
  const feed = [];
  /** Per-skill `updatedAtMs` the list reports. */
  const skillUpdatedAt = new Map();
  const extra = { count: extraDrafts };
  let hook = onCall;
  let changeSeq = 0;

  const draftsOnDisk = () => {
    const draftsRoot = join(rootDir, ".drafts");
    if (!existsSync(draftsRoot)) return [];
    return readdirSync(draftsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(draftsRoot, entry.name, "SKILL.md")))
      .map((entry) => {
        const content = readFileSync(join(draftsRoot, entry.name, "SKILL.md"), "utf8");
        const nameMatch = content.match(/^name:\s*([^\r\n]+)$/m);
        const reasonFile = join(draftsRoot, entry.name, ".reason");
        const reason = existsSync(reasonFile) ? readFileSync(reasonFile, "utf8").trim() : "";
        return {
          id: entry.name,
          skillName: nameMatch ? nameMatch[1].trim() : entry.name,
          summary: reason || "draft",
          createdAtMs: draftTimes.get(entry.name) ?? Math.trunc(statSync(join(draftsRoot, entry.name, "SKILL.md")).mtimeMs),
        };
      });
  };
  const virtualDrafts = () => Array.from({ length: extra.count }, (_, index) => ({
    id: `foreign-draft-${index + 1}`, skillName: `foreign-skill-${index + 1}`, summary: "foreign", createdAtMs: 1,
  }));
  const nextChange = (skillName, action, extraFields = {}) => ({
    id: `change-${++changeSeq}`, skillName, action, actor: "user", createdAtMs: Date.now(), ...extraFields,
  });

  const callGateway = async (method, _cliOptions, params, meta) => {
    calls.push({ method, params, scopes: meta?.scopes });
    if (hook) {
      const injected = await hook(method, params);
      if (injected !== undefined) return injected;
    }
    if (method.startsWith("skills.proposals.")) throw new Error(RETIRED_ERROR);
    switch (method) {
      case "skills.workshop.list":
        return {
          agentId: params.agentId,
          mode,
          root: rootDir,
          skills: [...liveSkills.keys()].map((name) => ({ name, description: "live", ...(skillUpdatedAt.has(name) ? { updatedAtMs: skillUpdatedAt.get(name) } : {}) })),
          archived: [...archive.entries()].map(([name, versions]) => ({
            name,
            live: liveSkills.has(name),
            versions: versions.map(({ id, action, createdAtMs }) => ({ id, action, createdAtMs })).reverse(),
          })),
          drafts: [...draftsOnDisk(), ...virtualDrafts()],
        };
      case "skills.workshop.read": {
        if (params.draftId) {
          const file = join(rootDir, ".drafts", params.draftId, "SKILL.md");
          if (!existsSync(file)) throw new Error(`No draft "${params.draftId}".`);
          return { name: params.name, filePath: "SKILL.md", content: readFileSync(file, "utf8"), files: ["SKILL.md"] };
        }
        if (params.versionId) {
          const version = (archive.get(params.name) || []).find((entry) => entry.id === params.versionId);
          if (!version) throw new Error(`No version "${params.versionId}".`);
          return { name: params.name, filePath: "SKILL.md", content: version.content, files: ["SKILL.md"] };
        }
        if (liveSkills.has(params.name)) {
          return { name: params.name, filePath: "SKILL.md", content: liveSkills.get(params.name), files: ["SKILL.md"] };
        }
        if ((archive.get(params.name) || []).length > 0) {
          throw new Error(`Skill "${params.name}" is archived. Restore it first with action=restore name=${params.name}.`);
        }
        throw new Error(`No workshop skill named "${params.name}". Call action=list to see skills, or action=create to add one.`);
      }
      case "skills.workshop.applyDraft": {
        const draftDir = join(rootDir, ".drafts", params.draftId);
        if (!existsSync(draftDir)) throw new Error(`No draft "${params.draftId}".`);
        const content = readFileSync(join(draftDir, "SKILL.md"), "utf8");
        const existed = liveSkills.has(params.name);
        liveSkills.set(params.name, content);
        mkdirSync(join(rootDir, params.name), { recursive: true });
        writeFileSync(join(rootDir, params.name, "SKILL.md"), content, "utf8");
        rmSync(draftDir, { recursive: true, force: true });
        return { changes: [nextChange(params.name, existed ? "write_file" : "create", { versionId: `ver-${changeSeq + 1}` })] };
      }
      case "skills.workshop.discardDraft": {
        const draftDir = join(rootDir, ".drafts", params.draftId);
        if (!existsSync(draftDir)) throw new Error(`No draft "${params.draftId}".`);
        rmSync(draftDir, { recursive: true, force: true });
        return { changes: [] };
      }
      case "skills.workshop.archive": {
        if (!liveSkills.has(params.name)) {
          throw new Error((archive.get(params.name) || []).length > 0
            ? `Skill "${params.name}" is archived. Restore it first with action=restore name=${params.name}.`
            : `No workshop skill named "${params.name}". Call action=list to see skills, or action=create to add one.`);
        }
        const content = liveSkills.get(params.name);
        liveSkills.delete(params.name);
        rmSync(join(rootDir, params.name), { recursive: true, force: true });
        const versions = archive.get(params.name) || [];
        const versionId = `ver-${changeSeq + 1}`;
        versions.push({ id: versionId, action: "archive", createdAtMs: Date.now(), content });
        archive.set(params.name, versions);
        return { change: nextChange(params.name, "archive", { versionId, summary: `archived: ${params.reason || ""}` }) };
      }
      case "skills.workshop.restore": {
        const versions = archive.get(params.name) || [];
        const version = params.versionId ? versions.find((entry) => entry.id === params.versionId) : versions[versions.length - 1];
        if (!version) throw new Error(`No archived version for "${params.name}".`);
        liveSkills.set(params.name, version.content);
        return { change: nextChange(params.name, "restore", { versionId: version.id, summary: "restored from archive" }) };
      }
      case "skills.workshop.changes": {
        const limit = Number.isFinite(params.limit) ? params.limit : 100;
        const sorted = [...feed]
          .map((row, index) => ({ row, index }))
          .sort((a, b) => b.row.createdAtMs - a.row.createdAtMs || b.index - a.index)
          .map(({ row }) => row);
        return { changes: sorted.filter((row) => params.beforeMs === undefined || row.createdAtMs < params.beforeMs).slice(0, limit) };
      }
      default:
        throw new Error(`Unexpected method: ${method}`);
    }
  };

  const hostRuntime = runtime || { callGatewayFromCli: callGateway };
  const client = createOpenClawSkillWorkshopClient({ loadGatewayRuntime: async () => hostRuntime, ...clientOptions });
  return {
    client,
    calls,
    live: liveSkills,
    archived: archive,
    rootDir,
    runtime: hostRuntime,
    callGateway,
    extraDrafts: extra,
    feed,
    skillUpdatedAt,
    draftTimes,
    /** Workshop methods in call order; the one-time retired `skills.proposals.*` probe is left out (see `probes`). */
    methods: () => calls.filter((entry) => !entry.method.startsWith("skills.proposals.")).map((entry) => entry.method.replace("skills.workshop.", "")),
    probes: () => calls.filter((entry) => entry.method.startsWith("skills.proposals.")).length,
    count: (method) => calls.filter((entry) => entry.method === method || entry.method === `skills.workshop.${method}`).length,
    setOnCall: (fn) => { hook = fn; },
  };
}
