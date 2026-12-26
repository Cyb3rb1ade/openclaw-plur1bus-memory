import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { resolveCommandVaultPath } from "../lib/obsidian-control-room.js";
import { resolveContextVaultPath } from "../lib/obsidian/safe-paths.js";
import { makeTempDir } from "./helpers/temp-dir.js";

/**
 * The registered command path decided vaultConfirmed *before* calling the
 * handler, from `cfg.vaultPath || cfg.vault || commandCtx.workspaceDir`. A
 * Telegram command carries no workspaceDir, so with the usual configuration
 * (no explicit vaultPath, one workspace per agent) that was "" -- and an empty
 * path means the receipt is never even looked up. The handler itself resolves
 * the vault through the configured workspaces; the caller must use the same
 * selector, or confirm writes a receipt that apply can never find.
 */
describe("command vault path resolution", () => {
  const bridge = {
    enabled: true,
    mode: "apply",
    workspaces: [{ workspace_id: "lab-alpha", agent_id: "lab-alpha", path: "/workspace/lab-alpha" }],
  };
  const telegramCtx = { agentId: "lab-alpha", channel: "telegram", accountId: "default" };

  it("resolves the agent's configured workspace when the command carries no workspaceDir", () => {
    assert.equal(resolveCommandVaultPath(bridge, { commandCtx: telegramCtx }), "/workspace/lab-alpha");
  });

  it("prefers an explicit vaultPath over the workspace list", () => {
    assert.equal(
      resolveCommandVaultPath({ ...bridge, vaultPath: "/vaults/explicit" }, { commandCtx: telegramCtx }),
      "/vaults/explicit",
    );
  });

  it("falls back to the only configured workspace for an unlabelled command", () => {
    assert.equal(resolveCommandVaultPath(bridge, { commandCtx: { channel: "telegram" } }), "/workspace/lab-alpha");
  });

  it("returns an empty string, not a guess, when nothing resolves", () => {
    assert.equal(resolveCommandVaultPath({ enabled: true, workspaces: [] }, { commandCtx: { channel: "telegram" } }), "");
    assert.equal(resolveCommandVaultPath({
      enabled: true,
      workspaces: [
        { workspace_id: "a", agent_id: "a", path: "/w/a" },
        { workspace_id: "b", agent_id: "b", path: "/w/b" },
      ],
    }, { commandCtx: { channel: "telegram" } }), "");
  });

  it("N17-3-1 expands ~/ in vaultPath and workspace paths", () => {
    const home = homedir();
    assert.equal(
      resolveCommandVaultPath({ ...bridge, vaultPath: "~/Obsidian/Vault" }, { commandCtx: telegramCtx }),
      join(home, "Obsidian/Vault"),
    );
    assert.equal(
      resolveCommandVaultPath({
        enabled: true,
        workspaces: [{ workspace_id: "lab-alpha", agent_id: "lab-alpha", path: "~/ws/alpha" }],
      }, { commandCtx: telegramCtx }),
      join(home, "ws/alpha"),
    );
  });

  it("N20-3-2 matches canonical workspace:v1:<id> principals and symlinked workspace paths", (t) => {
    const cfg = {
      enabled: true,
      workspaces: [
        { workspace_id: "notes-a", path: "/vaults/a" },
        { workspace_id: "notes-b", path: "/vaults/b" },
      ],
    };
    const opts = {
      agentId: "main",
      workspaceKey: "workspace:v1:notes-a",
      workspaceDir: "/ws/main",
      commandCtx: { agentId: "main", channel: "telegram" },
    };
    assert.equal(resolveCommandVaultPath(cfg, opts), "/vaults/a");
    assert.equal(resolveContextVaultPath(cfg, opts), "/vaults/a");

    if (process.platform === "win32") {
      t.skip("symlink creation requires elevated privileges on win32");
      return;
    }
    const dir = makeTempDir("n20-3-2-link-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const realWs = join(dir, "real-ws");
    const linkWs = join(dir, "link-ws");
    mkdirSync(realWs, { recursive: true });
    symlinkSync(realWs, linkWs);
    const linkCfg = {
      enabled: true,
      workspaces: [
        { id: "projekt-a", path: linkWs },
        { id: "projekt-b", path: join(dir, "other") },
      ],
    };
    const pathOpts = {
      agentId: "main",
      workspaceKey: "workspace:v1:unrelated",
      workspaceDir: realpathSync(realWs),
      commandCtx: { agentId: "main" },
    };
    assert.equal(resolveCommandVaultPath(linkCfg, pathOpts), linkWs);
    assert.equal(resolveContextVaultPath(linkCfg, pathOpts), linkWs);
  });
});

describe("N28-3-1/3: path and identity precedence", () => {
  const cfg = { workspaces: [
    { agent_id: "main", workspace_id: "a", path: "/a" },
    { agent_id: "main", workspace_id: "b", path: "/b" },
    { agent_id: "other", workspace_id: "a", path: "/other" },
  ] };
  for (const select of [resolveCommandVaultPath, resolveContextVaultPath]) {
    it(select.name, () => {
      assert.equal(select(cfg, { agentId: "main", workspaceKey: "workspace:v1:b" }), "/b");
      assert.equal(select(cfg, { agentId: "main", workspaceKey: "a", workspaceDir: "/b" }), "/b");
      assert.equal(select(cfg, { agentId: "other", workspaceKey: "a" }), "/other");
      assert.ok(!select(cfg, { agentId: "main" }));
      assert.ok(!select({ workspaces: [cfg.workspaces[0]] }, { agentId: "other", workspaceKey: "a" }));
      assert.ok(!select({ vaultPath: " ", workspaces: [{ path: " " }] }, { workspaceDir: "  " }));
      assert.equal(select({ vaultPath: "  /explicit  " }), "/explicit");
    });
  }
});

it("N29-3-3: distinguish a host directory identity from another named workspace", () => {
  const cfg = { workspaces: [{ agent_id: "main", workspace_id: "notes", path: "/srv/notes" }] };
  const ctx = { agentId: "main", workspaceDir: "/srv/run" };
  const named = { workspaces: [...cfg.workspaces, { agent_id: "eva", workspace_id: "other", path: "/srv/eva" }] };
  for (const select of [resolveCommandVaultPath, resolveContextVaultPath]) {
    assert.equal(select(cfg, { ...ctx, workspaceKey: "workspace-dir:v1:/srv/run" }), "/srv/notes");
    // The id neo.workspaces gives the host folder names no vault, unless an entry carries it.
    assert.equal(select(cfg, { ...ctx, workspaceKey: "workspace:v1:other" }), "/srv/notes");
    assert.ok(!select(named, { ...ctx, workspaceKey: "workspace:v1:other" }));
    assert.ok(!select(cfg, { ...ctx, workspaceKey: "workspace-dir:v1:/other" }));
  }
});

it("N30-3-4: init and cron keep the host identity for a separate, uniquely selected vault", async () => {
  const { selectCommandWorkspaces } = await import("../lib/obsidian-control-room.js");
  const workspaceDir = makeTempDir("host-");
  const path = makeTempDir("notes-");
  const cfg = { workspaces: [{ agent_id: "main", workspace_id: "notes", path }] };
  const workspaceIdentity = "workspace-dir:v1:" + workspaceDir;
  const select = identity => selectCommandWorkspaces(cfg, { selectors: { workspaceIdentity: identity, agentId: "main" } }, { workspaceDir });
  assert.deepEqual(select(workspaceIdentity), [{ workspaceId: workspaceIdentity, agentId: "main", label: "notes", path }]);
  assert.deepEqual(selectCommandWorkspaces(cfg, { command: "init", selectors: { workspaceIdentity: "workspace:v1:other", agentId: "main" } }, { workspaceDir }),
    [{ workspaceId: "workspace:v1:other", agentId: "main", label: "notes", path }]);
  cfg.workspaces.push({ agent_id: "main", workspace_id: "other", path: makeTempDir("other-") });
  assert.deepEqual(select(workspaceIdentity), [], "two vaults, none chosen");
});
