// N60-G-9: a failed write or rename removes its own temp file. Under a name that
// changes with every attempt, each retry on a full disk would leave one more.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { appendConflictLog } from "../engine/commands/command-helpers.js";
import { MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { enqueueDescribeTodo } from "../engine/jobs/media-describe.js";
import { removeTmpOnError, removeTmpOnErrorSync } from "../lib/atomic-file.js";
import { saveCounts } from "../lib/critical-push-state.js";
import { patchAgentsMd } from "../lib/install/agents-patcher.js";
import { patchSoulMd } from "../lib/install/soul-patcher.js";
import { appendConflictEvidence } from "../lib/jobs/conflict-evidence.js";
import { fingerprintForProfile, normalizeProfile } from "../lib/local-inference/profiles.js";
import { recordDeletedSincePlan } from "../lib/media/deleted-since-plan.js";
import { mediaRegisterPaths, writeRegister } from "../lib/media/generation-register.js";
import { enqueueMediaJob, mediaJobId } from "../lib/media/queue.js";
import { mediaIdentityFromFingerprint } from "../lib/media/reembed.js";
import { createExclusionStore } from "../lib/media/reembed-runtime.js";
import { issueDiscardToken } from "../lib/media/reembed-tokens.js";
import { appendNeoVectorsToDir, createNeoStore, pruneNeoJsonlFile } from "../lib/neo-arch.js";
import { writeManagedBlockFile } from "../lib/obsidian-control-room.js";
import { createOwnedReviewBundle } from "../lib/obsidian-review-authority.js";
import { recordOwnedVaultConfirmation } from "../lib/obsidian-vault-authority.js";
import { atomicWriteText, atomicWriteTextAsync } from "../lib/obsidian/safe-paths.js";
import { enqueuePostTurnWork } from "../lib/post-turn-queue.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { writePlur1busStartNotice } from "../lib/setup/feature-profiles.js";
import { archiveCard } from "../lib/telegram-commands/memory-edit.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const real = {
  openSync: fs.openSync, writeFileSync: fs.writeFileSync, renameSync: fs.renameSync,
  writeFile: fsPromises.writeFile, rename: fsPromises.rename,
};

function restoreFs() {
  Object.assign(fs, { openSync: real.openSync, writeFileSync: real.writeFileSync, renameSync: real.renameSync });
  Object.assign(fsPromises, { writeFile: real.writeFile, rename: real.rename });
  syncBuiltinESMExports();
}
afterEach(restoreFs);

const isTemp = (path) => /\.tmp(-|$)/.test(basename(String(path)));
const full = () => Object.assign(new Error("no space left"), { code: "ENOSPC" });

/** Let the write of a temp file stop halfway ("write"), or its rename fail ("rename"). */
function breakFs(mode, matches = isTemp) {
  const fault = { count: 0 };
  const names = new Map();
  const fail = () => { fault.count++; throw full(); };
  fs.openSync = (path, ...rest) => {
    const fd = real.openSync(path, ...rest);
    names.set(fd, path);
    return fd;
  };
  fs.writeFileSync = (target, data, options) => {
    if (mode !== "write" || !matches(typeof target === "number" ? names.get(target) : target)) return real.writeFileSync(target, data, options);
    real.writeFileSync(target, data.slice(0, Math.ceil(data.length / 2)), options);
    return fail();
  };
  fs.renameSync = (from, to) => (mode === "rename" && matches(from) ? fail() : real.renameSync(from, to));
  fsPromises.writeFile = async (target, data, options) => {
    if (mode !== "write" || !matches(target)) return real.writeFile(target, data, options);
    await real.writeFile(target, data.slice(0, Math.ceil(data.length / 2)), options);
    return fail();
  };
  fsPromises.rename = async (from, to) => (mode === "rename" && matches(from) ? fail() : real.rename(from, to));
  syncBuiltinESMExports();
  return fault;
}

const leftovers = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).filter((name) => {
  if (!fs.statSync(join(dir, name)).isFile()) return false;
  return /\.tmp(-|$)/.test(basename(name)) || name.includes("conflict-evidence");
});

const memoryCtx = { agentId: "anna", workspaceIdentity: "workspace:v1:w1", workspaceId: "workspace:v1:w1" };
const mediaProfile = normalizeProfile({
  id: "media-new", model: "gemma-media-new", backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: "b".repeat(64), media: { modalities: ["image", "audio"] },
});
const fingerprint = fingerprintForProfile(mediaProfile);
const fingerprintId = embeddingFingerprintId(fingerprint);
const mediaEntry = {
  generation: "generation-media-a", fingerprintId, fingerprint: JSON.parse(JSON.stringify(fingerprint)),
  identityId: identityId(mediaIdentityFromFingerprint(fingerprint)), dimensions: MEDIA_VECTOR_DIM, migrationId: "media-m1", since: 1,
};
const jsonl = (records) => records.map((record) => JSON.stringify(record) + "\n").join("");
const sub = (dir, name) => { fs.mkdirSync(join(dir, name), { recursive: true }); return join(dir, name); };

/** Each prepares in `dir` and returns the write to repeat. */
const WRITERS = {
  "safe-paths atomicWriteText": (dir) => () => atomicWriteText(join(dir, "note.md"), "text"),
  "safe-paths atomicWriteTextAsync": (dir) => () => atomicWriteTextAsync(join(dir, "note.md"), "text"),
  "vault note": (dir) => {
    const policy = confirmedObsidianPolicy({ baseDbPath: sub(dir, "db"), command: ["review", "apply"] });
    const vaultPath = sub(dir, "vault");
    return () => writeManagedBlockFile({ vaultPath, allowWrite: true }, "note.md", { id: "block-1" }, "hello", { mutationPolicy: policy });
  },
  "protected review bundle": (dir) => {
    const policy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["review", "apply"] });
    return () => createOwnedReviewBundle({ policy, bundle: { items: [] } });
  },
  "vault confirmation": (dir) => () => recordOwnedVaultConfirmation({
    baseDbPath: dir, vaultPath: dir, memoryCtx, confirmationValidated: true, confirmationNonce: randomUUID(),
  }),
  "post-turn queue": (dir) => () => enqueuePostTurnWork(dir, "anna", { text: "turn" }),
  "media queue": (dir) => () => enqueueMediaJob(dir, "anna", { id: mediaJobId("anna", "m1", 0), text: "job" }),
  "media descriptions": (dir) => sub(dir, ".media-queue") && (() => enqueueDescribeTodo(dir, "anna", { rowId: randomUUID(), workspaceDir: dir })),
  "media exclusions": (dir) => () => createExclusionStore(dir).save("media-m1", [{ tableId: "t", id: "row", reason: "r" }]),
  "media discard token": (dir) => () => issueDiscardToken({ stateRoot: dir, record: { id: "media-1", planDigest: `sha256:${"a".repeat(64)}` } }),
  "media register": (dir) => () => writeRegister({ baseDbPath: dir, expectedEpoch: 0, active: mediaEntry }),
  "media deletions of a migration": async (dir) => {
    await createMigrationStateStore({ stateRoot: mediaRegisterPaths(dir).stateRoot }).create({
      id: "media-m1", state: "planned", space: "media", planDigest: `sha256:${"a".repeat(64)}`,
      source: { generation: "generation-media-a", versions: [] }, target: { generation: "generation-media-c", fingerprintId },
    });
    return () => recordDeletedSincePlan({ baseDbPath: dir, ids: ["row-0001"] });
  },
  "critical push counts": (dir) => () => saveCounts("anna", { "2026-12-23": 1 }, { stateDir: dir }),
  "card archive": (dir) => () => archiveCard({ id: randomUUID(), text: "card" }, "anna", dir),
  "start notice": (dir) => () => writePlur1busStartNotice(dir),
  "AGENTS.md": (dir) => {
    fs.writeFileSync(join(dir, "AGENTS.md"), "**WIE speichern:**\n```\nmemory_store:0{\"text\":\"x\",\"category\":\"preference\",\"importance\":0.7}\n```\n");
    return () => patchAgentsMd(join(dir, "AGENTS.md"), { backup: false });
  },
  "SOUL.md": (dir) => {
    const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: sub(dir, "db"), command: ["soul", "patch"] });
    fs.writeFileSync(join(dir, "SOUL.md"), "soul\n");
    return () => patchSoulMd(join(dir, "SOUL.md"), { backup: false, mutationPolicy });
  },
  "Neo state file": (dir) => {
    const store = createNeoStore(dir, "ws");
    return () => appendNeoVectorsToDir(store.paths.workspaceDir, [{ id: "a", vector: [1, 0] }]);
  },
  "Neo journal": (dir) => {
    fs.writeFileSync(join(dir, "candidates.jsonl"), jsonl(Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, createdAt: new Date(i).toISOString() }))));
    return () => pruneNeoJsonlFile(join(dir, "candidates.jsonl"), { softMaxRecords: 2, maxRecords: 4 });
  },
};

describe("N60-G-9 failed atomic writes leave no temp file", () => {
  for (const [name, prepare] of Object.entries(WRITERS)) for (const mode of ["write", "rename"]) {
    it(`${name}: ${mode}`, async () => {
      const dir = makeTempDir("tmp-left-");
      const write = await prepare(dir);
      const fault = breakFs(mode);
      for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(async () => write(), (error) => error.code === "ENOSPC");
      restoreFs();
      assert.equal(fault.count, 2);
      assert.deepEqual(leftovers(dir), []);
      await write();
      assert.deepEqual(leftovers(dir), []);
    });
  }

  it("conflict evidence: neither its own write nor a failed log line leaves a file", (t) => {
    const dir = makeTempDir("tmp-left-");
    breakFs("write", (path) => path.includes("conflict-evidence"));
    assert.throws(() => appendConflictEvidence(dir, "conflict-log.jsonl", { text: "x" }, {}), { code: "ENOSPC" });
    restoreFs();
    assert.deepEqual(leftovers(dir), []);
    const append = t.mock.method(fs, "appendFileSync", () => { throw full(); });
    syncBuiltinESMExports();
    assert.throws(() => appendConflictEvidence(dir, "conflict-log.jsonl", { text: "x" }, {}), { code: "ENOSPC" });
    append.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(leftovers(dir), []);
    appendConflictEvidence(dir, "conflict-log.jsonl", { text: "x" }, {});
    assert.equal(leftovers(dir).length, 1);
  });

  it("conflict summary: the failure is only logged, but leaves no file", (t) => {
    const dir = makeTempDir("tmp-left-");
    const warn = t.mock.method(console, "warn", () => {});
    const fault = breakFs("rename", (path) => /\.tmp$/.test(path));
    appendConflictLog(dir, { newMemoryId: "a", existingMemoryId: "b", score: 1 });
    restoreFs();
    assert.equal(fault.count, 1);
    assert.equal(warn.mock.callCount(), 1);
    assert.deepEqual(leftovers(dir).filter((name) => name.endsWith(".tmp")), []);
  });

  it("a Neo journal that cannot be rewritten is not archived again with every attempt", () => {
    const dir = makeTempDir("tmp-left-");
    const path = join(dir, "candidates.jsonl");
    const text = jsonl(Array.from({ length: 6 }, (_, i) => ({ id: `t${i}`, createdAt: new Date(i).toISOString() })));
    fs.writeFileSync(path, text);
    const prune = () => pruneNeoJsonlFile(path, { softMaxRecords: 2, maxRecords: 4 });
    breakFs("write");
    for (let attempt = 0; attempt < 3; attempt++) assert.throws(prune, { code: "ENOSPC" });
    restoreFs();
    assert.equal(fs.readFileSync(path, "utf8"), text);
    const removed = prune();
    const archived = fs.readdirSync(join(dir, "archive")).flatMap((name) =>
      gunzipSync(fs.readFileSync(join(dir, "archive", name))).toString("utf8").split("\n").filter(Boolean));
    assert.equal(archived.length, removed.archived);
    assert.equal(archived.length + removed.after, 6);
  });

  it("an adoption of Neo vectors that fails after the copy leaves no further vector file", () => {
    const dir = makeTempDir("tmp-left-");
    const store = createNeoStore(join(dir, "neo"), "ws");
    const { workspaceDir } = store.paths;
    appendNeoVectorsToDir(workspaceDir, [{ id: "a", vector: [1, 0] }]);
    appendNeoVectorsToDir(join(dir, "next"), [{ id: "a", vector: [0, 1] }]);
    const files = () => fs.readdirSync(workspaceDir).filter((name) => name.endsWith(".f32"));
    const before = files();
    breakFs("rename", (path) => dirname(path) === workspaceDir && path.endsWith(".tmp"));
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => store.adoptVectorSidecar({ sourceDir: join(dir, "next"), backupDir: join(dir, "backup"), space: "new" }), { code: "ENOSPC" });
    }
    restoreFs();
    assert.deepEqual(files(), before);
    assert.equal(store.adoptVectorSidecar({ sourceDir: join(dir, "next"), backupDir: join(dir, "backup"), space: "new" }).adopted, true);
    assert.equal(files().length, before.length + 1);
  });
});

describe("N60-G-10 Neo vectors whose index cannot be written", () => {
  it("are taken back, so that retries do not grow the file, and leave the other vectors readable", () => {
    const dir = makeTempDir("neo-vectors-");
    appendNeoVectorsToDir(dir, [{ id: "a", vector: [1, 2, 3, 4] }]);
    const file = join(dir, JSON.parse(fs.readFileSync(join(dir, "vector-index.json"), "utf8")).file);
    const before = fs.readFileSync(file);
    const index = fs.readFileSync(join(dir, "vector-index.json"), "utf8");
    for (const mode of ["write", "rename"]) {
      const fault = breakFs(mode);
      for (let attempt = 0; attempt < 3; attempt++) {
        assert.throws(() => appendNeoVectorsToDir(dir, [{ id: "b", vector: [5, 6, 7, 8] }]), { code: "ENOSPC" });
      }
      restoreFs();
      assert.equal(fault.count, 3);
      assert.deepEqual(fs.readFileSync(file), before);
      assert.equal(fs.readFileSync(join(dir, "vector-index.json"), "utf8"), index);
    }
    assert.equal(appendNeoVectorsToDir(dir, [{ id: "b", vector: [5, 6, 7, 8] }]), 1);
    const { entries } = JSON.parse(fs.readFileSync(join(dir, "vector-index.json"), "utf8"));
    assert.deepEqual([entries.a.offset, entries.b.offset, fs.statSync(file).size], [0, 16, 32]);
  });
});

describe("removeTmpOnError", () => {
  it("rethrows the original error, also when the temp file cannot be removed", async () => {
    const dir = makeTempDir("tmp-left-"); // a directory: unlink fails
    const error = new Error("write failed");
    const write = () => { throw error; };
    assert.throws(() => removeTmpOnErrorSync(dir, write), (caught) => caught === error && Boolean(caught.cleanupError));
    delete error.cleanupError;
    await assert.rejects(removeTmpOnError(dir, async () => write()), (caught) => caught === error && Boolean(caught.cleanupError));
    delete error.cleanupError;
    assert.throws(() => removeTmpOnErrorSync(join(dir, "never-created"), write), (caught) => caught === error && !("cleanupError" in caught));
    assert.equal(removeTmpOnErrorSync(join(dir, "x"), () => 7), 7);
    assert.equal(await removeTmpOnError(join(dir, "x"), async () => 7), 7);
  });
});

// Writers no test above reaches, and those that come later.
it("every rename of a temp file has its cleanup close by", () => {
  const allowed = new Set([
    "lib/local-decision/download.js", // a partial download is resumed
    "lib/snapshot/store-snapshot.js:tmp", // in the staging folder, removed as a whole
    "lib/snapshot/store-snapshot.js:partial:1", // fixed name, see noteUnfinished
  ]);
  const missing = [];
  const seen = {};
  for (const root of ["adapter", "engine", "lib", "scripts"]) for (const name of fs.readdirSync(join(ROOT, root), { recursive: true })) {
    if (!/\.m?js$/.test(name)) continue;
    const file = `${root}/${String(name).replaceAll("\\", "/")}`;
    const lines = fs.readFileSync(resolve(ROOT, file), "utf8").split("\n");
    lines.forEach((line, index) => {
      const temp = /\brename(?:Sync|Async)?\((tmp\w*|temp\w*|partial|staging),/i.exec(line)?.[1];
      if (!temp) return;
      const near = lines.slice(Math.max(0, index - 45), index + 25).join("\n");
      if (new RegExp(`(?:removeTmpOnError(?:Sync)?|unlink(?:Sync)?|rm(?:Sync)?|removeTree)\\((?:fs, |resolveInside\\(.*)?${temp}\\b`).test(near)
        || (temp === "tmpFile" && near.includes("rmSync(tmpDir"))) return;
      const key = `${file}:${temp}`;
      seen[key] = (seen[key] ?? 0) + 1;
      if (!allowed.has(file) && !allowed.has(key) && !allowed.has(`${key}:${seen[key]}`)) missing.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(missing, []);
});
