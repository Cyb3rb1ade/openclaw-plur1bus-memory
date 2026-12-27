import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createObsidianBridgeService, doctorObsidianBridge, scanWorkspace } from "../lib/obsidian-bridge.js";
import { prepareReviewBundle } from "../lib/obsidian-control-room.js";
import { dataviewTableBlock } from "../lib/obsidian/dataview-generator.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const STATE = ".adaptive-learning/obsidian-bridge";

function fixture(reviewRoot, extra = {}) {
  const vault = makeTempDir("review-root-vault-"), baseDbPath = makeTempDir("review-root-db-");
  const write = (rel, text) => {
    mkdirSync(dirname(join(vault, rel)), { recursive: true });
    writeFileSync(join(vault, rel), text);
  };
  const config = {
    enabled: true, mode: "apply", dryRun: false, allowWrite: true, reviewRoot, ...extra,
    workspaces: [{ workspace_id: "team", agent_id: "main", path: vault }],
  };
  const mutationPolicy = (command, options) => parseObsidianCommandPlan(command, {
    ...options, memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:team", workspaceId: "workspace:v1:team" },
    baseDbPath, mode: "apply", dryRun: false, allowWrite: true, vaultConfirmed: true,
  }).mutationPolicy;
  const service = createObsidianBridgeService(config, {
    baseDbPath, logger: { info() {}, warn() {}, debug() {} },
    loadLanceDbRecords: async () => [1, 2].map(i => ({
      id: "00000000-0000-4000-8000-00000000000" + i, text: "Erinnerung " + i, category: "fact", scope: "agent-private",
      agentId: "main", storedBy: "main", createdAt: 1700000000000 + i,
    })),
    mutationPolicyForWorkspace: (_workspace, { dashboardService } = {}) => mutationPolicy(["dashboards", "build"], { dashboardService }),
  });
  const queued = [];
  const { syncOnce } = service;
  service.syncOnce = async options => {
    const results = await syncOnce(options);
    for (const { actions } of results) queued.push(...actions.filter(a => a.action === "obsidian_candidate_queued").map(a => a.path));
    return results;
  };
  return {
    vault, config, write, service,
    prepare: () => prepareReviewBundle({ ...config, vaultPath: vault }, {
      agentId: "main", workspaceKey: "workspace:v1:team", mutationPolicy: mutationPolicy(["review", "prepare"]),
    }),
    candidates: () => queued.toSorted(),
  };
}

for (const reviewRoot of ["plur1bus", "Review", "Notizen/Review/", "Notizen\\Review", "."]) {
  test("N55-F-2 the bridge never queues its own output below " + reviewRoot, async () => {
    const f = fixture(reviewRoot);
    f.write("note.md", "# Notiz\n\nEin Satz.\n");
    f.write("Reviewer/note.md", "# Notiz\n\nNoch ein Satz.\n");
    // In a vault root the personal README stays a source.
    if (reviewRoot === ".") f.write("README.md", "# Mein Vault\n\nPersönlicher Text.\n");
    await f.prepare();
    await f.service.rebuildDashboards();
    await f.service.syncOnce({ queueOnly: true });
    const root = reviewRoot.replaceAll("\\", "/");
    assert.ok(existsSync(join(f.vault, root, "memories")), "the output exists");
    assert.ok(existsSync(join(f.vault, root, "commands.md")), "the command reference exists");
    assert.deepEqual(f.candidates(), ["Reviewer/note.md", ...(reviewRoot === "." ? ["README.md"] : []), "note.md"].sort());
  });
}

test("N55-F-2 a generated README in the vault root is output, not a source", async () => {
  const f = fixture(".");
  f.write("note.md", "# Notiz\n\nEin Satz.\n");
  await f.prepare();
  assert.match(readFileSync(join(f.vault, "README.md"), "utf8"), /PLUR1BUS/);
  await f.service.syncOnce({ queueOnly: true });
  assert.deepEqual(f.candidates(), ["note.md"]);
});

test("N55-F-2 custom ignore globs do not bring the output back", async () => {
  const f = fixture("Review", { ignoreGlobs: ["Privat/**"] });
  f.write("note.md", "# Notiz\n\nEin Satz.\n");
  f.write("Privat/note.md", "# Privat\n\nEin Satz.\n");
  await f.service.rebuildDashboards();
  await f.service.syncOnce({ queueOnly: true });
  assert.deepEqual(f.candidates(), ["note.md"]);
});

test("N55-F-2 a review root above the cards keeps cards and decisions", () => {
  const f = fixture("memory");
  for (const rel of ["memory/cards/a.md", "memory/KNOWLEDGE.md", "memory/daily/b.md", "memory/dashboards/c.md"]) f.write(rel, "Text\n");
  const [workspace] = f.config.workspaces;
  const { files } = scanWorkspace({ path: workspace.path, workspaceId: "team", agentId: "main" }, { reviewRoot: "memory" });
  assert.deepEqual(files.map(file => file.relPath).sort(), ["memory/KNOWLEDGE.md", "memory/cards/a.md", "memory/daily/b.md"]);
});

test("N55-F-2 entries recorded by an older version are neither deletions nor orphans", async () => {
  for (const reviewRoot of ["Review", "."]) {
    const f = fixture(reviewRoot);
    f.write("note.md", "# Notiz\n\nEin Satz.\n");
    f.write("gone.md", "# Weg\n\nEin Satz.\n");
    await f.service.rebuildDashboards();
    await f.service.syncOnce({ queueOnly: true });
    const statePath = join(f.vault, STATE, "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const own = [join(reviewRoot, "commands.md"), join(reviewRoot, "dashboards/tasks.md")];
    for (const rel of own) state.files[rel] = { kind: "note", contentHash: "old", mtimeMs: 1, size: 1, syncStatus: "candidate_queued" };
    writeFileSync(statePath, JSON.stringify(state));
    rmSync(join(f.vault, "gone.md"));
    const [{ actions }] = await f.service.syncOnce({ queueOnly: true });
    // A real deletion is still reported.
    assert.deepEqual(actions.map(a => [a.action, a.path]), [["approval_required_tombstone", "gone.md"]], reviewRoot);
    const { reports: [report] } = await doctorObsidianBridge(f.config);
    assert.deepEqual(report.issues.filter(i => i.code === "db_orphan").map(i => i.path), ["gone.md"], reviewRoot);
  }
});

test("N55-F-4 the Dataview source names the folder relative to the vault", () => {
  for (const [reviewRoot, source] of [
    [undefined, "plur1bus/records/tasks"], ["plur1bus/", "plur1bus/records/tasks"], [".", "records/tasks"],
    ["Notizen\\Review", "Notizen/Review/records/tasks"],
  ]) {
    assert.ok(dataviewTableBlock({ collection: "tasks", type: "task", reviewRoot }).includes(`\nFROM "${source}"\n`), String(reviewRoot));
  }
});
