// "My Chrome (Extension)" as the server hosts it: the paired browsers, their links, the grants they advertise, and the
// runtime that answers a bot's browser tools from one of them. Off unless browserEngine.extension.enabled; never on a
// Cloud home, a team's Cloud or a hosted workspace.
import { join } from "node:path";

import { extensionConfig, extensionEnabled, type BrowserEngineConfig } from "../browser/config.ts";
import { GrantLeases } from "../browser/extension/leases.ts";
import { acceptPublicLink, LINK_PATH } from "../browser/extension/link-auth.ts";
import { DeviceLinkHub } from "../browser/extension/link.ts";
import { createLinePins, ownerRefusal, type DirectRequest, type Turn } from "../browser/extension/owner.ts";
import { BrowserDeviceRegistry } from "../browser/extension/registry.ts";
import { ExtensionRuntime } from "../browser/extension/runtime.ts";
import type { CloudLendingTurn } from "../cloud-lending.ts";
import { loadConfig, onConfigSaved, saveConfig } from "../config.ts";
import { personKey } from "../person-key.ts";
import { createBrowserDeviceRoutes } from "../routes/browser-devices.ts";
import type { RouteHandler } from "../routes/table.ts";
import type { Upgrades } from "../routes/upgrades.ts";
import type { SessionRecord } from "../sessions.ts";
import { typedSendInProgress } from "../typed-send-scope.ts";

const SWEEP_MS = 1_000;

export interface BrowserDevicesDeps {
  /** Read live: Settings changes it. */
  cfg: { browserEngine?: BrowserEngineConfig; browserProfiles?: ReadonlyArray<{ id: string }> };
  /** Writes the extension's settings; the default saves config.json and reloads the live settings from it. */
  saveExtension?(extension: { enabled: boolean; allowedExtensionIds: string[]; profiles: string[] }): void;
  /** Not a Cloud home, a team's Cloud or a hosted workspace. */
  selfHosted: boolean;
  dataDir: string;
  environmentId: string;
  /** The address people reach this server at, from its own settings. */
  publicUrl(): string | null;
  sessions: {
    list(): ReadonlyArray<Pick<SessionRecord, "id" | "email" | "scopes" | "label">>;
    isLive(id: string): boolean;
    onSessionRevoked(listener: (sessionId: string) => void): () => void;
  };
  bots(): ReadonlyArray<{ id: string; name: string; browserProfile?: string }>;
  /** A bot's extension profile, when its browser profile is one. */
  extensionBot(bot: { browserProfile?: string }): boolean;
  /** The turn's internal capability is still the live one of its conversation. */
  active(turn: Turn): boolean;
  lendingTurn(turn: Turn): CloudLendingTurn;
  request(threadId: string): DirectRequest | undefined;
  room(threadId: string): boolean;
  openedBy(botId: string, threadId: string): unknown;
  threadTitle(turn: Turn): string;
  /** Told of every line as it is stored and as it is changed in place, and of a conversation as it is deleted (with no
   * line), from then on. Subscribed when the routes are listed, once the store exists. */
  onLine(listener: (threadId: string, line: { id: string; role: string; sendId?: string; text?: string } | null, what: "stored" | "changed" | "deleted") => void): () => void;
  log?: (line: string) => void;
}

/** Security invariant: the turn's capability is the live one of its conversation, and that conversation is the bot's
 * own. A bot that holds a live turn elsewhere cannot name another bot's conversation. */
export function turnIsLive(turn: Turn, liveGenerations: ReadonlyMap<string, string>, botOf: (threadId: string) => string | undefined): boolean {
  return liveGenerations.get(turn.threadId) === turn.generation && botOf(turn.threadId) === turn.botId;
}

/** `https://host` as the WebSocket origin an extension dials for it. */
export function linkOrigin(publicUrl: string | null): string | null {
  if (!publicUrl) return null;
  try {
    const url = new URL(publicUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;
  } catch {
    return null;
  }
}

export function createBrowserDevices(deps: BrowserDevicesDeps) {
  const enabled = () => deps.selfHosted && extensionEnabled(deps.cfg);
  const registry = new BrowserDeviceRegistry({ file: join(deps.dataDir, "browser-devices.json") });
  const admin = (session: Pick<SessionRecord, "scopes">) => session.scopes.includes("admin");
  const liveSession = (id: string) => deps.sessions.list().find((session) => session.id === id && deps.sessions.isLive(id));
  const liveAdminSession = (id: string) => { const session = liveSession(id); return session !== undefined && admin(session); };
  const pins = createLinePins({ typing: typedSendInProgress });
  const hub = new DeviceLinkHub({
    registry,
    // Only the bots whose browser is the person's own Chrome can be allowed a tab.
    botsFor: () => deps.bots().filter((bot) => deps.extensionBot(bot)).map((bot) => ({ id: bot.id, name: bot.name })),
    enabled,
    sessionLabel: (id) => liveSession(id)?.label ?? "",
    ...(deps.log ? { log: deps.log } : {}),
  });
  const refusal = (turn: Turn, device: { principal: string; enrolledSessionId: string }) => ownerRefusal(turn, device, {
    active: deps.active,
    lendingTurn: deps.lendingTurn,
    request: deps.request,
    room: deps.room,
    openedBy: deps.openedBy,
    liveAdminKeys: () => new Set(deps.sessions.list().filter((session) => admin(session) && deps.sessions.isLive(session.id)).map((session) => personKey(session))),
    nonAdminKeys: () => new Set(deps.sessions.list().filter((session) => !admin(session) && deps.sessions.isLive(session.id)).map((session) => personKey(session))),
    pinned: pins.of,
    liveAdminSession,
  });
  const leases = new GrantLeases({
    active: (holder) => deps.active(holder),
    inFlight: (grant) => hub.inFlight(grant),
  });
  const subscriptions = [hub.onGrantEnded((grant) => { leases.drop(grant); })];
  const runtime = new ExtensionRuntime({
    enabled, hub, leases,
    devices: () => registry.listAll(),
    ownerRefusal: refusal,
    threadTitle: deps.threadTitle,
    ...(deps.log ? { log: deps.log } : {}),
  });
  subscriptions.push(deps.sessions.onSessionRevoked((sessionId) => { registry.revokeEnrolledBy(sessionId); }));
  // The saved settings are read from what was saved: the live settings object is updated only after this runs. The sweep
  // below catches a change no save announced.
  subscriptions.push(onConfigSaved((_before, after) => {
    const saved = (after as { browserEngine?: { extension?: { enabled?: unknown } } }).browserEngine?.extension?.enabled;
    if (saved !== true) hub.disableAll();
  }));
  const saveExtension = deps.saveExtension ?? ((extension) => {
    // The whole section is written: a save replaces it, so a partial one would drop the switch and the allowed ids.
    saveConfig({ browserEngine: { extension } });
    Object.assign(deps.cfg, loadConfig());
  });
  /** Security invariant: a profile stops meaning "a tab I allow in my own Chrome" only once no bot uses it, so no bot is
   * ever moved to a browser of the server's by this switch alone. */
  function designate(profileId: string, on: boolean): { ok: true } | { ok: false; status: 404 | 409; error: string } {
    const current = extensionConfig(deps.cfg);
    if (!(deps.cfg.browserProfiles ?? []).some((profile) => profile.id === profileId)) return { ok: false, status: 404, error: "That browser profile no longer exists." };
    if (current.profiles.includes(profileId) === on) return { ok: true };
    if (!on) {
      const users = deps.bots().filter((bot) => bot.browserProfile === profileId).map((bot) => bot.name);
      if (users.length) return { ok: false, status: 409, error: `Still used by ${users.join(", ")}. Give ${users.length === 1 ? "that bot" : "those bots"} another browser first, then change this.` };
    }
    saveExtension({ ...current, profiles: on ? [...current.profiles, profileId] : current.profiles.filter((id) => id !== profileId) });
    return { ok: true };
  }
  const sweep = setInterval(() => {
    if (!enabled()) { if (hub.onlineCount()) hub.disableAll(); return; }
    for (const { leaseId, grantId } of leases.sweep()) hub.leaseEnded(grantId, leaseId);
    hub.tidy();
  }, SWEEP_MS);
  sweep.unref?.();

  return {
    runtime, registry, hub, pins,
    /** Settings shows these: whether the feature is on here, and how many paired browsers are connected. */
    summary: () => ({ available: deps.selfHosted, enabled: enabled(), devicesOnline: enabled() ? hub.onlineCount() : 0 }),
    /** The browser profiles that mean a tab the person allows in their own Chrome, among those that exist. */
    profiles: () => extensionConfig(deps.cfg).profiles,
    designate,
    /** The feature was turned off, or the server is stopping. */
    disableAll: () => hub.disableAll(),
    stop: () => { clearInterval(sweep); for (const end of subscriptions.splice(0)) end(); hub.shutdown(); },
    /** The admin routes, and the device link on this server's upgrades. Called once, where routes are listed. */
    routes(upgrades: Pick<Upgrades, "routePublic">): RouteHandler {
      subscriptions.push(deps.onLine((threadId, line, what) => {
        if (what === "deleted" || !line) pins.forget(threadId);
        else if (what === "stored") pins.stored(threadId, line);
        else pins.changed(threadId, line);
      }));
      upgrades.routePublic((path) => path === LINK_PATH, acceptPublicLink({
        enabled,
        allowedExtensionIds: () => deps.cfg.browserEngine?.extension?.allowedExtensionIds ?? [],
        serverId: deps.environmentId,
        ownOrigins: () => { const origin = linkOrigin(deps.publicUrl()); return origin ? [origin] : []; },
        registry,
        sessionLive: liveAdminSession,
        attach: (socket, device, linkId) => hub.attach(socket, device, linkId),
        ...(deps.log ? { log: deps.log } : {}),
      }));
      return createBrowserDeviceRoutes({
        enabled, registry,
        personKey: (session) => personKey(session),
        sessionLive: (id) => deps.sessions.isLive(id),
        sessionLabel: (id) => liveSession(id)?.label ?? null,
        online: (id) => hub.online(id),
        designate,
      });
    },
  };
}
