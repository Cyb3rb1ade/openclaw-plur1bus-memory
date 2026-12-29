# Hermes 7.29.7 reminder coverage

Compared with OpenClaw `v7.29.2..d3b94250389c`, especially the 7.29.3 delivery fixes, 7.29.5 parser changes, `lib/reminder-relative.js` and `tests/reminder-sentences.test.js`.

## Native behavior

- The admitted private user turn supplies the text, capture identity and clock. Local parsing defaults on except under the safe profile or explicit opt-out. A configured decision route alone cannot enable reminder egress. Clear relative requests stay local. Only the existing explicit `reminders.autoExtract: true` route can screen an ISO request or offer the legacy generic backend a bare request. The assistant reply stays out of the payload.
- German and English requests support one timezone-qualified ISO instant, spoken quantities, fractional and joined durations, abbreviations and day/week requests with a clock. Calendar days use the configured timezone, defaulting to Europe/Berlin. Elapsed hours retain their duration over clock changes. Explicit nonexistent spring times are rejected. The first occurrence wins in autumn.
- Suggestions stay pending. The authorized owner can inspect them with `/plur1bus reminders`, confirm one with `confirm PROPOSAL_ID MEMORY_ID` or decline it with `cancel-proposal PROPOSAL_ID`. Chat confirmation binds a one-time nonce to the route, command, card and visible proposal. A second check under the writer lock precedes the claim. Expired, replayed and changed proposals cannot be reused. Journal retention groups each proposal's revisions.
- The resolved writer receives a conditional update of one card. A persisted schedule and attempt identify each delivery. Interruption and ambiguous receipts remain visible through `deliveryUnknown` and suppress resends. A definitive negative can release only its own attempt. Cancellation preserves `mayStillArrive`. A positive late receipt cannot reopen a cancellation or settle another schedule.

## Evidence and boundaries

The offline tests in `plur1bus-hermes/tests/test_reminder_extraction_7297.py` use isolated Lance tables, simulated gateway responses and fixed clocks. A direct comparison with literal upstream sentence rows reproduced text and due times for 87 of 90 positive cases. The remaining three are implicit plans. None of the 801 literal request-without-time, chat, ambiguous and negative examples produced a local due time.

Hermes keeps its explicit approval workflow and five-year bound. It does not infer plans, schedule from conversational assent, or run the OpenClaw clarification dialogue. Ambiguous, quoted, conditional, retracted and unsupported requests require an explicit replacement request. Existing opt-in generic backend suggestions still require approval. An interrupted confirmation after claiming can leave an unresolved claim for inspection. Delivery relies on the existing Hermes gateway admission path. No live provider or messenger was used.
