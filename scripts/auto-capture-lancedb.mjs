#!/usr/bin/env node
/**
 * auto-capture-lancedb.mjs — Cron-basierter Auto-Capture für memory-lancedb-namespaced
 * Liest die neuesten Session-Nachrichten der drei Hauptagenten und speichert sie in LanceDB.
 *
 * Cron: alle 5 Minuten
 * Usage: OPENAI_API_KEY=... node auto-capture-lancedb.mjs
 *
 * v2.2.0: Gruppen-Erkennung + Sender-Attribution + saubere Textextraktion
 */

import {
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolveInside, safeAgentId, safeUuid, sqlString } from "../lib/sql-safety.js";
import { withTrueDistances } from "../lib/score.js";
import { decideEpistemicStatusForCapture } from "../lib/epistemic-capture.js";
import { readEpistemicCutoff } from "../lib/epistemic-cutoff.js";
import { hostAgentId } from "../lib/featureModels.js";
import { GROUP_SPEAKER_FIELDS, groupSpeakerBody } from "../lib/group-speaker-context.js";
import { sourceMessageIdForCapture } from "../lib/source-message-id.js";
import { assertCardWriteAllowed } from "../lib/tombstone-write-guard.js";
import { configuredStoreRoot, configuredWriterRoot, openclawStateDir, readHostConfigFile } from "../lib/store-location.js";
import { embeddingIdentity, identityId } from "../lib/providers/embedding-identity.js";
import { embeddingFingerprintFromNormalizedConfig } from "../lib/reembedding/runtime-config.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { describeAgents } from "./lib/installer-config.mjs";
import { parseScriptArgs } from "./lib/cli-args.mjs";
import { isMain } from "./lib/is-main.mjs";

// ─── Config ─────────────────────────────────────────────────────────────────
// Operator-local fallback agents. Keep personal IDs out of the public repo.
// Override with PLUR1BUS_AGENTS env var, e.g. PLUR1BUS_AGENTS='main,agent-a,agent-b'
const FALLBACK_AGENTS = (process.env.PLUR1BUS_AGENTS || "")
  .split(",")
  .map(s => s.trim())
  .filter(Boolean);
const BASE = openclawStateDir();
const AGENTS_DIR = join(BASE, "agents");
const STATE_DIR = join(BASE, ".auto-capture-state");
const MAX_TEXT_LEN = 15000;
const DUPLICATE_THRESHOLD = 0.95;
const SUMMARY_MAX_WORDS = 150;
const MIN_TEXT_LEN = 10;
const CHECKPOINT_FINGERPRINT_WINDOW = 2048;
const CHECKPOINT_STATE_VERSION = 2;
const EMBED_RETRY_BASE_MS = 5 * 60_000;
const EMBED_RETRY_MAX_MS = 24 * 3_600_000;
const PLUGIN_DIR = process.env.PLUR1BUS_PLUGIN_DIR || join(BASE, "extensions", "memory-lancedb-namespaced");

let distanceToScore;
let categorizeMemory;

// ─── Injected-Context-Filter (verhindert Re-Capture von PLUR1BUS-Blöcken) ───
const INJECTED_CONTEXT_RE = /<\/?plur1bus-recall|<\/?plur1bus-start-notice|PLUR1BUS — Make your agent yours|<\/?relevant-memories|<\/?knowledge-update-reminder|<\/?adaptive-learning|RECALL SAFETY RULES|capturedBy"\s*:\s*"agent_end_capture|embeddingStatus"\s*:\s*"pending|plur1bus internal classify-recent|critical-memory-classifier|TTS-STATUS|\[cron:|heartbeat_ok|Reference UTC:|Current time:|You are a memory search agent|memory search agent\. Another model|bounded search query|Use only the available memory tools|Conversation info \(untrusted metadata\)|"chat_id"\s*:\s*"telegram:|"message_id"\s*:\s*"|"sender_id"\s*:/i;

function isInjectedContextText(text) {
  if (!text || typeof text !== "string") return false;
  return INJECTED_CONTEXT_RE.test(text);
}

// ─── Agent Discovery ─────────────────────────────────────────────────────────
function discoverAgents(host) {
  if (!host) {
    console.log("[discovery] openclaw.json not found — using fallback");
    return FALLBACK_AGENTS;
  }
  const agents = describeAgents({ stateDir: BASE, host });
  if (agents.every(agent => agent.assumed)) {
    console.log("[discovery] no agents configured — using fallback");
    return FALLBACK_AGENTS;
  }
  return agents.map(agent => agent.id);
}

// ─── Plugin module imports ───────────────────────────────────────────────────
let lancedb;

function importLocalModule(filePath) {
  return import(pathToFileURL(filePath).href);
}

async function importFirstExisting(paths, label) {
  for (const filePath of paths) {
    if (!existsSync(filePath)) continue;
    try {
      return await importLocalModule(filePath);
    } catch (err) {
      console.warn(`[init] ${label} import failed at ${filePath}: ${err.message}`);
    }
  }
  try {
    return await import(label);
  } catch (err) {
    throw new Error(`Unable to import ${label}; set PLUR1BUS_PLUGIN_DIR to the installed plugin directory. (${err.message})`);
  }
}

export async function loadPluginModules(pluginDir = PLUGIN_DIR) {
  const lancedbCandidatePaths = [
    join(pluginDir, "node_modules", "@lancedb", "lancedb", "dist", "index.js"),
    join(pluginDir, "..", "memory-lancedb-stock", "node_modules", "@lancedb", "lancedb", "dist", "index.js"),
  ];
  const [factoryMod, normalizeMod, scoreMod, categorizeMod, lanceMod] = await Promise.all([
    importLocalModule(join(pluginDir, "lib", "providers", "factory.js")),
    importLocalModule(join(pluginDir, "lib", "providers", "config-normalize.js")),
    importLocalModule(join(pluginDir, "lib", "score.js")),
    importLocalModule(join(pluginDir, "lib", "categorize.js")),
    importFirstExisting(lancedbCandidatePaths, "@lancedb/lancedb"),
  ]);
  return {
    createEmbeddingProvider: factoryMod.createEmbeddingProvider,
    normalizeEmbeddingConfig: normalizeMod.normalizeEmbeddingConfig,
    assertScriptEmbeddingSupported: normalizeMod.assertScriptEmbeddingSupported,
    distanceToScore: scoreMod.distanceToScore,
    categorizeMemory: categorizeMod.categorizeMemory,
    lancedb: lanceMod,
  };
}

async function init(pluginDir = PLUGIN_DIR) {
  const modules = await loadPluginModules(pluginDir);
  lancedb = modules.lancedb;
  distanceToScore = modules.distanceToScore;
  categorizeMemory = modules.categorizeMemory;
  return modules;
}

// ─── Embedding ───────────────────────────────────────────────────────────────
export function buildEmbeddingConfig(pluginConfig = {}, env = process.env) {
  const raw = { ...(pluginConfig.embedding || {}) };
  if (env.EMBEDDING_MODEL) {
    raw.model = env.EMBEDDING_MODEL;
    if (raw.provider === "local-transformers") {
      raw.local = { ...(raw.local || {}), model: env.EMBEDDING_MODEL };
    }
  }
  if (raw.provider !== "local-transformers" && !raw.apiKey && !raw.apiKeyEnv) {
    raw.apiKeyEnv = "OPENAI_API_KEY";
  }
  return raw;
}

export function createEmbeddings(modules, pluginConfig) {
  const rawEmbedding = buildEmbeddingConfig(pluginConfig);
  modules.assertScriptEmbeddingSupported?.(rawEmbedding, "auto-capture-lancedb");
  const embeddingConfig = modules.normalizeEmbeddingConfig(rawEmbedding, {
    acceptNonCommercialLicense: pluginConfig.modelPreparation?.acceptNonCommercialLicense === true,
  });
  const provider = modules.createEmbeddingProvider(embeddingConfig);
  const dim = Number(provider.dimensions?.() || embeddingConfig.dimensions || 3072);
  return {
    dim,
    provider,
    /** The vector space, named as the plugin names it. */
    identity: () => embeddingIdentity(embeddingFingerprintFromNormalizedConfig({ ...embeddingConfig, dimensions: dim })),
    async embedBatch(texts, options = {}) {
      const input = (Array.isArray(texts) ? texts : [texts]).map((text) => String(text).slice(0, 8000));
      return provider.embedBatch(input, 3, options);
    },
    async embed(text, options = {}) {
      const [vector] = await this.embedBatch([text], options);
      return vector;
    },
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function generateSummary(text, maxWords) {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  return words.slice(0, maxWords).join(" ") + (words.length > maxWords ? "..." : "");
}

// Extrahiert den eigentlichen User-Text nach allen injizierten Kontext-Blöcken.
// Injizierte Blöcke enden immer mit einem ``` (JSON-Code-Block) gefolgt vom echten Text.
function extractCleanUserText(rawText) {
  // Versuche nach bekannten End-Markern zu schneiden
  const endMarkers = [
    "</knowledge-update-reminder>",
    "</relevant-memories>",
    "</adaptive-learning>",
  ];
  for (const marker of endMarkers) {
    const idx = rawText.lastIndexOf(marker);
    if (idx === -1) continue;
    let rest = rawText.slice(idx + marker.length).trim();
    // Noch vorhandene JSON-Blöcke (Conversation info, Sender) wegschneiden
    rest = rest.replace(/^[\s\S]*?```\s*\n\}\s*\n```\s*/g, "").trim();
    // Einzelne übriggebliebene Code-Blöcke entfernen
    rest = rest.replace(/```json[\s\S]*?```/g, "").trim();
    if (rest.length >= 3) return rest;
  }
  // Fallback: letzter Code-Block-Rest
  const parts = rawText.split("```");
  if (parts.length > 1) {
    const afterLast = parts[parts.length - 1].trim();
    if (afterLast.length >= 3) return afterLast;
  }
  return rawText.trim();
}

// Liest ALLE Messages einer Session (inkl. role="" Metadaten) und extrahiert:
// - isGroup: ob es eine Telegram-Gruppen-Session ist. Ein Lauf liest nur die
//   neuen Zeilen, `knownGroup` nennt die schon früher erkannte Gruppe.
// - groupSubject: Name der Gruppe
// - senderByPosition: Map von Nachrichten-Index zu Sender-Name
function parseSessionContext(messages, knownGroup = null) {
  let isGroup = knownGroup !== null;
  let groupSubject = knownGroup ?? "";
  const senderByPosition = new Map(); // index der nächsten user-Nachricht → sender

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const m = msg.message || msg;
    const role = m.role;
    const content = m.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content.filter(c => c.type === "text").map(c => c.text).join("\n");
    }

    if (!text) continue;

    // Gruppen-Erkennung aus Metadaten-Einträgen (role="" oder role="user" mit inline-Kontext)
    if (/"is_group_chat"\s*:\s*true/.test(text)) isGroup = true;
    const subjMatch = text.match(/"group_subject"\s*:\s*"([^"]+)"/);
    if (subjMatch) groupSubject = subjMatch[1];

    // Sender-Info aus Metadaten extrahieren und der nächsten user-Nachricht zuordnen
    if (role === "" || role === undefined || role === null) {
      const senderMatch = text.match(/"name"\s*:\s*"([^"]+)"/);
      const usernameMatch = text.match(/"username"\s*:\s*"([^"]+)"/);
      if (senderMatch || usernameMatch) {
        // Finde die nächste user-Nachricht nach diesem Metadaten-Eintrag
        for (let j = i + 1; j < messages.length; j++) {
          const nextMsg = messages[j].message || messages[j];
          if (nextMsg.role === "user") {
            const name = senderMatch?.[1] || "";
            const username = usernameMatch?.[1] || "";
            senderByPosition.set(j, { name, username });
            break;
          }
        }
      }
    }

    // Inline-Sender aus user-Nachrichten (wenn Kontext drin steckt)
    if (role === "user") {
      const inlineSender = text.match(/"sender"\s*:\s*"([^"]+)"/);
      const inlineUsername = text.match(/"username"\s*:\s*"([^"]+)"/);
      if ((inlineSender || inlineUsername) && !senderByPosition.has(i)) {
        senderByPosition.set(i, {
          name: inlineSender?.[1] || "",
          username: inlineUsername?.[1] || "",
        });
      }
    }
  }

  return { isGroup, groupSubject, senderByPosition };
}

// Extrahiert Text-Items aus Messages — mit optionalem Gruppen-Kontext.
function extractTexts(messages, sessionCtx = null) {
  const items = [];
  const urlPattern = /https?:\/\/[^\s]{10,}/;
  const { isGroup = false, groupSubject = "", senderByPosition = new Map() } = sessionCtx || {};

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const m = msg.message || msg;
    const role = m.role;
    if (role !== "user" && role !== "assistant") continue;

    const content = m.content;
    let text = "";
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content.filter(c => c.type === "text").map(c => c.text).join("\n");
    }

    if (!text.trim()) continue;

    // Injizierte Kontextblöcke filtern — aber nur wenn der Text AUSSCHLIESSLICH Injektionen ist.
    // Wenn es ein Gruppen-User-Message ist, erst den echten Text extrahieren.
    let cleanedText = text.trim();
    if (role === "user" && isInjectedContextText(cleanedText)) {
      // Versuche den echten User-Text zu retten
      cleanedText = extractCleanUserText(cleanedText);
      if (isInjectedContextText(cleanedText) || cleanedText.length < MIN_TEXT_LEN) continue;
    }

    if (cleanedText.length < MIN_TEXT_LEN) continue;

    // Sender-Attribution für Gruppen-User-Nachrichten
    let prefix = role === "user" ? "User: " : "Assistant: ";
    let senderLabel = "";
    if (isGroup && role === "user") {
      const senderInfo = senderByPosition.get(i);
      if (senderInfo?.name || senderInfo?.username) {
        const name = senderInfo.name || senderInfo.username;
        const uname = senderInfo.username ? ` (@${senderInfo.username})` : "";
        senderLabel = `${name}${uname}`;
        prefix = `[Gruppe${groupSubject ? `: ${groupSubject}` : ""}] ${name}${uname}: `;
      } else if (groupSubject) {
        prefix = `[Gruppe: ${groupSubject}] User: `;
      } else {
        prefix = "[Gruppe] User: ";
      }
    }

    const urlMatch = role === "user" ? cleanedText.match(urlPattern) : null;
    items.push({
      text: prefix + cleanedText,
      rawText: cleanedText,
      role,
      senderLabel,
      isGroup,
      sourceTurnId: msg.id || msg.parentId || msg.runId || "",
      sourceTimestamp: msg.timestamp ? new Date(msg.timestamp).getTime() : (msg.createdAt || 0),
      sourceUrl: urlMatch ? urlMatch[0].slice(0, 500) : "",
      _sourceMessage: msg,
    });
  }
  return items;
}

// ─── State tracking ───────────────────────────────────────────────────────────
function getStateFile(agentId) {
  mkdirSync(STATE_DIR, { recursive: true });
  return resolveInside(STATE_DIR, `${safeAgentId(agentId)}.json`);
}

function loadState(agentId) {
  const f = getStateFile(agentId);
  if (!existsSync(f)) return { files: {} };
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    if (raw.files) return raw;
    if (raw.lastFile && typeof raw.lastSize === "number") {
      return { files: { [raw.lastFile]: raw.lastSize } };
    }
    return { files: {} };
  } catch (err) {
    console.warn(`[${agentId}] auto-capture state could not be loaded: ${err.message}`);
    return { files: {} };
  }
}

function writeStateFile(agentId, target, content) {
  const tempFile = resolveInside(STATE_DIR, `${safeAgentId(agentId)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempFile, JSON.stringify(content), "utf8");
    renameSync(tempFile, target);
  } catch (err) {
    if (existsSync(tempFile)) {
      try {
        unlinkSync(tempFile);
      } catch (cleanupErr) {
        console.warn(`[${agentId}] auto-capture state temp cleanup failed: ${cleanupErr.message}`);
      }
    }
    throw err;
  }
}

function saveState(agentId, state) {
  writeStateFile(agentId, getStateFile(agentId), { version: CHECKPOINT_STATE_VERSION, ...state });
}

// Vectors of rows that could not be stored, and the failed attempts to get one:
// the next run must not pay for the same text again. Not `.json`, that is a checkpoint.
function getPendingFile(agentId) {
  mkdirSync(STATE_DIR, { recursive: true });
  return resolveInside(STATE_DIR, `${safeAgentId(agentId)}.pending-vectors`);
}

function loadPending(agentId, space) {
  const file = getPendingFile(agentId);
  if (!existsSync(file)) return new Map();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return new Map(raw.space === space ? Object.entries(raw.rows) : []);
  } catch (err) {
    console.warn(`[${agentId}] pending vectors could not be loaded: ${err.message}`);
    return new Map();
  }
}

function savePending(agentId, space, pending) {
  const file = getPendingFile(agentId);
  if (pending.size > 0) writeStateFile(agentId, file, { space, rows: Object.fromEntries(pending) });
  else if (existsSync(file)) unlinkSync(file);
}

/** The first retry is free, later ones wait longer each time, up to a day. */
function embedFailure(previous, now) {
  const failures = (previous?.failures ?? 0) + 1;
  return { failures, nextAt: failures < 2 ? 0 : now + Math.min(EMBED_RETRY_MAX_MS, EMBED_RETRY_BASE_MS * 2 ** failures) };
}

function normalizeFileCheckpoint(value) {
  if (typeof value === "number") {
    return { offset: Math.max(0, Number(value) || 0), identity: "", fingerprint: "", group: null };
  }
  if (!value || typeof value !== "object") {
    return { offset: 0, identity: "", fingerprint: "", group: null };
  }
  return {
    offset: Math.max(0, Number(value.offset) || 0),
    identity: typeof value.identity === "string" ? value.identity : "",
    fingerprint: typeof value.fingerprint === "string" ? value.fingerprint : "",
    // The subject of the group the session belongs to, null for a direct chat.
    group: typeof value.group === "string" ? value.group : null,
  };
}

function getFileIdentity(stats) {
  const device = Number(stats.dev || 0);
  const inode = Number(stats.ino || 0);
  if (device !== 0 || inode !== 0) return `${device}:${inode}`;
  return `birth:${Math.trunc(Number(stats.birthtimeMs || 0))}`;
}

function readFingerprintChunk(fd, start, length) {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, start + read);
    if (count === 0) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

function createCheckpointFingerprintFromDescriptor(descriptor, fileSize, offset) {
  const safeOffset = Math.min(fileSize, Math.max(0, Number(offset) || 0));
  const hash = createHash("sha256").update(`plur1bus-auto-capture-v2:${safeOffset}:`);
  if (safeOffset === 0) return hash.digest("hex");

  const firstLength = Math.min(CHECKPOINT_FINGERPRINT_WINDOW, safeOffset);
  const tailStart = Math.max(firstLength, safeOffset - CHECKPOINT_FINGERPRINT_WINDOW);
  const tailLength = safeOffset - tailStart;
  hash.update(readFingerprintChunk(descriptor, 0, firstLength));
  if (tailLength > 0) {
    hash.update(`:${tailStart}:`);
    hash.update(readFingerprintChunk(descriptor, tailStart, tailLength));
  }
  return hash.digest("hex");
}

function deterministicCaptureId(agentId, item, trimmed) {
  const hex = createHash("sha256")
    .update(JSON.stringify([
      safeAgentId(agentId),
      item._sourceFile,
      item._fileIdentity,
      item._checkpointOffset,
      trimmed,
    ]))
    .digest("hex");
  return safeUuid(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`);
}

function isSessionFile(name) {
  if (!name.endsWith(".jsonl")) return false;
  if (name.includes(".trajectory.")) return false;
  if (name.includes(".checkpoint.")) return false;
  if (name.includes(".deleted.")) return false;
  return true;
}

/**
 * Read complete non-empty JSONL lines from a byte offset without loading the full file.
 * @param {string} filePath Session JSONL file path.
 * @param {number} offset Byte offset to start reading from.
 * @param {{ descriptor?: number }} options Optional caller-owned descriptor that binds reads to one open file.
 * @returns {Promise<{ lines: string[], records: Array<{line: string, endOffset: number}>, nextOffset: number }>} Complete lines, record boundaries, and the next safe byte offset.
 */
export async function readSessionLinesSinceOffset(filePath, offset = 0, options = {}) {
  const start = Math.max(0, Number(offset) || 0);
  const lines = [];
  const records = [];
  let nextOffset = start;
  let pending = "";

  await new Promise((resolve, reject) => {
    const descriptor = Number.isInteger(options.descriptor) ? options.descriptor : null;
    const stream = createReadStream(filePath, {
      start,
      // One character per byte: a damaged one must not move the offsets.
      encoding: "latin1",
      ...(descriptor == null ? {} : { fd: descriptor, autoClose: false }),
    });
    stream.on("data", (chunk) => {
      pending += chunk;
      const parts = pending.split("\n");
      pending = parts.pop() || "";
      for (const bytes of parts) {
        nextOffset += bytes.length + 1;
        const line = Buffer.from(bytes, "latin1").toString("utf8");
        records.push({ line, endOffset: nextOffset });
        if (line.trim().length > 0) lines.push(line);
      }
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });

  return { lines, records, nextOffset };
}

/**
 * Read complete non-empty JSONL lines from a byte offset.
 * @param {string} filePath Session JSONL file path.
 * @param {number} offset Byte offset to start reading from.
 * @returns {Promise<string[]>} Complete non-empty lines after the offset.
 */
export async function readLinesFromOffset(filePath, offset = 0) {
  const { lines } = await readSessionLinesSinceOffset(filePath, offset);
  return lines;
}

function resolveDistanceToScoreFn(options = {}) {
  return options.distanceToScoreFn || distanceToScore || ((distance) => 1 / (1 + (distance ?? 0)));
}

function isDuplicateDistance(distance, options = {}) {
  const threshold = Number.isFinite(options.duplicateThreshold) ? options.duplicateThreshold : DUPLICATE_THRESHOLD;
  const score = resolveDistanceToScoreFn(options)(distance);
  return Number.isFinite(score) && score >= threshold;
}

function squaredL2Distance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = Number(a[i]) - Number(b[i]);
    if (!Number.isFinite(diff)) return Infinity;
    sum += diff * diff;
  }
  return sum;
}

async function findExistingDuplicateIndexesFallback(table, vectors, options = {}) {
  const duplicates = new Set();
  for (let i = 0; i < vectors.length; i++) {
    try {
      const results = await withTrueDistances(table.search(vectors[i]), 1).limit(1).toArray();
      if (results.length > 0 && results[0]._distance !== undefined && isDuplicateDistance(results[0]._distance, options)) {
        duplicates.add(i);
      }
    } catch (err) {
      options.onWarn?.(`fallback duplicate check failed for candidate ${i}: ${err.message}`);
      options.unresolvedIndexes?.add(i);
      duplicates.add(i);
    }
  }
  return duplicates;
}

/**
 * Find duplicate candidate indexes with one LanceDB multi-query ANN search when available.
 * @param {Object} table LanceDB table.
 * @param {number[][]} vectors Candidate vectors in candidate order.
 * @param {Object} options Duplicate threshold and scoring options.
 * @returns {Promise<Set<number>>} Candidate indexes that already exist in the table.
 */
export async function findExistingDuplicateIndexes(table, vectors, options = {}) {
  if (!table || !Array.isArray(vectors) || vectors.length === 0) return new Set();

  if (typeof table.query !== "function") {
    return findExistingDuplicateIndexesFallback(table, vectors, options);
  }

  try {
    let builder = table.query().nearestTo(vectors[0]);
    if (vectors.length > 1 && typeof builder.addQueryVector !== "function") {
      return findExistingDuplicateIndexesFallback(table, vectors, options);
    }
    for (const vector of vectors.slice(1)) {
      const next = builder.addQueryVector(vector);
      if (next != null) builder = next;
    }
    builder = withTrueDistances(builder, 1);
    builder = builder.limit(1) || builder;
    const rows = await builder.toArray();
    const duplicates = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      const index = Number.isInteger(row?.query_index)
        ? row.query_index
        : (vectors.length === 1 ? 0 : -1);
      if (index < 0 || index >= vectors.length) continue;
      if (row._distance !== undefined && isDuplicateDistance(row._distance, options)) {
        duplicates.add(index);
      }
    }
    return duplicates;
  } catch (err) {
    options.onWarn?.(`multi-query duplicate check failed, falling back to per-candidate search: ${err.message}`);
    return findExistingDuplicateIndexesFallback(table, vectors, options);
  }
}

function findInBatchDuplicateIndexes(prepared, options = {}) {
  const duplicates = new Set();
  for (let i = 0; i < prepared.length; i++) {
    if (duplicates.has(i)) continue;
    for (let j = i + 1; j < prepared.length; j++) {
      if (duplicates.has(j)) continue;
      const distance = squaredL2Distance(prepared[i]?.vector, prepared[j]?.vector);
      if (isDuplicateDistance(distance, options)) duplicates.add(j);
    }
  }
  return duplicates;
}

/**
 * Remove candidates that already exist in LanceDB or duplicate earlier candidates in the same batch.
 * @param {Object} table LanceDB table.
 * @param {Array<Object>} prepared Candidate entries with a vector property.
 * @param {Object} options Duplicate threshold and scoring options.
 * @returns {Promise<Array<Object>>} Candidates safe to store.
 */
export async function filterPreparedForStorageByBatchDedup(table, prepared, options = {}) {
  const vectorPrepared = (Array.isArray(prepared) ? prepared : []).filter((entry) => Array.isArray(entry?.vector));
  const existingDuplicates = await findExistingDuplicateIndexes(
    table,
    vectorPrepared.map((entry) => entry.vector),
    options,
  );
  const notExisting = vectorPrepared.filter((_, index) => !existingDuplicates.has(index));
  const inBatchDuplicates = findInBatchDuplicateIndexes(notExisting, options);
  return notExisting.filter((_, index) => !inBatchDuplicates.has(index));
}

/**
 * Drop tombstoned capture rows before any table.add or checkpoint ack.
 * @param {object[]} canonicalEntries
 * @param {{baseDbPath: string, agentId: string, captureTimestamp?: number, buildRow?: Function}} opts
 * @returns {{rowsToAdd: object[], blocked: object[], entryByRowId: Map<string, object>}}
 */
export function selectCaptureRowsToAdd(canonicalEntries, opts = {}) {
  const {
    baseDbPath,
    agentId,
    captureTimestamp = Date.now(),
    buildRow,
  } = opts;
  const rowsToAdd = [];
  const blocked = [];
  const unchecked = [];
  const entryByRowId = new Map();
  for (const entry of canonicalEntries || []) {
    try {
      const row = typeof buildRow === "function"
        ? buildRow(agentId, entry, captureTimestamp)
        : {
          id: entry.id,
          text: entry.trimmed || entry.text,
          scope: entry.scope || "agent-private",
          workspaceKey: entry.workspaceKey || "",
        };
      const isAllowed = (text) => assertCardWriteAllowed({
        baseDbPath,
        agentId,
        text,
        scope: row.scope || "agent-private",
        workspaceIdentity: row.workspaceKey || "",
        ownerUserId: "",
      });
      let guard = isAllowed(row.text);
      // The store compares a group message without its speaker as well.
      if (guard.allowed && row.origin === "group") guard = isAllowed(groupSpeakerBody(row).trim());
      if (!guard.allowed) {
        // An unreadable registry blocks everything. That is no refusal of this text.
        (guard.blocking._blockReason ? unchecked : blocked).push(entry);
        continue;
      }
      rowsToAdd.push(row);
      entryByRowId.set(row.id, entry);
    } catch (err) {
      console.error(`[${agentId}] capture error: ${err.message}`);
    }
  }
  return { rowsToAdd, blocked, unchecked, entryByRowId };
}

// ─── Main ─────────────────────────────────────────────────────────────────────
function resolveCheckpointStart(agentId, file, checkpoint) {
  if (checkpoint.offset > file.size) {
    console.warn(`[${agentId}] session truncation detected for ${file.name}; restarting from byte zero`);
    return 0;
  }
  if (checkpoint.identity && checkpoint.identity !== file.identity) {
    console.warn(`[${agentId}] session rotation detected for ${file.name}; restarting from byte zero`);
    return 0;
  }
  if (checkpoint.fingerprint && checkpoint.offset > 0) {
    const currentFingerprint = createCheckpointFingerprintFromDescriptor(
      file.descriptor,
      file.size,
      checkpoint.offset,
    );
    if (currentFingerprint !== checkpoint.fingerprint) {
      console.warn(`[${agentId}] session fingerprint changed for ${file.name}; restarting from byte zero`);
      return 0;
    }
  }
  return checkpoint.offset;
}

function acknowledgedOffset(fileRun) {
  let offset = fileRun.startOffset;
  for (const record of fileRun.records) {
    if (!record.acknowledged) break;
    offset = record.endOffset;
  }
  return offset;
}

function checkpointEntriesEqual(left, right) {
  const normalized = normalizeFileCheckpoint(left);
  return normalized.offset === right.offset
    && normalized.identity === right.identity
    && normalized.fingerprint === right.fingerprint
    && normalized.group === (right.group ?? null);
}

function persistAcknowledgedCheckpoints(agentId, stateFiles, fileRuns) {
  let changed = false;
  for (const fileRun of fileRuns) {
    if (fileRun.invalidated) continue;
    const offset = acknowledgedOffset(fileRun);
    let nextEntry;
    const descriptor = openSync(fileRun.path, "r");
    try {
      const latestStats = fstatSync(descriptor);
      const latestIdentity = getFileIdentity(latestStats);
      if (latestIdentity !== fileRun.identity || latestStats.size < offset) {
        console.warn(`[${agentId}] ${fileRun.name} changed during capture; deferring the new file to the next run`);
        fileRun.invalidated = true;
        nextEntry = {
          offset: 0,
          identity: latestIdentity,
          fingerprint: createCheckpointFingerprintFromDescriptor(descriptor, latestStats.size, 0),
        };
      } else {
        nextEntry = {
          offset,
          identity: fileRun.identity,
          fingerprint: createCheckpointFingerprintFromDescriptor(descriptor, latestStats.size, offset),
          ...(fileRun.group === null ? {} : { group: fileRun.group }),
        };
      }
    } finally {
      closeSync(descriptor);
    }
    if (!checkpointEntriesEqual(stateFiles[fileRun.name], nextEntry)) {
      stateFiles[fileRun.name] = nextEntry;
      changed = true;
    }
  }
  if (changed) saveState(agentId, { files: stateFiles });
}

/**
 * Whether the row of one message is stored. Before a capture (`received`) an own
 * row that was deleted, archived or edited since is a receipt too, so that the
 * message is never captured a second time. After an insert it must match.
 */
async function findDurableCaptureRow(table, expected, { allowLegacySource = false, received = false } = {}) {
  const id = safeUuid(expected.id);
  const rows = await table.query().where(`id = ${sqlString(id)}`).limit(2).toArray();
  if (!Array.isArray(rows) || rows.length === 0) return false;
  if (rows.length !== 1) {
    throw new Error(`capture durability verification found ${rows.length} rows for ${id}`);
  }
  const row = rows[0];
  const isOwn = row.id === id && row.storedBy === expected.storedBy
    && ((row.sourceMessageId || "") === (expected.sourceMessageId || "") || (allowLegacySource && !row.sourceMessageId));
  const isActive = !row.status || row.status === "active";
  if (received && isOwn && (!isActive || row.text !== expected.text)) return true;
  const durableVector = Array.from(row.vector || []);
  const expectedVector = Array.isArray(expected.vector) ? expected.vector : null;
  const vectorMatches = expectedVector
    ? durableVector.length === expectedVector.length
      && durableVector.every((value, index) => Number.isFinite(Number(value))
        && Math.abs(Number(value) - Number(expectedVector[index])) <= 1e-6)
    : durableVector.length === Number(expected.dim)
      && durableVector.every((value) => Number.isFinite(Number(value)));
  if (!isOwn || !isActive || row.text !== expected.text || !vectorMatches) {
    throw new Error(`capture durability verification mismatch for ${id}`);
  }
  return true;
}

function buildCaptureRow(agentId, entry, captureTimestamp, registryRoot) {
  const { it, trimmed, id } = entry;
  const origin = it._isGroup ? "group" : "dm";
  const evidenceBase = (it.rawText || "").slice(0, 180);
  const evidenceQuote = it.senderLabel
    ? `[${it.senderLabel}] ${evidenceBase}`.slice(0, 200)
    : evidenceBase;

  return {
    id,
    text: trimmed,
    summary: generateSummary(trimmed, SUMMARY_MAX_WORDS),
    origin,
    importance: 0.7,
    category: categorizeMemory(trimmed),
    createdAt: captureTimestamp,
    mergedFrom: "[]",
    expiresAt: 0,
    agentId,
    storedBy: agentId,
    sourceTurnId: it.sourceTurnId || "",
    sourceMessageId: it.sourceMessageId || "",
    sourceMessageRole: it.role || "",
    epistemicStatus: decideEpistemicStatusForCapture({
      text: trimmed,
      sourceMessageRole: it.role || "",
      origin,
      cutoffFailed: !readEpistemicCutoff(registryRoot).ok,
    }),
    sourceTimestamp: it.sourceTimestamp || captureTimestamp,
    sourceUrl: it.sourceUrl || "",
    evidenceQuote,
    scope: "agent-private",
    updateSource: "auto-capture",
    versionCreatedAt: captureTimestamp,
    updatedAt: captureTimestamp,
  };
}

// Use the header from the very same open file, including resumed reads
// that start after the header. A filename or a reply parent is not an entry ID.
function readTranscriptSessionId(file) {
  const prefix = readFingerprintChunk(file.descriptor, 0, Math.min(file.size, 8192));
  const end = prefix.indexOf(10);
  if (end < 0) return "";
  try {
    const first = JSON.parse(prefix.subarray(0, end).toString("utf8"));
    return first?.type === "session" && typeof first.id === "string" ? first.id : "";
  } catch {
    return ""; // Historical files can begin with a plain message or a damaged line.
  }
}

async function readSessionFileRunInput(agentId, sessionsDir, name, stateFiles) {
  const path = resolveInside(sessionsDir, name);
  let descriptor;
  let stats;
  try {
    descriptor = openSync(path, "r");
    stats = fstatSync(descriptor);
  } catch (err) {
    if (Number.isInteger(descriptor)) closeSync(descriptor);
    console.warn(`[${agentId}] session open failed for ${name}: ${err.message}`);
    return null;
  }
  if (stats.size <= 0) {
    closeSync(descriptor);
    return null;
  }

  const openFile = { name, path, size: stats.size, identity: getFileIdentity(stats), descriptor };
  try {
    const checkpoint = normalizeFileCheckpoint(stateFiles[name]);
    const lastOffset = resolveCheckpointStart(agentId, openFile, checkpoint);
    const slice = openFile.size > lastOffset
      ? await readSessionLinesSinceOffset(path, lastOffset, { descriptor })
      : { records: [], nextOffset: lastOffset };
    return {
      file: { name, path, size: openFile.size, identity: openFile.identity, mtimeMs: stats.mtimeMs,
        transcriptSessionId: slice.records.length ? readTranscriptSessionId(openFile) : "" },
      lastOffset,
      // A file that is read from the start may be another session.
      knownGroup: lastOffset > 0 ? checkpoint.group : null,
      slice,
    };
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Sort the messages of several session files by time. A message without a usable
 * time keeps its place in its file: it takes the time of the one before it, at
 * the start of a file of the next one, without any the last change of the file.
 * @param {Array<{items: object[], mtimeMs: number}>} files Messages in file order
 * @returns {object[]} The same messages, oldest first
 */
export function orderByTime(files) {
  const timeOf = (item) => {
    const time = typeof item.sourceTimestamp === "string" ? Date.parse(item.sourceTimestamp) : Number(item.sourceTimestamp);
    return time > 0 ? time : null;
  };
  return files.flatMap(({ items, mtimeMs }) => {
    let time = items.map(timeOf).find((value) => value !== null) ?? mtimeMs;
    return items.map((item) => ({ item, time: (time = timeOf(item) ?? time) }));
  }).sort((a, b) => a.time - b.time).map(({ item }) => item);
}

async function captureAgent(agentId, embeddings, { writerRoot, registryRoot }) {
  const safeAgent = safeAgentId(agentId);
  if (!existsSync(AGENTS_DIR)) return { stored: 0, candidates: 0, failed: 0 };
  const sessionsDir = resolveInside(AGENTS_DIR, safeAgent, "sessions");
  if (!existsSync(sessionsDir)) return { stored: 0, candidates: 0, failed: 0 };

  const fileNames = readdirSync(sessionsDir).filter(isSessionFile);
  if (fileNames.length === 0) return { stored: 0, candidates: 0, failed: 0 };

  const state = loadState(safeAgent);
  const stateFiles = state.files || {};

  const files = [];
  const fileRuns = [];
  const itemsByFile = [];
  for (const name of fileNames) {
    const runInput = await readSessionFileRunInput(safeAgent, sessionsDir, name, stateFiles);
    if (!runInput) continue;
    const { file, lastOffset, knownGroup, slice } = runInput;
    files.push(file);
    const records = slice.records.map((record) => ({ ...record, acknowledged: true }));

    const messages = [];
    const recordByMessage = new Map();
    let parseErrors = 0;
    for (const record of records) {
      if (!record.line.trim()) continue;
      try {
        const message = JSON.parse(record.line);
        messages.push(message);
        recordByMessage.set(message, record);
      } catch (err) {
        parseErrors++;
        console.warn(`[${safeAgent}] unparsable session line ending at byte ${record.endOffset} in ${file.name}: ${err.message}`);
      }
    }
    if (parseErrors > 0) {
      console.warn(`[${safeAgent}] skipped ${parseErrors} unparsable session lines in ${file.name}`);
    }

    // v2.2.0: Gruppen-Kontext aus ALLEN Nachrichten (inkl. role="") lesen
    const sessionCtx = parseSessionContext(messages, knownGroup);
    const items = extractTexts(messages, sessionCtx);
    for (const it of items) {
      const record = recordByMessage.get(it._sourceMessage);
      if (!record) continue;
      const envelope = it._sourceMessage;
      it.sourceMessageId = sourceMessageIdForCapture(envelope.message || envelope, {
        agentId: safeAgent, transcriptSessionId: file.transcriptSessionId,
        transcriptEntryId: envelope.type === "message" && envelope.message ? envelope.id : "",
      });
      it._sourceFile = file.name;
      it._fileIdentity = file.identity;
      it._checkpointOffset = record.endOffset;
      it._isGroup = sessionCtx.isGroup;
      it._record = record;
      record.item = it;
    }
    itemsByFile.push({ items, mtimeMs: file.mtimeMs });
    fileRuns.push({
      ...file,
      startOffset: lastOffset,
      nextOffset: slice.nextOffset,
      group: sessionCtx.isGroup ? sessionCtx.groupSubject : null,
      records,
      invalidated: false,
    });
  }

  if (files.length === 0) return { stored: 0, candidates: 0, failed: 0 };

  const allItems = orderByTime(itemsByFile);
  const userUrlItems = allItems.filter(it => it.sourceUrl);
  const seen = new Set();
  const toCapture = [];
  for (const it of [...userUrlItems.slice(-10), ...allItems.slice(-50)]) {
    const key = JSON.stringify([it.sourceMessageId, it.text]);
    if (!seen.has(key)) {
      seen.add(key);
      toCapture.push(it);
    }
  }

  const skipped = allItems.filter(it => !seen.has(JSON.stringify([it.sourceMessageId, it.text]))).length;
  if (skipped > 0) console.log(`[${safeAgent}] ${skipped} older messages skipped, a run takes the latest 50 and up to 10 older ones with links`);

  for (const item of toCapture) item._record.acknowledged = false;
  persistAcknowledgedCheckpoints(safeAgent, stateFiles, fileRuns);
  if (toCapture.length === 0) return { stored: 0, candidates: 0, failed: 0 };

  mkdirSync(writerRoot, { recursive: true });
  const dbPath = resolveInside(writerRoot, safeAgent);
  mkdirSync(dbPath, { recursive: true });
  const identity = embeddings.identity();
  // The deletions are recorded next to the configured store, not next to the writer.
  const db = new MemoryDB(dbPath, embeddings.dim, { warn: console.warn, error: console.error }, { lancedbProvider: () => lancedb, registryRoot, identity });
  try {
    await db.init();
    return await captureItems({ safeAgent, db, embeddings, space: identityId(identity), registryRoot, toCapture, stateFiles, fileRuns });
  } finally {
    await db.shutdown();
  }
}

async function captureItems({ safeAgent, db, embeddings, space, registryRoot, toCapture, stateFiles, fileRuns }) {
  const { table } = db;
  const captureTimestamp = Date.now();
  const prepared = toCapture.map((it) => {
    const trimmed = it.text.slice(0, MAX_TEXT_LEN);
    return {
      it,
      trimmed,
      id: deterministicCaptureId(safeAgent, it, trimmed),
    };
  });
  // Verified sources can safely repeat a statement verbatim. Only another
  // row from that same source with the same text can stand in for this one.
  const knownIds = [...new Set(prepared.map(entry => entry.it.sourceMessageId).filter(Boolean))];
  const sourceRows = new Map();
  if (knownIds.length) {
    const fields = (await table.schema()).fields.map(field => field.name);
    const projection = ["id", "sourceMessageId", "text", "storedBy", "status", "sourceMessageRole",
      "origin", ...GROUP_SPEAKER_FIELDS].filter(name => fields.includes(name));
    const rows = await table.query().where(`sourceMessageId IN (${knownIds.map(sqlString).join(", ")})`)
      .select(projection).toArray();
    for (const row of rows) {
      if (row.storedBy === safeAgent) {
        const siblings = sourceRows.get(row.sourceMessageId) ?? [];
        siblings.push(row);
        sourceRows.set(row.sourceMessageId, siblings);
      }
    }
  }
  const pendingEmbedding = [];
  for (const entry of prepared) {
    try {
      const existing = sourceRows.get(entry.it.sourceMessageId)?.find(row =>
        row.sourceMessageRole === entry.it.role && (row.text === entry.trimmed
          || groupSpeakerBody(row, { allowEmbeddingModeFallback: false }) === entry.it.rawText));
      // Check that the actual persisted row can serve as a durable receipt,
      // including its source and vector, before advancing the checkpoint.
      if (await findDurableCaptureRow(table, {
        id: existing?.id ?? entry.id, text: existing?.text ?? entry.trimmed,
        storedBy: safeAgent, sourceMessageId: entry.it.sourceMessageId, dim: embeddings.dim,
      }, { allowLegacySource: !existing, received: true })) {
        entry.it._record.acknowledged = true;
      } else {
        pendingEmbedding.push(entry);
      }
    } catch (err) {
      console.error(`[${safeAgent}] capture idempotency check error: ${err.message}`);
    }
  }
  persistAcknowledgedCheckpoints(safeAgent, stateFiles, fileRuns);

  // Before the model call: a text the user had deleted is refused in every run.
  const { rowsToAdd: rows, blocked, unchecked } = selectCaptureRowsToAdd(pendingEmbedding, {
    baseDbPath: registryRoot,
    agentId: safeAgent,
    captureTimestamp,
    buildRow: (...args) => buildCaptureRow(...args, registryRoot),
  });
  const refused = new Set(blocked.map(entry => entry.it));
  for (const { it } of blocked) {
    console.warn(`[${safeAgent}] capture blocked by tombstone`);
    it._record.acknowledged = true;
  }
  if (unchecked.length > 0) console.error(`[${safeAgent}] the deletion records cannot be read, ${unchecked.length} messages wait`);
  if (blocked.length > 0) persistAcknowledgedCheckpoints(safeAgent, stateFiles, fileRuns);

  const rowById = new Map(rows.map(row => [row.id, row]));
  const known = loadPending(safeAgent, space);
  const pending = new Map();
  const accepted = pendingEmbedding.filter(entry => rowById.has(entry.id));
  for (const entry of accepted) if (known.has(entry.id)) pending.set(entry.id, known.get(entry.id));
  try {
    const stored = await embedAndStore({
      safeAgent, db, embeddings, captureTimestamp, accepted, rowById, pending, refused, stateFiles, fileRuns,
    });
    const failed = toCapture.filter(it => !it._record.acknowledged && !refused.has(it)).length;
    if (stored > 0) {
      const groupCount = toCapture.filter(it => it._isGroup).length;
      console.log(`[${safeAgent}] captured ${stored}/${toCapture.length} memories (${groupCount} group) from ${fileRuns.length} session-files`);
    }
    return { stored, candidates: toCapture.length, failed };
  } finally {
    for (const entry of accepted) {
      if (entry.it._record.acknowledged || refused.has(entry.it)) pending.delete(entry.id);
    }
    savePending(safeAgent, space, pending);
  }
}

async function embedAndStore({
  safeAgent, db, embeddings, captureTimestamp, accepted, rowById, pending, refused, stateFiles, fileRuns,
}) {
  const { table } = db;
  const missing = accepted.filter(entry => !pending.get(entry.id)?.vector && !(pending.get(entry.id)?.nextAt > captureTimestamp));
  let batchVectors = [];
  if (missing.length > 0) {
    try {
      batchVectors = await embeddings.embedBatch(missing.map((entry) => entry.trimmed), { agentId: safeAgent });
    } catch (err) {
      console.warn(`[${safeAgent}] embedBatch failed, falling back to per-item embeddings: ${err.message}`);
    }
  }
  for (let i = 0; i < missing.length; i++) {
    const entry = missing[i];
    try {
      const vector = Array.isArray(batchVectors[i])
        ? batchVectors[i]
        : await embeddings.embed(entry.trimmed, { agentId: safeAgent });
      if (!Array.isArray(vector)
        || vector.length !== embeddings.dim
        || vector.some((value) => !Number.isFinite(Number(value)))) {
        throw new Error(`invalid embedding vector (expected ${embeddings.dim} finite dimensions)`);
      }
      pending.set(entry.id, { vector });
    } catch (err) {
      pending.set(entry.id, embedFailure(pending.get(entry.id), captureTimestamp));
      console.error(`[${safeAgent}] capture vector error: ${err.message}`);
    }
  }
  const preparedWithVectors = accepted.filter(entry => pending.get(entry.id)?.vector)
    .map(entry => ({ ...entry, vector: pending.get(entry.id).vector }));

  const unresolvedDuplicateChecks = new Set();
  const legacy = preparedWithVectors.filter(entry => !entry.it.sourceMessageId);
  const existingDuplicates = await findExistingDuplicateIndexes(table, legacy.map(entry => entry.vector), {
    duplicateThreshold: DUPLICATE_THRESHOLD, distanceToScoreFn: distanceToScore,
    onWarn: message => console.warn(`[${safeAgent}] ${message}`),
    unresolvedIndexes: unresolvedDuplicateChecks,
  });
  const blockedEntries = new Set([...unresolvedDuplicateChecks].map(index => legacy[index]));
  const priorEntries = new Set([...existingDuplicates].map(index => legacy[index]));

  const canonicalEntries = [];
  const duplicateDependencies = [];
  for (const entry of preparedWithVectors) {
    if (blockedEntries.has(entry)) continue;
    if (priorEntries.has(entry)) {
      entry.it._record.acknowledged = true;
      continue;
    }
    const canonical = !entry.it.sourceMessageId && canonicalEntries.find((candidate) => !candidate.it.sourceMessageId && isDuplicateDistance(
      squaredL2Distance(candidate.vector, entry.vector),
      { duplicateThreshold: DUPLICATE_THRESHOLD, distanceToScoreFn: distanceToScore },
    ));
    if (canonical) {
      duplicateDependencies.push({ duplicate: entry, canonical });
    } else {
      canonicalEntries.push(entry);
    }
  }
  persistAcknowledgedCheckpoints(safeAgent, stateFiles, fileRuns);

  let stored = 0;
  let batchError = null;
  const rowsToAdd = canonicalEntries.map(entry => ({ ...rowById.get(entry.id), vector: entry.vector }));
  if (rowsToAdd.length > 0) {
    try {
      await db.storeBatch(rowsToAdd);
    } catch (err) {
      batchError = err;
      console.error(`[${safeAgent}] batch capture add error: ${err.message}`);
    }
  }

  for (const [index, row] of rowsToAdd.entries()) {
    const entry = canonicalEntries[index];
    try {
      let durable = await findDurableCaptureRow(table, row);
      // After a timeout the batch may still arrive. The next run looks for it.
      if (!durable && batchError && !(batchError instanceof TimeoutError)) {
        await db.storeBatch([row]);
        durable = await findDurableCaptureRow(table, row);
      }
      if (!durable) throw new Error(`capture row ${row.id} was not readable after insert`);
      entry.it._record.acknowledged = true;
      stored++;
      persistAcknowledgedCheckpoints(safeAgent, stateFiles, fileRuns);
    } catch (err) {
      if (err.reason === "tombstone_blocked") refused.add(entry.it);
      console.error(`[${safeAgent}] capture add error: ${err.message}`);
    }
  }

  for (const { duplicate, canonical } of duplicateDependencies) {
    if (canonical.it._record.acknowledged) duplicate.it._record.acknowledged = true;
  }
  persistAcknowledgedCheckpoints(safeAgent, stateFiles, fileRuns);

  return stored;
}

async function main() {
  const filterArgs = parseScriptArgs(process.argv.slice(2), {}, { positionals: Infinity }).positionals.map(hostAgentId);
  const host = readHostConfigFile(BASE, undefined, { agents: true });
  const pluginConfig = host?.plugins?.entries?.["memory-lancedb-namespaced"]?.config || {};
  const allAgents = discoverAgents(host);
  const agents = filterArgs.length > 0
    ? allAgents.filter(a => filterArgs.includes(a))
    : allAgents;

  console.log(`[main] processing ${agents.length} agents${filterArgs.length ? ` (filtered)` : ""}: ${agents.join(", ")}`);

  const roots = { writerRoot: configuredWriterRoot(pluginConfig, BASE), registryRoot: configuredStoreRoot(pluginConfig, BASE) };
  const modules = await init();
  const embeddings = createEmbeddings(modules, pluginConfig);

  let totalStored = 0, totalCands = 0, errors = 0, failed = 0;
  for (const agent of agents) {
    try {
      const r = await captureAgent(agent, embeddings, roots);
      totalStored += r.stored; totalCands += r.candidates; failed += r.failed;
    } catch (err) {
      errors++;
      console.error(`[${agent}] error: ${err.message}`);
    }
  }

  console.log(`[main] done — stored=${totalStored}, candidates=${totalCands}, errors=${errors}, failed=${failed}`);
  if (errors > 0 || failed > 0) process.exitCode = 1;
}

const isDirectRun = isMain(import.meta.url);
if (isDirectRun) {
  main().catch(err => {
    console.error("[main] fatal:", err.message);
    process.exit(1);
  });
}
