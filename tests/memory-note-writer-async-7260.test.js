import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { makeTempDir } from "./helpers/temp-dir.js";

import { writeMemoryNotes, writeMemoryNotesAsync } from "../lib/obsidian/memory-note-writer.js";
import { parseObsidianCommandPlan } from "../lib/obsidian-mutation-policy.js";

const POLICY = parseObsidianCommandPlan(["review", "apply"], {
  memoryCtx: { agentId: "main", workspaceIdentity: "workspace:v1:main" },
  baseDbPath: "/store",
  mode: "apply",
  dryRun: false,
  allowWrite: true,
  vaultConfirmed: true,
  actionConfirmed: true,
}).mutationPolicy;

function record(n, text = `memory ${n}`) {
  return {
    id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`,
    text,
    summary: "",
    category: "fact",
    importance: 0.5,
    scope: "agent-private",
    agentId: "main",
    storedBy: "main",
    createdAt: 1_700_000_000_000 + n,
    status: "active",
  };
}

function snapshot(dir) {
  const memories = join(dir, "plur1bus", "memories");
  return Object.fromEntries(readdirSync(memories).sort().map((name) => [name, readFileSync(join(memories, name), "utf8")]));
}

test("async writer produces the same notes and counters as the sync writer", async () => {
  const syncVault = makeTempDir("plur1bus-mnw-sync-");
  const asyncVault = makeTempDir("plur1bus-mnw-async-");
  const rows = [...Array.from({ length: 60 }, (_, i) => record(i + 1)), { text: "no id" }];
  const options = { mutationPolicy: POLICY, maxPerRun: 1000 };
  const a = writeMemoryNotes({ vaultPath: syncVault }, rows, options);
  const b = await writeMemoryNotesAsync({ vaultPath: asyncVault }, rows, options);
  assert.deepEqual(b, a);
  assert.deepEqual(Object.keys(snapshot(asyncVault)), Object.keys(snapshot(syncVault)));
  // Second pass: unchanged notes are skipped, one changed note is rewritten.
  rows[3] = record(4, "memory four, reworded");
  const again = await writeMemoryNotesAsync({ vaultPath: asyncVault }, rows, options);
  assert.deepEqual(again, { written: 1, skipped: 60, errors: 0 });
});

test("async writer honours maxPerRun and the dry-run switch", async () => {
  const vault = makeTempDir("plur1bus-mnw-cap-");
  const rows = Array.from({ length: 10 }, (_, i) => record(i + 1));
  assert.deepEqual(await writeMemoryNotesAsync({ vaultPath: vault }, rows, { mutationPolicy: POLICY, maxPerRun: 3 }), { written: 3, skipped: 0, errors: 0 });
  const dry = await writeMemoryNotesAsync({ vaultPath: makeTempDir("plur1bus-mnw-dry-"), }, rows, { mutationPolicy: POLICY, dryRun: true, maxPerRun: 10 });
  assert.deepEqual(dry, { written: 0, skipped: 10, errors: 0 });
});

test("async writer gives the event loop back during a large batch", async () => {
  const vault = makeTempDir("plur1bus-mnw-yield-");
  const rows = Array.from({ length: 300 }, (_, i) => record(i + 1));
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 0);
  try {
    await writeMemoryNotesAsync({ vaultPath: vault }, rows, { mutationPolicy: POLICY, maxPerRun: 300 });
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 5, `timer fired ${ticks} times`);
});
for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  for (const quote of ["'", '"']) test("N36-4-1/2/4 O-36 keep quoted headers and manual additions " + writer.name + quote, async () => {
    const { writeFileSync } = await import("node:fs");
    const { archiveMemoryNotes, backfillMemoryNoteScope } = await import("../lib/obsidian/memory-note-writer.js");
    const cfg = { vaultPath: makeTempDir("mirror-") };
    const opts = { mutationPolicy: POLICY };
    const row = record(1);
    const file = join(cfg.vaultPath, "plur1bus/memories", row.id + ".md");
    assert.equal((await writer(cfg, [row], opts)).written, 1);
    const edited = readFileSync(file, "utf8")
      .replace(/^(plur1bus_type|content_hash|memory_id): (.+)$/gm, "$1: " + quote + "$2" + quote)
      .replace("memory" + quote + "\n", "memory" + quote + "\ntags:\n  - projekt\n");
    writeFileSync(file, edited);
    assert.deepEqual(await writer(cfg, [row], opts), { written: 0, skipped: 1, errors: 0 });
    assert.equal(readFileSync(file, "utf8"), edited);
    assert.equal((await writer(cfg, [record(1, "changed")], opts)).errors, 1);
    assert.equal(readFileSync(file, "utf8"), edited);
    assert.equal(backfillMemoryNoteScope(cfg, { ...opts, workspaceId: "team", dryRun: false }).updated, 1);
    assert.equal(readFileSync(file, "utf8"), edited.replace("agent_id: main\n", "agent_id: main\nworkspace_id: team\n"));
    assert.equal(archiveMemoryNotes(cfg, [row.id], { ...opts, archiveDir: makeTempDir("archive-") }).archived, 1);
  });

  test("N36-4-3 reject every colliding id even with identical content " + writer.name, async () => {
    const cfg = { vaultPath: makeTempDir("mirror-") };
    const opts = { mutationPolicy: POLICY };
    const rows = ["alpha-beta", "alpha----beta"].map(id => ({ ...record(1), id }));
    assert.deepEqual(await writer(cfg, rows, opts), { written: 0, skipped: 0, errors: 2, conflictIds: ["alpha-beta", "alpha----beta"] });
    assert.equal((await writer(cfg, [rows[0]], opts)).written, 1);
    const before = snapshot(cfg.vaultPath);
    for (const row of [rows[1], { ...rows[1], text: "other" }]) {
      assert.deepEqual(await writer(cfg, [row], opts), { written: 0, skipped: 0, errors: 1, conflictIds: ["alpha----beta"] });
      assert.deepEqual(snapshot(cfg.vaultPath), before);
    }
  });

  test("O-36 only a verified mirror or an exact legacy rendering can be replaced " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const cfg = { vaultPath: makeTempDir("mirror-") };
    const opts = { mutationPolicy: POLICY };
    const file = join(cfg.vaultPath, "plur1bus/memories", record(1).id + ".md");
    await writer(cfg, [record(1)], opts);
    const original = readFileSync(file, "utf8");
    const legacy = original.replace(/^mirror_hash: [^\n]+\n/m, "");
    for (const edited of [original + "Edit", legacy + "Edit", legacy.replace("category: fact", "custom: yes")]) {
      writeFileSync(file, edited);
      assert.equal((await writer(cfg, [record(1, "new")], opts)).errors, 1);
      assert.equal(readFileSync(file, "utf8"), edited);
    }
    writeFileSync(file, legacy);
    assert.equal((await writer(cfg, [record(1, "new")], opts)).written, 1);
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  test("N37-4-1 only a verified mirror can renew and retain graph links " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const { writeGraphLinks } = await import("../lib/obsidian/graph-link-writer.js");
    const { readMemoryNotes } = await import("../lib/obsidian/record-index.js");
    const cfg = { vaultPath: makeTempDir("mirror-"), graphLinks: { tiers: ["semantic"], includeSemantic: true } };
    const opts = { mutationPolicy: POLICY };
    const a = record(1), b = record(2), c = record(3);
    const file = join(cfg.vaultPath, "plur1bus/memories", a.id + ".md");
    await writer(cfg, [a, b, c], opts);
    const graph = target => writeGraphLinks(cfg, readMemoryNotes(cfg), {
      ...opts, linkIndex: { entries: { [a.id]: { similar: [target.id] } } },
    });
    for (const other of [b, c]) {
      assert.equal((await graph(other)).updated, 1);
      const text = "Current " + other.text;
      assert.equal((await writer(cfg, [{ ...a, text }], opts)).written, 1);
      const current = readFileSync(file, "utf8");
      assert.ok(current.includes(text));
      assert.ok(current.includes("memories/" + other.id));
      assert.equal((await graph(other)).unchanged, 3);
    }
    const edited = readFileSync(file, "utf8").replace("Current", "Manual");
    writeFileSync(file, edited);
    assert.deepEqual((await graph(b)).conflicts.length, 1);
    assert.equal((await writer(cfg, [a], opts)).errors, 1);
    assert.equal(readFileSync(file, "utf8"), edited);
  });

  test("N37-4-4 preserve YAML-like and legacy textual IDs " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const { readMemoryNotes, buildRecordIndex } = await import("../lib/obsidian/record-index.js");
    const { archiveMemoryNotes } = await import("../lib/obsidian/memory-note-writer.js");
    const cfg = { vaultPath: makeTempDir("mirror-") };
    const opts = { mutationPolicy: POLICY, archiveDir: makeTempDir("archive-") };
    const ids = ["true", "false", "null", "007"];
    const rows = ids.map(id => ({ ...record(1), id }));
    assert.equal((await writer(cfg, rows, opts)).written, ids.length);
    assert.equal((await writer(cfg, rows, opts)).skipped, ids.length);
    for (const id of ids) {
      const file = join(cfg.vaultPath, "plur1bus/memories", id + ".md");
      const quoted = "memory_id: " + JSON.stringify(id);
      const text = readFileSync(file, "utf8");
      assert.ok(text.includes(quoted));
      writeFileSync(file, text.replace(quoted, "memory_id: " + id).replace(/^mirror_hash: [^\n]+\n/m, ""));
    }
    assert.equal((await writer(cfg, rows, opts)).skipped, ids.length);
    const index = buildRecordIndex(cfg, { records: readMemoryNotes(cfg) });
    for (const id of ids) assert.equal(index.byMemoryId[id].memory_id, id);
    const changed = rows.slice(0, 2).map(row => ({ ...row, text: "Updated" }));
    assert.equal((await writer(cfg, changed, opts)).written, changed.length);
    assert.equal(archiveMemoryNotes(cfg, ids, opts).archived, ids.length);
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  for (const mode of ["legacy", "crlf", "scope"]) test("N38-4-1/2 graph evidence after " + mode + " " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const { writeGraphLinks } = await import("../lib/obsidian/graph-link-writer.js");
    const { readMemoryNotes } = await import("../lib/obsidian/record-index.js");
    const { backfillMemoryNoteScope } = await import("../lib/obsidian/memory-note-writer.js");
    const cfg = { vaultPath: makeTempDir("mirror-"), graphLinks: { tiers: ["semantic"], includeSemantic: true } };
    const opts = { mutationPolicy: POLICY };
    const a = record(1), b = record(2), c = record(3);
    const file = join(cfg.vaultPath, "plur1bus/memories", a.id + ".md");
    await writer(cfg, [a, b, c], opts);
    const graph = target => writeGraphLinks(cfg, readMemoryNotes(cfg), {
      ...opts, linkIndex: { entries: { [a.id]: { similar: [target.id] } } },
    });
    if (mode === "legacy") {
      opts.workspaceKey = "team";
      writeFileSync(file, readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, ""));
    }
    assert.equal((await graph(b)).updated, 1);
    if (mode !== "legacy") {
      writeFileSync(file, readFileSync(file, "utf8").replaceAll("\n", "\r\n"));
      if (mode === "scope") {
        assert.ok(backfillMemoryNoteScope(cfg, { ...opts, workspaceId: "team", dryRun: false }).updated > 0);
        opts.workspaceKey = "team";
      }
      assert.equal((await graph(c)).updated, 1);
    }
    const before = readFileSync(file, "utf8");
    const changed = { ...a, text: "new text" };
    for (const edited of [before + "Manual", before.replace("memory 1", "manual"), before.replace("ähnlich", "manual")]) {
      writeFileSync(file, edited);
      assert.equal((await writer(cfg, [changed], opts)).errors, 1);
      assert.equal(readFileSync(file, "utf8"), edited);
    }
    writeFileSync(file, before);
    assert.equal((await writer(cfg, [changed], opts)).written, 1);
    const updated = readFileSync(file, "utf8");
    assert.ok(updated.includes("new text"));
    assert.ok(updated.includes("memories/" + (mode === "legacy" ? b : c).id));
    assert.equal((await writer(cfg, [a], opts)).written, 1);
  });

  test("N38-4-2 CRLF alone preserves a stamped mirror without a graph " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const cfg = { vaultPath: makeTempDir("mirror-") };
    const opts = { mutationPolicy: POLICY };
    const file = join(cfg.vaultPath, "plur1bus/memories", record(1).id + ".md");
    await writer(cfg, [record(1)], opts);
    const text = readFileSync(file, "utf8").replaceAll("\n", "\r\n");
    writeFileSync(file, text + "Manual");
    assert.equal((await writer(cfg, [record(1, "changed")], opts)).errors, 1);
    writeFileSync(file, text);
    assert.equal((await writer(cfg, [record(1, "changed")], opts)).written, 1);
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  for (const old of [true, false]) test("N39-4-2 original CRLF body survives normalization, old=" + old + " " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const { createHash } = await import("node:crypto");
    const cfg = { vaultPath: makeTempDir("mirror-") };
    const opts = { mutationPolicy: POLICY };
    const a = record(1, "Montag\r\nDienstag");
    const file = join(cfg.vaultPath, "plur1bus/memories", a.id + ".md");
    await writer(cfg, [a], opts);
    let note = readFileSync(file, "utf8");
    if (old) {
      const plain = note.replace(/^mirror_hash: [^\n]+\n/m, "").replace(/Montag\r?\nDienstag$/, a.text);
      const digest = createHash("sha256").update(plain).digest("hex");
      note = plain.replace(/^---\n/, "---\nmirror_hash: sha256:" + digest + "\n");
    } else assert.ok(!note.includes("\r\n"));
    const windows = note.replace(/\r?\n/g, "\r\n");
    const update = () => writer(cfg, [record(1, "Mittwoch")], opts);
    writeFileSync(file, windows + "Personal");
    assert.equal((await update()).errors, 1);
    assert.equal(readFileSync(file, "utf8"), windows + "Personal");
    writeFileSync(file, windows);
    assert.equal((await update()).written, 1);
    assert.ok(readFileSync(file, "utf8").endsWith("Mittwoch"));
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  for (const mixed of [true, false]) test("N40-4-1 legacy CRLF and graph mixed=" + mixed + " " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const { writeGraphLinks } = await import("../lib/obsidian/graph-link-writer.js");
    const { readMemoryNotes } = await import("../lib/obsidian/record-index.js");
    const cfg = { vaultPath: makeTempDir("mirror-"), graphLinks: { tiers: ["semantic"], includeSemantic: true } };
    const opts = { mutationPolicy: POLICY };
    const a = record(1, "Montag\r\nDienstag" + (mixed ? "\nFreitag" : "")), b = record(2);
    const file = join(cfg.vaultPath, "plur1bus/memories", a.id + ".md");
    await writer(cfg, [a, b], opts);
    const plain = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "").replace(/Montag\nDienstag(?:\nFreitag)?$/, a.text);
    writeFileSync(file, plain);
    const graph = await writeGraphLinks(cfg, readMemoryNotes(cfg), {
      ...opts, linkIndex: { entries: { [a.id]: { similar: [b.id] } } },
    });
    assert.equal(graph.updated, 1);
    const before = readFileSync(file, "utf8");
    const update = () => writer(cfg, [record(1, "Mittwoch")], opts);
    for (const edited of [before.replace("Dienstag", "Manual"), before.replace("ähnlich", "Manual")]) {
      writeFileSync(file, edited);
      assert.equal((await update()).errors, 1);
      assert.equal(readFileSync(file, "utf8"), edited);
    }
    writeFileSync(file, before);
    assert.equal((await update()).written, 1);
    const updated = readFileSync(file, "utf8");
    assert.ok(updated.includes("Mittwoch") && updated.includes("memories/" + b.id));
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  test("N41-4-1 a long unchanged summary can prove a legacy rendering " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const cfg = { vaultPath: makeTempDir("legacy-long-summary-") };
    const opts = { mutationPolicy: POLICY };
    const a = { ...record(1, "Montag"), summary: "x".repeat(90) };
    const file = join(cfg.vaultPath, "plur1bus/memories", a.id + ".md");
    await writer(cfg, [a], opts);
    const plain = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "");
    writeFileSync(file, plain);
    const next = { ...a, text: "Dienstag" };
    assert.equal((await writer(cfg, [{ ...next, summary: a.summary + "y" }], opts)).errors, 1);
    assert.equal(readFileSync(file, "utf8"), plain);
    writeFileSync(file, plain.replace("Montag", "Manual"));
    assert.equal((await writer(cfg, [next], opts)).errors, 1);
    writeFileSync(file, plain);
    assert.equal((await writer(cfg, [next], opts)).written, 1);
    assert.ok(readFileSync(file, "utf8").endsWith("Dienstag"));
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  test("N42-4-2 match the UTF-8 bytes of a legacy truncated title " + writer.name, async () => {
    const { writeFileSync } = await import("node:fs");
    const cfg = { vaultPath: makeTempDir("mirror-emoji-") };
    const opts = { mutationPolicy: POLICY };
    const prefix = "A".repeat(79);
    const a = { ...record(1, prefix + "📅 Montag"), summary: "" };
    const file = join(cfg.vaultPath, "plur1bus/memories", a.id + ".md");
    await writer(cfg, [a], opts);
    const plain = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "")
      .replace(/^# .+$/m, "# " + prefix + "\uFFFD");
    const next = { ...a, text: prefix + "📅 Dienstag" };
    writeFileSync(file, plain.replace("\uFFFD", "!"));
    assert.equal((await writer(cfg, [next], opts)).errors, 1);
    writeFileSync(file, plain);
    assert.equal((await writer(cfg, [next], opts)).written, 1);
    const result = readFileSync(file, "utf8");
    assert.ok(result.includes("\n# " + prefix + "\n\n" + next.text));
    assert.ok(!result.includes("\uFFFD"));
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  for (const [id, workspaceId, encoded] of [
    ["N43-4-3", "team", "team"],
    ["N45-4-1", "Atlas #2", '"Atlas #2"'],
  ]) test(`${id} verify both historical and current workspace backfills ${writer.name}`, async () => {
    const { addMemoryNoteScopeFrontmatter } = await import("../lib/obsidian/memory-note-writer.js");
    const { writeFileSync } = await import("node:fs");
    const cfg = { vaultPath: makeTempDir("mirror-scope-") };
    const opts = { mutationPolicy: POLICY };
    const a = record(1, "Early");
    const file = join(cfg.vaultPath, "plur1bus/memories", a.id + ".md");
    await writer(cfg, [a], opts);
    const plain = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "");
    const scope = { agentId: "main", workspaceId };
    const current = addMemoryNoteScopeFrontmatter(plain, scope);
    assert.ok(current.changed);
    const old = plain.replace("agent_id: main", `workspace_id: ${workspaceId}\nagent_id: main`);
    const next = { ...a, text: "Later" };
    const run = () => writer(cfg, [next], { ...opts, ...scope });
    for (const content of [old, current.content]) {
      writeFileSync(file, content + "!");
      assert.equal((await run()).errors, 1);
      assert.equal(readFileSync(file, "utf8"), content + "!");
      writeFileSync(file, content);
      assert.equal((await run()).written, 1);
      assert.ok(readFileSync(file, "utf8").endsWith("Later"));
    }
    assert.ok(current.content.includes(`agent_id: main\nworkspace_id: ${encoded}`));
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  test("N45-4-1 preserve literal scope identifiers in YAML " + writer.name, async () => {
    const { addMemoryNoteScopeFrontmatter } = await import("../lib/obsidian/memory-note-writer.js");
    const { parseFrontmatter } = await import("../lib/obsidian/frontmatter.js");
    const cfg = { vaultPath: makeTempDir("mirror-id-") };
    const scope = { agentId: "main", workspaceId: "Atlas #2" };
    const item = record(1);
    await writer(cfg, [item], { ...scope, mutationPolicy: POLICY });
    const text = readFileSync(join(cfg.vaultPath, "plur1bus/memories", item.id + ".md"), "utf8");
    const header = "---\nplur1bus_type: memory\n---\n# Test";
    for (const note of [text, addMemoryNoteScopeFrontmatter(header, scope).content]) {
      assert.equal(parseFrontmatter(note).frontmatter.workspace_id, scope.workspaceId);
      assert.equal(addMemoryNoteScopeFrontmatter(note, scope).conflict, null);
    }
    const manual = header.replace("memory\n", "memory\nworkspace_id: Atlas #2\n");
    assert.equal(addMemoryNoteScopeFrontmatter(manual, scope).conflict, "workspace_id_mismatch");
  });
}

for (const writer of [writeMemoryNotes, writeMemoryNotesAsync]) {
  for (const [id, slug] of [["Plan #2", "Plan-2"], ["#ticket-42", "ticket-42"]]) test("N49-4-1 N46-4-1 update and archive " + id + " " + writer.name, async () => {
    const { archiveMemoryNotes } = await import("../lib/obsidian/memory-note-writer.js");
    const { writeFileSync } = await import("node:fs");
    const cfg = { vaultPath: makeTempDir("mirror-id-") };
    const opts = { mutationPolicy: POLICY, archiveDir: makeTempDir("archive-") };
    const original = { ...record(1), id };
    const file = join(cfg.vaultPath, "plur1bus/memories/" + slug + ".md");
    await writer(cfg, [original], opts);
    const old = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "").replace(JSON.stringify(id), id);
    const next = { ...original, text: "Revised" };
    writeFileSync(file, old + "!");
    assert.equal((await writer(cfg, [next], opts)).errors, 1);
    assert.equal(archiveMemoryNotes(cfg, [original.id], opts).skipped, 1);
    writeFileSync(file, old);
    assert.equal((await writer(cfg, [next], opts)).written, 1);
    assert.ok(readFileSync(file, "utf8").includes("memory_id: " + JSON.stringify(id)));
    writeFileSync(file, old);
    assert.equal(archiveMemoryNotes(cfg, [original.id], opts).archived, 1);
  });
}

for (const workspaceId of ["Atlas #2", "#Atlas"]) test("N50-4-1 N46-4-2 exact old workspace fields remain readable without rewriting unchanged notes " + workspaceId, async () => {
  const { readMemoryMirrorRecords } = await import("../lib/obsidian/semantic-link-discoverer.js");
  const { writeFileSync } = await import("node:fs");
  const cfg = { vaultPath: makeTempDir("mirror-scope-"), workspaceId };
  const opts = { mutationPolicy: POLICY };
  const original = record(1);
  const file = join(cfg.vaultPath, "plur1bus/memories", original.id + ".md");
  writeMemoryNotes(cfg, [original], opts);
  const old = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "").replace(JSON.stringify(workspaceId), workspaceId);
  writeFileSync(file, old);
  assert.equal(writeMemoryNotes(cfg, [original], opts).skipped, 1);
  assert.equal(readMemoryMirrorRecords(cfg).records[0]?.workspace_id, cfg.workspaceId);
  assert.equal(readMemoryMirrorRecords({ ...cfg, workspaceId: "Atlas" }).records.length, 0);
  assert.equal(readFileSync(file, "utf8"), old);
  const { buildManagedBlock } = await import("../lib/obsidian/managed-blocks.js");
  const block = buildManagedBlock({ id: "graph-links", version: "4.2.18", attrs: { tiers: "1" },
    body: "## 🔗 Verwandte Einträge\n- [[another]]" });
  writeFileSync(file, old + "\n\n" + block + "\n");
  assert.equal(readMemoryMirrorRecords(cfg).records[0]?.workspace_id, cfg.workspaceId);
  writeFileSync(file, old + " manual edit");
  assert.equal(readMemoryMirrorRecords(cfg).records.length, 0);
});

test("N47-4-3 verify long legacy summaries from the matching source before vector lookup or archival", async () => {
  const { archiveMemoryNotes } = await import("../lib/obsidian/memory-note-writer.js");
  const { planSemanticLinkIndexDryRun } = await import("../lib/obsidian/semantic-link-discoverer.js");
  const { writeFileSync } = await import("node:fs");
  const cfg = { vaultPath: makeTempDir("mirror-id-") };
  const opts = { mutationPolicy: POLICY, archiveDir: makeTempDir("archive-") };
  const original = { ...record(1), id: "Plan #2", summary: "x".repeat(100), vector: [1, 0] };
  const file = join(cfg.vaultPath, "plur1bus/memories/Plan-2.md");
  writeMemoryNotes(cfg, [original], opts);
  const old = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "").replace('"Plan #2"', "Plan #2");
  writeFileSync(file, old);
  const other = { ...original, id: "Plan" };
  const plan = sidecarRecords => planSemanticLinkIndexDryRun(cfg, { sidecarRecords });
  assert.deepEqual(Object.keys((await plan([original, other])).entries), [original.id]);
  assert.equal((await plan([other])).mirrorSkipped.missingId, 1);
  assert.equal(archiveMemoryNotes(cfg, [original.id], opts).skipped, 1);
  const sourceSummaries = new Map([[original.id, original.summary]]);
  assert.equal(archiveMemoryNotes(cfg, [original.id], { ...opts, sourceSummaries }).archived, 1);
});

for (const workspaceId of ["Atlas #2", "#Atlas"]) test("N50-4-1 N47-4-4 a proven legacy workspace with a literal hash allows scope completion " + workspaceId, async () => {
  const { backfillMemoryNoteScope } = await import("../lib/obsidian/memory-note-writer.js");
  const { writeFileSync } = await import("node:fs");
  const cfg = { vaultPath: makeTempDir("mirror-scope-"), workspaceId };
  const opts = { mutationPolicy: POLICY };
  const original = { ...record(1), agentId: "" };
  const file = join(cfg.vaultPath, "plur1bus/memories", original.id + ".md");
  writeMemoryNotes(cfg, [original], opts);
  const old = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "").replace(JSON.stringify(workspaceId), workspaceId);
  assert.doesNotMatch(old, /^agent_id:/m);
  writeFileSync(file, old + "edit");
  assert.equal(backfillMemoryNoteScope(cfg, { ...opts, agentId: "main" }).conflicts, 1);
  writeFileSync(file, old);
  assert.equal(backfillMemoryNoteScope(cfg, { ...opts, agentId: "main" }).updated, 1);
  assert.match(readFileSync(file, "utf8"), /^agent_id: main$/m);
});

test("N48-4-2 match a long summary for an ordinary UUID in a legacy workspace", async () => {
  const { readMemoryMirrorRecords } = await import("../lib/obsidian/semantic-link-discoverer.js");
  const { backfillMemoryNoteScope } = await import("../lib/obsidian/memory-note-writer.js");
  const { writeFileSync } = await import("node:fs");
  const cfg = { vaultPath: makeTempDir("mirror-workspace-"), workspaceId: "Atlas #2" };
  const opts = { mutationPolicy: POLICY };
  const original = { ...record(1), agentId: "", summary: "x".repeat(100), workspaceId: cfg.workspaceId };
  const file = join(cfg.vaultPath, "plur1bus/memories", original.id + ".md");
  writeMemoryNotes(cfg, [original], opts);
  const old = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "").replace('"Atlas #2"', "Atlas #2");
  writeFileSync(file, old);
  assert.equal(readMemoryMirrorRecords(cfg, { sidecarRecords: [original] }).records[0]?.workspace_id, cfg.workspaceId);
  assert.equal(readMemoryMirrorRecords(cfg, { sidecarRecords: [{ ...original, workspaceId: "Other" }] }).records.length, 0);
  const sourceSummaries = new Map([[original.id, original.summary]]);
  assert.equal(backfillMemoryNoteScope(cfg, { ...opts, agentId: "main", sourceSummaries }).updated, 1);
});

for (const [id, slug] of [["Plan #2", "Plan-2"], ["#ticket-42", "ticket-42"]]) test("N49-4-1 N48-4-3 keep the hub link while unknown " + id, async () => {
  const { readMemoryNotes } = await import("../lib/obsidian/record-index.js");
  const { applyKnowledgeHubGraphLinks } = await import("../lib/obsidian/knowledge-hub-graph.js");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const cfg = { vaultPath: makeTempDir("mirror-graph-") };
  const original = { ...record(1), id, summary: "y".repeat(100) };
  const file = join(cfg.vaultPath, "plur1bus/memories/" + slug + ".md");
  writeMemoryNotes(cfg, [original], { mutationPolicy: POLICY });
  const hub = join(cfg.vaultPath, "memory/KNOWLEDGE.md");
  mkdirSync(join(cfg.vaultPath, "memory"));
  writeFileSync(hub, '---\nsource_memories:\n  - ' + JSON.stringify(id) + ' \n---\n\n# Notes\n');
  assert.equal(applyKnowledgeHubGraphLinks(cfg, { confirm: true }).updated, 1);
  const before = readFileSync(hub, "utf8");
  const old = readFileSync(file, "utf8").replace(/^mirror_hash: [^\n]+\n/m, "").replace(JSON.stringify(id), id);
  writeFileSync(file, old);
  assert.equal(readMemoryNotes(cfg)[0].memory_id, undefined);
  const blocked = applyKnowledgeHubGraphLinks(cfg, { confirm: true });
  assert.equal(blocked.updated, 0);
  assert.equal(blocked.plan.conflict.type, "unverified_memory_id");
  assert.equal(readFileSync(hub, "utf8"), before);
  const sourceSummaries = new Map([[original.id, original.summary]]);
  assert.equal(readMemoryNotes(cfg, { sourceSummaries })[0].memory_id, original.id);
  assert.equal(applyKnowledgeHubGraphLinks(cfg, { confirm: true, sourceSummaries }).unchanged, 1);
});
