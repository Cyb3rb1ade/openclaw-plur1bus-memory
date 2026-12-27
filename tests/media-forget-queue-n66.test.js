// N66-F-D1: forgetting a message while its medium still waits in the queue of the media worker. N66-F-12: proposals behind a folder that cannot be read.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

import { runMediaIntake } from "../engine/capture/media-intake.js";
import { createMediaWorker } from "../engine/jobs/media-embed.js";
import { createProposalStore } from "../engine/memory-ops/proposal-store.js";
import { mediaEmbeddingIdentity, MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { createMediaLifecycle } from "../lib/media/delete.js";
import { countMediaJobs, enqueueMediaJob, listMediaJobs, mediaJobId } from "../lib/media/queue.js";
import { createMediaSpace } from "../lib/media/space.js";
import { realPath } from "../lib/store-location.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "main";
const DIRECT = "agent:main:telegram:default:direct:55500111";
const MESSAGE = `msg-${"a".repeat(64)}`;
const config = {
  enabled: true, modalities: { image: true }, capture: { mode: "on", sinceMs: 1_700_000_000_000, maxFileBytes: 10_000, maxAudioSeconds: 60, maxImagePixels: 4_000_000 },
  blob: { maxBlobBytes: 5000, maxStoreBytes: 1_000_000 },
};

function jpeg(tag = 0) {
  const bytes = Buffer.alloc(60, tag);
  Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08]).copy(bytes);
  bytes.writeUInt16BE(600, 7);
  bytes.writeUInt16BE(800, 9);
  return bytes;
}

function setup(t, { embed = async () => {}, ready = () => true, textMemories = null } = {}) {
  const root = makeTempDir("media-forget-queue-");
  const base = join(root, "db");
  const workspaceDir = join(root, "workspace");
  const inbound = join(workspaceDir, "media", "inbound");
  mkdirSync(inbound, { recursive: true });
  const space = createMediaSpace({ config, baseDbPath: base, resolveIdentity: () => mediaEmbeddingIdentity({ provider: "local-inference", model: "test", modalities: ["image"] }) });
  t.after(() => space.shutdown());
  const vector = Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(i) / 5);
  const worker = createMediaWorker({
    getConfig: () => config, getSpace: async () => space, getEmbedder: () => ({ fingerprintId: "f", embedMedia: async () => { await embed(); return { ok: true, vector }; } }), baseDbPath: base,
  });
  const life = createMediaLifecycle({
    getSpace: async () => { if (!ready()) throw new Error("not ready"); return space; }, baseDbPath: base, withWorkerPaused: (agentId, fn) => worker.withPaused(agentId, fn), textMemories,
  });
  const queue = (sourceMessageId, tag = 0) => {
    const path = join(inbound, `${tag}.jpg`);
    writeFileSync(path, jpeg(tag));
    return enqueueMediaJob(base, AGENT, {
      version: 1, id: mediaJobId(AGENT, sourceMessageId, 0), workspaceDir, userPrincipal: "telegram:55500111", sessionKey: DIRECT, origin: "dm", chatKind: "direct",
      sourceMessageId, mediaIndex: 0, role: "user", turnId: "t1", kind: "image", messageTimestamp: 1_800_000_000_000, ref: { type: "path", path }, hints: {},
    });
  };
  const forget = (sourceMessageId = MESSAGE) => life.deleteBySourceMessage({ agentId: AGENT, sourceMessageId, archiveDir: join(root, "archive"), workspaceDir });
  const messages = async () => (await space.store.withReadDb(AGENT, async (db) => db.table.query().toArray(), [])).map((row) => row.sourceMessageId);
  return { base, workspaceDir, inbound, worker, life, queue, forget, messages };
}

describe("N66-F-D1 a message is forgotten while its medium waits", () => {
  it("drops the waiting job of this message only", async (t) => {
    const env = setup(t);
    const other = `msg-${"b".repeat(64)}`;
    env.queue(MESSAGE, 1);
    env.queue(other, 2);
    assert.deepEqual(await env.life.mediaOfMessage({ agentId: AGENT, sourceMessageId: MESSAGE }), { ids: [], queued: 1 });
    const outcome = await env.forget();
    assert.deepEqual([outcome.ok, outcome.dropped, outcome.results.length], [true, 1, 0]);
    await env.worker.runOnce();
    assert.deepEqual(await env.messages(), [other]);
  });

  it("deletes the medium that the worker is storing right now", async (t) => {
    let reached;
    let release;
    const running = new Promise((resolve) => { reached = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const env = setup(t, { embed: async () => { reached(); await gate; } });
    env.queue(MESSAGE);
    const pass = env.worker.runOnce();
    await running;
    const forgetting = env.forget();
    release();
    const outcome = await forgetting;
    await pass;
    assert.deepEqual([outcome.ok, outcome.dropped, outcome.results.map((row) => row.state)], [true, 0, ["deleted"]]);
    assert.deepEqual(await env.messages(), []);
  });

  it("drops the job also while the stored media cannot be read", async (t) => {
    let ready = false;
    const env = setup(t, { ready: () => ready });
    env.queue(MESSAGE);
    const outcome = await env.forget();
    assert.deepEqual([outcome.ok, outcome.unchecked, outcome.retry, outcome.dropped], [false, true, true, 1]);
    assert.equal(countMediaJobs(env.base, AGENT), 0);
    ready = true;
    assert.equal((await env.forget()).ok, true);
  });

  it("N66-F-N1.3 leaves the job alone while another memory holds it or that cannot be checked, and the retry decides", async (t) => {
    let holds = async () => { throw new Error("read timeout"); };
    const env = setup(t, { textMemories: { messagesOf: async () => [MESSAGE], holdsMedia: () => holds() } });
    const where = { agentId: AGENT, archiveDir: join(dirname(env.base), "archive"), workspaceDir: env.workspaceDir };
    env.queue(MESSAGE);
    const unread = await env.forget();
    assert.deepEqual([unread.ok, unread.unchecked, unread.retry, unread.dropped], [false, true, true, 0]);
    holds = async () => true;
    const held = await env.forget();
    assert.deepEqual([held.ok, held.held, held.media.queued, held.dropped], [true, true, 1, 0]);
    assert.equal(countMediaJobs(env.base, AGENT), 1);
    // The memory is known, its message was not: the retry asks for it.
    env.life.deferLinked({ ...where, memoryId: "d4563cc9-7611-4528-992a-075f8889a001" });
    holds = async () => false;
    assert.equal((await env.life.retryIncomplete(where)).ok, true);
    assert.equal(countMediaJobs(env.base, AGENT), 0);
  });

  it("intake does not take a medium of a forgotten message that it had to refuse before", async (t) => {
    const env = setup(t);
    writeFileSync(join(env.inbound, "a.jpg"), jpeg());
    const message = (messageId) => ({ role: "user", content: "hi", timestamp: 1_800_000_000_000, __openclaw: { transport: { messageId }, media: [{ path: join(env.inbound, "a.jpg"), kind: "image" }] } });
    const offer = (cfg, messageId) => runMediaIntake({ config: cfg, agentId: AGENT, baseDbPath: env.base, messages: [message(messageId)], sessionKey: DIRECT, workspaceDir: env.workspaceDir, stateDir: "", provedUserPrincipal: "telegram:55500111" });
    env.queue(`msg-${"c".repeat(64)}`);
    const full = await offer({ ...config, capture: { ...config.capture, queueCap: 1 } }, "m1");
    assert.equal(full.counters.skippedQueueFull, 1);
    // The id of the message as the capture stores it, read from a job of another agent's queue.
    const probe = join(dirname(env.base), "probe");
    await runMediaIntake({ config, agentId: AGENT, baseDbPath: probe, messages: [message("m1")], sessionKey: DIRECT, workspaceDir: env.workspaceDir, stateDir: "", provedUserPrincipal: "telegram:55500111" });
    const [{ sourceMessageId }] = listMediaJobs(probe, AGENT);
    assert.equal((await env.forget(sourceMessageId)).ok, true);
    assert.equal((await offer(config, "m1")).counters.skippedDeleted, 1);
    assert.equal((await offer(config, "m2")).counters.queued, 1);
  });
});

describe("N66-F-12 proposals behind a folder that cannot be read", () => {
  it("counts the folder, refuses a second proposal and fails for an unreadable root", (t) => {
    const base = join(makeTempDir("proposals-unreadable-"), "store");
    const warnings = [];
    const store = createProposalStore({ baseDbPath: base, logger: { warn: (line) => warnings.push(line) } });
    const proposal = (n, sharerAgentId) => store.create({
      id: `d4563cc9-7611-4528-992a-075f8889a00${n}`, sharerAgentId, proposerAgentId: "eva", sharedId: "s", status: "pending", poolKey: "p", createdAt: n,
    });
    proposal(1, "anna");
    proposal(2, "bernd");
    const list = () => store.listFor("eva", { limit: 10, poolKeys: ["p"] });
    assert.deepEqual([list().items.length, list().unreadable], [2, 0]);

    const { readdirSync } = fs;
    t.after(() => { fs.readdirSync = readdirSync; syncBuiltinESMExports(); });
    const refuse = (path) => {
      const paths = [path, realPath(path)];
      fs.readdirSync = (dir, ...rest) => {
        if (paths.includes(dir)) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return readdirSync(dir, ...rest);
      };
      syncBuiltinESMExports();
    };
    const root = join(dirname(base), "_proposals");
    refuse(join(root, "bernd"));
    assert.deepEqual([list().items.map((item) => item.sharerAgentId), list().unreadable], [["anna"], 1]);
    assert.throws(() => store.findPending({ sharerAgentId: "bernd", sharedId: "s", proposerAgentId: "eva" }), { code: "storage" });
    refuse(root);
    assert.throws(list, { code: "storage" });
    assert.ok(warnings.length > 0 && warnings.every((line) => !line.includes(root) && !line.includes(realPath(root))));
  });
});
