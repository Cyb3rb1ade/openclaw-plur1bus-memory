/**
 * scripts/lib/gateway-process.mjs — is an OpenClaw gateway running?
 *
 * The one check of all maintenance scripts that write to the store while the
 * gateway has to stand still. Linux: the systemd user unit and /proc. macOS:
 * `ps`. Windows: Win32_Process through PowerShell. Without an answer the
 * gateway counts as running, and `gatewayRefusal` says why.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import { windowsPowerShell } from "../../lib/platform.js";

const ACTIVE_STATES = new Set(["active", "activating", "reloading", "deactivating"]);
const INTERPRETER_RE = /^(node|nodejs|bun|deno)[0-9.]*$/;
const INTERPRETER_EXE_RE = /^(?:node|nodejs|bun|deno|openclaw)[^\\/]*\.exe$/i;
// These subcommands of `openclaw gateway` talk to the gateway or its service. Any other word counts as a gateway.
const CLIENT_COMMAND_RE = /^(?:status|start|stop|restart|install|uninstall|call|health|probe|discover|stability|diagnostics|usage-cost|suspend|resume|auth-token|recover-lock|restart-handoff)(?![\w-])/;
const SHELL_RE = /^-?(?:(?:ba|z|da|k|fi|c|tc)?sh|cmd|powershell|pwsh)(?:\.exe)?$/i;
const SHELL_COMMAND_RE = /^(?:-[a-z]*c|-command|-encodedcommand|\/c)$/i;
const TIMEOUT_MS = 120_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const WINDOWS_PROCESSES = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId, Name, CommandLine)";

/** The word that makes `openclaw` a gateway, or an embedded agent. */
const runsGateway = (part, index, list) => part === "gateway" && !CLIENT_COMMAND_RE.test(list[index + 1] ?? "");
const isRole = (part, index, list) => part === "agent" || runsGateway(part, index, list);

/**
 * Whether one command line is the gateway or an embedded `openclaw agent`
 * run: the process title openclaw-gateway, an openclaw executable, or a
 * node/bun/deno interpreter running an openclaw script, each followed by the
 * argument "gateway" or "agent". Viewers such as
 * `journalctl --user -u openclaw-gateway` and clients such as
 * `openclaw gateway status` do not count.
 * @param {string[]} args /proc/<pid>/cmdline split at NUL
 * @returns {boolean}
 */
export function isGatewayProcessArgs(args) {
  let list = (Array.isArray(args) ? args : []).map((part) => String(part)).filter(Boolean);
  // A process title arrives as one argument with spaces.
  if (list.length === 1) list = list[0].trim().split(/\s+/);
  if (list.length === 0) return false;
  const exe = basename(list[0]);
  if (exe === "openclaw-gateway") return true;
  const role = list.findIndex((part, i) => i > 0 && isRole(part, i, list));
  if (role < 0) return false;
  if (/openclaw/i.test(exe)) return true;
  return INTERPRETER_RE.test(exe) && list.slice(1, role).some((part) => /openclaw/i.test(part));
}

/** A gateway behind a wrapper (`sudo`, `timeout`) or with openclaw only in a later path counts, too. */
const isGateway = (args) => isGatewayProcessArgs(args) || (args.some(runsGateway) && args.some((part) => /openclaw/.test(part)));

/**
 * The host gives every command but the foreground gateway this process title.
 * An embedded `openclaw agent --local`, which writes to the store, then looks
 * like `openclaw logs`.
 */
const hidesCommand = (args) => args.length === 1 && args[0].trim() === "openclaw";

/**
 * The same for a command line that arrives as text. Without NUL separators a
 * path with spaces falls apart, so the words before the role decide. A shell
 * that got its commands as text is none: what it starts has its own line.
 * @param {string} line
 * @returns {string[]|null} The words of a gateway, null for anything else
 */
function gatewayWords(line) {
  const words = Array.from(line.matchAll(/"([^"]*)"|(\S+)/g), ([, quoted, plain]) => quoted ?? plain).filter(Boolean);
  const command = words.findIndex((word, i) => i > 0 && !/^[-/]/.test(word));
  if (SHELL_RE.test(words[0]?.split(/[\\/]/).at(-1) ?? "") && words.slice(1, command < 0 ? undefined : command).some((word) => SHELL_COMMAND_RE.test(word))) return null;
  const role = words.findIndex((word, i) => i > 0 && isRole(word, i, words));
  return isGateway(words) || (role > 0 && words.slice(0, role).some((word) => /openclaw/i.test(word))) ? words : null;
}

const describeCommand = (args) => args.slice(0, 4).map((part) => (part.length > 80 ? `${part.slice(0, 77)}...` : part)).join(" ");
const describeFailure = (error) => String(error?.code || error?.name || "error");

function systemdState(run) {
  try {
    return String(run("systemctl", ["--user", "is-active", "openclaw-gateway"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).trim();
  } catch (error) {
    // is-active exits non-zero for inactive/failed; the state is on stdout.
    return String(error?.stdout || "").trim() || "unknown";
  }
}

/** The processes above this one, given the parent of each. */
function ancestors(parentOf) {
  const seen = new Set();
  for (let pid = process.ppid; pid > 1 && !seen.has(pid); pid = parentOf(pid)) seen.add(pid);
  return seen;
}

/** The parent of a process, 0 when it cannot be read: a hidden command then stays unexplained. */
function linuxParent(proc, pid) {
  try {
    // The name in parentheses may hold spaces and parentheses itself.
    return Number(readFileSync(join(proc, String(pid), "stat"), "utf8").split(")").at(-1).trim().split(" ")[1]) || 0;
  } catch {
    return 0;
  }
}

/**
 * Hidden commands that may write to the store. One that started this script,
 * directly or through a shell, waits for it.
 */
const unexplained = (hidden, parentOf) => {
  if (hidden.length === 0) return hidden;
  const above = ancestors(parentOf);
  return hidden.filter((pid) => !above.has(Number(pid)));
};

function linuxProcesses(proc) {
  const processes = [];
  const hidden = [];
  let unreadable = 0;
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let args;
    try {
      args = readFileSync(join(proc, name, "cmdline"), "utf8").split("\0").filter(Boolean);
    } catch (error) {
      // ENOENT/ESRCH: the process ended between readdir and read.
      if (error?.code !== "ENOENT" && error?.code !== "ESRCH") unreadable += 1;
      continue;
    }
    if (isGateway(args)) processes.push({ pid: name, command: describeCommand(args) });
    else if (hidesCommand(args)) hidden.push(name);
  }
  return { processes, unreadable, unclear: unexplained(hidden, (pid) => linuxParent(proc, pid)) };
}

function macProcesses(run) {
  const processes = [];
  const hidden = [];
  const rows = String(run("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER }))
    .split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean);
  // At least this process has to be in the list.
  if (!rows.some(([, pid]) => Number(pid) === process.pid)) throw Object.assign(new Error("incomplete process list"), { code: "incomplete" });
  for (const [, pid, , line] of rows) {
    const words = Number(pid) === process.pid ? null : gatewayWords(line);
    if (words) processes.push({ pid, command: describeCommand(words) });
    else if (hidesCommand([line])) hidden.push(pid);
  }
  const parents = new Map(rows.map(([, pid, parent]) => [Number(pid), Number(parent)]));
  return { processes, unreadable: 0, unclear: unexplained(hidden, (pid) => parents.get(pid) ?? 0) };
}

function windowsProcesses(run) {
  // Windows PowerShell cannot load the modules that PowerShell 7 names here.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
  const list = JSON.parse(String(run(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESSES],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER })).replace(/^\uFEFF/, ""));
  if (!Array.isArray(list) || !list.some((entry) => entry?.ProcessId === process.pid)) throw Object.assign(new Error("incomplete process list"), { code: "incomplete" });
  const processes = [];
  let unreadable = 0;
  for (const { ProcessId: pid, Name: name, CommandLine: line } of list) {
    if (pid === process.pid) continue;
    if (!line) {
      // Windows hides the command line of another user or of an elevated process.
      if (INTERPRETER_EXE_RE.test(String(name))) unreadable += 1;
      continue;
    }
    const words = gatewayWords(line);
    if (words) processes.push({ pid: String(pid), command: describeCommand(words) });
  }
  return { processes, unreadable };
}

/**
 * Whether the gateway (or an embedded `openclaw agent` run) is up. A process
 * list that cannot be read counts as running (fail-safe), and so does a node
 * process on Windows whose command line is hidden, or elsewhere an `openclaw`
 * process that does not show which command it runs.
 * @param {{platform?: string, run?: Function, proc?: string}} [options] `run` stands in for execFileSync (tests)
 * @returns {{running: boolean, systemd: string, processes: Array<{pid: string, command: string}>, unreadable: number, reason?: string}}
 *   `systemd` is `not-used` on macOS and Windows, `unreadable` is -1 without any process list
 */
export function detectGatewayRunning({ platform = process.platform, run = execFileSync, proc = "/proc" } = {}) {
  const systemd = platform === "darwin" || platform === "win32" ? "not-used" : systemdState(run);
  let found;
  try {
    if (platform === "darwin") found = macProcesses(run);
    else if (platform === "win32") found = windowsProcesses(run);
    else found = linuxProcesses(proc);
  } catch (error) {
    return { running: true, systemd, processes: [], unreadable: -1, reason: `process list unreadable: ${describeFailure(error)}` };
  }
  const { processes, unreadable, unclear = [] } = found;
  const reason = platform === "win32" && unreadable > 0 ? `${unreadable} node processes hide their command line, try an elevated shell`
    : unclear.length > 0 ? `an openclaw command without visible arguments runs as pid ${unclear.join(", ")}` : null;
  return {
    running: ACTIVE_STATES.has(systemd) || processes.length > 0 || reason !== null,
    systemd, processes, unreadable,
    ...(reason ? { reason } : {}),
  };
}

/**
 * One line for a refusal: systemd state and the matched processes.
 * @param {boolean|{systemd?: string, processes?: Array<string|{pid: string, command: string}>, unreadable?: number, reason?: string}} gateway
 * @returns {string}
 */
export function describeGateway(gateway) {
  if (typeof gateway === "boolean") return gateway ? "running" : "stopped";
  const parts = gateway?.systemd === "not-used" ? [] : [`systemd openclaw-gateway: ${gateway?.systemd || "unknown"}`];
  for (const proc of (gateway?.processes || []).slice(0, 5)) {
    parts.push(typeof proc === "object" ? `pid ${proc.pid}: ${proc.command}` : `pid ${proc}`);
  }
  if (gateway?.reason) parts.push(gateway.reason);
  else if (gateway?.unreadable < 0) parts.push("process list unreadable");
  return parts.join("; ");
}

/**
 * Why a script does not write now.
 * @param {boolean|object} gateway Result of `detectGatewayRunning`
 * @returns {string}
 */
export function gatewayRefusal(gateway) {
  const isUnknown = typeof gateway === "object" && gateway?.reason && !gateway.processes?.length && !ACTIVE_STATES.has(gateway.systemd);
  return isUnknown ? `cannot tell whether the gateway is running (${describeGateway(gateway)}); stop it and ${gateway.unreadable ? "make the process list readable" : "end the named processes"} before --apply`
    : `gateway is running (${describeGateway(gateway)}); stop it before --apply`;
}
