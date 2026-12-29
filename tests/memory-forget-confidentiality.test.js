/**
 * tests/memory-forget-confidentiality.test.js
 *
 * Regression tests for cross-chat confidentiality, foreign-chat deletion
 * authorization, and plaintext redaction in model-facing `memory_forget`.
 */

import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import plugin, { MemoryDB } from "../index.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { sha256TextVector } from "./helpers/text-vector.js";

const VECTOR_DIM = 384;
const OWNER_ID = "55500111";
const FOREIGN_USER_ID = "99887766";
const OWNER_DM_SESSION = `agent:conf-agent:telegram:default:direct:${OWNER_ID}`;
const FOREIGN_DM_SESSION = `agent:conf-agent:telegram:default:direct:${FOREIGN_USER_ID}`;
const GROUP_SESSION = "agent:conf-agent:telegram:group:-1005551234";

const textVector = (text) => sha256TextVector(text, VECTOR_DIM);

function makeMockApi(baseDbPath, overrides = {}) {
  const noop = () => {};
  return {
    pluginConfig: {
      security: { requireModelDestructiveConfirmation: false }, // exercise direct-mode tombstones
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
      forgetThreshold: 0.85,
      autoCapture: false,
      autoRecall: false,
      merging: { enabled: false },
      obsidianBridge: { enabled: false },
      neo: { enabled: false },
      gc: { enabled: false },
      recall: {
        contextWeighting: {
          enabled: true,
          owners: { "conf-agent": [`telegram:${OWNER_ID}`] },
        },
      },
      ...overrides,
    },
    config: {
      channels: {
        telegram: {
          allowFrom: [OWNER_ID],
        },
      },
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    resolvePath: (path) => path,
    registerCommand: noop,
    registerTool(factory) { this._toolFactory = factory; },
    registerService: noop,
    on: noop,
  };
}

describe("memory_forget cross-chat confidentiality & deletion authorization", () => {
  let api;
  let testRoot;
  let baseDbPath;
  let workspaceDir;
  let openclawHome;
  let originalOpenClawHome;
  let originalEmbedQuery;
  let originalEmbedPassage;

  before(() => {
    testRoot = makeTempDir("plur1bus-forget-conf-");
    baseDbPath = join(testRoot, "db");
    workspaceDir = join(testRoot, "ws");
    openclawHome = join(testRoot, "openclaw-home");
    mkdirSync(baseDbPath);
    mkdirSync(workspaceDir);
    mkdirSync(openclawHome);
    originalOpenClawHome = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = openclawHome;
    originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    originalEmbedPassage = LocalTransformersEmbeddingProvider.prototype.embedPassage;
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async function (text) { return textVector(text); };
    LocalTransformersEmbeddingProvider.prototype.embedPassage = async function (text) { return textVector(text); };
    api = makeMockApi(baseDbPath);
    plugin.register(api);
  });

  after(() => {
    LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
    LocalTransformersEmbeddingProvider.prototype.embedPassage = originalEmbedPassage;
    if (originalOpenClawHome === undefined) delete process.env.OPENCLAW_HOME;
    else process.env.OPENCLAW_HOME = originalOpenClawHome;
    rmSync(testRoot, { recursive: true, force: true });
  });

  function forgetToolFor(ctx) {
    return api._toolFactory({ agentId: "conf-agent", workspaceDir, ...ctx })
      .find((t) => t.name === "memory_forget");
  }

  async function seedRow(row) {
    const db = new MemoryDB(join(baseDbPath, "conf-agent"), VECTOR_DIM);
    await db.init();
    try {
      await db.store({
        id: row.id || randomUUID(),
        text: row.text,
        summary: row.text,
        origin: row.origin ?? "dm",
        sessionKey: row.sessionKey ?? "",
        sensitivity: row.sensitivity ?? "",
        sensitivitySource: row.sensitivitySource ?? "",
        vector: row.vector || textVector(row.text),
        importance: 0.7,
        category: "fact",
        createdAt: Date.now(),
        storedBy: "conf-agent",
        agentId: "conf-agent",
        workspaceKey: workspaceDir,
        scope: "agent-private",
        status: row.status || "active",
        memoryKind: row.memoryKind || "memory",
        reminderStatus: row.reminderStatus || "",
      });
    } finally {
      await db.shutdown();
    }
  }

  async function readMemory(id) {
    const db = new MemoryDB(join(baseDbPath, "conf-agent"), VECTOR_DIM);
    await db.init();
    try {
      return await db.getById(id);
    } finally {
      await db.shutdown();
    }
  }

  it("blocks group chat from discovering, disclosing, or tombstoning confidential owner DM memories across all paths", async () => {
    const secretId = randomUUID();
    const secretText = `private medical diagnosis secret ${randomUUID()}`;
    await seedRow({
      id: secretId,
      text: secretText,
      origin: "dm",
      sessionKey: OWNER_DM_SESSION,
      sensitivity: "confidential",
      sensitivitySource: "rules",
    });

    const groupForget = forgetToolFor({
      sessionKey: GROUP_SESSION,
      chatKind: "group",
      messageChannel: "telegram",
      agentAccountId: "default",
      requesterSenderId: FOREIGN_USER_ID,
    });

    // 1. Direct UUID lookup
    const byId = await groupForget.execute("grp-id", { memoryId: secretId });
    assert.equal(byId.content[0].text, "No matching memory found.");
    assert.doesNotMatch(JSON.stringify(byId), new RegExp(secretId));
    assert.doesNotMatch(JSON.stringify(byId), /medical diagnosis/);

    // 2. Single-match semantic query
    const byQuery = await groupForget.execute("grp-query", { query: secretText });
    assert.equal(byQuery.content[0].text, "No matching memory found.");
    assert.doesNotMatch(JSON.stringify(byQuery), /medical diagnosis/);

    // 3. Multi-match semantic query (seed a second confidential DM memory with identical vector)
    const secretId2 = randomUUID();
    await seedRow({
      id: secretId2,
      text: `second private secret ${randomUUID()}`,
      origin: "dm",
      sessionKey: OWNER_DM_SESSION,
      sensitivity: "",
      vector: textVector(secretText),
    });
    const byMultiQuery = await groupForget.execute("grp-multi", { query: secretText });
    assert.equal(byMultiQuery.content[0].text, "No matching memory found.");
    assert.doesNotMatch(JSON.stringify(byMultiQuery), /second private secret/);

    // Memory remains active and untouched
    assert.equal((await readMemory(secretId)).status, "active");
    assert.equal((await readMemory(secretId2)).status, "active");

    // 4. Deleted-record audit recovery from group context cannot discover owner DM tombstones
    const deletedSecretId = randomUUID();
    const deletedSecretText = `already deleted owner secret ${randomUUID()}`;
    await seedRow({
      id: deletedSecretId,
      text: deletedSecretText,
      origin: "dm",
      sessionKey: OWNER_DM_SESSION,
      sensitivity: "confidential",
      status: "deleted",
    });
    const byRecovery = await groupForget.execute("grp-recovery", { query: deletedSecretText });
    assert.equal(byRecovery.content[0].text, "No matching memory found.");
    assert.doesNotMatch(JSON.stringify(byRecovery), new RegExp(deletedSecretId));
  });

  it("blocks non-owner DM and sessionless callers from deleting owner private-DM or legacy DM memories", async () => {
    const ownerMemId = randomUUID();
    const ownerMemText = `owner private vault key ${randomUUID()}`;
    await seedRow({
      id: ownerMemId,
      text: ownerMemText,
      origin: "dm",
      sessionKey: OWNER_DM_SESSION,
      sensitivity: "normal",
      sensitivitySource: "llm",
    });

    const legacyDmId = randomUUID();
    const legacyDmText = `legacy owner note ${randomUUID()}`;
    await seedRow({
      id: legacyDmId,
      text: legacyDmText,
      origin: "dm",
      sessionKey: "",
    });

    const foreignDmForget = forgetToolFor({
      sessionKey: FOREIGN_DM_SESSION,
      chatKind: "direct",
      messageChannel: "telegram",
      agentAccountId: "default",
      requesterSenderId: FOREIGN_USER_ID,
    });
    assert.equal((await foreignDmForget.execute("f-1", { memoryId: ownerMemId })).content[0].text, "No matching memory found.");
    assert.equal((await foreignDmForget.execute("f-2", { query: ownerMemText })).content[0].text, "No matching memory found.");
    assert.equal((await foreignDmForget.execute("f-3", { memoryId: legacyDmId })).content[0].text, "No matching memory found.");

    // Sessionless caller fails closed on chat-bound AND legacy DM records
    const sessionlessForget = forgetToolFor({});
    assert.equal((await sessionlessForget.execute("s-1", { memoryId: ownerMemId })).content[0].text, "No matching memory found.");
    assert.equal((await sessionlessForget.execute("s-2", { memoryId: legacyDmId })).content[0].text, "No matching memory found.");
    assert.equal((await sessionlessForget.execute("s-3", { query: legacyDmText })).content[0].text, "No matching memory found.");

    assert.equal((await readMemory(ownerMemId)).status, "active");
    assert.equal((await readMemory(legacyDmId)).status, "active");
  });

  for (const byId of [false, true]) it("N52-2-2 keep pending reminders out of memory_forget, byId=" + byId, async () => {
    const id = randomUUID();
    const text = "Upcoming appointment " + id;
    await seedRow({ id, text, sessionKey: OWNER_DM_SESSION, memoryKind: "reminder", reminderStatus: "pending" });
    const tool = forgetToolFor({ sessionKey: OWNER_DM_SESSION, chatKind: "direct", messageChannel: "telegram",
      agentAccountId: "default", requesterSenderId: OWNER_ID });
    const res = await tool.execute("keep-reminder", byId ? { memoryId: id } : { query: text });
    assert.equal(res.content[0].text, "No matching memory found.");
    assert.equal((await readMemory(id)).status, "active");
  });

  it("N52-2-10 read past 25 expired candidates before attempting audit recovery", async t => {
    const id = randomUUID();
    const text = "Meeting records " + id;
    await seedRow({ id, text, sessionKey: OWNER_DM_SESSION });
    const card = await readMemory(id);
    const rows = Array.from({ length: 25 }, () => ({ ...card, id: randomUUID(), expiresAt: 1 }));
    rows.push(card);
    t.mock.method(MemoryDB.prototype, "search", async (_vector, limit) =>
      rows.slice(0, limit).map(entry => ({ entry, score: 1 })));
    const tool = forgetToolFor({ sessionKey: OWNER_DM_SESSION, chatKind: "direct", messageChannel: "telegram",
      agentAccountId: "default", requesterSenderId: OWNER_ID });
    const res = await tool.execute("forget-current", { query: text });
    assert.equal(res.content[0].text, "Forgotten: " + id + " (tombstoned).");
  });

  it("allows verified owner DM to delete own memories without leaking raw text and logs trusted principal in audit", async () => {
    const singleId = randomUUID();
    const singleText = `sensitive owner note ${randomUUID()}`;
    await seedRow({
      id: singleId,
      text: singleText,
      origin: "dm",
      sessionKey: OWNER_DM_SESSION,
      sensitivity: "confidential",
    });

    const multiAnchor = `multi match owner note ${randomUUID()}`;
    const multiId1 = randomUUID();
    const multiId2 = randomUUID();
    await seedRow({
      id: multiId1,
      text: `${multiAnchor} alpha`,
      origin: "dm",
      sessionKey: OWNER_DM_SESSION,
      vector: textVector(multiAnchor),
    });
    await seedRow({
      id: multiId2,
      text: `${multiAnchor} beta`,
      origin: "dm",
      sessionKey: OWNER_DM_SESSION,
      vector: textVector(multiAnchor),
    });

    const ownerForget = forgetToolFor({
      sessionKey: OWNER_DM_SESSION,
      chatKind: "direct",
      messageChannel: "telegram",
      agentAccountId: "default",
      requesterSenderId: OWNER_ID,
    });

    // Multi-match response returns IDs + safe disambiguation metadata — never raw memory text
    const multiRes = await ownerForget.execute("own-multi", { query: multiAnchor });
    assert.match(multiRes.content[0].text, /Found 2 candidates\. Specify memoryId:/);
    assert.match(multiRes.content[0].text, new RegExp(`${multiId1} \\(\\d{4}-\\d{2}-\\d{2}, fact`));
    assert.match(multiRes.content[0].text, new RegExp(`${multiId2} \\(\\d{4}-\\d{2}-\\d{2}, fact`));
    assert.doesNotMatch(multiRes.content[0].text, /multi match owner note/);

    // Single-match response returns authorized ID only — never raw memory text
    const singleRes = await ownerForget.execute("own-single", { query: singleText });
    assert.equal(singleRes.content[0].text, `Forgotten: ${singleId} (tombstoned).`);
    assert.doesNotMatch(singleRes.content[0].text, /sensitive owner note/);
    assert.equal((await readMemory(singleId)).status, "deleted");

    // Audit log preserves trusted principal and chat kind without content
    const auditPath = join(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
    assert.ok(existsSync(auditPath));
    const events = readFileSync(auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const evt = events.find((e) => e.memoryId === singleId && e.result === "committed");
    assert.ok(evt);
    assert.equal(evt.chatKind, "direct");
    assert.match(evt.actorPrincipal, /^user:v1:[a-f0-9]{64}$/);
    assert.equal(evt.text, undefined);
    assert.equal(evt.card, undefined);
  });

  it("N60-F-1 a lone hit that the query does not name is offered, not forgotten", async () => {
    const id = randomUUID();
    const query = "Rasenmäher " + randomUUID();
    await seedRow({ id, text: "Garagentor: Code 4711", sessionKey: OWNER_DM_SESSION, vector: textVector(query) });
    const tool = forgetToolFor({ sessionKey: OWNER_DM_SESSION, chatKind: "direct", messageChannel: "telegram",
      agentAccountId: "default", requesterSenderId: OWNER_ID });
    const offered = await tool.execute("lone-hit", { query });
    assert.match(offered.content[0].text, new RegExp(`^Found 1 candidates\\. Specify memoryId:\\n${id}`));
    assert.equal((await readMemory(id)).status, "active");
    assert.match((await tool.execute("by-id", { memoryId: id })).content[0].text, /forgotten \(tombstoned\)/);
    const deleted = await tool.execute("lone-deleted-hit", { query });
    assert.equal(deleted.content[0].text, `Found 1 already-forgotten candidates. Specify memoryId:\n${id}`);
  });

  it("enforces recall confidentiality for foreign group memories even in verified owner DM", async () => {
    const confGroupId = randomUUID();
    const normalGroupId = randomUUID();
    await seedRow({
      id: confGroupId,
      text: `confidential group discussion ${randomUUID()}`,
      origin: "group",
      sessionKey: GROUP_SESSION,
      sensitivity: "confidential",
      sensitivitySource: "rules",
    });
    await seedRow({
      id: normalGroupId,
      text: `banal group logistics ${randomUUID()}`,
      origin: "group",
      sessionKey: GROUP_SESSION,
      sensitivity: "banal",
      sensitivitySource: "llm",
    });

    const ownerForget = forgetToolFor({
      sessionKey: OWNER_DM_SESSION,
      chatKind: "direct",
      messageChannel: "telegram",
      agentAccountId: "default",
      requesterSenderId: OWNER_ID,
    });

    // Confidential foreign group row is still denied
    assert.equal((await ownerForget.execute("own-conf-grp", { memoryId: confGroupId })).content[0].text, "No matching memory found.");
    assert.equal((await readMemory(confGroupId)).status, "active");

    // Non-confidential group row is allowed in verified owner DM
    assert.match((await ownerForget.execute("own-norm-grp", { memoryId: normalGroupId })).content[0].text, /forgotten \(tombstoned\)/i);
    assert.equal((await readMemory(normalGroupId)).status, "deleted");
  });

  it("respects security.allowModelDestructiveMemoryOps=false even for verified owner DM", async () => {
    const disabledApi = makeMockApi(baseDbPath, {
      security: { allowModelDestructiveMemoryOps: false },
    });
    plugin.register(disabledApi);
    const forgetTool = disabledApi._toolFactory({
      agentId: "conf-agent",
      workspaceDir,
      sessionKey: OWNER_DM_SESSION,
      chatKind: "direct",
      messageChannel: "telegram",
      agentAccountId: "default",
      requesterSenderId: OWNER_ID,
    }).find((t) => t.name === "memory_forget");

    const res = await forgetTool.execute("disabled-own", { memoryId: randomUUID() });
    assert.match(res.content[0].text, /allowModelDestructiveMemoryOps=true/);
  });

  it("finds authorized same-chat hit behind >5 unauthorized foreign-DM hits via expanded pre-filter limit", async () => {
    const sharedTopic = `shared query topic beyond five ${randomUUID()}`;
    const sharedVec = textVector(sharedTopic);
    for (let i = 0; i < 6; i++) {
      await seedRow({
        id: randomUUID(),
        text: `foreign private row ${i} ${sharedTopic}`,
        origin: "dm",
        sessionKey: FOREIGN_DM_SESSION,
        sensitivity: "confidential",
        vector: sharedVec,
      });
    }
    const ownId = randomUUID();
    await seedRow({
      id: ownId,
      text: `owner target row ${sharedTopic}`,
      origin: "dm",
      sessionKey: OWNER_DM_SESSION,
      vector: sharedVec,
    });

    const ownerForget = forgetToolFor({
      sessionKey: OWNER_DM_SESSION,
      chatKind: "direct",
      messageChannel: "telegram",
      agentAccountId: "default",
      requesterSenderId: OWNER_ID,
    });
    const res = await ownerForget.execute("beyond-five", { query: sharedTopic });
    assert.equal(res.content[0].text, `Forgotten: ${ownId} (tombstoned).`);
    assert.equal((await readMemory(ownId)).status, "deleted");
  });
});
