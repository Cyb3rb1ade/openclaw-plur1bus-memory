import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FEATURE_CRON_RUNNER_PATH,
  buildNativeFeatureCommandArgv,
  isNativeFeatureCommandPayload,
  planNativeFeaturePayloadMigration,
} from "../lib/setup/feature-cron-native.js";
import {
  buildAddArgs,
  buildEditArgs,
  probeNativeCronCommandDispatch,
  runSetupFeatureCrons,
} from "../scripts/setup-feature-crons.mjs";
import { planUnsafeDirectCronDisables } from "../lib/setup/feature-cron-plan.js";

function nativeJob(overrides = {}) {
  return {
    name: "plur1bus afterthought main",
    feature: "afterthought",
    command: "/plur1bus internal afterthought",
    message: "/plur1bus internal afterthought",
    schedule: { kind: "every", everyMs: 10_800_000 },
    needsDelivery: true,
    enabled: true,
    agent: "main",
    delivery: { channel: "telegram", to: "123", accountId: "lab" },
    ...overrides,
  };
}

function captureStream() {
  let text = "";
  return {
    stream: { write(chunk) { text += String(chunk); } },
    read() { return text; },
  };
}

describe("native OpenClaw feature-cron dispatch", () => {
  it("builds an exact plugin-owned Gateway command without an outer model carrier", () => {
    assert.deepStrictEqual(
      buildNativeFeatureCommandArgv({
        agentId: "main",
        feature: "afterthought",
        command: "/plur1bus internal afterthought",
      }),
      [
        process.execPath,
        FEATURE_CRON_RUNNER_PATH,
        "--agent",
        "main",
        "--feature",
        "afterthought",
      ],
    );
  });

  it("creates a native command payload with exactly one delivery owner", () => {
    const args = buildAddArgs(nativeJob());
    const commandIndex = args.indexOf("--command-argv");
    const argv = JSON.parse(args[commandIndex + 1]);

    assert.ok(commandIndex > -1);
    assert.equal(args.includes("--message"), false);
    assert.equal(args.filter((arg) => arg === "--announce").length, 1);
    assert.equal(argv.includes("--deliver"), false);
    assert.equal(argv.includes("--local"), false);
    assert.equal(argv[0], process.execPath);
    assert.equal(argv[1], FEATURE_CRON_RUNNER_PATH);
    assert.equal(argv[argv.indexOf("--agent") + 1], "main");
    assert.equal(argv[argv.indexOf("--feature") + 1], "afterthought");
    assert.deepStrictEqual(args.slice(commandIndex + 2, commandIndex + 6), [
      "--timeout-seconds",
      "600",
      "--output-max-bytes",
      "65536",
    ]);
  });

  it("derives the internal command inside the plugin boundary", () => {
    const argv = buildNativeFeatureCommandArgv({
      agentId: "main",
      feature: "classify-recent",
      command: "/plur1bus internal classify-recent",
    });
    assert.equal(argv.includes("--message"), false);
    assert.equal(argv.includes("/plur1bus internal classify-recent"), false);
    assert.equal(argv[argv.indexOf("--feature") + 1], "classify-recent");
  });

  it("recognizes only exact shipped native payloads and rejects foreign cron commands", () => {
    const argv = buildNativeFeatureCommandArgv({
      agentId: "ops",
      feature: "classify-recent",
      command: "/plur1bus internal classify-recent",
    });
    assert.equal(isNativeFeatureCommandPayload({ kind: "command", argv }, {
      agentId: "ops",
      feature: "classify-recent",
      command: "/plur1bus internal classify-recent",
    }), true);
    assert.equal(isNativeFeatureCommandPayload({ kind: "command", argv: [process.execPath, FEATURE_CRON_RUNNER_PATH, "--agent", "ops", "--feature", "custom"] }, {
      agentId: "ops",
      feature: "classify-recent",
      command: "/plur1bus internal classify-recent",
    }), false);
  });

  it("plans one idempotent agentTurn-to-command migration and no second execution path", () => {
    const existing = {
      id: "job-1",
      name: "plur1bus afterthought main",
      agentId: "main",
      payload: { kind: "agentTurn", message: "/plur1bus internal afterthought" },
    };
    const spec = nativeJob();
    const migration = planNativeFeaturePayloadMigration(existing, spec);

    assert.deepStrictEqual(migration, {
      id: "job-1",
      name: "plur1bus afterthought main",
      commandArgv: buildNativeFeatureCommandArgv({
        agentId: "main",
        feature: "afterthought",
        command: "/plur1bus internal afterthought",
      }),
    });
    const editArgs = buildEditArgs(migration);
    assert.equal(editArgs.includes("--message"), false);
    assert.equal(editArgs.filter((arg) => arg === "--command-argv").length, 1);
    assert.equal(
      planNativeFeaturePayloadMigration(
        { ...existing, payload: { kind: "command", argv: migration.commandArgv } },
        spec,
      ),
      null,
    );
  });

  it("keeps native direct jobs fail-closed when the required capability is unavailable", () => {
    const argv = buildNativeFeatureCommandArgv({
      agentId: "main",
      feature: "afterthought",
      command: "/plur1bus internal afterthought",
    });
    assert.deepStrictEqual(planUnsafeDirectCronDisables([{
      id: "native-afterthought",
      name: "plur1bus afterthought main",
      agentId: "main",
      enabled: true,
      payload: { kind: "command", argv },
    }]), [{
      id: "native-afterthought",
      name: "plur1bus afterthought main",
      safetyName: "plur1bus afterthought main [plur1bus:host-dispatch-unavailable]",
      disable: true,
    }]);
  });

  it("probes the complete native CLI capability and fails closed on missing or throwing help", () => {
    const complete = probeNativeCronCommandDispatch((args) => ({
      ok: true,
      stdout: args[0] === "cron"
        ? "--command-argv <json> --timeout-seconds <n> --output-max-bytes <n>"
        : "plur1bus-feature-cron --agent --feature",
      stderr: "",
      status: 0,
    }));
    assert.deepStrictEqual(complete, { ready: true, status: "native-command" });

    assert.throws(
      () => probeNativeCronCommandDispatch(() => ({ ok: true, stdout: "--message", stderr: "", status: 0 })),
      /native cron command capability unavailable/i,
    );
    assert.throws(
      () => probeNativeCronCommandDispatch(() => { throw new Error("help failed"); }),
      /help failed/,
    );
  });

  it("uses native mode without any mutation fallback", async () => {
    const calls = [];
    const stdout = captureStream();
    const exitCode = await runSetupFeatureCrons({
      argv: ["--json"],
      stdout: stdout.stream,
      probeNativeCronCommandDispatchImpl: () => ({ ready: true, status: "native-command" }),
      openclawImpl: (args) => {
        calls.push(args);
        if (args[0] === "--version") return { ok: true, stdout: "test", stderr: "", status: 0 };
        if (args.join(" ") === "gateway call config.get --json") {
          return {
            ok: true,
            stdout: JSON.stringify({
              valid: true,
              sourceConfig: {
                plugins: { entries: { "memory-lancedb-namespaced": { config: { afterthought: { enabled: true }, skillMiner: { enabled: true } } } } },
              },
              runtimeConfig: { agents: { entries: [{ id: "main", default: true }] } },
            }),
            stderr: "",
            status: 0,
          };
        }
        if (args.join(" ") === "agents list --json") {
          return { ok: true, stdout: JSON.stringify([{ id: "main", isDefault: true, bindings: 1, workspace: "/lab/main" }]), stderr: "", status: 0 };
        }
        if (args.join(" ") === "cron list --json --all") {
          return { ok: true, stdout: JSON.stringify({ jobs: [] }), stderr: "", status: 0 };
        }
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      },
    });

    assert.equal(exitCode, 0);
    const creates = calls.filter((args) => args[0] === "cron" && args[1] === "add");
    assert.ok(creates.length > 0);
    assert.ok(creates.every((args) => args.includes("--command-argv") && !args.includes("--message")));
  });

  it("does not fall back to a second execution when a native command fails", () => {
    const args = buildAddArgs(nativeJob());
    const argv = JSON.parse(args[args.indexOf("--command-argv") + 1]);

    assert.equal(argv.filter((part) => part === FEATURE_CRON_RUNNER_PATH).length, 1);
    assert.equal(args.includes("--message"), false);
    assert.equal(args.includes("--command"), false);
  });
});

describe("native capability probe budget", () => {
  it("allows the host CLI at least 30 seconds per help probe", async () => {
    const { NATIVE_PROBE_TIMEOUT_MS } = await import("../scripts/setup-feature-crons.mjs");
    assert.ok(NATIVE_PROBE_TIMEOUT_MS >= 60_000, "plur1bus-feature-cron --help boots every plugin; 11.6 s under OpenClaw 9.6, 38-42 s under 9.7 were measured live");
    const seen = [];
    probeNativeCronCommandDispatch((args, timeout) => {
      seen.push([args[0], timeout]);
      return {
        ok: true,
        stdout: args[0] === "cron"
          ? "--command-argv <json> --timeout-seconds <n> --output-max-bytes <n>"
          : "plur1bus-feature-cron --agent --feature",
        stderr: "",
        status: 0,
      };
    });
    assert.deepStrictEqual(seen, [["cron", NATIVE_PROBE_TIMEOUT_MS], ["plur1bus-feature-cron", NATIVE_PROBE_TIMEOUT_MS]]);
  });
});

describe("Runner-Pfad bei Capture-Kopien (OpenClaw 2026.9.6)", async () => {
  const { stableFeatureCronRunnerPath } = await import("../lib/setup/feature-cron-native.js");
  const { join } = await import("node:path");
  // Platform-native separators: the product matches `${sep}tmp${sep}plugin-captures${sep}`.
  const capture = join("/srv/state/tmp/plugin-captures/1fc1/captures/openclaw-plugin-build-Bq14oR/package-0/node_modules/memory-lancedb-namespaced/scripts/run-feature-cron.mjs");
  const installed = join("/srv/state/extensions/memory-lancedb-namespaced/scripts/run-feature-cron.mjs");

  it("zeigt aus einer Capture-Kopie auf die feste Installation desselben State-Verzeichnisses", () => {
    assert.equal(stableFeatureCronRunnerPath(capture, (path) => path === installed), installed);
  });

  it("behält den Ladeort, wenn es keine feste Installation gibt", () => {
    assert.equal(stableFeatureCronRunnerPath(capture, () => false), capture);
  });

  it("lässt einen normalen Installationspfad unverändert", () => {
    assert.equal(stableFeatureCronRunnerPath(installed, () => true), installed);
  });
});

it("V1-7/N15-1-3 refuses arbitrary commands yet repairs stale shipped runner paths without duplicating consolidate-daily", async () => {
  const { commandFromNativeFeaturePayload, hasShippedFeaturePayload } = await import("../lib/setup/feature-cron-native.js");
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  for (const payload of [
    { kind: "command", argv: ["my-task"] },
    { kind: "command", argv: [process.execPath, FEATURE_CRON_RUNNER_PATH, "--agent", "main", "--feature", nativeJob().feature], env: { CUSTOM: "1" } },
    { kind: "command", argv: [process.execPath, FEATURE_CRON_RUNNER_PATH, "--agent", "main", "--feature", nativeJob().feature, "--extra"] },
    { kind: "agentTurn", message: "my task" },
    { kind: "agentTurn", message: nativeJob().command + "\nextra" },
    { message: nativeJob().command, model: "custom" },
  ]) {
    assert.equal(planNativeFeaturePayloadMigration({ id: "job", name: nativeJob().name, agentId: "main", payload }, nativeJob()), null);
  }

  const staleAfterthought = {
    id: "job-stale-node",
    name: "plur1bus afterthought main",
    agentId: "main",
    payload: {
      kind: "command",
      argv: ["/opt/node22/bin/node", "/srv/state/tmp/plugin-captures/old/scripts/run-feature-cron.mjs", "--agent", "main", "--feature", "afterthought"],
    },
  };
  const afterSpec = { agentId: "main", feature: "afterthought", command: "/plur1bus internal afterthought", name: "plur1bus afterthought" };
  assert.equal(hasShippedFeaturePayload(staleAfterthought, afterSpec), true);
  assert.equal(commandFromNativeFeaturePayload(staleAfterthought.payload, "main"), "/plur1bus internal afterthought");
  const repaired = planNativeFeaturePayloadMigration(staleAfterthought, afterSpec);
  assert.ok(repaired);
  assert.deepEqual(repaired.commandArgv, [process.execPath, FEATURE_CRON_RUNNER_PATH, "--agent", "main", "--feature", "afterthought"]);

  const staleConsolidate = {
    id: "job-stale-consolidate",
    name: "plur1bus consolidate-daily main",
    agentId: "main",
    enabled: true,
    schedule: { kind: "cron", expr: "0 4 * * *" },
    payload: {
      kind: "command",
      argv: ["/opt/node22/bin/node", "/srv/state/tmp/plugin-captures/old/scripts/run-feature-cron.mjs", "--agent", "main", "--feature", "consolidate-daily"],
    },
  };
  const { REQUIRED_FEATURE_CRONS } = await import("../lib/feature-cron-specs.js");
  const consolidateSpec = REQUIRED_FEATURE_CRONS.find(s => s.feature === "consolidate-daily");
  const plan = planFeatureCrons([staleConsolidate], [consolidateSpec], { agents: [{ id: "main", isDefault: true }] });
  assert.equal(plan.create.length, 0);
  assert.equal(plan.skip.length, 1);
  assert.equal(plan.skip[0].reason, "already-exists");
  assert.ok(planNativeFeaturePayloadMigration(plan.skip[0].existingJob, plan.skip[0].spec));

  // N16-1-1: real OpenClaw cron payloads carry outputMaxBytes: 65536 and default toolsAllow: ["*"]
  const openclawNative = {
    id: "job-openclaw-consolidate",
    name: "plur1bus consolidate-daily main",
    agentId: "main",
    enabled: true,
    schedule: { kind: "cron", expr: "0 4 * * *" },
    payload: {
      kind: "command",
      argv: [process.execPath, FEATURE_CRON_RUNNER_PATH, "--agent", "main", "--feature", "consolidate-daily"],
      timeoutSeconds: 600,
      outputMaxBytes: 65536,
      toolsAllow: ["*"],
      toolsAllowIsDefault: true,
    },
  };
  assert.equal(hasShippedFeaturePayload(openclawNative, consolidateSpec), true);
  assert.equal(commandFromNativeFeaturePayload(openclawNative.payload, "main"), "/plur1bus internal consolidate-daily");
  assert.equal(planNativeFeaturePayloadMigration(openclawNative, consolidateSpec), null);
  const openclawPlan = planFeatureCrons([openclawNative], [consolidateSpec], { agents: [{ id: "main", isDefault: true }] });
  assert.equal(openclawPlan.create.length, 0);
  assert.equal(openclawPlan.skip.length, 1);
  assert.equal(openclawPlan.skip[0].reason, "already-exists");

  // OpenClaw default toolsAllow on agentTurn migrates; restricted toolsAllow or invalid outputMaxBytes stays rejected
  const openclawAgentTurn = {
    id: "job-openclaw-agentturn",
    name: "plur1bus afterthought main",
    agentId: "main",
    payload: { kind: "agentTurn", message: "/plur1bus internal afterthought", timeoutSeconds: 180, toolsAllow: ["*"], toolsAllowIsDefault: true },
  };
  assert.equal(hasShippedFeaturePayload(openclawAgentTurn, afterSpec), true);
  assert.ok(planNativeFeaturePayloadMigration(openclawAgentTurn, afterSpec));

  for (const restricted of [
    { ...openclawNative.payload, outputMaxBytes: 0 },
    { ...openclawNative.payload, outputMaxBytes: -1 },
    { ...openclawNative.payload, toolsAllow: ["read"] },
    { ...openclawNative.payload, toolsAllowIsDefault: false },
    { ...openclawNative.payload, cwd: "/tmp" },
    { kind: "agentTurn", message: "/plur1bus internal afterthought", toolsAllow: ["read"] },
    { kind: "agentTurn", message: "/plur1bus internal afterthought", toolsAllowIsDefault: false },
  ]) {
    assert.equal(hasShippedFeaturePayload({ ...openclawAgentTurn, payload: restricted }, restricted.kind === "command" ? consolidateSpec : afterSpec), false);
  }

  // N17-1-2: OpenClaw in-memory payloads after cron.update type switch carry own keys set to undefined
  const inMemoryNative = {
    ...openclawNative,
    payload: {
      ...openclawNative.payload,
      cwd: undefined,
      env: undefined,
      input: undefined,
      noOutputTimeoutSeconds: undefined,
    },
  };
  assert.equal(hasShippedFeaturePayload(inMemoryNative, consolidateSpec), true);
  assert.equal(planNativeFeaturePayloadMigration(inMemoryNative, consolidateSpec), null);
  const inMemoryAgentTurn = {
    ...openclawAgentTurn,
    payload: {
      ...openclawAgentTurn.payload,
      model: undefined,
      fallbacks: undefined,
      thinking: undefined,
      lightContext: undefined,
      allowUnsafeExternalContent: undefined,
    },
  };
  assert.equal(hasShippedFeaturePayload(inMemoryAgentTurn, afterSpec), true);
  assert.ok(planNativeFeaturePayloadMigration(inMemoryAgentTurn, afterSpec));
});

it("N31-1-1: native path refresh keeps the limits of an existing required job", () => {
  const spec = nativeJob({ agentId: "main" });
  const argv = buildNativeFeatureCommandArgv(spec);
  argv.splice(0, 2, "/old/node", "/old/scripts/run-feature-cron.mjs");
  const payload = { kind: "command", argv, timeoutSeconds: 900, outputMaxBytes: 77777 };
  const args = buildEditArgs(planNativeFeaturePayloadMigration({ ...spec, id: "required", payload }, spec));
  assert.equal(args[args.indexOf("--timeout-seconds") + 1], "900");
  assert.equal(args[args.indexOf("--output-max-bytes") + 1], "77777");
});

it("the two jobs of the old installer become commands and are not doubled", async () => {
  const { REQUIRED_FEATURE_CRONS } = await import("../lib/feature-cron-specs.js");
  const { planFeatureCrons } = await import("../lib/setup/feature-cron-plan.js");
  const job = (id, name, expr, message) => ({
    id, name, agentId: "main", enabled: true, schedule: { kind: "cron", expr, tz: "Europe/Berlin" }, delivery: { mode: "none" },
    payload: { kind: "agentTurn", message, timeoutSeconds: 300 },
  });
  const jobs = [
    job("a1b2c3d4-e5f6-7890-abcd-ef1234567890", "plur1bus-semantic-discover-daily", "0 2 * * *", "/plur1bus internal discover-semantic-links"),
    job("b2c3d4e5-f6a7-4901-bcde-f23456789012", "plur1bus-rem-dream-daily", "15 1 * * *", "/plur1bus internal rem-dream"),
  ];
  const specs = REQUIRED_FEATURE_CRONS.filter(({ feature }) => ["discover-semantic-links", "rem-dream"].includes(feature));
  const options = { agents: [{ id: "main", isDefault: true }] };
  const plan = planFeatureCrons(jobs, specs, options);
  assert.deepEqual(plan.create, []);
  const migrated = (entries) => entries.map(({ existingJob, spec }) => planNativeFeaturePayloadMigration(existingJob, spec)).filter(Boolean);
  assert.deepEqual(migrated(plan.skip).map(({ id, commandArgv }) => [id, commandArgv.at(-1)]).sort(),
    [[jobs[0].id, "discover-semantic-links"], [jobs[1].id, "rem-dream"]]);

  // Without them setup-feature-crons creates both.
  assert.deepEqual(planFeatureCrons([], specs, options).create.map(({ feature, enabled }) => [feature, enabled]).sort(),
    [["discover-semantic-links", true], ["rem-dream", true]]);

  // Another command under the same name is the user's own job.
  const own = { ...jobs[0], payload: { ...jobs[0].payload, message: "Lies die Post" } };
  assert.deepEqual(migrated(planFeatureCrons([own], specs, options).skip), []);
});
