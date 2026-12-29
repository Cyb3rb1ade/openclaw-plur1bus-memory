# PLUR1BUS for Hermes

PLUR1BUS is a persistent, profile-scoped long-term memory engine. It captures
conversation memories and retrieves relevant ones with semantic search, embeddings
and reranking. It includes Semantic Lens, Layer 1.5, a Continuity Engine, emotion
and memory dynamics, Persona Voice, consolidation, optional dreaming and Dream
Echo, an Obsidian bridge, and a Skill Workshop. The Desktop extension has settings,
model and storage controls, a memory browser, and diagnostics.

## Private approvals

The catalog source includes the provider and user interface. For chat commands,
approval delivery and verified scheduled updates, also install PLUR1BUS Controls
from the matching Hermes installer. The switches under **Private approvals**
control delivery. They do not grant access. An unverified caller cannot authorize
a change. The installer leaves your existing chat allowlists alone.

## Changes in 7.29.7

- Under **Settings → Obsidian** configure the workspace, exclusion patterns, morning and evening times, delivery and review lifetime. Check the delivery choice before enabling a schedule. Private Telegram buttons and verified Discord commands require Controls.
- The default merge policy compares exact text and author. A semantic merge needs separate opt-in. Existing profile options remain in place.
- **Models & Storage** in Hermes Desktop shows the conversion plan and progress. An interrupted media rebuild can be resumed or discarded in **Media**. Discarding unfinished work leaves the current files and vectors available.
- Before upgrading, finish any pending v1 restore. An unfinished v1 re-embedding requires a fresh preview. An already active v1 store remains readable.

## Setup

1. Install PLUR1BUS from the Hermes Plugin Catalog.
2. In the intended Hermes profile, enable the plugin and choose PLUR1BUS as the
   persistent memory provider in Hermes' memory settings. In the CLI, use
   `hermes memory setup`.
3. Start or restart the profile's gateway. **PLUR1BUS** then appears in the
   Desktop navigation for that profile.

Each profile opts in separately. Edit feature settings in the selected
profile. Model and storage migrations require confirmation and a writable
retrieval connection. Open the profile as the backend's launch profile when
Hermes exposes its retrieval controls in read-only mode.

The catalog bundle contains reviewable source only. It uses Hermes Package
Management for Python dependencies. Apple Silicon, Linux x64/ARM64, and Windows
x64 use the published Python dependency stack. For Windows ARM64, use the native
installer on the [release page](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/releases);
the catalog cannot carry its native LanceDB/PyArrow wheels. The release page also
has the signed macOS installer and step-by-step guides.

## EmbeddingGemma 2

In **PLUR1BUS → Models & Storage**, select **local-onnx → EmbeddingGemma 2**
to prepare the pinned Apache-2.0 model for the current profile. Choose q8, q4
or fp32 and 128, 256, 512 or 768 dimensions. Model preparation downloads and
verifies the text graph. Changing an existing writer uses a separately
reviewed migration and activation.

## Recall across embedding generations

In a profile's PLUR1BUS `config.json`, list independently staged and activated
namespaces under `namespaces.activeRecallNamespaces`. List the writer under
`namespaces.activeWriteNamespace` and include it in the recall list. For each
other vector identity, set `namespaces.recallEmbeddings.<namespace>` to the
complete embedding configuration used to build its generation. Hermes
compares the fingerprint and dimensions before using the provider. Use
profile-scoped credential references for remote models. This configuration
adds read routes within the profile. Captures still use the active writer.
Shared memory without matching, verified embedding provenance is available
through keyword recall within its existing sharing scope.

## Full-text automatic recall

In the selected profile, open **PLUR1BUS → Settings → Memory features →
Full-text search in automatic recall**. **Off** is the default. **Shadow
mode** records aggregate diagnostics. **On** allows results from the local
LanceDB full-text index to supplement semantic matches for names and
identifiers. Save the mode and restart the gateway to apply it.

While the index is unavailable, automatic recall continues with its configured
semantic search and fallback. Capture, scopes, and the existing sharing rules
apply in every mode.

Daily maintenance in Hermes builds a missing index on the active writer and
checks compatible shared pools physically owned by the profile. Shared pools
without certified matching embeddings continue to use their existing keyword
path. To inspect the writer or build its index immediately, use the CLI in the
Hermes Python environment. Enable Testlauf / Shadow mode or On first.

```sh
plur1bus-hermes-operator --hermes-home /absolute/path/to/.hermes --agent default lexical-index
plur1bus-hermes-operator --hermes-home /absolute/path/to/.hermes --agent default lexical-index --apply
```

Replace `default` with the intended Hermes profile. The first command is
read-only. The second creates a missing index on that profile's existing
writer table. The `recall.lexicalArm` configuration also accepts the upstream
`fusion`, `slots`, `rrfK`, `topK`, `timeoutMs`, `maxTerms`,
`minTermChars`, and `minArmScore` options.

## Engine embedding IPC

To use an existing local Engine embedding owner, select `engine-ipc` in
**Models & Storage**. Enter the owner's absolute state root, model, dimensions,
and `embedding:v1:sha256:…` fingerprint from its probe or serve response.
The profile uses the authenticated endpoint under the selected state root.
On Windows, the legacy pipe mode is available for a legacy OpenClaw owner.
Switching the active writer to IPC uses the reviewed embedding migration.

To serve a prepared, revision-pinned Hermes model to a local Engine client, run
the following with the Python that has the PLUR1BUS Hermes plugin installed.
The command prints the connection settings, including the fingerprint. Keep
the service running while clients use it.

```sh
python -m plur1bus_hermes.embedding_ipc --hermes-home /absolute/path/to/.hermes --profile default
```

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

## Conversation compression

Set the summary model in Hermes Desktop under **Settings → Models → Auxiliary
models → Compression**. Select the intended profile under **Applies to**.
Hermes saves the choice in that profile. PLUR1BUS memory consolidation is a
separate task and has its own model settings.

## Data and credentials

- Memory records and indexes are stored locally in the selected profile by default.
  The plugin writes profile configuration only through intentional settings,
  setup, or reviewed operations. Optional Obsidian mirroring accesses only the
  configured vault and optional skill workflows access their configured roots.
- Local model providers can download weights from their upstream distribution.
  Configured remote embedding, reranking or task model routes can receive the
  text they need to perform those tasks. No remote service is required to install.
- Jev is optional. In Hermes Settings → Memory → PLUR1BUS, save a **Jev API
  key**. In the PLUR1BUS dashboard, choose **Automatic (Jev)** under **Storage
  mode** to allow sending eligible new capture text to `https://api.typesafe.ai`.
  Hermes stores the key for the selected profile. The dashboard shows only
  whether a key is configured.
- This catalog payload does not include the standalone platform installers,
  an updater, model weights, private credentials, or Hermes core patches.

## Shared LiteRT-LM embedding service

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
