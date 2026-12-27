// Preload before the first plugin import. Several stores capture homedir()
// in module constants, so beforeEach and per-engine stateDir are too late.
// Workers inherit the test process's environment and share its lifetime.
import { isMainThread } from "node:worker_threads";
import { makeTempDir } from "./temp-dir.js";

if (isMainThread) {
  // A temp folder per test file: the deletion registry of a store lies next to it, and the
  // one a test leaves in a shared folder would apply to the stores of all others. The name
  // is short because socket paths are limited to about 100 characters.
  if (process.env.NODE_TEST_CONTEXT) {
    const temp = makeTempDir("t-");
    for (const key of ["TMPDIR", "TEMP", "TMP"]) process.env[key] = temp;
  }
  const home = makeTempDir("plur1bus-test-home-");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  for (const key of [
    "OPENCLAW_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  ]) delete process.env[key];
}

// No test may depend on the network. Without this, a local model missing from the
// empty test home would be downloaded, which takes a minute or fails offline.
const realFetch = globalThis.fetch;
globalThis.fetch = async function fetch(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (/^https?:$/.test(url.protocol) && !/^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname)) {
    throw new TypeError(`fetch failed: tests must not reach ${url.hostname}`);
  }
  return realFetch(input, init);
};
