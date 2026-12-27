// N65-B-4: several agents may have the same Obsidian vault. The installer writes such a config by default.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, it } from "node:test";

import { createEngine } from "../engine/create-engine.js";
import { MemoryDB } from "../index.js";
import { createStubHost } from "../lib/host-services.js";
import { buildMemoryWorkspaceAliases, resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { buildNeoWorkspaceAliases } from "../lib/neo-arch.js";
import { isServiceVaultConfirmed, recordOwnedVaultConfirmation, serviceVaultPolicy } from "../lib/obsidian-vault-authority.js";
import { fixture, installerTest, mainOnly, pluginId } from "./helpers/installer-fixture.js";
import { mirrorNotes, startPlugin } from "./helpers/bridge-plugin.js";
import { code, config, flatEmbedder, freshBaseDbPath, principal, seedAndGetId, userAgent } from "./helpers/shared-workspace-engine.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";

const noop = () => {};
const makeFolder = (...parts) => {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
const entry = (id, path, extra = {}) => ({ workspaceId: id, agentId: id, path, ...extra });

/** Both tables, the way the engine builds them. */
function build({ obsidian = [], neo = [], ...rest }) {
  const cfg = { obsidianBridge: { workspaces: obsidian }, neo: { workspaces: neo }, ...rest };
  const neoAliases = buildNeoWorkspaceAliases(cfg);
  return { neoAliases, memory: buildMemoryWorkspaceAliases(cfg, neoAliases) };
}
const identity = (memory, agentId, workspaceDir) => resolveMemoryRequestContext({ agentId, workspaceDir }, { workspaceAliases: memory }).workspaceIdentity;

describe("N65-B-4 one vault, several agents", () => {
  const root = realpathSync(makeTempDir("shared-vault-"));
  const vault = makeFolder(root, "Notes");
  const desk = makeFolder(root, "desk");
  const link = join(root, "Link");
  symlinkSync(vault, link, "junction");

  it("neither the folder nor its name stands for one of them", () => {
    for (const second of [vault, link, `${vault}/`, join(root, "desk", "..", "Notes")]) {
      const { neoAliases, memory } = build({ obsidian: [entry("main", vault), entry("eva", second, { label: "Evas Ecke" })] });
      assert.deepEqual(memory.paths, []);
      assert.deepEqual(neoAliases.paths, []);
      assert.deepEqual(neoAliases.migrations, []);
      for (const { alias } of [...memory.aliases, ...neoAliases.aliases]) assert.doesNotMatch(alias, /notes|link/i);
      assert.equal(identity(memory, "main", vault), `workspace-dir:v1:${vault}`);
      assert.equal(identity(memory, "eva", vault), `workspace-dir:v1:${vault}`);
      const targets = Object.fromEntries(memory.aliases.map(({ alias, workspaceKey }) => [alias, workspaceKey]));
      assert.equal(targets.main, "workspace:v1:main");
      assert.equal(targets.eva, "workspace:v1:eva");
      assert.equal(targets["Evas Ecke"], "workspace:v1:eva");
      assert.ok(neoAliases.aliases.some(({ alias, workspaceKey }) => alias === "eva" && workspaceKey === "eva"));
    }
  });

  it("other folders of the same entries keep their workspace, and a missing vault stops nobody", () => {
    const { memory } = build({ obsidian: [entry("main", vault), entry("eva", vault), entry("bernd", desk)] });
    assert.deepEqual(memory.paths.map(({ path, workspaceKey }) => [path, workspaceKey]), [[desk, "workspace:v1:bernd"]]);
    const gone = join(root, "unmounted");
    const missing = build({ obsidian: [entry("main", gone), entry("eva", gone)] }).memory;
    assert.deepEqual(missing.paths, []);
    assert.equal(identity(missing, "eva", desk), `workspace-dir:v1:${desk}`);
  });

  it("neo.workspaces can still say whose folder it is", () => {
    const { neoAliases, memory } = build({ obsidian: [entry("main", vault), entry("eva", vault)], neo: [{ workspaceKey: "main", agentId: "main", path: vault }] });
    assert.equal(identity(memory, "main", vault), "workspace:v1:main");
    assert.deepEqual(neoAliases.paths, [{ path: vault, workspaceKey: "main" }]);
  });

  it("every other contradiction is refused as before", () => {
    const conflict = /conflicting workspace (path|alias) declaration/;
    for (const [name, settings] of Object.entries({
      "an entry without an agent": { obsidian: [entry("main", vault), { workspaceId: "eva", path: vault }] },
      "an entry for every agent": { obsidian: [entry("main", vault), entry("eva", vault, { agentId: "*" })] },
      "one agent with two ids": { obsidian: [entry("main", vault), entry("work", vault, { agentId: "Main" })] },
      "one agent with two ids beside another": { obsidian: [entry("main", vault), entry("work", vault, { agentId: "main" }), entry("eva", vault)] },
      "a vault that is a further folder of another entry": { obsidian: [entry("main", vault), entry("eva", desk, { workspaceDir: vault })] },
      "a vault in the list of another entry": { obsidian: [entry("main", vault), entry("eva", desk, { paths: [vault] })] },
      "neo.workspaces": { neo: [entry("main", vault), entry("eva", vault)] },
      "a vault and another workspace in neo.workspaces": { obsidian: [entry("main", vault)], neo: [entry("eva", vault)] },
      "workspaceAliases": { obsidian: [entry("main", vault), entry("eva", vault)], workspaceAliases: [{ alias: "main", workspaceKey: "eva" }] },
      "two vaults of the same name": { obsidian: [entry("main", vault), entry("eva", makeFolder(root, "other", "Notes"))] },
    })) assert.throws(() => build(settings), conflict, name);
  });

  it("a config the plugin already started with resolves as before", () => {
    const known = (path, workspaceKey) => ({ path, workspaceKey: `workspace:v1:${workspaceKey}` });
    const aliases = (memory) => Object.fromEntries(memory.aliases.map(({ alias, workspaceKey }) => [alias, workspaceKey.replace("workspace:v1:", "")]));
    const gone = join(root, "unmounted");
    for (const [name, settings, paths, names] of [
      ["one agent", { obsidian: [entry("main", vault)] }, [known(vault, "main")], { Notes: "main", notes: "main", main: "main" }],
      ["separate vaults", { obsidian: [entry("main", vault), entry("eva", desk)] }, [known(vault, "main"), known(desk, "eva")],
        { Notes: "main", notes: "main", main: "main", desk: "eva", eva: "eva" }],
      ["one vault, one id", { obsidian: [entry("team", vault, { agentId: "main" }), entry("team", vault, { agentId: "eva" })] }, [known(vault, "team")],
        { Notes: "team", notes: "team", team: "team", main: "team", eva: "team" }],
      ["neo.workspaces", { neo: [entry("main", vault), entry("eva", desk)] }, [known(vault, "main"), known(desk, "eva")],
        { Notes: "main", notes: "main", main: "main", desk: "eva", eva: "eva" }],
      ["a missing folder", { obsidian: [entry("main", gone), entry("eva", desk)] }, [{ ...known(gone, "main"), unavailable: true }, known(desk, "eva")],
        { unmounted: "main", main: "main", desk: "eva", eva: "eva" }],
    ]) {
      const { memory } = build(settings);
      assert.deepEqual(memory.paths.map(({ path, workspaceKey, unavailable }) => ({ path, workspaceKey, ...(unavailable ? { unavailable } : {}) })), paths, name);
      assert.deepEqual(aliases(memory), names, name);
    }
  });
});

describe("N65-B-4 who sees what in the running engine", () => {
  const start = (workspaceOf, vault) => prepareEngineSharedBase(createEngine(
    createStubHost({ stateDir: makeTempDir("shared-vault-state-"), workspaceDir: async (agentId) => workspaceOf[agentId] }),
    { ...config(freshBaseDbPath("shared-vault-")), obsidianBridge: { enabled: true, dryRun: true, watch: false, workspaces: ["anna", "bernd"].map((id) => entry(id, vault)) } },
    { internals: { embeddings: flatEmbedder() } }));

  for (const place of ["separate folders", "the same folder", "the vault as their folder"]) {
    it(`agents with ${place}`, async () => {
      const root = realpathSync(makeTempDir("shared-vault-who-"));
      const vault = makeFolder(root, "Notes");
      const folder = { "separate folders": (id) => makeFolder(root, id), "the same folder": () => makeFolder(root, "both"), "the vault as their folder": () => vault }[place];
      const engine = start({ anna: folder("anna"), bernd: folder("bernd") }, vault);
      const [anna, bernd] = [principal("anna"), principal("bernd")];
      const id = await seedAndGetId(engine, "anna", "The office plants are watered every Tuesday morning.", "office plants");
      await assert.rejects(() => engine.memory.show(id, bernd, userAgent), code("not-found"));
      const { sharedId } = await engine.memory.share(id, "workspace", anna, userAgent);
      if (place === "separate folders") await assert.rejects(() => engine.memory.show(sharedId, bernd, userAgent), code("not-found"));
      else assert.equal((await engine.memory.show(sharedId, bernd, userAgent)).sharedBy, "anna");
      await engine.close({ budgetMs: 5_000 });
    });
  }
});

it("N65-B-4 bridge, mirror, review, notes in recall and the switch serve each agent on its own", async (t) => {
  const root = realpathSync(makeTempDir("shared-vault-walk-"));
  const [baseDbPath, vault] = [makeFolder(root, "db"), makeFolder(root, "Notes")];
  const agents = ["main", "eva"];
  const folders = Object.fromEntries(agents.map((id) => [id, makeFolder(root, `ws-${id}`)]));
  const { say, confirm, bridge } = await startPlugin(t, { baseDbPath, vault, agents, folderOf: async (id) => folders[id], cards: agents.map((id) => [id, `Karte von ${id}`]) });
  const rows = async (id) => {
    const db = new MemoryDB(join(baseDbPath, id), 384);
    await db.init();
    try { return (await db.scanActive()).map(({ text, workspaceId }) => [text, workspaceId]); } finally { await db.shutdown(); }
  };

  // The vault question is answered per agent.
  await bridge.rebuildDashboards();
  assert.deepEqual(mirrorNotes(vault), []);
  for (const id of agents) await confirm(id);
  const { memoryMirror } = await bridge.rebuildDashboards();
  assert.deepEqual(memoryMirror.byWorkspace.map(({ agentId, written, errors }) => [agentId, written, errors]), [["main", 1, 0], ["eva", 1, 0]]);
  await bridge.rebuildDashboards();
  assert.deepEqual(mirrorNotes(vault).map((text) => /Karte von \w+/.exec(text)[0]).toSorted(), ["Karte von eva", "Karte von main"]);

  writeFileSync(join(vault, "note.md"), "# Fakt\n\nDie Heizung im Keller ist neu.\n");
  const reviews = {};
  for (const id of agents) reviews[id] = /quickapply (rb-\S+)/.exec(await say(id, "obsidian morning-review"))?.[1];
  assert.ok(reviews.main && reviews.eva && reviews.main !== reviews.eva);
  await say("main", `review quickapply ${reviews.eva}`);
  assert.equal((await rows("main")).length, 1, "the review of another agent stays closed");
  await say("main", `review quickapply ${reviews.main}`);
  assert.deepEqual((await rows("main")).find(([text]) => text.startsWith("Fakt")), ["Fakt: Die Heizung im Keller ist neu.", `workspace-dir:v1:${folders.main}`]);
  assert.equal((await rows("eva")).length, 1);
  assert.match(await say("main", "Heizung", "memory"), /Heizung im Keller/);
  assert.doesNotMatch(await say("eva", "Heizung", "memory"), /im Keller|von main/);

  assert.equal(JSON.parse(await say("main", "workspace disable 0")).policy.enabled, false);
  assert.match(await say("main", "obsidian morning-review"), /ausgeschaltet/);
  assert.equal(JSON.parse(await say("eva", "workspace status")).policy.enabled, true);
  assert.match(await say("eva", "obsidian morning-review"), /Morgen-Review/);
});

describe("N65-B-7 the background service knows the confirmation from the chat", () => {
  const setup = () => {
    const root = realpathSync(makeTempDir("vault-receipt-"));
    return { root, baseDbPath: makeFolder(root, "db"), vault: makeFolder(root, "Notes"), desk: makeFolder(root, "desk") };
  };
  const receipt = (baseDbPath, agentId, workspaceIdentity, vaultPath) => recordOwnedVaultConfirmation({ baseDbPath, memoryCtx: { agentId, workspaceIdentity },
    vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });

  it("only for the same agent and the same vault, and writes stay in the workspace of the entry", () => {
    const { root, baseDbPath, vault, desk } = setup();
    const chat = `workspace-dir:v1:${desk}`;
    const hostIdentity = () => chat;
    const bridge = { mode: "apply", dryRun: false, allowWrite: true };
    const open = (workspace, options = { hostIdentity }) => isServiceVaultConfirmed(workspace, { baseDbPath, ...options });
    receipt(baseDbPath, "eva", chat, vault);
    receipt(baseDbPath, "main", chat, makeFolder(root, "other"));
    assert.equal(open(entry("main", vault)), false, "the receipt of another agent or for another vault");
    receipt(baseDbPath, "main", chat, vault);
    assert.equal(open(entry("main", vault)), true);
    assert.equal(open(entry("main", vault), {}), false, "without a host as before");
    assert.equal(open(entry("main", vault), { hostIdentity: () => "" }), false, "the host does not know the folder");
    assert.equal(open(entry("main", vault), { hostIdentity: () => `workspace-dir:v1:${root}` }), false, "the agent moved to another folder");
    const policy = serviceVaultPolicy(entry("main", vault), { baseDbPath, bridge, hostIdentity });
    assert.equal(policy.vaultConfirmed, true);
    assert.equal(policy.workspaceIdentity, "workspace:v1:main");
  });

  it("a receipt under the id of the entry keeps counting, with and without a host", () => {
    const { baseDbPath, vault, desk } = setup();
    receipt(baseDbPath, "main", "workspace:v1:main", vault);
    for (const hostIdentity of [undefined, () => "", () => "workspace:v1:main", () => `workspace-dir:v1:${desk}`]) {
      assert.equal(isServiceVaultConfirmed(entry("main", vault), { baseDbPath, hostIdentity }), true);
      assert.equal(isServiceVaultConfirmed(entry("eva", vault), { baseDbPath, hostIdentity }), false);
    }
  });

  for (const place of ["a vault of its own folder", "the vault as workspace"]) {
    it(`mirror, links and the control UI of one agent with ${place}`, async (t) => {
      const { baseDbPath, vault, desk } = setup();
      const folder = place === "the vault as workspace" ? vault : desk;
      const options = { baseDbPath, vault, agents: ["main"], folderOf: () => folder };
      const confirmed = async ({ gateway }) => {
        let answer;
        await gateway["plur1bus.control.status"]({ params: {}, respond: (ok, value, error) => { answer = ok ? value : assert.fail(error?.message); } });
        return answer.status.obsidianVault.confirmed;
      };
      const own = { scope: "workspace", workspaceId: "workspace:v1:main", workspaceKey: "workspace:v1:main" };
      const first = await startPlugin(t, { ...options, cards: [["main", "Karte privat"], ["main", "Karte geteilt", own]] });
      assert.equal(await confirmed(first), false);
      await first.bridge.rebuildDashboards();
      assert.deepEqual(mirrorNotes(vault), []);
      await first.confirm("main");
      const { memoryMirror } = await first.bridge.rebuildDashboards();
      assert.deepEqual([memoryMirror.written, memoryMirror.errors], [2, 0]);
      const notes = mirrorNotes(vault);
      assert.deepEqual(notes.map((text) => /Karte \w+/.exec(text)[0]).toSorted(), ["Karte geteilt", "Karte privat"]);
      assert.match(notes.find((text) => text.includes("Karte geteilt")), /^workspace_id: "?workspace:v1:main"?$/m);
      const links = await first.discoverLinks("main");
      assert.deepEqual([links.processed, links.blocked, links.errors], [2, 0, 0]);
      await first.stop();
      const second = await startPlugin(t, options);
      assert.equal(await confirmed(second), true);
    });
  }
});

describe("N65-B-8 an agent that works in the shared vault", () => {
  const warningsOf = async (t, { vault, folders, bridge = [entry("anna", vault), entry("bernd", vault)], neo }) => {
    const warnings = [];
    const host = createStubHost({ stateDir: makeTempDir("shared-vault-warn-"), workspaceDir: async (agentId) => folders[agentId] });
    host.logger = { info: noop, debug: noop, error: noop, warn: (text) => warnings.push(text) };
    const base = config(freshBaseDbPath("shared-vault-warn-"));
    const engine = createEngine(host, { ...base, ...(neo ? { neo: { ...base.neo, workspaces: neo } } : {}),
      obsidianBridge: { enabled: true, dryRun: true, watch: false, workspaces: bridge } }, { internals: { embeddings: flatEmbedder() } });
    await new Promise((resolve) => { setImmediate(resolve); });
    await engine.close({ budgetMs: 5_000 });
    return warnings.filter((text) => /workspaces share/.test(text));
  };

  it("is named at the start with the ids and the way out, never with the folder", async (t) => {
    const root = realpathSync(makeTempDir("shared-vault-warn-dir-"));
    const [vault, desk] = [makeFolder(root, "Notes"), makeFolder(root, "desk")];
    const folders = { anna: vault, bernd: desk };
    const [warning, ...more] = await warningsOf(t, { vault, folders });
    assert.deepEqual(more, []);
    assert.match(warning, /agent 'anna' .*workspace:v1:anna, workspace:v1:bernd.*neo\.workspaces/);
    assert.ok(!warning.includes(root) && !warning.includes("Notes"));
    assert.deepEqual(await warningsOf(t, { vault, folders, neo: [{ workspaceKey: "anna", agentId: "anna", path: vault }] }), []);
    assert.deepEqual(await warningsOf(t, { vault, folders: { anna: desk, bernd: desk } }), []);
    assert.deepEqual(await warningsOf(t, { vault, folders, bridge: [entry("anna", vault), entry("bernd", desk)] }), []);
  });

  /** A main agent whose workspace is its vault, then a second agent, then the same vault chosen for both. */
  const share = (t, neo) => {
    const f = fixture(t, (state) => ({ agents: { entries: { main: { workspace: join(state, "desk") }, eva: {} } }, plugins: { entries: { [pluginId]: { enabled: true, config: {
      embedding: { provider: "local-transformers" }, ...(neo ? { neo: neo(join(state, "desk")) } : {}),
      obsidianBridge: { enabled: true, workspaces: [entry("main", join(state, "desk"))] },
    } } } } }));
    makeFolder(f.state, "desk");
    const settings = () => f.config().plugins.entries[pluginId].config;
    const identityOf = ({ obsidianBridge, neo: named }) => identity(build({ obsidian: obsidianBridge.workspaces, neo: named?.workspaces }).memory, "main", join(f.state, "desk"));
    return { f, settings, identityOf, choose: (path) => f.run([], { input: `\nreconfigure\n\n\n\n\n\nnew\n${path}\n${"\n".repeat(60)}` }) };
  };

  for (const [name, target] of [["the same folder for both", "desk"], ["another vault", "vault"]]) {
    installerTest(`the installer keeps its workspace id: ${name}`, (t) => {
      const { f, settings, identityOf, choose } = share(t);
      const before = identityOf(settings());
      assert.equal(before, "workspace:v1:main");
      const { status, output } = choose(join(f.state, target));
      assert.equal(status, 0, output);
      assert.deepEqual(settings().obsidianBridge.workspaces.map(({ agentId, path }) => [agentId, basename(path)]), [["main", target], ["eva", target]]);
      assert.deepEqual(settings().neo.workspaces, [{ workspaceKey: "main", agentId: "main", path: join(f.state, "desk") }]);
      assert.equal(identityOf(settings()), before);
      assert.match(output, /Workspace-ID 'main'[^]*neo\.workspaces/);
    });
  }

  installerTest("an existing assignment in neo.workspaces stays as it is", (t) => {
    const { f, settings, choose } = share(t, (path) => ({ enabled: true, workspaces: [{ workspaceKey: "main", path, label: "Zentrale" }] }));
    const { neo } = settings();
    const { status, output } = choose(join(f.state, "desk"));
    assert.equal(status, 0, output);
    assert.deepEqual(settings().neo.workspaces, neo.workspaces);
    assert.doesNotMatch(output, /Workspace-ID 'main'/);
  });
});

describe("N65-B-4 installer", () => {
  const twoAgents = { agents: { entries: { main: {}, eva: {} } } };

  installerTest("two agents and the default vault give a config the plugin starts with", (t) => {
    const f = fixture(t, twoAgents);
    const { status, output } = f.run(["--accept-defaults"]);
    assert.equal(status, 0, output);
    const { obsidianBridge, neo } = f.config().plugins.entries[pluginId].config;
    assert.deepEqual(obsidianBridge.workspaces.map(({ agentId, path }) => [agentId, basename(path)]), [["main", "PLUR1BUS"], ["eva", "PLUR1BUS"]]);
    assert.doesNotThrow(() => build({ obsidian: obsidianBridge.workspaces, neo: neo?.workspaces }));
  });

  installerTest("a contradiction in the existing config is named and nothing is written", (t) => {
    const f = fixture(t, (state) => ({ ...twoAgents, plugins: { entries: { [pluginId]: { enabled: true, config: {
      embedding: { provider: "local-transformers" },
      neo: { workspaces: [{ workspaceKey: "main", path: join(state, "both") }, { workspaceKey: "eva", path: join(state, "both") }] },
    } } } } }));
    const before = readFileSync(f.configPath, "utf8");
    const { status, output } = f.run(["--accept-defaults"]);
    assert.equal(status, 1, output);
    assert.match(output, /conflicting workspace path declaration: check obsidianBridge\.workspaces, neo\.workspaces and workspaceAliases/);
    assert.match(output, /würde das Plugin nicht starten, der Grund steht darüber\. openclaw\.json ist unverändert/);
    assert.equal(readFileSync(f.configPath, "utf8"), before);
  });

  installerTest("choosing a vault keeps the entries of everyone else, and refuses one that is already an unnamed workspace", (t) => {
    const f = fixture(t, (state) => ({ ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config: {
      embedding: { provider: "local-transformers" },
      obsidianBridge: { enabled: true, workspaces: [entry("main", join(state, "old")), entry("eva", join(state, "shared")), { workspaceId: "archive", path: join(state, "archive") }] },
    } } } } }));
    const workspaces = () => f.config().plugins.entries[pluginId].config.obsidianBridge.workspaces;
    // Feature profile, memory mode, active-memory, embedding, reminder model, reranker, merging, vault.
    const choose = (name) => f.run([], { input: `\nreconfigure\n\n\n\n\n\nnew\n${join(f.state, name)}\n${"\n".repeat(60)}` });
    const [, eva, archive] = workspaces();
    const chosen = choose("shared");
    assert.equal(chosen.status, 0, chosen.output);
    assert.deepEqual(workspaces(), [entry("main", join(f.state, "shared")), eva, archive]);
    const before = readFileSync(f.configPath, "utf8");
    const refused = choose("archive");
    assert.equal(refused.status, 1, refused.output);
    assert.match(refused.output, /conflicting workspace path declaration[^]*openclaw\.json ist unverändert/);
    assert.equal(readFileSync(f.configPath, "utf8"), before);
  });
});
