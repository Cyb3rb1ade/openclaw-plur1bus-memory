import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJobRegistry } from "../engine/jobs/job-registry.js";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { runProactiveCheck } from "../lib/jobs/proactive-check.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

let dir;

beforeEach(() => {
  dir = makeTempDir("plur1bus-proactive-check-");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeTurns(now) {
  return [
    { id: "alpha-1", content: "alphaissue aa", createdAt: now - 24 * HOUR_MS },
    { id: "alpha-2", content: "alphaissue bb", createdAt: now - 48 * HOUR_MS },
    { id: "alpha-3", content: "alphaissue cc", createdAt: now - 72 * HOUR_MS },
    { id: "beta-1", content: "betatopic dd", createdAt: now - 25 * HOUR_MS },
    { id: "beta-2", content: "betatopic ee", createdAt: now - 49 * HOUR_MS },
    { id: "beta-3", content: "betatopic ff", createdAt: now - 73 * HOUR_MS },
    { id: "gamma-1", content: "gammawork gg", createdAt: now - 26 * HOUR_MS },
    { id: "gamma-2", content: "gammawork hh", createdAt: now - 50 * HOUR_MS },
    { id: "gamma-3", content: "gammawork ii", createdAt: now - 74 * HOUR_MS },
  ].map(turn => ({ ...turn, agentId: "agent-a", visibility: { scope: "agent_private" } }));
}

function readNudges(workspaceDir) {
  const path = join(workspaceDir, ".adaptive-learning", "proactive-nudges.json");
  return JSON.parse(readFileSync(path, "utf8")).nudges || [];
}

function readNudgesIfAny(workspaceDir) {
  return existsSync(join(workspaceDir, ".adaptive-learning", "proactive-nudges.json")) ? readNudges(workspaceDir) : [];
}

describe("runProactiveCheck", () => {
  // TZ-safety note: `now` below is a fixed UTC instant that is NOT itself
  // guaranteed to land outside quiet hours (22:00-08:00 local) in every
  // timezone — e.g. it's 05:00 in America/Los_Angeles. That's fine here
  // because every pattern in makeTurns() has no prior cooldown entry, so
  // shouldShowNudge's lastShown==null bypass short-circuits before the
  // quiet-hours check runs at all (see lib/proactive-nudge.js). If a future
  // test adds a pre-seeded cooldown for one of these keywords, pick a `now`
  // that's outside quiet hours in all timezones or pass quietHours:false
  // explicitly — do not rely on this comment alone.
  it("generates at most two nudges when three patterns are eligible on the same day", async () => {
    const now = Date.parse("2026-07-15T12:00:00Z");
    const result = await runProactiveCheck(
      { readTurns: () => makeTurns(now) },
      "agent-a",
      {
        workspaceDir: dir,
        workspaceKey: "ws-a",
        now,
        threshold: 0,
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.patternsFound, 3);
    assert.equal(result.nudgesGenerated, 2);

    const nudges = readNudges(dir);
    assert.equal(nudges.length, 2);
    assert.deepEqual(
      nudges.map((entry) => entry.keyword).sort(),
      ["alphaissue", "betatopic"],
    );
  });

  it("counts existing same-day nudges toward the day cap", async () => {
    const now = Date.parse("2026-07-15T12:00:00Z");
    const adaptiveDir = join(dir, ".adaptive-learning");
    mkdirSync(adaptiveDir, { recursive: true });
    writeFileSync(
      join(adaptiveDir, "proactive-nudges.json"),
      JSON.stringify({
        nudges: [
          {
            id: "existing-1",
            agentId: "agent-a",
            workspaceKey: "ws-a",
            keyword: "already-shown",
            text: "existing",
            score: 0.9,
            generatedAt: "2026-07-15T01:00:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    const result = await runProactiveCheck(
      { readTurns: () => makeTurns(now) },
      "agent-a",
      {
        workspaceDir: dir,
        workspaceKey: "ws-a",
        now,
        threshold: 0,
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.nudgesGenerated, 1);

    const nudges = readNudges(dir);
    assert.equal(nudges.length, 2);
    assert.equal(
      nudges.filter((entry) => entry.generatedAt.startsWith("2026-07-15")).length,
      2,
    );
  });

  it("N64-H-4: applies the quiet hours in the configured time zone", async () => {
    const now = Date.UTC(2026, 6, 15, 15); // midnight in Tokyo, noon in Rio
    const adaptiveDir = join(dir, ".adaptive-learning");
    const run = (timeZone) => runProactiveCheck({ readTurns: () => makeTurns(now) }, "agent-a", { workspaceDir: dir, workspaceKey: "ws-a", now, threshold: 0, timeZone });
    await run();
    // Every pattern was shown long ago, none today.
    const cooldownPath = join(adaptiveDir, "proactive-nudge-cooldowns.json");
    const old = Object.fromEntries(Object.keys(JSON.parse(readFileSync(cooldownPath, "utf8"))).map((key) => [key, now - 96 * 3_600_000]));
    const reset = () => {
      writeFileSync(cooldownPath, JSON.stringify(old), "utf8");
      rmSync(join(adaptiveDir, "proactive-nudges.json"), { force: true });
    };
    reset();
    const night = await run("Asia/Tokyo");
    reset();
    const noon = await run("America/Sao_Paulo");
    assert.ok(noon.nudgesGenerated > night.nudgesGenerated, `${noon.nudgesGenerated} > ${night.nudgesGenerated}`);
  });

  it("N64-H-4: the job knows a pattern again and passes the time zone of the plugin configuration", async () => {
    const now = Date.now();
    const neoRoot = join(dir, "neo");
    createNeoStore(neoRoot, "main").appendTurns(Array.from({ length: 12 }, (_, turn) => ({
      id: `alpha-${turn}`, agentId: "agent-a", visibility: { scope: "agent_private", agentId: "agent-a" }, content: "alphaissue", createdAt: now - turn * 7 * HOUR_MS,
    })));
    const adaptiveDir = join(dir, ".adaptive-learning");
    const cooldownPath = join(adaptiveDir, "proactive-nudge-cooldowns.json");
    const run = async (timezone) => {
      const logger = { info() {}, warn() {}, error() {}, debug() {} };
      const jobs = createJobRegistry({ host: { logger } });
      createPlur1busCommandRunner({
        jobs, cfg: { timezone }, neoRoot, neoEnabled: true, embeddings: { embed: async () => [1, 0] },
        host: { config: () => ({}), workspaceDir: async () => dir, logger },
        checkArgsLength: () => null, parsePlur1busArgs: () => [], formatJsonCommandResult: (value) => value,
        resolveCronMemoryContext: async ({ agentId, workspaceDir }) => ({ agentId, workspaceDir, workspaceIdentity: "ws" }), resolveRegisteredMemoryContext: async () => ({}),
        workspacePolicyGuard: { decision: () => ({ allowed: true }) }, getNeoStore: () => ({}), rememberNeoWorkspace: () => "main",
      });
      const { outcome, error, output } = await jobs.run("proactive-check", "agent-a", { trigger: "harness" });
      assert.equal(outcome, "completed", String(error));
      return output;
    };
    // The zone in which it is that hour now. The sign of Etc/GMT is reversed.
    const zoneAt = (hour) => {
      const offset = ((hour - new Date(now).getUTCHours() + 36) % 24) - 12;
      return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
    };
    assert.equal((await run()).nudgesGenerated, 1);
    const shownLongAgo = Object.fromEntries(Object.keys(JSON.parse(readFileSync(cooldownPath, "utf8"))).map((key) => [key, now - 4 * DAY_MS]));
    for (const [hour, expected] of [[2, 0], [14, 1]]) {
      writeFileSync(cooldownPath, JSON.stringify(shownLongAgo), "utf8");
      rmSync(join(adaptiveDir, "proactive-nudges.json"), { force: true });
      assert.equal((await run(zoneAt(hour))).nudgesGenerated, expected, `${hour}:00`);
    }
  });

  it("N65-H-3 knows a topic by its messages when a new one changes its name", async () => {
    const now = Date.parse("2026-07-15T12:00:00Z");
    const vectors = { bill: [1, 0, 0], trip: [0, 1, 0], half: [0.7, 0, 0.72] };
    // The most central message names the topic: every "bill" message sits a little beside it, the one added last does not.
    const embedFn = (text) => {
      const [topic, side] = text.split(" ");
      const angle = Number(side) * 2 * Math.PI / 6;
      return side === "middle" ? vectors[topic] : vectors[topic].map((value, axis) => value + [0, 0.3 * Math.cos(angle), 0.3 * Math.sin(angle)][axis]);
    };
    const turn = (content, hours) => ({ id: content, content, createdAt: now - hours * HOUR_MS, agentId: "agent-a", visibility: { scope: "agent_private" } });
    const run = async (turns, at) => {
      const before = readNudgesIfAny(dir).length;
      await runProactiveCheck({ readTurns: () => turns }, "agent-a", { workspaceDir: dir, workspaceKey: "ws-a", now: at, threshold: 0, embedFn, timeZone: "Etc/UTC" });
      return readNudgesIfAny(dir).slice(before).map(({ keyword }) => keyword.split(" ")[0]);
    };
    const bill = [0, 1, 2, 3, 4, 5].map((side) => turn(`bill ${side}`, 1 + 25 * side));
    const grown = [...bill, turn("bill middle", -1)];
    const trip = [turn("trip 0", 3), turn("trip 1", 30), turn("trip 2", 55)];
    assert.deepEqual(await run(bill, now), ["bill"]);
    assert.notEqual(readNudgesIfAny(dir)[0].keyword, "bill middle");
    assert.deepEqual(await run(grown, now + 2 * HOUR_MS), [], "the same topic under a new name is still in its cooldown");
    assert.deepEqual(await run([...grown, ...trip], now + 2 * HOUR_MS), ["trip"], "a topic of other messages is new");
    assert.deepEqual(await run(grown, now + 36 * HOUR_MS), [], "it is known in the quiet hours as well");
    assert.deepEqual(await run(grown, now + 48 * HOUR_MS), ["bill"], "it comes back after the cooldown");
    // One entry may stand for two topics that were one before.
    const parts = [...bill.slice(0, 3), ...bill.slice(3).map((entry) => ({ ...entry, content: entry.content.replace("bill", "half") }))];
    assert.deepEqual(await run(parts, now + 49 * HOUR_MS), []);
  });

  it("N65-H-3 keeps the entry small and reads entries of earlier versions", async () => {
    const now = Date.parse("2026-07-15T12:00:00Z");
    const turns = Array.from({ length: 60 }, (_, index) => ({ id: `turn-${index}`, content: "bill", createdAt: now - (60 - index) * 3 * HOUR_MS, agentId: "agent-a", visibility: { scope: "agent_private" } }));
    const path = join(dir, ".adaptive-learning", "proactive-nudges.json");
    mkdirSync(join(dir, ".adaptive-learning"), { recursive: true });
    writeFileSync(path, JSON.stringify({ nudges: [{ id: "old", agentId: "agent-a", workspaceKey: "ws-a", keyword: "other", generatedAt: new Date(now - HOUR_MS).toISOString() }] }), "utf8");
    const result = await runProactiveCheck({ readTurns: () => turns }, "agent-a", { workspaceDir: dir, workspaceKey: "ws-a", now, threshold: 0, embedFn: () => [1, 0] });
    assert.equal(result.nudgesGenerated, 1);
    const [old, added] = readNudges(dir);
    assert.equal(old.keyword, "other");
    assert.equal(added.turnIds.length, 20);
    assert.equal(added.turnIds.at(-1), "turn-59");
  });

  it("N26-2-8 fails closed without overwriting corrupt cooldown or nudge state files", async () => {
    const now = Date.parse("2026-07-15T12:00:00Z");
    const adaptiveDir = join(dir, ".adaptive-learning");
    mkdirSync(adaptiveDir, { recursive: true });
    const cooldownPath = join(adaptiveDir, "proactive-nudge-cooldowns.json");
    const nudgePath = join(adaptiveDir, "proactive-nudges.json");
    const corruptCooldown = "{not valid json";
    writeFileSync(cooldownPath, corruptCooldown, "utf8");
    const warnings = [];
    const res1 = await runProactiveCheck(
      { readTurns: () => makeTurns(now) },
      "agent-a",
      { workspaceDir: dir, workspaceKey: "ws-a", now, threshold: 0, logger: { info() {}, warn: (m) => warnings.push(String(m)) } },
    );
    assert.equal(res1.ok, false);
    assert.equal(res1.reason, "corrupt_state");
    assert.equal(readFileSync(cooldownPath, "utf8"), corruptCooldown, "corrupt cooldown file must not be overwritten");
    assert.ok(warnings.length > 0 && !warnings.join("\n").includes(dir));

    writeFileSync(cooldownPath, "{}", "utf8");
    const corruptNudges = JSON.stringify({ nudges: "not-an-array" });
    writeFileSync(nudgePath, corruptNudges, "utf8");
    const res2 = await runProactiveCheck(
      { readTurns: () => makeTurns(now) },
      "agent-a",
      { workspaceDir: dir, workspaceKey: "ws-a", now, threshold: 0, logger: { info() {}, warn: (m) => warnings.push(String(m)) } },
    );
    assert.equal(res2.ok, false);
    assert.equal(res2.reason, "corrupt_state");
    assert.equal(readFileSync(nudgePath, "utf8"), corruptNudges, "corrupt nudge file must not be overwritten");
  });
});
