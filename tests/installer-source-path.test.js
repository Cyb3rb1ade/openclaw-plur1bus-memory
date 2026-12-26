/** N58-B-1: where the installer lies, and a helper that answers nothing, must never cost the plugin entry. */
import assert from "node:assert/strict";
import { symlinkSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";

import { fixture, installerTest, mainOnly, pluginId } from "./helpers/installer-fixture.js";

const config = {
  embedding: { provider: "openai", apiKey: "k", model: "text-embedding-3-large", dimensions: 3072 },
  security: { allowedUserIds: ["1"] },
};
const installed = { ...mainOnly, plugins: { slots: { memory: pluginId }, entries: { [pluginId]: { enabled: true, config } } } };

installerTest("N58-B-1: started behind a link with spaces and umlauts the installer keeps the entry", (t) => {
  const f = fixture(t, installed);
  const from = path.join(f.dir, "Quelle für alle");
  symlinkSync(f.source, from, "dir");
  const { status, output } = f.run(["--accept-defaults"], { from });
  assert.equal(status, 0, output);
  assert.match(output, /Bestehende PLUR1BUS-Installation erkannt/);
  const entry = f.config().plugins.entries[pluginId];
  assert.deepEqual(entry.config.embedding, config.embedding);
  assert.deepEqual(entry.config.security.allowedUserIds, config.security.allowedUserIds);
});

for (const [name, command, answer] of [
  ["nothing", "", ""],
  ["null for the new entry", "complete-plugin-entry", "null"],
  ["an entry without settings", "complete-plugin-entry", '{"enabled":true}'],
  ["no agents", "describe-agents", "[]"],
]) installerTest(`N58-B-1: a helper that answers ${name} with exit code 0 changes nothing`, (t) => {
  const f = fixture(t, installed);
  const helper = path.join(f.source, "scripts/lib/installer-config.mjs");
  const real = readFileSync(helper, "utf8");
  // Only the named command answers wrongly, none means all of them.
  writeFileSync(helper, `if (${JSON.stringify(command)} && process.argv[2] !== ${JSON.stringify(command)}) await import("./real.mjs").then((m) => m.run());
else process.stdout.write(${JSON.stringify(answer)});\n`);
  writeFileSync(path.join(f.source, "scripts/lib/real.mjs"), real.replace("if (isMain(import.meta.url)) {", "export async function run() {"));
  const before = readFileSync(f.configPath, "utf8");
  const { status, output } = f.run(["--accept-defaults"]);
  assert.equal(status, 1, output);
  assert.match(output, /kein brauchbares Ergebnis geliefert/);
  assert.equal(readFileSync(f.configPath, "utf8"), before);
  assert.equal(existsSync(path.join(f.state, "state/plur1bus-install-log.jsonl")), false);
});
