import { describe, expect, it } from "vitest";

import { MAX_SNAPSHOT_LINES, UNREADABLE_FRAME, formatRead, formatSnapshot, nameHash, refIdentity, type AXNode, type FrameInput } from "./observe.ts";
import { parseRef } from "./refs.ts";

const APP = "https://app.example.com";
const scope = { origins: [APP] };

const node = (nodeId: string, role: string, name: string, extra: Partial<AXNode> = {}): AXNode => ({ nodeId, role: { value: role }, name: { value: name }, ...extra });

function page(children: AXNode[], extra: Partial<FrameInput> = {}): FrameInput {
  const root = node("root", "RootWebArea", "Page", { childIds: children.filter((child) => !child.parentId).map((child) => child.nodeId) });
  return { frameId: "main", loaderId: "L1", origin: APP, nodes: [root, ...children.map((child) => ({ parentId: "root", ...child }))], ...extra };
}

describe("what a bot is shown of a granted tab", () => {
  it("masks sensitive values in the snapshot and in the text", () => {
    const frame = page([
      node("u", "textbox", "Email", { backendDOMNodeId: 1, value: { value: "ada@example.com" } }),
      node("p", "textbox", "Password", { backendDOMNodeId: 2, value: { value: "hunter2" } }),
      node("o", "textbox", "Code", { backendDOMNodeId: 3, value: { value: "424242" } }),
      node("n", "textbox", "Notes", { backendDOMNodeId: 4, value: { value: "kept" } }),
    ], { inputs: { 1: { type: "email", hints: ["email"] }, 2: { type: "password", hints: [] }, 3: { type: "text", hints: ["one-time-code"] } } });
    const snapshot = formatSnapshot([frame], { snapGen: 1, navGen: 0, scope });
    const read = formatRead([frame], scope);
    for (const shown of [snapshot.text, read.text]) {
      expect(shown).toContain("ada@example.com");
      expect(shown).not.toContain("hunter2");
      expect(shown).not.toContain("424242");
      expect(shown).not.toContain("kept");
    }
    expect(snapshot.text).toContain('- textbox "Password" [ref=s1e2] [value=••••]');
    expect(snapshot.text).toContain('- textbox "Notes" [ref=s1e4] [value=••••]');
  });

  it("masks a field by the name it is announced by, when no attribute says what it holds", () => {
    const plain = { type: "text", hints: [null, null, null, null, null] };
    const frame = page([
      node("p", "textbox", "Password", { backendDOMNodeId: 1, value: { value: "hunter2" } }),
      node("r", "textbox", "Recovery code", { backendDOMNodeId: 2, value: { value: "ABCD-1234" } }),
      node("s", "textbox", "Security code", { backendDOMNodeId: 3, value: { value: "737" } }),
      node("c", "textbox", "City", { backendDOMNodeId: 4, value: { value: "Hanoi" } }),
    ], { inputs: { 1: plain, 2: plain, 3: plain, 4: plain } });
    for (const shown of [formatSnapshot([frame], { snapGen: 1, navGen: 0, scope }).text, formatRead([frame], scope).text]) {
      for (const secret of ["hunter2", "ABCD-1234", "737"]) expect(shown).not.toContain(secret);
      expect(shown).toContain("Hanoi");
    }
  });

  it("prints nothing of a frame outside the grant, in the snapshot or the text", () => {
    const main = page([
      node("b", "button", "Pay", { backendDOMNodeId: 1 }),
      node("f", "Iframe", "ad", { backendDOMNodeId: 9 }),
      node("g", "Iframe", "widget", { backendDOMNodeId: 10 }),
    ], { childFrames: { 9: "other", 10: "same" } });
    const other: FrameInput = { frameId: "other", loaderId: "L2", origin: "https://ads.example.net", nodes: [node("r", "RootWebArea", "", { childIds: ["s"] }), node("s", "button", "SECRET OFFER", { parentId: "r", backendDOMNodeId: 5 })] };
    const same: FrameInput = { frameId: "same", loaderId: "L3", origin: APP, nodes: [node("r", "RootWebArea", "", { childIds: ["s"] }), node("s", "button", "Inside", { parentId: "r", backendDOMNodeId: 6 })] };
    const snapshot = formatSnapshot([main, other, same], { snapGen: 2, navGen: 1, scope });
    const read = formatRead([main, other, same], scope);
    for (const shown of [snapshot.text, read.text]) {
      expect(shown).toContain(UNREADABLE_FRAME);
      expect(shown).not.toContain("SECRET OFFER");
      expect(shown).toContain("Inside");
    }
    expect(snapshot.refs.map((ref) => ref.frameId)).toEqual(["main", "same"]);
    expect(formatSnapshot([main, { ...other, nodes: "excluded" }, same], { snapGen: 2, navGen: 1, scope }).text).toBe(snapshot.text);
  });

  it("shows nothing when the main frame itself is outside the grant", () => {
    const main = page([node("b", "button", "Elsewhere", { backendDOMNodeId: 1 })], { origin: "https://other.example.org" });
    const snapshot = formatSnapshot([main], { snapGen: 1, navGen: 0, scope });
    expect(snapshot.text).toBe(`- page ${UNREADABLE_FRAME}`);
    expect(snapshot.refs).toEqual([]);
    expect(formatRead([main], scope).text).not.toContain("Elsewhere");
  });

  it("stops at its caps and says so", () => {
    const many = Array.from({ length: 6_000 }, (_, i) => node(`n${i}`, "button", `Button number ${i} with a fairly long accessible name`, { backendDOMNodeId: i + 1 }));
    const snapshot = formatSnapshot([page(many)], { snapGen: 1, navGen: 0, scope });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.text.split("\n").length).toBeLessThanOrEqual(MAX_SNAPSHOT_LINES + 1);
    expect(snapshot.text.length).toBeLessThanOrEqual(20_000 + 100);
    const read = formatRead([page(many)], scope);
    expect(read.truncated).toBe(true);
    expect(read.text.length).toBeLessThanOrEqual(20_000);
  });

  it("gives each ref its snapshot and the document it came from", () => {
    const frame = page([node("a", "link", "Home", { backendDOMNodeId: 7 }), node("b", "button", "Send", { backendDOMNodeId: 8 })]);
    const { refs } = formatSnapshot([frame], { snapGen: 4, navGen: 2, scope });
    expect(refs).toEqual([
      { ref: "s4e1", snapGen: 4, navGen: 2, frameId: "main", loaderId: "L1", frameOrigin: APP, backendNodeId: 7, role: "link", nameHash: nameHash("Home") },
      { ref: "s4e2", snapGen: 4, navGen: 2, frameId: "main", loaderId: "L1", frameOrigin: APP, backendNodeId: 8, role: "button", nameHash: nameHash("Send") },
    ]);
    expect(refIdentity({ role: { value: "button" }, name: { value: "Send" } })).toEqual({ role: "button", nameHash: nameHash("Send") });
    expect(nameHash("Send")).not.toBe(nameHash("Delete"));
  });

  it("restarts numbering under a new snapshot generation", () => {
    const frame = page([node("a", "button", "One", { backendDOMNodeId: 7 })]);
    const first = formatSnapshot([frame], { snapGen: 1, navGen: 0, scope });
    const second = formatSnapshot([frame], { snapGen: 2, navGen: 0, scope });
    expect(first.refs[0]!.ref).toBe("s1e1");
    expect(second.refs[0]!.ref).toBe("s2e1");
    expect(parseRef(second.refs[0]!.ref)).toEqual({ snapGen: 2, n: 1 });
  });

  it("gives no ref to an element Chrome cannot name by node", () => {
    const { text, refs } = formatSnapshot([page([node("a", "button", "Ghost")])], { snapGen: 1, navGen: 0, scope });
    expect(text).toBe('- button "Ghost"');
    expect(refs).toEqual([]);
  });
});
