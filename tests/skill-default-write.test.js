import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ADMIN_SKILL_CONTROL_ACTIONS, isAdminControlAction } from "../dist/control-ui/jev-key/app.js";
import { RPC_RESULTS_DE as RESULTS_DE } from "../dist/control-ui/jev-key/catalog-de.js";
import {
  CONTROL_UI_ACTION_METHOD,
  CONTROL_UI_ADMIN_ACTION_METHOD,
  CONTROL_UI_SKILL_NOTICE_METHOD,
  registerControlUiRuntime,
} from "../lib/setup/control-ui-plugin-runtime.js";
import {
  SKILL_SYNC_ADMIN_ACTIONS,
  applyControlUiWriteAction,
  controlActionTier,
  writeResultText,
} from "../lib/setup/control-ui-write.js";

const form = (pairs) => new URLSearchParams(pairs);
const APPLY = "skill.default.apply";
const DISMISS = "skill.default.dismiss";

function depsWith(result = { code: "restart-announced" }) {
  const calls = { apply: [], dismiss: [] };
  return {
    calls,
    deps: {
      applySkillDefault: async (request) => { calls.apply.push(request); return result; },
      dismissSkillDefault: async (request) => { calls.dismiss.push(request); return { ok: true }; },
      logger: { info() {}, warn() {} },
      audit: () => true,
    },
  };
}

describe("T-B9: skill.default.apply is an admin action on both sides", () => {
  it("is in the server set, classified admin, and mirrored by the client set", () => {
    assert.ok(SKILL_SYNC_ADMIN_ACTIONS.includes(APPLY));
    assert.equal(controlActionTier(APPLY, form({})), "admin");
    assert.ok(ADMIN_SKILL_CONTROL_ACTIONS.has(APPLY));
    assert.equal(isAdminControlAction(APPLY), true);
    for (const action of SKILL_SYNC_ADMIN_ACTIONS) assert.ok(ADMIN_SKILL_CONTROL_ACTIONS.has(action), `${action} missing on the client`);
    for (const action of ADMIN_SKILL_CONTROL_ACTIONS) {
      if (action.startsWith("skill.") && !["skill.approve", "skill.reject", "skill.retire"].includes(action)) {
        assert.ok(SKILL_SYNC_ADMIN_ACTIONS.includes(action), `${action} missing on the server`);
      }
    }
  });

  it("the dismissal is a plain write on both sides", () => {
    assert.equal(controlActionTier(DISMISS, form({})), "write");
    assert.equal(isAdminControlAction(DISMISS), false);
  });

  it("without admin there is no write and no host call", async () => {
    const { deps, calls } = depsWith();
    const result = await applyControlUiWriteAction({ action: APPLY, form: form({ ack: "lead-default" }), mode: "all", access: "write", deps });
    assert.deepEqual(result, { ok: false, code: "denied_action" });
    assert.equal(calls.apply.length, 0);
  });

  it("off and reranker mode do not run it", async () => {
    for (const mode of ["off", "reranker"]) {
      const { deps, calls } = depsWith();
      const result = await applyControlUiWriteAction({ action: APPLY, form: form({ ack: "lead-default" }), mode, access: "admin", deps });
      assert.equal(result.code, "denied_mode");
      assert.equal(calls.apply.length, 0);
    }
  });

  it("needs the confirmation field and the mutator dependency", async () => {
    const { deps, calls } = depsWith();
    assert.equal((await applyControlUiWriteAction({ action: APPLY, form: form({}), mode: "all", access: "admin", deps })).code, "denied_confirm");
    assert.equal(calls.apply.length, 0);
    assert.equal((await applyControlUiWriteAction({ action: APPLY, form: form({ ack: "lead-default" }), mode: "all", access: "admin", deps: {} })).code, "denied_action");
  });

  it("names every result code and passes the admin tier to the mutator", async () => {
    const expected = {
      "restart-announced": [true, "skill_default_restart"],
      applied: [true, "skill_default_applied"],
      "nothing-to-do": [true, "skill_default_unchanged"],
      conflict: [false, "skill_default_conflict"],
      "in-progress": [false, "skill_default_in_progress"],
      forbidden: [false, "denied_action"],
    };
    for (const [code, [ok, mapped]] of Object.entries(expected)) {
      const { deps, calls } = depsWith({ code });
      const result = await applyControlUiWriteAction({ action: APPLY, form: form({ ack: "lead-default" }), mode: "all", access: "admin", deps });
      assert.deepEqual([result.ok, result.code], [ok, mapped], code);
      assert.equal(calls.apply[0].access, "admin");
    }
  });

  it("an error from the mutator is a plain failure", async () => {
    const deps = { applySkillDefault: async () => { throw new Error("boom"); }, logger: { warn() {} } };
    const result = await applyControlUiWriteAction({ action: APPLY, form: form({ ack: "lead-default" }), mode: "all", access: "admin", deps });
    assert.deepEqual(result, { ok: false, code: "failed" });
  });

  it("every code has an English and a German text", () => {
    for (const code of ["skill_default_restart", "skill_default_applied", "skill_default_unchanged", "skill_default_conflict", "skill_default_in_progress", "skill_default_dismissed"]) {
      assert.equal(typeof writeResultText(code), "string", code);
      assert.equal(typeof RESULTS_DE[code], "string", `${code} de`);
    }
    assert.match(writeResultText("skill_default_restart"), /few minutes/);
    assert.match(RESULTS_DE.skill_default_restart, /einige Minuten/);
    assert.doesNotMatch(`${writeResultText("skill_default_restart")}${RESULTS_DE.skill_default_restart}`, /80 s/);
  });
});

describe("T-B13: dismissal ignores writeActions", () => {
  it("runs in every mode, touches no config and no admin dependency", async () => {
    for (const mode of ["off", "reranker", "all"]) {
      const { deps, calls } = depsWith();
      const result = await applyControlUiWriteAction({ action: DISMISS, form: form({}), mode, access: "write", deps });
      assert.deepEqual([result.ok, result.code], [true, "skill_default_dismissed"], mode);
      assert.equal(calls.dismiss.length, 1);
      assert.equal(calls.apply.length, 0);
    }
  });

  it("has its own gateway method at operator.write, registered even when the dashboard is read-only", async () => {
    for (const mode of ["off", "reranker", "all"]) {
      const methods = new Map();
      const applied = [];
      registerControlUiRuntime({
        api: { registerGatewayMethod: (name, handler, meta) => methods.set(name, { handler, meta }), registerHttpRoute() {}, registerControlUiDescriptor() {}, logger: { warn() {} } },
        getProjection: async () => ({}),
        write: { mode, tokens: { consume: () => true, issue: () => "t" }, applyAction: async (request) => { applied.push(request); return { ok: true, code: "skill_default_dismissed" }; } },
      });
      assert.deepEqual(methods.get(CONTROL_UI_SKILL_NOTICE_METHOD)?.meta, { scope: "operator.write" }, mode);
      let out;
      await methods.get(CONTROL_UI_SKILL_NOTICE_METHOD).handler({ params: {}, respond: (ok, body) => { out = { ok, body }; } });
      assert.equal(out.body.ok, true);
      assert.equal(applied[0].action, DISMISS);
      assert.equal(applied[0].access, "write");
      assert.equal(applied[0].mode, mode);
      // it is not reachable through the general action methods
      const general = methods.get(CONTROL_UI_ACTION_METHOD);
      if (general) {
        await general.handler({ params: { action: DISMISS }, respond: (ok, body) => { out = { ok, body }; } });
        assert.equal(out.body.ok, false);
      }
    }
  });

  it("registers the dismiss method without any write surface when a dismiss function is given", async () => {
    const methods = new Map();
    let called = 0;
    registerControlUiRuntime({
      api: { registerGatewayMethod: (name, handler, meta) => methods.set(name, { handler, meta }), registerHttpRoute() {}, registerControlUiDescriptor() {}, logger: { warn() {} } },
      getProjection: async () => ({}),
      write: null,
      dismissSkillNotice: async () => { called += 1; return { ok: true }; },
    });
    assert.deepEqual(methods.get(CONTROL_UI_SKILL_NOTICE_METHOD)?.meta, { scope: "operator.write" });
    let out;
    await methods.get(CONTROL_UI_SKILL_NOTICE_METHOD).handler({ params: {}, respond: (ok, body) => { out = { ok, body }; } });
    assert.equal(out.body.ok, true);
    assert.equal(out.body.code, "skill_default_dismissed");
    assert.equal(called, 1);
  });

  it("the admin method takes the apply action and the general one refuses it", async () => {
    const methods = new Map();
    const applied = [];
    registerControlUiRuntime({
      api: { registerGatewayMethod: (name, handler, meta) => methods.set(name, { handler, meta }), registerHttpRoute() {}, registerControlUiDescriptor() {}, logger: { warn() {} } },
      getProjection: async () => ({}),
      write: { mode: "all", tokens: { consume: () => true, issue: () => "t" }, applyAction: async (request) => { applied.push(request); return { ok: true, code: "skill_default_restart" }; } },
    });
    let out;
    await methods.get(CONTROL_UI_ADMIN_ACTION_METHOD).handler({ params: { action: APPLY, payload: { ack: "lead-default" } }, respond: (ok, body) => { out = body; } });
    assert.equal(out.ok, true);
    assert.equal(applied.at(-1).access, "admin");
    await methods.get(CONTROL_UI_ACTION_METHOD).handler({ params: { action: APPLY, payload: { ack: "lead-default" } }, respond: (ok, body) => { out = body; } });
    assert.equal(out.ok, false);
    assert.equal(out.code, "denied_action");
  });
});

describe("T-B13: wiring", () => {
  it("the dismissal writes the installation-wide sidecar and the apply dependency exists only with a mutator", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../adapter/openclaw/register-commands.js", import.meta.url), "utf8");
    assert.match(source, /dismissSkillDefault: async \(\) => \{\s*await writeSkillDefaultDismissal\(baseDbPath,/);
    assert.match(source, /\.\.\.\(skillDefaultMutator\s*\?\s*\{ applySkillDefault/);
    assert.equal(/mutateConfigFile/.test(source.slice(source.indexOf("dismissSkillDefault"), source.indexOf("dismissSkillDefault") + 300)), false);
  });
});
