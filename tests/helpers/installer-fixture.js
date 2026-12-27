/**
 * Runs scripts/install-memory-system.sh in a throwaway installation: every host
 * tool is a stand-in, HOME lies below the temporary directory.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as lancedb from "@lancedb/lancedb";
import { makeTempDir } from "./temp-dir.js";

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const pluginId = "memory-lancedb-namespaced";
const hasJq = spawnSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).status === 0;
const bashMajor = Number(spawnSync("bash", ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).stdout?.trim());
export const supported = process.platform !== "win32" && hasJq && bashMajor >= 4;
export const rsync3 = /^rsync\s+version 3\./.test(spawnSync("rsync", ["--version"], { encoding: "utf8" }).stdout ?? "");
export const installerTest = (name, fn) => test(name, { skip: supported ? false : "needs a POSIX host with jq and Bash 4 or newer" }, fn);

/** An installation source, a target below its own HOME, and stand-ins for the host tools. */
export function fixture(t, config, { withLanceDb = true, homeName = "home", stateName = `${homeName}/.openclaw`, copyFiles = false } = {}) {
  // The installer names the resolved target; the temporary directory may lie behind a link (macOS).
  const dir = realpathSync(makeTempDir("installer-existing-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const home = path.join(dir, homeName);
  const state = path.join(dir, stateName);
  const cwd = path.join(dir, "cwd");
  const bin = path.join(dir, "bin");
  for (const folder of [bin, cwd, home, state, path.join(source, "scripts/lib"), path.join(source, "extensions", pluginId), path.join(source, "extensions/memory-lancedb-stock")]) {
    mkdirSync(folder, { recursive: true });
  }
  for (const file of ["scripts/install-memory-system.sh", "scripts/snapshot-store.mjs", "scripts/lib/installer-config.mjs", "scripts/lib/agent-tables.mjs", "scripts/lib/is-main.mjs", "scripts/lib/patch-agents-memory-instructions.mjs", "package.json"]) {
    copyFileSync(path.join(repo, file), path.join(source, file));
  }
  symlinkSync(path.join(repo, "lib"), path.join(source, "lib"), "dir");
  if (withLanceDb) symlinkSync(path.join(repo, "node_modules"), path.join(source, "node_modules"), "dir");
  const configPath = path.join(state, "openclaw.json");
  writeFileSync(configPath, typeof config === "string" ? config : JSON.stringify(typeof config === "function" ? config(state) : config));
  if (!copyFiles) writeFileSync(path.join(bin, "rsync"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // Joins its arguments for the shell of the target, like the real one. That shell has the HOME of the target.
  writeFileSync(path.join(bin, "ssh"), `#!/bin/sh
while [ "\${1#-}" != "$1" ]; do [ "$1" = -o ] && shift; shift; done
shift
HOME="${home}" exec sh -c "$*"
`, { mode: 0o755 });
  writeFileSync(path.join(bin, "crontab"), `#!/bin/sh
if [ "$1" = -l ]; then cat "${dir}/crontab" 2>/dev/null; else cat > "${dir}/crontab.new" && mv "${dir}/crontab.new" "${dir}/crontab"; fi
`, { mode: 0o755 });
  writeFileSync(path.join(bin, "openclaw"), `#!/bin/sh
case "$*" in
  --version) echo 'OpenClaw 2026.8.33' ;;
  'gateway status --json --no-probe') cat "${dir}/gateway.json" ;;
esac
`, { mode: 0o755 });
  const gateway = (status) => writeFileSync(path.join(dir, "gateway.json"), JSON.stringify({
    config: { cli: { path: configPath }, daemon: { path: configPath } }, service: { runtime: { status } }, port: { status: "free" },
  }));
  gateway("stopped");
  return {
    dir, source, home, state, cwd, configPath, gateway,
    /** Put another program in front of a host tool. `$INSTALLER_PID` is the process of the installer. */
    stub: (name, body) => writeFileSync(path.join(bin, name), `#!/bin/sh\nINSTALLER_PID=$(cat "${dir}/pid")\n${body}\n`, { mode: 0o755 }),
    config: () => JSON.parse(readFileSync(configPath, "utf8")),
    run(args, { input = "", env = {}, host = "", from = source } = {}) {
      const result = spawnSync("bash", ["-c", 'echo $$ > "$0"; exec bash "$@"', path.join(dir, "pid"), path.join(from, "scripts/install-memory-system.sh"), ...args, `${host}${state}`], {
        cwd, input, encoding: "utf8", timeout: 110_000,
        env: { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TYPESAFE_API_KEY: "", OPENCLAW_GATEWAY_URL: "", ...env },
      });
      assert.ifError(result.error);
      return { status: result.status, output: result.stdout + result.stderr };
    },
  };
}

export const row = (id, text, width = 2) => ({
  id, text, vector: Array.from({ length: width }, () => 0.5), category: "fact", importance: 0.5, createdAt: Date.now(), updatedAt: Date.now(),
  status: "active", epistemicStatus: "asserted", version: 1, previousVersion: "", supersededBy: "",
});
export const ids = { kept: "11111111-1111-4111-8111-111111111111", forgotten: "22222222-2222-4222-8222-222222222222", later: "33333333-3333-4333-8333-333333333333" };

async function withTable(agentDir, use) {
  mkdirSync(agentDir, { recursive: true });
  const db = await lancedb.connect(agentDir);
  try {
    return await use(db);
  } finally {
    await db.close();
  }
}
export const createStore = (agentDir, rows) => withTable(agentDir, async (db) => { await db.createTable("memories", rows); });
export const addRow = (agentDir, value) => withTable(agentDir, async (db) => { await (await db.openTable("memories")).add([value]); });
export const readRows = (agentDir) => withTable(agentDir, async (db) =>
  Object.fromEntries((await (await db.openTable("memories")).query().toArray()).map((value) => [value.id, value.status])));

export const mainOnly = { agents: { list: [{ id: "main" }] } };
