/** The agent folders of a store, shared by the maintenance scripts that cover all agents. */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { hostAgentId } from "../../lib/featureModels.js";
import { isSafeAgentId, safeAgentId } from "../../lib/sql-safety.js";

/**
 * Copies such as `main.bak-20260804` lie beside the agents. They come back by
 * name, so that the caller can report them, and do not end the run for the
 * agents after them.
 *
 * @param {string[]} names folders of a store
 * @returns {{agents: string[], skipped: string[]}} `skipped` are no agent IDs; the folders of the plugin are in neither
 */
export function sortAgentFolders(names) {
  // `_neo`, `_media` and `.plur1bus-shared` belong to the plugin.
  const own = names.filter((name) => !/^[._]/.test(name)).sort();
  return { agents: own.filter(isSafeAgentId), skipped: own.filter((name) => !isSafeAgentId(name)) };
}

/**
 * The folders of a store, sorted with `sortAgentFolders`.
 *
 * @param {string} base existing folder that holds `<agentId>/memories.lance`
 * @returns {{agents: string[], skipped: string[], withoutTable: string[], links: string[]}}
 *   `agents` have a memory table, `skipped` are folders whose name is no agent ID
 */
export function listAgentTables(base) {
  const entries = readdirSync(base, { withFileTypes: true });
  const { agents, skipped } = sortAgentFolders(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name));
  const hasTable = (name) => ["memories.lance", "memories"].some((table) => existsSync(join(base, name, table)));
  return {
    agents: agents.filter(hasTable),
    skipped,
    withoutTable: agents.filter((name) => !hasTable(name)),
    links: entries.filter((entry) => entry.isSymbolicLink()).map((entry) => entry.name).sort(),
  };
}

/**
 * The agents a script works on: those named on the command line, else all of the store.
 * Prints which folders are left out.
 *
 * @param {string[]} named
 * @param {string} base
 * @returns {string[]}
 */
export function agentsToProcess(named, base) {
  if (named.length > 0) return named.map((agent) => hostAgentId(safeAgentId(agent)));
  if (!existsSync(base)) return [];
  const { agents, skipped } = listAgentTables(base);
  if (skipped.length > 0) console.log(`Übersprungen, kein Agentenname: ${skipped.join(", ")}`);
  return agents;
}
