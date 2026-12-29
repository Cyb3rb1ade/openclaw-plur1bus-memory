# Private workspace reviews in Hermes 7.29.7

Compared upstream `v7.29.2` through `d3b94250389c58a744c1f7700a402b3d23f8b337`, especially the 7.29.5 private decisions, 7.29.6 expiry and 7.29.7 evening changes, with the native provider and Controls.

## Operator behavior

Enable `obsidianBridge.enabled` on the private agent profile. With no experience level selected, review preparation follows the existing explicit review settings. Alive also enables private preparation for a configured native workspace unless that review is disabled. Reviews inherited only from Alive default to silent delivery. Explicitly enabled review jobs default to an announcement. Evening delivery follows the active morning setting unless the evening has its own override. Lower levels suppress these reviews and leave the bridge service unchanged. The bridge honors its write permissions, dry run and exclusions. `review.morningButtons` defaults to true within this opt-in. `obsidianBridge.autoApplyLowRisk` is a separate explicit choice. `morningReview.writeReviewBundle: false` gives a read-only preview.

- A verified owner can type `/plur1bus obsidian morning-review`, `/plur1bus review show [bundle-id]`, `/plur1bus review backlog` or `/plur1bus evening`. The typed flow prints single-use commands. Individual approval and typed execution are separate. `review apply <bundle-id>` opens the current approvals and offers a bound execution command.
- Telegram uses private buttons. Discord uses a verified direct conversation and single-use yes/no references. A bare quoted answer checks the bot's message ID when available. Approval appears on the final page only. Group approval includes eligible low-risk notes only. Medium-risk notes require individual review. Blocked notes have no execution action.
- The hourly job checks the specified local hours, defaulting to 09:00 and 18:00 in the review timezone, the configured timezone or Europe/Berlin. A whole-hour daily cron is accepted when no hour is set. There is one run per local day and slot. Missed hours are not replayed. Set `obsidianBridge.eveningReview.enabled` for the evening check. A scheduled Telegram notice contains only a count and command for the newest bundle under 24 hours old with pending proposals. Silent delivery and empty results send nothing.
- Delivery waits for an admitted owner turn or an existing, explicitly enabled `proactiveDelivery.background` Telegram timer. The timer requires a still-bound, admitted adapter and a current profile, owner and bot. No destination is guessed or persisted. An uncertain delivery is not repeated. The typed path remains available.
- Daily maintenance expires pending and approved items at `obsidianBridge.staleBundleMaxAgeDays` (default 7), even without watch or a memory table. Expiry leaves workspace files and memory untouched. The separate 24-hour model and merge deadlines remain unchanged.

## Evidence and limits

The private SQLite queue binds the agent, scope, profile, canonical workspace, writer and exact source hashes. Decisions invalidate old references. Applying records a durable claim before importing a note. The audit records approval and application separately, identifies automatic, operator and owner actions, and omits note text and paths. Failed or interrupted imports require inspection and do not silently retry.

The native source is the configured agent-private workspace. Imports append exact note content as untrusted memory under the existing sync rules. Hermes does not run OpenClaw's multi-vault task extraction, Markdown approval UI, deep-maintenance reports, webchat or Slack morning cards, or Discord components. A group action verifies the selected sources before the first write and again per note. Already completed imports remain committed if a later note fails.

The offline Python suite covered real isolated LanceDB/SQLite, the scheduler and fake messenger adapters. The morning, Controls, owner, Telegram, route, scheduled-review, sync and review-settings files passed together (226 tests and two subtests). No live bot, external model, real vault or deployed scheduler was exercised.
## Rejected note revisions

An owner rejection commits a separate private receipt in the same SQLite transaction as the item decision and ticket retirement. The receipt binds the agent, profile, scope, canonical workspace, relative path and source bytes through digests. It persists when a ticket expires or a staged re-embedding changes the writer generation. Approval tickets remain bound to the original generation. Changing the bytes or relative path creates a new candidate. A directly reviewed operator sync still requires its own complete plan and matching revision.

Morning preparation and the watcher exclude rejected revisions before the 100-note limit. The watcher also leaves the current generation's open, approved, failed and uncertain reviews for the owner. A damaged or truncated queue stops automatic processing. A snapshot can preserve only the decisions it contains. An installation that loses the entire queue has no external history from which to recover them.

The 18 isolated cases in `test_review_rejections_7297.py` include a real staged writer activation, a copied queue, fresh and changed notes, scheduling under correct, wrong, ambiguous and legacy profiles, and 100 preceding rejections. A combined review, vault, re-embedding and scheduler run passed 512 tests.
