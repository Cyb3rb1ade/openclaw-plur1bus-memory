import { test } from "node:test";
import assert from "node:assert/strict";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { createExperienceGate, previewExperienceLevel } from "../lib/setup/experience-levels.js";
import { projectExperienceCard } from "../lib/setup/experience-webui.js";
import { featureLevelNote } from "../lib/telegram-commands/experience-level.js";

const BRIDGE = { vaultPath: "/vault" };

async function exportsFor(experience, agentId, bridge = {}) {
  const raw = { ...(experience ? { experience } : {}), obsidianBridge: { ...BRIDGE, ...bridge } };
  const exported = [];
  const run = createInternalJobBodies({
    cfg: { semanticLens: { enabled: false } },
    host: { logger: { info() {}, warn() {} } },
    obsidianBridgeCfg: raw.obsidianBridge,
    experienceGate: createExperienceGate({ cfg: raw, readRaw: () => raw }),
    pool: { withDb: (_, fn) => fn({}) },
    obsidianServiceMutationPolicy: () => ({}),
    selectSemanticDiscoveryWorkspaces: (_, agent) => [{ workspaceId: "team", agentId: agent, path: "/vault" }],
    runSemanticDiscoveryBatches: async ({ defaultAgentId }) => { exported.push(defaultAgentId); return { processed: 0, skipped: 0 }; },
    formatJsonCommandResult: value => value,
  });
  await run("discover-semantic-links", { input: { commandCtx: { agentId } }, skip: (_reason, reply) => reply });
  return exported.length > 0;
}

test("N56-G-4 the vault export of the link job follows the level of its agent", async () => {
  for (const [experience, expected] of [
    [{ level: "accurate", agents: { eva: "alive" } }, true],
    [{ agents: { eva: "alive" } }, true],
    [{ level: "alive", agents: { eva: "accurate" } }, false],
    [{ level: "alive", agents: { default: "active" } }, false],
    [{ level: "alive" }, true],
    [{ level: "active" }, false],
    [null, true],
  ]) assert.equal(await exportsFor(experience, "eva"), expected, JSON.stringify(experience));
  const alive = { level: "alive" };
  assert.equal(await exportsFor(alive, "eva", { enabled: false }), false);
  assert.equal(await exportsFor(alive, "eva", { graphLinks: { semanticDiscovery: { enabled: false } } }), false);
});

test("N56-G-4 no preview says that a level stops the bridge service", () => {
  const raw = { obsidianBridge: { ...BRIDGE, watch: true }, experience: { level: "alive" } };
  const config = resolveEffectiveConfig(raw);
  for (const level of ["aware", "accurate", "active"]) {
    const preview = previewExperienceLevel(config, level, null, { raw });
    assert.equal(preview.off.includes("obsidianBridge"), false, level);
    assert.ok(preview.unchanged.includes("obsidianBridge"), level);
    assert.ok(preview.off.includes("morningReview"), "the reviews do follow the level");
    for (const row of projectExperienceCard({ rawConfig: raw, config }).scopes) {
      assert.equal(row.previews[level].off.includes("obsidianBridge"), false, `${row.id}/${level}`);
    }
  }
  const lower = { experience: { level: "aware" } };
  const configPath = ["plugins", "entries", "memory-lancedb-namespaced", "config", "obsidianBridge", "enabled"];
  assert.equal(featureLevelNote({ raw: lower, agentId: "main", configPath, enable: true }), "");
  assert.notEqual(featureLevelNote({ raw: raw, agentId: "main", configPath, enable: false }), "");
});
