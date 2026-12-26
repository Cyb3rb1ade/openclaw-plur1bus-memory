/**
 * lib/query-refiner.js — Query-Verfeinerung für Recall-Pipeline.
 *
 * Einfache hardcoded Synonym-Expansion + Stopword-Removal.
 * Keine externen Dependencies.
 */

const SYNONYM_MAP = Object.freeze({
  docker: "Container",
  container: "Docker",
  kubernetes: "K8s",
  k8s: "Kubernetes",
  setup: "Installation",
  installation: "Setup",
  config: "Konfiguration",
  configuration: "Konfiguration",
  konfiguration: "Config",
  server: "Host",
  host: "Server",
  database: "DB",
  db: "Database",
  api: "Schnittstelle",
  schnittstelle: "API",
  error: "Fehler",
  fehler: "Error",
  bug: "Fehler",
  deploy: "Deployment",
  deployment: "Deploy",
  test: "Testing",
  testing: "Test",
});

const STOPWORDS = new Set([
  // German
  "der", "die", "das", "den", "dem", "des", "ein", "eine", "einer", "eines", "einem", "einen",
  "und", "oder", "aber", "sondern", "doch", "jedoch", "denn", "weil", "obwohl", "wenn", "als",
  "ist", "sind", "war", "waren", "wird", "werden", "wurde", "wurden", "hat", "haben", "hatte",
  "hatten", "kann", "können", "konnte", "konnten", "soll", "sollen", "sollte", "sollten",
  "muss", "müssen", "musste", "mussten", "darf", "dürfen", "darfen", "will", "wollen", "wollte",
  "wollten", "möchte", "möchten", "ich", "du", "er", "sie", "es", "wir", "ihr", "sie", "Sie",
  "mir", "dir", "ihm", "ihr", "uns", "euch", "ihnen", "mich", "dich", "ihn", "sie", "es",
  "mein", "dein", "sein", "ihr", "unser", "euer", "ihr", "meine", "deine", "seine", "ihre",
  "unsere", "euere", "ihre", "von", "zu", "zum", "zur", "bei", "mit", "ohne", "durch", "für",
  "gegen", "um", "über", "unter", "vor", "nach", "in", "an", "auf", "aus", "hinter", "neben",
  "zwischen", "diese", "dieser", "dieses", "diesen", "diesem", "jene", "jener", "jenes", "jenen",
  "jenem", "welche", "welcher", "welches", "welchen", "welchem", "was", "wer", "wo", "wann",
  "wie", "warum", "wohin", "woher", "auch", "nur", "noch", "schon", "immer", "nie", "oft",
  "sehr", "ganz", "mehr", "weniger", "am", "im", "zum", "zur", "vom", "ins", "aufs", "nach",
  // English
  "the", "a", "an", "and", "or", "but", "if", "then", "else", "when", "where", "why", "how",
  "is", "are", "was", "were", "be", "been", "being", "have", "has", "had", "do", "does", "did",
  "will", "would", "shall", "should", "may", "might", "can", "could", "must", "ought",
  "i", "you", "he", "she", "it", "we", "they", "me", "him", "her", "us", "them",
  "my", "your", "his", "her", "its", "our", "their", "mine", "yours", "hers", "ours", "theirs",
  "this", "that", "these", "those", "of", "to", "in", "for", "on", "with", "at", "by", "from",
  "as", "into", "through", "during", "before", "after", "above", "below", "between", "under",
  "again", "further", "then", "once", "here", "there", "all", "any", "both", "each", "few",
  "more", "most", "other", "some", "such", "no", "nor", "not", "only", "own", "same", "so",
  "than", "too", "very", "just", "now",
]);

/**
 * Entfernt Stopwörter aus einem Query-String.
 * Beibehaltung des Original-Casings.
 * @param {string} query
 * @returns {string}
 */
export function removeStopwords(query) {
  if (!query) return "";
  const raw = String(query).normalize("NFKD").replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").normalize("NFC");
  const words = raw.split(/\s+/).filter(Boolean);
  const filtered = words.filter((w) => !STOPWORDS.has(w.toLowerCase()));
  return filtered.join(" ");
}

/**
 * Fügt einer Query Synonyme/verwandte Begriffe hinzu.
 * Maximal 3 Expansionen pro Query.
 * @param {string} query
 * @returns {string}
 */
export function expandQuery(query) {
  if (!query) return "";
  const raw = String(query).normalize("NFKD").replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").normalize("NFC");
  const words = raw.split(/\s+/).filter(Boolean);

  const expansions = [];
  for (const w of words) {
    const key = w.toLowerCase();
    const syn = Object.hasOwn(SYNONYM_MAP, key) ? SYNONYM_MAP[key] : "";
    if (syn && !expansions.includes(syn)) {
      expansions.push(syn);
    }
    if (expansions.length >= 3) break;
  }

  if (expansions.length === 0) return query;
  return `${query} ${expansions.join(" ")}`;
}

/**
 * Prüft ob Query-Refinement nötig ist.
 * @param {Array|null|undefined} results
 * @param {number} minScore
 * @returns {boolean}
 */
export function shouldRefineQuery(results, minScore, { minTopScore } = {}) {
  if (!results || results.length === 0) return true;
  const threshold = typeof minScore === "number" ? minScore : 0.15;
  if (results.every((r) => (r.score ?? 0) < threshold)) return true;
  if (typeof minTopScore === "number" && Number.isFinite(minTopScore)) {
    const topScore = Math.max(...results.map((r) => (typeof r?.score === "number" ? r.score : 0)));
    if (topScore < minTopScore) return true;
  }
  return false;
}

/**
 * Extrahiert Kontext-Keywords und Top-Entitäten aus den Ersttreffern.
 * Beibehaltung des Original-Casings. Nutzt summary + text kombiniert.
 * @param {Object|Array<Object>} topResults
 * @returns {string}
 */
function extractContextKeywords(topResults) {
  const list = Array.isArray(topResults) ? topResults.slice(0, 3) : [topResults];
  const entities = [];
  const keywords = [];
  const seen = new Set();

  for (const item of list) {
    if (!item || !item.entry) continue;
    const combined = `${item.entry.summary || ""} ${item.entry.text || ""}`.trim();
    if (!combined) continue;
    // Prefer capitalized proper entities (Unicode-aware)
    for (const m of combined.matchAll(/(?<![\p{L}\p{N}_])(\p{Lu}[\p{L}\p{N}-]{2,}(?:\s+\p{Lu}[\p{L}\p{N}-]{2,})?)(?![\p{L}\p{N}_])/gu)) {
      const ent = m[1];
      const low = ent.toLowerCase();
      if (!STOPWORDS.has(low) && !seen.has(low)) {
        seen.add(low);
        entities.push(ent);
      }
      if (entities.length >= 3) break;
    }
    const raw = String(combined).normalize("NFKD").replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ").normalize("NFC");
    const words = raw.split(/\s+/).filter((w) => w.length >= 4 && !STOPWORDS.has(w.toLowerCase()));
    for (const w of words) {
      const low = w.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        keywords.push(w);
      }
      if (keywords.length >= 3) break;
    }
  }
  return [...entities, ...keywords].slice(0, 4).join(" ");
}

/**
 * Generiert eine verfeinerte Query.
 * @param {string} query
 * @param {Array} results
 * @returns {string}
 */
export function refineQuery(query, results) {
  if (!query) return "";
  const original = String(query).trim();
  if (!original) return "";

  let refined = removeStopwords(original);
  if (!refined) {
    refined = original;
  }

  refined = expandQuery(refined);

  // Wenn es Ersttreffer gibt, die nah dran aber nicht gut genug sind,
  // füge Top-Entitäten und Kontext-Keywords hinzu.
  if (results && results.length > 0) {
    const top = results[0];
    if (top && top.score !== undefined && top.score >= 0.05) {
      const ctx = extractContextKeywords(results);
      if (ctx) {
        refined = `${refined} ${ctx}`;
      }
    }
  }

  return refined.trim();
}
