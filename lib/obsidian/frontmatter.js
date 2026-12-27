/**
 * The only reader and scalar encoder for PLUR1BUS metadata headers: records,
 * bundles, memory mirrors, bridge cards and KNOWLEDGE.md. Add syntax here and
 * to tests/obsidian-frontmatter-contract.test.js, never in a caller.
 */

/**
 * Encode one value on a single line.
 * @param {*} value
 * @param {{limit?: number, keywords?: boolean, plain?: boolean}} [profile] keywords=false only reproduces
 *   bundles of earlier releases. plain quotes hand-edited cards only where the reader needs it.
 * @returns {string}
 */
export function yamlScalar(value, { limit = 2000, keywords = true, plain = false } = {}) {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  const text = String(value).replace(/\r\n?|\n/g, " ").slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
  // Keep string identifiers distinct from YAML numbers, booleans and null.
  if (keywords && /^(?:true|false|null|yes|no|on|off|~|[+]?\d+(?:\.\d*)?(?:e[+]?\d+)?|\.\d+|0x[\da-f]+|0o[0-7]+)$/i.test(text)) return JSON.stringify(text);
  if (plain) return yamlReference(text);
  if (!text || /[:#{}\[\],&*?|\-<>=!%@`"']|\s$|^\s/.test(text)) return JSON.stringify(text);
  return text;
}

/** Render one field, including block lists. */
export function yamlField(key, value, profile) {
  return Array.isArray(value)
    ? [`${key}:`, ...value.map(item => `  - ${yamlScalar(item, profile)}`)].join("\n")
    : `${key}: ${yamlScalar(value, profile)}`;
}

/** Records sort their keys. Bundles keep insertion order and a shorter limit. */
export function formatFrontmatter(frontmatter = {}, body = "", { sort = true, ...profile } = {}) {
  const keys = Object.keys(frontmatter);
  if (sort) keys.sort();
  return ["---", ...keys.map(key => yamlField(key, frontmatter[key], profile)), "---", ""].join("\n")
    + String(body || "").replace(/^\n+/, "");
}

const referenceFields = new Set(["sourceRefs", "source_refs", "memoryIds", "memory_ids", "source_memories"]);
const listFields = new Set([...referenceFields, "tags", "topics"]);
// Identifiers stay text, even when they look like a number, boolean or null.
const idFields = new Set(["id", "plur1bus_id", "memory_id", "memoryId", "target", "bundleId", "reviewBundleId", "review_bundle_id",
  "agentId", "agent_id", "workspaceId", "workspace_id", "workspaceKey", ...referenceFields]);

// Text for people and lookups. Everything else may be a number or boolean.
const textFields = new Set(["agent", "title", "statement", "summary", "text", "reason", "name", "topic", "label",
  "category", "storedBy", "origin", "status", "content_hash", "preconditionHash", "hash"]);

/** Strip a YAML comment only after a complete scalar and whitespace. */
function withoutComment(raw) {
  const value = raw.trim();
  if (value.startsWith("#")) return "";
  if (value.startsWith('"') || value.startsWith("'")) {
    return /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')[ \t]+#/.exec(value)?.[1] ?? value;
  }
  return value.split(/[ \t]#/, 1)[0].trimEnd();
}

function decodeScalar(key, value) {
  if (/^'(?:[^']|'')*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  if (/^(["']).*\1$/s.test(value) && value.length > 1) {
    try { return JSON.parse(value); } catch { return value.slice(1, -1); }
  }
  if (idFields.has(key)) return value;
  if (value === "null") return null;
  if (textFields.has(key)) return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
}

/** Decode a validated reference without coercing YAML-like identifiers. */
function sourceId(value) {
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (value.startsWith('"')) {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value;
}

/** Parse one flat reference, including its exact end for block and flow callers. */
function readReferenceScalar(raw, offset = 0, block = false) {
  if (block && !/^['"]/.test(raw)) {
    if (/^[!&*#|>'"%@`]|^[-?:](?=[ \t]|$)|^[\[\]{}]|:(?:[ \t]|$)/u.test(raw)) return null;
    return raw ? { id: raw, end: raw.length } : null;
  }
  const scalar = /"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?![!&*#|>'"%@`]|[-?:](?=[ \t,\]]|$))[^\s,\[\]{}]+(?:[ \t]+(?!#)[^\s,\[\]{}]+)*/uy;
  scalar.lastIndex = offset;
  const match = scalar.exec(raw);
  if (!match || (!/^['"]/.test(match[0]) && /:(?:[ \t]|$)/.test(match[0]))) return null;
  const id = sourceId(match[0]);
  return id ? { id, end: scalar.lastIndex } : null;
}

/** Return null on malformed or unsupported syntax, including trailing text. */
function referenceFlowList(raw, nextLine = () => null) {
  // Read only flat scalar lists. Keep an unrecognized list distinct from [].
  if (!raw.startsWith("[")) return null;
  const ids = [];
  let offset = 1, needComma = false;
  while (raw != null) {
    while (raw[offset] === " " || raw[offset] === "\t") offset++;
    if (offset === raw.length || (raw[offset] === "#" && (!offset || /[ \t]/.test(raw[offset - 1])))) {
      raw = nextLine();
      offset = 0;
      continue;
    }
    if (raw[offset] === "]") return /^\](?:[ \t]+#.*|[ \t]*)$/.test(raw.slice(offset)) ? ids : null;
    if (needComma) {
      if (raw[offset++] !== ",") return null;
      needComma = false;
      continue;
    }
    const item = readReferenceScalar(raw, offset);
    if (!item) return null;
    ids.push(item.id);
    offset = item.end;
    needComma = true;
  }
  return null;
}

/** Encode a reference without quotes whenever the reader returns it unchanged. */
export function yamlReference(id) {
  const text = String(id);
  return withoutComment(text) === text && !/[\r\n]/.test(text) && !/^["']/.test(text)
    && readReferenceScalar(text, 0, true) ? text : JSON.stringify(text);
}

/**
 * Locate the header without interpreting it. Offsets refer to the original text.
 * @param {string} content
 * @returns {{found: boolean, malformed: boolean, open: string, eol: string, raw: string, body: string}}
 */
export function splitFrontmatter(content) {
  const text = String(content || "");
  const open = /^\uFEFF?---(\r?\n)/.exec(text);
  const header = open && /^(?:([\s\S]*?)\r?\n)??---(?:\r?\n|$)/.exec(text.slice(open[0].length));
  return {
    found: Boolean(header),
    malformed: Boolean(open && !header),
    open: open?.[0] ?? "",
    eol: open?.[1] ?? "\n",
    raw: header?.[1] ?? "",
    body: header ? text.slice(open[0].length + header[0].length) : text,
  };
}

export const isGap = line => !line.trim() || line.trimStart().startsWith("#");
const KEY = /^([A-Za-z0-9_-]+):([^]*)$/;
// Obsidian allows any property name. Quoted, dotted or spaced keys must not
// become part of the field above them.
const FOREIGN_KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#"'[\]{},&*!|>%@`-][^#]*?|-[^\s#][^#]*?)[ \t]*:(?:[ \t]([^]*))?$/;

/**
 * Group physical lines by their key. Everything up to the next key belongs to the field.
 * @returns {{key: string, inline: string, rest: string[], lines: string[]}[]}
 */
export function headerFields(raw) {
  const fields = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = KEY.exec(line) ?? FOREIGN_KEY.exec(line);
    if (match) fields.push({ key: decodeScalar("id", match[1]), inline: (match[2] ?? "").trim(), rest: [], lines: [line] });
    else if (fields.length) {
      fields.at(-1).rest.push(line);
      fields.at(-1).lines.push(line);
    }
  }
  return fields;
}

/** blank: no value. empty: explicit []. invalid: present, but not completely understood. */
function interpretField({ key, inline, rest }) {
  const list = listFields.has(key), reference = referenceFields.has(key);
  const lines = [...rest];
  if (list) {
    let flow = inline;
    if (!withoutComment(flow)) {
      const next = lines.findIndex(line => !isGap(line));
      if (next >= 0 && /^[ \t]+\[/.test(lines[next])) flow = lines.splice(0, next + 1).at(-1).trim();
    }
    if (flow.startsWith("[")) {
      const ids = referenceFlowList(flow, () => lines.shift() ?? null);
      if (!ids || (reference && !lines.every(isGap))) return { state: "invalid", value: inline };
      return { state: ids.length ? "valid" : "empty", value: ids };
    }
  }
  const value = withoutComment(inline);
  const items = [];
  let invalid = false, indent;
  for (const line of lines) {
    if (isGap(line)) continue;
    const item = (list ? /^\s*-\s+([^]+)$/ : /^\s+-\s+([^]+)$/).exec(line);
    if (!item) {
      if (!reference) break;
      invalid = true;
      continue;
    }
    // A deeper dash continues the item above, it is no identifier of its own.
    indent ??= line.indexOf("-");
    if (reference && line.indexOf("-") !== indent) invalid = true;
    const scalar = withoutComment(item[1]);
    if (/^(?:""|'')$/.test(scalar)) continue;
    if (reference && readReferenceScalar(scalar, 0, true)?.end !== scalar.length) invalid = true;
    if (scalar) items.push(decodeScalar(key, scalar));
  }
  const blank = value === "" || (reference && /^(?:null|~)$/i.test(value));
  if (reference && !blank) invalid = true;
  if (items.length) return { state: invalid ? "invalid" : "valid", value: items };
  if (blank) return { state: invalid ? "invalid" : "blank", value: [] };
  if (/^\[[ \t]*\]$/.test(value)) return { state: "empty", value: [] };
  return { state: invalid ? "invalid" : "valid", value: decodeScalar(key, value) };
}

/**
 * Read a header. A repeated key keeps its last value, but repeated references
 * are never treated as a complete list.
 * @param {string} content
 * @param {{card?: boolean}} [options] card: editable cards use "" for missing scalars, including null identifiers.
 * @returns {{frontmatter: Object, body: string, rawFrontmatter: string, eol: string, fields: Map<string, {state: string, count: number, text: string}>, invalidReferences?: true}}
 */
export function parseFrontmatter(content, { card = false } = {}) {
  const { raw, body, eol } = splitFrontmatter(content);
  const frontmatter = {};
  const fields = new Map();
  for (const field of headerFields(raw)) {
    const { key } = field;
    let { state, value } = interpretField(field);
    const count = (fields.get(key)?.count ?? 0) + 1;
    if (referenceFields.has(key) && count > 1) state = "invalid";
    if (card && (state === "blank" || (state === "empty" && !listFields.has(key))
        || (idFields.has(key) && /^(?:null|~)$/i.test(withoutComment(field.inline))))) value = "";
    frontmatter[key] = value;
    fields.set(key, { state, count, text: field.lines.join("\n") });
  }
  const invalid = [...referenceFields].some(key => fields.get(key)?.state === "invalid");
  return { frontmatter, body, rawFrontmatter: raw, eol, fields, ...(invalid ? { invalidReferences: true } : {}) };
}

/**
 * Replace single fields. Every other line keeps its text and position, including
 * comments and repeated keys. New fields follow at the end, or in the given order
 * when there is no header yet.
 * @param {string} content
 * @param {Object} updates
 * @param {Object} [profile] see yamlScalar
 * @returns {string}
 */
export function updateFrontmatter(content, updates, profile) {
  const { found, open, eol, raw, body } = splitFrontmatter(content);
  const pending = new Map(Object.entries(updates));
  const lines = [];
  if (found && raw) {
    const fields = headerFields(raw);
    const all = raw.split(/\r?\n/);
    lines.push(...all.slice(0, all.length - fields.reduce((sum, field) => sum + field.lines.length, 0)));
    for (const field of fields) {
      if (!Object.hasOwn(updates, field.key)) lines.push(...field.lines);
      else {
        // A repeated own key is replaced once. Comments below it stay.
        if (pending.has(field.key)) lines.push(yamlField(field.key, updates[field.key], profile));
        pending.delete(field.key);
        const value = field.rest.findLastIndex(line => !isGap(line));
        lines.push(...field.rest.slice(value + 1));
      }
    }
  }
  for (const [key, value] of pending) lines.push(yamlField(key, value, profile));
  return (found ? open : "---" + eol) + [...lines, "---", ""].join("\n").replaceAll("\n", eol) + body.replace(/^[\r\n]+/, "");
}

export { normalizedMarkdown, visibleSourceEntries, visibleSourceLines } from "./visible-markdown.js";
