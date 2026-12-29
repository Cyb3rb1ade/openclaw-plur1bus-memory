/**
 * tests/prompt-paths-n63.test.js
 *
 * N63-E-2 to N63-E-4: a short message and a turn with auto-recall off get their
 * hints from engine/recall/minimal-maintenance.js, every other turn from
 * assemble-prompt-context.js. Both must follow the same time zone and the same
 * experience level. Each case runs through the registered hook.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createMinimalMaintenance } from "../engine/recall/minimal-maintenance.js";
import { createStubHost } from "../lib/host-services.js";
import { runScenario } from "./helpers/golden-prefix-driver.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const PATHS = [
  { name: "a normal message", prompt: "hello again", autoRecall: true },
  { name: "a short message", prompt: "ok", autoRecall: true },
  { name: "auto-recall off", prompt: "hello again", autoRecall: false },
];

function promptFor({ prompt, autoRecall }, config, prepare) {
  return runScenario({
    name: `paths-${prompt}-${autoRecall}`,
    agentId: "golden",
    workspaceKey: "golden",
    memories: [],
    // gc keeps the full maintenance branch registered when auto-recall is off.
    config: { autoRecall, gc: { enabled: true }, temporalContext: { enabled: true }, ...config },
    event: { prompt, messages: [{ role: "user", content: prompt }], sessionId: "paths", runId: "paths-run" },
    ctx: { agentId: "golden", sessionId: "paths", sessionKey: "agent:golden:cli:direct:paths", runId: "paths-run" },
  }, { prepare });
}

function queueKnowledge({ workspaceDir }) {
  mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
  const pending = [0, 1, 2, 3].map((i) => ({
    sourceAgent: "golden", memoryId: `0000000${i}-0000-4000-8000-000000000000`, queuedAt: "2026-01-14T00:00:00.000Z",
    reason: "schicht15-store-pending", category: "fact", importance: 0.9,
  })).map((entry) => ({ key: `${entry.sourceAgent}:${entry.memoryId}`, ...entry }));
  writeFileSync(join(workspaceDir, ".adaptive-learning", "knowledge-pending.json"), JSON.stringify({ pending }));
}

describe("time zone and level on every prompt path", () => {
  for (const path of PATHS) {
    // The frozen clock stands at 2026-01-15 12:00 UTC.
    it(`${path.name}: both time blocks use the configured timezone`, async () => {
      const text = await promptFor(path, { timezone: "Pacific/Auckland" });
      assert.match(text, /Current time: 2026-01-16 01:00 Pacific\/Auckland \(UTC 2026-01-15 12:00\)/);
      assert.match(text, /Current local time: 2026-01-16 01:00 \(Pacific\/Auckland\)/);
    });

    it(`${path.name}: without a timezone the time block stays as it was`, async () => {
      assert.match(await promptFor(path, {}), /Current time: 2026-01-15 13:00 Europe\/Zurich \(UTC 2026-01-15 12:00\)/);
    });

    it(`${path.name}: the knowledge reminder follows the level`, async () => {
      const at = (level) => promptFor(path, { schicht15: {}, experience: { level } }, queueKnowledge);
      assert.doesNotMatch(await at("accurate"), /<knowledge-update-reminder>/);
      assert.match(await at("active"), /<knowledge-update-reminder>/);
    });
  }

  it("a turn the caller classified as a user turn keeps its hints on the short path", async () => {
    const maintain = createMinimalMaintenance({
      host: createStubHost(),
      automaticWorkspacePolicyDecision: () => ({ allowed: true }),
      buildMaintenanceNudges: () => ({ knowledgeNudge: "", conflictNudge: "" }),
      pool: {},
      resolveCommandLocaleRecall: () => ({ lang: "en", tone: "default" }),
      stateDir: makeTempDir("plur1bus-paths-state-"),
    });
    const hookCtx = { agentId: "a", workspaceDir: makeTempDir("plur1bus-paths-ws-"), sessionKey: "agent:a:cli:direct:promotion-team" };
    const names = async (opts) => (await maintain({ prompt: "ok" }, hookCtx, opts)).blocks.map((block) => block.name);
    assert.deepEqual(await names({ agentContext: { origin: "user", background: false } }), ["time"]);
    assert.deepEqual(await names({ agentContext: { origin: "system", background: true } }), []);
    assert.deepEqual(await names({}), []);
  });
});
