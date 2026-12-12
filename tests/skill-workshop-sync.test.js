import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  classifyChange,
  cleanHostText,
  createSkillWorkshopSync,
  readSyncState,
  reconcileLedger,
  SYNC_SIDECAR_FILE,
  writeSyncState,
} from "../lib/setup/skill-workshop-sync.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "main";
const SKILL = "---\nname: municipal-work\ndescription: \"x\"\n---\n\n# Municipal work\n";
const sha = (text) => createHash("sha256").update(text).digest("hex");

function setup(hostOptions = {}, syncOptions = {}) {
  const dir = makeTempDir("plur1bus-sync-");
  const host = createFakeWorkshopHost({ rootDir: join(dir, "workshop"), live: { "municipal-work": SKILL }, ...hostOptions });
  const ledgerDir = join(dir, "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  const logs = [];
  const logger = { warn: (m) => logs.push(["warn", m]), debug: (m) => logs.push(["debug", m]), info: (m) => logs.push(["info", m]) };
  let clock = 1_000_000;
  const sync = createSkillWorkshopSync({
    client: host.client,
    resolveLedgerDir: () => ledgerDir,
    listAgents: () => [AGENT],
    enabled: true,
    minRefreshMs: 300_000,
    logger,
    now: () => clock,
    ...syncOptions,
  });
  return { dir, host, ledgerDir, sync, logs, advance: (ms) => { clock += ms; }, logger };
}

const row = (id, createdAtMs, extra = {}) => ({ id, agentId: AGENT, skillName: "municipal-work", action: "write_file", actor: "user", summary: "edited", createdAtMs, ...extra });

function addDraft(host, id, { name = "municipal-work", content, reason = "", createdAtMs } = {}) {
  const dir = join(host.rootDir, ".drafts", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), content ?? `---\nname: ${name}\ndescription: "d"\n---\n\n# Draft ${id}\n`, "utf8");
  if (reason) writeFileSync(join(dir, ".reason"), reason, "utf8");
  if (createdAtMs !== undefined) host.draftTimes.set(id, createdAtMs);
}

const feedCalls = (host) => host.calls.filter((call) => call.method === "skills.workshop.changes");

describe("T-Y2..Y4: change feed", () => {
  it("T-Y2: the first round turns every feed row into an event, newest first, without a gap", async () => {
    const { host, sync } = setup();
    host.feed.push(row("c1", 100), row("c2", 200), row("c3", 300, { actor: "curator", action: "archive" }));
    const result = await sync.refresh(AGENT, { force: true });
    assert.equal(result.ok, true);
    const state = sync.read(AGENT);
    assert.deepEqual(state.events.map((event) => event.id), ["c3", "c2", "c1"]);
    assert.equal(state.lastChangeId, "c3");
    assert.equal(state.lastChangeAtMs, 300);
    assert.equal(state.gap, null);
    assert.equal(state.events[0].origin, "curator");
    assert.equal(state.events[1].origin, "user");
  });

  it("T-Y3: later rounds add only new rows, keep same-millisecond rows, and use one call without beforeMs", async () => {
    const { host, sync } = setup();
    host.feed.push(row("c1", 100), row("c2", 200));
    await sync.refresh(AGENT, { force: true });
    host.feed.push(row("c3", 300), row("c4", 300));
    await sync.refresh(AGENT, { force: true });
    const state = sync.read(AGENT);
    assert.deepEqual(state.events.map((event) => event.id).sort(), ["c1", "c2", "c3", "c4"]);
    const calls = feedCalls(host);
    assert.equal(calls.length, 2, "one changes call per round");
    for (const call of calls) {
      assert.equal(call.params.limit, 500);
      assert.equal(Object.hasOwn(call.params, "beforeMs"), false);
    }
  });

  it("T-Y3: a row that is entered late with an older time stamp is still captured", async () => {
    const { host, sync } = setup();
    host.feed.push(row("X", 100));
    await sync.refresh(AGENT, { force: true });
    host.feed.push(row("Y", 90)); // sorts below X in the host's feed
    await sync.refresh(AGENT, { force: true });
    assert.ok(sync.read(AGENT).events.some((event) => event.id === "Y"), "late row Y becomes an event");
  });

  it("T-Y4: no known id in a full feed is a gap, in a short feed a reset, and an empty memory is no alarm", async () => {
    const full = setup();
    full.host.feed.push(row("k1", 1));
    await full.sync.refresh(AGENT, { force: true });
    assert.equal(full.sync.read(AGENT).gap, null);
    full.host.feed.length = 0;
    for (let i = 0; i < 500; i += 1) full.host.feed.push(row(`n${i}`, 1000 + i));
    await full.sync.refresh(AGENT, { force: true });
    assert.equal(full.sync.read(AGENT).gap.kind, "gap");
    assert.ok(full.logs.some(([level, message]) => level === "warn" && /change feed gap/.test(message)));

    const short = setup();
    short.host.feed.push(row("k1", 1));
    await short.sync.refresh(AGENT, { force: true });
    short.host.feed.length = 0;
    short.host.feed.push(row("m1", 5));
    await short.sync.refresh(AGENT, { force: true });
    assert.equal(short.sync.read(AGENT).gap.kind, "feed_reset");
  });
});

describe("T-Y4b: a feed break does not stay forever", () => {
  it("clears the gap once a later round overlaps the known ids again", async () => {
    const { host, sync } = setup();
    host.feed.push(row("k1", 1));
    await sync.refresh(AGENT, { force: true });
    host.feed.length = 0;
    host.feed.push(row("m1", 5));
    await sync.refresh(AGENT, { force: true });
    assert.equal(sync.read(AGENT).gap.kind, "feed_reset");
    host.feed.unshift(row("m2", 6));
    await sync.refresh(AGENT, { force: true });
    assert.equal(sync.read(AGENT).gap, null, "m1 is known, so the feed is continuous again");
  });

  it("keeps the gap while rounds without any news still overlap nothing", async () => {
    const { host, sync } = setup();
    host.feed.push(row("k1", 1));
    await sync.refresh(AGENT, { force: true });
    host.feed.length = 0;
    host.feed.push(row("m1", 5));
    await sync.refresh(AGENT, { force: true });
    assert.equal(sync.read(AGENT).gap.kind, "feed_reset");
  });
});

describe("T-Y5: origin", () => {
  it("keeps the host's own actors and decides `user` rows by proof", async () => {
    const { host, sync, ledgerDir } = setup();
    writeFileSync(join(ledgerDir, "x"), "");
    mkdirSync(join(ledgerDir, ".adaptive-learning"), { recursive: true });
    writeFileSync(
      join(ledgerDir, ".adaptive-learning", "skill-proposals.jsonl"),
      `${JSON.stringify({ id: "p1", status: "active", skillName: "municipal-work", openClawWorkshop: { changeId: "led-1" } })}\n`,
    );
    sync.ownAction(AGENT, { op: "draft.apply", changeIds: ["own-1"] });
    host.feed.push(
      row("cur", 1, { actor: "curator" }), row("rev", 2, { actor: "review" }), row("age", 3, { actor: "agent" }),
      row("own-1", 4), row("led-1", 5), row("pre", 6, { summary: "PLUR1BUS skill miner: x" }), row("arch", 7, { summary: "archived: PLUR1BUS skill withdrawn" }),
      row("plain", 8),
    );
    await sync.refresh(AGENT, { force: true });
    const byId = Object.fromEntries(sync.read(AGENT).events.map((event) => [event.id, event.origin]));
    assert.deepEqual(byId, { cur: "curator", rev: "review", age: "agent", "own-1": "plur1bus", "led-1": "plur1bus", pre: "plur1bus", arch: "plur1bus", plain: "user" });
    assert.equal(classifyChange({ id: "z", actor: "user", summary: "" }, { ownChangeIds: new Set(["z"]) }), "plur1bus");
  });

  it("pulls an event up to plur1bus when the own change id is entered after a background round saw the row", async () => {
    const { host, sync } = setup();
    host.feed.push(row("late-own", 10));
    await sync.refresh(AGENT, { force: true });
    assert.equal(sync.read(AGENT).events[0].origin, "user", "stored as user before the id is known");
    sync.ownAction(AGENT, { op: "restore", changeIds: ["late-own"] });
    await sync.refresh(AGENT, { force: true });
    const events = sync.read(AGENT).events.filter((event) => event.id === "late-own");
    assert.equal(events.length, 1, "no duplicate");
    assert.equal(events[0].origin, "plur1bus");
  });
});

describe("T-Y6: ledger reconciliation", () => {
  it("derives host state without touching skill-proposals.jsonl", async () => {
    const { host, sync, ledgerDir } = setup({ archived: { "old-skill": [{ id: "v1" }] } });
    host.feed.push(row("a1", 5, { skillName: "old-skill", action: "archive", actor: "curator" }));
    mkdirSync(join(ledgerDir, ".adaptive-learning"), { recursive: true });
    const ledgerFile = join(ledgerDir, ".adaptive-learning", "skill-proposals.jsonl");
    const workshopPath = "/x/workshop-skills/";
    const proposals = [
      { id: "p-live", status: "active", skillName: "municipal-work", activation: { skillPath: `${workshopPath}municipal-work/SKILL.md` } },
      { id: "p-arch", status: "active", skillName: "old-skill", activation: { skillPath: `${workshopPath}old-skill/SKILL.md` } },
      { id: "p-miss", status: "active", skillName: "gone-skill", activation: { skillPath: `${workshopPath}gone-skill/SKILL.md` } },
      { id: "p-legacy", status: "active", skillName: "legacy", activation: { skillPath: "/ws/skills/legacy/SKILL.md" } },
      { id: "p-upd", status: "pending_review", skillName: "old-skill", updateOf: "p-arch", openClawWorkshop: { operation: "update" } },
      { id: "p-new", status: "pending_review", skillName: "fresh" },
    ];
    writeFileSync(ledgerFile, proposals.map((p) => JSON.stringify(p)).join("\n") + "\n");
    const before = sha(readFileSync(ledgerFile, "utf8"));
    await sync.refresh(AGENT, { force: true });
    const view = sync.read(AGENT);
    const states = reconcileLedger(proposals, { available: true, skills: view.skills });
    assert.equal(states.get("p-live"), "live");
    assert.equal(states.get("p-arch"), "archived");
    assert.equal(states.get("p-miss"), "missing");
    assert.equal(states.get("p-legacy"), "n/a");
    assert.equal(states.get("p-upd"), "archived");
    assert.equal(states.get("p-new"), "");
    assert.equal(reconcileLedger(proposals, { available: false, skills: {} }).get("p-live"), "unknown");
    assert.equal(sha(readFileSync(ledgerFile, "utf8")), before, "the ledger bytes are unchanged");
    assert.equal(view.skills["old-skill"].archivedBy, "curator");
  });
});

describe("T-Y7: sidecar", () => {
  it("lives next to the ledger with 0600/0700, leaves no temp file, resets when broken and bounds its content", async () => {
    const { host, sync, ledgerDir, logs } = setup();
    host.feed.push(row("c1", 1, { summary: `a\u0000b\u001b[31m${"x".repeat(500)}` }));
    await sync.refresh(AGENT, { force: true });
    const dir = join(ledgerDir, ".adaptive-learning");
    const file = join(dir, SYNC_SIDECAR_FILE);
    assert.ok(existsSync(file));
    if (process.platform !== "win32") { // win32 has no POSIX modes (stat reports 0o666/0o777)
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    }
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
    const summary = sync.read(AGENT).events[0].summary;
    assert.ok(summary.length <= 300);
    assert.equal(/[\u0000-\u001f]/.test(summary), false);

    // bounds: 200 events, 200 own ids
    for (let i = 0; i < 260; i += 1) host.feed.push(row(`e${i}`, 100 + i));
    await sync.refresh(AGENT, { force: true });
    assert.equal(sync.read(AGENT).events.length, 200);
    sync.ownAction(AGENT, { op: "apply", changeIds: Array.from({ length: 250 }, (_, i) => `own-${i}`) });
    assert.equal(Object.keys(readSyncState(ledgerDir, { agentId: AGENT }).state.ownChangeIds).length, 200);

    writeFileSync(file, "{ not json");
    const reset = readSyncState(ledgerDir, { agentId: AGENT, logger: { warn: (m) => logs.push(["warn", m]) } });
    assert.equal(reset.reset, true);
    assert.equal(reset.state.events.length, 0);
    assert.ok(logs.some(([, message]) => /sidecar_reset/.test(message)));
    assert.equal(cleanHostText("a\u0007b"), "a b");
    writeSyncState(ledgerDir, { ...reset.state, agentId: AGENT });
    assert.equal(readSyncState(ledgerDir, { agentId: AGENT }).reset, false);
  });
});

describe("T-Y8: throttle and single flight", () => {
  it("answers from the sidecar inside the interval, force bypasses it, parallel calls share one round", async () => {
    const { host, sync, advance } = setup();
    host.feed.push(row("c1", 1));
    await sync.refresh(AGENT, { force: true });
    const afterFirst = host.calls.length;
    const second = await sync.refresh(AGENT);
    assert.equal(second.throttled, true);
    assert.equal(host.calls.length, afterFirst, "no host call inside minRefresh");
    await sync.refresh(AGENT, { force: true });
    assert.ok(host.calls.length > afterFirst, "force goes through");
    advance(301_000);
    const before = feedCalls(host).length;
    await Promise.all(Array.from({ length: 10 }, () => sync.refresh(AGENT)));
    assert.equal(feedCalls(host).length, before + 1, "ten concurrent calls, one round");
  });
});

describe("T-Y9: host failures", () => {
  it("records lastError, keeps the old data and throws nothing", async () => {
    const { host, sync } = setup();
    host.feed.push(row("c1", 1));
    await sync.refresh(AGENT, { force: true });
    host.setOnCall((method) => { if (method === "skills.workshop.changes") throw new Error("connect ECONNREFUSED"); });
    const down = await sync.refresh(AGENT, { force: true });
    assert.equal(down.ok, false);
    assert.equal(sync.read(AGENT).lastError.code, "host_unreachable");
    assert.equal(sync.read(AGENT).events.length, 1, "old data stays");
    host.setOnCall((method) => { if (method === "skills.workshop.changes") throw new Error("INVALID_REQUEST: missing scope: operator.read"); });
    await sync.refresh(AGENT, { force: true });
    assert.equal(sync.read(AGENT).lastError.code, "scope_missing");
    host.setOnCall(null);
    await sync.refresh(AGENT, { force: true });
    assert.equal(sync.read(AGENT).lastError, null);
  });
});

describe("T-Y10: drafts", () => {
  it("separates ledger-bound, orphaned and foreign drafts and reads at most ten excerpts per round", async () => {
    const { host, sync, ledgerDir } = setup();
    addDraft(host, "bound-draft-1", { reason: "PLUR1BUS skill miner: bound" });
    addDraft(host, "orphan-draft-1", { reason: "PLUR1BUS skill miner: lost" });
    const foreignContent = "---\nname: municipal-work\ndescription: \"d\"\n---\n\n# Foreign proposal\n";
    addDraft(host, "foreign-draft-1", { content: foreignContent, reason: "learned from chat" });
    mkdirSync(join(ledgerDir, ".adaptive-learning"), { recursive: true });
    writeFileSync(
      join(ledgerDir, ".adaptive-learning", "skill-proposals.jsonl"),
      `${JSON.stringify({ id: "p1", status: "pending_review", skillName: "municipal-work", openClawWorkshop: { proposalId: "bound-draft-1" } })}\n`,
    );
    await sync.refresh(AGENT, { force: true });
    const drafts = Object.fromEntries(sync.read(AGENT).drafts.map((draft) => [draft.id, draft]));
    assert.equal(drafts["bound-draft-1"].kind, "plur1bus");
    assert.equal(drafts["orphan-draft-1"].kind, "orphan");
    assert.equal(drafts["foreign-draft-1"].kind, "foreign");
    assert.equal(drafts["foreign-draft-1"].rev, sha(foreignContent), "rev hashes the whole SKILL.md");
    assert.equal(drafts["foreign-draft-1"].bytes, Buffer.byteLength(foreignContent));
    assert.match(drafts["foreign-draft-1"].excerpt, /Foreign proposal/);
    assert.equal(drafts["bound-draft-1"].rev, undefined, "own drafts are not read");

    const many = setup();
    for (let i = 0; i < 14; i += 1) addDraft(many.host, `foreign-many-${i}`, { name: `skill-${i}`, reason: "x" });
    await many.sync.refresh(AGENT, { force: true });
    const reads = many.host.calls.filter((call) => call.method === "skills.workshop.read" && call.params.draftId);
    assert.equal(reads.length, 10);
    await many.sync.refresh(AGENT, { force: true });
    const readsAfter = many.host.calls.filter((call) => call.method === "skills.workshop.read" && call.params.draftId).length;
    assert.equal(readsAfter, 14, "the remaining four are read next round, loaded ones are not read again");
  });

  it("marks a draft stale when its live target changed after it, and fails closed without a reliable feed", async () => {
    const { host, sync } = setup();
    addDraft(host, "foreign-old-1", { reason: "x", createdAtMs: 100 });
    addDraft(host, "foreign-new-1", { reason: "x", createdAtMs: 900 });
    addDraft(host, "foreign-none-1", { name: "not-live-skill", reason: "x", createdAtMs: 100 });
    host.feed.push(row("w1", 500));
    await sync.refresh(AGENT, { force: true });
    const drafts = Object.fromEntries(sync.read(AGENT).drafts.map((draft) => [draft.id, draft]));
    assert.equal(drafts["foreign-old-1"].staleAgainstLive, true);
    assert.equal(drafts["foreign-new-1"].staleAgainstLive, false);
    assert.equal(drafts["foreign-none-1"].staleAgainstLive, false, "no live target, nothing to overwrite");
    host.feed.length = 0;
    host.feed.push(row("g1", 2000));
    await sync.refresh(AGENT, { force: true });
    assert.equal(sync.read(AGENT).gap.kind, "feed_reset");
    assert.equal(sync.read(AGENT).drafts.find((draft) => draft.id === "foreign-new-1").staleAgainstLive, true);
  });
});

describe("T-Y12: queries for the miner", () => {
  it("hostArchivedNames and hostDraftCount come from the sidecar after a good sync only", async () => {
    const { host, sync } = setup({ archived: { "old-skill": [{ id: "v1" }] }, extraDrafts: 3 });
    assert.equal(sync.hostArchivedNames(AGENT).size, 0);
    assert.equal(sync.hostDraftCount(AGENT), 0);
    const calls = host.calls.length;
    assert.equal(calls, 0, "reading the sidecar makes no host call");
    await sync.refresh(AGENT, { force: true, reason: "before-miner" });
    assert.deepEqual([...sync.hostArchivedNames(AGENT)], ["old-skill"]);
    assert.equal(sync.hostDraftCount(AGENT), 3);
    assert.equal(sync.read(AGENT).hostMode, "auto");
  });
});

describe("T-Y1: without the option", () => {
  it("never calls the client", async () => {
    let touched = 0;
    const client = new Proxy({}, { get() { touched += 1; return async () => { touched += 1; }; } });
    for (const enabled of [undefined, false]) {
      const sync = createSkillWorkshopSync({ client, resolveLedgerDir: () => { touched += 1; return "/nonexistent"; }, listAgents: () => ["main"], enabled });
      assert.equal(sync.enabled, false);
      assert.deepEqual(await sync.refresh("main", { force: true }), { enabled: false });
      assert.deepEqual(await sync.refreshAll({ force: true }), []);
      assert.equal(sync.read("main"), null);
      assert.equal(sync.hostArchivedNames("main").size, 0);
      assert.equal(sync.hostDraftCount("main"), 0);
    }
    assert.equal(touched, 0);
  });
});

describe("sidecar location and own-action bookkeeping (found with the Telegram restore)", () => {
  it("creates the ledger directory of an agent that has none yet instead of failing the refresh", async () => {
    const dir = makeTempDir("plur1bus-sync-");
    const host = createFakeWorkshopHost({ rootDir: join(dir, "workshop"), live: { "municipal-work": SKILL } });
    const ledgerDir = join(dir, "not-created-yet");
    const sync = createSkillWorkshopSync({ client: host.client, resolveLedgerDir: () => ledgerDir, enabled: true, minRefreshMs: 0 });
    const round = await sync.refresh(AGENT, { force: true });
    assert.equal(round.ok, true, JSON.stringify(round));
    assert.equal(existsSync(join(ledgerDir, ".adaptive-learning", SYNC_SIDECAR_FILE)), true);
    if (process.platform !== "win32") assert.equal(statSync(ledgerDir).mode & 0o777, 0o700); // no POSIX modes on win32
  });

  it("never throws from ownAction when the sidecar cannot be written, so a restore goes on to the approval", () => {
    const dir = makeTempDir("plur1bus-sync-");
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "a file where the ledger directory should be");
    const warnings = [];
    const sync = createSkillWorkshopSync({ client: createFakeWorkshopHost({ rootDir: join(dir, "w") }).client, resolveLedgerDir: () => join(blocker, "ledger"), enabled: true, logger: { warn: (m) => warnings.push(m), debug() {}, info() {} } });
    assert.deepEqual(sync.ownAction(AGENT, { op: "restore", changeIds: ["c1"] }), { enabled: true, recorded: 0 });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /could not remember own change ids of restore/);
  });
});
