import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (rel) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), "utf8");

/** Returns the object-literal argument text of every buildMaintenanceNudges({...}) call. */
function callArguments(source) {
  const out = [];
  const marker = "buildMaintenanceNudges({";
  let at = source.indexOf(marker);
  while (at !== -1) {
    const start = at + marker.length;
    let depth = 1;
    let i = start;
    while (i < source.length && depth > 0) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") depth -= 1;
      i += 1;
    }
    out.push(source.slice(start, i - 1));
    at = source.indexOf(marker, i);
  }
  return out;
}

describe("knowledge-update reminder wiring", () => {
  for (const rel of ["engine/recall/assemble-prompt-context.js", "engine/recall/minimal-maintenance.js"]) {
    it(`${rel} passes the knowledge switch under the name the helper reads`, () => {
      const calls = callArguments(read(rel));
      assert.ok(calls.length > 0, `expected a buildMaintenanceNudges call in ${rel}`);
      for (const args of calls) {
        assert.match(args, /\bschicht15Enabled\b/, "buildMaintenanceNudges reads schicht15Enabled");
        assert.doesNotMatch(args, /^\s*schicht15On\s*,/m, "a bare schicht15On key is ignored by the helper");
      }
    });
  }

  it("the helper still destructures schicht15Enabled", () => {
    assert.match(read("engine/commands/command-helpers.js"), /function buildMaintenanceNudges\(\{[^}]*\bschicht15Enabled\b/);
  });
});
