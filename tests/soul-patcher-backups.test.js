import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchSoulMd } from "../lib/install/soul-patcher.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function backupNames(dir) {
  return readdirSync(dir).filter((name) => name.startsWith("SOUL.MD.bak-plur1bus-soul-"));
}

describe("soul patcher backups", () => {
  it("prunes old SOUL.MD backups to the configured limit", () => {
    const dir = makeTempDir("plur1bus-soul-backups-");

    try {
      const target = join(dir, "SOUL.MD");
      writeFileSync(target, "Existing SOUL text\n", "utf8");
      for (let i = 0; i < 4; i++) {
        writeFileSync(`${target}.bak-plur1bus-soul-${1000 + i}`, `old backup ${i}`, "utf8");
      }

      const mutationPolicy = confirmedObsidianPolicy({
        baseDbPath: dir,
        command: ["soul", "patch"],
      });
      const result = patchSoulMd(target, { maxBackups: 2, mutationPolicy });

      assert.strictEqual(result.ok, true);
      assert.ok(backupNames(dir).length <= 2, `expected <=2 backups, got ${backupNames(dir).length}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("N49-5-3 avoid choosing between distinct soul files", t => {
  const dir = makeTempDir("soul-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["soul", "patch"] });
  const active = join(dir, "SOUL.md"), legacy = join(dir, "SOUL.MD");
  writeFileSync(active, "active");
  writeFileSync(legacy, "legacy");
  if (readFileSync(active, "utf8") === "legacy") return t.skip("case insensitive filesystem");
  const result = patchSoulMd(legacy, { mutationPolicy });
  assert.equal(result.ok, false);
  assert.equal(readFileSync(active, "utf8"), "active");
  assert.equal(readFileSync(legacy, "utf8"), "legacy");
});

it("N49-5-5 CRLF conversion alone preserves an existing block byte for byte", () => {
  const dir = makeTempDir("soul-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["soul", "patch"] });
  const target = join(dir, "SOUL.MD");
  assert.equal(patchSoulMd(target, { mutationPolicy }).changed, true);
  const crlf = readFileSync(target, "utf8").replace(/\r?\n/g, "\r\n");
  writeFileSync(target, crlf);
  const result = patchSoulMd(target, { mutationPolicy });
  assert.ok(result.ok && !result.changed);
  assert.equal(readFileSync(target, "utf8"), crlf);
  writeFileSync(target, crlf.replace("Auto-Recall", "Manual Recall"));
  assert.equal(patchSoulMd(target, { mutationPolicy }).ok, false);
});

for (const name of ["SOUL.md", "SOUL.MD"]) it("N50-5-5 patch an existing empty file without creation " + name, () => {
  const dir = makeTempDir("soul-");
  const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, command: ["soul", "patch"] });
  const target = join(dir, name);
  const run = () => patchSoulMd(target, { mutationPolicy, createIfMissing: false });
  assert.equal(run().changed, false);
  writeFileSync(target, "");
  assert.equal(run().changed, true);
  assert.match(readFileSync(target, "utf8"), /plur1bus:soul:start/);
});
