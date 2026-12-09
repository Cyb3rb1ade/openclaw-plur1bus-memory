/**
 * lib/decision/answers.js: the shared reader for System One answers.
 *
 * Three answer kinds: choice (choice, confidence, probabilities), score
 * (score 0..4, confidence) and noul (noul probability). TypeSafe answers carry
 * "type"; a custom or local server may omit it, which is accepted only when
 * the caller says so.
 */

const unit = value => Number.isFinite(value) && value >= 0 && value <= 1;

function readChoice(answer, question) {
  const criteria = question.criteria ?? {};
  if (typeof answer.choice !== "string" || !Object.hasOwn(criteria, answer.choice) || !unit(answer.confidence)
    || !answer.probabilities || typeof answer.probabilities !== "object" || !Object.hasOwn(answer.probabilities, answer.choice)) return null;
  const probabilities = Object.fromEntries(Object.keys(criteria).filter(key => unit(answer.probabilities[key]))
    .map(key => [key, answer.probabilities[key]]));
  if (!Object.hasOwn(probabilities, answer.choice)) return null;
  return { kind: "choice", choice: answer.choice, confidence: answer.confidence, probabilities };
}

function readScore(answer) {
  if (!Number.isFinite(answer.score) || answer.score < 0 || answer.score > 4 || !unit(answer.confidence)) return null;
  return { kind: "score", score: answer.score, confidence: answer.confidence };
}

function readNoul(answer) {
  return unit(answer.noul) ? { kind: "noul", noul: answer.noul } : null;
}

const READERS = { choice: readChoice, score: readScore, noul: readNoul };

/**
 * Validate and normalise the answers of one response.
 * @param {unknown} answers The response's answers object, keyed by question id.
 * @param {Record<string, {type: string, criteria?: object}>} questions The questions that were sent.
 * @param {{lenientType?: boolean}} [options] lenientType accepts answers without a type field.
 * @returns {Record<string, object>|null} One entry per question, or null when any answer is missing or malformed.
 */
export function readDecisionAnswers(answers, questions, { lenientType = false } = {}) {
  if (!answers || typeof answers !== "object") return null;
  const result = {};
  for (const [id, question] of Object.entries(questions)) {
    const answer = answers[id];
    const reader = READERS[question?.type];
    if (!answer || typeof answer !== "object" || !reader) return null;
    if (answer.type !== question.type && !(lenientType && answer.type === undefined)) return null;
    const read = reader(answer, question);
    if (!read) return null;
    result[id] = read;
  }
  return result;
}
