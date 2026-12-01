// The sites the person approved for bots, kept in this browser only. The server holds no copy that counts: a setting a
// program on the server can write must not decide which of the person's sites a bot may act on.
import { classifyUrl } from "../../shared/browser-device/scope.ts";

export const MAX_APPROVED_ORIGINS = 50;

/** `https://host[:port]` for an address a tab may be allowed on, or null. */
export function originOf(url: string): string | null {
  if (classifyUrl(url) !== "ok") return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** What the person typed in the options page, as an origin; a bare host means https. */
export function parseApprovedOrigin(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  return originOf(/^[a-z][a-z0-9+.-]*:\/\//iu.test(text) ? text : `https://${text}`);
}

export function normalizeApproved(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const origins = list.flatMap((entry) => (typeof entry === "string" ? [originOf(entry)] : [])).filter((origin): origin is string => origin !== null);
  return [...new Set(origins)].slice(0, MAX_APPROVED_ORIGINS);
}

export function isApproved(origin: string, approved: readonly string[]): boolean {
  return approved.includes(origin);
}
