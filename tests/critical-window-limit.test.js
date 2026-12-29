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
  await db.storeBatch(rows.map(row => ({
      vector: Array(VECTOR_DIM).fill(0.1),
      category: "fact",
      storedBy: AGENT,
      origin: "dm",
      trustLevel: "untrusted",
      status: "active",
      id: row.id,
      text: row.text,
      ...(row.type ? { type: row.type } : {}),
      ...(row.memoryKind ? { memoryKind: row.memoryKind, reminderStatus: "cancelled" } : {}),
      createdAt: now - row.ageHours * HOUR,
  })));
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
    assert.equal(n, 3);
    assert.equal(res.errors, 1);
    assert.equal(res.pushed, 2, "der dritte Versuch nutzt den freigegebenen Platz");
    assert.equal(loadCounts(AGENT, { stateDir: statePath })["2026-12-10"], 2);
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

it("O-3 binds the classifier counter to host state", async t => {
  const { createInternalJobBodies } = await import("../engine/jobs/internal-job-bodies.js");
  const stateDir = join(tempBase(t), "new-host-state");
  const run = createInternalJobBodies({
    host: { stateDir, logger: quiet }, cfg: { criticalPush: { maxPerDay: 1 } }, baseDbPath: tempBase(t),
    memoryDbAdapter: memoryDb([card(1), card(2)]), formatJsonCommandResult: value => value,
    createFeatureRoute: () => ({ runtimeLlm: person }), callLlm: async () => "person",
  });
  const result = await run("classify-recent", { input: { commandCtx: { agentId: AGENT } } });
  assert.equal(result.pushed, 1);
  assert.deepEqual(Object.values(loadCounts(AGENT, { stateDir: join(stateDir, "memory", "_critical-push-state") })), [1]);
});

it("N43-2-3 a late classifier cannot undo confirmation or book a second push", async t => {
  const base = tempBase(t);
  await seed(base, [{ id: uuid(1), text: "Evas Geburtstag ist am 3. Mai.", ageHours: 1 }]);
  const adapter = createDbAdapter({ basePath: base, logger: quiet });
  t.after(() => adapter.shutdown());
  const opts = { model: person, statePath: join(base, "state"), logger: quiet };
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const late = runClassifier(adapter, AGENT, { ...opts, model: {
    complete() { started.resolve(); return response.promise; },
  } });
  await started.promise;
  assert.equal((await runClassifier(adapter, AGENT, opts)).pushed, 1);
  assert.ok((await adapter.markCriticalAccepted(AGENT, uuid(1), "person")).ok);
  response.resolve({ text: "person" });
  const result = await late;
  assert.equal(result.pushed, 0);
  assert.equal(result.classified, 0);
  assert.equal(result.errors, 0);
  assert.deepEqual(await adapter.findPendingCriticalReviews(AGENT), []);
});

it("N44-2-3 expired cards cannot cover a valid entry or consume the model budget", async t => {
  const rows = [card(2, { expiresAt: Date.now() - 1 }), card(1, { expiresAt: 0 })];
  let predicate;
  const adapter = createDbAdapter({ basePath: tempBase(t), logger: quiet, getTable: async () => ({
    schema: async () => ({ fields: [...Object.keys(rows[0]), "type", "confirmed"].map(name => ({ name })) }),
    query: () => ({ where(sql) { predicate = sql; return this; }, select() { return this; },
      limit() { return this; }, async toArray() { return rows.map((row, i) => ({ ...row, id: uuid(2 - i) })); } }),
  }) });
  t.after(() => adapter.shutdown());
  const db = memoryDb(rows);
  await runClassifier(db, AGENT, { model: person, statePath: tempBase(t), maxCardsPerRun: 1, logger: quiet });
  assert.deepEqual([...db.typed.keys()], ["c1"]);
  assert.deepEqual((await adapter.findRecentUnclassified(AGENT)).map(c => c.id), [uuid(1)]);
  assert.match(predicate, /expiresAt > \d+/);
});

it("N44-2-7 overlapping runs compete for one daily slot", async t => {
  const statePath = tempBase(t);
  const opts = { model: person, statePath, maxPerDay: 1, maxCardsPerRun: 1, timeZone: "UTC",
    now: new Date("2026-12-10T10:00:00Z"), logger: quiet };
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const first = runClassifier(memoryDb([card(1)]), AGENT, { ...opts, model: { complete: async () => {
    started.resolve();
    await resume.promise;
    return { text: "person" };
  } } });
  await started.promise;
  const second = await runClassifier(memoryDb([card(2)]), AGENT, opts);
  resume.resolve();
  assert.equal(second.pushed, 1);
  assert.equal((await first).pushed, 0);
  assert.deepEqual(loadCounts(AGENT, { stateDir: statePath }), { "2026-12-10": 1 });
});

it("N44-2-7 refund an explicit negative delivery receipt before the next run", async t => {
  const opts = { model: person, statePath: tempBase(t), logger: quiet, maxPerDay: 1 };
  const failed = await runClassifier(memoryDb([card(1)]), AGENT, { ...opts, telegramSend: async () => ({ ok: false }) });
  assert.equal(failed.pushed, 0);
  assert.equal((await runClassifier(memoryDb([card(2)]), AGENT, opts)).pushed, 1);
});

it("N45-1-6/N45-2-4 charge the day of reservation even when yesterday was full", async t => {
  const statePath = tempBase(t);
  saveCounts(AGENT, { "2026-12-09": 1 }, { stateDir: statePath });
  let now = new Date("2026-12-09T22:59:00Z");
  const opts = { now: () => now, maxPerDay: 1, timeZone: "Europe/Berlin", statePath, model: { complete() {
    now = new Date("2026-12-09T23:01:00Z");
    return { text: "person" };
  } } };
  assert.equal((await runClassifier(memoryDb([card(1)]), AGENT, opts)).pushed, 1);
  assert.equal((await runClassifier(memoryDb([card(2)]), AGENT, opts)).pushed, 0);
  assert.deepEqual(loadCounts(AGENT, { stateDir: statePath }), { "2026-12-09": 1, "2026-12-10": 1 });
});

it("N49-1-2 N49-1-3 N45-1-4/N45-2-5 release only definitely unsent Critical messages in the gateway", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { createInternalJobBodies } = await import("../engine/jobs/internal-job-bodies.js");
  const { createFeatureCronGatewayHandler } = await import("../lib/setup/feature-cron-plugin-runtime.js");
  for (const [mode, expected] of [["missing", 0], ["ambiguous", 0], ["negative", 0], ["partial", 1],
    ["uncertainButton", 2], ["uncertainText", 3], ["success", 3], ["reserve", 0], ["refund", 0], ["persistent", 1]]) {
    const stateDir = tempBase(t);
    const partial = ["partial", "uncertainButton"].includes(mode);
    const run = createInternalJobBodies({
      host: { stateDir, logger: quiet, capabilities: { pushCriticalButtons: async ({ result }) => ({
        sent: 1, uncertain: mode === "uncertainButton", unsentTexts: result.pushMessages.slice(1).map(item => item.text),
      }) } }, cfg: { criticalPush: { maxPerDay: 3, buttons: partial } }, baseDbPath: tempBase(t),
      memoryDbAdapter: memoryDb([card(1), card(2), card(3)]), formatJsonCommandResult: value => value,
      createFeatureRoute: () => ({ runtimeLlm: person }), callLlm: async () => "person",
    });
    let outcome, target;
    const job = { agentId: AGENT, payload: { message: "/plur1bus internal classify-recent" } };
    const handler = createFeatureCronGatewayHandler({
      config: { bindings: [{ agentId: AGENT, match: { channel: "telegram" } }],
        channels: { telegram: { botToken: "test", defaultTo: "123" } } },
      runFeatureCommand: async commandCtx => {
        const result = await run("classify-recent", { input: { commandCtx, cronInternal: true } });
        assert.deepEqual(result, { text: "NO_REPLY" });
        return result;
      },
      sendReview: async msg => {
        target = msg;
        if (mode === "uncertainText") throw new Error();
        return mode === "success" ? { ok: true } : { outcome: "not_sent" };
      },
    });
    const targets = ["missing", "reserve", "refund", "persistent"].includes(mode) ? [] : mode === "ambiguous" ? ["123", "456"] : ["123"];
    const context = { cron: { list: async () => targets.map(to => ({ ...job, delivery: { mode: "announce", channel: "telegram", to } })) } };
    const rename = fs.renameSync;
    const file = join(stateDir, "memory", "_critical-push-state", AGENT + ".json");
    let attempts = 0;
    try {
      fs.renameSync = (from, to) => {
        if (to === file) {
          attempts++;
          if ((mode === "reserve" && attempts === 2) || (mode === "refund" && attempts === 4)
              || (mode === "persistent" && [4, 5].includes(attempts))) throw new Error("busy");
        }
        return rename(from, to);
      };
      syncBuiltinESMExports();
      await handler({ params: { agentId: AGENT, feature: "classify-recent" }, respond: ok => { outcome = ok; }, context });
    } finally {
      fs.renameSync = rename;
      syncBuiltinESMExports();
    }
    assert.equal(outcome, mode === "success", mode);
    if (targets.length === 1) assert.equal(target?.accountId, "default", mode);
    else assert.equal(target, undefined, mode);
    if (mode === "partial" || mode === "success") {
      assert.equal((target.text.match(/PLUR1BUS hat eine Erinnerung/g) ?? []).length, partial ? 2 : 3);
      assert.match(target.text, /\/plur1bus critical accept /);
    }
    assert.deepEqual(Object.values(loadCounts(AGENT, { stateDir: join(stateDir, "memory", "_critical-push-state") })), [expected], mode);
  }
});

it("N45-2-3 defer the entire split message when its parts cross the batch limit", async t => {
  const unrelated = Array.from({ length: 499 }, (_, i) => ({ id: uuid(i + 1), createdAt: 2000, text: "Other" }));
  const message = ["Evas Geburtstag. Reise nach Bonn.", "Evas Geburtstag.", "Reise nach Bonn."].map((text, i) => ({
    id: uuid(500 + i), sourceTurnId: "turn", chunkGroupId: i ? "group" : "", text, createdAt: 1000,
  }));
  let rows = [...unrelated, ...message];
  const adapter = createDbAdapter({ basePath: tempBase(t), logger: quiet, getTable: async () => ({
    schema: async () => ({ fields: [...Object.keys(message[0]), "type", "confirmed"].map(name => ({ name })) }),
    query: () => ({ where() { return this; }, select() { return this; }, limit() { return this; }, async toArray() { return rows; } }),
  }) });
  t.after(() => adapter.shutdown());
  assert.deepEqual((await adapter.findRecentUnclassified(AGENT)).map(c => c.id), unrelated.map(r => r.id));
  rows = [message[1], message[0], message[2]];
  const updates = [];
  const result = await runClassifier({ findRecentUnclassified: adapter.findRecentUnclassified,
    updateCardType: async (...args) => { updates.push(args); } }, AGENT, {
    model: person, statePath: tempBase(t), maxCardsPerRun: 1, logger: quiet,
  });
  assert.equal(result.pushed, 1);
  assert.deepEqual(updates.map(args => args.slice(1, 4)), [[uuid(500), "person", [uuid(501), uuid(502)]]]);
});

it("N45-2-6 enforce retention expiry on lists, stale review and decisions", async t => {
  const predicates = [], writes = [];
  const row = { id: uuid(1), createdAt: 1000, confirmed: 0, type: "person", expiresAt: Date.now() - 1, status: "active" };
  const adapter = createDbAdapter({ basePath: tempBase(t), logger: quiet, getTable: async () => ({
    schema: async () => ({ fields: [...Object.keys(row), "type", "confirmed"].map(name => ({ name })) }),
    query: () => ({ where(sql) { predicates.push(sql); return this; }, select() { return this; },
      limit() { return this; }, async toArray() { return [row]; } }),
    update: async args => { writes.push(args); return { rowsUpdated: 1 }; },
  }) });
  t.after(() => adapter.shutdown());
  assert.deepEqual(await adapter.findPendingCriticalReviews(AGENT, { forReferences: true }), []);
  assert.deepEqual(await adapter.findUnconfirmedCritical(AGENT, { olderThan: 1500 }), []);
  assert.equal(predicates.filter(sql => /expiresAt > \d+/.test(sql)).length, 2);
  assert.equal((await adapter.markCriticalAccepted(AGENT, row.id)).ok, false);
  assert.equal((await adapter.markCriticalRejected(AGENT, row.id)).ok, false);
  assert.deepEqual(writes, []);
  row.expiresAt = 0;
  assert.equal((await adapter.markCriticalAccepted(AGENT, row.id)).ok, true);
  assert.match(writes[0].where, /expiresAt > \d+/);
});

it("N46-2-3 complete selected turns across the initial 5000-row read", async t => {
  const now = Date.now();
  const unrelated = Array.from({ length: 4999 }, (_, i) => ({ id: uuid(i + 1), createdAt: now - 20, text: "Other", sourceTurnId: "" }));
  const message = ["Evas Geburtstag. Reise nach Bonn.", "Evas Geburtstag.", "Reise nach Bonn."].map((text, i) => ({
    id: uuid(5000 + i), sourceTurnId: "turn", chunkGroupId: i ? "group" : "", text, createdAt: now,
  }));
  let rows = [...unrelated, ...message];
  const adapter = createDbAdapter({ basePath: tempBase(t), logger: quiet, getTable: async () => ({
    schema: async () => ({ fields: [...Object.keys(message[0]), "type", "confirmed"].map(name => ({ name })) }),
    query: () => ({ where(sql) { this.turn = /sourceTurnId IN/.test(sql); return this; }, select() { return this; },
      limit(count) { this.count = count; return this; },
      async toArray() { return rows.filter(r => !this.turn || r.sourceTurnId === "turn").slice(0, this.count); } }),
  }) });
  t.after(() => adapter.shutdown());
  const updates = [];
  const db = { findRecentUnclassified: adapter.findRecentUnclassified,
    updateCardType: async (_, id, type, parts) => {
      updates.push([id, type, ...parts]);
      rows = rows.filter(r => r.id !== id && !parts.includes(r.id));
    } };
  const opts = { model: person, statePath: tempBase(t), maxCardsPerRun: 1, logger: quiet };
  await runClassifier(db, AGENT, opts);
  assert.deepEqual(updates, [[uuid(5000), "person", uuid(5001), uuid(5002)]]);
  assert.equal((await db.findRecentUnclassified(AGENT)).some(c => c.sourceTurnId), false);
});

it("N46-2-4 empty replies leave the entire message eligible for a retry", async t => {
  const db = memoryDb([card(1)]);
  const opts = { statePath: tempBase(t), logger: quiet };
  for (const text of [null, "", "   "]) {
    const result = await runClassifier(db, AGENT, { ...opts, model: { complete: async () => ({ text }) } });
    assert.equal(result.errors, 1);
    assert.equal(db.typed.size, 0);
  }
  assert.equal((await runClassifier(db, AGENT, { ...opts, model: person })).pushed, 1);
});

it("N46-2-5 late classifications get a full response window across restarts", async t => {
  const base = tempBase(t);
  await seed(base, [{ id: uuid(1), text: "Evas Geburtstag", ageHours: 30 },
    { id: uuid(2), type: "person", text: "Legacy", ageHours: 30 }]);
  const first = createDbAdapter({ basePath: base, logger: quiet });
  try {
    assert.equal((await runClassifier(first, AGENT, { model: person, statePath: join(base, "state"),
      sinceMinutes: 48 * 60, logger: quiet })).classified, 1);
  } finally { await first.shutdown(); }
  const adapter = createDbAdapter({ basePath: base, logger: quiet });
  t.after(() => adapter.shutdown());
  const stale = async olderThan => (await adapter.findUnconfirmedCritical(AGENT, { olderThan })).map(r => r.id).sort();
  assert.deepEqual(await stale(Date.now() - 23 * HOUR), [uuid(2)]);
  assert.deepEqual(await stale(Date.now() + HOUR), [uuid(1), uuid(2)]);
});

it("N46-2-6 a decision during inference frees the slot for the next open card", async t => {
  const base = tempBase(t);
  await seed(base, [1, 2].map(n => ({ id: uuid(n), text: "Eva " + n, ageHours: n })));
  const adapter = createDbAdapter({ basePath: base, logger: quiet });
  t.after(() => adapter.shutdown());
  let calls = 0;
  const result = await runClassifier(adapter, AGENT, { model: { async complete() {
    if (++calls === 2) assert.ok((await adapter.markCriticalAccepted(AGENT, uuid(1))).ok);
    return { text: "person" };
  } }, maxPerDay: 1, statePath: tempBase(t), logger: quiet });
  assert.equal(calls, 2);
  assert.deepEqual(result.pushMessages.map(m => m.id), [uuid(2)]);
});

it("N46-2-7 count a slot released during a concurrent classification", async t => {
  const opts = { model: person, statePath: tempBase(t), maxPerDay: 1, logger: quiet };
  let refund;
  await runClassifier(memoryDb([card(1)]), AGENT, { ...opts, onReserved: release => { refund = release; } });
  const result = await runClassifier(memoryDb([card(2)]), AGENT, { ...opts, model: { complete() { refund(); return { text: "person" }; } } });
  assert.equal(result.pushed, 1);
});

it("N46-2-8 prune old quota days under the regular reservation lock", async t => {
  const statePath = tempBase(t);
  saveCounts(AGENT, { "2026-12-01": 1, "2026-12-02": 2 }, { stateDir: statePath });
  await runClassifier(memoryDb([card(1)]), AGENT, { model: person, statePath, now: new Date("2026-12-08T23:30:00Z"),
    timeZone: "Europe/Berlin", logger: quiet });
  assert.deepEqual(loadCounts(AGENT, { stateDir: statePath }), { "2026-12-02": 2, "2026-12-09": 1 });
});

it("N47-2-1 reminder rows stay outside critical classification and pending decisions", async t => {
  const base = tempBase(t);
  await seed(base, [{ id: uuid(1), text: "Birthday", ageHours: 2, memoryKind: "reminder" },
    { id: uuid(2), text: "Old reminder", ageHours: 2, memoryKind: "reminder", type: "person" },
    { id: uuid(3), text: "Eva", ageHours: 1 }]);
  const db = createDbAdapter({ basePath: base, logger: quiet });
  t.after(() => db.shutdown());
  const result = await runClassifier(db, AGENT, { model: person, statePath: tempBase(t), logger: quiet });
  assert.deepEqual(result.pushMessages.map(m => m.id), [uuid(3)]);
  assert.deepEqual((await db.findPendingCriticalReviews(AGENT)).map(c => c.id), [uuid(3)]);
  assert.deepEqual((await db.findUnconfirmedCritical(AGENT, { olderThan: Date.now() + HOUR })).map(c => c.id), [uuid(3)]);
  assert.equal((await db.updateCardType(AGENT, uuid(1), "person", [], { onlyUnclassified: true })).ok, false);
  assert.equal((await db.markCriticalAccepted(AGENT, uuid(2))).ok, false);
});
