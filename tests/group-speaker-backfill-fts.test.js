import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { spawnSyncBounded } from "./helpers/run-sync.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const driver = `
  import assert from "node:assert/strict";
  import { writeFileSync } from "node:fs";

  const [lanceUrl, lexicalUrl, action, ...args] = process.argv.slice(1);
  const lance = await import(lanceUrl);
  const { buildLexicalFtsIndex } = await import(lexicalUrl);
  const db = await lance.connect(process.cwd());
  try {
    if (action === "write") {
      const rows = Array.from({ length: 8 }, (_, id) => ({
        id: String(id), text: "legacy calibration", vector: [0, 1], stamp: 9007199254740993n + BigInt(id),
      }));
      const table = await db.createTable("memories", rows);
      try {
        await buildLexicalFtsIndex(table, { Index: lance.Index });
        const [mode] = args;
        const patched = rows.slice(0, 3).map((row) => ({
          ...(mode === "full" ? row : { id: row.id }), text: "november legacy calibration", vector: [1, 0],
        }));
        const schema = await table.schema();
        const data = lance.makeArrowTable(patched, {
          schema: mode === "full" ? schema : schema.select(["id", "text", "vector"]),
        });
        const result = await table.mergeInsert("id").whenMatchedUpdateAll().execute(data);
        assert.equal(result.numUpdatedRows, patched.length);
      } finally {
        table.close();
      }
    } else {
      const table = await db.openTable("memories");
      try {
        if (action === "optimize") await table.optimize();
        else if (action === "rebuild") await buildLexicalFtsIndex(table, { Index: lance.Index, replace: true });
        else {
          const [limit, term, count] = args;
          try {
            const rows = await table.query().fullTextSearch(term, { columns: "text" }).limit(Number(limit)).toArray();
            assert.equal(rows.length, Number(count));
            assert.equal(new Set(rows.map(({ id }) => id)).size, rows.length);
            assert.ok(rows.every((row) => row.text.includes(term)));
          } catch (error) {
            writeFileSync("query-error.txt", error.message);
            process.exitCode = 1;
          }
        }
      } finally {
        table.close();
      }
    }
  } finally {
    db.close();
  }
`;

// Searching the index a partial-schema merge leaves behind is undefined
// behaviour in Lance 0.26.2: on some machines the query allocates without bound
// and took down the CI runner before the child's time limit expired ("hosted
// runner lost communication", three release runs of v7.21.13). The suite checks
// the full-row merge the backfill uses; the known-bad case is opt-in.
const PARTIAL_MERGE = process.env.PLUR1BUS_TEST_LANCE_PARTIAL_MERGE === "1";

/**
 * Merge three of eight rows, then search after each index stage.
 * @param {object} t Test context for diagnostics.
 * @param {"partial"|"full"} mode Schema of the merged rows.
 * @returns {string[]} Searches that had to pass and did not.
 */
function runFtsMatrix(t, mode) {
  const lanceUrl = pathToFileURL(createRequire(import.meta.url).resolve("@lancedb/lancedb")).href;
  const lexicalUrl = new URL("../lib/recall-lexical-arm.js", import.meta.url).href;
  const failures = [];
  {
    const dir = makeTempDir("group-speaker-fts-");
    const errorPath = join(dir, "query-error.txt");
    // Steps that must succeed get a generous limit for slow runners. Only the
    // searches against the known-bad partial index keep the short one.
    const run = (timeout, ...args) => {
      try {
        return spawnSyncBounded(process.execPath, ["--input-type=module", "-e", driver, lanceUrl, lexicalUrl, ...args], {
          cwd: dir, encoding: "utf8", timeout,
          env: { ...process.env, RUST_BACKTRACE: "0", TOKIO_WORKER_THREADS: "2", RAYON_NUM_THREADS: "2" },
        });
      } catch (error) {
        if (error.code !== "ETIMEDOUT") throw error;
        return { status: null, signal: "timeout", stderr: error.result.stderr };
      }
    };
    const requireSuccess = (...args) => {
      const result = run(60_000, ...args);
      assert.equal(result.status, 0, `${mode} ${args.join(" ")}: ${result.signal ?? ""} ${result.stderr}`);
    };
    requireSuccess("write", mode);
    for (const stage of ["write", "optimize", "rebuild"]) {
      if (stage !== "write") requireSuccess(stage);
      const outcomes = [];
      for (const limit of [5, 9, 30, 100]) {
        for (const [term, count] of [["november", 3], ["legacy", Math.min(8, limit)]]) {
          // A separate child per query keeps the rest of the matrix running
          // even if Lance panics across the native boundary.
          rmSync(errorPath, { force: true });
          const mustPass = mode === "full" || stage === "rebuild";
          const result = run(mustPass ? 60_000 : 6_000, "search", String(limit), term, String(count));
          const details = existsSync(errorPath) ? readFileSync(errorPath, "utf8") : result.stderr;
          const reason = [result.signal, ...details.trim().split("\n").filter(Boolean).slice(0, 3)].filter(Boolean).join(" ");
          outcomes.push(`${limit}/${term}=${result.status === 0 ? "OK" : reason || `exit ${result.status}`}`);
          if (result.status !== 0 && (mode === "full" || stage === "rebuild")) failures.push(`${mode}/${stage} ${outcomes.at(-1)}`);
        }
      }
      t.diagnostic(`${mode}/${stage} ${outcomes.join(" ")}`);
    }
  }
  return failures;
}

test("LanceDB FTS stays searchable after a full-row merge", (t) => {
  assert.deepEqual(runFtsMatrix(t, "full"), []);
});

test("LanceDB FTS after a partial-schema merge is repaired by a rebuild (opt-in: PLUR1BUS_TEST_LANCE_PARTIAL_MERGE=1)", {
  skip: !PARTIAL_MERGE && "set PLUR1BUS_TEST_LANCE_PARTIAL_MERGE=1 to search the known-bad index; the query can exhaust the machine's memory",
}, (t) => {
  assert.deepEqual(runFtsMatrix(t, "partial"), []);
});
