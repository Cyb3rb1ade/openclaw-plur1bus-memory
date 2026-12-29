/**
 * lib/table-scan.js — read a LanceDB query page by page.
 *
 * Paging with offset() asks for the newest table version every time. A row that
 * is changed in between moves to the end and one that is deleted disappears, so
 * all later rows move up and the next page leaves one out. A stream reads the
 * table version of its first page to the end.
 */

/**
 * @param {() => object} buildQuery a new query without limit() and offset(); called again for each page only
 *   if the query cannot be streamed (adapters that have only toArray)
 * @param {{offset?: number, read?: (promise: Promise) => Promise}} [options] `offset`: rows to leave out,
 *   `read`: wraps every read, for timeouts
 * @returns {(size: number) => Promise<object[]>} the next page; fewer rows than `size` only at the end
 */
export function openRowPages(buildQuery, { offset = 0, read = (promise) => promise } = {}) {
  let position = offset;
  let batches = null;
  let ended = false;
  const rows = [];
  return async function nextPage(size) {
    if (!batches) {
      let query = buildQuery();
      if (typeof query.execute !== "function") {
        if (position > 0) {
          if (typeof query.offset !== "function") return [];
          query = query.offset(position);
        }
        const page = await read(query.limit(size).toArray());
        position += page?.length ?? 0;
        return page;
      }
      if (position > 0) query = query.offset(position);
      batches = query.execute({ maxBatchLength: size })[Symbol.asyncIterator]();
    }
    while (rows.length < size && !ended) {
      const { done, value } = await read(batches.next());
      if (done) ended = true;
      else for (const row of value.toArray()) rows.push(row);
    }
    return rows.splice(0, size);
  };
}
