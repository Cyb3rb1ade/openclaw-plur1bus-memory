import assert from "node:assert/strict";
import test from "node:test";
import { isSourceMessageId, sourceMessageIdForCapture } from "../lib/source-message-id.js";

const context = {agentId: "main", sessionKey: "agent:main:telegram:group:123"};
const source = {role: "user", __openclaw: {transport: {channel: "telegram", messageId: "91"}}};

test("an original must be identified by structured evidence from the appropriate chat", () => {
  const key = sourceMessageIdForCapture(source,context);
  assert.ok(isSourceMessageId(key));
  assert.equal(sourceMessageIdForCapture({...source,content:"different"},context),key);
  assert.equal(isSourceMessageId(key+"\n"),false);
  const weak = {role: "user", id:"91", messageId:"91", content:'{"__openclaw":{"transport":{"messageId":"91"}}}'};
  assert.equal(sourceMessageIdForCapture(weak,context),"");
  assert.equal(sourceMessageIdForCapture(source,{...context,sessionKey:"agent:main:main"}),"");
  assert.equal(sourceMessageIdForCapture(source,{...context,sessionKey:"agent:main:discord:group:123"}),"");
  assert.equal(sourceMessageIdForCapture({...source,provenance:{kind:"inter_session"}},context),"");
  assert.equal(sourceMessageIdForCapture({...source,__openclaw:{...source.__openclaw,requesterOrigin:{sessionKey:"other"}}},context),"");
  assert.equal(sourceMessageIdForCapture({...source,__openclaw:{...source.__openclaw,provenance:{kind:"inter_session"}}},context),"");
  const reply = {role: "assistant", __openclaw: {transport: {replyToId:"91"}}};
  assert.equal(sourceMessageIdForCapture(reply,context),"");
});

test("native transport conversations survive session rotation; transcript entry keys require a file scope", () => {
  const shared={...context,sessionKey:"agent:main:main"};
  const idForConversation = ref => sourceMessageIdForCapture({
    role:"user", __openclaw:{transport:{messageId:"42",conversationRef:ref}},
  },shared);
  const a=idForConversation("conv_"+"a".repeat(32)), b=idForConversation("conv_"+"b".repeat(32));
  assert.ok(isSourceMessageId(a));
  assert.ok(isSourceMessageId(b));
  assert.notEqual(a,b);
  assert.equal(idForConversation("unscoped"),"");
  const msg={role:"assistant",content:"same"};
  const archive={agentId:"main",transcriptSessionId:"s1",transcriptEntryId:"e1"};
  const transcript=sourceMessageIdForCapture(msg,archive);
  assert.ok(isSourceMessageId(transcript));
  assert.notEqual(sourceMessageIdForCapture(msg,{...archive,transcriptEntryId:"e2"}),transcript);
  assert.notEqual(sourceMessageIdForCapture(msg,{...archive,transcriptSessionId:"s2"}),transcript);
  assert.equal(sourceMessageIdForCapture(msg,{...archive,transcriptSessionId:undefined}),"");
  assert.equal(sourceMessageIdForCapture(source,{...archive,...context}),sourceMessageIdForCapture(source,context));
});
