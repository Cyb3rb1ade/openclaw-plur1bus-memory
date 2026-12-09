# Hermes port review for PLUR1BUS 7.26.0

## Reviewed source

The last published Hermes base is `7.21.10-hermes.1` (`7df638fec84560b45c837cb3829551842799b606`).
The preliminary OpenClaw range is `v7.21.10..v7.25.4`, ending at
`2207406f7a2a5df5df4045ea73f3bf561dac38ea`. This range contains 146 commits
and 107 non-merge commits. The final `v7.26.0` source revision is pending.
The companion [commit inventory](hermes-7.26.0-upstream-commits.tsv) records
the range in topological order, with merge parents. Merge resolutions were
reviewed separately. The source inventory tests check the installed
OpenClaw sources by Git blob and pin intentional Hermes adaptations.

## Feature coverage

| Upstream change | Native Hermes coverage | Remaining difference |
| --- | --- | --- |
| New SPA and server-rendered control UI, navigation, charts, live updates and help | Desktop profile overview, feature donut, clickable pipeline, Workshop tab, optional 30-second refresh, settings search and English/German annotations. The legacy dashboard gets matching settings search and pipeline links. The checked-in upstream SPA and SSR travel in the JS package. | Hermes exposes native runtime-backed controls and its own profile authority. The OpenClaw-only cards and its complete 205-switch registry remain in the JS UI. |
| Read or expand a memory, Unicode excerpts, ranking before chronology | `memory_expand` pages full text and finds nearest turns in the active conversation. Lower-ranked prompt hits and reranker input use bounded sentence-level excerpts. Both character caps choose by relevance, then order admitted rows within each known conversation. | The expansion tool requires current writable namespace and exact current session. Existing native namespace and write boundaries take precedence over the broader OpenClaw tool surface. |
| Adaptive width, Scope Arm and neighborhood recall | Optional width uses real reranker scores and bounded per-origin chunk caps. Shadow mode logs decisions. Scope Arm searches proven conversations and uses a limited share of existing reranking capacity. Neighbor expansion bundles bounded reads per source conversation. Scheduled maintenance builds missing BTree indexes when either targeted path is enabled. | A fixed complete time window and the remaining automatic-recall deadline bound native neighbors. The native width decision uses the existing ranking response and omits the second rerank request. |
| Native OpenAI base64, contextual embedding headers | For the native OpenAI origin, the operator may select strict base64 float32 decoding. Other providers retain their compatible float request. | Context headers and their re-embed/sharing lifecycle are not implemented in the Hermes writer. |
| Speaker identity, group context, tainted turns, lower weight for unaddressed messages, and transcript backfill | Retains existing exact profile/session/role and source-turn boundaries, capture receipts, redacted host transcript and bot-origin exclusions. | Current Hermes memory-hook input supplies no equivalent trusted human channel envelope, original message identifiers, or OpenClaw taint bit. No speaker guess or OpenClaw transcript backfill is applied to Hermes data. |
| Supersession scan, bidirectional relations, and sidecar backfill | Existing Hermes contradiction disclosure requires both endpoints to have already passed scoped recall. | The OpenClaw supersession sidecar, classification/backfill jobs and relation settings are not wired into the Hermes runtime. |
| Reminders, Jev and local decision runtime | Existing Hermes time-shaped private proposals, per-profile authorization and native Jev capture configuration are retained. | OpenClaw Telegram delivery, button feedback and decision-model download/switch lifecycle are not wired into the Hermes adapter. |
| Skill Workshop draft recovery, review and auto-apply hardening | Native Workshop has per-profile review and write authorization. | OpenClaw's host draft/command integrations and repeated-direct-DM auto-apply are not used in Hermes. |
| Control UI authorization, custom URLs, re-embedding validation | Native writes use the authorized profile's revision and protected route. Only compatible rerankers accept a custom endpoint. Remote compatible rerankers use explicit credentials instead of inheriting the local oMLX key. Native staged re-embedding already validates before commit. | The OpenClaw RPC/device permission names, provider presets and HTTP form transport differ from Hermes. |
| Store, cache, jobs, Neo worker and compaction | Existing Hermes per-route writer coordination, serialized Torch inference, lexical index and versioned capture lifecycle are retained. | JS-specific worker leasing, scheduler hooks, cache formats and worker internals remain in upstream JS. |
| Pinned dependencies, tests and OpenClaw installer | Current upstream dependency pins, OpenClaw platform support, upstream tests and installer fixes are retained. Test-only macOS adjustments retain the same assertions. | Hermes ships its separately tested Python and native installers. |

Explicit profile overrides remain in force. In particular, targeted recall arms follow the recommended profile defaults and can be
disabled independently. The safe profile and explicit disabled values are honored.
Jev and automatic edits retain their independent opt-in controls.
