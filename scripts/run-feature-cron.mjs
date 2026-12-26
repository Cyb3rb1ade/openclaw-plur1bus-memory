#!/usr/bin/env node

import {
  runFeatureCronCli,
  parseFeatureCronRunnerArgs,
} from "../lib/setup/feature-cron-plugin-runtime.js";
import { isMain } from "./lib/is-main.mjs";

/** Run one model-free feature cron through the public OpenClaw Gateway SDK. */
export async function runFeatureCronRunner(
  argv = process.argv.slice(2),
  { loadGatewayRuntime, write } = {},
) {
  const { agentId, feature } = parseFeatureCronRunnerArgs(argv);
  return runFeatureCronCli({ agentId, feature, loadGatewayRuntime, write });
}

if (isMain(import.meta.url)) {
  try {
    await runFeatureCronRunner();
  } catch (error) {
    // Quiet jobs handle transport failures in runFeatureCronCli. The host
    // may announce stderr, so never copy invalid input or SDK errors here.
    const reason = error?.message === "invalid PLUR1BUS feature cron runner arguments"
      ? "invalid runner arguments" : "runner failed";
    process.stderr.write(`[plur1bus-feature-cron] ${reason}\n`);
    process.exitCode = 1;
  }
}
