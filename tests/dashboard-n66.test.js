// N66-B-6 and N66-B-7: the folder the dashboard looks in for the gc report, and the mark of a refused action.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";

import { createControlUiHttpHandler } from "../lib/setup/control-ui-plugin-runtime.js";
import { applyControlUiWriteAction, createFormTokenStore } from "../lib/setup/control-ui-write.js";
import { hostWorkspaceDir } from "../lib/setup/memory-host-runtime.js";
import { startPlugin } from "./helpers/bridge-plugin.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("N66-B-6 the workspace of an agent the config gives none", () => {
  it("is the one the host uses, for the gc report and for the memory page", async (t) => {
    const root = makeTempDir("gc-report-");
    const folder = (name) => { const path = join(root, name); mkdirSync(path, { recursive: true }); return path; };
    // The host builds the folder from the id. The config of this plugin names neither folder nor default.
    const folderOf = async (id) => folder(`workspace-${id}`);
    mkdirSync(join(await folderOf("eva"), ".adaptive-learning"));
    writeFileSync(join(await folderOf("eva"), ".adaptive-learning/gc-report.json"),
      JSON.stringify({ runs: [{ timestamp: "2026-12-20T03:00:00.000Z", agents: [{ agentId: "eva", memoryCount: 7 }] }] }));
    let capability;
    const { gateway } = await startPlugin(t, { baseDbPath: folder("db"), vault: folder("Notes"), agents: ["main", "eva"], folderOf,
      api: { registerMemoryCapability: (value) => { capability = value; } } });

    let answer;
    await gateway["plur1bus.control.status"]({ params: {}, respond: (ok, value, error) => { answer = ok ? value : assert.fail(error?.message); } });
    assert.equal(answer.status.operations.gc.lastRun?.at, Date.parse("2026-12-20T03:00:00.000Z"));
    const { manager } = await capability.runtime.getMemorySearchManager({ agentId: "eva" });
    assert.equal(manager.status().workspaceDir, await folderOf("eva"));
  });

  it("comes from the config when the host cannot say", async () => {
    const config = { agents: { entries: { eva: { workspace: "/ws/eva" } } } };
    const logged = [];
    const host = (workspaceDir) => ({ workspaceDir, logger: { debug: (line) => logged.push(line) } });
    assert.equal(await hostWorkspaceDir(host(async () => "/host/eva"), config, "eva"), "/host/eva");
    assert.equal(await hostWorkspaceDir(host(async () => undefined), config, "eva"), "/ws/eva");
    assert.equal(logged.length, 0);
    assert.equal(await hostWorkspaceDir(host(async () => { throw new Error("gone"); }), config, "eva"), "/ws/eva");
    assert.equal(logged.length, 1);
  });
});

describe("N66-B-7 the banner after an action on the HTTP page", () => {
  const refusals = [
    ["reminderDecision.switch", { ok: false, code: "not_ready" }, "reminder_not_ready"],
    ["reminderDecision.download", { ok: false, code: "download_busy" }, "reminder_download_busy"],
  ];
  const accepted = ["reminderDecision.switch", { ok: true, code: "switched" }, "reminder_switched"];

  for (const [action, result, code] of [...refusals, accepted]) {
    for (const via of ["fetch", "redirect"]) {
      it(`marks ${code} as ${result.ok ? "done" : "refused"} (${via})`, async () => {
        const handler = createControlUiHttpHandler({
          getProjection: async () => ({ schemaVersion: 2 }),
          write: { mode: "all", tokens: createFormTokenStore(),
            applyAction: (input) => applyControlUiWriteAction({ ...input, deps: { reminderDecisionAction: async () => result } }) },
        });
        const send = async (request) => {
          const response = { setHeader(name, value) { this[name] = value; }, end(body) { this.body = body; } };
          await handler(request, response);
          return response;
        };
        const page = (url) => send({ method: "GET", url, headers: { host: "localhost" } });
        const url = "/plugins/memory-lancedb-namespaced/control";
        const token = /name="form_token" value="([^"]+)"/.exec((await page(url)).body)[1];
        const form = { action, form_token: token, model: "d1-2b", choice: "local", ...(via === "fetch" ? { via } : {}) };
        const answer = await send(Object.assign(Readable.from([Buffer.from(new URLSearchParams(form).toString())]),
          { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } }));
        assert.equal(answer.statusCode, via === "fetch" ? 204 : 303);
        if (via === "redirect") assert.equal(new URL(answer.location, "http://localhost").searchParams.get("result"), code);
        const { body } = await page(via === "fetch" ? url : answer.location);
        assert.equal(/data-result-banner="(\w+)"/.exec(body)?.[1], result.ok ? "complete" : "attention");
      });
    }
  }
});
