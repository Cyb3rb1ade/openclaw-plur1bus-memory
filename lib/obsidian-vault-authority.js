/** Protected, owner-partitioned vault confirmation receipts. */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { removeTmpOnErrorSync } from "./atomic-file.js";
import { withRegistryLock } from "./registry-lock.js";
import { normalizeWorkspaceTarget, workspacePoolKey } from "./memory-request-context.js";
import { parseObsidianCommandPlan } from "./obsidian-mutation-policy.js";
import { resolveInside, safeAgentId } from "./sql-safety.js";

/**
 * Compute the canonical digest used to bind protected vault confirmations.
 *
 * @param {string} vaultPath Existing vault directory.
 * @returns {string} SHA-256 digest of the canonical vault path.
 */
export function ownedVaultDigest(vaultPath) {
  return createHash("sha256").update(realpathSync(vaultPath), "utf8").digest("hex");
}

function receiptPath({ baseDbPath, memoryCtx, vaultPath }) {
  const agentId = safeAgentId(memoryCtx?.agentId);
  const workspaceIdentity = String(memoryCtx?.workspaceIdentity || memoryCtx?.workspaceId || "");
  if (!workspaceIdentity) throw new Error("Vault confirmation requires workspace identity");
  const base = resolveInside(baseDbPath);
  return resolveInside(
    base,
    ".plur1bus-authority",
    "obsidian-vaults",
    agentId,
    workspacePoolKey(workspaceIdentity),
    `${ownedVaultDigest(vaultPath)}.json`,
  );
}

/**
 * Persist a protected vault confirmation only after an external one-time
 * confirmation primitive has validated the exact identity/scope/digest.
 */
export function recordOwnedVaultConfirmation({
  baseDbPath,
  memoryCtx,
  vaultPath,
  confirmationValidated,
  confirmationNonce,
} = {}) {
  if (confirmationValidated !== true
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(confirmationNonce || ""))) {
    throw new Error("Bound vault confirmation required");
  }
  const path = receiptPath({ baseDbPath, memoryCtx, vaultPath });
  mkdirSync(dirname(path), { recursive: true });
  const receipt = {
    version: 1,
    agentId: memoryCtx.agentId,
    workspaceIdentity: memoryCtx.workspaceIdentity || memoryCtx.workspaceId,
    vaultDigest: ownedVaultDigest(vaultPath),
    confirmationNonce,
    confirmedAt: new Date().toISOString(),
  };
  return withRegistryLock(resolveInside(dirname(path), "confirmation.lock"), () => {
    const previous = readReceipt(path, true);
    if (previous !== null) {
      if (!matchesReceipt(previous, memoryCtx, receipt.vaultDigest)) throw new Error("Vault confirmation owner mismatch");
      receipt.reconfirmedAt = receipt.confirmedAt;
      if (confirmationTime(previous) <= Date.parse(receipt.confirmedAt)) receipt.confirmedAt = previous.confirmedAt;
    }
    const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
    removeTmpOnErrorSync(temporary, () => {
      writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      renameSync(temporary, path);
    });
    return { confirmed: true, path, vaultDigest: receipt.vaultDigest };
  });
}

function readReceipt(path, optional = false) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch (error) {
    if (optional && error.code === "ENOENT") return null;
  }
  throw new Error("Cannot read vault confirmation");
}

function matchesReceipt(receipt, owner, digest) {
  return receipt.version === 1 && receipt.agentId === owner.agentId
    && receipt.workspaceIdentity === (owner.workspaceIdentity || owner.workspaceId)
    && receipt.vaultDigest === digest;
}

function confirmationTime({ confirmedAt }) {
  if (typeof confirmedAt !== "string") return NaN;
  const normalized = confirmedAt.replace(/(T\d\d:\d\d:\d\d)Z$/, "$1.000Z");
  const time = Date.parse(normalized);
  return Number.isFinite(time) && new Date(time).toISOString() === normalized ? time : NaN;
}

/** Return true only for an exact owner/workspace/vault protected receipt. */
/**
 * Explain a vault confirmation check without revealing its scope.
 *
 * A confirmation that is not honoured used to surface as a bare false. Three
 * independent bindings decide it -- agent, workspace identity, vault digest --
 * plus whether the receipt exists and parses at all, so an operator (or a test
 * harness) could not tell a missing receipt from one bound to another vault.
 *
 * Every value returned is a boolean or an irreversible fingerprint: no path,
 * identity or digest leaves this function.
 *
 * @returns {{
 *   confirmed: boolean,
 *   scopeFingerprint: string,
 *   scopeResolvable: boolean,
 *   receiptExists: boolean,
 *   receiptParsed: boolean,
 *   versionMatch: boolean,
 *   agentMatch: boolean,
 *   workspaceMatch: boolean,
 *   vaultDigestMatch: boolean,
 * }}
 */
export function describeOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath } = {}) {
  const result = {
    confirmed: false,
    scopeFingerprint: "",
    scopeResolvable: false,
    receiptExists: false,
    receiptParsed: false,
    versionMatch: false,
    agentMatch: false,
    workspaceMatch: false,
    vaultDigestMatch: false,
  };
  let path;
  let expectedDigest;
  try {
    path = receiptPath({ baseDbPath, memoryCtx, vaultPath });
    expectedDigest = ownedVaultDigest(vaultPath);
  } catch {
    return Object.freeze(result);
  }
  result.scopeResolvable = true;
  result.scopeFingerprint = `sha256:${createHash("sha256").update(JSON.stringify({
    baseDbRoot: String(resolveInside(baseDbPath)),
    agentId: safeAgentId(memoryCtx?.agentId),
    workspaceIdentity: String(memoryCtx?.workspaceIdentity || memoryCtx?.workspaceId || ""),
    vaultDigest: expectedDigest,
  }), "utf8").digest("hex")}`;
  result.receiptExists = existsSync(path);
  if (!result.receiptExists) return Object.freeze(result);
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(path, "utf8"));
    result.receiptParsed = true;
  } catch {
    return Object.freeze(result);
  }
  result.versionMatch = receipt?.version === 1;
  result.agentMatch = receipt?.agentId === memoryCtx.agentId;
  result.workspaceMatch = receipt?.workspaceIdentity === (memoryCtx.workspaceIdentity || memoryCtx.workspaceId);
  result.vaultDigestMatch = receipt?.vaultDigest === expectedDigest;
  result.confirmed = result.versionMatch && result.agentMatch && result.workspaceMatch && result.vaultDigestMatch;
  return Object.freeze(result);
}

export function isOwnedVaultConfirmed(scope = {}) {
  return describeOwnedVaultConfirmation(scope).confirmed;
}

/**
 * Whether the agent of a configured workspace confirmed its vault. The chat
 * files the receipt under the folder the host gives the agent, which is not
 * the id of the entry when the vault lies elsewhere. Both count, each only for
 * this agent and this vault.
 *
 * @param {{agentId: string, workspaceId: string, path: string}} workspace
 * @param {{baseDbPath: string, hostIdentity?: () => string}} options
 *   `hostIdentity` names the workspace the chat acts in, "" when unknown.
 * @returns {boolean}
 */
export function isServiceVaultConfirmed({ agentId, workspaceId, path }, { baseDbPath, hostIdentity }) {
  const confirmed = (workspaceIdentity) => isOwnedVaultConfirmed({ baseDbPath, memoryCtx: { agentId, workspaceIdentity }, vaultPath: path });
  const entryIdentity = normalizeWorkspaceTarget(workspaceId, "Obsidian service workspace");
  if (confirmed(entryIdentity)) return true;
  const chatIdentity = hostIdentity?.();
  return Boolean(chatIdentity) && chatIdentity !== entryIdentity && confirmed(chatIdentity);
}

/**
 * One policy builder for every vault write without a chat command (bridge
 * service, discover-semantic-links cron, maintenance scripts): the exact
 * workspace identity, the bridge's mode/dryRun/allowWrite, and the receipt for
 * this vault. The identity stays that of the entry, whichever receipt counts:
 * mirror notes and dashboards are written under it.
 *
 * @param {{agentId: string, workspaceId: string, path: string}} workspace
 * @param {{baseDbPath: string, bridge?: object, plan?: string[], actionConfirmed?: boolean, dashboardService?: boolean, hostIdentity?: () => string}} options
 *   `bridge` is the plugin's `obsidianBridge` configuration, `hostIdentity` see {@link isServiceVaultConfirmed}.
 * @returns {object} Mutation policy, closed unless every gate is open.
 */
export function serviceVaultPolicy(workspace, { baseDbPath, bridge = {}, plan = ["dashboards", "build"], actionConfirmed, dashboardService, hostIdentity } = {}) {
  const workspaceIdentity = normalizeWorkspaceTarget(workspace.workspaceId, "Obsidian service workspace");
  const memoryCtx = { agentId: workspace.agentId, workspaceIdentity, workspaceId: workspaceIdentity };
  return parseObsidianCommandPlan(plan, {
    dashboardService,
    memoryCtx,
    baseDbPath,
    mode: bridge.mode,
    dryRun: bridge.dryRun,
    allowWrite: bridge.allowWrite,
    vaultConfirmed: isServiceVaultConfirmed(workspace, { baseDbPath, hostIdentity }),
    ...(actionConfirmed === undefined ? {} : { actionConfirmed }),
  }).mutationPolicy;
}

/** Resolve a standalone vault only when exactly one protected partition confirms it. */
export function uniqueConfirmedVaultWorkspace(baseDbPath, vaultPath) {
  try {
    const root = resolveInside(baseDbPath, ".plur1bus-authority", "obsidian-vaults");
    if (!existsSync(root)) return null;
    const digest = ownedVaultDigest(vaultPath);
    const filename = digest + ".json";
    let owner = null;
    for (const agent of readdirSync(root, { withFileTypes: true })) {
      if (!agent.isDirectory()) continue;
      const agentId = safeAgentId(agent.name);
      const dir = resolveInside(root, agentId);
      for (const partition of readdirSync(dir, { withFileTypes: true })) {
        if (!partition.isDirectory()) continue;
        const path = resolveInside(dir, partition.name, filename);
        const receipt = readReceipt(path, true);
        if (!receipt) continue;
        const { workspaceIdentity } = receipt;
        if (owner || !workspaceIdentity || workspacePoolKey(workspaceIdentity) !== partition.name
            || !matchesReceipt(receipt, { agentId, workspaceIdentity }, digest)) return null;
        owner = { agentId, workspaceId: workspaceIdentity, path: vaultPath };
      }
    }
    return owner;
  } catch {
    // Missing or unreadable evidence cannot establish a unique owner.
    return null;
  }
}

/** Earliest eligible legacy bundle time, only for a single protected vault receipt. */
export function soleVaultConfirmationTime(policy, vaultPath) {
  const path = receiptPath({ baseDbPath: policy.baseDbPath, memoryCtx: policy, vaultPath });
  let names;
  try {
    names = readdirSync(dirname(path)).filter(name => name.endsWith(".json"));
  } catch (error) {
    if (error.code === "ENOENT") return NaN;
    throw new Error("Cannot list vault confirmations");
  }
  if (names.length !== 1 || names[0] !== basename(path)) return NaN;
  const receipt = readReceipt(path);
  return matchesReceipt(receipt, policy, ownedVaultDigest(vaultPath)) ? confirmationTime(receipt) : NaN;
}
