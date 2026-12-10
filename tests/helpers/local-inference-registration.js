/** Fakes for registerLocalInference: a host api with a config file, and counters for spawn, fetch and timers. */
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export const OWNER = Symbol.for("plur1bus.openclaw.localInferenceOwner");
export const sha = text => createHash("sha256").update(text).digest("hex");
export const RT_BYTES = "runtime-archive";
export const MODEL_BYTES = "chat-model-bytes";

export function fakeApi({ configBlock, withWriter = true } = {}) {
  const handlers = new Map();
  const services = [];
  const file = { plugins: { entries: { "memory-lancedb-namespaced": { config: configBlock === undefined ? {} : { localInference: configBlock } } } } };
  const api = {
    registrationMode: "full",
    on: (name, handler) => { handlers.set(name, handler); },
    registerService: service => { services.push(service); },
    runtime: withWriter ? { config: { mutateConfigFile: async ({ mutate }) => { mutate(file); } } } : {},
  };
  return { api, handlers, services, file, stored: () => file.plugins.entries["memory-lancedb-namespaced"].config.localInference };
}

export function fakeInstallOptions(counters = {}) {
  const runtime = { file: "rt.tar.gz", size: RT_BYTES.length, sha256: sha(RT_BYTES), server: "bin/server", url: "https://example.invalid/rt" };
  const model = { id: "d1-2b", model: "Fixture chat", file: "chat.gguf", size: MODEL_BYTES.length, sha256: sha(MODEL_BYTES), commercialUse: true, license: "x" };
  return {
    preparationOptions: {
      runtime, models: id => (id === "d1-2b" ? model : null),
      download: async (artifact, path, { onProgress }) => {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(path, artifact === runtime ? RT_BYTES : MODEL_BYTES);
        await onProgress(artifact.size);
      },
      extract: async (_archive, target) => {
        const { mkdir, writeFile } = await import("node:fs/promises");
        await mkdir(`${target}/bin`, { recursive: true });
        await writeFile(`${target}/bin/server`, "x");
      },
    },
    supervisorOptions: {
      restartDelay: 5, probeInterval: 5, startupTimeout: 1_000,
      getPort: async () => 43111,
      fetchImpl: async (url, opts) => {
        counters.loopback = (counters.loopback ?? 0) + 1;
        const child = counters.children?.at(-1);
        if (new URL(url).pathname === "/health") return Response.json({ status: "ok" });
        return new Response(null, { status: opts.headers?.Authorization === `Bearer ${readFileSync(child.keyFile, "utf8").trim()}` ? 200 : 401 });
      },
      spawnImpl: (_path, args) => {
        counters.spawn = (counters.spawn ?? 0) + 1;
        const child = new EventEmitter();
        child.keyFile = args[args.indexOf("--api-key-file") + 1];
        child.args = args;
        child.pid = 5000 + counters.spawn;
        child.kill = () => { queueMicrotask(() => child.emit("close", 0)); return true; };
        (counters.children ??= []).push(child);
        return child;
      },
      setPriority: () => {},
    },
  };
}
