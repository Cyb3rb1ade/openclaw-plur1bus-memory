// Child of tests/media-register-default.test.js: registers the media API and the media worker with a given plugin config and a fake host api,
// records what they register, which timers and fetches they start, and answers the status method once.
import { pathToFileURL } from "node:url";
import { join } from "node:path";

const [root, stateRoot, rawCfg] = process.argv.slice(2);
const load = (path) => import(pathToFileURL(join(root, path)).href);
const cfg = JSON.parse(rawCfg);

const timers = [];
for (const name of ["setTimeout", "setInterval", "setImmediate"]) {
  const original = globalThis[name];
  globalThis[name] = (...args) => { timers.push(name); return original(...args); };
}
let fetches = 0;
globalThis.fetch = async () => { fetches += 1; throw new Error("no fetch expected"); };

const methods = new Map();
const services = [];
const hooks = [];
const api = {
  registrationMode: "full",
  registerGatewayMethod: (name, handler) => { methods.set(name, handler); },
  registerService: (service) => { services.push(service); },
  on: (name) => { hooks.push(name); },
};
const { registerMediaApi } = await load("adapter/openclaw/register-media-api.js");
const { registerMediaWorker, createMediaWorkerBridge } = await load("adapter/openclaw/register-media-worker.js");
registerMediaApi({ api, cfg, deps: { baseDbPath: stateRoot } });
const worker = registerMediaWorker({ api, cfg, host: {}, stateRoot, mediaSpaceHandle: null, bridge: createMediaWorkerBridge() });
const answers = {};
// A status call with a block present loads the admin module on purpose (it reports that block); only the no-block call is part of the parity.
for (const [name, handler] of methods) {
  if (!/status/.test(name) || cfg.mediaSpace !== undefined) continue;
  await handler({ params: {}, respond: (_ok, payload) => { answers[name] = payload; } });
}
const { readdirSync } = await import("node:fs");
process.stdout.write(JSON.stringify({ methods: [...methods.keys()].sort(), services: services.length, hooks, worker: worker === null, timers: timers.length, fetches, answers, files: readdirSync(stateRoot) }));
process.exit(0);
