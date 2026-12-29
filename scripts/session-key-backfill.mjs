#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { renameWithWinRetry, writeFileAtomic } from "../lib/atomic-file.js";
import { releaseJobLock } from "../lib/job-lock.js";
import { resolvePromotionDbRoot } from "../lib/promoted-memory-reindex.js";
import { configuredStoreRoot, configuredWriterRoot, openclawStateDir } from "../lib/store-location.js";
import { chatContextFromSessionKey } from "../lib/recall-context.js";
import { LEXICAL_FTS_COLUMN } from "../lib/recall-lexical-arm.js";
import { isRecallEntryLive } from "../lib/recall-pipeline.js";
import { classifyCaptureSource, isBackgroundTurn } from "../lib/runtime-scheduler.js";
import { describeErrorForLog } from "../lib/safe-logging.js";
import { hostAgentId } from "../lib/featureModels.js";
import { appendDestructiveOpLog, isSafeAgentId, resolveInside, safeAgentId, safeUuid, safeUuidList, selectSafeUuids } from "../lib/sql-safety.js";
import { supersessionBackfillProgress, supersessionDirectory } from "../lib/supersession-store.js";
import { buildRunKeyMap, readRunMap, scanLegacyTrajectories } from "./lib/host-run-keys.mjs";
import { HostSqliteSnapshotError, withHostSqliteSnapshot } from "./lib/host-sqlite-snapshot.mjs";
import {
  assertGatewayStopped, assertSnapshotMatches, BackfillError, checkSearchQueries, FTS_CHECK_LIMITS, maintainTable,
  acquireMemoryBackfillDeployLock, acquireMemoryBackfillLock, mergeDataWithFullSchema, probeTerm, readConfig, selectAgents, verifiedSnapshotPath,
} from "./lib/memory-backfill.mjs";
import { detectGatewayRunning } from "./lib/gateway-process.mjs";
import { isMain } from "./lib/is-main.mjs";

const SCRIPT = "session-key-backfill";
const TABLE = "memories";
const RESET_EXIT_CODE = 3;
const VERIFY_FLAG = "--verify-table-queries";
const RESTORE = "Tabelle vor Gateway-Start aus dem Snapshot wiederherstellen";
const execFileAsync = promisify(execFile);
const READ_FIELDS = ["id", "status", "expiresAt", "sourceMessageRole", "origin", "sourceTurnId", "sessionKey", "createdAt"];
const NON_CHAT_ROUTE = /^main(?::|$)|(?:^|:)(?:inter[_-]session|acp)(?::|$)/i;
const USAGE = `node scripts/${SCRIPT}.mjs (--agent <id> | --all) [--json]
  [--openclaw-home <dir>] [--agents-dir <dir>] [--state-db <file>] [--base <dir>]
  [--run-map <tsv>] [--legacy-trajectories] [--batch-size <n>]
  [--dry-run | --apply --snapshot <dir> | --reset-supersession-progress]`;

function parseArgs(argv) {
  const options = { agents: [], batchSize: 512 };
  const pathFlags = { "--openclaw-home": "home", "--agents-dir": "agentsDir", "--state-db": "stateDb",
    "--base": "base", "--snapshot": "snapshot", "--run-map": "runMap" };
  const booleanFlags = { "--apply": "apply", "--dry-run": "dryRun", "--all": "all",
    "--json": "json", "--legacy-trajectories": "legacyTrajectories",
    "--reset-supersession-progress": "resetSupersessionProgress" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const arg = argv[++i];
      if (!arg || arg.startsWith("--")) throw new BackfillError(`${flag} needs a value`);
      return arg;
    };
    if (Object.hasOwn(pathFlags, flag)) options[pathFlags[flag]] = resolve(value());
    else if (Object.hasOwn(booleanFlags, flag)) options[booleanFlags[flag]] = true;
    else if (flag === "--agent") options.agents.push(hostAgentId(safeAgentId(value())));
    else if (flag === "--batch-size") {
      options.batchSize = Number(value());
      if (!Number.isInteger(options.batchSize) || options.batchSize < 1 || options.batchSize > 2048) {
        throw new BackfillError("--batch-size must be an integer from 1 to 2048");
      }
    } else throw new BackfillError("unknown argument");
  }
  if (Boolean(options.all) === Boolean(options.agents.length)) throw new BackfillError("select --agent <id> or --all");
  if (options.apply && options.dryRun) throw new BackfillError("--dry-run and --apply cannot be combined");
  if (options.resetSupersessionProgress && (options.apply || options.dryRun || options.snapshot)) {
    throw new BackfillError("--reset-supersession-progress cannot be combined with --apply, --dry-run or --snapshot");
  }
  if (options.apply && !options.snapshot) throw new BackfillError("--apply requires --snapshot <dir>");
  return options;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function checkedPath(path) {
  return resolveInside(dirname(path), basename(path));
}

function namedChild(base, name) {
  const path = resolveInside(base, name);
  if (path !== join(base, name)) throw new BackfillError("agent or table path aliases another directory");
  return path;
}

function increment(counts, field) {
  counts[field] = (counts[field] || 0) + 1;
}

function hasKey(row) {
  return row.sessionKey != null && row.sessionKey !== "";
}

function isLive(row, now) {
  return row.status === "active" && isRecallEntryLive(row, now);
}

function duplicateKeysById(rows) {
  const keys = new Map(), duplicates = new Map();
  for (const { id, sessionKey } of rows) {
    const key = sessionKey ?? null;
    if (duplicates.has(id)) duplicates.get(id).add(key);
    else if (keys.has(id)) duplicates.set(id, new Set([keys.get(id), key]));
    else keys.set(id, key);
  }
  return duplicates;
}

function collectCandidates(rows, report, duplicates) {
  const now = Date.now();
  return rows.filter((row) => {
    const counts = report.counts;
    if (duplicates.has(row.id)) counts.duplicateId++;
    else if (hasKey(row)) counts.existingKey++;
    else if (!["user", "assistant"].includes(row.sourceMessageRole)) counts.unsupportedRole++;
    else if (!isLive(row, now)) counts.inactive++;
    else if (typeof row.sourceTurnId !== "string" || !row.sourceTurnId.trim()) counts.noRunId++;
    else if (!selectSafeUuids([row.id]).length) counts.invalidId++;
    else {
      counts.candidates++;
      return true;
    }
    return false;
  });
}

async function readSqliteSource(path, label, wanted, field) {
  if (!path || !existsSync(path)) return { runs: new Map(), stats: { readMode: "missing" } };
  return withHostSqliteSnapshot(path, label, (db, readMode) => {
    const { runs, stats } = buildRunKeyMap({ [field]: db, wanted, allSessionKeys: true });
    return { runs, stats: { readMode, ...stats } };
  }, { copyCheckpointed: true });
}

async function readSources(options, agent, wanted) {
  const hostDir = existsSync(options.agentsDir) ? namedChild(options.agentsDir, safeAgentId(agent)) : "";
  const hasHostDir = hostDir && existsSync(hostDir);
  const agentDb = hasHostDir ? resolveInside(hostDir, "agent", "openclaw-agent.sqlite") : "";
  const stateDb = existsSync(options.stateDb) ? checkedPath(options.stateDb) : "";
  const host = await readSqliteSource(agentDb, agent, wanted, "agentDb");
  const state = await readSqliteSource(stateDb, "state", wanted, "stateDb");
  const legacy = options.legacyTrajectories && hasHostDir
    ? scanLegacyTrajectories(["sessions", "session-sqlite-import-archive"].map((dir) => resolveInside(hostDir, dir)), wanted, { strictHeaders: true })
    : null;
  return { host, state, legacy };
}

function resolveRow(hits, row, agent) {
  if (!hits.length) return { state: "noHit" };
  const hit = hits[0];
  if (hits.some(({ sessionKey }) => sessionKey !== hit.sessionKey)) return { state: "ambiguous" };
  const lower = hit.sessionKey.toLowerCase();
  const prefix = `agent:${agent.toLowerCase()}:`;
  if (!lower.startsWith(prefix)) return { state: "wrongAgent" };
  const { kind } = chatContextFromSessionKey(hit.sessionKey);
  const context = { sessionKey: hit.sessionKey };
  if (kind === "unknown" || NON_CHAT_ROUTE.test(lower.slice(prefix.length))
    || isBackgroundTurn({}, context) || classifyCaptureSource({}, context)) return { state: "nonChat" };
  if (row.origin !== (kind === "direct" ? "dm" : "group")) return { state: "originConflict" };
  return { state: "resolved", kind, hit };
}

function createdMonth(row) {
  const timestamp = Number(row.createdAt);
  return Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp < Date.UTC(10_000, 0)
    ? new Date(timestamp).toISOString().slice(0, 7)
    : "unknown";
}

function planRows(candidates, sources, runMap, report, agent) {
  const updates = [];
  for (const row of candidates) {
    const run = row.sourceTurnId.trim();
    const sqliteHits = [...(sources.host.runs.get(run) ?? []), ...(sources.state.runs.get(run) ?? [])];
    const legacyHits = sources.legacy?.runs.get(run) ?? [];
    if (!sqliteHits.length && !legacyHits.length) increment(report.noHostHitByCreatedMonth, createdMonth(row));
    const { state, kind, hit } = resolveRow([...sqliteHits, ...(runMap.get(run) ?? []), ...legacyHits], row, agent);
    report.counts[state]++;
    if (state === "noHit") increment(report.noHitByCreatedMonth, createdMonth(row));
    if (state !== "resolved") continue;
    increment(report.resolvedByMethod, hit.source);
    increment(report.resolvedByChatKind, kind);
    updates.push({ row, hit });
  }
  return updates;
}

async function runQueryWorker(agentDir, id) {
  const lance = await import("@lancedb/lancedb");
  const dir = checkedPath(agentDir);
  resolveInside(dir, `${TABLE}.lance`);
  const db = await lance.connect(dir);
  try {
    const table = await db.openTable(TABLE);
    try {
      const filter = `id IN (${safeUuidList([safeUuid(id)])})`;
      const [row] = await table.query().where(filter).select(["text", "vector"]).toArray();
      if (!row) throw new BackfillError("sample row is missing");
      const term = probeTerm(row.text);
      await checkSearchQueries(table, [term].filter(Boolean), row.vector);
      const [fts] = term ? await table.query().fullTextSearch(term, { columns: LEXICAL_FTS_COLUMN }).where(filter).limit(1).toArray() : [];
      const [vector] = await table.vectorSearch(Array.from(row.vector)).where(filter).limit(1).toArray();
      if ((term && fts?.id !== id) || vector?.id !== id || !Number.isFinite(vector._distance)) {
        throw new BackfillError("sample row is missing from full-text or vector search");
      }
    } finally {
      table.close();
    }
  } finally {
    db.close();
  }
}

async function completeWrites(context, entries) {
  const { agent, agentDir, table, checkGateway } = context;
  try {
    const ftsIndex = await maintainTable(context);
    let sample;
    for (let i = 0; i < entries.length && !sample; i += 100) {
      const ids = safeUuidList(entries.slice(i, i + 100).map(({ id }) => safeUuid(id)));
      const rows = await table.query().where(`id IN (${ids})`).select(["id", "text"]).toArray();
      sample = rows.find((row) => probeTerm(row.text));
    }
    // Without a word in any row there is no full-text query to check, the vector search is checked all the same.
    await execFileAsync(process.execPath, [fileURLToPath(import.meta.url), VERIFY_FLAG, agentDir, safeUuid((sample ?? entries[0]).id)],
      { timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
    assertGatewayStopped(checkGateway);
    return { ftsIndex, queryCheck: { ftsLimits: sample ? FTS_CHECK_LIMITS : [], vector: true } };
  } catch (error) {
    const reason = error instanceof BackfillError ? error.message : error.signal ?? error.code ?? describeErrorForLog(error);
    throw new BackfillError(`index maintenance or query check for ${agent} failed (${reason}). ${RESTORE}`);
  }
}

function jsonLines(entries) {
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

function resetErrorClass(error) {
  if (error instanceof BackfillError) return "gateway";
  const sqliteCode = error?.errcode & 0xff;
  if (sqliteCode === 5 || error?.code === "SQLITE_BUSY") return "SQLITE_BUSY";
  if (sqliteCode === 6 || error?.code === "SQLITE_LOCKED") return "SQLITE_LOCKED";
  if (["EACCES", "EPERM", "EROFS"].includes(error?.code) || [3, 8, 23].includes(sqliteCode)) return "permissions";
  return error?.code === "ERR_SQLITE_ERROR" ? "sqlite" : "Error";
}

async function resetSupersessionProgress({ agent, options, checkGateway }) {
  for (let attempt = 0; ; attempt++) {
    try {
      assertGatewayStopped(checkGateway);
      const namespaces = supersessionBackfillProgress(options.sidecarRoot, agent, { reset: true });
      return { status: namespaces ? "done" : "none", namespaces };
    } catch (error) {
      const errorClass = resetErrorClass(error);
      if (attempt === 2 || !["SQLITE_BUSY", "SQLITE_LOCKED"].includes(errorClass)) return { status: "failed", errorClass };
      await sleep(50 * (attempt + 1));
    }
  }
}

async function finishWriteAudit(context, audit, runId) {
  const supersessionReset = await resetSupersessionProgress(context);
  if (!appendDestructiveOpLog(audit.parent, {
    source: SCRIPT, agentId: context.agent, runId, result: "completed", supersessionReset, timestamp: new Date().toISOString(),
  })) throw new BackfillError("destructive-ops completion audit could not be written");
  return supersessionReset;
}

function progressAgents(options) {
  if (!options.all) return [...new Set(options.agents)];
  const dir = supersessionDirectory(options.sidecarRoot);
  if (!dir) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => /^agent-(.+)\.sqlite$/.exec(entry.name)?.[1])
    .filter(isSafeAgentId)
    .sort();
}

async function recoverAudit(context, rows, duplicates, audit) {
  if (!existsSync(audit.pending)) return null;
  let entries, runId;
  try {
    entries = readFileSync(audit.pending, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    runId = safeUuid(entries[0].runId);
  } catch {
    throw new BackfillError("pending audit is unreadable; inspect it before resuming");
  }

  const byId = new Map(rows.map((row) => [row.id, row.sessionKey ?? null]));
  const committed = [];
  const seen = new Set();
  let uncommitted = false, previousBlock = -1, previousWritten;
  for (const entry of entries) {
    const { id, oldSessionKey, sessionKey, block } = entry;
    const duplicateKeys = duplicates.get(id);
    const written = !duplicateKeys && byId.get(id) === sessionKey;
    // Older versions could plan duplicate IDs but could not merge them. Only
    // discard a duplicate entry if the old key is still present and none of
    // the copies has the planned replacement key.
    const untouched = duplicateKeys
      ? duplicateKeys.has(oldSessionKey) && !duplicateKeys.has(sessionKey)
      : byId.get(id) === oldSessionKey;
    if (entry.runId !== runId || (seen.has(id) && !duplicateKeys) || !selectSafeUuids([id]).length || !byId.has(id)
      || typeof sessionKey !== "string" || sessionKey === "" || ![null, ""].includes(oldSessionKey)
      || !Number.isInteger(block) || block < 0 || block < previousBlock || block > previousBlock + 1
      || (block === previousBlock && written !== previousWritten)
      || (written ? uncommitted : !untouched)) {
      throw new BackfillError("pending audit does not match the store; inspect it and the snapshot before resuming");
    }
    seen.add(id);
    previousBlock = block;
    previousWritten = written;
    if (written) committed.push(entry);
    else uncommitted = true;
  }

  assertGatewayStopped(context.checkGateway);
  const checks = committed.length ? await completeWrites(context, committed) : null;
  if (checks) checks.supersessionReset = await finishWriteAudit(context, audit, runId);
  const path = resolveInside(audit.dir, `${audit.prefix}.${runId}${checks ? "" : ".aborted"}.jsonl`);
  if (committed.length && uncommitted) {
    // Persist the committed prefix before removing the pending plan. If
    // interrupted between the two operations, recovery can repeat safely.
    await writeFileAtomic(path, jsonLines(committed), { mode: 0o600 });
    unlinkSync(audit.pending);
  } else {
    await renameWithWinRetry(audit.pending, path);
  }
  return checks ? { ...checks, recoveredAudit: path } : null;
}

async function applyRows(context, updates, audit) {
  const { agent, table, schema, checkGateway, options } = context;
  let version = context.version;
  const runId = randomUUID();
  const entries = updates.map(({ row, hit }, i) => ({
    id: row.id, oldSessionKey: row.sessionKey ?? null, sessionKey: hit.sessionKey,
    method: hit.method || hit.source, source: hit.source, runId, block: Math.floor(i / options.batchSize),
  }));
  assertGatewayStopped(checkGateway);
  if (await table.version() !== version) throw new BackfillError("table changed during planning; take a fresh snapshot and retry");
  await writeFileAtomic(audit.pending, jsonLines(entries), { mode: 0o600 });
  if (!appendDestructiveOpLog(audit.parent, {
    source: SCRIPT, agentId: agent, runId, result: "started", rows: entries.length,
    snapshot: options.snapshot, timestamp: new Date().toISOString(),
  })) throw new BackfillError("destructive-ops audit could not be written");

  for (let i = 0; i < entries.length; i += options.batchSize) {
    const block = entries.slice(i, i + options.batchSize);
    const data = await mergeDataWithFullSchema(table, schema, block, ["sessionKey"]);
    const now = Date.now();
    if (updates.slice(i, i + options.batchSize).some(({ row }) => !isLive(row, now))) {
      throw new BackfillError("selected rows expired during apply; take a fresh snapshot and retry");
    }
    assertGatewayStopped(checkGateway);
    if (await table.version() !== version) throw new BackfillError("table changed before the write; take a fresh snapshot and retry");
    const result = await table.mergeInsert("id").whenMatchedUpdateAll().execute(data);
    if (result.numUpdatedRows !== block.length || result.numInsertedRows || result.numDeletedRows) {
      throw new BackfillError("unexpected LanceDB merge counts; inspect the pending audit");
    }
    version = Number(result.version);
  }

  if (await table.version() !== version) throw new BackfillError("table changed before index maintenance; inspect the pending audit");
  const checks = await completeWrites(context, entries);
  const supersessionReset = await finishWriteAudit(context, audit, runId);
  const auditPath = resolveInside(audit.dir, `${audit.prefix}.${runId}.jsonl`);
  await renameWithWinRetry(audit.pending, auditPath);
  return { ...checks, written: entries.length, auditPath, supersessionReset };
}

async function runAgent({ agent, lance, options, audit, checkGateway, runMap }) {
  const agentDir = namedChild(options.base, safeAgentId(agent));
  const tableDir = existsSync(agentDir) ? namedChild(agentDir, `${TABLE}.lance`) : "";
  if (!tableDir || !existsSync(tableDir)) throw new BackfillError(`no memories table for agent ${agent}`);
  if (options.apply && readdirSync(tableDir, { recursive: true, withFileTypes: true }).some((entry) => entry.isSymbolicLink())) {
    throw new BackfillError(`memories table for ${agent} contains symbolic links omitted by the snapshot`);
  }
  const db = await lance.connect(agentDir, { readConsistencyInterval: 0 });
  try {
    const table = await db.openTable(TABLE);
    try {
      const version = await table.version();
      if (!options.apply) await table.checkout(version);
      const schema = await table.schema();
      const names = new Set(schema.fields.map(({ name }) => name));
      if (options.apply && !READ_FIELDS.every((field) => names.has(field))) {
        throw new BackfillError(`memories table for ${agent} lacks the required columns; migrate it before taking a snapshot`);
      }
      const rows = await table.query().select(READ_FIELDS.filter((field) => names.has(field))).toArray();
      const duplicates = duplicateKeysById(rows);
      const report = { agent, rows: rows.length, written: 0,
        ...(options.apply ? { supersessionReset: { status: "none", namespaces: 0 } }
          : { backfillProgressNamespaces: supersessionBackfillProgress(options.sidecarRoot, agent, { timeoutMs: 5_000 }) }), counts: {
        candidates: 0, resolved: 0, ambiguous: 0, originConflict: 0, nonChat: 0, wrongAgent: 0, noHit: 0,
        existingKey: 0, noRunId: 0, inactive: 0, unsupportedRole: 0, invalidId: 0, duplicateId: 0,
      }, resolvedByMethod: {}, resolvedByChatKind: { direct: 0, group: 0, channel: 0 },
      noHitByCreatedMonth: {}, noHostHitByCreatedMonth: {} };
      const context = { agent, agentDir, table, schema, version, Index: lance.Index, checkGateway, options };
      if (options.apply) {
        const recovered = await recoverAudit(context, rows, duplicates, audit);
        if (recovered) {
          Object.assign(report, recovered);
          context.version = await table.version();
        }
      }
      const candidates = collectCandidates(rows, report, duplicates);
      if (!candidates.length) return report;
      const wanted = new Set(candidates.map(({ sourceTurnId }) => sourceTurnId.trim()));
      const sources = await readSources(options, agent, wanted);
      report.sources = { agent: sources.host.stats, state: sources.state.stats, legacy: sources.legacy?.stats ?? null };
      const updates = planRows(candidates, sources, runMap, report, agent);
      if (options.apply && updates.length) {
        if (sources.host.stats.failedBlobs || sources.legacy?.stats.failed) {
          throw new BackfillError(`host evidence for ${agent} could not all be read; review the dry run`);
        }
        const writes = await applyRows(context, updates, audit);
        if (writes.supersessionReset.status !== "failed" && report.supersessionReset.status === "done") {
          writes.supersessionReset.status = "done";
          writes.supersessionReset.namespaces += report.supersessionReset.namespaces;
        }
        Object.assign(report, writes);
      }
      return report;
    } finally {
      table.close();
    }
  } finally {
    db.close();
  }
}

function printReport(stdout, report, json) {
  if (json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  stdout.write(`${report.mode}\n`);
  if (report.deployLock) stdout.write(`Deploy lock ${JSON.stringify(report.deployLock)}\n`);
  for (const { agent, ...details } of report.agents) {
    stdout.write(`${agent} ${JSON.stringify(details)}\n`);
  }
  if (report.recallChanges) stdout.write(`Recall ${JSON.stringify(report.recallChanges)}\n`);
}

/**
 * Run the offline session-key backfill CLI.
 * @param {string[]} argv command line options
 * @param {{stdout?: object, stderr?: object, checkGateway?: Function}} [runtime] IO and Gateway probe
 * @returns {Promise<number>} exit code
 */
export async function runCli(argv, runtime = {}) {
  const { stdout = process.stdout, stderr = process.stderr, checkGateway = detectGatewayRunning } = runtime;
  if (argv.length === 1 && argv[0] === "--help") {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`${SCRIPT}: ${error instanceof BackfillError ? error.message : "invalid arguments"}\n${USAGE}\n`);
    return 2;
  }
  let lock, deployLock;
  try {
    if (options.apply || options.resetSupersessionProgress) assertGatewayStopped(checkGateway);
    options.home = resolve(options.home || openclawStateDir());
    options.home = existsSync(options.home) ? checkedPath(options.home) : options.home;
    // A write also needs the store root, for the state of the supersession check.
    const allowInclude = Boolean(options.base) && !options.apply && !options.resetSupersessionProgress;
    const config = existsSync(options.home) || options.apply ? readConfig(options.home, options.apply, { allowInclude }) : {};
    const pluginConfig = config?.plugins?.entries?.["memory-lancedb-namespaced"]?.config ?? {};
    options.agentsDir ??= join(options.home, "agents");
    options.stateDb ??= join(options.home, "state", "openclaw.sqlite");
    options.base ??= resolvePromotionDbRoot(pluginConfig, options.home);
    if (!existsSync(options.base)) throw new BackfillError("LanceDB base directory does not exist");
    options.base = checkedPath(options.base);
    const configuredRoot = configuredStoreRoot(pluginConfig, options.home);
    const writerRoot = configuredWriterRoot(pluginConfig, options.home);
    options.sidecarRoot = writerRoot !== configuredRoot && existsSync(writerRoot) && checkedPath(writerRoot) === options.base
      ? checkedPath(configuredRoot) : options.base;
    if (options.resetSupersessionProgress) {
      const report = { mode: "reset-supersession-progress", agents: [] };
      for (const agent of progressAgents(options)) {
        report.agents.push({ agent, supersessionReset: await resetSupersessionProgress({ agent, options, checkGateway }) });
      }
      printReport(stdout, report, options.json);
      if (report.agents.some(({ supersessionReset }) => supersessionReset.status === "failed")) {
        stderr.write(`${SCRIPT}: supersession reset failed. Retry --reset-supersession-progress for the affected agents.\n`);
        return RESET_EXIT_CODE;
      }
      return 0;
    }
    if (existsSync(options.agentsDir)) options.agentsDir = checkedPath(options.agentsDir);
    const agents = selectAgents(options, stderr);
    if (!agents.length) throw new BackfillError("no per-agent memories tables found");
    const runMap = options.runMap ? readRunMap(checkedPath(options.runMap), { includeMethod: true }) : new Map();
    const storeTag = sha256(options.base).slice(0, 12);
    const parent = dirname(options.base);
    let dir;
    if (options.apply) {
      if (!existsSync(options.snapshot)) throw new BackfillError("--snapshot directory does not exist");
      const snapshot = await verifiedSnapshotPath(options);
      deployLock = acquireMemoryBackfillDeployLock(options.home);
      assertGatewayStopped(checkGateway);
      dir = resolveInside(parent, ".adaptive-learning");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      resolveInside(dir, "destructive-ops.jsonl");
      lock = acquireMemoryBackfillLock(dir, storeTag);
      await assertSnapshotMatches(options, snapshot);
    }
    const lance = await import("@lancedb/lancedb");
    const report = { mode: options.apply ? "apply" : "dry-run", agents: [], recallChanges: {
      legacyOwnerDirect: "Unkeyed DM rows counted as sameChat in a proven owner DM or eligible background turn there.",
      matchingChat: "The matching DM, group or channel now counts as sameChat, including confidential or unclassified rows subject to other recall gates.",
      foreignDirect: "A different DM (including another bot account) now counts as foreignDirect, even in the owner DM.",
      groupOrChannel: "In a different group or channel, otherGroup replaces unknown. In a DM, groupInDirect still applies.",
      foreignPolicy: "Foreign rows are downweighted and capped. Confidential or unclassified foreign rows are withheld, and foreign hits in groups/channels require LLM classification.",
    } };
    for (const agent of agents) {
      const prefix = `${SCRIPT}.${safeAgentId(agent)}.${storeTag}`;
      const audit = options.apply ? { prefix, parent, dir, pending: resolveInside(dir, `${prefix}.pending.jsonl`) } : null;
      report.agents.push(await runAgent({ agent, lance, options, audit, checkGateway, runMap }));
    }
    if (deployLock) report.deployLock = deployLock.report;
    printReport(stdout, report, options.json);
    if (report.agents.some(({ supersessionReset }) => supersessionReset?.status === "failed")) {
      stderr.write(`${SCRIPT}: data written and audit complete. Retry only --reset-supersession-progress for the affected agents.\n`);
      return RESET_EXIT_CODE;
    }
    return 0;
  } catch (error) {
    const reason = error instanceof BackfillError || error instanceof HostSqliteSnapshotError ? error.message : describeErrorForLog(error);
    stderr.write(`${SCRIPT}: ${reason}\n`);
    return 1;
  } finally {
    try {
      if (lock) releaseJobLock(lock);
    } finally {
      deployLock?.release?.();
    }
  }
}

if (isMain(import.meta.url)) {
  const [flag, ...args] = process.argv.slice(2);
  if (flag === VERIFY_FLAG) {
    try {
      await runQueryWorker(...args);
    } catch (error) {
      process.stderr.write(`${SCRIPT}: ${describeErrorForLog(error)}\n`);
      process.exitCode = 1;
    }
  } else {
    process.exitCode = await runCli(process.argv.slice(2));
  }
}
