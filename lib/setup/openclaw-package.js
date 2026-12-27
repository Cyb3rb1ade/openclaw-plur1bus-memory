/**
 * Find the installed OpenClaw host behind the `openclaw` command. On Linux and
 * macOS an npm installation links the command to openclaw.mjs. Windows, pnpm
 * and the host's Git installation use a small wrapper instead, which names the
 * script it starts. Node built-ins only.
 */

import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";

const MAX_WRAPPER_BYTES = 64 * 1024;
const OWN_FOLDER = /^(?:%~dp0|%dp0%|\$basedir|\$\{basedir\})[\\/]*/;
// What a shell takes as one word: "…", '…', an escaped character, or plain text.
const SHELL_WORD = /(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\;&|()<>])+/g;
const SHELL_PART = /"((?:[^"\\]|\\.)*)"|'([^']*)'|\\(.)/g;
const isScript = (path) => [".js", ".mjs"].includes(extname(path).toLowerCase());

function openclawManifestIn(directory) {
  const manifestPath = join(directory, "package.json");
  if (!existsSync(manifestPath)) return null;
  return JSON.parse(readFileSync(manifestPath, "utf8"))?.name === "openclaw" ? manifestPath : null;
}

/**
 * @param {string|undefined} entryPath a file inside the package, a link to one, or the
 *   launcher of a Git installation, which stays the entry point of a Gateway it starts
 * @returns {string|null} package.json of the OpenClaw package that holds it
 */
export function manifestFromEntry(entryPath) {
  if (typeof entryPath !== "string" || entryPath.length === 0) return null;
  let current;
  try {
    const entry = realpathSync(entryPath);
    current = dirname(entry);
    if (basename(entry) === "openclaw-launcher.mjs") {
      // It lies beside the release it selects. Older ones kept npm's global layout.
      const release = openclawManifestIn(join(current, "openclaw"))
        ?? openclawManifestIn(join(current, "lib", "node_modules", "openclaw"));
      if (release) return release;
    }
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  for (let depth = 0; depth < 8; depth += 1) {
    const manifestPath = openclawManifestIn(current);
    if (manifestPath) return manifestPath;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * The words of a shell script without their quoting. A variable stands for the
 * one absolute path the script assigns to it, `${NAME:-path}` for that path; nothing else is expanded or run.
 */
function shellWords(text) {
  const words = text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).flatMap((line) => (line.match(SHELL_WORD) ?? [])
    .map((word) => word.replace(SHELL_PART, (_, double, single, escaped) =>
      double?.replace(/\\(["\\$`])/g, "$1") ?? single ?? escaped)));
  const paths = new Map();
  return words.map((word) => {
    const expanded = word.replace(/\$(?:(\w+)|\{(\w+)(?::?-([^{}]*))?\})/g, (reference, plain, braced, fallback) => {
      const name = plain ?? braced;
      return (paths.has(name) ? paths.get(name) : fallback) ?? reference;
    });
    const [, name, value] = /^(\w+)=(.*)$/s.exec(expanded) ?? [];
    // Two values mean a branch that only the shell can decide.
    if (paths.has(name)) paths.set(name, paths.get(name) === value ? value : null);
    else if (name && isAbsolute(value)) paths.set(name, value);
    return expanded;
  });
}

/** The scripts a wrapper file names, `%~dp0` and `$basedir` being its own folder. */
function wrapperScripts(wrapperPath) {
  const file = statSync(wrapperPath);
  if (!file.isFile() || file.size > MAX_WRAPPER_BYTES) return [];
  const text = readFileSync(wrapperPath, "utf8");
  // In a batch file the backslash separates folders and only "…" quotes.
  const words = [".cmd", ".bat"].includes(extname(wrapperPath).toLowerCase())
    ? [...text.matchAll(/"([^"\r\n]*)"/g)].map(([, word]) => word) : shellWords(text);
  const scripts = [];
  for (const named of words.filter(isScript)) {
    const own = named.replace(OWN_FOLDER, "");
    const script = own === named ? named : resolve(dirname(wrapperPath), ...own.split(/[\\/]+/));
    if (isAbsolute(script) && existsSync(script)) scripts.push(script);
  }
  return scripts;
}

function hostBehind(executablePath) {
  const real = realpathSync(executablePath);
  const wrapped = isScript(real) || extname(real).toLowerCase() === ".exe" ? [] : wrapperScripts(executablePath);
  for (const script of wrapped) {
    const manifestPath = manifestFromEntry(script);
    if (manifestPath) return { script, manifestPath };
  }
  const manifestPath = manifestFromEntry(real);
  return manifestPath && { script: isScript(real) ? real : null, manifestPath };
}

/**
 * @param {{pathValue?: string, platform?: string}} [options]
 * @returns {{script: string|null, manifestPath: string}|null} the host the first usable `openclaw` on PATH starts;
 *   `script` is what its command runs with Node
 */
export function openclawHostOnPath({ pathValue = process.env.PATH, platform = process.platform } = {}) {
  if (typeof pathValue !== "string" || pathValue.length === 0) return null;
  const executableNames = platform === "win32" ? ["openclaw.cmd", "openclaw.exe", "openclaw"] : ["openclaw"];
  for (const directory of pathValue.split(platform === "win32" ? ";" : ":")) {
    // An empty PATH element means cwd. Do not search it for a privileged cron
    // runner: the active host CLI must live in an explicit PATH directory.
    if (!directory) continue;
    for (const executableName of executableNames) {
      const executablePath = join(directory, executableName);
      try {
        accessSync(executablePath, constants.X_OK);
      } catch (error) {
        // ENOTDIR: a PATH entry that names a file, which a shell skips too.
        if (["ENOENT", "ENOTDIR", "EACCES"].includes(error?.code)) continue;
        throw error;
      }
      const host = hostBehind(executablePath);
      if (host) return host;
    }
  }
  return null;
}
