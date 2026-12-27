/**
 * Words like "constructor" are names of inherited object properties. A lookup
 * table must treat them like any other unknown word, whether they come from a
 * chat, a model, a stored row or a config file.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { provedReviewPeer } from "../adapter/openclaw/review-questions.js";
import { migrateRunStateCompletions } from "../engine/jobs/run-state-migration.js";
import { createModelReview } from "../engine/tools/model-review.js";
import { translateReason, translateSourceRole, translateType } from "../lib/critical-review.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { loadMoodSnapshot, moodToTone } from "../lib/dreaming/dream-narrative.js";
import { emotionEmoji } from "../lib/emotion.js";
import { createEmotionalStatePool } from "../lib/emotional-state.js";
import { epistemicScoreBoost } from "../lib/epistemic-status.js";
import { groupModelChoices } from "../lib/featureModels.js";
import { normalizeFilterValue, parseFilters } from "../lib/filter-parser.js";
import { resolveHalfLifeDays } from "../lib/memory-dynamics.js";
import { extractStructuredDifferences } from "../lib/memory-merge-safety.js";
import { writeGraphLinks } from "../lib/obsidian/graph-link-writer.js";
import { buildPriorityQueue, loadLinkIndex } from "../lib/obsidian/link-index.js";
import { buildRecordIndex } from "../lib/obsidian/record-index.js";
import { normalizeRecordType, recordCollection } from "../lib/obsidian/record-schema.js";
import { discoverSemanticLinks, planSemanticLinkIndexDryRun, runSemanticLinkIndexBatch } from "../lib/obsidian/semantic-link-discoverer.js";
import { formatMutationDenied, handleObsidianBridgeCommand, isObsidianCommandDestructive } from "../lib/obsidian-control-room.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { prepareSemanticDiscovery } from "../lib/obsidian-semantic-discovery-flow.js";
import { embeddingDimensionsForModel } from "../lib/providers/dimensions.js";
import { normalizeForEcho } from "../lib/query-echo.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { buildReviewNarrativeLead } from "../lib/review-narrative-lead.js";
import { getLastActivity, recordActivity } from "../lib/session-time.js";
import { parseExperienceLevelWord } from "../lib/setup/experience-onboarding.js";
import { telegramReviewOwner } from "../lib/setup/feature-cron-plan.js";
import { normalizeLevelName } from "../lib/telegram-commands/experience-level.js";
import { toggleFeature } from "../lib/telegram-commands/feature-toggle.js";
import { parseMemoryFeedback, parseQuery, projectMemoryQueryCard } from "../lib/telegram-commands/memory-query.js";
import { renderTemperamentOverview } from "../lib/temperament-command.js";
import { parseTemporal, parseTemporalLegacy } from "../lib/temporal-parser.js";
import { parseVoiceCommand } from "../lib/voice-mode-switch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const UUID = "11111111-1111-4111-8111-111111111111";
const NOW = Date.UTC(2026, 11, 23, 12);

// name, lookup, and the word that is unknown for sure: both must read alike.
const LOOKUPS = {
  "filter key": word => parseFilters(`backup ${word}:foo`),
  "filter source": word => normalizeFilterValue("source", word),
  "/memory": word => parseQuery(word),
  "/memory-feedback": word => parseMemoryFeedback(`${UUID} ${word}`),
  "card source": word => projectMemoryQueryCard({ id: UUID, text: "x", origin: word }).source,
  "level name": word => normalizeLevelName(word),
  "level word": word => parseExperienceLevelWord(word),
  "feature": word => toggleFeature(word, true).error,
  "/modus": word => parseVoiceCommand(`/modus ${word}`),
  "critical type": word => translateType(word),
  "critical reason": word => translateReason(word),
  "critical role": word => translateSourceRole(word),
  "half-life of a category": word => resolveHalfLifeDays(word),
  "epistemic status": word => epistemicScoreBoost(word),
  "HTML entity": word => normalizeForEcho(`a &${word}; b`),
  "weekday": word => parseTemporal(`Fehler am ${word}`, NOW),
  "month": word => parseTemporal(`a bug in ${word}`, NOW),
  "month and year": word => parseTemporal(`a bug in ${word} 2024`, NOW),
  "weekday, legacy": word => parseTemporalLegacy(`Fehler am ${word}`, NOW),
  "month, legacy": word => parseTemporalLegacy(`a bug in ${word}`, NOW),
  "model provider": word => groupModelChoices([{ id: `${word}/x` }]).map(group => group.label),
  "embedding model": word => embeddingDimensionsForModel(word),
  "merge entity": word => extractStructuredDifferences(`${word[0].toUpperCase()}${word.slice(1)} fails`, "Toaster fails")[0].values,
  "emoji": word => emotionEmoji(word),
  "dream tone": word => moodToTone({ label: "x", dominant: word, nuances: [word] }, word),
  "review tone": word => buildReviewNarrativeLead({ findings: 1 }, { label: "x", dominant: word, trend: word }),
  "review trend": word => buildReviewNarrativeLead({ findings: 1 }, { label: "x", dominant: "joy", trend: word }),
};

describe("a word that names an object property is an unknown word", () => {
  for (const [name, lookup] of Object.entries(LOOKUPS)) {
    it(name, () => {
      const plain = value => JSON.stringify(value, (_key, entry) => (typeof entry === "function" ? "FUNCTION" : entry)) ?? "undefined";
      // Same length and shape as the property name, but no property.
      const expected = plain(lookup("konstruktor")).replaceAll("konstruktor", "constructor").replaceAll("Konstruktor", "Constructor");
      assert.equal(plain(lookup("constructor")), expected);
    });
  }

  it("mood file", () => {
    const dir = makeTempDir("property-name-mood-");
    writeFileSync(join(dir, ".emotional-state.json"), JSON.stringify({ intensity: "constructor", dominant: "joy" }));
    assert.equal(loadMoodSnapshot(dir).intensityValue, 0.1);
  });

  it("migration ID", () => {
    const store = createMigrationStateStore({ stateRoot: makeTempDir("property-name-state-") });
    assert.equal(store.get("constructor"), null);
  });

  it("source of a listed card", async () => {
    const row = { id: UUID, text: "x", origin: "constructor", status: "active", createdAt: NOW };
    const query = { where: () => query, limit: () => query, offset: () => query, select: () => query, toArray: async () => [row] };
    const db = createDbAdapter({ basePath: makeTempDir("property-name-db-"), logger: { info() {}, warn() {} },
      getTable: async () => ({ query: () => query, schema: async () => ({ fields: [] }), addColumns: async () => {} }) });
    assert.equal((await db.getCard("main", UUID)).source, "constructor");
  });
});

// The host accepts "constructor" as an agent ID.
describe("an agent named like an object property has no settings of its own", () => {
  const agentId = "constructor";
  const cfg = { recall: { contextWeighting: { owners: {} } } };

  it("temperament", () => {
    assert.equal(createEmotionalStatePool({ temperaments: { default: { sensitivity: 0.9 } } }).get(agentId).sensitivity, 0.9);
    assert.match(renderTemperamentOverview({ agentId, temperamentsCfg: {} }), /ausgewogen \(Default\)/);
  });

  it("activity is stored for the agent, not on a shared object", async () => {
    const dir = makeTempDir("property-name-activity-");
    await recordActivity(agentId, "main", dir, { sessionKey: "s" });
    assert.ok(await getLastActivity(agentId, "main", dir, { sessionKey: "s" }) > 0);
    assert.equal(Object.hasOwn(Object, "lastActivityAt"), false);
  });

  it("owners of the review", () => {
    const match = { channel: "telegram", accountId: "default" };
    const host = { channels: { telegram: { accounts: { default: { defaultTo: "42" } } } }, bindings: [{ agentId, match }] };
    assert.equal(telegramReviewOwner(agentId, host, cfg)?.to, "42");
    assert.equal(provedReviewPeer(host, cfg, agentId, "telegram", "default", "42"), true);
    const review = createModelReview({ cfg, baseDbPath: makeTempDir("property-name-review-"), review: {} });
    assert.equal(review.canPropose({ userPrincipal: "webchat:u", userId: "u", chatId: "u", agentId, workspaceDir: "/w", workspaceIdentity: "w",
      sessionKey: `agent:${agentId}:main`, channel: "webchat", chatKind: "private" }), false);
  });

  it("run-state migration", () => {
    const runs = join(makeTempDir("property-name-runs-"), "run-state.json");
    copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "jobs", "run-state.json"), runs);
    const store = { paths: { runs }, writeRunState: state => writeFileSync(runs, JSON.stringify(state)) };
    const run = () => migrateRunStateCompletions({ store, agentId, appendRow() {}, clock: () => NOW, logger: { warn() {} } }).status;
    assert.deepEqual([run(), run()], ["migrated", "already"], readFileSync(runs, "utf8"));
  });
});

for (const word of ["constructor", "__proto__"]) describe(`Obsidian: "${word}" is an unknown word or a plain ID`, () => {
  const memoryCtx = { agentId: "main", workspaceIdentity: "workspace:v1:main" };
  const plan = (tokens, mode = "apply") => parseObsidianCommandPlan(tokens, { memoryCtx, mode, allowWrite: true, vaultConfirmed: true, actionConfirmed: true });
  const vault = () => ({ vaultPath: makeTempDir("property-name-vault-"), reviewRoot: "plur1bus", agentId: "main" });

  it("record type", () => {
    const records = [{ plur1bus_id: "r1", plur1bus_type: word, path: "records/x/r1.md" }, { plur1bus_id: "r2", plur1bus_type: "task", path: "records/tasks/r2.md" }];
    const { byType } = buildRecordIndex(vault(), { records });
    assert.deepEqual(Object.entries(byType).map(([type, rows]) => [type, rows.map(row => row.plur1bus_id)]), [[word, ["r1"]], ["task", ["r2"]]]);
    assert.throws(() => normalizeRecordType(word), /Unsupported PLUR1BUS record type/);
    assert.throws(() => recordCollection(word), /Unsupported PLUR1BUS record type/);
  });

  // The rights of a command decide who may run it and what it may write.
  it("command and subcommand get the rights of any other unknown word", () => {
    const commands = ["init", "discover", "morning-review", "evening-review", "evening-deep-review", "records", "dashboards", "bases", "dataview",
      "tasks", "weekly", "conflicts", "project-hub", "memory", "maintenance", "semantic-conflicts", "duplicates", "provenance", "impact", "links",
      "soul", "rotate", "cron", "review", "semantic-discovery", "vault-confirm", "help", "doctor", "unknown"];
    const cases = commands.map(command => [command, word]);
    for (const sub of ["", "*", "apply", "name", "length", "keys", "prototype", word]) cases.push([word, sub]);
    for (const tokens of cases) {
      const other = tokens.map(token => (token === word ? "qwertz" : token));
      const [actual, expected] = [plan(tokens), plan(other)];
      assert.equal(typeof actual.command, "string", tokens.join(" "));
      assert.equal(typeof actual.subcommand, "string", tokens.join(" "));
      assert.deepEqual(actual.capabilities, expected.capabilities, tokens.join(" "));
      assert.deepEqual(actual.mutationPolicy.permitted, expected.mutationPolicy.permitted, tokens.join(" "));
      assert.equal(isObsidianCommandDestructive(tokens), isObsidianCommandDestructive(other), tokens.join(" "));
    }
  });

  it("denied command", async () => {
    const config = vault();
    const reply = async sub => (await handleObsidianBridgeCommand(["evening-review", sub], {
      config: { mode: "augment", allowWrite: true, vaultPath: config.vaultPath }, baseDbPath: makeTempDir("property-name-db-"), vaultConfirmed: true,
      commandCtx: { agentId: "main", userId: "owner", senderId: "owner", chatId: "owner", chatType: "private", lang: "de" }, pluginConfig: { language: "de" },
    })).text;
    assert.match(await reply("qwertz"), /„evening-review qwertz“/);
    assert.match(await reply(word), word === "constructor" ? /„evening-review constructor“/ : /„evening-review -proto-“/);
    assert.match(formatMutationDenied("x", [word], {}, { lang: "de" }), new RegExp(`Gesperrt: ${word}`));
  });

  it("memory ID in the semantic link index", async () => {
    const config = vault();
    const mutationPolicy = plan(["semantic-discovery", "confirm"]).mutationPolicy;
    const records = [{ id: word, text: "a", vector: [1, 0] }, { id: "m2", text: "b", vector: [1, 0] }];
    const run = () => discoverSemanticLinks(config, records, { pool: {}, db: { search: async () => [{ entry: { id: "m2" } }] }, confirm: true, mutationPolicy });
    assert.deepEqual([(await run()).processed, (await run()).unchanged], [2, 2]);
    assert.deepEqual(Object.keys(loadLinkIndex(config.vaultPath).entries).sort(), [word, "m2"].sort());
    // Never processed: first, before every known record and in the given order.
    assert.deepEqual(buildPriorityQueue([{ id: word }, { id: "m3" }], loadLinkIndex(makeTempDir("property-name-vault-"))).map(row => row.id), [word, "m3"]);

    const mirror = id => ({ id, memory_id: id, path: `memories/${id}.md`, agent_id: "main", workspace_id: "main", scope: "agent-private", text: "t" });
    const rows = [mirror(word), mirror("m2")];
    const sources = { mirrorRecords: rows, sidecarRecords: rows.map(row => ({ ...row, vector: [1, 0], plur1bus_type: "memory" })) };
    for (const build of [planSemanticLinkIndexDryRun, runSemanticLinkIndexBatch]) {
      assert.deepEqual(Object.keys((await build(vault(), sources)).entries).sort(), [word, "m2"].sort(), build.name);
    }

    const prepared = await prepareSemanticDiscovery({
      rawConfig: config, confirmationStore: new Map(),
      memoryCtx: { ...memoryCtx, workspaceId: memoryCtx.workspaceIdentity, userId: "owner", userPrincipal: "user:v1:" + "a".repeat(64), chatId: "c", conversationPrincipal: "conversation:v1:c",
        workspaceAliases: { paths: [], aliases: [] } },
      scan: async function* () { yield [{ id: word, text: "a", vector: [1, 0], scope: "agent-private", agentId: "main" }]; },
    });
    assert.deepEqual(Object.keys(prepared.plan.entries), [word]);
  });

  it("memory ID without an entry does not hide the entry of the record", async () => {
    const config = { ...vault(), graphLinks: { enabled: true, tiers: ["semantic"], includeSemantic: true } };
    const records = [["r1", word], ["r2", "m2"]].map(([id, memoryId]) => ({ plur1bus_id: id, memory_id: memoryId, plur1bus_type: "source", title: id, path: `records/sources/${id}.md` }));
    mkdirSync(join(config.vaultPath, "plur1bus/records/sources"), { recursive: true });
    for (const row of records) writeFileSync(join(config.vaultPath, "plur1bus", row.path), `---\nplur1bus_id: ${row.plur1bus_id}\nplur1bus_type: source\nmemory_id: ${row.memory_id}\n---\nbody\n`);
    mkdirSync(join(config.vaultPath, ".plur1bus"));
    writeFileSync(join(config.vaultPath, ".plur1bus/link-index.json"), JSON.stringify({ version: "1", entries: { r1: { similar: ["m2"] } } }));
    await writeGraphLinks(config, records, { linkIndex: loadLinkIndex(config.vaultPath), mutationPolicy: plan(["links", "suggest"]).mutationPolicy });
    assert.match(readFileSync(join(config.vaultPath, "plur1bus", records[0].path), "utf8"), /records\/sources\/r2/);
  });
});
