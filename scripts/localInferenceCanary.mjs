#!/usr/bin/env node
/**
 * scripts/localInferenceCanary.mjs: erzeugt den Referenzvektor (canary.vector) eines Embedding-Profils.
 *
 * Der Besitzer führt das Skript einmal mit dem gepinnten Modell aus, das auf einem eigenen Server läuft,
 * und trägt `canary.vector` in das Profil ein (`localInference.embeddingProfiles[].canary`). Danach prüft
 * die Instanz jeden Endpunkt dieses Profils gegen den Vektor (Kosinus >= canary.minCosine).
 *
 * Aufruf:
 *   node scripts/localInferenceCanary.mjs --base-url <url> --profile-file <profile.json> [--model <name>]
 *     [--api-key-env <NAME>] [--timeout-ms <ms>]
 *
 * Es wird genau eine Anfrage mit fester Konstante gesendet (Präfix des Profils plus CANARY_TEXT),
 * nie Erinnerungstext. Die Adresse folgt derselben Richtlinie wie die Instanz (https, private Netze für http,
 * keine Link-Local- oder Metadaten-Adressen). Der Schlüssel wird nur über den Namen einer Umgebungsvariablen
 * gelesen, nie als Wert, und nie ausgegeben. Gateway-Schlüssel gehören nicht hierher.
 * Ausgabe (stdout): JSON {profile, text, dimensions, vector}.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkCustomEndpoint } from "../lib/decision/endpoint-policy.js";
import { FORBIDDEN_KEY_ENVS, stripBaseUrl } from "../lib/local-inference/endpoint-policy.js";
import { embeddingProbeRequest, parseEmbeddingResponse } from "../lib/local-inference/probe-adapters.js";
import { conformEmbeddingVector, normalizeProfile } from "../lib/local-inference/profiles.js";

const USAGE = "usage: localInferenceCanary.mjs --base-url <url> --profile-file <profile.json> [--model <name>] [--api-key-env <NAME>] [--timeout-ms <ms>]";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function parseArgs(argv) {
  const opts = {};
  const names = { "--base-url": "baseUrl", "--profile-file": "profileFile", "--model": "model", "--api-key-env": "apiKeyEnv", "--timeout-ms": "timeoutMs" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = names[argv[i]];
    if (!key || i + 1 >= argv.length) throw new Error(`unknown or incomplete argument: ${argv[i]}`);
    opts[key] = argv[i + 1];
  }
  if (!opts.baseUrl || !opts.profileFile) throw new Error("--base-url and --profile-file are required");
  return opts;
}

/**
 * Request the reference vector.
 * @param {{baseUrl: string, profile: object, model?: string, apiKey?: string, timeoutMs?: number, fetchImpl?: Function}} input
 * @returns {Promise<{profile: string, text: string, dimensions: number, vector: number[]}>}
 */
export async function requestCanary({ baseUrl, profile, model, apiKey = "", timeoutMs = 60_000, fetchImpl = globalThis.fetch }) {
  const checked = await checkCustomEndpoint(baseUrl);
  if (!checked.ok) throw new Error(`address refused (${checked.reason})`);
  const probe = embeddingProbeRequest({ model: model || profile.model, passagePrefix: profile.passagePrefix });
  const response = await fetchImpl(`${stripBaseUrl(checked.url)}${probe.path}`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify(probe.body),
  });
  if (!response.ok) throw new Error(`server answered HTTP ${response.status}`);
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new Error("response too large");
  let body;
  try { body = JSON.parse(text); } catch { throw new Error("response is not JSON"); }
  const vectors = parseEmbeddingResponse(body, 1);
  if (!vectors) throw new Error("response has no embedding");
  const conformed = conformEmbeddingVector(vectors[0], profile);
  if (!conformed.ok) throw new Error(`vector refused (${conformed.code})`);
  return { profile: profile.id, text: probe.text, dimensions: conformed.vector.length, vector: conformed.vector };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const profile = normalizeProfile(JSON.parse(readFileSync(opts.profileFile, "utf8")), "profile");
  let apiKey = "";
  if (opts.apiKeyEnv) {
    if (FORBIDDEN_KEY_ENVS.includes(opts.apiKeyEnv.toUpperCase()) || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(opts.apiKeyEnv)) throw new Error("this environment variable is not allowed");
    apiKey = (process.env[opts.apiKeyEnv] ?? "").trim();
    if (!apiKey) throw new Error("the named environment variable is empty");
  }
  const result = await requestCanary({ baseUrl: opts.baseUrl, profile, model: opts.model, apiKey, timeoutMs: opts.timeoutMs ? Number(opts.timeoutMs) : undefined });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exit(1);
  });
}
