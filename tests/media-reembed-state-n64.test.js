/** N64-C-3 and N64-C-4: lists of a media re-embedding that survive a power loss, and the way back after a later run was discarded. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { sep } from "node:path";
import { after, afterEach, describe, it } from "node:test";

import { buildEnv } from "./helpers/media-switch-env.js";
import { readReembedStatus } from "../lib/media/reembed-status.js";

const original = { openSync: fs.openSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };

describe("media re-embedding state", () => {
  const envs = [];
  afterEach(() => { Object.assign(fs, original); syncBuiltinESMExports(); });
  after(async () => { for (const env of envs) await env.cleanup(); });
  const make = async (options) => { const env = await buildEnv(options); envs.push(env); return env; };
  const read = (env) => readReembedStatus({
    baseDbPath: env.base, builtEpoch: env.space.builtEpoch(), builtRoom: env.space.builtRoom(), sealed: env.space.sealed(), targets: ["media-new"],
  });

  it("N64-C-3: the lists of rows that stay behind are on the disk before their name is", async () => {
    const env = await make({ answer: (input) => (Buffer.from(input.bytes).includes("jpeg-2") ? { ok: false, code: "http-400" } : { ok: true }) });
    await env.put(1);
    await env.put(2);
    await env.putBig(3);
    const paths = new Map();
    const flushed = new Set();
    const lists = [];
    fs.openSync = (path, ...rest) => { const fd = original.openSync(path, ...rest); paths.set(fd, String(path)); return fd; };
    fs.fsyncSync = (fd) => { flushed.add(paths.get(fd)); return original.fsyncSync(fd); };
    fs.renameSync = (from, to) => {
      const folder = ["exclusions", "stranded"].find((name) => String(to).includes(`${sep}${name}${sep}`));
      if (folder) lists.push([folder, flushed.has(String(from))]);
      return original.renameSync(from, to);
    };
    syncBuiltinESMExports();
    const planned = await env.ready();
    await env.runtime.switch({ id: planned.id, token: await env.runToken(planned.id) });
    assert.deepEqual(lists, [["exclusions", true], ["stranded", true]]);
  });

  it("N64-C-4: once a later run is discarded, the card offers the way back and the discard of the old generation again", async () => {
    const env = await make();
    await env.put(1);
    const first = await env.ready();
    await env.runtime.switch({ id: first.id, token: await env.runToken(first.id) });
    await env.restart();
    const offered = ({ latest }) => [latest.id, latest.can.plan, latest.can.switchback, latest.can.rollback, latest.can.discardPrevious, latest.can.discardTarget];
    const settled = [first.id, true, true, true, true, false];
    assert.deepEqual(offered(read(env)), settled);

    const second = await env.plan("media-old");
    await env.runtime.cancel({ id: second.id });
    assert.deepEqual(offered(read(env)), [second.id, true, false, false, false, true], "its target comes first");
    await env.runtime.discard({ id: second.id, scope: "target" });
    const status = read(env);
    assert.deepEqual(offered(status), settled);
    assert.deepEqual(status.history.map(({ id }) => id), [second.id, first.id], "the card shows all but the last as history");
    assert.equal((await env.runtime.switchback({ id: status.latest.id, acknowledgeLostWrites: true })).code, "reembed_rolled_back");
  });
});
