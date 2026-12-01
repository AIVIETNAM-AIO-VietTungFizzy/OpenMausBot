// The Chrome profiles paired with this server as browser devices, and the short-lived codes that pair them.
//
// Security invariants:
// - The file holds public keys only. A pairing code is kept as its SHA-256, in memory, and is gone once used.
// - A code is consumed before anything is awaited, so two frames racing with one code enroll one device.
// - The file is read once, at construction: a record written into it afterwards is not a device.
import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

import { PAIRING_CODE_DOMAIN, normalizePairingCode, publicJwkSchema, type PublicJwk } from "../../../shared/browser-device/protocol.ts";
import { writeFileAtomic } from "../../atomic.ts";

export interface DeviceRecord {
  id: string;
  label: string;
  /** The person key of the session that enrolled this device. */
  principal: string;
  enrolledSessionId: string;
  publicKey: PublicJwk;
  createdAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

export type RevokeReason = "owner" | "unpair" | "session_revoked" | "abandoned";

export const PAIRING_TTL_MS = 10 * 60_000;
const SOURCE_FAILURES = 5;
const SOURCE_WINDOW_MS = 5 * 60_000;
const GLOBAL_FAILURES = 20;
const GLOBAL_WINDOW_MS = 10 * 60_000;
const MAX_OPEN_CODES = 16;
const MAX_DEVICES = 32;
const MAX_TRACKED_SOURCES = 10_000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
/** 13 symbols of a 30-letter alphabet: 63.8 bits. */
const CODE_SYMBOLS = 13;
const SEEN_EVERY_MS = 60_000;

const recordSchema = z.object({
  id: z.string().regex(/^[\w-]{1,64}$/u),
  label: z.string().max(80),
  principal: z.string().min(1).max(200),
  enrolledSessionId: z.string().min(1).max(200),
  publicKey: publicJwkSchema,
  createdAt: z.number(),
  lastSeenAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
});
const fileSchema = z.object({ version: z.literal(1), devices: z.array(recordSchema).max(1_000) });

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The digest a pairing signature covers, so the code itself is never signed or logged. */
export function pairingCodeHash(code: string): string {
  return sha256(`${PAIRING_CODE_DOMAIN}${normalizePairingCode(code)}`);
}

function base64urlBytes(text: string): Uint8Array<ArrayBuffer> {
  const bytes = Buffer.from(text, "base64url");
  return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}

async function importPublicKey(jwk: PublicJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

/** Whether `sig` (raw r||s, base64url) is this key's ECDSA P-256 / SHA-256 signature over `signingInput`. */
export async function verifyDeviceSignature(jwk: PublicJwk, signingInput: string, sig: string): Promise<boolean> {
  try {
    const signature = base64urlBytes(sig);
    if (signature.length !== 64) return false;
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, await importPublicKey(jwk), signature, new TextEncoder().encode(signingInput));
  } catch {
    return false;
  }
}

type OpenCode = { principal: string; enrolledSessionId: string; expiresAt: number };

export class BrowserDeviceRegistry {
  readonly #file: string;
  readonly #now: () => number;
  readonly #devices = new Map<string, DeviceRecord>();
  readonly #codes = new Map<string, OpenCode>();
  readonly #sourceFailures = new Map<string, number[]>();
  #globalFailures: number[] = [];
  readonly #revoked = new Set<(deviceId: string) => void>();

  constructor(options: { file: string; now?: () => number }) {
    this.#file = options.file;
    this.#now = options.now ?? Date.now;
    if (!existsSync(this.#file)) return;
    let parsed: z.ZodSafeParseResult<z.output<typeof fileSchema>>;
    try { parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.#file, "utf8"))); }
    catch { throw new Error(`browser devices: ${this.#file} is not readable JSON; move it aside to start with no devices`); }
    if (!parsed.success) throw new Error(`browser devices: ${this.#file} is not a device list; move it aside to start with no devices`);
    for (const device of parsed.data.devices) this.#devices.set(device.id, device);
  }

  #save(): void {
    writeFileAtomic(this.#file, `${JSON.stringify({ version: 1, devices: [...this.#devices.values()] }, null, 2)}\n`, { mode: 0o600 });
  }

  #dropExpiredCodes(): void {
    const now = this.#now();
    for (const [hash, code] of this.#codes) if (code.expiresAt <= now) this.#codes.delete(hash);
  }

  /** Too many wrong codes arrived lately, from anywhere: no code works until the window passes. */
  pairingLocked(): boolean {
    return this.#recent(this.#globalFailures, GLOBAL_WINDOW_MS).length >= GLOBAL_FAILURES;
  }

  /** A code only the creating session is shown. It enrolls one device to that session. */
  openPairing(creator: { sessionId: string; principal: string }): { code: string; expiresAt: number } {
    if (this.pairingLocked()) throw Object.assign(new Error("Pairing is paused for a few minutes: too many wrong codes were tried against this server."), { status: 429 });
    this.#dropExpiredCodes();
    if (this.#codes.size >= MAX_OPEN_CODES) throw Object.assign(new Error("Too many pairing codes are open. Wait for one to expire."), { status: 429 });
    const symbols = Array.from({ length: CODE_SYMBOLS }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]!).join("");
    const expiresAt = this.#now() + PAIRING_TTL_MS;
    this.#codes.set(pairingCodeHash(symbols), { principal: creator.principal, enrolledSessionId: creator.sessionId, expiresAt });
    return { code: `${symbols.slice(0, 4)}-${symbols.slice(4, 8)}-${symbols.slice(8)}`, expiresAt };
  }

  #recent(times: number[], windowMs: number): number[] {
    const since = this.#now() - windowMs;
    return times.filter((at) => at > since);
  }

  #failed(source: string): void {
    const now = this.#now();
    const mine = [...this.#recent(this.#sourceFailures.get(source) ?? [], SOURCE_WINDOW_MS), now];
    if (this.#sourceFailures.size >= MAX_TRACKED_SOURCES && !this.#sourceFailures.has(source)) this.#sourceFailures.delete(this.#sourceFailures.keys().next().value!);
    this.#sourceFailures.set(source, mine);
    this.#globalFailures = [...this.#recent(this.#globalFailures, GLOBAL_WINDOW_MS), now];
    // A caller that varies its source address is one caller: past the global cap every open code is void.
    if (this.#globalFailures.length >= GLOBAL_FAILURES) this.#codes.clear();
  }

  /** Synchronous on purpose: see the invariants above. */
  consumeCode(code: string, source: string): { ok: true; principal: string; enrolledSessionId: string } | { ok: false; status: 400 | 429 } {
    if (this.#recent(this.#sourceFailures.get(source) ?? [], SOURCE_WINDOW_MS).length >= SOURCE_FAILURES) return { ok: false, status: 429 };
    if (this.#recent(this.#globalFailures, GLOBAL_WINDOW_MS).length >= GLOBAL_FAILURES) return { ok: false, status: 429 };
    const hash = pairingCodeHash(code);
    const open = this.#codes.get(hash);
    if (!open || open.expiresAt <= this.#now()) {
      this.#codes.delete(hash);
      this.#failed(source);
      return { ok: false, status: 400 };
    }
    this.#codes.delete(hash);
    this.#sourceFailures.delete(source);
    return { ok: true, principal: open.principal, enrolledSessionId: open.enrolledSessionId };
  }

  async enroll(input: { principal: string; enrolledSessionId: string; publicKey: PublicJwk; label: string }): Promise<DeviceRecord> {
    const publicKey = publicJwkSchema.parse(input.publicKey);
    await importPublicKey(publicKey);
    const live = [...this.#devices.values()].filter((device) => device.revokedAt === null);
    if (live.length >= MAX_DEVICES) throw Object.assign(new Error("Too many browsers are paired. Remove one first."), { status: 409 });
    for (const device of this.#devices.values()) if (device.revokedAt !== null && this.#devices.size >= MAX_DEVICES * 2) this.#devices.delete(device.id);
    const record: DeviceRecord = {
      id: `d_${randomBytes(16).toString("base64url")}`,
      label: input.label.trim().slice(0, 80) || "Chrome",
      principal: input.principal,
      enrolledSessionId: input.enrolledSessionId,
      publicKey: { kty: publicKey.kty, crv: publicKey.crv, x: publicKey.x, y: publicKey.y },
      createdAt: this.#now(),
      lastSeenAt: null,
      revokedAt: null,
    };
    this.#devices.set(record.id, record);
    this.#save();
    return record;
  }

  get(deviceId: string): DeviceRecord | null {
    const device = this.#devices.get(deviceId);
    return device && device.revokedAt === null ? device : null;
  }

  /** The device, when it is paired, not revoked and signed exactly this input. */
  async verifyLink(deviceId: string, signingInput: string, sig: string): Promise<DeviceRecord | null> {
    const device = this.get(deviceId);
    if (!device || !(await verifyDeviceSignature(device.publicKey, signingInput, sig))) return null;
    const current = this.get(deviceId);
    if (!current) return null;
    const now = this.#now();
    if (current.lastSeenAt === null || now - current.lastSeenAt >= SEEN_EVERY_MS) {
      current.lastSeenAt = now;
      this.#save();
    }
    return current;
  }

  list(principal: string): Omit<DeviceRecord, "publicKey">[] {
    return this.listAll().filter((device) => device.principal === principal);
  }

  /** Every paired browser, whoever enrolled it. */
  listAll(): Omit<DeviceRecord, "publicKey">[] {
    return [...this.#devices.values()].filter((device) => device.revokedAt === null).map(({ publicKey: _key, ...rest }) => rest);
  }

  /** Security: a revoked device is revoked in memory and its link is told at once, even when the file cannot be written. */
  revoke(deviceId: string, why: RevokeReason): boolean {
    const device = this.#devices.get(deviceId);
    if (!device || device.revokedAt !== null) return false;
    device.revokedAt = this.#now();
    for (const listener of this.#revoked) {
      try { listener(deviceId); } catch (error) { console.warn(`browser devices: a revoke listener failed: ${error instanceof Error ? error.message : String(error)}`); }
    }
    try { this.#save(); } catch (error) {
      console.error(`browser devices: could not save the revocation of ${deviceId} (${why}); it holds until this server restarts: ${error instanceof Error ? error.message : String(error)}`);
    }
    return true;
  }

  /** Every device a session enrolled goes with that session, and so does every code it made. */
  revokeEnrolledBy(sessionId: string): string[] {
    for (const [hash, code] of this.#codes) if (code.enrolledSessionId === sessionId) this.#codes.delete(hash);
    const ids = [...this.#devices.values()].filter((device) => device.enrolledSessionId === sessionId && device.revokedAt === null).map((device) => device.id);
    for (const id of ids) this.revoke(id, "session_revoked");
    return ids;
  }

  onRevoked(listener: (deviceId: string) => void): () => void {
    this.#revoked.add(listener);
    return () => { this.#revoked.delete(listener); };
  }
}
