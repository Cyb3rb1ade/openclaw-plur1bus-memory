/**
 * Korpus des Medien-Messwerkzeugs (Spec v2 Kapitel 13.2): Manifest pruefen, Sammlungen aufloesen, einmalig laden.
 *
 * Das Manifest `bench/data/media/manifest.json` enthaelt nur Metadaten: Quelle, Lizenz, Gold-Zuordnung, optional sha256.
 * Dieses Modul laedt nichts von selbst. `resolveCollections` und `downloadCorpus` laufen erst, wenn der Besitzer
 * `media-bench.mjs fetch --yes-download` aufruft; das Netz kommt immer als injizierte `fetch`-Funktion herein.
 * Dateien landen unter `data/media/files/`, aufgeloeste Eintraege in `data/media/resolved.json`, geprueft in `data/media/lock.json`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { keywordQuery } from "./media-metrics.mjs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

/** Zugelassene Lizenzen (SPDX-artig, Gross/Klein egal beim Vergleich ueber `normalizeLicense`). */
export const LICENSE_ALLOW = Object.freeze(["CC0-1.0", "CC-BY-4.0", "CC-BY-3.0", "CC-BY-SA-4.0", "CC-BY-SA-3.0", "PUBLIC-DOMAIN"]);
/** Quellen, die nie verwendet werden (Spec 13.2). */
export const SOURCE_DENY = Object.freeze(["common_voice", "commonvoice", "voxpopuli", "mozilla-foundation"]);
/** Hosts, von denen das Werkzeug laedt. */
export const HOST_ALLOW = Object.freeze(["commons.wikimedia.org", "upload.wikimedia.org", "huggingface.co", "datasets-server.huggingface.co", "cdn-lfs.huggingface.co", "cdn-lfs-us-1.huggingface.co"]);
export const MODALITIES = Object.freeze(["image", "audio", "text", "video"]);
/** Gruppen mit besonderer Auswertung. */
export const GROUPS = Object.freeze(["landmark", "telegram-voice", "phone-photo", "word", "fleurs", "general"]);

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Lizenzname auf die Schreibweise der Allow-Liste bringen ("CC BY-SA 3.0" wird "CC-BY-SA-3.0").
 * @param {string} raw
 * @returns {string}
 */
export function normalizeLicense(raw) {
  const text = String(raw ?? "").trim().toUpperCase().replace(/\s+/g, "-").replace(/-+/g, "-");
  if (/^CC-?0/.test(text)) return "CC0-1.0";
  if (/^PUBLIC-?DOMAIN|^PD-?/.test(text)) return "PUBLIC-DOMAIN";
  const m = /^CC-?BY(-SA)?-(\d\.\d)/.exec(text);
  return m ? `CC-BY${m[1] ?? ""}-${m[2]}` : text;
}

/** @param {string} license @returns {boolean} */
export function licenseAllowed(license) {
  return LICENSE_ALLOW.includes(normalizeLicense(license));
}

function checkUrl(value, where, problems) {
  let url;
  try {
    url = new URL(value);
  } catch {
    problems.push(`${where}: Adresse ungueltig`);
    return;
  }
  if (url.protocol !== "https:") problems.push(`${where}: nur https`);
  if (!HOST_ALLOW.includes(url.hostname)) problems.push(`${where}: Host ${url.hostname} nicht zugelassen`);
}

/**
 * Manifest pruefen. Ergebnis ist eine Liste von Befunden, leer heisst gueltig.
 * @param {unknown} manifest
 * @returns {string[]}
 */
export function validateManifest(manifest) {
  const problems = [];
  if (!manifest || typeof manifest !== "object") return ["Manifest ist kein Objekt"];
  const m = /** @type {any} */ (manifest);
  if (m.version !== 1) problems.push("version muss 1 sein");
  if (m.language !== "de") problems.push("language muss de sein");
  const ids = new Set();
  const lists = [["items", m.items ?? []], ["collections", m.collections ?? []]];
  for (const [name, list] of lists) if (!Array.isArray(list)) problems.push(`${name} muss eine Liste sein`);
  for (const item of Array.isArray(m.items) ? m.items : []) {
    const where = `item ${item?.id ?? "?"}`;
    if (typeof item?.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,80}$/.test(item.id)) problems.push(`${where}: id ungueltig`);
    else if (ids.has(item.id)) problems.push(`${where}: id doppelt`);
    else ids.add(item.id);
    if (!MODALITIES.includes(item?.modality)) problems.push(`${where}: Modalitaet unbekannt`);
    if (item?.group !== undefined && !GROUPS.includes(item.group)) problems.push(`${where}: Gruppe unbekannt`);
    if (!licenseAllowed(item?.license)) problems.push(`${where}: Lizenz ${item?.license} nicht zugelassen`);
    if (item?.source?.url) checkUrl(item.source.url, where, problems);
    else problems.push(`${where}: source.url fehlt`);
    if (JSON.stringify(item?.source ?? "").toLowerCase().match(new RegExp(SOURCE_DENY.join("|")))) problems.push(`${where}: verbotene Quelle`);
    if (item?.sha256 !== null && item?.sha256 !== undefined && !HEX64.test(item.sha256)) problems.push(`${where}: sha256 ungueltig`);
    if (!item?.distractor && !item?.gold) problems.push(`${where}: Gold fehlt (oder distractor: true)`);
    const queries = item?.gold?.queries;
    if (queries !== undefined && !(Array.isArray(queries) && queries.length > 0 && queries.every((q) => typeof q === "string" && q.trim()))) problems.push(`${where}: gold.queries ungueltig`);
    if (item?.group === "landmark" && !(Array.isArray(item?.gold?.properNames) && item.gold.properNames.length > 0)) problems.push(`${where}: Wahrzeichen brauchen gold.properNames`);
  }
  for (const col of Array.isArray(m.collections) ? m.collections : []) {
    const where = `collection ${col?.id ?? "?"}`;
    if (typeof col?.id !== "string" || !/^[a-z0-9][a-z0-9._-]{0,80}$/.test(col.id)) problems.push(`${where}: id ungueltig`);
    else if (ids.has(col.id)) problems.push(`${where}: id doppelt`);
    else ids.add(col.id);
    if (!["fleurs", "commons-category"].includes(col?.kind)) problems.push(`${where}: kind unbekannt`);
    if (!MODALITIES.includes(col?.modality)) problems.push(`${where}: Modalitaet unbekannt`);
    if (!Number.isInteger(col?.count) || col.count < 1 || col.count > 2000) problems.push(`${where}: count 1..2000`);
    if (JSON.stringify(col ?? "").toLowerCase().match(new RegExp(SOURCE_DENY.join("|")))) problems.push(`${where}: verbotene Quelle`);
    if (col?.kind === "fleurs" && !(col.dataset === "google/fleurs" && col.config === "de_de")) problems.push(`${where}: FLEURS nur google/fleurs de_de`);
    if (col?.properNames !== undefined && !(Array.isArray(col.properNames) && col.properNames.every((n) => typeof n === "string"))) problems.push(`${where}: properNames ungueltig`);
    if (col?.properNames !== undefined && !(Array.isArray(col.properNames) && col.properNames.every((n) => typeof n === "string"))) problems.push(`${where}: properNames ungueltig`);
    if (col?.kind === "commons-category" && !/^Category:/.test(col.category ?? "")) problems.push(`${where}: category muss mit Category: beginnen`);
    if (col?.startPrefix !== undefined && typeof col.startPrefix !== "string") problems.push(`${where}: startPrefix muss Text sein`);
    if (col?.goldLanguage !== undefined && col.goldLanguage !== "de") problems.push(`${where}: goldLanguage nur "de"`);
    if (col?.excludeTitles !== undefined && !(Array.isArray(col.excludeTitles) && col.excludeTitles.every((x) => typeof x === "string"))) problems.push(`${where}: excludeTitles ungueltig`);
    if (col?.queryRequires !== undefined && !(Array.isArray(col.queryRequires) && col.queryRequires.every((x) => typeof x === "string" && x))) problems.push(`${where}: queryRequires ungueltig`);
    if (col?.mimes !== undefined && !(Array.isArray(col.mimes) && col.mimes.every((x) => typeof x === "string"))) problems.push(`${where}: mimes ungueltig`);
    if (col?.kind === "commons-category" && !["title-word", "description"].includes(col.goldFrom)) problems.push(`${where}: goldFrom title-word oder description`);
  }
  if (m.distractorCollections !== undefined) {
    const colIds = new Set((Array.isArray(m.collections) ? m.collections : []).map((c) => c?.id));
    if (!Array.isArray(m.distractorCollections) || !m.distractorCollections.every((id) => typeof id === "string")) problems.push("distractorCollections muss eine Liste von Sammlungs-Ids sein");
    else for (const id of m.distractorCollections) if (!colIds.has(id)) problems.push(`distractorCollections: Sammlung ${id} gibt es nicht`);
  }
  if (m.noiseCorpus !== undefined && m.noiseCorpus !== null) {
    const p = m.noiseCorpus?.path;
    if (typeof p !== "string" || !p || isAbsolute(p) || p.split(/[\\/]/).includes("..")) problems.push("noiseCorpus.path muss ein relativer Pfad ohne .. sein (unterhalb des Datenverzeichnisses)");
  }
  return problems;
}

/**
 * Luecken des Manifests gegen `targets` (Spec 13.2): Ablenker, Rauschkorpus und Mengen je Art. Luecken sind Hinweise, keine
 * Fehler; das Manifest bleibt gueltig. Sammlungen zaehlen mit ihrem `count`, aufgeloeste Eintraege (`resolved`) ersetzen sie.
 * @param {object} manifest
 * @param {object[]} [resolved] aufgeloeste Eintraege aus resolved.json, falls vorhanden
 * @returns {{lines: string[], have: Record<string, number>, missing: Record<string, number>, noiseCorpus: string|null, unresolvedCollections: number}}
 */
export function manifestGaps(manifest, resolved = []) {
  const targets = manifest?.targets ?? {};
  const have = { audio: 0, words: 0, images: 0, queries: 0, distractors: 0 };
  const resolvedCols = new Set(resolved.map((i) => i?.source?.collection).filter(Boolean));
  const distractorCols = new Set(manifest?.distractorCollections ?? []);
  let unresolved = 0;
  const add = (modality, group, n, distractor) => {
    if (distractor) have.distractors += n;
    else if (modality === "audio" && group === "word") have.words += n;
    else if (modality === "audio") have.audio += n;
    else if (modality === "image") have.images += n;
  };
  for (const i of [...(manifest?.items ?? []), ...resolved]) {
    // Ablenker zaehlen nur, wenn sie wirklich als solche gelten; Eintraege mit fehlendem Gold (needs-curation) fuellen die Luecke nicht.
    const curation = i.goldState === "needs-curation";
    if (!curation) add(i.modality, i.group, 1, i.distractor === true);
    else if (i.modality === "image") add("image", i.group, 1, false);
    if (!i.distractor) {
      // wie queriesFor im Messlauf: kuratierte Anfragen, sonst eine Stichwort-Anfrage aus dem Transkript
      if (Array.isArray(i.gold?.queries) && i.gold.queries.length) have.queries += i.gold.queries.length;
      else if (i.gold?.transcript && keywordQuery(i.gold.transcript)) have.queries += 1;
    }
  }
  for (const c of manifest?.collections ?? []) if (!resolvedCols.has(c.id)) { add(c.modality, c.group, c.count ?? 0, distractorCols.has(c.id)); unresolved++; }
  const missing = {};
  const lines = [];
  for (const [key, want] of Object.entries(targets)) {
    if (!Number.isFinite(want)) continue;
    const got = have[key] ?? 0;
    if (key === "queries" && unresolved > 0) {
      if (got < want) lines.push(`Anfragen: ${got} von ${want} bekannt; ${unresolved} Sammlung(en) noch nicht aufgeloest, die Zahl steht erst nach fetch fest`);
      continue;
    }
    if (got < want) { missing[key] = want - got; lines.push(`Luecke ${key}: ${got} von ${want} (fehlen ${want - got})`); }
  }
  const noise = manifest?.noiseCorpus?.path ?? null;
  if (!noise) lines.push("Luecke Rauschkorpus: noiseCorpus.path nicht gesetzt (Text-Recall im Rauschen, Spec 13.4, nicht messbar)");
  if (!(manifest?.distractorCollections ?? []).length && !(manifest?.items ?? []).some((i) => i.distractor)) lines.push("Luecke Ablenker-Sammlungen: distractorCollections ist leer");
  return { lines, have, missing, noiseCorpus: noise, unresolvedCollections: unresolved };
}

/**
 * Manifest lesen und pruefen.
 * @param {string} path
 * @returns {object} das Manifest
 * @throws {Error} mit allen Befunden
 */
export function loadManifest(path) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const problems = validateManifest(manifest);
  if (problems.length) throw new Error(`Manifest ungueltig:\n- ${problems.join("\n- ")}`);
  return manifest;
}

/**
 * Pfad unterhalb einer Wurzel; wirft bei Ausbruch (Pfadtrick, Schraegstrich, absoluter Teil).
 * @param {string} root
 * @param {...string} parts
 * @returns {string}
 */
export function resolveBelow(root, ...parts) {
  const base = resolve(root);
  const target = resolve(base, ...parts);
  if (target !== base && !target.startsWith(base + sep)) throw new Error("Pfad verlaesst das Korpusverzeichnis.");
  return target;
}

/** Dateiendung aus Mime oder URL. */
function extensionFor(mime, url) {
  const byMime = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/mpeg": "mp3", "audio/flac": "flac", "audio/ogg": "ogg", "video/mp4": "mp4", "video/webm": "webm" };
  if (byMime[mime]) return byMime[mime];
  const m = /\.([a-z0-9]{2,4})(?:$|\?)/i.exec(url ?? "");
  return m ? m[1].toLowerCase() : "bin";
}

/** HTML aus Commons-Beschreibungen entfernen. */
function stripHtml(html) {
  return String(html ?? "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

const STOPWORDS = {
  de: ["der", "die", "das", "und", "ist", "ein", "eine", "einer", "einem", "einen", "im", "mit", "von", "zu", "den", "dem", "des", "auf", "nicht", "sich", "auch", "als", "bei", "nach", "aus", "für", "über", "vor", "zum", "zur", "wird", "wurde", "sind", "war", "dieser", "diese", "am", "an", "um", "oder", "hier", "ansicht", "blick", "gebäude", "straße"],
  en: ["the", "of", "and", "is", "to", "a", "with", "from", "by", "on", "for", "at", "was", "view", "this", "that", "are", "as", "its", "near", "photo", "picture", "building", "street", "city", "church", "river", "mountain"],
  fr: ["le", "la", "les", "des", "du", "un", "une", "et", "est", "dans", "avec", "sur", "pour", "par", "au", "aux", "vue", "rue", "église", "château", "pont"],
  es: ["el", "los", "las", "una", "y", "en", "con", "del", "por", "para", "vista", "calle", "iglesia"],
  it: ["il", "gli", "lo", "una", "è", "nel", "della", "dei", "delle", "con", "per", "vista", "chiesa", "ponte"],
  nl: ["het", "een", "van", "en", "op", "met", "voor", "aan", "uit", "bij", "gezicht", "kerk", "brug"],
};

/**
 * Sprache einer Commons-Beschreibung grob schaetzen (Stoppwort-Zaehlung, kein Sprachmodell).
 * `de` heisst: deutsche Stoppwoerter ueberwiegen oder es fehlen fremde Hinweise bei deutschen Merkmalen (Umlaut, ß).
 * `other` nur bei klarem Befund: mindestens zwei Stoppwoerter einer anderen Sprache und mehr als die deutschen.
 * `unknown` bei kurzen oder neutralen Texten (Eigennamen); dort wird nichts geraten und nichts verworfen.
 * @param {string} text
 * @returns {{lang: "de"|"other"|"unknown", detected: string|null, scores: Record<string, number>}}
 */
export function detectGoldLanguage(text) {
  const words = String(text ?? "").toLowerCase().match(/[a-zäöüßàâçéèêëîïôûùñìòáíóú]+/g) ?? [];
  const scores = {};
  for (const [lang, list] of Object.entries(STOPWORDS)) {
    const set = new Set(list);
    scores[lang] = words.filter((w) => set.has(w)).length;
  }
  if (/[äöüß]/i.test(String(text))) scores.de += 1;
  const [bestOther, otherScore] = Object.entries(scores).filter(([l]) => l !== "de").sort((a, b) => b[1] - a[1])[0];
  if (otherScore >= 2 && otherScore > scores.de) return { lang: "other", detected: bestOther, scores };
  if (scores.de >= 1 && scores.de >= otherScore) return { lang: "de", detected: "de", scores };
  return { lang: "unknown", detected: null, scores };
}

/**
 * Eintraege zaehlen, die noch Pflege brauchen (Gold fehlt, nicht deutsch).
 * @param {object[]} items
 * `unknownLanguage` zaehlt Eintraege, deren Beschreibung die Heuristik nicht einordnen konnte; sie bleiben Gold, ungeprueft.
 * @returns {{total: number, language: number, noDescription: number, byLanguage: Record<string, number>, unknownLanguage: number}}
 */
export function countNeedsCuration(items) {
  const out = { total: 0, language: 0, noDescription: 0, duplicate: 0, unnatural: 0, byLanguage: {}, unknownLanguage: 0 };
  for (const i of items ?? []) {
    if (i?.goldLang?.lang === "unknown" && i.goldState !== "needs-curation") out.unknownLanguage++;
    if (i?.goldState !== "needs-curation") continue;
    out.total++;
    if (i.goldStateReason === "duplicate-query") out.duplicate++;
    else if (i.goldStateReason === "unnatural-query") out.unnatural++;
    else if (i.goldStateReason === "language") { out.language++; const l = i.goldLang?.detected ?? "?"; out.byLanguage[l] = (out.byLanguage[l] ?? 0) + 1; }
    else out.noDescription++;
  }
  return out;
}

/** Wort aus einem Lingua-Libre-Dateititel `LL-Q188 (deu)-Sprecher-Wort.wav`. */
export function wordFromTitle(title) {
  const base = String(title ?? "").replace(/^File:/i, "").replace(/\.[a-z0-9]{2,4}$/i, "");
  const parts = base.split("-");
  return parts.length >= 4 ? parts.slice(3).join("-").trim() : "";
}

/** Ein Wort taugt als Chat-Anfrage: Buchstaben (auch mehrere Woerter), kein Wortbaustein mit Bindestrich oder Sonderzeichen. */
export function isPlainWord(word) {
  return /^\p{L}[\p{L} ]{1,40}$/u.test(String(word ?? "")) && String(word).replace(/ /g, "").length >= 3;
}

const MIME_DEFAULT = { image: ["image/jpeg", "image/png"], audio: ["audio/wav", "audio/x-wav", "audio/wave", "audio/mpeg", "audio/flac"] };

/** Dateititel vergleichbar machen (Leerzeichen, Unterstrich, Kodierung, Gross/Klein des Anfangs). */
function titleKey(raw) {
  let t = String(raw ?? "");
  try { t = decodeURIComponent(t); } catch { /* kein Prozent-Text */ }
  return t.replace(/^.*\/wiki\//, "").replace(/^File:/i, "").replace(/_/g, " ").trim().toLowerCase();
}

async function getJson(fetchImpl, url, headers, { sleep, retries = 4 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, { headers });
    if (res.ok) {
      const body = await res.json();
      // MediaWiki meldet maxlag als 200 mit error.code
      if (body?.error?.code === "maxlag" && attempt < retries) { await sleep(Math.max(5000, 1000 * Number(res.headers?.get?.("retry-after") ?? 5))); continue; }
      return body;
    }
    if ((res.status === 429 || res.status === 503) && attempt < retries) { await sleep(Math.min(60000, 1000 * Number(res.headers?.get?.("retry-after") ?? 5 * (attempt + 1)))); continue; }
    throw new Error(`HTTP ${res.status} von ${new URL(url).hostname}`);
  }
}

/**
 * Sammlungen zu Einzeleintraegen aufloesen (Netz, nur bei `fetch --yes-download`). FLEURS ueber den Zeilen-Dienst von
 * Hugging Face (doppelte Saetze anderer Sprecher fallen weg), Commons ueber die MediaWiki-API (Lizenz und Mime je Datei,
 * nicht zugelassene Dateien fallen weg und werden gezaehlt; es wird gelesen, bis `count` taugliche Dateien da sind oder die
 * Kategorie endet). Optionen je Commons-Sammlung: `startPrefix` (Sortierschluessel-Anfang), `mimes`, `goldLanguage: "de"`
 * (nur sicher deutsche Beschreibungen sind Gold, unklare werden needs-curation). Dateien, die schon Einzeleintraege des
 * Manifests sind, werden uebergangen. `pauseMs` wartet zwischen Netzaufrufen; 429/maxlag werden mit Wartezeit wiederholt.
 * Antwortformen sind nicht gegen die Live-Dienste geprueft; abweichende Formen fuehren zu einem klaren Fehler, nie zu Raten.
 * @param {object} manifest
 * @param {{fetch: typeof fetch, userAgent?: string, pauseMs?: number, sleep?: (ms: number) => Promise<void>}} deps
 * @returns {Promise<{items: object[], skipped: Record<string, number>}>}
 */
export async function resolveCollections(manifest, { fetch: fetchImpl, userAgent = "plur1bus-media-bench/1.0 (benchmark corpus)", pauseMs = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const headers = { "user-agent": userAgent };
  const items = [];
  const skipped = {};
  const distractorCols = new Set(manifest.distractorCollections ?? []);
  const usedQueries = new Set();
  const known = new Set((manifest.items ?? []).flatMap((i) => [i.source?.pageUrl, i.source?.url].filter(Boolean).map(titleKey)));
  const get = async (url) => { if (pauseMs > 0) await sleep(pauseMs); return getJson(fetchImpl, url, headers, { sleep }); };
  for (const col of manifest.collections ?? []) {
    skipped[col.id] = 0;
    if (col.kind === "fleurs") {
      let offset = col.offset ?? 0;
      const seen = new Set();
      let mine = 0;
      for (let pages = 0; mine < col.count && pages < 100; pages++) {
        const length = 100;
        const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(col.dataset)}&config=${col.config}&split=${col.split ?? "test"}&offset=${offset}&length=${length}`;
        const page = await get(url);
        if (!Array.isArray(page?.rows)) throw new Error("FLEURS-Antwort ohne rows: Form des Dienstes hat sich geaendert.");
        for (const { row } of page.rows) {
          const src = row?.audio?.[0]?.src;
          if (typeof src !== "string" || typeof row?.transcription !== "string") throw new Error("FLEURS-Zeile ohne audio.src oder transcription.");
          // derselbe Satz kommt von mehreren Sprechern: nur die erste Aufnahme, sonst gaebe es doppelte Ids und Gold
          if (seen.has(row.id) || seen.has(row.transcription)) { skipped[col.id]++; continue; }
          seen.add(row.id); seen.add(row.transcription);
          if (mine >= col.count) break;
          mine++;
          items.push({
            id: `${col.id}-${row.id}`, modality: "audio", group: col.group ?? "fleurs", license: col.license, author: col.attribution ?? "Google FLEURS",
            source: { kind: "url", url: src, collection: col.id }, sha256: null,
            gold: { transcript: row.transcription, rawTranscript: row.raw_transcription ?? null },
          });
        }
        offset += page.rows.length;
        if (page.rows.length < length) break;
      }
    } else {
      const allowMimes = col.mimes ?? MIME_DEFAULT[col.modality] ?? null;
      const eligible = [];
      let cont = "";
      for (let pages = 0; eligible.length < col.count && pages < 60; pages++) {
        const prefix = col.startPrefix ? `&gcmstartsortkeyprefix=${encodeURIComponent(col.startPrefix)}` : "";
        const url = `https://commons.wikimedia.org/w/api.php?action=query&format=json&maxlag=5&generator=categorymembers&gcmtitle=${encodeURIComponent(col.category)}&gcmtype=file&gcmlimit=50${prefix}&prop=imageinfo&iiprop=url|mime|extmetadata&iiurlwidth=960${cont}`;
        const page = await get(url);
        const found = page?.query?.pages;
        if (!found) break;
        for (const file of Object.values(found)) {
          const info = file?.imageinfo?.[0];
          const license = info?.extmetadata?.LicenseShortName?.value ?? "";
          const mime = info?.mime;
          const word = col.goldFrom === "title-word" ? wordFromTitle(file.title) : "";
          if (!info?.url || !licenseAllowed(license) || (allowMimes && mime && !allowMimes.includes(mime)) || known.has(titleKey(file.title))
            || (col.excludeTitles ?? []).some((t) => String(file.title).toLowerCase().includes(String(t).toLowerCase()))
            || (col.goldFrom === "title-word" && !distractorCols.has(col.id) && !isPlainWord(word))) { skipped[col.id]++; continue; }
          eligible.push(file);
        }
        if (!page.continue?.gcmcontinue) break;
        cont = `&gcmcontinue=${encodeURIComponent(page.continue.gcmcontinue)}`;
      }
      for (const file of eligible.slice(0, col.count)) {
        const info = file.imageinfo[0];
        const meta = info.extmetadata ?? {};
        const license = meta.LicenseShortName?.value ?? "";
        const description = stripHtml(meta.ImageDescription?.value);
        const word = col.goldFrom === "title-word" ? wordFromTitle(file.title) : "";
        // Beschreibungen, die klar nicht deutsch sind, dienen nicht als Gold-Anfrage (Spec: Gold-Beschreibung auf Deutsch).
        // Geprueft wird der Text, der wirklich Anfrage wird (die ersten 200 Zeichen); mehrsprachige Beschreibungen beginnen oft englisch.
        let natural = col.goldFrom === "description" && description ? naturalGoldQuery(description) : null;
        // Anfrage muss das Thema der Sammlung nennen (Ortsbeschriftungen ohne Bezug zum Bildinhalt sind keine natuerliche Frage nach dem Bild)
        if (natural && Array.isArray(col.queryRequires) && col.queryRequires.length && !col.queryRequires.some((t) => natural.toLowerCase().includes(String(t).toLowerCase()))) natural = null;
        const queryText = natural ?? description.slice(0, 200);
        const lang = col.goldFrom === "description" && description ? detectGoldLanguage(queryText) : null;
        const strict = col.goldLanguage === "de";
        const foreign = lang?.lang === "other" || (strict && lang !== null && lang.lang !== "de");
        let queries = col.goldFrom === "title-word" ? (word ? [word] : []) : (description && !foreign && natural ? [natural] : []);
        // dieselbe Anfrage fuer zwei Dateien (Bildserie, gleicher Sprecher-Satz) waere mehrdeutiges Gold: nur die erste behaelt sie
        const dupe = !distractorCols.has(col.id) && queries.length > 0 && usedQueries.has(queries[0].toLowerCase());
        if (dupe) queries = [];
        else if (!distractorCols.has(col.id) && queries.length) usedQueries.add(queries[0].toLowerCase());
        const id = `${col.id}-${String(file.pageid)}`;
        items.push({
          id, modality: col.modality, group: col.group ?? "general", license: normalizeLicense(license),
          author: stripHtml(meta.Artist?.value) || null, source: { kind: "url", url: (col.modality === "image" && info.thumburl) || info.url, pageUrl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(file.title)}`, collection: col.id },
          sha256: null, ...(distractorCols.has(col.id) ? { distractor: true, goldState: "distractor" }
            : queries.length ? { gold: { queries, ...(description ? { description } : {}), ...(col.properNames ? { properNames: col.properNames } : {}) }, ...(lang ? { goldLang: { lang: lang.lang, detected: lang.detected } } : {}) }
              : { distractor: true, goldState: "needs-curation", goldStateReason: foreign ? "language" : dupe ? "duplicate-query" : description && !foreign && !natural ? "unnatural-query" : "no-description", ...(foreign ? { goldLang: { lang: lang.lang, detected: lang.detected } } : {}) }),
        });
      }
    }
  }
  return { items, skipped };
}

/**
 * Macht aus einer Commons-Beschreibung eine kurze, natuerliche Gold-Anfrage oder verwirft sie (null): hoechstens ein Satz,
 * 2 bis 16 Woerter, kein Datum/Koordinaten/Hashtag/Dateiname, nicht mitten im Satz abgeschnitten.
 * @param {string} description
 * @returns {string|null}
 */
export function naturalGoldQuery(description) {
  let text = String(description ?? "").replace(/\s+/g, " ").trim();
  if (text.length > 120) {
    const m = text.match(/^(.{8,120}?[.!?])(\s|$)/);
    if (!m) return null;
    text = m[1];
  }
  text = text.replace(/[.!?]+$/, "").trim();
  const words = text.split(" ").filter(Boolean);
  if (words.length < 2 || words.length > 16 || text.length < 8) return null;
  if (/^[\d+#\[(]/.test(text) || /GMP|provided description|https?:|#\w|\.(jpe?g|png|tiff?|svg)\b|\b(Bild|Foto|IMG)\s*\d|\d{1,2}\.\d{1,2}\.\d{2,4}|\d{4}-\d{2}-\d{2}/i.test(text)) return null;
  if ((text.match(/\d/g) ?? []).length > 4) return null;
  return text;
}

/**
 * Alle Eintraege des Korpus: Einzeleintraege des Manifests plus aufgeloeste Sammlungen aus `resolved.json`.
 * @param {object} manifest
 * @param {string} dataDir
 * @returns {object[]}
 */
export function corpusItems(manifest, dataDir) {
  const resolvedPath = join(dataDir, "resolved.json");
  const resolved = existsSync(resolvedPath) ? JSON.parse(readFileSync(resolvedPath, "utf8")).items ?? [] : [];
  return [...(manifest.items ?? []), ...resolved];
}

function atomicWrite(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/**
 * Datei jedes Eintrags laden (Netz, nur bei `fetch --yes-download`), sha256 pruefen, Sperrdatei fuehren.
 * Ein im Manifest festgenagelter sha256 muss stimmen; sonst wird die Datei nicht abgelegt. Vorhandene Dateien mit
 * passendem Hash werden nicht neu geladen.
 * @param {object[]} items
 * @param {{dataDir: string, fetch: typeof fetch, concurrency?: number, maxBytes?: number, userAgent?: string, log?: (line: string) => void}} deps
 * @returns {Promise<{downloaded: number, reused: number, failed: Array<{id: string, error: string}>, lock: Record<string, {sha256: string, bytes: number, file: string}>}>}
 */
export async function downloadCorpus(items, { dataDir, fetch: fetchImpl, concurrency = 3, maxBytes = 64 * 1024 * 1024, userAgent = "plur1bus-media-bench/1.0 (benchmark corpus)", log = () => {}, pauseMs = 0, retries = 5, maxWaitSeconds = 300, maxThrottled = 2, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const lockPath = join(dataDir, "lock.json");
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : {};
  const out = { downloaded: 0, reused: 0, failed: [], lock };
  let next = 0;
  async function one(item) {
    const known = lock[item.id];
    if (known && existsSync(resolveBelow(dataDir, known.file)) && (!item.sha256 || item.sha256 === known.sha256)) { out.reused++; return; }
    const orphan = existsSync(join(dataDir, "files")) ? readdirSync(join(dataDir, "files")).find((n) => n.startsWith(`${item.id}.`) && !n.includes(".tmp-")) : null;
    if (orphan) {
      const have = readFileSync(join(dataDir, "files", orphan));
      const sha = createHash("sha256").update(have).digest("hex");
      if (have.length > 0 && (!item.sha256 || item.sha256 === sha)) { lock[item.id] = { sha256: sha, bytes: have.length, file: join("files", orphan) }; atomicWrite(lockPath, `${JSON.stringify(lock, null, 2)}\n`); out.reused++; return; }
    }
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fetchImpl(item.source.url, { headers: { "user-agent": userAgent } });
      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers?.get?.("retry-after") ?? 0);
        if (retryAfter > maxWaitSeconds) throw Object.assign(new Error(`HTTP ${res.status} (Retry-After ${retryAfter} s)`), { throttled: true });
        if (attempt < retries) { await sleep(Math.min(maxWaitSeconds * 1000, Math.max(5000 * 2 ** attempt, 1000 * retryAfter))); continue; }
        throw Object.assign(new Error(`HTTP ${res.status}`), { throttled: true });
      }
      break;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > maxBytes) throw new Error(`Groesse ${bytes.length} ausserhalb 1..${maxBytes}`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (item.sha256 && item.sha256 !== sha256) throw new Error("sha256 weicht vom Manifest ab");
    const file = join("files", `${item.id}.${extensionFor(res.headers?.get?.("content-type")?.split(";")[0], item.source.url)}`);
    atomicWrite(resolveBelow(dataDir, file), bytes);
    lock[item.id] = { sha256, bytes: bytes.length, file };
    atomicWrite(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
    out.downloaded++;
    log(`geladen ${item.id}`);
    if (pauseMs > 0) await sleep(pauseMs);
  }
  let throttledRun = 0;
  async function worker() {
    while (next < items.length && throttledRun < maxThrottled) {
      const item = items[next++];
      try {
        await one(item);
        throttledRun = 0;
      } catch (error) {
        throttledRun = error?.throttled ? throttledRun + 1 : 0;
        out.failed.push({ id: item.id, error: String(error?.message ?? error).slice(0, 200) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, worker));
  atomicWrite(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  out.stoppedEarly = throttledRun >= maxThrottled;
  out.notAttempted = Math.max(0, items.length - next);
  return out;
}

/**
 * Datei eines Eintrags aus dem Korpus lesen.
 * @param {string} dataDir
 * @param {Record<string, {file: string}>} lock
 * @param {{id: string}} item
 * @returns {Buffer|null} null, wenn nicht geladen
 */
export function readItemFile(dataDir, lock, item) {
  const entry = lock[item.id];
  if (!entry) return null;
  return readFileSync(resolveBelow(dataDir, entry.file));
}

/**
 * Typ aus den ersten Bytes (JPEG, PNG, WebP, WAV, MP3, FLAC, OGG, MP4); `null` bei Unbekanntem.
 * @param {Uint8Array} bytes
 * @returns {{kind: "image"|"audio"|"video", mime?: string, format?: string}|null}
 */
export function sniffType(bytes) {
  const b = Buffer.from(bytes.subarray(0, 16));
  if (b[0] === 0xff && b[1] === 0xd8) return { kind: "image", mime: "image/jpeg" };
  if (b.subarray(1, 4).toString("latin1") === "PNG") return { kind: "image", mime: "image/png" };
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return { kind: "image", mime: "image/webp" };
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WAVE") return { kind: "audio", format: "wav" };
  if (b.subarray(0, 4).toString("latin1") === "fLaC") return { kind: "audio", format: "flac" };
  if (b.subarray(0, 4).toString("latin1") === "OggS") return { kind: "audio", format: "ogg" };
  if (b.subarray(0, 3).toString("latin1") === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return { kind: "audio", format: "mp3" };
  if (b.subarray(4, 8).toString("latin1") === "ftyp" || b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return { kind: "video" };
  return null;
}

/**
 * Bytes fuer den Medien-Endpunkt aufbereiten. WAV, MP3, FLAC und JPEG/PNG gehen unveraendert durch; alles andere
 * (OGG/Opus, WebP) braucht ffmpeg, das ausdruecklich uebergeben werden muss. Ohne ffmpeg: `{ok:false, code:"no-decoder"}`.
 * `maxEdge` verkleinert Bilder (nur mit ffmpeg), `forceTranscode` schickt auch Durchlaeufer durch ffmpeg (Messung des Pfads).
 * @param {Uint8Array} bytes
 * @param {{ffmpeg?: (args: string[], input: Buffer) => Promise<Buffer>, maxEdge?: number, forceTranscode?: boolean}} [opts]
 * @returns {Promise<{ok: true, bytes: Buffer, mime?: string, format?: string, modality: "image"|"audio"}|{ok: false, code: string}>}
 */
export async function prepareForEndpoint(bytes, { ffmpeg, maxEdge, forceTranscode = false } = {}) {
  const type = sniffType(bytes);
  if (!type || type.kind === "video") return { ok: false, code: "unsupported-format" };
  const buf = Buffer.from(bytes);
  if (type.kind === "audio") {
    const direct = ["wav", "mp3", "flac"].includes(type.format) && !forceTranscode;
    if (direct) return { ok: true, bytes: buf, format: type.format, modality: "audio" };
    if (!ffmpeg) return { ok: false, code: "no-decoder" };
    return { ok: true, bytes: await ffmpeg(["-f", type.format === "ogg" ? "ogg" : type.format, "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"], buf), format: "wav", modality: "audio" };
  }
  const direct = ["image/jpeg", "image/png"].includes(type.mime) && !forceTranscode && !maxEdge;
  if (direct) return { ok: true, bytes: buf, mime: type.mime, modality: "image" };
  if (!ffmpeg) return ["image/jpeg", "image/png"].includes(type.mime) ? { ok: true, bytes: buf, mime: type.mime, modality: "image" } : { ok: false, code: "no-decoder" };
  const filters = maxEdge ? ["-vf", `scale='if(gt(iw,ih),min(${maxEdge},iw),-2)':'if(gt(iw,ih),-2,min(${maxEdge},ih))'`] : [];
  return { ok: true, bytes: await ffmpeg(["-i", "pipe:0", ...filters, "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "pipe:1"], buf), mime: "image/jpeg", modality: "image" };
}

/**
 * Telegram-Sprachnachricht nachstellen: Audio nach OGG/Opus 48 kHz mono (nur mit ffmpeg).
 * @param {Buffer} bytes
 * @param {(args: string[], input: Buffer) => Promise<Buffer>} ffmpeg
 * @returns {Promise<Buffer>}
 */
export function toTelegramVoice(bytes, ffmpeg) {
  return ffmpeg(["-i", "pipe:0", "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-f", "ogg", "pipe:1"], Buffer.from(bytes));
}
