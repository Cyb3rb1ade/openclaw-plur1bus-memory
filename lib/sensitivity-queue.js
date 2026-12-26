/**
 * lib/sensitivity-queue.js — LLM verdicts on how private a memory is, and
 * the background queue that produces them (7.21.2).
 *
 * A foreign memory that would be shown in a group needs an LLM verdict on
 * its sensitivity. Without one it is held back on its first appearance and
 * queued here; a timer classifies the queue in batches with one LLM call per
 * batch, outside any turn and outside the recall budget. Verdicts go to an
 * append-only sidecar (`{baseDbPath}/_sensitivity/verdicts.jsonl`, id →
 * level); the memory rows themselves are never written. The queue lives in
 * memory only (a restart forgets it; the next appearance queues again), so no
 * memory text is copied to disk.
 *
 * The model reads the whole text. A long one is asked in overlapping segments
 * and gets the strictest answer, once every segment has one. Such verdicts are
 * marked `full`. Verdicts without the mark (up to 7.29.3) saw the first 600
 * characters; effectiveSensitivity decides what they are still worth.
 *
 * A defective sidecar line costs only its own verdict. The memory it names
 * counts as confidential until a newer verdict exists: falling back to the row
 * would show the rules' level, which may be "banal". A line that names no
 * memory could belong to any of them, so then every memory without a verdict
 * counts as confidential until it is judged. That is a suspicion about the file
 * (`unnamed`), not a statement about one memory: it withholds, but nothing is
 * stored or compared because of it. A merged memory is judged again when a
 * verdict of its parents was lost after its own. The file is read again as soon
 * as it changes.
 */

import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { classifySensitivityByRules, normalizeSensitivity, SENSITIVITY_LEVELS } from "./sensitivity.js";
import { describeError } from "./log-redact.js";
import { effectiveSensitivity, sensitivityText } from "./recall-context.js";

/** Most items waiting at once (oldest dropped first). */
export const SENSITIVITY_QUEUE_MAX = 500;
/** Segments per LLM call. Most memories are one segment. */
export const SENSITIVITY_BATCH_DEFAULT = 20;
/** Characters of memory text per segment. */
export const SENSITIVITY_SEGMENT_MAX = 600;
/** Characters a segment repeats from the one before, so that no statement is only seen in halves. */
const SENSITIVITY_SEGMENT_OVERLAP = 150;

/** Failed attempts after which an item is given up. It stays without a verdict and is therefore withheld, never shown. */
const SENSITIVITY_MAX_ATTEMPTS = 3;
/** Harmless item that tells a text the model does not answer to from a model that is down. */
const PROBE_ITEM = Object.freeze({ id: "probe", text: "Heute scheint die Sonne." });

const SYSTEM_PROMPT = `Du stufst Erinnerungen eines persönlichen Assistenten danach ein, ob sie in einem anderen Chat (z. B. einer Gruppe) erwähnt werden dürfen.
"confidential": Gesundheit, Finanzen, Beziehung/Intimes, Familienkonflikte, Adressen/Zugangsdaten, Rechtliches.
"personal": Persönliches, aber harmlos (Essen, Hobbys, Stimmung, Pläne).
"banal": alles andere.
Antworte ausschließlich mit JSON: {"<id>": "banal"|"personal"|"confidential", ...}`;

const isLowSurrogate = (text, at) => { const code = text.charCodeAt(at); return code >= 0xdc00 && code <= 0xdfff; };

/** Split a text into overlapping segments that together cover all of it. Never cuts through a surrogate pair. */
function segmentsOf(text) {
  const segments = [];
  for (let start = 0; ;) {
    let end = Math.min(start + SENSITIVITY_SEGMENT_MAX, text.length);
    if (end < text.length && isLowSurrogate(text, end)) end--;
    segments.push(text.slice(start, end));
    if (end === text.length) return segments;
    start = end - SENSITIVITY_SEGMENT_OVERLAP;
    if (isLowSurrogate(text, start)) start--;
  }
}

const strictest = (levels) => SENSITIVITY_LEVELS[Math.max(...levels.map((level) => SENSITIVITY_LEVELS.indexOf(level)))];

/**
 * What a defective line still tells: the verdicts and memory IDs in it.
 * A line can hold several verdicts when an append followed a torn one.
 * `unattributed` means a verdict may be lost that names no memory.
 */
function salvageVerdictLine(line) {
  const found = [];
  const [before, ...parts] = line.split("{");
  let unattributed = before.trim() !== "" || /[\u0000-\u001f\ufffd]/.test(line);
  for (const part of parts) {
    const match = part.match(/^\s*"id"\s*:\s*"([^"\u0000-\u001f\ufffd]*)("?)(.*)$/s);
    if (!match) {
      // An append torn before the ID never took effect.
      if (!'"id":"'.startsWith(part)) unattributed = true;
      continue;
    }
    const [, id, closed, rest] = match;
    if (!id.trim()) continue;
    const level = closed ? normalizeSensitivity(rest.match(/^\s*,\s*"sensitivity"\s*:\s*"([^"]*)"/)?.[1]) : "";
    found.push({ id, complete: closed !== "", level });
  }
  return { found, unattributed };
}

/**
 * `lost` maps memory IDs to the order of the line that lost their verdict.
 * @returns {{verdicts: Map, lost: Map, lostPrefixes: {prefix: string, order: number}[], defective: number, unattributed: number, unattributedAt: number, nextOrder: number}}
 */
function parseVerdicts(text) {
  const lines = text.split("\n");
  const state = { verdicts: new Map(), lost: new Map(), lostPrefixes: [], defective: 0, unattributed: 0, unattributedAt: -1, nextOrder: lines.length };
  for (const [order, line] of lines.entries()) {
    if (!line.trim()) continue;
    const apply = (id, level, at, full) => {
      if (level) {
        state.verdicts.set(id, { sensitivity: level, source: "llm", at, order, ...(full === true ? { full } : {}) });
        state.lost.delete(id);
      } else {
        state.verdicts.delete(id);
        state.lost.set(id, order);
      }
    };
    const loseUnnamed = () => { state.unattributed++; state.unattributedAt = order; };
    let row;
    try { row = JSON.parse(line); } catch { row = undefined; }
    const level = normalizeSensitivity(row?.sensitivity);
    const named = typeof row?.id === "string" && row.id.trim() !== "";
    if (named && level) { apply(row.id, level, row.at, row.full); continue; }
    state.defective++;
    if (row !== undefined) {
      if (named) apply(row.id, "");
      else loseUnnamed();
      continue;
    }
    const salvaged = salvageVerdictLine(line);
    if (salvaged.unattributed) loseUnnamed();
    for (const { id, complete, level: savedLevel } of salvaged.found) {
      if (complete) apply(id, savedLevel);
      else state.lostPrefixes.push({ prefix: id, order });
    }
  }
  return state;
}

/** Whether an append has to close a torn last line first, so the new verdict keeps its own line. */
function endsInsideLine(path) {
  let fd;
  try { fd = openSync(path, "r"); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally { closeSync(fd); }
}

/**
 * One LLM call for a batch.
 * @returns {Promise<Map<string, string>>} Level per item ID, at least one.
 */
async function requestLevels(complete, batch, agentId) {
  const listing = batch.map((item) => `[${item.id}] ${item.text}`).join("\n");
  const raw = await complete([
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: listing },
  ], agentId);
  const json = String(raw || "").match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("empty or non-JSON sensitivity classification response");
  const parsed = JSON.parse(json);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("sensitivity classification response is not an object");
  }
  const levels = new Map(batch.map(({ id }) => [id, normalizeSensitivity(parsed[id])]).filter(([, level]) => level));
  if (levels.size === 0) throw new Error("sensitivity classification response names no item");
  return levels;
}

/**
 * @param {{baseDir: string, logger?: object, now?: () => number}} opts
 * @returns {object} store with lookup, enqueue, recordConfidential, pending, processBatch
 */
export function createSensitivityStore({ baseDir, logger = null, now = Date.now } = {}) {
  const dir = baseDir ? join(baseDir, "_sensitivity") : "";
  const file = dir ? join(dir, "verdicts.jsonl") : "";
  let state = parseVerdicts("");
  const queue = new Map();
  // Given up before: such an item is asked alone when it comes back.
  const givenUp = new Set();
  let loaded = false;
  let running = false;
  let signature = "";
  let warned = "";

  const fileSignature = () => {
    try {
      const st = statSync(file);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch (error) {
      if (error.code === "ENOENT") return "";
      throw error;
    }
  };

  const load = () => {
    if (!file) return;
    try {
      // A half line may be another writer's append in progress, or be repaired by hand.
      if (loaded && (state.defective === 0 || fileSignature() === signature)) return;
      signature = fileSignature();
      const parsed = parseVerdicts(signature ? readFileSync(file, "utf8") : "");
      for (const [id, verdict] of state.verdicts) if (!parsed.verdicts.has(id) && !parsed.lost.has(id)) parsed.verdicts.set(id, verdict);
      state = parsed;
    } catch (error) {
      logger?.warn?.(`plur1bus-sensitivity: verdicts unavailable: ${describeError(error)}`);
      throw new Error("Sensitivity verdicts unavailable");
    }
    loaded = true;
    const counts = `${state.defective} defective line(s), ${state.lost.size + state.lostPrefixes.length} lost verdict(s), ${state.unattributed} without a memory ID`;
    if (state.defective > 0 && counts !== warned) {
      warned = counts;
      logger?.warn?.(`plur1bus-sensitivity: ${counts} in verdicts.jsonl${state.unattributed ? "; memories without a verdict stay withheld" : ""}`);
    }
  };

  /**
   * @param {string} id
   * @param {number} [coveredUntil] Ignore losses before this verdict order.
   * @returns {{sensitivity: string, source: string, lost?: true, unnamed?: true, order?: number, full?: true}|null}
   *   `unnamed`: some verdict is lost, and it may have been this memory's.
   */
  const lookup = (id, coveredUntil = -1) => {
    load();
    const key = String(id);
    const verdict = state.verdicts.get(key);
    if (verdict) return verdict;
    if (state.lost.get(key) > coveredUntil
        || state.lostPrefixes.some(({ prefix, order }) => order > coveredUntil && key.startsWith(prefix))) {
      return { sensitivity: "confidential", source: "rules", lost: true };
    }
    if (state.unattributedAt > coveredUntil) return { sensitivity: "confidential", source: "rules", lost: true, unnamed: true };
    return null;
  };

  /** Append model verdicts to the file, then to the state read from it. */
  const store = (verdicts) => {
    const at = now();
    const lines = [...verdicts].map(([id, sensitivity]) => JSON.stringify({ id, sensitivity, at, full: true }));
    if (dir && lines.length > 0) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(file, `${endsInsideLine(file) ? "\n" : ""}${lines.join("\n")}\n`, { mode: 0o600 });
    }
    for (const [id, sensitivity] of verdicts) {
      state.lost.delete(id);
      state.verdicts.set(id, { sensitivity, source: "llm", at, order: state.nextOrder, full: true });
    }
    state.nextOrder++;
  };

  /** Whether a verdict lost since the memory's own one, or one that covers only its start, asks for a new judgment. */
  const isStale = (entry) => {
    const { lost, partial } = effectiveSensitivity(entry, lookup);
    return lost === true || partial === true;
  };

  return {
    lookup,
    /**
     * Queue a memory for classification (deduplicated, bounded). The entry carries the full text; a summary is no
     * substitute, because the verdict counts for the whole memory.
     * @param {{id?: string, text?: string, statement?: string, sensitivity?: string}} entry
     * @param {string} [agentId]
     * @returns {boolean} whether it was newly queued
     */
    enqueue(entry, agentId = "") {
      load();
      const id = entry?.id ? String(entry.id) : "";
      if (!id || queue.has(id) || (state.verdicts.has(id) && !isStale(entry))) return false;
      const text = sensitivityText(entry);
      const segments = segmentsOf(text.replace(/\s+/g, " ").trim());
      if (!segments[0]) return false;
      queue.set(id, {
        id, agentId, enqueuedAt: now(), ...(givenUp.has(id) ? { share: 1 } : {}),
        parts: segments.map((part, index) => ({ id: segments.length > 1 ? `${id}#${index + 1}` : id, text: part })),
        // A memory without a level of its own was never read by the rules. New rows are, and then "confidential" is final here too.
        floor: normalizeSensitivity(entry.sensitivity) ? "banal" : classifySensitivityByRules(text).sensitivity === "confidential" ? "confidential" : "banal",
      });
      while (queue.size > SENSITIVITY_QUEUE_MAX) queue.delete(queue.keys().next().value);
      return true;
    },
    /**
     * Keep a "confidential" that another model call gave for the whole text, so that copies which know the memory
     * only by its ID (`sourceMemoryId`, `mergedFrom`) follow it. Its column alone would not reach them.
     * @param {string} id
     */
    recordConfidential(id) {
      load();
      const key = String(id);
      // An answer that is still on its way must not replace it.
      const queued = queue.get(key);
      if (queued) queued.floor = "confidential";
      if (state.verdicts.get(key)?.sensitivity !== "confidential") store([[key, "confidential"]]);
    },
    pending: () => queue.size,
    /**
     * Classify up to `batchSize` queued segments with one LLM call. A memory is done when all its segments are answered.
     *
     * When the whole call fails, a harmless probe item shows whether the model works at all. If not, the items only go to the end of the
     * queue. If it does, one of the texts is the reason: the batch goes to the end and is asked in halves from then on, until the text
     * stands alone and is given up after `SENSITIVITY_MAX_ATTEMPTS` failures.
     * @param {{complete: (messages: object[], agentId: string) => Promise<string>, batchSize?: number}} args
     *   A batch holds items of one agent only.
     * @returns {Promise<{classified: number, failed: number, skipped: boolean}>} Counts of memories.
     */
    async processBatch({ complete, batchSize = SENSITIVITY_BATCH_DEFAULT } = {}) {
      if (running || queue.size === 0 || typeof complete !== "function") return { classified: 0, failed: 0, skipped: true };
      running = true;
      // Ein Aufruf je Agent: die LLM-Route des Hosts braucht einen echten
      // Agenten (Modellwahl, Inferenz-Konto).
      const first = queue.values().next().value;
      const segments = [...queue.values()].filter((item) => item.agentId === first.agentId && item.share === first.share)
        .flatMap((item) => item.parts.filter((part) => !part.level).map((part) => ({ ...part, item })))
        .slice(0, Math.max(1, Math.min(batchSize, first.share ?? batchSize)));
      const batch = [...new Set(segments.map(({ item }) => item))];
      const toTail = (item, changes) => {
        // Overflow may have dropped it, and a verdict of another run may have settled it, while the model answered.
        if (queue.delete(item.id)) queue.set(item.id, { ...item, ...changes });
      };
      const countAttempt = (item) => {
        const attempts = (item.attempts || 0) + 1;
        if (attempts < SENSITIVITY_MAX_ATTEMPTS) return toTail(item, { attempts });
        queue.delete(item.id);
        givenUp.add(item.id);
      };
      try {
        let levels;
        try {
          levels = await requestLevels(complete, segments, first.agentId);
        } catch (error) {
          let modelWorks = true;
          try { await requestLevels(complete, [PROBE_ITEM], first.agentId); }
          catch { modelWorks = false; }
          for (const item of batch) {
            if (!modelWorks) toTail(item);
            else if (segments.length > 1) toTail(item, { share: Math.floor(segments.length / 2) });
            else countAttempt(item);
          }
          logger?.warn?.(`plur1bus-sensitivity: classification failed: ${describeError(error)} (${batch.length} memories, probe ${modelWorks ? "answered" : "failed too"}, pending ${queue.size})`);
          return { classified: 0, failed: batch.length, skipped: false };
        }
        const verdicts = new Map();
        const unfinished = [];
        for (const item of batch) {
          const parts = item.parts.map((part) => (levels.has(part.id) ? { ...part, level: levels.get(part.id) } : part));
          if (parts.every((part) => part.level)) verdicts.set(item.id, strictest([item.floor, ...parts.map((part) => part.level)]));
          else unfinished.push([item, parts, item.parts.some((part) => levels.has(part.id))]);
        }
        store(verdicts);
        for (const id of verdicts.keys()) {
          queue.delete(id);
          givenUp.delete(id);
        }
        // Unclassified items go to the tail so other agents are not starved.
        // Only a memory that got no answer at all used up an attempt.
        let failed = 0;
        for (const [item, parts, answered] of unfinished) {
          if (answered) { toTail(item, { parts, attempts: 0 }); continue; }
          failed++;
          countAttempt(item);
        }
        logger?.info?.(`plur1bus-sensitivity: classified ${verdicts.size}/${batch.length} queued memories (pending ${queue.size})`);
        return { classified: verdicts.size, failed, skipped: false };
      } catch (error) {
        // Bleiben in der Warteschlange; nächster Lauf versucht es erneut.
        logger?.warn?.(`plur1bus-sensitivity: verdicts were not stored: ${describeError(error)}`);
        return { classified: 0, failed: batch.length, skipped: false };
      } finally {
        running = false;
      }
    },
  };
}
