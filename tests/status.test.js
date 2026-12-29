import { describe, it } from "node:test";
import assert from "node:assert";

import { collectStatusData } from "../lib/telegram-commands/status-data.js";
import { renderStatus } from "../lib/telegram-commands/status.js";

const openclawConfig = {
  plugins: {
    entries: {
      "memory-lancedb-namespaced": {
        config: { obsidianBridge: { enabled: true } },
      },
    },
  },
};

describe("LLM result cache status", () => {
  it("renders per-agent hit, token, and active persistence metrics", () => {
    const llmResultCache = {
      requests: 10,
      hits: 4,
      hitRate: 0.4,
      memoryHits: 3,
      persistHits: 1,
      avoidedInputTokens: 1200,
      avoidedOutputTokens: 300,
      persistConfigured: true,
      persistActive: true,
    };

    const rendered = renderStatus(
      collectStatusData({ openclawConfig, llmResultCache }),
      { lang: "en" }
    );

    assert.match(rendered, /LLM Result Cache/);
    assert.match(rendered, /Hit rate: 40\.0% \(4\/10\)/);
    assert.match(rendered, /Hits: memory=3, persistent=1/);
    assert.match(rendered, /Avoided tokens: input=1,200, output=300/);
    assert.match(rendered, /Persistence: active/);
    assert.doesNotMatch(rendered, /\$|dollars?/i);
  });

  it("omits the section when cache metrics are unavailable", () => {
    const rendered = renderStatus(collectStatusData({ openclawConfig }), { lang: "en" });
    assert.doesNotMatch(rendered, /LLM Result Cache/);
  });

  it("distinguishes inactive configured persistence from persistence off", () => {
    const configured = renderStatus(collectStatusData({
      openclawConfig,
      llmResultCache: {
        requests: 0,
        hits: 0,
        hitRate: 0,
        memoryHits: 0,
        persistHits: 0,
        avoidedInputTokens: 0,
        avoidedOutputTokens: 0,
        persistConfigured: true,
        persistActive: false,
      },
    }));
    const off = renderStatus(collectStatusData({
      openclawConfig,
      llmResultCache: {
        requests: 0,
        hits: 0,
        hitRate: 0,
        memoryHits: 0,
        persistHits: 0,
        avoidedInputTokens: 0,
        avoidedOutputTokens: 0,
        persistConfigured: false,
        persistActive: false,
      },
    }));

    assert.match(configured, /Persistence: configured but inactive/);
    assert.match(off, /Persistence: off/);
  });
});

describe("vault sync and plausibility lines", () => {
  const withBridge = (obsidianBridge) => ({
    plugins: { entries: { "memory-lancedb-namespaced": { config: { ...(obsidianBridge && { obsidianBridge }) } } } },
  });

  it("does not report the bridge as off when it only follows the default", () => {
    for (const config of [withBridge(null), withBridge({}), withBridge({ enabled: true }), { __readError: "x" }]) {
      assert.deepEqual(collectStatusData({ openclawConfig: config }).issues, []);
    }
  });

  it("names an existing command and the reader's language when it is switched off", () => {
    const openclawConfig = withBridge({ enabled: false });
    const [en] = collectStatusData({ openclawConfig, configPath: "/c.json", lang: "en" }).issues;
    const [de] = collectStatusData({ openclawConfig, configPath: "/c.json", lang: "de" }).issues;
    assert.equal(en.howToFix, "/enable vaultSync");
    assert.equal(de.howToFix, "/enable vaultSync");
    assert.equal(en.title, "Vault sync is off");
    assert.equal(de.title, "Vault-Sync ist aus");
  });

  it("shows the state the gateway runs with", () => {
    const line = (vaultSync, lang) => renderStatus(collectStatusData({ openclawConfig, vaultSync, lang }), { lang })
      .split("\n").find((text) => text.includes("Vault-Sync:"));
    assert.equal(line({ enabled: true, vaults: 1 }, "de"), "• Vault-Sync: eingeschaltet (1 Vault)");
    assert.equal(line({ enabled: true, vaults: 2 }, "en"), "• Vault-Sync: on (2 vaults)");
    assert.equal(line({ enabled: true, vaults: 0 }, "en"), "• Vault-Sync: not configured");
    assert.equal(line({ enabled: false, vaults: 0 }, "de"), "• Vault-Sync: ausgeschaltet");
  });

  it("does not pass off the time of the call as the last plausibility check", () => {
    assert.equal(collectStatusData({ openclawConfig }).plausibility.lastRun, null);
    assert.match(renderStatus(collectStatusData({ openclawConfig, lang: "en" }), { lang: "en" }), /Plausibility check: last run unknown/);
  });
});

describe("N64-F-5 every section speaks the language of the chat", () => {
  const failures = { timeout: 1, provider: 2, invalid: 0 };
  const data = {
    graphRecall: { edgesTotal: 5, edgesByType: { semantic: 3 }, hydrationMissRate: 0.125, recallLatencyMs: 7 },
    obsidianSync: { filesScanned: 10, filesSkipped: 3, filesWritten: 0 },
    llmResultCache: { requests: 1000, hits: 445, hitRate: 0.445, memoryHits: 3, persistHits: 1, avoidedInputTokens: 1200, avoidedOutputTokens: 300, persistConfigured: true },
    supersession: {
      mode: "on", scan: { checked: 12, failed: 3, failures, skippedTables: 1, ms: 4500 }, classes: {},
      recall: { recalls: 5, avgMs: 12, maxMs: 40, timeouts: 1, timeoutRate: 0.2, marked: 1, inserted: 2, plannedMarked: 3, plannedInserted: 4, ms: 61 },
      backfill: { checkedRows: 1200, eligibleRows: 9, cursorAt: 0, enabled: false, callsToday: 1, done: true, openFailures: 1, finalFailures: 0, failures },
    },
  };
  const sections = (lang) => { const text = renderStatus(data, { lang }); return text.slice(text.indexOf("🔗")).split("\n"); };

  it("English keeps its wording", () => {
    assert.deepStrictEqual(sections("en"), [
      "🔗 Graph-Recall", "  Edges: 5", "  By type: semantic=3", "  Hydration miss: 12.5%", "  Latency: 7ms", "",
      "📁 Obsidian Sync", "  Scanned: 10", "  Skipped: 3", "  Written: 0", "",
      "🪙 LLM Result Cache", "  Hit rate: 44.5% (445/1000)", "  Hits: memory=3, persistent=1", "  Avoided tokens: input=1,200, output=300", "  Persistence: configured but inactive", "",
      "Supersession (on)", "  Scan: 12 pairs, 3 failed (timeout 1, provider 2, invalid 0), 1 tables skipped (vector search), 4500 ms",
      "  REPLACES 0 · EXTENDS 0 · CONTRADICTS 0 · REPEATS 0 · INDEPENDENT 0",
      "  Backfill (paused): 1200 checked so far, 9 eligible, 1 calls today (UTC), cursor —, done yes, 1 open / 0 final failures (timeout 1, provider 2, invalid 0)",
      "  Recall since gateway start: 5 lookups, 12.0 ms average, 40 ms max, 1 timeouts (20.0%)", "  1 marked, 2 inserted (3/4 planned), 61 ms total",
    ]);
  });

  it("German has no English line left", () => {
    const german = sections("de");
    assert.strictEqual(german.length, sections("en").length);
    const same = german.filter((line, i) => line && line === sections("en")[i]);
    assert.deepStrictEqual(same, ["🔗 Graph-Recall"]);
    assert.ok(german.includes("  Trefferquote: 44,5% (445/1000)"));
    assert.match(renderStatus({ supersession: { mode: "off" } }, { lang: "de" }), /Die Suche nach ersetzten Erinnerungen ist aus\./);
  });
});
