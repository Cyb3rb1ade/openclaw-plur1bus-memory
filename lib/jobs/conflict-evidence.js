import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { removeTmpOnErrorSync } from "../atomic-file.js";
import { outputDirectory, outputFile } from "../vault-output.js";
import { ensurePrivateDir, tightenMode, PRIVATE_FILE_MODE } from "../private-fs.js";
import { appendJsonlLines } from "../sql-safety.js";

const digest = body => createHash("sha256").update(body).digest("hex");

export function validConflictConfidence(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Keep decision inputs in private files. Publish only a reference after a complete write. */
export function appendConflictEvidence(workspaceDir, name, data, metadata) {
  const dir = outputDirectory(workspaceDir, [".adaptive-learning"]);
  ensurePrivateDir(dir);
  const evidence = outputDirectory(dir, ["conflict-evidence"]);
  ensurePrivateDir(evidence);
  const evidenceId = randomUUID();
  const body = JSON.stringify(data);
  const record = { ...metadata, evidenceId, evidenceHash: digest(body) };
  const file = outputFile(evidence, evidenceId + ".json");
  const log = outputFile(dir, name);
  // Without its line in the log nothing refers to the evidence.
  removeTmpOnErrorSync(file, () => {
    writeFileSync(file, body, { flag: "wx", mode: 0o600 });
    appendJsonlLines(log, [record], { mode: PRIVATE_FILE_MODE });
  });
  tightenMode(log, PRIVATE_FILE_MODE);
  return record;
}

/** Legacy entries carry the data inline. Never use incomplete or mismatched evidence. */
export function readConflictEvidence(workspaceDir, record) {
  if (!record?.evidenceId) return record;
  try {
    if (!/^[a-f0-9-]{36}$/.test(record.evidenceId)) return null;
    const dir = outputDirectory(workspaceDir, [".adaptive-learning", "conflict-evidence"], false);
    if (!dir) return null;
    const body = readFileSync(outputFile(dir, record.evidenceId + ".json"), "utf8");
    if (digest(body) !== record.evidenceHash) return null;
    const data = JSON.parse(body);
    const ids = data.original ?? data;
    const expected = record.original ?? record;
    if (ids.newMemoryId !== expected.newMemoryId || ids.existingMemoryId !== expected.existingMemoryId) return null;
    return data;
  } catch {
    return null;
  }
}
