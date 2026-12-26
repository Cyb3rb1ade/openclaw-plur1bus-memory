/**
 * Connection of the media re-embedding to the production path (B1-9): `lib/media/reembed-runtime.js` behind `media reembed`.
 * End to end with a fake media provider, the real Lance backend, copy driver and state store, and temp directories only.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { MEDIA_VECTOR_DIM } from "../engine/store/media-db.js";
import { registerMediaApi, planMediaCommand, validateMediaRequest } from "../adapter/openclaw/register-media-api.js";
import { createMediaAdmin } from "../lib/media/admin.js";
import { createMediaSpace } from "../lib/media/space.js";
import { createMediaReembedRuntime, createExclusionStore } from "../lib/media/reembed-runtime.js";
import { mediaIdentityFromFingerprint } from "../lib/media/reembed.js";
import { fingerprintForProfile, normalizeProfile } from "../lib/local-inference/profiles.js";
import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "bernd";
const sha = (n) => n.toString(16).padStart(64, "0");
const JPEG = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${n}`)]);
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WAVEfmt "), Buffer.from("wav-body-bytes")]);
const vec = (seed) => Array.from({ length: MEDIA_VECTOR_DIM }, (_, i) => Math.sin(seed * 3.1 + i * 0.21) / 5);
const profile = (id, sha256) => normalizeProfile({
  id, model: `gemma-${id}`, backend: "llama-server", dimensions: MEDIA_VECTOR_DIM, artifactSha256: sha256.repeat(64), media: { modalities: ["image", "audio"] },
});
const OLD = profile("media-old", "a");
const NEW = profile("media-new", "b");
const LIMITS = { retryDelayMs: 0, batchRetries: 1, outageWaitMs: 40, outageMaxDelayMs: 5, minDelayMs: 0, localDutyCycle: 1, remoteDutyCycle: 1 };

describe("media reembed runtime (connection of B1-9)", () => {
  const spaces = [];
  const runtimes = [];
  after(async () => {
    for (const runtime of runtimes) await runtime.shutdown().catch(() => {});
    for (const space of spaces) await space.shutdown().catch(() => {});
  });

  async function build({ answer = () => ({ ok: true }), pause = true } = {}) {
    const root = makeTempDir("media-reembed-runtime-");
    const base = join(root, "base");
    mkdirSync(base, { recursive: true });
    const space = createMediaSpace({
      config: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 10_000_000 } },
      baseDbPath: base,
      resolveIdentity: () => mediaIdentityFromFingerprint(fingerprintForProfile(OLD)),
    });
    spaces.push(space);
    const put = (n, bytes, ext, extra = {}) => space.writeMedium(AGENT, {
      blob: { bytes, ext },
      row: {
        sourceMessageId: `msg-${n}`, index: 0, mediaSha256: sha(n), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm",
        vector: vec(n), mime: "image/jpeg", fingerprintId: "old-fingerprint", ...extra,
      },
    });
    const written = {
      ok1: await put(1, JPEG(1), "jpg"),
      bad: await put(2, JPEG(2), "jpg"),
      wav: await put(3, WAV, "wav", { modality: "audio", mime: "audio/wav" }),
      gone: await put(4, JPEG(4), "jpg"),
      big: await space.writeMedium(AGENT, {
        row: { sourceMessageId: "msg-5", index: 0, mediaSha256: sha(5), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm", vector: vec(5), mime: "image/jpeg", blobState: "too_large", fingerprintId: "old-fingerprint" },
      }),
    };
    space.blobsFor(AGENT).remove(written.gone.blobPath);
    const calls = [];
    const events = [];
    const provider = {
      async embedMedia(input) {
        calls.push(input);
        const verdict = answer(input);
        return verdict.ok ? { ok: true, vector: vec(100 + calls.length) } : verdict;
      },
      async probeMedia({ modality }) { return answer({ modality, bytes: Buffer.from("probe sample") }); },
      async embedText() { return { ok: true, vector: vec(999) }; },
      async shutdown() {},
    };
    const gate = createMemoryMaintenanceGate();
    const realEnter = gate.enter.bind(gate);
    const realExit = gate.exit.bind(gate);
    const watched = { enter: async (input) => { events.push("gate-enter"); return realEnter(input); }, exit: async (input) => { events.push("gate-exit"); return realExit(input); } };
    const create = (extra = {}) => {
      const runtime = createMediaReembedRuntime({
        baseDbPath: base, getSpace: async () => space, maintenanceGate: watched,
        pauseWorker: pause ? async (agentId, fn) => { events.push(`pause:${agentId}`); try { return await fn(); } finally { events.push(`resume:${agentId}`); } } : null,
        currentProfile: () => OLD, profiles: () => [OLD, NEW], createProvider: () => provider, driverLimits: LIMITS, ...extra,
      });
      runtimes.push(runtime);
      return runtime;
    };
    return { root, base, space, written, calls, events, provider, create, runtime: create() };
  }

  async function runToEnd(env) {
    const planned = await env.runtime.plan({ profile: "media-new" });
    assert.equal(planned.ok, true);
    const started = await env.runtime.run({ id: planned.id, token: planned.token });
    assert.equal(started.code, "reembed_started");
    await env.runtime.whenIdle();
    return { planned, status: await env.runtime.status({ id: planned.id }) };
  }

  it("the report reads only: counts what moves and what stays behind, calls no provider and writes no migration", async () => {
    const env = await build();
    const out = await env.runtime.report();
    assert.equal(out.code, "reembed_report");
    assert.equal(out.report.rows.total, 5);
    assert.equal(out.report.rows.migratable, 3);
    assert.equal(out.report.rows.blob_missing, 1);
    assert.equal(out.report.rows.too_large, 1);
    assert.deepEqual(out.estimate.files, { image: 2, audio: 1 });
    assert.equal(env.calls.length, 0);
    assert.deepEqual((await env.runtime.status()).migration, null, "no record was written");
  });

  it("copies the movable media from their blob copies, leaves the rest in the old space and reports the rows that stay behind", async () => {
    const env = await build();
    const { planned, status } = await runToEnd(env);
    assert.equal(status.migration.state, "ready_to_switch", JSON.stringify(status.migration.error));
    assert.equal(status.migration.plan.rows.migratable, 3);
    assert.equal(status.migration.embedFailed.count, 0);
    assert.equal(env.calls.length, 3);
    assert.ok(env.calls.every((call) => call.cls === "background"));
    assert.equal(status.migration.note, undefined, "the old note about a missing switch is gone (B1-13)");
    // The old space is untouched: five rows with their old vectors, and the blob copies are still there.
    for (const entry of Object.values(env.written)) {
      const row = await env.space.store.withReadDb(AGENT, (db) => db.getById(entry.id), null);
      assert.ok(row, "row stays in the old space");
      assert.equal(row.fingerprintId, "old-fingerprint");
    }
    assert.ok(existsSync(join(env.space.blobsFor(AGENT).agentRoot, env.written.ok1.blobPath)));
    assert.ok(planned.id.startsWith("media-"));
  });

  it("a medium that fails for good (HTTP 4xx, refused format) stays behind and does not abort the migration", async () => {
    for (const code of ["http-400", "unsupported-format"]) {
      const env = await build({ answer: (input) => (Buffer.from(input.bytes).includes("jpeg-2") ? { ok: false, code } : { ok: true }) });
      const { status } = await runToEnd(env);
      assert.equal(status.migration.state, "ready_to_switch", `${code}: ${JSON.stringify(status.migration.error)}`);
      assert.equal(status.migration.embedFailed.count, 1);
      assert.deepEqual(status.migration.embedFailed.ids, [`${AGENT}:${env.written.bad.id}`]);
      assert.equal(status.migration.embedFailed.reasons[`${AGENT}:${env.written.bad.id}`], code);
      assert.equal(status.migration.validation.rows, 2, "validation counts the rows that moved");
      const row = await env.space.store.withReadDb(AGENT, (db) => db.getById(env.written.bad.id), null);
      assert.ok(row, "the row is still in the old space");
    }
  });

  it("N57-C-2: a medium the endpoint never answers stays behind after three tries and the migration goes on", async () => {
    for (const code of ["http-500", "http-504", "timeout", "transport"]) {
      const env = await build({ answer: (input) => (Buffer.from(input.bytes).includes("jpeg-2") ? { ok: false, code } : { ok: true }) });
      const { status } = await runToEnd(env);
      assert.equal(status.migration.state, "ready_to_switch", `${code}: ${JSON.stringify(status.migration.error)}`);
      assert.equal(env.calls.filter((call) => Buffer.from(call.bytes).includes("jpeg-2")).length, 3, code);
      assert.deepEqual(status.migration.embedFailed.ids, [`${AGENT}:${env.written.bad.id}`]);
    }
  });

  it("N57-C-2: an endpoint that is down excludes no row, whatever code it answers with", async () => {
    let down;
    // N63-C-2: an outage stops the run so that it can continue; an address without the service ends it.
    for (const code of ["http-500", "http-404", "dns", "http-402", "http-503"]) {
      down = await build({ answer: () => ({ ok: false, code }) });
      const outcome = await runToEnd(down);
      const { state, error } = outcome.status.migration;
      assert.deepEqual([state, error.code], {
        "http-404": ["failed", "provider_error"], "http-402": ["running", "provider_quota_exhausted"],
      }[code] ?? ["running", "provider_unavailable"], "the run stops cleanly instead of dropping rows");
      assert.equal(outcome.status.migration.embedFailed.count, 0, `${code} excludes no row`);
    }
    assert.deepEqual(down.events.filter((event) => event.startsWith("pause")), [`pause:${AGENT}`]);
    assert.ok(down.events.includes(`resume:${AGENT}`), "the worker is released after a stopped run");
  });

  it("a rate limit or a request timeout is the endpoint's state: the run stops without excluding a row", async () => {
    for (const code of ["http-429", "http-408", "invalid-response"]) {
      const env = await build({ answer: () => ({ ok: false, code }) });
      const { status } = await runToEnd(env);
      assert.equal(status.migration.state, code === "invalid-response" ? "failed" : "running", code);
      assert.equal(status.migration.embedFailed.count, 0, `${code} excludes no row`);
    }
  });

  it("the report without a migration ignores the exclusions of the one bound last", async () => {
    const env = await build({ answer: (input) => (Buffer.from(input.bytes).includes("jpeg-2") ? { ok: false, code: "http-400" } : { ok: true }) });
    const first = await runToEnd(env);
    assert.equal(first.status.migration.embedFailed.count, 1);
    const report = await env.runtime.report();
    assert.equal(report.report.rows.embed_failed, 0, "no migration is meant: nothing is excluded");
  });

  it("a temporary outage is waited out and the migration finishes", async () => {
    let failures = 2;
    const env = await build({ answer: () => (failures-- > 0 ? { ok: false, code: "no-candidate" } : { ok: true }) });
    const { status } = await runToEnd(env);
    assert.equal(status.migration.state, "ready_to_switch", JSON.stringify(status.migration.error));
    assert.equal(status.migration.embedFailed.count, 0);
  });

  it("the worker is paused for the whole run and the maintenance gate is held for the freeze only", async () => {
    const env = await build();
    await runToEnd(env);
    assert.deepEqual(env.events.filter((event) => !event.startsWith("gate")), [`pause:${AGENT}`, `resume:${AGENT}`]);
    assert.ok(env.events.indexOf("gate-enter") > env.events.indexOf(`pause:${AGENT}`));
    assert.ok(env.events.lastIndexOf("gate-exit") < env.events.indexOf(`resume:${AGENT}`));
    assert.equal(env.events.filter((event) => event === "gate-enter").length, env.events.filter((event) => event === "gate-exit").length);
  });

  it("the list of rows that stay behind survives a restart: a fresh runtime reads it and its source filter leaves them out", async () => {
    const env = await build({ answer: (input) => (Buffer.from(input.bytes).includes("jpeg-2") ? { ok: false, code: "http-400" } : { ok: true }) });
    const { planned } = await runToEnd(env);
    const file = join(env.base, "_media-reembedding", "media-space", "exclusions", `${planned.id}.json`);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).rows.length, 1);
    if (process.platform !== "win32") assert.equal((await import("node:fs")).statSync(file).mode & 0o077, 0, "private file");
    const fresh = env.create();
    const status = await fresh.status({ id: planned.id });
    assert.equal(status.migration.embedFailed.count, 1);
    const store = createExclusionStore(join(env.base, "_media-reembedding", "media-space"));
    assert.equal(store.load(planned.id)[0].reason, "http-400");
    assert.deepEqual(store.load("media-unknown"), []);
    assert.throws(() => store.load("../escape"));
  });

  it("only one run at a time, and a wrong token or an unknown id is refused without sending anything", async () => {
    const env = await build();
    const planned = await env.runtime.plan({ profile: "media-new" });
    await assert.rejects(env.runtime.run({ id: planned.id, token: "wrong" }), (error) => error.rejection?.code === "invalid_token");
    await assert.rejects(env.runtime.run({ id: "media-nothere", token: planned.token }), (error) => error.rejection?.code === "migration_not_found");
    assert.equal(env.calls.length, 0);
    await assert.rejects(env.runtime.plan({ profile: "unknown" }), (error) => error.rejection?.code === "profile_unknown");
    await assert.rejects(env.runtime.plan({ profile: "media-old" }), (error) => error.rejection?.code === "same_space");
  });

  it("N62-C-3: a second call while the first one still opens the session shares it, so pause and status reach the running copy", async () => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const env = await build();
    const embed = env.provider.embedMedia;
    env.provider.embedMedia = async (input) => { await held; return embed(input); };
    const planned = await env.runtime.plan({ profile: "media-new" });
    // A new process (gateway restart): no session yet, and a status call arrives while the start builds one (`lifecycle` is asked once per session).
    let sessions = 0;
    let other = null;
    let runStarted;
    const afterStart = new Promise((resolve) => { runStarted = resolve; });
    const fresh = env.create({
      lifecycle: async () => {
        sessions += 1;
        if (sessions === 1) other = fresh.status({ id: planned.id });
        else await afterStart;
        return null;
      },
    });
    const request = { id: planned.id, token: planned.token };
    assert.equal((await fresh.run(request)).code, "reembed_started");
    runStarted();
    await other;
    assert.equal(sessions, 1, "one session for both calls");
    assert.equal((await fresh.status({ id: planned.id })).migration.active, true, "status reads the driver that runs the copy");
    const paused = fresh.pause({ id: planned.id });
    release();
    assert.equal((await paused).state, "running");
    await fresh.whenIdle();
    assert.equal((await fresh.status({ id: planned.id })).migration.error, null);
    await fresh.run(request);
    await fresh.whenIdle();
    assert.equal((await fresh.status({ id: planned.id })).migration.state, "ready_to_switch");
  });

  it("N62-C-3: of two starts at the same moment one runs and stays the running job", async () => {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const env = await build();
    const embed = env.provider.embedMedia;
    env.provider.embedMedia = async (input) => { await held; return embed(input); };
    const planned = await env.runtime.plan({ profile: "media-new" });
    const request = { id: planned.id, token: planned.token };
    const [first, second] = await Promise.allSettled([env.runtime.run(request), env.runtime.run(request)]);
    assert.equal(first.status, "fulfilled");
    assert.equal(second.reason?.rejection?.code, "reembed_running");
    assert.equal(env.runtime.runningId(), planned.id, "the refused start does not clear the running job");
    release();
    await env.runtime.whenIdle();
    assert.equal((await env.runtime.status({ id: planned.id })).migration.state, "ready_to_switch");
  });

  it("without a media profile the runtime refuses (nothing to take the source from)", async () => {
    const env = await build();
    const runtime = createMediaReembedRuntime({
      baseDbPath: env.base, getSpace: async () => env.space, maintenanceGate: createMemoryMaintenanceGate(), currentProfile: () => null,
      profiles: () => [NEW], createProvider: () => env.provider,
    });
    runtimes.push(runtime);
    await assert.rejects(runtime.report(), (error) => error.rejection?.code === "no_media_profile");
  });
});

describe("media reembed admin surface", () => {
  it("the admin operation answers runtime_unavailable without a runtime and dispatches by action with one", async () => {
    const calls = [];
    const runtime = new Proxy({}, { get: (_t, name) => name === "then" ? undefined : async (arg) => { calls.push([name, arg]); return { ok: true, code: `reembed_${String(name)}` }; } });
    const bare = createMediaAdmin({ liveConfig: () => ({}), writer: null, baseDbPath: "/nonexistent" });
    assert.deepEqual(await bare.apply({ operation: "reembed" }), { ok: false, code: "runtime_unavailable" });
    const none = createMediaAdmin({ liveConfig: () => ({}), writer: null, baseDbPath: "/nonexistent", reembed: async () => null });
    assert.deepEqual(await none.apply({ operation: "reembed", action: "run", id: "m1", token: "t" }), { ok: false, code: "runtime_unavailable" });
    const admin = createMediaAdmin({ liveConfig: () => ({}), writer: null, baseDbPath: "/nonexistent", reembed: async () => runtime });
    await admin.apply({ operation: "reembed" });
    await admin.apply({ operation: "reembed", action: "plan", profile: "p" });
    await admin.apply({ operation: "reembed", action: "run", id: "m1", token: "t" });
    await admin.apply({ operation: "reembed", action: "status" });
    assert.deepEqual(calls.map(([name]) => name), ["report", "plan", "run", "status"]);
    assert.deepEqual(calls[2][1], { id: "m1", token: "t" });
  });

  it("the request validator and the command planner are strict per action", () => {
    for (const ok of [{ operation: "reembed" }, { operation: "reembed", action: "report" }, { operation: "reembed", action: "plan", profile: "media-new" },
      { operation: "reembed", action: "run", id: "media-1", token: "abc" }, { operation: "reembed", action: "pause", id: "media-1" }, { operation: "reembed", action: "status" },
      { operation: "reembed", action: "status", id: "media-1" }]) validateMediaRequest(ok);
    for (const bad of [{ operation: "reembed", action: "plan" }, { operation: "reembed", action: "run", id: "media-1" }, { operation: "reembed", action: "run", token: "t" },
      { operation: "reembed", action: "report", profile: "p" }, { operation: "reembed", action: "switch" }, { operation: "reembed", action: "run", id: "../x", token: "t" },
      { operation: "reembed", extra: 1 }, { operation: "reembed", action: "pause" }]) {
      assert.throws(() => validateMediaRequest(bad), (error) => error.code === "denied_value", JSON.stringify(bad));
    }
    assert.deepEqual(planMediaCommand("reembed", undefined, {}), { type: "media", request: { operation: "reembed" } });
    assert.deepEqual(planMediaCommand("reembed", "plan", { targetProfile: "media-new" }).request, { operation: "reembed", action: "plan", profile: "media-new" });
    assert.deepEqual(planMediaCommand("reembed", "run", { id: "media-1", token: "t" }).request, { operation: "reembed", action: "run", id: "media-1", token: "t" });
    for (const bad of [["reembed", "switch", {}], ["reembed", "plan", {}], ["reembed", undefined, { agent: "x" }], ["status", undefined, { token: "t" }], ["purge", undefined, { id: "x" }]]) {
      assert.throws(() => planMediaCommand(...bad), (error) => error.code === "denied_value", JSON.stringify(bad));
    }
  });

  it("the gateway method needs operator.admin and a read-scope method never reaches the runtime", async () => {
    const registered = new Map();
    const api = { registerGatewayMethod: (name, handler, options) => registered.set(name, { handler, options }) };
    let loaded = 0;
    registerMediaApi({ api, cfg: { mediaSpace: { enabled: true } }, deps: { baseDbPath: "/nonexistent", reembed: async () => { loaded += 1; return null; } } });
    assert.equal(registered.get("plur1bus.media.admin").options.scope, "operator.admin");
    assert.equal(registered.get("plur1bus.media.status").options.scope, "operator.read");
    let answer;
    await registered.get("plur1bus.media.status").handler({ params: { view: "status" }, respond: (_ok, payload) => { answer = payload; } });
    assert.equal(loaded, 0, "the status method never touches the re-embedding");
    await registered.get("plur1bus.media.admin").handler({ params: { operation: "reembed", action: "report" }, respond: (_ok, payload) => { answer = payload; } });
    assert.deepEqual(answer, { ok: false, code: "runtime_unavailable" });
    assert.equal(loaded, 1);
    await registered.get("plur1bus.media.admin").handler({ params: { operation: "reembed", action: "run" }, respond: (_ok, payload) => { answer = payload; } });
    assert.deepEqual(answer, { ok: false, code: "denied_value" });
  });

  it("off-parity: the runtime is imported only dynamically and only behind mediaSpace.enabled", () => {
    const root = new URL("..", import.meta.url);
    const commands = readFileSync(new URL("adapter/openclaw/register-commands.js", root), "utf8");
    assert.doesNotMatch(commands, /^import[^\n]*reembed-runtime/m);
    assert.match(commands, /cfg\.mediaSpace\?\.enabled !== true \|\| !mediaSpaceHandle\) return Promise\.resolve\(null\)/);
    for (const file of ["adapter/openclaw/register-media-api.js", "lib/media/admin.js", "engine/create-engine.js"]) {
      assert.doesNotMatch(readFileSync(new URL(file, root), "utf8"), /^import[^\n]*(reembed-runtime|media\/reembed\.js)/m, file);
    }
  });
});
