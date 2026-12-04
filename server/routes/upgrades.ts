// WebSocket upgrades go through the same request handler as HTTP, so they pass the same authentication,
// hosted-workspace and maintenance gates; the route that owns the path then answers the handshake.
import { ServerResponse, type IncomingMessage, type Server } from "node:http";
import { Socket } from "node:net";
import type { Duplex } from "node:stream";

const HANDSHAKE_MS = 10_000;
const EARLY_BYTES = 64 * 1024;

export interface PendingUpgrade {
  readonly socket: Socket;
  /** Bytes the client sent before its handshake was answered. */
  head: Buffer;
  /** The route answers the handshake now: from here on it reads the socket itself. */
  release(): void;
}

/** An upgrade to a public path: nothing has authenticated it, and the request handler never sees it. */
export interface PublicUpgrade extends PendingUpgrade {
  /** No listener of this server accepted it: it came through a phone's relayed stream. */
  readonly relayed: boolean;
  /** Answers with this HTTP status and ends the connection. */
  refuse(status: number): void;
}

type Handle = (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;

export interface Upgrades {
  /** Upgrades to a path `owns` accepts reach the request handler; any other is answered 404. */
  route(owns: (path: string) => boolean): void;
  /** Security: upgrades to a path `owns` accepts go to `handler` instead of the request handler, so no session, cookie
   * or local-request trust is read for them. The handler is the only gate. */
  routePublic(owns: (path: string) => boolean, handler: (req: IncomingMessage, upgrade: PublicUpgrade) => void): void;
  attach(server: Server, handle: Handle): void;
  /** One upgrade from a stream no listener accepted: a phone's end-to-end encrypted relay stream, which answers the
   * Socket calls a handshake makes (setTimeout, setNoDelay, setKeepAlive; companion/src/e2e/origin.ts). */
  accept(req: IncomingMessage, socket: Duplex, head: Buffer, handle: Handle): void;
  pending(req: IncomingMessage): PendingUpgrade | undefined;
  /** Refuses new upgrades and drops every one not answered yet. */
  close(): void;
}

export function createUpgrades(): Upgrades {
  const owners: Array<(path: string) => boolean> = [];
  const open: Array<{ owns: (path: string) => boolean; handler: (req: IncomingMessage, upgrade: PublicUpgrade) => void }> = [];
  const pending = new Map<IncomingMessage, PendingUpgrade>();
  let stopped = false;

  function accept(req: IncomingMessage, duplex: Duplex, head: Buffer, handle: Handle, relayed = true): void {
    if (stopped) { duplex.destroy(); return; }
    const socket = duplex as Socket;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    // Rejected upgrades end this socket; do not let HTTP clients pool it.
    res.setHeader("connection", "close");
    socket.on("error", () => socket.destroy());
    res.once("finish", () => socket.end(() => socket.destroy()));
    let path: string;
    try { path = new URL(req.url ?? "", "http://localhost").pathname; }
    catch { res.writeHead(400).end(); return; }
    const publicRoute = open.find((route) => route.owns(path));
    if (!publicRoute && !owners.some((owns) => owns(path))) { res.writeHead(404).end(); return; }
    // Keep reading while auth awaits, so a closed tab's FIN is observed; buffer any eagerly sent WebSocket bytes.
    const upgrade: PendingUpgrade = { socket, head, release: () => socket.off("data", buffer) };
    const buffer = (data: Buffer) => {
      if (upgrade.head.length + data.length > EARLY_BYTES) socket.destroy();
      else upgrade.head = Buffer.concat([upgrade.head, data]);
    };
    socket.on("data", buffer);
    socket.once("end", () => socket.destroy());
    socket.once("close", () => { upgrade.release(); pending.delete(req); });
    pending.set(req, upgrade);
    const timeout = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
    timeout.unref();
    socket.once("close", () => clearTimeout(timeout));
    if (publicRoute) {
      const release = upgrade.release;
      try {
        publicRoute.handler(req, { ...upgrade, get head() { return upgrade.head; }, relayed, refuse: (status) => void res.writeHead(status).end(),
          release: () => { clearTimeout(timeout); release(); res.detachSocket(socket); } });
      } catch {
        if (!res.headersSent) res.writeHead(500).end();
      }
      return;
    }
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      else socket.destroy();
    }).finally(() => clearTimeout(timeout));
  }

  return {
    route(owns) {
      owners.push(owns);
    },
    routePublic(owns, handler) {
      open.push({ owns, handler });
    },
    attach(server, handle) {
      server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        if (!(socket instanceof Socket)) { socket.destroy(); return; }
        accept(req, socket, head, handle, false);
      });
    },
    accept: (req, socket, head, handle) => accept(req, socket, head, handle, true),
    pending(req) {
      return pending.get(req);
    },
    close() {
      stopped = true;
      for (const upgrade of pending.values()) upgrade.socket.destroy();
    },
  };
}
