/**
 * tests/temporal-filter.test.js
 *
 * Timeout fallback tests for lib/temporal-filter.js (Scope C).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyTemporalFilter, applyTemporalFilterSafe, temporalRangeFromAnchor } from "../lib/temporal-filter.js";
import { parseTemporal, stripDurationPhrases } from "../lib/temporal-parser.js";
import { TimeoutError } from "../lib/with-timeout.js";

// The expected windows are UTC days, whatever zone the machine is in.
process.env.TZ = "UTC";

describe("applyTemporalFilter", () => {
  it("returns all results when temporal is null", () => {
    const results = [{ entry: { createdAt: 1 }, score: 0.5 }];
    assert.deepStrictEqual(applyTemporalFilter(results, null), results);
  });

  it("filters results by range", () => {
    const results = [
      { entry: { createdAt: 1000 }, score: 0.5 },
      { entry: { createdAt: 5000 }, score: 0.6 },
      { entry: { createdAt: 9000 }, score: 0.7 },
    ];
    const filtered = applyTemporalFilter(results, { type: "range", from: 2000, to: 8000 });
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].entry.createdAt, 5000);
  });
});

describe("7.12.41: Zeithinweise duerfen den Recall nicht leeren", () => {
  const NOW = Date.UTC(2026, 8, 10, 19, 42, 45); // 10.09.2026 19:42:45Z

  it("Dauer-Angaben (bis heute, bis jetzt, bis dato, until today, so far) sind keine Tagesfenster", () => {
    for (const q of [
      "Du hattest mir doch mal die eMail fertig gemacht, ich habe bis heute keine Antwort erhalten.",
      "Bis jetzt hat sich niemand gemeldet.",
      "Bis dato keine Rückmeldung.",
      "I have not received an answer until today.",
      "No reply so far, what did we send?",
    ]) {
      assert.equal(parseTemporal(q, NOW), null, q);
    }
  });

  it("echte Tagesangaben bleiben: heute, bis heute Abend, bis heute 18 Uhr, gestern", () => {
    const today = parseTemporal("Was haben wir heute besprochen?", NOW);
    assert.equal(today?.type, "range");
    assert.equal(today.from, Date.UTC(2026, 8, 10));
    assert.equal(parseTemporal("Erinnere mich bis heute Abend an den Anruf", NOW)?.type, "range");
    assert.equal(parseTemporal("Das muss bis heute 18 Uhr raus", NOW)?.type, "range");
    assert.equal(parseTemporal("Was war gestern?", NOW)?.from, Date.UTC(2026, 8, 9));
    assert.equal(stripDurationPhrases("bis heute nichts, aber heute Abend").trim(), "nichts, aber heute Abend");
  });

  it("applyTemporalFilterSafe behaelt alle Treffer, wenn der Filter alles entfernen wuerde", () => {
    const results = [
      { entry: { id: "a", createdAt: 1000 }, score: 0.5 },
      { entry: { id: "b", createdAt: 2000 }, score: 0.6 },
    ];
    const dropped = applyTemporalFilterSafe(results, { type: "range", from: 5000, to: 9000 });
    assert.deepStrictEqual(dropped, { results, filtered: false, dropped: true, before: 2 });
    const partial = applyTemporalFilterSafe(results, { type: "range", from: 1500, to: 9000 });
    assert.equal(partial.results.length, 1);
    assert.equal(partial.filtered, true);
    assert.equal(partial.dropped, false);
    const none = applyTemporalFilterSafe(results, null);
    assert.equal(none.results, results);
    assert.equal(none.filtered, false);
    assert.deepStrictEqual(applyTemporalFilterSafe([], { type: "range", from: 0, to: 1 }).results, []);
  });
});

describe("temporalRangeFromAnchor", () => {
  it("resolves a normal anchor query", async () => {
    const createdAt = 1750000000000;
    const embeddingContext = Object.freeze({ agentId: "agent-a" });
    const embeddingCalls = [];
    const dbTable = {
      vectorSearch: () => ({
        limit: () => ({
          toArray: async () => [{ createdAt }],
        }),
      }),
    };
    const embeddings = {
      async embed(text, context) {
        embeddingCalls.push([text, context]);
        return [0.1, 0.2, 0.3];
      },
    };
    const range = await temporalRangeFromAnchor("docker setup", dbTable, embeddings, { embeddingContext });
    assert.ok(range);
    assert.strictEqual(range.type, "range");
    assert.strictEqual(range.from, createdAt);
    assert.strictEqual(range.to, createdAt + 48 * 3600_000);
    assert.deepEqual(embeddingCalls, [["docker setup", { agentId: "agent-a" }]]);
    assert.equal(embeddingCalls[0][1], embeddingContext);
  });

  it("returns null when vectorSearch hangs past the timeout", async () => {
    const dbTable = {
      vectorSearch: () => ({
        limit: () => ({
          toArray: () => new Promise(() => {}),
        }),
      }),
    };
    const embeddings = {
      embed: async () => [0.1, 0.2, 0.3],
    };
    const range = await temporalRangeFromAnchor("docker setup", dbTable, embeddings);
    assert.strictEqual(range, null);
  });

  it("returns null when embeddings fail", async () => {
    const dbTable = {
      vectorSearch: () => ({
        limit: () => ({
          toArray: async () => [{ createdAt: 1750000000000 }],
        }),
      }),
    };
    const embeddings = {
      embed: async () => {
        throw new Error("embedding down");
      },
    };
    const diagnostics = [];
    const range = await temporalRangeFromAnchor("docker setup", dbTable, embeddings, {
      logger: {
        debug(message) { diagnostics.push(message); },
      },
    });
    assert.strictEqual(range, null);
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0], /temporal-filter\.anchor.*Error textLen=14 sha=[0-9a-f]{12}/);
    assert.ok(!diagnostics[0].includes("embedding down"), "the raw error message stays out of the log");
  });

  it("propagates an attached anchor-read timeout only in strict mode", async () => {
    const rawSettlement = Promise.resolve([]);
    const timeout = new TimeoutError("temporal anchor read", 10, rawSettlement);
    const dbTable = {
      vectorSearch: () => ({
        limit: () => ({
          async toArray() { throw timeout; },
        }),
      }),
    };
    const embeddings = { embed: async () => [0.1, 0.2, 0.3] };

    await assert.rejects(
      temporalRangeFromAnchor("docker setup", dbTable, embeddings, { strictReadErrors: true }),
      (error) => error === timeout && error.settlement === rawSettlement,
    );
  });
});
