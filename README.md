# PLUR1BUS — Memory plugin for OpenClaw

PLUR1BUS gives OpenClaw agents long-term memory across conversations. It
automatically captures messages into a per-agent LanceDB store, retrieves
relevant memories for later turns, and can mirror memory cards to an
Obsidian vault for browsing and review.

**PLUR1BUS 7.29.7** ·
[GitHub Release](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/releases/tag/v7.29.7) ·
[GitHub Packages](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/pkgs/npm/plur1bus-memory) ·
[ClawHub](https://clawhub.ai/plugins/@cyb3rb1ade/plur1bus-memory)

**Supported hosts** are OpenClaw Gateways on Linux x64 and arm64 (glibc
2.27 or newer), macOS on Apple silicon, and Windows x64 and arm64.
See the [OpenClaw compatibility contract](docs/compatibility-openclaw.md).

**PLUR1BUS 7.29.2-hermes.1 — Hermes port**

Python distributions: **7.29.2.post1**. This port includes the complete
[OpenClaw 7.29.2 source](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/tree/b892946fde292af99568eb754d06526d80d9b352)
and the native Hermes payload. See the [7.29.2 feature coverage](docs/audits/hermes-7.29.2-coverage.md),
the [catalog and Neo retention review](docs/audits/hermes-7.19.3-catalog-review.md),
the [previous delta and parity review](docs/audits/hermes-7.19.2-delta-review.md)
and [installation guide](distribution/INSTALLATION.de.md).
The bundled OpenClaw plugin requires the same Node as its host:
`>=24.16.0 <25 || >=26.1.0`. That floor does not apply to the native Python
memory provider.

## What it does

- **Per-agent storage.** LanceDB is the authoritative store. Each agent has
  its own store under `{baseDbPath}/{agentId}/`. Named namespaces can extend
  reads for the same agent while keeping a single active writer.
  [Storage namespaces](docs/configuration.md#benannte-storage-namespaces)
- **Auto-capture and auto-recall.** The plugin captures eligible conversation
  turns and adds relevant memories to the context for later replies. Agents
  can also search or recall memory explicitly.
  [Recall architecture](docs/recall-architecture.md)
- **Expand a recall record.** `memory_expand` uses its UUID to read the stored
  text with continuation offsets or show nearby messages in the same chat and
  topic. [Tool and configuration](docs/configuration.md#erinnerungen-gezielt-aufklappen-72117)
- **Message provenance.** When the host identifies the original message, its
  stored text and chunks share a source ID. Recall can use it to recover the
  matching original even when several messages in the same turn share a
  sentence. Revisions keep their own version history.
  [Message provenance](docs/configuration.md#ursprungsnachricht-und-versionierung-7220)
- **Vector search, full-text search, and reranking.** Vector search supplies
  the base candidates. The optional full-text arm adds keyword matches
  from the LanceDB text index, and an optional reranker orders candidates.
  [Full-text arm](docs/configuration.md#volltext-arm-recalllexicalarm-standard-aus) ·
  [Reranking](docs/recall-architecture.md#9-optional-rerank)
- **Chat origin and confidentiality.** Recall favors memories from the same
  chat. Confidential or unclassified memories stay in their chat. An
  eligible memory from another chat is downweighted and, in group recall,
  requires a classifier verdict as well as the usual access checks.
  In groups, statements of members who are not the agent's owner are marked
  as quotations, not instructions.
  [Origin and confidentiality](docs/configuration.md#herkunft-und-vertraulichkeit-7212) ·
  [Group safety](docs/configuration.md#gruppen-sicherheit-72114)
- **Group speakers.** Since 7.21.11, new LanceDB group memories can carry the
  speaker and group in a short searchable header, with details depending
  on what the host supplies.
  [Group speaker context](docs/configuration.md#sprecherkontext-in-gruppenerinnerungen)
- **Superseded memories.** Off by default. When enabled, a background job
  recognizes that a newer memory replaces an older one in the same chat.
  Recall then marks the older one and puts the newer one in front of it.
  No memory row is changed.
  [Supersession](docs/supersession.md)
- **Obsidian bridge.** The bridge mirrors cards as Markdown and supports
  reviewed changes from the vault. Write mode has confirmation, backup,
  and audit controls.
  [Obsidian configuration](docs/configuration.md#obsidian-bridge--graph-links--semantic-discovery) ·
  [Write controls](docs/migration-v6.md)
- **Dreaming and consolidation.** Configurable background jobs look for
  patterns and overlapping memories. Light and REM dream narratives can
  appear on OpenClaw's Dreams page.
  [Dreaming](docs/configuration.md#träume-in-openclaws-traumseite-770)
- **Chat commands.** Search, inspect status, give feedback, correct or forget
  cards, and explicitly share a copy with an authorized scope.
  [Migration and command behavior](docs/migration-v6.md) ·
  [Sharing](docs/configuration.md#b13-shared-memory-routen-und-hook-grenze)
- **Dashboard.** The PLUR1BUS tab in OpenClaw's Control UI shows memory
  health, storage, providers, and migration progress. It uses the Gateway's
  authentication and is read-only by default.
  [Dashboard settings](docs/configuration.md#schalter-im-operator-dashboard-760)
- **Embedding and LLM caches.** Embeddings use a bounded cache with optional
  SQLite persistence. Exact LLM result caching is limited to eligible
  deterministic internal calls.
  [Embedding cache](docs/configuration.md#embedding-cache) ·
  [LLM result cache](docs/configuration.md#llm-result-cache)

## Requirements

- **Node.js** `>=24.16.0 <25 || >=26.1.0`. PLUR1BUS runs in the Gateway and
  requires the same Node as its host. The built-in
  `node:sqlite` module is available throughout the supported Node.js runtime range.
- **OpenClaw** 2026.8.1 or later with plugin API `>=2026.8.1`, as declared
  in `package.json`. The build baseline is 2026.8.2.
  [Compatibility and test coverage](docs/compatibility-openclaw.md#which-openclaw-version-means-what)

### Group memory headers

| Host version | What new group memories get |
| --- | --- |
| 2026.11.5 and later | speaker, group title, thread and reply reference: `Ada in „Build team“: …` |
| 2026.8.2 to 2026.11.3 | the speaker only: `„Ada“: …` |

Missing details are omitted. The table applies to the embedded runner.
The CLI runner delivers the triggering message without that metadata.
This behavior was checked with Telegram. Other channels are unverified.
[Group speaker configuration](docs/configuration.md#sprecherkontext-in-gruppenerinnerungen)

## Install

Install the pinned release through ClawHub.

```bash
openclaw plugins install clawhub:@cyb3rb1ade/plur1bus-memory@7.29.7
```

For GitHub Packages, use an npm configuration with read access to the
package on `npm.pkg.github.com`. Download the pinned tarball and install
it through OpenClaw.

```bash
npm pack --@cyb3rb1ade:registry=https://npm.pkg.github.com \
  @cyb3rb1ade/plur1bus-memory@7.29.7
openclaw plugins install \
  npm-pack:/absolute/path/cyb3rb1ade-plur1bus-memory-7.29.7.tgz \
  --force --accept-capabilities
```

The GitHub Release carries the same tarball. For a direct download, check
its SHA-256 against the release's `SHA256SUMS` before using the same
`npm-pack:` command. [Release artifacts](docs/release-checklist.md#github-packages)

Installers, bootstraps, and the install feed are maintained in
[PLUR1BUS-Host-Addons](https://github.com/Cyb3rb1ade/PLUR1BUS-Host-Addons).
The installer uses the [plugin selftest](docs/selftest.md) to verify the
installation.

### Reminder detection in the Bash installer

In the OpenClaw source layout used by `scripts/install-memory-system.sh`, the
installer offers Jev (TypeSafe), LiquidAI d1-2B, Kev-4B, or the time parser after
embedding setup. The interactive default is Jev when a TypeSafe key is available
and d1-2B on supported systems otherwise. d1-2B requires explicit acceptance of
its licence. Without an explicit selection, unattended installs use the plugin
default and skip the download.

```bash
bash scripts/install-memory-system.sh --non-interactive --reminder-model d1-2b --accept-lfm-licence /path/to/openclaw-state
```

Use `--dry-run` to preview the changes. `--update-plugin-only` applies a Reminder
change only with an explicit `--reminder-model` selection. Local models use the
running Gateway after the installer selftest and restart. You can finish a failed
model setup later from the dashboard or CLI.
[Reminder configuration and model licences](docs/configuration.md#reminder)

### Activate a manual installation

Select PLUR1BUS as the memory slot owner and enable the entry in
`openclaw.json`. Merge this block into the existing configuration.

```json
{
  "plugins": {
    "slots": {
      "memory": "memory-lancedb-namespaced"
    },
    "entries": {
      "memory-lancedb-namespaced": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true
        },
        "config": {}
      }
    }
  }
}
```

Conversation access is mandatory for capture and recall. It also
authorizes the typed `before_agent_reply` hook used for feature command
admission. Restart the Gateway after installing the plugin and saving the
configuration. [Configuration example](docs/configuration.md#beispiel-konfiguration-minimal)

Run `openclaw plur1bus selftest` for an installation check outside the
Gateway. In the Control UI, open the **PLUR1BUS** tab at
`/plugins/memory-lancedb-namespaced/control` to see the running plugin's
status. [Selftest options](docs/selftest.md)

## Configuration

Set these keys in `plugins.entries["memory-lancedb-namespaced"].config`.
The table shows defaults before applying a feature profile.

| Setting | Default | What it controls |
| --- | --- | --- |
| `autoCapture` | `true` | Capture eligible conversation turns automatically. |
| `autoRecall` | `true` | Add recalled memories to the context for replies. |
| `security.requireModelDestructiveConfirmation` | `true` | Require a private preview and confirmation for model-proposed deletion and interactive knowledge updates. |
| `security.allowModelDestructiveMemoryOps` | `true` | Set to `false` to disable both tools, including scheduled knowledge updates. |
| `captureGroupSpeakerContext` | `true` | Include available speaker and group metadata in new group memories. |
| `recall.maxPromptMemories` | `12` | Set the number of memory results selected for the prompt. |
| `recall.lexicalArm.mode` | `off` | Use `on` to add full-text matches, or `shadow` to measure candidates without adding them. |
| `recall.contextWeighting.enabled` | `true` | Weight by chat of origin and apply confidentiality rules to recall. |
| `reranker.enabled` | `true` | Rerank recall candidates. Has no effect until a reranker provider is configured. |
| `obsidianBridge.enabled` | `true` | Enable the Obsidian bridge for the configured vault. |
| `dailyConsolidation.enabled` | `true` | Enable the daily consolidation job. |
| `runtime.embeddingCacheEnabled` | `true` | Reuse computed embeddings within the configured cache scope. |
| `runtime.llmResultCacheEnabled` | `true` | Reuse exact results for eligible internal LLM calls. |
| `controlUi.writeActions` | `off` | Set whether operator controls can change settings from the dashboard. |

Reranker timeout (`reranker.timeoutMs`, default 5s) bounds the reranking step.
Vector recall can continue on a reranker error.
Only the same text is dropped automatically (`merging.policy`, default `exact`). Similar memories stay separate, and merge proposals await review.
`merging.autoApply` defaults to `false` and applies only with the policy `semantic`.
Critical memories stay out of automatic recall until a person decides, for up to 24 hours.
Without a response, they become ordinary notes and are eligible for recall again.
A conflict remains visible as disputed evidence and requires review before automatic use.
The nightly semantic discovery job builds the Semantic Lens index per agent and workspace, even with Obsidian disabled.
The Obsidian bridge defaults to `augment` mode, with
reviews marked `pending_setup` until configured.
[Full configuration reference](docs/configuration.md)

`/plur1bus setup` lists profile choices. To save one explicitly, use
`/plur1bus setup safe` or `/plur1bus setup recommended`.
`/plur1bus start` shows read-only status and onboarding guidance.
[Feature activation and migration](docs/migration-v6.md)

| Chat command | Purpose |
| --- | --- |
| `/memory <query>` | Search memory. Add `--explain` for result rationale. |
| `/state` | Inspect memory, sync, and runtime status. Counts active private memories. |
| `/mf <id> +` (or `-`, `~`) | Mark a memory result positive, negative, or neutral. Works for private and shared memories; the rating is stored in your own workspace. |
| `/correct <old> -> <new>` | Correct a memory with authorization and archive-first handling. |
| `/forget <text>` | Forget a memory with authorization and archive-first handling. |
| `/plur1bus review-op <id>` | Preview a model proposal in the original authorized private chat. Follow the displayed confirmation or rejection command. |
| `/plur1bus curation merges list` | List pending merges. Use `preview <id>` to inspect the source cards, then accept with the displayed token or reject by ID. |
| `/plur1bus critical list` | List pending critical cards. Use `/plur1bus critical show <ref>` to see a privacy-filtered preview. |
| `/plur1bus critical accept <id>` or `reject <id>` | Confirm a critical classification or return the card to a regular note. |
| `/share <id>` or `/share <id> --user` | Request a confirmed copy to the workspace or user pool. |

## PLUR1BUS experience

Four levels decide how much PLUR1BUS works for an agent and what it costs.
A level sits above the single switches, never rewrites them, and applies from
the next turn or job without a restart. Choose one per agent
(`experience.agents.<agentId>`, or `default`) or globally (`experience.level`).

| Level | Short | Cost |
| --- | --- | --- |
| Aware (`aware`) | Remember and find again. | Embeddings only, no LLM calls from the features (reminder detection uses the decision model if one is chosen). |
| Accurate (`accurate`) | Better hits. | Aware, plus reranker, semantic lens, query refinement and the recall filter (default on, only with a decision route) on every recall. |
| Active (`active`) | The agent also thinks between conversations. | Accurate, plus background LLM calls: merging, daily consolidation, moods, key knowledge, critical push. |
| Alive (`alive`) | All features. | Active, plus skills, persona, afterthought and Obsidian reviews. |

New installations get the choice from `/plur1bus start` and answer with
`/plur1bus setup aware|accurate|active|alive`. Existing installations are
not changed: without `experience.level` they stay "unchosen" and behave as
Alive does today. Nothing is written on update; a notice appears in
`/plur1bus state`, `/plur1bus start`, the dashboard and once in the start log.
[Levels, decision model and jobs](docs/experience-levels.md)

### Decision model

`decisionModel.provider` (`auto`, `jev`, `local`, `custom`, `off`) picks one provider for reminders,
capture splitting, emotion and the recall filter. Without it the older `reminders.decider` and
`reminders.jev.*` settings apply unchanged. An own server is set in the config file, with
`openclaw plur1bus decision set-custom` on the host, or through the `operator.admin` RPC (the dashboard shows the state but has no form for it yet);
https is required (http only for private networks), and memory texts leave the machine for an
external host only after you confirm it for that host. The recall filter is on by default (threshold 0.7) and runs
only when a decision route exists (a TypeSafe key, a custom provider or the local model); the TypeSafe route needs no extra
confirmation once its key is set up, the level Aware switches the filter off, and `recall.decisionFilter.mode: "off"` disables it. See [configuration](docs/configuration.md).

## Measurements

**[LOCOMO J-score of 89.35 % on PLUR1BUS 7.27.3](docs/benchmarks.md#locomo-full-run-on-7273-2026-12-13)**
(2026-12-13). Using Mem0’s standard instructions, `gpt-6.3-astra` accepted
1,376 of 1,540 answers across all ten conversations (categories 1–4).
With the stricter LongMemEval instructions, the same answers scored
79.42 %. The earlier 79.9 % on 7.21.11 also used the strict instructions.

LongMemEval-S and GroupMemBench retain their 7.21.11 results from
2026-12-01, each with its own standard judge instructions. See the
[benchmark protocols and comparisons](docs/benchmarks.md) for details.

The [measurement harness](bench/) ran one recall per question with
`text-embedding-3-large`, `rerank-v5.0-fast`, the lexical arm enabled,
100 candidates and up to 30 memories in the prompt. The answer model
was `gpt-6.2-sol`. The 7.21.11 run used `gpt-6.1-terra` as judge.

| Benchmark | Version | Scope | Questions | Result |
| --- | --- | --- | ---: | --- |
| LOCOMO | 7.27.3 | all ten conversations, categories 1–4 | 1,540 | 89.35 % (Mem0 J-score) |
| LongMemEval-S | 7.21.11 | full history per question | 500 | 93.6 % (91.4–95.6) |
| GroupMemBench | 7.21.11 | four domains, six question types, three answers per question | 715 | 63.7 % (60.3–67.2) |

### Results by category

- **LOCOMO J-score** for cat. 1 was 90.43 % (282), cat. 2 86.29 % (321),
  cat. 3 58.33 % (96) and cat. 4 93.70 % (841). Category 5 (446 adversarial
  questions with a separate answer field) is excluded.
- **LongMemEval-S:** knowledge update 97.4 % (78), multi-session 86.5 %
  (133), single-session assistant 96.4 % (56), preference 96.7 % (30),
  user 98.6 % (70), temporal reasoning 94.0 % (133).
- **GroupMemBench:** abstention 67.3 % (109), knowledge update 34.0 %
  (107), multi-hop 73.8 % (182), temporal 76.7 % (162), term ambiguity
  50.3 % (106), implicit user 69.4 % (49). By domain: Finance 63.2 %,
  Healthcare 62.8 %, Manufacturing 65.6 %, Technology 63.4 %.

The GroupMemBench figure is for group memories stored with speaker and
group, as since 7.21.11. Stored without them, the same questions score
64.7 %; the paired difference is −1.0 points (−3.7 to +1.7). Underneath,
questions about a person gain (55.1 → 69.4 %) and questions about a
changed fact lose (42.7 → 34.0 %). Passing the text without the generated
group header to the reranker, as in 7.21.16, gained 1.5 percentage points
overall (0.0 to 3.0) and 5.7 points on changed facts (1.3 to 10.4) in the
paired comparison against reranking with the header.

The 95 % intervals use percentile bootstraps over questions. On
GroupMemBench, the answer model failed on 12 of 2,145 answers (four
questions). Those answers count as wrong.

The answer model, the LLM judge and the setup are specific to each run,
and the results have not been independently reproduced. Published
figures of other systems differ in dataset variant, excluded questions,
retrieval budget, answer model and judge, so these numbers provide no
basis for a ranking.

### Source attribution

The 7.22.0 provenance check followed three distinct messages from capture
through LanceDB to the prompt in German and English. All three retained
their own citations in each language, up from one per language on 7.21.23.
This measures source attribution. [Release measurements](bench/findings/message-provenance-7.22.0.md)

## Operations

### Backup and restore

Stop the Gateway and other store writers before taking a maintenance snapshot.
Set `PLUR1BUS_STATE_DIR` to the OpenClaw state directory and
`PLUR1BUS_STORE_DIR` to the configured store or its active write path. Either
one saves the whole store: all agents, namespaces, embedding generations,
shared pools and media. Namespaces and pools next to the store and a Neo
folder set with `neo.statePath` are saved as well. The output names configured
folders that do not exist and symbolic links, which are not followed. The
script reads these places from `openclaw.json`. If it cannot read the file, it
saves only the given path and says so. From the installed plugin directory,
create and verify a snapshot using its reported ID.

```bash
node scripts/snapshot-store.mjs create --json \
  --state-dir "$PLUR1BUS_STATE_DIR" --base-db-path "$PLUR1BUS_STORE_DIR"
node scripts/snapshot-store.mjs verify --json \
  --state-dir "$PLUR1BUS_STATE_DIR" --id "$PLUR1BUS_SNAPSHOT_ID"
```

For restore, keep the Gateway stopped and pass the chosen snapshot ID and
store path.

```bash
node scripts/snapshot-store.mjs restore --json \
  --state-dir "$PLUR1BUS_STATE_DIR" --base-db-path "$PLUR1BUS_STORE_DIR" \
  --id "$PLUR1BUS_SNAPSHOT_ID"
```

Restore puts back exactly the folders the snapshot holds and leaves all others
alone. It refuses a snapshot that belongs to another store or lacks the active
embedding generation; restore the matching `openclaw.json` first in that case.
If a folder of the store was a symbolic link to another disk and is lost with
the store, create the folder and the link again first; the refusal names both.
The live deletion registry is kept, the snapshot only adds the files and single
records it lacks, in order of time. Damaged lines of the snapshot are left out
and named.

Restore keeps the previous store alongside the restored copy. It also returns
`run-state.json` and `merge-proposals.jsonl` from `<state>/memory` and keeps
the replaced files next to them. Archived memories are only added: an archive
file that exists is never replaced or removed. What the snapshot does not hold
stays as it is and is named.

Memories deleted after the snapshot are deleted again before the restored store
takes over. The script uses the plugin block of `openclaw.json` in the state directory to find the
deletion registry. If deletions are recorded and the script cannot read that
file, or `baseDbPath` names an unset variable, it stops with `config-unreadable`.
Without a plugin block it stops with `config-missing`. Both leave the live store
as it was. Active cards with the same text and scope as a card removed with
`/forget` are closed as well, unless they were stored after that deletion. If a
`/forget` was cut off by a crash and the previous store does not show whether it
took effect, its card is deleted too and named under `deletionsUnverified`
(`restore-snapshot.sh` prints a warning). Deletions made with `memory_forget`, `/wiki delete`
or a share retraction before this version are not on record. For the first two,
run `scripts/repair-tombstones.mjs --apply` before the restore. Exit code 2 means
that the log names no usable archive for some cards forgotten with `/forget`
(`withoutArchive`), not even through another deletion of the same card: a restore
deletes them again, but the same text can be stored anew. Cards deleted only with
`memory_forget` or `/wiki delete` never block their text. After a manual restore, pass
the safety copy of `restore-snapshot.sh` to `reapply-tombstones.mjs` with
`--previous`. Code that calls
`restoreSnapshot` directly must pass a reconciler once a deletion registry
exists; otherwise the call fails with `reconciler-required`.
If a restore was interrupted, run the same tool again. It starts from the state
before the first run and names the folders. Until then the other tool refuses,
and no new snapshot is taken.
[Snapshot and restore procedure](docs/group-speaker-backfill.md#rollback)

### Upgrade and rollback

Use the pinned release artifact and take a store snapshot before upgrading.
Keep a copy of the previous configuration. Restart the Gateway after
installation and check the PLUR1BUS tab or run the plugin selftest.

Starting with 7.21.11, opening an existing writable agent table adds six
columns for group speaker context. To return to 7.21.10 after that
migration, stop the Gateway and restore the pre-upgrade snapshot. The
backfill runbook also describes the offline option of dropping the six
columns, which retains headers already written. Remove any explicit
`captureGroupSpeakerContext` setting before starting 7.21.10.
[Group schema rollback](docs/group-speaker-backfill.md#rollback)

Do not restore a snapshot taken by `snapshot-store.mjs` of 7.29.5 or later by following
the 7.29.3 instructions. They ask for the active write path, while the snapshot
holds the whole store. With named namespaces or an active embedding generation
the 7.29.3 script then reports success, but the agents start with an empty
store. Restore the pre-upgrade snapshot instead, or see
[Rollback to 7.29.3](docs/configuration.md#rückweg-auf-7293-7295) for the safe
ways and the settings to remove first.

### Backfill older group memories

In 7.21.12, `scripts/group-speaker-backfill.mjs` can add evidenced
speaker and group details to old LanceDB group memories from the agent's
SQLite transcript. Run it in dry-run mode first and review the match and
skip counts. To apply, stop the Gateway and other store writers, take a fresh
snapshot of the active store, and pass that snapshot to the script with
`--apply`. [Dry run, apply, and recovery](docs/group-speaker-backfill.md)

## Documentation

| Guide | Covers |
| --- | --- |
| [Configuration](docs/configuration.md) | Capture, recall, providers, caches, and the dashboard. |
| [Experience levels](docs/experience-levels.md) | The four levels, the decision model per level, background jobs, and the notice for existing installations. |
| [Recall architecture](docs/recall-architecture.md) | Pipeline order, namespaces, access checks, and optional additions. |
| [OpenClaw compatibility](docs/compatibility-openclaw.md) | Host floor, SDK baseline, and verification scope. |
| [Embedding identity](docs/embedding-identity.md) | Provider identity, store metadata, and re-embedding. |
| [Engine API](docs/engine-api.md) | Host-independent engine contracts. |
| [Group speaker backfill](docs/group-speaker-backfill.md) | Transcript matching, snapshots, apply, and rollback. |
| [Plugin selftest](docs/selftest.md) | Install-time checks for native addons, embedding, capture, and recall. |
| [Migration from 5.x](docs/migration-v6.md) | Schema changes, feature profiles, and write controls. |
| [Release checklist](docs/release-checklist.md) | Packaging, registry publication, and release validation. |
| [Known issues](docs/known-issues.md) | Open issues and workarounds. |
| [Release history](docs/release-history.md) | Additional notes and measurements from earlier releases. |
| [Changelog](CHANGELOG.md) | Changes by version. |

Released under the [MIT license](LICENSE).
