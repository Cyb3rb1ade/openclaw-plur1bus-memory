/**
 * Protected Obsidian review authority.
 *
 * Vault artifacts are display-only. Authoritative payload, approval, and apply
 * state is stored below baseDbPath, partitioned by validated agent and the
 * collision-resistant canonical workspace key.
 */

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { removeTmpOnErrorSync } from "./atomic-file.js";
import { acquireJobLock, releaseJobLock } from "./job-lock.js";
import { withRegistryLock } from "./registry-lock.js";
import { safeWarn } from "./safe-logging.js";
import { waitForTimeoutSettlement } from "./with-timeout.js";
import { ownedVaultDigest, soleVaultConfirmationTime } from "./obsidian-vault-authority.js";
import { workspacePoolKey } from "./memory-request-context.js";
import { assertMutationAllowed, mutationAllowed, OBSIDIAN_MUTATION_POLICY_KIND } from "./obsidian-mutation-policy.js";
import { resolveInside, safeAgentId, safeUuid } from "./sql-safety.js";

const AUTHORITY_VERSION = 1;
const BUNDLE_RE = /^rb-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function validatePolicyIdentity(policy) {
  if (!policy || policy.kind !== OBSIDIAN_MUTATION_POLICY_KIND || Object.isFrozen(policy) !== true) {
    throw new Error("Obsidian mutation policy required");
  }
  if (!policy.baseDbPath) throw new Error("Protected review authority requires baseDbPath");
  const agentId = safeAgentId(policy.agentId);
  const workspaceIdentity = String(policy.workspaceIdentity || "");
  if (!workspaceIdentity) throw new Error("Protected review authority requires workspace identity");
  return { agentId, workspaceIdentity };
}

function validateBundleId(bundleId) {
  const match = String(bundleId || "").match(BUNDLE_RE);
  if (!match) throw new Error("Invalid protected ReviewBundle ID");
  safeUuid(match[1]);
  return `rb-${match[1].toLowerCase()}`;
}

/** Normalize protected UUIDs only. Legacy timestamp names keep their spelling. */
export function canonicalReviewOperand(value) {
  return BUNDLE_RE.test(value) ? validateBundleId(value) : value;
}

function authorityPaths(policy) {
  return partitionPaths(policy.baseDbPath, validatePolicyIdentity(policy));
}

function partitionPaths(base, { agentId, workspaceIdentity }) {
  const baseDbPath = resolveInside(base);
  const workspaceKey = workspacePoolKey(workspaceIdentity);
  const root = resolveInside(
    baseDbPath,
    ".plur1bus-authority",
    "obsidian-review",
    agentId,
    workspaceKey,
  );
  const bundles = join(root, "bundles");
  return { baseDbPath, root, bundles, agentId, workspaceIdentity, workspaceKey };
}

function envelopeOwnedBy(envelope, paths) {
  return envelope?.authorityVersion === AUTHORITY_VERSION
    && envelope?.owner?.agentId === paths.agentId
    && envelope?.owner?.workspaceIdentity === paths.workspaceIdentity
    && envelope?.owner?.workspaceKey === paths.workspaceKey
    && envelope?.bundle?.bundleId === envelope?.bundleId;
}

function atomicWriteJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  removeTmpOnErrorSync(temp, () => {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    renameSync(temp, path);
  });
}

function readProtected(path, optional = true) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch (error) {
    if (optional && error.code === "ENOENT") return null;
  }
  throw new Error("Cannot read protected ReviewBundle data");
}

// A ticket or update must have positive proof of ownership. An unreadable
// record authorizes neither a deletion nor an overwrite.
function readEnvelope(path) {
  try {
    return readProtected(path);
  } catch {
    return null;
  }
}

function readPointer(paths) {
  const pointer = readProtected(resolveInside(paths.baseDbPath, paths.root, "current-review.json"));
  if (pointer && ((pointer.bundleId !== null && !BUNDLE_RE.test(pointer.bundleId))
      || (pointer.latestBundleId !== undefined && (!BUNDLE_RE.test(pointer.latestBundleId)
        || (pointer.bundleId && pointer.latestBundleId !== pointer.bundleId))))) {
    throw new Error("Invalid protected review pointer");
  }
  return pointer;
}

function recordPath(paths, bundleId) {
  return join(paths.bundles, `${validateBundleId(bundleId)}.json`);
}

/** Serialize synchronous publication and snooze decisions within one owner partition. */
export function withReviewPublication(policy, publish) {
  assertMutationAllowed(policy, "review_write");
  const { root } = authorityPaths(policy);
  mkdirSync(root, { recursive: true });
  return withRegistryLock(resolveInside(root, "publication.lock"), publish);
}

const heldBundles = new WeakMap();

/** Hold the canonical cross-process lock through revalidation, async writes and publication. */
export function lockReviewBundle(policy, bundleId, parent) {
  const paths = authorityPaths(policy);
  const path = resolveInside(paths.baseDbPath, paths.bundles, validateBundleId(bundleId) + ".lock");
  if (parent && heldBundles.get(parent) === path) return { token: parent, release() {} };
  acquireJobLock(path);
  const token = {};
  heldBundles.set(token, path);
  return { token, release() {
    const release = () => { if (heldBundles.delete(token)) releaseJobLock(path); };
    if (token.settlement) token.settlement.then(release, release);
    else release();
  } };
}

// Only UTC timestamps emitted by the review writer (also accept whole seconds).
function creationTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return NaN;
  const normalized = value.length === 20 ? value.slice(0, -1) + ".000Z" : value;
  const time = Date.parse(normalized);
  return Number.isFinite(time) && new Date(time).toISOString() === normalized ? time : NaN;
}

/** Inclusive cutoff for card delivery, redemption and service expiry. */
export function reviewDeadline(bundle, days = 7) {
  return creationTime(bundle?.createdAt) + days * 86_400_000;
}

/** Null preserves tickets when their ownership or current pointer cannot be established. */
export function morningReferenceLive(baseDbPath, owner, morning, days) {
  if (!owner.workspaceIdentity || !BUNDLE_RE.test(morning.bundleId)) return null;
  try {
    const paths = partitionPaths(baseDbPath, {
      agentId: safeAgentId(owner.agentId), workspaceIdentity: owner.workspaceIdentity,
    });
    const envelope = readProtected(recordPath(paths, morning.bundleId));
    if (!envelopeOwnedBy(envelope, paths)) return null;
    const bundle = envelope.bundle.bundle;
    const current = readPointer(paths);
    if (!current) return null;
    if (current.bundleId !== envelope.bundleId) return false;
    const [latest] = rankedBundles(paths, current, "", record => record.bundleId);
    if (latest !== envelope.bundleId) return false;
    if (bundle.status !== "pending_user_review") return false;
    const deadline = reviewDeadline(bundle, days);
    return Number.isFinite(deadline) ? deadline > Date.now() : null;
  } catch {
    return null;
  }
}

// Also recognize tickets issued before deadlines and agent IDs were persisted.
function retireMorningTickets(paths, bundleId) {
  try {
    removeMorningTickets(paths, bundleId);
  } catch {
    // Cleanup cannot undo a completed write. The daily sweep retries it.
    safeWarn(console, "review cleanup", new Error("unavailable"), { agentId: paths.agentId, bundleId });
  }
}

function removeMorningTickets(paths, bundleId) {
  const dir = resolveInside(paths.baseDbPath, "_reviews", "buttons");
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!/^(?:morning-)?[a-f0-9]{64}\.json$/.test(name)) continue;
    const path = resolveInside(dir, name);
    const ticket = readEnvelope(path);
    if (ticket?.morning?.bundleId !== bundleId || (ticket.agentId && ticket.agentId !== paths.agentId)) continue;
    try { unlinkSync(path); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

/**
 * Create an authoritative review bundle owned by one exact agent/workspace.
 *
 * @param {{policy: object, bundle: object, bundleId?: string, morningButtons?: boolean, cooldownAt?: number}} options
 * @returns {{bundleId: string, path: string, bundle: object}}
 */
export function createOwnedReviewBundle({ policy, bundle, bundleId = "", morningButtons = false, cooldownAt } = {}) {
  assertMutationAllowed(policy, "review_write");
  const paths = authorityPaths(policy);
  const id = bundleId ? validateBundleId(bundleId) : `rb-${randomUUID()}`;
  const lock = lockReviewBundle(policy, id);
  try {
    return createLockedBundle(paths, id, bundle, morningButtons, policy, cooldownAt);
  } finally {
    lock.release();
  }
}

function createLockedBundle(paths, id, bundle, morningButtons, policy, cooldownAt) {
  const path = recordPath(paths, id);
  if (existsSync(path)) throw new Error("Protected ReviewBundle already exists");
  const authoritativeBundle = {
    ...(bundle && typeof bundle === "object" ? bundle : {}),
    bundleId: id,
    createdByAgent: paths.agentId,
    workspaceIdentity: paths.workspaceIdentity,
  };
  const envelope = {
    authorityVersion: AUTHORITY_VERSION,
    bundleId: id,
    owner: {
      agentId: paths.agentId,
      workspaceIdentity: paths.workspaceIdentity,
      workspaceKey: paths.workspaceKey,
    },
    bundle: authoritativeBundle,
    publication: { morningButtons, cooldownAt },
  };
  atomicWriteJson(path, envelope);
  recordReviewRoot(paths, authoritativeBundle);
  // The envelope commits the publication. A pointer failure cannot undo it.
  try {
    reconcilePublication(paths, id);
  } catch {
    safeWarn(console, "review publication", new Error("unavailable"), { agentId: paths.agentId, bundleId: id });
  }
  return { bundleId: id, path, bundle: authoritativeBundle };
}

function reviewRootsPath(paths) {
  return resolveInside(paths.baseDbPath, paths.root, "review-roots.json");
}

function reviewRootEntry(record) {
  const entry = {
    createdAt: typeof record?.bundle?.createdAt === "string" ? record.bundle.createdAt : "",
    taskRoots: record?.taskRoots ?? [],
    reviewRoot: typeof record?.maintenance?.config?.reviewRoot === "string" ? record.maintenance.config.reviewRoot : "",
  };
  if (Object.hasOwn(record || {}, "vaultDigest")) {
    entry.hasVaultDigest = true;
    entry.vaultDigest = record.vaultDigest;
  }
  return entry;
}

function readReviewRootsCache(paths) {
  try {
    const raw = readProtected(reviewRootsPath(paths));
    if (raw?.version === 1 && raw.entries && typeof raw.entries === "object" && !Array.isArray(raw.entries)) {
      return raw.entries;
    }
  } catch {
    // Damaged cache falls back to pointer-free isolated bundle reads.
  }
  return null;
}

function recordReviewRoot(paths, record) {
  if (!record?.bundleId) return;
  try {
    mkdirSync(paths.root, { recursive: true });
    withRegistryLock(resolveInside(paths.root, "review-roots.lock"), () => {
      const entries = { ...(readReviewRootsCache(paths) || {}) };
      entries[record.bundleId] = reviewRootEntry(record);
      atomicWriteJson(reviewRootsPath(paths), { version: 1, entries });
    });
  } catch {
    // Derived index is best-effort; reads fall back to isolated bundle inspection.
    safeWarn(console, "review root index", new Error("unavailable"), { agentId: paths.agentId, bundleId: record.bundleId });
  }
}

/**
 * List previously used reviewRoot values for this owner/vault without reading
 * current-review.json or failing on corrupt sibling bundle files.
 *
 * @param {{policy: object, vaultPath?: string}} options
 * @returns {string[]}
 */
export function listKnownReviewRoots({ policy, vaultPath } = {}) {
  if (!policy?.baseDbPath || !policy.workspaceIdentity) return [];
  const paths = authorityPaths(policy);
  const matchesVault = vaultFilter(policy, vaultPath);
  const cached = readReviewRootsCache(paths) || {};
  const roots = new Set();
  for (const name of bundleNames(paths, false)) {
    const id = name.slice(0, -5);
    let entry = cached[id];
    if (!entry || typeof entry !== "object") {
      try {
        const { envelope } = listedEnvelope(paths, name);
        if (!envelopeOwnedBy(envelope, paths)) continue;
        entry = reviewRootEntry(envelope.bundle);
      } catch {
        continue;
      }
    }
    if (!entry.reviewRoot && !entry.taskRoots?.length) continue;
    const candidate = entry.hasVaultDigest
      ? { vaultDigest: entry.vaultDigest, bundle: { createdAt: entry.createdAt } }
      : { bundle: { createdAt: entry.createdAt } };
    if (matchesVault(candidate)) {
      if (entry.reviewRoot) roots.add(entry.reviewRoot);
      for (const root of entry.taskRoots ?? []) roots.add(root);
    }
  }
  return [...roots];
}

function reconcilePublication(paths, publishingId) {
  const current = readPointer(paths);
  const [latest] = rankedBundles(paths, current, "", (record, publication) => ({ id: record.bundleId, publication }));
  if (!latest) return null;
  if (current?.bundleId === null && (current.latestBundleId === latest.id
      || (!current.latestBundleId && !latest.publication && publishingId !== latest.id))) return null;
  if (!latest.publication) return current?.bundleId === latest.id ? latest.id : null;
  const bundleId = latest.publication.morningButtons ? latest.id : null;
  if (current?.latestBundleId !== latest.id || current.bundleId !== bundleId) {
    atomicWriteJson(resolveInside(paths.root, "current-review.json"), { bundleId, latestBundleId: latest.id });
    if (current?.bundleId && current.bundleId !== bundleId) retireMorningTickets(paths, current.bundleId);
  }
  return bundleId;
}

/** Verify and repair the derived pointer under the same lock used at publication. */
export function isCurrentReviewBundle(policy, bundleId) {
  return withReviewPublication(policy, () => {
    try {
      return reconcilePublication(authorityPaths(policy)) === validateBundleId(bundleId);
    } catch {
      return false;
    }
  });
}

// A display in the vault is never proof of origin. Pre-binding bundles
// require a unique confirmation that already existed when they were created.
function vaultFilter(policy, vaultPath) {
  if (vaultPath === undefined) return () => true;
  if (!vaultPath) return () => false;
  let digest;
  try {
    digest = ownedVaultDigest(vaultPath);
  } catch (error) {
    if (error?.code === "ENOENT") return () => false;
    throw error;
  }
  let confirmedAt;
  return record => {
    if (Object.hasOwn(record, "vaultDigest")) return record.vaultDigest === digest;
    confirmedAt ??= soleVaultConfirmationTime(policy, vaultPath);
    return confirmedAt <= creationTime(record.bundle?.createdAt);
  };
}

/**
 * Load only an exact owner-matching authoritative bundle.
 *
 * @param {{policy: object, bundleId: string, vaultPath?: string}} options
 * @returns {object|null}
 */
export function loadOwnedReviewBundle({ policy, bundleId, vaultPath } = {}) {
  let paths;
  let path;
  try {
    paths = authorityPaths(policy);
    path = recordPath(paths, bundleId);
  } catch {
    return null;
  }
  const envelope = readProtected(path);
  if (!envelopeOwnedBy(envelope, paths) || envelope.bundleId !== validateBundleId(bundleId)) return null;
  return vaultFilter(policy, vaultPath)(envelope.bundle) ? envelope.bundle : null;
}

/**
 * Find the latest exact owner-matching authoritative bundle.
 *
 * @param {{policy: object, vaultPath?: string, status?: string}} options
 * @returns {string}
 */
export function latestOwnedReviewBundleId({ policy, vaultPath, status = "" } = {}) {
  return listOwnedReviewBundles({ policy, vaultPath, status, project: record => record.bundleId })[0] || "";
}

/**
 * Read fresh owner records newest first. Project each parsed file immediately
 * so scans need not retain any payloads or duplicate the parsed JSON.
 * @param {{policy: object, vaultPath?: string, status?: string, project?: Function}} options
 * @returns {object[]}
 */
export function listOwnedReviewBundles({ policy, vaultPath, status = "", project = record => record } = {}) {
  // A standalone preview may have no partition. Failure to resolve an
  // existing policy's partition must abort selection and publication.
  if (!policy?.baseDbPath || !policy.workspaceIdentity) return [];
  const paths = authorityPaths(policy);
  return rankedBundles(paths, readPointer(paths), status, project, vaultFilter(policy, vaultPath));
}

function bundleNames(paths, current) {
  try {
    return readdirSync(paths.bundles).filter(name => name.endsWith(".json") && BUNDLE_RE.test(name.slice(0, -5)));
  } catch (error) {
    if (!current && error.code === "ENOENT") return [];
    throw new Error("Cannot list protected ReviewBundles");
  }
}

function listedEnvelope(paths, name) {
  const path = resolveInside(paths.bundles, name);
  const envelope = readProtected(path, false);
  if (!envelope.owner?.agentId || !envelope.owner.workspaceIdentity || !envelope.owner.workspaceKey
      || envelope.bundleId + ".json" !== name || envelope.bundle?.bundleId !== envelope.bundleId
      || envelope.authorityVersion !== AUTHORITY_VERSION) throw new Error("Invalid protected ReviewBundle");
  return { path, envelope };
}

/** Inspect independent expiry candidates without consulting the delivery pointer or ranking. */
export function reviewExpiryCandidates(policy, vaultPath, unreadableBundles) {
  const paths = authorityPaths(policy);
  const matchesVault = vaultFilter(policy, vaultPath);
  const bundles = [];
  let errors = 0;
  for (const name of bundleNames(paths)) {
    try {
      const { envelope } = listedEnvelope(paths, name);
      if (!envelopeOwnedBy(envelope, paths) || !matchesVault(envelope.bundle)) continue;
      const meta = envelope.bundle.bundle;
      if (meta?.bundleId !== envelope.bundleId) throw new Error("Invalid protected ReviewBundle");
      if (meta.status === "pending_user_review") bundles.push(meta);
    } catch {
      // Multiple vaults can share this partition. Count each unreadable
      // file once, without suppressing valid bundles from either vault.
      const key = join(paths.bundles, name);
      if (!unreadableBundles?.has(key)) errors++;
      unreadableBundles?.add(key);
    }
  }
  return { bundles, errors };
}

function rankedBundles(paths, pointer, status, project, matchesVault) {
  const current = pointer?.latestBundleId || pointer?.bundleId;
  let foundCurrent = !current;
  const candidates = [];
  for (const name of bundleNames(paths, current)) {
    const { path, envelope } = listedEnvelope(paths, name);
    if (!envelopeOwnedBy(envelope, paths)) continue;
    if (envelope.bundleId === current) foundCurrent = true;
    if (matchesVault && !matchesVault(envelope.bundle)) continue;
    const meta = envelope.bundle.bundle;
    if (status && meta?.status !== status) continue;
    const createdAt = creationTime(meta?.createdAt);
    candidates.push({
      id: envelope.bundleId, value: project(envelope.bundle, envelope.publication),
      createdAt: Number.isFinite(createdAt) ? createdAt : envelope.fallbackTime ?? statSync(path).mtimeMs,
    });
  }
  if (!foundCurrent) throw new Error("Current protected ReviewBundle unavailable");
  candidates.sort((a, b) => b.createdAt - a.createdAt
    || Number(b.id === current) - Number(a.id === current) || b.id.localeCompare(a.id));
  return candidates.map(candidate => candidate.value);
}

/**
 * Atomically update an exact owner-matching authoritative bundle.
 *
 * @param {{policy: object, bundleId: string, update: Function, reviewLock?: object}} options
 * @returns {object|null}
 */
export function updateOwnedReviewBundle({ policy, bundleId, update, reviewLock } = {}) {
  assertMutationAllowed(policy, "review_write");
  if (typeof update !== "function") throw new TypeError("Protected ReviewBundle update must be a function");
  const lock = lockReviewBundle(policy, bundleId, reviewLock);
  try {
    return updateLockedBundle(authorityPaths(policy), bundleId, update);
  } finally {
    lock.release();
  }
}

function updateLockedBundle(paths, bundleId, update) {
  const path = recordPath(paths, bundleId);
  const envelope = readEnvelope(path);
  if (!envelopeOwnedBy(envelope, paths) || envelope.bundleId !== validateBundleId(bundleId)) return null;
  if (!Number.isFinite(creationTime(envelope.bundle.bundle?.createdAt))) {
    envelope.fallbackTime ??= statSync(path).mtimeMs;
  }
  const { bundle } = envelope; // freshly parsed, so the callback may change it
  const bound = Object.hasOwn(bundle, "vaultDigest") && { vaultDigest: bundle.vaultDigest };
  const next = update(bundle);
  if (!next || typeof next !== "object") throw new Error("Protected ReviewBundle update returned invalid state");
  const authoritativeBundle = {
    ...next,
    bundleId: envelope.bundleId,
    createdByAgent: paths.agentId,
    workspaceIdentity: paths.workspaceIdentity,
    ...bound,
  };
  atomicWriteJson(path, { ...envelope, bundle: authoritativeBundle });
  const cachedRoot = readReviewRootsCache(paths)?.[envelope.bundleId];
  if ((authoritativeBundle.maintenance?.config?.reviewRoot && !cachedRoot)
      || authoritativeBundle.taskRoots?.some(root => !cachedRoot?.taskRoots?.includes(root))) {
    recordReviewRoot(paths, authoritativeBundle);
  }
  if (authoritativeBundle.bundle?.status && authoritativeBundle.bundle.status !== "pending_user_review") {
    retireMorningTickets(paths, envelope.bundleId);
  }
  return authoritativeBundle;
}

/** Resolve an exact write receipt without writing memory. Only apply can finish a merge. */
export async function resolveReviewReceipt(item, inspect, stamp) {
  if (typeof inspect !== "function") throw new Error("Review receipt reader unavailable");
  const state = await inspect(structuredClone(item));
  if (state === "repair") throw new Error("Complete the pending write with review apply");
  if (state === "merge" || state === "conflict") return state;
  if (state === "applied") {
    item.status = "applied";
    item.appliedMemoryId = item.pendingMemoryId;
    item.recovered = true;
    item.appliedAt = stamp;
  } else if (state === "blocked") {
    item.status = "blocked";
    item.blockedReason = "tombstone_blocked";
  } else if (state !== "missing" && state !== "prepared") throw new Error("Unresolved review receipt");
  // A prepared replacement is proven absent. Apply retains the plan locally
  // for a retry, but a terminal decision must not keep an outstanding write.
  delete item.pendingMemoryId;
  delete item.pendingMerge;
  delete item.pendingWrite;
  return state;
}

/** Resolve selected task intents, keeping ambiguous blocks pending for explicit review. */
export function resolveReviewTasks(record, inspectTask, stamp, selected) {
  const recovered = [];
  const conflicts = [];
  for (const item of record.items || []) {
    if (!item.pendingTask || (selected && !selected.has(item.id))) continue;
    const state = inspectTask?.(structuredClone(item.pendingTask));
    if (state === "applied") {
      Object.assign(item, { status: "applied", recovered: true, appliedAt: stamp });
      recovered.push(item);
    } else if (state !== "missing") {
      conflicts.push(item);
      continue;
    }
    delete item.pendingTask;
  }
  return { recovered, conflicts };
}

/** The expiry capability permits only this fixed transition, never a caller-provided update.
 * Returns a promise only when the protected record needs a read-only receipt check.
 * With a vaultPath, the bundle must still belong to that vault directly before the change.
 */
export function expireOwnedReviewBundle(policy, bundleId, days, now, inspect, canExpire = () => true, inspectTask, vaultPath, previousDisplay) {
  if (!mutationAllowed(policy, "review_write")) assertMutationAllowed(policy, "review_expire");
  const lock = lockReviewBundle(policy, bundleId);
  try {
    const record = loadOwnedReviewBundle({ policy, bundleId });
    if (record?.bundle?.status !== "pending_user_review" || !(reviewDeadline(record.bundle, days) <= now)) return false;
    const stamp = now.toISOString();
    const stillAllowed = () => canExpire() && vaultFilter(policy, vaultPath)(record);
    if (!stillAllowed()) return false;
    if (!record.displayHashes && previousDisplay) {
      const hashes = previousDisplay(record);
      if (hashes) record.displayHashes = hashes;
    }
    if (resolveReviewTasks(record, inspectTask, stamp).conflicts.length) return false;
    const pending = record.items?.filter(item => item.pendingMemoryId) || [];
    if (!pending.length) return stillAllowed() && expireLocked(policy, bundleId, record, stamp);
    if (!inspect) return false;
    lock.token.settlement = (async () => {
      for (const item of pending) {
        try {
          if (!canExpire()) return false;
          const state = await resolveReviewReceipt(item, value => inspect(value, policy, canExpire), stamp);
          if (state === "merge" || state === "conflict") return false;
        } catch (err) {
          await waitForTimeoutSettlement(err);
          // A failed read is not proof of absence. Retry on the next sweep.
          return false;
        }
      }
      return stillAllowed() && expireLocked(policy, bundleId, record, stamp);
    })();
    return lock.token.settlement;
  } finally {
    lock.release();
  }
}

function expireLocked(policy, bundleId, record, stamp) {
  const expire = item => {
    if (item.status === "approved" && !item.appliedAt && !item.appliedMemoryId) {
      return { ...item, status: "expired", expiredReason: "auto_expired", updatedAt: stamp };
    }
    if (!item.status || item.status === "pending") {
      return { ...item, status: "rejected", rejectedReason: "auto_expired", updatedAt: stamp };
    }
    return item;
  };
  record.items = (record.items || []).map(expire);
  record.hygieneItems = (record.hygieneItems || []).map(expire);
  record.bundle.status = "expired";
  record.bundle.expiredAt = stamp;
  if (!updateLockedBundle(authorityPaths(policy), bundleId, () => record)) throw new Error("Cannot expire protected ReviewBundle");
  return true;
}
