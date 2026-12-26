// Spec-driven two-phase Markdown visibility scanner for Obsidian notes.
// Normative specification: docs/obsidian-visible-markdown.md (CommonMark 0.31.2
// + GFM task lists + Obsidian `%%` comments, rules P1–P9, decisions SF-1–SF-8).

const HTML_TYPE1_START_RE = /^<(?:pre|script|style|textarea)(?:[ \t>]|$)/i;
const HTML_TYPE1_END_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_TYPE4_START_RE = /^<![A-Za-z]/;
const HTML_TYPE6_START_RE = /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|$|\/?>)/i;
const ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/;
const SETEXT_UNDERLINE_RE = /^(?:=+|-+)[ \t]*$/;
const ORDERED_LIST_RE = /^(\d{1,9})([.)])/;
const INLINE_CODE_PRE_CLOSE_RE = /<\/(code|pre)[ \t\n]*>/gi;

const ASCII_PUNCTUATION = new Set(Array.from("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~", ch => ch.charCodeAt(0)));

/**
 * Normalize Markdown line boundaries (strip leading UTF-8 BOM and unify CRLF/CR to LF).
 *
 * @param {string} content
 * @returns {string}
 */
export function normalizedMarkdown(content) {
  return String(content || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function isAsciiPunctuation(code) {
  return ASCII_PUNCTUATION.has(code);
}

function isAsciiLetter(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code) {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
}

function isAttrNameStart(code) {
  return isAsciiLetter(code) || code === 95 || code === 58;
}

function isAttrNameChar(code) {
  return isAttrNameStart(code) || (code >= 48 && code <= 57) || code === 46 || code === 45;
}

function isSpaceOrTab(code) {
  return code === 32 || code === 9;
}

function isTagWhitespace(code, allowNewline) {
  return code === 32 || code === 9 || (allowNewline && code === 10);
}

function isUnquotedAttrValueChar(code) {
  return code !== 32 && code !== 9 && code !== 10 && code !== 34 && code !== 39
    && code !== 61 && code !== 60 && code !== 62 && code !== 96;
}

// CommonMark 0.31.2 §6.6 open tag parser (linear time, no regex backtracking).
function parseOpenTag(str, start, allowNewline) {
  const len = str.length;
  if (start + 2 >= len || str.charCodeAt(start) !== 60) return null;
  let pos = start + 1;
  if (!isAsciiLetter(str.charCodeAt(pos))) return null;
  const nameStart = pos;
  pos += 1;
  while (pos < len && isTagNameChar(str.charCodeAt(pos))) pos += 1;
  const tagName = str.slice(nameStart, pos);

  while (pos < len) {
    const wsStart = pos;
    while (pos < len && isTagWhitespace(str.charCodeAt(pos), allowNewline)) pos += 1;
    const hadWs = pos > wsStart;
    if (pos >= len) return null;
    const ch = str.charCodeAt(pos);
    if (ch === 62) return { tagName, end: pos + 1, selfClosing: false };
    if (ch === 47 && pos + 1 < len && str.charCodeAt(pos + 1) === 62) {
      return { tagName, end: pos + 2, selfClosing: true };
    }
    if (!hadWs || !isAttrNameStart(ch)) return null;
    pos += 1;
    while (pos < len && isAttrNameChar(str.charCodeAt(pos))) pos += 1;

    const afterName = pos;
    while (pos < len && isTagWhitespace(str.charCodeAt(pos), allowNewline)) pos += 1;
    if (pos < len && str.charCodeAt(pos) === 61) {
      pos += 1;
      while (pos < len && isTagWhitespace(str.charCodeAt(pos), allowNewline)) pos += 1;
      if (pos >= len) return null;
      const q = str.charCodeAt(pos);
      if (q === 34 || q === 39) {
        pos += 1;
        while (pos < len && str.charCodeAt(pos) !== q) {
          if (!allowNewline && str.charCodeAt(pos) === 10) return null;
          pos += 1;
        }
        if (pos >= len) return null;
        pos += 1;
      } else {
        const valStart = pos;
        while (pos < len && isUnquotedAttrValueChar(str.charCodeAt(pos))) pos += 1;
        if (pos === valStart) return null;
      }
    } else {
      pos = afterName;
    }
  }
  return null;
}

// CommonMark 0.31.2 §6.6 open tag parser for multi-line passages and plain `<code>`/`<pre>` tags
// using CloserIndex quote lookup + memoization so repeated unclosed quotes stay O(N).
function parseIndexedOpenTag(joined, start, idx, failedPlainAfterQuote, codeOnly) {
  const len = joined.length;
  if (start + 2 >= len || joined.charCodeAt(start) !== 60) return null;
  let pos = start + 1;
  if (!isAsciiLetter(joined.charCodeAt(pos))) return null;
  const nameStart = pos;
  pos += 1;
  while (pos < len && isTagNameChar(joined.charCodeAt(pos))) pos += 1;
  const lower = joined.slice(nameStart, pos).toLowerCase();
  if (codeOnly && lower !== "code" && lower !== "pre") return null;
  const isPre = lower === "pre";

  const closedQuotes = [];
  const failAndMemo = () => {
    for (let k = 0; k < closedQuotes.length; k += 1) failedPlainAfterQuote.add(closedQuotes[k]);
    return null;
  };

  while (pos < len) {
    const wsStart = pos;
    while (pos < len && isTagWhitespace(joined.charCodeAt(pos), true)) pos += 1;
    const hadWs = pos > wsStart;
    if (pos >= len) return failAndMemo();
    const ch = joined.charCodeAt(pos);
    if (ch === 62) return { isPre, end: pos + 1, selfClosing: false };
    if (ch === 47 && pos + 1 < len && joined.charCodeAt(pos + 1) === 62) {
      return { isPre, end: pos + 2, selfClosing: true };
    }
    if (!hadWs || !isAttrNameStart(ch)) return failAndMemo();
    pos += 1;
    while (pos < len && isAttrNameChar(joined.charCodeAt(pos))) pos += 1;

    const afterName = pos;
    while (pos < len && isTagWhitespace(joined.charCodeAt(pos), true)) pos += 1;
    if (pos < len && joined.charCodeAt(pos) === 61) {
      pos += 1;
      while (pos < len && isTagWhitespace(joined.charCodeAt(pos), true)) pos += 1;
      if (pos >= len) {
        return failAndMemo();
      }
      const q = joined.charCodeAt(pos);
      if (q === 34 || q === 39) {
        const nextQ = idx.findQuote(pos);
        if (nextQ === -1) {
          return failAndMemo();
        }
        if (failedPlainAfterQuote.has(nextQ)) return null;
        closedQuotes.push(nextQ);
        pos = nextQ + 1;
      } else {
        const valStart = pos;
        while (pos < len && isUnquotedAttrValueChar(joined.charCodeAt(pos))) pos += 1;
        if (pos === valStart) return failAndMemo();
      }
    } else {
      pos = afterName;
    }
  }
  return failAndMemo();
}

// CommonMark 0.31.2 §6.6 closing tag parser (linear time).
function parseCloseTag(str, start, allowNewline) {
  const len = str.length;
  if (start + 3 >= len || str.charCodeAt(start) !== 60 || str.charCodeAt(start + 1) !== 47) return null;
  let pos = start + 2;
  if (!isAsciiLetter(str.charCodeAt(pos))) return null;
  const nameStart = pos;
  pos += 1;
  while (pos < len && isTagNameChar(str.charCodeAt(pos))) pos += 1;
  const tagName = str.slice(nameStart, pos);
  while (pos < len && isTagWhitespace(str.charCodeAt(pos), allowNewline)) pos += 1;
  if (pos >= len || str.charCodeAt(pos) !== 62) return null;
  return { tagName, end: pos + 1 };
}

function isOnlySpaceOrTab(str, from) {
  for (let i = from; i < str.length; i += 1) {
    if (!isSpaceOrTab(str.charCodeAt(i))) return false;
  }
  return true;
}

// Mask literal angle brackets only in the probe, never in the evidence.
function passageProbe(parts) {
  // A null part contributes no output to join(""), but terminates the
  // current raw tag probe. Never parse markup assembled across a cut.
  const chunks = [];
  let current = [];
  for (const part of parts) {
    if (part === null) {
      chunks.push(passageLines(current.join("")).join("\n"));
      current = [];
    } else if (typeof part === "object") {
      current.push(part.raw);
    } else {
      current.push(part === "\\<" || part.startsWith("`")
        ? part.replaceAll("<", " ") : part);
    }
  }
  chunks.push(passageLines(current.join("")).join("\n"));
  return chunks.join("");
}

// Keep line boundaries while ignoring complete HTML tags in the same leaf.
// The indexed parser memoizes failed quotes even for malformed multi-line tags.
function passageLines(text) {
  if (!text.includes("<")) return text.split("\n");
  const idx = buildCloserIndex(text);
  const failed = new Set();
  const visible = [];
  let start = 0;
  let next = text.indexOf("<");
  while (next >= 0) {
    const tag = parseIndexedOpenTag(text, next, idx, failed, false) || parseCloseTag(text, next, true);
    if (tag) {
      visible.push(text.slice(start, next), text.slice(next, tag.end).replace(/[^\n]/g, ""));
      start = tag.end;
    }
    next = text.indexOf("<", tag ? tag.end : next + 1);
  }
  visible.push(text.slice(start));
  // Remaining angles are literal. A removed tag cannot form another tag.
  return visible.join("").replaceAll("<", " ").split("\n");
}

export function hasPassageText(text, parts) {
  if (text.includes("<")) text = parts ? passageProbe(parts) : passageLines(text).join("\n");
  return /[\p{L}\p{N}]/u.test(text);
}

function isHtmlType7Line(rest) {
  const open = parseOpenTag(rest, 0, false);
  if (open) {
    if (/^(?:pre|script|style|textarea)$/i.test(open.tagName)) return false;
    return isOnlySpaceOrTab(rest, open.end);
  }
  const close = parseCloseTag(rest, 0, false);
  if (close) return isOnlySpaceOrTab(rest, close.end);
  return false;
}

function matchHtmlBlockStart(rest, allowType7) {
  if (rest.charCodeAt(0) !== 60) return 0;
  if (HTML_TYPE1_START_RE.test(rest)) return 1;
  if (rest.startsWith("<!--")) return 2;
  if (rest.startsWith("<?")) return 3;
  if (HTML_TYPE4_START_RE.test(rest)) return 4;
  if (rest.startsWith("<![CDATA[")) return 5;
  if (HTML_TYPE6_START_RE.test(rest)) return 6;
  if (allowType7 && isHtmlType7Line(rest)) return 7;
  return 0;
}

function matchesHtmlBlockEnd(type, text) {
  if (type === 1) return HTML_TYPE1_END_RE.test(text);
  if (type === 2) return text.includes("-->");
  if (type === 3) return text.includes("?>");
  if (type === 4) return text.includes(">");
  if (type === 5) return text.includes("]]>");
  return false;
}

// CommonMark 0.31.2 §4.1 thematic break: >= 3 identical *, -, or _ with optional spaces/tabs.
function isThematicBreak(cur, start) {
  // All markers up to the first mismatch were identical. No suffix
  // starting in that run can be a thematic break either.
  if (start < cur.thematicMismatch) return false;
  const rest = cur.text.slice(start);
  const first = rest.charCodeAt(0);
  if (first !== 42 && first !== 45 && first !== 95) return false;
  let count = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest.charCodeAt(i);
    if (ch === first) count += 1;
    else if (!isSpaceOrTab(ch)) {
      cur.thematicMismatch = start + i;
      return false;
    }
  }
  return count >= 3;
}

// CommonMark 0.31.2 §4.5 fenced code opener (backtick fence rejects backticks in info string).
function matchFenceOpen(rest) {
  const first = rest.charCodeAt(0);
  if (first !== 96 && first !== 126) return null;
  let len = 0;
  while (len < rest.length && rest.charCodeAt(len) === first) len += 1;
  if (len < 3) return null;
  if (first === 96 && rest.indexOf("`", len) !== -1) return null;
  return { char: rest[0], length: len };
}

function isFenceClose(rest, fenceChar, fenceLength) {
  const code = fenceChar.charCodeAt(0);
  let len = 0;
  while (len < rest.length && rest.charCodeAt(len) === code) len += 1;
  if (len < fenceLength) return false;
  return isOnlySpaceOrTab(rest, len);
}

// Line cursor with CommonMark §2.2 4-column tab expansion, partial tab tracking,
// and carried indent preserved across excised `%% ... %%` comments (P4, Class 3).
function createCursor(text, rawLineIdx, rawColOffset = 0, baseColumn = 0, carryIndent = 0) {
  return {
    text,
    rawLineIdx,
    rawColOffset,
    index: 0,
    column: baseColumn,
    carryIndent,
    partiallyConsumedTab: false,
    thematicMismatch: 0,
    indentEnd: null,
  };
}

function peekIndent(cur) {
  // A list item consumes only part of the whitespace run. Its endpoint
  // stays at the same absolute column, including partially consumed tabs.
  const end = cur.indentEnd;
  if (end && cur.index <= end.nextIndex) {
    return { ...end, indent: end.nextColumn - cur.column };
  }
  let idx = cur.index;
  let col = cur.column + cur.carryIndent;
  if (cur.partiallyConsumedTab) {
    col += 4 - (col % 4);
    idx += 1;
  }
  const len = cur.text.length;
  while (idx < len) {
    const ch = cur.text.charCodeAt(idx);
    if (ch === 32) {
      col += 1;
      idx += 1;
    } else if (ch === 9) {
      col += 4 - (col % 4);
      idx += 1;
    } else {
      break;
    }
  }
  cur.indentEnd = {
    indent: col - cur.column,
    nextIndex: idx,
    nextColumn: col,
    isBlank: idx >= len,
  };
  return cur.indentEnd;
}

// Skip a tab already emitted as the quote marker's optional space.
function markerSpacing(cur, peek) {
  const start = cur.markerStart ?? (cur.index + (cur.partiallyConsumedTab ? 1 : 0));
  cur.markerStart = undefined;
  return cur.text.slice(start, peek.nextIndex);
}

function advanceToNextNonSpace(cur, peek) {
  cur.index = peek.nextIndex;
  cur.column = peek.nextColumn;
  cur.carryIndent = 0;
  cur.partiallyConsumedTab = false;
}

function advanceColumns(cur, count) {
  let rem = count;
  if (cur.carryIndent > 0) {
    const take = Math.min(cur.carryIndent, rem);
    cur.carryIndent -= take;
    cur.column += take;
    rem -= take;
  }
  while (rem > 0 && cur.index < cur.text.length) {
    const ch = cur.text.charCodeAt(cur.index);
    if (ch === 9) {
      const charsToTab = 4 - (cur.column % 4);
      if (charsToTab > rem) {
        cur.partiallyConsumedTab = true;
        cur.column += rem;
        rem = 0;
      } else {
        cur.partiallyConsumedTab = false;
        cur.column += charsToTab;
        cur.index += 1;
        rem -= charsToTab;
      }
    } else {
      cur.partiallyConsumedTab = false;
      cur.column += 1;
      cur.index += 1;
      rem -= 1;
    }
  }
}

function advanceChars(cur, count) {
  cur.carryIndent = 0;
  cur.partiallyConsumedTab = false;
  cur.index += count;
  cur.column += count;
}

// CommonMark 0.31.2 §5.2 list marker parser.
function parseListMarker(cur, peek, interruptsParagraph) {
  const rest = cur.text.slice(peek.nextIndex);
  if (!rest) return null;
  let listType;
  let bulletChar = "";
  let delimiter = "";
  let start = 1;
  let markerLen = 0;

  const first = rest[0];
  if (first === "-" || first === "*" || first === "+") {
    listType = "bullet";
    bulletChar = first;
    markerLen = 1;
  } else {
    const m = ORDERED_LIST_RE.exec(rest);
    if (!m) return null;
    listType = "ordered";
    start = Number(m[1]);
    delimiter = m[2];
    markerLen = m[0].length;
    if (interruptsParagraph && start !== 1) return null;
  }

  const afterMarkerIdx = peek.nextIndex + markerLen;
  if (afterMarkerIdx < cur.text.length && !isSpaceOrTab(cur.text.charCodeAt(afterMarkerIdx))) {
    return null;
  }

  const markerColAfter = peek.nextColumn + markerLen;
  let scanIdx = afterMarkerIdx;
  let scanCol = markerColAfter;
  while (scanIdx < cur.text.length) {
    const ch = cur.text.charCodeAt(scanIdx);
    if (ch === 32) {
      scanCol += 1;
      scanIdx += 1;
    } else if (ch === 9) {
      scanCol += 4 - (scanCol % 4);
      scanIdx += 1;
    } else {
      break;
    }
  }

  const isBlankAfterMarker = scanIdx >= cur.text.length;
  if (interruptsParagraph && isBlankAfterMarker) return null;

  const spacesAfterMarker = scanCol - markerColAfter;
  // CommonMark §5.2: blank after marker or >= 5 spaces after marker uses padding 1.
  const padding = (isBlankAfterMarker || spacesAfterMarker >= 5) ? 1 : spacesAfterMarker;
  const contentIndent = peek.indent + markerLen + padding;
  const displayPrefix = cur.text.slice(peek.nextIndex, scanIdx);

  return {
    listType,
    bulletChar,
    delimiter,
    start,
    markerLen,
    padding,
    contentIndent,
    isBlankAfterMarker,
    displayPrefix,
  };
}

function sameListKind(listNode, marker) {
  if (listNode.listType !== marker.listType) return false;
  if (listNode.listType === "bullet") return listNode.bulletChar === marker.bulletChar;
  return listNode.delimiter === marker.delimiter;
}

// ============================================================================
// Coupled Obsidian `%%` excision mechanism (P4, SF-7)
// ============================================================================

/**
 * Scan raw document lines forward from (startLine, startCol) for the next
 * literal `%%` delimiter without recognizing any Markdown block structure.
 * Returns `{ closeLine, closeCol }` or `null` if unclosed until EOF.
 */
function exciseObsidianComment(rawLines, startLine, startCol) {
  let pos = rawLines[startLine].indexOf("%%", startCol);
  if (pos !== -1) return { closeLine: startLine, closeCol: pos };
  for (let line = startLine + 1; line < rawLines.length; line += 1) {
    pos = rawLines[line].indexOf("%%");
    if (pos !== -1) return { closeLine: line, closeCol: pos };
  }
  return null;
}

// ============================================================================
// Phase 2: Linear-time raw inline scanner for a single visible leaf block
// (P1–P5, SF-3, SF-7: single pass on raw text; uncovered `%%` is a hard cut)
// ============================================================================

function buildCloserIndex(joined) {
  const plainBacktickRunsByWidth = new Map();
  const plainBacktickCursorByWidth = new Map();
  const plainHtmlCommentCloses = [];
  const obsidianMarks = [];
  const nextQuotes = new Map();
  let lastDouble = -1;
  let lastSingle = -1;
  const plainCodeTagCloses = [];
  const plainPreTagCloses = [];
  const len = joined.length;
  let i = 0;
  while (i < len) {
    const ch = joined.charCodeAt(i);
    if (ch === 96) {
      const start = i;
      while (i < len && joined.charCodeAt(i) === 96) i += 1;
      const width = i - start;
      let list = plainBacktickRunsByWidth.get(width);
      if (!list) {
        list = [];
        plainBacktickRunsByWidth.set(width, list);
        plainBacktickCursorByWidth.set(width, 0);
      }
      list.push({ start, end: i });
      continue;
    }
    if (ch === 34) {
      if (lastDouble >= 0) nextQuotes.set(lastDouble, i);
      lastDouble = i;
    } else if (ch === 39) {
      if (lastSingle >= 0) nextQuotes.set(lastSingle, i);
      lastSingle = i;
    } else if (ch === 45 && i + 2 < len && joined.charCodeAt(i + 1) === 45 && joined.charCodeAt(i + 2) === 62) {
      plainHtmlCommentCloses.push({ start: i, end: i + 3 });
    } else if (ch === 37 && i + 1 < len && joined.charCodeAt(i + 1) === 37) {
      obsidianMarks.push(i);
    }
    i += 1;
  }

  INLINE_CODE_PRE_CLOSE_RE.lastIndex = 0;
  let m;
  while ((m = INLINE_CODE_PRE_CLOSE_RE.exec(joined)) !== null) {
    const entry = { start: m.index, end: m.index + m[0].length, cleanText: m[0] };
    if (m[1].toLowerCase() === "pre") plainPreTagCloses.push(entry);
    else plainCodeTagCloses.push(entry);
  }

  let plainHtmlCursor = 0;
  // An unmatched opener can contain another opener in its attributes.
  // Its end lies further right, so these lookups need not be monotone.
  function nextTagCloses(closes) {
    const next = new Map();
    if (!closes.length) return next;
    let index = closes.length;
    for (let offset = closes[index - 1].start; offset > 0; offset--) {
      if (index && closes[index - 1].start === offset) index--;
      if (joined.charCodeAt(offset - 1) === 62) next.set(offset, closes[index]);
    }
    return next;
  }
  const nextCodeClose = nextTagCloses(plainCodeTagCloses);
  const nextPreClose = nextTagCloses(plainPreTagCloses);
  let obsidianCursor = 0;

  function findPlainBacktickRun(width, minOffset) {
    const list = plainBacktickRunsByWidth.get(width);
    if (!list) return null;
    let c = plainBacktickCursorByWidth.get(width);
    while (c < list.length && list[c].start < minOffset) c += 1;
    plainBacktickCursorByWidth.set(width, c);
    return c < list.length ? list[c] : null;
  }

  function findPlainHtmlCommentClose(minOffset) {
    while (plainHtmlCursor < plainHtmlCommentCloses.length && plainHtmlCommentCloses[plainHtmlCursor].start < minOffset) {
      plainHtmlCursor += 1;
    }
    return plainHtmlCursor < plainHtmlCommentCloses.length ? plainHtmlCommentCloses[plainHtmlCursor] : null;
  }

  function findPlainTagClose(isPre, minOffset) {
    return (isPre ? nextPreClose : nextCodeClose).get(minOffset) ?? null;
  }

  function findQuote(open) {
    return nextQuotes.get(open) ?? -1;
  }

  function findObsidianMark(minOffset) {
    while (obsidianCursor < obsidianMarks.length && obsidianMarks[obsidianCursor] < minOffset) {
      obsidianCursor += 1;
    }
    return obsidianCursor < obsidianMarks.length ? obsidianMarks[obsidianCursor] : -1;
  }

  return {
    findPlainBacktickRun,
    findPlainHtmlCommentClose,
    findPlainTagClose,
    findQuote,
    findObsidianMark,
  };
}

function advanceSpacesWithinIndent(text, fromIdx, endIdx, baseColumn, curIndent) {
  let idx = fromIdx;
  let col = baseColumn + curIndent;
  while (idx < endIdx) {
    const ch = text.charCodeAt(idx);
    if (ch === 32) {
      col += 1;
      idx += 1;
    } else if (ch === 9) {
      col += 4 - (col % 4);
      idx += 1;
    } else {
      break;
    }
  }
  return { nextIndex: idx, indent: col - baseColumn };
}

// Advance across a line-initial chain of `%% ... %%` comments (possibly spanning lines
// and separated by horizontal whitespace whose cumulative indent stays <= 3, Class 3).
function advanceObsidianCommentChain(rawLines, startLine, startCol, baseColumn, initIndent) {
  let closed = exciseObsidianComment(rawLines, startLine, startCol + 2);
  if (!closed) return null;
  let closeLine = closed.closeLine;
  let closeCol = closed.closeCol;
  let carryIndent = initIndent;
  let spacing = "";
  while (true) {
    const lineText = rawLines[closeLine];
    const afterIdx = closeCol + 2;
    const ws = advanceSpacesWithinIndent(lineText, afterIdx, lineText.length, baseColumn, carryIndent);
    if (
      (ws.nextIndex === afterIdx || ws.indent <= 3)
      && ws.nextIndex + 1 < lineText.length
      && lineText.charCodeAt(ws.nextIndex) === 37
      && lineText.charCodeAt(ws.nextIndex + 1) === 37
    ) {
      spacing += lineText.slice(afterIdx, ws.nextIndex);
      carryIndent = ws.indent;
      closed = exciseObsidianComment(rawLines, closeLine, ws.nextIndex + 2);
      if (!closed) return null;
      closeLine = closed.closeLine;
      closeCol = closed.closeCol;
      continue;
    }
    break;
  }
  return {
    closeLine,
    closeCol,
    afterClose: rawLines[closeLine].slice(closeCol + 2),
    spacing,
    carryIndent,
  };
}

function canReplayAlterParagraphBlockStructure(afterChain, openSeg, interruptsParagraph = true) {
  const cur = createCursor(afterChain, 0, 0, openSeg.baseColumn, openSeg.leadingIndent);
  const peek = peekIndent(cur);
  if (peek.isBlank) return !openSeg.allMatched;
  if (!openSeg.allMatched && openSeg.unmatchedListIndent !== undefined && peek.indent >= openSeg.unmatchedListIndent) {
    return true;
  }
  if (peek.indent >= 4) return false;
  const rest = cur.text.slice(peek.nextIndex);
  if (!rest) return false;
  if (rest.charCodeAt(0) === 62) return true;
  if (ATX_HEADING_RE.test(rest)) return true;
  if (matchFenceOpen(rest)) return true;
  if (matchHtmlBlockStart(rest, false) > 0) return true;
  if (SETEXT_UNDERLINE_RE.test(rest)) return true;
  if (isThematicBreak(cur, peek.nextIndex)) return true;
  if (parseListMarker(cur, peek, interruptsParagraph)) return true;
  return false;
}

// ============================================================================
// CommonMark 0.31.2 §4.7 link reference definitions on raw text (P9, SF-5, SF-7)
// ============================================================================

function buildLogicalLines(segs) {
  const lines = [];
  let i = 0;
  while (i < segs.length) {
    const startSeg = i;
    let text = segs[i].text;
    const leadingIndent = segs[i].leadingIndent;
    const baseColumn = segs[i].baseColumn || 0;
    i += 1;
    while (i < segs.length && segs[i].sameLineContinuation) {
      text += segs[i].text;
      i += 1;
    }
    lines.push({ text, startSeg, endSeg: i, leadingIndent, baseColumn });
  }
  return lines;
}

function parseLinkRefTitleLines(lines, startLineIdx, startPos) {
  const firstText = lines[startLineIdx].text;
  if (startPos >= firstText.length) return -1;
  const open = firstText.charCodeAt(startPos);
  if (open !== 34 && open !== 39 && open !== 40) return -1;
  const closeCode = open === 40 ? 41 : open;
  let p = startPos + 1;
  for (let s = startLineIdx; s < lines.length; s += 1, p = 0) {
    const res = scanLinkRefTitleLine(lines[s].text, p, closeCode, open === 40);
    if (res === "closed") return s;
    if (res === "failed") return -1;
  }
  return -1;
}

function parseLinkRefDefAtLines(lines, startIdx) {
  if (startIdx >= lines.length) return -1;
  const firstLine = lines[startIdx];
  if (firstLine.leadingIndent > 3) return -1;
  let p = 0;
  let col = (firstLine.baseColumn || 0) + firstLine.leadingIndent;
  let indent = firstLine.leadingIndent;
  while (p < firstLine.text.length && isSpaceOrTab(firstLine.text.charCodeAt(p))) {
    const ch = firstLine.text.charCodeAt(p);
    const step = ch === 9 ? (4 - (col % 4)) : 1;
    col += step;
    indent += step;
    p += 1;
  }
  if (indent > 3 || p >= firstLine.text.length || firstLine.text.charCodeAt(p) !== 91) return -1;

  // 1. Link label: `[...]` (<= 999 chars, >= 1 non-ws char, no unescaped `[` or `]`).
  let s = startIdx;
  p += 1;
  let labelLen = 0;
  let hasNonWs = false;
  let labelClosed = false;
  while (s < lines.length) {
    const txt = lines[s].text;
    while (p < txt.length) {
      const ch = txt.charCodeAt(p);
      if (ch === 92 && p + 1 < txt.length && isAsciiPunctuation(txt.charCodeAt(p + 1))) {
        labelLen += 2;
        hasNonWs = true;
        if (labelLen > 999) return -1;
        p += 2;
        continue;
      }
      if (ch === 91) return -1;
      if (ch === 93) {
        if (!hasNonWs) return -1;
        p += 1;
        labelClosed = true;
        break;
      }
      if (ch !== 32 && ch !== 9) hasNonWs = true;
      labelLen += 1;
      if (labelLen > 999) return -1;
      p += txt.codePointAt(p) > 0xffff ? 2 : 1;
    }
    if (labelClosed) break;
    s += 1;
    if (s >= lines.length) return -1;
    labelLen += 1;
    if (labelLen > 999) return -1;
    p = 0;
  }
  if (!labelClosed || p >= lines[s].text.length || lines[s].text.charCodeAt(p) !== 58) return -1;
  p += 1;

  // 2. Optional spaces/tabs and at most one line ending before destination.
  while (p < lines[s].text.length && isSpaceOrTab(lines[s].text.charCodeAt(p))) p += 1;
  if (p >= lines[s].text.length) {
    s += 1;
    if (s >= lines.length) return -1;
    p = 0;
    while (p < lines[s].text.length && isSpaceOrTab(lines[s].text.charCodeAt(p))) p += 1;
    if (p >= lines[s].text.length) return -1;
  }

  // 3. Link destination: `<...>` or bare destination with balanced parens (depth <= 32).
  const destTxt = lines[s].text;
  const afterDest = parseLinkRefDestInLine(destTxt, p);
  if (afterDest === -1) return -1;
  p = afterDest;
  while (p < destTxt.length && isSpaceOrTab(destTxt.charCodeAt(p))) p += 1;
  const hadSpace = p > afterDest;
  const atEol = p >= destTxt.length;
  if (!atEol) {
    if (!hadSpace) return -1;
    const titleEnd = parseLinkRefTitleLines(lines, s, p);
    return titleEnd !== -1 ? titleEnd + 1 : -1;
  }
  if (s + 1 < lines.length) {
    let nextP = 0;
    const nextTxt = lines[s + 1].text;
    while (nextP < nextTxt.length && isSpaceOrTab(nextTxt.charCodeAt(nextP))) nextP += 1;
    const titleEnd = parseLinkRefTitleLines(lines, s + 1, nextP);
    if (titleEnd !== -1) return titleEnd + 1;
  }
  return s + 1;
}

function parseLinkRefDestInLine(txt, startPos) {
  let p = startPos;
  if (p >= txt.length) return -1;
  if (txt.charCodeAt(p) === 60) {
    p += 1;
    while (p < txt.length) {
      const ch = txt.charCodeAt(p);
      if (ch === 92 && p + 1 < txt.length && isAsciiPunctuation(txt.charCodeAt(p + 1))) {
        p += 2;
        continue;
      }
      if (ch === 60) return -1;
      if (ch === 62) return p + 1;
      p += 1;
    }
    return -1;
  }
  const destStart = p;
  let parens = 0;
  while (p < txt.length) {
    const ch = txt.charCodeAt(p);
    if (ch <= 32 || ch === 127) break;
    if (ch === 92 && p + 1 < txt.length && isAsciiPunctuation(txt.charCodeAt(p + 1))) {
      p += 2;
      continue;
    }
    if (ch === 40) {
      parens += 1;
      if (parens > 32) return -1;
    } else if (ch === 41) {
      if (parens === 0) return -1;
      parens -= 1;
    }
    p += 1;
  }
  return p > destStart && parens === 0 ? p : -1;
}

function scanLinkRefTitleLine(txt, startPos, closeCode, disallowOpenParen) {
  let p = startPos;
  while (p < txt.length) {
    const ch = txt.charCodeAt(p);
    if (ch === 92 && p + 1 < txt.length && isAsciiPunctuation(txt.charCodeAt(p + 1))) {
      p += 2;
      continue;
    }
    if (disallowOpenParen && ch === 40) return "failed";
    if (ch === closeCode) return isOnlySpaceOrTab(txt, p + 1) ? "closed" : "failed";
    p += 1;
  }
  return "open";
}

function stripLeadingLinkRefDefs(leaf) {
  if (leaf.type !== "paragraph" || leaf.linkDefsChecked) return 0;
  leaf.linkDefsChecked = true;
  if (leaf.emittedEntries?.length || leaf.committedCurLine || leaf.segs.length === 0) return 0;
  const firstSeg = leaf.segs[0];
  if (firstSeg.leadingIndent > 3 || firstSeg.text.charCodeAt(0) !== 91) return 0;

  const logicalLines = buildLogicalLines(leaf.segs);
  let idx = 0;
  let consumedEndSeg = 0;
  const firstListItemStart = Boolean(firstSeg.listItemStart) || Boolean(leaf.inheritedListItemStart);

  while (idx < logicalLines.length) {
    const nextIdx = parseLinkRefDefAtLines(logicalLines, idx);
    if (nextIdx === -1) break;
    consumedEndSeg = logicalLines[nextIdx - 1].endSeg;
    idx = nextIdx;
  }

  if (consumedEndSeg > 0) {
    leaf.segs.splice(0, consumedEndSeg);
    leaf.strippedLinkDefs = true;
    if (firstListItemStart) leaf.inheritedListItemStart = true;
    if (leaf.segs.length > 0) {
      if (!leaf.segs[0].text.startsWith("%%")) {
        leaf.segs[0].isFirstLineOfLeaf = true;
      }
      if (firstListItemStart && !leaf.segs[0].sameLineContinuation) {
        leaf.segs[0].listItemStart = true;
      }
    }
  }
  return consumedEndSeg;
}

// ============================================================================
// Single-pass raw leaf-block inline scanner (P1–P5, SF-3, SF-7)
// ============================================================================

function scanLeafBlockInline(leaf, omitInlineCode, withPassageText) {
  const segs = leaf.segs;
  const segCount = segs.length;
  const segStarts = new Array(segCount);
  const pieces = new Array(segCount * 2 - 1);
  let offset = 0;
  let pieceIdx = 0;
  for (let s = 0; s < segCount; s += 1) {
    const segObj = segs[s];
    if (s > 0 && !segObj.sameLineContinuation) {
      pieces[pieceIdx] = "\n";
      pieceIdx += 1;
      offset += 1;
    }
    segStarts[s] = offset;
    pieces[pieceIdx] = segObj.text;
    pieceIdx += 1;
    offset += segObj.text.length;
  }
  pieces.length = pieceIdx;
  const joined = pieceIdx === 1 ? pieces[0] : pieces.join("");
  const len = joined.length;

  // Both newline and comment lookups follow the inline cursor.
  let segmentIndex = 0;
  function segIndexForOffset(pos) {
    while (segmentIndex + 1 < segCount && segStarts[segmentIndex + 1] <= pos) segmentIndex += 1;
    return segmentIndex;
  }

  function isLineInitialParagraphReplay(openSeg, openSegIdx, textOffset, endPos) {
    if (leaf.type !== "paragraph" || openSeg.isFirstLineOfLeaf || openSeg.sameLineContinuation || textOffset !== 0) {
      return false;
    }
    const nl = joined.indexOf("\n", endPos);
    const afterChain = joined.slice(endPos, nl === -1 ? len : nl);
    if (afterChain.trim().length > 0) {
      return canReplayAlterParagraphBlockStructure(afterChain, openSeg, true);
    }
    // After stripped §4.7 link-ref defs with no visible paragraph text yet, a standalone
    // `%% ... %%` line leaves no open paragraph, so the next line starts fresh in Phase 1 (P9/SF-5).
    return Boolean(
      leaf.strippedLinkDefs
      && !hadNonCommentContent
      && !leaf.emittedEntries?.length
      && !leaf.committedCurLine
      && openSegIdx === 0,
    );
  }

  const idx = buildCloserIndex(joined);
  const outLines = [];
  let curLine = {
    linePrefix: segs[0].linePrefix,
    listItemStart: segs[0].listItemStart,
    quoteDepth: segs[0].quoteDepth,
    listMarkerCount: segs[0].listMarkerCount || 0,
    parts: [],
  };
  let hadNonCommentContent = false;
  const failedPlainAfterQuote = new Set();
  const failedProbeQuotes = new Set();
  let probeTagEnd = 0;
  function cut(start, end) {
    // Restore an attribute only in the probe, only inside an already
    // complete raw tag. Its comment contributes no output or line break.
    if (end > probeTagEnd) return null;
    return { raw: joined.slice(start, end).replace(/\n/g, " "), toString: () => "" };
  }

  let pos = 0;
  while (pos < len) {
    const ch = joined.charCodeAt(pos);

    if (ch === 10) {
      outLines.push(curLine);
      const nextSeg = segs[segIndexForOffset(pos + 1)];
      curLine = {
        linePrefix: nextSeg.linePrefix,
        listItemStart: nextSeg.listItemStart,
        quoteDepth: nextSeg.quoteDepth,
        listMarkerCount: nextSeg.listMarkerCount || 0,
        parts: [],
      };
      pos += 1;
      continue;
    }

    // Backslash escape before ASCII punctuation (CommonMark §2.4, P2).
    if (ch === 92 && pos + 1 < len && isAsciiPunctuation(joined.charCodeAt(pos + 1))) {
      hadNonCommentContent = true;
      curLine.parts.push(joined.slice(pos, pos + 2));
      pos += 2;
      continue;
    }

    // Backtick code span on raw text (P1, P2, SF-3, SF-7).
    if (ch === 96) {
      hadNonCommentContent = true;
      let runEnd = pos;
      while (runEnd < len && joined.charCodeAt(runEnd) === 96) runEnd += 1;
      const width = runEnd - pos;
      const closeRun = idx.findPlainBacktickRun(width, runEnd);
      if (closeRun) {
        if (omitInlineCode) {
          curLine.parts.push(" ");
        } else {
          const spanText = joined.slice(pos, closeRun.end);
          curLine.parts.push(spanText.includes("\n") ? spanText.replace(/\n/g, " ") : spanText);
        }
        pos = closeRun.end;
      } else {
        curLine.parts.push(joined.slice(pos, runEnd));
        pos = runEnd;
      }
      continue;
    }

    // Uncovered Obsidian `%%` comment (P1, P4, SF-7: hard cut, everything left is final).
    if (ch === 37 && pos + 1 < len && joined.charCodeAt(pos + 1) === 37) {
      const openSegIdx = segIndexForOffset(pos);
      const openSeg = segs[openSegIdx];
      const textOffset = pos - segStarts[openSegIdx];
      const closeStart = idx.findObsidianMark(pos + 2);

      const makeHandoff = () => {
        return {
          outLines: [],
          obsidianHandoff: {
            segIdx: openSegIdx,
            textOffset,
            prefixOutLines: outLines,
            prefixCurLine: curLine,
          },
          hadNonCommentContent,
        };
      };

      if (closeStart === -1) return makeHandoff();

      // Skip immediately adjacent closed in-block `%% ... %%` comments in one pass.
      let endPos = closeStart + 2;
      while (endPos + 1 < len && joined.charCodeAt(endPos) === 37 && joined.charCodeAt(endPos + 1) === 37) {
        const nextClose = idx.findObsidianMark(endPos + 2);
        if (nextClose === -1) return makeHandoff();
        endPos = nextClose + 2;
      }

      // Class 3: line-initial `%%` (including space/tab-separated chains with cumulative indent <= 3)
      // hands off to Phase 1 when trailing text on the closing line can alter block/container structure (P4).
      if (leaf.type === "paragraph" && !openSeg.isFirstLineOfLeaf && !openSeg.sameLineContinuation && textOffset === 0) {
        let chainEnd = endPos;
        let chainCarryIndent = openSeg.leadingIndent;
        let chainUnclosed = false;
        while (true) {
          const nl = joined.indexOf("\n", chainEnd);
          const lineLimit = nl === -1 ? len : nl;
          const ws = advanceSpacesWithinIndent(joined, chainEnd, lineLimit, openSeg.baseColumn, chainCarryIndent);
          if (
            (ws.nextIndex === chainEnd || ws.indent <= 3)
            && ws.nextIndex + 1 < lineLimit
            && joined.charCodeAt(ws.nextIndex) === 37
            && joined.charCodeAt(ws.nextIndex + 1) === 37
          ) {
            const nextClose = idx.findObsidianMark(ws.nextIndex + 2);
            if (nextClose === -1) {
              chainUnclosed = true;
              break;
            }
            chainCarryIndent = ws.indent;
            chainEnd = nextClose + 2;
            continue;
          }
          break;
        }
        if (chainUnclosed) return makeHandoff();
        const replaySeg = chainCarryIndent === openSeg.leadingIndent
          ? openSeg
          : { ...openSeg, leadingIndent: chainCarryIndent };
        if (isLineInitialParagraphReplay(replaySeg, openSegIdx, textOffset, chainEnd)) {
          return makeHandoff();
        }
      }

      // SF-7: everything left of this in-block comment is final; open openers do not cross it.
      curLine.parts.push(cut(pos, endPos));
      pos = endPos;
      continue;
    }

    // Inline `<!-- ... -->` (P3, including CommonMark §6.6 `<!-->` and `<!--->`)
    // and inline `<code>...</code>` / `<pre>...</pre>` (P5) on raw text only (SF-7).
    if (ch === 60) {
      hadNonCommentContent = true;
      if (joined.startsWith("<!--", pos)) {
        const close = idx.findPlainHtmlCommentClose(pos + 2);
        if (close) {
          curLine.parts.push(cut(pos, close.end));
          pos = close.end;
        } else {
          curLine.parts.push("<!--");
          pos += 4;
        }
        continue;
      }

      const plainOpen = parseIndexedOpenTag(joined, pos, idx, failedPlainAfterQuote, true);
      if (plainOpen && !plainOpen.selfClosing) {
        const closeTag = idx.findPlainTagClose(plainOpen.isPre, plainOpen.end);
        if (closeTag) {
          if (omitInlineCode) {
            curLine.parts.push(" ");
          } else {
            const spanText = joined.slice(pos, closeTag.end);
            curLine.parts.push(spanText.includes("\n") ? spanText.replace(/\n/g, " ") : spanText);
          }
          pos = closeTag.end;
          continue;
        }
        // P5: unclosed tag stays literal text; emit only "<" so embedded newlines stay separate lines.
      }

      if (withPassageText && pos >= probeTagEnd) {
        const tag = plainOpen || parseIndexedOpenTag(joined, pos, idx, failedProbeQuotes, false);
        if (tag) probeTagEnd = tag.end;
      }
      curLine.parts.push("<");
      pos += 1;
      continue;
    }

    const plainStart = pos;
    pos += 1;
    while (pos < len) {
      const c = joined.charCodeAt(pos);
      if (c === 10 || c === 92 || c === 96 || c === 37 || c === 60) break;
      pos += 1;
    }
    const plain = joined.slice(plainStart, pos);
    if (!hadNonCommentContent && plain.trim().length > 0) hadNonCommentContent = true;
    curLine.parts.push(plain);
  }

  outLines.push(curLine);
  return {
    outLines,
    obsidianHandoff: null,
    hadNonCommentContent,
  };
}

// Include the buffered line in the tag check before committing earlier
// lines. Subsequent text starts a fresh probe at the comment boundary.
function probePassageLines(outLines, buffered) {
  const lines = buffered ? [...outLines, buffered] : outLines;
  const parts = [];
  for (let i = 0; i < lines.length; i++) {
    if (i) parts.push("\n");
    const line = lines[i];
    for (let j = line.probedParts ?? 0; j < line.parts.length; j++) parts.push(line.parts[j]);
  }
  const flags = passageProbe(parts).split("\n").map(line => hasPassageText(line));
  if (buffered) {
    buffered.hasTextBeforeCut ||= flags.pop();
    buffered.probedParts = buffered.parts.length;
  }
  return flags;
}

function materializeOutLines(outLines, blockType, withPassageText, buffered) {
  const entries = [];
  const passages = withPassageText ? probePassageLines(outLines, buffered) : null;
  for (let i = 0; i < outLines.length; i += 1) {
    const out = outLines[i];
    const body = out.parts.join("");
    if (!body.trim()) continue;
    const text = `${out.linePrefix}${body}`.trim();
    if (!text) continue;
    entries.push({
      text,
      blockType,
      ...(withPassageText ? { passageText: out.hasTextBeforeCut || passages[i] } : {}),
      listItemStart: Boolean(out.listItemStart),
      quoteDepth: out.quoteDepth,
      listMarkerCount: out.listMarkerCount || 0,
    });
  }
  return entries;
}

// ============================================================================
// Phase 1: CommonMark 0.31.2 Block Parser with `exciseObsidianComment` (P4, SF-7)
// ============================================================================

function makeSegment(
  text,
  rawLineIdx,
  rawColStart,
  linePrefix,
  listItemStart,
  quoteDepth,
  matchedDepth = 0,
  allMatched = true,
  baseColumn = 0,
  leadingIndent = 0,
  isFirstLineOfLeaf = true,
  sameLineContinuation = false,
  listMarkerCount = 0,
  unmatchedListIndent = undefined,
) {
  return {
    text,
    rawTailLine: rawLineIdx,
    rawTailColStart: rawColStart,
    linePrefix,
    listItemStart,
    quoteDepth,
    listMarkerCount,
    matchedDepth,
    allMatched,
    baseColumn,
    leadingIndent,
    isFirstLineOfLeaf,
    sameLineContinuation,
    unmatchedListIndent,
  };
}

function markParentListItemHasChildren(stack, startIdx = stack.length - 2) {
  for (let i = startIdx; i >= 0; i -= 1) {
    if (stack[i].type === "list_item") {
      stack[i].hasChildren = true;
      stack[i].pendingListItemStart = false;
      break;
    }
    if (stack[i].type !== "list") break;
  }
}

/**
 * Scan Markdown into visible source entries with block-phase metadata.
 * Implements CommonMark 0.31.2 + GFM task lists + Obsidian `%%` comments (P1–P9, SF-1–SF-8).
 *
 * @param {string} markdown
 * @param {{ omitInlineCode?: boolean, withPassageText?: boolean, withContinuation?: boolean }} [options]
 * @returns {Generator<{ text: string, blockType: string, passageText?: boolean, continuesParagraph?: boolean, listItemStart: boolean, quoteDepth: number, listMarkerCount: number }>}
 */
export function* visibleSourceEntries(markdown, { omitInlineCode = false, withPassageText = false, withContinuation = false } = {}) {
  const rawLines = normalizedMarkdown(markdown).split("\n");
  const stack = [{ type: "document" }];
  const readyEntries = [];
  let eofReached = false;
  let pendingReplay = null;

  function tip() {
    return stack[stack.length - 1];
  }

  function isVisibleLeaf(node) {
    return node.type === "paragraph" || node.type === "atx_heading" || node.type === "setext_heading";
  }

  function flushOutLinesWithCommitted(leaf, outLines, dest, isFinal, buffered) {
    const pushEntry = (e) => {
      if (leaf.inheritedListItemStart) {
        e.listItemStart = true;
        leaf.inheritedListItemStart = false;
      }
      if (withContinuation) {
        e.continuesParagraph = leaf.type === "paragraph" && leaf.hasVisibleEntry === true;
        leaf.hasVisibleEntry = true;
      }
      dest.push(e);
    };
    if (outLines.length === 0) {
      if (isFinal && leaf.committedCurLine) {
        for (const e of materializeOutLines([leaf.committedCurLine], leaf.type, withPassageText)) pushEntry(e);
        leaf.committedCurLine = null;
      }
      return;
    }
    if (leaf.committedCurLine) {
      const first = outLines[0];
      for (let k = 0; k < first.parts.length; k += 1) leaf.committedCurLine.parts.push(first.parts[k]);
      outLines[0] = leaf.committedCurLine;
      leaf.committedCurLine = null;
    }
    for (const e of materializeOutLines(outLines, leaf.type, withPassageText, buffered)) pushEntry(e);
  }

  function commitCutPrefix(leaf, prefixOutLines, prefixCurLine, keepCurLine) {
    leaf.emittedEntries ??= [];
    if (prefixOutLines.length > 0) {
      flushOutLinesWithCommitted(leaf, prefixOutLines, leaf.emittedEntries, false, keepCurLine ? prefixCurLine : null);
      if (keepCurLine) leaf.committedCurLine = prefixCurLine;
    } else if (keepCurLine) {
      if (leaf.committedCurLine) {
        for (let k = 0; k < prefixCurLine.parts.length; k += 1) {
          leaf.committedCurLine.parts.push(prefixCurLine.parts[k]);
        }
      } else {
        leaf.committedCurLine = prefixCurLine;
      }
      if (withPassageText) probePassageLines([], leaf.committedCurLine);
    }
  }

  function hasLeafContent(leaf) {
    return leaf.segs.length > 0 || leaf.hadNonCommentContent === true
      || Boolean(leaf.emittedEntries?.length) || Boolean(leaf.committedCurLine);
  }

  function popEmptyLeaf(leaf) {
    if (tip() === leaf) stack.pop();
    if (leaf.inheritedListItemStart && tip().type === "list_item") tip().pendingListItemStart = true;
  }

  function setReplay(text, rawLineIdx, rawColOffset, baseColumn, carryIndent, linePrefix, quoteDepth, listMarkerCount, matchedDepth, allMatched, inheritedListItemStart = false) {
    pendingReplay = {
      text,
      rawLineIdx,
      rawColOffset,
      baseColumn,
      carryIndent,
      linePrefix,
      quoteDepth,
      listMarkerCount: listMarkerCount || 0,
      matchedDepth,
      allMatched,
      inheritedListItemStart: Boolean(inheritedListItemStart),
    };
  }

  // Commit the current paragraph segments into `leaf.emittedEntries` without popping `leaf`
  // or yielding to `readyEntries` yet (preserving Setext headings on following lines).
  function commitParagraphPrefixInPlace(leaf) {
    if (!leaf.linkDefsChecked && leaf.type === "paragraph") {
      const consumed = stripLeadingLinkRefDefs(leaf);
      if (consumed > 0) {
        leaf.hadNonCommentContent = false;
      }
    }
    if (leaf.segs.length === 0) return null;
    const { outLines, obsidianHandoff, hadNonCommentContent } = scanLeafBlockInline(leaf, omitInlineCode, withPassageText);
    if (obsidianHandoff) {
      return tryFinalizeVisibleLeaf(leaf);
    }
    if (hadNonCommentContent) leaf.hadNonCommentContent = true;
    commitCutPrefix(leaf, outLines, null, false);
    leaf.segs = [];
    return null;
  }

  // Finalize a visible leaf block through Phase 2 (P1–P5, P9, SF-7).
  // On an uncovered `%%` cut, everything to the left is committed permanently and
  // the rest after `%%` is scanned fresh without carrying openers across the cut.
  function tryFinalizeVisibleLeaf(leaf) {
    while (true) {
      // CommonMark §4.7 link reference definitions on raw text BEFORE inline scan (P9, SF-5, SF-7).
      if (!leaf.linkDefsChecked && leaf.type === "paragraph") {
        const consumed = stripLeadingLinkRefDefs(leaf);
        if (consumed > 0) {
          leaf.hadNonCommentContent = false;
          if (leaf.segs.length === 0) {
            if (leaf.emittedEntries) {
              for (const e of leaf.emittedEntries) readyEntries.push(e);
            }
            flushOutLinesWithCommitted(leaf, [], readyEntries, true);
            return null;
          }
        }
      }

      if (leaf.segs.length === 0) {
        if (leaf.emittedEntries) {
          for (const e of leaf.emittedEntries) readyEntries.push(e);
        }
        flushOutLinesWithCommitted(leaf, [], readyEntries, true);
        return null;
      }

      const { outLines, obsidianHandoff, hadNonCommentContent } = scanLeafBlockInline(leaf, omitInlineCode, withPassageText);
      if (hadNonCommentContent) leaf.hadNonCommentContent = true;

      if (!obsidianHandoff) {
        if (leaf.emittedEntries) {
          for (const e of leaf.emittedEntries) readyEntries.push(e);
        }
        flushOutLinesWithCommitted(leaf, outLines, readyEntries, true);
        return null;
      }

      const {
        segIdx,
        textOffset,
        prefixOutLines,
        prefixCurLine,
      } = obsidianHandoff;
      const seg = leaf.segs[segIdx];
      const rawOpenCol = seg.rawTailColStart + textOffset;

      const isLineInitialParagraphComment = leaf.type === "paragraph"
        && !seg.isFirstLineOfLeaf
        && !seg.sameLineContinuation
        && textOffset === 0;

      let closeLine;
      let closeCol;
      let afterClose;
      let replayCarryIndent = seg.leadingIndent;
      if (isLineInitialParagraphComment) {
        const chain = advanceObsidianCommentChain(rawLines, seg.rawTailLine, rawOpenCol, seg.baseColumn, seg.leadingIndent);
        if (!chain) {
          commitCutPrefix(leaf, prefixOutLines, prefixCurLine, false);
          leaf.segs = [];
          eofReached = true;
          continue;
        }
        closeLine = chain.closeLine;
        closeCol = chain.closeCol;
        afterClose = chain.afterClose;
        replayCarryIndent = chain.carryIndent;
      } else {
        let closed = exciseObsidianComment(rawLines, seg.rawTailLine, rawOpenCol + 2);
        if (!closed) {
          commitCutPrefix(leaf, prefixOutLines, prefixCurLine, true);
          leaf.segs = [];
          eofReached = true;
          continue;
        }
        closeLine = closed.closeLine;
        closeCol = closed.closeCol;
        afterClose = rawLines[closeLine].slice(closeCol + 2);
        while (afterClose.startsWith("%%")) {
          const nextClosed = exciseObsidianComment(rawLines, closeLine, closeCol + 4);
          if (!nextClosed) {
            closed = null;
            break;
          }
          closeLine = nextClosed.closeLine;
          closeCol = nextClosed.closeCol;
          afterClose = rawLines[closeLine].slice(closeCol + 2);
        }
        if (!closed) {
          commitCutPrefix(leaf, prefixOutLines, prefixCurLine, true);
          leaf.segs = [];
          eofReached = true;
          continue;
        }
      }

      // Class 3: line-initial `%%` on a continuation line commits everything before it
      // and replays any trailing text after closing `%%` through Phase 1 (P4).
      if (isLineInitialParagraphComment) {
        commitCutPrefix(leaf, prefixOutLines, prefixCurLine, false);
        leaf.segs = [];
        const leafNowEmpty = !hasLeafContent(leaf);
        const chainSeg = replayCarryIndent === seg.leadingIndent ? seg : { ...seg, leadingIndent: replayCarryIndent };
        if (leafNowEmpty && (!afterClose.trimStart() || canReplayAlterParagraphBlockStructure(afterClose, chainSeg, true))) {
          if (afterClose.trimStart()) {
            if (tip() === leaf) stack.pop();
            setReplay(afterClose, closeLine, closeCol + 2, seg.baseColumn, replayCarryIndent, seg.linePrefix, seg.quoteDepth, seg.listMarkerCount, Math.min(seg.matchedDepth, stack.length - 1), seg.allMatched, leaf.inheritedListItemStart);
          } else {
            popEmptyLeaf(leaf);
          }
          return { resumedLineIdx: closeLine };
        }
        if (afterClose.trimStart()) {
          setReplay(afterClose, closeLine, closeCol + 2, seg.baseColumn, replayCarryIndent, seg.linePrefix, seg.quoteDepth, seg.listMarkerCount, seg.matchedDepth, seg.allMatched, false);
        }
        return { resumedLineIdx: closeLine };
      }

      // Mid-line cross-block `%%` cut (SF-7): commit prefix permanently and continue
      // on `afterClose` as a fresh start with no open openers from the left.
      commitCutPrefix(leaf, prefixOutLines, prefixCurLine, true);
      leaf.segs = [makeSegment(
        afterClose,
        closeLine,
        closeCol + 2,
        prefixCurLine.linePrefix,
        prefixCurLine.listItemStart,
        prefixCurLine.quoteDepth,
        seg.matchedDepth,
        seg.allMatched,
        seg.baseColumn,
        0,
        seg.isFirstLineOfLeaf,
        true,
        prefixCurLine.listMarkerCount || 0,
        seg.unmatchedListIndent,
      )];

      if (leaf.type === "atx_heading") {
        leaf.resumedLineIdx = closeLine;
        continue;
      }

      return { resumedLineIdx: closeLine };
    }
  }

  function closeUnmatchedAbove(targetDepth) {
    if (stack.length - 1 > targetDepth && isVisibleLeaf(tip())) {
      const resumed = tryFinalizeVisibleLeaf(tip());
      if (resumed) return resumed;
      stack.pop();
      if (eofReached) return { eof: true };
    }
    while (stack.length - 1 > targetDepth) {
      const popped = stack.pop();
      if (isVisibleLeaf(popped)) {
        tryFinalizeVisibleLeaf(popped);
      }
    }
    return eofReached ? { eof: true } : null;
  }

  function closeForBlockStart(depth, forListItem) {
    let target = depth;
    while (target > 0 && isVisibleLeaf(stack[target])) target -= 1;
    if (!forListItem) {
      while (target > 0 && stack[target].type === "list") target -= 1;
    }
    return closeUnmatchedAbove(target);
  }

  let lineIdx = 0;
  while (true) {
    while ((lineIdx < rawLines.length || pendingReplay) && !eofReached) {
      let cur;
      let linePrefix;
      let quoteDepth;
      let listMarkerCount;
      let matchedDepth;
      let allMatched;
      let inheritedListItemStart = false;
      let consumedByOpaqueClose = false;
      const isReplay = pendingReplay !== null;
      let commentBeforeContent = isReplay;

      let step1StartDepth = 1;
      if (isReplay) {
        const replay = pendingReplay;
        pendingReplay = null;
        cur = createCursor(
          replay.text,
          replay.rawLineIdx,
          replay.rawColOffset,
          replay.baseColumn ?? 0,
          replay.carryIndent ?? 0,
        );
        linePrefix = replay.linePrefix;
        quoteDepth = replay.quoteDepth;
        listMarkerCount = replay.listMarkerCount || 0;
        matchedDepth = Math.min(replay.matchedDepth, stack.length - 1);
        allMatched = true;
        inheritedListItemStart = Boolean(replay.inheritedListItemStart);
        step1StartDepth = matchedDepth + 1;
      } else {
        cur = createCursor(rawLines[lineIdx], lineIdx, 0, 0, 0);
        linePrefix = "";
        quoteDepth = 0;
        listMarkerCount = 0;
        matchedDepth = 0;
        allMatched = true;
      }

      // ------------------------------------------------------------------
      // Step 1: Match open containers and continuing leaf blocks
      // (on replay, resumes from the first container not matched before `%%`)
      // ------------------------------------------------------------------
      for (let depth = step1StartDepth; depth < stack.length; depth += 1) {
        const node = stack[depth];
        const peek = peekIndent(cur);

        if (node.type === "blockquote") {
          if (!peek.isBlank && peek.indent <= 3 && cur.text.charCodeAt(peek.nextIndex) === 62) {
            if (linePrefix) linePrefix += markerSpacing(cur, peek);
            advanceToNextNonSpace(cur, peek);
            advanceChars(cur, 1);
            let markerStr = ">";
            if (cur.index < cur.text.length && isSpaceOrTab(cur.text.charCodeAt(cur.index))) {
              markerStr += cur.text[cur.index];
              advanceColumns(cur, 1);
            }
            commentBeforeContent = false;
            linePrefix += markerStr;
            quoteDepth += 1;
            matchedDepth = depth;
            continue;
          }
          allMatched = false;
          break;
        }

        if (node.type === "list") {
          if (peek.isBlank) {
            // A blank suffix also occurs after a quote marker. A surviving
            // last item proves that its entire ancestor chain is unchanged.
            const end = node.blankThrough;
            if (end && stack[end.depth] === end.item) depth = end.depth;
            else {
              while (stack[depth + 1]?.type === "list_item" && stack[depth + 1].hasChildren) {
                depth++;
                if (stack[depth + 1]?.type !== "list") break;
                depth++;
              }
              node.blankThrough = { depth, item: stack[depth] };
            }
          }
          matchedDepth = depth;
          continue;
        }

        if (node.type === "list_item") {
          if (peek.isBlank) {
            if (!node.hasChildren) {
              allMatched = false;
              break;
            }
            matchedDepth = depth;
            continue;
          }
          if (peek.indent >= node.contentIndent) {
            // Keep the original gap if another marker follows this indentation.
            if (quoteDepth) cur.markerStart ??= cur.index + (cur.partiallyConsumedTab ? 1 : 0);
            advanceColumns(cur, node.contentIndent);
            matchedDepth = depth;
            continue;
          }
          allMatched = false;
          break;
        }

        if (node.type === "fenced_code") {
          if (!peek.isBlank && peek.indent <= 3) {
            const rest = cur.text.slice(peek.nextIndex);
            if (isFenceClose(rest, node.fenceChar, node.fenceLength)) {
              stack.pop();
              consumedByOpaqueClose = true;
              break;
            }
          }
          matchedDepth = depth;
          continue;
        }

        if (node.type === "indented_code") {
          if (peek.indent >= 4) {
            advanceColumns(cur, 4);
            matchedDepth = depth;
            continue;
          }
          if (peek.isBlank) {
            matchedDepth = depth;
            continue;
          }
          allMatched = false;
          break;
        }

        if (node.type === "html_block") {
          if (node.htmlType >= 6 && peek.isBlank) {
            allMatched = false;
            break;
          }
          matchedDepth = depth;
          continue;
        }

        if (node.type === "paragraph") {
          if (peek.isBlank) {
            allMatched = false;
            break;
          }
          matchedDepth = depth;
          continue;
        }

        allMatched = false;
        break;
      }

      if (consumedByOpaqueClose) {
        yield* readyEntries;
        readyEntries.length = 0;
        if (!isReplay) lineIdx += 1;
        continue;
      }

      // Active opaque leaf blocks consume their line verbatim without `%%` or inline scanning.
      if (allMatched) {
        // A fully matched physical blank cannot change any surviving
        // list or opaque leaf. Consume the run without revisiting the stack.
        if (!isReplay && isOnlySpaceOrTab(cur.text, 0)) {
          while (lineIdx + 1 < rawLines.length && isOnlySpaceOrTab(rawLines[lineIdx + 1], 0)) lineIdx++;
        }
        const top = tip();
        if (top.type === "fenced_code" || top.type === "indented_code") {
          yield* readyEntries;
          readyEntries.length = 0;
          if (!isReplay) lineIdx += 1;
          continue;
        }
        if (top.type === "html_block") {
          const rest = cur.text.slice(cur.index);
          if (top.htmlType <= 5 && matchesHtmlBlockEnd(top.htmlType, rest)) {
            stack.pop();
          }
          yield* readyEntries;
          readyEntries.length = 0;
          if (!isReplay) lineIdx += 1;
          continue;
        }
      }

      const unmatchedListIndent = (!allMatched && matchedDepth + 1 < stack.length && stack[matchedDepth + 1].type === "list_item")
        ? stack[matchedDepth + 1].contentIndent
        : undefined;

      // ------------------------------------------------------------------
      // Step 2: Open new container/leaf blocks (and handle block-start `%%`)
      // ------------------------------------------------------------------
      let containerDepth = matchedDepth;
      let openedListItemOnLine = false;
      let lineFinished = false;
      let abortedForObsidianResume = false;
      let advancedRawLineTo = null;

      const abortOnResume = (resumed) => {
        if (!resumed) return false;
        if (!resumed.eof) advancedRawLineTo = resumed.resumedLineIdx + 1;
        abortedForObsidianResume = true;
        return true;
      };

      while (!lineFinished) {
        const container = stack[containerDepth];
        const currentTip = tip();
        const peek = peekIndent(cur);

        if (peek.isBlank) {
          if (abortOnResume(closeUnmatchedAbove(containerDepth))) break;
          lineFinished = true;
          break;
        }

        // Indented code block (indent >= 4): cannot interrupt a paragraph (P7).
        if (peek.indent >= 4) {
          if (currentTip.type === "paragraph") break;
          if (abortOnResume(closeForBlockStart(containerDepth, false))) break;
          advanceColumns(cur, 4);
          stack.push({ type: "indented_code" });
          markParentListItemHasChildren(stack);
          lineFinished = true;
          break;
        }

        const rest = cur.text.slice(peek.nextIndex);

        // Coupled P4 block-start `%%` outside open paragraphs and opaque blocks (Class 3).
        if (rest.startsWith("%%") && currentTip.type !== "paragraph") {
          const rawOpenCol = cur.rawColOffset + peek.nextIndex;
          const closed = exciseObsidianComment(rawLines, cur.rawLineIdx, rawOpenCol + 2);
          if (!closed) {
            closeUnmatchedAbove(containerDepth);
            eofReached = true;
            lineFinished = true;
            break;
          }
          advancedRawLineTo = closed.closeLine + 1;
          const afterClose = rawLines[closed.closeLine].slice(closed.closeCol + 2);
          if (linePrefix) linePrefix += markerSpacing(cur, peek);
          if (containerDepth < stack.length - 1) {
            setReplay(afterClose, closed.closeLine, closed.closeCol + 2, cur.column, peek.indent, linePrefix, quoteDepth, listMarkerCount, containerDepth, false, inheritedListItemStart);
            lineFinished = true;
            break;
          }
          if (!afterClose.trimStart()) {
            closeUnmatchedAbove(containerDepth);
            lineFinished = true;
            break;
          }
          commentBeforeContent = true;
          cur = createCursor(afterClose, closed.closeLine, closed.closeCol + 2, cur.column, peek.indent);
          continue;
        }

        // 1. Blockquote (`>`)
        if (rest.charCodeAt(0) === 62) {
          if (abortOnResume(closeForBlockStart(containerDepth, false))) break;
          if (linePrefix) linePrefix += markerSpacing(cur, peek);
          advanceToNextNonSpace(cur, peek);
          advanceChars(cur, 1);
          let markerStr = ">";
          if (cur.index < cur.text.length && isSpaceOrTab(cur.text.charCodeAt(cur.index))) {
            markerStr += cur.text[cur.index];
            advanceColumns(cur, 1);
          }
          commentBeforeContent = false;
          linePrefix += markerStr;
          quoteDepth += 1;
          openedListItemOnLine = false;
          inheritedListItemStart = false;
          stack.push({ type: "blockquote" });
          markParentListItemHasChildren(stack);
          containerDepth = stack.length - 1;
          continue;
        }

        // 2. ATX heading (`#{1,6}`)
        if (ATX_HEADING_RE.test(rest)) {
          if (abortOnResume(closeForBlockStart(containerDepth, false))) break;
          if (linePrefix) linePrefix += markerSpacing(cur, peek);
          const headingSeg = makeSegment(rest, cur.rawLineIdx, cur.rawColOffset + peek.nextIndex, linePrefix, false, quoteDepth, 0, true, 0, 0, true, false, listMarkerCount);
          const headingNode = { type: "atx_heading", segs: [headingSeg] };
          markParentListItemHasChildren(stack, stack.length - 1);
          tryFinalizeVisibleLeaf(headingNode);
          if (typeof headingNode.resumedLineIdx === "number") advancedRawLineTo = headingNode.resumedLineIdx + 1;
          lineFinished = true;
          break;
        }

        // 3. Fenced code block (P7)
        const fence = matchFenceOpen(rest);
        if (fence) {
          if (abortOnResume(closeForBlockStart(containerDepth, false))) break;
          stack.push({ type: "fenced_code", fenceChar: fence.char, fenceLength: fence.length });
          markParentListItemHasChildren(stack);
          lineFinished = true;
          break;
        }

        // 4. HTML block Types 1–7 (P6: Type 7 cannot interrupt a paragraph)
        const htmlType = matchHtmlBlockStart(rest, currentTip.type !== "paragraph");
        if (htmlType > 0) {
          if (abortOnResume(closeForBlockStart(containerDepth, false))) break;
          markParentListItemHasChildren(stack, stack.length - 1);
          if (!(htmlType <= 5 && matchesHtmlBlockEnd(htmlType, rest))) stack.push({ type: "html_block", htmlType });
          lineFinished = true;
          break;
        }

        // 5. Setext heading underline (P8: only directly under a matched paragraph;
        // CommonMark §4.7: a paragraph consisting solely of raw link reference definitions
        // has no paragraph text to underline, so `===` stays text / `-` opens a list item).
        if (container.type === "paragraph" && SETEXT_UNDERLINE_RE.test(rest)) {
          const beforeCount = readyEntries.length;
          if (abortOnResume(tryFinalizeVisibleLeaf(container))) break;
          if (!eofReached && !container.hadNonCommentContent && container.strippedLinkDefs) {
            stack.pop();
            containerDepth = Math.min(containerDepth, stack.length - 1);
            continue;
          }
          if (!eofReached) {
            for (let k = beforeCount; k < readyEntries.length; k += 1) {
              readyEntries[k].blockType = "setext_heading";
              readyEntries[k].listItemStart = false;
            }
          }
          stack.pop();
          lineFinished = true;
          break;
        }

        // 6. Thematic break (P8: checked before list item so `- - -` is `<hr>`)
        if (isThematicBreak(cur, peek.nextIndex)) {
          if (abortOnResume(closeForBlockStart(containerDepth, false))) break;
          markParentListItemHasChildren(stack, stack.length - 1);
          lineFinished = true;
          break;
        }

        // 7. List item (P8: interrupting a paragraph requires non-empty item and start === 1 for ordered)
        const marker = parseListMarker(cur, peek, currentTip.type === "paragraph" && container.type !== "list");
        if (marker) {
          if (abortOnResume(closeForBlockStart(containerDepth, true))) break;
          if (tip().type !== "list" || !sameListKind(tip(), marker)) {
            if (tip().type === "list") stack.pop();
            stack.push({ type: "list", listType: marker.listType, bulletChar: marker.bulletChar, delimiter: marker.delimiter });
            markParentListItemHasChildren(stack);
          }
          stack.push({ type: "list_item", contentIndent: marker.contentIndent, hasChildren: false });
          if (linePrefix) linePrefix += markerSpacing(cur, peek);
          advanceToNextNonSpace(cur, peek);
          advanceChars(cur, marker.markerLen);
          if (!marker.isBlankAfterMarker) advanceColumns(cur, marker.padding);
          commentBeforeContent = false;
          linePrefix += marker.displayPrefix;
          listMarkerCount += 1;
          openedListItemOnLine = true;
          inheritedListItemStart = false;
          containerDepth = stack.length - 1;
          if (marker.isBlankAfterMarker) lineFinished = true;
          continue;
        }

        break;
      }

      if (abortedForObsidianResume || lineFinished) {
        yield* readyEntries;
        readyEntries.length = 0;
        if (advancedRawLineTo !== null) lineIdx = advancedRawLineTo;
        else if (!isReplay) lineIdx += 1;
        continue;
      }

      // ------------------------------------------------------------------
      // Step 3: Paragraph continuation (normal or lazy) or new paragraph
      // ------------------------------------------------------------------
      const peek = peekIndent(cur);
      if (!peek.isBlank) {
        const rest = cur.text.slice(peek.nextIndex);
        const rawColStart = cur.rawColOffset + peek.nextIndex;
        const currentTip = tip();
        if (linePrefix) linePrefix += markerSpacing(cur, peek);

        if (currentTip.type === "paragraph") {
          // SF-8: decide the prefix before processing a line-initial comment.
          // An open mid-line comment consumes its own closer in the handoff.
          let handledEagerObsidian = false;
          if (rest.startsWith("%%")) {
            const resumed = commitParagraphPrefixInPlace(currentTip);
            if (resumed) {
              if (!resumed.eof) advancedRawLineTo = resumed.resumedLineIdx + 1;
            } else {
              const chain = advanceObsidianCommentChain(rawLines, cur.rawLineIdx, rawColStart, cur.column, peek.indent);
              if (!chain) {
                tryFinalizeVisibleLeaf(currentTip);
                if (tip() === currentTip) stack.pop();
                eofReached = true;
              } else {
                const { afterClose, closeLine, closeCol, carryIndent } = chain;
                if (linePrefix) linePrefix += chain.spacing;
                const empty = !hasLeafContent(currentTip);
                if (!afterClose.trimStart()) {
                  // SF-4: a comment-only line keeps an existing paragraph open.
                  if (empty) popEmptyLeaf(currentTip);
                } else {
                  const probe = { allMatched, baseColumn: cur.column, leadingIndent: carryIndent, unmatchedListIndent };
                  let replayMatchedDepth = matchedDepth;
                  let replayInheritedListStart = false;
                  if (empty && canReplayAlterParagraphBlockStructure(afterClose, probe, true)) {
                    stack.pop();
                    replayMatchedDepth = Math.min(matchedDepth, stack.length - 1);
                    replayInheritedListStart = Boolean(currentTip.inheritedListItemStart);
                  }
                  setReplay(afterClose, closeLine, closeCol + 2, cur.column, carryIndent, linePrefix,
                    quoteDepth, listMarkerCount, replayMatchedDepth, allMatched, replayInheritedListStart);
                }
                advancedRawLineTo = closeLine + 1;
              }
            }
            handledEagerObsidian = true;
          }

          if (!handledEagerObsidian) {
            const inheritStart = currentTip.segs.length === 0 && Boolean(currentTip.inheritedListItemStart);
            if (inheritStart) currentTip.inheritedListItemStart = false;
            currentTip.segs.push(makeSegment(
              rest,
              cur.rawLineIdx,
              rawColStart,
              linePrefix,
              inheritStart,
              quoteDepth,
              matchedDepth,
              allMatched,
              cur.column,
              peek.indent,
              false,
              false,
              listMarkerCount,
              unmatchedListIndent,
            ));
          }
        } else {
          closeForBlockStart(containerDepth, false);
          const parentTip = tip();
          const startsEmptyListItem = !openedListItemOnLine
            && parentTip.type === "list_item"
            && (!parentTip.hasChildren || Boolean(parentTip.pendingListItemStart));
          if (parentTip.type === "list_item" && parentTip.pendingListItemStart) {
            parentTip.pendingListItemStart = false;
          }
          const seg = makeSegment(
            rest,
            cur.rawLineIdx,
            rawColStart,
            linePrefix,
            openedListItemOnLine || startsEmptyListItem || inheritedListItemStart,
            quoteDepth,
            matchedDepth,
            allMatched,
            cur.column,
            peek.indent,
            true,
            false,
            listMarkerCount,
            unmatchedListIndent,
          );
          // P9 needs a raw label. A new container starts its own content after the cut.
          const para = { type: "paragraph", segs: [seg], linkDefsChecked: commentBeforeContent };
          stack.push(para);
          markParentListItemHasChildren(stack);
        }
      }

      yield* readyEntries;
      readyEntries.length = 0;
      if (advancedRawLineTo !== null) lineIdx = advancedRawLineTo;
      else if (!isReplay) lineIdx += 1;
    }

    // Finalize remaining open blocks at EOF (may produce a final replay if a
    // continuation line's `%%` closed on the last line with trailing text).
    let resumedAtEof = false;
    while (stack.length > 1) {
      const topNode = tip();
      if (isVisibleLeaf(topNode)) {
        const resumed = tryFinalizeVisibleLeaf(topNode);
        if (resumed) {
          lineIdx = resumed.resumedLineIdx + 1;
          resumedAtEof = true;
          break;
        }
      }
      stack.pop();
    }
    yield* readyEntries;
    readyEntries.length = 0;
    if (!resumedAtEof) break;
  }
}

/**
 * Yield visible source lines of a Markdown document, skipping code blocks,
 * HTML blocks, comments, and non-text elements according to
 * `docs/obsidian-visible-markdown.md`.
 *
 * @param {string} markdown
 * @param {{ omitInlineCode?: boolean }} [options]
 * @returns {Generator<string>}
 */
export function* visibleSourceLines(markdown, { omitInlineCode = false } = {}) {
  for (const entry of visibleSourceEntries(markdown, { omitInlineCode })) {
    yield entry.text;
  }
}
