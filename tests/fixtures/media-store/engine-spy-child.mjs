// Child of tests/media-engine-mount.test.js: creates a real engine with a given config, optionally takes the media space, closes
// the engine and prints what happened as JSON. The parent registers a resolve hook that records every media module resolved.
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdirSync, readdirSync } from "node:fs";

const [root, stateRoot, rawCfg, mode] = process.argv.slice(2);
const load = path => import(pathToFileURL(join(root, path)).href);
const { createEngine } = await load("engine/create-engine.js");
const { createStubHost } = await load("lib/host-services.js");
const { internalsOf } = await load("engine/internals.js");

const baseDbPath = join(stateRoot, "lancedb-namespaced");
const warned = [];
const host = createStubHost({
  stateDir: join(stateRoot, "state"),
  workspaceDir: async (agentId) => { const dir = join(stateRoot, "workspaces", agentId); mkdirSync(dir, { recursive: true }); return dir; },
  logger: { info() {}, warn: (m) => warned.push(String(m)), error: (m) => warned.push(String(m)), debug() {} },
});
const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
const embeddings = { model: "fixture/e5", dimensions: () => 384, embed: async () => vector(), embedQuery: async () => vector(), embedPassage: async () => vector(), embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} };
const config = { baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } }, autoCapture: true, autoRecall: true,
  neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false }, merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
  temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false }, runtime: { recallTimeoutMs: 10_000 }, duplicateThreshold: 1.01, ...JSON.parse(rawCfg) };
const { mediaEmbeddingIdentity } = mode === "write" ? await load("engine/store/media-db.js") : {};
const engine = createEngine(host, config, { internals: { embeddings }, ...(mode === "write" ? { mediaIdentityResolver: () => mediaEmbeddingIdentity({ provider: "local-inference", model: "fixture" }) } : {}) });
const internals = internalsOf(engine);
const out = { hasHandle: Object.hasOwn(internals, "mediaSpace"), wrote: null };
const list = () => { try { return readdirSync(baseDbPath).sort(); } catch { return []; } };
out.afterCreate = list();
if (mode === "write" || mode === "space") {
  const space = await internals.mediaSpace.space();
  out.sameSpace = space === await internals.mediaSpace.space();
  out.afterSpace = list();
  if (mode === "write") {
    const row = { sourceMessageId: "m1", index: 0, mediaSha256: "c".repeat(64), modality: "image", sessionKey: "agent:main:telegram:direct:1", origin: "dm", vector: Array.from({ length: 768 }, () => 0.01) };
    out.wrote = await space.writeMedium("main", { blob: { bytes: Buffer.from("jpeg"), ext: "jpg" }, row });
    out.afterWrite = list();
  }
}
if (mode === "handle") {
  // B1-13: the cheap reads of the handle never create the space (and so import nothing).
  const handle = internals.mediaSpace;
  out.beforeSpace = { sealed: handle.sealed(), builtEpoch: handle.builtEpoch(), restartRequired: await handle.restartRequired() };
  handle.seal("test");
  out.afterSeal = { sealed: handle.sealed(), builtEpoch: handle.builtEpoch() };
  let gateCode = null;
  try { handle.assertWritable("media-embed"); } catch (error) { gateCode = error.code; }
  out.gateCode = gateCode;
  const space = await handle.space();
  out.spaceSealed = space.sealed();
  out.spaceEpoch = space.builtEpoch();
  out.restartAfter = await handle.restartRequired();
  out.handleEpoch = handle.builtEpoch();
  out.beforeMove = list();
  // The register moves on after the store was built: the handle must now say that a start is needed.
  const { fingerprintForProfile, normalizeProfile } = await load("lib/local-inference/profiles.js");
  const { embeddingFingerprintId } = await load("lib/reembedding/fingerprint.js");
  const { identityId } = await load("lib/providers/embedding-identity.js");
  const { mediaIdentityFromFingerprint } = await load("lib/media/reembed.js");
  const { writeRegister, LEGACY_MEDIA_GENERATION } = await load("lib/media/generation-register.js");
  const profile = normalizeProfile({ id: "p", model: "gemma-p", backend: "llama-server", dimensions: 768, artifactSha256: "a".repeat(64), media: { modalities: ["image", "audio"] } });
  const fingerprint = fingerprintForProfile(profile);
  writeRegister({ baseDbPath, expectedEpoch: 0, active: { generation: LEGACY_MEDIA_GENERATION, fingerprintId: embeddingFingerprintId(fingerprint), fingerprint: JSON.parse(JSON.stringify(fingerprint)), identityId: identityId(mediaIdentityFromFingerprint(fingerprint)), dimensions: 768, since: 1 } });
  out.restartAfterMove = await handle.restartRequired();
  out.handleEpochAfterMove = handle.builtEpoch();
}
await engine.close();
out.afterClose = list();
out.warned = warned.filter(m => /media/i.test(m));
process.stdout.write(JSON.stringify(out));
process.exit(0);
