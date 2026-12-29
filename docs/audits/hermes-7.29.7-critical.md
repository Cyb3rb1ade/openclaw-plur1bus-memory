# Hermes 7.29.7 critical review and delivery

Compared Hermes `4c479ba820` against OpenClaw `v7.29.2..d3b9425038`. The critical selection, reply and delivery changes are in `8222a565b3`.

## Findings and native changes

- Expired cards, reminders, invalid identities and duplicate UUIDs could appear in review or consume space in a repair pass. Hermes checks the current scoped card, keeps historical claim dates distinct from hard expiry, and rechecks content, lifecycle and ownership at the write. Disputed cards stay available for manual review. Delayed classification starts a fresh response window. A direct capture starts waiting on insert.
- Repair now checks the source session, account and ACL of whole messages and chunks. A missing push after a committed classification can be recovered without appending a second classification. Missing required columns, ambiguous metadata and unreadable journals stop automatic changes. Covered chunks remain reviewable without a duplicate push.
- Previously a question or a negated sentence could trigger a decision. German and English replies must express one complete decision. “Both” requires exactly two distinct cards in the original delivery. Controls check the host's own-message proof, outgoing message ID, private owner route, profile, account, bot and thread. Generated commands include the original UUID encoded as a URL-safe token. The token identifies a card and grants no access. Manually typed suffixes still resolve against the current authorized snapshot.
- Successful notification records previously copied card contents. New records retain routing and decision metadata only. A scoped writer lock reserves the send before host I/O. A definite rejection releases the attempt. An interrupted or ambiguous send stays reserved and remains visible for human review. Daily accounting uses the reservation day and releases closed or expired proposals that never reached a send attempt.

## Scope and verification

Hermes uses deterministic rules, a local writer lock for corrections and host-issued text delivery receipts. OpenClaw's model transport, deterministic successor-ID pairs, cron installer and Telegram inline button registry have no direct counterpart on this path. No production memory, provider calls, remote delivery or deployment were exercised. Offline tests use temporary LanceDB tables and fake host adapters.

The combined Python 3.12 run passed 560 tests and 142 subtests. Reproduce it in an isolated test environment from the repository root using Bash or Zsh.

```sh
export PYTHONPATH=plur1bus-hermes/src:plur1bus-controls/src:mtplx-embed/src
python -B -m pytest -q -p no:cacheprovider plur1bus-hermes/tests/test_{critical_eligibility_7297,critical_delivery_7297,evidence_7290,controls,jobs,migration_7290,scope_consumers,scheduled_card_jobs_7295,scheduled_partitions_7290,scheduled_encoding_7295,release_7169,review_routes_7290,runtime_provider}.py plur1bus-hermes/tests/test_{critical_budget,critical_chunk_coverage,critical_cross_connection,critical_dreaming,critical_host_wiring,critical_reply_intent,critical_review,critical_window_7272,critical_workflow,background_delivery,proactive_delivery,reminder_extraction_7297,morning_review_7297}.py
```
