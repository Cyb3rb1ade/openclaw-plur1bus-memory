/**
 * Switching a media generation (B1-13b, design media-switch-design.md sections 2 and 4.5): `lib/media/reembed-switch.js`.
 * Real Lance backend, copy driver and state store, a fake media provider, temp directories only.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { AGENT, buildEnv, JPEG } from "./helpers/media-switch-env.js";
import { readRegister } from "../lib/media/generation-register.js";

describe("media switch", () => {
  const envs = [];
  after(async () => { for (const env of envs) await env.cleanup(); });
  const make = async (options) => { const env = await buildEnv(options); envs.push(env); return env; };

  async function seeded(options) {
    const env = await make(options);
    env.rows = { ok1: await env.put(1), ok2: await env.put(2), wav: await env.putWav(3), gone: await env.put(4), big: await env.putBig(5) };
    env.space.blobsFor(AGENT).remove(env.rows.gone.blobPath);
    return env;
  }

  it("T-S1: switches a ready migration, writes the register, seals the store and leaves the rows that stay behind in the old room", async () => {
    const env = await seeded();
    const planned = await env.ready();
    const token = await env.runToken(planned.id);
    const out = await env.runtime.switch({ id: planned.id, token });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.code, "reembed_switched");
    assert.equal(out.restartRequired, true);
    assert.equal(out.state, "completed");
    const reg = readRegister({ baseDbPath: env.base });
    assert.equal(reg.epoch, 1);
    assert.equal(reg.active.generation, `generation-${planned.id}`);
    assert.equal(reg.retained.length, 1);
    assert.equal(reg.retained[0].role, "previous");
    assert.equal(reg.retained[0].generation, "generation-active");
    assert.equal(reg.retained[0].strandedRows, 2);
    assert.deepEqual(env.sealed, ["switch"]);
    assert.equal(env.space.store.sealed(), true);
    await assert.rejects(env.space.writeMedium(AGENT, { row: { sourceMessageId: "m", index: 0, mediaSha256: "f".repeat(64), modality: "image", sessionKey: "agent:bernd:telegram:direct:42", origin: "dm", vector: [], mime: "image/jpeg" } }), /sealed|migration_switching/);
    // The gate was held for the freeze only and released; the worker was paused for the whole switch.
    assert.equal(env.gate.status().active, false);
    // A restart applies the new generation: the moved rows are in it, the ones that stay behind are not.
    await env.restart();
    assert.ok(await env.row(env.rows.ok1.id));
    assert.ok(await env.row(env.rows.wav.id));
    assert.equal(await env.row(env.rows.gone.id), null);
    assert.equal(await env.row(env.rows.big.id), null);
    const stranded = JSON.parse(readFileSync(join(env.base, "_media-reembedding", "media-space", "stranded", `${planned.id}.json`), "utf8"));
    assert.deepEqual(stranded.rows.map((row) => row.state).sort(), ["blob_missing", "too_large"]);
  });
});
