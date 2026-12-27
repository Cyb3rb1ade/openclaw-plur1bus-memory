/**
 * The installer on an existing installation: what it changes, which store it
 * takes, and what is left when it stops halfway.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createStore, fixture, ids, installerTest, mainOnly, pluginId, readRows, row } from "./helpers/installer-fixture.js";

const places = [["local", ""], ["remote", "fixture:"]];
const openai = { provider: "openai", apiKey: "fixture-secret", model: "fixture", dimensions: 2 };
const entry = (config) => ({ ...mainOnly, plugins: { entries: { [pluginId]: { enabled: true, config } } } });
const plugin = (f) => f.config().plugins.entries[pluginId];
/** Feature profile, memory mode, active-memory, embedding, reminder model, reranker, merging, vault. */
const answers = ({ profile = "", mode = "reconfigure", activeMemory = "", embedding = "", reranker = "", rest = "" } = {}) =>
  `${profile}\n${mode}\n${activeMemory}\n${embedding}\n\n${reranker}\n${rest}`;
const blank = "\n".repeat(60);
const inState = (f, folder) => (existsSync(path.join(f.state, folder)) ? readdirSync(path.join(f.state, folder)) : []);
const backups = (f) => readdirSync(f.state).filter((name) => name.startsWith("openclaw.json."));

for (const [place, host] of places) {
  installerTest(`reconfiguring a ${place} installation changes only the answers and names them`, async (t) => {
    const existing = {
      embedding: { ...openai, requestTimeoutMs: 9000 }, security: { allowedUserIds: ["1234567"] }, neo: { statePath: "/neo-elsewhere" }, captureMaxChars: 4321,
      reranker: { provider: "voyage", apiKeyEnv: "VOYAGE_API_KEY" }, merging: { enabled: true, threshold: 0.9 }, obsidianBridge: { enabled: false, includeGlobs: ["a/**"] },
      reminders: { decider: "jev", delivery: "prompt" },
    };
    const f = fixture(t, entry(existing));
    await createStore(path.join(f.state, "memory/lancedb-namespaced/main"), [row(ids.kept, "kept")]);
    const unchanged = f.run([], { host, input: answers() + blank });
    assert.equal(unchanged.status, 0, unchanged.output);
    assert.deepEqual(plugin(f), { enabled: true, hooks: { allowConversationAccess: true }, config: { ...existing, baseDbPath: path.join(f.state, "memory/lancedb-namespaced") } });
    assert.match(unchanged.output, /die sich ändern: baseDbPath, hooks\n/);
    assert.match(unchanged.output, /Unverändert bleiben: .*embedding.*security/);
    assert.doesNotMatch(unchanged.output, /fixture-secret|1234567/);

    const preview = f.run(["--dry-run"], { host });
    assert.equal(preview.status, 0, preview.output);

    const changed = f.run([], { host, input: answers({ reranker: "local", rest: "n\n" }) + blank });
    assert.equal(changed.status, 0, changed.output);
    const { config } = plugin(f);
    assert.deepEqual({ ...config, reranker: existing.reranker, merging: existing.merging }, { ...existing, baseDbPath: path.join(f.state, "memory/lancedb-namespaced") });
    assert.equal(config.reranker.provider, "local-transformers");
    assert.equal(config.reranker.apiKeyEnv, undefined);
    assert.deepEqual(config.merging, { enabled: false, threshold: 0.9 });
    assert.match(changed.output, /die sich ändern: merging\.enabled, reranker\.apiKeyEnv, reranker\.enabled, reranker\.local, reranker\.provider\n/);
  });

  installerTest(`the ${place} store in the home of the gateway belongs to an installation that names none`, async (t) => {
    const config = entry({ embedding: openai });
    const f = fixture(t, config, { stateName: "opt/openclaw" });
    const store = path.join(f.home, ".openclaw/memory/lancedb-namespaced");
    await createStore(path.join(store, "main"), [row(ids.kept, "kept")]);
    const before = readFileSync(f.configPath, "utf8");
    for (const args of [["--accept-defaults"], []]) {
      const stopped = f.run(args, { host, input: args.length ? "" : "n\n" });
      assert.equal(stopped.status, 1, stopped.output);
      assert.match(stopped.output, /Speicher dieser Installation ist nicht eindeutig/);
      assert.ok(stopped.output.includes(store), stopped.output);
      assert.doesNotMatch(stopped.output, /Erstinstallation/);
      assert.equal(readFileSync(f.configPath, "utf8"), before);
      assert.deepEqual(readdirSync(f.state), ["openclaw.json"]);
    }
    const result = f.run([], { host, input: `y\n${answers()}${blank}` });
    assert.equal(result.status, 0, result.output);
    assert.equal(plugin(f).config.baseDbPath, store);
    const snapshots = inState(f, "memory/.snapshots");
    assert.equal(readFileSync(path.join(f.state, "memory/.snapshots", snapshots.find((name) => name.endsWith(".store"))), "utf8").trim(), store);
    assert.equal(existsSync(path.join(f.state, "memory/lancedb-namespaced")), false);
  });

  installerTest(`keeping the config of a ${place} installation settles where its store is`, async (t) => {
    for (const named of [false, true]) {
      const existing = { embedding: openai, ...(named ? { baseDbPath: "~/own-store" } : {}) };
      const f = fixture(t, entry(existing), { stateName: "opt/openclaw" });
      const store = path.join(f.state, "memory/lancedb-namespaced");
      await createStore(path.join(named ? path.join(f.home, "own-store") : store, "main"), [row(ids.kept, "kept")]);
      const result = f.run(["--reminder-model", "none"], { host, input: blank });
      assert.equal(result.status, 0, result.output);
      assert.deepEqual(plugin(f).config, { embedding: openai, baseDbPath: named ? "~/own-store" : store });
      assert.match(result.output, named ? /die sich ändern: hooks\n/ : /die sich ändern: baseDbPath, hooks\n/);
      assert.equal(inState(f, "memory/.snapshots").filter((name) => name.endsWith(".tar.gz")).length, 1);
    }
  });

  installerTest(`a new ${place} installation next to another one gets its own store`, async (t) => {
    const f = fixture(t, mainOnly, { stateName: "home/.openclaw-work" });
    const other = path.join(f.home, ".openclaw/memory/lancedb-namespaced");
    await createStore(path.join(other, "main"), [row(ids.kept, "kept")]);
    const result = f.run(["--accept-defaults"], { host });
    assert.equal(result.status, 0, result.output);
    assert.ok(result.output.includes(`Unter ${other} liegt ein weiterer PLUR1BUS-Speicher`), result.output);
    assert.equal(plugin(f).config.baseDbPath, path.join(f.state, "memory/lancedb-namespaced"));
    assert.ok(existsSync(path.join(f.state, "memory/lancedb-namespaced/main")));
    assert.deepEqual(readdirSync(path.join(f.home, ".openclaw/memory")), ["lancedb-namespaced"]);
  });

  installerTest(`a failed ${place} snapshot leaves nothing behind and says what to do`, async (t) => {
    const f = fixture(t, entry({ embedding: openai }));
    await createStore(path.join(f.state, "memory/lancedb-namespaced/main"), [row(ids.kept, "kept")]);
    const before = readFileSync(f.configPath, "utf8");
    for (const [ending, status] of [["exit 1", 1], ["kill -INT $INSTALLER_PID; kill -INT $$; sleep 1", 130], ["kill -TERM $INSTALLER_PID; exit 1", 143]]) {
      f.stub("tar", `echo half > "$2"\n${ending}`);
      const result = f.run(["--accept-defaults"], { host });
      assert.equal(result.status, status, result.output);
      if (status === 1) assert.match(result.output, /Snapshot des Speichers ist fehlgeschlagen[^]*systemctl --user stop openclaw-gateway[^]*unverändert/);
      else assert.match(result.output, /Installer wurde unterbrochen/);
      assert.deepEqual(inState(f, "memory/.snapshots"), []);
      assert.deepEqual(backups(f), []);
      assert.equal(readFileSync(f.configPath, "utf8"), before);
      assert.equal(existsSync(path.join(f.state, "extensions")), false);
    }
    // Another run may still be writing its file.
    writeFileSync(path.join(f.state, "memory/.snapshots/lancedb-20260101-000000.tar.gz.partial"), "other");
    const named = f.run(["--accept-defaults"], { host });
    assert.match(named.output, /Unvollständige Snapshots früherer Läufe[^]*lancedb-20260101-000000\.tar\.gz\.partial/);
    assert.deepEqual(inState(f, "memory/.snapshots"), ["lancedb-20260101-000000.tar.gz.partial"]);
  });

  installerTest(`an aborted ${place} installation is taken back as a whole`, async (t) => {
    const f = fixture(t, entry({ embedding: openai }));
    const store = path.join(f.state, "memory/lancedb-namespaced/main");
    await createStore(store, [row(ids.kept, "kept")]);
    const first = f.run(["--accept-defaults"], { host });
    assert.equal(first.status, 0, first.output);
    const changed = { ...f.config(), channels: { telegram: { note: "set after the first run" } } };
    writeFileSync(f.configPath, JSON.stringify(changed));

    const input = answers();
    for (const [how, abort] of [
      ["interrupted when the snapshot gets its name", () => {
        f.stub("mv", '/bin/mv "$@"\ncase "$*" in *.tar.gz) kill -INT $INSTALLER_PID;; esac');
        const result = f.run(["--accept-defaults"], { host });
        f.stub("mv", 'exec /bin/mv "$@"');
        return result;
      }],
      ["copying the plugin fails", () => { f.stub("rsync", "exit 1"); return f.run(["--accept-defaults"], { host }); }],
      ["interrupted while copying", () => { f.stub("rsync", "kill -INT $INSTALLER_PID; kill -INT $$; sleep 1"); return f.run(["--accept-defaults"], { host }); }],
      ["the input ends at the vault question", () => { f.stub("rsync", "exit 0"); return f.run([], { host, input }); }],
    ]) {
      // The names hold whole seconds.
      const stamps = new Set(inState(f, "memory/.snapshots").map((name) => name.slice(8, 23)));
      let result = abort();
      while (inState(f, "memory/.snapshots").filter((name) => name.endsWith(".tar.gz")).length < Math.min(5, stamps.size + 1)) result = abort();
      assert.notEqual(result.status, 0, how);
      assert.deepEqual(f.config(), changed, how);
      const snapshots = inState(f, "memory/.snapshots");
      assert.equal(snapshots.some((name) => name.endsWith(".partial")), false, how);
      for (const name of snapshots) assert.ok(existsSync(`${f.configPath}.bak.${name.slice(8, 23)}`), `${how}: ${name} has its config`);
      assert.equal(backups(f).some((name) => /tmp|partial/.test(name)), false, how);
    }
    // A remote target needs the script in its own extension.
    const extension = path.join(f.state, "extensions", pluginId);
    mkdirSync(extension, { recursive: true });
    for (const name of ["scripts", "lib", "node_modules", "package.json"]) symlinkSync(path.join(f.source, name), path.join(extension, name));
    const rollback = f.run(["--rollback"], { host });
    assert.equal(rollback.status, 0, rollback.output);
    assert.match(rollback.output, /openclaw\.json wiederhergestellt/);
    assert.deepEqual(await readRows(store), { [ids.kept]: "active" });
    assert.deepEqual(f.config(), changed, "the settings made after the first run stay");
  });
}

installerTest("a rollback takes the config that belongs to the snapshot, or none", async (t) => {
  const f = fixture(t, entry({ embedding: openai }));
  await createStore(path.join(f.state, "memory/lancedb-namespaced/main"), [row(ids.kept, "kept")]);
  assert.equal(f.run(["--accept-defaults"]).status, 0);
  const [bak] = backups(f);
  const snapshots = path.join(f.state, "memory/.snapshots");
  const snapshot = readdirSync(snapshots).find((name) => name.endsWith(".tar.gz"));
  assert.equal(snapshot.slice(8, 23), bak.slice(-15));
  const installed = f.config();

  // An older run left its config, this snapshot has none.
  renameSync(path.join(f.state, bak), `${f.configPath}.bak.20260101-000000`);
  writeFileSync(`${f.configPath}.bak.1`, "{}");
  const kept = f.run(["--rollback"]);
  assert.equal(kept.status, 0, kept.output);
  assert.match(kept.output, /Zu diesem Snapshot gibt es keine Sicherung von openclaw\.json/);
  assert.deepEqual(f.config(), installed);

  // Up to 7.29.3 the config was saved some seconds later in the same run, and nothing told what the snapshot holds.
  renameSync(path.join(snapshots, snapshot), path.join(snapshots, "lancedb-20260301-100000.tar.gz"));
  for (const [stamp, name] of [["20260301-100007", "own"], ["20260401-000000", "later"], ["20260201-000000", "earlier"]]) {
    writeFileSync(`${f.configPath}.bak.${stamp}`, JSON.stringify({ ...installed, from: name }));
  }
  const older = f.run(["--rollback"]);
  assert.equal(older.status, 0, older.output);
  assert.equal(f.config().from, "own");
});

installerTest("an interrupted rollback leaves store and config as they were", async (t) => {
  const f = fixture(t, entry({ embedding: openai }));
  const store = path.join(f.state, "memory/lancedb-namespaced/main");
  await createStore(store, [row(ids.kept, "kept")]);
  assert.equal(f.run(["--accept-defaults"]).status, 0);
  const installed = f.config();
  f.stub("cp", `/bin/cp "$@"\ncase "$*" in *.bak.*) kill -INT $INSTALLER_PID;; esac`);
  const result = f.run(["--rollback"]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Rollback wurde unterbrochen/);
  assert.deepEqual(f.config(), installed);
  assert.deepEqual(await readRows(store), { [ids.kept]: "active" });
  assert.equal(readdirSync(f.state).some((name) => name.startsWith(".plur1bus-rollback.")), false);
});

installerTest("a setting the plugin rejects is named before the first change", (t) => {
  const f = fixture(t, entry({ embedding: openai, fromTheFuture: "fixture-value" }));
  const rejected = f.run(["--accept-defaults"]);
  assert.equal(rejected.status, 1, rejected.output);
  assert.match(rejected.output, /fromTheFuture: unknown property[^]*Es wurde nichts geändert/);
  assert.doesNotMatch(rejected.output, /fixture-value/);
  assert.deepEqual(readdirSync(f.state), ["openclaw.json"]);
});

installerTest("reconfiguring active-memory keeps the settings the dialog does not ask for", (t) => {
  const config = entry({ embedding: openai });
  config.plugins.entries["active-memory"] = { enabled: false, config: { enabled: false, agents: ["eva"], model: "a/b", timeoutMs: 1 } };
  const f = fixture(t, config);
  const result = f.run([], { input: answers({ mode: "keep", activeMemory: "reconfigure" }) + blank });
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(f.config().plugins.entries["active-memory"], { enabled: true, config: { enabled: true, agents: ["eva"], model: "a/b", timeoutMs: 1 } });
});

installerTest("a dimension that is no number is asked for again", (t) => {
  const f = fixture(t, entry({ embedding: openai }));
  const result = f.run([], { input: `\nreconfigure\n\ncustom\n\nhttps://one.example/v1\nm\nviele\n12${blank}` });
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /positive ganze Zahl/);
  assert.deepEqual(plugin(f).config.embedding, { provider: "openai-compatible", apiKey: "fixture-secret", baseUrl: "https://one.example/v1", model: "m", dimensions: 12 });
});
