import { describe, it } from "node:test";
import assert from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { writeDiscoveredObsidianWorkspaces } from "../lib/obsidian-bridge.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { realPath } from "../lib/store-location.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("writeDiscoveredObsidianWorkspaces — malformed config", () => {
  it("throws a clear error (not a raw SyntaxError) when the OpenClaw config is invalid JSON", () => {
    const dir = makeTempDir("plur1bus-discover-");
    const configPath = join(dir, "openclaw.json");
    writeFileSync(configPath, "{ this is not valid json", "utf8");
    const mutationPolicy = confirmedObsidianPolicy({
      baseDbPath: dir,
      command: ["discover", "workspaces", "--write"],
    });

    assert.throws(
      () => writeDiscoveredObsidianWorkspaces(configPath, [], { backupDir: dir, mutationPolicy }),
      (err) => {
        // Must signal that the OpenClaw config is malformed JSON with a
        // redacted cause — never leak the raw host path or JSON excerpts.
        const msg = String(err?.message || err);
        assert.match(msg, /OpenClaw config.*malformed|invalid JSON/i, `unhelpful error message: ${msg}`);
        assert.match(msg, /SyntaxError textLen=\d+ sha=[0-9a-f]{12}/, `error should include redacted SyntaxError cause: ${msg}`);
        assert.equal(msg.includes(configPath), false, `error must not leak host config path: ${msg}`);
        assert.equal(msg.includes("this is not valid json"), false, `error must not leak raw JSON content: ${msg}`);
        return true;
      },
    );
  });
});

it("N28-3-2/6: lock config writes, reject non-objects and keep backups private", async () => {
  const { readFileSync, statSync } = await import("node:fs");
  const { withConfigLock } = await import("../lib/telegram-commands/feature-toggle.js");
  const dir = makeTempDir("discovery-");
  const path = join(dir, "openclaw.json");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["discover", "workspaces", "--write"] });
  const run = () => writeDiscoveredObsidianWorkspaces(path, [{ workspaceId: "one", path: dir }],
    { backupDir: dir, mutationPolicy });
  for (const text of ["[]", "false", "null", "42"]) {
    writeFileSync(path, text);
    assert.throws(run, /expected JSON object/);
    assert.equal(readFileSync(path, "utf8"), text);
  }
  writeFileSync(path, "{}");
  assert.equal(withConfigLock(path, run).ok, false);
  assert.equal(readFileSync(path, "utf8"), "{}");
  const result = run();
  assert.ok(result.written);
  assert.equal(readFileSync(result.backupPath, "utf8"), "{}");
  if (process.platform !== "win32") {
    for (const file of [path, result.backupPath]) assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

it("N29-3-1/5: reject broken containers before backup and reload persisted aliases", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const { resolveEffectiveConfig } = await import("../lib/setup/config-contract.js");
  const dir = makeTempDir("discovery-");
  const path = join(dir, "openclaw.json");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["discover", "workspaces", "--write"] });
  const run = () => writeDiscoveredObsidianWorkspaces(path, [
    { workspaceId: "notes", agentId: "main", path: dir, aliases: ["work"], legacyKeys: ["old"] },
  ], { backupDir: dir, mutationPolicy });
  const plugin = "memory-lancedb-namespaced";
  for (const keys of [["plugins"], ["plugins", "entries"], ["plugins", "entries", plugin],
    ["plugins", "entries", plugin, "config"], ["plugins", "entries", plugin, "config", "obsidianBridge"],
    ["plugins", "entries", plugin, "config", "obsidianBridge", "workspaces"]]) {
    const text = JSON.stringify(keys.reduceRight((value, key) => ({ [key]: value }), keys.length === 6 ? {} : []));
    writeFileSync(path, text);
    const before = readdirSync(dir);
    assert.throws(run, /malformed/);
    assert.equal(readFileSync(path, "utf8"), text);
    assert.deepEqual(readdirSync(dir), before);
  }
  writeFileSync(path, "{}");
  assert.ok(run().written);
  const cfg = JSON.parse(readFileSync(path, "utf8")).plugins.entries[plugin].config;
  assert.deepEqual(cfg.obsidianBridge.workspaces[0].aliases, ["old", "work"]);
  assert.doesNotThrow(() => resolveEffectiveConfig(cfg));

  // S-35: the audited host entry lookup also supports the package name.
  const packageName = "@cyb3rb1ade/plur1bus-memory";
  writeFileSync(path, JSON.stringify({ plugins: { entries: { [packageName]: { config: {} } } } }));
  assert.ok(run().written);
  const entries = JSON.parse(readFileSync(path, "utf8")).plugins.entries;
  assert.deepEqual(Object.keys(entries), [packageName]);
  assert.deepEqual(entries[packageName].config, cfg);
});

it("N29-3-4: discovery ignores blank path fields before choosing the workspace", async () => {
  const { discoverObsidianWorkspaces } = await import("../lib/obsidian-bridge.js");
  const dir = makeTempDir("vault-");
  const found = discoverObsidianWorkspaces({ workspaces: [{ agent_id: "main", path: "   ", workspace: dir }] });
  assert.equal(found[0]?.path, realPath(dir));
});

it("N30-3-1/2: refuse unusable directories and startup alias conflicts before backup", async () => {
  const { mkdirSync, readFileSync, readdirSync } = await import("node:fs");
  const dir = makeTempDir("discovery-");
  const path = join(dir, "openclaw.json");
  const lab = join(dir, "lab");
  const work = join(dir, "work");
  mkdirSync(lab);
  mkdirSync(work);
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["discover", "workspaces", "--write"] });
  const workspace = { agent_id: "alpha", workspace_id: "lab", path: lab, aliases: ["work"] };
  const config = { obsidianBridge: { workspaces: [workspace] } };
  const text = JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config } } } });
  writeFileSync(path, text);
  const before = readdirSync(dir);
  for (const candidate of [work, join(dir, "missing"), path]) {
    const run = () => writeDiscoveredObsidianWorkspaces(path, [{ workspaceId: "work", agentId: "beta", path: candidate }],
      { backupDir: dir, mutationPolicy });
    assert.throws(run, candidate === work ? /workspace aliases/ : /workspace directory/);
    assert.deepEqual(readdirSync(dir), before);
    assert.equal(readFileSync(path, "utf8"), text);
  }
});

it("N30-3-3: markers preserve host bindings and conflicting agents cannot be saved", async () => {
  const { mkdirSync } = await import("node:fs");
  const { discoverLocalObsidianWorkspaceCandidates, mergeDiscoveredObsidianWorkspaces } = await import("../lib/obsidian-bridge.js");
  const openclawHome = makeTempDir("markers-");
  const workspace = join(openclawHome, "notes");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "AGENTS.md"), "");
  const discover = (...ids) => discoverLocalObsidianWorkspaceCandidates({}, {
    openclawHome, openclawConfig: { agents: { list: ids.map(id => ({ id, workspace })) } },
  }).candidates;
  const [candidate] = discover("main");
  assert.equal(candidate.agentId, "main");
  assert.deepEqual(candidate.agentIds, ["main"]);
  assert.ok(candidate.sources.includes("openclawHome.workspaceMarkers"));
  assert.equal(mergeDiscoveredObsidianWorkspaces({}, [candidate]).added[0].agent_id, "main");
  assert.throws(() => mergeDiscoveredObsidianWorkspaces({}, discover("main", "other")), /ambiguous workspace agent/);
});

it("N31-3-2/3: discover current and inherited workspace owners before markers and preserve them on reload", async () => {
  const { mkdirSync, readFileSync } = await import("node:fs");
  const { discoverLocalObsidianWorkspaceCandidates, discoverObsidianWorkspaces } = await import("../lib/obsidian-bridge.js");
  const openclawHome = makeTempDir("owner-");
  const workspace = join(openclawHome, "notes");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "AGENTS.md"), "");
  const path = join(openclawHome, "openclaw.json");
  const discover = agents => discoverLocalObsidianWorkspaceCandidates({}, { openclawHome, openclawConfig: { agents } }).candidates;
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: openclawHome, command: ["discover", "workspaces", "--write"] });
  for (const agents of [
    { entries: { main: { workspace, id: "wrong" } }, list: [{ id: "old", workspace }] },
    { entries: [{ id: "main", workspace }] },
    { defaults: { workspace } },
    { defaults: { workspace }, list: [{ id: "main" }] },
    { defaults: { workspace }, entries: { main: {} } },
  ]) {
    writeFileSync(path, JSON.stringify({ agents }));
    const found = discover(agents);
    assert.deepEqual(found.map(item => item.agentIds), [["main"]]);
    assert.ok(writeDiscoveredObsidianWorkspaces(path, found, { backupDir: openclawHome, mutationPolicy }).written);
    const config = JSON.parse(readFileSync(path, "utf8")).plugins.entries["memory-lancedb-namespaced"].config;
    assert.equal(discoverObsidianWorkspaces(config)[0].agentId, "main");
  }
  for (const agents of [
    { entries: { main: { workspace }, other: { workspace } } },
    { defaults: { workspace }, entries: [{ id: "main" }, { id: "other", workspace }] },
  ]) {
    writeFileSync(path, JSON.stringify({ agents }));
    assert.throws(() => writeDiscoveredObsidianWorkspaces(path, discover(agents), { backupDir: openclawHome, mutationPolicy }),
      /ambiguous workspace agent/);
  }
});

it("N32-3-4 two folders cannot silently claim the same workspace ID", async () => {
  const { mkdirSync, readFileSync, readdirSync } = await import("node:fs");
  const { discoverLocalObsidianWorkspaceCandidates } = await import("../lib/obsidian-bridge.js");
  const dir = makeTempDir("names-");
  const file = join(dir, "openclaw.json");
  const list = ["a", "b"].map(id => ({ id, workspace: join(dir, id, "notes") }));
  for (const agent of list) mkdirSync(agent.workspace, { recursive: true });
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["discover", "workspaces", "--write"] });
  for (const workspaces of [[], [{ agent_id: "a", workspace_id: "notes", path: list[0].workspace }]]) {
    const config = { obsidianBridge: { workspaces } };
    const openclawConfig = { agents: { list }, plugins: { entries: { "memory-lancedb-namespaced": { config } } } };
    const text = JSON.stringify(openclawConfig);
    writeFileSync(file, text);
    const before = readdirSync(dir);
    const found = discoverLocalObsidianWorkspaceCandidates(config, { openclawHome: dir, openclawConfig });
    assert.equal(found.reason, "workspace_id_conflict");
    assert.equal(found.conflicts.length, 2 - workspaces.length);
    assert.equal(found.wouldAdd.length, 0);
    assert.throws(() => writeDiscoveredObsidianWorkspaces(file, found.candidates, { backupDir: dir, mutationPolicy }),
      /conflicting workspace IDs/);
    assert.deepEqual(readdirSync(dir), before);
    assert.equal(readFileSync(file, "utf8"), text);
  }
});

for (const duplicate of [true, false]) it("N33-3-3/4 discovery and write agree, existing conflict=" + duplicate, async () => {
  const { mkdirSync, readFileSync, readdirSync } = await import("node:fs");
  const { discoverLocalObsidianWorkspaceCandidates } = await import("../lib/obsidian-bridge.js");
  const dir = makeTempDir("plan-");
  const file = join(dir, "openclaw.json");
  const list = ["a", "b"].map(id => ({ id, workspace: join(dir, duplicate ? id : "common", "notes") }));
  list.push({ id: "c", workspace: join(dir, "archive") });
  for (const agent of list) mkdirSync(agent.workspace, { recursive: true });
  const workspaces = duplicate ? list.slice(0, 2).map(agent => ({
    workspace_id: agent.id === "a" ? "notes" : "workspace:v1:notes", agent_id: agent.id, path: agent.workspace,
  })) : [];
  const config = { obsidianBridge: { workspaces } };
  const openclawConfig = { agents: { list }, plugins: { entries: { "memory-lancedb-namespaced": { config } } } };
  const text = JSON.stringify(openclawConfig);
  writeFileSync(file, text);
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["discover", "workspaces", "--write"] });
  const before = readdirSync(dir);
  const found = discoverLocalObsidianWorkspaceCandidates(config, { openclawHome: dir, openclawConfig });
  assert.equal(found.ok, false);
  assert.equal(found.reason, duplicate ? "workspace_id_conflict" : "ambiguous_workspace_agent");
  assert.equal(found.conflicts.length, duplicate ? 2 : 1);
  assert.deepEqual(found.wouldAdd, []);
  assert.throws(() => writeDiscoveredObsidianWorkspaces(file, found.candidates, { backupDir: dir, mutationPolicy }),
    duplicate ? /conflicting workspace IDs/ : /ambiguous workspace agent/);
  assert.deepEqual(readdirSync(dir), before);
  assert.equal(readFileSync(file, "utf8"), text);
});

for (const missing of [true, false]) it("N34-3-4 workspace preview checks directories and aliases, missing=" + missing, async () => {
  const { mkdirSync, readdirSync } = await import("node:fs");
  const { discoverLocalObsidianWorkspaceCandidates } = await import("../lib/obsidian-bridge.js");
  const dir = makeTempDir("preview-");
  const file = join(dir, "openclaw.json");
  const workspace = join(dir, "work");
  if (!missing) mkdirSync(workspace);
  const workspaces = [{ workspace_id: "lab", agent_id: "old", path: makeTempDir("lab-"), aliases: ["work"] }];
  const config = { obsidianBridge: { workspaces } };
  const openclawConfig = { agents: { list: [{ id: "new", workspace }] }, plugins: { entries: { "memory-lancedb-namespaced": { config } } } };
  writeFileSync(file, JSON.stringify(openclawConfig));
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["discover", "workspaces", "--write"] });
  const before = readdirSync(dir);
  const found = discoverLocalObsidianWorkspaceCandidates(config, { openclawHome: dir, openclawConfig });
  assert.equal(found.ok, false);
  assert.equal(found.reason, missing ? "workspace_directory_unavailable" : "workspace_alias_conflict");
  assert.deepEqual(found.wouldAdd, []);
  assert.throws(() => writeDiscoveredObsidianWorkspaces(file, found.candidates, { backupDir: dir, mutationPolicy }),
    missing ? /access discovered workspace directory/ : /resolve discovered workspace aliases/);
  assert.deepEqual(readdirSync(dir), before);
});

it("N35-3-3 reserve the runtime fallback ID at the original array index", async () => {
  const { mkdirSync } = await import("node:fs");
  const { discoverLocalObsidianWorkspaceCandidates, discoverObsidianWorkspaces } = await import("../lib/obsidian-bridge.js");
  const dir = makeTempDir("implicit-");
  const path = join(dir, "a", "archiv");
  mkdirSync(path, { recursive: true });
  const workspaces = [{ agent_id: "other" }, { agent_id: "anna", path }];
  const config = { obsidianBridge: { workspaces } };
  assert.equal(discoverObsidianWorkspaces(config)[0].workspaceId, "workspace-1");
  for (const folder of ["workspace-1", "archiv"]) {
    const workspace = join(dir, "b", folder);
    mkdirSync(workspace, { recursive: true });
    const openclawConfig = { agents: { list: [{ id: "ben", workspace }] }, plugins: { entries: { "memory-lancedb-namespaced": { config } } } };
    const found = discoverLocalObsidianWorkspaceCandidates(config, { openclawHome: dir, openclawConfig });
    assert.equal(found.existing[0].workspaceId, "workspace-1");
    assert.equal(found.ok, folder === "archiv");
    assert.equal(found.wouldAdd.length, folder === "archiv" ? 1 : 0);
    if (!found.ok) assert.equal(found.reason, "workspace_id_conflict");
  }
});

it("N37-3-2 discovery requires a usable agent when the marker folder contains a dot", async () => {
  const { mkdirSync } = await import("node:fs");
  const { discoverLocalObsidianWorkspaceCandidates, mergeDiscoveredObsidianWorkspaces } = await import("../lib/obsidian-bridge.js");
  const openclawHome = makeTempDir("marker-");
  const workspace = join(openclawHome, "team.notes");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "AGENTS.md"), "# Team");
  const result = discoverLocalObsidianWorkspaceCandidates({}, { openclawHome });
  assert.equal(result.reason, "ambiguous_workspace_agent");
  assert.deepEqual(result.wouldAdd, []);
  assert.throws(() => mergeDiscoveredObsidianWorkspaces({}, result.candidates), /ambiguous workspace agent/);
  const explicit = discoverLocalObsidianWorkspaceCandidates({}, { openclawHome,
    openclawConfig: { agents: { list: [{ id: "team", workspace }] } } });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.wouldAdd[0].agentId, "team");
  assert.equal(explicit.wouldAdd[0].workspaceId, "team.notes");
});
