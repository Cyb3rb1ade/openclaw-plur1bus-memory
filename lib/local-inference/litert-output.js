/**
 * lib/local-inference/litert-output.js: the filter for the output of the managed LiteRT-LM server (spec v2 7.3 step 7).
 *
 * LiteRT-LM prints, after every failed inference, the whole request (user message, descriptions, transcripts and base64 media) to
 * stdout and stderr. Nothing of that may be stored or logged. The order is fixed: assemble lines across chunk boundaries, discard,
 * redact, truncate. Discarded lines are only counted. The status shows classes and counts, never buffer content; the buffer itself
 * is readable in tests only. Only loaded for the media slot.
 */

/** A line above this size is never stored; the rest of it is skipped up to the next newline. */
export const MAX_LINE_BYTES = 8 * 1024;
/** A stored line is cut to this many characters (after redaction). */
export const MAX_STORED_CHARS = 200;
/** Upper bound of the ring buffer in characters. */
export const MAX_BUFFER_CHARS = 64 * 1024;

const BASE64_RUN = /[A-Za-z0-9+/=_-]{64,}/g;
const INFERENCE_ERROR = /Error during inference|with prompt/;
const TRACEBACK = /^(?:Traceback\b|\s+\S|[A-Za-z_][\w.]*(?:Error|Exception)\b)/;

/**
 * Redact base64-like runs and cut: runs are replaced first, the cut comes second (cutting first would leave a rest of a run).
 * @param {string} line One complete line.
 * @returns {string} The storable text, at most MAX_STORED_CHARS characters.
 */
export function redactLine(line) {
  const redacted = line.replace(BASE64_RUN, run => `[b64 ${run.length} Zeichen]`);
  return redacted.length > MAX_STORED_CHARS ? redacted.slice(0, MAX_STORED_CHARS) : redacted;
}

/**
 * Create one output filter (one per stream).
 * @returns {{write: (chunk: string|Uint8Array) => void, end: () => void, counts: () => {lines: number, inference_error: number,
 *   traceback: number, overlong: number}, bufferForTest: () => string[]}} counts is what a status may show.
 */
export function createLitertOutputFilter() {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const stored = [];
  let storedChars = 0;
  let rest = "";
  let skipping = false;
  let afterError = false;
  const stats = { lines: 0, inference_error: 0, traceback: 0, overlong: 0 };

  function keep(text) {
    stored.push(text);
    storedChars += text.length;
    while (storedChars > MAX_BUFFER_CHARS && stored.length > 1) storedChars -= stored.shift().length;
  }

  function line(text) {
    stats.lines++;
    if (Buffer.byteLength(text) > MAX_LINE_BYTES) {
      stats.overlong++;
      afterError = false;
      return;
    }
    if (INFERENCE_ERROR.test(text)) {
      stats.inference_error++;
      afterError = true;
      return;
    }
    if (TRACEBACK.test(text) && (afterError || /^Traceback\b/.test(text))) {
      stats.traceback++;
      afterError = true;
      return;
    }
    afterError = false;
    if (text.trim()) keep(redactLine(text));
  }

  function feed(text) {
    let from = 0;
    for (;;) {
      const newline = text.indexOf("\n", from);
      if (newline === -1) break;
      const part = text.slice(from, newline).replace(/\r$/, "");
      if (skipping) {
        skipping = false;
      } else {
        line(rest + part);
      }
      rest = "";
      from = newline + 1;
    }
    if (skipping) return;
    rest += text.slice(from);
    // A line without a newline that is already too large is dropped now, so a large base64 run never sits in memory.
    if (rest.length > MAX_LINE_BYTES) {
      stats.lines++;
      stats.overlong++;
      afterError = false;
      rest = "";
      skipping = true;
    }
  }

  return {
    /** Add a chunk of the stream. */
    write(chunk) {
      feed(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true }));
    },
    /** The stream ended: the last line without a newline counts like any other. */
    end() {
      if (!skipping && rest) line(rest);
      rest = "";
      skipping = false;
    },
    /** @returns {{lines: number, inference_error: number, traceback: number, overlong: number}} Counts only. */
    counts: () => ({ ...stats }),
    /** @returns {string[]} The redacted, truncated lines. For tests only: nothing in the plugin reads it. */
    bufferForTest: () => [...stored],
  };
}
