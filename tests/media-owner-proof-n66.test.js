// N66-C-8: the reconcile run names the owner of an old direct chat exactly as the live intake would, or not at all.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import { createSessionOwnerProof } from "../adapter/openclaw/register-media-worker.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";

const live = (channel, accountId, userId) => resolveMemoryRequestContext({ agentId: "main", channel, accountId, userId }).userPrincipal;
const prove = (channel, cfg, key, extra = {}) => createSessionOwnerProof({ owners: () => null, hostConfig: () => ({ channels: { [channel]: cfg }, ...extra }) })(`agent:main:${channel}:${key}`);

describe("N66-C-8 a channel with one named account", () => {
  const names = ["TELEGRAM_BOT_TOKEN", "TWILIO_PHONE_NUMBER", "TWILIO_AUTH_TOKEN", "NOSTR_PRIVATE_KEY", "ZALOUSER_PROFILE", "ZCA_PROFILE"];
  const saved = names.map((name) => [name, process.env[name]]);
  for (const name of names) delete process.env[name];
  afterEach(() => { for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  const bot = { botToken: "x", allowFrom: ["7"] };

  it("uses that account", () => {
    assert.equal(prove("telegram", { accounts: { Bot: bot } }, "direct:7"), live("telegram", "bot", "7"));
    assert.equal(prove("telegram", { defaultAccount: "bot", dmPolicy: "allowlist", accounts: { bot } }, "direct:7",
      { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "bot" } }] }), live("telegram", "bot", "7"));
    assert.equal(prove("telegram", { accounts: { bot } }, "direct:8"), "");
  });

  it("but not if there may be a second one", () => {
    assert.equal(prove("telegram", { botToken: "y", accounts: { bot } }, "direct:7"), "");
    assert.equal(prove("telegram", { accounts: { bot, second: bot } }, "direct:7"), "");
    assert.equal(prove("telegram", { accounts: { bot } }, "direct:7", { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "second" } }] }), "");
    process.env.TELEGRAM_BOT_TOKEN = "z";
    assert.equal(prove("telegram", { accounts: { bot } }, "direct:7"), "");
  });

  it("nor on a channel whose own settings make one in another way", () => {
    const hex = "1".repeat(64);
    const cases = [
      ["twitch", "7", [{ username: "me" }, { channel: "room" }], []],
      ["x", "7", [{ userId: "1" }, { clientId: "c" }], []],
      ["sms", "+491", [{ fromNumber: "+1" }, { messagingServiceSid: "m" }], ["TWILIO_PHONE_NUMBER", "TWILIO_AUTH_TOKEN"]],
      ["imessage", "+491", [{ cliPath: "imsg" }, { dbPath: "chat.db" }], []],
      ["zalouser", "7", [{ profile: "p" }], ["ZALOUSER_PROFILE", "ZCA_PROFILE"]],
      ["nostr", hex, [{ privateKey: "k" }], ["NOSTR_PRIVATE_KEY"]],
    ];
    for (const [channel, id, settings, variables] of cases) {
      // Nostr reads the list on the channel only, Twitch at the account only.
      const cfg = { allowFrom: [id], accounts: { bot: { allowFrom: [id] } } };
      assert.equal(prove(channel, cfg, `direct:${id}`), live(channel, "bot", id), channel);
      for (const extra of settings) assert.equal(prove(channel, { ...cfg, ...extra }, `direct:${id}`), "", `${channel} ${Object.keys(extra)}`);
      for (const name of variables) {
        process.env[name] = "z";
        assert.equal(prove(channel, cfg, `direct:${id}`), "", `${channel} ${name}`);
        delete process.env[name];
      }
    }
  });
});

describe("N66-C the user id behind a peer that the session key lowercased", () => {
  const hex = "0123456789abcdef0123456789abcdef";
  it("as the host sends it", () => {
    assert.equal(prove("slack", { allowFrom: ["U1AB"] }, "default:direct:u1ab"), live("slack", "default", "U1AB"));
    assert.equal(prove("slack", { allowFrom: ["U1AB"] }, "default:direct:team:t1:user:u1ab"), live("slack", "default", "U1AB"));
    assert.equal(prove("line", { allowFrom: [`U${hex}`] }, `default:direct:u${hex}`), live("line", "default", `U${hex}`));
    assert.equal(prove("signal", { allowFrom: ["+4915112345"] }, "default:direct:+4915112345"), live("signal", "default", "+4915112345"));
    assert.equal(prove("feishu", { allowFrom: ["ou_1a"] }, "default:direct:ou_1a"), live("feishu", "default", "ou_1a"));
  });
  it("not at all if the spelling is open", () => {
    assert.equal(prove("matrix", { dm: { allowFrom: ["@Alice:x.org"] } }, "default:direct:@alice:x.org"), "");
    assert.equal(prove("msteams", { allowFrom: ["29:1Abc"] }, "default:direct:29:1abc"), "");
    assert.equal(prove("googlechat", { allowFrom: ["users/1"] }, "default:direct:spaces/abc"), "");
  });
});
