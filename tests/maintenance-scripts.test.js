/**
 * Maintenance scripts against real LanceDB tables in temporary state
 * directories: findings N55-A-1, A-7 to A-10, A-15 and A-18.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as lancedb from "@lancedb/lancedb";

import {
  appendTombstoneToRegistry, buildTombstone, findBlockingTombstoneForCapture, readRemovals, readTombstonesFromRegistry,
} from "../lib/tombstone.js";
import { normalizeWorkspaceTarget } from "../lib/memory-request-context.js";
import { recordOwnedVaultConfirmation } from "../lib/obsidian-vault-authority.js";
import { groupSpeakerPrefix } from "../lib/group-speaker-context.js";
import { discoverPromotionTargets } from "../lib/promoted-memory-reindex.js";
import { readPluginConfigFile as dashboardConfig } from "../lib/dashboard-settings.js";
import { openclawStateDir, readHostConfigFile, realPath, resolveConfiguredPath } from "../lib/store-location.js";
import { resolveAgentPaths } from "../scripts/knowledge-align.mjs";
import { checkApplyPreconditions } from "../scripts/neo-origin-backfill.mjs";
import { agentWorkspaceDir } from "../scripts/reembed-clean.mjs";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const ids = ["a", "b", "c", "d"].map((letter) => `${letter.repeat(8)}-3333-4333-8333-333333333333`);

function run(script, args, env = {}, nodeArgs = []) {
  const path = fileURLToPath(new URL(`../scripts/${script}`, import.meta.url));
  const { OPENCLAW_HOME: _, ...inherited } = process.env;
  return spawnSyncBounded(process.execPath, [...nodeArgs, path, ...args], { encoding: "utf8", env: { ...inherited, ...env } });
}

/** A home directory whose configuration names a store outside the default path. */
function makeHome(config = {}) {
  const home = makeTempDir("maintenance-");
  const state = join(home, ".openclaw");
  const store = join(home, "elsewhere", "store");
  mkdirSync(state, { recursive: true });
  mkdirSync(store, { recursive: true });
  writeFileSync(join(state, "openclaw.json"), JSON.stringify({
    ...config, plugins: { entries: { "memory-lancedb-namespaced": { config: { baseDbPath: store } } } },
  }));
  return { home, state, store, env: { HOME: home, USERPROFILE: home } };
}

const useHome = (t, home) => {
  const { HOME, USERPROFILE } = process.env;
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  t.after(() => {
    for (const [name, value] of Object.entries({ HOME, USERPROFILE })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
};

async function openTable(dir, rows) {
  mkdirSync(dir, { recursive: true });
  const db = await lancedb.connect(dir);
  return rows ? db.createTable("memories", rows) : db.openTable("memories");
}

describe("maintain-lancedb", () => {
  it("N55-A-1 keeps the newest table version when a restore reversed the file times", async () => {
    const { store, env } = makeHome();
    const dir = join(store, "main");
    const table = await openTable(dir, [{ id: "0", vector: [0, 0] }]);
    for (let i = 1; i < 9; i += 1) await table.add([{ id: String(i), vector: [i, 0] }]);
    const version = await table.version();
    table.close();
    const versions = join(dir, "memories.lance", "_versions");
    // LanceDB counts down in the names: the newest manifest sorts first and gets the oldest time.
    readdirSync(versions).sort().forEach((name, i) => utimesSync(join(versions, name), 1000 + i, 1000 + i));
    const result = run("maintain-lancedb.mjs", ["--apply", "--keep", "3", "--db-path", store], env);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readdirSync(versions).filter((name) => name.endsWith(".manifest")).length, 3);
    const after = await openTable(dir);
    assert.deepEqual([await after.version(), await after.countRows()], [version, 9]);
    after.close();
  });

  const makeStore = (home, name, agents) => {
    const store = join(home, name);
    for (const [agent, first] of agents) {
      const versions = join(store, agent, "memories.lance", "_versions");
      mkdirSync(versions, { recursive: true });
      for (let i = 0; i < 5; i += 1) writeFileSync(join(versions, `${first + i}.manifest`), `${name}/${agent}/${first + i}`);
    }
    return store;
  };
  const preload = (home, code) => {
    const path = join(home, "preload.mjs");
    writeFileSync(path, code);
    return ["--import", pathToFileURL(path).href];
  };
  const audit = (home) => readFileSync(join(home, ".adaptive-learning", "destructive-ops.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

  it("N62-A-2 two runs in the same minute keep their backups apart, and the log names the right one", () => {
    const { home, env } = makeHome();
    const sameMinute = preload(home, `Date.prototype.toISOString = () => "2026-12-24T10:00:00.000Z";`);
    const stores = ["one", "two", "three"].map((name) => makeStore(home, name, [["main", 1]]));
    for (const store of stores) {
      const { status, stdout, stderr } = run("maintain-lancedb.mjs", ["--apply", "--keep", "2", "--db-path", store], env, sameMinute);
      assert.equal(status, 0, stdout + stderr);
    }
    const entries = audit(home);
    assert.deepEqual(entries.map((entry) => entry.dbPath), stores.map((store) => realPath(store)));
    assert.equal(new Set(entries.map((entry) => entry.backupRoot)).size, 3);
    entries.forEach(({ backupRoot, manifestsRemoved }, i) => {
      assert.equal(manifestsRemoved, 3);
      const backup = join(backupRoot, "main", "memories.lance", "_versions");
      for (const version of [1, 2, 3]) {
        assert.equal(readFileSync(join(backup, `${version}.manifest`), "utf8"), `${["one", "two", "three"][i]}/main/${version}`);
      }
    });
  });

  it("N62-A-2 logs what was removed when a later table fails", () => {
    const { home, env } = makeHome();
    const store = makeStore(home, "store", [["main", 1], ["zeta", 1]]);
    const failing = preload(home, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const unlink = fs.unlinkSync;
      fs.unlinkSync = (path) => {
        if (/zeta.*_versions/.test(String(path))) throw new Error("unlink refused");
        return unlink(path);
      };
      syncBuiltinESMExports();
    `);
    const { status, stdout, stderr } = run("maintain-lancedb.mjs", ["--apply", "--keep", "2", "--db-path", store], env, failing);
    assert.equal(status, 1, stdout + stderr);
    assert.match(stderr, /unlink refused/);
    const entries = audit(home);
    assert.deepEqual(entries.map((entry) => entry.manifestsRemoved), [3]);
    assert.equal(existsSync(join(entries[0].backupRoot, "main", "memories.lance", "_versions", "1.manifest")), true);
  });
});

describe("importance scripts", () => {
  const columns = {
    status: "active", origin: "cron", importance: 0.7, importanceStatus: "pending_backfill", updateSource: "", updateEvidence: "",
    vector: [1, 0], halfLifeDays: 30, tags: "", emotionStatus: "", emotionalValence: "", emotionalIntensity: 0, emotionalDominant: "",
    sensitivity: "", sensitivitySource: "", coreMemoryReason: "",
  };
  // Runs inside the script process, while it waits for the model.
  const preload = (dir, change) => {
    const path = join(dir, "preload.mjs");
    writeFileSync(path, `
      import { createRequire } from "node:module";
      const lancedb = createRequire(${JSON.stringify(join(repoRoot, "package.json"))})("@lancedb/lancedb");
      let changed;
      globalThis.fetch = async () => {
        await (changed ??= (async () => {
          const table = await (await lancedb.connect(${JSON.stringify(dir)})).openTable("memories");
          ${change}
        })());
        return new Response(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
          importance: 0.4, valence: 0, arousal: 0.1, dominant: "neutral", intensity: 0.1, emotions: {}, confidence: 0.9 }) } }] }));
      };
    `);
    return ["--import", pathToFileURL(path).href];
  };

  it("N55-A-7 leaves a card alone that was forgotten or corrected meanwhile", async () => {
    const { store, env } = makeHome();
    const dir = join(store, "main");
    (await openTable(dir, ids.map((id, i) => ({ ...columns, id, text: `text ${i}` })))).close();
    const result = run("importance-backfill.mjs", ["main", "--apply", "--base-db-path", store], { ...env, DEEPSEEK_API_KEY: "test" }, preload(dir, `
      await table.update({ where: "id = '${ids[0]}'", values: { status: "deleted" } });
      await table.update({ where: "id = '${ids[1]}'", values: { text: "corrected" } });
      await table.update({ where: "id = '${ids[2]}'", values: { tags: "new" } });
    `));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const table = await openTable(dir);
    const rows = (await table.query().toArray()).sort((a, b) => a.id.localeCompare(b.id));
    table.close();
    assert.deepEqual(rows.map((row) => [row.status, row.text, row.tags, row.importanceStatus]), [
      ["deleted", "text 0", "", "pending_backfill"], ["active", "corrected", "", "pending_backfill"],
      ["active", "text 2", "new", "final"], ["active", "text 3", "", "final"],
    ]);
  });

  it("N55-A-7 the phase 1 reset writes only rows that are still as read", async () => {
    const { UNCHANGED_ROW } = await import("../scripts/importance-phase1-reset.mjs");
    const table = await openTable(join(makeTempDir("phase1-"), "main"), ids.map((id, i) => ({ id, text: `text ${i}`, status: i ? "active" : "deleted", vector: [1, 0] })));
    const read = ids.map((id, i) => ({ id, text: i === 1 ? "old" : `text ${i}`, status: "active", vector: [0, 1] }));
    const { numUpdatedRows } = await table.mergeInsert("id").whenMatchedUpdateAll({ where: UNCHANGED_ROW }).execute(read);
    assert.equal(numUpdatedRows, 2);
    table.close();
  });
});

describe("repair-tombstones", () => {
  function fixture(events, cards) {
    const { state, store, env } = makeHome();
    const workspace = join(state, "workspace");
    const archive = join(state, "memory", "_archive", "main");
    mkdirSync(join(workspace, ".adaptive-learning"), { recursive: true });
    mkdirSync(archive, { recursive: true });
    for (const card of cards) writeFileSync(join(archive, `${card.id}.json`), JSON.stringify(card));
    writeFileSync(join(workspace, ".adaptive-learning", "destructive-ops.jsonl"), events.map((event) => `${JSON.stringify({
      event: "memory.deleted", agentId: "main", timestamp: "2026-11-01T00:00:00.000Z",
      ...(event.result === "recovered" ? {} : { archivePath: join(archive, `${event.memoryId}.json`) }), ...event,
    })}\n`).join(""));
    const repair = () => {
      const result = run("repair-tombstones.mjs", ["--apply", "--base-db-path", store], env);
      return { status: result.status, report: JSON.parse(result.stdout) };
    };
    const blocks = (text) => Boolean(findBlockingTombstoneForCapture(store, { agentId: "main", text, scope: "agent-private" }));
    return { store, repair, blocks };
  }
  const card = (n, rest = {}) => ({ id: ids[n], text: `text ${n}`, scope: "agent-private", ...rest });

  it("N55-A-8 blocks only what a person forgot and notes the other deletions", () => {
    const { store, repair, blocks } = fixture([
      { memoryId: ids[0], source: "telegram_forget", result: "committed" },
      { memoryId: ids[1], source: "memory_forget", result: "committed" },
      { memoryId: ids[2], source: "memory_store_merge" },
      { memoryId: ids[3], source: "capture_replay_rollback" },
    ], [0, 1, 2, 3].map((n) => card(n)));
    const first = repair();
    assert.equal(first.status, 0, JSON.stringify(first.report));
    assert.deepEqual([0, 1, 2, 3].map((n) => blocks(`text ${n}`)), [true, false, false, false]);
    assert.deepEqual(readRemovals(store, "main").removals.map((note) => note.memoryId), [ids[1]]);
    assert.equal(repair().report.planned, 0, "a second run adds nothing");
  });

  it("N56-A-5 a failed attempt does not stop the repair once the card is gone", () => {
    const { store, repair } = fixture([
      { memoryId: ids[0], source: "memory_forget", result: "failed" },
      { memoryId: ids[0], source: "memory_forget", result: "committed" },
      { memoryId: ids[1], source: "telegram_forget", result: "attempted" },
      { memoryId: ids[1], source: "telegram_forget", result: "committed" },
    ], [card(0), card(1)]);
    const first = repair();
    assert.equal(first.status, 0, JSON.stringify(first.report));
    assert.deepEqual(readRemovals(store, "main").removals.map((note) => note.memoryId), [ids[0]]);
    assert.deepEqual(readTombstonesFromRegistry(store, "main").map((entry) => entry.memoryId), [ids[1]]);
    const again = repair();
    assert.equal(again.status, 0, JSON.stringify(again.report));
  });

  it("N56-A-5 a card that was never deleted still needs an operator", () => {
    const { store, repair } = fixture([{ memoryId: ids[0], source: "memory_forget", result: "failed" }], [card(0)]);
    assert.equal(repair().status, 1);
    assert.deepEqual(readRemovals(store, "main").removals, []);
  });

  it("N55-A-9 a recovered /forget does not stop the repair", () => {
    const { store, repair } = fixture([
      { memoryId: ids[0], source: "telegram_forget", result: "recovered" },
      { memoryId: ids[1], source: "telegram_forget", result: "committed" },
    ], [card(1)]);
    appendTombstoneToRegistry(store, "main", buildTombstone({ card: card(0), agentId: "main", actor: "user" }));
    const { status, report } = repair();
    assert.equal(status, 0, JSON.stringify(report));
    assert.deepEqual(readTombstonesFromRegistry(store, "main").map((entry) => entry.memoryId), [ids[0], ids[1]]);
  });

  it("N55-A-10 a rebuilt entry of a group card equals the one /forget writes", () => {
    const group = { origin: "group", speakerId: "1", speakerName: "Eva", groupTitle: "Haus", speakerIsBot: false, threadId: "", replyToId: "" };
    const target = card(0, { ...group, text: `${groupSpeakerPrefix(group)}mag Tee` });
    const { store, repair } = fixture([{ memoryId: ids[0], source: "telegram_forget", result: "committed" }], [target]);
    assert.equal(repair().status, 0);
    const [entry] = readTombstonesFromRegistry(store, "main");
    assert.equal(entry.contentFingerprint, buildTombstone({ card: target, agentId: "main" }).contentFingerprint);
  });
});

describe("N56-A-7 output without card text", () => {
  it("dedupe-memory-ids and backfill-manual-core-markers print only ids and fields", async () => {
    const { store, env } = makeHome();
    const row = { id: ids[0], text: "SECRET card text", status: "active", importance: 1, neverForget: 0, memoryClass: "standard", vector: [1, 0] };
    (await openTable(join(store, "main"), [row, { ...row, importance: 0.5 }])).close();
    for (const script of ["dedupe-memory-ids.mjs", "backfill-manual-core-markers.mjs"]) {
      const { stdout, stderr } = run(script, [], env);
      assert.match(stdout, new RegExp(ids[0]), script);
      assert.doesNotMatch(stdout + stderr, /SECRET/, script);
    }
  });

  it("N62-A-1 an id in an active and an archived row is named and left alone, and the other scripts say so", async () => {
    const { store, env } = makeHome();
    const row = { text: "SECRET card text", status: "active", importance: 1, neverForget: 0, memoryClass: "standard", importanceStatus: "pending_backfill", vector: [1, 0] };
    const rows = [...ids.map((id) => ({ ...row, id })), ...ids.map((id) => ({ ...row, id, status: "archived" }))];
    (await openTable(join(store, "main"), rows)).close();
    const named = ids.map((id) => `id=${id} status=active,archived`);

    for (const args of [[], ["--apply", "--export-dir", join(store, "..", "exports")]]) {
      const { status, stdout, stderr } = run("dedupe-memory-ids.mjs", args, env);
      assert.equal(status, 1, stdout + stderr);
      for (const line of named) assert.ok(stdout.includes(line), stdout);
      assert.doesNotMatch(stdout + stderr, /keine Duplikate|SECRET/);
    }
    assert.equal(existsSync(join(store, "..", "exports")), false);

    const backfill = run("importance-backfill.mjs", ["main", "--apply"], { ...env, DEEPSEEK_API_KEY: "test" });
    assert.equal(backfill.status, 1);
    assert.match(backfill.stdout, new RegExp(`ABBRUCH: 4 id\\(s\\) .*${ids[0]}.*dedupe-memory-ids\\.mjs --apply repariert Paare aus zwei aktiven Zeilen; die uebrigen`));

    // A repairable pair next to them is repaired, the others stay.
    const table = await openTable(join(store, "main"));
    const pair = "eeeeeeee-3333-4333-8333-333333333333";
    await table.add([{ ...row, id: pair }, { ...row, id: pair }]);
    const { status, stdout, stderr } = run("dedupe-memory-ids.mjs", ["--apply", "--export-dir", join(store, "..", "exports")], env);
    assert.equal(status, 0, stdout + stderr);
    for (const line of named) assert.ok(stdout.includes(line), stdout);
    await table.checkoutLatest();
    assert.deepEqual([await table.countRows(), await table.countRows(`id = '${pair}'`)], [9, 1]);
    table.close();
  });

  it("N56-A-12 backfill-manual-core-markers reports a table it cannot open", () => {
    const { store, env } = makeHome();
    mkdirSync(join(store, "main", "memories.lance"), { recursive: true });
    const { status, stdout } = run("backfill-manual-core-markers.mjs", [], env);
    assert.equal(status, 1);
    assert.equal(JSON.parse(stdout).failed, 1);
  });
});

describe("N56-A-6 the scripts find the store of the running plugin", () => {
  /** The same environment for the scripts, with nothing inherited. */
  const environment = (home, values) => ({
    HOME: home, USERPROFILE: home, OPENCLAW_STATE_DIR: "", OPENCLAW_CONFIG_PATH: "", OPENCLAW_PROFILE: "", ...values,
  });
  const configure = (path, config) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config } } } }));
  };
  const cases = {
    "nothing set": { state: ".openclaw", env: () => ({}) },
    "OPENCLAW_HOME is the home of the host": { state: "host/.openclaw", env: (home) => ({ OPENCLAW_HOME: join(home, "host") }) },
    "OPENCLAW_HOME is the state directory": { state: "host/state", env: (home) => ({ OPENCLAW_HOME: join(home, "host", "state") }) },
    "OPENCLAW_STATE_DIR": { state: "state", env: (home) => ({ OPENCLAW_STATE_DIR: join(home, "state") }) },
    "OPENCLAW_PROFILE": { state: ".openclaw-work", env: () => ({ OPENCLAW_PROFILE: "work" }) },
    "OPENCLAW_CONFIG_PATH": { state: ".openclaw", config: "etc/other.json", env: (home) => ({ OPENCLAW_CONFIG_PATH: join(home, "etc", "other.json") }) },
  };
  it("HOME goes before USERPROFILE, as in the host, also on Windows", () => {
    const home = makeTempDir("maintenance-home-"), profile = makeTempDir("maintenance-profile-");
    for (const [env, expected] of [[{ HOME: home, USERPROFILE: profile }, home], [{ USERPROFILE: profile }, profile]]) {
      assert.equal(openclawStateDir(env), join(expected, ".openclaw"));
      assert.equal(resolveConfiguredPath("~/memory", join(expected, ".openclaw"), env), join(expected, "memory"));
    }
  });
  for (const [name, { state, config, env }] of Object.entries(cases)) {
    it(name, () => {
      const home = makeTempDir("maintenance-env-");
      const values = environment(home, env(home));
      const stateDir = join(home, state);
      const configPath = config ? join(home, config) : join(stateDir, "openclaw.json");
      mkdirSync(stateDir, { recursive: true });
      const paths = () => {
        const { status, stdout, stderr } = run("reapply-tombstones.mjs", ["--paths"], values);
        assert.equal(status, 0, stderr);
        return stdout.trimEnd().split("\n");
      };
      configure(configPath, { baseDbPath: "data/store" });
      const store = join(stateDir, "data", "store");
      assert.deepEqual(paths(), [stateDir, store, join(stateDir, "data", "_tombstones")]);
      const missing = run("maintain-lancedb.mjs", [], values);
      assert.equal(missing.status, 1, missing.stdout);
      assert.ok((missing.stdout + missing.stderr).includes(`no LanceDB directory at the configured path ${store}`), missing.stderr);

      const versions = join(store, "main", "memories.lance", "_versions");
      mkdirSync(versions, { recursive: true });
      for (let index = 0; index < 501; index += 1) writeFileSync(join(versions, `${index}.manifest`), "");
      const repair = run("repair-installed-plugin.mjs", ["--dry-run", "--no-smoke"], { ...values, PLUR1BUS_DEPLOY: repoRoot, PATH: home });
      assert.equal(repair.status, 3, repair.stderr);
      assert.match(repair.stdout, /main\/memories\.lance: 501 manifest versions/);
      const deploy = run("repair-installed-plugin.mjs", ["--dry-run", "--no-smoke"], { ...values, PLUR1BUS_DEPLOY: "", PATH: home });
      const extension = join(stateDir, "extensions", "memory-lancedb-namespaced");
      assert.ok((deploy.stdout + deploy.stderr).includes(extension), deploy.stdout + deploy.stderr);

      // Without a setting the plugin uses the home of the user, whatever the host is told.
      configure(configPath, {});
      const fallback = join(home, ".openclaw", "memory", "lancedb-namespaced");
      assert.deepEqual(paths().slice(0, 2), [stateDir, fallback]);
      const idle = run("maintain-lancedb.mjs", [], values);
      assert.equal(idle.status, 0, idle.stderr);
      assert.ok(idle.stdout.includes(fallback), idle.stdout);
    });
  }

  it("no script works out the state directory on its own", () => {
    const dir = join(repoRoot, "scripts");
    const own = [...readdirSync(dir), "lib/find-deploy-dir.mjs", "lib/memory-backfill.mjs"].filter((name) => name.endsWith(".mjs"))
      .filter((name) => /=\s*(?:process\.env\.OPENCLAW_HOME|join\(homedir\(\), "\.openclaw"\))/.test(readFileSync(join(dir, name), "utf8")));
    assert.deepEqual(own, []);
  });
});

describe("N56-A-15 a configuration spread over several files", () => {
  const plugin = (config) => ({ plugins: { entries: { "memory-lancedb-namespaced": config } } });
  const include = { $include: "./other.json" };
  const included = {
    "the top level": include,
    "plugins": { plugins: include },
    "plugins.entries": { plugins: { entries: include } },
    "plugins.entries.memory-lancedb-namespaced": plugin(include),
    "plugins.entries.memory-lancedb-namespaced.config": plugin({ config: { ...include, baseDbPath: "elsewhere" } }),
    "plugins.entries.memory-lancedb-namespaced.config.namespaces": plugin({ config: { namespaces: include } }),
  };
  const makeSplit = async (config) => {
    const made = makeHome();
    writeFileSync(join(made.state, "openclaw.json"), JSON.stringify(config));
    // The default store holds other data. No script may touch it instead.
    for (const dir of [made.store, join(made.state, "memory", "lancedb-namespaced")]) {
      (await openTable(join(dir, "main"), [{ id: ids[0], text: "x", status: "active", importance: 0.5, neverForget: false, memoryClass: "standard", sensitivity: "", sensitivitySource: "", vector: [1, 0] }])).close();
      mkdirSync(join(dir, "_neo", "workspaces"), { recursive: true });
    }
    return made;
  };

  for (const [where, config] of Object.entries(included)) {
    it(`refuses $include at ${where}`, async () => {
      const { state, env } = await makeSplit(config);
      const { status, stdout, stderr } = run("maintain-lancedb.mjs", [], env);
      assert.equal(status, 1, stdout);
      assert.ok(stderr.includes(`uses $include at ${where},`), stderr);
      assert.equal(dashboardConfig({ path: join(state, "openclaw.json") }).status, "unreadable");
    });
  }

  it("no script falls back to the default store, and each one takes a named store", { skip: process.platform === "win32" && "reads /proc" }, async () => {
    const { home, store, env } = await makeSplit(included.plugins);
    const neo = join(store, "_neo");
    const scripts = [
      ["maintain-lancedb.mjs", [], ["--db-path", store]],
      ["dedupe-memory-ids.mjs", [], ["--base-db-path", store], /keine Duplikate gefunden/],
      ["importance-metrics.mjs", [], ["--base-db-path", store]],
      ["backfill-manual-core-markers.mjs", [], ["--base-db-path", store]],
      ["build-fts-index.mjs", ["--all"], ["--base", store]],
      ["sensitivity-backfill.mjs", ["--agent", "main"], ["--base", store]],
      ["build-neo-candidate-index.mjs", ["--dry-run"], ["--root", neo]],
      ["migrate-neo-vectors-sidecar.mjs", [], ["--root", neo]],
      ["migrate-neo-workspace-generations.mjs", [], ["--root", neo]],
      ["reapply-tombstones.mjs", ["--paths"], ["--base-db-path", store]],
      ["reembed-clean.mjs", ["--agent", "main", "--out", join(home, "out")], ["--base", store]],
    ];
    for (const [script, args, named, finding] of scripts) {
      const refused = run(script, args, env);
      assert.notEqual(refused.status, 0, `${script}: ${refused.stdout}`);
      assert.match(refused.stdout + refused.stderr, /uses \$include at plugins,/, script);
      const accepted = run(script, [...args, ...named], env);
      if (finding) assert.match(accepted.stdout + accepted.stderr, finding, script);
      else assert.equal(accepted.status, 0, `${script}: ${accepted.stderr}${accepted.stdout}`);
    }
  });

  it("repair-installed-plugin reports the LanceDB check as not done and goes on", async () => {
    const { home, env } = await makeSplit(included.plugins);
    const { status, stdout, stderr } = run("repair-installed-plugin.mjs", ["--dry-run", "--no-smoke", "--maintain-lancedb"], { ...env, PLUR1BUS_DEPLOY: repoRoot, PATH: home });
    assert.equal(status, 3, stderr);
    assert.match(stdout, /LanceDB not checked: .* uses \$include at plugins,/);
    assert.match(stdout, /LanceDB versions: +⚠ not checked/);
    assert.match(stdout, /Dreaming cron: /);
    assert.doesNotMatch(stdout, /would run maintain-lancedb/);
  });

  it("a named store needs the configured one only for the check of a copy", async (t) => {
    const { home, state, store } = await makeSplit({ ...included.plugins, agents: { entries: { main: { workspace: "~/w" } } } });
    useHome(t, home);
    const opts = { config: join(state, "openclaw.json"), stateDir: state, agents: ["main"], all: false };
    assert.throws(() => resolveAgentPaths({ ...opts, base: "" }), { code: "CONFIG_INCLUDE" });
    assert.equal(resolveAgentPaths({ ...opts, base: store }).base, store);
    const stopped = { home, gatewayRunning: () => false };
    checkApplyPreconditions({ base: store, snapshot: home }, stopped);
    assert.throws(() => checkApplyPreconditions({ base: store, snapshot: home, allowRunningGateway: true }, stopped), { code: "CONFIG_INCLUDE" });
  });

  it("other parts of the file may come from elsewhere, the agents only for a caller that needs them", async () => {
    const other = { gateway: include, plugins: { entries: { other: include, "memory-lancedb-namespaced": { config: {} } } } };
    const { state } = await makeSplit({ ...other, agents: { entries: include } });
    assert.deepEqual(readHostConfigFile(state), { ...other, agents: { entries: include } });
    assert.throws(() => readHostConfigFile(state, undefined, { agents: true }), /uses \$include at agents\.entries,/);
  });

  it("the running store is saved and restored next to its own registry", async () => {
    const { state, store, env } = await makeSplit(included.plugins);
    appendTombstoneToRegistry(store, "main", buildTombstone({ card: { id: ids[1], text: "y", scope: "agent-private" }, agentId: "main", actor: "user" }));
    const args = ["--state-dir", state, "--base-db-path", store, "--json"];
    const created = run("snapshot-store.mjs", ["create", "--label", "test", ...args], env);
    assert.equal(created.status, 0, created.stdout + created.stderr);
    // Without the namespaces a restore cannot reapply every deletion.
    const { id } = JSON.parse(created.stdout).result;
    const restored = run("snapshot-store.mjs", ["restore", "--id", id, ...args], env);
    assert.notEqual(restored.status, 0);
    assert.match(restored.stdout + restored.stderr, /uses \$include at plugins,/);
    assert.ok(readdirSync(join(store, "main")).includes("memories.lance"));
    // The way out named by the message.
    const complete = join(state, "complete.json");
    writeFileSync(complete, JSON.stringify(plugin({ config: { baseDbPath: store } })));
    const again = run("snapshot-store.mjs", ["restore", "--id", id, ...args], { ...env, OPENCLAW_CONFIG_PATH: complete });
    assert.equal(again.status, 0, again.stdout + again.stderr);
  });
});

describe("N56-A-3 sensitivity-backfill", () => {
  it("takes only a snapshot that holds the table", { skip: process.platform === "win32" && "reads /proc" }, async () => {
    const { home, env } = makeHome();
    const copy = join(home, "copy");
    (await openTable(join(copy, "main"), [{ id: ids[0], text: "x", sensitivity: "", sensitivitySource: "", vector: [1, 0] }])).close();
    const snapshot = join(home, "snapshot");
    mkdirSync(snapshot);
    const apply = () => run("sensitivity-backfill.mjs", ["--agent", "main", "--base", copy, "--apply", "--allow-running-gateway", "--snapshot", snapshot], env);
    const refused = apply();
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /holds no table for agent main/);
    mkdirSync(join(snapshot, "memory", "lancedb-namespaced", "main", "memories.lance"), { recursive: true });
    const accepted = apply();
    assert.equal(accepted.status, 0, accepted.stderr);
  });
});

describe("run-semantic-link-index-phase43c", () => {
  const dryRun = async (rows) => {
    const { home, store, env } = makeHome();
    const vault = join(home, "vault");
    mkdirSync(join(vault, "plur1bus", "memories"), { recursive: true });
    for (const id of ids.slice(0, 2)) {
      writeFileSync(join(vault, "plur1bus", "memories", `${id}.md`), `---\nplur1bus_type: memory\nmemory_id: ${id}\nagent_id: main\nworkspace_id: main\n---\nBody of the card.\n`);
    }
    (await openTable(join(store, "main"), rows)).close();
    const workspaces = JSON.stringify([{ name: "main", vaultPath: vault, agentId: "main", workspaceKey: "main" }]);
    return run("run-semantic-link-index-phase43c.mjs", [], { ...env, PLUR1BUS_WORKSPACES: workspaces });
  };
  const rows = (vector) => ids.slice(0, 2).map((id) => ({ id, text: "x", type: "memory", status: "active", agentId: "main", workspaceId: "main", vector }));

  it("N56-A-18 reports the plan from the configured store", async () => {
    const { status, stdout, stderr } = await dryRun(rows([1, 0]));
    assert.equal(status, 0, stderr);
    const [{ dryRun: plan }] = JSON.parse(stdout.split("=== summary ===")[1]);
    assert.deepEqual([plan.vectorMatches, plan.searchCalls, plan.wouldWrite, plan.entries], [2, 2, true, 2]);
  });

  it("N56-A-18 ends with an error when searches fail", async () => {
    const { Field, Float32, List, Schema, Utf8 } = await import("apache-arrow");
    // A list of any length can be read, but not searched.
    const schema = new Schema([...["id", "text", "type", "status", "agentId", "workspaceId"].map((name) => new Field(name, new Utf8(), true)),
      new Field("vector", new List(new Field("item", new Float32(), true)), true)]);
    const { status, stdout, stderr } = await dryRun(lancedb.makeArrowTable(rows([1, 0]), { schema }));
    assert.equal(status, 1, stdout);
    assert.equal(JSON.parse(stdout.split("=== summary ===")[1])[0].dryRun.failedSearches, 2);
    assert.match(stderr, /search failed for/);
  });

  it("N63-G-1 links no memory that may not appear in a vault", async () => {
    const [first, second] = rows([1, 0]);
    const { status, stdout, stderr } = await dryRun([{ ...first, epistemicStatus: "active" }, { ...second, epistemicStatus: "disputed" }]);
    assert.equal(status, 0, stderr);
    const [{ dryRun: plan }] = JSON.parse(stdout.split("=== summary ===")[1]);
    assert.deepEqual([plan.vectorMatches, plan.searchCalls], [1, 1]);
  });

  it("N60-G-3 --apply writes through the gates of the service and names the closed ones", async () => {
    const { home, state, store } = makeHome();
    const vault = join(home, "vault");
    const index = join(vault, ".plur1bus", "link-index.json");
    const configure = (obsidianBridge, reembedding) => writeFileSync(join(state, "openclaw.json"), JSON.stringify({
      plugins: { entries: { "memory-lancedb-namespaced": { config: { baseDbPath: store, obsidianBridge, ...(reembedding && { reembedding }) } } } },
    }));
    const env = { HOME: home, USERPROFILE: home, OPENCLAW_STATE_DIR: state };
    const apply = () => run("run-semantic-link-index-phase43c.mjs", ["--apply"], { ...env,
      PLUR1BUS_WORKSPACES: JSON.stringify([{ name: "main", vaultPath: vault, agentId: "main", workspaceKey: "main" }]) });
    const applied = ({ stdout }) => JSON.parse(stdout.split("=== summary ===")[1])[0].applied;
    mkdirSync(join(vault, "plur1bus", "memories"), { recursive: true });
    for (const id of ids.slice(0, 2)) {
      writeFileSync(join(vault, "plur1bus", "memories", `${id}.md`), `---\nplur1bus_type: memory\nmemory_id: ${id}\nagent_id: main\nworkspace_id: main\n---\nBody of the card.\n`);
    }
    (await openTable(join(store, "main"), rows([1, 0]))).close();

    configure({ mode: "apply", dryRun: false, allowWrite: true });
    const unconfirmed = apply();
    assert.equal(unconfirmed.status, 1);
    assert.deepEqual(applied(unconfirmed).closedGates, ["vault_not_confirmed"]);

    recordOwnedVaultConfirmation({ baseDbPath: store, memoryCtx: { agentId: "main", workspaceIdentity: normalizeWorkspaceTarget("main") }, vaultPath: vault,
      confirmationValidated: true, confirmationNonce: randomUUID() });
    configure({ mode: "apply", dryRun: true, allowWrite: true });
    const dry = apply();
    assert.equal(dry.status, 1);
    assert.deepEqual(applied(dry).closedGates, ["dry_run"]);
    assert.equal(existsSync(index), false);

    configure({ mode: "apply", dryRun: false, allowWrite: true });
    const written = apply();
    assert.equal(written.status, 0, written.stderr);
    assert.equal(applied(written).ok, true);
    assert.equal(Object.keys(JSON.parse(readFileSync(index, "utf8")).entries).length, 2);
    const again = apply();
    assert.equal(again.status, 0, again.stderr);
    assert.equal(applied(again).unchanged, 1);
    const notes = join(vault, "plur1bus", "memories");
    renameSync(notes, `${notes}-away`);
    const nothing = apply();
    assert.equal(nothing.status, 1);
    assert.equal(applied(nothing).reason, "no_vector_matches");
    renameSync(`${notes}-away`, notes);

    configure({ mode: "apply", dryRun: false, allowWrite: true }, { activeGeneration: "g1" });
    (await openTable(join(store, "generations", "g1", "main"), rows([0, 1]))).close();
    const generation = apply();
    assert.equal(generation.status, 1);
    assert.deepEqual(applied(generation).closedGates, ["reembedding_generation_active"]);

    const unset = run("run-semantic-link-index-phase43c.mjs", ["--apply"], env);
    assert.equal(unset.status, 1);
    assert.match(unset.stderr, /PLUR1BUS_WORKSPACES is not set/);
  });

  it("N66-B-3 --apply accepts the vault confirmation from the chat of an agent whose folder is elsewhere", async () => {
    const { home, state, store } = makeHome();
    const vault = join(home, "vault");
    const folders = { eva: join(state, "workspace-eva"), bernd: join(home, "desk") };
    const configure = (agents) => writeFileSync(join(state, "openclaw.json"), JSON.stringify({ agents, plugins: { entries: { "memory-lancedb-namespaced": { config: {
      baseDbPath: store, obsidianBridge: { mode: "apply", dryRun: false, allowWrite: true, workspaces: Object.keys(folders).map((id) => ({ workspaceId: id, agentId: id, path: vault })) },
    } } } } }));
    const list = [{ id: "main" }, { id: "Eva" }, { id: "bernd", workspace: folders.bernd }];
    const apply = (agentId) => {
      const { stdout, stderr } = run("run-semantic-link-index-phase43c.mjs", ["--apply"], { HOME: home, USERPROFILE: home, OPENCLAW_STATE_DIR: state,
        PLUR1BUS_WORKSPACES: JSON.stringify([{ name: agentId, vaultPath: vault, agentId, workspaceKey: agentId }]) });
      return { stderr, applied: JSON.parse(stdout.split("=== summary ===")[1])[0].applied };
    };
    mkdirSync(join(vault, "plur1bus", "memories"), { recursive: true });
    for (const [index, id] of ids.entries()) {
      const agentId = index < 2 ? "eva" : "bernd";
      writeFileSync(join(vault, "plur1bus", "memories", `${id}.md`), `---\nplur1bus_type: memory\nmemory_id: ${id}\nagent_id: ${agentId}\nworkspace_id: ${agentId}\n---\nBody of the card.\n`);
    }
    for (const [agentId, own] of [["eva", ids.slice(0, 2)], ["bernd", ids.slice(2)]]) {
      mkdirSync(folders[agentId], { recursive: true });
      (await openTable(join(store, agentId), own.map((id) => ({ id, text: "x", type: "memory", status: "active", agentId, workspaceId: agentId, vector: [1, 0] })))).close();
    }
    configure({ list });
    for (const agentId of Object.keys(folders)) {
      assert.deepEqual(apply(agentId).applied.closedGates, ["vault_not_confirmed"], agentId);
      recordOwnedVaultConfirmation({ baseDbPath: store, memoryCtx: { agentId, workspaceIdentity: `workspace-dir:v1:${realpathSync(folders[agentId])}` }, vaultPath: vault,
        confirmationValidated: true, confirmationNonce: randomUUID() });
      const { applied, stderr } = apply(agentId);
      assert.equal(applied.ok, true, stderr);
    }
    // Only OpenClaw resolves an included list, so the folder stays unknown and the gate closed.
    configure({ $include: "./agents.json" });
    const unknown = apply("eva");
    assert.deepEqual(unknown.applied.closedGates, ["vault_not_confirmed"]);
    assert.match(unknown.stderr, /The workspace of agent eva is unknown: .*\$include/);
  });

  it("N57-G-3 leaves no store behind for a mistyped agent", () => {
    const { home, store, env } = makeHome();
    const vault = join(home, "vault");
    mkdirSync(vault, { recursive: true });
    const workspaces = JSON.stringify([{ name: "main", vaultPath: vault, agentId: "tippfehler", workspaceKey: "main" }]);
    const { status, stderr } = run("run-semantic-link-index-phase43c.mjs", [], { ...env, PLUR1BUS_WORKSPACES: workspaces });
    assert.notEqual(status, 0);
    assert.match(stderr, /no memories table/);
    assert.equal(existsSync(join(store, "tippfehler")), false);
  });

  it("N57-G-3 a semantic preview leaves no store behind for an agent without memories", async () => {
    const { home, store } = makeHome();
    const vault = join(home, "vault");
    mkdirSync(join(vault, "plur1bus", "memories"), { recursive: true });
    writeFileSync(join(vault, "plur1bus", "memories", `${ids[0]}.md`), `---\nplur1bus_type: memory\nmemory_id: ${ids[0]}\nagent_id: neu\nworkspace_id: main\n---\nBody of the card.\n`);
    const { applySemanticLinkIndex } = await import("../lib/obsidian/semantic-link-discoverer.js");
    const result = await applySemanticLinkIndex({ vaultPath: vault, baseDbPath: store, reviewRoot: "plur1bus", agentId: "neu", workspaceKey: "main" },
      { confirm: false, searchSimilar: async () => [] });
    assert.equal(result.plan.vectorMatches, 0);
    assert.equal(existsSync(join(store, "neu")), false);
  });
});

describe("configured paths", () => {
  it("N55-A-15 and A-18 knowledge-align uses the configured store and a workspace below the home directory", (t) => {
    const { home, state, store } = makeHome({ agents: { entries: { main: { workspace: "~/.openclaw/workspace" } } } });
    useHome(t, home);
    const { base, agents } = resolveAgentPaths({ config: join(state, "openclaw.json"), base: "", agents: ["main"], all: false });
    assert.equal(base, store);
    assert.equal(agents[0].workspaceDir, join(state, "workspace"));
  });

  it("N55-A-15 the promoted-memory reindex and reembed-clean read a workspace below the home directory", (t) => {
    const { home, state } = makeHome();
    mkdirSync(join(state, "workspace"));
    writeFileSync(join(state, "workspace", "MEMORY.md"), "# Memory\n");
    useHome(t, home);
    const config = { agents: { list: [{ id: "main", workspace: "~/.openclaw/workspace" }] } };
    const [target] = discoverPromotionTargets(config, state);
    assert.equal(target.workspaceDir, realPath(join(state, "workspace")));
    assert.equal(agentWorkspaceDir(config, "main", state), join(state, "workspace"));
    const two = { agents: { defaults: { workspace: join(state, "workspace") }, entries: { main: { default: true }, helper: {} } } };
    assert.deepEqual(["main", "helper"].map((id) => agentWorkspaceDir(two, id, state)), [join(state, "workspace"), join(state, "workspace", "helper")]);
    assert.equal(agentWorkspaceDir({ agents: { defaults: { workspace: "workspace" } } }, "main", state), join(state, "workspace"));
  });

  it("N56-A-13 the store outside the state directory counts as live", (t) => {
    const { home, store } = makeHome();
    useHome(t, home);
    const check = (base) => checkApplyPreconditions({ base, snapshot: home, allowRunningGateway: true }, { home, gatewayRunning: () => true });
    assert.throws(() => check(join(store, "generations", "g1")), /only allowed for a copy outside/);
    check(join(home, "copy"));
  });

  // Only Linux asks systemctl. The stand-in therefore counts for scripts that take the platform for Linux.
  it("N56-A-13 a link to the running store is no copy", { skip: process.platform === "win32" && "uses a systemctl stand-in and /proc" }, async () => {
    const { home, state, store, env } = makeHome();
    (await openTable(join(store, "main"), [{ id: ids[0], text: "x", status: "active", sensitivity: "", sensitivitySource: "", vector: [1, 0] }])).close();
    const link = join(home, "link");
    symlinkSync(store, link);
    // The configuration may name the link as well.
    const realState = join(home, "real-state");
    renameSync(state, realState);
    symlinkSync(realState, state);
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), "#!/bin/sh\necho active\n", { mode: 0o755 });
    const platform = join(home, "platform.cjs");
    writeFileSync(platform, `Object.defineProperty(process, "platform", { value: "linux" });`);
    const running = { ...env, PATH: `${bin}:${process.env.PATH}` };
    const apply = ["--agent", "main", "--base", link, "--apply", "--allow-running-gateway"];
    for (const [script, args] of [["build-fts-index.mjs", apply], ["sensitivity-backfill.mjs", [...apply, "--snapshot", home]]]) {
      const { status, stdout, stderr } = run(script, args, running, ["--require", platform]);
      assert.equal(status, 1, stdout);
      assert.match(stderr, /gateway is running \(.*active.*\); stop it before --apply/, script);
    }
  });

  it("N59-A-4 an unreadable process list stops the writing scripts with a clear reason", { skip: process.platform === "win32" && "uses a systemctl stand-in and /proc" }, async () => {
    const { home, store, env } = makeHome();
    (await openTable(join(store, "main"), [{ id: ids[0], text: "x", status: "active", sensitivity: "", sensitivitySource: "", vector: [1, 0] }])).close();
    const bin = join(home, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "systemctl"), "#!/bin/sh\necho inactive\nexit 3\n", { mode: 0o755 });
    const preload = join(home, "preload.cjs");
    writeFileSync(preload, `
      const fs = require("node:fs");
      const { readdirSync } = fs;
      fs.readdirSync = (path, ...rest) => {
        if (path === "/proc") throw Object.assign(new Error("ENOENT: /proc"), { code: "ENOENT" });
        return readdirSync(path, ...rest);
      };
      Object.defineProperty(process, "platform", { value: "linux" });
      require("node:module").syncBuiltinESMExports();
    `);
    for (const [script, args] of [["build-fts-index.mjs", ["--all"]], ["sensitivity-backfill.mjs", ["--agent", "main", "--snapshot", home]]]) {
      const { status, stderr } = run(script, [...args, "--apply"], { ...env, PATH: `${bin}:${process.env.PATH}` }, ["--require", preload]);
      assert.equal(status, 1);
      assert.match(stderr, /cannot tell whether the gateway is running \(.*process list unreadable: ENOENT\)/, script);
    }
  });

  it("N59-A-5 build-fts-index --all covers every recall namespace and the pools, --agent the writer", async () => {
    for (const generation of [null, "g1"]) {
      const { state, store, env } = makeHome();
      const reembedding = generation ? { reembedding: { activeGeneration: generation } } : {};
      writeFileSync(join(state, "openclaw.json"), JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config: {
        baseDbPath: store, ...reembedding,
        namespaces: { activeWriteNamespace: "team", activeRecallNamespaces: ["team", "family"], legacyReadOnlyNamespaces: ["old"] },
      } } } } }));
      const root = generation ? join(store, "generations", generation) : store;
      const tables = [join("team", "main"), join("family", "main"), join("old", "main"), join(".plur1bus-shared", "users", "k")];
      // No recall reads this one.
      for (const table of [...tables, join("other", "main")]) (await openTable(join(root, table), [{ id: ids[0], text: "x", vector: [1, 0] }])).close();
      const listed = (...args) => {
        const result = run("build-fts-index.mjs", [...args, "--json"], env);
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout).report.map((entry) => entry.table).sort();
      };
      const real = (table) => realpathSync(join(root, table));
      assert.deepEqual(listed("--all"), tables.map(real).sort());
      assert.deepEqual(listed("--agent", "main").map((path) => realpathSync(path)), [real(tables[0])]);
      assert.deepEqual(listed("--all", "--base", join(root, "other")), [real(join("other", "main"))]);
    }
  });

  it("N60-G-3 the one-shot scripts that cannot write say so and fail", () => {
    const { store, env } = makeHome();
    for (const [script, writer] of [["run-graph-links-once.mjs", /Obsidian bridge/], ["run-semantic-discover-once.mjs", /discover-semantic-links/]]) {
      const { status, stderr } = run(script, [], env);
      assert.equal(status, 1, script);
      assert.match(stderr, /^Nothing written: /);
      assert.match(stderr, writer);
    }
    assert.deepEqual(readdirSync(store), []);
  });

  it("N55-A-18 the diagnosis and the other maintenance scripts open the configured store", async () => {
    const { store, env } = makeHome();
    (await openTable(join(store, "main"), [{ id: ids[0], text: "x", status: "active", vector: [1, 0] }])).close();
    for (const script of ["dedupe-memory-ids.mjs", "importance-metrics.mjs", "backfill-manual-core-markers.mjs",
      "maintain-lancedb.mjs", "repair-installed-plugin.mjs"]) {
      const { stdout, stderr } = run(script, script === "repair-installed-plugin.mjs" ? ["--dry-run", "--no-smoke", "--deploy-dir", repoRoot] : [], env);
      assert.match(stdout + stderr, /main/, script);
      assert.doesNotMatch(stdout + stderr, /not found|Keine Agent-IDs|No LanceDB/, script);
    }
  });
});

describe("unknown agents", () => {
  const unknown = (store) => {
    assert.equal(existsSync(join(store, "tippfehler")), false, "no store folder may appear");
    assert.deepEqual(readdirSync(store), []);
  };

  for (const [script, args] of [
    ["dedupe-memory-ids.mjs", ["tippfehler"]],
    ["importance-backfill.mjs", ["tippfehler"]],
    ["importance-metrics.mjs", ["tippfehler"]],
    ["importance-phase1-reset.mjs", ["tippfehler"]],
    ["sensitivity-backfill.mjs", ["--agent", "tippfehler"]],
  ]) {
    it(`N57-G-5 ${script} reports a mistyped agent and creates nothing`, () => {
      const { store, env } = makeHome();
      const { status, stdout, stderr } = run(script, args, { ...env, DEEPSEEK_API_KEY: "test", KIMI_API_KEY: "test" });
      assert.equal(status, 1, stdout + stderr);
      assert.match(stdout + stderr, /no memories table under .*tippfehler/);
      unknown(store);
    });
  }

  it("N57-G-5 compare-recall.mjs reports a mistyped agent and creates nothing", () => {
    const { home, state, store, env } = makeHome();
    writeFileSync(join(state, "openclaw.json"), JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": {
      config: { baseDbPath: store, embedding: { model: "text-embedding-3-large", dimensions: 3072 }, reranker: { model: "rerank-v3.5" } },
    } } } }));
    const queries = join(home, "queries.json");
    writeFileSync(queries, JSON.stringify(["tippfehler", "zwei", "drei"].flatMap((agentId) =>
      Array.from({ length: 10 }, (_, i) => ({ id: `${agentId}-${i}`, agentId, query: "Frage" })))));
    // The query is embedded before the store is opened.
    const offline = `globalThis.fetch = async () => new Response(JSON.stringify({ object: "list", model: "x",
      data: [{ object: "embedding", index: 0, embedding: Array(3072).fill(0.1) }], usage: { prompt_tokens: 1, total_tokens: 1 } }),
      { headers: { "content-type": "application/json" } });`;
    const { status, stdout, stderr } = run("compare-recall.mjs", ["--queries", queries, "--output", join(home, "out.json"),
      "--decision-base-url", "https://decision.example/v1", "--decision-key-env", "BENCH_TEST"],
    { ...env, OPENAI_API_KEY: "test", COHERE_API_KEY: "test", BENCH_TEST: "test" },
    ["--import", `data:text/javascript,${encodeURIComponent(offline)}`]);
    assert.equal(status, 1, stdout);
    assert.match(stderr, /no memories table under .*tippfehler/);
    unknown(store);
  });
});
