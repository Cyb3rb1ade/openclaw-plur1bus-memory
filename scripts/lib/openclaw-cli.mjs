/**
 * openclaw-cli.mjs — shared spawnSync wrapper around the `openclaw` CLI,
 * used by every PLUR1BUS setup/repair script that shells out to it
 * (setup-feature-crons.mjs, repair-dreaming-cron.mjs, ...). Runs entirely
 * as the invoking user — no root, no sudo, no system paths.
 */

import { spawnSync } from "node:child_process";

import { openclawHostOnPath } from "../../lib/setup/openclaw-package.js";

/**
 * The Windows host installs `openclaw.cmd`, which cannot be started without a
 * shell, and a shell would interpret the arguments. Start what it starts.
 */
function openclawCommand(env, platform) {
  if (platform === "win32") {
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
    const script = openclawHostOnPath({ pathValue: env[pathKey], platform })?.script;
    if (script) return [process.execPath, script];
  }
  return ["openclaw"];
}

// Node stops the child at 1 MiB by default. A full config snapshot gets close to that.
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * @param {string[]} args — argv passed to the `openclaw` binary
 * @param {number} [timeout] — timeout in ms (default 15000)
 * @param {{env?: object, platform?: string}} [options] — optional environment override; tests inject the platform
 * @returns {{ok: boolean, stdout: string, stderr: string, status: number|null, error: Error|undefined}}
 */
export function openclaw(args, timeout = 15000, options = {}) {
  let command;
  try {
    command = openclawCommand(options.env ?? process.env, options.platform ?? process.platform);
  } catch (error) {
    return { ok: false, stdout: "", stderr: "", status: null, error };
  }
  const r = spawnSync(command[0], [...command.slice(1), ...args], {
    encoding: "utf8", timeout, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true, ...(options.env ? { env: options.env } : {}),
  });
  return { ok: r.status === 0 && !r.error, stdout: r.stdout ?? "", stderr: r.stderr ?? "", status: r.status, error: r.error };
}
