import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  renderSkillDefaultPreview,
  SKILL_DEFAULT_NOTICE_FILE,
  createSkillDefaultMutator,
  readSkillDefaultDismissal,
  resolveHostSkillWorkshopState,
  skillCuratorNotice,
  skillCuratorNoticeText,
  writeSkillDefaultDismissal,
} from "../lib/setup/skill-default.js";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";
import { makeTempDir } from "./helpers/temp-dir.js";

const PLUGIN = "memory-lancedb-namespaced";
const clone = (value) => JSON.parse(JSON.stringify(value));
const workshop = (config, extra = {}) => ({ plugins: { entries: { "skill-workshop": { enabled: true, config, ...extra } } } });

describe("T-B2: resolveHostSkillWorkshopState mirrors the host", () => {
  it("covers default, invalid, disabled and explicit values", () => {
    assert.deepEqual(resolveHostSkillWorkshopState({}), { mode: "auto", source: "default" });
    assert.deepEqual(resolveHostSkillWorkshopState({ plugins: { entries: { "skill-workshop": { enabled: true } } } }), { mode: "auto", source: "default" });
    assert.deepEqual(resolveHostSkillWorkshopState(workshop({ autonomous: { mode: "nonsense" } })), { mode: "auto", source: "invalid" });
    assert.deepEqual(resolveHostSkillWorkshopState({ plugins: { entries: { "skill-workshop": { enabled: false, config: { autonomous: { mode: "auto" } } } } } }), { mode: "off", source: "disabled" });
    assert.deepEqual(resolveHostSkillWorkshopState(workshop({ autonomous: { mode: "propose" } })), { mode: "propose", source: "config" });
    assert.deepEqual(resolveHostSkillWorkshopState(workshop({ autonomous: { mode: "off" } })), { mode: "off", source: "config" });
    assert.deepEqual(resolveHostSkillWorkshopState(workshop({ autonomous: { mode: "auto" } })), { mode: "auto", source: "config" });
  });

  it("no config handle is unknown, never auto or propose", () => {
    assert.deepEqual(resolveHostSkillWorkshopState(null), { mode: "unknown", source: "unknown" });
    assert.deepEqual(resolveHostSkillWorkshopState(undefined), { mode: "unknown", source: "unknown" });
  });

  it("the legacy key is reported but never changes the mode", () => {
    const legacy = (mode) => ({ skills: { workshop: { autonomous: { mode } } } });
    assert.deepEqual(resolveHostSkillWorkshopState(legacy("propose")), { mode: "auto", source: "default", legacyIgnored: "propose" });
    assert.deepEqual(resolveHostSkillWorkshopState(legacy("off")), { mode: "auto", source: "default", legacyIgnored: "off" });
    assert.deepEqual(resolveHostSkillWorkshopState({ ...legacy("off"), ...workshop({ autonomous: { mode: "propose" } }) }), { mode: "propose", source: "config", legacyIgnored: "off" });
  });
});

describe("T-B5: skillCuratorNotice matrix", () => {
  const base = { mode: "auto", source: "default", minerEnabled: true, hostSync: false };
  it("case 1 only for auto with the miner on", () => {
    assert.equal(skillCuratorNotice(base)?.code, "skill-curator-auto");
    assert.equal(skillCuratorNotice({ ...base, source: "config" })?.code, "skill-curator-auto");
    assert.equal(skillCuratorNotice({ ...base, minerEnabled: false }), null);
    assert.equal(skillCuratorNotice({ ...base, mode: "off", source: "config" }), null);
    assert.equal(skillCuratorNotice({ ...base, mode: "unknown", source: "unknown" }), null);
    assert.equal(skillCuratorNotice({ ...base, hostSync: true })?.code, "skill-curator-auto", "the note stays while the curator archives");
  });
  it("case 2 only for propose without hostSync and a plugin that knows it", () => {
    const propose = { ...base, mode: "propose", source: "config" };
    assert.equal(skillCuratorNotice(propose)?.code, "skill-sync-off");
    assert.equal(skillCuratorNotice({ ...propose, hostSync: true }), null);
    assert.equal(skillCuratorNotice({ ...propose, supportsHostSync: false }), null);
    assert.equal(skillCuratorNotice({ ...propose, minerEnabled: false })?.code, "skill-sync-off");
  });
  it("a blocked or disabled Workshop plugin gets no note", () => {
    assert.equal(skillCuratorNotice({ ...base, blocked: "plugin-denied" }), null);
  });
  it("offers the button only where a write can fix it", () => {
    assert.equal(skillCuratorNotice(base).offer, true);
    assert.equal(skillCuratorNotice({ ...base, source: "invalid" }).offer, false);
    assert.equal(skillCuratorNotice({ ...base, hostSync: true }).offer, false);
    assert.equal(skillCuratorNotice({ ...base, mode: "propose", source: "config" }).offer, true);
    assert.equal(skillCuratorNotice({ ...base, dismissed: true }).offer, false);
    assert.equal(skillCuratorNotice({ ...base, dismissed: true }).code, "skill-curator-auto", "the line stays after dismissing");
  });
  it("texts name the command and exist in both languages", () => {
    for (const code of ["skill-curator-auto", "skill-sync-off"]) {
      assert.match(skillCuratorNoticeText(code, "en"), /\/plur1bus setup skills/);
      assert.match(skillCuratorNoticeText(code, "de"), /\/plur1bus setup skills/);
    }
    assert.match(skillCuratorNoticeText("skill-curator-auto", "en"), /30 days/);
    assert.match(skillCuratorNoticeText("skill-curator-auto", "en"), /Without skill sync PLUR1BUS does not see that/);
    assert.match(skillCuratorNoticeText("skill-curator-auto", "de"), /Ohne Skill-Gleichlauf sieht PLUR1BUS das nicht/);
    assert.match(skillCuratorNoticeText("skill-curator-auto", "en"), /autonomous\.mode propose/);
  });
});

function fakeHost(initial, { conflicts = 0, followUp = { mode: "restart", reason: "r", requiresRestart: true } } = {}) {
  const state = { config: clone(initial), calls: [], writes: 0, conflictsLeft: conflicts };
  state.mutateConfigFile = async (params) => {
    state.calls.push({ afterWrite: params.afterWrite });
    if (state.conflictsLeft > 0) {
      state.conflictsLeft -= 1;
      const error = new Error("config changed");
      error.name = "ConfigMutationConflictError";
      throw error;
    }
    const draft = clone(state.config);
    const result = params.mutate(draft);
    state.config = draft;
    state.writes += 1;
    return { followUp, afterWrite: params.afterWrite, result };
  };
  return state;
}
const pluginBase = (extra = {}) => ({ plugins: { entries: { [PLUGIN]: { enabled: true, config: { skillMiner: { enabled: true }, keep: { me: 1 }, ...extra } } } }, other: { x: [1, 2] } });
const validate = (config) => { if (config?.bad) throw new Error("invalid"); };
const make = (host, extra = {}) => createSkillDefaultMutator({ mutateConfigFile: host.mutateConfigFile, validate, audit: (entry) => (extra.audited ?? []).push(entry), ...extra });

describe("T-B10: mutator writes exactly two keys", () => {
  it("apply from the unset state sets mode and hostSync and nothing else", async () => {
    const host = fakeHost(pluginBase());
    const audited = [];
    const mutate = make(host, { audited });
    const result = await mutate({ action: "apply", authorized: true, actor: "dashboard:op" });
    assert.equal(result.code, "restart-announced");
    const expected = pluginBase();
    expected.plugins.entries[PLUGIN].config.skillMiner.hostSync = { enabled: true };
    expected.plugins.entries["skill-workshop"] = { config: { autonomous: { mode: "propose" } } };
    assert.deepEqual(host.config, expected);
    assert.deepEqual(result.before, { mode: "auto", source: "default", hostSync: false });
    assert.deepEqual(result.after, { mode: "propose", source: "config", hostSync: true });
    assert.equal(audited.length, 1);
    assert.equal(audited[0].op, "skill.default.apply");
    assert.equal(audited[0].actor, "dashboard:op");
  });

  it("keeps sibling settings of the two containers", async () => {
    const initial = pluginBase();
    initial.plugins.entries[PLUGIN].config.skillMiner.hostSync = { minRefreshSeconds: 60 };
    initial.plugins.entries["skill-workshop"] = { enabled: true, config: { autonomous: { mode: "auto", other: 1 }, z: 2 } };
    const host = fakeHost(initial);
    await make(host)({ action: "apply", authorized: true });
    assert.deepEqual(host.config.plugins.entries[PLUGIN].config.skillMiner.hostSync, { minRefreshSeconds: 60, enabled: true });
    assert.deepEqual(host.config.plugins.entries["skill-workshop"], { enabled: true, config: { autonomous: { mode: "propose", other: 1 }, z: 2 } });
  });

  it("disabled workshop, explicit off, and a state that is already the default write nothing", async () => {
    const cases = {
      disabled: { enabled: false, config: { autonomous: { mode: "auto" } } },
      off: { enabled: true, config: { autonomous: { mode: "off" } } },
    };
    for (const [name, entry] of Object.entries(cases)) {
      const initial = pluginBase();
      initial.plugins.entries["skill-workshop"] = entry;
      const host = fakeHost(initial);
      const result = await make(host)({ action: "apply", authorized: true });
      assert.equal(result.code, "nothing-to-do", name);
      assert.equal(host.writes, 0, name);
    }
    const done = pluginBase({ skillMiner: { enabled: true, hostSync: { enabled: true } } });
    done.plugins.entries["skill-workshop"] = { enabled: true, config: { autonomous: { mode: "propose" } } };
    const host = fakeHost(done);
    assert.equal((await make(host)({ action: "apply", authorized: true })).code, "nothing-to-do");
    assert.equal(host.writes, 0);
  });

  it("a plugin the host will not load is left alone", async () => {
    for (const patch of [{ plugins: { deny: ["skill-workshop"] } }, { plugins: { allow: ["other"] } }, { plugins: { enabled: false } }]) {
      const initial = pluginBase();
      initial.plugins = { ...initial.plugins, ...patch.plugins };
      const host = fakeHost(initial);
      const result = await make(host)({ action: "apply", authorized: true });
      assert.equal(result.code, "nothing-to-do");
      assert.equal(host.writes, 0);
    }
  });

  it("an invalid draft is refused before anything is assigned", async () => {
    const host = fakeHost(pluginBase({ bad: true }));
    await assert.rejects(() => make(host)({ action: "apply", authorized: true }), /invalid/);
    assert.equal(host.writes, 0);
  });

  it("only propose with a missing sync writes the sync key", async () => {
    const initial = pluginBase();
    initial.plugins.entries["skill-workshop"] = { enabled: true, config: { autonomous: { mode: "propose" } } };
    const host = fakeHost(initial);
    const result = await make(host)({ action: "apply", authorized: true });
    assert.equal(result.code, "restart-announced");
    assert.deepEqual(host.config.plugins.entries["skill-workshop"], initial.plugins.entries["skill-workshop"]);
    assert.equal(host.config.plugins.entries[PLUGIN].config.skillMiner.hostSync.enabled, true);
  });
});

describe("T-B11: restart variant and a single write call", () => {
  it("asks the host for a controlled restart with a reason, once per action", async () => {
    const host = fakeHost(pluginBase());
    await make(host)({ action: "apply", authorized: true });
    assert.equal(host.calls.length, 1);
    assert.equal(host.calls[0].afterWrite.mode, "restart");
    assert.match(host.calls[0].afterWrite.reason, /skill/i);
  });

  it("derives the code from the host's follow-up, not from the request", async () => {
    const host = fakeHost(pluginBase(), { followUp: { mode: "none", reason: "x", requiresRestart: false } });
    assert.equal((await make(host)({ action: "apply", authorized: true })).code, "applied");
  });
});

describe("T-B11b: races", () => {
  it("a second click while one runs is in-progress, then free again", async () => {
    const host = fakeHost(pluginBase());
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const slow = host.mutateConfigFile;
    host.mutateConfigFile = async (params) => { await gate; return slow(params); };
    const mutate = createSkillDefaultMutator({ mutateConfigFile: (params) => host.mutateConfigFile(params), validate });
    const first = mutate({ action: "apply", authorized: true });
    const second = await mutate({ action: "apply", authorized: true });
    assert.equal(second.code, "in-progress");
    release();
    assert.equal((await first).code, "restart-announced");
    assert.equal((await mutate({ action: "apply", authorized: true })).code, "nothing-to-do");
  });

  it("one conflict is retried once, a second one is reported and nothing is overwritten", async () => {
    const once = fakeHost(pluginBase(), { conflicts: 1 });
    assert.equal((await make(once)({ action: "apply", authorized: true })).code, "restart-announced");
    assert.equal(once.calls.length, 2);
    const twice = fakeHost(pluginBase(), { conflicts: 5 });
    const result = await make(twice)({ action: "apply", authorized: true });
    assert.equal(result.code, "conflict");
    assert.equal(twice.calls.length, 2);
    assert.equal(twice.writes, 0);
  });

  it("an unauthorized request is forbidden and never reaches the host", async () => {
    const host = fakeHost(pluginBase());
    assert.equal((await make(host)({ action: "apply" })).code, "forbidden");
    assert.equal(host.calls.length, 0);
  });

  it("another error propagates and frees the flight", async () => {
    const host = fakeHost(pluginBase());
    let fail = true;
    const mutate = createSkillDefaultMutator({ mutateConfigFile: async (params) => { if (fail) { fail = false; throw new Error("disk"); } return host.mutateConfigFile(params); }, validate });
    await assert.rejects(() => mutate({ action: "apply", authorized: true }), /disk/);
    assert.equal((await mutate({ action: "apply", authorized: true })).code, "restart-announced");
  });
});

describe("T-B15: revert deletes the two keys", () => {
  it("removes both keys and the containers it emptied, nothing explicit is written", async () => {
    const host = fakeHost(pluginBase());
    const mutate = make(host);
    await mutate({ action: "apply", authorized: true });
    const result = await mutate({ action: "revert", authorized: true });
    assert.equal(result.code, "restart-announced");
    assert.deepEqual(host.config, pluginBase());
    assert.equal(JSON.stringify(host.config).includes("auto"), false);
  });

  it("keeps siblings and leaves an unrelated explicit workshop entry", async () => {
    const initial = pluginBase();
    initial.plugins.entries[PLUGIN].config.skillMiner.hostSync = { enabled: true, minRefreshSeconds: 60 };
    initial.plugins.entries["skill-workshop"] = { enabled: true, config: { autonomous: { mode: "propose" }, x: 1 } };
    const host = fakeHost(initial);
    await make(host)({ action: "revert", authorized: true });
    assert.deepEqual(host.config.plugins.entries[PLUGIN].config.skillMiner.hostSync, { minRefreshSeconds: 60 });
    assert.deepEqual(host.config.plugins.entries["skill-workshop"], { enabled: true, config: { x: 1 } });
  });

  it("an explicit off stays: revert never turns a switched-off curator into auto", async () => {
    const initial = pluginBase();
    initial.plugins.entries[PLUGIN].config.skillMiner.hostSync = { enabled: true };
    initial.plugins.entries["skill-workshop"] = { enabled: true, config: { autonomous: { mode: "off" } } };
    const host = fakeHost(initial);
    const result = await make(host)({ action: "revert", authorized: true });
    assert.equal(result.code, "restart-announced");
    assert.deepEqual(host.config.plugins.entries["skill-workshop"], { enabled: true, config: { autonomous: { mode: "off" } } });
    assert.equal(host.config.plugins.entries[PLUGIN].config.skillMiner?.hostSync?.enabled, undefined);
  });

  it("an explicit off alone leaves nothing to revert", async () => {
    const initial = pluginBase();
    initial.plugins.entries["skill-workshop"] = { enabled: true, config: { autonomous: { mode: "off" } } };
    const host = fakeHost(initial);
    assert.equal((await make(host)({ action: "revert", authorized: true })).code, "nothing-to-do");
    assert.equal(host.writes, 0);
  });

  it("nothing set means nothing to do", async () => {
    const host = fakeHost(pluginBase());
    assert.equal((await make(host)({ action: "revert", authorized: true })).code, "nothing-to-do");
    assert.equal(host.writes, 0);
  });
});

describe("T-B13: dismissal sidecar", () => {
  it("writes only <baseDbPath>/skill-default-notice.json with mode 0600 and survives a reload", async () => {
    const base = makeTempDir("skill-default-");
    assert.deepEqual(readSkillDefaultDismissal(base), null);
    await writeSkillDefaultDismissal(base, { by: "dashboard:op", version: "7.27.0" });
    const file = join(base, SKILL_DEFAULT_NOTICE_FILE);
    assert.equal(SKILL_DEFAULT_NOTICE_FILE, "skill-default-notice.json");
    assert.equal(existsSync(file), true);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600); // no POSIX modes on win32
    const stored = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(stored.schema, 1);
    assert.equal(stored.dismissedBy, "dashboard:op");
    assert.equal(stored.forVersion, "7.27.0");
    assert.equal(typeof stored.dismissedAt, "string");
    assert.equal(readSkillDefaultDismissal(base).dismissedBy, "dashboard:op");
  });

  it("a damaged file counts as not dismissed", async () => {
    const base = makeTempDir("skill-default-");
    await writeSkillDefaultDismissal(base, { by: "x", version: "1" });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(base, SKILL_DEFAULT_NOTICE_FILE), "{broken");
    assert.equal(readSkillDefaultDismissal(base), null);
  });

  it("refuses a missing base directory", async () => {
    await assert.rejects(() => writeSkillDefaultDismissal("", { by: "x", version: "1" }));
  });
});

describe("T-B16: schema default stays false", () => {
  it("hostSync.enabled defaults to false in the plugin manifest", () => {
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    const schema = manifest.configSchema.properties.skillMiner.properties.hostSync.properties.enabled;
    assert.equal(schema.default, false);
  });
});

describe("T-B18: manifest", () => {
  it("lib/setup/skill-default.js is a deploy file", () => {
    assert.ok(DEPLOY_FILES.includes("lib/setup/skill-default.js"));
  });
});

describe("legacy value is an enumeration", () => {
  it("an arbitrary legacy string is reported as invalid, never echoed", () => {
    const cfg = { skills: { workshop: { autonomous: { mode: "<script>x" } } }, plugins: { entries: {} } };
    assert.equal(resolveHostSkillWorkshopState(cfg).legacyIgnored, "invalid");
  });
});

describe("revert preview keeps an explicit off", () => {
  it("lists the mode as unchanged and omits the auto warning", () => {
    const { text } = renderSkillDefaultPreview({ action: "revert", state: { mode: "off", source: "config" }, hostSync: true, modeKeySet: true, nonce: "n1" }, "en");
    assert.match(text, /autonomous\.mode: off[^\n]*unchanged/i);
    assert.doesNotMatch(text, /runs its default mode auto/);
    const none = renderSkillDefaultPreview({ action: "revert", state: { mode: "off", source: "config" }, hostSync: false, modeKeySet: true, nonce: "n1" }, "en");
    assert.equal(none.reason, "nothing");
  });
});
