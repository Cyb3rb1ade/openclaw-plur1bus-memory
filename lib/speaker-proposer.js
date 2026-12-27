// Contextual speaker-name proposer for D4.
// Produces *proposals* only — never authoritative assignments.
// All proposals require explicit user confirmation before they become active.
import { getConfirmedMappings, getSpeakerMapping, recordSpeakerProposal } from "./speaker-mapping-store.js";
import { normalizeSpeakerSegments } from "./speaker-segment-schema.js";

// German/English direct address. Longer forms stand first, otherwise "Danke schön" would name "schön".
const ADDRESS = "Guten Tag|Guten Morgen|Guten Abend|Danke schön|Dankeschön|Vielen Dank|Bitte schön|Excuse me|Entschuldigung|Hallo|Moin|Danke|Bitte|Sorry|Hey|Hi";
// The address counts in any case, also several in a row ("Hi, vielen Dank Nina"). The capture group is the candidate name.
const DIRECT_ADDRESS_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:(?:${ADDRESS})(?:\\s*,\\s*|\\s+))+(\\p{L}+(?:-\\p{L}+)*)(?=\\s|[,.!?]|$)`, "giu");
const NOT_A_NAME_RE = new RegExp(`^(?:Sie|Ihnen|Ihr|Ihre[mnrs]?|Du|Dich|Dir|Dein|Deine[mnrs]?|Euch|Euer|Eure[mnrs]?|You|Herrn?|Frau|Leute|Zusammen|Guten|Vielen|Schön|${ADDRESS})$`, "iu");

/** Without its capital a word behind an address is no name ("Danke für"), nor is a pronoun of address, a title, a group or a further address. */
const looksLikeName = (word) => /^\p{Lu}/u.test(word) && !NOT_A_NAME_RE.test(word);

const CONFIDENCE_DIRECT_ADDRESS = 0.7;
const CONFIDENCE_MEMORY_HINT = 0.4;

/**
 * Propose speaker display names by scanning segment text for direct address.
 *
 * @param {import("./speaker-segment-schema.js").SpeakerSegment[]} segments
 * @param {string} agentId
 * @returns {Promise<Array<{ speakerLabel: string; displayName: string; confidence: number; contextHint: string }>>}
 */
export async function proposeSpeakerNames(segments, agentId) {
  const normalized = normalizeSpeakerSegments(segments);
  const confirmed = new Map(
    getConfirmedMappings(agentId).map((m) => [m.speakerLabel, m.speakerDisplayName]),
  );

  const proposals = [];
  const seen = new Set();

  for (const segment of normalized) {
    // Never propose a name for an already-confirmed label.
    if (confirmed.has(segment.speakerLabel)) {
      continue;
    }

    const text = segment.text || "";
    for (const match of text.matchAll(DIRECT_ADDRESS_RE)) {
      const displayName = match[1];
      if (displayName.length < 2 || !looksLikeName(displayName)) {
        continue;
      }
      const key = `${segment.speakerLabel}→${displayName}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      proposals.push({
        speakerLabel: segment.speakerLabel,
        displayName,
        confidence: CONFIDENCE_DIRECT_ADDRESS,
        contextHint: match[0].trim(),
      });
    }
  }

  return proposals;
}

/**
 * Given a list of proposals, persist only the new ones (i.e. proposals for
 * speaker labels that currently have no confirmed mapping and no pending
 * one that could be a name).
 *
 * @param {string} agentId
 * @param {Awaited<ReturnType<typeof proposeSpeakerNames>>} proposals
 * @returns {{ stored: number; skipped: number }}
 */
export function storeNewProposals(agentId, proposals) {
  let stored = 0;
  let skipped = 0;
  for (const proposal of proposals) {
    const existing = getSpeakerMapping(agentId, proposal.speakerLabel);
    // Earlier versions proposed any word behind an address. Such an open proposal must not keep the name out.
    const stale = existing && !existing.confirmed && existing.attributionSource === "contextual_proposal" && !looksLikeName(existing.speakerDisplayName);
    if (existing && !stale) {
      skipped++;
      continue;
    }
    recordSpeakerProposal(
      agentId,
      proposal.speakerLabel,
      proposal.displayName,
      proposal.confidence,
      proposal.contextHint,
    );
    stored++;
  }
  return { stored, skipped };
}
