import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { makeTempDir } from "./helpers/temp-dir.js";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { normalizeMediaSpaceConfig, DEFAULT_ARCHIVE_RETENTION_DAYS } from "../lib/media/config.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const norm = raw => normalizeMediaSpaceConfig(raw);
const LIMITS = { capture: { sinceMs: 1_765_000_000_000, maxFileBytes: 5_000_000, maxAudioSeconds: 300, maxImagePixels: 20_000_000 }, blob: { maxBlobBytes: 2_000_000, maxStoreBytes: 1_000_000_000 } };
const merge = (...parts) => parts.reduce((a, b) => ({ ...a, ...b, capture: { ...a.capture, ...b.capture }, blob: { ...a.blob, ...b.blob }, recall: { ...a.recall, ...b.recall } }), {});

test("without a block, or an empty one, everything is off with the documented defaults", () => {
  for (const raw of [undefined, null, {}]) {
    const cfg = norm(raw);
    assert.equal(cfg.configured, raw !== undefined && raw !== null);
    assert.equal(cfg.enabled, false);
    assert.deepEqual({ ...cfg.modalities }, { image: false, audio: false });
    assert.equal(cfg.capture.mode, "off");
    assert.equal(cfg.capture.sinceMs, null);
    assert.deepEqual({ ...cfg.capture.chatKinds }, { direct: true, group: false });
    assert.equal(cfg.capture.queueCap, 200);
    for (const key of ["maxFileBytes", "maxAudioSeconds", "maxImagePixels", "maxAttempts"]) assert.equal(cfg.capture[key], null, key);
    assert.equal(cfg.blob.imageMaxEdgePx, 1024);
    assert.equal(cfg.blob.maxBlobBytes, null);
    assert.equal(cfg.blob.maxStoreBytes, null);
    assert.deepEqual({ ...cfg.transcode }, { ffmpeg: false, ffmpegPath: "" });
    assert.deepEqual({ ...cfg.describe }, { enabled: false, maxPerHour: null });
    assert.equal(cfg.recall.mode, "off");
    assert.equal(cfg.recall.maxRerankDocs, 4);
    assert.equal(cfg.recall.rerankDocChars, 300);
    for (const key of ["maxSlots", "relativeGate", "armTimeoutMs", "warmWindowMs"]) assert.equal(cfg.recall[key], null, key);
    assert.deepEqual({ ...cfg.recall.minScore }, { image: null, audio: null });
    assert.equal(cfg.storage.retentionDays, null);
    assert.equal(cfg.storage.archiveRetentionDays, 30);
    assert.equal(DEFAULT_ARCHIVE_RETENTION_DAYS, 30);
    assert.equal(cfg.storage.snapshot, true);
    assert.equal(cfg.reconcile.enabled, false);
    assert.equal(cfg.effective.captureMode, "off");
    assert.equal(cfg.effective.recallMode, "off");
    assert.ok(Object.isFrozen(cfg) && Object.isFrozen(cfg.capture) && Object.isFrozen(cfg.recall.minScore));
  }
});

test("enabled gates the effective values: direct chats on, groups off, archive retention only while enabled", () => {
  const off = norm({ capture: { mode: "shadow", chatKinds: { direct: true, group: true } }, describe: { enabled: true, maxPerHour: 5 }, storage: { archiveRetentionDays: 7, snapshot: false } });
  assert.equal(off.effective.captureMode, "off");
  assert.deepEqual({ ...off.effective.chatKinds }, { direct: false, group: false });
  assert.equal(off.effective.describe, false);
  assert.equal(off.effective.archiveRetentionDays, null);
  assert.equal(off.effective.snapshot, true, "the snapshot switch is not in effect without the media space");
  const on = norm({ enabled: true, capture: { mode: "shadow", chatKinds: { group: true } }, describe: { enabled: true, maxPerHour: 5 }, storage: { archiveRetentionDays: 7, snapshot: false } });
  assert.equal(on.effective.captureMode, "shadow");
  assert.deepEqual({ ...on.effective.chatKinds }, { direct: true, group: true });
  assert.equal(on.effective.describe, true);
  assert.equal(on.effective.archiveRetentionDays, 7);
  assert.equal(on.effective.snapshot, false);
  assert.equal(norm({ enabled: true }).effective.archiveRetentionDays, 30);
});

test("capture.mode on needs the operating limits, shadow does not", () => {
  assert.equal(norm({ enabled: true, modalities: { image: true, audio: true }, capture: { mode: "shadow" } }).effective.captureMode, "shadow");
  const base = { enabled: true, modalities: { image: true, audio: true } };
  assert.throws(() => norm(merge(base, { capture: { mode: "on" } })), /mediaSpace\.capture\.mode on needs capture\.sinceMs, capture\.maxFileBytes, blob\.maxBlobBytes, blob\.maxStoreBytes, capture\.maxAudioSeconds, capture\.maxImagePixels/);
  const ok = norm(merge(base, LIMITS, { capture: { mode: "on" } }));
  assert.equal(ok.effective.captureMode, "on");
  for (const [section, key] of [["capture", "sinceMs"], ["capture", "maxFileBytes"], ["blob", "maxBlobBytes"], ["blob", "maxStoreBytes"], ["capture", "maxAudioSeconds"], ["capture", "maxImagePixels"]]) {
    const cfg = merge(base, LIMITS, { capture: { mode: "on" } });
    cfg[section] = { ...cfg[section], [key]: null };
    assert.throws(() => norm(cfg), new RegExp(key), key);
  }
  // Limits of a modality that is not taken are not required.
  const audioOnly = merge({ enabled: true, modalities: { audio: true } }, LIMITS, { capture: { mode: "on", maxImagePixels: undefined } });
  assert.equal(norm(audioOnly).effective.captureMode, "on");
  const imageOnly = merge({ enabled: true, modalities: { image: true } }, LIMITS, { capture: { mode: "on", maxAudioSeconds: undefined } });
  assert.equal(norm(imageOnly).effective.captureMode, "on");
});

test("describe.enabled needs describe.maxPerHour", () => {
  assert.throws(() => norm({ describe: { enabled: true } }), /mediaSpace\.describe\.maxPerHour is required/);
  assert.equal(norm({ describe: { enabled: true, maxPerHour: 6 } }).describe.maxPerHour, 6);
  assert.equal(norm({ describe: { maxPerHour: 6 } }).describe.enabled, false);
});

test("recall.mode on needs the measured thresholds and a media document window; shadow does not", () => {
  const base = { enabled: true, modalities: { image: true, audio: true } };
  assert.equal(norm(merge(base, { recall: { mode: "shadow" } })).effective.recallMode, "shadow");
  assert.throws(() => norm(merge(base, { recall: { mode: "on" } })), /recall\.mode on needs the measured thresholds recall\.maxSlots, recall\.relativeGate, recall\.minScore\.image, recall\.minScore\.audio/);
  const ready = { recall: { mode: "on", maxSlots: 2, relativeGate: 0.9, minScore: { image: 0.6, audio: 0.5 } } };
  assert.equal(norm(merge(base, ready)).effective.recallMode, "on");
  assert.throws(() => norm(merge(base, ready, { recall: { maxRerankDocs: 0 } })), /recall\.maxRerankDocs must not be 0/);
  // Only the thresholds of taken modalities are needed.
  const imageOnly = { enabled: true, modalities: { image: true }, recall: { mode: "on", maxSlots: 2, relativeGate: 0.9, minScore: { image: 0.6 } } };
  assert.equal(norm(imageOnly).effective.recallMode, "on");
  // 0 rerank documents is a valid value while the arm is not on.
  assert.equal(norm({ recall: { maxRerankDocs: 0 } }).recall.maxRerankDocs, 0);
});

test("rejections name the config path, never guess and never echo a value", () => {
  const bad = [
    [{ surprise: 1 }, /mediaSpace unknown key surprise/],
    [[], /mediaSpace must be an object/],
    [{ enabled: "yes" }, /mediaSpace\.enabled must be a boolean/],
    [{ modalities: { video: true } }, /mediaSpace\.modalities unknown key video/],
    [{ modalities: [] }, /mediaSpace\.modalities must be an object/],
    [{ capture: { mode: "always" } }, /mediaSpace\.capture\.mode must be one of off, shadow, on/],
    [{ capture: { chatKinds: { channel: true } } }, /capture\.chatKinds unknown key channel/],
    [{ capture: { chatKinds: { unknown: true } } }, /capture\.chatKinds unknown key unknown/],
    [{ capture: { chatKinds: { group: "yes" } } }, /capture\.chatKinds\.group must be a boolean/],
    [{ capture: { sinceMs: -1 } }, /capture\.sinceMs/],
    [{ capture: { sinceMs: 1.5 } }, /capture\.sinceMs/],
    [{ capture: { maxFileBytes: 0 } }, /capture\.maxFileBytes/],
    [{ capture: { queueCap: 0 } }, /capture\.queueCap/],
    [{ blob: { imageMaxEdgePx: 10 } }, /blob\.imageMaxEdgePx/],
    [{ blob: { maxStoreBytes: "big" } }, /blob\.maxStoreBytes/],
    [{ transcode: { ffmpegPath: "ffmpeg" } }, /transcode\.ffmpegPath must be an absolute path/],
    [{ transcode: { ffmpegPath: "/usr/../bin/ffmpeg" } }, /transcode\.ffmpegPath/],
    [{ describe: { maxPerHour: 0 } }, /describe\.maxPerHour/],
    [{ recall: { mode: "on", maxRerankDocs: 5 } }, /recall\.maxRerankDocs/],
    [{ recall: { rerankDocChars: 5000 } }, /recall\.rerankDocChars/],
    [{ recall: { relativeGate: 0 } }, /recall\.relativeGate/],
    [{ recall: { relativeGate: 1.5 } }, /recall\.relativeGate/],
    [{ recall: { minScore: { video: 0.1 } } }, /recall\.minScore unknown key video/],
    [{ recall: { minScore: { image: 2 } } }, /recall\.minScore\.image/],
    [{ recall: { armTimeoutMs: 1 } }, /recall\.armTimeoutMs/],
    [{ storage: { archiveRetentionDays: 0 } }, /storage\.archiveRetentionDays/],
    [{ storage: { archiveRetentionDays: null, snapshot: 1 } }, /storage\.snapshot/],
    [{ storage: { retentionDays: 0 } }, /storage\.retentionDays/],
    [{ reconcile: { enabled: 1 } }, /reconcile\.enabled/],
    [{ reconcile: { every: 1 } }, /reconcile unknown key every/],
  ];
  for (const [raw, pattern] of bad) assert.throws(() => norm(raw), pattern, JSON.stringify(raw));
  assert.throws(() => norm({ transcode: { ffmpegPath: "secret-token-value" } }), (error) => !/secret-token-value/.test(error.message));
});

test("archive retention: default 30, own value, never unlimited", () => {
  assert.equal(norm({ enabled: true, storage: { archiveRetentionDays: 90 } }).effective.archiveRetentionDays, 90);
  assert.equal(norm({ enabled: true, storage: { archiveRetentionDays: null } }).storage.archiveRetentionDays, 30, "null falls back to the default, there is no unlimited archive");
});

test("the schema declares exactly the keys the normaliser reads (and the reverse)", () => {
  const schema = JSON.parse(readFileSync(join(ROOT, "engine/config/engine-config.schema.json"), "utf8")).properties.mediaSpace;
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.readAt, "construction");
  assert.equal(schema["x-tier"], "advanced");
  const cfg = norm({});
  const keysOf = (node) => Object.keys(node.properties).sort();
  assert.deepEqual(keysOf(schema), ["blob", "capture", "describe", "enabled", "modalities", "recall", "reconcile", "storage", "transcode"]);
  for (const section of ["modalities", "capture", "blob", "transcode", "describe", "recall", "storage", "reconcile"]) {
    assert.deepEqual(keysOf(schema.properties[section]), Object.keys(cfg[section]).sort(), section);
  }
  assert.deepEqual(keysOf(schema.properties.capture.properties.chatKinds), ["direct", "group"]);
  assert.deepEqual(keysOf(schema.properties.recall.properties.minScore), ["audio", "image"]);
  // No schema default anywhere in the block: the config contract would materialise it into the effective config of every user.
  const defaults = [];
  const walk = (node, path) => {
    if (node && typeof node === "object") {
      if (Object.hasOwn(node, "default")) defaults.push(path);
      for (const [key, child] of Object.entries(node)) walk(child, `${path}.${key}`);
    }
  };
  walk(schema, "mediaSpace");
  assert.deepEqual(defaults, [], "defaults live in lib/media/config.js and in the descriptions");
  assert.match(schema.properties.recall.properties.maxRerankDocs.description, /Default: 4\./);
  assert.equal(schema.properties.recall.properties.maxRerankDocs.maximum, 4);
  assert.equal(schema.properties.storage.properties.archiveRetentionDays.description.includes("Default: 30."), true);
  const manifest = JSON.parse(readFileSync(join(ROOT, "openclaw.plugin.json"), "utf8"));
  assert.ok(manifest.configSchema.properties.mediaSpace, "the generated manifest carries the block");
  const check = spawnSync(process.execPath, ["scripts/gen-openclaw-config-schema.mjs", "--check"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});

test("off-parity: no existing runtime file imports lib/media/config.js statically", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { if (rel !== "lib/media") walk(rel); continue; }
      if (!/\.(js|mjs)$/.test(entry.name)) continue;
      if (rel === "engine/capture/media-intake.js") continue; // loaded only by import() behind the gate (B1-6)
      if (rel === "engine/jobs/media-embed.js") continue; // the media worker, loaded only by import() behind the gate (B1-7)
      const text = readFileSync(join(ROOT, rel), "utf8");
      if (/^\s*(import|export)\s[^;]*from\s+["'][^"']*\/media\/config\.js["']/m.test(text) || /^\s*import\s+["'][^"']*\/media\/config\.js["']/m.test(text)) offenders.push(rel);
    }
  };
  for (const dir of ["lib", "engine", "adapter"]) walk(dir);
  assert.deepEqual(offenders, [], "the media config is loaded with import() behind the mediaSpace gate only");
});

const SPY_HOOK = (logFile) => `import { appendFileSync } from "node:fs"; export async function resolve(specifier, context, next) { const out = await next(specifier, context); if (/\\/(lib\\/media\\/|engine\\/store\\/media-db\\.js|engine\\/capture\\/media-intake\\.js|engine\\/jobs\\/media-|lib\\/providers\\/embedding-media-inference\\.js|lib\\/local-inference\\/(litert-install|litert-output|media-probe)\\.js)/.test(out.url)) appendFileSync(${JSON.stringify(logFile)}, out.url + "\\n"); return out; }`;

/** Run spy-child.mjs with a resolve hook; returns the child's JSON result and the lib/media modules it resolved. */
function spyRun(cfg, { control = false } = {}) {
  const dir = makeTempDir("media-spy-");
  const logFile = join(dir, "resolved.log");
  const stateRoot = join(dir, "state");
  mkdirSync(stateRoot);
  const script = `
    import { register } from "node:module";
    register("data:text/javascript," + encodeURIComponent(${JSON.stringify(SPY_HOOK(logFile))}), import.meta.url);
    ${control ? `await import(${JSON.stringify(pathToFileURL(join(ROOT, "lib/media/config.js")).href)});` : ""}
    process.argv.splice(1, 0, "spy");
    await import(${JSON.stringify(pathToFileURL(join(ROOT, "tests/fixtures/media-config/spy-child.mjs")).href)});
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, ROOT, stateRoot, JSON.stringify(cfg)], { cwd: ROOT, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  return { result: JSON.parse(run.stdout), resolved: existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : [] };
}

test("off-parity (spec 3.4, 15.1): the real instance registration resolves the same state and loads nothing under lib/media for no block, an empty block and enabled false", () => {
  const states = [
    {},
    { mediaSpace: {} },
    { mediaSpace: { enabled: false } },
    { mediaSpace: { enabled: false, capture: { mode: "shadow" }, recall: { mode: "shadow" } } },
    { mediaSpace: { enabled: false }, localInference: { uses: { mediaEmbedding: "gpu" } } },
  ];
  const results = states.map(cfg => spyRun(cfg));
  for (const { resolved } of results) assert.deepEqual(resolved, [], "no module under lib/media is resolved without an enabled gate");
  const [none, ...others] = results.map(entry => entry.result);
  assert.equal(none.spawn, 0);
  assert.equal(none.owner, false);
  assert.deepEqual(none.files, []);
  for (const result of others.slice(0, 3)) assert.deepEqual(result, none, "the resolved state equals the no-block state");
  assert.deepEqual(none.projectionKeys, others[0].projectionKeys);
  const withUse = others[3];
  assert.equal(withUse.spawn, 0, "setting a purpose starts no process");
  assert.deepEqual(withUse.files, [], "setting a purpose creates no file");
  // Control: the spy does see the normaliser when something imports it.
  const control = spyRun({}, { control: true });
  assert.ok(control.resolved.some(url => /\/lib\/media\/config\.js$/.test(url)), "the spy sees lib/media/config.js");
});

test("off-parity of the effective config: the new keys add no default, so a user without them resolves the same config as before", () => {
  const bare = resolveEffectiveConfig({});
  assert.equal(Object.hasOwn(bare, "mediaSpace"), false, "no mediaSpace block is materialised");
  assert.deepEqual(Object.keys(bare.localInference.uses).sort(), ["decision", "embeddingTarget", "mediaEmbedding"]);
  assert.deepEqual(Object.keys(bare.localInference.local.slots).sort(), ["chat", "embedding"]);
  assert.equal(Object.hasOwn(bare.localInference.local, "litert"), false);
  const withEndpoint = resolveEffectiveConfig({ localInference: { endpoints: [{ id: "a", baseUrl: "https://gpu.tailnet.ts.net" }], embeddingProfiles: [{ id: "p", model: "m", dimensions: 4, artifactSha256: "a".repeat(64) }] } });
  assert.deepEqual(Object.keys(withEndpoint.localInference.endpoints[0]).sort(),
    ["acknowledgeDataEgress", "backend", "baseUrl", "enabled", "id", "maxConcurrent", "priority", "timeoutMs"]);
  assert.equal(Object.hasOwn(withEndpoint.localInference.embeddingProfiles[0], "media"), false);
  assert.deepEqual(resolveEffectiveConfig({ mediaSpace: {} }).mediaSpace, {});
  assert.deepEqual(resolveEffectiveConfig({ mediaSpace: { enabled: false } }).mediaSpace, { enabled: false });
  // The same effective config feeds the normalisers: nothing turns on by itself.
  assert.equal(normalizeMediaSpaceConfig(resolveEffectiveConfig({}).mediaSpace).effective.captureMode, "off");
});
