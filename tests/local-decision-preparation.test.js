import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionPreparation } from "../lib/local-decision/preparation.js";

test("explicit licence, progress, durable readiness and scoped removal", async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), "decision-preparation-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  await writeFile(join(stateRoot, "keep"), "fixture");
  const runtime = { file: "server.tar.gz", server: "bin/server", size: 2, sha256: "fixture" };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const deps = {
    stateRoot, runtime, now: () => 10_000,
    download: async (artifact, path, { onProgress }) => {
      await onProgress(artifact.size);
      if (artifact !== runtime) await gate;
      await writeFile(path, "");
      await truncate(path, artifact.size);
    },
    extract: async (_archive, output) => { await mkdir(output, { recursive: true }); },
  };
  const prep = createDecisionPreparation(deps);
  await assert.rejects(prep.download("d1-2b"), { code: "non_commercial_license_acknowledgement_required" });
  assert.equal(prep.status("d1-2b").state, "missing");
  const job = await prep.download("d1-2b", true);
  assert.equal(prep.status("d1-2b").state, "downloading");
  await assert.rejects(prep.download("kev-4b"), { code: "download_busy" });
  release();
  await job.done;
  assert.equal(prep.status("d1-2b").state, "ready");
  const restored = createDecisionPreparation(deps);
  const state = restored.status("d1-2b");
  assert.equal(state.state, "ready");
  assert.equal(state.acceptedAt, "1970-01-01T00:00:10.000Z");
  // N58-C-7: a damaged state file is replaced by the next download.
  await writeFile(join(stateRoot, "_local-decision", "d1-2b", "state.json"), "");
  assert.equal(restored.status("d1-2b").errorCode, "state_invalid");
  assert.equal((await (await restored.download("d1-2b", true)).done).state, "ready");
  await restored.remove("d1-2b");
  assert.equal(restored.status("d1-2b").state, "missing");
  assert.equal(await readFile(join(stateRoot, "keep"), "utf8"), "fixture");
});

test("an idle timeout is persisted and releases the download slot", async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), "decision-preparation-"));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const deps = {
    stateRoot,
    runtime: { file: "server.tar.gz", size: 2, sha256: "fixture" },
    download: async () => { throw Object.assign(new Error("idle"), { code: "download_idle_timeout" }); },
  };
  const prep = createDecisionPreparation(deps);
  await (await prep.download("d1-2b", true)).done;
  const snapshot = createDecisionPreparation(deps).status("d1-2b");
  assert.equal(snapshot.state, "failed");
  assert.equal(snapshot.errorCode, "download_idle_timeout");
  await (await prep.download("kev-4b")).done;
});
