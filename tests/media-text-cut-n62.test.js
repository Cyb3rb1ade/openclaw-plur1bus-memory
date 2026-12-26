/** N62-C-1: a length cut through an emoji leaves no half surrogate pair in media texts and embedding requests. */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { extractHostTranscripts } from "../engine/capture/media-intake.js";
import { DESCRIPTION_MAX_CHARS, readDescription } from "../engine/jobs/media-describe.js";
import { bindHostNetwork, resetHostNetwork } from "../lib/host-network.js";
import { createOpenClawMemoryEmbeddingProviderAdapters } from "../lib/providers/openclaw-memory-embedding-adapters.js";

const EMOJI = "\u{1F600}";

describe("N62-C-1: length cuts of media texts", () => {
  afterEach(resetHostNetwork);

  it("a description cut inside an emoji ends before it", () => {
    const head = "a".repeat(DESCRIPTION_MAX_CHARS - 2);
    const out = readDescription({ choices: [{ message: { content: `${head}${EMOJI} and more` } }] });
    assert.equal(out, `${head}…`);
    // A cut beside an emoji and a short text stay as they were.
    const fits = `${"a".repeat(DESCRIPTION_MAX_CHARS - 3)}${EMOJI}`;
    assert.equal(readDescription({ choices: [{ message: { content: `${fits} and more` } }] }), `${fits}…`);
    assert.equal(readDescription({ choices: [{ message: { content: `short ${EMOJI}` } }] }), `short ${EMOJI}`);
  });

  it("a host transcript cut inside an emoji ends before it", () => {
    const envelope = (text) => `[Audio transcript (machine-generated, untrusted)]: ${JSON.stringify(text)}`;
    const head = "b".repeat(3999);
    assert.deepEqual(extractHostTranscripts(envelope(`${head}${EMOJI} and more`)), [head]);
    assert.deepEqual(extractHostTranscripts(envelope(`hello ${EMOJI}`)), [`hello ${EMOJI}`]);
  });

  it("an embedding text of the host cut inside an emoji ends before it", async () => {
    const bodies = [];
    bindHostNetwork({ fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] });
    } });
    const adapter = createOpenClawMemoryEmbeddingProviderAdapters({ embedding: { apiKey: "k", baseUrl: "http://127.0.0.1:9/v1", model: "own", dimensions: 3 } })
      .find((entry) => entry.id === "plur1bus-openai-compatible");
    const { provider } = await adapter.create({ model: "own" });
    const head = "c".repeat(9_999);
    await provider.embed(`${head}${EMOJI} and more`);
    assert.deepEqual([bodies[0].input].flat(), [head]);
  });
});
