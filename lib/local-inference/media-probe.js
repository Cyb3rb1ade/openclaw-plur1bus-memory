/**
 * lib/local-inference/media-probe.js: wire formats and probe sequences of the media space on the shared inference instance
 * (spec v2 7.1, 7.6, 7.7, 9.1).
 *
 * Loaded only behind the media gate (a dynamic import of the instance runtime or of the media embedding provider), never by a
 * 7.26.2 configuration. The probe sends the fixed constants of media-probe-data.js and nothing else. Nothing here logs, stores or
 * returns a credential, a URL, a response body or the bytes of a medium.
 *
 * Wire (LiteRT-LM 0.20.1, measured in spike3/spike4, `litert_lm_cli/commands/serve/openai_embeddings.py`):
 *   POST /v1/embeddings  {model, input: [{type: "image_url", image_url: {url: "data:image/jpeg;base64,..."}}]}
 *   POST /v1/embeddings  {model, input: [{type: "input_audio", input_audio: {data: "<base64>", format: "wav"}}]}
 *   POST /v1/embeddings  {model, input: ["text"]}  (a text vector in the media space)
 * The server hands `data` to its decoder as it is and ignores `format`. The plugin sends data URIs only, never a path or URL.
 */
import { parseEmbeddingResponse } from "./probe-adapters.js";
import { conformEmbeddingVector, cosineSimilarity } from "./profiles.js";
import { mediaProbeJpeg, mediaProbeWav } from "./media-probe-data.js";

/** Route of every media and text request into the media space. */
export const MEDIA_EMBEDDINGS_PATH = "/v1/embeddings";
/** Image types the endpoint accepts as data URI (WebP is refused by LiteRT-LM and must be converted first). */
export const MEDIA_IMAGE_MIME = Object.freeze(["image/jpeg", "image/png"]);
/**
 * Audio formats that go to the endpoint. OGG/Opus is never among them (LiteRT-LM answers HTTP 500, measured 10.12.): a voice
 * message is converted to WAV first, which needs the ffmpeg switch.
 */
export const MEDIA_AUDIO_FORMATS = Object.freeze(["wav", "mp3", "flac"]);
/** Largest request body the provider sends (base64 included): 1024 px JPEG and 60 s of 16 kHz WAV both stay far below. */
export const MEDIA_MAX_REQUEST_BYTES = 12 * 1024 * 1024;

/** Image embedding input: one data URI. */
export function imageEmbeddingInput(bytes, mime = "image/jpeg") {
  return [{ type: "image_url", image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` } }];
}

/** Audio embedding input: base64 bytes plus the format label. */
export function audioEmbeddingInput(bytes, format = "wav") {
  return [{ type: "input_audio", input_audio: { data: Buffer.from(bytes).toString("base64"), format } }];
}

/**
 * Body of one media embedding request.
 * @param {{model?: string, modality: "image"|"audio", bytes: Uint8Array|Buffer, mime?: string, format?: string}} input
 *   mime for an image (default image/jpeg), format for audio (default wav).
 * @returns {{model?: string, input: object[]}}
 * @throws {RangeError} For a format the endpoint does not take (code `unsupported-format`).
 */
export function mediaEmbeddingBody({ model, modality, bytes, mime = "image/jpeg", format = "wav" }) {
  let input;
  if (modality === "image") {
    if (!MEDIA_IMAGE_MIME.includes(mime)) throw Object.assign(new RangeError("unsupported image type"), { code: "unsupported-format" });
    input = imageEmbeddingInput(bytes, mime);
  } else if (modality === "audio") {
    if (!MEDIA_AUDIO_FORMATS.includes(format)) throw Object.assign(new RangeError("unsupported audio format"), { code: "unsupported-format" });
    input = audioEmbeddingInput(bytes, format);
  } else {
    throw Object.assign(new RangeError("unknown modality"), { code: "unsupported-format" });
  }
  return { ...(model ? { model } : {}), input };
}

/**
 * Body of a text request into the media space (the query vector of the media arm).
 * @param {{model?: string, text: string}} input
 * @returns {{model?: string, input: string[]}}
 */
export function mediaTextBody({ model, text }) {
  return { ...(model ? { model } : {}), input: [text] };
}

/**
 * Check one embeddings response against the media profile: shape, width, finiteness, normalisation.
 * @param {unknown} body Parsed response.
 * @param {object} profile Normalised media profile.
 * @returns {{ok: true, vector: number[]}|{ok: false, code: "invalid-response"|"dimension-mismatch"}}
 */
export function readMediaVector(body, profile) {
  const rows = parseEmbeddingResponse(body, 1);
  if (!rows) return { ok: false, code: "invalid-response" };
  const conformed = conformEmbeddingVector(rows[0], profile);
  return conformed.ok ? { ok: true, vector: conformed.vector } : { ok: false, code: conformed.code };
}

/**
 * The constant bytes of one modality's probe: the JPEG and the 16 kHz WAV.
 * @param {"image"|"audio"} modality
 * @returns {{modality: string, bytes: Buffer, mime?: string, format?: string}} Input of `mediaEmbeddingBody`.
 */
export function mediaProbeInput(modality) {
  return modality === "image"
    ? { modality, bytes: mediaProbeJpeg(), mime: "image/jpeg" }
    : { modality, bytes: mediaProbeWav(), format: "wav" };
}

/** Judge a vector against the per-modality canary of the profile. */
function judge(vector, canary) {
  if (!canary?.vector) return { ok: true, verified: "declared+probed" };
  const cosine = cosineSimilarity(vector, canary.vector);
  // Tolerance null: not yet measured, so the canary can never pass; the cosine is reported for the measurement run.
  if (canary.minCosine === null || canary.minCosine === undefined) return { ok: true, verified: "declared+probed", canaryCosine: cosine };
  if (cosine >= canary.minCosine) return { ok: true, verified: "canary", canaryCosine: cosine };
  return { ok: false, verified: "unverified", code: "identity-unverified", canaryCosine: cosine };
}

async function probeOne({ request, timeoutMs, model, profile, modality, input }) {
  let body;
  try {
    body = mediaEmbeddingBody({ model, ...input });
  } catch (error) {
    return { ok: false, dimensions: null, verified: "unverified", code: error.code ?? "invalid-response" };
  }
  const response = await request({ method: "POST", path: MEDIA_EMBEDDINGS_PATH, body, timeoutMs, maxBytes: 4 * 1024 * 1024, need: "mediaEmbeddings" });
  if (!response.ok) return { ok: false, dimensions: null, verified: "unverified", code: response.code };
  const read = readMediaVector(response.body, profile);
  if (!read.ok) return { ok: false, dimensions: null, verified: "unverified", code: read.code };
  const verdict = judge(read.vector, profile.media?.canary?.[modality]);
  return {
    ok: verdict.ok, dimensions: read.vector.length, verified: verdict.verified, ...(verdict.code ? { code: verdict.code } : {}),
    ...(verdict.canaryCosine !== undefined ? { canaryCosine: verdict.canaryCosine } : {}), vector: read.vector,
  };
}

/**
 * Media probe of one endpoint: one constant per configured modality, plus the audio depth probe.
 *
 * An endpoint whose backend is llama-server is refused without sending anything (llama.cpp has no media embeddings).
 * The depth probe for audio runs the WAV constant first (`wav-ok`); with the administrator's ffmpeg switch and the injected
 * `probeFfmpegOggOpus` (the media transcode module, B1-5: converts its fixed OGG/Opus sample to WAV 16 kHz mono) it additionally sends
 * that converted WAV (`ogg-via-ffmpeg-ok`). An OGG/Opus file itself never goes to the endpoint.
 * @param {{request: Function, timeoutMs: number, backend: string, model?: string, mediaEmbedding: {model: string, profile: object,
 *   modalities: ReadonlyArray<string>}, tools?: {ffmpegEnabled?: () => boolean,
 *   probeFfmpegOggOpus?: () => Promise<{state: string, sample?: Uint8Array}>}}} input
 *   request is the runtime's guarded transport (it takes a `need`).
 * @returns {Promise<{caps: {image?: object, audio?: object, audioPaths: string[], oggViaFfmpeg: "off"|"ok"|"failed"|"unavailable"},
 *   codes: Record<string, string>, fatal?: string}>} fatal is set when the endpoint itself stopped answering.
 */
export async function probeMediaEmbeddings({ request, timeoutMs, backend, mediaEmbedding, tools }) {
  const caps = { audioPaths: [], oggViaFfmpeg: "off" };
  const codes = {};
  const { profile, model } = mediaEmbedding;
  const fatal = new Set(["timeout", "transport", "credential-rejected", "dns", "url-policy", "egress-blocked", "no-credential", "aborted"]);
  for (const modality of mediaEmbedding.modalities) {
    if (backend === "llama-server") {
      caps[modality] = { ok: false, dimensions: null, verified: "unverified" };
      codes[modality] = "capability-missing";
      continue;
    }
    const result = await probeOne({ request, timeoutMs, model, profile, modality, input: mediaProbeInput(modality) });
    if (!result.ok && fatal.has(result.code)) return { caps, codes, fatal: result.code };
    caps[modality] = {
      ok: result.ok, dimensions: result.dimensions, verified: result.verified,
      ...(result.canaryCosine !== undefined ? { canaryCosine: result.canaryCosine } : {}),
    };
    codes[modality] = result.ok ? "ok" : result.code;
    if (modality === "audio" && result.ok) caps.audioPaths.push("wav-ok");
  }
  if (backend !== "llama-server" && mediaEmbedding.modalities.includes("audio") && caps.audio?.ok) {
    const ffmpegOn = typeof tools?.ffmpegEnabled === "function" && tools.ffmpegEnabled() === true;
    if (ffmpegOn && typeof tools.probeFfmpegOggOpus === "function") {
      let wav = null;
      let state = "failed";
      try {
        const out = await tools.probeFfmpegOggOpus();
        state = out?.state === "unavailable" ? "unavailable" : "failed";
        if (out?.state === "ogg-via-ffmpeg-ok" && out.sample?.byteLength > 0) wav = out.sample;
      } catch {
        // The transcoder's message may carry paths; only the closed state leaves this function.
        state = "failed";
      }
      if (wav) {
        const result = await probeOne({ request, timeoutMs, model, profile, modality: "audio", input: { modality: "audio", bytes: wav, format: "wav" } });
        if (!result.ok && fatal.has(result.code)) return { caps, codes, fatal: result.code };
        state = result.ok ? "ok" : "failed";
        if (result.ok) caps.audioPaths.push("ogg-via-ffmpeg-ok");
      }
      caps.oggViaFfmpeg = state;
    }
  }
  return { caps, codes };
}

/**
 * The reference vector of one modality, as the administrator's setup action stores it in the profile (`media.canary.<modality>.vector`).
 * @param {{request: Function, timeoutMs: number, model?: string, profile: object, modality: "image"|"audio"}} input
 * @returns {Promise<{ok: true, vector: number[]}|{ok: false, code: string}>}
 */
export async function mediaCanaryReference({ request, timeoutMs, model, profile, modality }) {
  const result = await probeOne({ request, timeoutMs, model, profile, modality, input: mediaProbeInput(modality) });
  return result.vector ? { ok: true, vector: result.vector } : { ok: false, code: result.code ?? "invalid-response" };
}

/**
 * Description probe: a text-only chat request, so no medium leaves the host. The endpoint must answer like a chat server.
 * @param {{request: Function, timeoutMs: number, model?: string}} input
 * @returns {Promise<{ok: boolean, code: string}>}
 */
export async function probeDescription({ request, timeoutMs, model }) {
  const body = { ...(model ? { model } : {}), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false };
  const response = await request({ method: "POST", path: "/v1/chat/completions", body, timeoutMs, maxBytes: 1024 * 1024, need: "vision" });
  if (!response.ok) return { ok: false, code: response.code };
  const valid = Boolean(response.body) && typeof response.body === "object" && Array.isArray(response.body.choices) && response.body.choices.length > 0;
  return valid ? { ok: true, code: "ok" } : { ok: false, code: "invalid-response" };
}
