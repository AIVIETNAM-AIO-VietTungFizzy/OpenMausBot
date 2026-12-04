// Runs one act on a granted tab through the debugger. The set of actions is fixed here: nothing the server sends names a
// debugger command, a script or a coordinate.
//
// Security invariants:
// - GrantState.check passes before the first step and again between the steps of an action that takes several; a check
//   that fails after input reached the page ends the action as failed and partial, never as done.
// - A ref is used only after Chrome confirms the node still exists with the role and name the snapshot showed.
// - A click goes only where a hit test, made as a real click would be and at the very point the mouse will go to, finds
//   the target itself (or something inside it) in the target's own frame, and never an element that holds another
//   document.
// - The grant is checked again, with no pause in between, at the last moment before every input, navigation or reload,
//   and nothing more is sent once the page has navigated since the act began.
// - Nothing sent to the page carries user activation: no mouse press, key or text insertion from the debugger. Clicks,
//   keys and text are the page's own DOM events and editing commands, made by the fixed scripts below, so a page cannot
//   use a bot action to open a tab or window, go fullscreen or take the person's focus (Chrome 158).
// - Nothing that reaches the page is sent while the page still holds the transient activation of the person's own
//   input: a page could otherwise spend it, from the bot's action, on a new window that takes the focus.
// - Typed text and keys go where the page's focus is, followed from the main document down first: it must end in a
//   frame of a site the grant names, and for fill on the field itself.
// - What is read is kept only from frames that still hold the same document afterwards, and the address and title are
//   given only for a page that passed the check after it was read.
// - The only scripts ever run in a page are the fixed texts below, in an isolated world the page cannot see or change.
import { PROTOCOL_VERSION, type ActFrame, type PressKey, type ExtRefusal, type InflightPhase, type ResultFrame } from "../../shared/browser-device/protocol.ts";
import { formatRead, formatSnapshot, refIdentity, type AXNode, type FrameInput, type RefRecord } from "../../shared/browser-device/observe.ts";
import { navigationRefusal } from "../../shared/browser-device/scope.ts";
import type { GrantState, PageState } from "./grants.ts";
import { collectFrames, type TabCdp } from "./observe-cdp.ts";

export interface ActionHost {
  cdp: TabCdp;
  grants: GrantState;
  /** The tab as it is this instant. */
  page(): Promise<PageState>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Records how far the act got where a later worker of this browser session can still read it. Settles once it is kept. */
  journal(id: string, phase: InflightPhase): void | Promise<void>;
  /** The server asked to cancel this act. */
  cancelled(id: string): boolean;
  /** Settles once every debugger command this act sent has been answered, however late. Absent: they all have. */
  quiet?(): Promise<void> | null;
}

export const ISOLATED_WORLD = "omb-extension";
// Walks up through shadow roots too: a hit inside an element's own shadow tree is a hit on that element.
const CONTAINS = "function (other) { for (let node = other; node; node = node.parentNode || node.host) if (node === this) return true; return false; }";
const ACTIVE_ELEMENT = "document.activeElement";
const IS_ACTIVE = "navigator.userActivation.isActive";
const HAS_FOCUS = "document.hasFocus()";
const IS_FOCUSED = "function () { return this === this.ownerDocument.body || this.matches(':focus'); }";
const SHADOW_ACTIVE_ELEMENT = "function () { return this.activeElement; }";
const OBJECT_GROUP = "omb-extension";
/** Elements that hold another document or a plugin: input sent to one lands in something the ref does not name. */
const FRAME_OWNERS = new Set(["IFRAME", "FRAME", "OBJECT", "EMBED", "FENCEDFRAME", "PORTAL"]);
const MAX_FOCUS_FRAMES = 8;
const MAX_FOCUS_SHADOWS = 16;
const OBSERVE_MS = 300;
const WAIT_STEP_MS = 250;
const WAIT_TEXT_DEFAULT_MS = 10_000;
const PAGE_CHANGED = "page_changed";
const ACTIVATION_WAIT_MS = 6_000;
/** The legacy key code many pages still read. */
const KEY_CODES: Record<PressKey, number> = {
  Enter: 13, Escape: 27, Backspace: 8, Delete: 46, Space: 32, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34,
};
const FOCUSABLE = "a[href],area[href],button,input,select,textarea,summary,iframe,[tabindex],[contenteditable]:not([contenteditable=false])";
const DEEP_ACTIVE = "const deepActive = () => { let a = document.activeElement; while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; return a; };";
const EDITABLE = `const editable = (el) => !!el && !el.disabled && !el.readOnly && (el instanceof HTMLTextAreaElement || el.isContentEditable
  || (el instanceof HTMLInputElement && /^(text|search|email|url|tel|password|number)$/.test(el.type)));`;
const INSERT = `const insert = (el, text) => { if (document.execCommand(text === "" ? "delete" : "insertText", false, text)) return;
  if (!("value" in el)) throw new Error("not_editable");
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const start = el.selectionStart ?? el.value.length, end = el.selectionEnd ?? el.value.length;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, el.value.slice(0, start) + text + el.value.slice(end));
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text })); };`;
/** Each script that acts first looks again, in its own frame, for the person's activation: the main frame was asked a
 * moment before, and a click of theirs in between would otherwise be spent by the act. */
const STILL_QUIET = `if (navigator.userActivation.isActive) return "user_active";`;
/** A click as the page's own events, on what a click at (x, y) would reach: pointer and mouse events, the focus a press
 * gives, then the click, whose default action (follow a link, submit, toggle) the browser still takes. */
const POINTER_CLICK = `function (x, y) { ${STILL_QUIET}
  const el = this.nodeType === 1 ? this : this.parentElement; if (!el) return false;
  const base = { cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0 };
  const pointer = (type, buttons, bubbles = true) => el.dispatchEvent(new PointerEvent(type, { ...base, bubbles, buttons, pointerId: 1, pointerType: "mouse", isPrimary: true, width: 1, height: 1 }));
  const mouse = (type, buttons, detail, bubbles = true) => el.dispatchEvent(new MouseEvent(type, { ...base, bubbles, buttons, detail }));
  pointer("pointerover", 0); pointer("pointerenter", 0, false); mouse("mouseover", 0, 0); mouse("mouseenter", 0, 0, false);
  pointer("pointermove", 0); mouse("mousemove", 0, 0);
  if (pointer("pointerdown", 1) && mouse("mousedown", 1, 1)) { const f = el.closest(${JSON.stringify(FOCUSABLE)}); if (f && f !== document.activeElement) f.focus({ preventScroll: true }); }
  pointer("pointerup", 0); mouse("mouseup", 0, 1);
  el.dispatchEvent(new MouseEvent("click", { ...base, bubbles: true, buttons: 0, detail: 1 }));
  return true; }`;
/** Whether what a click, or Enter or Space at the focus, would activate is a link or a submission aimed at another tab or
 * window. Chrome refuses those without user activation, so they are refused here, before anything reaches the page. */
const NEW_TAB = `const opensNewTab = (el, key) => {
  const away = (target) => !!target && !/^_(self|parent|top)$/i.test(target);
  const base = document.querySelector("base[target]")?.target ?? "";
  const up = (from, selector) => { for (let node = from; node; node = node.parentNode || node.host) if (node.nodeType === 1 && node.matches(selector)) return node; return null; };
  const targetOf = (link) => typeof link.target === "string" ? link.target : link.target?.baseVal ?? link.getAttribute("target") ?? "";
  const link = up(el, "a[href],area[href],a[*|href]");
  if (link) return key !== "Space" && away(targetOf(link) || base);
  const label = up(el, "label");
  const control = label?.control ?? up(el, "button,input");
  if (control && control.form && key !== "char") {
    const submits = control.type === "submit" || control.type === "image";
    if (submits) return away(control.formTarget || control.form.target || base);
    if (key === "Enter" && control instanceof HTMLInputElement) { const by = [...control.form.elements].find((e) => e.type === "submit" || e.type === "image"); return away((by && by.formTarget) || control.form.target || base); }
  }
  return false; };`;
const CLICK_OPENS_NEW_TAB = `function () { ${NEW_TAB} const el = this.nodeType === 1 ? this : this.parentElement; return !!el && opensNewTab(el, "click"); }`;
const KEY_OPENS_NEW_TAB = `function (name) { ${DEEP_ACTIVE} ${NEW_TAB} const el = deepActive(); return !!el && (name === "Enter" || name === "Space") && opensNewTab(el, name); }`;
const FILLABLE = `function () { ${EDITABLE} return this instanceof HTMLSelectElement ? !this.disabled : editable(this); }`;
/** Replaces what a field holds: focus, select all, insert, as the page's own editing commands. A select takes the option
 * whose label, text or value is the text. */
const FILL_FIELD = `function (text) { ${STILL_QUIET} ${DEEP_ACTIVE} ${EDITABLE} ${INSERT}
  const el = this;
  if (el instanceof HTMLSelectElement) {
    const option = [...el.options].find((o) => o.label === text || o.text.trim() === text || o.value === text);
    if (!option || option.disabled) return "no_such_option";
    el.focus({ preventScroll: true }); el.selectedIndex = option.index;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true })); el.dispatchEvent(new Event("change", { bubbles: true }));
    return "done"; }
  if (!editable(el)) return "not_editable";
  el.focus({ preventScroll: true });
  const now = deepActive(); if (now !== el && !(el.isContentEditable && el.contains(now))) return "target_not_focused";
  if (el.isContentEditable) getSelection().selectAllChildren(el); else { try { el.select(); } catch {} if (el.selectionStart !== null && (el.selectionStart !== 0 || el.selectionEnd !== el.value.length)) el.setSelectionRange(0, el.value.length); }
  try { insert(el, text); } catch { return "not_editable"; }
  if ("value" in el) el.dispatchEvent(new Event("change", { bubbles: true }));
  return "done"; }`;
const FOCUS_EDITABLE = `function () { ${DEEP_ACTIVE} ${EDITABLE} return editable(deepActive()); }`;
const INSERT_AT_FOCUS = `function (text) { ${STILL_QUIET} ${DEEP_ACTIVE} ${EDITABLE} ${INSERT} const el = deepActive();
  if (!editable(el)) return "focus_not_editable"; try { insert(el, text); } catch { return "focus_not_editable"; } return "done"; }`;
/** A key as the page's own keydown and keyup, at the focus, with the default action Chrome would take when the page does
 * not cancel it: new line or implicit submission for Enter, activation for Enter or Space on a control, deletion in a
 * field, the page scrolled for the paging keys outside a field. */
const PRESS_KEY = `function (name, key, keyCode) { ${STILL_QUIET} ${DEEP_ACTIVE} ${EDITABLE} ${INSERT}
  const el = deepActive() || document.body; const init = { key, code: name === "Space" ? "Space" : /^[a-z]$/i.test(key) ? "Key" + key.toUpperCase() : /^[0-9]$/.test(key) ? "Digit" + key : name, bubbles: true, cancelable: true, composed: true, view: window, keyCode, which: keyCode };
  const go = el.dispatchEvent(new KeyboardEvent("keydown", init)); let effect = "none";
  if (go) {
    const field = editable(el), scroller = document.scrollingElement || document.documentElement, page = innerHeight * 0.875;
    if (name === "Enter") {
      if (el instanceof HTMLTextAreaElement || el.isContentEditable) { insert(el, "\\n"); effect = "newline"; }
      else if (el instanceof HTMLInputElement && el.form) { const b = [...el.form.elements].find((e) => e.type === "submit" || e.type === "image"); if (b) { if (!b.disabled) b.click(); } else el.form.requestSubmit(); effect = "submit"; }
      else if (el.matches("a[href],button,summary,input[type=button],input[type=submit],input[type=reset],[role=button],[role=link],[role=menuitem],[role=tab]")) { el.click(); effect = "activate"; }
    } else if (name === "Space") {
      if (field) { insert(el, " "); effect = "text"; }
      else if (el.matches("button,summary,input[type=checkbox],input[type=radio],input[type=button],input[type=submit],input[type=reset],[role=button],[role=checkbox],[role=switch],[role=menuitem],[role=tab]")) { el.click(); effect = "activate"; }
      else { scroller.scrollBy(0, page); effect = "scroll"; }
    } else if (name === "Backspace" || name === "Delete") { if (field) { document.execCommand(name === "Backspace" ? "delete" : "forwardDelete"); effect = "delete"; } }
    else if (!field && (name === "PageDown" || name === "PageUp")) { scroller.scrollBy(0, name === "PageDown" ? page : -page); effect = "scroll"; }
    else if (!field && (name === "Home" || name === "End")) { scroller.scrollTo(scroller.scrollLeft, name === "Home" ? 0 : scroller.scrollHeight); effect = "scroll"; }
    else if (!field && (name === "ArrowDown" || name === "ArrowUp")) { scroller.scrollBy(0, name === "ArrowDown" ? 40 : -40); effect = "scroll"; }
    else if (name === "char" && field) { insert(el, key); effect = "text"; }
  }
  el.dispatchEvent(new KeyboardEvent("keyup", init));
  return effect; }`;

/** Every script the extension runs in a page. Those that reach the page as input: click, fill, insert, press. */
export const SCRIPTS = {
  click: POINTER_CLICK, clickOpensNewTab: CLICK_OPENS_NEW_TAB, keyOpensNewTab: KEY_OPENS_NEW_TAB, fillable: FILLABLE, fill: FILL_FIELD,
  focusEditable: FOCUS_EDITABLE, insert: INSERT_AT_FOCUS, press: PRESS_KEY, contains: CONTAINS, isFocused: IS_FOCUSED, shadowActive: SHADOW_ACTIVE_ELEMENT,
} as const;

/** A check failed. Before any input reached the page this is a refusal; after, a partial failure. */
class Stopped extends Error {
  readonly code: ExtRefusal;
  constructor(code: ExtRefusal) { super(code); this.code = code; }
}

/** `navGen`: which document the act began on. */
type Run = { act: ActFrame; host: ActionHost; touched: boolean; navGen: number };
type Done = { outcome: "done"; data?: Extract<ResultFrame, { outcome: "done" }>["data"] } | { outcome: "dispatched"; verified: boolean | null };
type Described = { node: { backendNodeId?: number; nodeName?: string; frameId?: string; shadowRoots?: Array<{ backendNodeId: number; shadowRootType?: string }> } };
type Remote = { objectId?: string };

/** The action cannot go on, for a reason that is no refusal code. */
const failure = (code: string) => Object.assign(new Error(code), { failure: code });

const holdsAnotherDocument = (node: Described["node"]) => FRAME_OWNERS.has(String(node.nodeName ?? "").toUpperCase()) || node.frameId !== undefined;

/** The page as it is now, once the act may still run on it. */
async function recheck(run: Run, record?: RefRecord): Promise<PageState> {
  if (run.host.cancelled(run.act.id)) throw new Stopped("cancelled");
  let page: PageState;
  try {
    page = await run.host.page();
  } catch {
    // The tab cannot be asked: say why the grant is gone when it is, and that Chrome cut the tab off otherwise.
    throw new Stopped(run.host.grants.precheck(run.act, run.host.now(), true) ?? "detached");
  }
  const refusal = run.host.grants.check(run.act, run.host.now(), page, true);
  if (refusal) throw new Stopped(refusal);
  if (record) await confirmRef(run.host.cdp, record);
  return page;
}

/** Chrome still has the node, and it is still what the snapshot showed. */
async function confirmRef(cdp: TabCdp, record: RefRecord): Promise<void> {
  try {
    await cdp.send("DOM.describeNode", { backendNodeId: record.backendNodeId });
    const { nodes } = await cdp.send<{ nodes: AXNode[] }>("Accessibility.getPartialAXTree", { backendNodeId: record.backendNodeId, fetchRelatives: false });
    const node = nodes.find((candidate) => candidate.backendDOMNodeId === record.backendNodeId) ?? nodes[0];
    const identity = node ? refIdentity(node) : null;
    if (!identity || identity.role !== record.role || identity.nameHash !== record.nameHash) throw new Stopped("stale_ref");
  } catch (error) {
    throw error instanceof Stopped ? error : new Stopped("stale_ref");
  }
}

type Point = { x: number; y: number };
const EXACT_SCROLL_LIMIT = 2 ** 18;

async function centre(cdp: TabCdp, record: RefRecord): Promise<Point> {
  const { quads } = await cdp.send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId: record.backendNodeId });
  const quad = quads.find((candidate) => candidate.length === 8);
  if (!quad) throw new Stopped("obscured");
  return { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 };
}

/** Sends input, a navigation or a reload. But for a mouse press with its release and the release of a key, this is the
 * only way any of them leaves this file. The grant is checked first, with no pause before the send. */
function input<T = unknown>(run: Run, method: string, params: Record<string, unknown> = {}): Promise<T> {
  lastCheck(run);
  run.touched = true;
  return run.host.cdp.send<T>(method, params);
}

/** Throws unless the grant still stands and the page is the one the act began on. Nothing is awaited here. */
function lastCheck(run: Run): void {
  const { grants } = run.host;
  if (run.host.cancelled(run.act.id)) throw new Stopped("cancelled");
  const refusal = grants.precheck(run.act, run.host.now(), true);
  if (refusal) throw new Stopped(refusal);
  if (grants.get(run.act.grantId)?.navGen !== run.navGen) throw new Stopped("stale_ref");
}

/** What is at a point of the view, as a real click or wheel there would find it, and the point the mouse must then be
 * given. The hit test takes a whole-numbered point of the document, the mouse a point of the view; on a page scrolled
 * by a fraction of a pixel the nearest testable point is not the one asked for, so the mouse goes to the tested one. */
async function hitAt(cdp: TabCdp, point: Point): Promise<{ backendNodeId: number; frameId?: string; node: Described["node"]; point: Point; scrolled: Point }> {
  type Seen = { scale: number; offsetX: number; offsetY: number; pageX: number; pageY: number };
  const { cssVisualViewport: seen } = await cdp.send<{ cssVisualViewport: Seen }>("Page.getLayoutMetrics");
  // Pinched in, what is seen is a part of the laid-out view and the two points are no longer the same one: nothing is
  // clicked or scrolled until the person has zoomed back out. Unpinched, where what is seen starts is how far the
  // page is scrolled, fractions included.
  const within = (value: unknown, limit: number) => typeof value === "number" && Math.abs(value) <= limit;
  if (seen.scale !== 1 || !within(seen.offsetX, 0.5) || !within(seen.offsetY, 0.5)) throw failure("page_zoomed");
  // Chrome reports the scroll in single precision. At a zoom other than 100% the mouse then lands off the tested
  // point by up to a step of that figure: at most a sixty-fourth of a pixel up to this limit, and whole rows apart
  // from a few million pixels on (seen in Chrome 158). A scroll that is not a number is refused the same way.
  if (!within(seen.pageX, EXACT_SCROLL_LIMIT) || !within(seen.pageY, EXACT_SCROLL_LIMIT)) throw failure("page_too_far");
  // The whole-numbered point nearest the one asked for, a half going down: for the middle of anything a pixel or more
  // across, that point is still on it. The sum is not exact, so a hair under a half counts as a half.
  const nearest = (value: number) => Math.ceil(value - 0.5 - 1e-4);
  const tested = { x: nearest(point.x + seen.pageX), y: nearest(point.y + seen.pageY) };
  const hit = await cdp.send<{ backendNodeId: number; frameId?: string }>("DOM.getNodeForLocation", { ...tested, includeUserAgentShadowDOM: false, ignorePointerEventsNone: false });
  return {
    ...hit, node: (await cdp.send<Described>("DOM.describeNode", { backendNodeId: hit.backendNodeId })).node,
    point: { x: tested.x - seen.pageX, y: tested.y - seen.pageY }, scrolled: { x: seen.pageX, y: seen.pageY },
  };
}

/** Security invariant: the page has not been scrolled since the hit test that `scrolled` came from. A point of the
 * document stays what it was while the page moves under the mouse, so the test alone would not notice. */
async function stillThere(cdp: TabCdp, scrolled: Point): Promise<void> {
  const { cssVisualViewport: now } = await cdp.send<{ cssVisualViewport: { pageX: number; pageY: number } }>("Page.getLayoutMetrics");
  if (now.pageX !== scrolled.x || now.pageY !== scrolled.y) throw failure("page_moved");
}

/** What a click at the point would reach is the target or inside it: not an overlay, a neighbour that moved under it,
 * another frame, or an element that holds another document. Elements a click passes through are passed through here too. */
async function confirmHit(cdp: TabCdp, record: RefRecord, point: Point): Promise<{ point: Point; backendNodeId: number; scrolled: Point }> {
  try {
    const hit = await hitAt(cdp, point);
    if (hit.frameId !== record.frameId) throw new Stopped("obscured");
    if (holdsAnotherDocument(hit.node)) throw new Stopped("obscured");
    if (hit.backendNodeId !== record.backendNodeId) {
      const { executionContextId } = await cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: record.frameId, worldName: ISOLATED_WORLD });
      const resolve = async (backendNodeId: number) => (await cdp.send<{ object: { objectId?: string } }>("DOM.resolveNode", { backendNodeId, executionContextId, objectGroup: OBJECT_GROUP })).object.objectId;
      const [target, other] = [await resolve(record.backendNodeId), await resolve(hit.backendNodeId)];
      if (!target || !other) throw new Stopped("obscured");
      const { result } = await cdp.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", { objectId: target, functionDeclaration: CONTAINS, arguments: [{ objectId: other }], returnByValue: true });
      if (result.value !== true) throw new Stopped("obscured");
    }
    await stillThere(cdp, hit.scrolled);
    return { point: hit.point, backendNodeId: hit.backendNodeId, scrolled: hit.scrolled };
  } catch (error) {
    throw error instanceof Stopped || (error as { failure?: string }).failure ? error : new Stopped("obscured");
  } finally {
    void cdp.send("Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => undefined);
  }
}

/** Follows the page's focus from the main document down, through shadow trees (open or closed) and frames, and gives the
 * isolated world of the frame it ends in. It must end in a frame of a site the grant names. A frame is entered only
 * when its parent's focused element is that frame. Nothing is asked of any other frame. */
async function confirmFocus(run: Run, page: PageState): Promise<number> {
  const { cdp, grants } = run.host;
  const origins = grants.get(run.act.grantId)?.scopeOrigins ?? [];
  try {
    let frameId = page.mainFrameId;
    for (let frames = 0; frames < MAX_FOCUS_FRAMES; frames++) {
      const frame = page.frames.get(frameId);
      if (!frame || !origins.includes(frame.origin)) throw new Stopped("focus_elsewhere");
      const { executionContextId } = await cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId, worldName: ISOLATED_WORLD });
      // In a window that has the focus, every document on the way must also say it has it: what a document calls its
      // focused element can be an element of a frame the focus has since left for another. In a window without the
      // focus no document has it, and none of the bot's input can leave the allowed frames anyway.
      if (page.windowFocused) {
        const focused = await cdp.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: HAS_FOCUS, contextId: executionContextId, returnByValue: true });
        if (focused.result.value !== true) throw new Stopped("focus_elsewhere");
      }
      let active = (await cdp.send<{ result: Remote }>("Runtime.evaluate", { expression: ACTIVE_ELEMENT, contextId: executionContextId, objectGroup: OBJECT_GROUP })).result.objectId;
      let node: Described["node"] | null = null;
      for (let shadows = 0; active !== undefined; shadows++) {
        if (shadows >= MAX_FOCUS_SHADOWS) throw new Stopped("focus_elsewhere");
        node = (await cdp.send<Described>("DOM.describeNode", { objectId: active })).node;
        let inner: string | undefined;
        for (const root of node.shadowRoots ?? []) {
          if (root.shadowRootType === "user-agent") continue;
          const { object } = await cdp.send<{ object: Remote }>("DOM.resolveNode", { backendNodeId: root.backendNodeId, executionContextId, objectGroup: OBJECT_GROUP });
          if (!object.objectId) continue;
          inner = (await cdp.send<{ result: Remote }>("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: SHADOW_ACTIVE_ELEMENT, objectGroup: OBJECT_GROUP })).result.objectId;
          if (inner !== undefined) break;
        }
        if (inner === undefined) break;
        active = inner;
      }
      if (node && holdsAnotherDocument(node)) {
        // The focus is inside what this element holds. A plugin or a frame Chrome does not list is nobody's to type into.
        if (node.frameId === undefined) throw new Stopped("focus_elsewhere");
        frameId = node.frameId;
        continue;
      }
      // What the document names as focused must really hold the focus now, not have held it before a frame took it.
      // Chrome matches :focus only in a window that has the focus (Chrome 158).
      if (active !== undefined && page.windowFocused) {
        const held = await cdp.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", { objectId: active, functionDeclaration: IS_FOCUSED, returnByValue: true });
        if (held.result.value !== true) throw new Stopped("focus_elsewhere");
      }
      return executionContextId;
    }
    throw new Stopped("focus_elsewhere");
  } catch (error) {
    if (error instanceof Stopped || (error as { failure?: string }).failure) throw error;
    // Where the focus is could not be learned, so nothing is typed.
    throw new Stopped("focus_elsewhere");
  } finally {
    // Not waited for: nothing stands between this check and the input that follows it.
    void cdp.send("Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => undefined);
  }
}

/** Throws unless the page holds no transient activation from the person's own input; with `wait`, first waits for it to
 * lapse (about 5 s after their last click or key there, Chrome 158). Every frame's activation also activates the main
 * frame, so the main frame answers for all. */
async function noActivation(run: Run, page: PageState, wait: boolean): Promise<void> {
  const { host } = run;
  const { cdp } = host;
  const until = host.now() + (wait ? ACTIVATION_WAIT_MS : 0);
  for (;;) {
    const { executionContextId } = await cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: page.mainFrameId, worldName: ISOLATED_WORLD });
    const { result } = await cdp.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: IS_ACTIVE, contextId: executionContextId, returnByValue: true });
    if (result.value === false) return;
    if (result.value !== true || host.now() >= until) throw new Stopped("user_active");
    if (host.cancelled(run.act.id)) throw new Stopped("cancelled");
    await host.sleep(200);
  }
}

/** The ref's element in an isolated world of its own frame. */
async function resolveIn(cdp: TabCdp, frameId: string, backendNodeId: number): Promise<string> {
  const { executionContextId } = await cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId, worldName: ISOLATED_WORLD });
  const { object } = await cdp.send<{ object: Remote }>("DOM.resolveNode", { backendNodeId, executionContextId, objectGroup: OBJECT_GROUP });
  if (!object.objectId) throw new Stopped("stale_ref");
  return object.objectId;
}

/** Runs one of the fixed scripts on the page as the act's input. A script that found the person's activation did
 * nothing, so the act is refused as though it had not been sent. */
async function script(run: Run, target: { objectId: string } | { executionContextId: number }, functionDeclaration: string, args: unknown[]): Promise<unknown> {
  const touched = run.touched;
  const answer = await input<{ result: { value?: unknown }; exceptionDetails?: unknown }>(run, "Runtime.callFunctionOn", { ...target, functionDeclaration, arguments: args.map((value) => ({ value })), returnByValue: true, userGesture: false });
  if (answer.exceptionDetails) throw failure("page_script_error");
  if (answer.result.value === "user_active") { run.touched = touched; throw new Stopped("user_active"); }
  return answer.result.value;
}

/** Reads the frames the grant names and keeps only those that still hold the document they held when asked. A frame
 * that went elsewhere meanwhile may have answered for its new document. */
async function readFrames(run: Run): Promise<{ frames: FrameInput[]; page: PageState }> {
  const { cdp, grants } = run.host;
  const grant = grants.get(run.act.grantId);
  if (!grant) throw new Stopped("no_grant");
  const navGen = grant.navGen;
  const read = await collectFrames(cdp, { origins: grant.scopeOrigins });
  const page = await recheck(run);
  const unchanged = (frame: FrameInput) => { const now = page.frames.get(frame.frameId); return now !== undefined && now.loaderId === frame.loaderId && now.origin === frame.origin; };
  const main = read[0];
  if (!main || main.frameId !== page.mainFrameId || !unchanged(main) || grants.get(run.act.grantId)?.navGen !== navGen) throw failure(PAGE_CHANGED);
  return { frames: read.map((frame) => (unchanged(frame) ? frame : { frameId: frame.frameId, loaderId: frame.loaderId, origin: frame.origin, nodes: "excluded" as const })), page };
}

function refOf(run: Run): RefRecord {
  const record = run.host.grants.ref(run.act.grantId, String((run.act.params as { ref?: unknown }).ref ?? ""));
  if (!record) throw new Stopped("stale_ref");
  return record;
}

/** Brings the ref into view and checks that what a click at its middle would reach is the ref itself, as the person sees it. */
async function reach(run: Run, record: RefRecord): Promise<{ page: PageState; point: Point; backendNodeId: number; scrolled: Point }> {
  const { cdp } = run.host;
  await confirmRef(cdp, record);
  await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: record.backendNodeId });
  const page = await recheck(run, record);
  await noActivation(run, page, true);
  const hit = await confirmHit(cdp, record, await centre(cdp, record));
  return { page, ...hit };
}

async function click(run: Run): Promise<RefRecord> {
  const { cdp } = run.host;
  const record = refOf(run);
  const { page, point, backendNodeId, scrolled } = await reach(run, record);
  const hitObject = await resolveIn(cdp, record.frameId, backendNodeId);
  try {
    const away = await cdp.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", { objectId: hitObject, functionDeclaration: CLICK_OPENS_NEW_TAB, returnByValue: true });
    if (away.result.value !== false) throw new Stopped("opens_new_tab");
    await recheck(run, record);
    await noActivation(run, page, false);
    await stillThere(cdp, scrolled);
    await script(run, { objectId: hitObject }, POINTER_CLICK, [point.x, point.y]);
  } finally {
    void cdp.send("Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => undefined);
  }
  return record;
}

function keyOf(name: string, modifiers: readonly string[]): { name: string; key: string; keyCode: number } {
  // Shift only shapes a character, which arrives already shaped.
  const char = [...name].length === 1 && name !== "\t";
  if (modifiers.some((modifier) => modifier !== "Shift" || !char)) throw failure("unsupported_key");
  if (Object.hasOwn(KEY_CODES, name)) return { name, key: name === "Space" ? " " : name, keyCode: KEY_CODES[name as PressKey] };
  if (char) return { name: "char", key: name, keyCode: /^[a-z0-9]$/iu.test(name) ? name.toUpperCase().charCodeAt(0) : 0 };
  throw failure("unsupported_key");
}

async function fieldValue(cdp: TabCdp, record: RefRecord): Promise<string | null> {
  try {
    const { nodes } = await cdp.send<{ nodes: AXNode[] }>("Accessibility.getPartialAXTree", { backendNodeId: record.backendNodeId, fetchRelatives: false });
    const node = nodes.find((candidate) => candidate.backendDOMNodeId === record.backendNodeId) ?? nodes[0];
    return node ? String(node.value?.value ?? "") : null;
  } catch {
    return null;
  }
}

async function perform(run: Run): Promise<Done> {
  const { act, host } = run;
  const { cdp, grants } = host;
  const grant = grants.get(act.grantId);
  // The grant ended while the record that the act began was being kept.
  if (!grant) throw new Stopped(grants.precheck(act, host.now(), true) ?? "no_grant");
  const scope = { origins: grant.scopeOrigins };
  const params = act.params as Record<string, unknown>;
  switch (act.action) {
    case "status": {
      const history = await cdp.send<{ currentIndex: number; entries: Array<{ url: string; title: string }> }>("Page.getNavigationHistory");
      const entry = history.entries[history.currentIndex];
      // The address is the one that passes the check now, and the title only that page's own.
      const page = await recheck(run);
      return { outcome: "done", data: { url: page.url.slice(0, 2_048), ...(entry?.url === page.url ? { title: entry.title.slice(0, 200) } : {}), paused: grant.paused } };
    }
    case "snapshot": {
      const { frames, page } = await readFrames(run);
      const snapGen = grant.snapGen + 1;
      const snapshot = formatSnapshot(frames, { snapGen, navGen: grant.navGen, scope });
      grants.onSnapshot(act.grantId, snapGen, snapshot.refs);
      return { outcome: "done", data: { text: snapshot.text, truncated: snapshot.truncated, refs: snapshot.refs.length, url: page.url.slice(0, 2_048) } };
    }
    case "read": {
      const read = formatRead((await readFrames(run)).frames, scope);
      return { outcome: "done", data: { text: read.text, truncated: read.truncated } };
    }
    case "wait": {
      const until = host.now() + (typeof params.ms === "number" ? params.ms : typeof params.timeoutMs === "number" ? params.timeoutMs : WAIT_TEXT_DEFAULT_MS);
      const text = typeof params.text === "string" ? params.text : null;
      for (;;) {
        await recheck(run);
        if (text !== null) {
          // A page that changes while it is read is simply read again on the next round.
          const read = await readFrames(run).catch((error: unknown) => { if ((error as { failure?: string }).failure === PAGE_CHANGED) return null; throw error; });
          if (read && formatRead(read.frames, scope).text.includes(text)) return { outcome: "done" };
        }
        const left = Math.min(until, act.deadline) - host.now();
        if (left <= 0) {
          if (text === null) return { outcome: "done" };
          throw Object.assign(new Error("timeout"), { failure: "timeout" });
        }
        await host.sleep(Math.min(WAIT_STEP_MS, left));
      }
    }
    case "click": {
      const navBefore = grant.navGen;
      await click(run);
      await host.sleep(OBSERVE_MS);
      return { outcome: "dispatched", verified: grants.get(act.grantId)?.navGen !== navBefore ? true : null };
    }
    case "fill": {
      const text = String(params.text ?? "");
      const record = refOf(run);
      await reach(run, record);
      const field = await resolveIn(cdp, record.frameId, record.backendNodeId);
      try {
        const fillable = await cdp.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", { objectId: field, functionDeclaration: FILLABLE, returnByValue: true });
        if (fillable.result.value !== true) throw failure("not_editable");
        await noActivation(run, await recheck(run, record), false);
        const done = await script(run, { objectId: field }, FILL_FIELD, [text]);
        if (done !== "done") throw failure(String(done));
      } finally {
        void cdp.send("Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => undefined);
      }
      await host.sleep(OBSERVE_MS);
      const value = await fieldValue(cdp, record);
      if (value === null) return { outcome: "dispatched", verified: null };
      // A masked field shows bullets: only its length can be compared.
      const masked = value !== "" && /^[•●*]+$/u.test(value);
      return { outcome: "dispatched", verified: masked ? [...value].length === [...text].length : value === text };
    }
    case "type": {
      await noActivation(run, await recheck(run), true);
      const page = await recheck(run);
      const world = await confirmFocus(run, page);
      const target = await cdp.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", { executionContextId: world, functionDeclaration: FOCUS_EDITABLE, returnByValue: true });
      if (target.result.value !== true) throw failure("focus_not_editable");
      await noActivation(run, page, false);
      const done = await script(run, { executionContextId: world }, INSERT_AT_FOCUS, [String(params.text ?? "")]);
      if (done !== "done") throw failure(String(done));
      return { outcome: "dispatched", verified: null };
    }
    case "press": {
      const { name, key, keyCode } = keyOf(String(params.key ?? ""), Array.isArray(params.modifiers) ? params.modifiers.map(String) : []);
      await noActivation(run, await recheck(run), true);
      const page = await recheck(run);
      const world = await confirmFocus(run, page);
      const away = await cdp.send<{ result: { value?: unknown } }>("Runtime.callFunctionOn", { executionContextId: world, functionDeclaration: KEY_OPENS_NEW_TAB, arguments: [{ value: name }], returnByValue: true });
      if (away.result.value !== false) throw new Stopped("opens_new_tab");
      await noActivation(run, page, false);
      await script(run, { executionContextId: world }, PRESS_KEY, [name, key, keyCode]);
      return { outcome: "dispatched", verified: null };
    }
    case "scroll": {
      const { cssVisualViewport } = await cdp.send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics");
      const middle = { x: Math.round(cssVisualViewport.clientWidth / 2), y: Math.round(cssVisualViewport.clientHeight / 2) };
      // The wheel turns whatever is under the pointer: never a frame of another site, which would see it and scroll.
      await noActivation(run, await recheck(run), true);
      const page = await recheck(run);
      const under = await hitAt(cdp, middle).catch((error: unknown) => { if ((error as { failure?: string }).failure) throw error; return null; });
      const frame = under?.frameId === undefined ? undefined : page.frames.get(under.frameId);
      if (!under || !frame || !scope.origins.includes(frame.origin) || holdsAnotherDocument(under.node)) throw failure("frame_in_the_way");
      await noActivation(run, page, false);
      await stillThere(cdp, under.scrolled);
      await input(run, "Input.dispatchMouseEvent", { type: "mouseWheel", ...under.point, deltaX: Number(params.dx ?? 0), deltaY: Number(params.dy ?? 0) });
      return { outcome: "dispatched", verified: null };
    }
    case "navigate": {
      if (params.reload === true) {
        await input(run, "Page.reload");
        return { outcome: "dispatched", verified: null };
      }
      const url = String(params.url ?? "");
      const off = navigationRefusal(url, scope);
      if (off) throw new Stopped(off);
      const answer = await input<{ errorText?: string }>(run, "Page.navigate", { url });
      return { outcome: "dispatched", verified: !answer.errorText };
    }
  }
}

/** Checks, runs and answers one act. Never throws: every way out is a result frame. */
export async function runAct(act: ActFrame, host: ActionHost): Promise<ResultFrame> {
  const generations = () => { const grant = host.grants.get(act.grantId); return { navGen: grant?.navGen ?? act.navGen, snapGen: grant?.snapGen ?? act.snapGen }; };
  const base = () => ({ v: PROTOCOL_VERSION as typeof PROTOCOL_VERSION, type: "result" as const, id: act.id, ...generations() });
  const refused = async (code: ExtRefusal): Promise<ResultFrame> => { await host.journal(act.id, "refused"); return { ...base(), outcome: "refused", code }; };
  await host.journal(act.id, "received");
  if (host.cancelled(act.id)) return refused("cancelled");
  // Whose act this is and whether its grant still stands is settled before the page is looked at.
  const early = host.grants.precheck(act, host.now());
  if (early) return refused(early);
  let state: PageState;
  try { state = await host.page(); } catch { return refused(host.grants.precheck(act, host.now()) ?? "detached"); }
  const refusal = host.grants.check(act, host.now(), state);
  if (refusal) return refused(refusal);
  if (host.cancelled(act.id)) return refused("cancelled");
  const run: Run = { act, host, touched: false, navGen: host.grants.get(act.grantId)?.navGen ?? -1 };
  host.grants.begin(act);
  /** The act is over once nothing it sent can still reach the page. A command Chrome has not answered yet (the tab was
   * busy and this side gave up waiting) may still take effect, so until it is answered the record says the act is
   * under way, and the server keeps holding what it holds. */
  const over = async (phase: InflightPhase): Promise<void> => {
    const pending = host.quiet?.();
    if (pending) void pending.then(() => host.journal(act.id, phase), () => undefined);
    else await host.journal(act.id, phase);
  };
  try {
    // Kept before anything reaches the page: a worker that dies mid-act must still be able to say it had begun.
    await host.journal(act.id, "dispatching");
    const done = await perform(run);
    await over("dispatched");
    return done.outcome === "done" ? { ...base(), outcome: "done", ...(done.data ? { data: done.data } : {}) } : { ...base(), outcome: "dispatched", verified: done.verified };
  } catch (error) {
    if (error instanceof Stopped && !run.touched) return refused(error.code);
    await over(run.touched ? "dispatched" : "refused");
    const code = error instanceof Stopped ? error.code : (error as { failure?: string }).failure ?? "cdp_error";
    return { ...base(), outcome: "failed", code, partial: run.touched };
  } finally {
    host.grants.finish(act, host.now(), run.touched);
  }
}
