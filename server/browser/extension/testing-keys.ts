import type { PublicJwk } from "../../../shared/browser-device/protocol.ts";

/** A device key as the extension holds it, for tests: the public half and a signer. */
export async function testDeviceKey(): Promise<{ publicKey: PublicJwk; sign(input: string): Promise<string> }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    publicKey: { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! },
    sign: async (input) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(input))).toString("base64url"),
  };
}
