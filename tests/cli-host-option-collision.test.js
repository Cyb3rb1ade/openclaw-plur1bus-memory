import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Command } from "commander";
import { registerMediaCli } from "../adapter/openclaw/register-media-api.js";
import { registerInstanceCli } from "../adapter/openclaw/register-instance-api.js";
import { registerReembeddingRuntime } from "../lib/setup/reembedding-plugin-runtime.js";

// Global options of the openclaw CLI (host 2026.12.4: cli-root-options.mjs and the root program in the help module). The host reads them at ANY
// position of the command line, so a plugin command can never own them (`--profile` switched the state directory instead of selecting a target).
const HOST_GLOBAL_FLAGS = ["--profile", "--dev", "--log-level", "--container", "--no-color", "--color", "--help", "-h", "--version", "-V", "--update"];

function collectFlags(command, path = []) {
  const found = [];
  for (const option of command.options) {
    for (const flag of [option.long, option.short]) if (flag) found.push({ flag, command: [...path, command.name()].join(" ") });
  }
  for (const sub of command.commands) found.push(...collectFlags(sub, [...path, command.name()]));
  return found;
}

function registeredPluginCommands() {
  const program = new Command();
  const root = program.command("plur1bus");
  const noop = { callGateway: async () => ({ ok: true }), write: () => {}, setExitCode: () => {} };
  registerMediaCli(root, noop);
  registerInstanceCli(root, noop);
  const clis = [];
  registerReembeddingRuntime({
    api: { registerGatewayMethod() {}, registerCli(registrar) { clis.push(registrar); }, session: { controls: { registerSessionAction() {} } } },
    coordinator: { status: async () => null, plan: async () => ({}), apply: async () => ({}), resume: async () => ({}), validate: async () => ({}) },
    switchRuntime: { switchGeneration: async () => ({}), planManualRollback: async () => ({}) }, readConfirmationToken: async () => "t",
  });
  for (const registrar of clis) registrar({ program });
  return program;
}

test("no plugin CLI option collides with a global option of the host CLI", () => {
  const flags = collectFlags(registeredPluginCommands());
  assert.ok(flags.length > 40, "the walk must reach the options of media, instance and reembedding");
  const clashes = flags.filter(({ flag }) => HOST_GLOBAL_FLAGS.includes(flag));
  assert.deepEqual(clashes, []);
});

test("the renamed target options exist and the old --profile spelling is gone", () => {
  const flags = collectFlags(registeredPluginCommands()).map(({ flag }) => flag);
  for (const name of ["--target-profile", "--embedding-profile"]) assert.ok(flags.includes(name), name);
  assert.ok(!flags.includes("--profile"));
});

test("the hard-coded list still matches the installed host (skipped without a host)", { skip: !existsSync("/usr/lib/node_modules/openclaw/cli-root-options.mjs") }, () => {
  const source = readFileSync("/usr/lib/node_modules/openclaw/cli-root-options.mjs", "utf8");
  const quoted = [...source.matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]).filter((f) => f !== "--");
  for (const flag of quoted) assert.ok(HOST_GLOBAL_FLAGS.includes(flag), `host global option ${flag} missing from the test list`);
});

test("the changelog does not name the removed --profile option as a CLI flag (only the rename note may)", () => {
  const text = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const unreleased = text.slice(text.indexOf("## [Unreleased]"), text.indexOf("\n## [", text.indexOf("## [Unreleased]") + 5));
  const bad = unreleased.split("\n").filter((line) => /(?<![-\w])--profile(?![-\w])/.test(line) && !/Umbenannt/.test(line));
  assert.deepEqual(bad.map((line) => line.slice(0, 80)), []);
});
