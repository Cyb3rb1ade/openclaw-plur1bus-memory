#!/usr/bin/env node
/**
 * scripts/reembed-clean.mjs — Bestand bereinigt neu einbetten (7.20.10).
 *
 * Bernds Vorschlag 1 für den Bestand: Der gespeicherte Text bleibt wörtlich,
 * nur der Vektor wird aus cleanTextForEmbedding() neu berechnet
 * (lib/embedding-text.js, Regelsatz clean-v1). Geschrieben werden
 * ausschließlich `vector` und `embeddingTextMode`; Text, IDs und alle anderen
 * Spalten bleiben unverändert (geprüft je Block).
 *
 * Auswahl: Zeilen mit embeddingTextMode = 'raw' (Standard: nur status
 * 'active', --status all für alle). Je Zeile:
 *   - Text ändert sich durch die Bereinigung → neuer Vektor über den
 *     Embedding-Provider des Plugins (Batches, Pause zwischen den Aufrufen)
 *   - Text bleibt gleich → nur embeddingTextMode umstellen, kein API-Aufruf
 *   - nur Hülle (bereinigt leer) → bleibt 'raw', wie beim Capture
 *
 * Die bestehende Re-Embedding-Migration (lib/reembedding/*) passt hier nicht:
 * sie baut für einen Provider-/Modellwechsel eine neue Generation als Kopie,
 * läuft im Gateway (ein Block je bestätigtem RPC) und schaltet danach um. Hier
 * bleiben Modell, Dimension und Generation gleich, es ändert sich nur der
 * Eingabetext einzelner Zeilen — ein In-place-Update bei gestopptem Gateway.
 *
 * Aufruf:
 *   node scripts/reembed-clean.mjs --agent main --dry-run
 *   node scripts/reembed-clean.mjs --agent main --apply --snapshot ~/.openclaw/.snapshots/plur1bus-YYYYMMDD-HHMMSS
 *
 * Optionen:
 *   --agent <id>              Agent (mehrfach möglich, Pflicht)
 *   --dry-run | --apply       Standard: --dry-run (kein Provider, kein Schlüssel nötig)
 *   --status active|all       Standard: active
 *   --strip-speaker | --keep-speaker   überschreibt embedding.cleanText.stripSpeaker
 *   --batch-size <n>          Texte je Provider-Aufruf (Standard 64, max 512)
 *   --min-interval-ms <n>     Pause zwischen Provider-Aufrufen (Standard 250)
 *   --max-rows <n>            höchstens so viele Zeilen neu einbetten (gestaffelter Lauf)
 *   --min-cosine <x>          Abbruch vor dem Schreiben, wenn der Median des Kosinus alt/neu
 *                             darunter liegt (Standard 0.2, 0 = aus; falsches Modell/Endpoint)
 *   --snapshot <dir>          Snapshot von scripts/backup-snapshot.sh (Pflicht im Produktivpfad)
 *   --workspace-dir <dir>     Ziel des Audit-Logs (Standard: Workspace des Agenten laut openclaw.json)
 *   --openclaw-home <dir>     Standard: $OPENCLAW_HOME bzw. ~/.openclaw (wie backup-snapshot.sh)
 *   --base <dir>              LanceDB-Basis (Standard: baseDbPath aus der Plugin-Konfiguration)
 *   --out <dir>               Bericht und Checkpoint (Standard: <base>/../reembed-clean, mit aktiver
 *                             Generation neben dem Store)
 *   --embedding-api-key-env <ENV>  Schlüssel aus dieser Variable (sonst wie das Plugin)
 *   --include-contextual      7.25.3: auch Zeilen mit contextual-Etikett (clean-v2-*contextual*) prüfen.
 *                             Mit gespeichertem Kontextkopf (embeddingContextHeader) passen Etikett und
 *                             Vektor schon, die Zeile bleibt unberührt. Ohne Kopf (geschrieben von 7.24.0
 *                             bis 7.25.2) lässt er sich nicht rekonstruieren: die Zeile wird ohne Kopf neu
 *                             eingebettet und auf den Nicht-Kontext-Modus herabgestuft (clean-v1[-nospeaker]
 *                             bzw. clean-v2-group[-nospeaker]).
 *   --add-column              Spalte embeddingTextMode anlegen, falls sie fehlt (sonst Abbruch)
 *   --no-optimize             nach dem Lauf kein table.optimize()
 *   --allow-running-gateway   nur außerhalb von <openclaw-home> (Kopie)
 *   --json                    Bericht als JSON auf stdout
 *
 * Vorbedingungen für --apply im Produktivpfad (<base> unter <openclaw-home>):
 * Gateway gestoppt (systemd und Prozessliste), Plugin ≥ 7.20.10 ausgeliefert
 * (ältere Versionen schreiben Zeilen ohne die neue Spalte), frischer Snapshot
 * unter <openclaw-home>/.snapshots mit denselben LanceDB-Versionen wie live.
 * Jeder Lauf schreibt "started"/"committed"/"failed" per appendDestructiveOpLog.
 * Wiederaufnahme: mit demselben Aufruf (auch demselben --snapshot) erneut
 * starten — verarbeitete Zeilen sind nicht mehr 'raw'; der Checkpoint hält
 * Modus, Auswahl, Tabelle, Snapshot und die LanceDB-Versionen nach dem
 * letzten eigenen Schreibzugriff fest (geschrieben vor dem ersten
 * Schreibzugriff und nach jedem Block). Der Stand wird fortgeschrieben, nicht
 * von der Platte übernommen: vor jedem eigenen Schreibzugriff darf keine
 * unbekannte Versionsdatei dazugekommen sein, danach genau eine; vor jedem
 * Block wird der Gateway-Status erneut geprüft. Sonst bricht der Lauf ab,
 * ohne den fremden Stand in den Checkpoint zu schreiben. Fortgesetzt wird mit demselben
 * Snapshot nur, wenn live genau diese Versionen hat; hat ein anderer Schreiber
 * (Gateway zwischen zwei Teilläufen) oder ein harter Abbruch mitten im Block
 * (SIGKILL, OOM) etwas geschrieben, bricht das Skript ab und verlangt einen
 * frischen Snapshot, der dann die neue Basis ist. Ctrl-C/SIGTERM beendet den
 * laufenden Block, schreibt "failed" und den Checkpoint und beendet den ganzen
 * Lauf: weitere --agent werden nicht mehr begonnen ("skipped: interrupted" im
 * Bericht). Ein zweites Signal beendet sofort (danach ist ein frischer
 * Snapshot nötig), auch bei mehreren Agenten. Zwischen
 * Teilläufen bleibt der Gateway gestoppt, sonst ebenfalls frischer Snapshot.
 * table.optimize() läuft erst, wenn alle Zeilen durch sind.
 */

import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CONTEXTUAL_EMBEDDING_TEXT_MODES,
  cleanTextForEmbedding,
  embeddingTextForStoredMode,
  embeddingTextModeFor,
  isContextualEmbeddingMode,
  resolveEmbeddingCleanTextConfig,
} from "../lib/embedding-text.js";
import { removeTmpOnErrorSync } from "../lib/atomic-file.js";
import { findHostAgent, hostAgentId } from "../lib/featureModels.js";
import { resolvePromotionDbRoot } from "../lib/promoted-memory-reindex.js";
import { redactError } from "../lib/safe-logging.js";
import { configuredStoreRoot, openclawStateDir, readHostConfigFile, resolveConfiguredPath, snapshotWriterRoots } from "../lib/store-location.js";
import {
  appendDestructiveOpLog, resolveInside, safeAgentId, safeUuid,
} from "../lib/sql-safety.js";
import { describeGateway, detectGatewayRunning, gatewayRefusal } from "./lib/gateway-process.mjs";
import { describeAgents } from "./lib/installer-config.mjs";
import { isMain } from "./lib/is-main.mjs";
import { mergeDataWithFullSchema } from "./lib/memory-backfill.mjs";

const TABLE_NAME = "memories";
const MIN_PLUGIN_VERSION = [7, 20, 10];
const DEFAULT_BATCH_SIZE = 64;
const MAX_BATCH_SIZE = 512;
const DEFAULT_MIN_INTERVAL_MS = 250;
// Zufallsvektoren (fremder Raum) liegen bei 3072 Dimensionen um |cos| < 0,05;
// Rohtext und bereinigter Text desselben Modells deutlich darüber.
const DEFAULT_MIN_COSINE = 0.2;
const MODE_ONLY_CHUNK = 500;
const EXAMPLE_LIMIT = 8;
// Grobe Schätzung für Deutsch/Englisch mit cl100k-artigen Tokenizern.
const CHARS_PER_TOKEN = 3.5;
// USD je 1 Mio. Tokens (OpenAI-Preisliste, Stand 2026); unbekannt → keine Kostenschätzung.
const PRICE_PER_MILLION = Object.freeze({
  __proto__: null,
  "text-embedding-3-large": 0.13,
  "text-embedding-3-small": 0.02,
  "text-embedding-ada-002": 0.10,
});
// Diese Regeln entfernen nur feste Hüllen; ihre Fragmente dürfen im Bericht
// stehen (Ziffern maskiert). Alles andere erscheint nur als Regel + Länge.
const PRINTABLE_RULES = new Set(["audioEnvelope", "placeholder", "stageDirection", "filler", "timestamp", "talkMode"]);
const ROLE_SPEAKERS = /^(?:User|Assistant|Human|AI):$/i;
// Ältere Importe schrieben IDs als 32- bzw. 64-stelligen Hex-Hash (Bestand
// 24.11.2026: main 604, bernhardine 310, heisenberg 235 aktive Zeilen). Sie
// bestehen nur aus [0-9a-f] und sind damit im SQL-Literal so sicher wie eine
// UUID; alles andere bleibt unangetastet und wird als invalidId gezählt.
const LEGACY_HEX_ID_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/;

/**
 * safeUuid, zusätzlich die Hex-IDs alter Importe (nur [0-9a-f], 32/64 Zeichen).
 * @param {unknown} id
 * @returns {string}
 */
function safeRowId(id) {
  if (typeof id === "string" && LEGACY_HEX_ID_RE.test(id)) return id;
  return safeUuid(id);
}

/**
 * Liest die Aufrufparameter.
 * @param {string[]} argv
 * @returns {object}
 */
export function parseArgs(argv) {
  const options = {
    agents: [],
    apply: false,
    status: "active",
    stripSpeaker: null,
    batchSize: DEFAULT_BATCH_SIZE,
    minIntervalMs: DEFAULT_MIN_INTERVAL_MS,
    maxRows: null,
    minCosine: DEFAULT_MIN_COSINE,
    snapshot: "",
    workspaceDir: "",
    openclawHome: "",
    base: "",
    out: "",
    embeddingApiKeyEnv: "",
    addColumn: false,
    includeContextual: false,
    optimize: true,
    allowRunningGateway: false,
    json: false,
  };
  let dryRun = false;
  const value = (index, name) => {
    const v = argv[index + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} requires a value`);
    return v;
  };
  const positiveInt = (raw, name, max) => {
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0 || (max && n > max)) throw new Error(`${name} must be an integer between 0 and ${max ?? "∞"}`);
    return n;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--agent": options.agents.push(hostAgentId(safeAgentId(value(i, arg)))); i += 1; break;
      case "--dry-run": dryRun = true; break;
      case "--apply": options.apply = true; break;
      case "--status": {
        const s = value(i, arg); i += 1;
        if (s !== "active" && s !== "all") throw new Error("--status must be active or all");
        options.status = s; break;
      }
      case "--strip-speaker": options.stripSpeaker = true; break;
      case "--keep-speaker": options.stripSpeaker = false; break;
      case "--batch-size": options.batchSize = positiveInt(value(i, arg), arg, MAX_BATCH_SIZE); i += 1; break;
      case "--min-interval-ms": options.minIntervalMs = positiveInt(value(i, arg), arg, 60_000); i += 1; break;
      case "--max-rows": options.maxRows = positiveInt(value(i, arg), arg); i += 1; break;
      case "--min-cosine": {
        const raw = value(i, arg); i += 1;
        const n = Number(raw);
        if (!/^\d*\.?\d+$/.test(raw) || !Number.isFinite(n) || n < 0 || n > 1) throw new Error("--min-cosine must be a number between 0 and 1");
        options.minCosine = n; break;
      }
      case "--snapshot": options.snapshot = resolve(value(i, arg)); i += 1; break;
      case "--workspace-dir": options.workspaceDir = resolve(value(i, arg)); i += 1; break;
      case "--openclaw-home": options.openclawHome = resolve(value(i, arg)); i += 1; break;
      case "--base": options.base = resolve(value(i, arg)); i += 1; break;
      case "--out": options.out = resolve(value(i, arg)); i += 1; break;
      case "--embedding-api-key-env": {
        const env = value(i, arg); i += 1;
        if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(env)) throw new Error("--embedding-api-key-env requires a valid environment variable name");
        options.embeddingApiKeyEnv = env; break;
      }
      case "--add-column": options.addColumn = true; break;
      case "--include-contextual": options.includeContextual = true; break;
      case "--no-optimize": options.optimize = false; break;
      case "--allow-running-gateway": options.allowRunningGateway = true; break;
      case "--json": options.json = true; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (dryRun && options.apply) throw new Error("--dry-run and --apply cannot be combined");
  if (options.agents.length === 0) throw new Error("--agent <id> is required");
  if (options.batchSize < 1) throw new Error("--batch-size must be at least 1");
  return options;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function jsonReplacer(_key, value) {
  if (typeof value === "bigint") return value.toString();
  if (ArrayBuffer.isView(value)) return Array.from(value);
  return value;
}

function toArray(vector) {
  if (Array.isArray(vector)) return vector;
  if (ArrayBuffer.isView(vector)) return Array.from(vector);
  if (vector && typeof vector.toArray === "function") return Array.from(vector.toArray());
  return null;
}

function cosine(a, b) {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function maskFragment(rule, fragment) {
  const text = String(fragment || "").replace(/\s+/g, " ").trim();
  if (rule === "speaker" && ROLE_SPEAKERS.test(text)) return text;
  if (!PRINTABLE_RULES.has(rule)) return `<${rule}: ${text.length} chars>`;
  return text.replace(/\d/g, "9").slice(0, 60);
}

/** Hash aller Spalten außer vector und embeddingTextMode (bzw. mit vector). */
function rowFingerprint(row, { withVector = false } = {}) {
  const keys = Object.keys(row).filter((k) => k !== "embeddingTextMode" && (withVector || k !== "vector")).sort();
  const picked = {};
  for (const k of keys) picked[k] = row[k];
  return sha256(JSON.stringify(picked, jsonReplacer));
}

/**
 * Plant die Bereinigung für eine Liste von Zeilen (rein, ohne I/O).
 * @param {Array<{id: string, text: string}>} rows
 * @param {{stripSpeaker: boolean}} cleanOpts
 * Zeilen mit contextual-Etikett (7.25.3): mit gespeichertem Kontextkopf bleiben
 * sie unberührt (`contextualKept`), ohne Kopf werden sie ohne Kopf neu
 * eingebettet und herabgestuft (`mode` im reembed-Eintrag, `contextualDowngraded`).
 * @returns {{reembed: Array<{id: string, cleaned: string, chars: number, mode?: string}>, modeOnly: string[],
 *   envelopeOnly: string[], invalidId: number, rules: Record<string, number>,
 *   examples: Array<object>, cleanedChars: number, contextualKept: number, contextualDowngraded: number}}
 */
export function planCleanReembed(rows, cleanOpts) {
  const plan = { reembed: [], modeOnly: [], envelopeOnly: [], invalidId: 0, rules: {}, examples: [], cleanedChars: 0, contextualKept: 0, contextualDowngraded: 0 };
  for (const row of rows) {
    let id;
    try {
      id = safeRowId(String(row.id));
    } catch (_invalid) {
      // Gezählt und im Bericht ausgewiesen; solche Zeilen bleiben "raw".
      plan.invalidId += 1;
      continue;
    }
    const text = typeof row.text === "string" ? row.text : "";
    if (isContextualEmbeddingMode(row.embeddingTextMode)) {
      const header = typeof row.embeddingContextHeader === "string" ? row.embeddingContextHeader.trim() : "";
      if (header) {
        plan.contextualKept += 1;
      } else {
        const input = embeddingTextForStoredMode(text, row.embeddingTextMode);
        plan.contextualDowngraded += 1;
        plan.reembed.push({ id, cleaned: input.text, chars: input.text.length, mode: input.mode });
        plan.cleanedChars += input.text.length;
      }
      continue;
    }
    const removed = [];
    const cleaned = cleanTextForEmbedding(text, {
      stripSpeaker: cleanOpts.stripSpeaker === true,
      onRule: (rule, fragment) => {
        plan.rules[rule] = (plan.rules[rule] || 0) + 1;
        removed.push({ rule, fragment: maskFragment(rule, fragment) });
      },
    });
    if (cleaned === text) {
      plan.modeOnly.push(id);
    } else if (!cleaned.trim()) {
      plan.envelopeOnly.push(id);
    } else {
      plan.reembed.push({ id, cleaned, chars: cleaned.length });
      plan.cleanedChars += cleaned.length;
      if (plan.examples.length < EXAMPLE_LIMIT) {
        plan.examples.push({ id: id.slice(0, 8), charsBefore: text.length, charsAfter: cleaned.length, removed: removed.slice(0, 6) });
      }
    }
  }
  return plan;
}

function defaultGatewayState() {
  const { processes, unreadable, ...state } = detectGatewayRunning();
  return { ...state, processes: processes.map(({ pid }) => Number(pid)), unreadableProcesses: unreadable };
}

function versionAtLeast(version, min) {
  const parts = String(version || "").split(/[.-]/).slice(0, 3).map((p) => Number(p));
  if (parts.length < 3 || parts.some((p) => !Number.isFinite(p))) return false;
  for (let i = 0; i < 3; i += 1) {
    if (parts[i] > min[i]) return true;
    if (parts[i] < min[i]) return false;
  }
  return true;
}

function readLivePluginVersion(openclawHome) {
  const file = join(openclawHome, "extensions", "memory-lancedb-namespaced", "package.json");
  try {
    return JSON.parse(readFileSync(file, "utf8")).version || "";
  } catch (err) {
    return `unreadable: ${redactError(err).message}`;
  }
}

function lanceVersions(dir) {
  return existsSync(dir) ? readdirSync(dir).sort() : null;
}

/** Zahl und Hash einer Liste von LanceDB-Versionsdateien (Checkpoint-Vergleich beim Fortsetzen). */
function versionStateOf(list) {
  const sorted = [...list].sort();
  return { count: sorted.length, sha256: sha256(sorted.join("\n")) };
}

/**
 * Prüft, dass der Snapshot (Layout von scripts/backup-snapshot.sh) dieselben
 * LanceDB-Versionen der Tabelle enthält wie live — bei gestopptem Gateway der
 * Beweis, dass er aktuell ist. Beim Fortsetzen eines unfertigen Laufs
 * (allowSuperset) genügt es, dass live alle Versionen des Snapshots enthält;
 * dass die zusätzlichen von diesem Lauf stammen, prüft runAgent vorher am
 * Versionsstand im Checkpoint.
 */
/**
 * True when `child` lies inside `parent` (or is it), on every platform: a
 * relative path from parent to child that does not leave it. A plain
 * `startsWith(parent + "/")` never matched Windows paths.
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
function isInsideDir(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function verifySnapshot(snapshotDir, { openclawHome, storeRoot, base, agent, isProd, allowSuperset = false, liveVersions = null }) {
  const problems = [];
  if (!existsSync(join(snapshotDir, "manifest.json"))) problems.push("manifest.json missing");
  if (isProd) {
    const snapRoot = join(openclawHome, ".snapshots");
    if (!isInsideDir(snapRoot, snapshotDir)) problems.push(`snapshot must live under ${snapRoot}`);
  }
  const candidates = snapshotWriterRoots(snapshotDir, { writerRoot: base, storeRoot, stateDir: openclawHome });
  const snapAgent = candidates.map((root) => join(root, agent)).find((dir) => existsSync(join(dir, `${TABLE_NAME}.lance`)));
  // liveVersions: dieselbe Liste, die runAgent als Ausgangsstand führt.
  const live = liveVersions || lanceVersions(join(base, agent, `${TABLE_NAME}.lance`, "_versions"));
  const snap = snapAgent ? lanceVersions(join(snapAgent, `${TABLE_NAME}.lance`, "_versions")) : null;
  const identical = Boolean(live && snap) && live.length === snap.length && live.every((v, i) => v === snap[i]);
  // Mengen-Inklusion: die Dateinamen sortieren nicht numerisch ("10…" < "9…").
  const liveSet = new Set(live || []);
  const superset = Boolean(live && snap) && snap.every((v) => liveSet.has(v));
  if (!snapAgent) problems.push(`no ${agent}/${TABLE_NAME}.lance in snapshot`);
  else if (!identical && !(allowSuperset && superset)) problems.push(`LanceDB versions differ (live ${live?.length ?? "-"}, snapshot ${snap?.length ?? "-"})`);
  return {
    snapshot: snapshotDir,
    ok: problems.length === 0,
    problems,
    lanceVersions: { live: live?.length ?? 0, snapshot: snap?.length ?? 0, identical },
    ...(allowSuperset && superset && !identical ? { resumedWithSupersetSnapshot: true } : {}),
  };
}

function loadOpenclawConfig(openclawHome) {
  try {
    const config = readHostConfigFile(openclawHome);
    return config ? { config, error: null } : { config: null, error: "openclaw.json not found" };
  } catch (err) {
    return { config: null, error: `openclaw.json unreadable: ${redactError(err).message}`, unreadable: true };
  }
}

/**
 * Configured workspace of an agent.
 * @param {object} hostConfig Host configuration.
 * @param {string} agentId Agent.
 * @param {string} openclawHome Base for a relative path.
 * @returns {string} Absolute path, empty without a workspace.
 */
export function agentWorkspaceDir(hostConfig, agentId, openclawHome) {
  const own = findHostAgent(hostConfig, agentId)?.workspace;
  const given = own ? null : describeAgents({ stateDir: openclawHome, host: hostConfig ?? {} }).find(({ id, assumed }) => id === hostAgentId(agentId) && !assumed)?.workspace;
  const workspace = [own, given, hostConfig?.agents?.defaults?.workspace].find((value) => typeof value === "string" && value.trim());
  return workspace ? resolveConfiguredPath(workspace.trim(), openclawHome) : "";
}

/**
 * Builds the configured maintenance embedder without a persistent cache.
 * @param {object} pluginConfig
 * @param {{embeddingApiKeyEnv?: string}} options
 * @returns {Promise<object>}
 */
export async function defaultCreateEmbedder(pluginConfig, options) {
  const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const [{ assertScriptEmbeddingSupported, normalizeEmbeddingConfig }, { createEmbeddingProvider }] = await Promise.all([
    import(pathToFileURL(join(pluginDir, "lib", "providers", "config-normalize.js")).href),
    import(pathToFileURL(join(pluginDir, "lib", "providers", "factory.js")).href),
  ]);
  assertScriptEmbeddingSupported(pluginConfig?.embedding, "reembed-clean");
  const normalized = normalizeEmbeddingConfig(pluginConfig?.embedding || {}, {
    acceptNonCommercialLicense: pluginConfig?.modelPreparation?.acceptNonCommercialLicense === true,
  });
  if (options.embeddingApiKeyEnv) {
    normalized.apiKey = undefined;
    normalized.apiKeyEnv = options.embeddingApiKeyEnv;
  }
  // Kein Cache: jeder Text kommt genau einmal vor.
  normalized.embeddingCacheEnabled = false;
  const provider = createEmbeddingProvider(normalized);
  return {
    model: normalized.model || "",
    dimensions: Number(provider.dimensions()),
    identity: provider.identity,
    embedBatch: async (texts) => (typeof provider.embedBatch === "function"
      ? provider.embedBatch(texts, 3, { purpose: "reembedding" })
      : Promise.all(texts.map((t) => provider.embedPassage(t, { purpose: "reembedding" })))),
    shutdown: async () => provider.shutdown?.(),
  };
}

function readCheckpoint(path) {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, JSON.stringify(value, jsonReplacer, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
  });
}

function sleep(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

function quantiles(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  const round = (v) => Math.round(v * 10_000) / 10_000;
  return { n: sorted.length, min: round(sorted[0]), p10: round(at(0.1)), median: round(at(0.5)), max: round(sorted[sorted.length - 1]) };
}

const rowIdList = (ids) => ids.map((id) => `'${safeRowId(id)}'`).join(",");

async function readRowsByIds(table, ids) {
  if (ids.length === 0) return [];
  return table.query().where(`id IN (${rowIdList(ids)})`).toArray();
}

/**
 * Ids to write that stand in more than one row, of any status. The writes find
 * their rows by id: they would hit the other row with its own text too.
 */
async function duplicateIdsOf(table, ids) {
  const counts = new Map(ids.map((id) => [id, 0]));
  for (const { id } of await table.query().select(["id"]).toArray()) if (counts.has(id)) counts.set(id, counts.get(id) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([id]) => id);
}

/** Zeilen mit contextual-Etikett ohne gespeicherten Kontextkopf (Rest nach dem Lauf). */
async function countContextualWithoutHeader(table, status, hasHeaderColumn, contextualList) {
  const parts = [`embeddingTextMode IN (${contextualList})`];
  if (hasHeaderColumn) parts.push("(embeddingContextHeader = '' OR embeddingContextHeader IS NULL)");
  if (status === "active") parts.push("status = 'active'");
  return table.countRows(parts.join(" AND "));
}

/**
 * Bearbeitet einen Agenten (Probelauf oder Anwendung).
 * @returns {Promise<object>} Bericht
 */
async function runAgent(agent, ctx) {
  const { options, runtime, lancedb, cleanCfg, textMode, openclawHome, base, outDir, pluginConfig, hostConfig } = ctx;
  const storeRoot = configuredStoreRoot(pluginConfig, openclawHome);
  // Stopp-Zustand des ganzen Laufs (runCli): ein Signal gilt für alle Agenten.
  const stop = ctx.stop || { signal: null };
  const now = runtime.now ? runtime.now() : Date.now();
  const report = {
    agent,
    mode: options.apply ? "apply" : "dry-run",
    textMode,
    stripSpeaker: cleanCfg.stripSpeaker,
    statusFilter: options.status,
    startedAt: new Date(now).toISOString(),
    preconditions: {},
    counts: {},
  };
  const agentDir = resolveInside(base, agent);
  const isProd = (() => {
    return [openclawHome, storeRoot].some((root) => isInsideDir(existsSync(root) ? realpathSync(root) : root, agentDir));
  })();
  report.preconditions.productionPath = isProd;
  if (!existsSync(join(agentDir, `${TABLE_NAME}.lance`))) throw new Error(`no ${TABLE_NAME} table for agent ${agent}`);
  const db = await lancedb.connect(agentDir);
  const table = await db.openTable(TABLE_NAME);
  const schema = await table.schema();
  const fieldNames = new Set(schema.fields.map((f) => f.name));
  const vectorField = schema.fields.find((f) => f.name === "vector");
  const tableDims = Number(vectorField?.type?.listSize);
  const hasModeColumn = fieldNames.has("embeddingTextMode");
  report.preconditions.table = { dims: tableDims, hasModeColumn, rows: await table.countRows() };

  const where = [];
  if (options.status === "active") where.push("status = 'active'");
  const contextualList = CONTEXTUAL_EMBEDDING_TEXT_MODES.map((mode) => `'${mode}'`).join(",");
  const hasHeaderColumn = fieldNames.has("embeddingContextHeader");
  const includeContextual = options.includeContextual === true && hasModeColumn;
  if (hasModeColumn) where.push(includeContextual ? `embeddingTextMode IN ('raw',${contextualList})` : "embeddingTextMode = 'raw'");
  const selectCols = ["id", "text"];
  if (includeContextual) selectCols.push("embeddingTextMode");
  if (includeContextual && hasHeaderColumn) selectCols.push("embeddingContextHeader");
  let query = table.query().select(selectCols);
  if (where.length) query = query.where(where.join(" AND "));
  const rows = await query.toArray();
  const plan = planCleanReembed(rows, cleanCfg);
  const limited = options.maxRows != null ? plan.reembed.slice(0, options.maxRows) : plan.reembed;
  const tokens = Math.ceil(plan.cleanedChars / CHARS_PER_TOKEN);
  const limitedTokens = Math.ceil(limited.reduce((s, r) => s + r.chars, 0) / CHARS_PER_TOKEN);
  const model = pluginConfig?.embedding?.model || "";
  const price = PRICE_PER_MILLION[model];
  report.counts = {
    selected: rows.length,
    reembed: plan.reembed.length,
    reembedThisRun: limited.length,
    modeOnly: plan.modeOnly.length,
    envelopeOnly: plan.envelopeOnly.length,
    invalidId: plan.invalidId,
    ...(includeContextual ? { contextualKept: plan.contextualKept, contextualDowngraded: plan.contextualDowngraded } : {}),
  };
  report.rules = plan.rules;
  report.estimate = {
    model: model || "(plugin default)",
    tokens,
    tokensThisRun: limitedTokens,
    requests: Math.ceil(limited.length / options.batchSize),
    usd: price != null ? Math.round(tokens * price / 100) / 10_000 : null,
    usdThisRun: price != null ? Math.round(limitedTokens * price / 100) / 10_000 : null,
    note: "tokens ≈ cleaned chars / 3.5",
  };
  report.examples = plan.examples;
  const duplicateIds = await duplicateIdsOf(table, [...plan.modeOnly, ...plan.reembed.map((r) => r.id)]);
  if (duplicateIds.length > 0) report.preconditions.duplicateIds = duplicateIds;
  if (!options.apply) {
    report.preconditions.modeColumn = hasModeColumn ? "present" : "missing (plugin 7.20.10 adds it at its first start; --apply refuses without --add-column)";
    return report;
  }

  // ═══ APPLY ═════════════════════════════════════════════════════════════
  if (duplicateIds.length > 0) {
    throw new Error(`${duplicateIds.length} id(s) to write stand in more than one row (${duplicateIds.slice(0, 10).join(", ")}${duplicateIds.length > 10 ? ", …" : ""}); nothing written. `
      + "scripts/dedupe-memory-ids.mjs --apply repairs pairs of two active rows; it lists the others with their status and leaves them, which row stays must be decided by hand");
  }
  const gateway = (runtime.gatewayState || defaultGatewayState)();
  report.preconditions.gateway = gateway;
  if (gateway.running && isProd) throw new Error(gatewayRefusal(gateway));
  if (gateway.running && !options.allowRunningGateway) throw new Error(`${gatewayRefusal(gateway)}, or pass --allow-running-gateway for a copy outside the OpenClaw home`);
  if (isProd) {
    const liveVersion = (runtime.livePluginVersion || readLivePluginVersion)(openclawHome);
    report.preconditions.livePluginVersion = liveVersion;
    if (!versionAtLeast(liveVersion, MIN_PLUGIN_VERSION)) throw new Error(`live plugin ${liveVersion || "unknown"} is older than 7.20.10 — deploy first (older versions cannot write rows with embeddingTextMode)`);
    if (!options.snapshot) throw new Error("production apply requires --snapshot <dir> from scripts/backup-snapshot.sh taken after the gateway stopped");
  }
  // Checkpoint vor dem Snapshot-Abgleich lesen: ein unfertiger Lauf (Abbruch
  // oder --max-rows) hat seit dem Snapshot selbst Versionen geschrieben.
  const tablePath = join(agentDir, `${TABLE_NAME}.lance`);
  const versionsDir = join(tablePath, "_versions");
  const checkpointPath = join(outDir, `${agent}.checkpoint.json`);
  const previous = readCheckpoint(checkpointPath);
  const resuming = Boolean(previous && previous.done !== true);
  if (resuming) {
    if (previous.textMode !== textMode || previous.statusFilter !== options.status || (previous.table && previous.table !== tablePath)) {
      throw new Error(`unfinished checkpoint uses ${previous.textMode}/${previous.statusFilter} on ${previous.table || "?"}; finish it with the same settings or move ${checkpointPath} away`);
    }
    report.resumedFrom = previous.updatedAt;
  }
  // Fortsetzen mit demselben Snapshot: live muss genau den Versionsstand nach
  // dem letzten eigenen Schreibzugriff haben. Sonst hat jemand anderes
  // geschrieben (Gateway zwischen zwei Teilläufen) oder ein Block wurde hart
  // abgebrochen — ein Rollback auf den alten Snapshot verlöre dann Daten.
  const sameSnapshot = resuming && (previous.snapshot || null) === (options.snapshot || null);
  // Ausgangsstand für Fortsetzen, Snapshot-Abgleich und die Buchführung unten.
  const startVersions = lanceVersions(versionsDir) || [];
  if (sameSnapshot) {
    const live = versionStateOf(startVersions);
    const recorded = previous.lanceVersions;
    if (!recorded || recorded.count !== live.count || recorded.sha256 !== live.sha256) {
      throw new Error(`table changed since the last checkpoint (live ${live.count} versions, checkpoint ${recorded?.count ?? "none"}): another writer or an interrupted write; take a fresh snapshot (scripts/backup-snapshot.sh, gateway stopped) and run again with it${options.snapshot ? "" : `, or move ${checkpointPath} away`}`);
    }
  }
  if (options.snapshot) {
    // Mehr Versionen als der Snapshot nur beim Fortsetzen mit genau dem Snapshot,
    // der vor dem ersten Teil des Laufs geprüft wurde; ein anderer (frischer)
    // Snapshot muss live genau entsprechen und wird die neue Basis.
    const snap = verifySnapshot(options.snapshot, { openclawHome, storeRoot, base, agent, isProd, allowSuperset: sameSnapshot, liveVersions: startVersions });
    report.preconditions.snapshot = snap;
    if (!snap.ok) throw new Error(`snapshot does not match the current state: ${snap.problems.join("; ")}`);
  }
  const workspaceDir = options.workspaceDir || agentWorkspaceDir(hostConfig, agent, openclawHome);
  if (!workspaceDir || !existsSync(workspaceDir)) throw new Error("no workspace directory for the audit log; pass --workspace-dir");
  report.preconditions.auditLog = join(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");

  if (previous && !resuming) {
    renameSync(checkpointPath, `${checkpointPath}.${String(previous.updatedAt || "done").replace(/[^0-9A-Za-z]/g, "")}`);
  }
  const checkpoint = resuming ? previous : {
    version: 2, agent, table: tablePath, textMode, stripSpeaker: cleanCfg.stripSpeaker, snapshot: options.snapshot || null,
    statusFilter: options.status, startedAt: new Date(now).toISOString(), batches: 0, rowsReembedded: 0, rowsModeOnly: 0, providerCalls: 0, done: false,
  };
  if (resuming && !sameSnapshot) {
    checkpoint.snapshot = options.snapshot || null;
    report.preconditions.rebasedOnSnapshot = true;
  }
  checkpoint.version = 2;

  // Erwarteter Versionsstand, fortgeschrieben statt von der Platte gelesen.
  // Bis hierher las saveCheckpoint den Stand nach jedem Block neu ein: ein
  // fremder Schreiber mitten im Lauf (Gateway gestartet, Cron-Neustart) landete
  // so als "eigener" Stand im Checkpoint, der nächste Lauf mit demselben
  // Snapshot wurde angenommen, ein Rollback verlöre die fremden Zeilen.
  // LanceDB legt je Schreibzugriff (update, auch ohne Treffer, mergeInsert,
  // addColumns) genau eine Versionsdatei an; eine fremde Datei erscheint auch
  // dann, wenn das eigene Tabellen-Handle die Version nicht sieht. Fehlende
  // Dateien sind erlaubt: Aufräumen alter Manifeste ändert keine Daten.
  let knownVersions = startVersions;
  const unknownVersions = (live) => {
    const known = new Set(knownVersions);
    return live.filter((v) => !known.has(v));
  };
  const freshSnapshotHint = "take a fresh snapshot (scripts/backup-snapshot.sh, gateway stopped) and run again with it";
  const assertOwnVersions = (when) => {
    const live = lanceVersions(versionsDir) || [];
    const unknown = unknownVersions(live);
    if (unknown.length > 0) throw new Error(`table changed outside this run ${when} (${unknown.length} unknown version file(s)): another writer; ${freshSnapshotHint}`);
    knownVersions = live;
  };
  // Gateway-Status vor jedem Block erneut: gestartet wird er womöglich erst
  // mitten im Lauf (protect-Cron, Restart=always, zweite Sitzung).
  const assertGatewayStopped = (when) => {
    const state = (runtime.gatewayState || defaultGatewayState)();
    if (state.running && (isProd || !options.allowRunningGateway)) {
      throw new Error(`gateway started during the run or its state became unreadable (${describeGateway(state)}) ${when}; stop it, ${freshSnapshotHint}`);
    }
  };
  const ownWrite = async (label, write) => {
    assertGatewayStopped(`before ${label}`);
    assertOwnVersions(`before ${label}`);
    const result = await write();
    const live = lanceVersions(versionsDir) || [];
    const added = unknownVersions(live);
    // Mehr als eine neue Datei: ein fremder Schreiber zwischen Prüfung und
    // Commit. Der Stand wird nicht übernommen, der Checkpoint bleibt davor.
    if (added.length !== 1) throw new Error(`${label} added ${added.length} version files instead of 1: another writer during the write; ${freshSnapshotHint}`);
    knownVersions = live;
    return result;
  };
  // Der Checkpoint hält immer den letzten eigenen, geprüften Stand.
  const saveCheckpoint = () => {
    checkpoint.lanceVersions = versionStateOf(knownVersions);
    checkpoint.updatedAt = new Date((runtime.now ? runtime.now() : Date.now())).toISOString();
    writeJson(checkpointPath, checkpoint);
  };

  const audit = (entry) => {
    const full = { source: "reembed-clean", event: "reembed-clean", agentId: agent, textMode, statusFilter: options.status, snapshot: options.snapshot || null, timestamp: new Date().toISOString(), ...entry };
    const ok = appendDestructiveOpLog(workspaceDir, full);
    if (!ok) throw new Error(`audit log write failed (${entry.result})`);
  };

  let embedder = null;
  const rowsBefore = report.preconditions.table.rows;
  const cosines = [];
  const progress = { reembedded: 0, modeOnly: 0, providerCalls: 0 };
  // Ctrl-C/SIGTERM (Handler in runCli): den laufenden Block zu Ende bringen,
  // dann über den catch-Zweig "failed" und den Checkpoint schreiben.
  const checkStop = () => {
    if (stop.signal) throw new Error(`interrupted by ${stop.signal}; stopped after the last complete block`);
  };
  // Ein Signal während der Vorprüfungen: diesen Agenten gar nicht beginnen.
  checkStop();
  audit({ result: "started", planned: report.counts, estimate: report.estimate });
  try {
    // Checkpoint vor dem ersten Schreibzugriff: ein harter Abbruch im ersten
    // Block lässt sonst keinen Stand zurück, an dem ein Neustart prüfen kann.
    assertOwnVersions("before the first write");
    saveCheckpoint();
    if (!hasModeColumn) {
      if (!options.addColumn) throw new Error("column embeddingTextMode is missing — start plugin 7.20.10 once or pass --add-column");
      await ownWrite("addColumns", () => table.addColumns([{ name: "embeddingTextMode", valueSql: "'raw'" }]));
      report.preconditions.modeColumn = "added";
      saveCheckpoint();
    }

    // Provider vor dem ersten Schreibzugriff prüfen (Dimension der Tabelle).
    if (limited.length > 0) {
      embedder = await (runtime.createEmbedder || defaultCreateEmbedder)(pluginConfig, options);
      report.preconditions.embedder = { model: embedder.model || model, dimensions: embedder.dimensions };
      if (embedder.dimensions !== tableDims) throw new Error(`embedding dimensions ${embedder.dimensions} do not match the table (${tableDims})`);
    }

    // 1. Nur Modus: Texte, an denen die Bereinigung nichts ändert.
    for (let i = 0; i < plan.modeOnly.length; i += MODE_ONLY_CHUNK) {
      checkStop();
      const ids = plan.modeOnly.slice(i, i + MODE_ONLY_CHUNK);
      const before = new Map((await readRowsByIds(table, ids)).map((r) => [r.id, rowFingerprint(r, { withVector: true })]));
      const list = ids.map((id) => `'${safeRowId(id)}'`).join(",");
      await ownWrite("mode update", () => table.update({ where: `embeddingTextMode = 'raw' AND id IN (${list})`, values: { embeddingTextMode: textMode } }));
      const after = await readRowsByIds(table, ids);
      for (const row of after) {
        if (row.embeddingTextMode !== textMode) throw new Error(`mode not set for ${row.id}`);
        if (before.get(row.id) !== rowFingerprint(row, { withVector: true })) throw new Error(`row changed beyond embeddingTextMode: ${row.id}`);
      }
      progress.modeOnly += after.length;
      checkpoint.rowsModeOnly += after.length;
      checkpoint.batches += 1;
      saveCheckpoint();
    }

    // 2. Neu einbetten.
    for (let i = 0; i < limited.length; i += options.batchSize) {
      checkStop();
      const batch = limited.slice(i, i + options.batchSize);
      const ids = batch.map((r) => r.id);
      const beforeRows = new Map((await readRowsByIds(table, ids)).map((r) => [r.id, r]));
      const vectors = await embedder.embedBatch(batch.map((r) => r.cleaned));
      progress.providerCalls += 1;
      checkpoint.providerCalls += 1;
      if (!Array.isArray(vectors) || vectors.length !== batch.length) throw new Error("embedding batch result mismatch");
      const updates = batch.map((r, j) => {
        const vector = toArray(vectors[j]);
        if (!vector || vector.length !== tableDims || vector.some((v) => !Number.isFinite(v)) || vector.every((v) => v === 0)) {
          throw new Error(`invalid vector for ${r.id}`);
        }
        return { id: r.id, vector, embeddingTextMode: r.mode || textMode };
      });
      const expectedModes = new Map(batch.map((r) => [r.id, r.mode || textMode]));
      // Kosinus alt/neu vor dem Schreiben: Vektoren aus einem fremden Raum
      // (falsches Modell, OPENAI_BASE_URL in der Shell) bei gleicher Dimension
      // liegen um 0. Geprüft wird der Median über alle Blöcke dieses Laufs
      // einschließlich des neuen, also schon vor dem ersten Schreiben.
      const blockCosines = [];
      for (const update of updates) {
        const oldVector = toArray(beforeRows.get(update.id)?.vector);
        if (oldVector && oldVector.length === update.vector.length) blockCosines.push(cosine(oldVector, update.vector));
      }
      if (options.minCosine > 0 && blockCosines.length > 0) {
        const median = quantiles([...cosines, ...blockCosines]).median;
        if (median < options.minCosine) {
          throw new Error(`old/new cosine median ${median} is below --min-cosine ${options.minCosine}; wrong embedding model or endpoint? This block was not written`);
        }
      }
      checkStop();
      const data = await mergeDataWithFullSchema(table, await table.schema(), updates, ["vector", "embeddingTextMode"], rowIdList);
      const result = await ownWrite("block write", () => table.mergeInsert("id").whenMatchedUpdateAll().execute(data));
      if (Number(result?.numInsertedRows || 0) !== 0) throw new Error("merge inserted rows — aborting");
      const afterRows = await readRowsByIds(table, ids);
      for (const row of afterRows) {
        const old = beforeRows.get(row.id);
        if (!old) throw new Error(`row ${row.id} appeared during the run`);
        if (rowFingerprint(old) !== rowFingerprint(row)) throw new Error(`row changed beyond vector/embeddingTextMode: ${row.id}`);
        if (row.embeddingTextMode !== expectedModes.get(row.id)) throw new Error(`mode not set for ${row.id}`);
        const newVector = toArray(row.vector);
        if (!newVector || newVector.length !== tableDims) throw new Error(`vector missing after write: ${row.id}`);
      }
      if (afterRows.length !== batch.length) throw new Error(`readback count ${afterRows.length} != ${batch.length}`);
      cosines.push(...blockCosines);
      progress.reembedded += batch.length;
      checkpoint.rowsReembedded += batch.length;
      checkpoint.batches += 1;
      saveCheckpoint();
      if (i + options.batchSize < limited.length) await sleep(options.minIntervalMs);
    }

    // 3. Prüfung.
    const rowsAfter = await table.countRows();
    const nullVectors = await table.countRows("vector IS NULL");
    const remainingRaw = await table.countRows(options.status === "active" ? "status = 'active' AND embeddingTextMode = 'raw'" : "embeddingTextMode = 'raw'");
    report.verification = {
      rowsBefore,
      rowsAfter,
      nullVectors,
      remainingRaw,
      // Zeilen mit contextual-Etikett (r.mode) waren nie 'raw', außer sie enden dort.
      expectedRemainingRaw: plan.envelopeOnly.length + plan.invalidId
        + plan.reembed.slice(limited.length).filter((r) => !r.mode).length
        + limited.filter((r) => r.mode === "raw").length,
      ...(includeContextual
        ? { remainingContextualWithoutHeader: await countContextualWithoutHeader(table, options.status, hasHeaderColumn, contextualList) }
        : {}),
      cosineOldNew: quantiles(cosines),
      minCosine: options.minCosine,
    };
    if (rowsAfter !== rowsBefore) throw new Error(`row count changed: ${rowsBefore} → ${rowsAfter}`);
    if (nullVectors !== 0) throw new Error(`${nullVectors} rows without vector`);
    const complete = plan.reembed.length === limited.length;
    // Kompaktieren erst, wenn alles durch ist: zwischen Teilläufen würde
    // optimize() die Versionen umschichten, auf die der Snapshot-Abgleich baut.
    if (options.optimize && complete) {
      checkStop();
      assertGatewayStopped("before optimize");
      assertOwnVersions("before optimize");
      const stats = await table.optimize();
      report.optimize = { fragmentsRemoved: Number(stats?.compaction?.fragmentsRemoved || 0), fragmentsAdded: Number(stats?.compaction?.fragmentsAdded || 0) };
      const rowsAfterOptimize = await table.countRows();
      if (rowsAfterOptimize !== rowsBefore) throw new Error(`row count changed by optimize: ${rowsBefore} → ${rowsAfterOptimize}`);
      // optimize() legt je nach Lage mehrere Versionen an (Kompaktierung,
      // Index); ihre Zahl ist nicht vorhersagbar. Übernommen erst nach der
      // Zeilenprüfung; danach ist der Lauf fertig (done) und wird nie
      // fortgesetzt. Scheitert etwas davor, bleibt der Stand vor optimize().
      knownVersions = lanceVersions(versionsDir) || [];
    }
    assertGatewayStopped("before commit");
    assertOwnVersions("before commit");
    checkpoint.done = complete;
    saveCheckpoint();
    report.progress = progress;
    audit({ result: "committed", progress, verification: report.verification });
    return report;
  } catch (error) {
    report.progress = progress;
    let written = false;
    try {
      written = appendDestructiveOpLog(workspaceDir, { source: "reembed-clean", event: "reembed-clean", agentId: agent, textMode, result: "failed", error: redactError(error).message.slice(0, 500), progress, timestamp: new Date().toISOString() });
    } catch (auditError) {
      process.stderr.write(`reembed-clean: failed-audit write threw: ${redactError(auditError).message}\n`);
    }
    if (!written) process.stderr.write("reembed-clean: audit entry 'failed' not written\n");
    try {
      // Der letzte eigene, geprüfte Stand — nie der Stand auf der Platte: hat
      // ein fremder Schreiber oder ein abgebrochener Schreibzugriff etwas
      // hinterlassen, verlangt der Neustart einen frischen Snapshot.
      saveCheckpoint();
    } catch (cpError) {
      process.stderr.write(`reembed-clean: checkpoint write failed: ${redactError(cpError).message}\n`);
    }
    error.report = report;
    throw error;
  } finally {
    if (embedder?.shutdown) {
      try {
        await embedder.shutdown();
      } catch (shutdownError) {
        process.stderr.write(`reembed-clean: embedder shutdown failed: ${redactError(shutdownError).message}\n`);
      }
    }
  }
}

function summaryLine(r) {
  const c = r.counts;
  const est = r.estimate;
  const parts = [
    `${r.agent} ${r.mode}: selected=${c.selected} reembed=${c.reembed}${c.reembedThisRun !== c.reembed ? ` (this run ${c.reembedThisRun})` : ""} modeOnly=${c.modeOnly} envelopeOnly=${c.envelopeOnly} invalidId=${c.invalidId}`,
    `tokens≈${est.tokens}${est.usd != null ? ` (~$${est.usd})` : ""} requests=${est.requests} mode=${r.textMode}`,
  ];
  const duplicates = r.preconditions.duplicateIds?.length;
  if (duplicates) parts.push(`duplicateIds=${duplicates} (--apply refuses, see scripts/dedupe-memory-ids.mjs)`);
  if (r.verification) parts.push(`rows ${r.verification.rowsBefore}→${r.verification.rowsAfter} remainingRaw=${r.verification.remainingRaw} cosine=${JSON.stringify(r.verification.cosineOldNew)}`);
  return parts.join(" | ");
}

/**
 * CLI mit injizierbaren Abhängigkeiten (Tests: Fake-Embedder, Gateway-Status).
 * @param {string[]} argv
 * @param {{stdout?: object, stderr?: object, createEmbedder?: Function, gatewayState?: Function,
 *   livePluginVersion?: Function, now?: Function, lancedb?: object,
 *   signals?: import("node:events").EventEmitter}} [runtime]
 *   signals: Quelle für SIGINT/SIGTERM (Standard process), in Tests ein
 *   EventEmitter. Bei --apply beendet das erste Signal den laufenden Block und
 *   den ganzen Lauf (übrige Agenten "skipped: interrupted"), das zweite sofort.
 * @returns {Promise<number>} Exit-Code (1 auch nach einem Signal)
 */
export async function runCli(argv, runtime = {}) {
  const stdout = runtime.stdout || process.stdout;
  const stderr = runtime.stderr || process.stderr;
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`reembed-clean usage error: ${redactError(error).message}\n`);
    return 2;
  }
  const openclawHome = options.openclawHome || openclawStateDir();
  const { config, error: configError, unreadable } = loadOpenclawConfig(openclawHome);
  const pluginConfig = config?.plugins?.entries?.["memory-lancedb-namespaced"]?.config || {};
  if (configError && ((options.apply && !runtime.createEmbedder) || (unreadable && !options.base))) {
    stderr.write(`reembed-clean failed: ${configError}\n`);
    return 1;
  }
  const base = options.base || resolvePromotionDbRoot(pluginConfig, openclawHome);
  // Between the generations the folder would pass for one that nobody uses.
  const beside = !options.base && pluginConfig?.reembedding?.activeGeneration ? configuredStoreRoot(pluginConfig, openclawHome) : base;
  const outDir = options.out || join(dirname(beside), "reembed-clean");
  const configured = resolveEmbeddingCleanTextConfig(pluginConfig?.embedding?.cleanText);
  const cleanCfg = { enabled: configured.enabled, stripSpeaker: options.stripSpeaker ?? configured.stripSpeaker };
  const textMode = embeddingTextModeFor(cleanCfg);
  if (textMode === "raw") {
    stderr.write("reembed-clean: embedding.cleanText.enabled is false — nothing to do\n");
    return 1;
  }
  const lancedb = runtime.lancedb || await import("@lancedb/lancedb");
  const reports = [];
  let code = 0;
  // Ctrl-C/SIGTERM gelten für den ganzen Lauf, nicht je Agent: mit Handlern je
  // Agent beendete ein Signal nur den laufenden Agenten, die übrigen --agent liefen
  // danach komplett (Provider-Aufrufe, Schreibzugriffe), und ein zweites
  // Signal galt im nächsten Agenten wieder als erstes. Nur bei --apply; der
  // Probelauf schreibt nichts und endet beim Signal wie gewohnt sofort.
  const stop = { signal: null };
  const signals = runtime.signals || process;
  const handlers = {};
  const detachSignals = () => {
    for (const [sig, handler] of Object.entries(handlers)) signals.removeListener(sig, handler);
  };
  if (options.apply) {
    for (const sig of ["SIGINT", "SIGTERM"]) {
      handlers[sig] = () => {
        if (stop.signal) {
          // Zweites Signal: Handler weg, das Signal erneut auslösen → Standardverhalten.
          detachSignals();
          if (signals === process) process.kill(process.pid, sig);
          return;
        }
        stop.signal = sig;
        stderr.write(`reembed-clean: ${sig} received, stopping after the current block; no further agent is started (again to stop at once)\n`);
      };
      signals.on(sig, handlers[sig]);
    }
  }
  try {
    for (const [index, agent] of options.agents.entries()) {
      try {
        const report = await runAgent(agent, { options, runtime, lancedb, cleanCfg, textMode, openclawHome, base, outDir, pluginConfig, hostConfig: config, stop });
        reports.push(report);
      } catch (error) {
        code = 1;
        const report = error.report || { agent };
        report.error = redactError(error).message;
        reports.push(report);
        stderr.write(`reembed-clean ${agent} failed: ${report.error}\n`);
      }
      if (stop.signal) {
        const rest = options.agents.slice(index + 1);
        for (const skipped of rest) {
          reports.push({ agent: skipped, skipped: "interrupted", error: `skipped (interrupted by ${stop.signal})` });
        }
        if (rest.length > 0) stderr.write(`reembed-clean: ${stop.signal} — skipped ${rest.join(", ")}\n`);
        code = 1;
        break;
      }
    }
  } finally {
    detachSignals();
  }
  if (options.apply) {
    try {
      const stamp = new Date((runtime.now ? runtime.now() : Date.now())).toISOString().replace(/[:.]/g, "-");
      writeJson(join(outDir, `report-${stamp}.json`), reports);
    } catch (error) {
      code = 1;
      stderr.write(`reembed-clean: report write failed: ${redactError(error).message}\n`);
    }
  }
  if (options.json) stdout.write(`${JSON.stringify(reports, jsonReplacer, 2)}\n`);
  else for (const r of reports) if (r.counts) stdout.write(`${summaryLine(r)}\n`);
  return code;
}

if (isMain(import.meta.url)) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`reembed-clean fatal: ${redactError(error).message}\n`);
    process.exitCode = 1;
  });
}
