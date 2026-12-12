// Child of tests/media-config.test.js: drives the real instance registration with a given config and prints the
// resolved state as JSON. The parent registers a resolve hook that records every module resolved under lib/media/.
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const [root, stateRoot, rawCfg] = process.argv.slice(2);
const load = path => import(pathToFileURL(join(root, path)).href);
const { registerLocalInference } = await load("adapter/openclaw/register-local-inference.js");
const { fakeApi, fakeInstallOptions, OWNER } = await load("tests/helpers/local-inference-registration.js");
const { buildControlPlaneProjection } = await load("lib/control-plane-projection.js");
await load("lib/local-inference/view.js");

const cfg = JSON.parse(rawCfg);
const counters = {};
const host = fakeApi({ configBlock: cfg.localInference });
const instance = registerLocalInference({ api: host.api, cfg, stateRoot, ...fakeInstallOptions(counters) });
instance.registerLifecycle();
await host.handlers.get("gateway_start")();
await new Promise(resolve => setTimeout(resolve, 40));
const snapshot = instance.snapshot();
const projection = buildControlPlaneProjection({ config: cfg });
await host.handlers.get("gateway_stop")?.();
const { readdirSync } = await import("node:fs");
process.stdout.write(JSON.stringify({
  spawn: counters.spawn ?? 0, owner: globalThis[OWNER] !== undefined, files: readdirSync(stateRoot),
  configured: snapshot.configured, awake: snapshot.awake, projectionKeys: Object.keys(projection).sort(), uses: snapshot.instance?.uses ?? null,
}));
process.exit(0);
