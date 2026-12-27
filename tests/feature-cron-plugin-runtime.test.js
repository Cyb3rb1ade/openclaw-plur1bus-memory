import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, it } from "node:test";

import {
  FEATURE_CRON_GATEWAY_METHOD,
  createFeatureCronGatewayHandler,
  executeFeatureCronCli,
  loadOpenClawGatewayRuntime,
  parseFeatureCronRunnerArgs,
  registerFeatureCronNativeDispatch,
  PLUGIN_COMMAND_GATEWAY_METHOD,
  PLUGIN_COMMAND_CLI_COMMAND,
  validatePluginCommandRequest,
  executePluginCommandCli,
  validateFeatureCronRequest,
  loadOpenClawPluginSdkRuntime,
  listPluginPublicArtifacts,
} from "../lib/setup/feature-cron-plugin-runtime.js";
import { runFeatureCronRunner } from "../scripts/run-feature-cron.mjs";
import { makeTempDir } from "./helpers/temp-dir.js";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { discordAccountId } from "../lib/setup/feature-cron-plan.js";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

function responseCapture() {
  const calls = [];
  return {
    calls,
    respond(...args) { calls.push(args); },
  };
}

function fakeProgram() {
  const command = {
    description() { return this; },
    requiredOption() { return this; },
    action(handler) { this.handler = handler; return this; },
  };
  return {
    command(name) { command.name = name; return command; },
    commandDefinition: command,
  };
}

describe("PLUR1BUS feature-cron plugin runtime", () => {
  it("parses only the exact runner CLI shape without accepting carrier commands", () => {
    assert.deepStrictEqual(
      parseFeatureCronRunnerArgs(["--agent", "agent-a", "--feature", "afterthought"]),
      { agentId: "agent-a", feature: "afterthought" },
    );
    for (const argv of [
      ["--agent", "agent-a"],
      ["--feature", "afterthought"],
      ["--agent", "agent-a", "--feature", "afterthought", "--message", "/custom"],
      ["--agent", "agent-a", "--agent", "agent-b", "--feature", "afterthought"],
    ]) {
      assert.throws(() => parseFeatureCronRunnerArgs(argv), /runner arguments/i);
    }
  });

  it("accepts only the exact shipped features and safe agent ids", () => {
    assert.deepStrictEqual(validateFeatureCronRequest({ agentId: "agent-a", feature: "gc-run" }), {
      agentId: "agent-a",
      feature: "gc-run",
    });
    for (const params of [
      { agentId: "../prod", feature: "gc-run" },
      { agentId: "agent-a", feature: "custom" },
      { agentId: "agent-a", feature: "gc-run", command: "/custom" },
      null,
    ]) {
      assert.throws(() => validateFeatureCronRequest(params), /feature cron request|agent|unknown/i);
    }
  });

  // Operator-Pfad: die Chat-Kommandos waren nur ueber einen angebundenen Kanal
  // erreichbar. Mit runOperatorCommand registriert das Modul zusaetzlich den
  // RPC plur1bus.command.run und das CLI plur1bus-command — ohne bleibt alles
  // wie bisher (der Test darunter zaehlt dann weiterhin genau einen RPC).
  it("registers the operator command RPC and CLI only when a runner is supplied", () => {
    const gateway = [];
    const clis = [];
    registerFeatureCronNativeDispatch({
      api: {
        registerGatewayMethod(method, handler, options) { gateway.push({ method, handler, options }); },
        registerCli(registrar, options) { clis.push({ registrar, options }); },
      },
      runFeatureCommand: async () => ({ text: "NO_REPLY" }),
      runOperatorCommand: async () => ({ text: "ok" }),
    });
    const methods = gateway.map((g) => g.method);
    assert.ok(methods.includes(PLUGIN_COMMAND_GATEWAY_METHOD));
    assert.equal(gateway.find((g) => g.method === PLUGIN_COMMAND_GATEWAY_METHOD).options.scope, "operator.write");
    assert.ok(clis.some((c) => c.options.descriptors[0].name === PLUGIN_COMMAND_CLI_COMMAND));
  });

  it("validates the operator command request strictly", () => {
    const ok = validatePluginCommandRequest({ agentId: "main", sessionKey: "agent:main:telegram:default:direct:1", command: " /memory heute " });
    assert.deepStrictEqual(ok, { agentId: "main", sessionKey: "agent:main:telegram:default:direct:1", command: "/memory heute" });
    assert.throws(() => validatePluginCommandRequest({ agentId: "main", sessionKey: "s", command: "memory" }), /invalid PLUR1BUS command/);
    assert.throws(() => validatePluginCommandRequest({ agentId: "main", command: "/x" }), /fields/);
    assert.throws(() => validatePluginCommandRequest({ agentId: "main", sessionKey: "s", command: "/x", extra: 1 }), /fields/);
    // 7.12.24: optionales locale, streng validiert
    assert.deepStrictEqual(
      validatePluginCommandRequest({ agentId: "main", sessionKey: "s", command: "/x", locale: " de " }),
      { agentId: "main", sessionKey: "s", command: "/x", locale: "de" },
    );
    assert.equal(Object.hasOwn(validatePluginCommandRequest({ agentId: "main", sessionKey: "s", command: "/x" }), "locale"), false);
    assert.throws(() => validatePluginCommandRequest({ agentId: "main", sessionKey: "s", command: "/x", locale: "deutsch" }), /locale/);
    assert.throws(() => validatePluginCommandRequest({ agentId: "main", sessionKey: "s", command: "/x", locale: "" }), /locale/);
    assert.throws(() => validatePluginCommandRequest({ agentId: "main", sessionKey: "", command: "/x" }), /session/);
  });

  it("runs the operator command through exactly one RPC call and prints only the text", async () => {
    const calls = [];
    let output = "";
    const reply = await executePluginCommandCli({
      agentId: "main",
      sessionKey: "agent:main:telegram:default:direct:10000002",
      command: "/plur1bus_status",
      callGateway: async (...args) => { calls.push(args); return { reply: { text: "Status: ok" } }; },
      write: (chunk) => { output += chunk; },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], PLUGIN_COMMAND_GATEWAY_METHOD);
    assert.deepStrictEqual(calls[0][2], { agentId: "main", sessionKey: "agent:main:telegram:default:direct:10000002", command: "/plur1bus_status" });
    assert.deepStrictEqual(calls[0][3], { progress: false, scopes: ["operator.write"] });
    assert.deepStrictEqual(reply, { text: "Status: ok" });
    assert.equal(output, "Status: ok\n");
  });

  it("registers one write-scoped RPC and one lazy root CLI capability", () => {
    const gateway = [];
    const clis = [];
    registerFeatureCronNativeDispatch({
      api: {
        registerGatewayMethod(method, handler, options) { gateway.push({ method, handler, options }); },
        registerCli(registrar, options) { clis.push({ registrar, options }); },
      },
      runFeatureCommand: async () => ({ text: "NO_REPLY" }),
    });
    assert.equal(gateway.length, 1);
    assert.equal(gateway[0].method, FEATURE_CRON_GATEWAY_METHOD);
    assert.deepStrictEqual(gateway[0].options, { scope: "operator.write" });
    assert.equal(clis.length, 1);
    assert.deepStrictEqual(clis[0].options.descriptors.map(({ machineOutput, ...descriptor }) => descriptor), [{
      name: "plur1bus-feature-cron",
      description: "Run one PLUR1BUS feature cron without an agent/model turn",
      hasSubcommands: false,
    }]);
    assert.equal(clis[0].options.descriptors[0].machineOutput({ argv: [], stdoutIsTTY: false }), true);
  });

  it("runs the exact internal command in a cron-isolated agent context", async () => {
    const seen = [];
    const capture = responseCapture();
    const handler = createFeatureCronGatewayHandler({
      runFeatureCommand: async (ctx) => { seen.push(ctx); return { text: "done" }; },
      config: { lab: true },
    });
    await handler({ params: { agentId: "agent-a", feature: "gc-run" }, respond: capture.respond });
    assert.equal(seen.length, 1);
    const { resolveCronDelivery, ...plain } = seen[0];
    assert.equal(typeof resolveCronDelivery, "function");
    assert.equal(await resolveCronDelivery(), null, "no cron service in this context");
    assert.deepStrictEqual(plain, {
      args: "internal gc-run",
      agentId: "agent-a",
      channel: "cron",
      origin: "cron",
      source: "cron",
      gatewayClientScopes: [],
      sessionKey: "agent:agent-a:cron:plur1bus-gc-run",
      config: { lab: true },
    });
    assert.deepStrictEqual(capture.calls, [[true, { reply: { text: "done" } }]]);
  });

  it("hands the command the delivery target of its own cron job", async () => {
    const seen = [];
    const handler = createFeatureCronGatewayHandler({
      runFeatureCommand: async (ctx) => { seen.push(ctx); return { text: "NO_REPLY" }; },
      config: {},
    });
    const ownJob = {
      agentId: "main",
      enabled: true,
      payload: { kind: "command", argv: ["/usr/bin/node", "/opt/x/scripts/run-feature-cron.mjs", "--agent", "main", "--feature", "classify-recent"] },
      delivery: { mode: "announce", channel: "telegram", to: "10000002" },
    };
    let listed = [ownJob];
    const context = {
      cron: {
        list: async (opts) => {
          assert.deepStrictEqual(opts, { includeDisabled: true });
          return listed;
        },
      },
    };
    await handler({ params: { agentId: "main", feature: "classify-recent" }, respond: responseCapture().respond, context });
    assert.deepStrictEqual(await seen[0].resolveCronDelivery(), { channel: "telegram", to: "10000002" });

    // N15-1-2: silent, Discord, foreign-agent, forced-disabled, or shell-veto siblings block classify-recent delivery.
    for (const veto of [
      { ...ownJob, delivery: { mode: "none" } },
      { ...ownJob, delivery: { mode: "announce", channel: "discord", to: "user:7" } },
      { ...ownJob, enabled: false, delivery: { mode: "none" }, state: { runningAtMs: Date.now() } },
      { ...ownJob, agentId: "other" },
      { ...ownJob, delivery: null, payload: { kind: "command", argv: ["sh", "-lc", "openclaw plur1bus-feature-cron --agent main --feature classify-recent && echo ok"] } },
    ]) {
      listed = [ownJob, veto];
      assert.equal(await seen[0].resolveCronDelivery(), null);
    }
    // Idle disabled sibling still does not block.
    listed = [ownJob, { ...ownJob, enabled: false, delivery: { mode: "none" }, state: {} }];
    assert.deepStrictEqual(await seen[0].resolveCronDelivery(), { channel: "telegram", to: "10000002" });
  });

  // Ohne workspaceDir uebersprang afterthought sich bei jedem Cron-Lauf still
  // ("missing_workspace", Cron meldete ok) und persona-evolve warf
  // "The path argument must be of type string. Received undefined".
  it("accepts the model-free auto-accept-stale job and still rejects unknown names", async () => {
    const seen = [];
    const capture = responseCapture();
    const handler = createFeatureCronGatewayHandler({
      runFeatureCommand: async (ctx) => { seen.push(ctx); return { text: "done" }; },
      config: {},
    });
    await handler({ params: { agentId: "main", feature: "auto-accept-stale" }, respond: capture.respond });
    assert.equal(seen[0].args, "internal auto-accept-stale");
    const drain = responseCapture();
    await handler({ params: { agentId: "main", feature: "embedding-drain" }, respond: drain.respond });
    assert.equal(seen[1].args, "internal embedding-drain");
    assert.deepStrictEqual(capture.calls, [[true, { reply: { text: "done" } }]]);

    for (const feature of ["reminder-dispatch", "feedback-report", "proactive-check", "meta-reflect"]) {
      const extra = responseCapture();
      const before = seen.length;
      await handler({ params: { agentId: "main", feature }, respond: extra.respond });
      assert.equal(seen[before].args, `internal ${feature}`, feature);
      assert.equal(extra.calls[0][0], true, feature);
    }

    const rejected = responseCapture();
    await handler({ params: { agentId: "main", feature: "definitely-not-a-feature" }, respond: rejected.respond });
    assert.equal(rejected.calls[0][0], false);
  });

  it("resolves the agent workspace and hands it to the command", async () => {
    const seen = [];
    const capture = responseCapture();
    const asked = [];
    const handler = createFeatureCronGatewayHandler({
      runFeatureCommand: async (ctx) => { seen.push(ctx); return { text: "NO_REPLY" }; },
      config: { lab: true },
      resolveWorkspaceDir: async (cfg, agentId) => { asked.push([cfg, agentId]); return "/root/.openclaw/workspace-bernhardine"; },
    });
    await handler({ params: { agentId: "bernhardine", feature: "afterthought" }, respond: capture.respond });
    assert.deepStrictEqual(asked, [[{ lab: true }, "bernhardine"]]);
    assert.equal(seen[0].workspaceDir, "/root/.openclaw/workspace-bernhardine");
    assert.deepStrictEqual(capture.calls, [[true, { reply: { text: "NO_REPLY" } }]]);
  });

  it("runs on and says so when the workspace cannot be resolved", async () => {
    for (const resolver of [
      async () => { throw new Error("runtime unavailable"); },
      async () => undefined,
      async () => "",
    ]) {
      const seen = [];
      const warnings = [];
      const capture = responseCapture();
      const handler = createFeatureCronGatewayHandler({
        runFeatureCommand: async (ctx) => { seen.push(ctx); return { text: "done" }; },
        config: { lab: true },
        logger: { warn: (message) => warnings.push(message) },
        resolveWorkspaceDir: resolver,
      });
      await handler({ params: { agentId: "agent-a", feature: "gc-run" }, respond: capture.respond });
      assert.equal("workspaceDir" in seen[0], false, "no empty workspaceDir is passed on");
      assert.ok(warnings.some((message) => message.includes("without a workspace dir")), "the skip must be visible in the log");
      assert.deepStrictEqual(capture.calls, [[true, { reply: { text: "done" } }]]);
    }
  });

  it("keeps legacy afterthought text off stdout through exactly one RPC call", async () => {
    for (const text of ["deliver this", "NO_REPLY"]) {
      const calls = [];
      let output = "";
      const result = await executeFeatureCronCli({
        agentId: "agent-a",
        feature: "afterthought",
        callGateway: async (...args) => {
          calls.push(args);
          return { reply: { text } };
        },
        write: (chunk) => { output += chunk; },
      });
      assert.deepStrictEqual(result, { text: "NO_REPLY" });
      assert.equal(output, "NO_REPLY\n");
      assert.equal(calls.length, 1);
      assert.deepStrictEqual(calls[0], [
        FEATURE_CRON_GATEWAY_METHOD,
        { timeout: "540000", json: true },
        { agentId: "agent-a", feature: "afterthought" },
        { progress: false, scopes: ["operator.write"] },
      ]);
    }
  });

  it("runs through the package runner without loading the OpenClaw plugin CLI", async () => {
    const calls = [];
    let output = "";
    const reply = await runFeatureCronRunner(
      ["--agent", "agent-a", "--feature", "afterthought"],
      {
        loadGatewayRuntime: async () => ({
          callGatewayFromCli: async (...args) => {
            calls.push(args);
            return { reply: { text: "NO_REPLY" } };
          },
        }),
        write: (chunk) => { output += chunk; },
      },
    );
    assert.deepStrictEqual(reply, { text: "NO_REPLY" });
    assert.equal(output, "NO_REPLY\n");
    assert.equal(calls.length, 1);
  });

  it("resolves the active public OpenClaw runtime from PATH in a standalone cron runner", async () => {
    const root = makeTempDir("plur1bus-openclaw-runtime-");
    try {
      const packageRoot = join(root, "openclaw");
      const packageBin = join(packageRoot, "bin");
      const packageDist = join(packageRoot, "dist");
      const pathBin = join(root, "path-bin");
      mkdirSync(packageBin, { recursive: true });
      mkdirSync(packageDist, { recursive: true });
      mkdirSync(pathBin, { recursive: true });
      writeFileSync(join(packageRoot, "package.json"), JSON.stringify({
        name: "openclaw",
        type: "module",
        exports: {
          "./plugin-sdk/gateway-runtime": "./dist/gateway-runtime.js",
        },
      }));
      writeFileSync(
        join(packageBin, "openclaw.js"),
        "#!/usr/bin/env node\n",
        { mode: 0o755 },
      );
      writeFileSync(
        join(packageDist, "gateway-runtime.js"),
        "export const runtimeSentinel = 'resolved-from-path';\n",
      );
      symlinkSync(join(packageBin, "openclaw.js"), join(pathBin, "openclaw"));

      const runtime = await loadOpenClawGatewayRuntime({
        entryPath: fileURLToPath(new URL("../scripts/run-feature-cron.mjs", import.meta.url)),
        pathValue: pathBin,
      });
      assert.equal(runtime.runtimeSentinel, "resolved-from-path");
      // N56-G-5: a PATH entry that names a file is skipped like a missing one.
      const behindFile = await loadOpenClawGatewayRuntime({
        entryPath: fileURLToPath(new URL("../scripts/run-feature-cron.mjs", import.meta.url)),
        pathValue: [join(packageRoot, "package.json"), pathBin].join(delimiter),
      });
      assert.equal(behindFile.runtimeSentinel, "resolved-from-path");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads the exact installed OpenClaw target's public Gateway runtime", async () => {
    const packageManifestPath = join(dirname(dirname(require.resolve("openclaw"))), "package.json");
    const manifest = require(packageManifestPath);
    assert.equal(manifest.version, "2026.8.33");
    const runtime = await loadOpenClawGatewayRuntime({ packageManifestPath });
    assert.equal(typeof runtime.callGatewayFromCli, "function");
  });

  it("fails visibly for plugin errors and malformed ReplyPayloads", async () => {
    const capture = responseCapture();
    const warnings = [];
    const handler = createFeatureCronGatewayHandler({
      runFeatureCommand: async () => { throw new Error("plugin handler sentinel secret-note-body"); },
      resolveWorkspaceDir: async () => { throw new Error("workspace lookup secret-path"); },
      logger: { warn: (msg) => warnings.push(msg) },
      config: {},
    });
    await handler({ params: { agentId: "agent-a", feature: "gc-run" }, respond: capture.respond });
    assert.equal(capture.calls.length, 1);
    assert.equal(capture.calls[0][0], false);
    assert.equal(capture.calls[0][2].message, "PLUR1BUS feature cron failed");
    assert.doesNotMatch(JSON.stringify(capture.calls), /secret-note-body|secret-path/);
    // N16-1-2: gateway warn logs redact raw error messages
    assert.equal(warnings.some((line) => line.includes("secret-note-body") || line.includes("secret-path")), false);

    await assert.rejects(
      executeFeatureCronCli({
        agentId: "agent-a",
        feature: "gc-run",
        callGateway: async () => ({ reply: null }),
        write() {},
      }),
      /ReplyPayload/i,
    );
  });

  it("wires the CLI action to the injected gateway capability without a fallback execution", async () => {
    const gateway = [];
    const clis = [];
    let output = "";
    registerFeatureCronNativeDispatch({
      api: {
        registerGatewayMethod(method, handler, options) { gateway.push({ method, handler, options }); },
        registerCli(registrar, options) { clis.push({ registrar, options }); },
      },
      runFeatureCommand: async () => ({ text: "ignored in CLI process" }),
      loadGatewayRuntime: async () => ({
        callGatewayFromCli: async () => ({ reply: { text: "NO_REPLY" } }),
      }),
      write: (chunk) => { output += chunk; },
    });
    const program = fakeProgram();
    await clis[0].registrar({ program, config: {} });
    assert.equal(program.commandDefinition.name, "plur1bus-feature-cron");
    await program.commandDefinition.handler({ agent: "agent-a", feature: "afterthought" });
    assert.equal(output, "NO_REPLY\n");
    assert.equal(gateway.length, 1);
  });

  it("fails closed when either required Beta capability is absent", () => {
    assert.throws(
      () => registerFeatureCronNativeDispatch({
        api: { registerCli() {} },
        runFeatureCommand: async () => ({ text: "NO_REPLY" }),
      }),
      /registerGatewayMethod/i,
    );
    assert.throws(
      () => registerFeatureCronNativeDispatch({
        api: { registerGatewayMethod() {} },
        runFeatureCommand: async () => ({ text: "NO_REPLY" }),
      }),
      /registerCli/i,
    );
  });
});

describe("PLUR1BUS öffentliche Gedächtnis-Artefakte", () => {
  it("reicht die Artefaktliste der SDK-Fassade unverändert durch", async () => {
    const artifacts = [
      { kind: "memory-root", relativePath: "MEMORY.md" },
      { kind: "daily-note", relativePath: "memory/2026-09-22.md" },
    ];
    const seen = [];
    const cfg = { agents: { main: {} } };

    const result = await listPluginPublicArtifacts({ cfg }, {
      importHostCore: async () => ({
        async listMemoryHostPublicArtifacts(params) {
          seen.push(params);
          return artifacts;
        },
      }),
    });

    // Die Fassade entscheidet, was öffentlich ist. Wir filtern nichts nach,
    // sonst weicht unsere Sicht von der des Hosts ab.
    assert.deepEqual(result, artifacts);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], { cfg });
  });

  it("meldet einen klaren Fehler, wenn die Fassade die Funktion nicht anbietet", async () => {
    await assert.rejects(
      () => listPluginPublicArtifacts({ cfg: {} }, { importHostCore: async () => ({}) }),
      /memory-host-core/,
    );
  });

  it("kennt memory-host-core als erlaubte SDK-Fähigkeit", async () => {
    // Ohne den Eintrag in der Fähigkeitsliste bricht der Lader ab, bevor er
    // überhaupt nach dem Host-Paket sucht. Genau das prüfen wir hier.
    await assert.rejects(
      () => loadOpenClawPluginSdkRuntime("nicht-vorhandene-faehigkeit"),
      /unsupported OpenClaw Plugin SDK runtime capability/,
    );
    await assert.rejects(
      () => loadOpenClawPluginSdkRuntime("memory-host-core", {
        packageManifestPath: join(makeTempDir("sdk-capability-"), "package.json"),
      }),
      (error) => !/unsupported OpenClaw Plugin SDK runtime capability/.test(String(error?.message)),
    );
  });
});

it("N15-1-2 blocks operator command execution, cards and summaries for ambiguous cron jobs", async () => {
  const agentId = "reviewer", feature = "morning-review";
  const job = delivery => ({ agentId, payload: { message: "/plur1bus obsidian morning-review" }, delivery });
  const telegram = job({ mode: "announce", channel: "telegram", to: "42" });
  const discord = { mode: "announce", channel: "discord", to: "user:7" };
  const runs = [], warnings = [];
  const handler = createFeatureCronGatewayHandler({
    runFeatureCommand: assert.fail, config: { channels: { discord: {} } },
    runOperatorCommand(request) { runs.push(request); return { text: "private summary", reviewRun: { ok: true } }; },
    sendReview: assert.fail,
    logger: { warn: line => warnings.push(line) },
    morning: { prove: () => true, session() { throw new Error("private lookup error"); } },
  });
  for (const other of [
    { mode: "none" },
    { ...discord, mode: "none" },
    { ...discord, accountId: "default" },
    discord,
  ]) {
    const capture = responseCapture();
    await handler({ params: { agentId, feature }, context: { cron: { list: () => [telegram, job(other)] } }, respond: capture.respond });
    assert.equal(capture.calls.length, 1);
    assert.equal(capture.calls[0][0], false);
    assert.equal(capture.calls[0][2].message, "Review needs a direct chat delivery target");
    assert.equal(runs.length, 0);
  }
  assert.ok(warnings.some(line => line.endsWith("review_delivery_unresolved")));
});

for (const channel of ["discord", "webchat"]) it(channel + " suppresses review text but fails a denied morning cron", async () => {
  const agentId = "reviewer", feature = "morning-review";
  const policyDenied = { reason: "mutation_policy_denied", deniedGates: ["dry_run"] };
  const denied = () => Object.defineProperty({ text: "private details" }, "policyDenied", { value: policyDenied });
  const handler = createFeatureCronGatewayHandler({
    runFeatureCommand: assert.fail, runOperatorCommand: channel === "discord" ? denied : assert.fail,
    morning: { prove: () => true, prepareApp: channel === "webchat" ? denied : assert.fail },
    config: { channels: { discord: { allowFrom: ["42"] } } },
  });
  const capture = responseCapture();
  const job = { agentId, payload: { message: "/plur1bus obsidian morning-review" },
    delivery: { mode: "announce", channel, accountId: "default", to: "42" } };
  await handler({ params: { agentId, feature }, context: { cron: { list: () => [job] } }, respond: capture.respond });
  const [ok, response] = capture.calls[0];
  assert.equal(ok, true);
  assert.deepEqual(response, { reply: { text: "NO_REPLY", reviewRun: { ok: false, code: "mutation_policy_denied" }, policyDenied } });
  let output = "";
  await assert.rejects(executeFeatureCronCli({
    agentId, feature, callGateway: async () => response, write: chunk => { output += chunk; },
  }), /morning-review denied by mutation policy \(dry_run\)/);
  assert.equal(output, "NO_REPLY\n");
});

it("keeps thrown morning command errors out of silent cron output and logs", async () => {
  const agentId = "reviewer", feature = "morning-review", warnings = [];
  const handler = createFeatureCronGatewayHandler({
    runFeatureCommand: assert.fail, runOperatorCommand: assert.fail, config: {},
    morning: { prove: () => true, prepareApp() { throw new Error("private vault path"); } },
    logger: { warn: line => warnings.push(line) },
  });
  const capture = responseCapture();
  const job = { agentId, payload: { message: "/plur1bus obsidian morning-review" },
    delivery: { mode: "announce", channel: "webchat", accountId: "default", to: "42" } };
  await handler({ params: { agentId, feature }, context: { cron: { list: () => [job] } }, respond: capture.respond });
  assert.deepEqual(capture.calls, [[true, { reply: { text: "NO_REPLY", reviewRun: { ok: false, code: "review_failed" } } }]]);
  assert.deepEqual(warnings, []);
});

it("Discord morning cron uses explicit, session, bound and default accounts in host order", async () => {
  const agentId = "reviewer", feature = "morning-review";
  const discord = { defaultAccount: "DEFAULT", accounts: {
    Default: { allowFrom: ["42"] }, Work: { allowFrom: [] }, "home-bot": { allowFrom: ["42"] },
  } };
  const binding = id => ({ agentId, match: { channel: "Discord", accountId: id } });
  const config = { channels: { discord }, bindings: [binding("WORK")], session: { mainKey: "Primary" } };
  const routing = await import("openclaw/plugin-sdk/routing");
  const sessions = new Map();
  const entry = (accountId, channel = "discord") => ({ delivery: { kind: "external",
    context: { channel, accountId, to: "other-recipient" } } });
  const reads = [], runs = [];
  const handler = createFeatureCronGatewayHandler({
    runFeatureCommand: assert.fail, config,
    runOperatorCommand({ sessionKey }) { runs.push(sessionKey); return { text: "private", reviewRun: { ok: true } }; },
    morning: { prove: () => true, routing: async () => routing, session: () => ({
      async getSessionEntryAsync({ sessionKey, readConsistency }) {
        assert.equal(readConsistency, "latest");
        reads.push(sessionKey);
        if (sessionKey.endsWith(":unavailable")) throw new Error("read failed");
        return sessions.get(sessionKey);
      },
    }) },
  });
  const job = { agentId, payload: { message: "/plur1bus obsidian morning-review" },
    delivery: { mode: "announce", channel: "discord", to: "42" } };
  async function check(account) {
    const capture = responseCapture();
    runs.length = 0;
    await handler({ params: { agentId, feature }, context: { cron: { list: () => [job] } }, respond: capture.respond });
    assert.equal(capture.calls[0][0], Boolean(account));
    assert.deepEqual(runs, account ? ["agent:reviewer:discord:" + account + ":direct:42"] : []);
  }
  await check(null); // The bound account overrides the permissive default.
  assert.deepEqual(reads, ["agent:reviewer:primary"]);
  job.delivery.to = "user:42";
  await check("work");
  job.delivery.to = "42";
  sessions.set("agent:reviewer:primary", entry("Home.Bot"));
  await check("home-bot");
  job.sessionKey = "agent:reviewer:custom";
  sessions.set(job.sessionKey, entry("WoRk"));
  await check(null);
  for (const raw of ["Agent:Reviewer:Custom", "AGENT:REVIEWER:CUSTOM"]) {
    job.sessionTarget = "session:" + raw;
    const parsed = routing.parseAgentSessionKey(raw);
    reads.length = 0;
    await check(null);
    assert.deepEqual(reads, ["agent:" + parsed.agentId + ":" + parsed.rest]);
  }
  job.sessionTarget = "session:other";
  sessions.set("agent:reviewer:other", entry("DEFAULT"));
  await check("default");
  sessions.set("agent:reviewer:other", entry("default", "telegram"));
  await check(null);
  config.bindings.push(binding("home-bot"));
  await check(null);
  config.bindings = [];
  await check("default");
  job.sessionTarget = "session:unavailable";
  await check(null);
  job.sessionTarget = "session:other";
  discord.accounts.DEFAULT = { allowFrom: [] };
  await check(null);
  job.delivery.accountId = "HOME-BOT";
  reads.length = 0;
  await check("home-bot");
  assert.deepEqual(reads, []);
  job.delivery.accountId = "missing";
  await check(null);
  for (const id of ["work-", "auto", "last"]) {
    discord.accounts[id] = { allowFrom: ["42"] };
    job.delivery.accountId = id.toUpperCase();
    await check(routing.normalizeOptionalAccountId(id));
  }
  job.delivery.to = "user:42";
  for (const threadId of ["123", 123, 0]) {
    job.delivery.threadId = threadId;
    await check(null);
  }
});

it("matches the installed host's optional Discord account normalization", async () => {
  const { normalizeOptionalAccountId } = await import("openclaw/plugin-sdk/routing");
  for (const id of ["work-", " WoRk- ", "auto", "last", "Default", "Home.Bot", "---work-", "a".repeat(70), "constructor", "*"]) {
    assert.equal(discordAccountId(id), normalizeOptionalAccountId(id) ?? null, id);
  }
});

it("sends a buttons-off review only to the unique private Telegram target and never to cron history", async () => {
  const agentId = "reviewer", feature = "morning-review", sent = [], runs = [];
  const job = { agentId, payload: { message: "/plur1bus obsidian morning-review" },
    delivery: { mode: "announce", channel: "telegram", accountId: "work", to: "42" } };
  const handler = createFeatureCronGatewayHandler({
    runFeatureCommand: assert.fail,
    config: { bindings: [{ agentId, match: { channel: "telegram", accountId: "work" } }],
      channels: { telegram: { accounts: { work: { defaultTo: "42" } } } } },
    runOperatorCommand: (req) => { runs.push(req); return { text: "private title", reviewRun: { ok: true } }; },
    sendReview: message => sent.push(message),
  });
  const conflictCapture = responseCapture();
  await handler({
    params: { agentId, feature },
    context: { cron: { list: () => [job, { ...job, delivery: { ...job.delivery, channel: "discord" } }] } },
    respond: conflictCapture.respond,
  });
  assert.equal(conflictCapture.calls[0][0], false);
  assert.equal(runs.length, 0);
  assert.equal(sent.length, 0);

  const okCapture = responseCapture();
  await handler({ params: { agentId, feature }, context: { cron: { list: () => [job] } }, respond: okCapture.respond });
  assert.deepEqual(okCapture.calls, [[true, { reply: { text: "NO_REPLY", reviewRun: { ok: true } } }]]);
  assert.equal(runs.length, 1);
  assert.deepEqual(sent, [{ accountId: "work", to: "42", text: "private title" }]);
  await executeFeatureCronCli({ agentId, feature, callGateway: () => ({ reply: { text: "private title", reviewRun: { ok: true } } }),
    write: chunk => assert.equal(chunk, "NO_REPLY\n") });
});

it("N15-1-7 operator command gateway handler redacts raw error messages in logs", async () => {
  const methods = new Map();
  const warnings = [];
  const secret = "SECRET_MEMORY_NOTE_N15_1_7";
  registerFeatureCronNativeDispatch({
    api: {
      logger: { warn: line => warnings.push(String(line)) },
      registerGatewayMethod(method, handler) { methods.set(method, handler); },
      registerCli() {},
    },
    runFeatureCommand: async () => ({ text: "NO_REPLY" }),
    runOperatorCommand: async () => { throw new Error(`storage failed on ${secret}`); },
  });
  const capture = responseCapture();
  await methods.get("plur1bus.command.run")({
    params: { agentId: "main", sessionKey: "agent:main:telegram:default:direct:42", command: "/plur1bus status" },
    respond: capture.respond,
    client: {},
  });
  assert.equal(capture.calls[0][0], false);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes(secret));
});

for (const feature of ["morning-review", "evening-review"]) for (const buttons of [false, true]) {
  it(feature + " requires explicit execution success through CLI, buttons=" + buttons, async () => {
    const agentId = "reviewer";
    const job = { agentId, payload: { message: "/plur1bus obsidian " + feature },
      delivery: { mode: "announce", channel: "telegram", to: "42" } };
    for (const failure of [{}, { ok: false }, ...["workspace_disabled", "review_disabled", "unauthorized", "review_failed"]
      .map(code => ({ reviewRun: { ok: false, code } }))]) {
      const handler = createFeatureCronGatewayHandler({
        runFeatureCommand: assert.fail, sendReview: assert.fail, morning: buttons ? {} : undefined,
        runOperatorCommand: () => ({ text: "private", ...failure }),
      });
      const capture = responseCapture();
      await handler({ params: { agentId, feature }, context: { cron: { list: () => [job] } }, respond: capture.respond });
      const [ok, response] = capture.calls[0];
      assert.equal(ok, true);
      assert.deepEqual(response.reply, { text: "NO_REPLY", reviewRun: failure.reviewRun ?? { ok: false, code: "review_failed" } });
      await assert.rejects(executeFeatureCronCli({ feature, agentId, callGateway: () => response,
        write: chunk => assert.equal(chunk, "NO_REPLY\n") }), { code: response.reply.reviewRun.code });
    }
  });
}

it("V1-13 registered review CLI emits only NO_REPLY on SDK, RPC and review failures", async t => {
  const original = process.exitCode;
  t.after(() => { process.exitCode = original; });
  for (const stage of ["sdk", "rpc", "denied"]) {
    process.exitCode = 0;
    let output = "", register;
    registerFeatureCronNativeDispatch({
      api: { registerGatewayMethod() {}, registerCli(handler) { register = handler; } },
      runFeatureCommand: assert.fail,
      loadGatewayRuntime: async () => {
        assert.equal(output, "NO_REPLY\n");
        if (stage === "sdk") throw new Error("private SDK detail");
        return { callGatewayFromCli() {
          if (stage === "rpc") throw new Error("private RPC detail");
          return { reply: { text: "private", reviewRun: { ok: false } } };
        } };
      },
      write: chunk => { output += chunk; },
    });
    const program = fakeProgram();
    await register({ program });
    await program.commandDefinition.handler({ agent: "main", feature: "morning-review" });
    assert.equal(output, "NO_REPLY\n");
    assert.equal(process.exitCode, 1);
  }
});

it("N23-1-2 resolves parent session account for :direct-topic: review cron sessions", async () => {
  const agentId = "reviewer", feature = "morning-review", runs = [], sent = [];
  const routing = await import("openclaw/plugin-sdk/routing");
  const parentKey = `agent:${agentId}:telegram:thread:direct:42`;
  const topicKey = `${parentKey}:direct-topic:7`;
  const job = {
    agentId,
    sessionKey: topicKey,
    payload: { message: "/plur1bus obsidian morning-review" },
    delivery: { mode: "announce", channel: "telegram", to: "42" },
  };
  const sessions = new Map([[parentKey, { delivery: { kind: "external", context: { channel: "telegram", accountId: "thread", to: "42" } } }]]);
  const reads = [];
  const handler = createFeatureCronGatewayHandler({
    runFeatureCommand: assert.fail,
    config: {
      bindings: [{ agentId, match: { channel: "telegram", accountId: "thread" } }],
      channels: { telegram: { accounts: { thread: { defaultTo: "42" } } } },
    },
    runOperatorCommand: ({ sessionKey }) => {
      runs.push(sessionKey);
      return { text: "private title", reviewRun: { ok: true } };
    },
    sendReview: (message) => sent.push(message),
    morning: {
      prove: () => true,
      routing: async () => routing,
      session: () => ({
        getSessionEntryAsync: async ({ sessionKey }) => {
          reads.push(sessionKey);
          return sessions.get(sessionKey);
        },
      }),
    },
  });
  const capture = responseCapture();
  await handler({ params: { agentId, feature }, context: { cron: { list: () => [job] } }, respond: capture.respond });
  assert.equal(capture.calls[0][0], true);
  assert.deepEqual(reads, [topicKey, parentKey]);
  assert.deepEqual(runs, [parentKey]);
  assert.deepEqual(sent, [{ accountId: "thread", to: "42", text: "private title" }]);
});

it("N27-1-2 executes run-feature-cron.mjs CLI when invoked through a symlinked directory or file", () => {
  const workDir = makeTempDir("run-feature-cron-symlink-");
  try {
    const scriptPath = fileURLToPath(new URL("../scripts/run-feature-cron.mjs", import.meta.url));
    const linkDir = join(workDir, "linked-scripts");
    symlinkSync(dirname(scriptPath), linkDir);
    const symlinkedViaDir = join(linkDir, "run-feature-cron.mjs");
    const symlinkedFile = join(workDir, "run-feature-cron-link.mjs");
    symlinkSync(scriptPath, symlinkedFile);

    for (const candidate of [symlinkedViaDir, symlinkedFile]) {
      // Missing --feature fails fast in parseFeatureCronRunnerArgs without touching any gateway.
      const res = spawnSyncBounded(process.execPath, [candidate, "--agent", "main"], {
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(res.status, 1, `expected exit 1 via ${candidate}, got ${res.status}; stderr=${res.stderr}`);
      assert.match(res.stderr, /\[plur1bus-feature-cron\].*runner arguments/i);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

it("N44-1-2 N44-2-1 critical text stays on the configured route, including partial sends", async () => {
  const params = { agentId: "main", feature: "classify-recent" };
  const job = { agentId: "main", payload: { message: "/plur1bus internal classify-recent" } };
  const config = { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "alpha" } }] };
  for (const mode of ["plain", "partial", "sent", "discord", "ambiguous", "offline", "missing", "denied"]) {
    const capture = responseCapture(), sent = [], logs = [];
    const telegram = { channel: "telegram", to: "3456" };
    const discord = { channel: "discord", to: "user:7", accountId: "second" };
    const targets = mode === "missing" ? [] : mode === "ambiguous" ? [telegram, discord] : [mode === "discord" ? discord : telegram];
    const context = { cron: { list: async () => targets.map(target => ({ ...job, delivery: { mode: "announce", ...target } })) } };
    const handler = createFeatureCronGatewayHandler({
      config, logger: { warn: line => logs.push(line) },
      runFeatureCommand: async ctx => {
        if (mode === "partial") {
          assert.deepEqual(await ctx.resolveCronDelivery(), telegram);
          targets[0] = discord;
        }
        if (mode === "denied") return { text: "private", policyDenied: { deniedGates: ["gate"] } };
        return { text: mode === "sent" ? "NO_REPLY" : "private " + mode };
      },
      sendReview: async msg => {
        if (mode === "offline") throw new Error(msg.text);
        sent.push(msg);
      },
    });
    await handler({ params, respond: capture.respond, context });
    assert.doesNotMatch(JSON.stringify([capture.calls, logs]), /private/, mode);
    const ok = !["ambiguous", "offline", "missing", "denied"].includes(mode);
    assert.equal(capture.calls[0][0], ok, mode);
    if (ok) assert.deepEqual(capture.calls[0][1], { reply: { text: "NO_REPLY" } });
    assert.deepEqual(sent, !ok || mode === "sent" ? [] : [
      { ...(mode === "discord" ? discord : { ...telegram, accountId: "alpha" }), text: "private " + mode },
    ], mode);
  }
  let stdout = "";
  await executeFeatureCronCli({ ...params, callGateway: async () => ({ reply: { text: "private" } }), write: s => { stdout += s; } });
  assert.equal(stdout, "NO_REPLY\n");
});

for (const feature of ["classify-recent", "morning-review", "evening-review"]) {
  it("N50-1-2 N50-1-3 compare explicit and inferred telegram bots for " + feature, async () => {
    const agentId = "reviewer", critical = feature === "classify-recent";
    const command = critical ? "/plur1bus internal classify-recent" : "/plur1bus obsidian " + feature;
    const job = { agentId, payload: { message: command }, delivery: { mode: "announce", channel: "telegram", to: "42" } };
    for (const explicit of ["work", "other"]) {
      const sent = [], runs = [], capture = responseCapture();
      const handler = createFeatureCronGatewayHandler({
        config: { bindings: [{ agentId, match: { channel: "telegram", accountId: "work" } }],
          channels: { telegram: { accounts: { work: { defaultTo: "42" } } } } },
        runFeatureCommand: async () => ({ text: "summary" }),
        runOperatorCommand: req => { runs.push(req.sessionKey); return { text: "summary", reviewRun: { ok: true } }; },
        sendReview: message => sent.push(message),
        morning: { enabled: false, session: () => ({ getSessionEntry: () => ({
          delivery: { kind: "external", context: { channel: "telegram", accountId: "work", to: "42" } },
        }) }) },
      });
      const jobs = [job, { ...job, delivery: { ...job.delivery, accountId: explicit } }];
      await handler({ params: { agentId, feature }, context: { cron: { list: () => jobs } }, respond: capture.respond });
      assert.equal(capture.calls[0][0], explicit === "work", explicit);
      assert.deepEqual(sent.map(row => row.accountId), explicit === "work" ? ["work"] : []);
      assert.deepEqual(runs, !critical && explicit === "work" ? ["agent:reviewer:telegram:work:direct:42"] : []);
    }
  });
}
