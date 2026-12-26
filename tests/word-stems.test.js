// Verb stems in the keyword lists take their endings, never the rest of another word (N57-D-4).
import assert from "node:assert/strict";
import { test } from "node:test";
import { inferBehaviorPatternsFromDream } from "../lib/dreaming/light-dream.js";
import { EmotionalState } from "../lib/emotional-state.js";
import { inferOriginKind, reactionSignalsFromTurns } from "../lib/neo-arch.js";

const moved = (content, dimension) => {
  const state = new EmotionalState();
  const before = state.current[dimension];
  state.updateFromMessages([{ role: "user", content }]);
  return state.current[dimension] > before + 0.05;
};

const STEMS = {
  joy: ["freu dich", "ich freue mich so", "wir freuen uns", "das freut mich", "du freust dich", "er freute sich", "sie freuten sich"],
  trust: ["vertrau mir", "ich vertraue dir", "wir vertrauen ihm", "sie vertraut dir", "ich vertraute ihr"],
  sadness: ["ich bedauere das", "ich bedaure das", "wir bedauern das", "sie bedauert es", "er bedauerte es"],
  fear: ["warn mich", "ich warne dich", "wir warnen euch", "er warnt mich", "sie warnte ihn"],
  surprise: ["überrasch mich", "das überrascht mich", "ich überrasche sie", "wir überraschen ihn", "das überraschte mich"],
};
const OTHER_WORDS = {
  joy: ["Freund", "Freundin", "Freunde", "freundlich", "Freundschaft", "Freudenstadt", "Freudentaumel", "freudlos", "Schadenfreude", "unerfreulich"],
  trust: ["vertraulich", "Vertraulichkeit", "Vertrauensbruch", "Vertrautheit", "Misstrauen", "anvertraut", "Vertrag"],
  sadness: ["bedauerlich", "bedauernswert", "Dauer", "Bauer", "Dauerauftrag"],
  fear: ["Warnemünde", "Warnstreik", "Warnweste", "Entwarnung", "entwarnt", "vorgewarnt", "Warndreieck"],
  surprise: ["Überraschungsei", "Rasche", "rasch", "unüberrascht"],
};

test("the forms of a verb move the mood", () => {
  for (const [dimension, texts] of Object.entries(STEMS)) for (const text of texts) assert.ok(moved(text, dimension), text);
});

test("words that only start or end like a verb stem do not", () => {
  for (const [dimension, words] of Object.entries(OTHER_WORDS)) for (const word of words) assert.ok(!moved(word, dimension), word);
});

test("a request to correct something is a correction, a report about one is not", () => {
  const turn = content => ({ id: content, role: "user", content });
  for (const text of ["Korrigiere den Termin auf Montag", "Das Datum korrigieren, danke dir"]) {
    assert.equal(inferBehaviorPatternsFromDream([turn(text)])[0]?.category, "explicit_correction", text);
    assert.equal(inferOriginKind(text), "user_correction", text);
    assert.equal(reactionSignalsFromTurns([turn(text)])[0]?.explicitness, "explicit_correction", text);
  }
  for (const text of ["Der Lektor hat den Text korrigiert", "Der Korrigierstift liegt im Schrank", "Drei Korrigierende lesen den Text"]) {
    assert.deepEqual(inferBehaviorPatternsFromDream([turn(text)]), [], text);
    assert.equal(inferOriginKind(text), "user_explicit", text);
    assert.deepEqual(reactionSignalsFromTurns([turn(text)]), [], text);
  }
  assert.equal(reactionSignalsFromTurns([turn("In der Liste fehlt der Dienstag")])[0]?.targetType, "open_question");
  assert.deepEqual(reactionSignalsFromTurns([turn("Die Fehlzeiten stehen in der Tabelle")]), []);
});
