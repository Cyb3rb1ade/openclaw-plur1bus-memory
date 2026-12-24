# PLUR1BUS Hermes Adapter (Python)

This directory contains the installable Hermes memory-provider package for PLUR1BUS.

Hermes build candidate: **7.19.2-hermes.3**, Python **7.19.2**.
Recent feature/fix coverage and intentional host differences are documented in
[the .61–.69 delta review and follow-up fixes](../docs/audits/hermes-7.12.69-delta-review.md).
The retained historical contract matrices describe earlier implementation stages;
the current distribution receipts separately establish tested platforms and artifacts.

### Cross-platform distribution

Deutsch: [Installationsanleitung für macOS, Windows x64/ARM, Linux und WSL](../distribution/INSTALLATION.de.md).

See [the portable installer guide](../distribution/README.md) for macOS `.pkg`,
Linux/WSL archives and Windows setup builds, profile selection, dependency checks,
explicit activation, file rollback and the separate Desktop-only path.
Native artifacts are candidates until their OS-specific CI and release gates pass.

### Desktop host preparation

Once the desktop plugin is enabled, startup/profile-switch checks are read-only:
they verify workspace/routing APIs and the selected backend's identity before
allowing memory access. The command palette always offers **PLUR1BUS:
Desktop-Kompatibilität prüfen**, even if memory navigation cannot be enabled.
On compatible hosts, the status bar and palette open the workspace without the
sidebar extension. A failed profile handshake blocks access; there is no fallback
to another profile or an ambient unverified backend. Hermes currently does not
expose a sidebar-action capability flag, so the check reports that feature as
**unknown**, not as successfully patched.

For a trusted, clean Hermes Git source checkout, Python >= 3.12, Git, Node/npm
and the normal platform build prerequisites, use the shipped helper:

```bash
python3 scripts/hermes-desktop-host.py --source /absolute/path/hermes-agent
```

This only prints a plan: source commit, patch states (`present`, `applicable`,
`incompatible`), output directory, build commands and a confirmation hash.
Review it before explicitly requesting execution:

The source's declared Node/npm engine ranges are checked before any writes.
If the installed toolchain is excluded, select a compatible one in `PATH` and
generate a new plan. The helper never disables Hermes' engine constraints.

```bash
python3 scripts/hermes-desktop-host.py --source /absolute/path/hermes-agent \
  --apply --confirm HASH_FROM_THE_PLAN
```

The helper snapshots the tracked source to `source-backup.tar`, applies missing
patches to a **separate copy**, runs `npm ci` and the host's non-publishing
`npm run pack --workspace=apps/desktop`, and reports the resulting application
directory. These commands download dependencies and execute the reviewed Hermes
revision's build scripts; only use a source checkout you trust. Default output
is a uniquely named directory under the source's sibling `<name>-plur1bus-builds`;
use the same `--output-root PATH` on both invocations to select another location.
Developer-certificate auto-discovery and inherited signing/notarization credentials
are disabled for this local build; it is not a signed/notarized public installer.

No source commit, existing app, profile, memory store or provider setting is
replaced. The result is **built, not installed or launched**: quit Hermes Desktop
and explicitly choose the newly built app when ready. Keep the original app to
switch back. Auto-updates can remove the host changes; repeat the read-only check
after updating instead of blindly reapplying a patch on every launch. Source
checks do not prove which binary you are running; use the live profile check too.

Dirty/incompatible sources, changed confirmation plans and symlink targets are
refused. A failed build is retained with `plan.json`, `result.json`, the snapshot
and `build.log` (when build execution started); it is never automatically retried.
Existing patches are not applied twice. Unsupported packaged `.app` installations
are not modified; use a compatible host update or a supported source build.

`install-hermes-plugins.sh --desktop` also installs the helper as
`<Hermes-Home>/bin/plur1bus-desktop-host.py` with its patches. Optional
`--desktop-host-source /absolute/source` prints the read-only plan during plugin
installation; it **never** confirms or starts a host build. It does not submit
upstream PRs or publish a new plugin release.

## Local EmbeddingGemma 2

In Hermes Desktop, open **PLUR1BUS → Models & Storage → Open provider
settings**. Select **local-onnx → EmbeddingGemma 2**. Choose a quantization and
128, 256, 512, or 768 dimensions. **Prepare embedding model** downloads and
checks the pinned ONNX files for the selected profile. Then review the model
change. An existing vector table is backed up, staged and verified before you
activate its replacement. A new empty profile can save the model selection
directly after a model probe. Where a Desktop connection offers read-only
settings, open the target as the backend's launch profile.

EmbeddingGemma 2 uses the existing `plur1bus-hermes[local-onnx]` dependencies
and the CPU ONNX provider. q8 is the default variant, with q4 and fp32
available. The Apache-2.0 text export supports 8,192 input tokens. Its revision,
quantization, and dimensions are part of the vector-space configuration.
Preparation downloads model weights from Hugging Face. Capture and recall load
the verified local files and never send memory text to the model repository.

Jina v5 Text Nano is an explicit `local-onnx` option, with optional
`plur1bus-hermes[local-onnx]` dependencies. Preparation requires acknowledgement
of CC-BY-NC-4.0; inference is pinned, local-only, and limited to 512 tokens per
input. Use `plur1bus-hermes-operator embedding-model --help` for preparation.
Existing configurations are not switched automatically. Migrate existing
vectors through the separately approved staged re-embedding workflow.

## Local Engine embedding IPC

An operator can run an existing pinned local profile encoder as an Engine
embedding owner. Use the selected Hermes environment's Python to start it:

```bash
python -m plur1bus_hermes.embedding_ipc --hermes-home "/absolute/hermes/home" --profile default --state-root "/absolute/local/engine-state"
```

The state directory must already exist. Keep the service running and copy the
printed model, dimensions, state directory and fingerprint into the **Engine
IPC** embedding selection of the client profile. A matching upstream PLUR1BUS
Engine owner can provide the same fields. Both processes run as the same OS
user. Windows uses its Engine pipe by default and can select the legacy mode
for a compatible older owner. The control token is read from the local owner
state. The GUI has no token or API key field.

An embedding upgrade uses the same review and source-preserving migration as
the other providers. The selected local service receives the query and memory
text to embed.

Core architecture:

- A Hermes `MemoryProvider` subclass with the lifecycle hooks used by Hermes 0.19+.
- Shared validation helpers that mirror critical OpenClaw-side constraints.
- A deterministic migration entrypoint for dry-run inventory/manifest generation.
- A controls-facing shared runtime container bridge for non-blocking service reuse.

It intentionally runs without a Node.js dependency and is designed to run
inside Hermes' plugin process. Install it with `scripts/install-hermes-plugins.sh`;
the provider and controls are copied below the selected Hermes home.

Capture/recall, graph, Obsidian, dreaming, migration and the scoped Skill Workshop
are native Python implementations. The Workshop supports mining, benefit backfill,
approval, publication, partial-completion retry, rejection and protected withdrawal
through Controls and the Desktop/web surfaces. OpenClaw-specific transports and
host policy APIs are not emulated; the delta review identifies the differences.
No production cutover, live installation or publication is implied by a build.
`plur1bus-hermes-parity --strict` deliberately reports incomplete upstream
coverage even when the retained native-runtime baseline is ready.

### Internal model error diagnosis

Ordinary internal-model failures report only fixed categories and safe codes, not
provider exception text, endpoints or prompts. For an explicit investigation, set
the following in the selected profile's `plugins/plur1bus/config.json` and restart
that profile's runtime:

```json
{"llmRouter": {"errorDiagnostics": true}}
```

This is off by default. Opt-in JSONL records are kept below the resolved PLUR1BUS
data directory at `diagnostics/llm-router/<agent>/<profile-and-scope-hash>/`.
They are owner/profile/scope-bound and limited to two 64 KiB segments. Credential
and URL redaction is applied to message, name and code, but non-secret prompt
fragments may remain: treat these files as private and do not upload them blindly.
Turning the option off stops new writes; it does not erase existing diagnostics.
An unavailable or unsafe diagnostic sink never blocks the model failure fallback.
This describes the native HTTP JSON backend, not an OpenClaw host-completion API.

### Critical Push privacy

Critical-review previews are rendered only for the authenticated owner in a
private direct chat. Health and finance cards show a sanitized, 160-character
preview by default so the owner can make an informed review decision; the
`/plur1bus critical` list itself is metadata-only. Credential cards and cards
marked `contentSuppressed` never show their content. Add types to
`criticalPush.hideTypes` to suppress further previews, for example:

```json
{"criticalPush": {"hideTypes": ["gesundheit", "geld_konto"]}}
```

This extends the immutable credential suppression; it cannot re-enable a
credential preview.

### Retrieval configuration

This candidate retains the `7.4.8-hermes.1` schema-migration fixes. Run
`scripts/install-hermes-plugins.sh` from the selected verified checkout for
the complete Hermes-plugin path. Its
pip step alone is not a complete installation: the full installer copies the
provider, controls, model-provider plugins, and helpers into the selected
Hermes home, installs provider dependencies with that instance's Python, and
configures the PLUR1BUS memory provider when the Hermes CLI is available. It
does not select or replace Hermes' chat provider or model settings.

For a new empty store, the installer makes a platform-aware Jina sidecar
recommendation. Jina is downloaded and enabled only after explicit acceptance
of its CC-BY-NC-4.0 license, and Hermes retrieval is configured only after the
sidecar smoke gate succeeds. Declining, unsupported platforms, a failed
download or smoke test, or an existing LanceDB store leaves local E5/BGE
active.

The installer resolves the Hermes home before writing anything. An explicit
`--hermes-home PATH` wins, followed by an exported `HERMES_HOME`. Otherwise it
discovers valid installations from `~/.hermes`, sibling `~/.hermes-*`
directories, `hermes config path`, macOS LaunchAgents, and Linux user-systemd
units. One installation is selected automatically; multiple installations get
a numbered TTY prompt. In noninteractive use (including no TTY), discovery is
not attempted: CI and multi-instance hosts must pass `--hermes-home` or export
`HERMES_HOME`, or the installer exits before writing. Profiles below one home
are not separate installations.
After selection, the installer uses that instance's
`hermes-agent/venv/bin/python` (or the portable `Scripts/python.exe` layout)
for package installation and passes it to the retrieval installer. An explicit
`HERMES_PYTHON` remains authoritative.

PLUR1BUS reads the active provider in `config.yaml` plus the active profile's
`profiles/<name>/config.yaml`. It uses a route only when that provider declares
the capability and gives that capability its own URL, model, and (for
embeddings) dimensions. Chat `base_url` and chat model are never reused for
retrieval. For example:

```yaml
providers:
  jina-router:
    retrieval:
      embeddings:
        base_url: http://127.0.0.1:18087/v1
        model: jina-embeddings-v5-text-small
        dimensions: 1024
        api_key: sidecar-local
      rerank:
        base_url: http://127.0.0.1:18087/v1
        model: jina-reranker-v3.5
        api_key: sidecar-local
```

If either capability is absent or incomplete, it independently falls back to
local `intfloat/multilingual-e5-base` embeddings (768 dimensions) and local
`BAAI/bge-reranker-v2-m3` reranking. A remote 768-dimensional embedding route
also gets that local model as a failure fallback; other dimensions cannot safely
fall back into a different LanceDB vector space.

Experts may retain a hand-managed plugin route by setting
`retrieval: {mode: plur1bus}` in `plugins/plur1bus/config.json`. Unmarked
legacy routes are ignored for new/empty stores. For a populated LanceDB store,
the configured legacy route is preserved; a central route is adopted only when
embedding model ID and dimensions match the existing vector space.

At completion the installer sets `memory.provider: plur1bus`, disables Hermes'
built-in `MEMORY.md` and `USER.md` injection, and enables `plur1bus-controls`.

If Hermes uses a virtual-environment interpreter, export
`HERMES_PYTHON=/path/to/that/python` before running the installer so its runtime
and PLUR1BUS dependencies are installed into the same environment.

### Package entrypoints

- `plur1bus-hermes` – lightweight CLI wrapper for status/help.
- `plur1bus-hermes-migrate` – migration command scaffold.
- `plur1bus-hermes-jobs` – scope-bound scheduled maintenance runner.
  Set `maintenance.compaction.enabled` to `true` to let the daily run compact the
  agent's LanceDB tables and prune versions older than `keepDays` (default 7, 1 to
  3650). Every writer of the data directory waits while a table is being merged.
- `plur1bus-hermes-repair-tombstones` – fail-closed recovery for a process
  interruption between soft-delete and the committed tombstone append. It is a
  read-only dry run by default; pass `--apply` only after reviewing the report:

  ```bash
  plur1bus-hermes-repair-tombstones \
    --data-dir /path/to/hermes/plur1bus-data \
    --agent AGENT_ID
  plur1bus-hermes-repair-tombstones \
    --data-dir /path/to/hermes/plur1bus-data \
    --agent AGENT_ID \
    --apply
  ```

  Corrupt registries, mismatched archives, active cards, foreign agents/scopes,
  and fingerprint mismatches stop repair with a non-zero exit status. Repeated
  successful application is idempotent.

For full parity features, refer to `docs/superpowers/plans/2026-07-25-plur1bus-hermes-migration.md`.

For an upstream Node owner on Windows, prepare the IPC scope first with the
Python from the Hermes environment:

```powershell
python -m plur1bus_hermes.embedding_ipc --prepare-state-root "C:\local\engine-state"
```

Choose a fresh or already safe directory on a local fixed drive. The absolute
state root must already exist. The command creates or checks the private IPC
directory and exits without starting a listener or issuing a token. Existing
unsafe permissions are refused. Give the Node owner and Hermes client the same
state-root spelling. A Hermes foreground owner prepares its scope at startup.

### Shared LiteRT-LM embedding service

On Apple Silicon or Linux, one local service can embed text, images and audio for
multiple PLUR1BUS profiles, including profiles served by different Hermes
processes. It owns the model and does not own or read any profile's memory index.
It uses an owner-only Unix socket and does not listen on a network port.

In **Media → Media settings**, enable the library and select your formats.
Return to **Media**, refresh the status and choose **Set up LiteRT-LM** if
components are missing. **Download and set up** confirms the download of
the pinned model from Hugging Face and the SDK from PyPI. The model lives
under the main Hermes home in `plur1bus/litert/embeddinggemma-2-740m.litertlm`.
The service uses the matching SDK in the Hermes interpreter when available.
Otherwise setup installs it separately under
`~/.local/share/plur1bus/litert/sdk`. This leaves the Hermes environment intact.

Choose **Start LiteRT-LM** to load the model. An explicit import or search
that needs embeddings can also start a prepared service. If it is starting,
wait for the ready status and repeat the operation. Reading status never downloads or starts anything. Enabling media recall
in the UI allows a private local lookup to start an already prepared service
in the background for the next turn. Earlier profiles keep their previous
behavior. No recall downloads dependencies. The managed
service exits when the Hermes process that started it closes. Close that
process before upgrading. Other profiles can start the service again from
**Media**. Text embeddings keep their current provider.

For an independently managed service, use a separate Python environment
containing the PLUR1BUS Hermes wheel. Download the [official EmbeddingGemma 2
export](https://huggingface.co/litert-community/embeddinggemma-2-740m-litert-lm)
file named `embeddinggemma-2-740m.litertlm`.

```sh
python -m pip install 'litert-lm-api==0.20.1'
python -m plur1bus_hermes.litert_embedding \
  --socket-path "$HOME/.hermes/plur1bus/litert/embed.sock" \
  --model-file /absolute/path/to/embeddinggemma-2-740m.litertlm
```

The service verifies the model checksum and prints the target configuration once
it is ready. Keep the service running while profiles use it. In PLUR1BUS
**Providers & Dimensions**, select **LiteRT-LM · EmbeddingGemma 2** for each
profile that should use the service. In an existing store the provider switch
uses the staged migration flow, even if the dimension stays the same. Use the
same socket for all the profiles. The service supports 128, 256, 512 and 768
dimensions without loading a second model. Other providers continue to be
available to profiles that select them.

## Media and decision settings

In **Settings → Media library**, enable the library and choose Images, Audio
or both. Pick **On** next to **Media import** or **Include media in recall**.
Review missing limits together and confirm once per mode. Existing limits,
including inherited values, are preserved. Test mode validates a selected file
without storing it. Real imports use the files you choose under **Media**.
Restart the profile gateway after saving settings.

The displayed thresholds are starting values. To measure them locally, search
for a known image or sound in **Media**, select a relevant result and review
the proposed thresholds. Confirmation saves the selected format's minimum
similarity and the relative threshold shared by both formats. Both percentages
round down. Selecting the best result sets the relative threshold to 100%,
which restricts matches to ties for the highest score. Review with more queries
and adjust as needed. Calibration never enables automatic recall.

Automatic media references are limited to private local primary sessions.
Only IDs and file types are injected. Media files are excluded from snapshots
by default. Use `--include-media` at both snapshot steps to include them.
Restoring a snapshot without media preserves the current media store.

For local decisions, start a compatible loopback server. In **Decision model**
set its local address and optional model ID, then select System One or Chat.
Choose Local for both the local decision permission and the decision provider.
Preconfigured multi-host or credential-bearing routes remain operator managed.
Selecting Automatic can send excerpts to TypeSafe if the profile has opted in.
Use the transfer block to revoke that route. Switching on the relevance check
alone does not supply a provider.

In **Knowledge**, the per-agent output limit defaults to 32,000 tokens.
Model integration is opt-in. To check approved cards for missing material
without changing the workspace, run the installed module in the Hermes environment.

    python -m plur1bus_hermes.knowledge_align --hermes-home "$HOME/.hermes" --agent default

Applying repairs requires a matching snapshot, stopped runtimes and explicit
confirmation. It reopens proposals for review.

## Knowledge model fallbacks

In **Settings → Knowledge**, the KNOWLEDGE.md token limit includes the effective
fallback order for the current agent. The limit is editable. Configure the
read-only list through `schicht15.knowledgeFallbackModels` or
`schicht15.agents.<agentId>.knowledgeFallbackModels`. The agent list replaces
the global order. An empty list disables fallback. The default is empty.

Use model IDs already registered in this profile's `llmRouter.modelRoutes`.
Each route owns its endpoint and credentials. Registering a new transport
requires a restart. The ordered list and budget are read together at the
start of each confirmed edit.

A refusal during compaction gives the primary model one clarification.
On another refusal, or a refusal during integration, each configured fallback
gets the original task once with the same token limit. Aliases that resolve
to the same endpoint, model and credentials share one attempt. A different
endpoint can serve the same model independently. Missing models generate
a warning. Timeouts, authorization failures, truncation and collapsed outputs
end the attempt. Each additional provider receives the entire managed body
and any new cards in the task, which can incur charges. Refusal logs contain
model and stop codes and omit prompt and completion text.

Hermes checks the file before integrating a card. At 85% of the output capacity,
or when the approved card does not fit, the model compacts the existing body
first. The new size is checked once. The integrated result is verified and
saved without a second compaction. Hermes commits both steps together only
after verifying the approved card and the existing sources.
