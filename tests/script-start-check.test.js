/**
 * N58-B-1, N58-B-5: a script that is started behind a symlink, or from a path
 * with spaces and umlauts, has to do its work. Comparing import.meta.url with
 * process.argv[1] as strings fails there, and the script ends with 0 in silence.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";
import { isMain } from "../scripts/lib/is-main.mjs";
import { spawnSyncBounded } from "./helpers/run-sync.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const scripts = readdirSync(path.join(repo, "scripts"), { recursive: true })
  .map((file) => file.replaceAll(path.sep, "/")).filter((file) => file.endsWith(".mjs"));
const source = (file) => readFileSync(path.join(repo, "scripts", file), "utf8");
// "junction" needs no privilege on Windows and is an ordinary link elsewhere.
const linkTo = (target) => {
  const link = path.join(makeTempDir("start-check-"), "Häuser & mehr");
  symlinkSync(target, link, "junction");
  return link;
};

describe("the start check of the scripts", () => {
  it("is scripts/lib/is-main.mjs everywhere", () => {
    // deploy.py installs this one as a single file outside the package.
    const standalone = "telegramTts/patch-exec-speech-context.mjs";
    const own = scripts.filter((file) => file !== "lib/is-main.mjs" && file !== standalone && /argv\[1\]|argv\.at\(1\)/.test(source(file)));
    assert.deepEqual(own, [], "use isMain(import.meta.url)");
    const users = scripts.filter((file) => source(file).includes("isMain(import.meta.url)"));
    assert.ok(users.length >= 22, `${users.length} scripts use it`);
    assert.match(source(standalone), /realpathSync\(process\.argv\[1\]\)===realpathSync\(fileURLToPath\(import\.meta\.url\)\)/);
    assert.ok(DEPLOY_FILES.includes("scripts/lib/is-main.mjs"));
  });

  it("compares files, not strings", () => {
    const dir = path.join(makeTempDir("start-check-"), "Häuser & mehr #1");
    mkdirSync(dir);
    const file = path.join(dir, "ein skript.mjs");
    writeFileSync(file, "");
    writeFileSync(path.join(dir, "other.mjs"), "");
    const url = pathToFileURL(file).href;
    assert.equal(isMain(url, file), true);
    assert.equal(isMain(url, path.join(linkTo(dir), "ein skript.mjs")), true);
    assert.equal(isMain(url, path.join(dir, "other.mjs")), false);
    assert.equal(isMain(url, path.join(dir, "missing.mjs")), false);
    assert.equal(isMain(url, undefined), false);
    assert.equal(isMain(url, "an argument of node -e"), false);
  });

  const linked = linkTo(repo);
  for (const [file, args, status, output] of [
    ["repair-installed-plugin.mjs", ["--help"], 0, /repair-installed-plugin/],
    ["sensitivity-backfill.mjs", ["--bogus"], 1, /unknown or incomplete argument/],
    ["knowledge-align.mjs", ["--bogus"], 1, /unknown argument/],
    ["run-feature-cron.mjs", ["--bogus"], 1, /invalid runner arguments/],
    ["lib/installer-config.mjs", ["bogus"], 2, /Usage/],
  ]) {
    it(`${file} works behind a link with spaces and umlauts`, () => {
      const result = spawnSyncBounded(process.execPath, [path.join(linked, "scripts", file), ...args], {
        encoding: "utf8", input: "{}", env: { ...process.env, PLUR1BUS_INSTALLER_INPUT: "{}" },
      });
      assert.match(result.stdout + result.stderr, output);
      assert.equal(result.status, status);
    });
  }

  it("the standalone speech patch works from its own folder behind a link", () => {
    const dir = makeTempDir("start-check-patch-");
    cpSync(path.join(repo, "scripts/telegramTts/patch-exec-speech-context.mjs"), path.join(dir, "patch-exec-speech-context.mjs"));
    const result = spawnSyncBounded(process.execPath, [path.join(linkTo(dir), "patch-exec-speech-context.mjs"), path.join(dir, "missing")], { encoding: "utf8" });
    assert.match(result.stderr, /speech_context_patch_refused/);
    assert.equal(result.status, 1);
  });
});
