/**
 * 7.27.0: URL rules for an own embedding endpoint chosen as re-embedding target.
 *
 * This is a small, self-contained check. A decision-client endpoint policy exists on another branch; when both land,
 * `checkEmbeddingEndpoint` can delegate to a shared helper (the contract is `{ ok, url } | { ok: false, code, message }`).
 *
 * Rules:
 * - https is accepted for any host; http only for loopback, private (RFC 1918, ULA), carrier-grade NAT (Tailscale 100.64/10)
 *   and tailnet names (`*.ts.net`), `localhost`, `*.localhost`, `*.local`.
 * - No credentials (user:password@), query string or fragment in the URL: keys go through `apiKeyEnv`, never into a URL.
 * - Link-local (169.254/16, fe80::/10, the cloud metadata address) and unspecified addresses are always refused.
 * - No DNS resolution happens here; a name is judged by its spelling only.
 */

const MAX_URL_LENGTH = 2048;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function parseIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every((part) => part <= 255) ? parts : null;
}

function parseIpv6(host) {
  if (!host.includes(":") || !/^[0-9a-f:.]+$/i.test(host)) return null;
  let text = host.toLowerCase();
  // An embedded IPv4 tail (::ffff:1.2.3.4) becomes two hextets.
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const v4 = parseIpv4(tail[1]);
    if (!v4) return null;
    text = `${text.slice(0, -tail[1].length)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = halves.length === 1 ? head : [...head, ...Array(fill).fill("0"), ...rest];
  const numbers = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  return numbers.some(Number.isNaN) ? null : numbers;
}

function classifyIpv4([a, b]) {
  if (a === 0) return "unspecified";
  if (a === 169 && b === 254) return "link-local";
  if (a === 127) return "private";
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private";
  return "public";
}

function classifyHost(hostname) {
  const host = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const v4 = parseIpv4(host);
  if (v4) return classifyIpv4(v4);
  const v6 = parseIpv6(host);
  if (v6) {
    if (v6.every((group) => group === 0)) return "unspecified";
    if (v6.slice(0, 7).every((group) => group === 0) && v6[7] === 1) return "private";
    // IPv4-mapped (::ffff:a.b.c.d) is judged by the embedded address.
    if (v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff) {
      return classifyIpv4([v6[6] >> 8, v6[6] & 255, v6[7] >> 8, v6[7] & 255]);
    }
    if ((v6[0] & 0xffc0) === 0xfe80) return "link-local";
    if ((v6[0] & 0xfe00) === 0xfc00) return "private";
    return "public";
  }
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".ts.net") || name.endsWith(".local")) return "private";
  return "public";
}

/**
 * Check one embedding endpoint URL.
 * @param {unknown} value Candidate base URL.
 * @returns {{ok: true, url: string, scheme: string, hostClass: string}|{ok: false, code: string, message: string}}
 */
export function checkEmbeddingEndpoint(value) {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_URL_LENGTH) {
    return { ok: false, code: "endpoint_invalid", message: "endpoint must be a non-empty URL string" };
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return { ok: false, code: "endpoint_invalid", message: "endpoint is not a valid URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, code: "endpoint_scheme", message: "endpoint must use https (http only for local or private hosts)" };
  }
  if (url.username || url.password) {
    return { ok: false, code: "endpoint_credentials", message: "endpoint URL must not contain credentials; use an API key environment variable" };
  }
  if (url.search || url.hash) {
    return { ok: false, code: "endpoint_query", message: "endpoint URL must not contain a query string or fragment" };
  }
  if (!url.hostname) return { ok: false, code: "endpoint_invalid", message: "endpoint has no host" };
  const hostClass = classifyHost(url.hostname);
  if (hostClass === "link-local" || hostClass === "unspecified") {
    return { ok: false, code: "endpoint_host", message: "endpoint host is not allowed (link-local or unspecified address)" };
  }
  if (url.protocol === "http:" && hostClass !== "private") {
    return { ok: false, code: "endpoint_http_public", message: "plain http is only allowed for loopback, private and tailnet hosts" };
  }
  return { ok: true, url: url.href, scheme: url.protocol.slice(0, -1), hostClass };
}

/**
 * Same check, throwing an error with `.code`.
 * @param {unknown} value Candidate base URL.
 * @returns {string} Normalized URL.
 */
export function assertEmbeddingEndpoint(value) {
  const result = checkEmbeddingEndpoint(value);
  if (!result.ok) throw coded(result.code, result.message);
  return result.url;
}
