// What a bot is told when a call to the person's own Chrome is refused or its outcome is not known. Each text says what
// happened, what the bot may do next, and what to tell the person. None offers another browser: a profile that means
// "a tab I allow in my Chrome" never opens one here.
import { OWNER_RULE_REFUSAL, type ExtRefusal, type ServerRefusal } from "../../../shared/browser-device/protocol.ts";
import type { NotSentReason } from "./link.ts";
import type { OwnerRefusal } from "./owner.ts";

export type GuidanceCode = ExtRefusal | ServerRefusal | NotSentReason | "unknown" | "unanswered" | "no_turn";

const NO_OTHER_BROWSER = "Do not use another browser or another way to reach the page.";
const TELL = "Tell the person in one sentence";

export const SNAPSHOT_FIRST = "Take a snapshot to see the page as it is now.";
export const NOT_PROOF = "Dispatched is not proof. Take a snapshot to check.";

const TEXT: Record<GuidanceCode, string> = {
  disabled: `My Chrome (Extension) is turned off on this server. ${TELL} that it is off in Settings → Desktops & browser. ${NO_OTHER_BROWSER}`,
  offline: `The person's Chrome is not connected: no paired browser is online for them. ${TELL} to open Chrome with the OpenMausBot extension, or to pair it under Settings → Browser devices. ${NO_OTHER_BROWSER}`,
  no_grant_for_bot: `The person has not allowed a tab for you in this conversation. ${TELL} to open the tab they want you to use, click the OpenMausBot extension and allow it for you. A tab they allowed in another conversation stays with that conversation. ${NO_OTHER_BROWSER}`,
  no_grant: `The tab is no longer allowed for you. ${TELL} to allow the tab again from the OpenMausBot extension. ${NO_OTHER_BROWSER}`,
  ambiguous_grant: `The person has allowed more than one tab for you and none is tied to this conversation yet. ${TELL} to stop all but the one they mean from the OpenMausBot extension. ${NO_OTHER_BROWSER}`,
  someone_else: `${OWNER_RULE_REFUSAL}, from the device they paired it on, can use their Chrome: not a routine, a group chat, work another bot handed in, an edited message, or a conversation someone else wrote in. ${TELL} to start a new conversation with you from that device and ask there. ${NO_OTHER_BROWSER} Asking again, or handing the work to another bot, cannot change this.`,
  reconcile_required: `Your last action on this tab may or may not have happened, so nothing else that changes the page is sent yet. ${SNAPSHOT_FIRST} Then decide from what you see whether the action took effect; do not repeat it blindly.`,
  look_first: `You have not looked at this tab since the person allowed it, so nothing that changes the page is sent yet. ${SNAPSHOT_FIRST}`,
  stopped: `The person stopped your use of the tab. Do not try again. ${TELL} that you stopped because they pressed Stop, and wait for them.`,
  paused: `The tab left the site the person allowed, so your use of it is paused. ${TELL} to go back to the allowed site and press Resume in the OpenMausBot extension. ${NO_OTHER_BROWSER}`,
  stale_lease: `Another turn was using this tab. ${SNAPSHOT_FIRST}`,
  stale_ref: `That element is from an earlier view of the page: the page changed or a newer snapshot replaced it. ${SNAPSHOT_FIRST} Use only refs from the newest snapshot.`,
  deadline: "The action was not started in time. Nothing was done on the page. You may try once more.",
  busy: "Another turn or another call is using this tab now. Wait for it to finish; do not retry in a loop.",
  out_of_scope: `That address is outside the site the person allowed for this tab. ${TELL} which site you need, so they can allow a tab there. ${NO_OTHER_BROWSER}`,
  tab_not_visible: `The allowed tab cannot be seen (another tab is shown in its window, or the window is minimized or covered), so nothing was done on the page. ${TELL} to show that tab and keep its window visible while you work; they can keep typing in another window.`,
  not_focused: `On this computer Chrome cannot tell whether another window covers the allowed tab, so it acts only while that tab's window has the focus, and it does not now. Nothing was done on the page. ${TELL} to click into that Chrome window and keep it in front while you work.`,
  focus_elsewhere: `No field of the allowed site has the keyboard focus inside the page (no field was clicked yet, or the focus is in a part that belongs to another site), so nothing was typed. ${SNAPSHOT_FIRST} Then click or fill a field of the allowed site by its ref before typing.`,
  user_active: "The person was just using the allowed tab themself, so nothing was done on the page: a page could turn the action into a new window that takes their keyboard. Wait a few seconds, then try once more.",
  opens_new_tab: `That link or button opens a new tab or window, which the person's Chrome does not allow you, so nothing was clicked. If you know its address on the allowed site, navigate this tab there; otherwise ${TELL.toLowerCase()} to open it themself.`,
  obscured: `Something else covers that element, so it was not clicked. ${SNAPSHOT_FIRST} A dialog or an overlay may need closing first.`,
  restricted_url: `That address cannot be used with the person's Chrome: browser pages, local files, addresses on a private network and the Chrome Web Store are never opened. ${NO_OTHER_BROWSER}`,
  unknown_action: "The person's own Chrome takes only these tools: agent_browser_status, agent_browser_snapshot, agent_browser_read, agent_browser_click, agent_browser_fill, agent_browser_type, agent_browser_press, agent_browser_scroll, agent_browser_navigate and agent_browser_wait. Screenshots, uploads, downloads, scripts, dialogs and other tabs are not available there.",
  invalid_params: "That tool was given arguments the person's own Chrome does not take. Elements are named only by a ref from the newest snapshot (such as s3e12): no selector, no x and y, no tab.",
  detached: `Chrome stopped the extension's access to the tab (the person closed the notice bar, or the tab closed). ${TELL} to allow the tab again from the OpenMausBot extension.`,
  cancelled: "Your turn ended before the action was sent. Nothing was done on the page.",
  version: `The OpenMausBot extension in the person's Chrome is a different version from this server. ${TELL} to update the extension.`,
  unknown: `The action was sent but no answer came back, so it may or may not have happened. Do not repeat it. ${SNAPSHOT_FIRST} Then decide from what you see.`,
  unanswered: "No answer came back from the person's Chrome. Nothing was changed on the page; you may ask again once.",
  no_turn: "The person's own Chrome can be used only from inside a turn that answers them.",
};

/** What to do about a failure the extension names, where there is something to do. */
const FAILED: Record<string, string> = {
  page_zoomed: `The page is pinched in, so nothing was clicked or scrolled. ${TELL} to zoom the page back out.`,
  frame_in_the_way: "The wheel was not turned: what is in the middle of the view is not the allowed site's own page. If the element you need is in the snapshot, act on it by its ref, which brings it into view. Do not click anything only to scroll.",
  target_not_focused: "The field did not take the keyboard focus, so nothing was typed.",
  not_editable: "That element is not a field that takes text (or a list that takes a choice), so nothing was typed. Take a snapshot and fill a text field, a text area or a list.",
  no_such_option: "The list has no option with that text, so nothing was chosen. Take a snapshot to read the options, then fill the list with one of them exactly.",
  focus_not_editable: "What has the focus in the page is not a field that takes text, so nothing was typed. Fill the field by its ref instead.",
  unsupported_key: "That key cannot be pressed in the person's Chrome. Keys that work: Enter, Escape, Backspace, Delete, Space, the arrow keys, Home, End, PageUp, PageDown and single characters, with no modifier. To move to another field, fill it or click it by its ref; Tab is not available.",
  page_moved: "The page was still moving, so nothing was clicked or scrolled. Take a snapshot when it has come to rest, then act on what the snapshot shows.",
  page_too_far: `The page is scrolled too far for a click or the wheel to be placed exactly, so nothing was clicked or scrolled. Keys still work: press Home or PageUp to move back up the page, then take a snapshot. A key acts where the keyboard focus is, so if the focus is in a field or a list, do not press it there. If what the person asked for is only down there, ${TELL.toLowerCase()} that the page is too long at that point.`,
};

export function failureGuidance(code: string): string {
  return Object.hasOwn(FAILED, code) ? FAILED[code]! : "";
}

/** What a bot whose browser is a tab in the person's own Chrome is told about it, in place of the built-in browser's words. */
export const EXTENSION_BROWSER_SYSTEM_PROMPT =
  " Your browser is one tab in the person's own Chrome, which they allow for you from the OpenMausBot extension, for one site and a limited time. It is their signed-in browser: act only on what they asked. Use agent_browser_snapshot to see the page as an accessibility tree with refs such as s3e12, and agent_browser_read for its text; agent_browser_click and agent_browser_fill act on a ref from the newest snapshot only; agent_browser_type and agent_browser_press act at the focus; agent_browser_scroll, agent_browser_navigate (the allowed site only) and agent_browser_wait do what they say; agent_browser_status says where the tab is. There are no screenshots, uploads, downloads, scripts, other tabs or other sites. The tab must stay visible in its window while you act, so the person can see it; you never get their keyboard focus. Your actions reach the page as its own events, not as the person's input: menus that open only on hover, Tab and shortcuts, links that open a new tab, and controls that ignore such events do not work, and you wait a few seconds after the person has used the tab themself. An action's answer says it was sent, not that it worked: take a snapshot to check, and never repeat an action whose outcome is unknown. When a tool says what the person must do, tell them in one sentence and stop; never try another browser or another way to reach the page.";

export function extensionGuidance(code: GuidanceCode): string {
  return TEXT[code];
}

/** Why the owner rule refused a turn, as the bot hears it: one text, so it says nothing of who else wrote or what is online. */
export function ownerGuidance(_refusal: OwnerRefusal): string {
  return TEXT.someone_else;
}
