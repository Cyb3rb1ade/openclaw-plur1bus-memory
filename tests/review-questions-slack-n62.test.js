// N62-G-2: the host folds the case of a Slack ID in session keys, the review cards still have to appear.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as routing from "openclaw/plugin-sdk/routing";

import { createReviewQuestions } from "../adapter/openclaw/review-questions.js";
import { resolveHostCommandMemoryContext } from "../lib/memory-request-context.js";
import { makeTempDir } from "./helpers/temp-dir.js";

async function turn(channel, senderId, { sessionPeer = senderId, body = "Hallo" } = {}) {
  const workspaceDir = makeTempDir("review-questions-");
  const sessionKey = routing.buildAgentSessionKey({
    agentId: "main", channel, accountId: "default", peer: { kind: "direct", id: sessionPeer }, dmScope: "per-account-channel-peer",
  });
  const seen = [], warnings = [];
  const questions = createReviewQuestions({
    api: { config: {
      channels: { [channel]: { accounts: { default: { defaultTo: senderId } } } },
      bindings: [{ agentId: "main", match: { channel, accountId: "default" } }],
    } },
    host: { logger: { warn: line => warnings.push(line) } },
    cfg: { security: { allowedUserIds: [senderId] } },
    reviewButtons: { async question({ memoryCtx }, answer) { seen.push(memoryCtx); return answer && { text: "ok" }; } },
    resolveRegisteredMemoryContext: (ctx, options) => resolveHostCommandMemoryContext({ getCurrentConversationBinding: () => null, ...ctx }, {
      resolveAgentWorkspaceDir: () => workspaceDir, routingLoader: async () => routing, ...options,
      resolveSessionEntry: async () => ({ available: true, entry: { sessionId: "s1" } }),
    }),
  });
  const sent = [];
  const result = await questions.dispatch({
    ctx: { ChatType: "direct", Provider: channel, AccountId: "default", SenderId: senderId, CommandAuthorized: true, RawBody: body },
    runId: "run-1", sessionKey, sendPolicy: "allow",
  }, { dispatchKind: "agent", dispatcher: {
    sendBlockReply: payload => sent.push(payload), sendFinalReply: payload => sent.push(payload), getQueuedCounts: () => ({}),
  } });
  return { sessionKey, seen, warnings, sent, handled: Boolean(result?.handled), active: seen[0] ? questions.active(seen[0]) : null };
}

for (const [channel, senderId] of [["slack", "U012AB3CD"], ["slack", "W012AB3CD"], ["mattermost", "abcdefghij0123456789klmnop"], ["discord", "1000000000000000004"]]) {
  test(`${channel} ${senderId}: the private dialogue is known and takes the answer`, async () => {
    const first = await turn(channel, senderId);
    assert.ok(first.sessionKey.endsWith(senderId.toLowerCase()));
    assert.deepEqual([first.seen.length, first.handled, first.warnings], [1, false, []]);
    assert.equal(first.seen[0].userId, senderId);
    assert.equal(first.seen[0].chatId, senderId);
    assert.ok(first.active);
    const answered = await turn(channel, senderId, { body: "ja 0123456789abcdef" });
    assert.deepEqual([answered.handled, answered.sent], [true, [{ text: "ok" }]]);
  });
}

test("the session of another Slack user stays closed", async () => {
  const other = await turn("slack", "U012AB3CD", { sessionPeer: "U999ZZ9ZZ", body: "ja 0123456789abcdef" });
  assert.deepEqual([other.seen.length, other.handled, other.sent], [0, false, []]);
});
