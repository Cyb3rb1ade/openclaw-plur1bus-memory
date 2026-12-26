/**
 * lib/media/reembed-tokens.js: the one-time token of the irreversible media discards (design media-switch-design.md 5.5, package B1-13b).
 *
 * `run`, `catchup` and `switch` take the token of the plan (re-issued through the lifecycle). Only `discard --scope previous` and the discard of a
 * rolled-back generation need this extra token: it is bound to the plan digest of the migration with a purpose suffix, so a run token never
 * authorises a discard. Only its hash is stored (`<stateRoot>/confirmations/<id>.discard-previous.json`, mode 0600, atomic); it lives 15 minutes and
 * is deleted once used.
 *
 * Loaded only behind `mediaSpace.enabled`, from `reembed-switch.js`.
 */

import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { removeTmpOnErrorSync } from "../atomic-file.js";
import { createMigrationConfirmation, verifyMigrationConfirmation, verifyMigrationConfirmationBinding } from "../reembedding/confirmation.js";
import { resolveInside } from "../sql-safety.js";
import { safeDebug } from "../safe-logging.js";

/** Lifetime of a discard token. */
export const DISCARD_TOKEN_TTL_MS = 15 * 60 * 1000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function tokenPath(stateRoot, id) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new TypeError("invalid migration id");
  return resolveInside(stateRoot, "confirmations", `${id}.discard-previous.json`);
}

/**
 * What a discard token is bound to besides the plan: the scope and the generations it would remove, so a token fetched for one discard never
 * authorises a larger one (`previous` vs. every `holder`).
 * @param {string} scope `previous`, `holder` or `rolledBack`.
 * @param {number[]} generations Generations the discard removes.
 * @returns {string} Binding string for {@link discardPlanDigest}.
 */
export function discardBinding(scope, generations) {
  return `${scope}:${[...generations].map(String).sort().join(",")}`;
}

/**
 * Plan digest a discard token is bound to.
 * @param {{planDigest: string}} record Migration record.
 * @param {string} [binding] Scope and generations (`discardBinding`); without it the token is bound to the plan only.
 * @returns {string} `sha256:<hex>`.
 */
export function discardPlanDigest(record, binding) {
  return `sha256:${createHash("sha256").update(`${record.planDigest}\0discard-previous${binding ? `\0${binding}` : ""}`).digest("hex")}`;
}

/**
 * Issue a discard token. A second issue replaces the first (the old token stops working).
 * @param {{stateRoot: string, record: object, binding?: string, now?: () => number, ttlMs?: number, randomBytes?: Function}} input
 * @returns {{token: string, expiresAt: number}}
 */
export function issueDiscardToken({ stateRoot, record, binding, now = Date.now, ttlMs = DISCARD_TOKEN_TTL_MS, randomBytes }) {
  const expiresAt = now() + ttlMs;
  const confirmation = createMigrationConfirmation({ planDigest: discardPlanDigest(record, binding), expiresAt, ...(randomBytes ? { randomBytes } : {}) });
  const path = tokenPath(stateRoot, record.id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  removeTmpOnErrorSync(temp, () => {
    writeFileSync(temp, JSON.stringify(confirmation.persisted), { mode: 0o600 });
    const descriptor = openSync(temp, "r+");
    try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    renameSync(temp, path);
  });
  return { token: confirmation.token, expiresAt };
}

function readPersisted(stateRoot, id) {
  try {
    return JSON.parse(readFileSync(tokenPath(stateRoot, id), "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") safeDebug(null, "media.tokens.read", error);
    return null;
  }
}

/**
 * Check a discard token without using it up.
 * @param {{stateRoot: string, record: object, token: string, binding?: string, now?: () => number}} input
 * @returns {{ok: true}|{ok: false, code: "invalid_token"|"token_expired"}}
 */
export function checkDiscardToken({ stateRoot, record, token, binding, now = Date.now }) {
  const persisted = readPersisted(stateRoot, record.id);
  if (!persisted || persisted.planDigest !== discardPlanDigest(record, binding) || !verifyMigrationConfirmationBinding(token, persisted)) return { ok: false, code: "invalid_token" };
  if (!verifyMigrationConfirmation(token, persisted, now())) return { ok: false, code: "token_expired" };
  return { ok: true };
}

/**
 * Check a discard token and delete it: it works once.
 * @param {{stateRoot: string, record: object, token: string, binding?: string, now?: () => number}} input
 * @returns {{ok: true}|{ok: false, code: "invalid_token"|"token_expired"}}
 */
export function consumeDiscardToken(input) {
  const checked = checkDiscardToken(input);
  if (checked.ok) rmSync(tokenPath(input.stateRoot, input.record.id), { force: true });
  return checked;
}

/**
 * Remove every confirmation file of a migration (`confirmations/<id>.*.json`). Used when its target is discarded.
 * @param {{stateRoot: string, id: string}} input
 * @returns {number} Number of files removed.
 */
export function removeConfirmationFiles({ stateRoot, id }) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new TypeError("invalid migration id");
  const dir = resolveInside(stateRoot, "confirmations");
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") safeDebug(null, "media.tokens.list", error);
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(`${id}.`) || !name.endsWith(".json")) continue;
    rmSync(resolveInside(dir, name), { force: true });
    removed += 1;
  }
  return removed;
}
