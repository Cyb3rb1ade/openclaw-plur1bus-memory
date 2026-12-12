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

/* --------------------------------------------------------------------------
 * Part 3: the dashboard app, the server-rendered page and Telegram (T-U5 .. T-U9, T-C9, T-Y18 restore)
 * -------------------------------------------------------------------------- */
import { createHash } from "node:crypto";
import { renderSkillsView } from "../dist/control-ui/jev-key/views.js";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import { listPendingProposals } from "../lib/telegram-commands/skill-commands.js";
import { isDestructiveAction, isSkillWorkshopAction, requiresHumanTurn } from "../lib/command-origin.js";
import { controlActionTier } from "../lib/setup/control-ui-write.js";
import { plainSkillsStatus, renderSkills, serializeNode } from "./helpers/skills-view-fixture.js";

const NOW = 1_800_000_000_000;
const DRAFT = "foreign-draft-1";
const REV = "a".repeat(64);
const PID_B = "22222222-2222-4222-8222-222222222222";

/** A status with the sync on: one archived-target update, one active skill the host archived, a host block. */
function syncedStatus(hostOver = {}, proposalOver = {}) {
  const status = plainSkillsStatus();
  const sw = status.skillWorkshop;
  sw.hostSync = { enabled: true };
  const proposals = sw.workspaces[0].agents[0].proposals;
  Object.assign(proposals[0], { hostState: "archived", targetArchived: true, restorable: true, ...proposalOver });
  Object.assign(proposals[2], { hostState: "archived" });
  sw.workspaces[0].agents[0].host = {
    lastSyncAt: NOW - 120_000, lastOkAt: NOW - 120_000, lastError: null, hostMode: "propose", hostDraftCount: 2, gap: null,
    counts: { archived: 2, curatorArchived: 1, foreignDrafts: 2 },
    events: [
      { id: "e1", skillName: "daily-notes", action: "archive", actor: "curator", origin: "curator", summary: "unused for 30 days", createdAtMs: NOW - 3_600_000 },
      { id: "e2", skillName: "weekly-deploy", action: "write_file", actor: "user", origin: "plur1bus", summary: "PLUR1BUS", createdAtMs: NOW - 7_200_000 },
      { id: "e3", skillName: "changed-skill", action: "write_file", actor: "agent", origin: "agent", summary: "tweak", createdAtMs: NOW - 60_000 },
    ],
    drafts: [
      { id: DRAFT, skillName: "new-skill", summary: "learned a thing", createdAtMs: NOW - 1000, kind: "foreign", rev: REV, excerpt: "<script>alert(1)</script>\n# New", staleAgainstLive: false },
      { id: "foreign-draft-2", skillName: "changed-skill", summary: "s", createdAtMs: 1, kind: "foreign", rev: REV, staleAgainstLive: true },
      { id: "orphan-draft-3", skillName: "left", summary: "s", createdAtMs: 1, kind: "orphan", rev: REV, staleAgainstLive: false },
      { id: "foreign-draft-4", skillName: "no-content-yet", summary: "s", createdAtMs: 1, kind: "foreign", staleAgainstLive: false },
    ],
    archived: ["daily-notes", "weekly-deploy"],
    ...hostOver,
  };
  return status;
}
const byAttr = (node, attr, value) => node.querySelectorAll(`[${attr}="${value}"]`);
const draftCard = (node, id) => byAttr(node, "data-draft-id", id)[0];
const draftButton = (node, id, kind) => draftCard(node, id).querySelectorAll(`[data-draft-action="${kind}"]`)[0];

describe("T-U5: archived targets in the app", () => {
  it("shows the badge and the restore button instead of the plain approval, locked without admin", () => {
    const { node } = renderSkills(renderSkillsView, syncedStatus(), { tab: "pending" });
    assert.equal(byAttr(node, "data-skill-badge", "target-archived").length, 1);
    assert.equal(byAttr(node, "data-skill-note", "target-archived").length, 1);
    const labels = node.querySelectorAll("button").map((button) => button.textContent);
    assert.ok(labels.includes("Restore and approve"));
    assert.equal(labels.filter((label) => label === "Approve").length, 0, "the archived one has no plain Approve; the unbound one has none either");
    const locked = renderSkills(renderSkillsView, syncedStatus(), { tab: "pending", admin: false });
    assert.equal(byAttr(locked.node, "data-skill-action", "restore-approve")[0].disabled, true);
    const reader = renderSkills(renderSkillsView, syncedStatus(), { tab: "pending", write: false });
    assert.equal(reader.node.querySelectorAll("button").filter((b) => b.textContent === "Restore and approve").length, 0);
  });

  it("labels an active skill the host archived and keeps unarchived approvals as they were", () => {
    const { node } = renderSkills(renderSkillsView, syncedStatus(), { tab: "active" });
    assert.equal(byAttr(node, "data-skill-badge", "archived").length, 1);
    const plain = syncedStatus({}, { hostState: "live", targetArchived: false });
    const approve = renderSkills(renderSkillsView, plain, { tab: "pending" }).node.querySelectorAll("button").map((b) => b.textContent);
    assert.ok(approve.includes("Approve"));
    assert.equal(approve.includes("Restore and approve"), false);
  });
});

describe("T-U6: dialogs send exactly the fields the server accepts", () => {
  it("restore and approve asks first and then sends agent, proposal and the acknowledgement", async () => {
    const { node, calls, dialogs } = renderSkills(renderSkillsView, syncedStatus(), { tab: "pending" });
    byAttr(node, "data-skill-action", "restore-approve")[0].click();
    assert.equal(calls.length, 0, "nothing is sent before the dialog is confirmed");
    assert.equal(dialogs.length, 1);
    assert.match(dialogs[0].body, /newest archive version/);
    assert.match(dialogs[0].body, /weekly-deploy/);
    await dialogs[0].onConfirm();
    assert.deepEqual(calls, [{ busyKey: "skill:main:11111111-1111-4111-8111-111111111111", action: "skill.restoreApprove", payload: { agent: "main", proposal: "11111111-1111-4111-8111-111111111111", ack: "restore-approve" } }]);
    assert.equal(controlActionTier("skill.restoreApprove", new URLSearchParams()), "admin");
  });

  it("apply and discard send draft, rev and the matching acknowledgement; a changed skill needs the overwrite acknowledgement", async () => {
    const { node, calls, dialogs } = renderSkills(renderSkillsView, syncedStatus());
    draftButton(node, DRAFT, "apply").click();
    draftButton(node, "foreign-draft-2", "apply").click();
    draftButton(node, DRAFT, "discard").click();
    assert.equal(calls.length, 0);
    assert.doesNotMatch(dialogs[0].body, /overwrites/);
    assert.match(dialogs[1].body, /overwrites those changes/);
    assert.match(dialogs[1].body, /last 1 min ago, Agent|last .*ago, Agent/, "names when and who changed the skill after the draft");
    assert.equal(dialogs[1].danger, true);
    for (const dialog of dialogs) await dialog.onConfirm();
    assert.deepEqual(calls.map((call) => [call.action, call.payload.draft, call.payload.ack]), [
      ["skill.draft.apply", DRAFT, "apply-draft"],
      ["skill.draft.apply", "foreign-draft-2", "apply-draft-overwrite"],
      ["skill.draft.discard", DRAFT, "discard-draft"],
    ]);
    for (const call of calls) {
      assert.match(call.payload.draft, /^[a-z0-9][a-z0-9-]{5,120}$/);
      assert.match(call.payload.rev, /^[a-f0-9]{64}$/);
      assert.deepEqual(Object.keys(call.payload).sort(), ["ack", "agent", "draft", "rev"]);
      assert.equal(controlActionTier(call.action, new URLSearchParams()), "admin");
    }
  });

  it("names the re-creation when the draft targets an archived skill, and carries no credentials", async () => {
    const status = syncedStatus();
    status.skillWorkshop.workspaces[0].agents[0].host.drafts[0].skillName = "daily-notes";
    const { node, dialogs } = renderSkills(renderSkillsView, status);
    draftButton(node, DRAFT, "apply").click();
    assert.match(dialogs[0].body, /creates it anew/);
    assert.equal(/token|nonce|secret/i.test(serializeNode(node)), false);
  });
});

describe("T-U7: Workshop events, drafts and warnings", () => {
  it("lists events with their origin and sets draft text only as text", () => {
    const { node } = renderSkills(renderSkillsView, syncedStatus());
    const origins = byAttr(node, "data-event-origin", "curator").concat(byAttr(node, "data-event-origin", "plur1bus"));
    assert.deepEqual(origins.map((badge) => badge.textContent), ["Curator", "PLUR1BUS"]);
    assert.equal(node.querySelectorAll("script").length, 0);
    const pre = draftCard(node, DRAFT).querySelectorAll("pre")[0];
    assert.equal(pre.textContent, "<script>alert(1)</script>\n# New");
    assert.equal(byAttr(draftCard(node, "foreign-draft-2"), "data-draft-badge", "stale").length, 1);
    assert.equal(byAttr(draftCard(node, DRAFT), "data-draft-badge", "stale").length, 0);
  });

  it("shows the host action in the app language, with the raw word for an unknown action", () => {
    const events = [
      ...["archive", "restore", "create", "patch"].map((action, i) => ({ id: `a${i}`, skillName: `s-${action}`, action, actor: "user", origin: "user", summary: "", createdAtMs: NOW - 1000 * (i + 1) })),
      { id: "a9", skillName: "s-other", action: "write_file", actor: "user", origin: "user", summary: "", createdAtMs: NOW - 9000 },
    ];
    const textOf = (lang) => byAttr(renderSkills(renderSkillsView, syncedStatus({ events }), { lang }).node, "data-skills-host-events", "true")[0].querySelectorAll("li").map((li) => li.textContent);
    const de = textOf("de").join("\n");
    const en = textOf("en").join("\n");
    assert.match(de, /archiviert s-archive/);
    assert.match(de, /wiederhergestellt s-restore/);
    assert.match(de, /angelegt s-create/);
    assert.match(de, /geändert s-patch/);
    assert.match(en, /archived s-archive/);
    assert.match(en, /restored s-restore/);
    assert.doesNotMatch(de, /\b(archive|restore|create|patch) s-/);
    assert.match(de, /write_file s-other/);
  });

  it("offers Apply only for foreign drafts, nothing while the content is not loaded, nothing without admin", () => {
    const { node } = renderSkills(renderSkillsView, syncedStatus());
    assert.equal(draftButton(node, "orphan-draft-3", "apply"), undefined);
    assert.equal(draftButton(node, "orphan-draft-3", "discard").disabled, false);
    assert.equal(draftButton(node, "foreign-draft-4", "apply").disabled, true);
    assert.equal(draftButton(node, "foreign-draft-4", "discard").disabled, true);
    const locked = renderSkills(renderSkillsView, syncedStatus(), { admin: false }).node;
    assert.equal(draftButton(locked, DRAFT, "apply").disabled, true);
    assert.equal(byAttr(locked, "data-admin-required", "true").length >= 1, true);
    const reader = renderSkills(renderSkillsView, syncedStatus(), { write: false }).node;
    assert.equal(reader.querySelectorAll("[data-draft-action]").length, 0);
    assert.equal(reader.querySelectorAll("[data-skills-host-sync]").length, 0);
  });

  it("warns about a gap, a host error and an almost full queue; the sync button needs only write", async () => {
    const status = syncedStatus({ gap: { kind: "gap", at: 1 }, lastError: { code: "scope_missing", at: 1 }, hostDraftCount: 45, hostMode: "auto" });
    const { node, calls } = renderSkills(renderSkillsView, status, { admin: false });
    const warnings = byAttr(node, "data-skills-host-warning", "true").map((warning) => warning.textContent);
    assert.equal(warnings.length, 3);
    assert.match(warnings.join("\n"), /lacks a scope/);
    assert.match(warnings.join("\n"), /45 of 50/);
    assert.equal(byAttr(node, "data-skills-host-note", "curator-auto").length, 0, "the curator note is the shared skill-default note since 7.27.0 (tests/skill-default-ui.test.js)");
    byAttr(node, "data-skills-host-sync", "main")[0].click();
    assert.deepEqual(calls, [{ busyKey: "skillsync:main", action: "skill.sync", payload: { agent: "main" } }]);
    assert.equal(ADMIN_SKILL_CONTROL_ACTIONS_FOR_UI.has("skill.sync"), false);
  });

  it("renders nothing of this without the sync flag or without a host block", () => {
    const withoutFlag = syncedStatus();
    delete withoutFlag.skillWorkshop.hostSync;
    assert.equal(byAttr(renderSkills(renderSkillsView, withoutFlag).node, "data-skills-host-section", "true").length, 0);
    const withoutHost = syncedStatus();
    delete withoutHost.skillWorkshop.workspaces[0].agents[0].host;
    assert.equal(byAttr(renderSkills(renderSkillsView, withoutHost).node, "data-skills-host-section", "true").length, 0);
  });
});
import { ADMIN_SKILL_CONTROL_ACTIONS as ADMIN_SKILL_CONTROL_ACTIONS_FOR_UI } from "../dist/control-ui/jev-key/app.js";

describe("T-U8: German and English copy of every new key", () => {
  const source = readFileSync(new URL("../dist/control-ui/jev-key/i18n.js", import.meta.url), "utf8");
  const split = source.indexOf("  de: Object.freeze({");
  const keysOf = (text) => [...text.matchAll(/^ {4}([A-Za-z0-9_]+): /gm)].map((match) => match[1]);
  const en = keysOf(source.slice(0, split));
  const de = keysOf(source.slice(split, source.indexOf("\n});", split)));
  const fresh = (keys) => keys.filter((key) => /^(skillsHost|skillsRestore|skillsHold)/.test(key));

  it("has the same new keys in both languages and no key twice in either", () => {
    assert.ok(fresh(en).length >= 40);
    assert.deepEqual(fresh(en).sort(), fresh(de).sort());
    for (const [label, keys] of [["en", en], ["de", de]]) {
      const seen = new Set();
      const twice = keys.filter((key) => (seen.has(key) ? true : (seen.add(key), false)));
      assert.deepEqual(twice, [], `duplicate keys in ${label}`);
    }
  });

  it("has no key twice in the German catalog blocks or the Telegram dictionary either", () => {
    const catalog = readFileSync(new URL("../dist/control-ui/jev-key/catalog-de.js", import.meta.url), "utf8");
    for (const block of catalog.split(/^export const /m).slice(1)) {
      const name = block.slice(0, block.indexOf(" ="));
      const keys = [...block.matchAll(/^ {2}"?([A-Za-z0-9_./-]+)"?: /gm)].map((match) => match[1]);
      const seen = new Set();
      assert.deepEqual(keys.filter((key) => (seen.has(key) ? true : (seen.add(key), false))), [], `duplicate keys in ${name}`);
    }
    const dictionary = readFileSync(new URL("../lib/i18n-dictionary.js", import.meta.url), "utf8");
    const keys = [...dictionary.matchAll(/^ {2}"([A-Za-z0-9_.-]+)": \{/gm)].map((match) => match[1]);
    assert.ok(keys.length > 100);
    const seen = new Set();
    assert.deepEqual(keys.filter((key) => (seen.has(key) ? true : (seen.add(key), false))), [], "duplicate keys in lib/i18n-dictionary.js");
    for (const key of ["skill.workshop_target_archived_restore", "skill.active_item_archived", "skill.restore_confirm", "plur1bus.skills_restore_off"]) {
      assert.ok(keys.includes(key), key);
    }
  });

  it("uses only keys that exist, and never falls back to the key name", () => {
    const views = readFileSync(new URL("../dist/control-ui/jev-key/views.js", import.meta.url), "utf8");
    const used = new Set([...views.matchAll(/\bt\("((?:skillsHost|skillsRestore|skillsHold)[A-Za-z0-9_]*)"/g)].map((match) => match[1]));
    for (const key of ["skillsHostOriginPlur1bus", "skillsHostOriginCurator", "skillsHostOriginReview", "skillsHostOriginAgent", "skillsHostOriginUser", "skillsHostActionArchive", "skillsHostActionRestore", "skillsHostActionCreate", "skillsHostActionPatch", "skillsHostErrHostUnreachable", "skillsHostErrScopeMissing", "skillsHostErrSyncUnavailable", "skillsHostErrBadResponse"]) used.add(key);
    assert.ok(used.size >= 30);
    for (const lang of ["en", "de"]) {
      const { t } = createTranslator(lang);
      for (const key of used) assert.notEqual(t(key), key, `${lang}: ${key}`);
    }
    assert.notEqual(createTranslator("en").t("skillsRestoreApprove"), createTranslator("de").t("skillsRestoreApprove"));
  });
});

describe("T-U9: nothing changes without the sync and without a hold", () => {
  // Characterisation: the hashes are those of the 7.26 view (taken from a6b5f29f) for the same input.
  const GOLDEN = { en: "df7ddd33dc7910cb2422471f6c42aa38d0ee92a1e19043d0208e2233125f613a", de: "b25f598ac8d709308989757cb846116da68f0fde4899239296d0aa60a96011b5" };
  for (const lang of ["en", "de"]) {
    it(`renders the same tree as before in ${lang}`, () => {
      const { node } = renderSkills(renderSkillsView, plainSkillsStatus(), { lang });
      assert.equal(createHash("sha256").update(serializeNode(node)).digest("hex"), GOLDEN[lang]);
    });
  }
});

describe("T-C9: the hold shows in the app, the page and Telegram", () => {
  const held = () => {
    const status = plainSkillsStatus();
    Object.assign(status.skillWorkshop.workspaces[0].agents[0].proposals[0], { autoApplyHold: "low_confidence_for_auto_apply", autoApplyMinConfidence: 0.9, confidence: 0.82 });
    return status;
  };

  it("app: a note with both percentages, in both languages", () => {
    const en = byAttr(renderSkills(renderSkillsView, held()).node, "data-skill-note", "confidence-hold")[0];
    assert.match(en.textContent, /confidence 82% is below the 90% floor/);
    const de = byAttr(renderSkills(renderSkillsView, held(), { lang: "de" }).node, "data-skill-note", "confidence-hold")[0];
    assert.match(de.textContent, /Konfidenz 82 % liegt unter der Schwelle 90 %/);
  });

  it("server-rendered page: a note and a badge, escaped, no actions of its own", () => {
    const raw = {
      available: true, hostSync: { enabled: true },
      workspaces: [{ id: "w", agents: [{ agentId: "main",
        host: { lastSyncAt: NOW - 1000, hostMode: "propose", skills: { "weekly-deploy": { state: "archived", archivedBy: "curator" } }, drafts: [], events: [] },
        proposals: [
          { id: PID, status: "pending_review", skillName: "<b>x</b>", skillTitle: "<i>t</i>", description: "d", updateOf: "base", hostState: "archived",
            openClawWorkshop: { proposalId: "w1", operation: "update" },
            evidence: { llmConfidence: 0.7, autoApplyHold: "low_confidence_for_auto_apply", autoApplyMinConfidence: 0.9 } },
        ] }] }],
    };
    const html = renderProjection({ skillWorkshop: projectSkillWorkshop(raw) }, NOW, { mode: "all", tokens: null });
    assert.match(html, /below the 90 % floor for automatic apply/);
    assert.equal(html.includes("<b>x</b>") || html.includes("<i>t</i>"), false, "names and titles are escaped");
    assert.match(html, /data-skill-host-sync/);
    assert.match(html, /Workshop sync<\/span> last sync 20\d\d-/);
    assert.match(html, /1 archived \(1 by the curator\)/);
    assert.match(html, /Target archived/);
    assert.match(html, /Restore and approve \/ Decline/);
    assert.doesNotMatch(html, /data-skill-action="restore-approve"/);
    const plain = renderProjection({ skillWorkshop: projectSkillWorkshop({ ...raw, hostSync: undefined, workspaces: [{ id: "w", agents: [{ agentId: "main", proposals: raw.workspaces[0].agents[0].proposals.map(({ hostState, ...rest }) => rest) }] }] }) }, NOW, { mode: "all", tokens: null });
    assert.doesNotMatch(plain, /data-skill-host-sync|Target archived/);
  });

  it("Telegram skills review: archived target and hold lines come from data already at hand", () => {
    const dir = makeTempDir("c9-");
    mkdirSync(join(dir, ".adaptive-learning"), { recursive: true });
    appendFileSync(join(dir, ".adaptive-learning", "skill-proposals.jsonl"), `${JSON.stringify({
      id: PID_B, status: "pending_review", skillName: "weekly-deploy", skillTitle: "Weekly deploy", description: "d", updateOf: "base",
      evidence: { llmConfidence: 0.7, score: 4, autoApplyHold: "low_confidence_for_auto_apply", autoApplyMinConfidence: 0.8 },
    })}\n`);
    const withData = listPendingProposals(dir, { lang: "en", archivedNames: new Set(["weekly-deploy"]) });
    assert.match(withData, /Target archived: \/plur1bus skills restore 22222222/);
    assert.match(withData, /confidence 70% is below the 80% floor/);
    assert.match(listPendingProposals(dir, { lang: "de", archivedNames: new Set(["weekly-deploy"]) }), /Ziel archiviert: \/plur1bus skills restore/);
    const without = listPendingProposals(dir, { lang: "en" });
    assert.doesNotMatch(without, /Target archived/);
  });
});

describe("T-Y18: restore is a human-turn, admin-only Workshop action", () => {
  it("is destructive, needs a person-typed turn and the Workshop admin scope", () => {
    assert.equal(isDestructiveAction("skills", "restore", ["skills", "restore"]), true);
    assert.equal(requiresHumanTurn("skills", "restore", ["skills", "restore"]), true);
    assert.equal(isSkillWorkshopAction("skills", "restore"), true);
    assert.equal(isSkillWorkshopAction("skills", "host"), false, "the read command stays open");
    assert.equal(requiresHumanTurn("skills", "host", ["skills", "host"]), false);
  });
});
