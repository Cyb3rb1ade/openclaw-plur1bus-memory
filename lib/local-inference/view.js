/**
 * lib/local-inference/view.js: the read-only picture of the shared inference instance that /plur1bus state, the
 * control-plane projection and the server-rendered dashboard card show.
 *
 * Without a `localInference` block every function here returns nothing (an empty string or null), so the state
 * text, the projection and the page keep their 7.26.2 form. Nothing here carries a key, a key name, a URL path or a
 * text of a memory: an endpoint appears with its host only.
 */

const USE_LABEL = {
  de: { decision: "Entscheidungen", embeddingTarget: "Embedding-Ziel", mediaEmbedding: "Medien-Embedding", imageDescription: "Bildbeschreibung" },
  en: { decision: "Decisions", embeddingTarget: "Embedding target", mediaEmbedding: "Media embedding", imageDescription: "Image description" },
};
const MODE_LABEL = {
  de: { off: "aus", auto: "automatisch", gpu: "GPU-Host", local: "lokal" },
  en: { off: "off", auto: "automatic", gpu: "GPU host", local: "local" },
};
const STATE_LABEL = {
  de: { unknown: "unbekannt", probing: "wird geprüft", healthy: "gesund", degraded: "eingeschränkt", down: "gestört", disabled: "aus", blocked: "gesperrt" },
  en: { unknown: "unknown", probing: "probing", healthy: "healthy", degraded: "degraded", down: "down", disabled: "off", blocked: "blocked" },
};
const SLOT_LABEL = {
  de: { chat: "Chat", embedding: "Embedding", media: "Medien", vision: "Bildbeschreibung" },
  en: { chat: "Chat", embedding: "Embedding", media: "Media", vision: "Vision" },
};
const PROCESS_LABEL = {
  de: { idle: "gestoppt", "not-installed": "nicht installiert", starting: "startet", restarting: "startet neu", running: "läuft", failed: "ausgefallen" },
  en: { idle: "stopped", "not-installed": "not installed", starting: "starting", restarting: "restarting", running: "running", failed: "failed" },
};

const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const lang = value => (value === "de" ? "de" : "en");
const text = (value, max = 80) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : "");

/**
 * True when a snapshot of the instance belongs to a configured `localInference` block.
 * @param {unknown} snapshot Result of the registered instance's `snapshot()`.
 * @returns {boolean}
 */
export function instanceConfigured(snapshot) {
  return isRecord(snapshot) && snapshot.configured === true;
}

function chosenId(chosen, use) {
  if (!isRecord(chosen)) return null;
  const ids = new Set();
  for (const [key, value] of Object.entries(chosen)) {
    if (key.startsWith(`${use}:`) && typeof value === "string") ids.add(value);
  }
  return [...ids].join(", ") || null;
}

/**
 * Plain, secret-free summary of the instance for the projection and the server-rendered card.
 * @param {unknown} snapshot Result of the registered instance's `snapshot()` (controller part and `instance` part).
 * @returns {null|{uses: Record<string, string>, valid: boolean, writable: boolean, endpoints: object[], local: object[], profiles: object[], chosen: Record<string, string|null>}}
 *   null while no `localInference` block is configured.
 */
export function describeInstance(snapshot) {
  if (!instanceConfigured(snapshot)) return null;
  const instance = isRecord(snapshot.instance) ? snapshot.instance : {};
  const slots = isRecord(snapshot.slots) ? snapshot.slots : {};
  const endpoints = (Array.isArray(instance.endpoints) ? instance.endpoints : []).filter(isRecord).map(endpoint => ({
    id: text(endpoint.id, 32), label: text(endpoint.label, 64), host: text(endpoint.host, 253), backend: text(endpoint.backend, 16),
    enabled: endpoint.enabled !== false, priority: Number.isInteger(endpoint.priority) ? endpoint.priority : null,
    state: text(endpoint.state, 16) || "unknown", blocked: endpoint.blocked ? text(endpoint.blocked, 32) : null,
    latencyMs: Number.isFinite(endpoint.latencyMs) ? endpoint.latencyMs : null,
    acknowledged: endpoint.egress?.acknowledged === true,
    capabilities: isRecord(endpoint.capabilities) ? {
      chat: endpoint.capabilities.chat === true, systemone: endpoint.capabilities.systemone === true,
      embeddings: endpoint.capabilities.embeddings?.ok === true,
      dimensions: Number.isInteger(endpoint.capabilities.embeddings?.dimensions) ? endpoint.capabilities.embeddings.dimensions : null,
      verified: text(endpoint.capabilities.embeddings?.verified, 24) || "unverified",
      vision: text(endpoint.capabilities.vision, 8) || "unknown", audio: text(endpoint.capabilities.audio, 8) || "unknown",
    } : null,
  }));
  const local = ["chat", "embedding", "media", "vision"].filter(slot => isRecord(slots[slot])).map(slot => ({
    slot, run: slots[slot].run === true, model: text(slots[slot].model ?? slots[slot].profile ?? "", 64),
    files: text(slots[slot].files?.state, 16) || "missing", process: text(slots[slot].process?.state, 16) || "idle",
    errorCode: slots[slot].process?.errorCode ? text(slots[slot].process.errorCode, 40) : slots[slot].files?.errorCode ? text(slots[slot].files.errorCode, 40) : null,
  }));
  return {
    uses: { decision: "off", embeddingTarget: "off", mediaEmbedding: "off", ...(isRecord(instance.uses) ? instance.uses : {}) },
    valid: snapshot.valid !== false,
    writable: snapshot.writable === true,
    endpoints,
    local,
    profiles: (Array.isArray(instance.profiles) ? instance.profiles : []).filter(isRecord).map(profile => ({
      id: text(profile.id, 48), model: text(profile.model, 128), dimensions: Number.isInteger(profile.dimensions) ? profile.dimensions : null,
    })),
    chosen: { decision: chosenId(instance.chosen, "decision"), embeddingTarget: chosenId(instance.chosen, "embeddingTarget"),
      ...Object.fromEntries(["mediaEmbedding", "imageDescription"].filter(use => (instance.uses?.[use] ?? "off") !== "off")
        .map(use => [use, chosenId(instance.chosen, use)])) },
  };
}

/** Label of an endpoint state in the given language. */
export function instanceStateLabel(state, language = "en") {
  return STATE_LABEL[lang(language)][state] ?? text(state, 16);
}

/** Label of a slot process state in the given language. */
export function instanceProcessLabel(state, language = "en") {
  return PROCESS_LABEL[lang(language)][state] ?? text(state, 16);
}

/**
 * One line for /plur1bus state: purposes with the chosen endpoint, endpoint count and the managed slots.
 * @param {unknown} snapshot Result of the registered instance's `snapshot()`.
 * @param {string} [language] "de" or "en".
 * @returns {string} An empty string without a `localInference` block.
 */
export function renderInstanceLine(snapshot, language = "en") {
  const view = describeInstance(snapshot);
  if (!view) return "";
  const l = lang(language);
  if (!view.valid) return l === "de" ? "Lokale Instanz: Konfiguration ungültig, nichts läuft." : "Local instance: configuration invalid, nothing runs.";
  const name = id => view.endpoints.find(endpoint => endpoint.id === id)?.label || id;
  // The media purposes show up only once an administrator switched them on; the 7.26.2 text stays as it is otherwise.
  const shown = ["decision", "embeddingTarget", ...["mediaEmbedding", "imageDescription"].filter(use => (view.uses[use] ?? "off") !== "off")];
  const uses = shown.map((use) => {
    const mode = view.uses[use] ?? "off";
    const via = view.chosen[use] ? ` → ${view.chosen[use].split(", ").map(id => text(name(id), 64)).join(", ")}` : "";
    return `${USE_LABEL[l][use]} ${MODE_LABEL[l][mode] ?? mode}${mode === "off" ? "" : via}`;
  }).join(", ");
  const healthy = view.endpoints.filter(endpoint => endpoint.state === "healthy").length;
  const slots = view.local.filter(slot => slot.run || ["starting", "restarting", "running", "failed"].includes(slot.process)).map(slot =>
    `${SLOT_LABEL[l][slot.slot]} ${PROCESS_LABEL[l][slot.process] ?? slot.process}`).join(", ");
  const head = l === "de" ? "Lokale Instanz" : "Local instance";
  const endpoints = l === "de" ? `Endpunkte ${healthy}/${view.endpoints.length} gesund` : `endpoints ${healthy}/${view.endpoints.length} healthy`;
  const local = slots ? (l === "de" ? `. Lokaler Rückfall: ${slots}` : `. Local fallback: ${slots}`) : "";
  return `${head}: ${uses}. ${endpoints}${local}.`;
}
