import { describe, expect, it } from "vitest";

import {
  ACTION_PARAMS, ACTIONS, MAX_FRAME_BYTES, MAX_PREAUTH_FRAME_BYTES, MAX_TEXT_CHARS, linkSigningInput, pairSigningInput, parseFrame, parseServerFrame, resultSchema,
} from "./protocol.ts";

const SIG = "A".repeat(86);
const NONCE = "n".repeat(43);
const act = (over: Record<string, unknown> = {}) => ({
  v: 1, type: "act", linkId: "l_1", seq: 1, id: "a_1", leaseId: "le_1", grantId: "g_1", botId: "bot", turn: { threadId: "t", generation: "gen" },
  navGen: 0, snapGen: 1, deadline: 1_700_000_000_000, action: "click", params: { ref: "s1e2" }, ...over,
});
const result = (over: Record<string, unknown>) => ({ v: 1, type: "result", id: "a_1", navGen: 0, snapGen: 1, ...over });

describe("the browser-device protocol", () => {
  it("rejects an unknown action, extra params and an oversize pre-auth frame", () => {
    expect(parseServerFrame(JSON.stringify(act({ action: "eval", params: {} }))).ok).toBe(false);
    expect(parseServerFrame(JSON.stringify(act({ params: { ref: "s1e2", x: 1 } }))).ok).toBe(false);
    expect(parseServerFrame(JSON.stringify(act({ extra: true }))).ok).toBe(false);
    expect(parseServerFrame(JSON.stringify(act())).ok).toBe(true);
    const big = JSON.stringify({ v: 1, type: "auth", deviceId: "d", sig: SIG, pad: "x".repeat(MAX_PREAUTH_FRAME_BYTES) });
    expect(parseFrame(big, { preAuth: true })).toEqual({ ok: false, error: "too_large" });
  });

  it("takes only auth and pair before authentication", () => {
    expect(parseFrame(JSON.stringify({ v: 1, type: "auth", deviceId: "d_1", sig: SIG }), { preAuth: true }).ok).toBe(true);
    expect(parseFrame(JSON.stringify({ v: 1, type: "heartbeat" }), { preAuth: true })).toEqual({ ok: false, error: "unknown_type" });
    expect(parseFrame(JSON.stringify({ v: 2, type: "auth", deviceId: "d_1", sig: SIG }), { preAuth: true })).toEqual({ ok: false, error: "version" });
    expect(parseFrame("{", { preAuth: true })).toEqual({ ok: false, error: "not_json" });
  });

  it("never accepts a private key in a pairing", () => {
    const publicKey = { kty: "EC", crv: "P-256", x: "x".repeat(43), y: "y".repeat(43) };
    const pair = { v: 1, type: "pair", code: "ABCD-EFGH-JKLM", publicKey, label: "Chrome", sig: SIG };
    expect(parseFrame(JSON.stringify(pair), { preAuth: true }).ok).toBe(true);
    expect(parseFrame(JSON.stringify({ ...pair, publicKey: { ...publicKey, d: "d".repeat(43) } }), { preAuth: true }).ok).toBe(false);
  });

  it("does not parse the server's own outcomes as result frames", () => {
    for (const outcome of ["unknown", "not_sent"]) expect(resultSchema.safeParse(result({ outcome })).success).toBe(false);
    expect(parseFrame(JSON.stringify(result({ outcome: "unknown" }))).ok).toBe(false);
    expect(parseFrame(JSON.stringify(result({ outcome: "done" }))).ok).toBe(true);
    expect(parseFrame(JSON.stringify(result({ outcome: "dispatched", verified: null }))).ok).toBe(true);
    expect(parseFrame(JSON.stringify(result({ outcome: "dispatched" }))).ok).toBe(false);
    expect(parseFrame(JSON.stringify(result({ outcome: "refused", code: "stale_ref" }))).ok).toBe(true);
    expect(parseFrame(JSON.stringify(result({ outcome: "refused", code: "reconcile_required" }))).ok).toBe(false);
    expect(parseFrame(JSON.stringify(result({ outcome: "failed", code: "cdp_error", partial: true }))).ok).toBe(true);
  });

  it("fits the largest result its schema allows inside one frame, however the text escapes", () => {
    const worst = JSON.stringify(result({ outcome: "done", data: { text: "\u0001".repeat(MAX_TEXT_CHARS + 2_000), url: "h".repeat(2_048), title: "t".repeat(200), truncated: true } }));
    expect(new TextEncoder().encode(worst).length).toBeLessThan(MAX_FRAME_BYTES);
    expect(parseFrame(worst).ok).toBe(true);
    expect(parseFrame(JSON.stringify(result({ outcome: "done", data: { text: "x".repeat(MAX_TEXT_CHARS + 2_001) } }))).ok).toBe(false);
  });

  it("keeps a frame to its direction", () => {
    expect(parseFrame(JSON.stringify(act())).ok).toBe(false);
    expect(parseServerFrame(JSON.stringify({ v: 1, type: "grant", grantId: "g", botId: "b", origin: "https://a.example", scopeOrigins: ["https://a.example"], expiresAt: 1 })).ok).toBe(false);
  });

  it("validates each action's params strictly", () => {
    expect(Object.keys(ACTION_PARAMS).sort()).toEqual([...ACTIONS].sort());
    expect(ACTION_PARAMS.click.safeParse({ ref: "e12" }).success).toBe(false);
    expect(ACTION_PARAMS.click.safeParse({ ref: "s3e12" }).success).toBe(true);
    expect(ACTION_PARAMS.navigate.safeParse({ url: "https://a.example/", reload: true }).success).toBe(false);
    expect(ACTION_PARAMS.wait.safeParse({}).success).toBe(false);
    expect(ACTION_PARAMS.wait.safeParse({ ms: 60_000 }).success).toBe(false);
    expect(ACTION_PARAMS.scroll.safeParse({ dy: 600 }).success).toBe(true);
  });

  it("lets a key press hold Shift with one character only, and takes no Tab and no chord", () => {
    expect(ACTION_PARAMS.press.safeParse({ key: "Enter" }).success).toBe(true);
    expect(ACTION_PARAMS.press.safeParse({ key: "Delete" }).success).toBe(true);
    expect(ACTION_PARAMS.press.safeParse({ key: "-", modifiers: ["Shift"] }).success).toBe(true);
    expect(ACTION_PARAMS.press.safeParse({ key: "q", modifiers: ["Shift"] }).success).toBe(true);
    for (const key of ["Tab", "Delete", "Enter", "ArrowDown"]) expect(ACTION_PARAMS.press.safeParse({ key, modifiers: ["Shift"] }).success, key).toBe(false);
    expect(ACTION_PARAMS.press.safeParse({ key: "Tab" }).success).toBe(false);
    for (const key of ["a", "c", "v", "w", "t", "l"]) for (const modifier of ["Control", "Meta", "Alt"]) expect(ACTION_PARAMS.press.safeParse({ key, modifiers: [modifier] }).success, `${modifier}+${key}`).toBe(false);
    expect(ACTION_PARAMS.press.safeParse({ key: "a", modifiers: ["Shift", "Shift"] }).success).toBe(false);
    expect(ACTION_PARAMS.press.safeParse({ key: "F12" }).success).toBe(false);
  });

  it("separates the link and pairing signing inputs", () => {
    const link = linkSigningInput("srv", "wss://omb.example", NONCE, "same");
    const pair = pairSigningInput("srv", "wss://omb.example", NONCE, "same");
    expect(link).not.toBe(pair);
    expect(link).toBe(`omb-link-v1|srv|wss://omb.example|${NONCE}|same`);
    expect(linkSigningInput("srv", "wss://other.example", NONCE, "same")).not.toBe(link);
    expect(() => linkSigningInput("srv|x", "wss://omb.example", NONCE, "d")).toThrow();
    expect(() => pairSigningInput("srv", "", NONCE, "h")).toThrow();
  });
});
