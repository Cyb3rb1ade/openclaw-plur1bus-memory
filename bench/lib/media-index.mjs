/**
 * Wegwerf-Store, Suche und Fusion des Medien-Messwerkzeugs (Spec v2 6.3 bis 6.5, hier nachgebaut).
 *
 * Das Plugin hat im Lauf B1 keinen Recall-Pfad fuer Medien; das Werkzeug baut Anfragevektor, Suche und Fusion
 * deshalb selbst nach, mit denselben Regeln: relatives Tor, Mediendokumente mit Text im Rerank-Fenster (hoechstens
 * `rerankDocs`, je `docChars` Zeichen, feste Praeambel), Medien ohne Text auf Zusatzplaetzen, Dedupe gegen Textzeilen
 * (Text hat Vorrang), `top_n` um die Zahl der Mediendokumente erhoeht. Der Store liegt unter `db-media/<name>/rows.jsonl`
 * (Wegwerf, nie ein Produktivstore). Rerank und Einbettungen kommen als Funktionen herein.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { applyRelativeGate, cosine } from "./media-metrics.mjs";

/** Feste Praeambel vor jedem Medientext (Spec V2-11). */
export const MEDIA_PREAMBLE = "Maschinelle Beschreibung, unsicher: ";

/**
 * Wegwerf-Store: Zeilen im Speicher, auf Wunsch als JSONL auf der Platte.
 * @param {string|null} [dir] Verzeichnis (`db-media/<name>`); null haelt nur im Speicher
 * @returns {{rows: () => object[], add: (row: object) => void, has: (id: string) => boolean, flush: () => void, search: Function, size: () => number}}
 */
export function createMediaStore(dir = null) {
  const byId = new Map();
  const file = dir ? join(dir, "rows.jsonl") : null;
  if (file && existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      byId.set(row.id, row);
    }
  }
  return {
    rows: () => [...byId.values()],
    size: () => byId.size,
    has: (id) => byId.has(id),
    add(row) {
      if (typeof row?.id !== "string" || !Array.isArray(row.vector)) throw new TypeError("Zeile braucht id und vector");
      byId.set(row.id, row);
    },
    flush() {
      if (!file) return;
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, [...byId.values()].map((r) => JSON.stringify(r)).join("\n") + (byId.size ? "\n" : ""));
      renameSync(tmp, file);
    },
    /**
     * Brute-Force-Suche nach Kosinus.
     * @param {number[]} vector
     * @param {{modality?: string, k?: number, filter?: (row: object) => boolean}} [opts]
     * @returns {Array<{id: string, score: number, row: object}>}
     */
    search(vector, { modality, k = 50, filter } = {}) {
      const hits = [];
      for (const row of byId.values()) {
        if (modality && row.modality !== modality) continue;
        if (filter && !filter(row)) continue;
        hits.push({ id: row.id, score: cosine(vector, row.vector), row });
      }
      hits.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
      return hits.slice(0, k);
    },
  };
}

/** Praeambel plus Text, auf `docChars` Zeichen gekuerzt (die Praeambel liegt innerhalb der Grenze). */
export function mediaDocument(text, docChars = 300) {
  return `${MEDIA_PREAMBLE}${text}`.slice(0, docChars);
}

/**
 * Medien-Arm auf Trefferliste anwenden: Tor, Dedupe, Aufteilung in Rerank-Fenster und Zusatzplaetze (ohne Rerank).
 * @param {Array<{id: string, score: number, row: object}>} mediaHits nach Kosinus absteigend
 * @param {Set<string>} textSourceIds Quell-Ids vorhandener Textzeilen (Text hat Vorrang)
 * @param {{relativeGate: number|null, minScore: Record<string, number|null>|number|null, rerankDocs: number, maxSlots: number|null}} opts
 * @returns {{window: object[], slots: object[], dropped: {gate: number, dedupe: number}}}
 */
export function planMediaArm(mediaHits, textSourceIds, { relativeGate = null, minScore = null, rerankDocs = 4, maxSlots = null } = {}) {
  const deduped = mediaHits.filter((h) => !textSourceIds.has(h.row.sourceId ?? h.id));
  const dropDedupe = mediaHits.length - deduped.length;
  const perModalityMin = (modality) => (minScore && typeof minScore === "object" ? minScore[modality] ?? null : minScore);
  const gatedByModality = [];
  for (const modality of [...new Set(deduped.map((h) => h.row.modality))]) {
    gatedByModality.push(...applyRelativeGate(deduped.filter((h) => h.row.modality === modality), { relativeGate, minScore: perModalityMin(modality) }));
  }
  const gated = gatedByModality.sort((a, b) => b.score - a.score);
  const withText = gated.filter((h) => typeof h.row.derivedText === "string" && h.row.derivedText.trim());
  const windowHits = withText.slice(0, rerankDocs);
  const inWindow = new Set(windowHits.map((h) => h.id));
  const rest = gated.filter((h) => !inWindow.has(h.id));
  const slots = maxSlots === null ? rest : rest.slice(0, Math.max(0, maxSlots));
  return { window: windowHits, slots, dropped: { gate: deduped.length - gated.length, dedupe: dropDedupe } };
}

/**
 * Fusion von Text-Kandidaten und Medien-Arm (Muster Volltext-Arm: ein Rerank, ein Massstab).
 *
 * Ohne Arm (`arm: null`) laeuft der Rerank allein ueber die Texte mit `top_n = topN`. Mit Arm gehen die
 * Mediendokumente in dasselbe Fenster, `top_n` waechst um deren Zahl; ein Medientreffer ueberlebt, wenn sein Rerank-Score
 * mindestens dem des letzten Text-Treffers der Top-N entspricht (Annahme des Messwerkzeugs: er haette als Text die Grenze erreicht).
 * Fehlt der Reranker oder faellt aus, bleibt die Textreihenfolge unveraendert und die Mediendokumente entfallen.
 * @param {{query: string, textCandidates: Array<{id: string, text: string, score: number}>, arm: {window: object[], slots: object[]}|null,
 *   topN: number, docChars?: number, rerank?: ((query: string, docs: string[], topN: number) => Promise<{ok: boolean, results?: Array<{index: number, score: number}>, inputTokens?: number|null}>)|null}} input
 * @returns {Promise<{texts: string[], media: Array<{id: string, rerankScore: number|null}>, slots: string[], inputTokens: number|null, rerankOk: boolean, mediaDocs: number}>}
 */
export async function fuse({ query, textCandidates, arm, topN, docChars = 300, rerank = null }) {
  const textDocs = textCandidates.map((c) => c.text);
  const windowHits = arm?.window ?? [];
  const slots = (arm?.slots ?? []).map((h) => h.id);
  const mediaDocs = windowHits.map((h) => mediaDocument(h.row.derivedText, docChars));
  const fallback = () => ({ texts: textCandidates.slice(0, topN).map((c) => c.id), media: [], slots, inputTokens: null, rerankOk: false, mediaDocs: 0 });
  if (!rerank || textDocs.length + mediaDocs.length === 0) return fallback();
  const res = await rerank(query, [...textDocs, ...mediaDocs], topN + mediaDocs.length);
  if (!res?.ok || !Array.isArray(res.results)) return fallback();
  const ordered = [...res.results].sort((a, b) => b.score - a.score);
  const textRows = ordered.filter((r) => r.index < textDocs.length);
  const texts = textRows.slice(0, topN).map((r) => textCandidates[r.index].id);
  const cut = textRows.length >= topN ? textRows[topN - 1].score : -Infinity;
  const media = ordered
    .filter((r) => r.index >= textDocs.length && r.score >= cut)
    .map((r) => ({ id: windowHits[r.index - textDocs.length].id, rerankScore: r.score }));
  return { texts, media, slots, inputTokens: res.inputTokens ?? null, rerankOk: true, mediaDocs: mediaDocs.length };
}
