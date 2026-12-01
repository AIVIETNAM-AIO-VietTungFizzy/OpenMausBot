// /api/browser-devices: pairing a Chrome profile's companion extension with this server, the paired list, and which
// browser profiles mean "a tab I allow in my own Chrome".
//
// Security: every route here takes a signed-in session with full access. A session-less local request is refused even
// where local requests count as the owner, because a pairing code is shown to a person and binds a device to them.
// The device's own link (/api/browser-devices/link) is not here: it is answered before request authentication.
import type { BrowserDeviceRegistry } from "../browser/extension/registry.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const DEVICE = /^\/api\/browser-devices\/([\w-]{1,64})$/u;
const PROFILE = /^[\w-]{1,64}$/u;

export interface BrowserDeviceRouteDeps {
  /** The feature is on, and this is a self-hosted server. */
  enabled(): boolean;
  registry: Pick<BrowserDeviceRegistry, "openPairing" | "listAll" | "get" | "revoke">;
  personKey(session: SessionRecord): string;
  sessionLive(sessionId: string): boolean;
  /** What the session that enrolled a device is called, or null once that session is gone. */
  sessionLabel(sessionId: string): string | null;
  online(deviceId: string): boolean;
  /** Lists or unlists a browser profile as a tab the person allows in their own Chrome; a refusal says why. */
  designate(profileId: string, on: boolean): { ok: true } | { ok: false; status: 404 | 409; error: string };
}

type Session = Extract<RequestAuth, { kind: "session" }>;

export function createBrowserDeviceRoutes(deps: BrowserDeviceRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }: RouteContext): Promise<typeof PASS | void> => {
    if (path !== "/api/browser-devices" && !path.startsWith("/api/browser-devices/")) return PASS;
    if (!deps.enabled()) return json(res, 404, { error: `no route: ${method} ${path}` });
    if (auth.kind !== "session") return json(res, 403, { error: "Sign in on the device you are pairing from. A program on this server cannot pair a browser." });
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Only an account with full access can pair a browser." });
    const session = (auth as Session).session;
    if (!deps.sessionLive(session.id)) return json(res, 401, { error: "Your session ended. Sign in again." });
    const principal = deps.personKey(session);

    if (method === "POST" && path === "/api/browser-devices/pairing") {
      try {
        return json(res, 200, deps.registry.openPairing({ sessionId: session.id, principal }));
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status !== 429) throw error;
        return json(res, 429, { error: (error as Error).message });
      }
    }
    if (method === "GET" && path === "/api/browser-devices") {
      // Security: every full-access session sees every paired browser and which sign-in enrolled it, so a browser that
      // was paired with a code somebody else made is visible to the owner and can be removed.
      return json(res, 200, { devices: deps.registry.listAll().map((device) => ({
        id: device.id, label: device.label, createdAt: device.createdAt, lastSeenAt: device.lastSeenAt,
        online: deps.online(device.id), enrolledHere: device.enrolledSessionId === session.id, yours: device.principal === principal,
        enrolledBy: deps.sessionLabel(device.enrolledSessionId),
      })) });
    }
    if (method === "POST" && path === "/api/browser-devices/profiles") {
      const body = await readBody(req) as { profileId?: unknown; extension?: unknown } | null;
      if (typeof body?.profileId !== "string" || !PROFILE.test(body.profileId) || typeof body.extension !== "boolean") return json(res, 400, { error: "profileId and extension are required" });
      const outcome = deps.designate(body.profileId, body.extension);
      return outcome.ok ? json(res, 200, { ok: true }) : json(res, outcome.status, { error: outcome.error });
    }
    const device = DEVICE.exec(path);
    if (method === "DELETE" && device) {
      const record = deps.registry.get(device[1]!);
      if (!record) return json(res, 404, { error: "no such browser" });
      deps.registry.revoke(record.id, "owner");
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: `no route: ${method} ${path}` });
  };
}
