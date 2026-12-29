import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makeTempDir } from "./helpers/temp-dir.js";

const repo = process.cwd();
const jq = spawnSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).stdout?.trim();
const pluginId = "memory-lancedb-namespaced";
const bashMajor = Number(spawnSync("bash", ["-c", "echo ${BASH_VERSINFO[0]}"], { encoding: "utf8" }).stdout?.trim());
const supported = process.platform !== "win32" && jq && bashMajor >= 4;
// The installer needs Bash 4 (associative arrays, mapfile); macOS ships Bash 3.2.
const installerTest = (name, fn) => test(name, { skip: supported ? false : "needs a POSIX host with jq and Bash 4 or newer" }, fn);

function install(t, { args = [], input, reminders, env = {}, configEnv, gateway, dotenv, remote = false, link = false } = {}) {
  // The installer names the resolved target; the temporary directory may lie behind a link (macOS).
  const dir = realpathSync(makeTempDir("reminder-installer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const scripts = path.join(source, "scripts");
  const bin = path.join(dir, "bin");
  const target = path.join(dir, "target");
  const traceFile = path.join(dir, "trace");
  for (const folder of [bin, path.join(scripts, "lib"), path.join(source, "extensions", pluginId), path.join(source, "extensions/memory-lancedb-stock"), target]) {
    mkdirSync(folder, { recursive: true });
  }
  copyFileSync("scripts/install-memory-system.sh", path.join(scripts, "install-memory-system.sh"));
  copyFileSync("scripts/lib/installer-config.mjs", path.join(scripts, "lib/installer-config.mjs"));
  copyFileSync("scripts/lib/agent-tables.mjs", path.join(scripts, "lib/agent-tables.mjs"));
  copyFileSync("scripts/lib/is-main.mjs", path.join(scripts, "lib/is-main.mjs"));
  copyFileSync("package.json", path.join(source, "package.json"));
  symlinkSync(path.join(repo, "lib"), path.join(source, "lib"), "dir");
  symlinkSync(path.join(repo, "lib"), path.join(source, "extensions", pluginId, "lib"), "dir");
  const configPath = path.join(target, "openclaw.json");
  // A gateway may name its configuration through a symlink.
  const seen = link ? path.join(dir, "link") : target;
  if (link) symlinkSync(target, seen, "dir");
  writeFileSync(path.join(bin, "jq"), `#!/bin/bash
case "$*" in *r14-fixture-*) printf "key-on-jq-argv %s\\n" "$1" >> "$INSTALLER_TEST_TRACE" ;; esac
exec "$INSTALLER_TEST_JQ" "$@"
`, { mode: 0o755 });
  const original = JSON.stringify({
    ...(configEnv ? { env: configEnv } : {}),
    ...(gateway ? { gateway } : {}),
    agents: { list: [{ id: "main" }] },
    ...(reminders ? { plugins: { entries: { [pluginId]: { enabled: true, config: { reminders } } } } } : {}),
  });
  writeFileSync(configPath, original);
  if (dotenv) writeFileSync(path.join(target, ".env"), dotenv);
  writeFileSync(path.join(bin, "find"), `#!/bin/bash
[[ "$INSTALLER_TEST_NO_VAULT" != 1 ]] || exit 0
printf '%s\\n' "$INSTALLER_TEST_VAULT/.obsidian/app.json"
`, { mode: 0o755 });
  writeFileSync(path.join(bin, "rsync"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  writeFileSync(path.join(bin, "ssh"), `#!/bin/bash
while [[ "$1" == -o ]]; do shift 2; done
[[ "$1" == fixture ]] || exit 99
shift
if [[ "$#" == 1 ]]; then exec bash -c "$1"; fi
exec "$@"
`, { mode: 0o755 });
  writeFileSync(path.join(bin, "openclaw"), `#!/bin/bash
printf '%s|%s\n' "\${OPENCLAW_STATE_DIR:-}" "$*" >> "$INSTALLER_TEST_TRACE"
case "$*" in
  '--version') echo 'OpenClaw 2026.8.33' ;;
  'plugins registry --refresh') ;;
  'plur1bus selftest'*)
    [[ "$INSTALLER_TEST_FAIL" != selftest ]] || exit 1
    echo '{"schema":"plur1bus.selftest/1","ok":true}' ;;
  'gateway status --json --no-probe')
    daemon_config="$OPENCLAW_CONFIG_PATH"
    role=target
    loaded=true
    [[ "$INSTALLER_TEST_FAIL" != mismatch ]] || daemon_config="/other/openclaw.json"
    [[ "$INSTALLER_TEST_FAIL" != diagnostic ]] || role=diagnostic-only
    [[ "$INSTALLER_TEST_FAIL" != unmanaged ]] || loaded=false
    jq -n --arg cli "$OPENCLAW_CONFIG_PATH" --arg daemon "$daemon_config" --arg role "$role" --argjson loaded "$loaded" '{config:{cli:{path:$cli},daemon:{path:$daemon}},service:{targetRole:$role,loaded:$loaded}}' ;;
  'gateway restart') [[ "$INSTALLER_TEST_FAIL" != gateway ]] ;;
  'plur1bus decision status')
    [[ "$INSTALLER_TEST_FAIL" != status ]] || exit 1
    echo '{"models":[{"id":"d1-2b"},{"id":"kev-4b"}],"supported":true,"writable":true}' ;;
  'plur1bus decision download '*)
    [[ "$INSTALLER_TEST_FAIL" != download ]] || { echo '{"ok":false}'; exit 0; }
    echo '{"ok":true}' ;;
  'plur1bus decision switch '*)
    [[ "$INSTALLER_TEST_FAIL" != switch ]] || exit 1
    echo '{"ok":true}' ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  writeFileSync(path.join(bin, "node"), `#!/bin/bash
case "$*" in
  *statfsSync*) echo "\${INSTALLER_TEST_DISK:-5000000000}"; exit 0 ;;
esac
if [[ "$INSTALLER_TEST_UNSUPPORTED" == 1 && "$*" == *'--input-type=module -' ]]; then
  cat >/dev/null
  echo no
  exit 0
fi
exec "$INSTALLER_TEST_NODE" "$@"
`, { mode: 0o755 });
  const outputFiles = ["stdin", "stdout", "stderr"].map(name => path.join(dir, name));
  writeFileSync(outputFiles[0], input || "");
  const stdio = outputFiles.map((file, index) => openSync(file, index === 0 ? "r" : "w"));
  const result = spawnSync("bash", [path.join(scripts, "install-memory-system.sh"), ...args, remote ? `fixture:${target}` : target], {
    env: { ...process.env, INSTALLER_TEST_JQ: jq, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TYPESAFE_API_KEY: "",
      OPENCLAW_STATE_DIR: target, OPENCLAW_CONFIG_PATH: path.join(seen, "openclaw.json"), OPENCLAW_GATEWAY_URL: "",
      PLUR1BUS_ACCEPT_LFM_LICENSE: "", INSTALLER_TEST_NODE: process.execPath, INSTALLER_TEST_TRACE: traceFile, INSTALLER_TEST_VAULT: path.join(dir, "vault"), ...env },
    stdio, timeout: 30_000,
  });
  stdio.forEach(fd => closeSync(fd));
  assert.ifError(result.error);
  const output = readFileSync(outputFiles[1], "utf8") + readFileSync(outputFiles[2], "utf8");
  const configText = readFileSync(configPath, "utf8");
  const log = path.join(target, "state/plur1bus-install-log.jsonl");
  const notice = path.join(target, "state/plur1bus-pending-notice.json");
  return { ...result, output, configText, original, target,
    reminders: JSON.parse(configText).plugins?.entries?.[pluginId].config.reminders,
    trace: existsSync(traceFile) ? readFileSync(traceFile, "utf8") : "",
    log: existsSync(log) ? readFileSync(log, "utf8") : "",
    notice: existsSync(notice) ? JSON.parse(readFileSync(notice, "utf8")).text : "" };
}

const cliSteps = result => result.trace.split("\n").filter(line => /\|(?:plur1bus |gateway )/.test(line));

installerTest("non-interactive installation uses the plugin default and logs the choice", t => {
  const result = install(t, { args: ["--non-interactive"] });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.reminders?.decider, undefined);
  assert.deepEqual(cliSteps(result), []);
  assert.deepEqual(JSON.parse(result.log).reminderModel, { choice: "none", status: "default" });
  assert.match(result.notice, /Reminder-Erkennung.*[Aa]uto/);
});

installerTest("Jev reuses a TypeSafe reference and reports no credentials", t => {
  const apiKey = "${TYPESAFE_API_KEY}";
  const result = install(t, { args: ["--non-interactive", "--reminder-model", "jev"],
    reminders: { jev: { apiKey }, delivery: "prompt" }, env: { TYPESAFE_API_KEY: "r14-fixture-secret" } });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.reminders.decider, "auto");
  assert.deepEqual(result.reminders.jev, { apiKey });
  assert.equal(result.reminders.delivery, "prompt");
  assert.doesNotMatch(result.output + result.log + result.notice + result.trace, /r14-fixture-secret/);
  assert.deepEqual(JSON.parse(result.log).reminderModel, { choice: "jev", status: "configured" });
});

installerTest("an interactive TypeSafe default can take a masked key", t => {
  const result = install(t, { configEnv: { vars: { TYPESAFE_API_KEY: "r14-fixture-env" } },
    input: "\n\n\n\nr14-fixture-prompt\n\n\n\n\n\n\n\n\n\n" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1\) Jev.*empfohlen/);
  assert.equal(result.reminders.jev.apiKey, "r14-fixture-prompt");
  assert.doesNotMatch(result.trace, /key-on-jq-argv/);
  assert.doesNotMatch(result.output + result.log + result.notice + result.trace, /r14-fixture-(env|prompt)/);
});

installerTest("the interactive d1-2B default needs an independent licence acceptance", t => {
  const result = install(t, { input: "\n\n\n\nn\n\n\n\n\n\n\n\n\n\n" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /2\) LiquidAI.*empfohlen/);
  assert.match(result.output, /10 Mio\. USD/);
  assert.match(result.output, /LFM.*Lizenz|Lizenz.*LFM/);
  assert.deepEqual(cliSteps(result), []);
  assert.equal(result.reminders?.decider, undefined);
  assert.deepEqual(JSON.parse(result.log).reminderModel, { choice: "d1-2b", status: "skipped" });
});

for (const consent of [["--accept-lfm-licence"], { PLUR1BUS_ACCEPT_LFM_LICENSE: "1" }]) {
  installerTest(`d1-2B starts through the gateway with licence acceptance via ${Array.isArray(consent) ? "flag" : "environment"}`, t => {
    const result = install(t, { args: ["--non-interactive", "--reminder-model", "d1-2b", ...(Array.isArray(consent) ? consent : [])],
      env: Array.isArray(consent) ? {} : consent });
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(cliSteps(result), [
      "gateway status --json --no-probe", "plur1bus selftest --json --state-dir " + result.target,
      "gateway restart", "plur1bus decision status", "plur1bus decision download --model d1-2b --accept-license --wait",
      "plur1bus decision switch --mode local --model d1-2b",
    ].map(step => `${result.target}|${step}`));
    assert.equal(result.reminders?.decider, undefined);
    assert.deepEqual(JSON.parse(result.log).reminderModel, { choice: "d1-2b", status: "configured" });
  });
}

installerTest("a gateway that names the target through a symlink is still the right one", t => {
  const result = install(t, { args: ["--non-interactive", "--reminder-model", "d1-2b", "--accept-lfm-licence"], link: true });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(JSON.parse(result.log).reminderModel, { choice: "d1-2b", status: "configured" });
});

installerTest("explicit non-interactive d1-2B without consent leaves reminder settings alone", t => {
  const result = install(t, { args: ["--non-interactive", "--reminder-model", "d1-2b"] });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(cliSteps(result), []);
  assert.match(result.output, /--accept-lfm-licence/);
  assert.equal(result.reminders?.decider, undefined);
});

installerTest("unsupported targets omit local choices and default to the parser", t => {
  const result = install(t, { env: { INSTALLER_TEST_UNSUPPORTED: "1" }, input: "\n\n\n\n\n\n\n\n\n\n\n\n" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /kein passendes llama\.cpp-Paket/);
  assert.doesNotMatch(result.output, /\b[23]\) (LiquidAI|Kev)/);
  assert.equal(result.reminders.decider, "parser");
});

installerTest("update-only preserves settings unless given an explicit parser or local model choice", t => {
  const reminders = { decider: "local", local: { model: "d1-2b" }, jev: { apiKey: "r14-fixture-existing" } };
  for (const option of [[], ["--reminder-model", "none"]]) {
    const result = install(t, { args: ["--update-plugin-only", ...option], reminders });
    assert.equal(result.status, 0, result.output);
    assert.equal(result.configText, result.original);
    assert.deepEqual(cliSteps(result), []);
  }
  const parser = install(t, { args: ["--update-plugin-only", "--reminder-model", "parser"], reminders });
  assert.equal(parser.status, 0, parser.output);
  assert.deepEqual(parser.reminders, { ...reminders, decider: "parser" });
  assert.doesNotMatch(parser.output, /r14-fixture-existing/);
  const local = install(t, { args: ["--update-plugin-only", "--reminder-model", "kev-4b"], reminders });
  assert.equal(local.status, 0, local.output);
  assert.equal(local.configText, local.original);
  assert.match(local.trace, /decision download --model kev-4b --wait/);
});

installerTest("dry-run reports its plan without changing files, starting the gateway or downloading", t => {
  for (const args of [["--update-plugin-only"], []]) {
    const result = install(t, { args: [...args, "--dry-run", "--reminder-model", "d1-2b"] });
    assert.equal(result.status, 0, result.output);
    assert.equal(result.configText, result.original);
    assert.match(result.output, /d1-2b.*[Ll]izenz/);
    assert.deepEqual(cliSteps(result), []);
    assert.equal(result.log + result.notice, "");
  }
});

for (const [phase, detail] of [["selftest", /Selftest/], ["mismatch", /Gateway-Konfiguration/], ["diagnostic", /Gateway-Konfiguration/], ["unmanaged", /Gateway-Konfiguration/], ["gateway", /Gateway konnte nicht neu gestartet/], ["status", /Decision-Status/], ["download", /Download fehlgeschlagen/], ["switch", /Umschalten fehlgeschlagen/], ["disk", /3,2 GB/]]) {
  installerTest(`local model setup recovers from ${phase} failure`, t => {
    const result = install(t, { args: ["--non-interactive", "--reminder-model", "kev-4b"],
      env: phase === "disk" ? { INSTALLER_TEST_DISK: "3000000000" } : { INSTALLER_TEST_FAIL: phase } });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, detail);
    assert.match(result.output, /Dashboard.*Reminder-Erkennung/);
    assert.match(result.output, /decision download --model kev-4b --wait/);
    assert.equal(result.reminders?.decider, undefined);
    assert.deepEqual(JSON.parse(result.log).reminderModel, { choice: "kev-4b", status: "failed" });
    if (phase !== "switch") assert.doesNotMatch(result.trace, /decision switch/);
    if (phase === "disk") assert.deepEqual(cliSteps(result), []);
    if (["mismatch", "diagnostic", "unmanaged"].includes(phase)) assert.doesNotMatch(result.trace, /gateway restart/);
  });
}

installerTest("a shell TypeSafe key stays in the gateway environment", t => {
  const result = install(t, { args: ["--non-interactive", "--reminder-model", "jev"],
    env: { TYPESAFE_API_KEY: "r14-fixture-shell-key" } });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.reminders.decider, "auto");
  assert.deepEqual(result.reminders.jev, { apiKeyEnv: "TYPESAFE_API_KEY" });
  assert.doesNotMatch(result.configText + result.output + result.log + result.notice + result.trace, /r14-fixture-shell-key/);
});

installerTest("an interactive yes allows d1-2B download", t => {
  const result = install(t, { input: "\n\n\n\ny\n\n\n\n\n\n\n\n\n" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.trace, /decision download --model d1-2b --accept-license --wait/);
  assert.match(result.trace, /decision switch --mode local --model d1-2b/);
});

installerTest("an explicit Jev update over SSH does not reuse credentials from a custom endpoint", t => {
  const reminders = { decider: "jev", jev: { baseUrl: "https://example.invalid", apiKey: "r14-fixture-custom", model: "custom", yesThreshold: 0.8 }, delivery: "prompt" };
  const result = install(t, { remote: true, reminders, args: ["--update-plugin-only", "--reminder-model", "jev"] });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.reminders, { decider: "auto", jev: { apiKeyEnv: "TYPESAFE_API_KEY", yesThreshold: 0.8 }, delivery: "prompt" });
  assert.doesNotMatch(result.output + result.log + result.notice + result.trace, /r14-fixture-custom|key-on-jq-argv/);
});

installerTest("a dry run only plans a new Obsidian vault when none exists", t => {
  const result = install(t, { args: ["--dry-run", "--non-interactive"], env: { INSTALLER_TEST_NO_VAULT: "1" } });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Würde Vault anlegen/);
  assert.doesNotMatch(result.output, /Vault angelegt/);
});

installerTest("a TypeSafe key in the target dotenv selects Jev without exposing the key", t => {
  const result = install(t, { dotenv: "export TYPESAFE_API_KEY='r14-fixture-dotenv'\n",
    input: "\n\n\n\n\n\n\n\n\n\n\n\n" });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /1\) Jev.*empfohlen/);
  assert.deepEqual(result.reminders.jev, { apiKeyEnv: "TYPESAFE_API_KEY" });
  assert.doesNotMatch(result.output + result.configText + result.trace, /r14-fixture-dotenv/);
});

installerTest("local model setup does not restart or write to a remote gateway", t => {
  for (const options of [
    { gateway: { mode: "remote", remote: { url: "wss://example.invalid" } } },
    { dotenv: "OPENCLAW_GATEWAY_URL=wss://example.invalid\n" },
  ]) {
    const result = install(t, { ...options, args: ["--update-plugin-only", "--reminder-model", "kev-4b"] });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /Gateway-Konfiguration/);
    assert.deepEqual(cliSteps(result), []);
  }
});
