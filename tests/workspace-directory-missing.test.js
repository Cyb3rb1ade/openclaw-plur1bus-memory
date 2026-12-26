import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createEngine } from "../engine/create-engine.js";
import { checkAccess } from "../lib/acl-middleware.js";
import { createStubHost } from "../lib/host-services.js";
import {
  buildMemoryWorkspaceAliases,
  normalizeAndFreezeWorkspaceAliases,
  resolveMemoryRequestContext,
} from "../lib/memory-request-context.js";
import { buildNeoWorkspaceAliases } from "../lib/neo-arch.js";
import { mutationAllowed } from "../lib/obsidian-mutation-policy.js";
import { serviceVaultPolicy } from "../lib/obsidian-vault-authority.js";
import { makeTempDir } from "./helpers/temp-dir.js";

/** Two agents, each with its own configured directory. The second one can go away like an unmounted drive. */
function setup(t) {
  const root = realpathSync(makeTempDir("ws-missing-"));
  const dirs = { anna: join(root, "a"), bernd: join(root, "b") };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  const cfg = { obsidianBridge: { enabled: true, workspaces: Object.entries(dirs)
    .map(([id, path]) => ({ workspaceId: `${id}-ws`, agentId: id, path })) } };
  const build = () => buildMemoryWorkspaceAliases(cfg, buildNeoWorkspaceAliases({ obsidianBridge: cfg.obsidianBridge, neo: {} }));
  const request = (aliases, agentId, workspaceDir = dirs[agentId]) => resolveMemoryRequestContext({ agentId, workspaceDir,
    channel: "telegram", accountId: "default", userId: "1", chatId: "1" }, { workspaceAliases: aliases });
  const unmount = () => renameSync(dirs.bernd, `${dirs.bernd}.away`);
  const mount = () => renameSync(`${dirs.bernd}.away`, dirs.bernd);
  return { root, dirs, cfg, build, request, unmount, mount };
}

const shared = (workspace) => ({ scope: "workspace", workspaceId: workspace, workspaceKey: workspace, agentId: "", storedBy: "" });

describe("N60-F-2 a configured workspace directory is missing", () => {
  for (const builtWhileMissing of [false, true]) {
    it(`only its own agent is refused, and it applies again once it is back (started while missing: ${builtWhileMissing})`, (t) => {
      const ws = setup(t);
      if (builtWhileMissing) ws.unmount();
      const aliases = ws.build();
      if (!builtWhileMissing) ws.unmount();

      const anna = ws.request(aliases, "anna");
      assert.equal(anna.workspaceIdentity, "workspace:v1:anna-ws");
      assert.equal(checkAccess(anna, shared("anna-ws")).allowed, true);
      // The missing directory must not open the other workspace, by name or by directory.
      assert.equal(checkAccess(anna, shared("bernd-ws")).allowed, false);
      assert.equal(checkAccess(anna, shared(`workspace-dir:v1:${ws.dirs.bernd}`)).allowed, false);
      assert.throws(() => ws.request(aliases, "bernd"));

      ws.mount();
      const bernd = ws.request(aliases, "bernd");
      assert.equal(bernd.workspaceIdentity, "workspace:v1:bernd-ws");
      assert.equal(checkAccess(bernd, shared("bernd-ws")).allowed, true);
      assert.equal(checkAccess(bernd, shared("anna-ws")).allowed, false);
    });
  }

  it("N62-F-4 an agent with two entries keeps the missing one to itself", (t) => {
    const ws = setup(t);
    ws.cfg.obsidianBridge.workspaces[1].agentId = "anna";
    const other = join(ws.root, "c");
    mkdirSync(other);
    ws.unmount();
    const aliases = ws.build();
    assert.equal(ws.request(aliases, "carla", other).agentId, "carla");
    assert.equal(ws.request(aliases, "anna").workspaceIdentity, "workspace:v1:anna-ws");
  });

  it("gives the own agent no second identity while its directory is only reachable by another spelling", (t) => {
    const ws = setup(t);
    const link = join(ws.root, "link");
    symlinkSync(ws.dirs.bernd, link, "junction");
    ws.cfg.obsidianBridge.workspaces[1].path = join(ws.root, "gone", "b");
    const aliases = ws.build();
    assert.throws(() => ws.request(aliases, "bernd", link), /configured workspace directory is unavailable/);
    assert.equal(ws.request(aliases, "anna").workspaceIdentity, "workspace:v1:anna-ws");
  });

  it("N61-F-4 while the missing entry names no agent, only agents of another present entry keep their memory", (t) => {
    const ws = setup(t);
    delete ws.cfg.obsidianBridge.workspaces[1].agentId;
    const elsewhere = join(ws.root, "c");
    mkdirSync(elsewhere);
    const refused = (error) => error.code === "workspace_unavailable" && !error.message.includes(ws.root);
    // The entry points to a link that is gone, the agent still works in the real directory:
    // no second identity for its rows.
    ws.cfg.obsidianBridge.workspaces[1].path = join(ws.root, "gone");
    const gone = ws.build();
    assert.throws(() => ws.request(gone, "bernd"), refused);
    // Nobody can tell whether an agent without an entry belongs to the missing one.
    assert.throws(() => ws.request(gone, "carla", elsewhere), refused);
    assert.equal(ws.request(gone, "anna").workspaceIdentity, "workspace:v1:anna-ws");
    assert.equal(ws.request(gone, "anna", elsewhere).workspaceIdentity, `workspace-dir:v1:${elsewhere}`);
    // Back again, nothing is refused, and a named entry only concerns its agent.
    mkdirSync(join(ws.root, "gone"));
    assert.equal(ws.request(gone, "carla", elsewhere).workspaceIdentity, `workspace-dir:v1:${elsewhere}`);
    ws.cfg.obsidianBridge.workspaces[1] = { workspaceId: "bernd-ws", agentId: "bernd", path: join(ws.root, "nowhere") };
    assert.equal(ws.request(ws.build(), "carla", elsewhere).workspaceIdentity, `workspace-dir:v1:${elsewhere}`);
  });

  it("still rejects a conflicting configuration and, where asked for, every missing directory", (t) => {
    const ws = setup(t);
    ws.unmount();
    const paths = [{ path: ws.dirs.bernd, workspaceKey: "one" }, { path: ws.dirs.bernd, workspaceKey: "two" }];
    assert.throws(() => normalizeAndFreezeWorkspaceAliases({ paths, aliases: [] }), /conflicting workspace path declaration/);
    assert.throws(() => normalizeAndFreezeWorkspaceAliases({ paths: paths.slice(0, 1), aliases: [] }, { requirePaths: true }), { code: "ENOENT" });
    assert.throws(() => normalizeAndFreezeWorkspaceAliases({ paths: [{ path: "a\u0000b", workspaceKey: "one" }], aliases: [] }));
  });

  it("N61-F-4 the start warning names an entry without agentId and recommends it", (t) => {
    const ws = setup(t);
    delete ws.cfg.obsidianBridge.workspaces[1].agentId;
    ws.unmount();
    const warnings = [];
    const host = createStubHost({ stateDir: join(ws.root, "state"), workspaceDir: async (agentId) => ws.dirs[agentId],
      logger: { debug() {}, info() {}, error() {}, warn: (line) => warnings.push(String(line)) } });
    const engine = createEngine(host, {
      ...ws.cfg, baseDbPath: join(ws.root, "mem", "store"),
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      neo: { enabled: false }, gc: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    });
    t.after(() => engine.close?.());
    const line = warnings.find((entry) => entry.includes("Set agentId"));
    assert.match(line, /1 unavailable workspace entries name no agent of their own \(workspace:v1:bernd-ws\)/);
    assert.ok(!warnings.join().includes(ws.root));
  });

  it("the engine starts and names the workspace without its path", async (t) => {
    const ws = setup(t);
    ws.unmount();
    const warnings = [];
    const host = createStubHost({ stateDir: join(ws.root, "state"), workspaceDir: async (agentId) => ws.dirs[agentId],
      logger: { debug() {}, info() {}, error() {}, warn: (line) => warnings.push(String(line)) } });
    const engine = createEngine(host, {
      ...ws.cfg, baseDbPath: join(ws.root, "mem", "store"),
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      neo: { enabled: false }, gc: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
    });
    t.after(() => engine.close?.());
    const line = warnings.find((entry) => entry.includes("directories unavailable"));
    assert.match(line, /1 configured workspace directories unavailable \(workspace:v1:bernd-ws\)/);
    assert.ok(!line.includes(ws.root));
    assert.ok(!warnings.some((entry) => entry.includes("Set agentId")));
    // Nothing may be written into the empty mount point in the meantime.
    const policy = serviceVaultPolicy({ agentId: "bernd", workspaceId: "bernd-ws", path: ws.dirs.bernd },
      { baseDbPath: join(ws.root, "mem", "store"), bridge: { mode: "apply", dryRun: false, allowWrite: true } });
    assert.equal(mutationAllowed(policy, "vault_write"), false);
    assert.equal(existsSync(ws.dirs.bernd), false);
  });
});
