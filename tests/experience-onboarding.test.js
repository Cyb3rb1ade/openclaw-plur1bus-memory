import test from "node:test";
import assert from "node:assert/strict";

import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { createExperienceGate, createExperienceMutator } from "../lib/setup/experience-levels.js";
import { GUARDED_SETTING_IDS } from "../lib/dashboard-settings.js";
import {
  CHAT_KEY_ENV_NAMES,
  SETUP_PROFILE_LEVEL_ALIASES,
  detectChatKey,
  isNewInstallation,
  logUnchosenOnce,
  parseExperienceLevelWord,
  worstExperienceState,
  renderExperienceLine,
  renderExperienceQuestion,
  suggestExperienceLevel,
} from "../lib/setup/experience-onboarding.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";

const gateOver = (raw) => createExperienceGate({ cfg: resolveEffectiveConfig(raw), readRaw: () => raw, ttlMs: 0 });

test("Stufenwoerter: Gross-/Kleinschreibung egal, alte Arbeitsnamen und Profilnamen sind keine Stufen", () => {
  assert.equal(parseExperienceLevelWord("Aware"), "aware");
  assert.equal(parseExperienceLevelWord(" aware "), "aware");
  assert.equal(parseExperienceLevelWord("ACCURATE"), "accurate");
  assert.equal(parseExperienceLevelWord("active"), "active");
  assert.equal(parseExperienceLevelWord("Alive"), "alive");
  for (const word of ["light", "precise", "thoughtful", "complete", "leicht", "genau", "mitdenkend", "komplett", "safe", "recommended", "", "custom", undefined, 3, "accurate; drop"]) assert.equal(parseExperienceLevelWord(word), null, String(word));
  assert.deepEqual({ ...SETUP_PROFILE_LEVEL_ALIASES }, { safe: "aware", recommended: "accurate" });
});

test("Vorschlag: ohne Chat- und Reranker-Schluessel aware, sonst accurate", () => {
  assert.deepEqual(suggestExperienceLevel({}), { level: "aware", reason: "no-keys", rerankerMissing: false });
  assert.deepEqual(suggestExperienceLevel({ hasChatKey: true }), { level: "accurate", reason: "keys", rerankerMissing: true });
  assert.deepEqual(suggestExperienceLevel({ hasRerankerKey: true }), { level: "accurate", reason: "keys", rerankerMissing: false });
});

test("Chat-Schluessel: Direkt-Zugang oder Umgebungsvariable, nie der Host-Standard allein", () => {
  assert.equal(detectChatKey([{ kind: "openclaw-default" }, null], {}), false);
  assert.equal(detectChatKey([{ kind: "direct-override" }], {}), true);
  assert.equal(detectChatKey([], { [CHAT_KEY_ENV_NAMES[0]]: "sk-x" }), true);
  assert.equal(detectChatKey([], { [CHAT_KEY_ENV_NAMES[0]]: "  " }), false);
});

test("neue Installation: weder Stufe noch bestaetigtes Profil; setupProfile allein zaehlt nicht", () => {
  assert.equal(isNewInstallation({}), true);
  assert.equal(isNewInstallation(null), true);
  assert.equal(isNewInstallation({ featuresConfirmedAt: "2026-12-01T00:00:00.000Z" }), false);
  assert.equal(isNewInstallation({ experience: { level: "accurate" } }), false);
  assert.equal(isNewInstallation({ experience: { agents: { main: "aware" } } }), false);
  assert.equal(isNewInstallation({ setupProfile: "recommended" }), true, "ein Profilname ist keine Wahl der Stufe");
});

test("Zustandszeile: Ungewaehlt, Stufe, Eigene Auswahl", () => {
  const unchosen = gateOver({}).state("main");
  assert.match(renderExperienceLine(unchosen, "de"), /Ungewählt.*wie bisher.*Alive/);
  assert.match(renderExperienceLine(unchosen, "en"), /unchosen.*as before/);
  const chosen = gateOver({ experience: { level: "accurate" } }).state("main");
  assert.equal(chosen.state, "level");
  assert.match(renderExperienceLine(chosen, "de"), /Accurate \(global\) — Bessere Treffer/);
  const custom = gateOver({ experience: { level: "accurate" }, reranker: { enabled: false }, semanticLens: { enabled: false } }).state("main");
  assert.equal(custom.state, "custom");
  assert.match(renderExperienceLine(custom, "de"), /Eigene Auswahl \(nächste Stufe Accurate, 2 Abweichungen\)/);
  const perAgent = gateOver({ experience: { level: "accurate", agents: { eva: "aware" } } }).state("eva");
  assert.match(renderExperienceLine(perAgent, "de"), /Aware \(für diesen Agenten\)/);
});

test("Stufenfrage: Tabelle mit Kosten, Vorschlag, Zustimmung fuer den lokalen Reranker, ungemessene Funktionen", () => {
  const cfg = resolveEffectiveConfig({});
  const text = renderExperienceQuestion({ lang: "de", suggestion: suggestExperienceLevel({ hasChatKey: true }), effectiveCfg: cfg, capabilities: { vault: false } }).join("\n");
  for (const name of ["Aware", "Accurate", "Active", "Alive"]) assert.match(text, new RegExp(name));
  assert.match(text, /Kosten: nur Embeddings, keine LLM-Aufrufe/);
  assert.match(text, /Vorschlag: Accurate/);
  assert.match(text, /--local-reranker/);
  assert.match(text, /Obsidian-Bridge.*requires-vault/);
  assert.match(text, /Ungemessen.*Scope-Zweitarm/);
  const noKeys = renderExperienceQuestion({ lang: "en", suggestion: suggestExperienceLevel({}), effectiveCfg: cfg }).join("\n");
  assert.match(noKeys, /Suggestion: Aware/);
  assert.doesNotMatch(noKeys, /--local-reranker/);
});

test("Startlog: hoechstens einmal je Prozess und nur ohne Stufe", () => {
  const key = `test-${Math.random()}`;
  const infos = [];
  const logger = { info: (m) => infos.push(m) };
  assert.equal(logUnchosenOnce(logger, gateOver({ experience: { level: "accurate" } }), "main", { key }), false);
  assert.equal(logUnchosenOnce(logger, gateOver({ experience: { agents: { eva: "aware" } } }), "main", { key }), false);
  assert.equal(logUnchosenOnce(logger, gateOver({}), "main", { key }), true);
  assert.equal(logUnchosenOnce(logger, gateOver({}), "main", { key }), false, "zweite Registrierung aus der zweiten Modulkopie");
  assert.equal(infos.length, 1);
  assert.match(infos[0], /unchosen/);
});

test("Dashboard: accurate ein Ungewaehlt-Banner, ungewaehlt sobald ein Agent keine Stufe hat", () => {
  const card = (raw, hostConfig = {}) => buildControlPlaneProjection({
    config: resolveEffectiveConfig(raw), experienceRaw: raw, hostConfig,
  });
  const none = card({});
  assert.equal(none.experience.unchosen, true);
  assert.equal(Object.hasOwn(none, "experienceOverview"), false, "keine zweite Banner-Quelle");
  assert.equal(card({ experience: { level: "alive" } }).experience.unchosen, false);
  const hostConfig = { bindings: [{ agentId: "main" }, { agentId: "other" }] };
  assert.equal(card({ experience: { agents: { main: "accurate" } } }, hostConfig).experience.unchosen, true, "other hat keine Stufe");
  assert.equal(card({ experience: { agents: { main: "accurate", other: "aware" } } }, hostConfig).experience.unchosen, false);
  assert.equal(card({ experience: { agents: { default: "accurate" } } }, hostConfig).experience.unchosen, false);
});

function fakeHost(initial, { fail = false } = {}) {
  let doc = { plugins: { entries: { "memory-lancedb-namespaced": { enabled: true, config: initial } } }, other: { keep: 1 } };
  const calls = [];
  return {
    calls,
    doc: () => doc,
    api: {
      logger: { warn() {} },
      runtime: { config: { async mutateConfigFile({ afterWrite, mutate }) {
        const draft = structuredClone(doc);
        calls.push(afterWrite);
        await mutate(draft);
        if (fail) throw new Error("disk full");
        doc = draft;
      } } },
    },
  };
}

const mutatorFor = (host, extra = {}) => createExperienceMutator({ api: host.api, validate: resolveEffectiveConfig, guarded: GUARDED_SETTING_IDS, ...extra });

test("Schreibweg: Stufe plus setupProfile und featuresConfirmedAt nur wenn leer; sonst bleibt alles", async () => {
  const initial = { autoCapture: false, reranker: { enabled: false, provider: "cohere" }, security: { allowedUserIds: ["a"] } };
  const host = fakeHost(structuredClone(initial));
  const audits = [];
  let invalidated = 0;
  const set = mutatorFor(host, { audit: (e) => audits.push(e), onWritten: () => { invalidated++; } });
  const result = await set({ scope: "global", level: "accurate", actor: "owner", confirmedAt: "2026-12-10T00:00:00.000Z" });
  assert.deepEqual({ ...result }, { scope: "global", level: "accurate", previous: "", changed: true });
  const written = host.doc().plugins.entries["memory-lancedb-namespaced"].config;
  assert.deepEqual(written, { ...initial, experience: { level: "accurate" }, setupProfile: "custom", featuresConfirmedAt: "2026-12-10T00:00:00.000Z" });
  assert.deepEqual(host.doc().other, { keep: 1 });
  assert.deepEqual(host.calls, [{ mode: "none", reason: "PLUR1BUS reads experience.* at run time" }]);
  assert.equal(invalidated, 1);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].type, "experience.set");

  const again = await set({ scope: "global", level: "accurate" });
  assert.equal(again.changed, false);
  assert.equal(audits.length, 1, "kein Audit ohne Aenderung");

  const next = await set({ scope: "global", level: "alive", confirmedAt: "2027-01-01T00:00:00.000Z" });
  assert.deepEqual({ ...next }, { scope: "global", level: "alive", previous: "accurate", changed: true });
  const after = host.doc().plugins.entries["memory-lancedb-namespaced"].config;
  assert.equal(after.setupProfile, "custom", "ein vorhandenes setupProfile bleibt");
  assert.equal(after.featuresConfirmedAt, "2026-12-10T00:00:00.000Z", "eine vorhandene Bestaetigung bleibt");

  const reset = await set({ scope: "global", level: "" });
  assert.equal(reset.changed, true);
  const afterReset = host.doc().plugins.entries["memory-lancedb-namespaced"].config;
  assert.equal(afterReset.experience, undefined);
  assert.equal(afterReset.setupProfile, "custom", "ein Zuruecksetzen schreibt keine Einzelschalter und raeumt nichts weg");
});

test("Schreibweg: eine Agentenzeile setzt ebenfalls setupProfile und featuresConfirmedAt, wenn leer", async () => {
  const host = fakeHost({});
  await mutatorFor(host)({ scope: "main", level: "aware", confirmedAt: "2026-12-10T00:00:00.000Z" });
  assert.deepEqual(host.doc().plugins.entries["memory-lancedb-namespaced"].config, {
    experience: { agents: { main: "aware" } }, setupProfile: "custom", featuresConfirmedAt: "2026-12-10T00:00:00.000Z",
  });
});

test("Schreibweg: ein Schreibfehler laeuft durch, ohne Audit und Cache-Wechsel", async () => {
  const host = fakeHost({}, { fail: true });
  let invalidated = 0;
  const audits = [];
  const set = mutatorFor(host, { audit: (e) => audits.push(e), onWritten: () => { invalidated++; } });
  await assert.rejects(() => set({ level: "aware" }), /disk full/);
  assert.equal(invalidated, 0);
  assert.deepEqual(audits, []);
});

test("Schreibweg: eine ungueltige Stufe und eine Schema-Verletzung lassen die Config unberuehrt", async () => {
  const host = fakeHost({});
  const set = mutatorFor(host);
  await assert.rejects(() => set({ level: "safe" }), (e) => e.code === "denied_choice");
  const strict = createExperienceMutator({ api: host.api, validate: () => { throw new Error("schema"); }, guarded: GUARDED_SETTING_IDS });
  await assert.rejects(() => strict({ level: "aware" }), /schema/);
  assert.deepEqual(host.doc().plugins.entries["memory-lancedb-namespaced"].config, {});
});

test("Schreibweg: ohne Config-Writer oder Validator gibt es keinen Mutator; geschuetzte Pfade werden abgelehnt", () => {
  assert.throws(() => createExperienceMutator({ api: {}, validate: () => {}, guarded: GUARDED_SETTING_IDS }), /unavailable/);
  assert.throws(() => createExperienceMutator({ api: fakeHost({}).api, guarded: GUARDED_SETTING_IDS }), /validator/);
  assert.throws(
    () => createExperienceMutator({ api: fakeHost({}).api, validate: () => {}, guarded: GUARDED_SETTING_IDS, table: { features: [{ path: ["merging", "autoApply"] }], values: [] } }),
    (e) => e.code === "guarded_path",
  );
});

test("Dashboard-Zustand: unchosen sobald ein Agent keine Stufe hat, nicht nur der erste", () => {
  const raw = { experience: { agents: { main: "accurate" } } };
  const gate = gateOver(raw);
  assert.equal(gate.state("main").state === "unchosen", false);
  assert.equal(worstExperienceState(gate, ["main", "other"]).state, "unchosen");
  assert.notEqual(worstExperienceState(gate, ["main"]).state, "unchosen");
  assert.notEqual(worstExperienceState(gateOver({ experience: { level: "accurate" } }), ["a", "b"]).state, "unchosen");
  assert.ok(worstExperienceState(gate, []));
});
