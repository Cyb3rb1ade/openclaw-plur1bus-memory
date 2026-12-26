#!/usr/bin/env node

import { resolve } from "node:path";

import {
  buildCodeIndexForWorkspace,
  saveCodeIndex,
} from "../lib/code-index/workspace-indexer.js";
import { formatCodeContextBlock, searchCodeIndex } from "../lib/code-index/query.js";
import { parseScriptArgs, positiveInteger } from "./lib/cli-args.mjs";
import { isMain } from "./lib/is-main.mjs";

function usage() {
  return [
    "Usage: node scripts/build-code-index.mjs [workspaceDir] [--include-tests] [--query <text>] [--query-limit <n>]",
    "",
    "Builds .plur1bus/code-index.json from JS/TS source files.",
  ].join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseScriptArgs(argv, {
    "include-tests": { type: "boolean" }, query: { type: "string" }, "query-limit": { type: "string" }, help: { type: "boolean", short: "h" },
  }, { positionals: 1 });
  const limit = positiveInteger(values["query-limit"], "--query-limit") ?? 1;
  if (values.help) {
    console.log(usage());
    return 0;
  }
  const { query } = values;
  const rootDir = resolve(positionals[0] ?? process.cwd());
  const index = await buildCodeIndexForWorkspace(rootDir, {
    includeTests: values["include-tests"] === true,
  });
  saveCodeIndex(rootDir, index);
  console.log(`code-index files=${index.files.length} symbols=${index.symbols.length} edges=${index.edges.length} chunks=${index.chunks.length}`);
  if (query) {
    const results = searchCodeIndex(index, query, { limit });
    console.log(`code-index query="${query.replace(/"/g, '\\"')}" results=${results.length}`);
    console.log(formatCodeContextBlock(results, { query }));
  }
  return 0;
}

if (isMain(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    console.error(`[plur1bus-code-index] ${err.message}`);
    process.exitCode = 1;
  });
}
