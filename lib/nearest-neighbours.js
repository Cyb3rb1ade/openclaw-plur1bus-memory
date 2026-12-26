import { setImmediate as yieldToEventLoop } from "node:timers/promises";

// Compute time between two pauses.
const SLICE_MS = 10;
// Dimensions between two looks at the bound: most pairs are out after the first block.
const BLOCK = 256;

// Queries answered per pass over the table, and rows read at a time (reading
// 3,072 dimensions out of Arrow blocks the event loop).
export const QUERIES_PER_PASS = 500;
export const VECTOR_SCAN_BATCH = 100;

/** The `maxDistance` for a minimum score of the vector search. */
export const maxDistanceFor = (minScore) => 1 / minScore - 1;

/** Squared L2 distance as LanceDB reports it, or Infinity as soon as it exceeds `bound`. */
function squaredDistance(a, b, bound) {
  let sum = 0;
  let i = 0;
  while (i < a.length) {
    const end = Math.min(a.length, i + BLOCK);
    for (; i + 3 < end; i += 4) {
      const p = a[i] - b[i], q = a[i + 1] - b[i + 1], r = a[i + 2] - b[i + 2], s = a[i + 3] - b[i + 3];
      sum += p * p + q * q + r * r + s * s;
    }
    for (; i < end; i++) sum += (a[i] - b[i]) ** 2;
    if (sum > bound) return Infinity;
  }
  return sum;
}

/**
 * Exact nearest neighbours of many memories in a single pass over the rows.
 * One LanceDB vector search reads and decodes the whole table (at 5,450 rows of
 * 3,072 dimensions over 1 s of CPU, with an index hardly less because of the
 * refinement); here the pass is shared and a query costs about 10 ms.
 *
 * @param {object} options
 * @param {Iterable<object[]>|AsyncIterable<object[]>} options.batches Rows with `id` and `vector`
 * @param {Map<string, Float32Array>} options.queries Vector by memory ID; a memory is never its own neighbour
 * @param {number} options.limit
 * @param {number} options.maxDistance Squared L2 distance, inclusive
 * @param {(row: object, vector: Float32Array) => boolean} [options.accept] Called once per row with a vector
 * @returns {Promise<Map<string, string[]>>} Neighbour IDs per query, nearest first
 */
export async function nearestNeighbours({ batches, queries, limit, maxDistance, accept = () => true }) {
  const open = [...queries].map(([id, vector]) => ({ id, vector, hits: [] }));
  let sliceStart = performance.now();
  for await (const batch of batches) {
    for (const row of batch) {
      if (performance.now() - sliceStart > SLICE_MS) {
        await yieldToEventLoop();
        sliceStart = performance.now();
      }
      if (!row?.vector?.length) continue;
      const vector = row.vector instanceof Float32Array ? row.vector : Float32Array.from(row.vector);
      if (!accept(row, vector)) continue;
      for (const { id, vector: query, hits } of open) {
        if (id === row.id || query.length !== vector.length) continue;
        const distance = squaredDistance(query, vector, hits[limit - 1]?.distance ?? maxDistance);
        if (!(distance <= maxDistance)) continue;
        const twin = hits.findIndex(hit => hit.id === row.id);
        if (twin >= 0) {
          if (hits[twin].distance <= distance) continue;
          hits.splice(twin, 1);
        }
        const at = hits.findIndex(hit => distance < hit.distance || (distance === hit.distance && row.id < hit.id));
        hits.splice(at < 0 ? hits.length : at, 0, { id: row.id, distance });
        if (hits.length > limit) hits.pop();
      }
    }
  }
  return new Map(open.map(({ id, hits }) => [id, hits.map(hit => hit.id)]));
}
