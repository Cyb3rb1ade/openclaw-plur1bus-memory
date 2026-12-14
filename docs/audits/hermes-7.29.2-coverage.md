# PLUR1BUS 7.29.2 for Hermes

The [upstream release](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/releases/tag/v7.29.2) resolves to [b892946fde](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/commit/b892946fde292af99568eb754d06526d80d9b352).
The [seven commits](hermes-7.29.2-upstream-commits.tsv) since v7.29.0 touch 20 files. This port builds on [7.29.0 for Hermes](hermes-7.29.0-coverage.md) at e7846b1065, including the gateway dispatch and generation lease fixes. The npm distribution retains the upstream JavaScript paths. The Hermes installer includes the Python provider, Controls, Desktop and Dashboard.

## Review by commit

| Upstream | Effect in Hermes |
| --- | --- |
| 2fd4f0ee2f | Only the host binds the write session. A speculative read cannot redirect subsequent writes. Check the scope, session and peer before duplicate detection, online contradiction scoring, candidate selection or model input. Verify the source and replacement again on application, repair and replay. |
| ee7dc9336c | The 7.29.1 manifest, documentation and pinned version assertions are superseded by the final tag. |
| 70cd43c389 | Retain the authenticated Obsidian merge fixture. Native Controls reads the bound Hermes turn and checks the profile and sender before staging an explicit merge. A constant command name no longer stands in for the session. |
| 8167194b11 | The merged store privacy change is an ancestor of the port. Existing memory records keep their original bindings. |
| 78fe986c43 | Keep one active Telegram review handler per application, including repeated wiring and reconnects. Protect both outbound cards and inbound taps across profile changes. Existing Hermes buttons keep their original single-use tickets and expiry. |
| 609013a17c | The npm metadata, provider, Controls, Python distributions, catalog, installer and user interfaces carry the new release number. |
| b892946fde | Final upstream merge retained at the exact published commit. The inventory test checks the active source blobs, explicit package adaptations and removed paths. |

## Store boundaries

- The Hermes provider uses its initialized session ID and the host's session-switch callback. A routed tool call must match the gateway key. Per-turn automatic capture retains the originating turn's ID, even on a late completion.
- The asynchronous tool returns a queue receipt with an input hash. It never quotes an existing card, a model explanation or raw admission exception. Within the nearest 16 eligible tool candidates, identical active writes with matching text and validity bounds can reuse a card. Writes with explicit importance, different expiry, conflicting evidence or incomplete chat provenance are kept separate. This conservative check does not collapse merely similar text.
- The chat check is independent of recall weighting. Missing session IDs cannot authorize chat matches. The write path applies the session predicate before the nearest-neighbor limit and rechecks ownership before use. The online conflict check stays separate from ordinary semantic retrieval. Autonomous merges still require the existing explicit opt-in.
- A retry carries a digest of its original transport, profile, full scope and session. A different chat cannot consume or remove that entry. Older entries without sufficient identity remain queued for inspection. Only an unrouted headless runtime can replay the older format.

## Telegram and the settings UI

OpenClaw sends new reminder questions with `plurq` and routes older `plurr` reminder actions through their original authorization checks. In Hermes, Telegram confirmations already use a different single-use format, `plr729:`. Hermes accepts only its own tickets. Its reminder proposal still needs the explicit destination memory ID through the existing `/plur1bus reminders confirm` command. An unsuccessful click is never replayed automatically.

The visible change is in Telegram. The German and English buttons distinguish confirmation, merge acceptance and rejection and include a 24-hour expiry notice. Styling is optional on earlier SDKs. Only the last preview page permits approval. The Desktop and Dashboard switches under Private approvals keep their per-profile settings. The webchat still lacks verified device, session and administrator identity for chat approvals.

## Regression coverage

- `test_store_sessions_7292.py` and `test_store_merge_7292.py` exercise real LanceDB writes, identity changes, validity windows, attempted session substitution and durable readback.
- `test_retry_route_7292.py` covers identical actor IDs on different routes, legacy queues and dead-letter handling.
- `test_telegram_reviews_7290.py` exercises reconnect, stale applications, profile rebinding during authorization, single use, expiry and UI labels.
- `hermes-dashboard/tests/verify_review_gateway.py` uses a temporary Hermes home, the host memory manager and actual tool dispatcher. It verifies two identical writes, the session selected by the host, private review delivery and refusal in a group. Transport and embeddings are simulated.
