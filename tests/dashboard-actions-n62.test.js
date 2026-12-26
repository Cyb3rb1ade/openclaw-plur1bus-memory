// Dashboard actions through the registered plugin: the optional Skill Workshop sync, and fields that are too long.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { applyControlUiWriteAction } from "../lib/setup/control-ui-write.js";
import { registerPlur1bus } from "../adapter/openclaw/plugin.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function dashboard(t, { hostSync }) {
  const baseDbPath = makeTempDir("n62-dash-db-");
  const workspaceDir = makeTempDir("n62-dash-ws-");
  const rootDir = join(workspaceDir, "workshop-skills");
  const workshop = createFakeWorkshopHost({ rootDir });
  const draftDir = join(rootDir, ".drafts", "fremder-entwurf-1");
  mkdirSync(draftDir, { recursive: true });
  writeFileSync(join(draftDir, "SKILL.md"), "---\nname: fremder-entwurf\ndescription: x\n---\nText\n");
  const methods = new Map();
  const services = [];
  const stops = [];
  const config = { agents: { list: [{ id: "main", workspace: workspaceDir }] }, plugins: { entries: { "memory-lancedb-namespaced": { config: {} } } } };
  registerPlur1bus({
    config,
    pluginConfig: {
      baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false, autoRecall: false, neo: { enabled: false }, merging: { enabled: false }, gc: { enabled: false },
      obsidianBridge: { enabled: false }, featureCronSetup: { auto: false }, healthWatch: { gatewayLog: false },
      controlUi: { writeActions: "all" }, skillMiner: { enabled: true, ...(hostSync ? { hostSync: { enabled: true } } : {}) },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    runtime: {
      llm: null,
      config: { current: () => config, async mutateConfigFile() { throw new Error("no write expected"); } },
      agent: { resolveAgentWorkspaceDir: () => workspaceDir },
    },
    resolvePath: (value) => value,
    registerCommand() {}, registerCli() {}, registerTool() {},
    registerGatewayMethod(name, handler) { methods.set(name, handler); },
    registerService(service) { services.push(service); },
    on(name, handler) { if (name === "gateway_stop") stops.push(handler); },
  }, { skillWorkshop: workshop.client });
  t.after(async () => {
    await Promise.all(stops.map((stop) => stop({}, {})));
    await Promise.all(services.map((service) => service?.stop?.()));
  });
  const act = async (method, action, payload) => {
    let answer;
    await methods.get(method)({ params: { action, payload }, respond: (_ok, result) => { answer = result; } });
    return answer;
  };
  return { act, workshop, draftDir, workspaceDir };
}

describe("N62-F-9 the Workshop sync reaches the dashboard", () => {
  it("refreshes the state and discards a foreign draft when the option is on", async (t) => {
    const { act, workshop, draftDir } = dashboard(t, { hostSync: true });
    assert.equal((await act("plur1bus.control.action", "skill.sync", { agent: "main" })).code, "skill_sync_done");
    assert.ok(workshop.count("skills.workshop.list") > 0);
    const { createHash } = await import("node:crypto");
    const rev = createHash("sha256").update(readFileSync(join(draftDir, "SKILL.md"), "utf8")).digest("hex");
    const discarded = await act("plur1bus.control.adminAction", "skill.draft.discard", { agent: "main", draft: "fremder-entwurf-1", rev, ack: "discard-draft" });
    assert.equal(discarded.code, "skill_draft_discarded");
    assert.equal(existsSync(draftDir), false);
  });

  it("answers that the option is off without it", async (t) => {
    const { act, workshop } = dashboard(t, { hostSync: false });
    assert.equal((await act("plur1bus.control.action", "skill.sync", { agent: "main" })).code, "skill_sync_off");
    assert.equal(workshop.calls.length, 0);
  });
});

describe("N62-F-10 a value that is too long is refused, not cut off", () => {
  const long = `https://rerank.example/${"a".repeat(300)}/v1`;
  const run = (action, fields, deps) => applyControlUiWriteAction({
    action, form: new URLSearchParams(fields), mode: "all", access: "admin", deps: { logger: { info() {}, warn() {} }, ...deps },
  });

  it("reranker, decision model, inference instance and re-embedding egress", async () => {
    const saved = [];
    const save = async (...args) => { saved.push(args); return { ok: true, code: "added" }; };
    for (const [action, fields, dep] of [
      ["reranker.set", { choice: "remote", baseUrl: long }, "setReranker"],
      ["decision.custom.set", { baseUrl: long }, "decisionAdminAction"],
      ["instance.add", { id: "a", base_url: long }, "instanceAdminAction"],
      ["reembedding.egress.ack", { base_url: long, acknowledge: "yes" }, "acknowledgeReembeddingEgress"],
    ]) {
      assert.deepEqual(await run(action, fields, { [dep]: save }), { ok: false, code: "denied_value" }, action);
    }
    assert.deepEqual(saved, []);
    assert.equal((await run("reranker.set", { choice: "remote", baseUrl: "https://rerank.example/v1" }, { setReranker: save })).ok, true);
    assert.equal(saved[0][1].baseUrl, "https://rerank.example/v1");
  });
});
