import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyConflictViaSafeUpdate,
  findResolvableConflict,
  resolutionApplyId,
  resolutionApplyText,
} from "../lib/jobs/apply-conflict-resolution.js";
import { createConfirmation } from "../lib/security.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const EXISTING = "00000000-0000-4000-8000-0000000000c1";
const NEW = "00000000-0000-4000-8000-0000000000c2";

describe("applyConflictViaSafeUpdate", () => {
  it("refuses without confirm", async () => {
    const out = await applyConflictViaSafeUpdate({}, { existingMemoryId: EXISTING, mergedText: "x", vector: [1] }, { confirm: false });
    assert.equal(out.ok, false);
    assert.equal(out.reason, "confirm_required");
  });

  it("applies only after nonce-bound confirm payload is complete", async () => {
    const root = makeTempDir("conflict-apply-");
    mkdirSync(join(root, ".adaptive-learning"), { recursive: true });
    writeFileSync(join(root, ".adaptive-learning", "conflict-resolved.jsonl"), `${JSON.stringify({
      original: { existingMemoryId: EXISTING, newMemoryId: NEW, existingText: "old", newText: "new" },
      resolution: "merge",
      recommendation: "apply_via_safe_reconsolidation",
      mergedText: "merged claim",
    })}\n`);
    const entry = findResolvableConflict(root, EXISTING);
    assert.equal(resolutionApplyId(entry), EXISTING);
    assert.equal(resolutionApplyText(entry), "merged claim");
    const confirm = createConfirmation({
      userId: "owner",
      chatId: "owner-dm",
      command: "conflict-apply",
      targetId: EXISTING,
    });
    assert.equal(confirm.command, "conflict-apply");
    assert.equal(confirm.targetId, EXISTING);
    let updated = 0;
    const db = {
      async getById(id) {
        if (id !== EXISTING) return null;
        return {
          id, text: "old", vector: [0.1, 0.2], status: "active",
          agentId: "agent-a", storedBy: "agent-a", scope: "agent-private",
        };
      },
      async store() {},
      async update() { updated += 1; },
    };
    const refused = await applyConflictViaSafeUpdate(db, {
      existingMemoryId: resolutionApplyId(entry),
      mergedText: resolutionApplyText(entry),
    }, { confirm: false, vector: [0.1, 0.2] });
    assert.equal(refused.ok, false);
    const applied = await applyConflictViaSafeUpdate(db, {
      existingMemoryId: resolutionApplyId(entry),
      mergedText: resolutionApplyText(entry),
    }, { confirm: true, vector: [0.1, 0.2] });
    assert.equal(applied.ok, true);
    assert.equal(updated, 1);
    rmSync(root, { recursive: true, force: true });
  });
});

it("V2-23: only the same confirmed resolution can repair an unavailable conflict audit", async () => {
  const { mutationAudit } = await import("../lib/sql-safety.js");
  const root = makeTempDir("conflict-proof-");
  const dir = makeTempDir("conflict-workspace-");
  const path = join(dir, ".adaptive-learning", "destructive-ops.jsonl");
  const audit = text => mutationAudit(root, dir, { agentId: "a" }, "plur1bus_curation", ["conflict", EXISTING, text]);
  mkdirSync(path, { recursive: true });
  assert.equal(audit("confirmed").finish({ event: "curation.conflict_apply", recordId: EXISTING }), false);
  rmSync(path, { recursive: true });
  assert.equal(audit("different").resume(), null);
  assert.equal(audit("confirmed").resume().ok, true);
  assert.equal(audit("confirmed").resume(), null);
});

it("a cut-off audit line neither swallows the next entry nor blocks a pending audit", async () => {
  const { appendDestructiveOpLog, mutationAudit } = await import("../lib/sql-safety.js");
  const root = makeTempDir("conflict-torn-");
  const dir = makeTempDir("conflict-torn-workspace-");
  const path = join(dir, ".adaptive-learning", "destructive-ops.jsonl");
  assert.equal(appendDestructiveOpLog(dir, { event: "first" }), true);
  assert.equal(appendDestructiveOpLog(dir, { event: "second" }), true);
  assert.equal(readFileSync(path, "utf8"), '{"event":"first"}\n{"event":"second"}\n', "complete logs keep their format");

  const audit = () => mutationAudit(root, dir, { agentId: "a" }, "plur1bus_curation", ["conflict", EXISTING, "torn"]);
  rmSync(path);
  mkdirSync(path);
  assert.equal(audit().finish({ event: "curation.conflict_apply", recordId: EXISTING }), false);
  rmSync(path, { recursive: true });
  // The disk filled up while the entry was written: everything but the last byte landed.
  const receipt = readdirSync(root).find((name) => name.startsWith(".pending-audit-"));
  const { event } = JSON.parse(readFileSync(join(root, receipt), "utf8").trim());
  const fragment = JSON.stringify(event).slice(0, -1);
  writeFileSync(path, fragment);
  assert.equal(audit().resume().ok, true);
  const lines = readFileSync(path, "utf8").split("\n");
  assert.equal(lines[0], fragment);
  assert.equal(JSON.parse(lines[1]).auditId, event.auditId);
  assert.equal(audit().resume(), null);
});
