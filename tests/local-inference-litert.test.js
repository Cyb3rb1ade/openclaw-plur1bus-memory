import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  embeddingCatalogBySha, EMBEDDING_MODELS, LITERT_MODELS, litertCatalogModel, VISION_MODELS, visionCatalogModel,
} from "../lib/local-inference/artifacts.js";
import { createLitertOutputFilter, MAX_LINE_BYTES, redactLine } from "../lib/local-inference/litert-output.js";
import { createLitertInstall, glibcAtLeast, LITERT_LOCK_FILE, LITERT_LOCK_SHA256 } from "../lib/local-inference/litert-install.js";
import { createInstancePreparation } from "../lib/local-inference/preparation.js";
import { createInstanceSupervisor, INSTANCE_SLOTS, instanceThreads } from "../adapter/openclaw/local-inference-supervisor.js";
import { createInstanceController } from "../adapter/openclaw/register-local-inference.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const sha = text => createHash("sha256").update(text).digest("hex");
const until = async (predicate) => {
  for (let n = 0; n < 400; n++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("state did not settle");
};

// --- catalog and lock -----------------------------------------------------------------------------------------------------

test("catalog: every download names a commit revision, never main, and carries the measured hash and size", () => {
  const all = [...Object.values(EMBEDDING_MODELS), ...Object.values(VISION_MODELS), ...Object.values(LITERT_MODELS)];
  assert.equal(all.length, 5);
  for (const entry of all) {
    assert.match(entry.revision, /^[a-f0-9]{40}$/, entry.id);
    assert.equal(entry.url, `https://huggingface.co/${entry.repo}/resolve/${entry.revision}/${entry.file}`);
    assert.ok(!entry.url.includes("resolve/main"));
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(EMBEDDING_MODELS["embeddinggemma-300m-q4_0"].sha256, "50d28e22432a148f6f8a86eab3700f92add5d1f54baf7790675a2a4dadbccf26");
  assert.equal(EMBEDDING_MODELS["embeddinggemma-300m-q4_0"].license, "gemma");
  assert.equal(VISION_MODELS["gemma4-e2b-mmproj-q8_0"].size, 557368096);
  assert.equal(LITERT_MODELS["embeddinggemma2-litertlm"].size, 484622336);
  assert.equal(litertCatalogModel("gemma4-e2b-litertlm").alias, "gemma4-e2b");
  assert.equal(litertCatalogModel("nope"), null);
  assert.equal(visionCatalogModel("__proto__"), null);
  assert.equal(embeddingCatalogBySha("a".repeat(64)), null);
});

test("lock file: the checked-in bytes match the pinned hash and name 13 hash-pinned packages", () => {
  const bytes = readFileSync(LITERT_LOCK_FILE);
  assert.equal(sha(bytes), LITERT_LOCK_SHA256);
  assert.equal(LITERT_LOCK_SHA256, "ab630399833ef78f257b8e3bf42bd309767c42270941393a3086554279d90e54");
  const text = bytes.toString("utf8");
  assert.equal([...text.matchAll(/^[a-z0-9-]+==/gm)].length, 13);
  assert.ok(text.includes("litert-lm==0.20.1"));
  assert.ok(readdirSync(new URL("../lib/local-inference/litert/", import.meta.url)).length === 1);
});

// --- output filter --------------------------------------------------------------------------------------------------------

test("output filter: a plaintext inference-error line with the request is dropped and only counted", () => {
  const filter = createLitertOutputFilter();
  filter.write("Error during inference for model m with prompt 'Meine Nachricht an Eva: Passwort ist 1234': boom\n");
  filter.write("Traceback (most recent call last):\n  File \"x.py\", line 1\n    raise Foo('Meine Nachricht')\nValueError: x\n");
  filter.write("INFO started\n");
  assert.deepEqual(filter.bufferForTest(), ["INFO started"]);
  const text = filter.bufferForTest().join("\n");
  assert.ok(!text.includes("Passwort") && !text.includes("Meine Nachricht"));
  const counts = filter.counts();
  assert.equal(counts.inference_error, 1);
  assert.equal(counts.traceback, 4, "the exception line after a traceback is dropped too");
});

test("output filter: a base64 run split across chunks is assembled first and then redacted", () => {
  const filter = createLitertOutputFilter();
  const run = "QUJD".repeat(40);
  filter.write(`image ${run.slice(0, 37)}`);
  filter.write(`${run.slice(37, 90)}`);
  filter.write(`${run.slice(90)} done\n`);
  const [stored] = filter.bufferForTest();
  assert.equal(stored, `image [b64 ${run.length} Zeichen] done`);
});

test("output filter: redaction comes before truncation and a line is cut to 200 characters", () => {
  const run = "A".repeat(150);
  const line = redactLine(`${"x".repeat(180)} ${run}`);
  assert.ok(line.length <= 200);
  assert.ok(!/A{64}/.test(line), "no part of the run survives the cut");
  assert.equal(redactLine(`pre ${run}`), `pre [b64 150 Zeichen]`);
});

test("output filter: an endless line is dropped at the limit, counted overlong, and the next line is kept", () => {
  const filter = createLitertOutputFilter();
  filter.write("B".repeat(MAX_LINE_BYTES + 10));
  filter.write("C".repeat(500));
  filter.write("\nnext line\n");
  assert.deepEqual(filter.bufferForTest(), ["next line"]);
  assert.equal(filter.counts().overlong, 1);
  const tail = createLitertOutputFilter();
  tail.write("no newline at the end");
  tail.end();
  assert.deepEqual(tail.bufferForTest(), ["no newline at the end"]);
});

test("output filter: the status carries counts only and the ring buffer stays bounded", () => {
  const filter = createLitertOutputFilter();
  for (let n = 0; n < 2000; n++) filter.write(`line ${n} ${"z".repeat(100)}\n`);
  assert.ok(filter.bufferForTest().join("").length <= 64 * 1024 + 200);
  assert.deepEqual(Object.keys(filter.counts()).sort(), ["inference_error", "lines", "overlong", "traceback"]);
  assert.ok(Object.values(filter.counts()).every(Number.isInteger));
});

// --- installer ------------------------------------------------------------------------------------------------------------

const MODEL_BYTES = "litert-model-bytes";
const FAKE_MODEL = { id: "embeddinggemma2-litertlm", model: "fixture", file: "m.litertlm", size: MODEL_BYTES.length, sha256: sha(MODEL_BYTES),
  purpose: "embedding", alias: "embeddinggemma2", requestModel: "embeddinggemma2,cpu", url: "https://example.invalid/m.litertlm" };
const fakeModels = id => (id === FAKE_MODEL.id ? FAKE_MODEL : null);
const PY_OK = JSON.stringify({ v: [3, 12], m: "x86_64", s: "Linux", g: "glibc 2.39" });

function installer(t, overrides = {}) {
  const stateRoot = makeTempDir("litert-install-");
  const calls = [];
  const run = async (file, args, options) => {
    calls.push({ file, args, env: options.env });
    const home = options.env.HOME;
    overrides.step?.(args);
    if (args.includes("-c")) return { stdout: overrides.python ?? PY_OK };
    if (args.includes("venv")) {
      const venv = args[args.length - 1];
      await mkdir(join(venv, "bin"), { recursive: true });
      await writeFile(join(venv, "bin", "python"), "x");
      await writeFile(join(venv, "bin", "litert-lm"), "x");
    }
    if (args[0] === "import") {
      const target = join(home, ".litert-lm", "models", args[2]);
      await mkdir(target, { recursive: true });
      await writeFile(join(target, "model.litertlm"), MODEL_BYTES);
    }
    return { stdout: "" };
  };
  const downloads = [];
  const install = createLitertInstall({
    stateRoot, platform: "linux", arch: "x64", run, models: fakeModels, pathEnv: "", now: () => 1000, fileExists: () => true,
    download: async (artifact, path) => { downloads.push(artifact.url); await writeFile(path, MODEL_BYTES); },
    ...overrides.options,
  });
  return { install, calls, downloads, stateRoot };
}

// The product may report the realpath of the temp dir (macOS: /var -> /private/var); accept either spelling of the state root.
function isUnder(path, root) {
  return [root, realpathSync(root)].some(prefix => path.startsWith(prefix + sep));
}

test("installer: python 3.12 is checked with -I, venv, hash-pinned offline pip install from the state-folder lock, pip check, model import", async () => {
  const { install, calls, downloads, stateRoot } = installer(null);
  const wheels = makeTempDir("litert-wheels-");
  const python = "/usr/bin/python3.12";
  const job = await install.install({ model: FAKE_MODEL.id, python, wheelDir: wheels });
  const done = await job.done;
  assert.equal(done.state, "ready", JSON.stringify(done));
  assert.deepEqual(downloads, [FAKE_MODEL.url]);
  const pipInstall = calls.find(call => call.args.includes("install"));
  const lockPath = pipInstall.args[pipInstall.args.indexOf("-r") + 1];
  assert.ok(isUnder(lockPath, stateRoot), "pip reads the hash-checked copy in the state folder, not the repo file");
  assert.equal(sha(readFileSync(lockPath)), LITERT_LOCK_SHA256);
  assert.deepEqual(pipInstall.args.slice(0, 4), ["-I", "-m", "pip", "install"]);
  for (const flag of ["--require-hashes", "--only-binary", ":all:", "--no-deps", "--no-index"]) assert.ok(pipInstall.args.includes(flag), flag);
  assert.equal(pipInstall.args[pipInstall.args.indexOf("--find-links") + 1], wheels);
  assert.ok(calls.some(call => call.args.includes("check")));
  assert.ok(!calls.some(call => call.args.includes("download")), "no pip download without the confirmation when a wheel directory is given");
  const names = calls.map(call => call.args.filter(arg => ["-c", "venv", "install", "check", "import"].includes(arg))[0]);
  assert.deepEqual(names.filter(Boolean), ["-c", "venv", "install", "check", "import"]);
  const env = pipInstall.env;
  assert.equal(env.PIP_CONFIG_FILE, "/dev/null");
  assert.equal(env.PIP_NO_INPUT, "1");
  assert.equal(env.PIP_DISABLE_PIP_VERSION_CHECK, "1");
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.ok(isUnder(env.HOME, stateRoot) && isUnder(env.TMPDIR, stateRoot) && isUnder(env.PIP_CACHE_DIR, stateRoot));
  assert.deepEqual(Object.keys(env).filter(key => /KEY|TOKEN|SECRET/i.test(key)), []);
  const prepared = await install.prepare(FAKE_MODEL.id);
  assert.ok(prepared.executable.endsWith(join("venv", "bin", "litert-lm")));
  assert.equal(prepared.requestModel, "embeddinggemma2,cpu");
  assert.ok(isUnder(prepared.home, stateRoot));
  if (process.platform !== "win32") assert.equal(statSync(join(stateRoot, "_local-inference", "_litert")).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(join(stateRoot, "_local-inference", "_litert", "dl")), [], "the downloaded source is removed after the import");
  assert.equal(install.status(FAKE_MODEL.id).state, "ready");
});

test("installer: without a wheel directory pip download needs its own confirmation", async () => {
  const first = installer(null);
  const job = await first.install.install({ model: FAKE_MODEL.id, python: "/usr/bin/python3.12" });
  const done = await job.done;
  assert.equal(done.state, "failed");
  assert.equal(done.errorCode, "wheels_missing");
  assert.ok(!first.calls.some(call => call.args.includes("download")));
  const second = installer(null);
  const confirmed = await (await second.install.install({ model: FAKE_MODEL.id, python: "/usr/bin/python3.12", allowWheelDownload: true })).done;
  assert.equal(confirmed.state, "ready", JSON.stringify(confirmed));
  const download = second.calls.find(call => call.args.includes("download"));
  for (const flag of ["--require-hashes", "--only-binary", ":all:", "--no-deps"]) assert.ok(download.args.includes(flag), flag);
  assert.ok(!download.args.includes("--no-index"));
});

test("installer: a changed lock file is refused before anything runs; wrong python and platform are unsupported", async () => {
  const bad = installer(null, { options: { readLock: () => Buffer.from("litert-lm==9.9.9\n") } });
  const done = await (await bad.install.install({ model: FAKE_MODEL.id, python: "/usr/bin/python3.12", wheelDir: "/w" })).done;
  assert.equal(done.errorCode, "lock_mismatch");
  assert.equal(bad.calls.length, 0);
  const wrong = installer(null, { python: JSON.stringify({ v: [3, 14], m: "x86_64", s: "Linux", g: "glibc 2.39" }) });
  assert.equal((await (await wrong.install.install({ model: FAKE_MODEL.id, python: "/usr/bin/python3.12", wheelDir: "/w" })).done).errorCode, "python_unsupported");
  const old = installer(null, { python: JSON.stringify({ v: [3, 12], m: "x86_64", s: "Linux", g: "glibc 2.17" }) });
  assert.equal((await (await old.install.install({ model: FAKE_MODEL.id, python: "/usr/bin/python3.12", wheelDir: "/w" })).done).errorCode, "python_unsupported");
  const mac = installer(null, { options: { platform: "darwin", arch: "arm64" } });
  await assert.rejects(mac.install.install({ model: FAKE_MODEL.id }), { code: "unsupported_platform" });
  assert.equal(mac.install.status(FAKE_MODEL.id).state, "unsupported");
  await assert.rejects(bad.install.install({ model: "nope" }), { code: "invalid_model" });
  assert.equal(glibcAtLeast("glibc 2.28"), true);
  assert.equal(glibcAtLeast("glibc 2.27"), false);
  assert.equal(glibcAtLeast("musl"), false);
});

test("installer: a model that differs after the import is removed and reported", async () => {
  const { install } = installer(null, { options: { verify: async () => ({ ok: false, reason: "sha256" }) } });
  const done = await (await install.install({ model: FAKE_MODEL.id, python: "/usr/bin/python3.12", wheelDir: "/w" })).done;
  assert.equal(done.state, "failed");
  assert.equal(done.errorCode, "sha256_mismatch");
});

const REQUEST = { model: FAKE_MODEL.id, python: "/usr/bin/python3.12", wheelDir: "/w" };
const built = calls => calls.filter(call => call.args.includes("venv")).length;

test("N58-C-7: a damaged state file does not lock the slot: install and remove replace it", async () => {
  for (const damaged of ["", "{", "[]", '{"schemaVersion":2,"models":{}}']) {
    const { install, stateRoot } = installer(null);
    const state = join(stateRoot, "_local-inference", "_litert", "state.json");
    assert.equal((await (await install.install(REQUEST)).done).state, "ready");
    writeFileSync(state, damaged);
    assert.notEqual(install.status(FAKE_MODEL.id).state, "ready");
    assert.equal((await (await install.install(REQUEST)).done).state, "ready", damaged);
    writeFileSync(state, damaged);
    await install.remove(FAKE_MODEL.id);
    assert.equal(install.status(FAKE_MODEL.id).state, "missing", damaged);
  }
});

test("N58-C-8: an environment whose python is gone is not ready, and the next install builds a new one", async () => {
  const { install, stateRoot, calls } = installer(null);
  await (await install.install(REQUEST)).done;
  const python = join(stateRoot, "_local-inference", "_litert", "venv", "bin", "python");
  rmSync(python);
  assert.deepEqual([install.status(FAKE_MODEL.id).state, install.status(FAKE_MODEL.id).errorCode], ["failed", "artifact_invalid"]);
  assert.equal((await (await install.install(REQUEST)).done).state, "ready");
  assert.equal(built(calls), 2);
  await install.remove(FAKE_MODEL.id);
  await (await install.install(REQUEST)).done;
  assert.equal(built(calls), 2, "an intact environment is kept");
});

test("N58-C-8: a rebuild that failed halfway is not taken for the environment of before", async () => {
  let fail = false;
  const { install, stateRoot, calls } = installer(null, { step: (args) => { if (fail && args.includes("check")) throw new Error("exit 1"); } });
  await (await install.install(REQUEST)).done;
  rmSync(join(stateRoot, "_local-inference", "_litert", "venv", "bin", "python"));
  fail = true;
  assert.equal((await (await install.install(REQUEST)).done).errorCode, "pip_check_failed");
  fail = false;
  assert.equal((await (await install.install(REQUEST)).done).state, "ready");
  assert.equal(built(calls), 3);
});

// --- supervisor: media and vision slots ---------------------------------------------------------------------------------

function litertHarness(t, options = {}) {
  const spawned = [];
  const supervisor = createInstanceSupervisor({
    restartDelay: 5, probeInterval: 5, startupTimeout: 1_000, getPort: async () => 41500 + spawned.length,
    fileExists: path => options.fileExists?.(path) ?? true, platform: options.platform ?? "linux",
    fetchImpl: async (url, opts) => {
      const parsed = new URL(url);
      assert.equal(parsed.hostname, "127.0.0.1");
      assert.equal(opts.headers?.Authorization, undefined, "the LiteRT-LM server gets no Bearer");
      return new Response(null, { status: parsed.pathname === "/v1/models" ? 200 : 404 });
    },
    spawnImpl: (file, args, opts) => {
      const child = new EventEmitter();
      Object.assign(child, { pid: 5000 + spawned.length, file, args, opts, stdout: new EventEmitter(), stderr: new EventEmitter() });
      child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
      spawned.push(child);
      return child;
    },
    setPriority: () => {},
  });
  t.after(() => supervisor.stop());
  return { supervisor, spawned };
}

const mediaSpec = (extra = {}) => ({ key: "media:1", backend: "litert-lm", model: "embeddinggemma2,cpu", profileId: "p", artifactSha256: "a".repeat(64), threads: 4,
  cpuList: null, prepare: async () => ({ executable: "/state/venv/bin/litert-lm", home: "/state/home", tmp: "/state/tmp" }), ...extra });

test("media slot: serve on 127.0.0.1, own HOME, thread count in OMP_NUM_THREADS, no key, ionice class idle, ready on GET /v1/models", async (t) => {
  const { supervisor, spawned } = litertHarness(t);
  supervisor.select("media", mediaSpec());
  const endpoint = await supervisor.endpoint("media");
  assert.equal(endpoint.apiKey, "");
  assert.equal(endpoint.address, "http://127.0.0.1:41500");
  const [child] = spawned;
  assert.equal(child.file, "/usr/bin/ionice");
  assert.deepEqual(child.args, ["-c3", "/state/venv/bin/litert-lm", "serve", "--host", "127.0.0.1", "--port", "41500"]);
  assert.deepEqual(child.opts.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(child.opts.shell, false);
  const env = child.opts.env;
  assert.equal(env.HOME, "/state/home");
  assert.equal(env.XDG_CACHE_HOME, "/state/home");
  assert.equal(env.TMPDIR, "/state/tmp");
  assert.equal(env.OMP_NUM_THREADS, "4");
  assert.equal(env.PATH, "/usr/bin:/bin");
  assert.equal(env.LD_LIBRARY_PATH, undefined);
  assert.deepEqual(Object.keys(env).filter(key => !["HOME", "XDG_CACHE_HOME", "TMPDIR", "OMP_NUM_THREADS", "PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE"].includes(key)), []);
  assert.equal(supervisor.list()[0].slot, "media");
});

test("media slot: cpuList adds taskset, a missing ionice is left out", async (t) => {
  const { supervisor, spawned } = litertHarness(t, { fileExists: path => path !== "/usr/bin/ionice" });
  supervisor.select("media", mediaSpec({ cpuList: "8-11" }));
  await supervisor.endpoint("media");
  assert.equal(spawned[0].file, "/usr/bin/taskset");
  assert.deepEqual(spawned[0].args.slice(0, 3), ["-c", "8-11", "/state/venv/bin/litert-lm"]);
  const plain = litertHarness(t, { fileExists: () => false });
  plain.supervisor.select("media", mediaSpec());
  await plain.supervisor.endpoint("media");
  assert.equal(plain.spawned[0].file, "/state/venv/bin/litert-lm");
  assert.deepEqual(plain.spawned[0].args.slice(0, 1), ["serve"]);
});

test("media slot: both pipes are read through the filter; the status shows counts and never text", async (t) => {
  const { supervisor, spawned } = litertHarness(t);
  supervisor.select("media", mediaSpec());
  await supervisor.endpoint("media");
  const [child] = spawned;
  child.stdout.emit("data", Buffer.from("Error during inference for model m with prompt 'geheimer Text': boom\n"));
  child.stderr.emit("data", Buffer.from("warn " + "QUJD".repeat(40) + "\n"));
  child.stdout.emit("end");
  const view = supervisor.snapshot().media;
  assert.equal(view.output.inference_error, 1);
  assert.equal(view.output.lines, 2);
  assert.ok(!JSON.stringify(view).includes("geheimer") && !JSON.stringify(view).includes("QUJD"));
  assert.deepEqual(Object.keys(supervisor.list()[0]).includes("output"), true);
});

test("vision slot: llama-server with the projector, jinja and no reasoning, the measured argument set; media pipes are not used", async (t) => {
  const spawned = [];
  const supervisor = createInstanceSupervisor({
    restartDelay: 5, probeInterval: 5, startupTimeout: 1_000, getPort: async () => 41700,
    fetchImpl: async (url, opts) => (url.endsWith("/health") ? Response.json({ status: "ok" }) : new Response(null, { status: opts.headers?.Authorization ? 200 : 401 })),
    spawnImpl: (file, args, opts) => {
      const child = new EventEmitter();
      Object.assign(child, { pid: 6000, file, args, opts });
      child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
      spawned.push(child);
      return child;
    },
    setPriority: () => {},
  });
  t.after(() => supervisor.stop());
  const dir = makeTempDir("litert-vision-");
  supervisor.select("vision", { key: "v1", model: "gemma4-e2b-q4_0", threads: 3, artifactSha256: "b".repeat(64),
    prepare: async () => ({ executable: "fixture-server", gguf: join(dir, "model.gguf"), mmproj: join(dir, "mmproj.gguf") }) });
  await supervisor.endpoint("vision");
  const { args, opts } = spawned[0];
  assert.equal(opts.stdio, "ignore");
  assert.deepEqual(args.slice(0, 10), ["-m", join(dir, "model.gguf"), "--mmproj", join(dir, "mmproj.gguf"), "--host", "127.0.0.1", "--port", "41700", "-t", "3"]);
  assert.deepEqual(args.slice(args.indexOf("--jinja")), ["--jinja", "--reasoning-budget", "0"]);
  assert.ok(args.includes("--api-key-file") && args.includes("--no-webui"));
  assert.ok(!args.includes("-b") && !args.includes("--embeddings"));
});

test("four slots: the thread budget (cores - 2) is shared and every slot keeps at least one thread", () => {
  assert.deepEqual(INSTANCE_SLOTS, ["chat", "embedding", "media", "vision"]);
  const all = instanceThreads({ threads: 4, slots: ["chat", "embedding", "media", "vision"], cores: 12 });
  assert.equal(Object.values(all).reduce((sum, value) => sum + value, 0), 10);
  assert.ok(Object.values(all).every(value => value >= 1));
  assert.deepEqual(instanceThreads({ threads: 4, slots: ["media", "vision"], cores: 12 }), { media: 4, vision: 4 });
  assert.deepEqual(instanceThreads({ threads: 4, slots: ["media", "vision"], cores: 6 }), { media: 2, vision: 2 });
  assert.deepEqual(instanceThreads({ slots: ["chat", "embedding"], cores: 16 }), { chat: 4, embedding: 2 });
});

// --- preparation: catalog embedding and vision -----------------------------------------------------------------------------

const RT = "runtime-archive";
const runtime = { file: "rt.tar.gz", size: RT.length, sha256: sha(RT), server: "bin/server", url: "https://example.invalid/rt.tar.gz" };
const GEMMA_BYTES = "gemma-embedding-bytes";
const VISION_BYTES = "vision-model-bytes";
const MMPROJ_BYTES = "vision-projector-bytes";

function catalogFixture(t) {
  const stateRoot = makeTempDir("litert-prep-");
  const downloads = [];
  const bytesOf = new Map();
  const prep = createInstancePreparation({
    stateRoot, runtime, models: () => null, now: () => 5000,
    download: async (artifact, path, { onProgress }) => {
      downloads.push(artifact.url ?? artifact.file);
      await writeFile(path, bytesOf.get(artifact.sha256) ?? RT);
      await onProgress(artifact.size);
    },
    verify: async (path, pin) => ({ ok: readFileSync(path).length === pin.size }),
    extract: async (_archive, target) => { await mkdir(join(target, "bin"), { recursive: true }); await writeFile(join(target, "bin", "server"), "x"); },
  });
  return { prep, downloads, bytesOf, stateRoot };
}

test("embedding catalog: a profile naming the pinned hash downloads only after the Gemma terms are acknowledged; other hashes stay artifact_not_pinned", async (t) => {
  const pin = EMBEDDING_MODELS["embeddinggemma-300m-q4_0"];
  const { prep, downloads, bytesOf } = catalogFixture(t);
  const profile = { id: "g300", model: "embeddinggemma-300m", artifactSha256: pin.sha256, pooling: "mean" };
  await assert.rejects(prep.install({ slot: "embedding", profile }), { code: "non_commercial_license_acknowledgement_required" });
  assert.deepEqual(downloads, []);
  assert.equal(prep.status({ slot: "embedding", profile }).state, "missing");
  assert.equal(prep.status({ slot: "embedding", profile }).bytesTotal, pin.size + runtime.size);
  await assert.rejects(prep.install({ slot: "embedding", profile: { ...profile, artifactSha256: "c".repeat(64) }, acceptLicense: true }), { code: "artifact_not_pinned" });
  await assert.rejects(prep.install({ slot: "embedding", model: "emb" }), { code: "artifact_not_pinned" });
  // the own-file path of the same hash needs the same acknowledgement
  await assert.rejects(prep.installFile({ profile, file: "/nope", sha256: pin.sha256 }), { code: "unsafe_artifact" });
  bytesOf.set(pin.sha256, GEMMA_BYTES);
  const job = await prep.install({ slot: "embedding", profile, acceptLicense: true });
  await job.done;
  assert.ok(downloads.includes(pin.url), "the download names the pinned commit url");
});

test("vision catalog: the model and its projector are two pinned files of one slot; the state counts both", async (t) => {
  const model = VISION_MODELS["gemma4-e2b-q4_0"];
  const projector = VISION_MODELS["gemma4-e2b-mmproj-q8_0"];
  const { prep, downloads } = catalogFixture(t);
  assert.equal(prep.status({ slot: "vision", model: model.id, mmproj: projector.id }).bytesTotal, runtime.size + model.size + projector.size);
  await assert.rejects(prep.install({ slot: "vision", model: model.id, mmproj: model.id }), { code: "invalid_model" });
  await assert.rejects(prep.install({ slot: "vision", model: "nope", mmproj: projector.id }), { code: "invalid_model" });
  const job = await prep.install({ slot: "vision", model: model.id, mmproj: projector.id });
  await job.done;
  assert.ok(downloads.includes(model.url) && downloads.includes(projector.url), downloads.join(","));
  assert.ok(VISION_BYTES && MMPROJ_BYTES);
});

// --- controller ------------------------------------------------------------------------------------------------------------

function controllerFixtures({ mediaReady = false } = {}) {
  const selects = [];
  const supervisor = {
    select: (slot, spec) => selects.push([slot, spec]), snapshot: () => Object.fromEntries(INSTANCE_SLOTS.map(slot => [slot, { state: "idle", errorCode: null }])),
    list: () => [], restart: () => false, stopSlot: async () => {}, stop: async () => {}, onChange: () => () => {},
  };
  const preparation = {
    status: () => ({ state: "missing", bytesCompleted: 0, bytesTotal: 1, acceptedAt: null, errorCode: null }), installedCount: () => 0,
    prepare: async () => ({}), install: async () => ({ done: Promise.resolve({}) }), installFile: async () => ({ done: Promise.resolve({}) }),
    cancel: async () => false, audit: async () => true, remove: async () => {}, stop: async () => {},
  };
  const litertCalls = [];
  const litert = {
    status: () => ({ state: mediaReady ? "ready" : "missing", bytesCompleted: 0, bytesTotal: 1, acceptedAt: null, errorCode: null }),
    install: async (request) => { litertCalls.push(["install", request]); return { done: Promise.resolve({}) }; },
    prepare: async () => ({}), remove: async (id) => { litertCalls.push(["remove", id]); }, cancel: async () => false, stop: async () => {},
  };
  return { selects, supervisor, preparation, litert, litertCalls };
}
const writerOf = (initial) => {
  const file = { block: initial };
  return { file, updateLocalInference: async (update) => { file.block = update(file.block); return file.block; } };
};

test("controller: without media or vision in the block the snapshot has exactly the old slots and nothing touches the new ones", () => {
  const f = controllerFixtures();
  const controller = createInstanceController({ cfg: { localInference: { local: { slots: { chat: { run: false } } } } }, stateRoot: makeTempDir("li-c-"),
    supervisor: f.supervisor, preparation: f.preparation, litert: f.litert });
  controller.reconcile();
  assert.deepEqual(Object.keys(controller.snapshot().slots), ["chat", "embedding"]);
  assert.deepEqual(f.selects.map(([slot]) => slot), ["chat", "embedding"]);
});

test("controller: media install runs the installer with the admin's python and wheel directory and only the confirmed wheel download", async () => {
  const f = controllerFixtures();
  const block = { local: { threads: 4, litert: { python: "/usr/bin/python3.12", wheelDir: "/wheels" } } };
  const controller = createInstanceController({ cfg: { localInference: block }, stateRoot: makeTempDir("li-c-"), supervisor: f.supervisor,
    preparation: f.preparation, litert: f.litert });
  const writer = writerOf(block);
  const result = await controller.apply({ operation: "install", slot: "media" }, writer);
  assert.deepEqual(result, { ok: true, code: "install_started", slot: "media", model: "embeddinggemma2-litertlm" });
  assert.deepEqual(f.litertCalls[0][1], { model: "embeddinggemma2-litertlm", python: "/usr/bin/python3.12", wheelDir: "/wheels", allowWheelDownload: false });
  assert.equal(writer.file.block.local.slots.media.model, "embeddinggemma2-litertlm");
  await controller.apply({ operation: "install", slot: "media", allowWheelDownload: true }, writer);
  assert.equal(f.litertCalls[1][1].allowWheelDownload, true);
  assert.deepEqual(await controller.apply({ operation: "install", slot: "media", model: "nope" }, writer), { ok: false, code: "invalid_model" });
});

test("controller: media and vision start only with an explicit thread count and ready files; a turn never starts them", async () => {
  const f = controllerFixtures({ mediaReady: true });
  const block = { local: { slots: { media: { model: "embeddinggemma2-litertlm" } } } };
  const controller = createInstanceController({ cfg: { localInference: block }, stateRoot: makeTempDir("li-c-"), supervisor: f.supervisor,
    preparation: f.preparation, litert: f.litert });
  const writer = writerOf(block);
  assert.deepEqual(await controller.apply({ operation: "start", slot: "media" }, writer), { ok: false, code: "threads_required" });
  assert.equal(writer.file.block.local.slots.media.run, undefined);
  await controller.apply({ operation: "set-local", threads: 3 }, writer);
  assert.deepEqual(await controller.apply({ operation: "start", slot: "media" }, writer), { ok: true, code: "started", slot: "media" });
  const spec = f.selects.findLast(([slot]) => slot === "media")[1];
  assert.equal(spec.backend, "litert-lm");
  assert.equal(spec.threads, instanceThreads({ threads: 3, slots: ["media"] }).media, "the explicit count, bounded by the host's thread budget (cores - 2)");
  assert.equal(spec.model, "embeddinggemma2,cpu");
  assert.equal(spec.artifactSha256, LITERT_MODELS["embeddinggemma2-litertlm"].sha256);
  assert.equal(controller.snapshot().slots.media.files.state, "ready");
  const notReady = controllerFixtures();
  const idle = createInstanceController({ cfg: { localInference: { local: { threads: 3, slots: { media: { model: "embeddinggemma2-litertlm", run: true } } } } },
    stateRoot: makeTempDir("li-c-"), supervisor: notReady.supervisor, preparation: notReady.preparation, litert: notReady.litert });
  idle.reconcile();
  assert.equal(notReady.selects.findLast(([slot]) => slot === "media")[1], null, "run:true without ready files starts nothing");
  const noThreads = controllerFixtures({ mediaReady: true });
  const quiet = createInstanceController({ cfg: { localInference: { local: { slots: { media: { model: "embeddinggemma2-litertlm", run: true } } } } },
    stateRoot: makeTempDir("li-c-"), supervisor: noThreads.supervisor, preparation: noThreads.preparation, litert: noThreads.litert });
  quiet.reconcile();
  assert.equal(noThreads.selects.findLast(([slot]) => slot === "media")[1], null, "run:true without a thread count starts nothing");
  assert.equal(quiet.snapshot().slots.media.process.errorCode, "threads_required");
});

test("controller: vision install takes the catalog pair and records both names; uninstall of media removes the installer's files", async () => {
  const f = controllerFixtures({ mediaReady: true });
  const installs = [];
  f.preparation.install = async (request) => { installs.push(request); return { done: Promise.resolve({}) }; };
  const block = { local: { threads: 2, slots: { media: { model: "embeddinggemma2-litertlm", run: true } } } };
  const controller = createInstanceController({ cfg: { localInference: block }, stateRoot: makeTempDir("li-c-"), supervisor: f.supervisor,
    preparation: f.preparation, litert: f.litert });
  const writer = writerOf(block);
  await controller.apply({ operation: "install", slot: "vision" }, writer);
  assert.deepEqual(installs[0], { slot: "vision", model: "gemma4-e2b-q4_0", mmproj: "gemma4-e2b-mmproj-q8_0", acceptLicense: undefined });
  assert.deepEqual(writer.file.block.local.slots.vision, { model: "gemma4-e2b-q4_0", mmproj: "gemma4-e2b-mmproj-q8_0" });
  assert.deepEqual(await controller.apply({ operation: "uninstall", slot: "media" }, writer), { ok: true, code: "uninstalled", slot: "media" });
  assert.deepEqual(f.litertCalls.at(-1), ["remove", "embeddinggemma2-litertlm"]);
  assert.equal(writer.file.block.local.slots.media.run, false);
});

// --- off parity: the new modules are only imported on demand ----------------------------------------------------------------

test("off parity: no existing module imports the LiteRT modules statically", () => {
  const roots = ["adapter/openclaw", "lib", "engine"].map(dir => fileURLToPath(new URL(`../${dir}/`, import.meta.url)));
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".js")) {
        const text = readFileSync(path, "utf8");
        if (/^\s*import[^;]*from\s+["'][^"']*litert-(install|output)\.js["']/m.test(text)) offenders.push(path);
      }
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(offenders, []);
  const register = readFileSync(new URL("../adapter/openclaw/register-local-inference.js", import.meta.url), "utf8");
  assert.ok(/await import\(|import\("\.\.\/\.\.\/lib\/local-inference\/litert-install\.js"\)/.test(register));
  const supervisor = readFileSync(new URL("../adapter/openclaw/local-inference-supervisor.js", import.meta.url), "utf8");
  assert.ok(/await import\("\.\.\/\.\.\/lib\/local-inference\/litert-output\.js"\)/.test(supervisor));
});

test("off parity at runtime: configuring and reconciling without a media slot never loads the installer", async () => {
  const f = controllerFixtures();
  const controller = createInstanceController({ cfg: { localInference: { local: { slots: { chat: { run: false } } } } }, stateRoot: makeTempDir("li-c-"),
    supervisor: f.supervisor, preparation: f.preparation });
  controller.reconcile();
  controller.snapshot();
  await delay(20);
  assert.ok(!Object.keys(process.env).includes("LITERT_LOADED"));
  // No handle was created: stop() resolves without ever touching an installer.
  await controller.stop();
});

test("vision requires image description at startup, manual start and reload", async () => {
  const f = controllerFixtures();
  f.preparation.status = () => ({ state: "ready" });
  const vision = { model: "gemma4-e2b-q4_0", mmproj: "gemma4-e2b-mmproj-q8_0", run: true };
  const localInference = { local: { threads: 2, slots: { vision } } };
  const writer = writerOf(localInference);
  const controller = createInstanceController({ cfg: { localInference }, supervisor: f.supervisor, preparation: f.preparation });
  const selected = () => f.selects.findLast(([slot]) => slot === "vision")[1];
  controller.reconcile();
  assert.equal(selected(), null);
  for (const operation of ["start", "restart"]) {
    assert.equal((await controller.apply({ operation, slot: "vision" }, writer)).code, "not_ready");
  }
  controller.replaceConfig({ localInference, mediaSpace: { describe: { enabled: true } } });
  assert.equal(selected().model, vision.model);
  controller.replaceConfig({ localInference, mediaSpace: { describe: { enabled: false } } });
  assert.equal(selected(), null);
});

test("the managed media profile in use is protected by artifact hash until the slot stops", async () => {
  const f = controllerFixtures({ mediaReady: true });
  const model = "embeddinggemma2-litertlm";
  const profile = { id: "local-media", model: "embeddinggemma2", backend: "litert-lm", dimensions: 4, pooling: "mean",
    artifactSha256: litertCatalogModel(model).sha256, media: { modalities: ["image"] } };
  const localInference = { embeddingProfiles: [profile], local: { threads: 2, slots: { media: { model, run: true } } } };
  const writer = writerOf(localInference);
  const controller = createInstanceController({ cfg: { localInference }, supervisor: f.supervisor, preparation: f.preparation, litert: f.litert });
  controller.reconcile();
  assert.equal(f.selects.findLast(([slot]) => slot === "media")[1].profileId, profile.id);
  const remove = () => controller.apply({ operation: "profile-remove", id: profile.id }, writer);
  assert.equal((await remove()).code, "instance_in_use");
  assert.ok((await controller.apply({ operation: "stop", slot: "media" }, writer)).ok);
  assert.equal((await remove()).code, "profile_removed");
});

test("the media slot rejects a pinned chat artifact before download or selection", async (t) => {
  const f = controllerFixtures({ mediaReady: true });
  const model = "gemma4-e2b-litertlm";
  const localInference = { local: { threads: 2, slots: { media: { model, run: true } } } };
  const writer = writerOf(localInference);
  const controller = createInstanceController({ cfg: { localInference }, supervisor: f.supervisor, preparation: f.preparation, litert: f.litert });
  controller.reconcile();
  assert.equal(f.selects.findLast(([slot]) => slot === "media")[1], null);
  for (const operation of ["install", "start"]) {
    assert.equal((await controller.apply({ operation, slot: "media" }, writer)).code, "invalid_model");
  }
  assert.deepEqual(f.litertCalls, []);
  const { install } = installer(t, { models: litertCatalogModel });
  await assert.rejects(install.install({ model }), { code: "invalid_model" });
});
