/**
 * lib/media/transcode.js: audio and image preparation with the system ffmpeg (spec v2 9.1 to 9.3).
 *
 * ffmpeg runs only behind the admin switch `mediaSpace.transcode.ffmpeg`. The binary is only detected (`ffmpegPath` or `PATH`),
 * never downloaded. Inputs are foreign files, so every call uses a fixed argument list without a shell (`execFile`), the input
 * format forced with `-f` from the magic-byte sniff (never auto-detected), an input file in an own 0o700 temp directory, a time
 * limit, an output size limit and, where available, `prlimit`, `nice` and `ionice`. stderr is never stored or logged: only
 * the exit code, the line count and an error class (`timeout`, `limit`, `format`, `exit`, `unavailable`, `host`) leave this module.
 * `host` is a fault of the machine (temp directory, full disk, no process): it says nothing about the medium.
 *
 * Without ffmpeg: audio only as MP3, WAV (and FLAC when the depth probe confirmed it, `allowFlac`), images only as JPEG or PNG;
 * everything else ends in the state `no_decoder`. No JS or WASM decoder, no image library.
 *
 * All functions are loaded on demand only (dynamic import behind the mediaSpace gate) and touch no file unless called.
 */
import { execFile as nodeExecFile } from "node:child_process";
import { accessSync, constants as fsConstants } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { safeDebug } from "../safe-logging.js";
import { audioSeconds, sniffMediaType, SNIFF_TYPES } from "./sniff.js";

const execFileAsync = promisify(nodeExecFile);

/** Error classes that leave this module (never stderr text). */
export const FFMPEG_ERROR_CLASSES = Object.freeze(["timeout", "limit", "format", "exit", "unavailable", "host"]);
/** Default time limit of one ffmpeg run. */
export const DEFAULT_FFMPEG_TIMEOUT_MS = 30_000;
/** Default longest edge of a stored image. */
export const DEFAULT_IMAGE_MAX_EDGE_PX = 1024;
/** Default cap for input and output files of one run (bytes). */
export const DEFAULT_FFMPEG_MAX_BYTES = 64 * 1024 * 1024;
/** Cap of the address space under `prlimit` (bytes). */
const PRLIMIT_AS_BYTES = 4 * 1024 ** 3;
const WAV_BYTES_PER_SECOND = 16_000 * 2;
const WAV_HEADER_SLACK = 4096;

/**
 * Fixed 0.5 s OGG/Opus sample (sine, 48 kHz, mono, 1.4 KB, generated for this probe) for the depth probe of spec 7.6.
 * @type {Buffer}
 */
export const OGG_OPUS_PROBE_SAMPLE = Buffer.from("T2dnUwACAAAAAAAAAADY05jjAAAAAAhyf7kBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAANjTmOMBAAAARYI7+gE+T3B1c1RhZ3MNAAAATGF2ZjYwLjE2LjEwMAEAAAAdAAAAZW5jb2Rlcj1MYXZjNjAuMzEuMTAyIGxpYm9wdXNPZ2dTAAT4XgAAAAAAANjTmOMCAAAASezF0BpFLTI8NjcuNS0sMCwrMCwsLSgsNiIiISEjRXiCAbdsfkDmAAAKvpqnvv+2hdcKceDda6DjxsXDMsZkHm5jUjpFDIpTj0QYsIxkq+yYlnlsVFMwVU6C5BbKWUnYxwldWXijP/esmIUDV0/O0XYTljHAYSAA5Yzlr0cBt8pOLyUpURCPv0WkrIfZEO1rWHiboxJWziN2cu1cDItRWCjgt2MprPC0JDC0W+kcVuTD0hj2rspgjY6ow8DRAGo6B+SieJujEbQcv6ibF14jT56/Rs2XJC3Pic9go3h91sIB7YQiXgrMqKdsxGm4GfjI4IV/LWuuJ1jXXO2aAEkfeJujX3Wc/EXQxVG0+pGjKLatKerKox3MzfKImL+tdYRpbHSdPNKFSf2dMPkxMiia80nLFgZaeJujF0vdsA9//EIyiyjUgcM7n9N4i3JuoovQLm2VxRQOXVNXcNX1xmryjt4aQ1fyazJUj41/13ibo191nPxJSiJxuNjXYe/wj1FwzibEf35LkQ7uEjhO2fIvmeMYbxXwSEI6eFR4m6MSVs4jdntZwIKNEW9J4ahnpyGvTWI0X+iHl4VbjZXMvGjk7meSX4UmdSX2OUaASpcAxXiboxJWzh/qERn6oVt2Zz9SD+iXlg3d44mG0Zqc8QY0WZ/8JptWiTMHybCqFkibKx91nPxF0MYCLumtsrJOke1Lm1Z6bOAq+8ysB4H193CCHw5lFV9cgNxASJsq0lOqRLgcDSEsfUvOiBTQ2Caz1CzM/89kmvxmFELaT98LToEVrKhz9G4PDPKASJsrH3Wc/EkyvQF4/RarbHW+x/d4oeQ61tiloYYCte5LCVGGsFLtekZMHGBImyrSU6pITqDjAjgaGde60TtKrut4JuGty9cTc8vGoAcOIQWuUIIRsOO4SJsq0bQcv1Ioh5QFerK7XjFKLjOP38Y8n9CwnPUkfwfVvjtma0w6y+Sh03XYWEegSJsrH3Wc/EXQs5K49vaaZZN77owhRCwre/8kt9+dRqWblqcm3CviNWUfK55ImyrSUUT9wRRY40fbtpsmnBxDFGqp5H/HAFBuhQj8t8jyafn2FI93/L/+WkibKx91nPxF701+I8nyEAFDSoxguGy4k+xlt5a2F8iYun6YTbn2gUgEGmmQQEibKtJTqkhOfNg7R0/sbE8vpTuE3U2BiHbMN+EiRww5jHWMjgCnd2BImyrRtBy/qJskYTAh/vbSiIwhPfHDJl5sMrX/6noXyxHmrsSDqf3qWlEXRkibKx91nPxJDsZ/43bl/5Lp1nJgDy9ZpSKuD9gWk+RjqgUqkUfMBMZeJ7I7F2zf5Grif9sJyJitowEogz9AFP/wHl0YoUKCnkgBKr9C0Gxad8zF3ueiC66Yr+p0gQ9+oiLKqEyc7opc0+TbVbn6dUiHYyljc+ZzeIuumLBNzyovP8GUXmf9adsAIeARTCgb3LTmIQl+XnZH2x2umK1twaKCbL6WbZJD5OFtZulJD46CP+LTSQG7TPQlKsOumK/qdE+N5Z/s5FZo1AGbFv/3djAJa8DZZkSJXNyCRltnO67YtTea5NXW6w+dbAC6E6V6dlGFo8kwLNaSk3vhxXqGNkdgc0lopFjrdRdf6TlaRnEtvAara0lLp0tofigNLtsqaRP8iK0=", "base64");

function findOnPath(name, env, platform) {
  if (platform === "win32") return "";
  for (const dir of String(env?.PATH || "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    try { accessSync(candidate, fsConstants.X_OK); return candidate; } catch { /* not here, try the next PATH entry */ }
  }
  return "";
}

/**
 * Detect the ffmpeg binary. Detection only: nothing is downloaded or started.
 * @param {{ffmpegPath?: string, env?: object, platform?: string}} [options] `ffmpegPath` wins over `PATH`.
 * @returns {{available: boolean, path: string, source: "config"|"path"|"none"}} Result; `path` is empty when not available.
 */
export function detectFfmpeg(options = {}) {
  const platform = options.platform || process.platform;
  const name = platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  if (options.ffmpegPath) {
    try {
      if (!isAbsolute(options.ffmpegPath)) return { available: false, path: "", source: "none" };
      accessSync(options.ffmpegPath, fsConstants.X_OK);
      return { available: true, path: options.ffmpegPath, source: "config" };
    } catch {
      return { available: false, path: "", source: "none" };
    }
  }
  const found = platform === "win32" ? "" : findOnPath(name, options.env || process.env, platform);
  return found ? { available: true, path: found, source: "path" } : { available: false, path: "", source: "none" };
}

function resolveBinary(options) {
  const ffmpeg = options.ffmpeg || {};
  if (ffmpeg.enabled !== true) return "";
  return detectFfmpeg({ ffmpegPath: ffmpeg.path, env: options.env, platform: options.platform }).path;
}

function wrapperPrefix(options, limits) {
  const platform = options.platform || process.platform;
  const used = [];
  const prefix = [];
  if (options.wrappers === "off" || platform === "win32") return { prefix, used };
  const env = options.env || process.env;
  const prlimit = findOnPath("prlimit", env, platform);
  if (prlimit) {
    prefix.push(prlimit, `--cpu=${Math.max(1, Math.ceil(limits.timeoutMs / 1000) + 5)}`, `--as=${PRLIMIT_AS_BYTES}`);
    used.push("prlimit");
  }
  const nice = findOnPath("nice", env, platform);
  if (nice) { prefix.push(nice, "-n", "15"); used.push("nice"); }
  const ionice = findOnPath("ionice", env, platform);
  if (ionice) { prefix.push(ionice, "-c3"); used.push("ionice"); }
  return { prefix, used };
}

/**
 * Environment of the ffmpeg child: no gateway variable (API keys, tokens) and nothing else of the parent. The input is a foreign file,
 * so a decoder defect must find no secret to read.
 * @param {string} dir Private temp directory of the run (TMPDIR, HOME).
 * @param {{platform?: string}} [options]
 * @returns {Record<string, string>}
 */
export function childEnvironment(dir, options = {}) {
  if ((options.platform || process.platform) === "win32") {
    const env = { TEMP: dir, TMP: dir };
    for (const name of ["SystemRoot", "PATHEXT"]) if (process.env[name]) env[name] = process.env[name];
    return env;
  }
  return { PATH: "/usr/bin:/bin", TMPDIR: dir, HOME: dir, LANG: "C", LC_ALL: "C" };
}

function limitsOf(options) {
  const l = options.limits || {};
  return {
    timeoutMs: Number.isSafeInteger(l.timeoutMs) && l.timeoutMs > 0 ? l.timeoutMs : DEFAULT_FFMPEG_TIMEOUT_MS,
    maxInputBytes: Number.isSafeInteger(l.maxInputBytes) && l.maxInputBytes > 0 ? l.maxInputBytes : DEFAULT_FFMPEG_MAX_BYTES,
    maxOutputBytes: Number.isSafeInteger(l.maxOutputBytes) && l.maxOutputBytes > 0 ? l.maxOutputBytes : DEFAULT_FFMPEG_MAX_BYTES,
    maxAudioSeconds: Number.isSafeInteger(l.maxAudioSeconds) && l.maxAudioSeconds > 0 ? l.maxAudioSeconds : null,
    maxImagePixels: Number.isSafeInteger(l.maxImagePixels) && l.maxImagePixels > 0 ? l.maxImagePixels : null,
    maxFileBytes: Number.isSafeInteger(l.maxFileBytes) && l.maxFileBytes > 0 ? l.maxFileBytes : null,
  };
}

function classify(error, stderr, outputBytes, limits) {
  if (error?.code === "ENOENT" || error?.code === "EACCES") return "unavailable";
  if (error?.killed === true || error?.code === "ETIMEDOUT" || error?.signal === "SIGKILL" || error?.signal === "SIGTERM") return "timeout";
  // A system error of the start itself, or a full disk under the output file.
  if (typeof error?.code === "string" && /^E[A-Z0-9]+$/.test(error.code)) return "host";
  if (/No space left on device|Disk quota exceeded/i.test(stderr)) return "host";
  if (outputBytes >= limits.maxOutputBytes) return "limit";
  if (/Invalid data found|Unknown input format|Header missing|could not find codec|moov atom not found|does not contain any stream/i.test(stderr)) return "format";
  return "exit";
}

/**
 * Run ffmpeg once on a buffer with the fixed hardening described in the module header.
 * @param {Buffer} input Input file content.
 * @param {{ffmpegFormat: string, ext: string}} sniffed Result of the sniff; its ffmpeg format is forced with `-f`.
 * @param {string[]} outputArgs Fixed output arguments (codec, filters, output format), without the output path.
 * @param {string} outExt Extension of the temporary output file.
 * @param {object} options Same options as `prepareAudio`.
 * @returns {Promise<{ok: true, buffer: Buffer, hardening: string[]}|{ok: false, errorClass: string, exitCode: number|null, stderrLines: number}>}
 */
async function runFfmpeg(input, sniffed, outputArgs, outExt, options) {
  const limits = limitsOf(options);
  const binary = resolveBinary(options);
  if (!binary) return { ok: false, errorClass: "unavailable", exitCode: null, stderrLines: 0 };
  if (!sniffed?.ffmpegFormat) return { ok: false, errorClass: "format", exitCode: null, stderrLines: 0 };
  if (input.length > limits.maxInputBytes) return { ok: false, errorClass: "limit", exitCode: null, stderrLines: 0 };
  const run = options.execFile || execFileAsync;
  const { prefix, used } = wrapperPrefix(options, limits);
  let dir = "";
  try {
    const root = options.tempRoot || tmpdir();
    await mkdir(root, { recursive: true, mode: 0o700 });
    dir = await mkdtemp(join(root, "plur1bus-ffmpeg-"));
    const inPath = join(dir, `in.${sniffed.ext}`);
    const outPath = join(dir, `out.${outExt}`);
    await writeFile(inPath, input, { mode: 0o600 });
    const args = ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-threads", "1",
      "-f", sniffed.ffmpegFormat, "-i", inPath, ...outputArgs, "-fs", String(limits.maxOutputBytes), "-y", outPath];
    const command = prefix.length ? prefix[0] : binary;
    const argv = prefix.length ? [...prefix.slice(1), binary, ...args] : args;
    let failure = null;
    let stderr = "";
    try {
      const result = await run(command, argv, { shell: false, cwd: dir, env: childEnvironment(dir, options), timeout: limits.timeoutMs, killSignal: "SIGKILL", maxBuffer: 256 * 1024, windowsHide: true, encoding: "utf8" });
      stderr = typeof result?.stderr === "string" ? result.stderr : "";
    } catch (error) {
      failure = error;
      stderr = typeof error?.stderr === "string" ? error.stderr : "";
    }
    let outputBytes = 0;
    try { outputBytes = (await stat(outPath)).size; } catch { outputBytes = 0; }
    const stderrLines = stderr ? stderr.split("\n").filter(Boolean).length : 0;
    if (failure) {
      const errorClass = classify(failure, stderr, outputBytes, limits);
      const exitCode = Number.isInteger(failure.code) ? failure.code : null;
      safeDebug(options.logger, "media-transcode", `ffmpeg_${errorClass}`, { exitCode, stderrLines });
      return { ok: false, errorClass, exitCode, stderrLines };
    }
    if (outputBytes === 0) return { ok: false, errorClass: "exit", exitCode: 0, stderrLines };
    if (outputBytes >= limits.maxOutputBytes) return { ok: false, errorClass: "limit", exitCode: 0, stderrLines };
    return { ok: true, buffer: await readFile(outPath), hardening: used };
  } catch (error) {
    safeDebug(options.logger, "media-transcode", "ffmpeg_setup_failed", { code: typeof error?.code === "string" ? error.code : "error" });
    return { ok: false, errorClass: "host", exitCode: null, stderrLines: 0 };
  } finally {
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(error => safeDebug(options.logger, "media-transcode", "temp_cleanup_failed", { code: typeof error?.code === "string" ? error.code : "error" }));
    }
  }
}

const rejected = reason => ({ ok: false, state: "rejected", reason });
const noDecoder = sniffType => ({ ok: false, state: "no_decoder", reason: "no_decoder", sourceType: sniffType });
const failedRun = (run, sourceType) => run.errorClass === "unavailable"
  ? noDecoder(sourceType)
  : { ok: false, state: run.errorClass === "host" ? "failed" : "rejected", reason: run.errorClass, exitCode: run.exitCode, stderrLines: run.stderrLines, sourceType };

/**
 * Prepare an audio file for embedding: WAV 16 kHz mono with ffmpeg, otherwise only MP3, WAV and (confirmed) FLAC unchanged.
 * @param {Buffer} buffer Audio file content.
 * @param {object} [options] `ffmpeg: {enabled, path}`, `limits: {timeoutMs, maxInputBytes, maxOutputBytes, maxAudioSeconds, maxFileBytes}`,
 *   `allowFlac` (depth probe confirmed FLAC), `execFile` (injected runner), `logger`, `env`, `platform`, `tempRoot`, `wrappers: "off"`.
 * @returns {Promise<{ok: true, state: "ready", buffer: Buffer, mime: string, ext: string, transcoded: boolean, sourceType: string, hardening?: string[]}
 *   |{ok: false, state: "no_decoder"|"rejected"|"failed", reason: string}>} `no_decoder` when no usable decoder exists for this type,
 *   `failed` (reason `host`) when the machine could not run the preparation: the medium itself was not judged.
 */
export async function prepareAudio(buffer, options = {}) {
  const limits = limitsOf(options);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return rejected("empty");
  const sniffed = sniffMediaType(buffer);
  if (!sniffed || (sniffed.kind !== "audio" && sniffed.kind !== "container")) return rejected("format");
  const hasFfmpeg = Boolean(resolveBinary(options));
  if (!hasFfmpeg) {
    const direct = sniffed.type === "mp3" || sniffed.type === "wav" || (sniffed.type === "flac" && options.allowFlac === true);
    if (!direct) return noDecoder(sniffed.type);
    if (limits.maxFileBytes && buffer.length > limits.maxFileBytes) return rejected("too_large");
    // Encoders pad the last frame, and the host rounds: a second of tolerance, as `-t` below.
    if (limits.maxAudioSeconds && audioSeconds(buffer, sniffed.type) > limits.maxAudioSeconds + 1) return rejected("limit");
    return { ok: true, state: "ready", buffer, mime: sniffed.mime, ext: sniffed.ext, transcoded: false, sourceType: sniffed.type };
  }
  const seconds = limits.maxAudioSeconds;
  const limited = seconds ? { ...options, limits: { ...options.limits, maxOutputBytes: seconds * WAV_BYTES_PER_SECOND + WAV_HEADER_SLACK } } : options;
  const outputArgs = ["-vn", "-map", "0:a:0", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", ...(seconds ? ["-t", String(seconds + 1)] : []), "-f", "wav"];
  const run = await runFfmpeg(buffer, sniffed, outputArgs, "wav", limited);
  if (!run.ok) return failedRun(run, sniffed.type);
  return { ok: true, state: "ready", buffer: run.buffer, mime: "audio/wav", ext: "wav", transcoded: true, sourceType: sniffed.type, hardening: run.hardening };
}

/**
 * Prepare an image for embedding and storage: JPEG with the longest edge capped (ffmpeg), WebP and GIF to JPEG; without ffmpeg
 * only JPEG and PNG pass unchanged (no resizing).
 * @param {Buffer} buffer Image file content.
 * @param {object} [options] Like `prepareAudio`, plus `imageMaxEdgePx` (default 1024) and `limits.maxImagePixels`.
 * @returns {Promise<{ok: true, state: "ready", buffer: Buffer, mime: string, ext: string, transcoded: boolean, sourceType: string, hardening?: string[]}
 *   |{ok: false, state: "no_decoder"|"rejected"|"failed", reason: string}>} States as for `prepareAudio`.
 */
export async function prepareImage(buffer, options = {}) {
  const limits = limitsOf(options);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return rejected("empty");
  const sniffed = sniffMediaType(buffer);
  if (!sniffed || sniffed.kind !== "image") return rejected("format");
  if (limits.maxImagePixels && sniffed.width && sniffed.height && sniffed.width * sniffed.height > limits.maxImagePixels) return rejected("too_many_pixels");
  const edge = Number.isSafeInteger(options.imageMaxEdgePx) && options.imageMaxEdgePx > 0 ? options.imageMaxEdgePx : DEFAULT_IMAGE_MAX_EDGE_PX;
  const passthrough = () => limits.maxFileBytes && buffer.length > limits.maxFileBytes
    ? rejected("too_large")
    : { ok: true, state: "ready", buffer, mime: sniffed.mime, ext: sniffed.ext, transcoded: false, sourceType: sniffed.type };
  const hasFfmpeg = Boolean(resolveBinary(options));
  if (!hasFfmpeg) return sniffed.type === "jpeg" || sniffed.type === "png" ? passthrough() : noDecoder(sniffed.type);
  const fits = sniffed.width && sniffed.height && Math.max(sniffed.width, sniffed.height) <= edge;
  if ((sniffed.type === "jpeg" || sniffed.type === "png") && fits) return passthrough();
  const filter = `scale='min(${edge},iw)':'min(${edge},ih)':force_original_aspect_ratio=decrease`;
  const run = await runFfmpeg(buffer, sniffed, ["-an", "-frames:v", "1", "-vf", filter, "-q:v", "3", "-f", "mjpeg"], "jpg", options);
  if (!run.ok) return failedRun(run, sniffed.type);
  return { ok: true, state: "ready", buffer: run.buffer, mime: SNIFF_TYPES.jpeg.mime, ext: "jpg", transcoded: true, sourceType: sniffed.type, hardening: run.hardening };
}

/**
 * Depth probe for the ffmpeg path (spec 7.6): converts the fixed OGG/Opus sample to WAV 16 kHz mono and checks the result.
 * Injected by the instance probe (B1-2); starts ffmpeg only on the explicit probe call.
 * @param {object} [options] Like `prepareAudio` (`ffmpeg` must be enabled).
 * @returns {Promise<{available: boolean, path: string, oggOpusToWav: boolean, state: string, reason?: string, hardening?: string[], sample?: Buffer}>}
 *   `state` is `ogg-via-ffmpeg-ok`, `unavailable` (switch off or binary missing) or `failed` (with `reason`, never stderr).
 */
export async function probeFfmpegOggOpus(options = {}) {
  const binary = resolveBinary(options);
  if (!binary) return { available: false, path: "", oggOpusToWav: false, state: "unavailable" };
  const result = await prepareAudio(OGG_OPUS_PROBE_SAMPLE, { ...options, limits: { ...options.limits, maxAudioSeconds: 5 } });
  if (!result.ok) return { available: true, path: binary, oggOpusToWav: false, state: "failed", reason: result.reason };
  const wav = result.buffer;
  const good = wav.length > 44 && sniffMediaType(wav)?.type === "wav" && wav.readUInt16LE(22) === 1 && wav.readUInt32LE(24) === 16000;
  return good
    ? { available: true, path: binary, oggOpusToWav: true, state: "ogg-via-ffmpeg-ok", hardening: result.hardening, sample: wav }
    : { available: true, path: binary, oggOpusToWav: false, state: "failed", reason: "format" };
}
