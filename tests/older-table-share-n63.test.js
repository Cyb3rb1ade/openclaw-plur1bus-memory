/**
 * A table from an older release gets its later columns through `addColumns`, which makes the
 * numeric ones Int64; LanceDB returns those as BigInt. A new shared table has Float64 columns.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";

import { internalsOf } from "../engine/internals.js";
import { stableDirectoryCapabilitiesSupported } from "../lib/directory-capability.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { migrateLegacySharedRows } from "../lib/shared-memory-migration.js";
import { flatEmbedder, principal, setup, userAgent } from "./helpers/shared-workspace-engine.js";

const ID = "11111111-1111-4111-8111-111111111111";
const TEXT = "The office plants are watered every Tuesday morning.";

async function setupOlderTable(t, extra) {
  const { engine, baseDbPath, workspaceDir } = setup("older-table-");
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const { workspaceAliases, workspaceIdentity } = resolveMemoryRequestContext({ agentId: "anna", workspaceDir });
  mkdirSync(join(baseDbPath, "anna"), { recursive: true });
  const db = await lancedb.connect(join(baseDbPath, "anna"));
  const table = await db.createTable("memories", [{
    id: ID, text: TEXT, vector: await flatEmbedder().embed(), importance: 0.5, category: "fact",
    createdAt: Date.now(), agentId: "anna", storedBy: "anna", workspaceId: "", ...extra(workspaceIdentity),
  }]);
  table.close();
  db.close();
  return { engine, workspaceDir, workspaceAliases };
}

const expiryType = (engine) => internalsOf(engine).pool.withWriteDb("anna", async (db) => {
  await db.init();
  return typeof (await db.getById(ID)).expiresAt;
});

describe("rows of a table with columns added later", () => {
  it("can be shared", async (t) => {
    const { engine } = await setupOlderTable(t, () => ({ scope: "agent-private" }));
    assert.equal(await expiryType(engine), "bigint", "the setup has an Int64 column");

    const { sharedId } = await engine.memory.share(ID, "workspace", principal("anna"), userAgent);

    const listed = await engine.memory.list({ topic: "office plants" }, principal("bernd"), userAgent);
    assert.deepEqual(listed.items.map((card) => [card.id, card.text]), [[sharedId, TEXT]]);
  });

  it("are migrated by migrate-legacy-shared", {
    skip: !stableDirectoryCapabilitiesSupported() && `fd-backed directory capabilities are unavailable on ${process.platform}`,
  }, async (t) => {
    const { engine, workspaceDir, workspaceAliases } = await setupOlderTable(t, (workspaceKey) => ({ scope: "workspace_shared", workspaceKey }));
    assert.equal(await expiryType(engine), "bigint", "the setup has an Int64 column");
    const { pool, sharedMemoryPool } = internalsOf(engine);
    const run = async (apply) => {
      const result = await migrateLegacySharedRows({
        privatePool: pool, sharedPool: sharedMemoryPool, embeddings: flatEmbedder(), agentId: "anna", workspaceAliases, apply, reportDir: workspaceDir,
      });
      assert.deepEqual(JSON.parse(readFileSync(result.reportPath, "utf8")).repair, []);
      assert.equal(result.incomplete, false);
      return [result.planned, result.migrated, result.alreadyMigrated];
    };

    assert.deepEqual(await run(false), [1, 0, 0]);
    assert.deepEqual(await run(true), [0, 1, 0]);
    assert.deepEqual(await run(true), [0, 0, 1]);
  });
});
