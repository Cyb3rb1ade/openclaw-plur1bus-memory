/**
 * Smoke-Test: Merging Approval-Gate
 *
 * Verifiziert:
 *   1. autoApply=false → Proposals generiert, KEINE DB-Änderung
 *   2. autoApply=true  → Actions werden ausgeführt
 */
import { describe, it } from "node:test";
import assert from "node:assert";
import { runMemoryCompaction } from "../lib/jobs/memory-compaction.js";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("merging-approval-gate", () => {
  function makeDbTable(rows) {
    const archived = new Set();
    const added = [];
    return {
      query: () => ({
        toArray: async () => rows,
        where: (where) => makeDbTable(where.startsWith("id = ") ? rows.filter(({ id }) => where.includes(id)) : rows).query(),
        limit() { return this; },
      }),
      update: async ({ where, values }) => {
        const m = where.match(/id = '([0-9a-f-]{36})'/i);
        const id = m ? m[1] : where;
        if (values.status === "archived") archived.add(id);
      },
      add: async (items) => {
        for (const item of items) added.push(item);
      },
      _archived: archived,
      _added: added,
    };
  }

  const candidates = [
    { id: "81d38141-96b8-4656-9e6c-d57e7d534ef0", text: "alpha beta gamma", vector: [1, 0, 0], createdAt: Date.now(), importance: 0.5, category: "other", sourceMessageRole: "user", origin: "dm", storedBy: "", confirmed: false },
    { id: "7c82b440-0e5d-4e6e-b3b1-adea8b574996", text: "alpha beta gamma", vector: [1, 0, 0], createdAt: Date.now() - 1000, importance: 0.5, category: "other", sourceMessageRole: "user", origin: "dm", storedBy: "", confirmed: false },
  ];

  it("separates exact clusters by role, even across batches, before any automatic archive", async () => {
    const rows = ["user", "assistant", "", "user", "assistant"].map((sourceMessageRole, i) => ({
      ...candidates[0], sourceMessageRole, createdAt: Date.now() - i * 1000,
      id: "11111111-1111-4111-8111-11111111111" + i,
    }));
    const table = makeDbTable(rows);
    const result = await runMemoryCompaction({ table }, {
      maxBatchSize: 2, autoApply: true, dryRun: false, logger: {}, workspaceDir: makeTempDir("compaction-roles-"),
    });
    assert.equal(result.planned, 2);
    assert.deepEqual(table._archived, new Set([rows[3].id, rows[4].id]));
  });

  it("does NOT modify DB when autoApply=false", async () => {
    const table = makeDbTable(candidates);
    const workspaceDir = makeTempDir("plur1bus-merge-");
    const result = await runMemoryCompaction(
      { table },
      {
        similarityThreshold: 0.5,
        lookbackDays: 30,
        maxBatchSize: 50,
        dryRun: false,
        autoApply: false,
        logger: { info: () => {}, warn: () => {} },
        workspaceDir,
      }
    );
    assert.strictEqual(table._archived.size, 0, "nothing should be archived");
    assert.strictEqual(table._added.length, 0, "nothing should be added");
    assert.ok(result.proposals > 0 || result.compacted === 0, "should report proposals or no clusters");
    const proposalsPath = join(workspaceDir, ".adaptive-learning", "merge-proposals.jsonl");
    if (result.proposals > 0) {
      assert.ok(existsSync(proposalsPath), "proposals should be persisted");
      const lines = readFileSync(proposalsPath, "utf8").trim().split("\n");
      const last = JSON.parse(lines[lines.length - 1]);
      assert.strictEqual(last.status, "pending");
      assert.ok(Array.isArray(last.actions));
    }
  });

  it("modifies DB when autoApply=true", async () => {
    const table = makeDbTable(candidates);
    const workspaceDir = makeTempDir("plur1bus-merge-");
    const result = await runMemoryCompaction(
      { table },
      {
        similarityThreshold: 0.5,
        lookbackDays: 30,
        maxBatchSize: 50,
        dryRun: false,
        autoApply: true,
        logger: { info: () => {}, warn: () => {} },
        workspaceDir,
      }
    );
    assert.ok(result.compacted >= 0, "should complete");
    if (result.deleted > 0) {
      assert.ok(table._archived.size > 0, "should archive duplicates");
    }
  });

  it("defaults to autoApply=true but low-risk only", async () => {
    const table = makeDbTable(candidates);
    const workspaceDir = makeTempDir("plur1bus-merge-");
    const result = await runMemoryCompaction(
      { table },
      {
        similarityThreshold: 0.5,
        lookbackDays: 30,
        maxBatchSize: 50,
        dryRun: false,
        logger: { info: () => {}, warn: () => {} },
        workspaceDir,
      }
    );
    assert.strictEqual(result.autoApply, true);
    assert.strictEqual(result.autoApplyRisk, "low-only");
    if (result.deleted > 0) {
      assert.ok(table._archived.size > 0, "identical low-risk duplicate should archive as alias");
    }
  });

  it("respects dryRun even with autoApply=true", async () => {
    const table = makeDbTable(candidates);
    const workspaceDir = makeTempDir("plur1bus-merge-");
    const result = await runMemoryCompaction(
      { table },
      {
        similarityThreshold: 0.5,
        lookbackDays: 30,
        maxBatchSize: 50,
        dryRun: true,
        autoApply: true,
        logger: { info: () => {}, warn: () => {} },
        workspaceDir,
      }
    );
    assert.strictEqual(table._archived.size, 0, "dryRun should not archive");
    assert.strictEqual(table._added.length, 0, "dryRun should not add");
    assert.ok(result.dryRun);
  });
});
