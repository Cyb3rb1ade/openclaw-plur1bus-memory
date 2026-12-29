// Obsidian-Reviews als native Command-Crons (7.18.11).
//
// Bis 7.18.10 entstanden morning-review/evening-review als agentTurn mit
// "/plur1bus obsidian …-review" im Prompt. Das Modell kann Plugin-Kommandos
// nicht ausfuehren; es improvisierte jeden Abend ein eigenes "Review"
// (date, df, ls), der Cron meldete trotzdem ok. Die Texte waren zudem fest
// deutsch und das Datum UTC ohne Wochentag.
import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import {
  OBSIDIAN_REVIEW_FEATURES,
  buildNativeFeatureCommandArgv,
  commandFromNativeFeaturePayload,
  featureCronCommand,
} from "../lib/setup/feature-cron-native.js";
import { findFeatureCronDelivery, planObsidianReviewCronMigrations } from "../lib/setup/feature-cron-plan.js";
import {
  createFeatureCronGatewayHandler,
  executeFeatureCronCli,
  reviewCronSessionKey,
  validateFeatureCronRequest,
} from "../lib/setup/feature-cron-plugin-runtime.js";
import {
  eveningReviewSummary,
  handleObsidianBridgeCommand,
  reviewBundleSummary,
} from "../lib/obsidian-control-room.js";
import {
  buildWorkspaceReviewCronJobs,
  printMorningReviewCronCommand,
} from "../adapter/openclaw/obsidian-review-cron-commands.js";
import { runSetupFeatureCrons } from "../scripts/setup-feature-crons.mjs";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function responseCapture() {
  const calls = [];
  return { calls, respond: (...args) => calls.push(args) };
}

function nativeJob(agentId, feature, delivery = { mode: "announce", channel: "telegram", to: "10000001" }) {
  return {
    id: `job-${agentId}-${feature}`,
    agentId,
    enabled: true,
    payload: { kind: "command", argv: buildNativeFeatureCommandArgv({ agentId, feature, command: featureCronCommand(feature) }) },
    delivery,
  };
}

function agentTurnJob(overrides = {}) {
  return {
    id: "ed554412",
    name: "PLUR1BUS Evening Deep Review - Main",
    agentId: "main",
    enabled: true,
    payload: { kind: "agentTurn", message: "/plur1bus obsidian evening-review" },
    delivery: { mode: "announce", channel: "telegram", to: "10000001" },
    ...overrides,
  };
}

describe("native review feature crons", () => {
  it("maps review features to their obsidian command and back", () => {
    assert.deepStrictEqual([...OBSIDIAN_REVIEW_FEATURES], ["morning-review", "evening-review"]);
    assert.equal(featureCronCommand("evening-review"), "/plur1bus obsidian evening-review");
    assert.equal(featureCronCommand("gc-run"), "/plur1bus internal gc-run");
    const argv = buildNativeFeatureCommandArgv({ agentId: "main", feature: "evening-review", command: "/plur1bus obsidian evening-review" });
    assert.deepStrictEqual(argv.slice(-4), ["--agent", "main", "--feature", "evening-review"]);
    assert.equal(commandFromNativeFeaturePayload({ kind: "command", argv }, "main"), "/plur1bus obsidian evening-review");
    assert.throws(() => buildNativeFeatureCommandArgv({ agentId: "main", feature: "evening-review", command: "/plur1bus internal evening-review" }));
    assert.deepStrictEqual(validateFeatureCronRequest({ agentId: "main", feature: "morning-review" }), { agentId: "main", feature: "morning-review" });
  });

  it("binds the review to the direct chat of the job's delivery target", () => {
    const config = { bindings: [{ agentId: "bernhardine", match: { channel: "telegram", accountId: "bernhardine" } }] };
    assert.equal(reviewCronSessionKey("main", { channel: "telegram", to: "10000001" }, config), "agent:main:telegram:default:direct:10000001");
    assert.equal(reviewCronSessionKey("bernhardine", { channel: "telegram", to: "10000002" }, config), "agent:bernhardine:telegram:bernhardine:direct:10000002");
    assert.equal(reviewCronSessionKey("main", { channel: "telegram", to: "1", accountId: "ops" }, config), "agent:main:telegram:ops:direct:1");
    assert.equal(reviewCronSessionKey("main", null, config), null);
    assert.equal(reviewCronSessionKey("main", { channel: "telegram", to: "-10012345" }, config), null);
    assert.equal(reviewCronSessionKey("main", { channel: "telegram", to: "1:topic:2" }, config), null);
  });

  it("runs the review through the operator path in the name of that chat", async () => {
    const seen = [], messages = [];
    const capture = responseCapture();
    const handler = createFeatureCronGatewayHandler({
      runFeatureCommand: async () => { throw new Error("internal path must not run reviews"); },
      sendReview: message => messages.push(message),
      runOperatorCommand: async (request) => { seen.push(request); return { text: "🌙 Evening review", reviewRun: { ok: true } }; },
      config: { bindings: [{ agentId: "main", match: { channel: "telegram" } }],
        channels: { telegram: { accounts: { default: { defaultTo: "10000001" } } } } },
      morning: { session: () => ({ getSessionEntry: () => undefined }) },
    });
    const context = { cron: { list: async () => [nativeJob("main", "evening-review")] } };
    await handler({ params: { agentId: "main", feature: "evening-review" }, respond: capture.respond, context });
    assert.deepStrictEqual(seen, [{
      agentId: "main",
      sessionKey: "agent:main:telegram:default:direct:10000001",
      command: "/plur1bus obsidian evening-review",
      gatewayClientScopes: [],
      scheduledReview: true,
    }]);
    assert.deepEqual(messages, [{ accountId: "default", to: "10000001", text: "🌙 Evening review" }]);
    assert.deepStrictEqual(capture.calls, [[true, { reply: { text: "NO_REPLY", reviewRun: { ok: true } } }]]);
  });

  it("fails loudly instead of improvising when the review has no direct chat target", async () => {
    const capture = responseCapture();
    const handler = createFeatureCronGatewayHandler({
      runFeatureCommand: async () => ({ text: "x" }),
      runOperatorCommand: async () => ({ text: "x" }),
      config: {},
    });
    const context = { cron: { list: async () => [nativeJob("main", "morning-review", null)] } };
    await handler({ params: { agentId: "main", feature: "morning-review" }, respond: capture.respond, context });
    assert.equal(capture.calls[0][0], false);
    assert.match(capture.calls[0][2].message, /direct chat delivery target/);
  });
});

describe("agentTurn review migration", () => {
  it("migrates only generated review templates with a direct target", () => {
    const [migration] = planObsidianReviewCronMigrations([agentTurnJob()]);
    assert.equal(migration.id, "ed554412");
    assert.deepStrictEqual(migration.commandArgv.slice(-4), ["--agent", "main", "--feature", "evening-review"]);
    const bare = planObsidianReviewCronMigrations([agentTurnJob({ name: "PLUR1BUS Morning Review", payload: { kind: "agentTurn", message: "/plur1bus obsidian morning-review" } })]);
    assert.deepStrictEqual(bare[0].commandArgv.slice(-2), ["--feature", "morning-review"]);
  });

  it("leaves everything else untouched", () => {
    const jobs = [
      agentTurnJob({ delivery: { mode: "none" } }),
      agentTurnJob({ delivery: { mode: "announce", channel: "telegram", to: "last" } }),
      agentTurnJob({ agentId: "" }),
      agentTurnJob({ payload: { kind: "agentTurn", message: "/plur1bus obsidian morning-review und /plur1bus obsidian evening-review" } }),
      agentTurnJob({ payload: { kind: "agentTurn", message: "/plur1bus obsidian evening-reviewer" } }),
      agentTurnJob({ payload: { kind: "agentTurn", message: "Erstelle den Gas-Status" } }),
      nativeJob("main", "evening-review"),
    ];
    assert.deepStrictEqual(planObsidianReviewCronMigrations(jobs), []);
  });

  it("the bootstrap edits existing review jobs of the planned agents to the native runner", async () => {
    const calls = [];
    const jobs = [
      agentTurnJob(),
      agentTurnJob({ id: "custom", payload: { kind: "agentTurn", message: "Führe /plur1bus obsidian evening-review aus." } }),
      agentTurnJob({ id: "foreign", name: "plur1bus-evening-review-other", agentId: "other" }),
    ];
    await runSetupFeatureCrons({
      argv: ["--json", "--agent", "main"],
      stdout: { write: () => true },
      probeNativeCronCommandDispatchImpl: () => ({ ready: true, status: "native-command" }),
      openclawImpl: (args) => {
        calls.push(args);
        if (args.join(" ") === "gateway call config.get --json") {
          return {
            ok: true,
            stdout: JSON.stringify({ valid: true, sourceConfig: { plugins: { entries: { "memory-lancedb-namespaced": { config: {} } } } }, runtimeConfig: {} }),
            stderr: "",
            status: 0,
          };
        }
        if (args.join(" ") === "cron list --json --all") return { ok: true, stdout: JSON.stringify({ jobs }), stderr: "", status: 0 };
        return { ok: true, stdout: "{}", stderr: "", status: 0 };
      },
    });
    const edits = calls.filter((args) => args[0] === "cron" && args[1] === "edit");
    const reviewEdits = edits.filter((args) => ["ed554412", "foreign", "custom"].includes(args[2]));
    assert.equal(reviewEdits.length, 1);
    assert.equal(reviewEdits[0][2], "ed554412");
    const argv = JSON.parse(reviewEdits[0][reviewEdits[0].indexOf("--command-argv") + 1]);
    assert.deepStrictEqual(argv.slice(-4), ["--agent", "main", "--feature", "evening-review"]);
    assert.equal(reviewEdits[0].includes("--message"), false);
  });

  it("finds the delivery of the migrated job for the runtime", () => {
    const [migration] = planObsidianReviewCronMigrations([agentTurnJob()]);
    const migrated = { ...agentTurnJob(), payload: { kind: "command", argv: migration.commandArgv } };
    assert.deepStrictEqual(findFeatureCronDelivery([migrated], "main", "evening-review"), { channel: "telegram", to: "10000001" });
  });

  it("finds a native review job whose runner path uses Windows separators", () => {
    const migrated = {
      ...agentTurnJob(),
      payload: {
        kind: "command",
        argv: [
          "C:\\Program Files\\nodejs\\node.exe",
          "C:\\Users\\ops\\.openclaw\\extensions\\memory-lancedb-namespaced\\scripts\\run-feature-cron.mjs",
          "--agent",
          "main",
          "--feature",
          "evening-review",
        ],
      },
    };
    assert.deepStrictEqual(findFeatureCronDelivery([migrated], "main", "evening-review"), { channel: "telegram", to: "10000001" });
  });

  it("generates native cron commands for new installations", () => {
    const plan = buildWorkspaceReviewCronJobs({}, {
      workspaces: [{ workspaceId: "main", agentId: "main", label: "Main" }],
      channel: "telegram",
      to: "10000001",
    });
    assert.equal(plan.jobs.length, 2);
    for (const job of plan.jobs) {
      assert.match(job.command, /--command-argv /);
      assert.match(job.command, /--feature\\",\\"(morning|evening)-review/);
      assert.doesNotMatch(job.command, /--message/);
    }
    assert.match(printMorningReviewCronCommand({}, { agentId: "heisenberg", channel: "telegram", to: "42" }), /\\"--agent\\",\\"heisenberg\\",\\"--feature\\",\\"morning-review\\"/);
  });
});

describe("review summaries are localized", () => {
  const evening = {
    createdAt: "2026-10-03T16:00:00.000Z",
    pendingItems: 1,
    status: { maintenance: { label: "ok", count: 860 }, duplicates: { label: "warning", count: 14 } },
    blockedOrWarningItems: [{ severity: "warning", code: "generated_link_review" }],
  };

  it("renders German with weekday and local time by default", () => {
    const text = eveningReviewSummary(evening, { timeZone: "Europe/Berlin" });
    assert.match(text, /^🌙 Abend-Review — Samstag, 3\. Oktober 2026 um 18:00/);
    assert.match(text, /✅ Systemprüfung \(860\)/);
    assert.match(text, /⚠️ Duplikate \(14\)/);
    assert.match(text, /Dashboard-Link zu prüfen/);
    assert.match(text, /📋 1 Vorschlag wartet/);
  });

  it("renders English, falls back to English for unknown languages", () => {
    const text = eveningReviewSummary(evening, { lang: "en", timeZone: "Europe/Berlin" });
    assert.match(text, /^🌙 Evening review — Saturday, October 3, 2026/);
    assert.match(text, /Evening review complete · No memories applied/);
    assert.match(text, /✅ System check \(860\)/);
    assert.match(text, /📋 1 proposal waiting/);
    assert.doesNotMatch(text, /Bitte|Vorschlag|Abend/);
    const fr = eveningReviewSummary({ ...evening, pendingItems: 0 }, { lang: "fr-FR", timeZone: "Europe/Paris" });
    assert.match(fr, /Evening review — samedi 3 octobre 2026/);
    assert.match(fr, /No proposals pending/);
    assert.doesNotThrow(() => eveningReviewSummary(evening, { lang: "en", timeZone: "Not/AZone" }));
  });

  it("localizes the morning ReviewBundle summary", () => {
    const result = { status: "skipped_cooldown", createdAt: "2026-10-03T07:00:00.000Z", cooldownRemainingMs: 90_000, latestBundleId: "b1" };
    assert.match(reviewBundleSummary(result, "PLUR1BUS Morning Review", { lang: "en" }), /🌅 Morning review — .*\nShort pause: next bundle possible in 1m 30s\.\nExisting bundle/);
    assert.match(reviewBundleSummary(result, "PLUR1BUS Morning Review"), /🌅 Morgen-Review — .*\nKurze Pause/);
  });

  it("the command handler answers in the context language", async () => {
    const vault = makeTempDir("plur1bus-review-i18n-");
    mkdirSync(join(vault, "plur1bus"), { recursive: true });
    const identity = "workspace:v1:main";
    const result = await handleObsidianBridgeCommand(["evening-review"], {
      config: { vaultPath: vault, reviewRoot: "plur1bus", mode: "apply", allowWrite: true },
      baseDbPath: vault,
      memoryCtx: { agentId: "main", workspaceIdentity: identity, workspaceId: identity, userId: "owner", conversationPrincipal: "c", chatId: "owner", chatKind: "private" },
      commandCtx: { agentId: "main", userId: "owner", senderId: "owner", chatId: "owner", chatType: "private", chatKind: "private", lang: "en" },
      pluginConfig: { baseDbPath: vault, security: { allowedUserIds: ["owner"] }, language: "de" },
      vaultConfirmed: true,
      records: [],
      items: [],
    });
    assert.match(result.text, /Evening review/);
    assert.doesNotMatch(result.text, /Abend-Review/);
  });
});

function telegramReview(feature = "morning-review") {
  const agentId = "main", sent = [], requests = [], warnings = [];
  const config = {
    bindings: [{ agentId, match: { channel: "telegram" } }],
    channels: { telegram: { accounts: { work: { defaultTo: "42" } } } },
  };
  const pluginConfig = { obsidianBridge: {}, recall: { contextWeighting: { owners: { main: ["telegram:42"] } } } };
  const job = nativeJob(agentId, feature, { mode: "announce", channel: "telegram", to: "42" });
  const session = {};
  const deps = {
    config, pluginConfig, logger: { warn: line => warnings.push(line) },
    morning: { session: () => ({ getSessionEntry: () => session.entry }) },
    runFeatureCommand: assert.fail,
    runOperatorCommand(request) {
      requests.push(request);
      return { text: "private summary", reviewRun: { ok: true } };
    },
    sendReview: m => sent.push(m),
  };
  async function run(...others) {
    const capture = responseCapture();
    await createFeatureCronGatewayHandler(deps)({ params: { agentId, feature }, respond: capture.respond,
      context: { cron: { list: ({ includeDisabled }) => [job, ...others].filter(j => includeDisabled || j.enabled !== false) } } });
    return capture.calls[0];
  }
  return { job, config, pluginConfig, deps, session, sent, requests, warnings, run };
}

for (const feature of ["morning-review", "evening-review"]) {
  it(feature + " uses the sole named Telegram account for command and fallback", async () => {
    const f = telegramReview(feature);
    await f.run();
    assert.equal(f.requests[0].sessionKey, "agent:main:telegram:work:direct:42");
    assert.deepEqual(f.sent, [{ accountId: "work", to: "42", text: "private summary" }]);
  });

  it(feature + " withholds cards and fallback from a different owner or bot", async () => {
    for (const change of ["peer", "owner", "account", "unbound"]) {
      const f = telegramReview(feature);
      if (change === "peer") f.job.delivery.to = "7";
      if (change === "owner") f.pluginConfig.recall.contextWeighting.owners.main = ["telegram:7"];
      if (change === "account") f.job.delivery.accountId = "other";
      if (change === "unbound") f.config.bindings.length = 0;
      await f.run();
      assert.equal(f.sent.length, 0, change);
      if (feature === "morning-review") assert.equal(f.requests[0].skipMorningCard, true);
      assert.ok(f.warnings.length);
      assert.doesNotMatch(f.warnings.join(" "), /private summary/);
    }
  });

  it(feature + " honors the Telegram session account before the binding and an explicit job before both", async () => {
    const f = telegramReview(feature);
    f.config.channels.telegram.accounts.other = {};
    f.config.bindings[0].match.accountId = "work";
    f.session.entry = { delivery: { kind: "external", context: { channel: "telegram", accountId: "other", to: "77" } } };
    await f.run();
    assert.equal(f.sent.length, 0);
    assert.ok(f.warnings.length);
    f.job.delivery.accountId = "work";
    await f.run();
    assert.equal(f.sent.length, 1);
    delete f.job.delivery.accountId;
    f.session.entry.delivery.context.channel = "discord";
    await f.run();
    assert.equal(f.sent.length, 2);
  });

  it(feature + " applies silent to existing and newly generated crons while retaining a proved execution target", async () => {
    const f = telegramReview(feature);
    f.pluginConfig.obsidianBridge[feature === "morning-review" ? "morningReview" : "eveningReview"] = { delivery: "silent" };
    for (const mode of ["announce", "none"]) {
      f.job.delivery.mode = mode;
      assert.equal((await f.run())[0], true);
      assert.equal(f.sent.length, 0);
      const request = f.requests.pop();
      assert.equal(request.sessionKey, "agent:main:telegram:work:direct:42");
      if (feature === "morning-review") assert.equal(request.skipMorningCard, true);
    }
    f.job.delivery.to = "7";
    await f.run();
    assert.equal(f.requests.length, 0);
  });
}

it("checks actual native review argv even with changed or missing job metadata", async () => {
  for (const agentId of ["other", undefined]) {
    const f = telegramReview();
    f.job.delivery.accountId = "work";
    await f.run({ ...f.job, agentId, delivery: { ...f.job.delivery, to: "7" } });
    assert.equal(f.sent.length, 0);
    assert.ok(f.requests.every(r => r.skipMorningCard));
    assert.ok(f.warnings.length);
  }
});

it("single and workspace cron generators require concrete targets and explicitly disable silent delivery", async () => {
  const cfg = { morningReview: { delivery: "silent" } };
  const opts = { channel: "telegram", to: "42", workspaces: [{ workspaceId: "main", agentId: "main" }] };
  for (const command of [printMorningReviewCronCommand(cfg, opts), ...buildWorkspaceReviewCronJobs(cfg, opts).jobs.map(j => j.command)]) {
    assert.match(command, /--channel "telegram"/);
    assert.match(command, /--to "42"/);
    assert.match(command, /--no-deliver/);
    assert.doesNotMatch(command, /--announce/);
  }
  assert.throws(() => printMorningReviewCronCommand(cfg), /--channel/);
  const result = await handleObsidianBridgeCommand(["cron", "print-morning-review", "--channel", "telegram", "--to", "42"], {
    config: cfg, printMorningReviewCronCommand, commandCtx: { agentId: "main" },
  });
  assert.match(JSON.parse(result.text).command, /--to "42"/);
});

it("cron generation explains unsupported channel, review and button combinations", () => {
  for (const [channel, to] of [["discord", "user:42"], ["webchat", "device42"]]) {
    const options = { channel, to, workspaces: [{ workspaceId: "main", agentId: "main" }] };
    const plan = buildWorkspaceReviewCronJobs({}, options);
    assert.deepEqual(plan.jobs.map(j => j.type), ["morning"]);
    assert.match(plan.skipped[0].reason, /Telegram/);
    const off = buildWorkspaceReviewCronJobs({ review: { morningButtons: false } }, options);
    assert.equal(off.jobs.length, 0);
    assert.equal(off.skipped.length, 2);
  }
});

it("identifies unsuitable legacy targets without scheduling their replacement", () => {
  for (const delivery of [{ to: "-42" }, { to: "42:topic:5" }, { to: "42:5" }, { to: "group:42" },
    { to: "@someone" }, { to: "42", threadId: 5 }]) {
    const skipped = [];
    const job = agentTurnJob({ delivery: { channel: "telegram", mode: "announce", ...delivery } });
    assert.deepEqual(planObsidianReviewCronMigrations([job], { skipped }), []);
    assert.deepEqual(skipped, [{ id: job.id, reason: "review_target_unsupported" }]);
  }
});

it("reports failed light maintenance through the runner while still delivering the approved summary", async () => {
  const f = telegramReview();
  f.deps.runOperatorCommand = () => ({ text: "private maintenance warning", reviewRun: { ok: false, code: "maintenance_failed" } });
  const [ok, { reply }] = await f.run();
  assert.equal(ok, true);
  assert.deepEqual(f.sent, [{ to: "42", accountId: "work", text: "private maintenance warning" }]);
  assert.deepEqual(reply, { text: "NO_REPLY", reviewRun: { ok: false, code: "maintenance_failed" } });
  f.job.delivery.to = "7";
  await f.run();
  assert.equal(f.sent.length, 1);
});

it("reports user jobs by ID without replacing instructions or inferring ownership from a command alone", () => {
  for (const job of [agentTurnJob({ name: "My reminder" }),
    agentTurnJob({ payload: { kind: "agentTurn", message: "Erinnere mich daran, /plur1bus obsidian morning-review auszuführen." } }),
    agentTurnJob({ payload: { kind: "agentTurn", message: "/plur1bus obsidian evening-review\nCustom instruction" } })]) {
    const skipped = [];
    assert.deepEqual(planObsidianReviewCronMigrations([job], { skipped }), []);
    assert.deepEqual(skipped, [{ id: job.id, reason: "review_manual_check" }]);
  }
});

it("both generators require an explicit Discord DM target", () => {
  const options = { channel: "discord", to: "42", workspaces: [{ agentId: "main" }], includeEvening: false };
  assert.throws(() => printMorningReviewCronCommand({}, options), /user:/);
  const plan = buildWorkspaceReviewCronJobs({}, options);
  assert.equal(plan.jobs.length, 0);
  assert.match(plan.skipped[0].reason, /user:/);
  assert.match(printMorningReviewCronCommand({}, { ...options, to: "user:42" }), /user:42/);
});

it("effective evening delivery inherits silent unless explicitly set", async () => {
  for (const delivery of [undefined, "announce"]) {
    const f = telegramReview("evening-review");
    f.deps.pluginConfig = resolveEffectiveConfig({ obsidianBridge: {
      morningReview: { delivery: "silent" }, eveningReview: delivery ? { delivery } : {},
    } });
    await f.run();
    assert.equal(f.sent.length, Number(Boolean(delivery)));
    const plan = buildWorkspaceReviewCronJobs(f.deps.pluginConfig.obsidianBridge, {
      channel: "telegram", to: "42", workspaces: [{ agentId: "main" }], includeMorning: false,
    });
    assert.equal(plan.jobs[0].delivery, delivery ?? "silent");
  }
});

for (const feature of ["morning-review", "evening-review"]) {
  it(feature + " selects the implicit Telegram bot before a named bot, unless bound", async t => {
    const old = process.env.TELEGRAM_BOT_TOKEN;
    t.after(() => {
      if (old === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = old;
    });
    delete process.env.TELEGRAM_BOT_TOKEN;
    for (const root of [{ botToken: "test" }, { tokenFile: "/unused" }, {}]) {
      if (!Object.keys(root).length) process.env.TELEGRAM_BOT_TOKEN = "test";
      const f = telegramReview(feature);
      delete f.pluginConfig.recall;
      Object.assign(f.config.channels.telegram, root, { defaultTo: "77" });
      await f.run();
      assert.equal(f.sent.length, 0);
      f.job.delivery.to = "77";
      await f.run();
      assert.equal(f.sent[0].accountId, "default");
      assert.match(f.requests.at(-1).sessionKey, /:default:direct:77/);
      f.config.bindings[0].match.accountId = "Work";
      f.job.delivery.to = "42";
      await f.run();
      assert.equal(f.sent[1].accountId, "work");
    }
  });

  it(feature + " normalizes Telegram account names and rejects collisions", async () => {
    for (const [key, id] of [["Work", "work"], ["Work Bot", "work-bot"], ["Last", "last"], ["Auto", "auto"]]) {
      const f = telegramReview(feature);
      f.config.channels.telegram.accounts = { [key]: { defaultTo: "42" } };
      f.config.bindings[0].match.accountId = id;
      f.job.delivery.accountId = key;
      await f.run();
      assert.equal(f.sent[0].accountId, id);
      assert.equal(f.requests[0].sessionKey, "agent:main:telegram:" + id + ":direct:42");
      f.config.channels.telegram.accounts[id] = { defaultTo: "42" };
      await f.run();
      assert.equal(f.sent.length, 1);
    }
  });

  it(feature + " checks the compound DM thread parent before main", async () => {
    const f = telegramReview(feature);
    const parent = "agent:main:telegram:work:direct:42";
    f.job.sessionKey = parent + ":thread:42:64934";
    const reads = [];
    f.deps.morning.session = () => ({ getSessionEntry({ sessionKey }) {
      reads.push(sessionKey);
      if (sessionKey === f.job.sessionKey) return;
      return { delivery: { kind: "external", context: { channel: "telegram", to: "42",
        accountId: sessionKey === parent ? "work" : "other" } } };
    } });
    await f.run();
    assert.deepEqual(reads, [f.job.sessionKey, parent]);
    assert.equal(f.sent.length, 1);
  });

  it(feature + " includes CLI jobs in the agent and destination agreement", async () => {
    for (const agentId of ["main", "other", undefined]) {
      const f = telegramReview(feature);
      const [ok] = await f.run({ agentId, payload: { kind: "command", argv: ["openclaw", "plur1bus-feature-cron", "--agent", "main", "--feature", feature] },
        delivery: agentId === "main" ? null : f.job.delivery });
      assert.equal(ok, false);
      assert.equal(f.sent.length, 0);
      assert.equal(f.requests.length, 0);
    }
  });
}

it("the default agent's unique bot binding takes precedence over the channel default", async () => {
  const f = telegramReview();
  f.config.agents = { list: [{ id: "admin", default: true }, { id: "main" }] };
  f.config.channels.telegram.botToken = "test";
  f.config.channels.telegram.defaultTo = "77";
  f.config.bindings.push({ agentId: "admin", match: { channel: "telegram", accountId: "WORK" } });
  await f.run();
  assert.equal(f.sent[0].accountId, "work");
});

it("V1-12/N15-1-6 never reads a truncated parent for an account named thread, including with :topic:", async () => {
  const f = telegramReview();
  f.job.sessionKey = "agent:main:telegram:thread:direct:42";
  const reads = [];
  f.deps.morning.session = () => ({ getSessionEntry({ sessionKey }) { reads.push(sessionKey); } });
  await f.run();
  assert.deepEqual(reads, [f.job.sessionKey, "agent:main:main"]);

  reads.length = 0;
  f.job.sessionKey = "agent:main:telegram:thread:direct:42:topic:7";
  await f.run();
  assert.deepEqual(reads, [f.job.sessionKey, "agent:main:telegram:thread:direct:42", "agent:main:main"]);
});

for (const feature of ["morning-review", "evening-review"]) {
  it("V1-4/N15-1-2 " + feature + " includes forced runs and blocks operator execution on silent forced siblings", async () => {
    const f = telegramReview(feature);
    const sibling = { ...f.job, enabled: false, id: "forced", delivery: { mode: "none" }, state: {} };
    await f.run(sibling);
    assert.equal(f.sent.length, 1);
    assert.equal(f.requests.length, 1);
    sibling.state.runningAtMs = Date.now();
    const [vetoOk] = await f.run(sibling);
    assert.equal(vetoOk, false);
    assert.equal(f.sent.length, 1);
    assert.equal(f.requests.length, 1);
    f.job.enabled = false;
    await f.run();
    assert.equal(f.sent.length, 1);
    f.job.state = { runningAtMs: Date.now() };
    await f.run();
    assert.equal(f.sent.length, 2);
  });

  it("V1-5/N15-1-2 " + feature + " includes simple shell commands and vetoes execution on ambiguous shell invocations", async () => {
    const f = telegramReview(feature);
    const shell = command => ({ ...f.job, id: "shell", delivery: null, payload: { kind: "command", argv: ["sh", "-lc", command] } });
    const cli = "openclaw plur1bus-feature-cron --agent main --feature " + feature;
    for (const command of [cli, cli.replace(" main ", " 'main' "), "exec " + cli, cli + " && echo done"]) {
      const [ok] = await f.run(shell(command));
      assert.equal(ok, false);
      assert.equal(f.sent.length, 0);
      assert.equal(f.requests.length, 0);
    }
    await f.run(shell(cli.replace("main", "other")));
    assert.equal(f.sent.length, 1);
    f.job.payload = shell(cli).payload;
    await f.run();
    assert.equal(f.sent.length, 2);
  });

  it("V1-8 " + feature + " follows plugin delivery only for marked silent jobs with the original identity", async () => {
    const f = telegramReview(feature);
    const cfg = { morningReview: { delivery: "silent" } };
    const plan = buildWorkspaceReviewCronJobs(cfg, { channel: "telegram", to: "42", workspaces: [{ agentId: "main" }] });
    const command = plan.jobs.find(job => job.feature === feature).command;
    f.job.description = command.match(/--description "([^"]+)"/)[1];
    f.job.delivery.mode = "none";
    f.job.payload = {
      ...f.job.payload,
      argv: ["/opt/node22/bin/node", "/srv/state/tmp/plugin-captures/old/scripts/run-feature-cron.mjs", "--agent", "main", "--feature", feature],
      outputMaxBytes: 65536,
      toolsAllow: ["*"],
      toolsAllowIsDefault: true,
    };
    f.pluginConfig.obsidianBridge = cfg;
    await f.run();
    assert.equal(f.sent.length, 0);
    cfg[feature === "evening-review" ? "eveningReview" : "morningReview"] = { delivery: "announce" };
    await f.run();
    assert.equal(f.sent.length, 1);
    assert.equal(f.job.delivery.mode, "none");
    f.job.description += "-changed";
    await f.run();
    assert.equal(f.sent.length, 1);
    delete f.job.description;
    await f.run();
    assert.equal(f.requests.length, 4);
    assert.equal(f.sent.length, 1);
    if (feature === "morning-review") assert.equal(f.requests.at(-1).skipMorningCard, true);
  });
}

it("V5-4 only completed evening checks can send a failure summary to the confirmed Telegram owner", async () => {
  const f = telegramReview("evening-review");
  const reviewRun = { ok: false, code: "evening_write_failed" };
  f.deps.runOperatorCommand = () => ({ text: "private backlog", reviewRun });
  const [ok, { reply }] = await f.run();
  assert.equal(ok, true);
  assert.deepEqual(reply, { text: "NO_REPLY", reviewRun });
  const output = [];
  await assert.rejects(executeFeatureCronCli({ feature: "evening-review", agentId: "main",
    callGateway: () => ({ reply }), write: chunk => output.push(chunk) }), { code: reviewRun.code });
  assert.deepEqual(output, ["NO_REPLY\n"]);
  assert.deepEqual(f.sent, [{ to: "42", accountId: "work", text: "private backlog" }]);
  f.pluginConfig.obsidianBridge.eveningReview = { delivery: "silent" };
  await f.run();
  f.pluginConfig.obsidianBridge.eveningReview.delivery = "announce";
  f.deps.runOperatorCommand = () => ({ text: "technical failure", reviewRun: { ok: false, code: "review_failed" } });
  await f.run();
  f.deps.runOperatorCommand = () => ({ text: "private backlog", reviewRun });
  f.job.delivery.to = "7";
  await f.run();
  assert.equal(f.sent.length, 1);
});

it("N20-1-3 rejects Telegram @handles, group:<positiveId>, and delivery.threadId in reviewCronSessionKey and review crons", async () => {
  const cfg = { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "work", peer: { kind: "direct", id: "42" } } }] };
  assert.equal(reviewCronSessionKey("main", { channel: "telegram", to: "@public_channel", accountId: "work" }, cfg), null);
  assert.equal(reviewCronSessionKey("main", { channel: "telegram", to: "0", accountId: "work" }, cfg), null);
  assert.equal(reviewCronSessionKey("main", { channel: "telegram", to: "42", threadId: "7", accountId: "work" }, cfg), null);
  assert.equal(reviewCronSessionKey("main", { channel: "telegram", to: "42", threadId: 7, accountId: "work" }, cfg), null);

  for (const badDelivery of [
    { mode: "announce", channel: "telegram", to: "@public_channel", accountId: "work" },
    { mode: "announce", channel: "telegram", to: "telegram:group:42", accountId: "work" },
    { mode: "announce", channel: "telegram", to: "42", threadId: "7", accountId: "work" },
    { mode: "announce", channel: "telegram", to: "42", threadId: 7, accountId: "work" },
  ]) {
    for (const feature of ["morning-review", "evening-review"]) {
      const f = telegramReview(feature);
      f.job.delivery = badDelivery;
      const [ok, payload, err] = await f.run();
      assert.equal(ok, false, `${feature} ${JSON.stringify(badDelivery)}`);
      assert.equal(payload, undefined);
      assert.equal(err?.code, "plur1bus_feature_cron_error");
      assert.match(err?.message || "", /needs a direct chat delivery target/);
      assert.equal(f.requests.length, 0, `${feature} must not execute operator command`);
      assert.equal(f.sent.length, 0, `${feature} must not send private delivery`);
    }
  }
});

it("N29-1-1 refreshes only stale generated review runner paths", () => {
  for (const feature of ["morning-review", "evening-review"]) {
    const job = nativeJob("main", feature, { mode: "none" });
    job.name = feature === "morning-review" ? "PLUR1BUS Morning Review" : agentTurnJob().name;
    const commandArgv = job.payload.argv.slice();
    assert.deepEqual(planObsidianReviewCronMigrations([job]), []);
    job.payload.argv.splice(0, 2, "/old/node", "/old/scripts/run-feature-cron.mjs");
    assert.deepEqual(planObsidianReviewCronMigrations([job]), [{
      id: job.id, name: job.name, commandArgv, preserveLimits: true, timeoutSeconds: undefined, outputMaxBytes: undefined,
    }]);
    assert.deepEqual(planObsidianReviewCronMigrations([{ ...job, name: "custom" }, { ...job, agentId: "other" }]), []);
    job.payload.argv.push("custom");
    assert.deepEqual(planObsidianReviewCronMigrations([job]), []);
  }
});

function reviewOnlyConfig() {
  const off = { enabled: false };
  return {
    personaVoice: off, afterthought: off, dailyConsolidation: off, criticalPush: off, merging: off, skillMiner: off,
    semanticLens: off, gc: off, neo: off, emotion: { t3: off }, recall: { supersession: { mode: "off" } },
    obsidianBridge: { enabled: true, graphLinks: { semanticDiscovery: off } },
  };
}

for (const implicit of [true, false]) it("N47-1-2 N29-1-1/N30-1-2: review-only setup refreshes paths without changing job limits, implicit=" + implicit, async () => {
  const config = reviewOnlyConfig();
  if (implicit) delete config.obsidianBridge.enabled;
  const jobs = ["morning-review", "evening-review"].map((feature, i) => {
    const job = nativeJob("main", feature);
    job.name = i ? agentTurnJob().name : "PLUR1BUS Morning Review";
    job.payload.argv.splice(0, 2, "/old/node", "/old/scripts/run-feature-cron.mjs");
    Object.assign(job.payload, { timeoutSeconds: i ? 1200 : 900, outputMaxBytes: 77777 });
    return job;
  });
  const calls = [];
  await runSetupFeatureCrons({
    argv: ["--json", "--agent", "main"], stdout: { write: () => true },
    probeNativeCronCommandDispatchImpl: () => ({ ready: true, status: "native-command" }),
    openclawImpl: args => {
      calls.push(args);
      const data = args[0] === "gateway" ? { valid: true, sourceConfig: {
        plugins: { entries: { "memory-lancedb-namespaced": { config } } },
      }, runtimeConfig: {} } : { jobs };
      return { ok: true, stdout: JSON.stringify(data), status: 0 };
    },
  });
  const edits = calls.filter(args => args[1] === "edit");
  assert.equal(edits.length, 2);
  assert.ok(!calls.some(args => args[1] === "add"));
  for (const job of jobs) {
    const args = edits.find(args => args[2] === job.id);
    assert.equal(args[args.indexOf("--timeout-seconds") + 1], String(job.payload.timeoutSeconds));
    assert.equal(args[args.indexOf("--output-max-bytes") + 1], "77777");
    assert.ok(!args.join(" ").includes("/old/"));
  }
});

for (const [failure, reason] of [
  ["list", "cron-list-failed"], ["json", "cron-list-parse-failed"], ["agents", "agent-discovery-failed"],
  ["shape", "cron-list-parse-failed"], ["unsupported", "cron-list-parse-failed"],
]) it("N31-1-2/O-29: keep review-only inspection pending on " + failure, async () => {
  const config = reviewOnlyConfig();
  let output = "";
  const changes = [];
  await runSetupFeatureCrons({
    argv: ["--json"], stdout: { write(s) { output += s; } },
    probeNativeCronCommandDispatchImpl: () => ({ ready: failure !== "unsupported" }),
    openclawImpl: args => {
      if (args[0] === "gateway") return { ok: true, stdout: JSON.stringify({ valid: true,
        sourceConfig: { plugins: { entries: { "memory-lancedb-namespaced": { config } } } }, runtimeConfig: {} }) };
      if (args[0] === "agents") return { ok: failure !== "agents", stdout: '[{"id":"main","isDefault":true}]' };
      if (args[0] === "cron" && args[1] === "list") return { ok: failure !== "list",
        stdout: failure === "json" ? "{" : failure === "agents" ? "[]" : '{"jobs":null}' };
      if (args[0] !== "--version") changes.push(args);
      return { ok: true, stdout: "ok" };
    },
  });
  const result = JSON.parse(output);
  assert.equal(result.reason, reason);
  assert.ok(result.lastPlanCreateCount > 0);
  assert.deepEqual(changes, []);
});
