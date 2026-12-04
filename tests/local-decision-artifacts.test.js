import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runtimeArtifact } from "../lib/local-decision/artifacts.js";
import { downloadPinnedArtifact } from "../lib/local-decision/download.js";
import { extractDecisionRuntime, inspectArchiveListing } from "../adapter/openclaw/local-decision-archive.js";

const content = "fixture payload";
const artifact = {
  url: "https://example.invalid/artifact", size: content.length,
  sha256: createHash("sha256").update(content).digest("hex"),
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "decision-artifact-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "artifact");
}

test("only pinned platforms are supported and Linux requires glibc", () => {
  for (const [platform, arch] of [["linux", "x64"], ["linux", "arm64"], ["darwin", "arm64"],
    ["darwin", "x64"], ["win32", "x64"], ["win32", "arm64"]]) {
    const entry = runtimeArtifact({ platform, arch, glibc: true });
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    assert.ok(entry.url.startsWith("https://github.com/"));
  }
  assert.equal(runtimeArtifact({ platform: "linux", arch: "x64", glibc: false }), null);
  assert.equal(runtimeArtifact({ platform: "freebsd", arch: "x64" }), null);
});

test("wrong size or SHA-256 discards the partial file", async t => {
  for (const [body, code] of [["", "size_mismatch"], ["x".repeat(content.length), "sha256_mismatch"],
    ["x".repeat(content.length + 1), "size_mismatch"]]) {
    const path = await fixture(t);
    await assert.rejects(downloadPinnedArtifact(artifact, path, { fetchImpl: async () => new Response(body) }), { code });
    for (const file of [path, path + ".part"]) await assert.rejects(readFile(file), { code: "ENOENT" });
  }
});

test("interrupted download resumes with a verified HTTP range", async t => {
  const path = await fixture(t);
  const controller = new AbortController();
  const first = content.slice(0, 7);
  const rest = content.slice(first.length);
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(first)); },
  });
  await assert.rejects(downloadPinnedArtifact(artifact, path, {
    fetchImpl: async () => new Response(stream),
    signal: controller.signal,
    onProgress: bytes => { if (bytes === first.length) controller.abort(); },
  }), { name: "AbortError" });
  assert.equal(await readFile(path + ".part", "utf8"), first);
  const progress = [];
  await downloadPinnedArtifact(artifact, path, {
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers.Range, "bytes=7-");
      return new Response(rest, { status: 206, headers: { "content-range": "bytes 7-14/15" } });
    },
    onProgress: value => progress.push(value),
  });
  assert.deepEqual(progress, [first.length, content.length]);
  assert.equal(await readFile(path, "utf8"), content);
});

test("each download read gets a fresh idle deadline and preserves written bytes", async t => {
  const path = await fixture(t);
  const idleTimers = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => {
    if (ms !== 60_000) return timeout(ms);
    const timer = new AbortController();
    idleTimers.push(timer);
    return timer.signal;
  });
  const chunks = [content.slice(0, 7), content.slice(7, 10)];
  const prefix = chunks.join("");
  const rest = content.slice(prefix.length);
  const encoder = new TextEncoder();
  let push;
  const stream = new ReadableStream({ start(controller) { push = controller; } });
  const controller = new AbortController();
  const guard = setTimeout(() => controller.abort(), 1_000);
  t.after(() => clearTimeout(guard));
  const pending = downloadPinnedArtifact(artifact, path, {
    fetchImpl: async () => new Response(stream),
    signal: controller.signal,
    onProgress: bytes => {
      if (bytes === 0) setImmediate(() => push.enqueue(encoder.encode(chunks[0])));
      if (bytes === chunks[0].length) setImmediate(() => {
        idleTimers.at(-2)?.abort();
        push.enqueue(encoder.encode(chunks[1]));
      });
      if (bytes === prefix.length) setImmediate(() => idleTimers.at(-1)?.abort());
    },
  });
  await assert.rejects(pending, { code: "download_idle_timeout" });
  assert.ok(idleTimers.length >= 3);
  assert.equal(await readFile(path + ".part", "utf8"), prefix);
  await downloadPinnedArtifact(artifact, path, {
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers.Range, "bytes=10-");
      return new Response(rest, { status: 206, headers: { "content-range": "bytes 10-14/15" } });
    },
  });
  assert.equal(await readFile(path, "utf8"), content);
});

test("the download idle deadline also bounds the wait for response headers", async t => {
  const path = await fixture(t);
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => timeout(ms === 60_000 ? 10 : ms));
  const controller = new AbortController();
  const guard = setTimeout(() => controller.abort(), 1_000);
  t.after(() => clearTimeout(guard));
  let requestSignal;
  await assert.rejects(downloadPinnedArtifact(artifact, path, {
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      requestSignal = init.signal;
      return new Promise(() => {});
    },
  }), { code: "download_idle_timeout" });
  assert.equal(requestSignal.aborted, true);
});

test("HTTP redirect is rejected before fetching the target", async t => {
  const path = await fixture(t);
  let requests = 0;
  await assert.rejects(downloadPinnedArtifact(artifact, path, {
    fetchImpl: async (_url, init) => {
      requests++;
      assert.equal(init.redirect, "manual");
      return Response.redirect("http://example.invalid/fixture");
    },
  }), { code: "unsafe_redirect" });
  assert.equal(requests, 1);
});

test("archive preflight rejects absolute paths, traversal and links out of the archive", () => {
  const line = "-rwxr-xr-x user/group 10 2026-12-01 10:00 ";
  for (const path of ["/server", "../server", "pkg/../server", "C:\\server"]) {
    assert.throws(() => inspectArchiveListing(path + "\n", line + path + "\n"), { code: "unsafe_archive" });
  }
  assert.throws(() => inspectArchiveListing("pkg/link\n", "lrwxrwxrwx user/group 0 2026-12-01 10:00 pkg/link -> ../../outside\n"), { code: "unsafe_archive" });
  const result = inspectArchiveListing("pkg/server\npkg/link\n", line + "pkg/server\n"
    + "lrwxrwxrwx user/group 0 2026-12-01 10:00 pkg/link -> server\n");
  assert.equal(result.get("pkg/link").target, "server");
});

test("system tar extracts a fixture and preserves a contained library link", {
  skip: process.platform === "win32" && "the fixture uses POSIX symlinks and a tar.gz archive",
}, async t => {
  const archive = await fixture(t);
  const dir = dirname(archive);
  const folder = join(dir, "package");
  await mkdir(folder);
  await writeFile(join(folder, "server"), "fixture");
  await writeFile(join(folder, "lib.so.1"), "library");
  await symlink("lib.so.1", join(folder, "lib.so"));
  const exec = promisify(execFile);
  await exec("tar", ["-czf", archive, "-C", dir, "package"]);
  const output = join(dir, "runtime");
  await extractDecisionRuntime(archive, output, "package/server");
  assert.equal(await readFile(join(output, "package", "server"), "utf8"), "fixture");
  assert.equal(await readFile(join(output, "package", "lib.so"), "utf8"), "library");

  await symlink("../../outside", join(folder, "escape"));
  await exec("tar", ["-czf", archive, "-C", dir, "package"]);
  await assert.rejects(extractDecisionRuntime(archive, output, "package/server"), { code: "unsafe_archive" });
  assert.equal(await readFile(join(output, "package", "server"), "utf8"), "fixture");
});
