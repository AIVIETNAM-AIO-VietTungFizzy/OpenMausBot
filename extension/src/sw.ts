// The companion extension's service worker: one outbound link to the person's OpenMausBot server, the tabs they allowed,
// and the debugger sessions on those tabs.
//
// Security invariants:
// - It dials only the server address the person saved, over wss, and signs only that server's challenge with a key that
//   never leaves this browser profile.
// - A tab is attached only by the person's own click in the popup, on a site they approved in the options page.
// - A fresh worker holds no grant: every debugger session an earlier worker left is detached at start.
// - Stop works with the server unreachable: it detaches here first and tells the server afterwards.
// - Every grant ends, and its tab is detached, when the server turns the feature off, when it answers as a different
//   run of itself (it no longer knows what it had asked of these tabs), and when this browser is unpaired.
import {
  HEARTBEAT_SECONDS, PAIRING_CODE_DOMAIN, PROTOCOL_VERSION, linkSigningInput, normalizePairingCode, pairSigningInput, parseServerFrame,
  type ActFrame, type ExtensionFrame, type InflightPhase, type ResultFrame, type ServerFrame,
} from "../../shared/browser-device/protocol.ts";
import { classifyUrl } from "../../shared/browser-device/scope.ts";
import { ISOLATED_WORLD, runAct, type ActionHost } from "./actions.ts";
import { linkAddress } from "./dial.ts";
import { isApproved, normalizeApproved, originOf, parseApprovedOrigin } from "./allowlist.ts";
import { GrantState, type Effect, type PageState } from "./grants.ts";
import { frameList, type TabCdp } from "./observe-cdp.ts";

const PROBE = "[document.visibilityState]";
const RECONNECT_MS = 5_000;
const PAIR_TIMEOUT_MS = 15_000;
const KEY_DB = "omb-device", KEY_STORE = "keys", KEY_ID = "device";
type Unversioned<F> = F extends unknown ? Omit<F, "v"> : never;

/** `knownServers`: origins this browser was paired with before, so a new one is confirmed as the person's own. */
type Settings = { serverUrl?: string; deviceId?: string; serverId?: string; approved?: string[]; knownServers?: string[] };
/** `frames`: the server's frames are taken one at a time, in the order they came. */
type Link = { ws: WebSocket; wsOrigin: string; open: boolean; challenged: boolean; frames: Promise<void> };
const CDP_TIMEOUT_MS = 10_000;
const MAX_CANCELLED = 256;

let settings: Settings = {};
/** Chrome tracks whether a window is covered on macOS and Windows; elsewhere a covered page still reports visible. */
let coverIsSeen = false;
let grants = new GrantState();
let link: Link | null = null;
let reconnect: ReturnType<typeof setTimeout> | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
let bots: Array<{ id: string; name: string }> = [];
let enrolledAs = "";
let lastError = "";
/** `key`: made once for this attempt, however many times the link is dialled for it. */
let pendingPair: { code: string; label: string; key: CryptoKeyPair | null; done(outcome: { ok: true } | { ok: false; error: string }): void } | null = null;
const cancelled = new Set<string>();
const mainFrames = new Map<number, string>();
let ready: Promise<void> | null = null;

const base64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
const sha256Hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

function keyStore(mode: IDBTransactionMode): Promise<IDBObjectStore> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(KEY_DB, 1);
    open.onupgradeneeded = () => { open.result.createObjectStore(KEY_STORE); };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result.transaction(KEY_STORE, mode).objectStore(KEY_STORE));
  });
}
const request = <T>(made: IDBRequest<T>) => new Promise<T>((resolve, reject) => { made.onsuccess = () => resolve(made.result); made.onerror = () => reject(made.error); });

async function deviceKey(create: boolean): Promise<CryptoKeyPair | null> {
  if (!create) return (await request((await keyStore("readonly")).get(KEY_ID) as IDBRequest<CryptoKeyPair | undefined>)) ?? null;
  // Not extractable: the private half can sign here and can never be read out, by this code or any other.
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  await request((await keyStore("readwrite")).put(pair, KEY_ID));
  return pair;
}
async function sign(pair: CryptoKeyPair, input: string): Promise<string> {
  return base64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(input)));
}

function send(frame: Unversioned<ExtensionFrame>): void {
  if (link?.ws.readyState === WebSocket.OPEN) link.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, ...frame }));
}

function journal(id: string, phase: InflightPhase): Promise<void> {
  grants.journal(id, phase);
  return chrome.storage.session.set({ journal: grants.journalEntries() }).catch(() => undefined);
}

/** A tab that does not answer (a dialog is open on it) fails the command, so an act ends and its grant is free again.
 * Chrome may still carry the command out later: `late` holds the commands given up on and not yet answered. */
function cdpFor(tabId: number): TabCdp & { late: Set<Promise<unknown>> } {
  const late = new Set<Promise<unknown>>();
  return {
    late,
    send: (method, params) => new Promise<never>((resolve, reject) => {
      const command = chrome.debugger.sendCommand({ tabId }, method, params) as Promise<never>;
      const timer = setTimeout(() => {
        const answered = command.catch(() => undefined).finally(() => late.delete(answered));
        late.add(answered);
        reject(new Error("the tab did not answer"));
      }, CDP_TIMEOUT_MS);
      command.then(resolve, reject).finally(() => clearTimeout(timer));
    }),
  };
}

async function pageState(tabId: number): Promise<PageState> {
  const cdp = cdpFor(tabId);
  const [tab, frames] = await Promise.all([chrome.tabs.get(tabId), frameList(cdp)]);
  const main = frames[0]!;
  mainFrames.set(tabId, main.frameId);
  const [{ state, focused }, world] = await Promise.all([chrome.windows.get(tab.windowId), cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: main.frameId, worldName: ISOLATED_WORLD })]);
  const { result } = await cdp.send<{ result: { value?: unknown } }>("Runtime.evaluate", { expression: PROBE, contextId: world.executionContextId, returnByValue: true });
  const [visibility] = Array.isArray(result.value) ? result.value : [];
  return {
    url: main.url, tabActive: tab.active, windowMinimized: state === "minimized", windowFocused: focused, coverIsSeen, visible: visibility === "visible",
    frames: new Map(frames.map((frame) => [frame.frameId, { loaderId: frame.loaderId, origin: frame.origin }])),
    mainFrameId: main.frameId,
  };
}

async function badge(): Promise<void> {
  const active = grants.grants();
  await chrome.action.setBadgeBackgroundColor({ color: "#b3261e" }).catch(() => undefined);
  await chrome.action.setBadgeText({ text: active.length ? "ON" : "" }).catch(() => undefined);
  await chrome.action.setTitle({ title: active.length ? "OpenMausBot: a bot may act in a tab you allowed. Click to stop." : "OpenMausBot" }).catch(() => undefined);
}

/** Does what the grant state decided. `detached`: Chrome already cut the debugger off this tab. */
async function apply(effects: readonly Effect[], detached = false): Promise<void> {
  for (const effect of effects) {
    if (effect.kind === "grant") {
      const { grantId, botId, origin, scopeOrigins, expiresAt } = effect.grant;
      send({ type: "grant", grantId, botId, origin, scopeOrigins: [...scopeOrigins], expiresAt });
    } else if (effect.kind === "grant_end") {
      mainFrames.delete(effect.tabId);
      if (!detached) await chrome.debugger.detach({ tabId: effect.tabId }).catch(() => undefined);
      send({ type: "grant_end", grantId: effect.grantId, reason: effect.reason });
    } else {
      send({ type: "event", grantId: effect.grantId, kind: effect.event, navGen: effect.navGen });
    }
  }
  if (effects.length) await badge();
}

async function handleAct(act: ActFrame): Promise<void> {
  const before = grants.answered(act.id);
  if (before) return send(before);
  // A second frame for an act that is running gets no answer of its own: the running one will answer for that id.
  if (grants.running(act.id)) return;
  let result: ResultFrame;
  const grant = grants.get(act.grantId);
  if (!grants.acceptFrame(act)) {
    result = { v: PROTOCOL_VERSION, type: "result", id: act.id, navGen: grant?.navGen ?? act.navGen, snapGen: grant?.snapGen ?? act.snapGen, outcome: "refused", code: "stale_lease" };
  } else {
    const tabId = grant?.tabId ?? -1;
    const cdp = cdpFor(tabId);
    const host: ActionHost = {
      cdp, grants,
      quiet: () => (cdp.late.size ? Promise.allSettled(cdp.late).then(() => undefined) : null),
      page: () => pageState(tabId),
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      journal,
      cancelled: (id) => cancelled.has(id),
    };
    result = await runAct(act, host);
  }
  cancelled.delete(act.id);
  grants.remember(result);
  send(result);
}

async function onServerFrame(frame: ServerFrame, on: Link): Promise<void> {
  if (!on.open) {
    if (frame.type === "challenge") {
      // One challenge is answered on a link: a second would have this browser sign, or spend a pairing code, again.
      if (on.challenged) { on.ws.close(); return; }
      on.challenged = true;
      // A paired browser answers only the server it paired with.
      if (!pendingPair && settings.serverId && frame.serverId !== settings.serverId) { lastError = "This address now answers as a different server. Pair again if you moved it."; on.ws.close(); return; }
      if (pendingPair) {
        const pair = pendingPair.key ??= await deviceKey(true);
        const jwk = await crypto.subtle.exportKey("jwk", pair!.publicKey);
        const codeHash = await sha256Hex(`${PAIRING_CODE_DOMAIN}${normalizePairingCode(pendingPair.code)}`);
        on.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "pair", code: pendingPair.code, label: pendingPair.label.slice(0, 80),
          publicKey: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, sig: await sign(pair!, pairSigningInput(frame.serverId, on.wsOrigin, frame.nonce, codeHash)) }));
      } else {
        const pair = settings.deviceId ? await deviceKey(false) : null;
        if (!pair || !settings.deviceId) { on.ws.close(); return; }
        on.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "auth", deviceId: settings.deviceId, sig: await sign(pair, linkSigningInput(frame.serverId, on.wsOrigin, frame.nonce, settings.deviceId)) }));
      }
      settings.serverId = settings.serverId ?? frame.serverId;
      return;
    }
    if (frame.type !== "welcome") return;
    on.open = true;
    lastError = "";
    const known = new Set(settings.knownServers ?? []);
    if (settings.serverUrl) known.add(settings.serverUrl);
    settings = { ...settings, deviceId: frame.deviceId, serverId: settings.serverId, knownServers: [...known].slice(-20) };
    await chrome.storage.local.set({ settings });
    bots = frame.bots;
    enrolledAs = frame.enrolledAs;
    await apply(grants.onLink(frame.linkId, frame.instance));
    pendingPair?.done({ ok: true });
    pendingPair = null;
    for (const grant of grants.grants()) send({ type: "grant", grantId: grant.grantId, botId: grant.botId, origin: grant.origin, scopeOrigins: [...grant.scopeOrigins], expiresAt: grant.expiresAt });
    send({ type: "inflight", acts: grants.inflightReport() });
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = setInterval(() => send({ type: "heartbeat" }), HEARTBEAT_SECONDS * 1_000);
    return;
  }
  switch (frame.type) {
    // Started in its turn and not waited for: a cancel or a lease's end must reach an act that is running.
    case "act": void handleAct(frame).catch(() => undefined); return;
    case "cancel":
      cancelled.add(frame.id);
      if (cancelled.size > MAX_CANCELLED) cancelled.delete(cancelled.values().next().value!);
      return;
    case "lease": grants.setLease(frame.grantId, { leaseId: frame.leaseId, threadId: frame.turn.threadId, generation: frame.turn.generation }); return;
    case "lease_end": grants.endLease(frame.grantId, frame.leaseId); return;
    case "bound": grants.bound(frame.grantId, frame.threadTitle); return;
    case "inflight_query": send({ type: "inflight", acts: grants.inflightReport(frame.ids) }); return;
    default: return;
  }
}

function connect(): void {
  if (link && (link.ws.readyState === WebSocket.OPEN || link.ws.readyState === WebSocket.CONNECTING)) return;
  if (!settings.serverUrl || (!settings.deviceId && !pendingPair)) return;
  const address = linkAddress(settings.serverUrl);
  if ("error" in address) { lastError = address.error; pendingPair?.done({ ok: false, error: address.error }); pendingPair = null; return; }
  const ws = new WebSocket(address.url);
  const mine: Link = { ws, wsOrigin: address.wsOrigin, open: false, challenged: false, frames: Promise.resolve() };
  link = mine;
  ws.onmessage = (event) => {
    const parsed = typeof event.data === "string" ? parseServerFrame(event.data) : null;
    if (!parsed?.ok) { ws.close(); return; }
    mine.frames = mine.frames.then(() => onServerFrame(parsed.frame, mine)).catch(() => ws.close());
  };
  ws.onclose = (event) => {
    if (link === mine) link = null;
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    if (pendingPair) {
      pendingPair.done({ ok: false, error: event.code === 4401 ? "The server refused that code. Make a new one in OpenMausBot Settings → Browser devices." : "Could not reach the server at that address." });
      pendingPair = null;
    } else if (event.code === 4401) {
      // Revoked on the server: nothing here may go on acting.
      lastError = "This browser is no longer paired with the server.";
      void forget();
      return;
    } else if (event.code === 4403) {
      // Turned off on the server: no tab stays attached waiting for it to come back on.
      lastError = "My Chrome (Extension) is turned off on the server.";
      void apply(grants.stopAll("disabled"));
    }
    if (reconnect) clearTimeout(reconnect);
    reconnect = setTimeout(connect, RECONNECT_MS);
  };
  ws.onerror = () => undefined;
}

async function forget(): Promise<void> {
  await apply(grants.stopAll("unpaired"));
  settings = { ...(settings.serverUrl ? { serverUrl: settings.serverUrl } : {}), ...(settings.approved ? { approved: settings.approved } : {}) };
  await chrome.storage.local.set({ settings });
  await request((await keyStore("readwrite")).delete(KEY_ID)).catch(() => undefined);
  bots = [];
  enrolledAs = "";
}

/** What must be true before any listener acts: settings read, an earlier worker's journal kept, and nothing left attached. */
function start(): Promise<void> {
  ready ??= (async () => {
    const [local, session] = await Promise.all([chrome.storage.local.get("settings"), chrome.storage.session.get("journal")]);
    settings = (local.settings as Settings | undefined) ?? {};
    coverIsSeen = ["mac", "win"].includes((await chrome.runtime.getPlatformInfo().catch(() => ({ os: "" }))).os);
    grants = new GrantState({ journal: Array.isArray(session.journal) ? session.journal as Array<[string, InflightPhase]> : [] });
    await chrome.storage.session.set({ journal: grants.journalEntries() }).catch(() => undefined);
    // Chrome does not say whose debugger is on a tab, so every attached tab is tried: detaching one this extension does
    // not hold fails and changes nothing.
    const targets = await chrome.debugger.getTargets().catch(() => []);
    await Promise.all(targets.filter((target) => target.attached && target.tabId !== undefined)
      .map((target) => chrome.debugger.detach({ tabId: target.tabId! }).catch(() => undefined)));
    await badge();
    connect();
  })();
  return ready;
}

async function pair(serverUrl: string, code: string, label: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const address = linkAddress(serverUrl);
  if ("error" in address) return { ok: false, error: address.error };
  if (!normalizePairingCode(code)) return { ok: false, error: "Enter the code from OpenMausBot Settings → Browser devices." };
  await apply(grants.stopAll("unpaired"));
  settings = { serverUrl: new URL(serverUrl.trim()).origin, ...(settings.approved ? { approved: settings.approved } : {}), ...(settings.knownServers ? { knownServers: settings.knownServers } : {}) };
  await chrome.storage.local.set({ settings });
  link?.ws.close();
  link = null;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pendingPair = null; resolve({ ok: false, error: "The server did not answer in time." }); }, PAIR_TIMEOUT_MS);
    pendingPair = { code, label, key: null, done: (outcome) => { clearTimeout(timer); resolve(outcome); } };
    connect();
  });
}

/** The tab's address as Chrome reports it before anything is attached. */
export async function preAttachCheck(tabId: number): Promise<{ ok: true; url: string } | { ok: false; refusal: "restricted_url" }> {
  const target = (await chrome.debugger.getTargets()).find((candidate) => candidate.tabId === tabId && candidate.type === "page");
  return target?.url && classifyUrl(target.url) === "ok" && target.url !== "about:blank" ? { ok: true, url: target.url } : { ok: false, refusal: "restricted_url" };
}

async function allow(tabId: number, botId: string, minutes: number | undefined): Promise<{ ok: true; grantId: string } | { ok: false; error: string }> {
  if (!link?.open) return { ok: false, error: "Not connected to the server yet." };
  if (!bots.some((bot) => bot.id === botId)) return { ok: false, error: "That bot cannot use this browser." };
  const before = await preAttachCheck(tabId);
  if (!before.ok) return { ok: false, error: "This page cannot be allowed: browser pages, local files and private-network addresses never are." };
  const approved = normalizeApproved(settings.approved);
  const origin = originOf(before.url);
  if (!origin || !isApproved(origin, approved)) return { ok: false, error: `This site is not on your approved list yet. Add ${origin ?? "it"} in the extension's options first.` };
  await apply(grants.stopTab(tabId, "stopped"));
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (error) {
    return { ok: false, error: `Chrome would not attach to this tab: ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    const cdp = cdpFor(tabId);
    await cdp.send("Page.enable");
    const main = (await frameList(cdp))[0]!;
    mainFrames.set(tabId, main.frameId);
    // The address is read again through the debugger: what was checked before attaching must be what is attached.
    const made = originOf(main.url) === origin ? grants.grant({ tabId, botId, url: main.url, approved, now: Date.now(), newId: () => `g_${crypto.randomUUID().replaceAll("-", "")}`, ...(minutes === undefined ? {} : { minutes }) }) : { refused: "restricted_url" as const };
    if ("refused" in made) throw new Error("the page changed while it was being allowed");
    await apply(made.effects);
    return { ok: true, grantId: made.grant.grantId };
  } catch (error) {
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
    return { ok: false, error: `This tab could not be allowed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function stateFor(tabId: number | undefined) {
  const tabUrl = tabId === undefined ? null : (await preAttachCheck(tabId).catch(() => null));
  const approved = normalizeApproved(settings.approved);
  const origin = tabUrl?.ok ? originOf(tabUrl.url) : null;
  return {
    version: chrome.runtime.getManifest().version,
    serverUrl: settings.serverUrl ?? "", paired: Boolean(settings.deviceId), online: link?.open === true, enrolledAs, error: lastError, bots,
    tab: tabId === undefined ? null : { id: tabId, origin, allowable: origin !== null, approved: origin !== null && isApproved(origin, approved) },
    grants: grants.grants().map((grant) => ({ grantId: grant.grantId, tabId: grant.tabId, botId: grant.botId, botName: bots.find((bot) => bot.id === grant.botId)?.name ?? grant.botId,
      origin: grant.origin, expiresAt: grant.expiresAt, paused: grant.paused, threadTitle: grant.threadTitle })),
    approved,
    knownServers: settings.knownServers ?? [],
  };
}

type Ask =
  | { kind: "state"; tabId?: number } | { kind: "pair"; serverUrl: string; code: string; label: string } | { kind: "unpair" }
  | { kind: "allow"; tabId: number; botId: string; minutes?: number } | { kind: "stop"; grantId?: string } | { kind: "resume"; grantId: string }
  | { kind: "approve"; origin: string } | { kind: "unapprove"; origin: string };

async function answer(ask: Ask): Promise<unknown> {
  await start();
  switch (ask.kind) {
    case "state": return stateFor(ask.tabId);
    case "pair": return pair(ask.serverUrl, ask.code, ask.label);
    case "unpair": send({ type: "unpair" }); await forget(); link?.ws.close(); return { ok: true };
    case "allow": return allow(ask.tabId, ask.botId, ask.minutes);
    case "stop": await apply(ask.grantId ? grants.stop(ask.grantId) : grants.stopAll()); return { ok: true };
    case "resume": {
      const grant = grants.get(ask.grantId);
      if (!grant) return { ok: false, error: "That tab is no longer allowed." };
      const effects = grants.resume(ask.grantId, (await pageState(grant.tabId)).url);
      await apply(effects);
      return effects.length ? { ok: true } : { ok: false, error: "Go back to the allowed site first." };
    }
    case "approve": {
      const origin = parseApprovedOrigin(ask.origin);
      if (!origin) return { ok: false, error: "That site cannot be approved: browser pages, local files and private-network addresses never are." };
      settings = { ...settings, approved: normalizeApproved([...(settings.approved ?? []), origin]) };
      await chrome.storage.local.set({ settings });
      return { ok: true, origin };
    }
    case "unapprove": {
      settings = { ...settings, approved: normalizeApproved(settings.approved).filter((origin) => origin !== ask.origin) };
      await chrome.storage.local.set({ settings });
      await apply(grants.grants().filter((grant) => grant.origin === ask.origin).flatMap((grant) => grants.stop(grant.grantId)));
      return { ok: true };
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  // Only this extension's own pages: no web page and no other extension can ask.
  if (sender.id !== chrome.runtime.id || !(sender.url ?? "").startsWith(chrome.runtime.getURL("")) || !message || typeof message !== "object") return false;
  void answer(message as Ask).then(respond, (error: unknown) => respond({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  return true;
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined || !grants.forTab(source.tabId)) return;
  const tabId = source.tabId;
  if (method === "Page.frameNavigated") {
    const frame = (params as { frame?: { id: string; parentId?: string; url: string } }).frame;
    if (frame && !frame.parentId) { mainFrames.set(tabId, frame.id); void apply(grants.onNavigate(tabId, frame.url)); }
  } else if (method === "Page.navigatedWithinDocument") {
    const moved = params as { frameId?: string; url?: string };
    if (moved.frameId === mainFrames.get(tabId) && typeof moved.url === "string") void apply(grants.onNavigate(tabId, moved.url));
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
  void apply(grants.stopTab(source.tabId, reason === "target_closed" ? "tab_closed" : reason === "canceled_by_user" ? "stopped" : "detached"), true);
});
// A new tab or window the allowed tab opened during or just after an act ends the grant; the new tab itself is never
// touched, since it may be the person's own.
chrome.tabs.onCreated.addListener((tab) => { if (tab.openerTabId !== undefined) void apply(grants.onOpened(tab.openerTabId, Date.now())); });
chrome.tabs.onRemoved.addListener((tabId) => { void apply(grants.stopTab(tabId, "tab_closed"), true); });
chrome.commands.onCommand.addListener((command) => { if (command === "stop-all") void start().then(() => apply(grants.stopAll())); });
chrome.alarms.create("tick", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { void start().then(async () => { await apply(grants.expire(Date.now())); connect(); }); });
chrome.runtime.onStartup.addListener(() => { void start(); });
chrome.runtime.onInstalled.addListener(() => { void start(); });
void start();

if (CCE_TEST) {
  // End-to-end tests drive these from the browser's own debugging pipe, where no person can click the popup.
  (globalThis as { __cceTest?: unknown }).__cceTest = {
    ask: (ask: Ask) => answer(ask),
    tabFor: async (prefix: string) => (await chrome.debugger.getTargets()).find((target) => target.type === "page" && target.url.startsWith(prefix))?.tabId ?? null,
    probe: async (tabId: number) => {
      const tab = await chrome.tabs.get(tabId);
      return { targets: await chrome.debugger.getTargets(), tab, window: await chrome.windows.get(tab.windowId) };
    },
    detaches: [] as Array<{ tabId?: number; reason: string }>,
  };
  chrome.debugger.onDetach.addListener((source, reason) => { ((globalThis as { __cceTest?: { detaches: Array<{ tabId?: number; reason: string }> } }).__cceTest!).detaches.push({ ...source, reason }); });
}
