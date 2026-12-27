// N66-C-1, C-3, C-4, C-5: one table says where a channel keeps its allowlist, what a person id is and whom the peer names.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildContextPolicy, createCommandOriginGate, isOwnerDirectChat, ownerPeerIdsFor, ownersNamePeer, resolveContextWeightingConfig, verifyOwnerDirectChat } from "../lib/recall-context.js";
import { groupSpeakerTrust, ownerIdSet } from "../lib/group-safety.js";

const contextWeightingCfg = resolveContextWeightingConfig({});
const secret = { id: "1", text: "Diagnose", sensitivity: "confidential", sensitivitySource: "llm", sessionKey: "agent:main:telegram:group:-100", origin: "group" };

/** Every owner check for one sender in one session. `userId: ""` is a proof without the id behind it. */
function ask({ channel, peer, userId = peer, cfg = {}, owners = null, identityLinks, sessionKey = `agent:main:${channel}:direct:${peer}`, accountId = "default", backgroundTurn = false, proved = true }) {
  const hostConfig = { session: { identityLinks }, channels: { [channel]: cfg } };
  const memoryCtx = { agentId: "main", channel, accountId, userId, userPrincipal: proved ? "proved" : "", sessionKey, chatKind: "private" };
  const args = { memoryCtx, sessionKey, agentId: "main", owners: owners && { main: owners }, hostConfig, contextWeightingCfg, sensitivityStore: null };
  const gate = createCommandOriginGate(args);
  return {
    recall: buildContextPolicy({ ...args, backgroundTurn })?.request.ownerDirect,
    verified: verifyOwnerDirectChat({ ...args, backgroundTurn }) === true,
    shown: gate ? gate.admits(secret) : true,
    known: ownerPeerIdsFor({ ...args, accountId }).length > 0,
  };
}
const OWNER = { recall: true, verified: true, shown: true, known: true };
const OTHER = { recall: false, verified: false, shown: false, known: true };
const UNKNOWN = { recall: false, verified: false, shown: true, known: false };

describe("N66-C-1 the allowlist for direct chats is read where the channel keeps it", () => {
  const cases = [
    ["matrix", "@o:x.org", "@p:x.org", { dm: { allowFrom: ["@O:x.org"] } }],
    ["matrix account", "@o:x.org", "@p:x.org", { dm: { allowFrom: ["@p:x.org"] }, accounts: { one: { dm: { allowFrom: ["@o:x.org"] } } } }, "one"],
    ["matrix default account", "@o:x.org", "@p:x.org", { dm: { allowFrom: ["@o:x.org"] }, accounts: { default: { dm: { policy: "allowlist" } } } }],
    ["matrix account without its own list", "@o:x.org", "@p:x.org", { dm: { allowFrom: ["@o:x.org"] }, accounts: { one: { dm: { policy: "allowlist" } } } }, "one"],
    ["telegram account without its own list", "555", "777", { allowFrom: ["555"], accounts: { one: { botToken: "x" } } }, "one"],
    ["tlon owner", "~sampel", "~zod", { ownerShip: "sampel", dmAllowlist: ["~zod"] }],
    ["tlon allowlist", "~sampel", "~zod", { dmAllowlist: ["tlon:~sampel"] }],
    ["tlon account", "~sampel", "~zod", { ownerShip: "~sampel", accounts: { one: { dmAllowlist: ["~zod"] } } }, "one"],
    ["synology-chat", "9", "8", { allowedUserIds: ["9"] }],
    ["synology-chat text", "9", "8", { allowedUserIds: "9, " }],
    ["telegram", "555", "777", { allowFrom: ["tg:555"] }],
  ];
  for (const [name, owner, other, cfg, accountId] of cases) it(name, () => {
    const channel = name.split(" ")[0];
    assert.deepEqual(ask({ channel, peer: owner, cfg, accountId }), OWNER);
    assert.deepEqual(ask({ channel, peer: other, cfg, accountId }), OTHER);
  });
  it("a list the host ignores names nobody", () => {
    assert.deepEqual(ask({ channel: "telegram", peer: "555", accountId: "one", cfg: { allowFrom: ["555"], accounts: { one: { allowFrom: [] } } } }), UNKNOWN);
    assert.deepEqual(ask({ channel: "matrix", peer: "@o:x.org", cfg: { allowFrom: ["@o:x.org"] } }), UNKNOWN);
    assert.deepEqual(ask({ channel: "synology-chat", peer: "9", cfg: { allowFrom: ["9"] } }), UNKNOWN);
  });
});

describe("N66-C-N1 an account inherits in the order of its channel", () => {
  const list = (id) => ({ allowFrom: [id] });
  // Owner, someone else, the configuration and the account. The expected values come from the host (2026.12.18).
  const cases = [
    ["whatsapp: accounts.default before the channel", "+42", "+41", { ...list("+41"), accounts: { default: list("+42"), work: {} } }],
    ["whatsapp: only accounts.default, which is off", "+42", "+43", { accounts: { Default: { ...list("+42"), enabled: false }, work: {} } }],
    ["whatsapp: its own list first", "+43", "+42", { ...list("+41"), accounts: { default: list("+42"), work: list("+43") } }],
    ["googlechat: the channel before accounts.default", "users/1", "users/2", { ...list("users/1"), accounts: { default: list("users/2"), work: {} } }],
    ["googlechat: only accounts.default", "users/2", "users/1", { accounts: { default: list("users/2"), work: {} } }],
    ["tlon: the default account stands on the channel", "~sb", "~sc", { ownerShip: "~sb", accounts: { default: { ownerShip: "~sc", enabled: false } } }, "default"],
    ["nostr: accounts do not count", "1".repeat(64), "2".repeat(64), { ...list("1".repeat(64)), accounts: { default: list("2".repeat(64)) } }, "default"],
    ["nostr: defaultAccount without an entry", "1".repeat(64), "2".repeat(64), { ...list("1".repeat(64)), defaultAccount: "work" }],
    ["telegram: an account only a binding names", "555", "777", list("555")],
    ["matrix: an account from the environment", "@o:x.org", "@p:x.org", { dm: list("@o:x.org"), accounts: { one: { dm: list("@p:x.org") } } }],
    ["telegram: * under a narrower channel", "555", "777", { ...list("555"), accounts: { work: list("*") } }],
    ["telegram: * and a person under a narrower channel", "777", "555", { ...list("555"), accounts: { work: { allowFrom: ["*", 777] } } }],
  ];
  for (const [name, owner, other, cfg, accountId = "work"] of cases) it(name, () => {
    const channel = name.split(":")[0];
    assert.deepEqual(ask({ channel, peer: owner, cfg, accountId }), OWNER);
    assert.deepEqual(ask({ channel, peer: other, cfg, accountId }), OTHER);
  });
  it("a list that stays open names nobody", () => {
    for (const cfg of [
      { allowFrom: ["*"], accounts: { work: { allowFrom: ["*"] } } },
      { allowFrom: ["*"], accounts: { work: { allowFrom: ["*", "555"] } } },
      { allowFrom: ["*", "555"], accounts: { work: {} } },
      { accounts: { default: list("555"), work: {} } },
    ]) assert.deepEqual(ask({ channel: "telegram", peer: "555", cfg, accountId: "work" }), UNKNOWN);
    // Only Telegram narrows an open account.
    assert.deepEqual(ask({ channel: "signal", peer: "+41", cfg: { ...list("+41"), accounts: { work: list("*") } }, accountId: "work" }), UNKNOWN);
    assert.deepEqual(ask({ channel: "whatsapp", peer: "+41", cfg: { ...list("+41"), accounts: { default: { allowFrom: [] }, work: {} } }, accountId: "work" }), UNKNOWN);
  });
  it("Twitch accounts inherit nothing, so a group gets no owner from the channel", () => {
    const ids = (cfg, accountId) => ownerPeerIdsFor({ sessionKey: "agent:main:twitch:group:room", accountId, agentId: "main", hostConfig: { channels: { twitch: cfg } } });
    const cfg = { username: "bot", ...list("100"), accounts: { default: list("200"), work: { username: "b" }, own: { username: "c", ...list("300") } } };
    assert.deepEqual(ids(cfg, "work"), []);
    assert.deepEqual(ids(cfg, "own"), ["300"]);
    assert.deepEqual(ids(cfg, "default"), ["100"]);
    assert.deepEqual(ids({ ...cfg, allowFrom: undefined }, "default"), []);
    assert.deepEqual(ids({ ...cfg, username: undefined }, "default"), ["200"]);
    const speaker = { origin: "group", sourceMessageRole: "user", speakerId: "100" };
    assert.equal(groupSpeakerTrust(speaker, ownerIdSet(ids(cfg, "work"))), "group-member");
  });
  it("the environment stands in for a list the configuration leaves out", () => {
    const names = ["SMS_ALLOWED_USERS", "SYNOLOGY_ALLOWED_USER_IDS"];
    const before = names.map((name) => process.env[name]);
    try {
      process.env.SMS_ALLOWED_USERS = "+4911";
      process.env.SYNOLOGY_ALLOWED_USER_IDS = "9, ";
      const sms = { channel: "sms", peer: "+4911" }, synology = { channel: "synology-chat", peer: "9" };
      assert.deepEqual(ask(sms), OWNER);
      assert.deepEqual(ask({ ...sms, peer: "+4922" }), OTHER);
      assert.deepEqual(ask({ ...synology, cfg: { token: "x" } }), OWNER);
      assert.deepEqual(ask({ ...synology, peer: "8", cfg: { token: "x" } }), OTHER);
      // Synology Chat reads it for every account, SMS only for the default one.
      assert.deepEqual(ask({ ...synology, cfg: { accounts: { work: {} } }, accountId: "work" }), OWNER);
      assert.deepEqual(ask({ ...sms, cfg: { accounts: { work: {} } }, accountId: "work" }), UNKNOWN);
      assert.deepEqual(ask({ ...sms, cfg: { allowFrom: [] } }), UNKNOWN);
      assert.deepEqual(ask({ ...synology, cfg: { allowedUserIds: ["8"] } }), OTHER);
      process.env.SMS_ALLOWED_USERS = "+4911,+4922";
      assert.deepEqual(ask(sms), UNKNOWN);
      // The environment can set up SMS without an entry under `channels`.
      process.env.SMS_ALLOWED_USERS = "+4911";
      assert.deepEqual(ownerPeerIdsFor({ sessionKey: "agent:main:sms:direct:+4911", accountId: "default", agentId: "main", hostConfig: {} }), ["+4911"]);
    } finally {
      names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
    }
  });
});

describe("N66-C-3 the proved sender decides, not the name in the session key", () => {
  const identityLinks = { Alice: ["telegram:555", "telegram:777", "discord:9"] };
  const alias = { channel: "telegram", peer: "alice", identityLinks, cfg: { allowFrom: ["555"] } };
  it("identityLinks", () => {
    assert.deepEqual(ask({ ...alias, userId: "555" }), OWNER);
    assert.deepEqual(ask({ ...alias, userId: "555", cfg: {}, owners: ["telegram:555"] }), OWNER);
    assert.deepEqual(ask({ ...alias, userId: "777" }), OTHER);
  });
  it("the alias itself is never the owner", () => {
    assert.deepEqual(ask({ ...alias, userId: "777", cfg: {}, owners: ["telegram:alice"] }), OTHER);
    assert.deepEqual(ask({ ...alias, userId: "777", peer: "555", identityLinks: { 555: ["telegram:777"] } }), OTHER);
    for (const linked of [["telegram:777"], ["555", "777"]]) {
      const turn = ask({ ...alias, peer: "555", userId: "", proved: false, backgroundTurn: true, identityLinks: { 555: linked } });
      assert.deepEqual([turn.recall, turn.verified], [false, false]);
    }
  });
  it("a sender who does not belong to the session is not its owner", () => {
    for (const links of [undefined, { alice: ["telegram:777"] }, { bob: ["telegram:555"] }]) {
      const { recall, verified } = ask({ ...alias, userId: "555", identityLinks: links });
      assert.deepEqual([recall, verified], [false, false]);
    }
    assert.equal(ask({ ...alias, peer: "777", userId: "555", identityLinks: undefined }).recall, false);
  });
  it("a sender id from another channel does not count", () => {
    const sessionKey = "agent:main:telegram:direct:555";
    const memoryCtx = { agentId: "main", channel: "discord", accountId: "default", userId: "555", userPrincipal: "proved", sessionKey };
    const args = { memoryCtx, sessionKey, agentId: "main", owners: { main: ["555"] }, hostConfig: null };
    assert.equal(buildContextPolicy({ ...args, contextWeightingCfg }).request.ownerDirect, false);
    assert.equal(verifyOwnerDirectChat(args), null);
  });
  it("Google Chat names the room", () => {
    const room = { channel: "googlechat", peer: "spaces/abc", cfg: { allowFrom: ["google-chat:users/1"] } };
    assert.deepEqual(ask({ ...room, userId: "users/1" }), OWNER);
    assert.deepEqual(ask({ ...room, userId: "users/1", cfg: { allowFrom: ["1"] } }), OWNER);
    assert.deepEqual(ask({ ...room, userId: "users/2" }), OTHER);
    assert.deepEqual(ask({ ...room, userId: "users/1", cfg: { allowFrom: ["o@example.org"] } }), OTHER);
    assert.deepEqual(ask({ ...room, userId: "users/1", cfg: { allowFrom: ["spaces/abc"] } }), UNKNOWN);
  });
  it("a turn without an inbound message gets no further than the peer", () => {
    const quiet = { userId: "", proved: false, backgroundTurn: true };
    const seen = (args) => { const { recall, verified } = ask({ ...args, ...quiet }); return [recall, verified]; };
    assert.deepEqual(seen({ channel: "telegram", peer: "555", cfg: { allowFrom: ["555"] } }), [true, true]);
    assert.deepEqual(seen(alias), [false, false]);
    assert.deepEqual(seen({ channel: "googlechat", peer: "spaces/abc", cfg: { allowFrom: ["users/1"] } }), [false, false]);
    assert.deepEqual(seen({ channel: "irc", peer: "alice", cfg: { allowFrom: ["alice!a@host"] } }), [false, false]);
    // A sender id without a proof is no sender.
    assert.equal(ask({ ...alias, userId: "555", proved: false }).recall, false);
  });
});

describe("N66-C-4 an IRC nick is no identity", () => {
  const irc = (entry, userId, extra = {}) => ask({ channel: "irc", peer: userId.split("!")[0].toLowerCase(), userId, cfg: { allowFrom: [entry] }, ...extra });
  it("the mask or nick@host does", () => {
    for (const entry of ["alice!a@host.example", "irc:user:Alice!a@host.example", "alice@host.example"]) assert.deepEqual(irc(entry, "Alice!a@host.example"), OWNER, entry);
    assert.deepEqual(irc("alice!a@2001:db8::1", "alice!a@2001:db8::1"), OWNER);
  });
  it("the nick does not", () => {
    for (const entry of ["alice", "irc:alice", "alice!a"]) for (const sender of ["alice!a@host.example", "alice"]) assert.deepEqual(irc(entry, sender), OTHER, `${entry} ${sender}`);
    assert.deepEqual(irc("alice!a@host.example", "alice!a@elsewhere.example"), OTHER);
    assert.deepEqual(irc("alice!a@host.example", "alice"), OTHER);
  });
  it("in the main session too", () => {
    const sessionKey = "agent:main:main";
    assert.equal(irc("alice!a@2001:db8::1", "alice!a@2001:db8::1", { sessionKey }).shown, true);
    assert.equal(irc("alice!a@2001:db8::1", "bob!a@2001:db8::1", { sessionKey }).shown, false);
  });
  it("in a group the nick marks nobody as the owner", () => {
    const ids = (allowFrom) => ownerIdSet(ownerPeerIdsFor({ sessionKey: "agent:main:irc:group:#room", accountId: "default", agentId: "main", hostConfig: { channels: { irc: { allowFrom } } } }));
    assert.equal(groupSpeakerTrust({ origin: "group", sourceMessageRole: "user", speakerId: "alice" }, ids(["alice"])), "participant");
    assert.equal(groupSpeakerTrust({ origin: "group", sourceMessageRole: "user", speakerId: "Alice!a@host.example" }, ids(["alice!a@host.example"])), "owner");
  });
});

describe("N66-C-5 a name holds back, a group names nobody", () => {
  for (const [channel, peer, entry] of [["telegram", "555", "@alice"], ["discord", "555", "alice"], ["matrix", "@a:x.org", "alice"], ["nostr", "a".repeat(64), "npub1abc"], ["whatsapp", "+491", "alice"]]) {
    it(`${channel} ${entry}`, () => assert.deepEqual(ask({ channel, peer, owners: [entry] }), OTHER));
  }
  for (const [channel, peer, entry] of [["whatsapp", "+491", "120363@g.us"], ["feishu", "ou_1", "oc_1"], ["line", "u1", `C${"0".repeat(32)}`], ["irc", "alice", "#room"], ["irc", "alice", "telegram:555"], ["irc", "alice", "*"], ["irc", "alice", "accessGroup:operators"]]) {
    it(`${channel} ${entry}`, () => assert.deepEqual(ask({ channel, peer, owners: [entry] }), UNKNOWN));
  }
  it("a Nextcloud owner is marked in a group", () => {
    const ids = ownerPeerIdsFor({ sessionKey: "agent:main:nextcloud-talk:group:r1", accountId: "default", agentId: "main", owners: { main: ["nc:a"] } });
    assert.equal(groupSpeakerTrust({ origin: "group", sourceMessageRole: "user", speakerId: "users/a" }, ownerIdSet(ids)), "owner");
  });
});

it("N66-C review cards still need an id that names the sender", () => {
  assert.equal(ownersNamePeer(["alice"], "irc", "alice"), false);
  assert.equal(ownersNamePeer(["@alice"], "telegram", "@alice"), false);
  assert.equal(ownersNamePeer(["team:t1:user:u1"], "slack", "u1"), false);
  assert.equal(ownersNamePeer(["tg:555"], "telegram", "555"), true);
});

it("N66-C a proof without the id behind it still goes by the peer", () => {
  const args = { sessionKey: "agent:main:telegram:direct:555", agentId: "main", owners: { main: ["555"] }, userPrincipal: "proved" };
  assert.equal(isOwnerDirectChat(args), true);
  assert.equal(isOwnerDirectChat({ ...args, userPrincipal: "" }), false);
});
