#!/usr/bin/env node
/**
 * Messwerkzeug Medienraum (PLUR1BUS 7.27.0, Spec v2 Kapitel 13).
 *
 *   node media-bench.mjs validate                      Manifest pruefen (kein Netz)
 *   node media-bench.mjs fetch --yes-download          Sammlungen aufloesen, Dateien einmalig laden (nur Besitzer)
 *   node media-bench.mjs run --media-endpoint URL [...]  Messlauf, Ergebnis nach results/media-<name>.json und .md
 *   node media-bench.mjs report results/media-<name>.json  Bericht neu schreiben
 *
 * Schalter von `run`:
 *   --name N               Name des Laufs (Vorgabe: Zeitstempel); Store unter db-media/<name>/ (Wegwerf)
 *   --media-endpoint URL   Pflicht; Medien gehen nur dorthin. --media-model, --media-api-key-env BENCH_*
 *   --chat-endpoint URL    optional (Transkript, Beschreibung), mit --chat-model, --chat-api-key-env BENCH_*
 *   --rerank-model M       Pflicht fuer text-impact/fused (Cohere, BENCH_COHERE_API_KEY)
 *   --stages a,b           recall,text-impact,fused,wer,describe,video (Vorgabe recall)
 *   --variants telegram,downscale   ffmpeg-Pfade nachstellen (braucht --ffmpeg PFAD)
 *   --query-prefixes JSON  Liste von Anfrage-Praefixen, z. B. '["","task: search result | query: "]'
 *   --relative-gate X --min-score X --max-slots N --rerank-docs N --doc-chars N --top-n N --limit N
 *
 * Nur BENCH_*-Schluessel aus .env.bench, nie Gateway-Schluessel, nie ein Produktivagent, kein Store ausser db-media/.
 * Nichts wird ohne ausdrueckliche Befehle geladen oder gesendet; `fetch` verlangt --yes-download.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createChatMediaClient, createCohereRerank, createMediaClient, redactError } from "./lib/media-endpoint.mjs";
import { corpusItems, downloadCorpus, loadManifest, readItemFile, resolveBelow, resolveCollections } from "./lib/media-corpus.mjs";
import { createMediaStore } from "./lib/media-index.mjs";
import { ALL_STAGES, renderReport, runMeasurement } from "./lib/media-run.mjs";

const HERE = process.env.BENCH_HOME || dirname(fileURLToPath(import.meta.url));
const FLAGS_WITH_VALUE = new Set(["name", "media-endpoint", "media-model", "media-api-key-env", "chat-endpoint", "chat-model", "chat-api-key-env", "rerank-model", "stages", "variants", "query-prefixes", "relative-gate", "min-score", "max-slots", "rerank-docs", "doc-chars", "top-n", "limit", "ffmpeg", "manifest", "data-dir", "db-dir", "results-dir"]);

/**
 * Kommandozeile lesen.
 * @param {string[]} argv ohne node und Skript
 * @returns {{command: string|null, positional: string[], flags: Record<string, string|true>}}
 */
export function parseMediaArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { positional.push(a); continue; }
    const key = a.slice(2);
    if (FLAGS_WITH_VALUE.has(key)) {
      if (i + 1 >= argv.length) throw new Error(`--${key} braucht einen Wert`);
      flags[key] = argv[++i];
    } else flags[key] = true;
  }
  return { command: positional.shift() ?? null, positional, flags };
}

const num = (v, name) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${name} ist keine Zahl`);
  return n;
};

/**
 * Messoptionen aus den Schaltern (ohne Netz).
 * @param {Record<string, string|true>} flags
 * @returns {object} Optionen fuer runMeasurement
 */
export function buildRunOptions(flags) {
  const stages = typeof flags.stages === "string" ? flags.stages.split(",").map((s) => s.trim()).filter(Boolean) : ["recall"];
  for (const s of stages) if (!ALL_STAGES.includes(s)) throw new Error(`Stufe ${s} unbekannt (${ALL_STAGES.join(", ")})`);
  const prefixes = typeof flags["query-prefixes"] === "string" ? JSON.parse(flags["query-prefixes"]) : [""];
  if (!Array.isArray(prefixes) || !prefixes.length || !prefixes.every((p) => typeof p === "string")) throw new Error("--query-prefixes erwartet eine JSON-Liste von Texten");
  const opts = { stages, queryPrefixes: prefixes, variants: typeof flags.variants === "string" ? flags.variants.split(",").filter(Boolean) : [] };
  for (const [flag, key] of [["relative-gate", "relativeGate"], ["min-score", "minScore"], ["max-slots", "maxSlots"], ["rerank-docs", "rerankDocs"], ["doc-chars", "docChars"], ["top-n", "topN"], ["limit", "impactQueries"]]) {
    const n = num(flags[flag], flag);
    if (n !== undefined) opts[key] = n;
  }
  if (opts.variants.some((v) => !["telegram", "downscale"].includes(v))) throw new Error("--variants kennt telegram und downscale");
  if ((stages.includes("text-impact") || stages.includes("fused")) && typeof flags["rerank-model"] !== "string") throw new Error("--rerank-model ist fuer text-impact und fused Pflicht (ausdruecklich benennen).");
  return opts;
}

/** Wegwerf-Verzeichnis pruefen: nie unter dem Zustandsverzeichnis des Gateways. */
export function assertNotGatewayDir(path) {
  const target = resolve(path);
  const roots = [join(homedir(), ".openclaw"), process.env.OPENCLAW_HOME, process.env.OPENCLAW_STATE_DIR].filter(Boolean).map((p) => resolve(p));
  const hit = roots.find((r) => target === r || target.startsWith(r + sep));
  if (hit) throw new Error(`${path} liegt im Zustandsverzeichnis des Gateways (${hit}); das Messwerkzeug schreibt dort nie.`);
  return target;
}

/** ffmpeg als Funktion Bytes rein, Bytes raus (nur auf dem Bench-Korpus, Pfad ausdruecklich uebergeben). */
export function makeFfmpegRunner(binary) {
  return (args, input) => new Promise((resolvePromise, reject) => {
    const child = spawn(binary, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    let err = "";
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => { if (err.length < 400) err += c; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise(Buffer.concat(out)) : reject(new Error(`ffmpeg Exit ${code}: ${redactError(err)}`))));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function loadBenchEnv() {
  const common = await import("./lib/common.mjs");
  common.loadEnv(join(common.BENCH, ".env.bench"), { optional: true });
}

async function openaiTextEmbed() {
  if (!process.env.BENCH_OPENAI_API_KEY) throw new Error("BENCH_OPENAI_API_KEY fehlt.");
  return async (texts) => {
    const out = [];
    for (let i = 0; i < texts.length; i += 64) {
      const res = await fetch("https://api.openai.com/v1/embeddings", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${process.env.BENCH_OPENAI_API_KEY}` }, body: JSON.stringify({ model: "text-embedding-3-large", input: texts.slice(i, i + 64) }) });
      if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
      out.push(...(await res.json()).data.map((d) => d.embedding));
    }
    return out;
  };
}

/**
 * Programmeinstieg.
 * @param {string[]} argv
 * @param {{log?: (line: string) => void, fetch?: typeof fetch}} [io]
 * @returns {Promise<number>} Exit-Code
 */
export async function main(argv, io = {}) {
  const log = io.log ?? ((l) => console.log(l));
  const { command, positional, flags } = parseMediaArgs(argv);
  const manifestPath = typeof flags.manifest === "string" ? flags.manifest : join(HERE, "data/media/manifest.json");
  const dataDir = assertNotGatewayDir(typeof flags["data-dir"] === "string" ? flags["data-dir"] : join(HERE, "data/media"));
  const resultsDir = assertNotGatewayDir(typeof flags["results-dir"] === "string" ? flags["results-dir"] : join(HERE, "results"));
  if (command === "validate") {
    const m = loadManifest(manifestPath);
    log(`Manifest gueltig: ${m.items?.length ?? 0} Eintraege, ${m.collections?.length ?? 0} Sammlungen.`);
    return 0;
  }
  if (command === "fetch") {
    const manifest = loadManifest(manifestPath);
    if (flags["yes-download"] !== true) {
      log("Trockenlauf: nichts geladen. Mit --yes-download laedt das Werkzeug die Quellen aus dem Manifest nach " + dataDir);
      for (const c of manifest.collections ?? []) log(`  Sammlung ${c.id}: ${c.count} x ${c.modality} (${c.license ?? "Lizenz je Datei"})`);
      for (const i of manifest.items ?? []) log(`  ${i.id}: ${i.source.url}`);
      return 0;
    }
    const fetchImpl = io.fetch ?? globalThis.fetch;
    const { items: resolved, skipped } = await resolveCollections(manifest, { fetch: fetchImpl });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(resolveBelow(dataDir, "resolved.json"), `${JSON.stringify({ items: resolved, skipped }, null, 2)}\n`);
    const res = await downloadCorpus([...(manifest.items ?? []), ...resolved], { dataDir, fetch: fetchImpl, log });
    log(`geladen ${res.downloaded}, vorhanden ${res.reused}, Fehler ${res.failed.length}; uebersprungene Dateien (Lizenz): ${JSON.stringify(skipped)}`);
    for (const f of res.failed) log(`  Fehler ${f.id}: ${f.error}`);
    return res.failed.length ? 1 : 0;
  }
  if (command === "report") {
    const file = positional[0];
    if (!file) throw new Error("report braucht die Ergebnisdatei");
    const data = JSON.parse(readFileSync(file, "utf8"));
    log(renderReport(data.result, data.meta));
    return 0;
  }
  if (command === "run") {
    const manifest = loadManifest(manifestPath);
    const opts = buildRunOptions(flags);
    await loadBenchEnv().catch((e) => log(`Hinweis: .env.bench nicht geladen (${redactError(e)})`));
    const name = typeof flags.name === "string" && /^[A-Za-z0-9._-]{1,60}$/.test(flags.name) ? flags.name : `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const dbDir = assertNotGatewayDir(typeof flags["db-dir"] === "string" ? flags["db-dir"] : join(HERE, "db-media", name));
    const lockPath = join(dataDir, "lock.json");
    const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, "utf8")) : {};
    const items = corpusItems(manifest, dataDir).filter((i) => lock[i.id]);
    if (!items.length) throw new Error("Kein Medium geladen: erst `fetch --yes-download` (Besitzer).");
    const media = createMediaClient({ endpoint: flags["media-endpoint"], model: flags["media-model"], apiKeyEnv: flags["media-api-key-env"], fetch: io.fetch });
    const chat = typeof flags["chat-endpoint"] === "string" ? createChatMediaClient({ endpoint: flags["chat-endpoint"], model: flags["chat-model"], apiKeyEnv: flags["chat-api-key-env"], fetch: io.fetch }) : null;
    const needsRerank = opts.stages.includes("text-impact") || opts.stages.includes("fused");
    const rerank = needsRerank ? createCohereRerank({ model: flags["rerank-model"], fetch: io.fetch }).rerank : null;
    const textEmbed = needsRerank ? await openaiTextEmbed() : null;
    const ffmpeg = typeof flags.ffmpeg === "string" ? makeFfmpegRunner(flags.ffmpeg) : null;
    const result = await runMeasurement({ items, readBytes: (i) => readItemFile(dataDir, lock, i), media, chat, rerank, textEmbed, ffmpeg, store: createMediaStore(dbDir), log }, opts);
    const meta = { name, rerankModel: flags["rerank-model"] ?? null, mediaModel: flags["media-model"] ?? null, options: opts, items: items.length };
    mkdirSync(resultsDir, { recursive: true });
    writeFileSync(join(resultsDir, `media-${name}.json`), `${JSON.stringify({ meta, result }, null, 2)}\n`);
    writeFileSync(join(resultsDir, `media-${name}.md`), renderReport(result, meta));
    log(`Ergebnis: ${join(resultsDir, `media-${name}.json`)}`);
    return 0;
  }
  log("Befehle: validate | fetch [--yes-download] | run --media-endpoint URL | report DATEI");
  return command ? 2 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(redactError(error)); process.exitCode = 1; });
}
