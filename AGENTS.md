# PLUR1BUS — Agent Development Guide

This document supplements `README.md` with build steps, conventions, and agent-focused guidance for the PLUR1BUS memory plugin.

## Releases and deploy

- Since 7.21.0 there is one line: `main`. Work happens on branches from
  `main`; a release is a version bump merged into `main` plus a tag `vX.Y.Z`
  on that merge commit. Deployments check out that tag; nothing is deployed
  from a branch or a working tree.
- The separate release line (`release/*` branches, tags up to `v7.20.10`,
  old single-file `index.js` layout) is retired. Do not cut releases there and
  do not write `port(<version>)` commits any more.
- GitHub Packages is published by the `github-packages` job of `plugin-release.yml` on the tag push (automatic token, the GitHub Release's tarball, integrity read back). The manual `npm publish` to npm.pkg.github.com is only the fallback in `docs/release-checklist.md`. If the job fails, use "Re-run failed jobs", never "Re-run all jobs". Prereleases and versions below the highest x.y.z never become `latest`: the job fails, and they are published by hand under their own dist-tag.
- New runtime files must be listed in `DEPLOY_FILES`
  (`scripts/lib/deploy-integrity.mjs`); the deploy verifier copies and checks
  exactly that list. `protect-plur1bus-deploy.sh` uses the `DEPLOY_FILES` of
  its source and keeps no list of its own.

## Architecture Overview

PLUR1BUS is an OpenClaw v6 plugin that provides per-agent long-term memory using:

- **LanceDB** — authoritative store, per-agent isolated tables (`{baseDbPath}/{agentId}/`)
- **Obsidian Bridge** — human-readable Markdown vault mirror, bidirectional sync
- **Memory Graph** — semantic, entity, emotional, and episode edges between memory cards
- **Telegram/Chat Commands** — user-facing inspection and editing without leaving the chat
- **Background Jobs** — daily consolidation, critical-push classification, skill mining, REM dreaming

## Engine consumers and layout

- **Harness engine pin**: `PLUR1BUS-Harness` pins this repository by commit in
  its own `packages/core/package.json`. That pin, the engine contract version
  (`types/engine.d.ts`) and the Rust engine's references/goldens move together
  in the Harness repo; never change contract, engine schema or recall
  behaviour here without noting it for the Harness pin.
- **Hermes**: the Hermes memory plugin lives on `codex/hermes-*` branches and
  `X.Y.Z-hermes.N` tags, built on the retired release line. Keep those
  branches.
- **Layout**: code that touches the OpenClaw `api` goes to `adapter/openclaw/`;
  `engine/` and `lib/` stay host-neutral (`lint-no-api-outside-adapter`,
  `lint-engine-imports`), outbound HTTP goes through `hostFetch`
  (`lib/host-network.js`), file modes through `lib/platform.js`.

## Embedding-Cache v2

`lib/embedding-cache.js` provides the embedding cache with the following behavior:

- **In-memory layer** — LRU+TTL, bounded by `embeddingCacheMaxEntries`.
- **Persistent SQLite layer** — optional, uses Node.js built-in `node:sqlite` (no external dependency). Enabled with `embeddingCachePersist: true`. WAL mode, `busy_timeout`, atomic UPSERT, `auto_vacuum=INCREMENTAL`.
- **Cache key** — `provider + model + dimensions + scopeId + cacheVersion + identityHash + sha256(text)`. `scopeId` is the agent id when `embeddingCacheScope: "agent"` (default) or `"shared"` when scope is shared.
- **Request coalescing** — identical cache keys share one in-flight compute promise; errors are not cached.
- **Size limits** — `embeddingCacheMaxBytes` with soft target at 90% and hard stop on persist writes when the limit is reached.
- **Metrics** — counters for hits, misses, persist hits/writes/skips, coalesced requests; enabled with `embeddingCacheMetrics: true`.
- **No plaintext by default** — `debug_text` is only stored when `embeddingCachePersistDebug: true`.

## LLM-Result-Cache

`lib/llm-result-cache.js` provides an exact, agent-scoped cache for deterministic internal LLM transformations:

- **Purpose allowlist** — only the purposes in `LLM_RESULT_CACHE_PURPOSES` are cached; unknown or missing purposes always bypass the cache (fail-open to live calls). Main chat, critical classification, dream narratives, and other non-deterministic paths are never cached.
- **Cache key** — SHA-256 over `cacheVersion + purpose + scopeId + endpoint + credentialHash + model + messages + maxTokens + temperature + jsonMode + disableThinking + headersHash`. Prompts, credentials, and headers enter the key only as hashes; model/credential rotation invalidates automatically.
- **In-memory layer** — LRU with absolute TTL (`llmResultCacheTtlMs`, clamped to 60 s–7 d, default 24 h), bounded by `llmResultCacheMaxEntries` (clamped to 0–10,000, default 256; clamping logs a warning).
- **Persistent SQLite layer** — optional (`llmResultCachePersist: true`), uses Node.js built-in `node:sqlite` (requires Node ≥ 22.22; older Node falls back to memory-only). WAL mode, `busy_timeout`, atomic UPSERT, `auto_vacuum=INCREMENTAL`. Stores hashed keys, response text, and usage metadata — never prompts, credentials, or headers. Files at `llm-result-cache-v1/{agentId}.db` (dir `0o700`, file `0o600`); note that response text is stored as plaintext (opt-in).
- **Size limits** — `llmResultCacheMaxBytes` (clamped to 0–1 GiB, default 64 MiB) with soft target at 90% and hard skip on persist writes when the limit is reached.
- **Request coalescing** — identical cache keys and timeouts share one in-flight compute promise; errors and invalid results (empty text, malformed JSON-mode output) are never cached.
- **Lifecycle** — expired rows are swept on open and close; `close()` drains in-flight writes before closing handles and is registered via `registerGatewayShutdown`. Cache defects must never block capture, recall, or the message flow — all failure paths degrade to live calls.
- **Metrics** — per-scope counters for hits, misses, persist hits/writes/skips, coalesced requests, and avoided tokens; enabled with `llmResultCacheMetrics: true` (default), surfaced via `/state`.

## Shared inference instance (7.27.0)

Details: `docs/local-inference.md`, `docs/security-local-inference.md`.

- `lib/local-inference/*` is the runtime (selector, queue, probes, endpoint policy); `adapter/openclaw/register-local-inference.js` is the controller, `local-inference-supervisor.js` starts the managed llama-server slots, `register-instance-api.js` holds the CLI verbs and gateway methods. `scripts/localInferenceCanary.mjs` checks reference vectors.
- Everything is opt-in: without `localInference` config nothing is installed, downloaded, started or probed.
- Install, download, start, stop, endpoint changes and egress confirmations need `operator.admin` (CLI or dashboard), never a chat command.
- Every endpoint needs a data-egress confirmation bound to its host hash, also inside a tailnet. Without it the endpoint is blocked and never chosen.
- Key names of another address (`FORBIDDEN_KEY_ENVS`) are never sent to an instance endpoint or to a re-embedding target with its own `baseUrl`.
- The decision controller never starts a second server; it uses the instance's slot.

## Re-embedding (7.27.0)

Everything is opt-in: without a call to `plur1bus-reembedding` or a dashboard action nothing changes from 7.26.1. See `docs/reembedding.md`.

- **Flow:** plan (token, hash only on disk) -> copy driver (`lib/reembedding/copy-driver.js`, delta passes, short freeze under the maintenance gate) -> `ready_to_switch` -> Neo sidecar -> switch (merge into the `embedding` block) -> probe. Switch-back via `rollbackSwitch` needs `acknowledgeLostWrites`. Discard/cleanup remove `generations/<id>/` with an audit entry.
- **Neo vectors** (`lib/reembedding/neo-sidecar.js`): candidate-index statements are re-embedded into `generations/<id>/neo/<workspace>/`. Never `rebuildCandidateIndex`, never from the journal. State lives in `generations/<id>/neo/state.json`, not in the migration state store (the copy driver holds that revision). A migration with `receipts.copy` may only switch when the sidecar is `complete` or `skipped` and some workspace has vectors; legacy migrations are ignored.
- **Space marker** (`lib/neo-vector-space.js`): `vector-space.json` per Neo workspace plus a per-root registry set by the engine. A mismatching sidecar reads as empty and is never appended to (`readVectorIndex`/`appendVectorsToSidecar`). Adopt/restore run under the workspace write lock; marker first on adopt, index first on restore. No marker or no registered space means 7.26.1 behaviour. New code that reads or writes the vector index must go through `readVectorIndex`/`appendVectorsToSidecar`, not the raw reader.
- **Derived indexes** (`lib/embedding-space.js`): `link-index.json`, `semantic-lens-index.json` and the link checkpoint carry `embeddingSpace`. Unstamped stays valid until a generation is active; a stale link index loads as empty entries (never reuse hash-skip across spaces); a stale Lens index gives base recall (`stale_index`), including the CRR raw-file path. New writers of these files must stamp via the existing save functions.
- New runtime files are in `DEPLOY_FILES`; the switch/recovery hooks are `prepareNeoSidecar`/`revertNeoSidecar`.

## Media space (7.27.0)

Details: `docs/media-space.md`, `docs/local-inference.md`, `docs/security-local-inference.md`. Everything is opt-in: without a `mediaSpace` block and without the new `localInference` keys (`uses.mediaEmbedding`, `uses.imageDescription`, `local.slots.media|vision`, `local.litert`) nothing in `lib/media/*`, `engine/store/media-db.js`, `engine/capture/media-intake.js`, `engine/jobs/media-*`, `lib/providers/embedding-media-inference.js` is imported, and no timer, fetch, spawn or file appears. Imports happen only as `await import()` behind `cfg.mediaSpace.enabled === true` (source test over `readRuntimeSources()`).

- **Recall is not part of this stage.** `mediaSpace.recall.*` is normalised and stored but read by nothing. Never touch `engine/recall/assemble-prompt-context.js`, `lib/recall-pipeline.js`, `engine/recall/namespace-recall.js`, `engine/recall/recall-params.js` or `engine/recall/warm-recall-path.js` for media in a non-recall package; the guard tests grep them for `mediaSpace`, `lib/media/` and `recall-media-`.
- **Store:** `{baseDbPath}/_media/<agentId>/` (768 d, own embedding identity, blobs below `blobs/`), queue `{baseDbPath}/.media-queue/<agentId>/`. Names starting with `_` or `.` skip the text inventory; never put media rows into the text store. `MemoryDB` takes `extraFields` (default none) and `AgentDbPool` passes it through; the text schema gets no new column. The media pool carries the maintenance-gate `writeGate`. Reads use a read-only pool that never creates a directory or table.
- **Config:** one global block, stores per agent. Measured thresholds (`recall.relativeGate`, `minScore`, `maxSlots`, `armTimeoutMs`, `warmWindowMs`) stay `null` until the measurement run; operating limits (`maxFileBytes`, `maxAudioSeconds`, `maxImagePixels`, `maxBlobBytes`, `maxStoreBytes`, `describe.maxPerHour`) are set by the admin and required for `capture.mode: on` / `describe.enabled`. `capture.mode: on` also needs `--shadow-evaluated` on first activation and stamps `sinceMs`.
- **Capture:** `agent_end` only enqueues jobs (no hashing, decoding or embedding in the hook). Chat kind comes from `chatContextFromSessionKey`, never from `requesterOrigin` or `senderIsOwner`; `channel` and unknown are refused, `group` needs the admin switch, a direct chat needs a proved principal (fail closed, not retried). Type comes from magic bytes, never from `kind` or `contentType`. Never resolve `media://` ids through the host's cross-account lookup.
- **Worker:** `engine/jobs/media-embed.js` and `media-describe.js` run from `register-media-worker.js` (one unref'd timer). They are not in `JOB_TABLE` (the job registry test pins 20 names) and not in `REQUIRED_FEATURE_CRONS`. `/plur1bus media status|run|reconcile` is its own command branch. The worker pauses under the maintenance gate and during delete or re-embedding.
- **Instance:** media and vision needs run only on their own slots/endpoints, never on the text or chat slot. Each purpose has its own egress confirmation (text, media, description); the media confirmation also covers the request texts (O-27). `litert-lm serve` has no auth, binds `127.0.0.1` only, and resolves URLs and file paths itself: send data URIs only. The LiteRT lock file's sha256 is pinned in `litert-install.js`; update both together. Never store or log raw LiteRT stdout/stderr: it contains the whole request (drop `Error during inference` lines, redact base64, truncate).
- **ffmpeg:** admin switch only, detected never downloaded; fixed argument list, no shell, `-f` forced from the sniff, stderr never stored. OGG/Opus and WebP are rejected as `no_decoder` without it.
- **Delete:** hard path (`lib/media/delete.js`): ACL, archive (with blob copy), backup JSONL, table rewrite (`createTable` overwrite, not `delete` + `optimize`), blob removal, version cleanup, data-file scan, audit. A finding or a busy lock is `delete_incomplete`. Snapshots are never changed (only listed); the media archive expires after `storage.archiveRetentionDays` (default 30).
- **Re-embedding:** `space: "media"` runs only when the caller injects the media parts (`dependencies.mediaSpace`, `rowEmbedders.media`, `sourceFilter`); source is the blob copy, rows without a usable copy stay behind and are reported (`blob_missing`, `too_large`, `no_decoder`). `media reembed` is wired through `lib/media/reembed-runtime.js` (dynamic import behind `mediaSpace.enabled`, admin action only, worker paused for the run); a row that fails for good while embedding is excluded (list file per migration, reported as `embed_failed`) and never aborts the run. The run ends at `ready_to_switch`; the old space stays active until an admin switches (see Media generations).
- **Media generations (B1-13):** the active generation is in `_media-reembedding/media-space/control/active-generation.json` (`lib/media/generation-register.js`, global, atomic, `epoch`); no file means the old room `_media/<agent>`, blobs always stay in `_media/<agent>/blobs`. `switch` (plan token, read hidden from stdin) seals the store and commits the register; the new generation applies only after a gateway restart (`restartRequired`, compared by room key, not epoch), so restart when no chat runs. Writers stay sealed until then, delete and probes keep working. The way back loses rows (`switchback --preview`, then `--acknowledge-lost-writes`); the lossless way is `rollback` (a counter-migration). Discarding the old generation needs the one-time `discard-previous` token and, when rows stayed behind (B-11), `--delete-stranded` (each row through the hard delete path); `rolledBack` needs `--confirm-unique-rows`. Hard deletes reach every generation that can hold the row. The 30-day archive/blob-copy period covers deleted rows only, never a generation you keep. Run `ffmpeg` on before planning, or audio and WebP rows stay behind as `no_decoder`. The app card (`renderMediaCard`, group `data-media-group="reembed"`) shows buttons by `reembed.latest.can`; tokens are fetched inside `runMedia` (`tokenFor`) and never enter state or DOM; the SSR card only reads.
- **Bench:** `bench/media-bench.mjs` rebuilds query vector, search and fusion itself and loads no plugin code. `BENCH_*` keys only, never gateway keys, never `openclaw infer model run --agent <productive agent>`; name the rerank model with `--rerank-model`. The corpus is not in git, only `bench/data/media/manifest.json`.
- New runtime files (including the LiteRT lock file) are in `DEPLOY_FILES`; new shipped docs need no manifest entry. Do not change version pins in a media package.

## Skill Workshop sync and archived targets (7.27.0)

Host: OpenClaw 2026.12 `skills.workshop.*` (changes are immediate and undoable; the curator archives skills unused for 30 days). Details for operators are in `docs/skill-workshop-sync.md`.

- **Fixes without a switch:** a target is archived only when the host list says `live === false`; typed codes (`workshop_target_archived`, `workshop_base_changed`, `workshop_revision_changed`, `workshop_draft_queue_full`, ...) travel from `lib/setup/skill-workshop-plugin-runtime.js` to the dashboard (`skill_*` result codes, `RPC_RESULTS_DE`) and Telegram. Reject never reads live. Retire runs through `skills.workshop.archive` plus an audit entry, never `rmSync` (only the legacy `skills/` path still deletes). The retired-API memo (`skills.proposals.*`) lives per host runtime object, 6 h. A `applyDraft` on an archived name creates the skill anew; archive versions stay.
- **Sync is an option (`skillMiner.hostSync.enabled`, default off).** Without it nothing may ask the host more often than before: the sync module is imported dynamically on first use only, the `.reason` prefix `PLUR1BUS skill miner:` and the ledger fields `changeId`/`versionId` are written only with the switch (tests count host calls). With it, one round is one `changes` call (`limit: 500`, **never** `beforeMs`) plus one `list`; new rows are found by comparing the id set (`seenChangeIds`), never by "stop at the first known id", because the host inserts rows of different skills out of time order. Rounds run before the miner, on dashboard open (2.5 s limit), on demand and after own actions; there is no timer and no `skill_changed` hook.
- **Sidecar:** `<ledgerDir>/.adaptive-learning/skill-workshop-sync.json` (file 0600, dir 0700, atomic). Display cache only: it grants no right, the ledger is never rewritten from it (`host_archived` is display only, `hostState` is computed in the projection). Host text in it is untrusted and bounded. Own writes of one agent run inside the sync's per-agent queue; `ownAction` must never throw (the host change already happened).
- **Origin:** an event is "PLUR1BUS" only with proof (change id in `ownChangeIds` or a ledger binding); the prefix is a display hint. Origin of stored `user` events is re-evaluated on every round.
- **Admin actions** (`operator.admin`, dialog plus a confirmation field, all checks repeated server-side): `skill.restoreApprove` (archive version vs `baseContentHash`, a fresh `list` right before `restore`, then the normal approval; a failed approval leaves the skill restored and the proposal pending), `skill.draft.apply` (refused with `skill_draft_stale` when the skill changed after the draft unless `ack=apply-draft-overwrite`; a missing feed counts as stale) and `skill.draft.discard`. `skill.sync` is a plain write that only reads. Telegram has `skills host` (read) and `skills restore <id>` (human turn, admin, nonce through `skills confirm`); foreign drafts are never applied from Telegram.
- **Confidence floor:** `skillMiner.autoApplyMinConfidence` (default off) is ANDed with the evidence rule and never replaces it; a missing confidence is below the floor; humans ignore it.
- `lib/setup/skill-workshop-sync.js` and `lib/setup/skill-workshop-host-actions.js` are in `DEPLOY_FILES`. The dashboard app (`dist/control-ui/jev-key/*`) is maintained by hand: new `t()` keys go into both languages of `i18n.js` (no key twice) and new result codes into `catalog-de.js`.

## Skill default (7.27.0)

- **S-5 "PLUR1BUS leads":** Skill Workshop mode `propose` (`plugins.entries.skill-workshop.config.autonomous.mode`) plus `skillMiner.hostSync.enabled = true`. The schema default of `hostSync.enabled` stays `false`. The plugin never writes either value by itself (not at start, engine build, dashboard load, miner run or selftest); only a user action does: dashboard button (`skill.default.apply`, admin tier), confirmed chat command (`/plur1bus setup skills [status|revert]`, nonce bound to `userId + chatId`), or the Host-Addons installer.
- **One writer:** `createSkillDefaultMutator` (`lib/setup/skill-default.js`, in `DEPLOY_FILES`) is built once in `create-engine.js` and shared by dashboard and chat (single-flight `in-progress`, one retry on `ConfigMutationConflictError` then `conflict`, never overwrites; result codes `applied`, `nothing-to-do`, `conflict`, `in-progress`, `forbidden`, `restart-announced`; the last one is derived from the host's `followUp`). One `mutateConfigFile` call, exactly the two keys, `afterWrite: {mode: "restart"}` (a controlled restart, not a hot reload; measured on OpenClaw 2026.12.4, systemd and a forced restart during a live agent run are not measured). `/plur1bus setup skills revert` deletes both keys (never writes an explicit `auto`/`false`).
- **Mode:** `hostSkillWorkshopMode()` in `create-engine.js` stays fail-closed (missing or invalid means `propose`, legacy key honoured) and gates only auto-apply. Display and notices read `resolveHostSkillWorkshopState()` / `hostSkillWorkshopEffectiveMode()`: no entry means `auto` (as the host), no legacy fallback (`legacyIgnored` is reported), no config handle means `unknown`, which no surface reads as `auto` or `propose`. An observed host mode from the sync wins over the config-derived one; both are shown when they differ.
- **Notices** (`skillCuratorNotice`): `skill-curator-auto` (mode `auto`, miner on) and `skill-sync-off` (mode `propose`, sync not true); dashboard (skills tab and overview, once per view), selftest warnings, `/plur1bus setup skills status`. They change nothing.
- **Dismissal** lives in `<baseDbPath>/skill-default-notice.json` (installation-wide, `0600`, `resolveInside`, `atomic-json.js`), never in the config. `skill.default.dismiss` is a plain write that works in every `controlUi.writeActions` mode through its own gateway method `plur1bus.control.dismissSkillNotice` (scope `operator.write`). The installer's `declined` is deliberately unknown to the plugin.
- New client strings go into both languages of `dist/control-ui/jev-key/i18n.js`; result codes into `RESULTS` and `RPC_RESULTS_DE`. Admin hints with commands keep their backticks in the catalog and are rendered with `richText()` (DOM nodes, no markup sinks).

## Recall boosters (additive only)

These features sit **after** normal recall and only append results. They must never replace primary recall or write memory data.

### Semantic Lens

- `discover-semantic-links` builds the private index under `<baseDbPath>/_semantic-lens/` for the current agent and workspace. Lens and CRR use `semanticLensStorage`. The old workspace index is a read-only fallback until the first build.
- Adds community/bridge/faded memories after normal recall; dedupes against base recall IDs.
- Default `enabled: true`; caps `maxLensMemories: 3`, `maxBridgeMemories: 2`, `maxFadedMemories: 1`, `maxCommunities: 2`.
- Hydrated raw rows must pass the canonical request ACL before Lens projection or selection quotas; index membership grants no access.
- One batched read, hard timeout 50 ms; rows checked by then are kept, an error returns base recall unchanged.
- No writes, no live graph recompute, no second recall path.
- The nightly build and REM dreams read neighbours with `nearestNeighbours` (`lib/nearest-neighbours.js`), many rows per table scan. Do not go back to one vector search per memory: without a vector index each one scans the whole table.

### Conversation Reactivation Recall (CRR)

- MVP reactivation hook that appends a `<memory-reactivation>` block.
- Triggers: idle gap (45 min), continuation signal, first substantive message, post-compaction gap.
- Default `enabled: false`; `visibleHints: false`.
- Hard caps: `maxReactivationMemories: 3`, `maxFadedReactivationMemories: 1`, `maxOpenThreads: 3`, `maxCommunities: 2`.
- Hard timeout 250 ms since 7.21.1 (`timeoutMs`, was 50 ms); silent fallback on error.
- Module-level in-memory state only; no persistence, no writes to cards/tags/graph/records/quarantine.

### Neo origin backfill (7.21.5)

- `scripts/neo-origin-backfill.mjs` adds `origin.sessionKey` and the rules sensitivity to pre-7.20.10 candidates as appended revisions (`store.appendCandidateRevisions`: no content dedupe, journal and index in one lock, byte sizes checked inside it). Sources: run id → host DBs (read-only), and the turn-id hash. A disagreement counts as ambiguous and is never written. Chat keys only. Index-only entries are written only with `--include-index-only`; their index line has no `sessionKeySource`, and `archive/origin-backfill.*.jsonl` is the audit trail.
- `--id-map <tsv>` (id, sessionKey, optional method) is an extra resolution source for ids the other sources cannot reach (main's index-only entries from Jul–Sep 2026). Rows apply only to ids of the processed workspace whose agent matches the key's agent; non-chat keys are never written; a different key from another source makes the id ambiguous. Index-only rows still need `--include-index-only` (otherwise `--apply` refuses and writes nothing). The audit report records the map's method per id. The verified map for main (1,209 ids: 1,056 direct, 153 group) is `/root/.openclaw/backup/neo-index-only-origin-map-main-20261126.tsv`; apply it in the next deploy window (gateway stopped, snapshot).
- `rebuildCandidateIndex` keeps index entries without a journal line (main ~2.8k, bernhardine ~6k); the newest revision per id wins. It is still no undo: a wrong index entry survives it. Never delete `candidate-index.jsonl` before a rebuild: the entries without a journal line would be lost, and the next vector compaction deletes their vectors.
- The candidate index projects `sensitivity` and `sensitivitySource` (since 7.21.5); global hits carry them into the context weighting.

### Lexical recall arm (`recall.lexicalArm`, default off)

- `lib/recall-lexical-arm.js`: keywords of the prompt (`extractFallbackKeywords`
  plus a short-stop-word filter) → LanceDB full-text search on `text` → the
  pipeline's gate (`projectRecallEntry`, lifecycle, ACL) → only rows not in
  the vector list (by id and by message, `isSameMessage`) → score =
  `distanceToScore(squared L2)` against the query vector → fusion (`slots`,
  at most a third of the candidate list, or `rrf`) after the vector search and
  before the temporal filter, so the reranker sees the rows. Modes off/shadow/on;
  shadow only reports (`lexical` in the pipeline result).
- Fail-open: no index (one warning per table handle, rechecked after 10 min),
  a failing or late search (`timeoutMs`, default 2000, counted from the start
  of the recall) leave the vector list unchanged. Never build an index in the
  recall; `scripts/build-fts-index.mjs` does it once per table (dry run by
  default, audit log, refuses `--apply` under `~/.openclaw` while the gateway
  runs). `table.optimize()` keeps the index current (checked on LanceDB 0.26.2:
  appended, deleted and updated rows, compaction).
- 7.21.10: with the arm in shadow/on, consolidate-daily builds a missing index:
  on the agent table via `optimizeTable(…, { ensureFtsIndex: true })` inside the
  optimize lock, on the shared pools via `lib/fts-index-maintenance.js`
  (`.plur1bus-shared/{users,workspaces}/<key>`, symlinks skipped). Both fail
  open. `build-fts-index.mjs --all` includes `.plur1bus-shared`; other dot and
  underscore directories stay skipped.
- Hydration comes from the FTS rows themselves (no column selection, which
  would log a LanceDB deprecation warning per query); `getByIds` would drop
  non-UUID ids. Do not add `.where()` prefilters to the FTS query (measured
  ~3× slower); the gate filters inactive rows.

### KNOWLEDGE.md alignment (7.27.0)

- `scripts/knowledge-align.mjs` brings KNOWLEDGE.md back in line after the truncation of 2026-10-30 to 2026-12-11 (the nightly `knowledge_update` cut the file at the token budget and still stamped the queued memories as promoted in `run-state.json`). It takes the recorded promotions since `--since` (default 2026-10-30) and applies the nightly check (`verifyIntegratedMemories`) to the current body. `--agent <id>` (repeatable) or `--all` (every agent of the config that has a workspace, resolved as for `--agent`); `--show-ids` prints ids only and only with exactly one `--agent`; paths come from the OpenClaw config (`--config`, read-only).
- Default is a dry run, numbers only, also while the gateway runs: promotions, found, missing (memory gone or no longer active vs. still active), already pending, would re-queue, nights needed at the per-run limit, size and budget of the body, cut-off tail. Never memory text, ids or titles; `--show-ids` prints ids and is refused for every agent but main.
- `--apply` needs the gateway stopped and `--snapshot <existing dir>` that holds the agent's store. It queues the missing, still active memories (`trackKnowledgePending`, reason `knowledge-align`) and removes their promotion stamps from `run-state.json`, because the nightly run skips stamped memories. It never edits KNOWLEDGE.md, never deletes memories, fills only the free slots of the 200-entry queue (the rest stays stamped for a later run), takes the `knowledge-update.lock`, copies `run-state.json` and `knowledge-pending.json` to `<workspace>/.adaptive-learning/knowledge-align-<stamp>/` and logs counts to `destructive-ops.jsonl` (op `knowledge-align`). A second run writes nothing.
- Since 7.27.2 the nightly run reads `schicht15.agents.<agentId>.knowledgeMaxTokens` before `schicht15.knowledgeMaxTokens` (default 32,000, range 4,000–128,000). Use one limit for batch sizing, pre-compaction and integration. Since 7.27.3, `planKnowledgeBatch` triggers compaction at 85 % capacity or when fewer than `MIN_USEFUL_BATCH` (8, capped at eligible cards) fit. Refit once and verify the integration without further compaction. Dashboard writes (`knowledge.budget`) use `afterWrite.mode = "none"` and the per-agent overlay in `engine/config/live-config.js` until the host snapshot changes.
- The dry run estimates nights at the current body size with the same rendered cards, token cap and `schicht15.maxPromotionsPerRun`. A null estimate means compaction is needed first.

### Main-thread work in agent_end (7.21.4)

- **Embedding drain:** in-process checkpoint per queue file (`journalIdentity`: dev, inode, size, first bytes). Unchanged → no work; grown → only the appended range (`readJsonlRange`) plus the open entries. Anything that rewrites `embedding-queue.jsonl` must change inode or size/head (atomic rename does). Target journals are read lazily. Embedder failures (`deferred`) are retried per entry after 10 min, doubling up to 2 h (`attempts` in the queue line); new lines do not trigger them, a new process tries each open entry once. The checkpoint has no size limit and survives a drain that ran out of time.
- **Turn history:** `trackTurnHistory` returns the history in the form reported first. Whatever counts or stores turns must use it, not `event.messages`. `readTurns` returns the newest revision per id, `readCandidates` still returns all revisions.
- **Graph dedupe:** `lib/graph-edge-index.js` mirrors `readBoundGraph`'s adjacency existence over the last 10,000 lines and reads only appended lines; keep `graphEdgeDedupeKeys` in step with `isBoundGraphEdge`/`readGraph`.
- The `agent_end` hook counter uses `recordHookAsync`; the post-processing watermark is awaited (`commitPostTurn`), and `chainPostTurn` lets the next run of the session wait for it. Automatic Neo writes use `writeNeoPatiently`: the plain call blocks the event loop while another writer holds the lock.

### Recall budget, fallback and warm start (7.21.1)

- The Neo prelude has a hard budget from the recall's start:
  `min(neo.recall.global.embedTimeoutMs, recallTimeoutMs / 4)`
  (`neoPreludeBudgetMs`). Past it, global search and lanes are skipped.
- The store recall waits for the query vector until a quarter of the budget
  (at least 1.5 s, at most 3 s) is left (`recallEmbedDeadline`), then runs `lib/recall-keyword-fallback.js`
  (keywords + last 7 days, same lifecycle/ACL/policy gates). The block is
  marked `retrieval="keyword-recent-fallback"`, the result reports
  `embedding-unavailable`. Never let the fallback write or replace a working
  vector recall. `recall.keywordFallback.enabled=false` restores the old path.
- A main-thread stall also stops timers; no timeout in JS can cut it.
- `runtime.recallPrewarm`: one warm-only recall per chat agent after
  `gateway_start` (`adapter/openclaw/register-recall-prewarm.js`).
- Light dreams bind to a user only with a proved principal for the same turn
  (`adapter/openclaw/proved-turn-principals.js` →
  `engine/capture/light-dream-identity.js`); never derive a user binding from
  a raw hook `senderId`.

### Turn-route registry ownership (7.26.0)

- OpenClaw 2026.12.4 registers the plugin twice per start (tool-discovery plus gateway registry) and retires one. `lib/memory-request-context.js` keeps one process-wide turn-route registry; each registration uses `forOwner(token)` and `close()` calls `release()`, which removes only its own tickets. `clear()` stays the global reset. Never call `clear()` from a per-registration close path.

### Origin weighting and confidentiality (7.21.2)

- `lib/recall-context.js`: relation of a hit to the requesting chat (same
  chat, group in direct, other group, foreign direct, unknown) from the
  session key; multipliers and a foreign cap (`recall.contextWeighting`).
  Applied in `runMergedNamespaceRecall` (before the topN cap), to the Neo
  lanes, CRR, Semantic Lens and `memory_recall`. Never in dreaming, skill
  mining, consolidation or promotion.
- 7.21.3: `isOwnerDirectChat` accepts a background turn (`isBackgroundTurn`
  or `isSubagentCompletionTurn`) without a proved sender, only in the DM whose
  peer is the configured owner. Never widen this to turns with an inbound
  message or to `sessions_send`.
- Foreign + (confidential or unclassified) never passes; in groups foreign
  needs an LLM verdict (`lib/sensitivity-queue.js`, sidecar only — never
  write memory rows from the queue).
- Legacy rows count as the same chat only in a proved direct chat with the
  agent's owner (`isOwnerDirectChat`).
- Neo ACL: `requesterWorkspaceKey` from `workspaceKeyFromDirStrict` only; never
  use the permissive `workspaceKeyFromContext` (defaults, session map) for ACL.

### Cohere reranker default (7.21.1)

`DEFAULT_COHERE_RERANK_MODEL` (`lib/providers/dimensions.js`) is
`rerank-v5.0-fast`, billed per input token (`meta.billed_units.input_tokens`),
not per search; `reranker.maxDocChars` bounds the cost directly. Configs that
set `reranker.model: "rerank-v3.5"` keep v3.5. Bench runs name the model
explicitly (`--rerank-model`); never measure with gateway keys.

## Experience levels (7.26.0)

- `lib/setup/experience-levels.js` maps the four levels (`aware`, `accurate`, `active`, `alive`) to a table of features, decision-model uses, values and jobs (`EXPERIENCE_FEATURES`, `DECISION_USES`, `EXPERIENCE_VALUES`, `JOB_MIN_LEVEL`). A level is an overlay over the single switches, never a write to them.
- Precedence: `experience.agents.<id>` > `experience.agents.default` > `experience.level` > single switch. Without `experience.level` in the raw config ("unchosen") every gate returns the already derived value unchanged. `global` and `default` are row names, never agent ids.
- Ceiling: a single switch that is explicitly `false` in the raw config stays off. Protected switches (`GUARDED_SETTING_IDS`), auto-apply, Obsidian write rights, reranker provider and keys, `dreaming.enabled`, `gc` and the confidentiality check never belong to a level. The decision model stays its own choice.
- No schema default: do not add a default for `experience.*` to `engine/config/engine-config.schema.json`; a default would turn every unchosen install into a chosen one.
- Gates reach code only through `experienceGate` (`createExperienceGate`: `enabled`, `job`, `state`, `raw`, `invalidate`). Engine code receives it at the agent-aware entry points (capture, commands, hooks) and in job bodies; it never reads `experience.*` itself and never imports the OpenClaw api. A new feature needs a table row, a gate at its entry point and a test per level; a gate without the row (or the row without the gate) is a bug.
- Live re-read: the gate re-reads the raw config every `ttlMs` (2 s) and the confirmed write path publishes a process-wide overlay (`experience-overlay.js`), so a level change applies without a host reload. A component that decides once at construction (a chunking decider, a scheduled job list) must build without the level and ask the gate per call.
- Level writes go through one path (`createExperienceMutator`): preview, confirmation, audit entry. The setup profiles `safe` and `recommended` are not levels.

### Decision client (7.26.2)

- One network path: reminders, capture chunking, emotion and the recall filter all call `lib/decision/client.js` (`createDecisionClient`, `ask`/`peek`). Do not add another fetch to a decision endpoint; add a row to `DECISION_USES` instead.
- Routes: `typesafe`, `custom`, `local`, `off`. `lib/decision/config.js` normalizes `decisionModel` and reads the legacy `reminders.decider`/`reminders.jev.*` as the same block (`decisionModel` wins, nothing is rewritten); `lib/decision/route.js` picks the route. Without `decisionModel` the behaviour of reminders, capture splitting and emotion must stay exactly that of 7.26.0; the recall filter is the exception (default on since 7.26.2, runs with a TypeSafe key) (legacy uses are grandfathered, no acknowledgement required).
- Provider interface: keep it cut so one use can get another provider type later (e.g. an ONNX classifier only for `recallFilter`); do not build it yet.
- Policy: `lib/decision/url-policy.js` and `endpoint-policy.js`. https required; http only for loopback, RFC 1918, tailnet (100.64.0.0/10, `*.ts.net`) and `.local`; no credentials in the URL, no redirects, link-local/metadata always refused; the resolved address is checked again at connect time by the address guard. Custom hosts outside private networks need `acknowledgeDataEgress` bound to the host hash (`decisionHostHash`) for recallFilter, chunking and emotion; the TypeSafe route counts as operator-approved once a TypeSafe key exists (7.26.2, `acknowledged()` in `lib/decision/client.js`). `TYPESAFE_API_KEY` never goes to another host; keys are never logged and the UI only shows "set".
- Admin tier: `decisionModel.custom` and the egress acknowledgement are set only through the config file, `openclaw plur1bus decision ...` (gateway method `plur1bus.decision.admin`, scope `operator.admin`) and the admin RPC actions `decision.custom.*`/`decision.egress.*` (no dashboard form yet). Never the write tier, chat commands or agent tools.
- Recall filter: `recall.decisionFilter.mode` defaults to `on` with `minConfidence` 0.7 (`normalizeDecisionFilterConfig`; a missing mode is on, an unknown value is off). Its `EXPERIENCE_FEATURES` row has `runtimeOn: false` and `defaultValue: true`: a level never switches it on against the config, it only masks it (aware: off; accurate and above: the config value). Without a decision route (no key, provider off) `peek()` says so and nothing is asked; skipped runs log at debug. It runs at the end of `runMergedNamespaceRecall`, never in the merge rerank window, keyword fallback, CRR or Lens, never waits (`peek()`, `tryEndpoint()` returns null when the local server is busy), and fails open.
- Never add a fixed host. A new endpoint comes from configuration only.

### Command origin (7.26.0)

- `lib/command-origin.js` is the single place for who may run a behaviour-changing `/plur1bus` action: forget, correct, enable/disable, persona accept, skills approve/reject/confirm, mutating Obsidian commands, level and `setup <level>` writes need a turn a person typed. Subagent, background and system turns that reach the router through `Engine.runCommand` are refused. Read-only forms (level overview and help) pass.
- Skill Workshop actions (approve, reject, confirm; `skill.approve`, `skill.reject`, `skill.retire` in the Control UI) end in the plugin's own `operator.admin` client, so the caller needs `operator.admin` itself. Never let a lesser scope borrow that client. The denial hint names `openclaw devices list` and `openclaw devices approve`.

### Graph-link managed blocks / semanticDiscovery

- Record notes contain an idempotent managed block (`id="graph-links"`) with wikilinks.
- Tiers: `explicit`, `type`, `semantic`; default semantic threshold 0.78.
- `semanticDiscovery` builds `.plur1bus/link-index.json` from memory mirrors + vectors behind a confirmation gate.
- Conflicts with manual edits are reported, not overwritten.

### Technical frontmatter tags

Memory mirrors use technical filter tags, not semantic content tags:

- `plur1bus/memory`
- `plur1bus/agent/<id>`
- `plur1bus/workspace/<id>`
- `plur1bus/category/<cat>`
- `plur1bus/scope/<scope>`

Use these for filtering and grouping only.

## Coding Standards

### Naming
- `camelCase` for functions, variables, and file names
- `PascalCase` for classes
- `UPPER_SNAKE_CASE` for constants

### Documentation
- **JSDoc for new or changed exports in the current phase**. Existing exports may be supplemented when touched, but do not retroactively document everything.
- Keep JSDoc focused: `@param`, `@returns`, and a one-line description are sufficient.

### Async Style
- Prefer `async/await` over raw Promise chains.
- Promise chains (`.then().catch()`) are **allowed only for justified technical cases**, e.g.:
  - Per-file Promise-Queue mutexes (`atomic-json.js`)
  - Bounded concurrency workers (`runWithConcurrency`)
- Never use floating `.catch(() => {})` that silently swallows errors. Log via `safeWarn`/`safeDebug`.

### Error Handling
- No silent catches. Every catch must either re-throw, return an error result, or log at `warn`/`debug` level.
- Use `safeWarn` / `safeDebug` helpers when logging without access to `api.logger`.
- Destructive operations must write an audit log entry via `appendDestructiveOpLog`.

## Security Guidelines

### Input Validation
- `safeUuid(id)` — mandatory for every LanceDB memory ID parameter
- `safeAgentId(id)` — mandatory before using an ID in a filesystem path
- `resolveInside(baseDir, ...parts)` — mandatory before any file read/write; blocks path traversal even for non-existent targets
- `validateInput(value, { maxLength, name, required })` — mandatory for all user-facing text inputs (commands, callbacks, corrections, search queries)

### Enum Validation
- `safeStatus(value)` — allows only: `active`, `superseded`, `archived`, `deleted`
- `safeType(value)` — allows only the documented memory type set

### Authorization
- Destructive commands (`/forget`, `/correct`, `/enable`, `/disable`, `/plur1bus setup`) use `isAuthorized()`:
  - If a whitelist **is** configured (`allowedUserIds`/`allowedChatIds`), it is enforced everywhere; destructive commands require `userId` in `allowedUserIds` (`chatId` alone is never sufficient).
  - If **no** whitelist is configured, destructive commands are allowed **only in a private 1:1 chat** (single owner; `/forget` and `/correct` are archive-first and recoverable). In groups/supergroups/channels — or when the chat type cannot be determined — they remain **denied** (fail-safe). Chat type is classified via `resolveChatKind()`.
- Confirmation callbacks/commands are bound to `userId + chatId + nonce` via `createConfirmation()` / `validateConfirmation()`. Sender identity is resolved via `resolveIdentity()` (tolerant of channel field-name variants).

## LanceDB Schema Extensions

When adding new columns to the LanceDB `memories` table:

1. Use `addColumns` with `valueSql` for defaults:
   ```js
   await table.addColumns([
     { name: "newColumn", type: new Float32(), valueSql: "0.0" },
   ]);
   ```
2. Provide a fallback in code for tables that have not yet been migrated:
   ```js
   const val = record.newColumn ?? 0.0;
   ```
3. Migration is idempotent and non-destructive; it runs on first `init()`.

## Bi-Temporal Memory (`validFrom`/`validUntil`)

Two columns on the `memories` table describe the REAL-WORLD validity window
of a claim ("Firma A was true from X until Y") — orthogonal to System Time:

- `createdAt`/`updatedAt` are when PLUR1BUS captured/edited the row, **never**
  when the described fact became/stopped being true. `validFrom`/`validUntil`
  must never be derived from either — this is a standing invariant, not just
  an initial design choice; grep for it before adding a new writer.
- `expiresAt` is a hard TTL that **removes** a row from recall once passed.
  `validUntil` is its semantic opposite: the row stays fully present and
  queryable, only the claim is understood to no longer hold after that point.
- `0` on either field means "no known bound in that direction" (mirrors
  `expiresAt`'s own `0` = "no TTL" convention) — never the Unix epoch.
- Boundary rule, left-inclusive/right-exclusive: `validFrom <= validAt <
  validUntil`.

Historical facts are **not** modeled as version-chain edits
(`safeUpdate()`'s supersede path). A superseding fact ("Firma B") is a new,
independent row; the superseded row ("Firma A") stays `status: "active"`
with its `validUntil` closed via `applyValidTimeCloseToLanceDb` (a direct
metadata mutation, not a versioning edit). Both rows coexist; only the
`validAt` window passed to recall decides which one a query surfaces.
`buildUpdateEntry()` (`lib/safe-update.js`) carries `validFrom`/`validUntil`
forward verbatim across a content-changing `safeUpdate()` — a rewording of a
claim's text does not change when the claim was true.

`validAt` is opt-in on `memory_recall`/`memory_search` (query side),
defaulting to `null` (no temporal filtering; rows with known
`validFrom`/`validUntil` remain eligible and their bounds are visibly labeled
in recall output). When supplied, the primary and refined ANN searches push
the validity predicate into LanceDB before the hard candidate limit. A
read-only legacy namespace that specifically reports a missing
`validFrom`/`validUntil` column is retried exactly once without the predicate,
then filtered by the same JavaScript lifecycle gate; unrelated query errors
propagate and never trigger that fallback. **Capture-side population is
wired.** The `memory_store`
tool schema has optional `validFrom`/`validUntil` string parameters (the
orchestrating LLM's own judgment is the population mechanism — no relative-
time NLP extraction exists or is planned; the parameter descriptions
explicitly tell the model to leave the field out for vague phrasing like
"seit letztem Monat" rather than guess). Both live store paths
(`storeMemoryFromToolParams` and the `memory_store` tool's own inline
duplicate-merge copy) run `normalizeCapturedValidityWindow()` on the incoming
params before building the entry — unparseable/absent values degrade to `0`
(unknown), never a guessed date. Both paths also call
`hasDisjointValidityWindows()` at their store-time LLM-merge guard (right
next to the existing `validateMergedTextPreservesFacts` abort check): a
merge candidate with a known, disjoint validity window aborts the merge and
falls through to a normal, separate store; an allowed merge's
`validFrom`/`validUntil` come from `combineValidTimeForMerge()` rather than
being silently dropped. `findMergeCandidate`'s projection carries both
fields so the guard has real data to compare against. Recall deduplication
keeps text/canonical-origin copies whose known validity windows are disjoint,
and namespace bridge candidates are compared against every overlapping
winner. Compaction routes text-compatible memories with known disjoint windows
to a logged/persisted `mark_redundant` proposal instead of a merge; that action
is not low-risk auto-apply, so it neither merges nor archives those historical
rows automatically.

**Merge policy.** Without a person, only the same text may disappear
(`isSameText`, line endings aside). `merging.policy: "semantic"` restores the
language heuristics and, with `autoApply`, store-time synthesis. Every
automatic path asks `lib/memory-merge-safety.js` (`resolveMergePolicy`,
`isAutomaticDuplicate`). Do not add heuristics to decide an automatic drop.
They may only filter proposals.

Durable store-time merges persist candidate lineage in the existing
`mergedFrom` JSON array as `[candidateId, "valid-time:<from>:<until>"]`.
Replacement verification requires both markers and an actual array; malformed
JSON, non-array JSON, legacy arrays without the fingerprint, changed candidate
bounds, or mismatched replacement fields fail closed. The candidate is
revalidated after replacement preparation and again immediately before the
original is deleted. Do not derive a new replacement ID from mutable candidate
bounds and do not auto-delete repairable or conflicting forks.

**Gotcha for anyone touching `lib/valid-time.js`'s merge-guard functions**:
LanceDB returns `int64` columns — including `validFrom`/`validUntil` — as
native JS `BigInt`, and `Number.isFinite(someBigInt)` is *always* `false`.
The shared `toFiniteMs()`/`knownWindow()` path accepts only safe-integer
Numbers or safely representable BigInts, maps both `0` and `0n` to an unknown/
open bound, and is used by `isEntryValidAt()`, disjointness checks, and merge
union logic. Never reintroduce truthiness or direct `0n !== 0` sentinel checks;
validity remains left-inclusive/right-exclusive for Number and BigInt rows.

Rows can receive non-zero bounds directly through `memory_store`'s optional
`validFrom`/`validUntil` inputs. Existing rows can also have `validUntil`
closed through `applyValidTimeCloseToLanceDb`; that adapter still has no
dedicated chat-command surface (e.g. `/correct`).

## Testing

The npm test scripts preload `tests/helpers/test-home.js` before plugin imports.
Use the same preload for targeted runs so each test process gets its own
temporary HOME and USERPROFILE. Some stores resolve paths at import time.

```bash
node --import=./tests/helpers/test-home.js --test tests/model-review.test.js
```

- Für die lokale Inferenz prüft `frozenProbeTime()` mit angehaltener Uhr, welche Fristen die Probe setzt und wieder löscht. Die Zeitüberschreitung selbst prüft `tests/local-inference-runtime.test.js` separat.
- Der Quelltest für Host-Zugriffe trennt die Skripte für den Offline-Restore von den Laufzeitlesern. Die Erfassung nach einer Schreibsperre wird mit kontrollierten Timer-Schritten bis zur Übergabe an den Scheduler geprüft.
- Bei wiederholter privater Konsolidierung prüft `tests/merge-review.test.js` zuerst die Sperrzeit und rückt die Testuhr anschließend für jeden weiteren Lauf um das konfigurierte Intervall vor.
- Tests are unit-level and DB-free.
- `tests/helpers/test-home.js` gives every test file its own home and temp folder and refuses `fetch` to anything but loopback. A test that needs a provider stubs it.
- Every phase must add its own regression tests.
- Installers, bootstraps and the install feed live in
  [PLUR1BUS-Host-Addons](https://github.com/Cyb3rb1ade/PLUR1BUS-Host-Addons). This repo keeps what they depend on: the
  `openclaw plur1bus selftest` CLI (`docs/selftest.md`), the store snapshot
  (`lib/snapshot/store-snapshot.js`, `scripts/snapshot-store.mjs`,
  `snapshotsDir`) and the modules the add-on vendors; keep their tests
  (`tests/selftest-*`, `tests/snapshot-store.test.js`,
  `tests/protect-plur1bus-deploy.test.js`) green. Deploy verify/repair has two
  tiers: `DEPLOY_FILES` (strict code manifest, a mismatch fails) and the
  advisory packaged-file tier derived from `package.json` `files` (docs,
  changelog, README, emotional-state-injector; refreshed after archiving,
  never deleted, never fails — `tests/deploy-packaged-files.test.js`). A new
  shipped doc needs no manifest entry; new runtime code still does. The full suite on Windows and
  macOS runs in `ci.yml` (`test-cross`).
- Current baseline (`npm test`, i.e. `tests/` and `test/`; Linux, Node 24.22.3, 7.20.10 incl. the ports from 7.18.21–7.20.10):
  7,335 tests in 1,278 suites, 9 skipped (platform-only and opt-in cases). The Local Inference adm-zip check
  needs this checkout's own `node_modules` (it fails with a symlinked one).

## Dependency Audit

Last audit run: 2026-10-04 (#208)

- `npm audit --omit=dev --audit-level=moderate`: **0 vulnerabilities** (CI blocking)
- `npm audit`: **0 vulnerabilities** after the 2026.10-04 dev-graph cleanup
- `npm ci --ignore-scripts`: passes

The published runtime tree is LanceDB, apache-arrow, openai, and optional transformers. Issue #208's six findings lived only under the contract-test host `openclaw@2026.8.2`. The dev pin is now `openclaw@2026.8.33` (lowest later 2026.8.x with `undici@8.10.2`). Remaining MCP-SDK transitives are same-major overrides: `brace-expansion@5.0.12`, `fast-uri@3.1.8`, `hono@4.13.7`, `ip-address@10.7.1`. The declared build baseline stays `openclaw@2026.8.2`.

### Runtime Dependencies

| Package | Spec | Resolved | Pinned? |
|---------|------|----------|---------|
| `@lancedb/lancedb` | `^0.26.2` | `0.26.2` | No (`^`) — version fixed by `package-lock.json` |
| `openai` | `^6.27.0` | `6.49.0` | No (`^`) — version fixed by `package-lock.json` |

### Optional Dependencies

| Package | Spec | Resolved | Pinned? |
|---------|------|----------|---------|
| `@huggingface/transformers` | `4.3.2` | `4.3.2` | Yes |

### Overrides

| Package | Forced to | Why |
|---------|-----------|-----|
| `@huggingface/transformers` → `sharp` | `0.35.5` | Closes CVE-2026-96889 (librsvg) |
| `zod` | `4.6.7` | Closes a high-severity memory-exhaustion advisory (`openai`/`openclaw` dependency chain) |
| `ws` | `8.23.1` | Closes GHSA-37g9-w4hg-h9qr (memory exhaustion through automatic pong responses); optional peer of `openai`, also resolved by the dev host |
| `semver` | `7.8.6` | Closes GHSA-rfgr-cjwv-66j6 (ReDoS in range parsing); reached through optional `sharp` and `global-agent`, also resolved by the dev host |

All versions are effectively pinned at install time by `package-lock.json`. Major upgrades require a separate plan.

## Backup / Restore

Before destructive fixes or schema migrations, create a snapshot:

```bash
# Automatic snapshot (recommended)
./scripts/backup-snapshot.sh

# Manual snapshot (fallback)
cp -R ~/.openclaw/memory/lancedb-namespaced ~/.openclaw/memory/lancedb-namespaced.bak.$(date +%Y%m%d-%H%M%S)
```

Restore from a snapshot (dry-run by default):

```bash
# Dry-run: see what would be restored
./scripts/restore-snapshot.sh ~/.openclaw/.snapshots/plur1bus-YYYYMMDD-HHMMSS

# Actually restore
./scripts/restore-snapshot.sh --confirm ~/.openclaw/.snapshots/plur1bus-YYYYMMDD-HHMMSS
```

The plugin writes archives before every deletion (`/forget`, `/correct`). The archive path is reported in the command response.
