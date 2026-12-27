import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { appendCurationLog } from "../engine/knowledge/knowledge-pending.js";
import { logAclViolation } from "../lib/acl-middleware.js";
import { ContradictionDetector } from "../lib/contradiction-detector.js";
import { InterpretationOverlayStore } from "../lib/interpretation-overlay.js";
import { appendConflictEvidence } from "../lib/jobs/conflict-evidence.js";
import { mutationAudit } from "../lib/sql-safety.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const FRAGMENT = '{"id":"torn","sta';
const writers = {
  "curation log": dir => {
    appendCurationLog(dir, "main", { event: "memory.stored" });
    return join(dir, ".adaptive-learning", "curation-log.jsonl");
  },
  "ACL audit": dir => {
    logAclViolation({ workspaceDir: dir, agentId: "main" }, { id: "m1" }, "acl.violation");
    return join(dir, ".adaptive-learning", "acl-audit.jsonl");
  },
  "interpretation overlays": async dir => {
    const store = new InterpretationOverlayStore(dir);
    await store.append({ targetMemoryId: "m1", shiftType: "confidence", shiftDescription: "x", triggerContext: String(Math.random()) });
    return store.filePath;
  },
  contradictions: async dir => {
    const detector = new ContradictionDetector({ llm: async () => "no", workspaceDir: dir });
    await detector._append({ id: "c1" });
    return detector.filePath;
  },
  "conflict evidence": dir => {
    appendConflictEvidence(dir, "conflicts.jsonl", { text: "x" }, { id: "e1" });
    const find = at => readdirSync(at, { withFileTypes: true }).map(entry => entry.isDirectory()
      ? find(join(at, entry.name)) : entry.name === "conflicts.jsonl" && join(at, entry.name)).find(Boolean);
    return find(dir);
  },
};

for (const [name, write] of Object.entries(writers)) {
  test(`N58-F-1 ${name}: a cut-off line does not swallow the next entry`, async () => {
    const dir = makeTempDir();
    const file = await write(dir);
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
    appendFileSync(file, FRAGMENT);
    assert.equal(await write(dir), file);
    const lines = readFileSync(file, "utf8").split("\n");
    assert.equal(lines.length, 4);
    assert.ok(JSON.parse(lines[0]));
    assert.equal(lines[1], FRAGMENT);
    assert.ok(JSON.parse(lines[2]));
    assert.equal(lines[3], "");
  });
}

/** A receipt left behind because the audit log could not be written. */
function pendingReceipt() {
  const root = makeTempDir();
  const dir = makeTempDir();
  const log = join(dir, ".adaptive-learning", "destructive-ops.jsonl");
  const audit = () => mutationAudit(root, dir, { agentId: "main" }, "plur1bus_curation", ["drop", "secret request"]);
  mkdirSync(log, { recursive: true });
  assert.equal(audit().finish({ event: "curation.drop", note: "secret content" }), false);
  rmSync(log, { recursive: true });
  const receipt = join(root, readdirSync(root).find(name => name.startsWith(".pending-audit-")));
  const entries = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : []);
  return { audit, receipt, log, entries, line: readFileSync(receipt, "utf8") };
}

for (const [name, cut] of [["empty", () => ""], ["cut off", line => line.slice(0, 90)]]) {
  test(`N58-F-2 a receipt (${name}) is recorded as unreadable, not as finished`, t => {
    const { audit, receipt, log, entries, line } = pendingReceipt();
    writeFileSync(receipt, cut(line));
    const warn = t.mock.method(console, "warn", () => {});
    // While the audit log is still unavailable the receipt stays open.
    mkdirSync(log, { recursive: true });
    assert.equal(audit().resume().ok, false);
    rmSync(log, { recursive: true });
    assert.equal(audit().resume(), null, "the request itself runs again");
    assert.deepEqual(entries().map(entry => [entry.event, entry.source, entry.agentId]), [["audit.receipt_unreadable", "plur1bus_curation", "main"]]);
    assert.ok(warn.mock.calls.some(call => /receipt cut off/.test(call.arguments[0])));
    assert.ok(warn.mock.calls.every(call => !/secret/.test(call.arguments.join(" "))));
    // Closed from here on, and usable for the next outstanding audit.
    assert.equal(audit().resume(), null);
    assert.equal(entries().length, 1);
    rmSync(log);
    mkdirSync(log, { recursive: true });
    assert.equal(audit().finish({ event: "curation.drop" }), false);
    rmSync(log, { recursive: true });
    assert.equal(audit().resume().event.event, "curation.drop");
  });
}

test("N58-F-2 a cut-off closing line completes the readable event without a second entry", t => {
  const { audit, receipt, entries } = pendingReceipt();
  t.mock.method(console, "warn", () => {});
  assert.equal(audit().resume().ok, true);
  const [event, done] = readFileSync(receipt, "utf8").split("\n");
  writeFileSync(receipt, `${event}\n${done.slice(0, 20)}`);
  assert.equal(audit().resume().ok, true);
  assert.deepEqual(entries().map(entry => entry.event), ["curation.drop"]);
  assert.equal(audit().resume(), null);
});

test("N58-F-2 a readable receipt with a foreign key stays an error", () => {
  const { audit, receipt, entries, line } = pendingReceipt();
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(line), key: "0".repeat(64) }) + "\n");
  assert.throws(() => audit().resume(), /Audit receipt mismatch/);
  assert.deepEqual(entries(), []);
});
