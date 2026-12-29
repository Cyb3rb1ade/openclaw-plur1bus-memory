# Hermes 7.29.7 Skill Workshop

Compared native baseline `4c479ba820` with `v7.29.2..d3b9425038`, especially the changelog entries at lines 66, 548, 564 and 578, the miner and proposal writer, the skill commands, and the ledger and evidence partition tests.

## Scope and behavior

- The active agent can review its private proposals and its own proposals from the explicitly configured workspace. The ledgers, cursors and mining history remain separate. The combined queue allows 50 pending proposals. Each run shares a cap of three backend calls and three new proposals. One benefit backfill limit covers both scopes.
- Evidence from the same message, turn or chunk group counts once, including transitive overlaps. New revisions bind provenance and independent origins. Older revisions retain identity and content checks. Mining, approval, publication and benefit backfill recheck visibility, scope, metadata, source role and sensitivity. Late model output cannot overwrite a newer decision. Explicit automatic publication still requires enabled private mode, three independent eligible user sources and sufficient confidence.
- Approval and publication are separate. The ledger retains the acting role and exact native destination. Interrupted evidence promotion can retry. Only a confirmed physical absence settles a missing source. A changed owner or an unavailable table keeps the retry open. Withdrawal archives an unchanged generated file and reserves the name and original evidence against repeated mining.
- Private Controls commands recognize mixed case and bind confirmation to the current owner, route and profile. Denials, confirmations and failures follow the chat language. Once per week, a normal private owner review may include the pending count when the Workshop is explicitly enabled. This adds no delivery, speculative prefetch or model call.
- The dashboard supplies the server-selected profile and agent, scope type, independent count and publication eligibility. Browser requests cannot choose a route. Review data omits raw scope keys, evidence proofs and absolute paths. Chat and dashboard receipts omit the local withdrawal archive path.

## Native limits

Only private proposals can create a profile-wide Hermes `SKILL.md`. Host sync checks the exact generated file when opted in. Hermes has no OpenClaw draft or foreign-draft restoration service. Automatic in-place edits of unrelated host skills stay unsupported. A dry run may invoke the configured backend, but writes no Workshop state, locks, proposals or host skills. No production profile, network model, remote delivery or deployment was used.

## Verification

The native Python 3.12 selection passed 604 tests and 15 subtests using temporary stores, including LanceDB 0.34.0, and local model doubles. The dashboard selection passed 23 tests with a fresh temporary home, offline host settings and the installed Hermes source on the module path. Initial failures reproduced stale backfill, private path disclosure, and ownership, eligibility and retry gaps. Run from the repository root in Bash or Zsh with `HERMES_SOURCE` pointing to the Hermes source checkout.

```sh
export PYTHONPATH=plur1bus-hermes/src:plur1bus-controls/src:mtplx-embed/src
python -B -m pytest -q -p no:cacheprovider plur1bus-hermes/tests/test_{skill_workshop_7297,skill_workshop,skill_workshop_delta,controls,jobs,owner_review_729,morning_review_7297,review_routes_7290,neo_knowledge_7297,neo_threads_7297,critical_delivery_7297,security_followup_731,evidence_7290,scheduled_partitions_7290}.py
temp_home=$(mktemp -d)
mkdir -m 700 "$temp_home/.hermes"
HOME="$temp_home" HERMES_HOME="$temp_home/.hermes" HERMES_DISABLE_LAZY_INSTALLS=1 \
HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 PYTHONPATH="$PYTHONPATH:$HERMES_SOURCE" \
python -B -m pytest -q -p no:cacheprovider hermes-dashboard/tests/test_{workshop_7297,plur1bus_dashboard,desktop_actions}.py
```
