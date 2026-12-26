import { sha256Hex } from "./managed-blocks.js";

export const REQUIRED_RECORD_FIELDS = Object.freeze([
  "plur1bus_type",
  "plur1bus_id",
  "status",
  "risk",
  "scope",
  "trustLevel",
  "origin",
  "agentId",
  "createdAt",
  "updatedAt",
]);

/** Use a path digest for anonymous files, including empty YAML lists. */
export function anonymousSourceId(path) {
  return "path-" + sha256Hex(path);
}

/** Only non-empty scalar IDs can identify a physical record. */
export function usableRecordId(id) {
  return (typeof id === "string" && id.trim().length > 0) || Number.isFinite(id);
}

/** Use the same presence test when opening and closing maintenance tasks. */
export function missingRecordField(record, field) {
  const value = record[field];
  return field === "plur1bus_id" ? !usableRecordId(value) : !String(value ?? "").trim();
}

/** Identify missing metadata by scalar source ID or physical path. */
export function findMissingRecordProperties(records = []) {
  const findings = [];
  const counts = new Map();
  const ids = records.map(record => [record.plur1bus_id, record.id].find(usableRecordId));
  for (const id of ids) counts.set(String(id), (counts.get(String(id)) || 0) + 1);
  for (const [i, record] of records.entries()) {
    const id = ids[i] === undefined || counts.get(String(ids[i])) > 1 ? anonymousSourceId(record.path) : ids[i];
    for (const field of REQUIRED_RECORD_FIELDS) {
      if (missingRecordField(record, field)) {
        findings.push({ type: "task", id: `missing-${field}-${id}`, target: record.path || record.plur1bus_id, status: "pending", risk: "low", reason: `Missing frontmatter field: ${field}` });
      }
    }
  }
  return findings;
}
