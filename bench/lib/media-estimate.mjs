/**
 * Kostenschaetzung fuer `media-bench.mjs run --estimate` (kein Netz, keine Schluessel, nichts wird geschrieben).
 *
 * Zaehlt aus Korpus (Manifest, Lock, aufgeloeste Eintraege) und Rauschkorpus, was ein Lauf mit den gewaehlten Stufen,
 * Wiederholungen und Varianten ausloest: Einbettungsaufrufe je Endpunkt, Cohere-Aufrufe und Cohere-Eingabetokens je Stufe.
 * Die Cohere-Tokens nutzen dieselbe Schaetzung wie das Kostenbuch (TOKENS_PER_CHAR); die Textlaenge der Kandidaten ist der
 * Mittelwert des Text-Stores (Transkripte plus Rauschtexte), die Medienzeilen im Fenster zaehlen mit der oberen Grenze `docChars`.
 * Das ist eine Schaetzung: gemessen wird im Lauf aus meta.billed_units.input_tokens.
 */
import { TOKENS_PER_CHAR } from "./media-ledger.mjs";
import { queriesFor } from "./media-run.mjs";

const tokens = (chars) => Math.ceil(chars * TOKENS_PER_CHAR);
const mean = (v) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0);
const EMBED_BATCH = 64;

/**
 * @param {{items: object[], noiseTexts: Array<{id: string, text: string}>|null, opts: object, rerankModel?: string|null,
 *   ledger?: {cap?: number, confirmedTokens?: number, unconfirmedTokens?: number}|null}} input
 *   opts: Optionen wie fuer runMeasurement plus `reps`, `cohereCap`
 * @returns {object}
 */
export function estimateRun({ items, noiseTexts, opts, rerankModel = null, ledger = null }) {
  const o = { ks: [1, 5, 10], impactQueries: 100, candidates: 30, rerankDocs: 4, docChars: 300, latencySamples: 10, latencyIdleMs: [30000], variants: [], queryPrefixes: [""], reps: 1, ...opts };
  const stages = new Set(o.stages ?? ["recall"]);
  const reps = o.reps;
  const noise = Array.isArray(noiseTexts) ? noiseTexts : [];
  const media = items.filter((i) => ["image", "audio"].includes(i.modality));
  const textItems = items.filter((i) => (i.gold?.transcript && i.modality === "audio") || (i.modality === "text" && i.gold?.transcript));
  const impactQueries = textItems.flatMap((it) => queriesFor(it).map((q) => q.text)).slice(0, o.impactQueries);
  const mediaQueries = items.filter((i) => ["image", "audio"].includes(i.modality) && !i.distractor).flatMap((i) => queriesFor(i).map((q) => q.text)).slice(0, o.impactQueries);
  const allQueries = items.flatMap((it) => queriesFor(it).map((q) => ({ modality: it.modality, text: q.text })));
  const stageOut = {};
  const add = (name, row) => { stageOut[name] = { mediaCalls: 0, chatCalls: 0, cohereCalls: 0, cohereTokens: 0, ...row }; };

  // Aufnahme in den Wegwerf-Store: laeuft in jeder Wiederholung, unabhaengig von den Stufen
  let ingest = media.length;
  if (o.variants.includes("telegram")) ingest += media.filter((i) => i.modality === "audio").length;
  if (o.variants.includes("downscale")) ingest += media.filter((i) => i.modality === "image").length;
  ingest += media.filter((i) => i.gold?.transcript ?? i.gold?.description).length;
  add("aufnahme", { mediaCalls: ingest * reps, note: "Medien einbetten plus Textzeilen im Medienraum, je Wiederholung" });

  const mediaTextQueries = allQueries.filter((q) => ["image", "audio", "video"].includes(q.modality)).length;
  if (stages.has("recall")) add("recall", { mediaCalls: mediaTextQueries * o.queryPrefixes.length * reps, queries: mediaTextQueries });

  // Text-Store: Transkripte, Rauschtexte und Anfragen werden je Lauf einmal eingebettet (Zwischenspeicher ueber die Wiederholungen)
  const storeTexts = [...textItems.map((i) => i.gold.transcript), ...noise.map((n) => n.text)];
  const meanDoc = mean(storeTexts.map((t) => t.length));
  const embedUnique = new Set([...storeTexts, ...impactQueries, ...(stages.has("fused") ? mediaQueries : [])]);
  const openaiTexts = [...embedUnique];
  const openai = { calls: Math.ceil(openaiTexts.length / EMBED_BATCH), texts: openaiTexts.length, tokens: tokens(openaiTexts.reduce((s, t) => s + t.length, 0)), note: "Zwischenspeicher: jeder Text einmal je Lauf, nicht je Wiederholung" };
  const cands = Math.min(o.candidates, storeTexts.length);
  const armChars = o.rerankDocs * o.docChars;
  const perCall = (queries, withArm) => tokens(mean(queries.map((q) => q.length)) + cands * meanDoc + (withArm ? armChars : 0));
  const paid = (stages.has("text-impact") || stages.has("fused")) && textItems.length > 0;
  // Die Hauptschleife ueber die Text-Anfragen (zwei Rerank-Aufrufe je Anfrage) laeuft auch bei `fused` allein (impactStages).
  if (stages.has("text-impact") || stages.has("fused")) {
    const n = paid ? impactQueries.length : 0;
    add("text-impact", { queries: n, mediaCalls: n * reps, cohereCalls: n * 2 * reps, cohereTokens: n * (perCall(impactQueries, false) + perCall(impactQueries, true)) * reps, note: textItems.length ? `je Anfrage ein Rerank ohne und einer mit Arm${stages.has("text-impact") ? "" : " (Hauptschleife, laeuft mit fused)"}` : "keine Transkripte im Korpus: Stufe entfaellt" });
  }
  if (stages.has("fused")) {
    const n = paid ? mediaQueries.length : 0;
    add("fused", { queries: n, mediaCalls: n * reps, cohereCalls: n * reps, cohereTokens: n * perCall(mediaQueries, true) * reps, note: textItems.length ? "je Medien-Anfrage ein Rerank mit Arm" : "keine Transkripte im Korpus: Stufe entfaellt" });
  }
  if (stages.has("wer")) add("wer", { chatCalls: items.filter((i) => i.modality === "audio" && i.gold?.transcript).length * reps });
  if (stages.has("describe")) add("describe", { chatCalls: items.filter((i) => i.modality === "image" && !i.distractor).length * reps });
  if (stages.has("latency")) {
    const s = o.latencySamples;
    const gaps = o.latencyIdleMs;
    add("latency", { mediaCalls: s * (2 + gaps.length) * reps, idleSeconds: (s * gaps.reduce((a, b) => a + b, 0) / 1000) * reps, note: "Medienauftrag plus Textanfrage warm, Textanfragen kalt je Leerlaufzeit" });
  }
  if (stages.has("video")) add("video", { mediaCalls: 0, note: "Einzelbilder je Video (bis 8) erst nach dem Zerlegen bekannt, nicht mitgezaehlt" });

  const sum = (key) => Object.values(stageOut).reduce((s, r) => s + (r[key] ?? 0), 0);
  const total = { mediaCalls: sum("mediaCalls"), chatCalls: sum("chatCalls"), cohereCalls: sum("cohereCalls"), cohereTokens: sum("cohereTokens") };
  const ledgerUsed = ledger ? (ledger.confirmedTokens ?? 0) + (ledger.unconfirmedTokens ?? 0) : 0;
  const requestedCap = o.cohereCap ?? null;
  const effectiveCap = requestedCap === null ? null : Math.min(requestedCap, ledger?.cap ?? requestedCap);
  const cap = requestedCap === null ? null : { requestedCap, ledgerCap: ledger?.cap ?? null, effectiveCap, ledgerUsed, remaining: effectiveCap - ledgerUsed, fits: total.cohereTokens <= effectiveCap - ledgerUsed, overBy: Math.max(0, total.cohereTokens - (effectiveCap - ledgerUsed)) };
  return {
    reps, requestedStages: [...stages], rerankModel, items: { media: media.length, textItems: textItems.length, distractors: items.filter((i) => i.distractor).length, total: items.length },
    noiseTexts: noise.length, textStore: { rows: storeTexts.length, meanChars: Math.round(meanDoc), candidates: cands },
    embeddings: { openai, media: { calls: total.mediaCalls } }, stages: stageOut, total, cap,
  };
}

/**
 * Schaetzung als Textzeilen.
 * @param {ReturnType<typeof estimateRun>} e
 * @returns {string[]}
 */
export function renderEstimate(e) {
  const f = (n) => Math.round(n).toLocaleString("de-DE");
  const out = [`Kostenschaetzung (kein Netz, kein Schluessel, nichts geschrieben): Stufen ${e.requestedStages.join(",")}, Wiederholungen ${e.reps}, Rerank-Modell ${e.rerankModel ?? "-"}`];
  out.push(`Korpus: ${e.items.total} Eintraege (${e.items.media} Bild/Audio, ${e.items.textItems} mit Transkript, ${e.items.distractors} Ablenker); Rauschtexte: ${e.noiseTexts}${e.noiseTexts ? "" : " (ohne Rauschkorpus)"}`);
  out.push(`Text-Store je Wiederholung: ${e.textStore.rows} Zeilen, mittlere Laenge ${e.textStore.meanChars} Zeichen, ${e.textStore.candidates} Rerank-Kandidaten je Anfrage`);
  out.push(`Einbettung OpenAI-Text: ${e.embeddings.openai.calls} Aufrufe (je 64 Texte), ${f(e.embeddings.openai.texts)} Texte, geschaetzt ${f(e.embeddings.openai.tokens)} Tokens (${e.embeddings.openai.note})`);
  out.push(`Einbettung Medienendpunkt: ${f(e.embeddings.media.calls)} Aufrufe gesamt`);
  for (const [name, s] of Object.entries(e.stages)) {
    const parts = [];
    if (s.queries !== undefined) parts.push(`${s.queries} Anfragen`);
    if (s.mediaCalls) parts.push(`Medienaufrufe ${f(s.mediaCalls)}`);
    if (s.chatCalls) parts.push(`Chat-Aufrufe ${f(s.chatCalls)}`);
    if (s.cohereCalls) parts.push(`Cohere-Aufrufe ${f(s.cohereCalls)}, Eingabetokens ${f(s.cohereTokens)}`);
    if (s.idleSeconds) parts.push(`Wartezeit ${f(s.idleSeconds)} s`);
    out.push(`  Stufe ${name}: ${parts.join("; ") || "keine Aufrufe"}${s.note ? ` (${s.note})` : ""}`);
  }
  out.push(e.total.cohereCalls ? `Gesamt Cohere: ${f(e.total.cohereCalls)} Aufrufe, geschaetzt ${f(e.total.cohereTokens)} Eingabetokens` : "Gesamt: kein Cohere-Aufruf");
  if (e.cap) {
    const c = e.cap;
    out.push(`Deckel ${c.requestedCap} (--cohere-cap); Kostenbuch: Deckel ${c.ledgerCap ?? "-"}, bereits verbraucht ${f(c.ledgerUsed)}; wirksamer Deckel ${f(c.effectiveCap)}, frei ${f(c.remaining)}`);
    out.push(c.fits ? "Die Schaetzung passt unter den Deckel." : `Die Schaetzung ueberschreitet den Deckel um ${f(c.overBy)} Tokens: der Lauf bricht vor dem Ueberschreiten ab (Exit 3), das Ergebnis bis dahin bleibt.`);
    out.push("Hinweis: Das Kostenbuch results/media-cohere-ledger.json zaehlt ueber Laeufe hinweg und kann den Deckel nur senken, nie anheben; ein hoeherer --cohere-cap wirkt nicht, solange das Buch einen niedrigeren Deckel traegt.");
  }
  return out;
}
