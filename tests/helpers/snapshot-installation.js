/** An OpenClaw installation in its own home, and both snapshot tools as one interface. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as lancedb from "@lancedb/lancedb";
import { makeTempDir } from "./temp-dir.js";
import { spawnSyncBounded } from "./run-sync.js";
import { appendTombstoneToRegistry, buildTombstone } from "../../lib/tombstone.js";

export const script = (name) => fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));
export const FINGERPRINT = "embedding:v1:sha256:" + "a".repeat(64);
export const reembedding = (generation) => ({ activeGeneration: generation, fingerprintId: FINGERPRINT, dimensions: 2 });
export const POSIX_ONLY = process.platform === "win32" && "runs POSIX shell scripts";
export const LINKS = process.platform === "win32" && "creating a symlink needs extra rights on win32";
export const IDS = { own: "aaaaaaaa-1111-4111-8111-111111111111", family: "bbbbbbbb-1111-4111-8111-111111111111", shared: "cccccccc-1111-4111-8111-111111111111" };

export function put(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Relative paths with slashes, and contents of all files below a folder. */
export function content(dir) {
  if (!existsSync(dir)) return null;
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((path) => [relative(dir, path).split(sep).join("/"), readFileSync(path, "utf8")]));
}

export function writeGeneration(store, generation) {
  put(join(store, "generations", generation, "generation.json"),
    JSON.stringify({ schemaVersion: 1, generation, fingerprintId: FINGERPRINT, dimensions: 2, tables: {} }));
}

/** An installation in its own home. `write` replaces the plugin config. */
export function installation(config) {
  const home = realpathSync(makeTempDir("snapshot-places-"));
  const state = join(home, ".openclaw");
  mkdirSync(state);
  const write = (next) => writeFileSync(join(state, "openclaw.json"),
    JSON.stringify({ plugins: { entries: { "memory-lancedb-namespaced": { config: next } } } }));
  write(config(home));
  const { OPENCLAW_HOME: _h, OPENCLAW_STATE_DIR: _s, OPENCLAW_CONFIG_PATH: _c, OPENCLAW_PROFILE: _p, ...inherited } = process.env;
  const env = { ...inherited, HOME: home, USERPROFILE: home, OPENCLAW_HOME: state };
  return { home, state, env, write };
}

/** An agent table with a card to forget and one to keep. */
export async function writeTable(dir, name) {
  mkdirSync(dir, { recursive: true });
  const db = await lancedb.connect(dir);
  const table = await db.createTable("memories", [
    { id: IDS[name], text: `forgotten ${name}`, scope: "agent-private", status: "active", sourceAgentId: "main", vector: [1, 0] },
    { id: IDS[name].replaceAll("1111", "2222"), text: `kept ${name}`, scope: "agent-private", status: "active", sourceAgentId: "main", vector: [0, 1] },
  ]);
  table.close();
  db.close();
}

export async function readTable(dir) {
  const db = await lancedb.connect(dir);
  const table = await db.openTable("memories");
  const rows = await table.query().toArray();
  table.close();
  db.close();
  return Object.fromEntries(rows.map((row) => [row.text.split(" ")[0], row.status]));
}

export const forget = (store, name) => appendTombstoneToRegistry(store, "main", {
  ...buildTombstone({ card: { id: IDS[name], text: `forgotten ${name}`, scope: "agent-private" }, agentId: "main", actor: "user", actorType: "human", sourceOp: "forget" }),
  status: "committed",
});

/** The same steps for either tool: `create()` gives a handle, `restore(handle)` the process result. */
export const TOOLS = {
  shell: ({ state, env }) => {
    const run = (name, ...args) => spawnSyncBounded("bash", [script(name), ...args], { encoding: "utf8", env });
    const names = () => (existsSync(join(state, ".snapshots")) ? readdirSync(join(state, ".snapshots")) : []);
    return {
      create() {
        const before = new Set(names());
        const result = run("backup-snapshot.sh");
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return { id: join(state, ".snapshots", names().find((name) => !before.has(name))), output: result.stdout + result.stderr };
      },
      tryCreate: () => run("backup-snapshot.sh"),
      restore: ({ id }) => run("restore-snapshot.sh", "--confirm", id),
      dirOf: ({ id }) => id,
    };
  },
  node: ({ state, env }, base) => {
    const run = (command, ...args) => spawnSyncBounded(process.execPath,
      [script("snapshot-store.mjs"), command, "--state-dir", state, "--base-db-path", base(), "--json", ...args], { encoding: "utf8", env });
    return {
      create() {
        const result = run("create");
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return { id: JSON.parse(result.stdout).result.id, output: result.stdout + result.stderr };
      },
      tryCreate: () => run("create"),
      restore: ({ id }) => run("restore", "--id", id),
      dirOf: ({ id }) => join(state, "memory", ".snapshots", id),
    };
  },
};
