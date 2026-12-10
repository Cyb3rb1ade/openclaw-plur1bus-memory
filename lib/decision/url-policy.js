/**
 * lib/decision/url-policy.js: address rules for an operator-configured
 * decision provider (decisionModel.custom.baseUrl).
 *
 * https is always allowed. Plain http only for addresses that never leave a
 * private network: loopback, RFC 1918, the Tailscale range 100.64.0.0/10,
 * *.ts.net and *.local. Link-local and cloud metadata addresses are refused
 * for every scheme. The same address rule is applied to the addresses a host
 * name resolves to (checkResolvedAddress).
 */
import { createHash } from "node:crypto";
import { isIP } from "node:net";

const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata", "instance-data"]);

function ipv4Octets(text) {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every(n => n >= 0 && n <= 255) ? octets : null;
}

/** Expand an IPv6 text into eight 16-bit groups, or null. */
function ipv6Groups(text) {
  let value = text.toLowerCase();
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);
  const tail = value.lastIndexOf(":");
  if (tail >= 0 && value.slice(tail + 1).includes(".")) {
    const octets = ipv4Octets(value.slice(tail + 1));
    if (!octets) return null;
    value = value.slice(0, tail + 1) + ((octets[0] << 8) | octets[1]).toString(16) + ":" + ((octets[2] << 8) | octets[3]).toString(16);
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...(halves.length === 2 ? Array(fill).fill("0") : []), ...rest]
    .map(group => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  return groups.length === 8 && groups.every(Number.isFinite) ? groups : null;
}

/**
 * Classify an IP literal.
 * @param {string} address IPv4 or IPv6 text (brackets already removed).
 * @returns {"forbidden"|"private"|"public"|null} null when it is not an IP literal.
 */
export function classifyIpAddress(address) {
  const kind = isIP(address);
  if (kind === 4) {
    const [a, b] = ipv4Octets(address) ?? [];
    if (a === undefined) return null;
    if ((a === 169 && b === 254) || a === 0) return "forbidden";
    // Cloud metadata services outside 169.254/16: Alibaba (inside the Tailnet range), Azure wire server, Oracle-style 192.0.0.192.
    if (address === "100.100.100.200" || address === "168.63.129.16" || address === "192.0.0.192") return "forbidden";
    if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)) return "private";
    return "public";
  }
  if (kind === 6) {
    const g = ipv6Groups(address);
    if (!g) return null;
    if (g.slice(0, 5).every(n => n === 0) && g[5] === 0xffff) {
      return classifyIpAddress(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
    }
    if (g.slice(0, 7).every(n => n === 0)) return g[7] === 1 ? "private" : "forbidden";
    if ((g[0] & 0xffc0) === 0xfe80) return "forbidden";
    if (g[0] === 0xfd00 && g[1] === 0x0ec2) return "forbidden";
    if (g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0) return "private";
    return "public";
  }
  return null;
}

/**
 * Classify a host name or IP literal against the private-network rule.
 * @param {string} hostname Lower-case host without brackets.
 * @returns {"forbidden"|"private"|"public"}
 */
export function classifyHost(hostname) {
  const ip = classifyIpAddress(hostname);
  if (ip) return ip;
  if (METADATA_HOSTS.has(hostname)) return "forbidden";
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")
    || hostname.endsWith(".ts.net")) return "private";
  return "public";
}

/**
 * Stable identifier of a host that an egress acknowledgement is bound to.
 * @param {string} host Host name or IP, with optional port.
 * @returns {string} Hex SHA-256 of the lower-cased host.
 */
export function decisionHostHash(host) {
  return createHash("sha256").update(String(host).trim().toLowerCase()).digest("hex");
}

/**
 * Check a configured decision base URL.
 * @param {unknown} raw Configured address.
 * @returns {{ok: true, url: string, host: string, hostname: string, private: boolean, plainHttp: boolean, warning: string|null}
 *   |{ok: false, reason: string}} Result; reason is one of invalid-url, scheme, credentials, forbidden-address, http-public.
 */
export function checkDecisionUrl(raw) {
  const url = typeof raw === "string" ? URL.parse(raw.trim()) : null;
  if (!url) return { ok: false, reason: "invalid-url" };
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: "scheme" };
  if (url.username || url.password) return { ok: false, reason: "credentials" };
  // A query string is where tokens end up (?token=...); keys belong in apiKeyEnv or apiKeyRef.
  if (url.hash || url.search) return { ok: false, reason: "invalid-url" };
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const kind = classifyHost(hostname);
  if (kind === "forbidden") return { ok: false, reason: "forbidden-address" };
  const plainHttp = url.protocol === "http:";
  if (plainHttp && kind !== "private") return { ok: false, reason: "http-public" };
  return {
    ok: true, url: url.href, host: url.host.toLowerCase(), hostname, private: kind === "private", plainHttp,
    warning: plainHttp ? "unencrypted-private-network" : null,
  };
}

/**
 * Apply the address rule to one address a host name resolved to.
 * @param {string} address Resolved IP literal.
 * @param {{plainHttp: boolean}} options Whether the request is unencrypted.
 * @returns {boolean} True when the connection may proceed.
 */
export function checkResolvedAddress(address, { plainHttp }) {
  const kind = classifyIpAddress(address);
  if (kind === null || kind === "forbidden") return false;
  return !plainHttp || kind === "private";
}
