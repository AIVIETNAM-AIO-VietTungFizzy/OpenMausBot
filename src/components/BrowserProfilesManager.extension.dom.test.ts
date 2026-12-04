// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Call = { path: string; method: string; body?: unknown };
const fixture = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body?: unknown }>,
  listed: [] as string[],
  refuse: null as { status: number; message: string } | null,
  dispatched: [] as unknown[],
}));
vi.mock("@/lib/shared-session", () => ({ readSharedSessionState: async () => ({ kind: "session", id: "s", label: "Laptop", scopes: ["admin", "client"], expiresAt: 0 }) }));
vi.mock("./SignedInSites", () => ({ SignedInSites: () => null }));
vi.mock("@/state/store", () => {
  class ApiError extends Error { constructor(message: string, readonly status: number) { super(message); } }
  const config = () => ({ browserProfiles: [{ id: "work", name: "Work" }], browserEngine: { kind: "engine", myChrome: false, extension: { enabled: true, devicesOnline: 0, profiles: [...fixture.listed] } } });
  return {
    ApiError,
    api: async (path: string, init?: { method?: string; body?: string }) => {
      fixture.calls.push({ path, method: init?.method ?? "GET", ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
      if (path === "/api/browser-devices/profiles") {
        if (fixture.refuse) throw new ApiError(fixture.refuse.message, fixture.refuse.status);
        fixture.listed = (JSON.parse(init!.body!) as { extension: boolean }).extension ? ["work"] : [];
        return { ok: true };
      }
      return config();
    },
    useStore: () => ({ state: { config: config(), bots: [{ id: "pepper", name: "Pepper", browserProfile: "work" }] }, dispatch: (action: unknown) => fixture.dispatched.push(action), flushBotPatches: async () => {} }),
  };
});
import { BrowserProfilesManager } from "./BrowserProfilesManager";

let container: HTMLDivElement, root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.calls = []; fixture.listed = []; fixture.refuse = null; fixture.dispatched = [];
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
  await act(async () => root.render(createElement(BrowserProfilesManager)));
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

async function choose(value: string) {
  const select = container.querySelector<HTMLSelectElement>("select")!;
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const writes = (): Call[] => fixture.calls.filter((call) => call.method !== "GET");

it("lists a profile for the extension through the server's own route, then reads the settings again", async () => {
  await choose("extension");
  expect(fixture.calls).toEqual([
    { path: "/api/browser-devices/profiles", method: "POST", body: { profileId: "work", extension: true } },
    { path: "/api/config", method: "GET" },
  ]);
  expect(fixture.dispatched).toHaveLength(1);
});

it("takes a profile off the extension the same way, and never by writing the settings itself", async () => {
  fixture.listed = ["work"];
  await act(async () => root.render(createElement(BrowserProfilesManager)));
  await choose("");
  expect(writes()).toEqual([{ path: "/api/browser-devices/profiles", method: "POST", body: { profileId: "work", extension: false } }]);
});

it("shows why the server refused, and changes nothing", async () => {
  fixture.listed = ["work"];
  fixture.refuse = { status: 409, message: "Still used by Pepper. Give that bot another browser first, then change this." };
  await act(async () => root.render(createElement(BrowserProfilesManager)));
  await choose("");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Still used by Pepper");
  expect(writes()).toHaveLength(1);
  expect(fixture.listed).toEqual(["work"]);
});
