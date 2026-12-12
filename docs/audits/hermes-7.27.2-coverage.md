# PLUR1BUS 7.27.2 for Hermes

The starting point is the published 7.26.0-hermes.0 distribution. The reviewed
OpenClaw input is [merge of PR 323 at 5bc13d9dd1](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/commit/5bc13d9dd133eef674e3deb4a3c0f20042d7a5e6).
The [complete inventory](hermes-7.27.2-upstream-commits.tsv) records the commit,
parents and subject for all 242 commits since v7.26.0 (223 non-merge commits,
399 files). The published v7.27.2 tag resolves to this exact commit.

## Source and runtime

The distribution retains the JavaScript sources, bundled Control UI and
OpenClaw adapter. The differences under lib, engine, adapter and
dist/control-ui are a trailing blank line in lib/local-inference/runtime.js
and [PR 324](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/pull/324).
The latter tolerates a transaction file pruned during a Lance size estimate.
The native media store stages new vectors outside the write transaction.
It rechecks the generation and surviving IDs and digests at cutover.
Deleted rows stay deleted on rollback. New uploads require a fresh plan.
The upstream inventory tests verify the package-specific differences under
scripts and tests separately. Hermes uses its own Python runtime, Dashboard
and Desktop extension. Including an OpenClaw command in npm does not expose
that command in Hermes.

| Upstream change | Hermes implementation | Limits and evidence |
| --- | --- | --- |
| Recall timeout and capture reliability | Separate bounded recall arms, fallback to the primary results, phase timing without memory text | The OpenClaw parallel duplicate-query scheduler is host-specific. Hermes has its own serialized writer and stable IDs. |
| Decision model and relevance | Profile-owned loopback, custom, TypeSafe and off routes. Capture splitting, reminder proposals, T3 emotion and an optional relevance check. Protected top results, confidence and retention floors, shadow mode and time budget | test_decision_7272.py. Explicit TypeSafe key selection and egress settings apply. Legacy chunking credentials alone grant no new use. Local emotion uses the existing task-model fallback where supported. |
| Critical reviews | Time-zone-aware daily budget, bounded newest-first scan for unclassified cards, scoped notification accounting | test_critical_window_7272.py. Delivery remains subject to Hermes Controls authorization. Separate concurrent senders do not reserve a global quota. |
| Shared inference | One checksum-pinned LiteRT-LM process for text, JPEG, PNG and PCM WAV on supported Unix hosts. The local decision service is an independently configured HTTP endpoint. | test_litert_embedding.py. No new executable, automatic download, managed llama-server, GPU host discovery, remote process control or Windows LiteRT socket. |
| Media space | Explicit import and shadow validation, file and storage limits, per-profile SQLite, exact vector search, separate media retention, archives, cleanup, re-embedding, prior generation and rollback, snapshot opt-in | test_media_space.py, test_snapshot.py. No automatic chat attachment ingestion, ffmpeg conversion, caption worker or paid model benchmark. Files remain local to the profile. The service consumes bytes, never file paths. |
| Media recall | Explicit measured thresholds, independent executor, reference-only injection subject to the global budget | test_media_recall.py. Only eligible private primary local sessions. No group, delegated or foreign-profile lookup. No media content or labels sent to the conversation. |
| Text re-embedding | Pinned target and source, resumable staged copy, full backup, table and metadata checks, separate activation, profile-bound credentials, direct HTTP without redirects | test_reembed_metadata_7272.py and test_retrieval_transport_7272.py. Old unactivated stages with a separate metadata table need a fresh plan. Active stores are unaffected. Hermes requires stopped writers. There is no live delta switch or independent OpenClaw Neo vector queue in the native path. |
| Knowledge integration and compaction | Agent-specific 4,000–128,000 token cap (32,000 default), guarded LLM editing, refusal and truncation checks, invalid cache eviction, post-edit evidence checks, offline alignment | test_knowledge_7272.py, test_knowledge_promotions.py. The native private promotion flow keeps one reviewed card per approval and its 256 KiB file limit. No silent mass approval. |
| Skill Workshop | Read-only drift detection for published files, confidence floor plus existing evidence and permission gates | test_skill_workshop_delta.py. Opt-in, preserves local edits. No OpenClaw skill feed, global curator takeover, external skill deletion or blind republishing. |
| User interface | Profile-scoped Desktop and Dashboard controls for knowledge, decisions, media and critical review. Media status, import, search, cleanup and recovery. Diagnostics and local skill drift. Desktop model picker, dimension migration and target storage estimate | test_operator_7272.py, test_hermes023_admission.py and desktop/test-harness.mjs. Remote authorizations and credentials remain with the operator. |
| OpenClaw-only operations | Control UI, Telegram commands, Engine service management, source audits and benchmark tooling travel with the JS sources | The native provider does not patch Hermes core or claim these host facilities. |
