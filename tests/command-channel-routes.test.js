// N57-D-10: two-step chat commands in Slack and Mattermost, whose From and To have forms of their own.
// The forms are what OpenClaw 2026.12.18 builds in extensions/<channel>/src (inbound context).
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import * as routing from "openclaw/plugin-sdk/routing";

import { resolveHostCommandRouteFacts } from "../lib/memory-request-context.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DIM = 384;
const chat = (kind, senderId, peer, from, to, extra) => ({ kind, senderId, peer, from, to, ...extra });

// Per channel: a DM, the DM of somebody else, a group, another group.
const CHANNELS = {
  slack: {
    dm: chat("direct", "U1ABC", "U1ABC", "slack:U1ABC", "user:U1ABC"),
    otherDm: chat("direct", "U2ABC", "U2ABC", "slack:U2ABC", "user:U2ABC"),
    group: chat("channel", "U1ABC", "C1ABC", "slack:channel:C1ABC", "channel:C1ABC"),
    otherGroup: chat("channel", "U1ABC", "C2ABC", "slack:channel:C2ABC", "channel:C2ABC"),
  },
  mattermost: {
    dm: chat("direct", "usr1", "usr1", "mattermost:usr1", "user:usr1"),
    otherDm: chat("direct", "usr2", "usr2", "mattermost:usr2", "user:usr2"),
    group: chat("group", "usr1", "grp1", "mattermost:group:grp1", "channel:grp1"),
    otherGroup: chat("group", "usr1", "grp2", "mattermost:group:grp2", "channel:grp2"),
  },
};
// Channels on which PLUR1BUS offers no chat commands, with the From and To of a DM and of a group.
const OTHER_CHANNELS = {
  buzz: [["buzz:0f8fad5b-d9cb-469f-a165-70867728950e", "buzz:0f8fad5b-d9cb-469f-a165-70867728950e"]],
  clickclack: [["dm:usr_1", "dm:usr_1"], ["channel:chn_1", "channel:chn_1"]],
  feishu: [["feishu:ou_A1", "user:ou_A1"], ["feishu:ou_A1", "chat:oc_G1"]],
  matrix: [["matrix:@anna:example.org", "room:!dm1:example.org"], ["matrix:channel:!r:example.org", "room:!r:example.org"]],
  msteams: [["msteams:29:1AbC", "user:29:1AbC"], ["msteams:group:19:a@thread.tacv2", "conversation:19:a@thread.tacv2"]],
  "qa-channel": [["dm:anna", "dm:anna"], ["group:one", "group:one"]],
  signal: [["signal:+491", "+491"], ["group:x", "group:x"]],
  tlon: [["tlon:~zod", "tlon:~bus"], ["tlon:group:chat/~zod/one", "tlon:~bus"]],
};
const COLLEAGUE = "colleague";

function sessionKey(channel, agentId, { kind, peer }) {
  return routing.buildAgentSessionKey({ agentId, channel, accountId: "default", peer: { kind, id: peer }, dmScope: "per-channel-peer" });
}

function commandCtx(channel, agentId, place, args, overrides = {}) {
  const { senderId, from, to, messageThreadId, threadParentId } = place;
  return {
    args, agentId, senderId, channel, accountId: "default", from, to, messageThreadId, threadParentId,
    sessionKey: sessionKey(channel, agentId, place), config: {}, getCurrentConversationBinding: () => null, ...overrides,
  };
}

const facts = (channel, place, overrides) => resolveHostCommandRouteFacts(commandCtx(channel, "a", place, "", overrides), routing);

describe("N57-D-10: /forget with confirmation", () => {
  const stops = [];
  let restore = () => {};
  let open, listed, Provider, original;

  before(async () => {
    const home = makeTempDir("plur1bus-d10-home-");
    const previous = process.env.OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = home;
    const [{ default: plugin }, provider] = await Promise.all([
      import("../index.js"), import("../lib/providers/embedding-local-transformers.js"),
    ]);
    Provider = provider.LocalTransformersEmbeddingProvider;
    original = { embedQuery: Provider.prototype.embedQuery, embedPassage: Provider.prototype.embedPassage };
    Provider.prototype.embedQuery = Provider.prototype.embedPassage = async () => Array(DIM).fill(0.125);
    restore = () => {
      Object.assign(Provider.prototype, original);
      if (previous === undefined) delete process.env.OPENCLAW_HOME;
      else process.env.OPENCLAW_HOME = previous;
    };
    const start = (security) => {
      const root = makeTempDir("plur1bus-d10-");
      const workspaceDir = join(root, "workspace");
      mkdirSync(workspaceDir);
      mkdirSync(join(root, "db"));
      const commands = [];
      let toolFactory;
      const noop = () => {};
      plugin.register({
        pluginConfig: {
          baseDbPath: join(root, "db"),
          embedding: { provider: "local-transformers", local: { dimensions: DIM } },
          merging: { enabled: false }, emotion: { t3: { enabled: false } }, obsidianBridge: { enabled: false },
          autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false },
          ...(security ? { security } : {}),
        },
        logger: { info: noop, warn: noop, error: noop, debug: noop },
        runtime: { agent: { resolveAgentWorkspaceDir: async () => workspaceDir } },
        resolvePath: value => value,
        registerCommand: command => commands.push(command),
        registerTool: factory => { toolFactory = factory; },
        registerService: noop,
        on: (event, handler) => { if (event === "gateway_stop") stops.push(handler); },
      }, { importRouting: async () => routing });
      const run = async (ctx) => {
        // The host offers a command only on the channels it is registered for.
        const command = commands.find(entry => entry.name === "forget" && entry.channels.includes(ctx.channel));
        assert.ok(command, `/forget is not registered on ${ctx.channel}`);
        return (await command.handler(ctx)).text;
      };
      const store = async (agentId, text, sessionKey) => {
        const tool = toolFactory({ agentId, workspaceDir, workspaceKey: "workspace-a", userId: "owner", sessionKey }).find(entry => entry.name === "memory_store");
        const result = await tool.execute(`seed-${agentId}`, { text, category: "fact" });
        assert.equal(result.details?.action, "stored", JSON.stringify(result));
        return result.details.id;
      };
      return { run, store, commands };
    };
    const people = Object.values(CHANNELS).flatMap(places => Object.values(places).map(place => place.senderId));
    open = start(null);
    listed = start({ allowedUserIds: [...new Set([...people, COLLEAGUE])] });
  });

  after(async () => {
    for (const stop of stops) await stop();
    restore();
  });

  async function confirmOnlyHere({ run, store }, channel, agentId, place, otherPlace) {
    const text = `Forget target of ${agentId}`;
    const ctx = commandCtx(channel, agentId, place, text);
    const id = await store(agentId, text, ctx.sessionKey);
    const asked = await run(ctx);
    const token = /\/forget confirm ([0-9a-f-]+)/i.exec(asked)?.[1];
    assert.ok(token, asked);
    const confirm = (where, overrides) => run(commandCtx(channel, agentId, where, `confirm ${token}`, overrides));
    assert.match(await confirm(place, { senderId: COLLEAGUE }), /security\.wrong_user/, "another user");
    const elsewhere = await confirm({ ...otherPlace, senderId: place.senderId });
    assert.match(elsewhere, /security\.(?:wrong_chat|binding_mismatch)/, "another chat");
    const done = await confirm(place);
    assert.match(done, new RegExp(id));
    assert.match(done, /deleted|archiviert/i);
  }

  for (const [channel, places] of Object.entries(CHANNELS)) {
    it(`${channel}: in a DM, bound to user, chat and nonce`, () =>
      confirmOnlyHere(open, channel, `dm-${channel}`, places.dm, places.otherDm));
    it(`${channel}: in a group only with an allowed list`, async () => {
      const agentId = `group-${channel}`;
      for (const key of [undefined, `agent:${agentId}:main`]) {
        const ctx = commandCtx(channel, agentId, places.group, "anything", key ? { sessionKey: key } : {});
        const denied = await open.run(ctx);
        assert.match(denied, /whitelist not configured/i);
        assert.doesNotMatch(denied, /confirm/i);
      }
      await confirmOnlyHere(listed, channel, agentId, places.group, places.otherGroup);
    });
  }

  it("offers commands on no other channel", () => {
    for (const { name, channels } of open.commands) {
      assert.deepEqual((channels ?? []).filter(channel => channel !== "cron"), ["telegram", "discord", "slack", "mattermost"], name);
    }
  });
});

describe("N57-D-10: route forms", () => {
  it("reads threads, Enterprise workspaces and slash commands", () => {
    const seen = (place, overrides) => {
      const { chatKind, parentPeerId, threadId } = facts("slack", place, overrides);
      return [chatKind, parentPeerId, threadId];
    };
    const { group } = CHANNELS.slack;
    const thread = { sessionKey: `${sessionKey("slack", "a", group)}:thread:17.1`, messageThreadId: "17.1" };
    assert.deepEqual(seen(group, thread), ["group", "C1ABC", "17.1"]);
    assert.deepEqual(seen({ ...group, to: "slash:U1ABC" }), ["group", "C1ABC", ""]);
    const room = "team:T1:channel:C1", member = "team:T1:user:U1";
    for (const [from, to] of [["slack:channel:C1", room], [`slack:channel:${room}`, room], [`slack:channel:${room}`, "slash:U1"]]) {
      assert.deepEqual(seen(chat("channel", "U1", room, from, to)), ["group", room, ""]);
    }
    for (const [from, to] of [["slack:U1", member], [`slack:${member}`, member], [`slack:${member}`, "slash:U1"]]) {
      assert.deepEqual(seen(chat("direct", "U1", member, from, to)), ["private", member, ""]);
    }
  });

  it("refuses unknown and conflicting forms", () => {
    const refused = [
      ["slack", "slack:U1", "channel:C1"], ["slack", "slack:U1", "user:U2"], ["slack", "slack:U1", "team:T1:channel:U1"],
      ["slack", "slack:channel:C1", "user:C1"], ["slack", "slack:channel:C1", "team:T1:channel:C2"],
      ["slack", "slack:channel:team:T1:channel:C1", "team:T2:channel:C1"], ["slack", "slack:channel:team:T1:channel:C1", "channel:C1"],
      ["slack", "slack:channel:team:T1:user:U1", "slash:U1"], ["slack", "slack:channel:C1", "channel:team:T1:channel:C1"],
      ["slack", "slack:U1\u0000", "user:U1\u0000"], ["slack", "mattermost:usr1", "user:usr1"],
      ["mattermost", "mattermost:usr1", "channel:usr1"], ["mattermost", "mattermost:team:T1:user:usr1", "team:T1:user:usr1"],
      ...Object.entries(OTHER_CHANNELS).flatMap(([channel, forms]) => forms.map(form => [channel, ...form])),
    ];
    for (const [channel, from, to] of refused) {
      assert.throws(() => facts(channel, chat("direct", "x", "x", from, to), { sessionKey: "agent:a:main" }), `${channel} ${from} ${to}`);
    }
  });

  it("refuses the session of another chat, thread or kind", () => {
    for (const [channel, { dm, otherDm, group, otherGroup }] of Object.entries(CHANNELS)) {
      for (const [place, foreign] of [[dm, otherDm], [dm, group], [group, otherGroup], [group, dm]]) {
        assert.throws(() => facts(channel, place, { sessionKey: sessionKey(channel, "a", foreign) }), /conflicting/, `${channel} ${foreign.peer}`);
      }
      assert.throws(() => facts(channel, group, { sessionKey: `${sessionKey(channel, "a", group)}:thread:1`, messageThreadId: "2" }), /conflicting/);
      assert.throws(() => facts(channel, group, { threadParentId: "elsewhere" }), /conflicting/);
    }
  });
});
