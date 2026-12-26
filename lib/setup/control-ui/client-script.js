/**
 * Progressive, nonce-bound client script for writable PLUR1BUS SSR Control UI pages.
 *
 * Security & VM invariants:
 * - Emits "" when write.mode === "off" or write.nonce is absent (zero JS in read-only mode).
 * - Strictly VM-safe: guards window, sessionStorage, document.documentElement,
 *   document.addEventListener, form.reportValidity, and element.getAttribute so minimal
 *   test sandboxes (dashboard-settings.test.js and jev-key-dashboard.test.js) work cleanly.
 * - Registers ONE unified window.addEventListener("message", ...) handling BOTH
 *   openclaw:widget-theme and plur1bus-jev-key-result.
 * - Scopes credentialUnavailable() ONLY to capture.jevKey.* forms (never global buttons).
 * - Zero `api.` references.
 */

import { CONTROL_UI_PATH, escapeHtml } from "./format.js";

export function renderSubmitScript(write, { autoRefreshSeconds = 0, controlPath = CONTROL_UI_PATH } = {}) {
  if (!write || write.mode === "off" || !write.nonce) return "";
  const refreshMs = Number.isFinite(autoRefreshSeconds) && autoRefreshSeconds > 0
    ? Math.max(2000, Math.round(autoRefreshSeconds * 1000))
    : 0;
  return `<script nonce="${escapeHtml(write.nonce)}">(function () {
  var CONTROL_PATH = ${JSON.stringify(controlPath)};
  var REFRESH_MS = ${JSON.stringify(refreshMs)};
  var hasWindow = typeof window !== "undefined";
  var isBrowser = hasWindow && typeof document !== "undefined" && typeof document.addEventListener === "function";
  var credentialReady = false;
  var credentialPending = false;
  var requestId = ${JSON.stringify(write.nonce)};
  var resultCodes = ["jev_key_saved", "jev_key_removed", "jev_key_unchanged", "denied_mode", "denied_token", "denied_action", "denied_value", "failed"];
  var status = document.getElementById("jev-key-bridge-status");
  var credentialTimer;
  var THEME_TOKENS = {
    "--bg": 1, "--panel": 1, "--panel-strong": 1, "--card": 1, "--bg-elevated": 1,
    "--text": 1, "--text-strong": 1, "--muted": 1, "--accent": 1, "--accent-hover": 1,
    "--accent-subtle": 1, "--border": 1, "--border-strong": 1, "--ok": 1, "--warn": 1,
    "--danger": 1, "--info": 1
  };
  var COLOR_RE = /^#[0-9a-fA-F]{3,8}$|^rgba?\\([0-9.,\\s%]+\\)$/;

  function safeStorage(fn) {
    if (typeof sessionStorage === "undefined") return null;
    try { return fn(sessionStorage); } catch { return null; }
  }

  function buildNextUrl(resultCode) {
    var rawSearch = hasWindow && window.location && typeof window.location.search === "string" ? window.location.search : "";
    var current = new URLSearchParams(rawSearch);
    var next = new URLSearchParams();
    ["tab", "agent", "edit", "q"].forEach(function (key) {
      var val = current.get(key);
      if (val) next.set(key, val);
    });
    if (resultCode) next.set("result", resultCode);
    var qs = next.toString();
    return qs ? CONTROL_PATH + "?" + qs : CONTROL_PATH;
  }

  function saveScrollPosition() {
    if (!isBrowser || typeof window.scrollY !== "number") return;
    safeStorage(function (s) { s.setItem("plur1bus:scrollY", String(Math.round(window.scrollY))); });
  }

  function isJevForm(form) {
    if (!form) return false;
    var act = typeof form.getAttribute === "function" ? form.getAttribute("data-action") : "";
    if (act === "capture.jevKey.save" || act === "capture.jevKey.remove") return true;
    if (typeof form.querySelector === "function") {
      return Boolean(form.querySelector('input[name="action"][value^="capture.jevKey."]'));
    }
    return false;
  }

  function credentialUnavailable() {
    credentialPending = false;
    credentialReady = false;
    if (status) status.textContent = "Key editing is unavailable. Enable Settings → Labs → Custom plugin UI, reconnect with write access, and reload this tab; or use OpenClaw Config. The field is unchanged.";
    Array.prototype.forEach.call(document.querySelectorAll('form[data-action^="capture.jevKey."]'), function (form) {
      if (!isJevForm(form)) return;
      Array.prototype.forEach.call(form.querySelectorAll("button"), function (button) { button.disabled = false; });
    });
  }

  function applyHostTheme(data) {
    if (!document || !document.documentElement) return;
    var mode = data.mode || data.theme;
    if (mode === "light" || mode === "dark") {
      document.documentElement.setAttribute("data-theme-mode", mode);
    }
    var tokens = data.tokens && typeof data.tokens === "object" && !Array.isArray(data.tokens) ? data.tokens : null;
    if (tokens && document.documentElement.style && typeof document.documentElement.style.setProperty === "function") {
      Object.keys(tokens).forEach(function (key) {
        if (!THEME_TOKENS[key]) return;
        var val = tokens[key];
        if (typeof val === "string" && COLOR_RE.test(val.trim())) {
          document.documentElement.style.setProperty(key, val.trim());
        }
      });
    }
  }

  if (hasWindow && typeof window.addEventListener === "function") {
    window.addEventListener("message", function (event) {
      var data = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      if (data.type === "openclaw:widget-theme") {
        if (event.source !== window.parent) return;
        if (window.location && window.location.origin && window.location.origin !== "null" && event.origin && event.origin !== window.location.origin) return;
        applyHostTheme(data);
        return;
      }
      if (!status) return;
      if (event.source !== window.parent || event.origin !== window.location.origin) return;
      if (Object.keys(data).length !== 3 || data.type !== "plur1bus-jev-key-result" || data.requestId !== requestId || typeof data.code !== "string") return;
      if (data.code === "ready" && !credentialPending) {
        credentialReady = true;
        clearTimeout(credentialTimer);
        status.textContent = "Key editing is available. Saved keys are never displayed.";
      } else if (data.code === "unavailable") {
        clearTimeout(credentialTimer);
        credentialUnavailable();
      } else if (credentialPending && resultCodes.indexOf(data.code) !== -1) {
        clearTimeout(credentialTimer);
        credentialPending = false;
        saveScrollPosition();
        window.location.replace(buildNextUrl(data.code));
      }
    });
    if (status && window.parent && typeof window.parent.postMessage === "function") {
      credentialTimer = setTimeout(credentialUnavailable, 5000);
      window.parent.postMessage({ type: "plur1bus-jev-key-request", requestId: requestId, action: "probe" }, window.location.origin);
    }
  }

  // Resolves to true only when the request went out; a one-time form token is spent by then.
  async function send(form, triggerButton) {
    if (typeof form.reportValidity === "function" && !form.reportValidity()) return;
    if (isBrowser && triggerButton && typeof form.getAttribute === "function") {
      var confirmText = form.getAttribute("data-confirm");
      if (confirmText && triggerButton.getAttribute("data-confirm-armed") !== "1") {
        var originalLabel = triggerButton.textContent;
        triggerButton.setAttribute("data-confirm-armed", "1");
        triggerButton.setAttribute("data-original-label", originalLabel);
        triggerButton.textContent = "Click again to confirm";
        setTimeout(function () {
          if (triggerButton.getAttribute("data-confirm-armed") === "1") {
            triggerButton.removeAttribute("data-confirm-armed");
            triggerButton.textContent = triggerButton.getAttribute("data-original-label") || originalLabel;
          }
        }, 5000);
        return;
      }
    }
    var query = new URLSearchParams(new FormData(form));
    query.set("via", "fetch");
    var action = query.get("action");
    var credential = action === "capture.jevKey.save" || action === "capture.jevKey.remove";
    if (credential && (!credentialReady || credentialPending)) {
      if (!credentialPending) credentialUnavailable();
      return;
    }
    Array.prototype.forEach.call(form.querySelectorAll("button"), function (button) { button.disabled = true; });
    if (credential) {
      credentialPending = true;
      credentialTimer = setTimeout(credentialUnavailable, 10000);
      var request = { type: "plur1bus-jev-key-request", requestId: requestId, action: action === "capture.jevKey.save" ? "save" : "remove", formToken: query.get("form_token") };
      if (request.action === "save") request.apiKey = query.get("api_key") || "";
      window.parent.postMessage(request, window.location.origin);
      return;
    }
    try {
      await fetch(form.getAttribute("action"), {
        method: "POST",
        mode: "no-cors",
        credentials: "include",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: query.toString(),
      });
      saveScrollPosition();
      window.location.replace(buildNextUrl(""));
      return true;
    } catch {
      console.warn("PLUR1BUS dashboard request failed");
      Array.prototype.forEach.call(form.querySelectorAll("button"), function (button) { button.disabled = false; });
    }
  }

  var forms = document.querySelectorAll('form[method="post"]');
  Array.prototype.forEach.call(forms, function (form) {
    var range = form.querySelector('input[type="range"]');
    var output = form.querySelector('output');
    if (range && output) {
      range.addEventListener("input", function () {
        var unit = typeof range.getAttribute === "function" ? range.getAttribute("data-unit") : null;
        if (unit === null) unit = "ms";
        output.value = unit ? range.value + " " + unit : range.value;
      });
    }
    Array.prototype.forEach.call(form.querySelectorAll('button[type="submit"]'), function (button) {
      button.addEventListener("click", function (event) {
        event.preventDefault();
        if (!button.disabled) send(form, button);
      });
    });
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      send(form, null);
    });
  });

  if (!isBrowser) return;

  // Restore scroll position after save reloads
  var savedY = safeStorage(function (s) {
    var val = s.getItem("plur1bus:scrollY");
    s.removeItem("plur1bus:scrollY");
    return val;
  });
  if (savedY && /^\\d+$/.test(savedY) && typeof window.scrollTo === "function") {
    window.scrollTo(0, Number(savedY));
  }

  // Track user edits so smart auto-refresh never wipes unsaved input
  var formDirty = false;
  document.addEventListener("input", function (event) {
    var t = event.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA")) {
      if (t.type !== "search" && t.id !== "plur1bus-refresh-select") formDirty = true;
    }
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Enter" && event.target && event.target.tagName === "INPUT" && event.target.type !== "search" && event.target.form) {
      var f = event.target.form;
      if (f.getAttribute("method") === "post") {
        event.preventDefault();
        var submit = f.querySelector('button[type="submit"]');
        if (!submit || !submit.disabled) send(f, submit);
      }
    }
  });

  // Floating toast for action results
  var resultBanner = document.querySelector("[data-result-banner]");
  var toastHost = document.getElementById("plur1bus-toast-host");
  if (resultBanner && toastHost) {
    var tone = resultBanner.getAttribute("data-result-banner") === "attention" ? "is-warn" : "is-ok";
    var textEl = resultBanner.querySelector("[data-result-text]");
    var toastText = textEl ? textEl.textContent : resultBanner.textContent;
    var toast = document.createElement("div");
    toast.className = "toast " + tone;
    toast.setAttribute("role", "status");
    var span = document.createElement("span");
    span.textContent = toastText;
    var close = document.createElement("button");
    close.type = "button";
    close.className = "toast-close";
    close.setAttribute("aria-label", "Dismiss notification");
    close.textContent = "×";
    close.addEventListener("click", function () { toast.remove(); });
    toast.appendChild(span);
    toast.appendChild(close);
    toastHost.appendChild(toast);
    setTimeout(function () { if (toast.parentNode) toast.remove(); }, 6500);
  }

  // Upgrade boolean setting selects into tactile pill switches with instant submit
  Array.prototype.forEach.call(document.querySelectorAll('select[data-auto-toggle="boolean"]'), function (sel) {
    var form = sel.form;
    if (!form || sel.disabled) return;
    var isOn = sel.value === "true";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pill-toggle";
    btn.setAttribute("role", "switch");
    btn.setAttribute("aria-checked", isOn ? "true" : "false");
    var labelEl = form.parentNode && form.parentNode.querySelector('label[for="' + sel.id + '"]');
    if (labelEl) btn.setAttribute("aria-label", labelEl.textContent.trim());
    var track = document.createElement("span");
    track.className = "pill-track";
    var text = document.createElement("span");
    text.className = "pill-label";
    text.textContent = isOn ? "On" : "Off";
    btn.appendChild(track);
    btn.appendChild(text);
    sel.classList.add("sr-only-select");
    sel.parentNode.insertBefore(btn, sel);
    var submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.style.display = "none";
    function show(value) {
      sel.value = value;
      btn.setAttribute("aria-checked", value);
      text.textContent = value === "true" ? "On" : "Off";
    }
    btn.addEventListener("click", async function () {
      var before = sel.value === "true" ? "true" : "false";
      show(before === "true" ? "false" : "true");
      btn.disabled = true;
      if (!(await send(form, null))) { show(before); btn.disabled = false; }
    });
  });

  // Workspace tabs
  var tabButtons = document.querySelectorAll("[data-tab-btn]");
  var tabPanels = document.querySelectorAll("section.panel[data-tab]");
  function updateQueryParam(key, val) {
    if (!window.history || typeof window.history.replaceState !== "function") return;
    try {
      var params = new URLSearchParams(window.location.search || "");
      if (val) params.set(key, val); else params.delete(key);
      var qs = params.toString();
      var hash = window.location.hash || "";
      window.history.replaceState(null, "", CONTROL_PATH + (qs ? "?" + qs : "") + hash);
    } catch {}
  }
  function setActiveTab(tabId, persist) {
    var chosen = tabId || "overview";
    Array.prototype.forEach.call(tabButtons, function (btn) {
      var match = btn.getAttribute("data-tab-btn") === chosen;
      btn.classList.toggle("is-active", match);
      btn.setAttribute("aria-selected", match ? "true" : "false");
    });
    Array.prototype.forEach.call(tabPanels, function (panel) {
      var show = chosen === "all" || panel.getAttribute("data-tab") === chosen;
      panel.classList.toggle("is-tab-hidden", !show);
    });
    if (persist) {
      safeStorage(function (s) { s.setItem("plur1bus:tab", chosen); });
      updateQueryParam("tab", chosen);
    }
  }
  if (tabButtons.length > 0 && tabPanels.length > 0) {
    Array.prototype.forEach.call(tabButtons, function (btn) {
      btn.addEventListener("click", function () {
        setActiveTab(btn.getAttribute("data-tab-btn"), true);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('.jump a[href^="#"]'), function (link) {
      link.addEventListener("click", function () {
        var href = link.getAttribute("href");
        var targetEl = href ? document.getElementById(href.slice(1)) : null;
        var panel = targetEl && typeof targetEl.closest === "function" ? targetEl.closest("section.panel[data-tab]") : null;
        var targetTab = panel ? panel.getAttribute("data-tab") : null;
        if (targetTab) setActiveTab(targetTab, true);
      });
    });
    var initParams = new URLSearchParams(window.location.search || "");
    var initTab = initParams.get("tab");
    if (!initTab) {
      if (initParams.get("agent") || initParams.get("edit")) initTab = "models";
      else if (window.location.hash) {
        var hashTarget = document.getElementById(window.location.hash.slice(1));
        var hashPanel = hashTarget && typeof hashTarget.closest === "function" ? hashTarget.closest("section.panel[data-tab]") : null;
        if (hashPanel) initTab = hashPanel.getAttribute("data-tab");
      }
    }
    if (!initTab) initTab = safeStorage(function (s) { return s.getItem("plur1bus:tab"); }) || "overview";
    setActiveTab(initTab, false);
  }

  // Partition search + hide 0-card filter + sort toggle
  var partSearch = document.querySelector("[data-partition-search]");
  var partZeroBtn = document.querySelector("[data-partition-hide-zero]");
  var partSortBtn = document.querySelector("[data-partition-sort]");
  var partCount = document.querySelector("[data-partition-count]");
  var partRows = document.querySelectorAll("[data-partition-row]");
  var applyPartitionFilter = null;
  if (partRows.length > 0 && (partSearch || partZeroBtn || partSortBtn)) {
    var hideZero = false;
    applyPartitionFilter = function () {
      var q = partSearch ? partSearch.value.trim().toLowerCase() : "";
      var visible = 0;
      Array.prototype.forEach.call(partRows, function (row) {
        var id = row.getAttribute("data-partition-id") || "";
        var cards = Number(row.getAttribute("data-partition-cards") || "0");
        var show = (!q || id.indexOf(q) !== -1) && (!hideZero || cards > 0);
        row.classList.toggle("is-filtered-out", !show);
        if (show) visible += 1;
      });
      if (partCount) partCount.textContent = visible + " of " + partRows.length;
    };
    if (partSearch) partSearch.addEventListener("input", applyPartitionFilter);
    if (partZeroBtn) {
      partZeroBtn.addEventListener("click", function () {
        hideZero = !hideZero;
        partZeroBtn.classList.toggle("is-active", hideZero);
        partZeroBtn.setAttribute("aria-pressed", hideZero ? "true" : "false");
        applyPartitionFilter();
      });
    }
    if (partSortBtn) {
      var sortModes = [
        ["cards-desc", "Sort: Cards ↓"],
        ["cards-asc", "Sort: Cards ↑"],
        ["name-asc", "Sort: Name A–Z"],
      ];
      var sortIdx = 0;
      partSortBtn.addEventListener("click", function () {
        sortIdx = (sortIdx + 1) % sortModes.length;
        var mode = sortModes[sortIdx][0];
        partSortBtn.setAttribute("data-partition-sort", mode);
        partSortBtn.textContent = sortModes[sortIdx][1];
        var list = partRows[0] && partRows[0].parentNode;
        if (!list) return;
        var arr = Array.prototype.slice.call(partRows);
        arr.sort(function (a, b) {
          var ac = Number(a.getAttribute("data-partition-cards") || "0");
          var bc = Number(b.getAttribute("data-partition-cards") || "0");
          var ai = a.getAttribute("data-partition-id") || "";
          var bi = b.getAttribute("data-partition-id") || "";
          if (mode === "cards-desc") return bc - ac || ai.localeCompare(bi);
          if (mode === "cards-asc") return ac - bc || ai.localeCompare(bi);
          return ai.localeCompare(bi);
        });
        arr.forEach(function (row) { list.appendChild(row); });
      });
    }
  }

  // Feature Controls category + state + search filter
  var featureToolbar = document.querySelector("[data-feature-toolbar]");
  var showFeatures = function () {};
  if (featureToolbar) {
    var fCat = "all";
    var fState = "all";
    var fSearch = featureToolbar.querySelector("[data-feature-search]");
    var fCards = document.querySelectorAll(".feature-card");
    function applyFeatureFilter() {
      var q = fSearch ? fSearch.value.trim().toLowerCase() : "";
      Array.prototype.forEach.call(fCards, function (card) {
        var catMatch = fCat === "all" || card.getAttribute("data-category") === fCat;
        var stateMatch = fState === "all"
          || (fState === "pending" ? card.getAttribute("data-pending") === "1" : card.getAttribute("data-state") === fState);
        var textMatch = !q || (card.getAttribute("data-search") || "").indexOf(q) !== -1;
        card.classList.toggle("is-filtered-out", !(catMatch && stateMatch && textMatch));
      });
      if (fSearch) updateQueryParam("q", fSearch.value.trim());
    }
    // A jump must land on a visible card: drop category, search and every state but the one asked for.
    showFeatures = function (state) {
      fCat = "all";
      fState = state || "all";
      if (fSearch) fSearch.value = "";
      Array.prototype.forEach.call(featureToolbar.querySelectorAll("[data-feature-cat]"), function (b) { b.classList.toggle("is-active", b.getAttribute("data-feature-cat") === fCat); });
      Array.prototype.forEach.call(featureToolbar.querySelectorAll("[data-feature-state]"), function (b) { b.classList.toggle("is-active", b.getAttribute("data-feature-state") === fState); });
      applyFeatureFilter();
    };
    Array.prototype.forEach.call(featureToolbar.querySelectorAll("[data-feature-cat]"), function (btn) {
      btn.addEventListener("click", function () {
        fCat = btn.getAttribute("data-feature-cat") || "all";
        Array.prototype.forEach.call(featureToolbar.querySelectorAll("[data-feature-cat]"), function (b) { b.classList.toggle("is-active", b === btn); });
        applyFeatureFilter();
      });
    });
    Array.prototype.forEach.call(featureToolbar.querySelectorAll("[data-feature-state]"), function (btn) {
      btn.addEventListener("click", function () {
        fState = btn.getAttribute("data-feature-state") || "all";
        Array.prototype.forEach.call(featureToolbar.querySelectorAll("[data-feature-state]"), function (b) { b.classList.toggle("is-active", b === btn); });
        applyFeatureFilter();
      });
    });
    if (fSearch) {
      var initQ = new URLSearchParams(window.location.search || "").get("q");
      if (initQ) { fSearch.value = initQ; applyFeatureFilter(); }
      fSearch.addEventListener("input", applyFeatureFilter);
    }
  }

  // Mined Skills status + search filter
  var skillToolbar = document.querySelector("[data-skill-toolbar]");
  if (skillToolbar) {
    var sFilter = "all";
    var sSearch = skillToolbar.querySelector("[data-skill-search]");
    var sCards = document.querySelectorAll(".skill-card");
    function applySkillFilter() {
      var q = sSearch ? sSearch.value.trim().toLowerCase() : "";
      Array.prototype.forEach.call(sCards, function (card) {
        var st = card.getAttribute("data-skill-status") || "";
        var stMatch = sFilter === "all" || st === sFilter || (sFilter === "pending_review" && st === "activation_partial");
        var textMatch = !q || (card.getAttribute("data-search") || "").indexOf(q) !== -1;
        card.classList.toggle("is-filtered-out", !(stMatch && textMatch));
      });
    }
    Array.prototype.forEach.call(skillToolbar.querySelectorAll("[data-skill-filter]"), function (btn) {
      btn.addEventListener("click", function () {
        sFilter = btn.getAttribute("data-skill-filter") || "all";
        Array.prototype.forEach.call(skillToolbar.querySelectorAll("[data-skill-filter]"), function (b) { b.classList.toggle("is-active", b === btn); });
        applySkillFilter();
      });
    });
    if (sSearch) sSearch.addEventListener("input", applySkillFilter);
  }

  // Intercept /config and /secrets links to notify parent OpenClaw host bridge
  document.addEventListener("click", function (event) {
    var link = event.target && typeof event.target.closest === "function" ? event.target.closest('a[href="/config"], a[href="/secrets"]') : null;
    if (!link || !window.parent || window.parent === window) return;
    var target = link.getAttribute("href");
    if (target === "/config" || target === "/secrets") {
      event.preventDefault();
      try {
        window.parent.postMessage({ type: "plur1bus:navigate", target: target }, "*");
      } catch {}
    }
  });

  // Cmd/Ctrl+K Command Palette
  var cmdk = document.getElementById("plur1bus-cmdk");
  var cmdkInput = document.getElementById("plur1bus-cmdk-input");
  var cmdkList = document.getElementById("plur1bus-cmdk-list");
  var cmdkOpen = document.getElementById("plur1bus-cmdk-open");
  if (cmdk && cmdkInput && cmdkList) {
    var items = [];
    Array.prototype.forEach.call(document.querySelectorAll("section.panel[data-tab] h2[id]"), function (h2) {
      var panel = h2.closest("section.panel[data-tab]");
      items.push({ label: h2.textContent.trim(), meta: "Section", tab: panel.getAttribute("data-tab"), el: h2 });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".feature-card"), function (card) {
      var h3 = card.querySelector("h3");
      if (h3) items.push({ label: h3.textContent.trim(), meta: "Feature", tab: "features", el: card });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".setting-row label[for]"), function (lbl) {
      var card = lbl.closest(".feature-card");
      var panel = lbl.closest("section.panel[data-tab]");
      items.push({
        label: lbl.childNodes[0] ? lbl.childNodes[0].textContent.trim() : lbl.textContent.trim(),
        meta: card && card.querySelector("h3") ? card.querySelector("h3").textContent.trim() : "Setting",
        tab: panel ? panel.getAttribute("data-tab") : "features",
        el: lbl,
      });
    });
    function renderCmdk(q) {
      var needle = (q || "").trim().toLowerCase();
      cmdkList.textContent = "";
      var matched = items.filter(function (it) {
        return !needle || it.label.toLowerCase().indexOf(needle) !== -1 || it.meta.toLowerCase().indexOf(needle) !== -1;
      }).slice(0, 24);
      matched.forEach(function (it) {
        var li = document.createElement("li");
        var btn = document.createElement("button");
        btn.type = "button";
        var lbl = document.createElement("span");
        lbl.textContent = it.label;
        var meta = document.createElement("span");
        meta.className = "cmdk-meta";
        meta.textContent = it.meta;
        btn.appendChild(lbl);
        btn.appendChild(meta);
        btn.addEventListener("click", function () {
          closeCmdk();
          if (it.tab) setActiveTab(it.tab, true);
          if (it.el && typeof it.el.closest === "function" && it.el.closest(".feature-card")) showFeatures();
          var drawer = it.el && typeof it.el.closest === "function" ? it.el.closest("details") : null;
          if (drawer) drawer.open = true;
          if (it.el && typeof it.el.scrollIntoView === "function") it.el.scrollIntoView({ behavior: "smooth", block: "center" });
        });
        li.appendChild(btn);
        cmdkList.appendChild(li);
      });
    }
    function openCmdk() {
      cmdk.classList.add("is-open");
      cmdkInput.value = "";
      renderCmdk("");
      cmdkInput.focus();
    }
    function closeCmdk() { cmdk.classList.remove("is-open"); }
    if (cmdkOpen) cmdkOpen.addEventListener("click", openCmdk);
    cmdk.addEventListener("click", function (event) { if (event.target === cmdk) closeCmdk(); });
    cmdkInput.addEventListener("input", function () { renderCmdk(cmdkInput.value); });
    document.addEventListener("keydown", function (event) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (cmdk.classList.contains("is-open")) closeCmdk(); else openCmdk();
      } else if (event.key === "Escape" && cmdk.classList.contains("is-open")) {
        closeCmdk();
      }
    });
  }

  // Interactive ? help popovers: tap toggle, Escape/outside dismiss, viewport edge clamping
  var helpTips = document.querySelectorAll(".help-tip");
  function clampPopover(tip) {
    var pop = tip && typeof tip.querySelector === "function" ? tip.querySelector(".help-popover") : null;
    if (!pop || typeof tip.getBoundingClientRect !== "function" || typeof window.innerWidth !== "number") return;
    tip.classList.remove("is-below");
    if (pop.style && typeof pop.style.setProperty === "function") pop.style.setProperty("--pop-shift", "0px");
    var tipRect = tip.getBoundingClientRect();
    if (tipRect.top < 160) tip.classList.add("is-below");
    var popRect = pop.getBoundingClientRect();
    if (!popRect || !popRect.width) return;
    var pad = 12;
    var shift = 0;
    if (popRect.right > window.innerWidth - pad) shift = (window.innerWidth - pad) - popRect.right;
    else if (popRect.left < pad) shift = pad - popRect.left;
    if (shift !== 0 && pop.style && typeof pop.style.setProperty === "function") {
      pop.style.setProperty("--pop-shift", Math.round(shift) + "px");
    }
  }
  function closeAllHelpTips(except) {
    Array.prototype.forEach.call(helpTips, function (t) {
      if (t !== except) t.classList.remove("is-open");
    });
  }
  if (helpTips.length > 0) {
    Array.prototype.forEach.call(helpTips, function (tip) {
      tip.addEventListener("mouseenter", function () { clampPopover(tip); });
      tip.addEventListener("focus", function () { clampPopover(tip); });
      tip.addEventListener("click", function (event) {
        event.preventDefault();
        event.stopPropagation();
        var opening = !tip.classList.contains("is-open");
        closeAllHelpTips(tip);
        tip.classList.toggle("is-open", opening);
        if (opening) clampPopover(tip);
      });
    });
    document.addEventListener("click", function (event) {
      if (!event.target || typeof event.target.closest !== "function" || !event.target.closest(".help-tip")) {
        closeAllHelpTips(null);
      }
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape") closeAllHelpTips(null);
    });
  }

  // Interactive SVG charts: pipeline hover readout, node jump, donut state filter, partition bar click
  var vizReadout = document.querySelector("[data-viz-readout]");
  Array.prototype.forEach.call(document.querySelectorAll(".pipe-node-link, .pipe-chip"), function (node) {
    if (vizReadout) {
      var tipText = node.getAttribute("data-tooltip") || "";
      node.addEventListener("mouseenter", function () { if (tipText) vizReadout.textContent = tipText; });
      node.addEventListener("focus", function () { if (tipText) vizReadout.textContent = tipText; });
    }
    node.addEventListener("click", function (event) {
      var targetTab = node.getAttribute("data-jump-tab");
      var cardId = node.getAttribute("data-jump-card");
      var href = node.getAttribute("href");
      if (targetTab) {
        event.preventDefault();
        setActiveTab(targetTab, true);
        if (cardId && targetTab === "features") showFeatures();
        var targetEl = (cardId && document.getElementById("feature-card-" + cardId)) || (href && href.charAt(0) === "#" ? document.getElementById(href.slice(1)) : null);
        if (targetEl && typeof targetEl.scrollIntoView === "function") {
          targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
          targetEl.classList.add("is-jump-highlight");
          setTimeout(function () { targetEl.classList.remove("is-jump-highlight"); }, 1600);
        }
      }
    });
  });

  Array.prototype.forEach.call(document.querySelectorAll("[data-jump-feature-state]"), function (el) {
    el.addEventListener("click", function (event) {
      var st = el.getAttribute("data-jump-feature-state");
      if (!st) return;
      event.preventDefault();
      setActiveTab("features", true);
      showFeatures(st);
      var heading = document.getElementById("feature-controls-title");
      if (heading && typeof heading.scrollIntoView === "function") heading.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });

  Array.prototype.forEach.call(document.querySelectorAll("[data-filter-partition]"), function (bar) {
    bar.addEventListener("click", function (event) {
      var id = bar.getAttribute("data-filter-partition") || "";
      if (!id) return;
      event.preventDefault();
      if (partSearch) {
        partSearch.value = partSearch.value.trim().toLowerCase() === id.toLowerCase() ? "" : id;
        if (applyPartitionFilter) applyPartitionFilter();
        if (typeof partSearch.scrollIntoView === "function") partSearch.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  });

  // Selectable live auto-refresh control + live elapsed counter (focus/dirty/hidden aware)
  var refreshSelect = document.getElementById("plur1bus-refresh-select");
  var liveDot = document.getElementById("plur1bus-live-dot");
  var liveElapsed = document.getElementById("plur1bus-live-elapsed");
  var refreshTimer = null;
  var loadedAt = Date.now();
  function resolveRefreshInterval(mode) {
    if (mode === "off") return 0;
    if (mode === "5") return 5000;
    if (mode === "15") return 15000;
    if (mode === "30") return 30000;
    return REFRESH_MS;
  }
  function configureRefresh(mode, persist) {
    if (refreshTimer !== null && typeof clearInterval === "function") {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    var ms = resolveRefreshInterval(mode);
    if (liveDot && liveDot.classList) {
      liveDot.classList.toggle("is-paused", ms <= 0);
    }
    if (persist) {
      safeStorage(function (s) { s.setItem("plur1bus:refreshMode", mode); });
    }
    if (ms > 0 && typeof setInterval === "function") {
      refreshTimer = setInterval(function () {
        if (document.hidden || formDirty) return;
        var active = document.activeElement;
        if (active && (active.tagName === "INPUT" || active.tagName === "SELECT" || active.tagName === "TEXTAREA") && active.id !== "plur1bus-refresh-select") return;
        saveScrollPosition();
        window.location.replace(buildNextUrl(""));
      }, ms);
    }
  }
  var initRefreshMode = safeStorage(function (s) { return s.getItem("plur1bus:refreshMode"); }) || "auto";
  if (["auto", "5", "15", "30", "off"].indexOf(initRefreshMode) === -1) initRefreshMode = "auto";
  if (refreshSelect) {
    refreshSelect.value = initRefreshMode;
    refreshSelect.addEventListener("change", function () {
      configureRefresh(refreshSelect.value, true);
    });
  }
  configureRefresh(initRefreshMode, false);
  if (liveElapsed && typeof setInterval === "function") {
    setInterval(function () {
      var sec = Math.max(0, Math.floor((Date.now() - loadedAt) / 1000));
      if (sec < 3) liveElapsed.textContent = "Updated just now";
      else if (sec < 60) liveElapsed.textContent = "Updated " + sec + "s ago";
      else liveElapsed.textContent = "Updated " + Math.floor(sec / 60) + "m " + (sec % 60) + "s ago";
    }, 1000);
  }
})();</script>
`;
}
