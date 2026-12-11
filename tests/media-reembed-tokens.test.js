/**
 * The one-time discard token of the media re-embedding (B1-13b, design 5.5): `lib/media/reembed-tokens.js`. No Lance, no gateway.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createMigrationConfirmation } from "../lib/reembedding/confirmation.js";
import { DISCARD_TOKEN_TTL_MS, checkDiscardToken, consumeDiscardToken, discardBinding, discardPlanDigest, issueDiscardToken, removeConfirmationFiles } from "../lib/media/reembed-tokens.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const record = { id: "media-1", planDigest: `sha256:${"a".repeat(64)}` };

describe("media discard token", () => {
  it("is bound to the plan digest with a purpose suffix, stored as a hash only, readable by the owner only", () => {
    const stateRoot = makeTempDir("media-token-");
    const issued = issueDiscardToken({ stateRoot, record, now: () => 1_000 });
    assert.match(issued.token, /^reemb_v1_/);
    assert.equal(issued.expiresAt, 1_000 + DISCARD_TOKEN_TTL_MS);
    assert.notEqual(discardPlanDigest(record), record.planDigest);
    const path = join(stateRoot, "confirmations", "media-1.discard-previous.json");
    assert.ok(existsSync(path));
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o077, 0);
    assert.ok(!JSON.stringify(require_text(path)).includes(issued.token), "only the hash is on disk");
  });

  it("works once and expires with the injected clock", () => {
    const stateRoot = makeTempDir("media-token-");
    const issued = issueDiscardToken({ stateRoot, record, now: () => 1_000 });
    assert.deepEqual(checkDiscardToken({ stateRoot, record, token: issued.token, now: () => 1_000 + DISCARD_TOKEN_TTL_MS - 1 }), { ok: true });
    assert.deepEqual(checkDiscardToken({ stateRoot, record, token: issued.token, now: () => 1_000 + DISCARD_TOKEN_TTL_MS }), { ok: false, code: "token_expired" });
    assert.deepEqual(consumeDiscardToken({ stateRoot, record, token: issued.token, now: () => 2_000 }), { ok: true });
    assert.deepEqual(consumeDiscardToken({ stateRoot, record, token: issued.token, now: () => 2_001 }), { ok: false, code: "invalid_token" }, "a second use fails");
  });

  it("a run token of the plan and a token of another migration or of an older issue is invalid for a discard", () => {
    const stateRoot = makeTempDir("media-token-");
    const run = createMigrationConfirmation({ planDigest: record.planDigest, expiresAt: 10_000_000 });
    const first = issueDiscardToken({ stateRoot, record, now: () => 1_000 });
    assert.equal(checkDiscardToken({ stateRoot, record, token: run.token, now: () => 2_000 }).code, "invalid_token");
    assert.equal(checkDiscardToken({ stateRoot, record: { ...record, id: "media-2" }, token: first.token, now: () => 2_000 }).code, "invalid_token");
    const second = issueDiscardToken({ stateRoot, record, now: () => 3_000 });
    assert.equal(checkDiscardToken({ stateRoot, record, token: first.token, now: () => 3_001 }).code, "invalid_token", "a new issue replaces the old token");
    assert.equal(checkDiscardToken({ stateRoot, record, token: second.token, now: () => 3_001 }).ok, true);
    assert.equal(removeConfirmationFiles({ stateRoot, id: "media-1" }), 1);
    assert.equal(checkDiscardToken({ stateRoot, record, token: second.token, now: () => 3_002 }).code, "invalid_token");
    assert.throws(() => issueDiscardToken({ stateRoot, record: { ...record, id: "../x" }, now: () => 1 }), TypeError);
  });
});

function require_text(path) {
  // the file holds the hash and the digest only
  return JSON.parse(readFileSync(path, "utf8"));
}

it("a token bound to a scope and generations fails for any other binding and stays usable for its own", () => {
  const stateRoot = makeTempDir("discard-bound-");
  const record = { id: "media-1", planDigest: "sha256:abc" };
  const issued = issueDiscardToken({ stateRoot, record, binding: discardBinding("previous", ["g1"]), now: () => 1_000 });
  for (const other of [discardBinding("holder", ["g1"]), discardBinding("previous", ["g1", "g2"]), undefined]) {
    assert.equal(checkDiscardToken({ stateRoot, record, token: issued.token, binding: other, now: () => 2_000 }).code, "invalid_token");
  }
  assert.equal(discardBinding("holder", ["b", "a"]), discardBinding("holder", ["a", "b"]), "the order of the generations does not matter");
  assert.deepEqual(consumeDiscardToken({ stateRoot, record, token: issued.token, binding: discardBinding("previous", ["g1"]), now: () => 2_000 }), { ok: true });
});
