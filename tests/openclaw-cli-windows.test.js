/**
 * N58-B-3, N58-B-6, N59-B-1: where `openclaw` is a wrapper file, the setup scripts and
 * the cron runner have to find the host behind it. The platform is injected;
 * the folders are real, so the tests run on every system.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadOpenClawGatewayRuntime } from "../lib/setup/feature-cron-plugin-runtime.js";
import { openclawHostOnPath } from "../lib/setup/openclaw-package.js";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";
import { openclaw } from "../scripts/lib/openclaw-cli.mjs";
import { realPath } from "../lib/store-location.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const NPM_CMD = String.raw`@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\openclaw\openclaw.mjs" %*
`.replaceAll("\n", "\r\n");
const PNPM_CMD = String.raw`@SETLOCAL
@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\global\5\node_modules\openclaw\openclaw.mjs" %*
) ELSE (
  node  "%~dp0\global\5\node_modules\openclaw\openclaw.mjs" %*
)
`;

/** A host package whose command prints its arguments. */
function hostPackage(root) {
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({
    name: "openclaw", type: "module", exports: { "./plugin-sdk/gateway-runtime": "./dist/gateway-runtime.js" },
  }));
  writeFileSync(join(root, "dist/gateway-runtime.js"), "export const sentinel = 'host';\n");
  const command = "if (process.argv[2] === 'big') { process.stdout.write('x'.repeat(3 << 20)); } else if (process.argv[2] === 'fail') { console.error('refused'); process.exit(3); } else console.log(JSON.stringify(process.argv.slice(2)));\n";
  writeFileSync(join(root, "openclaw.mjs"), command);
  writeFileSync(join(root, "dist/entry.js"), command);
  return root;
}
function commandFolder(name, wrapper, folder = "Eva Müller & Co") {
  const dir = join(makeTempDir("openclaw-cmd-"), folder);
  mkdirSync(dir);
  writeFileSync(join(dir, name), wrapper(dir), { mode: 0o755 });
  return dir;
}

const installations = {
  "npm on Windows": () => commandFolder("openclaw.cmd", (dir) => (hostPackage(join(dir, "node_modules/openclaw")), NPM_CMD)),
  "pnpm on Windows": () => commandFolder("openclaw.cmd", (dir) => (hostPackage(join(dir, "global/5/node_modules/openclaw")), PNPM_CMD)),
  "a Git installation on Windows": () => commandFolder("openclaw.cmd", (dir) =>
    `@echo off\r\nnode "${join(hostPackage(join(dir, "checkout")), "dist/entry.js")}" %*\r\n`),
  "the launcher of a Git release on Windows": () => commandFolder("openclaw.cmd", (dir) => {
    const release = hostPackage(join(dir, "git-install/openclaw"));
    writeFileSync(join(dir, "git-install/openclaw-launcher.mjs"), `import ${JSON.stringify("./openclaw/openclaw.mjs")};\n`);
    assert.ok(release);
    return `@echo off\r\nnode "${join(dir, "git-install/openclaw-launcher.mjs")}" %*\r\n`;
  }),
};

describe("the host behind the openclaw command", () => {
  for (const [name, install] of Object.entries(installations)) {
    it(`N58-B-3: ${name} runs the command without a shell`, () => {
      const env = { ...process.env, PATH: undefined, Path: ["", join(makeTempDir("empty-"), "missing"), install()].join(";") };
      delete env.PATH;
      const args = ["cron", "add", "--name", 'a "quoted" & odd %PATH% name', "--json"];
      const result = openclaw(args, 30_000, { env, platform: "win32" });
      assert.equal(result.ok, true, String(result.error ?? result.stderr));
      assert.deepEqual(JSON.parse(result.stdout), args);
      const failed = openclaw(["fail"], 30_000, { env, platform: "win32" });
      assert.deepEqual([failed.ok, failed.status, failed.stderr.trim()], [false, 3, "refused"]);
      // The full config snapshot of a larger installation exceeds Node's default of 1 MiB.
      const big = openclaw(["big"], 30_000, { env, platform: "win32" });
      assert.deepEqual([big.ok, big.stdout.length], [true, 3 << 20]);
    });

    it(`N58-B-6: ${name} gives the cron runner its Gateway SDK`, async () => {
      const runtime = await loadOpenClawGatewayRuntime({ entryPath: join(makeTempDir("runner-"), "missing.mjs"), pathValue: install(), platform: "win32" });
      assert.equal(runtime.sentinel, "host");
    });
  }

  // The PATH of this platform is split at ":", which every Windows path contains.
  const posixPath = { skip: process.platform === "win32" && "engine-windows:posix-only (a PATH joined with ':')" };
  // As written by OpenClaw 2026.12.18. In a folder without special
  // characters both of its writers leave the path bare.
  const escaped = (path) => path.replace(/[^\w@%+=:,./-]/gu, "\\$&");
  const quoted = (path) => (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
  const launcher = (folder, slot = "openclaw") => {
    hostPackage(join(folder, "git-install", slot));
    writeFileSync(join(folder, "git-install/openclaw-launcher.mjs"), "");
    return join(folder, "git-install/openclaw-launcher.mjs");
  };
  const checkout = (folder) => join(hostPackage(join(folder, "checkout")), "dist/entry.js");
  const gitWrapper = (command) => `#!/usr/bin/env bash\nset -euo pipefail\nexec ${command} "$@"\n`;
  const terminalCli = (path) => `#!/bin/sh\n# Don't edit\nexport OPENCLAW_PROFILE="\${OPENCLAW_PROFILE:-default}"\nexec ${quoted(process.execPath)} ${quoted(path)} "$@"\n`;
  const shellWrappers = {
    "of install.sh": (folder) => gitWrapper(`node "${checkout(folder)}"`),
    "of a Git update": (folder) => gitWrapper(`/usr/bin/node ${escaped(launcher(folder))}`),
    "of a Git update with the older layout": (folder) => gitWrapper(`/usr/bin/node ${escaped(launcher(folder, "lib/node_modules/openclaw"))}`),
    "of the terminal setup": (folder) => terminalCli(join(hostPackage(join(folder, "it's here")), "openclaw.mjs")),
    "of npm and pnpm": (folder) => (hostPackage(join(folder, "global/5/node_modules/openclaw")), `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")

if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/global/5/node_modules/openclaw/openclaw.mjs" "$@"
else
  exec node  "$basedir/global/5/node_modules/openclaw/openclaw.mjs" "$@"
fi
`),
  };
  for (const [name, wrapper] of Object.entries(shellWrappers)) {
    for (const folder of ["Eva Müller & Co", "plain"]) {
      it(`N58-B-6 N59-B-1: a wrapper ${name} in "${folder}" leads to the host on Linux and macOS`, posixPath, async () => {
        const dir = commandFolder("openclaw", wrapper, folder);
        const runtime = await loadOpenClawGatewayRuntime({ entryPath: join(dir, "missing.mjs"), pathValue: dir, platform: "linux" });
        assert.equal(runtime.sentinel, "host");
      });
    }
  }

  it("N59-B-1: a Gateway started by the launcher of a Git installation finds its own package", async () => {
    for (const slot of ["openclaw", "lib/node_modules/openclaw"]) {
      const entryPath = launcher(makeTempDir("launcher-"), slot);
      const runtime = await loadOpenClawGatewayRuntime({ entryPath, pathValue: "" });
      assert.equal(runtime.sentinel, "host");
    }
  });

  it("N59-B-1: a shell wrapper is read and never expanded, and other packages do not count", posixPath, () => {
    const dir = commandFolder("openclaw", (folder) => {
      mkdirSync(join(folder, "other"));
      writeFileSync(join(folder, "other/package.json"), '{"name":"other"}');
      writeFileSync(join(folder, "other/openclaw-launcher.mjs"), "");
      return `#!/bin/sh\n# exec node ${checkout(folder)}\nexec node $(touch ${folder}/ran)/openclaw.mjs ${folder}/other/openclaw-launcher.mjs "$@"\n`;
    }, "plain");
    assert.equal(openclawHostOnPath({ pathValue: dir, platform: "linux" }), null);
    assert.equal(existsSync(join(dir, "ran")), false);
  });

  it("N60-B-3: a path in a variable of the wrapper leads to the host", posixPath, () => {
    const found = (script) => {
      const dir = commandFolder("openclaw", (folder) => `#!/bin/sh\n${script(hostPackage(join(folder, "host")), folder)}\n`, "it is here");
      return [openclawHostOnPath({ pathValue: dir, platform: "linux" })?.manifestPath, join(realPath(dir), "host/package.json")];
    };
    for (const script of [
      (host) => `ENTRY="${host}/openclaw.mjs"\nexec node "$ENTRY" "$@"`,
      (host) => `export ENTRY='${host}/openclaw.mjs'\nexec node "\${ENTRY}" "$@"`,
      (host) => `DIR="${host}"\nENTRY="$DIR/openclaw.mjs"\nexec node "$ENTRY" "$@"`,
      (host) => `ENTRY=${host.replaceAll(" ", "\\ ")}/openclaw.mjs\nexec node $ENTRY "$@"`,
      (host) => `ENTRY="\${OPENCLAW_ENTRY:-${host}/openclaw.mjs}"\nexec node "$ENTRY" "$@"`,
    ]) {
      const [manifest, expected] = found(script);
      assert.equal(manifest, expected);
    }
    // Which value holds is decided by the shell; the folder of either could be the wrong host.
    const [manifest] = found((host, folder) => `if [ -n "$NEW" ]; then DIR="${host}"; else DIR="${folder}/gone"; fi\nexec node "$DIR/openclaw.mjs"`);
    assert.equal(manifest, undefined);
  });

  it("leaves a wrapper alone that starts something else", () => {
    const dir = commandFolder("openclaw.cmd", (folder) => {
      mkdirSync(join(folder, "other"));
      writeFileSync(join(folder, "other/package.json"), '{"name":"other"}');
      writeFileSync(join(folder, "other/index.mjs"), "");
      return `@node "%~dp0\\other\\index.mjs" "%~dp0\\gone.mjs" %*\r\n`;
    });
    assert.equal(openclawHostOnPath({ pathValue: dir, platform: "win32" }), null);
    const result = openclaw(["--version"], 30_000, { env: { PATH: dir }, platform: "win32" });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "ENOENT");
  });

  it("ships with the plugin", () => {
    assert.ok(DEPLOY_FILES.includes("lib/setup/openclaw-package.js"));
  });
});
