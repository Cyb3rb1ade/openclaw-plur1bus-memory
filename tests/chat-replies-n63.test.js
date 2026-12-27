// N63-F: chat replies to rejected input, and replies which mixed German and English.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { stableDirectoryCapabilitiesSupported } from "../lib/directory-capability.js";
import { createStubHost } from "../lib/host-services.js";
import { replyError } from "../lib/i18n.js";
import { extractSkillFromEvidence } from "../lib/jobs/skill-miner/llm-extractor.js";
import { executeReembeddingCli } from "../lib/setup/reembedding-plugin-runtime.js";
import { registerWorkspacePolicyRuntime } from "../lib/setup/workspace-policy-plugin-runtime.js";
import { listFeatures, renderFeatureList, renderToggleResult, toggleFeature } from "../lib/telegram-commands/feature-toggle.js";
import { handleObsidianBridgeCommand } from "../lib/obsidian-control-room.js";
import { renderCandidateChoice } from "../lib/telegram-commands/memory-edit.js";
import { renderProposals, renderSpeakerList } from "../lib/telegram-commands/speaker-mapping.js";
import { renderStatus } from "../lib/telegram-commands/status.js";
import { runWikiCommand } from "../lib/wiki-command.js";
import { startPlugin } from "./helpers/post-turn-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

async function chat(t, language) {
  const { api, agentId } = await startPlugin(t, {}, { config: { language } });
  const command = api._commands.find((entry) => entry.name === "plur1bus");
  return async (args) => (await command.handler({
    senderId: "7", channel: "telegram", channelId: "telegram", isAuthorizedSender: true,
    agentId, sessionKey: `agent:${agentId}:telegram:default:direct:7`, sessionId: "s",
    args, commandBody: `/plur1bus ${args}`, config: {}, from: "telegram:7", to: "telegram:7", accountId: "default",
    getCurrentConversationBinding: async () => null, runtimeContext: {},
  })).text;
}

describe("N63-F-2 values reach the chat in its language", () => {
  it("English: strength of the mood and hint on the feature crons", async (t) => {
    const run = await chat(t, "en");
    assert.match(await run("state"), /Mood: .*\(intensity: (low|medium|high)\)/);
    for (const report of ["status", "doctor"]) {
      const text = await run(report);
      assert.match(text, /Check the feature crons: node scripts\/setup-feature-crons\.mjs or \/plur1bus setup crons/, report);
      assert.doesNotMatch(text, /Feature-Crons prüfen/, report);
    }
  });

  it("German stays as it was", async (t) => {
    const run = await chat(t, "de");
    assert.match(await run("state"), /Stimmung: .*\(Intensität: (niedrig|mittel|hoch)\)/);
    assert.match(await run("status"), /Feature-Crons prüfen: node scripts\/setup-feature-crons\.mjs oder \/plur1bus setup crons/);
  });
});

describe("N63-F-3 workspace enable and disable check the revision", () => {
  it("asks for a missing revision and names the current state for a wrong one", async (t) => {
    const run = await chat(t, "de");
    // Number("") is 0, the revision of a workspace nobody has switched yet.
    for (const revision of ["", " -1", " 1e0", " 0x0", " x"]) {
      assert.match(await run(`workspace disable${revision}`), /^Die erwartete Revision fehlt oder ist negativ\./, JSON.stringify(revision));
    }
    assert.match(await run("workspace status"), /"enabled": true,\s+"revision": 0/);
    assert.match(await run("workspace disable 3"), /^Nichts geändert: Revision 3 stimmt nicht\..*eingeschaltet \(Revision 0\).*\/plur1bus workspace disable 0$/);
    assert.match(await run("workspace disable 0"), /"enabled": false,\s+"revision": 1/);
    assert.match(await run("workspace enable 0"), /ausgeschaltet \(Revision 1\).*\/plur1bus workspace enable 1$/);
    assert.match(await run("workspace enable 1"), /"enabled": true/);
  });

  it("answers in English", async (t) => {
    const run = await chat(t, "en");
    assert.match(await run("workspace disable 3"), /^Nothing changed: revision 3 does not match\. PLUR1BUS is enabled/);
  });

  it("the command line passes no empty option on as 0", async () => {
    const runs = [];
    const calls = [];
    const command = new Proxy({}, { get: (_target, name) => name === "action"
      ? (action) => { runs.push(action); return command; }
      : () => command });
    const api = { registerGatewayMethod() {}, registerCli: (registrar) => registrar({ program: command }), logger: {} };
    const loadGatewayRuntime = async () => ({ callGatewayFromCli: async (...call) => { calls.push(call); return {}; } });
    registerWorkspacePolicyRuntime({ api, store: { list: () => [] }, guard: { decision() {}, set() {} }, resolveSessionMemoryContext: () => ({}), loadGatewayRuntime, write() {} });
    const options = { session: "agent:main:telegram:default:direct:7" };
    await assert.rejects(runs.at(-1)("disable", { ...options, expectedRevision: "" }), /expectedRevision/);
    assert.equal(calls.length, 0);
    await runs.at(-1)("disable", { ...options, expectedRevision: "0" });
    assert.equal(calls[0][2].expectedRevision, 0);
  });

  it("neither does the clean-up of re-embedded generations", async () => {
    const calls = [];
    const cleanup = (graceDays) => executeReembeddingCli({
      operation: "cleanup", options: { graceDays, apply: true }, callGateway: async (...call) => { calls.push(call); return {}; }, write() {},
    });
    await assert.rejects(cleanup(""), /grace days/);
    assert.equal(calls.length, 0);
    await cleanup("0");
    assert.equal(calls[0][2].graceDays, 0);
  });
});

describe("N63-H replies of the Obsidian commands without a configured language", () => {
  it("are German when the user may not run them", async () => {
    const reply = async (pluginConfig) => (await handleObsidianBridgeCommand(["doctor"], {
      pluginConfig: { security: { allowedUserIds: ["1"] }, ...pluginConfig }, config: {},
      commandCtx: { agentId: "main", userId: "7", senderId: "7", channel: "telegram", chatId: "7" },
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:main", workspaceId: "workspace:v1:main", userId: "7", chatKind: "private" },
    })).text;
    assert.match(await reply({}), /Dein Benutzer ist nicht in der erlaubten Liste/);
    assert.match(await reply({ language: "en" }), /user/i);
    assert.doesNotMatch(await reply({ language: "en" }), /Benutzer/);
  });

  const reply = async (args, { cfg = {}, review = { enabled: false }, allowed = true, agentContext } = {}) => (await createPlur1busCommandRunner({
    baseDbPath: "", cfg, host: createStubHost(), checkArgsLength: () => null, checkAuth: () => null,
    obsidianBridgeCfg: { morningReview: review }, experienceGate: { enabled: () => allowed },
    parsePlur1busArgs: (command) => command.args.split(" "), knownPlur1busActions: new Set(), obsidianActionNames: new Set(),
    resolveRegisteredMemoryContext: () => ({ agentId: "main" }), workspacePolicyGuard: { decision: () => ({ allowed: false }) },
    resolveCommandLocale: () => ({ lang: "en" }), resolveDenialLocale: () => ({ lang: "en" }),
  })({ agentId: "main", args }, [], { agentContext })).text;

  it("are German also when the review is off, the level lacks it, the workspace is off or a person has to ask", async () => {
    const on = { enabled: true };
    const refusals = [
      ["obsidian morning-review", {}, /ausgeschaltet|abgeschaltet|deaktiviert/i],
      ["obsidian morning-review", { review: on, allowed: false }, /Stufe/],
      ["obsidian morning-review", { review: on }, /^PLUR1BUS ist für diesen Workspace ausgeschaltet/],
      ["obsidian init --apply", { agentContext: { origin: "model", background: false } }, /Mensch|selbst|Chat/],
    ];
    for (const [args, options, german] of refusals) {
      assert.match(await reply(args, options), german, args);
      assert.doesNotMatch(await reply(args, { ...options, cfg: { language: "en" } }), german, args);
    }
  });
});

describe("N63-F-4 rejected input is a reply, a failure stays an error", () => {
  const rejected = [
    ["--wat", /--wat/], ["--apply --apply", /--apply/], ["--report", /--report/], ["--report ../x", /--report/],
    [`--report ${"x".repeat(200)}`, /--report/], ["--cursor", /--cursor/],
  ];
  // The options are read everywhere, the token only by a migration that runs.
  const migrates = {
    skip: !stableDirectoryCapabilitiesSupported() && `fd-backed directory capabilities are unavailable on ${process.platform}`,
  };
  for (const [lang, usage, restart] of [
    ["de", /^Nichts geändert: .*Verwendung: \/plur1bus migrate-legacy-shared/, /^Das Token aus --cursor passt nicht zu diesem Lauf/],
    ["en", /^Nothing changed: .*Usage: \/plur1bus migrate-legacy-shared/, /^The token given with --cursor does not fit this run/],
  ]) {
    it(`migrate-legacy-shared explains its options (${lang})`, async (t) => {
      const run = await chat(t, lang);
      for (const [args, option] of rejected) {
        const text = await run(`migrate-legacy-shared ${args}`);
        assert.match(text, usage, args);
        assert.match(text.split(/Verwendung|Usage/)[0], option, args);
      }
    });

    it(`migrate-legacy-shared explains a token of another run (${lang})`, migrates, async (t) => {
      const run = await chat(t, lang);
      for (const cursor of ["abc", "../x"]) assert.match(await run(`migrate-legacy-shared --cursor ${cursor}`), restart, cursor);
    });
  }

  it("the router answers rejected input itself and passes every other error on", async () => {
    let error;
    const run = createPlur1busCommandRunner({
      baseDbPath: makeTempDir("n63-router-"), cfg: {}, host: createStubHost(), checkArgsLength: () => null, checkAuth: () => null,
      parsePlur1busArgs: (command) => command.args.split(" "), knownPlur1busActions: new Set(["workspace"]), obsidianActionNames: new Set(),
      resolveRegisteredMemoryContext: () => { throw error; }, resolveCommandLocale: () => ({ lang: "de" }), resolveDenialLocale: () => ({ lang: "de" }),
    });
    error = replyError("no such reminder", "reminder.cancel_unknown");
    assert.deepEqual(await run({ args: "workspace status" }), { text: "Kein aktiver Reminder mit dieser ID gefunden." });
    error = new Error("store broken");
    await assert.rejects(run({ args: "workspace status" }), /store broken/);
  });
});

describe("N63-F-5 feature switches", () => {
  it("names the known switches once", () => {
    for (const lang of ["de", "en"]) {
      const text = renderToggleResult(toggleFeature("nope", true, { configPath: join(makeTempDir("n63-toggle-"), "none.json"), lang }), { lang });
      assert.equal(text.match(/autoCapture/g)?.length, 1, text);
      assert.match(text, /nope/);
    }
  });

  it("asks for no text that does not exist", (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    assert.match(renderFeatureList(listFeatures({}), { lang: "de" }), /reranker/);
    assert.equal(warn.mock.callCount(), 0);
  });
});

describe("N63-F-6 a new skill may carry an empty target name", () => {
  const extract = (targetSkillName) => extractSkillFromEvidence({ memories: [{ id: "1", text: "evidence" }] }, {
    agentId: "a", llmCfg: {}, existingSkills: [{ skillName: "old" }],
    callLlm: async () => JSON.stringify({ skillName: "next", instructions: "Review sources", confidence: 0.9, targetSkillName }),
  });
  it("keeps the candidate, but none that names an unknown skill", async () => {
    const candidate = await extract("");
    assert.equal(candidate.skillName, "next");
    assert.equal(Object.hasOwn(candidate, "targetSkillName"), false);
    assert.equal((await extract("old")).targetSkillName, "old");
    assert.equal((await extract("absent")).skip, true);
  });
});

describe("N63-F-7 to F-10 replies keep to one language", () => {
  it("F-7 the choice of memories names the source in English", () => {
    const card = { id: "1", title: "Tea", source: "konversation", date: "2026-12-24" };
    assert.match(renderCandidateChoice([card], "forget", { lang: "en" }).text, /_conversation · /);
    assert.match(renderCandidateChoice([card], "forget", { lang: "de" }).text, /_konversation · /);
  });

  it("F-8 the state names the relations in English", () => {
    const counts = { recalls: 0, avgMs: 0, maxMs: 0, timeouts: 0, timeoutRate: 0, marked: 0, inserted: 0, plannedMarked: 0, plannedInserted: 0, ms: 0 };
    const data = { supersession: { mode: "mark", scan: { checked: 1, failed: 0, ms: 1 }, classes: { ERSETZT: 2, "UNABHÄNGIG": 3 }, recall: counts } };
    assert.match(renderStatus(data, { lang: "en" }), /REPLACES 2 · EXTENDS 0 · CONTRADICTS 0 · REPEATS 0 · INDEPENDENT 3/);
    assert.match(renderStatus(data, { lang: "de" }), /ERSETZT 2 · ERGÄNZT 0 · WIDERSPRICHT 0 · WIEDERHOLT 0 · UNABHÄNGIG 3/);
  });

  it("F-9 speakers", () => {
    const proposal = { speakerLabel: "s0", speakerDisplayName: "Nina", confidence: 0.7, contextHint: "Hallo Nina" };
    assert.match(renderProposals([proposal], { lang: "de" }), /\(Sicherheit: 0\.7, Hinweis: "Hallo Nina"\)/);
    assert.match(renderProposals([proposal], { lang: "en" }), /\(confidence: 0\.7, hint: /);
    const mapping = { ...proposal, attributionSource: "contextual_proposal" };
    assert.match(renderSpeakerList([mapping], { lang: "de" }), /\(bestätigter Vorschlag\)/);
    assert.match(renderSpeakerList([mapping], { lang: "en" }), /\(confirmed proposal\)/);
  });

  it("F-10 a wiki entry without a workspace", async () => {
    const memoryCtx = { agentId: "main", userId: "7", chatId: "7", chatKind: "private" };
    const { text } = await runWikiCommand({ args: "add Tee: grün", lang: "de" }, { cfg: {}, ctx: memoryCtx });
    assert.equal(text, "❌ Nichts gespeichert: Zu diesem Chat gehört kein Workspace.");
  });
});
