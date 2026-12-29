import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { appendTombstoneToRegistry, buildTombstone } from "../lib/tombstone.js";

const SCRIPT_PATH = join(process.cwd(), "scripts", "auto-capture-lancedb.mjs");
const AGENT_ID = "agent-a";
const SESSION_NAME = "session.jsonl";
const tempDirs = [];

const LIVE_ROTATION_PRELOAD = `
const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");

const targetPath = process.env.CAPTURE_ROTATE_AFTER_IDENTITY_PATH || "";
const replacementPath = process.env.CAPTURE_ROTATION_REPLACEMENT_PATH || "";

if (targetPath && replacementPath) {
  const originalOpenSync = fs.openSync;
  const originalStatSync = fs.statSync;
  const originalFstatSync = fs.fstatSync;
  const originalRenameSync = fs.renameSync;
  const targetDescriptors = new Set();
  let rotated = false;

  function rotateAfterIdentityCapture() {
    if (rotated) return;
    originalRenameSync.call(fs, replacementPath, targetPath);
    rotated = true;
  }

  fs.openSync = function patchedOpenSync(path, ...args) {
    const descriptor = originalOpenSync.call(this, path, ...args);
    if (String(path) === targetPath) targetDescriptors.add(descriptor);
    return descriptor;
  };

  fs.statSync = function patchedStatSync(path, ...args) {
    const stats = originalStatSync.call(this, path, ...args);
    if (String(path) === targetPath) rotateAfterIdentityCapture();
    return stats;
  };

  fs.fstatSync = function patchedFstatSync(descriptor, ...args) {
    const stats = originalFstatSync.call(this, descriptor, ...args);
    if (targetDescriptors.has(descriptor)) rotateAfterIdentityCapture();
    return stats;
  };

  syncBuiltinESMExports();
}
`;

function jsonlMessage(role, content, id) {
  return JSON.stringify({
    id,
    timestamp: "2026-07-19T08:00:00.000Z",
    message: { role, content },
  }) + "\n";
}

function checkpointOffset(state, fileName = SESSION_NAME) {
  const entry = state?.files?.[fileName];
  return typeof entry === "number" ? entry : Number(entry?.offset || 0);
}

function writeModule(path, source) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, source, "utf8");
}

function createPluginFixture(pluginDir) {
  writeFileSync(join(pluginDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");

  writeModule(join(pluginDir, "lib", "providers", "config-normalize.js"), `
export function normalizeEmbeddingConfig(config = {}) {
  return { dimensions: 3, model: "fixture", ...config };
}
`);

  writeModule(join(pluginDir, "lib", "providers", "factory.js"), `
import { appendFileSync } from "node:fs";
function vectorFor(text) {
  let hash = 0;
  for (const char of String(text)) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return [hash % 97, (hash >>> 7) % 89, (hash >>> 15) % 83];
}

export function createEmbeddingProvider() {
  return {
    dimensions() { return 3; },
    async embedBatch(texts) {
      if (!Array.isArray(texts) || texts.length === 0) {
        throw new Error("fixture rejects an empty embedding batch");
      }
      if (process.env.CAPTURE_EMBED_LOG) appendFileSync(process.env.CAPTURE_EMBED_LOG, texts.join("\\n") + "\\n");
      const failText = process.env.CAPTURE_FAIL_EMBED_TEXT || "";
      if (failText && texts.some((text) => String(text).includes(failText))) {
        throw new Error(\`injected embed failure for \${failText}\`);
      }
      const badVectorText = process.env.CAPTURE_BAD_VECTOR_TEXT || "";
      return texts.map((text) => badVectorText && String(text).includes(badVectorText) ? [1] : vectorFor(text));
    },
  };
}
`);

  writeModule(join(pluginDir, "lib", "score.js"), `
export function distanceToScore(distance) {
  return 1 / (1 + Number(distance || 0));
}
`);

  writeModule(join(pluginDir, "lib", "categorize.js"), `
export function categorizeMemory() {
  return "fact";
}
`);

  writeModule(join(pluginDir, "node_modules", "@lancedb", "lancedb", "package.json"), `
{"type":"module","exports":"./dist/index.js"}
`);

  writeModule(join(pluginDir, "node_modules", "@lancedb", "lancedb", "dist", "index.js"), `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function rowsPath(dbPath, name = "memories") {
  return join(dbPath, name + ".fixture.json");
}

function readRows(dbPath, name) {
  const path = rowsPath(dbPath, name);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
}

function saveRows(dbPath, rows, name) {
  mkdirSync(dbPath, { recursive: true });
  writeFileSync(rowsPath(dbPath, name), JSON.stringify(rows), "utf8");
}

function vectorsEqual(left, right) {
  return Array.isArray(left)
    && Array.isArray(right)
    && left.length === right.length
    && left.every((value, index) => value === right[index]);
}

function identityTable(dbPath) {
  const builder = { limit() { return builder; }, async toArray() { return readRows(dbPath, "_embedding_identity"); } };
  return { query() { return builder; } };
}

function createTable(dbPath) {
  return {
    async schema() {
      return { fields: readRows(dbPath, "schema") };
    },
    async addColumns() {},
    async delete(expression) {
      saveRows(dbPath, readRows(dbPath).filter((row) => !expression.includes(row.id)));
    },
    query() {
      const vectors = [];
      let whereExpression = "";
      let resultLimit = Infinity;
      const builder = {
        select() { return builder; },
        nearestTo(vector) { vectors.push(vector); return builder; },
        addQueryVector(vector) { vectors.push(vector); return builder; },
        where(expression) { whereExpression = String(expression); return builder; },
        limit(value) { resultLimit = Number(value); return builder; },
        async toArray() {
          const rows = readRows(dbPath);
          if (whereExpression.startsWith("sourceMessageId IN (")) {
            return rows.filter(row => row.sourceMessageId && whereExpression.includes("'" + row.sourceMessageId + "'"));
          }
          if (whereExpression) {
            const match = whereExpression.match(/id\\s*=\\s*["']([^"']+)["']/i);
            const hiddenText = process.env.CAPTURE_HIDE_READBACK_TEXT || "";
            return (match ? rows.filter((row) => row.id === match[1]) : [])
              .filter((row) => !hiddenText || !String(row.text).includes(hiddenText))
              .slice(0, resultLimit);
          }
          if (process.env.CAPTURE_FAIL_DUPLICATE_QUERY === "1") {
            throw new Error("injected duplicate query failure");
          }
          if (process.env.CAPTURE_DISABLE_SEMANTIC_DEDUP === "1") return [];
          const results = [];
          for (let index = 0; index < vectors.length; index++) {
            const row = rows.find((candidate) => candidate.id !== "init" && vectorsEqual(candidate.vector, vectors[index]));
            if (row) results.push({ query_index: index, _distance: 0 });
          }
          return results.slice(0, resultLimit);
        },
      };
      return builder;
    },
    search(vector) {
      return {
        limit() { return this; },
        async toArray() {
          if (process.env.CAPTURE_FAIL_DUPLICATE_QUERY === "1") {
            throw new Error("injected duplicate search failure");
          }
          if (process.env.CAPTURE_DISABLE_SEMANTIC_DEDUP === "1") return [];
          const row = readRows(dbPath).find((candidate) => candidate.id !== "init" && vectorsEqual(candidate.vector, vector));
          return row ? [{ ...row, _distance: 0 }] : [];
        },
      };
    },
    async add(rows) {
      const failText = process.env.CAPTURE_FAIL_INSERT_TEXT || "";
      if (failText && rows.some((row) => String(row.text).includes(failText))) {
        throw new Error(\`injected insert failure for \${failText}\`);
      }
      saveRows(dbPath, [...readRows(dbPath), ...rows]);
      if (process.env.CAPTURE_CRASH_AFTER_ADD === "1") {
        process.exit(86);
      }
    },
  };
}

export async function connect(dbPath) {
  return {
    async tableNames() {
      return ["memories", "_embedding_identity"].filter((name) => existsSync(rowsPath(dbPath, name)));
    },
    async openTable(name) {
      return name === "memories" ? createTable(dbPath) : identityTable(dbPath);
    },
    async createTable(name, rows) {
      saveRows(dbPath, rows, name);
      if (name !== "memories") return identityTable(dbPath);
      saveRows(dbPath, Object.entries(rows[0]).map(([field, value]) => ({
        name: field,
        type: Array.isArray(value) ? { listSize: value.length } : typeof value === "string" ? "Utf8" : "Float64",
      })), "schema");
      return createTable(dbPath);
    },
  };
}
`);
}

function createFixture(sessionText, { realLance = false, agents = { list: [{ id: AGENT_ID }] }, plugin = {} } = {}) {
  // realpathSync: macOS tmpdir is a symlink (/var -> /private/var) and the
  // production code resolves real paths (resolveInside -> realpathSync), so
  // the preload's path comparison must see the resolved path too.
  const root = realpathSync(makeTempDir("plur1bus-auto-capture-checkpoint-"));
  tempDirs.push(root);
  const homeDir = join(root, "home");
  const pluginDir = join(root, "plugin");
  const openClawDir = join(homeDir, ".openclaw");
  const sessionsDir = join(openClawDir, "agents", AGENT_ID, "sessions");
  const sessionPath = join(sessionsDir, SESSION_NAME);
  const statePath = join(openClawDir, ".auto-capture-state", `${AGENT_ID}.json`);
  const rowsPath = join(openClawDir, "memory", "lancedb-namespaced", AGENT_ID, "memories.fixture.json");
  const embedLog = join(root, "embedded.log");
  const liveRotationPreloadPath = join(root, "live-rotation-preload.cjs");

  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  createPluginFixture(pluginDir);
  if (realLance) {
    // The production script falls back to its installed LanceDB module while
    // the fixture's embedder still runs offline.
    rmSync(join(pluginDir, "node_modules", "@lancedb", "lancedb"), { recursive: true });
  }
  writeFileSync(liveRotationPreloadPath, LIVE_ROTATION_PRELOAD, "utf8");
  writeFileSync(join(openClawDir, "openclaw.json"), JSON.stringify({
    agents,
    plugins: {
      entries: {
        "memory-lancedb-namespaced": {
          config: { embedding: { provider: "fixture", dimensions: 3 }, ...plugin },
        },
      },
    },
  }), "utf8");
  writeFileSync(sessionPath, sessionText, "utf8");

  return {
    sessionPath,
    statePath,
    openClawDir,
    embedLog,
    embedCalls: () => (existsSync(embedLog) ? readFileSync(embedLog, "utf8").trim().split("\n") : []),
    dbPath: join(openClawDir, "memory", "lancedb-namespaced", AGENT_ID),
    readState() {
      return existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { files: {} };
    },
    readMemories() {
      if (!existsSync(rowsPath)) return [];
      return JSON.parse(readFileSync(rowsPath, "utf8")).filter((row) => row.id !== "init");
    },
    mutateMemories(mutator) {
      const rows = JSON.parse(readFileSync(rowsPath, "utf8"));
      writeFileSync(rowsPath, JSON.stringify(mutator(rows)), "utf8");
    },
    replaceSession(text) {
      const replacementPath = join(sessionsDir, "replacement.jsonl");
      writeFileSync(replacementPath, text, "utf8");
      renameSync(replacementPath, sessionPath);
    },
    truncateSession(text) {
      writeFileSync(sessionPath, text, { encoding: "utf8", flag: "w" });
    },
    appendSession(text) {
      writeFileSync(sessionPath, text, { encoding: "utf8", flag: "a" });
    },
    stageReplacement(text) {
      const replacementPath = join(root, "live-replacement.jsonl");
      writeFileSync(replacementPath, text, "utf8");
      return replacementPath;
    },
    run(overrides = {}, agent = AGENT_ID) {
      const nodeArgs = overrides.CAPTURE_ROTATE_AFTER_IDENTITY_PATH
        ? ["--require", liveRotationPreloadPath]
        : [];
      return spawnSyncBounded(process.execPath, [...nodeArgs, SCRIPT_PATH, agent], {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: homeDir,
          // os.homedir() reads USERPROFILE instead of HOME on win32.
          USERPROFILE: homeDir,
          PLUR1BUS_PLUGIN_DIR: pluginDir,
          CAPTURE_EMBED_LOG: embedLog,
          ...overrides,
        },
      });
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("auto-capture durable checkpointing", () => {
  it("retains distinct transcript sources for identical messages across checkpointed reads", () => {
    const header = JSON.stringify({type: "session", version: 3, id: "transcript-session-a"}) + "\n";
    const message = id => JSON.stringify({type: "message", id, message: {
      role: "user", content: "The archive export is scheduled for next Wednesday.",
    }}) + "\n";
    const fixture = createFixture(header + message("native-1") + message("native-2"));
    const initial = fixture.run();
    assert.doesNotMatch(initial.stderr, /durability verification mismatch/);
    assert.match(initial.stdout, /stored=2, candidates=2/);
    const first = fixture.readMemories();
    assert.equal(first.length, 2);
    for (const row of first) assert.match(row.sourceMessageId, /^msg-[0-9a-f]{64}$/);
    assert.notEqual(first[0].sourceMessageId, first[1].sourceMessageId);

    fixture.appendSession(message("native-3") + message("native-2"));
    fixture.run();
    const last = fixture.readMemories();
    assert.equal(last.length, 3);
    assert.equal(new Set(last.map(row => row.sourceMessageId)).size, 3);
  });

  it("persists the imported source ID in a native Lance table and reuses it on file rotation", async () => {
    const header = JSON.stringify({type: "session", version: 3, id: "history-id-a"}) + "\n";
    const message = id => JSON.stringify({type: "message", id, message: {
      role: "assistant", content: "The maintenance window has been confirmed for Thursday morning.",
    }}) + "\n";
    const fixture = createFixture(header + message("m1"), { realLance: true });
    const initial = fixture.run();
    assert.match(initial.stdout, /stored=1, candidates=1/, initial.stderr);
    const { connect } = await import("@lancedb/lancedb");
    const readRows = async () => {
      const db = await connect(fixture.dbPath);
      try {
        const table = await db.openTable("memories");
        try { return await table.query().where("id != 'init'").select(["id", "sourceMessageId"]).toArray(); }
        finally { table.close(); }
      } finally { db.close(); }
    };
    const [first] = await readRows();
    assert.match(first.sourceMessageId, /^msg-[0-9a-f]{64}$/);
    fixture.replaceSession(header + message("m1") + message("m2"));
    const second = fixture.run();
    assert.match(second.stdout, /stored=1, candidates=2/, second.stderr);
    const rows = await readRows();
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map(row => row.sourceMessageId)).size, 2);
    assert.ok(rows.some(row => row.id === first.id && row.sourceMessageId === first.sourceMessageId));
  });

  it("N56-A-4 stores into a table the plugin has migrated, at the configured place, for agents.entries", async () => {
    const fixture = createFixture(jsonlMessage("user", "The migrated table takes this memory as well.", "turn-migrated"), {
      realLance: true,
      agents: { entries: { [AGENT_ID]: {} } },
      plugin: { baseDbPath: "stores/lancedb", namespaces: { activeWriteNamespace: "team" } },
    });
    const dbPath = join(fixture.openClawDir, "stores", "lancedb", "team", AGENT_ID);
    const { connect } = await import("@lancedb/lancedb");
    const old = await connect(dbPath);
    (await old.createTable("memories", [{ id: "old", text: "old", vector: [1, 2, 3], importance: 0.5, category: "fact", createdAt: 1 }])).close();
    old.close();
    const plugin = new MemoryDB(dbPath, 3);
    await plugin.init();
    await plugin.shutdown();

    const result = fixture.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /stored=1, candidates=1, errors=0, failed=0/, result.stderr);
    const reader = new MemoryDB(dbPath, 3, null, { readOnly: true });
    await reader.init();
    try {
      const [row] = await reader.table.query().where("id != 'old'").select(["agentId", "sessionKey", "chunkGroupId", "storedBy"]).toArray();
      assert.deepEqual({ ...row }, { agentId: AGENT_ID, sessionKey: "", chunkGroupId: "", storedBy: AGENT_ID });
    } finally {
      await reader.shutdown();
    }
  });

  it("N56-A-4 pays once for the vector of a row that cannot be stored", () => {
    const fixture = createFixture(jsonlMessage("user", "This INSERT-BLOCKED memory is embedded only once.", "turn-once"));
    for (let run = 0; run < 3; run++) {
      const result = fixture.run({ CAPTURE_FAIL_INSERT_TEXT: "INSERT-BLOCKED" });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /stored=0, candidates=1, errors=0, failed=1/);
    }
    assert.equal(fixture.embedCalls().length, 1);
    const pending = join(fixture.openClawDir, ".auto-capture-state", `${AGENT_ID}.pending-vectors`);
    assert.equal(existsSync(pending), true);
    assert.doesNotMatch(readFileSync(pending, "utf8"), /INSERT-BLOCKED/);

    const recovered = fixture.run();
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(fixture.readMemories().length, 1);
    assert.equal(fixture.embedCalls().length, 1);
    assert.equal(existsSync(pending), false);
  });

  it("N56-A-4 waits longer between requests for a text that gets no usable vector", () => {
    const fixture = createFixture(jsonlMessage("user", "This BAD-VECTOR memory is not requested in every run.", "turn-backoff"));
    for (let run = 0; run < 4; run++) {
      const result = fixture.run({ CAPTURE_BAD_VECTOR_TEXT: "BAD-VECTOR" });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /failed=1/);
    }
    assert.equal(fixture.embedCalls().length, 2);
  });

  it("N56-A-4 asks the model for no vector of a deleted text", () => {
    const text = "This memory was deleted by its owner.";
    const fixture = createFixture(jsonlMessage("user", text, "turn-deleted"));
    const storeRoot = join(fixture.openClawDir, "memory", "lancedb-namespaced");
    const tombstone = buildTombstone({
      card: { id: "00000000-0000-4000-8000-0000000000aa", text: `User: ${text}`, scope: "agent-private" },
      agentId: AGENT_ID, actor: "user", sourceOp: "forget",
    });
    appendTombstoneToRegistry(storeRoot, AGENT_ID, { ...tombstone, status: "committed" });
    const result = fixture.run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /capture blocked by tombstone/);
    assert.deepEqual(fixture.embedCalls(), []);
    assert.equal(fixture.readMemories().length, 0);
    // N57-A-4: refused is done, the message does not come back in every run.
    const session = readFileSync(join(fixture.openClawDir, "agents", AGENT_ID, "sessions", SESSION_NAME));
    assert.equal(checkpointOffset(fixture.readState()), session.length);
    assert.doesNotMatch(fixture.run().stderr, /capture blocked by tombstone/);
  });

  it("N57-A-4 waits while the deletion records cannot be read", () => {
    const fixture = createFixture(jsonlMessage("user", "This memory waits for a readable registry.", "turn-registry"));
    const registry = join(fixture.openClawDir, "memory", "_tombstones");
    mkdirSync(registry, { recursive: true });
    writeFileSync(join(registry, `${AGENT_ID}.jsonl`), "{ broken\n");
    const result = fixture.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /deletion records cannot be read/);
    assert.equal(checkpointOffset(fixture.readState()), 0);
  });

  it("N57-A-4 takes an own row that was archived or edited since as captured", () => {
    const text = "The archived decision stays archived for good.";
    const line = JSON.stringify({ type: "session", id: "transcript-session-c" }) + "\n"
      + JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: text } }) + "\n";
    // An edit in place takes the source from the row, which then is found by its ID only.
    const edited = { text: "User: The owner has rewritten this decision.", sourceMessageId: "" };
    for (const change of [{ status: "archived" }, { status: "superseded" }, edited]) {
      const fixture = createFixture(line);
      assert.match(fixture.run().stdout, /stored=1, candidates=1/);
      fixture.mutateMemories(rows => rows.map(row => row.id === "init" ? row : { ...row, ...change }));
      const before = fixture.readMemories();
      if (change === edited) rmSync(fixture.statePath);
      else fixture.replaceSession(line);
      const replay = fixture.run();
      assert.equal(replay.status, 0, replay.stderr);
      assert.match(replay.stdout, /stored=0, candidates=1, errors=0, failed=0/);
      assert.deepEqual(fixture.readMemories(), before);
      assert.equal(checkpointOffset(fixture.readState()), Buffer.byteLength(line));
    }
  });

  it("N57-A-6 finds an agent by the spelling of the config", () => {
    const fixture = createFixture(jsonlMessage("user", "The agent is written in capitals here.", "turn-spelling"), { agents: { entries: { "Agent-A": {} } } });
    assert.match(fixture.run({}, "Agent-A").stdout, /stored=1, candidates=1/);
  });

  it("N57-A-9 names the number of messages it leaves out", () => {
    const lines = Array.from({ length: 53 }, (_, index) => jsonlMessage("user", `Preference number ${index} is worth keeping.`, `turn-${index}`));
    const fixture = createFixture(lines.join(""));
    const result = fixture.run();
    assert.match(result.stdout, /3 older messages skipped/);
    assert.doesNotMatch(result.stdout, /worth keeping/);
    assert.equal(checkpointOffset(fixture.readState()), Buffer.byteLength(lines.join("")));
    assert.doesNotMatch(fixture.run().stdout, /skipped/);
  });

  it("N59-A-10 older messages with links do not push the newest ones out", () => {
    const lines = Array.from({ length: 70 }, (_, index) => jsonlMessage("user",
      `Preference number ${index} is worth keeping${index < 12 ? ` https://example.com/page/${index}` : ""}.`, `turn-${index}`));
    const fixture = createFixture(lines.join(""));
    const result = fixture.run();
    assert.match(result.stdout, /stored=60, candidates=60/);
    assert.match(result.stdout, /10 older messages skipped/);
    const texts = fixture.readMemories().map((row) => row.text).join("\n");
    for (const index of [2, 11, 20, 60, 69]) assert.match(texts, new RegExp(`number ${index} is`), String(index));
  });

  it("N60-A-1 the latest messages count over all session files, whatever their names", () => {
    const at = (line, time) => line.replace("2026-07-19T08:00:00.000Z", time);
    const group = Array.from({ length: 60 }, (_, index) => jsonlMessage("user", `Group statement ${index} was said long before.`, `g-${index}`)).join("");
    const direct = Array.from({ length: 10 }, (_, index) => at(jsonlMessage("user", `Direct statement ${index} is brand new.`, `d-${index}`), "2026-07-19T12:00:00.000Z"));
    // Without a usable time a message stays between its neighbours.
    direct[4] = at(direct[4], "").replace("2026-07-19T12:00:00.000Z", "");
    direct[5] = direct[5].replace("2026-07-19T12:00:00.000Z", "yesterday");
    const fixture = createFixture(group);
    const other = join(fixture.sessionPath, "..", "a-direct.jsonl");
    writeFileSync(other, direct.join(""));
    const result = fixture.run();
    assert.match(result.stdout, /stored=50, candidates=50/, result.stderr);
    assert.match(result.stdout, /20 older messages skipped/);
    const stored = fixture.readMemories().map((row) => row.text);
    assert.deepEqual(stored.filter((text) => text.includes("Direct")).map((text) => Number(text.match(/\d+/)[0])), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.ok(!stored.some((text) => text.includes("Group statement 19 ")) && stored.some((text) => text.includes("Group statement 20 ")));
    assert.deepEqual([SESSION_NAME, "a-direct.jsonl"].map((name) => checkpointOffset(fixture.readState(), name)), [group, direct.join("")].map((text) => Buffer.byteLength(text)));
    assert.match(fixture.run().stdout, /candidates=0/);
  });

  it("N60-A-1 a failed message holds only the checkpoint of its own file", () => {
    const fixture = createFixture(jsonlMessage("user", "The older session is captured as usual.", "o-1"));
    const line = jsonlMessage("user", "This EMBED-BLOCKED memory is the newer one.", "n-1").replace("T08:", "T12:");
    writeFileSync(join(fixture.sessionPath, "..", "a-newer.jsonl"), line);
    assert.equal(fixture.run({ CAPTURE_FAIL_EMBED_TEXT: "EMBED-BLOCKED" }).status, 1);
    assert.equal(checkpointOffset(fixture.readState(), "a-newer.jsonl"), 0);
    assert.ok(checkpointOffset(fixture.readState()) > 0);
    assert.match(fixture.run().stdout, /stored=1, candidates=1/);
    assert.equal(checkpointOffset(fixture.readState(), "a-newer.jsonl"), Buffer.byteLength(line));
  });

  it("N56-A-4 stops on a config it cannot read instead of using the default store", () => {
    const fixture = createFixture(jsonlMessage("user", "Nothing is stored without a readable config.", "turn-config"));
    writeFileSync(join(fixture.openClawDir, "openclaw.json"), "{ broken");
    const result = fixture.run({ PLUR1BUS_AGENTS: AGENT_ID });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Cannot parse/);
    assert.equal(existsSync(fixture.dbPath), false);
  });

  it("holds the checkpoint if a matching source survives file rotation with a damaged vector", () => {
    const header = JSON.stringify({ type: "session", id: "transcript-session-b" }) + "\n";
    const entry = JSON.stringify({ type: "message", id: "m1", message: {
      role: "user", content: "The source audit has a separately verifiable receipt.",
    }}) + "\n";
    const fixture = createFixture(header + entry);
    assert.match(fixture.run().stdout, /stored=1, candidates=1/);
    fixture.mutateMemories(rows => rows.map(row => row.id === "init" ? row : { ...row, vector: [] }));
    fixture.replaceSession(header + entry);
    const replay = fixture.run();
    assert.match(replay.stderr, /durability verification mismatch/);
    assert.ok(checkpointOffset(fixture.readState()) < Buffer.byteLength(header + entry));
  });

  it("reports correct counters and checkpoints a normal successful capture", () => {
    const first = jsonlMessage("user", "My normal positive-control preference is midnight blue.", "turn-1");
    const second = jsonlMessage("assistant", "I will retain that normal positive-control preference.", "turn-2");
    const fixture = createFixture(first + second);

    const result = fixture.run();

    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /\[main\] done — stored=2, candidates=2, errors=0/,
      `stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)} error=${String(result.error || "")}`,
    );
    assert.strictEqual(fixture.readMemories().length, 2);
    const state = fixture.readState();
    assert.strictEqual(checkpointOffset(state), Buffer.byteLength(first + second));
    assert.strictEqual(typeof state.files[SESSION_NAME].fingerprint, "string");
  });

  it("does not acknowledge an item whose embedding is unavailable", () => {
    const line = jsonlMessage("user", "This EMBED-BLOCKED memory must remain retryable.", "turn-embed");
    const fixture = createFixture(line);

    const result = fixture.run({ CAPTURE_FAIL_EMBED_TEXT: "EMBED-BLOCKED" });

    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stdout, /failed=1/);
    assert.strictEqual(fixture.readMemories().length, 0);
    assert.strictEqual(checkpointOffset(fixture.readState()), 0);
  });

  it("persists partial embed progress and resumes without skipping or duplicating", () => {
    const first = jsonlMessage("user", "First durable memory before the embedding fault.", "turn-a");
    const second = jsonlMessage("user", "Second EMBED-BLOCKED memory after the durable prefix.", "turn-b");
    const fixture = createFixture(first + second);

    fixture.run({ CAPTURE_FAIL_EMBED_TEXT: "EMBED-BLOCKED" });

    assert.deepStrictEqual(fixture.readMemories().map((row) => row.text), ["User: First durable memory before the embedding fault."]);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(first));

    const retry = fixture.run();

    assert.match(retry.stdout, /\[main\] done — stored=1, candidates=1, errors=0/);
    assert.deepStrictEqual(fixture.readMemories().map((row) => row.text).sort(), [
      "User: First durable memory before the embedding fault.",
      "User: Second EMBED-BLOCKED memory after the durable prefix.",
    ]);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(first + second));
  });

  it("does not acknowledge an embedding with the wrong dimensions", () => {
    const line = jsonlMessage("user", "This BAD-VECTOR memory must remain retryable.", "turn-bad-vector");
    const fixture = createFixture(line);

    const result = fixture.run({ CAPTURE_BAD_VECTOR_TEXT: "BAD-VECTOR" });

    assert.match(result.stderr, /invalid embedding vector/);
    assert.strictEqual(fixture.readMemories().length, 0);
    assert.strictEqual(checkpointOffset(fixture.readState()), 0);
  });

  it("does not acknowledge a candidate when every duplicate check fails", () => {
    const line = jsonlMessage("user", "Duplicate-check failure must not become an acknowledgement.", "turn-dedup-fail");
    const fixture = createFixture(line);

    const result = fixture.run({ CAPTURE_FAIL_DUPLICATE_QUERY: "1" });

    assert.match(result.stderr, /duplicate query failure|duplicate search failure/);
    assert.strictEqual(fixture.readMemories().length, 0);
    assert.strictEqual(checkpointOffset(fixture.readState()), 0);
  });

  it("does not acknowledge an item whose insert is not durable", () => {
    const line = jsonlMessage("user", "This INSERT-BLOCKED memory must remain retryable.", "turn-insert");
    const fixture = createFixture(line);

    fixture.run({ CAPTURE_FAIL_INSERT_TEXT: "INSERT-BLOCKED" });

    assert.strictEqual(fixture.readMemories().length, 0);
    assert.strictEqual(checkpointOffset(fixture.readState()), 0);
  });

  it("persists partial insert progress and resumes without skipped acknowledgement", () => {
    const first = jsonlMessage("user", "First durable memory before the insert fault.", "turn-c");
    const second = jsonlMessage("user", "Second INSERT-BLOCKED memory after the durable prefix.", "turn-d");
    const fixture = createFixture(first + second);

    fixture.run({ CAPTURE_FAIL_INSERT_TEXT: "INSERT-BLOCKED" });

    assert.deepStrictEqual(fixture.readMemories().map((row) => row.text), ["User: First durable memory before the insert fault."]);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(first));

    fixture.run();

    assert.strictEqual(fixture.readMemories().length, 2);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(first + second));
  });

  it("retries a store-before-checkpoint crash with the same durable row identity", () => {
    const line = jsonlMessage("user", "Crash-boundary memory must be inserted exactly once.", "turn-crash");
    const fixture = createFixture(line);

    const crashed = fixture.run({
      CAPTURE_CRASH_AFTER_ADD: "1",
      CAPTURE_DISABLE_SEMANTIC_DEDUP: "1",
    });

    assert.strictEqual(crashed.status, 86);
    assert.strictEqual(fixture.readMemories().length, 1);
    assert.strictEqual(checkpointOffset(fixture.readState()), 0);

    const retry = fixture.run({ CAPTURE_DISABLE_SEMANTIC_DEDUP: "1" });

    assert.match(retry.stdout, /\[main\] done — stored=0, candidates=1, errors=0/);
    assert.doesNotMatch(retry.stderr, /empty embedding batch/);
    assert.strictEqual(fixture.readMemories().length, 1);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(line));
  });

  it("detects a smaller replacement file and captures it from byte zero", () => {
    const original = jsonlMessage("user", "Original rotation memory with deliberately extended content for a larger checkpoint.", "turn-old");
    const replacement = jsonlMessage("user", "New rotation memory.", "turn-new");
    const fixture = createFixture(original);
    fixture.run();
    const originalFingerprint = fixture.readState().files[SESSION_NAME].fingerprint;

    fixture.replaceSession(replacement);
    fixture.run();

    assert.deepStrictEqual(fixture.readMemories().map((row) => row.text).sort(), [
      "User: New rotation memory.",
      "User: Original rotation memory with deliberately extended content for a larger checkpoint.",
    ]);
    const state = fixture.readState();
    assert.strictEqual(checkpointOffset(state), Buffer.byteLength(replacement));
    assert.notStrictEqual(state.files[SESSION_NAME].fingerprint, originalFingerprint);
  });

  // engine-windows:live-rotation-open-file — hypothesis (Windows run tc3: exit 0, no row stored): the preload
  // renames the replacement over the session file from inside fstatSync(), while the capture script still holds
  // that file open. On Windows MoveFileEx cannot replace a file that has an open handle (EPERM/EACCES), so the
  // rename throws into readSessionFileRunInput(), which logs "session open failed" and skips the file. A writer
  // cannot rotate an open session file there, so the race this test stages does not exist on win32. Settle with
  // the child's stderr from a Windows run.
  it("binds live-rotation bytes to their opened file identity", { skip: process.platform === "win32" && "engine-windows:live-rotation-open-file (an open file cannot be renamed over on win32)" }, () => {
    const original = jsonlMessage("user", "Opened predecessor memory must retain its own source identity.", "turn-live-old");
    const replacement = jsonlMessage("user", "Live replacement memory must be captured exactly once.", "turn-live-new");
    const fixture = createFixture(original);
    const replacementPath = fixture.stageReplacement(replacement);

    const rotated = fixture.run({
      CAPTURE_DISABLE_SEMANTIC_DEDUP: "1",
      CAPTURE_ROTATE_AFTER_IDENTITY_PATH: fixture.sessionPath,
      CAPTURE_ROTATION_REPLACEMENT_PATH: replacementPath,
    });

    assert.strictEqual(rotated.status, 0, rotated.stderr);
    const firstRunRows = fixture.readMemories();
    assert.deepStrictEqual(firstRunRows.map((row) => row.text), [
      "User: Opened predecessor memory must retain its own source identity.",
    ]);
    assert.strictEqual(checkpointOffset(fixture.readState()), 0);

    const retry = fixture.run({ CAPTURE_DISABLE_SEMANTIC_DEDUP: "1" });

    assert.strictEqual(retry.status, 0, retry.stderr);
    assert.match(retry.stdout, /\[main\] done — stored=1, candidates=1, errors=0/);
    assert.deepStrictEqual(fixture.readMemories().map((row) => row.text).sort(), [
      "User: Live replacement memory must be captured exactly once.",
      "User: Opened predecessor memory must retain its own source identity.",
    ]);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(replacement));
  });

  it("does not acknowledge a crash-recovered row whose vector is not durable", () => {
    const line = jsonlMessage("user", "A crash-recovered row requires its durable vector.", "turn-vector");
    const fixture = createFixture(line);
    const crashed = fixture.run({ CAPTURE_CRASH_AFTER_ADD: "1" });
    assert.strictEqual(crashed.status, 86);

    fixture.mutateMemories((rows) => rows.map((row) => row.id === "init" ? row : { ...row, vector: [] }));
    const retry = fixture.run({ CAPTURE_DISABLE_SEMANTIC_DEDUP: "1" });

    assert.match(retry.stderr, /capture durability verification mismatch/);
    assert.strictEqual(checkpointOffset(fixture.readState()), 0);
    assert.strictEqual(fixture.readMemories().length, 1);
  });

  it("waits for insert readback before acknowledging and reuses the durable row on retry", () => {
    const line = jsonlMessage("user", "This READBACK-HIDDEN row must be verified before acknowledgement.", "turn-readback");
    const fixture = createFixture(line);

    const hidden = fixture.run({ CAPTURE_HIDE_READBACK_TEXT: "READBACK-HIDDEN" });

    assert.match(hidden.stderr, /was not readable after insert/);
    assert.strictEqual(fixture.readMemories().length, 1);
    assert.strictEqual(checkpointOffset(fixture.readState()), 0);

    const retry = fixture.run({ CAPTURE_DISABLE_SEMANTIC_DEDUP: "1" });

    assert.match(retry.stdout, /\[main\] done — stored=0, candidates=1, errors=0/);
    assert.strictEqual(fixture.readMemories().length, 1);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(line));
  });

  it("detects in-place truncation and captures the rewritten file from byte zero", () => {
    const original = jsonlMessage("assistant", "Original truncation memory with deliberately extended content for a larger checkpoint.", "turn-truncate-old");
    const rewritten = jsonlMessage("assistant", "Rewritten memory.", "turn-truncate-new");
    const fixture = createFixture(original);
    fixture.run();

    fixture.truncateSession(rewritten);
    fixture.run();

    assert.deepStrictEqual(fixture.readMemories().map((row) => row.text).sort(), [
      "Assistant: Original truncation memory with deliberately extended content for a larger checkpoint.",
      "Assistant: Rewritten memory.",
    ]);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(rewritten));
  });

  it("does not duplicate an already acknowledged file on an unchanged restart", () => {
    const line = jsonlMessage("user", "An unchanged acknowledged session must remain exactly-once.", "turn-stable");
    const fixture = createFixture(line);

    fixture.run();
    const restart = fixture.run({ CAPTURE_DISABLE_SEMANTIC_DEDUP: "1" });

    assert.match(restart.stdout, /\[main\] done — stored=0, candidates=0, errors=0/);
    assert.strictEqual(fixture.readMemories().length, 1);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(line));
  });

  it("keeps the same file identity while capturing a normal append", () => {
    const first = jsonlMessage("user", "First message in a normally growing session.", "turn-append-a");
    const second = jsonlMessage("assistant", "Second message appended to the same session.", "turn-append-b");
    const fixture = createFixture(first);
    fixture.run();
    const firstState = fixture.readState().files[SESSION_NAME];

    fixture.appendSession(second);
    const appended = fixture.run();

    assert.doesNotMatch(appended.stderr, /rotation detected|truncation detected|fingerprint changed/);
    assert.match(appended.stdout, /\[main\] done — stored=1, candidates=1, errors=0/);
    const secondState = fixture.readState().files[SESSION_NAME];
    assert.strictEqual(secondState.identity, firstState.identity);
    assert.notStrictEqual(secondState.fingerprint, firstState.fingerprint);
    assert.strictEqual(checkpointOffset(fixture.readState()), Buffer.byteLength(first + second));
    assert.strictEqual(fixture.readMemories().length, 2);
  });

  it("N58-A-7 a later run still knows that the session belongs to a group", () => {
    const meta = '```json\n{"is_group_chat": true, "group_subject": "Garden club"}\n```';
    const fixture = createFixture(jsonlMessage("", meta, "meta") + jsonlMessage("user", "We meet at the greenhouse on Friday afternoon.", "turn-1"));
    assert.equal(fixture.run().status, 0);
    fixture.appendSession(jsonlMessage("assistant", "The greenhouse key hangs behind the blue door.", "turn-2"));
    assert.equal(fixture.run().status, 0);
    fixture.appendSession(jsonlMessage("user", "Then somebody should bring the watering cans.", "turn-3"));
    const last = fixture.run();
    assert.equal(last.status, 0, last.stderr);
    const rows = fixture.readMemories();
    assert.deepEqual(rows.map((row) => row.origin), ["group", "group", "group"]);
    assert.match(rows[2].text, /^\[Gruppe: Garden club\] User: /);

    // Another session under the same name starts without that knowledge.
    fixture.replaceSession(jsonlMessage("user", "The dentist moved the appointment to Tuesday morning.", "turn-4"));
    assert.equal(fixture.run().status, 0);
    assert.equal(fixture.readMemories().at(-1).origin, "dm");
  });

  it("N58-A-8 a damaged byte does not move the checkpoint into the next line", () => {
    const damaged = Buffer.from(jsonlMessage("user", "The torn line ends in the middle of \u00e4", "turn-torn"));
    const at = damaged.indexOf(0xc3);
    const fixture = createFixture(Buffer.concat([damaged.subarray(0, at + 1), damaged.subarray(at + 2)]));
    fixture.run();
    assert.equal(checkpointOffset(fixture.readState()), damaged.length - 1);
    fixture.appendSession(jsonlMessage("user", "The message after the torn line is remembered.", "turn-next"));
    const result = fixture.run();
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /unparsable|truncation/);
    assert.match(fixture.readMemories().at(-1).text, /after the torn line/);
  });
});
