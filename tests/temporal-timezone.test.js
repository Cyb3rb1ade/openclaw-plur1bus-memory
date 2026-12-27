// N55-D-1: "gestern" is a calendar day of the user, not of UTC.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { autoRecallParams } from "../engine/recall/recall-params.js";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { CAPTURE_GRACE_MS, classifyTemporalQuery, parseTemporal } from "../lib/temporal-parser.js";

const HOUR = 3_600_000;
const at = Date.parse;
const systemZone = process.env.TZ;
afterEach(() => {
  if (systemZone === undefined) delete process.env.TZ;
  else process.env.TZ = systemZone;
});
const window = (query, now, timeZone) => {
  const range = parseTemporal(query, at(now), timeZone);
  return [new Date(range.from).toISOString(), new Date(range.to).toISOString()];
};

describe("calendar days in the configured zone", () => {
  it("shortly after midnight in Berlin, yesterday is the day that just ended", () => {
    const now = "2026-12-22T23:30:00Z"; // 23.12., 00:30
    assert.deepEqual(window("gestern", now, "Europe/Berlin"), ["2026-12-21T23:00:00.000Z", "2026-12-22T23:00:00.000Z"]);
    assert.deepEqual(window("vor 2 Tagen", now, "Europe/Berlin"), ["2026-12-20T23:00:00.000Z", "2026-12-21T23:00:00.000Z"]);
    assert.deepEqual(window("am Dienstag", now, "Europe/Berlin"), ["2026-12-21T23:00:00.000Z", "2026-12-22T23:00:00.000Z"]);
    assert.deepEqual(window("am Mittwoch", now, "Europe/Berlin"), ["2026-12-15T23:00:00.000Z", "2026-12-16T23:00:00.000Z"]);
    const hard = classifyTemporalQuery("was haben wir gestern besprochen?", at(now), { timeZone: "Europe/Berlin" });
    assert.equal(hard.mode, "hard");
    assert.equal(hard.range.from, at("2026-12-21T23:00:00Z") - CAPTURE_GRACE_MS);
    assert.equal(hard.range.to, at(now));
  });

  it("in the evening in Los Angeles, today still includes the morning", () => {
    assert.deepEqual(window("heute", "2026-12-23T02:00:00Z", "America/Los_Angeles"), ["2026-12-22T08:00:00.000Z", "2026-12-23T02:00:00.000Z"]);
  });

  it("days with a clock change have 23 or 25 hours", () => {
    const spring = window("gestern", "2026-03-30T10:00:00Z", "Europe/Berlin");
    assert.deepEqual(spring, ["2026-03-28T23:00:00.000Z", "2026-03-29T22:00:00.000Z"]);
    const autumn = window("gestern", "2026-10-26T10:00:00Z", "Europe/Berlin");
    assert.deepEqual(autumn, ["2026-10-24T22:00:00.000Z", "2026-10-25T23:00:00.000Z"]);
    assert.equal((at(autumn[1]) - at(autumn[0])) / HOUR, 25);
    // In Santiago midnight itself is skipped (06.09.2026) or repeated (05.04.2026).
    assert.deepEqual(window("gestern", "2026-09-07T15:00:00Z", "America/Santiago"), ["2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z"]);
    assert.deepEqual(window("gestern", "2026-04-05T15:00:00Z", "America/Santiago"), ["2026-04-04T03:00:00.000Z", "2026-04-05T04:00:00.000Z"]);
  });

  it("months and years start at local midnight", () => {
    assert.deepEqual(window("im Mai 2026", "2026-12-23T10:00:00Z", "Europe/Berlin"), ["2026-04-30T22:00:00.000Z", "2026-05-31T22:00:00.000Z"]);
    assert.deepEqual(window("Was war 2025?", "2026-12-23T10:00:00Z", "Europe/Berlin"), ["2024-12-31T23:00:00.000Z", "2025-12-31T23:00:00.000Z"]);
  });

  it("without a configured zone the system zone applies", () => {
    process.env.TZ = "Europe/Berlin";
    assert.deepEqual(window("gestern", "2026-10-26T10:00:00Z"), ["2026-10-24T22:00:00.000Z", "2026-10-25T23:00:00.000Z"]);
    process.env.TZ = "UTC";
    assert.deepEqual(window("gestern", "2026-10-26T10:00:00Z"), ["2026-10-25T00:00:00.000Z", "2026-10-26T00:00:00.000Z"]);
  });
});

it("the recall keeps the memories of the local day", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: at("2026-12-22T23:30:00Z") });
  const row = (n, text, createdAt) => ({
    id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"), text, createdAt: at(createdAt), scope: "agent-private",
    agentId: "a", storedBy: "a", category: "fact", origin: "dm", status: "active", _distance: 0.1 + n / 100,
  });
  const rows = [row(1, "Vertrag mit dem Hoster besprochen", "2026-12-22T14:00:00Z"), row(2, "Urlaub in Norwegen besprochen", "2026-12-21T14:00:00Z")];
  const query = () => ({ where() { return this; }, limit() { return this; }, toArray: async () => rows });
  const { memories } = await runMergedNamespaceRecall([{ db: { table: { vectorSearch: query, query } } }], {
    query: "was haben wir gestern besprochen?", timeZone: "Europe/Berlin", agentId: "a", topN: 5,
    embeddings: { embedQuery: async () => [1, 0] }, canonicalEnabled: false, associativeEnabled: false, logger: { info() {}, warn() {}, debug() {} },
  });
  assert.deepEqual(memories.map(hit => hit.entry.id), [rows[0].id]);
});

it("the automatic recall hands over the configured zone", () => {
  const ctx = { cfg: { timezone: "Asia/Tokyo" }, host: {}, rerankerCfg: {}, resolveRuntimeRecallBudget: () => 5 };
  assert.equal(autoRecallParams(ctx, { query: "gestern" }).timeZone, "Asia/Tokyo");
});
