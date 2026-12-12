import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";

import * as views from "../dist/control-ui/jev-key/views.js";
import { createFakeDom } from "./helpers/native-spa-harness.js";
import { plainSkillsStatus, renderSkills } from "./helpers/skills-view-fixture.js";

const { renderSkillsView } = views;
const NOW = 1_800_000_000_000;
const AUTO = { notice: "skill-curator-auto", offer: true, dismissed: false };
const codes = (node) => node.querySelectorAll("code").map((c) => c.textContent);

function statusWith(skillDefault, extra = {}, events = []) {
  const status = plainSkillsStatus();
  Object.assign(status.skillWorkshop, { hostMode: "auto", hostModeSource: "default", skillDefault, ...extra });
  if (events.length) {
    status.skillWorkshop.hostSync = { enabled: true };
    status.skillWorkshop.workspaces[0].agents[0].host = {
      lastSyncAt: NOW - 1000, lastOkAt: NOW - 1000, lastError: null, hostMode: "auto", hostDraftCount: 0, gap: null,
      counts: { archived: 0, curatorArchived: 0, foreignDrafts: 0 }, events, drafts: [], archived: [],
    };
  }
  return status;
}
const banner = (node) => node.querySelectorAll("[data-skill-default-notice]")[0];

describe("r2: the confirm dialog body renders code spans as DOM nodes", () => {
  it("renderConfirmBody turns backtick pairs into code elements", () => {
    assert.equal(typeof views.renderConfirmBody, "function");
    const { doc } = createFakeDom();
    const p = views.renderConfirmBody(doc, "Undo: `/plur1bus setup skills revert`.\nSecond <b>line</b>");
    assert.deepEqual(codes(p), ["/plur1bus setup skills revert"]);
    assert.equal(p.textContent.includes("`"), false);
    assert.equal(p.querySelectorAll("b").length, 0, "no markup from data");
  });
  it("app.js renders the dialog body through renderConfirmBody", () => {
    const src = readFileSync(new URL("../dist/control-ui/jev-key/app.js", import.meta.url), "utf8");
    assert.match(src, /renderConfirmBody\(doc, dlg\.body\)/);
  });
});

describe("r1/r6: banner texts use code spans and translated modes", () => {
  for (const lang of ["en", "de"]) {
    it(`admin hint (${lang}) has code spans`, () => {
      const { node } = renderSkills(renderSkillsView, statusWith(AUTO), { admin: false, lang });
      const hint = banner(node).querySelectorAll("[data-skill-default-admin]")[0];
      assert.ok(codes(hint).includes("controlUi.writeActions"));
      assert.ok(codes(hint).includes("operator.admin"));
      assert.ok(codes(hint).includes("openclaw devices approve"));
      assert.equal(hint.textContent.includes("`"), false);
    });
    it(`legacy line (${lang}) shows path and value as code`, () => {
      const { node } = renderSkills(renderSkillsView, statusWith(AUTO, { legacyIgnored: "auto" }), { lang });
      const line = banner(node).querySelectorAll("[data-skill-default-legacy]")[0];
      assert.deepEqual(codes(line), ["skills.workshop.autonomous.mode", "auto"]);
    });
  }
  it("diverge line translates both modes and keeps the raw value in parentheses", () => {
    const en = renderSkills(renderSkillsView, statusWith(AUTO, { hostModeConfig: "propose", hostModeObserved: "auto" }));
    const text = banner(en.node).querySelectorAll("[data-skill-default-diverge]")[0].textContent;
    assert.match(text, /Curator: drafts only \(propose\)/);
    assert.match(text, /Curator archives after 30 days \(auto\)/);
    const de = renderSkills(renderSkillsView, statusWith(AUTO, { hostModeConfig: "propose", hostModeObserved: "auto" }), { lang: "de" });
    const deText = banner(de.node).querySelectorAll("[data-skill-default-diverge]")[0].textContent;
    assert.match(deText, /Kurator: nur Entwürfe \(propose\)/);
    assert.match(deText, /Kurator archiviert nach 30 Tagen \(auto\)/);
  });
  it("an unknown raw mode stays as it is", () => {
    const { node } = renderSkills(renderSkillsView, statusWith(AUTO, { hostModeConfig: "weird", hostModeObserved: "auto" }));
    assert.match(banner(node).querySelectorAll("[data-skill-default-diverge]")[0].textContent, /weird/);
  });
});

describe("r3: a dismissed note is calm", () => {
  it("dismissed: neither warn nor info, and not more prominent than the offer", () => {
    const dismissed = renderSkills(renderSkillsView, statusWith({ notice: "skill-curator-auto", offer: false, dismissed: true }));
    const cls = banner(dismissed.node).className;
    assert.doesNotMatch(cls, /is-warn|is-danger|is-info/);
    assert.match(cls, /is-muted/);
    const offered = renderSkills(renderSkillsView, statusWith(AUTO));
    assert.match(banner(offered.node).className, /is-info/);
  });
  it("styles define the muted banner", () => {
    const src = readFileSync(new URL("../dist/control-ui/jev-key/styles.js", import.meta.url), "utf8");
    assert.match(src, /\.pb-banner\.is-muted/);
  });
});

describe("r4: slugs stay whole", () => {
  const long = "a-very-long-skill-name-that-would-not-fit-on-a-narrow-phone-screen-at-all";
  it("event slugs are nowrap code with a title and ellipsis class", () => {
    const events = [{ origin: "user", action: "create", skillName: long, createdAtMs: NOW - 5000 }, { origin: "user", action: "create", skillName: "alte-vorlage", createdAtMs: NOW - 5000 }];
    const { node } = renderSkills(renderSkillsView, statusWith(null, {}, events));
    const slugs = node.querySelectorAll("[data-skills-host-events]")[0].querySelectorAll("code");
    assert.equal(slugs.length, 2);
    for (const slug of slugs) {
      assert.match(slug.className, /pb-slug/);
      assert.equal(slug.getAttribute("title"), slug.textContent);
    }
    assert.equal(slugs[0].getAttribute("title"), long);
  });
  it("styles keep slugs on one line, cut with an ellipsis, inside the container", () => {
    const src = readFileSync(new URL("../dist/control-ui/jev-key/styles.js", import.meta.url), "utf8");
    const rule = src.match(/\.pb-slug\s*\{([^}]*)\}/);
    assert.ok(rule, "rule exists");
    assert.match(rule[1], /white-space:\s*nowrap/);
    assert.match(rule[1], /text-overflow:\s*ellipsis/);
    assert.match(rule[1], /max-width:\s*100%/);
    assert.match(rule[1], /overflow:\s*hidden/);
  });
});
