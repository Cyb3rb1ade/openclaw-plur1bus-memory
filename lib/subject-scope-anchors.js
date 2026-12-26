import { sessionChatRoute } from "./chat-route.js";
/**
 * Deterministic scope and property anchors for chat memories.
 *
 * No model call. Capture and recall only normalize text and metadata that
 * are already in hand: thread and group labels, path and component names,
 * config keys, ticket ids, quoted terms, and a few subject-attribute
 * patterns in German and English. Each side keeps at most four keys.
 */

const MAX_ANCHORS = 4;
const KEY_PATTERN = /^[a-z0-9_]{3,64}$/u;
export const SCOPE_DISAMBIGUATION_BOOST = 0.06;
const BOOST_MAX = 0.25;

const GENERIC = new Set([
  "limit", "status", "value", "wert", "stand", "name", "type", "user", "group", "chat",
  "thread", "memory", "update", "info", "data", "text", "item", "flag", "mode", "state",
  "size", "count", "date", "time", "key", "id", "path", "file", "config", "setting",
  "option", "default", "true", "false", "enabled", "buffer", "port", "system", "thing",
  "general", "main", "telegram", "direct", "home", "all",
]);

const PROPERTY_SUFFIX = /(?:grenze|limit|quote|quota|frist|termin|deadline|zustand|schluessel|groesse|pfad|kontingent|zustaendigkeit|owner|threshold|boundary)$/u;
const PATH_RE = /\b(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+\.[\p{L}\p{N}]{1,8}\b/gu;
const CONFIG_RE = /\b[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,6}\b/gi;
const SNAKE_RE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+){1,6}\b/gi;
const TICKET_RE = /\b[A-Z][A-Z0-9]{1,12}-\d{1,6}\b/g;
const QUOTED_RE = /`([^`\n]{2,80})`|[„"]([^“"\n]{2,80})[“"]/gu;
const COMPONENT_RE = /\b[\p{L}][\p{L}\p{N}]+(?:-[\p{L}\p{N}]+){1,4}\b/gu;
const DE_SUBJECT_RE = /(?:^|[^\p{L}\p{N}_])([\p{L}][\p{L}\p{N}]{3,48})\s+(?:steht|liegen|liegt|beträgt|betraegt|ist|sind|bleibt|bleiben|gilt|wurde|wird)\b/giu;
const EN_SUBJECT_RE = /(?:^|[^\p{L}\p{N}_])([a-z][a-z0-9_]{2,48})\s+(?:is|are|was|were|equals|stands)\b/giu;
const EN_PHRASE_RE = /\b([a-z]{3,}(?:\s+[a-z]{3,}){1,3})\s+(?:is|are|was|were|stands|equals)\b/giu;
const SET_RE = /\b(?:set|setzen|setzt|verdoppeln|double|raise|senken)\s+(?:den|die|das|the\s+)?([a-zA-Z][\w.-]{2,48})\s+(?:auf|to)\b/giu;
const THREAD_MENTION_RE = /\bthreads?[:\s_-]+([a-z0-9][\w:-]{0,40})/giu;

function splitCamel(value) {
  return value.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1_$2");
}

function canonicalize(value) {
  if (typeof value !== "string") return "";
  const folded = splitCamel(value).normalize("NFKC").trim().toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss");
  const key = folded.replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/gu, "").replace(/_+/g, "_");
  return KEY_PATTERN.test(key) && !GENERIC.has(key) ? key : "";
}

function propertyKey(value) {
  const raw = canonicalize(value).replace(/^(?:the|der|die|das|den|ein|eine)_/u, "");
  const key = KEY_PATTERN.test(raw) && !GENERIC.has(raw) ? raw : "";
  if (!key) return "";
  if (key.includes("_") || key.length >= 8 || PROPERTY_SUFFIX.test(key)) return key;
  return "";
}

function push(list, key, score, index) {
  if (!key) return;
  list.push({ key, score, index });
}

function take(list) {
  const seen = new Set();
  return list
    .sort((a, b) => b.score - a.score || b.key.length - a.key.length || a.index - b.index)
    .filter((item) => {
      if (seen.has(item.key)) return false;
      seen.add(item.key);
      return true;
    })
    .slice(0, MAX_ANCHORS)
    .map((item) => item.key);
}

function collectProperties(text, properties) {
  const source = typeof text === "string" ? text : "";
  for (const match of source.matchAll(CONFIG_RE)) push(properties, propertyKey(match[0]), 5, match.index);
  for (const match of source.matchAll(TICKET_RE)) push(properties, propertyKey(match[0]), 5, match.index);
  for (const match of source.matchAll(SNAKE_RE)) push(properties, propertyKey(match[0]), 4, match.index);
  for (const match of source.matchAll(QUOTED_RE)) push(properties, propertyKey(match[1] || match[2] || ""), 3, match.index);
  for (const match of source.matchAll(DE_SUBJECT_RE)) push(properties, propertyKey(match[1]), 4, match.index);
  for (const match of source.matchAll(EN_SUBJECT_RE)) push(properties, propertyKey(match[1]), 4, match.index);
  for (const match of source.matchAll(EN_PHRASE_RE)) push(properties, propertyKey(match[1]), 4, match.index);
  for (const match of source.matchAll(SET_RE)) push(properties, propertyKey(match[1]), 4, match.index);
  for (const match of source.matchAll(COMPONENT_RE)) {
    const key = propertyKey(match[0]);
    if (key && PROPERTY_SUFFIX.test(key)) push(properties, key, 4, match.index);
  }
}

function collectScopes(text, meta, scopes) {
  const thread = typeof meta.threadId === "string" ? meta.threadId.trim() : "";
  if (thread) push(scopes, canonicalize(`thread_${thread}`), 5, 0);
  const title = canonicalize(meta.groupTitle || "");
  if (title) push(scopes, title, 4, 1);
  const sessionKey = typeof meta.sessionKey === "string" ? meta.sessionKey : "";
  const sessionThread = sessionChatRoute(sessionKey).threadId;
  if (sessionThread) push(scopes, canonicalize(`thread_${sessionThread}`), 5, 2);
  const source = typeof text === "string" ? text : "";
  for (const match of source.matchAll(THREAD_MENTION_RE)) push(scopes, canonicalize(`thread_${match[1]}`), 5, match.index);
  for (const match of source.matchAll(PATH_RE)) {
    const bare = match[0].replace(/\.[^.\/]+$/u, "");
    push(scopes, canonicalize(bare), 4, match.index);
  }
  for (const match of source.matchAll(COMPONENT_RE)) {
    const key = canonicalize(match[0]);
    if (!key || PROPERTY_SUFFIX.test(key)) continue;
    push(scopes, key, 3, match.index);
  }
}

/**
 * Anchors for one memory or one query.
 * @param {{text?: string, summary?: string, groupTitle?: string, threadId?: string, sessionKey?: string}} [memory]
 * @returns {{scopeAnchors: string[], propertyAnchors: string[]}}
 */
export function extractSubjectScopeAnchors(memory = {}) {
  const text = [memory.text, memory.summary].filter((part) => typeof part === "string" && part).join("\n");
  const properties = [];
  const scopes = [];
  collectProperties(text, properties);
  collectScopes(text, memory, scopes);
  return {
    scopeAnchors: take(scopes),
    propertyAnchors: take(properties),
  };
}

/**
 * Resolve recall.scopeDisambiguation. Omitted config stays on.
 * @param {object|boolean|undefined} raw
 * @returns {{enabled: boolean, boost: number}}
 */
export function resolveScopeDisambiguationConfig(raw) {
  if (raw === false) return { enabled: false, boost: SCOPE_DISAMBIGUATION_BOOST };
  const cfg = raw && typeof raw === "object" ? raw : {};
  const boost = Number(cfg.boost);
  return {
    enabled: cfg.enabled !== false,
    boost: Number.isFinite(boost) && boost >= 0 && boost <= BOOST_MAX ? boost : SCOPE_DISAMBIGUATION_BOOST,
  };
}

function rankScore(row) {
  if (Number.isFinite(row?.rerankScore)) return row.rerankScore;
  if (Number.isFinite(row?.weightedScore)) return row.weightedScore;
  const score = Number(row?.score);
  return Number.isFinite(score) ? score : 0;
}

/**
 * Capped score bonus before the final recall cut.
 * Adds nothing and does not change ACL or origin decisions. A candidate
 * gets the bonus once when its text or thread/group metadata carries an
 * anchor the query names.
 * @param {object[]} results Recall rows `{entry, score}`.
 * @param {string} query
 * @param {{enabled?: boolean, boost?: number}} config Resolved config.
 * @returns {object[]}
 */
export function applyScopeDisambiguation(results, query, config) {
  const resolved = resolveScopeDisambiguationConfig(config);
  if (!resolved.enabled || !Array.isArray(results) || results.length < 2) return results;
  const named = extractSubjectScopeAnchors({ text: typeof query === "string" ? query : "" });
  const wanted = new Set([...named.scopeAnchors, ...named.propertyAnchors]);
  if (wanted.size === 0) return results;
  const boost = resolved.boost ?? SCOPE_DISAMBIGUATION_BOOST;
  const decorated = results.map((row, index) => {
    const entry = row?.entry;
    if (!entry || row.scopeAnchorBoost) return { row, index, matched: false, rank: rankScore(row) };
    const anchors = extractSubjectScopeAnchors({
      text: entry.text,
      summary: entry.summary,
      groupTitle: entry.groupTitle,
      threadId: entry.threadId,
      sessionKey: entry.sessionKey,
    });
    const matched = anchors.scopeAnchors.some((key) => wanted.has(key))
      || anchors.propertyAnchors.some((key) => wanted.has(key));
    return { row, index, matched, rank: rankScore(row) + (matched ? boost : 0) };
  });
  decorated.sort((a, b) => b.rank - a.rank || Number(b.matched) - Number(a.matched) || a.index - b.index);
  return decorated.map(({ row, matched }) => {
    if (!matched || !boost) return row;
    const next = { ...row, score: (Number(row.score) || 0) + boost, scopeAnchorBoost: boost };
    if (Number.isFinite(row.rerankScore)) next.rerankScore = row.rerankScore + boost;
    if (Number.isFinite(row.weightedScore)) next.weightedScore = row.weightedScore + boost;
    return next;
  });
}
