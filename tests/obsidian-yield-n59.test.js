import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { runSemanticDiscoveryBatches } from "../engine/runtime/semantic-discovery.js";
import { createStubHost } from "../lib/host-services.js";
import { createObsidianBridgeService, normalizeObsidianBridgeConfig } from "../lib/obsidian-bridge.js";
import { normalizeObsidianControlRoomConfig } from "../lib/obsidian-control-room.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { prepareSemanticDiscovery } from "../lib/obsidian-semantic-discovery-flow.js";
import { writeGraphLinks } from "../lib/obsidian/graph-link-writer.js";
import * as mirrors from "../lib/obsidian/memory-note-writer.js";
import { readMemoryNotes } from "../lib/obsidian/record-index.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const N = 120;
const policy = parseObsidianCommandPlan(["semantic-discovery", "confirm"], {
  memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:main" },
  baseDbPath: makeTempDir("yield-store-"), mode: "apply", dryRun: false, allowWrite: true, vaultConfirmed: true, actionConfirmed: true,
}).mutationPolicy;
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const rows = Array.from({ length: N }, (_, n) => ({
  id: id(n), text: `memory ${n}`, category: "fact", scope: "agent-private", agentId: "main", createdAt: 1, status: "active",
}));
const linkIndex = { entries: Object.fromEntries(rows.map((row, n) => [row.id, { similar: [id((n + 1) % N)] }])) };
const graphLinks = { tiers: ["semantic"], includeSemantic: true };
const tick = () => new Promise(resolve => setImmediate(resolve));
const count = dir => existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".md")).length : 0;

function setup() {
  const vaultPath = join(makeTempDir("yield-"), "vault");
  mkdirSync(vaultPath);
  return { vaultPath, notes: join(vaultPath, "plur1bus/memories"), cfg: { vaultPath, graphLinks } };
}

/** Run `check` in every turn of the event loop until it returns true or the work is done. */
async function during(work, check) {
  let done = false;
  let turns = 0;
  const settle = () => { done = true; };
  work.then(settle, settle);
  while (!done) {
    turns++;
    if (check?.()) check = null;
    await tick();
  }
  return { result: await work, turns };
}

function service(vaultPath, options = {}, config = {}) {
  return createObsidianBridgeService({
    enabled: true, dryRun: false, graphLinks, workspaces: [{ workspace_id: "main", agent_id: "main", path: vaultPath }], ...config,
  }, {
    logger: { info() {}, warn() {} }, syncWorkspace: async () => [], loadLanceDbRecords: async () => rows,
    mutationPolicyForWorkspace: () => policy, ...options,
  });
}

test("N59-G-1 a dashboard rebuild gives the event loop back while it mirrors and links", async () => {
  const { vaultPath, notes } = setup();
  const bridge = service(vaultPath);
  for (const run of ["first", "unchanged"]) {
    const { result, turns } = await during(bridge.rebuildDashboards());
    assert.equal(count(notes), N);
    assert.equal(result.memoryMirror.errors, 0);
    // Mirroring, reading the mirrors and linking them each take N files.
    assert.ok(turns >= 3 * (N / 10 - 1), `${run} run: ${turns} turns`);
  }
});

for (const target of ["folder", "note"]) {
  test(`N59-G-1 a ${target} replaced by a link between two slices is never written through`, { skip: process.platform === "win32" && "creating file links needs extra rights on Windows" }, async () => {
    const { vaultPath, notes, cfg } = setup();
    const outside = join(vaultPath, "../outside");
    mkdirSync(outside);
    const swap = target === "folder"
      ? () => { renameSync(notes, notes + ".old"); symlinkSync(outside, notes, "dir"); }
      : () => {
        const file = join(notes, id(N - 1) + ".md");
        rmSync(file, { force: true });
        symlinkSync(join(outside, "note.md"), file);
      };
    const restore = target === "folder"
      ? () => { rmSync(notes); renameSync(notes + ".old", notes); }
      : () => rmSync(join(notes, id(N - 1) + ".md"));
    const swapAfter = ready => () => { if (!ready()) return false; swap(); return true; };

    const mirror = await during(mirrors.writeMemoryNotesAsync(cfg, rows, { mutationPolicy: policy, maxPerRun: N }), swapAfter(() => count(notes)));
    assert.deepEqual(readdirSync(outside), []);
    assert.ok(mirror.result.errors >= 1);
    assert.ok(mirror.result.written < N);

    restore();
    mirrors.writeMemoryNotes(cfg, rows, { mutationPolicy: policy, maxPerRun: N });
    const linked = () => readFileSync(join(notes, id(0) + ".md"), "utf8").includes('id="graph-links"');
    const graph = await during(writeGraphLinks(cfg, readMemoryNotes(cfg), { mutationPolicy: policy, linkIndex }), swapAfter(linked));
    assert.deepEqual(readdirSync(outside), []);
    assert.ok(graph.result.conflicts.length >= 1);
    assert.ok(graph.result.updated > 0 && graph.result.updated < N);
  });
}

test("N59-G-1 stopping the service ends a running rebuild at the next slice", async () => {
  const { vaultPath, notes } = setup();
  const bridge = service(vaultPath, {}, { watch: true });
  await bridge.start();
  while (!count(notes)) await tick();
  await bridge.stop();
  const written = count(notes);
  assert.ok(written < N, `${written} mirrors`);
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(count(notes), written);
  assert.equal(existsSync(join(vaultPath, "plur1bus/dashboards")), false);
});

test("N59-G-1 graph links stop between two slices", async () => {
  const { notes, cfg } = setup();
  mirrors.writeMemoryNotes(cfg, rows, { mutationPolicy: policy, maxPerRun: N });
  let asked = 0;
  const result = await writeGraphLinks(cfg, readMemoryNotes(cfg), { mutationPolicy: policy, linkIndex, canContinue: () => ++asked < 3 });
  assert.equal(asked, 3);
  assert.ok(result.updated > 0 && result.updated < N);
  assert.equal(count(notes), N);
});

test("N59-G-1 runs on the same vault wait for each other", async () => {
  const { vaultPath, notes, cfg } = setup();
  const other = setup();
  let loads = 0;
  const bridge = service(vaultPath, { loadLanceDbRecords: async () => { loads++; return rows; } });
  const nightly = vault => runSemanticDiscoveryBatches({
    db: { async *scanActiveBatches() { yield rows; }, async search() { return []; } },
    semVaultCfg: { ...cfg, vaultPath: vault }, pool: {}, logger: null, defaultAgentId: "main", mutationPolicy: policy, exportLens: false,
  });
  const open = mirrors.openVaultRun(join(vaultPath, "."));
  await open.enter();
  const runs = [bridge.rebuildDashboards(), nightly(vaultPath)];
  await nightly(other.vaultPath);
  assert.equal(count(other.notes), N, "another vault is not blocked");
  assert.equal(loads, 0);
  assert.equal(count(notes), 0);
  open.close();
  await Promise.all(runs);
  assert.equal(loads, 1);
  assert.equal(count(notes), N);
});

test("N59-G-1 a memory removed during the run gets no mirror again", async () => {
  const { vaultPath, notes, cfg } = setup();
  const archiveDir = makeTempDir("archive-");
  const removed = [id(0), id(N - 1)];
  await during(service(vaultPath).rebuildDashboards(), () => {
    if (!count(notes)) return false;
    // The first already has a mirror, the last does not have one yet.
    const result = mirrors.archiveMemoryNotes(cfg, removed, { mutationPolicy: policy, archiveDir });
    assert.deepEqual([result.archived, result.absent], [1, 1]);
    return true;
  });
  assert.equal(count(notes), N - 2);
  for (const gone of removed) assert.equal(existsSync(join(notes, gone + ".md")), false);
});

/** OpenClaw completes every block that is present with the defaults of the manifest before the plugin sees it. */
function withHostDefaults(value, schema) {
  if (!schema?.properties || !value || typeof value !== "object") return value;
  const filled = { ...value };
  for (const [key, child] of Object.entries(schema.properties)) {
    if (filled[key] === undefined && Object.hasOwn(child, "default")) filled[key] = child.default;
    if (filled[key] !== undefined) filled[key] = withHostDefaults(filled[key], child);
  }
  return filled;
}
const bridgeSchema = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8")).configSchema.properties.obsidianBridge;

test("N60-H-9 the evening review inherits the morning time zone and session under the host's defaults", () => {
  for (const [own, expected] of [
    [{}, ["America/New_York", "current", "silent"]],
    [{ timezone: "Asia/Tokyo", session: "isolated", delivery: "announce" }, ["Asia/Tokyo", "isolated", "announce"]],
  ]) {
    const raw = { morningReview: { timezone: "America/New_York", session: "current", delivery: "silent" }, eveningReview: { enabled: true, ...own } };
    for (const normalize of [normalizeObsidianBridgeConfig, normalizeObsidianControlRoomConfig]) {
      const { timezone, session, delivery } = normalize(withHostDefaults(raw, bridgeSchema)).eveningReview;
      assert.deepEqual([timezone, session, delivery], expected);
    }
  }
});

test("N59-G-4, N60-H-7 the chat discovery uses the configured link threshold", async () => {
  for (const [configured, expected] of [
    [{ semanticThreshold: 0.6, semanticDiscovery: { enabled: true } }, 0.6],
    [{ semanticThreshold: 0.9 }, 0.9],
    [{ semanticThreshold: 0.9, semanticDiscovery: { threshold: 0.85 } }, 0.85],
    [undefined, 0.78],
  ]) {
    const { graphLinks } = withHostDefaults({ graphLinks: configured }, bridgeSchema);
    const memoryCtx = { agentId: "main", workspaceIdentity: "workspace:v1:team", workspaceDir: "/w", userId: "u", conversationPrincipal: "c" };
    // Whether the command links two cards with this score.
    const links = async (score) => {
      const cos = 1 - (1 / score - 1) / 2;
      const cards = [[1, 0], [cos, Math.sqrt(1 - cos * cos)]].map((vector, n) => ({ ...rows[n], vector }));
      const db = { init: async () => true, async *scanActiveBatches() { yield cards; } };
      let prepared;
      const runner = createPlur1busCommandRunner({
        cfg: {}, baseDbPath: "/store", host: createStubHost(), obsidianBridgeCfg: { graphLinks },
        checkArgsLength: () => null, parsePlur1busArgs: command => command.args.split(" "),
        knownPlur1busActions: new Set(["obsidian"]), obsidianActionNames: new Set(), isDestructiveAction: () => false,
        resolveDenialLocale: () => ({ lang: "en" }), resolveCommandLocale: () => ({ lang: "en" }), checkAuth: () => null,
        resolveRegisteredMemoryContext: async () => memoryCtx, workspacePolicyGuard: { decision: () => ({ allowed: true }) },
        pool: { withAuthoritativeReadDb: (_agent, fn) => fn(db) }, vaultFilter: mirrors.mirrorFilter,
        registeredObsidianCommandHandler: async (_tokens, { withSemanticScan, config }) => {
          prepared = await withSemanticScan(scan => prepareSemanticDiscovery({ rawConfig: config, memoryCtx, scan, confirmationStore: new Map() }));
        },
      });
      await runner({ agentId: "main", args: "obsidian semantic-discovery" }, [], {});
      return prepared.plan.entries[rows[0].id].similar.length === 1;
    };
    assert.deepEqual([await links(expected + 0.01), await links(expected - 0.01)], [true, false], String(expected));
  }
});
