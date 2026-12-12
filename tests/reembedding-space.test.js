import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { resolveNamespaceLayout } from "../lib/namespace-config.js";
import { resolveEmbeddingGenerationLayout, resolveEmbeddingGenerationLayouts } from "../lib/reembedding/generation-layout.js";
import { createReembeddingPlan, normalizeReembeddingSpace } from "../lib/reembedding/planner.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { resolveReembeddingTarget } from "../lib/reembedding/targets.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const fpId = `embedding:v1:sha256:${"b".repeat(64)}`;

function writeGeneration(root, name, extra = {}) {
  const dir = join(root, "generations", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "generation.json"), JSON.stringify({ schemaVersion: 1, generation: name, fingerprintId: fpId, dimensions: 8, tables: {}, ...extra }));
}

describe("reembedding space field", () => {
  let root;
  beforeEach(() => { root = makeTempDir("plur1bus-space-"); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("defaults to text and rejects unknown names", () => {
    assert.equal(normalizeReembeddingSpace(undefined), "text");
    assert.equal(normalizeReembeddingSpace("media"), "media");
    assert.throws(() => normalizeReembeddingSpace("audio"));
  });

  it("the planner records space text, and refuses media for now", async () => {
    const source = resolveReembeddingTarget({ profile: "embeddinggemma-2-768" }).target.fingerprint;
    const target = resolveReembeddingTarget({ profile: "embeddinggemma-2-256" }).target;
    const deps = {
      inventoryActiveGeneration: async () => [{ generation: "g0", fingerprint: source, tables: [] }],
      statDisk: async () => ({ freeBytes: 10 ** 9 }),
      probeTargetProvider: async () => new Array(256).fill(0.1),
      inspectTargetArtifacts: async () => ({ ready: true, verified: true }),
    };
    const { plan } = await createReembeddingPlan({ id: "m1", target }, deps);
    assert.equal(plan.space, "text");
    await assert.rejects(createReembeddingPlan({ id: "m2", target, space: "media" }, deps), (e) => e.code === "space_not_supported");
  });

  it("resolves the layout per space; an absent manifest space means text", () => {
    writeGeneration(root, "g-old");
    writeGeneration(root, "g-media", { space: "media" });
    const layout = resolveNamespaceLayout(root);
    const sel = (g) => ({ activeGeneration: g, fingerprintId: fpId, dimensions: 8 });
    assert.equal(resolveEmbeddingGenerationLayout({ stateRoot: root, namespaceLayout: layout, selection: sel("g-old") }).selection.generation, "g-old");
    assert.throws(() => resolveEmbeddingGenerationLayout({ stateRoot: root, namespaceLayout: layout, selection: sel("g-media") }), /another space/);
    const media = resolveEmbeddingGenerationLayout({ stateRoot: root, namespaceLayout: layout, selection: sel("g-media"), space: "media" });
    assert.equal(media.selection.generation, "g-media");
    const both = resolveEmbeddingGenerationLayouts({ stateRoot: root, namespaceLayout: layout, selections: { text: sel("g-old"), media: sel("g-media") } });
    assert.equal(both.text.selection.generation, "g-old");
    assert.equal(both.media.selection.generation, "g-media");
    assert.equal(resolveEmbeddingGenerationLayouts({ stateRoot: root, namespaceLayout: layout }).media, null);
    assert.throws(() => resolveEmbeddingGenerationLayouts({ stateRoot: root, namespaceLayout: layout, selections: { video: {} } }));
  });

  it("a malformed manifest space fails closed", () => {
    writeGeneration(root, "g-bad", { space: "audio" });
    assert.throws(() => resolveEmbeddingGenerationLayout({
      stateRoot: root, namespaceLayout: resolveNamespaceLayout(root), selection: { activeGeneration: "g-bad", fingerprintId: fpId, dimensions: 8 },
    }));
  });

  it("the state store accepts media only, so text stores stay readable by 7.26.x", async () => {
    const store = createMigrationStateStore({ stateRoot: join(root, "a") });
    const store2 = createMigrationStateStore({ stateRoot: join(root, "b") });
    const store3 = createMigrationStateStore({ stateRoot: join(root, "c") });
    const base = { state: "planned", planDigest: `sha256:${"c".repeat(64)}`, source: {}, target: {}, cursor: {}, receipts: {} };
    await store.create({ id: "t1", ...base });
    assert.equal(store.get("t1").space, undefined);
    await store2.create({ id: "t2", ...base, space: "media" });
    assert.equal(store2.get("t2").space, "media");
    await assert.rejects(store3.create({ id: "t3", ...base, space: "text" }));
  });
});
