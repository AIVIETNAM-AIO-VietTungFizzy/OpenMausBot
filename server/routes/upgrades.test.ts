import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { createUpgrades, type PublicUpgrade } from "./upgrades.ts";

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } });

async function fixture(onPublic: (req: IncomingMessage, upgrade: PublicUpgrade) => void) {
  const upgrades = createUpgrades();
  const handled: string[] = [];
  const handle = async (req: IncomingMessage, res: ServerResponse) => { handled.push(req.url ?? ""); res.writeHead(418).end(); };
  upgrades.route((path) => path === "/api/private");
  upgrades.routePublic((path) => path === "/api/open", onPublic);
  const server = createServer((req, res) => void handle(req, res));
  upgrades.attach(server, handle);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const upgrade = (path: string) => new Promise<number | "upgraded">((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" } });
    req.once("upgrade", (_res, socket) => { socket.destroy(); resolve("upgraded"); });
    req.once("response", (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.once("error", reject);
    req.end();
  });
  return { upgrades, handled, handle, upgrade };
}

describe("WebSocket upgrades", () => {
  it("send a public path to its own handler and never to the request handler", async () => {
    const seen: Array<{ relayed: boolean; url: string }> = [];
    const f = await fixture((req, upgrade) => { seen.push({ relayed: upgrade.relayed, url: req.url ?? "" }); upgrade.refuse(403); });
    expect(await f.upgrade("/api/open")).toBe(403);
    expect(seen).toEqual([{ relayed: false, url: "/api/open" }]);
    expect(f.handled).toEqual([]);
  });

  it("leave every other path as it was: owned paths reach the request handler, unknown ones are 404", async () => {
    const f = await fixture((_req, upgrade) => upgrade.refuse(403));
    expect(await f.upgrade("/api/private")).toBe(418);
    expect(f.handled).toEqual(["/api/private"]);
    expect(await f.upgrade("/api/nothing")).toBe(404);
    expect(await f.upgrade("/api/open/extra")).toBe(404);
    expect(f.handled).toEqual(["/api/private"]);
  });

  it("let the public handler answer the handshake itself", async () => {
    const f = await fixture((_req, upgrade) => {
      upgrade.release();
      upgrade.socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    });
    expect(await f.upgrade("/api/open")).toBe("upgraded");
    expect(f.handled).toEqual([]);
  });

  it("mark an upgrade from a relayed stream, which no listener accepted", async () => {
    const seen: boolean[] = [];
    const f = await fixture((_req, upgrade) => { seen.push(upgrade.relayed); upgrade.refuse(404); });
    const stream = new PassThrough();
    f.upgrades.accept({ url: "/api/open", headers: {}, method: "GET" } as unknown as IncomingMessage, stream, Buffer.alloc(0), f.handle);
    expect(seen).toEqual([true]);
    expect(f.handled).toEqual([]);
  });

  it("answer 500 when a public handler throws", async () => {
    const f = await fixture(() => { throw new Error("boom"); });
    expect(await f.upgrade("/api/open")).toBe(500);
  });
});
