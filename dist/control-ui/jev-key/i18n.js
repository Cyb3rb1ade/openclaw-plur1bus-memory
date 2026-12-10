/**
 * dist/control-ui/jev-key/i18n.js
 *
 * Bilingual EN/DE copy and formatters for the native PLUR1BUS Control UI.
 * Zero external dependencies; strictly plain browser ESM.
 */

import {
  CAPTURE_CHUNKING_DE,
  CREDENTIALS_DE,
  DEPENDENCIES_DE,
  EMBEDDING_FAMILIES_DE,
  FEATURE_CARDS_DE,
  FEATURE_REASONS_DE,
  GATEWAY_SIGNALS_DE,
  LLM_FAILURE_HINTS_DE,
  LLM_TASKS_DE,
  OBSIDIAN_COMMANDS_DE,
  OPS_RUNTIME_DE,
  PAUSED_HOOKS_DE,
  REEMBEDDING_STEPS_DE,
  RERANKER_CHOICES_DE,
  RPC_RESULTS_DE,
  SETTINGS_DE,
  TEMPERAMENTS_DE,
  UNITS_DE,
  VALUE_LABELS_DE,
} from "./catalog-de.js";

const MESSAGES = Object.freeze({
  en: Object.freeze({
    appTitle: "PLUR1BUS",
    appSubtitle: "Isolated long-term cognitive memory & operator control plane",
    loading: "Loading PLUR1BUS control plane…",
    loadFailedTitle: "Could not load PLUR1BUS status",
    loadFailedHint: "Check that the OpenClaw Gateway is connected and the memory-lancedb-namespaced plugin is active.",
    retry: "Retry",
    refresh: "Refresh",
    refreshing: "Refreshing…",
    searchPlaceholder: "Jump to view, feature, setting, agent, or skill…",
    cmdKHint: "Quick jump",
    disconnectedBanner: "Gateway disconnected — controls are paused until the connection returns.",
    readOnlyBanner: "Read-only mode: this tab has read access only. Set controlUi.writeActions to \"reranker\" or \"all\" in OpenClaw Config to edit settings here.",
    rerankerOnlyBanner: "Reranker-only write mode: you can switch the reranker here. Set controlUi.writeActions to \"all\" in OpenClaw Config to unlock all switches.",
    noWriteScopeBanner: "Your connected operator session lacks operator.write scope — controls are read-only.",
    adminRequired: "Administrator permissions (operator.admin) are required for this change.",
    guardedNeedsAdmin: "Guarded switch: it weakens or widens a protection, so changing it needs administrator permissions (operator.admin).",
    rerankerRemoteAdminOnly: "A custom reranker endpoint can only be set with administrator permissions (operator.admin). It must use https.",
    openConfig: "OpenClaw Config",
    openSecrets: "OpenClaw Secrets",
    pendingSingle: "1 saved change waiting for plugin reload",
    pendingPlural: "{n} saved changes waiting for plugin reload",
    pendingFresh: "Saved {age}; OpenClaw reloads the plugin in about a minute. Running values remain active until reload lands.",
    pendingStale: "Saved {age}; reload normally lands within a minute — restart the gateway if the change did not take effect.",
    pendingUnreadable: "openclaw.json could not be read, so pending reload status is unknown.",
    pendingShowDiff: "Show changed keys ({n})",
    pendingHideDiff: "Hide changed keys",
    pendingBadge: "pending",
    liveUpdating: "Live updates every 3 s",
    lastUpdated: "Updated {age}",
    // Nav views
    navOverview: "Overview & Health",
    navFeatures: "Features & Switches",
    navModels: "Models & Agents",
    navSkills: "Skills & Curation",
    navEmbeddings: "Embeddings & Migration",
    navReminders: "Reminders & Decision",
    navWorkspaces: "Workspaces & Security",
    // Status labels
    statusReady: "ready",
    statusEnabled: "running",
    statusDegraded: "blocked",
    statusDisabled: "off",
    statusUnavailable: "unavailable",
    statusFailed: "failed",
    statusRunning: "running",
    statusDownloading: "downloading",
    statusValidating: "validating",
    statusCurrent: "current",
    statusComplete: "complete",
    statusNext: "next",
    statusPending: "pending",
    statusPendingReview: "pending review",
    statusPartial: "partially applied",
    statusActive: "active",
    statusConfigured: "configured",
    statusMissing: "missing",
    statusOptional: "optional",
    statusNotRequired: "not required",
    statusHostRoute: "host route",
    statusInvalid: "invalid",
    statusInterrupted: "interrupted",
    statusBlocked: "blocked",
    statusNotConfigured: "not configured",
    // Overview KPIs & sections
    kpiHealth: "Memory Health",
    kpiCards: "Total Cards",
    kpiStorage: "LanceDB Storage",
    kpiFeatures: "Features Active",
    kpiPending: "Pending Reloads",
    kpiErrors: "24h Signals",
    kpiLowerBound: "lower bound (scan capped)",
    kpiCompleteScan: "complete scan",
    kpiAllClear: "all clear",
    kpiObserved: "Snapshot observed {age}",
    kpiAgentsTracked: "{n} partitions",
    kpiFeaturesDetail: "{blocked} blocked · {off} off",
    kpiSynced: "In sync with config",
    kpiAwaitingReload: "Reload pending",
    sectionEmbeddingSpace: "Active Embedding Space",
    sectionReranking: "Active Reranker",
    sectionHealthWatch: "Health & Gateway Watch (24 h)",
    sectionLlmFailures: "Background LLM Failures",
    sectionGatewaySignals: "Gateway Log Signals",
    sectionCapacity: "Capacity & Runtime Limits",
    sectionGcHeadroom: "Store Headroom vs. GC Cap",
    sectionPressure: "Gateway Process Pressure",
    sectionRuntimeLimits: "Runtime Limits & Quick Switches",
    sectionPartitions: "Agent & Shared Partitions",
    sectionNamespaces: "Vector Namespaces",
    partitionsSearch: "Filter partitions…",
    partitionsHideZero: "Hide 0-card",
    partitionsSortCards: "Sort by cards",
    partitionsSortName: "Sort by name",
    partitionsCompact: "Compact",
    partitionsCompacting: "Compacting…",
    partitionsCompacted: "Compacted",
    partitionsCompactionFailed: "Failed",
    partitionsTabAgents: "Agents ({n})",
    partitionsTabPrimary: "Primary ({n})",
    partitionsTabWorkspaces: "Workspaces ({n})",
    partitionsTabUsers: "Users ({n})",
    partitionsEmpty: "No matching partitions.",
    partitionsZeroHint: "Shared partitions exist with 0 cards until memories are shared via /share <id>.",
    llmFailuresEmpty: "No failed background LLM calls recorded in the last 24 hours.",
    gatewaySignalsEmpty: "No gateway signals available.",
    gatewayLogUnreadable: "Gateway log could not be read (set healthWatch.gatewayLogDir if logs live elsewhere).",
    gcLastRun: "Last GC run {age}: {archived} archived, {skipped} skipped across {agents} agents ({runs} total runs).",
    gcNoRun: "No GC report found yet; written after the first run.",
    gcNoCap: "No count cap configured (gc.maxMemoryCount).",
    gcPolicyMeta: "Min strength: {strength} · Max DB size: {sizeMb}",
    pressureGateOn: "Active — low-priority background work sheds above warning",
    pressureGateOff: "Disabled — background work is never shed",
    // Features view
    featuresSearch: "Filter features & switches…",
    catAll: "All",
    catCore: "Core & Capture",
    catRecall: "Recall & Search",
    catEmotion: "Emotion & Jev",
    catConsolidation: "Dreaming & Consolidation",
    catObsidian: "Obsidian & Reviews",
    catRuntime: "Runtime & Maintenance",
    filterAll: "All",
    filterRunning: "Running",
    filterBlocked: "Blocked",
    filterOff: "Off",
    filterPending: "Pending",
    featuresCount: "{shown} of {total} cards · {running} running, {blocked} blocked, {off} off",
    featuresEmpty: "No feature cards match the current search or filter.",
    blockedBy: "Blocked by",
    dependsOn: "Requires",
    advancedSettings: "Advanced settings ({n})",
    save: "Save",
    saving: "Saving…",
    switchBtn: "Switch",
    storageModeTitle: "Capture Storage Mode",
    storageModeHint: "How long captured turns are split and stored. Applies to newly captured turns only.",
    jevKeyTitle: "Jev API Key",
    jevKeyConfigured: "Key configured",
    jevKeyMissing: "No key stored",
    jevKeySourceConfig: "Source: openclaw.json",
    jevKeySourceEnv: "Source: environment",
    jevKeyPlaceholder: "Enter new Jev API key…",
    jevKeySave: "Save / Replace",
    jevKeyRemove: "Remove stored key",
    jevKeyHint: "Applies to all agents. Stored keys are never displayed; removal restores the environment variable fallback.",
    jevNoKeyWarning: "No Jev key found — Automatic currently behaves like Both.",
    rerankerTitle: "Reranker Provider",
    rerankerNeedsKey: "Needs API key in OpenClaw Secrets or env",
    rerankerCustomEndpoint: "Custom endpoint / remote options",
    rerankerBaseUrl: "Base URL",
    rerankerProtocol: "Protocol",
    rerankerModel: "Model ID",
    supersessionTitle: "Supersession Recall & Backfill",
    supersessionSearch: "Filter agents…",
    supersessionEmpty: "No supersession metrics recorded since gateway start.",
    // Models view
    modelsAgentAll: "All agents",
    modelsGlobalDefault: "Global Background Default",
    modelsGlobalDefaultDesc: "Used for background PLUR1BUS tasks when neither the agent nor the specific task sets an override.",
    modelsChatTitle: "Chat Model",
    modelsChatDesc: "Model each workspace chat agent responds with. Saving applies to new sessions and releases pinned active sessions.",
    modelsCompactionTitle: "Conversation Compaction Model",
    modelsCompactionDesc: "Model used for OpenClaw chat context summarization (/compact), separate from nightly memory compaction.",
    modelsSubagentsTitle: "Subagent Models",
    modelsSubagentsDesc: "Chat models for subagents grouped under each workspace.",
    modelsTemperamentTitle: "Agent Temperament",
    modelsTemperamentDesc: "Controls emotional reactivity and decay per agent (same as /plur1bus temperament).",
    modelsTemperamentLegend: "Preset reference",
    modelsTasksTitle: "LLM Background Tasks (21 Tasks)",
    modelsTasksDesc: "Task override > Agent default > Global background default > Config route. Models marked † will be granted plugin permission on save.",
    modelsSearchPlaceholder: "Search {n} models by name, provider, or alias…",
    modelsNoMatch: "No matching models.",
    modelsProfileDefault: "Profile default",
    modelsNoOwnModel: "No own model",
    modelsNoOwnChoice: "No own choice",
    modelsInherit: "Inherit",
    modelsNoAgentDefault: "No agent default — tasks keep routes",
    modelsNoHostDefault: "No host-wide default",
    modelsRunningNow: "Running now: {val}",
    modelsWithoutChoice: "Without choice: {val}",
    modelsInherits: "Inherits {val}",
    modelsEmptyChat: "No channel-bound or heartbeat chat agents found.",
    modelsTasksFilter: "Filter tasks…",
    modelsOnlyOverrides: "Overrides only",
    // Skills view
    skillsTitle: "Mined Skills & Workshop Curation",
    skillsDesc: "Weekly Skill Miner extracts recurring procedures from corroborated memories into OpenClaw Skill Workshop drafts.",
    skillsTabPending: "Pending ({n})",
    skillsTabActive: "Active ({n})",
    skillsTabDeclined: "Declined ({n})",
    skillsTabAll: "All ({n})",
    skillsSearch: "Search skills by title, category, or agent…",
    skillsEmpty: "No mined skills in this view.",
    skillsDeclinedNote: "{n} declined proposals are tracked in the ledger to prevent re-mining.",
    skillsApprove: "Approve",
    skillsAdminRequired: "Approving, declining or withdrawing a skill needs administrator permissions (operator.admin). To fix: on the gateway host run `openclaw devices list`, approve this device's pending request with `openclaw devices approve <requestId>` (or `--latest`), then reload this page.",
    skillsFinishApproval: "Finish approval",
    skillsDecline: "Decline",
    skillsWithdraw: "Withdraw",
    skillsInstructions: "Agent instructions",
    skillsBenefit: "Benefit",
    skillsUnboundNote: "Mined before Skill Workshop integration — can only be declined.",
    skillsUnavailable: "OpenClaw Skill Workshop capability is unavailable on this host.",
    skillsConfirmWithdrawTitle: "Withdraw active skill?",
    skillsConfirmWithdrawBody: "This removes \"{name}\" from the Workshop directory for agent {agent} and blocks it from future mining.",
    skillsConfirmDeclineTitle: "Decline skill proposal?",
    skillsConfirmDeclineBody: "This rejects \"{name}\" for agent {agent} and blocks the skill name from future mining.",
    // Embeddings view
    embSpaceTitle: "Active Embedding Space & Dimension Profiles",
    embModelPrepTitle: "Local Model Preparation (18 Pinned Profiles)",
    embModelPrepDesc: "Download and SHA-256 verify a local embedding profile without changing the active vector space.",
    embSelectDim: "Dimensions",
    embPrepare: "Prepare target",
    embLicenseRequired: "I acknowledge the non-commercial CC-BY-NC-4.0 license for this model.",
    embRecommended: "Recommended",
    embCurrentTarget: "Prepared target",
    embReembedTitle: "Copy-on-Write Re-Embedding Pipeline",
    embReembedDesc: "Plan -> Copy / Resume -> Validate -> Controlled Switch -> Rollback. No silent dimension changes.",
    embPlanBtn: "Start dry run (Plan)",
    embApplyBtn: "Start copy & validate",
    embResumeBtn: "Resume / Validate",
    embSwitchBtn: "Switch active generation",
    embRollbackBtn: "Plan rollback",
    embExpiredConfirm: "Gateway confirmation token expired (e.g., after plugin reload). Start a fresh dry run to obtain a new confirmation.",
    embFailureCode: "Failure diagnostic: {code}",
    embConfirmSwitchTitle: "Switch active embedding generation?",
    embConfirmSwitchBody: "Recall and new writes will switch to migration {id} ({dims} dims). The previous generation stays available for rollback.",
    embConfirmRollbackTitle: "Plan rollback to previous generation?",
    embConfirmRollbackBody: "This creates a reverse migration plan from completed migration {id}.",
    embNoMigration: "No active re-embedding migration.",
    embNeedPrepared: "Prepare and verify a target profile above before starting a dry run.",
    embAdminRequired: "Re-embedding migrations require administrator permissions (operator.admin). Model preparation and other settings remain available with write access. To fix: on the gateway host run `openclaw devices list`, approve this device's pending request with `openclaw devices approve <requestId>` (or `--latest`), then reload this page.",
    reeCardTitle: "Embedding",
    reeCardDesc: "Change the embedding model and re-embed your memories into a separate copy. Nothing changes in the active memory until you switch, and the old copy stays as the way back.",
    reeActiveTitle: "Active embedding",
    reeFingerprint: "Fingerprint",
    reeTargetTitle: "Target",
    reeKindLocal: "Local model",
    reeKindOpenai: "OpenAI",
    reeKindEndpoint: "Own endpoint",
    reeProfile: "Profile",
    reeModel: "Model",
    reeDimensions: "Dimensions",
    reeApiKeyEnv: "Key variable (name only)",
    reeApiKeyEnvHint: "The key itself is read from this environment variable on the gateway and never entered here.",
    reeBaseUrl: "Endpoint URL",
    reeProbe: "Measure speed (embeds 16 rows, can cost a few tokens)",
    reeEstimateBtn: "Estimate",
    reePlanBtn: "Plan copy",
    reeEstimateFirst: "Estimate first; the plan is offered once the estimate matches this target.",
    reeEstimateTitle: "Estimate",
    reeRows: "Memories",
    reeTokens: "Tokens (about)",
    reePrice: "Price (about)",
    reePriceUnknown: "unknown for this model",
    reePriceLocal: "none (local)",
    reeDisk: "Disk space needed / free",
    reeDuration: "Duration (about)",
    reeDurationUnknown: "not measured",
    reeCurrentTarget: "This is already the active embedding.",
    reeProgressTitle: "Copy progress",
    reePhase: "Phase",
    reePass: "Pass",
    reeSpeed: "Speed",
    reeEta: "Remaining",
    reeChanges: "Changes caught up",
    reePaused: "paused",
    reePhaseCopy: "copying",
    reePhaseDelta: "catching up changes",
    reePhaseFreeze: "short write stop",
    reePhaseValidate: "validating",
    reePhaseReady: "ready",
    reePhaseFailed: "failed",
    reeRunBtn: "Start copy",
    reeResumeBtn: "Continue copy",
    reePauseBtn: "Pause",
    reeCancelBtn: "Cancel",
    reeDiscardBtn: "Discard target copy",
    reeSwitchBackBtn: "Switch back",
    reeCatchUpBtn: "Catch up",
    reeConfirmRunTitle: "Start the copy?",
    reeConfirmRunBody: "Every memory is embedded again with {target}. This can take a while and, for a hosted provider, costs money ({price}). The active memory stays untouched until you switch.",
    reeConfirmCancelTitle: "Cancel this migration?",
    reeConfirmCancelBody: "Migration {id} ends. The active memory is untouched; the target copy stays until you discard it.",
    reeConfirmDiscardTitle: "Discard the target copy?",
    reeConfirmDiscardBody: "The copied vectors of migration {id} are deleted. The active memory is not touched.",
    reeConfirmSwitchBackTitle: "Switch back to the previous embedding?",
    reeConfirmSwitchBackBody: "Memories written since the switch exist only in the newer copy and will be lost from recall. Migration {id} is rolled back.",
    reeAckLostWrites: "I understand that memories written since the switch are lost.",
    reeHistoryTitle: "Earlier migrations",
    reeNoRow: "—",
    reeNeoTitle: "Neo vectors",
    reeNeoDesc: "Neo keeps its own vectors per workspace. Re-embed them for the new model or skip them explicitly; the switch needs one of the two.",
    reeNeoState: "State",
    reeNeoStatePending: "not started",
    reeNeoStateRunning: "running",
    reeNeoStatePaused: "paused",
    reeNeoStateComplete: "done",
    reeNeoStateSkipped: "skipped",
    reeNeoStateFailed: "failed",
    reeNeoAdopted: "in use in the new space",
    reeNeoWorkspace: "{name}: {done} of {total} vectors (behavior {behavior}, turns {turn}, outdated {stale}, no text {missing})",
    reeNeoRunBtn: "Re-embed Neo vectors",
    reeNeoResumeBtn: "Continue Neo re-embedding",
    reeNeoPauseBtn: "Pause Neo",
    reeNeoSkipBtn: "Skip Neo vectors",
    reeConfirmNeoRunTitle: "Re-embed the Neo vectors?",
    reeConfirmNeoRunBody: "Up to one embedding per Neo candidate is computed with the target model. This can take a while and, for a hosted provider, costs money. The active Neo vectors stay untouched until you switch.",
    reeConfirmNeoSkipTitle: "Skip the Neo vectors?",
    reeConfirmNeoSkipBody: "Neo then searches by words only in the new space. The old vectors stay on disk and apply again after a switch back. Migration {id}.",
    reeCatchUpHint: "Writes since the validation can be copied afterwards; the migration is validated again.",
    reeConfirmCatchUpTitle: "Catch up changes?",
    reeConfirmCatchUpBody: "The copy is reopened for migration {id}, changes since the validation are embedded and the check runs again.",
    reeCleanupTitle: "Clean up old copies",
    reeCleanupDesc: "Removes generation folders nobody needs any more. The active one, unfinished migrations and anything younger than the grace period stay.",
    reeGraceDays: "Grace period (days)",
    reeCleanupDryBtn: "Dry run",
    reeCleanupApplyBtn: "Delete",
    reeConfirmCleanupTitle: "Delete old copies?",
    reeConfirmCleanupBody: "Generation folders older than {days} days that no migration uses are deleted. Run the dry run first and check the list.",
    reeCleanupDryTitle: "Dry run result",
    reeCleanupDoneTitle: "Cleanup result",
    reeCleanupCandidates: "Would be removed",
    reeCleanupRemoved: "Removed",
    reeCleanupFailed: "Failed",
    reeCleanupKept: "Kept",
    reeCleanupNone: "nothing",
    // Reminders view
    remTitle: "Reminder Decision Engine",
    remSubtitle: "Choose how incoming messages are checked for reminders (TypeSafe Jev, local GGUF model, or time parser).",
    remModeLabel: "Detection mode",
    remModelLabel: "Local model",
    remThreadsLabel: "CPU threads",
    remApply: "Apply selection",
    remActiveRoute: "Selected: {mode} · Effective route: {route}",
    remAutoExtractOff: "Automatic reminder extraction is disabled",
    remNoTypesafeKey: "No TypeSafe key available",
    remUnsupported: "Local model management is not supported on this platform. You can configure reminders.jev.baseUrl.",
    remDownload: "Download",
    remResumeDownload: "Resume",
    remRestart: "Restart server",
    remRemove: "Remove",
    remLicenseCheck: "I accept the LFM Open License v1.0 (commercial use under $10M annual revenue).",
    remConfirmRemoveTitle: "Remove local decision model?",
    remConfirmRemoveBody: "Deletes downloaded weights for {model} and resets reminder detection mode to Automatic.",
    remSettingsTitle: "Reminder Delivery, Ask & Learning Switches",
    remModeAuto: "Automatic",
    remModeTypesafe: "Jev (TypeSafe)",
    remModeJev: "Custom server",
    remModeLocal: "Local model",
    remModeParser: "Time parser",
    // Workspaces, Obsidian & Credentials view
    wsMatrixTitle: "Workspace Policy Matrix",
    wsMatrixDesc: "PLUR1BUS is enabled by default for all workspaces. Only durable overrides are listed.",
    wsSearch: "Filter workspaces…",
    wsEmpty: "No workspace overrides — default remains enabled everywhere.",
    wsPausedEffects: "Paused hooks when a workspace is disabled",
    obsTitle: "Obsidian Vault Bridge",
    obsCopy: "Copy",
    obsCopied: "Copied!",
    obsPathNote: "Filesystem paths are deliberately hidden from this view. Use the CLI commands below on your host.",
    credTitle: "Credential Readiness",
    credDesc: "Presence and source only — secret values and references are never exposed.",
    credLegend: "Status & source legend",
    // Modal / generic
    cancel: "Cancel",
    confirm: "Confirm",
    close: "Close",
    yes: "Yes",
    no: "No",
    on: "On",
    off: "Off",
    notSet: "Not set",
    none: "None",
    cmdKTitle: "Quick Jump & Search",
    cmdKPlaceholder: "Type a view, feature, setting, agent, or skill…",
    cmdKNoResults: "No matching items.",
    cmdKViews: "Views",
    cmdKFeatures: "Features",
    cmdKSettings: "Switches & Settings",
    cmdKAgents: "Agents",
    cmdKSkills: "Mined Skills",
    // Live Auto-Reload Bar
    liveCadenceLabel: "Auto-reload interval",
    liveAuto: "Auto (3s/20s)",
    live3s: "3s",
    live10s: "10s",
    live30s: "30s",
    livePaused: "Paused",
    liveStatusLive: "Live",
    liveStatusFetching: "Syncing…",
    liveStatusPaused: "Paused",
    liveUpdatedJustNow: "Updated just now",
    liveUpdatedSec: "Updated {s}s ago",
    liveUpdatedMin: "Updated {m}m ago",
    // Charts & Pipeline
    chartPipelineTitle: "Live Memory Pipeline Architecture",
    chartPipelineDesc: "Interactive signal path from conversation capture to prompt injection and background branches.",
    pipeCapture: "Capture",
    pipeCaptureDetail: "Stores completed conversation turns into memory",
    pipeEmbedding: "Embedding",
    pipeLanceDb: "LanceDB",
    pipeCardsShort: "cards",
    pipePartitionsShort: "partitions",
    pipeRecall: "Recall + FTS",
    pipeRecallDetail: "Vector + optional lexical candidate search",
    pipeLexicalOn: "lexical on",
    pipeLexicalShadow: "lexical shadow",
    pipeVectorOnly: "vector only",
    pipeSupersession: "Supersession",
    pipeSupersessionDetail: "Resolves outdated vs. newer facts during recall",
    pipeReranker: "Reranker",
    pipePrompt: "Prompt",
    pipePromptDetail: "Injects ranked memories into the active chat model",
    pipeAgentsShort: "agents",
    pipeEmotion: "Emotion / Jev",
    pipeEmotionDetail: "Mood, temperament, and Jev affective scoring branch",
    pipeJevReady: "Jev key ready",
    pipeSkillMiner: "Skill Miner",
    pipeSkillsPending: "{n} pending review",
    pipeSkillsActive: "{n} active skills",
    pipeObsidian: "Obsidian",
    pipeObsidianDetail: "Mirrors selected memories and reviews to Obsidian vault",
    pipeDetectedShort: "detected",
    pipeHoverHint: "Hover or focus any node for live metrics; click to open its controls.",
    pipeClickHint: "Click to open",
    chartDonutTitle: "Feature Status Breakdown",
    chartDonutActive: "active",
    chartDonutHint: "Click any slice or legend chip to filter Features & Switches.",
    chartDonutClick: "Click to filter",
    chartPartitionsTitle: "Top Agent Partitions",
    chartPartitionsMetric: "Partition chart metric",
    chartMetricCards: "Cards",
    chartMetricStorage: "Storage (MB)",
    chartPartitionsHint: "Click any bar to filter the Agent Partitions table below.",
    chartPartitionsClick: "Click to filter table",
    chartStorageUnavailable: "Per-agent storage breakdown will appear after the next GC / health storage scan.",
    chartGaugesTitle: "Capacity & GC Headroom Gauges",
    gaugeProcessRss: "Gateway RSS",
    gaugeHoverHint: "Hover or focus a gauge to inspect exact capacity and archival metrics.",
    chartSupersessionHint: "Bars show average lookup latency (tick = max ms); lower bar shows backfill completion.",
    chartBackfillShort: "Backfill",
    // Sortable Table Columns
    colPartition: "Partition",
    colCards: "Cards",
    colStorage: "Storage",
    colHeadroom: "Headroom",
    colMaintenance: "Maintenance",
    // Help / Info Popover Labels & Effects
    helpLabel: "Info: {topic}",
    helpEffectPrefix: "Effect",
    effectReload: "Saves to openclaw.json · triggers ~1 min plugin reload",
    effectImmediate: "Applies immediately · no reload needed",
    effectReadOnly: "Read-only · does not modify memories or config",
    effectDryRun: "Safe dry run · computes estimate without copying data",
    effectCompaction: "Compacts LanceDB fragments in background · non-destructive",
    effectWorkshop: "Updates OpenClaw Skill Workshop for new sessions",
    effectMigrationCopy: "Copies into isolated target generation · active recall stays untouched",
    effectMigrationSwitch: "Switches active vector space · previous generation stays for rollback",
    // Specific Help Texts (EN)
    helpKpiHealth: "Overall readiness of PLUR1BUS LanceDB storage, embedding pipeline, and background health scan.",
    helpKpiCards: "Total stored memory cards summed across all tracked agent partitions. The sparkline tracks changes across live polls in this session.",
    helpKpiStorage: "Disk usage of PLUR1BUS LanceDB tables. Shows whether the scan walked every file or stopped at the scan bound.",
    helpKpiFeatures: "Count of PLUR1BUS capabilities currently running versus total registered feature cards.",
    helpKpiPending: "Settings already written to openclaw.json that are waiting for OpenClaw's plugin reload (~1 min) to take effect.",
    helpKpiErrors: "Combined background LLM failures and gateway log signals observed over the last 24 hours.",
    helpLiveBar: "Controls how often this view refreshes status from the Gateway. Automatically pauses while typing or when the browser tab is hidden.",
    helpPipeline: "Shows live status of every stage in the PLUR1BUS memory lifecycle. Green = running, amber = blocked, blue = reload pending, gray = off. Click any stage to jump straight to its controls.",
    helpDonut: "Summarizes all feature cards by live state. Clicking any segment jumps to Features & Switches pre-filtered to that state.",
    helpPartitionsChart: "Visualizes your largest agent partitions by card count or LanceDB disk footprint. Clicking a bar filters the table below to that agent.",
    helpGauges: "Compares Gateway memory pressure (RSS vs critical threshold) and top agents against configured GC caps (green <70%, amber 70–89%, red >=90%).",
    helpPartitionsTable: "All agent, primary, workspace, and user memory partitions. Click column headers to sort; use Compact to merge fragmented LanceDB files for an agent.",
    helpSupersession: "Measures latency, timeout rate, and backfill progress when PLUR1BUS checks whether newer memories supersede older facts during recall.",
    helpCaptureChunking: "Controls whether long messages are stored whole, split into atomic facts, stored as both, or dynamically decided by Jev.",
    helpJevKey: "API key for TypeSafe Jev turn-splitting. Stored securely via operator.write RPC and never displayed back.",
    helpReranker: "Second-stage model that re-scores top recall candidates for precision. Local models need no API key; hosted providers use OpenClaw Secrets or env vars.",
    helpModelPrep: "Downloads and SHA-256 verifies a pinned local embedding model and Matryoshka dimension width without altering your active vector space.",
    helpReembed: "Copy-on-write vector migration pipeline. Plan estimates cost, Copy builds an isolated target store, Validate checks recall, and Switch flips traffic with rollback preserved.",
    helpSkills: "Weekly Skill Miner drafts reusable agent instructions from corroborated memories. Approve installs to Workshop; Decline or Withdraw blocks future re-mining.",
    helpReminders: "Decides whether incoming messages contain reminders using TypeSafe Jev, a local GGUF model, or the built-in time parser.",
    helpPendingBar: "Shows keys where openclaw.json differs from the running plugin snapshot until OpenClaw finishes reloading.",
    helpCredentials: "Shows whether each provider has a reachable API key or uses OpenClaw's host route. Secret values are never projected.",
    // Table headers, metadata labels & dynamic chrome (EN)
    lblProvider: "Provider",
    lblModel: "Model",
    lblDimensions: "Dimensions",
    lblFingerprint: "Fingerprint",
    lblRevision: "Revision",
    colFeature: "Feature",
    colAgent: "Agent",
    colCause: "Cause",
    colCount: "Count",
    colLast: "Last",
    colSignal: "Signal",
    colState: "State",
    colCap: "Cap",
    colUsed: "Used",
    colDbSize: "DB Size",
    colActiveAtGc: "Active @ GC",
    colArchived: "Archived",
    lblHeapUsed: "Heap used",
    lblWarning: "Warning",
    lblCritical: "Critical",
    lblGate: "Gate",
    colNamespace: "Namespace",
    colLookups: "Lookups",
    colAvg: "Avg",
    colMax: "Max",
    colTimeouts: "Timeouts",
    colMarked: "Marked",
    colInserted: "Inserted",
    colCallsPerDay: "Calls/d",
    colCursorUtc: "Cursor UTC",
    lblTotal: "Total",
    lblSessionModel: "session model",
    lblCustomValues: "Custom values (openclaw.json)",
    lblChatFallback: "Chat fallback: {val}",
    lblAgentDefaultTitle: "{agent} — Default (*)",
    colTask: "Task",
    colDimsPresets: "Dimensions / Presets",
    colLicense: "License",
    colStatus: "Status",
    lblRuntimeProbe: "runtime probe",
    lblNonCommercial: "Non-commercial",
    lblDefaultNewStores: "Default for new stores",
    lblMigrationId: "Migration ID",
    lblProgress: "Progress",
    lblTargetDims: "Target dims",
    lblTargetFingerprint: "Target fingerprint",
    lblEstimate: "Estimate",
    colSize: "Size",
    colLatency6t: "Latency (6 threads)",
    colActions: "Actions",
    colWorkspace: "Workspace",
    colCommand: "Command",
    colPurpose: "Purpose",
    colCapability: "Capability",
    colSource: "Source",
    srcHostRoute: "OpenClaw default route",
    srcEnvDefault: "environment (default)",
    srcNoKeyNeeded: "no key needed",
    srcPlaintext: "openclaw.json",
    srcEnv: "environment",
    srcStore: "OpenClaw Secrets",
    srcFile: "secret file",
    srcExec: "secret command",
    lblAutoApplyBadge: "auto-apply: {mode}",
    lblSkillMeta: "{cat} · {memories} memories · confidence {conf} · {date}",
    lblObsidianCounts: "{configured} configured · {candidates} detected.",
    lblModePrefix: "mode: {mode}",
    pipeModePrefix: "mode: {mode}",
    pipeAutoJev: "auto (Jev)",
    pipeChunkBoth: "both",
    pipeChunkParts: "parts only",
    pipeChunkWhole: "whole",
    pipeSkillsDetail: "{pending} pending · {active} active",
    gaugeArchivedShort: "{n} archived",
    lblSavedToast: "Saved.",
    lblActionFailedToast: "Action failed.",
    lblClipboardUnavailable: "Clipboard unavailable",
    lblModelsTemperamentSub: "Models & Temperament",
    lblAdvancedTag: "advanced",
    lblAllOtherAgents: "All other agents",
    expTitle: "PLUR1BUS Experience",
    expDesc: "Choose how much your agents do on their own. A level switches whole groups of features on or off without touching the single switches. Pick it for all agents or for one agent.",
    expAppliesNow: "Takes effect immediately: from the next turn or job, no restart needed.",
    expUnchosenBanner: "No level chosen yet. Everything runs as before, which matches Alive. Choose a level to change that.",
    expScopeGlobal: "Base level (all agents)",
    expScopeDefault: "Agents without their own choice",
    expStateLevel: "Level: {level}",
    expStateInherited: "Level: {level} (from {source})",
    expSourceDefault: "the row for agents without their own choice",
    expSourceGlobal: "the base level",
    expScopeAgentSource: "this agent's own choice",
    expStateCustom: "Own selection (nearest level {level}, {n} deviations)",
    expStateUnchosen: "Not chosen",
    expStateUnchosenSub: "Runs as before; closest to {level}.",
    expDeviationsTitle: "Deviations ({n})",
    expCostNone: "No extra cost",
    expCostPerRecall: "Costs when recalling",
    expCostBackground: "Background LLM calls",
    expUnmeasured: "{n} unmeasured",
    expUnmeasuredHint: "Unmeasured features have not been checked in benchmarks yet.",
    expRequires: "Requirements",
    expMet: "available",
    expNotMet: "missing",
    expUnknown: "unknown",
    expDecisionTitle: "Decision model used for",
    expDecisionHint: "The decision model itself (JEV, local or off) is chosen separately; if it is off or unavailable, these uses are skipped.",
    expChosen: "Chosen",
    expInheritedMark: "Active",
    expChoose: "Preview",
    expPreviewTitle: "Preview: {level}",
    expPreviewOn: "Switches on",
    expPreviewOff: "Switches off",
    expPreviewNoEffect: "Belongs to the level but stays off",
    expPreviewNothing: "No feature changes.",
    expPreviewDecisionOn: "Decision model also used for",
    expPreviewDecisionOff: "Decision model no longer used for",
    expPreviewShadowed: "For now this choice changes nothing: {source} takes precedence ({level}).",
    expPreviewRestart: "At least one feature needs a gateway restart or a separate setup before it runs.",
    expPreviewAlready: "This level is already chosen for this row.",
    expApply: "Apply level",
    expReset: "Remove choice",
    expResetHint: "Removes the row; the next row up applies.",
    expOverviewTitle: "Experience",
    expOverviewManage: "Adjust",
    expReason_unknown: "differs from the level",
    "expReason_global-off": "a single switch is explicitly off",
    "expReason_below-level": "not part of this level",
    "expReason_construction-bound": "needs a gateway restart or separate setup",
    expReason_requires: "needs {what}",
    expReason_differs: "differs from the level",
  }),
  de: Object.freeze({
    appTitle: "PLUR1BUS",
    appSubtitle: "Isoliertes Langzeitgedächtnis & Operator-Steuerzentrale",
    loading: "Lade PLUR1BUS-Status…",
    loadFailedTitle: "PLUR1BUS-Status konnte nicht geladen werden",
    loadFailedHint: "Prüfe, ob das OpenClaw-Gateway verbunden und das Plugin memory-lancedb-namespaced aktiv ist.",
    retry: "Erneut versuchen",
    refresh: "Aktualisieren",
    refreshing: "Aktualisiere…",
    searchPlaceholder: "Springe zu Ansicht, Feature, Schalter, Agent oder Skill…",
    cmdKHint: "Schnellsuche",
    disconnectedBanner: "Gateway getrennt — Änderungen pausiert bis zur Wiederverbindung.",
    readOnlyBanner: "Nur-Lese-Modus: Dieser Reiter hat nur Lesezugriff. Setze controlUi.writeActions in OpenClaw Config auf „reranker“ oder „all“.",
    rerankerOnlyBanner: "Nur Reranker-Schreibmodus: Hier kann nur der Reranker gewechselt werden. Setze controlUi.writeActions auf „all“ für alle Schalter.",
    noWriteScopeBanner: "Deine aktuelle Sitzung hat keinen operator.write-Scope — Ansicht ist schreibgeschützt.",
    adminRequired: "Für diese Änderung sind Administratorrechte (operator.admin) erforderlich.",
    guardedNeedsAdmin: "Geschützter Schalter: Er schwächt oder erweitert einen Schutz, deshalb braucht die Änderung Administratorrechte (operator.admin).",
    rerankerRemoteAdminOnly: "Einen eigenen Reranker-Endpunkt kann nur ändern, wer Administratorrechte (operator.admin) hat. Er muss https verwenden.",
    openConfig: "OpenClaw Config",
    openSecrets: "OpenClaw Secrets",
    pendingSingle: "1 gespeicherte Änderung wartet auf Plugin-Reload",
    pendingPlural: "{n} gespeicherte Änderungen warten auf Plugin-Reload",
    pendingFresh: "Gespeichert {age}; OpenClaw lädt das Plugin in etwa einer Minute neu. Bis dahin gelten die laufenden Werte.",
    pendingStale: "Gespeichert {age}; ein Reload dauert normalerweise eine Minute — starte das Gateway neu, falls nichts übernommen wurde.",
    pendingUnreadable: "openclaw.json konnte nicht gelesen werden — ausstehende Änderungen unbekannt.",
    pendingShowDiff: "Geänderte Schlüssel anzeigen ({n})",
    pendingHideDiff: "Geänderte Schlüssel ausblenden",
    pendingBadge: "ausstehend",
    liveUpdating: "Live-Update alle 3 s",
    lastUpdated: "Stand {age}",
    navOverview: "Übersicht & Gesundheit",
    navFeatures: "Features & Schalter",
    navModels: "Modelle & Agenten",
    navSkills: "Skills & Kuratierung",
    navEmbeddings: "Embeddings & Migration",
    navReminders: "Reminder & Erkennung",
    navWorkspaces: "Workspaces & Sicherheit",
    statusReady: "bereit",
    statusEnabled: "aktiv",
    statusDegraded: "blockiert",
    statusDisabled: "aus",
    statusUnavailable: "nicht verfügbar",
    statusFailed: "fehler",
    statusRunning: "läuft",
    statusDownloading: "lädt",
    statusValidating: "prüft",
    statusCurrent: "aktuell",
    statusComplete: "fertig",
    statusNext: "nächster",
    statusPending: "ausstehend",
    statusPendingReview: "prüfen",
    statusPartial: "teilweise aktiv",
    statusActive: "aktiv",
    statusConfigured: "konfiguriert",
    statusMissing: "fehlt",
    statusOptional: "optional",
    statusNotRequired: "nicht nötig",
    statusHostRoute: "Host-Route",
    statusInvalid: "ungültig",
    statusInterrupted: "unterbrochen",
    statusBlocked: "blockiert",
    statusNotConfigured: "nicht konfiguriert",
    kpiHealth: "Speicher-Status",
    kpiCards: "Karten gesamt",
    kpiStorage: "LanceDB-Größe",
    kpiFeatures: "Aktive Features",
    kpiPending: "Offene Reloads",
    kpiErrors: "24h-Signale",
    kpiLowerBound: "Untergrenze (Scan gedeckelt)",
    kpiCompleteScan: "vollständiger Scan",
    kpiAllClear: "alles unauffällig",
    kpiObserved: "Snapshot beobachtet {age}",
    kpiAgentsTracked: "{n} Partitionen",
    kpiFeaturesDetail: "{blocked} blockiert · {off} aus",
    kpiSynced: "Synchron mit Konfiguration",
    kpiAwaitingReload: "Reload ausstehend",
    sectionEmbeddingSpace: "Aktiver Embedding-Raum",
    sectionReranking: "Aktiver Reranker",
    sectionHealthWatch: "Health- & Gateway-Watch (24 h)",
    sectionLlmFailures: "Hintergrund-LLM-Fehler",
    sectionGatewaySignals: "Gateway-Log-Signale",
    sectionCapacity: "Kapazität & Laufzeit-Limits",
    sectionGcHeadroom: "Speicherbelegung gegen GC-Limit",
    sectionPressure: "Prozess-Speicherdruck",
    sectionRuntimeLimits: "Laufzeit-Limits & Schnellschalter",
    sectionPartitions: "Agenten- & geteilte Partitionen",
    sectionNamespaces: "Vektor-Namespaces",
    partitionsSearch: "Partitionen filtern…",
    partitionsHideZero: "0-Karten ausblenden",
    partitionsSortCards: "Nach Karten sortieren",
    partitionsSortName: "Nach Name sortieren",
    partitionsCompact: "Kompaktieren",
    partitionsCompacting: "Kompaktiert…",
    partitionsCompacted: "Kompaktiert",
    partitionsCompactionFailed: "Fehlgeschlagen",
    partitionsTabAgents: "Agenten ({n})",
    partitionsTabPrimary: "Primär ({n})",
    partitionsTabWorkspaces: "Workspaces ({n})",
    partitionsTabUsers: "Nutzer ({n})",
    partitionsEmpty: "Keine passenden Partitionen.",
    partitionsZeroHint: "Geteilte Partitionen bleiben bei 0 Karten, bis Erinnerungen über /share <id> geteilt werden.",
    llmFailuresEmpty: "Keine fehlgeschlagenen Hintergrund-LLM-Aufrufe in den letzten 24 Stunden.",
    gatewaySignalsEmpty: "Keine Gateway-Signale verfügbar.",
    gatewayLogUnreadable: "Gateway-Log nicht lesbar (ggf. healthWatch.gatewayLogDir setzen).",
    gcLastRun: "Letzter GC-Lauf {age}: {archived} archiviert, {skipped} übersprungen über {agents} Agenten ({runs} Läufe).",
    gcNoRun: "Noch kein GC-Bericht vorhanden.",
    gcNoCap: "Kein Mengenlimit gesetzt (gc.maxMemoryCount).",
    gcPolicyMeta: "Min. Stärke: {strength} · Max. DB-Größe: {sizeMb}",
    pressureGateOn: "Aktiv — Hintergrundarbeit wird ab Warnschwelle gedrosselt",
    pressureGateOff: "Aus — Hintergrundarbeit wird nicht gedrosselt",
    featuresSearch: "Features & Schalter filtern…",
    catAll: "Alle",
    catCore: "Kern & Erfassung",
    catRecall: "Recall & Suche",
    catEmotion: "Emotion & Jev",
    catConsolidation: "Träumen & Konsolidierung",
    catObsidian: "Obsidian & Reviews",
    catRuntime: "Laufzeit & Wartung",
    filterAll: "Alle",
    filterRunning: "Aktiv",
    filterBlocked: "Blockiert",
    filterOff: "Aus",
    filterPending: "Ausstehend",
    featuresCount: "{shown} von {total} Karten · {running} aktiv, {blocked} blockiert, {off} aus",
    featuresEmpty: "Keine Feature-Karten passen zum aktuellen Filter.",
    blockedBy: "Blockiert durch",
    dependsOn: "Benötigt",
    advancedSettings: "Erweiterte Schalter ({n})",
    save: "Speichern",
    saving: "Speichert…",
    switchBtn: "Wechseln",
    storageModeTitle: "Speichermodus (Capture)",
    storageModeHint: "Wie längere Nachrichten beim Speichern aufgeteilt werden. Gilt nur für neue Turns.",
    jevKeyTitle: "Jev-API-Schlüssel",
    jevKeyConfigured: "Schlüssel vorhanden",
    jevKeyMissing: "Kein Schlüssel hinterlegt",
    jevKeySourceConfig: "Quelle: Konfiguration",
    jevKeySourceEnv: "Quelle: Umgebung",
    jevKeyPlaceholder: "Neuen Jev-API-Schlüssel eingeben…",
    jevKeySave: "Speichern / Ersetzen",
    jevKeyRemove: "Gespeicherten Schlüssel entfernen",
    jevKeyHint: "Gilt für alle Agenten. Gespeicherte Schlüssel werden nie angezeigt; Entfernen stellt den Umgebungs-Fallback wieder her.",
    jevNoKeyWarning: "Kein Jev-Schlüssel gefunden — Automatisch verhält sich derzeit wie Beides.",
    rerankerTitle: "Reranker-Provider",
    rerankerNeedsKey: "Benötigt API-Schlüssel in OpenClaw Secrets oder Umgebung",
    rerankerCustomEndpoint: "Eigener Endpunkt / Remote-Optionen",
    rerankerBaseUrl: "Basis-URL",
    rerankerProtocol: "Protokoll",
    rerankerModel: "Modell-ID",
    supersessionTitle: "Supersession-Recall & Backfill",
    supersessionSearch: "Agenten filtern…",
    supersessionEmpty: "Seit Gateway-Start keine Supersession-Metriken erfasst.",
    modelsAgentAll: "Alle Agenten",
    modelsGlobalDefault: "Globaler Hintergrund-Standard",
    modelsGlobalDefaultDesc: "Gilt für PLUR1BUS-Hintergrundaufgaben, wenn weder Agent noch Aufgabe eine eigene Wahl hat.",
    modelsChatTitle: "Chat-Modell",
    modelsChatDesc: "Modell, mit dem der jeweilige Workspace-Chat-Agent antwortet. Löst gepinnte aktive Sitzungen.",
    modelsCompactionTitle: "Gesprächs-Kompaktierungsmodell",
    modelsCompactionDesc: "Modell für OpenClaws Chat-Zusammenfassung (/compact), getrennt von der nächtlichen Speicher-Kompaktierung.",
    modelsSubagentsTitle: "Subagenten-Modelle",
    modelsSubagentsDesc: "Antwortmodelle der Subagenten je Workspace.",
    modelsTemperamentTitle: "Agenten-Temperament",
    modelsTemperamentDesc: "Steuert Reaktionsstärke und Abklingzeit der Stimmung je Agent (wie /plur1bus temperament).",
    modelsTemperamentLegend: "Preset-Übersicht",
    modelsTasksTitle: "LLM-Hintergrundaufgaben (21 Tasks)",
    modelsTasksDesc: "Aufgabenwahl > Agenten-Standard > Globaler Standard > Config-Route. Modelle mit † erhalten beim Speichern die Plugin-Freigabe.",
    modelsSearchPlaceholder: "{n} Modelle nach Name, Provider oder Alias durchsuchen…",
    modelsNoMatch: "Keine passenden Modelle.",
    modelsProfileDefault: "Profil-Standard",
    modelsNoOwnModel: "Kein eigenes Modell",
    modelsNoOwnChoice: "Keine eigene Wahl",
    modelsInherit: "Erben",
    modelsNoAgentDefault: "Kein Agenten-Standard — Aufgaben behalten ihre Route",
    modelsNoHostDefault: "Kein globaler Standard",
    modelsRunningNow: "Aktiv: {val}",
    modelsWithoutChoice: "Ohne eigene Wahl: {val}",
    modelsInherits: "Erbt {val}",
    modelsEmptyChat: "Keine kanalgebundenen oder Heartbeat-Chat-Agenten gefunden.",
    modelsTasksFilter: "Aufgaben filtern…",
    modelsOnlyOverrides: "Nur Überschreibungen",
    skillsTitle: "Geminte Skills & Workshop-Kuratierung",
    skillsDesc: "Der wöchentliche Skill-Miner extrahiert wiederkehrende Abläufe aus belegten Erinnerungen als Entwürfe im OpenClaw Skill Workshop.",
    skillsTabPending: "Offen ({n})",
    skillsTabActive: "Aktiv ({n})",
    skillsTabDeclined: "Abgelehnt ({n})",
    skillsTabAll: "Alle ({n})",
    skillsSearch: "Skills nach Titel, Kategorie oder Agent suchen…",
    skillsEmpty: "Keine geminten Skills in dieser Ansicht.",
    skillsDeclinedNote: "{n} abgelehnte Vorschläge sind im Ledger vermerkt und für künftiges Mining gesperrt.",
    skillsApprove: "Freigeben",
    skillsAdminRequired: "Skills freigeben, ablehnen oder zurückziehen braucht Administratorrechte (operator.admin). So behebst du es: auf dem Gateway-Rechner `openclaw devices list` ausführen, die offene Anfrage dieses Geräts mit `openclaw devices approve <Anfrage-ID>` (oder `--latest`) freigeben und die Seite neu laden.",
    skillsFinishApproval: "Freigabe abschließen",
    skillsDecline: "Ablehnen",
    skillsWithdraw: "Zurückziehen",
    skillsInstructions: "Anweisungen für den Agenten",
    skillsBenefit: "Nutzen",
    skillsUnboundNote: "Vor der Workshop-Integration gemint — kann nur abgelehnt werden.",
    skillsUnavailable: "OpenClaw Skill Workshop ist auf diesem Host nicht verfügbar.",
    skillsConfirmWithdrawTitle: "Aktiven Skill zurückziehen?",
    skillsConfirmWithdrawBody: "Entfernt „{name}“ aus dem Workshop-Verzeichnis von Agent {agent} und sperrt den Namen für künftiges Mining.",
    skillsConfirmDeclineTitle: "Skill-Vorschlag ablehnen?",
    skillsConfirmDeclineBody: "Lehnt „{name}“ für Agent {agent} ab und sperrt den Namen für künftiges Mining.",
    embSpaceTitle: "Aktiver Embedding-Raum & Dimensionsprofile",
    embModelPrepTitle: "Lokale Modell-Vorbereitung (18 gepinnte Profile)",
    embModelPrepDesc: "Lädt ein lokales Embedding-Profil herunter und prüft alle SHA-256-Hashes ohne den aktiven Vektorraum zu verändern.",
    embSelectDim: "Dimensionen",
    embPrepare: "Ziel vorbereiten",
    embLicenseRequired: "Ich bestätige die nicht-kommerzielle Lizenz CC-BY-NC-4.0 für dieses Modell.",
    embRecommended: "Empfohlen",
    embCurrentTarget: "Vorbereitetes Ziel",
    embReembedTitle: "Copy-on-Write Re-Embedding-Pipeline",
    embReembedDesc: "Planen -> Kopieren / Fortsetzen -> Prüfen -> Umschalten -> Rollback. Keine stillen Dimensionswechsel.",
    embPlanBtn: "Trockenlauf starten (Plan)",
    embApplyBtn: "Kopie & Prüfung starten",
    embResumeBtn: "Fortsetzen / Prüfen",
    embSwitchBtn: "Aktive Generation umschalten",
    embRollbackBtn: "Rollback planen",
    embExpiredConfirm: "Das Gateway-Bestätigungstoken ist abgelaufen (z. B. nach Plugin-Reload). Starte einen neuen Trockenlauf.",
    embFailureCode: "Fehlerdiagnose: {code}",
    embConfirmSwitchTitle: "Aktive Embedding-Generation umschalten?",
    embConfirmSwitchBody: "Recall und neue Einträge wechseln auf Migration {id} ({dims} Dim.). Die bisherige Generation bleibt für Rollback erhalten.",
    embConfirmRollbackTitle: "Rollback zur vorigen Generation planen?",
    embConfirmRollbackBody: "Erstellt einen Rückmigrations-Plan aus der abgeschlossenen Migration {id}.",
    embNoMigration: "Keine aktive Re-Embedding-Migration.",
    embNeedPrepared: "Bereite zuerst oben ein Zielprofil vor und warte auf die Validierung.",
    embAdminRequired: "Erfordert Administratorrechte (operator.admin). Modellvorbereitung und übrige Einstellungen bleiben mit Schreibzugriff verfügbar. So behebst du es: auf dem Gateway-Rechner `openclaw devices list` ausführen, die offene Anfrage dieses Geräts mit `openclaw devices approve <Anfrage-ID>` (oder `--latest`) freigeben und die Seite neu laden.",
    reeCardTitle: "Embedding",
    reeCardDesc: "Wechsle das Embedding-Modell und rechne deine Erinnerungen in eine getrennte Kopie um. Im aktiven Gedächtnis ändert sich nichts, bis du umschaltest; die alte Kopie bleibt als Rückweg.",
    reeActiveTitle: "Aktives Embedding",
    reeFingerprint: "Fingerabdruck",
    reeTargetTitle: "Ziel",
    reeKindLocal: "Lokales Modell",
    reeKindOpenai: "OpenAI",
    reeKindEndpoint: "Eigener Endpunkt",
    reeProfile: "Profil",
    reeModel: "Modell",
    reeDimensions: "Dimensionen",
    reeApiKeyEnv: "Schlüssel-Variable (nur der Name)",
    reeApiKeyEnvHint: "Der Schlüssel selbst wird auf dem Gateway aus dieser Umgebungsvariable gelesen und nie hier eingegeben.",
    reeBaseUrl: "Endpunkt-URL",
    reeProbe: "Geschwindigkeit messen (16 Zeilen, kann wenige Tokens kosten)",
    reeEstimateBtn: "Schätzen",
    reePlanBtn: "Kopie planen",
    reeEstimateFirst: "Erst schätzen; der Plan wird angeboten, sobald die Schätzung zu diesem Ziel passt.",
    reeEstimateTitle: "Schätzung",
    reeRows: "Erinnerungen",
    reeTokens: "Tokens (ca.)",
    reePrice: "Preis (ca.)",
    reePriceUnknown: "für dieses Modell unbekannt",
    reePriceLocal: "keiner (lokal)",
    reeDisk: "Speicher nötig / frei",
    reeDuration: "Dauer (ca.)",
    reeDurationUnknown: "nicht gemessen",
    reeCurrentTarget: "Das ist bereits das aktive Embedding.",
    reeProgressTitle: "Fortschritt der Kopie",
    reePhase: "Phase",
    reePass: "Durchgang",
    reeSpeed: "Tempo",
    reeEta: "Restzeit",
    reeChanges: "Nachgezogene Änderungen",
    reePaused: "pausiert",
    reePhaseCopy: "kopiert",
    reePhaseDelta: "zieht Änderungen nach",
    reePhaseFreeze: "kurzer Schreib-Stopp",
    reePhaseValidate: "prüft",
    reePhaseReady: "bereit",
    reePhaseFailed: "fehlgeschlagen",
    reeRunBtn: "Kopie starten",
    reeResumeBtn: "Kopie fortsetzen",
    reePauseBtn: "Pausieren",
    reeCancelBtn: "Abbrechen",
    reeDiscardBtn: "Ziel-Kopie verwerfen",
    reeSwitchBackBtn: "Zurückschalten",
    reeCatchUpBtn: "Nachziehen",
    reeConfirmRunTitle: "Kopie starten?",
    reeConfirmRunBody: "Jede Erinnerung wird mit {target} neu eingebettet. Das kann dauern und kostet bei einem gehosteten Anbieter Geld ({price}). Das aktive Gedächtnis bleibt unberührt, bis du umschaltest.",
    reeConfirmCancelTitle: "Migration abbrechen?",
    reeConfirmCancelBody: "Migration {id} endet. Das aktive Gedächtnis bleibt unberührt; die Ziel-Kopie bleibt, bis du sie verwirfst.",
    reeConfirmDiscardTitle: "Ziel-Kopie verwerfen?",
    reeConfirmDiscardBody: "Die kopierten Vektoren von Migration {id} werden gelöscht. Das aktive Gedächtnis wird nicht angefasst.",
    reeConfirmSwitchBackTitle: "Auf das vorherige Embedding zurückschalten?",
    reeConfirmSwitchBackBody: "Erinnerungen, die seit dem Umschalten entstanden sind, gibt es nur in der neueren Kopie und fehlen danach im Recall. Migration {id} wird zurückgerollt.",
    reeAckLostWrites: "Mir ist klar, dass seit dem Umschalten geschriebene Erinnerungen verloren gehen.",
    reeHistoryTitle: "Frühere Migrationen",
    reeNoRow: "—",
    reeNeoTitle: "Neo-Vektoren",
    reeNeoDesc: "Neo führt je Workspace eigene Vektoren. Bette sie für das neue Modell neu ein oder überspringe sie ausdrücklich; zum Umschalten braucht es eines von beidem.",
    reeNeoState: "Zustand",
    reeNeoStatePending: "nicht gestartet",
    reeNeoStateRunning: "läuft",
    reeNeoStatePaused: "pausiert",
    reeNeoStateComplete: "fertig",
    reeNeoStateSkipped: "übersprungen",
    reeNeoStateFailed: "fehlgeschlagen",
    reeNeoAdopted: "im neuen Raum in Gebrauch",
    reeNeoWorkspace: "{name}: {done} von {total} Vektoren (Verhalten {behavior}, Turns {turn}, veraltet {stale}, ohne Text {missing})",
    reeNeoRunBtn: "Neo-Vektoren neu einbetten",
    reeNeoResumeBtn: "Neo-Einbettung fortsetzen",
    reeNeoPauseBtn: "Neo pausieren",
    reeNeoSkipBtn: "Neo-Vektoren überspringen",
    reeConfirmNeoRunTitle: "Neo-Vektoren neu einbetten?",
    reeConfirmNeoRunBody: "Mit dem Zielmodell wird bis zu eine Einbettung je Neo-Kandidat berechnet. Das kann dauern und kostet bei einem gehosteten Anbieter Geld. Die aktiven Neo-Vektoren bleiben unberührt, bis du umschaltest.",
    reeConfirmNeoSkipTitle: "Neo-Vektoren überspringen?",
    reeConfirmNeoSkipBody: "Neo sucht im neuen Raum dann nur nach Wörtern. Die alten Vektoren bleiben auf der Platte und gelten nach einem Zurückschalten wieder. Migration {id}.",
    reeCatchUpHint: "Schreibzugriffe seit der Prüfung lassen sich nachkopieren; die Migration wird danach erneut geprüft.",
    reeConfirmCatchUpTitle: "Änderungen nachziehen?",
    reeConfirmCatchUpBody: "Die Kopie von Migration {id} wird wieder geöffnet, Änderungen seit der Prüfung werden eingebettet und die Prüfung läuft erneut.",
    reeCleanupTitle: "Alte Kopien bereinigen",
    reeCleanupDesc: "Entfernt Generationsordner, die niemand mehr braucht. Die aktive, unfertige Migrationen und alles, was jünger als die Schonfrist ist, bleiben.",
    reeGraceDays: "Schonfrist (Tage)",
    reeCleanupDryBtn: "Trockenlauf",
    reeCleanupApplyBtn: "Löschen",
    reeConfirmCleanupTitle: "Alte Kopien löschen?",
    reeConfirmCleanupBody: "Generationsordner, die älter als {days} Tage sind und von keiner Migration gebraucht werden, werden gelöscht. Mach vorher den Trockenlauf und prüfe die Liste.",
    reeCleanupDryTitle: "Ergebnis des Trockenlaufs",
    reeCleanupDoneTitle: "Ergebnis der Bereinigung",
    reeCleanupCandidates: "Würde entfernt",
    reeCleanupRemoved: "Entfernt",
    reeCleanupFailed: "Fehlgeschlagen",
    reeCleanupKept: "Behalten",
    reeCleanupNone: "nichts",
    remTitle: "Reminder-Erkennung",
    remSubtitle: "Steuert, wie eingehende Nachrichten auf Erinnerungen geprüft werden (TypeSafe Jev, lokales GGUF-Modell oder Zeitparser).",
    remModeLabel: "Erkennung",
    remModelLabel: "Lokales Modell",
    remThreadsLabel: "CPU-Threads",
    remApply: "Übernehmen",
    remActiveRoute: "Auswahl: {mode} · Aktiv: {route}",
    remAutoExtractOff: "Automatische Erfassung ausgeschaltet",
    remNoTypesafeKey: "Kein TypeSafe-Schlüssel verfügbar",
    remUnsupported: "Lokale Modellverwaltung wird auf dieser Plattform nicht unterstützt. Ein eigener Server ist über reminders.jev.baseUrl möglich.",
    remDownload: "Herunterladen",
    remResumeDownload: "Fortsetzen",
    remRestart: "Neu starten",
    remRemove: "Entfernen",
    remLicenseCheck: "Ich akzeptiere die LFM Open License v1.0 (kommerziell unter 10 Mio. USD Jahresumsatz).",
    remConfirmRemoveTitle: "Lokales Erkennungsmodell entfernen?",
    remConfirmRemoveBody: "Löscht die heruntergeladenen Gewichte von {model} und stellt die Erkennung auf Automatisch zurück.",
    remSettingsTitle: "Reminder-Zustellung, Rückfragen & Lern-Schalter",
    remModeAuto: "Automatisch",
    remModeTypesafe: "Jev (TypeSafe)",
    remModeJev: "Eigener Server",
    remModeLocal: "Lokales Modell",
    remModeParser: "Zeitparser",
    wsMatrixTitle: "Workspace-Policy-Matrix",
    wsMatrixDesc: "PLUR1BUS ist standardmäßig für alle Workspaces aktiv. Nur dauerhafte Überschreibungen erscheinen hier.",
    wsSearch: "Workspaces filtern…",
    wsEmpty: "Keine Workspace-Überschreibungen — Standard bleibt überall aktiv.",
    wsPausedEffects: "Pausierte Hooks bei deaktiviertem Workspace",
    obsTitle: "Obsidian-Vault-Brücke",
    obsCopy: "Kopieren",
    obsCopied: "Kopiert!",
    obsPathNote: "Dateisystempfade werden hier bewusst nicht angezeigt. Nutze die CLI-Befehle unten auf deinem Host.",
    credTitle: "Zugangsdaten-Bereitschaft",
    credDesc: "Nur Vorhandensein und Quelle — Schlüsselwerte und SecretRefs werden niemals angezeigt.",
    credLegend: "Legende zu Status & Quelle",
    cancel: "Abbrechen",
    confirm: "Bestätigen",
    close: "Schließen",
    yes: "Ja",
    no: "Nein",
    on: "An",
    off: "Aus",
    notSet: "Nicht gesetzt",
    none: "Keine",
    cmdKTitle: "Schnellsuche & Navigation",
    cmdKPlaceholder: "Ansicht, Feature, Schalter, Agent oder Skill eingeben…",
    cmdKNoResults: "Keine Treffer.",
    cmdKViews: "Ansichten",
    cmdKFeatures: "Features",
    cmdKSettings: "Schalter & Einstellungen",
    cmdKAgents: "Agenten",
    cmdKSkills: "Geminte Skills",
    // Live Auto-Reload Bar
    liveCadenceLabel: "Auto-Reload-Intervall",
    liveAuto: "Auto (3s/20s)",
    live3s: "3s",
    live10s: "10s",
    live30s: "30s",
    livePaused: "Pausiert",
    liveStatusLive: "Live",
    liveStatusFetching: "Lädt…",
    liveStatusPaused: "Pausiert",
    liveUpdatedJustNow: "Gerade aktualisiert",
    liveUpdatedSec: "Vor {s}s aktualisiert",
    liveUpdatedMin: "Vor {m}m aktualisiert",
    // Charts & Pipeline
    chartPipelineTitle: "Live-Architektur der Speicher-Pipeline",
    chartPipelineDesc: "Interaktiver Datenfluss von der Erfassung bis zur Prompt-Injektion samt Nebenzweigen.",
    pipeCapture: "Erfassung",
    pipeCaptureDetail: "Speichert abgeschlossene Gesprächsrunden als Erinnerungen",
    pipeEmbedding: "Embedding",
    pipeLanceDb: "LanceDB",
    pipeCardsShort: "Karten",
    pipePartitionsShort: "Partitionen",
    pipeRecall: "Recall + FTS",
    pipeRecallDetail: "Vektorsuche mit optionalem lexikalischem Zweig",
    pipeLexicalOn: "Lexikalisch an",
    pipeLexicalShadow: "Lex. Shadow",
    pipeVectorOnly: "Nur Vektor",
    pipeSupersession: "Supersession",
    pipeSupersessionDetail: "Erkennt veraltete gegenüber neueren Fakten beim Abruf",
    pipeReranker: "Reranker",
    pipePrompt: "Prompt",
    pipePromptDetail: "Übergibt bewertete Erinnerungen an das aktive Chat-Modell",
    pipeAgentsShort: "Agenten",
    pipeEmotion: "Emotion / Jev",
    pipeEmotionDetail: "Stimmung, Temperament und affektive Auswertung",
    pipeJevReady: "Jev-Key aktiv",
    pipeSkillMiner: "Skill Miner",
    pipeSkillsPending: "{n} zur Prüfung",
    pipeSkillsActive: "{n} aktive Skills",
    pipeObsidian: "Obsidian",
    pipeObsidianDetail: "Spiegelt ausgewählte Erinnerungen und Reviews in den Vault",
    pipeDetectedShort: "erkannt",
    pipeHoverHint: "Knoten per Maus oder Tastatur fokussieren für Details; Klick öffnet die Einstellungen.",
    pipeClickHint: "Klicken zum Öffnen",
    chartDonutTitle: "Feature-Status im Überblick",
    chartDonutActive: "aktiv",
    chartDonutHint: "Klick auf Segment oder Legende filtert Features & Schalter direkt.",
    chartDonutClick: "Klicken zum Filtern",
    chartPartitionsTitle: "Größte Agenten-Partitionen",
    chartPartitionsMetric: "Metrik für Partitionsdiagramm",
    chartMetricCards: "Karten",
    chartMetricStorage: "Speicher (MB)",
    chartPartitionsHint: "Klick auf einen Balken filtert die Partitionstabelle darunter.",
    chartPartitionsClick: "Klicken zum Filtern",
    chartStorageUnavailable: "Speichergrößen je Agent erscheinen nach dem nächsten GC-/Health-Scan.",
    chartGaugesTitle: "Kapazität & GC-Reserve",
    gaugeProcessRss: "Gateway RSS",
    gaugeHoverHint: "Anzeige fokussieren für genaue Kapazitäts- und Archivierungsdaten.",
    chartSupersessionHint: "Balken zeigen Ø-Latenz (Strich = Max ms); unterer Balken zeigt Backfill-Fortschritt.",
    chartBackfillShort: "Backfill",
    // Sortable Table Columns
    colPartition: "Partition",
    colCards: "Karten",
    colStorage: "Speicher",
    colHeadroom: "Auslastung",
    colMaintenance: "Wartung",
    // Help / Info Popover Labels & Effects
    helpLabel: "Info: {topic}",
    helpEffectPrefix: "Wirkung",
    effectReload: "Speichert in openclaw.json · löst ca. 1 Min. Plugin-Reload aus",
    effectImmediate: "Wirkt sofort · kein Reload nötig",
    effectReadOnly: "Nur Ansicht · verändert weder Speicher noch Konfiguration",
    effectDryRun: "Sicherer Trockenlauf · schätzt Aufwand ohne Daten zu kopieren",
    effectCompaction: "Verdichtet LanceDB-Fragmente im Hintergrund · verlustfrei",
    effectWorkshop: "Aktualisiert den OpenClaw Skill Workshop für neue Sitzungen",
    effectMigrationCopy: "Kopiert in isolierte Ziel-Generation · laufender Recall bleibt unberührt",
    effectMigrationSwitch: "Schaltet aktiven Vektorraum um · alte Generation bleibt für Rollback erhalten",
    // Specific Help Texts (DE)
    helpKpiHealth: "Gesamtstatus von LanceDB-Speicher, Embedding-Pipeline und letztem Health-Scan.",
    helpKpiCards: "Gesamtzahl gespeicherter Erinnerungskarten über alle Agenten-Partitionen. Die Sparkline zeigt den Verlauf während dieser Sitzung.",
    helpKpiStorage: "Belegter Speicherplatz der LanceDB-Tabellen. Zeigt an, ob der Scan vollständig oder gedeckelt war.",
    helpKpiFeatures: "Anzahl der tatsächlich laufenden PLUR1BUS-Funktionen im Verhältnis zu allen registrierten Modulen.",
    helpKpiPending: "Einstellungen, die bereits in openclaw.json stehen, aber noch auf den Plugin-Reload (~1 Min.) warten.",
    helpKpiErrors: "Summe der Hintergrund-LLM-Fehler und Gateway-Log-Signale der letzten 24 Stunden.",
    helpLiveBar: "Steuert das automatische Aktualisierungsintervall vom Gateway. Pausiert automatisch beim Tippen oder im inaktiven Tab.",
    helpPipeline: "Zeigt den Live-Status jeder Stufe in der Speicher-Pipeline. Grün = aktiv, Gelb = blockiert, Blau = Reload ausstehend, Grau = aus. Ein Klick springt direkt zu den Schaltern.",
    helpDonut: "Gruppiert alle Feature-Karten nach aktuellem Zustand. Ein Klick öffnet Features & Schalter mit genau diesem Filter.",
    helpPartitionsChart: "Vergleicht die größten Agenten nach Kartenzahl oder LanceDB-Speicherbedarf. Ein Klick filtert die Tabelle darunter.",
    helpGauges: "Zeigt die Gateway-RAM-Auslastung (RSS vs. kritische Schwelle) und Top-Agenten gegen GC-Limits (Grün <70 %, Gelb 70–89 %, Rot ≥90 %).",
    helpPartitionsTable: "Alle Agenten-, Primär-, Workspace- und Nutzer-Partitionen. Spaltenköpfe sortieren; „Verdichten“ fasst LanceDB-Fragmente zusammen.",
    helpSupersession: "Misst Latenz, Timeout-Quote und Backfill-Fortschritt beim Prüfen, ob neuere Erinnerungen ältere Fakten ersetzen.",
    helpCaptureChunking: "Legt fest, ob lange Nachrichten ganz, geteilt, in beiden Formen oder dynamisch über Jev gespeichert werden.",
    helpJevKey: "API-Schlüssel für TypeSafe Jev beim Aufteilen. Wird geschützt per RPC gespeichert und niemals im Klartext angezeigt.",
    helpReranker: "Sortiert Recall-Treffer in einer zweiten Stufe nach Relevanz neu. Lokale Modelle arbeiten ohne API-Key; gehostete nutzen OpenClaw Secrets.",
    helpModelPrep: "Lädt ein fixiertes lokales Embedding-Modell samt Matryoshka-Dimension und prüft SHA-256, ohne den aktiven Vektorraum zu ändern.",
    helpReembed: "Copy-on-Write-Migration in einen neuen Vektorraum: Trockenlauf schätzt Aufwand, Kopie baut isolierten Zielspeicher, Umschaltung erhält Rollback.",
    helpSkills: "Der wöchentliche Skill Miner erstellt Entwürfe aus wiederkehrenden Erinnerungen. Freigeben aktiviert im Workshop; Ablehnen/Zurückziehen sperrt den Namen.",
    helpReminders: "Prüft eingehende Nachrichten auf Erinnerungen per TypeSafe Jev, lokalem GGUF-Modell oder Zeitparser.",
    helpPendingBar: "Zeigt Schlüssel, bei denen openclaw.json vom laufenden Plugin abweicht, bis der Reload abgeschlossen ist.",
    helpCredentials: "Zeigt nur Vorhandensein und Quelle von Zugangsdaten (oder Host-Route). Geheime Werte werden niemals übertragen.",
    // Table headers, metadata labels & dynamic chrome (DE)
    lblProvider: "Anbieter",
    lblModel: "Modell",
    lblDimensions: "Dimensionen",
    lblFingerprint: "Fingerabdruck",
    lblRevision: "Revision",
    colFeature: "Funktion",
    colAgent: "Agent",
    colCause: "Ursache",
    colCount: "Anzahl",
    colLast: "Zuletzt",
    colSignal: "Signal",
    colState: "Status",
    colCap: "Limit",
    colUsed: "Auslastung",
    colDbSize: "DB-Größe",
    colActiveAtGc: "Aktiv bei GC",
    colArchived: "Archiviert",
    lblHeapUsed: "Heap belegt",
    lblWarning: "Warnung",
    lblCritical: "Kritisch",
    lblGate: "Schutz",
    colNamespace: "Namespace",
    colLookups: "Abfragen",
    colAvg: "Ø",
    colMax: "Max",
    colTimeouts: "Timeouts",
    colMarked: "Markiert",
    colInserted: "Eingefügt",
    colCallsPerDay: "Aufrufe/Tag",
    colCursorUtc: "Cursor UTC",
    lblTotal: "Gesamt",
    lblSessionModel: "Sitzungsmodell",
    lblCustomValues: "Eigene Werte (openclaw.json)",
    lblChatFallback: "Chat-Rückfall: {val}",
    lblAgentDefaultTitle: "{agent} — Standard (*)",
    colTask: "Aufgabe",
    colDimsPresets: "Dimensionen / Profile",
    colLicense: "Lizenz",
    colStatus: "Status",
    lblRuntimeProbe: "Laufzeit-Prüfung",
    lblNonCommercial: "Nicht-kommerziell",
    lblDefaultNewStores: "Standard für neue Speicher",
    lblMigrationId: "Migrations-ID",
    lblProgress: "Fortschritt",
    lblTargetDims: "Ziel-Dimensionen",
    lblTargetFingerprint: "Ziel-Fingerabdruck",
    lblEstimate: "Schätzung",
    colSize: "Größe",
    colLatency6t: "Latenz (6 Threads)",
    colActions: "Aktionen",
    colWorkspace: "Workspace",
    colCommand: "Befehl",
    colPurpose: "Zweck",
    colCapability: "Funktion",
    colSource: "Quelle",
    srcHostRoute: "OpenClaw-Standardroute",
    srcEnvDefault: "Umgebung (Standard)",
    srcNoKeyNeeded: "kein Schlüssel nötig",
    srcPlaintext: "openclaw.json",
    srcEnv: "Umgebungsvariable",
    srcStore: "OpenClaw Secrets",
    srcFile: "Schlüsseldatei",
    srcExec: "Schlüssel-Befehl",
    lblAutoApplyBadge: "Auto-Apply: {mode}",
    lblSkillMeta: "{cat} · {memories} Erinnerungen · Sicherheit {conf} · {date}",
    lblObsidianCounts: "{configured} eingerichtet · {candidates} erkannt.",
    lblModePrefix: "Modus: {mode}",
    pipeModePrefix: "Modus: {mode}",
    pipeAutoJev: "Automatisch (Jev)",
    pipeChunkBoth: "Beides",
    pipeChunkParts: "Nur Teile",
    pipeChunkWhole: "Ganz",
    pipeSkillsDetail: "{pending} ausstehend · {active} aktiv",
    gaugeArchivedShort: "{n} archiviert",
    lblSavedToast: "Gespeichert.",
    lblActionFailedToast: "Aktion fehlgeschlagen.",
    lblClipboardUnavailable: "Zwischenablage nicht verfügbar",
    lblModelsTemperamentSub: "Modelle & Temperament",
    lblAdvancedTag: "Erweitert",
    lblAllOtherAgents: "Alle übrigen Agenten",
    expTitle: "PLUR1BUS-Erlebnis",
    expDesc: "Lege fest, wie viel deine Agenten von sich aus tun. Eine Stufe schaltet ganze Funktionsgruppen ein oder aus, ohne die Einzelschalter zu ändern. Du wählst sie für alle Agenten oder für einen einzelnen.",
    expAppliesNow: "Wirkt sofort: ab dem nächsten Gespräch oder Job, ein Neustart ist nicht nötig.",
    expUnchosenBanner: "Noch keine Stufe gewählt. Alles läuft wie bisher, das entspricht „Alive“; der Recall-Filter läuft mit TypeSafe-Schlüssel auch ohne Stufe. Wähle eine Stufe, um das zu ändern.",
    expScopeGlobal: "Grundstufe (alle Agenten)",
    expScopeDefault: "Agenten ohne eigene Wahl",
    expStateLevel: "Stufe: {level}",
    expStateInherited: "Stufe: {level} (von {source})",
    expSourceDefault: "der Zeile für Agenten ohne eigene Wahl",
    expSourceGlobal: "der Grundstufe",
    expScopeAgentSource: "die eigene Wahl des Agenten",
    expStateCustom: "Eigene Auswahl (nächste Stufe {level}, {n} Abweichungen)",
    expStateUnchosen: "Ungewählt",
    expStateUnchosenSub: "Läuft wie bisher, am nächsten bei {level}.",
    expDeviationsTitle: "Abweichungen ({n})",
    expCostNone: "Ohne Zusatzkosten",
    expCostPerRecall: "Kosten beim Abrufen",
    expCostBackground: "LLM-Aufrufe im Hintergrund",
    expUnmeasured: "{n} ungemessen",
    expUnmeasuredHint: "Ungemessene Funktionen sind noch nicht in Benchmarks geprüft.",
    expRequires: "Voraussetzungen",
    expMet: "vorhanden",
    expNotMet: "fehlt",
    expUnknown: "unbekannt",
    expDecisionTitle: "Decision-Modell wird genutzt für",
    expDecisionHint: "Das Decision-Modell selbst (JEV, lokal oder aus) wählst du getrennt. Ist es aus oder nicht verfügbar, entfallen diese Nutzungen.",
    expChosen: "Gewählt",
    expInheritedMark: "Aktiv",
    expChoose: "Vorschau",
    expPreviewTitle: "Vorschau: {level}",
    expPreviewOn: "Wird eingeschaltet",
    expPreviewOff: "Wird ausgeschaltet",
    expPreviewNoEffect: "Gehört zur Stufe, bleibt aber aus",
    expPreviewNothing: "Keine Funktion ändert sich.",
    expPreviewDecisionOn: "Decision-Modell zusätzlich für",
    expPreviewDecisionOff: "Decision-Modell nicht mehr für",
    expPreviewShadowed: "Diese Wahl ändert vorerst nichts: {source} hat Vorrang ({level}).",
    expPreviewRestart: "Mindestens eine Funktion braucht einen Gateway-Neustart oder eine getrennte Einrichtung, bevor sie läuft.",
    expPreviewAlready: "Diese Stufe ist für die Zeile schon gewählt.",
    expApply: "Stufe übernehmen",
    expReset: "Auswahl entfernen",
    expResetHint: "Entfernt die Zeile; dann gilt die nächsthöhere.",
    expOverviewTitle: "Erlebnis",
    expOverviewManage: "Anpassen",
    expReason_unknown: "weicht von der Stufe ab",
    "expReason_global-off": "ein Einzelschalter ist ausdrücklich aus",
    "expReason_below-level": "gehört nicht zu dieser Stufe",
    "expReason_construction-bound": "braucht einen Gateway-Neustart oder eine getrennte Einrichtung",
    expReason_requires: "braucht {what}",
    expReason_differs: "weicht von der Stufe ab",
  }),
});

export const DECISION_ERRORS = Object.freeze({
  en: Object.freeze({
    size_mismatch: "File size mismatch",
    sha256_mismatch: "SHA-256 verification failed",
    unsafe_redirect: "Unsafe redirect",
    unsafe_archive: "Unsafe archive entry",
    unsafe_artifact: "Unsafe artifact path",
    artifact_invalid: "Missing or corrupted files",
    download_http: "Download server rejected request",
    download_idle_timeout: "60 s idle timeout",
    download_timeout: "Download timeout reached",
    download_failed: "Download or extraction failed",
    state_invalid: "Stored state is invalid",
    health_timeout: "Model server did not become ready",
    runtime_exit: "Model server exited",
    runtime_start_failed: "Could not start model server",
  }),
  de: Object.freeze({
    size_mismatch: "Dateigröße stimmt nicht",
    sha256_mismatch: "SHA-256 stimmt nicht",
    unsafe_redirect: "Unsichere Weiterleitung",
    unsafe_archive: "Unsicherer Archiveintrag",
    unsafe_artifact: "Unsicherer Dateipfad",
    artifact_invalid: "Dateien fehlen oder sind beschädigt",
    download_http: "Downloadserver hat die Anfrage abgelehnt",
    download_idle_timeout: "60 Sekunden ohne Antwort oder Daten",
    download_timeout: "Zeitlimit für den Download erreicht",
    download_failed: "Download oder Entpacken fehlgeschlagen",
    state_invalid: "Gespeicherter Status ist ungültig",
    health_timeout: "Der Modellserver wurde nicht rechtzeitig bereit",
    runtime_exit: "Modellserver beendet",
    runtime_start_failed: "Modellserver konnte nicht gestartet werden",
  }),
});

export function normalizeLang(raw) {
  if (typeof raw !== "string") return "en";
  return /^de\b/i.test(raw.trim()) ? "de" : "en";
}

export function createTranslator(lang = "en") {
  const code = normalizeLang(lang);
  const dict = MESSAGES[code] || MESSAGES.en;
  const t = (key, vars = null) => {
    let text = Object.hasOwn(dict, key) ? dict[key] : (MESSAGES.en[key] ?? key);
    if (vars && typeof vars === "object") {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v ?? ""));
      }
    }
    return text;
  };
  return { lang: code, t };
}

export function formatBytes(value, lang = "en") {
  if (!Number.isSafeInteger(value) || value < 0) return lang === "de" ? "nicht verfügbar" : "unavailable";
  const locale = lang === "de" ? "de-DE" : "en-US";
  if (value < 1000) return `${value.toLocaleString(locale)} B`;
  const units = ["kB", "MB", "GB", "TB"];
  let scaled = value;
  let unit = -1;
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000;
    unit += 1;
  }
  return `${scaled.toLocaleString(locale, { maximumFractionDigits: scaled >= 100 ? 0 : 1 })} ${units[unit]}`;
}

export function formatNumber(value, lang = "en") {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toLocaleString(lang === "de" ? "de-DE" : "en-US");
}

export function formatRelativeAge(timestampMs, nowMs = Date.now(), lang = "en") {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return lang === "de" ? "noch nicht beobachtet" : "not observed yet";
  }
  const seconds = Math.max(0, Math.round((nowMs - timestampMs) / 1000));
  if (seconds < 5) return lang === "de" ? "gerade eben" : "just now";
  if (seconds < 60) return lang === "de" ? `vor ${seconds} s` : `${seconds} s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return lang === "de" ? `vor ${minutes} min` : `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  const remMin = minutes % 60;
  return lang === "de" ? `vor ${hours} h ${remMin} min` : `${hours} h ${remMin} min ago`;
}

export function formatDecisionError(code, lang = "en") {
  const table = DECISION_ERRORS[normalizeLang(lang)] || DECISION_ERRORS.en;
  return Object.hasOwn(table, code) ? table[code] : (lang === "de" ? "Unbekannter Fehler" : "Unknown error");
}

export function statusLabel(state, lang = "en") {
  const { t } = createTranslator(lang);
  const map = {
    ready: "statusReady",
    enabled: "statusEnabled",
    degraded: "statusDegraded",
    disabled: "statusDisabled",
    unavailable: "statusUnavailable",
    failed: "statusFailed",
    running: "statusRunning",
    downloading: "statusDownloading",
    validating: "statusValidating",
    current: "statusCurrent",
    complete: "statusComplete",
    next: "statusNext",
    pending: "statusPending",
    pending_review: "statusPendingReview",
    activation_partial: "statusPartial",
    active: "statusActive",
    configured: "statusConfigured",
    missing: "statusMissing",
    optional: "statusOptional",
    not_required: "statusNotRequired",
    host_route: "statusHostRoute",
    invalid: "statusInvalid",
    interrupted: "statusInterrupted",
    blocked: "statusBlocked",
    not_configured: "statusNotConfigured",
  };
  const key = map[state];
  return key ? t(key) : String(state || "unknown").replaceAll("_", " ");
}

/* --------------------------------------------------------------------------
 * Backend Entity Localization Helpers (EN passthrough / DE full catalog)
 * -------------------------------------------------------------------------- */
export function localizeCard(card, lang = "en") {
  if (!card) return { label: "", purpose: "" };
  if (normalizeLang(lang) === "de" && Object.hasOwn(FEATURE_CARDS_DE, card.id)) {
    return FEATURE_CARDS_DE[card.id];
  }
  return { label: card.label || card.id || "", purpose: card.purpose || "" };
}

export function localizeUnit(unit, lang = "en") {
  if (!unit) return "";
  if (normalizeLang(lang) === "de" && Object.hasOwn(UNITS_DE, unit)) {
    return UNITS_DE[unit];
  }
  return unit;
}

export function localizeSetting(setting, lang = "en") {
  if (!setting) return { label: "", help: "", unit: "" };
  const rawHelp = setting.help || setting.hint || "";
  if (normalizeLang(lang) === "de" && Object.hasOwn(SETTINGS_DE, setting.id)) {
    const entry = SETTINGS_DE[setting.id];
    return {
      label: entry.label || setting.label || setting.id,
      help: entry.help || rawHelp,
      unit: localizeUnit(setting.unit || "", "de"),
    };
  }
  return {
    label: setting.label || setting.id || "",
    help: rawHelp,
    unit: setting.unit || "",
  };
}

export function localizeValueLabel(setting, candidate, lang = "en", t = null) {
  const translate = typeof t === "function" ? t : createTranslator(lang).t;
  const isDe = normalizeLang(lang) === "de";
  const keyStr = String(candidate);
  if (setting?.valueLabels && Object.hasOwn(setting.valueLabels, keyStr)) {
    const enLabel = String(setting.valueLabels[keyStr]);
    if (isDe) {
      if (Object.hasOwn(VALUE_LABELS_DE, enLabel)) return VALUE_LABELS_DE[enLabel];
      if (Object.hasOwn(VALUE_LABELS_DE, keyStr)) return VALUE_LABELS_DE[keyStr];
    }
    return enLabel;
  }
  if (candidate === true) return translate("on");
  if (candidate === false) return translate("off");
  if (isDe && Object.hasOwn(VALUE_LABELS_DE, keyStr)) return VALUE_LABELS_DE[keyStr];
  return keyStr;
}

export function localizeChunkingChoice(choice, lang = "en") {
  if (!choice) return { label: "", detail: "" };
  if (normalizeLang(lang) === "de" && Object.hasOwn(CAPTURE_CHUNKING_DE, choice.id)) {
    return CAPTURE_CHUNKING_DE[choice.id];
  }
  return { label: choice.label || choice.id || "", detail: choice.detail || "" };
}

export function localizeRerankerChoice(choice, lang = "en") {
  if (!choice) return { label: "", detail: "" };
  if (normalizeLang(lang) === "de" && Object.hasOwn(RERANKER_CHOICES_DE, choice.id)) {
    return RERANKER_CHOICES_DE[choice.id];
  }
  return { label: choice.label || choice.id || "", detail: choice.detail || "" };
}

export function localizeEmbeddingProfile(entry, lang = "en") {
  if (!entry) return { familyLabel: "", description: "" };
  if (normalizeLang(lang) === "de") {
    const fam = EMBEDDING_FAMILIES_DE[entry.family];
    if (fam) {
      let desc = fam.description;
      if (entry.recommended && fam.recommendedSuffix) {
        desc = `${desc} ${fam.recommendedSuffix.replace("{d}", String(entry.dimensions ?? ""))}`;
      } else if (entry.defaultForNewStores && fam.defaultSuffix) {
        desc = `${desc} ${fam.defaultSuffix.replace("{d}", String(entry.dimensions ?? ""))}`;
      }
      return { familyLabel: fam.familyLabel, description: desc };
    }
  }
  return {
    familyLabel: entry.familyLabel || entry.family || "Local Embedding",
    description: entry.description || "",
  };
}

export function localizeLlmTask(task, lang = "en") {
  if (!task) return { label: "", cardLabel: "" };
  const isDe = normalizeLang(lang) === "de";
  const label = isDe && Object.hasOwn(LLM_TASKS_DE, task.id)
    ? LLM_TASKS_DE[task.id]
    : (task.label || task.id || "");
  const cardLabel = isDe && task.card && Object.hasOwn(FEATURE_CARDS_DE, task.card)
    ? FEATURE_CARDS_DE[task.card].label
    : (task.card || task.id || "");
  return { label, cardLabel };
}

/**
 * Localized text from a `{de, en}` pair the status projection carries.
 * @param {{de?: string, en?: string}|string|null|undefined} text Bilingual text or plain string.
 * @param {string} [lang] "de" or "en".
 * @returns {string}
 */
export function localizeExperienceText(text, lang = "en") {
  if (typeof text === "string") return text;
  if (!text || typeof text !== "object") return "";
  const preferred = normalizeLang(lang) === "de" ? text.de : text.en;
  return String(preferred || text.en || text.de || "");
}

/**
 * Reason a level feature is not on, as a short phrase.
 * @param {string} code Reason code from the experience projection.
 * @param {string} [lang] "de" or "en".
 * @param {(id: string) => string} [featureName] Resolves a feature id to its name.
 * @returns {string}
 */
export function localizeExperienceReason(code, lang = "en", featureName = (id) => id) {
  const { t } = createTranslator(lang);
  const text = String(code || "");
  if (text.startsWith("requires-")) return t("expReason_requires", { what: featureName(text.slice("requires-".length)) });
  const key = `expReason_${text}`;
  return Object.hasOwn(MESSAGES.en, key) ? t(key) : t("expReason_unknown");
}

export function localizeTemperamentPreset(preset, lang = "en") {
  if (!preset) return { label: "", legend: "" };
  if (normalizeLang(lang) === "de" && Object.hasOwn(TEMPERAMENTS_DE, preset.id)) {
    return TEMPERAMENTS_DE[preset.id];
  }
  return { label: preset.label || preset.id || "", legend: preset.legend || preset.label || "" };
}

export function localizeCredential(key, fallbackLabel, fallbackPurpose, lang = "en") {
  if (normalizeLang(lang) === "de" && Object.hasOwn(CREDENTIALS_DE, key)) {
    return CREDENTIALS_DE[key];
  }
  return { label: fallbackLabel, purpose: fallbackPurpose };
}

export function localizeGatewaySignal(row, lang = "en") {
  if (!row) return "—";
  if (normalizeLang(lang) === "de" && row.id && Object.hasOwn(GATEWAY_SIGNALS_DE, row.id)) {
    return GATEWAY_SIGNALS_DE[row.id];
  }
  return row.label || row.id || "—";
}

export function localizeLlmFailureHint(hint, lang = "en") {
  const key = typeof hint === "string" && hint ? hint : "unknown";
  if (normalizeLang(lang) === "de" && Object.hasOwn(LLM_FAILURE_HINTS_DE, key)) {
    return LLM_FAILURE_HINTS_DE[key];
  }
  return key;
}

export function localizeOpsRuntime(row, lang = "en") {
  if (!row) return { label: "", unit: "" };
  if (normalizeLang(lang) === "de") {
    return {
      label: Object.hasOwn(OPS_RUNTIME_DE, row.key) ? OPS_RUNTIME_DE[row.key] : (row.label || row.key || ""),
      unit: localizeUnit(row.unit || "", "de"),
    };
  }
  return { label: row.label || row.key || "", unit: row.unit || "" };
}

export function localizeObsidianCommand(cmd, lang = "en") {
  if (!cmd) return "";
  if (normalizeLang(lang) === "de" && cmd.id && Object.hasOwn(OBSIDIAN_COMMANDS_DE, cmd.id)) {
    return OBSIDIAN_COMMANDS_DE[cmd.id];
  }
  return cmd.purpose || "";
}

export function localizeReembeddingStep(step, lang = "en") {
  if (!step) return "";
  if (normalizeLang(lang) === "de" && step.id && Object.hasOwn(REEMBEDDING_STEPS_DE, step.id)) {
    return REEMBEDDING_STEPS_DE[step.id];
  }
  return step.label || step.id || "";
}

export function localizeFeatureReason(reason, lang = "en") {
  if (!reason) return "";
  if (normalizeLang(lang) === "de" && Object.hasOwn(FEATURE_REASONS_DE, reason)) {
    return FEATURE_REASONS_DE[reason];
  }
  return reason;
}

export function localizeDependency(dep, lang = "en") {
  if (!dep) return "";
  if (normalizeLang(lang) === "de" && Object.hasOwn(DEPENDENCIES_DE, dep)) {
    return DEPENDENCIES_DE[dep];
  }
  return dep;
}

export function localizePausedHook(hook, lang = "en") {
  if (!hook) return "";
  if (normalizeLang(lang) === "de" && Object.hasOwn(PAUSED_HOOKS_DE, hook)) {
    return PAUSED_HOOKS_DE[hook];
  }
  return hook;
}

export function localizeRpcResult(res, lang = "en") {
  const { t } = createTranslator(lang);
  const code = typeof res?.code === "string" ? res.code : "";
  if (normalizeLang(lang) === "de" && code && Object.hasOwn(RPC_RESULTS_DE, code)) {
    return RPC_RESULTS_DE[code];
  }
  if (typeof res?.message === "string" && res.message) return res.message;
  return res?.ok === true ? t("lblSavedToast") : (code || t("lblActionFailedToast"));
}
