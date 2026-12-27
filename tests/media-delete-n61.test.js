import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mediaEmbeddingIdentity, MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { createMediaLifecycle, mediaArchiveDir } from "../lib/media/delete.js";
import { createMediaSpace } from "../lib/media/space.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "bernd";
const vector = (seed) => Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(seed * 7.31 + i * 0.37) / 3);
const sha = (n) => n.toString(16).padStart(64, "0");

describe("media hard delete: what counts as residue, and what the archive period removes (review 61)", () => {
  const spaces = [];
  after(async () => { for (const space of spaces) await space.shutdown(); });

  function setup() {
    const root = makeTempDir("media-n61-");
    const base = join(root, "base");
    const archiveDir = join(root, "archive");
    const workspaceDir = join(root, "ws");
    mkdirSync(base, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    const space = createMediaSpace({
      config: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 } }, baseDbPath: base,
      resolveIdentity: () => mediaEmbeddingIdentity({ provider: "local-inference", model: "embeddinggemma-300m-test", modalities: ["image", "audio"] }),
    });
    spaces.push(space);
    const optimize = { real: true };
    const life = createMediaLifecycle({
      getSpace: async () => space, baseDbPath: base, lockWaitMs: 0,
      optimize: async (db, cutoff) => { if (optimize.real) await db.table.optimize({ cleanupOlderThan: cutoff }); },
    });
    const put = (n, row = {}) => space.writeMedium(AGENT, {
      blob: { bytes: Buffer.from(`jpeg-bytes-${n}`), ext: "jpg" },
      row: {
        sourceMessageId: `msg-${sha(n)}`, index: 0, mediaSha256: sha(n), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm",
        vector: vector(n), mime: "image/jpeg", ...row,
      },
    });
    return { space, life, optimize, put, where: { agentId: AGENT, archiveDir, workspaceDir }, archive: () => mediaArchiveDir(archiveDir, AGENT) };
  }

  it("N61-C-2: a text that occurs inside the text of a remaining row is no residue", async () => {
    const env = setup();
    const gone = await env.put(1, { text: "Guten Morgen", derivedTextSource: "host-transcript" });
    await env.put(2, { text: "Guten Morgen zusammen", derivedTextSource: "host-transcript" });
    const out = await env.life.deleteMedia({ ...env.where, ids: [gone.id] });
    assert.deepEqual([out.ok, out.results[0].state, out.results[0].residue], [true, "deleted", undefined]);
    assert.deepEqual(readdirSync(env.archive()).filter((name) => name.startsWith("pending-verify-")), []);
  });

  it("N61-C-2: a text that really stays in the data files is still residue", async () => {
    const env = setup();
    env.optimize.real = false;
    const gone = await env.put(1, { text: "Guten Morgen zusammen", derivedTextSource: "host-transcript" });
    await env.put(2, { text: "Guten Morgen", derivedTextSource: "host-transcript" });
    const out = await env.life.deleteMedia({ ...env.where, ids: [gone.id] });
    assert.equal(out.results[0].state, "delete_incomplete");
    assert.ok(out.results[0].residue.includes("text"));
  });

  it("N61-C-3: the retry finishes a delete although the same picture was sent again in between", async () => {
    const env = setup();
    env.optimize.real = false;
    const gone = await env.put(1);
    await env.put(2);
    assert.equal((await env.life.deleteMedia({ ...env.where, ids: [gone.id] })).results[0].state, "delete_incomplete");
    await env.put(3, { vector: vector(1) });
    env.optimize.real = true;
    const retry = await env.life.retryIncomplete(env.where);
    assert.deepEqual([retry.ok, retry.completed, retry.stillIncomplete], [true, [gone.id], []]);
  });

  it("N61-C-3: a vector no remaining row holds is still searched by the retry", async () => {
    const env = setup();
    env.optimize.real = false;
    const gone = await env.put(1);
    await env.put(2);
    await env.life.deleteMedia({ ...env.where, ids: [gone.id] });
    const retry = await env.life.retryIncomplete(env.where);
    assert.deepEqual([retry.ok, retry.stillIncomplete], [false, [gone.id]]);
  });

  it("N61-C-4: temporary files a crash left in the archive age out with the archive period", async () => {
    const env = setup();
    const dir = env.archive();
    const names = ["2026-01-01T00-00-00-000Z-x.blob.jpg.tmp-4711", "2026-01-01T00-00-00-000Z-x.json.tmp-4711", "rewrite-backup-2026-01-01T00-00-00-000Z.jsonl.tmp-4711"];
    for (const name of [...names, "young.json.tmp-4712"]) writeFileSync(join(dir, name), "derived text");
    const old = new Date(Date.now() - 40 * 86_400_000);
    for (const name of names) utimesSync(join(dir, name), old, old);
    const out = await env.life.pruneArchive(env.where);
    assert.deepEqual(readdirSync(dir), ["young.json.tmp-4712"]);
    assert.deepEqual([out.ok, out.pruned.sort()], [true, names]);
  });
});
