import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";
import { readRuntimeSources } from "./helpers/runtime-sources.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MEDIA_MODULES = /\/(lib\/media\/|engine\/store\/media-db\.js|engine\/capture\/media-intake\.js|engine\/jobs\/media-|lib\/providers\/embedding-media-inference\.js|lib\/local-inference\/(litert-install|litert-output|media-probe)\.js)/;
const SPY_HOOK = (logFile) => `import { appendFileSync } from "node:fs"; export async function resolve(specifier, context, next) { const out = await next(specifier, context); if (/\\/(lib\\/media\\/|engine\\/store\\/media-db\\.js|engine\\/capture\\/media-intake\\.js|engine\\/jobs\\/media-|lib\\/providers\\/embedding-media-inference\\.js|lib\\/local-inference\\/(litert-install|litert-output|media-probe)\\.js)/.test(out.url)) appendFileSync(${JSON.stringify(logFile)}, out.url + "\\n"); return out; }`;

/** Run the engine child with a resolve hook; returns its JSON and the media modules it resolved. */
function run(cfg, mode) {
  const dir = makeTempDir("media-engine-");
  const logFile = join(dir, "resolved.log");
  const script = `
    import { register } from "node:module";
    register("data:text/javascript," + encodeURIComponent(${JSON.stringify(SPY_HOOK(logFile))}), import.meta.url);
    process.argv.splice(1, 0, "spy");
    await import(${JSON.stringify(pathToFileURL(join(ROOT, "tests/fixtures/media-store/engine-spy-child.mjs")).href)});
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, ROOT, dir, JSON.stringify(cfg), mode], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
  assert.equal(child.status, 0, child.stderr);
  return { result: JSON.parse(child.stdout), resolved: existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : [], dir };
}

test("off-parity: no block, an empty block, enabled false and a set purpose load no media module, add no internals key and create no _media", () => {
  const states = [
    {},
    { mediaSpace: {} },
    { mediaSpace: { enabled: false, capture: { mode: "shadow" } } },
    { mediaSpace: { enabled: false }, localInference: { uses: { mediaEmbedding: "gpu" } } },
  ];
  for (const cfg of states) {
    const { result, resolved } = run(cfg, "plain");
    assert.deepEqual(resolved, [], `no media module is resolved: ${JSON.stringify(cfg)}`);
    assert.equal(result.hasHandle, false, "internals keeps its key set");
    assert.ok(!result.afterCreate.includes("_media") && !result.afterClose.includes("_media"));
    assert.ok(!result.afterClose.includes(".media-queue"));
  }
});

test("enabled: the module is imported only on first use, creating the space writes nothing, the first medium creates the store, close shuts it down", () => {
  const cfg = { mediaSpace: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 100_000_000 } } };
  const idle = run(cfg, "plain");
  assert.equal(idle.result.hasHandle, true);
  assert.deepEqual(idle.resolved, [], "no media module is loaded before the space is asked for");
  assert.ok(!idle.result.afterClose.includes("_media"));
  const space = run(cfg, "space");
  assert.ok(space.resolved.some((url) => /\/lib\/media\/space\.js$/.test(url)));
  assert.equal(space.result.sameSpace, true, "one space per engine");
  assert.ok(!space.result.afterSpace.includes("_media"), "taking the space creates no store");
  const write = run(cfg, "write");
  assert.ok(write.result.afterWrite.includes("_media"));
  assert.equal(write.result.wrote.blobState, "ok");
  assert.deepEqual(write.result.warned, [], "closing the engine closes the media pools without a warning");
});

test("an invalid block fails when the space is taken, naming the path,", () => {
  const dir = makeTempDir("media-engine-bad-");
  const script = `
    process.argv.splice(1, 0, "spy");
    await import(${JSON.stringify(pathToFileURL(join(ROOT, "tests/fixtures/media-store/engine-spy-child.mjs")).href)});
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, ROOT, dir, JSON.stringify({ mediaSpace: { enabled: true, capture: { mode: "nope" } } }), "space"], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /mediaSpace\.capture\.mode/);
});

test("source guards: only a dynamic import behind the gate, the gate and the pool class are the engine's, the plugin anchor imports nothing", () => {
  const sources = readRuntimeSources();
  assert.ok(typeof sources.engine.mediaDb === "string" && sources.engine.mediaDb.includes("createMediaStore"), "engine/store/media-db.js is a listed runtime source");
  for (const source of sources.all) {
    const staticImports = source.split("\n").filter((line) => /^\s*(?:import|export)\s[^;]*\sfrom\s+["'][^"']*(lib\/media\/|store\/media-db)/.test(line));
    // media-db.js itself and the media modules may import each other; no other runtime source may import them statically.
    if (!source.includes("export function createMediaStore") && !source.includes("export async function runMediaIntake") && !source.includes("export function createMediaWorker") && !source.includes("export async function runDescribePass")) assert.deepEqual(staticImports, [], "no runtime source imports a media module statically");
  }
  const engineSrc = readFileSync(join(ROOT, "engine/create-engine.js"), "utf8");
  const pluginSrc = readFileSync(join(ROOT, "adapter/openclaw/plugin.js"), "utf8");
  assert.match(engineSrc, /cfg\.mediaSpace\?\.enabled === true/);
  assert.match(engineSrc, /import\("\.\.\/lib\/media\/space\.js"\)/);
  assert.match(engineSrc, /writeGate: \(operation\) => memoryMaintenanceGate\.assertWritable\(operation\),\s*\n\s*logger: host\.logger,\s*\n\s*PoolClass: EngineAgentDbPool/);
  assert.match(pluginSrc, /internals\.mediaSpace \?\? null/);
});

test("handle (B1-13): sealed(), builtEpoch() and restartRequired() create no space and import nothing; the seal reaches the worker's gate and the space created later", () => {
  const cfg = { mediaSpace: { enabled: true, blob: { maxBlobBytes: 1_000_000, maxStoreBytes: 100_000_000 } } };
  const { result, resolved } = run(cfg, "handle");
  assert.deepEqual(result.beforeSpace, { sealed: false, builtEpoch: null, restartRequired: false });
  assert.deepEqual(result.afterSeal, { sealed: true, builtEpoch: null });
  assert.equal(result.gateCode, "migration_switching", "the worker's gate refuses once sealed");
  assert.equal(result.spaceSealed, true, "a space created after the seal is sealed");
  assert.equal(result.spaceEpoch, 0, "no register file: epoch 0");
  assert.equal(result.handleEpoch, 0);
  assert.equal(result.restartAfter, false, "the register did not move");
  assert.equal(result.restartAfterMove, true, "the register moved on after the store was built: a start is needed (13a-9)");
  assert.equal(result.handleEpochAfterMove, 0, "the built epoch stays the one the store was built with");
  assert.ok(resolved.some((url) => /\/lib\/media\/generation-register\.js$/.test(url)), "the register is read only once the space exists");
  assert.ok(!result.beforeMove.includes("_media-reembedding"), "reading the register creates nothing");
  assert.ok(!result.beforeMove.includes("_media"));
  const idle = run(cfg, "plain");
  assert.deepEqual(idle.resolved, [], "the new register module is not resolved before the space is taken");
});

test("wiring (13a-9): the media commands take the active profile from the register and the restart flag from the engine handle", () => {
  const source = readFileSync(join(ROOT, "adapter/openclaw/register-commands.js"), "utf8");
  assert.match(source, /currentProfile: \(\) => resolveActiveMediaProfile\(\{ local: localConfig\(\), register: readRegister\(\{ baseDbPath \}\), resolveProfile, pickMediaProfile \}\)\.profile/);
  assert.match(source, /restartRequired: \(\) => mediaSpaceHandle\?\.restartRequired\?\.\(\) \?\? false/);
  assert.doesNotMatch(source, /currentProfile: \(\) => pickMediaProfile/);
});
