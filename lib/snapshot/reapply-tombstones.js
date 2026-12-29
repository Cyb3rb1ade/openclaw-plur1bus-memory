import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { repeatDeletions } from "./repeat-deletions.js";
import { resolveInside } from "../sql-safety.js";
import { resolveNamespaceLayout } from "../namespace-config.js";
import { resolveEmbeddingGenerationLayout } from "../reembedding/generation-layout.js";
import { configuredWriterRoot, isWithin, nativePath, readPluginConfigFile } from "../store-location.js";

const isDirectory = path => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * Find folders in copies of the live ones.
 * @param {Array<{real: string, path: string}>} copies Real path of a live folder, and its copy
 * @returns {(path: string) => string|null} Null for a path outside the copied folders
 */
export const copyLocator = copies => {
  // In another spelling a folder next to the store would not be found, and its deletions stay open.
  const folders = copies.map(({ real, path }) => ({ real: nativePath(real), path }));
  return path => {
    const real = nativePath(path);
    const copy = folders.find(candidate => isWithin(real, candidate.real));
    return copy ? join(copy.path, relative(copy.real, real)) : null;
  };
};

const stagedCopies = (baseDbPath, storePath, stagedPlaces) =>
  [{ real: nativePath(baseDbPath), path: storePath }, ...stagedPlaces.map(({ path, target }) => ({ real: target, path }))];

// The registry belongs to the configured path, even when the table is in
// a generation or a temporary copy that has not been activated yet.
// Every namespace and generation counts: recall may read an older one, and a
// later configuration may return to it.
function storeRoots(baseDbPath, storePath, stateDir, stagedPlaces) {
  const config = readPluginConfigFile(stateDir);
  const generationsDir = join(storePath, "generations");
  if (!config && isDirectory(generationsDir)) {
    throw new Error("Cannot determine the active generation without the plugin configuration");
  }
  const layout = resolveNamespaceLayout(baseDbPath, config?.namespaces, { explicit: config?.namespaces != null });
  if (config?.reembedding?.activeGeneration) {
    // Refuses a generation that does not match the configuration.
    resolveEmbeddingGenerationLayout({ stateRoot: storePath, namespaceLayout: layout, selection: config.reembedding });
  }
  const namespaces = layout.mode === "named" ? [...layout.activeRecallNamespaces, ...layout.legacyReadOnlyNamespaces] : [""];
  const roots = [];
  const shared = [];
  // A base that ends in the writer namespace has its siblings outside the copy,
  // except for one that is a link into it.
  const stagedCopy = copyLocator(stagedCopies(baseDbPath, storePath, stagedPlaces));
  const inCopy = path => {
    const suffix = relative(resolve(baseDbPath), resolve(path));
    if (!suffix.startsWith("..") && !isAbsolute(suffix)) return suffix ? resolveInside(storePath, suffix) : storePath;
    return resolve(storePath) === resolve(baseDbPath) ? path : null;
  };
  const add = (base) => {
    if (!base) return;
    for (const namespace of namespaces) roots.push(join(base, namespace));
    shared.push(base);
  };
  if (inCopy(layout.baseDir)) add(inCopy(layout.baseDir));
  else {
    roots.push(storePath, ...namespaces.map(namespace => stagedCopy(join(layout.baseDir, namespace))).filter(Boolean));
    const pools = stagedCopy(join(layout.baseDir, ".plur1bus-shared"));
    if (pools) shared.push(dirname(pools));
  }
  if (isDirectory(generationsDir)) {
    // A generation may be a link within the store, the plugin reads it as well.
    const seen = new Set();
    for (const path of readdirSync(generationsDir).map(name => join(generationsDir, name))) {
      const real = nativePath(path);
      if (!isDirectory(path) || !isWithin(real, nativePath(storePath)) || seen.has(real)) continue;
      seen.add(real);
      add(path);
    }
  }
  return { roots: [...new Set(roots)], shared };
}

/**
 * Where the content of a snapshot belongs today. A state directory that was
 * moved with everything in it takes the recorded paths along.
 * @param {object} manifest `snapshot.json`, or `manifest.json` of `backup-snapshot.sh`
 * @param {string} stateDir OpenClaw state directory
 * @returns {{baseDbPath?: string, places: Array<{key: string, path: string, link?: {path: string, target: string}}>, activeGeneration?: string|null, configured?: boolean}}
 */
export function savedLocations(manifest, stateDir) {
  const from = manifest.stateDir ?? manifest.openclawHome;
  const today = path => (from && isWithin(path, from) ? join(stateDir, relative(from, path)) : path);
  const base = manifest.baseDbPath ?? manifest.storeRoot;
  return {
    ...(typeof base === "string" ? { baseDbPath: today(base) } : {}),
    places: (manifest.places ?? []).map(({ key, path, link }) => ({
      key, path: today(path), ...(link ? { link: { path: today(link.path), target: today(link.target) } } : {}),
    })),
    ...(Object.hasOwn(manifest, "activeGeneration") ? { activeGeneration: manifest.activeGeneration } : {}),
    configured: manifest.configured,
  };
}

/**
 * Why a folder of the snapshot has no place. Behind a link in the store it lay
 * outside only as long as the link was there: a lost store took it along.
 * @param {{key: string, path: string, link?: {path: string, target: string}}} place See `savedLocations`
 * @returns {string}
 */
export function unnamedPlace({ key, path, link }) {
  return `The snapshot holds ${key} (${path}), which the configuration does not name outside the store. `
    + (link ? `${link.path} was a symbolic link to ${link.target}. Create that folder and the link again, then restore`
      : "If it lay behind a symbolic link in the store, create the link and its target again first");
}

/**
 * Why a snapshot must not replace the live store. Both restore tools ask before
 * they change anything: a store without the active generation, or one put back
 * at another place, leaves a gateway that does not start or finds no memories.
 * @param {object} options
 * @param {ReturnType<typeof savedLocations>} options.saved What the manifest records. Snapshots up to 7.29.3 record at most `baseDbPath`
 * @param {string} options.copy Copy of the store in the snapshot
 * @param {string} options.target Directory that is replaced
 * @param {object|null} options.live `configuredLiveData`, null when the target is not part of the configured store
 * @param {object|undefined} options.selection The `reembedding` block of the plugin config
 * @returns {string|null} The reason, null when the snapshot fits
 */
export function snapshotMismatch({ saved, copy, target, live, selection }) {
  if (saved.configured !== false && saved.baseDbPath && nativePath(saved.baseDbPath) !== nativePath(target)) {
    return `The snapshot holds the store ${saved.baseDbPath}, not ${target}. `
      + "To use it there, copy its store to an empty folder, take a snapshot of that copy and restore the new one";
  }
  if (!live) return null;
  const active = live.activeGeneration;
  if (Object.hasOwn(saved, "activeGeneration") && (saved.activeGeneration ?? null) !== active) {
    return `The snapshot was taken with ${saved.activeGeneration ? `the embedding generation ${saved.activeGeneration}` : "no embedding generation"} active, `
      + `the configuration names ${active ?? "none"}. Put the matching openclaw.json back first`;
  }
  if (active) {
    const path = join(live.storeRoot, "generations", active, "generation.json");
    const restored = isWithin(nativePath(path), nativePath(target)) ? join(copy, relative(nativePath(target), nativePath(path))) : path;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(restored, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    if (manifest?.generation !== active || manifest.fingerprintId !== selection?.fingerprintId || manifest.dimensions !== selection?.dimensions) {
      return `The snapshot does not hold the active embedding generation ${active} of the configuration. The plugin would not start. `
        + "Take a snapshot from after the switch, or put the openclaw.json from before it back first";
    }
  }
  for (const { key, path, link } of saved.places) {
    const configured = live.places.find((place) => place.key === key);
    if (!configured) return unnamedPlace({ key, path, link });
    if (nativePath(configured.path) !== nativePath(path)) return `The snapshot holds ${key} of ${path}, the configuration names ${configured.path}`;
  }
  return null;
}

/**
 * Close every recorded deletion again in a store that may be older than it.
 * @param {object} options
 * @param {string} options.baseDbPath Configured store root, the registry lies next to it
 * @param {string} [options.storePath] Copy to reconcile
 * @param {Array<{path: string, target: string}>} [options.stagedPlaces] Copies of the folders next to the store and the real live folder of each
 * @param {string} options.stateDir Directory of `openclaw.json`
 * @param {boolean} [options.writerOnly] The copy is the writer directory, not the root. In a flat generation it holds the shared pools
 * @param {boolean} [options.mediaCarriedOver] The live media space is moved into the copy afterwards
 * @param {boolean} [options.apply]
 * @param {boolean} [options.repairTornTail]
 * @param {(path: string) => string|null} [options.previous] See `repeatDeletions`. By default the live store still is the previous one
 * @param {number} [options.takenAt] When the snapshot was taken, in milliseconds
 * @returns {Promise<{ok: boolean, report: object}>} See `repeatDeletions`
 */
export async function reapplyTombstones({ baseDbPath, storePath = baseDbPath, stagedPlaces = [], stateDir, writerOnly = false, mediaCarriedOver = false, apply = false, repairTornTail = false, previous, takenAt }) {
  const at = (path) => {
    const inPlace = resolve(storePath) === resolve(baseDbPath);
    const copies = writerOnly ? [{ real: nativePath(configuredWriterRoot(readPluginConfigFile(stateDir), stateDir)), path: storePath }]
      : stagedCopies(baseDbPath, storePath, stagedPlaces);
    return copyLocator(copies)(path) ?? (inPlace ? path : null);
  };
  return repeatDeletions({
    baseDbPath, storePath, apply, repairTornTail, previous, snapshot: Number.isFinite(takenAt) ? { takenAt, at } : null,
    // The media space lies in the store root, not in the writer directory.
    withMedia: !writerOnly && !mediaCarriedOver,
    locate: () => (writerOnly ? { roots: [storePath], shared: [storePath] } : storeRoots(baseDbPath, storePath, stateDir, stagedPlaces)),
  });
}

/**
 * Name a card of `report.unverified` for the operator.
 * @param {{agent: string, memoryId: string}} entry
 * @returns {string}
 */
export const describeUnverified = ({ agent, memoryId }) =>
  `the /forget of ${memoryId} (${agent}) never reported its outcome and the previous store does not show it, the memory is deleted`;
