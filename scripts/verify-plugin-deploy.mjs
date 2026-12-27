#!/usr/bin/env node
// verify-plugin-deploy.mjs — deploy-integrity check for the memory-lancedb-namespaced
// plugin (a.k.a. plur1bus). Run after any repo->extension sync or OpenClaw update,
// before the gateway is (re)started.
//
// Background: on 2026-06-16, lib/neo-arch.js and lib/relevant-memory-context.js in
// the deployed extension were silently overwritten with broken re-export stubs
// (`export * from "../../lib/X.js"`, a path that only resolves inside the repo
// tree, not in the standalone deploy dir). The plugin failed to register on the
// next gateway restart. Root cause + writeup:
// docs/superpowers/plans/2026-06-16-installer-deploy-integrity-followup.md
//
// Usage:
//   node scripts/verify-plugin-deploy.mjs [--repair] [--dry-run] [--expected-version VERSION] [--repo-dir DIR] [--deploy-dir DIR]
//
// Exit code 0 = healthy (or successfully repaired). Non-zero = unresolved violations.
//
// Two tiers:
//   - DEPLOY_FILES (strict): runtime code. Any mismatch fails the check.
//   - Packaged auxiliary files (advisory): everything else package.json `files`
//     ships (CHANGELOG.md, README.md, docs, emotional-state-injector, ...),
//     derived from the source checkout. Reported as STALE/MISSING and, with
//     --repair, refreshed after the strict tier passed — each overwritten file
//     is archived to ~/.openclaw-backups/plur1bus-repair-<ts>/ first. Never
//     deletes anything and never changes the exit code.

import { resolve } from "node:path";
import {
  validateDeployment,
  smokeTestExports,
  DEPLOY_FILES,
  listAuxiliaryPackagedFiles,
  syncAuxiliaryFiles,
  describeAuxiliaryReport,
  repairBackupRoot,
} from "./lib/deploy-integrity.mjs";
import { findDeployDir } from "./lib/find-deploy-dir.mjs";
import { parseScriptArgs } from "./lib/cli-args.mjs";

// Named exports confirmed to exist in the real files (no guessing).
const EXPORT_EXPECTATIONS = [
  { file: "index.js", exports: ["default"] },
  { file: "lib/neo-arch.js", exports: ["buildNeoWorkspaceAliases", "isInjectedContextText"] },
  { file: "lib/relevant-memory-context.js", exports: ["formatRelevantMemoriesContext"] },
  { file: "lib/memory-merge-safety.js", exports: ["isSafeDuplicate", "normalizeMemoryText"] },
  { file: "lib/contradiction-detector.js", exports: ["ContradictionDetector"] },
  { file: "lib/recall-pipeline.js", exports: ["runRecallPipeline", "computeUseAssociative"] },
];

function parseArgs(argv) {
  const { values } = parseScriptArgs(argv, {
    repair: { type: "boolean" }, "dry-run": { type: "boolean" }, "repo-dir": { type: "string" },
    "deploy-dir": { type: "string" }, "expected-version": { type: "string" },
  });
  const repoDir = values["repo-dir"] ?? process.cwd();
  return {
    repair: values.repair === true, dryRun: values["dry-run"] === true, repoDir,
    deployDir: values["deploy-dir"] ?? findDeployDir(repoDir), expectedVersion: values["expected-version"] ?? null,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const deployDir = resolve(opts.deployDir);
  const repoDir = resolve(opts.repoDir);

  console.log(`[deploy-integrity] repo:   ${repoDir}`);
  console.log(`[deploy-integrity] deploy: ${deployDir}`);
  console.log(`[deploy-integrity] mode:   ${opts.repair ? (opts.dryRun ? "repair (dry-run)" : "repair") : "check-only"}`);
  console.log("");

  const report = validateDeployment({
    deployDir,
    repoDir,
    files: DEPLOY_FILES,
    repair: opts.repair,
    dryRun: opts.dryRun,
    expectedVersion: opts.expectedVersion,
  });

  if (!report.preflight.ok) {
    console.log(`  PREFLIGHT FAIL (${report.preflight.reasons.join(", ")})`);
    for (const file of report.preflight.missingSources) console.log(`  MISSING SOURCE ${file}`);
  }

  for (const r of report.results) {
    if (r.ok && r.repaired) {
      console.log(`  FIXED ${r.file}  (was: ${r.reasons.join(", ") || "pre-repair"})`);
    } else if (r.ok) {
      console.log(`  OK    ${r.file}`);
    } else {
      console.log(`  FAIL  ${r.file}  (${r.reasons.join(", ")})`);
    }
  }

  // Advisory tier: refresh only once the strict code tier is healthy, so docs
  // are never pulled from a source the release-identity preflight rejected.
  const aux = listAuxiliaryPackagedFiles(repoDir);
  const auxBackupDir = repairBackupRoot();
  const auxReport = syncAuxiliaryFiles({
    deployDir,
    repoDir,
    files: aux.files,
    refresh: opts.repair && report.ok,
    dryRun: opts.dryRun,
    backupDir: auxBackupDir,
  });
  console.log("");
  console.log("[deploy-integrity] packaged files (advisory):");
  if (opts.repair && !report.ok) console.log("  NOTE    refresh skipped: strict deploy-integrity check failed");
  for (const line of describeAuxiliaryReport(auxReport, aux.errors)) console.log(`  ${line}`);
  if (auxReport.results.some((r) => r.backupPath)) console.log(`  backup → ${auxBackupDir}`);

  const smokeExpectations = EXPORT_EXPECTATIONS.map(({ file, exports }) => ({
    filePath: resolve(deployDir, file),
    exports,
  }));
  const smoke = await smokeTestExports(smokeExpectations);

  console.log("");
  console.log("[deploy-integrity] smoke test (real imports):");
  for (const r of smoke.results) {
    if (r.ok) {
      console.log(`  OK    ${r.filePath}`);
    } else if (r.importError) {
      console.log(`  FAIL  ${r.filePath}  (import failed)`);
    } else {
      console.log(`  FAIL  ${r.filePath}  (missing exports: ${r.missing.join(", ")})`);
    }
  }

  const ok = report.ok && smoke.ok;
  console.log("");
  console.log(ok ? "[deploy-integrity] PASS" : "[deploy-integrity] FAIL");
  if (report.results.some((r) => r.repaired)) {
    console.log("[deploy-integrity] A running gateway still uses the old files. Restart it: systemctl --user restart openclaw-gateway.service");
  }
  // process.exit() does not wait for buffered stdout: after the smoke test has
  // imported native modules, a piped stdout can be non-blocking and the report
  // was cut off mid-list. Flush first, then exit (lingering handles from the
  // smoke imports would otherwise keep the process alive).
  await new Promise((resolveFlush) => process.stdout.write("", resolveFlush));
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error("[deploy-integrity] unexpected error:", err);
  process.exit(1);
});
