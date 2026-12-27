import { posix } from "node:path";

/**
 * Build the Dataview query of one record collection.
 * @param {object} options Collection, record type, columns, filter, sort order and review root.
 * @returns {string} Fenced Dataview block.
 */
export function dataviewTableBlock({ collection, type, columns = [], where = "", sort = "updatedAt DESC", reviewRoot = "plur1bus" }) {
  const fields = columns.length ? columns.join(", ") : "status, risk, scope, trustLevel, agentId, updatedAt";
  const filters = [`plur1bus_type = "${type}"`];
  if (where) filters.push(where);
  return [
    "```dataview",
    `TABLE ${fields}`,
    `FROM "${posix.join(reviewRoot.replaceAll("\\", "/"), "records", collection)}"`,
    `WHERE ${filters.join(" AND ")}`,
    sort ? `SORT ${sort}` : "",
    "```",
  ].filter(Boolean).join("\n");
}
