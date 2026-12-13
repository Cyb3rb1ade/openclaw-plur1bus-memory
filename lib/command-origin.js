/**
 * lib/command-origin.js — who may run a behaviour-changing /plur1bus action.
 *
 * One place for two questions the command router, the operator path and the
 * feature-cron RPC all have to answer the same way:
 *
 *  1. Is this action one that changes what the agent does or remembers
 *     (forget, correct, enable, persona accept, skill approval, ...)?
 *     Those need a turn a person typed, never a subagent, background or
 *     system turn that reached the router through Engine.runCommand.
 *  2. Does the action end in the OpenClaw Skill Workshop through the plugin's
 *     own operator.admin client (skill approve/reject/confirm)? Then the
 *     caller must be able to do that itself: a Gateway client that reached
 *     the command with less than operator.admin never borrows the plugin's
 *     admin authority.
 */

const ADMIN_SCOPE = "operator.admin";
const SKILL_WORKSHOP_SUBS = Object.freeze(["approve", "reject", "restore", "confirm"]);
/** `/plur1bus level <word>` forms that only read (overview and help). */
const LEVEL_READ_WORDS = Object.freeze(["status", "list", "overview", "uebersicht", "übersicht", "help", "hilfe", "?"]);

/**
 * Whether a `/plur1bus level ...` line changes the experience level: a level
 * to set, `reset`, or the `confirm`/`cancel` of a pending change. The bare
 * command and the overview/help words only read.
 * @param {string} subKey Lower-case second token.
 * @param {string[]} tokens All tokens of the command line.
 * @returns {boolean}
 */
function isLevelWrite(subKey, tokens) {
  const rest = tokens.length ? tokens.slice(1) : (subKey ? [subKey] : []);
  if (rest.length === 0) return false;
  if (rest.length === 1 && LEVEL_READ_WORDS.includes(String(rest[0]).normalize("NFC").toLowerCase())) return false;
  return true;
}

/**
 * Actions that change behaviour or data and so need a person-typed turn.
 * `setup` (which also takes a level) and `level` writes are included.
 * `checkAuth({ destructive: true })` uses the same predicate.
 * @param {string} actionKey Lower-case first token.
 * @param {string} subKey Lower-case second token.
 * @param {string[]} tokens All tokens of the command line.
 * @returns {boolean}
 */
export function isDestructiveAction(actionKey, subKey, tokens = []) {
  return actionKey === "setup"
    || actionKey === "migrate-legacy-shared"
    || actionKey === "enable"
    || actionKey === "disable"
    || actionKey === "forget"
    || actionKey === "review-op"
    || actionKey === "correct"
    || (actionKey === "workspace" && (subKey === "enable" || subKey === "disable"))
    || (actionKey === "level" && isLevelWrite(subKey, tokens))
    || (actionKey === "critical" && ["accept", "reject", "edit", "show"].includes(subKey))
    || (actionKey === "temperament" && Boolean(subKey))
    || (actionKey === "persona" && ["regenerate", "accept"].includes(subKey))
    || (actionKey === "skills" && ["approve", "reject", "restore"].includes(subKey))
    || (actionKey === "curation" && ["resolve", "apply-conflict", "drop-injected", "confirm", "merges"].includes(subKey))
    || ((actionKey === "reminder" || actionKey === "reminders") && ["cancel", "delete"].includes(subKey))
    || (actionKey === "memory" && ["promote", "demote", "prune", "tombstone", "disable-overlay", "supersede-overlay"].includes(subKey))
    || (actionKey === "behavior" && ["promote", "demote", "prune"].includes(subKey))
    || (actionKey === "neo" && subKey === "workspaces" && tokens[2] === "migrate" && !tokens.includes("--dry-run"));
}

/**
 * Whether the action needs a turn a person typed: every destructive action
 * plus `skills confirm`, which completes a skill approval or rejection.
 * @param {string} actionKey Lower-case first token.
 * @param {string} subKey Lower-case second token.
 * @param {string[]} [tokens] All tokens of the command line.
 * @returns {boolean}
 */
export function requiresHumanTurn(actionKey, subKey, tokens = []) {
  return isDestructiveAction(actionKey, subKey, tokens)
    || (actionKey === "skills" && subKey === "confirm");
}

/**
 * Whether the action ends in the Skill Workshop's operator.admin RPCs.
 * @param {string} actionKey Lower-case first token.
 * @param {string} subKey Lower-case second token.
 * @returns {boolean}
 */
export function isSkillWorkshopAction(actionKey, subKey) {
  return actionKey === "skills" && SKILL_WORKSHOP_SUBS.includes(subKey);
}

/**
 * Whether the AgentContext describes a turn a person typed.
 * @param {{origin?: string, background?: boolean}|null|undefined} agentContext
 * @returns {boolean}
 */
export function isHumanTurn(agentContext) {
  return agentContext?.origin === "user" && agentContext?.background === false;
}

/**
 * The operator scopes of the Gateway client behind a command context.
 * `null` means the command did not come through the Gateway (a real channel
 * turn or a host-scheduled job); an array, empty included, is a Gateway
 * client whose scopes are exactly that.
 * @param {object|null|undefined} commandCtx
 * @returns {string[]|null}
 */
export function gatewayScopesOf(commandCtx) {
  const scopes = commandCtx?.gatewayClientScopes;
  return Array.isArray(scopes) ? scopes.filter((scope) => typeof scope === "string") : null;
}

/**
 * Whether the caller behind the command context may use the plugin's Skill
 * Workshop admin client: any non-Gateway caller (the sender checks of the
 * router decide there), or a Gateway client holding operator.admin.
 * @param {object|null|undefined} commandCtx
 * @returns {boolean}
 */
export function mayUseSkillWorkshopAdmin(commandCtx) {
  const scopes = gatewayScopesOf(commandCtx);
  return scopes === null || scopes.includes(ADMIN_SCOPE);
}

/**
 * Split a `/name args` command line into the router's tokens, the way the
 * registered commands do (`plur1bus_<x>` prefixes `<x>`; a few top-level
 * commands are router actions of the same name).
 * @param {string} command Command line starting with `/`.
 * @returns {string[]} Lower-cased first token followed by the raw rest.
 */
export function routerTokensOfCommandLine(command) {
  const match = /^\/([A-Za-z0-9_-]+)(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(String(command || "").trim());
  if (!match) return [];
  const name = match[1].toLowerCase();
  const rest = (match[2] || "").trim().split(/\s+/).filter(Boolean);
  if (name === "plur1bus") return rest;
  if (name.startsWith("plur1bus_")) return [name.slice("plur1bus_".length), ...rest];
  if (["forget", "correct", "enable", "disable", "critical"].includes(name)) return [name, ...rest];
  return [];
}

/**
 * Whether a command line needs operator.admin from a Gateway caller (Skill
 * Workshop approval). The CLI uses it to pick the scope it asks for; the
 * server decides again from the scopes it really sees.
 * @param {string} command Command line starting with `/`.
 * @returns {boolean}
 */
export function commandLineNeedsAdminScope(command) {
  const tokens = routerTokensOfCommandLine(command);
  return isSkillWorkshopAction((tokens[0] || "").toLowerCase(), (tokens[1] || "").toLowerCase());
}
