# Hermes 7.29.7 graph, configured vault and Wiki

Compared OpenClaw `v7.29.2` through `d3b9425038` with the native adapter at `4c479ba820`. Reference behavior comes from `lib/wiki-command.js`, `lib/obsidian/semantic-link-discoverer.js` and the upstream Wiki, semantic link N65, shared-vault N64, discovery budget, discovery scope, memory target, cross-run graph and experience export tests.

## Graph and experience

- The “Lebendig” level resolves omitted review and link settings only for an enabled bridge and an existing, unambiguous native agent workspace. The configured path must identify that workspace. It cannot redirect a write. Lower levels suppress the promotion. Private review preparation defaults to silent delivery. No new delivery or import permission follows from selecting an experience level.
- Semantic discovery uses the active private writer. The shared scan checks owner, kind, trust, conflicts, expiry, vector validity and duplicate IDs. Its checkpoint retains IDs, vector digests and failed work in retry order. The smaller configured search budget applies per run. Declared discovery thresholds take precedence over the graph threshold, then the 0.78 default. A bad export threshold leaves private indexing available.
- Publication requires a complete scan and an unchanged writer and table version. The private index can run without a vault. Discovery can update verified Hermes mirrors with the private lens disabled. Both endpoints require owned, unchanged content. Existing direct links survive a change of discovery threshold. A blocked mirror or foreign index stops export before planned writes. Each file has its own receipt. A crash during a multi-file write can leave an incomplete set until the next run.
- Lens timeouts keep already found candidates. Ordinary recall, graph hydration and materialization check the kind before using content. Discovery and graph links exclude reminders and Wiki cards. The legacy scoped graph journal remains a separate API and cannot replace an unowned file.

## Wiki

The native `/wiki` alias and `/plur1bus wiki` share a literal human command check. Telegram requires an admitted owner in a private chat. Discord and Slack require a current private route with a platform-qualified owner mapping. There is no group, model-tool or actorless CLI grant. For example, `/wiki add Atlas: A collection of maps` stores an entry and `/wiki Atlas` retrieves it. Search ranks exact normalized names ahead of word and semantic matches. The fallback considers ordinary eligible memories. English and German results contain bounded excerpts and complete IDs. A failed query encoder returns an unavailable result.

Deletion first scans all matching names without loading vectors. Ambiguous and similar names offer IDs with short excerpts. An exact name such as `/wiki delete Atlas` or an explicit ID requires an expiring confirmation bound to the actor, route, scope, writer, card and metadata. The final check covers intervening edits and disputes. A successful retry verifies the original archive and deletion history. The generic edit, share, prompt, capture promotion and automation paths exclude Wiki entries.

The native writer uses `sourceRole` and preserves `memoryKind` on schemas that already have it. Both migration paths keep the original scope, critical and validity fields and human-only kind. The shared `card_ownership` validator checks both projections, aliases and nested ownership claims. Only a matching original ID, source agent and deterministic migration mapping can account for a remapped legacy ID. A workspace Wiki never becomes private through migration.

## Verification and limits

On local Python 3.12, 1,459 tests and 68 subtests passed in the combined graph, controls, review, vault, migration, recovery and retrieval suites. The 115 focused cases live in `test_graph_discovery_7297.py`, `test_vault_experience_7297.py` and `test_wiki_7297.py`. Tests use disposable local LanceDB stores, simulated identity and delivery, and deterministic query vectors. The recovery suite also checks migration IDs, ambiguous UUID spellings and stale deletion history.

The scheduled private graph avoids combining unrelated chat origins. The native link index has a 1 MB limit. Discovery never creates missing memory notes or adopts an unknown index. Wiki searches page through the eligible private Wiki to preserve exact names. They return excerpts without a second synthesis model. No live messenger, user vault, hosted encoder or deployed package was used.
