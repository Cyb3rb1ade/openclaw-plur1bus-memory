/**
 * tests/i18n-coverage.test.js — Missing-key / coverage guard.
 *
 * Fails if any t() call in the source references a key not present
 * in dictionary.en.default.
 *
 * In production: missing key logs warning and returns key string.
 * In tests: missing key fails the test.
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { dictionary } from "../lib/i18n-dictionary.js";
import { createTranslator } from "../dist/control-ui/jev-key/i18n.js";

const SRC_DIRS = ["lib", "."];
const SRC_EXTS = new Set([".js"]);
const EXCLUDE_FILES = new Set(["i18n-dictionary.js"]);
// Test files may intentionally reference non-existent keys (fallback tests).
// Browser-only Control UI SPA modules under dist/ use their own EN/DE catalog
// (`dist/control-ui/jev-key/i18n.js`), verified in the second test below.
const EXCLUDE_DIRS = new Set(["tests", "dist"]);
// Deliberately missing keys used in fallback-behaviour tests.
const ALLOWED_MISSING_KEYS = new Set(["nonexistent.key.12345"]);

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith("node_modules")) continue;
    if (entry.startsWith(".")) continue;
    if (EXCLUDE_DIRS.has(entry)) continue;
    const path = join(dir, entry);
    const st = statSync(path);
    if (st.isDirectory()) {
      walk(path, files);
    } else if (st.isFile() && SRC_EXTS.has(entry.slice(entry.lastIndexOf(".")))) {
      if (!EXCLUDE_FILES.has(entry)) files.push(path);
    }
  }
  return files;
}

function extractTKeys(source) {
  const keys = new Set();
  // Match t("key"... or t('key'... — first argument must be a string literal.
  // \b ensures 't' is a standalone identifier (not part of limit/format/target/test/etc).
  const re = /\bt\(\s*(["'])(.+?)\1/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    keys.add(m[2]);
  }
  return [...keys];
}

describe("i18n coverage guard", () => {
  it("every t() key exists in dictionary.en.default", () => {
    const files = SRC_DIRS.flatMap((d) => {
      try {
        return walk(d);
      } catch (_) {
        return [];
      }
    });

    const allKeys = new Set();
    const missing = [];
    const fileMap = new Map(); // key → [files]

    for (const path of files) {
      let source;
      try {
        source = readFileSync(path, "utf8");
      } catch (_) {
        continue;
      }
      const keys = extractTKeys(source);
      for (const key of keys) {
        allKeys.add(key);
        if (!fileMap.has(key)) fileMap.set(key, []);
        fileMap.get(key).push(path);
      }
    }

    for (const key of allKeys) {
      if (ALLOWED_MISSING_KEYS.has(key)) continue;
      if (!dictionary[key]?.en?.default) {
        missing.push({ key, files: fileMap.get(key) });
      }
    }

    if (missing.length > 0) {
      const report = missing
        .map((m) => `  - "${m.key}" used in: ${m.files.join(", ")}`)
        .join("\n");
      assert.fail(`Missing dictionary keys (no en.default):\n${report}`);
    }
  });

  it("every key the review helpers and error helpers name exists", () => {
    const missing = [];
    for (const path of walk("lib").concat(walk("engine"), walk("adapter"))) {
      const source = readFileSync(path, "utf8");
      // A name ending in "." or "_" is completed by a value.
      const check = (key) => { if (!/[._]$/.test(key) && !dictionary[key]?.en?.default) missing.push(`${key} (${path})`); };
      for (const [, key] of source.matchAll(/\brt\(\s*"([^"]+)"/g)) check(key);
      for (const [, key] of source.matchAll(/\brtCount\(\s*"([^"]+)"/g)) for (const form of ["one", "other"]) check(`${key}_${form}`);
      for (const [, key] of source.matchAll(/\bsyntaxError\(\s*"([^"]+)"/g)) check(key);
      for (const [, key] of source.matchAll(/\breplyError\([^"\n]*(?:"[^"]*"[^"\n]*)?,\s*"([a-z0-9_]+\.[^"]+)"/g)) check(key);
    }
    assert.deepEqual(missing, []);
  });

  it("every entry has both languages and the same placeholders in all its texts", () => {
    const placeholders = (text) => [...new Set(text.match(/\{\{\s*\w+\s*\}\}/g) ?? [])].map((name) => name.replace(/\s/g, "")).sort().join();
    const wrong = [];
    for (const [key, entry] of Object.entries(dictionary)) {
      // OpenClaw's own setup texts, copied in English only and shown by no PLUR1BUS code.
      if (/^(wizard|common)\./.test(key)) continue;
      if (!entry.de?.default || !entry.en?.default) wrong.push(`${key}: language missing`);
      const texts = Object.values(entry).flatMap((tones) => Object.values(tones));
      if (new Set(texts.map(placeholders)).size > 1) wrong.push(`${key}: placeholders differ`);
    }
    assert.deepEqual(wrong, []);
  });

  it("every entry built from a value exists for each value", () => {
    const families = {
      "emotion.": ["joy", "trust", "anticipation", "sadness", "disgust", "anger", "fear", "surprise", "neutral"],
      "status.mood_": ["niedrig", "mittel", "hoch"],
      "plur1bus.workspace_revision_conflict_": ["on", "off"],
      "plur1bus.setup_reason_": ["delivery_target_not_confirmed", "vault_path_not_confirmed"],
      "plur1bus.security.": ["no_auth_configured", "user_not_allowed", "no_user_identity", "chat_not_allowed", "neither_user_nor_chat_allowed"],
      "review.risk_": ["low", "medium", "high", "critical"],
    };
    const missing = Object.entries(families).flatMap(([prefix, values]) => values.map((value) => prefix + value)).filter((key) => !Object.hasOwn(dictionary, key));
    assert.deepEqual(missing, []);
  });

  it("every Control UI SPA t() key exists in dist/control-ui/jev-key/i18n.js (EN & DE)", () => {
    const spaDir = "dist/control-ui/jev-key";
    const files = readdirSync(spaDir)
      .filter((entry) => entry.endsWith(".js") && entry !== "i18n.js")
      .map((entry) => join(spaDir, entry));

    const en = createTranslator("en").t;
    const de = createTranslator("de").t;
    const missing = [];

    for (const path of files) {
      const source = readFileSync(path, "utf8");
      for (const key of extractTKeys(source)) {
        if (en(key) === key) missing.push({ lang: "en", key, path });
        if (de(key) === key) missing.push({ lang: "de", key, path });
      }
    }

    if (missing.length > 0) {
      const report = missing
        .map((m) => `  - [${m.lang}] "${m.key}" used in: ${m.path}`)
        .join("\n");
      assert.fail(`Missing Control UI SPA i18n keys:\n${report}`);
    }
  });
});
