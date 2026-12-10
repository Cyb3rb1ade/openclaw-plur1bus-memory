/**
 * lib/local-inference/media-probe-data.js: the fixed media constants of the media probe (spec v2 7.6, 7.7).
 *
 * The probe sends only these constants, never a user medium. The image is a 48x48 JPEG (JPEG is the format the endpoint accepts,
 * WebP is refused); the WAV is generated from a formula (16 kHz, mono, 16 bit, 0.5 s, 440 Hz). OGG/Opus is never sent to an endpoint
 * (LiteRT-LM refuses it); the ffmpeg depth probe takes its OGG/Opus sample from the media transcode module. Only loaded by the media paths.
 */

/** 48x48 JPEG test pattern, base64 (1,025 bytes). */
export const MEDIA_PROBE_JPEG_BASE64 = "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgKCgsKCw0NDQ0NDRAPEBAQEBAQEBAQEBASEhIVFRUSEhIQEBISFBQVFRcXFxUVFRUXFxkZGR4eHBwjIyQrKzP/xACZAAACAwEBAQAAAAAAAAAAAAAFBgcDBAgAAgEBAAMBAQAAAAAAAAAAAAAABAAFBgMCEAABAgUABQgKAwEAAAAAAAACAQMAExESBAUhUTEUQTOjQlQiIxWCYtGyMtMGFtI0olKhUxEAAgADBgMECAcBAAAAAAAAAgEREgMhIgATBAUxFEEygiMVYlJRsUPCBgczgXNysmElNP/AABEIADAAMAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AIuJcx3JcaY12jetbEEBQUUiIzoIim0lROSGHjtOTZUzvWTa249kulZky2XZ611K6t8ZccgPzJiycbnCGLFVEngZJDcEVTrWcid7+qLSD97Xl3BSvG57g7lvlcRNl3b75XV5ymu2Knd91qbhWRVKSIUbkA3mZY1UJMkyauqwXARV3tYt9z2nT1qrGuSqZTryzCmmxOGWKYnAjgmoNv0Xj7d+pfqBgkE8qiqiEnhYyoQruUSFpUVF2osRbjhlZRqDSXKgkZVsEREUqpERUERTaSonJEh5RWJgNDaw4BuHaS1kI46hN3qqLuTWtddN6Qv4JzB0sw5ZlvOuMuS2yomUjL5G9KIUT4hqooKXKmsR1R12XUnt9HUnpRGgzdFFleHFKqQIyQSpiIkztNJLrC3B6mnAqqBk2reNtuXPJHjNG72OPSNmLJmmJsqvelza+BZLpWZM5uz1rqV1b4Lvac03jkguP2qooSeHjkhCW4hIQUSRdqKqRsva8s4GV4/P8Fet8riJsq/ffK6vOU12xgyysHR7QW47rZuHYZVRhHHUJuYSou5KKtyVRPiSFBu2rrmhNlYdQVEitEQZKsr5OQmkrBIfYbxN90lLV06RagnXdNNhm+JKzOmJU1OoIoXneFuW0eqT879lz0fdSLIrzv2XPR91Isga/Dp/tXuWJ9Rf9Z/raj+awThOhxhOiz2j43c+bAD6YJwSgbBKHn0x43X4Pf8Alx7LxH3XzIQqi0otRTqonKsFfItJ9n6Rr841xJUYHU6+rRVNCIOxq1PpD2EsP+4ReVVNFUo3nqS1ZHmWpMXSd2WWHbfGPTCZ9qac7H02P82IpkubP9T2x2rHHUa/7e/7vmXM3MjlZcq7HMzozTz+qoQhgeq8OSHWPH8sEfK83/l/Nv8AKGD7d0v2bpWfmQbiSo1ur2+jSkgVS2PFj/Xo4P8AXpPZPL+Xv53MzZt6EmTCEknrOMY4/9k=";

const WAV_RATE = 16_000;
const WAV_SECONDS = 0.5;
const WAV_HERTZ = 440;
let wavCache = null;

/**
 * The WAV constant: 16 kHz, mono, 16-bit PCM, 0.5 s sine. Built once and kept.
 * @returns {Buffer} A canonical 44-byte-header RIFF/WAVE file.
 */
export function mediaProbeWav() {
  if (wavCache) return wavCache;
  const samples = Math.round(WAV_RATE * WAV_SECONDS);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * WAV_HERTZ * i) / WAV_RATE) * 12_000), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(WAV_RATE, 24);
  header.writeUInt32LE(WAV_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  wavCache = Buffer.concat([header, data]);
  return wavCache;
}

/** @returns {Buffer} The JPEG constant. */
export function mediaProbeJpeg() {
  return Buffer.from(MEDIA_PROBE_JPEG_BASE64, "base64");
}
