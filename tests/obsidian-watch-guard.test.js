import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atomicJsonUpdate } from "../lib/atomic-json.js";
import { normalizeWorkspaceTarget } from "../lib/memory-request-context.js";
import { createObsidianBridgeService, syncWorkspace } from "../lib/obsidian-bridge.js";
import { realPath } from "../lib/store-location.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";

function makeService(overrides = {}) {
  const calls = [];
  const service = createObsidianBridgeService(
    {
      enabled: true,
      watch: true,
      intervalMs: 10,
      workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: "/tmp" }],
      ...overrides.config,
    },
    {
      syncWorkspace: async (workspace, opts) => {
        calls.push({ workspace, opts });
        if (overrides.onSync) await overrides.onSync(workspace, opts);
        return { actions: [] };
      },
      logger: { info() {}, warn() {} },
      mutationPolicyForWorkspace(workspace) {
        return confirmedObsidianPolicy({
          baseDbPath: workspace.path,
          agentId: workspace.agentId,
          workspaceIdentity: `workspace:v1:${workspace.workspaceId}`,
          command: ["dashboards", "build"],
        });
      },
      ...overrides.options,
    },
  );
  return { service, calls };
}

function captureIntervals(t) {
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const intervals = [];
  globalThis.setInterval = (callback, delay) => {
    const handle = { callback, delay, cleared: false };
    intervals.push(handle);
    return handle;
  };
  globalThis.clearInterval = (handle) => {
    if (handle) handle.cleared = true;
  };
  t.after(() => {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
  });
  return intervals;
}

async function settlesWithin(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("a later stop intent wins over a start waiting on an already-settled stop", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-lifecycle-last-stop-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  for (const watch of [true, false]) {
    let syncCalls = 0;
    const { service } = makeService({
      config: {
        watch,
        workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }],
      },
      options: { loadLanceDbRecords: async () => [] },
      onSync: async () => { syncCalls += 1; },
    });
    await service.stop();
    const startPromise = service.start();
    const laterStopPromise = service.stop();
    await Promise.all([startPromise, laterStopPromise]);

    assert.equal(syncCalls, 0, `watch=${watch}: the superseded start must not run`);
  }
  assert.equal(
    intervals.filter((handle) => !handle.cleared).length,
    0,
    "the later stop must not leave live watch timers",
  );
});

test("duplicate watch-disabled starts join the same in-flight initialization", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "obs-lifecycle-joined-start-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseSync;
  let markSyncStarted;
  let syncCalls = 0;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const syncReleased = new Promise((resolve) => { releaseSync = resolve; });
  const { service } = makeService({
    config: {
      watch: false,
      workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }],
    },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      syncCalls += 1;
      markSyncStarted();
      await syncReleased;
    },
  });

  const firstStart = service.start();
  await syncStarted;
  const duplicateStart = service.start();
  const duplicateSettledBeforeRelease = await settlesWithin(duplicateStart, 100);
  releaseSync();
  await Promise.all([firstStart, duplicateStart]);
  await service.stop();

  assert.equal(duplicateSettledBeforeRelease, false, "duplicate start must await initialization completion");
  assert.equal(syncCalls, 1);
});

test("stop waits for an active host-managed watcher sync", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-stop-active-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseSync;
  let markSyncStarted;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const syncReleased = new Promise((resolve) => { releaseSync = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      markSyncStarted();
      await syncReleased;
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const watcher = intervals.find((handle) => handle.delay === 1_000);
  assert.ok(watcher, "watch mode must own a sync interval");
  watcher.callback();
  await syncStarted;

  let stopped = false;
  const stopPromise = service.stop().then(() => { stopped = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false, "host stop must not publish completion while its watcher sync is active");

  releaseSync();
  await stopPromise;
  assert.equal(stopped, true);
});

test("stop suppresses a coalesced watcher follow-up after running becomes false", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-stop-pending-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseSync;
  let markSyncStarted;
  let syncCalls = 0;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const syncReleased = new Promise((resolve) => { releaseSync = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      syncCalls += 1;
      if (syncCalls === 1) {
        markSyncStarted();
        await syncReleased;
      }
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const watcher = intervals.find((handle) => handle.delay === 1_000);
  assert.ok(watcher, "watch mode must own a sync interval");
  watcher.callback();
  await syncStarted;
  watcher.callback();
  await new Promise((resolve) => setImmediate(resolve));

  const stopPromise = service.stop();
  releaseSync();
  await stopPromise;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(syncCalls, 1, "a stopped service must not start its coalesced follow-up sync");
});

test("stop owns a watch-disabled startup sync and blocks replacement until it quiesces", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "obs-sync-start-stop-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const staleMarker = join(vault, "stale-startup-sync.txt");
  let releaseFirst;
  let markFirstStarted;
  let markFirstFinished;
  let calls = 0;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstReleased = new Promise((resolve) => { releaseFirst = resolve; });
  const firstFinished = new Promise((resolve) => { markFirstFinished = resolve; });
  const { service } = makeService({
    config: {
      watch: false,
      workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }],
    },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async (_workspace, options) => {
      calls += 1;
      if (calls !== 1) return;
      markFirstStarted();
      await firstReleased;
      if (options.shouldContinue?.() !== false) await writeFile(staleMarker, "stale\n", "utf8");
      markFirstFinished();
    },
  });

  const firstStartPromise = service.start();
  await firstStarted;
  const stopPromise = service.stop();
  const stoppedBeforeRelease = await settlesWithin(stopPromise, 100);
  const restartPromise = service.start();
  const restartedBeforeRelease = await settlesWithin(restartPromise, 100);
  releaseFirst();
  await firstFinished;
  await firstStartPromise;
  await stopPromise;
  await restartPromise;
  await service.stop();

  assert.equal(stoppedBeforeRelease, false, "stop must await the startup-owned sync request");
  assert.equal(restartedBeforeRelease, false, "replacement start must remain behind the old startup sync");
  assert.equal(calls, 2);
  await assert.rejects(access(staleMarker), { code: "ENOENT" });
});

test("stop waits fail-closed for a hung watcher sync and blocks restart until it quiesces", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-stop-budget-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const marker = join(vault, "late-write.txt");
  let releaseSync;
  let markSyncStarted;
  let markSyncFinished;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const syncReleased = new Promise((resolve) => { releaseSync = resolve; });
  const syncFinished = new Promise((resolve) => { markSyncFinished = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async (_workspace, options) => {
      markSyncStarted();
      await syncReleased;
      if (options.shouldContinue?.() !== false) await writeFile(marker, "late\n", "utf8");
      markSyncFinished();
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const watcher = intervals.find((handle) => handle.delay === 1_000);
  assert.ok(watcher, "watch mode must own a sync interval");
  watcher.callback();
  await syncStarted;

  const stopPromise = service.stop();
  const stoppedBeforeRelease = await settlesWithin(stopPromise, 100);
  const restartPromise = service.start();
  const restartedBeforeRelease = await settlesWithin(restartPromise, 100);
  releaseSync();
  await syncFinished;
  await stopPromise;
  await restartPromise;
  await service.stop();

  assert.equal(stoppedBeforeRelease, false, "stop must remain pending while the old watcher can still write");
  assert.equal(restartedBeforeRelease, false, "restart must wait for the old service stop to settle");
  await assert.rejects(access(marker), { code: "ENOENT" });
});

test("fail-closed watcher stop observes a rejection before it settles", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-stop-rejection-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let rejectSync;
  let markSyncStarted;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const syncReleased = new Promise((_, reject) => { rejectSync = reject; });
  const unhandled = [];
  const onUnhandled = (error) => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      markSyncStarted();
      return syncReleased;
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const watcher = intervals.find((handle) => handle.delay === 1_000);
  assert.ok(watcher, "watch mode must own a sync interval");
  watcher.callback();
  await syncStarted;

  const stopPromise = service.stop();
  const stoppedBeforeRejection = await settlesWithin(stopPromise, 100);
  rejectSync(new Error("detached watcher sync rejected after stop"));
  await stopPromise;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(stoppedBeforeRejection, false, "stop must observe the active watcher before publishing completion");
  assert.deepEqual(unhandled, []);
});

test("stop immediately observes an active manual rejection while a host dashboard is still draining", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-manual-rejection-observer-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let rejectManual;
  let releaseDashboard;
  let markManualStarted;
  let markDashboardStarted;
  const manualStarted = new Promise((resolve) => { markManualStarted = resolve; });
  const manualReleased = new Promise((_, reject) => { rejectManual = reject; });
  const dashboardStarted = new Promise((resolve) => { markDashboardStarted = resolve; });
  const dashboardReleased = new Promise((resolve) => { releaseDashboard = resolve; });
  const unhandled = [];
  const warnings = [];
  const onUnhandled = (error) => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: {
      loadLanceDbRecords: async () => {
        markDashboardStarted();
        await dashboardReleased;
        return [];
      },
      logger: { info() {}, warn(message) { warnings.push(String(message)); } },
    },
    onSync: async () => {
      markManualStarted();
      await manualReleased;
    },
  });

  await service.start();
  await dashboardStarted;
  const manualPromise = service.syncOnce();
  await manualStarted;
  const stopPromise = service.stop();
  rejectManual(new Error("manual sync rejected during host drain"));
  await new Promise((resolve) => setImmediate(resolve));
  const stoppedBeforeHostRelease = await settlesWithin(stopPromise, 100);
  releaseDashboard();
  await assert.rejects(manualPromise, /manual sync rejected during host drain/);
  await stopPromise;

  assert.equal(stoppedBeforeHostRelease, false, "the active host dashboard must keep stop fail-closed");
  assert.deepEqual(unhandled, [], "stop must attach a rejection observer before awaiting host tasks");
  assert.ok(warnings.some((message) => message.includes("active manual task failed during stop")));
});

test("host watcher does not queue an async metrics write that can outlive stop", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-stop-metrics-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const runStatePath = join(vault, "run-state.json");
  let releaseQueue;
  let markQueueHeld;
  const queueHeld = new Promise((resolve) => { markQueueHeld = resolve; });
  const queueReleased = new Promise((resolve) => { releaseQueue = resolve; });
  const predecessor = atomicJsonUpdate(runStatePath, async () => {
    markQueueHeld();
    await queueReleased;
    return { testQueue: "released" };
  });
  await queueHeld;

  let markSyncStarted;
  let markSyncFinished;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const syncFinished = new Promise((resolve) => { markSyncFinished = resolve; });
  const service = createObsidianBridgeService({
    enabled: true,
    dryRun: false,
    watch: true,
    intervalMs: 10,
    workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }],
  }, {
    syncWorkspace: async (workspace, options) => {
      markSyncStarted();
      try {
        return await syncWorkspace(workspace, options);
      } finally {
        markSyncFinished();
      }
    },
    loadLanceDbRecords: async () => [],
    logger: { info() {}, warn() {} },
    mutationPolicyForWorkspace(workspace) {
      return confirmedObsidianPolicy({
        baseDbPath: workspace.path,
        agentId: workspace.agentId,
        workspaceIdentity: `workspace:v1:${workspace.workspaceId}`,
        command: ["dashboards", "build"],
      });
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const watcher = intervals.find((handle) => handle.delay === 1_000);
  assert.ok(watcher, "watch mode must own a sync interval");
  watcher.callback();
  await syncStarted;

  const stopPromise = service.stop();
  assert.equal(await settlesWithin(stopPromise, 1_500), true);
  releaseQueue();
  await predecessor;
  await syncFinished;
  await stopPromise;

  const runState = JSON.parse(await readFile(runStatePath, "utf8"));
  assert.equal(runState.testQueue, "released");
  assert.equal(runState.metrics?.obsidianSync, undefined, "a stopped watcher must not write queued metrics after stop");
});

test("periodic watcher remains queue-only when an approved note could start a non-cancellable production store", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-stop-store-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const cardsDir = join(vault, "memory", "cards");
  await mkdir(cardsDir, { recursive: true });
  await writeFile(join(cardsDir, "approved.md"), [
    "---",
    "plur1bus_type: memory_card",
    "workspace_id: ws1",
    "agent_id: a1",
    "category: fact",
    "importance: 0.7",
    "scope: workspace",
    "source_kind: obsidian",
    "sync_status: validated",
    "content_hash: 565662a959d2675f559b8d72f29c989f0ec73e551792b85612410614c681e1e7",
    "---",
    "",
    "Approved watcher memory.",
  ].join("\n"), "utf8");

  let releaseStore;
  let markStoreStarted;
  let markSyncFinished;
  let syncResult;
  let storeCalls = 0;
  let durableCommits = 0;
  const storeStarted = new Promise((resolve) => { markStoreStarted = resolve; });
  const storeReleased = new Promise((resolve) => { releaseStore = resolve; });
  const syncFinished = new Promise((resolve) => { markSyncFinished = resolve; });
  const productionLikeStore = async () => {
    storeCalls += 1;
    markStoreStarted();
    await storeReleased;
    durableCommits += 1;
    return { details: { id: "late-store-id" } };
  };
  const service = createObsidianBridgeService({
    enabled: true,
    dryRun: false,
    watch: true,
    intervalMs: 10,
    workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }],
  }, {
    syncWorkspace: async (workspace, options) => {
      try {
        // Closely derived drift fixture: even if a future config path injects
        // approval, the periodic service itself must enforce queue-only mode.
        syncResult = await syncWorkspace(workspace, {
          ...options,
          applyApproved: true,
          approvedPaths: "all",
        });
        return syncResult;
      } finally {
        markSyncFinished();
      }
    },
    memoryStore: productionLikeStore,
    loadLanceDbRecords: async () => [],
    logger: { info() {}, warn() {} },
    mutationPolicyForWorkspace(workspace) {
      return confirmedObsidianPolicy({
        baseDbPath: workspace.path,
        agentId: workspace.agentId,
        workspaceIdentity: `workspace:v1:${workspace.workspaceId}`,
        command: ["review", "apply"],
      });
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const watcher = intervals.find((handle) => handle.delay === 1_000);
  assert.ok(watcher, "watch mode must own a sync interval");
  watcher.callback();
  const firstOutcome = await Promise.race([
    storeStarted.then(() => "store_started"),
    syncFinished.then(() => "sync_finished"),
  ]);

  const stopPromise = service.stop();
  assert.equal(await settlesWithin(stopPromise, 1_500), true);
  assert.equal(durableCommits, 0, "the store must not commit before its artificial release");
  releaseStore();
  await syncFinished;
  await stopPromise;

  assert.equal(syncResult?.scan?.files?.length, 1, JSON.stringify(syncResult));
  assert.equal(firstOutcome, "sync_finished", "a periodic watcher must never enter the approved store path");
  assert.equal(storeCalls, 0);
  assert.equal(durableCommits, 0, "no durable store may commit after watcher stop");
});

test("stop quiesces the old watcher generation before restart can run the next generation", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-generation-restart-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const staleMarker = join(vault, "stale-generation.txt");
  const freshMarker = join(vault, "fresh-generation.txt");
  let releaseFirst;
  let markFirstStarted;
  let markFirstFinished;
  let markSecondFinished;
  let calls = 0;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstReleased = new Promise((resolve) => { releaseFirst = resolve; });
  const firstFinished = new Promise((resolve) => { markFirstFinished = resolve; });
  const secondFinished = new Promise((resolve) => { markSecondFinished = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async (_workspace, options) => {
      calls += 1;
      if (calls === 1) {
        markFirstStarted();
        await firstReleased;
        if (options.shouldContinue?.() !== false) await writeFile(staleMarker, "stale\n", "utf8");
        markFirstFinished();
        return;
      }
      if (options.shouldContinue?.() !== false) await writeFile(freshMarker, "fresh\n", "utf8");
      markSecondFinished();
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  intervals.filter((handle) => handle.delay === 1_000).at(-1).callback();
  await firstStarted;
  const stopPromise = service.stop();
  const stoppedBeforeRelease = await settlesWithin(stopPromise, 100);
  const restartPromise = service.start();
  const restartedBeforeRelease = await settlesWithin(restartPromise, 100);
  releaseFirst();
  await firstFinished;
  await stopPromise;
  await restartPromise;
  await new Promise((resolve) => setImmediate(resolve));
  intervals.filter((handle) => handle.delay === 1_000).at(-1).callback();
  assert.equal(await settlesWithin(secondFinished, 1_500), true, "the restarted generation must run independently");
  await service.stop();

  assert.equal(stoppedBeforeRelease, false);
  assert.equal(restartedBeforeRelease, false);
  await assert.rejects(access(staleMarker), { code: "ENOENT" });
  await access(freshMarker);
  assert.equal(calls, 2);
});

test("restart never revives a pending follow-up from the stopped watcher generation", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-generation-pending-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseFirst;
  let markFirstStarted;
  let markFirstFinished;
  let calls = 0;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstReleased = new Promise((resolve) => { releaseFirst = resolve; });
  const firstFinished = new Promise((resolve) => { markFirstFinished = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      calls += 1;
      if (calls === 1) {
        markFirstStarted();
        await firstReleased;
        markFirstFinished();
      }
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const oldWatcher = intervals.filter((handle) => handle.delay === 1_000).at(-1);
  oldWatcher.callback();
  await firstStarted;
  oldWatcher.callback();
  await new Promise((resolve) => setImmediate(resolve));
  const stopPromise = service.stop();
  const stoppedBeforeRelease = await settlesWithin(stopPromise, 100);
  const restartPromise = service.start();
  const restartedBeforeRelease = await settlesWithin(restartPromise, 100);
  releaseFirst();
  await firstFinished;
  await stopPromise;
  await restartPromise;
  await new Promise((resolve) => setImmediate(resolve));
  await service.stop();

  assert.equal(stoppedBeforeRelease, false);
  assert.equal(restartedBeforeRelease, false);
  assert.equal(calls, 1, "the stopped generation must discard its pending follow-up permanently");
});

test("manual sync stays serialized behind an active host generation and retains manual mode", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-manual-serialization-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseHost;
  let markHostStarted;
  let active = 0;
  let maxActive = 0;
  const modes = [];
  const hostStarted = new Promise((resolve) => { markHostStarted = resolve; });
  const hostReleased = new Promise((resolve) => { releaseHost = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async (_workspace, options) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      modes.push(options.queueOnly === true ? "host" : "manual");
      if (modes.length === 1) {
        markHostStarted();
        await hostReleased;
      }
      active -= 1;
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  intervals.filter((handle) => handle.delay === 1_000).at(-1).callback();
  await hostStarted;
  const manualPromise = service.syncOnce();
  await new Promise((resolve) => setImmediate(resolve));
  const manualStartedBeforeRelease = modes.includes("manual");
  releaseHost();
  await manualPromise;
  await service.stop();

  assert.equal(manualStartedBeforeRelease, false, "manual sync must queue behind the active host writer");
  assert.equal(maxActive, 1);
  assert.deepEqual(modes, ["host", "manual"], "the queued manual request must not inherit queueOnly");
});

test("distinct overlapping manual sync requests preserve every request's options in FIFO order", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-manual-options-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseFirst;
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstReleased = new Promise((resolve) => { releaseFirst = resolve; });
  const modes = [];
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async (_workspace, options) => {
      modes.push(options.queueOnly === true ? "queue-only" : "apply-capable");
      if (modes.length === 1) {
        markFirstStarted();
        await firstReleased;
      }
    },
  });

  const first = service.syncOnce({ queueOnly: true });
  await firstStarted;
  const second = service.syncOnce({ queueOnly: false });
  const third = service.syncOnce({ queueOnly: true });
  releaseFirst();
  await Promise.all([first, second, third]);
  await service.stop();

  assert.deepEqual(modes, ["queue-only", "apply-capable", "queue-only"]);
});

test("five coalesced watcher ticks count one failed sync request and do not suspend the watcher", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-coalesced-failure-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseFirst;
  let markFirstStarted;
  let markSecondAttempted;
  let markThirdFinished;
  let calls = 0;
  const warnings = [];
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstReleased = new Promise((resolve) => { releaseFirst = resolve; });
  const secondAttempted = new Promise((resolve) => { markSecondAttempted = resolve; });
  const thirdFinished = new Promise((resolve) => { markThirdFinished = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: {
      loadLanceDbRecords: async () => [],
      logger: { info() {}, warn(message) { warnings.push(String(message)); } },
    },
    onSync: async () => {
      calls += 1;
      if (calls === 1) {
        markFirstStarted();
        await firstReleased;
        return;
      }
      if (calls === 2) {
        markSecondAttempted();
        throw new Error("one coalesced sync failure");
      }
      markThirdFinished();
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const watcher = intervals.find((handle) => handle.delay === 1_000);
  watcher.callback();
  await firstStarted;
  for (let i = 0; i < 5; i++) watcher.callback();
  releaseFirst();
  await secondAttempted;
  await new Promise((resolve) => setImmediate(resolve));
  watcher.callback();
  const thirdRan = await settlesWithin(thirdFinished, 1_500);
  await service.stop();

  assert.equal(thirdRan, true, "one actual failed request must not suspend the watcher");
  assert.equal(calls, 3);
  assert.equal(warnings.filter((message) => message.includes("watch sync failed (")).length, 1);
  assert.equal(warnings.some((message) => message.includes("sync suspended")), false);
});

test("five coalesced dashboard ticks count one failed rebuild and do not suspend dashboards", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-dashboard-coalesced-failure-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseFirst;
  let markFirstStarted;
  let markThirdFinished;
  let loadCalls = 0;
  const warnings = [];
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstReleased = new Promise((resolve) => { releaseFirst = resolve; });
  const thirdFinished = new Promise((resolve) => { markThirdFinished = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: {
      loadLanceDbRecords: async () => {
        loadCalls += 1;
        if (loadCalls === 1) {
          markFirstStarted();
          await firstReleased;
          return [];
        }
        if (loadCalls === 2) {
          throw new Error("one real coalesced dashboard loader failure");
        }
        markThirdFinished();
        return [];
      },
      logger: {
        info() {},
        warn(message) { warnings.push(String(message)); },
      },
    },
  });

  await service.start();
  await firstStarted;
  const dashboardTimer = intervals.find((handle) => handle.delay >= 30_000);
  for (let i = 0; i < 5; i++) dashboardTimer.callback();
  releaseFirst();
  while (loadCalls < 2) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  dashboardTimer.callback();
  const thirdRan = await settlesWithin(thirdFinished, 1_500);
  await service.stop();

  assert.equal(thirdRan, true, "one actual failed rebuild must not suspend dashboard scheduling");
  assert.equal(loadCalls, 3);
  assert.equal(warnings.filter((message) => message.includes("dashboard rebuild failed (")).length, 1);
});

test("the fifth failed watcher request drops a queued host tick but preserves manual recovery", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-failure-threshold-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseFifth;
  let markFifthStarted;
  let calls = 0;
  const modes = [];
  const warnings = [];
  const fifthStarted = new Promise((resolve) => { markFifthStarted = resolve; });
  const fifthReleased = new Promise((resolve) => { releaseFifth = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: {
      loadLanceDbRecords: async () => [],
      logger: { info() {}, warn(message) { warnings.push(String(message)); } },
    },
    onSync: async (_workspace, options) => {
      calls += 1;
      modes.push(options.queueOnly === true ? "host" : "manual");
      if (calls < 5) throw new Error(`serial sync failure ${calls}`);
      if (calls === 5) {
        markFifthStarted();
        await fifthReleased;
        throw new Error("serial sync failure 5");
      }
    },
  });
  const failureCount = () => warnings.filter((message) => message.includes("watch sync failed (")).length;
  const waitForFailures = async (expected) => {
    const deadline = Date.now() + 1_500;
    while (failureCount() < expected && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(failureCount(), expected);
  };

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  const watcher = intervals.find((handle) => handle.delay === 1_000);
  for (let expected = 1; expected <= 4; expected++) {
    watcher.callback();
    await waitForFailures(expected);
  }
  watcher.callback();
  await fifthStarted;
  watcher.callback();
  const manualRecovery = service.syncOnce();
  releaseFifth();
  await manualRecovery;
  await waitForFailures(5);
  await service.stop();

  assert.deepEqual(modes, ["host", "host", "host", "host", "host", "manual"]);
  assert.equal(calls, 6, "the queued sixth host tick must be dropped at the threshold");
  assert.equal(warnings.filter((message) => message.includes("sync suspended")).length, 1);
});

test("the fifth failed dashboard request drops a queued host rebuild but preserves manual recovery", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-dashboard-failure-threshold-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseFifth;
  let markFifthStarted;
  let markHostRecoveryFinished;
  let loadCalls = 0;
  const warnings = [];
  const fifthStarted = new Promise((resolve) => { markFifthStarted = resolve; });
  const fifthReleased = new Promise((resolve) => { releaseFifth = resolve; });
  const hostRecoveryFinished = new Promise((resolve) => { markHostRecoveryFinished = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: {
      loadLanceDbRecords: async () => {
        loadCalls += 1;
        if (loadCalls < 5) throw new Error(`serial dashboard loader failure ${loadCalls}`);
        if (loadCalls === 5) {
          markFifthStarted();
          await fifthReleased;
          throw new Error("serial dashboard loader failure 5");
        }
        markHostRecoveryFinished();
        return [];
      },
      logger: { info() {}, warn(message) { warnings.push(String(message)); } },
    },
  });
  const failureCount = () => warnings.filter((message) => message.includes("dashboard rebuild failed (")).length;
  const waitForFailures = async (expected) => {
    const deadline = Date.now() + 1_500;
    while (failureCount() < expected && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(failureCount(), expected);
  };

  await service.start();
  const dashboardTimer = intervals.find((handle) => handle.delay >= 30_000);
  await waitForFailures(1);
  for (let expected = 2; expected <= 4; expected++) {
    dashboardTimer.callback();
    await waitForFailures(expected);
  }
  dashboardTimer.callback();
  await fifthStarted;
  dashboardTimer.callback();
  const manualRecovery = service.rebuildDashboards({ lancedbRecords: [] });
  releaseFifth();
  await manualRecovery;
  await waitForFailures(5);
  const loadsBeforeRecoveryTick = loadCalls;
  dashboardTimer.callback();
  const hostResumed = await settlesWithin(hostRecoveryFinished, 1_500);
  await service.stop();

  assert.equal(loadsBeforeRecoveryTick, 5, "the queued sixth host rebuild must be dropped at the threshold");
  assert.equal(hostResumed, true, "a successful manual rebuild must resume dashboard scheduling");
  assert.equal(loadCalls, 6);
});

test("stop cancels a queued manual sync so restart cannot run it", async (t) => {
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-manual-queued-stop-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const manualMarker = join(vault, "queued-manual.txt");
  let releaseHost;
  let markHostStarted;
  let markHostFinished;
  let calls = 0;
  const hostStarted = new Promise((resolve) => { markHostStarted = resolve; });
  const hostReleased = new Promise((resolve) => { releaseHost = resolve; });
  const hostFinished = new Promise((resolve) => { markHostFinished = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      calls += 1;
      if (calls === 1) {
        markHostStarted();
        await hostReleased;
        markHostFinished();
        return;
      }
      await writeFile(manualMarker, "manual\n", "utf8");
    },
  });

  await service.start();
  await new Promise((resolve) => setImmediate(resolve));
  intervals.filter((handle) => handle.delay === 1_000).at(-1).callback();
  await hostStarted;
  const manualPromise = service.syncOnce();
  const stopPromise = service.stop();
  const stoppedBeforeRelease = await settlesWithin(stopPromise, 100);
  const restartPromise = service.start();
  const restartedBeforeRelease = await settlesWithin(restartPromise, 100);
  releaseHost();
  await hostFinished;
  await stopPromise;
  await restartPromise;
  await manualPromise;
  await new Promise((resolve) => setImmediate(resolve));
  await service.stop();

  assert.equal(stoppedBeforeRelease, false);
  assert.equal(restartedBeforeRelease, false);
  assert.equal(calls, 1, "a manual request queued before stop must be cancelled, not revived");
  await assert.rejects(access(manualMarker), { code: "ENOENT" });
});

test("stop waits fail-closed for an already active manual sync before restart", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-manual-active-stop-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const manualMarker = join(vault, "active-manual.txt");
  let releaseManual;
  let markManualStarted;
  const manualStarted = new Promise((resolve) => { markManualStarted = resolve; });
  const manualReleased = new Promise((resolve) => { releaseManual = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      markManualStarted();
      await manualReleased;
      await writeFile(manualMarker, "manual\n", "utf8");
    },
  });

  const manualPromise = service.syncOnce();
  await manualStarted;
  const stopPromise = service.stop();
  const stoppedBeforeRelease = await settlesWithin(stopPromise, 100);
  releaseManual();
  await manualPromise;
  await stopPromise;
  await service.start();
  await service.stop();

  assert.equal(stoppedBeforeRelease, false, "stop must not detach an active manual writer");
  await access(manualMarker);
});

test("a public generationToken cannot spoof host ownership or escape stop draining", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-public-token-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseSync;
  let markSyncStarted;
  const syncStarted = new Promise((resolve) => { markSyncStarted = resolve; });
  const syncReleased = new Promise((resolve) => { releaseSync = resolve; });
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      markSyncStarted();
      await syncReleased;
    },
  });

  const request = service.syncOnce({ generationToken: 1 });
  await syncStarted;
  const stopPromise = service.stop();
  const stoppedBeforeRelease = await settlesWithin(stopPromise, 100);
  releaseSync();
  await request;
  await stopPromise;

  assert.equal(stoppedBeforeRelease, false, "all public sync requests must be drained as manual work");
});

test("a public shouldContinue callback cannot orphan a queued manual sync request", async (t) => {
  const vault = await mkdtemp(join(tmpdir(), "obs-watch-public-predicate-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  let releaseFirst;
  let markFirstStarted;
  let calls = 0;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const firstReleased = new Promise((resolve) => { releaseFirst = resolve; });
  const unhandled = [];
  const onUnhandled = (error) => { unhandled.push(error); };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const { service } = makeService({
    config: { workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: { loadLanceDbRecords: async () => [] },
    onSync: async () => {
      calls += 1;
      if (calls === 1) {
        markFirstStarted();
        await firstReleased;
      }
    },
  });

  const first = service.syncOnce();
  await firstStarted;
  const second = service.syncOnce({
    shouldContinue() { throw new Error("public sync predicate exploded"); },
  });
  releaseFirst();
  await first;
  const secondSettled = await settlesWithin(second, 500);
  await service.stop();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(secondSettled, true, "the queued manual request must execute with lifecycle options stripped");
  assert.equal(calls, 2);
  assert.deepEqual(unhandled, []);
});

test("overlapping interval calls start only one active sync", async () => {
  let active = 0;
  let maxActive = 0;

  const { service } = makeService({
    onSync: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 30));
      active--;
    },
  });

  const p1 = service.syncOnce();
  const p2 = service.syncOnce();
  const p3 = service.syncOnce();
  await Promise.all([p1, p2, p3]);

  assert.ok(maxActive === 1, "only one sync should be active at a time");
});

test("overlapping manual sync requests each complete after the active sync finishes", async () => {
  const { service, calls } = makeService({
    onSync: async () => {
      await new Promise((r) => setTimeout(r, 10));
    },
  });

  const p1 = service.syncOnce();
  const p2 = service.syncOnce();
  const p3 = service.syncOnce();
  await Promise.all([p1, p2, p3]);

  assert.strictEqual(calls.length, 3, "manual requests must not lose distinct operator intent");
});

test("sync error resets syncRunning so the next tick can run", async () => {
  let calls = 0;
  const { service } = makeService({
    onSync: async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
    },
  });

  let firstError = null;
  try {
    await service.syncOnce();
  } catch (e) {
    firstError = e;
  }
  assert.ok(firstError, "first sync should throw");

  const second = await service.syncOnce();
  assert.ok(second, "second sync should run after error reset");
  assert.strictEqual(calls, 2, "two sync calls should have executed");
});

test("pending sync does not swallow the active sync error", async () => {
  let calls = 0;
  const { service } = makeService({
    onSync: async () => {
      calls++;
      if (calls === 1) {
        await new Promise((r) => setTimeout(r, 10));
        throw new Error("boom");
      }
    },
  });

  const first = service.syncOnce();
  const pending = service.syncOnce();

  await pending;
  await assert.rejects(first, /boom/, "first sync must reject even when a pending sync runs afterward");
  assert.strictEqual(calls, 2, "failed active sync plus one pending follow-up should run");
});

test("manual successful sync resumes watch loop after failure suspension", async () => {
  let calls = 0;
  let fail = true;
  const { service } = makeService({
    onSync: async () => {
      calls++;
      if (fail) throw new Error("boom");
    },
  });

  await service.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, 5600));
    const suspendedAt = calls;
    assert.ok(suspendedAt >= 5, `expected watch to hit failure suspension, got ${suspendedAt} calls`);

    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.strictEqual(calls, suspendedAt, "watch should be suspended after repeated failures");

    fail = false;
    await service.syncOnce();
    const afterManual = calls;
    await new Promise((resolve) => setTimeout(resolve, 1200));

    assert.ok(calls > afterManual, "manual successful sync should resume future watch ticks");
  } finally {
    await service.stop();
  }
});

test("U3-1 scheduled expiry survives five dashboard failures and still stops with the service", async t => {
  const timers = captureIntervals(t);
  const root = await mkdtemp(join(tmpdir(), "obs-expiry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { parseObsidianCommandPlan } = await import("../lib/obsidian-mutation-policy.js");
  const { createOwnedReviewBundle, loadOwnedReviewBundle } = await import("../lib/obsidian-review-authority.js");
  const memoryCtx = { agentId: "a1", workspaceIdentity: "workspace:v1:ws1" };
  const policy = confirmedObsidianPolicy({ ...memoryCtx, baseDbPath: root });
  const other = join(root, "other");
  // A file in place of the mirror folder makes every mirror write fail.
  const blocked = join(other, "plur1bus", "memories");
  await mkdir(join(other, "plur1bus"), { recursive: true });
  await writeFile(blocked, "Owner text");
  const warnings = [];
  let loads = 0;
  const { service } = makeService({
    config: { dryRun: false, graphLinks: { enabled: false }, workspaces: [
      { workspace_id: "ws2", agent_id: "a2", path: other },
      { workspace_id: "ws1", agent_id: "a1", path: root },
    ] },
    options: {
      mutationPolicyForWorkspace: ({ agentId, workspaceId }, { dashboardService }) => parseObsidianCommandPlan(["dashboards", "build"], {
        memoryCtx: { agentId, workspaceIdentity: normalizeWorkspaceTarget(workspaceId) },
        baseDbPath: root, mode: "apply", allowWrite: true, vaultConfirmed: true, dashboardService,
      }).mutationPolicy,
      loadLanceDbRecords({ agentId }) {
        if (agentId === "a1") return [];
        loads++;
        return [{ id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1", text: "Sample", status: "active", category: "fact" }];
      },
      logger: { info() {}, warn(message) { warnings.push(message); } },
    },
  });
  const { ownedVaultDigest } = await import("../lib/obsidian-vault-authority.js");
  const create = () => {
    const bundleId = "rb-" + crypto.randomUUID();
    return createOwnedReviewBundle({ policy, bundleId, bundle: { vaultDigest: ownedVaultDigest(root),
      bundle: { bundleId, createdAt: "2020-01-01T00:00:00Z", status: "pending_user_review" } } }).bundleId;
  };
  const status = bundleId => loadOwnedReviewBundle({ policy, bundleId }).bundle.status;
  await service.start();
  const tick = timers.find(timer => timer.delay >= 30_000).callback;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  for (let i = 1; i < 5; i++) { tick(); await flush(); }
  const id = create();
  tick();
  await flush();
  await service.stop();
  assert.equal(loads, 5);
  assert.equal(await readFile(blocked, "utf8"), "Owner text");
  assert.ok(warnings.some(line => line.includes("dashboard rebuild failed (5/5)")));
  assert.equal(status(id), "expired");
  const later = create();
  tick();
  await flush();
  assert.equal(status(later), "pending_user_review");
});

test("V3-4 repeated expiry failures leave scheduled dashboard writes enabled", async t => {
  const timers = captureIntervals(t);
  const root = await mkdtemp(join(tmpdir(), "obs-expiry-dashboard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const warnings = [];
  let round = 0;
  const { service } = makeService({
    config: { dryRun: false, graphLinks: { enabled: false },
      workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: root }] },
    options: {
      reviewWorkspaceIdentity() { throw new Error("private workspace path"); },
      loadLanceDbRecords() {
        round++;
        return round === 6 ? [{ id: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1", text: "Sample", status: "active", category: "fact" }] : [];
      },
      logger: { info() {}, warn(message) { warnings.push(message); } },
    },
  });
  await service.start();
  try {
    const tick = timers.find(timer => timer.delay >= 30_000).callback;
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 1; i < 6; i++) {
      tick();
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally {
    await service.stop();
  }
  assert.equal(round, 6);
  await access(join(root, "plur1bus", "dashboards", "tasks.md"));
  assert.equal(warnings.filter(line => line.includes("review expiry errors=1")).length, 6);
  assert.doesNotMatch(warnings.join(" "), /private workspace path|dashboard rebuild failed/);
});

async function twoVaults(t, { onSync, load = () => {}, config = {} } = {}) {
  const intervals = captureIntervals(t);
  const root = await mkdtemp(join(tmpdir(), "obs-two-vaults-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const vaults = { a1: join(root, "a"), b1: join(root, "b") };
  for (const vault of Object.values(vaults)) await mkdir(vault);
  const warnings = [];
  const loads = { a1: 0, b1: 0 };
  const { service } = makeService({
    config: { dryRun: false, intervalMs: 1000, workspaces: [
      { workspace_id: "wa", agent_id: "a1", path: vaults.a1 },
      { workspace_id: "wb", agent_id: "b1", path: vaults.b1 },
    ], ...config },
    options: {
      loadLanceDbRecords({ agentId }) {
        const round = ++loads[agentId];
        load(agentId, round);
        return [1, 2].map(i => ({ id: `${agentId}aaaaaa-1111-4111-8111-aaaaaaaaaaa${i}`, text: `Karte ${i} Runde ${round}`,
          status: "active", category: "fact", scope: "agent-private", createdAt: 1700000000000 }));
      },
      logger: { info() {}, warn(message) { warnings.push(String(message)); } },
    },
    onSync,
  });
  const flush = () => new Promise(resolve => setTimeout(resolve, 20));
  const settled = async (agentId, count) => {
    for (let i = 0; i < 500 && loads[agentId] < count; i++) await flush();
    assert.equal(loads[agentId], count, `run ${count} of ${agentId}`);
    await flush();
  };
  const tick = () => intervals.find(timer => timer.delay >= 30_000).callback();
  const mirrorOf = (agentId, i = 1) => join(vaults[agentId], "plur1bus", "memories", `${agentId}aaaaaa-1111-4111-8111-aaaaaaaaaaa${i}.md`);
  return { service, vaults, warnings, loads, tick, settled, mirrorOf, intervals, flush };
}

test("N57-G-1 conflicts of every kind neither pause a vault nor warn again unchanged", async t => {
  const f = await twoVaults(t);
  await f.service.rebuildDashboards();
  const own = join(f.vaults.a1, "plur1bus");
  const edits = [f.mirrorOf("a1"), join(own, "commands.md"), join(own, "dashboards", "tasks.md")];
  for (const path of edits) await writeFile(path, "# Geheimer eigener Text\n");
  f.warnings.length = 0;
  await f.service.start();
  for (let round = 2; round <= 8; round++) {
    if (round > 2) f.tick();
    await f.settled("b1", round);
  }
  const conflicts = () => f.warnings.filter(line => line.includes("conflicts left unchanged for wa"));
  assert.deepEqual([f.loads.a1, f.loads.b1], [8, 8]);
  assert.deepEqual(conflicts(), ["plur1bus-obsidian-bridge: conflicts left unchanged for wa: memory-mirrors=1 commands=1 dashboards=1"]);
  assert.equal(f.warnings.length, 1, f.warnings.join("\n"));
  for (const path of edits) assert.equal(await readFile(path, "utf8"), "# Geheimer eigener Text\n");
  assert.match(await readFile(f.mirrorOf("a1", 2), "utf8"), /Karte 2 Runde 8/);
  assert.match(await readFile(f.mirrorOf("b1"), "utf8"), /Karte 1 Runde 8/);

  // The same number of conflicts on other files is a change.
  await rm(edits[2]);
  await writeFile(join(own, "dashboards", "index.md"), "# Geheimer eigener Text\n");
  f.tick();
  await f.settled("b1", 9);
  assert.equal(conflicts().length, 2);
  await f.service.stop();
  assert.doesNotMatch(f.warnings.join("\n"), /Geheim|Karte|dashboard rebuild failed|suspended/);
});

test("N57-G-1 an unchanged graph-link conflict warns once", async t => {
  const f = await twoVaults(t);
  const folder = join(f.vaults.a1, "plur1bus", "records", "memory-candidates");
  const path = join(folder, "k1.md");
  await mkdir(folder, { recursive: true });
  await writeFile(path, "---\nplur1bus_id: k1\nplur1bus_type: memory_candidate\nstatus: pending\nscope: dashboard_only\nrisk: low\n"
    + "createdAt: 2026-12-01T00:00:00.000Z\nupdatedAt: 2026-12-01T00:00:00.000Z\nmemoryIds:\n  - a1aaaaaa-1111-4111-8111-aaaaaaaaaaa1\n---\n\n# k1\n");
  await f.service.rebuildDashboards();
  const linked = await readFile(path, "utf8");
  assert.match(linked, /\[\[plur1bus\/memories\//);
  await writeFile(path, linked.replace(/^- \[\[.*$/m, "- Mein Link"));
  f.warnings.length = 0;
  await f.service.start();
  for (let round = 2; round <= 8; round++) {
    if (round > 2) f.tick();
    await f.settled("b1", round);
  }
  await f.service.stop();
  assert.equal(f.loads.a1, 8);
  assert.equal(new Set(f.warnings).size, f.warnings.length, f.warnings.join("\n"));
  assert.equal(f.warnings.filter(line => line.includes("graph-links conflicts for wa count=1")).length, 1);
});

test("N57-G-1 a failing vault pauses alone and a manual run with conflicts only resumes it", async t => {
  let broken = true;
  const f = await twoVaults(t, { load(agentId) { if (agentId === "a1" && broken) throw new Error("disk full"); } });
  await f.service.start();
  for (let round = 1; round <= 7; round++) {
    if (round > 1) f.tick();
    await f.settled("b1", round);
  }
  assert.deepEqual([f.loads.a1, f.loads.b1], [5, 7]);
  assert.match(await readFile(f.mirrorOf("b1"), "utf8"), /Karte 1 Runde 7/);
  assert.equal(f.warnings.filter(line => line.includes("dashboard rebuild failed (")).length, 5);
  assert.equal(f.warnings.filter(line => line.includes("suspended for wa")).length, 1);

  await assert.rejects(f.service.rebuildDashboards(), /1 workspace/);
  f.tick();
  await f.settled("b1", 9);
  assert.equal(f.loads.a1, 6, "a failed manual run does not resume the vault");

  broken = false;
  await mkdir(join(f.vaults.a1, "plur1bus"), { recursive: true });
  await writeFile(join(f.vaults.a1, "plur1bus", "commands.md"), "Eigener Text");
  await assert.rejects(f.service.rebuildDashboards(), error => error instanceof AggregateError
    && error.errors.length === 1 && /workspace wa: command_reference_conflict/.test(error.errors[0].message));
  f.tick();
  await f.settled("b1", 11);
  await f.service.stop();
  assert.equal(f.loads.a1, 8);
});

test("N57-G-1 a vault whose sync fails does not stop the others", async t => {
  const calls = { a1: 0, b1: 0 };
  const f = await twoVaults(t, { onSync: async ({ agentId }) => {
    calls[agentId]++;
    if (agentId === "a1") throw new Error("boom");
  } });
  await f.service.start();
  const watcher = f.intervals.find(timer => timer.delay === 1_000);
  for (let round = 1; round <= 7; round++) {
    watcher.callback();
    for (let i = 0; i < 500 && calls.b1 < round; i++) await f.flush();
    assert.equal(calls.b1, round);
    await f.flush();
  }
  assert.deepEqual(calls, { a1: 5, b1: 7 });
  assert.equal(f.warnings.filter(line => line.includes("sync suspended")).length, 1);
  await assert.rejects(f.service.syncOnce(), /boom/);
  await f.service.stop();
  assert.deepEqual(calls, { a1: 6, b1: 8 });
});

test("N57-G-4 a paused vault is tried again every hour and recovers without a restart", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  let full = true, attempt = 0;
  const syncs = { a1: 0, b1: 0 };
  const failing = agentId => {
    // The temporary name in the message differs on every attempt.
    if (agentId === "a1" && full) throw Object.assign(new Error(`ENOSPC: no space left, write tmp-${attempt++}`), { code: "ENOSPC" });
  };
  const f = await twoVaults(t, { load: failing, onSync: async ({ agentId }) => { syncs[agentId]++; failing(agentId); } });
  await f.service.start();
  const watcher = f.intervals.find(timer => timer.delay === 1_000);
  let round = 0;
  const step = async () => {
    if (++round > 1) f.tick();
    await f.settled("b1", round);
    watcher.callback();
    for (let i = 0; i < 500 && syncs.b1 < round; i++) await f.flush();
    await f.flush();
  };
  for (let i = 0; i < 6; i++) await step();
  assert.deepEqual([f.loads.a1, syncs.a1], [5, 5]);
  const logged = f.warnings.length;
  t.mock.timers.tick(59 * 60_000);
  await step();
  assert.deepEqual([f.loads.a1, syncs.a1], [5, 5], "still paused within the hour");

  for (let hour = 1; hour <= 3; hour++) {
    t.mock.timers.tick(61 * 60_000);
    await step();
    await step();
    assert.deepEqual([f.loads.a1, syncs.a1], [5 + hour, 5 + hour], "one attempt per hour");
  }
  assert.equal(f.warnings.length, logged, f.warnings.slice(logged).join("\n"));

  full = false;
  t.mock.timers.tick(61 * 60_000);
  await step();
  await step();
  await f.service.stop();
  assert.deepEqual([f.loads.a1, syncs.a1], [10, 10], "every run counts again");
  assert.match(await readFile(f.mirrorOf("a1"), "utf8"), /Karte 1 Runde 10/);
  assert.equal(f.warnings.length, logged);
});

test("N57-G-4 a full disk logs every mirror once, not on every attempt", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const f = await twoVaults(t);
  const original = fs.writeFileSync;
  const restore = () => { fs.writeFileSync = original; syncBuiltinESMExports(); };
  t.after(restore);
  const folder = join(f.vaults.a1, "plur1bus", "memories"), folders = [folder, realPath(folder)];
  fs.writeFileSync = (path, ...rest) => {
    if (folders.some(name => String(path).startsWith(name))) {
      throw Object.assign(new Error(`ENOSPC: no space left on device, open '${path}'`), { code: "ENOSPC" });
    }
    return original(path, ...rest);
  };
  syncBuiltinESMExports();
  await f.service.start();
  for (let round = 1; round <= 8; round++) {
    if (round > 1) { t.mock.timers.tick(61 * 60_000); f.tick(); }
    await f.settled("b1", round);
  }
  await f.service.stop();
  assert.equal(f.loads.a1, 8);
  assert.equal(f.warnings.filter(line => line.includes("failed to write")).length, 2, f.warnings.join("\n"));
  assert.equal(f.warnings.filter(line => line.includes("dashboard rebuild failed (")).length, 5);
});

test("N61-G-2 a sync without changes leaves the state file alone", async t => {
  const vault = await mkdtemp(join(tmpdir(), "obs-idle-sync-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  await mkdir(join(vault, "daily"));
  await writeFile(join(vault, "daily", "a.md"), "# A\nText\n");
  const workspace = { workspaceId: "ws1", agentId: "a1", path: vault };
  const sync = () => syncWorkspace(workspace, {
    dryRun: false, queueOnly: true, recordSyncMetrics: false,
    mutationPolicy: confirmedObsidianPolicy({ baseDbPath: vault, agentId: "a1", workspaceIdentity: "workspace:v1:ws1", command: ["dashboards", "build"] }),
  });
  const path = join(vault, ".adaptive-learning", "obsidian-bridge", "state.json");
  // An impossible time stamp shows whether a run rewrote the file.
  const mark = async () => {
    const state = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...state, updatedAt: "marker" }));
  };
  const read = async () => JSON.parse(await readFile(path, "utf8"));
  await sync();
  await mark();
  await sync();
  assert.equal((await read()).updatedAt, "marker");

  await writeFile(join(vault, "daily", "b.md"), "# B\nText\n");
  await sync();
  assert.notEqual((await read()).updatedAt, "marker");
  assert.deepEqual(Object.keys((await read()).files), ["daily/a.md", "daily/b.md"]);

  await rm(path);
  await sync();
  assert.deepEqual(Object.keys((await read()).files), ["daily/a.md", "daily/b.md"], "a lost state is written again");
});

test("N61-G-3 a paused vault without confirmation is not reported as resumed", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const intervals = captureIntervals(t);
  const vault = await mkdtemp(join(tmpdir(), "obs-resume-"));
  t.after(() => rm(vault, { recursive: true, force: true }));
  const infos = [];
  let confirmed = true, broken = true;
  const failing = () => { if (broken) throw new Error("disk full"); };
  const { service } = makeService({
    config: { dryRun: false, intervalMs: 1000, workspaces: [{ workspace_id: "ws1", agent_id: "a1", path: vault }] },
    options: {
      loadLanceDbRecords: async () => { failing(); return []; },
      logger: { info(message) { infos.push(String(message)); }, warn() {} },
      mutationPolicyForWorkspace: workspace => confirmed ? confirmedObsidianPolicy({
        baseDbPath: vault, agentId: workspace.agentId, workspaceIdentity: "workspace:v1:ws1", command: ["dashboards", "build"],
      }) : null,
    },
    onSync: async () => failing(),
  });
  const step = async () => {
    for (const { callback } of intervals) callback();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 20));
  };
  const resumed = () => infos.filter(line => line.includes("resumed")).length;
  await service.start();
  for (let i = 0; i < 6; i++) await step();
  confirmed = false;
  t.mock.timers.tick(61 * 60_000);
  await step();
  assert.equal(resumed(), 0, infos.join("\n"));

  confirmed = true;
  for (let i = 0; i < 6; i++) await step();
  broken = false;
  t.mock.timers.tick(61 * 60_000);
  await step();
  await service.stop();
  assert.equal(resumed(), 2, infos.join("\n"));
});
