import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { zstdCompressSync } from "node:zlib";

import * as lance from "@lancedb/lancedb";
import { buildLexicalFtsIndex } from "../lib/recall-lexical-arm.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { scanLegacyTrajectories } from "../scripts/lib/host-run-keys.mjs";
import { createSnapshot } from "../lib/snapshot/store-snapshot.js";
import { runCli } from "../scripts/session-key-backfill.mjs";
import { makeTempDir } from "./helpers/temp-dir.js";

const flockAvailable = process.platform !== "win32" && spawnSync("flock", ["--version"], { stdio: "ignore" }).status === 0;
if (!flockAvailable) {
  // Isolated fixtures can exercise the write path using the caller-lock declaration.
  process.env.PLUR1BUS_DEPLOY_LOCK_HELD = "1";
}

const DIRECT = "agent:main:telegram:default:direct:100012345";
const GROUP = "agent:main:telegram:group:-100054321:topic:7";
const CHANNEL = "agent:main:discord:channel:100012345";
const STOPPED = () => ({ running: false, systemd: "inactive", unreadable: 0 });

function row(run, extra = {}) {
  return {
    id: randomUUID(), origin: "dm", sourceMessageRole: "user", sourceTurnId: run,
    sessionKey: "", status: "active", expiresAt: 0n,
    text: `calibration fixture ${run}`, vector: [0.25, 0.75],
    createdAt: BigInt(Date.UTC(2026, 8, 17)), updatedAt: BigInt(Date.UTC(2026, 8, 22)),
    validFrom: 1_600_000_000_000n, validUntil: 1_700_000_000_000n,
    sentinel: [9007199254740993n, null, -9007199254740995n], ...extra,
  };
}

async function setup(rows, t, withIndex = false) {
  const home = makeTempDir("session-key-backfill-");
  const base = join(home, "memory", "lancedb-namespaced");
  const agentDir = join(base, "main");
  const agentsDir = join(home, "custom agents");
  const transcriptDir = join(agentsDir, "main", "agent");
  const audit = join(home, "memory", ".adaptive-learning");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(join(home, "openclaw.json"), "{}");
  const db = await lance.connect(agentDir);
  const table = await db.createTable("memories", rows);
  if (withIndex) await buildLexicalFtsIndex(table, { Index: lance.Index });
  table.close();
  db.close();
  const host = new DatabaseSync(join(transcriptDir, "openclaw-agent.sqlite"));
  t.after(() => host.close());
  host.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE session_windows (session_id TEXT, session_key TEXT);
    CREATE TABLE session_nodes (current_session_id TEXT, session_key TEXT);
    CREATE TABLE transcript_events (session_id TEXT, event_json TEXT, event_zstd BLOB);
    CREATE TABLE trajectory_runtime_events (session_id TEXT, run_id TEXT);
    CREATE TABLE message_tool_run_outcomes (run_id TEXT, session_key TEXT);`);
  [["dm", DIRECT], ["group", GROUP], ["channel", CHANNEL], ["cron", "agent:main:cron:test:direct:peer"],
    ["wrong", "agent:other:telegram:direct:peer"]].forEach((pair) => host.prepare("INSERT INTO session_windows VALUES (?, ?)").run(...pair));
  return { home, base, agentsDir, agentDir, audit, host };
}

function event(host, session, run, compressed = false) {
  const json = JSON.stringify({ message: { __openclaw: { runId: run } } });
  host.prepare("INSERT INTO transcript_events VALUES (?, ?, ?)").run(session, compressed ? null : json,
    compressed ? zstdCompressSync(Buffer.from(json)) : null);
}

function hashes(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      if (process.platform === "win32" && entry.name.startsWith("openclaw-agent.sqlite")) {
        if (entry.name.endsWith("-shm")) return [path];
        const { size, mtimeNs } = statSync(path, { bigint: true });
        return [path, String(size), String(mtimeNs)];
      }
      return [path, createHash("sha256").update(readFileSync(path)).digest("hex")];
    }).sort();
}

async function cli(f, args = [], overrides = {}) {
  let out = "", error = "";
  const code = await runCli(["--openclaw-home", f.home, "--agents-dir", f.agentsDir, "--base", f.base, "--json",
    ...args], { stdout: { write: (text) => { out += text; } }, stderr: { write: (text) => { error += text; } },
    checkGateway: STOPPED, ...overrides });
  return { code, error, out, report: out ? JSON.parse(out).agents[0] : null };
}

async function inspect(f, query) {
  const db = await lance.connect(f.agentDir);
  try {
    const table = await db.openTable("memories");
    try {
      return await query(table);
    } finally {
      table.close();
    }
  } finally {
    db.close();
  }
}

function snapshot(f) {
  return createSnapshot({ stateDir: f.home, baseDbPath: f.base });
}

test("dry run classifies evidence, conflicts and missing host data without changing files", { timeout: 120_000 }, async (t) => {
  const rows = [
    row("plain"), row("compressed", { origin: "group", sourceMessageRole: "assistant" }),
    row("trajectory", { origin: "group" }), row("ambiguous"), row("mapDisagrees", { origin: "group" }),
    row("nodeDisagrees"), row("archiveDisagrees"), row("origin"), row("cron"), row("probe"), row("heartbeat"), row("wrong"), row("mapped"), row("absent"),
    row("plain", { sessionKey: GROUP }), row(""), row("plain", { status: "deleted" }),
    row("plain", { expiresAt: 1n }), row("plain", { sourceMessageRole: "tool" }),
  ];
  const f = await setup(rows, t);
  for (const [session, run] of [["dm", "plain"], ["dm", "ambiguous"], ["dm", "nodeDisagrees"],
    ["group", "mapDisagrees"], ["archive-conflict", "archiveDisagrees"], ["group", "origin"], ["cron", "cron"], ["wrong", "wrong"]]) event(f.host, session, run);
  event(f.host, "group", "compressed", true);
  const addOutcome = f.host.prepare("INSERT INTO message_tool_run_outcomes VALUES (?, ?)");
  addOutcome.run("probe", "agent:main:internal-session-effects:direct:peer");
  addOutcome.run("heartbeat", "agent:main:telegram:direct:peer:heartbeat:run:x");
  f.host.exec("INSERT INTO trajectory_runtime_events VALUES ('channel', 'trajectory')");
  f.host.prepare("INSERT INTO session_nodes VALUES (?, ?)").run("dm-conflict", GROUP);
  f.host.prepare("INSERT INTO session_windows VALUES (?, ?)").run("dm-conflict", DIRECT);
  event(f.host, "dm-conflict", "nodeDisagrees");
  f.host.prepare("INSERT INTO message_tool_run_outcomes VALUES (?, ?)").run("ambiguous", GROUP);
  f.host.exec("CREATE TABLE session_transcript_archives (session_id TEXT, session_key TEXT)");
  f.host.prepare("INSERT INTO session_windows VALUES (?, ?)").run("archive-conflict", DIRECT);
  f.host.prepare("INSERT INTO session_transcript_archives VALUES (?, ?)").run("archive-conflict", GROUP);
  const map = join(f.home, "run-map.tsv");
  writeFileSync(map, `runId\tsessionKey\tmethod\nmapped\t${DIRECT}\tmanual-export\nmapDisagrees\t${CHANNEL}\n`);
  const before = hashes(f.home);
  const run = await cli(f, ["--all", "--run-map", map]);
  assert.equal(run.code, 0, run.error);
  assert.deepEqual(run.report.counts, {
    candidates: 14, resolved: 4, ambiguous: 4, originConflict: 1, nonChat: 3, wrongAgent: 1,
    noHit: 1, existingKey: 1, noRunId: 1, inactive: 2, unsupportedRole: 1, invalidId: 0, duplicateId: 0,
  });
  assert.deepEqual(run.report.resolvedByMethod, { "transcript-events": 2, "trajectory-runtime": 1, "run-map": 1 });
  assert.deepEqual(run.report.resolvedByChatKind, { direct: 2, group: 1, channel: 1 });
  assert.deepEqual(run.report.noHitByCreatedMonth, { "2026-09": 1 });
  assert.equal(run.report.sources.agent.readMode, "wal-backup");
  assert.doesNotMatch(run.out, /100012345|100054321|calibration fixture|manual-export/);
  assert.deepEqual(hashes(f.home), before);
});

test("snapshot and stopped gateway gate apply, and a committed block resumes without rewriting it", { timeout: 240_000 }, async (t) => {
  const first = row("first");
  const second = row("second", { origin: "group" });
  const retained = row("retained", { sessionKey: CHANNEL });
  const f = await setup([first, second, retained], t, true);
  event(f.host, "dm", "first");
  event(f.host, "group", "second");
  event(f.host, "group", "retained");
  const missing = await cli(f, ["--agent", "main", "--apply"]);
  assert.match(missing.error, /--apply requires --snapshot/);
  const stoppedSnapshot = (await snapshot(f)).dir;
  const apply = (dir) => ["--agent", "main", "--apply", "--snapshot", dir, "--batch-size", "1"];
  const running = await cli(f, apply(stoppedSnapshot), { checkGateway: () => ({ ...STOPPED(), running: true }) });
  assert.match(running.error, /cannot be proved stopped/);
  const unknown = await cli(f, apply(stoppedSnapshot), { checkGateway: () => ({ ...STOPPED(), unreadable: 1 }) });
  assert.match(unknown.error, /cannot be proved stopped/);

  let pendingChecks = 0;
  const interrupted = await cli(f, apply(stoppedSnapshot), {
    checkGateway: () => {
      if (existsSync(f.audit) && readdirSync(f.audit).some((name) => name.endsWith(".pending.jsonl"))) pendingChecks++;
      return { ...STOPPED(), running: pendingChecks >= 2 };
    },
  });
  assert.equal(interrupted.code, 1);
  assert.match(interrupted.error, /gateway/);
  assert.equal(readdirSync(f.audit).filter((name) => name.endsWith(".pending.jsonl")).length, 1);
  const readRows = () => inspect(f, async (table) => (await table.query().toArray()).map((entry) => ({
    ...entry, vector: Array.from(entry.vector), sentinel: Array.from(entry.sentinel),
  })));
  assert.equal((await readRows()).filter(({ sessionKey }) => sessionKey).length, 2);
  const stale = await cli(f, apply(stoppedSnapshot));
  assert.match(stale.error, /snapshot differs/);
  const resumed = await cli(f, apply((await snapshot(f)).dir));
  assert.equal(resumed.code, 0, resumed.error);
  assert.equal(resumed.report.written, 1);
  assert.ok(resumed.report.recoveredAudit);
  assert.deepEqual(resumed.report.queryCheck, { ftsLimits: [30, 100], vector: true });
  const byId = new Map((await readRows()).map((entry) => [entry.id, entry]));
  assert.deepEqual(byId.get(first.id), { ...first, sessionKey: DIRECT });
  assert.deepEqual(byId.get(second.id), { ...second, sessionKey: GROUP });
  assert.deepEqual(byId.get(retained.id), retained);
  const logs = readdirSync(f.audit).filter((name) => /^session-key-backfill\.main\..*\.jsonl$/.test(name));
  assert.equal(logs.length, 2);
  const entries = logs.map((name) => JSON.parse(readFileSync(join(f.audit, name), "utf8")));
  assert.deepEqual(new Map(entries.map(({ id, oldSessionKey, sessionKey, method }) => [id, [oldSessionKey, sessionKey, method]])),
    new Map([[first.id, ["", DIRECT, "transcript-events"]], [second.id, ["", GROUP, "transcript-events"]]]));
  assert.ok(entries.every((entry) => !JSON.stringify(entry).includes("calibration fixture")));
  const hits = await inspect(f, (table) => table.query().fullTextSearch("calibration").limit(100).toArray());
  assert.deepEqual(new Set(hits.map(({ id }) => id)), new Set(byId.keys()));
  const fresh = (await snapshot(f)).dir;
  const before = hashes(f.home);
  const retry = await cli(f, apply(fresh));
  assert.equal(retry.code, 0, retry.error);
  assert.equal(retry.report.written, 0);
  assert.deepEqual(hashes(f.home), before);
});

test("uses a checkpointed state database, legacy trajectories and the TSV method in the audit", { timeout: 120_000 }, async (t) => {
  const fromState = row("run-state", { sessionKey: null });
  const fromLegacy = row("run-legacy", { origin: "group" });
  const fromMap = row("run-map");
  const conflictingTopic = row("run-topic", { origin: "group" });
  const f = await setup([fromLegacy, fromState, fromMap, conflictingTopic], t);
  const statePath = join(f.home, "host state.sqlite");
  const state = new DatabaseSync(statePath);
  try {
    state.exec("CREATE TABLE audit_events (run_id TEXT, session_key TEXT)");
    const add = state.prepare("INSERT INTO audit_events VALUES (?, ?)");
    add.run(fromState.sourceTurnId, DIRECT);
    add.run(conflictingTopic.sourceTurnId, GROUP.replace(":topic:7", ""));
  } finally {
    state.close();
  }
  event(f.host, "group", conflictingTopic.sourceTurnId);
  const legacyDir = join(f.agentsDir, "main", "session-sqlite-import-archive");
  mkdirSync(legacyDir);
  writeFileSync(join(legacyDir, "fixture.trajectory.jsonl"), JSON.stringify({
    traceSchema: "openclaw-trajectory", type: "session.started",
    runId: fromLegacy.sourceTurnId, sessionKey: GROUP,
  }) + "\n" + JSON.stringify({
    traceSchema: "openclaw-trajectory", type: "tool.result",
    runId: fromMap.sourceTurnId, data: { sessionKey: GROUP },
  }) + "\n");
  const mapPath = join(f.home, "operator.tsv");
  writeFileSync(mapPath, `${fromMap.sourceTurnId}\t${DIRECT}\tverified-export\n`);
  const flags = ["--agent", "main", "--legacy-trajectories", "--state-db", statePath, "--run-map", mapPath];
  const before = hashes(f.home);
  const dryRun = await cli(f, flags);
  assert.equal(dryRun.code, 0, dryRun.error);
  assert.equal(dryRun.report.sources.state.readMode, "sqlite-backup");
  assert.deepEqual(dryRun.report.resolvedByMethod, { "state-events": 1, "legacy-trajectory": 1, "run-map": 1 });
  assert.equal(dryRun.report.counts.ambiguous, 1);
  assert.deepEqual(dryRun.report.noHostHitByCreatedMonth, { "2026-09": 1 });
  assert.doesNotMatch(dryRun.out, /verified-export|100012345|100054321/);
  assert.deepEqual(hashes(f.home), before);
  const applied = await cli(f, [...flags, "--apply", "--snapshot", (await snapshot(f)).dir]);
  assert.equal(applied.code, 0, applied.error);
  assert.equal(applied.report.written, 3);
  assert.equal(applied.report.ftsIndex, "text_idx");
  const entries = readFileSync(applied.report.auditPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const mapEntry = entries.find(({ id }) => id === fromMap.id);
  assert.equal(mapEntry.method, "verified-export");
  assert.equal(mapEntry.source, "run-map");
  assert.equal(entries.find(({ id }) => id === fromState.id).oldSessionKey, null);
  const rows = await inspect(f, (table) => table.query().select(["id", "sessionKey"]).toArray());
  assert.equal(rows.find(({ id }) => id === conflictingTopic.id).sessionKey, "");
});

test("rejects an explicit agent directory alias despite a matching snapshot", { timeout: 120_000 }, async (t) => {
  const memory = row("aliased");
  const f = await setup([memory], t);
  event(f.host, "dm", memory.sourceTurnId);
  const other = join(f.base, "other");
  renameSync(f.agentDir, other);
  symlinkSync(other, f.agentDir, "junction");
  const before = hashes(other);
  const result = await cli(f, ["--agent", "main", "--apply", "--snapshot", (await snapshot(f)).dir]);
  assert.equal(result.code, 1);
  assert.match(result.error, /path aliases another directory/);
  assert.deepEqual(hashes(other), before);
});

test("N56-A-15 a config with $include needs --base, and a write the complete file", async (t) => {
  const f = await setup([row("one")], t);
  writeFileSync(join(f.home, "openclaw.json"), JSON.stringify({ plugins: { $include: "./plugins.json" } }));
  let error = "";
  const io = { stdout: { write() {} }, stderr: { write: (text) => { error += text; } }, checkGateway: STOPPED };
  assert.equal(await runCli(["--openclaw-home", f.home, "--agent", "main"], io), 1);
  assert.match(error, /uses \$include at plugins,/);
  assert.equal((await cli(f, ["--agent", "main"])).code, 0);
  const write = await cli(f, ["--agent", "main", "--reset-supersession-progress"]);
  assert.match(write.error, /uses \$include at plugins,/);
});

test("apply skips every row with a duplicate ID and resets all of the agent's backfill namespaces", async (t) => {
  const unique = row("unique");
  const duplicate = row("duplicate");
  const twin = row("twin", { id: duplicate.id, sessionKey: CHANNEL });
  const f = await setup([duplicate, twin, unique], t);
  // Like the Gateway, store the sidecars at the configured root, outside the writer namespace.
  const sidecarRoot = join(f.home, "memory");
  writeFileSync(join(f.home, "openclaw.json"), JSON.stringify({ plugins: { entries: {
    "memory-lancedb-namespaced": { config: {
      baseDbPath: sidecarRoot, namespaces: { activeWriteNamespace: "lancedb-namespaced" },
    } },
  } } }));
  const verdict = { relation: "UNABHÄNGIG", confidence: 1 };
  const store = openSupersessionStore(sidecarRoot, "main", { write: true });
  for (const namespace of ["old", "lancedb-namespaced"]) {
    store.saveBackfill(namespace, { anchor: { createdAt: 456, id: "" }, oldestAt: 100, cursor: { createdAt: 123 }, done: true }, "chunk");
    store.checkpoint(namespace, { createdAt: 456, id: "" });
    store.record(namespace, duplicate, unique, verdict, "test-model", 789);
  }
  store.close();
  event(f.host, "dm", "duplicate");
  event(f.host, "dm", "unique");
  const dry = await cli(f, ["--agent", "main"]);
  assert.equal(dry.code, 0, dry.error);
  assert.equal(dry.report.counts.duplicateId, 2);
  assert.equal(dry.report.backfillProgressNamespaces, 2);
  assert.equal(dry.report.counts.resolved, 1);
  // Older builds could leave a pending plan after reaching a duplicate ID.
  mkdirSync(f.audit);
  const runId = randomUUID();
  // The script hashes the resolved store path (macOS temp directories are symlinks).
  const prefix = `session-key-backfill.main.${createHash("sha256").update(realpathSync(f.base)).digest("hex").slice(0, 12)}`;
  writeFileSync(join(f.audit, `${prefix}.pending.jsonl`), JSON.stringify({
    id: duplicate.id, oldSessionKey: "", sessionKey: DIRECT, runId, block: 0,
  }) + "\n");
  const applied = await cli(f, ["--agent", "main", "--apply", "--snapshot", (await snapshot(f)).dir]);
  assert.equal(applied.code, 0, applied.error);
  assert.equal(applied.report.counts.duplicateId, 2);
  assert.equal(applied.report.written, 1);
  assert.deepEqual(applied.report.supersessionReset, { status: "done", namespaces: 2 });
  assert.ok(existsSync(join(f.audit, `${prefix}.${runId}.aborted.jsonl`)));
  assert.match(readFileSync(join(f.audit, "destructive-ops.jsonl"), "utf8"), /"supersessionReset":\{"status":"done","namespaces":2\}/);
  const rows = await inspect(f, (table) => table.query().select(["id", "sessionKey"]).toArray());
  assert.deepEqual(rows.filter(({ id }) => id === duplicate.id).map(({ sessionKey }) => sessionKey).sort(), ["", CHANNEL]);
  const after = openSupersessionStore(sidecarRoot, "main");
  try {
    for (const namespace of ["old", "lancedb-namespaced"]) {
      assert.deepEqual(after.backfill(namespace), {
        anchor: { createdAt: 456, id: "" }, oldestAt: 100, cursor: null, checkedRows: 0, eligibleRows: 0, done: false,
      });
      assert.equal(after.processedChunk(namespace, "chunk", true), false);
      assert.equal(after.cursor(namespace).createdAt, 456);
      assert.equal(after.hasJudgment(namespace, duplicate, unique), true);
    }
  } finally {
    after.close();
  }
  assert.equal((await cli(f, ["--agent", "main"])).report.backfillProgressNamespaces, 0);
});

test("Neo follows an external trajectory link while session-key apply counts and skips it",
  { skip: process.platform === "win32" && "File symlinks require Windows Developer Mode or elevated privileges" }, async (t) => {
    const linked = row("linked");
    const direct = row("direct");
    const f = await setup([linked, direct], t);
    event(f.host, "dm", "direct");
    const dir = join(f.agentsDir, "main", "sessions");
    mkdirSync(dir);
    const target = join(f.home, "target.jsonl");
    writeFileSync(target, JSON.stringify({ traceSchema: "openclaw-trajectory", runId: "linked", sessionKey: DIRECT }) + "\n");
    symlinkSync(target, join(dir, "linked.trajectory.jsonl"));
    assert.equal(scanLegacyTrajectories([dir], new Set(["linked"])).runs.get("linked")?.[0]?.sessionKey, DIRECT);
    const result = await cli(f, ["--all", "--legacy-trajectories", "--apply", "--snapshot", (await snapshot(f)).dir]);
    assert.equal(result.code, 0, result.error);
    assert.equal(result.report.sources.legacy.skipped, 1);
    assert.equal(result.report.sources.legacy.failed, 0);
    assert.equal(result.report.written, 1);
  });

test("session-key apply holds the deploy flock during every write and releases it afterwards",
  { skip: !flockAvailable && "flock is unavailable on this host" }, async (t) => {
    const f = await setup([row("direct")], t);
    event(f.host, "dm", "direct");
    mkdirSync(join(f.home, ".locks"));
    const lockPath = join(f.home, ".locks", "plur1bus-deploy.lock");
    const probe = () => spawnSync("flock", ["-xn", lockPath, process.execPath, "-e", ""], { stdio: "ignore" }).status;
    const checks = [];
    const result = await cli(f, ["--all", "--apply", "--snapshot", (await snapshot(f)).dir], {
      checkGateway: () => { checks.push(probe()); return STOPPED(); },
    });
    assert.equal(result.code, 0, result.error);
    assert.equal(JSON.parse(result.out).deployLock.held, true);
    assert.deepEqual(checks.slice(1), Array(checks.length - 1).fill(1));
    assert.equal(probe(), 0);
  });

test("session-key apply trusts a declared caller-held deploy lock and leaves it held",
  { skip: !flockAvailable && "flock is unavailable on this host" }, async (t) => {
    const f = await setup([row("direct")], t);
    event(f.host, "dm", "direct");
    mkdirSync(join(f.home, ".locks"));
    const path = join(f.home, ".locks", "plur1bus-deploy.lock");
    const fd = openSync(path, "a");
    const previous = process.env.PLUR1BUS_DEPLOY_LOCK_HELD;
    try {
      assert.equal(spawnSync("flock", ["-xn", "3"], { stdio: ["ignore", "ignore", "ignore", fd] }).status, 0);
      process.env.PLUR1BUS_DEPLOY_LOCK_HELD = "1";
      const result = await cli(f, ["--all", "--apply", "--snapshot", (await snapshot(f)).dir]);
      assert.equal(result.code, 0, result.error);
      assert.equal(JSON.parse(result.out).deployLock, "held-by-caller");
      assert.equal(result.report.written, 1);
      assert.equal(spawnSync("flock", ["-xn", path, process.execPath, "-e", ""], { stdio: "ignore" }).status, 1);
    } finally {
      closeSync(fd);
      if (previous === undefined) delete process.env.PLUR1BUS_DEPLOY_LOCK_HELD;
      else process.env.PLUR1BUS_DEPLOY_LOCK_HELD = previous;
    }
  });

test("deploy flock contention and missing flock fail before any backfill write",
  { skip: process.platform === "win32" && "The flock stub requires a POSIX shell" }, async (t) => {
    const f = await setup([row("direct")], t);
    const bin = join(f.home, "bin");
    mkdirSync(bin);
    const flock = join(bin, "flock");
    const before = (await snapshot(f)).dir;
    const previous = process.env.PATH;
    const lockHeld = process.env.PLUR1BUS_DEPLOY_LOCK_HELD;
    try {
      process.env.PATH = bin;
      delete process.env.PLUR1BUS_DEPLOY_LOCK_HELD;
      const apply = () => cli(f, ["--all", "--apply", "--snapshot", before]);
      let result = await apply();
      assert.equal(result.code, 1);
      assert.match(result.error, /flock is unavailable.*PLUR1BUS_DEPLOY_LOCK_HELD=1/);
      assert.equal(existsSync(f.audit), false);
      writeFileSync(flock, '#!/bin/sh\n[ "$1" = --version ] && exit 0\n[ "$1" = -x ] && [ "$2" = -w ] && [ "$4" = -E ] && [ "$6" = 3 ] || exit 99\nexit "$5"\n', { mode: 0o700 });
      result = await apply();
      assert.equal(result.code, 1);
      assert.match(result.error, /deploy lock is busy.*PLUR1BUS_DEPLOY_LOCK_HELD=1/);
      assert.equal(existsSync(f.audit), false);
      assert.equal((await inspect(f, table => table.query().toArray()))[0].sessionKey, "");
    } finally {
      process.env.PATH = previous;
      if (lockHeld !== undefined) process.env.PLUR1BUS_DEPLOY_LOCK_HELD = lockHeld;
    }
  });

test("a busy supersession reset finishes the write audit and can be retried alone", async (t) => {
  const f = await setup([row("direct")], t);
  event(f.host, "dm", "direct");
  const sidecar = openSupersessionStore(f.base, "main", { write: true });
  const point = { createdAt: 456, id: "" };
  sidecar.checkpoint("", point);
  sidecar.saveBackfill("", { anchor: point, oldestAt: 100, cursor: point, done: true });
  const pathname = sidecar.path;
  sidecar.close();

  const busy = new DatabaseSync(pathname);
  busy.exec("BEGIN IMMEDIATE");
  try {
    const result = await cli(f, ["--all", "--apply", "--snapshot", (await snapshot(f)).dir]);
    assert.equal(result.code, 3, result.error);
    assert.deepEqual(result.report.supersessionReset, { status: "failed", errorClass: "SQLITE_BUSY" });
    assert.match(result.error, /data written.*--reset-supersession-progress/);
    assert.equal(result.report.written, 1);
    assert.ok(existsSync(result.report.auditPath));
    assert.ok(!readdirSync(f.audit).some(name => name.endsWith(".pending.jsonl")));
    assert.match(readFileSync(join(f.audit, "destructive-ops.jsonl"), "utf8"), /"result":"completed","supersessionReset":\{"status":"failed","errorClass":"SQLITE_BUSY"\}/);
    assert.equal((await inspect(f, table => table.query().toArray()))[0].sessionKey, DIRECT);
  } finally {
    busy.close();
  }

  const before = hashes(f.agentDir);
  const auditBefore = hashes(f.audit);
  const reset = ["--reset-supersession-progress", "--all"];
  const denied = await cli(f, reset, { checkGateway: () => ({ ...STOPPED(), running: true }) });
  assert.equal(denied.code, 1);
  assert.match(denied.error, /gateway/);

  const transient = new DatabaseSync(pathname);
  transient.exec("DROP TABLE scan_failures; BEGIN IMMEDIATE");
  const timer = setTimeout(() => transient.exec("ROLLBACK"), 25);
  try {
    const result = await cli(f, reset);
    assert.equal(result.code, 0, result.error);
    assert.deepEqual(result.report.supersessionReset, { status: "done", namespaces: 1 });
    assert.equal(transient.prepare("SELECT name FROM sqlite_schema WHERE name = 'scan_failures'").get(), undefined);
  } finally {
    clearTimeout(timer);
    transient.close();
  }
  assert.deepEqual(hashes(f.agentDir), before);
  assert.deepEqual(hashes(f.audit), auditBefore);
  assert.deepEqual((await cli(f, ["--reset-supersession-progress", "--agent", "main"])).report.supersessionReset, { status: "none", namespaces: 0 });
  const progress = openSupersessionStore(f.base, "main");
  try {
    assert.equal(progress.backfill("").cursor, null);
    assert.equal(progress.cursor("").createdAt, point.createdAt);
  } finally {
    progress.close();
  }
});

// The index leaves out words of 40 bytes and more, and holds a Hindi word with its vowel signs in one piece.
for (const [name, text, ftsLimits] of [
  ["a commit hash", `${"0123abcdef".repeat(4)} is deployed`, [30, 100]],
  ["a long word with umlauts", `${"ü".repeat(20)} heute`, [30, 100]],
  ["a word with vowel signs", "की बात", [30, 100]],
  ["no word at all", "\u{1F600}\u{1F600} !", []],
]) test(`N65-A-4 the query check passes for a text that starts with ${name}`, { timeout: 120_000 }, async (t) => {
  const f = await setup([row("plain", { text })], t, true);
  event(f.host, "dm", "plain");
  const applied = await cli(f, ["--agent", "main", "--apply", "--snapshot", (await snapshot(f)).dir]);
  assert.equal(applied.code, 0, applied.error);
  assert.equal(applied.report.written, 1);
  assert.deepEqual(applied.report.queryCheck, { ftsLimits, vector: true });
});
