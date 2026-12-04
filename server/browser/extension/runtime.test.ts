import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import type { ResultFrame } from "../../../shared/browser-device/protocol.ts";
import type { StepContext } from "../../browser-steps.ts";
import type { ActOutcome, ActRequest, LiveGrant } from "./link.ts";
import type { OwnerRefusal, Turn } from "./owner.ts";
import { EXTENSION_TOOL_LIST, EXTENSION_TOOLS, ExtensionRuntime, type ExtensionRuntimeDeps } from "./runtime.ts";

const TARGET = { session: "s", profileId: "mine" };
const CTX: StepContext = { botId: "bot-a", botName: "A", threadId: "t1", generation: "gen1", turnId: () => null, record: false };
const DEVICE = { id: "d_1", principal: "p_owner", enrolledSessionId: "sess-owner" };

const grant = (over: Partial<LiveGrant> = {}): LiveGrant => ({
  key: `${over.deviceId ?? "d_1"}\n${over.grantId ?? "g_1"}`, grantId: "g_1", deviceId: "d_1", principal: "p_owner", enrolledSessionId: "sess-owner", botId: "bot-a", origin: "https://app.example.com",
  scopeOrigins: ["https://app.example.com"], expiresAt: Date.now() + 60_000, threadId: null, uncertain: null, lastSnapGen: 0, navGen: 0, paused: false, ...over,
});

const done = (data: Record<string, unknown> = {}, over: Record<string, unknown> = {}): ActOutcome =>
  ({ source: "wire", result: { v: 1, type: "result", id: "x", navGen: 0, snapGen: 1, outcome: "done", data, ...over } as ResultFrame });

function fixture(over: Partial<{ grants: LiveGrant[]; owner: (turn: Turn) => OwnerRefusal | null }> = {}) {
  const state = {
    enabled: true, online: true, grants: over.grants ?? [grant()], devices: [DEVICE], owner: over.owner ?? (() => null),
    leaseOk: true, reconcile: { state: "cleared", phase: "dispatched" } as { state: "cleared" | "pending"; phase: "dispatched" | null },
    respond: (async () => done({ text: "- button \"Send\" [ref=s1e1]" })) as (act: ActRequest, options: { deadline: number; stillActive: () => void }) => Promise<ActOutcome>,
  };
  const hub = {
    online: vi.fn(() => state.online),
    grantsOf: vi.fn((deviceId: string, botId: string) => state.grants.filter((entry) => entry.deviceId === deviceId && entry.botId === botId)),
    grant: vi.fn((key: string) => state.grants.find((entry) => entry.key === key) ?? null),
    bind: vi.fn((key: string, threadId: string) => {
      const found = state.grants.find((entry) => entry.key === key);
      if (!found || (found.threadId !== null && found.threadId !== threadId)) return false;
      found.threadId = threadId;
      return true;
    }),
    lease: vi.fn(),
    request: vi.fn(async (_key: string, act: ActRequest, options: { deadline: number; stillActive: () => void }) => {
      try { options.stillActive(); } catch { return { source: "server", outcome: "not_sent", reason: "cancelled" } as ActOutcome; }
      return state.respond(act, options);
    }),
    reconcile: vi.fn(async () => state.reconcile),
  };
  const leases = { acquire: vi.fn(() => (state.leaseOk ? { ok: true as const, leaseId: "le_1", fresh: true } : { ok: false as const, code: "busy" as const })) };
  const ownerRefusal = vi.fn((turn: Turn) => state.owner(turn));
  const logs: string[] = [];
  const deps: ExtensionRuntimeDeps = {
    enabled: () => state.enabled, hub, leases, devices: () => state.devices, ownerRefusal, threadTitle: () => "Invoices", log: (line) => logs.push(line),
  };
  const runtime = new ExtensionRuntime(deps);
  const call = async (name: string, args: Record<string, unknown> = {}, beforeDispatch?: () => void, ctx: StepContext | undefined = CTX) =>
    await runtime.agentRpc(TARGET, "tools/call", { name, arguments: args }, beforeDispatch, ctx) as { isError?: true; content: Array<{ type: "text"; text: string }> };
  return { state, hub, leases, ownerRefusal, runtime, call, logs };
}

const text = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;

describe("the browser tools of a tab in the person's own Chrome", () => {
  it("lists only its ten tools, none taking a selector, a point or a tab", async () => {
    const { runtime } = fixture();
    const listed = await runtime.agentRpc(TARGET, "tools/list", {}) as { tools: Array<{ name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown } }> };
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
      "agent_browser_click", "agent_browser_fill", "agent_browser_navigate", "agent_browser_press", "agent_browser_read", "agent_browser_scroll",
      "agent_browser_snapshot", "agent_browser_status", "agent_browser_type", "agent_browser_wait",
    ]);
    expect(EXTENSION_TOOLS.size).toBe(10);
    expect(EXTENSION_TOOL_LIST).toHaveLength(10);
    for (const tool of listed.tools) {
      for (const banned of ["selector", "x", "y", "tab", "files", "expression", "includeImage", "save"]) expect(tool.inputSchema.properties ?? {}, `${tool.name}.${banned}`).not.toHaveProperty(banned);
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("refuses every other tool before it looks for a grant or asks a browser", async () => {
    const f = fixture();
    for (const name of ["agent_browser_eval", "agent_browser_upload", "agent_browser_screenshot", "agent_browser_tabs", "agent_browser_open", "agent_browser_dialog", "agent_browser_drag", "agent_browser_select", "restart_browser", "agent_browser_get_url", "", "constructor", "toString"]) {
      const answer = await f.call(name, { files: ["/etc/passwd"] });
      expect(answer.isError, name).toBe(true);
      expect(text(answer)).toContain("takes only these tools");
    }
    expect((await f.runtime.agentRpc(TARGET, "tools/call", { name: 7 }, undefined, CTX) as { isError: boolean }).isError).toBe(true);
    for (const reached of [f.ownerRefusal, f.hub.grantsOf, f.hub.online, f.hub.request, f.leases.acquire]) expect(reached).not.toHaveBeenCalled();
  });

  it("refuses arguments it does not take, before any browser is asked", async () => {
    const f = fixture();
    const bad: Array<[string, Record<string, unknown>]> = [
      ["agent_browser_click", { selector: "#pay" }], ["agent_browser_click", { x: 1, y: 2 }], ["agent_browser_click", { ref: "e12" }], ["agent_browser_click", { ref: "s1e1", tab: "t2" }],
      ["agent_browser_snapshot", { includeImage: true }], ["agent_browser_read", { url: "https://other.example" }], ["agent_browser_navigate", {}],
      ["agent_browser_navigate", { url: "https://app.example.com/", action: "reload" }], ["agent_browser_navigate", { action: "back" }], ["agent_browser_press", { key: "c", modifiers: ["Control"] }],
      ["agent_browser_press", { key: "F5" }], ["agent_browser_wait", {}], ["agent_browser_wait", { ms: 60_000 }], ["agent_browser_fill", { ref: "s1e1" }],
    ];
    for (const [name, args] of bad) {
      const answer = await f.call(name, args);
      expect(answer.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(text(answer)).toContain("arguments the person's own Chrome does not take");
    }
    expect(f.hub.request).not.toHaveBeenCalled();
    expect(f.ownerRefusal).not.toHaveBeenCalled();
  });

  it.each([
    ["turned off", (f: ReturnType<typeof fixture>) => { f.state.enabled = false; }, "turned off"],
    ["no paired browser", (f: ReturnType<typeof fixture>) => { f.state.devices = []; }, "not connected"],
    ["browser offline", (f: ReturnType<typeof fixture>) => { f.state.online = false; }, "not connected"],
    ["no grant", (f: ReturnType<typeof fixture>) => { f.state.grants = []; }, "has not allowed a tab"],
    ["a grant for another bot", (f: ReturnType<typeof fixture>) => { f.state.grants = [grant({ botId: "bot-b" })]; }, "has not allowed a tab"],
    ["a grant bound to another conversation", (f: ReturnType<typeof fixture>) => { f.state.grants = [grant({ threadId: "t-other" })]; }, "has not allowed a tab"],
    ["a grant on another browser", (f: ReturnType<typeof fixture>) => { f.state.grants = [grant({ deviceId: "d_2" })]; }, "has not allowed a tab"],
    ["two unbound grants", (f: ReturnType<typeof fixture>) => { f.state.grants = [grant(), grant({ grantId: "g_2" })]; }, "more than one tab"],
    ["the owner rule", (f: ReturnType<typeof fixture>) => { f.state.owner = () => "someone-else"; }, "Only a conversation the person who paired the browser writes"],
    ["another turn holds the tab", (f: ReturnType<typeof fixture>) => { f.state.leaseOk = false; }, "Another turn or another call is using this tab"],
  ])("refuses, and sends nothing, when %s", async (_name, arrange, says) => {
    const f = fixture();
    arrange(f);
    const answer = await f.call("agent_browser_click", { ref: "s1e1" });
    expect(answer.isError).toBe(true);
    expect(text(answer)).toContain(says);
    expect(f.hub.request).not.toHaveBeenCalled();
  });

  it("says the same thing for every reason the owner rule gives", async () => {
    const said = new Set<string>();
    for (const refusal of ["inactive", "external", "room", "bot-opened", "automation", "unproven", "not-owner", "someone-else"] as const) {
      const f = fixture({ owner: () => refusal });
      said.add(text(await f.call("agent_browser_snapshot")));
      expect(f.hub.grantsOf).not.toHaveBeenCalled();
    }
    expect(said.size).toBe(1);
  });

  it("needs the caller's own turn: without a step context nothing is asked", async () => {
    const f = fixture();
    const answer = await f.runtime.agentRpc(TARGET, "tools/call", { name: "agent_browser_snapshot", arguments: {} }) as { isError: boolean };
    expect(answer.isError).toBe(true);
    expect(f.ownerRefusal).not.toHaveBeenCalled();
    expect(f.hub.request).not.toHaveBeenCalled();
  });

  it("binds an unbound grant to the first eligible turn's conversation, and refuses it to any other", async () => {
    const f = fixture();
    expect((await f.call("agent_browser_snapshot")).isError).toBeUndefined();
    expect(f.hub.bind).toHaveBeenCalledWith("d_1\ng_1", "t1", "Invoices");
    expect(f.hub.lease).toHaveBeenCalledWith("d_1\ng_1", "le_1", { botId: "bot-a", threadId: "t1", generation: "gen1" });
    const other = await f.call("agent_browser_snapshot", {}, undefined, { ...CTX, threadId: "t2", generation: "gen2" });
    expect(text(other)).toContain("has not allowed a tab");
    expect(f.hub.bind).toHaveBeenCalledTimes(1);
    expect((await f.call("agent_browser_snapshot")).isError).toBeUndefined();
    expect(f.hub.bind).toHaveBeenCalledTimes(1);
  });

  it("sends the act with the caller's turn and the grant's own ids, never ones the model wrote", async () => {
    const f = fixture({ grants: [grant({ navGen: 4, lastSnapGen: 7 })] });
    await f.call("agent_browser_fill", { ref: "@s7e3", text: "hello" });
    const [grantKey, act, options] = f.hub.request.mock.calls[0]!;
    expect(grantKey).toBe("d_1\ng_1");
    expect(act).not.toHaveProperty("grantId");
    expect(act).toMatchObject({ leaseId: "le_1", botId: "bot-a", turn: { threadId: "t1", generation: "gen1" }, navGen: 4, snapGen: 7, action: "fill", params: { ref: "s7e3", text: "hello" } });
    expect(act.id).toMatch(/^a_[\w-]{16}$/u);
    expect(options.deadline).toBe(act.deadline);
  });

  it("refuses a navigation off the allowed site, or to a restricted address, before asking the browser", async () => {
    const f = fixture();
    expect(text(await f.call("agent_browser_navigate", { url: "https://other.example.com/" }))).toContain("outside the site the person allowed");
    expect(text(await f.call("agent_browser_navigate", { url: "http://192.168.1.1/" }))).toContain("cannot be used with the person's Chrome");
    expect(text(await f.call("agent_browser_navigate", { url: "javascript:alert(1)" }))).toContain("cannot be used with the person's Chrome");
    expect(f.hub.request).not.toHaveBeenCalled();
    f.state.respond = async () => ({ source: "wire", result: { v: 1, type: "result", id: "x", navGen: 1, snapGen: 1, outcome: "dispatched", verified: true } });
    expect((await f.call("agent_browser_navigate", { url: "https://app.example.com/next" })).isError).toBeUndefined();
    expect((await f.call("agent_browser_navigate", { action: "reload" })).isError).toBeUndefined();
    expect(f.hub.request.mock.calls.map((entry) => entry[1].params)).toEqual([{ url: "https://app.example.com/next" }, { reload: true }]);
  });

  it("runs the caller's own check first, then the owner rule again, immediately before the act is sent", async () => {
    const order: string[] = [];
    let owner: OwnerRefusal | null = null;
    const f = fixture({ owner: () => { order.push("owner"); return owner; } });
    const beforeDispatch = () => { order.push("beforeDispatch"); owner = "someone-else"; };
    f.state.respond = async () => { order.push("sent"); return done(); };
    const answer = await f.call("agent_browser_click", { ref: "s1e1" }, beforeDispatch);
    expect(order).toEqual(["owner", "beforeDispatch", "owner"]);
    expect(answer.isError).toBe(true);
    expect(text(answer)).toContain("Only a conversation the person who paired the browser writes");
  });

  it("refuses when the feature is turned off between choosing the grant and sending", async () => {
    const f = fixture();
    const answer = await f.call("agent_browser_click", { ref: "s1e1" }, () => { f.state.enabled = false; });
    expect(text(answer)).toContain("turned off");
  });

  it("lets the caller's own refusal through as it is", async () => {
    const f = fixture();
    const refused = Object.assign(new Error("Browser access changed while connecting."), { status: 409 });
    await expect(f.call("agent_browser_click", { ref: "s1e1" }, () => { throw refused; })).rejects.toBe(refused);
  });

  it("says a write was sent and is not proof, whatever the page seemed to do", async () => {
    const f = fixture();
    for (const [verified, says] of [[true, "reacted as expected"], [false, "NOT seen"], [null, "could not be checked"]] as const) {
      f.state.respond = async () => ({ source: "wire", result: { v: 1, type: "result", id: "x", navGen: 0, snapGen: 1, outcome: "dispatched", verified } });
      const answer = await f.call("agent_browser_click", { ref: "s1e1" });
      expect(answer.isError).toBeUndefined();
      expect(text(answer)).toContain(says);
      expect(text(answer).endsWith("Dispatched is not proof. Take a snapshot to check.")).toBe(true);
    }
  });

  it("says an unanswered act may or may not have happened and must not be repeated", async () => {
    const f = fixture();
    f.state.respond = async () => ({ source: "server", outcome: "unknown" });
    const answer = await f.call("agent_browser_click", { ref: "s1e1" });
    expect(answer.isError).toBe(true);
    for (const phrase of ["may or may not have happened", "Do not repeat it", "Take a snapshot"]) expect(text(answer)).toContain(phrase);
    const read = await f.call("agent_browser_snapshot");
    expect(read.isError).toBe(true);
    expect(text(read)).toContain("Nothing was changed on the page");
    expect(text(read)).not.toContain("Do not repeat");
  });

  it("passes on the hub's refusal to send a write after an unknown one, and still reads", async () => {
    const f = fixture({ grants: [grant({ threadId: "t1", uncertain: { actId: "a_lost", phase: null } })] });
    f.state.respond = async (act) => (["click", "fill", "type", "press", "scroll", "navigate"].includes(act.action) ? { source: "server", outcome: "not_sent", reason: "reconcile_required" } : done({ text: "page" }));
    const write = await f.call("agent_browser_click", { ref: "s1e1" });
    expect(write.isError).toBe(true);
    expect(text(write)).toContain("may or may not have happened");
    expect(text(write)).toContain("do not repeat it blindly");
    expect((await f.call("agent_browser_read")).isError).toBeUndefined();
    expect((await f.call("agent_browser_status")).isError).toBeUndefined();
  });

  it("ties a tab to the conversation only once the call is sure to go on, not for a call it refuses first", async () => {
    const f = fixture();
    const off = await f.call("agent_browser_navigate", { url: "https://elsewhere.example.org/" });
    expect(off.isError).toBe(true);
    expect(f.hub.bind).not.toHaveBeenCalled();
    expect(f.leases.acquire).not.toHaveBeenCalled();
    expect(f.state.grants[0]!.threadId).toBeNull();
    await f.call("agent_browser_snapshot");
    expect(f.hub.bind).toHaveBeenCalledTimes(1);
  });

  it("asks the browser how far an unanswered act got before it looks at the page, and tells what the browser said even when that settles it", async () => {
    const f = fixture({ grants: [grant({ threadId: "t1", uncertain: { actId: "a_lost", phase: null } })] });
    const order: string[] = [];
    f.hub.reconcile.mockImplementation(async () => { order.push("reconcile"); return f.state.reconcile; });
    const respond = f.state.respond;
    f.state.respond = async (act, options) => { order.push(act.action); return respond(act, options); };
    f.state.reconcile = { state: "cleared", phase: null };
    const settled = await f.call("agent_browser_snapshot");
    expect(order).toEqual(["reconcile", "snapshot", "reconcile"]);
    expect(text(settled)).toContain("About your earlier action whose outcome was unknown: Judge from this snapshot whether it took effect. Actions that change the page are allowed again.");
    expect(text(settled)).not.toContain("has not said yet");
    order.length = 0;
    await f.call("agent_browser_read");
    expect(order).toEqual(["read"]);
  });

  it("refuses when the grant was taken by another conversation between choosing it and binding it", async () => {
    const f = fixture();
    f.hub.bind.mockReturnValueOnce(false);
    const answer = await f.call("agent_browser_snapshot");
    expect(answer.isError).toBe(true);
    expect(text(answer)).toContain("has not allowed a tab");
    expect(f.hub.request).not.toHaveBeenCalled();
    expect(f.leases.acquire).not.toHaveBeenCalled();
  });

  it("reconciles on a snapshot and writes the browser's report into the answer", async () => {
    const f = fixture({ grants: [grant({ threadId: "t1", uncertain: { actId: "a_lost", phase: null } })] });
    const cleared = await f.call("agent_browser_snapshot");
    expect(f.hub.reconcile).toHaveBeenCalledWith("d_1\ng_1");
    expect(text(cleared)).toContain("The browser sent it to the page.");
    expect(text(cleared)).toContain("allowed again");
    f.state.reconcile = { state: "pending", phase: null };
    f.state.grants = [grant({ threadId: "t1", uncertain: { actId: "a_lost", phase: "dispatched" } })];
    const pending = await f.call("agent_browser_snapshot");
    expect(text(pending)).toContain("has not said yet");
    expect(text(pending)).toContain("Take another snapshot");
    const clean = fixture();
    await clean.call("agent_browser_snapshot");
    expect(clean.hub.reconcile).not.toHaveBeenCalled();
  });

  it("explains each refusal the browser gives, and a failure that got part way", async () => {
    const f = fixture();
    const wire = (over: Record<string, unknown>): ActOutcome => ({ source: "wire", result: { v: 1, type: "result", id: "x", navGen: 0, snapGen: 1, ...over } as ResultFrame });
    f.state.respond = async () => wire({ outcome: "refused", code: "tab_not_visible" });
    expect(text(await f.call("agent_browser_click", { ref: "s1e1" }))).toContain("cannot be seen");
    f.state.respond = async () => wire({ outcome: "refused", code: "stale_ref" });
    expect(text(await f.call("agent_browser_click", { ref: "s1e1" }))).toContain("earlier view of the page");
    f.state.respond = async () => wire({ outcome: "failed", code: "cdp_error", partial: true });
    const partial = await f.call("agent_browser_fill", { ref: "s1e1", text: "x" });
    expect(partial.isError).toBe(true);
    expect(text(partial)).toContain("Part of it may have happened. Do not repeat it.");
    f.state.respond = async () => wire({ outcome: "failed", code: "cdp_error", partial: false });
    expect(text(await f.call("agent_browser_fill", { ref: "s1e1", text: "x" }))).toBe("The action failed in the person's Chrome (cdp_error). Nothing was changed on the page.");
    for (const code of ["constructor", "__proto__", "toString"]) {
      f.state.respond = async () => wire({ outcome: "failed", code, partial: false });
      expect(text(await f.call("agent_browser_click", { ref: "s1e1" }))).toBe(`The action failed in the person's Chrome (${code}). Nothing was changed on the page.`);
    }
    f.state.respond = async () => wire({ outcome: "failed", code: "frame_in_the_way", partial: false });
    expect(text(await f.call("agent_browser_scroll", { dy: 100 }))).toContain("Do not click anything only to scroll.");
    f.state.respond = async () => wire({ outcome: "failed", code: "page_moved", partial: true });
    expect(text(await f.call("agent_browser_click", { ref: "s1e1" }))).toMatch(/Part of it may have happened.*The page was still moving.*then act on what the snapshot shows/);
    f.state.respond = async () => wire({ outcome: "failed", code: "page_too_far", partial: false });
    expect(text(await f.call("agent_browser_click", { ref: "s1e1" }))).toMatch(/Nothing was changed on the page\. The page is scrolled too far.*press Home or PageUp.*do not press it there/);
    f.state.respond = async () => ({ source: "server", outcome: "not_sent", reason: "look_first" });
    expect(text(await f.call("agent_browser_press", { key: "Enter" }))).toMatch(/You have not looked at this tab since the person allowed it.*Take a snapshot/);
    f.state.respond = async () => wire({ outcome: "failed", code: "page_zoomed", partial: false });
    expect(text(await f.call("agent_browser_click", { ref: "s1e1" }))).toMatch(/Nothing was changed on the page\. The page is pinched in.*zoom the page back out/);
  });

  it("answers a snapshot with the page's address, title and tree, and a status with where the tab is", async () => {
    const f = fixture();
    f.state.respond = async () => done({ url: "https://app.example.com/inbox", title: "Inbox", text: "- button \"Send\" [ref=s1e1]", truncated: true });
    const snapshot = text(await f.call("agent_browser_snapshot"));
    for (const part of ["Address: https://app.example.com/inbox", "Title: Inbox", "[ref=s1e1]", "larger than this shows"]) expect(snapshot).toContain(part);
    f.state.respond = async () => done({ url: "https://app.example.com/inbox", title: "Inbox", paused: true });
    expect(text(await f.call("agent_browser_status"))).toContain("paused");
  });

  it("logs the grant, the action, the outcome and the time, and nothing of the page or the arguments", async () => {
    const f = fixture();
    f.state.respond = async () => done({ url: "https://app.example.com/secret?token=abc", title: "Private title", text: "page words" });
    await f.call("agent_browser_snapshot");
    f.state.respond = async () => ({ source: "wire", result: { v: 1, type: "result", id: "x", navGen: 0, snapGen: 1, outcome: "dispatched", verified: true } });
    await f.call("agent_browser_fill", { ref: "s1e1", text: "typed secret" });
    expect(f.logs).toHaveLength(2);
    expect(f.logs[0]).toMatch(/^browser-device act grant=g_1 action=snapshot outcome=done ms=\d+$/u);
    expect(f.logs[1]).toMatch(/^browser-device act grant=g_1 action=fill outcome=dispatched ms=\d+$/u);
    for (const secret of ["typed secret", "token=abc", "Private title", "page words", "s1e1"]) expect(f.logs.join("\n")).not.toContain(secret);
  });

  it("holds no model slot while it waits: it knows nothing of the inference scheduler or the model drivers", () => {
    for (const file of ["runtime.ts", "link.ts", "leases.ts", "owner.ts", "guidance.ts", "link-auth.ts", "registry.ts"]) {
      const source = readFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), "utf8");
      expect(source, file).not.toMatch(/from "[^"]*(?:\/workload\/|\/drivers\/)/u);
    }
  });
});
