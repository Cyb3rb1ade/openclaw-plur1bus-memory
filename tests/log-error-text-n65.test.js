// N66-E-3: the text of an error can quote a line of a chat or name a path. It never reaches a log.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { emitEngineEvent } from "../engine/events.js";
import { dbg, setPluginLogger } from "../engine/runtime/debug-log.js";

const root = fileURLToPath(new URL("..", import.meta.url));

afterEach(() => setPluginLogger(null));

test("dbg describes an error and keeps a fixed code", () => {
  const lines = [];
  setPluginLogger({ debug: (line) => lines.push(line) });
  assert.throws(() => JSON.parse("my PIN is 4711"), (error) => { dbg(error); return true; });
  dbg("legacy_mood_owner_changed");
  dbg(undefined);
  assert.match(lines[0], /^\[plur1bus\]: SyntaxError textLen=\d+ sha=[0-9a-f]{12}$/);
  assert.equal(lines[1], "[plur1bus]: legacy_mood_owner_changed");
  assert.equal(lines.length, 3);
});

test("a failing event listener does not put its error text into the log", () => {
  const lines = [];
  emitEngineEvent({ events: { emit() { throw new Error("chat 4711 is gone"); } }, logger: { debug: (line) => lines.push(line) } }, "recall.completed", {});
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /4711/);
});

test("no log call in the code prints the plain text of an error", () => {
  const files = ["engine", "lib", "adapter"].flatMap((folder) => readdirSync(join(root, folder), { recursive: true })
    .filter((name) => /\.m?js$/.test(name)).map((name) => join(folder, name)));
  const plain = /(?:logger|console)(?:\?)?\.(?:debug|info|warn|error)(?:\?\.)?\((?:(?!describe|redact).)*(?:(?:e|err|error|Err|Error)\??\.(?:message|stack)\b|String\(\w*(?:err|error|Err|Error)\))/;
  const found = files.flatMap((file) => readFileSync(join(root, file), "utf8").split("\n")
    .flatMap((line, i) => plain.test(line) ? [`${file}:${i + 1}`] : []));
  assert.ok(files.length > 200);
  assert.deepEqual(found, []);
});
