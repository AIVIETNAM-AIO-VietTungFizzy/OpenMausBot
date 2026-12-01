import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { linkSigningInput } from "../../../shared/browser-device/protocol.ts";
import { BrowserDeviceRegistry, PAIRING_TTL_MS, pairingCodeHash, verifyDeviceSignature } from "./registry.ts";
import { testDeviceKey } from "./testing-keys.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-browser-devices-"));
  dirs.push(dir);
  const clock = { now: 1_700_000_000_000 };
  const file = join(dir, "browser-devices.json");
  return { file, clock, registry: new BrowserDeviceRegistry({ file, now: () => clock.now }) };
}

const CREATOR = { sessionId: "sess-owner", principal: "p_owner" };

describe("pairing codes", () => {
  it("work once, for ten minutes", () => {
    const { registry, clock } = fixture();
    const first = registry.openPairing(CREATOR);
    expect(first.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{5}$/u);
    expect(first.expiresAt).toBe(clock.now + PAIRING_TTL_MS);
    expect(registry.consumeCode(first.code.toLowerCase().replaceAll("-", " "), "a")).toEqual({ ok: true, principal: "p_owner", enrolledSessionId: "sess-owner" });
    expect(registry.consumeCode(first.code, "a")).toEqual({ ok: false, status: 400 });
    const late = registry.openPairing(CREATOR);
    clock.now += PAIRING_TTL_MS;
    expect(registry.consumeCode(late.code, "b")).toEqual({ ok: false, status: 400 });
  });

  it("give one success to two frames racing with one code", () => {
    const { registry } = fixture();
    const { code } = registry.openPairing(CREATOR);
    const results = [registry.consumeCode(code, "a"), registry.consumeCode(code, "b")];
    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it("lock a source out after five wrong codes in five minutes", () => {
    const { registry, clock } = fixture();
    const { code } = registry.openPairing(CREATOR);
    for (let i = 0; i < 5; i++) expect(registry.consumeCode(`WRONG-${i}`, "attacker")).toEqual({ ok: false, status: 400 });
    expect(registry.consumeCode(code, "attacker")).toEqual({ ok: false, status: 429 });
    expect(registry.consumeCode(code, "someone-else").ok).toBe(true);
    const again = registry.openPairing(CREATOR);
    clock.now += 5 * 60_000 + 1;
    expect(registry.consumeCode(again.code, "attacker").ok).toBe(true);
  });

  it("void every open code after twenty wrong codes from any sources in ten minutes", () => {
    const { registry, clock } = fixture();
    const { code } = registry.openPairing(CREATOR);
    for (let i = 0; i < 20; i++) expect(registry.consumeCode("WRONG", `rotating-${i}`)).toEqual({ ok: false, status: 400 });
    expect(registry.consumeCode(code, "owner")).toEqual({ ok: false, status: 429 });
    expect(registry.pairingLocked()).toBe(true);
    expect(() => registry.openPairing(CREATOR)).toThrow(/Pairing is paused/u);
    clock.now += 10 * 60_000 + 1;
    expect(registry.pairingLocked()).toBe(false);
    expect(registry.consumeCode(code, "owner")).toEqual({ ok: false, status: 400 });
    expect(registry.consumeCode(registry.openPairing(CREATOR).code, "owner").ok).toBe(true);
  });

  it("are refused past the open limit, and go with the session that made them", () => {
    const { registry } = fixture();
    const codes = Array.from({ length: 16 }, () => registry.openPairing(CREATOR).code);
    expect(() => registry.openPairing(CREATOR)).toThrow(/Too many pairing codes/u);
    registry.revokeEnrolledBy("sess-owner");
    expect(registry.consumeCode(codes[0]!, "a")).toEqual({ ok: false, status: 400 });
  });
});

describe("paired devices", () => {
  it("verify only their own key, over exactly the signed input, until revoked", async () => {
    const { registry } = fixture();
    const key = await testDeviceKey();
    const other = await testDeviceKey();
    const device = await registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "  Work Chrome  " });
    expect(device.label).toBe("Work Chrome");
    const input = linkSigningInput("srv", "wss://omb.example", "n".repeat(43), device.id);
    expect((await registry.verifyLink(device.id, input, await key.sign(input)))?.id).toBe(device.id);
    expect(await registry.verifyLink(device.id, input, await other.sign(input))).toBeNull();
    const relayed = linkSigningInput("srv", "wss://evil.example", "n".repeat(43), device.id);
    expect(await registry.verifyLink(device.id, input, await key.sign(relayed))).toBeNull();
    expect(await registry.verifyLink("d_unknown", input, await key.sign(input))).toBeNull();
    expect(await registry.verifyLink(device.id, input, "A".repeat(86))).toBeNull();
    expect(registry.revoke(device.id, "owner")).toBe(true);
    expect(registry.revoke(device.id, "owner")).toBe(false);
    expect(await registry.verifyLink(device.id, input, await key.sign(input))).toBeNull();
  });

  it("refuse a key that is not a P-256 point", async () => {
    const { registry } = fixture();
    const bad = { kty: "EC" as const, crv: "P-256" as const, x: "A".repeat(43), y: "A".repeat(43) };
    await expect(registry.enroll({ principal: "p", enrolledSessionId: "s", publicKey: bad, label: "x" })).rejects.toThrow();
    expect(registry.list("p")).toEqual([]);
    expect(await verifyDeviceSignature(bad, "x", "A".repeat(86))).toBe(false);
  });

  it("are revoked with the session that enrolled them, and say so", async () => {
    const { registry } = fixture();
    const key = await testDeviceKey();
    const mine = await registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "A" });
    const theirs = await registry.enroll({ principal: "p_other", enrolledSessionId: "sess-other", publicKey: key.publicKey, label: "B" });
    const revoked: string[] = [];
    registry.onRevoked((id) => revoked.push(id));
    expect(registry.revokeEnrolledBy("sess-owner")).toEqual([mine.id]);
    expect(revoked).toEqual([mine.id]);
    expect(registry.list("p_owner")).toEqual([]);
    expect(registry.list("p_other").map((device) => device.id)).toEqual([theirs.id]);
    expect(registry.list("p_other")[0]).not.toHaveProperty("publicKey");
  });

  it("keep no code or secret in a private file that is read only once", async () => {
    const { registry, file, clock } = fixture();
    const { code } = registry.openPairing(CREATOR);
    const key = await testDeviceKey();
    const device = await registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "A" });
    const stored = readFileSync(file, "utf8");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(stored).not.toContain(code.replaceAll("-", ""));
    expect(stored).not.toContain(pairingCodeHash(code));
    expect(stored).not.toMatch(/"d"\s*:/u);
    expect(Object.keys(JSON.parse(stored).devices[0].publicKey).sort()).toEqual(["crv", "kty", "x", "y"]);

    const planted = { ...JSON.parse(stored).devices[0], id: "d_planted" };
    writeFileSync(file, JSON.stringify({ version: 1, devices: [planted] }));
    const input = linkSigningInput("srv", "wss://omb.example", "n".repeat(43), "d_planted");
    expect(await registry.verifyLink("d_planted", input, await key.sign(input))).toBeNull();
    expect(registry.get(device.id)?.id).toBe(device.id);

    const reloaded = new BrowserDeviceRegistry({ file, now: () => clock.now });
    expect(reloaded.get("d_planted")?.id).toBe("d_planted");
    expect(reloaded.consumeCode(code, "a")).toEqual({ ok: false, status: 400 });
  });

  it("stay revoked, and tell their link, even when the file cannot be written", async () => {
    const { registry, file } = fixture();
    const key = await testDeviceKey();
    const first = await registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "A" });
    const second = await registry.enroll({ principal: "p_owner", enrolledSessionId: "sess-owner", publicKey: key.publicKey, label: "B" });
    const { code } = registry.openPairing(CREATOR);
    const told: string[] = [];
    registry.onRevoked(() => { throw new Error("a listener that fails"); });
    registry.onRevoked((id) => told.push(id));
    rmSync(file);
    mkdirSync(file);
    const quiet = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
    try {
      expect(registry.revokeEnrolledBy("sess-owner").sort()).toEqual([first.id, second.id].sort());
    } finally {
      for (const spy of quiet) spy.mockRestore();
    }
    expect(told.sort()).toEqual([first.id, second.id].sort());
    expect(registry.get(first.id)).toBeNull();
    expect(registry.get(second.id)).toBeNull();
    expect(registry.consumeCode(code, "a")).toEqual({ ok: false, status: 400 });
  });

  it("refuse to start on a file that is not a device list", () => {
    const { file } = fixture();
    writeFileSync(file, "{nope");
    expect(() => new BrowserDeviceRegistry({ file })).toThrow(/not readable JSON/u);
    writeFileSync(file, JSON.stringify({ version: 2, devices: [] }));
    expect(() => new BrowserDeviceRegistry({ file })).toThrow(/not a device list/u);
  });
});
