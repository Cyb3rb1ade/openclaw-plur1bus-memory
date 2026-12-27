import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInstancePreparation } from "../lib/local-inference/preparation.js";

const sha = text => createHash("sha256").update(text).digest("hex");
const RT_BYTES = "runtime-archive";
const MODEL_BYTES = "chat-model-bytes";
const runtime = { file: "rt.tar.gz", size: RT_BYTES.length, sha256: sha(RT_BYTES), server: "bin/server", url: "https://example.invalid/rt.tar.gz" };
const catalog = { id: "d1-2b", model: "Fixture chat", file: "chat.gguf", size: MODEL_BYTES.length, sha256: sha(MODEL_BYTES),
  commercialUse: false, license: "Fixture License", url: "https://example.invalid/chat.gguf" };
const models = id => (id === "d1-2b" ? catalog : null);
const PROFILE_BYTES = "embedding-model-bytes";
const profile = { id: "emb", model: "org/emb", artifactSha256: sha(PROFILE_BYTES), pooling: "mean" };

async function fixture(t, extra = {}) {
  const stateRoot = await mkdtemp(join(tmpdir(), "inference-prep-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const calls = { download: [], extract: 0 };
  const prep = createInstancePreparation({
    stateRoot, runtime, models, now: () => 20_000,
    download: async (artifact, path, { onProgress }) => {
      calls.download.push(artifact.file);
      await writeFile(path, artifact === runtime ? RT_BYTES : MODEL_BYTES);
      await onProgress(artifact.size);
    },
    extract: async (_archive, target) => { calls.extract++; await mkdir(join(target, "bin"), { recursive: true }); await writeFile(join(target, "bin", "server"), "x"); },
    ...extra,
  });
  return { stateRoot, prep, calls };
}

const chat = { slot: "chat", model: "d1-2b" };

test("a chat model needs the licence, installs once and survives a restart of the process", async (t) => {
  const { stateRoot, prep, calls } = await fixture(t);
  await assert.rejects(prep.install({ slot: "chat", model: "d1-2b" }), { code: "non_commercial_license_acknowledgement_required" });
  assert.equal(prep.status(chat).state, "missing");
  assert.equal(prep.installedCount(), 0);
  const job = await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true });
  const done = await job.done;
  assert.equal(done.state, "ready");
  assert.deepEqual(calls.download, ["rt.tar.gz", "chat.gguf"]);
  assert.equal(done.origin, "download");
  assert.equal(done.acceptedAt, "1970-01-01T00:00:20.000Z");
  if (process.platform !== "win32") {
    assert.equal(statSync(join(stateRoot, "_local-inference")).mode & 0o777, 0o700);
    assert.equal(statSync(join(stateRoot, "_local-inference", "d1-2b", "state.json")).mode & 0o777, 0o600);
  }
  assert.equal(prep.installedCount(), 1);
  const again = createInstancePreparation({ stateRoot, runtime, models, extract: async () => {}, download: async () => assert.fail("no download") });
  assert.equal(again.status(chat).state, "ready");
  const prepared = await again.prepare(chat);
  assert.ok(prepared.gguf.endsWith(join("d1-2b", "chat.gguf")));
  assert.ok(prepared.executable.endsWith(join("runtime", "bin", "server")));
});

test("N58-C-7: a damaged state file is replaced by the next install", async (t) => {
  const { stateRoot, prep } = await fixture(t);
  await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done;
  await writeFile(join(stateRoot, "_local-inference", "d1-2b", "state.json"), "");
  assert.equal(prep.status(chat).errorCode, "state_invalid");
  assert.equal((await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done).state, "ready");
});

test("only one install job runs at a time", async (t) => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { prep } = await fixture(t, { download: async (artifact, path, { onProgress }) => { await gate; await writeFile(path, artifact === runtime ? RT_BYTES : MODEL_BYTES); await onProgress(artifact.size); } });
  const job = await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true });
  assert.equal(prep.status(chat).state, "downloading");
  await assert.rejects(prep.installFile({ profile, file: "/nope", sha256: profile.artifactSha256 }), { code: "unsafe_artifact" });
  const source = join(tmpdir(), "inference-prep-busy-" + process.pid);
  await writeFile(source, PROFILE_BYTES);
  t.after(() => rm(source, { force: true }));
  await assert.rejects(prep.installFile({ profile, file: source, sha256: profile.artifactSha256 }), { code: "download_busy" });
  release();
  assert.equal((await job.done).state, "ready");
});

test("a download already present under _local-decision is hash-checked and linked, not fetched again", async (t) => {
  const { stateRoot, prep, calls } = await fixture(t);
  const source = join(stateRoot, "_local-decision", "d1-2b");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, runtime.file), RT_BYTES);
  await writeFile(join(source, catalog.file), MODEL_BYTES);
  const done = await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done;
  assert.equal(done.state, "ready");
  assert.equal(done.origin, "adopted");
  assert.deepEqual(calls.download, []);
  assert.equal(readFileSync(join(stateRoot, "_local-inference", "d1-2b", "chat.gguf"), "utf8"), MODEL_BYTES);
  assert.equal(readFileSync(join(stateRoot, "_local-decision", "d1-2b", catalog.file), "utf8"), MODEL_BYTES, "the source stays");
});

test("a Decision file with a wrong hash is never adopted", async (t) => {
  const { stateRoot, prep, calls } = await fixture(t);
  const source = join(stateRoot, "_local-decision", "d1-2b");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, runtime.file), RT_BYTES);
  await writeFile(join(source, catalog.file), "X".repeat(MODEL_BYTES.length));
  const done = await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done;
  assert.equal(done.state, "ready");
  assert.deepEqual(calls.download, ["chat.gguf"], "the runtime was adopted, the tampered model downloaded");
  assert.equal(readFileSync(join(stateRoot, "_local-inference", "d1-2b", "chat.gguf"), "utf8"), MODEL_BYTES);
});

test("a download failure is stored as a code, not as text", async (t) => {
  const { prep } = await fixture(t, { download: async () => { throw Object.assign(new Error("https://secret.example/path /root/x"), { code: "size_mismatch" }); } });
  const done = await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done;
  assert.equal(done.state, "failed");
  assert.equal(done.errorCode, "size_mismatch");
  assert.ok(!JSON.stringify(done).includes("secret"));
});

test("a redirect to a non-https address stops the download with unsafe_redirect", async (t) => {
  const { prep } = await fixture(t, {
    download: undefined,
    fetchImpl: async () => new Response(null, { status: 302, headers: { location: "http://evil.invalid/x" } }),
  });
  const done = await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done;
  assert.equal(done.errorCode, "unsafe_redirect");
});

test("install --file copies a named file only when its hash is the profile's hash", async (t) => {
  const { stateRoot, prep, calls } = await fixture(t);
  const source = join(stateRoot, "given.gguf");
  await writeFile(source, PROFILE_BYTES);
  const embedding = { slot: "embedding", profile };
  await assert.rejects(prep.installFile({ profile, file: source, sha256: "b".repeat(64) }), { code: "sha256_mismatch" });
  await assert.rejects(prep.installFile({ profile, file: "relative.gguf", sha256: profile.artifactSha256 }), { code: "unsafe_artifact" });
  assert.equal(prep.status(embedding).state, "missing");
  const done = await (await prep.installFile({ profile, file: source, sha256: profile.artifactSha256.toUpperCase() })).done;
  assert.equal(done.state, "ready");
  assert.equal(done.origin, "file");
  assert.deepEqual(calls.download, ["rt.tar.gz"], "the model itself is never downloaded");
  assert.equal(readFileSync(join(stateRoot, "_local-inference", "emb-emb", "model.gguf"), "utf8"), PROFILE_BYTES);
  assert.equal(prep.status(embedding).state, "ready");
  assert.equal(createInstancePreparation({ stateRoot, runtime, models, extract: async () => {} }).status(embedding).state, "ready");
});

test("a file whose content does not have the stated hash is refused and not published", async (t) => {
  const { stateRoot, prep } = await fixture(t);
  const source = join(stateRoot, "wrong.gguf");
  await writeFile(source, "something else entirely");
  const done = await (await prep.installFile({ profile, file: source, sha256: profile.artifactSha256 })).done;
  assert.equal(done.state, "failed");
  assert.equal(done.errorCode, "sha256_mismatch");
  assert.equal(existsSync(join(stateRoot, "_local-inference", "emb-emb", "model.gguf")), false);
});

test("a symbolic link is not accepted as the file to install", async (t) => {
  const { stateRoot, prep } = await fixture(t);
  const source = join(stateRoot, "real.gguf");
  await writeFile(source, PROFILE_BYTES);
  await symlink(source, join(stateRoot, "link.gguf"));
  await assert.rejects(prep.installFile({ profile, file: join(stateRoot, "link.gguf"), sha256: profile.artifactSha256 }), { code: "unsafe_artifact" });
});

test("the embedding catalog has no pin: a name alone never installs", async (t) => {
  const { prep, calls } = await fixture(t);
  await assert.rejects(prep.install({ slot: "embedding", model: "emb" }), { code: "artifact_not_pinned" });
  await assert.rejects(prep.install({ slot: "chat", model: "unknown" }), { code: "invalid_model" });
  assert.deepEqual(calls.download, []);
});

test("remove deletes the slot's files, keeps the shared runtime and writes the audit entry", async (t) => {
  const { stateRoot, prep } = await fixture(t);
  await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done;
  await prep.remove(chat);
  assert.equal(prep.status(chat).state, "missing");
  assert.equal(existsSync(join(stateRoot, "_local-inference", "d1-2b")), false);
  assert.equal(existsSync(join(stateRoot, "_local-inference", "_runtime", runtime.file)), true);
  const log = (await readFile(join(stateRoot, "_local-inference", ".adaptive-learning", "destructive-ops.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(log.length, 1);
  assert.equal(log[0].event, "inference.model_removed");
  assert.equal(log[0].model, "d1-2b");
  assert.equal(prep.installedCount(), 0, "the audit directory is not an installed model");
  assert.equal(await prep.audit({ event: "inference.endpoint_removed", id: "gpu1" }), true);
  if (process.platform !== "win32") assert.equal(statSync(join(stateRoot, "_local-inference")).mode & 0o777, 0o700);
});

test("prepare removes a file that no longer matches its hash and reports artifact_invalid", async (t) => {
  const { stateRoot, prep } = await fixture(t);
  await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done;
  await writeFile(join(stateRoot, "_local-inference", "d1-2b", "chat.gguf"), "X".repeat(MODEL_BYTES.length));
  await assert.rejects(prep.prepare(chat), { code: "artifact_invalid" });
  assert.equal(existsSync(join(stateRoot, "_local-inference", "d1-2b", "chat.gguf")), false);
  assert.equal(prep.status(chat).state, "failed");
});

test("the runtime is unpacked once and not again while a slot may be running from it", async (t) => {
  const { prep, calls } = await fixture(t);
  await (await prep.install({ slot: "chat", model: "d1-2b", acceptLicense: true })).done;
  assert.equal(calls.extract, 1);
  await prep.prepare(chat);
  await prep.prepare(chat);
  assert.equal(calls.extract, 1);
});
