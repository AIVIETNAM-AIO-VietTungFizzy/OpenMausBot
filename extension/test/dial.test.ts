import { describe, expect, it } from "vitest";

import { linkAddress } from "../src/dial.ts";

describe("where the extension may connect", () => {
  it("dials the saved server over wss, at the device link's path", () => {
    expect(linkAddress("https://omb.example.com")).toEqual({ url: "wss://omb.example.com/api/browser-devices/link", wsOrigin: "wss://omb.example.com" });
    expect(linkAddress(" https://omb.example.com:8443/some/page?x=1 ")).toEqual({ url: "wss://omb.example.com:8443/api/browser-devices/link", wsOrigin: "wss://omb.example.com:8443" });
  });

  it("refuses anything without TLS, on this computer or on a private network", () => {
    for (const address of ["http://omb.example.com", "ws://omb.example.com", "wss://omb.example.com", "https://localhost:8799", "https://127.0.0.1:8799", "https://192.168.1.10", "https://[::1]:8799",
      "https://omb.local", "https://intranet", "not an address", "", "javascript:alert(1)", "https://user:pass@omb.example.com"]) {
      expect(linkAddress(address), address).toHaveProperty("error");
    }
  });
});
