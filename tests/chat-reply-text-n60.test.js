import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import plugin, { MemoryDB } from "../index.js";
import { sanitizePreview } from "../lib/critical-review.js";
import { inlineText, t as translate } from "../lib/i18n.js";
import { dictionary } from "../lib/i18n-dictionary.js";
import { createNeoStore, reactionSignalsFromTurns } from "../lib/neo-arch.js";
import { buildMemoryStorePayload, buildObsidianCandidate } from "../lib/obsidian-bridge.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { parseCorrection, renderCandidateChoice } from "../lib/telegram-commands/memory-edit.js";
import { formatResults, parseQuery, projectMemoryQueryCard } from "../lib/telegram-commands/memory-query.js";
import { renderProposals, renderSpeakerList } from "../lib/telegram-commands/speaker-mapping.js";
import { fencedJson } from "./helpers/fenced-json.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DIMENSIONS = 384;
const NOTE = "Paket 20*30*40 von Eva";

/** The host renders command replies as Markdown: outside code, `20*30*40` arrives as 203040. */
function assertUnchanged(text) {
  assert.ok(text.includes("20*30*40"), text);
  assert.doesNotMatch(text.replace(/(`+)[\s\S]*?\1/g, "").replaceAll("**", ""), /\*/, text);
}

describe("N60-F-3 replies show stored text unchanged", () => {
  const agentId = "main";
  const id = "3f0a1b2c-7611-4528-992a-075f8889a0a1";
  const embeds = {};
  let run;

  before(async () => {
    const root = realpathSync(makeTempDir("reply-text-"));
    const baseDbPath = join(root, "mem", "store");
    const workspaceDir = join(root, "ws");
    mkdirSync(baseDbPath, { recursive: true });
    mkdirSync(workspaceDir);
    for (const name of ["embedQuery", "embedPassage"]) {
      embeds[name] = LocalTransformersEmbeddingProvider.prototype[name];
      LocalTransformersEmbeddingProvider.prototype[name] = async () => Array(DIMENSIONS).fill(0.1);
    }
    const card = { text: NOTE, summary: NOTE, vector: Array(DIMENSIONS).fill(0.1), category: "fact", createdAt: Date.now(),
      storedBy: agentId, agentId, origin: "dm", trustLevel: "untrusted", status: "active", scope: "agent-private",
      sessionKey: "agent:main:telegram:default:direct:42", sourceMessageRole: "user" };
    const db = new MemoryDB(join(baseDbPath, agentId), DIMENSIONS);
    await db.store({ ...card, id, type: "person" });
    await db.store({ ...card, id: randomUUID(), memoryKind: "reminder", workspaceKey: workspaceDir, reminderStatus: "scheduled", remindAt: Date.now() + 86_400_000 });
    await db.shutdown();
    const commands = [];
    const noop = () => {};
    plugin.register({
      pluginConfig: { baseDbPath, language: "de",
        embedding: { provider: "local-transformers", local: { dimensions: DIMENSIONS } },
        autoCapture: false, autoRecall: false, obsidianBridge: { enabled: false }, featureCronSetup: { auto: false },
        gc: { enabled: false }, criticalPush: { enabled: true }, security: { allowedUserIds: ["42"] },
        neo: { enabled: true, workspaces: [{ workspaceKey: "main", path: workspaceDir }] } },
      config: { channels: { telegram: { allowFrom: ["42"] } } },
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      runtime: { agent: { async resolveAgentWorkspaceDir() { return workspaceDir; } } },
      resolvePath: (value) => value,
      registerCommand: (command) => commands.push(command),
      registerTool: noop, registerService: noop, on: noop,
    }, { importRouting: async () => ({
      parseAgentSessionKey(value) {
        const match = /^agent:([^:]+):(.+)$/.exec(value);
        return match ? { agentId: match[1], rest: match[2] } : null;
      },
      parseThreadSessionSuffix: (value) => ({ baseSessionKey: value, threadId: "" }),
      normalizeOptionalAccountId: (value) => value?.trim().toLowerCase() || undefined,
      normalizeMessageChannel: (value) => value?.trim().toLowerCase() || undefined,
    }) });
    const store = createNeoStore(join(baseDbPath, "_neo"), "main");
    const record = { agentId, workspaceKey: "main", category: "fact", statement: NOTE, status: "active", confidence: 0.9, salience: 0.8,
      visibility: { scope: "workspace_shared", workspaceKey: "main", agentId }, origin: { kind: "user_turn", agentId, workspaceKey: "main" } };
    store.appendCandidates([{ ...record, id: "cand-1" }]);
    store.appendBehaviorCards([{ ...record, id: "card-1", category: "behavior" }]);
    run = async (name, args, lang = "de") => (await commands.find((command) => command.name === name).handler({
      args, agentId, workspaceDir: join(root, "ws"), senderId: "42", channel: "telegram", accountId: "default", lang,
      sessionKey: "agent:main:telegram:default:direct:42", from: "telegram:42", to: "telegram:42",
      config: {}, getCurrentConversationBinding: () => null,
    })).text;
  });

  after(() => Object.assign(LocalTransformersEmbeddingProvider.prototype, embeds));

  it("in the /correct preview: an emoji stays whole, a hidden character becomes a space", async () => {
    const preview = await run("correct", `${NOTE} -> Paket ist da \u{1f469}\u200d\u{1f4bb} heu\u200dte\u2060 a\u{e0041}b \u202ec`);
    assert.ok(preview.includes("Paket ist da \u{1f469}\u200d\u{1f4bb} heu te  a b  c"), JSON.stringify(preview));
  });

  it("in the reminder list, the correction hint and the trust confirmation", async () => {
    assertUnchanged(await run("plur1bus", "reminders list"));
    const hint = await run("plur1bus", "critical edit 9a0a1");
    assertUnchanged(hint);
    assert.ok(hint.includes("`/plur1bus correct Paket 20*30*40 von Eva -> <korrigierter Text>`"), hint);
    // N61-F-6: the shown command works as it stands, in the language of the chat.
    assert.deepEqual(parseCorrection(/correct ([^`]+)`/.exec(hint)[1]), { old: NOTE, new: "<korrigierter Text>" });
    assert.match(await run("plur1bus", "critical edit 9a0a1", "en"), /`\/plur1bus correct Paket 20\*30\*40 von Eva -> <corrected text>`/);
    const trust = await run("correct", `trust corroborated ${NOTE}`);
    assert.match(trust, /Trust-Änderung vorbereitet/);
    assertUnchanged(trust);
  });

  it("in the JSON of Neo records", async () => {
    for (const args of ["memory explain cand-1", "curation", "behavior show", "behavior explain card-1"]) {
      const reply = await run("plur1bus", args);
      assertUnchanged(reply);
      assert.ok(JSON.stringify(fencedJson(reply)).includes("20*30*40"));
    }
  });

  it("in speaker lists", () => {
    const row = { speakerLabel: "s_0", speakerDisplayName: "Eva 20*30*40", attributionSource: "manual", contextHint: "20*30*40" };
    assertUnchanged(renderSpeakerList([row]));
    assertUnchanged(renderProposals([row]));
  });
});

describe("N60-F-6 a cut never leaves half an emoji", () => {
  it("in previews and buttons", () => {
    const text = `${"a".repeat(29)}🙂${"b".repeat(300)}`;
    assert.equal(renderCandidateChoice([{ id: "x", title: text }], "forget").inline_keyboard[0][0].text.isWellFormed(), true);
    for (let max = 1; max < 40; max++) {
      assert.equal(sanitizePreview(text, max).isWellFormed(), true);
      assert.equal(inlineText(text, max).isWellFormed(), true);
    }
  });

  it("in stored quotes", () => {
    const body = (length) => `${"a".repeat(length)}🙂 bitte immer so machen`;
    const file = { relPath: "note.md", body: body(199), contentHash: "h", frontmatter: {} };
    const workspace = { workspaceId: "w", agentId: "a" };
    assert.equal(buildObsidianCandidate(file, workspace).applyPreview.payload.evidenceQuote, "a".repeat(199));
    assert.equal(buildObsidianCandidate({ ...file, body: body(499) }, workspace).excerpt, "a".repeat(499));
    assert.equal(buildMemoryStorePayload(file, workspace).evidenceQuote, "a".repeat(199));
    const [signal] = reactionSignalsFromTurns([{ id: "t", role: "user", content: `Immer ${"a".repeat(993)}🙂 machen` }]);
    assert.equal(signal.evidence.length, 999);
  });
});

describe("N60-F-4 German texts are German", () => {
  // Names, commands and pure layout read the same in both languages.
  const SAME = new Set([
    "status.vault_sync_unconfigured", "toggle.feature.vaultSync", // name of the feature
    "emotion.neutral", "review.category_episode", "review.check_dashboards", // the German word is the same
    "plur1bus.level.scope_agent", "wiki.result_wiki",
  ]);

  it("no reply repeats the English sentence", () => {
    const same = [];
    for (const [key, entry] of Object.entries(dictionary)) {
      for (const [tone, text] of Object.entries(entry.de ?? {})) {
        // Without placeholders, code, file and command names: is there a word left?
        const words = String(text).replace(/\{\{\w+\}\}|`[^`]*`|\/?\S*[./_]\S*|\bID\b/g, " ");
        if (text === entry.en?.[tone] && /\p{L}{2}/u.test(words) && !SAME.has(key)) same.push(key);
      }
    }
    assert.deepEqual(same, []);
    for (const key of SAME) assert.equal(dictionary[key].de.default, dictionary[key].en.default, `${key} no longer needs an exception`);
  });

  it("uses them", () => {
    assert.equal(translate("plur1bus.forget_not_found", { lang: "de", vars: { query: "x" } }), "Nichts gefunden zu „x“.");
  });
});

describe("N60-F-9 English /memory replies are English", () => {
  it("names the source and filter errors in the language of the chat", () => {
    const card = projectMemoryQueryCard({ id: "x", text: "Trip with Eva", origin: "dm", createdAt: 1 });
    assert.match(formatResults([card], { mode: "topic", topic: "Eva" }, { lang: "en" }), /_conversation · /);
    assert.match(formatResults([card], { mode: "topic", topic: "Eva" }, { lang: "de" }), /_konversation · /);
    for (const filter of ["important:7", "min:x", "after:x", "from:x"]) {
      const [de] = parseQuery(`Eva ${filter}`, "de").errors;
      const [en] = parseQuery(`Eva ${filter}`, "en").errors;
      assert.doesNotMatch(en, /Wichtigkeit|Datum|eindeutig|Quelle/);
      assert.notEqual(en, de);
    }
  });

  it("N60-F-10 every filter the help names is understood", () => {
    const values = { minimportance: "0.5", from: "2026-01-01", to: "2026-01-01" };
    for (const lang of ["de", "en"]) {
      const names = [...translate("memory.help_filters", { lang }).matchAll(/(\p{L}+):(?= ?[/—)])/gu)].map(([, name]) => name);
      assert.ok(names.length >= 10, names.join());
      for (const name of names) {
        const understood = Object.values(values).concat("joy")
          .some((value) => Object.keys(parseQuery(`Eva ${name}:${value}`, lang).filters ?? {}).length === 1);
        assert.ok(understood, `${lang}: ${name}:`);
      }
    }
  });
});
