import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { resolveNamespaceLayout } from "./namespace-config.js";
import { configuredPath } from "./obsidian/safe-paths.js";
import { resolveInside } from "./sql-safety.js";

// Same syntax as the host: ${NAME}, and $${NAME} for the literal text.
const ENV_REFERENCE = /\$(\$?)\{([A-Z_][A-Z0-9_]*)\}/g;

const inHome = (path, home) => path.replace(/^~(?=$|[\\/])/, () => home);

/** The home directory of the user as the host finds it. On Windows `homedir()` does not look at HOME. */
const osHome = (env) => configuredPath(env.HOME) || configuredPath(env.USERPROFILE) || homedir();

/** The home directory of the host: `OPENCLAW_HOME` goes before the one of the user. */
const hostHome = (env, userHome = osHome(env)) => resolve(inHome(configuredPath(env.OPENCLAW_HOME) || "~", userHome));

/**
 * The state directory of the running host in this environment.
 * @param {object} [env] Environment.
 * @param {string} [userHome] Home directory of the user.
 * @returns {string} Absolute path.
 */
export function openclawStateDir(env = process.env, userHome = osHome(env)) {
  const home = hostHome(env, userHome);
  const named = configuredPath(env.OPENCLAW_STATE_DIR);
  if (named) return resolve(inHome(named, home));
  const profile = configuredPath(env.OPENCLAW_PROFILE);
  const state = join(home, profile && profile.toLowerCase() !== "default" ? `.openclaw-${profile}` : ".openclaw");
  // The scripts also accept the state directory itself in OPENCLAW_HOME.
  return !configuredPath(env.OPENCLAW_HOME) || existsSync(join(state, "openclaw.json")) ? state : home;
}

/**
 * A path without symbolic links. What lies there may be lost, its folder is not.
 * @param {string} path Path.
 * @param {(path: string) => string} [resolveLinks] See `nativePath`.
 * @returns {string} Absolute path.
 */
export function realPath(path, resolveLinks = realpathSync) {
  const absolute = resolve(path);
  if (existsSync(absolute)) return resolveLinks(absolute);
  return dirname(absolute) === absolute ? absolute : join(realPath(dirname(absolute), resolveLinks), basename(absolute));
}

/**
 * The one spelling of a path, to compare it with another one. On Windows `realpathSync` keeps the
 * upper and lower case as given and short names such as RUNNER~1, `fs.promises.realpath` does not.
 * @param {string} path Path.
 * @returns {string} Absolute path without symbolic links.
 */
export const nativePath = (path) => realPath(path, realpathSync.native);

/**
 * Whether a path is a directory or lies in it.
 * @param {string} path Real path.
 * @param {string} directory Real path.
 * @returns {boolean}
 */
export const isWithin = (path, directory) => {
  const inside = relative(directory, path);
  return inside.split(sep)[0] !== ".." && !isAbsolute(inside);
};

/** The last symbolic link on the way from the store to a folder in it, and where it leads. Undefined without one. */
function linkInStore(path, storeRoot) {
  for (let at = resolve(path); at !== resolve(storeRoot) && isWithin(at, resolve(storeRoot)); at = dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return { path: at, target: realPath(at) };
  }
  return undefined;
}

/** Whether a caller means the installation of this environment and not another one. */
const isOwnStateDir = (stateDir, userHome) => nativePath(stateDir) === nativePath(openclawStateDir(process.env, userHome));

/** The host expands `~` to its own home. A state directory in OPENCLAW_HOME is none. */
const tildeHome = (env, userHome = osHome(env)) => (hostHome(env, userHome) === openclawStateDir(env, userHome) ? userHome : hostHome(env, userHome));

/**
 * The config file of the running host in this environment.
 * @param {object} [env] Environment.
 * @param {string} [userHome] Home directory of the user.
 * @returns {string} Absolute path.
 */
export function hostConfigPath(env = process.env, userHome = osHome(env)) {
  const named = configuredPath(env.OPENCLAW_CONFIG_PATH);
  return named ? resolve(inHome(named, tildeHome(env, userHome))) : join(openclawStateDir(env, userHome), "openclaw.json");
}

/** Remove the comments and trailing commas a hand-edited host file may hold. */
function toStrictJson(text) {
  return text
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? " ")
    .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string) => string ?? "");
}

/**
 * Replace the environment references of a setting as the host does.
 * @param {string} value Text as configured.
 * @param {object} [env] Environment.
 * @returns {string} Text without references.
 * @throws {Error} With `code: "MISSING_ENV_VAR"` for an unset variable.
 */
export function resolveEnvReferences(value, env = process.env) {
  return String(value).replace(ENV_REFERENCE, (reference, escaped, name) => {
    if (escaped) return reference.slice(1);
    if (env[name]) return env[name];
    throw Object.assign(new Error(`Environment variable ${name} is used in a configured path but is not set`), { code: "MISSING_ENV_VAR" });
  });
}

/**
 * Resolve a path setting of `openclaw.json`: environment references, a leading
 * `~`, then a relative path against the state directory.
 * @param {string} value Path as configured.
 * @param {string} stateDir Base for a relative path.
 * @param {object} [env] Environment.
 * @returns {string} Absolute path.
 * @throws {Error} With `code: "MISSING_ENV_VAR"` for an unset variable.
 */
export function resolveConfiguredPath(value, stateDir, env = process.env) {
  return resolve(stateDir, inHome(configuredPath(resolveEnvReferences(value, env)) || "", tildeHome(env)));
}

/**
 * What the host adds to its environment before it resolves references.
 * @param {object} host Parsed `openclaw.json`.
 * @param {string} stateDir OpenClaw state directory.
 * @returns {object} Names and values; the environment of the process goes first.
 * @throws {Error} When `<stateDir>/.env` exists but cannot be read.
 */
export function hostEnvironment(host, stateDir) {
  const path = join(stateDir, ".env");
  let dotEnv = {};
  try {
    dotEnv = parseEnv(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`Cannot read ${path} (${error.code || error.name})`, { cause: error });
  }
  const { vars, ...direct } = host.env ?? {};
  return { ...vars, ...direct, ...dotEnv };
}

/** The way to a setting that the host takes from another file, null without one. */
function findInclude(host, path, depth) {
  const search = (node, name, levels) => {
    if (!node || typeof node !== "object") return null;
    if (Object.hasOwn(node, "$include")) return name || "the top level";
    if (levels <= 0) return null;
    for (const [key, value] of Object.entries(node)) {
      const found = search(value, name ? `${name}.${key}` : key, levels - 1);
      if (found) return found;
    }
    return null;
  };
  let node = host;
  for (let index = 0; index < path.length; index += 1) {
    const found = search(node, path.slice(0, index).join("."), 0);
    if (found) return found;
    node = node?.[path[index]];
  }
  return search(node, path.join("."), depth);
}

/**
 * Read `<stateDir>/openclaw.json` without the host. `OPENCLAW_CONFIG_PATH`
 * names another file for the state directory of this environment.
 *
 * Only the host resolves `$include`. When one supplies the settings of this
 * plugin, the file does not tell where the store is, and reading it fails.
 * @param {string} stateDir OpenClaw state directory.
 * @param {string} [path] Config file named by the caller.
 * @param {{agents?: boolean, allowInclude?: boolean}} [options] `agents`: the caller also needs
 *   the list of agents. `allowInclude`: it does not need the location of the store.
 * @returns {object|undefined} Host config, undefined without a file.
 * @throws {Error} When the file exists but cannot be read; names the file. With
 *   `code: "CONFIG_INCLUDE"` when a needed part comes from another file.
 */
export function readHostConfigFile(stateDir, path = isOwnStateDir(stateDir) ? hostConfigPath() : join(stateDir, "openclaw.json"), { agents = false, allowInclude = false } = {}) {
  let text;
  try {
    text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new Error(`Cannot read ${path} (${error.code || error.name})`, { cause: error });
  }
  let host;
  try {
    host = JSON.parse(text);
  } catch {
    try {
      host = JSON.parse(toStrictJson(text));
    } catch {
      // The parser quotes the text around the error, which may be a secret.
      throw new Error(`Cannot parse ${path}`);
    }
  }
  const included = (allowInclude ? null : findInclude(host, ["plugins", "entries", "memory-lancedb-namespaced", "config"], Infinity))
    ?? (agents ? findInclude(host, ["agents"], 2) : null);
  if (included) {
    throw Object.assign(new Error(`${path} uses $include at ${included}, which only OpenClaw resolves. `
      + "Pass the store path, or set OPENCLAW_CONFIG_PATH to a copy of the file without $include"), { code: "CONFIG_INCLUDE" });
  }
  const config = host?.plugins?.entries?.["memory-lancedb-namespaced"]?.config;
  const settings = [[config, "baseDbPath"], [config?.neo, "statePath"]]
    .filter(([block, key]) => typeof block?.[key] === "string" && block[key].includes("${"));
  if (settings.length > 0) {
    const env = hostEnvironment(host, stateDir);
    for (const [block, key] of settings) {
      // An unknown name stays in place. Only a caller that needs the path fails.
      block[key] = block[key].replace(ENV_REFERENCE, (reference, escaped, name) => {
        const known = !escaped && !process.env[name] && typeof env[name] === "string" && env[name];
        return known || reference;
      });
    }
  }
  return host;
}

/**
 * Read this plugin's block from the host config, see {@link readHostConfigFile}.
 * @param {string} stateDir OpenClaw state directory.
 * @returns {object|undefined} Plugin config, undefined without a file or block.
 * @throws {Error} When the file exists but cannot be read; names the file.
 */
export function readPluginConfigFile(stateDir) {
  return readHostConfigFile(stateDir)?.plugins?.entries?.["memory-lancedb-namespaced"]?.config;
}

/**
 * The configured store root, resolved as the engine does. Without a setting it
 * lies in the home directory of the user, wherever the state directory is. For
 * another installation, named by its state directory, it lies in there.
 * @param {object|undefined} config Plugin config.
 * @param {string} stateDir OpenClaw state directory.
 * @param {string} [userHome] Home directory of the user.
 * @returns {string} Absolute path.
 * @throws {Error} With `code: "MISSING_ENV_VAR"` when `baseDbPath` names an unset variable.
 */
export function configuredStoreRoot(config, stateDir, userHome) {
  const path = configuredPath(config?.baseDbPath);
  if (path) return resolveConfiguredPath(path, stateDir);
  // The engine takes this default from `homedir()`, not from the host.
  return join(isOwnStateDir(stateDir, userHome) ? join(userHome ?? homedir(), ".openclaw") : resolve(stateDir), "memory", "lancedb-namespaced");
}

/**
 * The directory that receives writes, by configuration alone: it also names
 * the place of a store that is lost and about to be restored.
 * @param {object|undefined} config Plugin config.
 * @param {string} stateDir OpenClaw state directory.
 * @returns {string} Absolute path.
 */
export function configuredWriterRoot(config, stateDir) {
  const base = configuredStoreRoot(config, stateDir);
  const layout = resolveNamespaceLayout(base, config?.namespaces, { explicit: config?.namespaces != null });
  const namespace = layout.mode === "named" ? layout.activeWriteNamespace : "";
  const generation = config?.reembedding?.activeGeneration;
  if (generation) return join(base, "generations", generation, namespace);
  return namespace ? join(layout.baseDir, namespace) : layout.baseDbPath;
}

/**
 * Every directory with tables that recall can read: the agents of all recall
 * namespaces, read-only ones included, and the shared pools.
 * @param {object|undefined} config Plugin config.
 * @param {string} stateDir OpenClaw state directory.
 * @returns {string[]} Absolute paths, whether they exist or not.
 */
export function configuredTableRoots(config, stateDir) {
  const base = configuredStoreRoot(config, stateDir);
  const layout = resolveNamespaceLayout(base, config?.namespaces, { explicit: config?.namespaces != null });
  const writer = configuredWriterRoot(config, stateDir);
  if (layout.mode !== "named") return [writer];
  const root = dirname(writer);
  return [...layout.activeRecallNamespaces, ...layout.legacyReadOnlyNamespaces, ".plur1bus-shared"].map((name) => join(root, name));
}

/**
 * The directory with the agent tables of a store that is named by its path.
 * The active generation of the configuration also counts for a copy of the
 * store. A store without it keeps the tables where earlier versions did.
 * @param {string} base Store root.
 * @param {string} flatRoot The directory without a generation.
 * @param {{namespace?: string, config?: object}} [options] Namespace of the tables; plugin config, by default that of this environment.
 * @returns {string} Absolute path.
 * @throws {Error} When the store has generations and no configuration names the active one.
 */
export function agentTablesRoot(base, flatRoot, { namespace = "", config } = {}) {
  if (!existsSync(join(base, "generations"))) return flatRoot;
  const effective = config ?? readPluginConfigFile(openclawStateDir());
  if (!effective) throw new Error("Cannot determine the active generation without the plugin configuration");
  const generation = effective.reembedding?.activeGeneration;
  if (!generation) return flatRoot;
  const root = resolveInside(base, "generations", generation);
  return existsSync(root) ? join(root, namespace) : flatRoot;
}

/**
 * The root of the Neo store, resolved as the engine does.
 * @param {object|undefined} config Plugin config.
 * @param {string} stateDir OpenClaw state directory.
 * @param {string} [userHome] Home directory of the user.
 * @returns {string} Absolute path.
 */
export function configuredNeoRoot(config, stateDir, userHome) {
  return config?.neo?.statePath
    ? resolveConfiguredPath(config.neo.statePath, stateDir)
    : join(configuredStoreRoot(config, stateDir, userHome), "_neo");
}

/**
 * Everything the configuration names as live data. The store root holds the
 * agents, the media and all generations. Next to it may lie the namespaces and
 * pools of a store that is itself named after its writer, and a Neo store of
 * its own. A folder behind a symbolic link counts as lying elsewhere.
 * @param {object|undefined} config Plugin config.
 * @param {string} stateDir OpenClaw state directory.
 * @param {string} [userHome] Home directory of the user.
 * @returns {{storeRoot: string, writerRoot: string, activeGeneration: string|null, places: Array<{key: string, path: string, link?: {path: string, target: string}}>}}
 *   `places` are the folders outside the store root, whether they exist or not. `link` is the one in the store that leads there.
 * @throws {Error} When a place contains the store, the state directory or the snapshots.
 */
export function configuredLiveData(config, stateDir, userHome) {
  const storeRoot = configuredStoreRoot(config, stateDir, userHome);
  const layout = resolveNamespaceLayout(storeRoot, config?.namespaces, { explicit: config?.namespaces != null });
  const neoRoot = configuredNeoRoot(config, stateDir, userHome);
  const candidates = [
    ...[...layout.activeRecallNamespaces, ...layout.legacyReadOnlyNamespaces]
      .map((name) => ({ key: `namespaces/${name}`, path: join(layout.baseDir, name) })),
    { key: "shared", path: join(layout.baseDir, ".plur1bus-shared") },
    // Only what belongs to Neo: its folder may hold other things as well.
    ...["workspaces", ".retrieval-receipts"].map((name) => ({ key: `neo/${name}`, path: join(neoRoot, name) })),
  ].map((place) => ({ ...place, real: nativePath(place.path) }));
  const store = nativePath(storeRoot);
  const outside = candidates.filter(({ real }) => !isWithin(real, store));
  for (const { key, path, real } of outside) {
    for (const other of [store, nativePath(stateDir), join(nativePath(stateDir), "memory", ".snapshots")]) {
      if (isWithin(other, real)) throw new Error(`The configured folder ${path} (${key}) contains ${other}`);
    }
  }
  const places = outside.filter(({ real }, index) => !outside.some((other, at) => at !== index
    && isWithin(real, other.real) && (real !== other.real || at < index)));
  return {
    storeRoot, writerRoot: configuredWriterRoot(config, stateDir),
    activeGeneration: config?.reembedding?.activeGeneration || null,
    places: places.map(({ key, path }) => {
      const link = linkInStore(path, storeRoot);
      return { key, path, ...(link ? { link } : {}) };
    }),
  };
}

/**
 * The directories in which a maintenance script must take data for live:
 * every state directory in question and the configured store.
 * @param {string} [userHome] Home directory of the user.
 * @returns {string[]} Absolute paths.
 * @throws {Error} When the configuration exists but cannot be read.
 */
export function liveStoreRoots(userHome) {
  const stateDir = openclawStateDir(process.env, userHome);
  return [...new Set([join(userHome ?? homedir(), ".openclaw"), stateDir, configuredStoreRoot(readPluginConfigFile(stateDir), stateDir, userHome)])];
}

/**
 * Where a snapshot may hold the agents of a writer directory.
 * `scripts/backup-snapshot.sh` saves the store as `memory/lancedb-namespaced`.
 * Up to 7.29.3 it kept the place below the state directory. A plain copy of the
 * store or of the writer is accepted as well.
 * @param {string} snapshotDir Snapshot directory.
 * @param {{writerRoot: string, storeRoot: string, stateDir: string}} live The live directories.
 * @returns {string[]} Candidates, the most specific one first.
 */
export function snapshotWriterRoots(snapshotDir, { writerRoot, storeRoot, stateDir }) {
  const below = (root) => {
    const path = relative(nativePath(root), nativePath(writerRoot));
    return path.split(sep)[0] === ".." || isAbsolute(path) ? null : path;
  };
  const saved = join(snapshotDir, "memory", "lancedb-namespaced");
  const inStore = below(storeRoot);
  if (inStore === null) return [saved, snapshotDir];
  const inState = below(stateDir);
  const roots = [join(saved, inStore), ...(inState === null ? [] : [join(snapshotDir, inState)]), join(snapshotDir, inStore)];
  // Next to generations, the agents at the top belong to the store before the switch.
  if (!existsSync(join(snapshotDir, "generations"))) roots.push(snapshotDir);
  return [...new Set(roots)];
}
