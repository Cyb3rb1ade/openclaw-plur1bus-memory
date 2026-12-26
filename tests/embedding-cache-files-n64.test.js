// N64-H-5: with persistDebug the cache holds plain text, so its files belong to the owner alone.
import assert from "node:assert/strict";
import { chmodSync, existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createEmbeddingCache } from "../lib/embedding-cache.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const POSIX_ONLY = process.platform === "win32" && "Windows has no POSIX file modes; access is set through an ACL";
const modeOf = (path) => (statSync(path).mode & 0o777).toString(8);

async function store(cacheBasePath, options = {}) {
  const cache = createEmbeddingCache({ persist: true, persistDebug: true, cacheBasePath, provider: "p", model: "m", dimensions: 2, ...options });
  await cache.getMany(["private words"], { agentId: "main" }, async () => [[1, 2]]);
  return cache;
}

test("the database and its side files are readable by the owner only, existing ones as well", { skip: POSIX_ONLY }, async () => {
  const base = makeTempDir("p1b-cache-n64-");
  const db = join(base, "embedding-cache-v2", "main.db");
  const first = await store(base);
  for (const path of [db, `${db}-wal`, `${db}-shm`]) assert.equal(modeOf(path), "600", path.slice(db.length));
  await first.close();

  // As written by an older version, with side files left by a crash.
  chmodSync(db, 0o644);
  for (const path of [`${db}-wal`, `${db}-shm`]) if (!existsSync(path)) writeFileSync(path, "", { mode: 0o644 });
  const second = await store(base);
  for (const path of [db, `${db}-wal`, `${db}-shm`]) assert.equal(modeOf(path), "600", path.slice(db.length));
  await second.close();
});

test("a file whose rights cannot be set leaves the cache working and is logged without content", async () => {
  const base = makeTempDir("p1b-cache-n64-");
  const warnings = [];
  const cache = await store(base, {
    logger: { debug() {}, warn: (message) => warnings.push(String(message)) },
    secureFile: () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); },
  });
  await cache.close();
  assert.ok(warnings.some((line) => line.includes("EPERM")), warnings.join("\n"));
  assert.ok(!warnings.join("\n").includes("private words"));

  const again = createEmbeddingCache({ persist: true, cacheBasePath: base, provider: "p", model: "m", dimensions: 2 });
  assert.deepEqual((await again.getMany(["private words"], { agentId: "main" }, async () => assert.fail("not stored"))).map((vector) => [...vector]), [[1, 2]]);
  await again.close();
});
