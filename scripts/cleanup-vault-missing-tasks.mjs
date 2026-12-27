#!/usr/bin/env node
/**
 * cleanup-vault-missing-tasks.mjs
 *
 * Löscht erledigte "missing-<field>-<id>.md"-Aufgaben aus allen Obsidian-
 * Workspaces: Die Quelle hat das Feld inzwischen, oder es gibt sie nicht mehr.
 * Lässt sich eine Aufgabe keiner Quelle eindeutig zuordnen, bleibt sie liegen.
 *
 * Läuft idempotent. Exit 1, wenn ein genannter Vault fehlt oder nicht lesbar
 * ist; die übrigen werden trotzdem bearbeitet.
 * Wird von apply-media-patch.sh beim Gateway-Start automatisch ausgeführt.
 */

import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { parseFrontmatter } from "../lib/obsidian/frontmatter.js";
import { missingFieldTasks } from "../lib/obsidian/maintenance-deep.js";
import { REQUIRED_RECORD_FIELDS, missingRecordField } from "../lib/obsidian/property-normalizer.js";
import { recordReferences } from "../lib/obsidian/record-schema.js";
import { canonicalVaultDir, canonicalVaultTarget } from "../lib/obsidian/safe-paths.js";
import { hostAgentId } from "../lib/featureModels.js";
import { openclawStateDir, readHostConfigFile } from "../lib/store-location.js";
import { parseScriptArgs } from "./lib/cli-args.mjs";
import { describeAgents } from "./lib/installer-config.mjs";

// Operator-local agent list. Keep personal names/IDs out of the public repo.
// Set PLUR1BUS_VAULTS as JSON or comma-separated agent IDs, e.g.:
//   PLUR1BUS_VAULTS='main,agent-a,agent-b'
function loadWorkspaces() {
  const env = process.env.PLUR1BUS_VAULTS;
  if (!env) return [];
  try {
    const parsed = JSON.parse(env);
    if (Array.isArray(parsed)) {
      return parsed.map(({ name, path }) => ({ name, path }));
    }
  } catch (_) {
    // not JSON, treat as comma-separated agent IDs
  }
  const stateDir = openclawStateDir();
  const agents = describeAgents({ stateDir, host: readHostConfigFile(stateDir, undefined, { agents: true, allowInclude: true }) });
  return env.split(",").map(id => id.trim()).filter(Boolean).map(id => {
    const agent = agents.find(entry => entry.id === hostAgentId(id));
    if (agent && !agent.workspace) return { name: id, problem: agent.problem };
    // An agent that is no longer configured may have left its folder.
    return { name: id, path: join(agent?.workspace ?? join(stateDir, `workspace-${id}`), "plur1bus") };
  });
}

/** Every source below records/, with its path as the maintenance run stores it. */
function readSources(root, recordsRoot) {
  const sources = [];
  for (const collection of readdirSync(recordsRoot, { withFileTypes: true })) {
    if (!collection.isDirectory() || collection.name === "tasks") continue;
    const dir = join(recordsRoot, collection.name);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const file = join(dir, entry.name);
      const { frontmatter } = parseFrontmatter(readFileSync(file, "utf8"));
      sources.push({ ...frontmatter, path: relative(root, file).replaceAll("\\", "/") });
    }
  }
  return sources;
}

/** Without a matching source, only the source path in the task itself proves that the source is gone. */
function sourceIsGone(root, file) {
  const { frontmatter: fm, invalidReferences } = parseFrontmatter(readFileSync(file, "utf8"));
  const refs = recordReferences(fm.sourceRefs, fm.source_refs);
  if (invalidReferences || fm.plur1bus_type !== "task" || refs.length !== 1 || !/^records\/[^/]+\/[^/]+\.md$/.test(refs[0])) return false;
  const source = canonicalVaultTarget(root, join(root, refs[0]));
  return Boolean(source) && !existsSync(source);
}

function cleanupWorkspace(wsName, wsPath) {
  const root = canonicalVaultDir(wsPath, wsPath);
  const recordsRoot = root && canonicalVaultDir(root, join(root, "records"));
  const tasksDir = recordsRoot && canonicalVaultDir(root, join(recordsRoot, "tasks"));
  if (!tasksDir) {
    console.log(`  [skip] ${wsName}: no tasks dir`);
    return { removed: 0, kept: 0 };
  }

  const owners = new Map(); // task name -> sources with the same name for this field
  for (const source of readSources(root, recordsRoot)) {
    for (const field of REQUIRED_RECORD_FIELDS) {
      for (const name of new Set(missingFieldTasks(source, field).map(task => task.name))) {
        owners.set(name, [...(owners.get(name) ?? []), { source, field }]);
      }
    }
  }

  let removed = 0;
  let kept = 0;
  for (const entry of readdirSync(tasksDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^missing-[^-]+-.+\.md$/.test(entry.name)) continue;
    const file = join(tasksDir, entry.name);
    const found = owners.get(entry.name) ?? [];
    try {
      const done = found.length === 1 ? !missingRecordField(found[0].source, found[0].field)
        : !found.length && sourceIsGone(root, file);
      if (done) unlinkSync(file);
      if (done) removed++;
      else kept++;
    } catch (err) {
      kept++;
      console.warn(`  [${wsName}]: one task was not checked (${err?.code || err?.name})`);
    }
  }
  return { removed, kept };
}

// It takes no arguments. Somebody who asks for a trial run must not get a real one.
parseScriptArgs(process.argv.slice(2), {});

console.log("PLUR1BUS vault cleanup — removing stale missing-* task findings\n");

let workspaces = [];
try {
  workspaces = loadWorkspaces();
} catch (err) {
  console.error(`The workspaces are unknown: ${err?.message || err}`);
  process.exitCode = 1;
}
let totalRemoved = 0;
let totalKept = 0;

for (const ws of workspaces) {
  if (!ws.path || !existsSync(ws.path)) {
    console.error(`  [skip] ${ws.name}: ${ws.problem ? `workspace unknown (${ws.problem})` : `path not found (${ws.path})`}`);
    process.exitCode = 1;
    continue;
  }
  let removed = 0, kept = 0;
  try {
    ({ removed, kept } = cleanupWorkspace(ws.name, ws.path));
  } catch (err) {
    // An unreadable source could still own a task. Change nothing here.
    console.warn(`  [skip] ${ws.name}: records not readable (${err?.code || err?.name})`);
    process.exitCode = 1;
    continue;
  }
  console.log(`  [${ws.name}]: removed=${removed} stale, kept=${kept} active`);
  totalRemoved += removed;
  totalKept += kept;
}

console.log(`\nDone — removed: ${totalRemoved}, active findings kept: ${totalKept}`);
