/**
 * lib/critical-reply-intent.js — turn a quoted reply to a Critical Push into
 * a critical-review command.
 *
 * A push names each card by its short reference and full UUID. When the
 * user quotes such a push and writes "bitte alle akzeptieren" or "alle
 * ablehnen", the host hands the quoted text over as `replyToBody`; this
 * module reads the references out of the quote and the decision out of the
 * reply, nothing else. It never guesses: no references in the quote, no clear
 * verb, or several references without "alle" mean "not for me" and the
 * message goes to the agent as usual.
 */

import { normalizeShortRef } from "./critical-review.js";
import { t } from "./i18n.js";

const REF_LINE_RE = /^\s*(?:Referenz|Reference)\s*:\s*([0-9a-f]{5,32})(?:\.([a-z0-9_-]{22}))?\s*$/gim;
const PUSH_LANGUAGES = ["de", "en"];

const squash = (value) => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Is the quoted text one of PLUR1BUS's own pushes? The host names the quoted
 * message's sender only as a display label, so the fixed headline the push
 * always carries is the check: a hand-typed "Referenz: …" line in some other
 * message is not a push and never triggers a decision.
 */
export function looksLikeCriticalPush(text) {
  const haystack = squash(text);
  if (!haystack) return false;
  return PUSH_LANGUAGES.some((lang) => {
    const headline = squash(t("critical.headline", { lang }));
    return headline.length > 0 && haystack.includes(headline);
  });
}
const MAX_REPLY_LENGTH = 200;

// Match the entire decision. Finding a verb inside a question or a
// negated sentence is never sufficient to change a card.
const REJECT_RE = /^(?:ablehn(?:en|e|t)?|abgelehnt|verwerfen|verwirf|verworfen|reject(?:ed)?|dismiss(?:ed)?|declined?|nicht hervorheben|don'?t highlight|do not highlight)$/u;
const ACCEPT_RE = /^(?:akzeptier(?:en|e|t)?|annehmen|angenommen|bestätig(?:en|e|t)?|übernehmen|übernommen|hervorheben|accept(?:ed)?|approved?|confirm(?:ed)?|highlight(?:ed)?)$/u;
const ALL_RE = /^(?:alle|alles|allesamt|sämtliche|beide|all|both|everything)$/u;
const GERMAN_RE = /(?:^|\s)(?:akzeptier\w*|annehmen|angenommen|bestätig\w*|übernehmen|übernommen|hervorheben|ablehn\w*|abgelehnt|verwerfen|verwirf|verworfen|alle|alles|allesamt|sämtliche|beide|bitte|nicht)(?!\p{L})/iu;

/** "de" when the reply uses German words, else "en". */
export function detectReplyLanguage(body) {
  return GERMAN_RE.test(typeof body === "string" ? body : "") ? "de" : "en";
}

/** Short references named in a push, in order, without duplicates. */
export function extractCriticalRefs(text, { bound = false } = {}) {
  const refs = [];
  const seen = new Set();
  const source = typeof text === "string" ? text : "";
  for (const match of source.matchAll(REF_LINE_RE)) {
    const suffix = match[1].toLowerCase();
    const ref = bound ? `${suffix}.${match[2]}` : suffix;
    const key = bound ? normalizeShortRef(ref).value : ref;
    if (!key) return [];
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

/**
 * The decision a short reply expresses.
 * @returns {{action: "accept"|"reject", all: boolean} | null}
 */
export function parseCriticalReplyIntent(body, referenceCount) {
  const text = typeof body === "string" ? body.trim() : "";
  if (!text || text.length > MAX_REPLY_LENGTH) return null;
  const words = squash(text).replaceAll("’", "'").replace(/[.!]+$/, "")
    .replace(/^(?:please|bitte),? /, "").replace(/,? (?:danke|bitte|please|thanks|thank you)$/, "").split(" ");
  const all = ALL_RE.test(words[0]) || ALL_RE.test(words.at(-1));
  if (all) {
    const [quantity] = words.splice(ALL_RE.test(words[0]) ? 0 : -1, 1);
    if ((quantity === "both" || quantity === "beide") && referenceCount !== undefined && referenceCount !== 2) return null;
  }
  const decision = words.join(" ");
  if (REJECT_RE.test(decision)) return { action: "reject", all };
  if (ACCEPT_RE.test(decision)) return { action: "accept", all };
  return null;
}

/**
 * The critical-review command a quoted reply stands for, or null when the
 * message is not an unambiguous decision about a quoted push.
 * @returns {{action: string, refs: string[], args: string} | null}
 */
export function buildCriticalReplyCommand({ body, replyToBody } = {}) {
  if (!looksLikeCriticalPush(replyToBody)) return null;
  const refs = extractCriticalRefs(replyToBody, { bound: true });
  if (refs.length === 0) return null;
  const intent = parseCriticalReplyIntent(body, refs.length);
  if (!intent) return null;
  if (!intent.all && refs.length > 1) return null;
  return Object.freeze({
    action: intent.action,
    refs,
    args: `critical ${intent.action} ${refs.join(" ")}`,
    lang: detectReplyLanguage(body),
  });
}
