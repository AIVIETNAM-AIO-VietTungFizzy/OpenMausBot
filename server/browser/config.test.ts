import { describe, expect, it } from "vitest";

import { parseStoredConfig } from "../config.ts";
import { browserEngineConfigSchema, browserPaneWanted, cloudDisplayWanted, extensionConfig, extensionEnabled, isExtensionProfile } from "./config.ts";

describe("browser engine proxy configuration", () => {
  it("accepts an unauthenticated SOCKS5 endpoint", () => {
    expect(browserEngineConfigSchema.parse({ egress: { proxy: "socks5://127.0.0.1:1080" } }).egress?.proxy)
      .toBe("socks5://127.0.0.1:1080");
  });

  it("rejects credentials, other protocols, and invalid ports", () => {
    for (const proxy of ["http://127.0.0.1:8080", "socks5://user:pass@proxy.example:1080", "socks5://proxy.example:0", "socks5://proxy.example:65536", "socks5://..example:1080", "socks5://[:::]:1080"]) {
      expect(browserEngineConfigSchema.safeParse({ egress: { proxy } }).success, proxy).toBe(false);
    }
  });
});

describe("the desktop pane setting", () => {
  it("is off unless set, and needs the Chrome engine", () => {
    expect(browserPaneWanted({})).toBe(false);
    expect(browserPaneWanted({ browserEngine: { surface: "pane" } })).toBe(false);
    expect(browserPaneWanted({ browserEngine: { engine: "chrome" } })).toBe(false);
    expect(browserPaneWanted({ browserEngine: { engine: "chrome", surface: "stream" } })).toBe(false);
    expect(browserPaneWanted({ browserEngine: { engine: "chrome", surface: "pane" } })).toBe(true);
    expect(browserEngineConfigSchema.safeParse({ surface: "window" }).success).toBe(false);
    expect(browserEngineConfigSchema.parse({ paneIdentity: "cleaned" }).paneIdentity).toBe("cleaned");
    expect(browserEngineConfigSchema.parse({}).paneIdentity).toBeUndefined();
    expect(browserEngineConfigSchema.safeParse({ paneIdentity: "firefox" }).success).toBe(false);
  });
});

describe("cloud display setting", () => {
  const on = { browserEngine: { engine: "chrome" as const, cloudDisplay: true } };

  it("is off unless asked for", () => {
    expect(browserEngineConfigSchema.parse({}).cloudDisplay).toBeUndefined();
    expect(cloudDisplayWanted({}, "container", "linux")).toBe(false);
    expect(cloudDisplayWanted({ browserEngine: { engine: "chrome" } }, "container", "linux")).toBe(false);
  });

  it("needs the new engine, a server and Linux", () => {
    expect(cloudDisplayWanted(on, "container", "linux")).toBe(true);
    expect(cloudDisplayWanted(on, "server", "linux")).toBe(true);
    expect(cloudDisplayWanted({ browserEngine: { cloudDisplay: true } }, "container", "linux")).toBe(false);
    expect(cloudDisplayWanted(on, "desktop", "linux")).toBe(false);
    expect(cloudDisplayWanted(on, "server", "darwin")).toBe(false);
  });

  it("accepts only a boolean", () => {
    expect(browserEngineConfigSchema.safeParse({ cloudDisplay: "yes" }).success).toBe(false);
  });
});

describe("the companion extension setting", () => {
  const ID = "abcdefghijklmnopabcdefghijklmnop";
  const profiles = [{ id: "mine" }, { id: "work" }];

  it("is off unless enabled", () => {
    expect(browserEngineConfigSchema.parse({}).extension).toBeUndefined();
    expect(extensionEnabled({})).toBe(false);
    expect(extensionEnabled({ browserEngine: { extension: {} } })).toBe(false);
    expect(extensionEnabled({ browserEngine: { extension: { enabled: false, profiles: ["mine"] } } })).toBe(false);
    expect(extensionEnabled({ browserEngine: { extension: { enabled: true } } })).toBe(true);
    expect(extensionConfig({})).toEqual({ enabled: false, allowedExtensionIds: [], profiles: [] });
  });

  it("keeps a listed profile the extension's whether or not the feature is on", () => {
    for (const enabled of [true, false, undefined]) {
      const cfg = { browserProfiles: profiles, browserEngine: { extension: { ...(enabled === undefined ? {} : { enabled }), profiles: ["mine"] } } };
      expect(isExtensionProfile(cfg, "mine")).toBe(true);
      expect(isExtensionProfile(cfg, "work")).toBe(false);
      expect(isExtensionProfile(cfg, undefined)).toBe(false);
      expect(isExtensionProfile(cfg, "")).toBe(false);
    }
  });

  it("leaves a listed id that names no profile out of what Settings shows, and still never opens a browser for it", () => {
    const cfg = { browserProfiles: profiles, browserEngine: { extension: { enabled: true, allowedExtensionIds: [ID], profiles: ["mine", "deleted"] } } };
    expect(extensionConfig(cfg)).toEqual({ enabled: true, allowedExtensionIds: [ID], profiles: ["mine"] });
    expect(isExtensionProfile(cfg, "deleted")).toBe(true);
  });

  it("rejects an id that is not a Chrome extension id", () => {
    expect(browserEngineConfigSchema.safeParse({ extension: { allowedExtensionIds: [ID] } }).success).toBe(true);
    for (const bad of ["ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP", "abcdefghijklmnopabcdefghijklmnoq", "abc", `${ID}a`]) {
      expect(browserEngineConfigSchema.safeParse({ extension: { allowedExtensionIds: [bad] } }).success, bad).toBe(false);
    }
    expect(browserEngineConfigSchema.safeParse({ extension: { allowedExtensionIds: Array(5).fill(ID) } }).success).toBe(false);
    expect(browserEngineConfigSchema.safeParse({ extension: { enabled: "yes" } }).success).toBe(false);
  });

  it("leaves the browser profile schema as it was: a profile is still Chrome and nothing else", () => {
    const profile = { id: "mine", name: "Mine", browser: "chrome" };
    expect(parseStoredConfig({ browserProfiles: [profile] }).browserProfiles?.[0]?.browser).toBe("chrome");
    expect(() => parseStoredConfig({ browserProfiles: [{ ...profile, browser: "extension" }] })).toThrow();
    expect(parseStoredConfig({ browserProfiles: [profile], browserEngine: { extension: { enabled: true, profiles: ["mine"] } } }).browserEngine?.extension)
      .toEqual({ enabled: true, profiles: ["mine"] });
  });
});
