/**
 * PLUR1BUS OpenClaw Control UI runtime: HTTP route handler + Gateway RPCs.
 *
 * All OpenClaw `api.` references stay strictly inside this module; SSR markup,
 * styling, icons, formatting, and progressive client script live under
 * `lib/setup/control-ui/`.
 */

import { randomBytes } from "node:crypto";

import {
  CONTROL_UI_ACTION_FIELD,
  CONTROL_UI_FORM_TOKEN_FIELD,
  DECISION_ADMIN_ACTIONS,
  INSTANCE_ADMIN_ACTIONS,
  EMBEDDING_PREPARATION_CATALOG,
  SKILL_DEFAULT_DISMISS_ACTION,
  REEMBEDDING_ACTIONS,
  RERANKER_CHOICES,
  controlActionTier,
  readFormBody,
  isRefusalCode,
  writeResultText,
} from "./control-ui-write.js";
import { describeDashboardSettingsCatalog } from "../dashboard-settings.js";
import { FEATURE_CARD_DEFINITIONS } from "../control-plane-projection.js";
import {
  CONTROL_UI_PATH,
  EDIT_CELL_RE,
  VIEW_AGENT_RE,
  VIEW_TAB_RE,
} from "./control-ui/format.js";
import { renderProjection } from "./control-ui/views.js";
import { renderSubmitScript } from "./control-ui/client-script.js";

export { CONTROL_UI_PATH };
export const CONTROL_UI_GATEWAY_METHOD = "plur1bus.control.status";
export const CONTROL_UI_ACTION_METHOD = "plur1bus.control.action";
export const CONTROL_UI_ADMIN_ACTION_METHOD = "plur1bus.control.adminAction";
/** 7.27.0 (S-5): dismiss the skill-default banner; registered in every write mode (it changes no config). */
export const CONTROL_UI_SKILL_NOTICE_METHOD = "plur1bus.control.dismissSkillNotice";
export const CONTROL_UI_JEV_KEY_METHOD = "plur1bus.control.jevKey";

// Standard operator.write actions reachable via `plur1bus.control.action`.
// Re-embedding operations require `operator.admin` parity with
// `reembedding-plugin-runtime.js` and MUST NEVER be listed here.
const CONTROL_UI_ACTION_ALLOWLIST = Object.freeze(new Set([
  "reranker.set",
  "setting.set",
  "capture.chunking",
  "capture.jevKey.save",
  "capture.jevKey.remove",
  "feature.model",
  "chat.model",
  "compaction.model",
  "temperament.set",
  "knowledge.budget",
  "experience.set",
  "embedding.profile",
  "compaction.start",
  "skill.approve",
  "skill.reject",
  "skill.retire",
  "skill.sync",
  "skill.restoreApprove",
  "skill.draft.apply",
  "skill.draft.discard",
  "reminderDecision.download",
  "reminderDecision.switch",
  "reminderDecision.remove",
  "reminderDecision.restart",
]));

// Admin-tier mutations require `operator.admin` scope parity with
// `lib/setup/reembedding-plugin-runtime.js` and are exposed exclusively via
// `plur1bus.control.adminAction` ({ scope: "operator.admin" }) in mode "all":
// the re-embedding steps, the decision model's custom address, key reference
// and egress acknowledgement (DECISION_ADMIN_ACTIONS), plus `setting.set` and `reranker.set` when
// `controlActionTier` classifies the request as admin (a guarded setting, a
// custom remote reranker), and always `skill.approve` / `skill.reject` / `skill.retire`. The same classifier makes the operator.write RPC
// and the HTTP form path refuse those requests, so the lists cannot drift.
const CONTROL_UI_ADMIN_ACTION_ALLOWLIST = Object.freeze(new Set([
  ...REEMBEDDING_ACTIONS,
  ...DECISION_ADMIN_ACTIONS,
  // 7.27.0: the shared inference instance (endpoints, purposes, local slots); admin tier only.
  ...INSTANCE_ADMIN_ACTIONS,
  "setting.set",
  "reranker.set",
  "skill.approve",
  "skill.reject",
  "skill.retire",
  "skill.restoreApprove",
  "skill.draft.apply",
  "skill.draft.discard",
  "skill.default.apply",
]));

const FORBIDDEN_KEYS = Object.freeze(new Set(["__proto__", "prototype", "constructor"]));
const PAYLOAD_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_PAYLOAD_KEYS = 16;
const MAX_PAYLOAD_STRING_LENGTH = 1024;

function setHeaders(response, contentType = "text/html; charset=utf-8", { allowForms = false, nonce = "", connectSrc = "" } = {}) {
  response.setHeader("cache-control", "no-store, max-age=0");
  response.setHeader("content-type", contentType);
  // form-action stays 'none' while the tab is read-only, so a page that cannot
  // change anything also cannot be made to post anywhere. The host embeds the
  // tab in an iframe sandboxed with allow-scripts only, which blocks native
  // form submission; a writable page therefore carries one nonce-bound script
  // that posts the form with fetch, and connect-src names exactly this host.
  const scriptSrc = nonce ? `script-src 'nonce-${nonce}'; ` : "";
  const connect = connectSrc ? `connect-src ${connectSrc}; ` : "";
  response.setHeader(
    "content-security-policy",
    `default-src 'none'; style-src 'unsafe-inline'; ${scriptSrc}${connect}frame-ancestors 'self'; base-uri 'none'; form-action ${allowForms ? "'self'" : "'none'"}`,
  );
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "SAMEORIGIN");
}

function connectSourcesFor(request) {
  const host = request?.headers?.host;
  if (typeof host !== "string" || !/^[A-Za-z0-9.\-]+(?::\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](?::\d{1,5})?$/.test(host)) return "";
  return `http://${host} https://${host}`;
}

function queryOf(url) {
  const query = String(url || "").split("?")[1];
  return new URLSearchParams(query && query.length <= 4096 ? query : "");
}

function resultFromUrl(url) {
  const query = queryOf(url);
  const value = query.get("result");
  return typeof value === "string" && /^[a-z_]{1,40}$/.test(value) ? { result: value, refused: query.get("refused") === "1" } : null;
}

function viewFromUrl(url) {
  const query = queryOf(url);
  const agent = query.get("agent");
  const tab = query.get("tab");
  return {
    agent: typeof agent === "string" && VIEW_AGENT_RE.test(agent) ? agent : "",
    tab: typeof tab === "string" && VIEW_TAB_RE.test(tab) ? tab : "",
  };
}

function editFromUrl(url) {
  const value = queryOf(url).get("edit");
  return typeof value === "string" && EDIT_CELL_RE.test(value) ? value : "";
}

function resolveRerankerKeys(write) {
  if (typeof write?.rerankerKeyStatus === "function") {
    const map = write.rerankerKeyStatus();
    if (map && typeof map === "object") {
      return {
        cohere: map.cohere === true,
        jina: map.jina === true,
        voyage: map.voyage === true,
        remote: map.remote !== false,
        ...(typeof map.storedKey === "string" ? { storedKey: map.storedKey } : {}),
      };
    }
  }
  const hasFn = typeof write?.rerankerKeyConfigured === "function";
  return {
    cohere: hasFn ? write.rerankerKeyConfigured("cohere") === true : false,
    jina: hasFn ? write.rerankerKeyConfigured("jina") === true : false,
    voyage: hasFn ? write.rerankerKeyConfigured("voyage") === true : false,
    remote: true,
  };
}

function buildControlUiMetadata({ mode, write, migrationId = null }) {
  const rerankerKeys = resolveRerankerKeys(write);
  const reembeddingConfirmed = typeof write?.hasReembeddingConfirmation === "function"
    ? Boolean(migrationId && write.hasReembeddingConfirmation(migrationId))
    : null;
  const compaction = mode === "all" && typeof write?.compactionStatus === "function"
    ? write.compactionStatus()
    : null;
  // 7.27.0: null without the copy driver, lifecycle or estimator; the card then keeps its 7.26 shape.
  const reembedding = mode === "all" && typeof write?.reembeddingUi === "function"
    ? write.reembeddingUi(migrationId)
    : null;
  return {
    writeMode: mode,
    compaction,
    reembedding,
    rerankerKeys,
    reembeddingConfirmed,
    settingsCatalog: describeDashboardSettingsCatalog(),
    featureCards: FEATURE_CARD_DEFINITIONS.map((card) => ({
      id: card.id,
      label: card.label,
      feature: card.feature ?? null,
      category: card.category || "runtime",
      purpose: card.purpose || "",
      dependencies: Array.isArray(card.dependencies) ? [...card.dependencies] : [],
    })),
    rerankerChoices: RERANKER_CHOICES.map((choice) => ({
      id: choice.id,
      label: choice.label,
      detail: choice.detail,
      provider: choice.provider,
      model: choice.model ?? null,
      defaultModel: choice.defaultModel ?? null,
      defaultEnv: choice.defaultEnv ?? null,
      revision: choice.revision ?? null,
      needsKey: choice.needsKey === true,
      needsBaseUrl: choice.needsBaseUrl === true,
    })),
    embeddingProfiles: EMBEDDING_PREPARATION_CATALOG.map((entry) => ({ ...entry })),
  };
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateStatusParams(params) {
  if (params === undefined) return;
  if (!isPlainObject(params) || Object.getOwnPropertyNames(params).length !== 0) {
    throw new Error("invalid PLUR1BUS control status request");
  }
}

function validateActionParams(params, allowlist) {
  if (!isPlainObject(params)) return { ok: false, code: "denied_value" };
  const keys = Object.getOwnPropertyNames(params);
  if (keys.length === 0 || keys.length > 2) return { ok: false, code: "denied_value" };
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key) || (key !== "action" && key !== "payload")) {
      return { ok: false, code: "denied_value" };
    }
  }
  if (typeof params.action !== "string" || !params.action) {
    return { ok: false, code: "denied_value" };
  }
  if (!allowlist.has(params.action)) {
    return { ok: false, code: "denied_action" };
  }
  const form = new URLSearchParams();
  if (Object.hasOwn(params, "payload") && params.payload !== undefined) {
    if (!isPlainObject(params.payload)) return { ok: false, code: "denied_value" };
    const payloadKeys = Object.getOwnPropertyNames(params.payload);
    if (payloadKeys.length > MAX_PAYLOAD_KEYS) return { ok: false, code: "denied_value" };
    for (const key of payloadKeys) {
      if (FORBIDDEN_KEYS.has(key) || !PAYLOAD_KEY_RE.test(key)) {
        return { ok: false, code: "denied_value" };
      }
      const val = params.payload[key];
      if (typeof val === "string") {
        if (val.length > MAX_PAYLOAD_STRING_LENGTH) return { ok: false, code: "denied_value" };
        form.set(key, val);
      } else if (typeof val === "number") {
        if (!Number.isFinite(val)) return { ok: false, code: "denied_value" };
        form.set(key, String(val));
      } else if (typeof val === "boolean") {
        form.set(key, key === "accept_license" && val === true ? "yes" : String(val));
      } else {
        return { ok: false, code: "denied_value" };
      }
    }
  }
  return { ok: true, action: params.action, form };
}

/**
 * Same-site check for a state-changing POST. A browser always sends Origin on
 * a cross-origin POST, so a foreign Origin is refused; the host compares host
 * and port only because TLS may end in front of the gateway. `Origin: null` is
 * accepted: the host embeds this tab in an iframe sandboxed without
 * allow-same-origin, whose fetch carries exactly that header, and a foreign
 * sandboxed frame looks the same. The single-use form token (which a foreign
 * page cannot read) is what binds the request; this check removes the plain
 * cross-site form post. Without Origin the request is a non-browser client,
 * unless Sec-Fetch-Site says cross-site.
 * @param {object} request Incoming request.
 * @returns {boolean}
 */
function isSameSitePost(request) {
  const headers = request?.headers || {};
  const origin = typeof headers.origin === "string" ? headers.origin.trim() : "";
  const site = typeof headers["sec-fetch-site"] === "string" ? headers["sec-fetch-site"].trim().toLowerCase() : "";
  // The browser sets Sec-Fetch-Site itself; a page cannot forge it. A reverse
  // proxy that rewrites Host must not lock out the page's own forms.
  if (origin === "null") return true;
  if (site === "same-origin") return true;
  if (site === "cross-site" || site === "same-site") return false;
  if (origin && origin !== "null") {
    const own = [headers.host, headers["x-forwarded-host"]]
      .map((value) => (typeof value === "string" ? value.split(",")[0].trim().toLowerCase() : ""))
      .filter(Boolean);
    try {
      return own.includes(new URL(origin).host.toLowerCase());
    } catch {
      return false;
    }
  }
  if (origin === "null") return true;
  return site !== "cross-site";
}

/**
 * Create the status page handler.
 *
 * Without a write surface this stays strictly read-only: GET and HEAD only.
 * With one, a same-site POST with a single-use token applies a single action at
 * the operator.write tier; a GET never changes anything, and admin-tier actions
 * (see `controlActionTier`) are refused here.
 */
export function createControlUiHttpHandler({ getProjection, now = Date.now, write = null } = {}) {
  if (typeof getProjection !== "function") throw new Error("PLUR1BUS control projection is required");
  if (typeof now !== "function") throw new Error("PLUR1BUS control clock is required");
  const mode = write?.mode === "reranker" || write?.mode === "all" ? write.mode : "off";
  const writable = mode !== "off";
  if (writable && (typeof write?.tokens?.issue !== "function" || typeof write?.applyAction !== "function")) {
    throw new Error("PLUR1BUS control write surface is incomplete");
  }

  let pendingResult = null;
  const PENDING_RESULT_TTL_MS = 90_000;
  const takePendingResult = () => {
    if (!pendingResult) return null;
    const { at, ...result } = pendingResult;
    pendingResult = null;
    return now() - at <= PENDING_RESULT_TTL_MS ? result : null;
  };

  const renderPage = async (request, response, result) => {
    const projection = await getProjection({ surface: "http" });
    const nonce = writable ? randomBytes(18).toString("base64url") : "";
    const rerankerKeys = writable ? resolveRerankerKeys(write) : null;
    const migrationId = projection?.reembeddingWorkflow?.migration?.id || null;
    const reembeddingConfirmed = writable && typeof write?.hasReembeddingConfirmation === "function"
      ? Boolean(migrationId && write.hasReembeddingConfirmation(migrationId))
      : null;
    const body = renderProjection(
      projection,
      now(),
      writable
        ? {
            mode,
            token: write.tokens.issue(),
            ...(result || takePendingResult()),
            keyConfigured: rerankerKeys?.cohere === true,
            rerankerKeys,
            reembeddingConfirmed,
            edit: editFromUrl(request?.url),
            compaction: typeof write.compactionStatus === "function" ? write.compactionStatus() : null,
            reembedding: mode === "all" && typeof write.reembeddingUi === "function" ? write.reembeddingUi(migrationId) : null,
            embeddingProfiles: EMBEDDING_PREPARATION_CATALOG,
            nonce,
          }
        : null,
      viewFromUrl(request?.url),
      renderSubmitScript,
    );
    response.statusCode = 200;
    setHeaders(response, "text/html; charset=utf-8", {
      allowForms: writable,
      nonce,
      connectSrc: writable ? connectSourcesFor(request) : "",
    });
    response.end(request.method === "HEAD" ? "" : body);
  };

  // The HTTP route authenticates with the gateway only; no scope reaches this
  // handler. The form path therefore runs at the operator.write tier and every
  // admin-tier request is refused here and again in the write layer.
  const applyForm = async (form, response) => {
    let ok = false;
    let code = "denied_token";
    if (write.tokens.consume(form.get(CONTROL_UI_FORM_TOKEN_FIELD))) {
      const action = form.get(CONTROL_UI_ACTION_FIELD);
      ({ ok, code } = controlActionTier(action, form) === "admin"
        ? { ok: false, code: "denied_action" }
        : await write.applyAction({ action, form, mode, access: "write" }));
    }
    if (form.get("via") === "fetch") {
      pendingResult = { result: code, refused: ok !== true, at: now() };
      response.statusCode = 204;
      setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
      response.end("");
      return;
    }
    response.statusCode = 303;
    response.setHeader("location", `${CONTROL_UI_PATH}?result=${encodeURIComponent(code)}${ok || isRefusalCode(code) ? "" : "&refused=1"}`);
    setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
    response.end("");
  };

  return async (request, response) => {
    const method = request?.method;
    if (method === "POST" && writable) {
      if (!isSameSitePost(request)) {
        response.statusCode = 403;
        setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
        response.end("Cross-origin PLUR1BUS control request refused");
        return true;
      }
      try {
        await applyForm(await readFormBody(request), response);
      } catch {
        response.statusCode = 400;
        setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
        response.end("Invalid PLUR1BUS control request");
      }
      return true;
    }
    if (method !== "GET" && method !== "HEAD") {
      response.statusCode = 405;
      response.setHeader("allow", writable ? "GET, HEAD, POST" : "GET, HEAD");
      setHeaders(response, "text/plain; charset=utf-8", { allowForms: writable });
      response.end("Method not allowed");
      return true;
    }
    if (writable && queryOf(request?.url).get(CONTROL_UI_ACTION_FIELD)) {
      // A state change never rides on a GET (links, prefetch, image tags).
      response.statusCode = 405;
      response.setHeader("allow", "POST");
      setHeaders(response, "text/plain; charset=utf-8", { allowForms: true });
      response.end("PLUR1BUS control changes require POST");
      return true;
    }
    try {
      await renderPage(request, response, resultFromUrl(request?.url));
    } catch {
      response.statusCode = 503;
      setHeaders(response, "text/plain; charset=utf-8", { allowForms: writable });
      response.end(request.method === "HEAD" ? "" : "PLUR1BUS status is temporarily unavailable");
    }
    return true;
  };
}

/**
 * Register dashboard read surfaces, native Control UI action RPC, and the
 * opt-in, token-bound Jev key writer.
 * @param {object} options OpenClaw API, projection reader, and optional write surface.
 * @returns {object} Registered tab and write-mode status.
 */
export function registerControlUiRuntime({ api, getProjection, write = null, dismissSkillNotice = null } = {}) {
  if (typeof api?.registerGatewayMethod !== "function") {
    throw new Error("OpenClaw registerGatewayMethod capability unavailable for PLUR1BUS control status");
  }
  if (typeof getProjection !== "function") throw new Error("PLUR1BUS control projection is required");
  const mode = write?.mode === "reranker" || write?.mode === "all" ? write.mode : "off";

  if (mode === "all") {
    api.registerGatewayMethod(CONTROL_UI_JEV_KEY_METHOD, async ({ params, respond }) => {
      const keys = params?.action === "save" ? ["action", "formToken", "apiKey"]
        : params?.action === "remove" ? ["action", "formToken"] : null;
      if (!keys || !isPlainObject(params)
        || Object.getOwnPropertyNames(params).length !== keys.length
        || Object.getOwnPropertyNames(params).some((key) => !keys.includes(key))
        || typeof params.formToken !== "string"
        || (params.action === "save" && typeof params.apiKey !== "string")) {
        respond(true, { code: "denied_value" });
        return;
      }
      if (!write.tokens.consume(params.formToken)) {
        respond(true, { code: "denied_token" });
        return;
      }
      try {
        const action = params.action === "save" ? "capture.jevKey.save" : "capture.jevKey.remove";
        const form = new URLSearchParams(params.action === "save" ? { api_key: params.apiKey } : {});
        const result = await write.applyAction({ action, form, mode, access: "write" });
        respond(true, { code: result.code });
      } catch {
        respond(true, { code: "failed" });
      }
    }, { scope: "operator.write" });
  }

  const createRpcActionHandler = (allowlist, access) => async ({ params, respond }) => {
    const checked = validateActionParams(params, allowlist);
    if (!checked.ok) {
      respond(true, {
        ok: false,
        code: checked.code,
        message: writeResultText(checked.code) || "Invalid PLUR1BUS control action.",
      });
      return;
    }
    // operator.write never takes an admin-tier request, operator.admin only
    // takes one: a guarded setting or a custom reranker endpoint is not
    // reachable through the plain action, and the plain request is not
    // silently widened by the admin method.
    if ((controlActionTier(checked.action, checked.form) === "admin") !== (access === "admin")) {
      respond(true, {
        ok: false,
        code: "denied_action",
        message: writeResultText("denied_action") || "This control action is unavailable.",
      });
      return;
    }
    if (mode === "reranker" && checked.action !== "reranker.set") {
      respond(true, {
        ok: false,
        code: "denied_mode",
        message: writeResultText("denied_mode") || "This action is not enabled in the current write mode.",
      });
      return;
    }
    if (typeof write?.applyAction !== "function") {
      respond(true, {
        ok: false,
        code: "denied_action",
        message: writeResultText("denied_action") || "This control action is unavailable.",
      });
      return;
    }
    try {
      const result = await write.applyAction({ action: checked.action, form: checked.form, mode, access });
      const code = typeof result?.code === "string" && result.code ? result.code : "failed";
      const ok = result?.ok === true;
      const message = writeResultText(code) || (ok ? "Action completed." : writeResultText("failed"));
      respond(true, { ok, code, message });
    } catch {
      respond(true, {
        ok: false,
        code: "failed",
        message: writeResultText("failed") || "The change did not go through. Nothing was altered.",
      });
    }
  };

  // 7.27.0 (S-5): dismissing the skill-default banner changes no config, so it works in every write mode.
  if (typeof write?.applyAction === "function" || typeof dismissSkillNotice === "function") {
    api.registerGatewayMethod(CONTROL_UI_SKILL_NOTICE_METHOD, async ({ params, respond }) => {
      if (params !== undefined && params !== null && !(isPlainObject(params) && Object.getOwnPropertyNames(params).length === 0)) {
        respond(true, { ok: false, code: "denied_value", message: writeResultText("denied_value") || "Invalid PLUR1BUS control action." });
        return;
      }
      try {
        // The write surface exists only when writeActions is on; the dismissal changes no config, so without it the plain dismiss function answers.
        const result = typeof write?.applyAction === "function"
          ? await write.applyAction({ action: SKILL_DEFAULT_DISMISS_ACTION, form: new URLSearchParams(), mode, access: "write" })
          : ((await dismissSkillNotice())?.ok === true ? { ok: true, code: "skill_default_dismissed" } : { ok: false, code: "failed" });
        const code = typeof result?.code === "string" && result.code ? result.code : "failed";
        respond(true, { ok: result?.ok === true, code, message: writeResultText(code) || writeResultText("failed") });
      } catch {
        respond(true, { ok: false, code: "failed", message: writeResultText("failed") || "The change did not go through. Nothing was altered." });
      }
    }, { scope: "operator.write" });
  }

  if (mode !== "off") {
    api.registerGatewayMethod(
      CONTROL_UI_ACTION_METHOD,
      createRpcActionHandler(CONTROL_UI_ACTION_ALLOWLIST, "write"),
      { scope: "operator.write" },
    );
  }

  // Re-embedding operations require `operator.admin` parity with
  // `reembedding-plugin-runtime.js` and must never be reachable via
  // `operator.write`. Registered exclusively in mode === "all".
  if (mode === "all") {
    api.registerGatewayMethod(
      CONTROL_UI_ADMIN_ACTION_METHOD,
      createRpcActionHandler(CONTROL_UI_ADMIN_ACTION_ALLOWLIST, "admin"),
      { scope: "operator.admin" },
    );
  }

  api.registerGatewayMethod(
    CONTROL_UI_GATEWAY_METHOD,
    async ({ params, respond }) => {
      try {
        validateStatusParams(params);
        const status = await getProjection({ surface: "gateway" });
        const migrationId = status?.reembeddingWorkflow?.migration?.id || null;
        respond(true, { status, controlUi: buildControlUiMetadata({ mode, write, migrationId }) });
      } catch {
        respond(false, undefined, {
          code: "plur1bus_control_status_unavailable",
          message: "PLUR1BUS control status is unavailable",
        });
      }
    },
    { scope: "operator.read" },
  );

  const registerDescriptor = typeof api.registerControlUiDescriptor === "function"
    ? api.registerControlUiDescriptor.bind(api)
    : api.session?.controls?.registerControlUiDescriptor;
  if (typeof api.registerHttpRoute !== "function" || typeof registerDescriptor !== "function") {
    api.logger?.warn?.("memory-lancedb-namespaced: OpenClaw Control UI tab capability unavailable; Gateway status remains active");
    return { tabRegistered: false };
  }

  api.registerHttpRoute({
    path: CONTROL_UI_PATH,
    auth: "gateway",
    match: "exact",
    handler: createControlUiHttpHandler({ getProjection, write }),
  });
  registerDescriptor({
    surface: "tab",
    id: "plur1bus",
    label: "PLUR1BUS",
    description: mode === "off"
      ? "Workspace memory, providers, and migration status"
      : "Workspace memory, providers, migration status, and provider switching",
    path: CONTROL_UI_PATH,
    icon: "database",
    group: "control",
    requiredScopes: mode === "off" ? ["operator.read"] : ["operator.read", "operator.write"],
  });
  return { tabRegistered: true, writeMode: mode };
}
