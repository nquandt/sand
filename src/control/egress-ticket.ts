import type { Sealer } from "./seal.ts";

/**
 * The egress ticket (docs/agent-identity.md, "What the egress policy holds"): what the egress rules of a sandbox with
 * the credentials outside carry in place of the sandbox token.
 *
 * A reader of the egress policy of an Azure sandbox (a data-plane role, `aca sandbox list -o json`, a CI log, an agent
 * transcript) sees the header values of the rules in plain text. Before 0.32.0 that value was the sandbox token: no
 * end time, and valid on every path of a sandbox caller. The ticket is sealed (AES-256-GCM with the seal key of the
 * control plane, SAND_SEAL_KEY) and holds:
 *
 * - `u`, `s`: the owner and the sandbox;
 * - `r`, `g`: the placement (its reference and generation) whose policy holds it;
 * - `h`: the shape hash of the rules (the rules with no token, see `ruleShape` in service.ts);
 * - `t`: the hash of the sandbox token record that the ticket stands for (each rule change makes a new record and
 *   revokes the one before);
 * - `p`: the purpose, always "egress";
 * - `x`: the end time (ms since 1970).
 *
 * The control plane accepts a ticket only on the paths of the rules (`egressPath`), never on "/v1"; it maps the ticket
 * to the sandbox caller of the record `t`, refuses it after `x`, after a change of the placement or generation, after a
 * change of the rules (once the grace below ends), and after a revoke. A ticket cannot make a child token.
 *
 * The swap: Azure applies a new policy some time after it accepted it (about 1 to 3 s, and longer under load), and
 * until then its egress still adds the ticket before. A change of the rules on the same placement and generation (a
 * relay grant that starts or ends, a renewal, new feeds; not a fresh token) thus keeps the replaced ticket for
 * EGRESS_GRACE_MS (`RulesRecord.replaced`). In that time it is the caller of the current record, so a revoke or a fresh
 * token stops it at once as it stops the current ticket. After the grace it gets `401 egress_ticket_replaced`
 * (EGRESS_TICKET_REPLACED of src/contract/types.ts), which a client may retry; every other refusal is `401
 * unauthenticated`.
 */

/** The prefix of an egress ticket. Never "sbt_": a ticket is no sandbox token. */
export const EGRESS_TICKET_PREFIX = "sbe_";
/** The authenticated context of the seal. */
const EGRESS_CONTEXT = "egress-ticket";

/**
 * The life of a ticket: 8 hours. A reader of the policy (the threat) gets at most this long with a copied ticket, and
 * only on the paths of the rules. Longer means fewer rule changes; shorter means more (each change is a POST of the
 * egress policy and a settle wait of about 4 s in the Azure backend). 8 hours with the renewal below gives 4 rule
 * changes per running sandbox per day.
 */
export const EGRESS_TICKET_MS = 8 * 60 * 60 * 1000;
/**
 * A ticket with less than this time left is renewed: by the background sweep (`renewEgressTickets`, each minute), at a
 * start of the sandbox, and at a token request. 2 hours: a renewal that fails (the API is busy, the sandbox is
 * suspended) has 2 hours of tries before the ticket ends. A ticket is thus renewed after 6 hours.
 */
export const EGRESS_RENEW_MS = 2 * 60 * 60 * 1000;
/**
 * How long a ticket that a change of the rules replaced still holds (see "The swap" above): 10 minutes, far more than
 * the propagation of a policy. The replaced ticket is no more than the current one: the same sandbox, placement,
 * paths and caller (the current record), and a reader of the old policy can read the new one. At most
 * EGRESS_REPLACED_MAX replaced tickets are kept.
 */
export const EGRESS_GRACE_MS = 10 * 60 * 1000;
export const EGRESS_REPLACED_MAX = 4;
/**
 * How long the ticket of a change of the rules holds before the change records it (`RulesRecord.pending`): the backend
 * puts the rules into effect and then waits to see the effect, and the egress sends the new ticket in that wait. The
 * same 10 minutes as the grace; a change that ends writes the record at once, and one that fails takes it away.
 */
export const EGRESS_PENDING_MS = EGRESS_GRACE_MS;

export interface EgressTicketFacts {
  /** The owner. */
  u: string;
  /** The sandbox. */
  s: string;
  /** The placement reference. */
  r: string;
  /** The placement generation. */
  g: number;
  /** The shape hash of the rules. */
  h: string;
  /** The hash of the sandbox token record. */
  t: string;
  p: "egress";
  /** The end time (ms). */
  x: number;
}

export async function sealEgressTicket(sealer: Sealer, facts: Omit<EgressTicketFacts, "p">): Promise<string> {
  const body: EgressTicketFacts = { u: facts.u, s: facts.s, r: facts.r, g: facts.g, h: facts.h, t: facts.t, p: "egress", x: facts.x };
  return EGRESS_TICKET_PREFIX + (await sealer.seal(JSON.stringify(body), EGRESS_CONTEXT));
}

/** Open a ticket. Null: not a ticket of this control plane (a wrong key, a change, a wrong form or purpose). */
export async function openEgressTicket(sealer: Sealer, ticket: string): Promise<EgressTicketFacts | null> {
  if (!ticket.startsWith(EGRESS_TICKET_PREFIX)) return null;
  let value: Partial<EgressTicketFacts>;
  try {
    value = JSON.parse(await sealer.open(ticket.slice(EGRESS_TICKET_PREFIX.length), EGRESS_CONTEXT)) as Partial<EgressTicketFacts>;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || value.p !== "egress") return null;
  const { u, s, r, g, h, t, x } = value;
  if (typeof u !== "string" || typeof s !== "string" || typeof r !== "string" || typeof h !== "string" || typeof t !== "string") return null;
  if (typeof g !== "number" || !Number.isInteger(g) || typeof x !== "number" || !Number.isFinite(x)) return null;
  return { u, s, r, g, h, t, p: "egress", x };
}

/**
 * True: an egress ticket may authenticate a request with this method and path. These are exactly the paths of the
 * rules of `requestRules` (service.ts): the gateway, the Git proxy, the bridge, the service relay, the Docker tunnel,
 * the identity endpoint (GET), the Azure forward path and the feed forward path of the agent sandbox. Every other path
 * (in particular "/v1", where tokens are made and records change) refuses a ticket.
 */
export function egressPath(method: string, pathname: string): boolean {
  // The area itself too ("/relay"): its handler answers it (a 403 or a 404), with the caller of the ticket.
  for (const area of ["/gateway", "/git", "/bridge", "/relay", "/docker"]) {
    if (pathname === area || pathname.startsWith(`${area}/`)) return true;
  }
  if (pathname === "/identity/token") return method.toUpperCase() === "GET";
  if (pathname === "/azure/forward" || pathname.startsWith("/azure/forward/")) return true;
  return pathname === "/feeds/forward";
}
