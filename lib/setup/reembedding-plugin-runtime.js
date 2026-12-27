/** Native OpenClaw operator surfaces for the copy-on-write re-embedding workflow. */

import { stdin, stdout } from "node:process";

import { parseWholeNumber, validateInput } from "../input-limits.js";
import { redactError, safeWarn } from "../safe-logging.js";
import { loadOpenClawGatewayRuntime } from "./feature-cron-plugin-runtime.js";
import { hasNamedTarget, listReembeddingTargets, resolveReembeddingTarget } from "../reembedding/targets.js";

export const REEMBEDDING_GATEWAY_METHODS = Object.freeze({
  status: "plur1bus.reembedding.status",
  plan: "plur1bus.reembedding.plan",
  apply: "plur1bus.reembedding.apply",
  resume: "plur1bus.reembedding.resume",
  switch: "plur1bus.reembedding.switch",
  rollback: "plur1bus.reembedding.rollback",
  // 7.27.0: registered only when the capability behind them exists (driver, lifecycle, estimator, target catalog).
  list: "plur1bus.reembedding.list",
  estimate: "plur1bus.reembedding.estimate",
  run: "plur1bus.reembedding.run",
  pause: "plur1bus.reembedding.pause",
  validate: "plur1bus.reembedding.validate",
  cancel: "plur1bus.reembedding.cancel",
  discard: "plur1bus.reembedding.discard",
  cleanup: "plur1bus.reembedding.cleanup",
  token: "plur1bus.reembedding.token",
  switchback: "plur1bus.reembedding.switchback",
  // 7.27.0: re-embedding of the Neo candidate vectors (run/pause/skip/status).
  neo: "plur1bus.reembedding.neo",
  // 7.27.0: per-host data-egress acknowledgement for targets with their own address (list: read; the others: admin).
  egress: "plur1bus.reembedding.egress",
  acknowledgeEgress: "plur1bus.reembedding.acknowledgeEgress",
  revokeEgress: "plur1bus.reembedding.revokeEgress",
});
const READ_OPERATIONS = new Set(["status", "list", "egress"]);
/** CLI spellings of the egress verbs. */
const CLI_OPERATION_ALIASES = Object.freeze({ "acknowledge-egress": "acknowledgeEgress", "revoke-egress": "revokeEgress" });
const NAMED_TARGET_FIELDS = Object.freeze(["profile", "provider", "model", "dimensions", "apiKeyEnv", "baseUrl"]);
export const REEMBEDDING_SESSION_ACTION = "reembedding.operation";
export const REEMBEDDING_CLI_COMMAND = "plur1bus-reembedding";

const OPERATION_NAMES = new Set(Object.keys(REEMBEDDING_GATEWAY_METHODS));
const SECRET_FIELD_RE = /^(?:apiKey|token|password|secret|credential|resolvedSecret)$/i;
const MAX_PLAN_STDIN_BYTES = 64 * 1024;

function exactObject(value, required, optional, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`invalid PLUR1BUS reembedding request (${label})`);
  }
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !Object.hasOwn(value, key)) || Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error(`invalid PLUR1BUS reembedding request fields (${label})`);
  }
  return value;
}

function boundedId(value, label = "id") {
  const result = validateInput(value, {
    maxLength: 128,
    name: `reembedding ${label}`,
    required: true,
    allowedPattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  });
  if (!result.ok) throw new Error(`invalid PLUR1BUS ${result.error}`);
  return result.value;
}

function rejectCredentialMaterial(value, seen = new Set()) {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) throw new Error("invalid cyclic PLUR1BUS reembedding request");
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD_RE.test(key)) throw new Error("credential material is not accepted by PLUR1BUS reembedding requests");
    rejectCredentialMaterial(child, seen);
  }
  seen.delete(value);
}

function validateStatus(params) {
  exactObject(params, ["id"], [], "status");
  return Object.freeze({ id: boundedId(params.id) });
}

function validatePlan(params) {
  if (params?.dryRun !== undefined && typeof params.dryRun !== "boolean") {
    throw new Error("invalid PLUR1BUS reembedding request (dryRun)");
  }
  if (hasNamedTarget(params)) {
    // 7.27.0: a target by name (profile or provider/model/...), resolved server-side; no fingerprint by hand.
    exactObject(params, ["id"], ["targetGeneration", "confirmationTtlMs", "space", "dryRun", ...NAMED_TARGET_FIELDS], "plan");
    rejectCredentialMaterial(params);
    return structuredClone(params);
  }
  exactObject(params, ["id", "target"], ["targetGeneration", "confirmationTtlMs", "space", "dryRun"], "plan");
  rejectCredentialMaterial(params);
  return structuredClone(params);
}

function validateEstimate(params) {
  exactObject(params, [], ["probe", "space", ...NAMED_TARGET_FIELDS], "estimate");
  rejectCredentialMaterial(params);
  if (!hasNamedTarget(params)) throw new Error("invalid PLUR1BUS reembedding request (estimate needs a target)");
  if (params.probe !== undefined && typeof params.probe !== "boolean") throw new Error("invalid PLUR1BUS reembedding request (probe)");
  return structuredClone(params);
}

function namedTargetFields(params) {
  return Object.fromEntries(NAMED_TARGET_FIELDS.filter((key) => params[key] !== undefined).map((key) => [key, params[key]]));
}

function validateIdOnly(params, label) {
  exactObject(params, ["id"], [], label);
  return Object.freeze({ id: boundedId(params.id) });
}

function validateCancel(params) {
  exactObject(params, ["id"], ["reason"], "cancel");
  const reason = params.reason === undefined ? "operator" : validateInput(params.reason, { maxLength: 200, name: "reembedding cancel reason", required: true });
  if (reason !== "operator" && !reason.ok) throw new Error(`invalid PLUR1BUS ${reason.error}`);
  return Object.freeze({ id: boundedId(params.id), reason: reason === "operator" ? "operator" : reason.value });
}

function validateCleanup(params) {
  exactObject(params, [], ["graceDays", "apply"], "cleanup");
  const graceDays = params.graceDays === undefined ? 14 : params.graceDays;
  if (!Number.isSafeInteger(graceDays) || graceDays < 0 || graceDays > 3650) throw new Error("invalid PLUR1BUS reembedding grace days");
  if (params.apply !== undefined && typeof params.apply !== "boolean") throw new Error("invalid PLUR1BUS reembedding request (apply)");
  return Object.freeze({ graceDays, apply: params.apply === true });
}

function validateOptionalToken(params, label) {
  exactObject(params, ["id"], ["token"], label);
  if (params.token === undefined) return Object.freeze({ id: boundedId(params.id) });
  return validateConfirmed({ id: params.id, token: params.token }, label);
}

const NEO_ACTIONS = Object.freeze(["status", "run", "pause", "skip"]);

function validateNeo(params) {
  exactObject(params, ["id", "action"], ["token"], "neo");
  if (!NEO_ACTIONS.includes(params.action)) throw new Error("invalid PLUR1BUS reembedding request (neo action)");
  if (params.action === "run") return Object.freeze({ ...validateConfirmed({ id: params.id, token: params.token }, "neo"), action: "run" });
  if (params.token !== undefined) throw new Error("invalid PLUR1BUS reembedding request (neo token)");
  return Object.freeze({ id: boundedId(params.id), action: params.action });
}

function validateEgressRequest(params) {
  exactObject(params, ["baseUrl"], [], "egress");
  const url = validateInput(params.baseUrl, { maxLength: 2048, name: "reembedding egress baseUrl", required: true });
  if (!url.ok) throw new Error(`invalid PLUR1BUS ${url.error}`);
  return Object.freeze({ baseUrl: url.value });
}

function validateSwitchback(params) {
  exactObject(params, ["id", "acknowledgeLostWrites"], [], "switchback");
  if (params.acknowledgeLostWrites !== true) throw new Error("rolling back drops everything written or changed since the switch, deletions are kept; acknowledgement is required (pass --acknowledge-lost-writes)");
  return Object.freeze({ id: boundedId(params.id), acknowledgeLostWrites: true });
}

function summarizeMigration(record) {
  const fp = (side) => (side?.fingerprint ? { provider: side.fingerprint.provider, model: side.fingerprint.model, dimensions: side.fingerprint.dimensions } : null);
  return {
    id: record.id,
    state: record.state,
    space: record.space ?? "text",
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    source: fp(record.source),
    target: fp(record.target),
    rows: Array.isArray(record.source?.tables) ? record.source.tables.reduce((sum, table) => sum + (table.rowCount || 0), 0) : null,
    ...(record.error ? { error: { code: record.error.code ?? null, message: record.error.message ?? null } } : {}),
  };
}

function validateConfirmed(params, label) {
  exactObject(params, ["id", "token"], [], label);
  const token = validateInput(params.token, { maxLength: 512, name: "reembedding confirmation token", required: true });
  if (!token.ok) throw new Error("invalid PLUR1BUS reembedding confirmation token");
  return Object.freeze({ id: boundedId(params.id), token: token.value });
}

function validateRollback(params) {
  exactObject(params, ["completedId", "newMigrationId"], [], "rollback");
  return Object.freeze({
    completedId: boundedId(params.completedId, "completed id"),
    newMigrationId: boundedId(params.newMigrationId, "new migration id"),
  });
}

async function applyAndValidate(coordinator, operation, params) {
  const migration = await coordinator[operation](params);
  // A copy-driver migration is validated by the driver itself; the coordinator refuses it (driver-managed).
  return migration?.state === "validating" && !migration.receipts?.copy
    ? coordinator.validate({ id: params.id })
    : migration;
}

// Only pass the public operation codes to clients. Unrelated provider and OS errors stay generic.
const OPERATION_CODES = new Set([
  "reembedding_catchup_busy", "reembedding_catchup_failed", "reembedding_catchup_stopped", "reembedding_catchup_timeout",
  "reembedding_catchup_too_large", "reembedding_source_changed", "reembedding_writes_pending", "reembedding_multiple_namespaces", "reembedding_duplicate_ids",
  "reembedding_active_conflict", "reembedding_revision_conflict", "reembedding_state_invalid", "source_table_set_changed",
  "source_read_failed", "target_access_failed", "target_damaged", "state_access_failed",
  "budget_exceeded", "neo_sidecar_pending", "neo_sidecar_incomplete", "neo_sidecar_busy", "neo_revert_incomplete",
  "neo_backup_held", "neo_inventory_incomplete", "egress_unacknowledged", "space_not_supported", "target_unknown",
  "migration_not_found", "rollback_requires_acknowledgement", "rollback_generation_missing", "rollback_target_not_active",
  "rollback_deletions_failed", "target_ambiguous", "target_api_key_env_forbidden", "target_api_key_env_invalid", "target_api_key_env_required",
  "target_dimensions_invalid", "target_dimensions_required", "target_endpoint_required", "target_invalid",
  "target_model_required", "target_provider_unsupported", "endpoint_credentials", "endpoint_host", "endpoint_http_public",
  "endpoint_invalid", "endpoint_query", "endpoint_scheme", "egress_audit_failed", "egress_not_required", "egress_url_invalid",
  "neo_dimension_mismatch", "neo_sidecar_adopted", "neo_sidecar_paused", "neo_sidecar_skipped", "neo_sidecar_state",
  "neo_sidecar_target_missing", "rollback_not_allowed", "discard_not_allowed", "discard_active_generation",
  "discard_generation_in_use", "cancel_not_allowed", "invalid_grace", "invalid_token", "invalid_ttl", "reissue_not_allowed",
]);

function responder(handler, logger) {
  return async (request) => {
    try {
      request.respond(true, await handler(request.params));
    } catch (error) {
      safeWarn(logger, "reembedding-operator", error);
      request.respond(false, undefined, {
        code: OPERATION_CODES.has(error?.code) ? error.code : "plur1bus_reembedding_error",
        ...(OPERATION_CODES.has(error?.code) && typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
        message: redactError(error).message,
      });
    }
  };
}

/** Create the closed re-embedding Gateway handler set without registering it. */
export function createReembeddingGatewayHandlers({
  coordinator,
  switchRuntime,
  driver = null,
  lifecycle = null,
  estimate = null,
  neoSidecar = null,
  stateStore = null,
  activeFingerprint = null,
  egress = null,
  logger,
} = {}) {
  for (const name of ["status", "plan", "apply", "resume", "validate"]) {
    if (typeof coordinator?.[name] !== "function") throw new Error(`reembedding coordinator ${name} capability is required`);
  }
  if (typeof switchRuntime?.switchGeneration !== "function" || typeof switchRuntime?.planManualRollback !== "function") {
    throw new Error("reembedding switch runtime is required");
  }
  const planWithTarget = async (params) => {
    const request = validatePlan(params);
    const { dryRun, profile, provider, model, dimensions, apiKeyEnv, baseUrl, ...rest } = request;
    const resolved = hasNamedTarget(request) ? resolveReembeddingTarget(namedTargetFields(request)) : null;
    const planRequest = resolved ? { ...rest, target: resolved.target } : rest;
    const targetInfo = resolved ? { target: { label: resolved.label, kind: resolved.kind, warnings: resolved.warnings } } : {};
    if (dryRun === true) {
      if (typeof coordinator.planPreview !== "function") throw new Error("reembedding dry run is unavailable");
      return { migration: await coordinator.planPreview(planRequest), ...targetInfo, dryRun: true };
    }
    return { migration: await coordinator.plan(planRequest), ...targetInfo };
  };
  const handlers = {
    status: responder(async (params) => {
      const { id } = validateStatus(params);
      const migration = await coordinator.status(id);
      if (!driver || typeof driver.status !== "function") return { migration };
      const live = driver.status(id);
      return { migration, progress: live?.progress ?? null, active: live?.active ?? false };
    }, logger),
    plan: responder(planWithTarget, logger),
    apply: responder(async (params) => ({ migration: await applyAndValidate(coordinator, "apply", validateConfirmed(params, "apply")) }), logger),
    resume: responder(async (params) => ({ migration: await applyAndValidate(coordinator, "resume", validateConfirmed(params, "resume")) }), logger),
    switch: responder(async (params) => ({ migration: await switchRuntime.switchGeneration(validateConfirmed(params, "switch")) }), logger),
    rollback: responder(async (params) => {
      const reverse = await switchRuntime.planManualRollback(validateRollback(params));
      return { migration: await coordinator.plan(reverse) };
    }, logger),
  };
  const targetCatalog = () => listReembeddingTargets({ activeFingerprint: typeof activeFingerprint === "function" ? activeFingerprint() : undefined });
  if (stateStore && typeof stateStore.list === "function") {
    handlers.list = responder(async (params) => {
      exactObject(params ?? {}, [], [], "list");
      const catalog = targetCatalog();
      return {
        space: catalog.space,
        targets: catalog.targets,
        migrations: stateStore.list().map(summarizeMigration),
      };
    }, logger);
  }
  if (typeof estimate === "function") {
    handlers.estimate = responder(async (params) => {
      const request = validateEstimate(params);
      if (request.space !== undefined && request.space !== "text") throw new Error("reembedding space is not enabled yet");
      const resolved = resolveReembeddingTarget(namedTargetFields(request));
      const result = await estimate({ target: resolved.target, probe: request.probe === true });
      return { estimate: result, target: { label: resolved.label, kind: resolved.kind, warnings: resolved.warnings } };
    }, logger);
  }
  if (driver && typeof driver.start === "function") {
    handlers.run = responder(async (params) => {
      const { id, token } = validateConfirmed(params, "run");
      const started = await driver.start({ id, token });
      return { migration: await coordinator.status(id), progress: driver.status(id)?.progress ?? null, started };
    }, logger);
    handlers.pause = responder(async (params) => {
      const { id } = validateIdOnly(params, "pause");
      await driver.pause({ id });
      return { migration: await coordinator.status(id), progress: driver.status(id)?.progress ?? null };
    }, logger);
    handlers.validate = responder(async (params) => {
      const { id, token } = validateOptionalToken(params, "validate");
      const record = await coordinator.status(id);
      if (!record) throw new Error("reembedding migration not found");
      if (record.state === "validating" && record.receipts?.copy) {
        // 7.27.0: copy-driver migration stuck in validating (process died): resume with the progress kept.
        if (!token) throw new Error("this migration died during validation; resume it with validate --catch-up (reads the token)");
        await driver.start({ id, token });
        return { migration: await coordinator.status(id), progress: driver.status(id)?.progress ?? null };
      }
      if (record.state === "validating") return { migration: await coordinator.validate({ id }) };
      if (record.state === "ready_to_switch" && token) {
        // Re-open for a catch-up delta, then validate again in the background job.
        await driver.catchUp({ id, token });
        return { migration: await coordinator.status(id), progress: driver.status(id)?.progress ?? null };
      }
      return { migration: record, note: record.state === "ready_to_switch" ? "already validated; pass a token to catch up and validate again" : `nothing to validate in state ${record.state}` };
    }, logger);
  }
  if (lifecycle && typeof lifecycle.cancel === "function") {
    handlers.cancel = responder(async (params) => ({ migration: await lifecycle.cancel(validateCancel(params)) }), logger);
    handlers.discard = responder(async (params) => ({ result: await lifecycle.discard(validateIdOnly(params, "discard")) }), logger);
    handlers.cleanup = responder(async (params) => ({ result: await lifecycle.cleanup(validateCleanup(params)) }), logger);
    handlers.token = responder(async (params) => ({ result: await lifecycle.reissueToken(validateIdOnly(params, "token")) }), logger);
  }
  if (neoSidecar && typeof neoSidecar.start === "function") {
    handlers.neo = responder(async (params) => {
      const request = validateNeo(params);
      if (request.action === "run") await neoSidecar.start({ id: request.id, token: request.token });
      else if (request.action === "pause") await neoSidecar.pause({ id: request.id });
      else if (request.action === "skip") await neoSidecar.skip({ id: request.id });
      return { neo: neoSidecar.status(request.id) };
    }, logger);
  }
  if (egress && typeof egress.acknowledge === "function" && typeof egress.revoke === "function") {
    handlers.egress = responder(async (params) => {
      exactObject(params ?? {}, [], [], "egress");
      return { hosts: egress.list() };
    }, logger);
    handlers.acknowledgeEgress = responder(async (params) => ({ egress: egress.acknowledge(validateEgressRequest(params).baseUrl) }), logger);
    handlers.revokeEgress = responder(async (params) => ({ egress: egress.revoke(validateEgressRequest(params).baseUrl) }), logger);
  }
  if (typeof switchRuntime.rollbackSwitch === "function") {
    handlers.switchback = responder(async (params) => ({ migration: await switchRuntime.rollbackSwitch(validateSwitchback(params)) }), logger);
  }
  return Object.freeze(handlers);
}

/** Read one confirmation token without placing it in argv or echoing terminal input. */
export async function readHiddenConfirmationToken({ input = stdin, output = stdout } = {}) {
  if (!input?.isTTY) {
    let value = "";
    for await (const chunk of input) value += String(chunk);
    const token = value.trim();
    if (!token) throw new Error("reembedding confirmation token is required on stdin");
    return token;
  }
  if (typeof input.setRawMode !== "function") throw new Error("hidden confirmation input is unavailable");
  output.write("Confirmation token: ");
  input.setRawMode(true);
  input.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\n");
      if (error) reject(error); else resolve(value);
    };
    const onData = (chunk) => {
      const text = String(chunk);
      if (text === "\u0003") return finish(new Error("confirmation input cancelled"));
      if (text.includes("\r") || text.includes("\n")) return finish(value ? null : new Error("confirmation token is required"));
      if (text === "\u007f") value = value.slice(0, -1);
      else if (value.length + text.length <= 512) value += text;
    };
    input.on("data", onData);
  });
}

/** Read one bounded JSON plan request from stdin without using process arguments. */
export async function readJsonPlanRequest({ input = stdin } = {}) {
  let document = "";
  let bytes = 0;
  for await (const chunk of input) {
    const text = String(chunk);
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_PLAN_STDIN_BYTES) throw new Error("reembedding plan JSON exceeds the stdin size limit");
    document += text;
  }
  if (!document.trim()) throw new Error("reembedding plan JSON is required on stdin");
  try {
    const parsed = JSON.parse(document);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("plan document must be an object");
    return parsed;
  } catch (cause) {
    const error = new Error("reembedding plan stdin must contain one valid JSON object");
    error.cause = cause;
    throw error;
  }
}

/** One-line progress text for a driver progress object (percent, rows, speed, remaining time). */
export function formatReembeddingProgress(progress) {
  if (!progress) return "no running copy job";
  const parts = [`phase ${progress.phase ?? "?"}`];
  if (Number.isFinite(progress.pass) && progress.pass > 0) parts.push(`pass ${progress.pass}`);
  if (Number.isFinite(progress.percent)) parts.push(`${Math.round(progress.percent)}%`);
  if (Number.isFinite(progress.rowsDone) && Number.isFinite(progress.rowsTotal)) parts.push(`${progress.rowsDone}/${progress.rowsTotal} rows`);
  if (Number.isFinite(progress.rowsPerSec) && progress.rowsPerSec > 0) parts.push(`${Math.round(progress.rowsPerSec * 10) / 10} rows/s`);
  if (Number.isFinite(progress.etaMs) && progress.etaMs > 0) parts.push(`about ${formatDuration(progress.etaMs)} left`);
  if (progress.paused) parts.push("paused");
  return parts.join(", ");
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}min`;
  return `${Math.round(minutes / 6) / 10}h`;
}

const WAIT_STOP_STATES = new Set(["ready_to_switch", "failed", "cancelled", "completed", "rolled_back"]);

/** Execute one thin CLI operation through Gateway requests (a `--wait` run adds read-only status polls). */
export async function executeReembeddingCli({
  operation: requestedOperation,
  id,
  newMigrationId,
  planRequest,
  callGateway,
  readConfirmationToken = readHiddenConfirmationToken,
  write = (chunk) => stdout.write(chunk),
  writeProgress = (chunk) => process.stderr.write(chunk),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  options = {},
} = {}) {
  const operation = CLI_OPERATION_ALIASES[requestedOperation] ?? requestedOperation;
  if (!OPERATION_NAMES.has(operation)) throw new Error("unknown PLUR1BUS reembedding operation");
  if (typeof callGateway !== "function") throw new Error("Gateway RPC capability unavailable");
  // `resume` keeps its legacy single-batch Gateway method for the dashboard; the CLI's resume continues the background job.
  const cliResume = operation === "resume" && options.legacy !== true;
  const method = cliResume ? "run" : operation;
  const call = (name, params, scope = "operator.admin") => callGateway(
    REEMBEDDING_GATEWAY_METHODS[name],
    { timeout: "600000", json: true },
    params,
    { progress: false, scopes: [scope] },
  );
  let params;
  if (operation === "plan") params = validatePlan(options.dryRun === true ? { ...planRequest, dryRun: true } : planRequest);
  else if (operation === "switchback" || (operation === "rollback" && newMigrationId === undefined && options.acknowledgeLostWrites !== undefined)) {
    params = { id: boundedId(id), acknowledgeLostWrites: options.acknowledgeLostWrites === true };
    return finish(await call("switchback", params));
  } else if (operation === "rollback") params = validateRollback({ completedId: id, newMigrationId });
  else if (operation === "status") params = validateStatus({ id });
  else if (operation === "estimate") params = { ...(planRequest ?? {}) };
  else if (operation === "list" || operation === "egress") params = {};
  else if (operation === "acknowledgeEgress" || operation === "revokeEgress") params = validateEgressRequest({ baseUrl: options.baseUrl });
  else if (operation === "cleanup") params = validateCleanup({ ...(options.graceDays !== undefined ? { graceDays: parseWholeNumber(options.graceDays) } : {}), ...(options.apply === true ? { apply: true } : {}) });
  else if (operation === "neo") {
    const action = options.neo ?? "status";
    params = { id: boundedId(id), action };
    if (action === "run") params.token = await readConfirmationToken();
    return finish(await call("neo", params));
  } else if (operation === "pause" || operation === "discard" || operation === "token") params = { id: boundedId(id) };
  else if (operation === "cancel") params = { id: boundedId(id), ...(options.reason ? { reason: options.reason } : {}) };
  else if (operation === "validate") {
    params = { id: boundedId(id) };
    if (options.catchUp === true) params.token = await readConfirmationToken();
  } else params = validateConfirmed({ id, token: await readConfirmationToken() }, method);

  const scope = READ_OPERATIONS.has(operation) ? "operator.read" : "operator.admin";
  let response = await call(method, params, scope);
  if ((operation === "run" || cliResume) && options.wait === true) {
    response = await waitForJob({ call, id: params.id, response, sleep, writeProgress, timeoutMs: options.waitTimeoutMs });
  }
  return finish(response);

  function finish(result) {
    write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }
}

async function waitForJob({ call, id, response, sleep, writeProgress, timeoutMs, pollMs = 2000 }) {
  const startedAt = Date.now();
  let idlePolls = 0;
  let last = response;
  for (;;) {
    const state = last?.migration?.state;
    const progress = last?.progress ?? null;
    writeProgress(`${formatReembeddingProgress(progress)} [${state ?? "unknown"}]\n`);
    if (WAIT_STOP_STATES.has(state) || progress?.paused) return last;
    idlePolls = last?.active === false || (last?.active !== true && progress === null) ? idlePolls + 1 : 0;
    if (idlePolls >= 3) return last;
    if (Number.isFinite(timeoutMs) && Date.now() - startedAt > timeoutMs) return { ...last, waitTimedOut: true };
    await sleep(pollMs);
    last = await call("status", { id }, "operator.read");
  }
}

function generatedMigrationId(now = Date.now) {
  const stamp = new Date(now()).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `reembed-${stamp}`;
}

/** Fields of a by-name target taken from CLI options (undefined when none were given). */
export function namedTargetFromCliOptions(options = {}) {
  const fields = {};
  if (options.targetProfile !== undefined) fields.profile = options.targetProfile;
  if (options.provider !== undefined) fields.provider = options.provider;
  if (options.model !== undefined) fields.model = options.model;
  if (options.dimensions !== undefined) fields.dimensions = options.dimensions;
  if (options.apiKeyEnv !== undefined) fields.apiKeyEnv = options.apiKeyEnv;
  if (options.baseUrl !== undefined) fields.baseUrl = options.baseUrl;
  return Object.keys(fields).length ? fields : null;
}

/** Register OpenClaw RPC, typed-action, and CLI re-embedding surfaces exactly once. */
export function registerReembeddingRuntime({
  api,
  coordinator,
  switchRuntime,
  driver = null,
  lifecycle = null,
  estimate = null,
  neoSidecar = null,
  stateStore = null,
  activeFingerprint = null,
  egress = null,
  loadGatewayRuntime = loadOpenClawGatewayRuntime,
  readConfirmationToken = readHiddenConfirmationToken,
  readPlanRequest = readJsonPlanRequest,
  write,
  now = Date.now,
} = {}) {
  if (typeof api?.registerGatewayMethod !== "function" || typeof api?.registerCli !== "function") {
    throw new Error("OpenClaw Gateway and CLI capabilities are required for reembedding");
  }
  const handlers = createReembeddingGatewayHandlers({
    coordinator, switchRuntime, driver, lifecycle, estimate, neoSidecar, stateStore, activeFingerprint, egress, logger: api.logger,
  });
  for (const [operation, method] of Object.entries(REEMBEDDING_GATEWAY_METHODS)) {
    if (!handlers[operation]) continue;
    api.registerGatewayMethod(method, handlers[operation], {
      scope: READ_OPERATIONS.has(operation) ? "operator.read" : "operator.admin",
    });
  }
  const sessionOperations = Object.keys(handlers).filter((operation) => !READ_OPERATIONS.has(operation));
  const registerSessionAction = api.session?.controls?.registerSessionAction;
  if (typeof registerSessionAction === "function") {
    registerSessionAction({
      id: REEMBEDDING_SESSION_ACTION,
      description: "Run a confirmed PLUR1BUS re-embedding control operation",
      requiredScopes: ["operator.admin"],
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["operation", "request"],
        properties: {
          operation: { type: "string", enum: sessionOperations },
          request: { type: "object" },
        },
      },
      handler: async ({ payload }) => {
        try {
          exactObject(payload, ["operation", "request"], [], "session action");
          if (!sessionOperations.includes(payload.operation)) throw new Error("invalid reembedding action operation");
          let result;
          await handlers[payload.operation]({
            params: payload.request,
            respond: (ok, value, error) => {
              result = ok ? { result: value } : {
                ok: false, error: error.message, code: error.code,
                ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
              };
            },
          });
          return result;
        } catch (error) {
          return { ok: false, code: "plur1bus_reembedding_error", error: redactError(error).message };
        }
      },
    });
  }
  api.registerCli(({ program }) => {
    program.command(REEMBEDDING_CLI_COMMAND)
      .description("Run the PLUR1BUS copy-on-write re-embedding workflow")
      .argument("<operation>", "list, estimate, plan, run, pause, resume, validate, cancel, discard, rollback, status, token, cleanup, neo, apply, switch, switchback (needs --acknowledge-lost-writes), egress, acknowledge-egress or revoke-egress (both need --base-url)")
      .option("--id <id>", "migration id")
      .option("--new-id <id>", "new reverse migration id (rollback as a reverse copy)")
      .option("--target-profile <id>", "target profile from `list` (for example embeddinggemma-2-768)")
      .option("--provider <name>", "target provider: local-transformers, openai or openai-compatible")
      .option("--model <name>", "target model")
      .option("--dimensions <n>", "target dimensions")
      .option("--api-key-env <name>", "environment variable that holds the target API key")
      .option("--base-url <url>", "own embedding endpoint (https, or http on a private network)")
      .option("--dry-run", "plan: compute the plan without saving it")
      .option("--probe", "estimate: embed 16 rows with the target to measure speed (can cost a few tokens)")
      .option("--wait", "run: stay and print progress until the job stops")
      .option("--catch-up", "validate: reopen a ready migration for a catch-up delta (reads the token)")
      .option("--acknowledge-lost-writes", "rollback: switch back to the previous generation and drop everything written or changed since the switch (deletions are kept)")
      .option("--reason <text>", "cancel: reason")
      .option("--grace-days <n>", "cleanup: days an unused generation is kept")
      .option("--apply", "cleanup: really delete (default is a dry run)")
      .option("--neo <action>", "neo: run, pause, skip or status of the Neo candidate vectors")
      .option("--legacy", "resume: use the single-batch resume instead of the background job")
      .action(async (operation, options) => {
        const gatewayRuntime = await loadGatewayRuntime();
        const named = namedTargetFromCliOptions(options);
        let planRequest;
        if (operation === "plan") {
          planRequest = named
            ? { id: options.id ?? generatedMigrationId(now), ...named, ...(options.dryRun ? { dryRun: true } : {}) }
            : await readPlanRequest?.();
        } else if (operation === "estimate") {
          planRequest = { ...(named ?? {}), ...(options.probe ? { probe: true } : {}) };
        }
        await executeReembeddingCli({
          operation,
          id: options.id,
          newMigrationId: options.newId,
          planRequest,
          callGateway: gatewayRuntime.callGatewayFromCli,
          readConfirmationToken,
          options: { ...options, waitTimeoutMs: undefined },
          ...(write ? { write } : {}),
        });
      });
  }, {
    descriptors: [{
      name: REEMBEDDING_CLI_COMMAND,
      description: "Run the PLUR1BUS copy-on-write re-embedding workflow",
      hasSubcommands: false,
      machineOutput: () => true,
    }],
  });
  return handlers;
}
