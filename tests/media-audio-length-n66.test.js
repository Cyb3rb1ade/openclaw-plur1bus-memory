// N66-C-7: `maxAudioSeconds` also holds without ffmpeg and without a duration from the host.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { audioSeconds } from "../lib/media/sniff.js";
import { prepareAudio } from "../lib/media/transcode.js";

/** `seconds` of silence, 8 kHz mono 8 bit, with a chunk in front of the data. */
function wav(seconds, dataSize = seconds * 8000) {
  const head = Buffer.alloc(54);
  head.write("RIFF", 0); head.write("WAVEfmt ", 8); head.writeUInt32LE(16, 16);
  head.writeUInt32LE(8000, 24); head.writeUInt32LE(8000, 28);
  head.write("LIST", 36); head.writeUInt32LE(1, 40);
  head.write("data", 46); head.writeUInt32LE(dataSize, 50);
  return Buffer.concat([head, Buffer.alloc(seconds * 8000)]);
}
/** Frames of 128 and 64 kbit/s in turn (MPEG 1, 48 kHz: 24 ms each) behind an ID3 tag. */
function mp3(seconds) {
  const frame = (bitrate, bytes) => { const out = Buffer.alloc(bytes); out.set([0xff, 0xfb, (bitrate << 4) | 4, 0]); return out; };
  const pair = Buffer.concat([frame(9, 384), frame(5, 192)]);
  return Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 3, 1, 2, 3]), ...Array(Math.round(seconds / 0.048)).fill(pair)]);
}
function flac(seconds) {
  const out = Buffer.alloc(42);
  out.write("fLaC", 0); out[7] = 34;
  out[18] = 48_000 >> 12; out[19] = (48_000 >> 4) & 255; out[20] = (48_000 & 15) << 4;
  out.writeUInt32BE(seconds * 48_000, 22);
  return out;
}
const limits = { maxAudioSeconds: 60 };

describe("N66-C-7 the length of audio without ffmpeg", () => {
  for (const [type, make] of Object.entries({ wav, mp3, flac })) it(type, async () => {
    assert.ok(Math.abs(audioSeconds(make(48), type) - 48) < 0.01);
    assert.equal((await prepareAudio(make(60), { limits, allowFlac: true })).ok, true);
    // Not the whole result: on a mismatch assert would diff the audio buffer, which takes tens of GB.
    const { ok, state, reason } = await prepareAudio(make(72), { limits, allowFlac: true });
    assert.deepEqual({ ok, state, reason }, { ok: false, state: "rejected", reason: "limit" });
    assert.equal((await prepareAudio(make(72), { allowFlac: true })).ok, true);
  });
  it("a streamed WAV without a size counts by its bytes", async () => {
    assert.equal((await prepareAudio(wav(72, 0xffffffff), { limits })).reason, "limit");
    assert.equal((await prepareAudio(wav(48, 0), { limits })).ok, true);
  });
  it("a file that does not tell passes as before", async () => {
    assert.equal((await prepareAudio(Buffer.from("RIFF\0\0\0\0WAVE"), { limits })).ok, true);
  });
});
