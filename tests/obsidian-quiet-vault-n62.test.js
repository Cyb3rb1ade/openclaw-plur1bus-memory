// N62-G-3 and N62-G-4: the bridge leaves an unchanged vault alone and keeps no copies of note text.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";

import { createObsidianBridgeService } from "../lib/obsidian-bridge.js";
import { handleObsidianBridgeCommand, runVaultDoctorAsync } from "../lib/obsidian-control-room.js";
import { confirmedObsidianPolicy } from "./helpers/obsidian-mutation-policy.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const AGENT = "agent-a", IDENTITY = "workspace:v1:team", STATE = ".adaptive-learning/obsidian-bridge";
const START = Date.UTC(2026, 11, 24, 10);

function fixture() {
  const vault = makeTempDir("quiet-vault-"), baseDbPath = makeTempDir("quiet-db-");
  const config = { enabled: true, mode: "apply", dryRun: false, allowWrite: true, vaultPath: vault,
    workspaces: [{ workspace_id: "team", agent_id: AGENT, path: vault }] };
  const policy = command => confirmedObsidianPolicy({ baseDbPath, agentId: AGENT, workspaceIdentity: IDENTITY, command });
  const rows = [{ id: "00000000-0000-4000-8000-000000000001", text: "Mag Tee", summary: "Mag Tee", category: "fact", scope: "agent-private", createdAt: 1, agentId: AGENT }];
  const service = createObsidianBridgeService(config, { baseDbPath, logger: { info() {}, warn() {}, debug() {} },
    loadLanceDbRecords: async () => rows, mutationPolicyForWorkspace: () => policy(["dashboards", "build"]) });
  const files = () => Object.fromEntries(readdirSync(vault, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).map(path => [path.slice(vault.length + 1), statSync(path).ino + ":" + readFileSync(path, "utf8")]));
  const memoryCtx = { agentId: AGENT, workspaceIdentity: IDENTITY, workspaceId: IDENTITY, workspaceDir: vault, userId: "42", userPrincipal: "42", chatKind: "private" };
  const command = tokens => handleObsidianBridgeCommand(tokens, { config, workspaceDir: vault, baseDbPath, memoryCtx, vaultConfirmed: true,
    pluginConfig: { baseDbPath, security: { allowedUserIds: ["42"] } }, commandCtx: { agentId: AGENT, senderId: "42", userId: "42", chatKind: "private" } });
  return { vault, config, service, files, command, policy, dashboard: name => readFileSync(join(vault, "plur1bus/dashboards", name), "utf8") };
}

test("a dashboard run without a change writes no file, a change writes only its dashboards", async () => {
  mock.timers.enable({ apis: ["Date"], now: START });
  try {
    const f = fixture();
    await f.service.rebuildDashboards();
    const first = f.files();
    assert.match(f.dashboard("tasks.md"), /: 2026-12-24 10:00 \|/);
    for (const minutes of [5, 10]) {
      mock.timers.setTime(START + minutes * 60_000);
      await f.service.rebuildDashboards();
      assert.deepEqual(f.files(), first, `after ${minutes} minutes`);
    }
    const records = join(f.vault, "plur1bus/records/projects");
    mkdirSync(records, { recursive: true });
    writeFileSync(join(records, "garten.md"), "---\nplur1bus_type: project\nplur1bus_id: garten\nstatus: open\n---\n\n# Garten\n");
    await f.service.rebuildDashboards();
    assert.match(f.dashboard("projects.md"), /: 2026-12-24 10:10 \|[^]*Garten/i);
    assert.match(f.dashboard("tasks.md"), /: 2026-12-24 10:00 \|/);
  } finally {
    mock.timers.reset();
  }
});

test("the command always renews the time", async () => {
  mock.timers.enable({ apis: ["Date"], now: START });
  try {
    const f = fixture();
    await f.command(["dashboards", "build"]);
    assert.match(f.dashboard("tasks.md"), /: 2026-12-24 10:00 \|/);
    mock.timers.setTime(START + 60_000);
    const { text } = await f.command(["dashboards", "build"]);
    assert.match(f.dashboard("tasks.md"), /: 2026-12-24 10:01 \|/, text);
  } finally {
    mock.timers.reset();
  }
});

test("the vault keeps no copy of note text and no growing log", async () => {
  const f = fixture();
  const note = join(f.vault, "a.md");
  for (let i = 0; i < 5; i++) {
    writeFileSync(note, `# Tagebuch\n\nGeheimwort-4711 Fassung ${i}\n`);
    const [{ actions }] = await f.service.syncOnce({ queueOnly: true });
    assert.deepEqual(actions.map(a => [a.action, a.path]), [["obsidian_candidate_queued", "a.md"]]);
  }
  const card = "---\nplur1bus_type: memory_card\nworkspace_id: team\nagent_id: agent-a\ncategory: fact\nimportance: 0.5\nscope: workspace\nsource_kind: obsidian\nsync_status: draft\n---\n\nGeheimwort-4711\n";
  mkdirSync(join(f.vault, "memory/cards"), { recursive: true });
  writeFileSync(join(f.vault, "memory/cards/k.md"), card);
  await f.service.syncOnce({ queueOnly: true });
  rmSync(note);
  rmSync(join(f.vault, "memory"), { recursive: true });
  await f.service.syncOnce({ queueOnly: true });
  assert.deepEqual(readdirSync(join(f.vault, STATE)).filter(name => name.endsWith(".jsonl")), []);
  assert.ok(!JSON.stringify(f.files()).includes("Geheimwort"));
});

test("old bridge logs stay as they are and the doctor names them", async () => {
  const f = fixture();
  mkdirSync(join(f.vault, STATE), { recursive: true });
  const old = ["candidates.jsonl", "sync-log.jsonl"].map(name => join(f.vault, STATE, name));
  for (const path of old) writeFileSync(path, "{\"excerpt\":\"alt\"}\n");
  writeFileSync(join(f.vault, "a.md"), "# Notiz\n\nText\n");
  await f.service.syncOnce({ queueOnly: true });
  for (const path of old) assert.equal(readFileSync(path, "utf8"), "{\"excerpt\":\"alt\"}\n");
  const named = async () => (await runVaultDoctorAsync(f.config, { agentId: AGENT, workspaceKey: IDENTITY, mutationPolicy: f.policy(["review", "prepare"]) }))
    .hygieneSuggestions.filter(entry => entry.code === "old_bridge_log").map(entry => entry.path);
  assert.deepEqual(await named(), [`${STATE}/candidates.jsonl`, `${STATE}/sync-log.jsonl`]);
  for (const path of old) rmSync(path);
  assert.deepEqual(await named(), []);
  assert.ok(existsSync(join(f.vault, STATE, "state.json")));
});
