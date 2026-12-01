import { describe, expect, it } from "vitest";

import { PRESS_KEYS, type ActFrame, type InflightPhase, type ResultFrame } from "../../shared/browser-device/protocol.ts";
import { nameHash, type AXNode } from "../../shared/browser-device/observe.ts";
import { SCRIPTS, runAct, type ActionHost } from "../src/actions.ts";
import { GrantState, type PageState } from "../src/grants.ts";
import { collectFrames, originOf } from "../src/observe-cdp.ts";

const APP = "https://app.example.com";
const T0 = 1_700_000_000_000;

type Call = { method: string; params: Record<string, unknown> };
/** An element as DOM.describeNode shows it. */
type Element = { backendNodeId?: number; nodeName: string; frameId?: string; shadowRoots?: Array<{ backendNodeId: number; shadowRootType: string }>; attributes?: string[] };
const CONTEXTS: Record<string, number> = { main: 3, inner: 4 };
/** The scripts that reach the page as input, by the name a test sees them under. */
const DISPATCH = new Map<string, string>([[SCRIPTS.click, "script:click"], [SCRIPTS.fill, "script:fill"], [SCRIPTS.insert, "script:insert"], [SCRIPTS.press, "script:press"]]);

/** A tab as the debugger shows it: one page with a Send button and a Name field, and an advertisement frame from another site. */
function tab() {
  const state = {
    page: { url: `${APP}/inbox`, tabActive: true, windowMinimized: false, windowFocused: false, coverIsSeen: true, visible: true } as Omit<PageState, "frames">,
    loaderId: "L1",
    buttonName: "Send",
    buttonRole: "button",
    fieldValue: "",
    fieldAccepts: true,
    /** What a hit test finds at the point: the element whose box was last asked for, unless something covers it. */
    hit: "target" as number | "target",
    hitFrame: "main",
    /** How far the page is scrolled, and the document point each hit test asked about. */
    scroll: { x: 0, y: 0 },
    /** What is seen of the laid-out view: pinched in, a part of it. */
    pinch: { scale: 1, x: 0, y: 0 },
    /** Whether the element a document names as focused really holds the focus. */
    reallyFocused: true,
    hitPoints: [] as Array<{ x: number; y: number }>,
    /** Whether each frame's document says it has the focus. */
    hasFocus: { main: true, inner: true } as Record<string, boolean>,
    lastBox: 0,
    contains: false,
    gone: new Set<number>(),
    /** A second frame of the allowed site, when the page has one. */
    inner: null as { loaderId: string; origin: string } | null,
    /** The focused element of each frame's document; "clicked" is whatever was last clicked. Null: none. */
    focus: { main: "clicked", inner: null } as Record<string, Element | "clicked" | null>,
    /** What each shadow root says its focused element is. */
    shadowFocus: {} as Record<number, Element | null>,
    /** Elements that are not plain fields. */
    elements: { 9: { nodeName: "IFRAME", frameId: "ad" }, 10: { nodeName: "IFRAME", frameId: "inner" } } as Record<number, Element>,
    clicked: 0,
    /** What navigator.userActivation.isActive answers, in turn; false once these run out, unless `alwaysActive`. */
    active: [] as boolean[],
    alwaysActive: false,
    /** What the new-tab checks answer. */
    newTab: false,
    /** What the fill script finds and answers. */
    fillable: true,
    fillAnswer: "done",
    /** What every acting script answers instead, when set: as a script that found the person's activation does. */
    scriptAnswer: null as string | null,
    focusEditable: true,
    typed: [] as string[],
    pressed: [] as unknown[][],
    onCall: null as ((call: Call) => void) | null,
  };
  const calls: Call[] = [];
  const objects = new Map<string, Element | { shadowRoot: number } | { backend: number }>();
  let objectCount = 0;
  const remote = (value: Element | { shadowRoot: number } | { backend: number } | null) => {
    if (!value) return { type: "object", subtype: "null", value: null };
    const objectId = `o${++objectCount}`;
    objects.set(objectId, value);
    return { type: "object", objectId };
  };
  const element = (backendNodeId: number): Element => ({ backendNodeId, ...(state.elements[backendNodeId] ?? { nodeName: "INPUT", attributes: ["type", "text", "name", "name"] }) });
  const focused = (frameId: string): Element | null => { const at = state.focus[frameId]; return at === "clicked" ? (state.clicked ? element(state.clicked) : { nodeName: "BODY" }) : at ?? null; };
  const ax = (): AXNode[] => [
    { nodeId: "root", role: { value: "RootWebArea" }, name: { value: "Inbox" }, childIds: ["b", "f", ...(state.inner ? ["in"] : []), "ad"] },
    { nodeId: "b", parentId: "root", role: { value: state.buttonRole }, name: { value: state.buttonName }, backendDOMNodeId: 7 },
    { nodeId: "f", parentId: "root", role: { value: "textbox" }, name: { value: "Name" }, value: { value: state.fieldValue }, backendDOMNodeId: 8 },
    ...(state.inner ? [{ nodeId: "in", parentId: "root", role: { value: "Iframe" }, name: { value: "inner" }, backendDOMNodeId: 10 }] : []),
    { nodeId: "ad", parentId: "root", role: { value: "Iframe" }, name: { value: "ad" }, backendDOMNodeId: 9 },
  ];
  const cdp = {
    async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      const call = { method, params };
      calls.push(call);
      state.onCall?.(call);
      const node = ax().find((candidate) => candidate.backendDOMNodeId === params.backendNodeId);
      switch (method) {
        case "Page.getFrameTree": return { frameTree: { frame: { id: "main", loaderId: state.loaderId, url: state.page.url, securityOrigin: new URL(state.page.url).origin }, childFrames: [...(state.inner ? [{ frame: { id: "inner", loaderId: state.inner.loaderId, url: `${state.inner.origin}/inner`, securityOrigin: state.inner.origin } }] : []), { frame: { id: "ad", loaderId: "LA", url: "https://ads.example.net/x", securityOrigin: "https://ads.example.net" } }] } } as T;
        case "Accessibility.getFullAXTree":
          if (params.frameId === "inner" && state.inner) return { nodes: [{ nodeId: "ir", role: { value: "RootWebArea" }, name: { value: "Inner" }, childIds: ["ib"] }, { nodeId: "ib", parentId: "ir", role: { value: "button" }, name: { value: "Inner button" }, backendDOMNodeId: 30 }] } as T;
          if (params.frameId !== "main") throw new Error("the ad frame must never be read");
          return { nodes: ax() } as T;
        case "Accessibility.getPartialAXTree":
          if (state.gone.has(Number(params.backendNodeId)) || !node) throw new Error("No node with given id");
          return { nodes: [node] } as T;
        case "DOM.describeNode": {
          if (typeof params.objectId === "string") {
            const known = objects.get(params.objectId);
            if (!known || !("nodeName" in known)) throw new Error("Could not find node with given id");
            return { node: known } as T;
          }
          if (state.gone.has(Number(params.backendNodeId))) throw new Error("No node with given id");
          return { node: element(Number(params.backendNodeId)) } as T;
        }
        case "DOM.getContentQuads": state.lastBox = Number(params.backendNodeId); return { quads: [[10, 10, 110, 10, 110, 50, 10, 50]] } as T;
        case "DOM.getNodeForLocation":
          state.hitPoints.push({ x: Number(params.x), y: Number(params.y) });
          return { backendNodeId: state.hit === "target" ? state.lastBox : state.hit, frameId: state.hitFrame } as T;
        case "Page.createIsolatedWorld": {
          const context = CONTEXTS[String(params.frameId)];
          if (context === undefined) throw new Error(`nothing may be run in the ${String(params.frameId)} frame`);
          return { executionContextId: context } as T;
        }
        case "Runtime.evaluate": {
          const frameId = Object.keys(CONTEXTS).find((id) => CONTEXTS[id] === params.contextId);
          if (frameId === "main" && params.expression === "navigator.userActivation.isActive") return { result: { type: "boolean", value: state.alwaysActive || (state.active.shift() ?? false) } } as T;
          if (frameId && params.expression === "document.hasFocus()") return { result: { type: "boolean", value: state.hasFocus[frameId] } } as T;
          if (!frameId || params.expression !== "document.activeElement") throw new Error("only the focus is ever asked for, in the extension's own world");
          return { result: remote(focused(frameId)) } as T;
        }
        case "DOM.resolveNode": {
          const id = Number(params.backendNodeId);
          return { object: remote(id in state.shadowFocus ? { shadowRoot: id } : { backend: id }) } as T;
        }
        case "Runtime.callFunctionOn": {
          const self = objects.get(String(params.objectId));
          const args = ((params.arguments ?? []) as Array<{ value?: unknown }>).map((arg) => arg.value);
          if (state.scriptAnswer !== null && DISPATCH.has(String(params.functionDeclaration))) return { result: { value: state.scriptAnswer } } as T;
          switch (params.functionDeclaration) {
            case SCRIPTS.click: if (self && "backend" in self) state.clicked = self.backend; return { result: { value: true } } as T;
            case SCRIPTS.clickOpensNewTab: case SCRIPTS.keyOpensNewTab: return { result: { value: state.newTab } } as T;
            case SCRIPTS.fillable: return { result: { value: state.fillable } } as T;
            case SCRIPTS.fill: if (state.fillAnswer === "done" && state.fieldAccepts) state.fieldValue = String(args[0]); return { result: { value: state.fillAnswer } } as T;
            case SCRIPTS.focusEditable: return { result: { value: state.focusEditable } } as T;
            case SCRIPTS.insert: state.typed.push(String(args[0])); return { result: { value: "done" } } as T;
            case SCRIPTS.press: state.pressed.push(args); return { result: { value: "none" } } as T;
          }
          if (self && "shadowRoot" in self) return { result: remote(state.shadowFocus[self.shadowRoot] ?? null) } as T;
          if (String(params.functionDeclaration).includes(":focus")) return { result: { value: self && "nodeName" in self && (self.nodeName === "BODY" || state.reallyFocused) } } as T;
          const [other] = (params.arguments ?? []) as Array<{ objectId: string }>;
          const arg = other ? objects.get(other.objectId) : undefined;
          // "Is the argument this element or inside it": true for the element itself, else what the test says.
          const same = self && "backend" in self && arg && (("backend" in arg && arg.backend === self.backend) || ("nodeName" in arg && arg.backendNodeId === self.backend));
          return { result: { value: same || state.contains } } as T;
        }
        case "Page.getNavigationHistory": return { currentIndex: 0, entries: [{ url: state.page.url, title: "Inbox" }] } as T;
        case "Page.getLayoutMetrics": return {
          cssVisualViewport: { clientWidth: 800, clientHeight: 600, scale: state.pinch.scale, offsetX: state.pinch.x, offsetY: state.pinch.y, pageX: state.scroll.x === null ? null : state.scroll.x + state.pinch.x, pageY: state.scroll.y === null ? null : state.scroll.y + state.pinch.y },
          // Chrome reports the laid-out view in whole pixels and what is seen in fractions.
          cssLayoutViewport: { pageX: Math.floor(state.scroll.x), pageY: Math.floor(state.scroll.y) },
        } as T;
        case "Page.navigate": return {} as T;
        default: return {} as T;
      }
    },
  };
  const grants = new GrantState();
  grants.onLink("l_1");
  let n = 0;
  const made = grants.grant({ tabId: 5, botId: "bot-a", url: state.page.url, approved: [APP], now: T0, newId: () => "g_1" });
  if ("refused" in made) throw new Error("grant refused");
  grants.setLease("g_1", { leaseId: "le_1", threadId: "t1", generation: "gen1" });
  const journal: Array<[string, InflightPhase]> = [];
  const cancelled = new Set<string>();
  let clock = T0;
  const host: ActionHost = {
    cdp, grants,
    page: async () => ({ ...state.page, mainFrameId: "main", frames: new Map([["main", { loaderId: state.loaderId, origin: new URL(state.page.url).origin }], ...(state.inner ? [["inner", state.inner] as const] : []), ["ad", { loaderId: "LA", origin: "https://ads.example.net" }]]) }),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    journal: (id, phase) => { journal.push([id, phase]); grants.journal(id, phase); },
    cancelled: (id) => cancelled.has(id),
  };
  const act = (action: ActFrame["action"], params: Record<string, unknown> = {}, over: Partial<ActFrame> = {}): ActFrame => ({
    v: 1, type: "act", linkId: "l_1", seq: ++n, id: `a_${n}`, leaseId: "le_1", grantId: "g_1", botId: "bot-a", turn: { threadId: "t1", generation: "gen1" },
    navGen: 0, snapGen: 0, deadline: clock + 30_000, action, params, ...over,
  });
  const run = (action: ActFrame["action"], params: Record<string, unknown> = {}, over: Partial<ActFrame> = {}) => runAct(act(action, params, over), host);
  const sent = (method: string) => calls.filter((call) => call.method === method);
  /** What reached the page as input: the wheel, and the scripts that act. */
  const inputs = () => calls.flatMap((call) => call.method.startsWith("Input.") ? [`${call.method}:${String(call.params.type ?? "")}`]
    : call.method === "Runtime.callFunctionOn" && DISPATCH.has(String(call.params.functionDeclaration)) ? [DISPATCH.get(String(call.params.functionDeclaration))!] : []);
  const script = (name: keyof typeof SCRIPTS) => calls.filter((call) => call.method === "Runtime.callFunctionOn" && call.params.functionDeclaration === SCRIPTS[name]);
  return { state, calls, cdp, grants, host, journal, cancelled, objects, run, sent, inputs, script, clear: () => { calls.length = 0; } };
}

const refusedWith = (result: ResultFrame) => (result.outcome === "refused" ? result.code : `not refused: ${result.outcome}`);

describe("reading a granted tab", () => {
  it("never asks Chrome for the content of a frame from another site", async () => {
    const t = tab();
    const frames = await collectFrames(t.cdp, { origins: [APP] });
    expect(frames.map((frame) => [frame.frameId, frame.nodes === "excluded"])).toEqual([["main", false], ["ad", true]]);
    expect(t.sent("Accessibility.getFullAXTree").map((call) => call.params.frameId)).toEqual(["main"]);
    expect(frames[0]!.childFrames).toEqual({ 9: "ad" });
  });

  it("gives a snapshot whose refs name this snapshot, and a read without refs", async () => {
    const t = tab();
    const first = await t.run("snapshot");
    expect(first).toMatchObject({ outcome: "done", snapGen: 1, data: { refs: 2, url: `${APP}/inbox` } });
    const text = first.outcome === "done" ? first.data?.text ?? "" : "";
    expect(text).toContain('- button "Send" [ref=s1e1]');
    expect(text).toContain('- textbox "Name" [ref=s1e2]');
    expect(text).toContain("[not readable: other site]");
    const second = await t.run("snapshot");
    expect(second.outcome === "done" && second.data?.text).toContain("[ref=s2e1]");
    const read = await t.run("read");
    expect(read.outcome === "done" && read.data?.text).not.toContain("[ref=");
    expect(t.inputs()).toEqual([]);
  });
});

describe("which site a frame's document belongs to", () => {
  it("is the origin Chrome holds it to, and no site at all for a document Chrome gives an origin of its own", () => {
    expect(originOf({ url: `${APP}/inbox`, securityOrigin: APP })).toBe(APP);
    // A sandboxed frame or a data: page loaded from the allowed site's address is not the allowed site.
    for (const securityOrigin of ["null", "://", "data:text/html,x", "about:blank"]) expect(originOf({ url: `${APP}/sandboxed`, securityOrigin }), securityOrigin).toBe("null");
    // A blank or srcdoc frame is its parent's, as Chrome reports it.
    expect(originOf({ url: "about:blank", securityOrigin: APP })).toBe(APP);
    expect(originOf({ url: `${APP}/x` })).toBe(APP);
    expect(originOf({ url: "about:srcdoc" })).toBe("null");
    expect(originOf({ url: "not a url", securityOrigin: "" })).toBe("null");
  });
});

describe("clicking an element", () => {
  it("checks the ref with Chrome, hit-tests its middle, and only then clicks it with the page's own events", async () => {
    const t = tab();
    await t.run("snapshot");
    t.clear();
    const result = await t.run("click", { ref: "s1e1" });
    expect(result).toMatchObject({ outcome: "dispatched", verified: null });
    expect(t.inputs()).toEqual(["script:click"]);
    const order = t.calls.map((call) => call.method === "Runtime.callFunctionOn" && call.params.functionDeclaration === SCRIPTS.click ? "click" : call.method);
    expect(order.indexOf("DOM.describeNode")).toBeLessThan(order.indexOf("DOM.getNodeForLocation"));
    expect(order.lastIndexOf("DOM.getNodeForLocation")).toBeLessThan(order.indexOf("click"));
    const [click] = t.script("click");
    expect(click!.params).toMatchObject({ arguments: [{ value: 60 }, { value: 30 }], userGesture: false, returnByValue: true });
    expect(t.objects.get(String(click!.params.objectId))).toEqual({ backend: 7 });
    expect(t.journal.map(([, phase]) => phase).slice(-3)).toEqual(["received", "dispatching", "dispatched"]);
    for (const banned of ["Input.", "Target.", "Network.", "Fetch.", "Storage.", "Emulation.", "Browser."]) expect(t.calls.some((call) => call.method.startsWith(banned)), banned).toBe(false);
    // Every script runs in the extension's own world, and only the fixed ones are run.
    const scripts = new Set<string>(Object.values(SCRIPTS));
    for (const call of t.sent("Runtime.callFunctionOn")) expect(scripts.has(String(call.params.functionDeclaration))).toBe(true);
    for (const call of t.sent("Runtime.evaluate")) expect(call.params.contextId).toBe(3);
  });

  it("refuses a ref from an earlier snapshot without touching the page", async () => {
    const t = tab();
    await t.run("snapshot");
    await t.run("snapshot");
    t.clear();
    expect(refusedWith(await t.run("click", { ref: "s1e1" }))).toBe("stale_ref");
    expect(t.calls).toEqual([]);
  });

  it.each([
    ["the node is gone", (t: ReturnType<typeof tab>) => { t.state.gone.add(7); }],
    ["the same node now has another name", (t: ReturnType<typeof tab>) => { t.state.buttonName = "Delete account"; }],
    ["the same node now has another role", (t: ReturnType<typeof tab>) => { t.state.buttonRole = "link"; }],
    ["its document was replaced", (t: ReturnType<typeof tab>) => { t.state.loaderId = "L2"; }],
  ])("refuses stale_ref when %s, and sends no input", async (_name, change) => {
    const t = tab();
    await t.run("snapshot");
    expect(nameHash("Send")).not.toBe(nameHash("Delete account"));
    change(t);
    t.clear();
    expect(refusedWith(await t.run("click", { ref: "s1e1" }))).toBe("stale_ref");
    expect(t.inputs()).toEqual([]);
  });

  it("refuses obscured when something else is at the point, and clicks what was hit when it is inside the target", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.hit = 99;
    t.clear();
    expect(refusedWith(await t.run("click", { ref: "s1e1" }))).toBe("obscured");
    expect(t.inputs()).toEqual([]);
    expect(t.sent("Page.createIsolatedWorld")[0]!.params).toMatchObject({ frameId: "main", worldName: "omb-extension" });
    expect(t.sent("DOM.resolveNode").every((call) => call.params.executionContextId === 3)).toBe(true);
    t.state.contains = true;
    t.clear();
    expect((await t.run("click", { ref: "s1e1" })).outcome).toBe("dispatched");
    expect(t.objects.get(String(t.script("click")[0]!.params.objectId))).toEqual({ backend: 99 });
  });

  it("asks where a real click would land, and makes that test on the target with what was hit, not the other way round", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.hit = 99;
    t.state.contains = true;
    t.clear();
    expect((await t.run("click", { ref: "s1e1" })).outcome).toBe("dispatched");
    for (const test of t.sent("DOM.getNodeForLocation")) expect(test.params).toMatchObject({ ignorePointerEventsNone: false, includeUserAgentShadowDOM: false });
    expect(t.sent("DOM.getNodeForLocation")).toHaveLength(1);
    const asked = t.script("contains").map((call) => [t.objects.get(String(call.params.objectId)), t.objects.get((call.params.arguments as Array<{ objectId: string }>)[0]!.objectId)]);
    expect(asked).toEqual([[{ backend: 7 }, { backend: 99 }]]);
  });

  it.each([
    ["the point is in another frame", (t: ReturnType<typeof tab>) => { t.state.hitFrame = "ad"; }],
    ["the point is in another frame of the same site", (t: ReturnType<typeof tab>) => { t.state.hitFrame = "inner"; }],
    ["what is there holds another site's frame", (t: ReturnType<typeof tab>) => { t.state.hit = 9; }],
    ["what is there holds a plugin", (t: ReturnType<typeof tab>) => { t.state.hit = 40; t.state.elements[40] = { nodeName: "embed" }; }],
    ["the target itself holds a frame", (t: ReturnType<typeof tab>) => { t.state.elements[7] = { nodeName: "DIV", frameId: "inner" }; }],
  ])("refuses obscured when %s, even if the target is said to contain it", async (_name, change) => {
    const t = tab();
    await t.run("snapshot");
    t.state.contains = true;
    change(t);
    t.clear();
    expect(refusedWith(await t.run("click", { ref: "s1e1" }))).toBe("obscured");
    expect(t.inputs()).toEqual([]);
  });

  it("checks the element and the grant again after the hit test, and refuses before anything reaches the page", async () => {
    for (const [change, code] of [
      [(t: ReturnType<typeof tab>) => { t.state.buttonName = "Delete account"; }, "stale_ref"],
      [(t: ReturnType<typeof tab>) => { t.state.page.tabActive = false; }, "tab_not_visible"],
      [(t: ReturnType<typeof tab>) => { t.grants.stop("g_1"); }, "stopped"],
    ] as const) {
      const t = tab();
      await t.run("snapshot");
      t.state.onCall = (call) => { if (call.method === "DOM.getNodeForLocation") change(t); };
      t.clear();
      expect(refusedWith(await t.run("click", { ref: "s1e1" })), code).toBe(code);
      expect(t.inputs()).toEqual([]);
    }
  });

  it("refuses a link or a button that opens another tab or window, before anything reaches the page", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.newTab = true;
    t.clear();
    expect(refusedWith(await t.run("click", { ref: "s1e1" }))).toBe("opens_new_tab");
    expect(t.inputs()).toEqual([]);
    expect(t.objects.get(String(t.script("clickOpensNewTab")[0]!.params.objectId))).toEqual({ backend: 7 });
  });

  it("is failed and partial when Chrome fails the click itself", async () => {
    const t = tab();
    await t.run("snapshot");
    const send = t.cdp.send.bind(t.cdp);
    t.cdp.send = async (method: string, params?: Record<string, unknown>) => { if (params?.functionDeclaration === SCRIPTS.click) throw new Error("Detached while handling command"); return send(method, params); };
    t.clear();
    expect(await t.run("click", { ref: "s1e1" })).toMatchObject({ outcome: "failed", code: "cdp_error", partial: true });
  });

  it("refuses, not fails, when a check stops it before the click", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.onCall = (call) => { if (call.method === "DOM.scrollIntoViewIfNeeded") t.state.page.windowMinimized = true; };
    t.clear();
    expect(refusedWith(await t.run("click", { ref: "s1e1" }))).toBe("tab_not_visible");
    expect(t.inputs()).toEqual([]);
  });

  it("reports a navigation the click started", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.onCall = (call) => { if (call.params.functionDeclaration === SCRIPTS.click) t.grants.onNavigate(5, `${APP}/sent`); };
    expect(await t.run("click", { ref: "s1e1" })).toMatchObject({ outcome: "dispatched", verified: true, navGen: 1 });
  });
});

describe("the person's own activation", () => {
  it.each(["click", "fill", "type", "press", "scroll"] as const)("%s waits while the page holds it, then acts", async (action) => {
    const t = tab();
    await t.run("snapshot");
    t.state.active = [true, true, true];
    const before = t.host.now();
    t.clear();
    const params = { click: { ref: "s1e1" }, fill: { ref: "s1e2", text: "Ada" }, type: { text: "x" }, press: { key: "Enter" }, scroll: { dy: 100 } }[action];
    expect((await t.run(action, params)).outcome).toBe("dispatched");
    expect(t.host.now() - before).toBeGreaterThanOrEqual(600);
    expect(t.inputs()).toHaveLength(1);
  });

  it.each(["click", "fill", "type", "press", "scroll"] as const)("%s is refused, with nothing sent, when it has not lapsed in time", async (action) => {
    const t = tab();
    await t.run("snapshot");
    t.state.alwaysActive = true;
    t.clear();
    const params = { click: { ref: "s1e1" }, fill: { ref: "s1e2", text: "Ada" }, type: { text: "x" }, press: { key: "Enter" }, scroll: { dy: 100 } }[action];
    expect(refusedWith(await t.run(action, params))).toBe("user_active");
    expect(t.inputs()).toEqual([]);
  });

  it.each(["click", "fill", "type", "press"] as const)("%s is refused, not partial, when its own script finds the person's activation in its frame", async (action) => {
    const t = tab();
    await t.run("snapshot");
    t.state.scriptAnswer = "user_active";
    const params = { click: { ref: "s1e1" }, fill: { ref: "s1e2", text: "Ada" }, type: { text: "x" }, press: { key: "Enter" } }[action];
    expect(await t.run(action, params)).toMatchObject({ outcome: "refused", code: "user_active" });
  });

  it("is asked again at the last moment, and a click is refused when the person has just clicked the page", async () => {
    const t = tab();
    await t.run("snapshot");
    // Lapsed when the act began; back when the click is about to go.
    t.state.onCall = (call) => { if (call.params.functionDeclaration === SCRIPTS.clickOpensNewTab) t.state.alwaysActive = true; };
    t.clear();
    expect(refusedWith(await t.run("click", { ref: "s1e1" }))).toBe("user_active");
    expect(t.inputs()).toEqual([]);
  });
});

describe("filling a field", () => {
  it("replaces what the field holds with the page's own editing commands, and says whether it now holds the text", async () => {
    const t = tab();
    await t.run("snapshot");
    t.clear();
    expect(await t.run("fill", { ref: "s1e2", text: "Ada" })).toMatchObject({ outcome: "dispatched", verified: true });
    expect(t.inputs()).toEqual(["script:fill"]);
    const [fill] = t.script("fill");
    expect(fill!.params).toMatchObject({ arguments: [{ value: "Ada" }], userGesture: false });
    expect(t.objects.get(String(fill!.params.objectId))).toEqual({ backend: 8 });
    expect(t.sent("DOM.getNodeForLocation")).toHaveLength(1);
    await t.run("snapshot");
    t.state.fieldAccepts = false;
    expect(await t.run("fill", { ref: "s2e2", text: "Grace" })).toMatchObject({ outcome: "dispatched", verified: false });
  });

  it("compares only the length of a masked field", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.onCall = (call) => { if (call.params.functionDeclaration === SCRIPTS.fill) queueMicrotask(() => { t.state.fieldValue = "•••••••"; }); };
    expect(await t.run("fill", { ref: "s1e2", text: "hunter2" })).toMatchObject({ outcome: "dispatched", verified: true });
  });

  it("refuses an element that takes no text, and a covered one, before anything reaches the page", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.fillable = false;
    t.clear();
    expect(await t.run("fill", { ref: "s1e2", text: "Ada" })).toMatchObject({ outcome: "failed", code: "not_editable", partial: false });
    expect(t.inputs()).toEqual([]);
    const covered = tab();
    await covered.run("snapshot");
    covered.state.hit = 99;
    covered.clear();
    expect(refusedWith(await covered.run("fill", { ref: "s1e2", text: "Ada" }))).toBe("obscured");
    expect(covered.inputs()).toEqual([]);
  });

  it("is failed and partial when the page does not let the field keep the focus, or has no such option", async () => {
    for (const answer of ["target_not_focused", "no_such_option", "not_editable"]) {
      const t = tab();
      await t.run("snapshot");
      t.state.fillAnswer = answer;
      expect(await t.run("fill", { ref: "s1e2", text: "Ada" }), answer).toMatchObject({ outcome: "failed", code: answer, partial: true });
    }
  });

  it("is refused when a check stops it before the fill", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.onCall = (call) => { if (call.params.functionDeclaration === SCRIPTS.fillable) t.state.page.visible = false; };
    t.clear();
    expect(refusedWith(await t.run("fill", { ref: "s1e2", text: "Ada" }))).toBe("tab_not_visible");
    expect(t.script("fill")).toEqual([]);
  });
});

describe("the other actions", () => {
  it("presses a key as the page's own key events, with the legacy key code, and refuses Tab and shortcuts", async () => {
    const t = tab();
    for (const [press, args] of [
      [{ key: "Enter" }, ["Enter", "Enter", 13]], [{ key: "Space" }, ["Space", " ", 32]], [{ key: "PageDown" }, ["PageDown", "PageDown", 34]],
      [{ key: "a" }, ["char", "a", 65]], [{ key: "7" }, ["char", "7", 55]], [{ key: "-", modifiers: ["Shift"] }, ["char", "-", 0]], [{ key: "Q", modifiers: ["Shift"] }, ["char", "Q", 81]],
    ] as const) {
      t.clear();
      expect((await t.run("press", press)).outcome, press.key).toBe("dispatched");
      expect(t.script("press").map((call) => (call.params.arguments as Array<{ value: unknown }>).map((arg) => arg.value)), press.key).toEqual([args]);
    }
    for (const press of [{ key: "Tab" }, { key: "a", modifiers: ["Control"] }, { key: "a", modifiers: ["Meta"] }, { key: "Delete", modifiers: ["Shift"] }, { key: "Enter", modifiers: ["Shift"] }, { key: "ab" }]) {
      t.clear();
      expect(await t.run("press", press), JSON.stringify(press)).toMatchObject({ outcome: "failed", code: "unsupported_key", partial: false });
      expect(t.inputs()).toEqual([]);
    }
  });

  it("refuses Enter or Space on what would open another tab or window, before anything reaches the page", async () => {
    const t = tab();
    t.state.newTab = true;
    expect(refusedWith(await t.run("press", { key: "Enter" }))).toBe("opens_new_tab");
    expect(t.script("keyOpensNewTab")[0]!.params).toMatchObject({ executionContextId: 3, arguments: [{ value: "Enter" }] });
    expect(t.inputs()).toEqual([]);
  });

  it("types only into a field that has the focus, and refuses before anything reaches the page otherwise", async () => {
    const t = tab();
    t.state.focusEditable = false;
    expect(await t.run("type", { text: "x" })).toMatchObject({ outcome: "failed", code: "focus_not_editable", partial: false });
    expect(t.inputs()).toEqual([]);
  });

  it.each(["type", "press"] as const)("sends %s only when the keyboard focus is in a frame of the allowed site", async (action) => {
    const params = action === "type" ? { text: "hello" } : { key: "Enter" };
    const sentKeys = (t: ReturnType<typeof tab>) => t.inputs();
    const refused = async (t: ReturnType<typeof tab>, why: string) => {
      t.clear();
      expect(refusedWith(await t.run(action, params)), why).toBe("focus_elsewhere");
      expect(sentKeys(t), why).toEqual([]);
      expect(t.sent("Page.createIsolatedWorld").map((call) => call.params.frameId), why).not.toContain("ad");
    };
    const t = tab();
    // Nothing focused, the page's body, a field: all in the main document.
    for (const at of [null, { nodeName: "BODY" }, { backendNodeId: 8, nodeName: "INPUT" }]) {
      t.state.focus.main = at;
      t.clear();
      expect((await t.run(action, params)).outcome, JSON.stringify(at)).toBe("dispatched");
      expect(t.sent("Runtime.evaluate").map((call) => call.params).filter((asked) => asked.expression !== "navigator.userActivation.isActive")).toEqual([
        { expression: "document.activeElement", contextId: 3, objectGroup: "omb-extension" },
      ]);
    }
    // A field's own built-in shadow tree is not looked into.
    t.state.focus.main = { backendNodeId: 8, nodeName: "INPUT", shadowRoots: [{ backendNodeId: 80, shadowRootType: "user-agent" }] };
    t.state.shadowFocus[80] = { backendNodeId: 9, nodeName: "IFRAME", frameId: "ad" };
    t.clear();
    expect((await t.run(action, params)).outcome).toBe("dispatched");
    expect(t.sent("DOM.resolveNode")).toEqual([]);
    t.state.focus.main = { backendNodeId: 9, nodeName: "IFRAME", frameId: "ad" };
    await refused(t, "another site's frame");
    t.state.focus.main = { backendNodeId: 41, nodeName: "OBJECT" };
    await refused(t, "a plugin");
    t.state.focus.main = { backendNodeId: 42, nodeName: "IFRAME", frameId: "gone" };
    await refused(t, "a frame Chrome does not list");
    // Through a shadow tree the page cannot be asked about, open or closed.
    for (const shadowRootType of ["open", "closed"]) {
      t.state.focus.main = { backendNodeId: 60, nodeName: "X-WIDGET", shadowRoots: [{ backendNodeId: 61, shadowRootType }] };
      t.state.shadowFocus[61] = { backendNodeId: 9, nodeName: "IFRAME", frameId: "ad" };
      await refused(t, `inside a ${shadowRootType} shadow tree`);
      t.state.shadowFocus[61] = { backendNodeId: 62, nodeName: "INPUT" };
      t.clear();
      expect((await t.run(action, params)).outcome).toBe("dispatched");
    }
    // A frame of the allowed site is followed into, and what is focused there decides.
    t.state.inner = { loaderId: "LI", origin: APP };
    t.state.focus.main = { backendNodeId: 70, nodeName: "IFRAME", frameId: "inner" };
    t.state.focus.inner = { backendNodeId: 71, nodeName: "INPUT" };
    t.clear();
    expect((await t.run(action, params)).outcome).toBe("dispatched");
    expect(t.sent("Runtime.evaluate").filter((call) => call.params.expression === "document.activeElement").map((call) => call.params.contextId)).toEqual([3, 4]);
    // In a window without the focus no document has it and nothing matches :focus (Chrome 158): neither is asked.
    t.state.reallyFocused = false;
    t.state.hasFocus.inner = false;
    t.clear();
    expect((await t.run(action, params)).outcome).toBe("dispatched");
    expect(t.sent("Runtime.evaluate").some((call) => call.params.expression === "document.hasFocus()")).toBe(false);
    t.state.hasFocus.inner = true;
    // In a window that has the focus, both are asked.
    t.state.page.windowFocused = true;
    t.clear();
    expect((await t.run(action, params)).outcome).toBe("refused");
    t.state.reallyFocused = true;
    t.clear();
    expect((await t.run(action, params)).outcome).toBe("dispatched");
    expect(t.sent("Runtime.evaluate").filter((call) => call.params.expression === "document.hasFocus()").map((call) => call.params.contextId)).toEqual([3, 4]);
    // What a document names as focused no longer holds the focus: another frame's own window took it.
    t.state.reallyFocused = false;
    await refused(t, "an element that held the focus before a frame took it");
    t.state.reallyFocused = true;
    // What the page calls its focused element is a frame the focus has since left: that frame's document says so.
    t.state.hasFocus.inner = false;
    await refused(t, "a frame the focus has left for another");
    t.state.hasFocus.inner = true;
    t.state.hasFocus.main = false;
    await refused(t, "a page that does not have the focus itself");
    t.state.hasFocus.main = true;
    t.state.focus.inner = { backendNodeId: 9, nodeName: "IFRAME", frameId: "ad" };
    await refused(t, "another site's frame inside the allowed site's frame");
    t.state.inner = { loaderId: "LI", origin: "https://elsewhere.example.org" };
    await refused(t, "a frame that is no longer the allowed site's");
    t.state.page.windowFocused = false;
    // A page that nests without end, and a tab that will not answer, are refused too.
    t.state.inner = null;
    t.state.focus.main = { backendNodeId: 60, nodeName: "X-WIDGET", shadowRoots: [{ backendNodeId: 61, shadowRootType: "open" }] };
    t.state.shadowFocus[61] = { backendNodeId: 60, nodeName: "X-WIDGET", shadowRoots: [{ backendNodeId: 61, shadowRootType: "open" }] };
    await refused(t, "shadow trees without end");
    t.state.focus.main = { nodeName: "BODY" };
    const send = t.cdp.send.bind(t.cdp);
    t.cdp.send = async (method: string, params?: Record<string, unknown>) => { if (method === "Runtime.evaluate" && params?.expression === "document.activeElement") throw new Error("Cannot find context with specified id"); return send(method, params); };
    await refused(t, "the focus cannot be learned");
  });

  it("scrolls from the middle of the view and types at the focus", async () => {
    const t = tab();
    expect((await t.run("scroll", { dy: 600 })).outcome).toBe("dispatched");
    expect(t.sent("Input.dispatchMouseEvent")[0]!.params).toEqual({ type: "mouseWheel", x: 400, y: 300, deltaX: 0, deltaY: 600 });
    expect((await t.run("type", { text: "hello" })).outcome).toBe("dispatched");
    expect(t.script("insert")[0]!.params).toMatchObject({ executionContextId: 3, arguments: [{ value: "hello" }], userGesture: false });
    expect(t.sent("Input.insertText")).toEqual([]);
  });

  it("turns the wheel only over the allowed site: not over another site's frame or what holds one", async () => {
    for (const [why, change] of [
      ["another site's frame", (t: ReturnType<typeof tab>) => { t.state.hitFrame = "ad"; }],
      ["an element that holds a frame", (t: ReturnType<typeof tab>) => { t.state.hit = 9; }],
      ["a frame Chrome does not list", (t: ReturnType<typeof tab>) => { t.state.hitFrame = "gone"; }],
    ] as const) {
      const t = tab();
      t.state.hit = 7;
      change(t);
      expect(await t.run("scroll", { dy: 600 }), why).toMatchObject({ outcome: "failed", code: "frame_in_the_way", partial: false });
      expect(t.inputs(), why).toEqual([]);
    }
    const unknown = tab();
    const send = unknown.cdp.send.bind(unknown.cdp);
    unknown.cdp.send = async (method: string, params?: Record<string, unknown>) => { if (method === "DOM.getNodeForLocation") throw new Error("No node found at given location"); return send(method, params); };
    expect(await unknown.run("scroll", { dy: 600 })).toMatchObject({ outcome: "failed", code: "frame_in_the_way", partial: false });
    // Over a frame of the allowed site, and on a scrolled page, it turns: the test asks about the same point of the view.
    const inner = tab();
    inner.state.inner = { loaderId: "LI", origin: APP };
    inner.state.hit = 30;
    inner.state.hitFrame = "inner";
    inner.state.scroll = { x: 0, y: 1_200 };
    expect((await inner.run("scroll", { dy: 600 })).outcome).toBe("dispatched");
    expect(inner.state.hitPoints).toEqual([{ x: 400, y: 1_500 }]);
  });

  it("does not take a page scrolled by a fraction of a pixel for a pinched one", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.scroll = { x: 0.9, y: 1_200.9 };
    t.clear();
    expect((await t.run("click", { ref: "s1e1" })).outcome).toBe("dispatched");
    expect((await t.run("scroll", { dy: 300 })).outcome).toBe("dispatched");
  });

  it("clicks at the very point it tested, however the page is scrolled", async () => {
    for (const scroll of [{ x: 0, y: 0 }, { x: 0.5, y: 100.5 }, { x: 0.273, y: 137.273 }, { x: 3.9, y: 1_200.9 }]) {
      const t = tab();
      await t.run("snapshot");
      t.state.scroll = scroll;
      t.clear();
      expect((await t.run("click", { ref: "s1e1" })).outcome, JSON.stringify(scroll)).toBe("dispatched");
      const tested = t.state.hitPoints.at(-1)!;
      expect(Number.isInteger(tested.x) && Number.isInteger(tested.y)).toBe(true);
      // The element's middle is (60, 30) in the view: the whole-numbered point tested is the nearest one to it.
      expect(Math.abs(tested.x - (60 + scroll.x))).toBeLessThanOrEqual(0.5);
      expect(Math.abs(tested.y - (30 + scroll.y))).toBeLessThanOrEqual(0.5);
      const [x, y] = (t.script("click")[0]!.params.arguments as Array<{ value: number }>).map((arg) => arg.value);
      expect(x! + scroll.x).toBeCloseTo(tested.x, 9);
      expect(y! + scroll.y).toBeCloseTo(tested.y, 9);
      t.state.hitPoints.length = 0;
      t.clear();
      expect((await t.run("scroll", { dy: 300 })).outcome).toBe("dispatched");
      const wheel = t.calls.find((call) => call.method === "Input.dispatchMouseEvent")!;
      expect(Number(wheel.params.x) + scroll.x).toBeCloseTo(t.state.hitPoints.at(-1)!.x, 9);
      expect(Number(wheel.params.y) + scroll.y).toBeCloseTo(t.state.hitPoints.at(-1)!.y, 9);
    }
  });

  it("tests a point that is still on an element one pixel high, wherever a fraction of a pixel puts it", async () => {
    // An element from `top` to `top + 1` of the document, on a page scrolled by `scrolled`. The last pairs do not add
    // up exactly in floating point.
    for (const [top, scrolled] of [[141, 100.5], [141.3, 100.5], [141.5, 100.5], [141.99, 100.5], [62, 10.4], [62, 10.455], [63, 0.1], [200, 137.273]] as const) {
      const t = tab();
      await t.run("snapshot");
      t.state.scroll = { x: 0, y: scrolled };
      const send = t.cdp.send.bind(t.cdp);
      t.cdp.send = async (method: string, params?: Record<string, unknown>) => {
        if (method !== "DOM.getContentQuads") return send(method, params);
        await send(method, params);
        const y = top - scrolled;
        return { quads: [[10, y, 110, y, 110, y + 1, 10, y + 1]] } as never;
      };
      t.clear();
      expect((await t.run("click", { ref: "s1e1" })).outcome, `${top} ${scrolled}`).toBe("dispatched");
      for (const point of t.state.hitPoints) {
        expect(point.y, `${top} ${scrolled}`).toBeGreaterThanOrEqual(top);
        expect(point.y, `${top} ${scrolled}`).toBeLessThan(top + 1);
      }
    }
  });

  it("takes a hair over a half for a half, as the numbers of a zoomed page come out", async () => {
    // Chrome 158 at 125% reports a scroll of 10.4 as 10.40000057220459. With a row's box at 51.6 to 52.6 of the view
    // its middle then comes out a hair past 62.5 of the document. The row is the one at 62, not the next.
    const t = tab();
    await t.run("snapshot");
    t.state.scroll = { x: 0, y: 10.40000057220459 };
    const send = t.cdp.send.bind(t.cdp);
    t.cdp.send = async (method: string, params?: Record<string, unknown>) => {
      if (method !== "DOM.getContentQuads") return send(method, params);
      await send(method, params);
      return { quads: [[10, 51.6, 110, 51.6, 110, 52.6, 10, 52.6]] } as never;
    };
    t.clear();
    expect((await t.run("click", { ref: "s1e1" })).outcome).toBe("dispatched");
    expect(t.state.hitPoints.map((point) => point.y)).toEqual([62]);
  });

  it("clicks and scrolls nothing on a page scrolled further than the scroll is told exactly, or told as no number", async () => {
    // Chrome writes a number it cannot give as null, which would count as no scroll at all.
    const none = null as unknown as number;
    for (const scroll of [{ x: 0, y: 2 ** 18 + 1 }, { x: 2 ** 18 + 1, y: 0 }, { x: 0, y: -(2 ** 18) - 1 }, { x: 0, y: Number.NaN }, { x: Number.NaN, y: 0 }, { x: 0, y: none }, { x: none, y: 0 }]) {
      const t = tab();
      await t.run("snapshot");
      t.state.scroll = scroll;
      t.clear();
      expect(await t.run("click", { ref: "s1e1" }), JSON.stringify(scroll)).toMatchObject({ outcome: "failed", code: "page_too_far", partial: false });
      expect(await t.run("scroll", { dy: 300 }), JSON.stringify(scroll)).toMatchObject({ outcome: "failed", code: "page_too_far", partial: false });
      expect(t.inputs()).toEqual([]);
      expect(t.state.hitPoints).toEqual([]);
    }
    const near = tab();
    await near.run("snapshot");
    near.state.scroll = { x: 0, y: 2 ** 18 };
    expect((await near.run("click", { ref: "s1e1" })).outcome).toBe("dispatched");
  });

  it("clicks and scrolls nothing when the page moved after the point was tested", async () => {
    const moving = (after: number) => {
      const t = tab();
      const send = t.cdp.send.bind(t.cdp);
      t.cdp.send = async (method: string, params?: Record<string, unknown>) => {
        const answer = await send(method, params);
        if (method === "DOM.getNodeForLocation" && t.state.hitPoints.length === after) t.state.scroll = { x: 0, y: t.state.scroll.y + 0.5 };
        return answer;
      };
      return t;
    };
    // Moved while the first test was made: nothing reached the page.
    const early = moving(1);
    await early.run("snapshot");
    early.clear();
    expect(await early.run("click", { ref: "s1e1" })).toMatchObject({ outcome: "failed", code: "page_moved", partial: false });
    expect(early.inputs()).toEqual([]);
    // Moved after the test, just before the click: no click follows.
    const late = tab();
    await late.run("snapshot");
    late.state.onCall = (call) => { if (call.params.functionDeclaration === SCRIPTS.clickOpensNewTab) late.state.scroll = { x: 0, y: 0.5 }; };
    late.clear();
    expect(await late.run("click", { ref: "s1e1" })).toMatchObject({ outcome: "failed", code: "page_moved", partial: false });
    expect(late.inputs()).toEqual([]);
    const wheel = moving(1);
    await wheel.run("snapshot");
    wheel.clear();
    expect(await wheel.run("scroll", { dy: 300 })).toMatchObject({ outcome: "failed", code: "page_moved", partial: false });
    expect(wheel.inputs()).toEqual([]);
  });

  it("clicks and scrolls nothing while the page is pinched in, when the point seen and the point laid out are not the same", async () => {
    for (const pinch of [{ scale: 1.5, x: 0, y: 0 }, { scale: 1, x: 0, y: 40 }, { scale: 1, x: 12, y: 0 }, { scale: 1, x: null as unknown as number, y: 0 }, { scale: 1, x: 0, y: null as unknown as number }]) {
      const t = tab();
      await t.run("snapshot");
      t.state.pinch = pinch;
      t.clear();
      expect(await t.run("click", { ref: "s1e1" }), JSON.stringify(pinch)).toMatchObject({ outcome: "failed", code: "page_zoomed", partial: false });
      expect(await t.run("scroll", { dy: 300 }), JSON.stringify(pinch)).toMatchObject({ outcome: "failed", code: "page_zoomed", partial: false });
      expect(t.inputs()).toEqual([]);
      expect(t.state.hitPoints).toEqual([]);
    }
  });

  it("stops at the next step when the server cancels an act that is running", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.onCall = (call) => { if (call.params.functionDeclaration === SCRIPTS.fillable) t.cancelled.add("a_2"); };
    t.clear();
    const result = await t.run("fill", { ref: "s1e2", text: "Ada" });
    expect(result).toMatchObject({ id: "a_2", outcome: "refused", code: "cancelled" });
    expect(t.inputs()).toEqual([]);
    const waiting = tab();
    const sleep = waiting.host.sleep;
    waiting.host.sleep = async (ms) => { await sleep(ms); waiting.cancelled.add("a_1"); };
    expect(refusedWith(await waiting.run("wait", { ms: 5_000 }))).toBe("cancelled");
  });

  it("says an act is over only once Chrome has answered everything it sent, however late", async () => {
    const t = tab();
    let answer: () => void = () => {};
    const late = new Promise<void>((resolve) => { answer = resolve; });
    t.host.quiet = () => late;
    const result = await t.run("navigate", { url: `${APP}/slow` });
    expect(result.outcome).toBe("dispatched");
    // The result is out, and the record still says the act is under way: a snapshot now does not settle it.
    expect(t.grants.inflightReport([result.id])).toEqual([{ id: result.id, phase: "dispatching" }]);
    answer();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(t.grants.inflightReport([result.id])).toEqual([{ id: result.id, phase: "dispatched" }]);
    // With nothing left unanswered the record is kept before the result goes out.
    t.host.quiet = () => null;
    const prompt = await t.run("navigate", { url: `${APP}/fast` });
    expect(t.grants.inflightReport([prompt.id])).toEqual([{ id: prompt.id, phase: "dispatched" }]);
  });

  it("tests the very point the mouse goes to, however far the page is scrolled", async () => {
    const t = tab();
    await t.run("snapshot");
    t.state.scroll = { x: 15, y: 300 };
    t.clear();
    expect((await t.run("click", { ref: "s1e1" })).outcome).toBe("dispatched");
    // The click is given a point of the view, the hit test the same point of the document.
    expect((t.script("click")[0]!.params.arguments as Array<{ value: number }>).map((arg) => arg.value)).toEqual([60, 30]);
    expect(t.state.hitPoints.slice(-1)).toEqual([{ x: 75, y: 330 }]);
  });

  it("checks the grant again at the last moment before each input, and sends nothing once the page has moved on", async () => {
    // The page navigates, within the site, while the focus is being followed.
    const moved = tab();
    moved.state.onCall = (call) => { if (call.method === "Runtime.evaluate" && call.params.expression === "document.activeElement") moved.grants.onNavigate(5, `${APP}/inbox#next`); };
    expect(refusedWith(await moved.run("type", { text: "hello" }))).toBe("stale_ref");
    expect(moved.inputs()).toEqual([]);
    // The person stops the grant in that same moment.
    const stopped = tab();
    stopped.state.onCall = (call) => { if (call.method === "Runtime.evaluate" && call.params.expression === "document.activeElement") stopped.grants.stop("g_1"); };
    expect(refusedWith(await stopped.run("press", { key: "Enter" }))).toBe("stopped");
    expect(stopped.inputs()).toEqual([]);
    // The tab leaves the site between the look at the point and the click.
    const left = tab();
    await left.run("snapshot");
    left.state.onCall = (call) => { if (call.params.functionDeclaration === SCRIPTS.clickOpensNewTab) left.grants.onNavigate(5, "https://elsewhere.example.org/"); };
    left.clear();
    expect(refusedWith(await left.run("click", { ref: "s1e1" }))).toBe("paused");
    expect(left.inputs()).toEqual([]);
    // A navigation or a reload is not sent for a grant that ended while the act was kept.
    for (const params of [{ url: `${APP}/next` }, { reload: true }]) {
      const gone = tab();
      const journal = gone.host.journal;
      gone.host.journal = async (id, phase) => { await journal(id, phase); if (phase === "dispatching") gone.grants.stop("g_1"); };
      expect(refusedWith(await gone.run("navigate", params))).toBe("stopped");
      expect(gone.calls.filter((call) => call.method === "Page.navigate" || call.method === "Page.reload")).toEqual([]);
    }
  });

  it("never sends a key from the debugger, whatever is pressed", async () => {
    const t = tab();
    for (const key of [...PRESS_KEYS, "-", ".", "a", "7"]) await t.run("press", { key });
    for (const key of ["-", "a"]) await t.run("press", { key, modifiers: ["Shift"] });
    expect(t.sent("Input.dispatchKeyEvent")).toEqual([]);
    expect(t.sent("Input.insertText")).toEqual([]);
    expect(t.script("press")).toHaveLength(PRESS_KEYS.length + 6);
  });

  it("navigates only within the allowed site", async () => {
    const t = tab();
    expect(refusedWith(await t.run("navigate", { url: "https://other.example.com/" }))).toBe("out_of_scope");
    expect(refusedWith(await t.run("navigate", { url: "http://192.168.1.1/" }))).toBe("restricted_url");
    expect(refusedWith(await t.run("navigate", { url: "javascript:alert(1)" }))).toBe("restricted_url");
    expect(t.sent("Page.navigate")).toEqual([]);
    expect(await t.run("navigate", { url: `${APP}/next` })).toMatchObject({ outcome: "dispatched", verified: true });
    expect(t.sent("Page.navigate")[0]!.params).toEqual({ url: `${APP}/next` });
    expect((await t.run("navigate", { reload: true })).outcome).toBe("dispatched");
    expect(t.sent("Page.reload")).toHaveLength(1);
  });

  it("waits for a time, or for text to appear, and fails with nothing done when it does not", async () => {
    const t = tab();
    expect((await t.run("wait", { ms: 1_000 })).outcome).toBe("done");
    expect((await t.run("wait", { text: "Send", timeoutMs: 2_000 })).outcome).toBe("done");
    expect(await t.run("wait", { text: "Never here", timeoutMs: 1_000 })).toMatchObject({ outcome: "failed", code: "timeout", partial: false });
    expect(t.inputs()).toEqual([]);
  });

  it("stops waiting when the person stops the grant", async () => {
    const t = tab();
    const sleep = t.host.sleep;
    t.host.sleep = async (ms) => { await sleep(ms); t.grants.stop("g_1"); };
    expect(refusedWith(await t.run("wait", { ms: 5_000 }))).toBe("stopped");
  });

  it("says where the tab is, from the page that passed the check after it was asked", async () => {
    const t = tab();
    expect(await t.run("status")).toMatchObject({ outcome: "done", data: { url: `${APP}/inbox`, title: "Inbox", paused: false } });
    // The tab moved within the site while it was asked: the address is the new page's, and the old title is not given.
    t.state.onCall = (call) => { if (call.method === "Page.getNavigationHistory") queueMicrotask(() => { t.state.page.url = `${APP}/settings`; }); };
    const moved = await t.run("status");
    expect(moved).toMatchObject({ outcome: "done", data: { url: `${APP}/settings` } });
    expect(moved.outcome === "done" && moved.data).not.toHaveProperty("title");
    // It left the site: nothing of where it went is said.
    t.state.onCall = (call) => { if (call.method === "Page.getNavigationHistory") queueMicrotask(() => { t.state.page.url = "https://private.example.org/account/4711"; }); };
    const left = await t.run("status");
    expect(refusedWith(left)).toBe("out_of_scope");
    expect(JSON.stringify(left)).not.toContain("private.example.org");
  });

  it("gives nothing it read from a page that changed while it was read", async () => {
    const t = tab();
    t.state.onCall = (call) => { if (call.method === "Accessibility.getFullAXTree") t.state.loaderId = "L2"; };
    for (const action of ["snapshot", "read"] as const) {
      const result = await t.run(action);
      expect(result, action).toMatchObject({ outcome: "failed", code: "page_changed", partial: false });
      expect(JSON.stringify(result)).not.toContain("Send");
      t.state.loaderId = "L1";
    }
    t.state.onCall = null;
    expect(refusedWith(await t.run("click", { ref: "s1e1" }))).toBe("stale_ref");
    // The main document is the same, but a navigation was recorded meanwhile.
    t.state.onCall = (call) => { if (call.method === "Accessibility.getFullAXTree") t.grants.onNavigate(5, `${APP}/inbox#2`); };
    expect(await t.run("snapshot")).toMatchObject({ outcome: "failed", code: "page_changed", partial: false });
  });

  it("leaves out a frame that went to another document while it was read, and keeps the rest", async () => {
    const t = tab();
    t.state.inner = { loaderId: "LI", origin: APP };
    const whole = await t.run("snapshot");
    expect(whole.outcome === "done" && whole.data?.text).toContain("Inner button");
    t.state.onCall = (call) => { if (call.method === "Accessibility.getFullAXTree" && call.params.frameId === "inner") t.state.inner = { loaderId: "LI2", origin: APP }; };
    const partial = await t.run("snapshot");
    expect(partial.outcome).toBe("done");
    const text = partial.outcome === "done" ? partial.data?.text ?? "" : "";
    expect(text).toContain('button "Send"');
    expect(text).not.toContain("Inner button");
    t.state.inner = { loaderId: "LI", origin: APP };
    t.state.onCall = (call) => { if (call.method === "Accessibility.getFullAXTree" && call.params.frameId === "inner") t.state.inner = { loaderId: "LI", origin: "https://elsewhere.example.org" }; };
    const read = await t.run("read");
    expect(read.outcome === "done" && read.data?.text).not.toContain("Inner button");
  });

  it("reads again when the page changes while it waits for text", async () => {
    const t = tab();
    let reads = 0;
    t.state.onCall = (call) => { if (call.method === "Accessibility.getFullAXTree" && ++reads === 1) t.state.loaderId = "L2"; };
    expect((await t.run("wait", { text: "Send", timeoutMs: 5_000 })).outcome).toBe("done");
    expect(reads).toBeGreaterThan(1);
  });

  it("answers for a grant that is gone without looking at the page, and says stopped rather than detached", async () => {
    const t = tab();
    let probes = 0;
    const page = t.host.page;
    t.host.page = async () => { probes += 1; return page(); };
    t.grants.stop("g_1");
    expect(refusedWith(await t.run("snapshot"))).toBe("stopped");
    expect(probes).toBe(0);

    const cut = tab();
    cut.host.page = async () => { throw new Error("Debugger is not attached to the tab"); };
    expect(refusedWith(await cut.run("snapshot"))).toBe("detached");

    // Stopped as the page is first looked at.
    const racing = tab();
    racing.host.page = async () => { racing.grants.stop("g_1"); throw new Error("Debugger is not attached to the tab"); };
    expect(refusedWith(await racing.run("snapshot"))).toBe("stopped");

    // Stopped while the act runs: the tab no longer answers, and the reason given is the person's stop.
    const during = tab();
    const answer = during.host.page;
    let asked = 0;
    during.host.page = async () => { if (++asked > 1) { during.grants.stop("g_1"); throw new Error("Debugger is not attached to the tab"); } return answer(); };
    expect(refusedWith(await during.run("snapshot"))).toBe("stopped");
  });

  it("keeps the record that an act began before anything reaches the page", async () => {
    const t = tab();
    await t.run("snapshot");
    const order: string[] = [];
    const journal = t.host.journal;
    t.host.journal = async (id, phase) => { await new Promise((resolve) => setTimeout(resolve, 5)); order.push(`journal:${phase}`); await journal(id, phase); };
    t.state.onCall = (call) => { if (call.method.startsWith("Input.") || DISPATCH.has(String(call.params.functionDeclaration))) order.push("input"); };
    await t.run("click", { ref: "s1e1" });
    expect(order.indexOf("journal:dispatching")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("journal:dispatching")).toBeLessThan(order.indexOf("input"));
    expect(order.at(-1)).toBe("journal:dispatched");
  });

  it("refuses an act cancelled before it started, one for a tab that is not in front, and anything once stopped", async () => {
    const t = tab();
    t.cancelled.add("a_1");
    expect(refusedWith(await t.run("type", { text: "x" }))).toBe("cancelled");
    t.state.page.visible = false;
    expect(refusedWith(await t.run("type", { text: "x" }))).toBe("tab_not_visible");
    expect((await t.run("read")).outcome).toBe("done");
    t.grants.stopAll();
    expect(refusedWith(await t.run("read"))).toBe("stopped");
    expect(t.inputs()).toEqual([]);
  });

  it("answers failed, not partial, when Chrome refuses a command before any input", async () => {
    const t = tab();
    const send = t.cdp.send.bind(t.cdp);
    t.cdp.send = async (method: string, params?: Record<string, unknown>) => { if (method === "Page.getLayoutMetrics") throw new Error("Detached while handling command"); return send(method, params); };
    expect(await t.run("scroll", { dy: 1 })).toMatchObject({ outcome: "failed", code: "cdp_error", partial: false });
  });
});
