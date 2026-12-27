#!/usr/bin/env node
// The notes in a vault carry no vectors, so a run over them has nothing to
// compare. This script writes nothing and names the two ways that do.
console.error([
  "Nothing written: the notes in the vault carry no vectors to compare.",
  "The nightly job discover-semantic-links updates the link index from the store.",
  "For a single run use scripts/run-semantic-link-index-phase43c.mjs --apply (PLUR1BUS_WORKSPACES names the vault).",
].join("\n"));
process.exitCode = 1;
