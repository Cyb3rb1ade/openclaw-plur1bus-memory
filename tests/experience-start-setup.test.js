// 7.26.0: /plur1bus start und /plur1bus state weisen einen Bestand ohne Stufe
// aus ("Ungewaehlt") und schreiben dabei nie; /plur1bus setup <stufe> schreibt
// nur die Stufe, und sie gilt sofort.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import plugin from "../index.js";
import { CHAT_KEY_ENV_NAMES } from "../lib/setup/experience-onboarding.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { resetExperienceOverlay } from "../lib/setup/experience-overlay.js";

const PLUGIN_ID = "memory-lancedb-namespaced";
const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
  normalizeOptionalAccountId(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
  normalizeMessageChannel(value) { return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined; },
});

function clearChatKeys(t) {
  const saved = {};
  for (const name of CHAT_KEY_ENV_NAMES) { saved[name] = process.env[name]; delete process.env[name]; }
  for (const name of ["COHERE_API_KEY", "JINA_API_KEY", "VOYAGE_API_KEY"]) { saved[name] = process.env[name]; delete process.env[name]; }
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
}

function harness(t, pluginConfig = {}) {
  resetExperienceOverlay(); // process-wide overlay: every harness starts from a fresh host
  clearChatKeys(t);
  const baseDbPath = makeTempDir("xp-start-db-");
  const home = makeTempDir("xp-start-home-");
  const configPath = join(home, "openclaw.json");
  const oldConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  const oldHome = process.env.OPENCLAW_HOME;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_HOME = home;
  t.after(() => {
    rmSync(baseDbPath, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (oldConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH; else process.env.OPENCLAW_CONFIG_PATH = oldConfigPath;
    if (oldHome === undefined) delete process.env.OPENCLAW_HOME; else process.env.OPENCLAW_HOME = oldHome;
  });
  const base = {
    baseDbPath,
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, obsidianBridge: { enabled: false }, gc: { enabled: false },
    security: { allowedUserIds: ["owner"] },
    ...pluginConfig,
  };
  let doc = { plugins: { entries: { [PLUGIN_ID]: { enabled: true, config: structuredClone(base) } } } };
  writeFileSync(configPath, `${JSON.stringify(doc, null, 2)}\n`);
  const bytes = readFileSync(configPath, "utf8");
  const writes = [];
  const infos = [];
  const commands = [];
  const noop = () => {};
  const api = {
    pluginConfig: base,
    logger: { info: (m) => infos.push(String(m)), warn: noop, error: noop, debug: noop },
    runtime: {
      agent: { async resolveAgentWorkspaceDir() { return baseDbPath; } },
      config: {
        current: () => doc,
        async mutateConfigFile({ afterWrite, mutate }) {
          const draft = structuredClone(doc);
          const result = await mutate(draft);
          doc = draft;
          writes.push(afterWrite);
          return result;
        },
      },
    },
    resolvePath: (p) => p,
    registerCommand: (command) => commands.push(command),
    registerTool: noop, registerService: noop, on: noop,
  };
  plugin.register(api, { importRouting: async () => routingCapability });
  const run = (name, args = "", extra = {}) => commands.find((c) => c.name === name).handler({
    args,
    workspaceDir: baseDbPath,
    agentId: "agent-a",
    senderId: "owner",
    channel: "telegram",
    accountId: "default",
    sessionKey: "agent:agent-a:main",
    from: "telegram:private-chat",
    to: "telegram:private-chat",
    config: { workspaceDir: baseDbPath },
    getCurrentConversationBinding: () => null,
    userId: "owner",
    chatId: "private-chat",
    chatType: "private",
    lang: "de",
    ...extra,
  });
  return {
    run, writes, infos, configPath, originalBytes: bytes, entryConfig: () => doc.plugins.entries[PLUGIN_ID].config,
    setConfig: (next) => { doc = { plugins: { entries: { [PLUGIN_ID]: { enabled: true, config: next } } } }; },
  };
}

describe("experience: Ungewaehlt", () => {
  it("start und state zeigen den Hinweis und schreiben nichts", async (t) => {
    const h = harness(t);
    const start = await h.run("plur1bus_start");
    assert.match(start.text, /Ungewählt/);
    assert.match(start.text, /Wähle dein PLUR1BUS-Erlebnis/);
    assert.match(start.text, /Vorschlag: Aware/, "ohne Chat- und Reranker-Schluessel: aware");
    assert.match(start.text, /Active/);
    assert.equal((start.text.match(/Wähle dein PLUR1BUS-Erlebnis/g) || []).length, 1, "die Frage steht einmal");
    assert.equal((start.text.match(/Ungewählt/g) || []).length, 1, "der Hinweis steht einmal");
    const state = await h.run("plur1bus", "state");
    assert.match(state.text, /Ungewählt/);
    assert.equal((state.text.match(/Ungewählt/g) || []).length, 1, "/state zeigt den Hinweis einmal");
    assert.deepEqual(h.writes, [], "kein Schreibzugriff ueber den Config-Writer");
    assert.equal(readFileSync(h.configPath, "utf8"), h.originalBytes, "openclaw.json unveraendert");
  });

  it("setupProfile wird nie als Stufe gelesen", async (t) => {
    const h = harness(t, { setupProfile: "recommended", featuresConfirmedAt: "2026-12-01T00:00:00.000Z" });
    const start = await h.run("plur1bus_start");
    assert.match(start.text, /Ungewählt/);
    assert.doesNotMatch(start.text, /Wähle dein PLUR1BUS-Erlebnis/, "ein bestaetigter Bestand bekommt den Hinweis, nicht die Neuinstallations-Frage");
    assert.match(start.text, /\/plur1bus setup aware/);
    assert.deepEqual(h.writes, []);
  });

  it("englische Ausgabe", async (t) => {
    const h = harness(t);
    const start = await h.run("plur1bus_start", "", { lang: "en" });
    assert.match(start.text, /Experience: unchosen/);
    assert.match(start.text, /Choose your PLUR1BUS experience/);
  });
});

describe("experience: Stufenwahl in der Einrichtung", () => {
  it("setup safe bleibt ein Profil und verweist auf die Stufe", async (t) => {
    const h = harness(t);
    const result = await h.run("plur1bus", "setup safe");
    assert.match(result.text, /\/plur1bus setup aware/);
    assert.doesNotMatch(result.text, /Entspricht der Erlebnis-Stufe/, "ein Profil wird keiner Stufe gleichgesetzt");
    assert.equal(h.entryConfig().experience, undefined, "das Profil setzt keine Stufe");
  });

  const nonceOf = (reply) => /level confirm ([0-9a-f-]{36})/i.exec(reply.text)?.[1];

  it("setup aware zeigt zuerst die Vorschau; erst die Bestaetigung schreibt nur die Stufe, sofort und idempotent", async (t) => {
    const h = harness(t);
    const before = structuredClone(h.entryConfig());
    const preview = await h.run("plur1bus", "setup aware");
    const nonce = nonceOf(preview);
    assert.ok(nonce, preview.text);
    assert.deepEqual(h.writes, [], "die Vorschau schreibt nichts");
    assert.equal(h.entryConfig().experience, undefined);

    const done = await h.run("plur1bus", `level confirm ${nonce}`);
    assert.doesNotMatch(done.text, /^🔒/, done.text);
    const after = h.entryConfig();
    assert.equal(after.experience.level, "aware");
    assert.equal(after.setupProfile, "custom", "neutral: es wurde kein Profil angewendet");
    assert.ok(Date.parse(after.featuresConfirmedAt) > 0);
    const { experience, setupProfile, featuresConfirmedAt, ...rest } = after;
    assert.deepEqual(rest, before, "keine Einzelschalter geschrieben");
    assert.deepEqual(h.writes, [{ mode: "none", reason: "PLUR1BUS reads experience.* at run time" }]);

    const state = await h.run("plur1bus", "state");
    assert.match(state.text, /Erlebnis: Eigene Auswahl \(nächste Stufe Aware/, "die Probe-Config schaltet drei Funktionen aus, die Aware enthaelt");
    assert.doesNotMatch(state.text, /Ungewählt/);

    const again = await h.run("plur1bus", "setup aware");
    assert.equal(nonceOf(again), undefined, "dieselbe Wahl braucht keine Bestaetigung");
    assert.equal(h.writes.length, 1, "kein zweiter Schreibzugriff");
  });

  it("Grossschreibung egal, alte Arbeitsnamen und Profilnamen sind keine Stufen", async (t) => {
    const h = harness(t);
    const first = await h.run("plur1bus", "setup Active");
    await h.run("plur1bus", `level confirm ${nonceOf(first)}`);
    assert.equal(h.entryConfig().experience.level, "active");
    assert.equal(h.entryConfig().setupProfile, "custom");
    const second = await h.run("plur1bus", "setup ACCURATE");
    await h.run("plur1bus", `level confirm ${nonceOf(second)}`);
    assert.equal(h.entryConfig().experience.level, "accurate");
    assert.equal(h.entryConfig().setupProfile, "custom", "ein vorhandenes setupProfile bleibt");
  });

  it("ohne Whitelist-Treffer entsteht keine Vorschau und nichts wird geschrieben", async (t) => {
    const h = harness(t);
    const reply = await h.run("plur1bus", "setup alive", { senderId: "stranger", userId: "stranger" });
    assert.equal(nonceOf(reply), undefined);
    assert.deepEqual(h.writes, []);
    assert.equal(h.entryConfig().experience, undefined);
  });

  it("ein lokaler Reranker wird nur mit --local-reranker eingerichtet, getrennt von der Stufe", async (t) => {
    const h = harness(t);
    const plain = await h.run("plur1bus", "setup accurate");
    assert.match(plain.text, /--local-reranker/, "fragt nach der Zustimmung");
    assert.equal(h.entryConfig().reranker, undefined);
    assert.deepEqual(h.writes, [], "die Vorschau schreibt nichts");

    const consent = await h.run("plur1bus", "setup active --local-reranker");
    assert.match(consent.text, /wird mit der Bestätigung eingerichtet/);
    const nonce = nonceOf(consent);
    assert.ok(nonce, "die Stufe bleibt eine Vorschau mit Bestaetigung");
    assert.equal(h.entryConfig().reranker, undefined, "vor der Bestaetigung wird nichts geschrieben");
    assert.deepEqual(h.writes, []);

    const cancelled = await h.run("plur1bus", `level cancel ${nonce}`);
    assert.doesNotMatch(cancelled.text, /Reranker eingerichtet/);
    assert.equal(h.entryConfig().reranker, undefined, "ein Abbruch laesst den Reranker unberuehrt");
    assert.deepEqual(h.writes, []);

    const again = await h.run("plur1bus", "setup active --local-reranker");
    const confirmed = await h.run("plur1bus", `level confirm ${nonceOf(again)}`);
    assert.match(confirmed.text, /Lokaler Reranker eingerichtet/);
    assert.equal(h.entryConfig().reranker.provider, "local-transformers");
    assert.equal(h.entryConfig().experience.level, "active");

    const aware = harness(t);
    const refused = await aware.run("plur1bus", "setup aware --local-reranker");
    assert.match(refused.text, /erst ab Accurate/);
    assert.equal(aware.entryConfig().reranker, undefined);
  });

  it("eine abgelehnte Stufenaenderung schreibt auch keinen lokalen Reranker", async (t) => {
    const h = harness(t);
    const refused = await h.run("plur1bus", "setup accurate --local-reranker", { chatType: "group" });
    assert.doesNotMatch(refused.text, /Reranker eingerichtet/);
    assert.equal(h.entryConfig().reranker, undefined);
    assert.deepEqual(h.writes, []);
  });

  it("die Stufenliste steht in der Hilfe von setup", async (t) => {
    const h = harness(t);
    const help = await h.run("plur1bus", "setup");
    assert.match(help.text, /\/plur1bus setup aware \| accurate \| active \| alive/);
    assert.deepEqual(h.writes, []);
  });
});

import { mkdirSync } from "node:fs";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { registerChatCommands } from "../adapter/openclaw/register-commands.js";
import { applyEpistemicStatusToLanceDb } from "../engine/store/memory-db.js";
import { CORRECTION_PREVIEW_CHARS } from "../engine/runtime/constants.js";
import { makeQuerySummarizer } from "../engine/runtime/env-config.js";
import { completePendingConfirmation, parseConfirmationCommand, rememberPendingConfirmation, resolveConfirmationIdentity } from "../engine/commands/command-helpers.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";

describe("experience: Herkunft der Wahl", () => {
  async function engineHarness(t) {
    const root = makeTempDir("xp-origin-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspaceDir = join(root, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    let doc = { plugins: { entries: { [PLUGIN_ID]: { enabled: true, config: {} } } } };
    const writes = [];
    const host = createStubHost({
      stateDir: join(root, "state"),
      logger: { warn() {}, info() {}, debug() {}, error() {} },
      workspaceDir: async () => workspaceDir,
      runtime: {
        agent: { resolveAgentWorkspaceDir: async () => workspaceDir },
        config: {
          current: () => doc,
        },
      },
      routing: async () => routingCapability,
    });
    const engine = createEngine(host, {
      baseDbPath: join(root, "lancedb-namespaced"),
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false, autoRecall: false,
      neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
      merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
      temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
    });
    prepareEngineSharedBase(engine);
    const internals = internalsOf(engine);
    const bodies = registerChatCommands({
      ...internals, CORRECTION_PREVIEW_CHARS, api: { config: {}, registerCommand() {} }, applyEpistemicStatusToLanceDb,
      completePendingConfirmation, engineMemory: engine.memory, host, makeQuerySummarizer, parseConfirmationCommand,
      registerPluginCommand: () => {}, registeredShareCard: null, rememberPendingConfirmation, resolveConfirmationIdentity,
      runOperatorCommand: async () => ({ text: "" }), runPlur1busCommand: async () => ({ text: "" }),
    });
    Object.assign(internals.commandBodies, bodies);
    t.after(async () => { await engine.close({ budgetMs: 5_000 }); });
    const principal = { agentId: "agent-a", channel: "telegram", accountId: "account-a", chat: { id: "chat-a", kind: "direct" }, trust: "proved" };
    return { engine, principal, writes, level: () => doc.plugins.entries[PLUGIN_ID].config.experience?.level };
  }

  it("ein Subagent oder Hintergrundlauf waehlt keine Stufe, eine getippte Anfrage schon", async (t) => {
    const h = await engineHarness(t);
    for (const agent of [{ origin: "subagent", background: false }, { origin: "user", background: true }, { origin: "system", background: true }, { origin: "cron", background: true }]) {
      const reply = await h.engine.runCommand("plur1bus", "setup alive", h.principal, agent);
      assert.match(reply.text, /^🔒/, JSON.stringify(agent));
    }
    assert.equal(h.level(), undefined);
    assert.deepEqual(h.writes, []);
    for (const agent of [{ origin: "subagent", background: false }, { origin: "user", background: true }]) {
      const reply = await h.engine.runCommand("plur1bus", "level alive", h.principal, agent);
      assert.match(reply.text, /^🔒/, `level ${JSON.stringify(agent)}`);
    }
    // Ohne AgentContext (fail-closed) und mit getippter Anfrage: Lesen geht, Schreiben nur mit Person.
    const overview = await h.engine.runCommand("plur1bus", "level", h.principal, { origin: "subagent", background: true });
    assert.doesNotMatch(overview.text, /^🔒/, overview.text);
    // Eine getippte Anfrage kommt an der Herkunftspruefung vorbei.
    const ok = await h.engine.runCommand("plur1bus", "setup alive", h.principal, { origin: "user", background: false });
    assert.doesNotMatch(ok.text, /^🔒/, ok.text);
  });
});
