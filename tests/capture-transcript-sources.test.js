import assert from "node:assert/strict";
import test from "node:test";
import { createCaptureTranscriptSources } from "../adapter/openclaw/capture-transcript-sources.js";
import { captureMessageItems } from "../engine/capture/capture-turn.js";
import { registerCaptureHook } from "../adapter/openclaw/register-capture-hook.js";
import { sourceMessageIdForCapture } from "../lib/source-message-id.js";

const ctx = {agentId: "main", sessionKey: "agent:main:telegram:group:42", sessionId: "fixture-A"};
const assistant = (timestamp, content = "Routine completed.", meta) => ({
  role: "assistant", timestamp, content: [{type: "text", text: content}], ...(meta ? {__openclaw: meta} : {}),
});
const entry = (entryId, message, rest) => ({entryId, message, role: message.role, ...rest});
const page = (entries, cursor = "cursor-1", hasMore = false) => ({kind: "page", cursor, entries, hasMore});
const physical = (message, entryId) => sourceMessageIdForCapture(message, {
  ...ctx, transcriptSessionId: ctx.sessionId, transcriptEntryId: entryId,
});

function host(pages, options = {}) {
  const requests = [];
  const session = {
    resolveStorePath: () => "/synthetic/store",
    getSessionEntryAsync: options.getEntry ?? (async () => ({sessionId: ctx.sessionId, lifecycleRevision: "g1"})),
  };
  const api = {runtime: {agent: {session}}};
  const resolve = createCaptureTranscriptSources({api, timeoutMs: options.timeoutMs ?? 1000,
    loadRuntime: async () => ({readSessionTranscriptVisibleMessageDelta: async params => {
      requests.push(params);
      return await pages.shift();
    }}),
  });
  return {api, resolve, requests};
}

test("one agent_end reader supplies physical assistant ids and preserves a persisted DM/group transport id across replay", async () => {
  const reply = assistant(1801);
  const user = {role: "user", timestamp: 1800, content: "Run the scheduled check."};
  const storedUser = {...user, __openclaw: {transport: {channel: "telegram", messageId: "22"}}};
  for (const sessionKey of [ctx.sessionKey, "agent:main:telegram:direct:42"]) {
    const scope = {...ctx, sessionKey};
    const harness = host([page([entry("u1", storedUser), entry("a1", reply)]), page([], "cursor-2")]);
    const first = await harness.resolve([user, reply], scope);
    assert.equal(first.get(reply), physical(reply, "a1"));
    assert.equal(first.get(user), sourceMessageIdForCapture(storedUser, scope));
    const copied = structuredClone(reply);
    assert.equal((await harness.resolve([copied], scope)).get(copied), first.get(reply));
    assert.deepEqual(harness.requests, [
      {agentId: "main", sessionId: ctx.sessionId, sessionKey, storePath: "/synthetic/store", start: "transcript", maxMessages: 64, maxBytes: 262144},
      {...harness.requests[0], cursor: "cursor-1"},
    ]);
  }
});

test("repeated text, same millisecond and same run require a unique native item, role and exact content", async () => {
  const a = assistant(2010, "Acknowledged", {runId: "run", itemId: "first"});
  const b = assistant(2010, "Acknowledged", {runId: "run", itemId: "second"});
  const unlabelled = assistant(2010, "Acknowledged");
  const entries = [entry("row-a", a), entry("row-b", b)];
  const harness = host([page(entries), page([]), page([]), page([])]);
  const bound = await harness.resolve([a, b], ctx);
  assert.equal(bound.get(a), physical(a, "row-a"));
  assert.equal(bound.get(b), physical(b, "row-b"));
  assert.equal((await harness.resolve([unlabelled], ctx)).size, 0);
  assert.equal((await harness.resolve([a, structuredClone(a)], ctx)).size, 0);
  assert.equal((await harness.resolve([{...a, role: "user"}, {...b, content: "Other"}], ctx)).size, 0);
});

test("absent identity/time, forwarded originals, wrong sessions and unavailable hosts leave capture working", async () => {
  const original = assistant(13);
  const raw = {...original, timestamp: undefined};
  const foreign = {...original, provenance: {kind: "inter_session"}};
  const harness = host([page([entry("x", original)]), page([])]);
  assert.equal((await harness.resolve([raw], ctx)).size, 0);
  assert.equal((await harness.resolve([foreign], ctx)).size, 0);
  for (const invalid of [{...ctx, agentId: "other"}, {...ctx, sessionId: undefined}, {...ctx, sessionId: "fixture-B"}]) {
    assert.equal((await harness.resolve([original], invalid)).size, 0);
  }
  assert.equal(harness.requests.length, 2);
  assert.equal((await createCaptureTranscriptSources({api: {}})([original], ctx)).size, 0);
  const projected = {...original, __openclaw: {requesterOrigin: {sessionKey: "agent:main:other"}}};
  assert.equal((await host([page([entry("x", projected)])]).resolve([original], ctx)).size, 0);
});

test("generation reset and rewrite discard prior rows, allowing an explicitly identified replacement", async () => {
  const old = assistant(20);
  const harness = host([
    page([entry("old", old)]), {kind: "reset", cursor: "new", reason: "generation_mismatch"},
    page([entry("new", old, {supersedesEntryId: "old"})]), page([]),
  ]);
  assert.equal((await harness.resolve([old], ctx)).get(old), physical(old, "old"));
  assert.equal((await harness.resolve([old], ctx)).size, 0);
  assert.equal((await harness.resolve([old], ctx)).size, 0);
  const verified = {...old, __openclaw: {id: "new"}};
  assert.equal((await harness.resolve([verified], ctx)).get(verified), physical(verified, "new"));
});

test("a long history advances one bounded page per turn and evicted timestamp collisions never bind", async () => {
  const old = assistant(999, "same");
  const prefix = Array.from({length: 64}, (_, i) => entry(`row-${i}`, i === 0 ? old : assistant(i + 1)));
  const later = assistant(1000);
  const harness = host([page(prefix, "partial", true), page([entry("later", later), entry("duplicate", old)])]);
  assert.equal((await harness.resolve([old], ctx)).size, 0);
  assert.equal(harness.requests.length, 1);
  const result = await harness.resolve([later, old], ctx);
  assert.equal(result.get(later), physical(later, "later"));
  assert.equal(result.has(old), false);
  assert.equal(harness.requests.length, 2);
});

test("a read times out without blocking capture or reusing late rows, and loses authority on rebind", async () => {
  const reply = assistant(60);
  let settle;
  const harness = host([new Promise(resolve => { settle = resolve; }), page([entry("fresh", reply)])], {timeoutMs: 25});
  assert.equal((await harness.resolve([reply], ctx)).size, 0);
  assert.equal((await harness.resolve([reply], ctx)).size, 0);
  settle(page([entry("late", reply)]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await harness.resolve([reply], ctx)).get(reply), physical(reply, "fresh"));
  const metadata = [{sessionId: ctx.sessionId}, {sessionId: "rebound"}];
  const switched = host([page([entry("wrong", reply)])], {getEntry: async () => metadata.shift()});
  assert.equal((await switched.resolve([reply], ctx)).size, 0);
});

test("different native timestamps distinguish repetitions and all extracted parts retain the same physical parent", async () => {
  const parts = [{type: "text", text: "The first technical check was completed successfully."},
    {type: "text", text: "The second technical check was completed successfully."}];
  const a = {...assistant(1500), content: parts};
  const b = {...assistant(1501), content: parts};
  const harness = host([page([entry("first", a), entry("second", b)])]);
  const ids = await harness.resolve([a, b], ctx);
  assert.notEqual(ids.get(a), ids.get(b));
  const chunks = captureMessageItems(a, new Set(), ids.get(a));
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every(chunk => chunk.sourceMessageId === physical(a, "first")));
});

test("a revoked audience or unreadable active projection cannot disclose a cached match", async () => {
  const reply = assistant(1700);
  const harness = host([page([entry("a", reply)]), {kind: "unavailable", reason: "projection_rebuilding"}]);
  assert.equal((await harness.resolve([reply], ctx)).get(reply), physical(reply, "a"));
  assert.equal((await harness.resolve([reply], ctx)).size, 0);
  assert.equal((await harness.resolve([reply], {...ctx, assertMemoryAudienceCurrent() {throw new Error("revoked");}})).size, 0);
  assert.equal(harness.requests.length, 2);
});

test("normal capture registration preserves hook options and supplies its optional reader", async () => {
  let registered;
  const {api} = host([], {getEntry: async () => undefined});
  const runtime = api.runtime;
  let captureStarted = false;
  Object.defineProperty(api, "runtime", {
    get() {
      assert.ok(captureStarted, "registration must not access the runtime");
      return runtime;
    },
  });
  api.on = (name, run) => { if (name === "agent_end") registered = run; };
  registerCaptureHook({api, captureTurn: async (event, scope, options) => {
    assert.equal(typeof options.resolveTranscriptSources, "function");
    assert.equal(options.extra, 1);
    return options.resolveTranscriptSources(event.messages, scope);
  }});
  captureStarted = true;
  assert.equal((await registered({messages: [assistant(1)]}, ctx, {extra: 1})).size, 0);
});
