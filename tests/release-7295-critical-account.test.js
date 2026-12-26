import assert from "node:assert/strict";
import { it } from "node:test";
import { REQUIRED_FEATURE_CRONS, criticalTelegramAccount, planFeatureCrons } from "../lib/setup/feature-cron-plan.js";
import { createFeatureCronGatewayHandler } from "../lib/setup/feature-cron-plugin-runtime.js";

// It would give every case a bot of its own.
delete process.env.TELEGRAM_BOT_TOKEN;

const spec = REQUIRED_FEATURE_CRONS.find((item) => item.feature === "classify-recent");
const oneBot = { botToken: "a" };
const evasBot = { botToken: "b" };
const bind = (agentId, match = {}, rest = {}) => ({ agentId, match: { channel: "telegram", ...match }, ...rest });
const direct = (id) => ({ peer: { kind: "direct", id } });
const group = (id) => ({ peer: { kind: "group", id } });
const hostConfig = ({ telegram = oneBot, bindings = [], agents = [{ id: "main", default: true }, { id: "eva" }] } = {}) =>
  ({ agents: { list: agents }, channels: { telegram }, bindings });

// Runs the job as 7.29.3 stored it: announced to a chat, without an account.
async function push(config, to, agentId = "main") {
  const job = { id: "job", name: spec.name + " " + agentId, agentId, enabled: true, payload: { message: spec.command },
    delivery: { mode: "announce", channel: "telegram", to } };
  const sent = [];
  const handler = createFeatureCronGatewayHandler({
    config,
    sendReview: async (message) => { sent.push(message); },
    runFeatureCommand: async ({ deliverPrivate }) => ({ text: (await deliverPrivate("card")).sent ? "NO_REPLY" : "card" }),
  });
  let ok;
  await handler({ params: { agentId, feature: spec.feature }, context: { cron: { list: async () => [job] } }, client: {},
    respond: (value) => { ok = value; } });
  const plan = planFeatureCrons([job], [spec], { agents: [{ id: agentId, isDefault: true }], channelConfig: config });
  assert.equal(plan.skip[0].missingAccount === true, !ok, "the setup reports exactly the jobs that fail");
  assert.equal(plan.create.length, 0);
  return ok ? sent.map((message) => message.accountId + ">" + message.to).join() : sent.length ? "sent and failed" : null;
}

it("R-06-0 a job without an account still arrives through the agent's own bot", async () => {
  const cases = {
    "one bot, no binding": [{}, "42", "default"],
    "binding without an account": [{ bindings: [bind("main")] }, "42", "default"],
    "the same for an agent that is not the default": [{ bindings: [bind("main")], agents: [{ id: "main" }, { id: "eva", default: true }] }, "42", "default"],
    "binding to every account": [{ bindings: [bind("main", { accountId: "*" })] }, "42", "default"],
    "the only bot has a name": [{ telegram: { accounts: { desk: oneBot } }, bindings: [bind("main")] }, "42", "desk"],
    "defaultAccount": [{ telegram: { defaultAccount: "desk", accounts: { desk: oneBot, spare: evasBot } } }, "42", "desk"],
    "eva has her own bot": [{ telegram: { ...oneBot, accounts: { eva: evasBot } }, bindings: [bind("eva", { accountId: "eva" })] }, "42", "default"],
    "main's binding is the closer one": [{ bindings: [bind("eva", { accountId: "*" }), bind("main")] }, "42", "default"],
    "two bound chats": [{ telegram: { ...oneBot, defaultTo: "9" }, bindings: [bind("eva"), bind("main", direct("42")), bind("main", group("-100"))] }, "42", "default"],
    "two bound bots": [{ telegram: { ...oneBot, accounts: { desk: evasBot } }, bindings: [bind("main", { accountId: "desk" }), bind("main", { accountId: "default" })] }, "42", "desk"],
    "a group": [{ bindings: [bind("main"), bind("eva", direct("42"))] }, "-100", "default"],
  };
  for (const [name, [options, to, account]] of Object.entries(cases)) {
    assert.equal(await push(hostConfig(options), to), account + ">" + to, name);
  }
});

it("R-06-0 never through another agent's bot, and not when the bot or the recipient is in doubt", async () => {
  const cases = {
    "eva has the default bot": { bindings: [bind("eva")] },
    "eva has every bot": { bindings: [bind("eva", { accountId: "*" })] },
    "eva has this chat": { bindings: [bind("main"), bind("eva", direct("42"))] },
    "eva has every direct chat": { bindings: [bind("main"), bind("eva", direct("*"))] },
    "both have the bot": { bindings: [bind("main"), bind("eva")] },
    "an ACP session has this chat": { bindings: [bind("main"), bind("main", direct("42"), { type: "acp" })] },
    "a peer that cannot be read": { bindings: [bind("main"), bind("eva", { peer: "42" })] },
    "main's binding is none for Telegram": { bindings: [bind("main", { guildId: "1" })], agents: [{ id: "main" }, { id: "eva", default: true }] },
    "main has only another chat": { bindings: [bind("main", direct("77"))], agents: [{ id: "main" }, { id: "eva", default: true }] },
    "unbound and not the default agent": { agents: [{ id: "main" }, { id: "eva", default: true }] },
    "main's binding misses the only bot, eva gets its messages": { telegram: { accounts: { desk: oneBot } }, bindings: [bind("main")],
      agents: [{ id: "main" }, { id: "eva", default: true }] },
    "the only bot is eva's": { telegram: { accounts: { eva: evasBot } }, bindings: [bind("eva", { accountId: "eva" })] },
    "two bots and no default": { telegram: { accounts: { desk: oneBot, spare: evasBot } } },
    "another recipient is configured": { telegram: { ...oneBot, defaultTo: "9" }, bindings: [bind("main")] },
    "the chat is the recipient of eva's bot": { telegram: { ...oneBot, accounts: { eva: { ...evasBot, defaultTo: "42" } } },
      bindings: [bind("eva", { accountId: "eva" })] },
    "the bot is off": { telegram: { ...oneBot, accounts: { default: { enabled: false } } }, bindings: [bind("main")] },
    "Telegram is off": { telegram: { ...oneBot, enabled: false }, bindings: [bind("main")] },
    "there is no bot": { telegram: { dmPolicy: "open" }, bindings: [bind("main")] },
  };
  for (const [name, options] of Object.entries(cases)) assert.equal(await push(hostConfig(options), "42"), null, name);
  const topics = hostConfig({ bindings: [bind("main"), bind("eva", group("-100:topic:7"))] });
  assert.equal(criticalTelegramAccount("main", topics, "-100"), null, "the topic may be in the job's thread id");
  assert.equal(criticalTelegramAccount("main", topics, "-200"), "default");
  assert.equal(criticalTelegramAccount("main", topics, "@somegroup"), null, "a name can stand for eva's group");
});

it("R-06-0 a new job on the chat of another cron starts enabled with that bot", () => {
  const news = (to) => ({ id: "news", name: "news", agentId: "main", enabled: true, delivery: { mode: "announce", channel: "telegram", to } });
  const plan = (to, options) => planFeatureCrons([news(to)], [spec], { agents: [{ id: "main", isDefault: true }], channelConfig: hostConfig(options) }).create[0];
  for (const to of ["42", "-100"]) {
    assert.equal(plan(to).enabled, true);
    assert.deepEqual(plan(to).delivery, { channel: "telegram", to, accountId: "default" });
    assert.equal(plan(to, { bindings: [bind("eva")] }).enabled, false);
  }
});
