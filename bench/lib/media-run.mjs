/**
 * Messlauf des Medien-Werkzeugs (Spec v2 13.3): Aufnahme in den Wegwerf-Store, Anfragen, Kennzahlen.
 *
 * Alles Aeussere kommt als Abhaengigkeit herein (Medien-Client, Chat-Client, Texteinbettung, Rerank, ffmpeg, Bytes),
 * damit der Lauf mit Fake-Endpunkten testbar ist und kein Plugin-Code geladen wird.
 */
import { createMediaStore, fuse, planMediaArm } from "./media-index.mjs";
import {
  cosineDistributions, firstGoldRank, gateSweep, keywordQuery, properNameHits, recallAtK, summarize, wordErrorRate,
} from "./media-metrics.mjs";
import { prepareForEndpoint, toTelegramVoice } from "./media-corpus.mjs";

export const ALL_STAGES = Object.freeze(["recall", "text-impact", "fused", "wer", "describe", "video", "latency"]);
const baseId = (id) => String(id).replace(/[#@].*$/, "");

/** Anfragen eines Eintrags: kuratierte Gold-Anfragen, sonst Stichwort-Anfrage aus dem Transkript. */
export function queriesFor(item) {
  if (item.distractor) return [];
  if (Array.isArray(item.gold?.queries) && item.gold.queries.length) return item.gold.queries.map((text) => ({ text, kind: "curated" }));
  if (item.gold?.transcript) {
    const q = keywordQuery(item.gold.transcript);
    return q ? [{ text: q, kind: "keywords" }] : [];
  }
  return [];
}

function latencyBlock(map) {
  const out = {};
  for (const [k, v] of Object.entries(map)) out[k] = summarize(v);
  return out;
}

/**
 * Messlauf ausfuehren.
 * @param {{items: object[], readBytes: (item: object) => Buffer|null, media: {embedImage: Function, embedAudio: Function, embedText: Function},
 *   chat?: {transcribe: Function, describe: Function}|null, textEmbed?: ((texts: string[]) => Promise<number[][]>)|null,
 *   rerank?: ((q: string, docs: string[], topN: number) => Promise<object>)|null, ffmpeg?: ((args: string[], input: Buffer) => Promise<Buffer>)|null,
 *   store?: ReturnType<typeof createMediaStore>, log?: (line: string) => void,
 *   sleep?: (ms: number) => Promise<void>}} deps `sleep` ersetzt das Warten der kalten Latenzzeilen (Tests)
 * @param {{stages?: string[], ks?: number[], queryPrefixes?: string[], gates?: number[], rerankDocs?: number, docChars?: number, topN?: number,
 *   relativeGate?: number|null, minScore?: number|null, maxSlots?: number|null, variants?: string[], impactQueries?: number,
 *   candidates?: number, armDeadlinesMs?: number[], maxEdge?: number, latencySamples?: number, latencyIdleMs?: number[]}} [opts]
 *   Stufe `latency`: `latencySamples` Stichproben je Zeile (Vorgabe 10), warm direkt nach einem Medienauftrag, kalt nach je einer Zeit aus `latencyIdleMs` (Vorgabe [30000]).
 * @returns {Promise<object>} Ergebnisobjekt (JSON-faehig, ohne Medieninhalte)
 */
export async function runMeasurement(deps, opts = {}) {
  const o = {
    stages: ["recall"], ks: [1, 5, 10], queryPrefixes: [""], gates: [0.01, 0.02, 0.03, 0.05, 0.08, 0.12, 0.2], rerankDocs: 4, docChars: 300, topN: 15,
    relativeGate: null, minScore: null, maxSlots: null, variants: [], impactQueries: 100, latencySamples: 10, latencyIdleMs: [30000], candidates: 30, armDeadlinesMs: [1000, 2000], maxEdge: 1024, ...opts,
  };
  const stages = new Set(o.stages);
  const store = deps.store ?? createMediaStore(null);
  const log = deps.log ?? (() => {});
  const lat = { "embed-image": [], "embed-audio": [], "embed-text": [], "embed-telegram": [], "embed-video-frame": [], transcribe: [], describe: [] };
  const failures = {};
  const fail = (what, code) => { failures[`${what}:${code}`] = (failures[`${what}:${code}`] ?? 0) + 1; };
  const result = { stages: [...stages], counts: {}, notes: [] };
  const items = deps.items;
  const byId = new Map(items.map((i) => [i.id, i]));

  // --- Beschreibung und Transkript (optional) liefern derivedText ---
  const derived = new Map();
  const wer = { errors: 0, words: 0, perItem: [] };
  const nameStats = { found: 0, total: 0, items: 0 };
  async function chatStages() {
    if (!deps.chat) { if (stages.has("wer") || stages.has("describe")) result.notes.push("wer/describe uebersprungen: kein Chat-Endpunkt"); return; }
    for (const item of items) {
      if (item.distractor && !item.gold?.transcript) continue;
      const bytes = deps.readBytes(item);
      if (!bytes) continue;
      if (stages.has("wer") && item.modality === "audio" && item.gold?.transcript) {
        const prep = await prepareForEndpoint(bytes, { ffmpeg: deps.ffmpeg ?? undefined });
        if (!prep.ok) { fail("wer", prep.code); continue; }
        const r = await deps.chat.transcribe(prep.bytes, prep.format);
        lat.transcribe.push(r.ms);
        if (!r.ok) { fail("wer", "request"); continue; }
        const w = wordErrorRate(item.gold.transcript, r.text);
        wer.errors += w.errors; wer.words += w.words; if (w.wer !== null) wer.perItem.push(w.wer);
        derived.set(item.id, r.text);
      }
      if (stages.has("describe") && item.modality === "image") {
        const prep = await prepareForEndpoint(bytes, { ffmpeg: deps.ffmpeg ?? undefined, maxEdge: deps.ffmpeg ? o.maxEdge : undefined });
        if (!prep.ok) { fail("describe", prep.code); continue; }
        const r = await deps.chat.describe(prep.bytes, prep.mime);
        lat.describe.push(r.ms);
        if (!r.ok) { fail("describe", "request"); continue; }
        derived.set(item.id, r.text);
        if (item.group === "landmark") {
          const h = properNameHits(r.text, item.gold?.properNames);
          nameStats.found += h.found; nameStats.total += h.total; nameStats.items++;
        }
      }
    }
  }
  await chatStages();
  if (stages.has("wer")) result.wer = { words: wer.words, errors: wer.errors, wer: wer.words ? wer.errors / wer.words : null, perItem: summarize(wer.perItem), latencyMs: summarize(lat.transcribe) };
  if (stages.has("describe")) result.describe = { landmarkItems: nameStats.items, namesFound: nameStats.found, namesTotal: nameStats.total, wrongNameRate: nameStats.total ? 1 - nameStats.found / nameStats.total : null, latencyMs: summarize(lat.describe) };

  // --- Aufnahme ---
  const counts = { image: 0, audio: 0, text: 0, "image#telegram": 0, "audio#telegram": 0, video: 0 };
  for (const item of items) {
    if (item.modality === "text" || (!["image", "audio"].includes(item.modality))) continue;
    const bytes = deps.readBytes(item);
    if (!bytes) { fail("ingest", "not-downloaded"); continue; }
    const prep = await prepareForEndpoint(bytes, { ffmpeg: deps.ffmpeg ?? undefined, maxEdge: item.modality === "image" && deps.ffmpeg ? o.maxEdge : undefined });
    if (!prep.ok) { fail("ingest", prep.code); continue; }
    const r = item.modality === "image" ? await deps.media.embedImage(prep.bytes, prep.mime) : await deps.media.embedAudio(prep.bytes, prep.format);
    lat[item.modality === "image" ? "embed-image" : "embed-audio"].push(r.ms);
    if (!r.ok) { fail("ingest", "request"); continue; }
    store.add({ id: item.id, modality: item.modality, group: item.group ?? "general", vector: r.vector, sourceId: item.id, derivedText: derived.get(item.id) ?? null });
    counts[item.modality]++;
    if (item.modality === "audio" && o.variants.includes("telegram")) {
      if (!deps.ffmpeg) { fail("ingest", "telegram-no-ffmpeg"); continue; }
      const ogg = await toTelegramVoice(bytes, deps.ffmpeg);
      const back = await prepareForEndpoint(ogg, { ffmpeg: deps.ffmpeg });
      if (!back.ok) { fail("ingest", back.code); continue; }
      const t = await deps.media.embedAudio(back.bytes, back.format);
      lat["embed-telegram"].push(t.ms);
      if (!t.ok) { fail("ingest", "request"); continue; }
      store.add({ id: `${item.id}#telegram`, modality: "audio", group: "telegram-voice", vector: t.vector, sourceId: item.id, derivedText: derived.get(item.id) ?? null });
      counts["audio#telegram"]++;
    }
    if (item.modality === "image" && o.variants.includes("downscale") && deps.ffmpeg) {
      const small = await prepareForEndpoint(bytes, { ffmpeg: deps.ffmpeg, maxEdge: o.maxEdge, forceTranscode: true });
      if (!small.ok) { fail("ingest", small.code); continue; }
      const t = await deps.media.embedImage(small.bytes, small.mime);
      if (t.ok) { store.add({ id: `${item.id}#downscale`, modality: "image", group: "phone-photo", vector: t.vector, sourceId: item.id, derivedText: derived.get(item.id) ?? null }); counts["image#downscale"] = (counts["image#downscale"] ?? 0) + 1; }
      else fail("ingest", "request");
    }
  }
  // Textzeilen im Medienraum (Ziel fuer Audio->Text und Bild->Text)
  for (const item of items) {
    const text = item.gold?.transcript ?? item.gold?.description;
    if (!text || !["audio", "image"].includes(item.modality)) continue;
    const r = await deps.media.embedText(text);
    lat["embed-text"].push(r.ms);
    if (!r.ok) { fail("ingest", "request"); continue; }
    store.add({ id: `text:${item.id}`, modality: "text", group: item.group ?? "general", vector: r.vector, sourceId: item.id, textOf: item.modality });
    counts.text++;
  }
  // Video: Einzelbilder, getrennt ausgewertet
  if (stages.has("video")) {
    for (const item of items.filter((i) => i.modality === "video")) {
      const bytes = deps.readBytes(item);
      if (!bytes || !deps.ffmpeg) { fail("video", !bytes ? "not-downloaded" : "no-ffmpeg"); continue; }
      const frames = splitMjpeg(await deps.ffmpeg(["-i", "pipe:0", "-vf", "fps=1,scale='min(1024,iw)':-2", "-frames:v", "8", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"], bytes));
      let n = 0;
      for (const frame of frames) {
        const r = await deps.media.embedImage(frame, "image/jpeg");
        lat["embed-video-frame"].push(r.ms);
        if (!r.ok) { fail("video", "request"); continue; }
        store.add({ id: `${item.id}@f${n++}`, modality: "video", group: item.group ?? "general", vector: r.vector, sourceId: item.id });
      }
      counts.video += n ? 1 : 0;
    }
  }
  store.flush();
  result.counts = counts;

  // --- Anfragen: Text->Bild/Audio/Video, Audio->Text, Bild->Text ---
  const queryLog = [];
  const perPrefix = {};
  const textQueries = [];
  for (const item of items) for (const q of queriesFor(item)) textQueries.push({ item, ...q });
  for (const prefix of o.queryPrefixes) {
    const key = prefix === "" ? "(kein Praefix)" : prefix;
    const rowsBy = {};
    const armTimes = [];
    for (const q of textQueries) {
      if (!["image", "audio", "video"].includes(q.item.modality)) continue;
      const t0 = performance.now();
      const emb = await deps.media.embedText(q.text, prefix);
      lat["embed-text"].push(emb.ms);
      if (!emb.ok) { fail("query", "request"); continue; }
      const s0 = performance.now();
      const hits = store.search(emb.vector, { modality: q.item.modality, k: 1000 });
      armTimes.push(emb.ms + (performance.now() - s0));
      void t0;
      const ranked = dedupeBase(hits);
      const rank = firstGoldRank(ranked.map((h) => h.id), [q.item.id]);
      const variantRank = (suffix) => firstGoldRank(dedupeVariant(hits, suffix).map((h) => h.id), [q.item.id]);
      const tag = `text->${q.item.modality}`;
      (rowsBy[tag] ??= []).push({ rank, group: q.item.group ?? "general", kind: q.kind });
      if (o.variants.includes("telegram") && q.item.modality === "audio") (rowsBy["text->audio (telegram-voice)"] ??= []).push({ rank: variantRank("#telegram"), group: "telegram-voice" });
      if (prefix === o.queryPrefixes[0]) queryLog.push({ hits: hits.slice(0, 200).map((h) => ({ id: baseId(h.id), score: h.score })), gold: [q.item.id], modality: q.item.modality });
    }
    for (const item of items.filter((i) => ["audio", "image"].includes(i.modality) && (i.gold?.transcript || i.gold?.description))) {
      const own = store.rows().find((r) => r.id === item.id);
      if (!own) continue;
      const hits = store.search(own.vector, { modality: "text", k: 1000 }).filter((h) => h.row.textOf === item.modality);
      (rowsBy[`${item.modality}->text`] ??= []).push({ rank: firstGoldRank(hits.map((h) => baseId(h.row.sourceId)), [item.id]), group: item.group ?? "general" });
    }
    perPrefix[key] = {
      byPath: Object.fromEntries(Object.entries(rowsBy).map(([k, v]) => [k, recallAtK(v, o.ks)])),
      byGroup: Object.fromEntries(Object.entries(groupBy(rowsBy, o.ks))),
      armShareWithinDeadline: Object.fromEntries(o.armDeadlinesMs.map((d) => [`${d}ms`, armTimes.length ? armTimes.filter((t) => t <= d).length / armTimes.length : null])),
      armTimeMs: summarize(armTimes),
    };
  }
  result.recall = perPrefix;
  const modalityQueries = (m) => queryLog.filter((q) => q.modality === m);
  result.cosine = Object.fromEntries(["image", "audio"].map((m) => [m, cosineDistributions(modalityQueries(m))]));
  result.gateSweep = Object.fromEntries(["image", "audio"].map((m) => [m, gateSweep(modalityQueries(m), o.gates)]));

  // --- Text-Recall mit und ohne Arm; Fusion mit Beschreibung; Cohere-Tokens ---
  if ((stages.has("text-impact") || stages.has("fused"))) {
    if (!deps.textEmbed || !deps.rerank) result.notes.push("text-impact/fused uebersprungen: Texteinbettung oder Rerank fehlt (BENCH_OPENAI_API_KEY, BENCH_COHERE_API_KEY, --rerank-model)");
    else {
      try {
        Object.assign(result, await impactStages({ deps, o, items, store, stages, derived, fail, lat, byId }));
        if (result.noiseTexts === 0) result.notes.push("Text-Recall ohne Rauschkorpus gemessen (kein noise/corpus.jsonl im Datenverzeichnis): der Text-Store enthaelt nur die Transkripte.");
      } catch (error) {
        if (error?.code !== "COHERE_CAP") throw error;
        // Deckel erreicht: bezahlte Stufen enden, bis dahin Gemessenes (Recall, Latenz) bleibt erhalten.
        result.cohereCapReached = true;
        result.notes.push(`text-impact/fused abgebrochen: ${error.message}`);
      }
    }
  }
  if (stages.has("latency")) result.latencySplit = await latencySplit({ deps, o, items, textQueries, fail, store });
  result.latencyMs = latencyBlock(lat);
  result.failures = failures;
  void log;
  return result;
}

/**
 * Latenz der Textanfrage an den Medienendpunkt getrennt nach warm (unmittelbar nach einem Medienauftrag) und kalt (nach
 * Leerlauf von `latencyIdleMs`), Spec 13.3 Nr. 3. Der Arm-Gesamtzeit-Anteil gilt gegen `armDeadlinesMs` (Kandidaten fuer
 * `armTimeoutMs`); die kalten Wartezeiten zeigen, ab welchem Leerlauf der Endpunkt nicht mehr warm ist (`warmWindowMs`).
 * Jede Stichprobe nutzt einen anderen Anfragetext. Ohne Medium mit Bytes entfaellt die Stufe mit Vermerk.
 */
async function latencySplit({ deps, o, items, textQueries, fail, store }) {
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const samples = o.latencySamples;
  const gaps = o.latencyIdleMs;
  let job = null;
  for (const item of items) {
    if (!["image", "audio"].includes(item.modality)) continue;
    const bytes = deps.readBytes(item);
    if (!bytes) continue;
    const prep = await prepareForEndpoint(bytes, { ffmpeg: deps.ffmpeg ?? undefined, maxEdge: item.modality === "image" && deps.ffmpeg ? o.maxEdge : undefined });
    if (prep.ok) { job = { modality: item.modality, prep }; break; }
  }
  if (!job) return { skipped: "kein geladenes Medium fuer den Medienauftrag" };
  const texts = textQueries.length ? textQueries.map((q) => q.text) : ["Wetterbericht fuer morgen"];
  let counter = 0;
  const nextText = () => texts[counter++ % texts.length];
  const runJob = () => (job.modality === "image" ? deps.media.embedImage(job.prep.bytes, job.prep.mime) : deps.media.embedAudio(job.prep.bytes, job.prep.format));
  const block = (textMs, armMs) => ({
    n: textMs.length, textMs: summarize(textMs), armTotalMs: summarize(armMs),
    armShareWithinDeadline: Object.fromEntries(o.armDeadlinesMs.map((d) => [`${d}ms`, armMs.length ? armMs.filter((t) => t <= d).length / armMs.length : null])),
  });
  const timedText = async () => {
    const emb = await deps.media.embedText(nextText());
    if (!emb.ok) { fail("latency", "request"); return null; }
    const s0 = performance.now();
    store.search(emb.vector, { k: 100 });
    return { ms: emb.ms, arm: emb.ms + (performance.now() - s0) };
  };
  const warmText = [];
  const warmArm = [];
  const jobMs = [];
  for (let n = 0; n < samples; n++) {
    const j = await runJob();
    if (!j.ok) { fail("latency", "job"); continue; }
    jobMs.push(j.ms);
    const t = await timedText();
    if (t) { warmText.push(t.ms); warmArm.push(t.arm); }
  }
  const cold = {};
  for (const gap of gaps) {
    const ms = [];
    const arm = [];
    for (let n = 0; n < samples; n++) {
      await sleep(gap);
      const t = await timedText();
      if (t) { ms.push(t.ms); arm.push(t.arm); }
    }
    cold[`${gap}ms`] = block(ms, arm);
  }
  return { samples, jobModality: job.modality, jobMs: summarize(jobMs), warm: block(warmText, warmArm), cold, note: "warm = Textanfrage unmittelbar nach einem Medienauftrag; kalt = nach Leerlauf, je Wartezeit eine Zeile" };
}

function dedupeBase(hits) {
  const seen = new Set();
  const out = [];
  for (const h of hits) { const id = baseId(h.id); if (seen.has(id)) continue; seen.add(id); out.push({ ...h, id }); }
  return out;
}
function dedupeVariant(hits, suffix) {
  const seen = new Set();
  const out = [];
  for (const h of hits) { if (!h.id.endsWith(suffix)) continue; const id = baseId(h.id); if (seen.has(id)) continue; seen.add(id); out.push({ ...h, id }); }
  return out;
}
function groupBy(rowsBy, ks) {
  const out = {};
  for (const [tag, rows] of Object.entries(rowsBy)) {
    const groups = {};
    for (const r of rows) (groups[r.group ?? "general"] ??= []).push(r);
    for (const [g, v] of Object.entries(groups)) out[`${tag} | ${g}`] = recallAtK(v, ks);
  }
  return out;
}

/** Einzelbilder aus einem MJPEG-Strom (SOI/EOI-Marken). */
export function splitMjpeg(buf) {
  const frames = [];
  let start = -1;
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd8 && start < 0) start = i;
    else if (buf[i] === 0xff && buf[i + 1] === 0xd9 && start >= 0) { frames.push(buf.subarray(start, i + 2)); start = -1; }
  }
  return frames;
}

async function impactStages({ deps, o, items, store, stages, derived, fail, lat }) {
  const textItems = items.filter((i) => (i.gold?.transcript && i.modality === "audio") || (i.modality === "text" && i.gold?.transcript));
  const out = {};
  if (textItems.length === 0) return { impact: { skipped: "keine Texte (Transkripte) im Korpus" } };
  // Rauschtexte (Spec 13.3 Nr. 2): fremde Texte im selben Store, nie Gold, in jeder Wiederholung dieselben.
  const noise = Array.isArray(deps.noiseTexts) ? deps.noiseTexts : [];
  const vectors = await deps.textEmbed([...textItems.map((i) => i.gold.transcript), ...noise.map((n) => n.text)]);
  const textStore = createMediaStore(null);
  textItems.forEach((it, i) => textStore.add({ id: it.id, modality: "text", vector: vectors[i], text: it.gold.transcript, sourceId: it.id }));
  noise.forEach((n, i) => textStore.add({ id: n.id, modality: "text", vector: vectors[textItems.length + i], text: n.text, sourceId: n.id, noise: true }));
  out.noiseTexts = noise.length;
  const queries = [];
  for (const it of textItems) for (const q of queriesFor(it)) queries.push({ item: it, ...q });
  const sample = queries.slice(0, o.impactQueries);
  const qv = await deps.textEmbed(sample.map((q) => q.text));
  const textSourceIds = new Set(textItems.map((i) => i.id));
  const plain = [];
  const withArm = [];
  const tokensPlain = [];
  const tokensArm = [];
  const estimates = [];
  const fused = [];
  const rows = [];
  for (let n = 0; n < sample.length; n++) {
    const q = sample[n];
    const cands = textStore.search(qv[n], { k: o.candidates }).map((h) => ({ id: h.id, text: h.row.text, score: h.score }));
    const mv = await deps.media.embedText(q.text);
    lat["embed-text"].push(mv.ms);
    let arm = null;
    if (mv.ok) arm = planMediaArm(store.search(mv.vector, { k: 100, filter: (r) => r.modality === "image" || r.modality === "audio" }), textSourceIds, { relativeGate: o.relativeGate, minScore: o.minScore, rerankDocs: o.rerankDocs, maxSlots: o.maxSlots });
    else fail("impact", "request");
    const a = await fuse({ query: q.text, textCandidates: cands, arm: null, topN: o.topN, docChars: o.docChars, rerank: deps.rerank });
    const b = await fuse({ query: q.text, textCandidates: cands, arm, topN: o.topN, docChars: o.docChars, rerank: deps.rerank });
    plain.push({ rank: firstGoldRank(a.texts, [q.item.id]) });
    withArm.push({ rank: firstGoldRank(b.texts, [q.item.id]) });
    rows.push({ id: `${q.item.id}#${n}`, category: q.item.group ?? "general", plain: plain[n].rank !== null && plain[n].rank <= 5, withArm: withArm[n].rank !== null && withArm[n].rank <= 5 });
    if (a.inputTokens !== null && b.inputTokens !== null && b.mediaDocs > 0) { tokensPlain.push(a.inputTokens); tokensArm.push(b.inputTokens); }
    estimates.push(b.mediaDocs * o.docChars / 4);
  }
  if (stages.has("text-impact")) {
    out.impactRows = rows;
    out.impact = { queries: sample.length, noiseTexts: noise.length, textStoreRows: textItems.length + noise.length, withoutArm: recallAtK(plain, o.ks), withArm: recallAtK(withArm, o.ks), reorderedQueries: plain.filter((p, i) => p.rank !== withArm[i].rank).length };
    out.cohereTokens = {
      queriesWithMediaDocs: tokensArm.length, meanWithout: mean(tokensPlain), meanWith: mean(tokensArm), meanExtra: tokensArm.length ? mean(tokensArm) - mean(tokensPlain) : null,
      estimateExtra: estimates.length ? mean(estimates) : null, note: "gemessen aus meta.billed_units.input_tokens; Schaetzung nur als Gegenprobe",
    };
  }
  if (stages.has("fused")) {
    // Anfragen auf Medien mit Text im Rerank-Fenster: liegt das Gold-Medium nach Rerank in Block oder Zusatzplaetzen?
    const mediaQueries = items.filter((i) => ["image", "audio"].includes(i.modality) && !i.distractor).flatMap((i) => queriesFor(i).map((q) => ({ item: i, ...q }))).slice(0, o.impactQueries);
    const mv = mediaQueries.length ? await deps.textEmbed(mediaQueries.map((q) => q.text)) : [];
    for (let n = 0; n < mediaQueries.length; n++) {
      const q = mediaQueries[n];
      const cands = textStore.search(mv[n], { k: o.candidates }).map((h) => ({ id: h.id, text: h.row.text, score: h.score }));
      const emb = await deps.media.embedText(q.text);
      if (!emb.ok) { fail("fused", "request"); continue; }
      const arm = planMediaArm(store.search(emb.vector, { k: 100, filter: (r) => r.modality === "image" || r.modality === "audio" }), new Set(), { relativeGate: o.relativeGate, minScore: o.minScore, rerankDocs: o.rerankDocs, maxSlots: o.maxSlots });
      const f = await fuse({ query: q.text, textCandidates: cands, arm, topN: o.topN, docChars: o.docChars, rerank: deps.rerank });
      const list = [...f.media.map((m) => baseId(m.id)), ...f.slots.map(baseId)];
      fused.push({ rank: firstGoldRank(list, [q.item.id]), group: q.item.modality, withText: Boolean(derived.get(q.item.id)) });
    }
    out.fused = { queries: fused.length, ...recallAtK(fused, o.ks), withDescriptionOrTranscript: recallAtK(fused.filter((r) => r.withText), o.ks), withoutText: recallAtK(fused.filter((r) => !r.withText), o.ks) };
  }
  return out;
}
const mean = (v) => (v.length ? v.reduce((s, x) => s + x, 0) / v.length : null);

/**
 * Ergebnis als Markdown-Bericht (ohne Inhalte, nur Kennzahlen).
 * @param {object} result Rueckgabe von runMeasurement
 * @param {{name?: string, rerankModel?: string|null, mediaModel?: string|null}} [meta]
 * @returns {string}
 */
export function renderReport(result, meta = {}) {
  const pct = (x) => (x === null || x === undefined ? "-" : `${(x * 100).toFixed(1)} %`);
  const num = (x, d = 3) => (x === null || x === undefined ? "-" : Number(x).toFixed(d));
  const lines = [`# Medien-Messung ${meta.name ?? ""}`.trim(), "", `Rerank-Modell: ${meta.rerankModel ?? "-"}; Medienmodell: ${meta.mediaModel ?? "-"}`, "", `Zeilen im Store: ${JSON.stringify(result.counts)}`, ""];
  for (const [prefix, block] of Object.entries(result.recall ?? {})) {
    lines.push(`## Recall, Praefix ${prefix}`, "", "| Pfad | n | R@1 | R@5 | R@10 | MRR |", "|---|---|---|---|---|---|");
    for (const [path, r] of Object.entries(block.byPath)) lines.push(`| ${path} | ${r.n} | ${pct(r.recall["@1"])} | ${pct(r.recall["@5"])} | ${pct(r.recall["@10"])} | ${num(r.mrr)} |`);
    lines.push("", `Arm-Zeit p50/p95: ${num(block.armTimeMs.p50, 0)} / ${num(block.armTimeMs.p95, 0)} ms; Anteil innerhalb Frist: ${JSON.stringify(block.armShareWithinDeadline)}`, "");
  }
  if (result.cosine) {
    lines.push("## Kosinus-Verteilung (Text zu Medium)", "");
    for (const [m, d] of Object.entries(result.cosine)) lines.push(`- ${m}: Gold p50 ${num(d.gold.p50)}, andere p95 ${num(d.other.p95)}, Abstand p5/p50 ${num(d.margin.p5)} / ${num(d.margin.p50)}`);
    lines.push("", "## Relatives Tor (Gold bleibt / mittlere Treffer)", "");
    for (const [m, rows] of Object.entries(result.gateSweep)) lines.push(`- ${m}: ${rows.map((r) => `${r.relativeGate}: ${pct(r.goldKept)} / ${num(r.meanKept, 1)}`).join("; ")}`);
    lines.push("");
  }
  if (result.impact) lines.push("## Einfluss auf Text-Recall", "", result.impact.skipped ?? `Anfragen ${result.impact.queries}: ohne Arm R@5 ${pct(result.impact.withoutArm.recall["@5"])}, mit Arm ${pct(result.impact.withArm.recall["@5"])}; geaenderte Rangfolgen ${result.impact.reorderedQueries}; ${result.impact.noiseTexts ? `Rauschtexte ${result.impact.noiseTexts} im Text-Store` : "ohne Rauschkorpus"}`, "");
  if (result.cohereTokens) lines.push("## Zusaetzliche Cohere-Tokens je Recall", "", `Gemessen im Mittel ${num(result.cohereTokens.meanExtra, 1)} (Schaetzung ${num(result.cohereTokens.estimateExtra, 1)}), Anfragen mit Mediendokumenten: ${result.cohereTokens.queriesWithMediaDocs}`, "");
  if (result.fused) lines.push("## Fusion (Medien im Rerank-Fenster und auf Zusatzplaetzen)", "", `R@5 gesamt ${pct(result.fused.recall?.["@5"])}, mit Text ${pct(result.fused.withDescriptionOrTranscript.recall["@5"])}, ohne Text ${pct(result.fused.withoutText.recall["@5"])}`, "");
  if (result.latencySplit) {
    const ls = result.latencySplit;
    lines.push("## Latenz der Textanfrage: warm gegen kalt", "");
    if (ls.skipped) lines.push(ls.skipped, "");
    else {
      lines.push(`Stichproben je Zeile: ${ls.samples}; Medienauftrag: ${ls.jobModality}, p50 ${num(ls.jobMs.p50, 0)} ms`, "", "| Zustand | n | Text p50 | Text p95 | Arm p50 | Arm p95 | Anteil innerhalb Frist |", "|---|---|---|---|---|---|---|");
      const row = (label, b) => lines.push(`| ${label} | ${b.n} | ${num(b.textMs.p50, 0)} | ${num(b.textMs.p95, 0)} | ${num(b.armTotalMs.p50, 0)} | ${num(b.armTotalMs.p95, 0)} | ${JSON.stringify(b.armShareWithinDeadline)} |`);
      row("warm (direkt nach Medienauftrag)", ls.warm);
      for (const [gap, b] of Object.entries(ls.cold)) row(`kalt (Leerlauf ${gap})`, b);
      lines.push("");
    }
  }
  if (result.cohereCapReached) lines.push("## Cohere-Deckel", "", "Der Deckel wurde erreicht; bezahlte Stufen sind abgebrochen und ohne Ergebnis.", "");
  if (meta.cohereLedger) lines.push("## Kostenbuch Cohere", "", `Verbraucht ${meta.cohereLedger.used} von ${meta.cohereLedger.cap} Tokens (bestaetigt ${meta.cohereLedger.confirmedTokens}, unbestaetigt ${meta.cohereLedger.unconfirmedTokens}), Aufrufe ${meta.cohereLedger.calls}, Ablehnungen ${meta.cohereLedger.refusals}`, "");
  if (result.wer) lines.push("## WER Transkription", "", `WER ${pct(result.wer.wer)} ueber ${result.wer.words} Woerter`, "");
  if (result.describe) lines.push("## Bildbeschreibung", "", `Falsche oder fehlende Eigennamen: ${pct(result.describe.wrongNameRate)} (${result.describe.namesFound}/${result.describe.namesTotal})`, "");
  lines.push("## Latenz (ms)", "", "| Pfad | n | p50 | p95 |", "|---|---|---|---|");
  for (const [k, v] of Object.entries(result.latencyMs ?? {})) if (v.n) lines.push(`| ${k} | ${v.n} | ${num(v.p50, 0)} | ${num(v.p95, 0)} |`);
  lines.push("", `Fehler: ${JSON.stringify(result.failures ?? {})}`, "", ...(result.notes ?? []).map((n) => `Hinweis: ${n}`));
  return `${lines.join("\n")}\n`;
}
