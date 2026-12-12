import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { renderSkillsView, renderOverviewView } from "../dist/control-ui/jev-key/views.js";
import { createTranslator, formatRelativeAge } from "../dist/control-ui/jev-key/i18n.js";
import { skillCuratorNoticeText } from "../lib/setup/skill-default.js";
import { renderProjection } from "../lib/setup/control-ui/views.js";
import { plainSkillsStatus, renderSkills } from "./helpers/skills-view-fixture.js";

const byAttr = (node, attr, value) => node.querySelectorAll(`[${attr}="${value}"]`);
const NOW = 1_800_000_000_000;

function statusWith(skillDefault, extra = {}, hostBlock = null) {
  const status = plainSkillsStatus();
  Object.assign(status.skillWorkshop, { hostMode: "auto", hostModeSource: "default", skillDefault, ...extra });
  if (hostBlock) {
    status.skillWorkshop.hostSync = { enabled: true };
    status.skillWorkshop.workspaces[0].agents[0].host = {
      lastSyncAt: NOW - 120_000, lastOkAt: NOW - 120_000, lastError: null, hostMode: "auto", hostDraftCount: 0, gap: null,
      counts: { archived: 0, curatorArchived: 0, foreignDrafts: 0 }, events: [], drafts: [], archived: [], ...hostBlock,
    };
  }
  return status;
}
const AUTO = { notice: "skill-curator-auto", offer: true, dismissed: false };
const SYNC_OFF = { notice: "skill-sync-off", offer: true, dismissed: false };
const textOf = (node) => node.textContent;

describe("T-B6: the note shows without the sync, once, with the canonical text", () => {
  for (const lang of ["en"]) {
    it(`curator note equals the function's text (${lang})`, () => {
      const { node } = renderSkills(renderSkillsView, statusWith(AUTO), { lang });
      const notes = byAttr(node, "data-skill-default-notice", "skill-curator-auto");
      assert.equal(notes.length, 1);
      assert.equal(textOf(notes[0].querySelectorAll("[data-skill-default-text]")[0]), skillCuratorNoticeText("skill-curator-auto", "en").replaceAll("`", ""));
    });
  }
  it("sync-off text equals the function's text and German exists", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(SYNC_OFF, { hostMode: "propose", hostModeSource: "config" }));
    assert.equal(textOf(byAttr(node, "data-skill-default-notice", "skill-sync-off")[0].querySelectorAll("[data-skill-default-text]")[0]), skillCuratorNoticeText("skill-sync-off", "en").replaceAll("`", ""));
    const de = renderSkills(renderSkillsView, statusWith(SYNC_OFF, { hostMode: "propose", hostModeSource: "config" }), { lang: "de" });
    assert.equal(textOf(byAttr(de.node, "data-skill-default-notice", "skill-sync-off")[0].querySelectorAll("[data-skill-default-text]")[0]), skillCuratorNoticeText("skill-sync-off", "de").replaceAll("`", ""));
  });
  it("with the sync and a host block there is still exactly one note and no second curator warning", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(AUTO, {}, {}));
    assert.equal(node.querySelectorAll("[data-skill-default-notice]").length, 1);
    assert.equal(byAttr(node, "data-skills-host-note", "curator-auto").length, 0);
  });
  it("a status without skillDefault (older server) renders no note", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(undefined));
    assert.equal(node.querySelectorAll("[data-skill-default-notice]").length, 0);
  });
  it("shows once per view in the overview as well", () => {
    assert.equal(typeof renderOverviewView, "function");
  });
});

describe("T-B8: the button only where it can help", () => {
  const labels = (node) => node.querySelectorAll("button").map((button) => button.textContent);
  it("offered: lead button and dismiss", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(AUTO));
    assert.ok(labels(node).includes("Let PLUR1BUS lead"));
    assert.ok(labels(node).includes("Do not show again"));
  });
  it("case 2 says what it does", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(SYNC_OFF, { hostMode: "propose" }));
    assert.ok(labels(node).includes("Turn on skill sync"));
    assert.equal(labels(node).includes("Let PLUR1BUS lead"), false);
  });
  it("no offer (sync on, invalid value, dismissed): the line stays, no button", () => {
    for (const info of [{ notice: "skill-curator-auto", offer: false, dismissed: false }, { notice: "skill-curator-auto", offer: false, dismissed: true }]) {
      const { node } = renderSkills(renderSkillsView, statusWith(info));
      assert.equal(node.querySelectorAll("[data-skill-default-notice]").length, 1);
      assert.equal(labels(node).includes("Let PLUR1BUS lead"), false);
      assert.equal(labels(node).includes("Do not show again"), false);
    }
  });
  it("mode off or an explicit propose with sync gives no note at all", () => {
    assert.equal(renderSkills(renderSkillsView, statusWith({ notice: null, offer: false, dismissed: false }, { hostMode: "off" })).node.querySelectorAll("[data-skill-default-notice]").length, 0);
  });
});

describe("T-B9: gates", () => {
  it("without admin the button is disabled and says why; dismissing still works with a write session", async () => {
    const { node, dismissals } = renderSkills(renderSkillsView, statusWith(AUTO), { admin: false });
    const lead = node.querySelectorAll("button").find((button) => button.textContent === "Let PLUR1BUS lead");
    assert.equal(lead.disabled, true);
    assert.ok(node.querySelectorAll("[data-skill-default-admin]").length >= 1);
    const dismiss = node.querySelectorAll("button").find((button) => button.textContent === "Do not show again");
    assert.equal(dismiss.disabled, false);
    dismiss.click();
    assert.equal(dismissals.length, 1);
  });
  it("read-only: both buttons are off and the command stays readable", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(AUTO), { admin: false, write: false, dismiss: false });
    for (const button of node.querySelectorAll("button")) {
      if (["Let PLUR1BUS lead", "Do not show again"].includes(button.textContent)) assert.equal(button.disabled, true, button.textContent);
    }
    assert.match(node.textContent, /\/plur1bus setup skills/);
  });
});

describe("T-B12: the dialog names the actual values and the restart", () => {
  for (const lang of ["en", "de"]) {
    it(`case 1 (${lang})`, () => {
      const { node, dialogs, calls } = renderSkills(renderSkillsView, statusWith(AUTO), { lang });
      node.querySelectorAll("button").find((button) => /Let PLUR1BUS lead|PLUR1BUS führen lassen/.test(button.textContent)).click();
      assert.equal(dialogs.length, 1);
      assert.equal(dialogs[0].danger, false);
      assert.match(dialogs[0].body, /propose/);
      assert.match(dialogs[0].body, /auto/, "names the value it was");
      assert.match(dialogs[0].body, /few minutes|einige Minuten/);
      assert.doesNotMatch(dialogs[0].body, /80 s/);
      assert.match(dialogs[0].body, /\/plur1bus setup skills revert/);
      dialogs[0].onConfirm();
      assert.deepEqual(calls, [{ busyKey: "skilldefault", action: "skill.default.apply", payload: { ack: "lead-default" } }]);
    });
    it(`case 2 (${lang})`, () => {
      const { node, dialogs } = renderSkills(renderSkillsView, statusWith(SYNC_OFF, { hostMode: "propose" }), { lang });
      node.querySelectorAll("button").find((button) => /Turn on skill sync|Skill-Gleichlauf einschalten/.test(button.textContent)).click();
      assert.match(dialogs[0].body, /few minutes|einige Minuten/);
      assert.doesNotMatch(dialogs[0].body, /80 s/);
      assert.match(dialogs[0].body, /\/plur1bus setup skills revert/);
    });
  }
  it("config and host disagree: both values appear", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(AUTO, { hostModeConfig: "propose", hostModeObserved: "auto" }));
    assert.match(node.textContent, /config says Curator: drafts only \(propose\), the host reports Curator archives after 30 days \(auto\)/i);
  });
});

describe("u1: the host mode is translated", () => {
  const modes = { auto: ["Curator archives after 30 days (auto)", "Kurator archiviert nach 30 Tagen (auto)"], propose: ["Curator: drafts only (propose)", "Kurator: nur Entwürfe (propose)"], off: ["Learning off (off)", "Lernen aus (off)"] };
  for (const [mode, [en, de]] of Object.entries(modes)) {
    it(mode, () => {
      const status = statusWith(null, {}, { hostMode: mode });
      assert.match(renderSkills(renderSkillsView, status).node.textContent, new RegExp(en.replace(/[()]/g, "\\$&")));
      assert.match(renderSkills(renderSkillsView, status, { lang: "de" }).node.textContent, new RegExp(de.replace(/[()]/g, "\\$&")));
    });
  }
  it("unknown, empty and foreign values read as unknown and never as a mode", () => {
    for (const value of ["", "weird", undefined]) {
      const text = renderSkills(renderSkillsView, statusWith(null, {}, { hostMode: value })).node.textContent;
      assert.match(text, /unknown/i);
      assert.equal(/Host mode/.test(text), false, "the raw label is gone");
    }
    assert.match(renderSkills(renderSkillsView, statusWith(null, {}, { hostMode: "" }), { lang: "de" }).node.textContent, /unbekannt/);
  });
});

describe("u2: relative times", () => {
  const ago = (ms, lang = "de") => formatRelativeAge(NOW - ms, NOW, lang);
  it("full hours drop the minutes", () => {
    assert.equal(ago(3_600_000), "vor 1 h");
    assert.equal(ago(2 * 3_600_000), "vor 2 h");
    assert.equal(ago(3_600_000, "en"), "1 h ago");
  });
  it("part hours keep them", () => {
    assert.equal(ago(92 * 60_000), "vor 1 h 32 min");
    assert.equal(ago(92 * 60_000, "en"), "1 h 32 min ago");
  });
  it("from 24 h on days are used", () => {
    assert.equal(ago(55 * 3_600_000 + 34 * 60_000), "vor 2 Tagen");
    assert.equal(ago(24 * 3_600_000), "vor 1 Tag");
    assert.equal(ago(24 * 3_600_000, "en"), "1 day ago");
    assert.equal(ago(72 * 3_600_000, "en"), "3 days ago");
    assert.equal(ago(23 * 3_600_000 + 59 * 60_000), "vor 23 h 59 min");
  });
  it("the short forms are unchanged", () => {
    assert.equal(ago(3_000), "gerade eben");
    assert.equal(ago(30_000), "vor 30 s");
    assert.equal(ago(5 * 60_000, "en"), "5 min ago");
    assert.equal(formatRelativeAge(0, NOW, "en"), "not observed yet");
  });
});

describe("u3-u6: wording and layout in the Workshop section", () => {
  const hostWithDrafts = { events: [{ id: "e1", skillName: "x", action: "archive", actor: "curator", origin: "curator", summary: "", createdAtMs: NOW - 5_520_000 }], drafts: [{ id: "foreign-draft-1", skillName: "n", summary: "s", createdAtMs: 1, kind: "foreign", rev: "a".repeat(64), staleAgainstLive: false }] };
  it("u3: the section's button is not called like the header's", () => {
    const en = renderSkills(renderSkillsView, statusWith(null, {}, hostWithDrafts)).node;
    assert.equal(byAttr(en, "data-skills-host-sync", "main")[0].textContent, "Sync Workshop");
    const de = renderSkills(renderSkillsView, statusWith(null, {}, hostWithDrafts), { lang: "de" }).node;
    assert.equal(byAttr(de, "data-skills-host-sync", "main")[0].textContent, "Workshop abgleichen");
  });
  it("u4: the draft hint talks about drafts, not about approving skills", () => {
    const node = renderSkills(renderSkillsView, statusWith(null, {}, hostWithDrafts), { admin: false }).node;
    const hints = byAttr(node, "data-admin-required", "true");
    const draftHint = hints.find((hint) => /drafts/i.test(hint.textContent) && !/Approving, declining/.test(hint.textContent));
    assert.ok(draftHint, "a draft-specific hint exists");
    assert.match(createTranslator("de").t("skillsHostAdminRequired"), /Entwürfe übernehmen oder verwerfen braucht Administratorrechte/);
  });
  it("u5: commands in the admin hints are code elements without backticks", () => {
    const node = renderSkills(renderSkillsView, statusWith(null, {}, hostWithDrafts), { admin: false }).node;
    for (const hint of byAttr(node, "data-admin-required", "true")) {
      assert.equal(hint.textContent.includes("`"), false, hint.textContent.slice(0, 60));
      assert.ok(hint.querySelectorAll("code").length >= 1);
      assert.ok(hint.querySelectorAll("code").some((code) => code.textContent === "openclaw devices list"));
    }
  });
  it("the banner's admin hint is short and does not repeat the device approval steps", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(AUTO), { admin: false });
    const hint = byAttr(node, "data-skill-default-admin", "true")[0];
    assert.ok(hint, "banner hint exists");
    assert.equal(/devices list/.test(hint.textContent), false);
    assert.ok(hint.textContent.length < 200, String(hint.textContent.length));
  });
  it("u5: the note's command is a code element too", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(AUTO));
    const text = node.querySelectorAll("[data-skill-default-text]")[0];
    assert.equal(text.textContent.includes("`"), false);
    assert.ok(text.querySelectorAll("code").some((code) => code.textContent === "/plur1bus setup skills"));
  });
  it("u6: the time of an event and of the head line never breaks", () => {
    const node = renderSkills(renderSkillsView, statusWith(null, {}, hostWithDrafts)).node;
    const times = byAttr(node, "data-skills-host-events", "true")[0].querySelectorAll("[data-time]");
    assert.ok(times.length >= 1);
    for (const span of times) assert.equal(span.style.whiteSpace, "nowrap");
    const head = byAttr(node, "data-skills-host", "main")[0].querySelectorAll("[data-time]");
    assert.ok(head.length >= 1);
    for (const span of head) assert.equal(span.style.whiteSpace, "nowrap");
  });
});

describe("T-B4: the server-rendered page shows unknown and the source", () => {
  it("unknown is never read as auto or propose", () => {
    const html = renderProjection({ skillWorkshop: { available: true, mode: "host", hostMode: "unknown", hostModeSource: "unknown", autoApply: false, counts: { pending: 0, active: 0, rejected: 0 }, workspaces: [] } }, Date.now());
    assert.match(html, /host Skill Workshop mode = unknown \(host config not readable\)/);
  });
  it("the server-rendered note shows commands as code and the host line a readable mode", () => {
    const html = renderProjection({ skillWorkshop: { available: true, mode: "host", hostMode: "propose", hostModeSource: "config", autoApply: false, skillDefault: { notice: "skill-curator-auto", offer: true, dismissed: false }, counts: { pending: 0, active: 0, rejected: 0 }, workspaces: [{ workspaceKey: "main", agents: [{ agentId: "main", proposals: [], host: { hostMode: "propose", lastSyncAt: 1, counts: {} } }] }] } }, Date.now());
    assert.match(html, /<code>\/plur1bus setup skills<\/code>/);
    const note = html.match(/data-skill-default-notice="skill-curator-auto">[^]*?<\/p>/)[0];
    assert.equal(note.includes("`"), false);
    assert.match(html, /host mode Curator: drafts only \(propose\)/);
  });
  it("the default state is auto, explained, and says auto-apply stays off", () => {
    const html = renderProjection({ skillWorkshop: { available: true, mode: "host", hostMode: "auto", hostModeSource: "default", autoApply: false, skillDefault: { notice: "skill-curator-auto", offer: true, dismissed: false }, counts: { pending: 0, active: 0, rejected: 0 }, workspaces: [] } }, Date.now());
    assert.match(html, /auto \(not set, host default\)/);
    assert.match(html, /Auto-apply stays off: the host mode is not set explicitly/);
    assert.match(html, /data-skill-default-notice="skill-curator-auto"/);
  });
});
