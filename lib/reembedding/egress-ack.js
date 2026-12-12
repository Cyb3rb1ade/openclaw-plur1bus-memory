/**
 * 7.27.0: data-egress acknowledgement per host for re-embedding targets with their own address
 * (provider `openai-compatible` with a base URL).
 *
 * Re-embedding sends memory texts to the target (the provider probe of a plan, the copy, the validation probes, the
 * switch probe and the timing probe of an estimate). An own address therefore needs an operator.admin acknowledgement
 * bound to the host, like the endpoints of the shared instance. The host hash is the one of lib/decision
 * (`decisionHostHash` over `checkDecisionUrl().host`, with port); no second scheme exists here.
 *
 * Not covered on purpose: the OpenAI default path (no address), `local-transformers` (no network) and
 * `local-inference` (the instance endpoints carry their own acknowledgement, see lib/local-inference/endpoint-policy.js).
 *
 * The file `control/reembedding-egress.json` in the state root holds `{ hosts: { <hash>: { host, acknowledgedAt } } }`.
 * An entry counts only while its hash matches the host of the target, so a changed host is never covered.
 * Nothing here stores or returns a credential value.
 */
import { existsSync, readFileSync } from "node:fs";

import { writeJsonAtomic } from "../atomic-file.js";
import { checkDecisionUrl, decisionHostHash } from "../decision/url-policy.js";
import { safeDebug } from "../safe-logging.js";
import { resolveInside } from "../sql-safety.js";

const FILE_PARTS = Object.freeze(["control", "reembedding-egress.json"]);
const SCHEMA_VERSION = 1;
const NO_GATE_PROVIDERS = new Set(["local-inference", "local-transformers"]);
/** CLI command shown in the refusal; the dashboard offers the same step in the Embedding card. */
export const EGRESS_ACK_COMMAND = "openclaw plur1bus-reembedding acknowledge-egress --base-url";

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Which host a target would send texts to, or that no acknowledgement applies.
 * @param {{provider?: string, endpoint?: string, baseUrl?: string}|string|null|undefined} subject A fingerprint (its
 *   `endpoint`), a request with `baseUrl`, or a bare URL.
 * @returns {{required: false}|{required: true, url: string|null, host: string|null, hostHash: string|null}}
 *   `url` is the normalized address and only set for an acceptable one; an address with credentials or a query is
 *   never echoed (it is shown in errors, the Gateway answer and the log).
 */
export function embeddingEgressTarget(subject) {
  const url = typeof subject === "string" ? subject
    : (subject && typeof subject === "object" && !NO_GATE_PROVIDERS.has(subject.provider) ? (subject.endpoint ?? subject.baseUrl) : undefined);
  if (typeof url !== "string" || !url.trim()) return { required: false };
  const checked = checkDecisionUrl(url);
  if (!checked.ok) return { required: true, url: null, host: null, hostHash: null };
  return { required: true, url: checked.url, host: checked.host, hostHash: decisionHostHash(checked.host) };
}

/**
 * Store of the per-host acknowledgements.
 * @param {{stateRoot: string, appendAudit?: (entry: object) => boolean|void, now?: () => number, logger?: object}} options
 *   `appendAudit` receives one entry per acknowledge and revoke; an acknowledgement is refused when it returns false.
 * @returns {{isAcknowledged: (subject: unknown) => boolean, acknowledge: (subject: unknown) => object,
 *   revoke: (subject: unknown) => object, list: () => Array<{host: string, hostHash: string, acknowledgedAt: string}>}}
 */
export function createEgressAckStore({ stateRoot, appendAudit, now = Date.now, logger } = {}) {
  if (typeof stateRoot !== "string" || !stateRoot) throw new Error("reembedding egress store needs a state root");
  const path = () => resolveInside(stateRoot, ...FILE_PARTS);
  const read = () => {
    const file = path();
    if (!existsSync(file)) return {};
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const hosts = parsed && typeof parsed === "object" && parsed.hosts && typeof parsed.hosts === "object" ? parsed.hosts : {};
      const valid = {};
      for (const [hash, entry] of Object.entries(hosts)) {
        // An entry is bound to its host: a record whose hash does not match its host is ignored (fail closed).
        if (entry && typeof entry.host === "string" && decisionHostHash(entry.host) === hash) valid[hash] = entry;
      }
      return valid;
    } catch (error) {
      safeDebug(logger, "reembedding.egress-read", error);
      return {};
    }
  };
  const write = (hosts) => writeJsonAtomic(path(), { schemaVersion: SCHEMA_VERSION, hosts }, { pretty: true });
  const audit = (entry) => (typeof appendAudit === "function" ? appendAudit(entry) !== false : true);
  const resolve = (subject) => {
    const target = embeddingEgressTarget(subject);
    if (!target.required) throw coded("egress_not_required", "this target has no own address; no acknowledgement applies");
    if (!target.hostHash) throw coded("egress_url_invalid", "the address is not acceptable (url policy)");
    return target;
  };
  return Object.freeze({
    isAcknowledged(subject) {
      const target = embeddingEgressTarget(subject);
      if (!target.required) return true;
      return Boolean(target.hostHash) && Boolean(read()[target.hostHash]);
    },
    acknowledge(subject) {
      const target = resolve(subject);
      const hosts = read();
      const entry = { host: target.host, acknowledgedAt: new Date(now()).toISOString() };
      if (!audit({ event: "reembedding.egress.acknowledge", host: target.host, hostHash: target.hostHash, timestamp: entry.acknowledgedAt })) {
        throw coded("egress_audit_failed", "the audit entry could not be written; nothing was acknowledged");
      }
      write({ ...hosts, [target.hostHash]: entry });
      return { host: target.host, hostHash: target.hostHash, acknowledged: true };
    },
    revoke(subject) {
      const target = resolve(subject);
      const { [target.hostHash]: removed, ...rest } = read();
      if (removed) write(rest);
      audit({ event: "reembedding.egress.revoke", host: target.host, hostHash: target.hostHash, timestamp: new Date(now()).toISOString() });
      return { host: target.host, hostHash: target.hostHash, acknowledged: false, changed: Boolean(removed) };
    },
    list() {
      return Object.entries(read()).map(([hostHash, entry]) => ({ host: entry.host, hostHash, acknowledgedAt: String(entry.acknowledgedAt ?? "") }));
    },
  });
}

/**
 * The gate the coordinator, the copy driver, the estimate and the provider factory call before anything reaches a
 * target. It lets everything without an own address through.
 * @param {{isAcknowledged: (subject: unknown) => boolean}|null|undefined} store Acknowledgement store; without one the gate is open.
 * @returns {{check: (subject: unknown) => {ok: boolean, host?: string|null, url?: string},
 *   assert: (subject: unknown, purpose?: string) => void}}
 */
export function createEgressGate(store) {
  const check = (subject) => {
    const target = embeddingEgressTarget(subject);
    if (!target.required || !store) return { ok: true };
    return store.isAcknowledged(subject) ? { ok: true, host: target.host } : { ok: false, host: target.host, url: target.url };
  };
  return Object.freeze({
    check,
    assert(subject, purpose = "use") {
      const verdict = check(subject);
      if (verdict.ok) return;
      if (!verdict.url) {
        throw coded(
          "egress_unacknowledged",
          `Data egress to this address is not acknowledged, so ${purpose} is blocked, and the address cannot be acknowledged: `
          + "it needs https (or http on a private network), no credentials and no query string.",
        );
      }
      const where = verdict.host ?? "this address";
      throw coded(
        "egress_unacknowledged",
        `Data egress to ${where} is not acknowledged, so ${purpose} is blocked: memory texts would go to this own endpoint. `
        + `An operator.admin confirms the host with: ${EGRESS_ACK_COMMAND} ${verdict.url} (or in the Embedding card of the dashboard).`,
      );
    },
  });
}
