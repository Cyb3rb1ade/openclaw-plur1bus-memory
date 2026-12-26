/**
 * tests/engine-store-schema.test.js — E2 Task 2: store schema version marker
 * and admin.migrate.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createEngine } from "../engine/create-engine.js";
import { createStubHost } from "../lib/host-services.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import {
  createStoreMigrator,
  schemaMarkerPath,
  readStoreSchemaVersion,
  writeStoreSchemaMarker,
} from "../engine/store/schema-version.js";

const config = (baseDbPath) => ({
  baseDbPath,
  embedding: { provider: "local-transformers", local: { dimensions: 384 } },
  autoCapture: false, autoRecall: true,
  neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
  merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
  temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
  runtime: { recallTimeoutMs: 10_000 },
});

const userAgent = { origin: "user", background: false };

describe("store schema marker (engine wiring)", () => {
  it("a fresh baseDbPath starts current: marker written, status().storeSchema is { current: '1', expected: '1' }", async () => {
    const baseDbPath = join(makeTempDir("ess-fresh-"), "lancedb-namespaced");
    assert.equal(existsSync(baseDbPath), false);
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ess-state-") }), config(baseDbPath));
    try {
      const markerPath = schemaMarkerPath(baseDbPath);
      assert.equal(existsSync(markerPath), true);
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      assert.equal(marker.schemaVersion, "1");
      assert.deepEqual((await engine.status()).storeSchema, { current: "1", expected: "1" });
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });

  it("a pre-existing legacy store (no marker) starts at 0; admin.migrate advances it and rejects out-of-range calls", async () => {
    const baseDbPath = join(makeTempDir("ess-legacy-"), "lancedb-namespaced");
    mkdirSync(baseDbPath, { recursive: true });
    writeFileSync(join(baseDbPath, "some-legacy-file.txt"), "pretend this is an old store");

    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ess-state-") }), config(baseDbPath));
    try {
      assert.deepEqual((await engine.status()).storeSchema, { current: "0", expected: "1" });

      const result = await engine.admin.migrate("0", "1");
      assert.deepEqual(result, { from: "0", to: "1", applied: true });
      const marker = JSON.parse(readFileSync(schemaMarkerPath(baseDbPath), "utf8"));
      assert.equal(marker.schemaVersion, "1");
      assert.deepEqual((await engine.status()).storeSchema, { current: "1", expected: "1" });

      await assert.rejects(engine.admin.migrate("0", "1"), (e) => e.code === "conflict");
      assert.deepEqual(await engine.admin.migrate("1", "1"), { from: "1", to: "1", applied: false });
      await assert.rejects(engine.admin.migrate("1", "0"), (e) => e.code === "invalid-input");
      await assert.rejects(engine.admin.migrate("1", "2"), (e) => e.code === "invalid-input");
      await assert.rejects(engine.admin.migrate("x", "1"), (e) => e.code === "invalid-input");
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });

  it("an unparsable marker file reports current: null and migrate() rejects storage", async () => {
    const baseDbPath = join(makeTempDir("ess-broken-"), "lancedb-namespaced");
    mkdirSync(baseDbPath, { recursive: true });
    writeFileSync(schemaMarkerPath(baseDbPath), "not json");

    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ess-state-") }), config(baseDbPath));
    try {
      assert.deepEqual((await engine.status()).storeSchema, { current: null, expected: "1" });
      await assert.rejects(engine.admin.migrate("0", "1"), (e) => e.code === "storage");
    } finally {
      await engine.close({ budgetMs: 5_000 });
    }
  });
});

describe("store schema marker (final review)", () => {
  it("a marker write that fails answers storage with a fixed message", async () => {
    const baseDbPath = join(makeTempDir("ess-rofail-"), "lancedb-namespaced");
    mkdirSync(baseDbPath, { recursive: true });
    writeFileSync(join(baseDbPath, "some-legacy-file.txt"), "pretend this is an old store");
    const warnings = [];
    const logger = { warn: (m) => warnings.push(m), info() {}, debug() {}, error() {} };
    // The marker temp file now has a unique name, so a squatting directory can no
    // longer force a write failure. A raw (non-MemoryOpError) error thrown from
    // inside the marker write -- here the payload clock, which runs in the same
    // guarded step as the fs calls -- takes the same path as an fs error.
    const rawFsError = () => { throw Object.assign(new Error("EACCES: simulated marker write failure"), { code: "EACCES" }); };
    const migrator = createStoreMigrator({ baseDbPath, logger, engineVersion: "0.0.0-test", clock: rawFsError });
    await assert.rejects(migrator.migrate("0", "1"), (e) => {
      assert.equal(e.name, "MemoryOpError");
      assert.equal(e.code, "storage");
      assert.equal(e.message, "store migration failed");
      return true;
    });
    assert.ok(warnings.some((w) => w.includes("admin.migrate") && w.includes("EACCES")), "the raw error is logged");
    assert.equal(migrator.current(), "0");
    assert.ok(!existsSync(schemaMarkerPath(baseDbPath)), "no marker written");
    assert.ok(!readdirSync(baseDbPath).some((f) => f.endsWith(".tmp")), "no temp file left behind");
  });
});

describe("store schema marker (engine wiring)", () => {
  // A read-only store directory fails the marker write for real. Root ignores
  // mode bits and Windows ignores chmod, so those runners skip this one; the
  // clock-injection test above covers the guarded-step mapping everywhere.
  const canFail = process.platform !== "win32" && !(typeof process.getuid === "function" && process.getuid() === 0);
  it("engine.admin.migrate answers storage with the fixed message and status keeps the old version", { skip: canFail ? false : "root and Windows ignore a read-only folder" }, async () => {
    const baseDbPath = join(makeTempDir("ess-engine-rofail-"), "lancedb-namespaced");
    mkdirSync(baseDbPath, { recursive: true });
    writeFileSync(join(baseDbPath, "some-legacy-file.txt"), "pretend this is an old store");
    const warnings = [];
    const logger = { warn: (m) => warnings.push(m), info() {}, debug() {}, error() {} };
    const engine = createEngine(createStubHost({ stateDir: makeTempDir("ess-state-"), logger }), config(baseDbPath));
    try {
      chmodSync(baseDbPath, 0o500);
      await assert.rejects(engine.admin.migrate("0", "1"), (e) => {
        assert.equal(e.name, "MemoryOpError");
        assert.equal(e.code, "storage");
        assert.equal(e.message, "store migration failed");
        return true;
      });
      assert.ok(warnings.some((w) => w.includes("admin.migrate")), "the raw error is logged");
      assert.deepEqual((await engine.status()).storeSchema, { current: "0", expected: "1" });
    } finally {
      chmodSync(baseDbPath, 0o700);
      await engine.close({ budgetMs: 5_000 });
    }
  });
});

describe("store schema marker (unit)", () => {
  it("writeStoreSchemaMarker leaves no .tmp file behind and readStoreSchemaVersion reads it back", () => {
    const baseDbPath = join(makeTempDir("ess-unit-"), "store");
    writeStoreSchemaMarker(baseDbPath, "1", { engineVersion: "0.0.0-test" });
    const files = readdirSync(baseDbPath);
    assert.ok(!files.some((f) => f.endsWith(".tmp")), `unexpected tmp file among ${JSON.stringify(files)}`);
    assert.equal(readStoreSchemaVersion(baseDbPath), "1");
  });
});
