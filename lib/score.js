/**
 * lib/score.js — Distance→Score-Konvertierung für LanceDB-Vektorsuche.
 *
 * Eine Quelle der Wahrheit für Plugin und alle Cron-Scripts. Vorher gab es
 * 5 unterschiedliche Implementierungen mit teilweise falschen Formeln
 * (1 - distance gibt für L2 > 1 negative Scores).
 */

/**
 * Konvertiert eine LanceDB-Distanz in einen Similarity-Score in [0, 1].
 * Für L2-Distanz: distance=0 → score=1.0, distance=1 → score=0.5,
 * distance=∞ → score→0. Begrenzt nach unten auf 0.
 */
export function distanceToScore(distance) {
  return 1 / (1 + (distance ?? 0));
}

const REFINE_MIN_FACTOR = 4;
const REFINE_MIN_CANDIDATES = 200;

/**
 * Let a vector search report true distances. The vector index keeps the vectors
 * compressed: while it covers every row, even an identical vector is reported at
 * a score of about 0.8, below every duplicate threshold, and the order of close
 * hits is random. LanceDB then takes more candidates from the index than asked for
 * and compares the stored vectors. Without an index nothing changes.
 *
 * @param {object} query LanceDB vector query; adapters without refineFactor are left alone
 * @param {number} limit the limit() of this query
 * @returns {object} the query
 */
export function withTrueDistances(query, limit) {
  return typeof query?.refineFactor === "function"
    ? query.refineFactor(Math.max(REFINE_MIN_FACTOR, Math.ceil(REFINE_MIN_CANDIDATES / Math.max(1, limit))))
    : query;
}
