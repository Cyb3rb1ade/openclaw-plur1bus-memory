// Prebuilt, dependency-free browser entry. The host activates it for this
// plugin when Settings > Labs > Custom plugin UI is enabled.
//
// IMPORTANT: Keep ZERO top-level static `import` statements in this file so
// classic-script / vm.runInNewContext bridge tests remain 100% compatible.
const DASHBOARD_PATH = "/plugins/memory-lancedb-namespaced/control";
const REQUEST_TYPE = "plur1bus-jev-key-request";
const RESULT_TYPE = "plur1bus-jev-key-result";
const NAVIGATE_TYPE = "plur1bus:navigate";
const NAVIGATE_ROUTES = Object.freeze({
  "/config": "/settings/general",
  "/secrets": "/settings/secrets",
});
const RESULT_CODES = new Set([
  "jev_key_saved", "jev_key_removed", "jev_key_unchanged",
  "denied_mode", "denied_token", "denied_action", "denied_value", "failed",
]);

function normalizeBasePath(raw) {
  if (typeof raw !== "string") return "";
  let base = raw.trim();
  if (!base || base === "/") return "";
  if (!base.startsWith("/")) base = `/${base}`;
  base = base.replace(/\/+$/, "");
  if (base.startsWith("//") || /[\u0000-\u001f\u007f]/.test(base)) return "";
  return base;
}

function validRequest(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (data.type !== REQUEST_TYPE || typeof data.requestId !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(data.requestId)) return false;
  const keys = data.action === "probe" ? ["type", "requestId", "action"]
    : data.action === "save" ? ["type", "requestId", "action", "formToken", "apiKey"]
      : data.action === "remove" ? ["type", "requestId", "action", "formToken"] : null;
  if (!keys || Object.keys(data).length !== keys.length || Object.keys(data).some((key) => !keys.includes(key))) return false;
  if (data.action === "probe") return true;
  if (typeof data.formToken !== "string" || data.formToken.length < 16 || data.formToken.length > 256) return false;
  return data.action !== "save" || (typeof data.apiKey === "string" && data.apiKey.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(data.apiKey));
}

function validNavigateRequest(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  if (data.type !== NAVIGATE_TYPE || typeof data.target !== "string") return false;
  const keys = Object.keys(data);
  if (keys.length !== 2 || !keys.includes("type") || !keys.includes("target")) return false;
  return Object.hasOwn(NAVIGATE_ROUTES, data.target);
}

function dashboardFrame(event, basePath = "") {
  if (event.origin !== "null" || event.ports?.length) return null;
  const expectedWithBase = basePath ? `${basePath}${DASHBOARD_PATH}` : "";
  for (const frame of document.querySelectorAll("iframe")) {
    if (!frame.isConnected || frame.contentWindow !== event.source) continue;
    try {
      const url = new URL(frame.src, window.location.href);
      if (
        url.origin === window.location.origin
        && (url.pathname === DASHBOARD_PATH || (expectedWithBase && url.pathname === expectedWithBase))
      ) {
        return frame;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function disposeRegistration(reg) {
  if (!reg) return;
  try {
    if (typeof reg === "function") reg();
    else if (typeof reg.dispose === "function") reg.dispose();
  } catch {
    // Best-effort cleanup
  }
}

function mountNativePage(container, initialContext, host) {
  const doc = container?.ownerDocument || (typeof document !== "undefined" ? document : null);
  let mountedHandle = null;
  let disposed = false;
  let latestContext = initialContext && typeof initialContext === "object"
    ? { ...initialContext, host: initialContext.host || host }
    : { host };

  const renderFallback = (message, showRetry) => {
    if (!container || !doc || disposed) return;
    container.textContent = "";
    const box = doc.createElement("div");
    box.setAttribute("role", showRetry ? "alert" : "status");
    box.style.padding = "24px";
    box.style.fontFamily = "var(--font-body, system-ui, sans-serif)";
    box.style.color = "var(--text, inherit)";
    const text = doc.createElement("p");
    text.textContent = message;
    text.style.margin = "0 0 12px 0";
    box.appendChild(text);
    if (showRetry) {
      const retry = doc.createElement("button");
      retry.type = "button";
      retry.textContent = "Retry";
      retry.style.padding = "6px 12px";
      retry.style.cursor = "pointer";
      retry.addEventListener("click", () => { loadApp(); });
      box.appendChild(retry);
    }
    container.appendChild(box);
  };

  const loadApp = () => {
    if (disposed || latestContext?.signal?.aborted || host?.signal?.aborted) return;
    renderFallback("Loading PLUR1BUS control plane…", false);
    import("./app.js")
      .then((mod) => {
        if (disposed || latestContext?.signal?.aborted || host?.signal?.aborted) return;
        if (typeof mod?.mountPlur1busApp !== "function") {
          throw new Error("PLUR1BUS native SPA entry point missing");
        }
        mountedHandle = mod.mountPlur1busApp(container, latestContext);
      })
      .catch((error) => {
        if (disposed) return;
        try {
          latestContext?.reportError?.(error);
        } catch {
          // Ignore host reportError errors
        }
        renderFallback("Failed to load PLUR1BUS native Control UI. Reload or retry.", true);
      });
  };

  loadApp();

  return {
    update(nextContext) {
      if (disposed) return;
      latestContext = nextContext && typeof nextContext === "object"
        ? { ...nextContext, host: nextContext.host || host }
        : latestContext;
      mountedHandle?.update?.(latestContext);
    },
    focus() {
      if (!disposed) mountedHandle?.focus?.();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (mountedHandle) {
        try {
          mountedHandle.dispose?.();
        } catch {
          // Best-effort cleanup
        }
        mountedHandle = null;
      } else if (container) {
        container.textContent = "";
      }
    },
  };
}

export default {
  id: "memory-lancedb-namespaced",
  /**
   * Activate the PLUR1BUS Control UI integration:
   * 1. Relay typed Jev key operations from the sandboxed SSR dashboard iframe.
   * 2. Relay allowlisted `/config` and `/secrets` iframe navigation requests.
   * 3. Register the native PLUR1BUS Control UI SPA page and deduplicated sidebar
   *    entry (`id: "plur1bus"`) when `host.ui.registerPage` is available.
   * @param {object} host Authenticated native Control UI host.
   * @returns {Function} Disposer for the activation lifetime.
   */
  activate(host) {
    let disposed = false;
    const basePath = normalizeBasePath(host?.basePath);
    const disposers = [];

    const listener = async (event) => {
      if (disposed || host?.signal?.aborted) return;

      // 1. Strict allowlisted iframe -> host navigation relay (/config, /secrets)
      if (validNavigateRequest(event.data)) {
        const frame = dashboardFrame(event, basePath);
        if (!frame) return;
        const route = NAVIGATE_ROUTES[event.data.target];
        try {
          const url = new URL(`${basePath}${route}`, window.location.href);
          if (url.origin === window.location.origin) {
            window.location.assign(url.href);
          }
        } catch {
          // Ignore malformed navigation targets
        }
        return;
      }

      // 2. Typed Jev key postMessage relay (unchanged contract)
      if (!validRequest(event.data)) return;
      const frame = dashboardFrame(event, basePath);
      if (!frame) return;
      const data = event.data;
      const reply = (code) => {
        // Never reply to a detached/replaced frame or an ended activation.
        if (!disposed && !host?.signal?.aborted && dashboardFrame(event, basePath) === frame) {
          frame.contentWindow.postMessage({ type: RESULT_TYPE, requestId: data.requestId, code }, "*");
        }
      };
      if (!host?.connection?.connected || !host?.connection?.canWrite) {
        reply("unavailable");
        return;
      }
      if (data.action === "probe") {
        reply("ready");
        return;
      }
      try {
        const result = await host.request("plur1bus.control.jevKey", {
          action: data.action,
          formToken: data.formToken,
          ...(data.action === "save" ? { apiKey: data.apiKey } : {}),
        });
        reply(RESULT_CODES.has(result?.code) ? result.code : "failed");
      } catch {
        // RPC errors may contain submitted values. Return only a fixed code.
        reply("failed");
      }
    };
    window.addEventListener("message", listener);

    // 3. Feature-detect native Control UI page & sidebar deduplication
    if (typeof host?.ui?.registerPage === "function") {
      const pageReg = host.ui.registerPage({
        id: "plur1bus",
        label: "PLUR1BUS",
        mount: (container, ctx) => mountNativePage(container, ctx, host),
      });
      disposers.push(pageReg);

      if (typeof host.ui.registerNavigation === "function") {
        const navReg = host.ui.registerNavigation({
          id: "plur1bus",
          label: "PLUR1BUS",
          page: { id: "plur1bus" },
          icon: "database",
        });
        disposers.push(navReg);
      }
    }

    return () => {
      disposed = true;
      window.removeEventListener("message", listener);
      for (const reg of disposers) disposeRegistration(reg);
      disposers.length = 0;
    };
  },
};
