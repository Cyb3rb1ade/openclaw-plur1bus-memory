/**
 * Clients des Medien-Messwerkzeugs: Medien-Endpunkt (Einbettungen), Chat-Endpunkt (Transkript, Bildbeschreibung)
 * und Cohere-Rerank (mit gemessenen Tokens).
 *
 * Eigener Code, kein Import aus dem Plugin (Spec 8.2 B1-11): Das Werkzeug soll gegen jeden Stand messen koennen und
 * beruehrt keinen Recall-Pfad. Medien gehen nur an die ausdruecklich uebergebene Adresse. Antworttexte der Endpunkte
 * werden nie ungekuerzt weitergegeben: LiteRT-LM schreibt bei einem Fehler die ganze Anfrage samt Base64 in den
 * 500-Antworttext (Messung 10.12.), darum `redactError`.
 */

/** Hoechste Laenge eines Fehlertexts, der das Werkzeug verlaesst. */
export const MAX_ERROR_CHARS = 200;

/**
 * Fehlertext fuer Protokolle: Base64-Laeufe und data-URIs geschwaerzt, Laenge begrenzt.
 * @param {unknown} value
 * @returns {string}
 */
export function redactError(value) {
  const text = String(value instanceof Error ? value.message : value ?? "");
  return text
    .replace(/data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=_-]*/gi, "data:[geschwaerzt]")
    .replace(/[A-Za-z0-9+/=_-]{64,}/g, "[geschwaerzt]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [geschwaerzt]")
    .slice(0, MAX_ERROR_CHARS);
}

/**
 * Adresse pruefen: nur http(s), kein Zugriff auf Gateway-Pfade ueber die Adresse, keine Zugangsdaten in der URL.
 * @param {string} raw
 * @returns {string} Basisadresse ohne Schlussschraegstrich
 * @throws {Error} bei fehlender oder ungueltiger Adresse
 */
export function normalizeEndpoint(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("Endpunkt fehlt: --media-endpoint ist Pflicht, es gibt keinen Standard.");
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Endpunkt ist keine gueltige Adresse.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Endpunkt muss http oder https sein.");
  if (url.username || url.password) throw new Error("Zugangsdaten gehoeren nicht in die Adresse.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

async function postJson(fetchImpl, url, body, { headers = {}, timeoutMs = 60_000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const started = performance.now();
  try {
    const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: ctl.signal });
    const text = await res.text();
    const ms = performance.now() - started;
    if (!res.ok) return { ok: false, status: res.status, ms, error: redactError(`HTTP ${res.status}: ${text}`) };
    try {
      return { ok: true, status: res.status, ms, body: JSON.parse(text) };
    } catch {
      return { ok: false, status: res.status, ms, error: "Antwort ist kein JSON." };
    }
  } catch (error) {
    return { ok: false, status: 0, ms: performance.now() - started, error: redactError(error?.name === "AbortError" ? "Zeitueberschreitung" : error) };
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(apiKeyEnv, env) {
  const key = apiKeyEnv ? env[apiKeyEnv] : "";
  if (apiKeyEnv && !/^BENCH_[A-Z0-9_]+$/.test(apiKeyEnv)) throw new Error("Schluesselvariablen des Messstands beginnen mit BENCH_.");
  return key ? { authorization: `Bearer ${key}` } : {};
}

function readVector(body) {
  const v = body?.data?.[0]?.embedding;
  return Array.isArray(v) && v.length > 0 && v.every(Number.isFinite) ? v : null;
}

/**
 * Client fuer den Medien-Endpunkt (OpenAI-artiges /v1/embeddings, Bild als data-URI, Audio als input_audio).
 * @param {{endpoint: string, model?: string, apiKeyEnv?: string, fetch?: typeof fetch, env?: object, timeoutMs?: number}} cfg
 * @returns {{embedImage: Function, embedAudio: Function, embedText: Function}} Aufrufe liefern {ok, vector, ms} oder {ok:false, error, ms}
 */
export function createMediaClient(cfg) {
  const base = normalizeEndpoint(cfg.endpoint);
  const fetchImpl = cfg.fetch ?? globalThis.fetch;
  const headers = authHeaders(cfg.apiKeyEnv, cfg.env ?? process.env);
  const timeoutMs = cfg.timeoutMs ?? 120_000;
  const withModel = (input) => ({ ...(cfg.model ? { model: cfg.model } : {}), input });
  async function call(input) {
    const r = await postJson(fetchImpl, `${base}/v1/embeddings`, withModel(input), { headers, timeoutMs });
    if (!r.ok) return { ok: false, error: r.error, ms: r.ms };
    const vector = readVector(r.body);
    return vector ? { ok: true, vector, ms: r.ms } : { ok: false, error: "Antwort ohne gueltigen Vektor.", ms: r.ms };
  }
  return {
    embedImage: (bytes, mime = "image/jpeg") => call([{ type: "image_url", image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` } }]),
    embedAudio: (bytes, format = "wav") => call([{ type: "input_audio", input_audio: { data: Buffer.from(bytes).toString("base64"), format } }]),
    embedText: (text, prefix = "") => call([`${prefix}${text}`]),
  };
}

/**
 * Client fuer einen Chat-Endpunkt mit Medieneingabe (Transkript ueber input_audio, Bildbeschreibung ueber image_url).
 * @param {{endpoint: string, model: string, apiKeyEnv?: string, fetch?: typeof fetch, env?: object, timeoutMs?: number}} cfg
 * @returns {{transcribe: Function, describe: Function}} Aufrufe liefern {ok, text, ms} oder {ok:false, error, ms}
 */
export function createChatMediaClient(cfg) {
  const base = normalizeEndpoint(cfg.endpoint);
  if (!cfg.model) throw new Error("Chat-Modell fehlt.");
  const fetchImpl = cfg.fetch ?? globalThis.fetch;
  const headers = authHeaders(cfg.apiKeyEnv, cfg.env ?? process.env);
  async function ask(content, maxTokens) {
    const r = await postJson(fetchImpl, `${base}/v1/chat/completions`, { model: cfg.model, temperature: 0, max_tokens: maxTokens, messages: [{ role: "user", content }] }, { headers, timeoutMs: cfg.timeoutMs ?? 180_000 });
    if (!r.ok) return { ok: false, error: r.error, ms: r.ms };
    const text = r.body?.choices?.[0]?.message?.content;
    return typeof text === "string" ? { ok: true, text, ms: r.ms } : { ok: false, error: "Antwort ohne Text.", ms: r.ms };
  }
  return {
    transcribe: (bytes, format = "wav") => ask([
      { type: "text", text: "Transkribiere die Aufnahme wortgetreu auf Deutsch. Gib nur den Text aus." },
      { type: "input_audio", input_audio: { data: Buffer.from(bytes).toString("base64"), format } },
    ], 512),
    describe: (bytes, mime = "image/jpeg") => ask([
      { type: "text", text: "Beschreibe das Bild in ein bis zwei deutschen Saetzen." },
      { type: "image_url", image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` } },
    ], 200),
  };
}

/**
 * Cohere-Rerank mit gemessenen Eingabetokens (`meta.billed_units.input_tokens`). Das Modell wird ausdruecklich genannt.
 * @param {{model: string, apiKeyEnv?: string, baseUrl?: string, fetch?: typeof fetch, env?: object, timeoutMs?: number}} cfg
 * @returns {{rerank: (query: string, documents: string[], topN: number) => Promise<{ok: boolean, results?: Array<{index: number, score: number}>, inputTokens?: number|null, error?: string, ms: number}>}}
 */
export function createCohereRerank(cfg) {
  if (!cfg.model) throw new Error("Rerank-Modell fehlt: --rerank-model ist Pflicht.");
  const env = cfg.env ?? process.env;
  const keyName = cfg.apiKeyEnv ?? "BENCH_COHERE_API_KEY";
  const headers = authHeaders(keyName, env);
  if (!headers.authorization) throw new Error(`${keyName} fehlt - der Messstand nutzt keine Schluessel des Gateways.`);
  const fetchImpl = cfg.fetch ?? globalThis.fetch;
  const url = cfg.baseUrl ?? "https://api.cohere.com/v2/rerank";
  return {
    async rerank(query, documents, topN) {
      const r = await postJson(fetchImpl, url, { model: cfg.model, query, documents, top_n: topN }, { headers, timeoutMs: cfg.timeoutMs ?? 20_000 });
      if (!r.ok) return { ok: false, error: r.error, ms: r.ms };
      const rows = r.body?.results;
      if (!Array.isArray(rows)) return { ok: false, error: "Antwort ohne results.", ms: r.ms };
      const tokens = r.body?.meta?.billed_units?.input_tokens;
      return {
        ok: true, ms: r.ms,
        results: rows.map((x) => ({ index: x.index, score: x.relevance_score })),
        inputTokens: Number.isFinite(tokens) ? tokens : null,
      };
    },
  };
}
