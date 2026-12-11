/**
 * Off-parity of the registration (spec v2 15.1): with no `mediaSpace` block, an empty block or `enabled: false` the media API and the media
 * worker register exactly the documented two gateway methods, start no timer, no service and no hook, send no request, create no file and
 * resolve no media module (every module of spec 15.1, not only lib/media).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTempDir } from "./helpers/temp-dir.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
function run(cfg) {
  const dir = makeTempDir("media-register-");
  const logFile = join(dir, "resolved.log");
  const stateRoot = join(dir, "state");
  mkdirSync(stateRoot);
  const script = `
    import { register } from "node:module";
    register(${JSON.stringify(pathToFileURL(join(ROOT, "tests/fixtures/media-config/spy-hook.mjs")).href)}, import.meta.url);
    process.argv.splice(1, 0, "spy");
    await import(${JSON.stringify(pathToFileURL(join(ROOT, "tests/fixtures/media-config/register-child.mjs")).href)});
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, ROOT, stateRoot, JSON.stringify(cfg)], {
    cwd: ROOT, encoding: "utf8", timeout: 90_000, env: { ...process.env, MEDIA_SPY_LOG: logFile },
  });
  assert.equal(child.status, 0, child.stderr);
  return { result: JSON.parse(child.stdout), resolved: existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean) : [] };
}

test("default configuration: two gateway methods, no worker, no timer, no service, no hook, no request, no file, no media module", () => {
  for (const cfg of [{}, { mediaSpace: {} }, { mediaSpace: { enabled: false, capture: { mode: "on" } } }]) {
    const { result, resolved } = run(cfg);
    assert.deepEqual(result.methods, ["plur1bus.media.admin", "plur1bus.media.status"], JSON.stringify(cfg));
    assert.equal(result.worker, true, "the worker stays dormant");
    assert.deepEqual([result.services, result.hooks.length, result.timers, result.fetches], [0, 0, 0, 0], JSON.stringify(cfg));
    assert.deepEqual(result.files, [], "nothing is created");
    assert.deepEqual(resolved, [], `no media module resolved: ${JSON.stringify(cfg)}`);
    // B1-13: the register and the active profile are media modules too, loaded only behind the gate (the spy covers lib/media/ as a whole).
    assert.ok(!resolved.some((url) => /\/lib\/media\/(generation-register|active-profile|deleted-since-plan|reembed-switch|reembed-tokens|reembed-status)\.js$/.test(url)));
    assert.deepEqual(result.files, [], "no register file, no state directory");
  }
});

test("without a block the status method only answers that nothing is configured", () => {
  const { result } = run({});
  assert.deepEqual(result.answers["plur1bus.media.status"], { ok: true, configured: false, enabled: false });
});
