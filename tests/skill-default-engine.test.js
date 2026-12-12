import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { projectSkillWorkshop } from "../lib/control-plane-projection.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
const embedder = () => ({ embedQuery: async () => vector(), embed: async () => vector(), embedPassage: async () => vector(), embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} });

function build({ hostConfig = {}, skillMiner = { enabled: true }, mutate = null } = {}) {
  const stateDir = makeTempDir("sd-state-");
  const baseDbPath = join(makeTempDir("sd-root-"), "lancedb-namespaced");
  const writes = [];
  const runtime = mutate === false ? null : {
    config: {
      current: () => hostConfig,
      mutateConfigFile: async (params) => { writes.push(params); const draft = JSON.parse(JSON.stringify(hostConfig)); params.mutate(draft); return { followUp: { mode: "restart", requiresRestart: true } }; },
    },
  };
  const host = createStubHost({ stateDir, capabilities: { createEmbeddingSelectionMutator: () => async () => ({}) }, config: () => hostConfig, logger: { info() {}, warn() {}, error() {}, debug() {} }, runtime });
  const engine = createEngine(host, {
    baseDbPath,
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, skillMiner,
    temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  }, { internals: { embeddings: embedder() } });
  return { engine, internals: internalsOf(engine), baseDbPath, writes };
}
const workshop = (mode) => ({ plugins: { entries: { "skill-workshop": { enabled: true, config: mode ? { autonomous: { mode } } : {} } } } });

describe("T-B4: dashboard data carries the effective mode", () => {
  it("no entry shows auto/default, not the fail-closed propose", () => {
    const { internals } = build({ hostConfig: {} });
    const data = internals.collectSkillWorkshopDashboard();
    assert.equal(data.hostMode, "auto");
    assert.equal(data.hostModeSource, "default");
    assert.equal(data.autoApply, false, "the display never switches auto-apply on");
    assert.equal(data.skillDefault.notice, "skill-curator-auto");
    assert.equal(data.skillDefault.offer, true);
  });

  it("an explicit propose without sync is the sync-off note; with the miner off case 1 is gone", () => {
    assert.equal(build({ hostConfig: workshop("propose") }).internals.collectSkillWorkshopDashboard().skillDefault.notice, "skill-sync-off");
    assert.equal(build({ hostConfig: workshop("auto"), skillMiner: { enabled: false } }).internals.collectSkillWorkshopDashboard().skillDefault.notice, null);
  });

  it("the S-5 default state shows no note and never turns auto-apply on", () => {
    const state = build({ hostConfig: workshop("propose"), skillMiner: { enabled: true, hostSync: { enabled: true } } });
    const data = state.internals.collectSkillWorkshopDashboard();
    assert.equal(data.skillDefault.notice, null);
    assert.equal(data.autoApply, false);
    assert.equal(data.hostMode, "propose");
  });

  it("explicit auto turns auto-apply on", () => {
    assert.equal(build({ hostConfig: workshop("auto") }).internals.collectSkillWorkshopDashboard().autoApply, true);
  });

  it("the projection keeps the closed fields and maps a missing mode to unknown", () => {
    const projected = projectSkillWorkshop(build({ hostConfig: {} }).internals.collectSkillWorkshopDashboard());
    assert.equal(projected.hostMode, "auto");
    assert.equal(projected.hostModeSource, "default");
    assert.deepEqual(projected.skillDefault, { notice: "skill-curator-auto", offer: true, dismissed: false });
    const bare = projectSkillWorkshop({});
    assert.equal(bare.hostMode, "unknown");
    assert.equal(bare.hostModeSource, "unknown");
    assert.deepEqual(bare.skillDefault, { notice: null, offer: false, dismissed: false });
    const junk = projectSkillWorkshop({ hostMode: "evil", hostModeSource: "x", legacyIgnored: "bogus", skillDefault: { notice: "<b>", offer: true, dismissed: "yes" } });
    assert.equal(junk.hostMode, "unknown");
    assert.equal(junk.legacyIgnored, "invalid");
    assert.deepEqual(junk.skillDefault, { notice: null, offer: false, dismissed: false });
  });

  it("no config handle at all is unknown and gives no note", () => {
    const { internals } = build({ hostConfig: null });
    const data = internals.collectSkillWorkshopDashboard();
    assert.equal(data.hostMode, "unknown");
    assert.equal(data.skillDefault.notice, null);
  });

  it("a legacy key is reported and changes nothing", () => {
    const { internals } = build({ hostConfig: { skills: { workshop: { autonomous: { mode: "propose" } } } } });
    const data = internals.collectSkillWorkshopDashboard();
    assert.equal(data.hostMode, "auto");
    assert.equal(data.legacyIgnored, "propose");
  });
});

describe("T-B1/T-B3: auto-apply stays fail-closed", () => {
  const effective = (hostConfig, skillMiner = { enabled: true }) => build({ hostConfig, skillMiner }).internals.collectSkillWorkshopDashboard().autoApply;
  it("no entry, an entry without a mode, an invalid value and the S-5 default state never switch it on", () => {
    assert.equal(effective({}), false);
    assert.equal(effective({ plugins: { entries: { "skill-workshop": { enabled: true } } } }), false);
    assert.equal(effective(workshop("nonsense")), false);
    assert.equal(effective(workshop("propose"), { enabled: true, hostSync: { enabled: true } }), false);
    assert.equal(effective(workshop("off")), false);
    assert.equal(effective({ plugins: { entries: { "skill-workshop": { enabled: false, config: { autonomous: { mode: "auto" } } } } } }), false);
  });
  it("only an explicit auto does, and the display of the same state is auto without it", () => {
    assert.equal(effective(workshop("auto")), true);
    assert.equal(effective({ skills: { workshop: { autonomous: { mode: "auto" } } } }), true, "the legacy key still gates auto-apply, as before");
    assert.equal(build({ hostConfig: {} }).internals.hostSkillWorkshopEffectiveMode(), "auto");
  });
});

describe("T-B17: nothing writes by itself", () => {
  it("engine build, dashboard collection and a dismissal read never call mutateConfigFile", () => {
    const { internals, writes } = build({ hostConfig: {} });
    internals.collectSkillWorkshopDashboard();
    internals.collectSkillWorkshopDashboard();
    assert.equal(writes.length, 0);
    assert.equal(typeof internals.skillDefaultMutator, "function");
  });

  it("without a host write capability there is no mutator", () => {
    assert.equal(build({ hostConfig: {}, mutate: false }).internals.skillDefaultMutator, null);
  });

  it("the engine mutator writes through the host once, with a restart request", async () => {
    const { internals, writes } = build({ hostConfig: { plugins: { entries: { "memory-lancedb-namespaced": { config: {} } } } } });
    const result = await internals.skillDefaultMutator({ action: "apply", authorized: true, actor: "test" });
    assert.equal(result.code, "restart-announced");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].afterWrite.mode, "restart");
  });
});

describe("T-B17: only a user action reaches the writer (source)", () => {
  it("the mutator is called only by the confirmed chat command and the dashboard action", async () => {
    const { readdirSync, readFileSync: read } = await import("node:fs");
    const callers = [];
    const walk = (dir) => {
      for (const entry of readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel);
        else if (entry.name.endsWith(".js") && /skillDefaultMutator\(/.test(read(new URL(`../${rel}`, import.meta.url), "utf8"))) callers.push(rel);
      }
    };
    for (const dir of ["engine", "lib", "adapter"]) walk(dir);
    assert.deepEqual(callers.sort(), ["adapter/openclaw/register-commands.js", "engine/commands/plur1bus-command.js"]);
  });
  it("the miner and the selftest never import the writer", async () => {
    const { readFileSync: read } = await import("node:fs");
    for (const file of ["lib/jobs/skill-miner.js", "lib/selftest/run-selftest.js"]) {
      assert.equal(/createSkillDefaultMutator/.test(read(new URL(`../${file}`, import.meta.url), "utf8")), false, file);
    }
  });
});
