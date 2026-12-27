// Findings N59-H-7 to N59-H-9: defaults in the README, schema keys without effect, and the cadence of the skill miner.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { loadEngineConfigSchema } from "../engine/config/engine-config-schema.js";
import { flushMetrics, recordGraphRecallMetrics, setMetricsDebounceMs } from "../lib/metrics.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { REQUIRED_FEATURE_CRONS } from "../lib/setup/feature-cron-plan.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("N59-H-7: the settings table of the README shows the effective defaults", () => {
  const effective = resolveEffectiveConfig({});
  const rows = [...read("README.md").matchAll(/^\| `([\w.]+)` \| `([^`]+)` \|/gmu)];
  assert.ok(rows.length >= 10, "the table is found");
  let compared = 0;
  for (const [, key, stated] of rows) {
    const value = key.split(".").reduce((node, part) => node?.[part], effective);
    // Some defaults live in the code that reads the setting, not in the schema.
    if (value === undefined) continue;
    compared++;
    assert.equal(stated, String(value), key);
  }
  assert.ok(compared >= 8);
});

test("N59-H-8: runtime.metricsDebounceMs sets the interval, and an unusable value keeps the default", async (t) => {
  t.after(() => setMetricsDebounceMs(undefined));
  for (const [value, interval] of [[undefined, 5000], [null, 5000], ["10", 5000], [-1, 5000], [Number.NaN, 5000], [0, 0], [250, 250], [1e12, 2_147_483_647]]) {
    assert.equal(setMetricsDebounceMs(value), interval, String(value));
  }
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const written = join(makeTempDir("p1b-r59h-metrics-"), "run-state.json");
  setMetricsDebounceMs(20_000);
  await recordGraphRecallMetrics(join(written, ".."), { calls: 1 });
  t.mock.timers.tick(19_999);
  assert.equal(existsSync(written), false);
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  while (!existsSync(written)) await new Promise((resolve) => setImmediate(resolve));
  await flushMetrics();
  assert.match(read("engine/create-engine.js"), /setMetricsDebounceMs\(cfg\.runtime\?\.metricsDebounceMs\)/);
});

test("N59-H-8: keys without effect say so", () => {
  const { properties } = loadEngineConfigSchema();
  const bridge = properties.obsidianBridge.properties;
  for (const key of [properties.metaCognition.properties.llmReportMode, bridge.semanticGraph.properties.writeDerivedEdges,
    bridge.soulPatch.properties.promptForLegacyMigration]) assert.match(key.description, /^Has no effect\./);
});

test("N59-H-9: every text about the skill miner names its nightly cadence", () => {
  assert.equal(REQUIRED_FEATURE_CRONS.find(({ feature }) => feature === "skill-miner").schedule.expr, "0 5 * * *");
  for (const file of ["lib/setup/control-ui/views.js", "dist/control-ui/jev-key/i18n.js", "dist/control-ui/jev-key/catalog-de.js",
    "lib/dashboard-settings.js", "lib/i18n-dictionary.js"]) {
    const wrong = read(file).split("\n").filter((line) => /skill|mined/iu.test(line) && /weekly|wöchentlich/iu.test(line));
    assert.deepEqual(wrong, [], file);
  }
});
