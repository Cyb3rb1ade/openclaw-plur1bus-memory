/**
 * tests/optimize-file-lock.test.js — 7.25.3: the table optimize is also
 * serialised ACROSS processes. Another process that rewrites the same table
 * (scripts/maintain-lancedb.mjs, an operator's cron script) takes the advisory
 * lock file `{basePath}/_optimize/.locks/<agent>.lock` (lib/registry-lock.js
 * rules: nonce, pid/host, stale detection). The adapter skips or waits while a
 * live foreign holder exists, takes over a stale lock, and keeps its own lock
 * until a timed-out native optimize has really settled.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createFragmentCompactor } from "../engine/store/fragment-compactor.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { tryAcquireOptimizeLock } from "../lib/optimize-file-lock.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};
const logs = () => {
  const log = { info: [], warn: [], debug: [] };
  return {
    log,
    logger: {
      info: (m) => log.info.push(String(m)),
      warn: (m) => log.warn.push(String(m)),
      debug: (m) => log.debug.push(String(m)),
    },
  };
};

/** A base path with an agent directory (the adapter only locks existing stores). */
function makeStore(agent = "agent-x") {
  const basePath = makeTempDir("o-fl-");
  mkdirSync(join(basePath, agent), { recursive: true });
  return { basePath, lockPath: join(basePath, "_optimize", ".locks", `${agent}.lock`) };
}

function writeForeignLock(lockPath, { pid, host = hostname(), ageMs = 0 }) {
  mkdirSync(join(lockPath, ".."), { recursive: true });
  writeFileSync(lockPath, JSON.stringify({ nonce: "foreign-nonce", pid, host, acquiredAt: new Date(Date.now() - ageMs).toISOString() }));
  const when = new Date(Date.now() - ageMs);
  utimesSync(lockPath, when, when);
}

/** A live process that is not us. */
function liveForeignProcess() {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  return { pid: child.pid, stop: () => child.kill("SIGKILL") };
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.on("exit", resolve));
  return child.pid;
}

const okTable = (calls) => ({
  optimize: async () => { calls.push("optimize"); return {}; },
});

describe("cross-process optimize lock (adapter)", () => {
  it("skips (ifBusy) while a live foreign process holds the lock, and never calls optimize", async () => {
    const { basePath, lockPath } = makeStore();
    const foreign = liveForeignProcess();
    try {
      writeForeignLock(lockPath, { pid: foreign.pid });
      const calls = [];
      const adapter = createDbAdapter({ basePath, getTable: async () => okTable(calls), logger: logs().logger });
      const result = await adapter.optimizeTable("agent-x", { timeoutMs: 20_000, ifBusy: "skip" });
      assert.equal(result.ok, false);
      assert.equal(result.busy, true);
      assert.equal(result.foreignLock, true, "the caller can tell a foreign lock from the in-process one");
      assert.deepEqual(calls, []);
      assert.ok(existsSync(lockPath), "a foreign lock is never removed");
    } finally {
      foreign.stop();
    }
  });

  it("takes over a stale lock of a dead process and removes its own lock afterwards", async () => {
    const { basePath, lockPath } = makeStore();
    writeForeignLock(lockPath, { pid: await deadPid(), ageMs: 10 * 60_000 });
    const calls = [];
    const adapter = createDbAdapter({ basePath, getTable: async () => okTable(calls), logger: logs().logger });
    const result = await adapter.optimizeTable("agent-x", { timeoutMs: 20_000, ifBusy: "skip" });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, ["optimize"]);
    await tick();
    assert.equal(existsSync(lockPath), false, "released after the optimize");
  });

  it("holds the lock file during the optimize (pid, host, time) and releases it after a failure", async () => {
    const { basePath, lockPath } = makeStore();
    let seen = null;
    const table = {
      optimize: async () => {
        seen = JSON.parse(readFileSync(lockPath, "utf8"));
        throw new Error("boom");
      },
    };
    const adapter = createDbAdapter({ basePath, getTable: async () => table, logger: logs().logger });
    const result = await adapter.optimizeTable("agent-x", { timeoutMs: 20_000, maxAttempts: 1 });
    assert.equal(result.ok, false);
    assert.equal(seen.pid, process.pid);
    assert.equal(seen.host, hostname());
    assert.ok(Number.isFinite(Date.parse(seen.acquiredAt)), "acquiredAt is an ISO time");
    await tick();
    assert.equal(existsSync(lockPath), false);
  });

  it("a waiting caller (no ifBusy) proceeds once the foreign holder is gone", async () => {
    const { basePath, lockPath } = makeStore();
    const foreign = liveForeignProcess();
    writeForeignLock(lockPath, { pid: foreign.pid });
    const calls = [];
    const adapter = createDbAdapter({ basePath, getTable: async () => okTable(calls), logger: logs().logger });
    const pending = adapter.optimizeTable("agent-x", { timeoutMs: 30_000 });
    await sleep(300);
    assert.deepEqual(calls, [], "waits while the holder lives");
    foreign.stop();
    await sleep(100);
    // The holder died; its lock is only taken over once it is also older than the stale limit.
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lockPath, old, old);
    const result = await pending;
    assert.equal(result.ok, true);
    assert.deepEqual(calls, ["optimize"]);
  });

  it("a waiting caller gives up with busy at its deadline", async () => {
    const { basePath, lockPath } = makeStore();
    const foreign = liveForeignProcess();
    try {
      writeForeignLock(lockPath, { pid: foreign.pid });
      const { logger, log } = logs();
      const adapter = createDbAdapter({ basePath, getTable: async () => okTable([]), logger });
      const result = await adapter.optimizeTable("agent-x", { timeoutMs: 10_000, optimizeLockWaitMs: 400 });
      assert.equal(result.busy, true);
      assert.equal(result.foreignLock, true);
      assert.ok(log.warn.some((m) => /another process/i.test(m)), log.warn.join("|"));
    } finally {
      foreign.stop();
    }
  });

  it("a timed-out native optimize keeps the lock file until it has settled", async () => {
    const { basePath, lockPath } = makeStore();
    const native = deferred();
    const table = { optimize: async () => { await native.promise; return {}; } };
    const adapter = createDbAdapter({ basePath, getTable: async () => table, logger: logs().logger });
    // The adapter's minimum budget is 10 s; shrink it with the clock instead of waiting.
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 10_000 && ms <= 600_000 ? 20 : ms, ...rest);
    let outcome;
    try {
      outcome = await adapter.optimizeTable("agent-x", { timeoutMs: 10_000 }).then(() => null, (err) => err);
    } finally {
      global.setTimeout = realSetTimeout;
    }
    assert.equal(outcome?.name, "TimeoutError");
    await tick();
    assert.ok(existsSync(lockPath), "the caller timed out, LanceDB still rewrites: lock stays");
    const second = createDbAdapter({ basePath, getTable: async () => okTable([]), logger: logs().logger });
    const skipped = await second.optimizeTable("agent-x", { timeoutMs: 20_000, ifBusy: "skip" });
    assert.equal(skipped.busy, true);
    native.resolve();
    await sleep(50);
    assert.equal(existsSync(lockPath), false, "released once the native optimize ended");
    const free = await second.optimizeTable("agent-x", { timeoutMs: 20_000, ifBusy: "skip" });
    assert.equal(free.ok, true);
  });

  it("a second in-process optimize never overlaps a timed-out native one (no file lock)", async () => {
    const { basePath } = makeStore();
    const native = deferred();
    let active = 0;
    let maxActive = 0;
    let started = 0;
    const table = {
      optimize: async () => {
        started += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          if (started === 1) await native.promise;
        } finally {
          active -= 1;
        }
        return {};
      },
    };
    const adapter = createDbAdapter({ basePath, optimizeFileLock: false, getTable: async () => table, logger: logs().logger });
    const realSetTimeout = global.setTimeout;
    global.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms >= 10_000 && ms <= 600_000 ? 20 : ms, ...rest);
    let first;
    try {
      first = await adapter.optimizeTable("agent-x", { timeoutMs: 10_000 }).then(() => null, (err) => err);
    } finally {
      global.setTimeout = realSetTimeout;
    }
    assert.equal(first?.name, "TimeoutError");
    const skipped = await adapter.optimizeTable("agent-x", { timeoutMs: 20_000, ifBusy: "skip" });
    assert.equal(skipped.busy, true);
    assert.equal(started, 1, "the second optimize must not start while the first still runs");
    native.resolve();
    await sleep(50);
    const free = await adapter.optimizeTable("agent-x", { timeoutMs: 20_000, ifBusy: "skip" });
    assert.equal(free.ok, true);
    assert.equal(started, 2);
    assert.equal(maxActive, 1);
  });

  it("optimizeFileLock: false restores the old behaviour (no lock file, foreign lock ignored)", async () => {
    const { basePath, lockPath } = makeStore();
    const foreign = liveForeignProcess();
    try {
      writeForeignLock(lockPath, { pid: foreign.pid });
      const calls = [];
      const adapter = createDbAdapter({ basePath, optimizeFileLock: false, getTable: async () => okTable(calls), logger: logs().logger });
      const result = await adapter.optimizeTable("agent-x", { timeoutMs: 20_000, ifBusy: "skip" });
      assert.equal(result.ok, true);
      assert.deepEqual(calls, ["optimize"]);
    } finally {
      foreign.stop();
    }
  });

  it("creates no lock file for a store that does not exist on disk", async () => {
    const basePath = makeTempDir("o-fl-none-");
    const calls = [];
    const adapter = createDbAdapter({ basePath, getTable: async () => okTable(calls), logger: logs().logger });
    const result = await adapter.optimizeTable("ghost", { timeoutMs: 20_000 });
    assert.equal(result.ok, true);
    assert.equal(existsSync(join(basePath, "_optimize")), false);
  });

  it("two real processes: the second one skips while the first holds the lock", async () => {
    const { basePath } = makeStore();
    const lib = new URL("../lib/optimize-file-lock.js", import.meta.url).href;
    const holder = spawn(process.execPath, ["--input-type=module", "-e", `
      import { tryAcquireOptimizeLock } from ${JSON.stringify(lib)};
      const lock = tryAcquireOptimizeLock(${JSON.stringify(basePath)}, "agent-x");
      console.log(lock.acquired ? "locked" : "denied");
      setTimeout(() => { lock.release?.(); }, 60000);
    `], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise((resolve, reject) => {
        holder.stdout.once("data", (d) => (String(d).trim() === "locked" ? resolve() : reject(new Error(String(d)))));
        holder.once("error", reject);
      });
      const calls = [];
      const adapter = createDbAdapter({ basePath, getTable: async () => okTable(calls), logger: logs().logger });
      const result = await adapter.optimizeTable("agent-x", { timeoutMs: 20_000, ifBusy: "skip" });
      assert.equal(result.foreignLock, true);
      assert.deepEqual(calls, []);
    } finally {
      // Wait for the exit so no handle in the temp dir is open while it is removed (Windows).
      const exited = holder.exitCode !== null || holder.signalCode !== null
        ? Promise.resolve() : new Promise((resolve) => holder.once("exit", resolve));
      holder.kill("SIGKILL");
      await exited;
    }
  });
});

describe("permanently refused lock file (7.25.3)", () => {
  it("reports lock-unavailable instead of a foreign holder when no lock file exists", () => {
    const { basePath, lockPath } = makeStore();
    const { log, logger } = logs();
    const denied = Object.assign(new Error("denied"), { code: "EPERM" });
    const attempt = tryAcquireOptimizeLock(basePath, "agent-x", {
      logger, platform: "win32", openSync: () => { throw denied; },
    });
    assert.equal(attempt.acquired, false);
    assert.equal(attempt.error, "lock-unavailable");
    assert.equal("holder" in attempt, false);
    assert.equal(existsSync(lockPath), false);
    assert.ok(log.debug.length > 0);
  });
});

describe("fragment compactor logging (7.25.3)", () => {
  const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
  const base = (over) => ({
    config: { fragmentThreshold: 8 },
    keepVersionsHours: 24,
    clock: () => NOW,
    timers: { setInterval: () => ({ unref() {} }), clearInterval() {} },
    ...over,
  });

  it("logs one info line per successful compaction: table, duration, fragments before/after", async () => {
    const { logger, log } = logs();
    let count = 70;
    const compactor = createFragmentCompactor(base({
      fragmentCount: async () => count,
      optimize: async () => { count = 3; return { ok: true }; },
      logger,
    }));
    await compactor.compactNow("agent-x");
    assert.equal(log.info.length, 1, log.info.join("|"));
    assert.match(log.info[0], /agent-x/);
    assert.match(log.info[0], /70/);
    assert.match(log.info[0], /\b3\b/);
    assert.match(log.info[0], /\d+ ?ms/);
    await compactor.close();
  });

  it("warns once per streak when a foreign lock makes it skip, and reports the skip reason", async () => {
    const { logger, log } = logs();
    const compactor = createFragmentCompactor(base({
      fragmentCount: async () => 70,
      optimize: async () => ({ ok: false, reason: "busy: held by another process", busy: true, foreignLock: true }),
      logger,
    }));
    const first = await compactor.compactNow("agent-x");
    assert.equal(first.action, "skipped");
    assert.equal(first.reason, "foreign-lock");
    assert.equal(log.warn.length, 1, log.warn.join("|"));
    assert.match(log.warn[0], /agent-x/);
    assert.match(log.warn[0], /another process/i);
    await compactor.compactNow("agent-x");
    assert.equal(log.warn.length, 1, "a repeated skip does not warn again");
    await compactor.close();
  });

  it("an in-process busy skip stays silent and keeps its reason", async () => {
    const { logger, log } = logs();
    const compactor = createFragmentCompactor(base({
      fragmentCount: async () => 70,
      optimize: async () => ({ ok: false, reason: "busy", busy: true }),
      logger,
    }));
    const outcome = await compactor.compactNow("agent-x");
    assert.equal(outcome.reason, "busy");
    assert.deepEqual(log.warn, []);
    await compactor.close();
  });
});

describe("scripts/maintain-lancedb.mjs respects the optimize lock (7.25.3)", () => {
  const SCRIPT = fileURLToPath(new URL("../scripts/maintain-lancedb.mjs", import.meta.url));
  const run = (base, args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, "--db-path", base, ...args], {
      env: { ...process.env, HOME: base, USERPROFILE: base },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("close", (code) => resolve({ code, out }));
  });
  const makeTable = (base, agent, count) => {
    const versions = join(base, agent, "memories.lance", "_versions");
    mkdirSync(versions, { recursive: true });
    for (let i = 0; i < count; i += 1) writeFileSync(join(versions, `${i}.manifest`), "x");
    return versions;
  };

  it("leaves a table alone while a live foreign process holds its lock, and prunes the others", async () => {
    const base = makeTempDir("o-fl-maint-");
    const locked = makeTable(base, "main", 30);
    const free = makeTable(base, "other", 30);
    const foreign = liveForeignProcess();
    try {
      writeForeignLock(join(base, "_optimize", ".locks", "main.lock"), { pid: foreign.pid });
      const { code, out } = await run(base, ["--apply", "--keep", "5"]);
      assert.equal(code, 0, out);
      assert.equal(readdirSync(locked).length, 30, `locked table untouched: ${out}`);
      assert.equal(readdirSync(free).length, 5, "the unlocked table is pruned");
      assert.match(out, /main/);
      assert.match(out, /another process|anderer Prozess/i);
      assert.ok(existsSync(join(base, "_optimize", ".locks", "main.lock")), "foreign lock stays");
      assert.equal(existsSync(join(base, "_optimize", ".locks", "other.lock")), false, "own lock released");
    } finally {
      foreign.stop();
    }
  });

  it("dry-run takes no lock and creates no lock directory", async () => {
    const base = makeTempDir("o-fl-maint-dry-");
    makeTable(base, "main", 30);
    const { code, out } = await run(base, ["--keep", "5"]);
    assert.equal(code, 0, out);
    assert.equal(existsSync(join(base, "_optimize")), false);
  });
});
