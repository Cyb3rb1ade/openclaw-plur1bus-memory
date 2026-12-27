import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createSkillWorkshopSync } from "../lib/setup/skill-workshop-sync.js";
import { DASHBOARD_REFRESH_TIMEOUT_MS, refreshSkillWorkshopForDashboard } from "../lib/setup/skill-workshop-host-actions.js";
import { createFakeWorkshopHost } from "./helpers/fake-workshop-host.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function build(enabled) {
  const dir = makeTempDir("plur1bus-dash-refresh-");
  const host = createFakeWorkshopHost({ rootDir: join(dir, "workshop"), live: {} });
  const ledgerDir = join(dir, "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  const sync = createSkillWorkshopSync({ client: host.client, resolveLedgerDir: () => ledgerDir, listAgents: () => ["main"], enabled, minRefreshMs: 300_000 });
  return { host, sync };
}
const count = (host, method) => host.calls.filter((call) => call.method === method).length;

describe("dashboard open refresh (S-3 sync option)", () => {
  it("uses the documented 2.5 s limit", () => {
    assert.equal(DASHBOARD_REFRESH_TIMEOUT_MS, 2500);
  });

  it("option on: one changes call and one list call; a second open inside the throttle adds none", async () => {
    const { host, sync } = build(true);
    await refreshSkillWorkshopForDashboard(sync);
    assert.equal(count(host, "skills.workshop.changes"), 1);
    assert.equal(count(host, "skills.workshop.list"), 1);
    await refreshSkillWorkshopForDashboard(sync);
    assert.equal(count(host, "skills.workshop.changes"), 1);
    assert.equal(count(host, "skills.workshop.list"), 1);
  });

  it("option off: the host is not asked", async () => {
    const { host, sync } = build(false);
    await refreshSkillWorkshopForDashboard(sync);
    await refreshSkillWorkshopForDashboard(null);
    assert.equal(host.calls.length, 0);
  });

  it("passes reason dashboard and the limit; a slow round does not hold the page past the limit", async () => {
    let seen;
    const sync = { enabled: true, refreshAll: (options) => { seen = options; return new Promise(() => {}); } };
    const started = Date.now();
    await refreshSkillWorkshopForDashboard(sync, { timeoutMs: 40 });
    assert.ok(Date.now() - started < 1000);
    assert.deepEqual(seen, { reason: "dashboard", timeoutMs: 40 });
  });

  it("a failing round is logged and does not throw", async () => {
    const warns = [];
    const sync = { enabled: true, refreshAll: async () => { throw new Error("boom"); } };
    await refreshSkillWorkshopForDashboard(sync, { logger: { warn: (m) => warns.push(m) } });
    assert.equal(warns.length, 1);
    assert.match(warns[0], /dashboard refresh failed \(Error textLen=4 sha=[0-9a-f]{12}\)/);
    assert.equal(warns[0].includes("boom"), false);
  });
});

describe("dashboard wiring", () => {
  it("the dashboard projection runs the refresh before collecting the Workshop view", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../adapter/openclaw/register-commands.js", import.meta.url), "utf8");
    const call = source.indexOf("await refreshSkillWorkshopForDashboard(skillWorkshopSync");
    const collect = source.indexOf("return collectSkillWorkshopDashboard();");
    assert.ok(call > 0 && collect > call, "refresh must precede the collection");
  });
});

describe("Telegram host status: events of the last 7 days only", () => {
  it("counts an event at the 7-day edge and drops an older one", async () => {
    const { renderSkillHostStatus } = await import("../lib/telegram-commands/skill-commands.js");
    const nowMs = 10_000_000_000;
    const day = 86_400_000;
    const state = {
      lastSyncAt: nowMs - 60_000, hostMode: "auto", skills: {}, drafts: [],
      events: [
        { id: "new", origin: "user", action: "write_file", skillName: "fresh-skill", createdAtMs: nowMs - 7 * day },
        { id: "old", origin: "curator", action: "archive", skillName: "stale-skill", createdAtMs: nowMs - 7 * day - 1 },
      ],
    };
    const text = renderSkillHostStatus(state, { lang: "en", nowMs });
    assert.match(text, /fresh-skill/);
    assert.doesNotMatch(text, /stale-skill/);
  });
});
