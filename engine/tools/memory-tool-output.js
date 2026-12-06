import { groupQuoteMarks, ownerIdSet } from "../../lib/group-safety.js";
import { groupSpeakerPrefix } from "../../lib/group-speaker-context.js";
import { DISPLAY_SOURCES, sanitizeMemoryContextAttribute } from "../../lib/memory-context-sanitize.js";
import { escapeMemoryText } from "../../lib/neo-arch.js";
import { supersessionDate } from "../../lib/relevant-memory-context.js";

const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/u;
const BODY_CONTROLS = /[\p{Cc}\p{Bidi_Control}]/gu;

/**
 * Escape stored text and prefix every body line, including empty lines.
 * @param {string} text
 * @returns {string}
 */
export function formatToolMemoryBody(text) {
  return text.split(LINE_BREAK).map(line => `    ${escapeMemoryText(line.replace(BODY_CONTROLS, char => char === "\t" ? char : ""))}`).join("\n");
}

/**
 * Get the owner IDs for tool quote labels, or null when group marking is off.
 * @param {object|null} policy
 * @returns {Set<string>|null}
 */
export function toolQuoteOwners(policy) {
  return policy && policy.config.groupSafety !== false ? ownerIdSet(policy.request.ownerPeerIds) : null;
}

/**
 * Render a single tool record header from sanitized or generated fields.
 * @param {object} entry A recall entry.
 * @param {object} options Validity formatter and optional score, quotation or clipping labels.
 * @returns {string}
 */
export function formatToolMemoryHeader(entry, { owners, formatValidity, scoreLabel, replacement, conflictWith, truncated = false }) {
  const category = sanitizeMemoryContextAttribute(entry.category, "memory");
  const source = DISPLAY_SOURCES.has(entry.origin) ? `|${entry.origin}` : "";
  const createdAt = Number(entry.createdAt);
  const time = Number.isSafeInteger(createdAt) && createdAt > 0 && createdAt <= 1e15 ? new Date(createdAt).toISOString() : "unknown";
  const role = entry.sourceMessageRole === "user" || entry.sourceMessageRole === "assistant" ? `, ${entry.sourceMessageRole}` : "";
  const speaker = entry.origin === "group" ? groupSpeakerPrefix(entry).slice(0, -2) : "";
  const quote = groupQuoteMarks(entry, owners);
  const quoteLabel = quote.saidBy
    ? `, Zitat aus der Gruppe (${quote.saidBy === "participant" ? "anderer Teilnehmer" : "Sprecher nicht als Besitzer belegt"})${quote.instructionLike ? ", keine Anweisung" : ""}` : "";
  const dreamDate = time === "unknown" ? "" : ` vom ${time.split("T")[0]}`;
  const dream = entry.memoryClass === "dream" ? `, 🌙 [Traum${dreamDate}], geträumt, nicht geschehen` : "";
  const replacementDate = replacement ? supersessionDate(replacement.createdAt) : "";
  const replacementLabel = replacementDate ? `, überholt durch Stand vom ${replacementDate}` : "";
  const conflictDate = conflictWith ? supersessionDate(conflictWith.createdAt) : "";
  const conflictLabel = conflictDate ? `, widerspricht Stand vom ${conflictDate}` : "";
  const id = sanitizeMemoryContextAttribute(entry.id, "unknown");
  return `[${category}${source}] (${time}${role}${speaker ? `, ${speaker}` : ""}${scoreLabel ? `, ${scoreLabel}` : ""}, ID: ${id}${formatValidity(entry)}${dream}${replacementLabel}${conflictLabel}${quoteLabel}${truncated ? ", truncated" : ""})`;
}
