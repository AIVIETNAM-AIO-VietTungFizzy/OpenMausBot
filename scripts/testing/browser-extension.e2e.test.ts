// The companion extension, end to end: a real Chrome on a throwaway profile, the unpacked test build loaded through the
// debugging pipe, a synthetic site, and the server's own device host (registry, link, owner rule, runtime) over wss.
//
// macOS-local, opt-in: it opens a visible Chrome window and needs that window in front and focused, which no CI shard
// has. Run it with OMB_CCE_E2E=1 on a machine with Chrome; it is skipped everywhere else. Never against production.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DirectRequest, Turn } from "../../server/browser/extension/owner.ts";
import type { StepContext } from "../../server/browser-steps.ts";
import type { CloudLendingTurn } from "../../server/cloud-lending.ts";
import { createBrowserDevices } from "../../server/host/browser-devices.ts";
import { personKey } from "../../server/person-key.ts";
import { createUpgrades } from "../../server/routes/upgrades.ts";
import { noteSendingSession } from "../../server/sending-sessions.ts";
import { inTypedSend } from "../../server/typed-send-scope.ts";
import { noteTypedSend } from "../../server/typed-sends.ts";
import { findChrome } from "../../server/testing/chrome-pipe.ts";
import { launchCceChrome, type CceChrome } from "./fixtures/cce-chrome.ts";
import { startCceSite, type CceSite } from "./fixtures/cce-site.ts";

const chromeBinary = findChrome();
const enabled = process.env.OMB_CCE_E2E === "1" && process.platform === "darwin" && chromeBinary !== null;
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EVIDENCE = process.env.OMB_CCE_EVIDENCE;
// OTHER_HOST is another origin of the allowed site's own site, which Chrome keeps in the page's process; FAR_HOST is
// another site, which Chrome puts in a process of its own. Real third-party frames are of the second kind.
const SERVER_HOST = "omb-dev.test", APP_HOST = "app.cce-site.test", OTHER_HOST = "other.cce-site.test", FAR_HOST = "frames.cce-elsewhere.test";

type Answer = { isError?: true; content: Array<{ text: string }> };
type Row = { id: string; role: string; threadId: string; sendId?: string; text?: string; sender?: { id?: string } };
const SESSION = { id: "sess-e2e-owner", scopes: ["admin", "client"] as Array<"admin" | "client">, label: "E2E owner" };

describe.skipIf(!enabled)("the companion extension in a real Chrome", () => {
  let site: CceSite, chrome: CceChrome, server: Server, devices: ReturnType<typeof createBrowserDevices>;
  let dir = "", appOrigin = "", otherOrigin = "", serverUrl = "", tab = "", tabId = 0;
  const facts: Record<string, unknown> = {};
  const rows: Row[] = [];
  const lineListeners = new Set<(threadId: string, line: Row | null, what: "stored" | "changed" | "deleted") => void>();
  const state = { request: undefined as DirectRequest | undefined, threadId: `t-${randomUUID()}`, generation: "gen-1", sessions: [SESSION] };
  const cfg = { browserEngine: { extension: { enabled: true, allowedExtensionIds: [] as string[], profiles: ["mine"] } } };

  const worker = <T>(expression: string) => chrome.worker<T>(expression);
  const ask = <T = { ok: boolean; error?: string; grantId?: string }>(message: Record<string, unknown>) => worker<T>(`__cceTest.ask(${JSON.stringify(message)})`);
  const text = (answer: Answer) => answer.content[0]!.text;
  const turn = (): Turn => ({ botId: "bot-a", threadId: state.threadId, generation: state.generation });

  /** A line the person typed from the enrolling session, made the conversation's live request. */
  function asks(threadId = state.threadId): void {
    state.threadId = threadId;
    // What the send route and the store do for a line a signed-in session typed.
    const row: Row = { id: `m-${randomUUID()}`, role: "user", threadId, sendId: randomUUID(), text: "do it", sender: { id: personKey(SESSION) } };
    noteTypedSend(threadId, row.sendId!, row.text!);
    noteSendingSession(threadId, row.sendId!, SESSION.id);
    inTypedSend({ session: SESSION.id, threadId, sendId: row.sendId!, text: row.text! }, () => {
      rows.push(row);
      for (const listener of lineListeners) listener(threadId, row, "stored");
    });
    state.request = { messageId: row.id, lines: [row.id], generations: new Set([state.generation]), origin: { kind: "user" } };
  }
  /** `front: false` leaves the windows as they are, for the cases that are about a tab that is not in front. */
  const call = async (name: string, args: Record<string, unknown> = {}, { front = true } = {}): Promise<Answer> => {
    // Whatever else is in use on this machine may take the front between two steps; the person keeping the tab in front is
    // what the feature asks of them, so the test does it for them.
    const ctx: StepContext = { ...turn(), botName: "A", turnId: () => null, record: false };
    const once = async () => await devices.runtime.agentRpc({ session: "s", profileId: "mine" }, "tools/call", { name, arguments: args }, undefined, ctx) as Answer;
    if (!front || !tab) return once();
    // A refusal for not being in front means nothing reached the page, so asking again is safe.
    for (let attempt = 0; ; attempt++) {
      await chrome.activate(tab).catch(() => undefined);
      const answer = await once();
      if (attempt >= 100 || !/not in front|does not have the focus|cannot be seen/u.test(text(answer))) return answer;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };
  const refFor = (snapshot: string, label: string) => {
    const match = new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"[^\\n]*\\[ref=(s\\d+e\\d+)\\]`, "u").exec(snapshot);
    if (!match) throw new Error(`no ref for ${label} in:\n${snapshot}`);
    return match[1]!;
  };
  const snapshot = async () => { const answer = await call("agent_browser_snapshot"); expect(answer.isError, text(answer)).toBeUndefined(); return text(answer); };
  /** Usable in hooks too, where expect.poll is not. */
  async function eventually(what: string, holds: () => boolean, timeoutMs: number): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (!holds()) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const online = () => eventually("the browser to connect", () => devices.summary().devicesOnline === 1, 20_000);
  const grants = () => devices.registry.listAll().flatMap((device) => devices.hub.grantsOf(device.id, "bot-a"));
  const granted = () => eventually("the grant to reach the server", () => grants().length === 1, 10_000);
  /** An act has left the server for the browser and is not answered yet. */
  const onItsWay = () => eventually("the act to be sent", () => grants().some((grant) => devices.hub.inFlight(grant.key)), 20_000);
  const attachedTabs = async () => (await worker<Array<{ attached: boolean; type: string }>>("chrome.debugger.getTargets()")).filter((target) => target.attached && target.type === "page").length;
  async function allow(targetUrl = `${appOrigin}/`): Promise<{ ok: boolean; error?: string }> {
    tabId = (await worker<number | null>(`__cceTest.tabFor(${JSON.stringify(targetUrl)})`)) ?? 0;
    return ask({ kind: "allow", tabId, botId: "bot-a", minutes: 30 });
  }
  /** A fresh page of the fixture in front, allowed for the bot, in a new conversation. */
  async function fresh(path = "/"): Promise<void> {
    await ask({ kind: "stop" });
    if (tab) await chrome.closeTab(tab).catch(() => undefined);
    site.reset();
    tab = await chrome.open(`${appOrigin}${path}`);
    expect(await allow(`${appOrigin}${path}`)).toMatchObject({ ok: true });
    await granted();
    state.generation = `gen-${randomUUID()}`;
    asks(`t-${randomUUID()}`);
  }

  /** The server's device host on its https address: a run of the server. Started again on the same port, it is another run. */
  async function startHost(key: Buffer, cert: Buffer, port: number): Promise<void> {
    const upgrades = createUpgrades();
    const handle = async (_req: unknown, res: { writeHead(status: number): { end(): void } }) => { res.writeHead(404).end(); };
    server = createHttpsServer({ key, cert }, (req, res) => void handle(req, res));
    upgrades.attach(server as never, handle as never);
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    serverUrl = `https://${SERVER_HOST}:${(server.address() as AddressInfo).port}`;

    devices = createBrowserDevices({
      cfg, selfHosted: true, dataDir: dir, environmentId: "srv-e2e", publicUrl: () => serverUrl,
      sessions: { list: () => state.sessions, isLive: (id) => state.sessions.some((session) => session.id === id), onSessionRevoked: () => () => {} },
      bots: () => [{ id: "bot-a", name: "Fixture bot", browserProfile: "mine" }],
      extensionBot: (bot) => bot.browserProfile === "mine",
      active: (asked) => asked.generation === state.generation,
      lendingTurn: (asked): CloudLendingTurn => ({ request: state.request as CloudLendingTurn["request"], generation: asked.generation, thread: rows.filter((row) => row.threadId === asked.threadId), starters: [], reportsFromOthers: false, botOpened: false,
        ownerPerson: () => false, cardAnswerer: () => undefined, routineRun: () => null }),
      request: (threadId) => (threadId === state.threadId ? state.request : undefined),
      room: () => false, openedBy: () => undefined, threadTitle: () => "E2E conversation", 
      onLine: (listener) => { lineListeners.add(listener); return () => { lineListeners.delete(listener); }; }, log: () => {},
    });
    devices.routes(upgrades);
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "omb-cce-e2e-"));
    execFileSync(process.execPath, [join(ROOT, "extension", "build.mjs"), "--test"], { stdio: "ignore" });
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1",
      "-subj", `/CN=${SERVER_HOST}`, "-addext", `subjectAltName=DNS:${SERVER_HOST}`], { stdio: "ignore" });
    const cert = readFileSync(join(dir, "cert.pem"));
    const spki = createHash("sha256").update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");

    site = await startCceSite({ app: APP_HOST, other: OTHER_HOST, far: FAR_HOST });
    appOrigin = `http://${APP_HOST}:${site.port}`;
    otherOrigin = `http://${OTHER_HOST}:${site.port}`;

    await startHost(readFileSync(join(dir, "key.pem")), cert, 0);

    chrome = await launchCceChrome(chromeBinary!, join(ROOT, "extension", "dist-test"), [
      `--ignore-certificate-errors-spki-list=${spki}`,
      `--host-resolver-rules=MAP ${SERVER_HOST} 127.0.0.1, MAP ${APP_HOST} 127.0.0.1, MAP ${OTHER_HOST} 127.0.0.1, MAP ${FAR_HOST} 127.0.0.1`,
    ]);
    cfg.browserEngine.extension.allowedExtensionIds = [chrome.extensionId];
    facts.extensionId = chrome.extensionId;
    facts.chrome = (await chrome.send<{ product: string }>("Browser.getVersion")).product;

    // The worker is reachable a moment before it has finished starting.
    for (let tries = 0; !(await worker<boolean>("typeof __cceTest === 'object'").catch(() => false)); tries += 1) {
      if (tries > 100) throw new Error("the extension's worker never finished starting");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const { code } = devices.registry.openPairing({ sessionId: SESSION.id, principal: personKey(SESSION) });
    expect(await ask({ kind: "pair", serverUrl, code, label: "E2E Chrome" })).toEqual({ ok: true });
    await online();
    expect(await ask({ kind: "approve", origin: appOrigin })).toMatchObject({ ok: true });
  }, 120_000);

  afterAll(async () => {
    if (EVIDENCE) { mkdirSync(EVIDENCE, { recursive: true }); writeFileSync(join(EVIDENCE, "e2e-facts.json"), `${JSON.stringify(facts, null, 2)}\n`); }
    await chrome?.close();
    devices?.stop();
    await new Promise<void>((resolve) => { if (!server) return resolve(); server.closeAllConnections(); server.close(() => resolve()); });
    await site?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("has the fixed extension id and no test hooks in the build people install", () => {
    expect(chrome.extensionId).toBe(readFileSync(join(ROOT, "extension", "EXTENSION_ID"), "utf8").trim());
    const production = join(ROOT, "extension", "dist", "sw.js");
    if (existsSync(production)) for (const marker of ["__cceTest", "CCE_TEST", "eval(", "new Function"]) expect(readFileSync(production, "utf8")).not.toContain(marker);
  });

  it("can see a tab's address before attaching, and its activity and focus without the tabs permission", async () => {
    tab = await chrome.open(`${appOrigin}/`);
    tabId = (await worker<number | null>(`__cceTest.tabFor(${JSON.stringify(`${appOrigin}/`)})`)) ?? 0;
    expect(tabId).toBeGreaterThan(0);
    type Probe = { targets: Array<{ tabId?: number; url: string; attached: boolean; type: string }>; tab: { active?: boolean; windowId?: number; url?: string }; window: { focused?: boolean } };
    let probe = await worker<Probe>(`__cceTest.probe(${tabId})`);
    // The window takes the focus a moment after it is brought forward.
    for (let attempt = 0; attempt < 50 && probe.window.focused !== true; attempt++) {
      await chrome.activate(tab);
      await new Promise((resolve) => setTimeout(resolve, 100));
      probe = await worker<Probe>(`__cceTest.probe(${tabId})`);
    }
    const target = probe.targets.find((candidate) => candidate.tabId === tabId);
    facts.preAttach = { url: target?.url, attached: target?.attached, tabActive: probe.tab.active, tabUrlVisible: probe.tab.url !== undefined, windowFocused: probe.window.focused };
    expect(target).toMatchObject({ url: `${appOrigin}/`, attached: false, type: "page" });
    expect(probe.tab.active).toBe(true);
    expect(typeof probe.tab.windowId).toBe("number");
    expect(probe.window.focused).toBe(true);
  });

  it("refuses to allow a browser page, a private-network page and a site the person did not approve, without attaching", async () => {
    const internal = await chrome.open("chrome://version/");
    tabId = (await worker<number | null>("__cceTest.tabFor('chrome://version')")) ?? 0;
    expect(await ask({ kind: "allow", tabId, botId: "bot-a" })).toMatchObject({ ok: false });
    await chrome.closeTab(internal);
    const local = await chrome.open(`http://127.0.0.1:${site.port}/`);
    tabId = (await worker<number | null>(`__cceTest.tabFor('http://127.0.0.1:${site.port}/')`)) ?? 0;
    expect(await ask({ kind: "allow", tabId, botId: "bot-a" })).toMatchObject({ ok: false });
    await chrome.closeTab(local);
    const unapproved = await chrome.open(`${otherOrigin}/secret`);
    tabId = (await worker<number | null>(`__cceTest.tabFor(${JSON.stringify(`${otherOrigin}/secret`)})`)) ?? 0;
    const refused = await ask({ kind: "allow", tabId, botId: "bot-a" });
    expect(refused).toMatchObject({ ok: false });
    expect(refused.error).toContain("approved list");
    await chrome.closeTab(unapproved);
    expect(await attachedTabs()).toBe(0);
    expect(grants()).toEqual([]);
    expect((await ask({ kind: "approve", origin: "http://192.168.1.1" })).ok).toBe(false);
  });

  it("refuses a turn with no allowed tab, and a turn the enrolling session did not ask", async () => {
    asks();
    expect(text(await call("agent_browser_snapshot"))).toContain("has not allowed a tab");
    state.request = { messageId: "m-nobody", lines: ["m-nobody"], generations: new Set([state.generation]), origin: { kind: "user" } };
    expect(text(await call("agent_browser_snapshot"))).toContain("Only a conversation the person who paired the browser writes");
  });

  it("reads, fills, clicks and navigates the allowed tab, and the site receives exactly one send", async () => {
    await fresh();
    const first = await snapshot();
    expect(first).toContain(`Address: ${appOrigin}/`);
    expect(first).toContain("Inside the same site");
    expect(first).toContain("[not readable: other site]");
    expect(first).not.toContain("SECRET-OTHER-SITE");
    expect(first).not.toContain("hunter2");
    expect(first).toMatch(/textbox "Password"[^\n]*\[value=••••\]/u);
    const read = await call("agent_browser_read");
    expect(text(read)).not.toContain("SECRET-OTHER-SITE");
    expect(text(read)).not.toContain("hunter2");

    const filled = await call("agent_browser_fill", { ref: refFor(first, "Name"), text: "Ada" });
    expect(text(filled)).toContain("reacted as expected");
    const locked = await call("agent_browser_fill", { ref: refFor(first, "Locked"), text: "changed" });
    expect(text(locked)).toContain("NOT seen");
    facts.verified = { accepted: text(filled), rejected: text(locked) };

    const clicked = await call("agent_browser_click", { ref: refFor(first, "Send") });
    expect(clicked.isError, text(clicked)).toBeUndefined();
    expect(text(clicked)).toContain("Dispatched is not proof");
    await expect.poll(() => site.records.sends, { timeout: 5_000 }).toEqual([{ name: "Ada" }]);
    expect(await snapshot()).toContain("sent");

    expect((await call("agent_browser_navigate", { url: `${otherOrigin}/elsewhere` })).isError).toBe(true);
    expect((await call("agent_browser_navigate", { url: `${appOrigin}/next` })).isError).toBeUndefined();
    await expect.poll(async () => text(await call("agent_browser_status")), { timeout: 5_000 }).toContain("/next");
    expect(site.records.sends).toHaveLength(1);
    expect(site.records.visits.filter((visit) => visit.startsWith(OTHER_HOST) && visit.endsWith("/elsewhere"))).toEqual([]);
  });

  it("gives the tab to the conversation that used it first, and to no other", async () => {
    await fresh();
    await snapshot();
    const first = state.threadId;
    asks(`t-${randomUUID()}`);
    expect(text(await call("agent_browser_snapshot"))).toContain("has not allowed a tab");
    asks(first);
    await snapshot();
  });

  it("refuses a ref once the page it named has changed: a renamed element, an in-page view, a newer snapshot, a navigation", async () => {
    await fresh();
    let seen = await snapshot();
    const send = refFor(seen, "Send");
    expect((await call("agent_browser_click", { ref: refFor(seen, "Swap the button") })).isError).toBeUndefined();
    await expect.poll(async () => text(await call("agent_browser_read")), { timeout: 5_000 }).toContain("swapped");
    const renamed = await call("agent_browser_click", { ref: send });
    expect(text(renamed)).toContain("earlier view of the page");
    expect(site.records).toMatchObject({ sends: [], deletes: 0 });

    seen = await snapshot();
    const older = refFor(seen, "Swap the button");
    await snapshot();
    expect(text(await call("agent_browser_click", { ref: older }))).toContain("earlier view of the page");

    seen = await snapshot();
    expect((await call("agent_browser_click", { ref: refFor(seen, "Open in-page view") })).isError).toBeUndefined();
    await expect.poll(async () => text(await call("agent_browser_status")), { timeout: 5_000 }).toContain("/view/1");
    expect(text(await call("agent_browser_click", { ref: refFor(seen, "Swap the button") }))).toContain("earlier view of the page");

    seen = await snapshot();
    expect((await call("agent_browser_click", { ref: refFor(seen, "Next page") })).isError).toBeUndefined();
    await expect.poll(async () => text(await call("agent_browser_status")), { timeout: 5_000 }).toContain("/next");
    expect(text(await call("agent_browser_click", { ref: refFor(seen, "Swap the button") }))).toContain("earlier view of the page");
    expect(site.records).toMatchObject({ sends: [], deletes: 0 });
  });

  it("types only where the keyboard focus is in the allowed site: not into another site's frame, in the open or hidden in a shadow tree", async () => {
    await fresh();
    for (const [button, focus] of [
      ["Focus the other frame", "focus: other"], ["Focus the far frame", "focus: far"], ["Focus the hidden frame", "focus: box"],
      // The far frame's own window takes the focus, from a frame of the allowed site and from a field of the page.
      ["Focus the same-site frame, which hands the focus on", "handed on: taken"], ["Focus the name, then let the far frame take the focus", "stolen: taken"],
    ] as const) {
      const seen = await snapshot();
      expect((await call("agent_browser_click", { ref: refFor(seen, button) })).isError).toBeUndefined();
      await expect.poll(async () => text(await call("agent_browser_read")), { timeout: 5_000 }).toContain(focus);
      for (const [name, args] of [["agent_browser_type", { text: "TYPED-BY-THE-BOT" }], ["agent_browser_press", { key: "Enter" }]] as const) {
        const refused = await call(name, args);
        expect(refused.isError, `${button}: ${text(refused)}`).toBe(true);
        expect(text(refused)).toMatch(/belongs to another site|What has the focus in the page is not a field/);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(site.records.typed).toEqual([]);

    // Another site's frame is asked to take the focus by its own script. Whether Chrome lets it is Chrome's to say;
    // either way nothing the bot types reaches it.
    const asked = await snapshot();
    expect((await call("agent_browser_click", { ref: refFor(asked, "Focus the name, then ask the far frame to take the focus itself") })).isError).toBeUndefined();
    let after = "";
    await expect.poll(async () => (after = text(await call("agent_browser_read"))), { timeout: 5_000 }).toContain("asked: focus is on ");
    const tookIt = after.includes("asked: focus is on far");
    const typedThen = await call("agent_browser_type", { text: "TYPED-AFTER-SELF-FOCUS" });
    if (tookIt) expect(text(typedThen)).toContain("belongs to another site");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(site.records.typed.filter((entry) => entry.host !== APP_HOST)).toEqual([]);
    facts.selfFocus = { farFrameTookTheFocusByItself: tookIt, typingThen: typedThen.isError ? "refused" : "typed into the allowed site's own field" };
    site.records.typed.length = 0;

    // A frame of the allowed site is typed into.
    const seen = await snapshot();
    expect((await call("agent_browser_click", { ref: refFor(seen, "Focus the same-site frame") })).isError).toBeUndefined();
    await expect.poll(async () => text(await call("agent_browser_read")), { timeout: 5_000 }).toContain("focus: same");
    const typed = await call("agent_browser_type", { text: "hello" });
    expect(typed.isError, text(typed)).toBeUndefined();
    await expect.poll(() => site.records.typed, { timeout: 5_000 }).toContainEqual({ host: APP_HOST, text: "hello" });
    expect(site.records.typed.filter((entry) => entry.host !== APP_HOST)).toEqual([]);
    // The far site's frames really are in a process of their own, as third-party frames are.
    const frames = (await chrome.send<{ targetInfos: Array<{ type: string; url: string }> }>("Target.getTargets")).targetInfos.filter((target) => target.type === "iframe").map((target) => new URL(target.url).hostname);
    expect(frames).toContain(FAR_HOST);
    expect(frames).not.toContain(OTHER_HOST);
    facts.frames = { outOfProcess: [...new Set(frames)] };
    facts.focus = { refusedInSameSiteOtherOriginFrame: true, refusedInOtherSiteFrame: true, refusedInClosedShadowFrame: true, refusedWhenAFrameTakesTheFocusItself: true, typedInSameSiteFrame: true };
  }, 60_000);

  it("presses punctuation as a character, with or without Shift", async () => {
    await fresh();
    const seen = await snapshot();
    expect((await call("agent_browser_fill", { ref: refFor(seen, "Name"), text: "Ada" })).isError).toBeUndefined();
    for (const press of [{ key: "-", modifiers: ["Shift"] }, { key: "." }, { key: "7" }]) {
      const pressed = await call("agent_browser_press", press);
      expect(pressed.isError, text(pressed)).toBeUndefined();
    }
    await expect.poll(async () => text(await call("agent_browser_snapshot")), { timeout: 5_000 }).toContain('[value="Ada-.7"]');
  });

  it("does not click through something that covers the element, from the same site or another, on a page scrolled or not", async () => {
    for (const path of ["/?overlay=1", "/?overlay=far", "/?overlay=1&tall=1", "/?overlay=far&tall=1"]) {
      await fresh(path);
      const seen = await snapshot();
      const covered = await call("agent_browser_click", { ref: refFor(seen, "Send") });
      expect(text(covered), path).toContain("covers that element");
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(site.records.sends, path).toEqual([]);
    }
  }, 120_000);

  it("clicks and fills what it names on a page that has to be scrolled to reach it", async () => {
    await fresh("/?tall=1");
    const seen = await snapshot();
    const filled = await call("agent_browser_fill", { ref: refFor(seen, "Name"), text: "Ada" });
    expect(filled.isError, text(filled)).toBeUndefined();
    const clicked = await call("agent_browser_click", { ref: refFor(seen, "Send") });
    expect(clicked.isError, text(clicked)).toBeUndefined();
    await expect.poll(() => site.records.sends, { timeout: 5_000 }).toEqual([{ name: "Ada" }]);
    facts.scrolled = { clickedAfterScrolling: true };
  });

  it("clicks and scrolls on a page shown larger than usual, where it is scrolled by fractions of a pixel", async () => {
    await fresh("/?tall=1");
    await worker(`chrome.tabs.setZoom(${tabId}, 1.1)`);
    type View = { seenY: number; offsetY: number; scale: number; laidOutY: number };
    const view = () => worker<View>(`chrome.debugger.sendCommand({ tabId: ${tabId} }, "Page.getLayoutMetrics").then((m) => ({ seenY: m.cssVisualViewport.pageY, offsetY: m.cssVisualViewport.offsetY, scale: m.cssVisualViewport.scale, laidOutY: m.cssLayoutViewport.pageY }))`);
    // A wheel turn moves the page a moment later; a click sent while it still moves is refused as covered. A bot is
    // never that fast, so the test waits for the page to come to rest.
    const atRest = async (): Promise<View> => {
      for (let last = await view(), tries = 0; ; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const now = await view();
        if (now.seenY === last.seenY && tries > 0 || tries > 20) return now;
        last = now;
      }
    };
    try {
      await snapshot();
      const views: View[] = [];
      for (const dy of [137, 53, 211]) {
        const scrolled = await call("agent_browser_scroll", { dy });
        expect(scrolled.isError, text(scrolled)).toBeUndefined();
        views.push(await atRest());
      }
      expect(views.some((at) => !Number.isInteger(at.seenY)), JSON.stringify(views)).toBe(true);
      const clicked = await call("agent_browser_click", { ref: refFor(await snapshot(), "Send") });
      expect(clicked.isError, text(clicked)).toBeUndefined();
      await expect.poll(() => site.records.sends.length, { timeout: 5_000 }).toBe(1);
      facts.zoomed = { zoom: 1.1, viewAtRestAfterEachWheel: views };
    } finally {
      await worker(`chrome.tabs.setZoom(${tabId}, 1)`);
    }
  }, 60_000);

  it("clicks the very point it tested on a page scrolled by a fraction of a pixel, down to an element one pixel high", async () => {
    type View = { seenY: number; laidOutY: number };
    const view = () => worker<View>(`chrome.debugger.sendCommand({ tabId: ${tabId} }, "Page.getLayoutMetrics").then((m) => ({ seenY: m.cssVisualViewport.pageY, laidOutY: m.cssLayoutViewport.pageY }))`);
    const seenAt: Array<View & { zoom: number }> = [];
    await fresh("/?tall=1&rows=1");
    try {
      for (const zoom of [1, 1.1, 1.25]) {
        await worker(`chrome.tabs.setZoom(${tabId}, ${zoom})`);
        await new Promise((resolve) => setTimeout(resolve, 700));
        seenAt.push({ zoom, ...(await view()) });
        for (const row of [2, 11, 21]) {
          const clicked = await call("agent_browser_click", { ref: refFor(await snapshot(), `Row ${row}`) });
          expect(clicked.isError, `zoom ${zoom} row ${row}: ${text(clicked)}`).toBeUndefined();
          await expect.poll(async () => text(await call("agent_browser_snapshot")), { timeout: 5_000 }).toContain(`row clicked: ${row}`);
        }
      }
      // On at least one of these the page really was scrolled by a fraction of a pixel.
      expect(seenAt.some((at) => !Number.isInteger(at.seenY)), JSON.stringify(seenAt)).toBe(true);
      facts.fractionalScroll = { viewAt: seenAt, rowsClicked: [2, 11, 21] };
    } finally {
      await worker(`chrome.tabs.setZoom(${tabId}, 1)`);
    }
  }, 120_000);

  it("acts only while the tab is in front, and still reads when it is not", async () => {
    await fresh();
    const seen = await snapshot();
    const other = await chrome.open(`${appOrigin}/next`);
    const hidden = await call("agent_browser_click", { ref: refFor(seen, "Send") }, { front: false });
    expect(text(hidden)).toContain("cannot be seen");
    expect((await call("agent_browser_type", { text: "x" }, { front: false })).isError).toBe(true);
    expect((await call("agent_browser_read", {}, { front: false })).isError).toBeUndefined();
    expect(site.records.sends).toEqual([]);
    await chrome.closeTab(other);
    await chrome.activate(tab);
    // Back in front, it acts again. On a desktop in use the window can take a while to get the focus back.
    await expect.poll(async () => { const again = await call("agent_browser_click", { ref: refFor(await snapshot(), "Send") }); return again.isError ? text(again) : "clicked"; }, { timeout: 30_000 }).toBe("clicked");
    await expect.poll(() => site.records.sends.length, { timeout: 5_000 }).toBe(1);
  }, 60_000);

  it("acts in a visible window that does not have the keyboard focus, never takes that focus, and stops when the tab is covered or minimized", async () => {
    await fresh("/?tall=1");
    type Win = { id: number; focused: boolean; left: number; top: number; width: number; height: number; state: string };
    const targetWindow = await worker<number>(`chrome.tabs.get(${tabId}).then((t) => t.windowId)`);
    await worker(`chrome.windows.update(${targetWindow}, { state: "normal", left: 0, top: 30, width: 760, height: 820 })`);
    // The person's own window, beside it, holding the keyboard focus.
    const chat = await worker<Win>(`chrome.windows.create({ url: ${JSON.stringify(`${appOrigin}/next`)}, left: 780, top: 30, width: 600, height: 820, focused: true })`);
    const focusedWindow = () => worker<number>("chrome.windows.getLastFocused().then((w) => w.id)");
    // macOS may not hand a newly created window the focus while another app is in front; the harness (not the bot) asks again.
    await expect.poll(async () => { await worker(`chrome.windows.update(${chat.id}, { focused: true })`); return focusedWindow(); }, { timeout: 10_000 }).toBe(chat.id);
    // The person's page, read over the harness's own session: no debugger of the extension's, no emulation.
    const chatTarget = (await chrome.send<{ targetInfos: Array<{ targetId: string; type: string; url: string }> }>("Target.getTargets")).targetInfos.find((t) => t.type === "page" && t.url.endsWith("/next"))!;
    const { sessionId: chatSession } = await chrome.send<{ sessionId: string }>("Target.attachToTarget", { targetId: chatTarget.targetId, flatten: true });
    await chrome.send("Runtime.evaluate", { expression: "window.__blurs = 0; addEventListener('blur', () => { window.__blurs++; }); true" }, chatSession);
    const keptFocus = async (what: string) => {
      expect(await focusedWindow(), what).toBe(chat.id);
      expect(await worker<boolean>(`chrome.windows.get(${chat.id}).then((w) => w.focused)`), what).toBe(true);
      const { result } = await chrome.send<{ result: { value: { focus: boolean; blurs: number } } }>("Runtime.evaluate", { expression: "({ focus: document.hasFocus(), blurs: window.__blurs })", returnByValue: true }, chatSession);
      expect(result.value, what).toEqual({ focus: true, blurs: 0 });
    };
    try {
      // The bot looks without the harness bringing its tab forward.
      const looked = await call("agent_browser_snapshot", {}, { front: false });
      expect(looked.isError, text(looked)).toBeUndefined();
      const look = text(looked);
      await keptFocus("snapshot");
      const act = async (name: string, args: Record<string, unknown>) => {
        const answer = await call(name, args, { front: false });
        expect(answer.isError, `${name}: ${text(answer)}`).toBeUndefined();
        await keptFocus(name);
      };
      await act("agent_browser_fill", { ref: refFor(look, "Name"), text: "Ada" });
      await act("agent_browser_type", { text: " Lovelace" });
      await act("agent_browser_press", { key: "Enter" });
      await act("agent_browser_click", { ref: refFor(look, "Send") });
      await expect.poll(() => site.records.sends, { timeout: 5_000 }).toEqual([{ name: "Ada Lovelace" }]);
      await act("agent_browser_scroll", { dy: 400 });
      // A page that asks for the window from the bot's click does not get it.
      await act("agent_browser_click", { ref: refFor(look, "Ask for the window focus") });
      await new Promise((resolve) => setTimeout(resolve, 800));
      await keptFocus("after the page asked for the window");
      expect(text(await call("agent_browser_read", {}, { front: false }))).toContain("asked for the window");

      // Covered completely by the person's window: the page is hidden and nothing more is sent.
      const bounds = await worker<Win>(`chrome.windows.get(${targetWindow})`);
      await worker(`chrome.windows.update(${chat.id}, { left: ${bounds.left - 10}, top: ${Math.max(0, bounds.top - 10)}, width: ${bounds.width + 20}, height: ${bounds.height + 20}, focused: true })`);
      // Chrome reports a covered page hidden about 1 s later (Chrome 158, macOS); an act in that gap still lands. The
      // harness waits for the page to say so, over its own session, then the act is refused.
      const { sessionId: pageSession } = await chrome.send<{ sessionId: string }>("Target.attachToTarget", { targetId: tab, flatten: true });
      const hidden = async () => (await chrome.send<{ result: { value: string } }>("Runtime.evaluate", { expression: "document.visibilityState", returnByValue: true }, pageSession)).result.value === "hidden";
      await expect.poll(hidden, { timeout: 10_000 }).toBe(true);
      expect(text(await call("agent_browser_click", { ref: refFor(look, "Send") }, { front: false }))).toContain("cannot be seen");
      // Minimized: the same.
      await worker(`chrome.windows.update(${chat.id}, { left: 780, top: 30, width: 600, height: 820, focused: true })`);
      await expect.poll(hidden, { timeout: 10_000 }).toBe(false);
      await worker(`chrome.windows.update(${targetWindow}, { state: "minimized" })`);
      expect(text(await call("agent_browser_click", { ref: refFor(look, "Send") }, { front: false }))).toContain("cannot be seen");
      await chrome.send("Target.detachFromTarget", { sessionId: pageSession }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(site.records.sends).toEqual([{ name: "Ada Lovelace" }]);
      facts.unfocusedWindow = { actedWithChatFocused: ["fill", "type", "press", "click", "scroll"], pageAskedForWindow: "refused by Chrome", coveredRefused: true, minimizedRefused: true };
    } finally {
      await worker(`chrome.windows.update(${targetWindow}, { state: "normal" })`).catch(() => undefined);
      await worker(`chrome.windows.remove(${chat.id})`).catch(() => undefined);
      await chrome.activate(tab).catch(() => undefined);
    }
  }, 90_000);

  it("pauses when the tab leaves the allowed site, and resumes only by the person, back on it", async () => {
    await fresh();
    const seen = await snapshot();
    const left = await call("agent_browser_click", { ref: refFor(seen, "Leave for another site") });
    expect(left.isError, text(left)).toBeUndefined();
    await expect.poll(async () => text(await call("agent_browser_snapshot")), { timeout: 8_000 }).toContain("paused");
    expect(text(await call("agent_browser_read"))).not.toContain("SECRET-OTHER-SITE");
    const grantId = grants()[0]!.grantId;
    expect(await ask({ kind: "resume", grantId })).toMatchObject({ ok: false });
  });

  it("calls a lost reply unknown, sends nothing twice, and holds writes until the browser reports and a new snapshot exists", async () => {
    await fresh();
    const seen = await snapshot();
    const deviceId = devices.registry.listAll()[0]!.id;
    const lost = call("agent_browser_click", { ref: refFor(seen, "Send") });
    await onItsWay();
    devices.hub.close(deviceId, 4408);
    const outcome = await lost;
    expect(outcome.isError).toBe(true);
    expect(text(outcome)).toContain("may or may not have happened");
    await online();
    await granted();
    asks(state.threadId);
    const held = await call("agent_browser_type", { text: "again" });
    expect(text(held)).toContain("may or may not have happened");
    expect(site.records.sends.length).toBeLessThanOrEqual(1);
    const sendsAfterLoss = site.records.sends.length;
    await expect.poll(async () => text(await call("agent_browser_snapshot")), { timeout: 15_000 }).toContain("allowed again");
    facts.reconciled = { sendsAfterLoss };
    // Writes are no longer held. Typing with no field focused is refused on the spot (activation-free input).
    const after = await call("agent_browser_type", { text: "now" });
    expect(text(after)).not.toContain("may or may not have happened");
    expect(site.records.sends.length).toBe(sendsAfterLoss);
  }, 60_000);

  it("waits until the person's own click has lapsed before acting, so the page cannot spend it on a new tab, and refuses a new-tab link", async () => {
    await fresh();
    const seen = await snapshot();
    const { sessionId } = await chrome.send<{ sessionId: string }>("Target.attachToTarget", { targetId: tab, flatten: true });
    try {
      // The person clicks the page: a trusted click over the harness's own session, not the extension's.
      for (const type of ["mousePressed", "mouseReleased"]) await chrome.send("Input.dispatchMouseEvent", { type, x: 5, y: 5, button: "left", clickCount: 1 }, sessionId);
      expect((await chrome.send<{ result: { value: boolean } }>("Runtime.evaluate", { expression: "navigator.userActivation.isActive", returnByValue: true }, sessionId)).result.value).toBe(true);
      const tabsBefore = (await worker<unknown[]>("chrome.tabs.query({})")).length;
      const started = Date.now();
      const answer = await call("agent_browser_click", { ref: refFor(seen, "Open a new tab") });
      const waited = Date.now() - started;
      expect(answer.isError, text(answer)).toBeUndefined();
      expect(waited).toBeGreaterThan(2_500);
      await expect.poll(async () => text(await call("agent_browser_read")), { timeout: 5_000 }).toContain("no new tab");
      expect((await worker<unknown[]>("chrome.tabs.query({})")).length).toBe(tabsBefore);
      expect(grants()).toHaveLength(1);
      // A link that opens a new tab is refused outright, not clicked into nothing.
      const link = await call("agent_browser_click", { ref: refFor(await snapshot(), "Open the next page in a new tab") });
      expect(text(link)).toContain("opens a new tab");
      // Also when what is hit sits in a shadow tree inside the link, and for a button that submits its form to a new tab.
      const now = await snapshot();
      for (const name of ["Open via a shadow icon", "Send by its label"]) expect(text(await call("agent_browser_click", { ref: refFor(now, name) })), name).toContain("opens a new tab");
      expect((await worker<unknown[]>("chrome.tabs.query({})")).length).toBe(tabsBefore);
      facts.activationWait = { waitedMs: waited, newTab: false, newTabLinkRefused: true };
    } finally {
      await chrome.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }
  }, 60_000);

  it("stops at once from the browser, with the server unreachable, and stays stopped after it returns", async () => {
    await fresh();
    await snapshot();
    const deviceId = devices.registry.listAll()[0]!.id;
    devices.hub.close(deviceId, 4408);
    expect(await ask({ kind: "stop" })).toEqual({ ok: true });
    const attached = (await worker<Array<{ attached: boolean; type: string; tabId?: number }>>("chrome.debugger.getTargets()")).filter((target) => target.attached && target.type === "page");
    expect(attached).toEqual([]);
    await online();
    asks(state.threadId);
    expect(text(await call("agent_browser_click", { ref: "s1e1" }))).toContain("has not allowed a tab");
    expect(site.records.sends).toEqual([]);
  }, 60_000);

  it("ends the grant when the tab closes, and holds none after the extension's worker restarts", async () => {
    await fresh();
    await snapshot();
    await chrome.closeTab(tab);
    tab = "";
    await expect.poll(() => grants().length, { timeout: 10_000 }).toBe(0);
    facts.detaches = await worker("__cceTest.detaches");

    await fresh();
    await snapshot();
    let restarted = "not attempted";
    try {
      await chrome.send("ServiceWorker.stopAllWorkers");
      restarted = "ServiceWorker.stopAllWorkers accepted";
    } catch (error) {
      restarted = `ServiceWorker.stopAllWorkers refused: ${error instanceof Error ? error.message : String(error)}`;
    }
    facts.workerRestart = restarted;
    if (!restarted.includes("accepted")) return;
    await expect.poll(() => grants().length, { timeout: 30_000 }).toBe(0);
    await online();
    asks(state.threadId);
    expect(text(await call("agent_browser_snapshot"))).toContain("has not allowed a tab");
    const attached = (await worker<Array<{ attached: boolean; type: string }>>("chrome.debugger.getTargets()")).filter((target) => target.attached && target.type === "page");
    expect(attached).toEqual([]);
  }, 90_000);

  it("closes the link when the feature is turned off, and answers that it is off", async () => {
    await fresh();
    cfg.browserEngine.extension.enabled = false;
    await expect.poll(() => devices.summary().devicesOnline, { timeout: 5_000 }).toBe(0);
    expect(text(await call("agent_browser_snapshot"))).toContain("turned off");
    // The browser lets go of the tab too: nothing stays attached waiting for the feature to come back.
    await expect.poll(attachedTabs, { timeout: 10_000 }).toBe(0);
    expect((await ask<{ grants: unknown[]; error: string }>({ kind: "state" })).grants).toEqual([]);
    cfg.browserEngine.extension.enabled = true;
    await online();
    expect(grants()).toEqual([]);
  });

  it("after the server starts again: every tab must be allowed anew, and nothing changes its page before it is looked at", async () => {
    await fresh();
    const seen = await snapshot();
    // A write whose answer is lost: this run of the server holds further writes.
    const lost = call("agent_browser_click", { ref: refFor(seen, "Send") });
    await onItsWay();
    devices.hub.close(devices.registry.listAll()[0]!.id, 4408);
    expect(text(await lost)).toContain("may or may not have happened");

    // The server stops and starts again on the same address: its holds, kept in memory, are gone.
    const port = (server.address() as AddressInfo).port;
    devices.stop();
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    await startHost(readFileSync(join(dir, "key.pem")), readFileSync(join(dir, "cert.pem")), port);
    await eventually("the browser to reach the new run", () => devices.summary().devicesOnline === 1, 40_000);

    // The browser ends every grant it had for the earlier run and lets go of the tab.
    await expect.poll(attachedTabs, { timeout: 10_000 }).toBe(0);
    expect(grants()).toEqual([]);
    expect((await ask<{ grants: unknown[] }>({ kind: "state" })).grants).toEqual([]);
    asks(`t-${randomUUID()}`);
    expect(text(await call("agent_browser_press", { key: "Enter" }))).toContain("has not allowed a tab");

    // Allowed again by the person, and asked again: still nothing changes the page before it has been looked at.
    expect(await allow()).toMatchObject({ ok: true });
    await granted();
    state.generation = `gen-${randomUUID()}`;
    asks(`t-${randomUUID()}`);
    const sendsBefore = site.records.sends.length;
    for (const [name, args] of [["agent_browser_press", { key: "Enter" }], ["agent_browser_type", { text: "x" }], ["agent_browser_scroll", { dy: 200 }], ["agent_browser_navigate", { url: `${appOrigin}/next` }]] as const) {
      const early = await call(name, args);
      expect(early.isError, name).toBe(true);
      expect(text(early), name).toContain("You have not looked at this tab since the person allowed it");
    }
    expect(site.records.typed).toEqual([]);
    expect(site.records.visits.filter((visit) => visit.endsWith("/next"))).toEqual([]);
    const after = await snapshot();
    const clicked = await call("agent_browser_click", { ref: refFor(after, "Send") });
    expect(clicked.isError, text(clicked)).toBeUndefined();
    await expect.poll(() => site.records.sends.length, { timeout: 5_000 }).toBe(sendsBefore + 1);
    facts.serverRestart = { grantsEndedInBrowser: true, tabsLeftAttached: 0, writesBeforeALookRefused: 4, lostClickReachedThePage: sendsBefore === 1 };
  }, 120_000);
});
