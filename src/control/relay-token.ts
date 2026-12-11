/**
 * The relay grant token (docs/docker-design.md, "Authentication"): what the relay rules of an egress policy carry in
 * place of the relay master secret (SAND_DOCKER_RELAY_TOKEN).
 *
 *   sr1.<grant ID>.<end, seconds since 1970>.<base64url of HMAC-SHA256(master, "sand-relay-grant-v1\n<grant>\n<end>")>
 *
 * The relay (tools/sand-relay) holds the master secret and checks the MAC and the end time; it keeps no state. The
 * token admits to the relay only until its end; a reader of the policy cannot derive the master or a token of another
 * grant. The control plane renews it with the egress ticket (the same end time).
 *
 * tools/sand-relay/src/token.rs is the same algorithm; both test the vector in test/relay-token.test.ts.
 */

import { timingSafeEqual } from "node:crypto";

export const RELAY_TOKEN_PREFIX = "sr1";
const LABEL = "sand-relay-grant-v1";
const GRANT = /^grt_[0-9a-f]{24}$/;

async function mac(master: string, grant: string, end: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(master), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${LABEL}\n${grant}\n${end}`));
  return Buffer.from(signature).toString("base64url");
}

/** Equal strings, compared in a time that does not depend on where they differ. */
function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The token of a grant with the end `endMs` (rounded down to a second). */
export async function relayGrantToken(master: string, grant: string, endMs: number): Promise<string> {
  if (!GRANT.test(grant)) throw new Error("the grant ID is not valid");
  const end = Math.floor(endMs / 1000);
  return `${RELAY_TOKEN_PREFIX}.${grant}.${end}.${await mac(master, grant, end)}`;
}

/**
 * The check of the relay (the reference for tools/sand-relay): "grant" (a valid grant token before its end), "master"
 * (the master secret itself: the form of 0.31 and before, accepted while `legacy` is true), or null (refused).
 */
export async function checkRelayToken(master: string, token: string, nowMs: number, legacy = true): Promise<"grant" | "master" | null> {
  if (legacy && same(token, master)) return "master";
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== RELAY_TOKEN_PREFIX || !GRANT.test(parts[1]!) || !/^[0-9]{1,12}$/.test(parts[2]!)) return null;
  const end = Number(parts[2]);
  if (end * 1000 <= nowMs) return null;
  return same(await mac(master, parts[1]!, end), parts[3]!) ? "grant" : null;
}
