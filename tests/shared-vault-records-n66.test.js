// N66-B: a vault of several agents. What one of them gets to read in the chat, and which files belong to whom.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createNeoStore } from "../lib/neo-arch.js";
import { initWorkspace } from "../lib/obsidian-bridge.js";
import { handleObsidianBridgeCommand } from "../lib/obsidian-control-room.js";
import { buildManagedBlock } from "../lib/obsidian/managed-blocks.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { withholdForeignRecords } from "../lib/obsidian/record-index.js";
import { startPlugin } from "./helpers/bridge-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DAY = 86_400_000;
const makeFolder = (...parts) => {
  const path = join(...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
const policyOf = (agentId, baseDbPath) => parseObsidianCommandPlan(["dashboards", "build"], {
  memoryCtx: { agentId, workspaceIdentity: `workspace:v1:${agentId}` }, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true, actionConfirmed: true,
}).mutationPolicy;

/** The running plugin with a confirmed vault for every agent, or for those in `users`. */
async function setup(t, options = {}) {
  const root = makeTempDir("shared-records-");
  const [baseDbPath, vault] = [makeFolder(root, "db"), makeFolder(root, "Notes")];
  const agents = options.agents ?? ["main", "eva"];
  const folders = Object.fromEntries(agents.map((id) => [id, makeFolder(root, `ws-${id}`)]));
  const plugin = await startPlugin(t, { baseDbPath, vault, agents, folderOf: async (id) => folders[id], ...options });
  for (const id of options.users ?? agents) await plugin.confirm(id);
  const remember = (agentId, id, statement, extra = {}) => createNeoStore(join(baseDbPath, "_neo"), `ws-${agentId}`).appendCandidates([{
    id, agentId, category: "fact", statement, status: "active", confidence: 0.9, salience: 0.9, workspaceKey: `ws-${agentId}`,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    visibility: { scope: "agent_private", agentId }, origin: { kind: "user_claim", role: "user", trustLevel: "user_asserted" }, ...extra,
  }]);
  return { ...plugin, vault, reviewRoot: join(vault, "plur1bus"), remember, obsidian: (agentId, command, extra) => plugin.say(agentId, `obsidian ${command}`, "plur1bus", extra) };
}

describe("N66-B-1 records of the other agent in a chat reply", () => {
  it("no command names or quotes them, and the notes stay complete", async (t) => {
    const { obsidian, say, remember, reviewRoot } = await setup(t);
    const old = new Date(Date.now() - 90 * DAY).toISOString();
    remember("main", "geheim-gehalt-a", "GEHEIM das Gehalt betraegt 4711 Euro im Monat");
    remember("main", "geheim-gehalt-b", "GEHEIM das Gehalt betraegt 4711 Euro im Monat");
    remember("main", "geheim-alt", "GEHEIM siehe [[GeheimeNotiz]] dort", { status: "pending", createdAt: old, updatedAt: old });
    remember("eva", "blumen", "Evas Blumen stehen im Garten");
    for (const command of ["records rebuild", "maintenance deep", "conflicts build"]) await obsidian("main", command);
    // Shared in the workspace of the other agent, which is not this one.
    writeFileSync(join(makeFolder(reviewRoot, "records/sources"), "geheim-runde.md"),
      `---\nplur1bus_type: source\nplur1bus_id: geheim-runde\nstatus: active\nscope: workspace_shared\nagentId: main\nsummary: GEHEIM in der Runde\ncreatedAt: ${old}\n---\nText\n`);
    // Hand-written and damaged files are listed by name as well.
    writeFileSync(join(makeFolder(reviewRoot, "records/projects"), "projekt-geheim.md"),
      `---\nplur1bus_type: project\nplur1bus_id: projekt-geheim\nstatus: pending\nscope: agent_private\nagentId: main\ncreatedAt: ${old}\n---\n# GEHEIM\n\n[[Geheimziel]]\n`);
    for (const id of ["geheim-aktiv", "geheim-ersetzt"]) {
      writeFileSync(join(makeFolder(reviewRoot, "records/decisions"), `${id}.md`),
        `---\nplur1bus_type: decision\nplur1bus_id: ${id}\nstatus: ${id === "geheim-aktiv" ? "active" : "superseded"}\nscope: agent_private\nagentId: main\ntarget: GEHEIM Urlaub\n---\nText\n`);
    }
    writeFileSync(join(reviewRoot, "records/tasks/kaputt-geheim.md"),
      `---\nplur1bus_type: task\nplur1bus_id: kaputt-geheim\nagentId: main\n---\n<!-- plur1bus:managed:start id="record-kaputt-geheim" version="1" hash="sha256:${"0".repeat(64)}" -->\nGEHEIM\n<!-- plur1bus:managed:end -->\n`);

    const replies = {};
    for (const command of ["records rebuild", "links suggest", "duplicates scan", "semantic-conflicts build", "conflicts build", "conflicts",
      "maintenance deep", "impact analyze all", "provenance build", "weekly build", "weekly review", "project-hub gehalt --refresh", "project-hub gehalt",
      "dashboards build", "tasks build", "doctor", "evening-review", "morning-review", "adversarial deep", "rotate"]) replies[command] = await obsidian("eva", command);
    for (const command of ["review show", "review explain", "review backlog"]) replies[command] = await say("eva", command);
    for (const [command, reply] of Object.entries(replies)) assert.doesNotMatch(reply, /geheim/i, command);

    const links = JSON.parse(replies["links suggest"]);
    assert.deepEqual(links.suggestions.map(({ target }) => target), ["blumen"]);
    assert.equal(links.withheld, 4);
    assert.match(readFileSync(join(reviewRoot, "link-suggestions.md"), "utf8"), /GEHEIM das Gehalt/);
    for (const command of ["semantic-conflicts build", "duplicates scan"]) {
      const { proposals, count, withheld } = JSON.parse(replies[command]);
      assert.ok(count > 0, command);
      assert.deepEqual([proposals.length, withheld], [0, count], command);
    }
    assert.equal(JSON.parse(await obsidian("eva", "impact analyze geheim-gehalt-a")).withheld, 1);

    // Its owner still gets everything of its own.
    assert.match(await obsidian("main", "links suggest"), /GEHEIM das Gehalt/);
    assert.match(await obsidian("main", "duplicates scan"), /geheim-gehalt-a/);
  });

  it("a vault with one agent answers as before", async (t) => {
    const { obsidian, remember, reviewRoot } = await setup(t, { agents: ["main"] });
    remember("main", "gehalt", "Das Gehalt betraegt 4711 Euro");
    await obsidian("main", "records rebuild");
    writeFileSync(join(makeFolder(reviewRoot, "records/decisions"), "ohne-agent.md"), "---\nplur1bus_type: decision\nplur1bus_id: ohne-agent\nsummary: Von Hand\n---\nText\n");
    const reply = JSON.parse(await obsidian("main", "links suggest"));
    assert.deepEqual(reply.suggestions.map(({ target }) => target).sort(), ["gehalt", "ohne-agent"]);
    assert.equal("withheld" in reply, false);
  });

  it("a record without an agent is for the owner in the direct chat, a live one for whoever may read it", () => {
    const vault = makeTempDir("record-view-");
    const put = (id, agent) => writeFileSync(join(makeFolder(vault, "plur1bus/records/memory-candidates"), `${id}.md`),
      `---\nplur1bus_type: memory_candidate\nplur1bus_id: ${id}\n${agent ? `agentId: ${agent}\n` : ""}---\nText\n`);
    const long = "a".repeat(90);
    const file = (id) => `records/memory-candidates/${id}.md`;
    const result = { count: 5, impacts: ["mine", "nobody", "shared", "foreign", long].map((id) => ({ type: "impact_analysis", id: `impact-${id}`, target: id, sourceRefs: [file(id)] })),
      failedPaths: ["records/impact-analysis/impact-foreign.md", "records/impact-analysis/impact-mine.md", `records/notes/${file("foreign").slice(0, -3)}`] };
    const view = (options) => withholdForeignRecords({ vaultPath: vault }, result, { agentId: "eva", records: [{ type: "memory_candidate", id: "shared", agentId: "main" }], ...options });
    const ids = ({ impacts }) => impacts.map(({ target }) => target);
    put("mine", "eva");
    put("nobody");
    assert.equal(view(), result, "nobody else writes here");
    put("shared", "main");
    put("foreign", "main");
    put(long, "main");
    assert.deepEqual(ids(view()), ["mine", "shared"]);
    assert.deepEqual(ids(view({ ownerDirect: () => true })), ["mine", "nobody", "shared"]);
    assert.deepEqual(view().failedPaths, ["records/impact-analysis/impact-mine.md"]);
    assert.equal(view().withheld, 5);
    // A name both have used says nothing about the other agent.
    assert.deepEqual(ids(view({ agentId: "main" })), ["shared", "foreign", long]);
  });

  // The file decides, not the id: ids of hand-written records are ordinary words.
  const putRecord = (reviewRoot, collection, id, agentId, summary) => writeFileSync(join(makeFolder(reviewRoot, "records", collection), `${id}.md`),
    `---\nplur1bus_type: ${collection.slice(0, -1)}\nplur1bus_id: ${id}\nstatus: active\nscope: agent_private\nagentId: ${agentId}\nsummary: ${summary}\n---\nText\n`);

  it("a text of the other agent stays hidden when both use the same id", async (t) => {
    const { obsidian, reviewRoot } = await setup(t);
    putRecord(reviewRoot, "sources", "urlaub", "main", "GEHEIM von main");
    putRecord(reviewRoot, "projects", "urlaub", "eva", "Evas Projekt");
    putRecord(reviewRoot, "projects", "garten", "eva", "Evas Garten");
    const { suggestions, withheld } = JSON.parse(await obsidian("eva", "links suggest"));
    assert.deepEqual([suggestions.map(({ text }) => text), withheld], [["Evas Garten"], 1]);
    assert.doesNotMatch(await obsidian("eva", "provenance build"), /prov-urlaub/);
  });

  it("own entries stay when a foreign id is the end of theirs or the name of the agent", async (t) => {
    const { obsidian, reviewRoot } = await setup(t);
    putRecord(reviewRoot, "projects", "projekt-garten", "eva", "Evas Garten");
    putRecord(reviewRoot, "projects", "garten", "main", "Garten von main");
    putRecord(reviewRoot, "agents", "eva", "main", "Karte von main");
    for (const [command, list] of [["links suggest", "suggestions"], ["provenance build", "records"], ["impact analyze all", "impacts"], ["maintenance deep", "findings"]]) {
      const reply = JSON.parse(await obsidian("eva", command));
      if (!reply[list]) continue; // too long, only numbers
      assert.ok(reply[list].length > 0, command);
      assert.ok(reply[list].every((entry) => /projekt-garten/.test(JSON.stringify(entry))), command);
      assert.ok(reply.withheld > 0, command);
    }
    assert.equal(JSON.parse(await obsidian("eva", "provenance build")).records.length, 1);
  });
});

/** 7.29.7 takes over only what nobody edited. */
const edited = (block) => block.replace("Text", "Text!");

describe("N66-B-1 derived records of 7.29.3, which all name main as their agent", () => {
  /** What an analysis of 7.29.3 left behind, edited since, so it is not taken over. It named no files for a memory without a note. */
  const legacy = (vault, id, sourceRefs = []) => writeFileSync(join(makeFolder(vault, "plur1bus/records/impact-analysis"), `${id}.md`),
    `---\nplur1bus_type: impact_analysis\nplur1bus_id: ${id}\nstatus: proposal_only\nagentId: main\n${sourceRefs.length ? `sourceRefs:\n${sourceRefs.map((ref) => `  - ${ref}\n`).join("")}` : ""}---\n${edited(buildManagedBlock({ id: `record-${id}`, body: "Text" }))}\n`);
  const names = (reply) => JSON.parse(reply).warnings.flatMap(({ files }) => files ?? []).filter((path) => path.startsWith("records/impact-analysis/")).sort();
  const path = (id) => `records/impact-analysis/${id}.md`;

  async function twoVaults(t, { folder, workspaces } = {}) {
    const root = makeTempDir("own-vault-");
    const vault = makeFolder(root, "Eva");
    const plugin = await setup(t, {
      vault, users: ["eva"],
      folderOf: async (id) => id === "main" && folder ? folder(vault) : makeFolder(root, `ws-${id}`),
      workspaces: workspaces?.(vault, makeFolder(root, "Main")) ?? [{ workspaceId: "main", agentId: "main", path: makeFolder(root, "Main") }, { workspaceId: "eva", agentId: "eva", path: vault }],
    });
    return { ...plugin, vault };
  }

  it("belong to the agent whose own vault it is", async (t) => {
    const { obsidian, remember, vault } = await twoVaults(t);
    remember("eva", "neo-1", "Evas Blumen");
    remember("eva", "neo-2", "Evas Garten");
    for (const id of ["neo-1", "neo-2", "neo-weg"]) legacy(vault, `impact-${id}`);
    assert.deepEqual(names(await obsidian("eva", "doctor")), ["impact-neo-1", "impact-neo-2", "impact-neo-weg"].map(path));
    const reply = JSON.parse(await obsidian("eva", "impact analyze all"));
    assert.deepEqual([reply.failedPaths.sort(), reply.withheld], [["impact-neo-1", "impact-neo-2"].map(path), undefined]);
  });

  for (const [case_, options] of [
    ["the folder of another agent", { folder: (vault) => vault, workspaces: (vault) => [{ workspaceId: "eva", agentId: "eva", path: vault }] }],
    ["an unknown folder of another agent", { folder: () => undefined }],
    ["an entry that names no agent", { workspaces: (vault, other) => [{ workspaceId: "main", agentId: "main", path: other }, { workspaceId: "eva", path: vault }] }],
  ]) {
    it(`are not named with ${case_}, because the vault may be shared`, async (t) => {
      const { obsidian, vault } = await twoVaults(t, options);
      legacy(vault, "impact-geheim");
      const reply = await obsidian("eva", "doctor");
      assert.doesNotMatch(reply, /geheim/);
      assert.ok(JSON.parse(reply).withheld > 0);
    });
  }

  it("belong to the agent of their source in a shared vault", async (t) => {
    const { obsidian, remember, reviewRoot, vault } = await setup(t);
    for (const [agent, id] of [["main", "neo-main"], ["eva", "neo-eva"]]) {
      remember(agent, id, `Text von ${agent}`);
      await obsidian(agent, "records rebuild");
      legacy(vault, `impact-${id}`, [`records/memory-candidates/${id}.md`]);
    }
    assert.ok(existsSync(join(reviewRoot, "records/memory-candidates/neo-eva.md")));
    for (const agent of ["main", "eva"]) {
      assert.deepEqual(names(await obsidian(agent, "doctor")), [path(`impact-neo-${agent}`)], agent);
      assert.deepEqual(JSON.parse(await obsidian(agent, "impact analyze all")).failedPaths, [path(`impact-neo-${agent}`)], agent);
    }
  });
});

describe("N66-B-N1 statements of users from 7.29.3, which all name main as their agent", () => {
  /** A file of `records rebuild` in 7.29.3. It knew the agent of an answer, but not of what the user had said. */
  const statement = (vault, id, text, { agent = "main", trust = "user_asserted", collection = "memory-candidates", createdAt = "2026-12-20T10:00:00.000Z", unedited = false } = {}) => writeFileSync(join(makeFolder(vault, "plur1bus/records", collection), `${id}.md`),
    `---\nagentId: ${agent}\nauthoritative: false\ncreatedAt: ${createdAt}\nplur1bus_id: ${id}\nplur1bus_type: ${collection.slice(0, -1).replace("-", "_")}\nscope: dashboard_only\nstatus: active\nstoredBy: \ntrustLevel: ${trust}\n---\n`
    + `${buildManagedBlock({ id: `record-${id}`, version: "4.2.18", attrs: { type: "memory_candidate" }, body: `# ${text}\n\n> Generated PLUR1BUS dashboard record. This mirror is not authoritative memory.\n\n## Summary\n\n${text}\n\n## Evidence\n\n- No evidence attached.\n\n## Proposal Status\n\n- Status: active\n` }).replace("No evidence", unedited ? "No evidence" : "No own evidence")}\n`);
  const finding = (vault, collection, id, sourceRefs = []) => writeFileSync(join(makeFolder(vault, "plur1bus/records", collection), `${id}.md`),
    `---\nplur1bus_type: ${collection === "tasks" ? "task" : collection.replace("-", "_")}\nplur1bus_id: ${id}\nstatus: pending\nagentId: main\nsourceRefs:\n${sourceRefs.map((ref) => `  - ${ref}\n`).join("")}---\n${edited(buildManagedBlock({ id: `record-${id}`, body: "Text" }))}\n`);
  const file = (id) => `records/memory-candidates/${id}.md`;
  const named = (reply) => JSON.parse(reply).warnings.flatMap(({ files }) => files ?? []).filter((path) => path.startsWith("records/")).sort();
  /** What each command shows of the records, and how many it left out. */
  async function views(obsidian, agent) {
    const out = {};
    for (const [command, list, key] of [["links suggest", "suggestions", "target"], ["provenance build", "records", "id"], ["impact analyze all", "impacts", "target"]]) {
      const reply = JSON.parse(await obsidian(agent, command));
      out[command] = [reply[list].map((entry) => entry[key].replace(/^prov-/, "")).sort(), reply.withheld];
    }
    return out;
  }
  const all = (ids, withheld) => Object.fromEntries(["links suggest", "provenance build", "impact analyze all"].map((command) => [command, [ids, withheld]]));

  /** A vault that the config gives to one agent alone. */
  async function ownVaultOf(t, agent) {
    const root = makeTempDir("own-statements-");
    const vault = makeFolder(root, "Own");
    const plugin = await setup(t, { vault, users: [agent], workspaces: ["main", "eva"].map((id) => ({ workspaceId: id, agentId: id, path: id === agent ? vault : makeFolder(root, "Other") })) });
    return { ...plugin, vault };
  }
  /** Written by up to 7.0: without an agent, whoever reflected. */
  const oldReflection = { trust: "unknown", createdAt: "2026-07-01T10:00:00.000Z" };
  const CARD = "0f8fad5b-d9cb-469f-a165-70867728950e";

  it("belong to the agent whose own vault it is, with what was made from them", async (t) => {
    const { obsidian, vault } = await ownVaultOf(t, "eva");
    statement(vault, "neo-1", "Evas Blumen");
    statement(vault, "neo-2", "Antwort an Eva", { agent: "eva", trust: "assistant_asserted" });
    finding(vault, "impact-analysis", "impact-alt", [file("neo-1")]);
    assert.deepEqual(await views(obsidian, "eva"), all(["neo-1", "neo-2"]));
    const files = named(await obsidian("eva", "doctor"));
    for (const path of [file("neo-1"), file("neo-2"), "records/impact-analysis/impact-alt.md"]) assert.ok(files.includes(path), path);
    // The card of an old reflection names main by default as well. It proves nothing about the vault and is Eva's too.
    statement(vault, "neo-3", "Fehlende Fakten zu Blumen?", oldReflection);
    statement(vault, CARD, "Ich sollte nachfragen", { ...oldReflection, collection: "sources" });
    const links = JSON.parse(await obsidian("eva", "links suggest"));
    assert.deepEqual([links.suggestions.map(({ target }) => target).sort(), links.withheld], [[CARD, "neo-1", "neo-2", "neo-3"], undefined]);
  });

  it("7.29.7 are taken over in a shared vault only by the agent whose statement it is", async (t) => {
    const { obsidian, remember, vault } = await setup(t);
    const read = (id) => readFileSync(join(vault, "plur1bus", file(id)), "utf8");
    for (const agent of ["main", "eva"]) {
      statement(vault, `neo-${agent}`, `Aussage an ${agent}`, { unedited: true });
      remember(agent, `neo-${agent}`, `Aussage an ${agent}`);
    }
    const before = read("neo-eva");
    for (const command of ["records rebuild", "links suggest", "provenance build", "impact analyze all"]) await obsidian("main", command);
    assert.equal(read("neo-eva"), before, "main leaves Eva's file alone");
    assert.match(read("neo-main"), /^target:/m);
    assert.doesNotMatch(await obsidian("main", "links suggest"), /neo-eva/);
    await obsidian("eva", "records rebuild");
    assert.match(read("neo-eva"), /^agentId: eva$/m);
    assert.match(read("neo-main"), /^agentId: main$/m);
  });

  it("the card of an old reflection belongs to nobody in a shared vault, the one of a reaction to the agent it names", async (t) => {
    const { obsidian, vault } = await setup(t);
    statement(vault, CARD, "Ich sollte nachfragen", { ...oldReflection, collection: "sources" });
    statement(vault, "behavior_0123456789abcdef", "Merk dir das", { ...oldReflection, collection: "sources" });
    for (const [agent, own] of [["main", ["behavior_0123456789abcdef"]], ["eva", []]]) {
      const links = JSON.parse(await obsidian(agent, "links suggest"));
      assert.deepEqual([links.suggestions.map(({ target }) => target), links.withheld], [own, 2 - own.length], agent);
    }
  });

  it("the card of a reaction shows that both agents had the vault, even an old one", async (t) => {
    const { obsidian, vault } = await ownVaultOf(t, "eva");
    statement(vault, "neo-1", "GEHEIM an wen auch immer");
    statement(vault, "behavior_0123456789abcdef", "GEHEIM Merk dir das", { ...oldReflection, collection: "sources" });
    assert.doesNotMatch(await obsidian("eva", "links suggest"), /GEHEIM/);
  });

  // N66-B-N2.1: the config says whose vault it is today, not who wrote the old files.
  for (const [agent, other] of [["eva", "main"], ["main", "eva"]]) {
    for (const [case_, prove] of [
      ["an answer", (vault) => statement(vault, "neo-other", "GEHEIM Antwort", { agent: other, trust: "assistant_asserted" })],
      ["a behavior card", (vault) => statement(vault, "neo-other", "GEHEIM Karte", { agent: other, trust: "unknown", collection: "sources" })],
      ["a file written by hand", (vault) => writeFileSync(join(makeFolder(vault, "plur1bus/records/projects"), "neo-other.md"), `---\nplur1bus_type: project\nplur1bus_id: neo-other\nagentId: ${other}\nsummary: GEHEIM\n---\nText\n`)],
    ]) {
      it(`stay hidden from ${agent} in its own vault when ${case_} of ${other} shows that both had it`, async (t) => {
        const { obsidian, remember, vault } = await ownVaultOf(t, agent);
        statement(vault, "neo-1", "GEHEIM an wen auch immer");
        statement(vault, "neo-2", "Eigene Antwort", { agent, trust: "assistant_asserted" });
        finding(vault, "impact-analysis", "impact-alt", [file("neo-1")]);
        finding(vault, "impact-analysis", "impact-ohne-quelle");
        prove(vault);
        assert.deepEqual(await views(obsidian, agent), all(["neo-2"], 2));
        assert.doesNotMatch(await obsidian(agent, "doctor"), /neo-1|neo-other|impact-alt|impact-ohne-quelle/);
        // The store still tells whose a statement is.
        remember(agent, "neo-1", "Eigene Aussage");
        assert.deepEqual(await views(obsidian, agent), all(["neo-1", "neo-2"], 1));
      });
    }
  }

  it("reflections name their agent since 7.28.0, and older ones nobody", async (t) => {
    const { obsidian, vault } = await setup(t);
    for (const agent of ["main", "eva"]) statement(vault, `gedanke-${agent}`, "Ich sollte nachfragen wenn ich nichts finde", { agent, trust: "unknown" });
    statement(vault, "gedanke-alt", "GEHEIM Fehlende Fakten zu Evas Termin?", oldReflection);
    for (const agent of ["main", "eva"]) assert.deepEqual(await views(obsidian, agent), all([`gedanke-${agent}`], 2), agent);
  });

  it("an own vault with nothing but them hides nothing, not even a record without an agent", () => {
    const vault = makeTempDir("own-statements-");
    statement(vault, "neo-1", "Evas Blumen");
    writeFileSync(join(vault, "plur1bus", file("ohne-agent")), "---\nplur1bus_type: memory_candidate\nplur1bus_id: ohne-agent\nsummary: Von Hand\n---\nText\n");
    const result = { records: ["neo-1", "ohne-agent"].map((id) => ({ id, sourceRefs: [file(id)] })) };
    const view = (ownVault) => withholdForeignRecords({ vaultPath: vault }, result, { agentId: "eva", ownVault });
    assert.equal(view(true), result);
    assert.equal(view(false).withheld, 2);
    // Without that proof the vault counts as shared, for main as well.
    assert.equal(withholdForeignRecords({ vaultPath: vault }, result, { agentId: "main" }).withheld, 2);
    assert.equal(withholdForeignRecords({ vaultPath: vault }, result, { agentId: "main", ownVault: true }), result);
  });

  it("stay hidden from main in a shared vault, except its own answers and what its store hands out", async (t) => {
    const { obsidian, remember, vault } = await setup(t);
    statement(vault, "neo-eva", "GEHEIM Evas Aussage");
    // Nothing in the vault names the other agent.
    let links = await obsidian("main", "links suggest");
    assert.doesNotMatch(links, /geheim/i);
    assert.equal(JSON.parse(links).withheld, 1);

    statement(vault, "neo-main", "Aussage an main");
    statement(vault, "antwort", "Antwort von main", { trust: "assistant_asserted" });
    finding(vault, "impact-analysis", "impact-alt", [file("neo-eva")]);
    finding(vault, "tasks", "missing-status-neo-eva");
    assert.deepEqual(await views(obsidian, "main"), all(["antwort"], 2));
    assert.doesNotMatch(await obsidian("main", "doctor"), /neo-eva|neo-main|impact-alt/);

    remember("main", "neo-main", "Aussage an main");
    remember("eva", "neo-eva", "GEHEIM Evas Aussage");
    assert.deepEqual(await views(obsidian, "main"), all(["antwort", "neo-main"], 1));
    // The doctor names to each agent what it can clear away.
    assert.deepEqual(named(await obsidian("main", "doctor")).filter((path) => path.startsWith("records/memory-candidates/")), [file("antwort"), file("neo-main")]);
    assert.deepEqual(named(await obsidian("eva", "doctor")).filter((path) => path.startsWith("records/memory-candidates/")), [file("neo-eva")]);
    // A new provenance record copies the agent of the old file.
    const copy = join(vault, "plur1bus/records/provenance/prov-neo-eva.md");
    const text = readFileSync(copy, "utf8");
    assert.match(text, /^agentId: main$/m);
    writeFileSync(copy, text.replace("Provenance mirror", "Changed"));
    assert.doesNotMatch(await obsidian("main", "doctor"), /neo-eva/);
    assert.match(await obsidian("eva", "doctor"), /records\/provenance\/prov-neo-eva\.md/);
    // Once the old file is moved away, the next export names the agent.
    renameSync(join(vault, "plur1bus", file("neo-eva")), join(vault, "alt.md"));
    await obsidian("eva", "records rebuild");
    assert.match(readFileSync(join(vault, "plur1bus", file("neo-eva")), "utf8"), /^agentId: eva$/m);
  });

  it("a file of this version names its agent itself", async (t) => {
    const { obsidian, remember, vault } = await setup(t);
    remember("main", "neu", "Aussage an main");
    await obsidian("main", "records rebuild");
    // Later the store no longer hands it out.
    const view = (agentId) => withholdForeignRecords({ vaultPath: vault }, { records: [{ sourceRefs: [file("neu")] }] }, { agentId });
    assert.deepEqual([view("main").records.length, view("eva").records.length], [1, 0]);
  });

  it("the doctor answers when the store cannot be read", async () => {
    const vault = makeTempDir("doctor-no-store-");
    makeFolder(vault, "plur1bus");
    const warnings = [];
    const { text } = await handleObsidianBridgeCommand(["doctor"], {
      config: { enabled: true, vaultPath: vault }, agentId: "main", workspaceKey: "main", logger: { warn: (line) => warnings.push(line) },
      commandCtx: { senderId: "42", chatKind: "direct" }, loadRecords: async () => { throw new Error("unreadable"); },
    });
    assert.ok(Array.isArray(JSON.parse(text).warnings));
    assert.equal(warnings.filter((line) => /obsidian\.doctor-records/.test(line)).length, 1);
  });
});

describe("N66-B-N1 the explanation page of a finding", () => {
  it("is named only to the agent of its source, also when the file name is cut", async (t) => {
    const { obsidian, reviewRoot } = await setup(t);
    const old = new Date(Date.now() - 90 * DAY).toISOString();
    const long = `geheim-${"projekt-".repeat(10)}ende`;
    for (const [id, agent] of [["geheim-scheidung", "main"], [long, "main"], ["garten", "eva"]]) {
      writeFileSync(join(makeFolder(reviewRoot, "records/projects"), `${id}.md`),
        `---\nplur1bus_type: project\nplur1bus_id: ${id}\nstatus: pending\nscope: agent_private\nagentId: ${agent}\ncreatedAt: ${old}\n---\n# X\n`);
    }
    await obsidian("main", "maintenance deep");
    for (const id of ["geheim-scheidung", long, "garten"]) await obsidian("main", `memory explain stale-pending-${id} --deep`);
    const pages = readdirSync(join(reviewRoot, "memory-explanations"));
    assert.equal(pages.filter((name) => /^stale-pending-geheim/.test(name)).length, 2);
    // A page that was changed by hand is listed by the doctor.
    for (const name of pages) writeFileSync(join(reviewRoot, "memory-explanations", name), readFileSync(join(reviewRoot, "memory-explanations", name), "utf8").replace("This page", "Changed"));
    const [eva, main] = [await obsidian("eva", "doctor"), await obsidian("main", "doctor")];
    assert.doesNotMatch(eva, /geheim/);
    assert.match(eva, /memory-explanations\/stale-pending-garten\.md/);
    for (const name of pages.filter((page) => /geheim/.test(page))) assert.ok(main.includes(name), name);
    assert.doesNotMatch(main, /stale-pending-garten/);
  });
});

describe("N66-B-2 a finding about the vault that another agent already reported", () => {
  it("counts as present, and the evening review of both succeeds", async (t) => {
    const { obsidian, reviewRoot } = await setup(t);
    await obsidian("main", "weekly build");
    const [weekly] = readdirSync(join(reviewRoot, "weekly")).filter((name) => /^\d{4}-W/.test(name));
    const old = new Date(Date.now() - 40 * DAY);
    utimesSync(join(reviewRoot, "weekly", weekly), old, old);
    // One finding each: an old report, a broken link and a missing field.
    writeFileSync(join(makeFolder(reviewRoot, "records/decisions"), "offen.md"),
      "---\nplur1bus_type: decision\nplur1bus_id: offen\nstatus: current\nscope: global_user\nagentId: main\nrisk: low\n---\n[[Fehlt]]\n");
    assert.equal(JSON.parse(await obsidian("main", "maintenance deep")).ok, true);
    const tasks = join(reviewRoot, "records/tasks");
    const before = Object.fromEntries(readdirSync(tasks).map((name) => [name, readFileSync(join(tasks, name), "utf8")]));
    for (const kind of [/^archive-/, /^link-/, /^missing-/]) assert.ok(Object.keys(before).some((name) => kind.test(name)), String(kind));

    const { ok, writes, cleanup } = JSON.parse(await obsidian("eva", "maintenance deep"));
    assert.deepEqual([ok, writes.conflicts, cleanup.removed, cleanup.errors], [true, 0, 0, 0]);
    for (const [name, text] of Object.entries(before)) assert.equal(readFileSync(join(tasks, name), "utf8"), text, name);
    for (const agent of ["eva", "main"]) assert.doesNotMatch(await obsidian(agent, "evening-review"), /fehlgeschlagen/);

    // Only an intact task counts.
    const archive = Object.keys(before).find((name) => name.startsWith("archive-"));
    writeFileSync(join(tasks, archive), before[archive].replace("Archive generated file", "Changed by hand"));
    const changed = JSON.parse(await obsidian("eva", "maintenance deep"));
    assert.deepEqual([changed.ok, changed.writes.conflicts], [false, 1]);
  });
});

describe("N66-B-4 reports about one agent", () => {
  const reports = (folder, name) => readdirSync(folder).filter((file) => file.startsWith(name)).sort();

  for (const [place, shared] of [["an entry for each agent", undefined], ["one vaultPath for all", (vault) => ({ workspaces: [], vaultPath: vault })]]) {
    it(`do not replace each other with ${place}`, async (t) => {
      const root = makeTempDir("shared-reports-");
      const vault = makeFolder(root, "Notes");
      const { obsidian } = await setup(t, shared ? { vault, bridge: shared(vault) } : { vault });
      for (const agent of ["main", "eva"]) for (const command of ["evening-review", "conflicts"]) await obsidian(agent, command);
      const reviewRoot = join(vault, "plur1bus");
      for (const agent of ["main", "eva"]) {
        const [own] = reports(reviewRoot, "evening-deep-review-").filter((name) => name.endsWith(`-${agent}.md`));
        assert.match(own, /^evening-deep-review-\d{4}-\d\d-\d\d-\d{4}-/);
        assert.match(readFileSync(join(reviewRoot, own), "utf8"), new RegExp(`- Agent: ${agent}\\n`));
      }
      const conflicts = reports(join(reviewRoot, "conflicts"), "bundles-");
      assert.deepEqual(conflicts.map((name) => name.replace(/^bundles-\d{4}-\d\d-\d\d-/, "")), ["eva.md", "main.md"]);

      // The rotation still finds them.
      const old = new Date(Date.now() - 40 * DAY);
      for (const name of conflicts) utimesSync(join(reviewRoot, "conflicts", name), old, old);
      const files = JSON.parse(await obsidian("main", "rotate")).files.map(({ name }) => name).sort();
      assert.deepEqual(files, conflicts.map((name) => `conflicts/${name}`));
    });
  }

  it("keep their names in a vault with one agent", async (t) => {
    const { obsidian, reviewRoot } = await setup(t, { agents: ["main"] });
    for (const command of ["evening-review", "conflicts"]) await obsidian("main", command);
    assert.match(reports(reviewRoot, "evening-deep-review-").join(), /^evening-deep-review-\d{4}-\d\d-\d\d-\d{4}\.md$/);
    assert.match(reports(join(reviewRoot, "conflicts"), "bundles-").join(), /^bundles-\d{4}-\d\d-\d\d\.md$/);
  });
});

describe("N66-B-5 the Obsidian settings of a shared vault", () => {
  const dbPath = makeTempDir("shared-settings-db-");
  const init = (vault, agentId, options = {}) => initWorkspace({ workspaceId: `workspace-dir:v1:/ws-${agentId}`, agentId, path: vault },
    { dryRun: false, allowDotObsidianWrite: true, mutationPolicy: policyOf(agentId, dbPath), ...options });
  const folders = (vault) => readdirSync(vault).filter((name) => name.startsWith(".obsidian")).length;

  it("stay when another agent of the vault set them up", () => {
    const vault = makeTempDir("shared-settings-");
    const vaultAgents = ["main", "eva"];
    init(vault, "main", { vaultAgents });
    const app = join(vault, ".obsidian/app.json");
    writeFileSync(app, "{\"mine\":true}\n");
    for (const agent of ["eva", "main", "eva"]) init(vault, agent, { vaultAgents });
    assert.equal(readFileSync(app, "utf8"), "{\"mine\":true}\n");
    assert.equal(folders(vault), 1);
    // An agent the vault no longer belongs to does not count.
    init(vault, "eva", { vaultAgents: ["eva"] });
    assert.equal(folders(vault), 2);
    assert.equal(existsSync(app), true);
  });

  it("the chat command names the agents of the vault", async (t) => {
    const { obsidian, vault } = await setup(t, { bridge: { allowDotObsidianWrite: true } });
    for (const agent of ["main", "eva"]) assert.equal(JSON.parse(await obsidian(agent, "init workspaces --write")).ok, true);
    assert.equal(folders(vault), 1);
    assert.equal(JSON.parse(readFileSync(join(vault, ".obsidian/plur1bus-bridge.json"), "utf8")).agent_id, "main");
  });
});
