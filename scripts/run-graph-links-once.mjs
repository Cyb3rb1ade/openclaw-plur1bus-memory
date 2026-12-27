#!/usr/bin/env node
// Graph links point to the memory notes, which only the Obsidian bridge of the
// running gateway keeps up to date. A run without them would drop those links,
// so this script writes nothing and says who does.
console.error([
  "Nothing written: the Obsidian bridge of the running gateway updates the graph links,",
  "at its start and, with obsidianBridge.watch, at every dashboard rebuild.",
  "It writes only with obsidianBridge.mode=apply, dryRun=false, allowWrite=true and a confirmed vault.",
].join("\n"));
process.exitCode = 1;
