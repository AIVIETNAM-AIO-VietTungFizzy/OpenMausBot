import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pairOffer } from "../src/pair-page.ts";

const CODE = "ABCD-EFGH-JKLMN";

describe("pairing with one click from the server's own Pair dialog", () => {
  it("offers the tab's own origin and the code its dialog shows", () => {
    expect(pairOffer("https://omb.example.com/settings#pair-browser", { code: ` ${CODE} `, address: "https://omb.example.com" })).toEqual({ server: "https://omb.example.com", code: CODE });
    // Without the dialog's mark in the tab's address: a code-shaped element elsewhere on the server's pages is not offered.
    expect(pairOffer("https://omb.example.com/settings", { code: CODE, address: "https://omb.example.com" })).toBeNull();
    expect(pairOffer("https://omb.example.com/#pair-browser-x", { code: CODE, address: "https://omb.example.com" })).toBeNull();
  });

  it("offers nothing when the page names another server than the tab is on", () => {
    expect(pairOffer("https://look-alike.example.net/#pair-browser", { code: CODE, address: "https://omb.example.com" })).toBeNull();
    expect(pairOffer("https://omb.example.com/#pair-browser", { code: CODE, address: "https://omb.example.com.evil.example" })).toBeNull();
    expect(pairOffer("https://omb.example.com/#pair-browser", { code: CODE, address: null })).toBeNull();
  });

  it("offers nothing for an address the extension may never dial, or without a well-formed code", () => {
    for (const url of ["http://omb.example.com/", "https://192.168.1.5/", "https://localhost/", "chrome://settings/", "file:///tmp/x.html", "https://user:pw@omb.example.com/", undefined]) {
      expect(pairOffer(url && `${url}#pair-browser`, { code: CODE, address: url ? new URL(url).origin : "" }), String(url)).toBeNull();
    }
    for (const code of ["", "hello", "ABCD", null, 42]) expect(pairOffer("https://omb.example.com/#pair-browser", { code, address: "https://omb.example.com" }), String(code)).toBeNull();
    expect(pairOffer("https://omb.example.com/#pair-browser", null)).toBeNull();
  });
});

describe("what the extension asks Chrome for", () => {
  it("is the debugger, its own storage and alarms, and the tab in front only when its button is clicked: no host access, no content scripts", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as Record<string, unknown>;
    expect(manifest.permissions).toEqual(["debugger", "storage", "alarms", "activeTab", "scripting"]);
    for (const key of ["host_permissions", "optional_permissions", "optional_host_permissions", "content_scripts", "web_accessible_resources"]) expect(manifest, key).not.toHaveProperty(key);
  });
});
