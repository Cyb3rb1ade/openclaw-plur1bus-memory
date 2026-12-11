/**
 * 7.27.0 package B1-10: CLI, Gateway methods and administrator operations of the media space.
 * Everything is injected: fake api, fake writer, fake gateway call, fake lifecycle. No process, no network, no ffmpeg run.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Command } from "commander";
import {
  MEDIA_ADMIN_METHOD, MEDIA_OPERATIONS, MEDIA_STATUS_METHOD, mediaEgressNotice, planMediaCommand, registerMediaApi, registerMediaCli, validateMediaRequest,
} from "../adapter/openclaw/register-media-api.js";
import { planInstanceCommand } from "../adapter/openclaw/register-instance-api.js";
import { validateInstanceRequest } from "../adapter/openclaw/register-local-inference.js";
import { withProfileMediaCanary } from "../lib/local-inference/settings.js";
import { createMediaAdmin } from "../lib/media/admin.js";
import { clearMediaJobs, enqueueMediaJob, listMediaJobs, mediaJobId, resetMediaJobAttempts, recordMediaJobAttempt } from "../lib/media/queue.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { readRuntimeSources } from "./helpers/runtime-sources.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function recordingApi() {
  const methods = new Map();
  return { methods, api: { registerGatewayMethod: (name, handler, options) => methods.set(name, { handler, options }) } };
}
async function call(methods, name, params) {
  let body;
  await methods.get(name).handler({ params, respond: (_ok, value) => { body = value; } });
  return body;
}
/** A writer that keeps the block in memory like the host file. */
function memoryWriter(initial) {
  const file = { block: initial };
  return { file, updateMediaSpace: async (update) => { file.block = update(file.block); return file.block; } };
}
const LIMITS = { maxFileBytes: 5_000_000, maxAudioSeconds: 300, maxImagePixels: 20_000_000, maxBlobBytes: 5_000_000, maxStoreBytes: 500_000_000 };

test("the status method is operator.read, the admin method operator.admin (a read-scope caller is refused by the host before the handler)", () => {
  const { api, methods } = recordingApi();
  assert.equal(registerMediaApi({ api, cfg: {} }), true);
  assert.deepEqual(methods.get(MEDIA_STATUS_METHOD).options, { scope: "operator.read" });
  assert.deepEqual(methods.get(MEDIA_ADMIN_METHOD).options, { scope: "operator.admin" });
  assert.equal(registerMediaApi({ api: {}, cfg: {} }), false);
});

test("without a mediaSpace block the status says so and the admin method rejects what is not strictly valid", async () => {
  const { api, methods } = recordingApi();
  registerMediaApi({ api, cfg: {} });
  assert.deepEqual(await call(methods, MEDIA_STATUS_METHOD, {}), { ok: true, configured: false, enabled: false });
  assert.deepEqual(await call(methods, MEDIA_STATUS_METHOD, { x: 1 }), { ok: false, code: "denied_value" });
  assert.deepEqual(await call(methods, MEDIA_STATUS_METHOD, { view: "nope" }), { ok: false, code: "denied_value" });
  for (const params of [undefined, null, [], {}, { operation: "x" }, { operation: "enable", mode: "off" }, { operation: "enable", extra: 1 },
    { operation: "enable", limits: { maxFileBytes: -1 } }, { operation: "enable", chatKind: "channel" }, { operation: "delete", id: "x" },
    { operation: "ffmpeg", action: "on", path: "relative/ffmpeg" }, { operation: "disable", modality: "image", chatKind: "group" }]) {
    assert.deepEqual(await call(methods, MEDIA_ADMIN_METHOD, params), { ok: false, code: "denied_value" }, JSON.stringify(params));
  }
  assert.ok(MEDIA_OPERATIONS.includes("reembed"));
  assert.doesNotThrow(() => validateMediaRequest({ operation: "enable", mode: "on", limits: LIMITS, evaluatedShadow: true }));
});

test("off-parity: loading the API file and asking the status of an unconfigured space resolve no media module", () => {
  const dir = makeTempDir("media-admin-spy-");
  const logFile = join(dir, "resolved.log");
  const hook = `import { appendFileSync } from "node:fs"; export async function resolve(s, c, next) { const out = await next(s, c); if (/\\/(lib\\/media\\/|engine\\/store\\/media-db\\.js)/.test(out.url)) appendFileSync(${JSON.stringify(logFile)}, out.url + "\\n"); return out; }`;
  const script = `
    import { register } from "node:module";
    register("data:text/javascript," + encodeURIComponent(${JSON.stringify(hook)}), import.meta.url);
    const { registerMediaApi, MEDIA_STATUS_METHOD } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "adapter/openclaw/register-media-api.js")).href)});
    const methods = new Map();
    registerMediaApi({ api: { registerGatewayMethod: (n, h) => methods.set(n, h) }, cfg: { mediaSpace: undefined } });
    let body; await methods.get(MEDIA_STATUS_METHOD)({ params: {}, respond: (_o, v) => { body = v; } });
    process.stdout.write(JSON.stringify(body));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { ok: true, configured: false, enabled: false });
  assert.equal(existsSync(logFile) ? readFileSync(logFile, "utf8").trim() : "", "");
});

test("source guard: the API file imports nothing of the media space statically", () => {
  const source = readRuntimeSources().adapter.mediaApi;
  assert.ok(source.includes("registerMediaApi"));
  assert.deepEqual(source.split("\n").filter((line) => /^\s*import\s[^;]*from\s+["'][^"']*(lib\/media\/|store\/media-db)/.test(line)), []);
});

test("enable starts in shadow mode, stamps nothing, and reports that a restart is needed", async () => {
  const writer = memoryWriter(undefined);
  const admin = createMediaAdmin({ liveConfig: () => undefined, writer, baseDbPath: makeTempDir("media-admin-"), shadowCounters: () => ({}) });
  const result = await admin.apply({ operation: "enable" });
  assert.equal(result.ok, true);
  assert.equal(result.mode, "shadow");
  assert.equal(result.restartRequired, true);
  assert.ok(result.notices.includes("evaluate_shadow_counters"));
  assert.equal(writer.file.block.enabled, true);
  assert.deepEqual(writer.file.block.modalities, { image: true, audio: true });
  assert.equal(writer.file.block.capture.mode, "shadow");
  assert.equal(writer.file.block.capture.sinceMs, undefined);
  assert.equal(admin.restartRequired(), true);
});

test("enable --mode on names the missing operating limits, demands the shadow evaluation and stamps sinceMs", async () => {
  const writer = memoryWriter({ enabled: true, modalities: { image: true }, capture: { mode: "shadow" } });
  let clock = 1_800_000_000_000;
  const admin = createMediaAdmin({ liveConfig: () => writer.file.block, writer, baseDbPath: makeTempDir("media-admin-"), shadowCounters: () => ({ main: { wouldQueue: 3 } }), now: () => clock });
  const missing = await admin.apply({ operation: "enable", mode: "on" });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "limits_required");
  assert.deepEqual(missing.missing.sort(), ["maxBlobBytes", "maxFileBytes", "maxImagePixels", "maxStoreBytes"]);
  assert.equal(writer.file.block.capture.mode, "shadow", "a refused request writes nothing");
  const unevaluated = await admin.apply({ operation: "enable", mode: "on", limits: LIMITS });
  assert.equal(unevaluated.code, "shadow_not_evaluated");
  assert.deepEqual(unevaluated.counters, { main: { wouldQueue: 3 } });
  const on = await admin.apply({ operation: "enable", mode: "on", limits: LIMITS, evaluatedShadow: true });
  assert.equal(on.ok, true);
  assert.equal(writer.file.block.capture.mode, "on");
  assert.equal(writer.file.block.capture.sinceMs, clock);
  clock += 1000;
  await admin.apply({ operation: "enable", mode: "on" });
  assert.equal(writer.file.block.capture.sinceMs, clock - 1000, "an already active mode keeps its start");
});

test("there is no per-agent key: enable and disable with an agent are refused and nothing is written", async () => {
  const writer = memoryWriter(undefined);
  const admin = createMediaAdmin({ liveConfig: () => undefined, writer, baseDbPath: makeTempDir("media-admin-") });
  assert.deepEqual(await admin.apply({ operation: "enable", agent: "main" }), { ok: false, code: "agent_scope_unsupported" });
  assert.deepEqual(await admin.apply({ operation: "disable", agent: "main" }), { ok: false, code: "agent_scope_unsupported" });
  assert.equal(writer.file.block, undefined);
});

test("disable never claims the running capture stopped; without a block it is a no-op without a write", async () => {
  const writer = memoryWriter(undefined);
  const none = createMediaAdmin({ liveConfig: () => undefined, writer, baseDbPath: makeTempDir("media-admin-") });
  assert.deepEqual(await none.apply({ operation: "disable" }), { ok: true, code: "already_off" });
  assert.equal(writer.file.block, undefined);
  const stored = memoryWriter({ enabled: true, modalities: { image: true, audio: true }, capture: { mode: "shadow" } });
  const admin = createMediaAdmin({ liveConfig: () => stored.file.block, writer: stored, baseDbPath: makeTempDir("media-admin-") });
  const result = await admin.apply({ operation: "disable", modality: "audio" });
  assert.equal(result.restartRequired, true);
  assert.equal(stored.file.block.modalities.audio, false);
  assert.equal(stored.file.block.enabled, true);
  await admin.apply({ operation: "disable" });
  assert.equal(stored.file.block.enabled, false);
});

test("describe on needs maxPerHour; ffmpeg on needs a found binary", async () => {
  const writer = memoryWriter({ enabled: true });
  const admin = createMediaAdmin({ liveConfig: () => writer.file.block, writer, baseDbPath: makeTempDir("media-admin-") });
  const refused = await admin.apply({ operation: "describe", on: true });
  assert.equal(refused.code, "limits_required");
  assert.equal(writer.file.block.describe?.enabled, undefined);
  assert.equal((await admin.apply({ operation: "describe", on: true, maxPerHour: 12 })).ok, true);
  assert.deepEqual(writer.file.block.describe, { maxPerHour: 12, enabled: true });
  const missing = await admin.apply({ operation: "ffmpeg", action: "on", path: "/nonexistent/ffmpeg-for-test" });
  assert.deepEqual(missing, { ok: false, code: "ffmpeg_unavailable" });
  assert.equal(writer.file.block.transcode, undefined);
});

test("a config the normaliser rejects is not written", async () => {
  const writer = memoryWriter({ enabled: true, blob: { imageMaxEdgePx: 5 } });
  const admin = createMediaAdmin({ liveConfig: () => undefined, writer, baseDbPath: makeTempDir("media-admin-") });
  const result = await admin.apply({ operation: "enable" });
  assert.equal(result.code, "denied_value");
  assert.deepEqual(writer.file.block, { enabled: true, blob: { imageMaxEdgePx: 5 } });
});

test("queue view shows counts and closed fields only; retry and clear work on the queue files", async () => {
  const base = makeTempDir("media-admin-queue-");
  const id = mediaJobId("main", "msg", 0);
  enqueueMediaJob(base, "main", { id, kind: "image", sessionKey: "agent:main:telegram:direct:SECRET", ref: { type: "path", path: "/secret/path.jpg" }, derivedText: "private text" });
  recordMediaJobAttempt(base, "main", id, { maxAttempts: 5, reason: "Some Free Text with /secret/path.jpg" });
  const admin = createMediaAdmin({ liveConfig: () => ({ enabled: true }), writer: null, baseDbPath: base });
  const view = await admin.queueView({});
  const dump = JSON.stringify(view);
  assert.equal(view.agents[0].total, 1);
  assert.equal(view.agents[0].jobs[0].attempts, 1);
  assert.equal(view.agents[0].jobs[0].lastFailure, "other");
  for (const secret of ["SECRET", "/secret/path.jpg", "private text", "sessionKey"]) assert.ok(!dump.includes(secret), secret);
  assert.equal(resetMediaJobAttempts(base, "main"), 1);
  assert.equal(listMediaJobs(base, "main")[0].attempts, undefined);
  assert.deepEqual(await admin.apply({ operation: "queue", action: "clear", agent: "main" }), { ok: true, code: "queue_cleared", affected: 1 });
  assert.equal(clearMediaJobs(base, "main"), 0);
});

test("delete goes through the lifecycle with the audit source, lists linked text and snapshots, and forgets text only with the flag", async () => {
  const calls = [];
  const lifecycle = { deleteMedia: async (params) => { calls.push(params); return { ok: true, results: [{ id: params.ids[0], state: "deleted" }], snapshots: [{ id: "snap1" }], linkedText: [{ id: "t1" }], backupPath: null }; } };
  const forgotten = [];
  const admin = createMediaAdmin({
    liveConfig: () => ({ enabled: true }), writer: null, baseDbPath: makeTempDir("media-admin-"), lifecycle: async () => lifecycle,
    workspaceDirOf: async () => "/workspace/test", archiveDir: () => "/archive/test", snapshots: () => ({ stateDir: "/state" }),
    findLinkedText: async () => ["t1"], forgetText: async ({ id }) => { forgotten.push(id); return { ok: true }; },
  });
  const plain = await admin.apply({ operation: "delete", agent: "main", id: "11111111-1111-4111-8111-111111111111", listSnapshots: true });
  assert.equal(plain.ok, true);
  assert.deepEqual(plain.linkedText, ["t1"]);
  assert.equal(calls[0].source, "media.delete");
  assert.equal(calls[0].ctx ?? null, null);
  assert.deepEqual(calls[0].snapshots, { stateDir: "/state" });
  assert.deepEqual(forgotten, []);
  const withText = await admin.apply({ operation: "delete", agent: "main", id: "11111111-1111-4111-8111-111111111111", withText: true });
  assert.deepEqual(forgotten, ["t1"]);
  assert.deepEqual(withText.forgottenText, [{ id: "t1", ok: true }]);
  assert.equal(calls[1].snapshots, null);
});

test("purge verifies incomplete deletes again before it purges and reports the numbers", async () => {
  const order = [];
  const lifecycle = {
    retryIncomplete: async () => { order.push("retry"); return { ok: true, checked: 2, completed: ["a", "b"], stillIncomplete: [] }; },
    purgeExpired: async () => { order.push("purge"); return { ok: true, selected: 0, results: [] }; },
  };
  const admin = createMediaAdmin({
    liveConfig: () => ({ enabled: true }), writer: null, baseDbPath: makeTempDir("media-admin-"), lifecycle: async () => lifecycle,
    workspaceDirOf: async () => "/workspace/test", archiveDir: () => "/archive/test",
  });
  const out = await admin.apply({ operation: "purge", agent: "main" });
  assert.deepEqual(order, ["retry", "purge"]);
  assert.deepEqual(out.results[0], { agentId: "main", ok: true, selected: 0, deleted: 0, verified: 2, stillIncomplete: 0 });
});

test("status counts only: worker counters, queue totals, instance media endpoints; no content", async () => {
  const admin = createMediaAdmin({
    liveConfig: () => ({ enabled: true, modalities: { image: true } }), writer: null, baseDbPath: makeTempDir("media-admin-"),
    worker: () => ({ status: () => ({ running: true, capture: "shadow", counters: { embedded: 2 }, agents: [{ agentId: "main", queued: 0 }] }) }),
    instance: () => ({ snapshot: () => ({ instance: { uses: { mediaEmbedding: "gpu" }, endpoints: [{ id: "gpu1", host: "gpu.example", backend: "litert-lm", state: "healthy", media: { embedding: { egress: { acknowledged: false } }, description: null } }], local: [] } }) }),
    shadowCounters: () => ({ main: { wouldQueue: 1 } }),
  });
  const status = await admin.status();
  assert.equal(status.enabled, true);
  assert.equal(status.restartRequired, false);
  assert.equal(status.worker.counters.embedded, 2);
  assert.deepEqual(status.shadow, { main: { wouldQueue: 1 } });
  assert.equal(status.instance.endpoints[0].id, "gpu1");
  assert.equal(status.instance.endpoints[0].backend, "litert-lm");
  assert.ok(status.config.limits.missing.includes("maxFileBytes"));
});

test("planMediaCommand: closed verbs, options of other verbs refused, instance-side verbs map to the new operations", () => {
  assert.deepEqual(planMediaCommand("status", undefined, { json: true }), { type: "status", json: true });
  assert.deepEqual(planMediaCommand("queue", "clear", {}), { type: "media", request: { operation: "queue", action: "clear" } });
  assert.deepEqual(planMediaCommand("ack", "gpu1", { kind: "embedding" }), { type: "instance", request: { operation: "acknowledge-media-egress", id: "gpu1", kind: "mediaEmbedding" } });
  assert.deepEqual(planMediaCommand("revoke", "gpu1", { kind: "description" }), { type: "instance", request: { operation: "revoke-media-egress", id: "gpu1", kind: "description" } });
  assert.deepEqual(planMediaCommand("endpoint", "gpu1", { kind: "embedding", embeddingProfile: "p1", modalities: "image,audio" }).request.value, { profile: "p1", modalities: ["image", "audio"] });
  assert.deepEqual(planMediaCommand("canary", "gpu1", { store: true, modality: "image" }).request, { operation: "store-media-canary", id: "gpu1", modality: "image" });
  assert.deepEqual(planMediaCommand("enable", undefined, { mode: "on", maxFileBytes: "100", shadowEvaluated: true }).request,
    { operation: "enable", mode: "on", limits: { maxFileBytes: 100 }, evaluatedShadow: true });
  for (const [verb, first, options] of [["nope"], ["status", undefined, { mode: "on" }], ["ack", "gpu1", {}], ["ack", "gpu1", { kind: "text" }], ["describe", "maybe", {}],
    ["delete", "id", {}], ["enable", "x", {}], ["enable", undefined, { maxFileBytes: "-1" }]].map(([v, f, o]) => [v, f, o ?? {}])) {
    assert.throws(() => planMediaCommand(verb, first, options), (error) => error.code === "denied_value", `${verb} ${first}`);
  }
});

test("instance install accepts the media and vision slots with their own options only", () => {
  const media = planInstanceCommand("install", undefined, undefined, { slot: "media", wheelDir: "/wheels", acceptDownload: true });
  assert.deepEqual(media.before, { operation: "set-litert", wheelDir: "/wheels" });
  assert.deepEqual(media.request, { operation: "install", slot: "media", allowWheelDownload: true });
  assert.deepEqual(planInstanceCommand("install", undefined, undefined, { slot: "vision", mmproj: "gemma4-e2b-mmproj-q8_0" }).request,
    { operation: "install", slot: "vision", mmproj: "gemma4-e2b-mmproj-q8_0" });
  assert.throws(() => planInstanceCommand("install", undefined, undefined, { slot: "chat", wheelDir: "/w" }), (e) => e.code === "denied_value");
  assert.throws(() => planInstanceCommand("install", undefined, undefined, { slot: "media", mmproj: "x" }), (e) => e.code === "denied_value");
});

test("the new instance operations validate their fields strictly", () => {
  for (const ok of [{ operation: "acknowledge-media-egress", id: "gpu1", kind: "mediaEmbedding" }, { operation: "set-endpoint-media", id: "g", kind: "description", value: null },
    { operation: "set-litert", wheelDir: "/w" }, { operation: "store-media-canary", id: "g", modality: "audio" }]) {
    assert.doesNotThrow(() => validateInstanceRequest(ok), JSON.stringify(ok));
  }
  for (const bad of [{ operation: "acknowledge-media-egress", id: "gpu1", kind: "text" }, { operation: "acknowledge-media-egress", id: "gpu1" },
    { operation: "set-endpoint-media", id: "g", kind: "description", value: [] }, { operation: "set-litert" }, { operation: "set-litert", python: 5 },
    { operation: "store-media-canary", id: "g", modality: "video" }, { operation: "revoke-media-egress", id: "g", kind: "mediaEmbedding", extra: 1 }]) {
    assert.throws(() => validateInstanceRequest(bad), (e) => e.code === "denied_value", JSON.stringify(bad));
  }
});

test("withProfileMediaCanary stores the vector of a modality in the administrator's profile only", () => {
  const profile = { id: "p1", model: "m", dimensions: 3, artifactSha256: "a".repeat(64), media: { modalities: ["image"] } };
  const done = withProfileMediaCanary({ embeddingProfiles: [profile] }, "p1", "image", [0.1, 0.2, 0.3]);
  assert.equal(done.ok, true);
  assert.deepEqual(done.next.embeddingProfiles[0].media.canary.image.vector, [0.1, 0.2, 0.3]);
  assert.equal(withProfileMediaCanary({ embeddingProfiles: [profile] }, "builtin", "image", [1]).reason, "profile_unknown");
  assert.equal(withProfileMediaCanary({ embeddingProfiles: [profile] }, "p1", "audio", [1, 2, 3]).reason, "denied_value");
  assert.equal(withProfileMediaCanary({ embeddingProfiles: [profile] }, "p1", "image", [1]).reason, "denied_value", "wrong length");
});

test("the CLI asks for missing limits at a terminal and sends the answers; it also prints the egress notice after an acknowledgement", async () => {
  const sent = [];
  const written = [];
  const gateway = async (method, _opts, params) => {
    sent.push({ method, params });
    if (method === MEDIA_ADMIN_METHOD && params.operation === "enable" && !params.limits?.maxFileBytes) return { ok: false, code: "limits_required", missing: ["maxFileBytes", "bogus"] };
    if (method === MEDIA_ADMIN_METHOD) return { ok: true, code: "enabled" };
    if (params.operation === "acknowledge-media-egress") return { ok: true, code: "acknowledge_media_egress", host: "gpu.example" };
    return { configured: true, instance: { local: [] } };
  };
  const root = new Command();
  root.exitOverride();
  const asked = [];
  registerMediaCli(root, { callGateway: gateway, write: (line) => written.push(line), setExitCode: () => {}, interactive: true, ask: async (q) => { asked.push(q); return "1234"; } });
  await root.parseAsync(["node", "x", "media", "enable", "--mode", "on", "--shadow-evaluated"]);
  assert.deepEqual(asked, ["maxFileBytes: "]);
  assert.equal(sent.at(-1).params.limits.maxFileBytes, 1234);
  await root.parseAsync(["node", "x", "media", "ack", "gpu1", "--kind", "embedding"]);
  assert.match(written.at(-1), /Klartext an gpu\.example/);
  assert.match(written.at(-1), /Anfragetexte/);
  assert.match(mediaEgressNotice({ kind: "mediaEmbedding", host: "h", litert: true }), /keine Authentifizierung/);
});

test("the CLI egress notice names LiteRT only for an embedding endpoint with the litert-lm backend, not for a local slot or another backend", async () => {
  const notice = async (kind, backend, withSlot) => {
    const written = [];
    const gateway = async (_method, _opts, params) => {
      if (params.operation === "acknowledge-media-egress") return { ok: true, code: "acknowledge_media_egress", host: "gpu.example" };
      return { instance: { endpoints: [{ id: "gpu1", backend }], local: withSlot ? [{ slot: "media" }] : [] } };
    };
    const root = new Command();
    root.exitOverride();
    registerMediaCli(root, { callGateway: gateway, write: (line) => written.push(line), setExitCode: () => {} });
    await root.parseAsync(["node", "x", "media", "ack", "gpu1", "--kind", kind]);
    return written.at(-1);
  };
  assert.match(await notice("embedding", "litert-lm", false), /keine Authentifizierung/, "external litert endpoint without a local slot");
  assert.doesNotMatch(await notice("embedding", "llama.cpp", true), /keine Authentifizierung/, "a local slot does not matter");
  assert.doesNotMatch(await notice("description", "litert-lm", false), /keine Authentifizierung/, "description endpoint");
});

test("status lists the backend of a media endpoint", async () => {
  const admin = createMediaAdmin({
    liveConfig: () => ({ enabled: true }), writer: null, baseDbPath: makeTempDir("media-admin-"),
    instance: () => ({ snapshot: () => ({ instance: { uses: {}, endpoints: [{ id: "g", host: "h", backend: "litert-lm", state: "healthy", media: { embedding: null, description: null } }], local: [] } }) }),
  });
  assert.equal((await admin.status()).instance.endpoints[0].backend, "litert-lm");
});

test("B1-13: status shows the queue refusals as numbers and sets restartRequired when the register moved past the built epoch", async () => {
  const writer = memoryWriter({ enabled: true, modalities: { image: true, audio: true }, capture: { mode: "shadow" } });
  let moved = false;
  const base = makeTempDir("media-admin-");
  const admin = createMediaAdmin({ liveConfig: () => writer.file.block, writer, baseDbPath: base, restartRequired: undefined, worker: () => null, instance: () => null, shadowCounters: () => ({}) });
  const plain = await admin.status();
  assert.equal(plain.restartRequired, false);
  assert.equal(plain.queueCap, 200);
  assert.deepEqual(plain.queueFull, {});
  const withRegister = createMediaAdmin({ liveConfig: () => writer.file.block, writer, baseDbPath: base, restartRequired: async () => moved, shadowCounters: () => ({}) });
  assert.equal((await withRegister.status()).restartRequired, false);
  moved = true;
  assert.equal((await withRegister.status()).restartRequired, true);
});

test("B1-13 T-S23: the status shows the number of media the queue refused at the cap, per agent", async () => {
  const writer = memoryWriter({ enabled: true, modalities: { image: true, audio: true }, capture: { mode: "shadow" } });
  const base = makeTempDir("media-admin-full-");
  const job = (n) => ({ id: mediaJobId("main", `m${n}`, 0) });
  assert.equal(enqueueMediaJob(base, "main", job(1), { cap: 1 }).status, "queued");
  for (const n of [2, 3]) assert.equal(enqueueMediaJob(base, "main", job(n), { cap: 1 }).status, "full");
  const admin = createMediaAdmin({ liveConfig: () => writer.file.block, writer, baseDbPath: base, restartRequired: undefined, worker: () => null, instance: () => null, shadowCounters: () => ({}) });
  const status = await admin.status();
  assert.deepEqual(status.queueFull, { main: 2 });
  assert.deepEqual(status.queued, { main: 1 });
});
