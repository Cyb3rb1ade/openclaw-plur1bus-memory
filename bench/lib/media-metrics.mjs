/**
 * Reine Messfunktionen des Medien-Messwerkzeugs (Spec v2 Kapitel 13.3).
 *
 * Kein Netz, keine Dateien, kein Import aus dem Plugin: alles hier ist
 * deterministisch und mit Fake-Daten testbar.
 */

/**
 * Kosinus zweier Vektoren gleicher Laenge; 0 bei Nullvektor oder Laengenabweichung.
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/**
 * Perzentil mit linearer Interpolation (p in 0..100). Leere Eingabe ergibt null.
 * @param {number[]} values
 * @param {number} p
 * @returns {number|null}
 */
export function percentile(values, p) {
  const v = values.filter(Number.isFinite).sort((x, y) => x - y);
  if (v.length === 0) return null;
  if (v.length === 1) return v[0];
  const pos = (Math.min(100, Math.max(0, p)) / 100) * (v.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo] + (v[hi] - v[lo]) * (pos - lo);
}

/**
 * Zusammenfassung einer Zahlenreihe: n, Mittel, p5, p50, p95, min, max.
 * @param {number[]} values
 * @returns {{n: number, mean: number|null, min: number|null, p5: number|null, p50: number|null, p95: number|null, max: number|null}}
 */
export function summarize(values) {
  const v = values.filter(Number.isFinite);
  if (v.length === 0) return { n: 0, mean: null, min: null, p5: null, p50: null, p95: null, max: null };
  return {
    n: v.length,
    mean: v.reduce((s, x) => s + x, 0) / v.length,
    min: Math.min(...v),
    p5: percentile(v, 5),
    p50: percentile(v, 50),
    p95: percentile(v, 95),
    max: Math.max(...v),
  };
}

/**
 * Rang (1-basiert) des ersten Treffers aus `gold` in der geordneten Id-Liste; null ohne Treffer.
 * @param {string[]} rankedIds
 * @param {Iterable<string>} gold
 * @returns {number|null}
 */
export function firstGoldRank(rankedIds, gold) {
  const set = new Set(gold);
  for (let i = 0; i < rankedIds.length; i++) if (set.has(rankedIds[i])) return i + 1;
  return null;
}

/**
 * Recall@k und MRR ueber eine Menge von Anfragen. Anfragen ohne Gold zaehlen nicht mit.
 * @param {Array<{rank: number|null}>} rows Rang des ersten Gold-Treffers je Anfrage
 * @param {number[]} [ks]
 * @returns {{n: number, mrr: number|null, recall: Record<string, number|null>}}
 */
export function recallAtK(rows, ks = [1, 5, 10]) {
  const n = rows.length;
  const recall = {};
  for (const k of ks) recall[`@${k}`] = n === 0 ? null : rows.filter((r) => r.rank !== null && r.rank <= k).length / n;
  const mrr = n === 0 ? null : rows.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / n;
  return { n, mrr, recall };
}

/**
 * Relatives Tor (Spec 6.5): ein Treffer bleibt, wenn sein Kosinus hoechstens `relativeGate` unter dem besten
 * Treffer der Anfrage liegt und mindestens `minScore` erreicht. `null` heisst: Grenze aus.
 * @param {Array<{id: string, score: number}>} hits nach Score absteigend sortiert
 * @param {{relativeGate: number|null, minScore: number|null, maxSlots?: number|null}} opts
 * @returns {Array<{id: string, score: number}>}
 */
export function applyRelativeGate(hits, { relativeGate = null, minScore = null, maxSlots = null } = {}) {
  if (hits.length === 0) return [];
  const best = hits[0].score;
  let kept = hits.filter((h) => (relativeGate === null || best - h.score <= relativeGate) && (minScore === null || h.score >= minScore));
  if (maxSlots !== null) kept = kept.slice(0, Math.max(0, maxSlots));
  return kept;
}

/**
 * Tor-Durchlauf: je Grenzwert Anteil der Anfragen, deren Gold nach dem Tor noch drin ist, und mittlere Trefferzahl.
 * @param {Array<{hits: Array<{id: string, score: number}>, gold: string[]}>} queries
 * @param {number[]} gates
 * @returns {Array<{relativeGate: number, goldKept: number|null, meanKept: number|null}>}
 */
export function gateSweep(queries, gates) {
  const usable = queries.filter((q) => q.gold.length > 0);
  return gates.map((relativeGate) => {
    if (usable.length === 0) return { relativeGate, goldKept: null, meanKept: null };
    let keptGold = 0;
    let keptTotal = 0;
    for (const q of usable) {
      const kept = applyRelativeGate(q.hits, { relativeGate });
      keptTotal += kept.length;
      if (kept.some((h) => q.gold.includes(h.id))) keptGold++;
    }
    return { relativeGate, goldKept: keptGold / usable.length, meanKept: keptTotal / usable.length };
  });
}

/**
 * Kosinus-Verteilungen: Treffer (Gold) gegen Nichttreffer je Anfrage.
 * @param {Array<{hits: Array<{id: string, score: number}>, gold: string[]}>} queries alle Kandidaten mit Score
 * @returns {{gold: ReturnType<typeof summarize>, other: ReturnType<typeof summarize>, margin: ReturnType<typeof summarize>}}
 *   margin: bester Gold-Score minus bester Nicht-Gold-Score je Anfrage.
 */
export function cosineDistributions(queries) {
  const gold = [];
  const other = [];
  const margin = [];
  for (const q of queries) {
    if (q.gold.length === 0) continue;
    let bestGold = -Infinity;
    let bestOther = -Infinity;
    for (const h of q.hits) {
      if (q.gold.includes(h.id)) {
        gold.push(h.score);
        bestGold = Math.max(bestGold, h.score);
      } else {
        other.push(h.score);
        bestOther = Math.max(bestOther, h.score);
      }
    }
    if (Number.isFinite(bestGold) && Number.isFinite(bestOther)) margin.push(bestGold - bestOther);
  }
  return { gold: summarize(gold), other: summarize(other), margin: summarize(margin) };
}

/** Normalisierung fuer WER: Kleinschreibung, ohne Satzzeichen, Leerraum zusammengezogen. */
export function normalizeForWer(text) {
  return String(text ?? "")
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Wortfehlerrate (Levenshtein ueber Woerter, normalisiert).
 * @param {string} reference
 * @param {string} hypothesis
 * @returns {{errors: number, words: number, wer: number|null}} wer ist null bei leerer Referenz
 */
export function wordErrorRate(reference, hypothesis) {
  const ref = normalizeForWer(reference);
  const hyp = normalizeForWer(hypothesis);
  if (ref.length === 0) return { errors: hyp.length, words: 0, wer: null };
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i];
    for (let j = 1; j <= hyp.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  const errors = prev[hyp.length];
  return { errors, words: ref.length, wer: errors / ref.length };
}

/**
 * Anteil der Gold-Eigennamen, die in der Beschreibung vorkommen (Qualitaet der Bildbeschreibung, 13.3 Nr. 9).
 * @param {string} description
 * @param {string[]} names
 * @returns {{found: number, total: number}}
 */
export function properNameHits(description, names) {
  const hay = String(description ?? "").toLowerCase();
  const list = (names ?? []).filter((n) => typeof n === "string" && n.trim());
  return { found: list.filter((n) => hay.includes(n.toLowerCase())).length, total: list.length };
}

/**
 * Deterministische Stichwort-Anfrage aus einem Transkript (wenn das Manifest keine kuratierte Anfrage nennt):
 * die ersten `count` Inhaltswoerter (laenger als drei Buchstaben, keine deutschen Fuellwoerter), in Textreihenfolge.
 * @param {string} text
 * @param {number} [count]
 * @returns {string}
 */
export function keywordQuery(text, count = 6) {
  const stop = new Set(["eine", "einen", "einem", "einer", "eines", "dass", "dies", "diese", "dieser", "dieses", "sich", "auch", "oder", "aber", "wird", "wurde", "sind", "sein", "haben", "hatte", "nicht", "noch", "nach", "wenn", "dann", "weil", "durch", "über", "unter", "zwischen", "mehr", "sehr", "kann", "können", "wurden", "werden", "dem", "den", "der", "die", "das", "und", "mit", "von", "für", "auf", "aus", "bei", "als", "wie", "ist", "war"]);
  const words = normalizeForWer(text).filter((w) => w.length > 3 && !stop.has(w));
  return [...new Set(words)].slice(0, count).join(" ");
}

/**
 * Grobe Token-Schaetzung nach Zeichen (nur Gegenprobe zur gemessenen Zahl aus meta.billed_units).
 * @param {string[]} documents
 * @returns {number}
 */
export function estimateTokens(documents) {
  return Math.ceil(documents.reduce((s, d) => s + String(d).length, 0) / 4);
}
