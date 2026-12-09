/**
 * tests/critical-window-limit.test.js
 *
 * classify-recent: Rückblick (criticalPush.lookbackHours, Vorgabe 24 h),
 * Kartendeckel je Lauf (maxCardsPerRun), Tageslimit laufintern fortgezählt und
 * nach lokaler Zeit, beide Werte im Dashboard änderbar.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createDbAdapter } from "../lib/db-adapter.js";
import { runClassifier } from "../lib/jobs/critical-classifier.js";
import { loadCounts, localDayKey, saveCounts } from "../lib/critical-push-state.js";
import { shouldPush } from "../lib/critical-push-classifier.js";
import {
  GUARDED_SETTING_IDS,
  createSettingMutator,
  dashboardSetting,
  parseSettingValue,
} from "../lib/dashboard-settings.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { criticalLookbackHours, criticalMaxCardsPerRun } from "../engine/jobs/internal-job-bodies.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const VECTOR_DIM = 8;
const AGENT = "window-agent";
const HOUR = 3_600_000;
const quiet = { info() {}, warn() {} };
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function tempBase(t) {
  const dir = makeTempDir("critical-window-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function loadFreshPlugin() {
  return import(`../index.js?critical-window=${Date.now()}-${Math.random()}`);
}

async function seed(baseDbPath, rows) {
  const plugin = await loadFreshPlugin();
  const db = new plugin.MemoryDB(join(baseDbPath, AGENT), VECTOR_DIM);
  const now = Date.now();
  for (const row of rows) {
    await db.store({
      vector: Array(VECTOR_DIM).fill(0.1),
      category: "fact",
      storedBy: AGENT,
      origin: "dm",
      trustLevel: "untrusted",
      status: "active",
      id: row.id,
      text: row.text,
      ...(row.type ? { type: row.type } : {}),
      createdAt: now - row.ageHours * HOUR,
    });
  }
  await db.shutdown();
}

// In-Memory-DB für die Läufe ohne LanceDB.
function memoryDb(cards) {
  const typed = new Map();
  return {
    typed,
    findRecentUnclassified: async () => cards.filter((c) => !typed.has(c.id)),
    updateCardType: async (_agent, id, type) => { typed.set(id, type); },
  };
}
const card = (n, extra = {}) => ({ id: `c${n}`, content: `Eva hat am ${n}. Mai Geburtstag`, title: "t", createdAt: 1_000 + n, ...extra });
const person = { complete: async () => ({ text: "person" }) };

describe("Rückblick-Fenster", () => {
  it("Vorgabe 24 h, Spanne 1-168 h, Müll fällt auf die Vorgabe", () => {
    assert.equal(criticalLookbackHours({}), 24);
    assert.equal(criticalLookbackHours(undefined), 24);
    assert.equal(criticalLookbackHours({ lookbackHours: 48 }), 48);
    assert.equal(criticalLookbackHours({ lookbackHours: 0 }), 1);
    assert.equal(criticalLookbackHours({ lookbackHours: 9999 }), 168);
    assert.equal(criticalLookbackHours({ lookbackHours: "abc" }), 24);
    assert.equal(criticalMaxCardsPerRun({}), 100);
    assert.equal(criticalMaxCardsPerRun({ maxCardsPerRun: 5000 }), 500);
  });

  it("das Schema kennt beide Schlüssel mit Vorgabe und Grenzen", () => {
    const schema = JSON.parse(readFileSync(new URL("../engine/config/engine-config.schema.json", import.meta.url), "utf8"));
    const props = schema.properties.criticalPush.properties;
    assert.deepEqual([props.lookbackHours.default, props.lookbackHours.minimum, props.lookbackHours.maximum], [24, 1, 168]);
    assert.deepEqual([props.maxCardsPerRun.default, props.maxCardsPerRun.minimum, props.maxCardsPerRun.maximum], [100, 1, 500]);
    assert.equal(props.maxPerDay.default, 3, "Tageslimit-Vorgabe bleibt");
  });

  it("erfasst eine 20 h alte unklassifizierte Karte, nicht die 30 h alte, und nie eine getypte", async (t) => {
    const base = tempBase(t);
    await seed(base, [
      { id: uuid(1), text: "Evas Geburtstag ist am 3. Mai.", ageHours: 20 },
      { id: uuid(2), text: "Vor 30 Stunden.", ageHours: 30 },
      { id: uuid(3), text: "Schon eingeordnet.", ageHours: 2, type: "geburtstag" },
    ]);
    const adapter = createDbAdapter({ basePath: base, logger: quiet });
    try {
      const ids = (await adapter.findRecentUnclassified(AGENT, { sinceMinutes: criticalLookbackHours({}) * 60 })).map((c) => c.id);
      assert.deepEqual(ids, [uuid(1)]);
      const wide = (await adapter.findRecentUnclassified(AGENT, { sinceMinutes: criticalLookbackHours({ lookbackHours: 48 }) * 60 }))
        .map((c) => c.id).sort();
      assert.deepEqual(wide, [uuid(1), uuid(2)], "weiteres Fenster nimmt die 30 h alte mit, die getypte nie");
      const narrow = await adapter.findRecentUnclassified(AGENT, { sinceMinutes: criticalLookbackHours({ lookbackHours: 12 }) * 60 });
      assert.equal(narrow.length, 0);
    } finally {
      await adapter.shutdown();
    }
  });

  it("klassifiziert eine Karte nur einmal: zweiter Lauf ruft das Modell nicht mehr", async (t) => {
    const base = tempBase(t);
    await seed(base, [{ id: uuid(1), text: "Evas Geburtstag ist am 3. Mai.", ageHours: 20 }]);
    const adapter = createDbAdapter({ basePath: base, logger: quiet });
    try {
      let calls = 0;
      const opts = {
        model: { complete: async () => { calls += 1; return { text: "geburtstag" }; } },
        statePath: join(base, "state"),
        sinceMinutes: 24 * 60,
        logger: quiet,
      };
      const first = await runClassifier(adapter, AGENT, opts);
      assert.equal(first.pushed, 1);
      const second = await runClassifier(adapter, AGENT, opts);
      assert.equal(second.pushed, 0, "kein Doppelpush");
      assert.equal(calls, 1, "keine Doppelklassifizierung");
    } finally {
      await adapter.shutdown();
    }
  });
});

describe("Kartendeckel je Lauf", () => {
  it("Adapter liefert bei Rückstau über 500 Zeilen die neuesten zuerst", async (t) => {
    const base = tempBase(t);
    // 520 Karten, älteste zuerst eingefügt; die 20 neuesten müssen im Ergebnis liegen.
    const rows = Array.from({ length: 520 }, (_, i) => ({ id: uuid(i + 1), text: `Karte ${i + 1}`, ageHours: 23 - i * 0.04 }));
    await seed(base, rows);
    const adapter = createDbAdapter({ basePath: base, logger: quiet });
    try {
      const got = await adapter.findRecentUnclassified(AGENT, { sinceMinutes: 24 * 60 });
      assert.equal(got.length, 500);
      const ids = new Set(got.map((c) => c.id));
      for (let i = 501; i <= 520; i += 1) assert.ok(ids.has(uuid(i)), `neueste Karte ${i} fehlt`);
      assert.ok(!ids.has(uuid(1)), "älteste fällt zuerst heraus");
    } finally {
      await adapter.shutdown();
    }
  });

  it("localDayKey: null wie undefined (nicht 1970)", () => {
    assert.equal(localDayKey(null, "UTC"), localDayKey(undefined, "UTC"));
    assert.notEqual(localDayKey(null, "UTC"), "1970-01-01");
  });

  it("nimmt die neuesten Karten zuerst und lässt den Rest für den nächsten Lauf", async (t) => {
    const cards = Array.from({ length: 10 }, (_, i) => card(i + 1));
    const db = memoryDb(cards);
    const seen = [];
    const model = { complete: async ({ prompt }) => { seen.push(prompt); return { text: "fakt" }; } };
    const statePath = tempBase(t);
    const first = await runClassifier(db, AGENT, { model, statePath, maxCardsPerRun: 4, logger: quiet });
    assert.equal(first.processed, 4);
    assert.equal(first.skippedCap, 6);
    assert.deepEqual([...db.typed.keys()].sort(), ["c10", "c7", "c8", "c9"]);
    const second = await runClassifier(db, AGENT, { model, statePath, maxCardsPerRun: 4, logger: quiet });
    assert.equal(second.processed, 4);
    assert.equal(db.typed.size, 8, "der Rückstau wird über Läufe abgebaut");
  });

  it("ohne Deckel verhält sich der Lauf wie bisher", async (t) => {
    const db = memoryDb(Array.from({ length: 7 }, (_, i) => card(i + 1)));
    const res = await runClassifier(db, AGENT, { model: { complete: async () => ({ text: "fakt" }) }, statePath: tempBase(t), logger: quiet });
    assert.equal(res.processed, 7);
    assert.equal(res.skippedCap, undefined);
  });
});

describe("Tageslimit", () => {
  it("zählt innerhalb eines Laufs fort: 5 kritische Karten, Limit 3, 3 Pushes", async (t) => {
    const statePath = tempBase(t);
    const sent = [];
    const db = memoryDb(Array.from({ length: 5 }, (_, i) => card(i + 1)));
    const now = new Date("2026-12-10T10:00:00Z");
    const res = await runClassifier(db, AGENT, {
      model: person, statePath, maxPerDay: 3, timeZone: "UTC", now,
      telegramSend: async (m) => { sent.push(m); }, logger: quiet,
    });
    assert.equal(res.pushed, 3);
    assert.equal(sent.length, 3);
    assert.equal(res.pushMessages.length, 3);
    assert.equal(loadCounts(AGENT, { stateDir: statePath })["2026-12-10"], 3, "persistiert");
    // Neuer Lauf desselben Tages mit frischen Karten: Limit ist ausgeschöpft.
    const again = await runClassifier(memoryDb([card(11), card(12)]), AGENT, {
      model: person, statePath, maxPerDay: 3, timeZone: "UTC", now, logger: quiet,
    });
    assert.equal(again.pushed, 0);
  });

  it("ein fehlgeschlagener Versand gibt den Platz wieder frei", async (t) => {
    const statePath = tempBase(t);
    let n = 0;
    const res = await runClassifier(memoryDb([card(1), card(2), card(3)]), AGENT, {
      model: person, statePath, maxPerDay: 2, timeZone: "UTC", now: new Date("2026-12-10T10:00:00Z"),
      telegramSend: async () => { n += 1; if (n === 1) throw new Error("down"); }, logger: quiet,
    });
    assert.equal(res.pushed, 1, "zwei Plätze, einer verbrannt durch Fehlschlag, der Rest kam nicht mehr dran");
    assert.equal(loadCounts(AGENT, { stateDir: statePath })["2026-12-10"], 1);
  });

  it("der Tag wechselt nach der injizierten Zeitzone, nicht nach UTC", () => {
    const at = new Date("2026-12-09T23:30:00Z");
    assert.equal(localDayKey(at, "UTC"), "2026-12-09");
    assert.equal(localDayKey(at, "Europe/Berlin"), "2026-12-10");
    assert.equal(localDayKey(at, "America/Los_Angeles"), "2026-12-09");
    assert.match(localDayKey(at, "Kein/Gebiet"), /^\d{4}-\d{2}-\d{2}$/, "unbekannte Zone fällt auf Systemzeit");
    assert.equal(shouldPush({ type: "person" }, { "2026-12-10": 3 }, { maxPerDay: 3, now: at, timeZone: "Europe/Berlin" }), false);
    assert.equal(shouldPush({ type: "person" }, { "2026-12-10": 3 }, { maxPerDay: 3, now: at, timeZone: "UTC" }), true);
  });

  it("nach lokalem Mitternachtswechsel zählt ein neuer Tag, über Neustart hinweg", async (t) => {
    const statePath = tempBase(t);
    saveCounts(AGENT, { "2026-12-09": 3 }, { stateDir: statePath });
    // 23:30 UTC = 00:30 am 10.12. in Berlin: der alte Zähler gilt nicht mehr.
    const berlin = await runClassifier(memoryDb([card(1)]), AGENT, {
      model: person, statePath, maxPerDay: 3, timeZone: "Europe/Berlin", now: new Date("2026-12-09T23:30:00Z"), logger: quiet,
    });
    assert.equal(berlin.pushed, 1);
    assert.deepEqual(loadCounts(AGENT, { stateDir: statePath }), { "2026-12-09": 3, "2026-12-10": 1 });
    // Zur selben Zeit in UTC-Lesart wäre es noch der 09.12. mit 3/3.
    const utc = await runClassifier(memoryDb([card(2)]), AGENT, {
      model: person, statePath, maxPerDay: 3, timeZone: "UTC", now: new Date("2026-12-09T23:30:00Z"), logger: quiet,
    });
    assert.equal(utc.pushed, 0);
  });

  it("ohne Angaben gilt weiter die Vorgabe 3 und die lokale Zeit", async (t) => {
    const res = await runClassifier(memoryDb(Array.from({ length: 6 }, (_, i) => card(i + 1))), AGENT, {
      model: person, statePath: tempBase(t), logger: quiet,
    });
    assert.equal(res.pushed, 3);
  });
});

describe("Dashboard", () => {
  const ids = ["criticalPush.maxPerDay", "criticalPush.lookbackHours", "criticalPush.maxCardsPerRun"];

  it("beide Werte sind schreibbar (nicht geschützt) und innerhalb der Spanne", () => {
    for (const id of ids) {
      assert.ok(dashboardSetting(id), id);
      assert.equal(GUARDED_SETTING_IDS.has(id), false, `${id} braucht kein operator.admin`);
    }
    const lookback = dashboardSetting("criticalPush.lookbackHours");
    assert.equal(lookback.defaultValue, 24);
    assert.deepEqual(parseSettingValue(lookback, "72"), { ok: true, value: 72 });
    assert.equal(parseSettingValue(lookback, "0").ok, false);
    assert.equal(parseSettingValue(lookback, "169").ok, false);
    assert.equal(parseSettingValue(lookback, "1.5").ok, false);
    assert.equal(dashboardSetting("criticalPush.maxPerDay").defaultValue, 3);
  });

  it("Deutsch und Englisch sind vorhanden", async () => {
    const { SETTINGS_DE, UNITS_DE } = await import("../dist/control-ui/jev-key/catalog-de.js");
    for (const id of ids) {
      assert.ok(SETTINGS_DE[id]?.label && SETTINGS_DE[id]?.help, id);
      assert.ok(dashboardSetting(id).label && dashboardSetting(id).hint, id);
    }
    assert.ok(UNITS_DE.hours);
  });

  it("die Aktion schreibt die Werte, und der Job liest sie aus der neuen Config", async (t) => {
    const draft = { plugins: { entries: { "memory-lancedb-namespaced": { config: { criticalPush: { enabled: true, buttons: true } } } } } };
    const mutate = createSettingMutator({
      api: { runtime: { config: { async mutateConfigFile(request) { return request.mutate(draft); } } } },
      validate: resolveEffectiveConfig,
    });
    await mutate({ id: "criticalPush.lookbackHours", value: "72" });
    await mutate({ id: "criticalPush.maxPerDay", value: "2" });
    await mutate({ id: "criticalPush.maxCardsPerRun", value: "5" });
    await assert.rejects(() => mutate({ id: "criticalPush.lookbackHours", value: "500" }), /Invalid setting/);
    const raw = draft.plugins.entries["memory-lancedb-namespaced"].config;
    assert.equal(raw.criticalPush.buttons, true, "Nachbarschlüssel bleiben");
    const effective = resolveEffectiveConfig(raw);
    const cp = effective.criticalPush;
    assert.equal(criticalLookbackHours(cp), 72);
    assert.equal(criticalMaxCardsPerRun(cp), 5);
    // So reicht der Job die Werte an den Lauf weiter.
    let askedMinutes = null;
    const db = {
      findRecentUnclassified: async (_a, o) => { askedMinutes = o.sinceMinutes; return Array.from({ length: 9 }, (_, i) => card(i + 1)); },
      updateCardType: async () => {},
    };
    const res = await runClassifier(db, AGENT, {
      model: person,
      statePath: tempBase(t),
      sinceMinutes: criticalLookbackHours(cp) * 60,
      maxCardsPerRun: criticalMaxCardsPerRun(cp),
      maxPerDay: cp.maxPerDay ?? 3,
      timeZone: "UTC",
      logger: quiet,
    });
    assert.equal(askedMinutes, 72 * 60);
    assert.equal(res.processed, 5);
    assert.equal(res.pushed, 2);
  });

  it("ohne Eintrag bleibt das Bestandsverhalten: 24 h, 100 Karten", () => {
    const cp = resolveEffectiveConfig({}).criticalPush || {};
    assert.equal(criticalLookbackHours(cp), 24);
    assert.equal(criticalMaxCardsPerRun(cp), 100);
    assert.equal(cp.maxPerDay ?? 3, 3);
  });
});
