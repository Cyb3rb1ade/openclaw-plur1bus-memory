import { groupSpeakerBody } from "./group-speaker-context.js";
import { DEFAULT_MEMORY_DISPLAY_CHARS } from "./inject-budget.js";
import { extractFallbackKeywords } from "./recall-keyword-fallback.js";
import { generateSummary, sliceUtf16Safe } from "./text-utils.js";

const sentenceBreaker = new Intl.Segmenter("en", { granularity: "sentence" });
const listStart = /^\s*(?:[-+*]\s+|\d+[.)]\s+|#{4,6}\s+)/u;
const words = /[\p{L}\p{N}]+/gu;

function* blocks(body) {
  let lines = [];
  for (const line of body.split("\n")) {
    if (!line.trim() || listStart.test(line)) {
      if (lines.length) yield lines.join("\n").trim();
      lines = [];
    }
    if (line.trim()) lines.push(line);
  }
  if (lines.length) yield lines.join("\n").trim();
}

function segmentSentences(text) {
  const sentences = [];
  for (const part of sentenceBreaker.segment(text)) {
    const literal = part.segment.trim();
    if (!literal) continue;
    const start = part.index + part.segment.indexOf(literal);
    sentences.push({ start, end: start + literal.length, text: literal });
  }
  return sentences;
}

function units(text, budget) {
  const out = [];
  for (const block of blocks(text)) {
    if (block.length <= budget) {
      out.push({ text: block });
      continue;
    }
    const sentences = segmentSentences(block);
    for (const [i, sentence] of sentences.entries()) {
      if (sentence.end - sentence.start <= budget) {
        out.push({ text: block.slice(sentence.start, sentence.end), block, sentences, i, budget });
      }
    }
  }
  return out;
}

function excerpt(unit) {
  if (!unit.sentences) return unit.text;
  const { block, sentences, i, budget } = unit;
  let first = i, last = i;
  while (first > 0 || last + 1 < sentences.length) {
    const previous = first, next = last;
    if (last + 1 < sentences.length && sentences[last + 1].end - sentences[first].start <= budget) last++;
    if (first > 0 && sentences[last].end - sentences[first - 1].start <= budget) first--;
    if (previous === first && next === last) break;
  }
  return block.slice(sentences[first].start, sentences[last].end);
}

// A partial match needs a shared start or end of a substantial word. This
// admits inflected forms and compound boundaries without a project lexicon.
function strength(term, word) {
  if (term === word) return 1;
  const [short, long] = term.length <= word.length ? [term, word] : [word, term];
  return short.length >= 5 && short.length >= 0.48 * long.length &&
    (long.startsWith(short) || long.endsWith(short)) ? 0.45 : 0;
}

function buildMatchScorer(terms) {
  const matchCache = new Map();
  return function measure(text) {
    const counts = new Map(), exact = new Set();
    const tokens = String(text || "").normalize("NFKC").toLowerCase().match(words) ?? [];
    for (const word of tokens) {
      if (!matchCache.has(word)) {
        matchCache.set(word, terms.map((t, i) => [i, strength(t, word)]).filter(([, w]) => w));
      }
      for (const [i, w] of matchCache.get(word)) {
        counts.set(i, (counts.get(i) ?? 0) + w);
        if (w === 1) exact.add(i);
      }
    }
    return { counts, exact, size: tokens.length };
  };
}

function termCoverage(measured, idf) {
  let sum = 0;
  for (const [i, w] of measured.counts) {
    sum += idf[i] * (measured.exact.has(i) ? 1 : Math.min(0.45, w));
  }
  return sum;
}

function windowLongSentence(sentenceText, terms, bodyBudget, omittedBefore, omittedAfter) {
  let bestPos = 0;
  let bestWeight = 0;
  for (const match of sentenceText.matchAll(words)) {
    const normalized = match[0].normalize("NFKC").toLowerCase();
    for (const term of terms) {
      const w = strength(term, normalized);
      if (w > bestWeight) {
        bestWeight = w;
        bestPos = match.index;
        if (w === 1) break;
      }
    }
    if (bestWeight === 1) break;
  }

  let start = bestPos <= Math.floor(bodyBudget * 0.25) && !omittedBefore
    ? 0
    : Math.max(0, bestPos - Math.min(40, Math.floor(bodyBudget * 0.15)));
  if (start > 0) {
    const ws = sentenceText.slice(start, bestPos).search(/\s+\S/);
    if (ws >= 0) {
      const nextWord = start + ws + sentenceText.slice(start + ws, bestPos).match(/\s+/)[0].length;
      if (nextWord <= bestPos) start = nextWord;
    }
  }

  const lead = omittedBefore || start > 0 ? "… " : "";
  const avail = bodyBudget - lead.length;
  if (avail <= 8) return "";

  if (sentenceText.length - start + (omittedAfter ? 2 : 0) <= avail) {
    const bodyPart = sliceUtf16Safe(sentenceText, start, sentenceText.length).trimEnd();
    return `${lead}${bodyPart}${omittedAfter ? " …" : ""}`;
  }

  const trail = " …";
  const maxSlice = avail - trail.length;
  if (maxSlice <= 4) return "";
  let end = start + maxSlice;
  const rawSlice = sliceUtf16Safe(sentenceText, start, end);
  const lastSpace = rawSlice.lastIndexOf(" ");
  if (lastSpace > Math.floor(maxSlice * 0.5) && start + lastSpace > bestPos) {
    end = start + lastSpace;
  }
  const bodyPart = sliceUtf16Safe(sentenceText, start, end).trimEnd();
  return bodyPart ? `${lead}${bodyPart}${trail}` : "";
}

/**
 * Add local, source-exact passages to semantic section results. Keep the old
 * ranking unless a long chapter beyond the original rank limit contains a
 * strong literal that qualifies by section or independently verified passage cosine.
 * @param {Array} scored Sections with unmodified text and their cosine scores.
 * @param {string} query Original text of the search.
 * @param {number} minScore Minimum score on the semantic path.
 * @param {number} topN Maximum number of returned sections.
 * @param {Function} verifyPassage Compute a cosine for the sole otherwise unqualified candidate.
 * @returns {Promise<Array>} Rank-ordered sections with optional literal evidence.
 */
export async function pickKnowledgePassages(scored, query, minScore, topN, verifyPassage) {
  const baseline = scored.filter(s => s.score >= minScore).slice(0, topN);
  if (!query || topN <= 0) return baseline;
  const terms = extractFallbackKeywords(query, { max: 12, minChars: 4 });
  if (!terms.length) return baseline;
  const docs = scored.map(section => {
    const head = sliceUtf16Safe(section.heading.replace(/\s+/gu, " "), 0, 80);
    const budget = DEFAULT_MEMORY_DISPLAY_CHARS - head.length - " — ".length;
    const body = section.text.slice(section.text.indexOf("\n") + 1).trim();
    const prefix = sliceUtf16Safe(generateSummary(body, 60), 0, budget);
    return { section, prefix, split: body.length > budget, units: units(body, budget) };
  });
  if (!docs.some(d => d.split)) return baseline;

  const measure = buildMatchScorer(terms);
  const df = terms.map(() => 0);
  let n = 0, total = 0;
  for (const doc of docs) for (const unit of doc.units) {
    unit.match = measure(unit.text);
    n++;
    total += unit.match.size;
    for (const i of unit.match.counts.keys()) df[i]++;
  }
  const winners = new Map();
  let rescue;
  for (const d of docs) {
    if (!d.split) continue;
    const old = measure(d.prefix);
    for (const unit of d.units) {
      const { counts, exact, size } = unit.match;
      const rare = [...exact].filter(i => terms[i].length >= 5 && df[i] <= Math.max(1, n * 0.20));
      if (!rare.length && !(counts.size >= 2 && exact.size >= 1)) continue;
      let score = 0;
      for (const [i, tf] of counts) {
        const idf = Math.log1p((n - df[i] + 0.5) / (df[i] + 0.5));
        score += idf * 2.2 * tf / (tf + 1.2 * (0.25 + 0.75 * size / Math.max(1, total / n)));
      }
      const winner = winners.get(d.section);
      if (winner && winner.score >= score) continue;
      const literal = excerpt(unit);
      const visible = d.prefix.includes(literal) ||
        [...counts.keys()].every(i => old.counts.has(i) && (!exact.has(i) || old.exact.has(i)));
      winners.set(d.section, { score, literal, visible, promotable: rare.length > 0 &&
        (counts.size >= 2 || rare.some(i => terms[i].length >= 7 && df[i] === 1)) });
    }
    const w = winners.get(d.section);
    if (w?.promotable && !baseline.includes(d.section) && (!rescue || w.score > rescue.score)) {
      rescue = { section: d.section, score: w.score };
    }
  }
  const selected = baseline.slice();
  let verifiedScore;
  if (rescue && !(rescue.section.score >= minScore)) {
    verifiedScore = await verifyPassage(winners.get(rescue.section).literal);
    if (!Number.isFinite(verifiedScore) || verifiedScore < minScore) rescue = undefined;
  }
  if (rescue) {
    if (selected.length >= topN) selected.pop();
    selected.push(rescue.section);
  }
  return selected.map(s => {
    const w = winners.get(s);
    if (s === rescue?.section && verifiedScore !== undefined) {
      return { ...s, score: verifiedScore, excerpt: w.literal };
    }
    if (w && !w.visible) return { ...s, excerpt: w.literal };
    return s;
  });
}

/**
 * Select a query-matched, sentence-bounded excerpt for a long memory record
 * whose full text exceeds `maxChars`. Preserves any group speaker prefix and
 * fills following sentences (`last + 1`) before preceding sentences (`first - 1`)
 * so values right after a matching sentence remain within budget.
 *
 * @param {object} entry Memory row or projected recall entry (`text`, optional `summary` and group fields).
 * @param {string} queryText Search or prompt text.
 * @param {number} [maxChars=DEFAULT_MEMORY_DISPLAY_CHARS] Display character budget.
 * @returns {string|null} Excerpt when a later sentence improves query coverage, or `null` to keep default display.
 */
export function selectQueryMatchedExcerpt(entry, queryText, maxChars = DEFAULT_MEMORY_DISPLAY_CHARS) {
  const fullText = typeof entry?.text === "string" ? entry.text : "";
  const budgetLimit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_MEMORY_DISPLAY_CHARS;
  if (!fullText || fullText.length <= budgetLimit) return null;
  if (typeof queryText !== "string" || !queryText.trim()) return null;

  const terms = extractFallbackKeywords(queryText, { max: 12, minChars: 4 });
  if (!terms.length) return null;

  const isGroup = entry?.origin === "group";
  const body = isGroup ? groupSpeakerBody(entry) : fullText;
  const header = isGroup && body.length < fullText.length
    ? fullText.slice(0, fullText.length - body.length)
    : "";
  const bodyBudget = budgetLimit - header.length;
  if (bodyBudget < 24 || body.length <= bodyBudget) return null;

  const sentences = segmentSentences(body);
  if (!sentences.length) return null;

  const measure = buildMatchScorer(terms);
  const df = terms.map(() => 0);
  let totalTokens = 0;
  const sentenceMeasures = sentences.map((sentence) => {
    const m = measure(sentence.text);
    totalTokens += m.size;
    for (const i of m.counts.keys()) df[i]++;
    return m;
  });
  const avgLen = Math.max(1, totalTokens / sentences.length);
  const idf = df.map((d) => Math.log1p((sentences.length - d + 0.5) / (d + 0.5)));

  let bestIndex = -1;
  let bestScore = 0;
  for (let i = 0; i < sentences.length; i++) {
    const m = sentenceMeasures[i];
    if (m.counts.size === 0) continue;
    let score = 0;
    for (const [termIdx, tf] of m.counts) {
      score += idf[termIdx] * 2.2 * tf / (tf + 1.2 * (0.25 + 0.75 * m.size / avgLen));
    }
    if (score > bestScore) {
      bestScore = score;
      bestIndex = i;
    }
  }
  if (bestIndex === -1) return null;

  const rawDefault = (typeof entry.summary === "string" && entry.summary.trim())
    ? entry.summary.trim()
    : generateSummary(fullText, 150);
  const visibleDefault = sliceUtf16Safe(rawDefault, 0, budgetLimit);
  const defaultBody = header && visibleDefault.startsWith(header)
    ? visibleDefault.slice(header.length)
    : visibleDefault;
  const defaultMeasure = measure(defaultBody);
  const bestMeasure = sentenceMeasures[bestIndex];
  if (bestMeasure.exact.size === 0 && bestMeasure.counts.size < 2 && defaultMeasure.counts.size > 0) {
    return null;
  }

  const alreadyCovered = [...bestMeasure.counts.keys()].every(
    (i) => defaultMeasure.counts.has(i) && (!bestMeasure.exact.has(i) || defaultMeasure.exact.has(i)),
  );
  if (alreadyCovered) return null;

  const defaultCoverage = termCoverage(defaultMeasure, idf);
  const bestCoverage = termCoverage(bestMeasure, idf);
  if (defaultMeasure.counts.size > 0 && !(defaultMeasure.exact.size === 0 && bestMeasure.exact.size >= 1) && bestCoverage <= defaultCoverage * 1.25) {
    return null;
  }

  let first = bestIndex;
  let last = bestIndex;
  const fits = (f, l) => {
    const leadLen = f > 0 ? 2 : 0;
    const trailLen = l + 1 < sentences.length ? 2 : 0;
    return leadLen + (sentences[l].end - sentences[f].start) + trailLen <= bodyBudget;
  };

  if (!fits(first, last)) {
    const windowText = windowLongSentence(
      sentences[bestIndex].text,
      terms,
      bodyBudget,
      first > 0,
      last + 1 < sentences.length,
    );
    if (!windowText || defaultBody.includes(windowText)) return null;
    return sliceUtf16Safe(`${header}${windowText}`, 0, budgetLimit);
  }

  // Prefer the immediately following sentence (`last + 1`) before preceding
  // sentences (`first - 1`) so values right after the matching sentence stay
  // inside the budget.
  while (first > 0 || last + 1 < sentences.length) {
    if (last + 1 < sentences.length && fits(first, last + 1)) {
      last++;
      continue;
    }
    if (first > 0 && fits(first - 1, last)) {
      first--;
      continue;
    }
    break;
  }

  const windowText = body.slice(sentences[first].start, sentences[last].end);
  if (!windowText || defaultBody.includes(windowText)) return null;
  const lead = first > 0 ? "… " : "";
  const trail = last + 1 < sentences.length ? " …" : "";
  return sliceUtf16Safe(`${header}${lead}${windowText}${trail}`, 0, budgetLimit);
}
