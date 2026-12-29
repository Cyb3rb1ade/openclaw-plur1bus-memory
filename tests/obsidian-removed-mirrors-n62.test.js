// N62-G-1: a memory that leaves the store takes its mirror note out of the vault.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, mock, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import * as routing from "openclaw/plugin-sdk/routing";

import plugin, { MemoryDB } from "../index.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { runVaultDoctorAsync } from "../lib/obsidian-control-room.js";
import { createObsidianBridgeService } from "../lib/obsidian-bridge.js";
import { recordOwnedVaultConfirmation } from "../lib/obsidian-vault-authority.js";
import { pendingMirrorRemovals, withMirrorRemoval } from "../lib/obsidian/removed-mirrors.js";
import { LocalTransformersEmbeddingProvider as Provider } from "../lib/providers/embedding-local-transformers.js";
import { isDeletionRecord } from "../lib/snapshot/store-snapshot.js";
import { generateSummary } from "../lib/text-utils.js";
import { listRegistryAgents } from "../lib/tombstone.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "agent-a", IDENTITY = "workspace:v1:team";
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const row = (n, extra = {}) => ({
  id: id(n), type: "memory", vector: [0, 1], text: `Geheimer Satz ${n}`, summary: `Geheimer Satz ${n}`, category: "fact", importance: 0.5,
  createdAt: 1_700_000_000_000, scope: "agent-private", agentId: AGENT, storedBy: AGENT, status: "active", ...extra,
});
const closers = [];
after(async () => { for (const close of closers.reverse()) await close(); });

async function fixture(rows, { confirmed = () => true, bridge = {}, onQuery = () => {} } = {}) {
  const root = makeTempDir("removed-mirrors-");
  const baseDbPath = join(root, "db"), vault = join(root, "vault"), archiveDir = join(root, "archive");
  mkdirSync(baseDbPath);
  mkdirSync(vault);
  const db = new MemoryDB(join(baseDbPath, AGENT), 2, { info() {}, warn() {}, debug() {} });
  await db.init();
  closers.push(() => db.shutdown());
  for (const entry of rows) await db.store(entry);
  const logs = [];
  const config = { enabled: true, watch: false, mode: "apply", dryRun: false, allowWrite: true,
    workspaces: [{ workspace_id: "team", agent_id: AGENT, path: vault }], ...bridge };
  const findRemovedMemories = (_agentId, ids) => {
    onQuery();
    return db.findRemoved(ids);
  };
  const makeService = () => createObsidianBridgeService(config, {
    baseDbPath, findRemovedMemories, mirrorArchiveDir: () => archiveDir,
    logger: { info: line => logs.push(line), warn: line => logs.push("warn " + line), debug() {} },
    loadLanceDbRecords: () => db.scanActive(),
    mutationPolicyForWorkspace: () => existsSync(vault) && confirmed()
      ? confirmedObsidianPolicy({ baseDbPath, agentId: AGENT, workspaceIdentity: IDENTITY, command: ["dashboards", "build"] }) : null,
  });
  const service = makeService();
  const memories = join(vault, "plur1bus/memories"), archived = join(archiveDir, "obsidian-mirrors/team");
  const list = dir => existsSync(dir) ? readdirSync(dir).toSorted() : [];
  const orphans = async extra => (await runVaultDoctorAsync({ ...config, vaultPath: vault }, { agentId: AGENT, workspaceKey: IDENTITY,
    mutationPolicy: confirmedObsidianPolicy({ baseDbPath, agentId: AGENT, workspaceIdentity: IDENTITY }), ...extra }))
    .hygieneSuggestions.filter(entry => entry.code.startsWith("orphaned_")).map(entry => [entry.code, entry.count]);
  return {
    orphans,
    db, service, makeService, logs, vault, baseDbPath, findRemovedMemories, config, file: n => join(memories, id(n) + ".md"),
    notes: () => list(memories).map(name => Number(name.slice(-6, -3))),
    archived: () => list(archived).map(name => Number(name.slice(-6, -3))).toSorted((a, b) => a - b),
    pending: () => [...pendingMirrorRemovals(baseDbPath, AGENT).keys()].map(key => Number(key.slice(-3))),
  };
}

test("every way a memory ends takes its mirror along, and only that one", async () => {
  const f = await fixture([1, 2, 3, 4, 5, 6, 7, 8].map(n => row(n)));
  const adapter = createDbAdapter({ basePath: f.baseDbPath, getTable: async () => f.db.table, logger: { info() {}, warn() {}, debug() {} } });
  await f.service.rebuildDashboards();
  assert.deepEqual(f.notes(), [1, 2, 3, 4, 5, 6, 7, 8]);
  await f.db.tombstone(id(1));
  await adapter.tombstoneCard(AGENT, id(2));
  await f.db.delete(id(3));
  await adapter.deleteCard(AGENT, id(4));
  await f.db.update(id(5), { status: "superseded" });
  await f.db.update(id(6), { status: "archived" });
  await f.db.update(id(7), { expiresAt: 1 });
  await f.db.purgeExpired();
  await f.db.update(id(8), { importance: 0.9 });
  assert.deepEqual(f.pending(), [1, 2, 3, 4, 5, 6, 7]);
  await f.service.rebuildDashboards();
  assert.deepEqual(f.notes(), [8]);
  assert.deepEqual(f.archived(), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(f.pending(), []);
});

test("a running service archives shortly after the removal, without a dashboard run", async () => {
  const f = await fixture([row(1), row(2)]);
  await f.service.start();
  await f.service.rebuildDashboards();
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await f.db.tombstone(id(1));
    assert.deepEqual(f.notes(), [1, 2]);
    mock.timers.tick(5_000);
    while (f.pending().length) await tick();
  } finally {
    mock.timers.reset();
  }
  await f.service.stop();
  assert.deepEqual([f.notes(), f.archived()], [[2], [1]]);
});

test("a write that failed or a memory that is active again keeps its note in the vault", async () => {
  const f = await fixture([row(1)]);
  await f.service.rebuildDashboards();
  const { table } = f.db;
  f.db.table = new Proxy(table, { get: (target, key) => key === "delete" ? async () => { throw new Error("disk"); } : target[key]?.bind?.(target) ?? target[key] });
  await assert.rejects(f.db.delete(id(1)));
  f.db.table = table;
  await f.service.rebuildDashboards();
  // The native write may still settle after a timeout, so the ID is asked for again.
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[1], [], [1]]);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_700_000 });
  try {
    await f.service.rebuildDashboards();
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[1], [], []]);
});

test("an unreadable store proves nothing", async () => {
  const f = await fixture([row(1)]);
  await f.service.rebuildDashboards();
  await f.db.tombstone(id(1));
  const { findRemoved } = f.db;
  f.db.findRemoved = async () => { throw new Error("locked"); };
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.pending()], [[1], [1]]);
  f.db.findRemoved = findRemoved;
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.archived()], [[], [1]]);
});

test("mirrors of 7.29.3 count as unchanged, notes edited by the user stay as a conflict", async () => {
  const long = "Ein langer Satz mit Umlauten äöü und Zahlen 1234. ".repeat(20).trim();
  const f = await fixture([row(1, { text: long, summary: long }), row(2, { text: long, summary: generateSummary(long) }), row(3), row(4), row(5)]);
  await f.service.rebuildDashboards();
  const rewrite = (n, change) => writeFileSync(f.file(n), change(readFileSync(f.file(n), "utf8")));
  const unstamped = text => text.replace(/^mirror_hash: [^\n]+\n(?:mirror_graph_length: \d+\n)?/m, "");
  for (const n of [1, 2, 4]) rewrite(n, unstamped);
  rewrite(3, text => text + "\nMeine Anmerkung\n");
  rewrite(4, text => text + "\nMeine Anmerkung\n");
  rewrite(5, text => text.replace(`agent_id: ${AGENT}`, "agent_id: somebody"));
  await f.db.tombstone(id(1));
  for (const n of [2, 3, 4, 5]) await f.db.delete(id(n));
  await assert.doesNotReject(f.service.rebuildDashboards());
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[3, 4, 5], [1, 2], []]);
  const conflict = f.logs.filter(line => /^warn .*conflict, 3 changed mirror note/.test(line));
  assert.equal(conflict.length, 1);
  assert.ok(!f.logs.join("\n").includes("Anmerkung") && !f.logs.join("\n").includes("Geheimer"));
});

test("N63-G-2 the workspace of the row, not that of the vault, is named in its mirror", async () => {
  const f = await fixture([row(1, { workspaceId: "old-key" }), row(2, { workspaceId: "old-key" }), row(3)]);
  await f.service.rebuildDashboards();
  assert.match(readFileSync(f.file(1), "utf8"), /^workspace_id: old-key$/m);
  await f.db.table.update({ where: `id = "${id(2)}"`, values: { status: "deleted" } });
  assert.deepEqual(await f.orphans({ findRemovedMemories: f.findRemovedMemories }), [["orphaned_memory_mirrors", 1]]);
  await f.db.tombstone(id(1));
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[2, 3], [1], []]);
});

test("N63-G-3 a mirror of 7.29.3 is recognized after its row was deleted, whatever its summary", async () => {
  // Neither the title of the note, cut at column 80, nor the text yields this summary.
  const summary = "Eine eigene Zusammenfassung, die weder im Text noch vollständig im Titel der Notiz steht, weil sie zu lang ist.";
  const f = await fixture([1, 2, 3, 4, 5].map(n => row(n, { summary })));
  const adapter = createDbAdapter({ basePath: f.baseDbPath, getTable: async () => f.db.table, logger: { info() {}, warn() {}, debug() {} } });
  await f.service.rebuildDashboards();
  for (const n of [1, 2, 3, 4]) writeFileSync(f.file(n), readFileSync(f.file(n), "utf8").replace(/^mirror_hash: [^\n]+\n(?:mirror_graph_length: \d+\n)?/m, ""));
  writeFileSync(f.file(4), readFileSync(f.file(4), "utf8").replace("Satz 4", "Satz vier"));
  await f.db.delete(id(1));
  await adapter.deleteCard(AGENT, id(2));
  await f.db.update(id(3), { expiresAt: 1 });
  await f.db.purgeExpired();
  await f.db.delete(id(4));
  const noted = readFileSync(join(dirname(f.baseDbPath), "_tombstones", AGENT + ".mirrors.log"), "utf8");
  assert.ok(!noted.includes("Satz") && !noted.includes("Zusammenfassung"));
  // A write that no longer finds the row keeps what the first one noted.
  await withMirrorRemoval(f.baseDbPath, AGENT, [id(1)], async () => {});
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[4, 5], [1, 2, 3], []]);
});

test("N64-G-1 a changed header value of a 7.29.3 mirror is a change by the user, a value PLUR1BUS replaced is not", async () => {
  const rated = { importance: 0.7, coreMemoryReason: "Nachträglich bewertet" };
  const cases = [
    [{}, "category: fact", "category: privat", "stays"],
    [{}, "importance: 0.5", "importance: 0.9", "stays"],
    [{}, "scope: agent-private", "scope: user", "stays"],
    [{}, "created_at: 1700000000000", "created_at: 1600000000000", "stays"],
    [{}, "", "", "goes"],
    // The hourly job rated the card after its mirror was written.
    [rated, "importance: 0.7", "importance: 0.5", "goes"],
    [rated, "importance: 0.7", "importance: 0.6", "stays"],
    [{ importance: 0.4, updateSource: "importance-v2", updateEvidence: '{"previousImportance":0.8,"at":1}' }, "importance: 0.4", "importance: 0.8", "goes"],
    // Nothing tells that this card ever had another value.
    [{ importance: 0.6 }, "importance: 0.6", "importance: 0.5", "stays"],
  ];
  // The first half is deleted, of the second one a row without its place in the live store is left.
  const all = [...cases, ...cases];
  const f = await fixture(all.map(([extra], i) => row(i + 1, extra)));
  const adapter = createDbAdapter({ basePath: f.baseDbPath, getTable: async () => f.db.table, logger: { info() {}, warn() {}, debug() {} } });
  await f.service.rebuildDashboards();
  for (const [i, [, before, after]] of all.entries()) {
    const text = readFileSync(f.file(i + 1), "utf8").replace(/^mirror_hash: [^\n]+\n(?:mirror_graph_length: \d+\n)?/m, "");
    assert.ok(text.includes(`\n${before}`));
    writeFileSync(f.file(i + 1), text.replace(`\n${before}`, `\n${after}`));
    if (i >= cases.length) await f.db.tombstone(id(i + 1));
    else if (i % 2) await adapter.deleteCard(AGENT, id(i + 1));
    else await f.db.delete(id(i + 1));
  }
  await f.service.rebuildDashboards();
  const numbers = outcome => all.flatMap((entry, i) => entry[3] === outcome ? [i + 1] : []);
  assert.deepEqual([f.notes(), f.archived()], [numbers("stays"), numbers("goes")]);
});

test("N63-G-5 a bridge that never starts does not silence the running one, and a stopped one hears nothing", async () => {
  let queries = 0;
  const f = await fixture([row(1), row(2)], { onQuery: () => { queries++; } });
  await f.service.start();
  await f.service.rebuildDashboards();
  // What the host does for a mere tool listing.
  f.makeService();
  // Whether the removal made the service look into the store.
  const notified = async n => {
    const before = queries;
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      await f.db.tombstone(id(n));
      mock.timers.tick(5_000);
      await tick();
      if (queries > before) while (f.pending().length) await tick();
    } finally {
      mock.timers.reset();
    }
    return queries > before;
  };
  assert.equal(await notified(1), true);
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[2], [1], []]);
  await f.service.stop();
  assert.equal(await notified(2), false);
  assert.deepEqual([f.notes(), f.pending()], [[2], [2]]);
  // The next start of a new registration catches up.
  const next = f.makeService();
  await next.start();
  await next.rebuildDashboards();
  await next.stop();
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[], [1, 2], []]);
});

test("a damaged note file is set aside once and does not stop later removals", async () => {
  const f = await fixture([row(1), row(2), row(3)]);
  await f.service.rebuildDashboards();
  await f.db.tombstone(id(1));
  const registry = join(dirname(f.baseDbPath), "_tombstones"), file = join(registry, AGENT + ".mirrors.log");
  // A line torn by a power loss, then the next removal.
  writeFileSync(file, readFileSync(file, "utf8") + "\n00000000-0000-40");
  await f.db.tombstone(id(2));
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[3], [1, 2], []]);
  writeFileSync(file, "\0\0{");
  await f.service.rebuildDashboards();
  await f.db.tombstone(id(3));
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.archived()], [[], [1, 2, 3]]);
  assert.equal(f.logs.filter(line => /^warn .*damaged mirror removal notes/.test(line)).length, 2);
  // Neither file counts as an agent with recorded deletions, which a restore would repeat.
  assert.ok(readdirSync(registry).includes(AGENT + ".mirrors.log.damaged"));
  assert.deepEqual(readdirSync(registry).filter(name => name.includes(".mirrors.") && isDeletionRecord(name)), []);
  assert.deepEqual(listRegistryAgents(f.baseDbPath), []);
});

test("a vault that is gone is caught up, one without confirmation is left alone", async () => {
  let confirmed = true;
  const f = await fixture([row(1), row(2)], { confirmed: () => confirmed });
  await f.service.rebuildDashboards();
  renameSync(f.vault, f.vault + "-away");
  await f.db.tombstone(id(1));
  await f.service.rebuildDashboards();
  assert.deepEqual(f.pending(), [1]);
  renameSync(f.vault + "-away", f.vault);
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.archived()], [[2], [1]]);
  confirmed = false;
  await f.db.tombstone(id(2));
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.pending()], [[2], []]);
});

test("a vault that goes away during the run is caught up", async () => {
  let leave = false;
  const f = await fixture([row(1), row(2)], { onQuery: () => { if (leave) renameSync(f.vault, f.vault + "-away"); } });
  await f.service.rebuildDashboards();
  await f.db.tombstone(id(1));
  leave = true;
  await f.service.rebuildDashboards();
  leave = false;
  assert.deepEqual([f.pending(), f.archived()], [[1], []]);
  assert.equal(existsSync(f.vault), false);
  renameSync(f.vault + "-away", f.vault);
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.archived(), f.pending()], [[2], [1], []]);
  assert.equal(f.logs.filter(line => line.includes("conflict")).length, 0);
});

test("notes whose memory went before the update stay, the doctor counts them", async () => {
  const f = await fixture([row(1), row(2), row(3)]);
  await f.service.rebuildDashboards();
  // Without the service of this version nobody noted the removal.
  await f.db.table.update({ where: `id = "${id(1)}"`, values: { status: "deleted" } });
  await f.db.table.delete(`id = "${id(2)}"`);
  await f.service.rebuildDashboards();
  assert.deepEqual([f.notes(), f.archived()], [[1, 2, 3], []]);
  assert.deepEqual(await f.orphans({ findRemovedMemories: f.findRemovedMemories }), [["orphaned_memory_mirrors", 2]]);
  assert.deepEqual(await f.orphans({ findRemovedMemories: async () => { throw new Error("locked"); } }), [["orphaned_memory_mirrors_unchecked", undefined]]);
  assert.deepEqual(await f.orphans({}), []);
  assert.deepEqual(f.notes(), [1, 2, 3]);
});

test("the plugin archives the mirror after /forget", async () => {
  const root = makeTempDir("removed-mirrors-plugin-");
  const baseDbPath = join(root, "db"), vault = join(root, "vault");
  mkdirSync(baseDbPath);
  mkdirSync(vault);
  const seed = new MemoryDB(join(baseDbPath, AGENT), 384);
  await seed.init();
  const axis = n => Array.from({ length: 384 }, (_, i) => Number(i === n));
  for (const n of [1, 2]) await seed.store(row(n, { vector: axis(n) }));
  const original = { embedQuery: Provider.prototype.embedQuery, embedPassage: Provider.prototype.embedPassage };
  Provider.prototype.embedQuery = Provider.prototype.embedPassage = async () => axis(1);
  closers.push(() => Object.assign(Provider.prototype, original));
  await seed.shutdown();
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx: { agentId: AGENT, workspaceIdentity: IDENTITY }, vaultPath: vault,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  const services = [], commands = [], stops = [], noop = () => {};
  const previousHome = process.env.OPENCLAW_HOME;
  process.env.OPENCLAW_HOME = join(root, "home");
  closers.push(async () => {
    for (const service of services) await service.stop?.();
    for (const stop of stops) await stop();
    if (previousHome === undefined) delete process.env.OPENCLAW_HOME;
    else process.env.OPENCLAW_HOME = previousHome;
  });
  plugin.register({
    pluginConfig: {
      baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } }, autoCapture: false, autoRecall: false,
      neo: { enabled: false }, gc: { enabled: false }, featureCronSetup: { auto: false }, dailyConsolidation: { enabled: false },
      skillMiner: { enabled: false }, dreaming: { enabled: false }, emotion: { t3: { enabled: false } },
      obsidianBridge: { enabled: true, watch: true, mode: "apply", dryRun: false, allowWrite: true,
        workspaces: [{ workspace_id: "team", agent_id: AGENT, path: vault }] },
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    runtime: { agent: { resolveAgentWorkspaceDir: async () => vault } },
    resolvePath: value => value, registerTool: noop, registerCommand: command => commands.push(command),
    registerService: service => services.push(service), on: (event, handler) => { if (event === "gateway_stop") stops.push(handler); },
  }, { importRouting: async () => routing });
  const bridge = services.find(service => service.id === "plur1bus-obsidian-bridge");
  const file = n => join(vault, "plur1bus/memories", id(n) + ".md");
  await bridge.rebuildDashboards();
  assert.ok(existsSync(file(1)) && existsSync(file(2)));
  const run = (name, args) => commands.find(command => command.name === name).handler({
    args, agentId: AGENT, senderId: "42", channel: "telegram", accountId: "default", from: "telegram:42", to: "telegram:42", config: {},
    isAuthorizedSender: true, getCurrentConversationBinding: () => null,
    sessionKey: routing.buildAgentSessionKey({ agentId: AGENT, channel: "telegram", accountId: "default", peer: { kind: "direct", id: "42" }, dmScope: "per-channel-peer" }),
  });
  const asked = (await run("forget", "Geheimer Satz 1")).text;
  const token = /\/forget confirm ([0-9a-f-]+)/i.exec(asked)?.[1];
  assert.ok(token, asked);
  assert.match((await run("forget", `confirm ${token}`)).text, new RegExp(id(1)));
  await bridge.rebuildDashboards();
  assert.ok(!existsSync(file(1)) && existsSync(file(2)));
  const archive = join(process.env.OPENCLAW_HOME, ".openclaw/memory/_archive/obsidian-mirrors/team");
  assert.deepEqual(readdirSync(archive).map(name => name.slice(-39, -3)), [id(1)]);
});
