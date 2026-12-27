# Telegram speech deployment artifacts

These files began as copies of the installed helper and three `telegram-tts-toggle` skills on 2026-10-25. ElevenLabs uses the shared canonical speech adapter. Existing toggle JSON files and configured voices and model are preserved.

The controller deploys the plugin's `DEPLOY_FILES` first; the installed JSON CLI must live at `/root/.openclaw/extensions/memory-lancedb-namespaced/scripts/plan-speech.mjs`. No runtime path points to this development checkout or `/tmp`.

Preview the complete mapping (no writes):

```sh
python3 scripts/telegramTts/deploy.py --host-patch
```

## Updating the installation

For a helper and skill update on an already patched host, run `python3 scripts/telegramTts/deploy.py`. Add `--host-patch` to include the startup script and host bundles in the preview and installation.

The dry run lists existing targets with unrecognized content separately as `LOCAL CHANGE <target>`. Identical targets are left alone. A missing target can be installed, and an existing target can be updated if its SHA-256 matches the most recent installation recorded for that file in the snapshot manifests. An existing target that differs from the new version and has no matching record counts as a local change. For the startup script and host bundles, the patcher recognizes both supported originals and already patched files. An unsupported shape is reported as a local change, including after a host update.

- `--apply` installs the update. If there are local changes, it lists them and exits before writing any files or creating a snapshot.
- `--apply --overwrite-local` backs up and replaces locally changed tools and skills. Unsupported host patch targets still block the installation.
- `--apply --keep-local` skips locally changed files and installs the rest. Installing the startup hook requires all three bundle shapes because the hook checks them on subsequent starts.

The two local-change options are mutually exclusive. They apply to the current installation. The existing startup hook runs its own patch preflight on later starts.

The script validates host plugin settings using the effective configuration contract, backs up only affected helper/wrapper/skill/patch/startup/bundle files, and takes read-only copies of host config and the three toggle states. It never writes that config or toggle state. It maps the shared helper to `tools/elevenlabs-tts.py`, bridge to `tools/plur1bus-speech-bridge.py`, each skill tree to its own existing workspace, and patcher to `patches/patch-exec-speech-context.mjs` beneath `/root/.openclaw`. The optional host patch preflights three unique supported implementations in `/usr/lib/node_modules/openclaw/dist`: `bash-tools-*.mjs`, `builtin-openclaw-*.mjs`, and `context-engine-maintenance-*.mjs`. Alias/metadata bundles without the relevant implementation are ignored. Missing, unsupported, ambiguous or partially patched shapes refuse before any bundle is changed. Inspection retains the legacy `file` (exec bundle) and adds `files` (all three paths) plus per-target original/projected SHA-256 digests. The installer snapshots each bundle selected for replacement before applying the patch and validates the resulting files with `node --check`.

The native producer must supply its already admitted `preparedUserTurnMessage` from the transcript recorder before prompt construction. The patch forwards that object from prompt phase to assembly, then projects only its authored `content` and existing stable `idempotencyKey` as `currentUserMessage` / `currentUserMessageId` through the native helper into `before_prompt_build`. String content is exact; structured text blocks are concatenated in order without inserting or removing characters. Non-text blocks are omitted, malformed text blocks reject the projection. Missing, skipped, excluded, non-user, empty or unstable-identity messages emit neither typed field. Explicit non-external/subagent admitted provenance also rejects projection; the existing hook context and its provenance remain intact. Model prompt projections, assembled prompts and history never supply a fallback. Raw-model and settled-finalization hook suppression remain in place.

The existing exec projection continues to use trusted hook context/default run ID and trusted hook workspace only. All runtime policy, workspace, internal-turn, incognito and currentness checks still apply; merely supplying the typed fields does not grant eligibility. Configured admitted shadow runs hydrate the saved current mood before assessment even when recall is off, while timed evidence, mood-file writes and guidance remain active-only.

The existing `patches/apply-media-patch.sh` remains the startup/update persistence entrypoint. Its single final `exit $rc` anchor receives an idempotent invocation:

```sh
node /root/.openclaw/patches/patch-exec-speech-context.mjs "$DIST_DIR" --apply || rc=1
```

No new service, timer or server is installed. The controller owns any restart, feature shadow/active flags, version/tag/pin/guard coordination, live delivery and final acceptance. Native TTS/talk/Discord/STT settings remain untouched.

Installation prints a private snapshot path. Preview rollback, then explicitly apply it:

```sh
python3 scripts/telegramTts/deploy.py --rollback /root/.openclaw/.snapshots/telegram-speech-YYYYMMDD-HHMMSS-ffffff
python3 scripts/telegramTts/deploy.py --rollback /root/.openclaw/.snapshots/telegram-speech-YYYYMMDD-HHMMSS-ffffff --apply
```

Rollback targets only manifest-listed artifacts and host files and refuses a file changed since installation. State/config evidence files are never automatically restored. Keep the plugin deployment's separate snapshot for rollback of plugin runtime modules. A failed patch subprocess records each target as its exact preflight original or projected output, so a partial application can be rolled back. Unknown bytes are never adopted as installer-owned: rollback still refuses concurrent or later operator changes before restoring any file. Abrupt termination that prevents the final manifest update requires snapshot inspection. Do not overwrite an operator change to force rollback.

The JSON adapter supports version 1 and explicit `main`, `bernhardine`, `heisenberg` IDs. One/two unique `default`, `de`, `pl` text versions enter via stdin. Returned provider payload keeps `text` and `speech` separate, with a blocked flag for text-only cases and `proposed` section decisions containing only section index and closed intent/delivery/action enums (at most 12 sections per version). The helper accepts `say-prepared --voice <configured-voice> --out <wrapper-output>` with `{version:1,text,speech}` on stdin; voice, model, output paths and credentials never come from Jev. Standard `say` and management commands remain backward compatible.

Disabled emotion still performs mandatory canonical sanitation/capping but skips Jev/tags. Shadow logs accepted/rejected plus bounded per-version section intent/delivery/action proposals as `speech_shadow_decision:` JSON on stderr and sends neutral canonical speech. This summary excludes words, persona, context and credentials. Active sends closed validated tags. Raw bracket directives result in no audio. Missing/forged/expired/private-file failures use conservative final-text-only planning. Provider failures preserve the text response, and bilingual success remains per-language without speaker fallback.

## Speech length and input

The cap is 60,000 Unicode code points per spoken version. Update the three `SPEECH_MAX_CHARS` definitions together in `lib/speechText.js`, `scripts/telegramTts/elevenlabs-tts.py` and `scripts/telegramTts/tts-limits.sh`. The installer copies the shared shell file to `tools/tts-limits.sh`. When the adapter clips canonical text at a word boundary, it appends `…`, sets `truncated: true`, and the bridge logs `speech_truncated:<version>` on stderr. The shell and Python CLI also report clipping on stderr. These messages contain no source text.

`tts-limits.sh` also removes thinking blocks for Edge and Piper. Keep its tag list in step with `removePrivateBlocks()` in `lib/speechText.js`. The three `tts-generate.sh` need this version of the file: with `--keep-local` and a locally changed `tts-limits.sh`, Edge and Piper produce no audio.

Keep longer text out of program arguments, including the command string passed to exec. For main and heisenberg, write the answer to a temporary UTF-8 file and redirect it into `tts-auto.sh <agent-id> --stdin`. Bernhardine requires both a German and a Polish version. Write a UTF-8 JSON array `[{"id":"de","text":"…"},{"id":"pl","text":"…"}]` and redirect it into `tts-bilingual.sh bernhardine --stdin` or `tts-auto.sh bernhardine --stdin`. Write the JSON with literal Unicode so two full emoji-heavy versions fit within the 500,000-byte limit. The helper reads up to 1,444,096 bytes, enough for both prepared fields even with escaped Unicode. Edge uses `--file /dev/stdin`. Piper's sherpa-onnx still takes an argument and clips at 131,071 UTF-8 bytes when needed, including the ellipsis but leaving room for the terminating NUL. The direct ElevenLabs command accepts `elevenlabs-tts.py say --stdin`.

The Regie limit stays at 2,000 code points per version. Longer versions go straight to ElevenLabs as canonical speech. ElevenLabs requests use the model cap minus 100 code points. The caps are 100,000 for v4/v4 Turbo, 40,000 for Flash/Turbo v2.5, 10,000 for Multilingual v2, and 5,000 for v3/v3 Conversational and unknown models. The helper splits at sentence boundaries where possible, keeps tags intact, and assembles the audio with ffmpeg concat. A failed part discards the entire audio for that version. Check the current quota with `elevenlabs-tts.py quota`.

ElevenLabs has a 900-second HTTP timeout per request and a 960-second helper deadline per version. Allow time for the helper and final conversion in the surrounding exec call, including two helper runs for bilingual audio. Bernhardine's Edge retry uses a 900-second default per attempt, configurable with `EDGE_TTS_TIMEOUT_SECONDS`.
