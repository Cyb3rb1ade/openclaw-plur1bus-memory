import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  applyBenchSupersession,
  buildRecallPipelineExtras,
  loadProdRender,
  parseBenchCliArgs,
  renderProdWithContext,
  sliceUtf16SafeFallback,
} from "../bench/run.mjs";
import {
  buildReportMarkdown,
  parseReportArgs,
  readPackageVersion,
  resolveReportOutputPath,
} from "../bench/report.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix = "plur1bus-bench-7240-") {
  const dir = join(tmpdir(), `${prefix}${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("parseBenchCliArgs: defaults keep legacy cache keys clean (no new pipeline extras)", () => {
  const cli = parseBenchCliArgs([
    "node", "bench/run.mjs", "locomo",
    "--db", "db-capture-jev2",
    "--top-n", "15",
    "--candidate-top-k", "40",
    "--render", "full,prod",
    "--repeat", "3",
    "--auto-policy", "full",
  ], { defaultProdConfigPath: "/tmp/openclaw.json" });

  assert.equal(cli.which, "locomo");
  assert.equal(cli.topN, 15);
  assert.equal(cli.candidateTopK, 40);
  assert.deepEqual(cli.renders, ["full", "prod"]);
  assert.equal(cli.repeat, 3);
  assert.equal(cli.autoPolicy, "full");
  assert.equal(cli.lexicalArm, null);
  assert.equal(cli.adaptiveWidth, null);
  assert.equal(cli.scopeArm, null);
  assert.equal(cli.neighborExpansion, null);
  assert.equal(cli.scopeDisambiguation, undefined);
  assert.equal(cli.chronologicalRender, false);
  assert.equal(cli.supersession, null);
  assert.deepEqual(buildRecallPipelineExtras(cli), {});
});

test("parseBenchCliArgs & buildRecallPipelineExtras: parses all v7.24.0 recall and render flags", () => {
  const cli = parseBenchCliArgs([
    "node", "bench/run.mjs", "locomo",
    "--top-n", "30",
    "--candidate-top-k", "120",
    "--lexical-arm", "on",
    "--lexical-top-k", "40",
    "--lexical-slots", "30",
    "--lexical-timeout-ms", "2000",
    "--lexical-fusion", "rrf",
    "--lexical-min-arm-score", "0",
    "--adaptive-width", "on",
    "--adaptive-min-anchor-score", "0.52",
    "--adaptive-max-memories", "60",
    "--adaptive-max-chars", "36000",
    "--scope-arm", "on",
    "--scope-arm-max-candidates", "15",
    "--neighbor-expansion", "2",
    "--neighbor-max-anchors", "6",
    "--neighbor-max-added", "12",
    "--scope-disambiguation", "off",
    "--chronological-render",
    "--supersession", "on",
    "--supersession-timeout-ms", "200",
    "--supersession-max-inserted", "4",
    "--supersession-predecessor-mode", "always",
  ]);

  assert.deepEqual(cli.lexicalArm, {
    mode: "on",
    fusion: "rrf",
    topK: 40,
    slots: 30,
    timeoutMs: 2000,
    minArmScore: 0,
  });
  assert.deepEqual(cli.adaptiveWidth, {
    mode: "on",
    minAnchorScore: 0.52,
    maxExpandedMemories: 60,
    maxExpandedChars: 36000,
  });
  assert.deepEqual(cli.scopeArm, { enabled: true, maxCandidates: 15 });
  assert.deepEqual(cli.neighborExpansion, {
    enabled: true,
    window: 2,
    maxAnchorRecords: 6,
    maxAddedRecords: 12,
  });
  assert.deepEqual(cli.scopeDisambiguation, { enabled: false });
  assert.equal(cli.chronologicalRender, true);
  assert.deepEqual(cli.supersession, {
    mode: "on",
    timeoutMs: 200,
    maxInserted: 4,
    predecessorMode: "always",
  });

  const extras = buildRecallPipelineExtras(cli);
  assert.deepEqual(extras.lexicalArm, cli.lexicalArm);
  assert.deepEqual(extras.adaptiveWidth, cli.adaptiveWidth);
  assert.deepEqual(extras.scopeArm, cli.scopeArm);
  assert.deepEqual(extras.neighborExpansion, cli.neighborExpansion);
  assert.deepEqual(extras.scopeDisambiguation, { enabled: false });
  assert.equal(extras.candidateHardLimit, 120);
});

test("parseBenchCliArgs: rejects invalid flag values and mismatched sub-flags", () => {
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--lexical-arm", "yes"]), /--lexical-arm/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--lexical-top-k", "20"]), /--lexical-top-k/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--adaptive-width", "auto"]), /--adaptive-width/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--adaptive-min-anchor-score", "0.5"]), /--adaptive-min-anchor-score/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--scope-arm", "maybe"]), /--scope-arm/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--neighbor-expansion", "3"]), /--neighbor-expansion/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--neighbor-max-anchors", "4"]), /--neighbor-max-anchors/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--scope-disambiguation", "auto"]), /--scope-disambiguation/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--supersession", "invalid"]), /--supersession/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--supersession-max-inserted", "3"]), /--supersession-max-inserted/);
  assert.throws(() => parseBenchCliArgs(["node", "run.mjs", "locomo", "--render", "prod2"]), /--prod2-release/);
});

test("renderProdWithContext: applies selectQueryMatchedExcerpt on rank 4+, keeps UTF-16 surrogates intact, and forwards chronological/adaptive options", async () => {
  const dir = makeTempDir();
  try {
    const cfgPath = join(dir, "openclaw.json");
    writeFileSync(cfgPath, JSON.stringify({
      plugins: {
        entries: {
          "memory-lancedb-namespaced": {
            config: {
              recall: {
                fullTextTopRecords: 3,
                fullTextMaxChars: 2000,
                memoriesMaxChars: 12000,
                semanticCompression: { enabled: false },
              },
              recallHedging: { enabled: false },
            },
          },
        },
      },
    }));

    const prodCtx = await loadProdRender(REPO_ROOT, {
      prodConfigPath: cfgPath,
      keepDatePrefix: false,
      chronologicalRender: true,
    });
    assert.equal(prodCtx.settings.supportsQueryExcerpt, true);
    assert.equal(prodCtx.settings.semanticCompression, false);

    const now = Date.UTC(2026, 11, 8, 10, 0, 0);
    const filler = "General kickoff notes about sprint planning and routine status updates across several meetings. ".repeat(5);
    const rank4Text = `${filler}The final encounter deduplication key uses patient_mrn plus facility_code for the A1C numerator report. Follow-up audits verify this exact composite key.`;
    // Place a 2-code-unit emoji right across index 399..400 to test UTF-16 safe slicing.
    const emojiBoundaryText = `${"a".repeat(399)}🚀 trailing content after surrogate boundary that exceeds 400 chars.`;

    const mkMem = (id, text, score, offsetMs = 0) => ({
      entry: {
        id,
        category: "fact",
        origin: "group",
        text,
        summary: text.slice(0, 380),
        createdAt: now - offsetMs,
        memoryStrength: 1.0,
        status: "active",
      },
      score,
      source: "vector",
    });

    const memories = [
      mkMem("m1", "Top hit 1 about quarterly roadmap.", 0.95, 300_000),
      mkMem("m2", "Top hit 2 about dashboard latency.", 0.90, 200_000),
      mkMem("m3", "Top hit 3 about release checklist.", 0.85, 100_000),
      mkMem("m4", rank4Text, 0.72, 60_000),
      mkMem("m5", emojiBoundaryText, 0.68, 30_000),
    ];

    const rendered = renderProdWithContext(memories, now, prodCtx, {
      query: "Which deduplication key is used for the A1C numerator report?",
      adaptiveWidth: { widened: true },
      adaptiveMaxChars: 28_000,
      chronologicalRender: true,
    });

    assert.equal(rendered.promptMemories, 5);
    assert.ok(rendered.excerptedCount >= 1, "rank 4 record should receive a query-matched excerpt");
    assert.match(rendered.block, /patient_mrn plus facility_code/);
    assert.match(rendered.block, /SCOPE CHECK:/);
    assert.equal(hasLoneSurrogate(rendered.block), false, "rendered block must contain no lone UTF-16 surrogates");

    // Verify fallback UTF-16 slicing directly across a surrogate boundary as well.
    const safe = sliceUtf16SafeFallback(`${"x".repeat(399)}🚀end`, 0, 400);
    assert.equal(safe.length, 399);
    assert.equal(hasLoneSurrogate(safe), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderProdWithContext: forwards chronologicalGrouping and relativeFreshness to formatRelevantMemoriesContext", () => {
  let capturedOpts = null;
  const stubCtx = {
    fn: {
      frameRecallConfidence: (items) => ({ items }),
      compressMemorySlotsForPrompt: () => [],
      generateSummary: (t) => t,
      sliceUtf16Safe: sliceUtf16SafeFallback,
      selectQueryMatchedExcerpt: null,
      cleanQueryForEmbedding: null,
      formatRelevantMemoriesContext: (items, opts) => {
        capturedOpts = opts;
        return items.map((it) => `<memory-record id="${it.id}">${it.display}</memory-record>`).join("\n");
      },
    },
    settings: {
      hedging: false,
      hedgingOpts: {},
      fullTextTopRecords: 3,
      fullTextMaxChars: 2000,
      displayChars: 400,
      semanticCompression: false,
      tokenBudget: 240,
      memoriesMaxChars: 12000,
      fadedThreshold: 0.25,
      summaryMaxWords: 150,
      keepDatePrefix: false,
      chronologicalRender: false,
    },
  };

  renderProdWithContext(
    [{ entry: { id: "a", category: "fact", origin: "dm", text: "Hello", createdAt: 1000 }, score: 0.9, source: "vector" }],
    2000,
    stubCtx,
    { query: "Hello", chronologicalRender: true },
  );
  assert.equal(capturedOpts.chronologicalGrouping, true);
  assert.equal(capturedOpts.relativeFreshness, true);
});

test("applyBenchSupersession: fails open without creating files when sidecar does not exist", async () => {
  const dir = makeTempDir();
  try {
    const memories = [{ entry: { id: "m1", text: "alpha" }, score: 0.8 }];
    const res = await applyBenchSupersession({
      memories,
      supersessionCfg: { mode: "on", baseDir: dir },
      supersessionRuntime: {
        supersessionDirectory: (base, agent) => join(base, "_supersession", agent),
        resolveSupersessionConfig: (c) => c,
        applyAuthoritativeSupersession: () => { throw new Error("should not be called without sidecar"); },
      },
      storeDir: dir,
      table: null,
      agentId: "bench-locomo",
      query: "alpha",
      logger: {},
    });
    assert.equal(res.applied, false);
    assert.equal(res.reason, "no-sidecar");
    assert.equal(res.memories, memories);
    assert.equal(existsSync(join(dir, "_supersession")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bench/report.mjs: resolves relative/BENCH_HOME/BENCH_RESULTS_DIR/--out paths and writes report cleanly", () => {
  const dir = makeTempDir();
  try {
    const outByResultsDir = resolveReportOutputPath({ env: { BENCH_RESULTS_DIR: join(dir, "custom-res") } });
    assert.equal(outByResultsDir, join(dir, "custom-res", "REPORT.md"));

    const outByBenchHome = resolveReportOutputPath({ env: { BENCH_HOME: join(dir, "bh") } });
    assert.equal(outByBenchHome, join(dir, "bh", "results", "REPORT.md"));

    const parsed = parseReportArgs(["--out", join(dir, "nested", "my-report.md"), "a.jsonl", "b.jsonl"], {});
    assert.equal(parsed.outPath, join(dir, "nested", "my-report.md"));
    assert.deepEqual(parsed.files, ["a.jsonl", "b.jsonl"]);
    assert.equal(parsed.write, true);

    const sampleJsonl = join(dir, "locomo-sample.jsonl");
    writeFileSync(sampleJsonl, [
      JSON.stringify({ id: "c#0", category: "locomo-cat4", abstention: false, correct: true, evidenceHit: true, response: "Blue", recalled: 15, recallMs: 120, rerankApplied: true }),
      JSON.stringify({ id: "c#1", category: "locomo-cat1", abstention: false, correct: false, evidenceHit: true, response: "I don't know", recalled: 15, recallMs: 180, rerankApplied: true }),
    ].join("\n") + "\n");

    const md = buildReportMarkdown([sampleJsonl], { benchHome: dir, nowIso: "2026-12-08 06:00" });
    const pkgVersion = readPackageVersion(REPO_ROOT);
    assert.ok(md.includes(`PLUR1BUS ${pkgVersion}`));
    assert.equal(md.includes("/root/plur1bus-bench/"), false, "must not hardcode legacy /root/plur1bus-bench/");
    assert.equal(md.includes("7.12.61"), false, "must not hardcode stale 7.12.61 version");
    assert.match(md, /50\.0 %/);

    const cliOut = join(dir, "cli-out", "REPORT.md");
    execFileSync(process.execPath, [join(REPO_ROOT, "bench/report.mjs"), "--out", cliOut, sampleJsonl], {
      env: { ...process.env, HOME: dir },
      encoding: "utf8",
    });
    assert.equal(existsSync(cliOut), true);
    assert.match(readFileSync(cliOut, "utf8"), /LOCOMO/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
