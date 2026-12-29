import fs, { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { canonicalVaultDir, canonicalVaultTarget, resolveReviewPath } from "./safe-paths.js";
import { normalizeNowMs } from "./record-schema.js";
import { resolveInside } from "../sql-safety.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";
import { describeError } from "../log-redact.js";
import { generatedReceipt, reviewDisplayReceipt } from "./record-writer.js";
import { ownedVaultDigest } from "../obsidian-vault-authority.js";
import { sha256Hex } from "./managed-blocks.js";

const ARCHIVE_EXTS = new Set([".json", ".md", ".txt"]);

function isArchiveFile(name) {
  const lower = String(name).toLowerCase();
  for (const ext of ARCHIVE_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

// A review root can be the vault itself. Only inspect the fixed report
// directories, and require a receipt covering the entire file.
function* archiveNames(root, opts) {
  if (!opts.reviewReports) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && isArchiveFile(entry.name)) yield entry.name;
    }
    return;
  }
  for (const [dir, pattern] of [
    ["review-bundles", /^rb-[\w-]+\.(?:md|items\.json)$/],
    ["conflicts", /^(?:structure|bundles)-\d{4}-\d{2}-\d{2}(?:-[\w-]+)?\.md$/],
    ["weekly", /^\d{4}-W\d{2}\.md$/],
  ]) {
    const target = canonicalVaultDir(opts.vaultPath, join(root, dir));
    if (!target) continue;
    let entries;
    try {
      entries = readdirSync(target, { withFileTypes: true });
    } catch (err) {
      // Only a proposal may leave out a folder. A rotation needs its real size.
      if (!opts.unreadable) throw err;
      opts.unreadable.add(dir + "/");
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && pattern.test(entry.name)) yield dir + "/" + entry.name;
    }
  }
}

function verifiedReport(opts, name, file) {
  if (!opts.reviewReports) return true;
  try {
    if (!opts.mutationPolicy || canonicalVaultTarget(opts.vaultPath, file) !== file) return false;
    const bytes = readFileSync(file);
    const text = bytes.toString("utf8");
    if (!bytes.equals(Buffer.from(text))) return false;
    return name.startsWith("review-bundles/")
      ? reviewDisplayReceipt(opts.mutationPolicy, ownedVaultDigest(opts.vaultPath), file).matches(sha256Hex(text))
      : generatedReceipt(opts.mutationPolicy, file).matches(text);
  } catch {
    return false;
  }
}

/**
 * Rotate (move or delete) old archive files in a directory.
 *
 * Safety rules:
 *   - Default dryRun: true. No file is changed unless explicitly opted in.
 *   - Default action when not dryRun: "move" into archiveDir/stale/.
 *   - action: "delete" only allowed when opts.allowDelete === true.
 *   - resolveInside() guards every path; path traversal is blocked.
 *   - Symlinks are skipped (lstatSync, no follow).
 *   - stale/ is never scanned recursively.
 *   - Only known archive extensions are touched: .json, .md, .txt.
 *
 * @param {string} archiveDir — absolute path to the archive directory
 * @param {object} opts
 * @param {boolean} [opts.reviewReports=false] Require verified reports under the review root.
 * @param {boolean} [opts.dryRun=true]
 * @param {"move"|"delete"} [opts.action="move"]
 * @param {boolean} [opts.allowDelete=false]
 * @param {number|null} [opts.maxAgeDays]
 * @param {number|null} [opts.maxSizeMB]
 * @returns {{dryRun: boolean, action: string, moved: number, deleted: number, skipped: number, totalSizeMB: number, limitReached?: boolean, files: Array<{name: string, action: string, [key: string]: any}>}}
 */
export function rotateOldArchives(archiveDir, opts = {}) {
  const action = opts.action || "move";
  const requiredCapability = action === "delete" ? "archive_delete" : "archive_move";
  const dryRun = opts.dryRun !== false
    || !mutationAllowed(opts.mutationPolicy, requiredCapability);
  const allowDelete = opts.allowDelete === true;
  const maxAgeDays = opts.maxAgeDays ?? null;
  const maxSizeMB = opts.maxSizeMB ?? null;

  if (!archiveDir || typeof archiveDir !== "string") {
    throw new Error("rotateOldArchives: archiveDir must be a non-empty string");
  }
  if (maxAgeDays !== null && (typeof maxAgeDays !== "number" || !Number.isFinite(maxAgeDays) || maxAgeDays < 0)) {
    throw new Error("rotateOldArchives: maxAgeDays must be a non-negative finite number");
  }
  if (maxSizeMB !== null && (typeof maxSizeMB !== "number" || !Number.isFinite(maxSizeMB) || maxSizeMB < 0)) {
    throw new Error("rotateOldArchives: maxSizeMB must be a non-negative finite number");
  }

  const empty = () => ({
    dryRun, action: dryRun ? "report" : action, moved: 0, deleted: 0, skipped: 0, totalSizeMB: 0,
    ...(maxSizeMB !== null ? { limitReached: true } : {}), files: [],
  });
  let safeArchiveDir;
  if (opts.vaultPath) {
    let realVault;
    try {
      realVault = realpathSync(opts.vaultPath);
    } catch {
      throw new Error("rotateOldArchives: vaultPath is unavailable");
    }
    const resolvedVault = resolve(opts.vaultPath);
    const resolvedDir = resolve(archiveDir);
    const isRoot = resolvedDir === resolvedVault || resolvedDir === realVault;
    const canonical = isRoot ? realVault : canonicalVaultTarget(opts.vaultPath, resolvedDir);
    if (!canonical) {
      const err = new Error("rotateOldArchives: archiveDir symlink or traversal outside vault blocked");
      err.code = "REVIEW_ROOT_SYMLINK_BLOCKED";
      throw err;
    }
    if (!existsSync(canonical)) {
      return empty();
    }
    const dirSt = lstatSync(canonical, { throwIfNoEntry: false });
    if (!dirSt || !dirSt.isDirectory()) {
      return empty();
    }
    safeArchiveDir = canonical;
  } else {
    if (!existsSync(archiveDir)) {
      return empty();
    }
    // Ensure archiveDir itself is safe (resolve it)
    safeArchiveDir = resolveInside(archiveDir);
  }

  const nowMs = normalizeNowMs(opts.now);
  const files = [];
  for (const name of archiveNames(safeArchiveDir, opts)) {
    const filePath = join(safeArchiveDir, name);

    // Do not follow symlinks
    let st;
    try {
      st = lstatSync(filePath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    const ageDays = Math.floor((nowMs - st.mtimeMs) / 86400000);
    if (maxAgeDays !== null && ageDays < maxAgeDays) continue;

    // Extra path-safety: resolved path must still be inside archiveDir
    try {
      resolveInside(safeArchiveDir, name);
    } catch {
      continue;
    }

    if (!verifiedReport(opts, name, filePath)) continue;
    files.push({ name, path: filePath, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, ageDays });
  }

  // Oldest first
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  const totalSizeBytes = files.reduce((sum, f) => sum + f.size, 0);
  const totalSizeMB = totalSizeBytes / (1024 * 1024);

  let remaining = totalSizeBytes;
  const limit = maxSizeMB === null ? 0 : maxSizeMB * 1024 * 1024;
  if (maxAgeDays === null && maxSizeMB === null) {
    // No criteria → nothing to do
    return { dryRun, action: dryRun ? "report" : action, moved: 0, deleted: 0, skipped: 0, totalSizeMB: Math.round(totalSizeMB * 100) / 100, files: [] };
  }

  let effectiveAction = dryRun ? "report" : action;
  if (effectiveAction === "delete" && !allowDelete) {
    effectiveAction = "move";
  }

  const result = {
    dryRun,
    action: effectiveAction,
    moved: 0,
    deleted: 0,
    skipped: 0,
    totalSizeMB: Math.round(totalSizeMB * 100) / 100,
    files: [],
  };

  const staleDir = join(safeArchiveDir, "stale");
  const boundaryRoot = opts.vaultPath || safeArchiveDir;
  if (files.length && (maxSizeMB === null || remaining > limit) && !dryRun && effectiveAction === "move") {
    try {
      resolveInside(safeArchiveDir, "stale");
      const canonicalStale = canonicalVaultTarget(boundaryRoot, staleDir);
      const staleStat = lstatSync(staleDir, { throwIfNoEntry: false });
      if (!canonicalStale || (staleStat && (staleStat.isSymbolicLink() || !staleStat.isDirectory()))) {
        effectiveAction = "report";
        result.action = "report";
      } else if (!staleStat) {
        mkdirSync(canonicalStale, { recursive: true });
      }
    } catch {
      // If stale/ itself is blocked or unreadable, fall back to dry-run behavior for safety
      effectiveAction = "report";
      result.action = "report";
    }
  }

  for (const f of files) {
    if (maxSizeMB !== null && remaining <= limit) break;
    const unchanged = () => {
      const st = lstatSync(f.path);
      return st.isFile() && st.dev === f.dev && st.ino === f.ino
        && st.size === f.size && st.mtimeMs === f.mtimeMs && verifiedReport(opts, f.name, f.path);
    };
    if (dryRun || effectiveAction === "report") {
      const destination = join(staleDir, f.name);
      if (dryRun && !(action === "delete" && allowDelete)
          && (!canonicalVaultTarget(boundaryRoot, destination) || existsSync(destination))) {
        result.skipped++;
        result.files.push({ name: f.name, action: "skipped", reason: "stale_destination_unavailable" });
        continue;
      }
      result.files.push({ name: f.name, action: "report", ageDays: f.ageDays, sizeBytes: f.size });
      if (dryRun) remaining -= f.size;
      continue;
    }

    if (effectiveAction === "move") {
      const dest = join(staleDir, f.name);
      try {
        resolveInside(safeArchiveDir, "stale", f.name);
        const canonicalDest = canonicalVaultTarget(boundaryRoot, dest);
        const destStat = lstatSync(dest, { throwIfNoEntry: false });
        if (!canonicalDest || (destStat && (destStat.isSymbolicLink() || destStat.isDirectory()))) {
          result.skipped++;
          result.files.push({ name: f.name, action: "skipped", reason: "unsafe_stale_destination" });
          continue;
        }
        if (destStat) {
          result.skipped++;
          result.files.push({ name: f.name, action: "skipped", reason: "stale_destination_exists" });
          continue;
        }
        // Never replace an earlier archive, including a concurrent move.
        if (opts.reviewReports) mkdirSync(dirname(canonicalDest), { recursive: true });
        if (!unchanged()) throw new Error("archive_source_changed");
        fs.copyFileSync(f.path, canonicalDest, fs.constants.COPYFILE_EXCL);
        if (!unchanged()) throw new Error("archive_source_changed");
        fs.unlinkSync(f.path);
        remaining -= f.size;
        result.moved++;
        result.files.push({ name: f.name, action: "moved", dest: `stale/${f.name}` });
      } catch (e) {
        result.skipped++;
        result.files.push({ name: f.name, action: "skipped", reason: describeError(e) });
      }
    } else if (effectiveAction === "delete") {
      try {
        if (!unchanged()) throw new Error("archive_source_changed");
        fs.unlinkSync(f.path);
        remaining -= f.size;
        result.deleted++;
        result.files.push({ name: f.name, action: "deleted" });
      } catch (e) {
        result.skipped++;
        result.files.push({ name: f.name, action: "skipped", reason: describeError(e) });
      }
    }
  }

  if (maxSizeMB !== null) result.limitReached = remaining <= limit;
  return result;
}

export function findArchiveCandidates(rawConfig, options = {}) {
  const rawDays = Number(options.archiveAfterDays ?? rawConfig.deepMaintenance?.archiveAfterDays ?? 30);
  const days = Number.isFinite(rawDays) ? Math.max(0, rawDays) : 30;
  const { vaultPath, reviewPath } = resolveReviewPath(rawConfig, ".", options);
  const root = canonicalVaultDir(vaultPath, reviewPath);
  if (!root) return [];
  const result = rotateOldArchives(root, {
    vaultPath, reviewReports: true, dryRun: true, maxAgeDays: days, now: options.now,
    mutationPolicy: options.mutationPolicy, unreadable: options.unreadable,
  });
  return result.files.filter(file => file.action === "report")
    .map(file => ({ path: file.name, ageDays: file.ageDays, action: "archive_proposal" }));
}
