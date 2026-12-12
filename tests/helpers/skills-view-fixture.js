import { createTranslator } from "../../dist/control-ui/jev-key/i18n.js";
import { createFakeDom } from "./native-spa-harness.js";

/** A pending, an unbound and an active proposal, no sync data and no confidence hold: the shape of every pre-7.27 status. */
export function plainSkillsStatus() {
  const base = { skillName: "weekly-deploy", title: "Weekly deploy", description: "Deploy weekly", benefit: "Fewer misses", category: "workflow", memories: 3, confidence: 0.82, discoveredAt: "2026-12-01T10:00:00.000Z", instructions: "Backup, then deploy.", examples: [], bound: true };
  return {
    skillWorkshop: {
      available: true, mode: "host", hostMode: "propose", autoApply: false,
      counts: { pending: 2, active: 1, rejected: 0 },
      workspaces: [{ id: "w", agents: [{ agentId: "main", proposals: [
        { ...base, id: "11111111-1111-4111-8111-111111111111", status: "pending_review" },
        { ...base, id: "22222222-2222-4222-8222-222222222222", status: "pending_review", skillName: "old-style", title: "Old style", bound: false },
        { ...base, id: "33333333-3333-4333-8333-333333333333", status: "active", skillName: "daily-notes", title: "Daily notes" },
      ] }] }],
    },
  };
}

/**
 * Render `renderSkillsView` of the given module into the fake DOM.
 * @param {Function} renderSkillsView
 * @param {object} status Control-UI status payload.
 * @param {{lang?: string, admin?: boolean, write?: boolean, tab?: string, nowMs?: number}} [opts]
 * @returns {{node: object, calls: object[], dialogs: object[], dismissals: number[]}}
 */
export function renderSkills(renderSkillsView, status, { lang = "en", admin = true, write = true, tab = "all", nowMs = 1_800_000_000_000, dismiss = write } = {}) {
  const { doc } = createFakeDom();
  const { t } = createTranslator(lang);
  const calls = [];
  const dialogs = [];
  const dismissals = [];
  const state = { skillsTab: tab, skillsQuery: "" };
  const node = renderSkillsView(doc, {
    status, state, t, lang, nowMs, canWriteAll: write, canAdminAll: admin, busyKeys: new Set(),
    setState: (patch) => { Object.assign(state, patch); },
    runAction: async (busyKey, action, payload) => { calls.push({ busyKey, action, payload }); return { ok: true }; },
    confirmAction: (dialog) => { dialogs.push(dialog); },
    canDismissNotice: dismiss,
    dismissSkillNotice: async () => { dismissals.push(1); return { ok: true }; },
  });
  return { node, calls, dialogs, dismissals };
}

/** Stable text form of a fake-DOM tree: tag, class, sorted attributes, text. */
export function serializeNode(node, depth = 0) {
  if (node.nodeType === 3) return `${"  ".repeat(depth)}"${node.textContent}"\n`;
  const attrs = [...node._attrs.entries()].filter(([key]) => key !== "class").sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join(" ");
  const own = `${"  ".repeat(depth)}<${node.tagName} class="${node.className || ""}" ${attrs}${node.disabled ? " disabled" : ""}>\n`;
  return own + node.childNodes.map((child) => serializeNode(child, depth + 1)).join("");
}
