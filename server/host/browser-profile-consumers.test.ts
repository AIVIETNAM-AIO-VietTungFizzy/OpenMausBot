// Every place the browser host resolves a bot's browser profile, asked about a profile listed for the companion
// extension: each must answer for the extension or refuse, and none may reach agent-browser, the Chrome engine or My
// Chrome. The same places, asked about every other kind of profile, must answer exactly as they do without the feature.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { browserEngineStatus, closeBrowserSession, prepareBrowserSessionState } from "../browser-engine.ts";
import { BrowserRuntime } from "../browser-runtime.ts";
import { BrowserUploadRefusal } from "../browser-upload.ts";
import { EXTENSION_ENGINE } from "../browser/engines.ts";
import { EXTENSION_BROWSER_SYSTEM_PROMPT } from "../browser/extension/guidance.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import type { EngineBrowsers } from "../engine-memory.ts";
import { PASS } from "../routes/table.ts";
import type { Store } from "../store.ts";
import { createBrowserHost, type BrowserHostDeps } from "./browser.ts";

vi.mock("../browser-engine.ts", async (original) => {
  const actual = await original<typeof import("../browser-engine.ts")>();
  return {
    ...actual,
    browserEngineStatus: vi.fn(() => ({ kind: "ready", binaryPath: "/opt/agent-browser", version: "0.39.0" })),
    prepareBrowserSessionState: vi.fn(async () => undefined),
    clearBrowserSessionState: vi.fn(async () => true),
    closeBrowserSession: vi.fn(async () => true),
    runningBrowserSessionNames: vi.fn(async () => []),
  };
});
vi.mock("../browser-processes.ts", async (original) => ({ ...await original<typeof import("../browser-processes.ts")>(), orphanedBrowsers: vi.fn(async () => []) }));

type Host = ReturnType<typeof createBrowserHost>;
const hosts: Host[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.browserRuntime.closeAll()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

const turn = { threadId: "thread-1", generation: "gen-1" };
const BOTS = [
  { id: "ext-bot", name: "Ext", browser: true, browserProfile: "ext" },
  { id: "both-bot", name: "Both", browser: true, browserProfile: "ext-chrome" },
  { id: "own-bot", name: "Own", browser: true },
  { id: "work-bot", name: "Work", browser: true, browserProfile: "work" },
  { id: "mine-bot", name: "Mine", browser: true, browserProfile: "mine" },
];

function setup({ extension, devices = false, engine = "chrome" as "chrome" | "agent-browser" }: { extension?: { enabled?: boolean; profiles: readonly string[] }; devices?: boolean; engine?: "chrome" | "agent-browser" }) {
  const cfg = {
    features: { browser: true },
    browserEngine: { engine, ...(extension ? { extension: { allowedExtensionIds: ["abcdefghijklmnopabcdefghijklmnop"], ...extension } } : {}) },
    browserProfiles: [
      { id: "work", name: "Work", partitionId: "p-work" },
      { id: "mine", name: "Mine", browser: "chrome", partitionId: "p-mine" },
      { id: "ext", name: "My Chrome tab", partitionId: "p-ext" },
      { id: "ext-chrome", name: "Listed twice", browser: "chrome", partitionId: "p-ext-chrome" },
    ],
  } as unknown as AppConfig;
  let engineBrowsers: EngineBrowsers | null = null;
  const dataDir = mkdtempSync(join(tmpdir(), "omb-consumers-"));
  dirs.push(dataDir);
  const deviceDeps: BrowserHostDeps["devices"] = {
    environmentId: "srv-test", publicUrl: () => "https://omb.example",
    sessions: { list: () => [], isLive: () => false, onSessionRevoked: () => () => {} },
    lendingTurn: () => { throw new Error("no turn is eligible in this test"); },
    request: () => undefined, room: () => false, openedBy: () => undefined, threadTitle: () => "", onLine: () => () => {}, log: () => {},
  };
  const host = createBrowserHost({
    cfg,
    store: () => ({ bots: BOTS, bot: (id: string) => BOTS.find((bot) => bot.id === id), botByThread: () => BOTS[0] }) as unknown as Pick<Store, "bots" | "bot" | "botByThread">,
    turnResources: { free: () => true, holder: () => undefined, onClaim: () => () => {} },
    activeInternalGenerationByThread: new Map([[turn.threadId, turn.generation]]),
    mintInternalCapability: () => "capability-token",
    DESKTOP_MANAGED: true,
    CLOUD_HOME: null,
    PORT: 4100,
    engineMemory: { useBrowsers: (browsers) => { engineBrowsers = browsers; } },
    ...(devices ? { devices: deviceDeps } : {}),
  });
  hosts.push(host);
  return { cfg, host, engineBrowsers: () => engineBrowsers! };
}

const EXTENSION_CASES = [
  { name: "the feature on, wired", extension: { enabled: true, profiles: ["ext", "ext-chrome"] }, devices: true, says: "not connected" },
  { name: "the feature off, wired", extension: { enabled: false, profiles: ["ext", "ext-chrome"] }, devices: true, says: "turned off" },
  { name: "the feature on, host built without it", extension: { enabled: true, profiles: ["ext", "ext-chrome"] }, devices: false, says: "not available on this server" },
] as const;

describe.each(EXTENSION_CASES)("a profile listed for the companion extension, with $name", ({ extension, devices, says }) => {
  const engines = () => [vi.mocked(browserEngineStatus), vi.mocked(prepareBrowserSessionState), vi.mocked(closeBrowserSession)];

  it.each(["ext", "ext-chrome"])("mounts the turn's browser tools on the extension, and starts no browser (%s)", async (profile) => {
    const { host } = setup({ extension, devices });
    const mounted = await host.browserIntegration("ext-bot", profile, turn);
    expect(mounted?.spec).toEqual({ command: EXTENSION_ENGINE, args: [profile], env: {} });
    expect(mounted?.session).toBe(host.currentBrowserSession("ext-bot", profile));
    expect(mounted?.integration).toMatchObject({ args: [expect.any(String), "browser"] });
    const bare = await host.browserIntegration("ext-bot", profile);
    expect(bare?.integration).toEqual(bare?.spec);
    expect(host.usedBrowserSessions.size).toBe(0);
    for (const engine of engines()) expect(engine).not.toHaveBeenCalled();
  });

  it("answers every other question about that profile for the extension or with a refusal", async () => {
    const { host, engineBrowsers } = setup({ extension, devices });
    const mounted = (await host.browserIntegration("ext-bot", "ext", turn))!;
    for (const profile of ["ext", "ext-chrome"]) {
      expect(host.usesExtension(profile)).toBe(true);
      expect(host.usesMyChrome(profile)).toBe(false);
      expect(host.browserReady(profile)).toBe(true);
      expect(host.browserSystemPrompt(profile)).toBe(EXTENSION_BROWSER_SYSTEM_PROMPT);
      expect(host.signedInSitesRefusal(profile)).toMatchObject({ errorKey: "serverError.browser.signedInSitesExtension", error: expect.stringContaining("your own Chrome") });
      expect(await host.currentBrowserSpec("ext-bot", profile)).toBeNull();
    }
    expect(await host.signedInSitesTarget({ bot: "ext-bot" })).toMatchObject({ status: 409 });
    expect(await host.signedInSitesTarget({ profile: "ext" })).toMatchObject({ status: 409 });
    expect(await host.closeBrowser(mounted.session, mounted.spec)).toBe(true);
    expect(() => host.loginInput(mounted.session, mounted.spec, {})).toThrow(/never filled/u);
    expect(engineBrowsers().which?.(turn.threadId)).toBeUndefined();
    expect(engineBrowsers().starts(turn.threadId)).toBe(false);
    expect(engineBrowsers().running?.(turn.threadId)).toBe(false);
    expect(engineBrowsers().anyRunning?.()).toBe(false);
    expect(host.browserOwners()).toEqual([]);
    expect(vi.mocked(closeBrowserSession)).not.toHaveBeenCalled();
    expect(vi.mocked(prepareBrowserSessionState)).not.toHaveBeenCalled();
  });

  it("keeps the bot's browser tools mounted where no browser is installed here, so its calls can say why", () => {
    vi.mocked(browserEngineStatus).mockReturnValue({ kind: "missing", reason: "agent-browser is not installed" } as never);
    const { host } = setup({ extension, devices, engine: "agent-browser" });
    expect(host.browserReady(undefined)).toBe(false);
    expect(host.browserReady("work")).toBe(false);
    expect(host.browserReady("ext")).toBe(true);
    vi.mocked(browserEngineStatus).mockReturnValue({ kind: "ready", binaryPath: "/opt/agent-browser", version: "0.39.0" } as never);
  });

  it("refuses an upload before any file is copied", async () => {
    const { host } = setup({ extension, devices });
    const mounted = (await host.browserIntegration("ext-bot", "ext", turn))!;
    const file = join(mkdtempSync(join(tmpdir(), "omb-upload-src-")), "secret.txt");
    dirs.push(join(file, ".."));
    writeFileSync(file, "private");
    const uploads = join(DATA_DIR, "browser-uploads");
    const before = existsSync(uploads);
    await expect(host.uploadPaths([{ file, name: "secret.txt" }], mounted.session, mounted.spec)).rejects.toBeInstanceOf(BrowserUploadRefusal);
    expect(existsSync(uploads)).toBe(before);
  });

  it("answers a tool call with a refusal the bot can explain, and reaches neither engine", async () => {
    const { host } = setup({ extension, devices });
    const agentBrowser = vi.spyOn(BrowserRuntime.prototype, "agentRpc");
    const mounted = (await host.browserIntegration("ext-bot", "ext", turn))!;
    const ctx = { botId: "ext-bot", botName: "Ext", ...turn, turnId: () => null, record: false };
    const answer = await host.browserRuntime.agentRpc(mounted.session, mounted.spec, "tools/call", { name: "agent_browser_snapshot", arguments: {} }, () => {}, ctx) as { isError: boolean; content: Array<{ text: string }> };
    expect(answer.isError).toBe(true);
    expect(answer.content[0]!.text).toContain(says);
    expect(answer.content[0]!.text).toContain("Do not use another browser");
    await expect(host.browserRuntime.previewFrame(mounted.session, async () => "frame", mounted.spec)).rejects.toThrow();
    await expect(host.browserLive.open({ session: mounted.session, spec: mounted.spec } as never)).rejects.toThrow();
    expect(await host.browserRuntime.closeUnused(mounted.session, mounted.spec)).toBe(false);
    expect(agentBrowser).not.toHaveBeenCalled();
    expect(vi.mocked(closeBrowserSession)).not.toHaveBeenCalled();
    agentBrowser.mockRestore();
  });

  it("serves the device routes only when the feature is wired", async () => {
    const { host } = setup({ extension, devices });
    const publicRoutes: Array<(path: string) => boolean> = [];
    const route = host.browserDeviceRoutes({ routePublic: (owns) => { publicRoutes.push(owns); } });
    expect(publicRoutes.map((owns) => owns("/api/browser-devices/link"))).toEqual(devices ? [true] : []);
    let status = 0;
    const out = await route({ req: {}, res: {}, url: new URL("http://x/api/browser-devices"), path: "/api/browser-devices", method: "GET", auth: { kind: "loopback", scopes: ["admin", "client"] },
      json: (_res: unknown, code: number) => { status = code; }, readBody: async () => ({}) } as never);
    if (!devices) expect(out).toBe(PASS);
    else expect(status).toBe(extension.enabled ? 403 : 404);
    expect(host.extensionSummary()).toEqual({ available: devices, enabled: devices && extension.enabled, devicesOnline: 0 });
    // Settings learns of the feature while it is on, and while it is off as long as a profile is still listed for it.
    expect(host.engineSummary({ kind: "engine" as const, myChrome: false }).extension).toEqual(devices ? { enabled: extension.enabled, devicesOnline: 0, profiles: ["ext", "ext-chrome"] } : undefined);
  });
});

describe("every other kind of browser profile", () => {
  /** What each consumer answers for one bot, as plain data. */
  async function observed(host: Host, bot: (typeof BOTS)[number]) {
    const profile = bot.browserProfile;
    const mounted = await host.browserIntegration(bot.id, profile, turn);
    const bare = await host.currentBrowserSpec(bot.id, profile);
    return {
      mounted: mounted && { profile: mounted.profile, session: mounted.session, command: mounted.spec.command, args: mounted.spec.args, attaches: "AGENT_BROWSER_CDP" in mounted.spec.env || "AGENT_BROWSER_AUTO_CONNECT" in mounted.spec.env },
      bare: bare && { session: bare.session, command: bare.spec.command, args: bare.spec.args },
      session: host.currentBrowserSession(bot.id, profile),
      sessions: host.browserSessionsOf(bot.id, profile),
      myChrome: host.usesMyChrome(profile),
      extension: host.usesExtension(profile),
      ready: host.browserReady(profile),
      prompt: host.browserSystemPrompt(profile),
      sitesRefusal: host.signedInSitesRefusal(profile),
    };
  }

  it.each(["chrome", "agent-browser"] as const)("is resolved exactly as without the feature, on the %s engine", async (engine) => {
    const others = BOTS.filter((bot) => bot.browserProfile !== "ext" && bot.browserProfile !== "ext-chrome").filter((bot) => engine === "chrome" || bot.browserProfile === "mine");
    const baseline = setup({ engine });
    const expected = await Promise.all(others.map((bot) => observed(baseline.host, bot)));
    for (const extension of [{ enabled: true, profiles: ["ext", "ext-chrome"] }, { enabled: false, profiles: ["ext", "ext-chrome"] }]) {
      for (const devices of [true, false]) {
        const withFeature = setup({ engine, extension, devices });
        expect(await Promise.all(others.map((bot) => observed(withFeature.host, bot))), JSON.stringify({ extension, devices })).toEqual(expected);
      }
    }
    expect(expected.every((entry) => entry.extension === false && entry.mounted?.command !== EXTENSION_ENGINE)).toBe(true);
    expect(expected.find((entry) => entry.myChrome)?.mounted?.attaches).toBe(true);
  });

  it("is not the extension's merely because the feature is on", () => {
    const { host } = setup({ extension: { enabled: true, profiles: ["ext"] }, devices: true });
    for (const profile of [undefined, "work", "mine", "guest", "ext-chrome", "no-such-profile"]) expect(host.usesExtension(profile), String(profile)).toBe(false);
    expect(host.usesMyChrome("ext-chrome")).toBe(true);
  });
});
