import { describe, it } from "node:test";
import assert from "node:assert";
import { readFileSync, rmSync } from "node:fs";
import plugin from "../index.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const EXPECTED_TOOL_NAMES = [
  "knowledge_update",
  "memory_expand",
  "memory_forget",
  "memory_recall",
  "memory_search",
  "memory_store",
];

function makeMockApi(baseDbPath) {
  const noop = () => {};
  const registrations = [];
  return {
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      obsidianBridge: { enabled: false },
      autoCapture: false,
      autoRecall: false,
      neo: { enabled: false },
      gc: { enabled: false },
      emotion: { t3: { enabled: false } },
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    resolvePath: (p) => p,
    registerCommand: noop,
    registerService: noop,
    on: noop,
    registerTool(tool, options) {
      registrations.push({ tool, options });
    },
    _registrations: registrations,
  };
}

describe("tool registration metadata", () => {
  it("declares PLUR1BUS factory tool names for OpenClaw allowlist discovery", () => {
    const baseDbPath = makeTempDir("plur1bus-tool-meta-");
    try {
      const api = makeMockApi(baseDbPath);
      plugin.register(api);

      const registration = api._registrations.find((entry) => typeof entry.tool === "function");
      assert.ok(registration, "expected PLUR1BUS to register a context-bound tool factory");
      assert.deepEqual(
        [...(registration.options?.names || [])].sort(),
        EXPECTED_TOOL_NAMES,
      );
      const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
      assert.deepEqual([...manifest.contracts.tools].sort(), EXPECTED_TOOL_NAMES);
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
    }
  });

  it("omits memory_expand from the host factory and discovery names when disabled", () => {
    const api = makeMockApi(makeTempDir("plur1bus-tool-meta-disabled-"));
    api.pluginConfig.recall = { expandTool: { enabled: false } };
    plugin.register(api);
    const registration = api._registrations.find(entry => typeof entry.tool === "function");
    const expected = EXPECTED_TOOL_NAMES.filter(name => name !== "memory_expand");
    assert.deepEqual([...registration.options.names].sort(), expected);
    assert.deepEqual(registration.tool({ agentId: "main", workspaceDir: api.pluginConfig.baseDbPath }).map(tool => tool.name).sort(), expected);
  });
});
