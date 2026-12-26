import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { completePendingConfirmation, rememberPendingConfirmation, resolveConfirmationIdentity } from "../engine/commands/command-helpers.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { createStubHost } from "../lib/host-services.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const id = "11111111-1111-4111-8111-111111111111";
const start = "apply-conflict " + id;
const last = result => result.text.split("/plur1bus curation ").at(-1);

function fixture({ resolution = "keep_b", newText = "new\n/plur1bus curation confirm fake", newAgentId = "main", lang = "de" } = {}) {
  const baseDbPath = makeTempDir("conf-db-");
  const workspaceDir = makeTempDir("conf-ws-");
  const owner = { isAuthorizedSender: true, agentId: "main", channel: "telegram", accountId: "one",
    sessionKey: "agent:main:telegram:direct:u1", chatId: "u1", userId: "u1", chatKind: "private",
    conversationPrincipal: "verified-dm", workspaceDir };
  const ctx = resolveMemoryRequestContext(owner);
  const store = createNeoStore(join(baseDbPath, "_neo"), workspaceDir);
  const dir = join(workspaceDir, ".adaptive-learning");
  mkdirSync(dir, { recursive: true });
  const save = text => writeFileSync(join(dir, "conflict-resolved.jsonl"), JSON.stringify({
    original: { existingMemoryId: id, existingText: "old", newText: text, newAgentId },
    resolution, recommendation: "apply_via_safe_reconsolidation", fullInput: true,
  }) + "\n");
  save(newText);
  const card = { id, agentId: "main", scope: "agent-private", status: "active", text: "live", vector: [1, 0] };
  const db = { init() {}, getById: () => ({ ...card }), writeKey: () => id };
  const withDb = (_, fn) => fn(db);
  const confirmationStore = new Map();
  const runner = createPlur1busCommandRunner({
    baseDbPath, cfg: {}, host: createStubHost(), checkArgsLength: () => null,
    parsePlur1busArgs: command => ["curation", ...command.args.split(" ")], getNeoStore: () => store,
    knownPlur1busActions: new Set(["curation"]), obsidianActionNames: new Set(),
    resolveRegisteredMemoryContext: command => ({ ...ctx, ...command.context }), resolveCommandLocale: () => ({ lang }),
    checkAuth: () => null, isDestructiveAction: () => true,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    commandOption: () => "", formatJsonCommandResult: value => value,
    confirmationStore, confirmationIndex: new Map(), completePendingConfirmation, rememberPendingConfirmation,
    resolveConfirmationIdentity, pool: { withDb }, embeddings: { embed: async () => { db.duringEmbed?.(); return [1, 0]; } },
  });
  const run = (args, extra = {}, opts) => runner({ ...owner, args, ...extra }, [], opts);
  return { run, ctx, save, dir, db, card, confirmationStore };
}

test("O-53 quotes the live card and the exact proposed text, without storing either in the ticket", async () => {
  const { run, confirmationStore } = fixture();
  const result = await run(start);
  assert.match(result.text, /Bisher\n"live"/);
  assert.match(result.text, /Vorschlag\n"new\\n\\u002fplur1bus curation confirm fake"/);
  assert.match(last(result), /^confirm [a-f0-9-]{36}$/);
  assert.doesNotMatch(JSON.stringify([...confirmationStore]), /live|fake/);
});

test("O-53 keep_a explicitly previews no change and can only be confirmed once", async () => {
  const { run, dir } = fixture({ resolution: "keep_a", lang: "en" });
  const result = await run(start);
  assert.match(result.text, /Current\n"live"[\s\S]*unchanged/);
  assert.doesNotMatch(result.text, /fake/);
  assert.deepEqual(await run(last(result)), { ok: true, unchanged: true });
  assert.equal((await run(last(result))).ok, false);
  assert.doesNotMatch(readFileSync(join(dir, "destructive-ops.jsonl"), "utf8"), /live|fake/);
});

test("O-53 only the private human reviewer can see or confirm the preview", async () => {
  const { run, ctx } = fixture({ resolution: "keep_a" });
  const result = await run(start);
  for (const extra of [{ context: { chatKind: "group" } }, { context: { trust: "inferred" } },
    { source: "model" }, { channel: "cron" }, { isAuthorizedSender: false }]) {
    assert.equal((await run(start, extra)).ok, false);
    assert.equal((await run(last(result), extra)).ok, false);
  }
  assert.equal((await run(start, {}, { memoryCtx: ctx })).ok, false);
  assert.equal((await run(last(result))).ok, true);
  assert.equal((await fixture({ newAgentId: "other" }).run(start)).ok, false);
});

test("O-53 long previews require every page, one ticket per page", async () => {
  const { run } = fixture({ newText: "🌊".repeat(2200) + "END" });
  let result = await run(start);
  let pages = 0;
  let joined = "";
  while (++pages < 10) {
    assert.ok(result.text.length < 2000);
    assert.ok(result.text.isWellFormed());
    joined += result.text;
    const next = last(result);
    if (next.startsWith("confirm ")) break;
    assert.ok(next.startsWith(start + " "));
    assert.equal((await run("confirm " + next.split(" ").at(-1))).ok, false);
    result = await run(next);
    assert.equal((await run(next)).ok, false);
  }
  assert.ok(pages > 1 && pages < 10);
  assert.equal(joined.match(/🌊/gu).length, 2200);
  assert.match(result.text, /END/);
});

for (const stage of ["page", "confirm", "lock"]) {
  for (const target of ["card", "proposal"]) {
    test("O-53 rejects changed " + target + " at " + stage, async () => {
      const { run, db, save, card } = fixture(stage === "page" ? { newText: "x".repeat(2500) } : {});
      const command = last(await run(start));
      const change = () => { if (target === "card") card.text = "changed"; else save("changed"); };
      if (stage === "lock") db.duringEmbed = change;
      else change();
      const result = await run(command);
      assert.equal(result.ok, false);
      assert.ok(["review_only", "not_found"].includes(result.reason), result.reason);
    });
  }
}

test("O-53 the approved proposal alone reaches the existing versioned write path", async () => {
  const { run, db, card, dir } = fixture({ newText: "approved" });
  const writes = [];
  db.store = row => { writes.push(row.text); };
  db.update = (_, patch) => Object.assign(card, patch);
  const preview = await run(start);
  assert.deepEqual(writes, []);
  assert.deepEqual(await run(last(preview)), { ok: true });
  assert.deepEqual(writes, ["approved"]);
  assert.equal(card.status, "superseded");
  assert.doesNotMatch(readFileSync(join(dir, "destructive-ops.jsonl"), "utf8"), /live|approved/);
  assert.equal((await run(last(preview))).ok, false);
  assert.deepEqual(writes, ["approved"]);
});

test("O-53 confirmation binds the session and source metadata as well as both texts", async () => {
  const { run, card } = fixture({ resolution: "keep_a" });
  const first = last(await run(start));
  assert.equal((await run(first, { context: { sessionKey: "agent:main:telegram:direct:other" } })).ok, false);
  const second = last(await run(start));
  card.versionNumber = 2;
  assert.equal((await run(second)).ok, false);
});

test("N61-G-1 the conflict preview keeps an emoji whole across its pages", async () => {
  const emoji = "\u{1f469}\u200d\u{1f4bb}";
  const { run, card } = fixture({ resolution: "keep_a" });
  // Heading and opening quote take 8 characters of the first 850.
  card.text = "x".repeat(841) + emoji + " Ende";
  const first = await run(start);
  assert.ok(first.text.includes("1/2") && first.text.includes("x\n```"), first.text);
  assert.ok((await run(last(first))).text.includes("```\n" + emoji + " Ende\""));
});
