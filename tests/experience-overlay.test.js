// 7.26.0: ein Stufenwechsel gilt sofort, auch wenn der Host-Snapshot nach einem
// Write mit afterWrite "none" alt bleibt und das Plugin aus zwei Modulkopien
// (zwei Gate-Instanzen) registriert ist.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { GUARDED_SETTING_IDS } from "../lib/dashboard-settings.js";
import { resetExperienceOverlay } from "../lib/setup/experience-overlay.js";

const PLUGIN = "memory-lancedb-namespaced";
const levelsUrl = pathToFileURL(join(process.cwd(), "lib/setup/experience-levels.js")).href;
const copy = (name) => import(`${levelsUrl}?copy=${name}-${Math.random()}`);

beforeEach(() => resetExperienceOverlay());

function world(initial = {}) {
  // `file` ist, was mutateConfigFile schreibt; `snapshot` ist, was der Host der Runtime zeigt.
  const file = { plugins: { entries: { [PLUGIN]: { enabled: true, config: structuredClone(initial) } } } };
  let snapshot = structuredClone(initial);
  return {
    file,
    host: () => snapshot,
    setSnapshot: (next) => { snapshot = next; },
    api: {
      logger: { warn() {} },
      runtime: { config: { async mutateConfigFile({ mutate }) { await mutate(file); } } },
    },
  };
}

async function setup(initial = {}) {
  const w = world(initial);
  const a = await copy("a");
  const b = await copy("b");
  const cfg = resolveEffectiveConfig(initial);
  const gate = (mod) => mod.createExperienceGate({ cfg, readRaw: () => w.host(), ttlMs: 60_000 });
  const gateA = gate(a);
  const gateB = gate(b);
  const mutate = a.createExperienceMutator({ api: w.api, validate: resolveEffectiveConfig, guarded: GUARDED_SETTING_IDS, readHost: () => w.host(), onWritten: () => gateA.invalidate() });
  return { w, gateA, gateB, mutate, cfg };
}

test("two gate instances from two module copies see a write at the next call", async () => {
  const { gateA, gateB, mutate, w } = await setup();
  assert.equal(gateA.level("main").source, "unset");
  assert.equal(gateB.level("main").source, "unset");
  const result = await mutate({ scope: "global", level: "accurate", actor: "owner" });
  assert.equal(result.changed, true);
  assert.equal(w.host().experience, undefined, "the host snapshot stays old (afterWrite none)");
  assert.equal(gateA.level("main").level, "accurate");
  assert.equal(gateB.level("main").level, "accurate", "the other copy has a 60 s cache and still sees it");
  assert.equal(gateB.active(), true);
});

test("a later host value that differs from the one before the write drops the overlay: the host wins", async () => {
  const { gateA, gateB, mutate, w } = await setup();
  await mutate({ scope: "global", level: "accurate" });
  assert.equal(gateB.level("main").level, "accurate");
  // Der Host uebernimmt den Write (Reload): Wert aus der Datei, Overlay faellt weg.
  w.setSnapshot(structuredClone(w.file.plugins.entries[PLUGIN].config));
  gateA.invalidate();
  assert.equal(gateB.level("main").level, "accurate");
  // Der Host aendert sich danach von aussen: er gewinnt, das Overlay kommt nicht zurueck.
  w.setSnapshot({ experience: { level: "alive" } });
  gateB.invalidate();
  assert.equal(gateA.level("main").level, "alive");
  w.setSnapshot({});
  gateA.invalidate();
  assert.equal(gateB.level("main").source, "unset", "the old overlay is gone for good");
});

test("an external change while the overlay is active wins over it", async () => {
  const { gateA, gateB, mutate, w } = await setup();
  await mutate({ scope: "global", level: "aware" });
  assert.equal(gateA.level("main").level, "aware");
  w.setSnapshot({ experience: { level: "alive" } });
  gateB.invalidate();
  assert.equal(gateA.level("main").level, "alive");
  assert.equal(gateB.level("main").level, "alive");
});

test("invalidate is process-wide, and a second write replaces the overlay", async () => {
  const { gateA, gateB, mutate } = await setup();
  assert.equal(gateB.level("main").source, "unset");
  await mutate({ scope: "global", level: "aware" });
  await mutate({ scope: "main", level: "alive" });
  assert.equal(gateB.level("main").level, "alive");
  assert.equal(gateA.level("other").level, "aware");
  await mutate({ scope: "main", level: "" });
  assert.equal(gateB.level("main").level, "aware", "reset falls back to the base level");
});

test("without readHost no overlay is kept, and the cache of every copy is still dropped", async () => {
  const w = world();
  const a = await copy("a");
  const b = await copy("b");
  const gate = b.createExperienceGate({ cfg: resolveEffectiveConfig({}), readRaw: () => w.host(), ttlMs: 60_000 });
  gate.level("main");
  const mutate = a.createExperienceMutator({ api: w.api, validate: resolveEffectiveConfig, guarded: GUARDED_SETTING_IDS });
  await mutate({ scope: "global", level: "accurate" });
  w.setSnapshot({ experience: { level: "accurate" } });
  assert.equal(gate.level("main").level, "accurate");
});
