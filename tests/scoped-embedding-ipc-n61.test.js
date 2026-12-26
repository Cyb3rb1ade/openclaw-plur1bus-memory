import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";

import {
  IpcScopedEmbeddingProvider,
  createScopedEmbeddingIpcServer,
  resolveScopedEmbeddingDefaultEndpoint,
  resolveScopedEmbeddingIpcPaths,
} from "../lib/providers/scoped-embedding-ipc.js";
import { makeClaimableStateRoot } from "./helpers/claimable-state-root.js";

const WIN32 = process.platform === "win32";
const FINGERPRINT_ID = `embedding:v1:sha256:${"a".repeat(64)}`;
const DIMENSIONS = 4096;
const MARKER = "privater Text 4711";

describe("scoped embedding IPC: a caller that goes away (review 61)", () => {
  it("N61-C-1: a caller that closes with half of the answer unread does not end the owner process", {
    skip: WIN32 && "engine-windows:posix-only (a named pipe reports no connection reset for unread bytes)",
  }, async () => {
    const stateRoot = await makeClaimableStateRoot("plur1bus-ipc-n61-", WIN32 ? tmpdir() : "/tmp");
    const vector = Array(DIMENSIONS).fill(0.1234567);
    const socketErrors = [];
    let reported;
    const socketError = new Promise((resolve) => { reported = resolve; });
    let onUncaught;
    const uncaught = new Promise((_resolve, reject) => { onUncaught = reject; });
    process.once("uncaughtException", onUncaught);
    const owner = createScopedEmbeddingIpcServer({
      stateRoot,
      fingerprintId: FINGERPRINT_ID,
      embeddings: {
        model: "fixture/e5", dimensions: () => DIMENSIONS,
        async embedQuery() { return vector; }, async embedPassage() { return vector; }, async embedBatch(texts) { return texts.map(() => vector); },
      },
      logger: { warn: (...args) => assert.fail(`unexpected warning: ${args[0]}`), debug: (line) => { socketErrors.push(line); reported(); } },
    });
    let provider;
    try {
      await owner.start();
      const paths = resolveScopedEmbeddingIpcPaths(stateRoot);
      const caller = createConnection(resolveScopedEmbeddingDefaultEndpoint(paths).address);
      await once(caller, "connect");
      caller.write(`${JSON.stringify({
        token: readFileSync(paths.tokenPath, "utf8").trim(), model: "fixture/e5", dimensions: DIMENSIONS, fingerprintId: FINGERPRINT_ID,
        request: { operation: "batch", texts: Array(64).fill(MARKER) },
      })}\n`);
      // The answer is far larger than what the caller and the kernel buffer: bytes stay unread, and closing resets the connection.
      await once(caller, "readable");
      caller.destroy();
      await Promise.race([socketError, uncaught]);
      assert.equal(socketErrors.length, 1);
      assert.match(socketErrors[0], /scoped-embedding-ipc\.socket.*(ECONNRESET|EPIPE)/);
      assert.equal(socketErrors[0].includes(MARKER), false);

      provider = new IpcScopedEmbeddingProvider({ stateRoot, model: "fixture/e5", dimensions: DIMENSIONS, fingerprintId: FINGERPRINT_ID });
      assert.equal((await provider.embedQuery("next request")).length, DIMENSIONS);
    } finally {
      process.off("uncaughtException", onUncaught);
      await provider?.shutdown();
      await owner.shutdown();
      await rm(stateRoot, { recursive: true, force: true });
    }
  });
});
