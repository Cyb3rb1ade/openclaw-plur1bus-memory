// Deterministic, fail-open prose lead for PLUR1BUS reviews (morning/evening).
// Pattern-Vorbild: lib/dreaming/dream-narrative.js — kleine pure Funktionen, kein RNG, kein LLM.

import { sliceUtf16Safe } from "./text-utils.js";

const MAX_LEAD_LENGTH = 400;

// Kleine, lokale Ton-Zuordnung (keine Abhängigkeit von lib/dreaming/dream-narrative.js).
const DOMINANT_TONE = {
  de: {
    __proto__: null,
    joy: "aufgeräumt und zuversichtlich",
    trust: "ruhig und vertrauensvoll",
    anticipation: "gespannt, was als Nächstes ansteht",
    sadness: "gedämpft, ohne Alarmstimmung",
    disgust: "kritisch-distanziert",
    anger: "angespannt, aber sachlich",
    fear: "wachsam und vorsichtig",
    surprise: "aufmerksam, weil einiges überraschend ist",
  },
  en: {
    __proto__: null,
    joy: "tidy and confident",
    trust: "calm and steady",
    anticipation: "attentive to what comes next",
    sadness: "subdued, without alarm",
    disgust: "cautiously distant",
    anger: "tense, yet matter-of-fact",
    fear: "watchful and careful",
    surprise: "alert to a few unexpected items",
  },
};

const TREND_MODIFIER = {
  de: {
    __proto__: null,
    steigend: "mit zunehmender Energie",
    fallend: "eher zurückhaltend",
  },
  en: {
    __proto__: null,
    steigend: "with rising energy",
    fallend: "somewhat restrained",
  },
};

function toneFromMood(mood, lang) {
  if (!mood || typeof mood !== "object") return null;
  const key = lang === "en" ? "en" : "de";
  const base = DOMINANT_TONE[key][mood.dominant];
  if (!base || mood.label === "ausgeglichen") return null;
  const modifier = TREND_MODIFIER[key][mood.trend];
  return modifier ? `${base}, ${modifier}` : base;
}

function truncate(text, max) {
  if (text.length <= max) return text;
  return `${sliceUtf16Safe(text, 0, max - 1).trim()}…`;
}

function countText(count, singular, plural) {
  const n = Number.isFinite(count) ? count : 0;
  return `${n} ${n === 1 ? singular : plural}`;
}

/**
 * buildReviewNarrativeLead(summary, mood, options) -> string | null
 *
 * summary: { findings?, proposals?, conflicts?, duplicates? } (numbers, all optional)
 * mood: describeMood() shape ({ label, dominant, intensity, trend }), optional.
 * options: { lang?: "de" | "en" } (defaults to "de").
 *
 * Returns 2-4 prose sentences, no bullets, capped in length. Fail-open: any
 * error returns null so callers can simply skip the lead.
 */
export function buildReviewNarrativeLead(summary, mood, options = {}) {
  try {
    const lang = (typeof options === "string" ? options : options?.lang) === "en" ? "en" : "de";
    const findings = Number(summary?.findings) || 0;
    const proposals = Number(summary?.proposals) || 0;
    const conflicts = Number(summary?.conflicts) || 0;
    const duplicates = Number(summary?.duplicates) || 0;
    const total = findings + proposals + conflicts + duplicates;

    const sentences = [];

    if (lang === "en") {
      if (total === 0) {
        sentences.push("This run found nothing unusual.");
        sentences.push("Memory looks tidy right now, with no open items needing a decision.");
      } else {
        const parts = [];
        if (findings > 0) parts.push(countText(findings, "finding", "findings"));
        if (proposals > 0) parts.push(countText(proposals, "proposal", "proposals"));
        if (conflicts > 0) parts.push(countText(conflicts, "conflict", "conflicts"));
        if (duplicates > 0) parts.push(countText(duplicates, "duplicate", "duplicates"));
        const partsText = parts.length > 1
          ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
          : parts[0];
        sentences.push(`This run surfaced ${partsText}.`);

        if (conflicts > 0) {
          sentences.push("A few conflicts are included and need a brief decision.");
        } else if (proposals > 0) {
          sentences.push("Nothing here is urgent, though a quick review is worthwhile before applying.");
        } else {
          sentences.push("No rush; a brief look is enough.");
        }
      }

      const tone = toneFromMood(mood, lang);
      if (tone) {
        sentences.push(`Overall the tone feels ${tone}.`);
      }
    } else {
      if (total === 0) {
        sentences.push("Dieser Durchlauf hat nichts Auffälliges gefunden.");
        sentences.push("Der Speicher wirkt aktuell aufgeräumt, es gibt keine offenen Punkte, die eine Entscheidung brauchen.");
      } else {
        const parts = [];
        if (findings > 0) parts.push(countText(findings, "Fund", "Funde"));
        if (proposals > 0) parts.push(countText(proposals, "Vorschlag", "Vorschläge"));
        if (conflicts > 0) parts.push(countText(conflicts, "Widerspruch", "Widersprüche"));
        if (duplicates > 0) parts.push(countText(duplicates, "Duplikat", "Duplikate"));
        const partsText = parts.length > 1
          ? `${parts.slice(0, -1).join(", ")} und ${parts[parts.length - 1]}`
          : parts[0];
        sentences.push(`Dieser Durchlauf bringt ${partsText} mit.`);

        if (conflicts > 0) {
          sentences.push("Ein paar Widersprüchlichkeiten sind dabei, die eine kurze Entscheidung brauchen.");
        } else if (proposals > 0) {
          sentences.push("Nichts davon ist dringend, aber ein Blick lohnt sich, bevor es angewendet wird.");
        } else {
          sentences.push("Es braucht keine Eile, ein kurzer Blick reicht.");
        }
      }

      const tone = toneFromMood(mood, lang);
      if (tone) {
        sentences.push(`Insgesamt fühlt sich das gerade ${tone} an.`);
      }
    }

    const text = truncate(sentences.join(" "), MAX_LEAD_LENGTH);
    return text || null;
  } catch (_) {
    return null;
  }
}

export default buildReviewNarrativeLead;
