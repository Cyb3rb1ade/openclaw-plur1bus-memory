# Hermes 7.29.7 merge and duplicate checks

Compared the native Python baseline `4c479ba820` with the OpenClaw changes from
`v7.29.2` through `d3b9425038`, especially `242261c17b` and `c377e1de5b`.

## Findings and changes

- The native store used a bounded vector search for tool duplicates, trimmed text and allowed automatic synthesis under `autoApply` alone. Exact comparison now folds CRLF and CR only. Lance filters by scope, session, role and text before paging. The writer checks unique identity, ownership, evidence, validity, absolute expiry, protection, conflicts and deletion markers. Bare tool evidence stays separate from host identity. Optional columns are added on the first annotated write.
- An explicit `semantic` policy enables conservative prose variants at cosine similarity of at least 0.95. Automatic synthesis also requires `enabled` and `autoApply`. Only observed user pairs can be synthesized. The model advises, and Hermes preserves the two original texts in order. Durable proposals recheck the role, source snapshot, retained protection, lineage, policy and replacement before retiring a source. A repair alone cannot retire it.
- Manual consolidation previously folded spaces and accepted unknown roles. Owner review now labels both authors and types, permits assistant duplicates only with exact text and keeps pure similarity out of the queue. The persisted proposal list uses the verified groups. Missing verdicts cannot authorize automatic use. A private owner can compare two equally unclassified exact originals.

## Scope and verification

The Hermes implementation deliberately preserves distinct host turn and chunk IDs. It uses a narrower semantic comparison than OpenClaw and rejects arbitrary model rewording. The original source stays available when evidence is ambiguous. Existing proposals without proof of authorship need a fresh preview. Tool annotations are inert and never authorize access or network requests.

Tests use temporary LanceDB 0.34.0 stores, mock embeddings and model decisions, and local review callbacks. They cover actor/session boundaries, claim intervals and expiry, stale approvals, repair and acknowledgement crashes, disjoint sources, role changes, hidden and protected cards, mixed origins, legacy tables and malformed IDs. No production memory, real provider, external delivery or deployment was exercised.

The focused run on Python 3.12 passed 629 tests and 14 subtests across the following Hermes test modules.

```sh
python -B -m pytest -q -p no:cacheprovider plur1bus-hermes/tests/test_{merge_policy_7297,store_merge_7292,store_sessions_7292,owner_review_729,automatic_merge,durable_merge,runtime_7290,scheduled_partitions_7290,scheduled_card_jobs_7295,evidence_7290,security_followup_731}.py plur1bus-hermes/tests/test_{hermes_api_710,valid_time_runtime,epistemic_capture,capture_retry,turn_identity,runtime_provider,runtime_forget_repeat,tombstone,temporal_fallback,critical_workflow,controls,review_routes_7290,review_settings_7290,scheduled_encoding_7295}.py
```
