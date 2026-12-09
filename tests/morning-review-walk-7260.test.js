import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  readMarkdownFilesAsync,
  runMaintenanceLight,
  runMaintenanceLightAsync,
} from "../lib/obsidian-control-room.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const NOW_S = Math.floor(Date.now() / 1000);

function note(vault, rel, body, ageSeconds) {
  const abs = join(vault, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, body, "utf8");
  const t = NOW_S - ageSeconds;
  utimesSync(abs, t, t);
}

function seedVault(vault, { mirrors = 500, userNotes = 5 } = {}) {
  // User notes are old; mirror notes are written "just now" and would win an mtime ranking.
  for (let i = 0; i < userNotes; i++) {
    note(vault, `Projekte/notiz-${i}.md`, `# Notiz ${i}\n\nEin echter Gedanke Nummer ${i} zum Projekt.\n`, 86_400 * (10 + i));
  }
  for (let i = 0; i < mirrors; i++) {
    note(vault, `plur1bus/memories/mem-${i}.md`, `---\nmemory_id: mem-${i}\n---\nSpiegel ${i}\n`, 1);
  }
}

describe("7.26.0 morning review vault walk", () => {
  let dir;
  beforeEach(() => { dir = makeTempDir("mr-walk-"); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("excludes the configured (nested) review root by relative path, not by bare name", async () => {
    note(dir, "Archiv/plur1bus/eigene-notiz.md", "# Eigene\n\nLiegt in einem Nutzerordner namens plur1bus.\n", 86_400 * 3);
    note(dir, "Review/plur1bus/memories/m.md", "---\nmemory_id: m\n---\nSpiegel\n", 1);
    const files = await readMarkdownFilesAsync(dir, { excludedRelDirs: ["Review/plur1bus"] });
    assert.deepEqual(files.map((f) => f.rel), ["Archiv/plur1bus/eigene-notiz.md"]);
  });

  it("async walk matches the order and cut of the sync light maintenance", async () => {
    seedVault(dir, { mirrors: 30, userNotes: 3 });
    const cfg = { vaultPath: dir, mode: "augment", maxItems: 10 };
    const sync = runMaintenanceLight(cfg, { createLayout: false });
    const asyncResult = await runMaintenanceLightAsync(cfg, { createLayout: false });
    assert.deepEqual(asyncResult.findings, sync.findings);
    assert.deepEqual(asyncResult.actions, sync.actions);
  });

  it("walk gives the event loop back while it works", async () => {
    for (let i = 0; i < 400; i++) note(dir, `a/n-${i}.md`, `# ${i}\n`, i + 5);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 0);
    try {
      const files = await readMarkdownFilesAsync(dir, { maxItems: 400 });
      assert.equal(files.length, 400);
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks >= 3, `timer fired ${ticks} times during the walk`);
  });
});
