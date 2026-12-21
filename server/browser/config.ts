// `browserEngine` in config.json.
import { z } from "zod";

import { browserEgressConfigSchema, type BrowserEgressConfig } from "./egress/policy.ts";

const CDP_PORT = /^[0-9]{1,5}$/;
const CDP_URL = /^(https?|wss?):\/\/\S+$/i;

/** agent-browser's `--cdp` takes a bare port or an http(s)/ws(s) DevTools URL. */
export function isValidCdpTarget(value: unknown): value is string {
  if (typeof value !== "string" || value === "") return false;
  if (CDP_PORT.test(value)) {
    const port = Number(value);
    return port >= 1 && port <= 65535;
  }
  return CDP_URL.test(value);
}

const LEGACY_BROWSER_PROFILE_ID = /^[A-Za-z0-9_-]{1,40}$/;
const BROWSER_PROFILE_ID = /^[a-z0-9_-]{1,40}$/;

/** A named browser session whose id selects a durable Electron partition. */
export const browserProfileSchema = z.object({
  // Lowercase only: Chromium partition directories collide on case-insensitive filesystems.
  id: z.string().regex(BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved"),
  name: z.string().trim().min(1).max(40),
  /** "chrome" uses the person's own running Chrome (My Chrome); "mausbot" uses it through MausBot's browser link, where
   * this place lends it (My Chrome (MausBot)). */
  browser: z.enum(["chrome", "mausbot"]).optional(),
}).strict();

export const legacyBrowserProfileSchema = browserProfileSchema.extend({
  id: z.string().regex(LEGACY_BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved"),
  partitionId: z.string().regex(LEGACY_BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved").optional(),
  /** DevTools endpoint set only in config.json. It may contain a credential. */
  cdpUrl: z.string().trim().max(2048).refine((value) => isValidCdpTarget(value) && (CDP_PORT.test(value) || URL.canParse(value)),
    { message: "Enter a CDP port (1-65535) or an http(s)/ws(s) URL" }).optional(),
}).refine((profile) => profile.cdpUrl === undefined || profile.browser === "chrome", {
  path: ["cdpUrl"], message: "A CDP address requires a My Chrome profile",
});

export type BrowserProfile = z.output<typeof legacyBrowserProfileSchema>;

export type BrowserEngineKind = "agent-browser" | "chrome";

/** The companion Chrome extension, "My Chrome (Extension)". Config only, never env. A release that does not know this key
 * drops it and treats the listed profiles as built-in browser profiles: run the rollback check before going back to one. */
export const browserExtensionConfigSchema = z.object({
  /** An operator switch, not a security boundary: off unless true. */
  enabled: z.boolean().optional(),
  /** The Chrome extension ids whose links this server answers. */
  allowedExtensionIds: z.array(z.string().regex(/^[a-p]{32}$/u)).max(4).optional(),
  /** Ids of the browser profiles that mean "a tab I allow in my own Chrome". Such a profile never opens a browser here. */
  profiles: z.array(z.string().min(1).max(200)).max(20).optional(),
});
export type BrowserExtensionConfig = z.output<typeof browserExtensionConfigSchema>;

/** `attachCdpUrl`: a running Chrome that My Chrome profiles attach to. Config only, never env: the ambient environment must not redirect a bot's browser. */
export const browserEngineConfigSchema = z.object({
  attachCdpUrl: z.string().trim().max(2048).refine((value) => value === "" || isValidCdpTarget(value),
    { message: "browserEngine.attachCdpUrl must be a CDP port (1-65535) or an http(s)/ws(s) URL" }).optional(),
  idleTimeoutMinutes: z.number().int().min(0).max(60).optional(), // an unused browser closes after this in minutes (0 keeps it open; 10 when unset, 3 on MausBot Cloud)
  egress: browserEgressConfigSchema.optional(),
  /** "chrome" runs the bots' browsers on OpenMausBot's own Chrome driver, an early test; agent-browser is the default. */
  engine: z.enum(["agent-browser", "chrome"]).optional(),
  /** "pane" shows the Chrome engine's browser on the desktop app as a real page the person uses directly, an early test; streamed when unset. */
  surface: z.enum(["stream", "pane"]).optional(),
  /** On a Linux server with Xvnc, the new engine's Chrome runs with its window on a private display that the browser panel
   * shows and a person drives as a remote desktop. Off by default. */
  cloudDisplay: z.boolean().optional(),
  /** The user agent the desktop pane presents: Electron's own ("native", the default) or without its Electron token ("cleaned"). */
  paneIdentity: z.enum(["native", "cleaned"]).optional(),
  extension: browserExtensionConfigSchema.optional(),
});

export const browserEnginePatchSchema = browserEngineConfigSchema.extend({
  idleTimeoutMinutes: browserEngineConfigSchema.shape.idleTimeoutMinutes.nullable(),
});

export interface BrowserEngineConfig {
  attachCdpUrl?: string;
  idleTimeoutMinutes?: number;
  egress?: BrowserEgressConfig;
  engine?: BrowserEngineKind;
  surface?: "stream" | "pane";
  cloudDisplay?: boolean;
  paneIdentity?: "native" | "cleaned";
  extension?: BrowserExtensionConfig;
}

export function browserEngineKind(cfg: { browserEngine?: BrowserEngineConfig }): BrowserEngineKind {
  return cfg.browserEngine?.engine === "chrome" ? "chrome" : "agent-browser";
}

/** The desktop pane needs the Chrome engine too: it is that engine's browser, shown natively. */
export function browserPaneWanted(cfg: { browserEngine?: BrowserEngineConfig }): boolean {
  return browserEngineKind(cfg) === "chrome" && cfg.browserEngine?.surface === "pane";
}

/** The bots' browsers should run on a display a person sees: asked for in config, on the new engine, on a server. */
export function cloudDisplayWanted(cfg: { browserEngine?: BrowserEngineConfig }, host: "desktop" | "server" | "container", platform: NodeJS.Platform = process.platform): boolean {
  return cfg.browserEngine?.cloudDisplay === true && browserEngineKind(cfg) === "chrome" && host !== "desktop" && platform === "linux";
}

type ExtensionSettings = { browserEngine?: BrowserEngineConfig; browserProfiles?: ReadonlyArray<{ id: string }> };

export function extensionEnabled(cfg: ExtensionSettings): boolean {
  return cfg.browserEngine?.extension?.enabled === true;
}

/** Security invariant: this does not read the switch, or whether the profile still exists. A profile listed for the
 * extension is never anything else, so turning the feature off refuses its bots a browser instead of opening one here. */
export function isExtensionProfile(cfg: ExtensionSettings, profileId: string | null | undefined): boolean {
  return typeof profileId === "string" && profileId !== "" && (cfg.browserEngine?.extension?.profiles ?? []).includes(profileId);
}

/** The setting as Settings shows it: listed ids that name no browser profile are left out. */
export function extensionConfig(cfg: ExtensionSettings): { enabled: boolean; allowedExtensionIds: string[]; profiles: string[] } {
  const known = new Set((cfg.browserProfiles ?? []).map((profile) => profile.id));
  return {
    enabled: extensionEnabled(cfg),
    allowedExtensionIds: [...(cfg.browserEngine?.extension?.allowedExtensionIds ?? [])],
    profiles: (cfg.browserEngine?.extension?.profiles ?? []).filter((id) => known.has(id)),
  };
}
