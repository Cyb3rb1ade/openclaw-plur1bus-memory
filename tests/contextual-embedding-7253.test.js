// 7.25.3: kontextuelle Einbettung konsistent (Kopf speichern, Re-Embedding, Graph, Gruppenmodus, Lead-Filter, Config).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it, before } from "node:test";
import { fileURLToPath } from "node:url";
import * as lancedb from "@lancedb/lancedb";

import { createTurnCapture, deriveTurnContextLead } from "../engine/capture/capture-turn.js";
import * as et from "../lib/embedding-text.js";
import { groupSpeakerBody } from "../lib/group-speaker-context.js";
import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { stableNonVectorRowHash } from "../lib/reembedding/lance-backend.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { planCleanReembed, runCli } from "../scripts/reembed-clean.mjs";
import { recommendedProfile } from "../lib/setup/feature-profiles.js";
import { dashboardSetting } from "../lib/dashboard-settings.js";
import { generateSummary } from "../lib/text-utils.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const HEADER = "[Context: User: Anna Schmidt prüft den Vertrag]";

describe("embeddingTextForStoredMode mit Kontextkopf", () => {
  it("mit Kopf: Kopf plus bereinigter Text, Modus bleibt", () => {
    const r = et.embeddingTextForStoredMode("Ähm, bis Freitag bitte", "clean-v2-contextual", { contextHeader: HEADER });
    assert.equal(r.text, `${HEADER}\nbis Freitag bitte`);
    assert.equal(r.mode, "clean-v2-contextual");
  });
  it("ohne Kopf: Herabstufung auf den Nicht-Kontext-Modus", () => {
    assert.deepEqual(et.embeddingTextForStoredMode("Ähm, bis Freitag", "clean-v2-contextual"), { text: "bis Freitag", mode: "clean-v1" });
    assert.equal(et.embeddingTextForStoredMode("Ähm, bis Freitag", "clean-v2-contextual-nospeaker").mode, "clean-v1-nospeaker");
  });
  it("Gruppenmodus bleibt erhalten, mit und ohne Kopf", () => {
    const text = "Ada in „Build team“: Ähm, der Release kommt";
    const withHeader = et.embeddingTextForStoredMode(text, "clean-v2-group-contextual", { contextHeader: HEADER });
    assert.equal(withHeader.mode, "clean-v2-group-contextual");
    assert.equal(withHeader.text, `${HEADER}\nAda in „Build team“: der Release kommt`);
    assert.equal(et.embeddingTextForStoredMode(text, "clean-v2-group-contextual").mode, "clean-v2-group");
    assert.equal(et.embeddingTextForStoredMode(text, "clean-v2-group-contextual-nospeaker").mode, "clean-v2-group-nospeaker");
    // Altzeile: contextual-Etikett, aber Text trägt den Gruppenkopf.
    assert.equal(et.embeddingTextForStoredMode(text, "clean-v2-contextual").mode, "clean-v2-group");
  });
  it("mit Kopf entscheidet nur das Etikett über den Gruppenmodus (kein Präfix-Raten)", () => {
    const text = "Ada in „Build team“: Ähm, der Release kommt";
    const r = et.embeddingTextForStoredMode(text, "clean-v2-contextual", { contextHeader: HEADER });
    assert.equal(r.mode, "clean-v2-contextual");
  });
  it("applyContextualEmbeddingHeader macht aus Gruppen-Basis einen Gruppen-Kontextmodus", () => {
    const base = et.prepareEmbeddingText("Ada in „Build team“: Der Release kommt", { enabled: true, stripSpeaker: false }, true);
    assert.equal(base.mode, "clean-v2-group");
    assert.equal(et.applyContextualEmbeddingHeader(base, HEADER, { stripSpeaker: false }).mode, "clean-v2-group-contextual");
    const raw = et.prepareEmbeddingText("x", { enabled: false });
    assert.equal(et.applyContextualEmbeddingHeader(raw, HEADER, {}), raw, "raw bekommt keinen Kopf");
  });
  it("groupSpeakerBody erkennt Gruppenkörper auch im Kontextmodus", () => {
    const row = { origin: "group", embeddingTextMode: "clean-v2-group-contextual", text: "Ada in „Build team“: Frage" };
    assert.equal(groupSpeakerBody(row), "Frage");
  });
  it("jeder Modus wird idempotent behandelt", () => {
    for (const mode of [...et.EMBEDDING_TEXT_MODES, ...et.CONTEXTUAL_EMBEDDING_TEXT_MODES]) {
      const a = et.embeddingTextForStoredMode("Ada in „Build team“: Ähm, Hallo Welt", mode, { contextHeader: HEADER });
      const b = et.embeddingTextForStoredMode("Ada in „Build team“: Ähm, Hallo Welt", a.mode, { contextHeader: HEADER });
      assert.equal(b.mode, a.mode, mode);
    }
  });
  it("reembeddedModeForRow stuft nur Kontextzeilen ohne Kopf herab", () => {
    assert.equal(et.reembeddedModeForRow({ embeddingTextMode: "clean-v2-contextual", text: "abc def" }), "clean-v1");
    assert.equal(et.reembeddedModeForRow({ embeddingTextMode: "clean-v2-contextual", text: "abc def", embeddingContextHeader: HEADER }), "clean-v2-contextual");
    assert.equal(et.reembeddedModeForRow({ embeddingTextMode: "clean-v1", text: "abc" }), "clean-v1");
  });
});

const GROUP_SESSION = "agent:main:telegram:group:-123:topic:7";
const DM_SESSION = "agent:main:telegram:direct:42";
const msg = (content, metadata, role = "user", extra = {}) => ({ role, content, __openclaw: metadata, ...extra });

async function capture(messages, { sessionKey = DM_SESSION, contextual = true } = {}) {
  const rows = [];
  const embedded = [];
  const db = {
    search: async () => [],
    findCaptureRowsBySourceMessageId: async () => [],
    store: async (row) => rows.push(row),
    update: async () => {},
  };
  const handler = createTurnCapture({
    cfg: {},
    host: {
      logger: { info() {}, debug() {}, warn() {} },
      config: () => ({ agents: { list: [{ id: "main", name: "Pilot" }] } }),
    },
    pool: { withDb: async (_a, work) => work(db) },
    runtimeScheduler: { enqueueCapture: async (_a, _o, work) => work() },
    workspacePolicyGuard: { automatic: () => ({ allowed: true }) },
    embeddingCleanTextCfg: { enabled: true, stripSpeaker: false, ...(contextual ? { contextual: true } : {}) },
    embeddings: { embed: async (text) => { embedded.push(text); return [0, 1]; } },
    epistemicCutoffBoot: { ok: true },
    classifyEmotionForStore: async () => ({ emotion: {}, emotionStatus: "final" }),
    emotionalPool: { snapshot: () => ({}) },
    generateSummary,
    summaryMaxWords: 2,
    runSpeakerProposalPipeline: async () => {},
    getNeoStore: () => ({ readHooks: () => ({ agent_end: { lastProcessedMessageCount: messages.length } }) }),
    textSuggestsGroupOrigin: () => false,
    waitForTimeoutSettlement: async () => ({ status: "fulfilled" }),
  });
  await handler(
    { success: true, runId: "r1", messages },
    { agentId: "main", sessionKey, senderId: "current", senderName: "Current sender" },
    { incognitoClassified: true, agentContext: { origin: "user" }, memoryCtx: { agentId: "main" } },
  );
  return { rows, embedded };
}

const M1 = "Anna Schmidt prüft morgen den neuen Cloud-Vertrag mit dem Anbieter.";
const M2 = "Verstanden, ich notiere den Termin und erinnere rechtzeitig daran.";
const M3 = "bis Freitag soll die Prüfung abgeschlossen sein, danke dir.";

describe("Capture: Kopf speichern, Graph ohne Kopf", () => {
  it("speichert Kopf und Version, Etikett und Vektor-Eingabe passen zur Neu-Einbettung", async () => {
    const { rows, embedded } = await capture([msg(M1), msg(M2, undefined, "assistant"), msg(M3)]);
    const row = rows.find((r) => r.text === M3);
    assert.ok(row.embeddingContextHeader.startsWith("["), "Kopf gespeichert");
    assert.equal(row.embeddingContextVersion, et.EMBEDDING_CONTEXT_VERSION);
    assert.equal(row.embeddingTextMode, "clean-v2-contextual");
    for (const r of rows) {
      const again = et.embeddingTextForStoredMode(r.text, r.embeddingTextMode, { contextHeader: r.embeddingContextHeader });
      assert.ok(embedded.includes(again.text), `Neu-Einbettung reproduziert die Capture-Eingabe: ${r.text.slice(0, 20)}`);
      assert.equal(again.mode, r.embeddingTextMode);
    }
  });
  it("Graph-Extraktion sieht nur den Zeilentext", async () => {
    const { rows } = await capture([msg(M1), msg(M2, undefined, "assistant"), msg(M3)]);
    const row = rows.find((r) => r.text === M3);
    assert.ok(row.embeddingContextHeader.includes("Anna Schmidt"), "Kopf trägt den Namen");
    assert.ok(!JSON.stringify([row.people, row.entities, row.topics]).toLowerCase().includes("anna"));
  });
  it("Schalter aus: keine neuen Felder, Eingabe ist der bereinigte Text", async () => {
    const { rows, embedded } = await capture([msg(M1), msg(M3)], { contextual: false });
    for (const r of rows) {
      assert.ok(!("embeddingContextHeader" in r));
      assert.equal(r.embeddingTextMode, "clean-v1");
    }
    assert.ok(embedded.includes(M3));
  });
  it("Gruppenzeile behält den Gruppenmodus im Kontextmodus", async () => {
    const { rows, embedded } = await capture([
      msg("Wir planen den Release für nächste Woche gemeinsam im Team."),
      msg("Der Release braucht noch ein finales Review.", { senderName: "Ada", requesterOrigin: { groupChannel: "Build team" } }),
    ], { sessionKey: GROUP_SESSION });
    const row = rows.find((r) => r.text.includes("finales Review"));
    assert.equal(row.embeddingTextMode, "clean-v2-group-contextual");
    const again = et.embeddingTextForStoredMode(row.text, row.embeddingTextMode, { contextHeader: row.embeddingContextHeader });
    assert.ok(embedded.includes(again.text));
  });
});

describe("Parent-Lead nur aus capture-fähigem Text", () => {
  const target = msg("Ja, genau so machen wir das dann auch.");
  const lead = (...prev) => deriveTurnContextLead([...prev, target], target);
  it("verwirft eingespielten Kontext, Vertrauliches, fremde Sitzungen und Kurztexte", () => {
    assert.equal(lead(msg("<relevant-memories>Anna Schmidt mag Tee und Kaffee am Morgen</relevant-memories>")), "");
    assert.equal(lead(msg("Mein Passwort ist hunter2secret99, bitte nicht weitergeben.")), "");
    assert.equal(lead(msg("Bitte das Thema vom anderen Chat weiterführen und prüfen.", undefined, "user", { provenance: { kind: "inter_session" } })), "");
    assert.equal(lead(msg("ok danke dir")), "");
  });
  it("übernimmt normalen Text", () => {
    assert.match(lead(msg(M1)), /^User: Anna Schmidt/);
  });
  it("kein Durchsickern in den gespeicherten Kopf", async () => {
    const { rows } = await capture([msg("Mein Passwort ist hunter2secret99, bitte nicht weitergeben."), msg(M3)]);
    const row = rows.find((r) => r.text === M3);
    assert.ok(!(row.embeddingContextHeader || "").includes("hunter2"));
  });
});

const ROWS = [
  { id: "11111111-1111-4111-8111-111111111111", text: "Ähm, bis Freitag bitte", status: "active", vector: [1, 0, 0], embeddingTextMode: "clean-v2-contextual", embeddingContextHeader: HEADER, embeddingContextVersion: 1 },
  { id: "22222222-2222-4222-8222-222222222222", text: "Ähm, ohne Kopf geschrieben", status: "active", vector: [0, 1, 0], embeddingTextMode: "clean-v2-contextual", embeddingContextHeader: "", embeddingContextVersion: 0 },
  { id: "33333333-3333-4333-8333-333333333333", text: "Ada in „Build team“: Ähm, Gruppe ohne Kopf", status: "active", vector: [0, 0, 1], embeddingTextMode: "clean-v2-group-contextual-nospeaker" },
];
const srcFp = normalizeEmbeddingFingerprint({ provider: "local-transformers", model: "s", revision: "r", dimensions: 3 }, []);
const tgtFp = normalizeEmbeddingFingerprint({ provider: "openai", model: "t", dimensions: 4 }, []);

describe("Re-Embedding-Koordinator", () => {
  it("bettet mit gespeichertem Kopf ein und stuft Zeilen ohne Kopf herab", async () => {
    const target = new Map();
    const backend = {
      async inventoryActiveGeneration() {
        return [{ generation: "g-a", configRevision: "c", fingerprint: srcFp, tables: [{ tableId: "a/memories", version: "v1", rowCount: ROWS.length, estimatedBytes: 1000, dimensions: 3 }] }];
      },
      async createQuarantinedGeneration() {},
      async describeGeneration() { return { generation: "g-t", dimensions: 4 }; },
      async readSourceBatch(_t, { offset, limit }) { return ROWS.slice(offset, offset + limit); },
      async writeTargetBatch(_g, _t, rows) { for (const r of rows) target.set(r.id, structuredClone(r)); return { added: rows.length, existing: 0 }; },
      async readBackTargetRows(_g, _t, ids) { return ids.flatMap((id) => target.has(id) ? [structuredClone(target.get(id))] : []); },
      async validateGeneration() { return { tables: 1, rows: target.size, dimensions: 4 }; },
      async close() {},
    };
    const embedded = [];
    const coordinator = createReembeddingCoordinator({
      stateStore: createMigrationStateStore({ stateRoot: makeTempDir("plur1bus-ctx-"), now: () => 1_000 }),
      backend,
      createTargetProvider: async () => ({ async embedBatch(texts) { embedded.push(...texts); return texts.map(() => [0, 1, 2, 3]); }, async shutdown() {} }),
      plannerDependencies: { now: () => 1_000, randomBytes: () => Buffer.alloc(32, 8), statDisk: async () => ({ freeBytes: 1_000_000 }), probeTargetProvider: async () => [0, 1, 2, 3] },
      runValidationProbes: async () => ({ semanticRecall: true }),
    });
    const planned = await coordinator.plan({ id: "m-ctx", targetGeneration: "g-t", target: { fingerprint: tgtFp } });
    let state = await coordinator.apply({ id: planned.record.id, token: planned.confirmation.token });
    while (state.state === "running") state = await coordinator.resume({ id: planned.record.id, token: planned.confirmation.token });
    assert.deepEqual(embedded, [`${HEADER}\nbis Freitag bitte`, "ohne Kopf geschrieben", "Ada in „Build team“: Gruppe ohne Kopf"]);
    assert.equal(target.get(ROWS[0].id).embeddingTextMode, "clean-v2-contextual");
    assert.equal(target.get(ROWS[1].id).embeddingTextMode, "clean-v1");
    assert.equal(target.get(ROWS[2].id).embeddingTextMode, "clean-v2-group-nospeaker");
    for (const row of ROWS) assert.equal(stableNonVectorRowHash(target.get(row.id)), stableNonVectorRowHash(row), "Hash source/copy gleich");
    await coordinator.shutdown();
  });
});

describe("scripts/reembed-clean.mjs --include-contextual", () => {
  it("plan: Kopf bleibt, ohne Kopf wird herabgestuft", () => {
    const plan = planCleanReembed(ROWS, { stripSpeaker: false });
    assert.equal(plan.contextualKept, 1);
    assert.equal(plan.contextualDowngraded, 2);
    assert.deepEqual(plan.reembed.map((r) => r.mode), ["clean-v1", "clean-v2-group-nospeaker"]);
  });
  it("apply: schreibt Vektor und herabgestuftes Etikett, Zeile mit Kopf bleibt", async () => {
    const dir = makeTempDir("plur1bus-ctx-apply-");
    const db = await lancedb.connect(join(dir, "main"));
    const base = { vector: [0.1, 0.2, 0.3, 0.4], status: "active", category: "fact", createdAt: 1_700_000_000_000n, importance: 0.5 };
    await db.createTable("memories", ROWS.slice(0, 2).map((r) => ({ ...base, id: r.id, text: r.text, embeddingTextMode: r.embeddingTextMode, embeddingContextHeader: r.embeddingContextHeader, embeddingContextVersion: r.embeddingContextVersion })));
    const calls = [];
    let out = "";
    const code = await runCli(["--agent", "main", "--apply", "--include-contextual", "--base", dir, "--openclaw-home", makeTempDir("plur1bus-ctx-h-"), "--workspace-dir", makeTempDir("plur1bus-ctx-w-"), "--out", makeTempDir("plur1bus-ctx-o-"), "--min-interval-ms", "0", "--min-cosine", "0", "--json"], {
      stdout: { write: (s) => { out += s; } }, stderr: { write() {} },
      gatewayState: () => ({ systemd: "inactive", processes: [], running: false }),
      createEmbedder: async () => ({ model: "fake", dimensions: 4, embedBatch: async (t) => { calls.push(...t); return t.map(() => [0.4, 0.3, 0.2, 0.1]); } }),
    });
    assert.equal(code, 0, out);
    assert.deepEqual(calls, ["ohne Kopf geschrieben"]);
    const rows = new Map((await (await db.openTable("memories")).query().toArray()).map((r) => [r.id, r]));
    assert.equal(rows.get(ROWS[0].id).embeddingTextMode, "clean-v2-contextual");
    assert.equal(rows.get(ROWS[1].id).embeddingTextMode, "clean-v1");
    assert.equal(rows.get(ROWS[1].id).text, ROWS[1].text);
  });
});

describe("Config-Auflösung und Schema-Konsistenz", () => {
  it("contextual gilt nur bei ausdrücklichem true", () => {
    assert.equal(et.resolveEmbeddingCleanTextConfig(undefined).contextual, undefined);
    assert.equal(et.resolveEmbeddingCleanTextConfig({}).contextual, undefined);
    assert.equal(et.resolveEmbeddingCleanTextConfig({ contextual: true }).contextual, true);
  });
  it("Schema, Manifest, Dashboard und Profil behaupten keinen Default true", () => {
    const schema = JSON.parse(readFileSync(join(root, "engine/config/engine-config.schema.json"), "utf8"));
    const node = schema.properties.embedding.properties.cleanText.properties.contextual;
    assert.equal(node.default, undefined);
    assert.match(node.description, /mixed index/);
    assert.doesNotMatch(node.description, /Default true/);
    const manifest = JSON.parse(readFileSync(join(root, "openclaw.plugin.json"), "utf8"));
    assert.equal(manifest.configSchema.properties.embedding.properties.cleanText.properties.contextual.default, undefined);
    assert.equal(dashboardSetting("embedding.cleanText.contextual").defaultValue, false);
    assert.equal(recommendedProfile().embedding?.cleanText?.contextual, undefined);
    assert.match(readFileSync(join(root, "docs/configuration.md"), "utf8"), /embedding\.cleanText\.contextual.*gemischten Index/);
  });
  it("Startmeldung nur bei eingeschaltetem Kopf", () => {
    assert.equal(et.contextualEmbeddingStartupNotice({ enabled: true }), "");
    assert.match(et.contextualEmbeddingStartupNotice({ enabled: true, contextual: true }), /mixed until/);
  });
  it("Startmeldung nicht bei cleanText.enabled=false, auch nicht über captureContextualEmbedding", () => {
    assert.equal(et.contextualEmbeddingStartupNotice({ enabled: false, contextual: true }, { captureContextualEmbedding: true }), "");
    assert.match(et.contextualEmbeddingStartupNotice({ enabled: true }, { captureContextualEmbedding: true }), /mixed until/);
  });
  it("Lead-Auszug schneidet kein Emoji in der Mitte durch", () => {
    const prev = { role: "user", content: `${"a".repeat(71)}\u{1F600} und danach noch mehr Text` };
    const target = { role: "user", content: "Ja, genau das." };
    const lead = deriveTurnContextLead([prev, target], target);
    assert.equal(lead, `User: ${"a".repeat(71)}`);
    assert.ok(!/[\uD800-\uDBFF]$/.test(lead));
  });
});

describe("MemoryDB: Spalten für den Kontextkopf", () => {
  it("neue Tabelle hat die Spalten, Kopf wird gespeichert; alte Tabelle wird idempotent migriert", async () => {
    const { MemoryDB } = await import("../index.js");
    const dir = makeTempDir("plur1bus-ctx-col-");
    const mk = (id, extra = {}) => ({ id, type: "memory", memoryKind: "memory", text: `t ${id}`, vector: [1, 0, 0, 0], category: "fact", importance: 0.5, scope: "agent-private", agentId: "a", storedBy: "a", workspaceId: "", workspaceKey: "", epistemicStatus: "untrusted", status: "active", ...extra });
    const db = new MemoryDB(join(dir, "a"), 4);
    await db.init();
    await db.store(mk("11111111-1111-4111-8111-111111111111", { embeddingTextMode: "clean-v2-contextual", embeddingContextHeader: HEADER, embeddingContextVersion: 1 }));
    await db.store(mk("22222222-2222-4222-8222-222222222222"));
    const rows = new Map((await db.table.query().toArray()).map((r) => [r.id, r]));
    assert.equal(rows.get("11111111-1111-4111-8111-111111111111").embeddingContextHeader, HEADER);
    assert.equal(Number(rows.get("11111111-1111-4111-8111-111111111111").embeddingContextVersion), 1);
    assert.equal(rows.get("22222222-2222-4222-8222-222222222222").embeddingContextHeader, "");
    await db.shutdown();
    const again = new MemoryDB(join(dir, "a"), 4);
    await again.init();
    assert.ok(again.schemaFieldNames.has("embeddingContextHeader"));
    await again.shutdown();
  });
});
