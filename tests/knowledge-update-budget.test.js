/**
 * Regression: die KNOWLEDGE.md-Beförderung rief das Modell mit einem festen
 * Ausgabebudget von 3000 Token auf, obwohl der Aufruf den **ganzen** Textkoerper
 * zurueckgibt. Solange die Datei klein war, ging das gut; am 09.09.2026
 * brauchte allein der Bestand 2752 Token (Bernd, 11 011 Bytes) bzw. 3121
 * (Bernhardine, 12 487) — beide Laeufe schlugen fehl, waehrend derselbe Aufruf
 * fuer eine 1841 Bytes grosse Datei durchlief. Ein mitwachsender Fehler.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import {
  COMPACTION_TRIGGER_RATIO,
  COMPACTION_TARGET_RATIO,
  knowledgeBodyCapacityChars,
  knowledgeCompactionLimits,
  resolveKnowledgeBudget,
  assessCompactionResult,
  assessKnowledgeResult,
  fitKnowledgeBatchSize,
  dropIncompleteTail,
  isTruncatedKnowledgeBody,
  knowledgeBodyFitsBudget,
  resolveKnowledgeUpdateMaxTokens,
  resolveKnowledgeUpdateTimeoutMs,
  verifyIntegratedMemories,
} from "../lib/knowledge-update-budget.js";

describe("resolveKnowledgeUpdateMaxTokens", () => {
  it("bleibt bei kleinen Bestaenden auf dem bisherigen Wert", () => {
    assert.equal(resolveKnowledgeUpdateMaxTokens("x".repeat(1_841)), 3_000);
    assert.equal(resolveKnowledgeUpdateMaxTokens(""), 3_000);
  });

  it("waechst mit dem Bestand ueber den alten Deckel hinaus", () => {
    // Die beiden Faelle, die am 09.09.2026 fehlschlugen.
    const bernd = resolveKnowledgeUpdateMaxTokens("x".repeat(11_011));
    const bernhardine = resolveKnowledgeUpdateMaxTokens("x".repeat(12_487));
    assert.ok(bernd > 3_000, `Bernd braucht mehr als 3000, bekam ${bernd}`);
    assert.ok(bernhardine > bernd, "groesserer Bestand, groesseres Budget");
    // Genug, um den Bestand ueberhaupt reproduzieren zu koennen.
    assert.ok(bernd >= Math.ceil(11_011 / 4), "unter der Reproduktionsgrenze");
  });

  it("deckelt nach oben und akzeptiert Nicht-Zeichenketten", () => {
    assert.equal(resolveKnowledgeUpdateMaxTokens("x".repeat(5_000_000)), 32_000);
    assert.equal(resolveKnowledgeUpdateMaxTokens(undefined), 3_000);
    assert.equal(resolveKnowledgeUpdateMaxTokens(null), 3_000);
  });

  it("respektiert einen angehobenen Mindestwert", () => {
    assert.equal(resolveKnowledgeUpdateMaxTokens("kurz", { floor: 4_000 }), 4_000);
  });
});

describe("isTruncatedKnowledgeBody", () => {
  it("erkennt eine abgeschnittene Antwort", () => {
    // Ohne diese Pruefung wuerde der gekuerzte Text den Bestand ueberschreiben.
    assert.equal(isTruncatedKnowledgeBody("x".repeat(10_000), "x".repeat(3_000)), true);
  });

  it("laesst Wachstum und leichte Verdichtung durch", () => {
    assert.equal(isTruncatedKnowledgeBody("x".repeat(10_000), "x".repeat(12_000)), false);
    assert.equal(isTruncatedKnowledgeBody("x".repeat(10_000), "x".repeat(8_000)), false);
  });

  it("blockiert die erste Anlage nicht", () => {
    assert.equal(isTruncatedKnowledgeBody("", "frischer Inhalt"), false);
    assert.equal(isTruncatedKnowledgeBody("   ", "frischer Inhalt"), false);
  });

  it("wertet eine leere Antwort bei vorhandenem Bestand als Kuerzung", () => {
    assert.equal(isTruncatedKnowledgeBody("x".repeat(1_000), ""), true);
    assert.equal(isTruncatedKnowledgeBody("x".repeat(1_000), undefined), true);
  });
});

describe("resolveKnowledgeUpdateTimeoutMs", () => {
  it("bleibt fuer kleine Ausgaben bei mindestens dem bisherigen Standard", () => {
    assert.equal(resolveKnowledgeUpdateTimeoutMs(500), 30_000);
    assert.equal(resolveKnowledgeUpdateTimeoutMs(0), 30_000);
  });

  it("waechst mit dem Ausgabebudget", () => {
    // Der Fall, der seit dem 01.07.2026 in TimeoutError lief.
    const bernd = resolveKnowledgeUpdateTimeoutMs(resolveKnowledgeUpdateMaxTokens("x".repeat(11_011)));
    assert.ok(bernd > 30_000, `30 s reichten nicht, bekam ${bernd}`);
    assert.ok(bernd > resolveKnowledgeUpdateTimeoutMs(3_000), "mehr Token, mehr Zeit");
  });

  it("deckelt nach oben und vertraegt Unsinn", () => {
    assert.equal(resolveKnowledgeUpdateTimeoutMs(32_000), 800_000);
    assert.equal(resolveKnowledgeUpdateTimeoutMs(128_000), 900_000);
    assert.equal(resolveKnowledgeUpdateTimeoutMs(1_000_000), 900_000);
    assert.equal(resolveKnowledgeUpdateTimeoutMs(undefined), 30_000);
    assert.equal(resolveKnowledgeUpdateTimeoutMs(-5), 30_000);
  });
});

describe("budget for the real ratio (<= 1.9 chars per token)", () => {
  it("gives Bernd's 6606 character body far more than the 3402 that ran into the limit", () => {
    const budget = resolveKnowledgeUpdateMaxTokens("x".repeat(6_606), { extraChars: 1_500 });
    assert.ok(budget >= 6_000, `got ${budget}`);
    // 6606 + 1500 chars at 1.9 chars/token must fit.
    assert.ok(budget > Math.ceil(8_106 / 1.9), `got ${budget}`);
  });

  it("counts the new entries block", () => {
    const base = resolveKnowledgeUpdateMaxTokens("x".repeat(10_000));
    const more = resolveKnowledgeUpdateMaxTokens("x".repeat(10_000), { extraChars: 4_000 });
    assert.ok(more > base);
  });

  it("knowledgeBodyFitsBudget refuses a body that cannot fit under the cap", () => {
    assert.equal(knowledgeBodyFitsBudget(6_606, 1_500), true);
    assert.equal(knowledgeBodyFitsBudget(54_000, 1_500), false);
    assert.equal(knowledgeBodyFitsBudget(54_000, 1_500, 64_000), true);
  });
});

describe("knowledge body capacity and compaction", () => {
  for (const [cap, capacity, trigger, target] of [
    [16_000, 25_217, 21_435, 15_130],
    [32_000, 53_043, 45_087, 31_826],
    [128_000, 220_000, 187_000, 132_000],
  ]) {
    it(`uses the full ${cap} token budget for batches and leaves room after compaction`, () => {
      assert.equal(knowledgeBodyCapacityChars(cap), capacity);
      assert.equal(knowledgeBodyFitsBudget(capacity, 0, cap), true);
      assert.equal(knowledgeBodyFitsBudget(capacity, 1, cap), false);
      assert.equal(fitKnowledgeBatchSize(capacity - 530, [530, 1], { cap }), 1);
      assert.equal(fitKnowledgeBatchSize(target, Array(12).fill(530), { cap }), 12);
      assert.equal(COMPACTION_TRIGGER_RATIO, 0.85);
      assert.equal(COMPACTION_TARGET_RATIO, 0.6);
      assert.deepEqual(knowledgeCompactionLimits(cap), { capacityChars: capacity, triggerChars: trigger, targetChars: target });
      const currentBody = "x".repeat(trigger + 1);
      assert.ok(target > currentBody.length * 0.35);
      assert.ok(assessCompactionResult({ currentBody, compactedBody: "x".repeat(target), cap }).ok);
    });
  }

  it("keeps the 35 % floor within capacity and uses half the target only for oversized bodies", () => {
    const verdict = (before, after) => assessCompactionResult({
      currentBody: "x".repeat(before), compactedBody: "y".repeat(after), cap: 16_000,
    });
    assert.equal(verdict(25_217, 8_825).reason, "collapsed");
    assert.ok(verdict(25_217, 8_826).ok);
    assert.ok(verdict(60_000, 15_130).ok);
    assert.ok(verdict(60_000, 7_565).ok);
    assert.equal(verdict(60_000, 7_564).reason, "collapsed");
  });
});

describe("assessKnowledgeResult", () => {
  const body = "- **2026-12-01**: Alpha entry with enough text\n".repeat(40);
  it("rejects stopReason length even when the length looks plausible", () => {
    const r = assessKnowledgeResult({ currentBody: body, updatedBody: body + "- ok\n", stopReason: "length", mode: "integrate" });
    assert.deepEqual(r, { ok: false, reason: "stop-reason-length" });
  });
  it("rejects output at the token limit when no stopReason is reported", () => {
    const r = assessKnowledgeResult({ currentBody: body, updatedBody: body + "- ok\n", outputTokens: 3402, maxTokens: 3402 });
    assert.equal(r.reason, "output-at-limit");
    const r2 = assessKnowledgeResult({ currentBody: body, updatedBody: body + "- ok\n", outputTokens: 3401, maxTokens: 3402 });
    assert.equal(r2.reason, "output-at-limit");
  });
  it("accepts output near the limit when the host says stop", () => {
    const r = assessKnowledgeResult({ currentBody: body, updatedBody: body + "- ok\n", stopReason: "stop", outputTokens: 3402, maxTokens: 3402 });
    assert.equal(r.ok, true);
  });
  it("rejects a body ending in a bullet stub like the real file", () => {
    const r = assessKnowledgeResult({ currentBody: body, updatedBody: body + "- **2026-" });
    assert.equal(r.reason, "incomplete-last-line");
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: body + "- **Name** is **open" }).reason, "incomplete-last-line");
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: body + "- " }).reason, "incomplete-last-line");
  });
  it("rejects results shorter than 85 percent of the current body, accepts 90 percent", () => {
    const cur = "word ".repeat(2_000);
    assert.equal(assessKnowledgeResult({ currentBody: cur, updatedBody: cur.slice(0, Math.floor(cur.length * 0.8)) }).reason, "shorter-than-before");
    assert.equal(assessKnowledgeResult({ currentBody: cur, updatedBody: cur.slice(0, Math.floor(cur.length * 0.9)) + "\n- done" }).ok, true);
  });
  it("accepts a complete answer and an empty current body", () => {
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: body + "- **2026-12-11**: new thing\n", stopReason: "stop", outputTokens: 900, maxTokens: 6000 }).ok, true);
    assert.equal(assessKnowledgeResult({ currentBody: "", updatedBody: "# Fresh\n- a" }).ok, true);
  });
  it("integration ignores the removed compact mode: 50 % is still shorter-than-before", () => {
    const big = "line of knowledge number x\n".repeat(300);
    assert.equal(assessKnowledgeResult({ currentBody: big, updatedBody: big.slice(0, big.length * 0.5), mode: "compact" }).reason, "shorter-than-before");
  });
  it("treats missing host fields as fail-open but keeps the line and length checks", () => {
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: body + "- fine\n" }).ok, true);
  });
});

describe("assessKnowledgeResult: reviewer cases", () => {
  const body = "- **2026-12-01**: Alpha entry with enough text\n".repeat(40);
  it("a complete answer may be shorter (merged duplicates) when the host reports stop", () => {
    const upd = body.slice(0, Math.floor(body.length * 0.75)) + "\n- done";
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: upd, stopReason: "stop" }).ok, true);
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: upd, outputTokens: 500, maxTokens: 6000 }).ok, true);
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: upd }).reason, "shorter-than-before");
  });
  it("flags a result as unverifiable when neither stop reason nor usage is known", () => {
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: body + "- ok\n" }).verifiable, false);
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: body + "- ok\n", stopReason: "stop" }).verifiable, true);
  });
  it("odd bold markers only count on bullet lines", () => {
    assert.equal(assessKnowledgeResult({ currentBody: "**Titel", updatedBody: "**Titel\nRest des Satzes**" }).ok, true);
    assert.equal(assessKnowledgeResult({ currentBody: body, updatedBody: body + "- Notiz **hier" }).reason, "incomplete-last-line");
  });
  it("a bullet line with an odd marker that the stored body already ended with is carried over", () => {
    const cur = body + "- Notiz endet auf Fett **hier";
    assert.equal(assessKnowledgeResult({ currentBody: cur, updatedBody: cur + "\n- neu **hier" }).reason, "incomplete-last-line");
    assert.equal(assessKnowledgeResult({ currentBody: cur, updatedBody: body + "- neu\n- Notiz endet auf Fett **hier" }).ok, true);
  });
});

describe("dropIncompleteTail", () => {
  it("keeps a legitimate last line with an odd bold marker", () => {
    const b = "# T\n- **2026-12-10**: Notiz endet auf Fett **hier";
    assert.deepEqual(dropIncompleteTail(b), { body: b, dropped: false });
    assert.deepEqual(dropIncompleteTail("- Notiz **hier"), { body: "- Notiz **hier", dropped: false });
  });
  it("drops a dangling fragment line and nothing else", () => {
    const r = dropIncompleteTail("# T\n- **2026-12-08**: ok\n- **2026-");
    assert.equal(r.dropped, true);
    assert.equal(r.body, "# T\n- **2026-12-08**: ok");
  });
  it("leaves a complete body untouched", () => {
    const b = "# T\n- **2026-12-08**: ok\n";
    assert.deepEqual(dropIncompleteTail(b), { body: b, dropped: false });
  });
});

describe("verifyIntegratedMemories", () => {
  const body = "## Projekte\n- **2026-12-05**: Server Hetzner Falkenstein migriert, Budget 450 Euro, Ansprechpartner Meier.\n";
  it("verifies a card whose distinctive terms are in the body, even reworded", () => {
    const r = verifyIntegratedMemories(body, [
      { id: "a", text: "Meier hat die Migration des Servers bei Hetzner Falkenstein am 2026-12-05 abgeschlossen, Budget 450 Euro." },
    ]);
    assert.deepEqual(r.verified.map((m) => m.id), ["a"]);
  });
  it("reports a missing card as not found", () => {
    const r = verifyIntegratedMemories(body, [
      { id: "b", text: "Familie Schneider plant Urlaub in Norwegen im August 2027 mit Wohnmobil." },
    ]);
    assert.deepEqual(r.missing.map((m) => m.id), ["b"]);
  });
  it("splits a mixed batch (3 of 5)", () => {
    const mk = (id, text) => ({ id, text });
    const b = "Alpha Projekt Zeitplan 2026-12-05 Budget 450\nGamma Rechnung Nummer 98765 bezahlt\nDelta Wartungsfenster Sonntag 03:00 Uhr";
    const r = verifyIntegratedMemories(b, [
      mk("1", "Alpha Projekt Zeitplan 2026-12-05 Budget 450"),
      mk("2", "Beta Kooperation Vertrag Unterzeichnung Januar 2027 Tokio"),
      mk("3", "Gamma Rechnung Nummer 98765 bezahlt"),
      mk("4", "Epsilon Konferenz Lissabon Anmeldung 31.01.2027 Reisekosten 1200"),
      mk("5", "Delta Wartungsfenster Sonntag 03:00 Uhr"),
    ]);
    assert.equal(r.verified.length, 3);
    assert.deepEqual(r.missing.map((m) => m.id), ["2", "4"]);
  });
  it("numbers and dates already in the body do not verify a card without its words", () => {
    const b = "- **2026-12-10**: Termin am 12.12. um 10:30 Uhr\n- Unrelated entry";
    const card = { id: "z", text: "Neuer Termin 12.12. 10:30 und 2026-12-10 bestätigt Zahnarztpraxis Müller wegen Wurzelbehandlung" };
    assert.deepEqual(verifyIntegratedMemories(b, [card]).missing.map((m) => m.id), ["z"]);
    const withWords = b + "\n- Zahnarztpraxis Müller: Wurzelbehandlung";
    assert.equal(verifyIntegratedMemories(withWords, [card]).verified.length, 1);
  });
  it("cannot judge a card without distinctive terms and lets it pass", () => {
    assert.equal(verifyIntegratedMemories("x", [{ id: "z", text: "ja ok" }]).verified.length, 1);
  });
});

describe("assessCompactionResult", () => {
  const body = ("## Bereich\n" + Array.from({ length: 200 }, (_, i) => `- Eintrag ${i} mit Inhalt zur Planung`).join("\n"));
  const lines = (n) => "## Bereich\n" + Array.from({ length: n }, (_, i) => `- verdichtet ${i} mit Inhalt`).join("\n");
  it("accepts strong shortening (about 45 %) but not a result below 35 % even with many bullets", () => {
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: body.slice(0, body.length * 0.45).replace(/\n[^\n]*$/, ""), stopReason: "stop" }).ok, true);
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: lines(20), stopReason: "stop" }).reason, "collapsed");
  });
  it("maxRatio lets the caller accept a smaller gain, but never no gain", () => {
    const ninetyFive = body.slice(0, body.length * 0.95).replace(/\n[^\n]*$/, "");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: ninetyFive }).reason, "not-shorter");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: ninetyFive, maxRatio: 0.98 }).ok, true);
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: body, maxRatio: 5 }).reason, "not-shorter");
  });
  it("rejects empty, truncated, incomplete, not-shorter, collapsed and heading-less results", () => {
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: "  " }).reason, "empty");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: lines(50), stopReason: "length" }).reason, "stop-reason-length");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: lines(50), stopReason: "max_tokens" }).reason, "stop-reason-length");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: lines(50), outputTokens: 990, maxTokens: 1000 }).reason, "output-at-limit");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: lines(50) + "\n- **2026-" }).reason, "incomplete-last-line");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: body.slice(0, body.length * 0.95) }).reason, "not-shorter");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: lines(3) }).reason, "collapsed");
    assert.equal(assessCompactionResult({ currentBody: body, compactedBody: lines(110).replace("## Bereich\n", "") }).reason, "lost-headings");
  });
});

describe("fitKnowledgeBatchSize", () => {
  it("returns the largest batch that fits and 0 when not even one card fits or none exist", () => {
    const cards = Array.from({ length: 24 }, () => 526);
    const n = fitKnowledgeBatchSize(46_000, cards);
    assert.ok(n >= 1 && n < 24);
    assert.equal(knowledgeBodyFitsBudget(46_000, n * 526 + n - 1), true);
    assert.equal(knowledgeBodyFitsBudget(46_000, (n + 1) * 526 + n), false);
    assert.equal(fitKnowledgeBatchSize(46_000, cards.slice(0, 2)), 2);
    assert.equal(fitKnowledgeBatchSize(46_000, [60_000]), 0);
    assert.equal(fitKnowledgeBatchSize(46_000, []), 0);
    assert.equal(fitKnowledgeBatchSize(54_000, cards), 0);
  });
  it("counts the curator note", () => {
    assert.ok(fitKnowledgeBatchSize(46_000, [526, 526, 526], { noteChars: 6_000 }) < 3);
  });
});

describe("knowledge_update output limits", () => {
  it("uses agent, global, then default and accepts both endpoints", () => {
    const settings = { knowledgeMaxTokens: 4000, agents: { main: { knowledgeMaxTokens: 128000 } } };
    assert.deepEqual(resolveKnowledgeBudget(settings, "main"), { cap: 128000, source: "agent" });
    assert.deepEqual(resolveKnowledgeBudget(settings, "other"), { cap: 4000, source: "global" });
    assert.deepEqual(resolveKnowledgeBudget({}, "main"), { cap: 32000, source: "default" });
    assert.equal(resolveEffectiveConfig({}).schicht15.knowledgeMaxTokens, 32000);
    assert.deepEqual(resolveEffectiveConfig({ schicht15: settings }).schicht15.agents, settings.agents);
    assert.equal(fitKnowledgeBatchSize(25_000, Array(24).fill(530)), 24);
  });

  it("warns and uses the default even for an invalid override above a valid global", () => {
    for (const bad of [3999, 128001, 4000.1, "5000", null, false, NaN, Infinity]) {
      const warnings = [];
      const logger = { warn: (line) => warnings.push(line) };
      const settings = { knowledgeMaxTokens: 50000, agents: { main: { knowledgeMaxTokens: bad } } };
      assert.deepEqual(resolveKnowledgeBudget(settings, "main", logger), { cap: 32000, source: "default" });
      assert.equal(resolveEffectiveConfig({ schicht15: settings }, { logger }).schicht15.agents.main.knowledgeMaxTokens, 32000);
      assert.equal(resolveEffectiveConfig({ schicht15: { knowledgeMaxTokens: bad } }, { logger }).schicht15.knowledgeMaxTokens, 32000);
      assert.equal(warnings.length, 3);
      assert.equal(settings.agents.main.knowledgeMaxTokens, bad);
    }
  });
});

it("knowledge fallback lists default globally only, and both levels reject invalid model IDs", () => {
  assert.deepEqual(resolveEffectiveConfig({}).schicht15.knowledgeFallbackModels, []);
  const settings = { knowledgeFallbackModels: ["provider/a"], agents: { main: {}, other: { knowledgeFallbackModels: [] } } };
  assert.deepEqual(resolveEffectiveConfig({ schicht15: settings }).schicht15.agents, settings.agents);
  for (const knowledgeFallbackModels of ["model", [42], [""], ["a\nb"]]) {
    const row = { knowledgeFallbackModels };
    assert.throws(() => resolveEffectiveConfig({ schicht15: row }), /knowledgeFallbackModels/);
    assert.throws(() => resolveEffectiveConfig({ schicht15: { agents: { main: row } } }), /knowledgeFallbackModels/);
  }
});
