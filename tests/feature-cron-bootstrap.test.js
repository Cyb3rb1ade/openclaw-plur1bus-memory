import { after, describe, it } from "node:test";
import assert from "node:assert";
import { Writable } from "node:stream";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as pluginModule from "../index.js";
import {
  shouldRunCronBootstrap,
  featureCronsHintFromMarker,
} from "../lib/setup/feature-cron-bootstrap.js";
import {
  buildAddArgs,
  loadFeatureCronConfig,
  runSetupFeatureCrons,
} from "../scripts/setup-feature-crons.mjs";
import { MESSAGE_CONTRACT_MIGRATIONS, REQUIRED_FEATURE_CRONS } from "../lib/setup/feature-cron-plan.js";
import { buildNativeFeatureCommandArgv } from "../lib/setup/feature-cron-native.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { getFeatureCronsSetupHint, resetFeatureCronsHintCache } from "../lib/feature-crons-hint.js";
import { enqueuePostTurnWork } from "../lib/post-turn-queue.js";

// Auf den fail-closed-Pfaden meldet das Skript `pendingByDefault`, also die
// Zahl der ausgelieferten Feature-Crons. Gegen die Konstante prüfen statt gegen
// eine feste Zahl — sonst bricht jeder neu aufgenommene Job diese Tests.
const AUSGELIEFERTE_JOBS = REQUIRED_FEATURE_CRONS.length;

const NOW = Date.parse("2026-07-14T12:00:00Z");
const PV = "1.2.3";
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const {
  inspectCronNativeCapabilities,
  guardUnsafeDirectCronTurn,
  parseFeatureCronBootstrapLastPlanCreateCount,
  reconcileUnsafeDirectCronsWithService,
  runDeferredFeatureCronBootstrap,
} = pluginModule;

describe("gateway registration native capability guard", () => {
  it("accepts the public Beta-era capabilities without mutating the OpenClaw bundle", () => {
    const api = makeApi();
    api.registerGatewayMethod = () => {};
    api.registerCli = () => {};
    assert.equal(inspectCronNativeCapabilities(api), true);
    assert.ok(api.logs.some(([level, message]) => (
      level === "info" && message.includes("native command dispatch ready")
    )));
  });

  it("fails closed with an explicit diagnostic when registerGatewayMethod is missing", () => {
    const api = makeApi();
    api.registerCli = () => {};
    assert.equal(inspectCronNativeCapabilities(api), false);
    assert.ok(api.logs.some(([level, message]) => (
      level === "warn"
      && message.includes("registerGatewayMethod")
      && message.includes("no host files will be patched")
    )));
  });

  it("fails closed with an explicit diagnostic when registerCli is missing", () => {
    const api = makeApi();
    api.registerGatewayMethod = () => {};
    assert.equal(inspectCronNativeCapabilities(api), false);
    assert.ok(api.logs.some(([level, message]) => (
      level === "warn" && message.includes("registerCli")
    )));
  });

  it("reports both missing capabilities in one deterministic diagnostic", () => {
    const api = makeApi();
    assert.equal(inspectCronNativeCapabilities(api), false);
    assert.ok(api.logs.some(([level, message]) => (
      level === "warn"
      && message.includes("registerGatewayMethod, registerCli")
    )));
  });

  it("safety-disables exact direct jobs through the gateway cron service before CLI retries", async () => {
    const updates = [];
    const api = makeApi();
    const result = await reconcileUnsafeDirectCronsWithService(api, {
      getCron: () => ({
        list: async ({ includeDisabled }) => {
          assert.equal(includeDisabled, true);
          return [{
            id: "critical-main",
            agentId: "main",
            name: "plur1bus classify-recent main",
            enabled: true,
            payload: { message: "/plur1bus internal classify-recent" },
          }];
        },
        update: async (id, patch) => {
          updates.push({ id, patch });
          return { id, ...patch };
        },
      }),
    });

    assert.deepStrictEqual(updates, [{
      id: "critical-main",
      patch: {
        enabled: false,
        name:
          "plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]",
      },
    }]);
    assert.deepStrictEqual(result, { available: true, disabled: 1, failed: 0 });
  });

  it("claims unsafe exact cron turns before the model when native dispatch is unavailable", () => {
    const exact = guardUnsafeDirectCronTurn(
      { cleanedBody: "/plur1bus internal afterthought" },
      { trigger: "cron" },
      { hostReady: false },
    );
    const knownCarrier = guardUnsafeDirectCronTurn(
      {
        cleanedBody:
          "/plur1bus internal classify-recent\n\n" +
          "Delivery contract: the job returns JSON. If `pushMessages` is a non-empty array, " +
          "send each array entry verbatim as a separate message, with no additional commentary. " +
          "If `pushMessages` is absent or empty, reply with exactly NO_REPLY and nothing else — " +
          "do not invent content.",
      },
      { trigger: "cron" },
      { hostReady: false },
    );
    const previousHostEnvelope = guardUnsafeDirectCronTurn(
      {
        cleanedBody:
          "/plur1bus internal afterthought\n\n[PLUR1BUS] NO_REPLY",
      },
      { trigger: "cron" },
      { hostReady: false },
    );

    assert.deepStrictEqual(exact, { handled: true, reply: { text: "NO_REPLY" } });
    assert.deepStrictEqual(knownCarrier, { handled: true, reply: { text: "NO_REPLY" } });
    assert.deepStrictEqual(previousHostEnvelope, { handled: true, reply: { text: "NO_REPLY" } });
    assert.equal(
      guardUnsafeDirectCronTurn(
        { cleanedBody: "/plur1bus internal afterthought\ncustom" },
        { trigger: "cron" },
        { hostReady: false },
      ),
      undefined,
    );
    assert.equal(
      guardUnsafeDirectCronTurn(
        { cleanedBody: "/plur1bus internal afterthought" },
        { trigger: "manual" },
        { hostReady: false },
      ),
      undefined,
    );
    assert.equal(
      guardUnsafeDirectCronTurn(
        { cleanedBody: "/plur1bus internal afterthought" },
        { trigger: "cron" },
        { hostReady: true },
      ),
      undefined,
    );
  });
});

describe("featureCronSetup manifest documentation", () => {
  it("names every owner gate and the fail-closed delivery source contract", () => {
    const manifestPath = path.join(TEST_DIR, "..", "openclaw.plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const description = manifest.configSchema.properties.featureCronSetup.description;

    for (const required of [
      "personaVoice.enabled && skillMiner.enabled",
      "afterthought.enabled && (skillMiner.enabled || merging.enabled)",
      "dailyConsolidation.enabled",
      "criticalPush.enabled",
      "rem-dream: merging.enabled",
      "skillMiner.enabled",
      "semanticLens.enabled || (obsidianBridge.enabled && obsidianBridge.graphLinks.semanticDiscovery.enabled)",
      "gc-run: gc.enabled",
      "peer.id/defaultTo",
      "never allowFrom",
    ]) {
      assert.ok(description.includes(required), `manifest description must include ${required}`);
    }
  });
});

function fakeChild({ stdout = "", closeCode = 0, emitError = false }) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stderr.resume = () => {};
  // Defer emission so listeners registered by runDeferredFeatureCronBootstrap
  // are attached first (mirrors real async child_process timing).
  setImmediate(() => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    if (emitError) child.emit("error", new Error("spawn failed"));
    else child.emit("close", closeCode);
  });
  return child;
}

function makeApi() {
  const logs = [];
  return {
    logger: {
      debug: (msg) => logs.push(["debug", msg]),
      info: (msg) => logs.push(["info", msg]),
      warn: (msg) => logs.push(["warn", msg]),
    },
    logs,
  };
}

describe("shouldRunCronBootstrap", () => {
  it("runs when marker is missing", () => {
    assert.strictEqual(shouldRunCronBootstrap(null, { now: NOW, pluginVersion: PV }), true);
    assert.strictEqual(shouldRunCronBootstrap(undefined, { now: NOW, pluginVersion: PV }), true);
  });

  it("runs when marker is malformed / unparseable lastRunAt", () => {
    assert.strictEqual(
      shouldRunCronBootstrap({ pluginVersion: PV, lastRunAt: "not-a-date" }, { now: NOW, pluginVersion: PV }),
      true,
    );
    assert.strictEqual(shouldRunCronBootstrap("garbage", { now: NOW, pluginVersion: PV }), true);
  });

  it("skips when the last run is fresh (< 20h old) and same version", () => {
    const lastRunAt = new Date(NOW - 5 * 60 * 60 * 1000).toISOString(); // 5h ago
    assert.strictEqual(
      shouldRunCronBootstrap({ pluginVersion: PV, lastRunAt }, { now: NOW, pluginVersion: PV }),
      false,
    );
  });

  it("retries immediately when the prior setup left pending work", () => {
    const lastRunAt = new Date(NOW - 60_000).toISOString();
    assert.strictEqual(
      shouldRunCronBootstrap(
        { pluginVersion: PV, lastRunAt, lastPlanCreateCount: 1 },
        { now: NOW, pluginVersion: PV },
      ),
      true,
    );
  });

  it("runs when the last run is stale (>= 20h old)", () => {
    const lastRunAt = new Date(NOW - 21 * 60 * 60 * 1000).toISOString(); // 21h ago
    assert.strictEqual(
      shouldRunCronBootstrap({ pluginVersion: PV, lastRunAt }, { now: NOW, pluginVersion: PV }),
      true,
    );
  });

  it("runs right at the 20h boundary", () => {
    const lastRunAt = new Date(NOW - 20 * 60 * 60 * 1000).toISOString(); // exactly 20h ago
    assert.strictEqual(
      shouldRunCronBootstrap({ pluginVersion: PV, lastRunAt }, { now: NOW, pluginVersion: PV }),
      true,
    );
  });

  it("runs on a version bump even if the last run was recent", () => {
    const lastRunAt = new Date(NOW - 60 * 1000).toISOString(); // 1 minute ago
    assert.strictEqual(
      shouldRunCronBootstrap({ pluginVersion: "1.2.2", lastRunAt }, { now: NOW, pluginVersion: PV }),
      true,
    );
  });
});

describe("featureCronsHintFromMarker", () => {
  it("hints when marker is missing", () => {
    assert.match(featureCronsHintFromMarker(null, PV), /setup-feature-crons/);
    assert.match(featureCronsHintFromMarker(undefined, PV), /setup-feature-crons/);
  });

  it("hints when marker is from an older plugin version", () => {
    assert.match(
      featureCronsHintFromMarker({ pluginVersion: "1.2.2", lastPlanCreateCount: 0 }, PV),
      /setup-feature-crons/,
    );
  });

  it("hints when the last run still had crons left to create", () => {
    assert.match(
      featureCronsHintFromMarker({ pluginVersion: PV, lastPlanCreateCount: 3 }, PV),
      /setup-feature-crons/,
    );
  });

  it("is silent when the last run is current-version and created everything", () => {
    assert.strictEqual(
      featureCronsHintFromMarker({ pluginVersion: PV, lastPlanCreateCount: 0 }, PV),
      null,
    );
  });

  it("hints when lastPlanCreateCount is absent but version matches", () => {
    assert.match(
      featureCronsHintFromMarker({ pluginVersion: PV }, PV),
      /setup-feature-crons/,
    );
  });
});

function createWritableBuffer() {
  let data = "";
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        data += chunk.toString();
        callback();
      },
    }),
    read() {
      return data;
    },
  };
}

async function runJsonSetupWith(openclawImpl, argv = ["--json"]) {
  const stdout = createWritableBuffer();
  const stderr = createWritableBuffer();
  const wrappedOpenClaw = (args, timeout) => {
    if (args.join(" ") === "gateway call config.get --json") {
      return {
        ok: true,
        stdout: JSON.stringify(validCronConfigSnapshot({
          // Silent baseline plus the three features these cases care about, so
          // opt-out defaults do not add jobs to unrelated assertions.
          pluginConfig: {
            ...ALL_FEATURES_DISABLED,
            personaVoice: { enabled: true },
            afterthought: { enabled: true },
            skillMiner: { enabled: true },
          },
          runtimeConfig: {},
        })),
        stderr: "",
        status: 0,
      };
    }
    return openclawImpl(args, timeout);
  };
  const exitCode = await runSetupFeatureCrons({
    argv,
    openclawImpl: wrappedOpenClaw,
    probeNativeCronCommandDispatchImpl: () => ({ ready: true, status: "native-command" }),
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  const text = stdout.read().trim();
  return {
    exitCode,
    stdout: text,
    stderr: stderr.read(),
    parsed: JSON.parse(text),
  };
}

// Features are opt-out since 7.5.0, so a bare config provisions every job.
// Tests that isolate one behaviour start from an explicitly silent baseline.
const ALL_FEATURES_DISABLED = Object.freeze({
  personaVoice: { enabled: false },
  afterthought: { enabled: false },
  dailyConsolidation: { enabled: false },
  criticalPush: { enabled: false },
  merging: { enabled: false },
  skillMiner: { enabled: false },
  semanticLens: { enabled: false },
  obsidianBridge: { enabled: false },
  gc: { enabled: false },
  // embedding-drain haengt am Neo-Schalter (7.12.20).
  neo: { enabled: false },
  // emotion-refine haengt an Tier 3 (7.12.22).
  emotion: { t3: { enabled: false } },
  recall: { supersession: { mode: "off" } },
});

function validCronConfigSnapshot({ pluginConfig = {}, runtimeConfig = {} } = {}) {
  return {
    valid: true,
    sourceConfig: {
      plugins: {
        entries: {
          "memory-lancedb-namespaced": { config: pluginConfig },
        },
      },
    },
    runtimeConfig,
  };
}

describe("buildAddArgs delivery boundary", () => {
  it("pins delivery off when the plan has no validated delivery object", () => {
    const args = buildAddArgs({
      name: "plur1bus afterthought main",
      feature: "afterthought",
      command: "/plur1bus internal afterthought",
      message: "/plur1bus internal afterthought",
      schedule: { kind: "every", everyMs: 30 * 60 * 1000 },
      needsDelivery: true,
      enabled: true,
      agent: "main",
      account: "legacy-account",
      delivery: null,
    });

    assert.ok(args.includes("--no-deliver"));
    assert.ok(!args.includes("--announce"));
    assert.ok(!args.includes("--account"));
    for (const forbidden of ["--model", "--fallbacks", "--token", "--auth", "--api-key", "--apiKey"]) {
      assert.ok(!args.includes(forbidden));
    }
  });

  it("N21-1-1 forwards delivery.threadId as --thread-id on openclaw cron add", () => {
    const args = buildAddArgs({
      name: "plur1bus afterthought main",
      feature: "afterthought",
      command: "/plur1bus internal afterthought",
      message: "/plur1bus internal afterthought",
      schedule: { kind: "every", everyMs: 30 * 60 * 1000 },
      needsDelivery: true,
      enabled: true,
      agent: "main",
      delivery: { channel: "telegram", to: "55500111", accountId: "default", threadId: "7" },
    });

    assert.ok(args.includes("--announce"));
    const idx = args.indexOf("--thread-id");
    assert.ok(idx !== -1, "expected --thread-id flag");
    assert.equal(args[idx + 1], "7");
  });
});

async function runJsonSetupDirect(
  openclawImpl,
  argv = ["--json"],
  probeNativeCronCommandDispatchImpl = () => ({ ready: true, status: "native-command" }),
) {
  const stdout = createWritableBuffer();
  const stderr = createWritableBuffer();
  const exitCode = await runSetupFeatureCrons({
    argv,
    openclawImpl,
    probeNativeCronCommandDispatchImpl,
    stdout: stdout.stream,
    stderr: stderr.stream,
  });
  const output = stdout.read().trim();
  return { exitCode, stdout: output, stderr: stderr.read(), parsed: JSON.parse(output) };
}

describe("loadFeatureCronConfig timeout budget", () => {
  // 7.18.10: 60 s — right after a 2026.9.7 start config.get took more than 30 s.
  it("allows 60 seconds for the redacted gateway snapshot", () => {
    const sourceConfig = {
      plugins: {
        entries: {
          "memory-lancedb-namespaced": {
            enabled: true,
            config: { criticalPush: { enabled: true } },
          },
        },
      },
    };
    const runtimeConfig = { agents: { defaults: {} } };
    let receivedTimeout;

    const result = loadFeatureCronConfig((args, timeout) => {
      assert.deepStrictEqual(args, ["gateway", "call", "config.get", "--json"]);
      receivedTimeout = timeout;
      if (timeout < 60_000) {
        return {
          ok: false,
          stdout: "",
          stderr: "",
          status: 1,
          error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
        };
      }
      return {
        ok: true,
        stdout: JSON.stringify({ valid: true, sourceConfig, runtimeConfig }),
        stderr: "",
        status: 0,
      };
    });

    assert.equal(receivedTimeout, 60_000);
    assert.deepStrictEqual(result, { ok: true, sourceConfig, runtimeConfig });
  });
});

// OpenClaw 2026.12.3 and later answer the CLI's read-only `config.get` with a fixed public
// subset: no plugin settings, bindings or channels, and `raw` and `parsed` are null.
describe("config snapshot of OpenClaw 2026.12.3 and later", () => {
  const PLUGIN = "memory-lancedb-namespaced";
  const READ = "gateway call config.get --json";
  const ADMIN = "gateway call config.get --admin --json";
  const reply = (value, ok = true) => ({ ok, stdout: JSON.stringify(value), stderr: "", status: ok ? 0 : 1 });
  const pluginConfig = { ...ALL_FEATURES_DISABLED, dailyConsolidation: { enabled: true } };
  const bindings = [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }];
  const channels = { telegram: { defaultAccount: "default", accounts: { default: { enabled: true } } } };
  const agents = { entries: { main: {} } };
  const publicConfig = { agents: { entries: { main: {} } }, plugins: { entries: { [PLUGIN]: { enabled: true } } } };
  const projection = {
    valid: true, raw: null, parsed: null, sourceConfig: publicConfig, runtimeConfig: publicConfig, config: publicConfig, resolved: publicConfig,
  };
  const full = {
    ...validCronConfigSnapshot({ pluginConfig, runtimeConfig: { agents, bindings, channels } }), raw: null, parsed: {},
  };
  const unset = path => reply({ ok: false, error: { type: "cli_error", message: `Config path is valid but unset: ${path}. The runtime default applies.` } }, false);
  const host = (replies) => {
    const calls = [];
    return { calls, openclaw: (args, timeout) => {
      const call = args.join(" ");
      calls.push(call);
      if (call.includes("config")) assert.equal(timeout, 60_000);
      if (args[0] === "--version") return reply("ok");
      if (call in replies) return replies[call];
      if (call.startsWith("cron list")) return reply({ jobs: [] });
      if (call.startsWith("agents list")) return reply({ agents: [{ id: "main", bindings: 1, isDefault: true, workspace: "/ws/main" }] });
      if (call.startsWith("cron add")) return reply({});
      return { ok: false, stdout: "", stderr: "", status: 1 };
    } };
  };
  const values = {
    "config get plugins --json": reply({ entries: { [PLUGIN]: { enabled: true, config: pluginConfig } } }),
    "config get agents --json": reply(agents),
    "config get bindings --json": reply(bindings),
    "config get channels --json": reply(channels),
  };
  const added = calls => calls.filter(call => call.startsWith("cron add")).length;

  it("asks again with --admin and creates the jobs", async () => {
    const { calls, openclaw } = host({ [READ]: reply(projection), [ADMIN]: reply(full) });
    const result = await runJsonSetupDirect(openclaw);
    assert.equal(result.parsed.reason, undefined);
    assert.equal(added(calls), 1);
    assert.deepEqual(calls.filter(call => call.includes("config")), [READ, ADMIN]);
  });

  it("keeps the single read on hosts that send everything", () => {
    // Also with the plugin unconfigured: older hosts do not know --admin.
    for (const snapshot of [full, { ...full, sourceConfig: publicConfig }]) {
      const { calls, openclaw } = host({ [READ]: reply(snapshot) });
      assert.equal(loadFeatureCronConfig(openclaw).ok, true);
      assert.deepEqual(calls, [READ]);
    }
  });

  for (const [name, admin] of [
    ["does not know --admin", reply({ ok: false, error: { message: 'OpenClaw does not recognize option "--admin".' } }, false)],
    ["does not grant admin", reply(projection)],
  ]) {
    it(`reads the values with config get when the host ${name}`, async () => {
      const { calls, openclaw } = host({ [READ]: reply(projection), [ADMIN]: admin, ...values });
      assert.deepEqual(loadFeatureCronConfig(openclaw), {
        ok: true,
        sourceConfig: { ...publicConfig, plugins: { entries: { [PLUGIN]: { enabled: true, config: pluginConfig } } }, agents, bindings, channels },
        runtimeConfig: { ...publicConfig, plugins: { entries: { [PLUGIN]: { enabled: true, config: pluginConfig } } }, agents, bindings, channels },
      });
      await runJsonSetupDirect(openclaw);
      assert.equal(added(calls), 1);
    });
  }

  it("treats unset bindings and channels as empty", () => {
    const { openclaw } = host({ [READ]: reply(projection), ...values,
      "config get bindings --json": unset("bindings"), "config get channels --json": unset("channels") });
    const { ok, runtimeConfig } = loadFeatureCronConfig(openclaw);
    assert.equal(ok, true);
    assert.equal(runtimeConfig.bindings, undefined);
    assert.equal(runtimeConfig.channels, undefined);
  });

  it("reports the restricted snapshot instead of calling the plugin off, and changes nothing", async () => {
    const secret = "SECRET_CANARY_7296";
    for (const broken of ["plugins", "agents", "bindings", "channels"]) {
      const { calls, openclaw } = host({ [READ]: reply(projection), ...values,
        [`config get ${broken} --json`]: { ok: false, stdout: secret, stderr: secret, status: 1, error: new Error(secret) } });
      const result = await runJsonSetupDirect(openclaw);
      assert.equal(result.parsed.reason, "config-load-failed", broken);
      assert.equal(result.parsed.configError.code, "config-snapshot-restricted");
      assert.ok(result.parsed.lastPlanCreateCount > 0, "the next gateway start tries again");
      assert.equal(calls.some(call => call.startsWith("cron")), false);
      assert.ok(!`${result.stdout}${result.stderr}`.includes(secret));
    }
  });

  it("still finds a plugin without settings unconfigured", async () => {
    // `config get` fills in the defaults of an active plugin without settings.
    const { configSchema } = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    const defaults = schema => schema.default !== undefined ? schema.default : Object.fromEntries(Object.entries(schema.properties ?? {})
      .filter(([, child]) => child.default !== undefined).map(([key, child]) => [key, defaults(child)]));
    const filled = defaults(configSchema);
    assert.ok(Object.keys(filled).length > 5);
    const plugins = config => ({ "config get plugins --json": reply({ entries: { [PLUGIN]: { enabled: true, ...(config && { config }) } } }) });
    for (const replies of [{ [ADMIN]: reply({ ...full, sourceConfig: publicConfig }) }, { ...values, ...plugins() }, { ...values, ...plugins(filled) }]) {
      const { calls, openclaw } = host({ [READ]: reply(projection), ...replies });
      assert.equal((await runJsonSetupDirect(openclaw)).parsed.reason, "plugin-off-or-not-configured");
      assert.equal(added(calls), 0);
    }
    // One setting of its own is enough.
    const { calls, openclaw } = host({ [READ]: reply(projection), ...values, ...plugins({ ...filled, ...pluginConfig }) });
    await runJsonSetupDirect(openclaw);
    assert.equal(added(calls), 1);
  });
});

describe("runSetupFeatureCrons effective config snapshot", () => {
  it("fails closed by disabling only active exact direct jobs when native dispatch is unavailable", async () => {
    const calls = [];
    const result = await runJsonSetupDirect(
      (args) => {
        calls.push(args);
        if (args[0] === "--version") {
          return { ok: true, stdout: "OpenClaw test", stderr: "", status: 0 };
        }
        if (args.join(" ") === "cron list --json --all") {
          return {
            ok: true,
            stdout: JSON.stringify({
              jobs: [
                {
                  id: "critical-main",
                  agentId: "main",
                  name: "plur1bus classify-recent main",
                  enabled: true,
                  payload: { message: "/plur1bus internal classify-recent" },
                  delivery: { mode: "announce", channel: "telegram", to: "123" },
                },
                {
                  id: "custom-main",
                  agentId: "main",
                  name: "plur1bus classify-recent custom",
                  enabled: true,
                  payload: { message: "/plur1bus internal classify-recent\ncustom" },
                },
                {
                  id: "disabled-main",
                  agentId: "main",
                  name: "plur1bus classify-recent main",
                  enabled: false,
                  payload: { message: "/plur1bus internal classify-recent" },
                },
              ],
            }),
            stderr: "",
            status: 0,
          };
        }
        if (
          args.join(" ")
          === "cron edit critical-main --disable --name plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]"
        ) {
          return { ok: true, stdout: "{}", stderr: "", status: 0 };
        }
        throw new Error(`unexpected OpenClaw call: ${args.join(" ")}`);
      },
      ["--json"],
      () => {
        throw new Error("native command capability unavailable");
      },
    );

    assert.equal(result.exitCode, 0);
    assert.equal(result.parsed.reason, "native-command-capability-unavailable");
    assert.equal(result.parsed.lastPlanCreateCount, AUSGELIEFERTE_JOBS);
    assert.deepStrictEqual(
      calls.map((args) => args.join(" ")),
      [
        "--version",
        "cron list --json --all",
        "cron edit critical-main --disable --name plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]",
      ],
    );
    assert.deepStrictEqual(result.parsed.disabledJobs, ["plur1bus classify-recent main"]);
  });

  it("atomically migrates and restores a safety-marked shipped legacy job after repair", async () => {
    const mutations = [];
    const markedName =
      "plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]";
    const result = await runJsonSetupDirect((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
      if (args.join(" ") === "gateway call config.get --json") {
        return {
          ok: true,
          stdout: JSON.stringify(validCronConfigSnapshot({
            pluginConfig: { ...ALL_FEATURES_DISABLED, criticalPush: { enabled: true } },
          })),
          stderr: "",
          status: 0,
        };
      }
      if (args.join(" ") === "cron list --json --all") {
        return {
          ok: true,
          stdout: JSON.stringify({
            jobs: [{
              id: "critical-main",
              agentId: "main",
              name: markedName,
              enabled: false,
              payload: {
                message:
                  "/plur1bus internal classify-recent\n\n" +
                  "Delivery contract: the job returns JSON. If `pushMessages` is a non-empty array, " +
                  "send each array entry verbatim as a separate message, with no additional commentary. " +
                  "If `pushMessages` is absent or empty, reply with exactly NO_REPLY and nothing else — " +
                  "do not invent content.",
              },
              delivery: { mode: "announce", channel: "telegram", to: "123", accountId: "default" },
            }],
          }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "agents") {
        return {
          ok: true,
          stdout: JSON.stringify([{
            id: "main",
            bindings: 1,
            isDefault: true,
            workspace: "/tmp/main",
          }]),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && ["add", "edit"].includes(args[1])) {
        mutations.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      throw new Error(`unexpected OpenClaw call: ${args.join(" ")}`);
    });

    assert.equal(result.exitCode, 0);
    // criticalPush schaltet zwei Jobs frei: die markierte classify-Altlast wird
    // migriert, und der auto-accept-Job fehlt in diesem Bestand noch, wird also
    // angelegt. Beides gehoert zum selben Lauf.
    assert.deepStrictEqual(mutations, [[
      "cron",
      "add",
      "--name",
      "plur1bus auto-accept-stale main",
      "--command-argv",
      JSON.stringify(buildNativeFeatureCommandArgv({
        agentId: "main",
        feature: "auto-accept-stale",
        command: "/plur1bus internal auto-accept-stale",
      })),
      "--timeout-seconds",
      "600",
      "--output-max-bytes",
      "65536",
      "--cron",
      "50 4 * * *",
      "--session",
      "isolated",
      "--tz",
      "Europe/Berlin",
      "--description",
      "Turn critical cards left without a review for more than 24 hours into plain notes.",
      "--agent",
      "main",
      "--no-deliver",
      "--json",
    ], [
      "cron",
      "edit",
      "critical-main",
      "--name",
      "plur1bus classify-recent main",
      "--command-argv",
      JSON.stringify(buildNativeFeatureCommandArgv({
        agentId: "main",
        feature: "classify-recent",
        command: "/plur1bus internal classify-recent",
      })),
      "--timeout-seconds",
      "600",
      "--output-max-bytes",
      "65536",
      "--enable",
    ]]);
  });

  it("probes the same immutable native capabilities in normal and dry-run mode", async () => {
    const probes = [];
    const openclawImpl = (args) => {
      if (args[0] === "--version") {
        return { ok: true, stdout: "OpenClaw test", stderr: "", status: 0 };
      }
      if (args.join(" ") === "gateway call config.get --json") {
        return {
          ok: true,
          stdout: JSON.stringify(validCronConfigSnapshot({
            pluginConfig: { ...ALL_FEATURES_DISABLED, dailyConsolidation: { enabled: true } },
          })),
          stderr: "",
          status: 0,
        };
      }
      if (args.join(" ") === "cron list --json --all") {
        return { ok: true, stdout: JSON.stringify({ jobs: [] }), stderr: "", status: 0 };
      }
      if (args[0] === "agents") {
        return {
          ok: true,
          stdout: JSON.stringify([{ id: "main", bindings: 1, isDefault: true, workspace: "/tmp/main" }]),
          stderr: "",
          status: 0,
        };
      }
      return { ok: true, stdout: "{}", stderr: "", status: 0 };
    };
    const probe = (receivedOpenClaw) => {
      probes.push(receivedOpenClaw);
      return { ready: true, status: "native-command" };
    };

    await runJsonSetupDirect(openclawImpl, ["--json"], probe);
    await runJsonSetupDirect(openclawImpl, ["--json", "--dry-run"], probe);

    assert.deepStrictEqual(probes, [openclawImpl, openclawImpl]);
  });

  it("loads exactly one redacted config snapshot before planning and separates source gates from runtime routing", async () => {
    const calls = [];
    const cronAdds = [];
    const snapshot = validCronConfigSnapshot({
      pluginConfig: { ...ALL_FEATURES_DISABLED, dailyConsolidation: { enabled: true } },
      runtimeConfig: {
        bindings: [{ agentId: "main", match: { channel: "telegram", peer: { kind: "group", id: "-100123" } } }],
        channels: { telegram: { defaultAccount: "default", accounts: { default: { enabled: true } } } },
      },
    });
    const result = await runJsonSetupDirect((args, timeout) => {
      calls.push({ args, timeout });
      if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
      if (args.join(" ") === "gateway call config.get --json") {
        return { ok: true, stdout: JSON.stringify(snapshot), stderr: "", status: 0 };
      }
      if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: '{"jobs":[]}', stderr: "", status: 0 };
      if (args[0] === "agents" && args[1] === "list") {
        return { ok: true, stdout: '{"agents":[{"id":"main","bindings":1,"isDefault":true,"workspace":"/ws/main"}]}', stderr: "", status: 0 };
      }
      if (args[0] === "cron" && args[1] === "add") {
        cronAdds.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    assert.strictEqual(result.exitCode, 0);
    const configCalls = calls.filter(({ args }) => args.join(" ") === "gateway call config.get --json");
    assert.strictEqual(configCalls.length, 1);
    assert.strictEqual(configCalls[0].timeout, 60000);
    assert.strictEqual(cronAdds.length, 1);
    assert.ok(cronAdds[0].includes("plur1bus consolidate-daily main"));
  });

  it("fails closed and never reflects loader secrets for every invalid snapshot class", async () => {
    const secret = "SECRET_CANARY_B5";
    const failures = [
      { ok: false, stdout: secret, stderr: secret, status: 9, error: new Error(secret) },
      { ok: true, stdout: `{${secret}`, stderr: secret, status: 0 },
      { ok: true, stdout: JSON.stringify({ valid: false, issues: [{ message: secret }] }), stderr: secret, status: 0 },
      { ok: true, stdout: JSON.stringify({ valid: true, sourceConfig: [], runtimeConfig: { secret } }), stderr: secret, status: 0 },
    ];

    for (const configResult of failures) {
      const mutations = [];
      const result = await runJsonSetupDirect((args) => {
        if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
        if (args.join(" ") === "gateway call config.get --json") return configResult;
        if (args[0] === "cron") mutations.push(args);
        return { ok: false, stdout: secret, stderr: secret, status: 1 };
      });
      assert.strictEqual(result.exitCode, 0);
      assert.strictEqual(result.parsed.reason, "config-load-failed");
      assert.deepStrictEqual(mutations, []);
      assert.ok(!result.stdout.includes(secret));
      assert.ok(!result.stderr.includes(secret));
    }
  });

  it("creates the exact thirteen per-agent jobs without model, auth, token, or API overrides", async () => {
    const cronAdds = [];
    const snapshot = validCronConfigSnapshot({
      pluginConfig: {
        personaVoice: { enabled: true },
        afterthought: { enabled: true },
        dailyConsolidation: { enabled: true },
        recall: { supersession: { mode: "shadow" } },
        criticalPush: { enabled: true },
        merging: { enabled: true },
        skillMiner: { enabled: true, cron: "7 6 * * 2", timezone: null },
        obsidianBridge: {
          enabled: true,
          graphLinks: { semanticDiscovery: { enabled: true } },
        },
      },
      runtimeConfig: {
        bindings: [{
          agentId: "main",
          match: { channel: "telegram", accountId: "primary", peer: { kind: "group", id: "-100123" } },
        }],
        channels: { telegram: { accounts: { primary: { enabled: true, allowFrom: ["99999"] } } } },
      },
    });
    const result = await runJsonSetupDirect((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
      if (args.join(" ") === "gateway call config.get --json") return { ok: true, stdout: JSON.stringify(snapshot), stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: '{"jobs":[]}', stderr: "", status: 0 };
      if (args[0] === "agents" && args[1] === "list") {
        return { ok: true, stdout: '{"agents":[{"id":"main","bindings":1,"isDefault":true,"workspace":"/ws/main"}]}', stderr: "", status: 0 };
      }
      if (args[0] === "cron" && args[1] === "add") {
        cronAdds.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(cronAdds.length, 13);
    const byName = new Map(cronAdds.map((args) => [args[args.indexOf("--name") + 1], args]));
    assert.deepStrictEqual([...byName.keys()], [
      "plur1bus persona-evolve main",
      "plur1bus afterthought main",
      "plur1bus consolidate-daily main",
      "plur1bus auto-accept-stale main",
      "plur1bus embedding-drain main",
      "plur1bus emotion-refine main",
      "plur1bus post-turn-refine main",
      "plur1bus supersession-scan main",
      "plur1bus classify-recent main",
      "plur1bus rem-dream main",
      "plur1bus skill-miner main",
      "plur1bus discover-semantic-links main",
      "plur1bus gc-run main",
    ]);
    for (const args of cronAdds) {
      assert.deepStrictEqual(args.slice(args.indexOf("--agent"), args.indexOf("--agent") + 2), ["--agent", "main"]);
      assert.deepStrictEqual(args.slice(args.indexOf("--session"), args.indexOf("--session") + 2), ["--session", "isolated"]);
      for (const forbidden of ["--model", "--fallbacks", "--token", "--auth", "--api-key", "--apiKey"]) {
        assert.ok(!args.includes(forbidden), `${byName.get(args)?.[0] || "job"} must not carry ${forbidden}`);
      }
    }

    const schedule = (name, flag) => {
      const args = byName.get(name);
      return args[args.indexOf(flag) + 1];
    };
    assert.strictEqual(schedule("plur1bus persona-evolve main", "--cron"), "15 4 * * *");
    assert.strictEqual(schedule("plur1bus afterthought main", "--every"), "60s");
    assert.strictEqual(schedule("plur1bus post-turn-refine main", "--every"), "1200s");
    assert.strictEqual(schedule("plur1bus supersession-scan main", "--every"), "3600s");
    assert.strictEqual(schedule("plur1bus consolidate-daily main", "--cron"), "0 4 * * *");
    // Erster Agent auf der Basisminute, klar getrennt von gc-run um 04:45.
    assert.strictEqual(schedule("plur1bus auto-accept-stale main", "--cron"), "50 4 * * *");
    assert.strictEqual(schedule("plur1bus consolidate-daily main", "--tz"), "Europe/Berlin");
    assert.strictEqual(schedule("plur1bus classify-recent main", "--every"), "10800s");
    assert.strictEqual(schedule("plur1bus rem-dream main", "--cron"), "15 1 * * *");
    assert.strictEqual(schedule("plur1bus rem-dream main", "--tz"), "Europe/Berlin");
    assert.strictEqual(schedule("plur1bus skill-miner main", "--cron"), "7 6 * * 2");
    assert.ok(!byName.get("plur1bus skill-miner main").includes("--tz"));
    assert.strictEqual(schedule("plur1bus discover-semantic-links main", "--cron"), "0 2 * * *");
    assert.strictEqual(schedule("plur1bus discover-semantic-links main", "--tz"), "Europe/Berlin");

    for (const name of ["plur1bus afterthought main", "plur1bus classify-recent main"]) {
      const args = byName.get(name);
      assert.ok(args.includes("--announce"));
      assert.deepStrictEqual(args.slice(args.indexOf("--to"), args.indexOf("--to") + 2), ["--to", "-100123"]);
      assert.deepStrictEqual(args.slice(args.indexOf("--account"), args.indexOf("--account") + 2), ["--account", "primary"]);
      const feature = name.includes("afterthought") ? "afterthought" : "classify-recent";
      assert.deepStrictEqual(
        JSON.parse(args[args.indexOf("--command-argv") + 1]),
        buildNativeFeatureCommandArgv({
          agentId: "main",
          feature,
          command: `/plur1bus internal ${feature}`,
        }),
      );
      assert.ok(!args.includes("--message"));
    }
    for (const [name, args] of byName) {
      if (name.includes("afterthought") || name.includes("classify-recent")) continue;
      assert.ok(args.includes("--no-deliver"));
      assert.ok(!args.includes("--announce"));
    }
  });

  it("migrates shipped consolidation schedules with timezone through cron edit", async () => {
    const cronEdits = [];
    const jobs = [
      ["c-main", "main", "0 3 * * *"],
      ["c-bernhardine", "bernhardine", "0 4 * * *"],
      ["c-heisenberg", "heisenberg", "0 4 * * *"],
    ].map(([id, agentId, expr]) => ({
      id,
      agentId,
      name: `plur1bus consolidate-daily ${agentId}`,
      enabled: true,
      payload: { message: "/plur1bus internal consolidate-daily" },
      schedule: { kind: "cron", expr },
      delivery: { mode: "none" },
    }));
    const snapshot = validCronConfigSnapshot({ pluginConfig: { dailyConsolidation: { enabled: true } } });
    const result = await runJsonSetupDirect((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
      if (args.join(" ") === "gateway call config.get --json") {
        return { ok: true, stdout: JSON.stringify(snapshot), stderr: "", status: 0 };
      }
      if (args[0] === "cron" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ jobs }), stderr: "", status: 0 };
      }
      if (args[0] === "agents" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ agents: [
            { id: "main", bindings: 1, isDefault: true, workspace: "/ws/main" },
            { id: "bernhardine", bindings: 1, workspace: "/ws/bernhardine" },
            { id: "heisenberg", bindings: 1, workspace: "/ws/heisenberg" },
          ] }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && args[1] === "edit") {
        cronEdits.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    assert.strictEqual(result.exitCode, 0);
    assert.deepStrictEqual(cronEdits, [
      ["cron", "edit", "c-main", "--command-argv", JSON.stringify(buildNativeFeatureCommandArgv({ agentId: "main", feature: "consolidate-daily", command: "/plur1bus internal consolidate-daily" })), "--timeout-seconds", "600", "--output-max-bytes", "65536", "--cron", "0 4 * * *", "--tz", "Europe/Berlin"],
      ["cron", "edit", "c-bernhardine", "--command-argv", JSON.stringify(buildNativeFeatureCommandArgv({ agentId: "bernhardine", feature: "consolidate-daily", command: "/plur1bus internal consolidate-daily" })), "--timeout-seconds", "600", "--output-max-bytes", "65536", "--cron", "15 4 * * *", "--tz", "Europe/Berlin"],
      ["cron", "edit", "c-heisenberg", "--command-argv", JSON.stringify(buildNativeFeatureCommandArgv({ agentId: "heisenberg", feature: "consolidate-daily", command: "/plur1bus internal consolidate-daily" })), "--timeout-seconds", "600", "--output-max-bytes", "65536", "--cron", "30 4 * * *", "--tz", "Europe/Berlin"],
    ]);
  });

  it("never provisions from feature flags that exist only in runtimeConfig", async () => {
    const unexpected = [];
    const runtimeOnlyFeatures = {
      plugins: {
        entries: {
          "memory-lancedb-namespaced": {
            config: {
              personaVoice: { enabled: true },
              afterthought: { enabled: true },
              dailyConsolidation: { enabled: true },
              criticalPush: { enabled: true },
              merging: { enabled: true },
              skillMiner: { enabled: true },
              obsidianBridge: {
                enabled: true,
                graphLinks: { semanticDiscovery: { enabled: true } },
              },
            },
          },
        },
      },
    };
    const result = await runJsonSetupDirect((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
      if (args.join(" ") === "gateway call config.get --json") {
        return {
          ok: true,
          // Silent source baseline: anything provisioned here could only have come
          // from runtimeConfig, which is exactly what must not happen.
          stdout: JSON.stringify(validCronConfigSnapshot({
            pluginConfig: ALL_FEATURES_DISABLED,
            runtimeConfig: runtimeOnlyFeatures,
          })),
          stderr: "",
          status: 0,
        };
      }
      if (args.join(" ") === "cron list --json --all") return { ok: true, stdout: JSON.stringify({ jobs: [] }), stderr: "", status: 0 };
      if (args.join(" ") === "agents list --json") {
        return { ok: true, stdout: JSON.stringify([{ id: "main", bindings: 1, isDefault: true, workspace: "/ws/main" }]), stderr: "", status: 0 };
      }
      unexpected.push(args);
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });
    assert.strictEqual(result.exitCode, 0);
    assert.deepStrictEqual(unexpected, []);
    assert.deepStrictEqual(result.parsed.plan, { create: [], skip: [], update: [] });
  });

  for (const [name, pluginConfig] of [
    ["both of their features off", { merging: { enabled: false }, semanticLens: { enabled: false }, obsidianBridge: { enabled: false } }],
    ["every feature off", ALL_FEATURES_DISABLED],
  ]) {
    it(`turns the jobs of the old installer into commands with ${name}`, async () => {
      const job = (id, jobName, message, extra) => ({
        id, name: jobName, agentId: "main", enabled: true, delivery: { mode: "none" },
        schedule: { kind: "cron", expr: "15 1 * * *", tz: "Europe/Berlin" }, payload: { kind: "agentTurn", message, timeoutSeconds: 600 }, ...extra,
      });
      const rem = "/plur1bus internal rem-dream";
      const jobs = [
        job("rem", "plur1bus-rem-dream-daily", rem),
        job("discover", "plur1bus-semantic-discover-daily", "/plur1bus internal discover-semantic-links"),
        job("own-command", "plur1bus-rem-dream-daily", `${rem}\nund schick mir das Ergebnis`),
        job("own-name", "Mein Traum", rem),
        job("off", "plur1bus-rem-dream-daily", rem, { enabled: false }),
      ];
      const edits = [];
      const run = () => runJsonSetupDirect((args) => {
        const reply = (value) => ({ ok: true, stdout: JSON.stringify(value), stderr: "", status: 0 });
        if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
        if (args.join(" ") === "gateway call config.get --json") return reply(validCronConfigSnapshot({ pluginConfig }));
        if (args.join(" ") === "cron list --json --all") return reply({ jobs });
        // The installer always used the agent main, bound or not.
        if (args.join(" ") === "agents list --json") return reply([{ id: "eva", bindings: 1, isDefault: true, workspace: "/ws/eva" }]);
        if (args[1] === "edit") edits.push(args);
        return reply({});
      });
      await run();
      assert.deepStrictEqual(edits.map((args) => args[2]).sort(), ["discover", "rem"]);
      for (const args of edits) {
        const argv = JSON.parse(args[args.indexOf("--command-argv") + 1]);
        jobs.find(({ id }) => id === args[2]).payload = { kind: "command", argv, timeoutSeconds: 600, outputMaxBytes: 65536 };
        assert.equal(argv[argv.indexOf("--agent") + 1], "main");
      }
      edits.length = 0;
      await run();
      assert.deepStrictEqual(edits, []);
    });
  }

  it("turns off the old installer's job where the same job runs under its current name", async () => {
    const native = (feature) => ({ kind: "command", timeoutSeconds: 600, outputMaxBytes: 65536,
      argv: buildNativeFeatureCommandArgv({ agentId: "main", feature, command: `/plur1bus internal ${feature}` }) });
    const at = { "discover-semantic-links": "0 2 * * *", "rem-dream": "15 1 * * *" };
    const installerName = { "discover-semantic-links": "plur1bus-semantic-discover-daily", "rem-dream": "plur1bus-rem-dream-daily" };
    const job = (feature, id, name, extra) => ({ id, name, agentId: "main", enabled: true, delivery: { mode: "none" },
      schedule: { kind: "cron", expr: at[feature], tz: "Europe/Berlin" }, payload: native(feature), ...extra });
    const setup = async (jobs) => {
      const edits = [];
      const result = await runJsonSetupDirect((args) => {
        const reply = (value) => ({ ok: true, stdout: JSON.stringify(value), stderr: "", status: 0 });
        if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
        if (args.join(" ") === "gateway call config.get --json") return reply(validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, merging: { enabled: true }, semanticLens: { enabled: true } } }));
        if (args.join(" ") === "cron list --json --all") return reply({ jobs });
        if (args.join(" ") === "agents list --json") return reply([{ id: "main", bindings: 1, isDefault: true, workspace: "/ws/main" }]);
        edits.push(args);
        const edited = args[1] === "edit" && jobs.find(({ id }) => id === args[2]);
        if (edited && args.includes("--disable")) edited.enabled = false;
        return reply({});
      });
      assert.equal(result.exitCode, 0);
      return edits;
    };
    for (const feature of Object.keys(at)) {
      const other = Object.keys(at).find((name) => name !== feature);
      const rest = job(other, "rest", `plur1bus ${other} main`);
      const installer = (extra) => job(feature, "installer", installerName[feature], extra);
      const current = (extra) => job(feature, "current", `plur1bus ${feature} main`, extra);
      const pair = [rest, installer(), current()];
      assert.deepStrictEqual(await setup(pair), [["cron", "edit", "installer", "--disable"]], feature);
      assert.deepStrictEqual(await setup(pair), [], "the next run changes nothing");
      const turn = await setup([rest, installer({ payload: { kind: "agentTurn", message: `/plur1bus internal ${feature}`, timeoutSeconds: 300 } }), current()]);
      assert.equal(turn.length, 1, "an old agent turn is migrated in the same edit");
      assert.ok(turn[0].includes("--command-argv") && turn[0].includes("--disable"));

      const schedule = { kind: "cron", expr: "30 5 * * *", tz: "Europe/Berlin" };
      for (const [reason, jobs] of [
        ["the only one", [installer()]],
        ["the current one is off", [installer(), current({ enabled: false })]],
        ["own time", [installer({ schedule }), current()]],
        ["own name", [job(feature, "own", "Meine Nacht"), current()]],
        ["own command", [installer({ payload: { ...native(feature), argv: ["/bin/true"] } }), current()]],
        ["the other one is the user's", [installer(), job(feature, "own", "Meine Nacht")]],
      ]) assert.deepStrictEqual(await setup([rest, ...jobs]), [], `${feature}: ${reason}`);
    }
  });

  it("turns old agent turns of features that are off into commands and creates nothing", async () => {
    const turn = (id, feature, extra) => ({
      id, name: `plur1bus ${feature} main`, agentId: "main", enabled: true, delivery: { mode: "none" },
      schedule: { kind: "cron", expr: "0 4 * * *" }, payload: { kind: "agentTurn", message: `/plur1bus internal ${feature}` }, ...extra,
    });
    const announce = { mode: "announce", channel: "telegram", to: "123" };
    const contract = MESSAGE_CONTRACT_MIGRATIONS.find(({ replace }) => replace.endsWith("classify-recent")).find;
    const shipped = ["persona-evolve", "consolidate-daily", "rem-dream", "skill-miner", "discover-semantic-links", "gc-run"];
    const jobs = [
      ...shipped.map((feature) => turn(feature, feature)),
      turn("afterthought", "afterthought", { delivery: announce }),
      turn("classify-recent", "classify-recent", { delivery: announce, payload: { kind: "agentTurn", message: contract } }),
      turn("announced", "gc-run", { name: "plur1bus gc-run", delivery: announce }),
      turn("changed", "skill-miner", { payload: { kind: "agentTurn", message: "/plur1bus internal skill-miner\nnur montags" } }),
      turn("options", "skill-miner", { payload: { kind: "agentTurn", message: "/plur1bus internal skill-miner", model: "own" } }),
      turn("renamed", "skill-miner", { name: "Meine Skills" }),
      turn("off", "skill-miner", { enabled: false }),
      // Their handlers work even with the feature off, and they never shipped as agent turns.
      turn("emotion", "emotion-refine"),
      turn("stale", "auto-accept-stale"),
    ];
    const calls = [];
    const run = () => runJsonSetupDirect((args) => {
      const reply = (value) => ({ ok: true, stdout: JSON.stringify(value), stderr: "", status: 0 });
      if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
      if (args.join(" ") === "gateway call config.get --json") return reply(validCronConfigSnapshot({ pluginConfig: ALL_FEATURES_DISABLED }));
      if (args.join(" ") === "cron list --json --all") return reply({ jobs });
      if (args.join(" ") === "agents list --json") return reply([{ id: "main", bindings: 1, isDefault: true, workspace: "/ws/main" }]);
      calls.push(args);
      return reply({});
    });
    const first = await run();
    assert.deepStrictEqual(first.parsed.plan.create, []);
    assert.ok(calls.every((args) => args[1] === "edit"));
    assert.deepStrictEqual(calls.map((args) => args[2]).sort(), [...shipped, "afterthought", "classify-recent", "announced"].sort());
    for (const args of calls) {
      const job = jobs.find(({ id }) => id === args[2]);
      const argv = JSON.parse(args[args.indexOf("--command-argv") + 1]);
      assert.equal(argv.at(-1), job.id === "announced" ? "gc-run" : job.id);
      assert.equal(args.includes("--no-deliver"), job.id === "announced");
      assert.equal(args.includes("--disable") || args.includes("--enable"), false);
      job.payload = { kind: "command", argv, timeoutSeconds: 600, outputMaxBytes: 65536 };
      if (args.includes("--no-deliver")) job.delivery = { mode: "none" };
    }
    calls.length = 0;
    const second = await run();
    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(second.parsed.plan.update, []);
  });

  it("rejects --account without --agent before any cron read or mutation", async () => {
    const unexpected = [];
    const result = await runJsonSetupDirect((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
      if (args.join(" ") === "gateway call config.get --json") {
        return {
          ok: true,
          stdout: JSON.stringify(validCronConfigSnapshot({ pluginConfig: { criticalPush: { enabled: true } } })),
          stderr: "",
          status: 0,
        };
      }
      unexpected.push(args);
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    }, ["--json", "--account", "primary"]);
    assert.strictEqual(result.parsed.reason, "agent-required");
    assert.deepStrictEqual(unexpected, []);
  });

  it("rejects missing, option-like, or invalid explicit agent/account values without cron access", async () => {
    const invalidArgv = [
      ["--json", "--agent"],
      ["--json", "--agent", "--account", "primary"],
      ["--json", "--agent", "../main"],
      ["--json", "--account"],
      ["--json", "--agent", "main", "--account", "--dry-run"],
      ["--json", "--agent", "main", "--account", "__OPENCLAW_REDACTED__"],
    ];

    for (const argv of invalidArgv) {
      const calls = [];
      const result = await runJsonSetupDirect((args) => {
        calls.push(args);
        if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
        return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
      }, argv);
      assert.strictEqual(result.parsed.reason, "invalid-arguments");
      assert.deepStrictEqual(calls, [["--version"]]);
    }
  });
});

describe("runSetupFeatureCrons --json", () => {
  it("prints one JSON object and exit 0 when the CLI is unavailable", async () => {
    const result = await runJsonSetupWith(() => ({ ok: false, stdout: "", stderr: "missing", status: 1 }));
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(result.parsed.lastPlanCreateCount, AUSGELIEFERTE_JOBS);
    assert.strictEqual(result.parsed.reason, "cli-unavailable");
  });

  it("prints one JSON object and exit 0 when cron list fails", async () => {
    const calls = [];
    const secret = "CRON_LIST_SECRET_B5";
    const result = await runJsonSetupWith((args) => {
      calls.push(args);
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") return { ok: false, stdout: secret, stderr: secret, status: 1 };
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(result.parsed.lastPlanCreateCount, 3);
    assert.strictEqual(result.parsed.reason, "cron-list-failed");
    assert.strictEqual(calls.length, 2);
    assert.ok(!result.stdout.includes(secret));
  });

  it("prints one JSON object and exit 0 when cron list JSON is unparseable", async () => {
    const secret = "CRON_PARSE_SECRET_B5";
    const result = await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: `{${secret}`, stderr: "", status: 0 };
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(result.parsed.lastPlanCreateCount, 3);
    assert.strictEqual(result.parsed.reason, "cron-list-parse-failed");
    assert.ok(!result.stdout.includes(secret));
  });

  it("prints one JSON object and exit 0 on unexpected top-level errors", async () => {
    const secret = "UNEXPECTED_SECRET_B5";
    const result = await runJsonSetupWith(() => {
      throw new Error(secret);
    });
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(result.parsed.lastPlanCreateCount, AUSGELIEFERTE_JOBS);
    assert.strictEqual(result.parsed.reason, "unexpected-error");
    assert.strictEqual(result.parsed.message, "unexpected setup failure");
    assert.ok(!result.stdout.includes(secret));
  });

  it("does not emit announce args for automatic disabled afterthought jobs without delivery", async () => {
    const cronAdds = [];
    const result = await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: JSON.stringify({ jobs: [] }), stderr: "", status: 0 };
      if (args[0] === "agents" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            agents: [
              { id: "main", bindings: 2, isDefault: true, workspace: "/ws/main" },
            ],
          }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && args[1] === "add") {
        cronAdds.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    assert.strictEqual(result.exitCode, 0);
    const afterthoughtAdd = cronAdds.find((args) => args.includes("--name") && args.includes("plur1bus afterthought main"));
    assert.ok(afterthoughtAdd, "afterthought cron add call must be present");
    assert.ok(!afterthoughtAdd.includes("--announce"), "automatic disabled afterthought must not wire --announce");
    assert.ok(!afterthoughtAdd.includes("--channel"), "automatic disabled afterthought must not wire --channel");
    assert.ok(!afterthoughtAdd.includes("--to"), "automatic disabled afterthought must not wire --to");
  });

  it("emits --announce/--channel/--to/--account (no --disabled) for automatic afterthought when delivery is derivable", async () => {
    const cronAdds = [];
    const result = await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            jobs: [
              {
                agentId: "main",
                name: "plur1bus-morning-review-main",
                delivery: { mode: "announce", channel: "telegram", to: "10000002", accountId: "telegram-main" },
              },
            ],
          }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "agents" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ agents: [{ id: "main", bindings: 2, isDefault: true, workspace: "/ws/main" }] }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && args[1] === "add") {
        cronAdds.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    assert.strictEqual(result.exitCode, 0);
    const afterthoughtAdd = cronAdds.find((args) => args.includes("--name") && args.includes("plur1bus afterthought main"));
    assert.ok(afterthoughtAdd, "automatic afterthought cron add call for main must be present");
    assert.ok(afterthoughtAdd.includes("--announce"), "derivable delivery should announce");
    assert.deepStrictEqual(afterthoughtAdd.slice(afterthoughtAdd.indexOf("--channel"), afterthoughtAdd.indexOf("--channel") + 2), ["--channel", "telegram"]);
    assert.deepStrictEqual(afterthoughtAdd.slice(afterthoughtAdd.indexOf("--to"), afterthoughtAdd.indexOf("--to") + 2), ["--to", "10000002"]);
    assert.deepStrictEqual(afterthoughtAdd.slice(afterthoughtAdd.indexOf("--account"), afterthoughtAdd.indexOf("--account") + 2), ["--account", "telegram-main"]);
    assert.ok(!afterthoughtAdd.includes("--disabled"), "derivable delivery must not be created disabled");
  });

  it("emits --no-deliver for jobs planned without a delivery target (persona-evolve, disabled afterthought)", async () => {
    // Without an explicit delivery flag, `openclaw cron add` defaults the job
    // to announce -> channel "last". Isolated cron sessions have no "last
    // active chat", so that delivery fail-closes at runtime (observed on the
    // 2026-07-16 install: all three persona-evolve jobs were created with
    // "announce -> last (no route, will fail-closed)").
    const cronAdds = [];
    const result = await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: JSON.stringify({ jobs: [] }), stderr: "", status: 0 };
      if (args[0] === "agents" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ agents: [{ id: "main", bindings: 2, isDefault: true, workspace: "/ws/main" }] }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && args[1] === "add") {
        cronAdds.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    assert.strictEqual(result.exitCode, 0);
    const personaAdd = cronAdds.find((args) => args.includes("plur1bus persona-evolve main"));
    assert.ok(personaAdd, "persona-evolve cron add call must be present");
    assert.ok(personaAdd.includes("--no-deliver"), "persona-evolve (needsDelivery: false) must pin delivery off");
    assert.ok(!personaAdd.includes("--announce"), "persona-evolve must not announce");
    const afterthoughtAdd = cronAdds.find((args) => args.includes("plur1bus afterthought main"));
    assert.ok(afterthoughtAdd, "afterthought cron add call must be present");
    assert.ok(afterthoughtAdd.includes("--no-deliver"), "disabled afterthought without target must pin delivery off");
  });

  it("does not emit --no-deliver when a delivery target is present", async () => {
    const cronAdds = [];
    await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            jobs: [
              {
                agentId: "main",
                name: "plur1bus-morning-review-main",
                delivery: { mode: "announce", channel: "telegram", to: "10000002", accountId: "telegram-main" },
              },
            ],
          }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "agents" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ agents: [{ id: "main", bindings: 2, isDefault: true, workspace: "/ws/main" }] }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && args[1] === "add") {
        cronAdds.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    const afterthoughtAdd = cronAdds.find((args) => args.includes("plur1bus afterthought main"));
    assert.ok(afterthoughtAdd.includes("--announce"), "derivable delivery should announce");
    assert.ok(!afterthoughtAdd.includes("--no-deliver"), "announce jobs must not also pass --no-deliver");
  });

  it("repairs existing persona-evolve jobs with announce->last via cron edit --no-deliver", async () => {
    const cronEdits = [];
    const result = await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            jobs: [
              {
                id: "job-p1",
                name: "plur1bus persona-evolve main",
                agentId: "main",
                payload: { message: "/plur1bus internal persona-evolve" },
                delivery: { mode: "announce", channel: "last" },
              },
              {
                id: "job-a1",
                name: "plur1bus afterthought main",
                agentId: "main",
                payload: { message: "/plur1bus internal afterthought" },
                delivery: { mode: "announce", channel: "telegram", to: "10000002" },
              },
            ],
          }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "agents" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ agents: [{ id: "main", bindings: 2, isDefault: true, workspace: "/ws/main" }] }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && args[1] === "edit") {
        cronEdits.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      if (args[0] === "cron" && args[1] === "add") return { ok: true, stdout: "{}", stderr: "", status: 0 };
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    assert.strictEqual(result.exitCode, 0);
    const noDeliverEdit = cronEdits.find((args) => args.includes("job-p1"));
    assert.ok(noDeliverEdit, "cron edit for the broken persona-evolve job must be issued");
    assert.ok(noDeliverEdit.includes("--no-deliver"), "edit must pin delivery off");
    assert.ok(!noDeliverEdit.includes("--message"), "delivery-only migration must not touch the message");
  });

  it("disables and removes delivery from an owned delivery job with an unsafe target", async () => {
    const cronEdits = [];
    const result = await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            jobs: [{
              id: "job-a2",
              name: "plur1bus afterthought main",
              agentId: "main",
              enabled: true,
              payload: { message: "/plur1bus internal afterthought" },
              delivery: { mode: "announce", channel: "last" },
            }],
          }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "agents" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ agents: [{ id: "main", bindings: 1, isDefault: true, workspace: "/ws/main" }] }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && args[1] === "edit") {
        cronEdits.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      if (args[0] === "cron" && args[1] === "add") return { ok: true, stdout: "{}", stderr: "", status: 0 };
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    });

    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(cronEdits.length, 1);
    assert.deepStrictEqual(cronEdits[0].slice(0, 3), ["cron", "edit", "job-a2"]);
    assert.ok(cronEdits[0].includes("--command-argv"));
    assert.ok(cronEdits[0].includes("--disable"));
    assert.ok(cronEdits[0].includes("--no-deliver"));
  });

  it("keeps explicit --agent afterthought disabled without a concrete delivery target", async () => {
    const cronAdds = [];
    const result = await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: JSON.stringify({ jobs: [] }), stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "add") {
        cronAdds.push(args);
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    }, ["--json", "--agent", "main"]);

    assert.strictEqual(result.exitCode, 0);
    const afterthoughtAdd = cronAdds.find((args) => args.includes("--name") && args.includes("plur1bus afterthought main"));
    assert.ok(afterthoughtAdd, "explicit-agent afterthought cron add call must be present");
    assert.ok(afterthoughtAdd.includes("--disabled"));
    assert.ok(afterthoughtAdd.includes("--no-deliver"));
    assert.ok(!afterthoughtAdd.includes("--announce"));
  });
});

describe("parseFeatureCronBootstrapLastPlanCreateCount", () => {
  it("is exported", () => {
    assert.strictEqual(typeof parseFeatureCronBootstrapLastPlanCreateCount, "function");
  });

  it("prefers explicit lastPlanCreateCount from script JSON", () => {
    assert.strictEqual(
      parseFeatureCronBootstrapLastPlanCreateCount(JSON.stringify({ lastPlanCreateCount: 7, plan: { create: [] }, results: [] })),
      7,
    );
  });

  it("preserves failedCreates + disabledDeliveryCreates when explicit count is absent", () => {
    const stdout = JSON.stringify({
      plan: {
        create: [
          { needsDelivery: true, enabled: false },
          { needsDelivery: false, enabled: true },
          { needsDelivery: true, enabled: false },
        ],
      },
      results: [
        { ok: true },
        { ok: false },
      ],
    });
    assert.strictEqual(parseFeatureCronBootstrapLastPlanCreateCount(stdout), 3);
  });

  it("returns 1 when stdout parses but is not a JSON object", () => {
    assert.strictEqual(parseFeatureCronBootstrapLastPlanCreateCount("[]"), 1);
    assert.strictEqual(parseFeatureCronBootstrapLastPlanCreateCount('"hello"'), 1);
    assert.strictEqual(parseFeatureCronBootstrapLastPlanCreateCount("null"), 1);
  });

  it("returns 1 when stdout is unparseable", () => {
    assert.strictEqual(parseFeatureCronBootstrapLastPlanCreateCount("{not-json"), 1);
    assert.strictEqual(parseFeatureCronBootstrapLastPlanCreateCount(""), 1);
  });
});

describe("runDeferredFeatureCronBootstrap marker gating", () => {
  it("is exported", () => {
    assert.strictEqual(typeof runDeferredFeatureCronBootstrap, "function");
  });

  it("can force the safety run despite a fresh successful marker", async () => {
    const baseDbPath = makeTempDir("feature-cron-bootstrap-force-");
    const markerPath = path.join(baseDbPath, ".feature-crons-setup.json");
    writeFileSync(markerPath, JSON.stringify({
      pluginVersion: "7.1.6",
      lastRunAt: new Date().toISOString(),
      lastPlanCreateCount: 0,
    }));
    let spawned = 0;

    await runDeferredFeatureCronBootstrap(makeApi(), {
      cfg: {},
      baseDbPath,
      force: true,
      spawnImpl: () => {
        spawned += 1;
        return fakeChild({ stdout: JSON.stringify({ lastPlanCreateCount: 0 }), closeCode: 0 });
      },
    });

    assert.equal(spawned, 1);
  });

  it("retries a forced safety run in the current process until setup is no longer skipped", async () => {
    const baseDbPath = makeTempDir("feature-cron-bootstrap-retry-");
    const waits = [];
    let spawned = 0;

    const result = await runDeferredFeatureCronBootstrap(makeApi(), {
      cfg: {},
      baseDbPath,
      force: true,
      safetyRetryDelaysMs: [0, 5, 10],
      waitImpl: async (delayMs) => {
        waits.push(delayMs);
      },
      spawnImpl: () => {
        spawned += 1;
        return fakeChild({
          stdout: spawned === 1
            ? JSON.stringify({
              skipped: true,
              reason: "native-command-capability-unavailable",
              lastPlanCreateCount: 7,
            })
            : spawned === 2
              ? JSON.stringify({
                dryRun: false,
                plan: { create: [], skip: [], update: [{ enable: true }] },
                results: [{
                  action: "safety-recovery",
                  ok: false,
                }],
                lastPlanCreateCount: 1,
              })
              : JSON.stringify({
              dryRun: false,
              plan: { create: [], skip: [], update: [] },
              lastPlanCreateCount: 0,
            }),
          closeCode: 0,
        });
      },
    });

    assert.equal(spawned, 3);
    assert.deepStrictEqual(waits, [5, 10]);
    assert.deepStrictEqual(result, { ok: true, safetyPending: false, attempts: 3 });
  });

  it("writes the marker on a successful run (close code 0)", async () => {
    const baseDbPath = makeTempDir("feature-cron-bootstrap-ok-");
    const markerPath = path.join(baseDbPath, ".feature-crons-setup.json");
    const api = makeApi();

    await runDeferredFeatureCronBootstrap(api, {
      cfg: {},
      baseDbPath,
      spawnImpl: () => fakeChild({ stdout: JSON.stringify({ lastPlanCreateCount: 0 }), closeCode: 0 }),
    });

    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    assert.strictEqual(marker.lastPlanCreateCount, 0);
    assert.ok(marker.lastRunAt, "marker should carry a fresh lastRunAt");
  });

  it("does not overwrite a previous marker when the spawned run fails (close code != 0)", async () => {
    const baseDbPath = makeTempDir("feature-cron-bootstrap-fail-");
    const markerPath = path.join(baseDbPath, ".feature-crons-setup.json");
    const previousMarker = { pluginVersion: PV, lastRunAt: new Date(NOW - 25 * 60 * 60 * 1000).toISOString(), lastPlanCreateCount: 0 };
    writeFileSync(markerPath, JSON.stringify(previousMarker, null, 2));
    const api = makeApi();

    await runDeferredFeatureCronBootstrap(api, {
      cfg: {},
      baseDbPath,
      spawnImpl: () => fakeChild({ stdout: "", closeCode: 1 }),
    });

    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    assert.deepStrictEqual(marker, previousMarker, "marker must be untouched after a failed run");
  });

  it("does not write a marker at all when the spawned run fails and no marker existed before", async () => {
    const baseDbPath = makeTempDir("feature-cron-bootstrap-fail-nomarker-");
    const markerPath = path.join(baseDbPath, ".feature-crons-setup.json");
    const api = makeApi();

    await runDeferredFeatureCronBootstrap(api, {
      cfg: {},
      baseDbPath,
      spawnImpl: () => fakeChild({ stdout: "", emitError: true }),
    });

    assert.throws(() => readFileSync(markerPath, "utf8"), /ENOENT/);
  });
});

describe("runSetupFeatureCrons Message-Contract-Migration", () => {
  const OLD_CONTRACT =
    "/plur1bus internal afterthought\n\n" +
    "Delivery contract: the job returns JSON. If it has a `text` field, " +
    "send exactly that text as the message, verbatim, with no additional " +
    "commentary. If `skipped` is true, output NOTHING at all.";

  function implWithExistingOldContract({ editResult } = {}) {
    const cronEdits = [];
    const impl = (args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok\n", stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            jobs: [
              { id: "at-main", agentId: "main", name: "plur1bus afterthought main", payload: { message: OLD_CONTRACT } },
              { id: "pe-main", agentId: "main", name: "plur1bus persona-evolve main", payload: { message: "/plur1bus internal persona-evolve" } },
              { id: "sm-main", agentId: "main", name: "plur1bus skill-miner main", payload: { message: "/plur1bus internal skill-miner" }, delivery: { mode: "none" } },
            ],
          }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "agents" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ agents: [{ id: "main", bindings: 2, isDefault: true, workspace: "/ws/main" }] }),
          stderr: "",
          status: 0,
        };
      }
      if (args[0] === "cron" && args[1] === "edit") {
        cronEdits.push(args);
        return editResult ?? { ok: true, stdout: "{}", stderr: "", status: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", status: 1 };
    };
    return { impl, cronEdits };
  }

  it("migriert alle exakten alten Carrier-Jobs auf native Commands", async () => {
    const { impl, cronEdits } = implWithExistingOldContract();
    const result = await runJsonSetupWith(impl);
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(cronEdits.length, 3, "jeder exakte alte Carrier-Job wird einmal migriert");
    assert.deepStrictEqual(cronEdits.map((args) => args[2]), ["at-main", "pe-main", "sm-main"]);
    assert.ok(cronEdits.every((args) => args.includes("--command-argv") && !args.includes("--message")));
    assert.ok(cronEdits[0].includes("--disable"));
    assert.strictEqual(result.parsed.lastPlanCreateCount, 1, "afterthought still needs a delivery target");
  });

  it("dry-run plant das Update, ruft aber kein cron edit auf", async () => {
    const { impl, cronEdits } = implWithExistingOldContract();
    const result = await runJsonSetupWith(impl, ["--json", "--dry-run"]);
    assert.strictEqual(result.exitCode, 0);
    assert.strictEqual(cronEdits.length, 0);
    assert.strictEqual(result.parsed.plan.update.length, 3);
  });

  it("fehlgeschlagenes Update erhöht lastPlanCreateCount (Retry beim nächsten Lauf)", async () => {
    const { impl } = implWithExistingOldContract({ editResult: { ok: false, stdout: "", stderr: "edit failed", status: 1 } });
    const result = await runJsonSetupWith(impl);
    assert.strictEqual(result.exitCode, 0);
    assert.ok(result.parsed.lastPlanCreateCount >= 1, "failed update zählt als pending");
  });

  it("O-14 setup never copies raw stderr from cron add or edit into JSON output", async () => {
    const secretAdd = "SECRET_ADD_STDERR_O14";
    const secretEdit = "SECRET_EDIT_STDERR_O14";
    const { impl } = implWithExistingOldContract({
      editResult: { ok: false, stdout: "", stderr: secretEdit, status: 2 },
    });
    const editRes = await runJsonSetupWith(impl);
    assert.strictEqual(editRes.exitCode, 0);
    assert.ok(!editRes.stdout.includes(secretEdit));
    assert.ok(editRes.parsed.results.some((r) => r.ok === false && r.reason === "cron_edit_failed" && r.exitCode === 2 && r.stderr === undefined));

    const addRes = await runJsonSetupWith((args) => {
      if (args[0] === "--version") return { ok: true, stdout: "ok", stderr: "", status: 0 };
      if (args[0] === "agents" && args[1] === "list") return { ok: true, stdout: JSON.stringify({ agents: [{ id: "main", bindings: 1, isDefault: true, workspace: "/ws/main" }] }), stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: JSON.stringify({ jobs: [] }), stderr: "", status: 0 };
      if (args[0] === "cron" && args[1] === "add") return { ok: false, stdout: "", stderr: secretAdd, status: 3 };
      return { ok: true, stdout: "{}", stderr: "", status: 0 };
    });
    assert.strictEqual(addRes.exitCode, 0);
    assert.ok(!addRes.stdout.includes(secretAdd));
    assert.ok(addRes.parsed.results.some((r) => r.ok === false && r.reason === "cron_add_failed" && r.exitCode === 3 && r.stderr === undefined));
  });
});

it("V1-9 setup accepts host account ids independently of peer placeholders", async () => {
  for (const account of ["Work", "Work Bot", "auto", "last"]) {
    const { parsed } = await runJsonSetupDirect(args => {
      const runtimeConfig = { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: account } }],
        channels: { telegram: { accounts: { [account]: { defaultTo: "42" } } } } };
      if (args[0] === "--version") return { ok: true, stdout: "ok" };
      if (args[0] === "gateway") return { ok: true, stdout: JSON.stringify(validCronConfigSnapshot({
        pluginConfig: { ...ALL_FEATURES_DISABLED, criticalPush: { enabled: true } }, runtimeConfig,
      })) };
      if (args[1] === "list") return { ok: true, stdout: '{"jobs":[]}' };
      assert.fail(args.join(" "));
    }, ["--json", "--dry-run", "--agent", "main", "--account", account]);
    assert.equal(parsed.plan.create.find(j => j.feature === "classify-recent").account, account.toLowerCase().replace(" ", "-"));
  }
});

it("V1-7 setup reports modified jobs by id and never edits their instructions or schedules", async () => {
  const jobs = ["custom instructions", "/plur1bus internal classify-recent\ncustom instructions"].map((message, index) => ({
    id: "job-" + index, name: index ? "operator" : "plur1bus classify-recent main", agentId: "main",
    payload: { kind: "agentTurn", message }, schedule: { kind: "every", everyMs: 1800000 },
  }));
  const writes = [];
  const result = await runJsonSetupDirect(args => {
    if (args[0] === "--version") return { ok: true, stdout: "ok" };
    if (args[0] === "gateway") return { ok: true, stdout: JSON.stringify(validCronConfigSnapshot({
      pluginConfig: { ...ALL_FEATURES_DISABLED, criticalPush: { enabled: true } },
    })) };
    if (args[1] === "list") return { ok: true, stdout: JSON.stringify({ jobs }) };
    writes.push(args);
    return { ok: true, stdout: "{}" };
  }, ["--json", "--agent", "main"]);
  assert.ok(writes.every(args => args[1] === "add" && args.includes("plur1bus auto-accept-stale main")));
  assert.deepEqual(result.parsed.plan.skip, jobs.map(({ id }) => ({ id, reason: "feature_manual_check" })));
  assert.doesNotMatch(result.stdout, /custom instructions/);
});

function nativeSetupJob(feature) {
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === feature);
  return {
    id: feature, agentId: "main", name: spec.name + " main", enabled: false,
    schedule: spec.schedule, delivery: { mode: "none" },
    payload: { kind: "command", argv: buildNativeFeatureCommandArgv({ ...spec, agentId: "main" }) },
  };
}

it("N32-1-1: custom native consolidation is present but must not be changed", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const job = nativeSetupJob("consolidate-daily");
  job.payload.cwd = "/workspace";
  const specs = REQUIRED_FEATURE_CRONS.filter(item => item.feature === job.id);
  for (const options of [{ agent: "main" }, { agents: [{ id: "main", isDefault: true }] }]) {
    const plan = planFeatureCrons([job], specs, options);
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.update, []);
    assert.equal(plan.skip[0].reason, "feature_manual_check");
    const other = { ...job, payload: { ...job.payload, argv: [...job.payload.argv, "--other"] } };
    assert.equal(planFeatureCrons([other], specs, options).create.length, 1);
  }
});

it("N47-1-4 N32-1-2: a shipped job without delivery stays pending until the target is valid", async () => {
  const { describeFeatureCronBootstrapResult } = await import("../lib/setup/feature-cron-bootstrap.js");
  const job = nativeSetupJob("classify-recent");
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, criticalPush: { enabled: true } } });
  const run = async (editOk = true) => {
    const result = await runJsonSetupDirect((args) => {
      let value = {};
      if (args[0] === "gateway") value = snapshot;
      if (args[0] === "agents") value = [{ id: "main", isDefault: true, bindings: 1, workspace: "/ws" }];
      if (args[1] === "list" && args[0] === "cron") value = { jobs: [job, { ...nativeSetupJob("auto-accept-stale"), enabled: true }] };
      return { ok: args[1] !== "edit" || editOk, stdout: JSON.stringify(value), stderr: "", status: 0 };
    });
    assert.equal(result.parsed.plan.create.length, 0);
    if (job.delivery.mode === "none" && !job.payload.cwd) {
      assert.match(describeFeatureCronBootstrapResult(result.parsed) || "", /missingDelivery=\[classify-recent\]/);
    }
    return result.parsed.lastPlanCreateCount;
  };
  assert.equal(await run(), 1);
  job.enabled = true;
  assert.equal(await run(), 1);
  assert.equal(await run(false), 1);
  job.enabled = false;
  job.delivery = { mode: "announce", channel: "telegram", to: "42" };
  assert.equal(await run(), 1, "N45-1-2 the gateway still needs a bot account");
  job.delivery.accountId = "default";
  assert.equal(await run(), 0);
  job.delivery = { mode: "none" };
  job.payload.cwd = "/workspace";
  assert.equal(await run(), 0);
});

it("N33-1-2 reject an account without an agent before probing native support", async () => {
  const calls = [];
  const result = await runJsonSetupDirect(args => {
    calls.push(args);
    return { ok: true, stdout: "ok", status: 0 };
  }, ["--json", "--account", "primary"], () => {
    calls.push(["probe"]);
    return { ready: false };
  });
  assert.equal(result.parsed.reason, "agent-required");
  assert.deepEqual(calls, [["--version"]]);
});

it("N33-1-3 reversed option pairs occupy the slot without authorizing edits", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const job = nativeSetupJob("consolidate-daily");
  const argv = job.payload.argv;
  job.payload.argv = [...argv.slice(0, 2), ...argv.slice(4), ...argv.slice(2, 4)];
  const specs = REQUIRED_FEATURE_CRONS.filter(item => item.feature === job.id);
  for (const options of [{ agent: "main" }, { agents: [{ id: "main", isDefault: true }] }]) {
    const plan = planFeatureCrons([job], specs, options);
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.update, []);
    assert.equal(plan.skip[0].reason, "feature_manual_check");
    assert.equal(job.payload.argv[2], "--feature");
    const other = { ...job, payload: { ...job.payload, argv: [...job.payload.argv, "--other"] } };
    assert.equal(planFeatureCrons([other], specs, options).create.length, 1);
  }
});

it("N34-1-3 recognize the registered CLI without editing it", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const job = nativeSetupJob("consolidate-daily");
  const specs = REQUIRED_FEATURE_CRONS.filter(item => item.feature === job.id);
  for (const options of [{ agent: "main" }, { agents: [{ id: "main", isDefault: true }] }]) {
    for (const name of [job.name, "manual"]) {
      const plan = args => planFeatureCrons([{ ...job, name, payload: { kind: "command",
        argv: ["openclaw", "plur1bus-feature-cron", ...args] } }], specs, options);
      for (const argv of [["--agent", "main", "--feature", job.id], ["--feature=" + job.id, "--agent=main"]]) {
        const result = plan(argv);
        assert.deepEqual(result.create, []);
        assert.deepEqual(result.update, []);
        assert.equal(result.skip[0].reason, "feature_manual_check");
        assert.equal(plan([...argv, "--other"]).create.length, 1);
      }
      assert.equal(plan(["--agent", "other", "--feature", job.id]).create.length, 1);
      assert.equal(plan(["--agent", "main", "--feature", "gc-run"]).create.length, 1);
    }
  }
});

it("N34-1-5 preview status is accurate even when the host probe fails", async () => {
  const calls = [];
  const job = { ...nativeSetupJob("classify-recent"), enabled: true };
  const host = args => {
    calls.push(args);
    return { ok: true, stdout: JSON.stringify({ jobs: [job] }) };
  };
  const probe = () => { throw new Error("offline"); };
  const { parsed } = await runJsonSetupDirect(host, ["--json", "--dry-run"], probe);
  assert.equal(parsed.dryRun, true);
  assert.deepEqual(parsed.wouldDisableJobs, [job.name]);
  assert.deepEqual(parsed.disabledJobs, []);
  assert.equal(parsed.failedDisables, 0);
  assert.match(parsed.message, /would disable 1/);
  assert.equal(calls.some(args => args[1] === "edit"), false);
  const failed = await runJsonSetupDirect(args => args[1] === "edit" ? { ok: false } : host(args), ["--json"], probe);
  assert.equal(failed.parsed.failedDisables, 1);
  assert.match(failed.parsed.message, /safety-disabled 0/);
  const missing = await runJsonSetupDirect(() => ({ ok: false }), ["--json", "--dry-run"]);
  assert.equal(missing.parsed.dryRun, true);
});

it("O-31 reject unknown and duplicate script arguments before planning", async () => {
  for (const flags of [["--agent=main"], ["--dryrun"], ["--agent", "a", "--agent", "b"], ["extra"]]) {
    const calls = [];
    const result = await runJsonSetupDirect(args => { calls.push(args); return { ok: true }; }, ["--json", ...flags]);
    assert.equal(result.parsed.reason, "invalid-arguments");
    assert.deepEqual(calls, [["--version"]]);
  }
});

it("N35-1-1 simple shell commands fill only their own consolidation slot", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const specs = REQUIRED_FEATURE_CRONS.filter(item => item.feature === "consolidate-daily");
  const plan = raw => planFeatureCrons([{
    id: "operator", agentId: "main", name: "nightly", payload: { kind: "command", argv: ["sh", "-lc", raw] },
  }], specs, { agents: [{ id: "main" }] });
  for (const command of ["openclaw plur1bus-feature-cron", "node /pkg/scripts/run-feature-cron.mjs"]) {
    const raw = command + (command.startsWith("node") ? " --feature " : " --feature=") + "consolidate-daily --agent 'main'";
    assert.deepEqual(plan(raw).create, []);
    assert.deepEqual(plan(raw).update, []);
    assert.equal(plan(raw).skip[0].reason, "feature_manual_check");
    assert.equal(plan(raw.replace("main", "other")).create.length, 1);
    assert.equal(plan(raw + " --unknown").create.length, 1);
  }
});

it("N35-1-2 a paused custom job stays visible as manual recovery across setup runs", async () => {
  const { planUnsafeDirectCronDisables } = await import("../lib/setup/feature-cron-plan.js");
  const job = {
    id: "custom", name: "plur1bus afterthought main", agentId: "main", enabled: true,
    payload: { kind: "agentTurn", message: "/plur1bus internal afterthought", toolsAllow: ["read"] },
    delivery: { mode: "announce", channel: "telegram", to: "42" },
  };
  assert.deepEqual(planUnsafeDirectCronDisables([job]), []);
  // Earlier versions already disabled customized jobs. Preserve that recovery case.
  job.name += " [plur1bus:host-dispatch-unavailable]";
  job.enabled = false;
  const snapshot = validCronConfigSnapshot({ pluginConfig: {
    ...ALL_FEATURES_DISABLED, afterthought: { enabled: true }, skillMiner: { enabled: true },
  } });
  for (const flags of [[], ["--dry-run"]]) {
    const writes = [];
    const result = await runJsonSetupDirect(args => {
      if (args[0] === "gateway") return { ok: true, stdout: JSON.stringify(snapshot) };
      if (args[0] === "agents") return { ok: true, stdout: '[{"id":"main","bindings":1}]' };
      if (args[0] === "cron" && args[1] === "list") return { ok: true, stdout: JSON.stringify({ jobs: [job] }) };
      if (args[1] === "edit") writes.push(args);
      return { ok: true, stdout: "{}" };
    }, ["--json", ...flags]);
    assert.deepEqual(result.parsed.plan.skip, [{ id: "custom", reason: "feature_manual_check", manualRecovery: true }]);
    assert.equal(result.parsed.lastPlanCreateCount, 1);
    assert.deepEqual(writes, []);
    assert.doesNotMatch(result.stdout, /toolsAllow/);
  }
});

it("N35-1-3 single-agent planning retains the bound order and avoids occupied fallback slots", async () => {
  const agents = ["main", "other"].map(id => ({ id, workspace: "/ws/" + id, bindings: 1, isDefault: id === "main" }));
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, skillMiner: { enabled: true } } });
  const plan = async (agent, list = agents, jobs = []) => {
    const { parsed } = await runJsonSetupDirect(args => {
      const value = args[0] === "gateway" ? snapshot : args[0] === "agents" ? list : { jobs };
      return { ok: true, stdout: JSON.stringify(value) };
    }, ["--json", "--dry-run", ...(agent ? ["--agent", agent] : [])]);
    if (agent) assert.ok(parsed.plan.create.every(job => job.agent === agent));
    return parsed.plan.create.filter(job => job.feature === "skill-miner");
  };
  const full = await plan();
  const [main] = await plan("main");
  const [other] = await plan("other");
  assert.notDeepEqual(main.schedule, other.schedule);
  assert.deepEqual([main.schedule, other.schedule], full.map(job => job.schedule));
  const [fallback] = await plan("other", [], [{ ...main, agentId: "main", payload: { message: main.command } }]);
  assert.deepEqual(fallback.schedule, other.schedule);
});

it("N36-1-3 invalid package arguments prompt manual review without occupying a consolidation slot", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const specs = REQUIRED_FEATURE_CRONS.filter(item => item.feature === "consolidate-daily");
  const script = ["node", "/pkg/scripts/run-feature-cron.mjs", "--feature=consolidate-daily", "--agent", "main"];
  for (const argv of [script, ["sh", "-lc", script.join(" ")]]) {
    const job = { id: "operator", agentId: "main", name: "nightly", payload: { kind: "command", argv } };
    for (const options of [{ agents: [{ id: "main" }] }, { agent: "main" }]) {
      const plan = planFeatureCrons([job], specs, options);
      assert.equal(plan.create.length, 1);
      assert.deepEqual(plan.update, []);
      assert.equal(plan.skip[0]?.reason, "feature_manual_check");
      assert.equal(plan.skip[0].existingJob.id, job.id);
    }
  }
});

it("N36-1-1/2 preserve cron seconds and reserve both existing and newly assigned minutes", async () => {
  const { planFeatureCrons, staggerSkillMinerSchedule } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "skill-miner");
  for (const prefix of ["", "0 ", "45 ", "*/15 "]) {
    const schedule = { kind: "cron", expr: prefix + "30 5 * * *" };
    const plan = (jobs, ids) => planFeatureCrons(jobs, [{ ...spec, schedule }], { agents: ids.map(id => ({ id })) });
    const first = plan([], ["main", "zeta"]);
    assert.deepEqual(first.create.map(job => job.schedule.expr), [prefix + "30 5 * * *", prefix + "45 5 * * *"]);
    const jobs = first.create.map(job => ({ ...job, agentId: job.agent, payload: { message: job.command } }));
    const second = plan(jobs, ["main", "alpha", "beta", "zeta"]);
    assert.deepEqual(second.create.map(job => job.schedule.expr), [prefix + "0 6 * * *", prefix + "15 6 * * *"]);
    assert.deepEqual(second.update, []);
    const wildcard = { kind: "cron", expr: prefix + "30 * * * *" };
    assert.deepEqual(staggerSkillMinerSchedule(wildcard, 1), wildcard);
  }
});

it("N37-1-1 malformed simple package jobs do not veto other agents' review targets", async () => {
  const { findFeatureCronDelivery } = await import("../lib/setup/feature-cron-plan.js");
  const delivery = { channel: "telegram", to: "42" };
  const raw = "node /pkg/scripts/run-feature-cron.mjs --feature=consolidate-daily --agent zeta";
  for (const feature of ["morning-review", "evening-review", "classify-recent"]) {
    const job = { agentId: "main", delivery: { mode: "announce", ...delivery }, payload: { kind: "command", argv: ["node", "/pkg/scripts/run-feature-cron.mjs", "--feature", feature, "--agent", "main"] } };
    const lookup = line => findFeatureCronDelivery([job,
      { agentId: "zeta", payload: { kind: "command", argv: ["sh", "-lc", line] } }], "main", feature);
    assert.deepEqual(lookup(raw), delivery);
    assert.equal(lookup(raw + " && other"), null);
  }
});

it("N37-1-2 changed metadata cannot duplicate the executed consolidation or authorize edits", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const job = { ...nativeSetupJob("consolidate-daily"), agentId: "zeta", enabled: true };
  const specs = REQUIRED_FEATURE_CRONS.filter(item => item.feature === job.id);
  // Without a zone it runs at 04:00 of this machine, which is no conflict in another zone.
  job.schedule = { ...job.schedule, tz: specs[0].timezone };
  for (const options of [{ agent: "main" }, { agents: [{ id: "main" }] }]) {
    const plan = planFeatureCrons([job], specs, options);
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.update, []);
    assert.equal(plan.skip.length, 1);
    assert.equal(plan.skip[0].reason, "feature_manual_check");
    assert.equal(plan.skip[0].existingJob.id, job.id);
  }
  const plan = planFeatureCrons([job], specs, { agents: [{ id: "zeta" }, { id: "main" }] });
  assert.deepEqual(plan.create.map(entry => entry.agent), ["zeta"]);
  assert.notEqual(plan.create[0].schedule.expr, job.schedule.expr);
});

it("N37-1-3 daily jobs avoid retained weekly times and disjoint weekdays can share a minute", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "skill-miner");
  const plan = (jobs, ids, day) => planFeatureCrons(jobs, [{ ...spec, schedule: { kind: "cron", expr: "0 5 * * " + day } }],
    { agents: ids.map(id => ({ id })) });
  const retained = plan([], ["main", "zeta"], "1").create.map(job => ({ ...job, agentId: job.agent, payload: { message: job.command } }));
  for (const day of ["*", "1", "2"]) {
    const next = plan(retained, ["main", "alpha", "zeta"], day);
    assert.deepEqual(next.create.map(job => job.schedule.expr), [(day === "2" ? "15" : "30") + " 5 * * " + day]);
    assert.deepEqual(next.update, []);
  }
});

it("N38-1-1 incorrect direct package argv cannot veto a working delivery", async () => {
  const { findFeatureCronDelivery } = await import("../lib/setup/feature-cron-plan.js");
  const delivery = { channel: "telegram", to: "42" };
  const lookup = (exe, command) => findFeatureCronDelivery([
    { agentId: "main", delivery: { mode: "announce", ...delivery },
      payload: { kind: "command", argv: ["node", "/pkg/scripts/run-feature-cron.mjs", "--feature", "morning-review", "--agent", "main"] } },
    { agentId: "main", payload: { kind: "command", argv: [exe, command, "--feature=morning-review", "--agent", "main"] } },
  ], "main", "morning-review");
  assert.deepEqual(lookup("node", "/pkg/scripts/run-feature-cron.mjs"), delivery);
  assert.deepEqual(lookup("C:\\bin\\node.exe", "C:\\pkg\\scripts\\run-feature-cron.mjs"), delivery);
  assert.equal(lookup("openclaw", "plur1bus-feature-cron"), null);
});

for (const renamed of [false, true]) it("N39-1-1 link renamed=" + renamed + " N38-1-2 linked runner reserves the slot without authorizing edits", async () => {
  const { symlinkSync } = await import("node:fs");
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const link = path.join(makeTempDir("linked-"), "linked-scripts");
  symlinkSync(path.join(TEST_DIR, "../scripts"), link, "junction");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "consolidate-daily");
  const script = path.join(link, "run-feature-cron.mjs");
  const runner = renamed ? path.join(makeTempDir("alias-"), "run-feature-cron-link.mjs") : script;
  if (renamed) symlinkSync(script, runner, "file");
  const args = ["node", runner, "--agent", "main", "--feature", spec.feature];
  const relative = ["node", "./" + path.basename(runner), ...args.slice(2)];
  // A shell drops the backslashes of an unquoted Windows path.
  for (const argv of [args, ["sh", "-lc", args.join(" ").replaceAll(path.sep, "/")], relative, ["sh", "-lc", relative.join(" ")]]) {
    const job = { ...nativeSetupJob(spec.feature), enabled: true, payload: { kind: "command", argv, ...(argv.join(" ").includes("./") ? { cwd: path.dirname(runner) } : {}) }, name: "nightly", timezone: spec.timezone };
    const plan = planFeatureCrons([job], [spec], { agents: [{ id: "alpha" }, { id: "main" }] });
    assert.deepEqual(plan.create.map(entry => entry.agent), ["alpha"]);
    assert.equal(plan.create[0].schedule.expr, "15 4 * * *");
    assert.equal(plan.skip[0].reason, "feature_manual_check");
    assert.deepEqual(plan.update, []);
  }
});

it("N38-1-3 stagger accounts for summer, winter and UTC date changes", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "skill-miner");
  for (const [old, base, expected] of [
    ["15 4 * * 1", "0 5 * * *", "30 5 * * *"],
    ["15 3 * * 1", "0 5 * * *", "30 5 * * *"],
    ["15 23 * * 0", "0 0 * * 1", "30 0 * * 1"],
    ["15 23 * * 1", "0 0 * * 1", "15 0 * * 1"],
  ]) {
    const job = { id: "old", agentId: "zeta", schedule: { kind: "cron", expr: old, tz: "UTC" }, payload: { message: spec.command } };
    const plan = planFeatureCrons([job], [{ ...spec, timezone: "Europe/Berlin", schedule: { kind: "cron", expr: base } }],
      { agents: [{ id: "alpha", scheduleIndex: 1 }, { id: "zeta" }] });
    assert.deepEqual(plan.create.map(entry => entry.schedule.expr), [expected]);
  }
});

it("N39-1-4 N38-1-4 preserve the existing persona job after a shared workspace changes representative", async () => {
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, skillMiner: { enabled: true }, personaVoice: { enabled: true }, dailyConsolidation: { enabled: true } } });
  const agents = ["alpha", "beta"].map((id, i) => ({ id, workspace: "/shared", bindings: 2 + i }));
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "persona-evolve");
  const job = { id: "old", agentId: "alpha", name: spec.name + " alpha", enabled: true, schedule: spec.schedule, payload: { message: spec.command } };
  const inspect = async flags => (await runJsonSetupDirect(args => {
    const value = args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs: [job] };
    return { ok: true, stdout: JSON.stringify(value) };
  }, ["--json", "--dry-run", ...flags])).parsed.plan;
  const full = await inspect([]);
  assert.ok(full.create.some(entry => entry.feature === "consolidate-daily" && entry.agent === "beta"));
  assert.ok(!full.create.some(entry => entry.feature === spec.feature));
  assert.ok(full.skip.some(entry => entry.reason === "feature_manual_check" && entry.id === "old"));
  assert.deepEqual(full.update, []);
  const { describeFeatureCronBootstrapResult } = await import("../lib/setup/feature-cron-bootstrap.js");
  assert.match(describeFeatureCronBootstrapResult({ plan: { skip: full.skip }, lastPlanCreateCount: 0 }) ?? "", /manualCheck=\[old\]/);
  const single = await inspect(["--agent", "beta"]);
  assert.ok(single.create.some(entry => entry.feature === spec.feature && entry.agent === "beta"));
});

it("N39-1-3 weekly persona migration selects and reserves a slot in the retained zone", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "persona-evolve");
  const existing = (agentId, expr, tz) => ({
    id: agentId, name: spec.name + " " + agentId, agentId, enabled: true,
    schedule: { kind: "cron", expr, tz }, payload: { message: spec.command },
  });
  const previous = process.env.TZ;
  try {
    process.env.TZ = "UTC";
    const plan = planFeatureCrons([existing("main", "20 3 * * *", "UTC"), existing("alpha", "20 4 * * 0", "Europe/Berlin")],
      [spec], { agents: [{ id: "main" }, { id: "alpha" }] });
    const edit = plan.update.find(item => item.id === "alpha");
    assert.equal(edit.timezone, "Europe/Berlin");
    assert.equal(edit.schedule.expr, "25 4 * * *");
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

it("N40-1-1 delivery includes renamed runner links in either argument order", async () => {
  const { symlinkSync } = await import("node:fs");
  const { findFeatureCronDelivery } = await import("../lib/setup/feature-cron-plan.js");
  // With slashes on every platform: a shell drops unquoted backslashes.
  const link = path.join(makeTempDir("alias-"), "start.mjs").replaceAll(path.sep, "/");
  const runner = path.join(TEST_DIR, "../scripts/run-feature-cron.mjs");
  symlinkSync(runner, link, "file");
  const delivery = { channel: "telegram", to: "42" };
  const lookup = (...jobs) => findFeatureCronDelivery(jobs, "main", "morning-review");
  const args = ["node", link, "--feature", "morning-review", "--agent", "main"];
  for (const argv of [args, ["sh", "-lc", args.join(" ")]]) {
    const job = { agentId: "main", delivery: { mode: "announce", ...delivery }, payload: { kind: "command", argv } };
    assert.deepEqual(lookup(job), delivery);
    const ordinary = { ...job, payload: { kind: "command", argv: ["node", runner, ...args.slice(2)] } };
    assert.equal(lookup(ordinary, { ...job, delivery: { mode: "none" } }), null);
    const unrelated = argv.map(arg => arg.replace(link, path.join(TEST_DIR, "other.mjs")));
    assert.deepEqual(lookup(ordinary, { payload: { kind: "command", argv: unrelated } }), delivery);
  }
});

it("a shell job with a Windows path is recognized, a home path that the shell would expand is not", async () => {
  const { decodeFeatureCron } = await import("../lib/feature-cron-decoder.js");
  const decode = runner => decodeFeatureCron({ payload: { kind: "command", argv: ["sh", "-lc", `node ${runner} --agent main --feature consolidate-daily`] } }).status;
  assert.equal(decode("C:/Users/RUNNER~1/pkg/scripts/run-feature-cron.mjs"), "runnable");
  assert.equal(decode("'C:/Program Files/pkg/scripts/run-feature-cron.mjs'"), "runnable");
  for (const runner of ["~/pkg/scripts/run-feature-cron.mjs", "~root/scripts/run-feature-cron.mjs", "a=~/scripts/run-feature-cron.mjs", "a:~/scripts/run-feature-cron.mjs"]) {
    assert.equal(decode(runner), "ambiguous", runner);
  }
});

it("N40-1-3 stagger reserves lists, ranges and intervals of minutes and hours", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "skill-miner");
  for (const [expr, expected] of [["0,15 5", "30"], ["15 3,5", "30"], ["*/15 5", "0 6"], ["00-29 4-6", "30"], ["0,30 5", "15"]]) {
    const job = { id: "keep", agentId: "main", schedule: { kind: "cron", expr: expr + " * * *", tz: spec.timezone }, payload: { message: spec.command } };
    const plan = planFeatureCrons([job], [spec], { agents: [{ id: "main" }, { id: "alpha", scheduleIndex: 1 }] });
    assert.deepEqual(plan.create.map(item => item.schedule.expr), [(expected.includes(" ") ? expected : expected + " 5") + " * * *"], expr);
    assert.deepEqual(plan.update, []);
  }
});

it("N40-1-4 extra package arguments only authorize a manual check", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "consolidate-daily");
  const args = ["node", "/pkg/scripts/run-feature-cron.mjs", "--agent", "main", "--feature", spec.feature, "--verbose"];
  for (const argv of [args, ["sh", "-lc", args.join(" ")], [...args, "--agent", "other"]]) {
    const job = { ...nativeSetupJob(spec.feature), enabled: true, payload: { kind: "command", argv } };
    const plan = planFeatureCrons([job], [spec], { agents: [{ id: "main" }] });
    assert.equal(plan.create.length, 1);
    assert.deepEqual(plan.skip.map(entry => entry.reason), argv.includes("other") ? [] : ["feature_manual_check"]);
    assert.deepEqual(plan.update, []);
  }
});

it("N41-1-1 node options before the runner preserve occupancy and delivery only", async () => {
  const { planFeatureCrons, findFeatureCronDelivery } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "consolidate-daily");
  const delivery = { channel: "telegram", to: "42" };
  const make = (feature, ...options) => ["node", ...options, "/pkg/scripts/run-feature-cron.mjs", "--agent", "main", "--feature", feature];
  for (const wrap of [args => args, args => ["sh", "-lc", args.join(" ")]]) {
    const job = { ...nativeSetupJob(spec.feature), enabled: true, payload: { kind: "command", argv: wrap(make(spec.feature, "--no-warnings")) } };
    const plan = planFeatureCrons([job], [spec], { agents: [{ id: "main" }] });
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.update, []);
    assert.equal(plan.skip[0].reason, "feature_manual_check");
    const review = { agentId: "main", delivery: { mode: "announce", ...delivery },
      payload: { kind: "command", argv: wrap(make("morning-review", "--enable-source-maps", "--trace-warnings", "--")) } };
    assert.deepEqual(findFeatureCronDelivery([job, review], "main", "morning-review"), delivery);
    const invalid = { ...job, payload: { kind: "command", argv: wrap(make(spec.feature, "--check")) } };
    assert.equal(planFeatureCrons([invalid], [spec], { agents: [{ id: "main" }] }).create.length, 1);
  }
});

it("N41-1-2 choose a free minute outside the stagger or report a full day", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "skill-miner");
  const plan = expr => planFeatureCrons([{ id: "owner", agentId: "main", name: "nightly",
    schedule: { kind: "cron", expr, tz: spec.timezone }, payload: { message: spec.command } }],
    [spec], { agents: [{ id: "main" }, { id: "alpha" }] });
  assert.equal(plan("*/15 * * * *").create[0].schedule.expr, "16 5 * * *");
  const full = plan("* * * * *");
  assert.deepEqual(full.create, []);
  assert.ok(full.skip.some(entry => entry.scheduleConflict && entry.existingJob.id === "owner"));
  assert.deepEqual(full.update, []);
});

it("N41-1-2 consider off-grid minutes when migrating an old weekly persona job", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "persona-evolve");
  const job = (agentId, expr) => ({ id: agentId, name: spec.name + " " + agentId, agentId, enabled: true,
    schedule: { kind: "cron", expr }, payload: { message: spec.command } });
  for (const full of [true, false]) {
    const plan = planFeatureCrons([job("main", full ? "* * * * *" : "*/5 * * * *"), job("alpha", "20 4 * * 0")],
      [spec], { agents: [{ id: "main" }, { id: "alpha" }] });
    if (full) {
      assert.deepEqual(plan.update, []);
      assert.ok(plan.skip.some(entry => entry.scheduleConflict && entry.existingJob.id === "alpha"));
    } else assert.equal(plan.update.find(item => item.id === "alpha").schedule.expr, "21 4 * * *");
  }
});

it("N41-1-2 a full day remains pending in setup and names the blocking job", async () => {
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, skillMiner: { enabled: true } } });
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "skill-miner");
  const job = { id: "busy", agentId: "main", name: "nightly", enabled: true,
    schedule: { kind: "cron", expr: "* * * * *", tz: spec.timezone }, payload: { message: spec.command } };
  const agents = [{ id: "main", workspace: "/main", bindings: 1 }, { id: "alpha", workspace: "/alpha", bindings: 1 }];
  const result = await runJsonSetupDirect(args => {
    const value = args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs: [job] };
    return { ok: true, stdout: JSON.stringify(value) };
  }, ["--json", "--dry-run"]);
  const { plan, lastPlanCreateCount } = result.parsed;
  assert.ok(plan.skip.some(entry => entry.scheduleConflict && entry.id === "busy" && entry.agentId === "alpha"));
  assert.ok(lastPlanCreateCount > 0);
  const { describeFeatureCronBootstrapResult } = await import("../lib/setup/feature-cron-bootstrap.js");
  assert.match(describeFeatureCronBootstrapResult({ plan }), /manualCheck=\[busy\]/);
});

it("N42-1-1 shell invocations recognize the same Node names as native payloads", async () => {
  const { planFeatureCrons, findFeatureCronDelivery } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "consolidate-daily");
  const target = { channel: "telegram", to: "42" };
  for (const binary of ["/usr/bin/nodejs", "node22", "node22.14", "node.exe"]) {
    const make = feature => ({ kind: "command", argv: ["sh", "-lc",
      binary + " --no-warnings /pkg/scripts/run-feature-cron.mjs --agent main --feature " + feature] });
    const job = { ...nativeSetupJob(spec.feature), enabled: true, payload: make(spec.feature) };
    const plan = planFeatureCrons([job], [spec], { agents: [{ id: "main" }] });
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.update, []);
    assert.equal(plan.skip[0].reason, "feature_manual_check");
    const review = { agentId: "main", delivery: { mode: "announce", ...target }, payload: make("morning-review") };
    assert.deepEqual(findFeatureCronDelivery([job, review], "main", "morning-review"), target);
  }
});

it("N42-1-2 relative runners require an absolute working directory and matching real file", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "consolidate-daily");
  const args = ["node", "./run-feature-cron.mjs", "--agent", "main", "--feature", spec.feature];
  for (const argv of [args, ["sh", "-lc", args.join(" ")]]) {
    const inspect = cwd => planFeatureCrons([{ ...nativeSetupJob(spec.feature), enabled: true,
      payload: { kind: "command", argv, cwd } }], [spec], { agents: [{ id: "main" }] });
    const plan = inspect(path.join(TEST_DIR, "../scripts"));
    assert.deepEqual(plan.create, []);
    assert.deepEqual(plan.update, []);
    assert.equal(plan.skip[0].reason, "feature_manual_check");
    for (const cwd of [TEST_DIR, "./scripts", undefined]) assert.equal(inspect(cwd).create.length, 1);
  }
});

it("N42-1-3 a workspace representative under manual review retains the weekly persona slot", async () => {
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "persona-evolve");
  const job = (agentId, expr) => ({ id: agentId, name: spec.name + " " + agentId, agentId, enabled: true,
    schedule: { kind: "cron", expr }, payload: { message: spec.command } });
  const main = { id: "main", workspacePeers: ["beta"], scheduleIndex: 0 };
  const alpha = { id: "alpha", scheduleIndex: 1 };
  for (const agents of [[main, alpha], [alpha, main]]) {
    const plan = planFeatureCrons([job("main", "20 4 * * 0"), job("beta", "15 4 * * *")], [spec], { agents });
    assert.equal(plan.skip[0].representativeChanged, true);
    assert.deepEqual(plan.update, []);
    assert.equal(plan.create[0].schedule.expr, "25 4 * * *");
  }
});

for (const [kind, argv] of [
  ["N43-1-1", ["node", "/pkg/openclaw.mjs", "plur1bus-feature-cron", "--agent", "main", "--feature", "consolidate-daily"]],
  ["N43-1-1 shell", ["sh", "-lc", "node --no-warnings /pkg/openclaw.js plur1bus-feature-cron --agent=main --feature=consolidate-daily"]],
  ["N44-1-4", ["sh", "-lc", 'node "/opt/node_modules/@team/plur1bus+test/scripts/run-feature-cron.mjs" --agent main --feature consolidate-daily']],
  ["N43-1-2", ["sh", "-lc", 'node "/opt/PLUR1BUS Jobs/scripts/run-feature-cron.mjs" --agent main --feature consolidate-daily']],
  ["N43-1-2 single", ["bash", "-c", "'/opt/node js/node' '/opt/Jobs 2/scripts/run-feature-cron.mjs' --agent main --feature consolidate-daily"]],
]) it(kind + " manual jobs occupy a slot without vetoing other deliveries", async () => {
  const { planFeatureCrons, findFeatureCronDelivery } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "consolidate-daily");
  const job = { ...nativeSetupJob(spec.feature), enabled: true, payload: { kind: "command", argv } };
  const plan = planFeatureCrons([job], [spec], { agents: [{ id: "main" }] });
  assert.deepEqual(plan.create, []);
  assert.deepEqual(plan.update, []);
  assert.equal(plan.skip[0].reason, "feature_manual_check");
  const target = { channel: "telegram", to: "42" };
  const review = { agentId: "other", delivery: { mode: "announce", ...target },
    payload: { kind: "command", argv: argv.map(arg => arg.replace("main", "other").replace("consolidate-daily", "morning-review")) } };
  assert.deepEqual(findFeatureCronDelivery([job, review], "other", "morning-review"), target);
});

it("N43-1-3 repair a bound former representative's review without creating required jobs", async () => {
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, obsidianBridge: { enabled: true, graphLinks: { semanticDiscovery: { enabled: false } } } } });
  const agents = ["sub", "alpha", "beta"].map((id, bindings) => ({ id, workspace: "/shared", bindings }));
  const jobs = agents.map(({ id }) => ({ id, name: "PLUR1BUS Morning Review", agentId: id, enabled: true,
    payload: { kind: "command", argv: ["node", "/old/scripts/run-feature-cron.mjs", "--agent", id, "--feature", "morning-review"] } }));
  const inspect = async flags => (await runJsonSetupDirect(args => {
    const value = args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs };
    return { ok: true, stdout: JSON.stringify(value) };
  }, ["--json", "--dry-run", ...flags])).parsed.plan;
  const full = await inspect([]);
  assert.deepEqual(full.create, []);
  assert.deepEqual(full.update.map(r => r.id).sort(), ["alpha", "beta"]);
  assert.deepEqual((await inspect(["--agent", "beta"])).update.map(r => r.id), ["beta"]);
});

it("N45-1-5 each bound agent in a shared workspace gets its own delivery and expiry jobs", async () => {
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, skillMiner: { enabled: true },
    personaVoice: { enabled: true }, afterthought: { enabled: true }, criticalPush: { enabled: true } } });
  const agents = ["sub", "alpha", "beta"].map((id, bindings) => ({ id, workspace: "/shared", bindings }));
  const jobs = agents.map(({ id }, index) => ({ id, agentId: id, name: "source " + id,
    delivery: { mode: "announce", channel: "telegram", accountId: id, to: String(100 + index) } }));
  const result = await runJsonSetupDirect(args => {
    const value = args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs };
    return { ok: true, stdout: JSON.stringify(value) };
  }, ["--json", "--dry-run"]);
  const entries = feature => result.parsed.plan.create.filter(entry => entry.feature === feature);
  for (const feature of ["classify-recent", "afterthought", "auto-accept-stale"]) {
    assert.deepEqual(entries(feature).map(entry => entry.agent).sort(), ["alpha", "beta"]);
    for (const entry of entries(feature)) {
      assert.equal(entry.enabled, true);
      if (entry.needsDelivery) assert.equal(entry.account, entry.agent);
    }
  }
  assert.deepEqual(entries("persona-evolve").map(entry => entry.agent), ["beta"]);
});

it("N46-1-6 report missing account by validated existing job id only", async () => {
  const { describeFeatureCronBootstrapResult } = await import("../lib/setup/feature-cron-bootstrap.js");
  const skip = ["job-7", "untrusted text", "bad\nline"].map(id =>
    ({ existingJob: { id, name: "private" }, missingAccount: true }));
  assert.equal(describeFeatureCronBootstrapResult({ plan: { skip } }), "missingAccount=[job-7]");
});

for (const missing of ["target", "account"]) it("N50-1-6 N48-1-4 show the job id for a missing " + missing, async () => {
  for (const id of ["job-7", "bad\nline"]) {
    const job = { ...nativeSetupJob("classify-recent"), id };
    if (missing === "account") job.delivery = { mode: "announce", channel: "telegram", to: "42" };
    const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, criticalPush: { enabled: true } } });
    const stdout = createWritableBuffer();
    await runSetupFeatureCrons({
      argv: ["--dry-run"], stdout: stdout.stream, stderr: createWritableBuffer().stream,
      probeNativeCronCommandDispatchImpl: () => ({ ready: true, status: "native-command" }),
      openclawImpl: args => {
        let value = {};
        if (args[0] === "gateway") value = snapshot;
        if (args[0] === "agents") value = [{ id: "main", isDefault: true, bindings: 1, workspace: "/ws" }];
        if (args[1] === "list" && args[0] === "cron") value = { jobs: [job] };
        return { ok: true, stdout: JSON.stringify(value), stderr: "", status: 0 };
      },
    });
    const text = stdout.read();
    assert.match(text, missing === "account" ? /missing Telegram account/ : /missing delivery target/);
    if (id === "job-7") assert.match(text, /job-7/);
    else assert.doesNotMatch(text, /bad\nline/);
  }
});

it("N49-1-4 single planning preserves delivery order within the shared workspace", async () => {
  const agents = ["main", "beta"].map(id => ({ id, workspace: "/shared", bindings: 1, isDefault: id === "main" }));
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, criticalPush: { enabled: true } } });
  const plan = async flags => (await runJsonSetupDirect(args => {
    const value = args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs: [] };
    return { ok: true, stdout: JSON.stringify(value) };
  }, ["--json", "--dry-run", ...flags])).parsed.plan.create;
  const full = await plan([]);
  const beta = await plan(["--agent", "beta"]);
  const schedule = (rows, agent) => rows.find(row => row.agent === agent && row.feature === "auto-accept-stale").schedule;
  assert.notDeepEqual(schedule(full, "main"), schedule(full, "beta"));
  assert.deepEqual(schedule(beta, "beta"), schedule(full, "beta"));
});

it("N58-B-4 the jobs on an agent's own database run for each bound agent of a shared workspace", async () => {
  const pluginConfig = { ...ALL_FEATURES_DISABLED, emotion: { t3: { enabled: true } }, neo: { enabled: true },
    runtime: { deferPostTurnLlm: true }, recall: { supersession: { mode: "shadow" } }, skillMiner: { enabled: true } };
  const snapshot = validCronConfigSnapshot({ pluginConfig });
  const own = ["emotion-refine", "post-turn-refine", "supersession-scan"];
  const plan = async (agents, jobs = [], flags = []) => (await runJsonSetupDirect(args => {
    const value = args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs };
    return { ok: true, stdout: JSON.stringify(value) };
  }, ["--json", "--dry-run", ...flags])).parsed.plan;
  const agent = (id, workspace, bindings = 1) => ({ id, workspace, bindings, isDefault: id === "main" });
  const shared = [agent("main", "/shared"), agent("beta", "/shared"), agent("sub", "/shared", 0)];
  const pairs = (entries, features = own) => entries.filter(entry => features.includes(entry.feature))
    .map(entry => `${entry.feature} ${entry.agent}`).sort();

  const fresh = await plan(shared);
  assert.deepEqual(pairs(fresh.create), own.flatMap(feature => [`${feature} beta`, `${feature} main`]));
  assert.deepEqual(pairs(fresh.create, ["skill-miner"]), ["skill-miner main"], "workspace files stay with one agent");

  // An installation from before: only main has its jobs. They stay as they are.
  const jobOf = (entry) => ({ id: entry.name, agentId: entry.agent, name: entry.name, enabled: true,
    schedule: entry.schedule, payload: { kind: "agentTurn", message: entry.message }, delivery: { mode: "none" } });
  const before = fresh.create.filter(entry => entry.agent === "main").map(jobOf);
  const upgraded = await plan(shared, before);
  assert.deepEqual(pairs(upgraded.create), own.map(feature => `${feature} beta`));
  assert.equal((upgraded.update ?? []).some(update => update.disable), false);
  const settled = await plan(shared, fresh.create.map(jobOf));
  assert.deepEqual(settled.create, []);
  assert.deepEqual(pairs((await plan(shared, before, ["--agent", "beta"])).create), own.map(feature => `${feature} beta`));

  const apart = await plan([agent("main", "/main"), agent("beta", "/beta")]);
  assert.deepEqual(pairs(apart.create), pairs(fresh.create));
});

/** Dry-run plans for a changing set of agents and jobs. */
function setupPlanner(pluginConfig) {
  const snapshot = validCronConfigSnapshot({ pluginConfig });
  return async (agents, jobs = [], flags = []) => runJsonSetupDirect(args => {
    const value = args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs };
    return { ok: true, stdout: JSON.stringify(value) };
  }, ["--json", "--dry-run", ...flags]);
}
const nativeJobOf = entry => ({ id: `${entry.feature}-${entry.agent}`, agentId: entry.agent, name: entry.name, enabled: true, schedule: entry.schedule,
  payload: { kind: "command", argv: buildNativeFeatureCommandArgv({ agentId: entry.agent, feature: entry.feature, command: entry.command }), timeoutSeconds: 600, outputMaxBytes: 65536 },
  sessionTarget: "isolated", delivery: { mode: "none" } });

it("N59-B-3 a workspace keeps the jobs of its previous agent and reports them", async () => {
  const { describeFeatureCronBootstrapResult } = await import("../lib/setup/feature-cron-bootstrap.js");
  const plan = setupPlanner({ ...ALL_FEATURES_DISABLED, dailyConsolidation: { enabled: true }, merging: { enabled: true }, neo: { enabled: true }, skillMiner: { enabled: true }, gc: { enabled: true } });
  const agent = (id, workspace, isDefault = false) => ({ id, workspace, bindings: 1, isDefault });
  const shared = ["consolidate-daily", "embedding-drain", "rem-dream", "skill-miner"];
  const pairs = (entries, field) => entries.filter(entry => shared.includes(entry.feature)).map(entry => `${entry.feature} ${entry[field]}`).sort();
  const all = id => shared.map(feature => `${feature} ${id}`);

  const alphaFirst = [agent("alpha", "/shared"), agent("beta", "/shared")];
  const before = (await plan(alphaFirst)).parsed.plan.create;
  assert.deepEqual(pairs(before, "agent"), all("alpha"));
  const jobs = before.map(nativeJobOf);

  const betaFirst = [agent("alpha", "/shared"), agent("beta", "/shared", true)];
  const changed = (await plan(betaFirst, jobs)).parsed.plan;
  assert.deepEqual(pairs(changed.create, "agent"), []);
  assert.equal((changed.update ?? []).some(update => shared.some(feature => update.id === `${feature}-alpha`)), false);
  const report = describeFeatureCronBootstrapResult({ plan: changed });
  for (const feature of shared) assert.match(report, new RegExp(`manualCheck=\\[[^\\]]*${feature}-alpha`));

  // Two workspaces with jobs of their own became one.
  const merged = [...before, ...before.filter(entry => shared.includes(entry.feature)).map(entry => ({ ...entry, agent: "beta", name: entry.name.replace("alpha", "beta") }))].map(nativeJobOf);
  const both = (await plan(betaFirst, merged)).parsed.plan;
  assert.deepEqual(pairs(both.create, "agent"), []);
  const kept = both.skip.filter(entry => entry.representativeChanged).map(entry => entry.id);
  assert.deepEqual(kept.filter(id => id.startsWith("skill-miner")).sort(), ["skill-miner-alpha", "skill-miner-beta"]);

  // With the old job gone or switched off, the chosen agent gets its own.
  const off = jobs.map(job => ({ ...job, enabled: !shared.some(feature => job.id === `${feature}-alpha`) }));
  for (const rest of [jobs.filter(job => !shared.some(feature => job.id === `${feature}-alpha`)), off]) {
    assert.deepEqual(pairs((await plan(betaFirst, rest)).parsed.plan.create, "agent"), all("beta"));
  }
});

it("N59-B-3 a kept job of the previous agent still gets the path of its runner repaired", async () => {
  const plan = setupPlanner({ ...ALL_FEATURES_DISABLED, skillMiner: { enabled: true } });
  const agents = [{ id: "alpha", workspace: "/shared", bindings: 1 }, { id: "beta", workspace: "/shared", bindings: 1, isDefault: true }];
  const [entry] = (await plan([agents[0]])).parsed.plan.create.filter(({ feature }) => feature === "skill-miner");
  const job = nativeJobOf(entry);
  const argv = [...job.payload.argv];
  const runner = argv.findIndex(arg => arg.endsWith("run-feature-cron.mjs"));
  argv[runner] = "/moved/plugin/scripts/run-feature-cron.mjs";
  const { plan: result } = (await plan(agents, [{ ...job, payload: { ...job.payload, argv } }])).parsed;
  assert.deepEqual(result.update.map(update => update.id), ["skill-miner-alpha"]);
  assert.deepEqual(result.update[0].commandArgv, job.payload.argv);
  assert.deepEqual(result.create.filter(({ feature }) => feature === "skill-miner"), []);
});

it("N59-B-5 every bound agent of a shared workspace builds its own semantic lens", async () => {
  const plan = setupPlanner({ ...ALL_FEATURES_DISABLED, semanticLens: { enabled: true } });
  const agents = ["main", "beta"].map(id => ({ id, workspace: "/shared", bindings: 1, isDefault: id === "main" }));
  const lens = (await plan(agents)).parsed.plan.create.filter(({ feature }) => feature === "discover-semantic-links");
  assert.deepEqual(lens.map(entry => entry.agent), ["main", "beta"]);
  assert.notDeepEqual(lens[0].schedule, lens[1].schedule);
});

it("N59-B-2 an agent without a channel gets the queue job once a chat waits, never for subagent runs", async () => {
  const baseDbPath = makeTempDir("queue-owners-");
  const plan = setupPlanner({ ...ALL_FEATURES_DISABLED, baseDbPath, neo: { enabled: true }, runtime: { deferPostTurnLlm: true } });
  const agents = [{ id: "main", workspace: "/main", bindings: 1, isDefault: true },
    ...["chat", "worker", "idle"].map(id => ({ id, workspace: "/main", bindings: 0 }))];
  const owners = async () => {
    const { create } = (await plan(agents)).parsed.plan;
    assert.deepEqual([...new Set(create.filter(entry => entry.agent !== "main").map(entry => entry.feature))].filter(feature => feature !== "post-turn-refine"), []);
    return create.filter(({ feature }) => feature === "post-turn-refine").map(({ agent }) => agent);
  };
  enqueuePostTurnWork(baseDbPath, "worker", { sessionKey: "agent:worker:subagent:5f0c" });
  enqueuePostTurnWork(baseDbPath, "chat", { sessionKey: "agent:chat:subagent:5f0c" });
  assert.deepEqual(await owners(), ["main"]);
  enqueuePostTurnWork(baseDbPath, "chat", { sessionKey: "agent:chat:main" });
  assert.deepEqual(await owners(), ["main", "chat"]);

  const lost = setupPlanner({ ...ALL_FEATURES_DISABLED, baseDbPath: "${PLUR1BUS_TEST_UNSET_ROOT}/store", neo: { enabled: true } });
  const result = await lost(agents);
  assert.deepEqual(result.parsed.plan.create.filter(({ feature }) => feature === "post-turn-refine").map(({ agent }) => agent), ["main"]);
  assert.match(result.stderr, /store location unresolved \(MISSING_ENV_VAR\)/);
});

it("N60-B-1 the agent that gets the unbound messages gets jobs, one without a channel does not", async () => {
  const pluginConfig = { ...ALL_FEATURES_DISABLED, neo: { enabled: true }, runtime: { deferPostTurnLlm: true }, skillMiner: { enabled: true } };
  const agents = [{ id: "main", workspace: "/main", bindings: 0, isDefault: true }, { id: "eva", workspace: "/eva", bindings: 1 }];
  const plan = async (accounts, workspace = "/main") => {
    const snapshot = validCronConfigSnapshot({ pluginConfig, runtimeConfig: {
      agents: { list: [{ id: "main", default: true }, { id: "eva" }] }, channels: { telegram: { accounts } },
      bindings: [{ agentId: "eva", match: { channel: "telegram", accountId: "eva" } }],
    } });
    const { create } = (await runJsonSetupDirect(args => ({ ok: true, stdout: JSON.stringify(
      args[0] === "gateway" ? snapshot : args[0] === "agents" ? [{ ...agents[0], workspace }, agents[1]] : { jobs: [] }) }), ["--json", "--dry-run"])).parsed.plan;
    return Object.fromEntries(["post-turn-refine", "skill-miner"].map(name => [name, create.filter(({ feature }) => feature === name).map(({ agent }) => agent)]));
  };
  assert.deepEqual(await plan({ default: {}, eva: {} }), { "post-turn-refine": ["main", "eva"], "skill-miner": ["main", "eva"] });
  assert.deepEqual(await plan({ eva: {} }), { "post-turn-refine": ["eva"], "skill-miner": ["eva"] });
  const shared = await plan({ default: {}, eva: {} }, "/eva");
  assert.deepEqual(shared["skill-miner"], ["eva"]);
  assert.deepEqual(shared["post-turn-refine"].sort(), ["eva", "main"]);
});

it("N60-B-2 a waiting chat starts the setup within the 20 hours, once per agent", async () => {
  const baseDbPath = makeTempDir("bootstrap-waiting-");
  const markerPath = path.join(baseDbPath, ".feature-crons-setup.json");
  const { version } = JSON.parse(readFileSync(path.join(TEST_DIR, "..", "package.json"), "utf8"));
  const marker = () => JSON.parse(readFileSync(markerPath, "utf8"));
  writeFileSync(markerPath, JSON.stringify({ pluginVersion: version, lastRunAt: new Date().toISOString(), lastPlanCreateCount: 0 }));
  const start = async (closeCode, result = { lastPlanCreateCount: 0 }) => {
    let spawned = 0;
    const api = { ...makeApi(), config: {
      agents: { list: [{ id: "main", default: true }, { id: "web" }, { id: "desk" }] }, bindings: [{ agentId: "main", match: { channel: "telegram" } }],
    } };
    await runDeferredFeatureCronBootstrap(api, { cfg: {}, baseDbPath, spawnImpl: () => {
      spawned += 1;
      return fakeChild({ stdout: JSON.stringify(result), closeCode });
    } });
    return { spawned, logs: api.logs.map(([, message]) => message).join("\n") };
  };
  enqueuePostTurnWork(baseDbPath, "web", { sessionKey: "agent:web:subagent:1" });
  assert.equal((await start(0)).spawned, 0, "a subagent run is no chat");
  enqueuePostTurnWork(baseDbPath, "web", { sessionKey: "agent:web:main" });
  assert.equal((await start(1)).spawned, 1);
  assert.equal((await start(1)).spawned, 0, "a setup that fails does not run at every start");
  enqueuePostTurnWork(baseDbPath, "desk", { sessionKey: "agent:desk:main" });
  const failed = await start(0, { plan: { create: [{ feature: "post-turn-refine", agent: "desk" }], skip: [], update: [] },
    results: [{ job: "plur1bus post-turn-refine desk", ok: false, code: 1 }], postTurnAgents: ["desk", "web"], lastPlanCreateCount: 0 });
  assert.equal(failed.spawned, 1, "another agent");
  assert.match(failed.logs, /failed=\[plur1bus post-turn-refine desk\]/);
  assert.deepEqual(marker().postTurnAgents, ["desk", "web"]);
  assert.equal((await start(0)).spawned, 0);
});

it("N60-B-2 the setup reports the queues it took care of and does not ask for a run at every start", async () => {
  const baseDbPath = makeTempDir("queue-report-");
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, baseDbPath, neo: { enabled: true }, runtime: { deferPostTurnLlm: true } } });
  const agents = [{ id: "main", workspace: "/main", bindings: 1, isDefault: true }, { id: "web", workspace: "/main", bindings: 0 }];
  enqueuePostTurnWork(baseDbPath, "web", { sessionKey: "agent:web:main" });
  const run = async (failing, jobs = []) => (await runJsonSetupDirect(args => {
    if (args[0] === "cron" && args[1] === "add") return { ok: !args.some(arg => String(arg).includes(failing)), stdout: "{}", stderr: "", status: 1 };
    return { ok: true, stdout: JSON.stringify(args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs }) };
  }, ["--json"])).parsed;
  const queueOnly = await run("post-turn-refine web");
  assert.equal(queueOnly.results.filter(({ ok }) => !ok).length, 1);
  assert.deepEqual([queueOnly.postTurnAgents, queueOnly.lastPlanCreateCount], [["web"], 0]);
  assert.equal((await run("post-turn-refine main")).lastPlanCreateCount, 1, "a job of an agent with a channel stays pending");
});

it("N64-F-6 a setup run by hand resolves the hint of status and doctor", async () => {
  const baseDbPath = makeTempDir("setup-by-hand-");
  const snapshot = validCronConfigSnapshot({ pluginConfig: { ...ALL_FEATURES_DISABLED, baseDbPath, neo: { enabled: true }, runtime: { deferPostTurnLlm: true } } });
  const agents = [{ id: "main", workspace: "/main", bindings: 1, isDefault: true }];
  const run = (failing, ...flags) => runJsonSetupDirect(args => {
    if (args[0] === "cron" && args[1] === "add") return { ok: !args.some(arg => String(arg).includes(failing)), stdout: "{}", stderr: "", status: 1 };
    return { ok: true, stdout: JSON.stringify(args[0] === "gateway" ? snapshot : args[0] === "agents" ? agents : { jobs: [] }) };
  }, ["--json", ...flags]);
  resetFeatureCronsHintCache();
  after(resetFeatureCronsHintCache);
  const hint = () => getFeatureCronsSetupHint(baseDbPath, "en");
  assert.match(hint(), /feature crons/);
  await run("none", "--dry-run");
  await run("none", "--agent", "main");
  assert.equal(existsSync(path.join(baseDbPath, ".feature-crons-setup.json")), false, "neither a preview nor a run for one agent settles it");
  await run("post-turn-refine main");
  assert.match(hint(), /feature crons/, "one job is missing");
  await run("none");
  assert.equal(hint(), null, "the running gateway notices without a restart");
});

describe("N65-B-1 a setup run without an active plugin is no finished setup", () => {
  const { version } = JSON.parse(readFileSync(path.join(TEST_DIR, "..", "package.json"), "utf8"));
  const agents = [{ id: "main", workspace: "/main", bindings: 1, isDefault: true }];
  const snapshotOf = (entry) => {
    const config = { plugins: { entries: entry ? { "memory-lancedb-namespaced": entry } : {} } };
    return { valid: true, sourceConfig: config, runtimeConfig: config };
  };
  const setup = async (entry, argv = ["--json"]) => {
    const calls = [];
    const stdout = createWritableBuffer();
    await runSetupFeatureCrons({
      argv,
      openclawImpl: (args) => {
        calls.push(args.slice(0, 2).join(" "));
        return { ok: true, stderr: "", status: 0, stdout: JSON.stringify(args[0] === "gateway" ? snapshotOf(entry) : args[0] === "agents" ? agents : { jobs: [] }) };
      },
      probeNativeCronCommandDispatchImpl: () => ({ ready: true, status: "native-command" }),
      stdout: stdout.stream,
      stderr: createWritableBuffer().stream,
    });
    return { calls, stdout: stdout.read() };
  };
  // A gateway start whose bootstrap runs the real script with this entry.
  const gatewayStart = async (baseDbPath, entry) => {
    let spawned = 0;
    const api = makeApi();
    await runDeferredFeatureCronBootstrap(api, { cfg: {}, baseDbPath, spawnImpl: () => {
      spawned += 1;
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: { resume() {} } });
      setup(entry).then(({ stdout }) => {
        child.stdout.emit("data", Buffer.from(stdout));
        child.emit("close", 0);
      }, (error) => child.emit("error", error));
      return child;
    } });
    return { spawned, logs: api.logs.map(([, message]) => message).join("\n") };
  };
  const store = (marker) => {
    resetFeatureCronsHintCache();
    after(resetFeatureCronsHintCache);
    const baseDbPath = makeTempDir("setup-off-");
    const markerPath = path.join(baseDbPath, ".feature-crons-setup.json");
    if (marker) writeFileSync(markerPath, JSON.stringify({ lastRunAt: new Date().toISOString(), lastPlanCreateCount: 0, ...marker }));
    const read = () => existsSync(markerPath) ? readFileSync(markerPath, "utf8") : null;
    const config = { ...ALL_FEATURES_DISABLED, baseDbPath, gc: { enabled: true } };
    return { baseDbPath, read, config, on: { config }, off: { enabled: false, config }, hint: () => getFeatureCronsSetupHint(baseDbPath, "en") };
  };

  it("a run by hand or by npm leaves no marker", async () => {
    const { baseDbPath, read, off, on, hint } = store();
    for (const argv of [["--json"], []]) assert.match((await setup(off, argv)).stdout, /is off or has no config/);
    assert.equal(read(), null);
    assert.match(hint(), /feature crons/);
    assert.equal((await gatewayStart(baseDbPath, on)).spawned, 1);
    assert.equal(hint(), null);
  });

  it("the marker of an older version still starts the setup once the plugin is on", async () => {
    const { baseDbPath, read, off, on, hint } = store({ pluginVersion: "7.29.2", postTurnAgents: ["web"] });
    const before = read();
    const { calls } = await setup(off);
    assert.equal(read(), before);
    assert.equal(calls.some((call) => call.startsWith("cron")), false);
    assert.equal((await gatewayStart(baseDbPath, on)).spawned, 1);
    assert.equal(hint(), null);
  });

  it("turning the plugin off and on again after a real setup asks for nothing", async () => {
    const { baseDbPath, read, off, on, hint } = store();
    await setup(on);
    const before = read();
    assert.equal(JSON.parse(before).lastPlanCreateCount, 0);
    await setup(off);
    assert.equal(read(), before);
    assert.equal((await gatewayStart(baseDbPath, on)).spawned, 0, "the last real setup is less than 20 hours old");
    assert.equal(hint(), null);
  });

  it("a bootstrap that finds the plugin off or without config does not lock the next one out for 20 hours", async () => {
    for (const without of ["off", undefined, { enabled: true }]) {
      const { baseDbPath, read, off, on, hint } = store({ pluginVersion: "7.29.2" });
      const first = await gatewayStart(baseDbPath, without === "off" ? off : without);
      assert.equal(first.spawned, 1);
      assert.match(first.logs, /pending reason=plugin-off-or-not-configured/);
      assert.equal(JSON.parse(read()).pluginVersion, version);
      assert.match(hint(), /feature crons/);
      assert.equal((await gatewayStart(baseDbPath, on)).spawned, 1);
      assert.equal(hint(), null);
      assert.equal((await gatewayStart(baseDbPath, on)).spawned, 0);
    }
  });

  it("an active plugin with every feature off is set up, by hand and at the gateway start", async () => {
    const byHand = store();
    const silent = { config: { ...byHand.config, gc: { enabled: false } } };
    await setup(silent);
    assert.equal(byHand.hint(), null);
    const atStart = store({ pluginVersion: "7.29.2" });
    assert.equal((await gatewayStart(atStart.baseDbPath, { config: { ...silent.config, baseDbPath: atStart.baseDbPath } })).spawned, 1);
    assert.equal(atStart.hint(), null);
    assert.equal((await gatewayStart(atStart.baseDbPath, silent)).spawned, 0);
  });
});
