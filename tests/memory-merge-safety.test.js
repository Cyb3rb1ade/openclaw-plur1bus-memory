import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeMemoryText,
  extractSalientTerms,
  extractStructuredDifferences,
  hasMeaningfulDifference,
  isSafeDuplicate,
  validateMergedTextPreservesFacts,
} from "../lib/memory-merge-safety.js";

describe("normalizeMemoryText", () => {
  it("lowercases and trims", () => {
    assert.strictEqual(normalizeMemoryText("  Hello World  "), "hello world");
  });
  it("removes punctuation", () => {
    assert.strictEqual(normalizeMemoryText("Hello, World!"), "hello world");
  });
  it("collapses whitespace", () => {
    assert.strictEqual(normalizeMemoryText("Hello   World"), "hello world");
  });
  it("returns empty string for non-string input", () => {
    assert.strictEqual(normalizeMemoryText(null), "");
    assert.strictEqual(normalizeMemoryText(undefined), "");
    assert.strictEqual(normalizeMemoryText(123), "");
  });
});

describe("extractSalientTerms", () => {
  it("extracts numbers and versions", () => {
    const terms = extractSalientTerms("Deployment läuft auf Node 20.");
    assert.ok(terms.numbers.has("20"));
    assert.ok(terms.versions.has("node 20"));
  });
  it("extracts titlecase tokens as entities", () => {
    const terms = extractSalientTerms("Projekt Alpha nutzt Auth-Service.");
    assert.ok(terms.entities.has("alpha"));
  });
  it("extracts technologies and databases", () => {
    const terms = extractSalientTerms("Wir nutzen Postgres.");
    assert.ok(terms.technologies.has("postgres") || terms.databases.has("postgres"));
  });
  it("detects negation markers", () => {
    const terms = extractSalientTerms("User mag React nicht mehr.");
    assert.strictEqual(terms.hasNegation, true);
  });
  it("detects temporal/status markers", () => {
    const terms = extractSalientTerms("Früher nutzten wir MySQL, statt Postgres.");
    assert.strictEqual(terms.hasTemporalMarker, true);
  });
});

describe("hasMeaningfulDifference", () => {
  it("detects different project names", () => {
    assert.strictEqual(
      hasMeaningfulDifference("Projekt Alpha nutzt den Auth-Service.", "Projekt Beta nutzt den Auth-Service."),
      true
    );
  });
  it("detects different technologies", () => {
    assert.strictEqual(hasMeaningfulDifference("User mag React.", "User mag Vue."), true);
  });
  it("detects different databases", () => {
    assert.strictEqual(hasMeaningfulDifference("Wir nutzen Postgres.", "Wir nutzen MySQL."), true);
  });
  it("detects different versions", () => {
    assert.strictEqual(hasMeaningfulDifference("Deployment läuft auf Node 20.", "Deployment läuft auf Node 22."), true);
  });
  it("detects different meanings for same entity", () => {
    assert.strictEqual(hasMeaningfulDifference("Dreamdale ist ein Festival.", "Dreamdale ist eine fiktive Stadt."), true);
  });
  it("returns false for exact duplicates", () => {
    assert.strictEqual(hasMeaningfulDifference("User prefers concise answers.", "User prefers concise answers."), false);
  });
  it("returns false for safe paraphrases", () => {
    assert.strictEqual(hasMeaningfulDifference("User prefers concise answers.", "The user prefers concise answers."), false);
  });
  it("returns false for equivalent tech synonyms", () => {
    assert.strictEqual(hasMeaningfulDifference("Projekt Alpha nutzt Node 20.", "Projekt Alpha nutzt Node.js 20."), false);
  });
  it("detects negation differences", () => {
    assert.strictEqual(hasMeaningfulDifference("User mag React.", "User mag React nicht mehr."), true);
  });
  it("detects temporal/status differences", () => {
    assert.strictEqual(hasMeaningfulDifference("Wir nutzen Postgres.", "Früher nutzten wir Postgres."), true);
  });
  it("returns false for single-word variants of otherwise identical facts", () => {
    assert.strictEqual(
      hasMeaningfulDifference("Projekt Alpha nutzt den Auth-Service intern.", "Projekt Alpha nutzt den Auth-Service extern."),
      false
    );
  });
});

describe("isSafeDuplicate", () => {
  it("accepts exact duplicates", () => {
    assert.strictEqual(isSafeDuplicate("User prefers concise answers.", "User prefers concise answers."), true);
  });
  it("accepts safe paraphrases", () => {
    assert.strictEqual(isSafeDuplicate("User prefers concise answers.", "The user prefers concise answers."), true);
  });
  it("rejects different technologies", () => {
    assert.strictEqual(isSafeDuplicate("User mag React.", "User mag Vue."), false);
  });
  it("rejects different databases", () => {
    assert.strictEqual(isSafeDuplicate("Wir nutzen Postgres.", "Wir nutzen MySQL."), false);
  });
  it("rejects different project names", () => {
    assert.strictEqual(
      isSafeDuplicate("Projekt Alpha nutzt den Auth-Service.", "Projekt Beta nutzt den Auth-Service."),
      false
    );
  });
  it("rejects different versions", () => {
    assert.strictEqual(isSafeDuplicate("Deployment läuft auf Node 20.", "Deployment läuft auf Node 22."), false);
  });
  it("rejects complementary phrases that should be merged", () => {
    assert.strictEqual(
      isSafeDuplicate("Original fact about cats", "Additional cat fact"),
      false
    );
  });
  it("accepts canonicalised tech synonyms", () => {
    assert.strictEqual(isSafeDuplicate("Wir nutzen Postgres.", "Wir nutzen PostgreSQL."), true);
  });
});

describe("validateMergedTextPreservesFacts", () => {
  it("passes when merged text preserves both facts", () => {
    assert.strictEqual(
      validateMergedTextPreservesFacts(
        "User prefers concise answers.",
        "The user prefers concise answers.",
        "User prefers concise answers."
      ),
      true
    );
  });
  it("fails when merged text drops a technology", () => {
    assert.strictEqual(
      validateMergedTextPreservesFacts(
        "Projekt Alpha nutzt Node 20.",
        "Projekt Alpha nutzt Node.js 20.",
        "Projekt Alpha nutzt eine Runtime."
      ),
      false
    );
  });
  it("fails when merged text drops a number", () => {
    assert.strictEqual(
      validateMergedTextPreservesFacts(
        "Deployment läuft auf Node 20.",
        "Deployment läuft auf Node 22.",
        "Deployment läuft auf Node."
      ),
      false
    );
  });
  it("fails when merged text drops an entity", () => {
    assert.strictEqual(
      validateMergedTextPreservesFacts(
        "Dreamdale ist ein Festival.",
        "Dreamdale ist eine fiktive Stadt.",
        "Dreamdale ist etwas."
      ),
      false
    );
  });
  it("accepts singular/plural variants", () => {
    assert.strictEqual(
      validateMergedTextPreservesFacts(
        "Original fact about cats",
        "Another cat fact",
        "Original fact about cats and another cat fact"
      ),
      true
    );
  });
});

it("V2-8: unit case and compound denominators survive normalization", () => {
  assert.equal(validateMergedTextPreservesFacts("Input 5 Mb/s", "Output 6 MB/s", "Input 5 MB/s und Output 6 Mb/s"), false);
  for (const pair of [["5 Mb/s", "5 MB/s"], ["5 mA", "5 MA"], ["5 mg/ml", "5 mg/mL"]]) {
    const [a,b] = pair.map(v => "Rate " + v);
    assert.equal(isSafeDuplicate(a,b), false);
    assert.ok(hasMeaningfulDifference(a,b));
    assert.equal(validateMergedTextPreservesFacts(a,a,b), false);
  }
});
it("V2-9: synthesis cannot add or reassign a negation", () => {
  assert.equal(validateMergedTextPreservesFacts("Anna mag Bernd", "Anna mag Bernd sehr", "Anna mag Bernd nicht sehr"), false);
  assert.equal(validateMergedTextPreservesFacts("Anna mag Bernd nicht", "Anna mag Eva", "Anna mag Bernd, Anna mag Eva nicht"), false);
});

for (const [left, right] of [
  ["Mara war Projektleiterin. Tim ist Entwickler.", "Mara ist Projektleiterin. Tim war Entwickler."],
  ["Mara was project lead and Tim is developer", "Mara is project lead and Tim was developer"],
  ["Mara nutzt React für das Kundenportal", "Mara mag React für das Kundenportal"],
  ["Mara likes React. Tim uses React.", "Mara uses React. Tim likes React."],
  ["Mara uses React", "Mara prefers React"],
]) it("N39-2-2/3 verb meaning stays with each fact " + left, () => {
  assert.equal(isSafeDuplicate(left, right), false);
  assert.equal(isSafeDuplicate(right, left), false);
  assert.equal(hasMeaningfulDifference(left, right), true);
  assert.equal(validateMergedTextPreservesFacts(left, right, right), false);
  assert.equal(validateMergedTextPreservesFacts(left, right, left), false);
  assert.equal(validateMergedTextPreservesFacts(left, right, left + " " + right), true);
  assert.equal(isSafeDuplicate(left, left.replace("Mara", "Die Mara")), true);
});

for (const [left, right, changed] of [
  ["Mara war im Kundenportal für React zuständig.", "Mara war im Kundenportal für React technisch zuständig.", "Mara ist im Kundenportal für React technisch zuständig."],
  ["Mara uses React", "Mara uses React daily", "Mara likes React daily"],
  ["Mara mag React", "Mara mag React sehr", "Mara nutzt React sehr"],
]) it("N40-2-3 synthesis preserves the shared verb " + left, () => {
  assert.equal(validateMergedTextPreservesFacts(left, right, changed), false);
  assert.equal(validateMergedTextPreservesFacts(left, right, right), true);
});

it("N62-H-5 synthesis keeps the verb that only one source has", () => {
  const home = "Mara wohnt in Bonn";
  for (const [fact, changed] of [
    ["Mara war Projektleiterin", "Mara, Projektleiterin, wohnt in Bonn"],
    ["Mara nutzt React", "Mara bevorzugt React und wohnt in Bonn"],
    ["Mara mag Tim", "Mara wohnt in Bonn, Tim"],
  ]) {
    assert.equal(validateMergedTextPreservesFacts(fact, home, changed), false, changed);
    assert.equal(validateMergedTextPreservesFacts(home, fact, changed), false, changed);
    assert.equal(validateMergedTextPreservesFacts(fact, home, `${fact} und wohnt in Bonn`), true, fact);
  }
});

for (const [left, right] of [
  ["Mara wohnt bei Berlin.", "Mara wohnt in Berlin."],
  ["Mara works for Alex", "Mara works with Alex"],
  ["Mara works in Berlin and Tim works at London", "Mara works at Berlin and Tim works in London"],
]) it("N40-2-4 prepositions qualify their neighbors " + left, () => {
  assert.equal(isSafeDuplicate(left, right), false);
  assert.equal(hasMeaningfulDifference(left, right), true);
  assert.equal(validateMergedTextPreservesFacts(left, right, right), false);
  assert.equal(validateMergedTextPreservesFacts(left, right, left + " " + right), true);
  assert.equal(isSafeDuplicate(left, left.replace("Mara", "Die Mara")), true);
});

it("N40-2-4 a new context may extend a statement but must survive synthesis", () => {
  const short = "User prefers dark mode", full = short + " in all applications";
  assert.equal(isSafeDuplicate(full, short), false);
  assert.equal(hasMeaningfulDifference(full, short), false);
  assert.equal(validateMergedTextPreservesFacts(full, short, full), true);
  assert.equal(validateMergedTextPreservesFacts(full, short, short), false);
});

it("N40-2-4 a shared complement can attach to the more specific role", () => {
  const works = "Alice works at Acme Corp.", role = "Alice is engineer at Acme Corp.";
  assert.equal(validateMergedTextPreservesFacts(works, role, "Alice works as engineer at Acme Corp."), true);
  assert.equal(validateMergedTextPreservesFacts(works, role, "Alice works as engineer for Acme Corp."), false);
});

it("N41-2-3 hostname label separators survive dedupe and synthesis", () => {
  const a = "Der Server heißt db-prod.example.org";
  const b = "Der Server heißt db.prod.example.org";
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(isSafeDuplicate(a, "Der Server heißt DB-PROD.EXAMPLE.ORG."), true);
  assert.equal(hasMeaningfulDifference(a, b), true);
  assert.equal(validateMergedTextPreservesFacts(a, b, b), false);
  assert.equal(validateMergedTextPreservesFacts(a, b, a + ". " + b), true);
});

it("N41-2-4 a change of pronoun keeps distinct statements", () => {
  const a = "Paul und Lisa arbeiten zusammen. Er leitet Projekt Atlas.";
  const b = a.replace("Er", "Sie");
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(hasMeaningfulDifference(a, b), true);
  assert.equal(validateMergedTextPreservesFacts(a, b, a), false);
  assert.equal(validateMergedTextPreservesFacts(a, b, a + " " + b), true);
});

it("N41-2-3 a period before a long suffix is not a DNS label separator", () => {
  const fact = "The nightly export starts at midnight UTC.";
  assert.equal(validateMergedTextPreservesFacts(fact, fact, fact + "x".repeat(64)), true);
});

it("N42-2-5 reject a subject change introduced only by the synthesis", () => {
  const a = "Paul und Lisa arbeiten zusammen. Er leitet Projekt Atlas.";
  const b = a.replace("Atlas.", "Atlas erfolgreich.");
  assert.equal(validateMergedTextPreservesFacts(a, b, b), true);
  assert.equal(validateMergedTextPreservesFacts(a, b, b.replace("Er", "Sie")), false);
  assert.equal(validateMergedTextPreservesFacts(a, b, a + " " + b), true);
});

it("N43-2-5 keeps roles separate from preferences and usage", () => {
  for (const [a, b] of [
    ["Mara ist die Projektleiterin.", "Mara mag die Projektleiterin."],
    ["Mara was the pilot.", "Mara uses the pilot."],
  ]) {
    assert.equal(isSafeDuplicate(a, b), false);
    assert.equal(validateMergedTextPreservesFacts(a, b, b), false);
    assert.equal(validateMergedTextPreservesFacts(a, b, a + " " + b), true);
  }
});

it("N43-2-6 rejects new numbers even when neither source contains a number", () => {
  const a = "Mara betreut Projekt Atlas ehrenamtlich.";
  const b = "Mara betreut Projekt Atlas ehrenamtlich allein.";
  assert.equal(validateMergedTextPreservesFacts(a, b, b.replace(".", " seit 2024.")), false);
  assert.equal(validateMergedTextPreservesFacts(a, b, b), true);
});

it("N44-2-5 keep the shared order of participants through synthesis", () => {
  const a = "Mara unterstützt Jonas ehrenamtlich.";
  const b = "Mara unterstützt Jonas ehrenamtlich allein.";
  assert.equal(validateMergedTextPreservesFacts(a, b, "Jonas unterstützt Mara ehrenamtlich allein."), false);
  assert.equal(validateMergedTextPreservesFacts(a, b, b), true);
});

it("N44-2-6 quoted identifiers keep their spelling before word normalization", () => {
  const a = "Build nutzt `feature_enabled`.";
  for (const b of ["Build nutzt `feature-enabled`.", "Build nutzt `Feature_enabled`."]) {
    assert.equal(isSafeDuplicate(a, b), false);
    assert.equal(hasMeaningfulDifference(a, b), true);
    assert.equal(validateMergedTextPreservesFacts(a, a, b), false);
  }
  assert.equal(isSafeDuplicate(a, a), true);
  assert.equal(validateMergedTextPreservesFacts(a, a, a), true);
});

it("N45-2-1 an extra modifier does not turn a role reversal into a duplicate", () => {
  const a = "Mara unterstützt Jonas regelmäßig ehrenamtlich seit vielen Jahren jeden Montag.";
  const b = "Jonas unterstützt Mara regelmäßig ehrenamtlich seit vielen Jahren jeden Montag allein.";
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(hasMeaningfulDifference(b, a), true);
  assert.equal(isSafeDuplicate(a, b.replace("Jonas unterstützt Mara", "Mara unterstützt Jonas")), true);
});

it("N45-2-2 keep arithmetic operators and their operands in duplicates and synthesis", () => {
  for (const space of ["", " "]) {
    const a = "Berechnung = Umsatz" + space + "*" + space + "Faktor";
    const b = a.replace("*", "/");
    assert.equal(isSafeDuplicate(a, b), false);
    assert.equal(hasMeaningfulDifference(a, b), true);
    assert.equal(validateMergedTextPreservesFacts(a, a, b), false);
    assert.equal(validateMergedTextPreservesFacts(a, a, a), true);
  }
  assert.equal(isSafeDuplicate("Kosten\n* Umsatz", "Kosten\n- Umsatz"), true);
});

it("N46-2-1 preserve grouping even when adjacent formula operands are unchanged", () => {
  const a = "Ergebnis = Umsatz + Bonus × Faktor";
  const b = "Ergebnis = (Umsatz + Bonus) × Faktor";
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(validateMergedTextPreservesFacts(b, b, a), false);
  assert.equal(validateMergedTextPreservesFacts(a, a, b), false);
  assert.equal(isSafeDuplicate(b, b.replace("(", "( ").replace(")", " )")), true);
});

it("N46-2-2 compare the entire name sequence after an introductory clause", () => {
  const intro = "Mara und Jonas berichten, dass ";
  const a = intro + "Mara regelmäßig Jonas ehrenamtlich seit vielen Jahren jeden Montag unterstützt.";
  const b = intro + "Jonas regelmäßig Mara ehrenamtlich seit vielen Jahren jeden Montag allein unterstützt.";
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(hasMeaningfulDifference(b, a), true);
  assert.equal(isSafeDuplicate(a, b.replace("Jonas regelmäßig Mara", "Mara regelmäßig Jonas")), true);
});

it("N46-2-9 numerical division spacing in formulas is immaterial", () => {
  for (const sep of [" / ", " /", "/ "]) {
    const a = "Formel = 6/2";
    const b = "Formel = 6" + sep + "2";
    assert.equal(isSafeDuplicate(a, b), true, b);
    assert.equal(validateMergedTextPreservesFacts(a, a, b), true);
  }
  assert.equal(isSafeDuplicate("Ordner 6/2", "Ordner 6 / 2"), false);
});

it("N47-2-2 unary minus changes a formula, while a list marker does not", () => {
  for (const prefix of ["Korrektur = ", "Kosten = (", "Formel = x * "]) {
    const value = prefix + "Saldo";
    const negative = prefix + "-Saldo";
    assert.equal(isSafeDuplicate(value, negative), false);
    assert.equal(validateMergedTextPreservesFacts(negative, negative, value), false);
    assert.equal(isSafeDuplicate(negative, prefix + "- Saldo"), true);
  }
  assert.equal(isSafeDuplicate("- Saldo", "Saldo"), true);
});

it("N47-2-3 a distinguishing capital after a noun is retained", () => {
  const text = "Werk A liefert Ersatzteile";
  const shorter = "Werk liefert Ersatzteile";
  assert.equal(isSafeDuplicate(text, shorter), false);
  assert.equal(validateMergedTextPreservesFacts(text, text, shorter), false);
  assert.equal(isSafeDuplicate("A factory produces parts", "The factory produces parts"), true);
});

it("N47-2-9 language suffixes do not turn nearby prose into a formula", () => {
  assert.equal(isSafeDuplicate("Mara nutzt C++ (privat).", "Mara nutzt C++ privat."), true);
  assert.equal(isSafeDuplicate("Mara nutzt C++ (privat).", "Mara nutzt C privat."), false);
});

it("N48-2-8 binary minus in formulas tolerates spacing around operands", () => {
  const compact = "Saldo = Einnahmen-Ausgaben";
  for (const minus of [" -", "- ", " - "]) {
    const spaced = "Saldo = Einnahmen" + minus + "Ausgaben";
    assert.equal(isSafeDuplicate(compact, spaced), true);
    assert.equal(validateMergedTextPreservesFacts(compact, compact, spaced), true);
  }
  assert.equal(isSafeDuplicate(compact, "Saldo = Einnahmen Ausgaben"), false);
});

it("N48-2-9 title case does not change the English article", () => {
  const title = "Use A Docker Container";
  const sentence = "Use a Docker Container";
  assert.equal(isSafeDuplicate(title, sentence), true);
  assert.equal(validateMergedTextPreservesFacts(title, title, sentence), true);
  assert.equal(isSafeDuplicate("Werk A liefert", "Werk liefert"), false);
});

it("N49-2-6 the introduction cannot conceal a role reversal", () => {
  const a = "Mara unterstützt Jonas ehrenamtlich.";
  const b = "Mara unterstützt Jonas ehrenamtlich allein.";
  assert.equal(validateMergedTextPreservesFacts(a, b, "Mara und Jonas: Jonas unterstützt Mara ehrenamtlich allein."), false);
  assert.equal(validateMergedTextPreservesFacts(a, b, "Mara und Jonas: " + b), true);
});

it("N49-2-7 preserve exponents before groups", () => {
  const a = "Formel = x^(y + z)";
  const b = "Formel = x(y + z)";
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(validateMergedTextPreservesFacts(a, a, b), false);
  assert.equal(isSafeDuplicate(a, "Formel = x ^ (y + z)"), true);
});

it("N49-2-9 compact named division in a formula is not a path", () => {
  for (const space of [" / ", " /", "/ "]) {
    const a = "Quote = Umsatz/Kosten";
    const b = "Quote = Umsatz" + space + "Kosten";
    assert.equal(isSafeDuplicate(a, b), true);
    assert.equal(validateMergedTextPreservesFacts(a, a, b), true);
  }
  assert.equal(isSafeDuplicate("Ordner Umsatz/Kosten", "Ordner Umsatz / Kosten"), false);
});

it("N50-2-6 path assignments preserve every case-sensitive segment", () => {
  for (const prefix of ["Export = ", "Export="]) {
    assert.equal(isSafeDuplicate(prefix + "/srv/Team/archiv", prefix + "/srv/team/archiv"), false);
  }
});

it("N50-2-7 unary negation binds its operand but final punctuation does not", () => {
  assert.equal(isSafeDuplicate("Regel = !aktiv", "Regel = aktiv"), false);
  assert.equal(isSafeDuplicate("Regel = !(aktiv)", "Regel = (aktiv)"), false);
  assert.equal(isSafeDuplicate("Regel = aktiv!", "Regel = aktiv"), true);
});

it("N50-2-8 addition binds the right operand", () => {
  const a = "Die tägliche Berechnung lautet Summe = x + y";
  assert.equal(validateMergedTextPreservesFacts(a + ".", a + " netto.", a.replace("y", "z") + " netto."), false);
  assert.equal(validateMergedTextPreservesFacts(a + ".", a + " netto.", a + " netto."), true);
});

it("N50-2-9 a passive clause cannot reverse unchanged participant order", () => {
  const a = "Mara unterstützt Jonas ehrenamtlich.";
  const b = "Mara unterstützt Jonas ehrenamtlich allein.";
  const reversed = "Mara wird von Jonas ehrenamtlich allein unterstützt.";
  assert.equal(hasMeaningfulDifference(a, reversed), true);
  assert.equal(validateMergedTextPreservesFacts(a, b, reversed), false);
  assert.equal(validateMergedTextPreservesFacts(a, b, b), true);
});

it("N50-2-10 compact division also works before groups", () => {
  const a = "Quote = umsatz/(kosten + steuern)";
  assert.equal(isSafeDuplicate(a, "Quote = umsatz / (kosten + steuern)"), true);
  assert.equal(isSafeDuplicate(a, "Quote = umsatz (kosten + steuern)"), false);
});

it("N51-2-5 keep unary negation on the same group", () => {
  const a = "Regel = !(aktiv && bereit) || (genug && frei)";
  const b = "Regel = (aktiv && bereit) || !(genug && frei)";
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(validateMergedTextPreservesFacts(a, a, b), false);
});
it("N51-2-6 an adverb does not hide a passive role reversal", () => {
  const a = "Mara unterstützt Jonas ehrenamtlich.";
  const b = "Mara unterstützt Jonas ehrenamtlich allein.";
  assert.equal(validateMergedTextPreservesFacts(a, b, "Mara wird dabei von Jonas ehrenamtlich allein unterstützt."), false);
});
it("N51-2-7 modulo binds its divisor", () => {
  const a = "Die tägliche Berechnung lautet Rest = x % y";
  assert.equal(validateMergedTextPreservesFacts(a + ".", a + " netto.", a.replace("y", "z") + " netto."), false);
});
it("O-49 percentage spacing does not change the discount", () => {
  for (const gap of [" ", "\u202f", "\u00a0"]) {
    assert.equal(isSafeDuplicate("Rabatt 20%", "Rabatt 20" + gap + "%"), true);
  }
  assert.equal(isSafeDuplicate("Rabatt 20%", "Rabatt 20"), false);
});
it("N51-2-10 signed division tolerates spaces", () => {
  assert.equal(isSafeDuplicate("Rate = umsatz/-kosten", "Rate = umsatz / -kosten"), true);
  assert.equal(isSafeDuplicate("Rate = umsatz/-kosten", "Rate = umsatz / kosten"), false);
});

it("N52-2-5 passive durch cannot reverse the participants", () => {
  const a = "Mara unterstützt Jonas ehrenamtlich.";
  const b = "Mara unterstützt Jonas ehrenamtlich allein.";
  assert.equal(validateMergedTextPreservesFacts(a, b, "Mara wird dabei durch Jonas ehrenamtlich allein unterstützt."), false);
});

it("N52-2-6 preserve the position of negation on repeated terms", () => {
  const a = "Regel = aktiv && !bereit || test && bereit";
  const b = "Regel = aktiv && bereit || test && !bereit";
  assert.equal(isSafeDuplicate(a, b), false);
  assert.equal(validateMergedTextPreservesFacts(a, a, b), false);
  assert.equal(isSafeDuplicate(a, a.replace("!bereit", "! bereit")), true);
});

it("N53-2-3 preserves unary negation inside conditions without assignments", () => {
  for (const [a, b] of [
    ["if (!active)", "if (active)"],
    ["if (!active && ready)", "if (active && ready)"],
    ["if (ready && !active || active)", "if (ready && active || !active)"],
    ["if (!(active && ready))", "if ((active && ready))"],
    ["if (!active && a == b)", "if (active && a == b)"],
  ]) {
    assert.equal(isSafeDuplicate(a, b), false, a);
    assert.equal(isSafeDuplicate(b, a), false, b);
    assert.equal(validateMergedTextPreservesFacts(a, a, b), false);
    assert.equal(validateMergedTextPreservesFacts(a, b, a), false);
    assert.equal(validateMergedTextPreservesFacts(a, b, b), false);
  }
  assert.equal(isSafeDuplicate("if (!active)", "if (! active)"), true);
  assert.equal(isSafeDuplicate("Active! Ready.", "Active. Ready."), true);
});

it("N52-2-7 bind modulo to the signed divisor", () => {
  const a = "Die tägliche Berechnung lautet Rest = x % -y";
  assert.equal(validateMergedTextPreservesFacts(a + ".", a + " netto.", a.replace("y", "z") + " netto."), false);
  assert.equal(isSafeDuplicate(a, a.replace("-y", "y")), false);
});
