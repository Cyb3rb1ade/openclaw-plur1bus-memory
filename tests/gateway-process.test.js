/**
 * scripts/lib/gateway-process.mjs: the one gateway check of the maintenance
 * scripts, on every platform (N59-A-4).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { describeGateway, detectGatewayRunning, gatewayRefusal } from "../scripts/lib/gateway-process.mjs";
import { assertGatewayStopped } from "../scripts/lib/memory-backfill.mjs";

const failing = (code, stdout) => () => { throw Object.assign(new Error("injected"), { code, stdout }); };
const self = process.pid;

/** A /proc with one process per command line, from pid 5000 on. */
function procOf(lines) {
  const dir = makeTempDir("proc-");
  for (const [index, args] of lines.entries()) {
    mkdirSync(join(dir, String(5000 + index)));
    writeFileSync(join(dir, String(5000 + index), "cmdline"), `${args.join("\0")}\0`);
  }
  return dir;
}

describe("gateway check", () => {
  it("reads the process list of this system", () => {
    // A gateway may run here, or not. That the list can be read is what counts.
    const state = detectGatewayRunning();
    assert.notEqual(state.unreadable, -1, JSON.stringify(state));
    assert.equal(state.systemd === "not-used", ["darwin", "win32"].includes(process.platform));
  });

  it("macOS: finds the gateway in the output of ps", () => {
    const ps = (...lines) => {
      const calls = [];
      const run = (file, args) => { calls.push([file, args]); return `${[`  ${self}  ${process.ppid} node openclaw gateway`, "    1     0 /sbin/launchd", ...lines].join("\n")}\n`; };
      return { calls, state: detectGatewayRunning({ platform: "darwin", run }) };
    };
    const stopped = ps("  70     1 tail -f /Users/x/.openclaw/logs/gateway.log", "  71    70 node /Users/x/openclaw-plur1bus-memory/scripts/build-fts-index.mjs --agent main");
    assert.deepEqual(stopped.state, { running: false, systemd: "not-used", processes: [], unreadable: 0 });
    assert.deepEqual(stopped.calls, [["/bin/ps", ["-axww", "-o", "pid=,ppid=,command="]]]);
    assertGatewayStopped(() => stopped.state);
    for (const line of [
      "/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/openclaw/dist/index.js gateway --port 18789",
      "/Users/x/My Tools/node /Users/x/My Tools/openclaw/dist/index.js gateway",
      "openclaw-gateway",
      "node /opt/openclaw/openclaw.mjs gateway run --force",
      "sudo openclaw --profile work gateway",
      "node /opt/openclaw/openclaw.mjs agent --message x",
    ]) {
      const { state } = ps(` 4242     1 ${line}`);
      assert.deepEqual([state.running, state.processes.map(({ pid }) => pid)], [true, ["4242"]], line);
      assert.match(gatewayRefusal(state), /^gateway is running \(pid 4242: .*\); stop it before --apply$/);
      assert.throws(() => assertGatewayStopped(() => state), /cannot be proved stopped \(pid 4242: /);
    }
  });

  it("Windows: finds the gateway in Win32_Process, a hidden node process is no answer", () => {
    const list = (...rows) => {
      const run = (file, args, options) => {
        assert.match(file, /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
        assert.equal(Object.keys(options.env).some((name) => name.toLowerCase() === "psmodulepath"), false);
        return `\uFEFF${JSON.stringify([{ ProcessId: self, Name: "node.exe", CommandLine: "node openclaw gateway" }, { ProcessId: 4, Name: "System", CommandLine: null }, ...rows])}`;
      };
      return detectGatewayRunning({ platform: "win32", run });
    };
    const stopped = list({ ProcessId: 7, Name: "node.exe", CommandLine: "node C:\\app\\server.js" });
    assert.deepEqual(stopped, { running: false, systemd: "not-used", processes: [], unreadable: 0 });
    assertGatewayStopped(() => stopped);
    const running = list({ ProcessId: 4242, Name: "node.exe", CommandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\x y\\npm\\node_modules\\openclaw\\dist\\index.js" gateway --port 18789' });
    assert.deepEqual([running.running, running.processes[0].pid], [true, "4242"]);
    const hidden = list({ ProcessId: 9, Name: "node.exe", CommandLine: null });
    assert.deepEqual([hidden.running, hidden.unreadable], [true, 1]);
    assert.match(gatewayRefusal(hidden), /^cannot tell whether the gateway is running \(1 node processes hide their command line, try an elevated shell\)/);
    assert.throws(() => assertGatewayStopped(() => hidden), /cannot be proved stopped/);
  });

  it("Linux: systemd or a process of either form counts, also behind a wrapper", () => {
    const inactive = failing(3, "inactive\n");
    const state = (args, run = inactive) => detectGatewayRunning({ platform: "linux", run, proc: procOf(args) });
    assert.deepEqual(state([["journalctl", "-u", "openclaw-gateway"], ["node", "x.js"]]), { running: false, systemd: "inactive", processes: [], unreadable: 0 });
    assert.equal(state([], () => "active\n").running, true);
    for (const args of [
      ["node", "/usr/lib/node_modules/openclaw/dist/index.js", "gateway"], ["openclaw gateway   "], ["openclaw", "agent", "--message", "x"],
      // Only the scripts for the full-text index, the sensitivity and the re-embedding knew these.
      ["timeout", "60", "node", "/usr/lib/node_modules/openclaw/dist/index.js", "gateway"], ["node", "run.js", "gateway", "--config", "/x/openclaw.json"],
    ]) assert.equal(state([args]).running, true, args.join(" "));
  });

  it("N60-A-5 stopping the gateway and writing in one line works on every platform", () => {
    const chain = "openclaw gateway stop && node /x/scripts/build-fts-index.mjs --all --apply";
    const mac = (line) => detectGatewayRunning({ platform: "darwin", run: () => `${self} 1 node x\n4242 1 ${line}\n` });
    const windows = (CommandLine) => detectGatewayRunning({ platform: "win32", run: () => JSON.stringify([{ ProcessId: self, Name: "node.exe", CommandLine: "node x" }, { ProcessId: 4242, Name: "x.exe", CommandLine }]) });
    for (const state of [
      mac(`zsh -c ${chain}`), mac(`-zsh -lc ${chain} && openclaw gateway`), mac(`ssh studio ${chain}`), mac("node /opt/homebrew/bin/openclaw gateway status --deep"),
      windows("powershell.exe -NoProfile -Command openclaw gateway stop; node x.mjs; openclaw gateway"),
      windows('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -ExecutionPolicy Bypass -Command openclaw gateway stop; node x.mjs'),
      windows(`C:\\Windows\\System32\\cmd.exe /d /s /c openclaw gateway stop && node x.mjs`),
      detectGatewayRunning({ platform: "linux", run: failing(3, "inactive\n"), proc: procOf([["bash", "-c", chain], ["node", "/usr/bin/openclaw", "gateway", "restart"]]) }),
    ]) assert.deepEqual([state.running, state.processes], [false, []]);
    // A shell that is the gateway's wrapper script, and an unknown subcommand, still count.
    for (const line of ["bash /usr/local/bin/openclaw gateway run", "node /opt/openclaw/openclaw.mjs gateway serve"]) assert.equal(mac(line).running, true, line);
  });

  it("N60-A-4 an openclaw process that hides its command stops the writing, unless it started this script", () => {
    const inactive = failing(3, "inactive\n");
    // The host names every command like this, the embedded agent as well.
    const linux = (parent, args = ["openclaw"]) => {
      const proc = procOf([args]);
      mkdirSync(join(proc, String(process.ppid)));
      writeFileSync(join(proc, String(process.ppid), "cmdline"), "sh\0-c\0x\0");
      writeFileSync(join(proc, String(process.ppid), "stat"), `${process.ppid} (a (b) c) S ${parent} 1 1`);
      return detectGatewayRunning({ platform: "linux", run: inactive, proc });
    };
    const mac = (parent) => detectGatewayRunning({ platform: "darwin", run: () => `${self} ${process.ppid} node x\n${process.ppid} ${parent} sh -c x\n5000 1 openclaw   \n` });
    for (const state of [linux(1), mac(1)]) {
      assert.deepEqual([state.running, state.processes, state.unreadable], [true, [], 0]);
      assert.match(gatewayRefusal(state), /^cannot tell whether the gateway is running \(.*runs as pid 5000\); stop it and end the named processes before --apply$/);
      assert.throws(() => assertGatewayStopped(() => state), /cannot be proved stopped \(.*pid 5000\)/);
    }
    for (const state of [linux(5000), mac(5000)]) assert.deepEqual([state.running, "reason" in state], [false, false]);
    // A gateway does not wait for what it starts.
    assert.equal(linux(5000, ["node", "/x/openclaw/dist/index.js", "gateway"]).running, true);
  });

  it("without any answer nothing is written, and the message says so", () => {
    for (const [platform, run] of [
      ["linux", failing(3, "inactive\n")], ["darwin", failing("ENOENT")], ["win32", failing("ETIMEDOUT")],
      ["darwin", () => ""], ["win32", () => "[]"], ["win32", () => "no JSON"],
    ]) {
      const state = detectGatewayRunning({ platform, run, proc: join(makeTempDir("proc-"), "missing") });
      assert.deepEqual([state.running, state.unreadable, state.processes], [true, -1, []], platform);
      assert.match(gatewayRefusal(state), /^cannot tell whether the gateway is running \(.*process list unreadable: \w+\)/);
      assert.throws(() => assertGatewayStopped(() => state), /process list unreadable/);
    }
    assert.match(describeGateway({ running: true, systemd: "active", processes: [], unreadable: -1 }), /active; process list unreadable$/);
  });
});
