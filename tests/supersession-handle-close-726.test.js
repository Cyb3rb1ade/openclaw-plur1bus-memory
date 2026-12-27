import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { createResourceCloser } from "../engine/lifecycle/close-resources.js";
import { closeCachedSupersessionStores, openSupersessionStore } from "../lib/supersession-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const dirs = [];
function tempDir() {
  // /proc names the resolved path of an open file.
  const dir = realpathSync(makeTempDir("plur1bus-sup-close-"));
  dirs.push(dir);
  return dir;
}
after(() => {
  closeCachedSupersessionStores();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function seed(dir) {
  const older = randomUUID();
  const newer = randomUUID();
  const writer = openSupersessionStore(dir, "main", { write: true });
  writer.record("main", { id: older, text: "old" }, { id: newer, text: "new" }, { relation: "ERSETZT", confidence: 0.9 }, "m", 100);
  writer.close();
  return older;
}

function openFdsOf(path) {
  const found = [];
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      if (readlinkSync(join("/proc/self/fd", fd)) === path) found.push(fd);
    } catch {
      // The descriptor of readdirSync itself may already be gone.
    }
  }
  return found;
}

describe("supersession read-only handle pool lifecycle (7.26.0)", () => {
  it("the engine's resource closer releases the pooled read-only handles", async () => {
    const dir = tempDir();
    const older = seed(dir);
    const ro = openSupersessionStore(dir, "main", { write: false });
    assert.equal(ro.links("main", older, 0.5).length, 1);
    ro.close(); // a pooled store's close() is a no-op by design

    const warned = [];
    const ok = { shutdown: async () => {} };
    const close = createResourceCloser({
      logger: { warn: (m) => warned.push(String(m)) },
      memoryDbAdapter: ok,
      pool: ok,
      flushMetrics: async () => {},
      llmResultCache: { close: async () => {} },
    });
    await close();
    assert.deepEqual(warned, []);
    assert.throws(() => ro.links("main", older, 0.5), "the pooled handle must be closed by the engine close path");
  });

  it("closeCachedSupersessionStores closes the descriptors, and the pool reopens lazily", { skip: !existsSync("/proc/self/fd") && "descriptor listing needs /proc (Linux); the handle check above covers every platform" }, () => {
    const dir = tempDir();
    const older = seed(dir);
    const file = join(dir, "_supersession", "agent-main.sqlite");
    const ro = openSupersessionStore(dir, "main", { write: false });
    assert.equal(ro.links("main", older, 0.5).length, 1);
    assert.ok(openFdsOf(file).length > 0, "pooled handle holds the file open");
    closeCachedSupersessionStores();
    assert.deepEqual(openFdsOf(file), [], "no descriptor stays open after the close");

    const again = openSupersessionStore(dir, "main", { write: false });
    assert.equal(again.links("main", older, 0.5).length, 1, "the next read reopens the handle");
    closeCachedSupersessionStores();
    // Directory can be renamed/removed once nothing holds the sidecar (Windows needs this).
    renameSync(join(dir, "_supersession"), join(dir, "_supersession.moved"));
  });
});
