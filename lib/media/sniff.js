/**
 * lib/media/sniff.js: type detection of media files by magic bytes (spec v2 5.2 and 9.3).
 *
 * The type never comes from a file name, a MIME header or a host hint: inputs are foreign files (for example from Telegram).
 * Pure functions, no file access, no import of other modules. The result names the ffmpeg input format (`ffmpegFormat`) that
 * `lib/media/transcode.js` forces with `-f`; a type without such a mapping is never passed to ffmpeg.
 */

/** Types the sniffer knows, with kind, MIME type, file extension and the forced ffmpeg input format. */
export const SNIFF_TYPES = Object.freeze({
  jpeg: Object.freeze({ kind: "image", mime: "image/jpeg", ext: "jpg", ffmpegFormat: "jpeg_pipe" }),
  png: Object.freeze({ kind: "image", mime: "image/png", ext: "png", ffmpegFormat: "png_pipe" }),
  webp: Object.freeze({ kind: "image", mime: "image/webp", ext: "webp", ffmpegFormat: "webp_pipe" }),
  gif: Object.freeze({ kind: "image", mime: "image/gif", ext: "gif", ffmpegFormat: "gif" }),
  "ogg-opus": Object.freeze({ kind: "audio", mime: "audio/ogg", ext: "ogg", ffmpegFormat: "ogg" }),
  "ogg-vorbis": Object.freeze({ kind: "audio", mime: "audio/ogg", ext: "ogg", ffmpegFormat: "ogg" }),
  mp3: Object.freeze({ kind: "audio", mime: "audio/mpeg", ext: "mp3", ffmpegFormat: "mp3" }),
  wav: Object.freeze({ kind: "audio", mime: "audio/wav", ext: "wav", ffmpegFormat: "wav" }),
  flac: Object.freeze({ kind: "audio", mime: "audio/flac", ext: "flac", ffmpegFormat: "flac" }),
  mp4: Object.freeze({ kind: "container", mime: "video/mp4", ext: "mp4", ffmpegFormat: "mov" }),
});

const ascii = (buf, start, end) => buf.toString("latin1", start, end);

function sniffOgg(buf) {
  if (buf.length < 28) return "ogg-unknown";
  const segments = buf[26];
  const first = 27 + segments;
  if (buf.length < first + 8) return "ogg-unknown";
  const head = ascii(buf, first, first + 8);
  if (head === "OpusHead") return "ogg-opus";
  if (head.startsWith("\u0001vorbis")) return "ogg-vorbis";
  return "ogg-unknown";
}

function isMp3Frame(buf, at) {
  if (buf.length < at + 4 || buf[at] !== 0xff || (buf[at + 1] & 0xe0) !== 0xe0) return false;
  const version = (buf[at + 1] >> 3) & 3;
  const layer = (buf[at + 1] >> 1) & 3;
  const bitrate = (buf[at + 2] >> 4) & 15;
  const rate = (buf[at + 2] >> 2) & 3;
  return version !== 1 && layer === 1 && bitrate !== 0 && bitrate !== 15 && rate !== 3;
}

function id3Size(buf) {
  if (buf.length < 10) return -1;
  const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
  return 10 + size;
}

function pngSize(buf) {
  if (buf.length >= 24 && ascii(buf, 12, 16) === "IHDR") return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  return null;
}

function jpegSize(buf) {
  let at = 2;
  while (at + 9 < buf.length) {
    if (buf[at] !== 0xff) { at += 1; continue; }
    const marker = buf[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { at += 2; continue; }
    const length = buf.readUInt16BE(at + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(at + 5), width: buf.readUInt16BE(at + 7) };
    }
    if (length < 2) return null;
    at += 2 + length;
  }
  return null;
}

function webpSize(buf) {
  if (buf.length < 30) return null;
  const chunk = ascii(buf, 12, 16);
  if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  if (chunk === "VP8L" && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  return null;
}

function gifSize(buf) {
  return buf.length >= 10 ? { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) } : null;
}

/**
 * Determine the media type from the first bytes of a file.
 * @param {Buffer|Uint8Array} input File content (at least the first 64 bytes; image sizes need the header segments).
 * @returns {{type: string, kind: "image"|"audio"|"container", mime: string, ext: string, ffmpegFormat: string, width?: number, height?: number}|null}
 *   The detected type, or null for anything unknown (including OGG with an unknown codec and empty input). Width and height
 *   are set for images whose header could be read.
 */
export function sniffMediaType(input) {
  if (!input || typeof input.length !== "number" || input.length < 4) return null;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.length);
  let type = null;
  let size = null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) { type = "jpeg"; size = jpegSize(buf); }
  else if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) { type = "png"; size = pngSize(buf); }
  else if (buf.length >= 12 && ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 12) === "WEBP") { type = "webp"; size = webpSize(buf); }
  else if (buf.length >= 12 && ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 12) === "WAVE") type = "wav";
  else if (ascii(buf, 0, 6) === "GIF87a" || ascii(buf, 0, 6) === "GIF89a") { type = "gif"; size = gifSize(buf); }
  else if (ascii(buf, 0, 4) === "OggS") {
    const ogg = sniffOgg(buf);
    if (ogg === "ogg-unknown") return null;
    type = ogg;
  } else if (ascii(buf, 0, 4) === "fLaC") type = "flac";
  else if (buf.length >= 12 && ascii(buf, 4, 8) === "ftyp") type = "mp4";
  else if (ascii(buf, 0, 3) === "ID3") {
    const next = id3Size(buf);
    if (next < 0 || next + 4 > buf.length || isMp3Frame(buf, next)) type = "mp3";
  } else if (isMp3Frame(buf, 0)) type = "mp3";
  if (!type) return null;
  const info = { type, ...SNIFF_TYPES[type] };
  if (size && size.width > 0 && size.height > 0) { info.width = size.width; info.height = size.height; }
  return info;
}

const MP3_KBPS = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

/** Sum of the frames (layer III), so a variable bitrate and missing or wrong tags do not matter. */
function mp3Seconds(buf) {
  let seconds = 0;
  let at = ascii(buf, 0, 3) === "ID3" ? Math.max(0, id3Size(buf)) : 0;
  while (at + 4 <= buf.length) {
    if (!isMp3Frame(buf, at)) { at += 1; continue; }
    const version = (buf[at + 1] >> 3) & 3; // 3: MPEG 1, 2: MPEG 2, 0: MPEG 2.5
    const kbps = MP3_KBPS[version === 3 ? 1 : 2][buf[at + 2] >> 4];
    const rate = [44_100, 48_000, 32_000][(buf[at + 2] >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const samples = version === 3 ? 1152 : 576;
    seconds += samples / rate;
    at += Math.floor((samples / 8 * kbps * 1000) / rate) + ((buf[at + 2] >> 1) & 1);
  }
  return seconds;
}

function wavSeconds(buf) {
  let byteRate = 0;
  for (let at = 12; at + 8 <= buf.length;) {
    const size = buf.readUInt32LE(at + 4);
    const chunk = ascii(buf, at, at + 4);
    if (chunk === "fmt " && at + 20 <= buf.length) byteRate = buf.readUInt32LE(at + 16);
    // A recording that was streamed names no real size, so the file counts.
    if (chunk === "data") return byteRate > 0 ? Math.min(size || Infinity, buf.length - at - 8) / byteRate : 0;
    at += 8 + size + (size % 2);
  }
  return 0;
}

/**
 * Playing time of an audio file, read from the file itself.
 * @param {Buffer} buf
 * @param {string} type Type from `sniffMediaType`.
 * @returns {number} Seconds, 0 if the file does not tell or the type is not mp3, wav or flac.
 */
export function audioSeconds(buf, type) {
  if (type === "mp3") return mp3Seconds(buf);
  if (type === "wav") return wavSeconds(buf);
  if (type !== "flac" || buf.length < 26) return 0;
  const rate = (buf[18] << 12) | (buf[19] << 4) | (buf[20] >> 4);
  return rate > 0 ? ((buf[21] & 15) * 2 ** 32 + buf.readUInt32BE(22)) / rate : 0;
}
