import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join, dirname, sep } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { REQUIRED_FEATURE_CRONS } from "../lib/feature-cron-specs.js";
import { FEATURE_CRON_RUNNER_PATH as path, planNativeFeaturePayloadMigration, hasShippedFeaturePayload } from "../lib/setup/feature-cron-native.js";
import { deriveAgentDelivery, planObsidianReviewCronMigrations, planFeatureCrons, findFeatureCronDelivery, matchingFeatureCronJobs } from "../lib/setup/feature-cron-plan.js";
import { parseFeatureCronRunnerArgs } from "../lib/setup/feature-cron-plugin-runtime.js";
import { createDreamingStatusProvider } from "../lib/dreaming/dreaming-status-provider.js";

const feature = "consolidate-daily";
const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === feature);
const args = ["--agent", "main", "--feature", feature];
const cli = ["openclaw", "plur1bus-feature-cron", "--agent=main", "--feature=" + feature];
const alias = join(makeTempDir("alias-"), "other.mjs");
symlinkSync(path, alias, "file");
// With slashes on every platform: a shell drops unquoted backslashes.
const shell = argv => ["sh", "-lc", argv.join(" ").replaceAll(sep, "/")];
const stale = ["node", "/old/scripts/run-feature-cron.mjs", ...args];
const delivery = { channel: "telegram", to: "42" };

for (const [label, argv, options = {}] of [
  ["shipped", stale, { owned: true, migrate: true, extras: { outputMaxBytes: 123 } }],
  ["N32-1-1", stale, { extras: { cwd: dirname(path) } }],
  ["N33-1-3", ["node", path, ...args.slice(2), ...args.slice(0, 2)]],
  ["N34-1-3", cli], ["N35-1-1", shell(cli)],
  ["N36-1-3/N37-1-1", shell(["node", path, ...cli.slice(2)]), { invalid: true }],
  ["N37-1-2", stale, { agentId: "other" }],
  ["N38-1-1", ["node", path, ...cli.slice(2)], { invalid: true }],
  ["N38-1-2/N39-1-1/N40-1-1", ["node", alias, ...args]],
  ["N40-1-4", [...stale, "--verbose"], { invalid: true }],
  ["N41-1-1/N42-1-1", shell(["nodejs", "--trace-warnings", path, ...args])],
  ["N42-1-2", ["node", "./other.mjs", ...args], { extras: { cwd: dirname(alias) } }],
  ["N43-1-1", ["node", "/pkg/openclaw.js", ...cli.slice(1)]],
  ["N43-1-2/N44-1-4", shell(["node", "'/a @b/scripts/run-feature-cron.mjs'", ...args])],
  ["foreign", ["echo", path, ...args], { invalid: true }],
  ["ambiguous", shell([...cli, "&&", "true"]), { invalid: true, veto: true }],
  ["legacy", null, { owned: true, migrate: true }],
]) test("A9 " + label, async () => {
  const agentId = options.agentId ?? "main";
  const payload = argv ? { kind: "command", argv, ...options.extras } : { kind: "agentTurn", message: spec.command };
  const job = { id: "x", name: spec.name + " main", agentId, enabled: true, payload,
    schedule: spec.schedule, delivery: { mode: "announce", ...delivery } };
  const plan = planFeatureCrons([job], [spec], { agents: [{ id: "main" }] });
  assert.equal(plan.create.length, options.invalid ? 1 : 0);
  assert.equal(hasShippedFeaturePayload(job, spec), !!options.owned);
  assert.equal(Boolean(planNativeFeaturePayloadMigration(job, spec)), !!options.migrate);
  const provider = createDreamingStatusProvider({ getPluginConfig: () => ({ merging: { enabled: true } }),
    getCron: () => ({ list: async () => [job] }) });
  assert.equal(!!(await provider.getStatus({ cfg: {}, agentId: "main" }))?.phases.deep?.scheduled, !options.invalid);
  for (const [enabled, state] of [[true, {}], [false, {}], [false, { runningAtMs: 1 }]]) {
    const jobs = [{ ...job, enabled, state }];
    const active = enabled || !!state.runningAtMs;
    assert.equal(matchingFeatureCronJobs(jobs, "main", feature).length, active && (!options.invalid || options.veto) ? 1 : 0);
    assert.deepEqual(findFeatureCronDelivery(jobs, "main", feature), active && !options.invalid && agentId === "main" ? delivery : null);
  }
  if (argv?.[0] === "node" && !argv[1].endsWith("openclaw.js")) {
    if (options.invalid) assert.throws(() => parseFeatureCronRunnerArgs(argv.slice(2)));
    else assert.deepEqual(parseFeatureCronRunnerArgs(argv.slice(2)), { agentId: "main", feature });
  }
});

test("A9 invalid CLI requests cannot veto unrelated agents", () => {
  const valid = { agentId: "main", payload: { kind: "command", argv: stale }, delivery: { mode: "announce", ...delivery } };
  const invalid = ["openclaw", "plur1bus-feature-cron", "--agent", "zeta", "--feature", "unknown"];
  for (const argv of [invalid, shell(invalid)]) {
    assert.deepEqual(findFeatureCronDelivery([valid, { agentId: "zeta", payload: { kind: "command", argv } }], "main", feature), delivery);
  }
});

test("A9 setup does not copy an invalid or mismatched feature target", () => {
  for (const argv of [[...stale, "--extra"], [...stale.slice(0, 3), "other", ...stale.slice(4)]]) {
    const job = { agentId: "main", payload: { kind: "command", argv }, delivery: { mode: "announce", ...delivery } };
    assert.equal(deriveAgentDelivery("main", [job]), null);
  }
});

test("A9 relative scripts require a matching working directory and cannot authorize edits", () => {
  const job = { id: "x", name: spec.name, agentId: "main", payload: { kind: "command", argv: ["node", "scripts/run-feature-cron.mjs", ...args] } };
  assert.equal(planNativeFeaturePayloadMigration(job, spec), null);
  assert.equal(planFeatureCrons([job], [spec], { agent: "main" }).create.length, 1);
  job.payload.cwd = dirname(dirname(path));
  assert.equal(planFeatureCrons([job], [spec], { agent: "main" }).create.length, 0);
});

test("A9 an operator's tool restrictions survive review migration", () => {
  const job = { id: "x", name: "PLUR1BUS Morning Review", agentId: "main", delivery: { mode: "announce", ...delivery },
    payload: { kind: "agentTurn", message: "/plur1bus obsidian morning-review", toolsAllow: ["read"] } };
  assert.deepEqual(planObsidianReviewCronMigrations([job]), []);
});

test("A9 restricted legacy jobs are reported without changing their activation", async () => {
  const { planUnsafeDirectCronDisables, planSafetyDisabledCronRecoveries, CRON_SAFETY_DISABLED_SUFFIX } = await import("../lib/setup/feature-cron-plan.js");
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "afterthought");
  const job = { id: "x", name: spec.name, agentId: "main", delivery: { mode: "announce", ...delivery },
    payload: { kind: "agentTurn", message: spec.command, toolsAllow: ["read"] } };
  const skipped = [];
  assert.deepEqual(planUnsafeDirectCronDisables([job], { skipped }), []);
  assert.deepEqual(skipped, [{ id: "x", reason: "feature_manual_check" }]);
  assert.deepEqual(planSafetyDisabledCronRecoveries([{ spec, existingJob: { ...job, enabled: false, name: job.name + CRON_SAFETY_DISABLED_SUFFIX } }]), []);
});

test("A9 disabled individual jobs stay untouched in both planners", () => {
  for (const spec of REQUIRED_FEATURE_CRONS.filter(item => item.singleton || item.feature === feature)) {
    const job = { id: "x", name: spec.name, agentId: "main", enabled: false,
      payload: { kind: "command", argv: [...stale.slice(0, -1), spec.feature], cwd: dirname(path) } };
    for (const options of [{ agent: "main" }, { agents: [{ id: "main", isDefault: true }] }]) {
      const plan = planFeatureCrons([job], [spec], options);
      assert.deepEqual(plan.create, []);
      assert.deepEqual(plan.update, []);
      assert.deepEqual(plan.enable ?? [], []);
    }
  }
});

test("A9 only relevant ambiguous CLI calls veto a valid private route", () => {
  for (const feature of ["morning-review", "classify-recent"]) {
    const argv = ["openclaw", "plur1bus-feature-cron", "--agent", "main", "--feature", feature];
    const valid = { agentId: "main", delivery: { mode: "announce", ...delivery }, payload: { kind: "command", argv } };
    for (const [enabled, state] of [[true, {}], [false, {}], [false, { runningAtMs: 1 }]]) {
      const lookup = args => findFeatureCronDelivery([valid, { enabled, state, agentId: "zeta", payload: { kind: "command", argv: args } }], "main", feature);
      assert.deepEqual(lookup([...cli, "--agent=zeta"]), delivery);
      assert.deepEqual(lookup(["openclaw", "plur1bus-feature-cron", "--agent", "zeta"]), delivery);
      assert.deepEqual(lookup([...argv, "--agent=zeta"]), enabled || state.runningAtMs ? null : delivery);
    }
  }
});
