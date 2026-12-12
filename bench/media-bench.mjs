#!/usr/bin/env node
/**
 * Messwerkzeug Medienraum (PLUR1BUS 7.27.0, Spec v2 Kapitel 13).
 *
 *   node media-bench.mjs validate                      Manifest pruefen (kein Netz)
 *   node media-bench.mjs fetch --yes-download          Sammlungen aufloesen, Dateien einmalig laden (nur Besitzer)
 *   node media-bench.mjs fetch --yes-download --only noise   nur das Rauschkorpus (noise/corpus.jsonl) bauen
 *   node media-bench.mjs run --media-endpoint URL [...]  Messlauf, Ergebnis nach results/media-<name>.json und .md
 *   node media-bench.mjs report results/media-<name>.json  Bericht neu schreiben
 *
 * Schalter von `run`:
 *   --name N               Name des Laufs (Vorgabe: Zeitstempel); Store unter db-media/<name>/ (Wegwerf)
 *   --media-endpoint URL   Pflicht; Medien gehen nur dorthin. --media-model, --media-api-key-env BENCH_*
 *   --chat-endpoint URL    optional (Transkript, Beschreibung), mit --chat-model, --chat-api-key-env BENCH_*
 *   --rerank-model M       Pflicht fuer text-impact/fused (Cohere, BENCH_COHERE_API_KEY)
 *   --cohere-cap TOKENS    Pflicht fuer text-impact/fused: Deckel der Cohere-Eingabetokens; Kostenbuch results/media-cohere-ledger.json,
 *                          Abbruch vor dem Ueberschreiten (Exit 3), Ergebnis bis dahin bleibt erhalten
 *   --reps N               Wiederholungen (Vorgabe 1); je Wiederholung media-<name>-r<k>.json, Mittel und Spanne in media-<name>.json
 *   --stages a,b           recall,text-impact,fused,wer,describe,video,latency (Vorgabe recall)
 *   --latency-samples N    Stichproben je Zeile der Stufe latency (Vorgabe 10)
 *   --latency-idle-ms LIST Leerlaufzeiten fuer "kalt" in ms, z. B. 5000,30000,120000 (Vorgabe 30000); "warm" folgt direkt auf einen Medienauftrag
 *   --variants telegram,downscale   ffmpeg-Pfade nachstellen (braucht --ffmpeg PFAD)
 *   --query-prefixes JSON  Liste von Anfrage-Praefixen, z. B. '["","task: search result | query: "]'
 *   --estimate             nur schaetzen (kein Netz, keine Schluessel): Einbettungs- und Cohere-Aufrufe je Stufe, Vergleich mit --cohere-cap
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
import { applyCuration, corpusItems, curationSummary, countNeedsCuration, downloadCorpus, loadManifest, manifestGaps, readItemFile, resolveBelow, resolveCollections } from "./lib/media-corpus.mjs";
import { createMediaStore } from "./lib/media-index.mjs";
import { EXIT_COHERE_CAP, LEDGER_FILE, MediaCohereLedger, withCohereLedger } from "./lib/media-ledger.mjs";
import { estimateRun, renderEstimate } from "./lib/media-estimate.mjs";
import { buildNoiseCorpus, noiseSettings, readNoiseCorpus } from "./lib/media-noise.mjs";
import { renderRepsReport, summarizeReps } from "./lib/media-reps.mjs";
import { ALL_STAGES, renderReport, runMeasurement } from "./lib/media-run.mjs";

const HERE = process.env.BENCH_HOME || dirname(fileURLToPath(import.meta.url));
const FLAGS_WITH_VALUE = new Set(["name", "media-endpoint", "media-model", "media-api-key-env", "chat-endpoint", "chat-model", "chat-api-key-env", "rerank-model", "stages", "variants", "query-prefixes", "relative-gate", "min-score", "max-slots", "rerank-docs", "doc-chars", "top-n", "limit", "cohere-cap", "reps", "latency-samples", "latency-idle-ms", "ffmpeg", "manifest", "data-dir", "db-dir", "results-dir", "only", "user-agent"]);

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
      if (key === "user-agent" && !/^[\x20-\x7e]{1,300}$/.test(flags[key])) throw new Error("--user-agent erwartet 1 bis 300 druckbare ASCII-Zeichen (keine Zeilenumbrueche oder Steuerzeichen)");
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
  const paid = stages.includes("text-impact") || stages.includes("fused");
  if (paid && typeof flags["rerank-model"] !== "string") throw new Error("--rerank-model ist fuer text-impact und fused Pflicht (ausdruecklich benennen).");
  if (paid) {
    const cap = num(flags["cohere-cap"], "cohere-cap");
    if (cap === undefined || !(cap > 0)) throw new Error("--cohere-cap <Tokens> ist fuer text-impact und fused Pflicht (Deckel fuer die bezahlten Cohere-Aufrufe, Eingabe-Tokens).");
    opts.cohereCap = Math.floor(cap);
  } else if (flags["cohere-cap"] !== undefined) opts.cohereCap = Math.floor(num(flags["cohere-cap"], "cohere-cap"));
  const reps = num(flags.reps, "reps");
  if (reps !== undefined && !(Number.isInteger(reps) && reps >= 1 && reps <= 50)) throw new Error("--reps erwartet eine ganze Zahl von 1 bis 50");
  opts.reps = reps ?? 1;
  const samples = num(flags["latency-samples"], "latency-samples");
  if (samples !== undefined) { if (!(Number.isInteger(samples) && samples >= 1 && samples <= 500)) throw new Error("--latency-samples erwartet eine ganze Zahl von 1 bis 500"); opts.latencySamples = samples; }
  if (typeof flags["latency-idle-ms"] === "string") {
    const gaps = flags["latency-idle-ms"].split(",").map((x) => Number(x.trim()));
    if (!gaps.length || !gaps.every((g) => Number.isFinite(g) && g >= 0 && g <= 3_600_000)) throw new Error("--latency-idle-ms erwartet eine Liste von Millisekunden (0 bis 3600000), z. B. 5000,30000,120000");
    opts.latencyIdleMs = gaps;
  }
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

/** resolved.json im Datenverzeichnis, falls vorhanden. */
function readResolved(dataDir) {
  const path = join(dataDir, "resolved.json");
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

async function loadBenchEnv() {
  const common = await import("./lib/common.mjs");
  common.loadEnv(join(common.BENCH, ".env.bench"), { optional: true });
}

async function openaiTextEmbed(fetchImpl = globalThis.fetch) {
  if (!process.env.BENCH_OPENAI_API_KEY) throw new Error("BENCH_OPENAI_API_KEY fehlt.");
  return async (texts) => {
    const out = [];
    for (let i = 0; i < texts.length; i += 64) {
      const res = await fetchImpl("https://api.openai.com/v1/embeddings", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${process.env.BENCH_OPENAI_API_KEY}` }, body: JSON.stringify({ model: "text-embedding-3-large", input: texts.slice(i, i + 64) }) });
      if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}`);
      out.push(...(await res.json()).data.map((d) => d.embedding));
    }
    return out;
  };
}

/** Texteinbettung mit Zwischenspeicher je Lauf: derselbe Text wird in den Wiederholungen nicht erneut bezahlt. */
function cachedTextEmbed(embed) {
  const seen = new Map();
  return async (texts) => {
    const missing = [...new Set(texts.filter((t) => !seen.has(t)))];
    if (missing.length) (await embed(missing)).forEach((v, i) => seen.set(missing[i], v));
    return texts.map((t) => seen.get(t));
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
    const resolved = readResolved(dataDir);
    for (const line of manifestGaps(m, resolved?.items ?? []).lines) log(line);
    if (m.curation) log(curationSummary(applyCuration(resolved?.items ?? [], m.curation)));
    if (m.noiseCorpus?.path && !existsSync(resolveBelow(dataDir, m.noiseCorpus.path))) log(`Luecke Rauschkorpus: ${m.noiseCorpus.path} fehlt im Datenverzeichnis (noch nicht gebaut: fetch --yes-download --only noise)`);
    if (resolved) {
      const c = countNeedsCuration(applyCuration(resolved.items, m.curation).items);
      log(`Gold-Pflege (aufgeloeste Eintraege): needs-curation ${c.total}, davon nicht deutsch ${c.language} ${JSON.stringify(c.byLanguage)}, ohne Beschreibung ${c.noDescription}, doppelte Anfrage ${c.duplicate}, unnatuerliche Beschreibung ${c.unnatural}; Sprache unklar (bleibt Gold, ungeprueft) ${c.unknownLanguage}`);
    } else log("Gold-Pflege: noch nichts aufgeloest (fetch --yes-download), needs-curation unbekannt");
    return 0;
  }
  if (command === "fetch") {
    const manifest = loadManifest(manifestPath);
    if (flags.only !== undefined && flags.only !== "noise") throw new Error("--only kennt nur noise (Rauschkorpus)");
    const onlyNoise = flags.only === "noise";
    const noiseCfg = noiseSettings(manifest);
    if (flags["yes-download"] !== true) {
      log("Trockenlauf: nichts geladen. Mit --yes-download laedt das Werkzeug die Quellen aus dem Manifest nach " + dataDir);
      if (noiseCfg) log(`  Rauschkorpus ${noiseCfg.path}: ${noiseCfg.count} Absaetze aus ${noiseCfg.dataset} ${noiseCfg.config} (Zeilen-Dienst von Hugging Face)${existsSync(resolveBelow(dataDir, noiseCfg.path)) ? ", Datei vorhanden" : ""}`);
      if (onlyNoise) return noiseCfg ? 0 : 1;
      for (const c of manifest.collections ?? []) log(`  Sammlung ${c.id}: ${c.count} x ${c.modality} (${c.license ?? "Lizenz je Datei"})`);
      for (const i of manifest.items ?? []) log(`  ${i.id}: ${i.source.url}`);
      for (const line of manifestGaps(manifest, readResolved(dataDir)?.items ?? []).lines) log(line);
      return 0;
    }
    const fetchImpl = io.fetch ?? globalThis.fetch;
    const uaOpt = typeof flags["user-agent"] === "string" ? { userAgent: flags["user-agent"] } : {};
    const buildNoise = async () => {
      if (!noiseCfg) { log("Rauschkorpus: Manifest nennt noiseCorpus.path nicht."); return onlyNoise ? 1 : 0; }
      try {
        const r = await buildNoiseCorpus({ manifest, dataDir, fetch: fetchImpl, ...uaOpt, pauseMs: io.noisePauseMs ?? io.pauseMs ?? 1000, log, ...(io.sleep ? { sleep: io.sleep } : {}) });
        log(r.skipped ? `Rauschkorpus: ${r.path} vorhanden, nichts geladen` : `Rauschkorpus: ${r.written} Absaetze nach ${r.path} (${r.requests} Anfragen, ${(r.bytes / 1024).toFixed(0)} KiB, ${(r.ms / 1000).toFixed(1)} s)`);
        return 0;
      } catch (error) { log(`Rauschkorpus: Fehler: ${redactError(error)}`); return 1; }
    };
    if (onlyNoise) return buildNoise();
    const { items: resolved, skipped } = await resolveCollections(manifest, { fetch: fetchImpl, ...uaOpt, pauseMs: io.pauseMs ?? 2000 });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(resolveBelow(dataDir, "resolved.json"), `${JSON.stringify({ items: resolved, skipped }, null, 2)}\n`);
    const res = await downloadCorpus([...(manifest.items ?? []), ...applyCuration(resolved, manifest.curation).items], { dataDir, fetch: fetchImpl, ...uaOpt, log, concurrency: 1, pauseMs: io.downloadPauseMs ?? io.pauseMs ?? 1500, ...(io.sleep ? { sleep: io.sleep } : {}) });
    log(`geladen ${res.downloaded}, vorhanden ${res.reused}, Fehler ${res.failed.length}; uebersprungen (Lizenz, Duplikat, dev-Satz; nach Sammlung): ${JSON.stringify(skipped)}`);
    if (res.stoppedEarly) log(`Abbruch: Wikimedia drosselt (HTTP 429); ${res.notAttempted} Datei(en) nicht versucht. fetch --yes-download spaeter erneut starten, geladene Dateien bleiben erhalten.`);
    for (const f of res.failed) log(`  Fehler ${f.id}: ${f.error}`);
    const cur = countNeedsCuration(applyCuration(resolved, manifest.curation).items);
    log(`Gold-Pflege: needs-curation ${cur.total}, davon nicht deutsch ${cur.language} ${JSON.stringify(cur.byLanguage)}, ohne Beschreibung ${cur.noDescription}, doppelte Anfrage ${cur.duplicate}, unnatuerliche Beschreibung ${cur.unnatural}; Sprache unklar (bleibt Gold, ungeprueft) ${cur.unknownLanguage}; diese Eintraege dienen nicht als Gold-Anfrage.`);
    for (const line of manifestGaps(manifest, resolved).lines) log(line);
    const noiseCode = await buildNoise();
    return res.failed.length || noiseCode ? 1 : 0;
  }
  if (command === "report") {
    const file = positional[0];
    if (!file) throw new Error("report braucht die Ergebnisdatei");
    const data = JSON.parse(readFileSync(file, "utf8"));
    log(renderReport(data.result, data.meta) + (data.reps ? `\n${renderRepsReport(data.reps)}` : ""));
    return 0;
  }
  if (command === "run") {
    const manifest = loadManifest(manifestPath);
    const opts = buildRunOptions(flags);
    const noise = readNoiseCorpus(dataDir, manifest);
    for (const w of noise?.warnings ?? []) log(`Warnung: ${w}`);
    if (flags.estimate === true) {
      const lockFile = join(dataDir, "lock.json");
      const lockData = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, "utf8")) : {};
      const ledgerFile = join(resultsDir, LEDGER_FILE);
      let ledger = null;
      try { ledger = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, "utf8")) : null; } catch (error) { log(`Hinweis: Kostenbuch nicht lesbar (${redactError(error)})`); }
      const items = corpusItems(manifest, dataDir).filter((i) => lockData[i.id]);
      for (const line of renderEstimate(estimateRun({ items, noiseTexts: noise?.texts ?? null, opts, rerankModel: flags["rerank-model"] ?? null, ledger }))) log(line);
      return 0;
    }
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
    // Schluessel und Texteinbettung zuerst pruefen: schlaegt das fehl, ist noch kein Kostenbuch gesperrt.
    const rerankRaw = needsRerank ? createCohereRerank({ model: flags["rerank-model"], fetch: io.fetch }).rerank : null;
    const textEmbed = needsRerank ? cachedTextEmbed(await openaiTextEmbed(io.fetch)) : null;
    log(noise ? `Rauschkorpus: ${noise.texts.length} Texte im Text-Store (${noise.path})` : "Rauschkorpus: keiner (ohne Rauschkorpus)");
    const ledger = needsRerank ? new MediaCohereLedger({ path: join(resultsDir, LEDGER_FILE), cap: opts.cohereCap, tag: name }).open() : null;
    const rerank = ledger ? withCohereLedger(rerankRaw, ledger) : null;
    try {
      const ffmpeg = typeof flags.ffmpeg === "string" ? makeFfmpegRunner(flags.ffmpeg) : null;
      const results = [];
      let capReached = false;
      for (let k = 1; k <= opts.reps; k++) {
        if (opts.reps > 1) log(`Wiederholung ${k} von ${opts.reps}`);
        const store = createMediaStore(opts.reps > 1 ? join(dbDir, `r${k}`) : dbDir);
        const one = await runMeasurement({ items, readBytes: (i) => readItemFile(dataDir, lock, i), media, chat, rerank, textEmbed, noiseTexts: noise?.texts ?? null, ffmpeg, store, sleep: io.sleep, log }, opts);
        results.push(one);
        if (opts.reps > 1) {
          mkdirSync(resultsDir, { recursive: true });
          writeFileSync(join(resultsDir, `media-${name}-r${k}.json`), `${JSON.stringify({ meta: { name, rep: k, reps: opts.reps }, result: one }, null, 2)}\n`);
          // je Frage eine Zeile (id, category, correct) fuer bench/report-reps.mjs: `node report-reps.mjs media-<name>-impact-plain media-<name>-impact-arm`
          for (const [arm, field] of [["plain", "plain"], ["arm", "withArm"]]) {
            if (one.impactRows) writeFileSync(join(resultsDir, `media-${name}-impact-${arm}-r${k}.jsonl`), one.impactRows.map((r) => JSON.stringify({ id: r.id, category: r.category, correct: r[field] })).join("\n") + "\n");
          }
        }
        if (one.cohereCapReached) { capReached = true; log(`Cohere-Deckel erreicht in Wiederholung ${k}; weitere Wiederholungen entfallen.`); break; }
      }
      const result = results[0];
      const meta = { name, rerankModel: flags["rerank-model"] ?? null, mediaModel: flags["media-model"] ?? null, options: opts, items: items.length, noiseTexts: noise?.texts.length ?? 0, cohereLedger: ledger ? ledger.summary() : null, cohereCapReached: capReached };
      const repsSummary = opts.reps > 1 ? summarizeReps(results) : null;
      mkdirSync(resultsDir, { recursive: true });
      writeFileSync(join(resultsDir, `media-${name}.json`), `${JSON.stringify({ meta, result, ...(repsSummary ? { reps: repsSummary } : {}) }, null, 2)}\n`);
      writeFileSync(join(resultsDir, `media-${name}.md`), renderReport(result, meta) + (repsSummary ? `\n${renderRepsReport(repsSummary)}` : ""));
      log(`Ergebnis: ${join(resultsDir, `media-${name}.json`)}`);
      return capReached ? EXIT_COHERE_CAP : 0;
    } finally {
      ledger?.close();
    }

  }
  log("Befehle: validate | fetch [--yes-download] | run --media-endpoint URL | report DATEI");
  return command ? 2 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(redactError(error)); process.exitCode = 1; });
}
