import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { prepareReviewBundle } from "../lib/obsidian-control-room.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const NOW_S = Math.floor(Date.now() / 1000);

function note(vault, rel, body, ageSeconds) {
  const abs = join(vault, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, body, "utf8");
  const t = NOW_S - ageSeconds;
  utimesSync(abs, t, t);
}

describe("7.26.0 morning review input crowding", () => {
  let dir;
  beforeEach(() => { dir = makeTempDir("mr-crowd-"); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("500 fresh mirror notes plus 5 user notes yield exactly 5 note inputs", async () => {
    // User notes are old; mirror notes are written just now and win an mtime ranking.
    for (let i = 0; i < 5; i++) {
      note(dir, `Projekte/notiz-${i}.md`, `# Notiz ${i}\n\nEin echter Gedanke Nummer ${i} zum Projekt.\n`, 86_400 * (10 + i));
    }
    for (let i = 0; i < 500; i++) {
      note(dir, `plur1bus/memories/mem-${i}.md`, `---\nmemory_id: mem-${i}\n---\nSpiegel ${i}\n`, 1);
    }
    const mutationPolicy = confirmedObsidianPolicy({ baseDbPath: dir, workspaceIdentity: "workspace:v1:main", agentId: "main" });
    const result = await prepareReviewBundle(
      { vaultPath: dir, mode: "apply", allowWrite: true, dryRun: false, maxItems: 200 },
      { agentId: "main", workspaceKey: "main", bundleId: `rb-${randomUUID()}`, mutationPolicy, reviewProfiles: ["standard"] },
    );
    const imports = (result.items || []).filter((item) => item.type === "note_import_candidate");
    assert.equal(imports.length, 5, `inputs: ${JSON.stringify((result.items || []).map((i) => [i.type, i.target]).slice(0, 8))}`);
    assert.ok(imports.every((item) => String(item.target).startsWith("Projekte/")));
  });
});
