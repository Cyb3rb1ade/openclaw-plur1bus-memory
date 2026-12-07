import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { parseKnowledgeMd, searchCanonical } from "../lib/recall-pipeline.js";
import { forgetTempDir, makeTempDir } from "./helpers/temp-dir.js";

const intro = "Anfragen übernehmen wir täglich im Team, mit einer Referenznummer im Protokoll.";
const filler = Array.from({ length: 60 }, (_, i) => `- Routine ${i}. Die nächste Übergabe kommt ins Archiv.`).join("\n");

function setup(t, source, vectorFor, context = { agentId: "sample" }) {
  const workspace = makeTempDir("plur-lex-");
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    forgetTempDir(workspace);
  });
  mkdirSync(join(workspace, "memory"));
  writeFileSync(join(workspace, "memory", "KNOWLEDGE.md"), source);

  const calls = [];
  const embeddings = {
    async embed(text, requestContext) {
      calls.push(text);
      return vectorFor(text, requestContext);
    },
  };
  const find = (queryText, minScore = 0.5, topN = 2) =>
    searchCanonical(workspace, [0, 1], embeddings, minScore, topN, undefined, context, { queryText });
  return { calls, find };
}

it("selects a literal German bullet and reuses the original whole-section vector", async (t) => {
  const quote = "- Platinplakette. Das Hinterfach enthält den orangefarbenen Einsatz.";
  const source = ["# Standortverwaltung 📖", intro, filler, quote, ""].join("\n");
  const { find, calls } = setup(t, source, () => [0, 1]);

  const [hit] = await find("Wo liegt der Einsatz für die Platinplakette?");
  assert.equal(hit.excerpt, quote);
  assert.equal(hit.text, parseKnowledgeMd(source)[0].text);
  assert.deepEqual(calls, [hit.text.slice(0, 4000)]);

  const [fallback] = await find("Wo ist das genau?");
  assert.equal(fallback.excerpt, undefined);
  assert.equal(calls.length, 1);
});

it("preserves an intact English sentence within the display budget for a long heading", async (t) => {
  const heading = "A".repeat(80);
  const quote = "The custodial moonstone is recorded at the southern gate.";
  const paragraph = [...Array(32).fill(intro), quote].join(" ");
  const { find } = setup(t, `# ${heading}\n${paragraph}\n`, () => [0, 1]);

  const [hit] = await find("Which gate holds the custodial moonstone?");
  assert.ok(hit.excerpt?.includes(quote));
  assert.ok(hit.text.includes(hit.excerpt));
  assert.ok(`${heading} — ${hit.excerpt}`.length <= 400);
  assert.ok(hit.excerpt.endsWith("."));
});

it("promotes a qualifying long chapter beyond the original rank limit on strong evidence", async (t) => {
  const source = [
    "# Kepler",
    "Short chapters retain the same semantic score and ordering.",
    "# Atlas",
    intro,
    filler,
    "- Quicksilver turnstile. Bronze is required for entry.",
    "",
  ].join("\n");
  const { find, calls } = setup(t, source, (text) => text.startsWith("# Kepler") ? [0, 1] : [0.8, 0.6]);

  const [promoted] = await find("Which material does the quicksilver turnstile require?", 0.5, 1);
  assert.equal(promoted.heading, "Atlas");
  assert.match(promoted.excerpt, /Bronze/u);

  const [fallback] = await find("What about that?", 0.9, 1);
  assert.equal(fallback.heading, "Kepler");
  assert.equal(calls.length, 2);
});

it("preserves short sections and the original prefix when the evidence is already visible", async (t) => {
  const source = [
    "# Register", intro, "", filler,
    "# Another", "A suitably different brief statement about a bicycle calendar.", "",
  ].join("\n");
  const { find } = setup(t, source, () => [0, 1]);

  const hits = await find("Wer übernimmt die Referenznummer?");
  assert.deepEqual(hits.map(hit => hit.heading), ["Register", "Another"]);
  assert.ok(hits.every(hit => hit.excerpt === undefined));
});

it("enforces the semantic minimum and skips embedding for an impossible minimum or empty budget", async (t) => {
  const source = [
    "# Standard", "The generic local storage policy is already verified.",
    "# Expansion", filler, "- Iridium combination: Use the amber locker key.", "",
  ].join("\n");
  const { find, calls } = setup(t, source, (text) => text.startsWith("# Standard") ? [0, 1] : [0.8, 0.6]);

  assert.deepEqual(await find("Where is iridium?", 1.1, 2), []);
  assert.deepEqual(await find("Where is iridium?", 0, 0), []);
  assert.equal(calls.length, 0);

  const hits = await find("Which iridium combination applies?", 0.7, 2);
  assert.deepEqual(hits.map(hit => hit.heading), ["Standard"]);
  assert.ok(hits.every(hit => hit.score >= 0.7));
  assert.equal(calls.length, 3, "two original sections and one passage verification");
});

it("keeps available sections after a provider failure and forwards the immutable agent context", async (t) => {
  const source = [
    "# Start", "The instructions retain their original owner scope.",
    "# Appendix", filler, "Late antimony report is missing the assembly line.",
  ].join("\n");
  const context = Object.freeze({ agentId: "scope-check", signal: new AbortController().signal });
  const { find, calls } = setup(t, source, (text, received) => {
    assert.equal(received, context);
    if (text.startsWith("# Appendix")) throw new Error("intentional offline failure");
    return [0, 1];
  }, context);

  const hits = await find("Which antimony report?", 0.75, 4);
  assert.deepEqual(hits.map(hit => hit.heading), ["Start"]);
  assert.equal(calls.length, 2);
});

it("verifies one otherwise ineligible passage and retains the baseline when verification fails", async (t) => {
  const phrase = "- Antimony cipher. The eastern panel needs a rose gold insert.";
  const source = [
    "# Preface", "The current generic topic is always available to the operator.",
    "# Atlas", filler.repeat(3), phrase,
    "# Folio", filler.repeat(3), "- Antimony cipher. The panel was painted yellow.",
  ].join("\n");
  const context = Object.freeze({ agentId: "scope-verified", signal: new AbortController().signal });
  let outcome = "success";
  const { calls, find } = setup(t, source, (text, received) => {
    assert.equal(received, context);
    if (text.startsWith("# Preface")) return [0, 1];
    if (text.startsWith("# Atlas") || text.startsWith("# Folio")) return [1, 0];
    assert.equal(text, phrase, "only the strongest literal is sent to the provider");
    if (outcome === "failure") throw new Error("offline");
    return outcome === "success" ? [0.1, 1] : [1, 0];
  }, context);
  const search = () => find("Which antimony cipher needs a rose gold insert?", 0.90, 1);

  const [verified] = await search();
  assert.equal(verified.heading, "Atlas");
  assert.equal(verified.excerpt, phrase);
  assert.ok(verified.score >= 0.9 && verified.score < 1);
  assert.equal(calls.length, 4, "three original sections and one passage verification");

  outcome = "failure";
  assert.equal((await search())[0].heading, "Preface");
  outcome = "insufficient";
  assert.equal((await search())[0].heading, "Preface");
  assert.equal(calls.filter(text => text === phrase).length, 3, "one verification per search");
});

it("rejects a zero passage vector but accepts a nonzero orthogonal passage at a zero minimum", async (t) => {
  const literal = "- Iridium latch. The orange handle releases the field kit.";
  const source = [
    "# Preface",
    "The general policy is available to the operator.",
    "# Appendix",
    filler,
    literal,
  ].join("\n");

  let passageVector = new Float32Array([0, 0]);
  const { find, calls } = setup(t, source, (text) => {
    if (text.startsWith("# Preface")) return [0, 1];
    if (text.startsWith("# Appendix")) return [0, -1];
    assert.equal(text, literal);
    return passageVector;
  });

  const question = "What does the iridium latch release?";
  const [withoutDirection] = await find(question, 0, 1);
  assert.equal(withoutDirection.heading, "Preface");

  passageVector = new Float32Array([1, 0]);
  const [orthogonal] = await find(question, 0, 1);
  assert.equal(orthogonal.heading, "Appendix");
  assert.equal(orthogonal.excerpt, literal);
  assert.equal(orthogonal.score, 0);
  assert.equal(calls.filter(text => text === literal).length, 2);
});
