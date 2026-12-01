// Where the extension may connect. Security: only an https address that is not this computer or a private network, so
// the link always has TLS and a page or program on the local machine cannot stand in for the server.
import { classifyUrl } from "../../shared/browser-device/scope.ts";

export const LINK_PATH = "/api/browser-devices/link";

/** The link address for a saved server address, or why it cannot be dialled. */
export function linkAddress(serverUrl: string): { url: string; wsOrigin: string } | { error: string } {
  let parsed: URL;
  try { parsed = new URL(serverUrl.trim()); } catch { return { error: "That is not an address." }; }
  if (parsed.protocol !== "https:") return { error: "The server address must start with https://." };
  if (parsed.username || parsed.password) return { error: "The server address must not carry a name or a password." };
  if (classifyUrl(parsed.origin) !== "ok") return { error: "That address is on this computer or a private network. Use the address you open OpenMausBot at from outside." };
  const wsOrigin = `wss://${parsed.host}`;
  return { url: `${wsOrigin}${LINK_PATH}`, wsOrigin };
}
