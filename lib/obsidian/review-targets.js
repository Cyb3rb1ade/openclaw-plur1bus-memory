import { normalizeWorkspaceTarget } from "../memory-request-context.js";
import { resolveCommandVaultPath } from "../obsidian-control-room.js";
import { uniqueConfirmedVaultWorkspace } from "../obsidian-vault-authority.js";
import { configAgentId } from "../featureModels.js";
import { canonicalPath, workspaceEntryAgent, workspaceEntryPath } from "./safe-paths.js";

// An entry without an agent carries its workspace id here. That is not a
// configured agent name, so only its exact spelling matches.
const isAgent = ({ agentId }, name) => agentId === name || agentId === configAgentId(name);

/** Apply the operator's agent, workspace and label filters. */
export function matchesWorkspace(workspace, options) {
  const agentFilter = typeof options.agentId === "string" ? options.agentId.trim() : "";
  if (agentFilter && !isAgent(workspace, agentFilter)) return false;
  const filter = options.workspace || options.workspaceId;
  if (!filter || workspace.workspaceId === filter || workspace.label === filter
      || (options.workspace && isAgent(workspace, filter))) return true;
  try {
    return normalizeWorkspaceTarget(workspace.workspaceId) === normalizeWorkspaceTarget(filter);
  } catch {
    return false; // Labels need not be workspace principals.
  }
}

const entryWorkspace = entry => entry.workspace_id || entry.workspaceId || entry.id || entry.name;

/** Check a protected receipt again directly before a change. */
export function hasRequiredReviewOwner(target, baseDbPath) {
  if (!target.requiresOwner) return true;
  const owner = baseDbPath ? uniqueConfirmedVaultWorkspace(baseDbPath, target.path) : null;
  return owner?.agentId === target.agentId && owner.workspaceId === target.workspaceId;
}

/**
 * Resolve every review partition the configuration, the host and protected
 * receipts can lead to. This never writes. The physical vault is selected
 * by the same resolver as the chat commands.
 *
 * Several routes can reach one partition. Whether it needs a unique owner
 * depends on the destination, never on the route: an entry without an agent
 * leaves its folder unassigned for everyone who is not declared for it.
 *
 * @param {Object} cfg - Normalized bridge configuration.
 * @param {Object[]} mirrors - Configured workspaces with a directory of their own.
 * @param {Object} options - Filters, baseDbPath, reviewWorkspaceIdentity, reviewAgentIds, canContinue.
 * @returns {Promise<{targets: Array<{agentId: string, workspaceId: string, path: string, label: string|undefined, requiresOwner: boolean}>, errors: number}>}
 */
export async function collectReviewTargets(cfg, mirrors, options) {
  const canContinue = options.canContinue ?? (() => true);
  const hostIdentity = options.reviewWorkspaceIdentity;
  const agentFilter = typeof options.agentId === "string" ? options.agentId.trim() : "";
  const globalVault = canonicalPath(cfg.vaultPath);
  const entries = cfg.workspaces.map(entry => ({
    agentId: workspaceEntryAgent(entry), workspaceId: entryWorkspace(entry), label: entry.label, path: canonicalPath(workspaceEntryPath(entry)),
  }));
  const keyOf = (agentId, workspaceId, path) => JSON.stringify([agentId, workspaceId, path]);
  const declared = new Set();
  const sharedPaths = new Map(); // folder -> workspaces it is reserved for, "" for any
  const sharedWorkspaces = new Set();
  const targets = new Map();
  let errors = 0;
  for (const { agentId, workspaceId, path } of entries) {
    try {
      if (agentId) {
        if (workspaceId && (globalVault || path)) declared.add(keyOf(agentId, normalizeWorkspaceTarget(workspaceId), globalVault || path));
      } else if (globalVault && workspaceId) {
        // A global vault is the destination even if this entry mirrors elsewhere.
        sharedWorkspaces.add(normalizeWorkspaceTarget(workspaceId));
      } else if (path) {
        const reserved = sharedPaths.get(path) ?? new Set();
        sharedPaths.set(path, reserved);
        reserved.add(workspaceId ? normalizeWorkspaceTarget(workspaceId) : "");
      }
    } catch {
      errors++; // An invalid ID cannot declare or release anything.
    }
  }
  const add = ({ agentId, workspaceId, path, label }, { byOwner = false, hostDir = "" } = {}) => {
    if (!agentId || !workspaceId || !path) return;
    const key = keyOf(agentId, workspaceId, path);
    // Host and configuration contradict each other. Leave the bundle open.
    const reserved = sharedPaths.get(path);
    // An entry named like the agent is its own, as in the chat's selection.
    if (reserved && !declared.has(key) && !["", workspaceId, normalizeWorkspaceTarget(agentId)].some(id => reserved.has(id))) return;
    const target = targets.get(key) ?? { agentId, workspaceId, path, label, shared: false, identified: false };
    target.identified ||= !byOwner;
    target.shared ||= Boolean(reserved)
      || (path === globalVault && (sharedWorkspaces.has(workspaceId) || (hostDir !== "" && sharedPaths.has(hostDir))));
    targets.set(key, target);
  };
  const attempt = async route => {
    if (!canContinue()) return;
    try { await route(); } catch { errors++; }
  };
  const vaultOf = (agentId, workspaceId, workspaceDir) =>
    canonicalPath(resolveCommandVaultPath(cfg, { agentId, workspaceKey: workspaceId, workspaceDir }));

  const fromConfig = workspace => attempt(() => {
    const workspaceId = normalizeWorkspaceTarget(workspace.workspaceId);
    add({ ...workspace, workspaceId, path: vaultOf(workspace.agentId, workspaceId, workspace.path) });
  });
  const fromHost = workspace => hostIdentity && attempt(async () => {
    const host = await hostIdentity(workspace);
    const workspaceId = typeof host === "string" ? host : host?.workspaceIdentity;
    if (!canContinue() || !workspaceId) return;
    // A declared label selects only its own partition. The actual host
    // identity can still be selected independently by ID.
    const label = workspace.implicitWorkspace || workspaceId === normalizeWorkspaceTarget(workspace.workspaceId)
      ? workspace.label : undefined;
    if (!matchesWorkspace({ ...workspace, label, workspaceId }, options)) return;
    add({ agentId: workspace.agentId, workspaceId, label, path: vaultOf(workspace.agentId, workspaceId, host.workspaceDir ?? workspace.path) },
      { hostDir: canonicalPath(host.workspaceDir) });
  });
  const fromReceipt = (path, { workspaceId, label } = {}) => attempt(() => {
    const owner = options.baseDbPath && path ? uniqueConfirmedVaultWorkspace(options.baseDbPath, path) : null;
    if (!owner || (workspaceId && owner.workspaceId !== normalizeWorkspaceTarget(workspaceId))) return;
    if (matchesWorkspace({ ...owner, label }, options)) add({ ...owner, label, path }, { byOwner: true });
  });

  for (const mirror of mirrors) {
    // Never substitute a guessed agent for an explicit receipt.
    if (mirror.implicitAgent || (agentFilter && !isAgent(mirror, agentFilter))) continue;
    // A configured partition can outlive a change of the host directory.
    if (matchesWorkspace(mirror, options) && (!mirror.implicitWorkspace || !hostIdentity)) await fromConfig(mirror);
    // A mirror ID cannot select or exclude the host's actual partition.
    await fromHost(mirror);
  }
  for (const entry of entries) {
    if (!entry.agentId) {
      if (!globalVault) await fromReceipt(entry.path, entry);
      else if (entry.label && (options.workspace || options.workspaceId) === entry.label
          && (entry.workspaceId || entry.path === globalVault)) await fromReceipt(globalVault, entry);
    } else if (!entry.path && (!agentFilter || isAgent(entry, agentFilter))) {
      // Review-only entries have no mirror.
      if (entry.workspaceId && globalVault && matchesWorkspace(entry, options)) await fromConfig({ ...entry, path: globalVault });
      await fromHost({ ...entry, path: undefined, implicitWorkspace: !entry.workspaceId });
    }
  }
  if (globalVault) await fromReceipt(globalVault);
  else if (hostIdentity && options.reviewAgentIds) {
    // Chat falls back to the host directory of an agent without any entry.
    const known = new Set(entries.map(entry => entry.agentId));
    await attempt(async () => {
      for (const agentId of options.reviewAgentIds()) {
        if (!known.has(agentId) && (!agentFilter || isAgent({ agentId }, agentFilter))) await fromHost({ agentId, implicitWorkspace: true });
      }
    });
  }
  return {
    errors,
    targets: [...targets].map(([key, { shared, identified, ...target }]) => ({
      ...target, requiresOwner: !declared.has(key) && (shared || !identified),
    })),
  };
}
