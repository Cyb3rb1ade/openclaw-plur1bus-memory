import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/agent-runtime";
import { normalizeAgentId } from "openclaw/plugin-sdk/routing";
import { describeAgents, describeStore } from "../scripts/lib/installer-config.mjs";
import { appendTombstoneToRegistry, buildTombstone } from "../lib/tombstone.js";
import { addRow, createStore, fixture, ids, installerTest, mainOnly, pluginId, readRows, row, rsync3, supported } from "./helpers/installer-fixture.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// Feature profile, memory mode, active-memory, embedding (not asked with an active generation), reminder model, reranker.
const reconfigure = (...answers) => ["", "reconfigure", "", ...answers].join("\n") + "\n".repeat(60);

installerTest("a config with comments stops the installer before it changes anything", (t) => {
  const text = '{ // Kommentar\n  agents: { list: [{ id: "main" }] },\n}\n';
  const f = fixture(t, text);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /kein striktes JSON/);
  assert.doesNotMatch(result.output, /gepatcht|Installation abgeschlossen/);
  assert.equal(readFileSync(f.configPath, "utf8"), text);
  assert.deepEqual(readdirSync(f.state), ["openclaw.json"]);
});

installerTest("N61-B-4 a mistyped option or a second target stops the installer before it changes anything", (t) => {
  const f = fixture(t, mainOnly);
  const before = readFileSync(f.configPath, "utf8");
  for (const [args, message] of [
    [["--accept-defaults", "-dry-run"], /Unbekannte Option: -dry-run/],
    [["--accept-defaults", "--dry-rum"], /Unbekannte Option: --dry-rum/],
    [["--accept-defaults", path.join(f.dir, "other")], /Mehr als ein Ziel: \S+other und /],
  ]) {
    const result = f.run(args);
    assert.equal(result.status, 2, result.output);
    assert.match(result.output, message);
    assert.equal(readFileSync(f.configPath, "utf8"), before);
    assert.deepEqual(readdirSync(f.state), ["openclaw.json"]);
  }
  for (const help of ["-h", "--help"]) {
    const result = f.run([help]);
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /^Verwendung:/);
  }
});

installerTest("agents.entries and workspaces below ~ are read like the host does", (t) => {
  const f = fixture(t, { agents: { entries: { main: { workspace: "~/.openclaw/workspace" }, eva: {}, erik: { workspace: "~/erik" } } } });
  mkdirSync(path.join(f.state, "workspace"), { recursive: true });
  writeFileSync(path.join(f.state, "workspace/SOUL.md"), "# Soul\n");
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readdirSync(f.cwd), []);
  assert.match(readFileSync(path.join(f.state, "workspace/SOUL.md"), "utf8"), /conflict-log/);
  assert.ok(existsSync(path.join(f.state, "workspace-eva/memory")));
  assert.ok(existsSync(path.join(f.home, "erik/memory")));
  assert.equal(existsSync(path.join(f.state, "workspace-entries")), false);
  assert.deepEqual(f.config().plugins.entries["active-memory"].config.agents, ["main", "eva", "erik"]);
  assert.match(readFileSync(path.join(f.state, "scripts/memory-gc.mjs"), "utf8"), /AGENTS = \["main","eva","erik"\]/);
});

installerTest("a workspace below ~ in agents.list never becomes a folder in the current directory", (t) => {
  const f = fixture(t, { agents: { list: [{ id: "main", workspace: "~/.openclaw/desk" }] } });
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readdirSync(f.cwd), []);
  assert.ok(existsSync(path.join(f.state, "desk/memory")));
});

const workspaces = (output) => Object.fromEntries([...output.matchAll(/ {2}(\S+) → (.+)$/gm)].map(([, id, folder]) => [id, folder]));

test("the installer finds the same workspaces as OpenClaw", (t) => {
  const home = makeTempDir("installer-workspaces-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, ".openclaw"));
  const rosters = {
    "a sole agent": { entries: { eva: {} } },
    "no roster": {},
    "several agents": { entries: { main: {}, Eva: {}, erik: { workspace: " ~/erik " }, anna: { workspace: " " } } },
    "a marked default agent": { list: [{ id: "main" }, { id: "eva", default: true }] },
    "names the host rewrites": { entries: { main: {}, "Eva Maria!": {}, "--Büro_2-": {}, ["X".repeat(70)]: {} } },
    "two marked agents": { list: [{ id: "main", default: true }, { id: "eva", default: true }] },
    "an empty entry": { entries: { main: {}, gone: null } },
    "explicit ownership": { ownership: "explicit", entries: { main: { default: true }, eva: {} } },
  };
  for (const [name, roster] of Object.entries(rosters)) {
    for (const defaults of [undefined, { workspace: "~/desk/" }, { workspace: " " }]) {
      for (const [folder, extra] of [
        [".openclaw", {}],
        [".openclaw", { OPENCLAW_HOME: "~/other", OPENCLAW_STATE_DIR: "~/../.openclaw" }],
        [".openclaw-work", { OPENCLAW_PROFILE: "work", OPENCLAW_STATE_DIR: path.join(home, ".openclaw-work") }],
        [".openclaw", { OPENCLAW_WORKSPACE_DIR: path.join(home, "preset") }],
      ]) {
        const stateDir = path.join(home, folder);
        const host = { agents: { ...roster, ...(defaults ? { defaults } : {}) } };
        const environment = { HOME: home, ...extra };
        const agents = describeAgents({ stateDir, host, environment });
        assert.deepEqual(agents.map(({ id }) => id), roster.list?.map(({ id }) => id) ?? Object.keys(roster.entries ?? { main: {} }).filter((id) => id !== "gone").map(normalizeAgentId));
        for (const { id, workspace } of agents) {
          assert.equal(workspace, resolveAgentWorkspaceDir(host, id, environment), `${name}, ${id}, ${JSON.stringify([defaults, extra])}`);
        }
      }
    }
  }
});

test("the first agent of an unmarked list keeps the shared workspace like after openclaw doctor", () => {
  const list = [{ id: "bernd" }, { id: "eva", default: false }];
  const found = (agents) => describeAgents({ stateDir: "/state", host: { agents }, environment: { HOME: "/home" } }).map(({ workspace }) => workspace);
  assert.deepEqual(found({ list }), [path.join("/state/workspace"), path.join("/state/workspace-eva")]);
  assert.deepEqual(found({ list, defaults: { workspace: "~/desk" } }), [path.resolve("/home/desk"), path.resolve("/home/desk/eva")]);
  assert.deepEqual(found({ list, ownership: "explicit" }), [path.join("/state/workspace-bernd"), path.join("/state/workspace-eva")]);
  assert.deepEqual(found({ entries: { bernd: {}, eva: {} } }), [path.join("/state/workspace-bernd"), path.join("/state/workspace-eva")]);
});

test("two spellings of one agent give one agent", () => {
  const found = describeAgents({ stateDir: "/state", host: { agents: { list: [{ id: "Eva" }, { id: "eva ", workspace: "/other" }, { id: "Bernd B" }] } }, environment: { HOME: "/home" } });
  assert.deepEqual(found, [
    { id: "eva", workspace: path.join("/state/workspace"), previous: path.join("/state/workspace-Eva") },
    { id: "bernd-b", workspace: path.join("/state/workspace-bernd-b"), previous: path.join("/state/workspace-Bernd B") },
  ]);
});

installerTest("a folder OpenClaw does not read is named and left alone", (t) => {
  const f = fixture(t, { agents: { list: [{ id: "main" }, { id: "eva", default: true }] } });
  mkdirSync(path.join(f.state, "workspace-eva"));
  writeFileSync(path.join(f.state, "workspace-eva/SOUL.md"), "# Soul\n");
  mkdirSync(path.join(f.state, "workspace"));
  writeFileSync(path.join(f.state, "workspace/note.md"), "note\n");
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(workspaces(result.output), { main: `${f.state}/workspace-main`, eva: `${f.state}/workspace` });
  assert.ok(result.output.includes(`eva: Frühere Installationen nutzten ${f.state}/workspace-eva. OpenClaw liest ${f.state}/workspace.`), result.output);
  assert.equal(result.output.match(/Frühere Installationen/g).length, 1);
  assert.equal(readFileSync(path.join(f.state, "workspace-eva/SOUL.md"), "utf8"), "# Soul\n");
  assert.deepEqual(readdirSync(path.join(f.state, "workspace-eva")), ["SOUL.md"]);
  assert.ok(existsSync(path.join(f.state, "workspace/memory")));
});

installerTest("a workspace with an environment reference never becomes a folder of that name", (t) => {
  const f = fixture(t, { env: { vars: { DESK: "~/from-config" } }, agents: { entries: {
    main: { workspace: "${DESK}/main" }, eva: { workspace: "${FIXTURE_DOTENV}/eva" }, erik: { workspace: "${FIXTURE_UNSET}/erik" }, anna: { workspace: "relative/anna" },
  } } });
  writeFileSync(path.join(f.state, ".env"), `FIXTURE_DOTENV="${f.home}/from-dotenv"\n`);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.ok(existsSync(path.join(f.home, "from-config/main/memory")));
  assert.ok(existsSync(path.join(f.home, "from-dotenv/eva/memory")));
  assert.match(result.output, /erik: Der Workspace aus openclaw\.json ist hier nicht auflösbar \(.*FIXTURE_UNSET/);
  assert.match(result.output, /anna: Der Workspace aus openclaw\.json ist hier nicht auflösbar \(.*relative/);
  assert.deepEqual(readdirSync(f.cwd), []);
  assert.deepEqual([...readdirSync(f.home), ...readdirSync(f.state)].filter((name) => name.includes("$")), []);
  assert.deepEqual(f.config().plugins.entries["active-memory"].config.agents, ["main", "eva", "erik", "anna"]);
});

test("a remote target receives its files below a path with a space and an apostrophe", { skip: supported && rsync3 ? false : "needs a POSIX host with jq, Bash 4 and rsync 3" }, (t) => {
  const f = fixture(t, { agents: { entries: { main: { workspace: "${HOME}/Eva's desk" }, eva: { workspace: "${FIXTURE_LOCAL}/eva" } } } }, { homeName: "o'brien home", copyFiles: true });
  const code = path.join(f.source, "extensions", pluginId, "index.js");
  writeFileSync(code, "first\n");
  writeFileSync(path.join(f.source, "README.md"), "readme\n");
  const installed = () => readFileSync(path.join(f.state, "extensions", pluginId, "index.js"), "utf8");
  // RSYNC_OLD_ARGS makes a current rsync hand over paths like versions before 3.2.4.
  const old = { host: "fixture:", env: { RSYNC_OLD_ARGS: "1", FIXTURE_LOCAL: f.cwd } };
  const result = f.run(["--accept-defaults"], old);
  assert.equal(result.status, 0, result.output);
  assert.equal(installed(), "first\n");
  assert.equal(readFileSync(path.join(f.state, "README.md"), "utf8"), "readme\n");
  assert.ok(existsSync(path.join(f.home, "Eva's desk/memory")));
  assert.match(result.output, /eva: Der Workspace aus openclaw\.json ist hier nicht auflösbar \(.*FIXTURE_LOCAL/);
  assert.deepEqual(readdirSync(f.cwd), []);

  for (const [text, options] of [["second", old], ["third", { host: "fixture:", env: { RSYNC_OLD_ARGS: "0" } }]]) {
    writeFileSync(code, `${text} version\n`);
    const update = f.run(["--update-plugin-only"], options);
    assert.equal(update.status, 0, update.output);
    assert.equal(installed(), `${text} version\n`);
  }
  assert.deepEqual(readdirSync(f.dir).filter((name) => name.startsWith("o")), ["o'brien home"]);
  assert.deepEqual([...readdirSync(f.home), ...readdirSync(f.state)].filter((name) => name.includes("$")), []);
});

installerTest("a new vault is created on the target", (t) => {
  const f = fixture(t, mainOnly, { homeName: "o'brien home" });
  const local = path.join(f.dir, "local");
  mkdirSync(path.join(local, "Documents/Own/.obsidian"), { recursive: true });
  writeFileSync(path.join(local, "Documents/Own/.obsidian/app.json"), "{}");
  const options = { host: "fixture:", env: { HOME: local } };
  const vault = path.join(f.home, "Documents/PLUR1BUS");
  const bridge = () => f.config().plugins.entries[pluginId].config.obsidianBridge.workspaces.map((entry) => entry.path);
  const first = f.run(["--accept-defaults"], options);
  assert.equal(first.status, 0, first.output);
  assert.deepEqual(bridge(), [vault]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(vault, ".obsidian/app.json"), "utf8")), { attachmentFolderPath: "attachments" });
  assert.deepEqual(readdirSync(path.join(local, "Documents")), ["Own"]);

  writeFileSync(f.configPath, JSON.stringify(mainOnly));
  writeFileSync(path.join(vault, ".obsidian/app.json"), '{"own":true}');
  const second = f.run(["--accept-defaults"], options);
  assert.equal(second.status, 0, second.output);
  assert.match(second.output, /Gefundene Vaults/);
  assert.deepEqual(bridge(), [vault]);
  assert.equal(readFileSync(path.join(vault, ".obsidian/app.json"), "utf8"), '{"own":true}');
});

installerTest("an unresolvable store location is left out instead of guessed", (t) => {
  const f = fixture(t, { ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config: {
    baseDbPath: "${FIXTURE_UNSET}/store", embedding: { provider: "openai", apiKey: "fixture", model: "fixture", dimensions: 2 },
  } } } } });
  const result = f.run(["--accept-defaults", "--legacy-host-cron"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Speicherordner werden nicht angelegt/);
  assert.match(result.output, /GC-Script und Cron-Eintrag werden ausgelassen/);
  assert.equal(existsSync(path.join(f.state, "memory")), false);
  assert.equal(existsSync(path.join(f.state, "scripts/memory-gc.mjs")), false);
  assert.equal(existsSync(path.join(f.dir, "crontab")), false);
  assert.ok(existsSync(path.join(f.state, "workspace/memory")));
  assert.equal(f.config().plugins.entries[pluginId].config.baseDbPath, "${FIXTURE_UNSET}/store");
});

installerTest("the legacy crontab only holds the job whose script is installed", (t) => {
  const f = fixture(t, mainOnly);
  const crontab = path.join(f.dir, "crontab");
  const first = f.run(["--accept-defaults", "--legacy-host-cron"]);
  assert.equal(first.status, 0, first.output);
  const scripts = [...readFileSync(crontab, "utf8").matchAll(/^0 3 \* \* \* '[^']+' '([^']+)'/gm)].map(([, script]) => script);
  assert.deepEqual(scripts, [path.join(f.state, "scripts/memory-gc.mjs")]);
  assert.ok(existsSync(scripts[0]));
  assert.doesNotMatch(first.output, /maintain-knowledge/);

  const stale = `30 4 * * * /usr/bin/node ${f.state}/scripts/maintain-knowledge-md.mjs --fresh\n`;
  writeFileSync(crontab, stale);
  const second = f.run(["--accept-defaults"]);
  assert.equal(second.status, 0, second.output);
  assert.match(second.output, /nicht mehr vorhandene maintain-knowledge-md\.mjs/);
  assert.equal(readFileSync(crontab, "utf8"), stale);
});

installerTest("N61-B-2 cron can start the legacy job, wherever Node and the target are", (t) => {
  for (const host of ["", "fixture:"]) {
    const f = fixture(t, mainOnly, { stateName: "50% o'state" });
    const crontab = path.join(f.dir, "crontab");
    // A Node outside of the folders that cron searches.
    const own = path.join(f.dir, "own node");
    writeFileSync(own, `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
    writeFileSync(path.join(f.dir, "own.cjs"), `process.execPath = ${JSON.stringify(own)};\n`);
    f.stub("node", `exec "${process.execPath}" --require "${f.dir}/own.cjs" "$@"`);

    const first = f.run(["--accept-defaults", "--legacy-host-cron"], { host });
    assert.equal(first.status, 0, first.output);
    const line = readFileSync(crontab, "utf8").trimEnd();
    assert.match(line, /^0 3 \* \* \* [^\n]+$/);
    assert.ok(line.includes(`'${own}'`), line);
    assert.ok(readFileSync(path.join(f.state, "scripts/memory-gc.mjs"), "utf8").includes(`// ${line}\n`));
    // cron cuts at a bare % and drops the backslash of an escaped one.
    const command = line.replace(/^(?:\S+ ){5}/, "").replace(/(?<!\\)%[^]*/, "").replaceAll("\\%", "%");
    const job = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", env: { HOME: f.home, PATH: "/usr/bin:/bin" } });
    assert.equal(job.stdout + job.stderr, "");
    assert.match(readFileSync(path.join(f.state, "logs/memory-gc.log"), "utf8"), /memory-gc/);
  }
});

installerTest("N61-B-2 an existing crontab entry stays and only an outdated one is reported", (t) => {
  const f = fixture(t, mainOnly);
  const crontab = path.join(f.dir, "crontab");
  const script = `${f.state}/scripts/memory-gc.mjs`;
  const old = `0 3 * * * /usr/bin/node ${script} >> /tmp/openclaw/memory-gc.log 2>&1\n`;
  const install = (entry, ...args) => {
    writeFileSync(crontab, entry);
    const { status, output } = f.run(["--accept-defaults", ...args]);
    assert.equal(status, 0, output);
    assert.equal(readFileSync(crontab, "utf8"), entry);
    return output;
  };
  const report = install(old);
  assert.match(report, /früheren Installer/);
  const [line] = report.match(/0 3 \* \* \* '.*$/m);
  assert.ok(line.includes(`'${script}' >> '${f.state}/logs/memory-gc.log'`), line);

  const current = install(`${line}\n`, "--legacy-host-cron");
  assert.match(current, /bereits vorhanden/);
  assert.equal(current.includes(line), false, current);

  const custom = install(`# ${old}0 5 * * * /opt/node ${script}\n`, "--legacy-host-cron");
  assert.doesNotMatch(custom, /früheren Installer/);
  assert.ok(custom.includes(`weicht von der Zeile für dieses Ziel ab und bleibt unverändert. Sie lautet: ${line}`), custom);
});

installerTest("N61-B-2 without a Node path no job is entered", (t) => {
  const f = fixture(t, mainOnly);
  f.stub("node", `case "$*" in *execPath*) echo 'Welcome'; exit 0 ;; esac\nexec "${process.execPath}" "$@"`);
  const result = f.run(["--accept-defaults", "--legacy-host-cron"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Kein Cron-Eintrag: Der Pfad von Node/);
  assert.equal(existsSync(path.join(f.dir, "crontab")), false);
});

installerTest("paths with a space and an apostrophe work from the snapshot to the rollback", async (t) => {
  const f = fixture(t, (state) => ({
    agents: { defaults: { workspace: "~/Eva's desk" }, entries: { main: {}, eva: {} } },
    plugins: { entries: { [pluginId]: { enabled: true, config: {
      baseDbPath: `${state}/memory/Eva's store`, embedding: { provider: "openai", apiKey: "fixture", model: "fixture", dimensions: 2 },
    } } } },
  }), { homeName: "o'brien home" });
  const store = path.join(f.state, "memory/Eva's store");
  const desk = path.join(f.home, "Eva's desk");
  await createStore(path.join(store, "main"), [{ ...row(ids.kept, "kept"), expiresAt: 0 }, { ...row(ids.forgotten, "expired"), expiresAt: 1 }]);
  mkdirSync(path.join(desk, "eva"), { recursive: true });
  writeFileSync(path.join(desk, "eva/SOUL.md"), "# Soul\n");
  const installed = f.run(["--accept-defaults"]);
  assert.equal(installed.status, 0, installed.output);
  assert.match(installed.output, /Alle bestehenden DBs sind kompatibel/);
  assert.deepEqual(readdirSync(f.cwd), []);
  assert.deepEqual(readdirSync(desk).sort(), ["eva", "main"]);
  assert.ok(existsSync(path.join(desk, "main/.adaptive-learning")));
  assert.match(readFileSync(path.join(desk, "eva/SOUL.md"), "utf8"), /^# Soul\n\n## .*conflict-log/s);
  assert.ok(existsSync(path.join(store, "eva")));

  mkdirSync(path.join(f.state, "extensions/memory-lancedb-stock"), { recursive: true });
  symlinkSync(path.join(repo, "node_modules"), path.join(f.state, "extensions/memory-lancedb-stock/node_modules"), "dir");
  rmdirSync(path.join(store, "eva"));
  const gc = spawnSync(process.execPath, [path.join(f.state, "scripts/memory-gc.mjs")], { encoding: "utf8", timeout: 60_000 });
  assert.equal(gc.status, 0, gc.stderr);
  assert.match(gc.stdout, /main: 1 purged \(1 remaining\)/);
  assert.match(gc.stdout, /eva: no store, skipping/);
  assert.equal(existsSync(path.join(store, "eva")), false, "cleaning up creates no store");
  assert.deepEqual(Object.keys(await readRows(path.join(store, "main"))), [ids.kept]);

  const rollback = f.run(["--rollback"]);
  assert.equal(rollback.status, 0, rollback.output);
  assert.deepEqual(Object.keys(await readRows(path.join(store, "main"))).sort(), [ids.kept, ids.forgotten].sort());
});

installerTest("reconfiguring keeps the namespaces and archives the store they name", async (t) => {
  const namespaces = { activeWriteNamespace: "team" };
  const f = fixture(t, (state) => ({ ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config: {
    baseDbPath: `${state}/memory`, namespaces, embedding: { provider: "openai", apiKey: "fixture", model: "text-embedding-3-large", dimensions: 3072 },
  } } } } }));
  await createStore(path.join(f.state, "memory/team/main"), [row(ids.kept, "kept", 768)]);
  const result = f.run([], { input: reconfigure("gemma2") });
  assert.equal(result.status, 0, result.output);
  const { config } = f.config().plugins.entries[pluginId];
  assert.equal(config.embedding.local.dimensions, 768);
  assert.equal(config.baseDbPath, `${f.state}/memory`);
  assert.deepEqual(config.namespaces, namespaces);
  assert.match(result.output, /haben die passende Dimension/);
  assert.match(result.output, /Vektoren stammen aber von text-embedding-3-large/);
  const snapshots = readdirSync(path.join(f.state, "memory/.snapshots")).sort();
  assert.equal(snapshots.filter((name) => name.endsWith(".tar.gz")).length, 1);
  assert.equal(readFileSync(path.join(f.state, "memory/.snapshots", snapshots.find((name) => name.endsWith(".store"))), "utf8").trim(), `${f.state}/memory`);

  await addRow(path.join(f.state, "memory/team/main"), row(ids.later, "later", 768));
  const rollback = f.run(["--rollback"]);
  assert.equal(rollback.status, 0, rollback.output);
  assert.deepEqual(Object.keys(await readRows(path.join(f.state, "memory/team/main"))), [ids.kept]);
});

installerTest("another vector width stops the installer", async (t) => {
  const f = fixture(t, mainOnly);
  await createStore(path.join(f.state, "memory/lancedb-namespaced/main"), [row(ids.kept, "kept")]);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /'main': bestehende DB hat 2 dims, neue Config will 768/);
  assert.doesNotMatch(result.output, /DBs sind kompatibel/);
});

installerTest("without LanceDB the widths are reported as not checked", async (t) => {
  const f = fixture(t, mainOnly, { withLanceDb: false });
  await createStore(path.join(f.state, "memory/lancedb-namespaced/main"), [row(ids.kept, "kept")]);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /'main': Dimension nicht geprüft/);
  assert.match(result.output, /keine Kompatibilitätszusage/);
  assert.doesNotMatch(result.output, /DBs sind kompatibel/);
});

installerTest("an unchanged local embedding config is compared with its own width", async (t) => {
  const f = fixture(t, { ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config: {
    embedding: { provider: "local-transformers", local: { model: "intfloat/multilingual-e5-small" } },
  } } } } });
  await createStore(path.join(f.state, "memory/lancedb-namespaced/main"), [row(ids.kept, "kept", 384)]);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Alle bestehenden DBs sind kompatibel/);
});

installerTest("N64-A-1 a copy of an agent folder is named and not compared", async (t) => {
  const f = fixture(t, mainOnly);
  const store = path.join(f.state, "memory/lancedb-namespaced");
  await createStore(path.join(store, "main"), [row(ids.kept, "kept", 768)]);
  await createStore(path.join(store, "main.bak-20260804"), [row(ids.kept, "kept")]);
  const local = f.run(["--accept-defaults"]);
  assert.equal(local.status, 0, local.output);
  assert.match(local.output, /Übersprungen, kein Agentenname: main\.bak-20260804\n/);
  assert.match(local.output, /Alle bestehenden DBs sind kompatibel/);
  assert.doesNotMatch(local.output, /haben andere Dimension|rm -r/);

  const remote = f.run(["--accept-defaults"], { host: "fixture:" });
  assert.equal(remote.status, 0, remote.output);
  assert.match(remote.output, /Übersprungen, kein Agentenname: main\.bak-20260804\n/);
  assert.match(remote.output, /nicht live geprüft für: main\n/);
});

installerTest("N64-A-1 a copy alone is no store", async (t) => {
  const f = fixture(t, mainOnly, { stateName: "elsewhere" });
  await createStore(path.join(f.home, ".openclaw/memory/lancedb-namespaced/main.bak-20260804"), [row(ids.kept, "kept")]);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.doesNotMatch(result.output, /ein weiterer PLUR1BUS-Speicher/);
});

installerTest("N64-A-3 a local block left over from another provider does not set the width", async (t) => {
  const f = fixture(t, { ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config: {
    embedding: { provider: "openai", apiKey: "fixture", model: "fixture", dimensions: 2, local: { model: "intfloat/multilingual-e5-small", dimensions: 384 } },
  } } } } });
  await createStore(path.join(f.state, "memory/lancedb-namespaced/main"), [row(ids.kept, "kept")]);
  const result = f.run(["--accept-defaults"]);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Alle bestehenden DBs sind kompatibel/);
});

test("N64-A-3 the installer compares with the width the plugin uses", () => {
  const dimensions = (embedding, config = {}) => describeStore({ stateDir: "/fixture", pluginConfig: { ...config, embedding } }).dimensions;
  const local = { model: "intfloat/multilingual-e5-small", dimensions: 384, cacheDir: "${FIXTURE_UNSET}/models" };
  assert.equal(dimensions({ provider: "openai", model: "text-embedding-3-large", local }), 3072);
  assert.equal(dimensions({ baseUrl: "https://one.example/v1", model: "a/b", dimensions: 1024, local }), 1024);
  assert.equal(dimensions({ provider: "local-transformers", local }), 384);
  assert.equal(dimensions({ provider: "local-transformers", cacheDir: "${FIXTURE_UNSET}/models" }), 384);
  // A block without a model means the default model of its provider.
  assert.equal(dimensions({ provider: "openai", apiKeyEnv: "FIXTURE" }), 1536);
  assert.equal(dimensions(undefined), 1536);
  assert.equal(dimensions({ provider: "openai", local }, { reembedding: { activeGeneration: "g1", dimensions: 768 } }), 768);
  const refused = describeStore({ stateDir: "/fixture", pluginConfig: { embedding: { provider: "openai", model: "text-embedding-3-large", dimensions: 9999 } } });
  assert.equal(refused.dimensions, null);
  assert.match(refused.dimensionsProblem, /text-embedding-3-large/);
});

async function installedStore(t) {
  const f = fixture(t, { ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config: {
    embedding: { provider: "openai", apiKey: "fixture", model: "fixture", dimensions: 2 },
  } } } } });
  const store = path.join(f.state, "memory/lancedb-namespaced/main");
  await createStore(store, [row(ids.kept, "kept"), row(ids.forgotten, "forgotten")]);
  const installed = f.run(["--accept-defaults"]);
  assert.equal(installed.status, 0, installed.output);
  return { f, store, before: readFileSync(f.configPath, "utf8") };
}

installerTest("a rollback puts the archived rows back and keeps later deletions", async (t) => {
  const { f, store } = await installedStore(t);
  await addRow(store, row(ids.later, "later"));
  appendTombstoneToRegistry(path.dirname(store), "main", buildTombstone({ card: row(ids.forgotten, "forgotten"), agentId: "main" }));
  const result = f.run(["--rollback"]);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(await readRows(store), { [ids.kept]: "active", [ids.forgotten]: "deleted" });
  assert.equal("active-memory" in f.config().plugins.entries, false, "the config from before the installation is back");
  const memory = readdirSync(path.join(f.state, "memory"));
  assert.ok(memory.some((name) => name.startsWith("lancedb-namespaced.pre-restore-")), "the replaced store is kept");
  assert.equal(readdirSync(f.state).some((name) => name.startsWith(".plur1bus-rollback.")), false);
});

installerTest("a rollback needs a stopped gateway and a readable snapshot", async (t) => {
  const { f, store, before } = await installedStore(t);
  await addRow(store, row(ids.later, "later"));
  f.gateway("running");
  const running = f.run(["--rollback"]);
  assert.equal(running.status, 1);
  assert.match(running.output, /Gateway dieser Installation läuft/);

  f.gateway("stopped");
  const snapshots = path.join(f.state, "memory/.snapshots");
  writeFileSync(path.join(snapshots, readdirSync(snapshots).find((name) => name.endsWith(".tar.gz"))), "damaged");
  const damaged = f.run(["--rollback"]);
  assert.equal(damaged.status, 1);
  assert.doesNotMatch(damaged.output, /LanceDB wiederhergestellt/);

  assert.equal(readFileSync(f.configPath, "utf8"), before);
  assert.equal(Object.keys(await readRows(store)).length, 3);
  assert.equal(readdirSync(f.state).some((name) => name.startsWith(".plur1bus-rollback.")), false);
});

const plain = (output) => output.replace(/\x1b\[[0-9;]*m/g, "");

for (const host of ["", "fixture:"]) {
  const place = host ? "remote" : "local";
  installerTest(`a new ${place} installation takes the memory slot and locks no other plugin out`, (t) => {
    const f = fixture(t, mainOnly);
    const result = f.run(["--accept-defaults"], { host });
    assert.equal(result.status, 0, result.output);
    const { plugins } = f.config();
    assert.equal(plugins.slots.memory, pluginId);
    assert.equal(plugins.allow, undefined);
    assert.equal(plugins.entries[pluginId].enabled, true);
    assert.equal(plugins.entries["active-memory"].enabled, true);
    assert.match(result.output, /Installation abgeschlossen/);
    assert.match(result.output, /setup-feature-crons\.mjs/);
  });

  installerTest(`a ${place} installation without questions keeps another memory slot and says so at the end`, (t) => {
    const f = fixture(t, { ...mainOnly, plugins: { allow: ["telegram"], slots: { memory: "memory-core" } } });
    const result = f.run(["--accept-defaults"], { host });
    assert.equal(result.status, 3, result.output);
    assert.equal(f.config().plugins.slots.memory, "memory-core");
    assert.deepEqual(f.config().plugins.allow, ["telegram", pluginId, "active-memory"]);
    const end = plain(result.output).slice(plain(result.output).indexOf("Schritt 10"));
    assert.doesNotMatch(end, /Installation abgeschlossen/);
    assert.match(end, /PLUR1BUS ist nicht aktiv/);
    assert.match(end, /openclaw config set plugins\.slots\.memory memory-lancedb-namespaced/);
  });

  installerTest(`a ${place} installation moves the slot from memory-core after a question`, (t) => {
    const f = fixture(t, { ...mainOnly, plugins: { slots: { memory: "memory-core" } } });
    const result = f.run([], { host, input: "\n".repeat(60) });
    assert.equal(result.status, 0, result.output);
    assert.equal(f.config().plugins.slots.memory, pluginId);
    assert.match(result.output, /Installation abgeschlossen/);
  });
}

installerTest("the end of the installation names what keeps OpenClaw from loading the plugin", (t) => {
  const f = fixture(t, mainOnly);
  const config = (plugins) => writeFileSync(f.configPath, JSON.stringify({ ...mainOnly, plugins: { slots: { memory: pluginId }, ...plugins } }));
  for (const [plugins, reason] of [
    [{ enabled: false }, /plugins\.enabled true/],
    [{ deny: [pluginId] }, /plugins\.deny sperrt/],
    [{ slots: { memory: "none" } }, /slots\.memory steht auf "none"/],
  ]) {
    config(plugins);
    const result = f.run(["--accept-defaults"]);
    assert.equal(result.status, 3, result.output);
    assert.doesNotMatch(result.output, /Installation abgeschlossen/);
    assert.match(result.output, reason);
  }
  // The update itself succeeded, so it only warns.
  const updated = () => {
    const result = f.run(["--update-plugin-only"]);
    assert.equal(result.status, 0, result.output);
    return result.output;
  };
  config({ entries: { [pluginId]: { enabled: false } } });
  assert.match(updated(), /entries\.memory-lancedb-namespaced\.enabled true/);
  config({ allow: ["telegram"] });
  assert.match(updated(), /plugins\.allow enthält memory-lancedb-namespaced nicht/);
  config({ allow: [pluginId, "active-memory"] });
  assert.match(updated(), /openclaw config unset plugins\.allow/);
  assert.deepEqual(f.config().plugins.allow, [pluginId, "active-memory"]);
  config({});
  assert.doesNotMatch(updated(), /plugins\.allow|nicht als aktiv/);
  assert.match(f.run(["--help"]).output, /^ {2}3 {2}installiert, aber openclaw\.json schließt PLUR1BUS aus/m);
});

installerTest("an $include the installer cannot see stops it before it changes anything", (t) => {
  const f = fixture(t, mainOnly);
  const include = { $include: "./part.json" };
  for (const [config, name] of [
    [{ ...include, ...mainOnly }, "oberste Ebene"],
    [{ ...mainOnly, plugins: include }, "plugins"],
    [{ ...mainOnly, plugins: { slots: include } }, "plugins.slots"],
    [{ ...mainOnly, plugins: { entries: include } }, "plugins.entries"],
    [{ ...mainOnly, plugins: { entries: { [pluginId]: { config: { embedding: include } } } } }, `plugins.entries.${pluginId}`],
    [{ ...mainOnly, plugins: { entries: { "active-memory": include } } }, "plugins.entries.active-memory"],
    [{ agents: { defaults: include } }, "agents"],
  ]) {
    const text = JSON.stringify(config);
    writeFileSync(f.configPath, text);
    const result = f.run(["--accept-defaults"]);
    assert.equal(result.status, 1, result.output);
    assert.ok(result.output.includes(`per $include ein (${name})`), result.output);
    assert.equal(readFileSync(f.configPath, "utf8"), text);
    assert.deepEqual(readdirSync(f.state), ["openclaw.json"]);
  }
  writeFileSync(f.configPath, JSON.stringify({ ...mainOnly, channels: include, plugins: { entries: { other: include } } }));
  const elsewhere = f.run(["--accept-defaults"]);
  assert.equal(elsewhere.status, 0, elsewhere.output);
  assert.deepEqual(f.config().channels, include);
  assert.deepEqual(f.config().plugins.entries.other, include);
});

installerTest("reconfiguring keeps the embedding of an active generation", (t) => {
  const embedding = { provider: "openai", apiKey: "fixture", model: "text-embedding-3-large", dimensions: 3072 };
  const reembedding = { activeGeneration: "g1", fingerprintId: `embedding:v1:sha256:${"a".repeat(64)}`, dimensions: 3072 };
  const f = fixture(t, { ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config: { embedding, reembedding } } } } });
  const result = f.run([], { input: reconfigure("", "local") });
  assert.equal(result.status, 0, result.output);
  const { config } = f.config().plugins.entries[pluginId];
  assert.deepEqual(config.embedding, embedding);
  assert.deepEqual(config.reembedding, reembedding);
  assert.equal(config.modelPreparation, undefined);
  assert.equal(config.reranker.provider, "local-transformers");
  assert.match(result.output, /Embedding bleibt unverändert/);
});

for (const host of ["", "fixture:"]) {
  const place = host ? "remote" : "local";
  installerTest(`a ${place} target below another HOME never touches the files of the caller`, (t) => {
    const f = fixture(t, mainOnly);
    const caller = path.join(f.dir, "caller");
    mkdirSync(path.join(caller, "Documents/Own/.obsidian"), { recursive: true });
    writeFileSync(path.join(caller, "Documents/Own/.obsidian/app.json"), "{}");
    if (host) {
      const ssh = path.join(f.dir, "bin/ssh");
      writeFileSync(ssh, readFileSync(ssh, "utf8").replace(`HOME="${f.home}"`, `HOME="${caller}"`));
    }
    const options = { host, env: { HOME: caller, OPENCLAW_HOME: caller, OPENCLAW_WORKSPACE_DIR: path.join(caller, "desk") } };
    const result = f.run(["--accept-defaults"], options);
    assert.equal(result.status, 0, result.output);
    assert.deepEqual(f.config().plugins.entries[pluginId].config.obsidianBridge.workspaces.map((entry) => entry.path), [path.join(f.home, "Documents/PLUR1BUS")]);
    assert.ok(existsSync(path.join(f.state, "workspace/memory")));
    assert.deepEqual(readdirSync(caller), ["Documents"]);
    assert.deepEqual(readdirSync(path.join(caller, "Documents")), ["Own"]);

    const text = JSON.stringify({ agents: { list: [{ id: "main", workspace: "~/desk" }] } });
    writeFileSync(f.configPath, text);
    const unclear = f.run(["--accept-defaults"], options);
    assert.equal(unclear.status, 1, unclear.output);
    assert.match(unclear.output, /HOME des Gateways ist nicht eindeutig/);
    assert.equal(readFileSync(f.configPath, "utf8"), text);
    assert.deepEqual(readdirSync(caller), ["Documents"]);
    if (host) return;

    const stated = f.run(["--accept-defaults"], { env: { HOME: caller, OPENCLAW_STATE_DIR: f.state } });
    assert.equal(stated.status, 0, stated.output);
    assert.ok(existsSync(path.join(caller, "desk/memory")));
  });
}

installerTest("a rollback notices the running gateway behind a symlink", async (t) => {
  const { f, store } = await installedStore(t);
  const link = path.join(f.dir, "link");
  symlinkSync(f.state, link, "dir");
  const configPath = path.join(link, "openclaw.json");
  writeFileSync(path.join(f.dir, "gateway.json"), JSON.stringify({
    config: { cli: { path: configPath }, daemon: { path: configPath } }, service: { runtime: { status: "running" } }, port: { status: "busy" },
  }));
  const running = f.run(["--rollback"]);
  assert.equal(running.status, 1, running.output);
  assert.match(running.output, /Gateway dieser Installation läuft/);
  assert.equal(Object.keys(await readRows(store)).length, 2);

  writeFileSync(path.join(f.dir, "gateway.json"), JSON.stringify({
    config: { cli: { path: "/other/openclaw.json" }, daemon: { path: "/other/openclaw.json" } }, service: { runtime: { status: "running" } }, port: { status: "busy" },
  }));
  const other = f.run(["--rollback"]);
  assert.equal(other.status, 0, other.output);
  assert.match(other.output, /Gateway-Status dieser Installation konnte nicht geprüft werden/);
});

installerTest("without any installation the search says so", (t) => {
  const f = fixture(t, mainOnly);
  const script = path.join(f.source, "scripts/install-memory-system.sh");
  // The real search also looks into /root and /home.
  const text = readFileSync(script, "utf8").replace(/local search_dirs=\([\s\S]*?\n {2}\)/, `local search_dirs=("${f.dir}/none")`);
  writeFileSync(script, text);
  const result = spawnSync("bash", [script, "--accept-defaults"], { cwd: f.cwd, encoding: "utf8", env: { ...process.env, HOME: f.cwd }, timeout: 30_000 });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Keine lokale OpenClaw-Installation gefunden/);
  assert.doesNotMatch(result.stdout, /Gefundene OpenClaw-Installation/);
});

const nobody = supported && process.getuid() === 0 && spawnSync("sh", ["-c", "command -v runuser >/dev/null && id -u nobody"], { encoding: "utf8" });
const reachable = nobody && nobody.status === 0 && (() => {
  const dir = makeTempDir("installer-owner-");
  chmodSync(dir, 0o755);
  const result = spawnSync("runuser", ["-u", "nobody", "--", "test", "-x", dir]);
  rmSync(dir, { recursive: true, force: true });
  return result.status === 0;
})();

test("root installs into the directory of another user as that user", { skip: reachable ? false : "needs root, runuser and a user nobody that can reach the temporary directory" }, (t) => {
  const f = fixture(t, mainOnly, { withLanceDb: false });
  // nobody cannot follow a link below /root.
  rmSync(path.join(f.source, "lib"));
  cpSync(path.join(repo, "lib"), path.join(f.source, "lib"), { recursive: true });
  copyFileSync(path.join(repo, "openclaw.plugin.json"), path.join(f.source, "openclaw.plugin.json"));
  const caller = path.join(f.dir, "caller");
  mkdirSync(caller);
  const uid = Number(nobody.stdout);
  chmodSync(f.dir, 0o755);
  assert.equal(spawnSync("chown", ["-R", "nobody", f.home, f.cwd]).status, 0);
  const result = f.run(["--accept-defaults"], { env: { HOME: caller, OPENCLAW_HOME: caller } });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /läuft als nobody weiter/);
  assert.equal(f.config().plugins.slots.memory, pluginId);
  assert.deepEqual(readdirSync(caller), []);
  const foreign = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return [...(statSync(file).uid === uid ? [] : [file]), ...(entry.isDirectory() ? foreign(file) : [])];
  });
  assert.deepEqual(foreign(f.home), []);

  // What an older installer left behind when root ran it.
  assert.equal(spawnSync("chown", ["root", f.configPath]).status, 0);
  chmodSync(f.configPath, 0o600);
  const before = readFileSync(f.configPath, "utf8");
  const locked = f.run(["--accept-defaults"]);
  assert.equal(locked.status, 1, locked.output);
  assert.match(locked.output, /chown -R nobody/);
  assert.equal(readFileSync(f.configPath, "utf8"), before);

  const remote = f.run(["--accept-defaults"], { host: "fixture:" });
  assert.equal(remote.status, 1, remote.output);
  assert.match(remote.output, /Starte ihn als nobody/);
});
