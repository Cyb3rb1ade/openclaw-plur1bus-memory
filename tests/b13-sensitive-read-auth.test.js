import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin from "../index.js";
import { isDestructiveAction } from "../lib/command-origin.js";
import { toggleFeature, withConfigLock } from "../lib/telegram-commands/feature-toggle.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { readRuntimeSources } from "./helpers/runtime-sources.js";

const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return typeof value === "string" ? value.toLowerCase() : undefined; },
  normalizeMessageChannel(value) { return typeof value === "string" ? value.toLowerCase() : undefined; },
});

function register({ commandRuntimeHooks, handleObsidianBridgeCommand, config = {} } = {}) {
  const baseDbPath = makeTempDir("plur1bus-b13-read-auth-");
  const commands = [];
  const noop = () => {};
  plugin.register({
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false,
      autoRecall: false,
      neo: { enabled: true },
      obsidianBridge: { enabled: false },
      security: { allowedUserIds: ["owner"] },
      ...config,
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    runtime: { agent: { async resolveAgentWorkspaceDir() { return baseDbPath; } } },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerTool: noop,
    registerService: noop,
    on: noop,
  }, { importRouting: async () => routingCapability, commandRuntimeHooks, handleObsidianBridgeCommand });
  return { baseDbPath, commands };
}

const intruder = {
  workspaceKey: "ws",
  agentId: "agent-a",
  senderId: "intruder",
  userId: "intruder",
  chatId: "group-a",
  chatType: "group",
  channel: "telegram",
  accountId: "default",
  sessionKey: "agent:agent-a:telegram:group:group-a",
  from: "telegram:group:group-a",
  to: "telegram:group:group-a",
  getCurrentConversationBinding: () => null,
};
const owner = {
  ...intruder,
  senderId: "owner",
  userId: "owner",
  chatId: "owner-dm",
  chatType: "private",
  sessionKey: "agent:agent-a:telegram:direct:owner-dm",
  from: "telegram:direct:owner-dm",
  to: "telegram:direct:owner-dm",
};

const directReads = [["memory", "project"], ["state", ""], ["wiki", "project"], ["speaker", "list"], ["speaker", "proposals"], ["plur1bus_critical", ""]];
const plur1busReads = ["start", "temperament", "persona", "skills review", "skills list", "skills show proposal-id", "skills host", "reminders list", "reminders show reminder-id", "curation", "memory origin record-id", "memory explain record-id", "memory overlays", "memory overlay", "memory contradictions", "memory doctor", "recall why record-id", "origin trace record-id", "behavior show", "behavior candidates", "behavior explain record-id", "embeddings", "dreaming", "status", "doctor", "state", "critical"];

const ACTION_FIXTURES = [
  ["public-help", ""], ["public-help", "help"], ["public-help", "unknown"],
  ["public-help", "skills bogus"], ["public-help", "critical bogus"], ["public-help", "neo bogus"], ["public-help", "recall bogus"], ["public-help", "origin bogus"], ["public-help", "persona bogus"], ["public-help", "behavior bogus"], ["public-help", "reminders bogus"], ["public-help", "curation bogus"],
  ["sensitive-read", "start"], ["sensitive-read", "temperament"], ["sensitive-read", "persona"],
  ["sensitive-read", "critical"],
  ["sensitive-read", "skills review"], ["sensitive-read", "skills list"], ["sensitive-read", "skills show proposal-id"], ["sensitive-read", "skills host"],
  ["sensitive-read", "reminder list"], ["sensitive-read", "reminder show reminder-id"], ["sensitive-read", "reminder help"],
  ["sensitive-read", "reminders list"], ["sensitive-read", "reminders show reminder-id"], ["sensitive-read", "reminders help"],
  ["sensitive-read", "status"], ["sensitive-read", "doctor"], ["sensitive-read", "state"],
  ["sensitive-read", "curation"], ["sensitive-read", "curation conflicts"], ["sensitive-read", "curation stale"], ["sensitive-read", "curation promoted"],
  ["sensitive-read", "memory origin record-id"], ["sensitive-read", "memory explain record-id"], ["sensitive-read", "memory overlays"], ["sensitive-read", "memory overlay"], ["sensitive-read", "memory contradictions"], ["sensitive-read", "memory doctor"],
  ["sensitive-read", "recall why record-id"], ["sensitive-read", "origin trace record-id"],
  ["sensitive-read", "behavior show"], ["sensitive-read", "behavior candidates"], ["sensitive-read", "behavior explain record-id"],
  ["sensitive-read", "embeddings"], ["sensitive-read", "dreaming"], ["sensitive-read", "neo workspaces migrate --dry-run"],
  ["destructive", "setup safe"], ["destructive", "enable"], ["destructive", "disable"], ["destructive", "forget record-id"], ["destructive", "correct record-id text"],
  ["destructive", "review-op proposal-id"], ["destructive", "review-op confirm token"], ["destructive", "review-op reject proposal-id"],
  ["destructive", "critical accept 9a018"], ["destructive", "critical reject 9a018"], ["destructive", "critical edit 9a018"], ["destructive", "critical show 9a018"],
  ["destructive", "temperament calm"], ["destructive", "persona regenerate"], ["destructive", "persona accept"],
  ["destructive", "skills approve proposal-id"], ["destructive", "skills reject proposal-id"], ["destructive", "skills confirm 00000000-0000-4000-8000-000000000001"],
  ["destructive", "curation merges list"], ["destructive", "curation merges preview id"], ["destructive", "curation merges accept token"], ["destructive", "curation merges reject id"],
  ["destructive", "curation resolve record-id keep"], ["destructive", "curation apply-conflict record-id"], ["destructive", "curation drop-injected"], ["destructive", "curation confirm 00000000-0000-4000-8000-000000000001"],
  ["destructive", "reminder cancel reminder-id"], ["destructive", "reminders delete reminder-id"],
  ["destructive", "memory promote record-id"], ["destructive", "memory demote record-id"], ["destructive", "memory prune record-id"], ["destructive", "memory tombstone record-id"], ["destructive", "memory disable-overlay record-id"], ["destructive", "memory supersede-overlay record-id"],
  ["destructive", "behavior promote record-id"], ["destructive", "behavior demote record-id"], ["destructive", "behavior prune record-id"], ["destructive", "neo workspaces migrate"],
  ["internal-cron", "internal gc-run"],
  ["B14-obsidian", "obsidian help"], ["B14-obsidian", "conflicts"], ["B14-obsidian", "cron"], ["B14-obsidian", "dashboards"], ["B14-obsidian", "evening"], ["B14-obsidian", "evening-review"], ["B14-obsidian", "morning"], ["B14-obsidian", "morning-review"], ["B14-obsidian", "review"],
];

describe("B13 sensitive command-read authorization matrix", () => {
  it("classifies every non-Obsidian dispatched action explicitly", () => {
    // PR-03f (engine-extraction M1a) moved the /plur1bus dispatcher out of
    // index.js into engine/commands/plur1bus-command.js; the scan spans both
    // so every dispatched action stays classified, not just the ones still
    // textually present in index.js. Task 13b: register() is
    // adapter/openclaw/plugin.js + engine/create-engine.js now, so those two
    // replace index.js (the entry shell) in the scan.
    const { adapter, engine } = readRuntimeSources();
    const source = adapter.plugin + engine.createEngine + engine.plur1busCommand;
    const observed = new Set([...source.matchAll(/if \(action(?:Key)? === "([a-z-]+)"/g)].map((match) => match[1]));
    const classes = {
      "public-help": new Set(),
      "sensitive-read": new Set(["behavior", "curation", "doctor", "dreaming", "embeddings", "memory", "origin", "persona", "recall", "reminder", "reminders", "skills", "start", "state", "status", "temperament", "neo", "critical", "workspace"]),
      destructive: new Set(["setup", "enable", "disable", "forget", "review-op", "correct", "migrate-legacy-shared", "level"]),
      "internal-cron": new Set(["internal"]),
      "B14-obsidian": new Set(["obsidian", "conflicts", "cron", "dashboards", "evening", "evening-review", "morning", "morning-review", "review"]),
      // 7.27.0 media space: only with `mediaSpace.enabled`; the branch runs its own checkAuth (read) and human-turn plus destructive check (run, reconcile).
      "media-own-auth": new Set(["media"]),
    };
    for (const action of observed) {
      const matches = Object.values(classes).filter((actions) => actions.has(action));
      assert.equal(matches.length, 1, `${action} must have exactly one dispatch class`);
    }
    assert.ok(observed.size > 15, "test must inspect the real dispatcher, not an independent literal list");
  });

  it("keeps public help and B14 delegation ahead of the general Neo store", () => {
    // PR-03f moved the dispatcher body into engine/commands/plur1bus-command.js;
    // index.js keeps only the `const runPlur1busCommand = createPlur1busCommandRunner({…})`
    // binding, so every anchor below now lives in the engine module. The
    // ordering claims are unchanged.
    const source = readRuntimeSources().engine.plur1busCommand;
    const dispatcher = source.indexOf("return async function runPlur1busCommand");
    const generalStoreAt = source.indexOf("const commandStore = getNeoStore({", source.indexOf("const cronInternal", dispatcher));
    assert.ok(source.indexOf('actionKey === "obsidian"', dispatcher) < generalStoreAt);
    assert.ok(source.indexOf("handleObsidianBridgeCommand", dispatcher) < generalStoreAt);
    assert.ok(source.indexOf('actionKey === "skills" && !["review"', dispatcher) < generalStoreAt);
    assert.ok(source.indexOf('actionKey === "neo" && !(subKey === "workspaces"', dispatcher) < generalStoreAt);
  });

  it("authorizes direct handlers before I/O locale resolution and preserves runtime LLM identity", () => {
    // PR-03g (engine-extraction M1a) moved the six user-facing command bodies
    // and their registration out of index.js into
    // adapter/openclaw/register-commands.js; all three markers left index.js
    // (1 -> 0 each), so the scan follows them. The block sits six columns
    // further left there, which is why the end marker carries 2 spaces instead of 8.
    // The body of /speaker stands in runSpeakerCommand, its handler only turns errors into a reply.
    const source = readRuntimeSources().adapter.commands;
    for (const marker of ["const runStatusCommand", "const runSpeakerCommand", "const runMemoryCommand", "const runCriticalCommand"]) {
      const start = source.indexOf(marker);
      const end = source.indexOf("\n  };", start);
      const handler = source.slice(start, end);
      assert.ok(handler.indexOf("resolveRegisteredMemoryContext") < handler.indexOf("resolveCommandLocale"), marker);
      assert.ok(handler.indexOf("checkAuth(memoryCtx") < handler.indexOf("resolveCommandLocale"), marker);
    }
    assert.doesNotMatch(source, /memoryCtx:\s*\{[^}]*runtimeContext\.llm/s);
    assert.doesNotMatch(source, /isAuthorized\([^,]+,\s*cfg,\s*\{[^}]*runtimeLlm/);
  });

  it("denies every data-bearing direct and /plur1bus read before dispatch", async () => {
    const effects = { neo: 0, pool: 0, dbInit: 0, embed: 0, locale: 0, llm: 0 };
    const { baseDbPath, commands } = register({ commandRuntimeHooks: {
      onNeoStore: () => { effects.neo++; },
      onPoolAcquire: () => { effects.pool++; },
      onDbInit: () => { effects.dbInit++; },
      onEmbed: () => { effects.embed++; },
      onLocale: () => { effects.locale++; },
      onLlmCallContext: () => { effects.llm++; },
    } });
    try {
      for (const [name, args] of directReads) {
        const command = commands.find((item) => item.name === name);
        assert.ok(command, `/${name} registered`);
        const result = await command.handler({ ...intruder, args });
        assert.match(result.text, /allowedUserIds|Not authorized/, `/${name} ${args}`);
      }
      const command = commands.find((item) => item.name === "plur1bus");
      for (const args of plur1busReads) {
        const result = await command.handler({ ...intruder, args });
        assert.match(result.text, /allowedUserIds|Not authorized/, `/plur1bus ${args}`);
      }
      assert.deepEqual(effects, { neo: 0, pool: 0, dbInit: 0, embed: 0, locale: 0, llm: 0 });
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
    }
  });

  it("keeps allowlisted direct and /plur1bus reads available", async () => {
    const { baseDbPath, commands } = register();
    try {
      for (const [name, args] of [["memory", "project"], ["wiki", "project"], ["speaker", "list"]]) {
        const result = await commands.find((item) => item.name === name).handler({ ...owner, args });
        assert.doesNotMatch(result.text, /allowedUserIds|Not authorized/, `/${name}`);
      }
      const result = await commands.find((item) => item.name === "plur1bus").handler({ ...owner, args: "skills review" });
      assert.doesNotMatch(result.text, /allowedUserIds|Not authorized/);
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
    }
  });

  it("keeps every recognized unknown subcommand public without invoking a data branch", async () => {
    const { baseDbPath, commands } = register();
    try {
      const command = commands.find((item) => item.name === "plur1bus");
      for (const args of ["persona bogus", "behavior bogus", "reminders bogus", "reminder bogus", "skills bogus", "neo bogus", "recall bogus", "origin bogus", "curation bogus"]) {
        const result = await command.handler({ ...intruder, args });
        assert.doesNotMatch(result.text, /allowedUserIds|Not authorized/, args);
      }
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
    }
  });

  it("uses only canonical workspace fields for the general Neo store", () => {
    // PR-03f: the general Neo store lives in the moved dispatcher body.
    const source = readRuntimeSources().engine.plur1busCommand;
    const start = source.indexOf("const commandStore = getNeoStore({", source.indexOf("const cronInternal"));
    const store = source.slice(start, source.indexOf("});", start) + 3);
    assert.match(store, /workspaceDir: memoryCtx\?\.workspaceDir \|\| ""/);
    // No explicit key at all: the store is resolved from the host-resolved
    // workspace path exactly like the hooks resolve theirs (7.12.19).
    assert.doesNotMatch(store, /workspaceKey:/);
    assert.doesNotMatch(store, /commandCtx\.workspace(Key|Dir)/);
  });

  it("executes every dispatcher action/subcommand fixture in exactly one class", async () => {
    const effects = { neo: [], pool: 0, dbInit: 0, embed: 0, locale: 0, llm: [] };
    const { baseDbPath, commands } = register({
      commandRuntimeHooks: {
        onNeoStore: (effect) => effects.neo.push(effect),
        onPoolAcquire: () => { effects.pool++; },
        onDbInit: () => { effects.dbInit++; },
        onEmbed: () => { effects.embed++; },
        onLocale: () => { effects.locale++; },
        onLlmCallContext: (context) => effects.llm.push(context),
      },
    });
    const command = commands.find((item) => item.name === "plur1bus");
    const runtimeLlm = { async complete() { throw new Error("LLM must not run"); } };
    try {
      for (const [classification, args] of ACTION_FIXTURES) {
        const ctx = classification === "internal-cron"
          ? { agentId: "agent-a", channel: "cron" }
          : classification === "B14-obsidian"
            ? owner
            : intruder;
        const before = { neo: effects.neo.length, pool: effects.pool, dbInit: effects.dbInit, embed: effects.embed, locale: effects.locale, llm: effects.llm.length };
        const result = await command.handler({ ...ctx, args, runtimeContext: { llm: runtimeLlm } });
        if (classification === "sensitive-read" || classification === "destructive") {
          assert.match(result.text, /allowedUserIds|Not authorized/, args);
        } else {
          assert.doesNotMatch(result.text, /allowedUserIds|Not authorized/, args);
        }
        const delta = {
          neo: effects.neo.slice(before.neo), pool: effects.pool - before.pool, dbInit: effects.dbInit - before.dbInit,
          embed: effects.embed - before.embed, locale: effects.locale - before.locale, llm: effects.llm.length - before.llm,
        };
        if (classification === "public-help" || classification === "sensitive-read" || classification === "destructive") {
          assert.deepEqual(delta, { neo: [], pool: 0, dbInit: 0, embed: 0, locale: 0, llm: 0 }, `${args} must do no data-bearing work`);
        }
        if (classification === "B14-obsidian") {
          assert.ok(delta.neo.every((effect) => effect.purpose === "obsidian"), `${args} must not construct the general store`);
        }
      }
      assert.ok(ACTION_FIXTURES.some(([classification, args]) => classification === "public-help" && args), "public help must include non-empty input");
      assert.equal(effects.pool, 0, "denied/public dispatch must not acquire a DB pool");
      assert.equal(effects.dbInit, 0, "denied/public dispatch must not initialize a DB");
      assert.equal(effects.embed, 0, "denied/public dispatch must not embed");
      assert.equal(effects.llm.length, 0, "denied/public dispatch must not call an LLM");
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
    }
  });

  it("delegates B14 aliases without eagerly constructing either Neo store", async () => {
    const effects = [];
    const { baseDbPath, commands } = register({
      commandRuntimeHooks: { onNeoStore: (effect) => effects.push(effect) },
      handleObsidianBridgeCommand: async () => ({ text: "B14 registered handler reached" }),
    });
    try {
      const result = await commands.find((item) => item.name === "plur1bus").handler({ ...owner, args: "obsidian help" });
      assert.equal(result.text, "B14 registered handler reached");
      assert.deepEqual(effects, []);
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
    }
  });

  it("passes the exact registered runtime LLM only to its downstream call context", async () => {
    const contexts = [];
    const { baseDbPath, commands } = register({
      config: { merging: { enabled: true } },
      commandRuntimeHooks: { onLlmCallContext: (context) => contexts.push(context) },
    });
    const workspaceDir = makeTempDir("plur1bus-b13-runtime-llm-");
    const runtimeLlm = { async complete() { return "- concise\n- helpful\n- warm"; } };
    const owner = { ...intruder, senderId: "owner", userId: "owner", chatId: "owner-dm", chatType: "private" };
    try {
      const result = await commands.find((item) => item.name === "plur1bus").handler({ ...owner, args: "persona regenerate", workspaceDir, runtimeContext: { llm: runtimeLlm } });
      assert.match(result.text, /Persona profile generated|Persona-Profil erzeugt/);
      assert.equal(contexts.length, 1);
      assert.equal(contexts[0].runtimeLlm, runtimeLlm);
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("keeps denied and public paths away from the supplied runtime LLM capability", async () => {
    const { baseDbPath, commands } = register();
    let calls = 0;
    const runtimeLlm = { async complete() { calls++; return "unexpected"; } };
    try {
      const command = commands.find((item) => item.name === "plur1bus");
      for (const args of ["memory origin record-id", "reminders bogus", "persona bogus", "behavior bogus"]) {
        await command.handler({ ...intruder, args, runtimeContext: { llm: runtimeLlm } });
      }
      assert.equal(calls, 0);
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
    }
  });

  it("N28-1-4: classifies skills confirm as destructive and blocks intruder even without workspaceDir", async () => {
    assert.equal(isDestructiveAction("skills", "confirm", ["skills", "confirm", "tok"]), true);
    const effects = { neo: 0, locale: 0 };
    const { baseDbPath, commands } = register({
      commandRuntimeHooks: {
        onNeoStore: () => { effects.neo++; },
        onLocale: () => { effects.locale++; },
      },
    });
    try {
      const command = commands.find((item) => item.name === "plur1bus");
      const result = await command.handler({ ...intruder, workspaceDir: "", args: "skills confirm 00000000-0000-4000-8000-000000000001" });
      assert.match(result.text, /allowedUserIds|Not authorized/);
      assert.deepEqual(effects, { neo: 0, locale: 0 });
    } finally {
      rmSync(baseDbPath, { recursive: true, force: true });
    }
  });

  it("N28-1-3: openclaw.json writers preserve 0o600 permissions and redact paths and raw JSON errors", async (t) => {
    const dir = makeTempDir("plur1bus-n28-1-3-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const secretMarker = "sk-live-secret-token-99999";
    const missingPath = join(dir, "missing-secret-openclaw.json");

    // Missing config path must never leak host path in toggleFeature error.
    const missing = toggleFeature("autoRecall", true, { configPath: missingPath, lang: "en" });
    assert.equal(missing.ok, false);
    assert.doesNotMatch(missing.error, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(missing.error, /missing-secret-openclaw\.json/);

    // Lock contention must redact lock file path.
    const configPath = join(dir, "openclaw.json");
    writeFileSync(configPath, JSON.stringify({
      plugins: { entries: { "memory-lancedb-namespaced": { config: { autoRecall: false } } } },
    }, null, 2), { mode: 0o600 });
    const lockContention = withConfigLock(configPath, () => withConfigLock(configPath, () => ({ ok: true }), { lang: "en" }), { lang: "en" });
    assert.equal(lockContention.ok, false);
    assert.doesNotMatch(lockContention.error, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // Toggle write must keep 0o600 mode on POSIX.
    const toggled = toggleFeature("autoRecall", true, { configPath, lang: "en" });
    assert.equal(toggled.ok, true);
    if (process.platform !== "win32") {
      assert.equal(statSync(configPath).mode & 0o777, 0o600, "toggleFeature must write openclaw.json with 0o600");
    }

    // Malformed JSON must never leak raw JSON snippet or host path in toggleFeature.
    writeFileSync(configPath, `{"secret":"${secretMarker}", broken`, { mode: 0o600 });
    const malformed = toggleFeature("autoRecall", false, { configPath, lang: "en" });
    assert.equal(malformed.ok, false);
    assert.doesNotMatch(malformed.error, new RegExp(secretMarker));
    assert.doesNotMatch(malformed.error, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // /plur1bus temperament and /plur1bus setup safe must write with 0o600 and redact malformed JSON errors.
    const prevConfigPath = process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    t.after(() => {
      if (prevConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
      else process.env.OPENCLAW_CONFIG_PATH = prevConfigPath;
    });
    const { baseDbPath, commands } = register({ config: { security: { allowedUserIds: ["owner"], allowChatConfigCommands: true } } });
    t.after(() => rmSync(baseDbPath, { recursive: true, force: true }));
    const command = commands.find((item) => item.name === "plur1bus");

    const badTemp = await command.handler({ ...owner, args: "temperament warm" });
    assert.doesNotMatch(badTemp.text, new RegExp(secretMarker));
    assert.doesNotMatch(badTemp.text, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    const badSetup = await command.handler({ ...owner, args: "setup safe" });
    assert.doesNotMatch(badSetup.text, new RegExp(secretMarker));
    assert.doesNotMatch(badSetup.text, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    writeFileSync(configPath, JSON.stringify({
      plugins: { entries: { "memory-lancedb-namespaced": { config: {} } } },
    }, null, 2), { mode: 0o600 });
    if (process.platform !== "win32") chmodSync(configPath, 0o600);

    const okTemp = await command.handler({ ...owner, args: "temperament warm" });
    assert.match(okTemp.text, /Temperament/i);
    if (process.platform !== "win32") {
      assert.equal(statSync(configPath).mode & 0o777, 0o600, "temperament must preserve 0o600");
    }
    const okSetup = await command.handler({ ...owner, args: "setup safe" });
    assert.doesNotMatch(okSetup.text, /^❌/);
    if (process.platform !== "win32") {
      assert.equal(statSync(configPath).mode & 0o777, 0o600, "setup safe must preserve 0o600");
    }
    assert.ok(JSON.parse(readFileSync(configPath, "utf8")).plugins?.entries?.["memory-lancedb-namespaced"]);
  });
});
