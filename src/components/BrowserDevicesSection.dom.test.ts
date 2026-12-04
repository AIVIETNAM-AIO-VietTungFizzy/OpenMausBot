// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Device = { id: string; label: string; online: boolean; enrolledHere: boolean; enrolledBy: string | null };
const fixture = vi.hoisted(() => ({
  extension: undefined as { enabled: boolean; devicesOnline: number; profiles: string[] } | undefined,
  devices: [] as Array<{ id: string; label: string; online: boolean; enrolledHere: boolean; enrolledBy: string | null }>,
  calls: [] as Array<{ path: string; method: string }>,
  refuse: null as number | null,
}));
vi.mock("@/state/store", () => {
  class ApiError extends Error { constructor(message: string, readonly status: number) { super(message); } }
  return {
    ApiError,
    useStore: () => ({ state: { config: { browserEngine: { kind: "engine", ...(fixture.extension ? { extension: fixture.extension } : {}) } } }, dispatch: () => {} }),
    api: async (path: string, init?: { method?: string }) => {
      const method = init?.method ?? "GET";
      fixture.calls.push({ path, method });
      if (fixture.refuse) throw new ApiError("Sign in on the device you are pairing from. A program on this server cannot pair a browser.", fixture.refuse);
      if (method === "POST" && path === "/api/browser-devices/pairing") return { code: "ABCD-EFGH-JKMNP", expiresAt: new Date(2026, 10, 29, 14, 5).getTime() };
      if (method === "DELETE") { fixture.devices = fixture.devices.filter((device) => !path.endsWith(`/${device.id}`)); return { ok: true }; }
      return { devices: fixture.devices };
    },
  };
});
import { BrowserDevicesSection } from "./BrowserDevicesSection";

const device = (over: Partial<Device> = {}): Device => ({ id: "d_1", label: "Work Chrome", online: true, enrolledHere: false, enrolledBy: "Ada's laptop", ...over });
let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.extension = { enabled: true, devicesOnline: 1, profiles: [] };
  fixture.devices = [device()]; fixture.calls = []; fixture.refuse = null;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const render = () => act(async () => root.render(createElement(BrowserDevicesSection)));
const button = (label: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
const click = (label: string) => act(async () => button(label)!.click());

it("is not there, and asks the server nothing, while the feature is off", async () => {
  for (const extension of [undefined, { enabled: false, devicesOnline: 0, profiles: ["work"] }]) {
    fixture.extension = extension;
    await render();
    expect(container.textContent).toBe("");
  }
  expect(fixture.calls).toEqual([]);
});

it("lists each paired browser with whether it is connected and which sign-in paired it", async () => {
  fixture.devices = [device(), device({ id: "d_2", label: "Home Chrome", online: false, enrolledHere: true }), device({ id: "d_3", label: "Old Chrome", online: false, enrolledBy: null })];
  await render();
  const text = container.textContent ?? "";
  expect(text).toContain("My Chrome (Extension)");
  expect(text).toContain("Bots act only in a tab you allow, only while it is shown in its window and visible. You can keep typing elsewhere. Stop any time from the extension.");
  expect(text).toContain("Work Chrome");
  expect(text).toContain("Connected · paired from Ada's laptop");
  expect(text).toContain("Not connected · paired from this device");
  expect(text).toContain("Not connected · paired from a device that is no longer signed in");
  expect(fixture.calls).toEqual([{ path: "/api/browser-devices", method: "GET" }]);
});

it("says so when no browser is paired", async () => {
  fixture.devices = [];
  await render();
  expect(container.textContent).toContain("No browser is paired yet.");
});

it("shows a pairing code, with when it stops working, only while its dialog is open", async () => {
  await render();
  expect(document.body.textContent).not.toContain("ABCD-EFGH-JKMNP");
  await click("Pair a browser");
  expect(fixture.calls.at(-1)).toEqual({ path: "/api/browser-devices/pairing", method: "POST" });
  expect(document.querySelector("[data-browser-device-code]")?.textContent).toBe("ABCD-EFGH-JKMNP");
  expect(document.querySelector("[data-browser-device-address]")?.textContent).toBe(window.location.origin);
  expect(document.body.textContent).toMatch(/The code works once and stops working at .*0?2:05/u);
  fixture.devices = [device(), device({ id: "d_2", label: "New Chrome", enrolledHere: true })];
  await click("Done");
  expect(document.body.textContent).not.toContain("ABCD-EFGH-JKMNP");
  expect(document.querySelector("[data-browser-device-code]")).toBeNull();
  // The list is read again, so a browser paired meanwhile shows up.
  expect(container.textContent).toContain("New Chrome");
});

it("removes a browser only after the person confirms, then reads the list again", async () => {
  await render();
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  window.confirm = confirm;
  await click("Remove");
  expect(confirm).toHaveBeenCalledWith("Remove Work Chrome? Bots can no longer use it until you pair it again.");
  expect(fixture.calls.some((call) => call.method === "DELETE")).toBe(false);
  confirm.mockReturnValue(true);
  await click("Remove");
  expect(fixture.calls.slice(-2)).toEqual([{ path: "/api/browser-devices/d_1", method: "DELETE" }, { path: "/api/browser-devices", method: "GET" }]);
  expect(container.textContent).toContain("No browser is paired yet.");
});

it("says why when the server refuses this sign-in, and offers no pairing", async () => {
  fixture.refuse = 403;
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Sign in on the device you are pairing from");
  expect(button("Pair a browser")?.disabled).toBe(true);
});
