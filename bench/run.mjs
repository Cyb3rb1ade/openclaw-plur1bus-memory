/**
 * Lauf: Recall über die echte PLUR1BUS-Pipeline → Antwortmodell → LLM-Judge.
 *
 * Usage: node run.mjs locomo|lme [--limit N] [--no-rerank] [--tag NAME]
 *          [--db DIR] [--top-n N] [--candidate-top-k K] [--category locomo-catX[,locomo-catY...]]
 *          [--render full|prod|prod2 (Komma-Liste)] [--prod2-release PFAD] [--repeat N] [--keep-date-prefix]
 *          [--every K] [--ids ID,ID,...] [--concurrency <=4] [--prod-config PFAD] [--save-blocks] [--overwrite]
 *          [--rerank-model NAME] [--recall-only] [--no-recall-cache | --recall-cache-only] [--recall-cache-dir PFAD]
 *          [--auto-policy off|base|full] [--cohere-billing] [--temporal-mode intent|legacy|off]
 *          [--lexical-arm on|shadow|off] [--lexical-top-k N] [--lexical-slots N] [--lexical-timeout-ms N]
 *          [--lexical-fusion slots|rrf] [--lexical-max-terms N] [--lexical-min-arm-score F]
 *          [--adaptive-width off|shadow|on] [--adaptive-min-anchor-score F] [--adaptive-max-memories N] [--adaptive-max-chars N]
 *          [--scope-arm on|off] [--scope-arm-max-candidates N]
 *          [--neighbor-expansion 0|1|2] [--neighbor-max-anchors N] [--neighbor-max-added N]
 *          [--scope-disambiguation on|off] [--chronological-render]
 *          [--supersession off|shadow|on] [--supersession-dir PFAD] [--supersession-timeout-ms N]
 *          [--supersession-max-inserted N] [--supersession-predecessor-mode auto|always|off]
 *          [--provider P] [--judge-provider P] [--answer-model M] [--judge-model M]
 *
 * Schluessel: nur eigene des Messstands (BENCH_OPENAI_API_KEY,
 * BENCH_COHERE_API_KEY, BENCH_DEEPSEEK_API_KEY) aus der Umgebung oder
 * BENCH/.env.bench. loadEnv lehnt jede Datei im Zustandsverzeichnis des
 * Gateways ab (~/.openclaw, $OPENCLAW_HOME, $OPENCLAW_STATE_DIR).
 *
 * Seit 7.24.0 (Harness-Sync):
 *  --lexical-arm on|shadow|off      recall.lexicalArm (BM25-Volltext-Arm, ab 7.21.9).
 *  --adaptive-width off|shadow|on   recall.adaptiveWidth (ab 7.23.0) plus
 *                                   --adaptive-min-anchor-score (ab 7.24.0).
 *  --scope-arm on|off               recall.scopeArm (deterministischer Scope-Zweitarm, ab 7.24.0).
 *  --neighbor-expansion 0|1|2       recall.neighborExpansion (Post-Rerank Session-Nachbarn, ab 7.24.0).
 *  --scope-disambiguation on|off    recall.scopeDisambiguation (ab 7.23.0, Plugin-Default on).
 *  --chronological-render           chronologicalGrouping + relativeFreshness im prod/prod2-Renderer (ab 7.24.0).
 *  --supersession off|shadow|on     applyAuthoritativeSupersession nach dem Merge, wenn ein Sidecar vorliegt (fail-open).
 *  renderProd                       nutzt selectQueryMatchedExcerpt (ab 7.23.0) und UTF-16-sicheres Schneiden fuer Raenge 4+.
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** file:// URL of a module below a plugin checkout (bare Windows paths are no valid ESM specifiers). */
function releaseModuleUrl(release, relPath) {
  return pathToFileURL(join(release, relPath)).href;
}

const DEFAULT_DISPLAY_CHARS_FALLBACK = 400;
const DATE_PREFIX = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\s*/;

/**
 * UTF-16-sicherer Schnitt, falls ein aelterer Checkout sliceUtf16Safe nicht exportiert.
 * @param {string} text
 * @param {number} start
 * @param {number} [end]
 * @returns {string}
 */
export function sliceUtf16SafeFallback(text, start, end) {
  const str = String(text ?? "");
  let s = Math.max(0, Math.min(str.length, Number.isFinite(start) ? Math.floor(start) : 0));
  let e = end === undefined ? str.length : Math.max(s, Math.min(str.length, Math.floor(end)));
  if (s > 0 && s < str.length) {
    const code = str.charCodeAt(s);
    const prev = str.charCodeAt(s - 1);
    if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) s += 1;
  }
  if (e > s && e < str.length) {
    const last = str.charCodeAt(e - 1);
    const next = str.charCodeAt(e);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) e -= 1;
  }
  return str.slice(s, e);
}

/** index.js:913 (nicht exportiert) — wortgleich uebernommen. */
export function normalizeBoundedRecallInteger(value, fallback, minimum, maximum) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function readFlag(argv, flag, fallback = null) {
  const i = argv.indexOf(flag);
  if (i === -1) return fallback;
  const val = argv[i + 1];
  if (val === undefined || val.startsWith("--")) {
    throw new Error(`${flag} verlangt einen Wert`);
  }
  return val;
}

function parseOptionalNumber(argv, flag, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const raw = readFlag(argv, flag, null);
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || n < min || n > max) {
    throw new Error(`${flag} ${raw}: ungueltige Zahl (erlaubt ${min}..${max}${integer ? ", ganzzahlig" : ""})`);
  }
  return n;
}

/**
 * Parst und validiert alle CLI-Argumente von bench/run.mjs (rein, ohne I/O).
 * @param {string[]} [argv] Argumentliste wie process.argv (ab Index 2 ausgewertet)
 * @param {{defaultProdConfigPath?: string}} [opts]
 * @returns {object}
 */
export function parseBenchCliArgs(argv = process.argv, { defaultProdConfigPath = null } = {}) {
  const which = argv[2] && !String(argv[2]).startsWith("--") ? argv[2] : null;
  const arg = (flag, fallback = null) => readFlag(argv, flag, fallback);

  const autoPolicy = arg("--auto-policy", "off");
  if (!["off", "base", "full"].includes(autoPolicy)) {
    throw new Error(`--auto-policy ${autoPolicy}: erlaubt sind off, base, full`);
  }

  const limitRaw = arg("--limit", null);
  const limit = limitRaw === null ? Infinity : Number(limitRaw);
  const useRerank = !argv.includes("--no-rerank");
  const tag = arg("--tag", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 16));
  const concurrency = Math.max(1, Math.min(4, Number(arg("--concurrency", 4))));

  const renders = String(arg("--render", "full")).split(",").map((s) => s.trim()).filter(Boolean);
  for (const r of renders) {
    if (!["full", "prod", "prod2"].includes(r)) {
      throw new Error(`--render ${r}: erlaubt sind full, prod, prod2 (Komma-Liste)`);
    }
  }
  if (new Set(renders).size !== renders.length) throw new Error("--render: jede Darstellung nur einmal");

  const prod2Release = arg("--prod2-release", null);
  if (renders.includes("prod2") && !prod2Release) throw new Error("--render prod2 braucht --prod2-release PFAD");
  if (prod2Release && !renders.includes("prod2")) throw new Error("--prod2-release ohne --render ...prod2");

  const ids = arg("--ids", null);
  const idSet = ids ? new Set(ids.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const repeat = Math.max(1, Math.floor(Number(arg("--repeat", 1))));
  const keepDatePrefix = argv.includes("--keep-date-prefix");
  const every = Math.max(1, Math.floor(Number(arg("--every", 1))));
  const prodConfigPath = arg("--prod-config", defaultProdConfigPath);
  const saveBlocks = argv.includes("--save-blocks");
  const recallOnly = argv.includes("--recall-only");
  const overwrite = argv.includes("--overwrite");
  const cohereBilling = argv.includes("--cohere-billing");

  const provider = arg("--provider", "deepseek");
  const judgeProvider = arg("--judge-provider", provider);
  const answerModel = arg("--answer-model", null);
  const judgeModel = arg("--judge-model", null);
  const dbRoot = arg("--db", "db");
  const category = arg("--category", null);
  const categories = category ? new Set(category.split(",").map((s) => s.trim()).filter(Boolean)) : null;

  const topN = Number(arg("--top-n", 12));
  const candidateTopK = Number(arg("--candidate-top-k", 40));

  // --lexical-arm on|shadow|off
  const lexicalMode = arg("--lexical-arm", null);
  if (lexicalMode !== null && !["on", "shadow", "off"].includes(lexicalMode)) {
    throw new Error(`--lexical-arm ${lexicalMode}: erlaubt sind on, shadow, off`);
  }
  const lexicalActive = lexicalMode === "on" || lexicalMode === "shadow";
  const lexicalExtraFlags = [
    ["--lexical-top-k", "topK", { min: 1, max: 100, integer: true }],
    ["--lexical-slots", "slots", { min: 0, max: 100, integer: true }],
    ["--lexical-timeout-ms", "timeoutMs", { min: 10, max: 5000, integer: true }],
    ["--lexical-max-terms", "maxTerms", { min: 1, max: 64, integer: true }],
    ["--lexical-min-arm-score", "minArmScore", { min: 0, max: 1 }],
  ];
  const lexicalFusion = arg("--lexical-fusion", null);
  if (lexicalFusion !== null) {
    if (!lexicalActive) throw new Error("--lexical-fusion nur mit --lexical-arm on|shadow");
    if (!["slots", "rrf"].includes(lexicalFusion)) throw new Error("--lexical-fusion slots|rrf");
  }
  let lexicalArm = null;
  if (lexicalActive) {
    lexicalArm = { mode: lexicalMode };
    if (lexicalFusion) lexicalArm.fusion = lexicalFusion;
  }
  for (const [flag, key, bounds] of lexicalExtraFlags) {
    const val = parseOptionalNumber(argv, flag, bounds);
    if (val !== null) {
      if (!lexicalActive) throw new Error(`${flag} nur mit --lexical-arm on|shadow`);
      lexicalArm[key] = val;
    }
  }

  // --adaptive-width off|shadow|on + --adaptive-min-anchor-score
  const adaptiveMode = arg("--adaptive-width", null);
  if (adaptiveMode !== null && !["off", "shadow", "on"].includes(adaptiveMode)) {
    throw new Error(`--adaptive-width ${adaptiveMode}: erlaubt sind off, shadow, on`);
  }
  const adaptiveActive = adaptiveMode === "shadow" || adaptiveMode === "on";
  const adaptiveMinAnchorScore = parseOptionalNumber(argv, "--adaptive-min-anchor-score", { min: 0, max: 1 });
  const adaptiveMaxMemories = parseOptionalNumber(argv, "--adaptive-max-memories", { min: 1, max: 120, integer: true });
  const adaptiveMaxChars = parseOptionalNumber(argv, "--adaptive-max-chars", { min: 4000, max: 100000, integer: true });
  for (const [flag, val] of [
    ["--adaptive-min-anchor-score", adaptiveMinAnchorScore],
    ["--adaptive-max-memories", adaptiveMaxMemories],
    ["--adaptive-max-chars", adaptiveMaxChars],
  ]) {
    if (val !== null && !adaptiveActive) throw new Error(`${flag} nur mit --adaptive-width shadow|on`);
  }
  const adaptiveWidth = adaptiveActive
    ? {
      mode: adaptiveMode,
      ...(adaptiveMinAnchorScore !== null ? { minAnchorScore: adaptiveMinAnchorScore } : {}),
      ...(adaptiveMaxMemories !== null ? { maxExpandedMemories: adaptiveMaxMemories } : {}),
      ...(adaptiveMaxChars !== null ? { maxExpandedChars: adaptiveMaxChars } : {}),
    }
    : null;

  // --scope-arm on|off
  const scopeArmMode = arg("--scope-arm", null);
  if (scopeArmMode !== null && !["on", "off"].includes(scopeArmMode)) {
    throw new Error(`--scope-arm ${scopeArmMode}: erlaubt sind on, off`);
  }
  const scopeArmMaxCandidates = parseOptionalNumber(argv, "--scope-arm-max-candidates", { min: 1, max: 50, integer: true });
  if (scopeArmMaxCandidates !== null && scopeArmMode !== "on") {
    throw new Error("--scope-arm-max-candidates nur mit --scope-arm on");
  }
  const scopeArm = scopeArmMode === "on"
    ? { enabled: true, ...(scopeArmMaxCandidates !== null ? { maxCandidates: scopeArmMaxCandidates } : {}) }
    : null;

  // --neighbor-expansion 0|1|2
  const neighborWindow = parseOptionalNumber(argv, "--neighbor-expansion", { min: 0, max: 2, integer: true });
  const neighborMaxAnchors = parseOptionalNumber(argv, "--neighbor-max-anchors", { min: 1, max: 30, integer: true });
  const neighborMaxAdded = parseOptionalNumber(argv, "--neighbor-max-added", { min: 1, max: 40, integer: true });
  for (const [flag, val] of [
    ["--neighbor-max-anchors", neighborMaxAnchors],
    ["--neighbor-max-added", neighborMaxAdded],
  ]) {
    if (val !== null && !(neighborWindow && neighborWindow > 0)) {
      throw new Error(`${flag} nur mit --neighbor-expansion 1|2`);
    }
  }
  const neighborExpansion = neighborWindow && neighborWindow > 0
    ? {
      enabled: true,
      window: neighborWindow,
      ...(neighborMaxAnchors !== null ? { maxAnchorRecords: neighborMaxAnchors } : {}),
      ...(neighborMaxAdded !== null ? { maxAddedRecords: neighborMaxAdded } : {}),
    }
    : null;

  // --scope-disambiguation on|off
  const scopeDisambigMode = arg("--scope-disambiguation", null);
  if (scopeDisambigMode !== null && !["on", "off"].includes(scopeDisambigMode)) {
    throw new Error(`--scope-disambiguation ${scopeDisambigMode}: erlaubt sind on, off`);
  }
  const scopeDisambiguation = scopeDisambigMode === null
    ? undefined
    : { enabled: scopeDisambigMode === "on" };

  // --chronological-render
  const chronologicalRender = argv.includes("--chronological-render");

  // --supersession off|shadow|on
  const supersessionMode = arg("--supersession", null);
  if (supersessionMode !== null && !["off", "shadow", "on"].includes(supersessionMode)) {
    throw new Error(`--supersession ${supersessionMode}: erlaubt sind off, shadow, on`);
  }
  const supersessionActive = supersessionMode === "shadow" || supersessionMode === "on";
  const supersessionDir = arg("--supersession-dir", null);
  const supersessionTimeoutMs = parseOptionalNumber(argv, "--supersession-timeout-ms", { min: 1, max: 2000, integer: true });
  const supersessionMaxInserted = parseOptionalNumber(argv, "--supersession-max-inserted", { min: 0, max: 10, integer: true });
  const supersessionPredecessorMode = arg("--supersession-predecessor-mode", null);
  if (supersessionPredecessorMode !== null && !["auto", "always", "off"].includes(supersessionPredecessorMode)) {
    throw new Error(`--supersession-predecessor-mode ${supersessionPredecessorMode}: erlaubt sind auto, always, off`);
  }
  for (const [flag, val] of [
    ["--supersession-dir", supersessionDir],
    ["--supersession-timeout-ms", supersessionTimeoutMs],
    ["--supersession-max-inserted", supersessionMaxInserted],
    ["--supersession-predecessor-mode", supersessionPredecessorMode],
  ]) {
    if (val !== null && !supersessionActive) {
      throw new Error(`${flag} nur mit --supersession shadow|on`);
    }
  }
  const supersession = supersessionActive
    ? {
      mode: supersessionMode,
      ...(supersessionDir ? { baseDir: supersessionDir } : {}),
      ...(supersessionTimeoutMs !== null ? { timeoutMs: supersessionTimeoutMs } : {}),
      ...(supersessionMaxInserted !== null ? { maxInserted: supersessionMaxInserted } : {}),
      ...(supersessionPredecessorMode ? { predecessorMode: supersessionPredecessorMode } : {}),
    }
    : null;

  return {
    which,
    autoPolicy,
    limit,
    useRerank,
    tag,
    concurrency,
    renders,
    prod2Release,
    ids,
    idSet,
    repeat,
    keepDatePrefix,
    every,
    prodConfigPath,
    saveBlocks,
    recallOnly,
    overwrite,
    cohereBilling,
    provider,
    judgeProvider,
    answerModel,
    judgeModel,
    dbRoot,
    category,
    categories,
    topN,
    candidateTopK,
    lexicalArm,
    adaptiveWidth,
    scopeArm,
    neighborExpansion,
    scopeDisambiguation,
    chronologicalRender,
    supersession,
  };
}

/**
 * Baut die abwaertskompatiblen Zusatzparameter fuer runRecallPipeline.
 * Nicht aktivierte Schalter bleiben ungesetzt, damit bestehende Recall-Cache-
 * Schluessel unveraendert bleiben.
 * @param {ReturnType<typeof parseBenchCliArgs>} cli
 * @returns {Record<string, any>}
 */
export function buildRecallPipelineExtras(cli) {
  const extras = {};
  if (cli.lexicalArm) extras.lexicalArm = cli.lexicalArm;
  if (cli.adaptiveWidth) extras.adaptiveWidth = cli.adaptiveWidth;
  if (cli.scopeArm) extras.scopeArm = cli.scopeArm;
  if (cli.neighborExpansion) extras.neighborExpansion = cli.neighborExpansion;
  if (cli.scopeDisambiguation !== undefined) extras.scopeDisambiguation = cli.scopeDisambiguation;
  const expandedCap = cli.adaptiveWidth?.mode === "on"
    ? Math.max(100, cli.candidateTopK, cli.adaptiveWidth.maxExpandedMemories ?? 50)
    : Math.max(100, cli.candidateTopK);
  if (expandedCap > 100) extras.candidateHardLimit = expandedCap;
  return extras;
}

/**
 * Laedt alle Produktions-Render-Bausteine aus einem Plugin-Checkout (inkl.
 * optionalem selectQueryMatchedExcerpt aus 7.23.0+ und UTF-16-sicherem Schnitt).
 * @param {string} release
 * @param {{prodConfigPath: string, keepDatePrefix?: boolean, chronologicalRender?: boolean}} opts
 */
export async function loadProdRender(release, { prodConfigPath, keepDatePrefix = false, chronologicalRender = false }) {
  const { resolveEffectiveConfig } = await import(releaseModuleUrl(release, "lib/setup/config-contract.js"));
  const { frameRecallConfidence } = await import(releaseModuleUrl(release, "lib/recall-confidence-framing.js"));
  const textUtils = await import(releaseModuleUrl(release, "lib/text-utils.js"));
  const { formatRelevantMemoriesContext, resolveFadedThreshold } = await import(releaseModuleUrl(release, "lib/relevant-memory-context.js"));
  const knowledgeLexical = await import(releaseModuleUrl(release, "lib/knowledge-lexical.js")).catch(() => null);
  const injectBudget = await import(releaseModuleUrl(release, "lib/inject-budget.js")).catch(() => null);
  const embeddingText = await import(releaseModuleUrl(release, "lib/embedding-text.js")).catch(() => null);

  const raw = JSON.parse(readFileSync(prodConfigPath, "utf8"))?.plugins?.entries?.["memory-lancedb-namespaced"]?.config;
  if (!raw) throw new Error(`${prodConfigPath}: plugins.entries.memory-lancedb-namespaced.config fehlt`);
  const cfg = resolveEffectiveConfig(raw);
  const recallCfg = cfg.recall || {};
  const compressionCfg = recallCfg.semanticCompression || {};
  const version = JSON.parse(readFileSync(join(release, "package.json"), "utf8")).version;
  const displayChars = Number.isFinite(injectBudget?.DEFAULT_MEMORY_DISPLAY_CHARS)
    ? injectBudget.DEFAULT_MEMORY_DISPLAY_CHARS
    : DEFAULT_DISPLAY_CHARS_FALLBACK;

  return {
    fn: {
      frameRecallConfidence,
      compressMemorySlotsForPrompt: textUtils.compressMemorySlotsForPrompt,
      generateSummary: textUtils.generateSummary,
      sliceUtf16Safe: typeof textUtils.sliceUtf16Safe === "function" ? textUtils.sliceUtf16Safe : sliceUtf16SafeFallback,
      formatRelevantMemoriesContext,
      selectQueryMatchedExcerpt: typeof knowledgeLexical?.selectQueryMatchedExcerpt === "function"
        ? knowledgeLexical.selectQueryMatchedExcerpt
        : null,
      cleanQueryForEmbedding: typeof embeddingText?.cleanQueryForEmbedding === "function"
        ? embeddingText.cleanQueryForEmbedding
        : null,
    },
    settings: {
      release,
      pluginVersion: version,
      configPath: prodConfigPath,
      hedging: (cfg.recallHedging?.enabled ?? true) !== false,
      hedgingOpts: cfg.recallHedging || {},
      fullTextTopRecords: normalizeBoundedRecallInteger(recallCfg.fullTextTopRecords, 3, 0, 15),
      fullTextMaxChars: normalizeBoundedRecallInteger(recallCfg.fullTextMaxChars, 2000, 400, 8000),
      displayChars,
      semanticCompression: compressionCfg.enabled === true,
      tokenBudget: normalizeBoundedRecallInteger(compressionCfg.tokenBudget, 240, 1, 1000),
      memoriesMaxChars: recallCfg.memoriesMaxChars ?? 12_000,
      globalInjectMaxChars: recallCfg.globalInjectMaxChars ?? 17_000,
      fadedThreshold: resolveFadedThreshold(recallCfg),
      summaryMaxWords: cfg.summaryMaxWords ?? 150,
      embeddingCleanTextCfg: cfg.embedding?.cleanText,
      keepDatePrefix,
      chronologicalRender,
      supportsQueryExcerpt: typeof knowledgeLexical?.selectQueryMatchedExcerpt === "function",
    },
  };
}

/** Messstand-Darstellung bis 23.11.2026: nummerierte Volltexte. */
export function renderFull(memories) {
  return { block: memories.map((m, i) => `${i + 1}. ${m.entry.text}`).join("\n"), promptMemories: memories.length, dropped: 0 };
}

/**
 * Rendert den produktiven <relevant-memories>-Block analog zu
 * engine/recall/assemble-prompt-context.js (inkl. selectQueryMatchedExcerpt
 * fuer Raenge 4+, UTF-16-sicherem Schnitt, optionalem adaptiveWidth-Budget
 * und optionalem chronologicalGrouping / relativeFreshness).
 *
 * @param {Array<{entry: object, score?: number, source?: string, depth?: number, replacement?: object, replacedParts?: object[], conflictWith?: object, conflictingParts?: object[]}>} memories
 * @param {number} now
 * @param {object} ctx Ergebnis von loadProdRender()
 * @param {{query?: string, adaptiveWidth?: object|null, adaptiveMaxChars?: number|null, chronologicalRender?: boolean}} [opts]
 * @returns {{block: string, promptMemories: number, dropped: number, excerptedCount: number}}
 */
export function renderProdWithContext(memories, now, ctx, {
  query = "",
  adaptiveWidth = null,
  adaptiveMaxChars = null,
  chronologicalRender = undefined,
} = {}) {
  const { fn, settings: s } = ctx;
  const stripDatePrefix = (val) => (s.keepDatePrefix ? val : val.replace(DATE_PREFIX, ""));
  const displayChars = Number.isFinite(s.displayChars) ? s.displayChars : DEFAULT_DISPLAY_CHARS_FALLBACK;
  const safeSlice = fn.sliceUtf16Safe || sliceUtf16SafeFallback;

  const entryById = new Map();
  const items = memories.map((r) => {
    const text = typeof r.entry.text === "string" ? stripDatePrefix(r.entry.text) : "";
    const summary = r.entry.summary ? stripDatePrefix(String(r.entry.summary)) : "";
    const normalizedEntry = { ...r.entry, text, summary };
    entryById.set(r.entry.id, normalizedEntry);
    return {
      id: r.entry.id,
      category: r.entry.category,
      source: r.entry.origin || "dm",
      display: summary || fn.generateSummary(text, s.summaryMaxWords),
      fullText: text,
      memoryStrength: r.entry.memoryStrength ?? 1.0,
      graphSource: r.source,
      depth: r.depth,
      relevanceScore: r.score,
      versionNumber: r.entry.versionNumber ?? 1,
      previousVersion: r.entry.previousVersion || "",
      supersededBy: r.entry.supersededBy || "",
      updateSource: r.entry.updateSource || "",
      updateEvidence: r.entry.updateEvidence || "",
      reconsolidationConfidence: r.entry.reconsolidationConfidence ?? 0.0,
      status: r.entry.status || "active",
      versionCreatedAt: r.entry.versionCreatedAt ?? r.entry.createdAt ?? 0,
      createdAt: r.entry.createdAt ?? 0,
      updatedAt: r.entry.updatedAt ?? undefined,
      lastRetrievedAt: r.entry.lastRetrievedAt ?? undefined,
      memoryClass: r.entry.memoryClass || "standard",
      validFrom: r.entry.validFrom ?? 0,
      validUntil: r.entry.validUntil ?? 0,
      epistemicStatus: r.entry.epistemicStatus,
      sessionKey: r.entry.sessionKey || "",
      groupTitle: r.entry.groupTitle || "",
      threadId: r.entry.threadId || "",
      ...(r.replacement ? { replacement: r.replacement } : {}),
      ...(r.replacedParts ? { replacedParts: r.replacedParts } : {}),
      ...(r.conflictWith ? { conflictWith: r.conflictWith } : {}),
      ...(r.conflictingParts ? { conflictingParts: r.conflictingParts } : {}),
    };
  });

  // Hedging der schwaechsten Treffer.
  let framed = items;
  try {
    if (s.hedging) framed = fn.frameRecallConfidence(items, s.hedgingOpts).items;
  } catch { framed = items; }

  // Spitzentreffer mit gespeichertem Volltext; Raenge 4+ mit selectQueryMatchedExcerpt (7.23.0+).
  const fullTextIds = new Set();
  for (const item of framed) {
    if (fullTextIds.size >= s.fullTextTopRecords) break;
    if (item?.fullText && item.memoryClass !== "dream" && item.category !== "canonical") fullTextIds.add(item.id);
  }
  const excerptQuery = query && fn.cleanQueryForEmbedding
    ? (fn.cleanQueryForEmbedding(query, s.embeddingCleanTextCfg) || query)
    : query;
  let excerptedCount = 0;
  for (const item of framed) {
    if (fullTextIds.has(item.id)) {
      item.display = item.fullText;
      item.displayMaxChars = s.fullTextMaxChars;
      item.keepFullText = true;
    } else {
      const entry = entryById.get(item.id);
      let matched = null;
      if (fn.selectQueryMatchedExcerpt && excerptQuery && entry && item.memoryClass !== "dream" && item.category !== "canonical") {
        matched = fn.selectQueryMatchedExcerpt(entry, excerptQuery, displayChars);
      }
      if (matched) {
        item.display = matched;
        item.excerpted = true;
        excerptedCount++;
      } else if (typeof item.display === "string" && item.display.length > displayChars) {
        // UTF-16-sichere Kappung auch auf aelteren Releases ohne selectQueryMatchedExcerpt / sliceUtf16Safe.
        item.display = safeSlice(item.display, 0, displayChars);
      }
    }
  }

  // Semantische Kompression der uebrigen Treffer (Standard aus).
  let promptItems = framed;
  let dropped = 0;
  if (s.semanticCompression) {
    const compressible = framed.filter((item) => !item.keepFullText);
    const slots = fn.compressMemorySlotsForPrompt(compressible.map((item) => ({
      entry: { id: item.id, text: item.display || "", summary: item.display || "", category: item.category, memoryClass: item.memoryClass },
    })), s.tokenBudget);
    let k = 0;
    promptItems = framed.flatMap((item) => {
      if (item.keepFullText) return [item];
      const slot = slots[k++];
      if (!slot) { dropped++; return []; }
      return [{ ...item, display: slot }];
    });
  }

  let maxTotalChars = s.memoriesMaxChars;
  if (adaptiveWidth?.widened === true) {
    const capChars = Number.isFinite(s.globalInjectMaxChars) ? s.globalInjectMaxChars : 17_000;
    const expandedTarget = Number.isFinite(adaptiveMaxChars) ? adaptiveMaxChars : Math.min(capChars, 32_000);
    maxTotalChars = Math.max(maxTotalChars, expandedTarget);
  }

  const useChrono = chronologicalRender !== undefined ? chronologicalRender : Boolean(s.chronologicalRender);
  const formatOpts = {
    fadedThreshold: s.fadedThreshold,
    maxTotalChars,
    now,
    ...(adaptiveWidth ? { adaptiveWidth } : {}),
    ...(useChrono ? { chronologicalGrouping: true, relativeFreshness: true } : {}),
  };

  const block = fn.formatRelevantMemoriesContext(promptItems, formatOpts);
  const promptMemories = (block.match(/<memory-record /g) || []).length;
  return { block, promptMemories, dropped, excerptedCount };
}

/**
 * Optionale Post-Merge-Supersession (fail-open, strikt read-only): laeuft nur,
 * wenn --supersession shadow|on gesetzt ist UND ein Sidecar fuer (baseDir, agentId)
 * vorliegt. Legt niemals Dateien an.
 */
export async function applyBenchSupersession({
  memories,
  supersessionCfg,
  supersessionRuntime,
  storeDir,
  table,
  agentId,
  query,
  logger,
}) {
  if (!supersessionCfg || !supersessionRuntime || !memories.length) {
    return { memories, applied: false, reason: "disabled" };
  }
  const baseDir = supersessionCfg.baseDir || storeDir;
  const sidecarPath = typeof supersessionRuntime.supersessionDirectory === "function"
    ? join(supersessionRuntime.supersessionDirectory(baseDir, agentId), "supersession.sqlite")
    : join(baseDir, "_supersession", agentId, "supersession.sqlite");
  if (!existsSync(sidecarPath)) {
    return { memories, applied: false, reason: "no-sidecar" };
  }
  const config = supersessionRuntime.resolveSupersessionConfig(supersessionCfg);
  const dbFacade = {
    table,
    async init() { return true; },
    async getById(id) {
      const escaped = String(id).replace(/'/g, "''");
      const rows = await table.query().where(`id = '${escaped}'`).limit(1).toArray();
      return rows[0] || null;
    },
    async getByIds(ids) {
      if (!Array.isArray(ids) || !ids.length) return new Map();
      const pred = ids.map((id) => `'${String(id).replace(/'/g, "''")}'`).join(", ");
      const rows = await table.query().where(`id IN (${pred})`).limit(ids.length).toArray();
      return new Map(rows.map((r) => [r.id, r]));
    },
  };
  const pool = {
    authoritativeRouteDescriptor() { return { namespace: "default" }; },
    async withAuthoritativeReadDb(_agentId, fn) { return fn(dbFacade); },
    async withReadDb(_agentId, fn) { return fn(dbFacade); },
  };
  const memoryCtx = { agentId, workspaceIdentity: "", userPrincipal: "", workspaceAliases: [] };
  const augmented = await supersessionRuntime.applyAuthoritativeSupersession(memories, {
    config,
    pool,
    baseDir,
    agentId,
    memoryCtx,
    query,
    deadlineMs: config.timeoutMs,
    logger,
  });
  return { memories: augmented, applied: augmented !== memories, reason: augmented !== memories ? "augmented" : "no-change" };
}

// ─── Judge-Prompts: wörtlich aus LongMemEval src/evaluation/evaluate_qa.py ───
export function judgePrompt(task, question, answer, response, abstention) {
  if (abstention) {
    return `I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: ${question}\n\nExplanation: ${answer}\n\nModel Response: ${response}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.`;
  }
  if (task === "temporal-reasoning") {
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
  if (task === "knowledge-update") {
    return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
  if (task === "single-session-preference") {
    return `I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: ${question}\n\nRubric: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
  }
  return `I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${response}\n\nIs the model response correct? Answer yes or no only.`;
}

/**
 * Antwortprompt ("alle Punkte", Stand 23.11.2026).
 */
export function answerMessages(question, renderedBlock, nowIso, judgeTask) {
  const block = renderedBlock || "(no memories retrieved)";
  if (judgeTask === "single-session-preference") {
    return [
      {
        role: "system",
        content: `You are the user's long-term assistant. The current date and time is ${nowIso}. Use the retrieved memories below — each prefixed with the date it was said — to give a personalized, concrete answer that reflects what you know about this user's preferences. Answer in at most three sentences.`,
      },
      { role: "user", content: `Retrieved memories:\n${block}\n\nQuestion: ${question}` },
    ];
  }
  return [
    {
      role: "system",
      content: `You answer questions about a long-running conversation, using ONLY the retrieved memories below. Each memory is prefixed with the date and time it was said. The current date and time is ${nowIso}. Answer briefly — a short phrase, a name, a date, or a number — with no explanation. If the question asks for several things (what, which, where, who — in plural, or 'all'), list every item the memories support, not only the first. If it asks how many, count across all memories before answering. If the memories do not contain the information needed, reply exactly: I don't know.`,
    },
    { role: "user", content: `Retrieved memories:\n${block}\n\nQuestion: ${question}\nShort answer:` },
  ];
}

async function main() {
  const {
    BENCH, RELEASE, PROVIDERS, chatClient, lancedb, loadEnv, makeEmbeddings, makeReranker,
    openclawConfigPath, pMap, withRetry, silentLogger, parseLocomoDate, rerankOpts, temporalModeOpts,
  } = await import("./lib/common.mjs");
  const { recallCacheFromArgv } = await import("./lib/recall-cache.mjs");

  // Nur .env.bench (BENCH_*); loadEnv lehnt jede Datei im Zustandsverzeichnis des Gateways ab.
  loadEnv(undefined, { optional: true });

  const cli = parseBenchCliArgs(process.argv, { defaultProdConfigPath: openclawConfigPath() });
  const {
    which, autoPolicy: AUTO_POLICY, limit: LIMIT, useRerank: USE_RERANK, tag: TAG,
    concurrency: CONCURRENCY, renders: RENDERS, prod2Release: PROD2_RELEASE,
    ids: IDS, idSet: ID_SET, repeat: REPEAT, keepDatePrefix: KEEP_DATE_PREFIX,
    every: EVERY, prodConfigPath: PROD_CONFIG_PATH, saveBlocks: SAVE_BLOCKS,
    recallOnly: RECALL_ONLY, overwrite: OVERWRITE, cohereBilling: COHERE_BILLING,
    provider: PROVIDER, judgeProvider: JUDGE_PROVIDER, dbRoot: DB_ROOT,
    category: CATEGORY, categories: CATEGORIES, topN: TOP_N, candidateTopK: CANDIDATE_TOP_K,
    lexicalArm: LEXICAL, adaptiveWidth: ADAPTIVE_WIDTH, scopeArm: SCOPE_ARM,
    neighborExpansion: NEIGHBOR_EXPANSION, scopeDisambiguation: SCOPE_DISAMBIGUATION,
    chronologicalRender: CHRONOLOGICAL_RENDER, supersession: SUPERSESSION,
  } = cli;

  if (!["locomo", "lme"].includes(which)) {
    throw new Error(`Unbekannter Datensatz "${which || ""}" — erlaubt sind locomo, lme.`);
  }
  if (PROD2_RELEASE && !existsSync(join(PROD2_RELEASE, "lib/relevant-memory-context.js"))) {
    throw new Error(`--prod2-release ${PROD2_RELEASE}: lib/relevant-memory-context.js fehlt`);
  }

  const { runRecallPipeline, mergeNamespaceRecallResults, createAutoRecallPolicy, applyAutoRecallPolicy } = await import(releaseModuleUrl(RELEASE, "lib/recall-pipeline.js"));
  if (AUTO_POLICY !== "off" && typeof createAutoRecallPolicy !== "function") {
    throw new Error("--auto-policy braucht PLUR1BUS >= 7.20.10");
  }
  const turnMerge = AUTO_POLICY === "full"
    ? await import(releaseModuleUrl(RELEASE, "lib/recall-turn-merge.js")).catch((error) => {
      throw new Error(`--auto-policy full braucht PLUR1BUS >= 7.21.1 (lib/recall-turn-merge.js): ${error?.message || error}`, { cause: error });
    })
    : null;

  // Feature-Detection fuer die ab 7.21.9 / 7.23.0 / 7.24.0 eingefuehrten Module.
  if (LEXICAL) {
    const mod = await import(releaseModuleUrl(RELEASE, "lib/recall-lexical-arm.js")).catch(() => {
      throw new Error(`--lexical-arm: ${RELEASE}/lib/recall-lexical-arm.js fehlt (PLUR1BUS >= 7.21.9 noetig)`);
    });
    console.log(`lexical-arm: ${JSON.stringify(LEXICAL)} -> wirksam ${JSON.stringify(mod.normalizeLexicalArmConfig(LEXICAL))}`);
  }
  if (ADAPTIVE_WIDTH) {
    const mod = await import(releaseModuleUrl(RELEASE, "lib/recall-adaptive-width.js")).catch(() => {
      throw new Error(`--adaptive-width: ${RELEASE}/lib/recall-adaptive-width.js fehlt (PLUR1BUS >= 7.23.0 noetig)`);
    });
    console.log(`adaptive-width: ${JSON.stringify(ADAPTIVE_WIDTH)} -> wirksam ${JSON.stringify(mod.normalizeAdaptiveWidthConfig(ADAPTIVE_WIDTH))}`);
  }
  let supersessionRuntime = null;
  if (SUPERSESSION) {
    const recallMod = await import(releaseModuleUrl(RELEASE, "lib/supersession-recall.js")).catch(() => {
      throw new Error(`--supersession: ${RELEASE}/lib/supersession-recall.js fehlt (PLUR1BUS >= 7.21.13 noetig)`);
    });
    const storeMod = await import(releaseModuleUrl(RELEASE, "lib/supersession-store.js")).catch(() => null);
    supersessionRuntime = {
      applyAuthoritativeSupersession: recallMod.applyAuthoritativeSupersession,
      resolveSupersessionConfig: recallMod.resolveSupersessionConfig,
      supersessionDirectory: storeMod?.supersessionDirectory,
    };
    console.log(`supersession: ${JSON.stringify(SUPERSESSION)}`);
  }

  function applyBenchAutoPolicy(memories, query, now) {
    if (AUTO_POLICY === "off") return memories;
    const policy = createAutoRecallPolicy({
      query,
      qualityWeighting: { enabled: true, staleAssistant: AUTO_POLICY === "full" },
      mergeTurnParts: AUTO_POLICY === "full",
      now,
    });
    let out = applyAutoRecallPolicy(memories, policy);
    if (AUTO_POLICY === "full") out = turnMerge.mergeTurnParts(out).results;
    return out;
  }

  const PROVIDER_CFG = PROVIDERS[PROVIDER];
  if (!PROVIDER_CFG) throw new Error(`Unbekannter Anbieter "${PROVIDER}" — bekannt sind ${Object.keys(PROVIDERS).join(", ")}.`);
  const ANSWER_MODEL = cli.answerModel || PROVIDER_CFG.answerModel;
  const JUDGE_CFG = PROVIDERS[JUDGE_PROVIDER];
  if (!JUDGE_CFG) throw new Error(`Unbekannter Jury-Anbieter "${JUDGE_PROVIDER}" — bekannt sind ${Object.keys(PROVIDERS).join(", ")}.`);
  const JUDGE_MODEL = cli.judgeModel || JUDGE_CFG.judgeModel;

  const TEMPORAL = temporalModeOpts();
  const PIPELINE_EXTRAS = buildRecallPipelineExtras(cli);
  const RECALL = {
    topN: TOP_N,
    budget: TOP_N,
    candidateTopK: CANDIDATE_TOP_K,
    recallMinScore: 0.15,
    importanceBoost: 0.3,
    dedupEnabled: true,
    dedupJaccard: 0.78,
    canonicalMinScore: 0.30,
    canonicalMaxItems: 5,
    rerankerTimeoutMs: 2500,
    rerankerFallbackOnError: true,
    canonicalEnabled: false,
    deferFinalCap: true,
    candidateHardLimit: PIPELINE_EXTRAS.candidateHardLimit ?? 100,
  };

  const client = RECALL_ONLY ? null : chatClient(PROVIDER);
  const judgeClient = RECALL_ONLY ? null : (JUDGE_PROVIDER === PROVIDER ? client : chatClient(JUDGE_PROVIDER));
  const RERANK = rerankOpts();
  if (RERANK.model && !USE_RERANK) throw new Error("--rerank-model zusammen mit --no-rerank ergibt keinen Sinn");
  const embeddings = await makeEmbeddings();

  const cohereBilling = { calls: 0, withMeta: 0, parseErrors: 0, units: {} };
  if (COHERE_BILLING) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await realFetch(input, init);
      try {
        const url = String(input?.url ?? input);
        if (/api\.cohere\.(com|ai)\//.test(url) && response.ok) {
          cohereBilling.calls++;
          const meta = (await response.clone().json())?.meta;
          if (meta?.billed_units) {
            cohereBilling.withMeta++;
            for (const [k, v] of Object.entries(meta.billed_units)) if (Number.isFinite(v)) cohereBilling.units[k] = (cohereBilling.units[k] || 0) + v;
          }
        }
      } catch (error) {
        cohereBilling.parseErrors++;
        if (cohereBilling.parseErrors === 1) console.warn(`cohere-billing: Antwort nicht auswertbar, weitere Fehler werden nur gezaehlt: ${error?.message || error}`);
      }
      return response;
    };
  }
  const reranker = USE_RERANK ? await makeReranker({ timeoutMs: RECALL.rerankerTimeoutMs, ...RERANK }) : null;
  const recallCache = recallCacheFromArgv(process.argv, { script: "run.mjs" });
  recallCache.instrument(embeddings, reranker);

  const PROD = RENDERS.includes("prod") || RENDERS.includes("prod2")
    ? await loadProdRender(RELEASE, { prodConfigPath: PROD_CONFIG_PATH, keepDatePrefix: KEEP_DATE_PREFIX, chronologicalRender: CHRONOLOGICAL_RENDER })
    : null;
  const PROD2 = RENDERS.includes("prod2")
    ? await loadProdRender(PROD2_RELEASE, { prodConfigPath: PROD_CONFIG_PATH, keepDatePrefix: KEEP_DATE_PREFIX, chronologicalRender: CHRONOLOGICAL_RENDER })
    : null;
  if (PROD2) {
    const comparable = ({ pluginVersion, release, supportsQueryExcerpt, ...rest }) => JSON.stringify(rest);
    if (comparable(PROD.settings) !== comparable(PROD2.settings)) {
      console.error(`abort: prod2-Einstellungen weichen von prod ab\n prod:  ${comparable(PROD.settings)}\n prod2: ${comparable(PROD2.settings)}`);
      process.exit(1);
    }
  }

  function renderBlock(render, memories, now, query, adaptiveWidthOutcome) {
    const opts = {
      query,
      adaptiveWidth: adaptiveWidthOutcome || null,
      adaptiveMaxChars: ADAPTIVE_WIDTH?.maxExpandedChars ?? null,
      chronologicalRender: CHRONOLOGICAL_RENDER,
    };
    if (render === "prod") return renderProdWithContext(memories, now, PROD, opts);
    if (render === "prod2") return renderProdWithContext(memories, now, PROD2, opts);
    return renderFull(memories);
  }

  const isGpt5 = (model) => /^(gpt-5|o[134])/.test(model);
  const isDeepseek = (model) => /^deepseek/.test(model);
  const THINK_FLOOR = 4000;
  let truncationRetries = 0;

  async function responsesCall(model, messages, cl = client) {
    return withRetry(async () => {
      const stream = await cl.responses.create({
        model,
        input: messages.map((m) => ({ role: m.role, content: m.content })),
        store: false,
        stream: true,
      });
      let text = "";
      let truncated = false;
      for await (const event of stream) {
        if (event.type === "response.output_text.delta") text += event.delta || "";
        else if (event.type === "response.incomplete") truncated = true;
        else if (event.type === "response.completed" && event.response?.status === "incomplete") truncated = true;
        else if (event.type === "error") throw new Error(event.message || "responses stream error");
      }
      return { content: text.trim(), truncated };
    }, { label: model });
  }

  async function chatRaw(model, messages, maxTokens, attempt = 0, role = "answer") {
    const cfg = role === "judge" ? JUDGE_CFG : PROVIDER_CFG;
    const cl = role === "judge" ? judgeClient : client;
    const budget = Math.max(maxTokens, THINK_FLOOR) * (attempt + 1);
    let content;
    let truncated;
    if (cfg.api === "responses") {
      ({ content, truncated } = await responsesCall(model, messages, cl));
    } else {
      const r = await withRetry(
        () => cl.chat.completions.create({
          model,
          messages,
          ...(isGpt5(model)
            ? { max_completion_tokens: budget }
            : isDeepseek(model)
              ? { temperature: 0, max_tokens: budget }
              : { temperature: 0, max_tokens: maxTokens }),
        }),
        { label: model },
      );
      const choice = r.choices?.[0];
      content = choice?.message?.content?.trim() || "";
      truncated = choice?.finish_reason === "length";
    }
    if (!content && truncated && attempt === 0) {
      truncationRetries += 1;
      return chatRaw(model, messages, maxTokens, 1, role);
    }
    return content;
  }
  const chat = (model, messages, maxTokens = 300, role = "answer") => chatRaw(model, messages, maxTokens, 0, role);

  const tableCache = new Map();
  async function openTable(dir) {
    if (!tableCache.has(dir)) {
      tableCache.set(dir, (async () => (await (await lancedb.connect(dir)).openTable("memories")))());
    }
    return tableCache.get(dir);
  }

  async function recall(storeDir, query, now, agentId) {
    const started = Date.now();
    const table = await openTable(storeDir);
    let rerankFallback = false;
    const logger = {
      ...silentLogger,
      warn: (message) => { if (/rerank/i.test(String(message))) rerankFallback = true; },
    };
    const { result, cache } = await recallCache.run({
      runRecallPipeline,
      storeDir,
      params: {
        ...RECALL,
        ...PIPELINE_EXTRAS,
        query,
        dbTable: table,
        embeddings,
        reranker,
        rerankCandidates: RECALL.candidateTopK,
        agentId,
        logger,
        now,
        ...TEMPORAL,
      },
    });
    const adaptiveWidthOutcome = result.adaptiveWidth || null;
    const effectiveTopN = adaptiveWidthOutcome?.widened
      ? adaptiveWidthOutcome.effectiveTopN
      : RECALL.topN;
    const mergeOpts = {
      maxOut: effectiveTopN,
      canonicalMaxItems: RECALL.canonicalMaxItems,
      dedupEnabled: RECALL.dedupEnabled,
      dedupJaccard: RECALL.dedupJaccard,
      ...(adaptiveWidthOutcome?.mode === "on" && adaptiveWidthOutcome?.groupRelaxed && Number.isFinite(adaptiveWidthOutcome.effectiveMaxPerGroup)
        ? { maxPerGroup: adaptiveWidthOutcome.effectiveMaxPerGroup }
        : {}),
    };
    let memories = mergeNamespaceRecallResults(
      [{ namespace: "default", canonical: [], memories: applyBenchAutoPolicy(result.memories || [], query, now) }],
      mergeOpts,
    ).memories;

    let supersessionApplied = false;
    if (SUPERSESSION) {
      const sup = await applyBenchSupersession({
        memories,
        supersessionCfg: SUPERSESSION,
        supersessionRuntime,
        storeDir,
        table,
        agentId,
        query,
        logger,
      });
      memories = sup.memories;
      supersessionApplied = sup.applied;
    }

    return {
      memories,
      ms: Date.now() - started,
      rerankApplied: reranker ? !rerankFallback : false,
      recallCache: cache.status,
      recallCacheKey: cache.key,
      adaptiveWidth: adaptiveWidthOutcome,
      lexical: result.lexical || null,
      supersessionApplied,
    };
  }

  const RECALL_RERANK_RETRIES = 2;
  async function recallWithRetry(storeDir, query, now, agentId) {
    let res;
    for (let attempt = 0; attempt <= RECALL_RERANK_RETRIES; attempt++) {
      res = await recall(storeDir, query, now, agentId);
      res.attempts = attempt + 1;
      if (!reranker || res.rerankApplied) return res;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
    return res;
  }

  const normEvidence = (raw) => {
    const m = /^D(\d+):(\d+)$/.exec(String(raw).trim());
    return m ? `D${Number(m[1])}:${Number(m[2])}` : String(raw).trim();
  };

  function buildTasks() {
    if (which === "locomo") {
      const data = JSON.parse(readFileSync(join(BENCH, "data/locomo10.json"), "utf8"));
      const ingest = JSON.parse(readFileSync(join(BENCH, `results/ingest${DB_ROOT.startsWith("db-capture") ? `-capture${DB_ROOT.slice("db-capture".length)}` : ""}-locomo.json`), "utf8"));
      const tasks = [];
      for (const sample of data) {
        if (!ingest.manifest.some((m) => m.store === sample.sample_id)) continue;
        const lastSession = Math.max(...Object.keys(sample.conversation)
          .filter((k) => /^session_\d+_date_time$/.test(k))
          .map((k) => parseLocomoDate(sample.conversation[k])));
        const askedAt = lastSession + 86400000;
        const diaIds = new Set();
        for (const k of Object.keys(sample.conversation).filter((x) => /^session_\d+$/.test(x))) {
          for (const t of sample.conversation[k]) diaIds.add(t.dia_id);
        }
        for (const [index, qa] of sample.qa.entries()) {
          const adversarial = qa.category === 5;
          const ev = [...new Set((qa.evidence || []).map(normEvidence))];
          const evidenceDropped = ev.filter((e) => !diaIds.has(e)).map((e) => `${sample.sample_id}:${e}`);
          tasks.push({
            evidenceDropped,
            id: `${sample.sample_id}#${index}`,
            store: join(BENCH, DB_ROOT, "locomo", sample.sample_id),
            agentId: "bench-locomo",
            question: qa.question,
            gold: String(qa.answer ?? qa.adversarial_answer ?? ""),
            category: `locomo-cat${qa.category}`,
            judgeTask: "multi-session",
            abstention: adversarial,
            evidence: ev.filter((e) => diaIds.has(e)).map((e) => `${sample.sample_id}:${e}`),
            now: askedAt,
          });
        }
      }
      return tasks;
    }
    const data = JSON.parse(readFileSync(join(BENCH, "data/longmemeval_oracle.json"), "utf8"));
    const parseList = (v) => (Array.isArray(v) ? v : JSON.parse(String(v).replace(/'/g, '"')));
    return data.map((item) => {
      const sessionIds = parseList(item.haystack_session_ids);
      const answerIds = parseList(item.answer_session_ids);
      const m = /^(\d{4})\/(\d{2})\/(\d{2})[^\d]*(\d{2}):(\d{2})$/.exec(item.question_date);
      const now = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : Date.now();
      return {
        id: item.question_id,
        store: join(BENCH, DB_ROOT, "lme", item.question_id),
        agentId: "bench-lme",
        question: item.question,
        gold: String(item.answer ?? ""),
        category: item.question_type,
        judgeTask: item.question_type,
        abstention: item.question_id.endsWith("_abs"),
        evidence: answerIds.map((sid) => `${item.question_id}:s${sessionIds.indexOf(sid)}:`),
        now,
      };
    });
  }

  const allTasks = buildTasks();
  const tasks = allTasks
    .filter((t) => existsSync(t.store) && (!CATEGORIES || CATEGORIES.has(t.category)))
    .filter((t) => !ID_SET || ID_SET.has(t.id))
    .filter((_, i) => i % EVERY === 0)
    .slice(0, LIMIT);
  if (ID_SET) {
    const missing = [...ID_SET].filter((id) => !tasks.some((t) => t.id === id));
    if (missing.length) {
      console.error(`abort: --ids ohne passende Frage (Store fehlt oder Kategorie gefiltert): ${missing.join(", ")}`);
      process.exit(1);
    }
  }
  const EXPECTED = which === "locomo"
    ? JSON.parse(readFileSync(join(BENCH, "data/locomo10.json"), "utf8")).reduce((n, s) => n + s.qa.length, 0)
    : JSON.parse(readFileSync(join(BENCH, "data/longmemeval_oracle.json"), "utf8")).length;
  const FILTERED = Number.isFinite(LIMIT) || CATEGORY || EVERY > 1 || ID_SET;
  if (!FILTERED && tasks.length !== EXPECTED) {
    console.error(`abort: ${tasks.length} questions with an existing store, expected ${EXPECTED} — ingest incomplete`);
    process.exit(1);
  }

  console.log(`${which}: ${tasks.length} questions, db=${DB_ROOT}, rerank=${USE_RERANK}${reranker ? ` (${reranker.model})` : ""}, topN=${TOP_N}, candidateTopK=${CANDIDATE_TOP_K}, provider=${PROVIDER}, answer=${ANSWER_MODEL}, judge=${JUDGE_MODEL}, render=${RENDERS.join("+")}, autoPolicy=${AUTO_POLICY}, repeat=${REPEAT}, concurrency=${CONCURRENCY}${RECALL_ONLY ? ", NUR RECALL" : ""}`);
  console.log(`recall-cache: ${recallCache.enabled ? `an${recallCache.requireHit ? " (nur Treffer)" : ""}, ${recallCache.dir}` : "aus (--no-recall-cache)"}`);
  if (PROD) console.log(`prod-render (resolveEffectiveConfig, Plugin ${PROD.settings.pluginVersion}): ${JSON.stringify(PROD.settings)}`);
  if (PROD2) console.log(`prod2-render (Render-Funktionen aus ${PROD2.settings.release}, Plugin ${PROD2.settings.pluginVersion}; Einstellungen gleich prod)`);

  const outPaths = new Map();
  if (RECALL_ONLY) outPaths.set("recall", join(BENCH, `results/${which}-${TAG}-recall.jsonl`));
  else {
    for (let rep = 1; rep <= REPEAT; rep++) {
      for (const render of RENDERS) outPaths.set(`${render}#${rep}`, join(BENCH, `results/${which}-${TAG}-${render}-r${rep}.jsonl`));
    }
  }
  const metaPath = join(BENCH, `results/${which}-${TAG}.meta.json`);
  const clash = [...outPaths.values(), metaPath].filter((p) => existsSync(p));
  if (clash.length && !OVERWRITE) {
    console.error(`abort: ${clash.length} Ergebnisdatei(en) mit Tag "${TAG}" existieren schon (${clash[0]} …) — anderen --tag waehlen oder --overwrite.`);
    process.exit(1);
  }
  for (const p of outPaths.values()) writeFileSync(p, "");

  const meta = {
    when: new Date().toISOString(),
    which,
    tag: TAG,
    argv: process.argv.slice(2),
    questions: tasks.length,
    db: DB_ROOT,
    rerank: USE_RERANK,
    rerankModel: reranker?.model ?? null,
    recall: RECALL,
    autoPolicy: AUTO_POLICY,
    lexicalArm: LEXICAL,
    adaptiveWidth: ADAPTIVE_WIDTH,
    scopeArm: SCOPE_ARM,
    neighborExpansion: NEIGHBOR_EXPANSION,
    scopeDisambiguation: SCOPE_DISAMBIGUATION ?? "plugin-default",
    chronologicalRender: CHRONOLOGICAL_RENDER,
    supersession: SUPERSESSION,
    ...(COHERE_BILLING ? { get cohereBilling() { return cohereBilling; } } : {}),
    temporalFilterMode: TEMPORAL.temporalFilterMode ?? "plugin-default",
    renders: RENDERS,
    repeat: REPEAT,
    keepDatePrefix: KEEP_DATE_PREFIX,
    every: EVERY,
    category: CATEGORY,
    provider: PROVIDER,
    judgeProvider: JUDGE_PROVIDER,
    answerModel: ANSWER_MODEL,
    judgeModel: JUDGE_MODEL,
    ids: IDS,
    release: RELEASE,
    prodRender: PROD?.settings ?? null,
    prod2Render: PROD2?.settings ?? null,
    files: Object.fromEntries(outPaths),
    recallOnly: RECALL_ONLY,
    recallCache: recallCache.summary(),
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 1));

  const trifft = (e, id) => (e.endsWith(":") ? id.startsWith(e) : id === e || id.startsWith(`${e}#`));

  let done = 0;
  const results = await pMap(tasks, CONCURRENCY, async (task) => {
    const base = { id: task.id, category: task.category, abstention: task.abstention };
    const out = [];
    let rec;
    try {
      rec = await recallWithRetry(task.store, task.question, task.now, task.agentId);
    } catch (error) {
      for (const [key, path] of outPaths) {
        const [render, rep] = key.split("#");
        const record = RECALL_ONLY
          ? { ...base, error: `recall: ${String(error?.message || error)}`, evidenceHit: null }
          : { ...base, render, rep: Number(rep), error: `recall: ${String(error?.message || error)}`, correct: false, evidenceHit: null };
        appendFileSync(path, `${JSON.stringify(record)}\n`);
        out.push(record);
      }
      if (++done % 50 === 0) console.log(`${done}/${tasks.length}`);
      return out;
    }
    const { memories, ms, rerankApplied, attempts, recallCache: recallCacheStatus, adaptiveWidth, lexical, supersessionApplied } = rec;
    const ids = memories.map((m) => m.entry.id);
    const evidenceHit = task.evidence.length
      ? task.evidence.some((e) => ids.some((id) => trifft(e, id)))
      : null;
    const nowIso = new Date(task.now).toISOString().slice(0, 16).replace("T", " ");
    const blocks = new Map(RENDERS.map((render) => [render, renderBlock(render, memories, task.now, task.question, adaptiveWidth)]));
    if (RECALL_ONLY) {
      const record = {
        ...base,
        question: task.question,
        recalled: ids.length,
        recalledIds: ids,
        evidenceHit,
        evidence: task.evidence,
        ...(task.evidenceDropped?.length ? { evidenceDropped: task.evidenceDropped } : {}),
        ...(adaptiveWidth ? { adaptiveWidth } : {}),
        ...(lexical ? { lexical } : {}),
        ...(SUPERSESSION ? { supersessionApplied } : {}),
        blocks: Object.fromEntries([...blocks].map(([render, b]) => [render, {
          promptMemories: b.promptMemories,
          droppedFromPrompt: b.dropped,
          blockChars: b.block.length,
          ...(b.excerptedCount ? { excerptedCount: b.excerptedCount } : {}),
          ...(SAVE_BLOCKS ? { block: b.block } : {}),
        }])),
        recallMs: ms,
        recallAttempts: attempts,
        rerankApplied,
        recallCache: recallCacheStatus,
        recallCacheKey: rec.recallCacheKey,
        topN: TOP_N,
        db: DB_ROOT,
      };
      appendFileSync(outPaths.get("recall"), `${JSON.stringify(record)}\n`);
      out.push(record);
      if (++done % 50 === 0) console.log(`${done}/${tasks.length}`);
      return out;
    }
    for (let rep = 1; rep <= REPEAT; rep++) {
      for (const render of RENDERS) {
        const { block, promptMemories, dropped, excerptedCount } = blocks.get(render);
        let record;
        try {
          const response = await chat(ANSWER_MODEL, answerMessages(task.question, memories.length ? block : "", nowIso, task.judgeTask));
          const verdict = await chat(JUDGE_MODEL, [{ role: "user", content: judgePrompt(task.judgeTask, task.question, task.gold, response, task.abstention) }], 5, "judge");
          const judgeFailed = verdict.trim() === "";
          record = {
            ...base,
            render,
            rep,
            question: task.question,
            gold: task.gold,
            response,
            correct: !judgeFailed && /^yes/i.test(verdict.trim()),
            verdict,
            recalled: ids.length,
            ...(judgeFailed ? { error: "judge returned empty verdict", judgeFailed: true } : {}),
            evidenceHit,
            evidence: task.evidence,
            ...(task.evidenceDropped?.length ? { evidenceDropped: task.evidenceDropped } : {}),
            recalledIds: ids,
            promptMemories,
            droppedFromPrompt: dropped,
            blockChars: block.length,
            ...(excerptedCount ? { excerptedCount } : {}),
            ...(adaptiveWidth ? { adaptiveWidth } : {}),
            ...(lexical ? { lexical } : {}),
            ...(SUPERSESSION ? { supersessionApplied } : {}),
            ...(SAVE_BLOCKS ? { block } : {}),
            recallMs: ms,
            recallAttempts: attempts,
            rerankApplied,
            recallCache: recallCacheStatus,
            topN: TOP_N,
            provider: PROVIDER,
            answerModel: ANSWER_MODEL,
            judgeModel: JUDGE_MODEL,
            db: DB_ROOT,
          };
        } catch (error) {
          record = { ...base, render, rep, error: String(error?.message || error), correct: false, evidenceHit };
        }
        appendFileSync(outPaths.get(`${render}#${rep}`), `${JSON.stringify(record)}\n`);
        out.push(record);
      }
    }
    if (++done % 50 === 0) console.log(`${done}/${tasks.length}`);
    return out;
  });

  const flat = results.flat();
  console.log("");
  const rcSummary = recallCache.summary();
  meta.finished = new Date().toISOString();
  meta.recallCache = rcSummary;
  writeFileSync(metaPath, JSON.stringify(meta, null, 1));
  console.log(`recall-cache: ${rcSummary.hit} Treffer, ${rcSummary.miss} Fehlgriffe, ${rcSummary.written} geschrieben, ${rcSummary.skippedRerankFallback} Rerank-Ausfaelle nicht gespeichert; API-Aufrufe embed ${rcSummary.apiCalls.embed} / rerank ${rcSummary.apiCalls.rerank}`);
  if (COHERE_BILLING) console.log(`cohere-billing: ${cohereBilling.calls} Antworten, ${cohereBilling.withMeta} mit billed_units, ${cohereBilling.parseErrors} nicht auswertbar: ${JSON.stringify(cohereBilling.units)}`);
  if (RECALL_ONLY) {
    const rows = flat.filter((r) => !r.error);
    const withEv = rows.filter((r) => r.evidenceHit !== null);
    console.log(`${which} recall-only: ${rows.length}/${flat.length} Fragen ohne Fehler, Belegtreffer ${withEv.filter((r) => r.evidenceHit).length}/${withEv.length} → ${outPaths.get("recall")}`);
    console.log(`→ meta ${metaPath}`);
    await embeddings.shutdown?.();
    process.exit(0);
  }
  for (const [key, path] of outPaths) {
    const [render, rep] = key.split("#");
    const rows = flat.filter((r) => r.render === render && r.rep === Number(rep));
    const ok = rows.filter((r) => r.correct).length;
    const errors = rows.filter((r) => r.error).length;
    const judgeFailed = rows.filter((r) => r.judgeFailed).length;
    const scored = rows.length - errors;
    console.log(`${which} ${render} r${rep}: ${ok}/${scored} = ${(100 * ok / Math.max(scored, 1)).toFixed(1)} % (errors: ${errors}, davon leere Urteile: ${judgeFailed}) → ${path}`);
    if (errors > rows.length * 0.02) {
      console.log(`WARNUNG: ${(100 * errors / Math.max(rows.length, 1)).toFixed(1)} % der Fragen in ${render} r${rep} wurden nicht bewertet — nur eingeschraenkt vergleichbar.`);
    }
  }
  const noRerank = flat.filter((r) => r.rep === 1 && r.render === RENDERS[0] && r.rerankApplied === false).length;
  console.log(`Wiederholungen nach Abbruch: ${truncationRetries}; Fragen ohne Rerank trotz Wiederholung: ${noRerank}`);
  console.log(`→ meta ${metaPath}`);
  await embeddings.shutdown?.();
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main();
}
