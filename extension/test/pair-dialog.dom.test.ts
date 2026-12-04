// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { readPairDialog } from "../src/pair-page.ts";

const dialog = (code = "ABCD-EFGH-JKLMN") => `<div role="dialog" aria-modal="true"><div data-browser-device-pair="">
  <dd data-browser-device-address="">https://omb.example.com</dd><dd data-browser-device-code="">${code}</dd></div></div>`;
/** happy-dom lays nothing out: every element counts as drawn unless marked hidden. */
const drawn = () => { for (const el of document.querySelectorAll("*")) (el as HTMLElement).getClientRects = () => (el.hasAttribute("hidden") ? [] : [{}]) as unknown as DOMRectList; };
const read = (html: string) => { document.body.innerHTML = html; drawn(); return readPairDialog(); };

afterEach(() => { document.body.innerHTML = ""; });

describe("reading the Pair dialog from the tab", () => {
  it("reads the one open, drawn dialog", () => {
    expect(read(dialog())).toEqual({ code: "ABCD-EFGH-JKLMN", address: "https://omb.example.com" });
  });

  it("reads nothing when anything else on the page carries the same marks, or the dialog is not an open modal", () => {
    const planted = `<svg><g data-browser-device-code="">ZZZZ-ZZZZ-ZZZZZ</g></svg>`;
    expect(read(dialog() + planted)).toEqual({ code: null, address: null });
    expect(read(dialog() + dialog("YYYY-YYYY-YYYYY"))).toEqual({ code: null, address: null });
    expect(read(dialog().replace('aria-modal="true"', ""))).toEqual({ code: null, address: null });
    expect(read(`<div data-browser-device-pair=""></div>${dialog().replace(" data-browser-device-pair=\"\"", "")}`)).toEqual({ code: null, address: null });
    expect(read(dialog().replace('<dd data-browser-device-code="">', '<dd hidden data-browser-device-code="">'))).toEqual({ code: null, address: null });
    expect(read("<p>nothing here</p>")).toEqual({ code: null, address: null });
  });
});
