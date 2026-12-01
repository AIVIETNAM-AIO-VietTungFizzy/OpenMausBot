// The one public door of the companion extension: a WebSocket that proves a paired device's key, or pairs a new one,
// inside the socket. Nothing in the URL or the headers is a credential, and no session, cookie or loopback trust is read.
//
// Security invariants:
// - A signature is checked against the origins this server knows itself by, never one the request names, so a challenge
//   relayed through another server fails.
// - A pairing code is consumed before anything is awaited.
// - Nothing logged here holds a code, a nonce or a signature.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

import {
  CLOSE_CODES, MAX_FRAME_BYTES, PREAUTH_DEADLINE_MS, PROTOCOL_VERSION, linkSigningInput, pairSigningInput, parseFrame, type CloseCode,
} from "../../../shared/browser-device/protocol.ts";
import { requestSource } from "../../request-auth.ts";
import type { PublicUpgrade } from "../../routes/upgrades.ts";
import { pairingCodeHash, verifyDeviceSignature, type BrowserDeviceRegistry, type DeviceRecord } from "./registry.ts";

export const LINK_PATH = "/api/browser-devices/link";
export const MAX_PREAUTH_PER_SOURCE = 4;
export const MAX_PREAUTH_GLOBAL = 16;

export interface LinkAuthDeps {
  /** The feature is on, and this is a self-hosted server. */
  enabled(): boolean;
  allowedExtensionIds(): readonly string[];
  serverId: string;
  /** `wss://host[:port]` for each address this server is reached at, from its own settings. */
  ownOrigins(): readonly string[];
  registry: Pick<BrowserDeviceRegistry, "consumeCode" | "enroll" | "verifyLink" | "revoke" | "pairingLocked">;
  /** The session that enrolled a device is still signed in with full access. */
  sessionLive(sessionId: string): boolean;
  attach(socket: WebSocket, device: DeviceRecord, linkId: string): void;
  source?: (req: IncomingMessage) => string;
  deadlineMs?: number;
  log?: (line: string) => void;
}

const EXTENSION_ORIGIN = /^chrome-extension:\/\/([a-p]{32})$/u;
/** How long a socket this server closed may linger before it is cut. */
const CLOSE_GRACE_MS = 1_000;
const EVICTION_LOG_EVERY_MS = 60_000;

export function acceptPublicLink(deps: LinkAuthDeps): (req: IncomingMessage, upgrade: PublicUpgrade) => void {
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME_BYTES });
  const perSource = new Map<string, number>();
  /** Oldest first. Past the overall cap the oldest waiting socket makes room, so a flood cannot lock a real browser out. */
  const waitingSockets = new Set<{ proving: boolean; destroy(): void }>();
  let waiting = 0;
  let evictionLoggedAt = 0;
  const log = deps.log ?? ((line: string) => console.log(line));

  async function firstOrigin<T>(check: (origin: string) => Promise<T | null>): Promise<T | null> {
    for (const origin of deps.ownOrigins().slice(0, 8)) {
      const found = await check(origin);
      if (found) return found;
    }
    return null;
  }

  function preAuth(ws: WebSocket, source: string, slot: { proving: boolean; gone(): boolean; settled(): void }): void {
    const nonce = randomBytes(32).toString("base64url");
    const settled = slot.settled;
    let started = false, over = false;
    const end = (code: CloseCode, outcome: string, deviceId = "-") => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      settled();
      log(`browser-device link: ${outcome} device=${deviceId} close=${code}`);
      ws.close(code);
      setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref();
    };
    const timer = setTimeout(() => end(CLOSE_CODES.timeout, "no frame in time"), deps.deadlineMs ?? PREAUTH_DEADLINE_MS);
    timer.unref();

    const handle = async (text: string): Promise<void> => {
      const parsed = parseFrame(text, { preAuth: true });
      if (!parsed.ok) return end(CLOSE_CODES.protocol, `bad first frame (${parsed.error})`);
      const frame = parsed.frame;
      let device: DeviceRecord | null;
      if (frame.type === "pair") {
        const taken = deps.registry.consumeCode(frame.code, source);
        if (!taken.ok) return end(CLOSE_CODES.unauthorized, taken.status === 429 ? `pairing locked out${deps.registry.pairingLocked() ? " (every source)" : ""}` : "pairing code refused");
        const codeHash = pairingCodeHash(frame.code);
        const signed = await firstOrigin(async (origin) => (await verifyDeviceSignature(frame.publicKey, pairSigningInput(deps.serverId, origin, nonce, codeHash), frame.sig)) || null);
        if (!signed || !deps.sessionLive(taken.enrolledSessionId)) return end(CLOSE_CODES.unauthorized, "pairing proof refused");
        device = await deps.registry.enroll({ principal: taken.principal, enrolledSessionId: taken.enrolledSessionId, publicKey: frame.publicKey, label: frame.label });
        // The socket ended, or the session did, while the key was being checked: nobody learned of this device.
        const stillSignedIn = deps.sessionLive(taken.enrolledSessionId);
        if (over || slot.gone() || !stillSignedIn) {
          deps.registry.revoke(device.id, stillSignedIn ? "abandoned" : "session_revoked");
          log(`browser-device link: pairing abandoned device=${device.id}`);
          return end(CLOSE_CODES.unauthorized, "pairing abandoned", device.id);
        }
      } else {
        device = await firstOrigin((origin) => deps.registry.verifyLink(frame.deviceId, linkSigningInput(deps.serverId, origin, nonce, frame.deviceId), frame.sig));
        if (!device) return end(CLOSE_CODES.unauthorized, "device proof refused");
        if (!deps.sessionLive(device.enrolledSessionId)) {
          deps.registry.revoke(device.id, "session_revoked");
          return end(CLOSE_CODES.unauthorized, "enrolling session ended", device.id);
        }
      }
      if (over || slot.gone()) return;
      if (!deps.enabled()) return end(CLOSE_CODES.disabled, "turned off", device.id);
      over = true;
      clearTimeout(timer);
      settled();
      ws.off("message", onMessage);
      log(`browser-device link: ${frame.type === "pair" ? "paired" : "authenticated"} device=${device.id}`);
      deps.attach(ws, device, `l_${randomBytes(12).toString("base64url")}`);
    };

    const onMessage = (data: unknown, binary: boolean) => {
      // Exactly one frame before the link is open.
      if (started || binary) return end(CLOSE_CODES.protocol, "unexpected frame before auth");
      started = true;
      slot.proving = true;
      const text = Buffer.isBuffer(data) ? data.toString("utf8") : Array.isArray(data) ? Buffer.concat(data as Buffer[]).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
      void handle(text).catch(() => end(CLOSE_CODES.protocol, "first frame failed"));
    };
    ws.on("message", onMessage);
    ws.on("error", () => ws.terminate());
    ws.once("close", () => { if (!over) { over = true; clearTimeout(timer); settled(); } });
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: "challenge", nonce, serverId: deps.serverId }));
  }

  return (req, upgrade) => {
    if (upgrade.relayed || !deps.enabled() || (req.url ?? "").includes("?")) return upgrade.refuse(404);
    const origin = EXTENSION_ORIGIN.exec(String(req.headers.origin ?? ""));
    if (!origin || !deps.allowedExtensionIds().includes(origin[1]!)) return upgrade.refuse(403);
    const source = (deps.source ?? requestSource)(req);
    const mine = perSource.get(source) ?? 0;
    if (mine >= MAX_PREAUTH_PER_SOURCE) return upgrade.refuse(429);
    if (waiting >= MAX_PREAUTH_GLOBAL) {
      // Never one that has sent its proof and is being checked: a flood must not cost a real browser its pairing code.
      const idle = [...waitingSockets].find((candidate) => !candidate.proving);
      if (!idle) return upgrade.refuse(429);
      if (Date.now() - evictionLoggedAt >= EVICTION_LOG_EVERY_MS) {
        evictionLoggedAt = Date.now();
        log(`browser-device link: ${MAX_PREAUTH_GLOBAL} sockets are waiting to authenticate; the oldest idle one is dropped for each newcomer`);
      }
      idle.destroy();
    }
    waiting++;
    perSource.set(source, mine + 1);
    let counted = true, evicted = false;
    const entry = { proving: false, gone: () => evicted || upgrade.socket.destroyed, settled: () => settled(), destroy: () => { evicted = true; settled(); upgrade.socket.destroy(); } };
    waitingSockets.add(entry);
    const settled = () => {
      if (!counted) return;
      counted = false;
      waitingSockets.delete(entry);
      waiting--;
      const left = (perSource.get(source) ?? 1) - 1;
      if (left > 0) perSource.set(source, left);
      else perSource.delete(source);
    };
    upgrade.socket.once("close", settled);
    upgrade.release();
    sockets.handleUpgrade(req, upgrade.socket, upgrade.head, (ws) => preAuth(ws, source, entry));
  };
}
