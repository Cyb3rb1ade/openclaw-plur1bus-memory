# PLUR1BUS Controls for Hermes

Controls registers the /plur1bus command, host lifecycle hooks and a Telegram
callback handler limited to PLUR1BUS approvals. The host and the current profile
must authorize the caller. The gateway can keep processing messages while a
background writer finishes. The CLI waits for storage cleanup before exiting.

## Private approvals in Hermes 7.29.0

Open **PLUR1BUS → Settings → Private approvals** in the selected profile.
Telegram merge proposals and model review buttons are independent. Both
default to on. Turning either off stops that delivery route. It never
authorizes automatic deletion.

Install and enable PLUR1BUS Controls as well as the provider. In the
owner's private Telegram chat, use the buttons or open a proposal with
`/plur1bus review-op <id>`. For daily consolidation, use
`/plur1bus curation merges list` and then
`/plur1bus curation merges preview <id>`. Read through the final page
before confirming. Never post the personal confirmation code in a group.
The normal gateway authorization and PLUR1BUS access rules both apply.

Verified private Slack and Discord contacts can answer a question with
`Yes <reference>` or `No <reference>` when their account is explicitly
mapped under `recall.contextWeighting.owners.<agentId>`, for example
`["discord:123456789"]`. A username or a group ID cannot establish ownership.
In Slack, use the reference shown in the private message.

A proposal expires after 24 hours without making a change. A pending
critical memory has a separate lifecycle. It stays out of recall until
reviewed or until maintenance turns it into an ordinary note after 24 hours.
Restoring a backup invalidates old approvals. Request a fresh preview after a restore.
