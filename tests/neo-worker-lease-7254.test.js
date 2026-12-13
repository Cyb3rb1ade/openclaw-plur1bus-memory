/**
 * tests/neo-worker-lease-7254.test.js — 7.25.4: the Neo worker leases are
 * counted process-wide and a lease holder heals a closed runtime.
 *
 * OpenClaw loads the plugin from separate module copies and retires an earlier
 * registration after a later one registered. A per-module lease count let the
 * retiring copy close the runtime the other copy still held; its Neo capture
 * then failed with "Neo worker runtime is closed" until the next restart.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

import { SHARED_NEO_WORKER_KEY } from "../lib/neo-worker-runtime.js";
import { resetProcessSingleton } from "../lib/process-singleton.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const MODULE_URL = pathToFileURL(join(process.cwd(), "lib", "neo-worker-runtime.js")).href;

/** Loads a separate module instance, like an OpenClaw plugin capture copy. */
async function loadCopy(name) {
  return import(`${MODULE_URL}?copy=${name}-${process.pid}`);
}

function recordingLogger() {
  const warnings = [];
  return { warnings, info() {}, debug() {}, error() {}, warn: (message) => warnings.push(String(message)) };
}

describe("Neo worker leases across module copies (7.25.4)", () => {
  beforeEach(() => resetProcessSingleton(SHARED_NEO_WORKER_KEY));
  afterEach(() => resetProcessSingleton(SHARED_NEO_WORKER_KEY));

  it("copy A releasing its last lease keeps the runtime open while copy B holds one", async () => {
    const copyA = await loadCopy("a1");
    const copyB = await loadCopy("b1");
    assert.notEqual(copyA.acquireSharedNeoWorkerRuntime, copyB.acquireSharedNeoWorkerRuntime, "separate module instances");
    const leaseA = copyA.acquireSharedNeoWorkerRuntime();
    const leaseB = copyB.acquireSharedNeoWorkerRuntime();
    assert.equal(leaseA.runtime, leaseB.runtime, "one process-wide runtime");
    await leaseA.release();
    assert.equal(leaseB.runtime.isClosed(), false, "B still holds a lease");
    await leaseB.release();
    assert.equal(leaseB.runtime.isClosed(), true, "the last lease in the process closes it");
  });

  it("gateway_stop of one registration (facade close) gives up only its own lease", async () => {
    const copyA = await loadCopy("a6");
    const copyB = await loadCopy("b6");
    const leaseA = copyA.acquireSharedNeoWorkerRuntime();
    const leaseB = copyB.acquireSharedNeoWorkerRuntime();
    const shared = leaseB.runtime;
    await leaseA.healingRuntime.close(); // retiring registration's gateway_stop
    assert.equal(shared.isClosed(), false, "B's runtime stays open");
    assert.equal(leaseB.healingRuntime.warmUp(), true);
    await leaseA.release(); // engine close afterwards: idempotent
    assert.equal(shared.isClosed(), false);
    await leaseB.healingRuntime.close(); // the last holder stops
    assert.equal(shared.isClosed(), true, "the last lease closes the shared runtime");
    assert.equal(leaseB.healingRuntime.warmUp(), false, "a released lease never heals during shutdown");
  });

  it("warm-up after a double registration is done", async () => {
    const copyA = await loadCopy("a2");
    const copyB = await loadCopy("b2");
    const leaseA = copyA.acquireSharedNeoWorkerRuntime();
    const leaseB = copyB.acquireSharedNeoWorkerRuntime();
    await leaseA.release(); // the retired first registration
    try {
      assert.equal(leaseB.healingRuntime.warmUp(), true);
    } finally {
      await leaseB.release();
    }
  });

  it("a closed runtime is replaced on the next capture and warned about once", async () => {
    const logger = recordingLogger();
    const { acquireSharedNeoWorkerRuntime } = await loadCopy("a3");
    const lease = acquireSharedNeoWorkerRuntime({ logger });
    const rootDir = makeTempDir("plur1bus-neo-lease-heal-");
    const first = lease.runtime;
    try {
      await first.close(); // what a foreign close does
      const run = (sessionId) => lease.healingRuntime.runNeoAgentEnd(
        { workspaceKey: "workspace-heal", sessionId, messages: [{ role: "user", content: "Always heal the Neo worker after a foreign close." }] },
        { agentId: "bernhardine" },
        { rootDir },
      );
      const result = await run("session-heal-1");
      assert.equal(result.capture.turns, 1);
      assert.notEqual(lease.current(), first, "a fresh runtime replaced the closed one");
      assert.equal(lease.current().isClosed(), false);
      await lease.current().close();
      await run("session-heal-2");
      assert.equal(logger.warnings.filter((w) => /Neo worker runtime was closed/.test(w)).length, 1, "one warning per lease");
      assert.equal(createNeoStore(rootDir, "workspace-heal").maintenance.readTurns(10).length, 2);
    } finally {
      await lease.release();
    }
    assert.equal(lease.current().isClosed(), true, "release closed the healed runtime");
  });

  it("a released lease never revives the runtime", async () => {
    const { acquireSharedNeoWorkerRuntime } = await loadCopy("a4");
    const lease = acquireSharedNeoWorkerRuntime();
    await lease.release();
    assert.equal(lease.healingRuntime.warmUp(), false);
    await assert.rejects(lease.healingRuntime.runNeoAgentEnd({ messages: [] }, {}, { rootDir: makeTempDir("plur1bus-neo-lease-rel-") }), /closed/);
  });

  it("a lease that healed moves its count to the new runtime", async () => {
    const { acquireSharedNeoWorkerRuntime } = await loadCopy("a5");
    const leaseA = acquireSharedNeoWorkerRuntime();
    const leaseB = acquireSharedNeoWorkerRuntime();
    await leaseA.runtime.close();
    assert.equal(leaseA.healingRuntime.warmUp(), true);
    assert.equal(leaseB.healingRuntime.warmUp(), true);
    assert.equal(leaseA.current(), leaseB.current(), "both leases follow the replacement");
    await leaseA.release();
    assert.equal(leaseB.current().isClosed(), false, "B keeps the healed runtime open");
    await leaseB.release();
    assert.equal(leaseB.current().isClosed(), true);
  });
});
