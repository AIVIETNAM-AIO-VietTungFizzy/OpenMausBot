// Pairing from the server's own Pair dialog, with one click on the extension's button. Security: the server is the
// tab's own origin as Chrome reports it, never an address the page writes; the page is asked only for the code, read
// from a fixed element by a fixed function, and only when the person clicks the button on that tab (activeTab). The
// person then confirms the server by its origin, and the first time a server is used, says it is their own.
import { PAIR_HASH, normalizePairingCode } from "../../shared/browser-device/protocol.ts";
import { linkAddress } from "./dial.ts";

/** What the popup offers to pair with: the tab's origin and the code its Pair dialog shows. */
export type PairOffer = { server: string; code: string };

/** Runs in the tab, in the extension's isolated world: the text of the Pair dialog's two fixed elements, only when the
 * page holds exactly one dialog with one of each, open as a modal and drawn. Anything else on the page that carries
 * these marks (a diagram in a chat, say) makes it answer nothing. */
export function readPairDialog(): { code: string | null; address: string | null } {
  const none = { code: null, address: null };
  const roots = document.querySelectorAll("[data-browser-device-pair]");
  const codes = document.querySelectorAll("[data-browser-device-code]");
  const addresses = document.querySelectorAll("[data-browser-device-address]");
  if (roots.length !== 1 || codes.length !== 1 || addresses.length !== 1) return none;
  const [root, code, address] = [roots[0]!, codes[0]!, addresses[0]!];
  if (!root.contains(code) || !root.contains(address) || !root.closest("[role=dialog][aria-modal=true]")) return none;
  if (!code.getClientRects().length || !address.getClientRects().length) return none;
  return { code: code.textContent, address: address.textContent };
}

/** An offer only when the tab is an https server address the extension may dial, with the Pair dialog's mark, the
 * dialog shows a well-formed code, and the address it shows is that very origin: a page that names another server
 * gets no one-click offer. */
export function pairOffer(tabUrl: string | undefined, read: { code: unknown; address: unknown } | null | undefined): PairOffer | null {
  if (!tabUrl || !read) return null;
  if ("error" in linkAddress(tabUrl)) return null;
  const url = new URL(tabUrl);
  if (url.hash !== PAIR_HASH) return null;
  const server = url.origin;
  const code = typeof read.code === "string" ? read.code.trim() : "";
  if (!/^[A-Z0-9]{8,24}$/u.test(normalizePairingCode(code))) return null;
  if (typeof read.address !== "string" || read.address.trim() !== server) return null;
  return { server, code };
}
