import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import plugin, { MemoryDB } from "../index.js";
import { selectQueryMatchedExcerpt } from "../lib/knowledge-lexical.js";
import { sanitizeMemoryTextForPrompt } from "../lib/memory-context-sanitize.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { formatRelevantMemoriesContext } from "../lib/relevant-memory-context.js";
import { sliceUtf16Safe } from "../lib/text-utils.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { stableDirectoryCapabilitiesSupported } from "../lib/directory-capability.js";

const VECTOR_DIM = 384;
const AGENT_ID = "excerpt-test-agent";
const HAS_LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

function hasIsolatedEdgeSurrogate(str) {
  if (!str) return false;
  const first = str.charCodeAt(0);
  const last = str.charCodeAt(str.length - 1);
  return (first >= 0xdc00 && first <= 0xdfff) || (last >= 0xd800 && last <= 0xdbff);
}

describe("UTF-16 surrogate safety", () => {
  it("sliceUtf16Safe handles all four cut positions around a 2-unit emoji at index 399..400", () => {
    const emoji = "🚀"; // \uD83D\uDE80 (2 UTF-16 code units)
    assert.equal(emoji.length, 2);
    const text = "a".repeat(399) + emoji + "b".repeat(20);

    // End boundaries around 400: 399 (before), 400 (mid-surrogate), 401 (after), 402 (next char)
    assert.equal(sliceUtf16Safe(text, 0, 399), "a".repeat(399));
    assert.equal(sliceUtf16Safe(text, 0, 400), "a".repeat(399));
    assert.equal(sliceUtf16Safe(text, 0, 401), "a".repeat(399) + emoji);
    assert.equal(sliceUtf16Safe(text, 0, 402), "a".repeat(399) + emoji + "b");

    // Start boundaries around 400: 398 (before), 399 (high), 400 (low), 401 (after)
    assert.equal(sliceUtf16Safe(text, 398, 421), "a" + emoji + "b".repeat(20));
    assert.equal(sliceUtf16Safe(text, 399, 421), emoji + "b".repeat(20));
    assert.equal(sliceUtf16Safe(text, 400, 421), "b".repeat(20));
    assert.equal(sliceUtf16Safe(text, 401, 421), "b".repeat(20));

    // Tiny window covering only the high surrogate must return empty rather than lone surrogate
    assert.equal(sliceUtf16Safe(text, 399, 400), "");
    assert.equal(sliceUtf16Safe(text, 400, 401), "");
  });

  it("sanitizeMemoryTextForPrompt and formatRelevantMemoriesContext never leave isolated surrogates at boundary 400", () => {
    const emoji = "🎉";
    for (const prefixLen of [398, 399, 400, 401]) {
      const text = "x".repeat(prefixLen) + emoji + "y".repeat(30);
      const sanitized = sanitizeMemoryTextForPrompt(text, 400);
      assert.equal(hasIsolatedEdgeSurrogate(sanitized), false, `prefixLen=${prefixLen}`);
      assert.equal(HAS_LONE_SURROGATE.test(sanitized), false, `prefixLen=${prefixLen}`);
      assert.ok(sanitized.length <= 400);

      const block = formatRelevantMemoriesContext([
        { id: `u-${prefixLen}`, category: "fact", source: "dm", display: text, fullText: text, memoryStrength: 1.0 },
      ]);
      assert.equal(HAS_LONE_SURROGATE.test(block), false, `block prefixLen=${prefixLen}`);
    }
  });
});

describe("selectQueryMatchedExcerpt", () => {
  const filler = Array.from({ length: 14 }, (_, i) => `Routineprotokoll Nummer ${i}: Alle regulären Dienste liefen stabil ohne Befund.`).join(" ");

  it("returns null for short memories or when the beginning already covers the query or query has no match", () => {
    const shortEntry = {
      id: "short-1",
      origin: "dm",
      text: "Der API-Timeout liegt bei 45 Sekunden.",
      summary: "Der API-Timeout liegt bei 45 Sekunden.",
    };
    assert.equal(selectQueryMatchedExcerpt(shortEntry, "API-Timeout Sekunden", 400), null);

    const headMatchEntry = {
      id: "head-1",
      origin: "dm",
      text: `Der API-Timeout liegt bei 45 Sekunden und der Grenzwert ist fest. ${filler}`,
      summary: "Der API-Timeout liegt bei 45 Sekunden und der Grenzwert ist fest.",
    };
    assert.equal(selectQueryMatchedExcerpt(headMatchEntry, "Wie hoch ist der API-Timeout?", 400), null);

    const noMatchEntry = {
      id: "nomatch-1",
      origin: "dm",
      text: `${filler} Keine relevanten Begriffe hier.`,
      summary: "Routineprotokoll Nummer 0.",
    };
    assert.equal(selectQueryMatchedExcerpt(noMatchEntry, "Welcher Quarzdetektor wurde kalibriert?", 400), null);
  });

  it("selects the hit sentence and prioritizes the following sentence (last + 1) while keeping group header", () => {
    const hitSentence = "Die Kalibrierung des Platinventils wurde im Wartungsfenster abgeschlossen.";
    const followUp = "Der gemessene Zieldruck beträgt exakt 1842 Millibar im Dauerbetrieb.";
    const preceding = "Vorherige Messreihe vom Dienstag diente nur als Referenz.";
    const body = `${filler} ${preceding} ${hitSentence} ${followUp} Abschließender Hinweis ohne weitere Messdaten.`;
    const entry = {
      id: "grp-1",
      origin: "group",
      speakerName: "Ada",
      groupTitle: "Build team",
      text: `Ada in „Build team“: ${body}`,
      summary: "Ada in „Build team“: Routineprotokoll Nummer 0: Alle regulären Dienste liefen stabil.",
    };

    // Use a tight budget where only hit + follow-up fit (preceding cannot also fit)
    const tightBudget = 210;
    const excerpt = selectQueryMatchedExcerpt(entry, "Wann wurde das Platinventil kalibriert?", tightBudget);
    assert.ok(excerpt, "expected an excerpt");
    assert.ok(excerpt.startsWith("Ada in „Build team“: … "), `expected group header + ellipsis, got: ${excerpt}`);
    assert.ok(excerpt.includes(hitSentence), "expected matching sentence");
    assert.ok(excerpt.includes(followUp), "expected immediately following sentence (last + 1) to take priority over preceding");
    assert.ok(!excerpt.includes(preceding), "preceding sentence should not displace follow-up under tight budget");
    assert.ok(excerpt.length <= tightBudget, `excerpt length ${excerpt.length} exceeded ${tightBudget}`);
    assert.notEqual(excerpt, entry.text);
  });

  it("handles a long single-sentence memory without punctuation safely across UTF-16 emojis", () => {
    const body = `${"alpha ".repeat(80)}😀 Platinventil Schwellwert 9182 ${"beta ".repeat(40)}`;
    const entry = { id: "single-1", origin: "dm", text: body, summary: "alpha alpha alpha" };
    const excerpt = selectQueryMatchedExcerpt(entry, "Platinventil Schwellwert", 400);
    assert.ok(excerpt);
    assert.ok(excerpt.includes("Platinventil Schwellwert 9182"));
    assert.ok(excerpt.length <= 400);
    assert.equal(HAS_LONE_SURROGATE.test(excerpt), false);
  });

  it("retains truncated='true' via excerpted flag even when fullText is only slightly longer than 400 chars", () => {
    const fullText = `${"Intro filler text. ".repeat(19)}Der Kalibrierwert liegt bei 9912 Ohm. Ende.`;
    assert.ok(fullText.length > 400 && fullText.length <= 405, `length=${fullText.length}`);
    const excerpt = selectQueryMatchedExcerpt({ id: "edge-trunc", origin: "dm", text: fullText, summary: "Intro filler text." }, "Kalibrierwert", 400);
    assert.ok(excerpt?.startsWith("… "));
    const block = formatRelevantMemoriesContext([
      { id: "edge-trunc", category: "fact", source: "dm", display: excerpt, fullText, excerpted: true, memoryStrength: 1.0 },
    ]);
    assert.match(block, /truncated="true"/);
  });
});

describe("rank 4+ recall integration (hook + tools)", () => {
  it("surfaces the late hit sentence + following value and keeps truncated='true' for rank 4+", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-excerpt-rank4-db-");
    const workspaceDir = makeTempDir("plur1bus-excerpt-rank4-ws-");
    t.after(async () => {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const filler = Array.from({ length: 14 }, (_, i) => `Routineprotokoll ${i}: Standardkontrolle ohne Auffälligkeit.`).join(" ");
    const hitSentence = "Der primäre Telemetrieschlüssel für den Notfallkanal wurde neu vergeben.";
    const valueSentence = "Der neue Portwert lautet 49152 und der Timeout beträgt 7500 Millisekunden.";
    const longBody = `${filler} ${hitSentence} ${valueSentence} Spätere Abschlussnotiz.`;
    const rank4Text = `Ada in „Build team“: ${longBody}`;
    assert.ok(rank4Text.length > 900);

    const rows = [
      { id: "00000000-0000-4000-8000-000000000001", text: "Top eins allgemeine Notiz.", summary: "Top eins.", _distance: 0.01 },
      { id: "00000000-0000-4000-8000-000000000002", text: "Top zwei allgemeine Notiz.", summary: "Top zwei.", _distance: 0.02 },
      { id: "00000000-0000-4000-8000-000000000003", text: "Top drei allgemeine Notiz.", summary: "Top drei.", _distance: 0.03 },
      {
        id: "00000000-0000-4000-8000-000000000004",
        origin: "group",
        speakerName: "Ada",
        groupTitle: "Build team",
        text: rank4Text,
        summary: "Ada in „Build team“: Routineprotokoll 0: Standardkontrolle ohne Auffälligkeit.",
        _distance: 0.04,
      },
    ];

    const topVec = Array(VECTOR_DIM).fill(0);
    topVec[0] = 1;
    const rank4Vec = Array(VECTOR_DIM).fill(0);
    rank4Vec[0] = 0.8;
    rank4Vec[1] = 0.6;
    t.mock.method(LocalTransformersEmbeddingProvider.prototype, "embedQuery", async () => topVec);
    t.mock.method(LocalTransformersEmbeddingProvider.prototype, "embedPassage", async () => topVec);

    const namedLayout = stableDirectoryCapabilitiesSupported();
    const dbRoot = namedLayout ? join(baseDbPath, "active") : baseDbPath;
    const db = new MemoryDB(join(dbRoot, AGENT_ID), VECTOR_DIM);
    for (const [idx, row] of rows.entries()) {
      await db.store({
        ...row,
        vector: idx < 3 ? topVec : rank4Vec,
        category: "fact",
        createdAt: Date.now() - idx * 1000,
        storedBy: AGENT_ID,
        agentId: AGENT_ID,
        workspaceKey: "excerpt-ws",
        sensitivity: "banal",
        sensitivitySource: "rules",
      });
    }

    const noop = () => {};
    const handlers = new Map();
    const api = {
      pluginConfig: {
        baseDbPath,
        embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
        autoCapture: false,
        autoRecall: true,
        merging: { enabled: false },
        obsidianBridge: { enabled: false },
        neo: { enabled: false },
        gc: { enabled: false },
        continuityEngine: { enabled: false },
        conversationReactivationRecall: { enabled: false },
        replyOutcomeTracking: { enabled: false },
        temporalContext: { enabled: false },
        personaVoice: { enabled: false },
        emotion: { t3: { enabled: false } },
        runtime: { recallTimeoutMs: 5_000 },
        recall: {
          dedup: false,
          canonicalFirst: false,
          fullTextTopRecords: 3,
          maxPromptMemories: 6,
          semanticCompression: { enabled: false },
          decisionTrace: { enabled: false, includeInPrompt: false },
        },
        ...(namedLayout ? { namespaces: {
          activeWriteNamespace: "active",
          activeRecallNamespaces: ["active"],
          legacyReadOnlyNamespaces: [],
          crossNamespaceRecall: false,
        } } : {}),
      },
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      resolvePath(value) { return value; },
      registerCommand: noop,
      registerTool(factory) { this.toolFactory = factory; },
      registerService: noop,
      on(name, handler) {
        if (!handlers.has(name)) handlers.set(name, []);
        handlers.get(name).push(handler);
      },
      handlers,
    };

    plugin.register(api);
    t.after(async () => {
      for (const stop of api.handlers.get("gateway_stop") || []) await stop();
    });

    const context = { agentId: AGENT_ID, workspaceDir, workspaceKey: "excerpt-ws", userId: "owner" };
    const hook = api.handlers.get("before_prompt_build").at(-1);
    const query = "Wie lautet der Telemetrieschlüssel für den Notfallkanal?";
    const prompt = await hook(
      { prompt: query, messages: [{ role: "user", content: query }] },
      { ...context, sessionKey: `agent:${AGENT_ID}:direct:owner` },
    );

    const rendered = prompt?.prependContext || "";
    assert.ok(rendered.includes("Ada in „Build team“: … "), "rendered prompt preserves group speaker header + ellipsis");
    assert.ok(rendered.includes(hitSentence), "rendered prompt includes matching sentence on rank 4");
    assert.ok(rendered.includes(valueSentence), "rendered prompt includes following value sentence on rank 4");
    assert.match(rendered, /id="00000000-0000-4000-8000-000000000004"[^>]*truncated="true"/);
    assert.match(rendered, /TRUNCATED RECALL:/);

    const tools = api.toolFactory(context);
    for (const toolName of ["memory_recall", "memory_search"]) {
      const tool = tools.find((item) => item.name === toolName);
      const res = await tool.execute("rank4-tool", { query, limit: 6 });
      const text = res.content[0].text;
      assert.ok(text.includes("Ada in „Build team“: … "), `${toolName} preserves group header + ellipsis`);
      assert.ok(text.includes(hitSentence), `${toolName} includes hit sentence`);
      assert.ok(text.includes(valueSentence), `${toolName} includes following value sentence`);
    }

    const recallTool = tools.find((item) => item.name === "memory_recall");
    const fullRes = await recallTool.execute("rank4-full", { query, limit: 6, full_text: true });
    assert.ok(fullRes.content[0].text.includes("Routineprotokoll 0") && fullRes.content[0].text.includes(valueSentence));
  });
});
