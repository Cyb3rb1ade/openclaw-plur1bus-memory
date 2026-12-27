/**
 * tests/speaker-proposer.test.js
 *
 * Tests for the contextual speaker-name proposer.
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { proposeSpeakerNames, storeNewProposals } from "../lib/speaker-proposer.js";
import { getSpeakerMapping, recordSpeakerProposal, resetSpeakerMappingDbForTests, setManualSpeakerMapping } from "../lib/speaker-mapping-store.js";
import { bindHostPaths, resetHostPaths } from "../lib/host-paths.js";
import { envHostPaths } from "../lib/host-services.js";

let originalStateDir;
let tmpDir;

describe("speaker-proposer", () => {
  beforeEach(async () => {
    originalStateDir = process.env.OPENCLAW_STATE_DIR;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "plur1bus-speaker-proposer-"));
    process.env.OPENCLAW_STATE_DIR = tmpDir;
    bindHostPaths(envHostPaths());
    resetSpeakerMappingDbForTests();
  });

  afterEach(async () => {
    resetSpeakerMappingDbForTests();
    resetHostPaths();
    if (originalStateDir !== undefined) {
      process.env.OPENCLAW_STATE_DIR = originalStateDir;
    } else {
      delete process.env.OPENCLAW_STATE_DIR;
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("proposes a name from direct address in German", async () => {
    const proposals = await proposeSpeakerNames(
      [
        {
          source: "unknown",
          sourceId: null,
          speakerLabel: "speaker_0",
          speakerDisplayName: null,
          speakerConfidence: null,
          startMs: 0,
          endMs: 1000,
          text: "Hallo Nina, wie geht es dir?",
          words: null,
          attributionSource: "asr_diarize",
          diarizationModel: "mock",
          asrModel: null,
        },
      ],
      "agent-1",
    );
    assert.strictEqual(proposals.length, 1);
    assert.strictEqual(proposals[0].speakerLabel, "speaker_0");
    assert.strictEqual(proposals[0].displayName, "Nina");
  });

  it("proposes a name from direct address in English", async () => {
    const proposals = await proposeSpeakerNames(
      [
        {
          source: "unknown",
          sourceId: null,
          speakerLabel: "speaker_1",
          speakerDisplayName: null,
          speakerConfidence: null,
          startMs: 0,
          endMs: 1000,
          text: "Hi Paul, thanks for joining.",
          words: null,
          attributionSource: "asr_diarize",
          diarizationModel: "mock",
          asrModel: null,
        },
      ],
      "agent-1",
    );
    assert.strictEqual(proposals.length, 1);
    assert.strictEqual(proposals[0].displayName, "Paul");
  });

  it("does not propose for already-confirmed labels", async () => {
    setManualSpeakerMapping("agent-1", "speaker_0", "Nina");
    const proposals = await proposeSpeakerNames(
      [
        {
          source: "unknown",
          sourceId: null,
          speakerLabel: "speaker_0",
          speakerDisplayName: null,
          speakerConfidence: null,
          startMs: 0,
          endMs: 1000,
          text: "Hallo Paul",
          words: null,
          attributionSource: "asr_diarize",
          diarizationModel: "mock",
          asrModel: null,
        },
      ],
      "agent-1",
    );
    assert.strictEqual(proposals.length, 0);
  });

  it("stores only new proposals", () => {
    const proposals = [
      { speakerLabel: "speaker_0", displayName: "Nina", confidence: 0.7, contextHint: "Hallo Nina" },
      { speakerLabel: "speaker_1", displayName: "Paul", confidence: 0.7, contextHint: "Hi Paul" },
    ];
    const first = storeNewProposals("agent-1", proposals);
    assert.strictEqual(first.stored, 2);
    const second = storeNewProposals("agent-1", proposals);
    assert.strictEqual(second.stored, 0);
    assert.strictEqual(second.skipped, 2);
  });

  const spoken = async (text, agentId = "agent-1") => (await proposeSpeakerNames([{ source: "unknown", speakerLabel: "speaker_0", startMs: 0, endMs: 1000, text }], agentId))
    .map((proposal) => proposal.displayName);

  it("N66-F-9 takes only a capitalised name behind an address, never the word that happens to follow", async () => {
    for (const text of ["Danke für den Kuchen", "Bitte noch einmal", "Danke schön", "Danke, das war gut", "Danke Ihnen", "Hallo Hallo", "Guten Morgen", "Hinweis Paul", "Guten Tag Frau Meier", "Hallo Zusammen",
      "Danke Dir für alles", "Danke Euch", "Hallo Du", "Hallo Ihr", "Bitte Deinen Namen", "Hey You"]) {
      assert.deepStrictEqual(await spoken(text), [], text);
    }
    for (const [text, name] of [["hallo Erik", "Erik"], ["Danke schön Eva, bis bald", "Eva"], ["Hi, vielen Dank Nina", "Nina"], ["Guten Morgen Özlem!", "Özlem"], ["Hey Anna-Lena.", "Anna-Lena"]]) {
      assert.deepStrictEqual(await spoken(text), [name], text);
    }
  });

  it("N66-F-N1.8 a name replaces an open pronoun, and names that only begin like one stay", async () => {
    recordSpeakerProposal("agent-1", "speaker_0", "Dir", 0.7, "Danke Dir");
    assert.deepStrictEqual(storeNewProposals("agent-1", [{ speakerLabel: "speaker_0", displayName: "Nina", confidence: 0.7, contextHint: "Hallo Nina" }]), { stored: 1, skipped: 0 });
    for (const name of ["Dirk", "Duc", "Eugen", "Irina"]) assert.deepStrictEqual(await spoken(`Hallo ${name}`), [name]);
  });

  it("N66-F-9 a name replaces an open proposal of an earlier version that is none", () => {
    recordSpeakerProposal("agent-1", "speaker_0", "für", 0.7, "Danke für");
    recordSpeakerProposal("agent-1", "speaker_1", "Paul", 0.7, "Hi Paul");
    const stored = storeNewProposals("agent-1", ["speaker_0", "speaker_1"].map((speakerLabel) => ({ speakerLabel, displayName: "Nina", confidence: 0.7, contextHint: "Hallo Nina" })));
    assert.deepStrictEqual(stored, { stored: 1, skipped: 1 });
    assert.deepStrictEqual(["speaker_0", "speaker_1"].map((label) => getSpeakerMapping("agent-1", label).speakerDisplayName), ["Nina", "Paul"]);
  });
});
