import { z } from "zod";

/**
 * Service callers (docs/service-callers.md, requirement ID-2): another system with its own Entra app registration
 * calls the `/v1` API for a named person. The records keep both: the person and the app ID of the service (`via`).
 */

/**
 * How a service may call. `delegated`: an on-behalf-of user token. `app`: an app-only token plus a grant of the person.
 * `agent-host`: an app-only token with the role `Sand.AgentHost`; the owner is an agent identity, not a person
 * (docs/agent-host.md). An agent host may also have `app` (R-7, docs/agent-host.md section 15): it then also acts for a
 * person, as a carrier of the service named first in `x-via`.
 */
export const ServiceMode = z.enum(["delegated", "app", "agent-host"]);
export type ServiceMode = z.infer<typeof ServiceMode>;

/** An Entra app (client) ID. Lower case in the records. */
export const AppId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

/**
 * The relay of a service (docs/service-callers.md, "Relay"): a sandbox that this service made calls
 * `/relay/<name>/<path>` on the control plane, and sand sends the call to `url` + `/<path>` with a token of its own
 * managed identity for `audience`. The sandbox and the egress policy hold no credential of the service.
 */
export const ServiceRelay = z
  .object({
    /** The base address of the service for relayed calls. https only; no user, password, query or fragment. */
    url: z.string().min(1),
    /** The Entra audience (application ID URI or app ID) of the token that sand adds. `/.default` is added. */
    audience: z.string().trim().min(1),
    /** True: the service serves an MCP endpoint at `<url>/mcp`. Sand adds it to the harness settings of the service's sandboxes. */
    mcp: z.boolean().optional(),
    /**
     * True: a platform relay. Every sandbox with the credentials outside can call it, not only the sandboxes that this
     * service made, and with `mcp` its MCP endpoint goes into the harness settings of every such sandbox. No grant of
     * the person: the configuration of the control plane decides (for example a company MCP gateway).
     */
    platform: z.boolean().optional(),
  })
  .strict();
export type ServiceRelay = z.infer<typeof ServiceRelay>;

/** The problem of a relay address, or null. https only, with a host and no user, password, query or fragment. */
export function relayUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "the relay url is not an address";
  }
  if (url.protocol !== "https:" || !url.hostname) return "the relay url must be https";
  if (url.username || url.password) return "the relay url must have no user or password";
  if (url.search || value.includes("?")) return "the relay url must have no query";
  if (url.hash || value.includes("#")) return "the relay url must have no fragment";
  return null;
}

/** One entry of the allow list (`SAND_SERVICES`). */
export const ServiceApp = z
  .object({
    appId: AppId,
    /** A label for people. Not an identifier. */
    name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
    /** Empty only for a service that is a platform relay and does not call the `/v1` API (`parseServices` checks it). */
    modes: z.array(ServiceMode).max(2),
    relay: ServiceRelay.optional(),
    /**
     * Only with the mode `agent-host` (docs/agent-host.md): the agent identities (`SAND_IDENTITIES`) that this host may
     * own. `["*"]`: all of them. With the mode `app` too, the host also acts for people (R-7).
     */
    agentHost: z.object({ identities: z.array(z.string().min(1)).min(1).max(500) }).strict().optional(),
  })
  .strict();
export type ServiceApp = z.infer<typeof ServiceApp>;

/**
 * The consent of a person for mode `app`. A revoke keeps the record. It ends at `expiresAt` (default 90 days after
 * `createdAt`, SAND_SERVICE_GRANT_DAYS); a new grant of the person renews it.
 */
export const ServiceGrant = z.object({
  appId: AppId,
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
});

/** The default life of a grant, in days. */
export const SERVICE_GRANT_DAYS = 90;
export type ServiceGrant = z.infer<typeof ServiceGrant>;

/** `GET /v1/services`: the allowed services and the grant of the person for each (null: never granted). */
export const ServiceList = z.object({
  services: z.array(ServiceApp.omit({ relay: true, agentHost: true }).extend({ grant: ServiceGrant.nullable() })),
  /** The grants of apps that are no longer allowed services: the person can still revoke them. */
  unlisted: z.array(z.object({ appId: AppId, grant: ServiceGrant })),
});
export type ServiceList = z.infer<typeof ServiceList>;

/** What `GET /v1/me` adds for a service caller. */
export const ServiceCaller = z.object({ appId: AppId, name: z.string(), mode: ServiceMode });
export type ServiceCaller = z.infer<typeof ServiceCaller>;

/** The header of an app-only call: the object ID of the person the service acts for. */
export const ON_BEHALF_OF_HEADER = "x-sand-on-behalf-of";

/** The app role on sand's API registration that an app-only token of a service must have. */
export const SERVICE_ROLE = "Sand.Service";

/** The app role on sand's API registration that the app-only token of an agent host must have (docs/agent-host.md). */
export const AGENT_HOST_ROLE = "Sand.AgentHost";
/** The header of an agent host call: the owner, `agent:<identity>`. */
export const OWNER_HEADER = "x-sand-owner";
/** The header of an agent host call: who acts, `user:<object ID>` or `agent:<id>`. */
export const ACTOR_HEADER = "x-sand-actor";
/** The header of an agent host call: the display name of the actor. Optional, at most 200 characters. */
export const ACTOR_NAME_HEADER = "x-sand-actor-name";
/** The prefix of an agent owner in the records. An Entra object ID never has a colon. */
export const AGENT_OWNER_PREFIX = "agent:";
/** The label prefix that an agent host may set. */
export const AGENT_HOST_LABEL_PREFIX = "agentplane.";

/** True: the ID is an agent owner (`agent:<identity>`), not a person. */
export function isAgentOwner(userId: string): boolean {
  return userId.startsWith(AGENT_OWNER_PREFIX);
}

/** The value of `x-sand-actor`, or null when it is malformed. */
export function parseActor(value: string): string | null {
  const text = value.trim();
  const user = /^user:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(text);
  if (user) return `user:${user[1]!.toLowerCase()}`;
  if (/^agent:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(text)) return text;
  return null;
}

/**
 * The header of the chain of services (platform ADR 0015, decision 2): principals, comma-separated, first to last. Sand
 * reads it only from an agent host (docs/agent-host.md, section 15); from every other caller it is dropped.
 */
export const VIA_HEADER = "x-via";
/** The most services in `x-via`. */
export const MAX_VIA = 8;
/** The prefix of a service principal. */
export const SERVICE_PRINCIPAL_PREFIX = "service:";

/**
 * The services of `x-via` (`service:<app ID>`, lower case), or null when the value is malformed: an entry that is not
 * `service:<GUID>`, an empty entry, or more than `MAX_VIA` entries. An empty or blank value: an empty list.
 */
export function parseVia(value: string): string[] | null {
  if (value.trim() === "") return [];
  const entries = value.split(",").map((entry) => entry.trim().toLowerCase());
  if (entries.length > MAX_VIA) return null;
  const pattern = /^service:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  return entries.every((entry) => pattern.test(entry)) ? entries : null;
}

/** The app ID of the first service of a chain (the origin), or null for no chain. */
export function viaOrigin(chain: readonly string[] | null | undefined): string | null {
  const first = chain?.[0];
  return first?.startsWith(SERVICE_PRINCIPAL_PREFIX) ? first.slice(SERVICE_PRINCIPAL_PREFIX.length) : null;
}

/**
 * Durable, transcript-free events exposed to an app-only service principal with Sand.Service. A consumer ignores a
 * type that it does not know: a later release adds types.
 */
export const ServiceEventType = z.enum([
  "session.created", "session.stopped", "session.deleted", "prompt.queued", "prompt.started",
  "prompt.done", "prompt.failed", "prompt.interrupted", "prompt.canceled", "sandbox.lost",
  // S5: the control plane ended the session at a limit; `errorCode` is `deadline` or `turn_limit`.
  "session.ended",
  // E4 (docs/elicitation.md, section 3.2): the requests of the agent, with `requestId` and `requestKind`. Only with
  // `GET /v1/events?include=requests` (SERVICE_REQUEST_EVENT_TYPES). E8a: `session.parked` (with `promptId`, status
  // `paused`) in place of `session.stopped` when the control plane parks the session.
  "request.opened", "request.answered", "request.canceled", "request.escalated", "session.parked",
  // The session opened a pull request (docs/git.md, "The pull requests of a session"), with `pullRequest`. Only with
  // `GET /v1/events?include=pull_requests` (SERVICE_PULL_REQUEST_EVENT_TYPES).
  "pull_request.opened",
]);
export type ServiceEventType = z.infer<typeof ServiceEventType>;

/** E4: the types that a feed page has only with `include=requests`. Without it the page is as before E4. */
export const SERVICE_REQUEST_EVENT_TYPES: readonly ServiceEventType[] = [
  "request.opened", "request.answered", "request.canceled", "request.escalated", "session.parked",
];

/** The types that a feed page has only with `include=pull_requests`. Without it the page is as before. */
export const SERVICE_PULL_REQUEST_EVENT_TYPES: readonly ServiceEventType[] = ["pull_request.opened"];

/** The pull request of a `pull_request.opened` row: the fields of `SessionPullRequest` that the row needs. */
export const ServiceEventPullRequest = z.object({
  host: z.string(),
  repository: z.string(),
  number: z.number().int().positive(),
  url: z.string(),
  head: z.string().nullable(),
  base: z.string().nullable(),
  draft: z.boolean().nullable(),
  sandboxId: z.string(),
});
export type ServiceEventPullRequest = z.infer<typeof ServiceEventPullRequest>;

export const ServiceEvent = z.object({
  cursor: z.number().int().positive(),
  sessionId: z.string(),
  type: ServiceEventType,
  labels: z.record(z.string(), z.string()),
  at: z.string(),
  promptId: z.string().optional(),
  status: z.string().optional(),
  errorCode: z.string().optional(),
  /** E4: the request of a `request.*` row (`GET /v1/sessions/<id>/requests` has its form). Never its text. */
  requestId: z.string().optional(),
  /** E4: `permission`, `question`, `choice` or `plan`. */
  requestKind: z.enum(["permission", "question", "choice", "plan"]).optional(),
  /** The pull request of a `pull_request.opened` row. */
  pullRequest: ServiceEventPullRequest.optional(),
});
export type ServiceEvent = z.infer<typeof ServiceEvent>;

export const ServiceEventsResponse = z.object({
  events: z.array(ServiceEvent).max(500),
  cursor: z.number().int().nonnegative(),
  more: z.boolean(),
});
export type ServiceEventsResponse = z.infer<typeof ServiceEventsResponse>;

export const SERVICE_EVENT_WAIT_MAX_SECONDS = 25;
export const SERVICE_EVENT_PAGE_SIZE = 500;
export const SERVICE_EVENT_RETENTION_DAYS = 7;
