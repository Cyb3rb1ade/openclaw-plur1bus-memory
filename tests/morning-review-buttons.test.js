import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import plugin from "../index.js";
import { createReviewQuestions, provedReviewPeer } from "../adapter/openclaw/review-questions.js";
import { createReviewButtons } from "../engine/commands/review-buttons.js";
import { normalizeWorkspaceTarget, resolveMemoryRequestContext, workspacePoolKey } from "../lib/memory-request-context.js";
import { prepareReviewBundle, autoApproveAndApplyLowRisk, buildManagedBlock, eveningReviewSummary, expireStaleBundles, handleObsidianBridgeCommand, reviewBundleSummary, runEveningDeepReview, runMorningReview } from "../lib/obsidian-control-room.js";
import { morningReferenceLive, isCurrentReviewBundle, latestOwnedReviewBundleId, listOwnedReviewBundles, loadOwnedReviewBundle, updateOwnedReviewBundle } from "../lib/obsidian-review-authority.js";
import { recordOwnedVaultConfirmation } from "../lib/obsidian-vault-authority.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { findFeatureCronDelivery, findMorningCardDelivery } from "../lib/setup/feature-cron-plan.js";
import { executeFeatureCronCli } from "../lib/setup/feature-cron-plugin-runtime.js";
import { createWorkspacePolicyStore } from "../lib/workspace-policy.js";
import { realPath } from "../lib/store-location.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "reviewer", accountId = "default", senderId = "42";
// A source name alone does not request a broad change.
const broadImport = () => ({
  type: "note_import_candidate", risk: "low", target: "everything.md", action: "Replace everything",
  preconditions: { sourcePath: "everything.md" }, summary: "Blocked fact.", evidence: ["Blocked fact."],
});
const proposal = (risk, extra = {}) => ({ type: "memory_promotion", risk, reason: risk, text: "private " + risk, ...extra });
const labels = m => m.buttons.flat().map(b => b.text);
const stale = /nicht mehr aktuell, siehe neueste Review/;
const day = 86_400_000;
// The code names a file as given or without the links on the way to it.
const spellings = path => [path, realPath(path)];
const task = () => proposal("low", { type: "task_suggestion", reason: "Write the report" });

function fixture({ agentId = "reviewer", channel = "telegram", enabled = true, fail = false, autoApplyLowRisk = false } = {}) {
  const baseDbPath = makeTempDir("morning-db-"), vaultPath = makeTempDir("morning-vault-");
  const sessionKey = "agent:" + agentId + ":" + channel + ":default:direct:42";
  const c = resolveMemoryRequestContext({ agentId, channel, accountId, sessionKey, userId: senderId, chatId: senderId,
    chatKind: "private", workspaceDir: baseDbPath, conversationPrincipal: "proved" });
  const messages = [], warnings = [], writes = [];
  const cfg = { language: "de", review: { morningButtons: enabled, mergePush: false, modelButtons: false } };
  const host = { logger: { warn: line => warnings.push(line) }, capabilities: { reviewTransport: { owner: async () => ({
    memoryCtx: c, send(m) { if (fail) throw new Error("private provider error"); messages.push(m); },
  }) } } };
  const config = { vaultPath, mode: "apply", allowWrite: true, autoApplyLowRisk };
  cfg.obsidianBridge = config;
  const policy = parseObsidianCommandPlan(["review", "apply"], {
    memoryCtx: c, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true,
  }).mutationPolicy;
  const latest = () => latestOwnedReviewBundleId({ policy });
  const record = () => loadOwnedReviewBundle({ policy, bundleId: latest() });
  const context = { config, baseDbPath, vaultConfirmed: true, memoryCtx: c, pluginConfig: cfg,
    workspaceDir: baseDbPath, commandCtx: { lang: "de" }, memoryStore({ payload }) {
      writes.push(payload); return { memoryId: randomUUID() };
    } };
  const restart = () => createReviewButtons({ baseDbPath, cfg, host, workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    runMorningAction: (memoryCtx, morningAction) => handleObsidianBridgeCommand(["review", "quickapply", morningAction.bundleId],
      { ...context, memoryCtx, morningAction }),
  });
  const run = (tokens, extra) => handleObsidianBridgeCommand(tokens, { ...context, pushMorning: restart().pushMorning, ...extra });
  const morning = (proposals = [proposal("low")], extra) => run(["morning-review"], { proposals, ...extra });
  const tap = (m, i = 0, patch = {}) => restart().click({ payload: m.buttons.flat()[i].callback_data.slice(6),
    senderId, chatId: senderId, accountId, ...patch });
  return { c, cfg, host, messages, writes, warnings, restart, run, morning, tap, record, latest, policy, context, vaultPath, baseDbPath };
}

test("auto-apply finishes before delivery and only the remaining proposal gets a button", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  assert.equal((await f.morning([task(), proposal("medium", { text: "Offen: Inhalt" })])).text, "NO_REPLY");
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "pending"]);
  assert.equal(f.record().items[0].approvalMetadata.approvalSource, "auto_low_risk");
  const [m] = f.messages;
  assert.deepEqual(labels(m), ["📋 Einzeln durchsehen"]);
  assert.match(m.text, /1 neue Notiz\n• Offen/);
  assert.doesNotMatch(m.text, /quickapply|niedrig|noch nichts übernommen/i);
  await f.tap(m);
  assert.match(f.messages[1].text, /Risiko: mittel/);
  await f.tap(f.messages[1]);
  assert.deepEqual(f.writes.map(w => w.text), ["Offen: Inhalt"]);
});

test("auto-apply leaves only the regular summary when everything was applied", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  assert.match((await f.morning([task()])).text, /automatisch übernommen/);
  assert.equal(f.record().items[0].status, "applied");
  assert.equal(f.messages.length, 0);
  assert.equal(existsSync(join(f.baseDbPath, "_reviews", "buttons")), false);
});

for (const enabled of [false, true]) test("a Markdown checkbox without memory_write reports only the task, buttons=" + enabled, async () => {
  const f = fixture({ enabled, autoApplyLowRisk: true, fail: true });
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  const { text } = await f.morning([]);
  assert.deepEqual(f.record().items.map(i => [i.type, i.status]), [
    ["task_suggestion", "applied"], ["note_import_candidate", "pending"],
  ]);
  assert.match(readFileSync(join(f.vaultPath, "plur1bus/tasks/task-suggestions.md"), "utf8"), /- \[ \] /);
  assert.equal(f.writes.length, 0);
  assert.match(text, /1 Aufgabe automatisch übernommen/);
  assert.match(text, /1 neue Notiz/);
  assert.doesNotMatch(text, /ins Gedächtnis übernommen/);
});

test("a morning run with memory_write reports actual note and task writes separately", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  const result = await runMorningReview(f.context.config, {
    agentId, mutationPolicy: f.policy, memoryStore: f.context.memoryStore, manualMorning: true,
  });
  assert.equal(result.autoApply.autoApplied, 2);
  const text = reviewBundleSummary(result, "PLUR1BUS Morning Review", { lang: "en" });
  assert.match(text, /1 note applied to memory automatically/);
  assert.match(text, /1 task applied automatically/);
  assert.deepEqual(f.writes.map(w => w.approvalMetadata.approvalSource), ["auto_low_risk"]);
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "applied"]);
});

test("a duplicate receipt does not count as a new automatic memory write", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "note.md"), "A verified fact.");
  const result = await runMorningReview(f.context.config, {
    agentId, mutationPolicy: f.policy, memoryStore: () => ({ details: { action: "duplicate", id: "existing" } }),
  });
  assert.equal(result.items[0].appliedMemoryId, "existing");
  assert.doesNotMatch(reviewBundleSummary(result), /automatisch übernommen|ins Gedächtnis übernommen/);
});

test("a low-risk warning left pending by auto-apply can still be approved manually", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  await f.morning([task(), proposal("low")]);
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "pending"]);
  assert.equal(f.record().items[1].adversarialReview.status, "warning");
  assert.deepEqual(labels(f.messages[0]), ["✅ Niedriges Risiko übernehmen", "📋 Einzeln durchsehen"]);
  await f.tap(f.messages[0]);
  assert.deepEqual(f.writes.map(w => w.approvalMetadata.approvalSource), ["human_review"]);
});

test("private morning offer survives restart, rejects foreign taps and only quick-applies pending low risk once", async () => {
  const f = fixture();
  assert.equal((await f.morning([proposal("low"), proposal("medium"), proposal("high"),
    proposal("low", { reason: "unsafe", action: "entire vault" }),
    proposal("high", { reason: "already approved", status: "approved" })])).text, "NO_REPLY");
  const [m] = f.messages;
  assert.deepEqual(labels(m), ["✅ Niedriges Risiko übernehmen", "📋 Einzeln durchsehen"]);
  assert.match(m.text, /Morgen-Review/);
  assert.doesNotMatch(m.text, /24 Stunden/);
  for (const button of m.buttons.flat()) assert.match(button.callback_data, /^plurr:[pr]:m[0-9a-f]{48}$/);
  for (const patch of [{ senderId: "7" }, { chatId: "7" }, { accountId: "x" }, { payload: "quickapply" }]) {
    assert.equal(await f.tap(m, 0, patch), null);
  }
  assert.equal(f.writes.length, 0);
  const responses = await Promise.all([f.tap(m), f.tap(m)]);
  assert.ok(responses.some(r => /1 Eintrag gespeichert/.test(r.text)));
  assert.deepEqual(f.writes.map(w => w.text), ["private low"]);
  assert.equal(f.writes[0].approvalMetadata.approvalSource, "human_review");
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "pending", "pending", "pending", "approved"]);
  assert.match((await f.tap(m)).text, stale);
  assert.match(f.messages[1].text, /Risiko: mittel/);
  await f.tap(f.messages[1], 1);
  assert.match(f.messages[2].text, /Risiko: hoch/);
  await f.tap(f.messages[2]);
  assert.deepEqual(f.writes.map(w => w.text), ["private low", "private high"]);
  const audit = readFileSync(join(f.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8");
  assert.match(audit, /obsidian.review.approve/);
  assert.doesNotMatch(audit, /private|unsafe/);
});

test("full source beyond the stored excerpt and full payload precede acceptance, including after a restart", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "# Titel\n" + "A".repeat(5300) + "ENDE");
  await f.morning([]);
  await f.tap(f.messages[0], 1);
  for (let i = 1; i < 10 && labels(f.messages[i])[0] === "Weiter"; i++) {
    assert.equal(f.writes.length, 0);
    await f.tap(f.messages[i]);
    assert.match((await f.tap(f.messages[i])).text, stale);
  }
  const last = f.messages.at(-1);
  assert.ok(f.messages.length > 4);
  assert.match(last.text, /ENDE/);
  assert.deepEqual(labels(last), ["✅ Übernehmen", "❌ Verwerfen"]);
  await f.tap(last);
  assert.equal(f.writes.length, 1);
});

test("changed source prevents even approval and an invalid payload is revalidated by apply", async () => {
  const f = fixture();
  const note = join(f.vaultPath, "note.md");
  writeFileSync(note, "Before");
  await f.morning([]);
  writeFileSync(note, "After");
  assert.match((await f.tap(f.messages[0])).text, stale);
  assert.equal(f.record().items[0].status, "pending");
  const g = fixture();
  await g.morning([proposal("low", { applyPreview: { payloadHash: "invalid" } })]);
  assert.match((await g.tap(g.messages[0])).text, /blockiert/);
  assert.equal(g.record().items[0].status, "invalid");
  assert.equal(f.writes.length + g.writes.length, 0);
});

test("rejecting a proposal confirms the decision and warns when the next source changed", async () => {
  const f = fixture();
  for (const name of ["one.md", "two.md"]) writeFileSync(join(f.vaultPath, name), "Note " + name);
  await f.morning([]);
  await f.tap(f.messages[0], 1);
  const next = f.record().items[1];
  writeFileSync(join(f.vaultPath, next.preconditions.sourcePath), "Changed after the review");
  const { text } = await f.tap(f.messages[1], 1);
  assert.match(text, /Vorschlag verworfen\./);
  assert.match(text, stale);
  assert.deepEqual(f.record().items.map(i => i.status), ["rejected", "pending"]);
  assert.equal(f.messages.length, 2);
  assert.equal(f.writes.length, 0);
});

for (const change of ["new bundle", "reject", "content", "lost vault receipt"]) test("stale after " + change, async () => {
  const f = fixture();
  await f.morning();
  await f.tap(f.messages[0], 1);
  const bundleId = f.latest();
  if (change === "new bundle") await f.morning();
  if (change === "reject") await f.run(["review", "reject", bundleId, "all"]);
  if (change === "content") updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    record.items[0].applyPreview.payload.text = "changed";
    return record;
  } });
  if (change === "lost vault receipt") f.context.vaultConfirmed = false;
  assert.match((await f.tap(f.messages[1])).text, stale);
  assert.equal(f.writes.length, 0);
});

test("an expired decision page is stale even before another review replaces it", async () => {
  const f = fixture();
  await f.morning();
  await f.tap(f.messages[0], 1);
  const expires = Date.parse(f.record().bundle.createdAt) + 7 * day;
  const sweep = now => expireStaleBundles({}, { mutationPolicy: f.policy, now });
  assert.equal(sweep(expires - 1).expired, 0);
  assert.deepEqual(sweep(expires).expiredIds, [f.latest()]);
  const expired = f.record();
  assert.equal(expired.bundle.status, "expired");
  assert.equal(expired.items[0].status, "rejected");
  assert.equal(expired.items[0].rejectedReason, "auto_expired");
  assert.match((await f.tap(f.messages[1])).text, stale);
  assert.deepEqual(f.record(), expired);
  assert.equal(f.writes.length, 0);
  assert.equal(existsSync(join(f.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl")), false);
});

test("after a one-day expiry the next morning offers each unanswered note once in one open bundle", async t => {
  const f = fixture();
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
  for (const name of ["one.md", "two.md"]) writeFileSync(join(f.vaultPath, name), "Note " + name);
  await f.morning([]);
  const first = f.latest();
  t.mock.timers.tick(day);
  const sweep = expireStaleBundles({}, { mutationPolicy: f.policy, staleBundleMaxAgeDays: 1 });
  assert.deepEqual(sweep.expiredIds, [first]);
  await f.morning([]);
  const open = listOwnedReviewBundles({ policy: f.policy, status: "pending_user_review" });
  assert.equal(open.length, 1);
  assert.notEqual(open[0].bundle.bundleId, first);
  assert.deepEqual(open[0].items.map(i => i.target).sort(), ["one.md", "two.md"]);
  assert.ok(open[0].items.every(i => i.status === "pending"));
  assert.match((await f.tap(f.messages[0])).text, stale);
  assert.deepEqual(f.record(), open[0]);
  assert.equal(f.writes.length, 0);
  await f.tap(f.messages[1]);
  assert.equal(f.writes.length, 2);
});

test("the sweep also expires previously saved manualMorning bundles", async () => {
  const f = fixture();
  await f.morning();
  updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(record) {
    record.bundle.manualMorning = true;
    return record;
  } });
  assert.equal(expireStaleBundles({}, { mutationPolicy: f.policy, now: Date.now() + 7 * day }).expired, 1);
  assert.equal(f.record().bundle.status, "expired");
});

test("buttons off keeps automatic approval, the command summary and normal expiry", async () => {
  const f = fixture({ enabled: false, autoApplyLowRisk: true });
  const reply = await f.morning([task(), proposal("medium")]);
  assert.match(reply.text, /automatisch übernommen/);
  assert.match(reply.text, /plur1bus review quickapply$/m);
  assert.equal(f.messages.length, 0);
  assert.equal(existsSync(join(f.baseDbPath, "_reviews", "buttons")), false);
  assert.equal(f.record().items[0].approvalMetadata.approvalSource, "auto_low_risk");
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "pending"]);
  assert.equal(expireStaleBundles({}, { mutationPolicy: f.policy, now: Date.now() + 7 * day }).expired, 1);
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "rejected"]);
});

test("a successful card includes managed_block_hash_mismatch and generated link notices", async () => {
  const f = fixture();
  mkdirSync(join(f.vaultPath, "plur1bus"));
  const block = buildManagedBlock({ id: "index", body: "original" });
  writeFileSync(join(f.vaultPath, "plur1bus", "index.md"), block.replace("original", "[[Changed]]"));
  const reply = await f.morning();
  assert.equal(reply.text, "NO_REPLY");
  assert.deepEqual(reply.reviewRun, { ok: false, code: "maintenance_failed" });
  assert.ok(f.record().maintenance.findings.some(finding => finding.code === "managed_block_hash_mismatch"));
  assert.match(f.messages[0].text, /System: 1 Fehler/);
  assert.match(f.messages[0].text, /Interner Block wurde verändert/);
  assert.match(f.messages[0].text, /Dashboard-Link zu prüfen/);
});

test("a delivered card reports safety blocks but offers only the regular note", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "A verified fact.");
  assert.equal((await f.morning([broadImport()])).text, "NO_REPLY");
  const [card] = f.messages;
  assert.match(card.text, /Sicherheitsprüfung: 1 blockiert/);
  assert.match(card.text, /zu großen Bereich/);
  assert.match(card.text, /1 neue Notiz\n• note/);
  assert.doesNotMatch(card.text, /everything|Blocked fact/);
  const { text } = await f.tap(card);
  assert.match(text, /1 Eintrag gespeichert/);
  assert.match(text, /1 Eintrag blockiert/);
  assert.doesNotMatch(text, /wartet/);
  assert.deepEqual(f.writes.map(w => w.text), ["note: A verified fact."]);
});

test("an unsaved preview never suggests quickapply with a transient bundle ID", async () => {
  const f = fixture();
  f.context.config.morningReview = { writeReviewBundle: false };
  writeFileSync(join(f.vaultPath, "note.md"), "A verified fact.");
  const { text } = await f.morning([]);
  assert.match(text, /1 neue Notiz/);
  assert.doesNotMatch(text, /quickapply/);
  assert.ok(!f.latest());
  assert.equal(f.messages.length, 0);
});

test("no card for a group", async () => {
  const f = fixture();
  f.cfg.security = { allowedUserIds: [senderId] };
  await f.morning(undefined, { memoryCtx: { ...f.c, chatKind: "group" } });
  assert.equal(f.messages.length, 0);
});

test("off and failed delivery preserve the command route and log no contents", async () => {
  for (const enabled of [false, true]) {
    const f = fixture({ enabled, fail: true });
    const reply = await f.morning();
    const hint = "/plur1bus review quickapply" + (enabled ? " " + f.latest() : "");
    for (const { text } of [reply, await f.run(["review", "show"])]) assert.ok(text.split("\n").some(line => line.endsWith(hint)));
    assert.equal(f.messages.length, 0);
    assert.equal(f.warnings.length, Number(enabled));
    assert.doesNotMatch(JSON.stringify(f.warnings), /private/);
    const dir = join(f.baseDbPath, "_reviews", "buttons");
    assert.ok(!existsSync(dir) || !readdirSync(dir).length);
    assert.match((await f.run(["review", "quickapply"])).text, /gespeichert/);
    assert.equal(f.writes.length, 1);
  }
});

for (const failure of ["throw", "false"]) test("a failed next card preserves the decision and points to its bundle: " + failure, async () => {
  const f = fixture();
  const reject = failure === "throw";
  f.context.commandCtx.lang = reject ? "de" : "en";
  await f.morning([proposal("medium"), proposal("high")]);
  const id = f.latest();
  await f.tap(f.messages[0]);
  const first = f.messages[1];
  let attempts = 0;
  f.host.capabilities.reviewTransport.owner = async () => ({
    memoryCtx: f.c,
    async send() {
      attempts++;
      if (failure === "throw") throw new Error("private provider error");
      return false;
    },
  });
  const { text } = await f.tap(first, reject ? 1 : 0);
  assert.match(text, reject ? /^Vorschlag verworfen\.\n.*nächste Karte/ : /^✅ Proposal applied\.\n.*next card/);
  assert.ok(text.includes("/plur1bus review show " + id));
  assert.deepEqual(f.record().items.map(i => i.status), [reject ? "rejected" : "applied", "pending"]);
  assert.deepEqual(tickets(f), []);
  assert.equal(f.warnings.length, 1);
  assert.doesNotMatch(text + f.warnings.join(""), /private/);
  await f.tap(first, reject ? 1 : 0);
  assert.equal(attempts, 1);
  assert.equal(f.writes.length, reject ? 0 : 1);
});

test("declining individual review consumes the question without rejecting a proposal", async () => {
  const f = fixture({ channel: "discord" });
  await f.morning([proposal("medium")]);
  const route = { memoryCtx: f.c, send: m => f.messages.push(m) };
  await f.restart().question(route);
  const ref = f.messages[0].presentation.blocks[0].buttons[1].action.command.split(" ").at(-1);
  assert.deepEqual(await f.restart().question(route, { ref, yes: false }), {});
  assert.match((await f.restart().question(route, { ref, yes: true })).text, stale);
  assert.equal(f.messages.length, 1);
  assert.equal(f.record().items[0].status, "pending");
  assert.equal(f.writes.length, 0);
});

test("Discord waits for the owner and binds Yes/No to each private card", async () => {
  const channel = "discord";
  const f = fixture({ channel, autoApplyLowRisk: true });
  const api = { config: { bindings: [{ agentId, match: { channel, accountId } }],
    channels: { [channel]: { defaultTo: senderId, allowFrom: [senderId] } } } };
  const jobs = to => [{ agentId, enabled: true,
    payload: { message: "/plur1bus obsidian morning-review" },
    delivery: { mode: "announce", channel, to },
  }];
  const lookup = (to, proof) => findMorningCardDelivery(jobs(to), agentId, proof, api.config);
  const proof = (...args) => provedReviewPeer(api.config, f.cfg, ...args);
  assert.equal(findFeatureCronDelivery(jobs(senderId), agentId, "morning-review"), null);
  assert.equal(lookup("group:42", proof), null);
  assert.equal(lookup("7", proof), null);
  assert.deepEqual(lookup(senderId, proof), { channel, accountId, to: senderId });
  const transport = createReviewQuestions({ api, host: f.host, cfg: f.cfg, reviewButtons: f.restart(),
    resolveRegisteredMemoryContext: async () => f.c });
  f.host.capabilities.reviewTransport = transport;
  const send = m => { f.messages.push(m); return { messageId: "card-" + f.messages.length }; };
  const dispatch = (body, patch = {}) => transport.dispatch({ runId: "turn", sessionKey: f.c.sessionKey, sendPolicy: "allow",
    ctx: { ChatType: "direct", Provider: channel, AccountId: accountId, SenderId: senderId, CommandAuthorized: true,
      RawBody: body, ...patch } }, { dispatchKind: "agent", dispatcher: {
    sendBlockReply: send, sendFinalReply: send, getQueuedCounts: () => ({}),
  } });
  await f.morning([task(), proposal("medium")]);
  await dispatch("hello", { ChatType: "group" });
  assert.equal(f.messages.length, 0);
  await dispatch("hello");
  const [m] = f.messages;
  assert.deepEqual(m.presentation.blocks[0].buttons.map(b => b.label), ["Ja", "Nein"]);
  assert.match(m.text, /1 Aufgabe automatisch übernommen/); // T5-5 deferred delivery
  assert.match(m.text, /30 Minuten.*24 Stunden.*Textreferenz/);
  assert.doesNotMatch(m.text, /niedrig|quickapply/i);
  assert.match(m.text, /einzeln durchsehen/i);
  await dispatch(m.presentation.blocks[0].buttons[0].action.command);
  const last = f.messages.at(-1);
  assert.match(last.text, /private medium/);
  const yes = last.presentation.blocks[0].buttons[0].action.command;
  await dispatch(yes, { InputProvenance: { kind: "model" } });
  await dispatch(yes, { SenderIsBot: true });
  assert.equal(f.writes.length, 0);
  await dispatch("Ja", { ReplyToId: "copied", ReplyToBody: last.text });
  assert.equal(f.writes.length, 0);
  await dispatch("Ja", { ReplyToId: "card-2", ReplyToBody: last.text });
  assert.equal(f.writes.length, 1);
  await dispatch(yes);
  assert.equal(f.writes.length, 1);
});

for (const channel of ["telegram", "discord", "webchat"]) test(`native ${channel} cron respects delivery boundaries across re-registration`, async t => {
  const f = fixture({ channel });
  const app = channel === "webchat";
  if (app) f.cfg.recall = { contextWeighting: { owners: { [agentId]: ["webchat:42"] } } };
  t.mock.method(LocalTransformersEmbeddingProvider.prototype, "embedPassage", async () => Array(384).fill(0.125));
  const workspaceDir = f.baseDbPath;
  const vaultPath = f.vaultPath;
  recordOwnedVaultConfirmation({ baseDbPath: f.baseDbPath, memoryCtx: f.c, vaultPath,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  const noop = () => {};
  const routing = {
    parseAgentSessionKey(key) {
      const match = /^agent:([^:]+):(.+)$/.exec(key);
      return match ? { agentId: match[1], rest: match[2] } : null;
    },
    parseThreadSessionSuffix: baseSessionKey => ({ baseSessionKey, threadId: "" }),
    normalizeOptionalAccountId: id => id?.toLowerCase(),
    normalizeMessageChannel: channel => channel?.toLowerCase(),
  };
  const sent = [], stops = [], warnings = [], session = {};
  let click, cron, dispatch, bridge, command, capabilities, failDelivery = false;
  const accountConfig = { defaultTo: senderId, allowFrom: [senderId], get capabilities() { return capabilities; } };
  function register() {
    plugin.register({
      config: { session, bindings: [{ agentId, match: { channel, accountId } }],
        channels: { [channel]: { accounts: { default: accountConfig } } } },
      pluginConfig: { ...f.cfg, baseDbPath: f.baseDbPath,
        embedding: { provider: "local-transformers", local: { dimensions: 384 } },
        autoCapture: false, autoRecall: false, neo: { enabled: false }, schicht15: { enabled: false }, gc: { enabled: false },
        obsidianBridge: { ...f.context.config, enabled: true, watch: true, dryRun: false, autoApplyLowRisk: true,
          workspaces: app ? [] : [{ workspace_id: f.c.workspaceIdentity, agent_id: agentId, path: vaultPath }] } },
      registerInteractiveHandler(spec) { if (spec.namespace === "plurr") click = spec.handler; },
      registerGatewayMethod(name, handler) { if (name === "plur1bus.feature.run") cron = handler; },
      registerCli: noop, registerTool: noop, registerCommand(spec) { if (spec.name === "plur1bus") command = spec; },
      registerService(service) { if (service.rebuildDashboards) bridge = service; },
      runtime: { agent: { resolveAgentWorkspaceDir: () => workspaceDir,
        session: { getSessionEntry({ sessionKey }) {
          if (sessionKey === "agent:reviewer:main") return { delivery: { kind: "external",
            context: { channel, accountId: "Default", to: "other-recipient" } } };
        } } },
        channel: { outbound: { loadAdapter: async () => ({ sendPayload: m => failDelivery === true || (failDelivery === "card" && m.payload.channelData) ? false : sent.push(m) }) } } },
      logger: { info: noop, warn: line => warnings.push(line), error: noop, debug: noop }, resolvePath: p => p,
      on(event, handler) {
        if (event === "gateway_stop") stops.push(handler);
        if (event === "reply_dispatch") dispatch = handler;
      },
    }, { importRouting: async () => routing });
  }
  async function stop() { for (const fn of stops.splice(0)) await fn(); }
  t.after(stop);
  register();
  const job = { agentId, enabled: true, delivery: { mode: "announce", channel, to: senderId, accountId },
    payload: { kind: "command", argv: ["node", "/plugin/run-feature-cron.mjs", "--agent", agentId, "--feature", "morning-review"] } };
  if (channel === "discord") delete job.delivery.accountId;
  let reply;
  const runCron = other => cron({ params: { agentId, feature: "morning-review" },
    context: { cron: { list: async () => other ? [job, { ...job, delivery: other }] : [job] } },
    respond: (...args) => { reply = args; } });
  if (channel === "telegram") {
    failDelivery = true;
    job.delivery.to = "-10012345";
    await runCron();
    assert.equal(reply[0], false);
    assert.equal(f.latest(), "");
    job.delivery.to = senderId;
    await runCron({ ...job.delivery, to: "-10012345" });
    assert.equal(reply[0], false);
    assert.match(reply[2].message, /needs a direct chat delivery target/);
    assert.equal(f.latest(), "");
  }
  if (app || channel === "telegram") await t.test("hygiene alone closes without a card route", async () => {
    if (!app) delete accountConfig.defaultTo;
    await runCron();
    if (!app) accountConfig.defaultTo = senderId;
    assert.equal(reply[0], true);
    if (app) assert.equal(reply[1].reply.text, "NO_REPLY");
    const record = f.record();
    assert.deepEqual(record.items, []);
    assert.ok(record.hygieneItems.length && record.hygieneItems.every(i => i.status === "applied"));
    assert.equal(record.bundle.status, "reviewed");
    assert.equal(sent.length, 0);
  });
  writeFileSync(join(vaultPath, "note.md"), "Owner's note.");
  if (channel === "discord") {
    const scopeWarnings = () => warnings.filter(line => line.includes("session.dmScope"));
    for (const dmScope of ["per-channel-peer", "per-account-channel-peer", "main", "per-peer"]) {
      session.dmScope = dmScope;
      await runCron();
      assert.equal(scopeWarnings().length, Number(["main", "per-peer"].includes(dmScope)));
    }
    assert.doesNotMatch(scopeWarnings()[0], /42|reviewer|note/);
    session.dmScope = "per-account-channel-peer";
  }
  if (channel === "telegram") {
    await runCron();
    assert.equal(reply[0], false);
    assert.doesNotMatch(JSON.stringify(reply), /Morgen-Review|note/);
    failDelivery = "card";
    await runCron();
    assert.deepEqual(reply, [true, { reply: { text: "NO_REPLY", reviewRun: { ok: true } } }]);
    assert.equal(sent.length, 1);
    const fallback = sent.pop();
    assert.equal(fallback.to, senderId);
    assert.equal(fallback.accountId, accountId);
    assert.match(fallback.text, /Morgen-Review/);
    failDelivery = false;
    job.delivery.threadId = "7";
    await runCron();
    delete job.delivery.threadId;
    assert.equal(reply[0], false);
    assert.match(reply[2].message, /needs a direct chat delivery target/);
    assert.equal(sent.length, 0);
    delete accountConfig.defaultTo;
    await runCron();
    accountConfig.defaultTo = senderId;
    assert.equal(reply[0], true);
    assert.equal(reply[1].reply.text, "NO_REPLY");
    assert.equal(sent.length, 0);
    assert.equal(f.record().items[0].status, "pending");
  }
  await runCron();
  assert.equal(f.record().items[0].status, "pending");
  await stop();
  register();
  if (channel === "telegram") {
    assert.deepEqual(reply, [true, { reply: { text: "NO_REPLY", reviewRun: { ok: true } } }]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, senderId);
    const tap = (idx, patch = {}, choice = 1) => click({ auth: { isAuthorizedSender: true }, senderId, conversationId: senderId, accountId,
      isGroup: false, callback: { payload: sent[idx].payload.channelData.telegram.buttons.flat()[choice].callback_data.slice(6) },
      respond: { clearButtons: noop, editMessage: noop }, ...patch });
    await tap(0, { isGroup: true });
    await tap(0, { auth: { isAuthorizedSender: false } });
    assert.equal(sent.length, 1);
    const responses = [];
    failDelivery = true;
    await tap(0, { respond: {
      reply: () => responses.push("reply"), editMessage: () => responses.push("edit"),
      clearButtons: () => responses.push("clear"),
    } });
    assert.deepEqual(responses, ["reply"]);
    failDelivery = false;
    await tap(0);
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /Owner's note/);
    await tap(1, {}, 0);
  } else if (app) {
    assert.deepEqual(reply, [true, { reply: { text: "NO_REPLY", reviewRun: { ok: true } } }]);
    // The installed host filters /plur1bus before invoking the command handler.
    const dist = new URL(".", import.meta.resolve("openclaw"));
    const file = readdirSync(dist).find(name => /^plugin-command-matcher-.*\.js$/.test(name));
    const match = Object.values(await import(new URL(file, dist))).find(fn => fn.name === "matchRegisteredPluginCommand");
    const lookup = channel => match({ channel, commands: [command], commandBody: "/plur1bus review show", aliasScope: { kind: "all" } });
    assert.equal(lookup("telegram").command, command);
    assert.equal(lookup("webchat"), null);
    const clients = [[], []];
    const broadcast = payload => { for (const client of clients) client.push(payload); return true; };
    for (const sessionKey of ["agent:reviewer:main", f.c.sessionKey]) {
      await dispatch({ runId: randomUUID(), sessionKey, sendPolicy: "allow",
        ctx: { ChatType: "direct", Provider: channel, AccountId: accountId, SenderId: senderId,
          CommandAuthorized: true, RawBody: "Hallo", ApprovalReviewerDeviceId: senderId, GatewayClientScopes: ["operator.admin"] },
      }, { dispatchKind: "agent", dispatcher: { sendBlockReply: broadcast, sendFinalReply: broadcast } });
    }
    assert.deepEqual(clients, [[], []]);
    assert.equal(existsSync(ticketDir(f)), false);
    await f.run(["review", "quickapply"]);
    assert.equal(f.writes.length, 1);
    f.writes.length = 0;
  } else {
    assert.deepEqual(reply, [true, { reply: { text: "NO_REPLY", reviewRun: { ok: true } } }]);
    const send = m => { sent.push(m); return { messageId: "card-" + sent.length }; };
    const turn = RawBody => dispatch({ runId: randomUUID(), sessionKey: f.c.sessionKey,
      sendPolicy: "allow", ctx: { ChatType: "direct", Provider: channel, AccountId: accountId, SenderId: senderId,
        CommandAuthorized: true, RawBody },
    }, { dispatchKind: "agent", dispatcher: { sendBlockReply: send, sendFinalReply: send, getQueuedCounts: () => ({}) } });
    await turn("Hallo");
    assert.equal(sent.length, 1);
    await turn(sent[0].presentation.blocks[0].buttons[1].action.command);
    assert.match(sent[1].text, /Owner's note/);
    await turn(sent[1].presentation.blocks[0].buttons[0].action.command);
  }
  assert.equal(f.record().items[0].status, "applied");
  assert.ok(f.record().items[0].appliedMemoryId);
  assert.equal(f.record().items[0].approvalMetadata.approvalSource, "human_review");
  assert.ok(bridge);
  await f.morning([proposal("low", { text: "Old approval" })]);
  const old = f.latest();
  await f.run(["review", "approve", old, "all"]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: old, update(record) {
    record.bundle.createdAt = new Date(Date.now() - 8 * day).toISOString();
    return record;
  } });
  await f.morning([proposal("low", { text: "Current proposal: new" })]);
  const current = f.latest();
  const prior = () => loadOwnedReviewBundle({ policy: f.policy, bundleId: old });
  assert.equal(prior().items[0].status, "approved");
  const rebuilt = await bridge.rebuildDashboards({ lancedbRecords: [] });
  if (app) {
    assert.equal(rebuilt.built, 0);
    assert.deepEqual(rebuilt.memoryMirror.byWorkspace, []);
  }
  assert.equal(prior().bundle.status, "expired");
  assert.ok(prior().items.every(i => i.status === "expired" && i.expiredReason === "auto_expired"));
  assert.equal(latestOwnedReviewBundleId({ policy: f.policy, status: "expired" }), old);
  assert.equal(f.writes.length, 0);
  if (app) {
    recordOwnedVaultConfirmation({ baseDbPath: f.baseDbPath, memoryCtx: { ...f.c, agentId: "another" },
      vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
    updateOwnedReviewBundle({ policy: f.policy, bundleId: old, update(record) {
      record.bundle.status = "pending_user_review";
      return record;
    } });
    const before = prior();
    await bridge.rebuildDashboards({ lancedbRecords: [] });
    assert.deepEqual(prior(), before);
  }
  assert.equal(f.latest(), current);
  assert.match((await f.run(["review", "show"])).text, /Current proposal/);
  await f.run(["review", "quickapply"]);
  if (!app) assert.match((await f.run(["review", "apply", old])).text, /verfallen|abgelaufen/i);
  assert.deepEqual(f.writes.map(w => w.text), ["Current proposal: new", "note: Owner's note."]);
  if (existsSync(ticketDir(f))) assert.deepEqual(tickets(f), []);
  if (channel === "telegram") await t.test("registered cron rechecks silent, private callback capabilities and owner before sending", async () => {
    await stop();
    sent.length = 0;
    writeFileSync(join(vaultPath, "next.md"), "Another note.");
    f.context.config.morningReview = { delivery: "silent" };
    register();
    for (const mode of ["announce", "none"]) {
      job.delivery.mode = mode;
      const before = f.latest();
      await runCron();
      assert.equal(reply[1].reply.reviewRun.ok, true);
      assert.notEqual(f.latest(), before);
      assert.equal(sent.length, 0);
    }
    await stop();
    job.delivery.mode = "announce";
    f.context.config.morningReview.delivery = "announce";
    capabilities = { inlineButtons: "group" };
    register();
    await runCron();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].payload.channelData, undefined);
    assert.match(sent[0].text, /Morgen-Review/);
    job.delivery.to = "77";
    await runCron();
    assert.equal(sent.length, 1);
    job.delivery.to = senderId;
  });
  if (channel === "telegram") await t.test("disabled switches reject existing native crons without publishing", async () => {
    for (const morningButtons of [false, true]) {
      await stop();
      Object.assign(f.cfg.review, { morningButtons, mergePush: true });
      Object.assign(f.context.config, { morningReview: { enabled: false }, eveningReview: { enabled: false } });
      register();
      if (!morningButtons) {
        const ignored = await click({ callback: { payload: "p:m" + "0".repeat(48) } });
        assert.deepEqual(ignored, { handled: false });
      }
      const before = f.latest();
      for (const feature of ["morning-review", "evening-review"]) {
        job.payload.argv[job.payload.argv.length - 1] = feature;
        await cron({ params: { agentId, feature }, context: { cron: { list: () => [job] } },
          respond: (...args) => { reply = args; } });
        assert.deepEqual(reply, [true, { reply: { text: "NO_REPLY", reviewRun: { ok: false, code: "review_disabled" } } }]);
        await assert.rejects(executeFeatureCronCli({ agentId, feature, callGateway: () => reply[1],
          write: text => assert.equal(text, "NO_REPLY\n") }), /failed/);
      }
      assert.equal(f.latest(), before);
    }
  });
  if (channel === "discord") await t.test("private review dispatch survives without recall or morning cards", async () => {
    await stop();
    Object.assign(f.cfg.review, { morningButtons: false, mergePush: true, modelButtons: true });
    dispatch = undefined;
    register();
    assert.equal(typeof dispatch, "function");
    const replies = [];
    const result = await dispatch({ runId: randomUUID(), sessionKey: f.c.sessionKey, sendPolicy: "allow",
      ctx: { ChatType: "direct", Provider: channel, AccountId: accountId, SenderId: senderId,
        CommandAuthorized: true, RawBody: "Ja 0123456789abcdef" },
    }, { dispatchKind: "agent", dispatcher: { sendFinalReply: m => replies.push(m), getQueuedCounts: () => ({}) } });
    assert.equal(result.handled, true);
    assert.equal(replies.length, 1);
    f.cfg.review.morningButtons = true;
  });
  if (channel !== "telegram") await t.test(app ? "disabled workspace fails the cron" : "unauthorized owner fails the cron", async () => {
    if (app) {
      await createWorkspacePolicyStore({ stateRoot: f.baseDbPath }).set({
        ...f.c, enabled: false, expectedRevision: 0, actorId: senderId,
      });
    } else {
      await stop();
      f.cfg.security = { allowedUserIds: ["99"] };
      f.cfg.recall = { contextWeighting: { owners: { [agentId]: ["discord:42"] } } };
      register();
    }
    const before = f.latest();
    await runCron();
    assert.deepEqual(reply, [true, { reply: { text: "NO_REPLY", reviewRun: { ok: false, code: app ? "workspace_disabled" : "unauthorized" } } }]);
    await assert.rejects(executeFeatureCronCli({ agentId, feature: "morning-review",
      callGateway: async () => reply[1], write: text => assert.equal(text, "NO_REPLY\n"),
    }), /morning-review failed/);
    assert.equal(f.latest(), before);
  });
});

test("a later edit to an old bundle cannot resurrect its buttons or invalidate the new offer", async () => {
  const f = fixture();
  await f.morning();
  const first = f.latest();
  await f.morning();
  const second = f.latest();
  assert.notEqual(first, second);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: first, update: record => record });
  assert.match((await f.tap(f.messages[0])).text, stale);
  assert.match((await f.tap(f.messages[1])).text, /gespeichert/);
  assert.equal(f.writes.length, 1);
});

test("approval requires an audit entry and concurrent typed apply cannot double-store", async () => {
  const f = fixture();
  await f.morning();
  writeFileSync(join(f.baseDbPath, ".adaptive-learning"), "unwritable");
  assert.match((await f.tap(f.messages[0])).text, /nicht abgeschlossen/);
  assert.equal(f.record().items[0].status, "pending");
  assert.equal(f.writes.length, 0);
  const g = fixture();
  await g.morning();
  const store = g.context.memoryStore;
  g.context.memoryStore = async input => {
    const reply = await g.run(["review", "apply", g.latest()]);
    assert.match(reply.text, /Gerade läuft eine andere Review-Aktion/);
    assert.equal(reply.text.includes(".plur1bus-authority"), false);
    return store(input);
  };
  await g.tap(g.messages[0]);
  assert.equal(g.writes.length, 1);
});

test("disabling morning buttons ignores existing tickets and leaves legacy auto-apply intact for new runs", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  await f.morning();
  f.cfg.review.morningButtons = false;
  assert.equal(await f.tap(f.messages[0]), null);
  assert.equal(f.writes.length, 0);
  await f.morning([proposal("low", { type: "task_suggestion" })]);
  assert.equal(f.record().items[0].status, "applied");
  assert.equal(f.record().items[0].approvalMetadata.approvalSource, "auto_low_risk");
  assert.equal(f.messages.length, 1);
});

const ticketDir = f => join(f.baseDbPath, "_reviews", "buttons");
const tickets = f => readdirSync(ticketDir(f)).filter(name => name.endsWith(".json"));

test("Discord cron targets require both host DM resolution and owner proof", () => {
  const discord = { defaultTo: "42", accounts: { default: {} } };
  const config = { channels: { discord }, bindings: [{ agentId, match: { channel: "discord" } }] };
  const lookup = (to, cfg = {}) => findMorningCardDelivery([{
    delivery: { mode: "announce", channel: "discord", to } }], agentId,
    (...args) => provedReviewPeer(config, cfg, ...args), config);
  const owners = { recall: { contextWeighting: { owners: { [agentId]: ["discord:42"] } } } };
  assert.equal(lookup("42"), null);
  assert.equal(lookup("42", owners), null);
  assert.equal(lookup("user:42"), null);
  assert.equal(lookup("user:42", owners).to, "42");
  discord.defaultTo = "user:42";
  assert.equal(lookup("user:42").to, "42");
  discord.allowFrom = ["*", "7"];
  assert.equal(lookup("42"), null);
  discord.allowFrom = ["<@!42>"];
  assert.equal(lookup("42").to, "42");
  assert.equal(lookup("channel:42", owners), null);
  assert.equal(lookup("discord:channel:42", owners), null);
  discord.accounts.default.allowFrom = [];
  assert.equal(lookup("42"), null);
  discord.accounts.other = { allowFrom: ["discord:user:42"] };
  discord.defaultAccount = "other";
  assert.equal(lookup("42", owners).accountId, "other");
});

test("Discord progress previews suppress both waiting and immediate morning cards, not the command", async () => {
  const f = fixture({ channel: "discord" });
  f.cfg.recall = { contextWeighting: { owners: { [agentId]: ["discord:42"] } } };
  const account = {};
  const discord = { streaming: { mode: "progress" }, accounts: { Default: account } };
  const transport = createReviewQuestions({ api: { config: { channels: { discord } } }, host: f.host, cfg: f.cfg,
    reviewButtons: f.restart(), resolveRegisteredMemoryContext: async () => f.c });
  f.host.capabilities.reviewTransport = transport;
  assert.match((await f.morning()).text, /review quickapply/);
  assert.equal(existsSync(ticketDir(f)), false);
  await transport.dispatch({ runId: "turn", sessionKey: f.c.sessionKey, sendPolicy: "allow",
    ctx: { ChatType: "direct", Provider: "discord", AccountId: accountId, SenderId: senderId, CommandAuthorized: true, RawBody: "Hallo" },
  }, { dispatchKind: "agent", dispatcher: { sendBlockReply: m => f.messages.push(m) } });
  discord.streaming = { mode: "off" };
  account.streaming = { mode: "progress" };
  assert.match((await f.morning()).text, /review quickapply/);
  assert.equal(f.messages.length, 0);
  assert.equal(existsSync(ticketDir(f)), false);
  await f.run(["review", "quickapply"]);
  assert.equal(f.writes.length, 1);
  account.streaming.block = { enabled: true };
  await f.morning();
  assert.equal(f.messages.length, 0);
  account.streaming.mode = "off";
  await f.morning();
  assert.equal(f.messages.length, 1);
});

for (const replaced of [false, true]) test("late Discord receipt respects the waiting offer, replaced=" + replaced, async t => {
  const f = fixture({ channel: "discord" });
  await f.morning();
  const buttons = f.restart();
  const started = Promise.withResolvers(), receipt = Promise.withResolvers();
  const route = { memoryCtx: f.c, send(m) { started.resolve(m); return receipt.promise; } };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const delivery = buttons.question(route);
  const card = await started.promise;
  t.mock.timers.tick(5000);
  await assert.rejects(delivery, /timed out/);
  if (!replaced) {
    let duplicates = 0;
    await assert.rejects(f.restart().question({ ...route, send() { duplicates++; } }), /lock held/);
    assert.equal(duplicates, 0);
  }
  if (replaced) await f.morning();
  t.mock.timers.tick(1000);
  receipt.resolve({ messageId: "late" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readdirSync(ticketDir(f)).some(name => name.endsWith(".lock")), false);
  assert.equal(tickets(f).length, 1);
  assert.equal(tickets(f)[0].startsWith("morning-"), replaced);
  const ref = card.presentation.blocks[0].buttons[0].action.command.split(" ").at(-1);
  const answer = { ref, yes: true, replyTo: "late" };
  if (!replaced) assert.equal(await buttons.question(route, { ...answer, replyTo: "other" }), null);
  const result = await buttons.question(route, answer);
  assert.match(result.text, replaced ? stale : /1 Eintrag gespeichert/);
  assert.equal(f.writes.length, Number(!replaced));
});

test("Discord retries only a proven invisible delivery with the installed dispatcher", async () => {
  const { createReplyDispatcher } = await import("openclaw/plugin-sdk/reply-runtime");
  const f = fixture({ channel: "discord" });
  f.cfg.recall = { contextWeighting: { owners: { [agentId]: ["discord:42"] } } };
  const transport = createReviewQuestions({ api: { config: {} }, host: f.host, cfg: f.cfg, reviewButtons: f.restart(),
    resolveRegisteredMemoryContext: async () => f.c });
  await f.morning();
  const waiting = tickets(f);
  assert.match(waiting[0], /^morning-/);
  for (const fail of [true, false]) {
    const dispatcher = createReplyDispatcher({ deliver: async () => {
      await Promise.resolve();
      assert.deepEqual(tickets(f), waiting);
      if (fail) return { visibleReplySent: false };
    } });
    await transport.dispatch({ runId: randomUUID(), sessionKey: f.c.sessionKey, sendPolicy: "allow",
      ctx: { ChatType: "direct", Provider: "discord", AccountId: accountId, SenderId: senderId, CommandAuthorized: true, RawBody: "Hallo" },
    }, { dispatchKind: "agent", dispatcher });
    dispatcher.markComplete();
    assert.equal(dispatcher.getQueuedCounts().block, 1);
    if (fail) assert.deepEqual(tickets(f), waiting);
    else assert.equal(tickets(f).some(name => name.startsWith("morning-")), false);
  }
  assert.deepEqual(f.warnings, [`plur1bus review[${agentId}]: discord_not_sent`]);
});

for (const enabled of [true, false]) test("quickapply never reopens rejected or snoozed proposals or widens all, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  await f.morning(["one", "two", "three", "four"].map((text, i) => proposal(i === 3 ? "medium" : "low", { text, reason: text })));
  const [one, two] = f.record().items;
  if (enabled) {
    await f.tap(f.messages[0], 1);
    await f.tap(f.messages[1], 1);
  } else await f.run(["review", "reject", f.latest(), one.id]);
  await f.run(["review", "snooze", f.latest(), two.id]);
  await f.run(["review", "quickapply", f.latest(), "all"]);
  assert.deepEqual(f.writes.map(p => p.text), ["three"]);
  assert.deepEqual(f.record().items.map(i => i.status), ["rejected", "snoozed", "applied", "pending"]);
  const { text } = await f.run(["review", "show"]);
  assert.match(text, /Risiko: 1× mittel\./);
  assert.doesNotMatch(text, /× niedrig/);
});

for (const enabled of [true, false]) test("morning command leaves auto-imports pending and offers them again, buttons=" + enabled, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
  const f = fixture({ enabled, autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "note.md"), "A verified fact.");
  for (let i = 0; i < 2; i++) {
    await f.morning([]);
    assert.equal(f.record().items[0].status, "pending");
    assert.equal(f.record().items[0].adversarialReview.status, "pass");
    t.mock.timers.tick(day);
  }
  assert.equal(f.messages.length, enabled ? 2 : 0);
  assert.equal(f.writes.length, 0);
  await f.run(["review", "quickapply"]);
  assert.equal(f.writes[0].approvalMetadata.approvalSource, "human_review");
});

for (const enabled of [true, false]) test("U3-8 unwritten auto approvals count once and remain actionable, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  await f.morning([proposal("low", { status: "approved", approvedBy: "auto",
    approvalMetadata: { approvalSource: "auto_low_risk" } })]);
  assert.match((await f.run(["review", "show"])).text, /1 neue Notiz/);
  const explanation = (await f.run(["review", "explain"])).text;
  assert.match(explanation, /Offen: 1/);
  assert.match(explanation, /Freigegeben und ausstehend: 0/);
  const id = f.latest();
  const backlog = (await f.run(["review", "backlog"])).text;
  assert.ok(backlog.includes("review show " + id), backlog);
  assert.doesNotMatch(backlog, /review apply/);
  assert.equal(f.record().items[0].status, "approved");
  if (enabled) await f.tap(f.messages[0]);
  else {
    await f.run(["review", "apply", id]);
    assert.equal(f.record().items[0].status, "approved");
    assert.equal(f.record().bundle.status, "pending_user_review");
    assert.deepEqual(f.writes, []);
    await f.run(["review", "quickapply", id]);
  }
  assert.equal(f.writes[0].approvalMetadata.approvalSource, "human_review");
});

test("expiry is checked at redemption even while the bundle remains pending", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
  const f = fixture();
  f.context.config.staleBundleMaxAgeDays = 3;
  await f.morning();
  t.mock.timers.tick(3 * day);
  assert.match((await f.tap(f.messages[0])).text, stale);
  assert.equal(f.writes.length, 0);
});

for (const channel of ["discord", "telegram"]) test(channel + " references follow bundle lifetime, completion and replacement", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
  const f = fixture({ channel });
  f.context.config.staleBundleMaxAgeDays = 4;
  await f.morning();
  const file = tickets(f)[0];
  assert.equal(file.startsWith("morning-"), channel === "discord");
  t.mock.timers.tick(2 * day);
  await f.restart().expire(f.c);
  assert.deepEqual(tickets(f), [file]);
  t.mock.timers.tick(2 * day);
  await f.restart().expire(f.c);
  assert.deepEqual(tickets(f), []);
  await f.morning();
  await f.morning();
  assert.equal(tickets(f).length, 1);
  await f.run(["review", "reject", f.latest(), "all"]);
  assert.deepEqual(tickets(f), []);
});

test("canonical lock survives pointer replacement during an asynchronous store", async () => {
  const f = fixture();
  await f.morning();
  const id = f.latest();
  const store = f.context.memoryStore;
  let collision;
  f.context.memoryStore = async input => {
    f.context.memoryStore = store;
    await f.morning();
    collision = await f.run(["review", "apply", id.toUpperCase()]);
    return store(input);
  };
  await f.tap(f.messages[0]);
  assert.match(collision.text, /Gerade läuft eine andere Review-Aktion/);
  assert.equal(collision.text.includes(".plur1bus-authority"), false);
  assert.equal(f.writes.length, 1);
});

for (const reject of [true, false]) test("final decision processes hygiene, reject=" + reject, async () => {
  const f = fixture();
  await f.morning();
  assert.ok(f.record().hygieneItems.length);
  await f.tap(f.messages[0], 1);
  await f.tap(f.messages[1], reject ? 1 : 0);
  assert.equal(f.record().bundle.status, "reviewed");
  assert.equal(f.record().hygieneItems[0].status, "applied");
});

test("English button and command summaries use the request language", async () => {
  const f = fixture();
  f.context.commandCtx.lang = "en";
  await f.morning();
  assert.match((await f.tap(f.messages[0])).text, /1 entry saved/i);
  assert.match((await f.run(["review", "quickapply"])).text, /closed/i);
});

test("only the confirmed dashboard service can expire bundles without review_write", async () => {
  const f = fixture({ enabled: false });
  await f.morning();
  const policyFor = (dashboardService, vaultConfirmed) => parseObsidianCommandPlan(["dashboards", "build"], {
    memoryCtx: f.c, baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed, dashboardService,
  }).mutationPolicy;
  const now = Date.now() + 8 * day;
  for (const policy of [policyFor(false, true), policyFor(true, false)]) {
    assert.equal(expireStaleBundles({}, { mutationPolicy: policy, now }).reason, "mutation_policy_denied");
  }
  const policy = policyFor(true, true);
  assert.equal(policy.allows("review_write"), false);
  assert.equal(policy.allows("memory_write"), false);
  assert.throws(() => updateOwnedReviewBundle({ policy, bundleId: f.latest(), update: () => ({}) }), /review_write/);
  assert.deepEqual(expireStaleBundles({}, { mutationPolicy: policy, now }).expiredIds, [f.latest()]);
});

for (const channel of ["discord", "telegram"]) test(channel + " sweeps orphaned legacy references without a ticket deadline", async () => {
  const f = fixture({ channel });
  await f.morning();
  const path = join(ticketDir(f), tickets(f)[0]);
  const legacy = JSON.parse(readFileSync(path, "utf8"));
  delete legacy.expiresAt;
  delete legacy.morning.expiresAt;
  if (channel === "discord") delete legacy.agentId;
  await f.morning();
  // A legacy waiting file from another recipient has a different peer hash.
  const orphan = channel === "discord" ? join(ticketDir(f), "morning-" + "0".repeat(64) + ".json") : path;
  writeFileSync(orphan, JSON.stringify(legacy));
  await f.restart().expire(f.c);
  assert.equal(tickets(f).length, 1);
  assert.equal(JSON.parse(readFileSync(join(ticketDir(f), tickets(f)[0]), "utf8")).morning.bundleId, f.latest());
});

test("expiry and direct edits cannot race a write, including without morning buttons", async () => {
  const f = fixture({ enabled: false });
  await f.morning();
  const store = f.context.memoryStore;
  let checked = false;
  f.context.memoryStore = input => {
    assert.throws(() => updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update: r => r }), /lock held/);
    assert.equal(expireStaleBundles({}, { mutationPolicy: f.policy, now: Date.now() + 8 * day }).expired, 0);
    checked = true;
    return store(input);
  };
  await f.run(["review", "quickapply"]);
  assert.ok(checked);
  assert.equal(f.record().bundle.status, "reviewed");
});

test("hygiene alone requires no decision or button", async () => {
  const f = fixture();
  await f.morning([]);
  assert.ok(f.record().hygieneItems.length);
  assert.equal(f.record().bundle.status, "reviewed");
  assert.ok(f.record().hygieneItems.every(i => i.status === "applied"));
  assert.equal(f.messages.length, 0);
  assert.equal(f.writes.length, 0);
});

test("a blocked note closes the morning review in both command views and the Obsidian checklist", async () => {
  const f = fixture();
  const reply = await f.morning([broadImport()]);
  const before = f.record();
  assert.equal(before.items.length, 1);
  assert.equal(before.items[0].adversarialReview.status, "block");
  assert.equal(before.items[0].status, "pending");
  assert.equal(before.bundle.status, "reviewed");
  assert.ok(before.hygieneItems.every(item => item.status === "applied"));
  const id = f.latest();
  const shown = await f.run(["review", "show", id]);
  f.cfg.review.morningButtons = false;
  for (const { text } of [reply, shown, await f.run(["review", "show", id])]) {
    assert.match(text, /abgeschlossen/);
    assert.match(text, /Sicherheitsprüfung: 1 blockiert/);
    assert.doesNotMatch(text, /1 neue Notiz|approve|quickapply|Bitte prüfen|Vorschau/);
  }
  const explanation = (await f.run(["review", "explain", id])).text;
  assert.match(explanation, /Paket ist abgeschlossen/i);
  assert.match(explanation, /Offen: 0/);
  assert.match(explanation, /Sicherheitsblockaden: 1/);
  assert.doesNotMatch(explanation, /Offene Vorschläge/);
  const path = join(f.vaultPath, "plur1bus", "review-bundles", id);
  const markdown = readFileSync(path + ".md", "utf8");
  assert.match(markdown, /## User Action Checklist\s+This review bundle is closed/i);
  assert.match(markdown, /Safety blocks: 1/);
  assert.doesNotMatch(markdown, /Status: pending|\[ \]|\/plur1bus review|Apply Instructions/);
  assert.equal(JSON.parse(readFileSync(path + ".items.json", "utf8")).items[0].status, "pending");
  assert.deepEqual(f.record(), before);
  assert.equal(f.messages.length, 0);
});

for (const enabled of [true, false]) {
  for (const mixed of [true, false]) test("quickapply processes existing hygiene, mixed=" + mixed + ", buttons=" + enabled, async () => {
    const f = fixture({ enabled });
    // Older hygiene-only packages predate automatic closure at preparation.
    if (!mixed) f.cfg.review.morningButtons = false;
    await f.run(["review", "prepare"], { proposals: mixed ? [proposal("medium"), task()] : [] });
    f.cfg.review.morningButtons = enabled;
    if (mixed) await f.run(["review", "approve", f.record().items[1].id]);
    const before = f.record();
    assert.ok(before.hygieneItems.some(item => item.status === "pending"));
    await f.run(["review", "quickapply", before.bundle.bundleId]);
    assert.ok(f.record().hygieneItems.every(item => item.status === "applied"));
    assert.deepEqual(f.record().items, before.items);
    assert.equal(f.record().bundle.status, mixed ? "pending_user_review" : "reviewed");
    assert.equal(f.writes.length, 0);
  });

  test("all implicit commands use the newest creation, even after closure, buttons=" + enabled, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
    const f = fixture({ enabled, fail: true });
    await f.morning([proposal("medium"), proposal("low")]);
    const old = f.latest();
    t.mock.timers.tick(day);
    await f.morning(["one", "two", "three", "four"].map(text => proposal("low", { text, reason: text })));
    const current = f.latest();
    const [one, two, three] = f.record().items;
    await f.run(["review", "approve", old, "all"]);
    const prior = () => loadOwnedReviewBundle({ policy: f.policy, bundleId: old });
    const before = prior();
    assert.match((await f.run(["review", "show"])).text, /Alle mit niedrigem Risiko/);
    assert.ok((await f.run(["review", "explain"])).text.includes(current));
    await f.run(["review", "reject", one.id]);
    await f.run(["review", "snooze", two.id]);
    await f.run(["review", "approve", three.id]);
    await f.run(["review", "apply"]);
    assert.deepEqual(f.writes.map(w => w.text), ["three"]);
    await f.run(["review", "quickapply"]);
    assert.deepEqual(f.writes.map(w => w.text), ["three", "four"]);
    assert.equal(f.record().bundle.status, "reviewed");
    for (const action of ["approve", "reject", "snooze", "apply", "quickapply"]) {
      assert.match((await f.run(["review", action])).text, /abgeschlossen/);
    }
    assert.ok((await f.run(["review", "explain"])).text.includes(current));
    assert.match((await f.run(["review", "show"])).text, /abgeschlossen/);
    assert.deepEqual(prior(), before);
  });

  test("invalid creation date uses file time and quickapply never searches backwards, buttons=" + enabled, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2001, 0, 1) });
    const f = fixture({ enabled, fail: true });
    await f.morning();
    t.mock.timers.tick(day);
    await f.morning([proposal("medium")]);
    const id = f.latest();
    updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(r) {
      r.bundle.createdAt = "invalid";
      r.createdAt = "1970-01-01";
      return r;
    } });
    assert.equal(f.latest(), id);
    assert.match((await f.run(["review", "show"])).text, /1× mittel/);
    await f.run(["review", "quickapply"]);
    assert.equal(f.writes.length, 0);
  });

  test("age alone never blocks approval, apply or quickapply, buttons=" + enabled, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
    const f = fixture({ enabled });
    await f.morning([proposal("low"), proposal("medium")]);
    const id = f.latest();
    t.mock.timers.tick(10 * day);
    await f.run(["review", "approve", id, f.record().items[1].id]);
    await f.run(["review", "quickapply"]);
    await f.run(["review", "apply", id]);
    assert.deepEqual(f.writes.map(w => w.text), ["private low", "private medium"]);
  });

  for (const status of ["expired", "reviewed"]) test(status + " refuses all edits with a reason, buttons=" + enabled, async () => {
    const f = fixture({ enabled });
    await f.morning();
    const id = f.latest();
    updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(r) { r.bundle.status = status; return r; } });
    const before = f.record();
    const shown = (await f.run(["review", "show", id])).text;
    assert.match(shown, status === "expired" ? /verfallen|abgelaufen/i : /abgeschlossen/i);
    assert.doesNotMatch(shown, /1 neue Notiz|quickapply/);
    const explanation = (await f.run(["review", "explain", id])).text;
    assert.match(explanation, status === "expired" ? /abgelaufen/i : /abgeschlossen/i);
    assert.match(explanation, /Offen: 0/);
    assert.doesNotMatch(explanation, /Offene Vorschläge|private low/);
    for (const action of ["approve", "apply", "quickapply", "reject", "snooze"]) {
      const result = await f.run(["review", action, id, "all"]);
      assert.deepEqual(f.record(), before);
      assert.match(result.text, status === "expired" ? /verfallen|abgelaufen/i : /abgeschlossen/i);
    }
    assert.equal(f.writes.length, 0);
  });

  test("approved tasks survive rejection of the last other proposal until apply, buttons=" + enabled, async () => {
    const f = fixture({ enabled });
    await f.morning([task(), proposal("medium")]);
    const [todo, other] = f.record().items;
    const id = f.latest();
    await f.run(["review", "approve", id, todo.id]);
    await f.run(["review", "reject", id, other.id]);
    assert.equal(f.record().bundle.status, "pending_user_review");
    const { text } = await f.run(["review", "quickapply", id]);
    assert.match(text, /1 genehmigte Aktion/);
    assert.ok(text.includes("/plur1bus review apply " + id));
    assert.doesNotMatch(text, /Nichts zu tun|gespeichert/);
    assert.equal(f.record().items[0].status, "approved");
    await f.run(["review", "apply"]);
    assert.equal(f.record().items[0].status, "applied");
    assert.equal(f.record().bundle.status, "reviewed");
  });

  test("quickapply reports the approved task after importing its note, buttons=" + enabled, async () => {
    const f = fixture({ enabled });
    writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
    await f.morning([]);
    const id = f.latest();
    const todo = f.record().items.find(item => item.type === "task_suggestion");
    await f.run(["review", "approve", id, todo.id]);
    const { text } = await f.run(["review", "quickapply", id]);
    assert.match(text, /1 Eintrag gespeichert/);
    assert.match(text, /1 genehmigte Aktion wartet auf Ausführung/);
    assert.ok(text.includes("/plur1bus review apply " + id));
    assert.doesNotMatch(text, /Vorschlag wartet|Vorschläge warten/);
    assert.deepEqual(f.record().items.map(i => [i.type, i.status]), [
      ["task_suggestion", "approved"], ["note_import_candidate", "applied"],
    ]);
    assert.equal(f.writes.length, 1);
  });

  test("V5-2 a pre-existing approval cannot turn a blocked task into an executable action, buttons=" + enabled, async () => {
    const f = fixture({ enabled });
    await f.morning([{ ...task(), action: "entire vault" }, proposal("medium")]);
    const [todo] = f.record().items;
    updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(record) {
      record.items[0].status = "approved";
      return record;
    } });
    const { text } = await f.run(["review", "quickapply", f.latest(), todo.id]);
    assert.match(text, /1 Eintrag blockiert/);
    assert.doesNotMatch(text, /genehmigte Aktion|review apply|gespeichert/);
    assert.equal(f.record().items[0].status, "approved");
    const other = f.record().items[1];
    await f.run(["review", "approve", f.latest(), other.id]);
    assert.doesNotMatch((await f.run(["review", "backlog"])).text, /review apply/);
    const next = await f.run(["review", "quickapply", f.latest(), todo.id]);
    assert.ok(next.text.includes("review apply " + f.latest() + " --items " + other.id), next.text);
  });
}

test("evening backlog uses authoritative pending bundles and excludes blocked proposals", async () => {
  const f = fixture({ agentId: "main" });
  for (const status of ["reviewed", "expired"]) {
    await f.morning();
    updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(r) { r.bundle.status = status; return r; } });
  }
  await f.morning([proposal("medium"), broadImport()]);
  const result = runEveningDeepReview(f.context.config, {
    agentId: "main", workspaceKey: f.policy.workspaceIdentity, mutationPolicy: f.policy, records: [],
  });
  assert.deepEqual(result.pendingBundles, [f.latest()]);
  assert.equal(result.pendingItems, 1);
});

test("English quickapply counts unexecuted approvals once alongside a safety block", async () => {
  const f = fixture();
  f.context.commandCtx.lang = "en";
  await f.morning([task(), proposal("medium"), broadImport()]);
  const [todo, note] = f.record().items;
  for (const id of [todo.id, note.id]) await f.run(["review", "approve", f.latest(), id]);
  const { text } = await f.run(["review", "quickapply"]);
  assert.match(text, /2 approved actions/);
  assert.match(text, /1 entry blocked/);
  assert.doesNotMatch(text, /proposal waiting|Nothing to do/);
  assert.equal(f.writes.length, 0);
});

test("buttons off scoped quickapply leaves a low-risk approval without a higher risk label", async () => {
  const f = fixture({ enabled: false });
  for (const name of ["one.md", "two.md"]) writeFileSync(join(f.vaultPath, name), "Note " + name);
  await f.morning([]);
  const [a, b] = f.record().items;
  await f.run(["review", "approve", f.latest(), a.id]);
  const { text } = await f.run(["review", "quickapply", f.latest(), b.id]);
  assert.match(text, /1 Eintrag gespeichert/);
  assert.match(text, /1 Vorschlag wartet/);
  assert.doesNotMatch(text, /mittleres|hohes|genehmigte Aktion/);
  assert.deepEqual(f.record().items.map(i => i.status), ["approved", "applied"]);
  assert.equal(f.writes.length, 1);
  const shown = await f.run(["review", "show"]);
  assert.match(shown.text, /📋 1 neue Notiz\n/);
  assert.match(shown.text, /Alle mit niedrigem Risiko/);
});

test("buttons off quickapply counts a pending safety block separately from higher risks", async () => {
  const f = fixture({ enabled: false });
  await f.morning([broadImport()]);
  const { text } = await f.run(["review", "quickapply"]);
  assert.match(text, /1 Eintrag blockiert/);
  assert.doesNotMatch(text, /wartet|Risiko/);
  assert.equal(f.record().items[0].status, "pending");
  assert.equal(f.writes.length, 0);
});

test("buttons off retains the German command summary and attributes approval to the owner", async () => {
  const f = fixture({ enabled: false });
  f.context.commandCtx.lang = "en";
  await f.morning([proposal("low"), proposal("medium")]);
  const result = await f.run(["review", "quickapply"]);
  assert.equal(result.text, "✅ 1 Eintrag gespeichert\nPflegeeinträge: 1\n⏳ 1 Vorschlag wartet noch (mittleres/hohes Risiko)\n→ /plur1bus review show " + f.latest() + " für Details");
  assert.equal(f.record().items[0].approvalMetadata.approvedBy, f.c.userPrincipal);
});

test("buttons off implicit apply does not search older bundles for approvals", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
  const f = fixture({ enabled: false });
  await f.morning();
  const old = f.latest();
  await f.run(["review", "approve", old, "all"]);
  t.mock.timers.tick(day);
  await f.morning([proposal("medium")]);
  await f.run(["review", "apply"]);
  assert.equal(f.writes.length, 0);
  await f.run(["review", "apply", old]);
  assert.equal(f.writes.length, 1);
});

test("buttons off uses --items before the positional selector and keeps normal auto-apply", async () => {
  const f = fixture({ enabled: false });
  await f.morning([proposal("low"), task(), proposal("medium")]);
  const [note, todo, other] = f.record().items;
  await f.run(["review", "quickapply", todo.id, "--items", note.id]);
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "pending", "pending"]);
  await f.run(["review", "approve", other.id]);
  await autoApproveAndApplyLowRisk({ ...f.context.config, autoApplyLowRisk: true }, f.latest(), {
    mutationPolicy: f.policy, memoryStore: f.context.memoryStore, morningButtons: false,
  });
  assert.deepEqual(f.writes.map(w => w.text), ["private low", "private medium"]);
  assert.equal(f.record().bundle.status, "reviewed");
});

test("buttons off closes a pending bundle of already processed items on approve", async () => {
  const f = fixture({ enabled: false });
  await f.morning();
  await f.run(["review", "quickapply"]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(r) {
    r.bundle.status = "pending_user_review";
    return r;
  } });
  await f.run(["review", "approve"]);
  assert.equal(f.record().bundle.status, "reviewed");
  assert.equal(f.writes.length, 1);
});


for (const channel of ["telegram", "discord"]) test("expiry retires " + channel + " references and releases approved sources", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16) });
  const f = fixture({ channel });
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  await f.morning([]);
  await f.run(["review", "approve", "all"]);
  assert.equal(tickets(f).length, 1);
  t.mock.timers.tick(8 * day);
  assert.equal(expireStaleBundles({}, { mutationPolicy: f.policy }).expired, 1);
  assert.deepEqual(tickets(f), []);
  assert.ok(f.record().items.every(i => i.status === "expired" && i.expiredReason));
  assert.equal(f.writes.length, 0);
  await f.morning([]);
  assert.deepEqual(f.record().items.map(i => i.status), ["pending", "pending"]);
});

for (const enabled of [false, true]) test("source snooze survives bundle closure until the exact deadline, buttons=" + enabled, async t => {
  const start = Date.UTC(2026, 11, 16);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const f = fixture({ enabled });
  const file = join(f.vaultPath, "note.md");
  writeFileSync(file, "Original");
  await f.morning([]);
  await f.run(["review", "snooze", "all", "--until", new Date(start + 2 * day).toISOString()]);
  assert.equal(f.record().bundle.status, "reviewed");
  writeFileSync(file, "- [ ] Changed content");
  writeFileSync(join(f.vaultPath, "other.md"), "Other");
  t.mock.timers.tick(day);
  await f.morning([proposal("low", { sourcePath: "note.md" })]);
  assert.deepEqual(f.record().items.map(i => i.target), ["other.md"]);
  t.mock.timers.tick(day);
  await f.morning([]);
  assert.deepEqual(f.record().items.filter(i => i.target === "note.md").map(i => i.type),
    ["task_suggestion", "note_import_candidate"]);
});

const tombstoneStore = () => ({ details: { action: "tombstone_blocked", id: "forgotten-id" } });

for (const enabled of [false, true]) test("tombstone receipts block imports in commands and automatic counts, buttons=" + enabled, async () => {
  const f = fixture({ enabled, autoApplyLowRisk: true });
  f.context.memoryStore = tombstoneStore;
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  const result = await runMorningReview(f.context.config, {
    agentId, mutationPolicy: f.policy, memoryStore: tombstoneStore, morningButtons: enabled,
  });
  assert.equal(result.autoApply.autoApplied, 1);
  assert.deepEqual(result.autoApply.writes, { tasks: 1, memories: 0 });
  assert.equal(result.autoApply.blocked[0].reason, "tombstone_blocked");
  assert.doesNotMatch(reviewBundleSummary(result), /ins Gedächtnis übernommen/);
  assert.match(reviewBundleSummary(result), /Löschschutz/);
  for (const action of ["quickapply", "apply"]) {
    await f.morning([]);
    if (action === "apply") await f.run(["review", "approve", "all"]);
    const { text } = await f.run(["review", action]);
    assert.match(text, /tombstone_blocked/);
    assert.match(text, action === "apply" ? /Übernommen: 0\nBlockiert: 1/ : /1 Eintrag blockiert/);
    assert.doesNotMatch(text, /gespeichert|forgotten-id/);
    const item = f.record().items.find(i => i.type === "note_import_candidate");
    assert.equal(item.status, "blocked");
    assert.equal(item.blockedReason, "tombstone_blocked");
    assert.ok(!item.appliedMemoryId && !item.appliedAt);
    assert.match((await f.run(["review", "show"])).text, /Löschschutz/);
    assert.match((await f.run(["review", "explain"])).text, /Ins Gedächtnis geschrieben: 0/);
  }
});

test("a single morning acceptance explains a tombstone block", async () => {
  const f = fixture();
  f.context.memoryStore = tombstoneStore;
  await f.morning();
  await f.tap(f.messages[0], 1);
  assert.match((await f.tap(f.messages[1])).text, /Löschschutz/);
  assert.equal(f.record().items[0].status, "blocked");
});

for (const enabled of [false, true]) test("show distinguishes applied notes and tasks from the remaining proposal, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  await f.morning([task(), proposal("low"), proposal("medium")]);
  await f.run(["review", "quickapply"]);
  const { text } = await f.run(["review", "show"]);
  assert.match(text, /verarbeitet \(2\).*1 ins Gedächtnis übernommen.*1 für die Aufgabenliste/);
  assert.match(text, /1 neue Notiz/);
  assert.doesNotMatch(text, /noch nichts übernommen|automatisch übernommen/);
  f.context.commandCtx.lang = "en";
  assert.match((await f.run(["review", "show"])).text, /1 saved to memory.*1 for the task list/);
});

for (const enabled of [false, true]) test("evening quickapply points only to eligible work in the newest bundle, buttons=" + enabled, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16) });
  const f = fixture({ enabled, agentId: "main" });
  const summary = () => eveningReviewSummary(runEveningDeepReview(f.context.config, {
    agentId: "main", workspaceKey: f.policy.workspaceIdentity, mutationPolicy: f.policy, records: [], morningButtons: enabled,
  }));
  assert.doesNotMatch(summary(), /quickapply/);
  await f.morning();
  assert.ok(summary().includes("/plur1bus review quickapply " + f.latest()));
  t.mock.timers.tick(day);
  await f.morning([proposal("medium"), proposal("low", { action: "entire vault" })]);
  assert.doesNotMatch(summary(), /quickapply/);
  await f.run(["review", "reject", "all"]);
  assert.doesNotMatch(summary(), /quickapply/);
  t.mock.timers.tick(8 * day);
  expireStaleBundles({}, { mutationPolicy: f.policy });
  assert.doesNotMatch(summary(), /quickapply/);
});

for (const enabled of [true, false]) test("bulk decisions preserve earlier choices and higher risks require one ID, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  await f.morning(["low", "low", "low", "medium", "high", "critical", "low"].map((risk, i) =>
    proposal(risk, { text: "private " + i, reason: "proposal " + i })));
  const [yes, no, later, medium, high, critical, low] = f.record().items;
  await f.run(["review", "approve", yes.id]);
  await f.run(["review", "reject", no.id]);
  await f.run(["review", "snooze", later.id, "--until", "2099-01-01"]);
  const previous = f.record().items.slice(0, 3);
  await f.run(["review", "approve", medium.id + "," + high.id]);
  await f.run(["review", "approve", "all"]);
  assert.deepEqual(f.record().items.map(i => i.status), ["approved", "rejected", "snoozed", "pending", "pending", "pending", "approved"]);
  await f.run(["review", "reject", "low-risk"]);
  await f.run(["review", "snooze", "all"]);
  assert.deepEqual(f.record().items.slice(0, 3), previous);
  for (const item of [medium, high, critical]) await f.run(["review", "approve", item.id]);
  await f.run(["review", "apply", "--items", medium.id]);
  assert.deepEqual(f.writes.map(w => w.text), ["private 3"]);
  await f.run(["review", "apply", low.id]);
  assert.deepEqual(f.writes.map(w => w.text), ["private 3", "private 6"]);
  assert.equal(f.record().items[3].approvalMetadata.approvedBy, f.c.userPrincipal);
  const audit = readFileSync(join(f.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8");
  assert.doesNotMatch(audit, /private|proposal/);
  const rows = audit.trim().split("\n").map(line => JSON.parse(line));
  for (const action of ["approve", "reject", "snooze", "apply"]) {
    assert.ok(rows.some(row => row.event === "obsidian.review." + action));
  }
  assert.ok(rows.every(row => row.actorId === f.c.userPrincipal && row.count === row.itemIds.length));
  assert.deepEqual(rows.at(-1).itemIds, [low.id]);
  await f.run(["review", "apply"]);
  assert.equal(f.writes.length, 5);
});

test("apply cannot execute a higher-risk bulk approval, including on an older bundle", async () => {
  const f = fixture();
  await f.morning([proposal("medium"), proposal("high")]);
  for (const item of f.record().items) await f.run(["review", "approve", item.id]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(record) {
    delete record.bundle.requireIndividualRiskApproval;
    record.items[0].approvalMetadata.selection = "bulk";
    delete record.items[1].approvalMetadata.selection;
    return record;
  } });
  await f.run(["review", "apply"]);
  assert.deepEqual(f.writes.map(w => w.text), ["private high"]);
});

test("explicit --items controls quickapply and is rejected on unsupported commands", async () => {
  const f = fixture();
  await f.morning([proposal("low"), task()]);
  const id = f.record().items[0].id;
  await f.run(["review", "quickapply", "--items", id]);
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "pending"]);
  for (const tokens of [["review", "show"], ["review", "prepare"], ["review", "explain"], ["morning-review"]]) {
    assert.match((await f.run([...tokens, "--items", id])).text, /--items ist leer oder für diesen Befehl nicht erlaubt/);
  }
});

test("failed protected re-read cannot confirm a decision or count an expiry", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning();
  const id = f.latest();
  const original = fs.readFileSync;
  const mock = t.mock.method(fs, "readFileSync", function (file, ...args) {
    if (String(file).endsWith(id + ".json") && new Error().stack.includes("updateLockedBundle")) {
      throw new Error("unreadable during save");
    }
    return original(file, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.match((await f.run(["review", "reject", id, "all"])).text, /Cannot save protected/);
    await assert.rejects(async () => expireStaleBundles({}, { mutationPolicy: f.policy, now: Date.now() + 8 * day }),
      /Cannot expire protected/);
    assert.equal(f.record().bundle.status, "pending_user_review");
    assert.equal(f.record().items[0].status, "pending");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const enabled of [true, false]) test("disabled reviews stop before collection, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  const config = { ...f.context.config, morningReview: { enabled: false }, eveningReview: { enabled: false } };
  for (const command of ["morning-review", "evening-review", "evening-deep-review"]) {
    const reply = await f.run([command], { config, loadRecords: assert.fail });
    assert.deepEqual(reply.reviewRun, { ok: false, code: "review_disabled" });
  }
  assert.equal((await runMorningReview(config)).error, "review_disabled");
  assert.equal(runEveningDeepReview(config).error, "review_disabled");
  assert.deepEqual(readdirSync(f.vaultPath), []);
  assert.equal(f.latest(), "");
});

test("evening accepts a custom confirmed owner and rejects a different workspace or agent", async () => {
  const f = fixture();
  const options = { agentId, workspaceKey: f.policy.workspaceIdentity, mutationPolicy: f.policy, records: [] };
  assert.equal(runEveningDeepReview(f.context.config, options).ok, true);
  assert.equal((await f.run(["evening-review"])).reviewRun.ok, true);
  for (const mismatch of [{ workspaceKey: "other" }, { agentId: "other" }, { agentId: "main", workspaceKey: "main" }]) {
    assert.equal(runEveningDeepReview(f.context.config, { ...options, ...mismatch }).error, "workspace_agent_mismatch");
  }
});

for (const enabled of [false, true]) test("protected backlog reaches show, morning and both evening views, buttons=" + enabled, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16) });
  const f = fixture({ enabled });
  await f.morning([task(), proposal("medium")]);
  const first = f.latest();
  const [todo, note] = f.record().items;
  await f.run(["review", "approve", todo.id]);
  await f.run(["review", "reject", note.id]);
  const apply = "/plur1bus review apply " + first;
  assert.ok((await f.run(["review", "show"])).text.includes(apply));
  t.mock.timers.tick(day);
  await f.morning([proposal("medium")]);
  const second = f.latest();
  const show = "/plur1bus review show " + second;
  t.mock.timers.tick(day);
  const reply = await f.morning();
  const latest = f.latest();
  const morning = enabled ? f.messages.at(-1).text : reply.text;
  await f.run(["review", "reject", "all"]);
  const evening = runEveningDeepReview(f.context.config, { agentId, workspaceKey: f.policy.workspaceIdentity,
    mutationPolicy: f.policy, morningButtons: enabled, records: [] });
  assert.equal(evening.pendingItems, 2);
  assert.deepEqual(new Set(evening.pendingBundles), new Set([first, second]));
  for (const text of [morning, (await f.run(["review", "show"])).text, eveningReviewSummary(evening), evening.artifact.content]) {
    assert.ok(text.includes(apply), text);
    assert.ok(text.includes(show), text);
    assert.doesNotMatch(text, /\/plur1bus_/);
  }
  assert.equal(f.latest(), latest);
  await f.run(["review", "apply", first]);
  await f.run(["review", "reject", second, "all"]);
  const closed = (await f.run(["evening-review"])).text;
  assert.ok(!closed.includes(first) && !closed.includes(second) && !closed.includes(latest));
});

for (const cooldownMs of [0, 60000]) test("R11-G4 slow scan rechecks snoozes and the newer card, cooldown=" + cooldownMs, async t => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  const path = join(f.vaultPath, "note.md");
  writeFileSync(path, "Note");
  await f.morning([]);
  const first = f.latest();
  const reading = Promise.withResolvers(), resume = Promise.withResolvers();
  const read = fs.readFile;
  let pause = true;
  const mock = t.mock.method(fs, "readFile", async (...args) => {
    if (args[0] === path && pause) {
      pause = false;
      reading.resolve();
      await resume.promise;
    }
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    f.context.config.bundleCooldownMs = cooldownMs;
    const slow = f.morning([proposal("medium")]);
    await reading.promise;
    await f.run(["review", "snooze", first, "all", "--until", "2099-01-01"]);
    await f.morning();
    const newer = f.latest();
    const cooldown = join(partition(f), "current-review.json");
    const before = readFileSync(cooldown, "utf8");
    resume.resolve();
    await slow;
    assert.equal(f.latest(), newer);
    assert.equal(readFileSync(cooldown, "utf8"), before);
    const older = listOwnedReviewBundles({ policy: f.policy }).find(r => ![first, newer].includes(r.bundleId));
    if (cooldownMs) assert.equal(older, undefined);
    else assert.deepEqual(older.items.map(i => i.type), ["memory_promotion"]);
    assert.equal(f.messages.length, 2);
    assert.match((await f.tap(f.messages[1])).text, /gespeichert/);
  } finally {
    resume.resolve();
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("80 newer snoozed files leave the next source eligible with the canonical URL", async () => {
  const f = fixture();
  const { utimesSync } = await import("node:fs");
  const oldest = join(f.vaultPath, "old.md");
  writeFileSync(oldest, "Still eligible");
  utimesSync(oldest, 1, 1);
  for (let i = 0; i < 80; i++) writeFileSync(join(f.vaultPath, i + ".md"), "Later " + i);
  await f.morning([]);
  assert.equal(f.record().items.length, 80);
  await f.run(["review", "snooze", "all", "--until", "2099-01-01"]);
  await f.morning([]);
  assert.deepEqual(f.record().items.map(i => i.target), ["old.md"]);
  await f.run(["review", "quickapply"]);
  assert.equal(f.writes[0].sourceUrl, "obsidian://" + f.policy.workspaceIdentity + "/old.md");
});

test("help, checklist and apply hints use the registered command", async () => {
  const f = fixture();
  const help = (await f.run(["review", "show"])).text;
  assert.match(help, /\/plur1bus morning/);
  assert.match(help, /\/plur1bus evening/);
  await f.morning();
  const checklist = readFileSync(join(f.vaultPath, "plur1bus/review-bundles", f.latest() + ".md"), "utf8");
  for (const text of [help, checklist, (await f.run(["review", "apply"])).text]) {
    assert.match(text, /\/plur1bus review (?:show|explain)/);
    assert.doesNotMatch(text, /\/plur1bus_(review|morning|evening)/);
  }
});

for (const enabled of [false, true]) {
  test("reviewed tasks keep source, text and identity across days and detect conflicts, buttons=" + enabled, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16) });
    const f = fixture({ enabled, autoApplyLowRisk: true, fail: true });
    const source = join(f.vaultPath, "note.md");
    const path = join(f.vaultPath, "plur1bus/tasks/task-suggestions.md");
    writeFileSync(source, "# Heading\nContext\n- [ ] Bericht fertigstellen\n- [x] Done\nTODO: Call Pat");
    await f.morning([]);
    const first = readFileSync(path, "utf8");
    assert.match(first, /- \[ \] Bericht fertigstellen .*\n  - Source: note.md/);
    assert.match(first, /- \[ \] Call Pat/);
    assert.doesNotMatch(first, /task-like|Heading|Context|Done/);
    assert.equal(f.record().items[0].applyPreview.payload.text, "Bericht fertigstellen");
    t.mock.timers.tick(day);
    writeFileSync(source, "New context\n- [ ] Bericht fertigstellen\nTODO: Call Pat");
    const repeat = await f.morning([]);
    assert.equal(readFileSync(path, "utf8"), first);
    assert.match(repeat.text, /Duplikate: 2/);
    assert.doesNotMatch(repeat.text, /automatisch übernommen/);
    t.mock.timers.tick(day);
    const edited = first.replace("Bericht fertigstellen", "Manual edit");
    writeFileSync(path, edited);
    const conflict = await f.morning([]);
    assert.equal(readFileSync(path, "utf8"), edited);
    assert.equal(f.record().items[0].status, "blocked");
    assert.equal(f.record().items[0].blockedReason, "managed_block_hash_mismatch");
    assert.doesNotMatch(conflict.text, /automatisch übernommen/);
  });

  test("apply reports only this run, show and explain separate duplicates from hygiene, buttons=" + enabled, async () => {
    const f = fixture({ enabled });
    await f.morning(["first", "duplicate", "last"].map(text => proposal("low", { text, reason: text })));
    const [first, duplicate, last] = f.record().items;
    const store = f.context.memoryStore;
    f.context.memoryStore = input => input.payload.text === "duplicate"
      ? { details: { action: "duplicate", id: "existing" } } : store(input);
    await f.run(["review", "approve", "all"]);
    const one = (await f.run(["review", "apply", first.id])).text;
    assert.match(one, /Ins Gedächtnis geschrieben: 1/);
    assert.match(one, /Pflegeeinträge: 1/);
    const two = (await f.run(["review", "quickapply", duplicate.id])).text;
    assert.match(two, /Duplikate: 1/);
    assert.doesNotMatch(two, /gespeichert|Pflegeeinträge/);
    const three = (await f.run(["review", "apply", last.id])).text;
    assert.match(three, /Ins Gedächtnis geschrieben: 1/);
    assert.match(three, /Duplikate: 0/);
    assert.match(three, /Pflegeeinträge: 0/);
    assert.doesNotMatch(three, /first|existing/);
    const show = (await f.run(["review", "show"])).text;
    assert.match(show, /Duplikate: 1/);
    assert.match(show, /2 ins Gedächtnis/);
    const explain = (await f.run(["review", "explain"])).text;
    assert.match(explain, /Ins Gedächtnis geschrieben: 2/);
    assert.match(explain, /Duplikate: 1/);
    assert.match(explain, /Pflegeeinträge: 1/);
  });
}

test("task text is validated against the approved payload before writing", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Original");
  await f.morning([]);
  const id = f.record().items[0].id;
  await f.run(["review", "approve", id]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(record) {
    record.items[0].applyPreview.payload.text = "Altered";
    return record;
  } });
  assert.match((await f.run(["review", "apply", id])).text, /Blockiert: 1/);
  assert.equal(existsSync(join(f.vaultPath, "plur1bus/tasks/task-suggestions.md")), false);
});

test("Discord linked peer gets a content-free diagnostic before an unreachable offer is queued", async () => {
  const f = fixture({ channel: "discord" });
  const session = { dmScope: "per-account-channel-peer", identityLinks: { privateAlias: ["discord:42"] } };
  f.host.capabilities.reviewTransport = createReviewQuestions({ api: { config: { session } }, host: f.host, cfg: f.cfg });
  assert.match((await f.morning()).text, /quickapply/);
  assert.equal(existsSync(ticketDir(f)), false);
  assert.match(f.warnings.join(" "), /identityLinks/);
  assert.doesNotMatch(f.warnings.join(" "), /privateAlias|42/);
  session.identityLinks.privateAlias = ["discord:77"];
  await f.morning();
  assert.equal(tickets(f).length, 1);
});

test("Telegram morning card can be used before its send receipt", async () => {
  const f = fixture();
  let card;
  f.host.capabilities.reviewTransport.owner = () => ({ memoryCtx: f.c, async send(m) {
    card = m;
    await f.tap(m);
    return true;
  } });
  await f.morning();
  assert.equal(f.writes.length, 1);
  assert.match((await f.tap(card)).text, stale);
  assert.equal(f.writes.length, 1);
});

for (const enabled of [true, false]) test("failed automatic task write preserves approval and reports protected state, buttons=" + enabled, async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture({ autoApplyLowRisk: true, enabled });
  const taskFiles = spellings(join(f.vaultPath, "plur1bus", "tasks", "task-suggestions.md"));
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (taskFiles.includes(to)) {
      const err = new Error(`EIO: i/o error, rename '${from}' -> '${to}'`);
      err.code = "EIO";
      throw err;
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  let reply;
  try {
    reply = await f.morning([task()], { logger: f.host.logger });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(f.record().items[0].status, "approved");
  assert.deepEqual(reply.reviewRun, { ok: false, code: "auto_apply_failed" });
  assert.ok(reply.text.includes("/plur1bus review apply " + f.latest()), reply.text);
  assert.doesNotMatch(reply.text, /automatisch übernommen|quickapply/);
  assert.equal(f.messages.length, 0);
  assert.equal(f.writes.length, 0);
  assert.ok(f.warnings.some(line => line.includes(f.latest())));
  assert.doesNotMatch(f.warnings.join(" "), /task-suggestions|private|EIO|EISDIR/);
});

function partition(f) {
  return join(f.baseDbPath, ".plur1bus-authority", "obsidian-review", f.policy.agentId,
    workspacePoolKey(f.policy.workspaceIdentity));
}
const protectedPath = (f, id) => join(partition(f), "bundles", id + ".json");

test("T3-1 a crash after the protected commit cannot leave the previous card actionable", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning();
  const old = f.latest();
  const pointer = join(partition(f), "current-review.json");
  const rename = fs.renameSync, pointers = spellings(pointer);
  let interrupted = 0;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (pointers.includes(to)) {
      interrupted++;
      throw new Error("interrupted");
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await f.morning([proposal("medium")]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(interrupted > 0);
  assert.notEqual(f.latest(), old);
  assert.equal(morningReferenceLive(f.baseDbPath, f.c, { bundleId: old }), false);
  assert.match((await f.tap(f.messages[0])).text, stale);
  assert.equal(f.writes.length, 0);
  assert.equal(JSON.parse(readFileSync(pointer)).bundleId, f.latest());
});

test("a click during a pointer read failure leaves the same card usable once after restart", async () => {
  const f = fixture();
  await f.morning();
  const [card] = f.messages;
  const pointer = join(partition(f), "current-review.json");
  const saved = readFileSync(pointer);
  const original = tickets(f);
  writeFileSync(pointer, "{");
  assert.match((await f.tap(card)).text, stale);
  assert.equal(f.writes.length, 0);
  assert.deepEqual(tickets(f), original);
  writeFileSync(pointer, saved);
  await Promise.all([f.tap(card), f.tap(card)]);
  assert.match((await f.tap(card)).text, stale);
  assert.equal(f.writes.length, 1);
});

test("U3-13 T3-15 pointer failure after a deadline extension preserves the usable ticket", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
  const f = fixture();
  f.context.config.staleBundleMaxAgeDays = 1;
  await f.morning();
  f.context.config.staleBundleMaxAgeDays = 7;
  t.mock.timers.tick(2 * day);
  const pointer = join(partition(f), "current-review.json");
  const saved = readFileSync(pointer);
  writeFileSync(pointer, "{");
  await f.restart().expire(f.c);
  assert.equal(readdirSync(ticketDir(f)).length, 1);
  assert.equal(isCurrentReviewBundle(f.policy, JSON.parse(saved).bundleId), false);
  writeFileSync(pointer, saved);
  await f.tap(f.messages[0]);
  assert.equal(f.writes.length, 1);
});

test("R11-W14 an unreadable latest bundle prevents implicit writes and unsafe new proposals", async () => {
  const f = fixture();
  await f.morning();
  await f.morning([proposal("medium")]);
  const path = protectedPath(f, f.latest());
  const saved = readFileSync(path);
  writeFileSync(path, "{");
  await f.run(["review", "quickapply"]);
  assert.equal(f.writes.length, 0);
  assert.equal((await f.morning()).reviewRun.ok, false);
  writeFileSync(path, saved);
  assert.equal(listOwnedReviewBundles({ policy: f.policy }).length, 2);
});

test("R11-W13 editing an invalid date keeps its original fallback rank below the active card", async () => {
  const { utimesSync } = await import("node:fs");
  const f = fixture();
  await f.morning();
  const old = f.latest();
  const path = protectedPath(f, old);
  const data = JSON.parse(readFileSync(path));
  data.bundle.bundle.createdAt = "invalid";
  writeFileSync(path, JSON.stringify(data));
  utimesSync(path, 1, 1);
  await f.morning();
  const current = f.latest();
  await f.run(["review", "reject", old, "all"]);
  assert.equal(f.latest(), current);
  await f.tap(f.messages.at(-1));
  assert.equal(f.writes.length, 1);
});

for (const date of ["0", "2025-02-29T00:00:00.000Z"]) test("T3-17 no expiry for " + date, async () => {
  const f = fixture();
  await f.morning();
  updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(r) {
    r.bundle.createdAt = date;
    return r;
  } });
  assert.equal(expireStaleBundles({}, { mutationPolicy: f.policy, now: Date.UTC(2030, 0, 1) }).expired, 0);
});

test("T3-11 preparation cannot overwrite an existing closed ID", async () => {
  const f = fixture();
  await f.morning();
  await f.run(["review", "reject", "all"]);
  const before = f.record();
  await assert.rejects(prepareReviewBundle(f.context.config, {
    agentId, mutationPolicy: f.policy, bundleId: f.latest(), proposals: [task()],
  }), /already exists/);
  assert.deepEqual(f.record(), before);
});

test("T3-8 cooldown counts from publication after a long scan", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16) });
  const f = fixture();
  f.context.config.bundleCooldownMs = 1000;
  const first = f.morning();
  t.mock.timers.tick(2000);
  await first;
  await f.morning();
  assert.equal(listOwnedReviewBundles({ policy: f.policy }).length, 1);
  t.mock.timers.tick(1000);
  await f.morning();
  assert.equal(listOwnedReviewBundles({ policy: f.policy }).length, 2);
});

test("T3-9 cooldown is private to the agent in a shared vault", async () => {
  const f = fixture();
  const other = fixture({ agentId: "other" });
  f.context.config.bundleCooldownMs = 60000;
  await f.morning();
  const policy = parseObsidianCommandPlan(["review", "prepare"], {
    ...other.context, baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true,
  }).mutationPolicy;
  const result = await prepareReviewBundle(f.context.config, { agentId: "other", mutationPolicy: policy });
  assert.equal(result.status, "prepared");
});

test("T3-12 a snooze during the proposal scan frees all 80 slots for the remaining source", async t => {
  const { utimesSync } = await import("node:fs");
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  const oldest = join(f.vaultPath, "old.md");
  writeFileSync(oldest, "Still eligible");
  utimesSync(oldest, 1, 1);
  for (let i = 0; i < 80; i++) writeFileSync(join(f.vaultPath, i + ".md"), "Later " + i);
  await f.morning([]);
  const first = f.latest();
  const read = fs.readFile;
  let changed = false;
  const mock = t.mock.method(fs, "readFile", async (...args) => {
    if (!changed && new Error().stack.includes("collectProposalInputs")) {
      changed = true;
      await f.run(["review", "snooze", first, "all", "--until", "2099-01-01"]);
    }
    return read(...args);
  });
  syncBuiltinESMExports();
  try {
    await f.morning([]);
    assert.ok(changed);
    assert.deepEqual(f.record().items.map(i => i.target), ["old.md"]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const tokens of [["review", "prepare"], ["weekly"]]) test("T3-13/T5-9 " + tokens.join(" ") + " closes a hygiene-only review when buttons are enabled", async () => {
  const f = fixture();
  await f.run(tokens);
  assert.equal(f.record().bundle.status, "reviewed");
  assert.ok(f.record().hygieneItems.every(item => item.status === "applied"));
  assert.deepEqual(f.messages, []);
});

test("T3-14 automatic preparation returns the complete protected result and current counters", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  const result = await runMorningReview(f.context.config, { agentId, mutationPolicy: f.policy, morningButtons: true, proposals: [task()] });
  assert.equal(result.autoApply.writes.tasks, 1);
  assert.equal(result.bundle.status, "reviewed");
  assert.deepEqual(result.hygieneItems, f.record().hygieneItems);
  assert.deepEqual(result.bundle, f.record().bundle);
});

for (const mode of ["listed", "bare", "mixed", "directory", "split"]) test("V3-3 U3-3 T3-2/T3-3 service respects disabled workspace and confirmed review vault " + mode, async t => {
  const f = fixture();
  const { baseDbPath, vaultPath, c } = f;
  const mirror = mode === "directory" ? c.workspaceDir : ["mixed", "split"].includes(mode) ? makeTempDir("mirror-") : vaultPath;
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx: c, vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
  await f.morning();
  updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(r) {
    r.bundle.createdAt = "2024-01-01T00:00:00.000Z";
    return r;
  } });
  const noop = () => {};
  let service;
  plugin.register({
    ...(mode === "split" && { config: { workspaceDir: c.workspaceDir },
      runtime: { agent: { resolveAgentWorkspaceDir: async (config, id) => id === agentId && config.workspaceDir } } }),
    pluginConfig: { baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false },
      obsidianBridge: { enabled: true, mode: "apply", allowWrite: true, dryRun: false, watch: true,
        vaultPath: mode === "listed" ? null : vaultPath,
        workspaces: mode === "bare" ? [] : [{ ...(["directory", "split"].includes(mode) ? {} : { workspace_id: c.workspaceIdentity }), agent_id: agentId, path: mirror }] } },
    resolvePath: p => p, logger: { info: noop, warn: noop, error: noop, debug: noop },
    registerService(s) { if (s.rebuildDashboards) service = s; },
    registerCommand: noop, registerTool: noop, on(event, handler) {
      if (event === "gateway_stop") t.after(() => handler({}));
    },
  });
  const store = createWorkspacePolicyStore({ stateRoot: baseDbPath });
  await store.set({ ...c, enabled: false, expectedRevision: 0, actorId: senderId });
  await service.rebuildDashboards({ lancedbRecords: [] });
  assert.equal(f.record().bundle.status, "pending_user_review");
  await store.set({ ...c, enabled: true, expectedRevision: 1, actorId: senderId });
  await service.rebuildDashboards({ lancedbRecords: [] });
  assert.equal(f.record().bundle.status, "expired");
  if (["mixed", "split"].includes(mode)) assert.deepEqual(readdirSync(mirror), []);
});

function pendingReceipt(f, id) {
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(r) {
    Object.assign(r.items[0], { status: "approved", pendingMemoryId: randomUUID() });
    return r;
  } });
}

test("T3-2 expiry rechecks workspace permission after inspecting a receipt", async () => {
  const f = fixture();
  await f.morning();
  pendingReceipt(f, f.latest());
  let allowed = true;
  const result = await expireStaleBundles({}, { mutationPolicy: f.policy, now: Date.now() + 8 * day,
    canExpire: () => allowed, inspectReviewWrite: async () => { allowed = false; return "missing"; } });
  assert.equal(allowed, false);
  assert.equal(result.expired, 0);
  assert.equal(f.record().bundle.status, "pending_user_review");
});

for (const asyncFailure of [false, true]) test("T3-5 expiry waits for all outstanding work after " + (asyncFailure ? "async" : "sync") + " failure", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning();
  const old = f.latest();
  if (asyncFailure) pendingReceipt(f, old);
  await f.morning();
  pendingReceipt(f, f.latest());
  const first = f.record().items[0].pendingMemoryId;
  const rename = fs.renameSync, oldFiles = spellings(protectedPath(f, old));
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (oldFiles.includes(to)) throw new Error("cannot save");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  const retry = Promise.withResolvers();
  let stopped = false;
  const run = assert.rejects(async () => expireStaleBundles({}, { mutationPolicy: f.policy, now: Date.now() + 8 * day,
    inspectReviewWrite: async item => item.pendingMemoryId === first ? retry.promise : "missing" }), /cannot save/)
    .finally(() => { stopped = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
  } finally {
    retry.resolve("applied");
    await run;
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(f.record().items[0].status, "applied");
});

test("T3-4 a task is durable before a subsequent note embedding fails", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  await f.morning([]);
  let checkpoint;
  await f.run(["review", "quickapply"], { memoryStore() {
    checkpoint = f.record().items[0].status;
    throw new Error("embedding failed");
  } });
  assert.equal(checkpoint, "applied");
  assert.equal(f.record().items[0].status, "applied");
  assert.equal(f.record().items[1].status, "approved");
});

for (const moved of [false, true]) for (const action of ["reject", "snooze", "apply", "expire", "edited", "broken", "read-error", "path-error"]) test("N48-3-1 N47-3-2 N38-3-2 moved=" + moved + " U5-6 U3-7/U3-11 T3-4/T4-14 task receipt after interrupted checkpoint before " + action, async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning([task(), ...["first", "later", "keep"].map(text => proposal("medium", { text, target: text }))]);
  const id = f.latest();
  const file = join(f.vaultPath, "plur1bus/tasks/task-suggestions.md");
  const rename = fs.renameSync, bundleFiles = spellings(protectedPath(f, id));
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (bundleFiles.includes(to) && existsSync(file)) throw new Error("interrupted");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await f.run(["review", "quickapply"]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(f.record().items[0].status, "approved");
  if (moved) {
    assert.equal(f.record().items[0].pendingTask.reviewRoot, "plur1bus");
    if (action === "apply" || action === "expire") {
      updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
        delete record.items[0].pendingTask.reviewRoot;
        return record;
      } });
    }
    f.context.config.reviewRoot = "new";
  }
  if (action === "read-error" || action === "path-error") {
    const method = action === "path-error" ? "realpathSync" : "readFileSync";
    const read = fs[method], files = spellings(file);
    const fault = t.mock.method(fs, method, (path, ...args) => {
      if (files.includes(path)) throw Object.assign(new Error("unavailable"), { code: "EIO" });
      return read(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      const result = await expireStaleBundles(f.context.config, { mutationPolicy: f.policy, now: Date.now() + 8 * day });
      assert.equal(result.errors, 1);
      assert.equal(result.expired, 0);
      assert.ok(f.record().items[0].pendingTask);
    } finally {
      fault.mock.restore();
      syncBuiltinESMExports();
    }
    return;
  }
  if (action === "edited") writeFileSync(file, readFileSync(file, "utf8").replace("[ ]", "[x]"));
  if (action === "broken") writeFileSync(file, readFileSync(file, "utf8").split("<!-- plur1bus:managed:end")[0]);
  const before = readFileSync(file, "utf8");
  if (action === "broken") {
    await f.run(["review", "reject", id, f.record().items[0].id]);
    assert.equal(f.record().items[0].status, "approved");
    assert.ok(f.record().items[0].pendingTask);
  }
  if (["expire", "edited", "broken"].includes(action)) {
    const result = await expireStaleBundles(f.context.config, { mutationPolicy: f.policy, now: Date.now() + 8 * day });
    assert.equal(result.expired, action === "expire" ? 1 : 0);
    assert.equal(result.errors ?? 0, 0);
  } else {
    const [item, other] = f.record().items;
    if (action === "apply") {
      const unselected = await f.run(["review", "apply", id, other.id]);
      assert.match(unselected.text, /Wiederaufgenommen: 0/);
      assert.ok(f.record().items[0].pendingTask);
    }
    const result = await f.run(["review", action, id, item.id, "--until", "2099-01-01"]);
    assert.match(result.text, /Wiederaufgenommen: 1/);
    if (action !== "apply") assert.match(result.text, /Bereits gespeichert: 1/);
    if (action === "apply") {
      assert.match(result.text, /Aufgaben: 0/);
      assert.match((await f.run(["review", "apply", id])).text, /Wiederaufgenommen: 0/);
    }
  }
  const uncertain = ["edited", "broken"].includes(action);
  assert.equal(f.record().items[0].status, uncertain ? "approved" : "applied");
  if (!uncertain) assert.equal(f.record().items[0].recovered, true);
  if (action === "edited") {
    const [changed, other, later, keep] = f.record().items;
    await f.run(["review", "reject", id, other.id]);
    await f.run(["review", "snooze", id, later.id]);
    await f.run(["review", "approve", id, keep.id]);
    const reply = await f.run(["review", "apply", id]);
    assert.deepEqual(f.record().items.map(i => i.status), ["approved", "rejected", "snoozed", "applied"]);
    assert.equal(f.record().bundle.status, "pending_user_review");
    assert.ok(reply.text.includes("review reject " + id + " " + changed.id + " --keep-task"), reply.text);
    await f.run(["review", "reject", id, "all", "--keep-task"]);
    assert.ok(f.record().items[0].pendingTask);
    await f.run(["review", "reject", id, changed.id, "--keep-task"]);
    assert.equal(f.record().items[0].pendingTask, undefined);
    assert.equal(f.record().items[0].status, "rejected");
    assert.equal(f.record().bundle.status, "reviewed");
  }
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(f.writes.length, action === "edited" ? 1 : 0);
});

for (const sub of ["show", "explain"]) test("T3-6 " + sub + " refuses a damaged authority and a foreign shared-vault display", async () => {
  const f = fixture();
  await f.morning();
  const id = f.latest();
  const other = fixture({ agentId: "other" });
  const result = await other.run(["review", sub, id], { config: f.context.config, baseDbPath: f.baseDbPath });
  assert.match(result.text, /not found|nicht gefunden/);
  assert.doesNotMatch(result.text, /private low|quickapply/);
  writeFileSync(protectedPath(f, id), "{");
  assert.match((await f.run(["review", sub, id])).text, /Cannot read protected/);
  assert.equal(f.writes.length, 0);
});

test("T3-6 timestamped legacy views require matching ownership and provide no actions", async () => {
  const f = fixture();
  await f.morning();
  const record = f.record();
  const id = "rb-2023-09-11-1042";
  record.bundle.bundleId = id;
  const path = join(f.vaultPath, "plur1bus/review-bundles", id + ".items.json");
  writeFileSync(path, JSON.stringify(record));
  const shown = (await f.run(["review", "show", id])).text;
  assert.ok(shown.includes(record.items[0].id), shown);
  assert.doesNotMatch(shown, /\/plur1bus review/);
  record.bundle.workspaceKey = "other";
  writeFileSync(path, JSON.stringify(record));
  assert.match((await f.run(["review", "explain", id])).text, /not found|nicht gefunden/);
});

test("R11-W4 buttons off keeps the selected older bundle in explicit show hints", async () => {
  const f = fixture({ enabled: false });
  await f.morning();
  const id = f.latest();
  await f.morning([proposal("low", { text: "newer" })]);
  const text = (await f.run(["review", "show", id])).text;
  assert.ok(text.includes("/plur1bus review quickapply " + id), text);
  await f.run(["review", "quickapply", id]);
  assert.deepEqual(f.writes.map(w => w.text), ["private low"]);
});

test("T3-10 every pending and approved command survives pagination across 76 bundles", async () => {
  const f = fixture();
  await f.morning([proposal("low"), task()]);
  const latest = f.latest();
  const source = JSON.parse(readFileSync(protectedPath(f, latest)));
  const ids = [];
  for (let i = 0; i < 75; i++) {
    const id = "rb-" + randomUUID();
    source.bundleId = source.bundle.bundleId = source.bundle.bundle.bundleId = id;
    source.bundle.bundle.createdAt = new Date(Date.UTC(2023, 0, 1) + i * day).toISOString();
    source.bundle.items[1].status = "approved";
    writeFileSync(protectedPath(f, id), JSON.stringify(source));
    ids.push(id);
  }
  let text = (await f.run(["review", "show"])).text;
  assert.ok(text.includes("quickapply " + latest));
  const seen = new Set();
  for (let page = 0; page < 76; page++) {
    assert.doesNotMatch(text, /truncated/);
    assert.ok(text.length < 4000);
    for (const id of ids) {
      if (!text.includes("show " + id)) continue;
      assert.ok(text.includes("apply " + id));
      seen.add(id);
    }
    const next = text.match(/\/plur1bus review backlog (rb-[a-f0-9-]{36})/);
    if (!next) break;
    text = (await f.run(["review", "backlog", next[1]])).text;
  }
  assert.equal(seen.size, ids.length);
  assert.equal(f.writes.length, 0);
});

for (const stage of ["creation", "reject", "quickapply"]) test("T3-7 display failure after " + stage + " preserves the decision and retries only the mirror", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  f.context.config.bundleCooldownMs = 60000;
  if (stage !== "creation") await f.morning();
  if (stage === "reject") await f.tap(f.messages[0], 1);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to.endsWith(".items.json")) throw new Error("private display failure");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  let reply;
  try {
    if (stage === "creation") reply = await f.morning(undefined, { pushMorning: undefined });
    else if (stage === "reject") reply = await f.tap(f.messages[1], 1);
    else reply = await f.run(["review", "quickapply"]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  const id = f.latest();
  const before = f.record();
  assert.equal(before.bundle.status, stage === "creation" ? "pending_user_review" : "reviewed");
  if (stage === "reject") assert.match(reply.text, /verworfen/);
  if (stage === "quickapply") assert.match(reply.text, /gespeichert/);
  if (stage === "creation") {
    assert.equal(reply.reviewRun.ok, true);
    await f.morning();
    assert.equal(f.latest(), id);
  }
  assert.ok(reply.text.includes("/plur1bus review refresh " + id), reply.text);
  assert.doesNotMatch(reply.text, /private display failure/);
  const mirror = join(f.vaultPath, "plur1bus/review-bundles", id + ".items.json");
  const refresh = ["review", "refresh", id];
  await f.run(refresh, { vaultConfirmed: false });
  if (stage === "creation") assert.equal(existsSync(mirror), false);
  else assert.equal(JSON.parse(readFileSync(mirror)).bundle.status, "pending_user_review");
  await f.run(refresh);
  assert.equal(JSON.parse(readFileSync(mirror)).bundle.status, before.bundle.status);
  assert.deepEqual(f.record(), before);
  assert.equal(f.writes.length, stage === "quickapply" ? 1 : 0);
});

test("T3-7 retry and normal decisions preserve an edited mirror", async () => {
  const f = fixture();
  await f.morning();
  const id = f.latest();
  const mirror = join(f.vaultPath, "plur1bus/review-bundles", id + ".md");
  writeFileSync(mirror, "Owner text");
  const result = await f.run(["review", "quickapply", id]);
  assert.match(result.text, /gespeichert/);
  assert.ok(result.text.includes("refresh " + id));
  await f.run(["review", "refresh", id]);
  assert.equal(readFileSync(mirror, "utf8"), "Owner text");
  assert.equal(f.writes.length, 1);
});

test("T3-7 a concurrent edit after the decision was committed prevents mirror replacement", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning();
  const id = f.latest();
  const targets = spellings(protectedPath(f, id));
  const mirror = join(f.vaultPath, "plur1bus/review-bundles", id + ".md");
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (targets.includes(to)) writeFileSync(mirror, "Concurrent edit");
  });
  syncBuiltinESMExports();
  try {
    await f.tap(f.messages[0], 1);
    const reply = await f.tap(f.messages[1], 1);
    assert.equal(f.record().bundle.status, "reviewed");
    assert.equal(readFileSync(mirror, "utf8"), "Concurrent edit");
    assert.ok(reply.text.includes("refresh " + id));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("R11-W14 an absent record named by the pointer cannot redirect implicit quickapply", async () => {
  const { renameSync } = await import("node:fs");
  const f = fixture();
  await f.morning();
  await f.morning([proposal("medium")]);
  const path = protectedPath(f, f.latest());
  renameSync(path, path + ".temporarily-unavailable");
  await f.run(["review", "quickapply"]);
  assert.equal(f.writes.length, 0);
});

test("T3-15 an explicitly cleared pointer stays cleared during redemption", async () => {
  const f = fixture();
  await f.morning();
  const id = f.latest();
  writeFileSync(join(partition(f), "current-review.json"), JSON.stringify({ bundleId: null, latestBundleId: id }));
  assert.match((await f.tap(f.messages[0])).text, stale);
  assert.equal(f.writes.length, 0);
});

test("T3-14 partial automation reports only the task already committed before the import failed", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  const result = await runMorningReview(f.context.config, { agentId, mutationPolicy: f.policy, morningButtons: true,
    logger: f.host.logger, memoryStore() { throw new Error("embedding failed"); } });
  assert.equal(result.error, "auto_apply_failed");
  const record = f.record();
  assert.deepEqual(result.bundle, record.bundle);
  assert.deepEqual(result.items, record.items);
  assert.deepEqual(result.hygieneItems, record.hygieneItems);
  assert.deepEqual(result.autoApply?.writes, { tasks: 1, memories: 0 });
  assert.equal(result.applied, true);
});

test("T3-7 a canonical vault reached through a directory alias still displays the review", async () => {
  const { symlinkSync } = await import("node:fs");
  const f = fixture();
  const alias = join(makeTempDir("alias-"), "vault");
  symlinkSync(f.vaultPath, alias, "junction");
  const result = await runMorningReview({ ...f.context.config, vaultPath: alias }, {
    agentId, mutationPolicy: f.policy, proposals: [task()],
  });
  assert.ok(result.written.itemsPath);
  assert.ok(existsSync(join(f.vaultPath, result.written.itemsPath)));
});

test("T4-18 explain separates pending proposals from open safety blocks", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "OK");
  await f.morning([broadImport()]);
  const { text } = await f.run(["review", "explain"]);
  assert.match(text, /Offen: 1\b/);
  assert.match(text, /Sicherheitsblockaden: 1\b/);
});

for (const enabled of [false, true]) test("T4-1 a confirmed vault switch isolates decisions, inventory and mirrors, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  const a = f.vaultPath, b = makeTempDir("second-vault-");
  for (const vaultPath of [a, b]) recordOwnedVaultConfirmation({
    vaultPath, baseDbPath: f.baseDbPath, memoryCtx: f.c, confirmationValidated: true, confirmationNonce: randomUUID(),
  });
  await f.morning([task(), proposal("low"), proposal("medium")]);
  const id = f.latest(), before = f.record();
  f.context.config.vaultPath = b;
  for (const sub of ["show", "explain", "backlog", "approve", "reject", "snooze", "refresh", "quickapply", "apply"]) {
    for (const selector of [[], [id]]) {
      const reply = await f.run(["review", sub, ...selector]);
      assert.doesNotMatch(reply.text, /private low|private medium/);
      if (!selector.length) assert.ok(!reply.text.includes(id), sub);
      assert.deepEqual(f.record(), before, sub);
    }
  }
  assert.equal((await expireStaleBundles(f.context.config, { mutationPolicy: f.policy, now: Date.now() + 8 * day })).expired, 0);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(readdirSync(b), []);
  await f.morning([proposal("medium")]);
  assert.ok(!(await f.run(["review", "backlog"])).text.includes(id));
  f.context.config.vaultPath = a;
  assert.ok((await f.run(["review", "explain"])).text.includes(id));
});

for (const receipts of [0, 2]) test("T4-1 no unambiguous original vault for legacy bundle, receipts=" + receipts, async () => {
  const f = fixture();
  for (const vaultPath of [f.vaultPath, makeTempDir("alternate-")].slice(0, receipts)) {
    recordOwnedVaultConfirmation({ vaultPath, baseDbPath: f.baseDbPath, memoryCtx: f.c,
      confirmationValidated: true, confirmationNonce: randomUUID() });
  }
  await f.morning();
  const id = f.latest();
  removeVaultBinding(f, id);
  const before = f.record();
  await f.run(["review", "quickapply", id]);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.record(), before);
});

for (const status of ["pending", "approved", "changed"]) test("U3-10 R11-W3 old task " + status + " needs a new individual decision on verified text", async () => {
  const f = fixture({ enabled: status === "changed" });
  recordOwnedVaultConfirmation({ vaultPath: f.vaultPath, baseDbPath: f.baseDbPath, memoryCtx: f.c,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  const source = "Context\n- [ ] Call Pat\n1. [ ] Check log";
  writeFileSync(join(f.vaultPath, "note.md"), source);
  await f.morning([]);
  const id = f.latest(), oldId = f.record().items[0].id;
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    delete record.bundle.requireIndividualRiskApproval;
    const item = record.items[0];
    item.status = status === "changed" ? "pending" : status;
    item.sourceTrustLevel = item.applyPreview.payload.sourceTrustLevel = "obsidian_untrusted";
    item.applyPreview.payload.text = "note: Context";
    item.reason = "Markdown task-like content was found in an Obsidian note.";
    item.evidence = [source];
    item.applyPreview.payload.evidenceQuote = source;
    const payload = item.applyPreview.payload;
    const hash = createHash("sha256").update(JSON.stringify(payload, Object.keys(payload).sort())).digest("hex");
    item.payloadHash = item.applyPreview.payloadHash = "sha256:" + hash;
    if (status === "approved") item.approvedPayloadHash = item.payloadHash;
    record.items = [item];
    return record;
  } });
  removeVaultBinding(f, id);
  if (status === "changed") writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Changed");
  const reply = await f.run(["review", status === "approved" ? "apply" : "approve", id, oldId]);
  if (status === "changed") assert.equal(f.record().bundle.status, "reviewed");
  await f.run(["review", "quickapply", id]);
  const file = join(f.vaultPath, "plur1bus/tasks/task-suggestions.md");
  assert.equal(existsSync(file), false);
  const fresh = f.record().items.filter(i => i.status === "pending");
  if (status === "changed") {
    assert.equal(f.record().items[0].status, "stale");
    assert.deepEqual(fresh, []);
    return;
  }
  assert.deepEqual(fresh.map(i => i.applyPreview.payload.text), ["Call Pat", "Check log"]);
  assert.ok(fresh.every(i => reply.text.includes("review approve " + id + " " + i.id)));
  assert.ok(fresh.every(i => i.id !== oldId && !i.approvedPayloadHash));
  await f.run(["review", "approve", id, fresh[0].id]);
  await f.run(["review", "apply", id]);
  assert.match(readFileSync(file, "utf8"), /- \[ \] Call Pat/);
  assert.doesNotMatch(readFileSync(file, "utf8"), /Context|Check log/);
});

function removeVaultBinding(f, id) {
  const path = protectedPath(f, id);
  const envelope = JSON.parse(readFileSync(path, "utf8"));
  delete envelope.bundle.vaultDigest;
  writeFileSync(path, JSON.stringify(envelope));
}

test("T5-3 an unsaved preview cannot recommend applying an older bundle", async () => {
  const f = fixture({ enabled: false });
  await f.morning();
  f.context.config.morningReview = { writeReviewBundle: false };
  const reply = await f.morning([task()]);
  assert.doesNotMatch(reply.text, /review (?:quickapply|apply|approve)/);
});

test("T5-4 scoped approval recommends only the new approval and no action on zero changes", async () => {
  const f = fixture();
  await f.morning([task(), proposal("medium")]);
  const [a, b] = f.record().items;
  const id = f.latest();
  await f.run(["review", "approve", id, a.id]);
  assert.doesNotMatch((await f.run(["review", "approve", id, "all"])).text, /review apply/);
  const reply = await f.run(["review", "approve", id, "--items", b.id]);
  assert.ok(reply.text.includes("review apply " + id + " --items " + b.id), reply.text);
});

test("T5-4 and R11-W16 never suggest a bulk selector as an individual ID", async () => {
  const f = fixture();
  await f.morning([task(), proposal("low", { id: "alle" })]);
  const id = f.latest();
  const [a] = f.record().items;
  await f.run(["review", "approve", id, a.id]);
  assert.doesNotMatch((await f.run(["review", "explain", id])).text, /--items alle/);
  const reply = await f.run(["review", "approve", id, "low-risk"]);
  assert.doesNotMatch(reply.text, /review apply/);
  assert.equal(f.writes.length, 0);
});

test("T5-5 cards report automatic task conflicts and skipped duplicates", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 12) });
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  await f.morning([]);
  assert.match(f.messages[0].text, /1 Aufgabe automatisch übernommen/);
  t.mock.timers.tick(day);
  await f.morning([]);
  assert.match(f.messages.at(-1).text, /Duplikate: 1/);
  const path = join(f.vaultPath, "plur1bus/tasks/task-suggestions.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("Write", "Draft"));
  t.mock.timers.tick(day);
  await f.morning([]);
  assert.match(f.messages.at(-1).text, /konnte nicht übernommen werden/);
});

for (const state of ["applied", "blocked"]) for (const action of ["reject", "snooze"]) {
  test("T5-6 " + action + " reports " + state + " receipt without writing", async () => {
    const f = fixture();
    await f.morning();
    const id = f.latest();
    updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
      Object.assign(record.items[0], { status: "approved", pendingMemoryId: randomUUID() });
      return record;
    } });
    const reply = await f.run(["review", action, id, f.record().items[0].id], { inspectReviewWrite: () => state });
    assert.match(reply.text, state === "applied" ? /bereits gespeichert/i : /Löschschutz/);
    assert.equal(f.record().items[0].status, state);
    assert.equal(f.writes.length, 0);
  });
}

test("a prepared merge whose source changed closes without writing a replacement", async () => {
  const f = fixture();
  const path = join(f.vaultPath, "note.md");
  writeFileSync(path, "Original note");
  await f.morning([]);
  const id = f.latest();
  await f.run(["review", "approve", id, f.record().items[0].id]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    Object.assign(record.items[0], { pendingMemoryId: randomUUID(), pendingMerge: {}, pendingWrite: {} });
    return record;
  } });
  writeFileSync(path, "Changed note");
  await f.run(["review", "apply", id], { inspectReviewWrite: () => "prepared" });
  const record = f.record();
  assert.equal(record.items[0].status, "stale");
  assert.equal(record.items[0].pendingMemoryId, undefined);
  assert.equal(record.items[0].pendingMerge, undefined);
  assert.equal(record.items[0].pendingWrite, undefined);
  assert.equal(record.bundle.status, "reviewed");
  assert.equal(f.writes.length, 0);
});

test("T5-7 a closed stale entry retains its ID, target and cause without an approval hint", async () => {
  const f = fixture();
  const path = join(f.vaultPath, "alpha.md");
  writeFileSync(path, "before");
  await f.morning([]);
  const item = f.record().items[0];
  writeFileSync(path, "after");
  await f.run(["review", "quickapply"]);
  for (const cmd of ["show", "explain"]) {
    const { text } = await f.run(["review", cmd]);
    assert.ok(text.includes(item.id) && text.includes("alpha.md"), text);
    assert.match(text, /source hash mismatch|Quelldatei.*geändert/);
    assert.doesNotMatch(text, /review (?:apply|approve|quickapply)/);
  }
});

test("T5-8 awaiting tasks are individually listed apart from pending, failed and safety-blocked items", async () => {
  const f = fixture();
  await f.morning([task(), proposal("low"), proposal("low", { target: "everything.md" }), proposal("medium", { status: "invalid" })]);
  const [a, b, c, d] = f.record().items;
  await f.run(["review", "approve", f.latest(), a.id]);
  const { text } = await f.run(["review", "explain"]);
  assert.match(text, /Arbeitsbereich: .* · Agent: reviewer/);
  assert.ok(text.includes("review apply " + f.latest() + " --items " + a.id), text);
  assert.ok(text.includes("review approve " + f.latest() + " --items " + b.id));
  for (const item of [c, d]) assert.ok(!text.includes("--items " + item.id));
});

test("T5-16 deep blocks suppress evening quickapply and stop a subsequent write", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "Obsidian is the source of truth.");
  await f.morning([]);
  const reply = await f.run(["evening-review"]);
  assert.ok(reply.reviewRun.ok, reply.text);
  assert.doesNotMatch(reply.text, /quickapply/);
  await f.run(["review", "quickapply"]);
  assert.equal(f.writes.length, 0);
});

test("T5-21 and R11-G1 the lead and checkboxes reflect only undecided tasks", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Report");
  await f.morning([]);
  const md = readFileSync(join(f.vaultPath, "plur1bus/review-bundles", f.latest() + ".md"), "utf8");
  assert.doesNotMatch(md, /duplicate|Duplikat|\[ \] Report/);
  assert.match(md, /1 proposal/);
  assert.match(md, /## Task Suggestions[\s\S]*applied.*Report/);
});

test("T5-22 expired approvals and automatic rejections are separate from human rejections", async () => {
  const f = fixture();
  await f.morning([task(), proposal("low"), proposal("medium")]);
  await f.run(["review", "approve", f.latest(), f.record().items[0].id]);
  await f.run(["review", "reject", f.latest(), f.record().items[1].id]);
  await expireStaleBundles(f.context.config, { mutationPolicy: f.policy, now: Date.now() + 8 * day });
  const { text } = await f.run(["review", "explain"]);
  assert.match(text, /Verfallene Freigaben: 1/);
  assert.match(text, /Automatisch abgelehnt: 1/);
  assert.match(text, /Manuell abgelehnt: 1/);
});

for (const until of ["", "invalid", "2000-01-01", "2099-12-01"]) test("T5-23 snooze " + until, async () => {
  const f = fixture();
  await f.morning([proposal("low", { sourcePath: "Plan.md" })]);
  const { text } = await f.run(["review", "snooze", f.latest(), "all", ...(until ? ["--until", until] : [])]);
  assert.match(text, until.startsWith("2099") ? /2099-12-01/ : /nur.*dies.*Paket/i);
});

test("T5-24 rejected warnings no longer need attention", async () => {
  const f = fixture();
  await f.morning([proposal("medium"), task()]);
  await f.run(["review", "reject", f.latest(), f.record().items[0].id]);
  assert.doesNotMatch((await f.run(["review", "show"])).text, /Bitte prüfen|Proposal lacks|Warnung/);
});

test("T5-25 comma-space --items applies the entire requested subset", async () => {
  const f = fixture();
  await f.morning([proposal("low"), proposal("low", { reason: "second", text: "two" }), task()]);
  await f.run(["review", "approve", "all"]);
  const [a, b] = f.record().items;
  await f.run(["review", "apply", f.latest(), "--items", a.id + ",", b.id]);
  assert.deepEqual(f.writes.map(w => w.text), ["private low", "two"]);
  assert.equal(f.record().items[2].status, "approved");
});

test("T5-26 and R11-W12 doctor uses protected status and configured expiry, preserving labeled legacy views", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const f = fixture();
  f.context.config.staleBundleMaxAgeDays = 14;
  await f.morning();
  const id = f.latest();
  const doctor = async () => JSON.parse((await f.run(["doctor"])).text.replace(/^```json\n|\n```$/g, ""));
  t.mock.timers.tick(8 * day);
  assert.ok(!(await doctor()).warnings.some(w => w.code === "stale_pending_bundle"));
  t.mock.timers.tick(6 * day);
  assert.ok((await doctor()).warnings.some(w => w.code === "stale_pending_bundle"));
  await f.run(["review", "reject", id, "all"]);
  const report = await doctor();
  assert.equal(report.reviewBundleQueue[0].status, "reviewed");
  assert.ok(!report.warnings.some(w => w.code === "stale_pending_bundle"));
  const path = join(f.vaultPath, "plur1bus/review-bundles/");
  writeFileSync(join(path, "old.md"), readFileSync(join(path, id + ".md"), "utf8").replaceAll(id, "rb-2023-09-11-1042"));
  assert.ok((await doctor()).reviewBundleQueue.some(e => e.source === "markdown"));
  assert.equal(f.writes.length, 0);
});

test("T5-28 CRLF preserves task deduplication but a manual edit remains a conflict", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write");
  await f.morning([]);
  await f.run(["review", "quickapply"]);
  const path = join(f.vaultPath, "plur1bus/tasks/task-suggestions.md");
  const original = readFileSync(path, "utf8").replaceAll("\n", "\r\n");
  writeFileSync(path, original);
  await f.morning([]);
  assert.equal(f.record().items.filter(item => item.type === "task_suggestion").length, 0);
  writeFileSync(path, original.replace("Write", "Edited"));
  await f.morning([]);
  await f.run(["review", "quickapply"]);
  assert.equal(f.record().items[0].status, "blocked");
});

test("T5-29 German help, configuration denial and generated card text are localized", async () => {
  const f = fixture();
  const help = (await f.run(["help"])).text;
  assert.match(help, /snooze.*--until/);
  assert.match(help, /--items.*Eintrags-ID/);
  writeFileSync(join(f.vaultPath, "note.md"), "Ein Beispiel");
  await f.morning([]);
  await f.tap(f.messages[0], 1);
  assert.doesNotMatch(f.messages[1].text, /Review immutable|can be reviewed/);
  assert.match(f.messages[1].text, /Zusammenfassung/);
  f.context.config.morningReview = { enabled: false };
  assert.match((await f.morning()).text, /Konfiguration/);
});

test("R11-W16 typed show and paginated explain expose every medium-risk individual action", async () => {
  const f = fixture({ fail: true });
  await f.morning(Array.from({ length: 18 }, (_, i) => proposal("medium", { target: "note-" + i + ".md" })));
  const id = f.latest();
  let text = (await f.run(["review", "show", id])).text;
  const commands = [];
  for (let i = 0; i < 10; i++) {
    assert.ok(text.length < 4000);
    commands.push(...text.split("\n").filter(line => line.includes("review approve " + id)));
    const next = text.match(/review explain (rb-[a-f0-9-]+) (\d+)/);
    if (!next) break;
    text = (await f.run(["review", "explain", id, next[2]])).text;
  }
  for (const item of f.record().items) assert.ok(commands.some(line => line.endsWith("--items " + item.id)), item.id);
  assert.equal(f.writes.length, 0);
});

for (const enabled of [false, true]) test("R11-G2 quickapply details refer to the explicit older bundle " + enabled, async () => {
  const f = fixture({ enabled });
  await f.morning([proposal("low"), proposal("medium")]);
  const id = f.latest();
  await f.morning([task()]);
  const { text } = await f.run(["review", "quickapply", id]);
  assert.ok(text.includes("review show " + id), text);
});

test("R11-W15 evening command propagates report conflicts without exposing the report", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 12) });
  const f = fixture();
  const run = () => f.run(["evening-review"]);
  assert.ok((await run()).reviewRun.ok);
  const path = join(f.vaultPath, "plur1bus/evening-deep-review-2026-12-12-0000.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("## Checks", "private note"));
  const reply = await run();
  assert.deepEqual(reply.reviewRun, { ok: false, code: "evening_write_failed" });
  assert.doesNotMatch(reply.text, /private note/);
  assert.match(reply.text, /^Die Abendprüfung konnte nicht alles speichern\. Deine Erinnerungen sind davon nicht betroffen\./);
  const scheduled = await f.run(["evening-review"], { scheduledReview: true });
  assert.equal(scheduled.text, "NO_REPLY");
  assert.deepEqual(scheduled.reviewRun, { ok: false, code: "evening_write_failed" });
});

test("7.29.7 a scheduled evening is silent unless today's proposals are open", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 12) });
  const f = fixture(), logs = [];
  const evening = () => f.run(["evening-review"], { scheduledReview: true, logger: { warn: line => logs.push(line) } });
  assert.equal((await evening()).text, "NO_REPLY");
  await f.morning([proposal("medium"), proposal("medium", { target: "note-b.md" })]);
  mkdirSync(join(f.vaultPath, "plur1bus/dashboards"), { recursive: true });
  writeFileSync(join(f.vaultPath, "plur1bus/dashboards/tasks.md"), "private dashboard");
  const reply = await evening();
  assert.equal(reply.text, "Heute sind noch 2 Vorschläge offen. Ansehen und entscheiden: /plur1bus review show");
  assert.deepEqual(reply.reviewRun, { ok: true }, "a file left alone on purpose is no failed run");
  assert.deepEqual(logs, ["plur1bus review[reviewer]: evening left files unchanged records=0 dashboards=1 report=0 cleanup=0; see /plur1bus obsidian doctor"]);
  t.mock.timers.tick(day);
  assert.equal((await evening()).text, "NO_REPLY", "an older package is not announced again");
});

test("U3-4 a repeated confirmation preserves a legacy bundle and its snooze", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 16, 8) });
  const f = fixture();
  const confirm = () => recordOwnedVaultConfirmation({ vaultPath: f.vaultPath, baseDbPath: f.baseDbPath,
    memoryCtx: f.c, confirmationValidated: true, confirmationNonce: randomUUID() });
  const { path } = confirm();
  const first = JSON.parse(readFileSync(path));
  writeFileSync(join(f.vaultPath, "note.md"), "Keep this note snoozed");
  await f.morning([]);
  const id = f.latest();
  await f.run(["review", "snooze", id, "all", "--until", "2099-01-01"]);
  removeVaultBinding(f, id);
  t.mock.timers.tick(day);
  confirm();
  const again = JSON.parse(readFileSync(path));
  assert.equal(again.confirmedAt, first.confirmedAt);
  assert.equal(again.reconfirmedAt, new Date().toISOString());
  assert.notEqual(again.confirmationNonce, first.confirmationNonce);
  assert.ok(loadOwnedReviewBundle({ policy: f.policy, vaultPath: f.vaultPath, bundleId: id }));
  await f.morning([]);
  assert.notEqual(f.latest(), id);
  assert.deepEqual(f.record().items, []);
  writeFileSync(path, JSON.stringify({ ...again, agentId: "different" }));
  assert.throws(confirm);
  assert.equal(JSON.parse(readFileSync(path)).agentId, "different");
});

for (const stage of ["selection", "publication"]) test("U3-5 inaccessible legacy evidence stops " + stage, async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  recordOwnedVaultConfirmation({ vaultPath: f.vaultPath, baseDbPath: f.baseDbPath, memoryCtx: f.c,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  writeFileSync(join(f.vaultPath, "note.md"), "Keep this note snoozed");
  await f.morning([]);
  const id = f.latest();
  await f.run(["review", "snooze", id, "all", "--until", "2099-01-01"]);
  removeVaultBinding(f, id);
  let reads = 0;
  const readdir = fs.readdirSync;
  const mock = t.mock.method(fs, "readdirSync", (path, ...args) => {
    if (String(path).includes("obsidian-vaults") && ++reads >= (stage === "selection" ? 1 : 2)) {
      throw Object.assign(new Error("unavailable"), { code: "EACCES" });
    }
    return readdir(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareReviewBundle(f.context.config, { mutationPolicy: f.policy }), /vault confirmation/i);
    assert.equal(f.latest(), id);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("U5-3 U3-6 refresh between approval and apply remains a verified mirror", async () => {
  const f = fixture();
  await f.morning();
  const id = f.latest();
  const file = join(f.vaultPath, "plur1bus/review-bundles", id + ".items.json");
  await f.run(["review", "approve", id, "all"]);
  const before = f.record();
  assert.equal(JSON.parse(readFileSync(file)).items[0].status, "pending");
  await f.run(["review", "refresh", id]);
  assert.deepEqual(f.record(), before);
  assert.equal(JSON.parse(readFileSync(file)).items[0].status, "approved");
  const result = await f.run(["review", "apply", id]);
  assert.doesNotMatch(result.text, /review refresh/);
  assert.equal(JSON.parse(readFileSync(file)).items[0].status, "applied");
  assert.equal(f.writes.length, 1);
});

test("U3-9 explicit show survives a damaged sibling but implicit selection fails", async () => {
  const f = fixture();
  await f.morning();
  const id = f.latest();
  await f.morning();
  writeFileSync(protectedPath(f, f.latest()), "{");
  const reply = await f.run(["review", "show", id]);
  assert.ok(reply.text.includes(id));
  assert.match(reply.text, /Rückstand.*nicht verfügbar/);
  assert.match((await f.run(["review", "show"])).text, /Cannot read protected/);
});

test("U3-12 leading spaces distinguish snoozed source paths", async () => {
  const f = fixture();
  for (const name of [" Plan.md", "Plan.md"]) writeFileSync(join(f.vaultPath, name), "Plan details");
  await f.morning([]);
  const item = f.record().items.find(item => item.preconditions.sourcePath === " Plan.md");
  await f.run(["review", "snooze", f.latest(), item.id, "--until", "2099-01-01"]);
  await f.morning([]);
  assert.deepEqual(f.record().items.map(i => i.preconditions.sourcePath), ["Plan.md"]);
});

for (const action of ["reject", "apply", "quickapply"]) test("U3-14 explicit " + action + " closes an empty bundle without buttons", async () => {
  const f = fixture({ enabled: false });
  await f.morning([]);
  const bundleId = f.latest();
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    record.hygieneItems = [];
    return record;
  } });
  assert.equal(f.record().items.length, 0);
  assert.equal(f.record().bundle.status, "pending_user_review");
  await f.run(["review", action, bundleId, "all"]);
  assert.equal(f.record().bundle.status, "reviewed");
  assert.deepEqual(f.writes, []);
});

test("U5-10 old approvals without payload proof stay pending across all summaries", async () => {
  const f = fixture();
  await f.morning();
  const id = f.latest();
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    record.items[0].status = "approved";
    delete record.items[0].approvedPayloadHash;
    delete record.items[0].approvalMetadata;
    return record;
  } });
  for (const cmd of [["review", "backlog"], ["evening-review"], ["review", "explain", id], ["review", "show", id]]) {
    const { text } = await f.run(cmd);
    assert.ok(text.includes(id), text);
    assert.doesNotMatch(text, /review apply /);
    assert.match(text, /review (?:show|approve) /);
  }
  await f.run(["review", "apply", id]);
  assert.equal(f.writes.length, 0);
  assert.equal(f.record().items[0].status, "approved");
});

test("U5-11 tasks in a single note have identifiable previews and full text pages", async () => {
  const f = fixture();
  const long = "Ansprechpartner anrufen " + "x".repeat(1550) + " Ende";
  writeFileSync(join(f.vaultPath, "Plan.md"), "- [ ] Vertrag kündigen\n- [ ] " + long);
  await f.morning([]);
  const [a, b] = f.record().items;
  const id = f.latest();
  for (const sub of ["show", "explain"]) {
    const { text } = await f.run(["review", sub, id]);
    assert.match(text.split("\n").find(line => line.startsWith("• " + a.id)), /Aufgabe.*Risiko: niedrig.*Plan.md.*Vertrag kündigen/);
    assert.match(text.split("\n").find(line => line.startsWith("• " + b.id)), /Aufgabe.*Ansprechpartner anrufen/);
    assert.match(text, /Notiz.*Plan.md/);
    assert.ok(text.includes(`review explain ${id} task ${b.id}`));
  }
  const cmd = ["review", "explain", id, "task", b.id];
  const first = await f.run(cmd);
  assert.match(first.text, /1\/2/);
  assert.ok(first.text.includes(cmd.join(" ") + " 2"));
  assert.match((await f.run([...cmd, "2"])).text, / Ende/);
  assert.equal(f.writes.length, 0);
});

for (const sub of ["apply", "quickapply"]) test("U5-12 " + sub + " reports committed, failed and unattempted IDs with a scoped retry", async () => {
  const f = fixture();
  await f.morning([task(), proposal("low"), proposal("low", { reason: "other", text: "two" }), proposal("low", { reason: "exclude", text: "three" })]);
  const id = f.latest();
  const [done, failed, later, excluded] = f.record().items;
  await f.run(["review", "approve", id, sub === "apply" ? "all" : excluded.id]);
  const selection = [done, failed, later].map(i => i.id).join(",");
  const { text } = await f.run(["review", sub, id, "--items", selection], {
    memoryStore() { throw new Error("private provider error"); },
  });
  assert.ok(text.includes("Abgeschlossen: " + done.id), text);
  assert.ok(text.includes("unbestätigt: " + failed.id), text);
  assert.ok(text.includes("Noch nicht bearbeitet: " + later.id), text);
  assert.doesNotMatch(text, /private provider error/);
  const retry = ["review", "apply", id, "--items", failed.id + "," + later.id];
  assert.ok(text.includes(retry.join(" ")));
  assert.ok(!text.split("\n").some(line => line.endsWith("review apply " + id)));
  assert.equal(f.record().items[0].status, "applied");
  await f.run(retry);
  assert.deepEqual(f.writes.map(w => w.text), ["private low", "two"]);
  assert.equal(f.record().items.find(i => i.id === excluded.id).status, "approved");
});

for (const explicit of [true, false]) test("U5-15 positional lists reject incomplete input and process every ID, explicit=" + explicit, async () => {
  const f = fixture();
  await f.morning([proposal("low"), task(), proposal("medium")]);
  const [a, b] = f.record().items;
  const cmd = ["review", "reject", ...(explicit ? [f.latest()] : [])];
  for (const invalid of [[a.id + ","], [a.id, b.id], [a.id + ",", "," + b.id]]) {
    assert.match((await f.run([...cmd, ...invalid])).text, /ID1,ID2/);
    assert.ok(f.record().items.every(i => i.status === "pending"));
  }
  await f.run([...cmd, a.id + ",", b.id]);
  assert.deepEqual(f.record().items.map(i => i.status), ["rejected", "rejected", "pending"]);
});

for (const enabled of [false, true]) test("U5-17 unsaved preview keeps the older bundle visible, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  await f.morning([task()]);
  const id = f.latest();
  await f.run(["review", "approve", id, "all"]);
  f.context.config.morningReview = { writeReviewBundle: false };
  const { text } = await f.morning();
  assert.ok(text.includes("review show " + id), text);
  assert.doesNotMatch(text, /review (?:quickapply|apply|approve) /);
  assert.equal(f.latest(), id);
});

test("U5-19 changed blocks are actionable even alongside harmless generated links", () => {
  const text = reviewBundleSummary({ maintenance: { findings: [
    { severity: "warning", code: "generated_link_review" },
    { severity: "error", code: "managed_block_hash_mismatch" },
  ] } });
  assert.match(text, /Bitte prüfen:\n• Interner Block.*\n\nℹ️ Systemhinweise/);
  assert.doesNotMatch(text, /kein Handeln nötig:[\s\S]*Interner Block/);
});

test("U5-21 duplicate-only automatic runs still explain the active mode", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "note.md"), "A verified fact.");
  const result = await runMorningReview(f.context.config, {
    agentId, mutationPolicy: f.policy, memoryStore: () => ({ details: { action: "duplicate", id: "existing" } }),
  });
  const text = reviewBundleSummary(result);
  assert.match(text, /autoApplyLowRisk/);
  assert.match(text, /Duplikate: 1/);
  assert.doesNotMatch(text, /Ohne deine Freigabe|automatisch übernommen/);
});

test("U5-4 one merge conflict among several approved notes identifies only its own rejection", async () => {
  const f = fixture();
  await f.morning([proposal("low"), proposal("low", { reason: "second", text: "two" })]);
  const bundleId = f.latest();
  await f.run(["review", "approve", bundleId, "all"]);
  const [first, second] = f.record().items;
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    Object.assign(record.items[1], { pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } } });
    return record;
  } });
  const result = await f.run(["review", "apply", bundleId], { inspectReviewWrite: () => "conflict" });
  assert.ok(result.text.includes(`review reject ${bundleId} ${second.id}`));
  assert.ok(!result.text.includes(`review reject ${bundleId} ${first.id}`));
  assert.equal(f.writes.length, 1);
  assert.match((await f.run(["review", "explain", bundleId])).text, /Das Original wurde geändert/);
  assert.doesNotMatch((await f.run(["review", "backlog"])).text, /review apply/);
  assert.equal(f.record().items[1].status, "approved");
});

test("U5-8 disabling evening safety analysis does not disable pre-write checks", async () => {
  const f = fixture();
  f.context.config.adversarialDeep = { enabled: false, evidenceScoring: false };
  await f.morning([proposal("low", { reason: "Obsidian is the source of truth." })]);
  assert.match((await f.run(["evening-review"])).text, /Sicherheit .*deaktiviert/);
  await f.run(["review", "approve", f.latest(), f.record().items[0].id]);
  assert.equal(f.record().items[0].status, "approved");
  await f.run(["review", "apply", f.latest()]);
  assert.equal(f.writes.length, 0);
  assert.equal(f.record().items[0].status, "blocked");
});

test("V1-11 failed Discord finalization preserves a single bound morning reference across restart", async () => {
  const { createReplyDispatcher } = await import("openclaw/plugin-sdk/reply-runtime");
  const f = fixture({ channel: "discord" });
  f.cfg.recall = { contextWeighting: { owners: { [agentId]: ["discord:42"] } } };
  await f.morning();
  const messages = [];
  async function contact() {
    const transport = createReviewQuestions({ api: { config: {} }, host: f.host, cfg: f.cfg, reviewButtons: f.restart(),
      resolveRegisteredMemoryContext: async () => f.c });
    const dispatcher = createReplyDispatcher({ deliver: async payload => {
      messages.push(payload);
      return { finalization: Promise.reject(new Error("provider details")) };
    } });
    await transport.dispatch({ runId: randomUUID(), sessionKey: f.c.sessionKey, sendPolicy: "allow",
      ctx: { ChatType: "direct", Provider: "discord", AccountId: accountId, SenderId: senderId, CommandAuthorized: true, RawBody: "Hallo" },
    }, { dispatchKind: "agent", dispatcher });
    dispatcher.markComplete();
  }
  await contact();
  await contact();
  assert.equal(messages.length, 1);
  assert.equal(tickets(f).length, 1);
  assert.equal(JSON.parse(readFileSync(join(ticketDir(f), tickets(f)[0]))).deliveryUncertain, true);
  const ref = messages[0].text.match(/\[PLUR1BUS (m[a-f0-9]{16})\]/)[1];
  const answer = { ref, yes: true };
  const wrong = { memoryCtx: { ...f.c, accountId: "other" } };
  assert.equal(await f.restart().question(wrong, answer), null);
  assert.equal(f.writes.length, 0);
  assert.match((await f.restart().question({ memoryCtx: f.c }, answer)).text, /1 Eintrag gespeichert/);
  assert.match((await f.restart().question({ memoryCtx: f.c }, answer)).text, stale);
  assert.equal(f.writes.length, 1);
});

for (const outcome of ["success", "failure", "pending"]) test("V1-14 late Telegram morning receipt " + outcome, async t => {
  const f = fixture();
  const started = Promise.withResolvers(), receipt = Promise.withResolvers();
  f.host.capabilities.reviewTransport.owner = async () => ({ memoryCtx: f.c,
    send(card) { started.resolve(card); return receipt.promise; } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reply = f.morning();
  const card = await started.promise;
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  if (outcome === "pending") t.mock.timers.tick(25_000);
  else receipt.resolve(outcome === "success");
  const { text } = await reply;
  if (outcome === "failure") {
    assert.match(text, /Morgen-Review/);
    assert.equal(tickets(f).length, 0);
  } else {
    assert.equal(text, "NO_REPLY");
    receipt.resolve(true);
    assert.match((await f.tap(card)).text, /gespeichert/);
  }
});

for (const stage of ["unreadable", "during inspection"]) test("V3-1 ambiguous standalone vault " + stage + " prevents expiry", async t => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  const { baseDbPath, vaultPath } = f;
  const confirm = memoryCtx => recordOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  confirm(f.c);
  const other = { agentId, workspaceIdentity: "workspace:v1:other" };
  await f.morning();
  const id = f.latest();
  pendingReceipt(f, id);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    record.bundle.createdAt = "2020-01-01T00:00:00Z";
    return record;
  } });
  const original = f.record();
  if (stage === "unreadable") {
    const { path } = confirm(other);
    const exists = fs.existsSync, read = fs.readFileSync;
    t.mock.method(fs, "existsSync", file => file !== path && exists(file));
    t.mock.method(fs, "readFileSync", (file, ...args) => {
      if (file === path) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return read(file, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  }
  let inspected = 0;
  const service = createObsidianBridgeService(f.context.config, {
    baseDbPath, mutationPolicy: parseObsidianCommandPlan(["dashboards", "build"], {
      memoryCtx: f.c, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true, dashboardService: true,
    }).mutationPolicy,
    async inspectReviewWrite() {
      inspected++;
      if (stage === "during inspection") confirm(other);
      return "missing";
    },
  });
  await service.rebuildDashboards();
  assert.equal(inspected, stage === "unreadable" ? 0 : 1);
  assert.deepEqual(f.record(), original);
});

test("V3-4 a damaged bundle and pointer do not suspend dashboards or prevent sibling expiry", async () => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const f = fixture();
  await f.morning();
  const damaged = protectedPath(f, f.latest());
  await f.morning();
  const id = f.latest();
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    record.bundle.createdAt = "2020-01-01T00:00:00Z";
    return record;
  } });
  const pointer = join(partition(f), "current-review.json");
  for (const file of [damaged, pointer]) writeFileSync(file, "{");
  const service = createObsidianBridgeService({ ...f.context.config, dryRun: false,
    workspaces: [{ workspace_id: f.c.workspaceIdentity, agent_id: agentId, path: f.vaultPath }],
  }, {
    mutationPolicy: parseObsidianCommandPlan(["dashboards", "build"], {
      memoryCtx: f.c, baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true, dashboardService: true,
    }).mutationPolicy, logger: { warn() {}, info() {} },
  });
  const result = await service.rebuildDashboards({ lancedbRecords: [
    { id: randomUUID(), text: "Sample", status: "active", category: "fact" },
  ] });
  assert.ok(result.built > 0);
  assert.equal(result.reviewExpiryErrors, 1);
  assert.equal(loadOwnedReviewBundle({ policy: f.policy, bundleId: id }).bundle.status, "expired");
  for (const file of [damaged, pointer]) assert.equal(readFileSync(file, "utf8"), "{");
  assert.throws(f.latest);
});

for (const withTask of [true, false]) test("V3-5 a failed card import retires the approved offer and scopes the retry, task=" + withTask, async () => {
  const f = fixture();
  await f.morning([...(withTask ? [task()] : []), proposal("low"), proposal("medium")]);
  const id = f.latest();
  const failed = f.record().items[Number(withTask)];
  const store = f.context.memoryStore;
  f.context.memoryStore = () => { throw new Error("private provider error"); };
  const reply = await f.tap(f.messages[0]);
  assert.ok(!reply.retry, reply.text);
  assert.doesNotMatch(reply.text, /private provider error/);
  if (withTask) assert.ok(reply.text.includes("Abgeschlossen: " + f.record().items[0].id), reply.text);
  assert.ok(reply.text.includes("unbestätigt: " + failed.id), reply.text);
  assert.ok(reply.text.includes("/plur1bus review apply " + id + " --items " + failed.id), reply.text);
  assert.deepEqual(tickets(f), []);
  assert.match((await f.tap(f.messages[0])).text, stale);
  f.context.memoryStore = store;
  await f.run(["review", "apply", id, "--items", failed.id]);
  assert.deepEqual(f.writes.map(w => w.text), ["private low"]);
  assert.deepEqual(f.record().items.map(i => i.status), [...(withTask ? ["applied"] : []), "applied", "pending"]);
});

for (const cause of ["stale", "blocked"]) test("V3-6 V5-1 a later store failure preserves an earlier " + cause + " decision", async () => {
  const f = fixture();
  for (const file of ["first.md", "second.md"]) writeFileSync(join(f.vaultPath, file), "Note " + file);
  await f.morning([]);
  const id = f.latest();
  const [first, second] = f.record().items;
  await f.run(["review", "approve", id, "all"]);
  const source = join(f.vaultPath, first.preconditions.sourcePath);
  const original = readFileSync(source);
  if (cause === "stale") writeFileSync(source, "Changed");
  const { text } = await f.run(["review", "apply", id], { memoryStore({ item }) {
    if (item.id === first.id) return tombstoneStore();
    throw new Error("unavailable");
  } });
  assert.equal(f.record().items[0].status, cause);
  assert.ok(text.includes(first.id), text);
  assert.deepEqual(text.split("\n").filter(line => line.includes("review apply ")),
    ["/plur1bus review apply " + id + " --items " + second.id]);
  const details = (await f.run(["review", "explain", id])).text;
  assert.ok(details.includes(first.id) && !details.includes("--items " + first.id), details);
  writeFileSync(source, original);
  await f.run(["review", "apply", id, "--items", second.id]);
  assert.equal(f.record().bundle.status, "reviewed");
  assert.equal(f.writes.length, 1);
});

test("V3-7 failure to read the next card cannot undo a confirmed rejection", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning();
  await f.tap(f.messages[0], 1);
  const id = f.latest();
  const files = spellings(protectedPath(f, id));
  const mirror = join(f.vaultPath, "plur1bus/review-bundles", id + ".md");
  const rename = fs.renameSync, read = fs.readFileSync;
  let committed = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (files.includes(to)) {
      committed = true;
      writeFileSync(mirror, "Owner text");
    }
  });
  t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (committed && files.includes(path)) throw new Error("unavailable");
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  let reply;
  try {
    reply = await f.tap(f.messages[1], 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(f.record().bundle.status, "reviewed");
  assert.match(reply.text, /Vorschlag verworfen/);
  assert.ok(reply.text.includes("refresh " + id));
  assert.ok(!reply.retry);
  assert.equal(readFileSync(mirror, "utf8"), "Owner text");
});

test("V3-8 a transient partition failure under the publication lock cannot bypass inventory", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning();
  const id = f.latest();
  const realpath = fs.realpathSync;
  let failed = false;
  const mock = t.mock.method(fs, "realpathSync", (path, ...args) => {
    const stack = new Error().stack;
    if (!failed && path === f.baseDbPath && stack.includes("authorityPaths") && stack.includes("reviewInventory")) {
      failed = true;
      throw new Error("partition inaccessible");
    }
    return realpath(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(prepareReviewBundle(f.context.config, { mutationPolicy: f.policy, agentId }), /partition inaccessible/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(failed);
  assert.deepEqual(listOwnedReviewBundles({ policy: f.policy }).map(r => r.bundleId), [id]);
});

test("V3-9 a transient first auto-apply read failure fails the morning run", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture({ autoApplyLowRisk: true });
  const read = fs.readFileSync;
  let failed = false;
  const mock = t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (!failed && String(path).endsWith(".json") && new Error().stack.includes("autoApproveAndApplyLowRiskLocked")) {
      failed = true;
      throw new Error("private read failure");
    }
    return read(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const reply = await f.morning([task()], { logger: f.host.logger });
    assert.ok(failed);
    assert.deepEqual(reply.reviewRun, { ok: false, code: "auto_apply_failed" });
    assert.equal(f.record().items[0].status, "pending");
    assert.equal(f.messages.length, 0);
    assert.doesNotMatch(f.warnings.join(" "), /private read failure/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const until of ["2099-02-29", "2099-04-31T08:00:00Z", "2099-02-29T00:30:00+02:00"]) test("V3-10 impossible snooze " + until + " stays local, including old records", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "Offer again");
  await f.morning([]);
  const id = f.latest();
  const { text } = await f.run(["review", "snooze", id, "all", "--until", until]);
  assert.match(text, /nur.*dies.*Paket/i);
  assert.equal(f.record().items[0].snoozedUntil, "");
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    record.items[0].snoozedUntil = until;
    return record;
  } });
  await f.morning([]);
  assert.deepEqual(f.record().items.map(i => i.target), ["note.md"]);
});

test("V3-10 a valid leap day with an offset remains effective across bundles", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "Keep snoozed");
  await f.morning([]);
  const { text } = await f.run(["review", "snooze", "all", "--until", "2096-02-29T00:30:00+02:00"]);
  assert.match(text, /2096-02-28T22:30:00/);
  await f.morning([]);
  assert.deepEqual(f.record().items, []);
});

test("V3-11 direct preparation uses the policy agent and rejects conflicting ownership before writing", async () => {
  const f = fixture();
  const options = { mutationPolicy: f.policy, proposals: [task()] };
  const result = await runMorningReview(f.context.config, options);
  assert.equal(result.bundle.createdByAgent, agentId);
  assert.equal(f.record().items[0].proposedByAgent, agentId);
  await f.run(["review", "reject", result.bundle.bundleId, "all"]);
  assert.equal(f.record().bundle.status, "reviewed");
  await assert.rejects(prepareReviewBundle(f.context.config, { ...options, agentId: "main" }), /agent/i);
  assert.equal(listOwnedReviewBundles({ policy: f.policy }).length, 1);
});

function legacyTasks(f, status = "pending") {
  const bundleId = f.latest();
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    record.items = record.items.filter(item => item.type === "task_suggestion");
    for (const item of record.items) {
      item.status = status;
      item.applyPreview.payload.sourceTrustLevel = "obsidian_untrusted";
    }
    return record;
  } });
  return bundleId;
}

for (const status of ["pending", "approved"]) test("V4-7 renewal shares maxItems and resumes across sources, " + status, async () => {
  const f = fixture({ enabled: false });
  for (const name of ["a", "b"]) {
    writeFileSync(join(f.vaultPath, name + ".md"), Array.from({ length: 5 }, (_, i) => "- [ ] " + name + i).join("\n"));
  }
  await f.morning([]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(record) {
    record.items = [...new Map(record.items.filter(i => i.type === "task_suggestion").map(i => [i.target, i])).values()];
    return record;
  } });
  const id = legacyTasks(f, status);
  f.context.config.maxItems = 4;
  const fresh = () => f.record().items.filter(item => item.risk === "medium");
  for (const count of [4, 8, 10]) {
    const reply = await f.run(["review", status === "approved" ? "apply" : "approve", id, "all"]);
    assert.equal(fresh().length, count);
    if (count < 10) {
      const remaining = f.record().items.filter(i => i.risk === "low" && i.status !== "stale");
      assert.ok(remaining.length);
      for (const item of remaining) assert.ok(reply.text.includes("review approve " + id + " " + item.id));
    }
  }
  assert.equal(new Set(fresh().map(i => i.applyPreview.payload.text)).size, 10);
  assert.ok(fresh().every(i => !i.approvedPayloadHash && i.status === "pending"));
});

for (const sub of ["approve", "apply"]) test("A12 a long renewal still names the task which has to be repeated and a failed display, " + sub, async () => {
  const f = fixture({ enabled: false });
  f.context.config.maxItems = 300;
  writeFileSync(join(f.vaultPath, "a.md"), Array.from({ length: 201 }, (_, i) => "- [ ] Task " + i).join("\n"));
  await f.morning([]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId: f.latest(), update(record) {
    record.items = record.items.filter(i => i.type === "task_suggestion").slice(0, 1);
    return record;
  } });
  const id = legacyTasks(f, sub === "apply" ? "approved" : "pending"), [old] = f.record().items;
  f.context.config.maxItems = 200;
  writeFileSync(join(f.vaultPath, "plur1bus/review-bundles", id + ".items.json"), "edited");
  const { text } = await f.run(["review", sub, id, "all"]);
  assert.equal(f.record().items.length, 201);
  assert.ok(text.length <= 12_000);
  assert.match(text, /truncated \d+ chars/);
  assert.ok(text.split("\n").includes(`/plur1bus review approve ${id} ${old.id}`));
  // Only apply writes the display.
  if (sub === "apply") assert.ok(text.trimEnd().endsWith("Erneut anzeigen mit /plur1bus review refresh " + id), text.slice(-400));
});

test("A12 a late failure in a long list names the failed task before the finished ones", async () => {
  const f = fixture();
  await f.morning(Array.from({ length: 30 }, (_, i) => proposal("low", { reason: "p" + i, text: "Note " + i })));
  const id = f.latest();
  await f.run(["review", "approve", id, "all"]);
  let writes = 0;
  const { text } = await f.run(["review", "apply", id], { memoryStore() {
    if (++writes === 28) throw new Error("Memory store failed");
    return { memoryId: randomUUID() };
  } });
  const failed = f.record().items.find(item => !item.appliedAt);
  assert.ok(text.includes("unbestätigt: " + failed.id), text);
  assert.ok(text.indexOf("unbestätigt: ") < text.indexOf("Abgeschlossen: "));
  assert.match(text, /Abgeschlossen: .*\(\+7\)/);
});

for (const status of ["rejected", "snoozed"]) test("V4-8 only an explicit ID renews a " + status + " legacy task", async () => {
  const f = fixture({ enabled: false });
  writeFileSync(join(f.vaultPath, "a.md"), "- [ ] Call Pat");
  await f.morning([]);
  const id = legacyTasks(f, status);
  const old = f.record().items[0];
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    record.items.push({ ...proposal("medium"), id: "another", status: "pending" });
    return record;
  } });
  await f.run(["review", "approve", id, "all"]);
  assert.deepEqual(f.record().items.map(i => i.status), [status, "pending"]);
  await f.run(["review", "approve", id, old.id]);
  assert.deepEqual(f.record().items.map(i => i.status), ["stale", "pending", "pending"]);
  assert.equal(f.record().items.at(-1).applyPreview.payload.text, "Call Pat");
});

for (const tokens of [["morning-review"], ["weekly"], ["review", "prepare"]]) test("V4-11 automatic task audit on " + tokens.join(" "), async () => {
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "private.md"), "- [ ] Private task");
  await f.run(tokens);
  assert.deepEqual(f.record().items.map(i => i.status), ["applied", "pending"]);
  const audit = readFileSync(join(f.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8");
  assert.doesNotMatch(audit, /private/i);
  const rows = audit.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.event), ["obsidian.review.approve", "obsidian.review.apply"]);
  for (const row of rows) {
    assert.equal(row.actorId, "auto");
    assert.equal(row.triggeredBy, f.c.userPrincipal);
    assert.deepEqual(row.itemIds, [f.record().items[0].id]);
  }
});

test("V4-11 automatic review never credits the cron destination with a manual action", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  await f.morning([task()], { commandCtx: { origin: "operator" } });
  const audit = readFileSync(join(f.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl"), "utf8");
  assert.ok(audit.includes("obsidian.review.apply"));
  assert.ok(!audit.includes(f.c.userPrincipal));
});

test("V5-4 a failed dashboard refresh preserves evening warnings and read-only backlog commands", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 12) });
  const f = fixture();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    await f.morning([proposal("medium")]);
    ids.push(f.latest());
    t.mock.timers.tick(day);
  }
  await f.run(["review", "approve", f.latest(), f.record().items[0].id]);
  const root = join(f.vaultPath, "plur1bus");
  mkdirSync(join(root, "dashboards"), { recursive: true });
  writeFileSync(join(root, "dashboards/tasks.md"), "private dashboard");
  mkdirSync(join(root, "records/decisions"), { recursive: true });
  writeFileSync(join(root, "records/decisions/old.md"), "---\nplur1bus_id: old\nstatus: pending\ncreatedAt: 2001-02-03\n---\n");
  const reply = await f.run(["evening-review"]);
  assert.deepEqual(reply.reviewRun, { ok: true });
  assert.match(reply.text, /45 Tagen/);
  for (const id of ids) assert.match(reply.text, new RegExp("review (?:show|apply) " + id));
  assert.doesNotMatch(reply.text, /private dashboard|review quickapply/);
  assert.match(reply.text, /^Welche Dateien PLUR1BUS nicht mehr aktualisiert, zeigt \/plur1bus obsidian doctor\./);
  const doctor = JSON.parse((await f.run(["doctor"])).text);
  assert.deepEqual(doctor.warnings.filter(entry => entry.code === "unverified_generated_files").map(entry => [entry.reason, entry.files]),
    [["receipt_missing", ["dashboards/tasks.md"]]]);
  assert.equal(f.writes.length, 0);
});

test("V5-13 the evening lead counts protected decisions independently of content checks", async () => {
  const f = fixture();
  await f.morning([proposal("medium")]);
  const result = runEveningDeepReview({ ...f.context.config, adversarialDeep: { enabled: false } }, {
    agentId, workspaceKey: f.policy.workspaceIdentity, mutationPolicy: f.policy, records: [],
  });
  assert.equal(result.adversarial.reviewed.length, 0);
  assert.match(result.artifact.content, /1 proposal/);
  assert.doesNotMatch(result.artifact.content, /no open items|keine offenen Punkte/);
  assert.ok(result.artifact.content.includes("review show " + f.latest()));
});

for (const enabled of [false, true]) {
  test("V5-2 individual approval explains a blocked source and never recommends applying it, buttons=" + enabled, async () => {
    const f = fixture({ enabled });
    writeFileSync(join(f.vaultPath, "other.md"), "Another note");
    await f.morning([broadImport()]);
    const id = f.latest();
    const item = f.record().items.find(i => i.target === "everything.md");
    const approval = await f.run(["review", "approve", id, item.id]);
    assert.match(approval.text, /Blockiert: 1/);
    assert.match(approval.text, /zu großen Bereich/);
    assert.doesNotMatch(approval.text, /Freigegeben|review apply/);
    assert.equal(f.record().items.find(i => i.id === item.id).status, "pending");
    const quick = await f.run(["review", "quickapply", id, "--items", item.id]);
    assert.match(quick.text, /1 Eintrag blockiert/);
    assert.doesNotMatch(quick.text, /genehmigte Aktion|review apply/);
    assert.equal(f.writes.length, 0);
  });

  test("V5-3 a new merge conflict counts once and leaves an executable task, buttons=" + enabled, async () => {
    const f = fixture({ enabled });
    await f.morning([task(), proposal("low")]);
    const bundleId = f.latest();
    const [todo, note] = f.record().items;
    await f.run(["review", "approve", bundleId, "all"]);
    updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
      Object.assign(record.items[1], { pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } } });
      return record;
    } });
    const { text } = await f.run(["review", "quickapply", bundleId], { inspectReviewWrite: () => "conflict" });
    assert.match(text, /1 Eintrag blockiert/);
    assert.match(text, /1 genehmigte Aktion/);
    assert.ok(text.includes("review reject " + bundleId + " " + note.id), text);
    assert.ok(text.includes("review apply " + bundleId + " --items " + todo.id), text);
    assert.equal(f.writes.length, 0);
  });
}

for (const changed of [true, false]) test("V5-11 legacy task renewal reports the state change, changed source=" + changed, async () => {
  const f = fixture();
  const path = join(f.vaultPath, "task.md");
  writeFileSync(path, "- [ ] Call Pat");
  await f.morning([]);
  const id = legacyTasks(f);
  if (changed) writeFileSync(path, "- [ ] Call Sam");
  const { text } = await f.run(["review", "approve", id, f.record().items[0].id]);
  assert.match(text, /Geändert: 1/);
  assert.match(text, changed ? /Veraltete Aufgaben: 1/ : /Neue Aufgaben zur Einzelfreigabe: 1/);
  assert.doesNotMatch(text, /Keine Entscheidung geändert|review apply/);
  assert.equal(f.record().items[0].status, "stale");
});

test("V5-12 explain includes detected task duplicates without counting another write", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 12) });
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  await f.morning([]);
  t.mock.timers.tick(day);
  await f.morning([]);
  assert.equal(f.record().bundle.taskDuplicates, 1);
  const { text } = await f.run(["review", "explain", f.latest()]);
  assert.match(text, /Aufgaben: 0\nDuplikate: 1/);
});

test("V5-15 a medium-risk checklist switches from individual approval to apply", async () => {
  const f = fixture();
  await f.morning([proposal("medium")]);
  const id = f.latest();
  const item = f.record().items[0].id;
  const checklist = () => readFileSync(join(f.vaultPath, "plur1bus/review-bundles", id + ".md"), "utf8").split("## User Action Checklist")[1];
  assert.ok(checklist().includes("review approve " + id + " " + item));
  assert.doesNotMatch(checklist(), /low-risk|review apply/);
  await f.run(["review", "approve", id, item]);
  await f.run(["review", "refresh", id]);
  assert.ok(checklist().includes("review apply " + id));
  assert.doesNotMatch(checklist(), /review approve|review reject/);
});

test("V5-15 a merge-only checklist offers an individual conflict decision", async () => {
  const f = fixture();
  await f.morning();
  const bundleId = f.latest();
  await f.run(["review", "approve", bundleId, "all"]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    Object.assign(record.items[0], { pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } } });
    return record;
  } });
  await f.run(["review", "apply", bundleId], { inspectReviewWrite: () => "conflict" });
  const md = readFileSync(join(f.vaultPath, "plur1bus/review-bundles", bundleId + ".md"), "utf8");
  assert.ok(md.includes("review reject " + bundleId + " " + f.record().items[0].id));
  assert.doesNotMatch(md, /review approve|review apply|review reject \S+ all/);
});

test("N15-3-1 damaged pointer and corrupt sibling bundle do not block explicit apply of a healthy bundle", async () => {
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "Important architectural note for explicit apply.");
  await f.morning([]);
  const bundleId = f.latest();
  await f.run(["review", "approve", bundleId, "all"]);
  const authRoot = join(f.baseDbPath, ".plur1bus-authority", "obsidian-review", agentId, workspacePoolKey(f.c.workspaceIdentity));
  writeFileSync(join(authRoot, "current-review.json"), "{corrupt-pointer");
  writeFileSync(join(authRoot, "bundles", `rb-${randomUUID()}.json`), "{corrupt-sibling");

  const { text } = await f.run(["review", "apply", bundleId]);
  assert.match(text, /Übernommen: 1/, text);
  assert.equal(f.writes.length, 1);
  assert.equal(loadOwnedReviewBundle({ policy: f.policy, bundleId }).bundle.status, "reviewed");
});

test("N15-3-2 card approve followed by pre-active apply error returns partial and consumes ticket", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning([proposal("low", { text: "first low fact" }), proposal("low", { text: "second low fact" })]);
  const bundleId = f.latest();
  const auditPath = join(f.baseDbPath, ".adaptive-learning", "destructive-ops.jsonl");
  const origAppend = fs.appendFileSync;
  let auditWrites = 0;
  t.mock.method(fs, "appendFileSync", (file, ...args) => {
    if (String(file) === auditPath) {
      auditWrites += 1;
      // 1st write is the approve audit; 2nd write is the apply audit before loop starts (active === null).
      if (auditWrites === 2) throw Object.assign(new Error("audit unavailable"), { code: "EIO" });
    }
    return origAppend.call(fs, file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const reply = await f.tap(f.messages[0], 0);
  assert.ok(reply.text.includes(`/plur1bus review apply ${bundleId} --items`), reply.text);
  assert.equal(reply.retry, undefined);
  assert.equal(f.writes.length, 0);
  assert.match((await f.tap(f.messages[0], 0)).text, /abgelaufen|bearbeitet|nicht mehr aktuell/i);
});

test("N15-3-2 final saveBundleRecord failure after writes returns partial with all completed items", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning([task(), proposal("low", { text: "persisted before final save error" })]);
  const bundleId = f.latest();
  const [taskItem, memItem] = f.record().items;
  await f.run(["review", "approve", bundleId, "all"]);
  const origRename = fs.renameSync;
  let bundleSaves = 0;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (String(dest).endsWith(`${bundleId}.json`)) {
      bundleSaves += 1;
      // 1: task pendingTask, 2: task applied checkpoint, 3: mem applied checkpoint, 4: final saveBundleRecord.
      if (bundleSaves === 4) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return origRename.call(fs, src, dest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const { text } = await f.run(["review", "apply", bundleId]);
  assert.ok(text.includes(taskItem.id) && text.includes(memItem.id), text);
  assert.ok(text.includes(`/plur1bus review apply ${bundleId}`), text);
  assert.doesNotMatch(text, /--items\s*$/m);
});

test("N15-3-3 next-card morningSource error preserves confirmed decision on first item", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  writeFileSync(join(f.vaultPath, "second.md"), "Second item note content for morningSource.");
  await f.morning([proposal("medium", { text: "first direct memory promotion" })]);
  const bundleId = f.latest();
  // Tap "Einzeln prüfen" (index 0 when no low-risk? Wait: second.md is low-risk, so view is button 1).
  const firstCard = await f.tap(f.messages[0], 1);
  assert.ok(f.messages.length >= 2);
  const authRoot = join(f.baseDbPath, ".plur1bus-authority", "obsidian-review", agentId, workspacePoolKey(f.c.workspaceIdentity));
  const origReaddir = fs.readdirSync, bundleFolders = spellings(join(authRoot, "bundles"));
  let failOnce = false;
  t.mock.method(fs, "readdirSync", (dir, ...args) => {
    if (failOnce && bundleFolders.includes(String(dir))) {
      throw Object.assign(new Error("transient io"), { code: "EIO" });
    }
    return origReaddir.call(fs, dir, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const origStore = f.context.memoryStore;
  f.context.memoryStore = (arg) => {
    const res = origStore(arg);
    // Trip bundles readdir right after first item writes so loading next card's morningSource fails.
    failOnce = true;
    return res;
  };
  const reply = await f.tap(f.messages.at(-1), 0);
  assert.equal(f.writes.length, 1);
  assert.equal(reply.retry, undefined);
  assert.ok(reply.text.includes(bundleId), reply.text);
  assert.match(reply.text, /übernommen|gespeichert/i);
});

test("N15-3-4 autoApproveAndApplyLowRisk checkpoints non-task memory writes before a subsequent item fails", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "a.md"), "First auto-applied note for checkpoint verification.");
  writeFileSync(join(f.vaultPath, "b.md"), "Second auto-applied note that fails on store.");
  let calls = 0;
  const result = await runMorningReview(f.context.config, {
    agentId,
    mutationPolicy: f.policy,
    morningButtons: true,
    logger: f.host.logger,
    memoryStore({ payload }) {
      calls += 1;
      if (calls === 2) throw new Error("embedding failed on second item");
      return { details: { id: randomUUID(), action: "created", text: payload.text } };
    },
  });
  assert.equal(result.error, "auto_apply_failed");
  const saved = f.record();
  assert.equal(saved.items.filter(i => i.status === "applied").length, 1);
  assert.equal(result.autoApply?.writes?.memories, 1);
  assert.equal(result.applied, true);
});

test("N15-3-5 mixed workspaces and global vaultPath still expires bundles of sole global vault owner", async () => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const f = fixture({ agentId: "main" });
  const otherVault = makeTempDir("other-ws-vault-");
  const otherCtx = resolveMemoryRequestContext({
    agentId: "bernhardine", channel: "telegram", accountId,
    sessionKey: "agent:bernhardine:telegram:default:direct:42", userId: senderId, chatId: senderId,
    chatKind: "private", workspaceDir: otherVault, conversationPrincipal: "proved",
  });
  recordOwnedVaultConfirmation({
    baseDbPath: f.baseDbPath, memoryCtx: f.c, vaultPath: f.vaultPath,
    confirmationValidated: true, confirmationNonce: randomUUID(),
  });
  await f.morning();
  const id = f.latest();
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    record.bundle.createdAt = "2020-01-01T00:00:00Z";
    return record;
  } });
  const service = createObsidianBridgeService({
    enabled: true, dryRun: false, watch: false,
    vaultPath: f.vaultPath,
    workspaces: [{ agent_id: "bernhardine", workspace_id: otherCtx.workspaceIdentity, path: otherVault }],
  }, {
    baseDbPath: f.baseDbPath,
    mutationPolicyForWorkspace(workspace) {
      return parseObsidianCommandPlan(["dashboards", "build"], {
        memoryCtx: { agentId: workspace.agentId, workspaceIdentity: workspace.workspaceId },
        baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true, dashboardService: true,
      }).mutationPolicy;
    },
  });
  await service.rebuildDashboards();
  assert.equal(loadOwnedReviewBundle({ policy: f.policy, bundleId: id }).bundle.status, "expired");
});

test("N15-3-6 legacy null pointer without latestBundleId repairs on newer published bundle", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  const authRoot = join(f.baseDbPath, ".plur1bus-authority", "obsidian-review", agentId, workspacePoolKey(f.c.workspaceIdentity));
  mkdirSync(authRoot, { recursive: true });
  writeFileSync(join(authRoot, "current-review.json"), JSON.stringify({ bundleId: null }));

  const origRename = fs.renameSync;
  let blockedPointerOnce = false;
  t.mock.method(fs, "renameSync", (src, dest) => {
    if (!blockedPointerOnce && String(dest).endsWith("current-review.json")) {
      blockedPointerOnce = true;
      throw Object.assign(new Error("transient pointer failure"), { code: "EIO" });
    }
    return origRename.call(fs, src, dest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  await f.morning();
  const id = f.latest();
  assert.equal(blockedPointerOnce, true);
  assert.equal(isCurrentReviewBundle(f.policy, id), true);
  assert.equal(JSON.parse(readFileSync(join(authRoot, "current-review.json"), "utf8")).bundleId, id);
});

test("N15-3-8/N15-5-6 quickapply closes empty open bundles with morningButtons=true and surfaces existing merge conflicts", async () => {
  const f = fixture({ enabled: true });
  // Part 1: empty open bundle (e.g. from morningButtons=false or legacy) closes on quickapply.
  await f.morning([]);
  const emptyId = f.latest();
  updateOwnedReviewBundle({ policy: f.policy, bundleId: emptyId, update(record) {
    record.bundle.status = "pending_user_review";
    record.items = [];
    record.hygieneItems = [];
    return record;
  } });
  await f.run(["review", "quickapply", emptyId]);
  assert.equal(loadOwnedReviewBundle({ policy: f.policy, bundleId: emptyId }).bundle.status, "reviewed");

  // Part 2: bundle with only an unresolved merge conflict still emits review.mergePending + reject hint.
  await f.morning([proposal("medium")]);
  const mergeId = f.latest();
  const item = loadOwnedReviewBundle({ policy: f.policy, bundleId: mergeId }).items[0];
  updateOwnedReviewBundle({ policy: f.policy, bundleId: mergeId, update(record) {
    Object.assign(record.items[0], {
      status: "approved",
      blockedReason: "merge_conflict",
      pendingMemoryId: randomUUID(),
      pendingMerge: { original: { id: randomUUID() } },
    });
    return record;
  } });
  const { text } = await f.run(["review", "quickapply", mergeId]);
  assert.ok(text.includes(`/plur1bus review reject ${mergeId} ${item.id}`), text);
});

test("N15-3-9 vaultFilter propagates non-ENOENT filesystem errors instead of returning empty", async (t) => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning();
  const origRealpath = fs.realpathSync;
  t.mock.method(fs, "realpathSync", (p, ...args) => {
    if (String(p) === f.vaultPath) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return origRealpath.call(fs, p, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  assert.throws(
    () => listOwnedReviewBundles({ policy: f.policy, vaultPath: f.vaultPath }),
    (err) => err?.code === "EACCES",
  );
});

test("N15-5-10 quickapply keeps an approved knowledge_update visible even when another item was applied", async () => {
  const f = fixture({ enabled: true });
  await f.morning([
    proposal("low", { text: "low risk note" }),
    proposal("medium", { type: "knowledge_update", text: "knowledge patch", reason: "Update KNOWLEDGE" }),
  ]);
  const bundleId = f.latest();
  const ku = f.record().items.find(i => i.type === "knowledge_update");
  await f.run(["review", "approve", bundleId, ku.id]);
  const { text } = await f.run(["review", "quickapply", bundleId]);
  assert.match(text, /1 .*übernommen|1 .*gespeichert/i, text);
  assert.match(text, /1 genehmigte Aktion|review apply/, text);
  assert.ok(text.includes(bundleId), text);
});

test("N15-5-11 ReviewBundle markdown lists unresolved merge conflicts under Conflicts and counts them in the lead", async () => {
  const f = fixture();
  await f.morning();
  const bundleId = f.latest();
  await f.run(["review", "approve", bundleId, "all"]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    Object.assign(record.items[0], { pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } } });
    return record;
  } });
  await f.run(["review", "apply", bundleId], { inspectReviewWrite: () => "conflict" });
  const md = readFileSync(join(f.vaultPath, "plur1bus/review-bundles", bundleId + ".md"), "utf8");
  const conflictSection = md.split("## Conflicts")[1].split("## Stale Knowledge")[0];
  assert.ok(conflictSection.includes(f.record().items[0].id) && conflictSection.includes("merge_conflict"), conflictSection);
  assert.doesNotMatch(conflictSection, /No conflicts generated/);
  assert.match(md, /1 conflict/);
});

test("T5-29 localizes review blocked reasons, missing bundle errors, German card metadata and English report leads", async () => {
  const f = fixture();
  // 1. Missing bundle returns localized German text instead of English JSON.
  const missingId = `rb-${randomUUID()}`;
  const missingReply = await f.run(["review", "show", missingId]);
  assert.match(missingReply.text, /Review-Paket .* nicht gefunden/, missingReply.text);
  assert.doesNotMatch(missingReply.text, /ReviewBundle not found/);

  // 2. German morning card localizes type, category and scope.
  await f.morning([proposal("low", { text: "localized card body", category: "fact", scope: "agent-private" })]);
  const bundleId = f.latest();
  // Inspect English Markdown report lead (must not contain German lead prose).
  const md = readFileSync(join(f.vaultPath, "plur1bus/review-bundles", bundleId + ".md"), "utf8");
  assert.doesNotMatch(md, /Dieser Durchlauf/);
  assert.match(md, /This run surfaced/);

  // Open individual review card on Telegram (button 1 = "Einzeln prüfen").
  await f.tap(f.messages[0], 1);
  const cardText = f.messages.at(-1).text;
  assert.match(cardText, /Erinnerungsvorschlag/, cardText);
  assert.match(cardText, /Fakt/, cardText);
  assert.match(cardText, /Privat \(Agent\)/, cardText);
  assert.doesNotMatch(cardText, /\bmemory_promotion\b|\bagent-private\b/);

  // A category without a label is shown as it is, even if an object has a property of that name.
  await f.morning([proposal("low", { text: "another card body", category: "constructor" })]);
  await f.tap(f.messages.at(-1), 1);
  assert.match(f.messages.at(-1).text, /· "constructor" ·/);

  // 3. German review explain localizes previously untranslated blockedReason strings.
  const reasons = [
    "New task approval required",
    "No verified task source",
    "Task renewal pending",
    "source path missing: notes/gone.md",
    "target hash mismatch",
    "Individual approval required",
    "task_receipt_conflict",
  ];
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    record.items = reasons.map((reason, idx) => ({
      ...record.items[0],
      id: `rbi-00000000-0000-4000-8000-0000000009${String(idx).padStart(2, "0")}`,
      status: "blocked",
      blockedReason: reason,
    }));
    return record;
  } });
  const explain1 = await f.run(["review", "explain", bundleId]);
  const explain2 = await f.run(["review", "explain", bundleId, "2"]);
  const explainText = `${explain1.text}\n${explain2.text}`;
  assert.match(explainText, /Neue Einzelfreigabe der Aufgabe erforderlich/);
  assert.match(explainText, /Keine geprüfte Aufgabenquelle gefunden/);
  assert.match(explainText, /Weitere Aufgaben stehen zur Erneuerung aus/);
  assert.match(explainText, /Quelldatei fehlt: notes\/gone\.md/);
  assert.match(explainText, /Die Zieldatei wurde geändert/);
  assert.match(explainText, /Einzelfreigabe erforderlich/);
  assert.match(explainText, /Aufgabenbeleg unklar/);
  for (const raw of reasons) {
    assert.ok(!explainText.includes(raw), `untranslated reason leaked: ${raw}\n${explainText}`);
  }
});

test("N16-3-1/N16-4-2 inspectTaskReceipt refuses an intra-vault symlink instead of reading outside the vault", {
  skip: process.platform === "win32" && "symlinks require elevated privileges on win32",
}, async () => {
  const { symlinkSync, unlinkSync, mkdirSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const f = fixture();
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Ship task safely");
  await f.morning();
  const bundleId = f.latest();
  const taskItem = f.record().items.find(i => i.type === "task_suggestion");
  assert.ok(taskItem);
  await f.run(["review", "approve", bundleId, taskItem.id]);

  // Simulate an interrupted write where pendingTask points to task-suggestions.md,
  // then replace task-suggestions.md with a symlink escaping the vault.
  const taskFile = join(f.vaultPath, "plur1bus/tasks/task-suggestions.md");
  mkdirSync(join(f.vaultPath, "plur1bus/tasks"), { recursive: true });
  const outsideDir = makeTempDir("n16-3-1-outside-");
  const outsideFile = join(outsideDir, "fake-tasks.md");
  writeFileSync(outsideFile, "empty outside file\n");
  if (existsSync(taskFile)) unlinkSync(taskFile);
  symlinkSync(outsideFile, taskFile);

  const sha = text => createHash("sha256").update(text).digest("hex");
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    const item = record.items.find(i => i.id === taskItem.id);
    item.pendingTask = { id: "task-fake", targetHash: sha(taskFile), blockHash: sha("fake-block") };
    return record;
  } });

  // Must treat symlink as unreadable receipt conflict (null), never "missing" or "applied".
  const reply = await f.run(["review", "apply", bundleId, "--items", taskItem.id]);
  assert.match(reply.text, /Aufgabenbeleg unklar|task_receipt_conflict|blockiert/i, reply.text);
  assert.ok(f.record().items.find(i => i.id === taskItem.id).pendingTask, "pendingTask must stay intact on symlink conflict");
});

test("N16-3-2 prepareReviewBundle preserves auto_apply_failed when reloading the bundle also fails", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture({ autoApplyLowRisk: true });
  writeFileSync(join(f.vaultPath, "a.md"), "- [ ] Auto apply task");

  const origRead = fs.readFileSync;
  let readsOfBundle = 0;
  t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (typeof path === "string" && path.includes(".plur1bus-authority") && path.endsWith(".json") && path.includes("rb-")) {
      readsOfBundle += 1;
      // Fail once bundle has been created and autoApproveAndApplyLowRisk + reload try to read it.
      if (readsOfBundle >= 1) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
    }
    return origRead(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const reply = await f.run(["morning-review"]);
  assert.equal(reply.reviewRun?.ok, false);
  assert.equal(reply.reviewRun?.code, "auto_apply_failed", JSON.stringify(reply.reviewRun));
});

test("N16-3-3 partial apply after failed final save does not recommend unrestricted review apply when other approvals remain", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  await f.morning([
    proposal("low", { text: "low item to apply" }),
    proposal("high", { text: "high item already approved separately" }),
  ]);
  const bundleId = f.latest();
  const [lowItem, highItem] = f.record().items;
  await f.run(["review", "approve", bundleId, highItem.id]);
  await f.run(["review", "approve", bundleId, lowItem.id]);

  // Fail only the final saveBundleRecord after lowItem has been checkpointed as applied.
  const origRename = fs.renameSync;
  let bundleSaves = 0;
  t.mock.method(fs, "renameSync", (src, dst, ...args) => {
    if (typeof dst === "string" && dst.includes(".plur1bus-authority") && dst.includes(bundleId) && dst.endsWith(".json")) {
      bundleSaves += 1;
      // Save 1 = lowItem checkpoint, Save 2 = final saveBundleRecord after loop.
      if (bundleSaves === 2) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return origRename(src, dst, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const reply = await f.run(["review", "apply", bundleId, "--items", lowItem.id]);
  assert.ok(reply.text.includes(lowItem.id), reply.text);
  assert.match(reply.text, new RegExp(`/plur1bus review explain ${bundleId}`), reply.text);
  assert.doesNotMatch(reply.text, new RegExp(`/plur1bus review apply ${bundleId}(?:$|\\n)`), reply.text);
});

test("N16-3-4 missing legacy bundle ID on a symlinked vault returns REVIEW_BUNDLE_NOT_FOUND without leaking vault path", {
  skip: process.platform === "win32" && "symlinks require elevated privileges on win32",
}, async () => {
  const { symlinkSync } = await import("node:fs");
  const realVault = makeTempDir("n16-3-4-real-");
  const aliasParent = makeTempDir("n16-3-4-alias-");
  const aliasVault = join(aliasParent, "vault-link");
  symlinkSync(realVault, aliasVault);

  const f = fixture({ vaultPath: aliasVault });
  const reply = await f.run(["review", "show", "rb-2026-01-01-0900"]);
  assert.match(reply.text, /nicht gefunden/i, reply.text);
  assert.ok(!reply.text.includes(realVault) && !reply.text.includes(aliasVault), `vault path leaked: ${reply.text}`);
});

function cardDigest(f) {
  const stableJson = (v) => Array.isArray(v) ? `[${v.map(stableJson).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`
    : JSON.stringify(v);
  return "sha256:" + createHash("sha256").update(stableJson([f.vaultPath, f.record()])).digest("hex");
}

test("N16-5-2 quickapply and morning card clicks always surface unresolved merge conflicts with reject command", async () => {
  // 1. Mixed low-risk proposal + existing unresolved merge conflict under quickapply (buttons on & buttons off)
  for (const enabled of [true, false]) {
    const f = fixture({ enabled });
    await f.morning([
      proposal("low", { text: "fresh low risk item" }),
      proposal("medium", { text: "existing conflicted merge item" }),
    ]);
    const bundleId = f.latest();
    const conflictItem = f.record().items.find(i => i.risk === "medium");
    updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
      const target = record.items.find(i => i.id === conflictItem.id);
      Object.assign(target, {
        status: "approved",
        pendingMemoryId: randomUUID(),
        pendingMerge: { original: { id: randomUUID() } },
        blockedReason: "merge_conflict",
      });
      return record;
    } });
    const { text } = await f.run(["review", "quickapply", bundleId]);
    assert.ok(text.includes(`/plur1bus review reject ${bundleId} ${conflictItem.id}`), `enabled=${enabled}:\n${text}`);
  }

  // 2. Single morning card click ("accept") hitting a newly detected merge_conflict
  const f = fixture({ enabled: true });
  await f.morning([proposal("medium", { text: "interrupted merge card item" })]);
  const bundleId = f.latest();
  const item = f.record().items[0];
  await f.run(["review", "approve", bundleId, item.id]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    Object.assign(record.items[0], {
      pendingMemoryId: randomUUID(),
      pendingMerge: { original: { id: randomUUID() } },
    });
    return record;
  } });
  const digest = cardDigest(f);
  const cardRes = await f.run(["review", "quickapply", bundleId], {
    inspectReviewWrite: () => "conflict",
    morningAction: { bundleId, action: "accept", digest },
  });
  const cardText = cardRes.morningResult?.text || "";
  assert.ok(cardText.includes(`/plur1bus review reject ${bundleId} ${item.id}`), JSON.stringify(cardRes));
});

test("T5-29 (R16) English markdown findings, remaining localized reasons and memory_demotion/tombstone card labels", async () => {
  const f = fixture();
  await f.morning([
    proposal("low", { type: "memory_demotion", text: "demote outdated claim", category: "fact", scope: "agent-private" }),
  ]);
  const bundleId = f.latest();
  // Markdown report Maintenance Findings must stay English even with default German locale.
  const md = readFileSync(join(f.vaultPath, "plur1bus/review-bundles", bundleId + ".md"), "utf8");
  assert.doesNotMatch(md, /Obsidian-Bridge-Modus|Dashboard-Link zu prüfen|Interner Block wurde verändert/);

  // Morning card localizes memory_demotion in German.
  await f.tap(f.messages[0], 1);
  const cardText = f.messages.at(-1).text;
  assert.match(cardText, /Herabstufung/, cardText);
  assert.doesNotMatch(cardText, /\bmemory_demotion\b/);

  // Explain localizes all remaining active English reasons.
  const reasons = [
    "New summary approval required",
    "Direct KNOWLEDGE.md mutation is forbidden; use an approval-gated proposal.",
    "Direct KNOWLEDGE.md overwrite is forbidden.",
    "Assistant-only assertions cannot be promoted to trusted/global memory.",
    "Assistant-only assertion cannot be promoted to trusted/global memory.",
    "agent_private content cannot move to workspace_shared without explicit user approval.",
    "workspace_shared content cannot move to global_user without explicit global approval policy.",
    "workspace_shared to global_user requires explicit global approval.",
    "MemoryCandidate is no longer pending.",
    "Adversarial review blocks this item.",
  ];
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    record.items = reasons.map((reason, idx) => ({
      ...record.items[0],
      id: `rbi-00000000-0000-4000-8000-0000000010${String(idx).padStart(2, "0")}`,
      status: "blocked",
      blockedReason: reason,
    }));
    return record;
  } });
  const pages = [];
  for (const p of ["1", "2", "3"]) pages.push((await f.run(["review", "explain", bundleId, p])).text);
  const explainText = pages.join("\n");
  for (const raw of reasons) {
    assert.ok(!explainText.includes(raw), `untranslated reason leaked: ${raw}\n${explainText}`);
  }
  assert.match(explainText, /Zusammenfassung geändert/);
  assert.match(explainText, /Erinnerungskandidat steht nicht mehr zur Prüfung offen/);
  assert.match(explainText, /Sicherheitsprüfung blockiert diesen Eintrag/);
});

test("N17-3-1 ~/ vaultPath expands in vault-confirm and mixed-config expiry sweep", async (t) => {
  const { homedir } = await import("node:os");
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const fakeHome = makeTempDir("n17-3-1-home-");
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  const relVault = `n17-3-1-vault-${randomUUID().slice(0, 8)}`;
  const realVault = join(homedir(), relVault);
  mkdirSync(realVault, { recursive: true });
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    rmSync(realVault, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });
  const baseDbPath = makeTempDir("n17-3-1-db-");
  const memoryCtx = {
    agentId: "main", workspaceIdentity: "workspace:v1:main", workspaceId: "workspace:v1:main",
    userId: "owner", chatId: "owner", chatKind: "private", conversationPrincipal: "conv:main",
  };
  const confirmationStore = new Map();
  const rawConfig = { enabled: true, mode: "apply", allowWrite: true, vaultPath: `~/${relVault}`, reviewRoot: "plur1bus" };
  const prep = await handleObsidianBridgeCommand(["vault-confirm", "prepare"], {
    config: rawConfig, baseDbPath, memoryCtx, confirmationStore,
    commandCtx: { agentId: "main", userId: "owner", senderId: "owner", chatId: "owner", chatType: "private", chatKind: "private" },
    pluginConfig: { baseDbPath, security: { allowedUserIds: ["owner"] } },
  });
  const prepParsed = JSON.parse(prep.text);
  assert.equal(prepParsed.ok, true, prep.text);

  // Confirm vault and verify mixed-config expiry sweep expires stale bundle even with ~/ vaultPath + workspaces[]
  recordOwnedVaultConfirmation({ vaultPath: realVault, baseDbPath, memoryCtx, confirmationValidated: true, confirmationNonce: randomUUID() });
  const policy = parseObsidianCommandPlan(["review", "apply"], {
    memoryCtx, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true,
  }).mutationPolicy;
  const old = await handleObsidianBridgeCommand(["morning-review"], {
    config: rawConfig, baseDbPath, memoryCtx, vaultConfirmed: true,
    commandCtx: { agentId: "main", userId: "owner", senderId: "owner", chatId: "owner", chatType: "private", chatKind: "private" },
    pluginConfig: { baseDbPath, security: { allowedUserIds: ["owner"] } },
    proposals: [proposal("low")],
  });
  assert.equal(old.reviewRun?.ok, true);
  const bundleId = listOwnedReviewBundles({ policy, vaultPath: realVault })[0].bundle.bundleId;
  updateOwnedReviewBundle({ policy, bundleId, update(record) {
    record.bundle.createdAt = "2020-01-01T00:00:00.000Z";
    return record;
  } });
  const svc = createObsidianBridgeService({
    enabled: true, mode: "apply", allowWrite: true, watch: false,
    vaultPath: `~/${relVault}`,
    workspaces: [{ agent_id: "main", workspace_id: "main", path: realVault }],
  }, {
    baseDbPath,
    reviewWorkspaceIdentity: async () => "workspace:v1:main",
    mutationPolicyForWorkspace: (ws) => parseObsidianCommandPlan(["dashboards", "build"], {
      memoryCtx: { agentId: ws.agentId, workspaceIdentity: ws.workspaceId, workspaceId: ws.workspaceId },
      baseDbPath, mode: "apply", allowWrite: true, dashboardService: true,
      vaultConfirmed: Boolean(ws.path && !String(ws.path).startsWith("~/")),
    }).mutationPolicy,
  });
  await svc.rebuildDashboards({ lancedbRecords: [] });
  const after = loadOwnedReviewBundle({ policy, vaultPath: realVault, bundleId });
  assert.equal(after.bundle.status, "expired");
});

test("N17-3-2 morningDecision returns stale instead of throwing REVIEW_BUNDLE_NOT_FOUND after vault switch", async () => {
  const f = fixture({ enabled: true });
  await f.morning([proposal("low")]);
  const bundleId = f.latest();
  const secondVault = makeTempDir("n17-3-2-v2-");
  recordOwnedVaultConfirmation({ vaultPath: secondVault, baseDbPath: f.baseDbPath, memoryCtx: f.c, confirmationValidated: true, confirmationNonce: randomUUID() });

  // Switch vaultPath to V2 while current-review.json still points to V1's bundle
  const res = await handleObsidianBridgeCommand(["review", "quickapply", bundleId], {
    config: { ...f.context.config, vaultPath: secondVault },
    baseDbPath: f.baseDbPath,
    memoryCtx: f.c,
    commandCtx: f.context.commandCtx,
    pluginConfig: f.cfg,
    vaultConfirmed: true,
    morningAction: { bundleId, action: "summary", digest: "sha256:any" },
  });
  assert.deepEqual(res.morningResult, { stale: true });
});

test("N17-3-3/N18-3-1 symlinked reviewRoot and subdirs block display, layout writes, conflict report, and external walks", {
  skip: process.platform === "win32" && "symlinks require elevated privileges on win32",
}, async () => {
  const { readdirSync, rmSync, symlinkSync } = await import("node:fs");
  const { generateConflictReport, runVaultDoctor } = await import("../lib/obsidian-control-room.js");
  const f = fixture({ enabled: false });
  const outside = makeTempDir("n17-3-3-out-");
  writeFileSync(join(outside, "external-secret.md"), "PLUR1BUS [[secret-outside-link]]\n");
  rmSync(join(f.vaultPath, "plur1bus"), { recursive: true, force: true });
  symlinkSync(outside, join(f.vaultPath, "plur1bus"));
  await f.morning([proposal("low")]);
  const bundleId = f.latest();
  assert.equal(existsSync(join(outside, "review-bundles", `${bundleId}.md`)), false);
  assert.equal(existsSync(join(outside, "review-bundles", `${bundleId}.items.json`)), false);
  assert.equal(existsSync(join(outside, "README.md")), false);
  assert.equal(existsSync(join(outside, "managed-blocks.log.jsonl")), false);
  assert.deepEqual(readdirSync(outside), ["external-secret.md"], "no layout subdirectories or files created outside vault");

  // Vault doctor must report review_root_symlink_blocked and never walk external files
  const doc = runVaultDoctor(f.context.config, { agentId: f.c.agentId, workspaceKey: f.c.workspaceKey, mutationPolicy: f.policy });
  assert.equal(doc.ok, false);
  assert.ok(doc.criticalFindings.some((entry) => entry.code === "review_root_symlink_blocked"));
  assert.equal(JSON.stringify(doc).includes("secret-outside-link"), false);
  assert.equal(JSON.stringify(doc).includes("external-secret.md"), false);

  // generateConflictReport must fail closed with symlink_blocked and write nothing outside
  const conflictRes = generateConflictReport(f.context.config, { agentId: f.c.agentId, workspaceKey: f.c.workspaceKey, mutationPolicy: f.policy });
  assert.equal(conflictRes.ok, false);
  assert.deepEqual(conflictRes.conflict, { type: "symlink_blocked" });
  assert.deepEqual(readdirSync(outside), ["external-secret.md"]);

  // Symlinked subdirectory plur1bus/dashboards -> outside2 must block before creating bases/
  const f2 = fixture({ enabled: false });
  const outside2 = makeTempDir("n18-3-1-sub-");
  mkdirSync(join(f2.vaultPath, "plur1bus"), { recursive: true });
  rmSync(join(f2.vaultPath, "plur1bus", "dashboards"), { recursive: true, force: true });
  symlinkSync(outside2, join(f2.vaultPath, "plur1bus", "dashboards"));
  const subConflict = generateConflictReport(f2.context.config, { agentId: f2.c.agentId, workspaceKey: f2.c.workspaceKey, mutationPolicy: f2.policy });
  assert.equal(subConflict.ok, false);
  assert.deepEqual(subConflict.conflict, { type: "symlink_blocked" });
  assert.deepEqual(readdirSync(outside2), [], "must not create dashboards/bases outside vault");
});

test("N17-3-4 prepared_merge_stale after receipt=merge re-runs revalidateItem and does not mark fresh store as recovered", async () => {
  // 1) Changed source file after receipt=merge -> prepared_merge_stale must block instead of bypassing revalidateItem
  const f1 = fixture({ enabled: false });
  writeFileSync(join(f1.vaultPath, "src.md"), "Original content for merge test.\n");
  await f1.morning([]);
  const id1 = f1.latest();
  const item1 = f1.record().items.find(i => i.type === "note_import_candidate");
  assert.ok(item1);
  await f1.run(["review", "approve", id1, item1.id]);
  updateOwnedReviewBundle({ policy: f1.policy, bundleId: id1, update(record) {
    const target = record.items.find(i => i.id === item1.id);
    Object.assign(target, { pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } } });
    return record;
  } });
  // Mutate source file after approval
  writeFileSync(join(f1.vaultPath, "src.md"), "Tampered content after approval.\n");
  let storeCalls1 = 0;
  await f1.run(["review", "apply", id1], {
    inspectReviewWrite: () => "merge",
    memoryStore: async ({ reviewWrite }) => {
      storeCalls1 += 1;
      if (reviewWrite?.resumeMerge) return { details: { action: "prepared_merge_stale" } };
      return { details: { action: "stored", id: randomUUID() } };
    },
  });
  assert.equal(storeCalls1, 1, "must not proceed to fresh store when source file changed");
  assert.notEqual(f1.record().items.find(i => i.id === item1.id).status, "applied");

  // 2) Unchanged source file after receipt=merge -> prepared_merge_stale stores fresh row without item.recovered=true
  const f2 = fixture({ enabled: false });
  writeFileSync(join(f2.vaultPath, "ok.md"), "Clean content for merge fallback.\n");
  await f2.morning([]);
  const id2 = f2.latest();
  const item2 = f2.record().items.find(i => i.type === "note_import_candidate");
  assert.ok(item2);
  await f2.run(["review", "approve", id2, item2.id]);
  updateOwnedReviewBundle({ policy: f2.policy, bundleId: id2, update(record) {
    const target = record.items.find(i => i.id === item2.id);
    Object.assign(target, { pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } } });
    return record;
  } });
  let storeCalls2 = 0;
  const freshId = randomUUID();
  await f2.run(["review", "apply", id2], {
    inspectReviewWrite: () => "merge",
    memoryStore: async ({ reviewWrite }) => {
      storeCalls2 += 1;
      if (reviewWrite?.resumeMerge) return { details: { action: "prepared_merge_stale" } };
      return { details: { action: "stored", id: freshId } };
    },
  });
  assert.equal(storeCalls2, 2);
  const after2 = f2.record().items.find(i => i.id === item2.id);
  assert.equal(after2.status, "applied");
  assert.equal(after2.appliedMemoryId, freshId);
  assert.equal(after2.recovered, undefined);
});

test("N17-5-3 rejecting a morning card with merge_conflict names the item selector and omits contradictory rejectDone", async () => {
  const f = fixture({ enabled: true });
  await f.morning([proposal("medium", { text: "conflict on reject" })]);
  const bundleId = f.latest();
  const item = f.record().items[0];
  await f.run(["review", "approve", bundleId, item.id]);
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    Object.assign(record.items[0], {
      pendingMemoryId: randomUUID(),
      pendingMerge: { original: { id: randomUUID() } },
    });
    return record;
  } });
  const digest = cardDigest(f);
  const cardRes = await f.run(["review", "quickapply", bundleId], {
    inspectReviewWrite: () => "conflict",
    morningAction: { bundleId, action: "reject", digest },
  });
  const cardText = cardRes.morningResult?.text || "";
  assert.ok(cardText.includes(item.id), `expected item selector ${item.id} in:\n${cardText}`);
  assert.doesNotMatch(cardText, /Auswahl\s*\n/, cardText);
  assert.match(cardText, /Beide Fassungen bleiben erhalten/);
  assert.doesNotMatch(cardText, /Auswahl verworfen\./);
});

test("N18-5-2 rejecting hygieneItems in a maintenance-only bundle still outputs rejectDone confirmation", async () => {
  const f = fixture({ enabled: false });
  mkdirSync(join(f.vaultPath, "plur1bus"), { recursive: true });
  writeFileSync(join(f.vaultPath, "plur1bus", "hygiene-trigger.md"), "PLUR1BUS [[UnresolvedHygieneTarget]]\n");
  await f.morning([]);
  const bundleId = f.latest();
  const rec = f.record();
  assert.equal(rec.items.length, 0);
  assert.ok((rec.hygieneItems || []).length > 0, "maintenance-only bundle has hygieneItems");
  const rejected = await f.run(["review", "reject", bundleId, "all"]);
  assert.match(rejected.text, /Auswahl verworfen\.|Selection rejected\./, rejected.text);
});

test("N26-3-1 autoApproveAndApplyLowRisk gates knowledge_update on knowledge_write and task_suggestion on vault_write", async () => {
  // 1. Morning-review (review_write + vault_write, no knowledge_write) must leave low-risk knowledge_update pending.
  const f = fixture({ autoApplyLowRisk: true });
  const knowledgeProposal = {
    id: "know-n26-1",
    type: "knowledge_update",
    risk: "low",
    title: "Low-risk knowledge update",
    summary: "Keep pending without knowledge_write",
    reason: "low risk test",
    action: "update knowledge",
    sourceRefs: ["note.md"],
    applyPreview: { payload: { text: "Knowledge fact", category: "fact", importance: 0.7 } },
    adversarialReview: { status: "pass", checks: [] },
  };
  const morningReply = await f.morning([knowledgeProposal]);
  assert.notEqual(morningReply.ok, false, "morning review must not fail with auto_apply_failed");
  const rec = f.record();
  const knowItem = rec.items.find((item) => item.id === "know-n26-1");
  assert.ok(knowItem, "knowledge_update item exists in bundle");
  assert.equal(knowItem.status, "pending", "knowledge_update must remain pending without knowledge_write");
  assert.equal(knowItem.approvedPayloadHash || "", "", "knowledge_update must not receive an approval hash");

  // 2. Direct autoApproveAndApplyLowRisk with review_write only (no vault_write) must leave task_suggestion pending.
  const f3 = fixture({ autoApplyLowRisk: false });
  writeFileSync(join(f3.vaultPath, "task-note.md"), "- [ ] Low risk task item\n");
  await f3.morning([]);
  const bundleId3 = f3.latest();
  const reviewOnlyPolicy = parseObsidianCommandPlan(["review", "approve", bundleId3, "all"], {
    memoryCtx: f3.c,
    baseDbPath: f3.baseDbPath,
    mode: "apply",
    allowWrite: true,
    vaultConfirmed: true,
  }).mutationPolicy;
  const autoRes = await autoApproveAndApplyLowRisk(
    { ...f3.context.config, autoApplyLowRisk: true },
    bundleId3,
    {
      vaultPath: f3.vaultPath,
      workspaceDir: f3.vaultPath,
      baseDbPath: f3.baseDbPath,
      memoryCtx: f3.c,
      mutationPolicy: reviewOnlyPolicy,
    },
  );
  assert.equal(autoRes.autoApproved, 0);
  assert.equal(autoRes.autoApplied, 0);
  assert.equal(f3.record().items[0].status, "pending", "task_suggestion must stay pending without vault_write");
});

test("N26-3-2 and N26-3-3: discoverObsidianWorkspaces handles missing path / workspaceDir / workspacePath and writeDiscoveredObsidianWorkspaces redacts malformed JSON", async () => {
  const { discoverObsidianWorkspaces, writeDiscoveredObsidianWorkspaces } = await import("../lib/obsidian-bridge.js");
  const wsA = makeTempDir("n26-3-2-a-");
  const wsB = makeTempDir("n26-3-2-b-");
  const backupDir = makeTempDir("n26-3-3-bak-");
  const cfgDir = makeTempDir("n26-3-3-cfg-");
  try {
    const discovered = discoverObsidianWorkspaces({
      vaultPath: wsA,
      workspaces: [
        { agent_id: "no-path", workspace_id: "no-path", tombstoneOnDelete: false },
        { agent_id: "empty-path", path: "   " },
        { agent_id: "via-dir", workspaceDir: wsA },
        { agent_id: "via-path", workspacePath: wsB },
      ],
    });
    assert.deepEqual(
      discovered.map((w) => w.agentId),
      ["via-dir", "via-path"],
    );

    const cfgPath = join(cfgDir, "openclaw.json");
    const secretSnippet = "sk-secret-token-should-not-leak";
    writeFileSync(cfgPath, `{"apiKey": ${secretSnippet}}`, "utf8");
    const f = fixture();
    const policy = parseObsidianCommandPlan(["discover", "workspaces", "--write", "--backup-dir", backupDir], {
      memoryCtx: f.c,
      baseDbPath: f.baseDbPath,
      mode: "apply",
      allowWrite: true,
      vaultConfirmed: true,
    }).mutationPolicy;
    assert.throws(
      () => writeDiscoveredObsidianWorkspaces(cfgPath, [], {
        backupDir,
        mutationPolicy: policy,
      }),
      (err) => {
        assert.match(err.message, /^OpenClaw config is malformed \(invalid JSON\): SyntaxError textLen=\d+ sha=[0-9a-f]{12}$/);
        assert.equal(err.message.includes(cfgPath), false, "config path must not leak");
        assert.equal(err.message.includes(secretSnippet), false, "JSON snippet must not leak");
        return true;
      },
    );
  } finally {
    rmSync(wsA, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("N27-3-2: autoApproveAndApplyLowRisk and applyApprovedReviewBundle honor maintenanceReview.status === block", async () => {
  const { applyApprovedReviewBundle } = await import("../lib/obsidian-control-room.js");
  const f = fixture({ autoApplyLowRisk: true });
  await f.morning([
    {
      id: "maint-blocked-low",
      type: "task_suggestion",
      risk: "low",
      title: "Create follow-up task",
      target: "tasks/task-suggestions.md",
      action: "Add task",
      reason: "Extracted from note",
      sourceRefs: ["note.md"],
      maintenanceReview: { status: "block", reason: "Maintenance drift blocks this item." },
      applyPreview: { target: "tasks/task-suggestions.md", payload: { taskText: "Follow up on build" } },
      adversarialReview: { status: "pass", checks: [] },
    },
    proposal("medium", { id: "keep-open-med" }),
  ]);
  const bundleId = f.latest();
  assert.equal(f.record().items[0].status, "pending", "maintenance-blocked item must stay pending under autoApplyLowRisk");

  // Even if manually forced to approved in the bundle store, applySafetyBlock must still block apply.
  updateOwnedReviewBundle({
    policy: f.policy,
    bundleId,
    update: (rec) => ({
      ...rec,
      items: rec.items.map((item) => item.id === "maint-blocked-low"
        ? { ...item, status: "approved", approvedPayloadHash: item.payloadHash }
        : item),
    }),
  });

  const applyPolicy = parseObsidianCommandPlan(["review", "apply", bundleId], {
    memoryCtx: f.c,
    baseDbPath: f.baseDbPath,
    mode: "apply",
    allowWrite: true,
    vaultConfirmed: true,
  }).mutationPolicy;
  const applyRes = await applyApprovedReviewBundle(f.context.config, bundleId, {
    vaultPath: f.vaultPath,
    workspaceDir: f.vaultPath,
    baseDbPath: f.baseDbPath,
    memoryCtx: f.c,
    mutationPolicy: applyPolicy,
    manualApply: true,
  });
  assert.equal(applyRes.applied.length, 0);
  assert.equal(applyRes.blocked.length, 1);
  assert.match(applyRes.blocked[0].reason, /Maintenance drift blocks this item/);
});

test("N27-3-3 and N27-3-4: whitespace paths fail cleanly without TypeError and assertFreshBackupDir redacts host paths", async () => {
  const { utimesSync } = await import("node:fs");
  const {
    discoverLocalObsidianWorkspaceCandidates,
    mergeDiscoveredObsidianWorkspaces,
    writeDiscoveredObsidianWorkspaces,
  } = await import("../lib/obsidian-bridge.js");
  const dir = makeTempDir("n27-3-3-");
  const cfgPath = join(dir, "openclaw.json");
  writeFileSync(cfgPath, "{}\n", "utf8");
  const fileNotDir = join(dir, "secret-backup-file.txt");
  writeFileSync(fileNotDir, "x", "utf8");
  const staleDir = join(dir, "secret-stale-backup-dir");
  mkdirSync(staleDir, { recursive: true });
  const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
  utimesSync(staleDir, oldDate, oldDate);
  const missingDir = join(dir, "secret-missing-backup-dir");
  try {
    // N27-3-3: whitespace-only neoRoot, candidate.path, backupDir, configPath
    const disc = discoverLocalObsidianWorkspaceCandidates({}, { neoRoot: "   ", openclawHome: dir });
    assert.equal(disc.ok, true);
    assert.deepEqual(disc.orphanLegacyKeys, []);

    const merged = mergeDiscoveredObsidianWorkspaces({}, [
      { workspaceId: "ws-blank", agentId: "main", path: "   " },
    ]);
    assert.deepEqual(merged.added, []);

    const f = fixture();
    const policy = parseObsidianCommandPlan(["discover", "workspaces", "--write", "--backup-dir", staleDir], {
      memoryCtx: f.c,
      baseDbPath: f.baseDbPath,
      mode: "apply",
      allowWrite: true,
      vaultConfirmed: true,
    }).mutationPolicy;

    assert.throws(
      () => writeDiscoveredObsidianWorkspaces("   ", [], { backupDir: staleDir, mutationPolicy: policy }),
      /^Error: OpenClaw config path is required$/,
    );
    assert.throws(
      () => writeDiscoveredObsidianWorkspaces(cfgPath, [], { backupDir: "   ", mutationPolicy: policy }),
      /^Error: Refusing to write workspace discovery without --backup-dir$/,
    );

    // N27-3-4: assertFreshBackupDir must never leak resolved host paths
    for (const [candidate, expected] of [
      [missingDir, "Backup directory does not exist"],
      [fileNotDir, "Backup path is not a directory"],
      [staleDir, "Backup directory is not fresh enough"],
    ]) {
      assert.throws(
        () => writeDiscoveredObsidianWorkspaces(cfgPath, [], { backupDir: candidate, mutationPolicy: policy }),
        (err) => {
          assert.equal(err.message, expected);
          assert.equal(err.message.includes(dir), false, `host path leaked in: ${err.message}`);
          return true;
        },
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N28-3-4: standalone expiry respects both the agent and a bare workspace filter", async () => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const f = fixture();
  const memoryCtx = { ...f.c, workspaceIdentity: "workspace:v1:lab" };
  recordOwnedVaultConfirmation({ baseDbPath: f.baseDbPath, memoryCtx, vaultPath: f.vaultPath,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  await f.morning(undefined, { memoryCtx });
  const policy = parseObsidianCommandPlan(["review", "apply"], {
    memoryCtx, baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true,
  }).mutationPolicy;
  const bundleId = latestOwnedReviewBundleId({ policy });
  updateOwnedReviewBundle({ policy, bundleId, update(record) {
    record.bundle.createdAt = "2020-01-01T00:00:00Z";
    return record;
  } });
  const sweep = async filter => {
    const service = createObsidianBridgeService({ enabled: true, dryRun: false, watch: false, vaultPath: f.vaultPath }, {
      baseDbPath: f.baseDbPath, ...filter,
      mutationPolicyForWorkspace: () => parseObsidianCommandPlan(["dashboards", "build"], {
        memoryCtx, baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true, dashboardService: true,
      }).mutationPolicy,
    });
    await service.rebuildDashboards();
    return loadOwnedReviewBundle({ policy, bundleId }).bundle.status;
  };
  assert.equal(await sweep({ agentId: "other" }), "pending_user_review");
  assert.equal(await sweep({ agentId, workspaceId: "lab" }), "expired");
});

test("N28-3-5/N28-5-3: maintenance blocks without a reason have a localized explanation", async () => {
  const f = fixture({ enabled: false });
  const result = await f.morning([proposal("medium", { id: "halt", maintenanceReview: { status: "block" } })]);
  assert.match(result.text, /Wartungsprüfung/);
  const approved = await f.run(["review", "approve", f.latest(), "halt"]);
  assert.match(approved.text, /Wartungsprüfung/);
  const path = join(f.vaultPath, "plur1bus", "review-bundles", f.latest() + ".md");
  assert.match(readFileSync(path, "utf8"), /Blocks: 1[\s\S]*Maintenance review blocks this item/);
  const { generateConflictReport } = await import("../lib/obsidian-control-room.js");
  const report = generateConflictReport(f.context.config, { mutationPolicy: f.policy });
  assert.equal(report.conflicts[0].reason, "Maintenance review blocks this item.");
});

for (const mode of ["legacy", "quickapply", "card"]) test("N16-5-2 partial retry keeps the earlier merge separate, " + mode, async () => {
  const f = fixture({ enabled: mode !== "legacy" });
  await f.morning([task(), proposal("low"), proposal("medium", { text: "previous merge" })]);
  const bundleId = f.latest();
  const [done, failed, merge] = f.record().items;
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    Object.assign(record.items[2], {
      status: "approved", pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } },
      blockedReason: "merge_conflict",
    });
    return record;
  } });
  const result = await f.run(["review", "quickapply", bundleId], {
    memoryStore() { throw new Error("failed"); },
    ...(mode === "card" ? { morningAction: { bundleId, action: "quick", digest: cardDigest(f) } } : {}),
  });
  const text = mode === "card" ? result.morningResult.text : result.text;
  assert.ok(text.includes("/plur1bus review reject " + bundleId + " " + merge.id), text);
  assert.ok(text.includes("Abgeschlossen: " + done.id), text);
  assert.deepEqual(text.split("\n").filter(line => line.startsWith("/plur1bus review apply ")),
    ["/plur1bus review apply " + bundleId + " --items " + failed.id]);
});

test("N16-5-2: a successful single card still reports an earlier unresolved merge", async () => {
  const f = fixture();
  await f.morning([proposal("medium", { text: "new proposal" }), proposal("medium", { text: "old merge", reason: "earlier" })]);
  const bundleId = f.latest();
  const [, merge] = f.record().items;
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    Object.assign(record.items[1], {
      status: "approved", pendingMemoryId: randomUUID(), pendingMerge: { original: { id: randomUUID() } },
      blockedReason: "merge_conflict",
    });
    return record;
  } });
  const { morningResult } = await f.run(["review", "quickapply", bundleId], {
    morningAction: { bundleId, action: "summary", digest: cardDigest(f) },
  });
  assert.ok(await f.restart().pushMorning(f.c, morningResult.text, morningResult.morning, "de"));
  await f.tap(f.messages.at(-1));
  const { text } = await f.tap(f.messages.at(-1));
  assert.deepEqual(f.writes.map(w => w.text), ["new proposal"]);
  assert.ok(text.includes("/plur1bus review reject " + bundleId + " " + merge.id), text);
});

test("N30-5-7: reports and archive selection share the command clock", async () => {
  const f = fixture();
  const root = join(f.vaultPath, "plur1bus");
  const now = new Date("2003-10-10T10:25:00Z");
  for (const command of [["conflicts"], ["conflicts", "build"], ["evening-review"]]) {
    await f.run(command, { now, records: [] });
  }
  for (const path of ["conflicts/bundles-2003-10-10.md", "conflicts/structure-2003-10-10.md",
    "evening-deep-review-2003-10-10-1025.md"]) assert.ok(existsSync(join(root, path)), path);
  const rotate = await f.run(["rotate", "--max-age-days", "1"], { now });
  assert.deepEqual(JSON.parse(rotate.text).files, []);
});

for (const mode of ["mixed-global-other-path", "mixed-global-other-path-ambiguous", "mixed-global-other-path-late-ambiguous", "mixed-global-other", "mixed-global-other-ambiguous", "mixed-global-other-late-ambiguous", "mixed", "mixed-ambiguous", "mixed-late-ambiguous", "mixed-global", "mixed-global-ambiguous", "mixed-global-late-ambiguous", "separate", "shared", "implicit", "ambiguous", "late-ambiguous", "tie-ambiguous", "blank", "host", "pathless", "pathless-filtered", "pathless-unconfirmed", "label-ok", "label-path", "label-different-path", "label-path-ambiguous", "label-other", "label-ambiguous", "empty", "omitted", "other-agent", "host-filtered", "host-denied", "host-other", "host-unconfirmed"]) test("N47-3-1 N46-3-1 N45-3-1 N44-3-1 N43-3-1 N42-3-1 O-40 N41-3-1 N38-3-3 N31-3-1/4 N37-3-1: sweep confirmed configured partitions " + mode, async () => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const { isOwnedVaultConfirmed } = await import("../lib/obsidian-vault-authority.js");
  const f = fixture();
  const { baseDbPath, vaultPath } = f;
  const hostOnly = ["empty", "omitted", "other-agent"].includes(mode) || mode.startsWith("host-");
  const pathless = hostOnly || mode.startsWith("pathless");
  const label = mode.startsWith("label-");
  const mixed = mode.startsWith("mixed");
  const pathLabel = mode.startsWith("label-path") || mode === "label-different-path";
  const mirrorPath = (label && !mode.startsWith("label-path")) || mode.startsWith("mixed-global-other") ? makeTempDir("mirror-") : vaultPath;
  const implicit = mixed || label || ["implicit", "ambiguous", "late-ambiguous", "tie-ambiguous", "blank"].includes(mode);
  const pathOnly = mode.startsWith("mixed-global-other-path");
  const memoryCtx = { ...f.c, workspaceIdentity: pathLabel ? "workspace-dir:v1:" + vaultPath : pathOnly ? "workspace-dir:v1:" + mirrorPath : (pathless || mode === "host") ? "workspace-dir:v1:" + vaultPath : "workspace:v1:beta" };
  const confirm = ctx => recordOwnedVaultConfirmation({ baseDbPath, memoryCtx: ctx, vaultPath,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  confirm(memoryCtx);
  if (!mode.endsWith("late-ambiguous") && mode.endsWith("ambiguous")) confirm({ ...memoryCtx, agentId: "other" });
  if (mode === "shared") confirm({ ...memoryCtx, workspaceIdentity: "workspace:v1:alpha" });
  await f.morning(undefined, { memoryCtx });
  const policy = parseObsidianCommandPlan(["review", "apply"], {
    memoryCtx, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true,
  }).mutationPolicy;
  const bundleId = latestOwnedReviewBundleId({ policy });
  updateOwnedReviewBundle({ policy, bundleId, update(record) {
    record.bundle.createdAt = "2020-01-01T00:00:00Z";
    return record;
  } });
  const workspaces = mode === "other-agent" ? [{ agent_id: "another" }]
    : hostOnly ? [] : pathless ? [{ agent_id: agentId }] : implicit ? [{ workspace_id: "beta", label: "Notizen", path: mirrorPath }] : [
    { workspace_id: "alpha", path: makeTempDir("alpha-"), agent_id: agentId },
    { workspace_id: "beta", path: mode === "shared" || (pathless || mode === "host") ? makeTempDir("beta-") : vaultPath, agent_id: agentId },
  ];
  if (pathOnly) workspaces[0] = { path: mirrorPath };
  if (pathLabel) workspaces[0] = { path: mirrorPath, label: "Notizen" };
  if (mixed) workspaces.unshift({ workspace_id: "alpha", path: makeTempDir("alpha-"), agent_id: agentId });
  if (mode === "tie-ambiguous") workspaces.push({ ...workspaces[0], label: "Alternative" });
  if (mode.endsWith("late-ambiguous")) pendingReceipt({ policy }, bundleId);
  let inspections = 0;
  let mirrorReads = 0;
  const service = createObsidianBridgeService({ enabled: true, dryRun: false, watch: false, ...(mode === "omitted" ? {} : { workspaces }),
    vaultPath: label || mode === "shared" || mode.startsWith("mixed-global") ? vaultPath : mode === "blank" ? "   " : null }, {
    ...(hostOnly || implicit ? {
      reviewAgentIds: () => [agentId],
      async inspectReviewWrite() {
        inspections++;
        if (mode.endsWith("late-ambiguous")) confirm({ ...memoryCtx, agentId: "other" });
        return "missing";
      },
      canExpireReview: () => mode !== "host-denied",
      agentId: mode === "host-other" ? "another" : undefined,
    } : {}),
    workspaceId: mode.endsWith("-filtered") ? "other" : label ? (mode === "label-other" ? "Fremd" : "Notizen") : undefined,
    baseDbPath, reviewWorkspaceIdentity: ws => hostOnly && ws.agentId !== agentId ? null
      : (pathless || mode === "host") ? { workspaceDir: mode.endsWith("-unconfirmed") ? makeTempDir("unconfirmed-") : vaultPath, workspaceIdentity: memoryCtx.workspaceIdentity } : implicit ? { workspaceDir: mirrorPath, workspaceIdentity: memoryCtx.workspaceIdentity } : "workspace:v1:alpha",
    loadLanceDbRecords() { mirrorReads++; return []; },
    mutationPolicyForWorkspace: ws => {
      const ctx = { agentId: ws.agentId, workspaceIdentity: normalizeWorkspaceTarget(ws.workspaceId) };
      return parseObsidianCommandPlan(["dashboards", "build"], {
        memoryCtx: ctx, baseDbPath, mode: "apply", allowWrite: true, dashboardService: true,
        vaultConfirmed: isOwnedVaultConfirmed({ baseDbPath, memoryCtx: ctx, vaultPath: ws.path }),
      }).mutationPolicy;
    },
  });
  const result = await service.rebuildDashboards();
  assert.equal(result.reviewExpiryErrors, 0);
  // "host": two vault entries and none chosen, so neither chat nor expiry falls back to the folder of the agent.
  assert.equal(loadOwnedReviewBundle({ policy, bundleId }).bundle.status, mode.endsWith("ambiguous") || mode === "label-different-path" || mode === "label-other" || mode.startsWith("pathless-") || mode.startsWith("host") ? "pending_user_review" : "expired");
  if (mode.endsWith("late-ambiguous")) assert.equal(inspections, 1);
  if (implicit || pathless) assert.equal(mirrorReads, 0);
});

for (const command of [["morning-review"], ["review", "prepare"]]) test("N30-5-7: command time reaches " + command.join(" "), async () => {
  const f = fixture({ enabled: false });
  const now = "2003-10-10T12:00:00.000Z";
  await f.run(command, { now, proposals: [proposal("low")] });
  assert.equal(f.record().bundle.createdAt, now);
});

test("N30-5-7: both impact reports use the same command time", async () => {
  const now = "2003-10-10T12:00:00.000Z";
  const records = [{ id: "t1", type: "source", summary: "Plan" }];
  for (const command of [["impact", "analyze", "t1"], ["memory", "explain", "t1", "--deep"]]) {
    const f = fixture();
    await f.run(command, { now, records });
    const text = readFileSync(join(f.vaultPath, "plur1bus/records/impact-analysis/impact-t1.md"), "utf8");
    for (const key of ["createdAt", "updatedAt"]) assert.ok(text.split("\n").some(line => line.startsWith(key) && line.includes(now)), key);
  }
});

for (const mirrored of [false, true]) test("N31-5-1: review both source IDs even with missing mirrors, partial=" + mirrored, async () => {
  const f = fixture();
  const records = ["alpha", "beta"].map((id, i) => ({
    type: "memory_candidate", id, summary: "Termin am Freitag", memoryIds: ["event"],
    status: i ? "active" : "superseded", ...(mirrored && !i ? { path: "alpha.md" } : {}),
  }));
  for (const [command, sub, dir] of [["duplicates", "scan", "duplicate-candidates"], ["semantic-conflicts", "build", "semantic-conflicts"]]) {
    const result = await f.run([command, sub], { records });
    const [pair] = JSON.parse(result.text).proposals;
    assert.deepEqual(pair.sourceRefs, mirrored ? ["alpha.md"] : []);
    assert.deepEqual(pair.evidence, ["alpha", "beta"]);
    const file = readFileSync(join(f.vaultPath, "plur1bus/records", dir, pair.id + ".md"), "utf8");
    assert.match(file, /## Evidence\n\n- alpha\n- beta\n/);
  }
});

test("N31-5-3: search and render the original topic even when it resembles a command alias", async () => {
  const f = fixture();
  const records = [{ type: "source", id: "t1", summary: "Treffen in München Ost" }];
  const root = join(f.vaultPath, "plur1bus");
  const refresh = JSON.parse((await f.run(["project-hub", "--refresh", "München", "Ost"], { records })).text);
  assert.equal(refresh.topic, "München Ost");
  const index = readFileSync(join(root, refresh.generated[0]), "utf8");
  assert.match(index, /# Project: München Ost/);
  assert.match(index, /Related records: 1/);
  const simple = JSON.parse((await f.run(["project-hub", "Morgen"])).text);
  assert.equal(simple.topic, "Morgen");
  assert.match(readFileSync(join(f.vaultPath, simple.path), "utf8"), /# Morgen\n/);
});

for (const [filter, agentId, pathless] of [
  ["beta", "reviewer"], ["beta-notes", "reviewer"], ["workspace:v1:beta", "reviewer"],
  ["beta", "beta"], ["beta", "beta", true], ["beta-notes", "reviewer", true],
]) test(`N32-3-1/N33-3-2/N34-3-1/2 expiry selects only ${filter} for ${agentId}, pathless=${!!pathless}`, async () => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const f = fixture({ agentId });
  const { baseDbPath, vaultPath } = f;
  const statuses = {};
  const workspaces = [];
  for (const name of ["alpha", "beta"]) {
    const memoryCtx = { ...f.c, workspaceIdentity: normalizeWorkspaceTarget(name) };
    recordOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
    workspaces.push({ workspace_id: name, agent_id: agentId, path: pathless && name === "beta" ? undefined : makeTempDir("mirror-"), label: name + "-notes" });
    await f.morning(undefined, { memoryCtx });
    const policy = parseObsidianCommandPlan(["review", "apply"], {
      memoryCtx, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true,
    }).mutationPolicy;
    const bundleId = latestOwnedReviewBundleId({ policy });
    updateOwnedReviewBundle({ policy, bundleId, update(record) {
      record.bundle.createdAt = "2020-01-01T00:00:00Z";
      return record;
    } });
    statuses[name] = () => loadOwnedReviewBundle({ policy, bundleId }).bundle.status;
  }
  for (const workspaceId of [filter, undefined]) {
    const service = createObsidianBridgeService({ enabled: true, dryRun: false, workspaces, vaultPath }, {
      baseDbPath, workspaceId, reviewWorkspaceIdentity: () => "workspace:v1:alpha",
      mutationPolicyForWorkspace: ws => parseObsidianCommandPlan(["dashboards", "build"], {
        memoryCtx: { agentId, workspaceIdentity: normalizeWorkspaceTarget(ws.workspaceId) },
        baseDbPath, mode: "apply", allowWrite: true, dashboardService: true, vaultConfirmed: ws.path === realPath(vaultPath),
      }).mutationPolicy,
    });
    assert.equal((await service.rebuildDashboards()).reviewExpiryErrors, 0);
    assert.equal(statuses.beta(), "expired");
    assert.equal(statuses.alpha(), workspaceId ? "pending_user_review" : "expired");
  }
});

for (const pathless of [false, true]) test("N32-3-3/N34-3-3 initialize the confirmed global vault, pathless=" + pathless, async () => {
  const f = fixture({ enabled: false });
  const { baseDbPath, vaultPath, c: memoryCtx } = f;
  if (pathless) f.context.config.workspaces = [{ agent_id: agentId, workspace_id: memoryCtx.workspaceIdentity, tombstoneOnDelete: false }];
  const run = async () => JSON.parse((await f.run(["init", "workspaces", "--verbose"])).text);
  assert.equal((await run()).ok, false);
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.results[0].workspaceId, memoryCtx.workspaceIdentity);
  assert.equal(result.results[0].path, vaultPath);
  const created = result.results[0].actions.filter(a => a.action === "create_dir");
  assert.ok(created.length && created.every(a => existsSync(a.path) && a.path.startsWith(vaultPath)));
});

for (const enabled of [false, true]) test("N34-5-1 quickapply and final decisions preserve snoozed hygiene, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  await f.morning([proposal("medium")]);
  const id = f.latest();
  await f.run(["review", "snooze", id, "low-risk"]);
  const before = f.record();
  const deferred = before.hygieneItems.filter(item => item.status === "snoozed");
  assert.ok(deferred.length);
  const verify = () => assert.deepEqual(f.record().hygieneItems.filter(item => item.status === "snoozed"), deferred);
  const result = await f.run(["review", "quickapply", id, "all"]);
  assert.doesNotMatch(result.text, /Pflegeeintr.*verarbeitet|verarbeitet.*Pflegeeintr/i);
  assert.equal(f.record().items[0].status, "pending");
  verify();
  await f.run(["review", "reject", id, before.items[0].id]);
  assert.equal(f.record().items[0].status, "rejected");
  verify();
  assert.equal(f.writes.length, 0);
});

for (const mode of ["global", "global-named", "identity", "label"]) test("N49-3-2 N35-3-1/2 N36-3-1 resolve host review ownership for " + mode, async () => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const f = fixture();
  const { baseDbPath, vaultPath } = f;
  const global = mode.startsWith("global");
  const memoryCtx = { ...f.c, workspaceIdentity: "workspace-dir:v1:" + (global ? baseDbPath : vaultPath) };
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
  if (global) recordOwnedVaultConfirmation({ baseDbPath, memoryCtx: { ...memoryCtx, agentId: "ben", workspaceIdentity: "workspace:v1:lab" },
    vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
  await f.morning(undefined, { memoryCtx });
  const policy = parseObsidianCommandPlan(["review", "apply"], {
    memoryCtx, baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true,
  }).mutationPolicy;
  const bundleId = latestOwnedReviewBundleId({ policy });
  updateOwnedReviewBundle({ policy, bundleId, update(record) {
    record.bundle.createdAt = "2020-01-01T00:00:00Z";
    return record;
  } });
  const entry = { agent_id: agentId, label: "Notizen", ...(global ? {} : { path: vaultPath }) };
  if (mode === "global-named") entry.workspace_id = "notes";
  const workspaces = global ? [entry, { agent_id: "ben", workspace_id: "lab" }] : [entry];
  const config = { enabled: true, dryRun: false, workspaces, ...(global ? { vaultPath } : {}) };
  for (const workspaceId of ["other", ...(mode === "global-named" ? ["Notizen", memoryCtx.workspaceIdentity] : []), global ? undefined : mode === "identity" ? memoryCtx.workspaceIdentity : "Notizen"]) {
    const service = createObsidianBridgeService(config, {
      baseDbPath, workspaceId, reviewWorkspaceIdentity: ws => ws.agentId === agentId ? memoryCtx.workspaceIdentity : null,
      mutationPolicyForWorkspace: ws => parseObsidianCommandPlan(["dashboards", "build"], {
        memoryCtx: { agentId: ws.agentId, workspaceIdentity: normalizeWorkspaceTarget(ws.workspaceId) },
        baseDbPath, mode: "apply", allowWrite: true, dashboardService: true, vaultConfirmed: ws.path === realPath(vaultPath),
      }).mutationPolicy,
    });
    const result = await service.rebuildDashboards();
    assert.equal(result.reviewExpiryErrors, 0);
    if (global) assert.equal(result.built, 0);
    const status = loadOwnedReviewBundle({ policy, bundleId }).bundle.status;
    assert.equal(status, workspaceId === "other" || (mode === "global-named" && workspaceId === "Notizen") ? "pending_user_review" : "expired");
  }
});

for (const edited of [true, false]) test("N35-3-4 legacy refresh survives expiry and preserves edits=" + edited, async () => {
  const { renameSync } = await import("node:fs");
  const f = fixture();
  await f.morning();
  const bundleId = f.latest();
  const path = join(f.vaultPath, "plur1bus/review-bundles", bundleId);
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    delete record.displayHashes;
    return record;
  } });
  for (const ext of [".md", ".items.json"]) renameSync(path + ext, path + ext + ".saved");
  const before = f.record();
  const refresh = () => f.run(["review", "refresh", bundleId]);
  await refresh();
  assert.deepEqual(f.record(), before);
  const old = readFileSync(path + ".md", "utf8");
  if (edited) writeFileSync(path + ".md", old + "\nEdited");
  const expired = await expireStaleBundles(f.context.config, { mutationPolicy: f.policy, now: new Date(Date.now() + 10 * day) });
  assert.equal(expired.expired, 1);
  assert.equal(JSON.parse(readFileSync(path + ".items.json")).bundle.status, "pending_user_review");
  await refresh();
  const md = readFileSync(path + ".md", "utf8");
  if (edited) assert.equal(md, old + "\nEdited");
  else {
    assert.match(md, /Status: expired/);
    assert.equal(JSON.parse(readFileSync(path + ".items.json")).bundle.status, "expired");
  }
});

test("N35-5-1 registered deep review sees the same open proposals as evening review", async () => {
  const { createPlur1busCommandRunner } = await import("../engine/commands/plur1bus-command.js");
  const { createStubHost } = await import("../lib/host-services.js");
  const f = fixture();
  recordOwnedVaultConfirmation({ baseDbPath: f.baseDbPath, memoryCtx: f.c, vaultPath: f.vaultPath,
    confirmationValidated: true, confirmationNonce: randomUUID() });
  await f.morning([proposal("medium"), proposal("low")]);
  const [closed, open] = f.record().items;
  await f.run(["review", "reject", f.latest(), closed.id]);
  const runner = createPlur1busCommandRunner({
    host: createStubHost({ stateDir: f.baseDbPath }), cfg: f.cfg, obsidianBridgeCfg: f.context.config,
    registeredObsidianCommandHandler: handleObsidianBridgeCommand, baseDbPath: f.baseDbPath,
    pool: { withDb: async () => null, withAuthoritativeReadDb: async () => null },
    resolveRegisteredMemoryContext: async () => f.c,
    checkAuth: async () => null, checkArgsLength: () => null,
    isDestructiveAction: () => false, isSensitiveChatRead: () => false,
    obsidianActionNames: new Set(["obsidian"]), knownPlur1busActions: new Set(["obsidian"]),
    workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    parsePlur1busArgs: c => c.args.split(" "), resolveCommandLocale: () => ({ lang: "en", tone: "neutral" }),
    formatJsonCommandResult: v => ({ text: JSON.stringify(v) }),
  });
  const reply = await runner({ agentId, workspaceDir: f.baseDbPath, sessionKey: f.c.sessionKey,
    channel: "telegram", accountId, senderId, from: "telegram:42", to: "telegram:42", chatKind: "private",
    args: "obsidian adversarial deep" });
  assert.doesNotMatch(reply.text, /private low|applyPreview/);
  const result = JSON.parse(reply.text);
  assert.deepEqual(result.reviewed.map(r => r.id), [open.id]);
  const evening = runEveningDeepReview(f.context.config, { agentId, workspaceKey: f.policy.workspaceIdentity,
    mutationPolicy: f.policy, records: [] });
  assert.equal(result.count, evening.adversarial.reviewed.length);
});

for (const lang of ["de", "en"]) test("N35-5-7/O-35 only snoozed sources carry over to another bundle " + lang, async () => {
  for (const kind of ["hygiene", "mixed", "unbound"]) {
    const f = fixture();
    f.context.commandCtx.lang = lang;
    f.context.config.allowDotObsidianWrite = true;
    const proposals = [proposal(kind === "hygiene" ? "medium" : "low")];
    if (kind === "mixed") writeFileSync(join(f.vaultPath, "Atlas.md"), "Source");
    await f.morning(proposals);
    const first = f.record();
    const local = first.hygieneItems.find(i => i.evidence.includes("dot_obsidian_write_enabled"));
    assert.ok(local);
    const result = await f.run(["review", "snooze", f.latest(), "low-risk", "--until", "2099-01-15"]);
    assert.match(result.text, lang === "en" ? /in this bundle only/ : /nur für dieses Paket/);
    if (kind === "mixed") {
      const source = first.items.find(i => i.target === "Atlas.md");
      const lines = result.text.split("\n");
      assert.ok(lines.some(line => line.includes("2099-01-15") && line.includes(source.id)));
      assert.ok(lines.some(line => line.includes(local.id) && !line.includes("2099-01-15")));
    } else assert.doesNotMatch(result.text, /2099-01-15/);
    await f.morning(proposals);
    assert.notEqual(f.latest(), first.bundleId);
    assert.ok(f.record().hygieneItems.some(i => i.reason === local.reason));
    assert.deepEqual(f.record().items.map(i => i.type), ["memory_promotion"]);
  }
});

for (const global of [true, false]) test("N36-3-2/3 init honors the selected vault in mixed lists, global=" + global, async () => {
  const f = fixture();
  const { baseDbPath, vaultPath } = f;
  const memoryCtx = { ...f.c, workspaceIdentity: "workspace:v1:notes-a" };
  const other = makeTempDir("unrelated-");
  if (!global) delete f.context.config.vaultPath;
  f.context.config.workspaces = [
    { workspace_id: "notes-b", path: other, ...(global ? { agent_id: "ben" } : {}) },
    { workspace_id: "notes-a", ...(global ? { agent_id: agentId } : { path: vaultPath }) },
  ];
  const run = async () => JSON.parse((await f.run(["init", "workspaces", "--verbose"], { memoryCtx })).text);
  assert.equal((await run()).ok, false);
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
  const result = await run();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.workspaces, 1);
  assert.equal(result.results[0].workspaceId, memoryCtx.workspaceIdentity);
  assert.equal(result.results[0].agentId, agentId);
  assert.equal(result.results[0].path, vaultPath);
  assert.ok(existsSync(join(vaultPath, "memory/cards")));
  for (const dir of [other, baseDbPath]) assert.ok(!existsSync(join(dir, "memory/cards")));
});

test("N36-5-1 every open proposal is reachable once, including a final warning", async () => {
  const f = fixture();
  await f.morning(Array.from({ length: 120 }, (_, i) => proposal("medium", {
    type: "task_suggestion", reason: "Task " + i,
    ...(i === 119 ? { sourceChecks: [{ status: "warning", reason: "Check source." }] } : {}),
  })));
  const expected = f.record().items.map(item => item.id);
  assert.equal(expected.length, 120);
  const items = [];
  let page = 1, tokens = ["adversarial", "deep"];
  while (tokens && page <= 120) {
    const { text } = await f.run(tokens);
    assert.ok(text.length <= 4096);
    assert.doesNotMatch(text, /private medium|applyPreview|truncated/);
    const result = JSON.parse(text);
    assert.equal(result.page, page++);
    assert.equal(result.count, 120);
    assert.equal(result.warningCount, 1);
    assert.equal(result.blockedCount, 0);
    assert.ok(result.pages > 1);
    assert.ok(result.reviewed.length);
    items.push(...result.reviewed);
    tokens = result.next?.split(" ").slice(2);
  }
  assert.deepEqual(items.map(item => item.id), expected);
  assert.equal(items.at(-1).adversarialDeep.status, "warning");
  for (const bad of ["0", "xyz", "999"]) {
    assert.equal(JSON.parse((await f.run(["adversarial", "deep", bad])).text).error, "invalid_page");
  }
});

for (const edited of [true, false]) test("N37-3-3 switching the output root retains prior display evidence, edited=" + edited, async () => {
  const f = fixture();
  f.context.config.reviewRoot = "A";
  await f.morning([proposal("medium")]);
  const id = f.latest();
  const file = join(f.vaultPath, "A/review-bundles", id + ".items.json");
  const original = readFileSync(file, "utf8");
  if (edited) writeFileSync(file, original + " ");
  f.context.config.reviewRoot = "B";
  await f.run(["review", "approve", id, f.record().items[0].id]);
  assert.equal(f.record().items[0].status, "approved");
  assert.equal(existsSync(join(f.vaultPath, "B/review-bundles", id + ".items.json")), false);
  f.context.config.reviewRoot = "A";
  await f.run(["review", "refresh", id]);
  const current = readFileSync(file, "utf8");
  if (edited) assert.equal(current, original + " ");
  else assert.equal(JSON.parse(current).items[0].status, "approved");
});

for (const reviewRoot of [".", "plur1bus"]) test("N37-5-1 O-37 rotation matches maintenance and leaves personal files alone in " + reviewRoot, async () => {
  const { findArchiveCandidates } = await import("../lib/obsidian/archive-rotation.js");
  const f = fixture();
  f.context.config.reviewRoot = reviewRoot;
  const root = join(f.vaultPath, reviewRoot);
  const old = new Date("2026-03-20T08:30:00Z");
  const now = new Date(Date.now() + 70 * day);
  await f.morning([proposal("medium")], { now: old });
  await f.run(["weekly", "build"], { now: old });
  await f.run(["conflicts"], { now: old });
  await f.run(["conflicts", "build"], { now: old });
  const expected = ["weekly/2026-W12.md", "conflicts/bundles-2026-03-20.md",
    "review-bundles/" + f.latest() + ".md", "review-bundles/" + f.latest() + ".items.json"];
  const manual = ["README.md", "tasks.md", "weekly/2011-W01.md", "conflicts/structure-2026-03-20.md"];
  for (const file of manual) {
    const path = join(root, file);
    writeFileSync(path, (existsSync(path) ? readFileSync(path, "utf8") : "") + "Personal");
  }
  const names = items => items.map(item => item.name || item.path).sort();
  const candidates = findArchiveCandidates(f.context.config, { mutationPolicy: f.policy, now });
  assert.deepEqual(names(candidates), expected.sort());
  const rotate = async flags => JSON.parse((await f.run(["rotate", ...flags], { now, actionConfirmed: true })).text);
  assert.deepEqual(names((await rotate([])).files), expected);
  const moved = await rotate(["--apply"]);
  assert.equal(moved.moved, expected.length, JSON.stringify(moved));
  for (const file of expected) assert.ok(existsSync(join(root, "stale", file)), file);
  await f.run(["weekly", "build"], { now: old });
  const deleted = await rotate(["--apply", "--delete", "--allow-delete"]);
  assert.equal(deleted.deleted, 1, JSON.stringify(deleted));
  assert.equal(existsSync(join(root, "weekly/2026-W12.md")), false);
  for (const file of manual) assert.match(readFileSync(join(root, file), "utf8"), /Personal$/);
  assert.ok(existsSync(join(root, "weekly/index.md")));
  await f.run(["weekly", "build"], { now: new Date("2026-03-27T08:30:00Z") });
  const index = readFileSync(join(root, "weekly/index.md"), "utf8");
  assert.match(index, /2026-W13/);
  assert.doesNotMatch(index, /2026-W12/);
  assert.ok(f.record());
});

for (const edited of [true, false]) test("N38-3-1 repeated task stays in its original folder after a move, edited=" + edited, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 12) });
  const f = fixture({ autoApplyLowRisk: true });
  f.context.config.reviewRoot = "A";
  writeFileSync(join(f.vaultPath, "note.md"), "- [ ] Write the report");
  await f.morning([]);
  const file = join(f.vaultPath, "A/tasks/task-suggestions.md");
  if (edited) writeFileSync(file, readFileSync(file, "utf8").replace("[ ]", "[x]"));
  const before = readFileSync(file, "utf8");
  t.mock.timers.tick(day);
  f.context.config.reviewRoot = "B";
  await f.morning([]);
  if (edited) assert.equal(f.record().items.find(item => item.type === "task_suggestion").status, "blocked");
  else assert.equal(f.record().bundle.taskDuplicates, 1);
  assert.equal(existsSync(join(f.vaultPath, "B/tasks/task-suggestions.md")), false);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("N38-3-1 the task writer rechecks older folders for prepared bundles", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 12) });
  const f = fixture({ enabled: false });
  f.context.config.reviewRoot = "A";
  await f.morning([task()]);
  const earlier = f.latest();
  t.mock.timers.tick(day);
  await f.morning([task()]);
  const later = f.latest();
  assert.notEqual(earlier, later);
  f.context.config.reviewRoot = "B";
  await f.run(["review", "quickapply", earlier]);
  const file = join(f.vaultPath, "B/tasks/task-suggestions.md");
  const before = readFileSync(file, "utf8");
  f.context.config.reviewRoot = "C";
  await f.run(["review", "quickapply", later]);
  assert.equal(f.record().items[0].duplicate, true);
  assert.equal(existsSync(join(f.vaultPath, "C/tasks/task-suggestions.md")), false);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("N38-5-1 rotation previews page through every candidate and apply reports totals once", async () => {
  const { writeGeneratedNote } = await import("../lib/obsidian/record-writer.js");
  const { utimesSync } = await import("node:fs");
  const f = fixture({ enabled: false });
  const now = new Date("2026-10-12T10:00Z");
  const old = new Date("2026-10-10T10:00Z");
  const expected = [];
  for (const year of [2024, 2025]) for (let week = 1; week <= 50; week++) {
    const file = "weekly/" + year + "-W" + String(week).padStart(2, "0") + ".md";
    const targetPath = join(f.vaultPath, "plur1bus", file);
    const id = "weekly-synthesis";
    const content = buildManagedBlock({ id, body: file });
    assert.ok(writeGeneratedNote({ vaultPath: f.vaultPath, targetPath }, content, id, f.policy).ok);
    utimesSync(targetPath, old, old);
    expected.push(file);
  }
  const read = async tokens => {
    const { text } = await f.run(tokens, { now, actionConfirmed: true });
    assert.ok(text.length < 2000);
    return JSON.parse(text);
  };
  const flags = ["--max-age-days", "1", "--max-size-mb", "0"];
  assert.equal((await read(["rotate", "2", "--apply", ...flags])).error, "invalid_page");
  const files = [];
  let page = 1;
  let result = await read(["rotate", ...flags]);
  assert.ok(result.pages > 1);
  while (page <= 10) {
    assert.equal(result.page, page);
    assert.equal(result.count, expected.length);
    assert.equal(result.dryRun, true);
    files.push(...result.files.map(item => item.name));
    if (!result.next) break;
    assert.equal(result.next, "/plur1bus obsidian rotate " + (++page) + " " + flags.join(" "));
    result = await read(result.next.split(" ").slice(2));
  }
  assert.equal(result.pages, page);
  assert.deepEqual(files, expected);
  const applied = await read(["rotate", "--apply", ...flags]);
  assert.equal(applied.next, null);
  assert.equal(applied.count, expected.length);
  assert.equal(applied.moved, expected.length);
  assert.equal(applied.omitted + applied.files.length, expected.length);
});

for (const edited of [true, false]) test("N39-3-1 a stale root index cannot hide a task from the next bundle, edited=" + edited, async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 12) });
  const f = fixture({ enabled: false });
  f.context.config.reviewRoot = "A";
  await f.morning([task()]);
  const earlier = f.latest();
  t.mock.timers.tick(day);
  await f.morning([task()]);
  const later = f.latest();
  f.context.config.reviewRoot = "B";
  const file = join(f.vaultPath, "B/tasks/task-suggestions.md");
  const rename = fs.renameSync;
  let rejected = 0;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to.endsWith("review-roots.json")) {
      rejected++;
      throw Object.assign(new Error("index busy"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await f.run(["review", "quickapply", earlier]);
    await f.run(["review", "apply", earlier]);
    assert.ok(rejected >= 2);
    assert.equal(existsSync(file), false);
    assert.equal(loadOwnedReviewBundle({ policy: f.policy, bundleId: earlier }).items[0].status, "approved");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await f.run(["review", "apply", earlier]);
  if (edited) writeFileSync(file, readFileSync(file, "utf8").replace("[ ]", "[x]"));
  const before = readFileSync(file, "utf8");
  f.context.config.reviewRoot = "C";
  await f.run(["review", "quickapply", later]);
  assert.equal(f.record().items[0].status, edited ? "blocked" : "applied");
  assert.equal(existsSync(join(f.vaultPath, "C/tasks/task-suggestions.md")), false);
  assert.equal(readFileSync(file, "utf8"), before);
});

for (const enabled of [true, false]) test("N40-3-1 keep a blocked legacy approval in the backlog, buttons=" + enabled, async () => {
  const f = fixture({ enabled });
  await f.morning([{ ...task(), action: "entire vault" }, proposal("medium")]);
  const id = f.latest();
  const [, other] = f.record().items;
  updateOwnedReviewBundle({ policy: f.policy, bundleId: id, update(record) {
    record.items[0].status = "approved";
    return record;
  } });
  await f.run(["review", "reject", id, other.id]);
  assert.equal(f.record().bundle.status, "pending_user_review");
  await f.morning([proposal("medium")]);
  assert.notEqual(f.latest(), id);
  const backlog = (await f.run(["review", "backlog"])).text;
  assert.deepEqual(backlog.split("\n").filter(line => line.includes(id)), ["/plur1bus review show " + id]);
  assert.ok(!backlog.includes("review apply " + id));
  assert.equal(f.writes.length, 0);
});

for (const year of [2003, 2098]) test("N42-5-6 snooze uses the decision clock in year " + year, async () => {
  const f = fixture();
  const now = year + "-03-01T10:00:00Z";
  await f.morning([proposal("low", { sourcePath: "Plan.md" })], { now });
  const result = await f.run(["review", "snooze", f.latest(), "all", "--until", "2050-03-03"], { now });
  assert.equal(result.text.includes("Zurückgestellt bis 2050-03-03"), year === 2003, result.text);
  assert.equal(f.record().items[0].updatedAt, new Date(now).toISOString());
});

for (const state of ["error", "repair", "conflict", "merge"]) test("N46-3-2 count only actual receipt read failures " + state, async () => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const f = fixture();
  const ids = [];
  for (let i = 0; i < 2; i++) {
    await f.morning();
    const bundleId = f.latest();
    ids.push(bundleId);
    updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
      record.bundle.createdAt = "2020-01-01T00:00:00Z";
      return record;
    } });
  }
  pendingReceipt(f, ids[0]);
  const warnings = [];
  const service = createObsidianBridgeService({ ...f.context.config, dryRun: false,
    workspaces: [{ workspace_id: f.c.workspaceIdentity, agent_id: agentId, path: f.vaultPath }],
  }, {
    mutationPolicy: parseObsidianCommandPlan(["dashboards", "build"], {
      memoryCtx: f.c, baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true, dashboardService: true,
    }).mutationPolicy,
    logger: { warn(value) { warnings.push(value); }, info() {} },
    async inspectReviewWrite() {
      if (state === "error") throw new Error("private receipt");
      return state;
    },
  });
  const result = await service.rebuildDashboards({ lancedbRecords: [{ id: randomUUID(), text: "Sample", status: "active", category: "fact" }] });
  assert.ok(result.built > 0);
  assert.deepEqual(ids.map(bundleId => loadOwnedReviewBundle({ policy: f.policy, bundleId }).bundle.status),
    ["pending_user_review", "expired"]);
  assert.equal(result.reviewExpiryErrors, state === "error" ? 1 : 0);
  assert.equal(warnings.some(line => line.includes("review expiry errors=1")), state === "error");
  assert.ok(!warnings.join(" ").includes("private receipt"));
});

test("N46-5-4 an unsaved preview never promises automatic application", async () => {
  const f = fixture({ autoApplyLowRisk: true });
  f.context.config.morningReview = { writeReviewBundle: false };
  writeFileSync(join(f.vaultPath, "note.md"), "A verified fact.");
  const result = await runMorningReview(f.context.config, { agentId, mutationPolicy: f.policy, memoryStore: assert.fail });
  assert.equal(result.applyMode, "auto_low_risk");
  assert.equal(result.written, null);
  for (const lang of ["de", "en"]) {
    const text = reviewBundleSummary(result, "PLUR1BUS Morning Review", { lang });
    assert.match(text, lang === "de" ? /Vorschau.*keine Übernahme/ : /Preview.*nothing will be applied/);
    assert.doesNotMatch(text, /autoApplyLowRisk|automatisch übernommen|automatic application|review (?:quickapply|apply|approve) /i);
  }
});

test("N47-3-3 dashboard totals damaged bundles, receipt failures and failed sync and async saves", async t => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture();
  const ids = [];
  for (let i = 0; i < 5; i++) {
    await f.morning();
    const bundleId = f.latest();
    ids.push(bundleId);
    updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
      record.bundle.createdAt = "2020-01-01T00:00:00Z";
      return record;
    } });
    if (i === 1 || i === 2) pendingReceipt(f, bundleId);
  }
  const badRead = loadOwnedReviewBundle({ policy: f.policy, bundleId: ids[1] }).items[0].pendingMemoryId;
  writeFileSync(protectedPath(f, ids[0]), "{");
  const targets = new Set(ids.slice(2, 4).flatMap(id => spellings(protectedPath(f, id))));
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (from, to) => {
    if (targets.has(to)) throw new Error("failed write");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const service = createObsidianBridgeService({ ...f.context.config, dryRun: false,
      workspaces: [{ workspace_id: f.c.workspaceIdentity, agent_id: agentId, path: f.vaultPath }],
    }, {
      mutationPolicy: parseObsidianCommandPlan(["dashboards", "build"], {
        memoryCtx: f.c, baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true, dashboardService: true,
      }).mutationPolicy,
      async inspectReviewWrite(item) {
        if (item.pendingMemoryId === badRead) throw new Error("read failed");
        return "missing";
      },
    });
    const result = await service.rebuildDashboards({ lancedbRecords: [] });
    assert.equal(result.reviewExpiryErrors, 4);
    assert.equal(loadOwnedReviewBundle({ policy: f.policy, bundleId: ids[4] }).bundle.status, "expired");
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
});

test("N48-3-2 count one damaged protected file once across two confirmed vaults", async () => {
  const { createObsidianBridgeService } = await import("../lib/obsidian-bridge.js");
  const f = fixture();
  const old = f.vaultPath, current = makeTempDir("mirror-current-");
  const ids = [];
  for (const vaultPath of [old, current, current]) {
    recordOwnedVaultConfirmation({ baseDbPath: f.baseDbPath, memoryCtx: f.c, vaultPath,
      confirmationValidated: true, confirmationNonce: randomUUID() });
    f.context.config.vaultPath = vaultPath;
    await f.morning();
    const bundleId = f.latest();
    ids.push(bundleId);
    updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
      record.bundle.createdAt = "2020-01-01T00:00:00Z";
      return record;
    } });
  }
  writeFileSync(protectedPath(f, ids[2]), "{");
  const service = createObsidianBridgeService({ enabled: true, dryRun: false, watch: false,
    workspaces: [{ workspace_id: f.c.workspaceIdentity, path: current, agent_id: agentId }, { path: old }],
  }, {
    baseDbPath: f.baseDbPath,
    reviewAgentIds: () => [agentId],
    reviewWorkspaceIdentity: () => ({ workspaceDir: current, workspaceIdentity: f.c.workspaceIdentity }),
    mutationPolicyForWorkspace: () => parseObsidianCommandPlan(["dashboards", "build"], {
      memoryCtx: f.c, baseDbPath: f.baseDbPath, mode: "apply", allowWrite: true, vaultConfirmed: true, dashboardService: true,
    }).mutationPolicy,
  });
  const result = await service.rebuildDashboards({ lancedbRecords: [] });
  for (const bundleId of ids.slice(0, 2)) assert.equal(loadOwnedReviewBundle({ policy: f.policy, bundleId }).bundle.status, "expired");
  assert.equal(result.reviewExpiryErrors, 1);
});

for (const edit of ["none", "two", "conflict", "md", "json", "missing", "block", "expire", "expire-edited"]) test("N49-3-1 verify the v7.29.3 display pair before applying, edit=" + edit, async () => {
  const f = fixture({ enabled: false });
  if (edit === "block") {
    mkdirSync(join(f.vaultPath, "plur1bus"));
    const block = buildManagedBlock({ id: "index", body: "original" });
    writeFileSync(join(f.vaultPath, "plur1bus", "index.md"), block.replace("original", "changed"));
  }
  // R-01-2: 7.29.3 wrote the plural and conflict wording without umlauts.
  const [extra, lead] = {
    two: [[proposal("low", { reason: "second", text: "second" })], "2 Vorschlaege und 1 Duplikat mit. Nichts davon ist dringend, aber ein Blick lohnt sich, bevor es angewendet wird."],
    conflict: [["a", "b"].map(text => ({ type: "conflict_resolution", risk: "high", reason: text, text, target: text })),
      "1 Vorschlag, 2 Widersprueche und 1 Duplikat mit. Ein paar Widerspruechlichkeiten sind dabei, die eine kurze Entscheidung brauchen."],
  }[edit] ?? [[], "1 Vorschlag und 1 Duplikat mit. Nichts davon ist dringend, aber ein Blick lohnt sich, bevor es angewendet wird."];
  await f.morning([proposal("low"), ...extra]);
  const bundleId = f.latest();
  const path = join(f.vaultPath, "plur1bus/review-bundles", bundleId);
  updateOwnedReviewBundle({ policy: f.policy, bundleId, update(record) {
    delete record.displayHashes;
    return record;
  } });
  // Differences captured with the v7.29.3 renderer on this fixture.
  const md = readFileSync(path + ".md", "utf8")
    .replace(/^This run surfaced .*$/m, "Dieser Durchlauf bringt 1 Fund, " + lead)
    .replace("Internal block changed. Please check the edits.", "Interner Block wurde verändert — wird beim Anwenden korrigiert")
    .replace(/^- warning: .*missing_review_root.*$/m, "- warning: Review root is missing or not yet generated. (missing_review_root, plur1bus)")
    .replace(/## User Action Checklist[\s\S]+/, `## User Action Checklist

- [ ] Review warnings and blocked items.
- [ ] Open this ReviewBundle in Obsidian for full item details.
- [ ] Refresh the Telegram summary with \`/plur1bus_review show ${bundleId}\`.
- [ ] Approve low-risk items with \`/plur1bus_review approve ${bundleId} low-risk\`.
- [ ] Reject all pending items with \`/plur1bus_review reject ${bundleId} all\`.
- [ ] Run \`/plur1bus_review apply ${bundleId}\` after approval.

## Apply Instructions

A checked box in Obsidian is not approval. The apply command re-reads this bundle, revalidates preconditions and hashes, and applies approved items only.
A Telegram reply does not need to repeat the bundle id. Without an id, show/explain/approve/reject use the latest pending bundle; apply uses the latest approved bundle.
`);
  writeFileSync(path + ".md", md + (edit === "md" ? "edited" : ""));
  const json = readFileSync(path + ".items.json", "utf8") + (edit === "json" || edit === "expire-edited" ? " " : "");
  writeFileSync(path + ".items.json", json);
  if (edit.startsWith("expire")) {
    const result = await expireStaleBundles(f.context.config, { mutationPolicy: f.policy, now: new Date(Date.now() + 10 * day) });
    assert.equal(result.expired, 1);
    assert.equal(readFileSync(path + ".md", "utf8"), md);
    await f.run(["review", "refresh", bundleId]);
    if (edit === "expire") assert.match(readFileSync(path + ".md", "utf8"), /Status: expired/);
    else {
      assert.equal(readFileSync(path + ".md", "utf8"), md);
      assert.equal(readFileSync(path + ".items.json", "utf8"), json);
    }
    return;
  }
  if (edit === "missing") (await import("node:fs")).renameSync(path + ".items.json", path + ".saved");
  await f.run(["review", "quickapply", bundleId]);
  assert.equal(f.writes.length, edit === "two" ? 2 : 1);
  const updated = readFileSync(path + ".md", "utf8");
  if (["none", "two", "conflict", "block"].includes(edit)) {
    assert.match(updated, /- Status: applied/);
    if (edit === "block") assert.match(updated, /Internal block changed/);
    assert.equal(JSON.parse(readFileSync(path + ".items.json")).items[0].status, "applied");
  } else {
    assert.equal(updated, md + (edit === "md" ? "edited" : ""));
    if (edit === "missing") assert.equal(existsSync(path + ".items.json"), false);
    else assert.equal(readFileSync(path + ".items.json", "utf8"), json);
  }
});

test("N50-5-6 localize missing bundle fields in German while keeping English reports", async () => {
  const f = fixture({ enabled: false });
  const dir = join(f.vaultPath, "plur1bus/review-bundles");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "older.md"), "---\ntype: plur1bus-review-bundle\nbundleId: older\ncreatedAt: 2026-01-01\nstatus: applied\nobsidianBridgeVersion: 4.2.18\n---\n");
  const result = await f.morning();
  const id = f.latest();
  const md = readFileSync(join(dir, id + ".md"), "utf8");
  assert.match(md, /Missing applyMode/);
  const legacy = { code: "missing_review_bundle_field", message: "Missing applyMode", severity: "error" };
  const old = reviewBundleSummary({ maintenance: { findings: [legacy] } });
  for (const text of [result.text, (await f.run(["review", "show", id])).text, old]) {
    assert.match(text, /Feld applyMode fehlt/);
    assert.doesNotMatch(text, /Missing applyMode/);
  }
});

for (const mode of ["N51-3-1", "N51-3-3", "O-50", "O-51"]) test(mode + " initialize only the selected vault and preserve existing files", async () => {
  const f = fixture();
  const { baseDbPath, vaultPath } = f;
  const memoryCtx = { ...f.c, workspaceIdentity: "workspace:v1:notes", workspaceDir: vaultPath };
  const entry = { workspace_id: "notes", path: vaultPath, allowDotObsidianWrite: mode !== "O-51" };
  if (mode !== "N51-3-3") entry.agent_id = agentId;
  delete f.context.config.vaultPath;
  f.context.config.allowDotObsidianWrite = mode === "O-51";
  f.context.config.workspaces = [entry];
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
  const run = async () => JSON.parse((await f.run(["init", "workspaces", "--verbose"], { memoryCtx, workspaceDir: vaultPath })).text);
  const target = join(vaultPath, ".obsidian/app.json");
  if (mode === "N51-3-1") {
    mkdirSync(join(vaultPath, "memory"));
    writeFileSync(join(vaultPath, "memory/cards"), "personal");
    const result = await run();
    assert.equal(result.ok, false);
    assert.equal(result.path, "memory/cards");
    assert.equal(readFileSync(join(vaultPath, "memory/cards"), "utf8"), "personal");
    assert.equal(existsSync(join(vaultPath, "people")), false);
    assert.equal(existsSync(target), false);
    return;
  }
  assert.equal((await run()).ok, true);
  assert.equal(existsSync(target), mode !== "O-51");
  if (mode === "O-50") {
    writeFileSync(target, '{"manual":true}');
    assert.equal((await run()).ok, true);
    assert.equal(readFileSync(target, "utf8"), '{"manual":true}');
  }
});

test("N51-3-2 canonicalize a protected UUID before show and quickapply", async () => {
  const f = fixture({ enabled: false });
  await f.morning();
  const id = f.latest(), input = id.toUpperCase();
  const shown = await f.run(["review", "show", input]);
  assert.ok(shown.text.includes(id), shown.text);
  await f.run(["review", "quickapply", input]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.record().bundle.status, "reviewed");
  assert.equal(f.record().items[0].status, "applied");
  assert.ok(existsSync(join(f.vaultPath, "plur1bus/review-bundles", id + ".md")));
});

test("O-52 doctor reports a file occupying a required directory", async () => {
  const { doctorObsidianBridge } = await import("../lib/obsidian-bridge.js");
  const f = fixture();
  mkdirSync(join(f.vaultPath, "memory"));
  writeFileSync(join(f.vaultPath, "memory/cards"), "personal");
  const report = await doctorObsidianBridge({ workspaces: [{ path: f.vaultPath, workspace_id: "notes", agent_id: agentId }] });
  assert.ok(report.reports[0].issues.some(issue => issue.code === "workspace_directory_conflict" && issue.path === "memory/cards"));
  assert.equal(report.ok, false);
});

test("N51-5-2 comments on bundle fields preserve protected expiry warnings", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 1) });
  const f = fixture();
  f.context.config.staleBundleMaxAgeDays = 7;
  await f.morning();
  const id = f.latest();
  const path = join(f.vaultPath, "plur1bus/review-bundles", id + ".md");
  const text = readFileSync(path, "utf8").replace(/^(bundleId|createdAt|status|applyMode|obsidianBridgeVersion):.*$/gm, "$& # Terminplanung");
  assert.match(text, /^bundleId: .*# Terminplanung$/m);
  writeFileSync(path, text);
  t.mock.timers.tick(8 * day);
  const report = JSON.parse((await f.run(["doctor"])).text.replace(/^```json\n|\n```$/g, ""));
  assert.ok(report.warnings.some(w => w.code === "stale_pending_bundle"));
  assert.equal(report.reviewBundleQueue[0].source, "protected");
  assert.equal(readFileSync(path, "utf8"), text);
});

test("N51-5-4 warn about blank required fields in bundle YAML", async () => {
  const f = fixture({ enabled: false });
  const dir = join(f.vaultPath, "plur1bus/review-bundles");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "older.md"), "---\ntype: plur1bus-review-bundle\nbundleId: # note\ncreatedAt: [ ]\nstatus: '  '\napplyMode:\nobsidianBridgeVersion: []\n---\n");
  await f.morning();
  const text = readFileSync(join(dir, f.latest() + ".md"), "utf8");
  for (const key of ["bundleId", "createdAt", "status", "applyMode", "obsidianBridgeVersion"]) {
    assert.ok(text.includes("Missing " + key), key);
  }
});

for (const allow of [false, true]) test("N52-3-1 global and local vault coincide, local setting " + allow, async () => {
  const f = fixture();
  const { baseDbPath, vaultPath } = f;
  const memoryCtx = { ...f.c, workspaceIdentity: "workspace:v1:notes", workspaceDir: vaultPath };
  f.context.config.allowDotObsidianWrite = !allow;
  f.context.config.workspaces = [{ workspace_id: "notes", path: vaultPath, allowDotObsidianWrite: allow }];
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
  await f.run(["init", "workspaces", "--verbose"], { memoryCtx, workspaceDir: vaultPath });
  assert.equal(existsSync(join(vaultPath, ".obsidian/app.json")), allow);
});

test("N52-3-2 adding an explicit agent preserves an equivalent bridge marker", async () => {
  const f = fixture();
  const { baseDbPath, vaultPath } = f;
  const memoryCtx = { ...f.c, workspaceIdentity: "workspace:v1:notes", workspaceDir: vaultPath };
  delete f.context.config.vaultPath;
  f.context.config.allowDotObsidianWrite = true;
  const entry = { workspace_id: "notes", path: vaultPath };
  f.context.config.workspaces = [entry];
  recordOwnedVaultConfirmation({ baseDbPath, memoryCtx, vaultPath, confirmationValidated: true, confirmationNonce: randomUUID() });
  const run = async () => JSON.parse((await f.run(["init", "workspaces", "--verbose"], { memoryCtx, workspaceDir: vaultPath })).text);
  assert.ok((await run()).ok);
  const target = join(vaultPath, ".obsidian/app.json");
  assert.ok(existsSync(target));
  writeFileSync(target, '{"manual":true}');
  entry.agent_id = agentId;
  assert.ok((await run()).ok);
  assert.equal(readFileSync(target, "utf8"), '{"manual":true}');
});

test("N52-3-3 chat doctor reports a file occupying a required directory", async () => {
  const f = fixture();
  mkdirSync(join(f.vaultPath, "memory"));
  mkdirSync(join(f.vaultPath, "plur1bus"), { recursive: true });
  const target = join(f.vaultPath, "memory/cards");
  writeFileSync(target, "personal");
  const report = JSON.parse((await f.run(["doctor"])).text.replace(/^```json\n|\n```$/g, ""));
  assert.equal(report.ok, false);
  assert.ok(report.criticalFindings.some(issue => issue.code === "workspace_directory_conflict" && issue.path === "memory/cards"));
  assert.equal(readFileSync(target, "utf8"), "personal");
});

test("N52-3-4 N52-5-3 backlog cursors normalize UUID case", async () => {
  const f = fixture();
  await f.morning();
  const source = JSON.parse(readFileSync(protectedPath(f, f.latest())));
  for (let i = 0; i < 6; i++) {
    const id = "rb-" + randomUUID();
    source.bundleId = source.bundle.bundleId = source.bundle.bundle.bundleId = id;
    source.bundle.bundle.createdAt = new Date(Date.UTC(2023, 0, 1) + i * day).toISOString();
    writeFileSync(protectedPath(f, id), JSON.stringify(source));
  }
  const first = (await f.run(["review", "backlog"])).text;
  const [, next] = first.match(/review backlog (rb-[a-f0-9-]{36})/);
  const page = async cursor => (await f.run(["review", "backlog", cursor])).text;
  const second = await page(next);
  assert.notEqual(first, second);
  assert.equal(await page(next.toUpperCase()), second);
});

test("N52-5-2 a successful quickapply still reports a separate medium approval", async () => {
  const f = fixture();
  await f.morning([proposal("low"), proposal("medium")]);
  const id = f.latest();
  const medium = f.record().items.find(item => item.risk === "medium");
  await f.run(["review", "approve", id, medium.id]);
  for (let i = 0; i < 2; i++) {
    const { text } = await f.run(["review", "quickapply", id]);
    assert.match(text, /1 genehmigte Aktion wartet auf Ausführung/);
    assert.ok(text.includes("review apply " + id));
    assert.doesNotMatch(text, /Vorschlag wartet/);
    assert.equal(f.writes.length, 1);
  }
});

test("N53-3-2 marked Obsidian configuration rejects directories before setup", async () => {
  const { initWorkspace } = await import("../lib/obsidian-bridge.js");
  const f = fixture();
  const workspace = { path: f.vaultPath, workspaceId: "main", agentId: "reviewer", allowDotObsidianWrite: true };
  const dir = join(f.vaultPath, ".obsidian");
  mkdirSync(join(dir, "app.json"), { recursive: true });
  writeFileSync(join(dir, "plur1bus-bridge.json"), JSON.stringify({ managedBy: "PLUR1BUS Obsidian Bridge", workspace_id: "main" }));
  const result = initWorkspace(workspace, { dryRun: false, mutationPolicy: f.policy });
  assert.equal(result.ok, false);
  assert.equal(result.path, ".obsidian/app.json");
  assert.deepEqual(readdirSync(f.vaultPath), [".obsidian"]);
});

test("N53-3-3 doctor checks existing review subdirectories without creating them", async () => {
  const f = fixture();
  mkdirSync(join(f.vaultPath, "plur1bus"));
  const file = join(f.vaultPath, "plur1bus/review-bundles");
  writeFileSync(file, "personal");
  const report = JSON.parse((await f.run(["doctor"])).text.replace(/^```json\n|\n```$/g, ""));
  assert.equal(report.ok, false);
  assert.equal(readFileSync(file, "utf8"), "personal");
});

test("N53-3-4 unsaved morning preview does not initialize a review layout", async () => {
  const f = fixture({ enabled: false });
  f.context.config.morningReview = { writeReviewBundle: false };
  await f.morning();
  assert.equal(existsSync(join(f.vaultPath, "plur1bus")), false);
});

test("N53-5-1 simple Neo explanations preserve the effective scope", async () => {
  for (const [record, expected] of [
    [{ scope: "user", visibility: { scope: "agent_private" } }, "user"],
    [{ visibility: { scope: "agent_private" }, origin: { scope: "workspace" } }, "agent_private"],
    [{ origin: { scope: "workspace" } }, "workspace"],
    [{}, "unknown"],
  ]) {
    const f = fixture();
    await f.run(["memory", "explain", "t1"], { findRecord: () => ({ id: "t1", ...record }) });
    const text = readFileSync(join(f.vaultPath, "plur1bus/memory-explanations/t1.md"), "utf8");
    assert.ok(text.includes("- Scope: " + expected));
  }
});
