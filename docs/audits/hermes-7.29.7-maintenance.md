# Hermes 7.29.7 table maintenance and recall diagnostics

Compared OpenClaw `v7.29.2..d3b94250389c`, especially CHANGELOG lines 68 and 356, the fragment compactor, recall phase report and memory dynamics job.

## Compaction

- A private, unbound daily or all-mode run checks the active writer's `memories` and `metadata` tables independently. A quiet agent and a metadata-only agent are eligible. Each check reads the committed fragment count and retained versions under the writer lock, including after a conflict or wait. This accounts for edits, merges, deletions, tombstone replay and metadata writes across process restarts. It does not count attempted writes.
- The existing explicit `maintenance.compaction.enabled` switch, 100-fragment or 500-version thresholds, seven-day retention, 20-hour gate and 300-second writer/retry budget remain in place. A started Lance optimization is synchronous and cannot be interrupted. Missing tables, replaced tables and new writer paths have independent inspection keys. Invalid measurements leave the table untouched and retryable.
- Hermes schedules installed agents individually. The launchd definition starts hourly jobs at minute `17 × agent index mod 60` and daily jobs at local hour 03, minute `(15 + 13 × agent index) mod 60`. There is no startup fleet scan, in-process write counter or compaction trigger on every sixteenth write. Unscheduled agents require an explicit run or an installed job.

## Usage, decay and timing

- Only admitted primary rows from the writer can receive delayed usage credit. The worker checks the original displayed ID and pre-fold source revision, exact actor, active generation, unique canonical and metadata rows, lifecycle, conflicts and current metadata text. Folded sentences keep the leading displayed ID. Replaying a prompt cannot grant a second credit. A failed background operation can still lose a credit. There is no durable usage retry queue.
- Hourly decay keeps its existing 300-row and 120-second defaults, configurable up to 10,000 rows and 240 seconds. The job separates writer, profile, thread and actor cursors, recovery batches and rate gates. The scheduler uses each authorized card's own chat. An ambiguous ID is skipped independently. Deadline checks bound further reads and writes. Interrupted batches recheck the entire original row, including columns outside the JSON metadata. Conflicting state is retained for inspection.
- The numeric `recall phases` line keeps its four original aggregate fields. The breakdown measures foreground wall time for setup, query embedding, first search or fallback, refinement, lexical work, scope expansion, reranking, merging, graph supplementation, neighbor expansion, source hydration, private mood reads and final rendering. Filter time remains a separate field. Concurrent search work counts at dispatch and join only. `otherMs` is the unassigned remainder. Hermes does not infer gateway queue waits or OpenClaw namespace timings.

## Verification

The isolated Python 3.12 run passed 606 tests and 82 subtests across recall, native LanceDB maintenance, snapshots, jobs, owner scopes and episode consumers. Focused probes are in `test_table_maintenance_7297.py`, `test_recall_maintenance_7297.py` and `test_recall_phases_7297.py`. They include a real snapshot restore with a later tombstone, a changed writer, two accounts sharing a scope key, interrupted batches, prompt trimming, timing fallback and corrupted bindings. No live provider, user data or installed scheduler was exercised.
