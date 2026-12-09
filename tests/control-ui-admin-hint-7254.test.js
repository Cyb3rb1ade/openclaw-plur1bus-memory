/**
 * tests/control-ui-admin-hint-7254.test.js — 7.25.4: where an action needs
 * operator.admin (skill approve/withdraw, guarded switches, re-embedding), the
 * dashboard tells the owner how to grant it: approve the device's pending
 * request with `openclaw devices approve` on the gateway host.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";
import { renderSettingRow } from "../lib/setup/control-ui/views.js";
import { dashboardSetting } from "../lib/dashboard-settings.js";

describe("admin hint with a short way to grant operator.admin (7.25.4)", () => {
  for (const lang of ["en", "de"]) {
    it(`skill miner hint names the fix in ${lang}`, () => {
      const text = createTranslator(lang).t("skillsAdminRequired");
      assert.match(text, /operator\.admin/);
      assert.match(text, /openclaw devices list/);
      assert.match(text, /openclaw devices approve/);
      assert.match(text, /--latest/);
    });
  }

  it("SSR admin-only hint (guarded switch) names the fix in both languages", () => {
    const guarded = dashboardSetting("recall.contextWeighting.enabled");
    assert.equal(guarded?.guarded, true, "contextWeighting is a guarded switch");
    const html = renderSettingRow(guarded, { mode: "all", tokens: null }, [], null);
    assert.match(html, /openclaw devices approve/);
    assert.match(html, /To grant it/);
    assert.match(html, /Freigeben: auf dem Gateway-Rechner/);
  });
});
