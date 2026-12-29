import { createHash } from "node:crypto";

export function sha256Hex(value) {
  return createHash("sha256").update(String(value || ""), "utf8").digest("hex");
}

export function normalizeManagedBlockBody(body = "") {
  return String(body || "").replace(/^\n+|\n+$/g, "");
}

/** Escape embedded managed-block markers in dynamic text while keeping other comments intact. */
export function escapeManagedMarkers(value) {
  return String(value ?? "").replace(/<!--(?=\s*plur1bus:managed:)/gi, "&lt;!--");
}

export function buildManagedBlock({ id, version = "4.2.18", body = "", attrs = {} }) {
  const normalizedBody = normalizeManagedBlockBody(body);
  const hash = `sha256:${sha256Hex(normalizedBody)}`;
  const attrText = Object.entries({ id, version, ...attrs, hash })
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${key}="${String(value).replace(/"/g, "&quot;")}"`)
    .join(" ");
  return [
    `<!-- plur1bus:managed:start ${attrText} -->`,
    normalizedBody,
    "<!-- plur1bus:managed:end -->",
  ].join("\n");
}

/** A task file must contain only complete, disjoint blocks with unique identities. */
export function validTaskMarkers(text, { taskFile = true } = {}) {
  let open = false;
  const ids = new Set();
  for (const [marker] of text.matchAll(/<!--\s*plur1bus:managed:[^>\r\n]*>?/g)) {
    if (marker === "<!-- plur1bus:managed:end -->" && open) {
      open = false;
      continue;
    }
    const start = marker.match(/^<!-- plur1bus:managed:start id="([^"]+)" [^>]* -->$/);
    if (open || !start || ids.has(start[1]) || marker.includes("<!--", 4) || marker.match(/\bid="/g)?.length !== 1) return false;
    // Stable task IDs are SHA-256 digests. Older releases used the review
    // item ID or a named suggestions block. Record files have their own IDs.
    if (taskFile && !/^task-(?:[a-f0-9]{64}|overview|suggestions|rbi-[\w.-]+|\d{1,9})$/.test(start[1])) return false;
    ids.add(start[1]);
    open = true;
  }
  return !open;
}

/** Compare a block body with the checksum in its start marker. Without exactly one checksum nothing matches. */
export function managedBlockChecksum(attrs, body) {
  const hashes = [...attrs.matchAll(/(?:^|\s)hash="([^"]*)"(?=\s|$)/g)];
  const expected = hashes.length === 1 ? hashes[0][1] : "";
  const normalizedBody = normalizeManagedBlockBody(body.replaceAll("\r\n", "\n"));
  const actual = `sha256:${sha256Hex(normalizedBody)}`;
  // Historical hashes may cover CRLF inside the body or a final LF.
  const matches = expected === actual || expected === `sha256:${sha256Hex(normalizedBody + "\n")}`
    || [normalizeManagedBlockBody(body), normalizedBody.replaceAll("\n", "\r\n")].some(legacy =>
      legacy !== normalizedBody && (expected === `sha256:${sha256Hex(legacy)}` || expected === `sha256:${sha256Hex(legacy + "\n")}`));
  return { matches, expected, actual, normalizedBody };
}

/** Replace the named block only when its saved checksum is intact. */
export function replaceManagedBlock(content, block, { remove = false } = {}) {
  const text = String(content || "");
  const taskFile = block.attrs?.type === "task" && block.id === "task-overview";
  if (!validTaskMarkers(text, { taskFile })) {
    return { changed: false, content: text, conflict: { type: "managed_block_structure", id: block.id } };
  }
  const next = buildManagedBlock(block);
  const marker = `id="${block.id}"`;
  const pattern = /<!-- plur1bus:managed:start ([\s\S]*?) -->([\s\S]*?)<!-- plur1bus:managed:end -->/g;
  let previousBody;
  let conflict = null;
  const output = text.replace(pattern, (match, attrs, body) => {
    if (!attrs.startsWith(marker + " ")) return match;
    const { matches, expected, actual, normalizedBody } = managedBlockChecksum(attrs, body);
    if (!matches) {
      conflict = { type: "managed_block_hash_mismatch", id: block.id, expected, actual };
      return match;
    }
    previousBody = normalizedBody;
    if (remove) return "";
    return match.replaceAll("\r\n", "\n") === next ? match : next;
  });
  if (conflict) return { changed: false, content: text, conflict };
  if (previousBody !== undefined) {
    if (!validTaskMarkers(output, { taskFile })) {
      return { changed: false, content: text, conflict: { type: "managed_block_structure", id: block.id } };
    }
    return { changed: output !== text, content: output, conflict: null, ...(block.attrs?.type === "task" ? { previousBody } : {}) };
  }
  if (remove) return { changed: false, content: text, conflict: null };
  if (block.attrs?.type === "task" && block.requireExisting) {
    return { changed: false, content: text, conflict: { type: "managed_block_missing", id: block.id } };
  }
  const sep = text && !text.endsWith("\n") ? "\n\n" : text ? "\n" : "";
  const appended = `${text}${sep}${next}\n`;
  if (!validTaskMarkers(appended, { taskFile })) {
    return { changed: false, content: text, conflict: { type: "managed_block_structure", id: block.id } };
  }
  return { changed: true, content: appended, conflict: null };
}
