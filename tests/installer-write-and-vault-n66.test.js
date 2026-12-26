/**
 * What the installer writes on the target arrives whole or not at all and keeps
 * the mode and the symlink of the file (N66-A-6), and the vault question takes
 * the number it shows (N66-A-5).
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fixture, installerTest, mainOnly, pluginId } from "./helpers/installer-fixture.js";

const places = [["local", ""], ["remote", "fixture:"]];
const MARKER = "plur1bus:telegram-reaction-rules";
const padding = "x".repeat(100_000);
const agentsText = `# Agents\n\nUse a reaction now and then.\n\n${padding}\n`;
const agentsFile = (f) => path.join(f.state, "workspace/AGENTS.md");
const writeAgents = (f) => {
  mkdirSync(path.dirname(agentsFile(f)), { recursive: true });
  writeFileSync(agentsFile(f), agentsText);
};
/** Long texts are compared here, a failing assertion would build their difference. */
const unchanged = (file, text) => {
  const now = readFileSync(file, "utf8");
  assert.ok(now === text, `${path.basename(file)} holds ${now.length} of ${text.length} characters`);
};
const leftovers = (dir) => readdirSync(dir).filter((name) => name.includes(".tmp"));
/** An `ssh` in front of the one of the fixture. */
const wrapSsh = (f, body) => {
  const bin = path.join(f.dir, "bin");
  renameSync(path.join(bin, "ssh"), path.join(bin, "ssh-fixture"));
  writeFileSync(path.join(bin, "ssh"), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
};

installerTest("N66-A-6 a full disk leaves AGENTS.md as it was, local", (t) => {
  const f = fixture(t, mainOnly);
  writeAgents(f);
  // No file grows past 64 KB, everything else the installer writes is smaller.
  const limit = path.join(f.dir, "limit");
  writeFileSync(limit, "ulimit -f 64\n");
  const result = f.run(["--accept-defaults"], { env: { BASH_ENV: limit } });
  unchanged(agentsFile(f), agentsText);
  assert.deepEqual(leftovers(path.dirname(agentsFile(f))), []);
  assert.equal(result.status, 1);
  assert.match(result.output, /AGENTS\.md konnte nicht geschrieben werden und ist unverändert/);
});

// For the target a connection that breaks looks like the end of the input. Its shell runs on.
installerTest("N66-A-6 a connection that breaks leaves AGENTS.md as it was", (t) => {
  const f = fixture(t, mainOnly);
  writeAgents(f);
  const input = path.join(f.dir, "input");
  wrapSsh(f, `cat > "${input}"
if grep -q "${MARKER}" "${input}"; then head -c 3000 "${input}" | ssh-fixture "$@"; exit 255; fi
exec ssh-fixture "$@" < "${input}"`);
  const result = f.run(["--accept-defaults"], { host: "fixture:" });
  unchanged(agentsFile(f), agentsText);
  assert.deepEqual(leftovers(path.dirname(agentsFile(f))), []);
  assert.equal(result.status, 1);
  assert.match(result.output, /AGENTS\.md konnte nicht geschrieben werden und ist unverändert/);
});

installerTest("N66-A-6 a full disk leaves openclaw.json of a remote target as it was", (t) => {
  const text = JSON.stringify({ ...mainOnly, channels: { telegram: { note: padding } } });
  for (const [step, passed] of [["the plugin entry", 0], ["active-memory", 1]]) {
    const f = fixture(t, text);
    // The limit starts with the write of this step, the backup before it still fits.
    wrapSsh(f, `if [[ "$*" == *"node --input-type=module" ]]; then echo >> "${f.dir}/patches"; fi
if [[ -f "${f.dir}/patches" ]] && (( $(wc -l < "${f.dir}/patches") > ${passed} )); then ulimit -f 64; fi
exec ssh-fixture "$@"`);
    const result = f.run(["--accept-defaults"], { host: "fixture:" });
    const now = readFileSync(f.configPath, "utf8");
    assert.ok(now.endsWith("}") || now.endsWith("}\n"), `${step}: openclaw.json holds ${now.length} characters`);
    assert.equal(Boolean(JSON.parse(now).plugins?.entries?.[pluginId]), passed === 1, step);
    assert.equal(JSON.parse(now).plugins?.entries?.["active-memory"], undefined, step);
    assert.deepEqual(leftovers(f.state), [], step);
    assert.equal(result.status, 1, step);
    assert.match(result.output, /openclaw\.json konnte nicht geschrieben werden und ist unverändert/, step);
  }
});

for (const [place, host] of places) installerTest(`N66-A-6 linked files stay linked and keep their mode, ${place}`, (t) => {
  const f = fixture(t, mainOnly);
  writeAgents(f);
  const own = path.join(f.dir, "own files");
  mkdirSync(own);
  const files = [f.configPath, agentsFile(f)].map((file) => {
    const real = path.join(own, path.basename(file));
    renameSync(file, real);
    chmodSync(real, 0o640);
    symlinkSync(path.relative(path.dirname(file), real), file);
    return [file, real];
  });
  const check = (step) => {
    for (const [file, real] of files) {
      assert.ok(lstatSync(file).isSymbolicLink(), `${step}: ${path.basename(file)} is still a link`);
      assert.equal((statSync(real).mode & 0o777).toString(8), "640", `${step}: ${path.basename(file)}`);
    }
    assert.deepEqual(readdirSync(own).toSorted(), ["AGENTS.md", "openclaw.json"], step);
  };
  const first = f.run(["--accept-defaults"], { host });
  assert.equal(first.status, 0, first.output);
  check("install");
  const plugins = f.config().plugins.entries;
  assert.ok(plugins[pluginId].enabled && plugins["active-memory"].enabled);
  const agents = readFileSync(agentsFile(f), "utf8");
  assert.ok(agents.startsWith(agentsText) && agents.includes(MARKER) && agents.endsWith("\n"), `AGENTS.md holds ${agents.length} characters`);
  // A new file gets the mode of any new file, not the one of a temporary file.
  assert.equal(statSync(path.join(f.state, "scripts/memory-gc.mjs")).mode & 0o777 & ~0o111, 0o666 & ~process.umask());

  const second = f.run(["--update-plugin-only", "--reminder-model", "parser"], { host });
  assert.equal(second.status, 0, second.output);
  check("reminder model");
  assert.equal(f.config().plugins.entries[pluginId].config.reminders.decider, "parser");
});

/** Answers every question before the vault with its default. */
const beforeVault = "\n".repeat(6);
const vaults = (f, ...names) => names.map((name) => {
  const vault = path.join(f.home, "Documents", name);
  mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
  writeFileSync(path.join(vault, ".obsidian/app.json"), "{}");
  return vault;
});
const chosen = (f) => f.config().plugins.entries[pluginId].config.obsidianBridge.workspaces.map((entry) => entry.path);

for (const [answers, pick] of [
  [["3", "0", "Second", "2"], (listed) => listed[1]],
  [["~/Documents/Second vault"], (listed, f) => path.join(f.home, "Documents/Second vault")],
]) installerTest(`N66-A-5 with several vaults the answer ${JSON.stringify(answers)} gives a path of the list`, (t) => {
  const f = fixture(t, mainOnly);
  vaults(f, "First", "Second vault");
  const result = f.run([], { input: `${beforeVault}existing\n${answers.join("\n")}\n${"\n".repeat(60)}` });
  assert.equal(result.status, 0, result.output);
  const listed = [...result.output.matchAll(/^ {4}\[\d+\] (.+)$/gm)].map((match) => match[1]);
  assert.equal(listed.length, 2, result.output);
  assert.deepEqual(chosen(f), [pick(listed, f)]);
  assert.equal(result.output.match(/Bitte einen absoluten Pfad .* Nummer von 1 bis 2/g)?.length ?? 0, answers.length - 1);
});

installerTest("N66-A-5 a new vault never lies relative to the folder the installer runs in", (t) => {
  const f = fixture(t, mainOnly);
  const result = f.run([], { input: `${beforeVault}new\n1\nNotes\n~/Notes\n${"\n".repeat(60)}` });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(chosen(f), [path.join(f.home, "Notes")]);
  assert.ok(existsSync(path.join(f.home, "Notes/.obsidian/app.json")));
  assert.deepEqual(readdirSync(f.cwd), []);
});

installerTest("N66-A-5 the input may end at the question, and without questions the first vault is taken", (t) => {
  const f = fixture(t, mainOnly);
  vaults(f, "First", "Second");
  const before = readFileSync(f.configPath, "utf8");
  const ended = f.run([], { input: `${beforeVault}existing\n7\n` });
  assert.equal(ended.status, 1, ended.output);
  assert.equal(readFileSync(f.configPath, "utf8"), before);
  assert.equal(f.run(["--dry-run"]).status, 0);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(chosen(f), [/^ {4}\[1\] (.+)$/m.exec(result.output)[1]]);
});
