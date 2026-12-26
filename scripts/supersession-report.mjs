#!/usr/bin/env node
import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { hostAgentId } from "../lib/featureModels.js";
import { ROW_VERSION_FIELDS } from "../lib/memory-columns.js";
import { keepRowOfId } from "../lib/recall-pipeline.js";
import { resolveInside, safeAgentId, safeUuidList } from "../lib/sql-safety.js";
import { agentTablesRoot } from "../lib/store-location.js";
import { openSupersessionStore, supersessionHash } from "../lib/supersession-store.js";

const USAGE = "node scripts/supersession-report.mjs --base <baseDbPath> --agent <id> [--namespace <name>] [--count <1–100>] [--source <all|scan|backfill>] [--counts-source <all|scan|backfill>] [--sample-source <all|scan|backfill>]";
const BATCH_SIZE = 50; // At most 100 unique memory IDs per LanceDB read.
const ROW_COLUMNS = ["id", "text", "status", "epistemicStatus", "expiresAt", "validFrom", "validUntil", ...ROW_VERSION_FIELDS];

function excerpt(text) {
  return Array.from(text.replace(/\s+/gu, " ").trim()).slice(0, 160).join("");
}

function verdictSource(value) {
  if (!["all", "scan", "backfill"].includes(value)) throw new Error("invalid verdict source");
  return value === "all" ? undefined : value;
}

async function* checkedLinks(table, edges) {
  const fields = new Set((await table.schema()).fields.map(field => field.name));
  const columns = ROW_COLUMNS.filter(name => fields.has(name));
  async function* check(batch) {
    const ids = [...new Set(batch.flatMap(edge => [edge.older, edge.newer]))];
    const clause = safeUuidList(ids);
    const rows = clause ? await table.query().where(`id IN (${clause})`).select(columns).toArray() : [];
    const byId = new Map();
    for (const row of rows) keepRowOfId(byId, row);
    for (const edge of batch) {
      const older = byId.get(edge.older)?.text;
      const newer = byId.get(edge.newer)?.text;
      const stale = typeof older !== "string" || typeof newer !== "string"
        || supersessionHash(older) !== edge.oldHash || supersessionHash(newer) !== edge.newHash;
      yield { edge, older, newer, stale };
    }
  }

  let batch = [];
  for (const edge of edges) {
    batch.push(edge);
    if (batch.length < BATCH_SIZE) continue;
    yield* check(batch);
    batch = [];
  }
  if (batch.length) yield* check(batch);
}

/**
 * Count verdict revisions and check all latest replacement links in one agent namespace.
 * @param {{base: string, agent: string, namespace?: string, count?: number, source?: string, countsSource?: string, sampleSource?: string}} options
 * @returns {Promise<{countsByDay: object, staleLinks: number, sample: object[]}>}
 */
export async function buildSupersessionReport({
  base, agent, namespace: rawNamespace = "", count = 20, source = "all", countsSource = source, sampleSource = source,
}) {
  if (!base || !Number.isInteger(count) || count < 1 || count > 100) throw new Error("invalid report arguments");
  const agentId = hostAgentId(safeAgentId(agent));
  const namespace = rawNamespace ? safeAgentId(rawNamespace) : "";
  const countsFilter = verdictSource(countsSource);
  const sampleFilter = verdictSource(sampleSource);
  const store = openSupersessionStore(base, agentId, { timeoutMs: 5_000 });
  const report = { countsByDay: {}, staleLinks: 0, sample: [] };
  try {
    report.countsByDay = store?.countsByDay(namespace, countsFilter) ?? {};
    const edges = store?.replacements(namespace, sampleFilter);
    const first = edges?.next();
    if (!first || first.done) return report;
    const flatRoot = namespace && basename(base) !== namespace ? resolveInside(base, namespace) : base;
    const path = resolveInside(agentTablesRoot(base, flatRoot, { namespace }), agentId);
    if (!existsSync(resolveInside(path, "memories.lance"))) throw new Error("memory table missing");
    const { connect } = await import("@lancedb/lancedb");
    const connection = await connect(path);
    try {
      const table = await connection.openTable("memories");
      try {
        function* allEdges() {
          yield first.value;
          yield* edges;
        }
        let seen = 0;
        for await (const { edge, older, newer, stale } of checkedLinks(table, allEdges())) {
          if (stale) report.staleLinks++;
          seen++;
          const slot = seen <= count ? seen - 1 : randomInt(seen);
          if (slot >= count) continue;
          report.sample[slot] = {
            older: edge.older, newer: edge.newer, confidence: edge.confidence, model: edge.model, source: edge.source ?? "scan",
            judgedAt: new Date(edge.at).toISOString(), stale,
            ...(!stale && { olderText: excerpt(older), newerText: excerpt(newer) }),
          };
        }
      } finally {
        table.close();
      }
    } finally {
      connection.close();
    }
  } finally {
    store?.close();
  }
  return report;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      base: { type: "string" },
      agent: { type: "string" },
      namespace: { type: "string" },
      count: { type: "string", default: "20" },
      source: { type: "string" },
      "counts-source": { type: "string" },
      "sample-source": { type: "string" },
      help: { type: "boolean" },
    } });
    if (values.help) console.log(USAGE);
    else {
      if (!/^[1-9]\d{0,2}$/.test(values.count)) throw new Error("invalid sample count");
      const report = await buildSupersessionReport({
        ...values, count: Number(values.count), countsSource: values["counts-source"], sampleSource: values["sample-source"],
      });
      console.log(JSON.stringify(report, null, 2));
    }
  } catch {
    console.error(`Supersession report unavailable. ${USAGE}`);
    process.exitCode = 1;
  }
}
