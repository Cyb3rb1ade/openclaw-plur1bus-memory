import { replaceManagedBlock, validTaskMarkers } from "./managed-blocks.js";
import { analysisPairId } from "./record-schema.js";
import { analysisPairEvidence, recordBlock, buildRecordIndex, commonRecordAgentId, unreadableCount, DEEP_ANALYSIS_RECORD_COLLECTIONS } from "./record-index.js";
import { analysisResult, writeRecords } from "./record-writer.js";
import { mutationAllowed } from "../obsidian-mutation-policy.js";

const DEFAULT_MAX_PAIRWISE_RECORDS = 2_000;
const DEFAULT_MAX_BUCKET_SIZE = 200;
const DEFAULT_MAX_PROPOSALS = 500;

function tokenSet(text) {
  return new Set(String(text || "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 2));
}

function jaccardSets(aa, bb) {
  if (!aa.size || !bb.size) return 0;
  const [small, large] = aa.size <= bb.size ? [aa, bb] : [bb, aa];
  let inter = 0;
  for (const token of small) {
    if (large.has(token)) inter += 1;
  }
  return inter / (aa.size + bb.size - inter);
}

function duplicateText(record) {
  // Managed records have an explicit claim boundary. Never compare their
  // boilerplate or evidence when the claim could not be recovered.
  if (recordBlock(record.body)) return record.summary ?? "";
  return [record.summary, record.statement, record.text, record.body]
    .find(value => String(value ?? "").trim()) ?? "";
}

function normalizedDuplicateText(record) {
  return String(duplicateText(record))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function duplicateProposal(a, b, score, agentId) {
  return {
    type: "duplicate_candidate",
    agentId: commonRecordAgentId([a, b], agentId),
    id: analysisPairId("dup", a, b),
    status: "pending",
    risk: "medium",
    summary: "Likely duplicate record candidate.",
    evidence: analysisPairEvidence(a, b),
    sourceRefs: [a.path, b.path].filter(Boolean),
    confidence: Number(score.toFixed(2)),
  };
}

function compareRecords(records, threshold, options = {}) {
  const proposals = [];
  const prepared = records.map((record) => ({
    record,
    tokens: tokenSet(duplicateText(record)),
  }));
  for (let i = 0; i < prepared.length; i += 1) {
    for (let j = i + 1; j < prepared.length; j += 1) {
      const score = jaccardSets(prepared[i].tokens, prepared[j].tokens);
      if (score >= threshold) {
        proposals.push(duplicateProposal(prepared[i].record, prepared[j].record, score, options.agentId));
        if (proposals.length >= (options.maxProposals || DEFAULT_MAX_PROPOSALS)) {
          return { proposals, proposalLimitReached: i < prepared.length - 2 || j < prepared.length - 1 };
        }
      }
    }
  }
  return { proposals, proposalLimitReached: false };
}

function bucketedDuplicateScan(records, threshold, options = {}) {
  const maxBucketSize = Number(options.maxBucketSize || DEFAULT_MAX_BUCKET_SIZE);
  const maxProposals = Number(options.maxProposals || DEFAULT_MAX_PROPOSALS);
  const buckets = new Map();
  for (const record of records) {
    const text = normalizedDuplicateText(record);
    if (!text) continue;
    const key = `${record.type || record.plur1bus_type || "record"}:${text}`;
    if (!buckets.has(key)) buckets.set(key, []);
    const bucket = buckets.get(key);
    if (bucket.length < maxBucketSize) bucket.push(record);
  }
  const proposals = [];
  let bucketedRecords = 0;
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    if (proposals.length >= maxProposals) return { proposals, bucketedRecords, proposalLimitReached: true };
    bucketedRecords += bucket.length;
    const comparison = compareRecords(bucket, threshold, { agentId: options.agentId, maxProposals: maxProposals - proposals.length });
    proposals.push(...comparison.proposals);
    if (comparison.proposalLimitReached) return { proposals, bucketedRecords, proposalLimitReached: true };
  }
  return { proposals, bucketedRecords, proposalLimitReached: false };
}

export function scanSemanticDuplicates(rawConfig, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "vault_write")) {
    return {
      ok: true,
      proposals: [],
      count: 0,
      applied: false,
      reason: "mutation_policy_denied",
    };
  }
  const index = buildRecordIndex(rawConfig, {
    ...options,
    collections: options.collections || DEEP_ANALYSIS_RECORD_COLLECTIONS,
    deepReviewInput: options.deepReviewInput ?? true,
  });
  const records = index.identified.map(record => {
    if (!record.body?.includes("<!-- plur1bus:managed:start")) return record;
    if (!validTaskMarkers(record.body, { taskFile: false })) return record;
    // The configured ID can change. Strip only complete, checksum-verified
    // graph blocks from the comparison copy, including older generations.
    const graph = /<!-- plur1bus:managed:start id="([^"]+)" version="[^"]+" tiers="[^"]+" hash="sha256:[a-f0-9]{64}" -->\r?\n## 🔗 Verwandte Einträge\r?\n[\s\S]*?<!-- plur1bus:managed:end -->/g;
    const body = record.body.replace(graph, (block, id) => replaceManagedBlock(block, { id }, { remove: true }).content);
    return body === record.body ? record : { ...record, body };
  });
  const threshold = Number(options.threshold || 0.75);
  const maxPairwiseRecords = Number(options.maxPairwiseRecords || DEFAULT_MAX_PAIRWISE_RECORDS);
  const pairwise = records.length <= maxPairwiseRecords;
  const scan = pairwise
    ? { ...compareRecords(records, threshold, options), bucketedRecords: records.length }
    : bucketedDuplicateScan(records, threshold, options);
  const exhaustive = pairwise && !scan.proposalLimitReached;
  const proposals = scan.proposals;
  const result = analysisResult(writeRecords(rawConfig, proposals, options));
  return {
    ...result, proposals,
    proposalLimitReached: scan.proposalLimitReached,
    mode: exhaustive ? "exhaustive" : "bounded",
    recordsScanned: records.length,
    bucketedRecords: scan.bucketedRecords,
    skippedExhaustive: !exhaustive,
    maxPairwiseRecords,
    ...unreadableCount(index.unreadable),
  };
}
