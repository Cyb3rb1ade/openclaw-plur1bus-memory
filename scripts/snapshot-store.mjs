#!/usr/bin/env node
/**
 * scripts/snapshot-store.mjs — CLI for the store snapshot step (HM1-R8).
 *
 *   node scripts/snapshot-store.mjs <create|list|verify|restore|prune>
 *     --state-dir <d> [--base-db-path <p>] [--label <l>] [--id <id>] [--json]
 *
 * If the path is the configured store or its active writer, `create` saves the
 * whole store and the configured folders outside it (namespaces and pools next
 * to the store, a Neo store of its own), and `restore` puts them back there.
 * The same goes for `run-state.json`, `merge-proposals.jsonl` and `_archive` in
 * `<state-dir>/memory`. Archived memories are only added, none is replaced.
 *
 * Exit 0 ok, 1 SnapshotError (reason printed) or other failure, 2 usage.
 * With --json one document (schema plur1bus.snapshot/1) goes to stdout and
 * human lines to stderr.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  MEDIA_SNAPSHOT_NAMES,
  SNAPSHOT_SCHEMA,
  SnapshotError,
  assertNoUnfinishedRestore,
  createSnapshot,
  describeSkippedRecords,
  isDeletionRecord,
  listSnapshots,
  mediaSnapshotExclusions,
  pruneSnapshots,
  readSnapshotManifest,
  restoreSnapshot,
  undoUnfinishedRestore,
  verifySnapshot,
} from "../lib/snapshot/store-snapshot.js";
import { secureDirectoryOwnerOnly } from "../lib/platform.js";
import { configuredLiveData, configuredStoreRoot, configuredWriterRoot, nativePath, readPluginConfigFile } from "../lib/store-location.js";
import { isRegistryRecord, tombstoneRegistryDir } from "../lib/tombstone.js";

const COMMANDS = new Set(["create", "list", "verify", "restore", "prune"]);
const VALUE_OPTS = new Map([
  ["--state-dir", "stateDir"],
  ["--base-db-path", "baseDbPath"],
  ["--label", "label"],
  ["--id", "id"],
]);
const REQUIRED = {
  create: ["stateDir", "baseDbPath"],
  list: ["stateDir"],
  verify: ["stateDir", "id"],
  restore: ["stateDir", "baseDbPath", "id"],
  prune: ["stateDir"],
};
const USAGE = "usage: snapshot-store.mjs <create|list|verify|restore|prune> --state-dir <d> [--base-db-path <p>] [--label <l>] [--id <id>] [--exclude-media] [--json]";

class UsageError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.has(command)) throw new UsageError(command ? `unknown command ${command}` : "missing command");
  const opts = { json: false, excludeMedia: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--exclude-media") opts.excludeMedia = true;
    else if (VALUE_OPTS.has(arg)) {
      const value = rest[++i];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      opts[VALUE_OPTS.get(arg)] = value;
    } else throw new UsageError(`unknown option ${arg}`);
  }
  for (const key of REQUIRED[command]) {
    if (!opts[key]) throw new UsageError(`${command} needs --${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  return { command, opts };
}

function pluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined; // bundled or relocated: the version is optional metadata
  }
}

/** The configured store with everything around it, or why it is unknown. */
function configuredStore(stateDir) {
  try {
    const config = readPluginConfigFile(stateDir);
    const live = configuredLiveData(config, stateDir);
    return { config, live: { ...live, registryDir: tombstoneRegistryDir(live.storeRoot) } };
  } catch (error) {
    return { error };
  }
}

const isPartOf = (path, live) => [live.storeRoot, live.writerRoot].some(root => nativePath(root) === nativePath(path));

/**
 * What to save. The active writer stands for the whole store: a snapshot of the
 * writer alone would miss the pools, the media, Neo and the other generations.
 */
function snapshotSource(o) {
  const { config, live, error } = configuredStore(o.stateDir);
  if (error) process.stderr.write(`snapshot-store: warning: ${error.message}. Only ${o.baseDbPath} is saved, with the media space\n`);
  const names = o.excludeMedia ? [...MEDIA_SNAPSHOT_NAMES] : mediaSnapshotExclusions(config);
  const exclude = names.length > 0 ? { excludeStoreNames: names } : {};
  if (error) return { baseDbPath: o.baseDbPath, ...exclude };
  if (!isPartOf(o.baseDbPath, live)) return { baseDbPath: o.baseDbPath, configured: false, ...exclude };
  return { baseDbPath: nativePath(o.baseDbPath) === nativePath(live.storeRoot) ? o.baseDbPath : live.storeRoot, live, ...exclude };
}

/** Where the snapshot belongs. Store and writer may both be named, each snapshot knows which one it holds. */
async function restoreTarget(o, { savedLocations, snapshotMismatch }) {
  const { dir, manifest } = await readSnapshotManifest({ stateDir: o.stateDir, id: o.id });
  const { config, live, error } = configuredStore(o.stateDir);
  if (error) {
    if (manifest.places?.length) throw new SnapshotError("config-unreadable", `${error.message}. It names the folders of the snapshot outside the store`);
    process.stderr.write(`snapshot-store: warning: ${error.message}. Whether the snapshot fits the configuration is not checked${manifest.configured ? "" : ", and only the store is restored"}\n`);
  }
  const known = Boolean(live) && isPartOf(o.baseDbPath, live);
  const saved = savedLocations(manifest, o.stateDir);
  const baseDbPath = known && saved.configured !== false && saved.baseDbPath && isPartOf(saved.baseDbPath, live)
    && nativePath(saved.baseDbPath) !== nativePath(o.baseDbPath) ? saved.baseDbPath : o.baseDbPath;
  const reason = snapshotMismatch({ saved, copy: join(dir, "store"), target: baseDbPath, live: known ? live : null, selection: config?.reembedding });
  if (reason) throw new SnapshotError("snapshot-mismatch", reason);
  const whole = known && nativePath(baseDbPath) === nativePath(live.storeRoot);
  const kept = whole ? live.places.filter(({ key, path }) => existsSync(path) && !manifest.places?.some(place => place.key === key)) : [];
  // The side files belong to the configured store, not to a copy at some other place.
  return { baseDbPath, live: whole ? live : null, kept, memoryFiles: known || Boolean(error && manifest.configured) };
}

const isInside = (parent, path) => {
  const inside = relative(parent, path);
  return !inside.startsWith("..") && !isAbsolute(inside);
};

/** Store roots at or above a path whose deletion registry has entries, nearest first. */
function registryRootsAbove(path, stateDir) {
  const found = [];
  let root = path;
  // The deepest writer is <root>/generations/<generation>/<namespace>.
  for (let level = 0; level < 4; level += 1, root = dirname(root)) {
    const registry = join(dirname(root), "_tombstones");
    if (existsSync(registry) && readdirSync(registry).some(isDeletionRecord)) found.push(root);
    if (nativePath(dirname(root)) === nativePath(stateDir)) break;
  }
  return found;
}

// A maintenance snapshot may cover only the active writer directory.
// Its deletion registry still belongs to the configured store root.
function registryOf({ stateDir, baseDbPath }) {
  const target = nativePath(baseDbPath);
  const requested = resolve(baseDbPath);
  const roots = [...new Set([requested, target].flatMap(path => registryRootsAbove(path, stateDir)))];
  // The registry lies next to the path as given, or next to its target.
  const own = { registryRoot: !roots.includes(requested) && roots.includes(target) ? target : requested, writerOnly: false };
  const needed = "It is needed to keep forgotten memories deleted";
  let config, base, writer, unknown;
  try {
    config = readPluginConfigFile(stateDir);
    base = configuredStoreRoot(config, stateDir);
    writer = configuredWriterRoot(config, stateDir);
  } catch (error) {
    // With an unset variable the registry may be anywhere, not only above.
    if (error.code !== "MISSING_ENV_VAR" && !roots.length) return own;
    unknown = new SnapshotError("config-unreadable", `${error.message}. ${needed}`);
    // A registry next to the path as given is the one of this store.
    if (error.code !== "CONFIG_INCLUDE") throw unknown;
  }
  if (config && target === nativePath(base)) return { registryRoot: base, writerOnly: false };
  if (config && target === nativePath(writer)) return { registryRoot: base, writerOnly: true };
  const inside = config && isInside(nativePath(base), target);
  // A registry next to the path is used. Another one may hold the deletions of
  // this store, unless it is known to belong to the configured store elsewhere.
  // Below a linked folder the same registry is found under two spellings.
  const registryFolder = root => nativePath(dirname(root));
  const others = roots.filter(root => inside || (registryFolder(root) !== registryFolder(own.registryRoot)
    && !(config && registryFolder(root) === registryFolder(base))));
  if (!others.length) return own;
  if (unknown) throw unknown;
  if (!config) {
    throw new SnapshotError("config-missing", `${join(stateDir, "openclaw.json")} has no configuration of this plugin. ${needed}`);
  }
  throw new SnapshotError("unsafe-path", `${baseDbPath} is neither the configured store ${base} nor its active writer ${writer}`);
}

async function run(command, o) {
  switch (command) {
    case "create":
      await assertNoUnfinishedRestore({ stateDir: o.stateDir });
      return createSnapshot({ stateDir: o.stateDir, label: o.label, pluginVersion: pluginVersion(), ...snapshotSource(o) });
    case "list":
      return listSnapshots({ stateDir: o.stateDir });
    case "verify":
      if (!/^plur1bus-[A-Za-z0-9._-]+$/.test(o.id) || o.id.includes("..")) throw new SnapshotError("unsafe-path", `invalid snapshot id ${JSON.stringify(o.id)}`);
      return verifySnapshot({ dir: join(o.stateDir, "memory", ".snapshots", o.id) });
    case "restore": {
      const { reapplyTombstones, describeUnverified, ...fit } = await import("../lib/snapshot/reapply-tombstones.js");
      // Before the check below, which finds the folders behind the links of the store.
      await readSnapshotManifest({ stateDir: o.stateDir, id: o.id });
      const undone = await undoUnfinishedRestore({ stateDir: o.stateDir });
      if (undone) {
        process.stderr.write(`snapshot-store: warning: an earlier restore of ${undone.id} did not finish. ${undone.restored.length ? `What was there before it is back in ${undone.restored.join(", ")}` : "It had not moved anything yet"}`
          + `${undone.kept.length ? `. What it had put there is kept in ${undone.kept.join(", ")}` : ""}\n`);
      }
      const { baseDbPath, live, kept, memoryFiles } = await restoreTarget(o, fit);
      const unsecured = [];
      // mkdir cannot set the rights the pools need on Windows. The store counts, a pool that stays closed is named.
      const securePools = (dir) => {
        let reason;
        try {
          const secured = secureDirectoryOwnerOnly(dir);
          if (!secured.applied) reason = secured.reason;
        } catch (error) {
          reason = error?.code ?? error?.message ?? String(error);
        }
        if (reason) unsecured.push(reason);
      };
      const result = await restoreSnapshot({
        ...(process.platform === "win32" ? { securePools } : {}),
        stateDir: o.stateDir, baseDbPath, live, memoryFiles, id: o.id, ...registryOf({ stateDir: o.stateDir, baseDbPath }), reconcileDeletions: reapplyTombstones, isRecord: isRegistryRecord,
      });
      const warnings = [...kept.map(({ key, path }) => `${path} (${key})`), ...(result.memoryFilesKept ?? [])]
        .map(entry => `the snapshot does not hold ${entry}, it stays as it is`);
      for (const link of result.linksReplaced ?? []) warnings.push(`the snapshot fills the place of the symbolic link ${link}, the link is only in the previous folder`);
      if (unsecured.length > 0) warnings.push(`the access list of ${unsecured.length} shared memory folders could not be set (${unsecured[0]}), the plugin may refuse them`);
      if (result.mediaMovedAside) {
        warnings.push(`the snapshot does not hold the media space of the previous store (${result.mediaMovedAside.join(", ")}). Its only copy is now in ${result.preRestorePath}`);
      }
      for (const { agent, deletions } of result.deletionsWithoutTable ?? []) {
        warnings.push(`${deletions} recorded deletions of ${agent} have no table in the restored store, nothing was closed for them`);
      }
      warnings.push(...(result.registrySkipped ?? []).map(describeSkippedRecords), ...(result.deletionsUnverified ?? []).map(describeUnverified));
      return warnings.length > 0 ? { ...result, warnings } : result;
    }
    case "prune":
      return { removed: await pruneSnapshots({ stateDir: o.stateDir }) };
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}

function describe(command, result) {
  switch (command) {
    case "create":
      return [
        `snapshot ${result.id} created: ${result.files} files, ${result.bytes} bytes in ${result.dir}`,
        result.pruned.length ? `pruned ${result.pruned.join(", ")}` : "pruned nothing",
      ].join("\n");
    case "list":
      return result.length === 0 ? "no snapshots" : result.map((s) => `${s.id}\t${s.kind}\t${s.createdAt}\t${s.bytes}`).join("\n");
    case "verify":
      return `snapshot ${result.id} verified: ${result.files} files`;
    case "restore":
      return [
        `store restored from ${result.id}${result.preRestorePath ? `; previous store kept at ${result.preRestorePath}` : ""}`,
        ...(result.places ?? []).map(place => `${place.path} restored${place.preRestorePath ? `; previous folder kept at ${place.preRestorePath}` : ""}`),
        ...(result.memoryFiles ?? []).map(({ path, added, present, preRestorePath }) => (added === undefined
          ? `${path} restored${preRestorePath ? `; previous file kept at ${preRestorePath}` : ""}`
          : `${path}: ${added} archived files added, ${present} were there and stay`)),
        ...(result.registryRestored ? [`missing deletion records restored: ${result.registryRestored.join(", ")}`] : []),
      ].join("\n");
    case "prune":
      return result.removed.length ? `removed ${result.removed.join(", ")}` : "nothing to prune";
    default:
      return "";
  }
}

async function main(argv) {
  const json = argv.includes("--json");
  const emit = (doc) => process.stdout.write(`${JSON.stringify(doc)}\n`);
  let command;
  try {
    const parsed = parseArgs(argv);
    command = parsed.command;
    const result = await run(command, parsed.opts);
    for (const w of result?.warnings ?? []) process.stderr.write(`snapshot-store: warning: ${w}\n`);
    if (command === "restore" && result.carryOverFailed?.length) {
      const error = { reason: "carry-over-incomplete", message: `Incomplete restore. Retained entries in ${[result, ...(result.places ?? [])].map(({ preRestorePath }) => preRestorePath).filter(Boolean).join(", ")}: ${result.carryOverFailed.join(", ")}` };
      process.stderr.write(`snapshot-store: ${error.message}\n`);
      if (json) emit({ schema: SNAPSHOT_SCHEMA, ok: false, command, result, error });
      return 1;
    }
    if (json) emit({ schema: SNAPSHOT_SCHEMA, ok: true, command, result });
    else process.stdout.write(`${describe(command, result)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`snapshot-store: ${e.message}\n${USAGE}\n`);
      if (json) emit({ schema: SNAPSHOT_SCHEMA, ok: false, command: command ?? null, error: { reason: "usage", message: e.message } });
      return 2;
    }
    const reason = e instanceof SnapshotError ? e.reason : "error";
    process.stderr.write(`snapshot-store: ${reason}: ${e?.message ?? String(e)}\n`);
    if (json) emit({ schema: SNAPSHOT_SCHEMA, ok: false, command: command ?? null, error: { reason, message: e?.message ?? String(e) } });
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
