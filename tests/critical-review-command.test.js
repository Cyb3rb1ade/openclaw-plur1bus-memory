/**
 * tests/critical-review-command.test.js
 *
 * Ende-zu-Ende-Regression für den /plur1bus critical-Befehl:
 * Listenansicht, accept/reject/edit über Kurzreferenzen, Scope-Isolation,
 * Autorisierung, nicht-destruktives Reject und vollständige UUID als
 * Kompatibilitätsfallback.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { buildCriticalMessage } from "../lib/critical-review.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const VECTOR_DIM = 384;

const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) {
    return { baseSessionKey: value, threadId: "" };
  },
  normalizeOptionalAccountId(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
  normalizeMessageChannel(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
});

async function loadFreshPlugin() {
  return import(`../index.js?critical-review-command=${Date.now()}-${Math.random()}`);
}

function createApi(baseDbPath, configOverrides = {}) {
  const commands = [];
  return {
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
      autoCapture: false,
      autoRecall: false,
      neo: { enabled: false },
      obsidianBridge: { enabled: false },
      featureCronSetup: { auto: false },
      gc: { enabled: false },
      criticalPush: { enabled: true },
      ...configOverrides,
    },
    logger: { debug() {}, error() {}, info() {}, warn() {} },
    runtime: {
      agent: {
        async resolveAgentWorkspaceDir(config) { return config?.workspaceDir || baseDbPath; },
      },
    },
    resolvePath: (value) => value,
    registerCommand(command) { commands.push(command); },
    registerTool() {},
    registerService() {},
    on() {},
    _commands: commands,
  };
}

function findCommand(api, name = "plur1bus") {
  return api._commands.find((c) => c.name === name);
}

function telegramContext(agentId, workspaceDir, args) {
  return {
    args,
    agentId,
    workspaceDir,
    workspaceKey: "workspace-critical",
    senderId: "command-owner",
    channel: "telegram",
    accountId: "default",
    lang: "de",
    sessionKey: `agent:${agentId}:main`,
    from: "telegram:command-private",
    to: "telegram:command-private",
    config: { workspaceDir },
    getCurrentConversationBinding: () => null,
    runtimeContext: null,
    message: {
      from: { id: "command-owner" },
      chat: { id: "command-private", type: "private" },
    },
  };
}

function groupContext(agentId, workspaceDir, args) {
  const ctx = telegramContext(agentId, workspaceDir, args);
  ctx.from = "telegram:group:123";
  ctx.to = "telegram:group:123";
  ctx.message = { from: { id: "command-owner" }, chat: { id: "123", type: "supergroup" } };
  return ctx;
}

async function seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type, text, sourceMessageRole, owner }) {
  const db = new pluginModule.MemoryDB(join(baseDbPath, agentId), VECTOR_DIM);
  await db.store({
    id,
    text,
    vector: Array(VECTOR_DIM).fill(0.1),
    category: "fact",
    createdAt: Date.now(),
    storedBy: owner || agentId,
    agentId: owner || agentId,
    origin: "dm",
    trustLevel: "untrusted",
    type,
    status: "active",
    sourceMessageRole,
  });
  await db.shutdown();
}

async function readCard(pluginModule, baseDbPath, agentId, id) {
  const db = new pluginModule.MemoryDB(join(baseDbPath, agentId), VECTOR_DIM);
  try {
    return await db.getById(id);
  } finally {
    await db.shutdown();
  }
}

function withTempPaths(t) {
  const baseDbPath = makeTempDir("plur1bus-critical-cmd-");
  const workspaceDir = makeTempDir("plur1bus-critical-cmd-ws-");
  t.after(() => {
    rmSync(baseDbPath, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });
  return { baseDbPath, workspaceDir };
}

function installEmbeddingStub(t) {
  const original = LocalTransformersEmbeddingProvider.prototype.embedPassage;
  LocalTransformersEmbeddingProvider.prototype.embedPassage = async () => Array(VECTOR_DIM).fill(0.2);
  t.after(() => {
    LocalTransformersEmbeddingProvider.prototype.embedPassage = original;
  });
}

test("critical list zeigt ausstehende Reviews mit Kurzreferenzen und verständlichen Typen", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-list-agent";
  const id = "a4563cc9-7611-4528-992a-075f8889a018";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: "Eva ist die neue Projektleiterin.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const result = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical"));

  assert.match(result.text, /Ausstehende PLUR1BUS-Prüfungen/);
  assert.match(result.text, /9a018/);
  assert.match(result.text, /Information über eine Person/);
  assert.doesNotMatch(result.text, /person/);
  assert.doesNotMatch(result.text, new RegExp(id, "i"));
  assert.doesNotMatch(result.text, /Projektleiterin/);
  const preview = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical show 9a018"));
  assert.match(preview.text, /Eva ist die neue Projektleiterin/);
});

test("critical show and edit suppress credentials, including the correction command", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-secret-agent";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, {
    id: "a4563cc9-7611-4528-992a-075f8889a01b", type: "zugang_passwort",
    text: "secret-sentinel", sourceMessageRole: "user",
  });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const command = findCommand(api);
  const show = await command.handler(telegramContext(agentId, workspaceDir, "critical show 9a01b"));
  assert.match(show.text, /ausgeblendet/);
  const edit = await command.handler(telegramContext(agentId, workspaceDir, "critical edit 9a01b"));
  assert.match(edit.text, /plur1bus correct/);
  assert.doesNotMatch(show.text + edit.text, /secret-sentinel/);
});

test("critical accept bestätigt die Kennzeichnung (nicht-destruktiv)", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-accept-agent";
  const id = "b4563cc9-7611-4528-992a-075f8889a019";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "gesundheit", text: "Allergie gegen Penicillin.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  // Referenz des einzigen Pending = letzte 5 Hex der UUID = "9a019"
  const result = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical accept 9a019"));

  assert.match(result.text, /hervorgehoben/);
  const card = await readCard(pluginModule, baseDbPath, agentId, id);
  assert.ok(card.confirmed === true || card.confirmed === 1, "accept muss die Karte bestätigen");
  assert.equal(card.text, "Allergie gegen Penicillin.", "Reject/Accept dürfen den Inhalt nicht verändern");
});

test("critical reject verwirft nur die Kennzeichnung und löscht NICHT", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-reject-agent";
  const id = "c4563cc9-7611-4528-992a-075f8889a028";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: "Christians Geburtstag ist der 1. Mai.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const result = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical reject 9a028"));

  assert.match(result.text, /bleibt gespeichert/);
  const card = await readCard(pluginModule, baseDbPath, agentId, id);
  assert.ok(card, "Reject darf die Erinnerung NICHT löschen");
  assert.equal(card.type, "note", "Reject verwirft die besondere Kennzeichnung (Deklassifikation)");
  assert.equal(card.text, "Christians Geburtstag ist der 1. Mai.");

  // Nach Reject ist die Review nicht mehr über ihre Kurzreferenz mutierbar.
  const again = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical reject 9a028"));
  assert.match(again.text, /finde keine ausstehende PLUR1BUS-Prüfung/);
});

test("critical: unbekannte Referenz verändert nichts", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-unknown-agent";
  const id = "d4563cc9-7611-4528-992a-075f8889a038";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: "Unverändert bleiben.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const result = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical accept fffff"));

  assert.match(result.text, /finde keine ausstehende PLUR1BUS-Prüfung mit der Referenz fffff/);
  const card = await readCard(pluginModule, baseDbPath, agentId, id);
  assert.notEqual(card.type, "note", "unbekannte Referenz darf nichts verändern");
  assert.equal(card.text, "Unverändert bleiben.");
});

test("critical: vollständige UUID bleibt kompatibler Fallback", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-uuid-agent";
  const id = "e4563cc9-7611-4528-992a-075f8889a048";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: "UUID-Fallback.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const result = await findCommand(api).handler(telegramContext(agentId, workspaceDir, `critical accept ${id}`));
  assert.match(result.text, /hervorgehoben/);
  const card = await readCard(pluginModule, baseDbPath, agentId, id);
  assert.ok(card.confirmed === true || card.confirmed === 1);
});

test("critical: Scope-Isolation — fremde Pending-Reviews sind nicht auflösbar", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-scope-agent";
  const id = "f4563cc9-7611-4528-992a-075f8889a058";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: "Scoped memory.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  // Anderer Agent hat kein Pending mit dieser Referenz.
  const otherAgent = "critical-other-agent";
  const result = await findCommand(api).handler(telegramContext(otherAgent, workspaceDir, "critical accept 9a058"));
  assert.match(result.text, /finde keine ausstehende PLUR1BUS-Prüfung/);
});

test("critical list zeigt dieselbe Liste wie der leere subKey (K3)", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-list-agent";
  const id = "34567890-7611-4528-992a-075f8889a088";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, {
    id, type: "person", text: "Listentest.", sourceMessageRole: "user",
  });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const leer = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical"));
  const mitList = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical list"));

  assert.match(leer.text, /Ausstehende PLUR1BUS-Prüfungen/);
  assert.equal(mitList.text, leer.text, "`list` ist autorisiert und muss dieselbe Ansicht liefern");
});

test("critical: fremde Karte in derselben Agent-DB ist unsichtbar und nicht mutierbar (M1)", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-acl-agent";
  const fremdeId = "00000000-7611-4528-992a-075f8889b0f1";
  const pluginModule = await loadFreshPlugin();
  // Gleiche DB, fremde Eigentümerbindung — genau der Fall, den checkAccess
  // abdeckt und den der Kommandopfad bisher ignorierte.
  await seedCriticalCard(pluginModule, baseDbPath, agentId, {
    id: fremdeId, type: "zugang_passwort", text: "Fremdes Passwort.", sourceMessageRole: "user",
    owner: "ein-anderer-agent",
  });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const liste = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical"));
  assert.doesNotMatch(liste.text, /9b0f1/, "die fremde Karte darf keine Kurzreferenz bekommen");
  assert.doesNotMatch(liste.text, /Zugangsinformation/i, "auch der Typ ist eine Information über fremde Daten");

  // Weder über die Kurzreferenz noch über die vollständige UUID mutierbar.
  for (const ref of ["9b0f1", fremdeId]) {
    const versuch = await findCommand(api).handler(telegramContext(agentId, workspaceDir, `critical accept ${ref}`));
    assert.match(versuch.text, /finde keine ausstehende PLUR1BUS-Prüfung/, `accept ${ref} musste ins Leere laufen`);
  }
  const card = await readCard(pluginModule, baseDbPath, agentId, fremdeId);
  assert.notEqual(card.confirmed === true || card.confirmed === 1, true, "die fremde Karte darf nicht bestätigt worden sein");

  // Und edit gibt keinen Titel (= echten Inhalt) der fremden Karte aus.
  const edit = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical edit 9b0f1"));
  assert.doesNotMatch(edit.text, /Fremdes Passwort/);
});

test("critical: accept/reject in Gruppen ohne Whitelist bleiben verweigert (fail-safe)", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-group-agent";
  const id = "12345678-7611-4528-992a-075f8889a068";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: "Gruppen-Memory.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const result = await findCommand(api).handler(groupContext(agentId, workspaceDir, "critical accept 9a068"));
  assert.match(result.text, /nicht autorisiert|unauthorized|verweigert|allowed/i);
  const card = await readCard(pluginModule, baseDbPath, agentId, id);
  assert.notEqual(card.confirmed === true || card.confirmed === 1, true, "Gruppe ohne Whitelist darf nicht akzeptieren");
});

test("critical edit verweist in den sicheren Korrekturablauf", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-edit-agent";
  const id = "23456789-7611-4528-992a-075f8889a078";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: "Edit me.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const result = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical edit 9a078"));
  assert.match(result.text, /korrigieren/i);
  assert.match(result.text, /\/plur1bus correct/);
});

test("critical: ungültige Referenz (zu kurz/nicht hex) wird abgewiesen", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-invalid-agent";
  const id = "34567890-7611-4528-992a-075f8889a088";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: "Ungültig.", sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const short = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical accept 12ab"));
  assert.match(short.text, /Ungültige Referenz/);

  const notHex = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical accept zzzzz"));
  assert.match(notHex.text, /Ungültige Referenz/);
});

test("critical accept all bestätigt jede ausstehende Prüfung des autorisierten Scopes", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-bulk-agent";
  const ids = ["d4563cc9-7611-4528-992a-075f8889a031", "e4563cc9-7611-4528-992a-075f8889a042"];
  const pluginModule = await loadFreshPlugin();
  for (const id of ids) await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "gesundheit", text: `Karte ${id.slice(-3)}`, sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const result = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical accept all"));
  assert.match(result.text, /2 Erinnerung\(en\) werden nun besonders hervorgehoben/);
  for (const id of ids) {
    const card = await readCard(pluginModule, baseDbPath, agentId, id);
    assert.ok(card.confirmed === true || card.confirmed === 1, `accept all muss ${id} bestätigen`);
  }
  const again = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical accept all"));
  assert.match(again.text, /Keine ausstehenden PLUR1BUS-Prüfungen/);
});

test("critical reject mit mehreren Referenzen verwirft die bekannten und meldet die unbekannten", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-multi-agent";
  const ids = ["f4563cc9-7611-4528-992a-075f8889a053", "a4563cc9-7611-4528-992a-075f8889a064"];
  const pluginModule = await loadFreshPlugin();
  for (const id of ids) await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "person", text: `Karte ${id.slice(-3)}`, sourceMessageRole: "user" });
  const api = createApi(baseDbPath);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });

  const result = await findCommand(api).handler(telegramContext(agentId, workspaceDir, "critical reject 9a053 9a064 fffff"));
  assert.match(result.text, /2 Erinnerung\(en\) werden nicht besonders hervorgehoben/);
  assert.match(result.text, /Übersprungen[^\n]*fffff/);
  for (const id of ids) {
    const card = await readCard(pluginModule, baseDbPath, agentId, id);
    assert.ok(card, "reject darf nicht löschen");
    assert.equal(card.type, "note");
  }
});

test("eine zitierte Push-Antwort „bitte alle akzeptieren“ wird vor dem Agenten ausgeführt", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-reply-agent";
  const ids = ["b4563cc9-7611-4528-992a-075f8889a075", "c4563cc9-7611-4528-992a-075f8889a086"];
  const pluginModule = await loadFreshPlugin();
  for (const id of ids) await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "gesundheit", text: `Karte ${id.slice(-3)}`, sourceMessageRole: "user" });
  const hooks = [];
  const api = createApi(baseDbPath);
  api.on = (name, fn) => hooks.push({ name, fn });
  api.config = { workspaceDir };
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  // The chat dispatch path fires before_dispatch (with the quoted text); the
  // agent-runner path fires before_agent_reply. The same handler serves both.
  const dispatchHandlers = hooks.filter((entry) => entry.name === "before_dispatch").map((entry) => entry.fn);
  // Seit 7.18.20 hängt auch der Gruppen-Denkblock-Filter an beiden Hooks.
  const handler = hooks.find((entry) => entry.name === "before_agent_reply" && entry.fn.name === "answerQuotedCriticalReply")?.fn;
  assert.ok(dispatchHandlers.length > 0, "the plugin listens before dispatch");
  assert.equal(typeof handler, "function", "the plugin listens before the agent replies");
  // Seit 7.17.0 hängt auch /modus an before_dispatch; der Critical-Handler
  // ist derselbe wie auf before_agent_reply.
  assert.ok(dispatchHandlers.includes(handler), "one handler, two hooks");

  // The quoted push names both cards; the reply decides for all of them.
  const quoted = ["9a075", "9a086"].map((shortRef, i) => buildCriticalMessage({ id: ids[i], shortRef, type: "gesundheit", text: "x" }, { lang: "de" }).text).join("\n\n");
  const event = {
    body: "bitte alle akzeptieren",
    replyToBody: quoted,
    replyToIsQuote: true,
    isGroup: false,
    senderId: "55500111",
    channel: "telegram",
    sessionKey: `agent:${agentId}:main`,
  };
  const context = { channelId: "telegram", accountId: "default", conversationId: "55500111", senderId: "55500111", sessionKey: `agent:${agentId}:main` };
  const handled = await handler(event, context);
  assert.equal(handled?.handled, true, JSON.stringify(handled));
  assert.match(handled.text, /2 Erinnerung\(en\) werden nun besonders hervorgehoben/);
  for (const id of ids) {
    const card = await readCard(pluginModule, baseDbPath, agentId, id);
    assert.ok(card.confirmed === true || card.confirmed === 1);
  }

  // Not a decision, no quoted push, or a group: the agent gets the message.
  assert.equal(await handler({ ...event, body: "Was ist das?" }, context), undefined);
  assert.equal(await handler({ ...event, replyToBody: "Guten Morgen!" }, context), undefined);
  assert.equal(await handler({ ...event, isGroup: true }, context), undefined);
  // A quoted message that merely carries hand-typed reference lines is not a push.
  assert.equal(await handler({ ...event, replyToBody: "Referenz: 9a075\nReferenz: 9a086" }, context), undefined);
});

test("N20-1-1 zitierte Push-Antworten in Telegram-Kanälen, titellosen Gruppen, Themen oder Discord-Kanälen bleiben wirkungslos", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-reply-group-guard";
  const id = "f4563cc9-7611-4528-992a-075f8889a099";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "gesundheit", text: "Privat", sourceMessageRole: "user" });
  const hooks = [];
  const api = createApi(baseDbPath, { security: { allowedUserIds: ["command-owner"], allowedChatIds: [] } });
  api.on = (name, fn) => hooks.push({ name, fn });
  api.config = { workspaceDir };
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const handler = hooks.find((entry) => entry.name === "before_dispatch" && entry.fn.name === "answerQuotedCriticalReply")?.fn;
  assert.equal(typeof handler, "function");

  const quoted = buildCriticalMessage({ id, shortRef: "9a099", type: "gesundheit", text: "x" }, { lang: "de" }).text;
  const cases = [
    // Telegram broadcast channel (OpenClaw sets event.isGroup = false)
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "command-owner", channel: "telegram", sessionKey: `agent:${agentId}:telegram:channel:-1001234567890` },
      context: { channelId: "telegram", accountId: "default", conversationId: "-1001234567890", senderId: "command-owner", sessionKey: `agent:${agentId}:telegram:channel:-1001234567890` },
    },
    // Untitled Telegram group (OpenClaw sets event.isGroup = false)
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "command-owner", channel: "telegram", sessionKey: `agent:${agentId}:telegram:group:-1009999999` },
      context: { channelId: "telegram", accountId: "default", conversationId: "-1009999999", senderId: "command-owner", sessionKey: `agent:${agentId}:telegram:group:-1009999999` },
    },
    // Telegram DM topic / direct-topic and foreign conversationId
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "command-owner", channel: "telegram", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "telegram", accountId: "default", conversationId: "command-owner:topic:42", senderId: "command-owner", sessionKey: `agent:${agentId}:main` },
    },
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "command-owner", channel: "telegram", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "telegram", accountId: "default", conversationId: "command-owner:direct-topic:42", senderId: "command-owner", sessionKey: `agent:${agentId}:main` },
    },
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "command-owner", channel: "telegram", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "telegram", accountId: "default", conversationId: "9999", senderId: "command-owner", sessionKey: `agent:${agentId}:main` },
    },
    // Discord channel with isGroup=false
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "command-owner", channel: "discord", sessionKey: `agent:${agentId}:discord:channel:12345` },
      context: { channelId: "discord", accountId: "default", conversationId: "12345", senderId: "command-owner", sessionKey: `agent:${agentId}:discord:channel:12345` },
    },
  ];
  for (const { event, context } of cases) {
    assert.equal(await handler(event, context), undefined, JSON.stringify(context));
  }
  const card = await readCard(pluginModule, baseDbPath, agentId, id);
  assert.ok(!card.confirmed, "card must remain unconfirmed after refused non-private quoted replies");
});

function criticalPayload(code, agent, id) {
  return [code, agent, Buffer.from(id.replaceAll("-", ""), "hex").toString("base64url")].join(":");
}

test("Telegram-Knöpfe unter einer Push-Karte nehmen an bzw. lehnen ab und schreiben das Ergebnis unter die Karte", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-button-agent";
  const acceptId = "d4563cc9-7611-4528-992a-075f8889a0a1";
  const rejectId = "e4563cc9-7611-4528-992a-075f8889a0b2";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id: acceptId, type: "beziehung", text: "Eva zieht um.", sourceMessageRole: "user" });
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id: rejectId, type: "person", text: "Erik mag Tee.", sourceMessageRole: "user" });
  const interactive = [];
  const api = createApi(baseDbPath);
  api.registerInteractiveHandler = (registration) => interactive.push(registration);
  api.config = {
    workspaceDir,
    // Wie live: Bindung nur ans Bot-Konto, dazu ein Platzhalter, der nicht zählt.
    bindings: [
      { agentId, match: { channel: "telegram", accountId: "default" } },
      { agentId, match: { channel: "telegram", accountId: "*" } },
    ],
  };
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const registration = interactive.find((entry) => entry.channel === "telegram" && entry.namespace === "plurc");
  assert.ok(registration, "the plugin registers a telegram handler for its buttons");

  const tap = (payload, overrides = {}) => {
    const edits = [];
    const token = payload.split(":").at(-1);
    const ref = Buffer.from(token, "base64url").toString("hex").slice(-5);
    const ctx = {
      channel: "telegram",
      accountId: "default",
      callbackId: `cb-${payload}`,
      conversationId: "55500111",
      senderId: "55500111",
      isGroup: false,
      isForum: false,
      auth: { isAuthorizedSender: true },
      callback: { data: `plurc:${payload}`, namespace: "plurc", payload, messageId: 7, chatId: "55500111", messageText: `Karte\nReferenz: ${ref}.${token}` },
      respond: {
        editMessage: async (params) => edits.push(params),
        editButtons: async () => {},
        clearButtons: async () => {},
        reply: async (params) => edits.push(params),
        deleteMessage: async () => {},
      },
      ...overrides,
    };
    return { ctx, edits };
  };

  const accept = tap(criticalPayload("A", agentId, acceptId));
  assert.deepEqual(await registration.handler(accept.ctx), { handled: true });
  assert.match(accept.edits[0].text, /✅ 9a0a1 hervorgehoben$/);
  assert.equal(accept.edits[0].buttons, undefined, "the buttons disappear");
  let card = await readCard(pluginModule, baseDbPath, agentId, acceptId);
  assert.ok(card.confirmed === true || card.confirmed === 1);
  assert.equal(card.type, "beziehung");

  const reject = tap(criticalPayload("R", agentId, rejectId));
  await registration.handler(reject.ctx);
  assert.match(reject.edits[0].text, /❌ 9a0b2 normale Erinnerung$/);
  card = await readCard(pluginModule, baseDbPath, agentId, rejectId);
  assert.equal(card.type, "note", "reject keeps the card as a normal note");

  // A second tap on an already decided card changes nothing and says so.
  const again = tap(criticalPayload("A", agentId, rejectId));
  await registration.handler(again.ctx);
  assert.match(again.edits[0].text, /⚠️ 9a0b2 nicht mehr offen$/);
  assert.equal((await readCard(pluginModule, baseDbPath, agentId, rejectId)).type, "note");

  // Unauthorized sender, a group, or another bot's account: nothing happens.
  for (const overrides of [
    { auth: { isAuthorizedSender: false } },
    { isGroup: true },
    { accountId: "bernhardine" },
    { conversationId: "9999" },
  ]) {
    const denied = tap(criticalPayload("A", agentId, acceptId), overrides);
    assert.deepEqual(await registration.handler(denied.ctx), { handled: true });
    assert.equal(denied.edits.length, 0, JSON.stringify(overrides));
  }
  // Foreign payloads in the namespace are left for other routing.
  assert.deepEqual(await registration.handler(tap("x:y").ctx), { handled: false });
});

test("mit criticalPush.buttons=false registriert das Plugin keine Knöpfe", async (t) => {
  const { baseDbPath } = withTempPaths(t);
  const pluginModule = await loadFreshPlugin();
  const interactive = [];
  const api = createApi(baseDbPath, { criticalPush: { enabled: true, buttons: false } });
  api.registerInteractiveHandler = (registration) => interactive.push(registration);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  assert.equal(interactive.filter((r) => r.namespace === "plurc").length, 0);
});

test("N15-1-7 critical button message update failures never log raw adapter error text", async (t) => {
  const { baseDbPath } = withTempPaths(t);
  const pluginModule = await loadFreshPlugin();
  const interactive = [];
  const warnings = [];
  const secret = "SECRET_CARD_BODY_N15_1_7";
  const api = createApi(baseDbPath, { criticalPush: { enabled: true, buttons: true } });
  api.config = { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }] };
  api.logger.warn = (msg) => warnings.push(String(msg));
  api.registerInteractiveHandler = (registration) => interactive.push(registration);
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const registration = interactive.find((entry) => entry.channel === "telegram" && entry.namespace === "plurc");
  assert.ok(registration);
  await registration.handler({
    channel: "telegram",
    accountId: "default",
    callbackId: "cb-err",
    conversationId: "55500111",
    senderId: "55500111",
    isGroup: false,
    isForum: false,
    auth: { isAuthorizedSender: true },
    callback: { data: "plurc:A:main:1FY8yXYRRSiZKgdfiImgoQ", namespace: "plurc", payload: "A:main:1FY8yXYRRSiZKgdfiImgoQ", messageId: 7, chatId: "55500111", messageText: secret },
    respond: {
      editMessage: async () => { throw new Error(`telegram rejected ${secret}`); },
      editButtons: async () => {},
      clearButtons: async () => {},
      reply: async () => {},
      deleteMessage: async () => {},
    },
  });
  assert.ok(warnings.some((line) => line.includes("button_update_failed")));
  assert.ok(warnings.every((line) => !line.includes(secret)));
});

test("N23-1-1 non-Telegram quoted critical replies under session.groupScope=main require positive direct-chat proof", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-reply-n23-1-1";
  const id = "a4563cc9-7611-4528-992a-075f8889a111";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "gesundheit", text: "Privat", sourceMessageRole: "user" });
  const hooks = [];
  // No allowedUserIds (single-owner default): previously fell through to isAuthorized -> private!
  const api = createApi(baseDbPath);
  api.on = (name, fn) => hooks.push({ name, fn });
  api.config = { workspaceDir };
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const handler = hooks.find((entry) => entry.name === "before_dispatch" && entry.fn.name === "answerQuotedCriticalReply")?.fn;
  assert.equal(typeof handler, "function");

  const quoted = buildCriticalMessage({ id, shortRef: "9a111", type: "gesundheit", text: "x" }, { lang: "de" }).text;
  const refused = [
    // Slack/Discord/Mattermost channel under session.groupScope="main" with isGroup=false
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "U_MEMBER", channel: "slack", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "slack", accountId: "default", conversationId: "C0123456", senderId: "U_MEMBER", sessionKey: `agent:${agentId}:main` },
    },
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "12345", channel: "discord", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "discord", accountId: "default", conversationId: "99887766", senderId: "12345", sessionKey: `agent:${agentId}:main` },
    },
    // before_agent_reply without isGroup on main session
    {
      event: { body: "akzeptieren", replyToBody: quoted, senderId: "12345", channel: "discord", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "discord", accountId: "default", conversationId: "user:12345", senderId: "12345", sessionKey: `agent:${agentId}:main` },
    },
    // Explicit non-direct chatType or channel: prefix even on direct session
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, chatType: "group", senderId: "12345", channel: "discord", sessionKey: `agent:${agentId}:discord:direct:12345` },
      context: { channelId: "discord", accountId: "default", conversationId: "12345", senderId: "12345", sessionKey: `agent:${agentId}:discord:direct:12345` },
    },
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "12345", channel: "discord", sessionKey: `agent:${agentId}:discord:direct:12345` },
      context: { channelId: "discord", accountId: "default", conversationId: "channel:99887766", senderId: "12345", sessionKey: `agent:${agentId}:discord:direct:12345` },
    },
    // N25-1-2: Telegram conversationId must strictly match /^[1-9]\d*$/ (reject 0, leading zero, @handle)
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "0", channel: "telegram", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "telegram", accountId: "default", conversationId: "0", senderId: "0", sessionKey: `agent:${agentId}:main` },
    },
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "0123", channel: "telegram", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "telegram", accountId: "default", conversationId: "0123", senderId: "0123", sessionKey: `agent:${agentId}:main` },
    },
    {
      event: { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "@alice", channel: "telegram", sessionKey: `agent:${agentId}:main` },
      context: { channelId: "telegram", accountId: "default", conversationId: "@alice", senderId: "@alice", sessionKey: `agent:${agentId}:main` },
    },
  ];
  for (const { event, context } of refused) {
    assert.equal(await handler(event, context), undefined, JSON.stringify(context));
  }
  let card = await readCard(pluginModule, baseDbPath, agentId, id);
  assert.ok(!card.confirmed, "card must stay unconfirmed after unproved non-Telegram quoted replies");

  // Proved Discord direct chat (explicit user:<id> with isGroup=false) still works.
  const ok = await handler(
    { body: "akzeptieren", replyToBody: quoted, isGroup: false, senderId: "12345", channel: "discord", sessionKey: `agent:${agentId}:main` },
    { channelId: "discord", accountId: "default", conversationId: "user:12345", senderId: "12345", sessionKey: `agent:${agentId}:main` },
  );
  assert.equal(ok?.handled, true);
  card = await readCard(pluginModule, baseDbPath, agentId, id);
  assert.ok(card.confirmed === true || card.confirmed === 1);
});

test("N23-1-4 handleCriticalButton normalizes accountId and checks isGroup===false and callback.chatId", async (t) => {
  const { baseDbPath, workspaceDir } = withTempPaths(t);
  installEmbeddingStub(t);
  const agentId = "critical-btn-n23-1-4";
  const id = "b4563cc9-7611-4528-992a-075f8889a114";
  const pluginModule = await loadFreshPlugin();
  await seedCriticalCard(pluginModule, baseDbPath, agentId, { id, type: "beziehung", text: "Test", sourceMessageRole: "user" });
  const interactive = [];
  const api = createApi(baseDbPath);
  api.registerInteractiveHandler = (registration) => interactive.push(registration);
  api.config = {
    workspaceDir,
    bindings: [{ agentId, match: { channel: "telegram", accountId: "Work Bot" } }],
  };
  pluginModule.default.register(api, { importRouting: async () => routingCapability });
  const registration = interactive.find((entry) => entry.channel === "telegram" && entry.namespace === "plurc");
  assert.ok(registration);

  const makeCtx = (overrides = {}) => {
    const edits = [];
    const payload = criticalPayload("A", agentId, id);
    return {
      edits,
      ctx: {
        channel: "telegram",
        accountId: "Work Bot",
        callbackId: "cb-n23",
        conversationId: "55500111",
        senderId: "55500111",
        isGroup: false,
        auth: { isAuthorizedSender: true },
        callback: { data: `plurc:${payload}`, namespace: "plurc", payload, messageId: 8, chatId: "55500111", messageText: "Karte\nReferenz: 9a114." + payload.split(":").at(-1) },
        respond: {
          editMessage: async (params) => edits.push(params),
          clearButtons: async () => {},
          reply: async (params) => edits.push(params),
        },
        ...overrides,
      },
    };
  };

  for (const overrides of [
    { isGroup: undefined },
    { callback: { data: "plurc:" + criticalPayload("A", agentId, id), namespace: "plurc", payload: criticalPayload("A", agentId, id), messageId: 8, chatId: "999999", messageText: "Karte" } },
    { conversationId: "-100123", senderId: "-100123", callback: { data: "plurc:" + criticalPayload("A", agentId, id), namespace: "plurc", payload: criticalPayload("A", agentId, id), messageId: 8, chatId: "-100123", messageText: "Karte" } },
    { conversationId: "55500111:topic:7", senderId: "55500111:topic:7", callback: { data: "plurc:" + criticalPayload("A", agentId, id), namespace: "plurc", payload: criticalPayload("A", agentId, id), messageId: 8, chatId: "55500111:topic:7", messageText: "Karte" } },
    { conversationId: "0", senderId: "0", callback: { data: "plurc:" + criticalPayload("A", agentId, id), namespace: "plurc", payload: criticalPayload("A", agentId, id), messageId: 8, chatId: "0", messageText: "Karte" } },
    { conversationId: "0123", senderId: "0123", callback: { data: "plurc:" + criticalPayload("A", agentId, id), namespace: "plurc", payload: criticalPayload("A", agentId, id), messageId: 8, chatId: "0123", messageText: "Karte" } },
    { conversationId: "command-owner", senderId: "command-owner", callback: { data: "plurc:" + criticalPayload("A", agentId, id), namespace: "plurc", payload: criticalPayload("A", agentId, id), messageId: 8, chatId: "command-owner", messageText: "Karte" } },
  ]) {
    const bad = makeCtx(overrides);
    assert.deepEqual(await registration.handler(bad.ctx), { handled: true });
    assert.equal(bad.edits.length, 0, JSON.stringify(overrides));
  }

  const ok = makeCtx({ accountId: "  WORK BOT  " });
  assert.deepEqual(await registration.handler(ok.ctx), { handled: true });
  assert.equal(ok.edits.length, 1);
  assert.match(ok.edits[0].text, /✅ 9a114 hervorgehoben$/);
});
