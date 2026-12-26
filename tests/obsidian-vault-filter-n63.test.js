// N63-G-1/G-4: every path into the vault applies the same rule, and the nightly run archives without the service.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import * as routing from "openclaw/plugin-sdk/routing";

import plugin, { MemoryDB } from "../index.js";
import { recordOwnedVaultConfirmation } from "../lib/obsidian-vault-authority.js";
import { writeMemoryNotes } from "../lib/obsidian/memory-note-writer.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "agent-a", IDENTITY = "workspace:v1:team", OTHER = "workspace:v1:other";
const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const vector = Array.from({ length: 384 }, (_, i) => Number(i === 0));
const row = (n, extra = {}) => ({
  id: id(n), type: "memory", vector, text: `Geheimer Satz ${n}`, summary: `Geheimer Satz ${n}`, category: "fact", importance: 0.5,
  createdAt: 1_700_000_000_000, scope: "agent-private", agentId: AGENT, storedBy: AGENT, status: "active", ...extra,
});
// 1, 2 and 7 belong in the vault.
const ROWS = [
  row(1), row(2),
  row(3, { type: "zugang_passwort", confirmed: 0 }),
  row(4, { epistemicStatus: "disputed" }),
  row(5, { scope: "user", ownerUserId: "telegram:default:4711" }),
  row(6, { scope: "workspace", workspaceId: OTHER, workspaceKey: OTHER }),
  row(7, { workspaceId: "old-key", workspaceKey: "old-key" }),
];
const root = makeTempDir("vault-filter-");
const baseDbPath = join(root, "db"), vault = join(root, "vault"), memories = join(vault, "plur1bus/memories");
const linkIndex = join(vault, ".plur1bus/link-index.json");
const services = [], commands = [], stops = [];
let previousHome;
const notes = () => existsSync(memories) ? readdirSync(memories).map(name => Number(name.slice(-6, -3))).toSorted() : [];
const file = n => join(memories, id(n) + ".md");
const say = async (name, args, extra) => (await commands.find(command => command.name === name).handler({
  args, agentId: AGENT, senderId: "42", channel: "telegram", accountId: "default", from: "telegram:42", to: "telegram:42", config: {},
  isAuthorizedSender: true, getCurrentConversationBinding: () => null,
  sessionKey: routing.buildAgentSessionKey({ agentId: AGENT, channel: "telegram", accountId: "default", peer: { kind: "direct", id: "42" }, dmScope: "per-channel-peer" }),
  ...extra,
})).text;
const nightly = () => say("plur1bus", "internal discover-semantic-links", { channel: "cron", origin: "cron", source: "cron" });
const links = () => {
  const { entries } = JSON.parse(readFileSync(linkIndex, "utf8"));
  return Object.fromEntries(Object.entries(entries).map(([key, { similar }]) => [Number(key.slice(-3)), similar.map(target => Number(target.slice(-3))).toSorted()]));
};

before(async () => {
  mkdirSync(baseDbPath);
  mkdirSync(vault);
  const seed = new MemoryDB(join(baseDbPath, AGENT), 384);
  await seed.init();
  for (const entry of ROWS) await seed.store(entry);
  await seed.shutdown();
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx: { agentId: AGENT, workspaceIdentity: IDENTITY }, vaultPath: vault,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  previousHome = process.env.OPENCLAW_HOME;
  process.env.OPENCLAW_HOME = join(root, "home");
});
// Only with `watch` does the plugin register the vault service.
function register(watch) {
  const noop = () => {};
  commands.length = 0;
  plugin.register({
    pluginConfig: {
      baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } }, autoCapture: false, autoRecall: false,
      neo: { enabled: false }, gc: { enabled: false }, featureCronSetup: { auto: false }, dailyConsolidation: { enabled: false },
      skillMiner: { enabled: false }, dreaming: { enabled: false }, emotion: { t3: { enabled: false } }, semanticLens: { enabled: false },
      obsidianBridge: { enabled: true, watch, mode: "apply", dryRun: false, allowWrite: true,
        graphLinks: { includeSemantic: true, semanticDiscovery: { enabled: true } },
        workspaces: [{ workspace_id: "team", agent_id: AGENT, path: vault }] },
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    runtime: { agent: { resolveAgentWorkspaceDir: async () => vault } },
    resolvePath: value => value, registerTool: noop, registerCommand: entry => commands.push(entry),
    registerService: service => services.push(service), on: (event, handler) => { if (event === "gateway_stop") stops.push(handler); },
  }, { importRouting: async () => routing });
}
after(async () => {
  for (const service of services) await service.stop?.();
  for (const stop of stops) await stop();
  if (previousHome === undefined) delete process.env.OPENCLAW_HOME;
  else process.env.OPENCLAW_HOME = previousHome;
});

test("N63-G-1 the nightly run mirrors and links only what the dashboard run may mirror", async () => {
  register(false);
  const text = await nightly();
  assert.match(text, /"processed":\s*3/);
  assert.deepEqual(notes(), [1, 2, 7]);
  assert.deepEqual(links(), { 1: [2, 7], 2: [1, 7], 7: [1, 2] });
});

test("N63-G-1 the confirmation dialog offers only the same memories", async () => {
  const prepared = JSON.parse(await say("plur1bus", "obsidian semantic-discovery prepare"));
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.sourceCount, 3);
  assert.ok(!JSON.stringify(prepared.links ?? {}).match(new RegExp([3, 4, 5, 6].map(id).join("|"))));
});

test("N63-G-1 mirrors that an earlier version wrote stay, are no link target and are counted", async () => {
  const policy = confirmedObsidianPolicy({ baseDbPath, agentId: AGENT, workspaceIdentity: IDENTITY, command: ["dashboards", "build"] });
  writeMemoryNotes({ enabled: true, vaultPath: vault, agentId: AGENT, workspaceKey: "team", mode: "apply", allowWrite: true }, ROWS, { mutationPolicy: policy });
  assert.deepEqual(notes(), [1, 2, 3, 4, 5, 6, 7]);
  const before = [3, 4, 5, 6].map(n => readFileSync(file(n), "utf8"));
  const index = JSON.parse(readFileSync(linkIndex, "utf8"));
  index.entries[id(1)].similar = [id(2), id(3), id(5)];
  writeFileSync(linkIndex, JSON.stringify(index));
  register(true);
  await services.find(({ id: name }) => name === "plur1bus-obsidian-bridge").rebuildDashboards();
  const linked = readFileSync(file(1), "utf8");
  assert.ok(linked.includes(id(2)));
  assert.ok(!linked.includes(id(3)) && !linked.includes(id(5)));
  assert.deepEqual([3, 4, 5, 6].map(n => readFileSync(file(n), "utf8")), before);
  const doctor = await say("plur1bus", "obsidian doctor");
  assert.match(doctor, /withheld_memory_mirrors/);
  assert.match(doctor, /"count":\s*4/);
});

test("N63-G-4 without `watch` the nightly run archives the mirror of a removed memory", async () => {
  register(false);
  const db = new MemoryDB(join(baseDbPath, AGENT), 384);
  await db.init();
  await db.tombstone(id(7));
  await db.shutdown();
  assert.ok(existsSync(file(7)));
  await nightly();
  assert.ok(!existsSync(file(7)) && existsSync(file(1)));
  assert.deepEqual(readdirSync(join(process.env.OPENCLAW_HOME, ".openclaw/memory/_archive/obsidian-mirrors/team")).map(name => Number(name.slice(-6, -3))), [7]);
});
