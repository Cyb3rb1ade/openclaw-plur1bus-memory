/**
 * lib/recall-adaptive-width.js — selective adaptive recall width based on the
 * post-rerank score distribution (recall.adaptiveWidth, default off).
 *
 * When many candidates cluster behind the top hits above a minimum score
 * threshold (flat tail curve across multiple messages/timestamps), evidence for
 * multi-hop or ambiguous queries is scattered across the tail. Conversely, a
 * steep drop after the top hits means the standard width suffices and avoiding
 * expansion preserves abstention accuracy and token budget.
 */

export const ADAPTIVE_WIDTH_MODES = Object.freeze(["off", "shadow", "on"]);

export const DEFAULT_MAX_PER_GROUP = 2;

/** Defaults of recall.adaptiveWidth (off). */
export const ADAPTIVE_WIDTH_DEFAULTS = Object.freeze({
  mode: "off",
  maxExpandedMemories: 50,
  maxExpandedChars: 32_000,
  minAnchorScore: 0.50,
  minCandidateScore: 0.35,
  minTailRatio: 0.55,
  minQualifyingTailCount: 6,
  expandedMaxPerGroup: 4,
});

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Normalize `recall.adaptiveWidth` configuration; `active` is true for
 * `"shadow"` and `"on"`.
 *
 * @param {unknown} cfg Raw `recall.adaptiveWidth` object.
 * @returns {Readonly<{
 *   mode: "off"|"shadow"|"on",
 *   maxExpandedMemories: number,
 *   maxExpandedChars: number,
 *   minCandidateScore: number,
 *   minTailRatio: number,
 *   minQualifyingTailCount: number,
 *   expandedMaxPerGroup: number,
 *   active: boolean
 * }>} Normalized frozen config.
 */
export function normalizeAdaptiveWidthConfig(cfg) {
  const s = cfg && typeof cfg === "object" ? cfg : {};
  const d = ADAPTIVE_WIDTH_DEFAULTS;
  const mode = ADAPTIVE_WIDTH_MODES.includes(s.mode) ? s.mode : d.mode;
  return Object.freeze({
    mode,
    maxExpandedMemories: clampInt(s.maxExpandedMemories, d.maxExpandedMemories, 1, 120),
    maxExpandedChars: clampInt(s.maxExpandedChars, d.maxExpandedChars, 4_000, 100_000),
    minAnchorScore: clampNum(s.minAnchorScore, d.minAnchorScore, 0.0, 0.99),
    minCandidateScore: clampNum(s.minCandidateScore, d.minCandidateScore, 0.05, 0.99),
    minTailRatio: clampNum(s.minTailRatio, d.minTailRatio, 0.1, 1.0),
    minQualifyingTailCount: clampInt(s.minQualifyingTailCount, d.minQualifyingTailCount, 1, 50),
    expandedMaxPerGroup: clampInt(s.expandedMaxPerGroup, d.expandedMaxPerGroup, 2, 8),
    active: mode !== "off",
  });
}

function extractRawRerankScore(item) {
  if (typeof item === "number") return Number.isFinite(item) ? item : null;
  if (!item || typeof item !== "object") return null;
  if (Number.isFinite(item.rerankScore)) return item.rerankScore;
  if (Number.isFinite(item.weightedScore)) return item.weightedScore;
  if (Number.isFinite(item.score)) return item.score;
  return null;
}

function extractCandidateScore(item) {
  if (typeof item === "number") return Number.isFinite(item) ? item : null;
  if (!item || typeof item !== "object") return null;
  if (Number.isFinite(item.weightedScore)) return item.weightedScore;
  if (Number.isFinite(item.rerankScore)) return item.rerankScore;
  if (Number.isFinite(item.score)) return item.score;
  return null;
}

function adaptiveGroupKey(item) {
  const entry = item?.entry && typeof item.entry === "object" ? item.entry : item;
  const group = String(entry?.chunkGroupId || "").trim();
  if (!group) return null;
  const turn = String(entry?.sourceTurnId || "").trim() || null;
  return JSON.stringify([entry?.sourceMessageId || "", turn, group]);
}

function hasHighScoringChunkGroup(candidates, scores, minCandidateScore) {
  const counts = new Map();
  for (let i = 0; i < candidates.length; i++) {
    const score = scores[i];
    if (!Number.isFinite(score) || score < minCandidateScore) continue;
    const key = adaptiveGroupKey(candidates[i]);
    if (!key) continue;
    const next = (counts.get(key) || 0) + 1;
    if (next > DEFAULT_MAX_PER_GROUP) return true;
    counts.set(key, next);
  }
  return false;
}

/**
 * Evaluate whether post-rerank score distribution warrants widening recall
 * width (`topN`) and/or relaxing `dedupResults`'s per-group cap.
 *
 * Pure decision function: performs no I/O and mutates nothing.
 *
 * @param {Array<object|number>} rankedCandidates Candidates ordered by descending score.
 * @param {number} baseTopN Standard `topN` / `maxPromptMemories` ceiling.
 * @param {unknown} [config] `recall.adaptiveWidth` configuration.
 * @returns {{
 *   mode: "off"|"shadow"|"on",
 *   triggered: boolean,
 *   widened: boolean,
 *   effectiveTopN: number,
 *   effectiveMaxPerGroup: number,
 *   proposedTopN: number,
 *   proposedMaxPerGroup: number,
 *   qualifyingTailCount: number,
 *   tailRatio: number,
 *   anchorScore: number|null,
 *   boundaryScore: number|null,
 *   groupRelaxed: boolean,
 *   reason: string
 * }} Decision object and diagnostics.
 */
export function evaluateAdaptiveRecallWidth(rankedCandidates, baseTopN, config) {
  const cfg = normalizeAdaptiveWidthConfig(config);
  const normalizedBaseTopN = Number.isFinite(baseTopN)
    ? Math.max(0, Math.floor(baseTopN))
    : 12;

  const baseDecision = (reason, overrides = {}) => ({
    mode: cfg.mode,
    triggered: false,
    widened: false,
    effectiveTopN: normalizedBaseTopN,
    effectiveMaxPerGroup: DEFAULT_MAX_PER_GROUP,
    proposedTopN: normalizedBaseTopN,
    proposedMaxPerGroup: DEFAULT_MAX_PER_GROUP,
    qualifyingTailCount: 0,
    tailRatio: 0,
    anchorScore: null,
    boundaryScore: null,
    groupRelaxed: false,
    reason,
    ...overrides,
  });

  if (!cfg.active) {
    return baseDecision("disabled");
  }
  if (normalizedBaseTopN <= 0) {
    return baseDecision("non-positive-topn");
  }
  if (!Array.isArray(rankedCandidates) || rankedCandidates.length === 0) {
    return baseDecision("no-candidates");
  }

  const scores = rankedCandidates.map(extractCandidateScore);
  const highScoreGroupDetected = hasHighScoringChunkGroup(
    rankedCandidates,
    scores,
    cfg.minCandidateScore,
  );
  const anchorIndex = Math.min(2, rankedCandidates.length - 1);
  const anchorScore = scores[anchorIndex];
  const rawAnchorScore = extractRawRerankScore(rankedCandidates[anchorIndex]);
  const anchorPassesGuard = Number.isFinite(rawAnchorScore) && rawAnchorScore >= cfg.minAnchorScore;
  const canExpandTopN = cfg.maxExpandedMemories > normalizedBaseTopN;

  if (!anchorPassesGuard) {
    const proposedMaxPerGroup = highScoreGroupDetected
      ? Math.max(DEFAULT_MAX_PER_GROUP, cfg.expandedMaxPerGroup)
      : DEFAULT_MAX_PER_GROUP;
    return baseDecision(
      highScoreGroupDetected ? "high-score-group-chunks" : "below-min-anchor-score",
      {
        anchorScore: Number.isFinite(rawAnchorScore) ? rawAnchorScore : (Number.isFinite(anchorScore) ? anchorScore : null),
        boundaryScore: rankedCandidates.length > normalizedBaseTopN && Number.isFinite(scores[normalizedBaseTopN])
          ? scores[normalizedBaseTopN]
          : null,
        groupRelaxed: highScoreGroupDetected,
        proposedMaxPerGroup,
        effectiveMaxPerGroup: cfg.mode === "on" ? proposedMaxPerGroup : DEFAULT_MAX_PER_GROUP,
      },
    );
  }

  if (rankedCandidates.length <= normalizedBaseTopN) {
    const proposedMaxPerGroup = highScoreGroupDetected
      ? Math.max(DEFAULT_MAX_PER_GROUP, cfg.expandedMaxPerGroup)
      : DEFAULT_MAX_PER_GROUP;
    return baseDecision(
      highScoreGroupDetected ? "high-score-group-chunks" : "no-tail-candidates",
      {
        anchorScore: Number.isFinite(anchorScore) ? anchorScore : null,
        groupRelaxed: highScoreGroupDetected,
        proposedMaxPerGroup,
        effectiveMaxPerGroup: cfg.mode === "on" ? proposedMaxPerGroup : DEFAULT_MAX_PER_GROUP,
      },
    );
  }

  const boundaryScore = scores[normalizedBaseTopN];
  const tailRatio = Number.isFinite(anchorScore) && anchorScore > 0 && Number.isFinite(boundaryScore)
    ? Math.max(0, boundaryScore / anchorScore)
    : 0;

  let qualifyingTailCount = 0;
  if (Number.isFinite(anchorScore) && anchorScore > 0) {
    const tailFloor = Math.max(cfg.minCandidateScore, anchorScore * cfg.minTailRatio);
    for (let i = normalizedBaseTopN; i < scores.length; i++) {
      const s = scores[i];
      if (Number.isFinite(s) && s >= tailFloor) {
        qualifyingTailCount++;
      }
    }
  }

  const triggered = canExpandTopN
    && Number.isFinite(boundaryScore)
    && boundaryScore >= cfg.minCandidateScore
    && tailRatio >= cfg.minTailRatio
    && qualifyingTailCount >= cfg.minQualifyingTailCount;

  const groupRelaxed = triggered || highScoreGroupDetected;
  const proposedTopN = triggered
    ? Math.min(cfg.maxExpandedMemories, normalizedBaseTopN + qualifyingTailCount)
    : normalizedBaseTopN;
  const proposedMaxPerGroup = groupRelaxed
    ? Math.max(DEFAULT_MAX_PER_GROUP, cfg.expandedMaxPerGroup)
    : DEFAULT_MAX_PER_GROUP;

  const isOn = cfg.mode === "on";
  const widened = isOn && triggered;
  const effectiveTopN = widened ? proposedTopN : normalizedBaseTopN;
  const effectiveMaxPerGroup = isOn ? proposedMaxPerGroup : DEFAULT_MAX_PER_GROUP;

  let reason;
  if (triggered) {
    reason = "flat-tail-distribution";
  } else if (!canExpandTopN) {
    reason = highScoreGroupDetected ? "high-score-group-chunks" : "max-expanded-not-above-topn";
  } else if (highScoreGroupDetected) {
    reason = "high-score-group-chunks";
  } else if (!Number.isFinite(boundaryScore) || boundaryScore < cfg.minCandidateScore) {
    reason = "below-min-candidate-score";
  } else if (tailRatio < cfg.minTailRatio) {
    reason = "steep-tail-drop";
  } else {
    reason = "insufficient-qualifying-tail";
  }

  return {
    mode: cfg.mode,
    triggered,
    widened,
    effectiveTopN,
    effectiveMaxPerGroup,
    proposedTopN,
    proposedMaxPerGroup,
    qualifyingTailCount,
    tailRatio,
    anchorScore: Number.isFinite(anchorScore) ? anchorScore : null,
    boundaryScore: Number.isFinite(boundaryScore) ? boundaryScore : null,
    groupRelaxed,
    reason,
  };
}
