import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "zod";
import { relayUrlProblem, ServiceApp } from "../contract/service.ts";
import { IdentityError, type EntraSettings } from "@sand/entra";
import type { User } from "./store.ts";

/**
 * Entra sign-in for people (requirement ID-1).
 *
 * The check of the token is in the shared package @sand/entra (packages/entra), which other services use too.
 * The caller sends an Entra access token for the API of this service. The
 * service checks the signature, the tenant, the audience and the scope. No
 * value of one tenant is in the code: all values come from the settings.
 */
// The verifier here also accepts app-only tokens of services (verifyToken); other services use the plain one in @sand/entra.
export { IdentityError, type EntraSettings };

/** Admission is required at startup; only explicit Entra object IDs are accepted. */
export function parseAllowedUsers(value: string | undefined): ReadonlySet<string> {
  const message = "SAND_ALLOWED_USERS must be a non-empty JSON array of Entra object IDs";
  let users: unknown;
  try {
    users = JSON.parse(value ?? "");
  } catch {
    throw new Error(message);
  }
  const objectId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!Array.isArray(users) || users.length === 0 || !users.every((id) => typeof id === "string" && objectId.test(id))) {
    throw new Error(message);
  }
  return new Set(users.map((id: string) => id.toLowerCase()));
}

/**
 * A checked token: a person (a delegated token; `clientId` is the app that asked for it), or an app with no person
 * (an app-only token of a service, docs/service-callers.md).
 */
export type VerifiedToken =
  | { kind: "user"; user: User; clientId: string | null; expiresAt?: number | null }
  | { kind: "app"; clientId: string; roles: string[]; expiresAt?: number | null };

export interface UserVerifier {
  verify(token: string): Promise<User>;
  /** The full check. Missing (a test verifier): only `verify`, thus only person tokens of no known client. */
  verifyToken?(token: string): Promise<VerifiedToken>;
}

export class EntraVerifier implements UserVerifier {
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly settings: EntraSettings,
    keys?: JWTVerifyGetKey,
  ) {
    this.keys =
      keys ??
      createRemoteJWKSet(
        new URL(`https://login.microsoftonline.com/${settings.tenantId}/discovery/v2.0/keys`),
      );
  }

  async verify(token: string): Promise<User> {
    const verified = await this.verifyToken(token);
    if (verified.kind !== "user") throw new IdentityError(`the Entra token does not have the scope "${this.settings.scope}"`);
    return verified.user;
  }

  async verifyToken(token: string): Promise<VerifiedToken> {
    const { tenantId, clientId, scope } = this.settings;
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, {
        // Entra gives version 1 or version 2 tokens, as set in the app registration.
        issuer: [
          `https://login.microsoftonline.com/${tenantId}/v2.0`,
          `https://sts.windows.net/${tenantId}/`,
        ],
        audience: [clientId, `api://${clientId}`],
      }));
    } catch (error) {
      throw new IdentityError(`the Entra token is not valid: ${error instanceof Error ? error.message : error}`);
    }
    if (payload.tid !== tenantId) throw new IdentityError("the Entra token is from a different tenant");
    // The app that asked for the token: `azp` in a version 2 token, `appid` in a version 1 token.
    const client = typeof payload.azp === "string" ? payload.azp : typeof payload.appid === "string" ? payload.appid : null;
    // The end of the token (ms). A stream of a service ends then (docs/service-callers.md).
    const expiresAt = typeof payload.exp === "number" ? payload.exp * 1000 : null;
    if (typeof payload.scp !== "string") {
      // No delegated scope: an app-only token (client credentials). Only an allowed service can use one.
      const roles = Array.isArray(payload.roles) ? payload.roles.filter((role): role is string => typeof role === "string") : [];
      // The JWT can be valid without app roles; appCaller authorizes the role and returns 403 when it is missing.
      if (!client) throw new IdentityError(`the Entra token does not have the scope "${scope}"`);
      // An app-only token has no person in it: `idtyp` is "app" when Entra sends it (optional claim); else the object
      // ID is the subject (the service principal) and there is no name of a person.
      const appOnly = payload.idtyp !== undefined
        ? payload.idtyp === "app"
        : typeof payload.oid === "string" && payload.oid === payload.sub && payload.preferred_username === undefined && payload.upn === undefined;
      if (!appOnly) throw new IdentityError("the Entra token has no delegated scope and is not an app-only token");
      return { kind: "app", clientId: client.toLowerCase(), roles, expiresAt };
    }
    const scopes = payload.scp.split(" ");
    if (!scopes.includes(scope)) throw new IdentityError(`the Entra token does not have the scope "${scope}"`);
    if (typeof payload.oid !== "string" || !payload.oid) {
      throw new IdentityError("the Entra token has no object ID");
    }
    const login = payload.preferred_username ?? payload.upn ?? payload.unique_name ?? payload.oid;
    return {
      kind: "user",
      user: { id: payload.oid, tenant: tenantId, login: String(login) },
      clientId: client ? client.toLowerCase() : null,
      expiresAt,
    };
  }
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The apps that may ask for a token of a person, `SAND_PERSON_CLIENTS` (docs/service-callers.md): for example the
 * sand CLI, the sand web app and the Azure CLI. Missing or empty: null, every client (the behavior before). When set,
 * a delegated token of any other app that is not an allowed service gets 403.
 */
export function parsePersonClients(value: string | undefined, always: (string | undefined)[] = [], required = false): ReadonlySet<string> | null {
  if (value === undefined || value.trim() === "") {
    // With services, an unlisted app with a delegated token would act as the person: the list is required.
    if (required) {
      throw new Error("SAND_PERSON_CLIENTS must be set when SAND_SERVICES is not empty: a JSON array of the app IDs that may ask for a token of a person (docs/service-callers.md)");
    }
    return null;
  }
  const message = "SAND_PERSON_CLIENTS must be a JSON array of Entra app (client) IDs";
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(message);
  }
  if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string" && GUID.test(id))) throw new Error(message);
  // The CLI and the web app of this control plane are always person clients: without them nobody can sign in.
  // A malformed one stops the start; it is not dropped.
  const extra = always.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  const bad = extra.find((id) => !GUID.test(id));
  if (bad !== undefined) throw new Error(`SAND_PERSON_CLIENTS: the CLI or web client ID "${bad}" is not an Entra app (client) ID`);
  const ids = [...parsed, ...extra];
  if (ids.length === 0) throw new Error("SAND_PERSON_CLIENTS is empty: nobody could sign in; list the person clients");
  return new Set(ids.map((id) => id.toLowerCase()));
}

/** An optional JSON array of non-empty texts (SAND_SERVICE_IMAGES, SAND_ENTRA_IDENTIFIER_URIS). Unset: undefined. */
export function parseTextList(name: string, value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be a JSON array of texts`);
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string" && item.trim() !== "")) {
    throw new Error(`${name} must be a JSON array of texts`);
  }
  return parsed.map((item: string) => item.trim());
}

/** HTTPS browser origins allowed to call the /v1 API and event stream. */
export function parseWebOrigins(value: string | undefined): ReadonlySet<string> {
  if (value === undefined || value.trim() === "") return new Set();
  const message = "SAND_WEB_ORIGINS must be a JSON array of HTTPS origins without a path, credentials, query, or fragment";
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(message);
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) throw new Error(message);
  const origins = new Set<string>();
  for (const item of parsed) {
    try {
      const url = new URL(item);
      if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error();
      origins.add(url.origin);
    } catch {
      throw new Error(message);
    }
  }
  return origins;
}

/**
 * Refuse at the start an allowed service that is an app that sand trusts in a different role: the API of sand, the
 * CLI or the web app (person clients), or an agent identity or blueprint of the sandboxes. Such an entry would let
 * that app act as a service for any person (docs/service-callers.md).
 */
export function checkServices(services: ServiceApp[], reserved: Record<string, string | undefined>, personClients: ReadonlySet<string> | null = null): void {
  const taken = new Map<string, string>();
  for (const [label, id] of Object.entries(reserved)) if (id) taken.set(id.toLowerCase(), label);
  for (const service of services) {
    const label = taken.get(service.appId);
    if (label) throw new Error(`SAND_SERVICES: the service "${service.name}" has the app ID of ${label}; a service needs its own app registration`);
    if (personClients?.has(service.appId)) {
      throw new Error(`SAND_SERVICES: the service "${service.name}" is also in SAND_PERSON_CLIENTS; an app is a service or a person client, not both`);
    }
  }
}

/**
 * The allow list of service callers, `SAND_SERVICES` (docs/service-callers.md). Empty or missing: no service.
 * A malformed value stops the start.
 */
export function parseServices(value: string | undefined): ServiceApp[] {
  if (value === undefined || value.trim() === "") return [];
  const message =
    'SAND_SERVICES must be a JSON array of {"appId": "<client ID>", "name": "<label>", "modes": ["delegated" | "app"]} or {"appId": "<client ID>", "name": "<label>", "modes": ["agent-host"] or ["agent-host", "app"], "agentHost": {"identities": ["<identity>" | "*"]}}';
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(message);
  }
  const result = z.array(ServiceApp).safeParse(parsed);
  if (!result.success) throw new Error(message);
  const seen = new Set<string>();
  const names = new Set<string>();
  return result.data.map((entry) => {
    const appId = entry.appId.toLowerCase();
    if (seen.has(appId)) throw new Error(`SAND_SERVICES has the app ${appId} more than once`);
    seen.add(appId);
    if (entry.modes.length === 0 && entry.relay?.platform !== true) {
      throw new Error(`SAND_SERVICES: the service "${entry.name}" needs a mode, unless it is a platform relay`);
    }
    const service: ServiceApp = { appId, name: entry.name, modes: [...new Set(entry.modes)] };
    if (entry.relay) {
      // The relay path names the service: `/relay/<name>/...`. Thus the name of a service with a relay is unique.
      if (names.has(entry.name)) throw new Error(`SAND_SERVICES: more than one service with a relay has the name "${entry.name}"`);
      names.add(entry.name);
      const problem = relayUrlProblem(entry.relay.url);
      if (problem) throw new Error(`SAND_SERVICES: the service "${entry.name}": ${problem}`);
      service.relay = {
        url: entry.relay.url.replace(/\/+$/, ""),
        audience: entry.relay.audience.trim(),
        ...(entry.relay.mcp !== undefined ? { mcp: entry.relay.mcp } : {}),
        ...(entry.relay.platform !== undefined ? { platform: entry.relay.platform } : {}),
      };
    }
    // An agent host (docs/agent-host.md) owns records for agent identities. It can also have the mode `app` (R-7,
    // section 15): then it also acts for a person, as a carrier of the service first in `x-via`. Never `delegated`.
    // Its relay (R-12) serves only the sandboxes of the host, never every sandbox: no platform relay.
    if (service.modes.includes("agent-host") || entry.agentHost) {
      if (!service.modes.includes("agent-host") || service.modes.some((mode) => mode !== "agent-host" && mode !== "app")) {
        throw new Error(`SAND_SERVICES: the service "${entry.name}" with the mode "agent-host" can have only the other mode "app"`);
      }
      if (!entry.agentHost) throw new Error(`SAND_SERVICES: the agent host "${entry.name}" needs "agentHost": {"identities": [...]}`);
      if (entry.relay?.platform === true) throw new Error(`SAND_SERVICES: the relay of the agent host "${entry.name}" cannot be a platform relay`);
      const identities = [...new Set(entry.agentHost.identities)];
      if (identities.includes("*") && identities.length > 1) {
        throw new Error(`SAND_SERVICES: the agent host "${entry.name}": "*" must be the only item of "identities"`);
      }
      const bad = identities.find((name) => name !== "*" && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name));
      if (bad !== undefined) throw new Error(`SAND_SERVICES: the agent host "${entry.name}" has a bad identity name "${bad}"`);
      service.agentHost = { identities };
      return service;
    }
    return service;
  });
}

/**
 * Refuse at the start an agent host (docs/agent-host.md) that names an identity that is not in `SAND_IDENTITIES`, and
 * an identity that two hosts list (each agent owner has one host). `identities` undefined: no `SAND_IDENTITIES`.
 */
export function checkAgentHosts(services: ServiceApp[], identities: string[] | undefined): void {
  const hosts = services.filter((service) => service.agentHost);
  if (hosts.length === 0) return;
  if (!identities) throw new Error("SAND_SERVICES has an agent host, but SAND_IDENTITIES is not set");
  const known = new Set(identities);
  const owner = new Map<string, string>();
  for (const host of hosts) {
    const names = host.agentHost!.identities.includes("*") ? identities : host.agentHost!.identities;
    for (const name of names) {
      if (!known.has(name)) throw new Error(`SAND_SERVICES: the agent host "${host.name}" names the identity "${name}", which is not in SAND_IDENTITIES`);
      const other = owner.get(name);
      if (other) throw new Error(`SAND_SERVICES: the identity "${name}" is in the agent hosts "${other}" and "${host.name}"; an identity has one host`);
      owner.set(name, host.name);
    }
  }
}
