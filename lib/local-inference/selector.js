/**
 * lib/local-inference/selector.js: state, breaker, backoff, priority and return of the
 * instance's candidates (external endpoints and the managed local slots).
 *
 * States: unknown -> probing -> healthy; degraded (answers, but no usable capability), down
 * (breaker open), disabled, blocked (url-policy, egress-blocked, no-credential). The breaker
 * opens after `unhealthyAfter` consecutive failures; the backoff starts at `backoffMs`, doubles up
 * to `maxBackoffMs` and carries +-20 % jitter; one successful light probe closes it.
 *
 * The choice is sticky per purpose and need. A purpose that runs on the local fallback returns to a
 * higher-ranked external endpoint only after `returnAfter` consecutive successful probes and a
 * fresh deep probe. For embeddings a candidate is eligible only with the same fingerprint id as the
 * one asked for: there is never a candidate with another vector space.
 *
 * No timers and no I/O here: the runtime asks `dueProbes()` and reports results.
 */
import { PROBE_DEFAULTS } from "./config.js";

const RETURN_PROBE_CAP_MS = 15_000;
const JITTER = 0.2;
/** Capability codes: the endpoint answers, but not as this capability needs. They never open the breaker. */
const CAPABILITY_CODES = new Set(["invalid-response", "too-large", "capability-missing", "identity-unverified", "dimension-mismatch"]);

/**
 * Whether a failure code counts toward the breaker.
 * @param {string} code Closed-set code.
 * @returns {boolean} True for timeout, transport, dns, credential-rejected, http 5xx and http 429.
 */
export function isBreakerCode(code) {
  if (code === "timeout" || code === "transport" || code === "dns" || code === "credential-rejected") return true;
  const status = /^http-(\d{3})$/.exec(String(code));
  return Boolean(status) && (Number(status[1]) >= 500 || Number(status[1]) === 429);
}

/**
 * Whether a failure code means "this capability does not work here" (not "the endpoint is down").
 * @param {string} code Closed-set code.
 * @returns {boolean}
 */
export function isCapabilityCode(code) {
  return CAPABILITY_CODES.has(code);
}

/** Distinct failing requests remembered per endpoint (see `recordRequest`). */
const FAILED_KEYS_MAX = 16;

/** Probe failures that say nothing about the endpoint's health (policy, missing credential, shutdown). */
const NON_COUNTING_CODES = new Set(["no-credential", "egress-blocked", "url-policy", "aborted"]);

/**
 * Whether the media capability of one modality passed its canary (reference vector present, tolerance measured, cosine reached).
 * @param {object|null} caps Capability report of a candidate.
 * @param {string} modality image or audio.
 * @returns {boolean}
 */
export function mediaCanaryPassed(caps, modality) {
  return caps?.mediaEmbeddings?.[modality]?.verified === "canary";
}

function capabilityOk(caps, need, fingerprintId, identityId, mediaIdentityId, modality) {
  if (!caps) return false;
  if (need === "mediaEmbeddings") {
    // The vector space of a medium is the media identity (profile fingerprint with the media preprocessing), never the text one.
    const slot = typeof modality === "string" ? caps.mediaEmbeddings?.[modality] : null;
    return slot?.ok === true && slot.verified !== "unverified" && typeof fingerprintId === "string" && fingerprintId !== ""
      && mediaIdentityId === fingerprintId;
  }
  if (need === "vision") return caps.description?.ok === true && caps.vision !== "no";
  if (need === "chat") return caps.chat === true;
  if (need === "systemone") return caps.systemone === true;
  if (need === "embeddings") {
    return caps.embeddings?.ok === true && caps.embeddings.verified !== "unverified"
      && typeof fingerprintId === "string" && fingerprintId !== "" && identityId === fingerprintId;
  }
  return false;
}

function anyCapability(caps) {
  return Boolean(caps) && (caps.chat === true || caps.systemone === true || caps.embeddings?.ok === true
    || caps.mediaEmbeddings?.image?.ok === true || caps.mediaEmbeddings?.audio?.ok === true || caps.description?.ok === true);
}

/**
 * Create the selector.
 * @param {{probe?: typeof PROBE_DEFAULTS, clock?: () => number, random?: () => number}} [options]
 * @returns {object} Selector with sync, get, entries, beginProbe, recordProbe, recordCaps, recordRequest, setBlocked,
 *   dueProbes, pick, chosen, setProbeConfig, onChange.
 */
export function createSelector({ probe = PROBE_DEFAULTS, clock = Date.now, random = Math.random } = {}) {
  let probeConfig = { ...PROBE_DEFAULTS, ...probe };
  const entries = new Map();
  const sticky = new Map();
  // The candidate that last held a media space per "use:need:modality:fingerprint", kept even when the choice goes empty: a later
  // change of holder needs a passed canary (spec v2 7.7).
  const spaceHolder = new Map();
  const listeners = new Set();
  let order = 0;

  function effective(entry) {
    if (!entry.enabled) return "disabled";
    if (entry.staticBlocked || entry.dynamicBlocked) return "blocked";
    if (entry.kind === "local") {
      const slot = entry.slotState;
      if (slot === "failed") return "down";
      if (slot === "starting" || slot === "restarting") return "probing";
      if (slot !== "running") return "disabled";
    }
    return entry.phase;
  }

  function blockedCode(entry) {
    return entry.staticBlocked || entry.dynamicBlocked || null;
  }

  function touch(entry) {
    const marker = `${effective(entry)}|${blockedCode(entry) ?? ""}`;
    if (marker === entry.marker) return;
    entry.marker = marker;
    for (const listener of [...listeners]) listener({ type: "state", id: entry.id });
  }

  function jittered(ms) {
    return Math.max(1, Math.round(ms * (1 + (random() * 2 - 1) * JITTER)));
  }

  function openOrWiden(entry, now) {
    if (entry.phase !== "down") {
      entry.phase = "down";
      entry.backoffMs = probeConfig.backoffMs;
    } else {
      entry.backoffMs = Math.min(entry.backoffMs * 2, probeConfig.maxBackoffMs);
    }
    entry.nextAttemptAt = now + jittered(entry.backoffMs);
  }

  function failure(entry, code) {
    const now = clock();
    entry.lastCode = code;
    entry.successes = 0;
    entry.failures += 1;
    if (entry.failures >= probeConfig.unhealthyAfter) openOrWiden(entry, now);
    touch(entry);
  }

  function fresh(candidate) {
    return {
      generation: new AbortController(),
      id: candidate.id, kind: candidate.kind, label: candidate.label ?? candidate.id, priority: 0, order: order++, enabled: true,
      staticBlocked: null, dynamicBlocked: null, slotState: undefined, identityId: null, mediaIdentityId: null, needs: null, modalities: null, signature: "",
      phase: "unknown", failures: 0, successes: 0, backoffMs: probeConfig.backoffMs, nextAttemptAt: 0, lastProbeAt: 0,
      lastCode: null, latencyMs: null, caps: null, capsAt: 0, modelsKey: null, deepNeeded: true, inflight: false, marker: "",
    };
  }

  function reset(entry) {
    entry.generation.abort();
    Object.assign(entry, {
      generation: new AbortController(), failedKeys: undefined,
      phase: "unknown", failures: 0, successes: 0, backoffMs: probeConfig.backoffMs, nextAttemptAt: 0, lastProbeAt: 0,
      lastCode: null, latencyMs: null, caps: null, capsAt: 0, modelsKey: null, deepNeeded: true, inflight: false, dynamicBlocked: null,
    });
  }

  function publicEntry(entry) {
    return {
      id: entry.id, kind: entry.kind, label: entry.label, priority: entry.priority, state: effective(entry), blocked: blockedCode(entry),
      failures: entry.failures, successes: entry.successes, nextAttemptAt: entry.nextAttemptAt || null, lastProbeAt: entry.lastProbeAt || null,
      lastCode: entry.lastCode, latencyMs: entry.latencyMs, capabilities: entry.caps, checkedAt: entry.capsAt || null,
      identityId: entry.identityId, deepNeeded: entry.deepNeeded,
      // Present only for media-aware candidates, so a text-only instance reports exactly what it did before.
      ...(entry.needs ? { needs: [...entry.needs] } : {}),
      ...(entry.mediaIdentityId ? { mediaIdentityId: entry.mediaIdentityId } : {}),
    };
  }

  function candidatesFor(mode) {
    const all = [...entries.values()];
    const externals = all.filter(entry => entry.kind === "external").sort((a, b) => a.priority - b.priority || a.order - b.order);
    const locals = all.filter(entry => entry.kind === "local").sort((a, b) => a.order - b.order);
    if (mode === "gpu") return externals;
    if (mode === "local") return locals;
    if (mode === "auto") return [...externals, ...locals];
    return [];
  }

  function fallbackActive() {
    for (const id of sticky.values()) if (entries.get(id)?.kind === "local") return true;
    return false;
  }

  return {
    /**
     * Replace the candidate set. A candidate whose `signature` changed (address, model, key, profile, acknowledgement)
     * or whose managed slot has just started running starts again as unknown.
     * @param {Array<{id: string, kind: "external"|"local", label?: string, priority?: number, enabled?: boolean,
     *   blocked?: string|null, slotState?: string, identityId?: string|null, signature?: string,
     *   mediaIdentityId?: string|null, needs?: string[]|null, modalities?: string[]|null}>} candidates
     *   needs lists the needs the candidate may serve (null: any, as before); media-aware candidates always set it, so a
     *   media or vision slot never serves a text need and the reverse. mediaIdentityId is the fingerprint id of the media space.
     */
    sync(candidates) {
      const seen = new Set();
      for (const candidate of candidates) {
        seen.add(candidate.id);
        let entry = entries.get(candidate.id);
        if (!entry) {
          entry = fresh(candidate);
          entries.set(candidate.id, entry);
        }
        const signature = candidate.signature ?? "";
        const started = candidate.kind === "local" && candidate.slotState === "running" && entry.slotState !== "running";
        if (signature !== entry.signature || started || candidate.kind !== entry.kind) reset(entry);
        Object.assign(entry, {
          kind: candidate.kind, label: candidate.label ?? candidate.id, priority: candidate.priority ?? 0, enabled: candidate.enabled !== false,
          staticBlocked: candidate.blocked ?? null, slotState: candidate.slotState, identityId: candidate.identityId ?? null, signature,
          mediaIdentityId: candidate.mediaIdentityId ?? null, needs: candidate.needs ? [...candidate.needs] : null,
          modalities: candidate.modalities ? [...candidate.modalities] : null,
        });
        touch(entry);
      }
      for (const id of [...entries.keys()]) {
        if (seen.has(id)) continue;
        entries.get(id).generation.abort();
        entries.delete(id);
        for (const [key, value] of sticky) if (value === id) sticky.delete(key);
      }
    },
    setProbeConfig(next) {
      probeConfig = { ...PROBE_DEFAULTS, ...next };
    },
    /** Invalidated on removal or reset, even when a replacement has the same id. */
    generation(id) {
      return entries.get(id)?.generation.signal;
    },
    /** Inspect the light result without booking a success before the deep probe finishes. */
    needsDeepProbe(id, modelsKey) {
      const entry = entries.get(id);
      return entry && (entry.phase === "down" || entry.deepNeeded || !entry.caps || clock() - entry.capsAt >= probeConfig.deepTtlMs
        || (entry.modelsKey !== null && modelsKey !== undefined && entry.modelsKey !== modelsKey));
    },
    /** @param {string} id @returns {object|null} Public snapshot of one candidate. */
    get(id) {
      const entry = entries.get(id);
      return entry ? publicEntry(entry) : null;
    },
    /** @returns {object[]} Public snapshots of all candidates (no secrets). */
    entries() {
      return [...entries.values()].map(publicEntry);
    },
    /** Mark a probe as started: unknown becomes probing. */
    beginProbe(id) {
      const entry = entries.get(id);
      if (!entry) return;
      entry.inflight = true;
      if (entry.phase === "unknown") entry.phase = "probing";
      touch(entry);
    },
    /**
     * Book a light-probe result.
     * @param {string} id Candidate id.
     * @param {{ok: boolean, code?: string, latencyMs?: number, modelsKey?: string, deep?: boolean}} result
     */
    recordProbe(id, result) {
      const entry = entries.get(id);
      if (!entry) return;
      const now = clock();
      entry.inflight = false;
      entry.lastProbeAt = now;
      if (!result.ok) {
        if (result.deep) entry.deepNeeded = true;
        if (NON_COUNTING_CODES.has(result.code)) {
          entry.lastCode = result.code;
          touch(entry);
          return;
        }
        failure(entry, result.code ?? "transport");
        return;
      }
      const wasDown = entry.phase === "down";
      entry.failures = 0;
      entry.failedKeys?.clear();
      entry.successes += 1;
      entry.lastCode = "ok";
      entry.backoffMs = probeConfig.backoffMs;
      entry.nextAttemptAt = 0;
      entry.latencyMs = result.latencyMs ?? entry.latencyMs;
      if (wasDown) entry.deepNeeded = true;
      if (entry.modelsKey !== null && result.modelsKey !== undefined && entry.modelsKey !== result.modelsKey) entry.deepNeeded = true;
      if (result.modelsKey !== undefined) entry.modelsKey = result.modelsKey;
      if (entry.phase === "down" || entry.phase === "unknown") entry.phase = entry.caps ? (anyCapability(entry.caps) ? "healthy" : "degraded") : "probing";
      touch(entry);
    },
    /**
     * Book a deep-probe result: the capability report.
     * @param {string} id Candidate id.
     * @param {object} caps Report as built by deepProbe.
     */
    recordCaps(id, caps) {
      const entry = entries.get(id);
      if (!entry) return;
      entry.caps = caps;
      entry.capsAt = clock();
      entry.deepNeeded = false;
      entry.inflight = false;
      if (entry.phase !== "down") entry.phase = anyCapability(caps) ? "healthy" : "degraded";
      touch(entry);
    },
    /**
     * Book the outcome of a real request.
     * @param {string} id Candidate id.
     * @param {{ok: boolean, code?: string, need?: string, modality?: string, key?: string}} result need names the capability a capability code
     *   applies to; modality narrows a mediaEmbeddings need. `key` is an opaque id of the request (a hash, never content): a breaker failure
     *   with a 5xx for a key this endpoint already failed for counts once, so a single broken job cannot open the breaker by being retried.
     *   A success or a passed probe forgets the keys.
     */
    recordRequest(id, { ok, code, need, modality, key }) {
      const entry = entries.get(id);
      if (!entry) return;
      if (ok) {
        entry.failures = 0;
        entry.failedKeys?.clear();
        entry.lastCode = "ok";
        touch(entry);
        return;
      }
      if (isBreakerCode(code)) {
        // One request that keeps failing (a poison medium retried by the worker) counts once: only different requests move the breaker.
        if (typeof key === "string" && key && /^http-5\d\d$/.test(String(code))) {
          const seenKeys = (entry.failedKeys ??= new Set());
          if (seenKeys.has(key)) {
            entry.lastCode = code;
            touch(entry);
            return;
          }
          seenKeys.add(key);
          while (seenKeys.size > FAILED_KEYS_MAX) seenKeys.delete(seenKeys.values().next().value);
        }
        failure(entry, code);
        return;
      }
      entry.lastCode = code ?? "invalid-response";
      if (isCapabilityCode(code) && need && entry.caps) {
        const caps = { ...entry.caps };
        if (need === "embeddings") caps.embeddings = { ...caps.embeddings, ok: false, verified: "unverified" };
        else if (need === "mediaEmbeddings" && caps.mediaEmbeddings) {
          const next = { ...caps.mediaEmbeddings };
          for (const name of modality ? [modality] : ["image", "audio"]) if (next[name]) next[name] = { ...next[name], ok: false, verified: "unverified" };
          caps.mediaEmbeddings = next;
        } else if (need === "vision" && caps.description) caps.description = { ...caps.description, ok: false };
        else if (need === "chat" || need === "systemone") caps[need] = false;
        entry.caps = caps;
        entry.deepNeeded = true;
        if (entry.phase !== "down") entry.phase = anyCapability(caps) ? "healthy" : "degraded";
      }
      touch(entry);
    },
    /** Mark a probe as finished without a result (cancelled or failed after the light probe). */
    endProbe(id) {
      const entry = entries.get(id);
      if (entry) entry.inflight = false;
    },
    /** Set or clear the runtime-detected block (no-credential). */
    setBlocked(id, code) {
      const entry = entries.get(id);
      if (!entry) return;
      entry.dynamicBlocked = code ?? null;
      touch(entry);
    },
    /**
     * Candidates whose probe is due.
     * @param {number} [now] Clock value.
     * @returns {Array<{id: string, deep: boolean}>} deep: run the deep probe after a successful light probe.
     */
    dueProbes(now = clock()) {
      const out = [];
      const fallback = fallbackActive();
      for (const entry of entries.values()) {
        if (!entry.enabled || entry.staticBlocked || entry.inflight) continue;
        if (entry.kind === "local" && entry.slotState !== "running") continue;
        let dueAt;
        if (entry.phase === "down") {
          dueAt = entry.nextAttemptAt;
          if (fallback && entry.kind === "external") dueAt = Math.min(dueAt, entry.lastProbeAt + Math.min(entry.backoffMs, RETURN_PROBE_CAP_MS));
        } else if (entry.lastProbeAt === 0) {
          dueAt = 0;
        } else {
          dueAt = entry.lastProbeAt + (fallback && entry.kind === "external" ? Math.min(probeConfig.intervalMs, RETURN_PROBE_CAP_MS) : probeConfig.intervalMs);
        }
        if (now < dueAt) continue;
        out.push({ id: entry.id, deep: entry.deepNeeded || !entry.caps || now - entry.capsAt >= probeConfig.deepTtlMs });
      }
      return out;
    },
    /**
     * Choose the candidate for a purpose.
     * @param {"decision"|"embeddingTarget"|"mediaEmbedding"|"imageDescription"} use Purpose.
     * @param {"off"|"auto"|"gpu"|"local"} mode The purpose's switch.
     * @param {"systemone"|"chat"|"embeddings"|"mediaEmbeddings"|"vision"} need Capability required.
     * @param {{fingerprintId?: string, exclude?: Iterable<string>, modality?: "image"|"audio"}} [options] fingerprintId is
     *   required for embeddings and mediaEmbeddings (the latter also needs a modality); exclude skips candidates (failover)
     *   and leaves the sticky choice alone. A media space changes hands only to a candidate that passed its canary.
     * @returns {object|null} Public snapshot of the chosen candidate, or null.
     */
    pick(use, mode, need, { fingerprintId, exclude, modality } = {}) {
      const skip = new Set(exclude ?? []);
      let eligible = candidatesFor(mode).filter(entry => !skip.has(entry.id) && effective(entry) === "healthy"
        && (!entry.needs || entry.needs.includes(need))
        && (need !== "mediaEmbeddings" || !entry.modalities || entry.modalities.includes(modality))
        && capabilityOk(entry.caps, need, fingerprintId, entry.identityId, entry.mediaIdentityId, modality));
      // A media space is one profile fingerprint: source and target of a migration each keep their own sticky choice and holder,
      // so planning or copying a second profile never displaces the endpoint that serves the active one.
      const key = need === "mediaEmbeddings" ? `${use}:${need}:${modality}:${fingerprintId ?? ""}` : `${use}:${need}`;
      if (need === "mediaEmbeddings") {
        const holder = spaceHolder.get(key);
        if (holder !== undefined) eligible = eligible.filter(entry => entry.id === holder || mediaCanaryPassed(entry.caps, modality));
      }
      const stickyId = sticky.get(key);
      let chosen = eligible.find(entry => entry.id === stickyId) ?? eligible[0] ?? null;
      if (chosen && chosen.kind === "local" && chosen.id === stickyId) {
        const better = eligible.find(entry => entry.kind === "external" && entry.successes >= probeConfig.returnAfter && !entry.deepNeeded);
        if (better) chosen = better;
      }
      if (skip.size === 0) {
        const next = chosen?.id ?? null;
        if (next !== (stickyId ?? null)) {
          if (next) sticky.set(key, next);
          else sticky.delete(key);
          for (const listener of [...listeners]) listener({ type: "choice", use, need, id: next });
        }
      }
      if (chosen && need === "mediaEmbeddings" && skip.size === 0) spaceHolder.set(key, chosen.id);
      return chosen ? publicEntry(chosen) : null;
    },
    /** @returns {Record<string, string>} The sticky choices, keyed "use:need". */
    chosen() {
      return Object.fromEntries(sticky);
    },
    /** @param {(event: object) => void} listener @returns {() => void} Unsubscribe. */
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
