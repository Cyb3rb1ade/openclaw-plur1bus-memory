// N66-C-2: a passing fault at the image file or at the store must not cost an image its description, nor pay for it twice.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { clearDescribeTodos, DESCRIBE_RETRY_DELAY_MS, enqueueDescribeTodo, listDescribeTodos, runDescribePass } from "../engine/jobs/media-describe.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "main";
const rowId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Images waiting for a description. `fault.read` and `fault.write` decide about each call. */
function setup(images = 1, maxPerHour = 50) {
  const base = makeTempDir("describe-retry-");
  mkdirSync(join(base, ".media-queue"));
  const t = { clock: 1_000_000, fault: { read: () => null, write: () => null }, asked: [], stored: [], warnings: 0, runtime: {} };
  const db = { update: async (id, values) => { const error = t.fault.write(id); if (error) throw error; t.stored.push([id, values.text]); } };
  const space = {
    store: {
      getRow: async (_agent, id) => ({ id, modality: "image", text: "", blobState: "ok", blobPath: "a.jpg" }),
      withWriteDb: async (_agent, fn) => fn(db),
    },
    readBlob: (_agent, row) => { const error = t.fault.read(row.id); if (error) throw error; return Buffer.from("x"); },
  };
  t.runtime.requestJson = async (_use, { failureKey }) => { t.asked.push(failureKey); return { ok: true, body: { choices: [{ message: { content: `Bild ${t.asked.length}` } }] } }; };
  for (let i = 1; i <= images; i += 1) enqueueDescribeTodo(base, AGENT, { rowId: rowId(i) }, { now: i });
  t.pass = (extra = {}) => runDescribePass({
    agentId: AGENT, baseDbPath: base, space, runtime: t.runtime, config: { describe: { enabled: true, maxPerHour } }, now: () => t.clock,
    logger: { warn() { t.warnings += 1; }, debug() {} }, ...extra,
  });
  t.todos = () => listDescribeTodos(base, AGENT);
  t.clear = () => clearDescribeTodos(base, AGENT);
  return t;
}
const emfile = () => Object.assign(new Error("read"), { code: "EMFILE" });

describe("N66-C-2 image descriptions outlast a passing fault", () => {
  it("at the image file", async () => {
    const t = setup(2);
    t.fault.read = (id) => id === rowId(1) ? emfile() : null;
    assert.deepEqual(await t.pass(), { status: "failed", rowId: rowId(1), reason: "blob_read" });
    assert.equal((await t.pass()).rowId, rowId(2));
    for (let i = 0; i < 10; i += 1) assert.equal((await t.pass()).reason, "blob_read");
    assert.deepEqual([t.todos()[0].attempts, t.warnings, t.asked.length], [0, 1, 1]);
    t.fault.read = () => null;
    assert.equal((await t.pass()).status, "described");
  });

  it("at the store: it waits, and the finished text is stored without another request", async () => {
    const t = setup(1, 1);
    t.fault.write = () => new Error("commit conflict");
    assert.deepEqual(await t.pass(), { status: "failed", rowId: rowId(1), reason: "write" });
    assert.deepEqual(await t.pass(), { status: "deferred", reason: "retry_wait" });
    for (let i = 0; i < 5; i += 1) { t.clock += DESCRIBE_RETRY_DELAY_MS; assert.equal((await t.pass()).reason, "write"); }
    t.fault.write = () => null;
    t.clock += DESCRIBE_RETRY_DELAY_MS;
    // Neither the used up hour nor a missing endpoint matters: the text is there.
    assert.equal((await t.pass({ runtime: null })).status, "described");
    assert.deepEqual([t.asked.length, t.stored, t.todos().length], [1, [[rowId(1), "Bild 1"]], 0]);
  });

  it("the other images do not wait with it", async () => {
    const t = setup(2);
    t.fault.write = (id) => id === rowId(1) ? new Error("write") : null;
    assert.equal((await t.pass()).reason, "write");
    assert.deepEqual(await t.pass(), { status: "described", rowId: rowId(2) });
    assert.equal((await t.pass()).reason, "retry_wait");
  });

  it("a maintenance window that starts during the request does not cost the text either", async () => {
    const t = setup();
    const gate = (operation) => { if (operation === "media-describe-write") throw Object.assign(new Error("switching"), { code: "migration_switching" }); };
    for (let i = 0; i < 3; i += 1) assert.equal((await t.pass({ gate })).reason, "maintenance");
    assert.equal((await t.pass()).status, "described");
    assert.equal(t.asked.length, 1);
  });

  it("a clock set back does not extend the wait, and a cleared list forgets the text", async () => {
    const t = setup();
    t.fault.write = () => new Error("write");
    await t.pass();
    t.clock -= 3_600_000;
    assert.equal((await t.pass()).reason, "write");
    assert.equal(t.asked.length, 1);
    assert.equal(t.clear(), 1);
    t.fault.write = () => null;
    assert.equal((await t.pass()).status, "idle");
  });
});
