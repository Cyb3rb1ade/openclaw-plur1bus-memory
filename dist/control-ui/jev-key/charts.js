/**
 * dist/control-ui/jev-key/charts.js
 *
 * Zero-dependency, CSP-safe, XSS-safe interactive SVG visualization library
 * for the native PLUR1BUS OpenClaw Control UI SPA.
 *
 * Security invariants:
 * - Strictly uses `document.createElementNS(SVG_NS, ...)` and `textContent`.
 * - ZERO raw HTML string parsing or inline script attributes.
 * - Theme-aware across Dark & Light via OpenClaw / `.plur1bus-app` CSS variables.
 */

import { formatBytes, formatNumber, localizeValueLabel } from "./i18n.js";

const SVG_NS = "http://www.w3.org/2000/svg";
let sparklineGradSeq = 1;

function htmlEl(doc, tag, attrs = null, ...children) {
  const node = doc.createElement(tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === "className") node.className = String(val);
      else if (key === "text") node.textContent = String(val);
      else if (key === "style" && typeof val === "object") Object.assign(node.style, val);
      else if (key.startsWith("on") && typeof val === "function") node.addEventListener(key.slice(2).toLowerCase(), val);
      else if (key === "disabled" || key === "checked" || key === "selected") node[key] = Boolean(val);
      else node.setAttribute(key, val === true ? "" : String(val));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" || typeof child === "number" ? doc.createTextNode(String(child)) : child);
  }
  return node;
}

export function svgEl(doc, tag, attrs = null, ...children) {
  const node = typeof doc.createElementNS === "function"
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag);
  if (attrs) {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === undefined || val === null || val === false) continue;
      if (key === "text") node.textContent = String(val);
      else if (key === "className") node.setAttribute("class", String(val));
      else if (key === "style" && typeof val === "object") Object.assign(node.style, val);
      else if (key.startsWith("on") && typeof val === "function") node.addEventListener(key.slice(2).toLowerCase(), val);
      else node.setAttribute(key, val === true ? "" : String(val));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === "string" || typeof child === "number" ? doc.createTextNode(String(child)) : child);
  }
  return node;
}

function truncateText(text, max = 18) {
  const s = String(text || "");
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function toneColor(state) {
  if (state === "running" || state === "ready" || state === "ok") return "var(--pb-ok)";
  if (state === "pending" || state === "info") return "var(--pb-info)";
  if (state === "blocked" || state === "warn" || state === "degraded") return "var(--pb-warn)";
  if (state === "danger" || state === "failed") return "var(--pb-danger)";
  return "var(--pb-muted)";
}

function polarToCartesian(cx, cy, r, angleDeg) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function describeArc(cx, cy, r, startAngle, endAngle) {
  const start = polarToCartesian(cx, cy, r, endAngle);
  const end = polarToCartesian(cx, cy, r, startAngle);
  const largeArc = endAngle - startAngle <= 180 ? "0" : "1";
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 0 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

function findCard(featureCards, id) {
  return Array.isArray(featureCards) ? featureCards.find((c) => c.id === id) || null : null;
}

function findSetting(settingsByCard, cardId, settingId) {
  const list = settingsByCard?.get?.(cardId);
  if (!Array.isArray(list)) return null;
  return list.find((s) => s.id === settingId) || null;
}

function cardNodeState(card, pendingSet, extraPendingKeys = []) {
  const hasPending = extraPendingKeys.some((k) => pendingSet?.has?.(k))
    || (card?.feature && pendingSet?.has?.(`feature.${card.feature}`));
  if (hasPending) return "pending";
  if (!card) return "off";
  if (card.effective === true) return "running";
  if (card.configured === true) return "blocked";
  return "off";
}

/* --------------------------------------------------------------------------
 * 1. Interactive Memory Pipeline Architecture Graphic
 * -------------------------------------------------------------------------- */
export function renderPipelineDiagram(doc, {
  status = {},
  featureCards = [],
  settingsByCard = new Map(),
  pendingSet = new Set(),
  t,
  lang = "en",
  onNodeClick,
}) {
  const health = status.memoryHealth || {};
  const byAgent = Array.isArray(health.cards?.byAgent) ? health.cards.byAgent : [];
  const counted = byAgent.filter((entry) => Number.isSafeInteger(entry?.cards));
  const totalCards = counted.length ? counted.reduce((sum, entry) => sum + entry.cards, 0) : null;

  const captureCard = findCard(featureCards, "capture");
  const recallCard = findCard(featureCards, "recall");
  const rerankerCard = findCard(featureCards, "reranker");
  const emotionCard = findCard(featureCards, "emotion-t3");
  const skillCard = findCard(featureCards, "skill-miner");
  const obsidianCard = findCard(featureCards, "obsidian");

  const chunkMode = status.captureChunking?.mode || "beides";
  const emb = status.providers?.embedding || {};
  const rr = status.providers?.reranker || null;
  const lexicalModeSetting = findSetting(settingsByCard, "recall", "recall.lexicalArm.mode");
  const lexicalFallbackSetting = findSetting(settingsByCard, "recall", "recall.lexicalArm.enabled")
    || findSetting(settingsByCard, "recall", "recall.hybrid.enabled");
  const lexicalMode = typeof lexicalModeSetting?.value === "string"
    ? lexicalModeSetting.value
    : (lexicalFallbackSetting?.value === true ? "on" : "off");
  const lexicalMetric = lexicalMode === "on"
    ? t("pipeLexicalOn")
    : lexicalMode === "shadow"
      ? t("pipeLexicalShadow")
      : (recallCard?.effective ? t("pipeVectorOnly") : t("off"));
  const supSetting = findSetting(settingsByCard, "recall", "recall.supersession.mode");
  const supMode = typeof supSetting?.value === "string"
    ? supSetting.value
    : (status.supersessionRecall?.total ? "on" : "off");
  const pendingSkills = Number(status.skillWorkshop?.counts?.pending) || 0;
  const activeSkills = Number(status.skillWorkshop?.counts?.active) || 0;
  const vault = status.obsidianVault || {};

  const embState = pendingSet.has("embedding.profile") || pendingSet.has("modelPreparation.profile")
    ? "pending"
    : (emb.provider ? "running" : "blocked");
  const dbState = health.status === "ready" ? "running" : health.status === "degraded" ? "blocked" : "off";
  const supState = pendingSet.has("recall.supersession.mode")
    ? "pending"
    : (supMode === "on" || supMode === "shadow" ? "running" : "off");
  const rrState = pendingSet.has("reranker")
    ? "pending"
    : (!rr?.provider || rr.provider === "disabled" ? "off" : cardNodeState(rerankerCard, pendingSet));
  const promptState = recallCard?.effective === true ? "running" : "off";
  const vaultState = vault.confirmed === true || (vault.configured && vault.confirmationRequired === false)
    ? "running"
    : vault.configured === true ? "blocked" : cardNodeState(obsidianCard, pendingSet);

  const chunkLabel = chunkMode === "automatisch"
    ? t("pipeAutoJev")
    : chunkMode === "geteilt"
      ? t("pipeChunkParts")
      : chunkMode === "ganz"
        ? t("pipeChunkWhole")
        : t("pipeChunkBoth");
  const supModeLabel = localizeValueLabel(null, supMode, lang, t);

  const nodes = [
    {
      id: "capture",
      x: 16, y: 24, w: 126, h: 66,
      title: t("pipeCapture"),
      metric: chunkLabel,
      state: cardNodeState(captureCard, pendingSet, ["capture.chunking", "capture.jevKey"]),
      detail: `${t("pipeCaptureDetail")} · ${chunkLabel}`,
      target: { tab: "features", q: "Capture" },
    },
    {
      id: "embedding",
      x: 164, y: 24, w: 126, h: 66,
      title: t("pipeEmbedding"),
      metric: emb.dimensions ? `${emb.dimensions}d · ${truncateText(emb.provider || "local", 9)}` : "—",
      state: embState,
      detail: `${emb.model || "—"} (${emb.dimensions || "?"}d)`,
      target: { tab: "embeddings" },
    },
    {
      id: "lancedb",
      x: 312, y: 24, w: 126, h: 66,
      title: t("pipeLanceDb"),
      metric: `${formatNumber(totalCards, lang)} ${t("pipeCardsShort")}`,
      state: dbState,
      detail: `${formatNumber(totalCards, lang)} ${t("pipeCardsShort")} · ${formatBytes(health.storage?.bytes, lang)} · ${byAgent.length} ${t("pipePartitionsShort")}`,
      target: { tab: "overview", scrollToPartitions: true },
    },
    {
      id: "recall",
      x: 460, y: 24, w: 126, h: 66,
      title: t("pipeRecall"),
      metric: lexicalMetric,
      state: cardNodeState(recallCard, pendingSet, ["recall.lexicalArm.mode", "recall.lexicalArm.enabled"]),
      detail: `${t("pipeRecallDetail")} · ${lexicalMetric}`,
      target: { tab: "features", q: "Recall" },
    },
    {
      id: "supersession",
      x: 608, y: 24, w: 126, h: 66,
      title: t("pipeSupersession"),
      metric: t("pipeModePrefix", { mode: supModeLabel.toLowerCase() }),
      state: supState,
      detail: status.supersessionRecall?.total
        ? `${t("pipeSupersessionDetail")} · ${supModeLabel} · ${Number(status.supersessionRecall.total.avgMs || 0).toFixed(1)} ms ${t("colAvg")}`
        : `${t("pipeSupersessionDetail")} · ${supModeLabel}`,
      target: { tab: "features", q: "supersession" },
    },
    {
      id: "reranker",
      x: 756, y: 24, w: 126, h: 66,
      title: t("pipeReranker"),
      metric: truncateText(rr?.provider || t("off"), 15),
      state: rrState,
      detail: rr?.model ? `${rr.provider}: ${rr.model}` : (rr?.provider || t("statusDisabled")),
      target: { tab: "features", q: "Reranker" },
    },
    {
      id: "prompt",
      x: 904, y: 24, w: 120, h: 66,
      title: t("pipePrompt"),
      metric: `${(status.chatModels?.agents || []).length || byAgent.length} ${t("pipeAgentsShort")}`,
      state: promptState,
      detail: t("pipePromptDetail"),
      target: { tab: "models" },
    },
    // Side branches (Row 2)
    {
      id: "emotion",
      x: 112, y: 152, w: 170, h: 64,
      title: t("pipeEmotion"),
      metric: status.captureChunking?.jevKey ? t("pipeJevReady") : (emotionCard?.effective ? t("statusEnabled") : t("off")),
      state: cardNodeState(emotionCard, pendingSet),
      detail: t("pipeEmotionDetail"),
      target: { tab: "features", cat: "emotion", q: "" },
    },
    {
      id: "skills",
      x: 422, y: 152, w: 186, h: 64,
      title: t("pipeSkillMiner"),
      metric: pendingSkills > 0 ? t("pipeSkillsPending", { n: pendingSkills }) : t("pipeSkillsActive", { n: activeSkills }),
      state: pendingSkills > 0 ? "pending" : cardNodeState(skillCard, pendingSet),
      detail: t("pipeSkillsDetail", { pending: pendingSkills, active: activeSkills }),
      target: { tab: "skills" },
    },
    {
      id: "obsidian",
      x: 734, y: 152, w: 186, h: 64,
      title: t("pipeObsidian"),
      metric: vault.confirmed ? t("statusReady") : (vault.candidates ? `${vault.candidates} ${t("pipeDetectedShort")}` : t("off")),
      state: vaultState,
      detail: t("pipeObsidianDetail"),
      target: { tab: "workspaces" },
    },
  ];

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = [
    ["capture", "embedding", false],
    ["embedding", "lancedb", false],
    ["lancedb", "recall", false],
    ["recall", "supersession", false],
    ["supersession", "reranker", false],
    ["reranker", "prompt", false],
    // Side branch curves
    ["capture", "emotion", true],
    ["lancedb", "skills", true],
    ["lancedb", "obsidian", true],
  ];

  const tooltip = htmlEl(doc, "div", { className: "pb-chart-tooltip", role: "status" },
    htmlEl(doc, "span", { className: "pb-muted", text: t("pipeHoverHint") }),
  );

  const setTooltip = (node) => {
    tooltip.textContent = "";
    if (!node) {
      tooltip.appendChild(htmlEl(doc, "span", { className: "pb-muted", text: t("pipeHoverHint") }));
      return;
    }
    tooltip.appendChild(htmlEl(doc, "strong", { text: node.title }));
    tooltip.appendChild(doc.createTextNode(` — ${node.detail} `));
    tooltip.appendChild(htmlEl(doc, "span", { className: "pb-muted", text: `(${t("pipeClickHint")})` }));
  };

  const markerId = "pb-arrow-head";
  const defs = svgEl(doc, "defs", null,
    svgEl(doc, "marker", {
      id: markerId,
      viewBox: "0 0 10 10",
      refX: "8",
      refY: "5",
      markerWidth: "6",
      markerHeight: "6",
      orient: "auto-start-reverse",
    }, svgEl(doc, "path", { d: "M 0 1 L 10 5 L 0 9 z", fill: "var(--pb-border-strong)" })),
  );

  const edgeNodes = edges.map(([fromId, toId, curved]) => {
    const a = byId.get(fromId);
    const b = byId.get(toId);
    const active = a.state !== "off" && b.state !== "off";
    let d;
    if (!curved) {
      const x1 = a.x + a.w;
      const y1 = a.y + a.h / 2;
      const x2 = b.x - 4;
      const y2 = b.y + b.h / 2;
      d = `M ${x1} ${y1} L ${x2} ${y2}`;
    } else {
      const x1 = a.x + a.w / 2;
      const y1 = a.y + a.h;
      const x2 = b.x + b.w / 2;
      const y2 = b.y - 4;
      const midY = (y1 + y2) / 2;
      d = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
    }
    return svgEl(doc, "path", {
      d,
      fill: "none",
      className: `pb-pipe-edge${active ? " is-active" : ""}`,
      stroke: active ? "var(--pb-accent)" : "var(--pb-border-strong)",
      "stroke-width": active ? "2" : "1.5",
      "stroke-opacity": active ? "0.65" : "0.45",
      "marker-end": `url(#${markerId})`,
    });
  });

  const nodeGroups = nodes.map((node) => {
    const color = toneColor(node.state);
    const activate = () => onNodeClick?.(node.target, node);
    const g = svgEl(doc, "g", {
      className: `pb-pipe-node is-${node.state}`,
      role: "button",
      tabindex: "0",
      "data-pipeline-node": node.id,
      "aria-label": `${node.title}: ${node.metric}. ${t("pipeClickHint")}`,
      onClick: activate,
      onMouseenter: () => setTooltip(node),
      onMouseleave: () => setTooltip(null),
      onFocus: () => setTooltip(node),
      onBlur: () => setTooltip(null),
      onKeydown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      },
    },
      svgEl(doc, "rect", {
        x: node.x,
        y: node.y,
        width: node.w,
        height: node.h,
        rx: "10",
        ry: "10",
        className: "pb-pipe-box",
        fill: "var(--pb-card)",
        stroke: color,
        "stroke-width": node.state === "off" ? "1.2" : "1.8",
      }),
      svgEl(doc, "circle", {
        cx: node.x + 14,
        cy: node.y + 22,
        r: "4.5",
        fill: color,
        className: node.state === "pending" ? "pb-pipe-dot-pulse" : undefined,
      }),
      svgEl(doc, "text", {
        x: node.x + 25,
        y: node.y + 26,
        fill: "var(--pb-text-strong)",
        "font-size": "11.5",
        "font-weight": "650",
        text: truncateText(node.title, Math.floor((node.w - 28) / 6.5)),
      }),
      svgEl(doc, "text", {
        x: node.x + 14,
        y: node.y + 49,
        fill: "var(--pb-muted)",
        "font-size": "11",
        className: "pb-svg-mono",
        text: truncateText(node.metric, Math.floor((node.w - 22) / 6.5)),
      }),
    );
    return g;
  });

  const svg = svgEl(doc, "svg", {
    viewBox: "0 0 1040 232",
    className: "pb-svg pb-pipeline-svg",
    role: "img",
    "aria-label": t("chartPipelineTitle"),
  }, defs, ...edgeNodes, ...nodeGroups);

  return htmlEl(doc, "div", { className: "pb-chart-box" },
    htmlEl(doc, "div", { className: "pb-svg-scroll" }, svg),
    tooltip,
  );
}

/* --------------------------------------------------------------------------
 * 2. Interactive Feature Status Donut Chart
 * -------------------------------------------------------------------------- */
export function renderFeatureDonut(doc, {
  featureCards = [],
  settingsByCard = new Map(),
  pendingSet = new Set(),
  t,
  onSelectFilter,
}) {
  let running = 0;
  let blocked = 0;
  let off = 0;
  let pending = 0;

  // Mutually exclusive buckets for slices so total === featureCards.length,
  // while legend shows exact filter counts matching Features & Switches.
  let sliceRunning = 0;
  let sliceBlocked = 0;
  let sliceOff = 0;
  let slicePending = 0;

  for (const card of featureCards) {
    const cardSettings = settingsByCard?.get?.(card.id) || [];
    const isPending = cardSettings.some((s) => pendingSet.has(s.id))
      || (card.id === "capture" && (pendingSet.has("capture.chunking") || pendingSet.has("capture.jevKey")))
      || (card.id === "reranker" && pendingSet.has("reranker"))
      || (card.id === "embedding" && (pendingSet.has("embedding.profile") || pendingSet.has("modelPreparation.profile")));
    if (isPending) pending += 1;
    if (card.effective === true) running += 1;
    else if (card.configured === true) blocked += 1;
    else off += 1;

    if (isPending) slicePending += 1;
    else if (card.effective === true) sliceRunning += 1;
    else if (card.configured === true) sliceBlocked += 1;
    else sliceOff += 1;
  }

  const total = featureCards.length;
  const segments = [
    { id: "running", label: t("filterRunning"), count: running, sliceCount: sliceRunning, color: "var(--pb-ok)" },
    { id: "pending", label: t("filterPending"), count: pending, sliceCount: slicePending, color: "var(--pb-info)" },
    { id: "blocked", label: t("filterBlocked"), count: blocked, sliceCount: sliceBlocked, color: "var(--pb-warn)" },
    { id: "off", label: t("filterOff"), count: off, sliceCount: sliceOff, color: "var(--pb-muted)" },
  ];

  const cx = 88;
  const cy = 88;
  const r = 64;
  const strokeW = 18;
  const circumference = 2 * Math.PI * r;

  const centerMain = svgEl(doc, "text", {
    x: cx,
    y: cy - 3,
    "text-anchor": "middle",
    fill: "var(--pb-text-strong)",
    "font-size": "20",
    "font-weight": "700",
    className: "pb-svg-num",
    text: `${running}/${total}`,
  });
  const centerSub = svgEl(doc, "text", {
    x: cx,
    y: cy + 16,
    "text-anchor": "middle",
    fill: "var(--pb-muted)",
    "font-size": "11",
    text: t("chartDonutActive"),
  });

  const tooltip = htmlEl(doc, "div", { className: "pb-chart-tooltip", role: "status" },
    htmlEl(doc, "span", { className: "pb-muted", text: t("chartDonutHint") }),
  );

  const highlightSeg = (seg) => {
    if (!seg) {
      centerMain.textContent = `${running}/${total}`;
      centerSub.textContent = t("chartDonutActive");
      tooltip.textContent = "";
      tooltip.appendChild(htmlEl(doc, "span", { className: "pb-muted", text: t("chartDonutHint") }));
      return;
    }
    const pct = total > 0 ? Math.round((seg.count / total) * 100) : 0;
    centerMain.textContent = String(seg.count);
    centerSub.textContent = seg.label;
    tooltip.textContent = `${seg.label}: ${seg.count} (${pct}%) — ${t("chartDonutClick")}`;
  };

  const track = svgEl(doc, "circle", {
    cx, cy, r,
    fill: "none",
    stroke: "var(--pb-surface-2)",
    "stroke-width": strokeW,
  });

  let offset = 0;
  const arcNodes = [];
  for (const seg of segments) {
    if (total <= 0 || seg.sliceCount <= 0) continue;
    const frac = seg.sliceCount / total;
    const len = frac * circumference;
    const gap = segments.filter((s) => s.sliceCount > 0).length > 1 ? Math.min(3, len * 0.15) : 0;
    const dash = Math.max(1, len - gap);
    const arc = svgEl(doc, "circle", {
      cx, cy, r,
      fill: "none",
      stroke: seg.color,
      "stroke-width": strokeW,
      "stroke-dasharray": `${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}`,
      "stroke-dashoffset": (-offset).toFixed(2),
      transform: `rotate(-90 ${cx} ${cy})`,
      className: "pb-donut-arc",
      role: "button",
      tabindex: "0",
      "data-donut-state": seg.id,
      "aria-label": `${seg.label}: ${seg.count}`,
      onClick: () => onSelectFilter?.(seg.id),
      onMouseenter: () => highlightSeg(seg),
      onMouseleave: () => highlightSeg(null),
      onFocus: () => highlightSeg(seg),
      onBlur: () => highlightSeg(null),
      onKeydown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelectFilter?.(seg.id);
        }
      },
    });
    arcNodes.push(arc);
    offset += len;
  }

  const svg = svgEl(doc, "svg", {
    viewBox: "0 0 176 176",
    className: "pb-svg pb-donut-svg",
    role: "img",
    "aria-label": t("chartDonutTitle"),
  }, track, ...arcNodes, centerMain, centerSub);

  const legend = htmlEl(doc, "div", { className: "pb-donut-legend" },
    segments.map((seg) => htmlEl(doc, "button", {
      type: "button",
      className: "pb-legend-btn",
      "data-donut-legend": seg.id,
      onClick: () => onSelectFilter?.(seg.id),
      onMouseenter: () => highlightSeg(seg),
      onMouseleave: () => highlightSeg(null),
      onFocus: () => highlightSeg(seg),
      onBlur: () => highlightSeg(null),
    },
      htmlEl(doc, "span", { className: "pb-legend-swatch", style: { background: seg.color } }),
      htmlEl(doc, "span", { className: "pb-legend-label", text: seg.label }),
      htmlEl(doc, "span", { className: "pb-legend-count pb-num", text: String(seg.count) }),
    )),
  );

  return htmlEl(doc, "div", { className: "pb-chart-box" },
    htmlEl(doc, "div", { className: "pb-donut-layout" }, svg, legend),
    tooltip,
  );
}

/* --------------------------------------------------------------------------
 * 3. Interactive Top Agent Partitions & Storage Horizontal Bar Chart
 * -------------------------------------------------------------------------- */
export function renderPartitionBarChart(doc, {
  byAgent = [],
  gcAgents = [],
  storageComplete = true,
  metric = "cards",
  selectedQuery = "",
  onMetricChange,
  onSelectAgent,
  t,
  lang = "en",
}) {
  const gcMap = new Map(
    (Array.isArray(gcAgents) ? gcAgents : [])
      .filter((g) => g && typeof g.id === "string")
      .map((g) => [g.id, g]),
  );

  const combined = (Array.isArray(byAgent) ? byAgent : [])
    .filter((a) => a && typeof a.id === "string")
    .map((a) => {
      const gc = gcMap.get(a.id);
      return {
        id: a.id,
        cards: Number.isSafeInteger(a.cards) ? a.cards : 0,
        dbSizeMb: typeof gc?.dbSizeMb === "number" && Number.isFinite(gc.dbSizeMb) ? gc.dbSizeMb : null,
      };
    });

  const hasAnyStorage = combined.some((r) => r.dbSizeMb !== null && r.dbSizeMb > 0);
  const effectiveMetric = metric === "storage" ? "storage" : "cards";

  const sorted = combined
    .slice()
    .sort((a, b) => {
      if (effectiveMetric === "storage") {
        return ((b.dbSizeMb ?? -1) - (a.dbSizeMb ?? -1)) || (b.cards - a.cards);
      }
      return (b.cards - a.cards) || a.id.localeCompare(b.id);
    });

  const nonZero = sorted.filter((r) => (effectiveMetric === "storage" ? (r.dbSizeMb ?? 0) > 0 : r.cards > 0));
  const topRows = (nonZero.length ? nonZero : sorted).slice(0, 8);
  const totalVal = topRows.reduce((s, r) => s + (effectiveMetric === "storage" ? (r.dbSizeMb ?? 0) : r.cards), 0);
  const maxVal = topRows.reduce((m, r) => Math.max(m, effectiveMetric === "storage" ? (r.dbSizeMb ?? 0) : r.cards), 0);

  const toggle = htmlEl(doc, "div", { className: "pb-segmented", role: "radiogroup", "aria-label": t("chartPartitionsMetric") },
    [
      ["cards", t("chartMetricCards")],
      ["storage", t("chartMetricStorage")],
    ].map(([id, label]) => htmlEl(doc, "button", {
      type: "button",
      role: "radio",
      "aria-checked": effectiveMetric === id ? "true" : "false",
      "data-chart-metric": id,
      className: `pb-seg-btn${effectiveMetric === id ? " is-active" : ""}`,
      text: label,
      onClick: () => { if (effectiveMetric !== id) onMetricChange?.(id); },
    })),
  );

  const tooltip = htmlEl(doc, "div", { className: "pb-chart-tooltip", role: "status" },
    htmlEl(doc, "span", { className: "pb-muted", text: t("chartPartitionsHint") }),
  );

  const setTip = (row) => {
    tooltip.textContent = "";
    if (!row) {
      tooltip.appendChild(htmlEl(doc, "span", { className: "pb-muted", text: t("chartPartitionsHint") }));
      return;
    }
    const share = totalVal > 0
      ? `${(((effectiveMetric === "storage" ? (row.dbSizeMb ?? 0) : row.cards) / totalVal) * 100).toFixed(1)}%`
      : "0%";
    const sizeText = row.dbSizeMb !== null ? ` · ${row.dbSizeMb.toFixed(1)} MB` : "";
    tooltip.appendChild(htmlEl(doc, "strong", { text: row.id }));
    tooltip.appendChild(doc.createTextNode(`: ${formatNumber(row.cards, lang)} ${t("pipeCardsShort")} (${share})${sizeText} — ${t("chartPartitionsClick")}`));
  };

  let bodyNode;
  if (!topRows.length || (effectiveMetric === "storage" && !hasAnyStorage)) {
    bodyNode = htmlEl(doc, "div", { className: "pb-empty", text: effectiveMetric === "storage" ? t("chartStorageUnavailable") : t("partitionsEmpty") });
  } else {
    const rowH = 30;
    const svgH = Math.max(84, topRows.length * rowH + 10);
    const labelW = 128;
    const barMaxW = 285;
    const barX = labelW + 8;

    const bars = topRows.map((row, idx) => {
      const y = 6 + idx * rowH;
      const val = effectiveMetric === "storage" ? (row.dbSizeMb ?? 0) : row.cards;
      const pct = totalVal > 0 ? Math.round((val / totalVal) * 100) : 0;
      const w = maxVal > 0 ? Math.max(4, Math.round((val / maxVal) * barMaxW)) : 4;
      const isSelected = selectedQuery && selectedQuery.trim().toLowerCase() === row.id.toLowerCase();
      const valLabel = effectiveMetric === "storage"
        ? `${val.toFixed(1)} MB (${pct}%)`
        : `${formatNumber(val, lang)} (${pct}%)`;

      const activate = () => onSelectAgent?.(row.id);
      return svgEl(doc, "g", {
        className: `pb-bar-row${isSelected ? " is-selected" : ""}`,
        role: "button",
        tabindex: "0",
        "data-partition-bar": row.id,
        "aria-label": `${row.id}: ${valLabel}`,
        onClick: activate,
        onMouseenter: () => setTip(row),
        onMouseleave: () => setTip(null),
        onFocus: () => setTip(row),
        onBlur: () => setTip(null),
        onKeydown: (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            activate();
          }
        },
      },
        svgEl(doc, "text", {
          x: labelW,
          y: y + 17,
          "text-anchor": "end",
          fill: isSelected ? "var(--pb-accent)" : "var(--pb-text-strong)",
          "font-size": "12",
          "font-weight": isSelected ? "700" : "500",
          className: "pb-svg-mono",
          text: truncateText(row.id, 17),
        }),
        svgEl(doc, "rect", {
          x: barX,
          y: y + 5,
          width: barMaxW,
          height: 16,
          rx: "5",
          fill: "var(--pb-surface-2)",
        }),
        svgEl(doc, "rect", {
          x: barX,
          y: y + 5,
          width: w,
          height: 16,
          rx: "5",
          className: "pb-bar-fill",
          fill: isSelected ? "var(--pb-ok)" : "var(--pb-accent)",
        }),
        svgEl(doc, "text", {
          x: barX + barMaxW + 10,
          y: y + 17,
          fill: "var(--pb-muted)",
          "font-size": "11.5",
          className: "pb-svg-num",
          text: valLabel,
        }),
      );
    });

    bodyNode = svgEl(doc, "svg", {
      viewBox: `0 0 540 ${svgH}`,
      className: "pb-svg pb-bars-svg",
      role: "img",
      "aria-label": t("chartPartitionsTitle"),
    }, ...bars);
  }

  return htmlEl(doc, "div", { className: "pb-chart-box" },
    htmlEl(doc, "div", { className: "pb-row", style: { justifyContent: "space-between" } },
      toggle,
      effectiveMetric === "storage" && !storageComplete
        ? htmlEl(doc, "span", { className: "pb-muted pb-text-sm", text: t("kpiLowerBound") })
        : null,
    ),
    bodyNode,
    tooltip,
  );
}

/* --------------------------------------------------------------------------
 * 4. GC Capacity & Headroom Radial Gauges
 * -------------------------------------------------------------------------- */
export function renderCapacityGauges(doc, { gc = {}, pressure = null, t, lang = "en" }) {
  const gauges = [];

  if (pressure && Number(pressure.criticalBytes) > 0) {
    const pct = Math.min(100, Math.max(0, Math.round(((pressure.rssBytes || 0) / pressure.criticalBytes) * 100)));
    gauges.push({
      id: "rss",
      title: t("gaugeProcessRss"),
      pct,
      sub: `${formatBytes(pressure.rssBytes, lang)} / ${formatBytes(pressure.criticalBytes, lang)}`,
      detail: `RSS ${formatBytes(pressure.rssBytes, lang)} · ${t("lblHeapUsed")} ${formatBytes(pressure.heapUsedBytes, lang)} · ${t("lblCritical")} ${formatBytes(pressure.criticalBytes, lang)}`,
    });
  }

  const gcAgents = Array.isArray(gc.agents) ? gc.agents : [];
  const ranked = gcAgents
    .filter((a) => a && typeof a.id === "string" && a.cards !== null) // null: count unknown, not 0 %
    .map((a) => {
      const countPct = Number.isFinite(a.usedPct) ? a.usedPct : (gc.maxMemoryCount ? Math.round(((a.cards || 0) / gc.maxMemoryCount) * 100) : null);
      const sizePct = typeof a.dbSizeMb === "number" && gc.maxDbSizeMb ? Math.round((a.dbSizeMb / gc.maxDbSizeMb) * 100) : null;
      const pct = Math.max(countPct ?? 0, sizePct ?? 0);
      return { ...a, pct: Math.min(100, Math.max(0, pct)), countPct, sizePct };
    })
    .sort((a, b) => b.pct - a.pct)
    .slice(0, pressure ? 3 : 4);

  for (const ag of ranked) {
    gauges.push({
      id: `gc:${ag.id}`,
      title: ag.id,
      pct: ag.pct,
      sub: gc.maxMemoryCount
        ? `${formatNumber(ag.cards, lang)} / ${formatNumber(gc.maxMemoryCount, lang)}`
        : (typeof ag.dbSizeMb === "number" ? `${ag.dbSizeMb.toFixed(1)} MB` : formatNumber(ag.cards, lang)),
      detail: `${ag.id}: ${formatNumber(ag.cards, lang)} ${t("pipeCardsShort")}${typeof ag.dbSizeMb === "number" ? ` · ${ag.dbSizeMb.toFixed(1)} MB` : ""}${ag.archivedLastRun !== null && ag.archivedLastRun !== undefined ? ` · ${t("gaugeArchivedShort", { n: ag.archivedLastRun })}` : ""}`,
    });
  }

  if (!gauges.length) {
    return htmlEl(doc, "div", { className: "pb-empty", text: t("gcNoCap") });
  }

  const tooltip = htmlEl(doc, "div", { className: "pb-chart-tooltip", role: "status" },
    htmlEl(doc, "span", { className: "pb-muted", text: t("gaugeHoverHint") }),
  );

  const cards = gauges.map((g) => {
    const color = g.pct >= 90 ? "var(--pb-danger)" : g.pct >= 70 ? "var(--pb-warn)" : "var(--pb-ok)";
    const startAngle = -120;
    const endAngle = 120;
    const span = endAngle - startAngle;
    const valueAngle = startAngle + (span * Math.max(1, g.pct)) / 100;

    const svg = svgEl(doc, "svg", {
      viewBox: "0 0 144 104",
      className: "pb-svg pb-gauge-svg",
      role: "img",
      "aria-label": `${g.title}: ${g.pct}%`,
    },
      svgEl(doc, "path", {
        d: describeArc(72, 68, 46, startAngle, endAngle),
        fill: "none",
        stroke: "var(--pb-surface-2)",
        "stroke-width": "11",
        "stroke-linecap": "round",
      }),
      g.pct > 0
        ? svgEl(doc, "path", {
            d: describeArc(72, 68, 46, startAngle, valueAngle),
            fill: "none",
            stroke: color,
            "stroke-width": "11",
            "stroke-linecap": "round",
          })
        : null,
      svgEl(doc, "text", {
        x: 72,
        y: 66,
        "text-anchor": "middle",
        fill: "var(--pb-text-strong)",
        "font-size": "19",
        "font-weight": "700",
        className: "pb-svg-num",
        text: `${g.pct}%`,
      }),
      svgEl(doc, "text", {
        x: 72,
        y: 86,
        "text-anchor": "middle",
        fill: "var(--pb-muted)",
        "font-size": "10.5",
        className: "pb-svg-num",
        text: truncateText(g.sub, 18),
      }),
    );

    return htmlEl(doc, "div", {
      className: "pb-gauge-card",
      tabindex: "0",
      "data-gauge-id": g.id,
      onMouseenter: () => { tooltip.textContent = g.detail; },
      onMouseleave: () => {
        tooltip.textContent = "";
        tooltip.appendChild(htmlEl(doc, "span", { className: "pb-muted", text: t("gaugeHoverHint") }));
      },
      onFocus: () => { tooltip.textContent = g.detail; },
      onBlur: () => {
        tooltip.textContent = "";
        tooltip.appendChild(htmlEl(doc, "span", { className: "pb-muted", text: t("gaugeHoverHint") }));
      },
    },
      svg,
      htmlEl(doc, "div", { className: "pb-gauge-title pb-mono", text: g.title }),
    );
  });

  return htmlEl(doc, "div", { className: "pb-chart-box" },
    htmlEl(doc, "div", { className: "pb-gauge-grid" }, ...cards),
    tooltip,
  );
}

/* --------------------------------------------------------------------------
 * 5. Supersession Recall Latency & Backfill Visual Chart
 * -------------------------------------------------------------------------- */
export function renderSupersessionChart(doc, { supersessionRecall, t, lang = "en" }) {
  const byAgent = Array.isArray(supersessionRecall?.byAgent) ? supersessionRecall.byAgent : [];
  if (!byAgent.length) return null;

  const rows = byAgent
    .slice()
    .sort((a, b) => (Number(b.recalls) || 0) - (Number(a.recalls) || 0))
    .slice(0, 8);
  const maxMs = Math.max(10, ...rows.map((r) => Math.max(Number(r.avgMs) || 0, Number(r.maxMs) || 0)));
  const showBackfill = rows.some((r) => r.backfill);

  const rowH = showBackfill ? 38 : 28;
  const svgH = rows.length * rowH + 12;
  const labelW = 110;
  const barX = labelW + 10;
  const barW = 290;

  const tooltip = htmlEl(doc, "div", { className: "pb-chart-tooltip", role: "status" },
    htmlEl(doc, "span", { className: "pb-muted", text: t("chartSupersessionHint") }),
  );

  const svgRows = rows.map((row, i) => {
    const y = 6 + i * rowH;
    const avg = Number.isFinite(row.avgMs) ? row.avgMs : 0;
    const max = Number.isFinite(row.maxMs) ? row.maxMs : avg;
    const toPct = Number.isFinite(row.timeoutRate) ? row.timeoutRate * 100 : 0;
    const avgW = Math.max(3, Math.round((avg / maxMs) * barW));
    const maxPos = barX + Math.min(barW, Math.round((max / maxMs) * barW));
    const tone = toPct >= 10 ? "var(--pb-danger)" : toPct > 0 ? "var(--pb-warn)" : "var(--pb-info)";
    // The job counts eligible rows among the checked ones and knows no total, so there is no percentage before it is done.
    const bfDone = row.backfill?.done === true;
    const bfText = bfDone ? t("chartBackfillDone") : t("chartBackfillChecked", { n: formatNumber(Number(row.backfill?.checkedRows) || 0, lang) });

    const tip = `${row.agentId}: ${t("colAvg")} ${avg.toFixed(1)} ms · ${t("colMax")} ${Math.round(max)} ms · ${t("colTimeouts")} ${toPct.toFixed(1)}% (${row.timeouts ?? 0}/${row.recalls ?? 0})${row.backfill ? ` · ${t("chartBackfillShort")} ${bfText}` : ""}`;

    return svgEl(doc, "g", {
      tabindex: "0",
      "data-supersession-bar": row.agentId,
      onMouseenter: () => { tooltip.textContent = tip; },
      onMouseleave: () => {
        tooltip.textContent = "";
        tooltip.appendChild(htmlEl(doc, "span", { className: "pb-muted", text: t("chartSupersessionHint") }));
      },
      onFocus: () => { tooltip.textContent = tip; },
    },
      svgEl(doc, "text", {
        x: labelW,
        y: y + 15,
        "text-anchor": "end",
        fill: "var(--pb-text-strong)",
        "font-size": "11.5",
        className: "pb-svg-mono",
        text: truncateText(row.agentId, 15),
      }),
      svgEl(doc, "rect", {
        x: barX, y: y + 5, width: barW, height: 12, rx: "4", fill: "var(--pb-surface-2)",
      }),
      svgEl(doc, "rect", {
        x: barX, y: y + 5, width: avgW, height: 12, rx: "4", fill: tone,
      }),
      // Max latency tick mark
      svgEl(doc, "line", {
        x1: maxPos, y1: y + 3, x2: maxPos, y2: y + 19,
        stroke: "var(--pb-text-strong)", "stroke-width": "1.5", "stroke-opacity": "0.6",
      }),
      svgEl(doc, "text", {
        x: barX + barW + 10,
        y: y + 15,
        fill: "var(--pb-muted)",
        "font-size": "11",
        className: "pb-svg-num",
        text: `${avg.toFixed(1)} ms · ${toPct.toFixed(0)}% TO`,
      }),
      showBackfill && row.backfill
        ? [
            svgEl(doc, "rect", { x: barX, y: y + 21, width: barW, height: 6, rx: "3", fill: "var(--pb-surface-2)" }),
            bfDone ? svgEl(doc, "rect", { x: barX, y: y + 21, width: barW, height: 6, rx: "3", fill: "var(--pb-ok)", "data-backfill-done": row.agentId }) : null,
            svgEl(doc, "text", {
              x: barX + barW + 10,
              y: y + 27,
              fill: "var(--pb-muted)",
              "font-size": "10",
              className: "pb-svg-num",
              text: `${t("chartBackfillShort")} ${bfText} (${formatNumber(row.backfill.callsToday ?? 0, lang)}/d)`,
            }),
          ]
        : null,
    );
  });

  const svg = svgEl(doc, "svg", {
    viewBox: `0 0 560 ${svgH}`,
    className: "pb-svg pb-bars-svg",
    role: "img",
    "aria-label": t("supersessionTitle"),
  }, ...svgRows);

  return htmlEl(doc, "div", { className: "pb-chart-box" }, svg, tooltip);
}

/* --------------------------------------------------------------------------
 * 6. KPI Session Telemetry Sparkline
 * -------------------------------------------------------------------------- */
export function renderSparkline(doc, { values = [], tone = "accent", ariaLabel = "Telemetry trend" }) {
  const nums = (Array.isArray(values) ? values : [])
    .filter((v) => v !== null && v !== undefined) // unknown sample: no point, never a zero
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v));
  const series = nums.length === 0 ? [0, 0] : nums.length === 1 ? [nums[0], nums[0]] : nums;

  const w = 120;
  const h = 28;
  const padX = 3;
  const padY = 4;
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min;

  const points = series.map((val, idx) => {
    const x = padX + (idx / Math.max(1, series.length - 1)) * (w - padX * 2);
    const norm = span === 0 ? 0.5 : (val - min) / span;
    const y = h - padY - norm * (h - padY * 2);
    return { x, y, val };
  });

  const strokeColor = tone === "ok"
    ? "var(--pb-ok)"
    : tone === "warn"
      ? "var(--pb-warn)"
      : tone === "danger"
        ? "var(--pb-danger)"
        : tone === "info"
          ? "var(--pb-info)"
          : "var(--pb-accent)";

  const gradId = `pb-spk-${sparklineGradSeq++}`;
  const polyPoints = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPath = `M ${points[0].x.toFixed(1)} ${h - 1} L ${points.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" L ")} L ${points[points.length - 1].x.toFixed(1)} ${h - 1} Z`;
  const last = points[points.length - 1];

  return svgEl(doc, "svg", {
    viewBox: `0 0 ${w} ${h}`,
    className: "pb-sparkline",
    role: "img",
    "aria-label": `${ariaLabel} (${nums.length})`,
    "data-sparkline-samples": String(nums.length),
  },
    svgEl(doc, "defs", null,
      svgEl(doc, "linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" },
        svgEl(doc, "stop", { offset: "0%", "stop-color": strokeColor, "stop-opacity": "0.28" }),
        svgEl(doc, "stop", { offset: "100%", "stop-color": strokeColor, "stop-opacity": "0.02" }),
      ),
    ),
    svgEl(doc, "path", { d: areaPath, fill: `url(#${gradId})` }),
    svgEl(doc, "polyline", {
      points: polyPoints,
      fill: "none",
      stroke: strokeColor,
      "stroke-width": "1.8",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    }),
    svgEl(doc, "circle", {
      cx: last.x.toFixed(1),
      cy: last.y.toFixed(1),
      r: "2.6",
      fill: strokeColor,
    }),
  );
}
