/** Whether a script was started directly, shared by every script that can also be imported. */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Compares the real files. `import.meta.url` is resolved and percent-encoded,
 * `process.argv[1]` is the path as typed: compared as strings they differ
 * behind a symlink (pnpm, npm link, a linked state folder) and for spaces or
 * umlauts, and the script would do nothing and still exit with 0.
 *
 * @param {string} moduleUrl `import.meta.url` of the calling script
 * @param {string} [entry] the started file
 * @returns {boolean}
 */
export function isMain(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch (error) {
    // `node -e … word` leaves an argument here that names no file.
    if (["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error?.code)) return false;
    throw error;
  }
}
