import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createStubHost } from "../lib/host-services.js";
import { createNeoStore, turnEventsFromMessages } from "../lib/neo-arch.js";
import { mutationAudit } from "../lib/sql-safety.js";
import { writeLightDreamToVault } from "../lib/dreaming/light-dream.js";
import { createEpisode, writeEpisodeToVault } from "../lib/episodes.js";
import { writeConsolidationReport } from "../lib/jobs/consolidation-report.js";
import { archiveMemories } from "../lib/garbage-collector.js";
import { withMemoryWriteLock } from "../lib/memory-write-lock.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const id = "11111111-1111-4111-8111-111111111111";

test("N28-2-1/4/5: reject links within the workspace before writing", { skip: process.platform === "win32" && "Windows may require privileges to create symbolic links" }, () => {
  const ws = makeTempDir("vault-");
  const other = join(ws, "other");
  mkdirSync(other);
  symlinkSync(other, join(ws, "memory"));
  assert.ok(writeLightDreamToVault({ dreamId: id }, ws).error);
  assert.ok(writeEpisodeToVault(createEpisode([{ content: "ok" }], { location: "group" }), ws).error);
  assert.ok(writeConsolidationReport({}, ws).error);
  assert.deepEqual(readdirSync(other), []);
});

test("N28-2-2/6: resume an audit after supersession, keep the embedding path out of chat", async () => {
  const baseDbPath = makeTempDir("db-");
  const workspaceDir = makeTempDir("ws-");
  const ctx = { agentId: "main", workspaceDir, userId: "u", chatId: "c", chatKind: "private" };
  const store = createNeoStore(join(baseDbPath, "_neo"), workspaceDir);
  const dir = join(workspaceDir, ".adaptive-learning");
  const log = join(dir, "destructive-ops.jsonl");
  mkdirSync(log, { recursive: true });
  writeFileSync(join(dir, "conflict-resolved.jsonl"), JSON.stringify({
    original: { existingMemoryId: id }, mergedText: "updated", recommendation: "apply_via_safe_reconsolidation",
  }) + "\n");
  const audit = mutationAudit(baseDbPath, workspaceDir, ctx, "plur1bus_curation", ["conflict", id, "updated"]);
  assert.equal(audit.finish({ event: "curation.conflict_apply", recordId: id }), false);
  rmdirSync(log);
  let tokens = ["curation", "apply-conflict", id];
  const card = { id, agentId: "main", scope: "agent-private", status: "superseded" };
  const run = createPlur1busCommandRunner({
    baseDbPath, cfg: {}, host: createStubHost(), checkArgsLength: () => null,
    parsePlur1busArgs: () => tokens, getNeoStore: () => store,
    knownPlur1busActions: new Set(["embeddings", "curation"]), obsidianActionNames: new Set(),
    resolveRegisteredMemoryContext: () => ctx, resolveCommandLocale: () => ({ lang: "en" }),
    checkAuth: () => null, isDestructiveAction: () => true,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    commandOption: () => "", formatJsonCommandResult: value => value,
    pool: { withAuthoritativeReadDb: (_, fn) => fn({ init() {}, getById: () => card }) },
  });
  assert.deepEqual(await run(ctx), { ok: true, recovered: true });
  assert.equal(JSON.parse(readFileSync(log, "utf8")).recordId, id);
  assert.equal((await run(ctx)).reason, "not_found");
  tokens = ["embeddings"];
  const result = await run(ctx);
  assert.deepEqual([result.pending, result.deferred], [0, 0]);
  assert.equal("queuePath" in result, false);
});

test("N28-2-3: GC checks under the write lock and counts only settled writes", async () => {
  const archive = join(makeTempDir("gc-"), "archive");
  const row = { id, status: "active" };
  let operation = "inPlace";
  const db = {
    writeKey: () => "gc:test",
    getById: () => ({ ...row }),
    update() { throw new TimeoutError("MemoryDB.update." + operation + ":" + id, 1, Promise.resolve()); },
  };
  const gate = Promise.withResolvers();
  const prior = withMemoryWriteLock(["gc:test"], async () => { await gate.promise; row.status = "deleted"; });
  const queued = archiveMemories(db, [id], archive);
  gate.resolve();
  await prior;
  assert.equal((await queued).skipped, 1);
  assert.deepEqual(readdirSync(archive), []);
  row.status = "active";
  assert.equal((await archiveMemories(db, [id], archive)).archived, 1);
  if (process.platform !== "win32") {
    assert.equal(statSync(archive).mode & 0o777, 0o700);
    assert.equal(statSync(join(archive, readdirSync(archive)[0])).mode & 0o777, 0o600);
  }
  operation = "query";
  assert.equal((await archiveMemories(db, [id], archive)).skipped, 1);
});

test("N28-2-4: preserve other episodes and edited cards, exclude confidential and private turns", () => {
  const ws = makeTempDir("episodes-");
  const episode = title => createEpisode([{ content: "ok", createdAt: "2026-01-01" }], { title, location: "group" });
  const first = episode("first");
  const a = writeEpisodeToVault(first, ws);
  const b = writeEpisodeToVault(episode("second"), ws);
  const before = readFileSync(b.path);
  const next = writeEpisodeToVault({ ...first, title: "second" }, ws, { replacePath: a.path });
  assert.equal(next.replaced, true);
  assert.deepEqual(readFileSync(b.path), before);
  writeFileSync(next.path, "edited");
  assert.equal(writeEpisodeToVault(first, ws, { replacePath: next.path }).replaced, false);
  assert.equal(readFileSync(next.path, "utf8"), "edited");
  assert.equal(writeEpisodeToVault({ ...first, summary: "Mein Passwort lautet geheim12345." }, ws).reason, "confidential");
  assert.equal(writeEpisodeToVault({ ...first, visibility: { scope: "user" } }, ws).written, false);
});

test("N55-C-9: a group conversation gets its episode card, a direct one does not", () => {
  const write = (sessionKey, text) => {
    const turns = turnEventsFromMessages([
      { role: "user", content: text, timestamp: "2026-01-01T10:00:00Z" },
      { role: "assistant", content: "Der Termin steht im Kalender.", timestamp: "2026-01-01T10:01:00Z" },
    ], { workspaceKey: "main", agentId: "main", sessionKey });
    return writeEpisodeToVault(createEpisode(turns, { sessionKey }), makeTempDir("episode-scope-"));
  };
  assert.equal(write("agent:main:telegram:group:-100200", "Wir treffen uns am Freitag.").written, true);
  assert.equal(write("agent:main:telegram:group:-100200", "Mein Passwort lautet geheim12345.").written, false);
  assert.equal(write("agent:main:discord:channel:77", "Wir treffen uns am Freitag.").written, true);
  // dmScope main and per-peer name no channel; an unreadable key proves nothing.
  for (const sessionKey of ["agent:main:telegram:direct:42", "agent:main:main", "agent:main:direct:42", "agent:main:telegram:group:direct:42:topic:", "session-1"]) {
    assert.equal(write(sessionKey, "Wir treffen uns am Freitag.").reason, "scope_disallowed", sessionKey);
  }
});

test("N62-B-5: the weekly report adds up every counter, not only the actions", () => {
  const ws = makeTempDir("reports-");
  const run = (compaction, conflictResolution) =>
    writeConsolidationReport({ compaction, conflictResolution }, ws, { now: "2026-01-01" });
  run({ compacted: 5, deleted: 3, merged: 2, candidates: 40 }, { resolved: 1, uncertain: 4 });
  const { path } = run({ compacted: 1, deleted: 1, merged: 0, candidates: 30 }, { resolved: 2, uncertain: 0 });
  const body = readFileSync(path, "utf8");
  for (const line of ["compacted: 6", "deleted: 4", "merged: 2", "conflicts_resolved: 3", "conflicts_uncertain: 4",
    "- **Kandidaten:** 30", "- **Gelöscht (Duplikate):** 4", "- **Gemerged:** 2", "- **Aufgelöst:** 3", "- **Unsicher:** 4"]) {
    assert.ok(body.split("\n").includes(line), line);
  }
});

test("N28-2-5: weekly totals survive updates, edited reports survive reruns", () => {
  const ws = makeTempDir("reports-");
  const run = () => writeConsolidationReport({ compaction: { compacted: 2 } }, ws, { now: "2026-01-01" });
  mkdirSync(join(ws, ".adaptive-learning"));
  writeFileSync(join(ws, ".adaptive-learning", "conflict-resolved.jsonl"),
    JSON.stringify({ resolvedAt: "2026-01-01", reason: "private" }));
  const { path } = run();
  assert.equal(run().written, true);
  const body = readFileSync(path, "utf8");
  assert.match(body, /compacted: 4/);
  assert.doesNotMatch(body, /private/);
  writeFileSync(path, body + "edited");
  assert.equal(run().written, false);
  assert.equal(readFileSync(path, "utf8"), body + "edited");
});
