import type { SessionPolicy } from "../contract/session.ts";

/**
 * The service relay (docs/service-callers.md, "Relay"). A sandbox that a service made calls
 * `/relay/<service>/<path>` on the control plane; the control plane sends the call to the relay address of that
 * service with a token of its own managed identity. This module has the parts that do not need the service:
 * the limits, the header lists, the address, and the token cache.
 */

/** The largest request body that the relay accepts (1 MiB). */
export const RELAY_BODY_LIMIT = 1024 * 1024;

/** How long a relayed call may take, with its answer (60 s). */
export const RELAY_TIMEOUT_MS = 60_000;

/** The methods that the relay sends on. */
export const RELAY_METHODS: readonly string[] = ["GET", "POST", "DELETE"];

/** The only request headers of the sandbox that go to the service. Every other header stays here. */
export const RELAY_REQUEST_HEADERS: readonly string[] = ["content-type", "accept", "mcp-protocol-version", "mcp-session-id"];

/** The headers of one connection, and the cookies: they do not go back to the sandbox. */
const DROPPED_ANSWER_HEADERS = [
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer",
  "transfer-encoding", "upgrade", "content-encoding", "content-length", "set-cookie", "set-cookie2",
];

/** The facts that sand adds to a relayed call. */
export interface RelayFacts {
  /**
   * The person for `x-sand-user`. For an agent owner (docs/agent-host.md): the person of the running prompt, or null
   * (an agent actor, or no running prompt); then the header is not sent.
   */
  userId: string | null;
  sandboxId: string;
  /** The chat session on the sandbox, or null (a platform relay serves a sandbox with no chat session too). */
  sessionId: string | null;
  labels: Record<string, string>;
  requestId: string;
  /** The owner of the sandbox: `user:<object ID>` or `agent:<identity>` (docs/mcp-design.md, section 3.4). */
  principal?: string;
  /** R-15: the Git and pull-request policy of the session of the sandbox, as `x-sand-policy`. Null: none. */
  policy?: SessionPolicy | null;
  /**
   * The Switchboard profile of the chat session of the sandbox (`switchboardProfile` of its create call), as
   * `x-sand-profile`. Null: none; then the header is not sent. The sandbox cannot set it: `x-sand-profile` is not in
   * `RELAY_REQUEST_HEADERS`.
   */
  profile?: string | null;
}

/** The source of the tokens of sand's own identity (the managed identity in Azure). */
export interface RelayTokenSource {
  /** An access token for this scope (`<audience>/.default`). Never logged. */
  token(scope: string): Promise<string>;
}

/** The scope of a token for an audience: `<audience>/.default`, once. */
export function relayScope(audience: string): string {
  const trimmed = audience.trim().replace(/\/+$/, "");
  return /\/\.default$/i.test(trimmed) ? trimmed : `${trimmed}/.default`;
}

/**
 * The address of a relayed call: the relay address of the service, the rest of the path after `/relay/<name>`, and the
 * query. Null: the rest would leave the relay address (a dot segment, a backslash, or an encoded slash).
 */
export function relayTarget(base: string, rest: string, search: string): URL | null {
  if (rest !== "" && !rest.startsWith("/")) return null;
  if (rest.includes("\\") || /%2f|%5c/i.test(rest)) return null;
  if (rest.split("/").some((segment) => /^(\.|%2e){1,2}$/i.test(segment))) return null;
  const root = new URL(base);
  const prefix = root.pathname.replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(`${root.origin}${prefix}${rest}${search}`);
  } catch {
    return null;
  }
  if (url.origin !== root.origin) return null;
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`) && !(prefix === "" && url.pathname === "/")) return null;
  return url;
}

/** A header value as ASCII: a JSON text keeps its meaning with each other character as `\uXXXX`. */
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The request headers for the service: the allow list of the sandbox headers, the token, and the facts of sand. */
export function relayRequestHeaders(headers: Headers, token: string, facts: RelayFacts): Headers {
  const out = relayBaseHeaders(headers);
  out.set("authorization", `Bearer ${token}`);
  setRelayFacts(out, facts);
  return out;
}

/** The allow list of the sandbox headers. Nothing else of the sandbox goes on. */
export function relayBaseHeaders(headers: Headers): Headers {
  const out = new Headers();
  for (const name of RELAY_REQUEST_HEADERS) {
    const value = headers.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

/** The facts of sand as x-sand-* headers. */
export function setRelayFacts(out: Headers, facts: RelayFacts): void {
  if (facts.principal) out.set("x-sand-principal", facts.principal);
  if (facts.userId) out.set("x-sand-user", facts.userId);
  out.set("x-sand-sandbox", facts.sandboxId);
  if (facts.sessionId) out.set("x-sand-session", facts.sessionId);
  out.set("x-sand-labels", asciiJson(facts.labels));
  out.set("x-sand-request-id", facts.requestId);
  if (facts.policy) out.set("x-sand-policy", asciiJson(facts.policy));
  if (facts.profile) out.set("x-sand-profile", facts.profile);
}

/** The answer headers that go back to the sandbox: no cookie, no header of the connection. */
export function relayResponseHeaders(headers: Headers): Headers {
  const named = (headers.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const out = new Headers();
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (DROPPED_ANSWER_HEADERS.includes(lower) || named.includes(lower)) continue;
    out.append(name, value);
  }
  return out;
}

/** A token with its end, as `@azure/identity` gives it (`expiresOnTimestamp` in ms). */
export interface ExpiringToken {
  token: string;
  expiresOnTimestamp: number;
}

/** A token is used until this time before its end. */
const REFRESH_BEFORE_MS = 5 * 60 * 1000;

/**
 * The tokens of sand's identity, kept until shortly before their end. One request for each scope at a time.
 * The cache is in memory only; a token is never logged or written.
 */
export class CachedRelayTokens implements RelayTokenSource {
  private readonly cache = new Map<string, ExpiringToken>();
  private readonly pending = new Map<string, Promise<ExpiringToken>>();

  constructor(
    private readonly get: (scope: string) => Promise<ExpiringToken>,
    private readonly now: () => number = Date.now,
  ) {}

  async token(scope: string): Promise<string> {
    const cached = this.cache.get(scope);
    if (cached && cached.expiresOnTimestamp - REFRESH_BEFORE_MS > this.now()) return cached.token;
    let request = this.pending.get(scope);
    if (!request) {
      request = this.get(scope).finally(() => this.pending.delete(scope));
      this.pending.set(scope, request);
    }
    const fresh = await request;
    this.cache.set(scope, fresh);
    return fresh.token;
  }
}
