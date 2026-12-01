import { describe, expect, it } from "vitest";

import { addressClass } from "../../electron/egress-addresses.mjs";
import { formatRef, parseRef } from "./refs.ts";
import { classifyUrl, inScope, navigationRefusal } from "./scope.ts";

describe("which pages the extension may touch", () => {
  it.each([
    "chrome://settings", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html", "devtools://devtools/bundled/inspector.html",
    "file:///x", "data:,x", "javascript:1", "view-source:https://a", "about:config", "ftp://a.example/", "not a url", "",
    "http://10.0.0.1/", "http://172.16.0.1/", "http://192.168.1.2/", "http://169.254.1.1/", "http://127.1/", "http://2130706433/",
    "http://0x7f000001/", "http://0177.0.0.1/", "http://100.64.0.1/", "http://0.0.0.0/",
    "http://[::1]/", "http://[::ffff:10.0.0.1]/", "http://[fe80::1]/", "http://[fd00::1]/", "http://[::]/", "http://[64:ff9b::a00:1]/",
    "http://[2002:a00:1::]/", "http://[::ffff:0:7f00:1]/", "http://[::ffff:0:a00:1]/", "http://[fec0::1]/", "http://192.0.0.8/",
    "http://localhost.localdomain/", "http://box.localdomain/",
    "http://localhost/", "http://LOCALHOST./", "http://a.localhost/", "http://printer.local/", "http://nas.home.arpa/", "http://intranet/",
    "http://db.internal/",
    "https://chromewebstore.google.com/x", "https://chrome.google.com/webstore",
    "https://user:pass@example.com/",
  ])("refuses %s", (url) => {
    expect(classifyUrl(url)).toBe("restricted_url");
  });

  it.each(["about:blank", "https://example.com/a?b", "http://example.com:8080/", "https://8.8.8.8/", "https://[2606:4700::1111]/", "http://[::ffff:8.8.8.8]/", "http://[::ffff:0:808:808]/", "https://192.0.1.1/", "https://192.1.0.1/", "https://localdomain.example/"])("allows %s", (url) => {
    expect(classifyUrl(url)).toBe("ok");
  });

  it("agrees with the egress gate on literal addresses", () => {
    const none = { check: () => false };
    const corpus = [
      "127.0.0.1", "127.255.255.254", "10.1.2.3", "172.16.0.1", "172.31.255.255", "172.32.0.1", "192.168.0.1", "192.169.0.1", "169.254.169.254",
      "169.254.0.1", "100.64.0.1", "100.128.0.1", "8.8.8.8", "1.1.1.1", "0.0.0.0", "224.0.0.1", "198.18.0.1",
      "::1", "fe80::1", "fd00::1", "fc00::1", "2606:4700::1111", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "64:ff9b::808:808",
      "2002:a00:1::", "2002:808:808::", "2001::1", "ff02::1",
    ];
    for (const address of corpus) {
      const url = address.includes(":") ? `http://[${address}]/` : `http://${address}/`;
      const local = addressClass(address, none) !== "public";
      expect([address, classifyUrl(url)]).toEqual([address, local ? "restricted_url" : "ok"]);
    }
  });

  it("keeps scope to the exact origin", () => {
    const scope = { origins: ["https://app.example.com"] };
    expect(inScope("https://app.example.com/a/b?c#d", scope)).toBe(true);
    expect(inScope("https://sub.app.example.com/", scope)).toBe(false);
    expect(inScope("https://example.com/", scope)).toBe(false);
    expect(inScope("http://app.example.com/", scope)).toBe(false);
    expect(inScope("https://app.example.com:8443/", scope)).toBe(false);
    expect(inScope("https://app.example.com.evil.test/", scope)).toBe(false);
    expect(inScope("about:blank", scope)).toBe(false);
  });

  it("says why a navigation is refused", () => {
    const scope = { origins: ["https://app.example.com"] };
    expect(navigationRefusal("https://app.example.com/next", scope)).toBeNull();
    expect(navigationRefusal("https://other.example.com/", scope)).toBe("out_of_scope");
    expect(navigationRefusal("http://192.168.1.1/", scope)).toBe("restricted_url");
    expect(navigationRefusal("about:blank", scope)).toBe("restricted_url");
    expect(navigationRefusal("javascript:alert(1)", scope)).toBe("restricted_url");
  });
});

describe("refs", () => {
  it("round-trips and rejects anything malformed", () => {
    expect(formatRef(3, 12)).toBe("s3e12");
    expect(parseRef("s3e12")).toEqual({ snapGen: 3, n: 12 });
    expect(parseRef(" @s3e12 ")).toEqual({ snapGen: 3, n: 12 });
    for (const bad of ["e12", "s0e1", "s1e0", "s1e", "s-1e2", "s1e2x", "S1E2", "", "s1e1234567"]) expect(parseRef(bad)).toBeNull();
  });
});
