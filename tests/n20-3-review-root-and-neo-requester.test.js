import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";

import {
  applyApprovedReviewBundle,
  generateConflictReport,
  handleObsidianBridgeCommand,
  prepareReviewBundle,
  readMarkdownFilesAsync,
  runMaintenanceLight,
  runMorningReview,
  runVaultDoctor,
  selectCommandWorkspaces,
  updateReviewBundleItems,
  writeManagedBlockFile,
} from "../lib/obsidian-control-room.js";
import { canonicalVaultTarget } from "../lib/obsidian/safe-paths.js";
import { backfillMemoryNoteScope, writeMemoryNotes, writeMemoryNotesAsync } from "../lib/obsidian/memory-note-writer.js";
import { generateTaskSuggestions, withTaskFile } from "../lib/obsidian/tasks-generator.js";
import { runMaintenanceDeep } from "../lib/obsidian/maintenance-deep.js";
import { buildWorkspaceReviewCronJobs } from "../adapter/openclaw/obsidian-review-cron-commands.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { recordOwnedVaultConfirmation } from "../lib/obsidian-vault-authority.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { createNeoStore } from "../lib/neo-arch.js";
import plugin from "../index.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function policy(baseDbPath, { agentId = "main", workspaceIdentity = "workspace:v1:notes-a" } = {}) {
  return parseObsidianCommandPlan(["morning-review"], {
    mode: "apply",
    allowWrite: true,
    memoryCtx: { agentId, workspaceIdentity },
    baseDbPath,
    vaultConfirmed: true,
  }).mutationPolicy;
}

describe("N20-3 bundle lifecycle, reviewRoot file guard, canonical workspace matching, and Neo requester", () => {
  it("N20-3-1 fails closed without ENOTDIR or host path leak when reviewRoot or a subdirectory is a regular file", async (t) => {
    const root = makeTempDir("n20-3-1-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const vaultPath = join(root, "vault-secret-host-dir");
    const baseDbPath = join(root, "db");
    mkdirSync(vaultPath, { recursive: true });
    mkdirSync(baseDbPath, { recursive: true });
    // Regular file at <vault>/plur1bus
    writeFileSync(join(vaultPath, "plur1bus"), "not a directory", "utf8");

    const cfg = { enabled: true, mode: "apply", vaultPath, reviewRoot: "plur1bus" };
    const mp = policy(baseDbPath);

    const light = runMaintenanceLight(cfg, { createLayout: true, mutationPolicy: mp });
    assert.equal(light.ok, false);
    assert.ok(light.findings.some((f) => f.code === "create_review_root_failed"));
    assert.ok(light.findings.some((f) => f.code === "review_root_not_directory"));
    assert.ok(!JSON.stringify(light.findings).includes(vaultPath), "must not leak absolute host path");

    const doctor = runVaultDoctor(cfg, { mutationPolicy: mp });
    assert.equal(doctor.ok, false);
    assert.ok(!JSON.stringify(doctor.criticalFindings).includes(vaultPath));

    const conflict = generateConflictReport(cfg, { mutationPolicy: mp });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflict?.type, "layout_path_conflict");

    const morning = await runMorningReview(cfg, {
      agentId: "main",
      workspaceKey: "workspace:v1:notes-a",
      mutationPolicy: mp,
    });
    assert.equal(morning.ok, false);
    assert.equal(morning.error, "maintenance_failed");
    assert.ok(!JSON.stringify(morning).includes(vaultPath));

    // Subdirectory collision: <vault2>/plur1bus/dashboards is a regular file
    const vault2 = join(root, "vault2-secret-host-dir");
    mkdirSync(join(vault2, "plur1bus"), { recursive: true });
    writeFileSync(join(vault2, "plur1bus", "dashboards"), "file blocking subdir", "utf8");
    const cfg2 = { enabled: true, mode: "apply", vaultPath: vault2, reviewRoot: "plur1bus" };
    const conflict2 = generateConflictReport(cfg2, { mutationPolicy: mp });
    assert.equal(conflict2.ok, false);
    assert.equal(conflict2.conflict?.type, "layout_path_conflict");
  });

  it("N20-3-2 treats canonical workspace:v1:<id> as owned in weekly and morning reviews even without explicit context.workspaceDir", async (t) => {
    const root = makeTempDir("n20-3-2-weekly-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const wsMain = join(root, "ws-main");
    const wsOther = join(root, "ws-other");
    const baseDbPath = join(root, "db");
    mkdirSync(join(wsMain, "projekt-a"), { recursive: true });
    mkdirSync(wsOther, { recursive: true });
    mkdirSync(baseDbPath, { recursive: true });
    writeFileSync(join(wsMain, "projekt-a", "plan.md"), "# Projekt A\n\n- [ ] Freigabe vorbereiten\n", "utf8");

    const memoryCtx = {
      agentId: "main",
      workspaceIdentity: "workspace:v1:projekt-a",
      workspaceDir: wsMain,
      userId: "42",
      userPrincipal: "user:v1:owner",
      chatKind: "private",
    };
    recordOwnedVaultConfirmation({
      baseDbPath,
      memoryCtx,
      vaultPath: wsMain,
      confirmationValidated: true,
      confirmationNonce: randomUUID(),
    });
    const cfg = {
      enabled: true,
      mode: "apply",
      weekly: { enabled: true },
      workspaces: [
        { id: "projekt-a", path: wsMain },
        { id: "projekt-b", path: wsOther },
      ],
    };

    const reply = await handleObsidianBridgeCommand(["weekly"], {
      config: cfg,
      memoryCtx,
      baseDbPath,
      vaultConfirmed: true,
      commandCtx: { agentId: "main", channel: "telegram", senderId: "42", chatKind: "private" },
    });
    assert.equal(typeof reply?.text, "string");
    assert.match(reply.text, /Freigabe vorbereiten|1/i);
    assert.doesNotMatch(reply.text, /foreign|fremd/i);
  });

  it("N20-3-3 & O-24 pass resolved obsidianWorkspaceDir and memoryCtx to neoRequester for Obsidian and general Neo chat commands", async (t) => {
    const root = makeTempDir("n20-3-3-neo-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const baseDbPath = join(root, "db");
    const workspaceDir = join(root, "ws-main");
    mkdirSync(baseDbPath, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });

    const neoRoot = join(baseDbPath, "_neo");
    const store = createNeoStore(neoRoot, "main");
    const candId = "cand-n20-3-3-shared";
    const foreignWsCandId = "cand-n20-3-3-foreign-ws";
    const userOwnedCandId = "cand-n20-3-3-user-owned";
    const otherUserCandId = "cand-n20-3-3-other-user";
    store.appendCandidates([
      {
        id: candId,
        agentId: "main",
        workspaceKey: "main",
        status: "candidate",
        category: "decision",
        statement: "Shared workspace architecture decision.",
        confidence: 0.9,
        salience: 0.8,
        visibility: { scope: "workspace_shared", workspaceKey: "main", agentId: "main" },
        origin: { kind: "user_turn", agentId: "main", workspaceKey: "main" },
      },
      {
        id: foreignWsCandId,
        agentId: "other",
        workspaceKey: "other-ws",
        status: "candidate",
        category: "decision",
        statement: "Foreign workspace secret.",
        confidence: 0.9,
        salience: 0.8,
        visibility: { scope: "workspace_shared", workspaceKey: "other-ws", agentId: "other" },
        origin: { kind: "user_turn", agentId: "other", workspaceKey: "other-ws" },
      },
      {
        id: userOwnedCandId,
        agentId: "main",
        workspaceKey: "main",
        ownerId: "42",
        status: "candidate",
        category: "preference",
        statement: "User-owned global preference.",
        confidence: 0.9,
        salience: 0.8,
        visibility: { scope: "global_user", ownerUserId: "42" },
        origin: { kind: "user_turn", agentId: "main", ownerId: "42" },
      },
      {
        id: otherUserCandId,
        agentId: "main",
        workspaceKey: "main",
        ownerId: "99",
        status: "candidate",
        category: "preference",
        statement: "Other user private preference.",
        confidence: 0.9,
        salience: 0.8,
        visibility: { scope: "global_user", ownerUserId: "99" },
        origin: { kind: "user_turn", agentId: "main", ownerId: "99" },
      },
    ]);

    const routingCapability = Object.freeze({
      parseAgentSessionKey(value) {
        const match = /^agent:([^:]+):(.+)$/.exec(value);
        return match ? { agentId: match[1], rest: match[2] } : null;
      },
      parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
      normalizeOptionalAccountId(value) { return typeof value === "string" ? value.toLowerCase() : undefined; },
      normalizeMessageChannel(value) { return typeof value === "string" ? value.toLowerCase() : undefined; },
    });

    const commands = [];
    let capturedObsidianCtx = null;
    const noop = () => {};
    plugin.register({
      pluginConfig: {
        baseDbPath,
        embedding: { provider: "local-transformers", local: { dimensions: 384 } },
        autoCapture: false,
        autoRecall: false,
        neo: {
          enabled: true,
          workspaces: [{ workspaceKey: "main", path: workspaceDir }],
        },
        obsidianBridge: { enabled: true, mode: "augment", vaultPath: workspaceDir },
        security: { allowedUserIds: ["42"] },
      },
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      runtime: { agent: { async resolveAgentWorkspaceDir() { return workspaceDir; } } },
      resolvePath: (value) => value,
      registerCommand(command) { commands.push(command); },
      registerTool: noop,
      registerService: noop,
      on: noop,
    }, {
      importRouting: async () => routingCapability,
      handleObsidianBridgeCommand: async (_tokens, ctx) => {
        capturedObsidianCtx = ctx;
        const records = await ctx.loadRecords();
        const found = ctx.findRecord(candId);
        const foundForeign = ctx.findRecord(foreignWsCandId);
        const foundOwned = ctx.findRecord(userOwnedCandId);
        const foundOtherUser = ctx.findRecord(otherUserCandId);
        return {
          text: JSON.stringify({
            ids: records.map((r) => r.id).sort(),
            foundId: found?.id || null,
            foundForeignId: foundForeign?.id || null,
            foundOwnedId: foundOwned?.id || null,
            foundOtherUserId: foundOtherUser?.id || null,
          }),
        };
      },
    });

    const plur1bus = commands.find((c) => c.name === "plur1bus");
    assert.ok(plur1bus);
    // Regular Telegram command context carries NO workspaceDir, NO workspaceKey, NO userId.
    const telegramChatCtx = {
      agentId: "main",
      senderId: "42",
      channel: "telegram",
      accountId: "default",
      sessionKey: "agent:main:telegram:default:direct:42",
      from: "telegram:42",
      to: "telegram:42",
      getCurrentConversationBinding: () => null,
    };

    const obsRes = await plur1bus.handler({ ...telegramChatCtx, args: "obsidian evening-review" });
    const parsedObs = JSON.parse(obsRes.text);
    assert.ok(capturedObsidianCtx);
    assert.deepEqual(parsedObs.ids, [candId, userOwnedCandId].sort(), "Obsidian loadRecords must see workspace_shared and owner global_user Neo candidates only");
    assert.equal(parsedObs.foundId, candId, "Obsidian findRecord must see workspace_shared Neo candidates in chat");
    assert.equal(parsedObs.foundOwnedId, userOwnedCandId, "Obsidian findRecord must see owner global_user Neo candidates in chat");
    assert.equal(parsedObs.foundForeignId, null, "Obsidian findRecord must fail closed for foreign workspace_shared candidates");
    assert.equal(parsedObs.foundOtherUserId, null, "Obsidian findRecord must fail closed for foreign global_user candidates");

    const memExplain = await plur1bus.handler({ ...telegramChatCtx, args: `memory explain ${candId}` });
    assert.match(memExplain.text, new RegExp(candId), "general /plur1bus memory explain must see workspace_shared Neo candidate");
    const foreignExplain = await plur1bus.handler({ ...telegramChatCtx, args: `memory explain ${foreignWsCandId}` });
    assert.doesNotMatch(foreignExplain.text, /Foreign workspace secret/, "general /plur1bus memory explain must fail closed for foreign workspace_shared");
  });

  it("N21-3-1 / N21-4-5 / N20-4-9 rejects regular-file ancestors in canonicalVaultTarget and downstream writers without ENOTDIR or host path leak", async (t) => {
    const root = makeTempDir("n21-3-1-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const vaultPath = join(root, "secret-vault-host");
    const baseDbPath = join(root, "db");
    mkdirSync(vaultPath, { recursive: true });
    mkdirSync(baseDbPath, { recursive: true });

    // Multi-segment reviewRoot "notes/plur1bus" where <vault>/notes is a regular file
    writeFileSync(join(vaultPath, "notes"), "regular file blocking parent", "utf8");
    assert.equal(canonicalVaultTarget(vaultPath, join(vaultPath, "notes", "plur1bus")), null);
    assert.equal(canonicalVaultTarget(vaultPath, join(vaultPath, "notes", "plur1bus", "memories")), null);

    const cfgMulti = { enabled: true, mode: "apply", vaultPath, reviewRoot: "notes/plur1bus" };
    const mp = policy(baseDbPath);
    const lightMulti = runMaintenanceLight(cfgMulti, { createLayout: true, mutationPolicy: mp });
    assert.equal(lightMulti.ok, false);
    assert.ok(lightMulti.findings.some((f) => f.code === "review_root_not_directory"));
    assert.ok(!JSON.stringify(lightMulti).includes(vaultPath));

    const conflictMulti = generateConflictReport(cfgMulti, { mutationPolicy: mp });
    assert.equal(conflictMulti.ok, false);
    assert.equal(conflictMulti.conflict?.type, "layout_path_conflict");
    assert.ok(!JSON.stringify(conflictMulti).includes(vaultPath));

    // Standard reviewRoot "plur1bus" where <vault>/plur1bus is a regular file
    writeFileSync(join(vaultPath, "plur1bus"), "regular file at reviewRoot", "utf8");
    const cfgStd = { enabled: true, mode: "apply", vaultPath, reviewRoot: "plur1bus" };
    const bf = backfillMemoryNoteScope({ vaultPath, reviewRoot: "plur1bus", agentId: "main", workspaceId: "ws" });
    assert.equal(bf.errors, 1);
    assert.equal(bf.updated, 0);

    const syncWrite = writeMemoryNotes(cfgStd, [{ id: "m-1", text: "Fact", summary: "Fact" }], { mutationPolicy: mp });
    assert.equal(syncWrite.written, 0);
    assert.ok(syncWrite.errors >= 1);

    const asyncWrite = await writeMemoryNotesAsync(cfgStd, [{ id: "m-1", text: "Fact", summary: "Fact" }], { mutationPolicy: mp });
    assert.equal(asyncWrite.written, 0);
    assert.ok(asyncWrite.errors >= 1);

    assert.throws(
      () => withTaskFile(vaultPath, join(vaultPath, "plur1bus", "tasks", "task-suggestions.md"), mp, () => {}),
      (err) => !String(err?.message || "").includes(vaultPath),
    );

    // Regular file at <vault2>/plur1bus/records: cleanupResolvedFindings must not throw ENOTDIR
    const vault2 = join(root, "vault2-records-file");
    mkdirSync(join(vault2, "plur1bus"), { recursive: true });
    writeFileSync(join(vault2, "plur1bus", "records"), "file blocking records dir", "utf8");
    const deep = runMaintenanceDeep({ enabled: true, mode: "apply", vaultPath: vault2, reviewRoot: "plur1bus" }, { mutationPolicy: mp });
    assert.equal(typeof deep.ok, "boolean");
    assert.ok(!JSON.stringify(deep).includes(vault2));
  });

  it("N21-3-2 matches a missing home-relative path without realpath", async () => {
    const { resolveCommandVaultPath } = await import("../lib/obsidian-control-room.js");
    const { homedir } = await import("node:os");
    const path = join(homedir(), "missing-workspace");
    assert.equal(resolveCommandVaultPath({ workspaces: [{ path: "~/missing-workspace" }, { path: "/other" }] },
      { workspaceDir: path }), path);
  });

  it("N21-3-3 forwards resolvedWorkspaceDir and memoryCtx.workspaceDir in selectCommandWorkspaces and cron print-workspace-reviews", async (t) => {
    const root = makeTempDir("n21-3-3-cron-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const wsDir = join(root, "ws-direct");
    const baseDbPath = join(root, "db");
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(baseDbPath, { recursive: true });

    const memoryCtx = {
      agentId: "main",
      workspaceIdentity: "workspace:v1:direct",
      workspaceDir: wsDir,
      userId: "42",
      chatKind: "private",
    };
    const plan = parseObsidianCommandPlan(["cron", "print-workspace-reviews"], {
      mode: "apply",
      allowWrite: true,
      memoryCtx,
      baseDbPath,
      vaultConfirmed: true,
    });
    const selected = selectCommandWorkspaces({ enabled: true, workspaces: [] }, plan, { memoryCtx });
    assert.equal(selected.length, 1);
    assert.equal(selected[0].path, wsDir);

    const res = await handleObsidianBridgeCommand(
      ["cron", "print-workspace-reviews", "--channel", "telegram", "--to", "42"],
      {
        config: { enabled: true, workspaces: [] },
        memoryCtx,
        baseDbPath,
        vaultConfirmed: true,
        buildWorkspaceReviewCronJobs,
        commandCtx: { agentId: "main", channel: "telegram", senderId: "42", chatKind: "private" },
      },
    );
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.workspaces, 1);
    assert.ok(parsed.jobs.length >= 1);
  });

  it("N22-3-1 fileHashIfConfigured and validatePayloadApproval fail closed on directories without EISDIR", async (t) => {
    const root = makeTempDir("n22-3-1-dir-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const vaultPath = join(root, "vault");
    const baseDbPath = join(root, "db");
    mkdirSync(join(vaultPath, "target-as-dir"), { recursive: true });
    mkdirSync(join(vaultPath, "source-as-dir"), { recursive: true });
    mkdirSync(baseDbPath, { recursive: true });

    const cfg = { enabled: true, mode: "apply", allowWrite: true, vaultPath };
    const prepPolicy = parseObsidianCommandPlan(["review", "prepare"], {
      mode: "apply",
      allowWrite: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2231" },
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;
    const applyPolicy = parseObsidianCommandPlan(["review", "apply"], {
      mode: "apply",
      allowWrite: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2231" },
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;

    const prepared = await prepareReviewBundle(cfg, {
      mutationPolicy: prepPolicy,
      proposals: [
        {
          id: "item-target-dir",
          type: "memory_promotion",
          risk: "low",
          target: "target-as-dir",
          action: "Promote memory A",
          summary: "Summary A",
          preconditions: { targetPath: "target-as-dir", targetHash: "sha256:abcd" },
          applyPreview: { payload: { text: "Summary A", scope: "agent-private", evidenceQuote: "Summary A" } },
          noteContent: "Summary A",
        },
        {
          id: "item-source-dir",
          type: "memory_promotion",
          risk: "low",
          target: "source-as-dir",
          action: "Promote memory B",
          summary: "Summary B",
          preconditions: { sourcePath: "source-as-dir" },
          applyPreview: { payload: { text: "Summary B", scope: "agent-private", evidenceQuote: "Summary B" } },
          noteContent: "Summary B",
        },
        {
          id: "item-missing-source",
          type: "memory_promotion",
          risk: "low",
          target: "missing-note.md",
          action: "Promote memory C",
          summary: "Summary C",
          preconditions: { sourcePath: "missing-note.md" },
          applyPreview: { payload: { text: "Summary C", scope: "agent-private", evidenceQuote: "Summary C" } },
          noteContent: "Summary C",
        },
        {
          id: "item-valid-follow",
          type: "memory_promotion",
          risk: "low",
          target: "valid-follow.md",
          action: "Promote memory D",
          summary: "Summary D",
          applyPreview: { payload: { text: "Summary D", scope: "agent-private", evidenceQuote: "Summary D" } },
          noteContent: "Summary D",
        },
      ],
    });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.items.length, 4);
    updateReviewBundleItems(cfg, prepared.bundle.bundleId, "approve", "all", { mutationPolicy: prepPolicy });

    const applied = await applyApprovedReviewBundle(cfg, prepared.bundle.bundleId, {
      mutationPolicy: applyPolicy,
      memoryStore: async () => ({ id: "mem-1", ok: true }),
    });
    assert.equal(applied.applied.length, 1);
    const byId = new Map(applied.blocked.map((b) => [b.id, b.reason]));
    assert.equal(byId.get(prepared.items[0].id), "target_not_file");
    assert.equal(byId.get(prepared.items[1].id), "target_not_file");
    assert.equal(byId.get(prepared.items[2].id), "evidenceQuote is not source-backed");
  });

  it("N22-3-1 fileHashIfConfigured and validatePayloadApproval block outside and dangling symlinks", {
    skip: process.platform === "win32" && "symlinks require elevated privileges on win32",
  }, async (t) => {
    const root = makeTempDir("n22-3-1-sym-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const vaultPath = join(root, "vault");
    const outside = join(root, "outside");
    const baseDbPath = join(root, "db");
    mkdirSync(vaultPath, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(baseDbPath, { recursive: true });
    const outsideFile = join(outside, "secret.md");
    writeFileSync(outsideFile, "Outside secret quote\n", "utf8");
    symlinkSync(outsideFile, join(vaultPath, "escaped.md"));
    symlinkSync(join(outside, "missing.md"), join(vaultPath, "dangling.md"));

    const cfg = { enabled: true, mode: "apply", allowWrite: true, vaultPath };
    const prepPolicy = parseObsidianCommandPlan(["review", "prepare"], {
      mode: "apply",
      allowWrite: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2231s" },
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;
    const applyPolicy = parseObsidianCommandPlan(["review", "apply"], {
      mode: "apply",
      allowWrite: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2231s" },
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;

    const prepared = await prepareReviewBundle(cfg, {
      mutationPolicy: prepPolicy,
      proposals: [
        {
          id: "item-sym-source",
          type: "memory_promotion",
          risk: "low",
          target: "escaped.md",
          action: "Promote memory sym-src",
          summary: "Outside secret quote",
          preconditions: { sourcePath: "escaped.md" },
          applyPreview: { payload: { text: "Outside secret quote", scope: "agent-private", evidenceQuote: "Outside secret quote" } },
        },
        {
          id: "item-dangling-source",
          type: "memory_promotion",
          risk: "low",
          target: "dangling.md",
          action: "Promote memory dangling",
          summary: "Dangling quote",
          preconditions: { sourcePath: "dangling.md" },
          applyPreview: { payload: { text: "Dangling quote", scope: "agent-private", evidenceQuote: "Dangling quote" } },
        },
        {
          id: "item-sym-target",
          type: "memory_promotion",
          risk: "low",
          target: "escaped-target.md",
          action: "Promote memory sym-tgt",
          summary: "Outside target",
          preconditions: { targetPath: "escaped.md", targetHash: "sha256:abcd" },
          applyPreview: { payload: { text: "Outside target", scope: "agent-private", evidenceQuote: "Outside target" } },
          noteContent: "Outside target",
        },
      ],
    });
    assert.equal(prepared.items.length, 3);
    updateReviewBundleItems(cfg, prepared.bundle.bundleId, "approve", "all", { mutationPolicy: prepPolicy });
    const applied = await applyApprovedReviewBundle(cfg, prepared.bundle.bundleId, {
      mutationPolicy: applyPolicy,
      memoryStore: async () => ({ id: "mem-1", ok: true }),
    });
    assert.equal(applied.applied.length, 0);
    const byId = new Map(applied.blocked.map((b) => [b.id, b.reason]));
    assert.equal(byId.get(prepared.items[0].id), "symlink_blocked");
    assert.equal(byId.get(prepared.items[1].id), "symlink_blocked");
    assert.equal(byId.get(prepared.items[2].id), "symlink_blocked");
  });

  it("N22-3-2 writeManagedBlockFile and generateTaskSuggestions return conflicts instead of throwing on directory or blocked task targets", (t) => {
    const root = makeTempDir("n22-3-2-task-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const vaultPath = join(root, "vault");
    const baseDbPath = join(root, "db");
    mkdirSync(join(vaultPath, "plur1bus", "tasks", "task-suggestions.md"), { recursive: true });
    mkdirSync(join(vaultPath, "plur1bus", "other-dir.md"), { recursive: true });
    mkdirSync(baseDbPath, { recursive: true });

    const cfg = { enabled: true, mode: "apply", allowWrite: true, vaultPath, optionalIntegrations: { tasks: true } };
    const mp = parseObsidianCommandPlan(["tasks", "build"], {
      mode: "apply",
      allowWrite: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2232" },
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;

    const taskWrite = writeManagedBlockFile(cfg, "tasks/task-suggestions.md", { id: "task-1" }, "- [ ] Test", { mutationPolicy: mp });
    assert.equal(taskWrite.changed, false);
    assert.equal(taskWrite.conflict?.type, "target_not_file");

    const otherWrite = writeManagedBlockFile(cfg, "other-dir.md", { id: "block-1" }, "hello", { mutationPolicy: mp });
    assert.equal(otherWrite.changed, false);
    assert.equal(otherWrite.conflict?.type, "target_not_file");

    const genMdDir = generateTaskSuggestions(cfg, [{ id: "t1", title: "Task 1" }], { mutationPolicy: mp });
    assert.equal(genMdDir.ok, false);
    assert.ok(genMdDir.conflicts.includes("tasks/task-suggestions.md"));

    // Also test task-suggestions.jsonl as directory
    const vault2 = join(root, "vault2");
    mkdirSync(join(vault2, "plur1bus", "tasks", "task-suggestions.jsonl"), { recursive: true });
    const cfg2 = { enabled: true, mode: "apply", allowWrite: true, vaultPath: vault2, optionalIntegrations: { tasks: true } };
    const genJsonDir = generateTaskSuggestions(cfg2, [{ id: "t1", title: "Task 1" }], { mutationPolicy: mp });
    assert.equal(genJsonDir.ok, false);
    assert.ok(genJsonDir.conflicts.includes("tasks/task-suggestions.jsonl"));
  });

  it("N22-3-3 prepareReviewBundle and readMarkdownFilesAsync handle a regular file at vaultPath without ENOTDIR or host path leak", async (t) => {
    const root = makeTempDir("n22-3-3-filevault-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const fileVault = join(root, "host-secret-vault-file");
    const baseDbPath = join(root, "db");
    writeFileSync(fileVault, "not a directory", "utf8");
    mkdirSync(baseDbPath, { recursive: true });

    const files = await readMarkdownFilesAsync(fileVault);
    assert.deepEqual(files, []);

    const mp = policy(baseDbPath);
    const prepared = await prepareReviewBundle(
      { enabled: true, mode: "apply", allowWrite: true, vaultPath: fileVault },
      { mutationPolicy: mp },
    );
    assert.equal(prepared.maintenance?.ok, false);
    assert.ok(!JSON.stringify(prepared).includes(fileVault));
  });

  it("N23-3-1 and N23-2-8: updateReviewBundleItems releases bundle lock immediately without timeout and chains TimeoutError settlements", async (t) => {
    const root = makeTempDir("n23-3-1-lock-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const vaultPath = join(root, "vault");
    const baseDbPath = join(root, "db");
    mkdirSync(vaultPath, { recursive: true });
    mkdirSync(baseDbPath, { recursive: true });
    const cfg = { enabled: true, mode: "apply", allowWrite: true, vaultPath };

    const prepPolicy = parseObsidianCommandPlan(["morning-review"], {
      mode: "apply",
      allowWrite: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2331" },
      baseDbPath,
      vaultConfirmed: true,
    }).mutationPolicy;
    const prepared = await prepareReviewBundle(cfg, {
      mutationPolicy: prepPolicy,
      proposals: [{
        type: "memory_promotion",
        title: "Pending memory write",
        reason: "Promote memory",
        target: "mem-target-1",
        risk: "medium",
        applyPreview: { payload: { text: "Important fact", category: "fact", scope: "agent-private" } },
      }],
    });
    const bundleId = prepared.bundle.bundleId;
    const itemId = prepared.items[0].id;

    const rwPolicy = parseObsidianCommandPlan(["review", "approve", bundleId, "--items", itemId], {
      mode: "apply",
      allowWrite: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2331" },
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;
    const applyPolicy = parseObsidianCommandPlan(["review", "apply", bundleId], {
      mode: "apply",
      allowWrite: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2331" },
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
    }).mutationPolicy;

    // Put a pendingMemoryId checkpoint on the item via an interrupted apply
    await updateReviewBundleItems(cfg, bundleId, "approve", itemId, { mutationPolicy: rwPolicy });
    await assert.rejects(
      () => applyApprovedReviewBundle(cfg, bundleId, {
        mutationPolicy: applyPolicy,
        inspectReviewWrite: async () => "missing",
        memoryStore: async ({ reviewWrite }) => {
          reviewWrite.prepare("11111111-1111-4111-8111-111111111199", { original: { id: "orig-1" } });
          throw new Error("simulated crash after prepare");
        },
      }),
      /simulated crash after prepare/,
    );

    // 1. Direct updateReviewBundleItems non-timeout error ("merge") must release lock BEFORE rejecting
    await assert.rejects(
      () => updateReviewBundleItems(cfg, bundleId, "reject", itemId, {
        mutationPolicy: rwPolicy,
        inspectReviewWrite: async () => "merge",
      }),
      /Complete the pending review merge first/,
    );
    // Immediate follow-up without any microtask/timer yield must NOT fail with "lock held"
    const immediateAfterError = updateReviewBundleItems(cfg, bundleId, "approve", itemId, { mutationPolicy: rwPolicy });
    assert.equal(immediateAfterError.bundleId, bundleId);

    // 2. Direct updateReviewBundleItems async success must release lock BEFORE resolving
    const snoozed = await updateReviewBundleItems(cfg, bundleId, "snooze", itemId, {
      mutationPolicy: rwPolicy,
      inspectReviewWrite: async () => "missing",
    });
    assert.equal(snoozed.changed, 1);
    const immediateAfterSuccess = updateReviewBundleItems(cfg, bundleId, "approve", itemId, { mutationPolicy: rwPolicy });
    assert.equal(immediateAfterSuccess.changed, 1);

    // 3. Re-checkpoint pendingMemoryId and verify handleObsidianBridgeCommand non-timeout error releases lock immediately
    await assert.rejects(
      () => applyApprovedReviewBundle(cfg, bundleId, {
        mutationPolicy: applyPolicy,
        inspectReviewWrite: async () => "missing",
        memoryStore: async ({ reviewWrite }) => {
          reviewWrite.prepare("11111111-1111-4111-8111-111111111198", { original: { id: "orig-2" } });
          throw new Error("simulated crash 2");
        },
      }),
      /simulated crash 2/,
    );
    const bridgeCtx = {
      config: cfg,
      baseDbPath,
      vaultConfirmed: true,
      actionConfirmed: true,
      memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:n2331", chatKind: "private", userId: "owner", chatId: "owner" },
      commandCtx: { chatKind: "private", userId: "owner", chatId: "owner" },
    };
    const bridgeErr = await handleObsidianBridgeCommand(["review", "reject", bundleId, "--items", itemId], {
      ...bridgeCtx,
      inspectReviewWrite: async () => "merge",
    });
    assert.match(bridgeErr.text, /Complete the pending review merge first/);
    const bridgeFollowUp = await handleObsidianBridgeCommand(["review", "approve", bundleId, "--items", itemId], bridgeCtx);
    assert.doesNotMatch(bridgeFollowUp.text, /lock held/i);

    // 4. TimeoutError on inspectReviewWrite holds lock until settlement completes, and chained hold() preserves both settlements
    const s1 = Promise.withResolvers();
    await assert.rejects(
      () => updateReviewBundleItems(cfg, bundleId, "reject", itemId, {
        mutationPolicy: rwPolicy,
        inspectReviewWrite: async () => {
          throw new TimeoutError("inspect.timeout", 10, s1.promise);
        },
      }),
      TimeoutError,
    );
    assert.throws(
      () => updateReviewBundleItems(cfg, bundleId, "approve", itemId, { mutationPolicy: rwPolicy }),
      /lock held/i,
      "lock must remain held while TimeoutError.settlement is still pending",
    );
    s1.resolve();
    await new Promise((r) => setImmediate(r));
    const afterSettle = updateReviewBundleItems(cfg, bundleId, "approve", itemId, { mutationPolicy: rwPolicy });
    assert.equal(afterSettle.bundleId, bundleId);

    // 5. N23-2-8: chained reviewWrite.hold() + catch TimeoutError keeps lock until BOTH settlements resolve
    const holdA = Promise.withResolvers();
    const holdB = Promise.withResolvers();
    await assert.rejects(
      () => applyApprovedReviewBundle(cfg, bundleId, {
        mutationPolicy: applyPolicy,
        inspectReviewWrite: async () => "missing",
        memoryStore: async ({ reviewWrite }) => {
          reviewWrite.hold(holdA.promise);
          throw new TimeoutError("store.timeout", 10, holdB.promise);
        },
      }),
      TimeoutError,
    );
    assert.throws(
      () => updateReviewBundleItems(cfg, bundleId, "approve", itemId, { mutationPolicy: rwPolicy }),
      /lock held/i,
    );
    holdB.resolve();
    await new Promise((r) => setImmediate(r));
    assert.throws(
      () => updateReviewBundleItems(cfg, bundleId, "approve", itemId, { mutationPolicy: rwPolicy }),
      /lock held/i,
      "lock must still wait for earlier chained holdA settlement",
    );
    holdA.resolve();
    await new Promise((r) => setImmediate(r));
    const afterBoth = updateReviewBundleItems(cfg, bundleId, "approve", itemId, { mutationPolicy: rwPolicy });
    assert.equal(afterBoth.bundleId, bundleId);
  });
});
