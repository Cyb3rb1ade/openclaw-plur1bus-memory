// N66-G-1/G-2: which vault a chat gets when its workspace id is not the one of the vault entry, and what the bridge writes while a workspace is switched off.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { MemoryDB } from "../index.js";
import { buildMemoryWorkspaceAliases, resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { buildNeoWorkspaceAliases } from "../lib/neo-arch.js";
import { createObsidianBridgeService, discoverObsidianWorkspaces } from "../lib/obsidian-bridge.js";
import { handleObsidianBridgeCommand, resolveCommandVaultPath } from "../lib/obsidian-control-room.js";
import { ownedVaultDigest, recordOwnedVaultConfirmation, serviceVaultPolicy } from "../lib/obsidian-vault-authority.js";
import { collectReviewTargets } from "../lib/obsidian/review-targets.js";
import { selectContextWorkspace } from "../lib/obsidian/safe-paths.js";
import { createWorkspacePolicyGuard, isSwitchedOff } from "../lib/workspace-policy-guard.js";
import { mirrorNotes, startPlugin } from "./helpers/bridge-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const entry = (id, path, agentId = "main") => ({ ...(id && { workspaceId: id }), ...(agentId && { agentId }), path });

/** Real folders below one root, `f.db` for the store. */
function folders(...names) {
  const root = realpathSync(makeTempDir("n66-"));
  return Object.fromEntries(["db", ...names].map((name) => {
    const path = join(root, name);
    mkdirSync(path);
    return [name, path];
  }));
}

describe("N66-G-1 the vault of a chat", () => {
  const f = folders("desk", "vault", "work", "eva");
  const one = [entry("main", f.vault)], two = [entry("notes", f.vault), entry("work", f.work)];
  const shared = [entry("main", f.vault), entry("eva", f.vault, "eva")];
  // [vault entries, the id neo.workspaces gives the agent's folder, chosen vault, `null` for the question which one]
  for (const [name, workspaces, id, expected] of [
    ["no entry", [], "", f.desk], ["no entry, own id", [], "hq", f.desk],
    ["one entry, folder id", one, "", f.vault], ["one entry, same id", one, "main", f.vault], ["one entry, other id", one, "hq", f.vault],
    ["one entry without id", [entry("", f.vault)], "hq", f.vault],
    ["one entry without agent", [entry("main", f.vault, "")], "hq", f.vault], ["one entry without agent, folder id", [entry("main", f.vault, "")], "", f.vault],
    ["one entry for another id and no agent", [entry("notes", f.vault, "")], "hq", f.desk],
    ["two entries, folder id", two, "", null], ["two entries, other id", two, "hq", null], ["two entries, id of the second", two, "work", f.work],
    ["two entries with one id", [entry("main", f.vault), entry("main", f.work)], "main", null],
    ["one vault entered twice", [entry("main", f.vault), entry("", f.vault)], "", f.vault],
    ["shared vault, folder id", shared, "", f.vault], ["shared vault, same id", shared, "main", f.vault], ["shared vault, other id", shared, "hq", f.vault],
    ["shared vault and a second one", [...shared, entry("work", f.work)], "", null],
    ["id of another agent's vault", [...one, entry("hq", f.eva, "eva")], "hq", null],
    ["id of another agent's vault, entry without id", [entry("", f.vault), entry("hq", f.eva, "eva")], "hq", null],
    ["only another agent has one", [entry("eva", f.eva, "eva")], "hq", f.desk],
    ["the folder is the vault", [entry("main", f.desk), entry("work", f.work)], "", f.desk],
  ]) for (const agentId of id ? ["main", undefined] : ["main"]) it(`${name}${agentId ? "" : ", neo entry without agent"}`, async () => {
    const cfg = { obsidianBridge: { workspaces }, neo: { workspaces: id ? [{ workspaceKey: id, ...(agentId && { agentId }), path: f.desk }] : [] } };
    let aliases;
    try {
      aliases = buildMemoryWorkspaceAliases(cfg, buildNeoWorkspaceAliases(cfg));
    } catch (error) {
      // An entry without agent named like the agent, and neo.workspaces with another id for it: refused at the start.
      assert.ok(!workspaces[0].agentId && agentId && /conflicting workspace alias/.test(error.message), error.message);
      return;
    }
    const chat = resolveMemoryRequestContext({ agentId: "main", workspaceDir: f.desk }, { workspaceAliases: aliases });
    const options = { agentId: "main", workspaceKey: chat.workspaceIdentity, workspaceDir: f.desk, commandCtx: { agentId: "main" } };
    assert.equal(resolveCommandVaultPath(cfg.obsidianBridge, options), expected ?? "");
    const selected = selectContextWorkspace(cfg.obsidianBridge, options);
    assert.equal(selected.source === "ambiguous", expected === null);
    // The service serves the entries of an agent, and expiry looks where the chat does.
    const served = discoverObsidianWorkspaces(cfg.obsidianBridge).filter((workspace) => workspace.agentId === "main").map(({ path }) => path);
    if (served.length) assert.ok(expected === null || served.includes(expected));
    const { targets, errors } = await collectReviewTargets({ workspaces }, discoverObsidianWorkspaces(cfg.obsidianBridge), {
      reviewAgentIds: () => ["main"], reviewWorkspaceIdentity: async ({ agentId: name }) => (name === "main" ? chat : null),
    });
    assert.equal(errors, 0);
    // Entries that carry the chat's id are partitions of their own, chosen or not.
    const declared = workspaces.filter((workspace) => workspace.agentId === "main" && `workspace:v1:${workspace.workspaceId}` === chat.workspaceIdentity).map(({ path }) => path);
    assert.deepEqual(targets.filter((target) => target.agentId === "main" && target.workspaceId === chat.workspaceIdentity).map(({ path }) => path),
      expected ? [expected] : declared);
  });

  it("a folder id of another folder, or an unknown id without a folder, chooses nothing", () => {
    for (const options of [{ workspaceKey: `workspace-dir:v1:${f.work}`, workspaceDir: f.desk }, { workspaceKey: "workspace:v1:hq" }]) {
      assert.equal(selectContextWorkspace({ workspaces: one }, { agentId: "main", ...options }).source, "ambiguous");
    }
  });

  it("three agents whose vault is their folder keep it, in chat, service and expiry", async () => {
    const own = folders("workspace", "workspace-bernhardine", "workspace-heisenberg");
    const paths = { main: own.workspace, bernhardine: own["workspace-bernhardine"], heisenberg: own["workspace-heisenberg"] };
    const workspaces = Object.entries(paths).map(([id, path]) => entry(id, path, id));
    for (const neo of [[], workspaces.map(({ workspaceId, agentId, path }) => ({ workspaceKey: workspaceId, agentId, path }))]) {
      const cfg = { obsidianBridge: { workspaces }, neo: { workspaces: neo } };
      const workspaceAliases = buildMemoryWorkspaceAliases(cfg, buildNeoWorkspaceAliases(cfg));
      const chat = (agentId) => resolveMemoryRequestContext({ agentId, workspaceDir: paths[agentId] }, { workspaceAliases });
      for (const [agentId, path] of Object.entries(paths)) {
        const { workspaceIdentity: workspaceKey } = chat(agentId);
        assert.equal(workspaceKey, `workspace:v1:${agentId}`);
        const { entry: chosen, vaultPath, source } = selectContextWorkspace(cfg.obsidianBridge, { agentId, workspaceKey, workspaceDir: path });
        assert.deepEqual([chosen.workspaceId, vaultPath, source], [agentId, path, "workspaces"]);
      }
      const { targets } = await collectReviewTargets({ workspaces }, discoverObsidianWorkspaces(cfg.obsidianBridge), {
        reviewAgentIds: () => Object.keys(paths), reviewWorkspaceIdentity: async ({ agentId }) => chat(agentId),
      });
      assert.deepEqual(targets.map(({ agentId, workspaceId, path }) => [agentId, workspaceId, path]),
        Object.entries(paths).map(([agentId, path]) => [agentId, `workspace:v1:${agentId}`, path]));
    }
  });

  it("chat, morning review and service meet in the only vault although the folder has its own id", async (t) => {
    const own = folders("desk", "vault");
    const { say, confirm, bridge } = await startPlugin(t, { baseDbPath: own.db, agents: ["main"], folderOf: () => own.desk, cards: [["main", "Karte von main"]],
      workspaces: [entry("main", own.vault)], neo: { workspaces: [{ workspaceKey: "hq", agentId: "main", path: own.desk }] } });
    await confirm("main");
    assert.equal((await bridge.rebuildDashboards()).memoryMirror.written, 1);
    writeFileSync(join(own.vault, "note.md"), "# Fakt\n\nDie Heizung im Keller ist neu.\n");
    assert.match(await say("main", "obsidian morning-review"), /quickapply rb-/);
    assert.equal(mirrorNotes(own.vault).length, 1);
    assert.deepEqual(readdirSync(own.desk), []);
  });

  it("the chat names the entries to choose from, and the described way chooses one", async (t) => {
    const own = folders("desk", "vault", "work");
    const options = { baseDbPath: own.db, agents: ["main"], folderOf: () => own.desk, workspaces: [entry("notes", own.vault), entry("work", own.work)] };
    const first = await startPlugin(t, options);
    for (const command of ["vault-confirm prepare", "morning-review", "doctor", "init workspaces", "dashboards build"]) {
      const text = await first.say("main", `obsidian ${command}`);
      assert.match(text, /Infrage kommen: notes, work\. .*neo\.workspaces.*workspaceKey.*agentId = main/, command);
      assert.ok(!text.includes(own.vault) && !text.includes(own.desk));
    }
    assert.doesNotMatch(await first.say("main", "obsidian help"), /Infrage/);
    await first.stop();
    assert.deepEqual(readdirSync(own.desk), []);
    const second = await startPlugin(t, { ...options, neo: { workspaces: [{ workspaceKey: "work", agentId: "main", path: own.desk }] } });
    assert.equal(JSON.parse(await second.say("main", "obsidian vault-confirm prepare")).vaultPath, own.work);
  });

  it("names entries without an id of their own by their place", async () => {
    for (const [ids, names] of [[["", ""], "workspaces[0], workspaces[1]"], [["a", "a"], "a workspaces[0], a workspaces[1]"], [["a", ""], "a, workspaces[1]"]]) {
      const reply = await handleObsidianBridgeCommand(["doctor"], { config: { workspaces: [entry(ids[0], f.vault), entry(ids[1], f.work)] }, workspaceDir: f.desk,
        commandCtx: { agentId: "main", senderId: "42", channel: "telegram", chatKind: "direct" } });
      assert.ok(reply.text.includes(`Infrage kommen: ${names}. `), reply.text);
    }
  });

  it("vault-confirm prepare shows the folder only to the owner in the direct chat", async (t) => {
    const own = folders("desk", "vault");
    const { say } = await startPlugin(t, { baseDbPath: own.db, agents: ["main"], folderOf: () => own.desk, workspaces: [entry("main", own.vault)] });
    const prepare = async (extra) => JSON.parse(await say("main", "obsidian vault-confirm prepare", "plur1bus", extra));
    const direct = await prepare({});
    assert.deepEqual([direct.ok, direct.vaultPath, direct.vaultDigest], [true, own.vault, ownedVaultDigest(own.vault)]);
    const group = await say("main", "obsidian vault-confirm prepare", "plur1bus",
      { from: "telegram:group:-100", to: "telegram:-100", sessionKey: "agent:main:telegram:group:-100", isGroup: true, chatType: "group" });
    assert.ok(!group.includes(own.vault), group);
  });
});

describe("N66-G-2 a switched-off workspace", () => {
  const addCard = async (db, agentId, text) => {
    const store = new MemoryDB(join(db, agentId), 384);
    await store.init();
    await store.store({ id: randomUUID(), type: "memory", vector: Array.from({ length: 384 }, (_, i) => Number(!i)), text, summary: text, category: "fact", importance: 0.5,
      createdAt: 1_700_000_000_000, scope: "agent-private", agentId, storedBy: agentId, status: "active" });
    await store.shutdown();
  };
  const byAgent = ({ memoryMirror }) => memoryMirror.byWorkspace.map(({ agentId, written, reason }) => [agentId, reason ?? written]);

  for (const place of ["a vault of its own", "the folder as vault", "a shared vault"]) it(`no writes and no note sync for it: ${place}`, async (t) => {
    const own = folders("main", "eva", "vault", "other");
    const vaults = { "a vault of its own": [own.vault, own.other], "the folder as vault": [own.main, own.eva], "a shared vault": [own.vault, own.vault] }[place];
    const warnings = [];
    const { say, confirm, bridge } = await startPlugin(t, { baseDbPath: own.db, agents: ["main", "eva"], folderOf: (id) => own[id], cards: [["main", "Karte alt"], ["eva", "Karte alt"]],
      workspaces: [entry("main", vaults[0]), entry("eva", vaults[1], "eva")], logger: { warn: (text) => warnings.push(text) } });
    for (const id of ["main", "eva"]) await confirm(id);
    assert.deepEqual(byAgent(await bridge.rebuildDashboards()), [["main", 1], ["eva", 1]]);
    assert.equal(JSON.parse(await say("main", "workspace disable 0")).policy.enabled, false);
    for (const id of ["main", "eva"]) await addCard(own.db, id, "Karte neu");
    writeFileSync(join(vaults[0], "note.md"), "# Fakt\n\nDie Heizung im Keller ist neu.\n");
    writeFileSync(join(vaults[1], "note.md"), "# Fakt\n\nDie Heizung im Keller ist neu.\n");
    warnings.length = 0;
    for (let i = 0; i < 6; i++) await bridge.rebuildDashboards();
    assert.deepEqual(byAgent(await bridge.rebuildDashboards()), [["main", "workspace_disabled"], ["eva", 0]]);
    const notes = mirrorNotes(vaults[0]);
    assert.deepEqual(notes.filter((text) => text.includes("Karte neu")).map((text) => /^agent_id: "?(\w+)/m.exec(text)[1]), place === "a shared vault" ? ["eva"] : []);
    const sync = await bridge.syncOnce();
    assert.deepEqual(sync.map(({ workspace, reason }) => [workspace.agentId, reason]), [["main", "workspace_disabled"], ["eva", undefined]]);
    assert.ok(sync[1].actions.length);
    assert.deepEqual(warnings.filter((text) => /obsidian-bridge/.test(text)), []);
    assert.equal(JSON.parse(await say("main", "workspace enable 1")).policy.enabled, true);
    assert.deepEqual(byAgent(await bridge.rebuildDashboards()), [["main", 1], ["eva", 0]]);
  });

  /** The bridge alone, with a switch the test turns. */
  const bridgeWith = (options = {}) => {
    const own = folders("vault");
    const workspace = entry("main", own.vault), calls = { off: false, logs: [] };
    recordOwnedVaultConfirmation({ baseDbPath: own.db, memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:main" }, vaultPath: own.vault,
      confirmationValidated: true, confirmationNonce: randomUUID() });
    const config = { enabled: true, watch: false, dryRun: false, mode: "apply", allowWrite: true, workspaces: [workspace] };
    const log = (text) => calls.logs.push(text);
    const service = createObsidianBridgeService(config, { baseDbPath: own.db, logger: { info: log, warn: log, error: log, debug: () => {} },
      mutationPolicyForWorkspace: (target, extra) => serviceVaultPolicy(target, { ...extra, baseDbPath: own.db, bridge: config }),
      isWorkspaceOff: () => calls.off, loadLanceDbRecords: () => [], ...options });
    return { own, calls, service };
  };

  it("ends a running build at the next step", async () => {
    const { own, calls, service } = bridgeWith({ loadLanceDbRecords: async () => {
      calls.off = true;
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      return [{ id: randomUUID(), type: "memory", text: "Karte", summary: "Karte", category: "fact", agentId: "main", scope: "agent-private", status: "active", createdAt: 1 }];
    } });
    await service.rebuildDashboards();
    assert.equal(existsSync(join(own.vault, "plur1bus")), false);
    calls.off = false;
    await service.rebuildDashboards();
    assert.equal(existsSync(join(own.vault, "plur1bus")), false, "switched off again by the loader");
  });

  it("ends a running note sync at the next file, without a failure or a resumed line", async () => {
    let asked;
    const { calls, service } = bridgeWith({ syncWorkspace: async (_, { shouldContinue }) => {
      asked = [shouldContinue()];
      calls.off = true;
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      asked.push(shouldContinue());
      return { actions: [] };
    } });
    await service.syncOnce();
    assert.deepEqual(asked, [true, false]);
    assert.deepEqual(calls.logs, []);
  });

  it("keeps archiving mirrors of removed memories", async (t) => {
    const own = folders("desk", "vault");
    const { say, confirm, bridge } = await startPlugin(t, { baseDbPath: own.db, agents: ["main"], folderOf: () => own.desk, cards: [["main", "Karte weg"]], workspaces: [entry("main", own.vault)] });
    await confirm("main");
    await bridge.rebuildDashboards();
    const [note] = mirrorNotes(own.vault);
    const id = /^memory_id: "?([0-9a-f-]{36})/m.exec(note)[1];
    const store = new MemoryDB(join(own.db, "main"), 384);
    await store.init();
    await say("main", "workspace disable 0");
    await store.delete(id);
    await store.shutdown();
    await bridge.archiveRemovedMirrors();
    assert.deepEqual(mirrorNotes(own.vault), []);
  });

  it("neither a missing id nor a running re-embedding counts as switched off", () => {
    const decide = (enabled, active = false) => createWorkspacePolicyGuard({ store: { get: () => ({ enabled }), set() {} }, maintenanceGate: { status: () => ({ active }) } }).automatic;
    const ctx = { agentId: "main", workspaceIdentity: "workspace:v1:main" };
    assert.equal(isSwitchedOff(decide(false)(ctx)), true);
    assert.equal(isSwitchedOff(decide(true)(ctx)), false);
    assert.equal(isSwitchedOff(decide(false, true)(ctx)), false);
    assert.equal(isSwitchedOff(decide(false)({ agentId: "main" })), false);
  });
});
