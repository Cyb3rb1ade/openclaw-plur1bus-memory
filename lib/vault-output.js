import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { canonicalVaultTarget } from "./obsidian/safe-paths.js";
import { writeFileAtomicSync } from "./atomic-file.js";

function checkedChild(parent, name, directory) {
  if (!parent?.trim() || basename(name) !== name || /[/\\]/.test(name)) throw new Error("Invalid output path");
  const child = join(parent, name);
  const stat = lstatSync(child, { throwIfNoEntry: false });
  if (stat && !(directory ? stat.isDirectory() : stat.isFile())) throw new Error("Unsafe output target");
  const path = canonicalVaultTarget(parent, child);
  if (!path) throw new Error("Unsafe output path");
  return path;
}

/** Resolve one directory at a time, checking the lexical path before realpath. */
export function outputDirectory(root, parts, create = true) {
  let dir = root;
  for (const part of parts) {
    dir = checkedChild(dir, part, true);
    if (!lstatSync(dir, { throwIfNoEntry: false })) {
      if (!create) return null;
      mkdirSync(dir, { mode: 0o700 });
    }
  }
  return dir;
}

/** Resolve a regular file or a vacant name in a checked directory. */
export function outputFile(dir, name) {
  return checkedChild(dir, name, false);
}

function stamped(body) {
  const digest = createHash("sha256").update(body).digest("hex");
  return body + "\n<!-- plur1bus-generated:" + digest + " -->\n";
}

/** Only unmodified, generated Markdown is eligible for replacement. */
export function generatedBody(path) {
  const text = readFileSync(path, "utf8");
  const end = text.lastIndexOf("\n<!-- plur1bus-generated:");
  if (end < 0) return null;
  const body = text.slice(0, end);
  return stamped(body) === text ? body : null;
}

/** Publish a new file or replace the exact generated revision read by the caller. */
export function publishGenerated(path, body, previous = null) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat ? !stat.isFile() || previous === null || generatedBody(path) !== previous : previous !== null) {
    throw new Error("Output changed");
  }
  writeFileAtomicSync(path, stamped(body), { mode: 0o600 });
}

/** Publish a recurring Markdown report without replacing user-owned content.
 * @param {string} path Preferred report path
 * @param {string} body Generated Markdown
 * @returns {string} Actual report path
 */
export function publishReport(path, body) {
  const name = basename(path, ".md");
  for (let revision = 0; revision < 100; revision++) {
    const target = outputFile(dirname(path), revision ? `${name}-${revision}.md` : basename(path));
    const exists = lstatSync(target, { throwIfNoEntry: false });
    const previous = exists ? generatedBody(target) : null;
    if (exists && previous === null) continue;
    publishGenerated(target, body, previous);
    return target;
  }
  throw new Error("No vacant report path");
}
