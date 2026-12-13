import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin from "../index.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function makeApi(baseDbPath, configOverrides = {}) {
  const noop = () => {};
  return {
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false,
      autoRecall: false,
      neo: { enabled: false },
      obsidianBridge: { enabled: false },
      gc: { enabled: false },
      ...configOverrides,
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    resolvePath: (p) => p,
    registerCommand: noop,
    registerTool(factory) { this._toolFactory = factory; },
    registerService: noop,
    on: noop,
  };
}

describe("model-facing destructive tool auth", () => {
  let baseDbPath;
  let workspaceDir;

  before(() => {
    baseDbPath = makeTempDir("plur1bus-tool-auth-db-");
    workspaceDir = makeTempDir("plur1bus-tool-auth-ws-");
  });

  after(() => {
    rmSync(baseDbPath, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("keeps the tools registered but never applies an unbound model call by default", async () => {
    const api = makeApi(baseDbPath);
    plugin.register(api);
    const tools = api._toolFactory({ agentId: "tool-agent", workspaceDir });
    const forgetTool = tools.find((tool) => tool.name === "memory_forget");
    const knowledgeTool = tools.find((tool) => tool.name === "knowledge_update");

    const forgetResult = await forgetTool.execute("call-1", { memoryId: "11111111-1111-1111-1111-111111111111" });
    const knowledgeResult = await knowledgeTool.execute("call-2", { note: "test" });

    assert.match(forgetResult.content[0].text, /requires an authorized private chat/);
    assert.equal(knowledgeResult.content[0].text, "knowledge_update is unavailable in this context.");
  });

  it("blocks model-facing destructive tools when explicitly disabled", async () => {
    const api = makeApi(baseDbPath, { security: { allowModelDestructiveMemoryOps: false } });
    plugin.register(api);
    const tools = api._toolFactory({ agentId: "tool-agent", workspaceDir });
    const forgetTool = tools.find((tool) => tool.name === "memory_forget");
    const knowledgeTool = tools.find((tool) => tool.name === "knowledge_update");

    const result = await forgetTool.execute("call-3", { memoryId: "11111111-1111-1111-1111-111111111111" });
    const knowledgeResult = await knowledgeTool.execute("call-4", { note: "test" });

    assert.match(result.content[0].text, /allowModelDestructiveMemoryOps=true/);
    assert.match(knowledgeResult.content[0].text, /allowModelDestructiveMemoryOps=true/);
  });
});
