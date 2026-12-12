/**
 * Rauschkorpus fuer den Text-Recall im Medien-Messwerkzeug (Spec v2 13.3 Nr. 2).
 *
 * Zweck: Der Text-Store der Stufe text-impact soll wie ein echtes Gedaechtnis viele fremde deutsche Texte enthalten, damit der
 * Text-Recall nicht trivial 100 % ist und ein Einfluss des Medienarms sichtbar werden kann. Quelle ist die deutsche Wikipedia
 * ueber den Zeilen-Dienst von Hugging Face (Datensatz wikimedia/wikipedia, Konfiguration 20231101.de); keine Wikimedia-Server.
 * Die Datensatzkarte nennt CC-BY-SA-3.0 und GFDL; das steht in jeder Zeile.
 *
 * Aufbau: Absaetze von 200 bis 800 Zeichen aus dem Artikeltext, hoechstens zwei je Artikel, deterministisch ueber einen festen Seed
 * (geschichtete, gemischte Offsets), sequentiell mit Pause, 429 mit Wartezeit. Die Datei entsteht atomar.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { resolveBelow } from "./media-corpus.mjs";

export const NOISE_LICENSE = "CC-BY-SA-3.0 OR GFDL";
export const NOISE_DEFAULTS = Object.freeze({ count: 3000, seed: 727, perArticle: 2, rowsPerRequest: 10, dataset: "wikimedia/wikipedia", config: "20231101.de", split: "train" });
const HOST = "datasets-server.huggingface.co";
const DEFAULT_USER_AGENT = "plur1bus-media-bench-bot/1.0 (https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory; benchmark corpus download)";
const MAX_BODY = 32 * 1024 * 1024;

/**
 * Einstellungen aus dem Manifest (`noiseCorpus`) mit Vorgaben.
 * @param {object} manifest
 * @returns {{path: string, count: number, seed: number, perArticle: number, rowsPerRequest: number, dataset: string, config: string, split: string}|null}
 */
export function noiseSettings(manifest) {
  const nc = manifest?.noiseCorpus;
  if (!nc?.path) return null;
  return { ...NOISE_DEFAULTS, ...Object.fromEntries(["count", "seed", "perArticle", "rowsPerRequest", "dataset", "config", "split"].filter((k) => nc[k] !== undefined).map((k) => [k, nc[k]])), path: nc.path };
}

const hash32 = (text) => createHash("sha256").update(text).digest().readUInt32BE(0);

/** Kleiner deterministischer Zufallsgenerator (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Brauchbare Absaetze eines Artikeltexts: Fliesstext von 200 bis 800 Zeichen in einer Zeile, der mit Satzzeichen endet;
 * keine Listen, Tabellenreste, Ueberschriften oder zahlenlastigen Zeilen.
 * @param {string} text
 * @returns {string[]}
 */
export function extractParagraphs(text) {
  const out = [];
  for (const raw of String(text ?? "").split(/\n{2,}/)) {
    const p = raw.trim();
    if (p.length < 200 || p.length > 800 || p.includes("\n")) continue;
    if (/^[*#:;|{!•–-]/.test(p) || /[|{}]|==|<\/?[a-z]/i.test(p)) continue;
    if (!/[.!?"“”»)]$/.test(p)) continue;
    const letters = (p.match(/\p{L}/gu) ?? []).length;
    const digits = (p.match(/\d/g) ?? []).length;
    if (letters / p.length < 0.7 || digits / p.length > 0.1) continue;
    if (p.split(/\s+/).length < 25) continue;
    out.push(p);
  }
  return out;
}

/**
 * Ein bis zwei Absaetze eines Artikels, deterministisch nach Seed und Artikel-Id.
 * @param {{id: string|number, text: string}} article
 * @param {{seed?: number, perArticle?: number}} [opts]
 * @returns {Array<{index: number, text: string}>}
 */
export function pickParagraphs(article, { seed = NOISE_DEFAULTS.seed, perArticle = NOISE_DEFAULTS.perArticle } = {}) {
  const cands = extractParagraphs(article?.text);
  const n = cands.length;
  if (!n) return [];
  const h = hash32(`${seed}:${article.id}`);
  const first = h % n;
  const picks = [first];
  if (perArticle >= 2 && n >= 4 && (h >>> 8) % 3 === 0) picks.push((first + 2 + ((h >>> 16) % (n - 3))) % n);
  return picks.map((index) => ({ index, text: cands[index] }));
}

async function getJson(fetchImpl, url, { sleep, pauseMs, userAgent = DEFAULT_USER_AGENT, retries = 5, maxWaitSeconds = 300 }) {
  if (new URL(url).hostname !== HOST) throw new Error(`Host ${new URL(url).hostname} nicht zugelassen`);
  for (let attempt = 0; ; attempt++) {
    if (pauseMs > 0) await sleep(pauseMs);
    let res;
    try {
      res = await fetchImpl(url, { headers: { "user-agent": userAgent }, redirect: "manual" });
    } catch (error) {
      // Netzwerkfehler (z. B. "fetch failed"): mit Wartezeit wiederholen
      if (attempt < retries) { await sleep(Math.min(maxWaitSeconds * 1000, 5000 * 2 ** attempt)); continue; }
      throw error;
    }
    if (res.status >= 300 && res.status < 400) {
      const target = res.headers?.get?.("location");
      let host = "unbekannt";
      try { host = new URL(target, url).hostname; } catch { /* Ziel nicht lesbar */ }
      throw new Error(`Weiterleitung auf ${host} nicht zugelassen (nur ${HOST})`);
    }
    if ([429, 503].includes(res.status) && attempt < retries) {
      const retryAfter = Number(res.headers?.get?.("retry-after") ?? 0);
      if (retryAfter > maxWaitSeconds) throw new Error(`HTTP ${res.status} (Retry-After ${retryAfter} s)`);
      await discard(res);
      await sleep(Math.min(maxWaitSeconds * 1000, Math.max(5000 * 2 ** attempt, 1000 * retryAfter)));
      continue;
    }
    if ([500, 502, 504].includes(res.status) && attempt < retries) {
      await discard(res);
      await sleep(Math.min(maxWaitSeconds * 1000, 5000 * 2 ** attempt));
      continue;
    }
    if (!res.ok) throw new Error(`Zeilen-Dienst lehnt die Anfrage ab (HTTP ${res.status} von ${HOST})`);
    let body;
    try {
      body = await res.text();
      if (body.length > MAX_BODY) throw new Error("Antwort des Zeilen-Dienstes zu gross");
      return JSON.parse(body);
    } catch (error) {
      // abgebrochener Rumpf oder abgeschnittenes JSON: wie ein transienter Fehler behandeln (zu grosse Antwort nicht)
      if (attempt < retries && !/zu gross/.test(error?.message ?? "")) { await sleep(Math.min(maxWaitSeconds * 1000, 5000 * 2 ** attempt)); continue; }
      throw error;
    }
  }
}

/** Verworfene Antwort abbrechen (best effort). */
async function discard(res) {
  try { await res?.body?.cancel?.(); } catch { /* Abbruch ist best effort */ }
}

/**
 * Rauschkorpus bauen (Netz, nur bei `fetch --yes-download`). Eine vorhandene Datei bleibt unveraendert.
 * @param {{manifest: object, dataDir: string, fetch: typeof fetch, userAgent?: string, sleep?: (ms: number) => Promise<void>, pauseMs?: number, log?: (line: string) => void}} deps
 * @returns {Promise<{skipped?: boolean, written?: number, requests?: number, rows?: number, bytes?: number, ms?: number, path: string}>}
 */
export async function buildNoiseCorpus({ manifest, dataDir, fetch: fetchImpl, userAgent = DEFAULT_USER_AGENT, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pauseMs = 1000, log = () => {} }) {
  const s = noiseSettings(manifest);
  if (!s) throw new Error("Manifest nennt kein noiseCorpus.path");
  const path = resolveBelow(dataDir, s.path);
  if (existsSync(path)) return { skipped: true, path };
  const t0 = Date.now();
  const base = `https://${HOST}`;
  const q = `dataset=${encodeURIComponent(s.dataset)}&config=${encodeURIComponent(s.config)}&split=${encodeURIComponent(s.split)}`;
  const size = await getJson(fetchImpl, `${base}/size?${q}`, { sleep, pauseMs: 0, userAgent });
  const numRows = Number(size?.size?.config?.num_rows ?? size?.size?.splits?.find?.((x) => x.split === s.split)?.num_rows);
  if (!Number.isInteger(numRows) || numRows < 1) throw new Error("Zeilen-Dienst nennt keine Zeilenzahl");
  const length = Math.min(s.rowsPerRequest, numRows);
  const strata = Math.max(4, Math.ceil(s.count / length) * 4);
  const span = Math.max(0, numRows - length);
  const rand = rng(s.seed);
  const offsets = Array.from({ length: strata }, (_, i) => Math.min(span, Math.floor((i * (span + 1)) / strata + rand() * ((span + 1) / strata))));
  for (let i = offsets.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [offsets[i], offsets[j]] = [offsets[j], offsets[i]]; }
  const lines = [];
  const seen = new Set();
  let requests = 0;
  let rows = 0;
  for (const offset of offsets) {
    if (lines.length >= s.count) break;
    const body = await getJson(fetchImpl, `${base}/rows?${q}&offset=${offset}&length=${length}`, { sleep, pauseMs, userAgent });
    requests++;
    for (const r of body?.rows ?? []) {
      const art = r?.row;
      if (!art || typeof art.text !== "string" || seen.has(String(art.id))) continue;
      seen.add(String(art.id));
      rows++;
      for (const p of pickParagraphs(art, s)) {
        lines.push({ id: `noise-de-${art.id}-${p.index}`, text: p.text, lang: "de", source: { dataset: s.dataset, config: s.config, title: String(art.title ?? ""), url: String(art.url ?? "") }, license: NOISE_LICENSE });
      }
    }
    if (requests % 25 === 0) log(`Rauschkorpus: ${Math.min(lines.length, s.count)} von ${s.count} Absaetzen, ${requests} Anfragen`);
  }
  if (lines.length < s.count) throw new Error(`Rauschkorpus: nur ${lines.length} von ${s.count} brauchbaren Absaetzen nach ${requests} Anfragen; nichts geschrieben`);
  const text = lines.slice(0, s.count).map((l) => JSON.stringify(l)).join("\n") + "\n";
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
  return { written: s.count, requests, rows, bytes: Buffer.byteLength(text), ms: Date.now() - t0, path };
}

/**
 * Rauschkorpus lesen; fehlt die Datei oder nennt das Manifest keinen Pfad, ist das Ergebnis `null` (Messlauf dann ohne Rauschkorpus).
 * @param {string} dataDir
 * @param {object} manifest
 * Eine kaputte oder doppelte Zeile bricht hart ab (sonst entstuenden Laeufe mit unterschiedlicher Rauschmenge unter gleichem Namen);
 * weicht die Zeilenzahl von `noiseCorpus.count` ab, steht eine Warnung in `warnings`.
 * @returns {{path: string, texts: Array<{id: string, text: string}>, warnings: string[]}|null}
 */
export function readNoiseCorpus(dataDir, manifest) {
  const s = noiseSettings(manifest);
  if (!s) return null;
  const path = resolveBelow(dataDir, s.path);
  if (!existsSync(path)) return null;
  const texts = [];
  const ids = new Set();
  readFileSync(path, "utf8").split("\n").forEach((line, i) => {
    if (!line.trim()) return;
    let row;
    try { row = JSON.parse(line); } catch { throw new Error(`Rauschkorpus Zeile ${i + 1}: kein JSON`); }
    if (typeof row?.id !== "string" || typeof row?.text !== "string" || row.text.length < 50 || row.text.length > 4000) throw new Error(`Rauschkorpus Zeile ${i + 1}: id oder text ungueltig`);
    if (ids.has(row.id)) throw new Error(`Rauschkorpus Zeile ${i + 1}: doppelte id`);
    ids.add(row.id);
    texts.push({ id: row.id, text: row.text });
  });
  const warnings = [];
  if (texts.length !== s.count) warnings.push(`Rauschkorpus hat ${texts.length} Zeilen, das Manifest nennt noiseCorpus.count ${s.count}: Messungen sind mit anderer Rauschmenge nicht vergleichbar`);
  return { path, texts, warnings };
}
