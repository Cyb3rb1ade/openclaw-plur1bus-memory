import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { connect } from "@lancedb/lancedb";
import { MemoryDB } from "../engine/store/memory-db.js";
import { CRITICAL_TYPES } from "../lib/acl-middleware.js";
import { canUseForAutomation, criticalRecallClause, isPendingCriticalReview } from "../lib/critical-review.js";
import { resolveCurationRecord } from "../lib/curation-resolve.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { isGraphMemoryLive } from "../lib/memory-graph.js";
import { isAdmissibleSkillEvidence } from "../lib/jobs/skill-miner/evidence-aggregator.js";
import { selectCandidatesForGc } from "../lib/garbage-collector.js";
import { formatNeoRecallContext, routeNeoRecall, scoreNeoRecallItem, transitionRecordStatus } from "../lib/neo-arch.js";
import { isRecallEntryLive, projectRecallEntry } from "../lib/recall-pipeline.js";
import { queryMemoryDbCandidates } from "../lib/telegram-commands/memory-query.js";
import { toHostSearchResult } from "../lib/setup/memory-host-runtime.js";
import { makeTempDir } from "./helpers/temp-dir.js";

test("all critical types require an explicit decision, including legacy Int64 confirmations", () => {
  for (const type of CRITICAL_TYPES) {
    const card = { type, status: "active", id: "pending", epistemicStatus: "trusted", memoryStrength: 0.1 };
    for (const confirmed of [false, undefined, null, 0, 0n, "", "false", "0", 2, "yes"]) {
      const row = projectRecallEntry({ ...card, confirmed });
      assert.ok(isPendingCriticalReview(row));
      assert.equal(isRecallEntryLive(row), false);
      assert.equal(canUseForAutomation(row), false);
      assert.equal(isGraphMemoryLive(row), false);
      assert.equal(isAdmissibleSkillEvidence(row), false);
      assert.equal(toHostSearchResult("main", row), null);
      assert.deepEqual(selectCandidatesForGc([row], { minMemoryStrength: 0.5 }), []);
    }
    for (const confirmed of [true, 1, 1n, "1", " TRUE "]) {
      const row = projectRecallEntry({ ...card, confirmed });
      assert.ok(isRecallEntryLive(row));
      assert.ok(canUseForAutomation(row));
      assert.ok(isAdmissibleSkillEvidence(row));
      assert.equal(isRecallEntryLive({ ...row, epistemicStatus: "invalidated" }), false);
    }
  }
  assert.ok(isRecallEntryLive({ status: "active", type: "note", confirmed: false }));
  assert.ok(isRecallEntryLive({}));
});

test("LanceDB review predicate and JS agree for Bool, Int64 and missing columns", async (t) => {
  const db = await connect(makeTempDir("plur-review-sql-"));
  t.after(() => db.close());
  for (const [name, yes, no] of [["bools", true, false], ["ints", 1n, 0n], ["strings", " TRUE ", "0"]]) {
    const rows = [{ type: "person", confirmed: yes }, { type: "person", confirmed: no }, { type: "note", confirmed: no }];
    const table = await db.createTable(name, rows);
    const clause = criticalRecallClause(new Set(["type", "confirmed"]));
    assert.equal(await table.countRows(clause), rows.filter((r) => isRecallEntryLive(r)).length);
    assert.equal(await table.countRows(criticalRecallClause(new Set(["type"]))), 1);
    table.close();
  }
  assert.equal(criticalRecallClause(new Set(["id"])), "");
});

test("a pending card remains reviewable and editable but absent from automatic reads until an explicit decision", async (t) => {
  const agentId = "review-owner";
  const root = makeTempDir("plur-review-");
  const db = new MemoryDB(join(root, agentId), 8);
  const adapter = createDbAdapter({ basePath: root });
  t.after(async () => { await adapter.shutdown(); await db.shutdown(); });
  const ctx = { agentId, workspaceDir: root };
  const id = "31111111-1411-4511-9111-111111111111";
  const vector = Array(8).fill(0.1);
  await db.store({
    id, agentId, storedBy: agentId, vector, category: "fact", origin: "dm",
    text: "New bluebird contact", type: "memory", status: "active", createdAt: Date.now(),
  });
  const search = () => db.search(vector, 1);
  const textSearch = () => adapter.searchByTopic(agentId, "bluebird", { ctx });
  const commandSearch = () => queryMemoryDbCandidates(db, { mode: "topic", topic: "bluebird" }, { embedQuery: async () => vector }, ctx);
  assert.equal((await search()).length, 1);
  await adapter.updateCardType(agentId, id, "person");
  assert.deepEqual(await search(), []);
  assert.deepEqual(await textSearch(), []);
  assert.deepEqual(await commandSearch(), []);
  assert.equal((await adapter.searchByTopic(agentId, "bluebird", { ctx, forHumanEdit: true }))[0]?.id, id);
  assert.deepEqual((await adapter.findPendingCriticalReviews(agentId, { ctx })).map((r) => r.id), [id]);
  assert.deepEqual(await adapter.findPendingCriticalReviews(agentId, { ctx: { ...ctx, agentId: "different" } }), []);
  assert.equal((await adapter.markCriticalAccepted(agentId, id, "gesundheit")).ok, false);
  assert.deepEqual(await search(), []);
  assert.ok((await adapter.markCriticalAccepted(agentId, id, "person")).ok);
  assert.equal((await adapter.markCriticalRejected(agentId, id, "person")).ok, false);
  assert.equal((await search())[0].entry.id, id);
  assert.equal((await textSearch())[0].confirmed, true);
  assert.equal((await commandSearch())[0].id, id);
  assert.deepEqual(await adapter.findPendingCriticalReviews(agentId, { ctx }), []);
  const partId = "31111111-1411-4511-9111-111111111112";
  await db.store({
    id: partId, agentId, storedBy: agentId, vector, category: "fact", origin: "dm",
    text: "bluebird contact", type: "memory", status: "active", createdAt: Date.now(),
  });
  await adapter.updateCardType(agentId, id, "gesundheit", [partId]);
  assert.deepEqual((await adapter.findPendingCriticalReviews(agentId, { ctx })).map(r => r.id).sort(), [id, partId]);
  assert.deepEqual(await search(), []);
  await adapter.markCriticalRejected(agentId, id);
  assert.equal((await search())[0].entry.type, "note");
  assert.deepEqual((await textSearch()).map(r => r.id), [id]);
  assert.deepEqual((await adapter.findPendingCriticalReviews(agentId, { ctx })).map(r => r.id), [partId]);
});

test("conflicts are labeled evidence until authorized curation, and hidden statuses cannot be rendered directly", () => {
  const query = "bluebird schedule";
  const record = {
    id: "bluebird", agentId: "owner", visibility: { scope: "agent_private" }, status: "conflict",
    statement: query, category: "fact", origin: { trustLevel: "user_asserted" },
  };
  const routed = routeNeoRecall([record], query, { requesterAgentId: "owner" });
  const context = formatNeoRecallContext(routed);
  assert.match(context, /status="conflict".*action="review_required"/);
  assert.equal(canUseForAutomation(record), false);
  assert.equal(canUseForAutomation({ ...record, status: "active", epistemicStatus: "disputed" }), false);
  const updates = [];
  const store = { appendCandidates: (rows) => updates.push(...rows) };
  assert.equal(resolveCurationRecord(store, record, "keep").ok, false);
  assert.equal(updates.length, 0);
  assert.ok(resolveCurationRecord(store, record, "keep", { authorized: true }).ok);
  assert.ok(canUseForAutomation(updates[0]));
  assert.ok(resolveCurationRecord(store, record, "drop", { authorized: true }).ok);
  assert.equal(scoreNeoRecallItem(updates[1], query), -Infinity);
  for (const status of ["demoted", "invalidated", "pending_review"]) {
    const blocked = transitionRecordStatus(record, status);
    assert.equal(blocked.status, status);
    assert.equal(scoreNeoRecallItem(blocked, query), -Infinity);
    assert.equal(canUseForAutomation(blocked), false);
    assert.equal(formatNeoRecallContext({ workspace_facts: [{ item: blocked, score: 1 }] }), "");
  }
  const mutable = { ...record, status: "active", type: "person", confirmed: true };
  assert.ok(Number.isFinite(scoreNeoRecallItem(mutable, query)));
  mutable.confirmed = false;
  assert.equal(scoreNeoRecallItem(mutable, query), -Infinity, "cached score must respect a new pending decision");
});

test("N51-2-2 N51-2-14 cancelled reminders never enter card lists or correction search", async t => {
  const agentId = "review-owner";
  const root = makeTempDir("plur-reminder-kind-");
  const db = new MemoryDB(join(root, agentId), 8);
  const vector = Array(8).fill(0.1);
  const ctx = { agentId, workspaceDir: root };
  const id = "31111111-1411-4511-9111-111111111111";
  t.after(() => db.shutdown());
  await db.store({ id, agentId, storedBy: agentId, vector, category: "fact", origin: "dm", text: "Bluebird meeting",
    type: "memory", status: "active", memoryKind: "reminder", reminderStatus: "cancelled", createdAt: Date.now() });
  for (const getEmbedding of [undefined, async () => vector]) {
    const adapter = createDbAdapter({ basePath: root, getEmbedding });
    try {
      assert.deepEqual(await adapter.searchByTopic(agentId, "bluebird", { ctx, forHumanEdit: true }), []);
      assert.equal((await adapter.getCard(agentId, id, { ctx })).memoryKind, "reminder");
    } finally { await adapter.shutdown(); }
  }
  for (const query of [{ mode: "time", range: "today" }, { mode: "topic", topic: "bluebird" }]) {
    assert.deepEqual(await queryMemoryDbCandidates(db, query, { embedQuery: async () => vector }, ctx), []);
  }
});

test("N51-2-9 calendar filters use local midnight through the DST change", async () => {
  const saved = process.env.TZ;
  try {
    process.env.TZ = "Europe/Berlin";
    const from = new Date(2026, 2, 29).getTime(), until = new Date(2026, 2, 30).getTime();
    let clause;
    const db = { init: async () => {}, table: { vectorSearch: () => ({
      where(value) { clause = value; return this; }, limit() { return this; }, toArray: async () => [],
    }) } };
    await queryMemoryDbCandidates(db, { mode: "topic", topic: "atlas", filters: { from: "2026-03-29", to: "2026-03-29" } },
      { embedQuery: async () => [1] }, { agentId: "main" });
    assert.ok(clause.includes("createdAt >= " + from), clause);
    assert.ok(clause.includes("createdAt < " + until), clause);
    assert.equal(until - from, 23 * 3600000);
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});
