// Language of the replies to a chat command. The host hands a command neither `lang` nor
// `messages` nor `workspaceDir`, and it writes schema defaults into the plugin config.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createStubHost } from "../lib/host-services.js";
import { resolveLocale, resolveReplyLanguage, t as translate } from "../lib/i18n.js";
import { INPUT_LIMITS } from "../lib/input-limits.js";
import { renderSkillProposalNudge } from "../lib/jobs/skill-miner/nudge-renderer.js";
import { writePersonaVoice } from "../lib/persona-voice.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { startPlugin } from "./helpers/post-turn-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const languageSchema = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8")).configSchema.properties.language;
/** `language` as api.pluginConfig carries it: the host fills a schema default in. */
const hostLanguage = (language) => {
  const value = language ?? languageSchema.default;
  return value === undefined ? {} : { language: value };
};

async function chat(t, language, config = {}) {
  const { api, agentId, baseDbPath } = await startPlugin(t, {}, { config: { ...hostLanguage(language), ...config } });
  const run = async (name, args = "", extra = {}) => {
    const command = api._commands.find((entry) => entry.name === name);
    return (await command.handler({
      senderId: "7", channel: "telegram", channelId: "telegram", isAuthorizedSender: true,
      agentId, sessionKey: `agent:${agentId}:telegram:default:direct:7`, sessionId: "s",
      args, commandBody: `/${name} ${args}`, config: {}, from: "telegram:7", to: "telegram:7", accountId: "default",
      getCurrentConversationBinding: async () => null, runtimeContext: {}, ...extra,
    })).text;
  };
  return { run, baseDbPath, workspaceDir: baseDbPath };
}

describe("N62-F-1 chat replies follow the configured language", () => {
  it("order: ctx.lang, chat history, configured language, English", () => {
    const german = [{ role: "user", content: "bitte zeig mir die Liste und das Haus" }];
    assert.equal(resolveReplyLanguage({ lang: "en", messages: german }, "de"), "en");
    assert.equal(resolveReplyLanguage({ messages: german }, "en"), "de");
    assert.equal(resolveReplyLanguage({}, "de"), "de");
    assert.equal(resolveReplyLanguage({ messages: [{ role: "assistant", content: "ok" }] }, "de"), "de");
    assert.equal(resolveReplyLanguage(undefined, undefined), "en");
    assert.equal(resolveReplyLanguage({}, "  "), "en");
    assert.equal(resolveReplyLanguage({}, "fr"), "fr");
    assert.equal(resolveLocale({ messages: [], fallback: "de" }), "de");
  });

  it("the host sees no default, everything else still reads German", () => {
    assert.equal(Object.hasOwn(languageSchema, "default"), false);
    assert.equal(resolveEffectiveConfig({}).language, "de");
    assert.equal(resolveEffectiveConfig({ language: "en" }).language, "en");
  });

  it("answers in German when language is set to de, also with refusals and usage texts", async (t) => {
    const { run } = await chat(t, "de");
    assert.match(await run("forget"), /Verwendung|Syntax|Nutzung/);
    assert.match(await run("correct", "ohne Pfeil"), /Kein Trennzeichen gefunden/);
    assert.equal(await run("wiki"), translate("wiki.usage", { lang: "de" }));
    assert.equal(await run("plur1bus", "help"), translate("plur1bus.help_quick", { lang: "de" }));
    assert.equal(await run("plur1bus", "skills list"), translate("skill.active_none", { lang: "de" }));
    assert.equal(await run("wiki", "", { lang: "en" }), translate("wiki.usage", { lang: "en" }));
  });

  it("refuses in German: memory command, wiki and Obsidian each resolve the language on their own", async (t) => {
    const { run } = await chat(t, "de", { security: { allowedUserIds: ["99"] }, obsidianBridge: { enabled: true } });
    const refused = /Dein Benutzer ist nicht in der erlaubten Liste/;
    assert.match(await run("forget", "Eva"), refused);
    assert.equal(await run("wiki", "add Eva: mag Tee"), translate("wiki.unauthorized", { lang: "de" }));
    assert.match(await run("plur1bus_conflicts"), refused);
  });

  it("keeps answering in English when language was never set", async (t) => {
    const { run } = await chat(t);
    assert.equal(await run("wiki"), translate("wiki.usage", { lang: "en" }));
    assert.equal(await run("plur1bus", "help"), translate("plur1bus.help_quick", { lang: "en" }));
    assert.match(await run("plur1bus", "start"), /\nActive:\n[\s\S]*change with \/plur1bus temperament[\s\S]*Setup choices:/);
  });

  it("the skill reminder takes the language of the turn", () => {
    const proposal = { description: "Rechnungen prüfen" };
    assert.match(renderSkillProposalNudge(proposal, 1, { lang: "de" }), /Soll ich|Muster/);
    assert.match(renderSkillProposalNudge(proposal, 1, { messages: [] }), /pattern/);
  });
});

describe("N62-F-2 persona and skills find the workspace of a host command", () => {
  it("shows the profile and the tone of SOUL.md although the context names no workspaceDir", async (t) => {
    const { run, workspaceDir } = await chat(t, "de");
    writeFileSync(join(workspaceDir, "SOUL.md"), "Tone: casual\n");
    assert.match(await run("plur1bus", "persona"), /Noch kein Persona-Profil/);
    assert.ok(writePersonaVoice(workspaceDir, "- ruhig"));
    assert.match(await run("plur1bus", "persona"), /Persona-Voice[\s\S]*ruhig/);
    assert.match(await run("plur1bus", "persona accept"), /Kein Alt-Vorschlag/);
    const casual = translate("skill.no_proposals", { lang: "de", tone: "casual" });
    assert.ok((await run("plur1bus", "skills review")).startsWith(casual));
  });
});

describe("N62-F-5 no mix of languages within one reply", () => {
  it("start and setup are German throughout", async (t) => {
    const { run, workspaceDir } = await chat(t, "de");
    const start = await run("plur1bus", "start");
    assert.match(start, /Aktiv: \d+ {2}Abgeschaltet: \d+ {2}Neu\/fehlend: \d+/);
    assert.match(start, /Umschalten: \/plur1bus enable\|disable/);
    assert.match(start, /Profile zur Einrichtung:/);
    assert.doesNotMatch(start, /Active:|Disabled:|Setup choices|Choose:|follows manifest default/);

    const config = join(workspaceDir, "host-config.json");
    const before = process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_CONFIG_PATH = config;
    t.after(() => { if (before === undefined) delete process.env.OPENCLAW_CONFIG_PATH; else process.env.OPENCLAW_CONFIG_PATH = before; });
    // N62-H-3: an unreadable config is reported in the language of the chat.
    for (const command of ["temperament warm", "setup safe"]) {
      assert.match(await run("plur1bus", command), /^❌ openclaw\.json ist nicht lesbar: /, command);
    }
    writeFileSync(config, JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config: {
      skillMiner: { enabled: true }, obsidianBridge: { requireVaultPathConfirmation: true, morningReview: { enabled: true, status: "pending_setup" } },
    } } } } }));
    const setup = await run("plur1bus", "setup safe");
    assert.match(setup, /Update einer bestehenden Einrichtung/);
    assert.match(setup, /: abgeschaltet/);
    assert.doesNotMatch(setup, /current config|: disabled|pending_setup|not_confirmed/);
  });

  for (const [lang, expected] of [["de", /verwerfen\.[\s\S]*Bestätigen: \/plur1bus curation confirm/], ["en", /^Drop \d+ injected[\s\S]*Confirm: \/plur1bus/]]) {
    it(`the preview for injected conflicts is ${lang} throughout`, async () => {
      const baseDbPath = makeTempDir("n62-drop-db-");
      const workspaceDir = makeTempDir("n62-drop-ws-");
      mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
      const memoryCtx = { agentId: "main", userId: "1", chatId: "1", chatKind: "private", workspaceDir };
      const run = createPlur1busCommandRunner({
        baseDbPath, cfg: {}, host: createStubHost(), checkArgsLength: () => null, checkAuth: () => null,
        parsePlur1busArgs: (command) => command.args.split(" "), knownPlur1busActions: new Set(["curation"]), obsidianActionNames: new Set(),
        getNeoStore: () => createNeoStore(join(baseDbPath, "_neo"), workspaceDir), neoRequester: () => ({ agentId: "main" }),
        resolveRegisteredMemoryContext: () => memoryCtx, resolveCommandLocale: () => ({ lang }), resolveDenialLocale: () => ({ lang }),
        isDestructiveAction: () => true, workspacePolicyGuard: { decision: () => ({ allowed: true }) }, formatJsonCommandResult: (value) => value,
        confirmationStore: new Map(), confirmationIndex: new Map(), rememberPendingConfirmation() {},
        resolveConfirmationIdentity: () => ({ userId: "1", chatId: "1" }),
      });
      const { text } = await run({ agentId: "main", args: "curation drop-injected" });
      assert.match(text, expected);
      if (lang === "de") assert.doesNotMatch(text, /Drop|Confirm:/);
    });
  }
});

describe("N62-H-3 input limits answer in the language of the chat", () => {
  it("names length and limit", async (t) => {
    const { run } = await chat(t, "de");
    const args = "x".repeat(INPUT_LIMITS.COMMAND_ARGS + 1);
    const long = /zu lang: 4001 Zeichen, erlaubt sind höchstens 4000\./;
    assert.match(await run("plur1bus", args), long);
    assert.match(await run("mf", args), long);
    assert.match(await run("wiki", args), long);
    assert.match(await run("memory", "x".repeat(INPUT_LIMITS.SEMANTIC_COMMAND_ARGS + 1)), /zu lang: 100001 Zeichen/);
    assert.match(await run("plur1bus", args, { lang: "en" }), /too long: 4001 characters, at most 4000/);
  });
});
