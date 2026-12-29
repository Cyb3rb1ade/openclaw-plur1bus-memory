import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { mkdir as mkdirAsync, rename as renameAsync, writeFile as writeFileAsync } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { removeTmpOnError, removeTmpOnErrorSync } from "../atomic-file.js";
import { sha256Hex } from "./managed-blocks.js";
import { configAgentId } from "../featureModels.js";

export const DEFAULT_REVIEW_ROOT = "plur1bus";

/** Ignore blank and non-string path settings before home expansion. */
export function configuredPath(...values) {
  return values.find(value => typeof value === "string" && value.trim())?.trim() || null;
}

export function expandHome(value) {
  const text = configuredPath(value) || "";
  if (text === "~") return homedir();
  if (text.startsWith("~/")) return join(homedir(), text.slice(2));
  return text;
}

export function safeSlug(value, fallback = "item") {
  return String(value || fallback)
    .normalize("NFKD")
    .replace(/[^\w .-]+/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    // Führende/abschließende Punkte UND Bindestriche entfernen, damit kein
    // Slug zu "." oder ".." kollabiert (Defense-in-depth gegen Traversal,
    // falls ein Slug je außerhalb von assertSafeRelativePath als Pfad-Segment
    // landet).
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 100) || fallback;
}

// Reserve the digest suffix so a literal title cannot claim a shortened name.
export function reportSlug(value, fallback) {
  const raw = String(value ?? "");
  const slug = safeSlug(raw, fallback);
  if (slug === raw && !/-ref-[a-f0-9]{24}$/i.test(raw)) return slug;
  return slug.slice(0, 71).replace(/[-.]+$/, "") + "-ref-" + sha256Hex(raw).slice(0, 24);
}

/**
 * Whether a vault-relative first segment names the `.obsidian` config folder
 * as the filesystem will open it: case-insensitive (NTFS, APFS default) and
 * with trailing dots and spaces stripped (Windows drops them), on every
 * platform, so `.OBSIDIAN`, `.obsidian.` and `.obsidian ` hit the gate too.
 * @param {string} segment
 * @returns {boolean}
 */
export function isDotObsidianSegment(segment) {
  return String(segment ?? "").replace(/[. ]+$/, "").toLowerCase() === ".obsidian";
}

/**
 * Refuse vault-relative segments that alias another name:
 * - on every platform, a segment made only of dots and/or spaces (".", "..",
 *   "... ", " .", ".  ."): Windows can normalise such a name to ".." or ".",
 *   and on POSIX it is never a legitimate vault name;
 * - on win32, any segment with a trailing dot or space: Windows silently
 *   strips them, so "notes." opens "notes" (and ".obsidian " opens ".obsidian");
 * - on win32, any segment containing ":" (NTFS stream syntax such as
 *   ".obsidian::$INDEX_ALLOCATION" opens the directory itself; also drive-
 *   relative "C:x") and any 8.3 short-name form ("~" plus a digit, e.g.
 *   "OBSIDI~1" for ".obsidian"): both alias another name (review N1).
 * @param {string[]} parts Segments of the "/"-normalised relative path.
 * @param {string} original The caller's path, for the message.
 * @param {{platform?: string}} [options] `platform` defaults to `process.platform`.
 */
export function assertSafeVaultSegments(parts, original, { platform = process.platform } = {}) {
  if (parts.some((part) => /^[. ]+$/.test(part))) throw new Error(`Path traversal rejected: ${original}`);
  if (platform !== "win32") return;
  if (parts.some((part) => /[. ]$/.test(part))) {
    throw new Error(`Unsafe path segment rejected (trailing dot or space): ${original}`);
  }
  if (parts.some((part) => part.includes(":"))) {
    throw new Error(`Unsafe path segment rejected (stream or drive syntax ":"): ${original}`);
  }
  if (parts.some((part) => /~\d/.test(part))) {
    throw new Error(`Unsafe path segment rejected (8.3 short-name form): ${original}`);
  }
}

export function assertSafeRelativePath(value, options = {}) {
  const input = String(value || "").replace(/\\/g, "/");
  if (!input || input === ".") return ".";
  if (input.includes("\0")) throw new Error("Path contains NUL byte");
  if (input.startsWith("/") || /^[A-Za-z]:\//.test(input)) throw new Error(`Absolute path rejected: ${value}`);
  const parts = input.split("/").filter(Boolean);
  // `pathPlatform`, not `platform`: callers pass the whole plugin config as options.
  assertSafeVaultSegments(parts, value, { platform: options.pathPlatform ?? process.platform });
  if (isDotObsidianSegment(parts[0]) && options.allowDotObsidianWrite !== true) {
    throw new Error(".obsidian writes require obsidianBridge.allowDotObsidianWrite=true");
  }
  return parts.join("/") || ".";
}

export function resolveVaultPath(rawConfig = {}) {
  const vault = configuredPath(rawConfig.vaultPath, rawConfig.vault);
  if (!vault) return null;
  const expanded = expandHome(vault);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded);
}

export function workspaceEntryPath(entry = {}) {
  if (!entry) return null;
  return configuredPath(entry.path, entry.workspace, entry.workspaceDir, entry.workspacePath, entry.dir);
}

/** A shared agent name is not an alias for any one of its workspaces. */
export function uniqueWorkspaceAgentAliases(pairs) {
  const targets = new Map();
  for (const [agent, key] of pairs) {
    const name = String(agent).trim().toLowerCase();
    targets.set(name, targets.has(name) && targets.get(name) !== key ? null : key);
  }
  return pairs.filter(([agent]) => targets.get(String(agent).trim().toLowerCase()) != null);
}

function workspaceEntryId(entry = {}, fallback = "") {
  return entry.workspace_id || entry.workspaceId || entry.id || entry.name || fallback || "";
}

/**
 * The agent a configured workspace names, under the id the host runs it with.
 * @param {object} [entry] Entry of `obsidianBridge.workspaces`.
 * @returns {string} "" without an agent.
 */
export function workspaceEntryAgent(entry) {
  return configAgentId(entry?.agent_id || entry?.agentId || entry?.agent || "");
}

function stripWorkspacePrincipalPrefix(value) {
  const text = String(value || "");
  return text.startsWith("workspace:v1:") ? text.slice("workspace:v1:".length) : text;
}

function normalizePathForMatch(value) {
  const expanded = expandHome(value);
  const abs = isAbsolute(expanded) ? resolve(expanded) : resolve(process.cwd(), expanded);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** Resolve a configured path for comparison. Missing values stay empty. */
export function canonicalPath(value) {
  return configuredPath(value) ? normalizePathForMatch(value) : "";
}

/** The names an entry gives its workspace, without its folder. */
function workspaceEntryLabels(entry) {
  return [workspaceEntryId(entry), entry.label, entry.alias, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
    .filter(Boolean).map(stripWorkspacePrincipalPrefix);
}

/**
 * Rank path and workspace matches before a unique agent fallback.
 * An agent with vault entries of which none fits alone gets
 * `{ vaultPath: null, source: "ambiguous", candidates }`, never its host folder.
 */
export function selectContextWorkspace(config = {}, options = {}) {
  const entries = Array.isArray(config.workspaces) ? config.workspaces : [];
  const ctx = options.commandCtx || {};
  const agent = options.agentId || ctx.agentId;
  const requested = [options.workspaceKey || ctx.workspaceKey, options.workspaceId || ctx.workspaceId]
    .filter(Boolean).map(stripWorkspacePrincipalPrefix);
  const contextPath = configuredPath(options.workspaceDir, ctx.workspaceDir);
  const path = contextPath && normalizePathForMatch(contextPath);
  // A chat has the id its host folder gets, so that id alone asks for no vault.
  // It does once an entry carries it, even one of another agent.
  const hostIdentity = path && requested.every(key => !key.startsWith("workspace-dir:v1:")
    || normalizePathForMatch(key.slice("workspace-dir:v1:".length)) === path);
  const namedVaults = entries.filter(entry => entry && workspaceEntryLabels(entry).some(label => requested.includes(label)))
    .map(entry => canonicalPath(workspaceEntryPath(entry))).filter(Boolean);
  const own = [];
  let best = null;
  let rank = 0;
  let foreignPath = false;
  for (const [index, entry] of entries.entries()) {
    if (!entry) continue;
    const vaultPath = workspaceEntryPath(entry);
    if (!vaultPath) continue;
    const samePath = path && normalizePathForMatch(vaultPath) === path;
    const owner = workspaceEntryAgent(entry);
    if (agent && owner && owner !== agent && owner !== configAgentId(agent)) {
      if (samePath) foreignPath = true;
      continue;
    }
    const explicit = workspaceEntryId(entry);
    const id = explicit || vaultPath.split(/[\\/]/).filter(Boolean).at(-1);
    const labels = [stripWorkspacePrincipalPrefix(id), ...workspaceEntryLabels(entry)];
    const matchesId = requested.some(key => labels.includes(key));
    const ownEntry = agent && (owner || agent === id);
    if (ownEntry) own.push({ entry, index, vaultPath });
    const matchesAgent = ownEntry && (!requested.length || !explicit || hostIdentity)
      && namedVaults.every(vault => vault === normalizePathForMatch(vaultPath));
    const single = !agent && !requested.length && !path && entries.length === 1;
    const score = samePath ? (matchesId ? 5 : 4) : matchesId ? 3 : matchesAgent ? 2 : single ? 1 : 0;
    if (score > rank) {
      rank = score;
      best = { entry, index, vaultPath, source: single ? "singleWorkspace" : "workspaces" };
    } else if (score === rank && !(best && !samePath && normalizePathForMatch(best.vaultPath) === normalizePathForMatch(vaultPath))) {
      best = null;
    }
  }
  if (best) return best;
  // From rank 4 on the tied entries all are the host folder.
  if (own.length && rank < 4) return { vaultPath: null, source: "ambiguous", candidates: own };
  return contextPath && !foreignPath ? { vaultPath: contextPath, source: "workspaceDir" } : null;
}

export function resolveContextVaultPath(rawConfig = {}, options = {}) {
  return configuredPath(rawConfig.vaultPath, rawConfig.vault)
    || selectContextWorkspace(rawConfig, options)?.vaultPath || null;
}

export function resolveReviewRoot(rawConfig = {}) {
  return assertSafeRelativePath(rawConfig.reviewRoot || DEFAULT_REVIEW_ROOT, rawConfig);
}

export function resolveReviewPath(rawConfig = {}, relPath = ".", options = {}) {
  const vaultPath = resolveVaultPath({ ...rawConfig, vaultPath: resolveContextVaultPath(rawConfig, options) });
  if (!vaultPath) throw new Error("obsidianBridge.vaultPath is not configured");
  const reviewRoot = resolveReviewRoot(rawConfig);
  const safeRel = assertSafeRelativePath(relPath, rawConfig);
  const root = resolve(vaultPath, reviewRoot);
  const target = safeRel === "." ? root : resolve(root, safeRel);
  const diff = relative(root, target);
  if (diff.startsWith("..") || isAbsolute(diff)) throw new Error(`Path traversal rejected: ${relPath}`);
  return { vaultPath, reviewRoot, reviewPath: root, targetPath: target, relPath: safeRel };
}

/** Missing rights or a failed read, as opposed to a blocked or unsuitable path. */
export const isReadFailure = (error) => ["EACCES", "EPERM", "EIO"].includes(error?.code);

/**
 * Resolve `targetPath` relative to `realpathSync(vaultPath)` and reject any
 * traversal or symlink inside the vault (including intermediate ancestors when
 * deeper parent folders do not exist yet).
 *
 * @param {string} vaultPath
 * @param {string} targetPath
 * @param {(error: Error) => void} [onReadFailure] Report filesystem failures separately from a blocked path.
 * @returns {string|null} Canonical target path under `realpathSync(vaultPath)`, or `null`.
 */
export function canonicalVaultTarget(vaultPath, targetPath, onReadFailure) {
  function unreadable(error) {
    if (error?.code && !["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) onReadFailure?.(error);
    return null;
  }
  if (!vaultPath || !targetPath) return null;
  let realVault;
  try {
    realVault = realpathSync(vaultPath);
  } catch (error) {
    return unreadable(error);
  }
  const resolvedVault = resolve(vaultPath);
  const resolvedTarget = resolve(targetPath);
  let rel = relative(resolvedVault, resolvedTarget);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    rel = relative(realVault, resolvedTarget);
  }
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) return null;
  const expected = resolve(realVault, rel);
  let probe = expected;
  while (probe !== realVault && !existsSync(probe)) {
    try {
      lstatSync(probe);
      return null;
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") return unreadable(error);
    }
    const next = dirname(probe);
    if (next === probe) return null;
    probe = next;
  }
  try {
    // `probe` lies lexically inside `realVault`. If it resolves to itself, no
    // part of the path is a link and nothing below it exists yet.
    if (realpathSync(probe) !== probe) return null;
    if (probe !== expected) {
      const st = lstatSync(probe, { throwIfNoEntry: false });
      if (!st || !st.isDirectory()) return null;
    }
    return expected;
  } catch (error) {
    return unreadable(error);
  }
}

/**
 * `canonicalVaultTarget` for reading many files in a row: the folder is proved
 * once, each file with a single `lstat`. Call `reset()` whenever other code may
 * have run in between, and prove a file with `canonicalVaultTarget` before
 * writing to it.
 *
 * @param {string} vaultPath
 * @returns {{resolve: (path: string, onReadFailure?: (error: Error) => void) => string|null, reset: () => void}}
 */
export function createVaultTargetCache(vaultPath) {
  const folders = new Map();
  return {
    reset: () => folders.clear(),
    resolve(path, onReadFailure) {
      const targetPath = resolve(path);
      const folder = dirname(targetPath);
      if (!folders.has(folder)) folders.set(folder, canonicalVaultDir(vaultPath, folder));
      const canonical = folders.get(folder);
      if (!canonical) return canonicalVaultTarget(vaultPath, targetPath, onReadFailure);
      const target = join(canonical, basename(targetPath));
      try {
        return lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink() ? null : target;
      } catch (error) {
        onReadFailure?.(error);
        return null;
      }
    },
  };
}

/**
 * Guard an internal `.plur1bus/` artifact path (index, manifest, checkpoint).
 * When `requireInsideVault` is true (default vault paths), `canonicalVaultTarget`
 * must succeed. When false (explicit caller override like `options.manifestDir`),
 * targets outside the vault are allowed while targets inside the vault still
 * pass through `canonicalVaultTarget` to block intra-vault symlinks.
 *
 * @param {string} vaultPath
 * @param {string} targetPath
 * @param {{requireInsideVault?: boolean}} [options]
 * @returns {string|null}
 */
export function canonicalVaultArtifactTarget(vaultPath, targetPath, { requireInsideVault = true } = {}) {
  if (!targetPath) return null;
  if (requireInsideVault) return canonicalVaultTarget(vaultPath, targetPath);
  if (!vaultPath) return resolve(targetPath);
  const resolvedTarget = resolve(targetPath);
  const resolvedVault = resolve(vaultPath);
  let realVault = null;
  try { realVault = realpathSync(vaultPath); } catch { realVault = null; }
  const relLex = relative(resolvedVault, resolvedTarget);
  const relReal = realVault ? relative(realVault, resolvedTarget) : null;
  const insideLex = Boolean(relLex) && relLex !== "." && !relLex.startsWith("..") && !isAbsolute(relLex);
  const insideReal = Boolean(relReal) && relReal !== "." && !relReal.startsWith("..") && !isAbsolute(relReal);
  if (insideLex || insideReal) return canonicalVaultTarget(vaultPath, resolvedTarget);
  return resolvedTarget;
}

/**
 * Resolve an existing directory inside `vaultPath` (including `vaultPath` itself
 * when `reviewRoot === "."`) while rejecting symlinks, symlinked ancestors,
 * path traversals, and non-directory targets (`ENOTDIR`).
 *
 * @param {string} vaultPath
 * @param {string} dirPath
 * @returns {string|null} Canonical directory path under `realpathSync(vaultPath)`, or `null`.
 */
export function canonicalVaultDir(vaultPath, dirPath, onReadFailure) {
  if (!vaultPath || !dirPath) return null;
  let realVault;
  try {
    realVault = realpathSync(vaultPath);
  } catch {
    return null;
  }
  const resolvedVault = resolve(vaultPath);
  const resolvedDir = resolve(dirPath);
  const target = (resolvedDir === resolvedVault || resolvedDir === realVault)
    ? realVault
    : canonicalVaultTarget(vaultPath, resolvedDir, onReadFailure);
  if (!target) return null;
  try {
    const st = lstatSync(target, { throwIfNoEntry: false });
    return st && st.isDirectory() ? target : null;
  } catch {
    return null;
  }
}

export function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
}

export function atomicWriteText(path, content) {
  atomicWriteBytes(path, Buffer.from(String(content), "utf8"));
}

/** Same temp name scheme and rename as `atomicWriteText`, for bytes that must not be decoded. */
export function atomicWriteBytes(path, bytes, mode = 0o666) {
  ensureDir(dirname(path));
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, bytes, { mode });
    renameSync(tmp, path);
  });
}

/**
 * Asynchronous `atomicWriteText`: same temp name scheme and rename, with
 * `fs/promises` so a large payload does not occupy the main thread while the
 * bytes go to disk.
 *
 * @param {string} path
 * @param {string} content
 * @returns {Promise<void>}
 */
export async function atomicWriteTextAsync(path, content) {
  await mkdirAsync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await removeTmpOnError(tmp, async () => {
    await writeFileAsync(tmp, String(content), "utf8");
    await renameAsync(tmp, path);
  });
}
