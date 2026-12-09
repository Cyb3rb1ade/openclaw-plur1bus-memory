import { execFile } from "node:child_process";
import { chmod, lstat, mkdtemp, readdir, readlink, rename, rm } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { promisify } from "node:util";
import { decisionError } from "../../lib/local-decision/download.js";

const execute = promisify(execFile);

// The releases contain portable binary/library names. Restrict the alphabet so
// GNU tar and bsdtar listings can be parsed without ambiguity or quoting.
const NAME = /^[A-Za-z0-9._+@-]+(?:\/[A-Za-z0-9._+@-]+)*$/;
const DOS_DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const clean = name => name.replace(/^\.\//, "").replace(/\/$/, "");
const valid = name => NAME.test(name)
  && name.split("/").every(part => part !== "." && part !== ".." && !part.endsWith(".") && !DOS_DEVICE.test(part));

/** Check both tar listings before extracting, including the complete symlink graph. */
export function inspectArchiveListing(names, details) {
  const paths = names.replace(/\r?\n$/, "").split(/\r?\n/);
  const rows = details.replace(/\r?\n$/, "").split(/\r?\n/);
  if (paths.length !== rows.length || paths.length > 2000) throw decisionError("unsafe_archive");
  const entries = new Map();
  const folded = new Set();
  for (const [index, raw] of paths.entries()) {
    const path = clean(raw);
    const detail = rows[index];
    const type = detail[0];
    const arrow = type === "l" ? detail.lastIndexOf(" -> ") : -1;
    const entry = arrow < 0 ? detail : detail.slice(0, arrow);
    if (!entry.endsWith(" " + raw)) throw decisionError("unsafe_archive");
    if ((raw === "." || raw === "./") && type === "d") continue;
    if (!valid(path) || folded.has(path.toLowerCase()) || !["-", "d", "l"].includes(type)) {
      throw decisionError("unsafe_archive");
    }
    const target = arrow < 0 ? null : detail.slice(arrow + 4);
    if (type === "l" && (!target || !valid(target))) throw decisionError("unsafe_archive");
    entries.set(path, { type, target });
    folded.add(path.toLowerCase());
  }
  for (const [path, entry] of entries) {
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
      if (entries.has(parent) && entries.get(parent).type !== "d") throw decisionError("unsafe_archive");
    }
    if (entry.type !== "l") continue;
    const seen = new Set([path]);
    let link = entry;
    let current = path;
    while (link?.type === "l") {
      current = posix.join(posix.dirname(current), link.target);
      if (seen.has(current)) throw decisionError("unsafe_archive");
      seen.add(current);
      link = entries.get(current);
    }
    if (link?.type !== "-") throw decisionError("unsafe_archive");
  }
  return entries;
}

async function validateTree(directory, entries, seen, relative = "") {
  for (const dirent of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, dirent.name);
    const key = relative + dirent.name;
    const expected = entries.get(key);
    if (expected) seen.add(key);
    if (dirent.isDirectory() && (!expected || expected.type === "d")) {
      await chmod(path, 0o700);
      await validateTree(path, entries, seen, key + "/");
    } else if (dirent.isFile() && expected?.type === "-") {
      await chmod(path, 0o600);
    } else if (!(dirent.isSymbolicLink() && expected?.type === "l" && await readlink(path) === expected.target)) {
      throw decisionError("unsafe_archive");
    }
  }
}

/** Extract a verified runtime archive with the OS tar utility and publish atomically. */
export async function extractDecisionRuntime(archive, target, server, {
  exec = execute, signal,
} = {}) {
  const env = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "TMP", "TEMP", "TMPDIR"]
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  const options = { timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true, signal,
    env: { ...env, LC_ALL: "C" } };
  const names = await exec("tar", ["-tf", archive], options);
  const details = await exec("tar", ["-tvf", archive], options);
  const entries = inspectArchiveListing(names.stdout, details.stdout);
  if (entries.get(server)?.type !== "-") throw decisionError("unsafe_archive");
  const staging = await mkdtemp(join(dirname(target), ".unpack-"));
  try {
    await exec("tar", ["--no-same-owner", "--no-same-permissions", "-xf", archive, "-C", staging], options);
    const seen = new Set();
    await validateTree(staging, entries, seen);
    if (seen.size !== entries.size) throw decisionError("unsafe_archive");
    const executable = join(staging, ...server.split("/"));
    if (!(await lstat(executable)).isFile()) throw decisionError("unsafe_archive");
    await chmod(executable, 0o700);
    // An interrupted previous preparation may have left an unpacked directory.
    await rm(target, { recursive: true, force: true });
    await rename(staging, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
