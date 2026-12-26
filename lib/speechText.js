import { validateInput } from "./input-limits.js";

/** Maximum canonical speech length in Unicode code points. */
export const SPEECH_MAX_CHARS = 60_000;

function removePrivateBlocks(text) {
  const stack = [];
  let visible = "";
  let cursor = 0;
  for (const match of text.matchAll(/<(\/?)(think|thinking|extended-thinking|analysis|reasoning)\b[^>]*>/gi)) {
    const closing = match[1] === "/";
    const name = match[2].toLowerCase();
    if (!closing) {
      if (!stack.length) visible += text.slice(cursor, match.index);
      stack.push(name);
    } else if (stack.at(-1) === name) {
      stack.pop();
      if (!stack.length) cursor = match.index + match[0].length;
    }
  }
  return visible + (stack.length ? "" : text.slice(cursor));
}

/**
 * Prepare canonical spoken words once, stripping private/transport markup and blocking raw directions.
 * @param {string} text Source text.
 * @param {{maxChars?:number}} [options] Unicode code point cap including an ellipsis.
 * @returns {{text:string,blocked:boolean,reason?:string,truncated?:boolean}} Canonical speech, clipping flag or a text-only failure.
 */
export function prepareSpeechText(text, { maxChars = SPEECH_MAX_CHARS } = {}) {
  if (text == null || text === "") return { text: "", blocked: false };
  if (typeof text !== "string" || !validateInput(text, { maxLength: 500_000, name: "speech text" }).ok) return { text: "", blocked: true, reason: "invalid_input" };
  let clean = removePrivateBlocks(text)
    .replace(/\[\[(?:reply_to_current|reply_to:[^\]\r\n]*|audio_as_voice)\]\]/gi, "")
    .replace(/^[ \t]*MEDIA:[^\r\n]*$/gm, "")
    .replace(/^\s*(?:NO_REPLY|HEARTBEAT_OK)\s*$/, "")
    .replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, "")
    .replace(/~~~[^\n]*\n[\s\S]*?(?:~~~|$)/g, "")
    // Match known tags, assigned attributes and recognized HTML boolean attributes.
    // Bare prose words remain comparisons rather than becoming arbitrary attributes. Quoted
    // attributes may contain a literal ">" without ending the HTML tag.
    .replace(/<\/?(?:a|abbr|b|strong|i|em|u|s|strike|del|ins|span|div|p|br|hr|h[1-6]|blockquote|pre|code|ul|ol|li|table|thead|tbody|tfoot|tr|th|td|img|figure|figcaption|sup|sub|small|mark|think|thinking|extended-thinking|analysis|reasoning)\b(?:\s+(?:[a-z_:][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)|(?:hidden|inert|itemscope|autofocus|disabled|checked|selected|multiple|readonly|required|open|controls|loop|muted|autoplay|allowfullscreen|async|defer|default|ismap|nomodule|novalidate|reversed)(?=[\s/>])))*\s*\/?>/gi, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+)/gm, "")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/(?<!\w)[*_]([^\n]*?)[*_](?!\w)/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // Never pass arbitrary provider instructions through the canonical text.
  if (/[\[\]]/.test(clean.replace(/\[\d+\]/g, ""))) return { text: clean, blocked: true, reason: "raw_direction" };
  const cap = Number.isFinite(maxChars) ? Math.max(0, Math.min(SPEECH_MAX_CHARS, Math.floor(maxChars))) : SPEECH_MAX_CHARS;
  const points = [...clean];
  if (points.length > cap) {
    if (cap === 0) clean = "";
    else {
      const prefix = points.slice(0, cap - 1).join("");
      // If the next code point continues a word, remove that partial word.
      const complete = /\s/u.test(points[cap - 1] || "") ? prefix : prefix.replace(/\S+$/u, "");
      clean = complete.trimEnd() + "…";
    }
    return { text: clean, blocked: false, truncated: true };
  }
  return { text: clean, blocked: false };
}
