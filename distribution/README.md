# PLUR1BUS for Hermes — portable distribution

**Deutsch: [Installation Schritt für Schritt für alle Plattformen](INSTALLATION.de.md).**
**New in 7.12.47-hermes.0:** Graphical macOS setup and guided
all-profiles/activation defaults. Older assets may still stage the terminal
`.command` launcher.
This document describes the `7.29.7-hermes.0` Hermes installer. Portable archives and
Python wheels are release artifacts; native installer files are platform-
qualified and must be treated according to the signature/notarization status
shown in the release asset list and `SHA256SUMS`.

The macOS assistant follows the system or per-app language setting, with English
and German translations and English as the fallback. The PKG welcome and
completion pages are also localized. Technical backend logs remain unchanged.
The application appears as **PLUR1BUS Setup** in English and
**PLUR1BUS einrichten** in German; its existing installation path is preserved.

The macOS assistant shows the current profile and time spent in each step. For
PM-managed homes the installer checks for a live gateway and unfinished PM
publication before staging changes. On macOS it also probes Hermes' filesystem
flush with a bounded wait before staging. The journal names the profile whose
admission was in progress if the install is interrupted.
For the verified Hermes 0.23.0 PM source on macOS, the installer uses the
volume-only flush during its own PM processes and records that choice in the
installation journal.

This bundle installs the PLUR1BUS provider, Controls, dashboard and Desktop plugin
into an **existing Hermes installation**. It does not install Hermes itself.
No npm installation is needed for the Python Hermes provider. The OpenClaw npm
package remains a separate distribution; do not install it into Hermes.

## Choose the right artifact

### Companion skill in the Hermes Skills Hub

The [PLUR1BUS Hermes tap](https://github.com/Cyb3rb1ade/plur1bus-hermes-skills)
provides installation and diagnostic guidance, not the plugin runtime:

```sh
hermes skills install Cyb3rb1ade/plur1bus-hermes-skills/skills/plur1bus-hermes
hermes skills tap add Cyb3rb1ade/plur1bus-hermes-skills
```

The second command makes the community source searchable in the Hub. Review the
scan and confirmation prompts. Installing a skill does not activate persistent
memory or install the native package; select the appropriate package below.

After installation, `plur1bus-hermes-snapshot` provides offline export/verify/
restore; see [snapshot instructions](docs/hermes-snapshot-restore.md) before use.
It preserves explicitly selected configs/artifacts and retains replaced roots.
Automatic lossless merging is separately opt-in. Obsidian note review is available
in the dashboard and with `plur1bus-hermes-operator --hermes-home HOME --agent PROFILE
obsidian plan`. No model switch or data rewrite is implied by installing a bundle.
The hourly Obsidian watch still requires review by default. Set
`obsidianBridge.autoApplyLowRisk: true` only to allow bounded, untrusted
note imports into the private profile store. Prompt files, derived memory
notes and routine logs are excluded by default. Configure
`obsidianBridge.noteImportExclude` with workspace-relative globs; set
`obsidianBridge.noteImportExcludeReplaceDefaults: true` to replace the
defaults. Generated mirrors, canonical knowledge and hidden paths remain
excluded regardless of that setting.
See the included [feature checkpoint](docs/audits/hermes-completion-followup-2026-09-06.md)
for implemented native variants and remaining parity/acceptance boundaries.

| Environment | Artifact and launcher |
| --- | --- |
| macOS, Apple Silicon | Portable `.tar.gz` / `.zip`, `install.sh`; new `.pkg` installs `/Applications/PLUR1BUS einrichten.app` (macOS 13+) |
| Linux / WSL2, x86-64 or ARM64 | Portable `.tar.gz`, run `install.sh` **inside Linux/WSL** |
| Native Windows x86-64 | Portable `.zip` + `install.ps1`, or the Windows-built console setup `.exe` |
| Native Windows ARM64 | ARM-qualified `.zip` / console setup `.exe`; ABI-matched storage wheels for classic CPython 3.13 or Hermes-PM Python 3.14 |
| Windows Desktop, backend in WSL/remote | Desktop-only installation in Windows; separate backend installation inside WSL/remote |

Portable means Python source, not architecture-independent native dependencies.
The Hermes venv must have Python >=3.11 and compatible LanceDB, NumPy, PyTorch,
sentence-transformers and optional ONNX wheels for its OS/architecture. For
current Hermes PM installations, use the PM-selected Python 3.14 environment;
an older `hermes-agent/venv` may no longer be the active runtime. PLUR1BUS ships
plugin dependency declarations so PM can reconsider requirements when it
creates a new environment generation. Python 3.14 supports NumPy 2.4.3–2.5.x and native
ONNX/tokenizers dependencies; Jina Nano and BGE ONNX inference use the regular
PyPI CPython 3.10+ stable-ABI tokenizers wheel, not a custom fork. Native
Windows ARM64 builds are included in CI, but a build alone does not certify the
complete installed application or provision a native Hermes environment.
Termux and other unlisted platforms are not certified. Failed dependency
resolution stops before plugin activation.

The `.pkg` is an assistant container, not a privileged postinstall that guesses
your user/profile. Its welcome and conclusion explain the second step: open
**PLUR1BUS einrichten** from Applications. The graphical setup discovers existing
profiles, offers all/default/individual selection, and shows activation status.
All listed profiles and activation are preselected; the final review shows exact
names and asks permission to stop and reopen the affected runtimes. Save unsent work first: active replies and jobs may be interrupted after Hermes’ normal shutdown interval. Saved CLI sessions can be resumed; commands and jobs are not replayed. Deselecting
activation explicitly means files-only, not an enabled PLUR1BUS provider.
The GUI uses the same checksum-bound plan/apply transaction as the CLI, not a
second installation implementation. Python comes from the existing Hermes venv;
missing Hermes/Python is reported before installation. Newly created profiles
require running setup again. The portable macOS archive retains the console path.
The Windows `.exe` bundles its installer Python, but still uses the explicitly
selected Hermes venv for the provider. Run the assistant as your normal user.
Native artifacts are platform-qualified (for example,
`plur1bus-<version>-windows-arm64-setup-unsigned.exe` and
`plur1bus-<version>-macos-arm64.pkg`); their accompanying native
`.zip` and `.tar.gz` use the same qualifier. Portable builds without a native
installer flag deliberately retain the unqualified bundle name.
Package installation does not change ExecutionPolicy, disable antivirus, install
models, change dimensions, migrate memory or overwrite its app. The guided setup can reopen the original Desktop and services after installation.
Model/memory changes are separate, explicitly approved operations described below.
Unsigned artifacts are named/documented as such; signing/notarization
is a separate release gate, not implied by an artifact's existence.

## Integrity and installation

Download from the trusted GitHub release and verify `SHA256SUMS` (macOS:
`shasum -a 256 -c SHA256SUMS`; Linux: `sha256sum -c SHA256SUMS`; Windows:
`Get-FileHash -Algorithm SHA256 <artifact>` and compare the published hash).
The internal manifest validates every payload file. A checksum manifest is not
a publisher signature; do not trust an archive from an unknown source.

Running the launcher without arguments opens a guided terminal assistant. It
asks for an existing Hermes root home and profile, displays a read-only plan,
then requires typing `INSTALL` to authorize managed shutdown and reopening, or `MANUAL` when runtimes were already stopped externally. Enter cancels before shutdown.
The new guided defaults are all existing profiles plus activation; no write
happens just by accepting those defaults. Noninteractive CLI defaults remain
read-only, default-profile-only, and without activation. Both paths now warn
when PLUR1BUS is selected but its required plugins are missing/disabled. An
activated install verifies provider, `memory.memory_enabled`, and both plugin
allow/deny lists afterward. Dashboard backend and the unified Desktop
contribution are included in a normal backend installation. Existing Desktop preferences are preserved. If the navigation entry is absent, enable Desktop in Hermes → Capabilities → Plugins → PLUR1BUS.

Hermes treats its materialized Desktop frontend as app-wide. A named-profile
upgrade may therefore also refresh an **existing** shared root Desktop entry and
existing default unified UI, without installing/activating the default backend.
These frontend-only paths are explicitly listed under `sharedDesktop` in the
installation plan and participate in its backup/rollback transaction. An existing
host materialization marker is retired recoverably so the host does not recreate
the whole directory on restart and remove its other files. Profile configuration,
provider/model selection and memory data remain restricted to the selected profiles.
Native Windows normally uses `%LOCALAPPDATA%\hermes`; Linux/macOS/WSL use
`~/.hermes`. `HERMES_HOME` is suggested but never silently applied.
Hermes environments created by `uv` may omit `pip`. The preview uses Python's
standard-library package metadata and does not install anything. Confirmed apply
can bootstrap `pip` from that interpreter's bundled `ensurepip`, with a separate
transaction log. If neither is available, preflight asks you to provision the
selected venv using its environment manager. Configuration pipes explicitly use
UTF-8 on both ends, including Unicode profile descriptions on Windows.

For automation, run a plan first (substitute real absolute paths):

```sh
python3 installer.py --home /absolute/hermes-home \
  --python /absolute/hermes-venv/bin/python --profile default
```

Review its effects and confirmation hash, then authorize managed shutdown and reopening by repeating the **same arguments** with:

```sh
--apply --confirm HASH_FROM_PLAN --stop-runtimes
```

If runtimes were stopped externally, `--runtimes-stopped` remains available instead. A verified installation with a restart failure remains installed; use the offered checked retry when available. For a partial installation, inspect the recovery receipt before restarting.

On Windows, close interactive Hermes CLI sessions yourself before managed setup.
Hermes exposes no verified per-client cooperative Windows CLI shutdown endpoint;
setup refuses during discovery if one is still running, before stopping any
Desktop or gateway. Native Desktop and gateway coordination remains available.
NSSM services must have no configured event hooks (an absent or empty `AppEvents`
key); custom or unreadable hooks require external stop/restart.

For a Hermes PM installation with a separate `HERMES_RUNTIME_DIR`, run setup
with that same explicit runtime directory. After a dependency generation changes,
setup verifies its Python target against the configured store's recorded Python
entry and canonical executable. It retains the selected virtual-environment path
for invocation; an unrelated program in that store is not a trusted interpreter.

### Additional native Windows ARM desktop launcher

This is an optional, separate launcher for an already prepared native ARM64
Hermes tree; it never replaces the normal Hermes shortcut. It requires an
existing standard-GIL CPython 3.13 ARM64 virtual environment and an existing
ARM64 Desktop executable. This launcher remains the classic-venv path; it does
not certify or perform Hermes PM admission of the CPython 3.14 storage pair. It
does not download Python, create a venv, modify
the registry, or change PATH/global environment. Review the plan binding all
four absolute paths, then repeat the same command with its confirmation:

```powershell
installer.exe --native-arm-launcher --home "$env:LOCALAPPDATA\hermes" `
  --native-root "$env:LOCALAPPDATA\hermes\hermes-agent" `
  --native-python "$env:LOCALAPPDATA\hermes\hermes-agent\venv-arm64\Scripts\python.exe" `
  --native-desktop-exe "$env:LOCALAPPDATA\hermes\hermes-agent\apps\desktop\release\win-arm64-unpacked\Hermes.exe"
```

Repeat those exact four path arguments with `--apply --confirm HASH_FROM_PLAN`.
Unlike package installation, this launcher-only operation neither writes a
profile nor touches a running Hermes process, so it has no `--runtimes-stopped`
requirement.

Confirmed apply writes only `%LOCALAPPDATA%\hermes\bin\plur1bus-native-arm-desktop.cmd`
and its receipt/backup under that same Hermes home. The launcher supplies
`HERMES_HOME`, `HERMES_DESKTOP_HERMES_ROOT`, and `HERMES_DESKTOP_PYTHON` only
to that process. Symlinks and Windows reparse points in the bound or managed
paths are refused; a foreign pre-existing launcher is not overwritten.

Use `--activate` explicitly to select `memory.provider: plur1bus` and enable its
two backend plugins. Without it, existing provider selection is preserved.
Use repeated `--profile NAME`, or `--profile all` for existing profiles only.
Plugin files are profile-scoped, but pip updates the **shared Hermes venv**:
stop all processes using that venv. No new profiles are created. An older
installation receipt prevents accidental downgrades.

Default installation resolves dependencies, including the `local-onnx` extra.
For the byte-pinned local BGE reranker, see [preparation and activation](docs/hermes-bge-onnx.md).
For a fresh Linux x86-64 or Windows x86-64 Hermes venv with no installed Torch, the
read-only plan explicitly shows a confirmed CPU-only Torch install from
PyTorch's official https://download.pytorch.org/whl/cpu index. It uses no pip
cache and constrains the later resolver to the installed CPU version, so a
CUDA/NVIDIA package cannot be selected silently. Any existing Torch version,
including a GPU build, is retained and constrained rather than replaced. This
does not apply on Windows ARM or Intel macOS, where local ONNX/remote providers
remain the supported fresh-install path.
If a release includes a reviewed native Intel LanceDB wheel, the plan lists it
under `nativeWheels`; only a macOS x86_64 target interpreter with dependency
installation enabled selects it. Apple Silicon, Windows, Linux and desktop-only
installs never install that wheel. It is covered by the bundle checksum manifest.
The native database wheel alone does not certify Intel compatibility of the
rest of the ML stack. Do not downgrade PyTorch to bypass a failed preflight.
The classic Windows ARM pair (LanceDB 0.34.0 and PyArrow 25.0.1 for standard-GIL
CPython 3.13) is recorded in `distribution.json` under
`nativeDependencies["win32/ARM64"]` and appears in the installer plan as
`nativeWheels`. The separate CPython 3.14 Hermes PM pair is recorded under
`pmNativeDependencies["win32/ARM64/cp314"]`, shipped as plugin-local source
wheels for PM, and appears in the plan as `pmNativeWheels`—it is **not** listed
in `nativeWheels`. Incompatible interpreters are refused during the read-only
plan. Windows x64 and desktop-only installs never select ARM wheels.
The builder requires an explicitly approved SHA-256 for each wheel, exact pinned
wheel metadata, and ARM64 PE headers for every bundled native binary.
The Windows ARM CPython 3.14 native-storage validation completed in CI run
`37129076589`; that is storage evidence, not provider-inference or PM-admission
evidence. The declared dependency set uses the regular PyPI stable-ABI
tokenizers wheel for the Jina Nano/BGE ONNX paths; no custom tokenizer fork is
needed. Treat PM installation as accepted only for an exact release whose
release-linked acceptance receipts show successful official PM admission into
the selected CPython 3.14 environment and the installed-runtime smoke. Check
`hermes-pm-acceptance.json` together with `source-pinned-provenance.json` and
`native-executable-plan.json` in that release's acceptance artifact; the
package/source revisions and planned PM wheel pair must match that release.
Storage-only evidence, or a missing/non-passing receipt, is not a PM pass. See
the [release acceptance record](ACCEPTANCE.md). Do not bypass a refusal with
`--python`.
The installer does not silently replace Hermes's x64 Python with ARM. Python
3.14 supports NumPy 2.4.3–2.5.x; older supported Python versions retain the prior platform
pins (NumPy 2.3.0 on classic Windows ARM and 2.2.0 on other targets). Windows
ARM and Intel macOS do not implicitly install the PyTorch-based transformer
extra; configure local ONNX or a supported remote provider there. Existing
transformer packages/configurations are not removed or rewritten.
`local-transformers` remains an explicit extra for operators who provision a
compatible native stack; no old torch version is selected as a workaround.
`--no-deps` is for an already provisioned, compatible venv; wheels are still
installed and checked. New pip conflicts abort before plugin-file changes.
Pre-existing conflict lines are recorded, not presented as a healthy environment.
The venv must match the installer's OS. Never point Windows pip at a WSL backend
or use a global interpreter. On Windows use `venv\Scripts\python.exe`.

For a separate WSL/remote backend, select `--desktop-only` in Windows. This only
copies the frontend into selected Desktop profile directories; it does not
call pip, change backend config, or activate a provider. Install and activate
the backend separately inside its own environment. The startup handshake still
requires the selected backend to report the correct agent/profile identity.
Close the local Desktop first and choose **MANUAL** in guided setup, or use
`--runtimes-stopped` in automation, then reopen the Desktop yourself. This mode
requires no local Hermes Python and does not control the WSL/remote backend.
`--desktop-only --stop-runtimes` refuses before creating a shutdown transaction
and gives this same external-close instruction.

## Model changes and memory migration

After installing the package, the same assistant offers **model/memory change**.
Choose one existing profile and supply an explicit JSON target (`embedding` or
`reranker`). No model is chosen on your behalf and no old vectors are reused in
a different model space, even when the dimensions happen to be equal.

For automation, save the chosen model's supported config as JSON, for example
`{"provider":"local-transformers","model":"YOUR_MODEL_ID","dimensions":768}`.
Choose the actual model/dimensions intentionally; this is not a recommendation.
For remote providers use `baseUrl` and an `apiKeyEnv` name, never an inline key.
Applicable model license acknowledgement must be present in the target config.

```sh
python3 installer.py --home /absolute/hermes-home --python /absolute/venv/bin/python \
  --profile PROFILE --retrieval-kind embedding --retrieval-target /absolute/target.json
```

This prints the source partition, record count, target model and confirmation hash
without downloading a model. Stop affected runtimes, then repeat with
`--retrieval-action stage --apply --confirm HASH --runtimes-stopped`.
If model files are not prepared yet, first use `--retrieval-action prepare`
with the same approval flags. This prepares the supported pinned Jina Nano ONNX
artifacts (with license acknowledgement), or probes/downloads the chosen local
Transformer model. Remote targets receive synthetic probe text only at this
step. Preparation does not change the active model or memory store.
Staging first snapshots the database, then re-embeds into a separate, resumable
generation and validates all non-vector record fields. Source vectors, IDs, ACLs,
timestamps and original memories remain intact. **Remote re-embedding transmits
memory text to the chosen provider and may incur API costs.**

Repeat with `--retrieval-action validate` for a read-only staging check. Finally
use `--retrieval-action activate --apply --confirm HASH --runtimes-stopped` to
switch the generation pointer. Activation revalidates the source and requires a
matching, readable backup. Source/config changes invalidate approval; obtain a
new plan. Restart Hermes afterward. Staging alone never switches models.
Interrupted staging can be retried while its pinned source remains unchanged.

For rerankers, use `--retrieval-kind reranker`: after review go directly to
`activate`. The target must pass a finite-score smoke test (or explicitly be
`disabled`); no re-embedding is needed. An empty new embedding store also uses
`activate`, with a real model/dimension probe and backed-up config write.
Named profiles receive their own override, not a write into the root profile.
Bulk `all` and custom namespace cutovers are refused; review each private writer.
Profiles intentionally aliased to the same agent/data root share its generation;
a model switch applies to that store, not a separate copy per alias.

Package rollback does not undo a generation change. Source databases,
`state/<agent>/retrieval-backups/`, config backups and generation journals are
retained. An interrupted pointer activation uses the existing
`plur1bus-hermes-operator ... reembed --recover` workflow with its saved staged
plan and exact approved plan ID. Never discard generations or return to an old
source after new captures without a fresh migration/reconciliation plan.

Legacy OpenClaw-to-Hermes import remains available through the bundled
`plur1bus-hermes-migrate` CLI, with explicit source, target, snapshot and agent
mapping. Model changes do not implicitly import or merge another agent's store.

## Package updates, backups and recovery

All file replacements have a checksum-verified backup and journal under
`<Hermes-Home>/plur1bus-install-backups/<transaction>`. Unknown files (including
provider/model config) and memory data are preserved. Obsolete files from an
earlier installer receipt are moved into the backup, not recursively deleted.
After success, restart affected Hermes instances and check provider, capture,
recall and the dashboard in each selected profile.

Read-only rollback plan:

```sh
python3 installer.py --home /absolute/hermes-home --rollback TRANSACTION_NAME
```

After reviewing it, repeat with `--apply --confirm HASH --runtimes-stopped`.
New user edits block automatic rollback. Newly installed files are moved into
the backup's `removed` directory. **File rollback does not roll back pip.**
For PM-managed upgrades, rollback re-admits the original plugin selection against
the restored package files when admission happened or may have begun, including
upgrades that preserved configuration bytes. A compatible rebuilt dependency graph
does not prove the original generation's identity; restart recovery retains its
separate file/environment verification.
The transaction includes pip-before, pip-check-before/after and pip.log for
environment recovery. Do not restart after a failed pip phase until dependencies
are healthy; consult the journal or restore your pre-install venv snapshot.
A stale `.plur1bus-install-lock` is never stolen: inspect the transaction and
ensure no installer is running before manually removing that empty lock directory.

## Desktop host compatibility and maintenance

The PLUR1BUS Desktop startup check is read-only. It verifies routing/profile
identity and reports missing capabilities; it cannot retrofit a sidebar API
into an incompatible Hermes binary. `helpers/plur1bus-desktop-host.py` and the
adjacent patch directory can prepare a **separate** host build from a trusted
clean Hermes source checkout (Python >=3.12 and its Node/npm toolchain required).
Hermes 0.23 forwards secondary-profile plugin API requests itself. The
PLUR1BUS Settings tab uses the Hermes plugin SDK. If the selected connection
offers read-only access, open the target as the backend's launch profile to
change settings, model providers or storage dimensions.
Save the Jev API key for the active profile under
**Hermes Settings → Memory → PLUR1BUS**. Then select **Automatic (Jev)** under
**PLUR1BUS → Settings → Storage → Storage mode**. After the gateway restarts,
this mode can send capture text to api.typesafe.ai for a storage decision.
The old host patch is for earlier releases.
For older supported source revisions, explicitly pass `--modern-profile-api`
to review the isolated local-profile API patch instead:

```sh
python helpers/plur1bus-desktop-host.py --source /absolute/hermes-agent-checkout \
  --output-root /absolute/output-root --modern-profile-api
```

Review the plan and patch state first. Building requires repeating the same
arguments with `--apply --confirm HASH_FROM_PLAN`; it builds an isolated copy,
does not patch, replace, or start the installed/signed app, and does not perform
automatic patching at startup. The patch addresses older local profile API
routing; no remote-profile acceptance is implied. Read the provider README for
the full procedure and current acceptance
boundaries. No binary host patch runs at every startup.

Hourly/daily maintenance is available through `plur1bus-hermes-jobs` on each
platform. `plur1bus-hermes-jobs-install` now previews native **per-user** schedules:
launchd on macOS, systemd user timers on Linux/WSL, Task Scheduler on Windows.
It never installs an elevated service. The package installer does not implicitly
register jobs. Use the same Hermes venv and an **effective PLUR1BUS JSON config**
(not the outer Hermes YAML). Example, preview first:

```sh
plur1bus-hermes-jobs-install --data-dir /absolute/data --config /absolute/plur1bus.json --agent main --agent bernhardine
```

After reviewing, repeat with `--apply` to write definitions, and additionally
`--load` to register them. `--backend launchd|systemd|windows` supports cross-OS
definition previews; loading requires the matching OS. Linux/WSL needs a running
user systemd manager; absent managers fail before definitions are written.
Windows tasks run only while their registering user is logged in, without
credentials/elevation. macOS jobs require a GUI login session. No catch-up run
is requested for missed schedules. Native Windows/WSL scheduler execution still
needs acceptance on those hosts; generated XML alone is not that evidence.

Job identities bind the data root, config path, agent and mode. Existing changed
definition files and existing Windows registrations are not overwritten.
Loading an already loaded launchd job also fails visibly. Review/remove old
registrations before changing definitions. **When upgrading from the old macOS
helper**, unload its `com.plur1bus.hermes.<agent>.<mode>` jobs before registering
the new root/config-bound labels to avoid duplicate timers. Stop old maintenance
processes before upgrading: a nonempty legacy PID lock is deliberately reported
as `legacy-maintenance-lock-needs-review`, not stolen. Only after verifying all
old jobs are stopped may that exact old lock be removed. New OS lock files remain
empty and must not be unlinked; process exit automatically releases ownership.

MLX/oMLX remains an optional Apple-specific backend, not a dependency for other
platforms. Local model files are downloaded on use, not shipped in the archive.
Windows uses OS-owned byte-range locks and native file flush/write-through
publication, not a fake no-op lock. Filesystem power-loss guarantees differ from
POSIX; use a private local filesystem, not shared/network memory directories.

## Build and release gates (maintainers)

Build from a reviewed checkout with new source files tracked, Python >=3.11,
setuptools and wheel:

```sh
python distribution/build.py --output /new/empty/artifact-directory
# On macOS, additionally: --mac-pkg
# On Windows with PyInstaller installed, additionally: --windows-exe
```

The new macOS package builder requires an Apple Silicon host and Swift command
line tools. It compiles the graphical setup, embeds the verified portable bundle,
and builds a two-stage product PKG without privileged postinstall scripts.
Without signing arguments the local setup app receives only an ad-hoc QA seal.
For a Developer ID build pass both `--mac-app-sign-identity` and
`--mac-installer-sign-identity` with the appropriate keychain identities. The
builder signs the app with hardened runtime and timestamps before packaging;
it then signs the product PKG. Apple notarization, stapling, Gatekeeper checks,
and regenerated outer checksums remain mandatory before a signed release.

`distribution.json` records source commit, dirty state, versions and file hashes.
A dirty build must not be advertised as a commit-reproducible release.
The Windows executable must be built on Windows. The CI workflow builds native
artifacts and tests installer transactions, actual wheel installation, storage,
shared/exclusive process leases and recovery in temporary homes. CI artifacts
are **not** automatically published. Release requires green platform runs,
signed/notarized installers if advertised as signed, matching outer checksums,
and an explicit publication decision. Never overwrite an existing release asset.

## Shared LiteRT-LM embedding service

On Apple Silicon or Linux, one local service can embed text, images and audio for
multiple PLUR1BUS profiles, including profiles served by different Hermes
processes. It owns the model and does not own or read any profile's memory index.
It uses an owner-only Unix socket and does not listen on a network port. Install
the SDK in the service's Python environment, where the PLUR1BUS Hermes wheel is
available. Download the [official EmbeddingGemma 2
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

In **Settings → Media library**, enable the library and select images or audio.
Review and save the suggested input size, stored file size, quota and the limits
for the selected formats. In shadow mode you can validate files without storing
or embedding them. Choose On to import media from the Media tab. The local
service runs separately and is shared across profiles. Media search always
uses 768 dimensions, even when text vectors have a smaller width. The text
provider stays unchanged until you explicitly select and migrate it.

Use a private primary local session for automatic media references. Save the
result count, timeout and measured similarity thresholds before turning this
on. Tune thresholds with representative searches. Uploaded filenames and
binary data are excluded from the injected references. Media files are
excluded from snapshots by default. Use --include-media on both snapshot
steps to include them. Restoring a snapshot without media preserves the
current media store.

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
gets the original task once with the same token limit. Missing models generate
a warning. Timeouts, authorization failures, truncation and collapsed outputs
end the attempt. Each additional provider receives the entire managed body
and any new cards in the task, which can incur charges. Refusal logs contain
model and stop codes and omit prompt and completion text.

Hermes checks the file before integrating a card. At 85% of the output capacity,
or when the approved card does not fit, the model compacts the existing body
first. The new size is checked once. The integrated result is verified and
saved without a second compaction. Hermes commits both steps together only
after verifying the approved card and the existing sources.

## Upgrading to 7.29.7

Keep your current profile selection. The matching installer provides Controls for chat commands and owner approvals. Finish any incomplete v1 restore before updating. A v1 conversion that has not been activated needs a fresh preview. Existing active stores remain readable. The installer does not start a conversion.

1. Choose the intended profile in Hermes and open **PLUR1BUS → Settings**. Check the workspace and **Morning delivery** before enabling scheduled reviews. **Alive** can prepare reviews silently for an existing configured workspace. Enabling a job explicitly normally allows announcements. Choose **Silent** to prepare reviews without sending a message. Automatic note imports require separate permission.
2. In the verified private owner chat use `/plur1bus obsidian morning-review`, `/plur1bus review backlog` or `/plur1bus evening`. The daily job expires outstanding reviews after seven days by default, even with watching off. With no scheduled jobs installed, use the manual commands.
3. In Desktop use **Models & Storage → Open provider settings** to check the target, profile and storage size. Follow the prompt to stop competing clients. Back up, convert and verify before activating a different text embedding. For interrupted media conversions use **Media → Resume rebuild**. Discarding an unfinished rebuild only removes the temporary vectors for that run.

See the [feature and compatibility review](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/blob/codex/hermes-distribution-7297/docs/audits/hermes-7.29.7-coverage.md) for host-specific limits.

## Upgrading to 7.29.2

Existing profiles and memory records retain their settings and bindings. Unexpired
Hermes review cards remain valid until their original deadline. A failed tap is
never retried automatically. Reopen the proposal in its original private chat
and review the preview before confirming. Reminder proposals still require the
destination memory ID. Older failed captures without an unambiguous chat binding
remain in the retry queue for inspection.

## Private approvals in Hermes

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
