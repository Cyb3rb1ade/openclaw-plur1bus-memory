import { validateOwnershipTuple } from "./acl-middleware.js";
import { isCoreMemory, isManualCoreMarker } from "./memory-dynamics.js";
import { effectiveSensitivity } from "./recall-context.js";
import { classifySensitivityByRules, SENSITIVITY_LEVELS } from "./sensitivity.js";

/** @param {object} row Stored or proposed card. @returns {boolean} */
export function protectedFromMerge(row) {
  return isCoreMemory(row) || row.neverForget === 1n || isManualCoreMarker(row);
}

/**
 * Without the switch back to "semantic", only the same text may disappear
 * automatically. Similar statements stay separate until a person decides.
 * @param {object} [merging] Merging config. @returns {"exact"|"semantic"}
 */
export const resolveMergePolicy = merging => merging?.policy === "semantic" ? "semantic" : "exact";

/** The one normalization allowed before a verbatim comparison. @param {string} text @returns {string} */
export const withLineFeeds = text => text.replace(/\r\n?/g, "\n");

/** Compare verbatim. Only the style of line endings may differ. @param {string} a @param {string} b @returns {boolean} */
export function isSameText(a, b) {
  return typeof a === "string" && typeof b === "string" && withLineFeeds(a) === withLineFeeds(b);
}

/** Decide whether one text may replace the other without a person. @param {string} a @param {string} b @param {string} policy @returns {boolean} */
export function isAutomaticDuplicate(a, b, policy) {
  return policy === "semantic" ? isSafeDuplicate(a, b) : isSameText(a, b);
}

/** @param {object} a @param {object} b @returns {boolean} Same absolute retention deadline. */
export function sameRetention(a, b) {
  return Number(a.expiresAt ?? 0) === Number(b.expiresAt ?? 0);
}

/** @param {string} level @returns {number} Unclassified is stricter than personal, only an explicit verdict is confidential. */
export function sensitivityProtectionRank(level) {
  if (level === "banal") return 1;
  if (level === "personal") return 2;
  if (level === "confidential") return 4;
  // Unclassified ("") is fail-closed in foreign recall, yet stays promotable
  // and reclassifiable; only explicit "confidential" outranks it.
  return 3;
}

/**
 * The verdicts without the suspicion that an unnamed loss casts on every unjudged memory. A copy, a version or a
 * synthesis is unjudged as well and stays under that suspicion by itself, so it must be neither stored nor compared.
 * @param {(id: string, coveredUntil?: number) => object|null} [lookup] Sidecar verdicts.
 * @returns {(id: string, coveredUntil?: number) => object|null}
 */
export const attributedVerdicts = lookup => (...args) => {
  const verdict = lookup?.(...args);
  return verdict?.unnamed ? null : verdict ?? null;
};

/**
 * A model verdict can describe only a prefix. It determines the effective
 * protection of the retained card, never that of the incoming full text.
 * @param {object} entry Stored row. @param {object} target Proposed row fields.
 * @param {(id: string, coveredUntil?: number) => object|null} [lookup] Sidecar verdicts. @returns {boolean}
 */
export function sameEvidence(entry, target, lookup = null) {
  if ((entry.origin || "dm") !== (target.origin || "dm")
      || ["sourceUrl", "evidenceQuote"].some(field => String(entry[field] ?? "") !== String(target[field] ?? ""))
      || ["validFrom", "validUntil"].some(field => Number(entry[field] ?? 0) !== Number(target[field] ?? 0))) return false;
  // At the storage limit a matching prefix cannot establish a common source.
  if (target.sourceUrl?.length >= 500 || target.evidenceQuote?.length >= 200) return false;
  const kept = effectiveSensitivity(entry, attributedVerdicts(lookup));
  return sensitivityProtectionRank(kept.sensitivity) >= sensitivityProtectionRank(target.sensitivity);
}

/** @param {object} entry @param {object} target @param {object} aliases @returns {boolean} Same scope, owner, workspace and deadline. */
export function sameStoreBinding(entry, target, aliases) {
  const owner = validateOwnershipTuple(entry, aliases).bindings;
  return !!owner && (entry.scope || "agent-private") === target.scope
    && owner.agentId === target.agentId && owner.ownerUserId === target.ownerUserId
    && owner.workspaceIdentity === target.workspaceIdentity && sameRetention(entry, target);
}

/**
 * Preserve the strictest source verdict without certifying a synthesis as LLM-reviewed.
 * Only "confidential" keeps its model as the source: stored as an answer of the
 * rules, a milder verdict about the new text could lift it again.
 * A "confidential" that is only assumed, because the verdict of a source was
 * lost or it never had one, gets no source: the new text then waits for a
 * verdict of its own instead of being withheld for good.
 * @param {object[]} sources @param {string} text @param {object} store
 * @returns {{sensitivity: string, sensitivitySource: string}}
 */
export function synthesisSensitivity(sources, text, store) {
  const lookup = attributedVerdicts((...args) => store?.lookup(...args));
  const verdicts = sources.map(row => effectiveSensitivity(row, lookup));
  const levels = verdicts.map(({ sensitivity }) => sensitivity || "confidential");
  const byRules = classifySensitivityByRules(text).sensitivity;
  levels.push(byRules);
  const sensitivity = SENSITIVITY_LEVELS[Math.max(...levels.map(level => SENSITIVITY_LEVELS.indexOf(level)))];
  const judged = verdicts.some(verdict => verdict.sensitivity === "confidential" && verdict.source === "llm" && !verdict.lost);
  if (judged) return { sensitivity, sensitivitySource: "llm" };
  const assumed = sensitivity === "confidential" && byRules !== "confidential"
    && !verdicts.some(verdict => verdict.sensitivity === "confidential" && !verdict.lost);
  return { sensitivity, sensitivitySource: assumed ? "" : "rules" };
}

// Compare before punctuation folding. Keep signs, decimal separators, units
// and operators attached to their own number, in order.
function numericFacts(text) {
  return (String(text).match(/(?:(?:[<>!=]=?|[≤≥≠])\s*)?(?:[+−-]\s*)?(?:\d+(?:[.,]\d+)*|[.,]\d+)(?:[eE][+-]?\d+)?(?:[ \t\u00a0\u202f]*%)?/gu) || [])
    .map(token => token.replace(/\s/g, "").replace("−", "-"));
}

// Units are case sensitive (Mb/s vs MB/s). Preserve the complete
// suffix before case folding, including powers and denominator symbols.
function units(text) {
  const pattern = /(\d+(?:[.,]\d+)*(?:[eE][+-]?\d+)?)\s*([°µμ\p{L}]+[²³]?(?:\s*[\/·*]\s*[°µμ\p{L}]+[²³]?)*)/gu;
  return Array.from(String(text).matchAll(pattern), ([, amount, unit]) =>
    /^(and|und)$/i.test(unit) ? null : amount + ":" + unit.replace(/\s/g, "")).filter(Boolean);
}

// A passive clause can reverse the relationship without changing name order.
const passive = text => /\b(?:wird|werden|wurde|wurden|werde|wirst|werdet|wurdest|wurdet)\b[^.!?;\r\n]*?\b(?:von|durch)\b|\b(?:is|are|was|were)\s+\p{L}+\s+by\b/iu.test(text);

// Preserve symbols that can change technical names, comparisons and direction.
// Keep the adjacent tokens so that swapping two operators is not a match.
function technicalSigns(text) {
  const tokens = String(text).toLowerCase().match(/[\p{L}\p{N}_]+|!=+|<[-=]+>?|[-=]+>|[\p{Sm}\p{Sc}^#@%&\u2190-\u21ff]+/gu) || [];
  const signs = [];
  // Preserve the position of parentheses within expressions, including
  // nesting. Otherwise grouping disappears before the operand checks.
  for (const line of String(text).toLowerCase().split(/[\r\n;]/)) {
    for (const [, operator, name] of line.matchAll(/([=+*/^×÷−(<>,])\s*-\s*([\p{L}_][\p{L}\p{N}_]*)/gu)) {
      signs.push(JSON.stringify([operator, "-", name]));
    }
    if (line.includes("!")) {
      // Include conditions before or without an assignment. A trailing
      // exclamation mark after a word or closing bracket is punctuation.
      let position = 0;
      for (const [, negation, operand] of line.matchAll(/(?:(?<![\p{L}\p{N}_!)\]])(!+)\s*)?([\p{L}\p{N}_]+|\()/gu)) {
        if (negation) signs.push(JSON.stringify([position, negation, operand]));
        position++;
      }
    }
    const math = line.replace(/([\p{L}\p{N}_])\+\+(?![\p{L}\p{N}_])/gu, "$1");
    if (!/[()]/.test(line) || !/[=+*/^×÷−]| - /.test(math)) continue;
    const expression = line.match(/[\p{L}\p{N}_]+|!+(?=\s*\()|[()=+*/^×÷−-]/gu);
    for (const [i, token] of expression.entries()) {
      if (token === "(" || token === ")" || token.startsWith("!")) signs.push(JSON.stringify([expression[i - 1], token, expression[i + 1]]));
    }
  }
  for (const [i, token] of tokens.entries()) {
    if (/^[\p{L}\p{N}_]/u.test(token)) continue;
    const suffix = /^(?:#+|\+{1,2}|%)$/.test(token);
    signs.push(JSON.stringify([tokens[i - 1], token, suffix ? null : tokens[i + 1]]));
  }
  // Keep binary arithmetic between operands. Do not cross a line break
  // or treat a leading list marker as an operator.
  const arithmetic = /(?<![\p{L}\p{N}_])([\p{L}\p{N}_]+)[ \t]*([+*/^]|(?<=[ \t])-(?=[ \t]))[ \t]*(?=([\p{L}\p{N}_]+))/gu;
  const formula = /(?<![\p{L}\p{N}_])([\p{L}\p{N}_]+)[ \t]*([+*/^%-])[ \t]*(?=([+−-]?[ \t]*[\p{L}\p{N}_]+))/gu;
  for (const line of String(text).toLowerCase().split(/[\r\n;]/)) {
    for (const [, left, operator, right] of line.matchAll(line.includes("=") ? formula : arithmetic)) {
      signs.push(JSON.stringify([left, operator, right.trim().replace(/[ \t]/g, "")]));
    }
  }
  return signs;
}

// Preserve separators and case within paths before word normalization.
function qualifiers(text, sameWords) {
  // Mask division in an explicit formula only. Retain paths in prose
  // and do not consume the slash of an absolute path or a URL.
  const pathText = String(text).replace(/=[ \t\p{L}\p{N}_.,+×÷*/^()−-]+/gu, formula =>
    formula.replace(/^=[ \t]*\/[^\s]+|([\p{L}\p{N}_)])[ \t]*\/[ \t]*(?=[+−-]?[ \t]*[\p{L}\p{N}_(])/gu,
      (match, operand) => operand ? operand + " / " : match));
  const paths = pathText.match(/(?:^|(?<=[\s("'=`<\[]))(?:[A-Za-z][A-Za-z0-9+.-]*:|[\p{L}\p{N}_.~-]+)?[\\/][^\s"'`<>]+/gu) || [];
  // Word normalization erases significant separators in the local part.
  const addresses = String(text).match(/(?<![\p{L}\p{N}_.+%-])[\p{L}\p{N}_+%-][\p{L}\p{N}_.+%'-]*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*/gu) || [];
  // Bare DNS names need their label boundaries. Node.js is a technology alias.
  const hosts = String(text).match(/(?<![\p{L}\p{N}_.@-])(?:[\p{L}\p{N}][\p{L}\p{N}-]*\.)+\p{L}[\p{L}\p{N}-]*(?![\p{L}\p{N}_-])/gu) || [];
  const hostFacts = hosts.map(host => host.toLowerCase())
    .filter(host => host !== "node.js" && host.length <= 253 && host.split(".").every(label => label.length <= 63 && !label.endsWith("-")))
    .map(host => "host:" + host);
  const identifiers = Array.from(String(text).matchAll(/`+([\p{L}\p{N}_.$:-]+)`+/gu), ([, name]) => "code:" + name);
  // Keep a single capital attached to its noun before article filtering.
  const labels = Array.from(String(text).matchAll(/(?<![\p{L}\p{N}_])(\p{Lu}[\p{L}\p{N}_]+)[ \t]+(\p{Lu})(?![\p{L}\p{N}_])/gu),
    ([, noun, letter]) => "label:" + noun.toLowerCase() + ":" + letter)
    .filter(label => !sameWords || !label.endsWith(":A"));
  return [...labels, ...identifiers, ...units(text), ...technicalSigns(text), ...hostFacts, ...addresses.map(value => {
    const [local, domain] = value.split("@");
    return "mail:" + local + "@" + domain.toLowerCase();
  }), ...paths.map(value => "path:" + value.replace(/[.,;:!?)]$/u, ""))];
}

// A choice and a conjunction are distinct even when all terms match.
// Keep the adjacent terms while ignoring changes to English articles.
function conjunctions(text) {
  const tokens = normalizeMemoryText(text).split(" ").filter(word => !["a", "an", "the"].includes(word));
  return tokens.flatMap((word, i) => (word === "and" || word === "or")
    ? [[tokens[i - 1], word, tokens[i + 1]].join(" ")] : []);
}

// Bind contrasting verbs to the terms in their own statements. Never
// derive a validity window from a tense or infer a missing predicate.
const FACT_VERBS = new Map([
  ...["war", "waren", "was", "were"].map(word => [word, "past"]),
  ...["ist", "sind", "is", "are"].map(word => [word, "present"]),
  ...["nutzt", "nutzen", "use", "uses"].map(word => [word, "usage"]),
  ...["mag", "like", "likes", "prefer", "prefers"].map(word => [word, "preference"]),
]);
const ARTICLES = new Set(["a", "an", "the", "der", "die", "das", "den", "dem", "des",
  "ein", "eine", "einer", "einen", "einem", "eines"]);

function verbFacts(text) {
  const tokens = normalizeMemoryText(String(text ?? "").replace(/node\.js/gi, "node")).split(" ");
  const verbs = tokens.map(word => FACT_VERBS.get(word)).filter(Boolean);
  return { tokens, verbs };
}

function preservesVerbs(a, b, merged) {
  const left = verbFacts(a), right = verbFacts(b);
  const verbs = new Set([...left.verbs, ...right.verbs]);
  if (merged !== undefined) {
    const output = new Set(verbFacts(merged).verbs);
    // These verbs are stop words for the term checks, so a dropped or replaced
    // one would go unnoticed. "is" can merge into another verb ("works as").
    if (["past", "usage", "preference"].some(verb => verbs.has(verb) && !output.has(verb))) return false;
    for (const [first, second] of [["past", "present"], ["usage", "preference"]]) {
      if (verbs.has(first) && !verbs.has(second) && output.has(second)) return false;
      if (verbs.has(second) && !verbs.has(first) && output.has(first)) return false;
      // Preserve an explicit predicate shared by both sources.
      for (const verb of [first, second]) {
        if (left.verbs.includes(verb) && right.verbs.includes(verb) && !output.has(verb)) return false;
      }
    }
  }
  const pronouns = facts => facts.tokens.filter(word => /^(?:er|sie|ihn|ihm|es|he|she|him|her|it|its|they|them)$/.test(word)).join(" ");
  const changedSubject = pronouns(left) !== pronouns(right);
  if (!changedSubject && merged !== undefined) {
    const source = pronouns(left), output = pronouns(verbFacts(merged));
    if (output !== source && output !== source + " " + source) return false;
  }
  const changedTense = verbs.has("past") && verbs.has("present");
  const changedRelation = (verbs.has("usage") && verbs.has("preference"))
    || ((verbs.has("past") || verbs.has("present")) && (verbs.has("usage") || verbs.has("preference")));
  if (!changedTense && !changedRelation && !changedSubject) return true;
  const sequence = facts => facts.tokens.filter(word => word && !ARTICLES.has(word))
    .map(word => FACT_VERBS.has(word) ? ":" + FACT_VERBS.get(word) : canonicalizeTech(word)).join(" ");
  if (merged === undefined) return sequence(left) === sequence(right);
  const result = " " + sequence(verbFacts(merged)) + " ";
  return [left, right].every(facts => (!facts.verbs.length && !changedSubject) || result.includes(" " + sequence(facts) + " "));
}

// Retain the neighbors of relational words otherwise lost to stop-word filtering.
const PREPOSITIONS = new Set(["of", "to", "in", "on", "at", "for", "with", "auf", "im", "bei", "mit", "für"]);
function prepositionFacts(text) {
  const tokens = verbFacts(text).tokens.filter(word => word && !ARTICLES.has(word)).map(canonicalizeTech);
  return tokens.flatMap((word, i) => PREPOSITIONS.has(word)
    ? [[tokens[i - 1], word === "im" ? "in" : word, tokens[i + 1]].join(" ")] : []);
}

/** Check unit spelling and polarity before dedupe or synthesis. */
export function preservesQualifiers(a, b, merged) {
  // Title case alone can capitalize the article "a". Keep checking labels
  // whenever a word disappeared, moved or changed, including in synthesis.
  const sameWords = normalizeMemoryText(a) === normalizeMemoryText(b)
    && (merged === undefined || normalizeMemoryText(a) === normalizeMemoryText(merged));
  const left = qualifiers(a, sameWords), right = qualifiers(b, sameWords);
  if (!preservesVerbs(a, b, merged)) return false;
  // Keeping only the negated condition also loses the positive one. A
  // one-copy synthesis cannot resolve conflicting operator signatures.
  if (merged !== undefined && sameWords && (/!/.test(a) || /!/.test(b))
      && left.join("|") !== right.join("|")) return false;
  if (merged === undefined) {
    if (left.join("|") !== right.join("|") || conjunctions(a).join("|") !== conjunctions(b).join("|")) return false;
    merged = a;
  } else {
    const placesA = prepositionFacts(a), placesB = prepositionFacts(b);
    const places = new Set(prepositionFacts(merged));
    // A single shared complement may attach to a more specific role
    // ("works at Acme" + "engineer at Acme" -> "works as engineer at Acme").
    const relations = [...placesA, ...placesB];
    const shared = placesA.length === 1 && placesB.length === 1
      && placesA[0].slice(placesA[0].indexOf(" ")) === placesB[0].slice(placesB[0].indexOf(" "));
    if (shared ? !relations.some(place => places.has(place)) : relations.some(place => !places.has(place))) return false;
    const joins = new Set(conjunctions(merged));
    if ([...conjunctions(a), ...conjunctions(b)].some(join => !joins.has(join))) return false;
    const sources = [...left, ...right], result = qualifiers(merged, sameWords);
    if (sources.some(unit => !result.includes(unit)) || result.some(unit => !sources.includes(unit))) return false;
  }
  const polarity = [a, b, merged].map(text => extractSalientTerms(text).hasNegation);
  if (!polarity.some(Boolean)) return true;
  // With a negation, rephrasing may change which clause it modifies.
  return [a, b].every(text => normalizeMemoryText(text) === normalizeMemoryText(merged));
}

// Bind quantities to their surrounding terms before punctuation folding.
function numericClauses(text) {
  return String(text).toLowerCase().replace(/node\.js/g, "node")
    .split(/[;\n]|[.,](?!\d)|\b(?:and|und)\b/u)
    .filter(part => /\d/.test(part))
    .map(part => (part.match(/[\p{L}]+|\d+(?:[.,]\d+)*|[<>!=]=?|[≤≥≠%°+−\-]|\p{Sc}/gu) || [])
      .map(canonicalizeTech).join(" "));
}

const TECH_TERMS = new Set([
  "node", "nodejs", "node.js", "react", "vue", "angular", "svelte",
  "postgres", "postgresql", "mysql", "mongodb", "sqlite", "redis",
  "auth-service", "auth service", "auth", "oauth", "jwt",
]);

const DATABASE_TERMS = new Set([
  "postgres", "postgresql", "mysql", "mongodb", "sqlite", "redis", "mariadb", "dynamodb",
]);

const NEGATION_MARKERS = new Set([
  "nie", "niemals", "keiner", "keinen", "keinem", "keines", "ohne", "no", "without", "nicht", "nicht mehr", "kein", "keine", "never", "no longer", "not",
  "instead", "statt", "rather", "sondern",
]);

const TEMPORAL_MARKERS = new Set([
  "früher", "jetzt", "nun", "now", "previously", "before", "after",
  "später", "damals", "currently", "formerly", "statt", "instead",
]);

const STOP_WORDS = new Set([
  "ein", "eine", "einer", "einen", "einem", "eines",
  "der", "die", "das", "den", "dem", "des",
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "at", "for", "with",
  "ist", "sind", "war", "waren", "be", "is", "are", "was", "were",
  "es", "it", "its", "sie", "er", "ihn", "ihm",
  "mag", "likes", "like", "prefers", "prefer", "nutzt", "uses", "use", "nutzen",
  "auf", "on", "in", "im", "bei",
]);

const ENTITY_IGNORE = new Set([
  "user", "the", "deployment", "projekt", "project", "eine", "einer", "eines", "einem", "einen",
  "ist", "sind", "war", "waren", "be", "is", "are", "was", "were", "es", "it", "its",
  "sie", "er", "ihn", "ihm", "mag", "likes", "like", "prefers", "prefer", "nutzt", "uses",
  "use", "nutzen", "auf", "on", "in", "im", "bei", "ein", "a", "an", "and", "or", "of",
  "to", "for", "with", "der", "die", "das", "den", "dem", "des",
  // Descriptive/meta words that are capitalised at sentence start or used as adjectives
  // rather than as named entities.
  "original", "additional", "another", "new", "old", "main", "current", "former", "previous", "next",
  "same", "different", "first", "second", "third", "latest", "final", "initial", "basic",
  "general", "specific", "common", "actual", "total", "full", "partial", "complete",
]);

const TECH_SYNONYMS = {
  __proto__: null,
  "node.js": "node",
  "nodejs": "node",
  "postgresql": "postgres",
};

export function normalizeMemoryText(text) {
  if (typeof text !== "string") return "";
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function canonicalizeTech(term) {
  return TECH_SYNONYMS[term] || term;
}

function stemContentTerm(term) {
  // Very light English/German plural normalisation: drop a trailing "s"
  // unless the word ends in "ss" (e.g. "address", "bus").
  if (term.length > 3 && term.endsWith("s") && !term.endsWith("ss")) {
    return term.slice(0, -1);
  }
  return term;
}

function extractEntitiesFromOriginal(text) {
  const entities = new Set();
  if (typeof text !== "string") return entities;
  // Match titlecase words and hyphenated compounds like "Auth-Service" or "Node.js".
  const words = text.split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const clean = w.replace(/[^\p{L}\p{N}\-]/gu, "");
    if (/^[A-ZÄÖÜ][a-zäöüß\-]*(?:\.[a-z]+)?$/u.test(clean) && clean.length > 1) {
      const lower = clean.toLowerCase();
      if (ENTITY_IGNORE.has(lower) || TECH_TERMS.has(lower) || DATABASE_TERMS.has(lower)) continue;
      entities.add(lower);
      if (i + 1 < words.length) {
        const next = words[i + 1].replace(/[^\p{L}\p{N}\-]/gu, "");
        if (/^[A-ZÄÖÜ][a-zäöüß\-]*(?:\.[a-z]+)?$/u.test(next) && next.length > 1) {
          const nextLower = next.toLowerCase();
          if (!ENTITY_IGNORE.has(nextLower) && !TECH_TERMS.has(nextLower) && !DATABASE_TERMS.has(nextLower)) {
            entities.add(`${lower} ${nextLower}`);
          }
        }
      }
    }
  }
  return entities;
}

export function extractSalientTerms(text) {
  const normalized = normalizeMemoryText(text);
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const numbers = new Set(numericFacts(text));
  const versions = new Set();
  const entities = extractEntitiesFromOriginal(text);
  const technologies = new Set();
  const databases = new Set();
  const contentTerms = new Set();
  let hasNegation = /n['’]t\b|\bcannot\b/iu.test(text);
  let hasTemporalMarker = false;

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (/^\d+(\.\d+)?$/.test(token)) {

      if (i > 0) versions.add(`${tokens[i - 1]} ${token}`);
      continue;
    }
    if (TECH_TERMS.has(token)) technologies.add(token);
    if (DATABASE_TERMS.has(token)) databases.add(token);
    if (NEGATION_MARKERS.has(token)) hasNegation = true;
    if (TEMPORAL_MARKERS.has(token)) hasTemporalMarker = true;
    if (!STOP_WORDS.has(token) && !ENTITY_IGNORE.has(token) && token.length > 1) {
      contentTerms.add(stemContentTerm(token));
    }
  }

  for (let i = 0; i < tokens.length - 1; i++) {
    const bigram = `${tokens[i]} ${tokens[i + 1]}`;
    if (TECH_TERMS.has(bigram)) technologies.add(bigram);
    if (DATABASE_TERMS.has(bigram)) databases.add(bigram);
    if (NEGATION_MARKERS.has(bigram)) hasNegation = true;
    if (TEMPORAL_MARKERS.has(bigram)) hasTemporalMarker = true;
  }

  return { numbers, versions, entities, technologies, databases, contentTerms, hasNegation, hasTemporalMarker };
}

export function extractStructuredDifferences(a, b) {
  const termsA = extractSalientTerms(a);
  const termsB = extractSalientTerms(b);
  const differences = [];

  const numsA = new Set([...termsA.numbers].map(canonicalizeTech));
  const numsB = new Set([...termsB.numbers].map(canonicalizeTech));
  for (const n of numsA) if (!numsB.has(n)) differences.push({ type: "number", value: n, side: "a" });
  for (const n of numsB) if (!numsA.has(n)) differences.push({ type: "number", value: n, side: "b" });

  const techA = new Set([...termsA.technologies, ...termsA.databases].map(canonicalizeTech));
  const techB = new Set([...termsB.technologies, ...termsB.databases].map(canonicalizeTech));
  for (const t of techA) if (!techB.has(t)) differences.push({ type: "technology", value: t, side: "a" });
  for (const t of techB) if (!techA.has(t)) differences.push({ type: "technology", value: t, side: "b" });

  const entitiesA = new Set([...termsA.entities].map((e) => canonicalizeTech(e)));
  const entitiesB = new Set([...termsB.entities].map((e) => canonicalizeTech(e)));
  const unmatchedA = [...entitiesA].filter((e) => !entitiesB.has(e));
  const unmatchedB = [...entitiesB].filter((e) => !entitiesA.has(e));
  if (unmatchedA.length > 0) differences.push({ type: "entity", values: unmatchedA, side: "a" });
  if (unmatchedB.length > 0) differences.push({ type: "entity", values: unmatchedB, side: "b" });

  if (termsA.hasNegation !== termsB.hasNegation) {
    differences.push({ type: "negation" });
  }
  if (termsA.hasTemporalMarker !== termsB.hasTemporalMarker) {
    differences.push({ type: "temporal" });
  }

  // If both texts mention the same entity but describe it with different content,
  // that is a meaningful difference (e.g. "Dreamdale is a festival" vs "Dreamdale is a city").
  const sharedEntities = [...entitiesA].filter((e) => entitiesB.has(e));
  // An extra modifier does not undo a change in participant order.
  const sharedNames = new Set(sharedEntities.filter(name => !name.includes(" ")));
  if (sharedNames.size >= 2) {
    if (passive(a) !== passive(b)) differences.push({ type: "entity_voice" });
    const order = text => normalizeMemoryText(text).split(" ").filter(name => sharedNames.has(name)).join(" ");
    if (order(a) !== order(b)) differences.push({ type: "entity_order" });
  }
  if (sharedEntities.length > 0) {
    const contentA = new Set([...termsA.contentTerms].filter((t) => !entitiesA.has(t)));
    const contentB = new Set([...termsB.contentTerms].filter((t) => !entitiesB.has(t)));
    const overlap = [...contentA].filter((t) => contentB.has(t));
    const unionSize = new Set([...contentA, ...contentB]).size;
    if (unionSize > 0 && overlap.length / unionSize < 0.5) {
      differences.push({ type: "shared_entity_divergent_facts" });
    }
  }

  return differences;
}

export function hasMeaningfulDifference(a, b) {
  if (a === b) return false;
  if (!preservesQualifiers(a, b)) return true;
  const placesA = prepositionFacts(a), placesB = prepositionFacts(b);
  if (placesA.length && placesB.length && placesA.join("|") !== placesB.join("|")) return true;
  if (numericClauses(a).join("|") !== numericClauses(b).join("|") || numericFacts(a).join("|") !== numericFacts(b).join("|")) return true;
  const na = normalizeMemoryText(a);
  const nb = normalizeMemoryText(b);
  if (na === nb) return false;
  // Role reversal: the same significant-token multiset in a different order
  // ("Erik->Eva" vs "Eva->Erik") is a distinct fact, even when no structured
  // entity/number difference is detected (which would early-return false below).
  // Requiring an identical multiset (not just high overlap) excludes extra-token
  // and tech-synonym variants — those are not reorderings.
  {
    const sig = (s) => normalizeMemoryText(s).split(/\s+/).filter((t) => t && !STOP_WORDS.has(t));
    const seqA = sig(a);
    const seqB = sig(b);
    if (seqA.length >= 2 && seqA.length === seqB.length) {
      const sameMultiset = [...seqA].sort().join(" ") === [...seqB].sort().join(" ");
      const sameOrder = seqA.join(" ") === seqB.join(" ");
      if (sameMultiset && !sameOrder) return true;
    }
  }
  const diffs = extractStructuredDifferences(a, b);
  if (diffs.length === 0) return false;
  // If the only flagged difference is divergent facts around a shared entity,
  // but the texts are otherwise highly overlapping (e.g. single-word variants
  // like "intern" vs "extern"), let the LLM decide instead of pre-blocking.
  const nonShared = diffs.filter((d) => d.type !== "shared_entity_divergent_facts");
  if (nonShared.length > 0) return true;
  const tokensA = na.split(/\s+/).filter(Boolean);
  const tokensB = nb.split(/\s+/).filter(Boolean);
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  const intersection = new Set([...tokensA].filter((t) => setB.has(t))).size;
  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = union > 0 ? intersection / union : 0;
  return jaccard < 0.8;
}

export function isSafeDuplicate(a, b) {
  if (a === b) return true;
  if (!preservesQualifiers(a, b)) return false;
  // A new qualifier may extend a fact, but must never disappear as a duplicate.
  if (prepositionFacts(a).join("|") !== prepositionFacts(b).join("|")) return false;
  if (numericClauses(a).join("|") !== numericClauses(b).join("|") || numericFacts(a).join("|") !== numericFacts(b).join("|")) return false;
  const na = normalizeMemoryText(a);
  const nb = normalizeMemoryText(b);
  if (na === nb) return true;
  // Compare the canonicalized token SEQUENCE (in order), not a sorted multiset —
  // sorting collapses role-reversed facts ("Erik->Eva" vs "Eva->Erik") into one.
  // Genuine reorderings are then caught as a meaningful difference below.
  const canonA = na.split(/\s+/).map(canonicalizeTech).join(" ");
  const canonB = nb.split(/\s+/).map(canonicalizeTech).join(" ");
  if (canonA === canonB) return true;
  if (hasMeaningfulDifference(a, b)) return false;
  // Even when no structured difference is detected, only treat very high-overlap
  // variants as duplicates. Lower overlap should reach the merge check so the LLM
  // can combine complementary phrasing instead of silently dropping the new text.
  // Stop words are ignored so that adding/removing an article does not push an
  // otherwise identical memory into the merge path.
  const tokensA = na.split(/\s+/).filter((t) => t && !STOP_WORDS.has(t));
  const tokensB = nb.split(/\s+/).filter((t) => t && !STOP_WORDS.has(t));
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  const intersection = new Set([...tokensA].filter((t) => setB.has(t))).size;
  const union = new Set([...tokensA, ...tokensB]).size;
  const jaccard = union > 0 ? intersection / union : 0;
  return jaccard >= 0.9;
}

export function validateMergedTextPreservesFacts(originalA, originalB, mergedText) {
  if (typeof mergedText !== "string" || mergedText.trim().length === 0) return false;
  if (!preservesQualifiers(originalA, originalB, mergedText)) return false;
  const clauses = numericClauses(mergedText);
  for (const clause of [...numericClauses(originalA), ...numericClauses(originalB)]) {
    if (!clauses.some(part => (" " + part + " ").includes(" " + clause + " "))) return false;
  }
  const merged = extractSalientTerms(mergedText);
  const termsA = extractSalientTerms(originalA);
  const termsB = extractSalientTerms(originalB);

  // A set alone cannot distinguish the two participants in a reversed claim.
  const shared = new Set([...termsA.entities].filter(e => !e.includes(" ") && termsB.entities.has(e)));
  if (shared.size >= 2) {
    if (passive(originalA) !== passive(mergedText) || passive(originalB) !== passive(mergedText)) return false;
    const order = text => normalizeMemoryText(text).split(" ").filter(word => shared.has(word));
    const a = order(originalA), b = order(originalB), result = order(mergedText);
    if (a.length >= 2 && a.join(" ") === b.join(" ")
        && (!result.length || result.length % a.length || result.some((word, i) => word !== a[i % a.length]))) return false;
  }

  for (const number of merged.numbers) {
    if (!termsA.numbers.has(number) && !termsB.numbers.has(number)) return false;
  }

  function covers(sourceTerms, mergedTerms) {
    for (const n of sourceTerms.numbers) {
      if (!mergedTerms.numbers.has(n)) return false;
    }
    for (const t of sourceTerms.technologies) {
      if (!mergedTerms.technologies.has(t) && !mergedTerms.databases.has(t)) return false;
    }
    for (const d of sourceTerms.databases) {
      if (!mergedTerms.databases.has(d) && !mergedTerms.technologies.has(d)) return false;
    }
    for (const e of sourceTerms.entities) {
      if (!mergedTerms.entities.has(e)) return false;
    }
    for (const c of sourceTerms.contentTerms) {
      if (!mergedTerms.contentTerms.has(c)) return false;
    }
    if (sourceTerms.hasNegation && !mergedTerms.hasNegation) return false;
    if (sourceTerms.hasTemporalMarker && !mergedTerms.hasTemporalMarker) return false;
    return true;
  }

  return covers(termsA, merged) && covers(termsB, merged);
}
