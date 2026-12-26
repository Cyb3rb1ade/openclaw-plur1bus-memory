/**
 * lib/text-utils.js — pure Text-Helpers (Tokenisierung, Similarity, Summary).
 *
 * Wird von Plugin (recall-pipeline + capture) und Doctor (dupes) gemeinsam
 * genutzt. Keine externe Dependency.
 */

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function resolveSliceIndex(value, length, defaultValue) {
  if (value === undefined) return defaultValue;
  if (value === Infinity) return length;
  if (value === -Infinity) return 0;
  const numeric = Number(value);
  if (Number.isNaN(numeric)) return 0;
  const int = Math.trunc(numeric);
  return int < 0 ? Math.max(0, length + int) : Math.min(length, int);
}

/**
 * Slice a string by UTF-16 code-unit bounds without leaving an isolated
 * leading low surrogate or trailing high surrogate at the cut boundaries.
 *
 * @param {string} str Input text.
 * @param {number} [start=0] Inclusive start index (UTF-16 code units).
 * @param {number} [end] Exclusive end index (UTF-16 code units).
 * @returns {string} Substring without split surrogate pairs at either edge.
 */
export function sliceUtf16Safe(str, start = 0, end = undefined) {
  const s = String(str ?? "");
  const len = s.length;
  let from = resolveSliceIndex(start, len, 0);
  let to = resolveSliceIndex(end, len, len);
  if (from >= to) return "";
  while (from < to && isLowSurrogate(s.charCodeAt(from))) from++;
  while (to > from && isHighSurrogate(s.charCodeAt(to - 1))) to--;
  return from >= to ? "" : s.slice(from, to);
}

/**
 * Copy of a request value whose strings are valid Unicode. A cut through an
 * emoji leaves half a surrogate pair, and strict providers refuse the whole
 * request for it (HTTP 400). The length of a string stays the same.
 *
 * @template T
 * @param {T} value String, or a JSON value with strings at any depth
 * @returns {T} The same text for valid strings; the input is never changed
 */
export function toWellFormedText(value) {
  if (typeof value === "string") return value.toWellFormed();
  if (Array.isArray(value)) return value.map(toWellFormedText);
  if (value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, toWellFormedText(entry)]));
  }
  return value;
}

// Emoji joined by U+200D, and the black flag with the tag letters of a region.
const EMOJI_SEQUENCE = /\p{Extended_Pictographic}[\ufe0f\p{Emoji_Modifier}]?(?:\u200d\p{Extended_Pictographic}[\ufe0f\p{Emoji_Modifier}]?)+|\u{1f3f4}[\u{e0020}-\u{e007f}]+/gu;
const LISTED_EMOJI = /^\p{RGI_Emoji}$/v;
const TEXT_STYLE_EMOJI = /(?!\p{Emoji_Presentation})\p{Extended_Pictographic}(?!\p{Emoji_Modifier})/gu;

/** Whether Unicode lists the sequence, also when it was written without its U+FE0F. */
function isListedEmoji(sequence) {
  return LISTED_EMOJI.test(sequence.replaceAll("\ufe0f", "").replace(TEXT_STYLE_EMOJI, "$&\ufe0f"));
}

/**
 * Replace invisible characters, but not the ones inside an emoji that Unicode
 * lists (professions, families, flags). Any other joiner or tag could hide text.
 *
 * @param {string} text Input text.
 * @param {RegExp} pattern Global pattern without capture groups; each match is one character.
 * @param {(match: string) => string} replace Replacement for a match outside of such emoji.
 * @returns {string}
 */
export function replaceOutsideEmoji(text, pattern, replace) {
  const kept = new Set();
  for (const { 0: sequence, index } of text.matchAll(EMOJI_SEQUENCE)) {
    if (!isListedEmoji(sequence)) continue;
    for (let i = 0; i < sequence.length; i++) kept.add(index + i);
  }
  return text.replace(pattern, (match, offset) => kept.has(offset) ? match : replace(match));
}

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/**
 * Split a text into pages without cutting a visible character (emoji sequence,
 * flag, letter with accents) in two, unless it alone is longer than a page.
 *
 * @param {string} text Input text.
 * @param {number} max Most code points on a page.
 * @param {(char: string) => number} [width] Weight of one code point, 1 by default.
 * @returns {string[]} The pages; joined, they are the text.
 */
export function splitTextPages(text, max, width = () => 1) {
  const pages = [];
  let page = "";
  let size = 0;
  const add = (part, partSize) => {
    if (page && size + partSize > max) {
      pages.push(page);
      page = "";
      size = 0;
    }
    page += part;
    size += partSize;
  };
  for (const { segment } of graphemes.segment(text)) {
    let total = 0;
    for (const char of segment) total += width(char);
    if (total <= max) add(segment, total);
    else for (const char of segment) add(char, width(char));
  }
  if (page) pages.push(page);
  return pages;
}

/**
 * Tokenisiert Text zu einem Set unique words ≥4 Zeichen.
 * Lowercased, NFKD-normalisiert, alles außer Buchstaben/Zahlen → space.
 */
export function tokenize(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}\s]/gu, " ")
      .split(/\s+/)
      .filter(w => w.length >= 2),
  );
}

/**
 * Jaccard-Similarity zwischen zwei Texten basierend auf tokenize().
 * @returns {number} in [0, 1]; 0 wenn ein Text leer.
 */
export function jaccardSimilarity(a, b) {
  const sa = tokenize(a);
  const sb = tokenize(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

// LanceDB rows carry an Arrow Vector: `length` is right, but `vector[0]` is undefined.
const vectorValues = (vector) => (typeof vector?.toArray === "function" ? vector.toArray() : vector);

/**
 * Cosine-Similarity zwischen zwei Vektoren gleicher Länge (Array, typed array or LanceDB column value).
 * @returns {number} in [-1, 1]; 0 bei verschiedenen Längen, Null-Vektor oder nicht endlichen Werten.
 */
export function cosineSimilarityVec(a, b) {
  a = vectorValues(a);
  b = vectorValues(b);
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const similarity = dot / (Math.sqrt(na) * Math.sqrt(nb));
  return Number.isFinite(similarity) ? similarity : 0;
}

/**
 * Generiert eine Summary durch Wort-Truncation.
 * Sucht die letzte vollständige Satzgrenze (., !, ?) vor maxWords.
 * Wenn keine Satzgrenze innerhalb von maxWords ± 10% gefunden wird,
 * schneidet hart am Wortende ab.
 * Acronyme gehen nicht verloren — es wird nie mitten in ein Wort geschnitten.
 * Kein LLM — pure deterministische Truncation.
 */
export function generateSummary(text, maxWords = 150) {
  const str = String(text).trim();
  const words = str.split(/\s+/);
  if (words.length <= maxWords) return str;

  const lowerBound = Math.ceil(maxWords * 0.9);

  // Position nach dem maxWords-ten Wort finden
  let wordCount = 0;
  let cutPos = 0;
  const regex = /\S+/g;
  let match;
  while ((match = regex.exec(str)) !== null) {
    wordCount++;
    if (wordCount === maxWords) {
      cutPos = match.index + match[0].length;
      break;
    }
  }

  const beforeCut = str.slice(0, cutPos);

  // Letzte Satzgrenze vor cutPos suchen, die im ±10%-Fenster liegt
  let lastBoundary = -1;
  for (let i = beforeCut.length - 1; i >= 0; i--) {
    const ch = beforeCut[i];
    if (ch === "." || ch === "!" || ch === "?") {
      const textUpToBoundary = beforeCut.slice(0, i + 1).trimEnd();
      const wordsUpToBoundary = textUpToBoundary.split(/\s+/).length;
      if (wordsUpToBoundary >= lowerBound && wordsUpToBoundary <= maxWords) {
        lastBoundary = i + 1;
        break;
      }
    }
  }

  if (lastBoundary !== -1) {
    return beforeCut.slice(0, lastBoundary).trimEnd();
  }

  // Harte Wortgrenze
  return beforeCut.trimEnd() + "…";
}

/**
 * Bestimmt die Prioritäts-Multiplikator für eine Memory.
 */
function getPriorityMultiplier(memoryClass, category) {
  if (memoryClass === "core" || category === "canonical") return 1.5;
  if (category === "project" || category === "decision") return 1.0;
  return 0.6;
}

/**
 * Komprimiert ein Array von Memories für einen Prompt unter Einhaltung
 * eines Token-Budgets (max. Wörter insgesamt).
 *
 * @param {Array<{entry:{id,text,summary,category,memoryClass}}>} memories
 * @param {number} tokenBudget — maximale Gesamtwortzahl
 * @returns {string} komprimierte, nicht-leere Memories, zeilenweise getrennt
 */
export function compressMemoriesForPrompt(memories, tokenBudget) {
  return compressMemorySlotsForPrompt(memories, tokenBudget).filter(Boolean).join("\n");
}

/**
 * Compress memories into their original aligned prompt slots.
 * @param {Array<{entry:{id,text,summary,category,memoryClass}}>} memories
 * @param {number} tokenBudget Maximum total word count.
 * @returns {string[]} One compressed string or an empty string per input memory.
 */
export function compressMemorySlotsForPrompt(memories, tokenBudget) {
  if (!memories || memories.length === 0) return [];

  const base = tokenBudget / memories.length;

  // Initiale Allokationen nach Priorität
  const allocations = memories.map((m) => {
    const mul = getPriorityMultiplier(m.entry.memoryClass, m.entry.category);
    return {
      entry: m.entry,
      maxWords: Math.max(0, Math.floor(base * mul)),
      priority: mul,
    };
  });

  let total = allocations.reduce((s, a) => s + a.maxWords, 0);

  // Wenn Budget überschritten: lower-priority Memories zuerst reduzieren
  if (total > tokenBudget) {
    let excess = total - tokenBudget;
    // Sortiere nach Priorität aufsteigend (niedrigste zuerst)
    const order = allocations
      .map((a, idx) => ({ idx, priority: a.priority }))
      .sort((a, b) => a.priority - b.priority);

    let pointer = 0;
    while (excess > 0 && pointer < order.length) {
      const currentPriority = order[pointer].priority;
      const samePriority = order.filter((o) => o.priority === currentPriority);
      let reducedInRound = true;

      while (excess > 0 && reducedInRound) {
        reducedInRound = false;
        for (const o of samePriority) {
          if (excess === 0) break;
          if (allocations[o.idx].maxWords > 0) {
            allocations[o.idx].maxWords--;
            excess--;
            reducedInRound = true;
          }
        }
      }

      pointer += samePriority.length;
    }
  }

  return allocations.map((a) => {
    if (a.maxWords <= 0) return "";
    const source = a.entry.summary || a.entry.text || "";
    return generateSummary(source, a.maxWords);
  });
}
