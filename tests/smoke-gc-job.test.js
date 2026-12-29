import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGcJob } from "../lib/jobs/gc-job.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("GC Job smoke", () => {
  it("returns error when missing baseDbPath", async () => {
    const result = await runGcJob({});
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, "missing_args");
  });

  it("returns error when missing dbPool", async () => {
    const result = await runGcJob({ baseDbPath: "/tmp/test" });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, "missing_args");
  });

  it("skips when no policy configured", async () => {
    const mockPool = {
      getDb: () => ({}),
    };
    const result = await runGcJob({
      baseDbPath: "/tmp/nonexistent-gc-path-" + Date.now(),
      dbPool: mockPool,
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.reason, "no_policy");
  });

  it("never leases reembedding control-plane directories as agent databases", async () => {
    const root = makeTempDir("plur1bus-gc-control-plane-");
    mkdirSync(join(root, "control"), { recursive: true });
    mkdirSync(join(root, "generations", "candidate"), { recursive: true });
    mkdirSync(join(root, "real-agent"), { recursive: true });
    writeFileSync(join(root, "real-agent", "memories.lance"), "fixture");
    const leased = [];
    const result = await runGcJob({
      baseDbPath: root,
      dbPool: {
        async withDb(agentId, operation) {
          leased.push(agentId);
          return operation({ scanActive: async () => [] });
        },
      },
      policy: { maxMemoryCount: 100 },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(leased, ["real-agent"]);
  });
});

function gcFixture(agentIds = ["agent"]) {
  const root = makeTempDir("gc-root-");
  const baseDbPath = join(root, "store");
  for (const id of agentIds) {
    mkdirSync(join(baseDbPath, id), { recursive: true });
    writeFileSync(join(baseDbPath, id, "memories.lance"), "fixture");
  }
  const row = { id: "card", status: "active", memoryStrength: 0.1, createdAt: 12, text: "private" };
  const writes = [];
  const db = { scanActive: async () => [row], getById: async () => row, update: async id => { writes.push(id); } };
  const options = { baseDbPath, dbPool: { getDb: () => db }, policy: { minMemoryStrength: 0.5 }, workspaceDir: join(root, "ws") };
  return { root, db, row, options, writes };
}

for (const scan of [true, false]) it("N48-2-1 exclude reminder rows before selection and while locked, scan=" + scan, async () => {
  const { db, row, options, writes } = gcFixture();
  db.getById = async () => ({ ...row, memoryKind: "reminder", reminderStatus: "pending" });
  if (scan) db.scanActive = async () => [await db.getById()];
  const result = await runGcJob(options);
  assert.deepEqual(writes, []);
  assert.equal(result.totalSkipped, scan ? 0 : 1);
  assert.equal(result.ok, true);
});

for (const policy of [{ minMemoryStrength: 0.5 }, { maxMemoryCount: 0 }]) it("N48-2-2 recheck after reinforcement " + JSON.stringify(policy), async () => {
  const { db, row, options, writes } = gcFixture();
  db.getById = async () => ({ ...row, memoryStrength: 0.7 });
  const result = await runGcJob({ ...options, policy });
  assert.equal(result.totalSkipped, 1);
  assert.deepEqual(writes, []);
});

it("N48-2-3 inventory and size follow the active writer, leaving the archive in place", async () => {
  const { options, root, row } = gcFixture(["old"]);
  row.text = "x".repeat(600000);
  const writerRoot = join(root, "generation", "named");
  mkdirSync(join(writerRoot, "new"), { recursive: true });
  writeFileSync(join(writerRoot, "new", "memories.lance"), Buffer.alloc(1048576));
  const result = await runGcJob({ ...options, writerRoot, policy: { maxDbSizeMb: 0.5 },
    auditDirectory: agentId => join(root, "workspaces", agentId) });
  assert.deepEqual(result.agents.map(item => item.agentId), ["new"]);
  assert.equal(result.totalArchived, 1);
  const { readdirSync } = await import("node:fs");
  assert.equal(readdirSync(join(root, "archive", "new")).length, 1);
  assert.deepEqual(readdirSync(join(root, "workspaces", "new", ".adaptive-learning")), ["destructive-ops.jsonl"]);
});

it("N48-2-5 audit intent and late confirmed updates by agent and memory id", async () => {
  const { options, db } = gcFixture();
  const { readFileSync } = await import("node:fs");
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const audit = () => readFileSync(join(options.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  db.update = async () => {
    assert.equal(audit()[0].phase, "intent");
    throw new TimeoutError("MemoryDB.update.inPlace:card", 10, Promise.resolve());
  };
  const result = await runGcJob(options);
  assert.equal(result.totalArchived, 1);
  const entries = audit();
  assert.deepEqual(entries.map(row => row.phase), ["intent", "committed"]);
  assert.ok(entries.every(row => row.agentId === "agent" && row.id === "card" && row.op === "gc-archive"));
  assert.equal(entries[0].operationId, entries[1].operationId);
  assert.ok(!JSON.stringify(entries).includes("private"));
});

for (const failed of ["audit", "scan", "write"]) it("N48-2-5 N48-2-6 GC reports failure of " + failed, async () => {
  const { options, db, writes } = gcFixture();
  if (failed === "audit") {
    mkdirSync(join(options.workspaceDir, ".adaptive-learning", "destructive-ops.jsonl"), { recursive: true });
  } else {
    db[failed === "scan" ? "scanActive" : "update"] = async () => { throw new Error("private"); };
  }
  const result = await runGcJob(options);
  assert.equal(result.ok, false);
  assert.equal(result.agents[0].ok, false);
  assert.deepEqual(writes, []);
  assert.ok(!JSON.stringify(result).includes("private"));
});

it("N48-2-7 timeout retains completed archives before an interrupted second scan", async t => {
  const { options, db } = gcFixture(["first", "second"]);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let first = true;
  options.dbPool.getDb = () => {
    if (!first) return { scanActive: () => { started.resolve(); return gate.promise; } };
    first = false;
    return db;
  };
  const run = runGcJob({ ...options, timeoutMs: 20 });
  await started.promise;
  t.mock.timers.tick(20);
  await Promise.resolve();
  gate.resolve([]);
  const result = await run;
  assert.equal(result.reason, "timeout");
  assert.equal(result.totalArchived, 1);
  assert.equal(result.processed, 2);
  assert.equal(result.agents[0].archived, 1);
  assert.equal(result.ok, false);
});

function gcPair() {
  const { db, row, options, writes } = gcFixture();
  const newer = { ...row, id: "newer", createdAt: 13 };
  const rows = [row, newer];
  db.scanActive = async () => rows.filter(card => !["deleted", "archived"].includes(card.status));
  db.getById = async id => rows.find(card => card.id === id);
  db.update = async (id, patch) => {
    Object.assign(await db.getById(id), patch);
    writes.push(id);
  };
  return { options, row, newer, writes };
}

it("N49-2-1 unchanged physical versions do not cause repeated archives", async () => {
  const { row, newer, options, writes } = gcPair();
  row.text = newer.text = "x".repeat(390000);
  writeFileSync(join(options.baseDbPath, "agent", "memories.lance"), Buffer.alloc(1048576));
  options.policy = { maxDbSizeMb: 0.5 };
  assert.equal((await runGcJob(options)).totalArchived, 1);
  const next = await runGcJob(options);
  assert.deepEqual(writes, ["card"]);
  assert.equal(next.agents[0].physicalOverLimit, true);
  assert.ok(next.agents[0].collectableSizeMb < 0.5);
});

it("N49-2-2 a strong superseded row cannot displace its active successor", async () => {
  const { row, newer, options } = gcPair();
  Object.assign(row, { status: "superseded", memoryStrength: 0.9 });
  const result = await runGcJob({ ...options, policy: { maxMemoryCount: 1 } });
  assert.equal(newer.status, "active");
  assert.equal(result.agents[0].memoryCount, 1);
});

it("N49-2-3 a concurrent forget resolves the count pressure before the locked write", async () => {
  const { newer, options, writes } = gcPair();
  options.auditDirectory = () => { newer.status = "deleted"; return options.workspaceDir; };
  await runGcJob({ ...options, policy: { maxMemoryCount: 1 } });
  assert.deepEqual(writes, []);
});

it("N51-2-11 an unwritable report leaves the job incomplete but preserves committed counts", async () => {
  const { options } = gcFixture();
  mkdirSync(join(options.workspaceDir, ".adaptive-learning", "gc-report.json"), { recursive: true });
  const result = await runGcJob(options);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "report_failed");
  assert.equal(result.totalArchived, 1);
  assert.equal(result.reportPath, null);
});
it("N51-2-12 exclude cancelled reminders from active inventory", async () => {
  const { options, row } = gcFixture();
  Object.assign(row, { memoryKind: "reminder", reminderStatus: "cancelled" });
  const result = await runGcJob(options);
  assert.equal(result.agents[0].memoryCount, 0);
});
it("N51-2-15 an unreadable directory makes a size measurement incomplete", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { options } = gcFixture();
  const read = fs.readdirSync;
  const mock = t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (dir === join(options.baseDbPath, "agent")) throw new Error("read failure");
    return read(dir, ...args);
  });
  syncBuiltinESMExports();
  try {
    const result = await runGcJob({ ...options, policy: { maxDbSizeMb: 0 } });
    assert.equal(result.ok, false);
    assert.equal(result.agents[0].ok, false);
    assert.equal(result.totalArchived, 0);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

it("N52-2-16 report an unreadable agent table during discovery and continue", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { options } = gcFixture(["agent", "second"]);
  const mocks = ["existsSync", "statSync", "lstatSync"].map(name => {
    const read = fs[name];
    return t.mock.method(fs, name, (path, ...args) => {
      if (path === join(options.baseDbPath, "agent", "memories.lance")) {
        if (name === "existsSync") return false;
        throw Object.assign(new Error("unreadable"), { code: "EIO" });
      }
      return read(path, ...args);
    });
  });
  syncBuiltinESMExports();
  try {
    const result = await runGcJob(options);
    assert.equal(result.ok, false);
    assert.equal(result.agents.find(a => a.agentId === "agent")?.reason, "discovery_failed");
    assert.equal(result.agents.find(a => a.agentId === "second")?.ok, true);
  } finally {
    for (const mock of mocks) mock.mock.restore();
    syncBuiltinESMExports();
  }
});
