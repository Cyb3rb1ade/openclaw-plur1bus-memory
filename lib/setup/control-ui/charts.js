/**
 * Pure server-rendered inline SVG data visualizations for the PLUR1BUS SSR Control UI.
 *
 * Security & SSR invariants:
 * - Zero external URLs, zero `<script>`, zero `api.` references.
 * - NEVER emits `title="..."` attributes (uses `aria-label`, `<desc>`, and
 *   pure-CSS `data-tooltip="..."` instead).
 * - Renders cleanly in read-only zero-JS mode (`mode === "off"`), while exposing
 *   `data-jump-card`, `data-jump-feature-state`, and `data-filter-partition` hooks
 *   for progressive interactivity when `mode !== "off"`.
 */

import {
  asArray,
  asObject,
  escapeHtml,
  formatBytesPlain,
  renderHelpTip,
  safeFinite,
  safeInteger,
  stateName,
} from "./format.js";

function truncate(value, maxLen = 20) {
  const str = String(value ?? "");
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
}

function findSettingValue(settings, cardId, settingId) {
  const rows = asArray(asObject(asObject(settings).byCard)[cardId]);
  const hit = rows.find((row) => row && row.id === settingId);
  return hit ? hit.value : undefined;
}

function featureStateOf(featureCards, id) {
  const card = asArray(featureCards).find((c) => c && c.id === id);
  if (!card) return "unknown";
  if (card.effective === true) return "enabled";
  if (card.configured === true) return "degraded";
  return "disabled";
}

function nodeTone(state, isPending = false) {
  if (isPending) return "pending";
  if (state === "enabled" || state === "ready" || state === "active") return "ok";
  if (state === "degraded" || state === "attention" || state === "warning") return "warn";
  if (state === "disabled" || state === "failed" || state === "unavailable") return "off";
  return "neutral";
}

function strokeForTone(tone) {
  if (tone === "ok") return "var(--ok)";
  if (tone === "warn" || tone === "pending") return "var(--warn)";
  if (tone === "off") return "var(--danger)";
  return "var(--border-strong)";
}

/**
 * Interactive Memory Pipeline Flow Graphic (Desktop-first horizontal SVG).
 */
export function renderSsrPipelineSvg(status, pending = null) {
  const s = asObject(status);
  const cards = asArray(s.featureCards).filter((entry) => asObject(entry));
  const health = asObject(s.memoryHealth);
  const providers = asObject(s.providers);
  const embedding = asObject(providers.embedding);
  const reranker = asObject(providers.reranker);
  const captureChunking = asObject(s.captureChunking);
  const skillCounts = asObject(asObject(s.skillWorkshop).counts);
  const vault = asObject(s.obsidianVault);
  const pendingIds = pending?.ids instanceof Set ? pending.ids : new Set();

  const byAgent = asArray(asObject(health.cards).byAgent).filter((e) => asObject(e) && safeInteger(e.cards) !== null);
  const totalCards = byAgent.reduce((sum, e) => sum + e.cards, 0);
  const storagePlain = formatBytesPlain(health.storage?.bytes);
  const dims = safeInteger(embedding.dimensions);
  const embProvider = typeof embedding.provider === "string" && embedding.provider ? embedding.provider : "unconfigured";
  const lexicalMode = findSettingValue(s.settings, "recall", "recall.lexicalArm.mode");
  const supMode = findSettingValue(s.settings, "recall", "recall.supersession.mode");

  const captureState = featureStateOf(cards, "capture");
  const recallState = featureStateOf(cards, "recall");
  const rerankerState = reranker.provider && reranker.provider !== "disabled" ? featureStateOf(cards, "reranker") : "disabled";
  const styleState = featureStateOf(cards, "style-directive");
  const emotionState = (() => {
    const t3 = featureStateOf(cards, "emotion-t3");
    return t3 !== "unknown" ? t3 : featureStateOf(cards, "emotion");
  })();
  const skillState = featureStateOf(cards, "skill-miner");
  const vaultReady = vault.confirmed === true || (vault.configured === true && vault.confirmationRequired === false);
  const vaultState = vaultReady ? "enabled" : vault.configured === true ? "degraded" : "disabled";
  const supState = supMode === "on" ? "enabled" : supMode === "shadow" ? "degraded" : supMode === "off" ? "disabled" : recallState;

  const mainNodes = [
    {
      id: "capture",
      label: "Capture",
      sub: captureChunking.mode ? `Mode: ${captureChunking.mode}` : (captureState === "enabled" ? "Active" : "Off"),
      tone: nodeTone(captureState, pendingIds.has("capture.chunking") || pendingIds.has("capture.jevKey")),
      href: "#feature-card-capture",
      jumpCard: "capture",
      tab: "features",
      tooltip: `Capture (${captureState}) — storage mode: ${captureChunking.mode || "default"}`,
    },
    {
      id: "embedding",
      label: "Embedding",
      sub: dims ? `${dims}d · ${truncate(embProvider, 11)}` : truncate(embProvider, 17),
      tone: nodeTone(dims ? "ready" : "unavailable", pendingIds.has("embedding.profile")),
      href: "#embedding-dimension-planner-title",
      jumpCard: "",
      tab: "embeddings",
      tooltip: `Embedding — ${embedding.model || embProvider}${dims ? ` (${dims} dimensions)` : ""}`,
    },
    {
      id: "lancedb",
      label: "LanceDB",
      sub: byAgent.length ? `${totalCards.toLocaleString("en-US")} · ${storagePlain}` : (storagePlain !== "—" ? storagePlain : "No scan yet"),
      tone: nodeTone(stateName(health.status)),
      href: "#memory-health-title",
      jumpCard: "",
      tab: "overview",
      tooltip: `LanceDB (${stateName(health.status)}) — ${totalCards.toLocaleString("en-US")} cards across ${byAgent.length} partitions (${storagePlain})`,
    },
    {
      id: "recall",
      label: "Recall + FTS",
      sub: lexicalMode ? `Lexical: ${lexicalMode}` : (recallState === "enabled" ? "Vector active" : "Off"),
      tone: nodeTone(recallState, pendingIds.has("recall.lexicalArm.mode")),
      href: "#feature-card-recall",
      jumpCard: "recall",
      tab: "features",
      tooltip: `Recall & Lexical (${recallState}) — lexical arm: ${lexicalMode || "default"}`,
    },
    {
      id: "supersession",
      label: "Supersession",
      sub: supMode ? `Mode: ${supMode}` : "Default",
      tone: nodeTone(supState, pendingIds.has("recall.supersession.mode") || pendingIds.has("recall.supersession.timeoutMs")),
      href: "#feature-card-recall",
      jumpCard: "recall",
      tab: "features",
      tooltip: `Supersession — mode: ${supMode || "default"}`,
    },
    {
      id: "reranker",
      label: "Reranker",
      sub: reranker.provider && reranker.provider !== "disabled" ? truncate(reranker.provider, 17) : "Off (raw order)",
      tone: nodeTone(rerankerState, pendingIds.has("reranker")),
      href: "#feature-card-reranker",
      jumpCard: "reranker",
      tab: "features",
      tooltip: `Reranker — ${reranker.provider || "disabled"}${reranker.model ? ` (${reranker.model})` : ""}`,
    },
    {
      id: "prompt",
      label: "Prompt",
      sub: styleState === "enabled" ? "Style + Context" : "Context inject",
      tone: nodeTone(recallState === "enabled" ? "enabled" : styleState),
      href: "#feature-card-style-directive",
      jumpCard: "style-directive",
      tab: "features",
      tooltip: `Prompt injection — Style Directive: ${styleState}`,
    },
  ];

  const branchNodes = [
    {
      id: "emotion-t3",
      x: 132,
      w: 214,
      label: "Emotion & Jev",
      sub: captureChunking.jevKey === true ? `Emotion ${emotionState} · Jev key ok` : `Emotion ${emotionState} · No Jev key`,
      tone: nodeTone(emotionState, pendingIds.has("capture.jevKey")),
      href: "#feature-card-emotion-t3",
      jumpCard: "emotion-t3",
      tab: "features",
      tooltip: `Emotion (${emotionState}) & Jev key (${captureChunking.jevKey === true ? "configured" : "not configured"})`,
      fromX: 73,
    },
    {
      id: "skills",
      x: 383,
      w: 214,
      label: "Skill Miner",
      sub: `${safeInteger(skillCounts.pending, 0)} pending · ${safeInteger(skillCounts.active, 0)} active`,
      tone: nodeTone(safeInteger(skillCounts.pending, 0) > 0 ? "degraded" : skillState),
      href: "#skill-workshop-title",
      jumpCard: "",
      tab: "skills",
      tooltip: `Skill Miner — ${safeInteger(skillCounts.pending, 0)} pending review, ${safeInteger(skillCounts.active, 0)} active`,
      fromX: 347,
    },
    {
      id: "obsidian",
      x: 634,
      w: 214,
      label: "Obsidian Mirror",
      sub: vaultReady ? "Mirroring active" : vault.configured === true ? "Needs confirm" : "Not configured",
      tone: nodeTone(vaultState),
      href: "#obsidian-title",
      jumpCard: "",
      tab: "security",
      tooltip: `Obsidian Target — ${vaultReady ? "confirmed & active" : vault.configured === true ? "configured, awaiting confirmation" : "not configured"}`,
      fromX: 347,
    },
  ];

  const nodeW = 122;
  const nodeH = 66;
  const topY = 26;
  const startX = 12;
  const stepX = 137;

  const edges = [];
  for (let i = 0; i < mainNodes.length - 1; i += 1) {
    const x1 = startX + i * stepX + nodeW;
    const x2 = startX + (i + 1) * stepX;
    const midY = topY + nodeH / 2;
    const active = mainNodes[i].tone === "ok" || mainNodes[i].tone === "pending";
    edges.push(`<line x1="${x1 + 2}" y1="${midY}" x2="${x2 - 5}" y2="${midY}" class="pipe-edge${active ? " is-active" : ""}" marker-end="url(#plur1bus-arrow)"/>`);
  }

  const branchY = 160;
  const branchH = 64;
  const branchEdges = branchNodes.map((b) => {
    const targetX = b.x + b.w / 2;
    const y1 = topY + nodeH + 2;
    const y2 = branchY - 5;
    const cy1 = y1 + 32;
    const cy2 = y2 - 26;
    const active = b.tone === "ok" || b.tone === "warn" || b.tone === "pending";
    return `<path d="M ${b.fromX} ${y1} C ${b.fromX} ${cy1}, ${targetX} ${cy2}, ${targetX} ${y2}" fill="none" class="pipe-edge pipe-branch${active ? " is-active" : ""}" marker-end="url(#plur1bus-arrow)"/>`;
  }).join("");

  const renderNode = (node, x, y, w, h) => {
    const accent = strokeForTone(node.tone);
    const jumpAttrs = [
      `href="${escapeHtml(node.href)}"`,
      `class="pipe-node-link"`,
      node.jumpCard ? `data-jump-card="${escapeHtml(node.jumpCard)}"` : "",
      `data-jump-tab="${escapeHtml(node.tab)}"`,
      `data-tooltip="${escapeHtml(node.tooltip)}"`,
      `aria-label="${escapeHtml(node.tooltip)}"`,
    ].filter(Boolean).join(" ");
    const dotClass = node.tone === "pending" ? "pipe-dot is-pending" : `pipe-dot is-${node.tone}`;
    return `<a ${jumpAttrs}>`
      + `<g class="pipe-node is-${node.tone}">`
      + `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" class="pipe-rect"/>`
      + `<rect x="${x}" y="${y + 8}" width="3.5" height="${h - 16}" rx="2" fill="${accent}"/>`
      + `<circle cx="${x + w - 13}" cy="${y + 14}" r="4" fill="${accent}" class="${dotClass}"/>`
      + `<text x="${x + 12}" y="${y + 27}" class="pipe-title">${escapeHtml(truncate(node.label, w > 150 ? 24 : 16))}</text>`
      + `<text x="${x + 12}" y="${y + 47}" class="pipe-sub">${escapeHtml(truncate(node.sub, w > 150 ? 28 : 17))}</text>`
      + `</g></a>`;
  };

  const mainNodeMarkup = mainNodes.map((node, idx) => renderNode(node, startX + idx * stepX, topY, nodeW, nodeH)).join("");
  const branchNodeMarkup = branchNodes.map((node) => renderNode(node, node.x, branchY, node.w, branchH)).join("");

  const quickChips = [...mainNodes, ...branchNodes].map((node) => (
    `<a href="${escapeHtml(node.href)}" class="pipe-chip is-${node.tone}" data-tooltip="${escapeHtml(node.tooltip)}"${node.jumpCard ? ` data-jump-card="${escapeHtml(node.jumpCard)}"` : ""} data-jump-tab="${escapeHtml(node.tab)}">`
    + `<span class="kpi-dot ${node.tone === "ok" ? "is-ok" : node.tone === "warn" || node.tone === "pending" ? "is-warn" : node.tone === "off" ? "is-danger" : ""}" aria-hidden="true"></span>`
    + `${escapeHtml(node.label)}</a>`
  )).join("");

  return `<article class="card viz-card viz-pipeline-card" aria-labelledby="viz-pipeline-title">
<div class="card-heading"><div><div class="title-with-tip"><h3 id="viz-pipeline-title">Memory Pipeline Architecture</h3>${renderHelpTip("Memory Pipeline", "Shows how each turn flows from Capture and Embedding into LanceDB, then back out through Recall, Lexical search, Supersession, and Reranker into the prompt.", "Read-only visualization — click any stage to jump to its settings.")}</div><p class="hint">Live dataflow from turn capture to prompt injection. Hover for status details or click any stage to inspect its controls.</p></div><span class="viz-hover-readout hint" data-viz-readout>Live topology</span></div>
<div class="viz-svg-scroll"><svg class="viz-svg viz-pipeline" viewBox="0 0 980 242" role="img" aria-label="PLUR1BUS memory pipeline architecture">
<desc>Horizontal memory pipeline from Capture through Embedding, LanceDB, Recall and Lexical, Supersession, Reranker to Prompt, with Emotion, Skill Miner, and Obsidian side branches.</desc>
<defs><marker id="plur1bus-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--border-strong)"/></marker></defs>
<text x="12" y="15" class="pipe-lane-label">CORE RECALL &amp; CAPTURE PIPELINE</text>
<text x="132" y="149" class="pipe-lane-label">ASYNC &amp; COMPANION BRANCHES</text>
${edges.join("")}
${branchEdges}
${mainNodeMarkup}
${branchNodeMarkup}
</svg></div>
<div class="pipe-chip-bar" aria-label="Pipeline stage quick links">${quickChips}</div>
</article>`;
}

/**
 * Interactive Feature Status Donut Ring (Running / Blocked / Off / Pending).
 */
export function renderSsrFeatureDonutSvg(featureCards, pending = null, write = null) {
  const cards = asArray(featureCards).filter((entry) => asObject(entry));
  const counts = { enabled: 0, degraded: 0, disabled: 0 };
  for (const entry of cards) {
    if (entry.effective === true) counts.enabled += 1;
    else if (entry.configured === true) counts.degraded += 1;
    else counts.disabled += 1;
  }
  const total = cards.length;
  const pendingCount = safeInteger(pending?.count, 0);
  const radius = 64;
  const circumference = 2 * Math.PI * radius;

  const segments = [
    { key: "enabled", label: "Running", count: counts.enabled, color: "var(--ok)" },
    { key: "degraded", label: "Blocked", count: counts.degraded, color: "var(--warn)" },
    { key: "disabled", label: "Off", count: counts.disabled, color: "var(--danger)" },
  ];

  let offset = 0;
  const arcs = total > 0
    ? segments.filter((seg) => seg.count > 0).map((seg) => {
        const len = (seg.count / total) * circumference;
        const gap = segments.filter((x) => x.count > 0).length > 1 ? 3 : 0;
        const dash = Math.max(2, len - gap);
        const arcTip = `${seg.label}: ${seg.count} of ${total} features (${Math.round((seg.count / total) * 100)}%)`;
        const circle = `<circle cx="90" cy="90" r="${radius}" fill="none" stroke="${seg.color}" stroke-width="18" stroke-dasharray="${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" stroke-linecap="butt" transform="rotate(-90 90 90)" class="donut-arc"/>`;
        offset += len;
        return `<a href="#feature-controls-title" class="donut-arc-link" data-jump-feature-state="${seg.key}" data-tooltip="${escapeHtml(arcTip)}" aria-label="${escapeHtml(arcTip)}">${circle}</a>`;
      }).join("")
    : "";

  const isWritable = write && write.mode !== "off";
  const legendItems = [
    ...segments,
    { key: "pending", label: "Pending", count: pendingCount, color: "var(--info)" },
  ].map((item) => {
    const pct = total > 0 && item.key !== "pending" ? ` (${Math.round((item.count / total) * 100)}%)` : "";
    const tip = item.key === "pending"
      ? `${item.count} saved config change${item.count === 1 ? "" : "s"} awaiting reload`
      : `Show ${item.count} ${item.label.toLowerCase()} feature${item.count === 1 ? "" : "s"}`;
    const inner = `<span class="donut-swatch" style="background:${item.color}" aria-hidden="true"></span>`
      + `<span class="donut-legend-name">${escapeHtml(item.label)}</span>`
      + `<strong class="donut-legend-val">${item.count}${escapeHtml(pct)}</strong>`;
    if (isWritable) {
      return `<button type="button" class="donut-legend-item" data-jump-feature-state="${item.key}" data-tooltip="${escapeHtml(tip)}">${inner}</button>`;
    }
    return `<a href="#feature-controls-title" class="donut-legend-item" data-tooltip="${escapeHtml(tip)}">${inner}</a>`;
  }).join("");

  return `<article class="card viz-card" aria-labelledby="viz-donut-title">
<div class="card-heading"><div class="title-with-tip"><h3 id="viz-donut-title">Feature Status Breakdown</h3>${renderHelpTip("Feature Status", "Counts every PLUR1BUS capability by live runtime state: running (effective), blocked (configured but missing dependency), off, or pending reload.", "Click any slice or legend item to filter Feature Controls.")}</div><span class="hint">${total > 0 ? `${total} total` : "No cards"}</span></div>
<div class="donut-layout">
<svg class="viz-svg viz-donut" viewBox="0 0 180 180" role="img" aria-label="${escapeHtml(`Feature status breakdown: ${counts.enabled} running, ${counts.degraded} blocked, ${counts.disabled} off`)}">
<desc>Donut ring showing proportions of running, blocked, and off PLUR1BUS features.</desc>
<circle cx="90" cy="90" r="${radius}" fill="none" stroke="var(--border)" stroke-width="18"/>
${arcs}
<text x="90" y="86" text-anchor="middle" class="donut-center-num">${total > 0 ? `${counts.enabled}/${total}` : "—"}</text>
<text x="90" y="106" text-anchor="middle" class="donut-center-sub">running</text>
</svg>
<div class="donut-legend">${legendItems}</div>
</div>
</article>`;
}

/**
 * Horizontal SVG Bar Chart of Top Agent Partitions by Card Count (with MB subtitle).
 */
export function renderSsrPartitionChartSvg(memoryHealth, operations = null) {
  const byAgent = asArray(asObject(asObject(memoryHealth).cards).byAgent)
    .filter((entry) => asObject(entry) && typeof entry.id === "string" && safeInteger(entry.cards) !== null)
    .slice()
    .sort((a, b) => b.cards - a.cards);

  if (byAgent.length === 0) {
    return `<article class="card viz-card" aria-labelledby="viz-partitions-title">
<div class="card-heading"><div class="title-with-tip"><h3 id="viz-partitions-title">Top Agent Partitions</h3>${renderHelpTip("Agent Partitions", "Private LanceDB memory stores per agent ranked by card count (with database size in MB when GC metrics exist).", "Read-only chart — click a bar to filter the partition table below.")}</div><span class="hint">0 observed</span></div>
<p class="empty">No private agent partitions observed yet.</p>
</article>`;
  }

  const gcAgents = new Map(
    asArray(asObject(asObject(operations).gc).agents)
      .filter((row) => asObject(row) && typeof row.id === "string")
      .map((row) => [row.id, safeFinite(row.dbSizeMb)]),
  );

  const totalCards = byAgent.reduce((sum, entry) => sum + entry.cards, 0);
  const top = byAgent.slice(0, 8);
  const maxCards = Math.max(1, ...top.map((entry) => entry.cards));
  const rowH = 30;
  const padTop = 8;
  const height = padTop + top.length * rowH + 6;
  const labelW = 126;
  const barX = labelW + 8;
  const barMaxW = 216;
  const valueX = 456;

  const bars = top.map((entry, idx) => {
    const y = padTop + idx * rowH;
    const width = entry.cards > 0 ? Math.max(5, Math.round((entry.cards / maxCards) * barMaxW)) : 0;
    const pct = totalCards > 0 ? Math.round((entry.cards / totalCards) * 100) : 0;
    const mb = gcAgents.get(entry.id);
    const mbSuffix = mb !== null && mb !== undefined ? ` · ${mb.toLocaleString("en-US", { maximumFractionDigits: 1 })} MB` : "";
    const tip = `${entry.id}: ${entry.cards.toLocaleString("en-US")} cards (${pct}%)${mbSuffix}`;
    return `<a href="#memory-health-title" class="bar-row-link" data-filter-partition="${escapeHtml(entry.id)}" data-tooltip="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">`
      + `<g class="bar-row">`
      + `<text x="${labelW}" y="${y + 16}" text-anchor="end" class="bar-label">${escapeHtml(truncate(entry.id, 16))}</text>`
      + `<rect x="${barX}" y="${y + 5}" width="${barMaxW}" height="14" rx="5" class="bar-track"/>`
      + (width > 0 ? `<rect x="${barX}" y="${y + 5}" width="${width}" height="14" rx="5" class="bar-fill${idx === 0 ? " is-lead" : ""}"/>` : "")
      + `<text x="${valueX}" y="${y + 16}" text-anchor="end" class="bar-value">${escapeHtml(`${entry.cards.toLocaleString("en-US")}${mbSuffix}`)}</text>`
      + `</g></a>`;
  }).join("");

  return `<article class="card viz-card" aria-labelledby="viz-partitions-title">
<div class="card-heading"><div class="title-with-tip"><h3 id="viz-partitions-title">Top Agent Partitions</h3>${renderHelpTip("Agent Partitions", "Private LanceDB memory stores per agent ranked by card count (with database size in MB when GC metrics exist).", "Click any bar to filter the Agent Partitions list below.")}</div><span class="hint">Top ${top.length} of ${byAgent.length} · click bar to filter</span></div>
<svg class="viz-svg viz-bars" viewBox="0 0 464 ${height}" role="img" aria-label="Top agent memory partitions by card count">
<desc>Horizontal bar chart comparing card counts and optional database sizes across the top agent partitions.</desc>
${bars}
</svg>
</article>`;
}

/**
 * GC Headroom Radial Gauges (top agents vs gc.maxMemoryCount / gc.maxDbSizeMb).
 */
export function renderSsrCapacityGaugesSvg(operations) {
  const gc = asObject(asObject(operations).gc);
  const cap = safeInteger(gc.maxMemoryCount);
  const maxDbSizeMb = safeFinite(gc.maxDbSizeMb);
  const agents = asArray(gc.agents).filter((row) => asObject(row) && typeof row.id === "string" && safeInteger(row.usedPct) !== null);
  if (agents.length === 0) return "";

  const top = agents.slice(0, 4);
  const radius = 38;
  const circumference = 2 * Math.PI * radius;

  const tiles = top.map((row) => {
    const pct = safeInteger(row.usedPct, 0);
    const clamped = Math.min(100, pct);
    const color = pct >= 90 ? "var(--danger)" : pct >= 70 ? "var(--warn)" : "var(--ok)";
    const dash = (clamped / 100) * circumference;
    const dbSize = safeFinite(row.dbSizeMb);
    const sub = dbSize !== null
      ? (maxDbSizeMb ? `${dbSize.toLocaleString("en-US", { maximumFractionDigits: 1 })} / ${maxDbSizeMb} MB` : `${dbSize.toLocaleString("en-US", { maximumFractionDigits: 1 })} MB`)
      : `${safeInteger(row.cards, 0).toLocaleString("en-US")} / ${cap ? cap.toLocaleString("en-US") : "—"}`;
    const tip = `${row.id}: ${pct}% of cap (${safeInteger(row.cards, 0).toLocaleString("en-US")} / ${cap ? cap.toLocaleString("en-US") : "no cap"})${dbSize !== null ? ` · ${dbSize} MB` : ""}`;
    return `<div class="gauge-tile" data-tooltip="${escapeHtml(tip)}">`
      + `<svg class="viz-svg viz-gauge" viewBox="0 0 100 100" role="img" aria-label="${escapeHtml(tip)}">`
      + `<desc>Radial capacity gauge for ${escapeHtml(row.id)} at ${pct} percent.</desc>`
      + `<circle cx="50" cy="50" r="${radius}" fill="none" stroke="var(--border)" stroke-width="9"/>`
      + `<circle cx="50" cy="50" r="${radius}" fill="none" stroke="${color}" stroke-width="9" stroke-dasharray="${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}" stroke-linecap="round" transform="rotate(-90 50 50)"/>`
      + `<text x="50" y="54" text-anchor="middle" class="gauge-pct">${pct}%</text>`
      + `</svg>`
      + `<code class="gauge-name">${escapeHtml(truncate(row.id, 14))}</code>`
      + `<span class="hint gauge-sub">${escapeHtml(sub)}</span>`
      + `</div>`;
  }).join("");

  return `<article class="card card-wide viz-card" aria-labelledby="viz-gauges-title">
<div class="card-heading"><div class="title-with-tip"><h3 id="viz-gauges-title">GC Capacity Headroom Gauges</h3>${renderHelpTip("GC Headroom Gauges", "Shows how close the largest agent stores are to gc.maxMemoryCount (and gc.maxDbSizeMb when configured).", "Read-only — change caps on the Garbage Collection feature card.")}</div><span class="hint">Green &lt;70% · Amber 70–89% · Red &ge;90%</span></div>
<div class="gauge-grid">${tiles}</div>
</article>`;
}

/**
 * Supersession Recall Latency & Backfill Visual Bars (pure inline SVG).
 */
export function renderSsrSupersessionChartSvg(summary) {
  const agents = asArray(summary?.byAgent).filter((entry) => asObject(entry) && typeof entry.agentId === "string");
  if (agents.length === 0) return "";

  const rows = agents.slice(0, 8);
  const maxAvg = Math.max(1, ...rows.map((r) => safeFinite(r.avgMs, 0)));
  const hasBackfill = rows.some((r) => r.backfill && typeof r.backfill === "object");
  const rowH = hasBackfill ? 38 : 28;
  const height = 12 + rows.length * rowH + 6;
  const labelW = 112;
  const barX = labelW + 8;
  const barMaxW = 240;
  const valX = 492;

  const svgRows = rows.map((entry, idx) => {
    const y = 10 + idx * rowH;
    const avg = safeFinite(entry.avgMs);
    const rate = safeFinite(entry.timeoutRate);
    const barW = avg !== null && avg > 0 ? Math.max(4, Math.round((avg / maxAvg) * barMaxW)) : 0;
    const ratePct = rate !== null ? `${(rate * 100).toFixed(1)}% timeout` : "0% timeout";
    const fill = rate !== null && rate >= 0.1 ? "var(--danger)" : rate !== null && rate >= 0.03 ? "var(--warn)" : "var(--info)";

    let backfillBar = "";
    if (hasBackfill && entry.backfill && typeof entry.backfill === "object") {
      const eligible = safeInteger(entry.backfill.eligibleRows, 0);
      const checked = safeInteger(entry.backfill.checkedRows, 0);
      const bfPct = entry.backfill.done ? 100 : eligible > 0 ? Math.min(100, Math.round((checked / eligible) * 100)) : 0;
      const bfW = Math.round((bfPct / 100) * barMaxW);
      backfillBar = `<rect x="${barX}" y="${y + 21}" width="${barMaxW}" height="5" rx="2.5" class="bar-track"/>`
        + (bfW > 0 ? `<rect x="${barX}" y="${y + 21}" width="${bfW}" height="5" rx="2.5" fill="var(--ok)"/>` : "")
        + `<text x="${valX}" y="${y + 26}" text-anchor="end" class="bar-sub-val">Backfill ${bfPct}%</text>`;
    }

    const avgLabel = avg === null ? "—" : `${avg.toFixed(1)} ms`;
    return `<g class="bar-row">`
      + `<text x="${labelW}" y="${y + 14}" text-anchor="end" class="bar-label">${escapeHtml(truncate(entry.agentId, 14))}</text>`
      + `<rect x="${barX}" y="${y + 4}" width="${barMaxW}" height="12" rx="4" class="bar-track"/>`
      + (barW > 0 ? `<rect x="${barX}" y="${y + 4}" width="${barW}" height="12" rx="4" fill="${fill}"/>` : "")
      + `<text x="${valX}" y="${y + 14}" text-anchor="end" class="bar-value">${escapeHtml(`${avgLabel} · ${ratePct}`)}</text>`
      + backfillBar
      + `</g>`;
  }).join("");

  return `<div class="viz-sup-wrap"><div class="title-with-tip" style="margin-bottom:6px"><span class="hint"><strong>Supersession Latency &amp; Backfill</strong></span>${renderHelpTip("Supersession Metrics", "Compares average lookup duration (ms), timeout rate, and background backfill progress across agents since gateway start.", "Read-only telemetry — adjust timeout or mode on the Recall card.")}</div><svg class="viz-svg viz-bars" viewBox="0 0 500 ${height}" role="img" aria-label="Supersession recall latency and timeout rates by agent">
<desc>Horizontal bars comparing average supersession lookup latency in milliseconds, timeout rate, and optional backfill progress per agent.</desc>
${svgRows}
</svg></div>`;
}
