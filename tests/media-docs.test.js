import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";
import { EMBEDDING_MODELS, VISION_MODELS, LITERT_MODELS } from "../lib/local-inference/artifacts.js";
import { LITERT_LOCK_SHA256, LITERT_LOCK_FILE } from "../lib/local-inference/litert-install.js";

const root = new URL("../", import.meta.url);
const read = name => readFileSync(new URL(name, root), "utf8");

test("the security page names every media catalog entry with commit and sha256, and the lock hash", () => {
  const text = read("docs/security-local-inference.md");
  for (const model of [...Object.values(EMBEDDING_MODELS), ...Object.values(VISION_MODELS), ...Object.values(LITERT_MODELS)]) {
    assert.ok(text.includes(model.sha256), `${model.id} sha256`);
    assert.ok(text.includes(model.revision), `${model.id} commit`);
    assert.ok(text.includes(String(model.size)), `${model.id} size`);
  }
  assert.ok(text.includes(LITERT_LOCK_SHA256));
  assert.equal(createHash("sha256").update(readFileSync(LITERT_LOCK_FILE)).digest("hex"), LITERT_LOCK_SHA256);
  assert.match(text, /Für Embedding-Modelle ist nichts festgelegt/);
});

test("the docs no longer call media embedding locked and no longer claim 0.0.0.0 for LiteRT", () => {
  const text = read("docs/local-inference.md");
  assert.doesNotMatch(text, /gesperrt/);
  assert.doesNotMatch(text, /0\.0\.0\.0/);
  assert.match(text, /127\.0\.0\.1/);
  assert.match(text, /`media`/);
  assert.match(text, /`vision`/);
  assert.match(text, /--require-hashes --only-binary :all:/);
});

test("media-space.md covers the switches, the order of commissioning and deletion", () => {
  const text = read("docs/media-space.md");
  for (const needle of ["mediaSpace", "capture.mode", "shadow", "--shadow-evaluated", "maxStoreBytes", "delete_incomplete", "storage.archiveRetentionDays",
    "no_decoder", "BENCH_", "docs/security-local-inference.md", "Snapshots werden nie verändert"]) assert.ok(text.includes(needle), needle);
  assert.match(read("docs/reembedding.md"), /## Medienraum/);
  assert.match(read("AGENTS.md"), /## Media space \(7\.27\.0\)/);
});

test("media-space.md covers switching, the way back and discarding (B1-13)", () => {
  const text = read("docs/media-space.md");
  for (const needle of ["reembed switch", "switchback", "rollback", "--delete-stranded", "--confirm-unique-rows", "discard_blocked_stranded", "active-generation.json", "Gateway-Neustart"]) assert.ok(text.includes(needle), needle);
  assert.ok(!text.includes("Das Umschalten des Medien-Stores auf die Generation ist nicht gebaut"), "the old 'not built' paragraph is gone");
});

test("the docs describe the re-embedding group of the app card and the rules around it (B1-13b part 2)", () => {
  const text = read("docs/media-space.md");
  for (const needle of ["Medien-Re-Embedding", "reembed.latest.can", "Neustart bei Chat-Ruhe", "deleteStranded", "Pflicht-Haken", "3-Sekunden-Takt", "diese Frist gilt nicht für eine Generation, die Du behältst", "no_decoder", "Zeile „Re-Embedding“"]) assert.ok(text.includes(needle), needle);
  assert.ok(!text.includes("Re-Embedding planen, starten und pausieren (`media reembed plan|run|pause|status`)"), "the CLI-only list no longer claims the card cannot do this");
  assert.match(read("docs/reembedding.md"), /Karte „Medienraum“ der App bedient alle diese Schritte/);
  const agents = read("AGENTS.md");
  assert.match(agents, /\*\*Media generations \(B1-13\):\*\*/);
  for (const needle of ["active-generation.json", "restartRequired", "--delete-stranded", "tokenFor", "never a generation you keep", "no_decoder"]) assert.ok(agents.includes(needle), needle);
  assert.ok(!agents.includes("switching the media store to a generation is not built"));
  assert.match(read("CHANGELOG.md"), /Medienraum, Karte für das Umschalten/);
});

test("the media docs are shipped and tracked", () => {
  assert.ok(JSON.parse(read("package.json")).files.includes("docs/media-space.md"));
  assert.match(read(".gitignore"), /^!docs\/media-space\.md$/m);
  assert.ok(existsSync(new URL("docs/media-space.md", root)));
});

function addedSinceBaseline() {
  try {
    return execFileSync("git", ["diff", "--name-status", "0ffa0d42", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").filter(line => line.startsWith("A\t")).map(line => line.slice(2));
  } catch {
    return null; // shallow checkout: the baseline commit is not available
  }
}

test("every runtime file the media packages added is in DEPLOY_FILES and exists", t => {
  // History-free check: every runtime file in the media directory is deployed, and every deployed file exists.
  const rootDir = fileURLToPath(root);
  const onDisk = [];
  const walk = dir => {
    for (const entry of readdirSync(join(rootDir, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.(js|mjs|cjs)$/.test(entry.name)) onDisk.push(rel);
    }
  };
  walk("lib/media");
  assert.ok(onDisk.length > 5);
  for (const file of onDisk) assert.ok(DEPLOY_FILES.includes(file), `${file} missing in DEPLOY_FILES`);
  for (const file of DEPLOY_FILES) assert.ok(existsSync(new URL(file, root)), `${file} listed in DEPLOY_FILES but missing`);

  const added = addedSinceBaseline();
  if (added === null) {
    t.diagnostic("git baseline 0ffa0d42 unavailable (shallow checkout); only the history-free check ran");
    return;
  }
  const runtime = added.filter(file => /^(lib|engine|adapter)\//.test(file) && !file.endsWith(".md"));
  assert.ok(runtime.length > 20);
  for (const file of runtime) {
    assert.ok(existsSync(new URL(file, root)), file);
    assert.ok(DEPLOY_FILES.includes(file), `${file} missing in DEPLOY_FILES`);
  }
});

test("the docs say which media methods load a module without a block: status none, admin on its first call", () => {
  const text = read("docs/media-space.md");
  assert.match(text, /ohne Block antwortet `plur1bus\.media\.status` sofort mit `configured: false` und importiert nichts/);
  assert.match(text, /`plur1bus\.media\.admin`[^.]*lädt dagegen beim ersten Aufruf `lib\/media\/admin\.js`/);
  assert.doesNotMatch(text, /ohne Block antworten sie nur `configured: false` und laden/);
  assert.doesNotMatch(text, /plan --profile/);
});

test("the docs say that media reembed is wired, ends at ready_to_switch and is switched by its own commands, and never that it always answers runtime_unavailable", () => {
  for (const name of ["docs/media-space.md", "docs/reembedding.md"]) {
    const text = read(name);
    assert.doesNotMatch(text, /antwortet in diesem Stand immer|nicht verdrahtet|noch nicht migrierbar|ohne Aufrufer/, name);
    assert.match(text, /media reembed/, name);
    assert.match(text, /ready_to_switch/, name);
    assert.match(text, /Umschalten, Rückweg und Verwerfen/, name);
    assert.doesNotMatch(text, /Umschalten[^.]*nicht gebaut/, name);
    assert.match(text, /embed_failed/, name);
  }
  assert.match(read("docs/media-space.md"), /reembed-runtime\.js/);
  assert.match(read("docs/media-space.md"), /runtime_unavailable/, "without a block the answer is still runtime_unavailable");
  assert.match(read("CHANGELOG.md"), /Medienraum, Re-Embedding angeschlossen/);
  assert.doesNotMatch(read("CHANGELOG.md"), /antwortet in diesem Stand immer `runtime_unavailable`|noch nicht verdrahtet und antwortet/);
  assert.doesNotMatch(read("CHANGELOG.md"), /Umschalten, CLI und Dashboard folgen mit B1-10/);
  assert.match(read("AGENTS.md"), /reembed-runtime\.js/);
});

test("media-space.md documents the tombstone, the verification of incomplete deletes and the ffmpeg child environment", () => {
  const text = read("docs/media-space.md");
  for (const needle of ["Grabstein", "pending-verify-*", "rewrite-backup-*", "Minimal-Umgebung", "bewusst auch ohne `mediaSpace`-Block registriert"]) assert.ok(text.includes(needle), needle);
});
