import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { connect } from "@lancedb/lancedb";

import {
  createLanceGenerationBackend,
  stableNonVectorRowHash,
} from "../lib/reembedding/lance-backend.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const rows = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    vector: [0.1, 0.2, 0.3],
    text: "first memory",
    agentId: "agent-a",
    workspaceId: "workspace:v1:alpha",
    status: "active",
    createdAt: 100,
    validFrom: 50,
    validUntil: 0,
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    vector: [0.4, 0.5, 0.6],
    text: "archived memory",
    agentId: "agent-a",
    workspaceId: "workspace:v1:alpha",
    status: "archived",
    createdAt: 200,
    validFrom: 150,
    validUntil: 190,
  },
];

describe("quarantined LanceDB reembedding generations", () => {
  let root;
  let activeRoot;
  let stateRoot;
  let sourceTable;
  let sourceDb;

  beforeEach(async () => {
    root = makeTempDir("plur1bus-reembedding-lance-");
    activeRoot = join(root, "active");
    stateRoot = join(root, "state");
    sourceDb = await connect(join(activeRoot, "agent-a"));
    sourceTable = await sourceDb.createTable("memories", rows);
  });

  function sizeBackend(t) {
    const backend = createLanceGenerationBackend({
      stateRoot, activeRoot, activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    t.after(() => backend.close());
    return backend;
  }

  // Run the real filesystem operation after pruning the entry it was about to inspect.
  function beforePath(t, fsApi, method, candidate, action) {
    const original = fsApi[method];
    const hook = t.mock.method(fsApi, method, (path, ...args) => {
      if (path === candidate) action();
      return original(path, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports(); });
  }

  it("keeps the table descriptor when the size walk root vanishes before readdir", async (t) => {
    const backend = sizeBackend(t);
    const partition = fs.realpathSync(join(activeRoot, "agent-a"));
    beforePath(t, fs.promises, "readdir", partition, () => fs.renameSync(partition, join(root, "pruned")));
    const [inventory] = await backend.inventoryActiveGeneration();
    assert.equal(inventory.tables[0].rowCount, rows.length);
    assert.equal(inventory.tables[0].estimatedBytes, 0);
  });

  for (const method of ["realpathSync", "lstat", "readdir"]) {
    it(`counts surviving generation files when Lance prunes an entry before ${method}`, async (t) => {
      const backend = sizeBackend(t);
      const dir = join(fs.realpathSync(stateRoot), "generations", "old", "memories.lance");
      mkdirSync(dir, { recursive: true });
      fs.writeFileSync(join(dir, "keep.lance"), "keep");
      const candidate = join(dir, method === "readdir" ? "_transactions" : "old.txn");
      if (method === "readdir") mkdirSync(candidate);
      else fs.writeFileSync(candidate, "gone");
      beforePath(t, method === "realpathSync" ? fs : fs.promises, method, candidate, () => rmSync(candidate, { recursive: true }));
      const [generation] = await backend.listGenerations();
      assert.equal(fs.existsSync(candidate), false);
      assert.equal(generation.bytes, 4);
    });
  }

  it("propagates an abort even when the size root vanishes", async (t) => {
    const backend = sizeBackend(t);
    const controller = new AbortController();
    const partition = fs.realpathSync(join(activeRoot, "agent-a"));
    beforePath(t, fs.promises, "readdir", partition, () => {
      controller.abort();
      fs.renameSync(partition, join(root, "pruned"));
    });
    await assert.rejects(backend.inventoryActiveGeneration({ signal: controller.signal }), { name: "AbortError" });
  });

  it("propagates size walk I/O errors other than ENOENT", async (t) => {
    const backend = sizeBackend(t);
    const partition = fs.realpathSync(join(activeRoot, "agent-a"));
    beforePath(t, fs.promises, "readdir", partition, () => { throw Object.assign(new Error("read failed"), { code: "EIO" }); });
    await assert.rejects(backend.inventoryActiveGeneration(), { code: "EIO" });
  });

  it("lists no generations when the generations root disappeared", async (t) => {
    const backend = sizeBackend(t);
    fs.rmdirSync(join(stateRoot, "generations"));
    assert.deepEqual(await backend.listGenerations(), []);
  });

  it("skips a generation pruned after listing and keeps its siblings", async (t) => {
    const backend = sizeBackend(t);
    const generations = fs.realpathSync(join(stateRoot, "generations"));
    const gone = join(generations, "gone");
    mkdirSync(gone);
    mkdirSync(join(generations, "kept"));
    beforePath(t, fs.promises, "lstat", gone, () => fs.rmdirSync(gone));
    assert.deepEqual((await backend.listGenerations()).map((entry) => entry.generation), ["kept"]);
  });

  it("keeps the live table in the size estimate when a Lance transaction vanishes during path validation", async (t) => {
    const backend = createLanceGenerationBackend({
      stateRoot, activeRoot, activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    const directory = join(activeRoot, "agent-a", "memories.lance", "_transactions");
    mkdirSync(directory, { recursive: true });
    const candidate = join(fs.realpathSync(directory), "inventory-race.txn");
    try {
      const before = (await backend.inventoryActiveGeneration())[0].tables[0];
      fs.writeFileSync(candidate, "temporary transaction");
      const exists = fs.existsSync;
      const check = t.mock.method(fs, "existsSync", (path) => {
        const found = exists(path);
        // Lance optimizes the table between existsSync and realpathSync.
        if (found && path === candidate) fs.unlinkSync(candidate);
        return found;
      });
      syncBuiltinESMExports();
      t.after(() => { check.mock.restore(); syncBuiltinESMExports(); });
      const after = (await backend.inventoryActiveGeneration())[0].tables[0];
      assert.equal(exists(candidate), false);
      assert.equal(after.rowCount, 2);
      assert.equal(after.estimatedBytes, before.estimatedBytes);
      assert.ok(after.estimatedBytes > 0);
    } finally {
      await backend.close();
    }
  });

  it("honors the inventory AbortSignal on the real Lance backend without creating a target generation", async () => {
    const backend = createLanceGenerationBackend({
      stateRoot,
      activeRoot,
      activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    const controller = new AbortController();
    controller.abort(new Error("operator cancelled inventory"));
    try {
      await assert.rejects(
        backend.inventoryActiveGeneration({ signal: controller.signal }),
        (error) => error?.name === "AbortError",
      );
    } finally {
      await backend.close();
    }
  });

  it("honors an abort that arrives after a live Lance schema read", async () => {
    const controller = new AbortController();
    const backend = createLanceGenerationBackend({
      stateRoot,
      activeRoot,
      activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
      connect: async (path) => {
        const db = await connect(path);
        return new Proxy(db, {
          get(target, property, receiver) {
            if (property === "openTable") {
              return async (name) => {
                const table = await target.openTable(name);
                return new Proxy(table, {
                  get(tableTarget, tableProperty, tableReceiver) {
                    if (tableProperty === "schema") {
                      return async () => {
                        const schema = await tableTarget.schema();
                        controller.abort(new Error("operator cancelled after schema"));
                        return schema;
                      };
                    }
                    const value = Reflect.get(tableTarget, tableProperty, tableReceiver);
                    return typeof value === "function" ? value.bind(tableTarget) : value;
                  },
                });
              };
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    });
    try {
      await assert.rejects(
        backend.inventoryActiveGeneration({ signal: controller.signal }),
        (error) => error?.name === "AbortError",
      );
    } finally {
      await backend.close();
    }
  });

  afterEach(async () => {
    await sourceTable?.close?.();
    await sourceDb?.close?.();
    rmSync(root, { recursive: true, force: true });
  });

  it("copies every non-vector field exactly and never mutates the source", async () => {
    const sourceVersionBefore = await sourceTable.version();
    const backend = createLanceGenerationBackend({
      stateRoot,
      activeRoot,
      activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    try {
      const inventory = await backend.inventoryActiveGeneration();
      assert.equal(inventory.length, 1);
      assert.equal(inventory[0].tables[0].rowCount, 2);
      assert.equal(inventory[0].tables[0].dimensions, 3);

      await backend.createQuarantinedGeneration({
        generation: "generation-target",
        fingerprintId: "embedding:v1:sha256:target",
        dimensions: 4,
        tables: inventory[0].tables,
      });
      const sourceRows = await backend.readSourceBatch("agent-a/memories", { offset: 0, limit: 10 });
      const migrated = sourceRows.map((row, index) => ({
        ...row,
        vector: [index, index + 0.1, index + 0.2, index + 0.3],
      }));
      await backend.writeTargetBatch("generation-target", "agent-a/memories", migrated);
      const readBack = await backend.readBackTargetRows(
        "generation-target",
        "agent-a/memories",
        rows.map((row) => row.id),
      );

      assert.deepStrictEqual(
        readBack.map(stableNonVectorRowHash),
        sourceRows.map(stableNonVectorRowHash),
      );
      const recalled = await backend.searchTarget(
        "generation-target",
        "agent-a/memories",
        migrated[0].vector,
        { limit: 2 },
      );
      assert.equal(recalled[0].id, migrated[0].id);
      assert.equal(await sourceTable.version(), sourceVersionBefore);
      assert.deepStrictEqual((await sourceTable.query().toArray()).map((row) => row.text).sort(), rows.map((row) => row.text).sort());
      const validation = await backend.validateGeneration("generation-target");
      assert.deepStrictEqual(validation, { tables: 1, rows: 2, dimensions: 4 });
    } finally {
      await backend.close();
    }
  });

  it("refreshes a cached source table before inventorying or reading external writes", async () => {
    const backend = createLanceGenerationBackend({
      stateRoot,
      activeRoot,
      activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    const externallyWritten = {
      ...rows[0],
      id: "33333333-3333-4333-8333-333333333333",
      text: "memory written through the active runtime",
    };
    try {
      const initial = await backend.inventoryActiveGeneration();
      assert.equal(initial[0].tables[0].rowCount, 2);

      await sourceTable.add([externallyWritten]);

      const refreshed = await backend.inventoryActiveGeneration();
      assert.equal(refreshed[0].tables[0].rowCount, 3);
      const sourceRows = await backend.readSourceBatch("agent-a/memories", { offset: 0, limit: 10 });
      assert.deepEqual(
        sourceRows.map((row) => row.id).sort(),
        [...rows.map((row) => row.id), externallyWritten.id].sort(),
      );
    } finally {
      await backend.close();
    }
  });

  it("refuses existing generations, unsafe ids, duplicate rows, and invalid vectors", async () => {
    const backend = createLanceGenerationBackend({
      stateRoot,
      activeRoot,
      activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    try {
      const tables = (await backend.inventoryActiveGeneration())[0].tables;
      await backend.createQuarantinedGeneration({
        generation: "generation-target",
        fingerprintId: "embedding:v1:sha256:target",
        dimensions: 4,
        tables,
      });
      await assert.rejects(
        backend.createQuarantinedGeneration({ generation: "generation-target", dimensions: 4, tables }),
        /already exists/,
      );
      await assert.rejects(
        backend.createQuarantinedGeneration({ generation: "../escape", dimensions: 4, tables }),
        /generation id/,
      );
      await assert.rejects(
        backend.writeTargetBatch("generation-target", "agent-a/memories", [
          { ...rows[0], vector: [0, 1, 2, 3] },
          { ...rows[0], vector: [0, 1, 2, 3] },
        ]),
        /duplicate target row id/,
      );
      await assert.rejects(
        backend.writeTargetBatch("generation-target", "agent-a/memories", [
          { ...rows[0], vector: [0, 1, Number.NaN, 3] },
        ]),
        /finite target vector/,
      );
    } finally {
      await backend.close();
    }
  });

  it("N62-C-2: a batch repeated after a crash keeps the stored vector, changed metadata is still a conflict", async () => {
    const backend = createLanceGenerationBackend({
      stateRoot,
      activeRoot,
      activeGeneration: "generation-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    try {
      const [inventory] = await backend.inventoryActiveGeneration();
      await backend.createQuarantinedGeneration({
        generation: "generation-target",
        fingerprintId: "embedding:v1:sha256:target",
        dimensions: 4,
        tables: inventory.tables,
      });
      const sourceRows = await backend.readSourceBatch("agent-a/memories", { offset: 0, limit: 10 });
      // Doubles as a provider sends them; the table stores Float32.
      const embed = (drift) => sourceRows.map((row, index) => ({ ...row, vector: [0.1, 0.2 + index / 7, 0.3, 0.012345678901 + drift] }));
      const ids = sourceRows.map((row) => row.id);
      assert.deepEqual(await backend.writeTargetBatch("generation-target", "agent-a/memories", embed(0)), { added: 2, existing: 0 });
      const stored = await backend.readBackTargetRows("generation-target", "agent-a/memories", ids);
      for (const drift of [0, 1e-6]) {
        assert.deepEqual(await backend.writeTargetBatch("generation-target", "agent-a/memories", embed(drift)), { added: 0, existing: 2 });
      }
      assert.deepEqual(await backend.readBackTargetRows("generation-target", "agent-a/memories", ids), stored);
      await assert.rejects(
        backend.writeTargetBatch("generation-target", "agent-a/memories", embed(0).map((row) => ({ ...row, text: `${row.text} changed` }))),
        /target row conflict/,
      );
    } finally {
      await backend.close();
    }
  });

  it("preserves the configured writer namespace inside a target generation", async () => {
    const backend = createLanceGenerationBackend({
      stateRoot,
      activeRoot,
      activeNamespace: "lab",
      activeGeneration: "legacy-active",
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    try {
      const tables = (await backend.inventoryActiveGeneration())[0].tables;
      await backend.createQuarantinedGeneration({
        generation: "generation-named",
        fingerprintId: "embedding:v1:sha256:target",
        dimensions: 4,
        tables,
      });
      const sourceRows = await backend.readSourceBatch("agent-a/memories", { offset: 0, limit: 10 });
      await backend.writeTargetBatch("generation-named", "agent-a/memories", sourceRows.map((row) => ({
        ...row,
        vector: [1, 2, 3, 4],
      })));
      const namedDb = await connect(join(stateRoot, "generations", "generation-named", "lab", "agent-a"));
      const namedTable = await namedDb.openTable("memories");
      assert.equal(await namedTable.countRows(), sourceRows.length);
      await namedTable.close();
      await namedDb.close();
    } finally {
      await backend.close();
    }
  });

  it("migrates private and shared pools while excluding control-plane directories", async () => {
    const colocatedRoot = join(root, "colocated");
    const privateDb = await connect(join(colocatedRoot, "agent-a"));
    const privateTable = await privateDb.createTable("memories", rows);
    const workspaceKey = `w-${"a".repeat(62)}`;
    const userKey = `u-${"b".repeat(62)}`;
    const workspaceDb = await connect(join(colocatedRoot, ".plur1bus-shared", "workspaces", workspaceKey));
    const workspaceTable = await workspaceDb.createTable("memories", [{ ...rows[0], id: "33333333-3333-4333-8333-333333333333" }]);
    const userDb = await connect(join(colocatedRoot, ".plur1bus-shared", "users", userKey));
    const userTable = await userDb.createTable("memories", [{ ...rows[1], id: "44444444-4444-4444-8444-444444444444" }]);
    mkdirSync(join(colocatedRoot, "control"), { recursive: true });
    mkdirSync(join(colocatedRoot, "generations"), { recursive: true });
    // The destructive-op log and the egress audit write here; a dot directory is never an agent partition.
    mkdirSync(join(colocatedRoot, ".adaptive-learning"), { recursive: true });
    const backend = createLanceGenerationBackend({
      stateRoot: colocatedRoot,
      activeRoot: colocatedRoot,
      activeSharedBaseDir: colocatedRoot,
      activeGeneration: "legacy-active",
      activeSelection: { mode: "legacy" },
      activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" },
    });
    try {
      const inventory = await backend.inventoryActiveGeneration();
      assert.deepEqual(inventory[0].tables.map(({ tableId }) => tableId), [
        `agent-a/memories`,
        `shared/users/${userKey}/memories`,
        `shared/workspaces/${workspaceKey}/memories`,
      ]);
      await backend.createQuarantinedGeneration({
        generation: "generation-all",
        fingerprintId: "embedding:v1:sha256:target",
        dimensions: 4,
        tables: inventory[0].tables,
      });
      for (const descriptor of inventory[0].tables) {
        const sourceRows = await backend.readSourceBatch(descriptor.tableId, { limit: 10 });
        await backend.writeTargetBatch("generation-all", descriptor.tableId, sourceRows.map((row) => ({
          ...row,
          vector: [1, 2, 3, 4],
        })));
      }
      assert.deepEqual(await backend.validateGeneration("generation-all"), { tables: 3, rows: 4, dimensions: 4 });
      const migratedWorkspace = await connect(join(
        colocatedRoot, "generations", "generation-all", ".plur1bus-shared", "workspaces", workspaceKey,
      ));
      const migratedUser = await connect(join(
        colocatedRoot, "generations", "generation-all", ".plur1bus-shared", "users", userKey,
      ));
      assert.equal(await (await migratedWorkspace.openTable("memories")).countRows(), 1);
      assert.equal(await (await migratedUser.openTable("memories")).countRows(), 1);
      await migratedWorkspace.close();
      await migratedUser.close();
    } finally {
      await backend.close();
      await privateTable.close();
      await privateDb.close();
      await workspaceTable.close();
      await workspaceDb.close();
      await userTable.close();
      await userDb.close();
    }
  });
});
