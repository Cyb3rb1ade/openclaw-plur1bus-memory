// 7.26.0: Drei Quellen kennen die Standardwerte der Funktionen: das Manifest
// (Schema), lib/feature-definitions.js und das Dashboard
// (CANONICAL_FEATURE_OVERRIDES). Die Stufe "komplett" soll genau dem
// entsprechen, was ein Bestand ohne Stufe ohnehin tut (manifestConfigDefaults).
import test from "node:test";
import assert from "node:assert/strict";

import { FEATURE_DEFINITIONS } from "../lib/feature-definitions.js";
import { DASHBOARD_SETTINGS, canonicalFeatureSpec, settingValue } from "../lib/dashboard-settings.js";
import { manifestConfigDefaults } from "../lib/setup/config-contract.js";
import {
  EXPERIENCE_FEATURES,
  EXPERIENCE_LEVELS,
  classifyExperienceState,
  levelValue,
  previewExperienceLevel,
  featureEnabled,
} from "../lib/setup/experience-levels.js";

const defaults = manifestConfigDefaults();
const at = (obj, path) => path.reduce((cur, seg) => (cur && typeof cur === "object" ? cur[seg] : undefined), obj);
// reactionNudge ist auto|true|false; "auto" zaehlt als an.
const asOn = (value) => value !== false;

test("jede Funktion der Stufentabelle hat in Manifest, Definition und Dashboard denselben Standard", () => {
  for (const feature of EXPERIENCE_FEATURES) {
    const manifest = asOn(at(defaults, feature.path));
    assert.equal(manifest, feature.defaultValue, `${feature.id}: Tabelle weicht vom Manifest ab`);
    const definition = FEATURE_DEFINITIONS.find((d) => d.name === feature.id);
    if (definition) {
      const spec = canonicalFeatureSpec(definition);
      assert.deepEqual([...spec.path], [...feature.path], `${feature.id}: Pfad`);
      assert.equal(spec.defaultValue, manifest, `${feature.id}: canonicalFeatureSpec weicht ab`);
    }
    const setting = DASHBOARD_SETTINGS.find((s) => s.id === `feature.${feature.id}` || s.path.join(".") === feature.path.join("."));
    assert.ok(setting, `${feature.id}: im Dashboard nicht schaltbar`);
    assert.equal(asOn(settingValue({}, setting)), manifest, `${feature.id}: Dashboard zeigt ohne Config einen anderen Wert`);
  }
});

test("die Standardwerte in feature-definitions.js stimmen mit dem Manifest ueberein", () => {
  for (const definition of FEATURE_DEFINITIONS) {
    const manifest = at(defaults, definition.path);
    assert.equal(asOn(manifest), definition.defaultValue, `${definition.name}: ${definition.path.join(".")}`);
  }
});

test("Stufe komplett = Manifest-Standard, mit zwei benannten Ausnahmen", () => {
  const caps = { vault: true, skillWorkshop: true };
  const state = classifyExperienceState(defaults, "main", { capabilities: caps });
  assert.equal(state.state, "unchosen");
  assert.equal(state.nearest, "komplett");
  assert.deepEqual(state.deviations, [], "ohne Stufe verhaelt sich der Bestand wie komplett");

  const preview = previewExperienceLevel(defaults, "komplett", "main", { raw: {}, capabilities: caps });
  assert.deepEqual(preview.on, [], "komplett schaltet gegenueber dem Standard nichts ein");
  assert.deepEqual(preview.off, [], "komplett schaltet gegenueber dem Standard nichts aus");
  assert.deepEqual(preview.noEffect, []);

  // Ausnahme 1: ohne Vault bleiben Bridge und Reviews aus, obwohl der Standard "an" sagt.
  const noVault = previewExperienceLevel(defaults, "komplett", "main", { raw: {}, capabilities: { vault: false, skillWorkshop: true } });
  assert.deepEqual([...noVault.noEffect].sort(), ["eveningReview", "morningReview", "obsidianBridge"]);
  for (const id of ["obsidianBridge", "morningReview", "eveningReview"]) {
    assert.equal(featureEnabled(defaults, "main", id, { raw: { experience: { level: "komplett" } }, capabilities: { vault: false } }), false, id);
  }

  // Ausnahme 2: die Stufe hebt die Obergrenze fuer Promotionen von 0 (unbegrenzt) auf 8.
  assert.equal(defaults.schicht15.maxPromotionsPerRun, 0);
  assert.equal(levelValue(defaults, "main", "schicht15.maxPromotionsPerRun", 0, { raw: { experience: { level: "komplett" } } }), 8);
  assert.equal(levelValue(defaults, "main", "schicht15.maxPromotionsPerRun", 0, { raw: { experience: { level: "genau" } } }), 0);
  assert.equal(levelValue(defaults, "main", "schicht15.maxPromotionsPerRun", 3, { raw: { experience: { level: "komplett" }, schicht15: { maxPromotionsPerRun: 3 } } }), 3);
});

test("die Zahl der abgeschalteten Funktionen sinkt mit jeder Stufe bis auf null", () => {
  const caps = { vault: true, skillWorkshop: true };
  let previous = -1;
  for (const level of EXPERIENCE_LEVELS) {
    const preview = previewExperienceLevel(defaults, level, "main", { raw: {}, capabilities: caps });
    const offCount = preview.off.length;
    if (previous >= 0) assert.ok(offCount <= previous, `${level} schaltet nicht mehr aus als die Stufe darunter`);
    previous = offCount;
  }
  assert.equal(previous, 0, "komplett schaltet nichts aus");
});
