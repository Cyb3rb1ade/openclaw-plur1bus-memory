import { describe, it } from "node:test";
import assert from "node:assert";
import {
  REQUIRED_FEATURE_CRONS,
  planFeatureCrons,
  criticalTelegramAccount,
  deriveAgentDelivery,
  deriveDeliveryFromChannelConfig,
  isGuardedDirectFeatureCronMessage,
  planMessageMigration,
  planSafetyDisabledCronRecoveries,
  planUnsafeDirectCronDisables,
  selectAgentsForCronSetup,
  selectEnabledFeatureCronSpecs,
  staggerPersonaEvolveSchedule,
  telegramReviewOwner,
} from "../lib/setup/feature-cron-plan.js";
import * as featureCronPlan from "../lib/setup/feature-cron-plan.js";

const LEGACY_TWO_FEATURE_CRONS = REQUIRED_FEATURE_CRONS.filter(
  (spec) => spec.feature === "persona-evolve" || spec.feature === "afterthought",
);

describe("REQUIRED_FEATURE_CRONS", () => {
  it("declares every explicitly provisionable feature job", () => {
    assert.deepStrictEqual(
      REQUIRED_FEATURE_CRONS.map((spec) => spec.feature),
      [
        "persona-evolve",
        "afterthought",
        "consolidate-daily",
        "auto-accept-stale",
        "embedding-drain",
        "emotion-refine",
        "post-turn-refine",
        "supersession-scan",
        "classify-recent",
        "rem-dream",
        "skill-miner",
        "discover-semantic-links",
        "gc-run",
      ],
    );
    const personaEvolve = REQUIRED_FEATURE_CRONS.find((s) => s.name.includes("persona-evolve"));
    const afterthought = REQUIRED_FEATURE_CRONS.find((s) => s.name.includes("afterthought"));
    const classifier = REQUIRED_FEATURE_CRONS.find((s) => s.name.includes("classify-recent"));
    assert.ok(personaEvolve, "persona-evolve spec present");
    assert.ok(afterthought, "afterthought spec present");
    assert.ok(classifier, "classify-recent spec present");

    // Der Job lief auf dieser Installation als agentTurn ueber das Modell und
    // damit in den 300s-Timeout. Er gehoert in die native, model-freie Form,
    // und nicht auf die gc-run-Minute.
    const autoAccept = REQUIRED_FEATURE_CRONS.find((s) => s.feature === "auto-accept-stale");
    assert.ok(autoAccept, "auto-accept-stale spec present");
    assert.strictEqual(autoAccept.needsDelivery, false);
    assert.strictEqual(autoAccept.command, "/plur1bus internal auto-accept-stale");
    assert.strictEqual(autoAccept.message, autoAccept.command);
    const gcRun = REQUIRED_FEATURE_CRONS.find((s) => s.feature === "gc-run");
    assert.notStrictEqual(autoAccept.schedule.expr, gcRun.schedule.expr, "darf nicht auf die gc-run-Minute fallen");

    assert.strictEqual(personaEvolve.needsDelivery, false);
    assert.match(personaEvolve.command, /\/plur1bus internal persona-evolve/);
    assert.strictEqual(personaEvolve.schedule.kind, "cron");
    // 7.12.38: low-traffic DAILY slot; the brakes live in evolvePersonaVoice.
    assert.match(personaEvolve.schedule.expr, /^\S+\s+\S+\s+\*\s+\*\s+\*$/);

    assert.strictEqual(afterthought.needsDelivery, true);
    assert.match(afterthought.command, /\/plur1bus internal afterthought/);
    assert.strictEqual(afterthought.schedule.kind, "every");
    assert.strictEqual(afterthought.schedule.everyMs, 60 * 1000);
    assert.strictEqual(afterthought.message, afterthought.command);

    assert.strictEqual(classifier.needsDelivery, true);
    assert.strictEqual(classifier.schedule.kind, "every");
    assert.strictEqual(classifier.schedule.everyMs, 3 * 60 * 60 * 1000);
    assert.strictEqual(classifier.message, classifier.command);
  });

  // Der GC war als einziger interner Job nie im Plan: `gc-run` steht in der
  // Liste gültiger Subcommands, aber keine einzige Cron-Deklaration rief ihn
  // auf — live wie im Installer. Der Collectable-Scan lief damit nie von
  // selbst.
  it("declares the garbage collector, which had no scheduled trigger at all", () => {
    const gc = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "gc-run");
    assert.ok(gc, "gc-run spec present");
    assert.strictEqual(gc.command, "/plur1bus internal gc-run");
    assert.strictEqual(gc.message, gc.command);
    assert.strictEqual(gc.needsDelivery, false, "GC reports no user-facing result");
    assert.strictEqual(gc.schedule.kind, "cron");
    assert.strictEqual(gc.timezone, "Europe/Berlin");
  });

  // runGcJob iteriert über listAgentIds(baseDbPath) und verarbeitet damit
  // ohnehin JEDE Agent-Datenbank. Liefe der Job zusätzlich je Agent, würde
  // derselbe Bestand mehrfach durchgearbeitet.
  it("schedules the collector after the daily consolidation that creates its candidates", () => {
    const gc = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "gc-run");
    const consolidate = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "consolidate-daily");
    const stunde = (expr) => Number(String(expr).split(/\s+/)[1]);
    const minute = (expr) => Number(String(expr).split(/\s+/)[0]);
    const nachher = stunde(gc.schedule.expr) > stunde(consolidate.schedule.expr)
      || (stunde(gc.schedule.expr) === stunde(consolidate.schedule.expr)
        && minute(gc.schedule.expr) > minute(consolidate.schedule.expr));
    assert.ok(
      nachher,
      `GC muss nach consolidate-daily laufen — bekam GC '${gc.schedule.expr}' vs. '${consolidate.schedule.expr}'`,
    );
  });
});

describe("direct feature-cron safety lifecycle", () => {
  const classifier = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "classify-recent");
  const legacyClassifierMessage =
    "/plur1bus internal classify-recent\n\n" +
    "Delivery contract: the job returns JSON. If `pushMessages` is a non-empty array, " +
    "send each array entry verbatim as a separate message, with no additional commentary. " +
    "If `pushMessages` is absent or empty, reply with exactly NO_REPLY and nothing else — " +
    "do not invent content.";

  it("marks only active exact shipped jobs and preserves recovery identity", () => {
    const jobs = [
      {
        id: "owned",
        agentId: "main",
        name: "plur1bus classify-recent main",
        enabled: true,
        payload: { message: "/plur1bus internal classify-recent" },
      },
      {
        id: "legacy-owned",
        agentId: "main",
        name: "plur1bus classify-recent main",
        enabled: true,
        payload: { message: legacyClassifierMessage },
      },
      {
        id: "custom",
        agentId: "main",
        name: "plur1bus classify-recent custom",
        enabled: true,
        payload: { message: "/plur1bus internal classify-recent\ncustom" },
      },
    ];

    assert.deepStrictEqual(planUnsafeDirectCronDisables(jobs), [
      {
        id: "owned",
        name: "plur1bus classify-recent main",
        safetyName:
          "plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]",
        disable: true,
      },
      {
        id: "legacy-owned",
        name: "plur1bus classify-recent main",
        safetyName:
          "plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]",
        disable: true,
      },
    ]);

    assert.deepStrictEqual(planUnsafeDirectCronDisables([{
      ...jobs[0],
      name:
        "plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]",
    }]), [{
      id: "owned",
      name: "plur1bus classify-recent main",
      safetyName:
        "plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]",
      disable: true,
    }]);
  });

  it("guards only exact current and shipped legacy direct messages", () => {
    assert.equal(isGuardedDirectFeatureCronMessage(classifier.message), true);
    assert.equal(isGuardedDirectFeatureCronMessage(legacyClassifierMessage), true);
    assert.equal(
      isGuardedDirectFeatureCronMessage(
        `${legacyClassifierMessage}\n\n[PLUR1BUS] {"pushMessages":[]}`,
      ),
      true,
    );
    assert.equal(
      isGuardedDirectFeatureCronMessage(
        `${classifier.message}\n\n[PLUR1BUS] NO_REPLY`,
      ),
      true,
    );
    assert.equal(isGuardedDirectFeatureCronMessage(`${classifier.message}\ncustom`), false);
    assert.equal(
      isGuardedDirectFeatureCronMessage(`${classifier.message}\ncustom\n\n[PLUR1BUS] NO_REPLY`),
      false,
    );
    assert.equal(isGuardedDirectFeatureCronMessage(` ${classifier.message}`), false);
    assert.equal(isGuardedDirectFeatureCronMessage(null), false);
  });

  it("recovers only a scoped disabled marker with a currently safe delivery", () => {
    const job = {
      id: "owned",
      agentId: "main",
      name:
        "plur1bus classify-recent main [plur1bus:host-dispatch-unavailable]",
      enabled: false,
      payload: { message: "/plur1bus internal classify-recent" },
      delivery: { mode: "announce", channel: "telegram", to: "123" },
    };
    const scopedSkip = [{ spec: classifier, reason: "already-exists", existingJob: job }];

    assert.deepStrictEqual(planSafetyDisabledCronRecoveries(scopedSkip), [{
      id: "owned",
      name: "plur1bus classify-recent main",
      rename: "plur1bus classify-recent main",
      enable: true,
    }]);
    assert.deepStrictEqual(planSafetyDisabledCronRecoveries([]), []);
    assert.deepStrictEqual(planSafetyDisabledCronRecoveries([{
      ...scopedSkip[0],
      existingJob: { ...job, delivery: { mode: "announce", channel: "last" } },
    }]), []);

    assert.deepStrictEqual(planSafetyDisabledCronRecoveries([{
      ...scopedSkip[0],
      existingJob: { ...job, payload: { message: legacyClassifierMessage } },
    }]), [{
      id: "owned",
      name: "plur1bus classify-recent main",
      rename: "plur1bus classify-recent main",
      enable: true,
    }]);
  });
});

describe("selectEnabledFeatureCronSpecs", () => {
  const sourceConfig = (pluginConfig, entry = {}) => ({
    plugins: {
      entries: {
        "memory-lancedb-namespaced": { ...entry, config: pluginConfig },
      },
    },
  });

  it("provisions supersession only after explicit opt-in", () => {
    for (const [mode, enabled] of [[undefined, false], ["off", false], ["shadow", true], ["on", true]]) {
      const specs = selectEnabledFeatureCronSpecs(sourceConfig({ recall: { supersession: { mode } } }));
      assert.strictEqual(specs.some(spec => spec.feature === "supersession-scan"), enabled);
    }
  });

  // CONTRACT CHANGE (7.5.0): features are opt-out. The provisioner used to
  // refuse every job that came from a default, so a fresh install got no
  // feature crons at all. It now provisions from defaults, and only an
  // explicit `enabled: false` keeps a job out. A config without the plugin
  // entry still yields nothing.
  it("provisions from defaults and drops only explicitly disabled features", () => {
    assert.deepStrictEqual(selectEnabledFeatureCronSpecs({}), []);

    const fromDefaults = selectEnabledFeatureCronSpecs(sourceConfig({}))
      .map((spec) => spec.feature);
    assert.ok(fromDefaults.length > 0, "an empty feature config now provisions the default jobs");
    assert.ok(fromDefaults.includes("gc-run"));
    assert.ok(fromDefaults.includes("consolidate-daily"));

    const withDisabled = selectEnabledFeatureCronSpecs(sourceConfig({
      personaVoice: { enabled: false },
      afterthought: { enabled: false },
      criticalPush: { enabled: false },
    })).map((spec) => spec.feature);
    assert.ok(!withDisabled.includes("persona-evolve"));
    assert.ok(!withDisabled.includes("afterthought"));
    assert.ok(!withDisabled.includes("classify-recent"));
  });

  it("selects all feature jobs when their owning gates are enabled", () => {
    const selected = selectEnabledFeatureCronSpecs(sourceConfig({
      personaVoice: { enabled: true },
      afterthought: { enabled: true },
      dailyConsolidation: { enabled: true },
      recall: { supersession: { mode: "shadow" } },
      criticalPush: { enabled: true },
      merging: { enabled: true },
      skillMiner: { enabled: true },
      obsidianBridge: {
        enabled: true,
        graphLinks: { semanticDiscovery: { enabled: true } },
      },
      gc: { enabled: true },
    }));
    assert.deepStrictEqual(selected.map((spec) => spec.feature), REQUIRED_FEATURE_CRONS.map((spec) => spec.feature));
  });

  // Der GC-Cron entsteht jetzt per Default mit. Ohne konfigurierte Policy
  // meldet runGcJob weiterhin `no_policy` und tut nichts — der Job ist also
  // wirkungslos, nicht destruktiv. Nur ein ausdrückliches `false` hält ihn raus.
  it("provisions the collector by default and omits it only when gc is disabled", () => {
    assert.ok(
      selectEnabledFeatureCronSpecs(sourceConfig({ dailyConsolidation: { enabled: true } }))
        .some((spec) => spec.feature === "gc-run"),
      "gc ist per Default an und bekommt seinen Cron",
    );
    assert.ok(
      !selectEnabledFeatureCronSpecs(sourceConfig({ gc: { enabled: false } }))
        .some((spec) => spec.feature === "gc-run"),
      "ein ausdrückliches gc:false haelt den Cron raus",
    );
  });

  // Under opt-out every dependency is satisfied by default, so the gates are
  // exercised by switching a dependency explicitly off instead of leaving it
  // unset. persona-evolve still needs the skill miner, and afterthought still
  // needs either the skill miner or merging.
  it("honors dependency gates and top-level plugin disable", () => {
    const withoutMiner = selectEnabledFeatureCronSpecs(sourceConfig({
      personaVoice: { enabled: true },
      skillMiner: { enabled: false },
    })).map((spec) => spec.feature);
    assert.ok(!withoutMiner.includes("persona-evolve"), "persona-evolve requires the skill miner");

    const withoutBothDeps = selectEnabledFeatureCronSpecs(sourceConfig({
      afterthought: { enabled: true },
      skillMiner: { enabled: false },
      merging: { enabled: false },
    })).map((spec) => spec.feature);
    assert.ok(!withoutBothDeps.includes("afterthought"), "afterthought requires the skill miner or merging");

    const withMerging = selectEnabledFeatureCronSpecs(sourceConfig({
      afterthought: { enabled: true },
      skillMiner: { enabled: false },
      merging: { enabled: true },
    })).map((spec) => spec.feature);
    assert.ok(withMerging.includes("afterthought"), "merging alone satisfies the afterthought gate");
    assert.ok(withMerging.includes("rem-dream"));

    // A disabled plugin entry still provisions nothing at all.
    assert.deepStrictEqual(
      selectEnabledFeatureCronSpecs(sourceConfig({ criticalPush: { enabled: true } }, { enabled: false })),
      [],
    );
  });

  it("7.12.38: persona-evolve ships daily, honours personaVoice.cron/timezone and fails closed on invalid overrides", () => {
    const shipped = selectEnabledFeatureCronSpecs(sourceConfig({})).find((spec) => spec.feature === "persona-evolve");
    assert.deepStrictEqual(shipped.schedule, { kind: "cron", expr: "15 4 * * *" });
    assert.ok(!("timezone" in shipped), "the shipped spec keeps local time (no timezone key)");

    const custom = selectEnabledFeatureCronSpecs(sourceConfig({
      personaVoice: { enabled: true, cron: "30 5 * * 0", timezone: "Europe/Berlin" },
    })).find((spec) => spec.feature === "persona-evolve");
    assert.deepStrictEqual(custom.schedule, { kind: "cron", expr: "30 5 * * 0" });
    assert.strictEqual(custom.timezone, "Europe/Berlin");

    for (const personaVoice of [
      { enabled: true, cron: "not a cron" },
      { enabled: true, cron: "15 4 * * *", timezone: "Not/AZone" },
    ]) {
      const specs = selectEnabledFeatureCronSpecs(sourceConfig({ personaVoice }));
      assert.ok(!specs.some((spec) => spec.feature === "persona-evolve"), `invalid override must drop the job: ${JSON.stringify(personaVoice)}`);
    }
  });

  it("uses the raw skill-miner schedule and fails closed on explicit invalid values", () => {
    const custom = selectEnabledFeatureCronSpecs(sourceConfig({
      skillMiner: { enabled: true, cron: "7 6 * * 2", timezone: null },
    })).find((spec) => spec.feature === "skill-miner");
    assert.deepStrictEqual(custom.schedule, { kind: "cron", expr: "7 6 * * 2" });
    assert.strictEqual(custom.timezone, null);

    const invalidCron = selectEnabledFeatureCronSpecs(sourceConfig({
      skillMiner: { enabled: true, cron: "not a cron", timezone: "Europe/Berlin" },
    }));
    assert.ok(!invalidCron.some((spec) => spec.feature === "skill-miner"));
    const invalidTimezone = selectEnabledFeatureCronSpecs(sourceConfig({
      skillMiner: { enabled: true, cron: "0 3 * * 0", timezone: "Not/AZone" },
    }));
    assert.ok(!invalidTimezone.some((spec) => spec.feature === "skill-miner"));

    const outOfRangeCron = selectEnabledFeatureCronSpecs(sourceConfig({
      skillMiner: { enabled: true, cron: "99 99 * * *", timezone: "Europe/Berlin" },
    }));
    assert.ok(!outOfRangeCron.some((spec) => spec.feature === "skill-miner"));
    const invalidNamedMinute = selectEnabledFeatureCronSpecs(sourceConfig({
      skillMiner: { enabled: true, cron: "FOO 3 * * *", timezone: "Europe/Berlin" },
    }));
    assert.ok(!invalidNamedMinute.some((spec) => spec.feature === "skill-miner"));

    const validStepCron = selectEnabledFeatureCronSpecs(sourceConfig({
      skillMiner: { enabled: true, cron: "0 */24 * * *", timezone: "Europe/Berlin" },
    }));
    assert.ok(validStepCron.some((spec) => spec.feature === "skill-miner"));
    const invalidNamedMonth = selectEnabledFeatureCronSpecs(sourceConfig({
      skillMiner: { enabled: true, cron: "0 3 * BANANA MON", timezone: "Europe/Berlin" },
    }));
    assert.ok(!invalidNamedMonth.some((spec) => spec.feature === "skill-miner"));
    const validNamedFields = selectEnabledFeatureCronSpecs(sourceConfig({
      skillMiner: { enabled: true, cron: "0 3 * JAN MON", timezone: "Europe/Berlin" },
    }));
    assert.ok(validNamedFields.some((spec) => spec.feature === "skill-miner"));

    for (const cron of [
      "- - - - -",
      "0 3 * * #",
      "0 3 * * 0/2",
      "0 3 W * *",
      "0 3 * * L",
      "0 3 */999 * *",
      "0 3 * * */8",
      "*/61 * * * * *",
      "0 0 3 * * */8",
    ]) {
      const invalidCronerSyntax = selectEnabledFeatureCronSpecs(sourceConfig({
        skillMiner: { enabled: true, cron, timezone: "Europe/Berlin" },
      }));
      assert.ok(
        !invalidCronerSyntax.some((spec) => spec.feature === "skill-miner"),
        `${cron} must be ineligible when Croner rejects it`,
      );
    }

    for (const cron of ["5-1 3 * * *", "0 3 * DEC-JAN *", "0 3 * * FRI-MON"]) {
      const reversedRange = selectEnabledFeatureCronSpecs(sourceConfig({
        skillMiner: { enabled: true, cron, timezone: "Europe/Berlin" },
      }));
      assert.ok(
        !reversedRange.some((spec) => spec.feature === "skill-miner"),
        `${cron} must be ineligible when its range is reversed`,
      );
    }

    for (const cron of ["1-5 3 * * *", "0 3 * JAN-DEC *", "0 3 * * MON-FRI"]) {
      const ascendingRange = selectEnabledFeatureCronSpecs(sourceConfig({
        skillMiner: { enabled: true, cron, timezone: "Europe/Berlin" },
      }));
      assert.ok(
        ascendingRange.some((spec) => spec.feature === "skill-miner"),
        `${cron} must remain eligible when its range ascends`,
      );
    }

    for (const cron of ["0 3 * * 5L", "0 3 * * MONL", "0 3 * * */7", "*/60 * * * * *"]) {
      const validCronerSyntax = selectEnabledFeatureCronSpecs(sourceConfig({
        skillMiner: { enabled: true, cron, timezone: "Europe/Berlin" },
      }));
      assert.ok(
        validCronerSyntax.some((spec) => spec.feature === "skill-miner"),
        `${cron} must remain eligible when Croner accepts it`,
      );
    }
  });
});

describe("planFeatureCrons", () => {
  const personaSpec = {
    name: "plur1bus persona-evolve",
    command: "/plur1bus internal persona-evolve",
    message: "/plur1bus internal persona-evolve",
    schedule: { kind: "cron", expr: "15 4 * * *" },
    needsDelivery: false,
  };
  const afterthoughtSpec = {
    name: "plur1bus afterthought",
    command: "/plur1bus internal afterthought",
    message: "/plur1bus internal afterthought (send text verbatim; output NOTHING on skipped)",
    schedule: { kind: "every", everyMs: 30 * 60 * 1000 },
    needsDelivery: true,
  };
  const specs = [personaSpec, afterthoughtSpec];

  it("migrates only the shipped 30-minute direct-feature interval", () => {
    const shippedAfterthought = REQUIRED_FEATURE_CRONS.find(
      (spec) => spec.feature === "afterthought",
    );
    const existing = [{
      id: "afterthought-main",
      agentId: "main",
      name: "plur1bus afterthought main",
      payload: { message: "/plur1bus internal afterthought" },
      schedule: { kind: "every", everyMs: 30 * 60 * 1000 },
      delivery: {
        mode: "announce",
        channel: "telegram",
        to: "12345",
        accountId: "default",
      },
    }];

    const plan = planFeatureCrons(existing, [shippedAfterthought], {
      agents: [{ id: "main", isDefault: true }],
    });

    assert.deepStrictEqual(plan.update, [{
      id: "afterthought-main",
      name: "plur1bus afterthought main",
      schedule: { kind: "every", everyMs: 60 * 1000 },
    }]);

    existing[0].schedule.everyMs = 3 * 60 * 60 * 1000;
    assert.deepStrictEqual(planFeatureCrons(existing, [shippedAfterthought], {
      agents: [{ id: "main", isDefault: true }],
    }).update, [{ id: "afterthought-main", name: "plur1bus afterthought main", schedule: { kind: "every", everyMs: 60 * 1000 } }]);

    existing[0].schedule.everyMs = 60 * 60 * 1000;
    assert.deepStrictEqual(
      planFeatureCrons(existing, [shippedAfterthought], {
        agents: [{ id: "main", isDefault: true }],
      }).update,
      [],
      "custom intervals must remain untouched",
    );
  });

  it("plans both specs as creates when no existing jobs match", () => {
    const plan = planFeatureCrons([], specs);
    assert.strictEqual(plan.create.length, 2);
    assert.strictEqual(plan.skip.length, 0);
  });

  it("is idempotent for an exact owned legacy name", () => {
    const existing = [{ agentId: "main", name: "plur1bus persona-evolve", payload: { message: "whatever" } }];
    const plan = planFeatureCrons(existing, specs, { agent: "main" });
    assert.strictEqual(plan.create.length, 1);
    assert.strictEqual(plan.create[0].name, afterthoughtSpec.name);
    assert.strictEqual(plan.skip.length, 1);
    assert.strictEqual(plan.skip[0].spec.name, personaSpec.name);
    assert.strictEqual(plan.skip[0].reason, "feature_manual_check");
  });

  it("is idempotent for an exact owned first command line", () => {
    const existing = [{ agentId: "main", name: "my-custom-afterthought-job", payload: { message: "/plur1bus internal afterthought\ncustom" } }];
    const plan = planFeatureCrons(existing, specs, { agent: "main" });
    assert.strictEqual(plan.create.length, 1);
    assert.strictEqual(plan.create[0].name, personaSpec.name);
    assert.strictEqual(plan.skip.length, 1);
    assert.strictEqual(plan.skip[0].spec.name, afterthoughtSpec.name);
  });

  it("plans a non-delivery spec as enabled without agent/account", () => {
    const plan = planFeatureCrons([], [personaSpec]);
    assert.strictEqual(plan.create[0].enabled, true);
    assert.strictEqual(plan.create[0].hint, undefined);
  });

  it("plans a needsDelivery spec as disabled with a hint when no agent/account is given", () => {
    const plan = planFeatureCrons([], [afterthoughtSpec]);
    assert.strictEqual(plan.create[0].enabled, false);
    assert.ok(typeof plan.create[0].hint === "string" && plan.create[0].hint.length > 0);
    assert.match(plan.create[0].hint, /cron edit/);
    assert.match(plan.create[0].hint, /--agent/);
    assert.match(plan.create[0].hint, /--account/);
    assert.match(plan.create[0].hint, /--channel telegram/);
    assert.match(plan.create[0].hint, /--to <chatId>/);
  });

  it("N65-H-12 the hint names host commands with the job id, only cron show takes a name", () => {
    const [legacy] = planFeatureCrons([], [afterthoughtSpec]).create;
    const [perAgent] = planFeatureCrons([], [afterthoughtSpec], { agents: [{ id: "main", isDefault: true }] }).create;
    for (const job of [legacy, perAgent]) {
      assert.strictEqual(job.enabled, false);
      const commands = [...job.hint.matchAll(/openclaw cron (\w+) ("[^"]*"|\S+)/g)].map(([, verb, target]) => [verb, target]);
      assert.deepStrictEqual(commands, [["show", `"${job.name}"`], ["edit", "<id>"], ["enable", "<id>"]]);
    }
  });

  it("does not mistake an execution agent for a concrete delivery target", () => {
    const plan = planFeatureCrons([], [afterthoughtSpec], { agent: "main" });
    assert.strictEqual(plan.create[0].enabled, false);
    assert.strictEqual(plan.create[0].agent, "main");
    assert.match(plan.create[0].hint, /cron edit/);
  });

  it("plans a needsDelivery spec as disabled with a hint when only account is given (no agent) — --account alone never yields a concrete --to, so --announce would resolve to the runtime 'last'-chat fallback and could silently mis-deliver", () => {
    const plan = planFeatureCrons([], [afterthoughtSpec], { account: "telegram-main" });
    assert.strictEqual(plan.create[0].enabled, false);
    assert.strictEqual(plan.create[0].account, "telegram-main");
    assert.ok(typeof plan.create[0].hint === "string" && plan.create[0].hint.length > 0);
  });

  it("passes agent/account through onto every created job", () => {
    const plan = planFeatureCrons([], specs, { agent: "bernhardine", account: "telegram-bernhardine" });
    for (const job of plan.create) {
      assert.strictEqual(job.agent, "bernhardine");
      assert.strictEqual(job.account, "telegram-bernhardine");
    }
  });

  it("handles existingJobs with missing payload/message gracefully", () => {
    const existing = [{ name: "unrelated-job" }, { name: null, payload: null }];
    const plan = planFeatureCrons(existing, specs);
    assert.strictEqual(plan.create.length, 2);
  });

  it("does not treat a bare 'plur1bus' job name as matching any spec (tightened from bidirectional substring)", () => {
    const existing = [{ name: "plur1bus", payload: { message: "unrelated" } }];
    const plan = planFeatureCrons(existing, specs);
    assert.strictEqual(plan.create.length, 2, "bare 'plur1bus' job must not satisfy either spec");
    assert.strictEqual(plan.skip.length, 0);
  });

  it("does not match a decorated legacy name", () => {
    const existing = [{ agentId: "main", name: "plur1bus persona-evolve (weekly)", payload: { message: "whatever" } }];
    const plan = planFeatureCrons(existing, specs, { agent: "main" });
    assert.strictEqual(plan.create.length, 2);
    assert.deepStrictEqual(plan.skip, []);
  });

  it("never claims a legacy job without exact target-agent ownership", () => {
    const cases = [
      { opts: {}, job: { name: afterthoughtSpec.name, agentId: "main", payload: { message: afterthoughtSpec.command } } },
      { opts: { agent: "main" }, job: { name: afterthoughtSpec.name, payload: { message: afterthoughtSpec.command } } },
      { opts: { agent: "main" }, job: { name: afterthoughtSpec.name, agentId: "Main", payload: { message: afterthoughtSpec.command } } },
      { opts: { agent: "main" }, job: { name: `${afterthoughtSpec.name} custom`, agentId: "main", payload: { message: "custom" } } },
      { opts: { agent: "main" }, job: { name: "custom", agentId: "main", payload: { message: `prefix ${afterthoughtSpec.command}` } } },
    ];

    for (const { opts, job } of cases) {
      const plan = planFeatureCrons([job], [afterthoughtSpec], opts);
      assert.strictEqual(plan.create.length, 1);
      assert.deepStrictEqual(plan.skip, []);
      assert.deepStrictEqual(plan.update, []);
    }
  });
});

describe("staggerPersonaEvolveSchedule", () => {
  it("is a no-op for agent index 0", () => {
    const base = { kind: "cron", expr: "15 4 * * 0" };
    assert.deepStrictEqual(staggerPersonaEvolveSchedule(base, 0), { kind: "cron", expr: "15 4 * * 0" });
  });

  it("adds agentIndex * 5 minutes deterministically", () => {
    const base = { kind: "cron", expr: "15 4 * * 0" };
    assert.deepStrictEqual(staggerPersonaEvolveSchedule(base, 1), { kind: "cron", expr: "20 4 * * 0" });
    assert.deepStrictEqual(staggerPersonaEvolveSchedule(base, 2), { kind: "cron", expr: "25 4 * * 0" });
    // 9 * 5 = 45 minutes -> 04:15 + 00:45 = 05:00
    assert.deepStrictEqual(staggerPersonaEvolveSchedule(base, 9), { kind: "cron", expr: "0 5 * * 0" });
  });

  it("is deterministic: same inputs always produce the same output", () => {
    const base = { kind: "cron", expr: "15 4 * * 0" };
    const a = staggerPersonaEvolveSchedule(base, 3);
    const b = staggerPersonaEvolveSchedule(base, 3);
    assert.deepStrictEqual(a, b);
  });

  it("leaves non-cron schedules unchanged", () => {
    const every = { kind: "every", everyMs: 1000 };
    assert.deepStrictEqual(staggerPersonaEvolveSchedule(every, 5), every);
  });
});

describe("persona-evolve weekly → daily migration (7.12.38)", () => {
  const personaSpec = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "persona-evolve");
  const agents = [
    { id: "main", isDefault: true },
    { id: "bernhardine", isDefault: false },
    { id: "heisenberg", isDefault: false },
  ];
  function personaJob(id, agentId, expr, extra = {}) {
    return {
      id,
      name: `plur1bus persona-evolve ${agentId}`,
      agentId,
      enabled: true,
      payload: { message: "/plur1bus internal persona-evolve" },
      schedule: { kind: "cron", expr },
      delivery: { mode: "none" },
      ...extra,
    };
  }

  it("migrates exactly the shipped staggered weekly slots to the daily stagger", () => {
    const existing = [
      personaJob("p-main", "main", "15 4 * * 0"),
      personaJob("p-bernhardine", "bernhardine", "20 4 * * 0"),
      personaJob("p-heisenberg", "heisenberg", "25 4 * * 0"),
    ];
    const plan = planFeatureCrons(existing, [personaSpec], { agents });
    assert.deepStrictEqual(plan.create, []);
    assert.deepStrictEqual(plan.update, [
      { id: "p-main", name: "plur1bus persona-evolve main", schedule: { kind: "cron", expr: "15 4 * * *" }, timezone: null },
      { id: "p-bernhardine", name: "plur1bus persona-evolve bernhardine", schedule: { kind: "cron", expr: "20 4 * * *" }, timezone: null },
      { id: "p-heisenberg", name: "plur1bus persona-evolve heisenberg", schedule: { kind: "cron", expr: "25 4 * * *" }, timezone: null },
    ]);
  });

  it("leaves operator schedules alone, keeps an existing timezone, and is idempotent", () => {
    const existing = [
      personaJob("p-main", "main", "15 4 * * *"),
      personaJob("p-bernhardine", "bernhardine", "7 6 * * 2"),
      personaJob("p-heisenberg", "heisenberg", "25 4 * * 0", { schedule: { kind: "cron", expr: "25 4 * * 0", tz: "Europe/Berlin" } }),
    ];
    const plan = planFeatureCrons(existing, [personaSpec], { agents });
    assert.deepStrictEqual(plan.update, [
      { id: "p-heisenberg", name: "plur1bus persona-evolve heisenberg", schedule: { kind: "cron", expr: "25 4 * * *" }, timezone: "Europe/Berlin" },
    ]);
    const migrated = existing.map((job) => {
      const update = plan.update.find((u) => u.id === job.id);
      return update ? { ...job, schedule: { ...job.schedule, ...update.schedule } } : job;
    });
    assert.deepStrictEqual(planFeatureCrons(migrated, [personaSpec], { agents }).update, []);
  });

  it("does not touch a weekly job whose name is not canonical", () => {
    const foreign = { ...personaJob("p-x", "main", "15 4 * * 0"), name: "meine persona" };
    assert.strictEqual(featureCronPlan.planPersonaEvolveScheduleMigration(foreign, { ...personaSpec, agentId: "main", agentIndex: 0 }), null);
  });
});

describe("daily consolidation staggering and migration", () => {
  const consolidationSpec = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "consolidate-daily");
  const agents = [
    { id: "main", isDefault: true },
    { id: "bernhardine", isDefault: false },
    { id: "heisenberg", isDefault: false },
  ];

  function consolidationJob(id, agentId, expr) {
    return {
      id,
      name: `plur1bus consolidate-daily ${agentId}`,
      agentId,
      enabled: true,
      payload: { message: "/plur1bus internal consolidate-daily" },
      schedule: { kind: "cron", expr, tz: "Europe/Berlin" },
      delivery: { mode: "none" },
    };
  }

  it("staggerConsolidationSchedule assigns 04:00, 04:15, and 04:30", () => {
    assert.strictEqual(typeof featureCronPlan.staggerConsolidationSchedule, "function");
    const base = { kind: "cron", expr: "0 4 * * *" };
    assert.deepStrictEqual(featureCronPlan.staggerConsolidationSchedule(base, 0), { kind: "cron", expr: "0 4 * * *" });
    assert.deepStrictEqual(featureCronPlan.staggerConsolidationSchedule(base, 1), { kind: "cron", expr: "15 4 * * *" });
    assert.deepStrictEqual(featureCronPlan.staggerConsolidationSchedule(base, 2), { kind: "cron", expr: "30 4 * * *" });
  });

  it("creates new consolidation jobs with deterministic staggering", () => {
    const plan = planFeatureCrons([], [consolidationSpec], { agents });
    assert.deepStrictEqual(
      plan.create.map((job) => [job.agent, job.schedule.expr, job.timezone]),
      [
        ["main", "0 4 * * *", "Europe/Berlin"],
        ["bernhardine", "15 4 * * *", "Europe/Berlin"],
        ["heisenberg", "30 4 * * *", "Europe/Berlin"],
      ],
    );
  });

  it("migrates only exact previously shipped consolidation schedules", () => {
    const existing = [
      consolidationJob("c-main", "main", "0 3 * * *"),
      consolidationJob("c-bernhardine", "bernhardine", "0 4 * * *"),
      consolidationJob("c-heisenberg", "heisenberg", "0 4 * * *"),
    ];
    const plan = planFeatureCrons(existing, [consolidationSpec], { agents });
    assert.deepStrictEqual(plan.update, [
      { id: "c-main", name: "plur1bus consolidate-daily main", schedule: { kind: "cron", expr: "0 4 * * *" }, timezone: "Europe/Berlin" },
      { id: "c-bernhardine", name: "plur1bus consolidate-daily bernhardine", schedule: { kind: "cron", expr: "15 4 * * *" }, timezone: "Europe/Berlin" },
      { id: "c-heisenberg", name: "plur1bus consolidate-daily heisenberg", schedule: { kind: "cron", expr: "30 4 * * *" }, timezone: "Europe/Berlin" },
    ]);
  });

  it("preserves custom schedules and is idempotent after migration", () => {
    const existing = [
      consolidationJob("c-main", "main", "7 5 * * *"),
      consolidationJob("c-bernhardine", "bernhardine", "15 4 * * *"),
      consolidationJob("c-heisenberg", "heisenberg", "30 4 * * *"),
    ];
    const plan = planFeatureCrons(existing, [consolidationSpec], { agents });
    assert.deepStrictEqual(plan.update, []);
    assert.strictEqual(plan.create.length, 0);
  });

  it("never claims a canonical name with a foreign payload, but claims the exact command under any name", () => {
    const jobs = [
      { ...consolidationJob("name-only", "main", "0 3 * * *"), payload: { message: "/different" } },
      { ...consolidationJob("payload-only", "bernhardine", "0 4 * * *"), name: "operator custom job" },
    ];
    const plan = planFeatureCrons(jobs, [consolidationSpec], { agents: agents.slice(0, 2) });
    // The operator-named bernhardine job runs the shipped command: it IS the
    // consolidation for bernhardine, so no canonical sibling is created and
    // its (shipped-looking) schedule is left alone because the name is not
    // PLUR1BUS's own.
    assert.deepStrictEqual(plan.update, []);
    assert.deepStrictEqual(plan.create.map((job) => job.agent), ["main"]);
    assert.deepStrictEqual(
      plan.skip.map((entry) => [entry.existingJob.id, entry.spec.agentId]),
      [["payload-only", "bernhardine"]],
    );
  });

  it("does not duplicate operator-named consolidations that run the shipped command (live 04.09.2026)", () => {
    const existing = ["main", "bernhardine", "heisenberg"].map((agentId, index) => ({
      ...consolidationJob(`daily-${agentId}`, agentId, ["0 4 * * *", "15 4 * * *", "30 4 * * *"][index]),
      name: `daily-memory-consolidation-${agentId}`,
    }));
    const plan = planFeatureCrons(existing, [consolidationSpec], { agents });
    assert.deepStrictEqual(plan.create, []);
    assert.deepStrictEqual(plan.update, []);
    assert.strictEqual(plan.skip.length, 3);
  });

  it("does not claim a default-agent legacy consolidation name with a custom payload", () => {
    const legacyImpostor = consolidationJob("legacy-impostor", "main", "0 3 * * *");
    legacyImpostor.name = "plur1bus consolidate-daily";
    legacyImpostor.payload.message = "/operator custom";
    const plan = planFeatureCrons([legacyImpostor], [consolidationSpec], { agents: agents.slice(0, 1) });
    assert.strictEqual(plan.create.length, 1);
    assert.deepStrictEqual(plan.update, []);
  });

  it("does not claim the same legacy consolidation impostor in single-agent mode", () => {
    const legacyImpostor = consolidationJob("legacy-single", "main", "0 3 * * *");
    legacyImpostor.name = "plur1bus consolidate-daily";
    legacyImpostor.payload.message = "/operator custom";
    const plan = planFeatureCrons([legacyImpostor], [consolidationSpec], { agent: "main" });
    assert.strictEqual(plan.create.length, 1);
    assert.deepStrictEqual(plan.update, []);
  });

  it("migrates the shipped consolidation timezone even when the expression is current", () => {
    const job = consolidationJob("c-main", "main", "0 4 * * *");
    job.schedule.tz = "UTC";
    const plan = planFeatureCrons([job], [consolidationSpec], { agents: agents.slice(0, 1) });
    assert.deepStrictEqual(plan.update, [{
      id: "c-main",
      name: "plur1bus consolidate-daily main",
      schedule: { kind: "cron", expr: "0 4 * * *" },
      timezone: "Europe/Berlin",
    }]);
  });
});

describe("deriveAgentDelivery", () => {
  it("returns null when the agent has no delivery-capable jobs", () => {
    const jobs = [{ agentId: "bernhardine", name: "x", delivery: { mode: "none" } }];
    assert.strictEqual(deriveAgentDelivery("bernhardine", jobs), null);
  });

  it("returns null for an unknown/absent agent", () => {
    assert.strictEqual(deriveAgentDelivery("nobody", []), null);
    assert.strictEqual(deriveAgentDelivery("", [{ agentId: "main" }]), null);
  });

  it("derives channel+to when all candidate targets agree (no plur1bus-prefixed jobs, accountId included)", () => {
    const jobs = [
      { agentId: "main", name: "disk-space-monitor", delivery: { mode: "announce", channel: "telegram", to: "10000002", accountId: "default" } },
      { agentId: "main", name: "morning-gas-weather-briefing", delivery: { mode: "announce", channel: "telegram", to: "10000002", accountId: "default" } },
    ];
    const result = deriveAgentDelivery("main", jobs);
    assert.deepStrictEqual(result, { channel: "telegram", to: "10000002", accountId: "default" });
  });

  it("fails closed when candidates disagree on accountId despite agreeing on channel+to", () => {
    const jobs = [
      { agentId: "main", name: "plur1bus-morning-review-main", delivery: { mode: "announce", channel: "telegram", to: "10000002" } },
      { agentId: "main", name: "plur1bus-evening-review-main", delivery: { mode: "announce", channel: "telegram", to: "10000002", accountId: "default" } },
    ];
    const result = deriveAgentDelivery("main", jobs);
    assert.strictEqual(result, null);
  });

  it("returns null on conflicting targets among PLUR1BUS jobs", () => {
    const jobs = [
      { agentId: "heisenberg", name: "plur1bus-morning-review-heisenberg", delivery: { mode: "announce", channel: "telegram", to: "10000004" } },
      { agentId: "heisenberg", name: "plur1bus-evening-review-heisenberg", delivery: { mode: "announce", channel: "telegram", to: "9999999" } },
    ];
    assert.strictEqual(deriveAgentDelivery("heisenberg", jobs), null);
  });

  it("returns null on conflicting targets among unrelated jobs", () => {
    const jobs = [
      { agentId: "heisenberg", name: "some-cron", delivery: { mode: "announce", channel: "telegram", to: "10000004" } },
      { agentId: "heisenberg", name: "other-cron", delivery: { mode: "announce", channel: "telegram", to: "9999999" } },
    ];
    assert.strictEqual(deriveAgentDelivery("heisenberg", jobs), null);
  });

  it("requires unanimity across PLUR1BUS and unrelated safe delivery candidates", () => {
    const jobs = [
      { agentId: "bernhardine", name: "Erik BZ Check", delivery: { mode: "announce", channel: "telegram", to: "1111111" } },
      { agentId: "bernhardine", name: "plur1bus-morning-review-bernhardine", delivery: { mode: "announce", channel: "telegram", to: "10000003" } },
    ];
    assert.strictEqual(deriveAgentDelivery("bernhardine", jobs), null);
  });

  it("ignores jobs belonging to other agents", () => {
    const jobs = [{ agentId: "main", name: "plur1bus-x", delivery: { mode: "announce", channel: "telegram", to: "10000002" } }];
    assert.strictEqual(deriveAgentDelivery("bernhardine", jobs), null);
  });

  it("ignores candidates with mode 'none' or missing 'to'", () => {
    const jobs = [
      { agentId: "main", name: "plur1bus-a", delivery: { mode: "none", channel: "telegram", to: "10000002" } },
      { agentId: "main", name: "plur1bus-b", delivery: { mode: "announce", channel: "telegram" } },
    ];
    assert.strictEqual(deriveAgentDelivery("main", jobs), null);
  });

  it("ignores a disabled plur1bus job's stale delivery target, falling back to an enabled candidate", () => {
    const jobs = [
      { agentId: "main", name: "plur1bus-decommissioned-main", enabled: false, delivery: { mode: "announce", channel: "telegram", to: "99999999" } },
      { agentId: "main", name: "disk-space-monitor", enabled: true, delivery: { mode: "announce", channel: "telegram", to: "10000002" } },
    ];
    const result = deriveAgentDelivery("main", jobs);
    assert.deepStrictEqual(result, { channel: "telegram", to: "10000002" });
  });

  it("returns null when the only candidates are disabled jobs (afterthought falls back to created-but-disabled)", () => {
    const jobs = [
      { agentId: "main", name: "plur1bus-decommissioned-main", enabled: false, delivery: { mode: "announce", channel: "telegram", to: "99999999" } },
    ];
    assert.strictEqual(deriveAgentDelivery("main", jobs), null);
  });

  it("treats a missing 'enabled' field as enabled (older cron-list shapes without the field)", () => {
    const jobs = [{ agentId: "main", name: "plur1bus-a", delivery: { mode: "announce", channel: "telegram", to: "10000002" } }];
    const result = deriveAgentDelivery("main", jobs);
    assert.deepStrictEqual(result, { channel: "telegram", to: "10000002" });
  });

  it("rejects unsafe modes, channels, wildcard targets, and placeholders", () => {
    const job = (delivery) => ({ agentId: "main", name: "plur1bus seed", delivery });
    assert.strictEqual(deriveAgentDelivery("main", [job({ mode: "none", channel: "telegram", to: "12345" })]), null);
    assert.strictEqual(deriveAgentDelivery("main", [job({ mode: "ANNOUNCE", channel: "telegram", to: "12345" })]), null);
    assert.strictEqual(deriveAgentDelivery("main", [job({ mode: " announce ", channel: "telegram", to: "12345" })]), null);
    assert.strictEqual(deriveAgentDelivery("main", [job({ mode: "announce", channel: "last", to: "12345" })]), null);
    assert.strictEqual(deriveAgentDelivery("main", [job({ mode: "announce", channel: "telegram", to: "*" })]), null);
    assert.strictEqual(deriveAgentDelivery("main", [job({ mode: "announce", channel: "telegram", to: "${CHAT_ID}" })]), null);
    assert.strictEqual(deriveAgentDelivery("main", [job({ mode: "announce", channel: "slack", to: "C12345" })]), null);
    assert.strictEqual(deriveAgentDelivery("main", [job({ mode: "announce", channel: "slack", to: "***" })]), null);
    assert.strictEqual(deriveAgentDelivery("main", [job({
      mode: "announce",
      channel: "telegram",
      to: "10000002",
      accountId: "***",
    })]), null);
  });
});

describe("selectAgentsForCronSetup", () => {
  it("excludes agents with bindings === 0 (subagents)", () => {
    const agents = [
      { id: "main", workspace: "/ws/main", bindings: 2, isDefault: true },
      { id: "researcher", workspace: "/ws/main", bindings: 0, isDefault: false },
    ];
    const selected = selectAgentsForCronSetup(agents);
    assert.deepStrictEqual(selected, [{ id: "main", isDefault: true }]);
  });

  it("keeps one agent per distinct workspace", () => {
    const agents = [
      { id: "main", workspace: "/ws/main", bindings: 2, isDefault: true },
      { id: "bernhardine", workspace: "/ws/bernhardine", bindings: 1, isDefault: false },
      { id: "heisenberg", workspace: "/ws/heisenberg", bindings: 1, isDefault: false },
    ];
    const selected = selectAgentsForCronSetup(agents);
    assert.strictEqual(selected.length, 3);
    const ids = selected.map((a) => a.id).sort();
    assert.deepStrictEqual(ids, ["bernhardine", "heisenberg", "main"]);
  });

  it("dedupes two bound agents sharing one workspace, preferring isDefault", () => {
    const agents = [
      { id: "main", workspace: "/ws/main", bindings: 2, isDefault: true },
      { id: "main-alt", workspace: "/ws/main", bindings: 3, isDefault: false },
    ];
    const selected = selectAgentsForCronSetup(agents);
    assert.deepStrictEqual(selected, [{ id: "main", isDefault: true }]);
  });

  it("dedupes sharing one workspace without isDefault, preferring most bindings", () => {
    const agents = [
      { id: "bernhardine", workspace: "/ws/bernhardine", bindings: 1, isDefault: false },
      { id: "bernhardine-researcher", workspace: "/ws/bernhardine", bindings: 3, isDefault: false },
    ];
    const selected = selectAgentsForCronSetup(agents);
    assert.deepStrictEqual(selected, [{ id: "bernhardine-researcher", isDefault: false }]);
  });

  it("dedupes sharing one workspace with equal bindings/isDefault, preferring alphabetically-first id", () => {
    const agents = [
      { id: "zeta", workspace: "/ws/x", bindings: 1, isDefault: false },
      { id: "alpha", workspace: "/ws/x", bindings: 1, isDefault: false },
    ];
    const selected = selectAgentsForCronSetup(agents);
    assert.deepStrictEqual(selected, [{ id: "alpha", isDefault: false }]);
  });

  it("orders result with isDefault first, then alphabetical by id", () => {
    const agents = [
      { id: "zeta", workspace: "/ws/zeta", bindings: 1, isDefault: false },
      { id: "alpha", workspace: "/ws/alpha", bindings: 1, isDefault: false },
      { id: "main", workspace: "/ws/main", bindings: 2, isDefault: true },
    ];
    const selected = selectAgentsForCronSetup(agents);
    assert.deepStrictEqual(selected, [
      { id: "main", isDefault: true },
      { id: "alpha", isDefault: false },
      { id: "zeta", isDefault: false },
    ]);
  });

  it("returns an empty array for no agents / non-array input", () => {
    assert.deepStrictEqual(selectAgentsForCronSetup([]), []);
    assert.deepStrictEqual(selectAgentsForCronSetup(null), []);
    assert.deepStrictEqual(selectAgentsForCronSetup(undefined), []);
  });

  it("falls back to the default agent when nobody is bound (CLI-only install)", () => {
    // Ohne diesen Rückfall bekäme eine Installation ohne Kanalbindungen
    // stillschweigend null Feature-Crons.
    const agents = [{ id: "main", workspace: "/ws/main", bindings: 0, isDefault: true }];
    assert.deepStrictEqual(selectAgentsForCronSetup(agents), [{ id: "main", isDefault: true }]);
  });

  it("falls back to the operator-supplied agent id when no agent is flagged default", () => {
    const agents = [
      { id: "hector", workspace: "/ws/hector", bindings: 0, isDefault: false },
      { id: "sidekick", workspace: "/ws/hector", bindings: 0, isDefault: false },
    ];
    const selected = selectAgentsForCronSetup(agents, { defaultAgentId: "hector" });
    assert.deepStrictEqual(selected, [{ id: "hector", isDefault: true }]);
  });

  it("falls back to conventional `main` when neither default flag nor operator id is given", () => {
    const agents = [
      { id: "researcher", workspace: "/ws/main", bindings: 0, isDefault: false },
      { id: "main", workspace: "/ws/main", bindings: 0, isDefault: false },
    ];
    assert.deepStrictEqual(selectAgentsForCronSetup(agents), [{ id: "main", isDefault: true }]);
  });

  it("does NOT fall back to an arbitrary subagent", () => {
    // Kein Agent weist sich als Hauptagent aus: lieber gar keine Crons als
    // Crons auf einem Subagenten.
    const agents = [
      { id: "researcher", workspace: "/ws/a", bindings: 0, isDefault: false },
      { id: "scribe", workspace: "/ws/b", bindings: 0, isDefault: false },
    ];
    assert.deepStrictEqual(selectAgentsForCronSetup(agents), []);
  });

  it("does NOT fall back while at least one agent is bound", () => {
    const agents = [
      { id: "main", workspace: "/ws/main", bindings: 0, isDefault: true },
      { id: "bernhardine", workspace: "/ws/bernhardine", bindings: 1, isDefault: false },
    ];
    // main bleibt draußen (bindings 0) und wird auch nicht nachträglich zum
    // Standard erklärt, weil es gar nicht in der Auswahl steht.
    assert.deepStrictEqual(selectAgentsForCronSetup(agents), [{ id: "bernhardine", isDefault: false }]);
  });
});

describe("planFeatureCrons — multi-agent mode (opts.agents)", () => {
  const twoAgents = [
    { id: "main", isDefault: true },
    { id: "bernhardine", isDefault: false },
  ];

  it("plans 4 jobs (2 specs x 2 agents) when no existing jobs match", () => {
    const plan = planFeatureCrons([], LEGACY_TWO_FEATURE_CRONS, { agents: twoAgents });
    assert.strictEqual(plan.create.length, 4);
    assert.strictEqual(plan.skip.length, 0);
    const names = plan.create.map((j) => j.name).sort();
    assert.deepStrictEqual(names, [
      "plur1bus afterthought bernhardine",
      "plur1bus afterthought main",
      "plur1bus persona-evolve bernhardine",
      "plur1bus persona-evolve main",
    ]);
  });

  it("uses per-agent --agent target and staggers persona-evolve deterministically", () => {
    const plan = planFeatureCrons([], LEGACY_TWO_FEATURE_CRONS, { agents: twoAgents });
    const mainPersona = plan.create.find((j) => j.name === "plur1bus persona-evolve main");
    const bernhardinePersona = plan.create.find((j) => j.name === "plur1bus persona-evolve bernhardine");
    assert.strictEqual(mainPersona.agent, "main");
    assert.strictEqual(bernhardinePersona.agent, "bernhardine");
    // main is index 0 -> base schedule; bernhardine is index 1 -> +5 min.
    assert.strictEqual(mainPersona.schedule.expr, "15 4 * * *");
    assert.strictEqual(bernhardinePersona.schedule.expr, "20 4 * * *");
  });

  it("plans persona-evolve enabled, no delivery flags", () => {
    const plan = planFeatureCrons([], LEGACY_TWO_FEATURE_CRONS, { agents: twoAgents });
    const mainPersona = plan.create.find((j) => j.name === "plur1bus persona-evolve main");
    assert.strictEqual(mainPersona.enabled, true);
    assert.strictEqual(mainPersona.delivery, null);
  });

  it("plans afterthought enabled with derived delivery when the agent's other crons agree", () => {
    const existing = [
      {
        agentId: "main",
        name: "plur1bus-morning-review-main",
        delivery: { mode: "announce", channel: "telegram", to: "10000002", accountId: "telegram-main" },
      },
    ];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents: twoAgents });
    const mainAfterthought = plan.create.find((j) => j.name === "plur1bus afterthought main");
    assert.strictEqual(mainAfterthought.enabled, true);
    assert.deepStrictEqual(mainAfterthought.delivery, {
      channel: "telegram",
      to: "10000002",
      accountId: "telegram-main",
    });
    assert.strictEqual(mainAfterthought.account, "telegram-main");
    assert.strictEqual(mainAfterthought.hint, undefined);

    const bernhardineAfterthought = plan.create.find((j) => j.name === "plur1bus afterthought bernhardine");
    assert.strictEqual(bernhardineAfterthought.enabled, false);
    assert.strictEqual(bernhardineAfterthought.delivery, null);
    assert.ok(typeof bernhardineAfterthought.hint === "string" && bernhardineAfterthought.hint.length > 0);
    assert.match(bernhardineAfterthought.hint, /--account/);
  });

  it("legacy exact-name job satisfies only the default agent's spec", () => {
    const existing = [{ name: "plur1bus persona-evolve", agentId: "main", payload: { message: "/plur1bus internal persona-evolve" } }];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents: twoAgents });

    const mainSkip = plan.skip.find((s) => s.spec.agentId === "main" && s.spec.name.includes("persona-evolve"));
    assert.ok(mainSkip, "main's persona-evolve must be skipped");
    assert.strictEqual(mainSkip.reason, "legacy");

    const bernhardinePersonaCreated = plan.create.find((j) => j.name === "plur1bus persona-evolve bernhardine");
    assert.ok(bernhardinePersonaCreated, "bernhardine still gets its own persona-evolve job");

    // main's afterthought is unaffected by the persona-evolve legacy job.
    const mainAfterthoughtCreated = plan.create.find((j) => j.name === "plur1bus afterthought main");
    assert.ok(mainAfterthoughtCreated);
  });

  it("per-agent idempotency: an existing 'plur1bus afterthought bernhardine' job skips only bernhardine", () => {
    const existing = [{
      name: "plur1bus afterthought bernhardine",
      agentId: "bernhardine",
      payload: { message: "/plur1bus internal afterthought" },
      delivery: { mode: "none" },
      enabled: false,
    }];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents: twoAgents });

    const bernhardineSkip = plan.skip.find((s) => s.spec.name === "plur1bus afterthought bernhardine");
    assert.ok(bernhardineSkip);
    assert.strictEqual(bernhardineSkip.reason, "already-exists");

    const mainAfterthoughtCreated = plan.create.find((j) => j.name === "plur1bus afterthought main");
    assert.ok(mainAfterthoughtCreated, "main's afterthought is still planned");
    assert.strictEqual(plan.create.length, 3, "3 of the 4 jobs remain to create");
  });

  it("no bare-substring false positive: a job merely named 'plur1bus' matches no per-agent spec", () => {
    const existing = [{ name: "plur1bus", payload: { message: "unrelated" } }];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents: twoAgents });
    assert.strictEqual(plan.create.length, 4);
    assert.strictEqual(plan.skip.length, 0);
  });

  it("respects the given agents list as-is (subagent exclusion is the caller's job)", () => {
    const withSubagent = [...twoAgents, { id: "researcher", isDefault: false }];
    const plan = planFeatureCrons([], LEGACY_TWO_FEATURE_CRONS, { agents: withSubagent });
    // planFeatureCrons does not filter by bindings itself -- 3 agents x 2 specs = 6.
    assert.strictEqual(plan.create.length, 6);
  });

  it("only recognizes an existing job owned by the exact target agent", () => {
    const impostors = [
      {
        id: "wrong-agent",
        name: "plur1bus afterthought main",
        agentId: "other",
        payload: { message: "/plur1bus internal afterthought" },
      },
      {
        id: "missing-agent",
        name: "plur1bus persona-evolve main",
        payload: { message: "/plur1bus internal persona-evolve" },
      },
    ];
    const plan = planFeatureCrons(impostors, LEGACY_TWO_FEATURE_CRONS, { agents: [{ id: "main", isDefault: true }] });
    assert.deepStrictEqual(plan.skip, []);
    assert.deepStrictEqual(plan.update, []);
    assert.strictEqual(plan.create.length, 2);
  });

  it("matches only the canonical name or an exact first command line", () => {
    const laterCommand = {
      id: "later",
      name: "plur1bus afterthought main custom",
      agentId: "main",
      payload: { message: "preface\n/plur1bus internal afterthought" },
    };
    const laterPlan = planFeatureCrons([laterCommand], [LEGACY_TWO_FEATURE_CRONS[1]], {
      agents: [{ id: "main", isDefault: true }],
    });
    assert.strictEqual(laterPlan.create.length, 1);
    assert.deepStrictEqual(laterPlan.update, []);

    const exactFirstLine = {
      id: "exact",
      name: "operator custom name",
      agentId: "main",
      enabled: false,
      payload: { message: "/plur1bus internal afterthought\ncustom contract" },
      delivery: { mode: "none" },
    };
    const exactPlan = planFeatureCrons([exactFirstLine], [LEGACY_TWO_FEATURE_CRONS[1]], {
      agents: [{ id: "main", isDefault: true }],
    });
    assert.strictEqual(exactPlan.create.length, 0);
    assert.strictEqual(exactPlan.skip.length, 1);
  });

  it("treats agent ownership, canonical names, and first command lines as case-sensitive", () => {
    const spec = LEGACY_TWO_FEATURE_CRONS[1];
    const impostors = [
      {
        id: "agent-case",
        name: "plur1bus afterthought main",
        agentId: "Main",
        payload: { message: "/plur1bus internal afterthought" },
      },
      {
        id: "name-case",
        name: "PLUR1BUS AFTERTHOUGHT MAIN",
        agentId: "main",
        payload: { message: "operator prompt" },
      },
      {
        id: "command-case",
        name: "operator prompt",
        agentId: "main",
        payload: { message: "/PLUR1BUS INTERNAL AFTERTHOUGHT" },
      },
    ];

    for (const existing of impostors) {
      const plan = planFeatureCrons([existing], [spec], {
        agents: [{ id: "main", isDefault: true }],
      });
      assert.strictEqual(plan.create.length, 1, `${existing.id} must not claim main's job`);
      assert.deepStrictEqual(plan.skip, []);
      assert.deepStrictEqual(plan.update, []);
    }

    assert.strictEqual(deriveAgentDelivery("main", [{
      agentId: "Main",
      name: "case-collision",
      delivery: { mode: "announce", channel: "telegram", to: "10000002" },
    }]), null);
    // A binding is the host's own config: there "Main" is the agent `main`.
    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", {
      bindings: [{
        agentId: "Main",
        match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: "10000002" } },
      }],
      channels: { telegram: { accounts: { default: { enabled: true } } } },
    }), { channel: "telegram", to: "10000002", accountId: "default" });
  });
});

describe("Message-Contract-Migration bestehender Jobs", () => {
  const OLD_AFTERTHOUGHT_CONTRACT =
    "/plur1bus internal afterthought\n\n" +
    "Delivery contract: the job returns JSON. If it has a `text` field, " +
    "send exactly that text as the message, verbatim, with no additional " +
    "commentary. If `skipped` is true, output NOTHING at all.";
  const CURRENT_AFTERTHOUGHT_CONTRACT =
    "/plur1bus internal afterthought\n\n" +
    "Delivery contract: the job returns JSON. If it has a `text` field, " +
    "send exactly that text as the message, verbatim, with no additional " +
    "commentary. If `skipped` is true, reply with exactly NO_REPLY and " +
    "nothing else — do not invent content.";
  const CLASSIFIER_CONTRACT =
    "/plur1bus internal classify-recent\n\n" +
    "Delivery contract: the job returns JSON. If `pushMessages` is a non-empty array, " +
    "send each array entry verbatim as a separate message, with no additional commentary. " +
    "If `pushMessages` is absent or empty, reply with exactly NO_REPLY and nothing else — " +
    "do not invent content.";
  const agents = [{ id: "main", isDefault: true }];

  it("migriert alle bekannten PLUR1BUS-Carrier-Payloads auf den exakten Command", () => {
    assert.deepStrictEqual(
      planMessageMigration({ id: "job-1", name: "afterthought-old", payload: { message: OLD_AFTERTHOUGHT_CONTRACT } }),
      { id: "job-1", name: "afterthought-old", message: "/plur1bus internal afterthought" },
    );
    assert.deepStrictEqual(
      planMessageMigration({ id: "job-2", name: "afterthought-current", payload: { message: CURRENT_AFTERTHOUGHT_CONTRACT } }),
      { id: "job-2", name: "afterthought-current", message: "/plur1bus internal afterthought" },
    );
    assert.deepStrictEqual(
      planMessageMigration({ id: "job-3", name: "classifier-current", payload: { message: CLASSIFIER_CONTRACT } }),
      { id: "job-3", name: "classifier-current", message: "/plur1bus internal classify-recent" },
    );
  });

  it("plant das Exact-Command-Update auch über den vollständigen Cron-Plan", () => {
    const existing = [{
      id: "job-4",
      name: "plur1bus afterthought main",
      agentId: "main",
      payload: { message: CURRENT_AFTERTHOUGHT_CONTRACT },
      delivery: { mode: "announce", channel: "telegram", to: "10000002" },
    }];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents });
    assert.ok(Array.isArray(plan.update), "plan.update existiert");
    assert.strictEqual(plan.update.length, 1);
    assert.strictEqual(plan.update[0].id, "job-4");
    assert.strictEqual(plan.update[0].message, "/plur1bus internal afterthought");
    // Der Job bleibt trotzdem geskippt (kein Duplikat-Create).
    assert.ok(plan.skip.some((s) => s.existingJob?.id === "job-4"));
  });

  it("überschreibt keine Nutzer-Anpassungen rund um einen bekannten Contract", () => {
    const custom = `MEIN PREFIX\n${CURRENT_AFTERTHOUGHT_CONTRACT}\nMEIN SUFFIX`;
    assert.strictEqual(
      planMessageMigration({ id: "job-5", name: "custom", payload: { message: custom } }),
      null,
    );
  });

  it("plant kein Update für Custom-Prompts oder bereits exakte Commands", () => {
    assert.strictEqual(
      planMessageMigration({ id: "job-6", payload: { message: "mein eigener prompt ohne contract" } }),
      null,
    );
    assert.strictEqual(
      planMessageMigration({ id: "job-7", payload: { message: "/plur1bus internal afterthought" } }),
      null,
    );
  });

  it("Jobs ohne id werden nicht zum Update geplant (cron edit braucht die id)", () => {
    assert.strictEqual(
      planMessageMigration({ name: "afterthought", payload: { message: OLD_AFTERTHOUGHT_CONTRACT } }),
      null,
    );
  });
});

describe("deriveDeliveryFromChannelConfig", () => {
  const config = {
    bindings: [
      { agentId: "main", match: { channel: "telegram", accountId: "default" } },
      { agentId: "bernhardine", match: { channel: "telegram", accountId: "bernhardine" } },
    ],
    channels: {
      telegram: {
        accounts: {
          default: { enabled: true, defaultTo: 10000002, allowFrom: ["*"] },
          bernhardine: { enabled: true, defaultTo: "10000003" },
          ambiguous: { enabled: true },
        },
      },
    },
  };

  it("leitet das Ziel aus dem expliziten defaultTo ab (Zahl wird zu String)", () => {
    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", config), {
      channel: "telegram",
      to: "10000002",
      accountId: "default",
    });
    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("bernhardine", config), {
      channel: "telegram",
      to: "10000003",
      accountId: "bernhardine",
    });
  });

  it("gibt null zurück bei fehlendem defaultTo, fehlendem Binding oder fehlender Config", () => {
    const cfg = {
      bindings: [{ agentId: "x", match: { channel: "telegram", accountId: "ambiguous" } }],
      channels: config.channels,
    };
    assert.strictEqual(deriveDeliveryFromChannelConfig("x", cfg), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("unbekannt", config), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", null), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", {}), null);
  });

  it("gibt null zurück, wenn der Agent an mehrere Telegram-Accounts gebunden ist", () => {
    const cfg = {
      bindings: [
        { agentId: "m", match: { channel: "telegram", accountId: "default" } },
        { agentId: "m", match: { channel: "telegram", accountId: "bernhardine" } },
      ],
      channels: config.channels,
    };
    assert.strictEqual(deriveDeliveryFromChannelConfig("m", cfg), null);
  });

  describe("N61-B-1 the agent that gets the unbound messages", () => {
    const hostConfig = ({ telegram = {}, bindings = [{ agentId: "eva", match: { channel: "telegram", accountId: "eva" } }], ...rest } = {}) => ({
      agents: { list: [{ id: "main", default: true }, { id: "eva" }] },
      channels: { telegram: { botToken: "a", defaultTo: "42", accounts: { eva: { botToken: "b", defaultTo: "43" } }, ...telegram } },
      bindings, ...rest,
    });
    const onDefault = (match, agentId = "eva") => [{ agentId, match: { channel: "telegram", accountId: "default", ...match } }];

    it("uses the default account with its defaultTo", () => {
      const main = { channel: "telegram", to: "42", accountId: "default" };
      const eva = { channel: "telegram", to: "43", accountId: "eva" };
      assert.deepEqual(deriveDeliveryFromChannelConfig("main", hostConfig()), main);
      assert.deepEqual(deriveDeliveryFromChannelConfig("eva", hostConfig()), eva);
      assert.equal(criticalTelegramAccount("main", hostConfig(), "42"), "default");
      assert.equal(criticalTelegramAccount("main", hostConfig(), "43"), null);
      const own = { telegram: { defaultTo: "44", defaultAccount: "desk", accounts: { desk: { botToken: "c", defaultTo: "42" }, eva: { botToken: "b" } } } };
      assert.deepEqual(deriveDeliveryFromChannelConfig("main", hostConfig(own)), { ...main, accountId: "desk" });
      const sole = { agents: { list: [{ id: "main" }] }, channels: { telegram: { botToken: "a", defaultTo: "42" } } };
      assert.deepEqual(deriveDeliveryFromChannelConfig("main", sole), main);
      const elsewhere = onDefault({ peer: { kind: "group", id: "-100" } }).concat(onDefault({ peer: { kind: "direct", id: "77" } }));
      assert.deepEqual(deriveDeliveryFromChannelConfig("main", hostConfig({ bindings: elsewhere })), main, "chats that are not the target");

      const plan = planFeatureCrons([], REQUIRED_FEATURE_CRONS, { agents: [{ id: "main", isDefault: true }, { id: "eva" }], channelConfig: hostConfig() });
      for (const feature of ["classify-recent", "afterthought"]) {
        const jobs = plan.create.filter((job) => job.feature === feature).map(({ agent, enabled, delivery }) => ({ agent, enabled, delivery }));
        assert.deepEqual(jobs, [{ agent: "main", enabled: true, delivery: main }, { agent: "eva", enabled: true, delivery: eva }], feature);
      }
    });

    it("never gets a chat that belongs to another agent, is off, open or not private", () => {
      const evaOnly = { accounts: { eva: { botToken: "b", defaultTo: "43" } }, botToken: undefined };
      const cases = {
        "the default account is bound to eva": { bindings: onDefault() },
        "eva's binding leaves the account out": { bindings: onDefault({ accountId: undefined }) },
        "eva is bound to every account": { bindings: onDefault({ accountId: "*" }) },
        "eva answers every direct chat": { bindings: onDefault({ peer: { kind: "direct", id: "*" } }) },
        "eva answers every direct chat of every account": { bindings: onDefault({ accountId: "*", peer: { kind: "dm", id: "*" } }) },
        "eva answers this chat": { bindings: onDefault({ peer: { kind: "direct", id: "42" } }) },
        "eva answers this chat, written with its channel": { bindings: onDefault({ peer: { kind: "direct", id: "telegram:42" } }) },
        "an ACP session answers this chat": { bindings: onDefault({ peer: { kind: "direct", id: "42" } }).map((binding) => ({ ...binding, type: "acp" })) },
        "a peer that cannot be read": { bindings: onDefault({ peer: "42" }) },
        "the only account is eva's": { telegram: evaOnly },
        "defaultAccount is eva's": { telegram: { defaultAccount: "eva" } },
        "defaultAccount is invalid": { telegram: { defaultAccount: "*" } },
        "several accounts and no default": { telegram: { ...evaOnly, accounts: { ...evaOnly.accounts, desk: { botToken: "c", defaultTo: "42" } } } },
        "the default account is off": { telegram: { accounts: { default: { enabled: false, defaultTo: "42" }, eva: { defaultTo: "43" } } } },
        "Telegram is off": { telegram: { enabled: false } },
        "no defaultTo": { telegram: { defaultTo: undefined } },
        "a group": { telegram: { defaultTo: "-100123" } },
        "a public name": { telegram: { defaultTo: "@somebody" } },
        "a topic": { telegram: { defaultTo: "42:topic:7" } },
        "no agent is the default": { agents: { list: [{ id: "main" }, { id: "eva" }] } },
        "main is bound elsewhere": { bindings: [{ agentId: "main", match: { channel: "discord" } }] },
      };
      for (const [name, options] of Object.entries(cases)) {
        const config = hostConfig(options);
        assert.equal(deriveDeliveryFromChannelConfig("main", config), null, name);
        // R-06-0: a job that names chat 42 itself needs only the bot, and the host gives that one to main.
        const mainsBot = ["no defaultTo", "main is bound elsewhere"].includes(name) ? "default" : null;
        assert.equal(criticalTelegramAccount("main", config, "42"), mainsBot, name);
        assert.equal(criticalTelegramAccount("main", config, "43"), null, name);
        const plan = planFeatureCrons([], REQUIRED_FEATURE_CRONS, { agents: [{ id: "main", isDefault: true }, { id: "eva" }], channelConfig: config });
        assert.deepEqual(plan.create.filter((job) => job.needsDelivery && job.agent === "main").map((job) => job.enabled), [false, false], name);
      }
      assert.equal(deriveDeliveryFromChannelConfig("other", hostConfig()), null);
    });

    it("still needs a binding for private reviews", () => {
      assert.equal(deriveDeliveryFromChannelConfig("main", hostConfig(), { directOnly: true }), null);
      assert.equal(telegramReviewOwner("main", hostConfig(), {}), null);
    });
  });

  it("planFeatureCrons nutzt die Config als Fallback, wenn keine Cron-Ableitung möglich ist", () => {
    const agents = [{ id: "main", isDefault: true }];
    const plan = planFeatureCrons([], LEGACY_TWO_FEATURE_CRONS, { agents, channelConfig: config });
    const afterthought = plan.create.find((c) => c.name === "plur1bus afterthought main");
    assert.ok(afterthought);
    assert.strictEqual(afterthought.enabled, true);
    assert.deepStrictEqual(afterthought.delivery, { channel: "telegram", to: "10000002", accountId: "default" });
  });

  it("N53-1-1 compares effective Telegram topics and preserves the first address", () => {
    const delivery = { mode: "announce", channel: "telegram", accountId: "work", to: "42:topic:7" };
    const jobs = (extra) => [{ agentId: "main", delivery }, { agentId: "main", delivery: { ...delivery, ...extra } }];
    for (const extra of [{ threadId: 7 }, { to: "42", threadId: "7" }, { to: "42:direct-topic:7" }]) {
      assert.deepEqual(deriveAgentDelivery("main", jobs(extra)), { channel: "telegram", accountId: "work", to: "42:topic:7" });
    }
    for (const extra of [{ to: "42" }, { to: "42", threadId: 8 }, { to: "43:topic:7" }, { accountId: "other" }]) {
      assert.equal(deriveAgentDelivery("main", jobs(extra)), null);
    }
  });

  it("A3 conflicting or invalid topics block the configured fallback", () => {
    const agents = [{ id: "main", isDefault: true }];
    for (const [to, threadId] of [["42:topic:7", 8], ["42:direct-topic:0", undefined]]) {
      const existing = [{ agentId: "main", delivery: { mode: "announce", channel: "telegram", to, threadId } }];
      const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents, channelConfig: config });
      assert.equal(plan.create.find(c => c.name === "plur1bus afterthought main").enabled, false);
    }
  });

  it("Cron-Ableitung hat Vorrang vor der Config", () => {
    const agents = [{ id: "main", isDefault: true }];
    const existing = [
      {
        agentId: "main",
        name: "plur1bus-morning-review-main",
        delivery: { mode: "announce", channel: "telegram", to: "99999", accountId: "acct" },
      },
    ];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents, channelConfig: config });
    const afterthought = plan.create.find((c) => c.name === "plur1bus afterthought main");
    assert.strictEqual(afterthought.delivery.to, "99999");
  });

  it("uses a concrete group peer instead of redirecting to an allowFrom sender", () => {
    const cfg = {
      bindings: [
        {
          agentId: "main",
          match: {
            channel: "telegram",
            accountId: "default",
            peer: { kind: "group", id: "-100123" },
          },
        },
      ],
      channels: {
        telegram: {
          accounts: {
            default: { enabled: true, allowFrom: [10000002] },
          },
        },
      },
    };

    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", cfg), {
      channel: "telegram",
      to: "-100123",
      accountId: "default",
    });
  });

  it("accepts a bare t.me handle path but rejects sentinels and extra path segments", () => {
    const configWithPeer = (id) => ({
      bindings: [{
        agentId: "main",
        match: {
          channel: "telegram",
          accountId: "default",
          peer: { kind: "group", id },
        },
      }],
      channels: { telegram: { accounts: { default: { enabled: true } } } },
    });
    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", configWithPeer("t.me/validname")), {
      channel: "telegram",
      to: "@validname",
      accountId: "default",
    });
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", configWithPeer("t.me/default")), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", configWithPeer("t.me/validname/extra")), null);
  });

  it("resolves an omitted binding account through defaultAccount and inherited defaultTo", () => {
    const cfg = {
      bindings: [{ agentId: "main", match: { channel: "telegram" } }],
      channels: {
        telegram: {
          defaultAccount: "primary",
          defaultTo: "-100900",
          accounts: { primary: { enabled: true } },
        },
      },
    };

    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", cfg), {
      channel: "telegram",
      to: "-100900",
      accountId: "primary",
    });
  });

  it("does not invent a root default account from routing fields alone", () => {
    const cfg = {
      bindings: [{ agentId: "main", match: { channel: "telegram" } }],
      channels: {
        telegram: {
          enabled: true,
          defaultTo: "10000002",
        },
      },
    };

    assert.strictEqual(deriveDeliveryFromChannelConfig("main", cfg), null);
  });

  it("uses a proven redacted root account even when multiple named accounts exist", () => {
    const cfg = {
      bindings: [{ agentId: "main", match: { channel: "telegram" } }],
      channels: {
        telegram: {
          enabled: true,
          botToken: "***",
          defaultTo: "10000002",
          accounts: {
            alpha: { enabled: true },
            beta: { enabled: true },
          },
        },
      },
    };

    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", cfg), {
      channel: "telegram",
      to: "10000002",
      accountId: "default",
    });
    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", {
      ...cfg,
      channels: {
        telegram: {
          ...cfg.channels.telegram,
          defaultAccount: "default",
        },
      },
    }), {
      channel: "telegram",
      to: "10000002",
      accountId: "default",
    });
  });

  it("allows an explicit default binding only for a proven root account", () => {
    const credentials = [
      { botToken: "***" },
      { botToken: { source: "env", provider: "default", id: "TELEGRAM_BOT_TOKEN" } },
      { botToken: { source: "env", provider: "default", id: "__OPENCLAW_REDACTED__" } },
      { tokenFile: "/run/secrets/telegram-token" },
    ];

    for (const credential of credentials) {
      const cfg = {
        bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }],
        channels: {
          telegram: {
            enabled: true,
            defaultTo: "10000002",
            ...credential,
          },
        },
      };
      assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", cfg), {
        channel: "telegram",
        to: "10000002",
        accountId: "default",
      });
    }
  });

  it("rejects empty, partial, and malformed root SecretRef objects", () => {
    const invalidSecretRefs = [
      {},
      { source: "env" },
      { source: "env", provider: "default", id: "lowercase" },
      { source: "file", provider: "default", id: "relative" },
      { source: "exec", provider: "default", id: "../token" },
      { source: "env", provider: "default", id: "TELEGRAM_BOT_TOKEN", extra: true },
    ];

    for (const botToken of invalidSecretRefs) {
      const cfg = {
        bindings: [{ agentId: "main", match: { channel: "telegram" } }],
        channels: {
          telegram: {
            enabled: true,
            botToken,
            defaultTo: "10000002",
            accounts: {
              alpha: { enabled: true },
              beta: { enabled: true },
            },
          },
        },
      };
      assert.strictEqual(deriveDeliveryFromChannelConfig("main", cfg), null);
    }
  });

  it("requires channel unanimity across every relevant non-ACP binding", () => {
    const mixedChannels = {
      ...config,
      bindings: [
        { agentId: "main", match: { channel: "discord", accountId: "default" } },
        { agentId: "main", match: { channel: "telegram", accountId: "default" } },
      ],
    };
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", mixedChannels), null);
  });

  it("inherits an account only when match.accountId is truly omitted", () => {
    for (const accountId of ["", null, undefined, "   ", "*"]) {
      const cfg = {
        bindings: [{ agentId: "main", match: { channel: "telegram", accountId } }],
        channels: {
          telegram: {
            defaultAccount: "default",
            defaultTo: "10000002",
            accounts: { default: { enabled: true } },
          },
        },
      };
      assert.strictEqual(
        deriveDeliveryFromChannelConfig("main", cfg),
        null,
        `explicit accountId ${String(accountId)} must not inherit`,
      );
    }
  });

  it("rejects invalid explicit default accounts and explicitly missing named accounts", () => {
    const invalidDefaultAccount = {
      bindings: [{ agentId: "main", match: { channel: "telegram" } }],
      channels: {
        telegram: {
          defaultAccount: "*",
          defaultTo: "10000002",
          accounts: { primary: { enabled: true } },
        },
      },
    };
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", invalidDefaultAccount), null);

    const missingNamedAccount = {
      bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "missing" } }],
      channels: { telegram: { defaultTo: "10000002", accounts: {} } },
    };
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", missingNamedAccount), null);
  });

  it("never turns sender allowlists or wildcards into outbound targets", () => {
    const configWith = (account) => ({
      bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }],
      channels: { telegram: { accounts: { default: account } } },
    });

    assert.strictEqual(
      deriveDeliveryFromChannelConfig("main", configWith({ enabled: true, allowFrom: [10000002] })),
      null,
    );
    assert.strictEqual(
      deriveDeliveryFromChannelConfig("main", configWith({ enabled: true, defaultTo: "*" })),
      null,
    );
  });

  it("rejects delivery sentinels exposed only after Telegram target prefixes are stripped", () => {
    const configWithPeer = (id) => ({
      bindings: [{
        agentId: "main",
        match: {
          channel: "telegram",
          accountId: "default",
          peer: { kind: "group", id },
        },
      }],
      channels: { telegram: { accounts: { default: { enabled: true } } } },
    });

    for (const target of ["telegram:*", "tg:last", "group:default", "telegram:group:null"]) {
      assert.strictEqual(
        deriveDeliveryFromChannelConfig("main", configWithPeer(target)),
        null,
        `${target} must remain ineligible after prefix normalization`,
      );
    }
  });

  it("rejects zero Telegram peer identifiers", () => {
    const configWithPeer = (kind, id) => ({
      bindings: [{
        agentId: "main",
        match: { channel: "telegram", accountId: "default", peer: { kind, id } },
      }],
      channels: { telegram: { accounts: { default: { enabled: true } } } },
    });

    assert.strictEqual(deriveDeliveryFromChannelConfig("main", configWithPeer("direct", "0")), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", configWithPeer("group", "-0")), null);
  });

  it("fails closed for conflicting peers, mixed peer kinds, disabled accounts, and placeholders", () => {
    const runtimeConfig = (bindings, telegram) => ({ bindings, channels: { telegram } });
    const binding = (peer, accountId = "default") => ({
      agentId: "main",
      match: { channel: "telegram", accountId, ...(peer ? { peer } : {}) },
    });
    const baseTelegram = { accounts: { default: { enabled: true, defaultTo: "10000002" } } };

    assert.strictEqual(deriveDeliveryFromChannelConfig("main", runtimeConfig([
      binding({ kind: "group", id: "-1001" }),
      binding({ kind: "group", id: "-1002" }),
    ], baseTelegram)), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", runtimeConfig([
      binding({ kind: "direct", id: "10000002" }),
      binding({ kind: "group", id: "-1001" }),
    ], baseTelegram)), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", runtimeConfig([
      binding(null),
    ], { accounts: { default: { enabled: false, defaultTo: "10000002" } } })), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", runtimeConfig([
      binding({ kind: "group", id: "${GROUP_ID}" }),
    ], baseTelegram)), null);
    assert.strictEqual(deriveDeliveryFromChannelConfig("main", runtimeConfig([
      binding({ kind: "group", id: "12345" }),
    ], baseTelegram)), null);
  });

  it("lets an account defaultTo override the inherited root target", () => {
    const cfg = {
      bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "primary" } }],
      channels: {
        telegram: {
          defaultTo: "111111",
          accounts: { primary: { defaultTo: "222222" } },
        },
      },
    };
    assert.deepStrictEqual(deriveDeliveryFromChannelConfig("main", cfg), {
      channel: "telegram",
      to: "222222",
      accountId: "primary",
    });
  });
});

describe("Delivery-Migration bestehender Jobs (announce -> last ohne Ziel)", () => {
  const agents = [{ id: "main", isDefault: true }];

  it("plant --no-deliver für einen persona-evolve-Job mit announce->last ohne to", () => {
    // Alt-Bug: cron add ohne Delivery-Flag defaultet auf announce -> "last";
    // isolierte Cron-Sessions haben kein "last active chat" → fail-closed.
    const existing = [
      {
        id: "job-p1",
        name: "plur1bus persona-evolve main",
        agentId: "main",
        payload: { message: "/plur1bus internal persona-evolve" },
        delivery: { mode: "announce", channel: "last" },
      },
    ];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents });
    const mig = plan.update.find((u) => u.id === "job-p1");
    assert.ok(mig, "delivery migration must be planned");
    assert.strictEqual(mig.noDeliver, true);
    // Kein Duplikat-Create.
    assert.ok(plan.skip.some((s) => s.existingJob?.id === "job-p1"));
  });

  it("removes delivery from non-delivery jobs but leaves a safe delivery job untouched", () => {
    const existing = [
      {
        id: "job-p2",
        name: "plur1bus persona-evolve main",
        agentId: "main",
        payload: { message: "/plur1bus internal persona-evolve" },
        delivery: { mode: "announce", channel: "telegram", to: "10000002" },
      },
      {
        id: "job-a1",
        name: "plur1bus afterthought main",
        agentId: "main",
        payload: { message: "/plur1bus internal afterthought" },
        delivery: { mode: "announce", channel: "telegram", to: "10000002" },
      },
    ];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents });
    assert.deepStrictEqual(plan.update, [{ id: "job-p2", name: "plur1bus persona-evolve main", noDeliver: true }]);
  });

  it("fasst Jobs mit delivery mode none nicht an (bereits korrekt)", () => {
    const existing = [
      {
        id: "job-p3",
        name: "plur1bus persona-evolve main",
        agentId: "main",
        payload: { message: "/plur1bus internal persona-evolve" },
        delivery: { mode: "none" },
      },
    ];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents });
    assert.strictEqual(plan.update.length, 0);
  });

  it("removes every non-none delivery object from non-delivery jobs, including a missing mode", () => {
    const existing = [{
      id: "job-p-missing-mode",
      name: "plur1bus persona-evolve main",
      agentId: "main",
      payload: { message: "/plur1bus internal persona-evolve" },
      delivery: { channel: "telegram", to: "10000002" },
    }];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents });
    assert.deepStrictEqual(plan.update, [{
      id: "job-p-missing-mode",
      name: "plur1bus persona-evolve main",
      noDeliver: true,
    }]);
  });

  it("disables an owned delivery job whose target is the unsafe last-chat fallback", () => {
    const existing = [
      {
        id: "job-a2",
        name: "plur1bus afterthought main",
        agentId: "main",
        payload: { message: "/plur1bus internal afterthought" },
        delivery: { mode: "announce", channel: "last" },
      },
    ];
    const plan = planFeatureCrons(existing, LEGACY_TWO_FEATURE_CRONS, { agents });
    assert.deepStrictEqual(plan.update, [{
      id: "job-a2",
      name: "plur1bus afterthought main",
      noDeliver: true,
      disable: true,
    }]);
  });

  it("leaves a duplicate with custom instructions for manual review even if its delivery is unsafe", () => {
    const existing = [
      {
        id: "job-safe",
        name: "plur1bus afterthought main",
        agentId: "main",
        enabled: true,
        payload: { message: "/plur1bus internal afterthought" },
        delivery: { mode: "announce", channel: "telegram", to: "10000002" },
      },
      {
        id: "job-unsafe-duplicate",
        name: "operator afterthought duplicate",
        agentId: "main",
        enabled: true,
        payload: { message: "/plur1bus internal afterthought\ncustom contract" },
        delivery: { mode: "announce", channel: "last" },
      },
    ];
    const plan = planFeatureCrons(existing, [LEGACY_TWO_FEATURE_CRONS[1]], { agents });
    assert.strictEqual(plan.create.length, 0);
    assert.deepStrictEqual(plan.update, []);
    assert.equal(plan.skip[1].reason, "feature_manual_check");

    const legacyExisting = existing.map((job, index) => ({
      ...job,
      name: index === 0 ? "plur1bus afterthought" : job.name,
    }));
    const legacyPlan = planFeatureCrons(legacyExisting, [LEGACY_TWO_FEATURE_CRONS[1]], { agent: "main" });
    assert.deepStrictEqual(legacyPlan.update, []);
    assert.equal(legacyPlan.skip[1].reason, "feature_manual_check");
  });
});

describe("installer defects found live on 04.09.2026", () => {
  const gcSpec = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "gc-run");
  const remSpec = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "rem-dream");
  const afterthoughtSpec = REQUIRED_FEATURE_CRONS.find((spec) => spec.feature === "afterthought");
  const agents = [
    { id: "main", isDefault: true },
    { id: "bernhardine", isDefault: false },
    { id: "heisenberg", isDefault: false },
  ];

  it("treats a singleton owned by any agent as present and keeps the owner's identity", () => {
    const existing = [{
      id: "gc-main",
      name: "plur1bus gc-run",
      agentId: "main",
      enabled: true,
      payload: { message: "/plur1bus internal gc-run" },
      schedule: { kind: "cron", expr: "45 4 * * *", tz: "Europe/Berlin" },
    }];
    // bernhardine sorts first when nobody is default: the collector must not
    // be created a second time for her.
    const plan = planFeatureCrons(existing, [gcSpec], {
      agents: [{ id: "bernhardine", isDefault: false }, { id: "heisenberg", isDefault: false }, { id: "main", isDefault: false }],
    });
    assert.deepStrictEqual(plan.create, []);
    assert.strictEqual(plan.skip.length, 1);
    assert.strictEqual(plan.skip[0].spec.agentId, "main", "payload migrations must keep --agent main");
    assert.strictEqual(plan.skip[0].existingJob.id, "gc-main");
  });

  it("re-enables an owned non-delivery job that is entirely disabled", () => {
    const existing = [{
      id: "rem-legacy",
      name: "plur1bus rem-dream",
      agentId: "main",
      enabled: false,
      payload: { message: "/plur1bus internal rem-dream" },
      schedule: { kind: "cron", expr: "15 1 * * *", tz: "Europe/Berlin" },
    }];
    const plan = planFeatureCrons(existing, [remSpec], { agents: agents.slice(0, 1) });
    assert.deepStrictEqual(plan.create, []);
    assert.deepStrictEqual(plan.update, [{ id: "rem-legacy", name: "plur1bus rem-dream", enable: true, reason: "disabled-owned" }]);
  });

  it("prefers the canonical per-agent job when several disabled owned jobs exist", () => {
    const existing = [
      { id: "rem-legacy", name: "plur1bus rem-dream", agentId: "main", enabled: false, payload: { message: "/plur1bus internal rem-dream" } },
      { id: "rem-main", name: "plur1bus rem-dream main", agentId: "main", enabled: false, payload: { message: "/plur1bus internal rem-dream" } },
    ];
    const plan = planFeatureCrons(existing, [remSpec], { agents: agents.slice(0, 1) });
    assert.deepStrictEqual(plan.update.map((update) => update.id), ["rem-main"]);
  });

  it("leaves disabled owned jobs alone when an enabled sibling exists or delivery is required", () => {
    const remJobs = [
      { id: "rem-legacy", name: "plur1bus rem-dream", agentId: "main", enabled: false, payload: { message: "/plur1bus internal rem-dream" } },
      { id: "rem-main", name: "plur1bus rem-dream main", agentId: "main", enabled: true, payload: { message: "/plur1bus internal rem-dream" } },
    ];
    assert.deepStrictEqual(planFeatureCrons(remJobs, [remSpec], { agents: agents.slice(0, 1) }).update, []);

    const deliveryJob = [{
      id: "after-main",
      name: "plur1bus afterthought main",
      agentId: "main",
      enabled: false,
      payload: { message: "/plur1bus internal afterthought" },
      schedule: { kind: "every", everyMs: 3 * 60 * 60 * 1000 },
      delivery: { mode: "announce", channel: "telegram", to: "12345" },
    }];
    const plan = planFeatureCrons(deliveryJob, [afterthoughtSpec], { agents: agents.slice(0, 1) });
    assert.ok(!plan.update.some((update) => update.enable), "delivery jobs stay with the safety-recovery contract");
  });

  it("falls back to `main` as the default agent when the host flags none", () => {
    const listed = [
      { id: "heisenberg", workspace: "/w/h", bindings: 1, isDefault: false },
      { id: "main", workspace: "/w/m", bindings: 4, isDefault: false },
      { id: "bernhardine", workspace: "/w/b", bindings: 1, isDefault: false },
    ];
    assert.deepStrictEqual(selectAgentsForCronSetup(listed), [
      { id: "main", isDefault: true },
      { id: "bernhardine", isDefault: false },
      { id: "heisenberg", isDefault: false },
    ]);
    assert.deepStrictEqual(
      selectAgentsForCronSetup(listed, { defaultAgentId: "heisenberg" }).map((a) => a.id),
      ["heisenberg", "bernhardine", "main"],
    );
    // An explicit host default always wins over the fallback.
    listed[2].isDefault = true;
    assert.strictEqual(selectAgentsForCronSetup(listed, { defaultAgentId: "main" })[0].id, "bernhardine");
  });
});

it("explicit Telegram bindings work independently without a global default bot", () => {
  const config = {
    bindings: ["alpha", "beta"].map(accountId => ({ agentId: accountId, match: { channel: "telegram", accountId } })),
    channels: { telegram: { accounts: { alpha: { defaultTo: "41" }, beta: { defaultTo: "42" } } } },
  };
  assert.deepEqual(deriveDeliveryFromChannelConfig("alpha", config, { directOnly: true }),
    { channel: "telegram", accountId: "alpha", to: "41" });
  assert.equal(deriveDeliveryFromChannelConfig("beta", config)?.to, "42");
  delete config.bindings[1].match.accountId;
  assert.equal(deriveDeliveryFromChannelConfig("beta", config), null);
});

it("V1-9 normalizes the account constraint without interpreting bot names as delivery targets", () => {
  for (const account of ["Work", "auto", "last"]) {
    const channelConfig = {
      bindings: [{ agentId: "main", match: { channel: "telegram", accountId: account } }],
      channels: { telegram: { accounts: { [account]: { defaultTo: "42" } } } },
    };
    const plan = planFeatureCrons([], REQUIRED_FEATURE_CRONS.filter(s => s.needsDelivery), {
      agents: [{ id: "main" }], account, channelConfig,
    });
    assert.equal(plan.create.length, 2);
    for (const job of plan.create) {
      assert.equal(job.enabled, true);
      assert.equal(job.account, account.toLowerCase());
    }
  }
});

it("N21-1-1 validates Telegram threadId strictly in normalizeDelivery / deriveAgentDelivery", () => {
  const validJobs = [
    {
      id: "j1",
      agentId: "main",
      enabled: true,
      delivery: { mode: "announce", channel: "telegram", to: "55500111", threadId: 7, accountId: "default" },
    },
  ];
  assert.deepEqual(deriveAgentDelivery("main", validJobs), {
    channel: "telegram",
    to: "55500111",
    accountId: "default",
    threadId: "7",
  });

  for (const badThread of [0, -1, 1.5, "0", "-7", "07", "abc", "7 8", true, {}]) {
    const derived = deriveAgentDelivery("main", [{
      id: "j-bad",
      agentId: "main",
      enabled: true,
      delivery: { mode: "announce", channel: "telegram", to: "55500111", threadId: badThread, accountId: "default" },
    }]);
    assert.equal(derived, null, `invalid Telegram threadId ${JSON.stringify(badThread)} must be rejected`);
  }
});

it("N34-1-1/4 migrate and recover both shipped names from scoped plans", () => {
  for (const [feature, old] of [["classify-recent"], ["afterthought"], ["persona-evolve", "15 4 * * 0"], ["consolidate-daily", "0 3 * * *"]]) {
    const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === feature);
    for (const suffix of ["", " main", " main main"]) {
      const originalName = spec.name + suffix;
      const job = {
        agentId: "main", id: feature, enabled: Boolean(old),
        name: originalName + (old ? "" : featureCronPlan.CRON_SAFETY_DISABLED_SUFFIX),
        payload: { message: spec.command },
        schedule: old ? { kind: "cron", expr: old } : spec.schedule,
        delivery: old ? { mode: "none" } : { mode: "announce", channel: "telegram", to: "123", accountId: "default" },
      };
      for (const options of [{ agent: "main" }, { agents: [{ id: "main", isDefault: true }] }]) {
        const plan = planFeatureCrons([job], [spec], options);
        assert.equal(plan.create.length, 0, originalName);
        const updates = old ? plan.update : planSafetyDisabledCronRecoveries(plan.skip);
        assert.equal(updates.length, suffix === " main main" ? 0 : 1, originalName);
        if (!updates.length) continue;
        if (old) assert.equal(updates[0].schedule.expr, spec.schedule.expr);
        else assert.deepEqual(updates[0], { id: feature, name: originalName, rename: originalName, enable: true });
      }
    }
  }
});

it("N45-1-2 only infer a Critical text bot from a matching recipient", () => {
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "classify-recent");
  const delivery = { mode: "announce", channel: "telegram", to: "123" };
  const existing = { id: "other", name: "other", enabled: true, agentId: "main", delivery };
  const options = { agents: [{ id: "main", isDefault: true }], channelConfig: {
    bindings: [{ agentId: "main", match: { channel: "telegram" } }],
    channels: { telegram: { botToken: "test", defaultTo: "123" } },
  } };
  const planned = planFeatureCrons([existing], [spec], options).create[0];
  assert.equal(planned.enabled, true);
  assert.equal(planned.delivery.accountId, "default");
  options.channelConfig.channels.telegram.defaultTo = "456";
  assert.equal(planFeatureCrons([existing], [spec], options).create[0].enabled, false);
  const old = { ...existing, name: spec.name + " main", payload: { message: spec.command } };
  const pending = planFeatureCrons([old], [spec], options);
  assert.equal(pending.skip[0].missingAccount, true);
  assert.ok(!pending.update.some(change => change.noDeliver));
  const disabled = { ...old, enabled: false, name: old.name + featureCronPlan.CRON_SAFETY_DISABLED_SUFFIX };
  assert.deepEqual(planSafetyDisabledCronRecoveries(planFeatureCrons([disabled], [spec], options).skip), []);
});

it("N45-1-3 keep configured Discord text destinations during setup and recovery", () => {
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === "classify-recent");
  const job = { agentId: "main", id: "job", name: spec.name + " main", payload: { message: spec.command },
    delivery: { mode: "announce", channel: "discord", to: "user:7", accountId: "second" } };
  const options = { agents: [{ id: "main", isDefault: true }] };
  assert.equal(featureCronPlan.missingFeatureDelivery(job, spec), false);
  assert.ok(!planFeatureCrons([job], [spec], options).update.some(change => change.noDeliver || change.disable));
  const disabled = { ...job, enabled: false, name: job.name + featureCronPlan.CRON_SAFETY_DISABLED_SUFFIX };
  assert.equal(planSafetyDisabledCronRecoveries(planFeatureCrons([disabled], [spec], options).skip)[0].enable, true);
});

for (const feature of ["afterthought", "classify-recent"]) it("N46-1-2/3 preserve Discord delivery for " + feature, () => {
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === feature);
  const options = { agents: [{ id: "main", isDefault: true }] };
  for (const accountId of ["auto", "last", "second"]) {
    const job = { agentId: "main", id: "job", name: spec.name + " main", payload: { message: spec.command },
      delivery: { mode: "announce", channel: "discord", to: "user:7", accountId } };
    assert.equal(featureCronPlan.missingFeatureDelivery(job, spec), false);
    assert.ok(!planFeatureCrons([job], [spec], options).update.some(change => change.noDeliver || change.disable));
    const disabled = { ...job, enabled: false, name: job.name + featureCronPlan.CRON_SAFETY_DISABLED_SUFFIX };
    assert.equal(planSafetyDisabledCronRecoveries(planFeatureCrons([disabled], [spec], options).skip)[0].enable, true);
    if (feature === "classify-recent") {
      assert.equal(featureCronPlan.findFeatureCronDelivery([job], "main", feature, { criticalText: true })?.accountId, accountId);
    }
    for (const invalid of [{ to: "last" }, { accountId: "__OPENCLAW_REDACTED__" }]) {
      assert.ok(featureCronPlan.missingFeatureDelivery({ delivery: { ...job.delivery, ...invalid } }, spec));
    }
  }
});

it("N47-1-3 new critical and afterthought jobs reuse only a matching private Discord route", () => {
  const specs = REQUIRED_FEATURE_CRONS.filter(item => ["classify-recent", "afterthought"].includes(item.feature));
  const delivery = { mode: "announce", channel: "discord", to: "user:7", accountId: "second" };
  const existing = { agentId: "main", enabled: true, delivery };
  const match = { channel: "discord", accountId: "second", peer: { kind: "direct", id: "7" } };
  const create = (jobs, binding = match) => planFeatureCrons(jobs, specs, {
    agents: [{ id: "main", isDefault: true }], channelConfig: {
      bindings: [{ agentId: "main", match: binding }], channels: { discord: { accounts: { second: {} } } },
    },
  }).create;
  assert.equal(create([existing]).length, 2);
  for (const job of create([existing])) {
    assert.equal(job.enabled, true);
    assert.deepEqual(job.delivery, { channel: "discord", to: "user:7", accountId: "second" });
  }
  for (const change of [{ to: "channel:7" }, { to: "user:8" }, { accountId: "third" }, { threadId: 7 }]) {
    const other = { ...existing, delivery: { ...delivery, ...change } };
    for (const jobs of [[other], [existing, other]]) assert.ok(create(jobs).every(job => !job.enabled));
  }
  assert.ok(create([existing], { ...match, peer: { kind: "group", id: "7" } }).every(job => !job.enabled));
  assert.ok(create([{ ...existing, enabled: false }]).every(job => !job.enabled));
});

for (const to of ["user:7", "<@7>", "<@!7>"]) it("N48-1-1 N48-1-2 default Discord binding for " + to, () => {
  const specs = REQUIRED_FEATURE_CRONS.filter(item => ["classify-recent", "afterthought"].includes(item.feature));
  const create = (accounts, target = to, accountId) => planFeatureCrons([
    { agentId: "main", enabled: true, delivery: { mode: "announce", channel: "discord", to: target, accountId: "default" } },
  ], specs, {
    agents: [{ id: "main", isDefault: true }], channelConfig: {
      bindings: [{ agentId: "main", match: { channel: "discord", accountId, peer: { kind: "direct", id: "7" } } }],
      channels: { discord: { accounts } },
    },
  }).create;
  for (const binding of [undefined, "default"]) {
    const jobs = create({ default: {} }, to, binding);
    assert.equal(jobs.length, 2);
    for (const job of jobs) {
      assert.equal(job.enabled, true);
      assert.deepEqual(job.delivery, { channel: "discord", to: "user:7", accountId: "default" });
    }
  }
  for (const accounts of [{ default: {}, other: {} }, { default: { enabled: false } }, { other: {} }]) {
    assert.ok(create(accounts).every(job => !job.enabled));
  }
  for (const target of ["<@!x>", "<#7>", "<@&7>", "<@7> extra"]) assert.ok(create({}, target).every(job => !job.enabled));
  assert.ok(create({}, to, "*").every(job => !job.enabled));
});

it("N49-1-1 compare explicit private Discord destinations by recipient", () => {
  const feature = "classify-recent";
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === feature);
  const job = (to, accountId = "second") => ({ agentId: "main", id: to, name: spec.name + " main", payload: { message: spec.command },
    delivery: { mode: "announce", channel: "discord", to, accountId } });
  const route = other => featureCronPlan.findFeatureCronDelivery([job("user:7"), other], "main", feature, { criticalText: true });
  for (const to of ["discord:user:7", "discord:7", "@7", "<@7>", "<@!7>"]) assert.equal(route(job(to))?.to, "user:7");
  for (const to of ["user:8", "channel:7", "7"]) assert.equal(route(job(to)), null);
  assert.equal(route(job("@7", "other")), null);
});

it("N50-1-4 an explicit direct binding agrees with the same private default", () => {
  const match = { channel: "telegram", accountId: "default" };
  const config = { channels: { telegram: { accounts: { default: { defaultTo: "42" } } } },
    bindings: [{ agentId: "main", match }, { agentId: "main", match: { ...match, peer: { kind: "direct", id: "42" } } }] };
  assert.deepEqual(featureCronPlan.telegramReviewOwner("main", config), { ...match, to: "42" });
  config.bindings[1].match.peer.id = "43";
  assert.equal(featureCronPlan.telegramReviewOwner("main", config), null);
});

for (const mode of ["N51-1-1", "N51-1-2", "N51-1-3"]) it(mode + " resolve equivalent Telegram routes before provisioning", () => {
  const match = { channel: "telegram", accountId: "work" };
  const bindings = [{ agentId: "main", match }];
  const account = mode === "N51-1-2" ? {} : { defaultTo: "42" };
  const channelConfig = { bindings, channels: { telegram: { accounts: { work: account } } } };
  const job = extra => ({ agentId: "main", delivery: { mode: "announce", channel: "telegram", to: "42", ...extra } });
  const jobs = [];
  if (mode === "N51-1-1") bindings.push({ agentId: "main", match: { ...match, peer: { kind: "direct", id: "42" } } });
  else jobs.push(job({}));
  if (mode === "N51-1-2") jobs.push(job({ accountId: "work" }));
  const run = () => planFeatureCrons(jobs, LEGACY_TWO_FEATURE_CRONS, {
    agents: [{ id: "main", isDefault: true }], channelConfig, account: mode === "N51-1-3" ? "work" : undefined,
  }).create.find(c => c.name === "plur1bus afterthought main");
  assert.deepEqual(run().delivery, { ...match, to: "42" });
  assert.equal(run().enabled, true);
  if (mode === "N51-1-1") bindings[1].match.peer.id = "43";
  else if (mode === "N51-1-2") jobs[1].delivery.threadId = "10";
  else account.defaultTo = "43";
  assert.equal(run().enabled, false);
});

for (const mode of ["N52-1-1", "N52-1-4"]) it(mode + " conflicting live destinations prevent new deliveries", () => {
  const specs = REQUIRED_FEATURE_CRONS.filter(item => ["classify-recent", "afterthought"].includes(item.feature));
  const telegram = { channel: "telegram", accountId: "work" };
  const discord = { channel: "discord", accountId: "default" };
  const bindings = [{ agentId: "main", match: telegram }];
  const account = mode === "N52-1-1" ? { defaultTo: "42" } : {};
  if (mode === "N52-1-4") bindings.push({ agentId: "main", match: { ...discord, peer: { kind: "direct", id: "7" } } });
  const channelConfig = { bindings, channels: { telegram: { accounts: { work: account } }, discord: { accounts: { default: {} } } } };
  const existing = (target, to) => ({ agentId: "main", delivery: { mode: "announce", ...target, to } });
  const second = mode === "N52-1-1" ? existing(telegram, "43") : existing(discord, "user:7");
  const create = () => planFeatureCrons([existing(telegram, "42"), second], specs, {
    agents: [{ id: "main", isDefault: true }], channelConfig,
  }).create;
  assert.equal(create().length, 2);
  assert.ok(create().every(job => !job.enabled && job.hint));
  second.enabled = false;
  assert.ok(create().every(job => job.enabled && job.delivery.to === "42"));
});

it("N52-1-2 compare the effective account on direct Discord text jobs", () => {
  const feature = "classify-recent";
  const spec = REQUIRED_FEATURE_CRONS.find(item => item.feature === feature);
  const job = extra => ({ agentId: "main", name: spec.name + " main", payload: { message: spec.command },
    delivery: { mode: "announce", channel: "discord", to: "user:7", ...extra } });
  const config = { channels: { discord: { accounts: { default: {} } } },
    bindings: [{ agentId: "main", match: { channel: "discord", peer: { kind: "direct", id: "7" } } }] };
  const route = extra => featureCronPlan.findFeatureCronDelivery([job({ accountId: "default" }), job(extra)],
    "main", feature, { criticalText: true, config });
  assert.equal(route({})?.accountId, "default");
  for (const extra of [{ threadId: 7 }, { to: "user:8" }, { accountId: "other" }]) assert.equal(route(extra), null);
  config.channels.discord.accounts.default.enabled = false;
  assert.equal(route({}), null);
  config.channels.discord.accounts = { first: {}, second: {} };
  assert.equal(route({}), null);
});
