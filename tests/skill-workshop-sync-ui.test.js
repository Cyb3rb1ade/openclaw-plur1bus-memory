import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { projectSkillWorkshop } from "../lib/control-plane-projection.js";
import { runSkillMiner } from "../lib/jobs/skill-miner.js";
import { loadEngineConfigSchema } from "../engine/config/engine-config-schema.js";
import { collectSkillWorkshopProposals } from "../lib/setup/skill-workshop-dashboard.js";
import { createSkillWorkshopSync } from "../lib/setup/skill-workshop-sync.js";
import { renderSkillHostStatus } from "../lib/telegram-commands/skill-commands.js";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const PID = "11111111-1111-4111-8111-111111111111";

describe("T-Y1: no extra host calls without the option", () => {
  it("a miner run that publishes uses only the calls it used before: no feed, no extra list", async () => {
    const dir = makeTempDir("y1-");
    const host = createFakeWorkshopHost({ rootDir: makeTempDir("fw-"), live: {} });
    const now = Date.now();
    const rows = [0, 1].map((i) => ({ id: `m-${i}`, text: "Always verify weekly releases", category: "workspace_rule", origin: "dm", epistemicStatus: "corroborated", retrievalCount: 2, createdAt: now, status: "active" }));
    const db = { async init() {}, table: { query() { return { limit() { return this; }, async toArray() { return rows; } }; } } };
    const result = await runSkillMiner(db, "main", {
      workspaceDir: dir, workspaceKey: "w", cutoffState: { ok: true, since: 0, legacyOpen: true }, requireSkillWorkshop: true,
      skillWorkshop: host.client, llmCfg: { model: "t" },
      callLlm: async () => JSON.stringify({ skillName: "verify-releases", skillTitle: "V", description: "d", instructions: "Run it.", benefit: "b", examples: ["x"], confidence: 0.9, category: "workflow" }),
    });
    assert.equal(result.proposalsCreated, 1);
    assert.equal(host.count("changes"), 0);
    assert.deepEqual(host.methods(), ["list", "read"], "create costs list + read(draft), exactly as before");
  });

  it("the dashboard collector adds neither host data nor host state without the sync", () => {
    const dir = makeTempDir("y1-");
    mkdirSync(join(dir, ".adaptive-learning"), { recursive: true });
    appendFileSync(join(dir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({ id: PID, status: "pending_review", skillName: "x", agentId: "main" })}\n`);
    const collected = collectSkillWorkshopProposals({ agents: [{ agentId: "main", ledgerDirs: [dir] }] });
    const agent = collected.workspaces[0].agents[0];
    assert.equal(Object.hasOwn(agent, "host"), false);
    assert.equal(Object.hasOwn(agent.proposals[0], "hostState"), false);
    const projected = projectSkillWorkshop(collected);
    assert.equal(Object.hasOwn(projected, "hostSync"), false);
    assert.equal(Object.hasOwn(projected.workspaces[0].agents[0], "host"), false);
    assert.deepEqual(Object.keys(projected.workspaces[0].agents[0].proposals[0]).filter((key) => /host|restorable|targetArchived|autoApply/.test(key)), []);
  });

  it("the sync module is not part of the module graph of the miner or the collector", () => {
    for (const file of ["lib/jobs/skill-miner.js", "lib/setup/skill-workshop-dashboard.js", "lib/setup/skill-workshop-host-actions.js"]) {
      assert.equal(/skill-workshop-sync/.test(readFileSync(new URL(`../${file}`, import.meta.url), "utf8")), false, file);
    }
    const engine = readFileSync(new URL("../engine/create-engine.js", import.meta.url), "utf8");
    assert.equal(/^import .*skill-workshop-sync/m.test(engine), false, "only a dynamic import()");
    assert.match(engine, /import\("\.\.\/lib\/setup\/skill-workshop-sync\.js"\)/);
  });
});

describe("T-Y19: projection", () => {
  it("drops unknown fields, bounds text, closes the enums and caps the lists", () => {
    const events = Array.from({ length: 80 }, (_, i) => ({ id: `e${i}`, skillName: "x".repeat(500), action: "write_file", actor: "user", origin: i === 0 ? "evil" : "user", summary: "s".repeat(900), createdAtMs: i, secret: "no" }));
    const view = projectSkillWorkshop({
      hostSync: { enabled: true },
      workspaces: [{ id: "w", agents: [{ agentId: "main", proposals: [{ id: PID, status: "pending_review", skillName: "<script>alert(1)</script>", hostState: "bogus" }],
        host: { lastSyncAt: 5, lastOkAt: 5, lastError: { code: "nope", at: 1 }, hostMode: "weird", gap: { kind: "gap", at: 3 }, events, drafts: [{ id: "foreign-draft-1", kind: "x", skillName: "s", summary: "q", excerpt: "e".repeat(5000), rev: "a".repeat(64), staleAgainstLive: true }, { id: "BAD ID", kind: "foreign" }], skills: { a: { state: "archived", archivedBy: "curator" }, b: { state: "live" } }, ownChangeIds: { leak: 1 } } }] }],
    });
    assert.deepEqual(view.hostSync, { enabled: true });
    const agent = view.workspaces[0].agents[0];
    assert.equal(agent.proposals[0].hostState, undefined, "an unknown hostState is dropped");
    assert.equal(agent.proposals[0].skillName.length <= 80, true);
    const host = agent.host;
    assert.equal(host.events.length, 50);
    assert.equal(host.events[0].origin, "user", "unknown origin falls back");
    assert.ok(host.events.every((event) => event.summary.length <= 300 && event.skillName.length <= 80));
    assert.equal(host.lastError, null);
    assert.equal(host.hostMode, "");
    assert.equal(host.drafts.length, 1, "an id outside the draft pattern is dropped");
    assert.equal(host.drafts[0].kind, "foreign");
    assert.ok(host.drafts[0].excerpt.length <= 1200);
    assert.deepEqual(host.counts, { archived: 1, curatorArchived: 1, foreignDrafts: 1 });
    assert.equal(Object.hasOwn(host, "ownChangeIds"), false);
    assert.equal(Object.hasOwn(host.events[0], "secret"), false);
  });

  it("carries the host state, the archived-target flag and restorability of a proposal", () => {
    const view = projectSkillWorkshop({ workspaces: [{ id: "w", agents: [{ agentId: "main", proposals: [{ id: PID, status: "pending_review", skillName: "x", updateOf: "b", hostState: "archived" }] }] }] });
    const proposal = view.workspaces[0].agents[0].proposals[0];
    assert.equal(proposal.hostState, "archived");
    assert.equal(proposal.targetArchived, true);
    assert.equal(proposal.restorable, true);
  });
});

describe("T-Y18: Telegram read command", () => {
  it("renders the sidecar read-only, bounded and without control characters, in de and en", async () => {
    const dir = makeTempDir("y18-");
    const host = createFakeWorkshopHost({ rootDir: makeTempDir("fw-"), live: { a: "---\nname: a\n---\n" }, archived: { "old-skill": [{ id: "v1" }] } });
    host.feed.push({ id: "c1", agentId: "main", skillName: "old-skill", action: "archive", actor: "curator", summary: "unused", createdAtMs: Date.now() });
    const sync = createSkillWorkshopSync({ client: host.client, resolveLedgerDir: () => dir, enabled: true, minRefreshMs: 0 });
    await sync.refresh("main", { force: true });
    const en = renderSkillHostStatus(sync.read("main"), { lang: "en" });
    assert.match(en, /old-skill/);
    assert.match(en, /curator archive old-skill/);
    assert.match(renderSkillHostStatus(sync.read("main"), { lang: "de" }), /Archiviert \(1\)/);
    assert.equal(/[\u0000-\u0008\u000b-\u001f]/.test(en), false);
    assert.match(renderSkillHostStatus(null, { lang: "en" }), /No Workshop state yet/);
  });
});

describe("T-Y20: schema and deploy list", () => {
  it("defines the new keys with their defaults and strict shape, and ships the new runtime files", () => {
    const miner = loadEngineConfigSchema().properties.skillMiner;
    assert.equal(miner.additionalProperties, false);
    const hostSync = miner.properties.hostSync;
    assert.equal(hostSync.additionalProperties, false);
    assert.equal(hostSync.properties.enabled.default, false);
    assert.equal(hostSync.properties.minRefreshSeconds.default, 300);
    assert.equal(hostSync.properties.minRefreshSeconds.minimum, 30);
    assert.equal(hostSync.properties.minRefreshSeconds.maximum, 3600);
    assert.ok(DEPLOY_FILES.includes("lib/setup/skill-workshop-sync.js"));
    assert.ok(DEPLOY_FILES.includes("lib/setup/skill-workshop-host-actions.js"));
  });
});
