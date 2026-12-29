import {
  existsSync, readFileSync, copyFileSync, mkdirSync, unlinkSync, writeFileSync,
  lstatSync, readdirSync, realpathSync, renameSync, chmodSync, statSync, constants as fsConstants,
} from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, relative, resolve as resolvePath, sep } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Canonical list of files that must be present and byte-identical in the
 * deployed extension directory. Shared by verify-plugin-deploy.mjs and
 * repair-installed-plugin.mjs so both always check the same set.
 *
 * Coverage rule: all direct lib/ imports from index.js plus critical
 * transitive provider modules. If you add a new lib/ import to index.js,
 * add it here. Tests enforce this.
 */
export const DEPLOY_FILES = [
  "lib/providers/embedding-identity.js",
  "lib/supersession-store.js",
  "lib/supersession-scan.js",
  "lib/subject-scope-anchors.js",
  "lib/supersession-recall.js",
  "scripts/supersession-report.mjs",
  "scripts/supersession-backfill.mjs",
  "index.js",
  "openclaw.plugin.json",
  // package.json wurde bis 7.2.1 nur fuer die Versionspruefung GELESEN, aber
  // nie ausgeliefert (es stand in snapshotFiles, nicht in dieser Liste).
  // Folge: die deployte package.json blieb auf dem Stand, den irgendein
  // frueherer Installationsweg hinterlassen hatte — beim 7.2.1-Deploy stand
  // dort 7.1.7, waehrend openclaw.plugin.json korrekt 7.2.1 auswies. Die
  // Laufzeit nimmt zwar das Plugin-Manifest, aber zwei widersprechende
  // Versionsangaben im selben Verzeichnis fuehren jede Diagnose in die Irre.
  "package.json",
  // ── adapter (OpenClaw-only, engine-extraction M1a) ──────────────────────────
  "adapter/openclaw/local-decision-archive.js",
  "adapter/openclaw/local-decision-supervisor.js",
  "adapter/openclaw/local-inference-supervisor.js",
  "adapter/openclaw/register-turn-route.js",
  "adapter/openclaw/register-maintenance-hook.js",
  "adapter/openclaw/register-recall-hook.js",
  "adapter/openclaw/register-recall-prewarm.js",
  "adapter/openclaw/register-instance-api.js",
  "adapter/openclaw/register-local-decision.js",
  "adapter/openclaw/register-local-inference.js",
  "adapter/openclaw/register-reminder-delivery.js",
  "adapter/openclaw/register-reminder-questions.js",
  "adapter/openclaw/proved-turn-principals.js",
  "adapter/openclaw/register-capture-hook.js",
  "adapter/openclaw/capture-transcript-sources.js",
  "adapter/openclaw/register-commands.js",
  "adapter/openclaw/review-questions.js",
  "adapter/openclaw/register-prompt-supplements.js",
  "adapter/openclaw/register-tools.js",
  "adapter/openclaw/register-gateway.js",
  "adapter/openclaw/register-cron.js",
  "adapter/openclaw/register-voice-mode.js",
  "adapter/openclaw/join-recall.js",
  "adapter/openclaw/turn-principal.js",
  "adapter/openclaw/host-probes.js",
  "adapter/openclaw/plugin.js",
  "adapter/openclaw/config-schema.js",
  "adapter/openclaw/obsidian-review-cron-commands.js",
  // ── engine (host-neutral, engine-extraction M1a) ────────────────────────────
  "engine/admin/obsidian.js",
  "engine/capture/capture-turn.js",
  "engine/capture/light-dream-identity.js",
  "engine/capture/post-turn-work.js",
  "engine/capture/reminder-capture.js",
  "engine/capture/turn-replay-guard.js",
  "engine/checkpoint/checkpoint-store.js",
  "engine/commands/command-helpers.js",
  "engine/commands/merge-review.js",
  "engine/commands/morning-review.js",
  "engine/commands/review-buttons.js",
  "engine/commands/plur1bus-command.js",
  "engine/config/engine-config-schema.js",
  "engine/config/engine-config.schema.json",
  "engine/config/live-config.js",
  "engine/create-engine.js",
  "engine/events.js",
  "engine/identity/principal.js",
  "engine/internals.js",
  "engine/jobs/internal-job-bodies.js",
  "engine/jobs/job-ledger.js",
  "engine/jobs/job-registry.js",
  "engine/jobs/job-specs.js",
  "engine/jobs/rem-outcome.js",
  "engine/jobs/run-state-migration.js",
  "engine/knowledge/knowledge-completion.js",
  "engine/knowledge/knowledge-pending.js",
  "engine/lifecycle/close-resources.js",
  "engine/memory-ops/context.js",
  "engine/memory-ops/errors.js",
  "engine/memory-ops/read.js",
  "engine/memory-ops/write.js",
  "engine/memory-ops/shared.js",
  "engine/memory-ops/proposal-store.js",
  "engine/memory-ops/proposals.js",
  "engine/memory-ops/import-digest.js",
  "engine/memory-ops/import-id.js",
  "engine/memory-ops/import-ledger.js",
  "engine/memory-ops/import-lock.js",
  "engine/memory-ops/import.js",
  "engine/memory-ops/rebind-ledger.js",
  "engine/memory-ops/rebind.js",
  "engine/memory-ops/unimport-ledger.js",
  "engine/memory-ops/unimport.js",
  "engine/memory-ops/link-ledger.js",
  "engine/memory-ops/link.js",
  "engine/stores/adopt.js",
  "engine/providers/embedding-service.js",
  "engine/providers/model-readiness.js",
  "engine/providers/legacy-providers.js",
  "engine/providers/runtime-reranker.js",
  "engine/recall/assemble-prompt-context.js",
  "engine/recall/minimal-maintenance.js",
  "engine/recall/namespace-recall.js",
  "engine/recall/neo-prelude.js",
  "engine/recall/recall-params.js",
  "engine/recall/recall-result.js",
  "engine/recall/system-supplement.js",
  "engine/recall/warm-recall-path.js",
  "engine/runtime/constants.js",
  "engine/runtime/debug-log.js",
  "engine/runtime/env-config.js",
  "engine/runtime/llm-calls.js",
  "engine/runtime/semantic-discovery.js",
  "engine/status/status-reporter.js",
  "engine/store/agent-db-pool.js",
  "engine/store/control-health.js",
  "engine/store/fragment-compactor.js",
  "engine/store/lancedb-loader.js",
  "engine/store/memory-db.js",
  "engine/store/schema-version.js",
  "engine/tools/memory-tools.js",
  "engine/tools/model-review.js",
  "engine/tools/memory-expand.js",
  "engine/tools/memory-tool-output.js",
  // ── core runtime ──────────────────────────────────────────────────────────
  "lib/neo-arch.js",
  // 7.20.10: von neo-arch.js importiert (Selbst-Echo im Auto-Recall).
  "lib/query-echo.js",
  "lib/neo-worker-runner.js",
  "lib/neo-worker-runtime.js",
  "lib/abort.js",
  "lib/relevant-memory-context.js",
  "lib/memory-columns.js",
  "lib/memory-merge-safety.js",
  "lib/contradiction-detector.js",
  "lib/recall-pipeline.js",
  "lib/knowledge-lexical.js",
  "lib/recall-keyword-fallback.js",
  "lib/recall-turn-merge.js",
  "lib/chat-route.js",
  "lib/recall-context.js",
  "lib/sensitivity.js",
  "lib/sensitivity-queue.js",
  // 7.20.10: von recall-pipeline.js importiert (Qualitätsgewicht im Auto-Recall).
  "lib/recall-quality.js",
  // 7.20.10: bereinigte Einbettung (Capture, memory_store, Auto-Recall-Anfrage).
  "lib/embedding-text.js",
  "lib/group-speaker-context.js",
  "lib/source-message-id.js",
  "lib/group-safety.js",
  "lib/runtime-scheduler.js",
  "lib/runtime-shutdown.js",
  "lib/local-decision/artifacts.js",
  "lib/local-decision/download.js",
  "lib/local-decision/preparation.js",
  "lib/local-model-generation.js",
  "lib/recall-budget.js",
  "lib/memory-write-lock.js",
  "lib/with-timeout.js",
  "lib/log-redact.js",
  "lib/provider-error.js",
  "lib/private-fs.js",
  "lib/safe-logging.js",
  "lib/llm-call.js",
  "lib/llm-failure.js",
  "lib/llm-router.js",
  "lib/featureModels.js",
  "lib/model-catalog-reconcile.js",
  "lib/jev-recall-filter.js",
  "lib/jevEmotion.js",
  "lib/jevEmotionRuntime.js",
  "lib/speechText.js",
  "lib/speechRegie.js",
  "lib/telegramSpeech.js",
  "scripts/plan-speech.mjs",
  "scripts/telegramTts/README.md",
  "scripts/telegramTts/bernhardine/SKILL.md",
  "scripts/telegramTts/bernhardine/bin/tts-auto.sh",
  "scripts/telegramTts/bernhardine/bin/tts-bilingual.sh",
  "scripts/telegramTts/bernhardine/bin/tts-generate.sh",
  "scripts/telegramTts/bernhardine/bin/tts-manager.sh",
  "scripts/telegramTts/bernhardine/bin/tts-reply.sh",
  "scripts/telegramTts/deploy.py",
  "scripts/telegramTts/elevenlabs-tts.py",
  "scripts/telegramTts/heisenberg/SKILL.md",
  "scripts/telegramTts/heisenberg/bin/tts-auto.sh",
  "scripts/telegramTts/heisenberg/bin/tts-generate.sh",
  "scripts/telegramTts/heisenberg/bin/tts-manager.sh",
  "scripts/telegramTts/heisenberg/bin/tts-reply.sh",
  "scripts/telegramTts/main/SKILL.md",
  "scripts/telegramTts/main/bin/tts-auto.sh",
  "scripts/telegramTts/main/bin/tts-generate.sh",
  "scripts/telegramTts/main/bin/tts-manager.sh",
  "scripts/telegramTts/main/bin/tts-reply.sh",
  "scripts/telegramTts/patch-exec-speech-context.mjs",
  "scripts/telegramTts/speech-bridge.py",
  "scripts/telegramTts/tts-limits.sh",

  "lib/recall-comparison.js",
  "scripts/compare-recall.mjs",
  "lib/feature-definitions.js",
  "lib/dashboard-settings.js",
  "lib/dashboard-operations.js",
  "lib/llm-result-cache.js",
  "lib/runtime-pressure-gate.js",
  "lib/control-plane-health.js",
  "lib/control-plane-storage.js",
  "lib/knowledge-update-budget.js",
  "lib/control-plane-projection.js",
  "lib/health-watch.js",
  "lib/post-turn-detach.js",
  "lib/register-trace.js",
  "lib/llm-warmth.js",
  "lib/memory-maintenance-gate.js",
  "lib/workspace-policy.js",
  "lib/workspace-policy-guard.js",
  // ── memory capture / recall ────────────────────────────────────────────────
  "lib/bounded-cache.js",
  "lib/bounded-operation-queue.js",
  "lib/categorize.js",
  "lib/continuity-gate.js",
  "lib/conversation-reactivation-recall.js",
  "lib/db-adapter.js",
  "lib/embedding-cache.js",
  "lib/epistemic-status.js",
  "lib/epistemic-capture.js",
  "lib/epistemic-cutoff.js",
  "lib/fsync-atomic.js",
  "lib/tombstone-write-guard.js",
  "lib/prompt-memory-fields.js",
  "lib/inject-budget.js",
  "lib/curation-resolve.js",
  "lib/drop-injected-conflicts.js",
  "lib/valid-time.js",
  "lib/event-loop-lag-snapshot.js",
  "lib/explainability.js",
  "lib/feedback-log.js",
  "lib/deferred-dynamics-queue.js",
  "lib/lancedb-optimize.js",
  "lib/process-singleton.js",
  "lib/frontmatter.js",
  "lib/reply-outcome-tracking.js",
  "lib/input-limits.js",
  "lib/memory-context-sanitize.js",
  "lib/memory-doctor.js",
  "lib/memory-dynamics.js",
  "lib/retrieval-booking.js",
  "lib/memory-fact-quality.js",
  "lib/graph-edge-index.js",
  "lib/memory-graph.js",
  "lib/memory-request-context.js",
  "lib/shared-memory.js",
  "lib/shared-memory-migration.js",
  "lib/shared-memory-pool.js",
  "lib/memory-text-contradiction.js",
  "lib/recall-decision-trace.js",
  "lib/recall-phase-timer.js",
  "lib/recall-phase-line.js",
  "lib/retroactive-interference.js",
  "lib/safe-update.js",
  "lib/importance-status.js",
  "lib/store-limits.js",
  "lib/store-receipt.js",
  "lib/memory-chunking.js",
  "lib/encoding-llm.js",
  "lib/score.js",
  "lib/table-scan.js",
  "lib/semantic-input.js",
  "lib/semantic-lens-index.js",
  "lib/semantic-lens-writer.js",
  "lib/sql-safety.js",
  "lib/text-utils.js",
  // ── setup/config contract + temporal (v6.7.0+) ─────────────────────────────
  "lib/session-time.js",
  "lib/setup/config-contract.js",
  "lib/setup/experience-levels.js",
  "lib/setup/experience-onboarding.js",
  "lib/setup/experience-overlay.js",
  "lib/setup/experience-webui.js",
  "lib/setup/feature-profiles.js",
  "lib/setup/feature-cron-native.js",
  "lib/setup/feature-cron-plugin-runtime.js",
  "lib/setup/openclaw-package.js",
  "lib/command-origin.js",
  "lib/setup/skill-default.js",
  "lib/setup/skill-workshop-plugin-runtime.js",
  "lib/setup/skill-workshop-dashboard.js",
  "lib/setup/skill-workshop-host-actions.js",
  "lib/setup/skill-workshop-sync.js",
  "lib/feature-cron-specs.js",
  "lib/feature-cron-decoder.js",
  "lib/setup/feature-cron-plan.js",
  "lib/setup/feature-cron-bootstrap.js",
  "lib/setup/control-ui-plugin-runtime.js",
  "lib/setup/control-ui/icons.js",
  "lib/setup/control-ui/theme.js",
  "lib/setup/control-ui/format.js",
  "lib/setup/control-ui/charts.js",
  "lib/setup/control-ui/views.js",
  "lib/setup/control-ui/client-script.js",
  "lib/setup/control-ui-write.js",
  "lib/setup/control-ui-compaction.js",
  "lib/critical-reply-intent.js",
  "lib/setup/memory-host-runtime.js",
  "lib/setup/workspace-memory-provenance.js",
  "lib/knowledge-pending-prune.js",
  "lib/setup/obsidian-vault-plugin-runtime.js",
  "lib/setup/reembedding-dashboard.js",
  "lib/setup/reembedding-plugin-runtime.js",
  "lib/setup/workspace-policy-plugin-runtime.js",
  "lib/setup/harness-coexistence.js",
  "lib/temporal-context.js",
  "lib/temporal-filter.js",
  "lib/temporal-provenance.js",
  // ── multi-namespace + provider system (v6.7.0) ────────────────────────────
  "lib/multi-namespace-pool.js",
  "lib/directory-capability.js",
  "lib/verified-path-directory.js",
  "lib/namespace-config.js",
  "lib/providers/config-normalize.js",
  "lib/providers/dimension-guard.js",
  "lib/providers/dimensions.js",
  "lib/providers/embedding-local-inference.js",
  "lib/providers/embedding-local-transformers.js",
  "lib/native/sharp-stub.js",
  "lib/native/sharp-unavailable.js",
  "lib/providers/local-transformers-shared-pool.js",
  "lib/peercred.js",
  "lib/providers/scoped-embedding-ipc.js",
  "lib/providers/local-model-artifacts.js",
  "lib/providers/embedding-openai.js",
  "lib/providers/env.js",
  "lib/providers/factory.js",
  "lib/providers/legacy-provider-migration.js",
  "lib/providers/openclaw-memory-embedding-adapters.js",
  "lib/providers/rerank-signal.js",
  "lib/providers/reranker-chained.js",
  "lib/providers/reranker-cohere.js",
  "lib/providers/reranker-local-transformers.js",
  "lib/providers/reranker-remote.js",
  "lib/providers/secret-input.js",
  // ── local model preparation (v7.5.0) ────────────────────────────────────
  "lib/model-preparation/coordinator.js",
  "lib/model-preparation/state-store.js",
  // ── copy-on-write embedding migration (v7.5.0) ───────────────────────────
  "lib/reembedding/confirmation.js",
  "lib/reembedding/coordinator.js",
  "lib/reembedding/copy-driver.js",
  "lib/reembedding/egress-ack.js",
  "lib/reembedding/endpoint-policy.js",
  "lib/reembedding/estimate.js",
  "lib/reembedding/fingerprint.js",
  "lib/reembedding/generation-layout.js",
  "lib/reembedding/lance-backend.js",
  "lib/reembedding/lifecycle.js",
  "lib/reembedding/neo-sidecar.js",
  "lib/neo-vector-space.js",
  "lib/nearest-neighbours.js",
  "lib/embedding-space.js",
  "lib/reembedding/planner.js",
  "lib/reembedding/runtime-config.js",
  "lib/reembedding/runtime-probe.js",
  "lib/reembedding/state-store.js",
  "lib/reembedding/switch-runtime.js",
  "lib/reembedding/targets.js",
  // ── emotion / meta-cognition ──────────────────────────────────────────────
  "lib/emotion.js",
  "lib/emotion-engine.js",
  "lib/emotion-score.js",
  "lib/emotion-blends.js",
  "lib/tier1-lexicon.js",
  "lib/tier2-transformer.js",
  "lib/tier3-llm.js",
  "lib/emotional-state.js",
  "lib/temperament-command.js",
  "lib/i18n.js",
  "lib/meta-cognition.js",
  // ── obsidian / workspace ──────────────────────────────────────────────────
  "lib/interpretation-overlay.js",
  "lib/obsidian-bridge.js",
  "lib/obsidian-control-room.js",
  "lib/obsidian-mutation-policy.js",
  "lib/obsidian-vault-authority.js",
  "lib/obsidian/link-index.js",
  "lib/obsidian/memory-note-writer.js",
  "lib/obsidian/semantic-link-discoverer.js",
  "lib/overlay-commands.js",
  "lib/overlay-generator.js",
  "lib/pattern-surface.js",
  // ── humanization features ──────────────────────────────────────────────────
  "lib/jsonl-utils.js",
  "lib/atomic-file.js",
  "lib/vault-output.js",
  "lib/mood-style-directive.js",
  "lib/review-narrative-lead.js",
  "lib/review-workspace-status.js",
  "lib/post-turn-queue.js",
  "lib/jev-chunk-decider.js",
  "lib/group-reasoning-filter.js",
  "lib/open-threads.js",
  "lib/contradiction-disclosure.js",
  "lib/recall-confidence-framing.js",
  "lib/proactive-governor.js",
  "lib/dream-echo.js",
  "lib/afterthought.js",
  "adapter/openclaw/afterthought-hooks.js",
  "adapter/openclaw/afterthought-host.js",
  "lib/afterthought-reflection.js",
  "dist/control-ui/jev-key/index.js",
  "dist/control-ui/jev-key/app.js",
  "dist/control-ui/jev-key/charts.js",
  "dist/control-ui/jev-key/styles.js",
  "dist/control-ui/jev-key/views.js",
  "dist/control-ui/jev-key/i18n.js",
  "dist/control-ui/jev-key/catalog-de.js",
  "lib/internal-cron-reply.js",
  "lib/job-output.js",
  "lib/time-window.js",
  "lib/persona-voice.js",
  "lib/reaction-directive.js",
  // ── background jobs ────────────────────────────────────────────────────────
  "lib/dreaming/dream-narrative.js",
  "lib/dreaming/light-dream.js",
  "lib/dreaming/rem-dream.js",
  "lib/dreaming/dream-diary.js",
  "lib/dreaming/dreaming-status-provider.js",
  "lib/chat-model.js",
  "lib/conversation-compaction-model.js",
  "lib/agent-temperament.js",
  "lib/episode-watermark.js",
  "lib/episodes.js",
  "lib/jobs/auto-accept-stale-criticals.js",
  "lib/jobs/critical-classifier.js",
  "lib/jobs/daily-consolidation.js",
  "lib/jobs/feedback-analyzer.js",
  "lib/jobs/gc-job.js",
  "lib/jobs/proactive-check.js",
  "lib/jobs/reflection-job.js",
  "lib/jobs/reminder-dispatch.js",
  "lib/jobs/schicht15-tracker.js",
  "lib/jobs/skill-miner.js",
  "lib/jobs/skill-miner/nudge-renderer.js",
  "lib/jobs/skill-miner/proposal-writer.js",
  "lib/jobs/skill-miner/benefit-backfill.js",
  "lib/metrics.js",
  // ── reminders / nudges ────────────────────────────────────────────────────
  "lib/decision-recall-filter.js",
  "lib/decision/answers.js",
  "lib/decision/client.js",
  "lib/decision/config.js",
  "lib/decision/describe.js",
  "lib/decision/endpoint-policy.js",
  "lib/decision/jev-endpoint.js",
  "lib/decision/route.js",
  "lib/decision/settings.js",
  "lib/decision/url-policy.js",
  // ── shared inference instance (7.27.0, option) ─────────────────────────────
  "lib/local-inference/artifacts.js",
  "lib/local-inference/config.js",
  "lib/local-inference/decision-chat-wire.js",
  "lib/local-inference/decision-handle.js",
  "lib/local-inference/endpoint-policy.js",
  "lib/local-inference/probe-adapters.js",
  "lib/local-inference/litert-model-name.js",
  "lib/local-inference/probe.js",
  "lib/local-inference/profiles.js",
  "lib/local-inference/preparation.js",
  "lib/local-inference/queue.js",
  "lib/local-inference/registry.js",
  "lib/local-inference/runtime.js",
  "lib/local-inference/selector.js",
  "lib/local-inference/settings.js",
  "lib/local-inference/view.js",
  "scripts/localInferenceCanary.mjs",
  // ── media space (7.27.0, option; loaded only with a mediaSpace block) ──────
  "lib/media/config.js",
  "lib/media/view.js",
  "lib/media/blob-store.js",
  "lib/media/space.js",
  "engine/store/media-db.js",
  "lib/media/sniff.js",
  "lib/media/transcode.js",
  // ── media space, instance part (B1-2) ──────────────────────────────────────
  "lib/local-inference/media-probe.js",
  "lib/local-inference/media-probe-data.js",
  "lib/providers/embedding-media-inference.js",
  // ── media space, delete and retention (B1-8) ───────────────────────────────
  "lib/media/delete.js",
  // ── media space, intake (B1-6) ─────────────────────────────────────────────
  "engine/capture/media-intake.js",
  "lib/media/queue.js",
  // ── media space, worker and description (B1-7) ─────────────────────────────────
  "engine/jobs/media-embed.js",
  "engine/jobs/media-describe.js",
  "engine/commands/media-command.js",
  "adapter/openclaw/register-media-worker.js",
  "adapter/openclaw/register-media-api.js",
  "lib/media/admin.js",
  "lib/media/reconcile.js",
  "lib/media/reembed.js",
  "lib/media/reembed-runtime.js",
  "lib/media/generation-register.js",
  "lib/media/deleted-since-plan.js",
  "lib/media/active-profile.js",
  "lib/media/reembed-switch.js",
  "lib/media/reembed-tokens.js",
  "lib/media/reembed-status.js",
  // ── media space, managed LiteRT-LM slot and catalog (B1-3) ─────────────────────
  "lib/local-inference/litert-install.js",
  "lib/local-inference/litert-output.js",
  "lib/local-inference/litert/litert-lm-0.20.1-cp312-linux-x86_64.requirements.txt",
  "lib/reminder-decider.js",
  "lib/reminder-delivery.js",
  "lib/reminder-extraction.js",
  "lib/reminder-learning.js",
  "lib/reminder-lifecycle.js",
  "lib/reminder-nudge.js",
  "lib/reminder-parser.js",
  "lib/reminder-pending.js",
  "lib/reminder-relative.js",
  "lib/reminder-store.js",
  "lib/reminder-visibility.js",
  // ── security / ACL / i18n ─────────────────────────────────────────────────
  "lib/acl-middleware.js",
  "lib/security.js",
  // ── Telegram commands ─────────────────────────────────────────────────────
  "lib/telegram-commands/experience-level.js",
  "lib/telegram-commands/feature-toggle.js",
  "lib/telegram-commands/memory-edit.js",
  "lib/telegram-commands/memory-query.js",
  "lib/telegram-commands/skill-commands.js",
  "lib/telegram-commands/speaker-mapping.js",
  "lib/telegram-commands/status-data.js",
  "lib/telegram-commands/status.js",
  "lib/wiki-command.js",
  "scripts/setup-feature-crons.mjs",
  "scripts/run-feature-cron.mjs",
  "scripts/lib/openclaw-cli.mjs",
  "scripts/lib/is-main.mjs",
  "scripts/lib/agent-tables.mjs",
  "scripts/lib/cli-args.mjs",
  "scripts/lib/gateway-process.mjs",
  "scripts/lib/find-deploy-dir.mjs",
  // ── speaker diarization / naming (D1–D4) ───────────────────────────────────
  "lib/speaker-segment-schema.js",
  "lib/speaker-mapping-store.js",
  "lib/speaker-proposer.js",
  "lib/promoted-memory-reindex.js",
  "scripts/embed-promoted-memories.mjs",
  "scripts/migrate-neo-vectors-sidecar.mjs",
  "scripts/build-neo-candidate-index.mjs",
  // ── transitive index.js runtime closure ───────────────────────────────────
  "lib/atomic-json.js",
  "lib/critical-push-classifier.js",
  "lib/critical-push-state.js",
  "lib/critical-review.js",
  "lib/critical-selection.js",
  // 7.16.10: Critical Push mit Telegram-Knöpfen (Text/Callback-Daten und Versand).
  "lib/critical-buttons.js",
  "lib/critical-button-delivery.js",
  // 7.17.0: Persona/Light für Discord-Sprachräume.
  "lib/voice-mode.js",
  "lib/voice-mode-switch.js",
  "lib/tombstone.js",
  "lib/registry-lock.js",
  "lib/optimize-file-lock.js",
  "lib/fetch-with-timeout.js",
  "lib/filter-parser.js",
  "lib/garbage-collector.js",
  "lib/graph-index.js",
  "lib/i18n-dictionary.js",
  "lib/install/soul-patcher.js",
  "lib/job-lock.js",
  "lib/job-rate-limit.js",
  "lib/jobs/conflict-evidence.js",
  "lib/jobs/conflict-resolver.js",
  "lib/jobs/apply-conflict-resolution.js",
  "lib/jobs/consolidation-report.js",
  "lib/jobs/memory-compaction.js",
  "lib/jobs/memory-dynamics-maintenance.js",
  "lib/jobs/skill-miner/evidence-aggregator.js",
  "lib/jobs/skill-miner/candidate-matching.js",
  "lib/jobs/skill-miner/llm-extractor.js",
  "lib/jobs/skill-miner/skill-md-renderer.js",
  "lib/metrics-debounce.js",
  "lib/obsidian-review-authority.js",
  "lib/obsidian-semantic-discovery-flow.js",
  "lib/obsidian-vault-confirmation-flow.js",
  "lib/obsidian/adversarial-deep.js",
  "lib/obsidian/archive-rotation.js",
  "lib/obsidian/bases-generator.js",
  "lib/obsidian/conflict-collector.js",
  "lib/obsidian/conflict-report.js",
  "lib/obsidian/dashboard-generator.js",
  "lib/obsidian/dataview-generator.js",
  "lib/obsidian/evidence-scorer.js",
  "lib/obsidian/frontmatter.js",
  "lib/obsidian/graph-link-writer.js",
  "lib/obsidian/impact-analysis.js",
  "lib/obsidian/link-hygiene.js",
  "lib/obsidian/link-suggestions.js",
  "lib/obsidian/maintenance-deep.js",
  "lib/obsidian/managed-blocks.js",
  "lib/obsidian/memory-explain-builder.js",
  "lib/obsidian/project-hub-builder.js",
  "lib/obsidian/property-normalizer.js",
  "lib/obsidian/provenance-graph.js",
  "lib/obsidian/record-index.js",
  "lib/obsidian/record-schema.js",
  "lib/obsidian/record-writer.js",
  "lib/obsidian/removed-mirrors.js",
  "lib/obsidian/review-targets.js",
  "lib/obsidian/safe-paths.js",
  "lib/obsidian/semantic-conflict-graph.js",
  "lib/obsidian/semantic-duplicate-scan.js",
  "lib/obsidian/tasks-generator.js",
  "lib/obsidian/visible-markdown.js",
  "lib/obsidian/weekly-synthesis.js",
  "lib/pattern-detector-embedding.js",
  "lib/pattern-detector.js",
  "lib/platform.js",
  "lib/windows-acl-parse.js",
  "lib/read-directory-acl.vbs",
  // Not yet imported by index.js (Task 6, PR-02a) — listed early so Task 7's
  // index.js rewrite, which does import it, does not trip the DEPLOY_FILES
  // coverage tests.
  "lib/host-services.js",
  "lib/host-paths.js",
  "lib/host-network.js",
  "lib/host-sdk-loader.js",
  "lib/plugin-meta.js",
  "lib/feature-crons-hint.js",
  "lib/proactive-nudge.js",
  "lib/query-refiner.js",
  "lib/temporal-parser.js",
  // Volltext-Arm im Recall (recall.lexicalArm, Standard aus).
  "lib/recall-lexical-arm.js",
  "lib/recall-adaptive-width.js",
  "lib/fts-index-maintenance.js",
  // ── Operator- und Wartungsskripte ─────────────────────────────────────────
  // Das Paket liefert `scripts/` vollständig aus, das Manifest deckte davon
  // aber nur die vier Laufzeit-nahen Einträge oben ab. Alles andere blieb im
  // Deploy auf dem Stand der letzten Paket-Installation stehen und veraltete
  // still: am 2026-08-11 war `maintain-lancedb.mjs` im Deploy zwei Wochen alt
  // (231 statt 276 Zeilen) und enthielt den 7.2.5-Fix nicht, obwohl das Deploy
  // sich als 7.2.5 auswies. Manifest-Einträge werden nur kopiert und per
  // Prüfsumme verglichen — der Smoke-Test importiert ausschließlich Dateien
  // aus EXPORT_EXPECTATIONS, diese Skripte werden also nicht ausgeführt.
  "scripts/auto-capture-lancedb.mjs",
  "scripts/build-code-index.mjs",
  "lib/code-index/query.js",
  "lib/code-index/schema.js",
  "lib/code-index/ts-source-indexer.js",
  "lib/code-index/workspace-indexer.js",
  "scripts/cleanup-vault-missing-tasks.mjs",
  "scripts/maintain-lancedb.mjs",
  "scripts/migrate-missing-columns.mjs",
  "scripts/migrate-neo-workspace-generations.mjs",
  "scripts/provider-wizard.mjs",
  "scripts/reindex-provider.mjs",
  // 7.20.10: Bestand bereinigt neu einbetten (embeddingTextMode raw → clean-v1).
  "scripts/reembed-clean.mjs",
  "scripts/sensitivity-backfill.mjs",
  // 7.21.5: origin.sessionKey fuer alte Neo-Kandidaten (Host-DBs nur lesend).
  "scripts/neo-origin-backfill.mjs",
  // 7.27.0: KNOWLEDGE.md nach dem Abschneiden wieder angleichen (Operator, Probelauf Standard).
  "scripts/knowledge-align.mjs",
  "scripts/group-speaker-backfill.mjs",
  "scripts/session-key-backfill.mjs",
  "scripts/lib/host-run-keys.mjs",
  "scripts/lib/host-sqlite-snapshot.mjs",
  "scripts/lib/memory-backfill.mjs",
  // Volltextindex fuer recall.lexicalArm einmalig je Agententabelle bauen.
  "scripts/build-fts-index.mjs",
  "scripts/repair-dreaming-cron.mjs",
  "scripts/repair-installed-plugin.mjs",
  "scripts/backfill-manual-core-markers.mjs",
  "scripts/importance-phase1-reset.mjs",
  "scripts/importance-metrics.mjs",
  "scripts/dedupe-memory-ids.mjs",
  "scripts/importance-backfill.mjs",
  "scripts/lint-engine-imports.mjs",
  "scripts/lint-no-api-outside-adapter.mjs",
  "scripts/repair-tombstones.mjs",
  "scripts/reapply-tombstones.mjs",
  "scripts/run-graph-links-once.mjs",
  "scripts/run-semantic-discover-once.mjs",
  "scripts/run-semantic-link-index-phase43c.mjs",
  "scripts/typecheck.mjs",
  "scripts/gen-openclaw-config-schema.mjs",
  "scripts/verify-plugin-deploy.mjs",
  "scripts/verify-workspace-writer.mjs",
  "scripts/lib/deploy-integrity.mjs",
  "scripts/lib/installer-config.mjs",
  "scripts/lib/patch-agents-memory-instructions.mjs",
  "lib/install/agents-patcher.js",
  // HM1 Task 3: store snapshot step (installer update/adoption path).
  "scripts/snapshot-store.mjs",
  "lib/snapshot/store-snapshot.js",
  "lib/snapshot/reapply-tombstones.js",
  "lib/snapshot/repeat-deletions.js",
  "lib/store-location.js",
  // HM1 Task 2: `openclaw plur1bus selftest`.
  "lib/setup/selftest-plugin-runtime.js",
  "lib/selftest/addon-probes.js",
  "lib/selftest/run-selftest.js",
  "lib/selftest/selftest-host.js",
];

const REEXPORT_LINE_RE = /^\s*export\s+(?:\*|\{[^}]*\})\s*(?:as\s+[A-Za-z0-9_$]+\s*)?from\s*["']([^"']+)["']\s*;?\s*$/;
const RELATIVE_IMPORT_RE = /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/g;
const RELATIVE_DYNAMIC_IMPORT_RE = /import\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;

function resolveRelativeModule(fromDir, specifier) {
  const base = resolvePath(fromDir, specifier);
  const candidates = [base, `${base}.js`, `${base}.mjs`, join(base, "index.js")];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/**
 * Returns the deterministic static relative-import closure for an entry file.
 * Paths are repository-relative POSIX strings and may never escape repoDir.
 *
 * @param {string} entryRelativePath
 * @param {string} repoDir
 * @returns {string[]}
 */
export function collectRelativeImports(entryRelativePath, repoDir) {
  const root = resolvePath(repoDir);
  const pending = [entryRelativePath];
  const seen = new Set();

  while (pending.length > 0) {
    const relativePath = pending.shift();
    if (seen.has(relativePath)) continue;
    const absolutePath = resolvePath(root, relativePath);
    if (absolutePath !== root && !absolutePath.startsWith(`${root}${sep}`)) {
      throw new Error(`deploy-integrity import escapes repository: ${relativePath}`);
    }
    if (!existsSync(absolutePath)) {
      throw new Error(`deploy-integrity import is missing: ${relativePath}`);
    }

    seen.add(relativePath);
    const source = readFileSync(absolutePath, "utf8");
    const importMatches = [
      ...source.matchAll(RELATIVE_IMPORT_RE),
      ...source.matchAll(RELATIVE_DYNAMIC_IMPORT_RE),
    ];
    for (const match of importMatches) {
      if (match[1].includes("${")) continue;
      const resolved = resolveRelativeModule(dirname(absolutePath), match[1]);
      if (!resolved) {
        throw new Error(`deploy-integrity cannot resolve ${match[1]} from ${relativePath}`);
      }
      const importedRelative = relative(root, resolved).split(sep).join("/");
      if (!seen.has(importedRelative)) pending.push(importedRelative);
    }
  }

  return [...seen].sort();
}

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function sha256Content(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Detects whether a file is a pure re-export shim (only `export * from "..."`
 * or `export { ... } from "..."` lines, no other code) and whether any of its
 * re-export targets fail to resolve on disk. A re-export shim is only valid
 * relative to the directory tree it was written for (e.g. inside a repo) —
 * copied verbatim into an unrelated deploy directory, its relative target
 * almost always stops resolving. That's the exact failure mode this guards.
 */
export function detectBrokenStub(filePath) {
  const content = readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const targets = [];
  let nonReexportLines = 0;

  for (const line of lines) {
    const match = line.match(REEXPORT_LINE_RE);
    if (match) {
      const spec = match[1];
      const resolved = resolvePath(dirname(filePath), spec);
      targets.push({ spec, resolved, exists: existsSync(resolved) });
    } else {
      nonReexportLines++;
    }
  }

  const isReexportOnly = targets.length > 0 && nonReexportLines === 0;
  const isBroken = isReexportOnly && targets.some((t) => !t.exists);

  return { isReexportOnly, isBroken, targets };
}

/**
 * Validates one deployed file against its repo source-of-truth: existence,
 * not-a-broken-stub, and byte-identical checksum.
 */
export function validateFile({ deployPath, repoPath }) {
  const reasons = [];

  if (!existsSync(deployPath)) {
    return { ok: false, reasons: ["missing-deploy-file"] };
  }

  const stub = detectBrokenStub(deployPath);
  if (stub.isBroken) {
    reasons.push("broken-stub");
  }

  if (repoPath && existsSync(repoPath)) {
    if (sha256(deployPath) !== sha256(repoPath)) {
      reasons.push("checksum-mismatch");
    }
  } else if (repoPath) {
    reasons.push("missing-repo-source");
  }

  return { ok: reasons.length === 0, reasons };
}

/** Copy beside the target and rename: a reader never sees half a file. */
function copyFileAtomically(source, target) {
  const tmpPath = `${target}.plur1bus-repair-${process.pid}`;
  try {
    copyFileSync(source, tmpPath);
    renameSync(tmpPath, target);
  } catch (err) {
    try {
      if (lstatOrNull(tmpPath)) unlinkSync(tmpPath);
    } catch (cleanupErr) {
      err.message = `${err.message}; temp cleanup failed: ${cleanupErr.message}`;
    }
    throw err;
  }
}

/**
 * Copies the repo source over the deployed file. No-op (reports only) in
 * dry-run mode.
 *
 * @param {{deployPath: string, repoPath: string, dryRun?: boolean, copyFile?: Function}} options
 * @returns {{repaired: boolean, dryRun: boolean, reason?: string}}
 */
export function repairFile({ deployPath, repoPath, dryRun = false, copyFile = copyFileAtomically }) {
  if (!existsSync(repoPath)) {
    return { repaired: false, dryRun, reason: "missing-repo-source" };
  }
  if (dryRun) {
    return { repaired: false, dryRun, reason: "dry-run" };
  }
  mkdirSync(dirname(deployPath), { recursive: true });
  copyFile(repoPath, deployPath);
  return { repaired: true, dryRun };
}

function isSameDirectory(left, right) {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false; // a missing directory is reported per file
  }
}

/**
 * Validates a list of repo-relative file paths between a repo directory and
 * a deployed directory. With repair=true, broken/mismatched files are
 * restored from the repo source (skipped entirely in dry-run mode).
 *
 * @param {{deployDir: string, repoDir: string, files: string[], repair?: boolean, dryRun?: boolean, expectedVersion?: string|null, copyFile?: Function, readSourceFile?: Function}} options
 * @returns {{ok: boolean, preflight: object, results: object[]}}
 */
export function validateDeployment({
  deployDir,
  repoDir,
  files,
  repair = false,
  dryRun = false,
  expectedVersion = null,
  copyFile = copyFileAtomically,
  readSourceFile = readFileSync,
}) {
  const preflightReasons = [];
  const missingSources = files.filter((file) => !existsSync(join(repoDir, file)));
  if (missingSources.length > 0) preflightReasons.push("missing-repo-source");

  const packagePath = join(repoDir, "package.json");
  const manifestPath = join(repoDir, "openclaw.plugin.json");
  const isVersionedRepair = files.includes("openclaw.plugin.json") && (repair || Boolean(expectedVersion));
  const hasReleaseMetadata = existsSync(packagePath) && existsSync(manifestPath);
  const snapshotFiles = new Set(files);
  if (isVersionedRepair || hasReleaseMetadata) {
    snapshotFiles.add("package.json");
    snapshotFiles.add("openclaw.plugin.json");
  }
  const sourceBuffers = new Map();
  const sourceDigests = new Map();
  if (missingSources.length === 0 && (!isVersionedRepair || hasReleaseMetadata)) {
    try {
      for (const file of snapshotFiles) {
        const content = readSourceFile(join(repoDir, file));
        const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
        sourceBuffers.set(file, buffer);
        sourceDigests.set(file, sha256Content(buffer));
      }
    } catch {
      preflightReasons.push("source-snapshot-failed");
    }
  }
  let sourceVersion = null;
  if (isVersionedRepair && !hasReleaseMetadata) {
    preflightReasons.push("source-release-metadata-missing");
  } else if (hasReleaseMetadata && sourceBuffers.has("package.json") && sourceBuffers.has("openclaw.plugin.json")) {
    try {
      const packageVersion = JSON.parse(sourceBuffers.get("package.json").toString("utf8"))?.version;
      const manifestVersion = JSON.parse(sourceBuffers.get("openclaw.plugin.json").toString("utf8"))?.version;
      sourceVersion = manifestVersion;
      if (!packageVersion || !manifestVersion || packageVersion !== manifestVersion) {
        preflightReasons.push("source-version-mismatch");
      }
    } catch {
      preflightReasons.push("source-version-invalid");
    }
  }
  if (isVersionedRepair && sourceVersion) {
    let selectedVersion = expectedVersion;
    const deployedManifestPath = join(deployDir, "openclaw.plugin.json");
    if (!selectedVersion && existsSync(deployedManifestPath)) {
      try {
        selectedVersion = JSON.parse(readFileSync(deployedManifestPath, "utf8"))?.version || null;
      } catch {
        preflightReasons.push("deployed-version-invalid");
      }
    }
    if (!selectedVersion) preflightReasons.push("expected-source-version-missing");
    else if (sourceVersion !== selectedVersion) preflightReasons.push("unexpected-source-version");
  }
  const preflight = {
    ok: preflightReasons.length === 0,
    reasons: [...new Set(preflightReasons)],
    missingSources,
  };
  // Per copy only the copied file is hashed again; the whole snapshot is checked
  // before the first and after the last copy. Hashing all of it for every file
  // kept a version update half-installed for many seconds.
  const sourceSnapshotMatches = (only) => {
    try {
      for (const [file, digest] of only ? [[only, sourceDigests.get(only)]] : sourceDigests) {
        const sourcePath = join(repoDir, file);
        if (!existsSync(sourcePath) || sha256(sourcePath) !== digest) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  // A source checked against itself has nothing to restore.
  const mayRepair = repair && preflight.ok && !isSameDirectory(deployDir, repoDir);
  // Only files this run writes: putting back others would undo what someone else changed meanwhile.
  const previousContents = new Map();
  let transactionFailed = false;
  let copyStarted = false;
  const results = files.map((file) => {
    const deployPath = join(deployDir, file);
    const repoPath = join(repoDir, file);
    let { ok, reasons } = validateFile({ deployPath, repoPath });
    let repaired = false;

    if (!ok && mayRepair && !transactionFailed) {
      try {
        if (!dryRun && !sourceSnapshotMatches(copyStarted ? file : undefined)) {
          transactionFailed = true;
          ok = false;
          reasons = ["source-snapshot-changed"];
        } else {
          copyStarted = true;
          if (!dryRun) previousContents.set(file, existsSync(deployPath) ? { content: readFileSync(deployPath), mode: statSync(deployPath).mode & 0o777 } : null);
          const outcome = repairFile({ deployPath, repoPath, dryRun, copyFile });
          repaired = outcome.repaired;
          if (!repaired && !dryRun) {
            transactionFailed = true;
            ok = false;
            reasons = [outcome.reason || "repair-incomplete"];
          } else if (repaired) {
            const revalidated = validateFile({ deployPath, repoPath });
            ok = revalidated.ok;
            reasons = revalidated.reasons;
            if (!ok || !sourceSnapshotMatches(file)) {
              transactionFailed = true;
              ok = false;
              if (revalidated.ok) reasons = ["source-snapshot-changed"];
            }
          }
        }
      } catch {
        transactionFailed = true;
        ok = false;
        repaired = false;
        reasons = ["repair-copy-failed"];
      }
    }

    return { file, ok, reasons, repaired };
  });

  if (mayRepair && !dryRun && !transactionFailed) {
    const finalValidation = files.map((file) => validateFile({
      deployPath: join(deployDir, file),
      repoPath: join(repoDir, file),
    }));
    if (!sourceSnapshotMatches() || finalValidation.some((result) => !result.ok)) {
      transactionFailed = true;
    }
  }

  if (transactionFailed) {
    // The copy may have failed on a full disk. Each file is replaced or left as
    // it is, and one that cannot be put back does not keep the others from it.
    const notRestored = new Set();
    for (const [file, previous] of previousContents) {
      const deployPath = join(deployDir, file);
      try {
        if (previous === null) {
          if (existsSync(deployPath)) unlinkSync(deployPath);
        } else if (!existsSync(deployPath) || !readFileSync(deployPath).equals(previous.content)) {
          writeFileAtomically(deployPath, previous.content, previous.mode);
        }
      } catch {
        notRestored.add(file);
      }
    }
    preflight.ok = false;
    preflight.reasons.push(notRestored.size === 0 ? "repair-transaction-rolled-back" : "repair-rollback-incomplete");
    for (const result of results) {
      if (notRestored.has(result.file)) {
        result.repaired = false;
        result.ok = false;
        result.reasons = ["repair-rollback-failed"];
      } else if (result.repaired) {
        result.repaired = false;
        result.ok = false;
        result.reasons = ["repair-transaction-rolled-back"];
      }
    }
  }

  return { ok: preflight.ok && results.every((r) => r.ok), preflight, results };
}

// ── Packaged auxiliary files (advisory tier) ────────────────────────────────
//
// DEPLOY_FILES is the strict, hand-maintained code contract: a mismatch fails
// the check. Everything else the package ships (CHANGELOG.md, README.md, the
// docs listed in package.json `files`, the emotional-state-injector extension,
// code that index.js does not import) was never compared at all, so a
// v7.20.2 install kept October-era docs and lacked four shipped runbooks/audits
// while every code file matched the tag. The auxiliary tier closes that gap
// without widening what can break a gateway start: it is derived from the
// source checkout's own package.json `files` (so it can never drift from what
// npm ships), refreshed best-effort with an archive before each overwrite,
// never deletes anything, and never changes the check's exit status.

const GLOB_CHARS_RE = /[*?[\]{}!]/;
// npm-packlist excludes these even inside a directory listed in `files`.
const NPM_IGNORED_DIRS = new Set([".git", ".svn", ".hg", "CVS", "node_modules"]);
const NPM_IGNORED_FILE_RE = /^(?:\.DS_Store|\.npmrc|\.npmignore|\.gitignore|npm-debug\.log|\.lock-wscript|\.wafpickle-\d+|\._.*|\..*\.swp|.*\.orig)$/;
// npm always packs these from the package root, `files` or not.
const NPM_ALWAYS_INCLUDED_RE = /^(?:package\.json|readme(?:\.[^/]*)?|licen[cs]e(?:\.[^/]*)?)$/i;
const PYTHON_PACK_DIRS = new Set(["plur1bus-hermes", "plur1bus-controls", "mtplx-embed"]);

function isHermesPackIgnored(rel, entry) {
  // Match the port's nested .npmignore files without excluding similarly
  // named directories in the OpenClaw adapter or engine.
  const [root, component] = rel.split("/", 2);
  if (root === "hermes-dashboard" && component === "tests") return true;
  if (PYTHON_PACK_DIRS.has(root)) {
    return component === "dist" || component === "build"
      || entry.name === "__pycache__" || entry.name === ".pytest_cache"
      || /\.(?:py[cod]|egg-info)$/.test(entry.name);
  }
  if (root === "scripts") return entry.name === "__pycache__" || /\.py[co]$/.test(entry.name);
  return root === "hermes-dashboard" && (entry.name === "__pycache__" || /\.py[cod]$/.test(entry.name));
}

function isInsideDir(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}${sep}`);
}

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function walkPackagedDir(root, relDir, out) {
  for (const entry of readdirSync(join(root, relDir), { withFileTypes: true })) {
    const rel = `${relDir}/${entry.name}`;
    if (isHermesPackIgnored(rel, entry)) continue;
    if (entry.isDirectory()) {
      if (!NPM_IGNORED_DIRS.has(entry.name)) walkPackagedDir(root, rel, out);
    } else if (entry.isFile() && !NPM_IGNORED_FILE_RE.test(entry.name)) {
      out.add(rel);
    }
  }
}

/**
 * Lists the files npm packs for the package at repoDir, derived from its
 * package.json `files` plus npm's always-included root files and `main`.
 * Supports the entry forms this package uses (plain files and directories);
 * glob entries and entries escaping the package are reported, not guessed.
 * Never throws.
 *
 * @param {string} repoDir
 * @returns {{files: string[], errors: string[]}} sorted repo-relative POSIX paths
 */
export function listPackagedFiles(repoDir) {
  const root = resolvePath(repoDir);
  const errors = [];
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    return { files: [], errors: ["package-json-unreadable"] };
  }
  if (!Array.isArray(pkg?.files)) {
    return { files: [], errors: ["package-files-missing"] };
  }

  const out = new Set();
  const entries = [...pkg.files];
  if (typeof pkg.main === "string") entries.push(pkg.main);
  for (const rawEntry of entries) {
    if (typeof rawEntry !== "string" || rawEntry.trim() === "") {
      errors.push("unsupported-files-entry");
      continue;
    }
    const entry = rawEntry.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (GLOB_CHARS_RE.test(entry)) {
      errors.push(`unsupported-files-entry:${rawEntry}`);
      continue;
    }
    const absolute = resolvePath(root, entry);
    if (absolute === root || !isInsideDir(root, absolute)) {
      errors.push(`files-entry-escapes:${rawEntry}`);
      continue;
    }
    const stat = lstatOrNull(absolute);
    if (!stat) continue; // npm silently skips entries that do not exist
    const rel = relative(root, absolute).split(sep).join("/");
    try {
      if (stat.isDirectory()) walkPackagedDir(root, rel, out);
      else if (stat.isFile()) out.add(rel);
    } catch {
      errors.push(`files-entry-unreadable:${rawEntry}`);
    }
  }
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && NPM_ALWAYS_INCLUDED_RE.test(entry.name)) out.add(entry.name);
    }
  } catch {
    errors.push("package-root-unreadable");
  }
  return { files: [...out].sort(), errors };
}

/**
 * Packaged files outside the strict DEPLOY_FILES manifest (docs, changelog,
 * README, auxiliary extensions, code index.js never imports).
 *
 * @param {string} repoDir
 * @param {string[]} [strictFiles]
 * @returns {{files: string[], errors: string[]}}
 */
export function listAuxiliaryPackagedFiles(repoDir, strictFiles = DEPLOY_FILES) {
  const strict = new Set(strictFiles);
  const packaged = listPackagedFiles(repoDir);
  return { files: packaged.files.filter((file) => !strict.has(file)), errors: packaged.errors };
}

/**
 * Archive directory for one repair run: ~/.openclaw-backups/plur1bus-repair-<ts>.
 * Only computes the path; callers create it when they first archive a file.
 *
 * @param {{home?: string, now?: Date}} [options]
 * @returns {string}
 */
export function repairBackupRoot({ home = homedir(), now = new Date() } = {}) {
  // Second resolution (e.g. 20261121T150912Z): runs in the same minute used
  // to share one directory under the old minute-resolution name.
  const ts = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return join(home, ".openclaw-backups", `plur1bus-repair-${ts}`);
}

function nearestExistingRealpath(path) {
  let current = path;
  while (!lstatOrNull(current)) {
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return realpathSync(current);
}

function archiveDeployedFile(deployPath, backupDir, file) {
  const backupRoot = resolvePath(backupDir);
  const target = resolvePath(backupRoot, file);
  if (!isInsideDir(backupRoot, target) || target === backupRoot) throw new Error("backup path escapes");
  mkdirSync(dirname(target), { recursive: true });
  try {
    copyFileSync(deployPath, target, fsConstants.COPYFILE_EXCL);
  } catch (err) {
    if (err?.code !== "EEXIST") throw err;
    // Already archived in this run (e.g. by backupDeployDir): fine only if it
    // is the same content; otherwise this overwrite would lose a version.
    if (sha256(target) !== sha256(deployPath)) throw new Error("backup slot holds different content");
  }
  return target;
}

function writeFileAtomically(deployPath, content, mode) {
  mkdirSync(dirname(deployPath), { recursive: true });
  const tmpPath = `${deployPath}.plur1bus-refresh-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmpPath, content, { flag: "wx", mode });
    chmodSync(tmpPath, mode);
    renameSync(tmpPath, deployPath);
  } catch (err) {
    try {
      if (lstatOrNull(tmpPath)) unlinkSync(tmpPath);
    } catch (cleanupErr) {
      err.message = `${err.message}; temp cleanup failed: ${cleanupErr.message}`;
    }
    throw err;
  }
}

/**
 * Compares packaged auxiliary files between the source checkout and the
 * deployed extension and, with refresh=true, restores stale or missing ones.
 * Advisory: never throws, never deletes, never touches a path outside the
 * given file list or outside deployDir, never writes through a symlink, and
 * archives every existing deployed file into backupDir before overwriting it
 * (no backupDir → stale files are reported, not overwritten).
 *
 * @param {{deployDir: string, repoDir: string, files: string[], refresh?: boolean, dryRun?: boolean, backupDir?: string|null}} options
 * @returns {{ok: boolean, results: Array<{file: string, status: "current"|"stale"|"missing"|"refreshed"|"skipped"|"failed", reason?: string, backupPath?: string}>}}
 */
export function syncAuxiliaryFiles({
  deployDir,
  repoDir,
  files,
  refresh = false,
  dryRun = false,
  backupDir = null,
}) {
  const deployBase = resolvePath(deployDir);
  const repoBase = resolvePath(repoDir);
  let deployReal = null;
  try {
    deployReal = realpathSync(deployBase);
  } catch {
    deployReal = null;
  }
  const mayWrite = refresh && !dryRun;

  const results = files.map((file) => {
    try {
      if (!deployReal) return { file, status: "skipped", reason: "deploy-dir-missing" };
      const deployPath = resolvePath(deployBase, file);
      const repoPath = resolvePath(repoBase, file);
      if (!isInsideDir(deployBase, deployPath) || !isInsideDir(repoBase, repoPath)) {
        return { file, status: "skipped", reason: "path-escapes" };
      }

      const sourceStat = lstatOrNull(repoPath);
      if (!sourceStat) return { file, status: "skipped", reason: "missing-repo-source" };
      if (!sourceStat.isFile()) return { file, status: "skipped", reason: "repo-source-not-regular-file" };

      const deployStat = lstatOrNull(deployPath);
      if (deployStat && !deployStat.isFile()) {
        // Symlink or directory placed by an operator: never write through it.
        return { file, status: "skipped", reason: "deploy-path-not-regular-file" };
      }
      const anchor = nearestExistingRealpath(deployPath);
      if (!anchor || !isInsideDir(deployReal, anchor)) {
        return { file, status: "skipped", reason: "deploy-path-escapes" };
      }

      const content = readFileSync(repoPath);
      const digest = sha256Content(content);
      if (deployStat && sha256(deployPath) === digest) return { file, status: "current" };

      const drift = deployStat ? "stale" : "missing";
      if (!refresh) return { file, status: drift };
      if (dryRun) return { file, status: drift, reason: "dry-run" };

      let backupPath;
      if (deployStat) {
        if (!backupDir) return { file, status: drift, reason: "no-backup-dir" };
        try {
          backupPath = archiveDeployedFile(deployPath, backupDir, file);
        } catch {
          return { file, status: drift, reason: "backup-failed" };
        }
      }

      writeFileAtomically(deployPath, content, statSync(repoPath).mode & 0o777);
      if (sha256(deployPath) !== digest) {
        return { file, status: "failed", reason: "refresh-verify-mismatch", ...(backupPath ? { backupPath } : {}) };
      }
      return { file, status: "refreshed", reason: drift, ...(backupPath ? { backupPath } : {}) };
    } catch {
      return { file, status: "failed", reason: mayWrite ? "refresh-write-failed" : "compare-failed" };
    }
  });

  return {
    ok: results.every((r) => r.status === "current" || r.status === "refreshed"),
    results,
  };
}

/**
 * Human-readable lines for a syncAuxiliaryFiles report: one line per file
 * that is not current, then a summary. Shared by the verify and repair CLIs.
 *
 * @param {{results: Array<{file: string, status: string, reason?: string}>}} report
 * @param {string[]} [listErrors]
 * @returns {string[]}
 */
export function describeAuxiliaryReport(report, listErrors = []) {
  const labels = {
    stale: "STALE",
    missing: "MISSING",
    refreshed: "FIXED",
    skipped: "SKIP",
    failed: "WARN",
  };
  const lines = [];
  for (const note of listErrors) lines.push(`NOTE    package file list: ${note}`);
  for (const r of report.results) {
    if (r.status === "current") continue;
    const label = (labels[r.status] ?? r.status.toUpperCase()).padEnd(7);
    lines.push(`${label} ${r.file}${r.reason ? `  (${r.reason})` : ""}`);
  }
  const current = report.results.filter((r) => r.status === "current").length;
  const refreshed = report.results.filter((r) => r.status === "refreshed").length;
  const total = report.results.length;
  lines.push(`${current}/${total} packaged files current${refreshed ? `, ${refreshed} refreshed` : ""}`
    + " (advisory: never fails the check)");
  return lines;
}

/**
 * Imports each deployed file for real and checks that the expected named
 * exports exist. This is what actually caught the neo-arch.js incident:
 * checksum/stub checks can be fooled by a file that "looks like code" but a
 * real import proves whether the runtime can use it.
 */
export async function smokeTestExports(expectations) {
  const results = [];
  for (const { filePath, exports: expectedExports } of expectations) {
    let mod;
    let importError = false;
    try {
      // A file: URL, not the raw path: a Windows path is no ESM specifier.
      const url = pathToFileURL(filePath);
      url.search = `smokeTest=${Date.now()}-${Math.random()}`;
      mod = await import(url.href);
    } catch {
      importError = true;
    }

    const missing = importError
      ? [...expectedExports]
      : expectedExports.filter((name) => mod[name] === undefined);

    results.push({ filePath, importError, missing, ok: !importError && missing.length === 0 });
  }

  return { ok: results.every((r) => r.ok), results };
}
