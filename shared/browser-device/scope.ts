/** Which pages the companion extension may attach to, read and navigate. Literal checks only: a public name that
 * resolves to a private address is not caught here (the extension has no DNS API). */

export type Scope = { origins: readonly string[] };

const WEB_STORE_HOSTS = new Set(["chromewebstore.google.com", "chrome.google.com"]);
const LOCAL_SUFFIXES = [".localhost", ".local", ".localdomain", ".internal", ".home.arpa"];

function ipv4Octets(host: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
}

function ipv4Local([a, b, c]: readonly number[]): boolean {
  return a === 0 || a === 10 || a === 127 || a! >= 224
    || (a === 100 && b! >= 64 && b! <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b! >= 16 && b! <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && c === 0)
    || (a === 198 && (b === 18 || b === 19));
}

/** The eight sixteen-bit groups of an IPv6 literal as the URL parser prints it (no brackets, no zone). */
function ipv6Groups(host: string): number[] | null {
  const [head = "", tail, extra] = host.split("::");
  if (extra !== undefined) return null;
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  if (fill < 0) return null;
  const groups = [...left, ...Array<string>(fill).fill("0"), ...right].map((group) => (/^[0-9a-f]{1,4}$/iu.test(group) ? Number.parseInt(group, 16) : Number.NaN));
  return groups.length === 8 && groups.every((group) => !Number.isNaN(group)) ? groups : null;
}

const embedded = (high: number, low: number) => [high >> 8, high & 0xff, low >> 8, low & 0xff];

function ipv6Local(groups: readonly number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (zeroPrefix && (g5 === 0 || g5 === 0xffff)) return g5 === 0 || ipv4Local(embedded(g6, g7));
  // IPv4-translated (::ffff:0:a.b.c.d).
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return ipv4Local(embedded(g6, g7));
  if (g0 === 0x64 && g1 === 0xff9b) return g2 === 1 || ipv4Local(embedded(g6, g7));
  if (g0 === 0x2002) return ipv4Local(embedded(g1, g2));
  return (g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0 || (g0 & 0xfe00) === 0xfc00 || (g0 & 0xff00) === 0xff00 || (g0 === 0x2001 && g1 === 0);
}

function localHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, "");
  if (host.startsWith("[") && host.endsWith("]")) {
    const groups = ipv6Groups(host.slice(1, -1));
    return groups === null || ipv6Local(groups);
  }
  const octets = ipv4Octets(host);
  if (octets) return ipv4Local(octets);
  return host === "" || host === "localhost" || !host.includes(".") || LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function parsed(url: string): URL | null {
  try { return new URL(url); } catch { return null; }
}

/** Whether the extension may attach to a page at this address at all. */
export function classifyUrl(url: string): "ok" | "restricted_url" {
  if (url === "about:blank") return "ok";
  const target = parsed(url);
  if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) return "restricted_url";
  if (target.username || target.password) return "restricted_url";
  const host = target.hostname.toLowerCase().replace(/\.$/u, "");
  return WEB_STORE_HOSTS.has(host) || localHost(target.hostname) ? "restricted_url" : "ok";
}

/** The exact origin (scheme, host and port) is one the grant names. */
export function inScope(url: string, scope: Scope): boolean {
  const target = parsed(url);
  return target !== null && (target.protocol === "http:" || target.protocol === "https:") && scope.origins.includes(target.origin);
}

export function navigationRefusal(url: string, scope: Scope): "restricted_url" | "out_of_scope" | null {
  if (classifyUrl(url) !== "ok" || url === "about:blank") return "restricted_url";
  return inScope(url, scope) ? null : "out_of_scope";
}
