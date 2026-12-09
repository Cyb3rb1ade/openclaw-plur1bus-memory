# PLUR1BUS release history

These notes retain details from the former project README. They describe the
releases named in each section. See the [changelog](../CHANGELOG.md) for
the full sequence and the [configuration guide](configuration.md) for
current settings.

## Release notes

### New in v7.20.10 — auto-recall without echoes, dated state, clean embeddings

Everything stays stored; weak entries are ranked lower instead of being
filtered. The automatic recall before each turn now
- leaves out memories that only repeat the current message and memories of the
  running conversation that are still in context (new column `sessionKey`, in
  Neo `origin.sessionKey`; older records have no key and stay),
- multiplies the score after rerank by a rule-based quality weight (host
  envelopes, content-free agent self-introductions, filler-heavy voice
  fragments, very short texts, assistant claims; floor 0.35,
  `recall.qualityWeighting`),
- dates state claims older than two days in the prompt ("aktuell
  [Stand 14.09.2026] 7.12.2", `recall.volatileStateAnnotation`); the stored
  text stays,
- fills the Neo block only from lanes that match the record's category, without
  `[visible thinking]` placeholder lines, without behavior cards and with the
  record's date (`neo.recall.maxReflections`, `neo.recall.laneMinRelevance`).

`memory_recall` and `memory_search` still reach everything in the 7.20.9 order.
New memories keep their text verbatim but are embedded from a cleaned copy
without timestamps, transcript envelopes, stage directions and filler words
(`embedding.cleanText`, column `embeddingTextMode`); `scripts/reembed-clean.mjs`
re-embeds the existing rows (dry-run first, gateway stopped, snapshot
required). Capture no longer files "noch immer …" or pure questions as
preferences, tags subagent, helper and inter-session turns in `origin` and drops
only content-free host envelopes. The Cohere reranker sends the v2 request
(model from `reranker.model`, e.g. `rerank-v5.0-fast`) and cuts each document
to `reranker.maxDocChars` (default 1400) so query plus document stay under the
500-token billing unit.

### New in v7.20.9 — the Neo prelude keeps its vectors in memory

Before every auto-recall the Neo prelude compares the question with all
candidate vectors of the workspace. Until 7.20.8 it read each of them from
disk, one call per vector; once the page cache was dropped that took seconds
on the main thread and could push the whole recall over its time limit. The
vectors now stay in a process-wide cache (512 MiB for all workspaces,
`PLUR1BUS_NEO_VECTOR_CACHE_MAX_BYTES`, `0` turns it off). New vectors,
re-embeddings, compaction and replaced or shortened files are detected; after
every change of the vector file a few cached vectors are compared with the
disk. A cold start reads the vectors in a few large blocks, and a working set
above the limit keeps a stable part cached and logs one warning instead of
churning. Results are bit-identical to 7.20.8; on the production data the
search takes 25–70 ms instead of 1–2.6 s after a page-cache drop.

### New in v7.20.8 — the time filter only answers "when did we talk"

The recall used to drop every candidate whose `createdAt` fell outside a time
phrase in the question. `createdAt` is when something was said, so that only
fits questions about the conversation itself ("what did I tell you last
week", "was haben wir gestern besprochen", "Weißt du noch, was wir gestern
besprochen haben?"); the time phrase has to belong to the speech act, not to
what was said ("I told you he's coming on Thursday" does not filter). For
"where was Calvin in the last week of October" or "which shoes did I clean
last month" it threw away the evidence and kept fragments of the current day.
Now only such conversation-time questions filter (window widened by 2 h, since
auto-capture writes after the turn); event time, casual mentions, calendar dates and
"after the X" anchors leave the recall unchanged. The parser also stops
reading UUID fragments, line numbers and names like "Cyberpunk 2077" as years,
and "last week of October 2026" is October. Without the filter the bench lost
nothing and gained evidence for three LOCOMO and two LongMemEval questions.

### New in v7.20.7 — "yesterday" means the memory's yesterday

A memory that says "yesterday we went hiking" was written on its own date.
Models answering from recalled memories tended to read "yesterday" relative
to today. The recall block now states once that relative time words inside a
record refer to that record's created-at. In the LOCOMO bench this raised
multi-hop and temporal questions from 56.8 to 59.8 % (+3.0 points, three
repeats on identical recall).

### New in v7.20.6 — graph links across conversations, recall without reranker

- **Entity edges across conversations.** The memory graph linked two
  memories about the same person or thing only when they were captured in
  the same turn: topics are not stored in LanceDB, and the "recent" rows the
  graph compares against were the oldest rows of the table. Topics are now
  derived from the stored text and the recent rows are the newest.
- **Recall without reranker orders by relevance.** When the reranker fails
  (error, timeout, quota), memories are ordered by vector relevance; decay
  and the epistemic adjustment only break ties.
- **Canonical knowledge no longer takes memory slots** in the automatic
  recall; it comes on top of `maxPromptMemories`, capped by
  `canonicalMaxItems`. Tools with an explicit `limit` are unchanged.
- The query time parser uses the recall's `now`.

### New in v7.20.3 – v7.20.5 — Semantic Lens writer, chunked recall

- **7.20.5:** a list item found by the search is replaced by its whole
  message too; the comparison applies the split's list-marker rule. On 100
  LongMemEval questions with Jev-split stores: 89 % (unsplit: 90 %).
- **7.20.4:** split messages reach the prompt whole. The recall projection
  dropped the fields that link a part to its message, so the chunk dedup rules
  never ran; a part found by the search is now replaced by its whole message
  (small-to-big).
- **7.20.3:** the Semantic Lens index (`.plur1bus/semantic-lens-index.json`)
  is written every night from the neighbour lists in `link-index.json`; it
  never had a writer. Nightly semantic discovery works again: since June it
  skipped every memory because the scan dropped LanceDB's vectors.

### New in v7.19.1 – v7.20.2 — fixes and operator settings

- **7.20.2:** the group reasoning filter no longer swallows messages from
  humans. Senders listed in any channel's `allowFrom`/`groupAllowFrom`
  (wildcards excluded) always pass, so explicit mentions in a group reach the
  agent again.
- **7.20.1:** the Neo worker starts from the installed extension instead of a
  deleted plugin capture copy (OpenClaw 2026.11.5 and newer).
- **7.20.0:** dashboard card **Conversation compaction model** sets, per chat
  agent, the model OpenClaw uses to summarize the chat context
  (`agents.entries.<id>.compaction.model`). It needs a host that knows that key.
- **7.19.4:** critical pushes no longer wait for a gateway restart; the db
  adapter reads with `readConsistencyInterval: 0`.
- **7.19.3:** Neo journals keep at least 90 days instead of the newest 5000
  lines; trimmed lines are archived as `archive/<file>.<YYYY-MM>.jsonl.gz`, and
  the daily consolidation now prunes the store the hooks write to.
- **7.19.2 / 7.19.1:** `autoApplyLowRisk` applies note proposals again, note
  import skips prompt files and generated notes (`noteImportExclude`), and the
  morning review message is shorter.

Details for each version are in [CHANGELOG.md](../CHANGELOG.md).

### New in v7.19.0 — independent emotion and bilingual Telegram speech

An opt-in `emotion.jev` owner can assess incoming messages independently of the legacy mood writer (`shadow` logs proposals only, `active` drives the shared per-agent mood by elapsed time) and a new outgoing speech adapter (`scripts/plan-speech.mjs`) plans bilingual (`de`/`pl`) ElevenLabs delivery from canonical semantic intent rather than raw mood text. Both default to off; see [Configuration](configuration.md#independent-incoming-jev-emotion-emotionjev) for the rollout contract and `scripts/telegramTts/README.md` for deployment.

Also in this release: `@huggingface/transformers` moved to 4.3.2 and `zod` is pinned to 4.6.7, closing the high-severity advisories in both — `npm audit --omit=dev` is back to 0.

### New in v7.15.4 — the gc cap is checked against the set gc actually prunes

The cap may never drop below the largest store an agent currently holds, and the
dashboard used to derive that maximum from `cards.byAgent`. That list follows the
public id contract, which disagrees with gc's contract in both directions:
`safeAgentId` admits `_neo` and `_customer`, which the scan strips as reserved
before anyone counts them, and rejects `agent.v2`, which the list publishes. On
top of that, a partition whose row count failed was *removed* from the list
rather than reported as unknown. In each case the guard compared against too
small a number while the largest store could be the missing one, and let a
destructive cap through.

The scan now answers the question directly: `cards.largestAgentCards` is the
largest store the gc job would prune, counted by gc's own contract whether or
not the name may be shown, and `null` as soon as one of those counts is
missing. `byAgent` remains the display list. `agentListingsComplete` is
untouched — it answers a different question for `byPrimaryAgent` (are the ids
known?) and stays exact there.

Refusing with a reason: that case used to surface as `denied_value` ("outside
the allowed range"), which is not what happened. It has its own code,
`denied_unknown_count`, and its own message. A store with no partitions at all
now counts as known (zero) rather than unknown, so a fresh install can set the
cap.

Known limit: the capacity table still omits an agent whose count failed instead
of showing it as unknown. That is cosmetic and predates this release.

### New in v7.15.0 — switches and decisions on the cards, capacity at a glance

Every feature card now carries its own switch and the operating decisions
that belong to it — one row per setting with a select or number field and a
Save button. What is offered is a closed list in `lib/dashboard-settings.js`:
27 switches and 20 decisions (`schicht15.maxPromotionsPerRun`,
`skillMiner.autoApply`, `merging.autoApply`, `gc.maxMemoryCount`,
`criticalPush.maxPerDay`, the Continuity Engine sub-switches, the dream
narrative switches, and more); thresholds deliberately stay in the config
file. Each change is validated against the schema **before** it reaches
`openclaw.json`, and the gc cap is refused below the largest current store.
`llmRouter.defaultModel` — the model every task falls back to — sits in the
LLM Tasks panel. Five cards are new: Reactivation Recall, Reaction Nudge,
Morning Review, Evening Review, and Style Directive.

The new **Capacity & Runtime** panel is read-only: how full each store is
against the cap, what the last garbage-collection run did, whether the
gateway process is under memory pressure, and which runtime limits apply.

### New in v7.13.0 — the split now actually happens, and the whole row is kept

7.12.70 wired the split into capture, but it only ever fired on *structured*
text — bullet lists, headings, paragraphs. Prose and voice transcripts merely
set a `needsLlm` flag and passed through untouched. Measured against 90 real
rows: `whole` 20, `structural` **0**, `llm` 70. Not a single one would have
been split. A second defect compounded it: the capture path rebuilt its items
as `{ it, text, vector, ok }` and dropped the `chunkGroupId` on the way, so
even a successful split would have reached the database without its group key.

Both are fixed. Prose of eight sentences or more is now split at sentence
boundaries by rule — no model call, decimals and version numbers left intact.
Texts of four to seven sentences without structure are still kept whole on
purpose: cutting five sentences about one subject is worse than leaving them
together, and no rule can tell the two apart.

The second change is what to store. Measured on 100 deliberately hard cases
from real data, end to end (recall → answer model → judge):

| stored as | answered correctly |
|---|---|
| whole row only | 36 % |
| parts only | 49 % |
| **whole row *and* parts** | **64 %** |

Splitting alone wins retrieval but loses context; keeping the original row
alongside its parts recovers most of that loss without any model call. That is
now the default (`keepWhole`). The original row deliberately keeps an empty
`chunkGroupId` so it falls back to `sourceTurnId` — sharing the parts' group
would make the group cap of two apply across all of them and let at most two
rows per message survive, which is not what was measured.

**Cost.** Going forward a message costs about **3.86 rows** instead of one.
Existing rows are never split retroactively. The GC cap `maxMemoryCount` is
per agent and already stands at 150,000, which keeps it a safety net rather
than a routine pruner under the new growth rate — no adjustment needed.

### New in v7.12.70 — a message with several statements is stored as several vectors

A memory is embedded as **one** vector. When a single message carries several
independent statements, that vector is their centre of gravity and sits further
from each individual statement than it needs to — the row is not found, even
though the information is in it.

This is measurable. Across the production store, the median row holds 5
sentences, the 75th percentile 14, the 90th 31. In the LOCOMO benchmark 99.7 %
of the evidence being looked for **exists** as a row, but only 75.8 % of it is
retrieved. Nothing is missing; it is simply not found.

Capture now splits such a message **before** embedding — only then does each
part get its own vector. The split is deliberately conservative:

| Shape | Share of rows | What happens |
| --- | --- | --- |
| Fewer than 4 sentences | ~35 % | left whole |
| 4+ sentences with structure (bullets, paragraphs) | ~48 % | split by rule, no model call |
| 4–7 sentences without structure | ~13 % | left whole |
| 8+ sentences without structure | ~4 % | counted, not split |

Five sentences about one topic are worse cut apart than left together, and
without a model the one case cannot be told from the other — so the middle group
stays whole, and cases that would need a model are counted rather than guessed
at. A message never yields more than 20 parts; beyond that they are bundled, not
truncated, so no content is lost.

Parts of one message are linked by a new `chunkGroupId` column, and recall caps
how many parts of the same message may occupy one result list (two) — otherwise
a single verbose message would crowd out the diversity the split is meant to
win. The column is added to each agent's table when it is opened: idempotent,
per agent, and empty means "not split".

**What this costs.** The store grows. Measured without the cap, one agent went
from 9,379 to 32,066 rows; with the cap it is less, but still noticeably more
than before. Every row costs again in the hourly emotion job, the importance
job, garbage collection, and LanceDB fragmentation. Set `captureChunking: false`
to turn it off without redeploying. Existing rows are **not** split
retroactively.

**Choosing the storage mode.** The **Capture** card in the operator tab offers
the three modes directly, once `controlUi.writeActions` is `all`:

- **Both** — whole message *and* its parts. The measured default.
- **Parts only** — parts without the original row. About one row less per split
  message, at the cost of the context the whole row carries.
- **Whole** — no splitting at all (`captureChunking: false`).

Measured on 100 deliberately hard cases from real data on 2026-09-20 (recall,
answering model, judge): whole 36 %, parts only 49 %, both 64 %. Switching
back from **Whole** restores the split mode that was selected before. A switch
applies to newly captured turns; rows already stored are untouched.

Also fixed in this release: an ordinary classification used to move the decay
clock forward without applying the elapsed decay, so a 30-day-old strength of
0.8 stayed 0.8 instead of falling to 0.4 — a classification is not
reinforcement. And automatic flashbulb encoding could reclassify a row that had
been explicitly raised into the agent band, removing the core-memory exemption
it was given on purpose; the explicit classification now wins.

### New in v7.12.39 – v7.12.69 — importance from encoding, and a bench that measures the real pipeline

A condensed summary of the releases between the two sections below.

**Importance stopped coming from keyword lists** (7.12.63). A memory's
importance is now a judgement made when it is encoded, by the model, in the
hourly job — not a score derived from whether the text happened to contain a
word from a list. The stock of existing rows was re-judged afterwards: the
cluster of rows sitting at exactly 0.70 fell from 71 % to 11 %, spread over 55
distinct values. The emotion map now asks only about dimensions that are
actually populated (7.12.64), which shortens the prompt without changing what is
stored.

**Retrieval extends how long a memory is kept** (7.12.65, 7.12.66). A recall that
is separated in time from the last one now lengthens the half-life, not just the
strength — which is what makes a painful or often-revisited memory stay present
instead of decaying on schedule. The per-recall bonus no longer shrinks with the
number of recalls. Rows at 0.95 and above form an explicit **agent band** that
carries core protection, so a memory deliberately raised by the agent and the
user together is not quietly decayed away.

**The retrieval budget moved behind the reranker** (7.12.68). The pipeline used
to cut the candidate list to its final size *before* reranking, so the reranker
only ever saw what a cheaper stage had already chosen. Swapping the two stages
raised the share of runs where the sought evidence actually reached the answer
from 68.0 % to 91.3 %, and LOCOMO categories 1–4 from 46.8 % to 60.9 % —
without touching storage, embeddings, or the model.

**`bench/` — the measurement stand** (7.12.68) is now in the repository: LOCOMO
and LongMemEval harnesses that exercise the recall pipeline directly rather than
through the Gateway. It was the bench that exposed the budget-ordering defect
above, after three earlier explanations for the same gap turned out to be wrong.

**`lib/memory-chunking.js`** shipped in 7.12.67 as a library only, deliberately
unwired, so the split could be measured against real data before it was switched
on. It was wired into capture in 7.12.70 and made effective in 7.13.0 (above).

### New in v7.12.38 — the persona voice learns daily, from evidence

Persona evolution used to run once a week, hand the model only the current
profile and ask for "one small change"; the reply outcomes were merely a gate.
Now it runs daily (04:15, staggered per agent, `personaVoice.cron`/`timezone`
to override) with two brakes kept in `.adaptive-learning/persona-evolution-state.json`:
at least `minDaysBetween` days (default 2) since the last change, and at
least `minOutcomes` (default 10) new real reply outcomes since then, more than
half of them positive. Heartbeat turns no longer count. The model sees the
protected seed, the numbered learned lines, and up to six positive and six
negative excerpts (question, answer, the user's reaction) and answers with
`ADD: - …`, `REPLACE <n>: - …` or `NONE`. The managed block may hold 24 lines
(`personaVoice.maxBullets`, was 12 including the seed) and the injected
directive cap follows from that (lines × 130 + 80, default 3200 characters).
Existing weekly jobs are migrated to the daily slot on the next setup run.


Twenty-five releases in three days, all live-tested on a three-agent
installation. The [changelog](../CHANGELOG.md) has the details per version; the
highlights:

- **Prompt hook no longer waits on the database.** OpenClaw runs a plugin's
  `before_prompt_build` handlers one after another, each with its own 15 s
  timeout. Reply-outcome tracking ran first and waited for up to twelve
  sequential LanceDB updates, so recall started only after that timeout. The
  DB work now runs in a serial per-agent queue after the turn's recall
  (7.12.30). A new `recall prelude` log line reports where the pre-recall
  time goes; the query embedding runs under a budget (`neo.recall.global.embedTimeoutMs`).
- **Hook identity works with OpenClaw 2026.9 session entries** (7.12.30,
  7.12.32, 7.12.33). Session entries moved channel, account and target under
  `entry.delivery`; the resolver reads both the old and the new shape. Voice
  notes and photos without a caption now produce a dispatch ticket, and the
  fallback warning names the exact step and reason.
- **Neo store on a vector sidecar** (7.12.26). Embeddings live as raw
  float32 in `vectors.<gen>.f32` with byte offsets in `vector-index.json`
  instead of JSON number lists; a 200 MB candidate journal shrank to about
  13 MB plus a 38 MB sidecar. Lossless; inline vectors keep being read.
  `scripts/migrate-neo-vectors-sidecar.mjs` migrates existing stores.
- **Global candidate search** (7.12.27, 7.12.28). Recall searches every
  candidate of the workspace by cosine on the sidecar, with a recency
  discount and de-duplication against injected LanceDB memories
  (`neo.recall.global`). A metadata index (`candidate-index.jsonl`) keeps
  the horizon independent of the journal cap and makes the search cost
  60–140 ms after the first read.
- **Nightly LanceDB compaction** (7.12.31, 7.12.33). Every row update creates
  a fragment and a version; tables reached hundreds of one-row fragments and
  thousands of versions, which made vector search and updates ten times
  slower. `consolidate-daily` now runs `optimize()` per agent
  (`dailyConsolidation.lancedbOptimize`, versions older than 24 h are pruned).
- **Daily consolidation repaired** (7.12.24, 7.12.29). Graph edges whose
  memories are gone are pruned; the memory-dynamics decay scans only the
  agent's own partition instead of failing on the first foreign-scope row;
  ACL denials carry a code, a reason and the row id.
- **Emotion tier 3 moved to a cron** (7.12.22, 7.12.23). Capture runs tiers
  1/2 only; the hourly `emotion-refine` job refines rows the fast tiers were
  unsure about, and always rows with importance ≥ 0.9.
- **Cold-start and worker fixes** (7.12.20, 7.12.21, 7.12.24, 7.12.25).
  Stable turn identity for capture, a persisted cap-check watermark for the
  journals (first append after a restart dropped from 17 s to under 1 s),
  worker warm-up per plugin instance, worker timings in the capture log.
- **Operator path for chat commands** (7.12.18, 7.12.19, 7.12.24).
  `openclaw plur1bus-command --agent <id> --session <key> [--locale xx] "/…"`
  runs any chat command as operator against the same Neo store the hooks use.
- **Reminder nudge loop closed** (7.12.24): a presented reminder can no longer
  be captured as a new reminder.

### New in v7.12.0 — Jina v5 Text Nano is the proposal for new installs

- After the lab test (see the comparison below) the provider wizard and the
  shell installer offer `jinaai/jina-embeddings-v5-text-nano-retrieval` as
  option 1 and default; OpenAI is option 2, E5 the keyless fallback, Jina v3
  stays selectable for existing installs. Non-interactive and dry runs need
  `PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE=1` to accept CC BY-NC 4.0 and fall
  back to E5 otherwise, rather than failing or acknowledging a license silently.
- Existing installs are not touched. The dashboard's Embedding Dimension
  Planner now recommends the migration to Nano when another embedding model is
  active: prepare the target in Model Preparation, then run the re-embedding
  migration (dry run, copy, separate switch); the old generation stays for
  rollback.

### New in v7.11.0 — Jina v5 Text Nano as a local embedding option

- The published Q8 ONNX export of `jinaai/jina-embeddings-v5-text-nano-retrieval`
  is pinned (five artifacts, about 265 MB, SHA-256 checked). A `jina-v5`
  runtime branch validates the EuroBERT config, takes the graph's own
  `sentence_embedding` (normalized last-token pooling) or pools over the
  attention mask itself, truncates to 32 to 768 Matryoshka dimensions, and
  distinguishes queries from documents by the published `Query: ` and
  `Document: ` prefixes, refusing any other prefix. Targets `jina-v5-nano-*`
  appear in the schema, the dimension planner, the dashboard switch (same
  re-embedding migration), wizard option 4 and installer choice `jina5`, each
  behind the CC BY-NC 4.0 acknowledgement. An option, not a proposal: the
  default stays where it is until the PLUR1BUS lab test against v3 is in,
  and existing configurations are untouched.

### New in v7.10.0 — BGE is the recommended local reranker

- The provider wizard and the shell installer now offer the local BGE reranker
  as option 1 and the default; Cohere is option 2, Jina v2 stays under the
  advanced options. The choice is selected by key, so the order can change
  without shifting the branches. The reason is documented under
  [Choosing embedding and reranking models](#choosing-embedding-and-reranking-models):
  on the multilingual benchmarks that matter for memory cards BGE is ahead or
  level, and it needs no license consent. Nothing changes for an existing
  configuration; the runtime default was BGE already.

### New in v7.7.0 — dreams on OpenClaw's own Dreams page

- **PLUR1BUS dreams show up in Settings → Memory → Dreams.** Light and REM
  narratives are written into the agent's `DREAMS.md`, in the host's entry
  shape inside its managed diary block. Only the agent's private partition
  writes there; shared partitions never do. `dreaming.narrative.diary` turns
  it off. To give the diary one author, switch the host's own managed dreaming
  off. The host reads that switch from the memory slot owner's entry, so it is
  `plugins.entries.memory-lancedb-namespaced.config.dreaming.enabled: false`,
  not memory-core's flag.
- **The Memory page knows the engine.** PLUR1BUS now registers the memory
  runtime the host expects from the slot owner, so Overview and Scene report
  PLUR1BUS' provider, model, embedding state and card count instead of
  "memory plugin unavailable". Host-side search runs through PLUR1BUS' recall
  pipeline on the agent's private partition only.
- Not reachable from a plugin: the counters under Advanced and the phase chips,
  which read memory-core's internal short-term store and its managed cron.

### New in v7.5.0 — native integration and verified local models

- **No OpenClaw bundle patching.** Feature cron commands use OpenClaw's public
  plugin registration and `gateway-runtime` dispatcher capabilities. Missing
  capabilities fail closed; PLUR1BUS never rewrites OpenClaw source, dist, or
  `node_modules` files.
- **Exact 2026.8.x release contract.** Package metadata pins the tested host
  and SDK identity to `2026.8.1`/`2026.8.2`, while runtime behavior is guarded
  by feature detection rather than version-string branches. OpenClaw
  `2026.9.1` stable is additionally verified (see the compatibility contract).
- **Pinned local inference.** E5 embeddings, the optional multilingual Jina v3
  embedding, Jina reranking, and the free BGE fallback use immutable Hugging
  Face revisions with exact required-file sizes and SHA-256 verification before
  Transformers.js loads them. Jina v3 embedding is offered separately because
  its CC BY-NC 4.0 license does not permit commercial use without other terms.
- **Activation-owned preparation.** Selecting a local-model preparation profile
  stages no work during plugin discovery. The download begins only after
  OpenClaw activates the PLUR1BUS service, and shutdown or replacement drains
  it through the public service/runtime lifecycle.
- **Lifecycle-owned Obsidian watcher.** OpenClaw starts the Bridge only after
  registry activation and stops it before replacement. Periodic scans queue
  inbound review candidates without starting a Memory write; an authorized
  explicit apply remains required for durable inbound mutation.
- **One local model across scoped registries.** OpenClaw's request-scoped
  provider registries delegate local embedding inference to the activated
  PLUR1BUS owner over a private, authenticated Unix socket below the PLUR1BUS
  state directory. It is never published as a host port, binds exact model and
  dimension identity, and closes before the activation-owned model.
- **Deterministic regression timing.** CPU-bound performance contracts measure
  process CPU time; repair diagnostics drain naturally before process exit.

### New in v7.4.0 — evidence the agent can stand behind

- **An epistemic status every write earns.** New user captures are recorded as
  `observed`, every other new write as explicit `untrusted`; nothing invents
  `trusted` any more. The skill miner clusters `observed | corroborated | trusted`
  plus valid pre-cutoff legacy rows and no longer applies a 30-day lookback, so
  an existing install keeps mining its history instead of reporting `scanned: 0`.
  The cutoff marker is written once, at the first upgrade, before the first write.
- **Skill approval survives a crash.** `SKILL.md` is written first (tmp + fsync +
  rename), then the evidence transitions; a partial failure stays
  `activation_partial` and can be re-applied idempotently.
- **Forgotten stays forgotten.** Every reachable card re-insert — store, content
  update, `updateCard`, compaction, auto-capture, light-dream rewrite — checks the
  tombstone registry before `table.add`. Same-text replay by the user is still
  allowed. Since 7.16.11 only the human `/forget` writes into that registry; the
  model's `memory_forget` hides a card without blocking its text.
- **A global inject budget** (`recall.globalInjectMaxChars`, default 17000) trims
  memories before time and reminder context, so a large recall can no longer
  crowd the rest of the prompt out. An inner budget on the memories block
  itself, `recall.memoriesMaxChars` (default 12000), caps
  `formatRelevantMemoriesContext`'s own output before the global budget ever
  sees it — see `docs/configuration.md`'s "Prompt-Injektions-Budgets" for how
  the two relate.
- **Two new curation commands.** `/plur1bus curation resolve <keep|drop>` ends a
  neo `conflict` without any hard filter, and `/plur1bus curation drop-injected`
  demotes only *injected* behaviour conflicts after a preview and a nonce —
  genuine conflicts are never touched.
- **Derived records carry visibility.** Pattern and dream writers stamp scope;
  readers filter by requester. Legacy records without a stamp stay own-agent only.
- **Legacy compatibility note.** The 7.4.0 release could opt out of its then
  current dispatcher rewrite. Version 7.5.0 removes that rewrite completely.

### New in v7.1.0 — audited ownership, recall, and operations

- **Complete high/medium audit remediation (B1–B15)** — durable memory writes, timeout settlement, cancellation barriers, diagnostics, installer paths, operational maintenance, Obsidian mutations, and background jobs were hardened and regression-tested.
- **Strict memory ownership** — private, workspace, and user data use canonical agent/workspace/user request contexts. Sharing is explicit, confirmation-bound, owner-bound, and isolated in separate storage pools; unbound or conflicting rows fail closed.
- **Recall and namespace closure** — B12 Core and B12-P add secure read-only legacy access, globally bounded multi-namespace recall, adaptive budgets, compression, decision traces, and strict graph/provider authorization.
- **OpenClaw owns the LLM choice** — PLUR1BUS feature routes inherit the effective target agent model unless a feature has a complete explicit direct-provider override. Hard-coded chat-model defaults were removed.
- **Exact LLM result cache** — deterministic internal transforms can reuse validated, bounded, agent-scoped results without leaking prompts or credentials.
- **Dependency and runtime baseline** — patched transitive dependencies and `sharp@0.35.3` close the dependency audit; PLUR1BUS now requires Node.js 22.22 or newer.
- **Release verification** — the release baseline contains 3,260 tests (3,259 passed, 0 failed, 1 skipped) and `npm audit` reports 0 vulnerabilities.

### New in v6.9.x — Runtime fixes, cron provisioning, and emotional dynamics

- **REM-Dream cron provisioning** — New installs provision `rem-dream` when `merging.enabled: true` is explicitly authored, instead of shipping an enabled handler without a scheduler binding.
- **`/state` command fix** — The top-level status command no longer crashes on an out-of-scope `ctx` reference.
- **Emotion config-schema sync** — The strict schema now accepts the documented emotional-dynamics keys used by 6.9.x configs.
- **Generic temperament defaults** — Shipped defaults no longer bake in agent-specific personalities; per-agent temperament belongs in user config.
- **Emotional dynamics** — Mood persistence, temperament presets, decay modulation, and stronger mood-congruent recall boosts landed in the 6.9.0 line.

### New in v6.8.x — Code-review hardening

- **i18n sync** — 752 missing translation keys added for new OpenClaw channel wizards (IRC, Feishu, NextcloudTalk, Google Chat).
- **TypeScript optional dep** — `typescript` is now declared as an `optionalDependency` so the code-index feature works out of the box without forcing TS on all users.
- **Installer fixes** — `buildInstallLogEvent` now correctly passes `featureMode` instead of hardcoding `"preserve"`; dry-run vs. remote-target warnings are properly distinguished; dead code removed.
- **Installer performance** — 9 sequential `jq` subprocess calls consolidated into batch `eval`+`@sh` extracts.
- **Neo worker drain** — Missing `await` on `drainEmbeddingQueue()` caused the unresolved Promise to be serialised as `{}` in `postMessage`; callers now receive correct drain results.
- **Auto-capture robustness** — `statSync` race condition fixed (file deleted between `readdirSync` and `statSync`); `addQueryVector` null-return guard added.
- **ts-source-indexer** — O(n) `symbols.find()` in AST visitor replaced with a `Map` for O(1) lookup.
- **Manifest sync** — `openclaw.plugin.json` version aligned with `package.json`.
- **Security hardening** — `scope: "user"` writes now require an authenticated user identity (`user` scope is owner-bound) and are filtered in recall/visibility checks.

### New in v6.8.0 — Release readiness, code context, and runtime packaging

- **Media diarization context** — Async diarization merge pipeline, manual speaker mapping, contextual speaker-name proposals, and no biometric enrollment.
- **Emotional-state injector packaged** — Tracked `.openclaw/extensions/emotional-state-injector/` files are included in the npm tarball; runtime activation still requires the OpenClaw plugin entry/allow config and a gateway restart.
- **Performance follow-up** — Legacy auto-capture duplicate checks are batched, duplicate lookup can use ANN multi-query search when available, JSON hot-path writes are queued asynchronously, and high-cost prompt work is narrowed.
- **Optional code index** — Local JS/TS index generation writes `.plur1bus/code-index.json` and can render bounded `<code-context>` query output.

### Experimental code index

PLUR1BUS can build a local JS/TS code index without CocoIndex:

```bash
npm run code-index -- /path/to/workspace
npm run code-index -- /path/to/workspace --query "/plur1bus code-index"
```

The index is written to `.plur1bus/code-index.json` and contains normalized files, symbols, import/call/register edges, and symbol chunks. `--query` prints a bounded `<code-context>` block from the generated index. It uses the TypeScript Compiler API through the optional `typescript` dependency and keeps the PLUR1BUS schema independent of the parser implementation.

### New in v6.7.x — Multi-Namespace, Temporal Continuity & Source Sync

- **Multi-Namespace Pool** — One validated agent can opt into recall across named LanceDB storage namespaces; this never selects another agent and is not cross-agent sharing.
- **Temporal Continuity Context** — Auto-injected time-anchor block lets the agent orient itself after gaps or compactions without hallucinating dates.
- **Conflict Summary Management** — Contradiction detector now emits structured conflict summaries; `/plur1bus obsidian conflicts build` renders them as Obsidian pages.
- **`/plur1bus start` onboarding** — Read-only status and onboarding guidance for feature profiles and vault setup.
- **Auto-capture schema sync** — `scripts/auto-capture-lancedb.mjs` gains `workspaceKey` field; schema migration is backward-compatible and idempotent.
- **Internal-turn skip guard** — `shouldSkipAutoRecallForInternalTurn` prevents feedback loops when the gateway injects synthetic cron messages.

### New in v6.4.0 — Emotion Tier-Config

- **Budget-Gate per tier** — Tier-1 (regex), Tier-2 (heuristic), Tier-3 (LLM) independently enable/disable.
- **Configurable model per tier** — An absent model uses the effective OpenClaw agent model; `gpt-4o-mini` is only an explicit override example.
- **Feature-Toggle** — Lock `emotionTier` to a specific tier or use `auto` for dynamic escalation.
- **Graceful degradation** — Falls back from Tier-3 to Tier-2 when neither a native OpenClaw route nor a complete direct override is available.

### New in v6.2.0 — Correction-as-Recall

- **`/correct` treated as recall event** — After `safeUpdate()` inserts the corrected card, `applyRetrievalReinforcement` refreshes `lastRetrievedAt`, increments `retrievalCount`, and boosts `memoryStrength`.
- **Null guard** — If `getById(newId)` races or fails, reinforcement is silently skipped; the correction itself is never rolled back.

### New in v6.1.4 (Consolidation)

- **ACL / Access Control** — Agent- and workspace-scoped memory access. `searchByTopic`, `getCard`, and recall pipeline filter by ACL. Unauthorized access is logged.
- **Feedback loop (`/mf`)** — Thumbs-up/down/neutral feedback on any memory result. Persisted per workspace.
- **Temporal reasoning** — Queries like "last month" or "3 days ago" parsed to concrete date ranges before boost/rerank. Since 7.20.8 only questions about the conversation time ("what did I tell you last week") filter by them.
- **Collaborative memory (`/share`)** — Copy any card into a workspace-shared pool with ACL protection.
- **Query refinement** — Automatic query rewrite on poor first results, merged and deduplicated.

### New in v6.1.2 (Engram — Recall Hardening)

- **Recall hardening** — `maxPromptMemories` (default 12), dedup threshold 0.78, acronym recognition, `canonicalMaxItems` (default 5).
- **Typ-based half-life** — `halfLifeDaysMap`: transient (60d), episodic (180d), longContext/project (600d).
- **Performance** — LRU+TTL embedding cache, semantic recall compression, adaptive recall tiers, graph-index traversal, reinforcement loop.
- **Security** — SQL-escaping, ACL hardening for destructive commands, path-traversal protection, filter-parser injection resistance.

### New in v6 (Base)

- **Semantic long-input handling** — `/memory`, `/forget`, `/correct` accept any length. >6k chars are semantically compressed; >100k chars prompts for file/vault source.
- **Feature activation profiles** — On first start proposes a `recommended` profile (all features active, Obsidian/reviews marked `pending_setup`). Core memory works immediately; advanced features require explicit confirmation.
- **Proposal-only merging** — Daily compaction detects duplicates, generates merge proposals in `merge-proposals.jsonl`, **never auto-applies**.
- **Conflict resolver** — Scans for contradictions, emits `recommendation` (`review_only` or `apply_via_safe_reconsolidation`), **never modifies** memory directly.
- **Reranker timeout & fallback** — Configurable timeout (default 5s) with automatic fallback to vector-only ranking.
- **schicht15 deduplication** — KNOWLEDGE.md promotions tracked per workspace+agent. Double-promotion prevented via `memoryId` + optional `contentHash`.
- **Obsidian bridge apply mode (safe)** — `mode: "apply"` creates per-file backups, manifest (beforeHash/afterHash), and audit-log entry. Vault path confirmation required before first write.
- **Rate-limited background jobs** — Daily consolidation capped at 1×/day/agent; REM dreaming at 1×/week.

## Historical model notes

These comparisons record the model choices and measurements at the time.

### Choosing embedding and reranking models

PLUR1BUS ships a keyless fallback for both stages and recommends something
stronger for each. The two choices are not equal in weight: the embedding model
decides how well recall separates hits from noise, the reranker only refines
the candidates the embedding already found.

**Embedding.** The fallback `intfloat/multilingual-e5-small` (fixed 384
dimensions) packs its vectors into a narrow cone. Texts that have nothing to do
with each other still land at a cosine similarity around 0.84, which is a recall
score of roughly 0.86 on the `1 / (1 + distance)` scale PLUR1BUS uses. Hits and
background noise sit so close together that neither the ranking nor a threshold
can separate them cleanly, and the band 0.96 to 1.0 reserved for agent-marked
cards as well as the duplicate threshold of 0.95 lose their meaning. This is
exactly what the compatibility lab showed when it measured with E5 and no
reranker. The recommended model spreads similarities much wider:
`jinaai/jina-embeddings-v3` (multilingual, Matryoshka dimensions from 32 to
1024, CC BY-NC 4.0 license consent required). With it, ranking and thresholds
do their job. The provider wizard and the installer now recommend EmbeddingGemma 2 (q8,
Apache-2.0) as their first option, the uniform local default; Jina v5 Text Nano
stays selectable (CC BY-NC 4.0 consent required, see the lab test below), OpenAI is
the hosted alternative, Jina v3 stays selectable for existing installs, and E5
is only the small keyless fallback. The embedding model is switched from the PLUR1BUS tab
as well (`controlUi.writeActions: "all"`): the button picks the target model,
model preparation downloads and verifies it, and the re-embedding migration
then runs from the same page with a dry run, a copy, and a separate switch.
Unlike the reranker switch, every card is embedded again along the way, so
it takes time and disk space, and the old generation stays available for
rollback.

The plugin exposes EmbeddingGemma 2 to OpenClaw hosts via the generic embedding provider contract
under the ID `plur1bus-embeddinggemma-2` (`google/embeddinggemma-2`, Apache-2.0, default q8, 768d with Matryoshka
options 128/256/512/768, 8K tokens context). It is the recommended local entry alongside `plur1bus-openai`,
`plur1bus-openai-compatible`, and `plur1bus-e5-small`. Existing stores retain their configured adapter;
switching to `plur1bus-embeddinggemma-2` triggers the copy-on-write re-embedding migration.

*Which dimension.* Jina v3 is trained with Matryoshka representation learning,
so the vector can be cut to 32, 64, 128, 256, 512, 768 or 1024 dimensions. The
Jina paper (table 7) reports retrieval nDCG@10 of 63.35 at 1024, 63.30 at 768,
63.16 at 512, 62.72 at 256, 61.64 at 128, 58.54 at 64 and 52.54 at 32. Keep the
PLUR1BUS default of **1024**: at memory scale the vectors are small anyway
(50,000 cards are about 200 MB of float32 vectors), and the duplicate threshold
of 0.95 and the reserved band above 0.96 are calibrated on full-width
similarities. **512** is the economical choice for very large stores or weak
hardware; it halves storage and ANN cost for a loss of 0.2 points. Do not go
below 256: from 128 down the recall loss becomes visible and the similarity
spread compresses, which moves every threshold. The dimension is baked into
the table, so changing it later means another re-embedding run.

*Jina v5 Text Nano (7.11.0), an option with the lab test pending.* The
EuroBERT-based nano model (239M parameters, 12 layers, 768 dimensions with
Matryoshka down to 32, 15 European languages including German, CC BY-NC 4.0)
runs as the upstream Q8 export at roughly a quarter of v3's compute and about
265 MB on disk; on the reference machine one card embeds in about 0.45 s and
the process grows by about 120 MB. Jina reports MMTEB 65.5 against 64.44 for
v3. Queries and documents are told apart by the `Query: ` and `Document: `
prefixes. Whether it becomes the proposal for new installs is decided by the
PLUR1BUS lab test on real memory cards, not by the version number. That test
ran on 5 September 2026 (OpenClaw 2026.9.1, Transformers.js 4.2.0, 12 cores
shared with other work): 1,031 active cards of one agent, 72 real recall
queries from the gateway log, the production ranking (OpenAI
`text-embedding-3-large`, 3,072 dimensions) as reference, both models through
the real provider with the 512-token cap, in separate processes, back to back.

| | Jina v5 Text Nano, 768d | Jina v3, 1024d |
|---|---|---|
| Production top-1 found at rank 1 / within top 5 | 48.6 % / 70.8 % | 47.2 % / 73.6 % |
| Overlap of the top 5 with production | 47.2 % | 46.1 % |
| Median top-1 similarity / median noise band (ranks 11 to 50) | 0.615 / 0.333 | 0.721 / 0.541 |
| Margin top hit over noise, median / 10th percentile | 0.242 / 0.132 | 0.153 / 0.100 |
| Distinct-card pairs at or above 0.95 / 0.96 (production: 59 / 49) | 90 / 81 | 84 / 66 |
| Model load | 5.1 s | 14.1 s |
| One card in a batch of 8 (migration path) | 478 ms | 1,556 ms |
| One card alone (capture path) | 313 ms | 416 ms |
| One query (recall path) | 256 ms | 124 ms |
| Process growth after load / peak | 444 MB / 1.2 GB | 1,120 MB / 2.3 GB |

Reading it: on ranking quality the two are level within the noise of 72
queries. Nano separates hits from the noise band much more clearly (v3
compresses similarities into a narrow band around 0.54, which is what makes
thresholds hard to set), embeds cards three times faster in batches, loads in
a third of the time and needs half the memory; v3 answers a single query
twice as fast, which at a quarter of a second is not a user-visible
difference. Both models push more distinct pairs above the 0.95 duplicate
threshold than the production model, mostly genuine near-duplicates. On these
numbers the maintainer made Nano the proposal for new installs in 7.12.0 and
recommends existing installs the migration from the dashboard: prepare the
Nano target in Model Preparation, run the dry run, copy, then switch; the old
generation stays for rollback. Nothing migrates on its own.

**Reranking.** The reranker reviews the 40 candidates the vector search returns
and removes the ANN noise. Two local models are pinned, both quantized ONNX
through Transformers.js: `bge-reranker-v2-m3`, which the installer proposes
and the runtime uses when nothing else is configured, and
`jinaai/jina-reranker-v2-base-multilingual`, available under the wizard's
advanced options and as a dashboard switch. Switching between them is a
runtime choice without any data migration (see `controlUi.writeActions`). The
two models differ in size and in what they are good at:

| | Jina reranker v2 | BGE reranker v2-m3 |
|---|---|---|
| Parameters, layers | 278M, 12 layers | 568M, 24 layers |
| Context per query+document | 1,024 tokens | 8,192 tokens |
| Quantized ONNX artifact | 280 MB | 570 MB |
| License | CC BY-NC 4.0 | Apache 2.0 |
| BEIR nDCG@10 (English) | 53.17 / 57.06 | 53.65 / 56.51 |
| MKQA (26 languages) | 54.83 / 67.90 | 54.17 / 67.88 |
| MIRACL nDCG@10 (18 languages) | 63.65 | 69.32 |
| MLDR recall@10 (long documents) | 68.95 | 59.73 |
| CodeSearchNet MRR@10 / CoIR nDCG@10 | 71.36 / 56.14 | 62.86 / 35.97 |
| ToolBench recall@3 | 77.75 | 78.46 |

Where two numbers are given, the first comes from the Jina model card and the
second from the jina-reranker-v3 paper; the two evaluations use different
candidate sets, so compare within a column pair, not across. On English and on
the 26-language MKQA set the two are level. BGE is clearly ahead on MIRACL,
the broad multilingual retrieval benchmark, and slightly ahead on tool
retrieval. Jina is clearly ahead on long documents and on code, and at half the
depth it reranks noticeably faster on CPU; Jina quotes up to 15x the document
throughput of BGE with flash attention on a GPU. For PLUR1BUS memory cards,
which are short German or English summaries, multilingual ranking quality is
what counts, and long documents and code do not occur. **The recommendation
is therefore BGE**: ahead or level on the benchmarks that matter here, Apache
2.0 without a license consent, at the price of roughly twice the CPU time per
query, which is a fraction of a second for 40 short candidates on an ordinary
server. Pick Jina only when a weak CPU runs into the reranker timeout of five
seconds; the quality loss is small.

Sources: [Jina model card](https://huggingface.co/jinaai/jina-reranker-v2-base-multilingual),
[BGE model card](https://huggingface.co/BAAI/bge-reranker-v2-m3),
[jina-reranker-v3 paper, table 2](https://arxiv.org/abs/2509.25085),
[Jina Reranker v2 announcement](https://jina.ai/news/jina-reranker-v2-for-agentic-rag-ultra-fast-multilingual-function-calling-and-code-search/).

Settings for both stages are described in
[docs/configuration.md](configuration.md); the installer offers the
preparation profiles for the local models.
