/**
 * Embedding-space stamp for derived indexes (7.27.0): `.plur1bus/link-index.json` and
 * `.plur1bus/semantic-lens-index.json` are built from vectors of one embedding space. After a
 * re-embedding switch they describe the old space and count as stale until they are rebuilt:
 * the Semantic Lens and Conversation Reactivation fall back to base recall, the link discovery
 * starts from empty entries.
 *
 * The running engine registers the active space; without a registration nothing is stamped or
 * checked (the 7.26.1 behaviour). An unstamped index stays valid until a generation has been
 * switched to; after that it is stale.
 */

let active = null;

/**
 * Register the space the running engine embeds with.
 * @param {{space: string, switched: boolean}|null} value Fingerprint id of the active embedding and whether a re-embedding generation is active; null unregisters.
 */
export function setActiveEmbeddingSpace(value) {
  active = value && typeof value.space === "string" && value.space
    ? Object.freeze({ space: value.space, switched: value.switched === true })
    : null;
}

/** @returns {{space: string, switched: boolean}|null} */
export function getActiveEmbeddingSpace() {
  return active;
}

/**
 * Stamp value for a writer.
 * @param {{space: string, switched: boolean}|null} [current]
 * @returns {string|undefined} Space id, or undefined when none is registered.
 */
export function embeddingSpaceStamp(current = active) {
  return current?.space;
}

/**
 * Whether an index with this stamp was built in another space than the current one.
 * @param {unknown} stamp `embeddingSpace` field of the index (absent on indexes from before 7.27).
 * @param {{space: string, switched: boolean}|null} [current]
 */
export function isEmbeddingSpaceStale(stamp, current = active) {
  if (!current) return false;
  if (typeof stamp !== "string" || !stamp) return current.switched === true;
  return stamp !== current.space;
}
