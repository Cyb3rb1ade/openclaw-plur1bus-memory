/**
 * Korpus des Medien-Messwerkzeugs (Spec v2 Kapitel 13.2): Manifest pruefen, Sammlungen aufloesen, einmalig laden.
 *
 * Das Manifest `bench/data/media/manifest.json` enthaelt nur Metadaten: Quelle, Lizenz, Gold-Zuordnung, optional sha256.
 * Dieses Modul laedt nichts von selbst. `resolveCollections` und `downloadCorpus` laufen erst, wenn der Besitzer
 * `media-bench.mjs fetch --yes-download` aufruft; das Netz kommt immer als injizierte `fetch`-Funktion herein.
 * Dateien landen unter `data/media/files/`, aufgeloeste Eintraege in `data/media/resolved.json`, geprueft in `data/media/lock.json`.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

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
    if (col?.kind === "commons-category" && !["title-word", "description"].includes(col.goldFrom)) problems.push(`${where}: goldFrom title-word oder description`);
  }
  return problems;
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

/** Wort aus einem Lingua-Libre-Dateititel `LL-Q188 (deu)-Sprecher-Wort.wav`. */
export function wordFromTitle(title) {
  const base = String(title ?? "").replace(/^File:/i, "").replace(/\.[a-z0-9]{2,4}$/i, "");
  const parts = base.split("-");
  return parts.length >= 4 ? parts.slice(3).join("-").trim() : "";
}

async function getJson(fetchImpl, url, headers) {
  const res = await fetchImpl(url, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status} von ${new URL(url).hostname}`);
  return res.json();
}

/**
 * Sammlungen zu Einzeleintraegen aufloesen (Netz, nur bei `fetch --yes-download`). FLEURS ueber den Zeilen-Dienst von
 * Hugging Face, Commons ueber die MediaWiki-API (Lizenz je Datei, nicht zugelassene Dateien fallen weg und werden gezaehlt).
 * Antwortformen sind nicht gegen die Live-Dienste geprueft; abweichende Formen fuehren zu einem klaren Fehler, nie zu Raten.
 * @param {object} manifest
 * @param {{fetch: typeof fetch, userAgent?: string}} deps
 * @returns {Promise<{items: object[], skipped: Record<string, number>}>}
 */
export async function resolveCollections(manifest, { fetch: fetchImpl, userAgent = "plur1bus-media-bench/1.0 (open-source benchmark)" }) {
  const headers = { "user-agent": userAgent };
  const items = [];
  const skipped = {};
  for (const col of manifest.collections ?? []) {
    skipped[col.id] = 0;
    if (col.kind === "fleurs") {
      let offset = col.offset ?? 0;
      let left = col.count;
      while (left > 0) {
        const length = Math.min(100, left);
        const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(col.dataset)}&config=${col.config}&split=${col.split ?? "test"}&offset=${offset}&length=${length}`;
        const page = await getJson(fetchImpl, url, headers);
        if (!Array.isArray(page?.rows)) throw new Error("FLEURS-Antwort ohne rows: Form des Dienstes hat sich geaendert.");
        for (const { row } of page.rows) {
          const src = row?.audio?.[0]?.src;
          if (typeof src !== "string" || typeof row?.transcription !== "string") throw new Error("FLEURS-Zeile ohne audio.src oder transcription.");
          items.push({
            id: `${col.id}-${row.id}`, modality: "audio", group: col.group ?? "fleurs", license: col.license, author: col.attribution ?? "Google FLEURS",
            source: { kind: "url", url: src, collection: col.id }, sha256: null,
            gold: { transcript: row.transcription, rawTranscript: row.raw_transcription ?? null },
          });
        }
        if (page.rows.length === 0) break;
        offset += page.rows.length;
        left -= page.rows.length;
      }
    } else {
      const members = [];
      let cont = "";
      while (members.length < col.count) {
        const url = `https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=categorymembers&gcmtitle=${encodeURIComponent(col.category)}&gcmtype=file&gcmlimit=50&prop=imageinfo&iiprop=url|mime|extmetadata${cont}`;
        const page = await getJson(fetchImpl, url, headers);
        const pages = page?.query?.pages;
        if (!pages) break;
        members.push(...Object.values(pages));
        if (!page.continue?.gcmcontinue) break;
        cont = `&gcmcontinue=${encodeURIComponent(page.continue.gcmcontinue)}`;
      }
      for (const file of members.slice(0, col.count * 3)) {
        if (items.filter((i) => i.source.collection === col.id).length >= col.count) break;
        const info = file?.imageinfo?.[0];
        const meta = info?.extmetadata ?? {};
        const license = meta.LicenseShortName?.value ?? "";
        if (!info?.url || !licenseAllowed(license)) { skipped[col.id]++; continue; }
        const description = stripHtml(meta.ImageDescription?.value);
        const word = col.goldFrom === "title-word" ? wordFromTitle(file.title) : "";
        const queries = col.goldFrom === "title-word" ? (word ? [word] : []) : (description ? [description.slice(0, 200)] : []);
        const id = `${col.id}-${String(file.pageid)}`;
        items.push({
          id, modality: col.modality, group: col.group ?? "general", license: normalizeLicense(license),
          author: stripHtml(meta.Artist?.value) || null, source: { kind: "url", url: info.url, pageUrl: `https://commons.wikimedia.org/wiki/${encodeURIComponent(file.title)}`, collection: col.id },
          sha256: null, ...(queries.length ? { gold: { queries, ...(description ? { description } : {}), ...(col.properNames ? { properNames: col.properNames } : {}) } } : { distractor: true, goldState: "needs-curation" }),
        });
      }
    }
  }
  return { items, skipped };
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
export async function downloadCorpus(items, { dataDir, fetch: fetchImpl, concurrency = 3, maxBytes = 64 * 1024 * 1024, userAgent = "plur1bus-media-bench/1.0 (open-source benchmark)", log = () => {} }) {
  const lockPath = join(dataDir, "lock.json");
  const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : {};
  const out = { downloaded: 0, reused: 0, failed: [], lock };
  let next = 0;
  async function one(item) {
    const known = lock[item.id];
    if (known && existsSync(resolveBelow(dataDir, known.file)) && (!item.sha256 || item.sha256 === known.sha256)) { out.reused++; return; }
    const res = await fetchImpl(item.source.url, { headers: { "user-agent": userAgent } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length === 0 || bytes.length > maxBytes) throw new Error(`Groesse ${bytes.length} ausserhalb 1..${maxBytes}`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (item.sha256 && item.sha256 !== sha256) throw new Error("sha256 weicht vom Manifest ab");
    const file = join("files", `${item.id}.${extensionFor(res.headers?.get?.("content-type")?.split(";")[0], item.source.url)}`);
    atomicWrite(resolveBelow(dataDir, file), bytes);
    lock[item.id] = { sha256, bytes: bytes.length, file };
    out.downloaded++;
    log(`geladen ${item.id}`);
  }
  async function worker() {
    while (next < items.length) {
      const item = items[next++];
      try {
        await one(item);
      } catch (error) {
        out.failed.push({ id: item.id, error: String(error?.message ?? error).slice(0, 200) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, worker));
  atomicWrite(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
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
