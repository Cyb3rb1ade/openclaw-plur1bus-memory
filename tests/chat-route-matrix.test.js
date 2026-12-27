import test from "node:test";
import assert from "node:assert/strict";
import * as routes from "../lib/chat-route.js";
import { channelIdentityUserPrincipal, describeDirectSessionRoute, resolveHostCommandRouteFacts } from "../lib/memory-request-context.js";
import { describeSessionKey } from "../lib/log-redact.js";
import { normalizeReminderSessionKey } from "../lib/reminder-visibility.js";
import { reminderTelegramTarget } from "../adapter/openclaw/register-reminder-delivery.js";
import { telegramReviewTarget, discordReviewRecipient } from "../lib/setup/feature-cron-plan.js";
import { reviewCronSessionKey } from "../lib/setup/feature-cron-plugin-runtime.js";
import { verifyOwnerDirectChat } from "../lib/recall-context.js";

const host = {
  parseAgentSessionKey(key) {
    const m = /^agent:([^:]+):(.+)$/.exec(key);
    return m && { agentId: m[1], rest: m[2] };
  },
  parseThreadSessionSuffix(rest) {
    const at = rest.lastIndexOf(":thread:");
    return at < 0 ? { baseSessionKey: rest } : { baseSessionKey: rest.slice(0, at), threadId: rest.slice(at + 8) };
  },
  normalizeMessageChannel: channel => channel.toLowerCase(),
  normalizeOptionalAccountId: account => account.toLowerCase(),
};
const agentId = "main", channel = "telegram", peer = "55500111";
function reminder(sessionKey, accountId) {
  const match = { channel, accountId };
  const ownerUserId = channelIdentityUserPrincipal(channel, peer, accountId);
  return reminderTelegramTarget({ origin: "dm", storedBy: agentId, ownerUserId, sessionKey }, agentId, { bindings: [{ agentId, match }] });
}

for (const accountId of ["default", "thread", "topic", "group", "channel", "supergroup", "direct-topic"]) {
  for (const [suffix, targetSuffix, threadId] of [
    ["", "", ""], [":topic:7", ":topic:7", "7"], [":direct-topic:7", ":direct-topic:7", "7"],
    [":thread:7", ":topic:7", "7"], [":thread:" + peer + ":7", ":direct-topic:7", "7"],
  ]) test("A3 T1-18 V1-12 N15-1-6 N18-1-2 N23-1-2 N25-1-1 N27-1-3 N35-1-4 N36-1-4 " + accountId + suffix, () => {
    const base = "agent:main:telegram:" + accountId + ":direct:" + peer;
    const sessionKey = base + suffix, from = channel + ":" + peer + targetSuffix;
    const facts = resolveHostCommandRouteFacts({ agentId, channel, accountId, sessionKey, from }, host);
    assert.deepEqual([facts.accountId, facts.peerKind, facts.parentPeerId, facts.threadId, facts.sessionKey],
      [accountId, "direct", peer, threadId, sessionKey]);
    assert.equal(Boolean(describeDirectSessionRoute(sessionKey, host)), !suffix);
    assert.equal(normalizeReminderSessionKey(sessionKey), base);
    assert.deepEqual(reminder(sessionKey, accountId), { accountId, to: peer });
    const owner = verifyOwnerDirectChat({ sessionKey, agentId, owners: { main: [peer] },
      memoryCtx: { userPrincipal: "proved", userId: peer, channel, accountId } });
    assert.equal(owner, true);
    assert.match(describeSessionKey(sessionKey), /kind=direct peer=[a-f0-9]{12}$/);
    const delivery = telegramReviewTarget({ mode: "announce", channel, accountId, to: from });
    assert.equal(reviewCronSessionKey(agentId, delivery, {}), suffix ? null : base);
    const session = routes.parseSessionRoute(sessionKey);
    const target = routes.parseDeliveryRoute(from, { provider: channel });
    for (const route of [session, target]) assert.deepEqual([route.provider, route.peerKind, route.peerId, route.threadId],
      [channel, "direct", peer, threadId]);
    assert.equal(session.baseSessionKey, base);
    assert.equal(session.suffix, suffix);
    assert.equal(routes.parseDeliveryRoute(peer + targetSuffix, { provider: channel, source: "callback" }).threadId, threadId);
    assert.throws(() => resolveHostCommandRouteFacts({ agentId, channel, accountId: "other", sessionKey, from }, host));
  });
}
for (const kind of ["group", "channel"]) for (const marker of ["topic", "direct-topic"]) {
  test("A3 N19-1-1 N20-1-2 " + kind + " " + marker, () => {
    const sessionKey = "agent:main:telegram:" + kind + ":-42:" + marker + ":7";
    const from = "telegram:-42:" + marker + ":7";
    assert.equal(resolveHostCommandRouteFacts({ agentId, channel, sessionKey, from }, host).peerKind, kind);
    assert.equal(routes.chatContextFromSessionKey(sessionKey).kind, kind);
    assert.equal(reminder(sessionKey, "default"), null);
    assert.equal(telegramReviewTarget({ channel, mode: "announce", to: from }), null);
    assert.throws(() => resolveHostCommandRouteFacts({ agentId, channel, sessionKey, from: "telegram:direct:-42" }, host));
  });
}
for (const tail of ["-42", peer + ":thread:", peer + ":topic:", peer + ":direct-topic:",
  peer + ":topic:7:thread:8", peer + ":thread:9:7", peer + ":thread::7", peer + ":topic:7:8"]) {
  test("A3 N26-1-2 rejects malformed or contradictory DM " + tail, () => {
    const sessionKey = "agent:main:telegram:thread:direct:" + tail;
    assert.throws(() => resolveHostCommandRouteFacts({ agentId, channel, sessionKey, from: "telegram:" + peer }, host));
    assert.equal(routes.chatContextFromSessionKey(sessionKey).kind, "unknown");
    assert.equal(reminder(sessionKey, "thread"), null);
    assert.match(describeSessionKey(sessionKey), /^sessionKeyHash=/);
  });
}
test("A3 stored keys and delivery-only forms do not establish an inbound identity", () => {
  const key = "agent:main:telegram:direct:42";
  assert.equal(normalizeReminderSessionKey(key), "agent:main:telegram::direct:42");
  for (const from of ["42", "42:7", "42:topic:7", "telegram::direct:42"]) {
    assert.throws(() => resolveHostCommandRouteFacts({ agentId, channel, sessionKey: key, from }, host));
  }
  for (const target of ["user:42", "discord:42", "discord:user:42", "@42", "<@!42>"]) {
    assert.equal(discordReviewRecipient({ channels: { discord: {} } }, "default", target), "42");
  }
  assert.equal(discordReviewRecipient({ channels: { discord: {} } }, "default", "42"), null);
});

test("A3 N27-1-3 capture, episode and evidence agree on the peer without trusting malformed sessions", async () => {
  const { hasCapturePeer } = await import("../lib/source-message-id.js");
  const { locationFromSessionKey } = await import("../lib/episodes.js");
  const { classifyCaptureSource } = await import("../lib/runtime-scheduler.js");
  const { isAutoApplyEligibleEvidenceRow } = await import("../lib/jobs/skill-miner/evidence-aggregator.js");
  for (const [rest, usable, location, evidence] of [
    ["group:direct:42:direct-topic:7", true, "dm", true],
    ["channel:dm:42:thread:42:7", true, "dm", true],
    ["group:-42:topic:7", true, "group", false],
    ["group:direct:42:topic:", false, "session", false],
  ]) {
    const sessionKey = "agent:main:telegram:" + rest;
    assert.equal(hasCapturePeer(sessionKey, agentId, channel), usable);
    assert.equal(locationFromSessionKey(sessionKey), location);
    assert.equal(classifyCaptureSource({}, { sessionKey, agentId }, { isWorkspaceSubagent: () => true }), usable ? null : "subagent");
    assert.equal(isAutoApplyEligibleEvidenceRow({ sessionKey, origin: "dm", sourceMessageRole: "user", epistemicStatus: "trusted" }), evidence);
  }
});

test("A3 stored group routes retain an account named thread, without widening the host grammar", () => {
  const sessionKey = "agent:main:telegram:thread:group:-42:topic:7";
  assert.deepEqual(routes.chatContextFromSessionKey(sessionKey), { kind: "group", chatKey: "telegram:group:-42" });
  assert.equal(routes.parseSessionRoute(sessionKey).accountId, "thread");
  assert.throws(() => resolveHostCommandRouteFacts({ agentId, channel, sessionKey, from: "telegram:-42:topic:7" }, host));
  assert.equal(routes.parseSessionRoute("agent:main:telegram:thread:direct:42:thread:thread").threadId, "thread");
});

test("A3 unresolved chat keys cannot use legacy DM or maintenance privileges", async () => {
  const { buildContextPolicy, originRelation, contextAllows } = await import("../lib/recall-context.js");
  const { resolveToolMemoryRequestContext } = await import("../lib/memory-request-context.js");
  const request = { kind: "direct", ownerDirect: true, chatKey: "telegram:default:direct:42" };
  assert.equal(originRelation({ origin: "dm" }, request), "sameChat");
  for (const rest of ["default:direct:99:thread:99:7:heartbeat", "direct:99:topic:7:thread:8", "group:-42:topic:7:thread:8"]) {
    const sessionKey = "agent:main:telegram:" + rest;
    const card = { origin: "dm", sessionKey, sensitivity: "confidential" };
    assert.equal(originRelation(card, request), "foreignDirect");
    const policy = buildContextPolicy({ sessionKey, contextWeightingCfg: { enabled: true } });
    assert.ok(policy);
    assert.equal(contextAllows(card, policy), false);
    if (!rest.endsWith(":heartbeat")) assert.equal(resolveToolMemoryRequestContext({ agentId, sessionKey }).chatKind, "group");
  }
});

test("A3 tool delivery and operator routes validate the peer before use", async () => {
  const { resolveToolMemoryRequestContext } = await import("../lib/memory-request-context.js");
  for (const marker of ["topic", "direct-topic"]) {
    const ctx = { agentId, messageChannel: channel, deliveryContext: { to: "telegram:42:" + marker + ":7" } };
    assert.equal(resolveToolMemoryRequestContext(ctx).chatId, "42");
    assert.throws(() => resolveToolMemoryRequestContext({ ...ctx, chatId: "7" }));
  }
  assert.equal(resolveToolMemoryRequestContext({ agentId, messageChannel: channel, deliveryContext: { to: "telegram:42:topic:" } }).chatId, "");
  assert.equal(describeDirectSessionRoute("agent:main:telegram:bot:direct: -10042", host), null);
});

test("A3 short session keys are never logged as literal job IDs", async () => {
  const { summarizeJobResultForLog } = await import("../lib/log-redact.js");
  for (const id of ["agent:a:direct:alice", "AGENT:a:dm:42"]) assert.match(summarizeJobResultForLog({ id }).id, /^sessionKeyHash=/);
});

test("A3 cron targets reconcile embedded and explicit Telegram topics", async () => {
  const { deriveAgentDelivery } = await import("../lib/setup/feature-cron-plan.js");
  const derive = (to, threadId) => deriveAgentDelivery(agentId, [{ agentId, delivery: { mode: "announce", channel, to, threadId } }]);
  for (const marker of [":topic:", ":direct-topic:", ":"]) {
    const to = "42" + marker;
    assert.equal(derive(to + "7", 7)?.to, to + "7");
    assert.equal(derive(to + "7", 8), null);
    for (const invalid of ["0", "07", "9007199254740992"]) assert.equal(derive(to + invalid), null);
  }
});

test("S-42 a valid per-peer route lacks a provider but is not a malformed group", async () => {
  const { buildContextPolicy } = await import("../lib/recall-context.js");
  const { resolveToolMemoryRequestContext } = await import("../lib/memory-request-context.js");
  for (const kind of ["direct", "dm"]) {
    const sessionKey = "agent:main:" + kind + ":owner";
    assert.equal(routes.unresolvedChatRoute(sessionKey), false);
    assert.equal(buildContextPolicy({ sessionKey, contextWeightingCfg: { enabled: true } }), null);
    assert.equal(resolveToolMemoryRequestContext({ agentId, sessionKey }).chatKind, "unknown");
    assert.equal(routes.unresolvedChatRoute(sessionKey + ":topic:7:thread:8"), true);
  }
  assert.equal(routes.unresolvedChatRoute("agent:main:telegram:supergroup:-42"), true);
});

const groupPeers = [
  ...["!raum:server.org", "!Raum:server.org:8448", "#alias:localhost", "!raum:synapse", "!raum:[::1]:8448"].map(peer => ["matrix", peer]),
  ...["19:abc@thread.tacv2", "19:meeting_x@thread.v2"].map(peer => ["msteams", peer]),
  ["feishu", "oc_raum:sender:ou_a"], ["feishu", "oc_raum:topic:om_a:sender:ou_a"], ["slack", "team:t1:channel:c1"],
  ["clickclack", "channel:chn_1"], ["qa-channel", "group:g1"], ["buzz", "buzz:0a-1b"], ["tlon", "club:0v1.abcde"],
];
const directPeers = [
  ...["@user:server.org", "@User:server.org:8448", "@user:synapse", "@user:[::1]", "@user:10.0.0.1"].map(peer => ["matrix", peer]),
  ["feishu", "comment-doc:docx:tok"], ["msteams", "29:1abc_d"], ["signal", "uuid:0a-1b"], ["slack", "team:t1:user:u1"],
  ["clickclack", "dm:usr_1"], ["qa-channel", "dm:bob"], ["a2a", "peer:ctx-1"],
];

test("N57-D-3 Matrix rooms and Teams conversations are group chats like any other", async () => {
  const { buildContextPolicy, originRelation } = await import("../lib/recall-context.js");
  const { locationFromSessionKey } = await import("../lib/episodes.js");
  const { hasCapturePeer } = await import("../lib/source-message-id.js");
  const { isGroupHookContext } = await import("../lib/group-reasoning-filter.js");
  for (const [provider, peer] of groupPeers) for (const kind of ["group", "channel"]) {
    const base = "agent:main:" + provider + ":" + kind + ":" + peer;
    const chatKey = (provider + ":" + kind + ":" + peer).toLowerCase();
    assert.deepEqual(routes.chatContextFromSessionKey(base), { kind, chatKey });
    const thread = routes.parseSessionRoute(base + ":thread:$ev:server.org", host);
    assert.deepEqual([thread.peerKind, thread.peerId, thread.threadId, thread.baseSessionKey], [kind, peer, "$ev:server.org", base]);
    assert.equal(routes.chatContextFromSessionKey(base + ":thread:$ev:server.org").chatKey, chatKey);
    assert.deepEqual([routes.parseSessionRoute(provider + ":bot:" + kind + ":" + peer)].map(r => [r.accountId, r.peerId]), [["bot", peer]]);
    assert.equal(routes.unresolvedChatRoute(base), false);
    assert.equal(routes.hasGroupSessionHint(base), true);
    assert.equal(locationFromSessionKey(base), kind);
    assert.equal(isGroupHookContext({ sessionKey: base }), true);
    assert.equal(hasCapturePeer(base, agentId, provider), true);
    assert.match(describeSessionKey(base), new RegExp("channel=" + provider + " kind=" + kind + " peer=[a-f0-9]{12}$"));
    const { request } = buildContextPolicy({ sessionKey: base, contextWeightingCfg: { enabled: true } });
    assert.equal(originRelation({ sessionKey: base }, request), "sameChat");
    assert.equal(originRelation({ sessionKey: base.replace(peer, "other-chat") }, request), "otherGroup");
    assert.equal(originRelation({ sessionKey: "agent:main:telegram:direct:42" }, request), "foreignDirect");
  }
});

test("N57-D-3 a colon never turns a direct chat, a suffix or a malformed key into a group", () => {
  for (const rest of ["matrix:direct:!raum:server.org", "matrix:bot:direct:!raum:server.org", "matrix:group:direct:!raum:server.org",
    "matrix:channel:dm:19:abc@thread.tacv2", "msteams:direct:19:abc@thread.tacv2", "msteams:group:19:a_b@unq.gbl.spaces",
    "matrix:channel:!raum:server.org:heartbeat", "matrix:channel:!raum:heartbeat", "matrix:channel:!raum:server.org:active-memory:1",
    "telegram:group:-42:heartbeat", "telegram:group:-42:7", "telegram:group:-42:topic:7:8", "matrix:supergroup:!raum:server.org",
    "matrix:channel:!raum:", "matrix:channel::server.org"]) {
    for (const key of [rest, "agent:main:" + rest]) for (const h of [null, host]) assert.equal(routes.parseSessionRoute(key, h), null, key);
  }
});

test("N57-D-3 a peer with a colon is read exactly like a plain one in every position", () => {
  const segments = ["main", "telegram", "matrix", "bot", "group", "channel", "supergroup", "direct", "dm", "thread", "topic", "direct-topic", "heartbeat", "42", "-42", ""];
  const isDirect = kind => kind === "direct" || kind === "dm";
  const parse = (key, h) => { try { return routes.parseSessionRoute(key, h); } catch (error) { return error.message; } };
  const keys = [];
  const extend = (parts, left) => { if (parts.length) keys.push(parts); if (left) for (const segment of segments) extend([...parts, segment], left - 1); };
  extend([], 4);
  for (const parts of keys) for (const h of [null, host]) {
    const plain = parse("agent:main:" + parts.join(":"), h);
    // "direct:dm:<id>" is a per-peer key of a channel that writes its targets as peers.
    if (plain?.peerId && !(isDirect(parts[0]) && parts[1] === "dm")) assert.ok(!plain.peerId.includes(":"), parts.join(":"));
  }
  for (const head of [[], ["bot"], ["thread"], ["group"], ["channel"], ["direct"]]) for (const kind of ["group", "channel", "supergroup", "direct", "dm"]) {
    for (const tail of ["", ":thread:7", ":thread:a:b", ":topic:7", ":direct-topic:7", ":thread:", ":heartbeat", ":thread:thread"]) {
      for (const [forms, kinds] of [[groupPeers, ["group", "channel"]], [directPeers, ["direct", "dm"]]]) for (const [provider, peer] of forms) for (const h of [null, host]) {
        const key = name => ["agent:main", provider, ...head, kind, name].join(":") + tail;
        const plain = parse(key("plain-peer"), h);
        // The kind is the one of the same key with a plain peer, and only the matching form is taken.
        const fits = kinds.includes(plain?.rawKind);
        // "group:dm:<id>" names account and kind as well, and a peer such as "group:<id>" may take the
        // head for its kind. No channel writes these keys.
        if (!fits ? /^(?:dm|channel|group):/.test(peer) : head.length && !plain.accountId) continue;
        const expected = fits
          ? JSON.parse(JSON.stringify(plain).replaceAll("plain-peer", peer)) : null;
        assert.deepEqual(parse(key(peer), h), expected, key(peer));
      }
    }
  }
});

test("N57-D-8 a direct peer with a colon keeps its own chat and the rights of its proved sender", async () => {
  const { buildContextPolicy, originRelation } = await import("../lib/recall-context.js");
  const { hasCapturePeer } = await import("../lib/source-message-id.js");
  const contextWeightingCfg = { enabled: true };
  for (const [provider, peer] of directPeers) {
    const owners = { main: [peer] };
    for (const account of ["", "bot", "direct", "group", "thread"]) {
      const base = ["agent:main", provider, ...(account ? [account] : []), "direct", peer].join(":");
      const chatKey = [provider, account, "direct", peer].join(":").toLowerCase();
      const memoryCtx = { userPrincipal: "proved", userId: peer, channel: provider, accountId: account || "default" };
      for (const sessionKey of [base, base + ":thread:$ev:server.org"]) {
        assert.deepEqual(routes.chatContextFromSessionKey(sessionKey), { kind: "direct", chatKey });
        assert.equal(routes.parseSessionRoute(sessionKey, host).peerId, peer);
        assert.equal(hasCapturePeer(sessionKey, agentId, provider), true);
        assert.equal(verifyOwnerDirectChat({ sessionKey, agentId, owners, memoryCtx }), true);
        assert.equal(verifyOwnerDirectChat({ sessionKey, agentId, owners: { main: ["other"] }, memoryCtx }), false);
        assert.equal(verifyOwnerDirectChat({ sessionKey, agentId, owners, memoryCtx: { ...memoryCtx, userId: "other" } }), null);
        const { request } = buildContextPolicy({ sessionKey, contextWeightingCfg });
        assert.equal(request.kind, "direct");
        assert.equal(originRelation({ sessionKey: base }, request), "sameChat");
        assert.equal(originRelation({ sessionKey: base.replace(peer, "other-peer") }, request), "foreignDirect");
      }
      assert.match(normalizeReminderSessionKey(base), new RegExp("^agent:main:" + provider + ":" + account + ":direct:"));
      assert.equal(normalizeReminderSessionKey(normalizeReminderSessionKey(base)), normalizeReminderSessionKey(base));
    }
  }
  for (const peer of ["@user:server.org", "uuid:0a-1b", "team:t1:user:u1", "dm:usr_1"]) {
    const sessionKey = "agent:main:direct:" + peer;
    assert.equal(routes.unresolvedChatRoute(sessionKey), false);
    assert.equal(buildContextPolicy({ sessionKey, contextWeightingCfg }), null);
    const request = { kind: "direct", ownerDirect: true, chatKey: "matrix:default:direct:@other:server.org" };
    assert.equal(originRelation({ origin: "dm", sessionKey }, request), "foreignDirect");
  }
});

test("N57-D-8 a Feishu topic is a thread of its group, a Feishu sender has a chat of their own", () => {
  const base = "agent:main:feishu:group:oc_x";
  const topic = routes.parseSessionRoute(base + ":topic:om_1");
  assert.deepEqual([topic.peerId, topic.threadId, topic.suffix, topic.baseSessionKey], ["oc_x", "om_1", ":topic:om_1", base]);
  assert.equal(routes.chatContextFromSessionKey(base + ":topic:om_1").chatKey, "feishu:group:oc_x");
  const keys = [base, base + ":sender:ou_1", base + ":sender:ou_2", base + ":topic:om_1:sender:ou_1", base + ":topic:om_2:sender:ou_1"]
    .map(key => routes.chatContextFromSessionKey(key).chatKey);
  assert.ok(keys.every(Boolean));
  assert.equal(new Set(keys).size, keys.length);
  for (const rest of ["feishu:direct:ou_1:topic:om_1", "feishu:bot:direct:ou_1:topic:om_1", "feishu:group:oc_x:direct-topic:7"]) {
    assert.equal(routes.parseSessionRoute(rest), null, rest);
  }
});

test("N57-D-8 an extra segment never reaches the owner's direct chat or the chat of another session", () => {
  const plain = { telegram: "42", matrix: "@user:server.org", signal: "+4912", slack: "u1", feishu: "ou_1", msteams: "0f-aad",
    clickclack: "dm:usr_1", a2a: "peer", discord: "7", tlon: "~ship" };
  const suffixes = ["heartbeat", "active-memory:active-memory-1", "active-memory:1", "run:0a-1", "guest:12", "skills:ab", "foo", "foo:bar",
    "sender:ou_1", "user:u1", "uuid:0a", "dm:usr_1", "account:a:team:t", "7", "8448:1"];
  for (const [provider, peer] of Object.entries(plain)) for (const account of ["", "bot", "direct", "dm"]) for (const kind of ["direct", "dm"]) {
    const base = ["agent:main", provider, ...(account ? [account] : []), kind, peer].join(":");
    const { chatKey } = routes.chatContextFromSessionKey(base);
    assert.ok(chatKey, base);
    for (const suffix of suffixes) {
      const sessionKey = base + ":" + suffix;
      const args = { sessionKey, agentId, owners: { main: [peer, provider + ":" + peer] } };
      const memoryCtx = { userPrincipal: "proved", userId: peer, channel: provider, accountId: account || "default" };
      assert.notEqual(routes.chatContextFromSessionKey(sessionKey).chatKey, chatKey, sessionKey);
      for (const backgroundTurn of [false, true]) assert.notEqual(verifyOwnerDirectChat({ ...args, memoryCtx, backgroundTurn }), true, sessionKey);
      if (["heartbeat", "active-memory:1", "foo:bar"].includes(suffix)) assert.equal(routes.parseSessionRoute(sessionKey), null, sessionKey);
    }
  }
});
