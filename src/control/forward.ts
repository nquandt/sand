/**
 * The forward path for the Azure requests of a sandbox with the credentials
 * outside (see docs/agent-identity.md). The egress proxy of the cloud backend
 * sends a request for an Azure API host to the control plane. The control plane
 * adds the token of the agent identity and sends the request to the host.
 *
 * This module has only the rules that do not need the service: the table of
 * the hosts, the header cleanup, and the placeholder token.
 */

/**
 * The hosts that the forward path serves, and the Entra resource of each host.
 * The forward path never sends a request to a host that is not in this table.
 */
export const FORWARD_HOSTS: Readonly<Record<string, string>> = {
  "management.azure.com": "https://management.azure.com/",
  "graph.microsoft.com": "https://graph.microsoft.com/",
};

/** The largest request body that the forward path accepts (16 MiB). */
export const FORWARD_BODY_LIMIT = 16 * 1024 * 1024;

/** The headers of one connection. They do not go to the next hop (RFC 9110, section 7.6.1). */
const HOP_BY_HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

/** The host name in the table for a value of the original host header. Null: the host is not in the table. */
export function forwardHost(value: string | null): string | null {
  if (!value) return null;
  const host = value.trim().toLowerCase().replace(/:443$/, "").replace(/\.$/, "");
  return Object.hasOwn(FORWARD_HOSTS, host) ? host : null;
}

/**
 * The address for the original target (the path and the query) on a host of the table.
 * Null: the target is not a path, or it names a different host.
 */
export function forwardUrl(host: string, target: string | null): URL | null {
  if (!target || !target.startsWith("/") || target.startsWith("//") || target.includes("\\")) return null;
  let url: URL;
  try {
    url = new URL(target, `https://${host}`);
  } catch {
    return null;
  }
  return url.hostname === host && url.protocol === "https:" && url.port === "" ? url : null;
}

/**
 * The request headers that go to the Azure host. The credentials of the sandbox and the
 * headers of the proxies stay here. `drop` has more names to remove: the forward headers of the backend.
 */
export function forwardRequestHeaders(headers: Headers, token: string, drop: string[] = []): Headers {
  const named = (headers.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const out = new Headers();
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.includes(lower) || named.includes(lower) || drop.includes(lower)) continue;
    if (["authorization", "x-identity-header", "x-api-key", "host", "content-length", "accept-encoding", "forwarded", "cookie"].includes(lower)) continue;
    if (lower.startsWith("x-ms-adc-") || lower.startsWith("x-forwarded-") || lower.startsWith("x-envoy-") || lower.startsWith("x-sand-")) continue;
    out.append(name, value);
  }
  out.set("authorization", `Bearer ${token}`);
  return out;
}

/**
 * The answer headers that go back to the sandbox. `fetch` decodes the body,
 * thus the encoding and the length of the original body do not apply.
 */
export function forwardResponseHeaders(headers: Headers): Headers {
  const named = (headers.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const out = new Headers();
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.includes(lower) || named.includes(lower) || lower === "content-encoding" || lower === "content-length") continue;
    out.append(name, value);
  }
  return out;
}

const base64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The token that a sandbox with the credentials outside gets from the identity endpoint.
 * It has the format of a JWT, because the Azure CLI reads the claims of the token
 * (it needs "tid"). It has no signature and no permission: the egress proxy sends
 * each request for a host of FORWARD_HOSTS to the forward path, and the forward path
 * uses the real token.
 */
export function placeholderToken(input: { tenantId: string; clientId: string; resource: string; now: Date }): {
  accessToken: string;
  expiresOn: number;
} {
  const iat = Math.floor(input.now.getTime() / 1000);
  const expiresOn = iat + 3600;
  const payload = {
    aud: input.resource,
    iss: `https://sts.windows.net/${input.tenantId}/`,
    iat,
    nbf: iat,
    exp: expiresOn,
    tid: input.tenantId,
    appid: input.clientId,
    oid: input.clientId,
    sub: input.clientId,
    sand_placeholder: "the control plane adds the real token outside the sandbox",
  };
  // The third part is not a signature. It is the word "outside" in base64url. The Azure CLI (PyJWT)
  // refuses a part that is not in the canonical base64url format, also with no signature check.
  const mark = Buffer.from("outside").toString("base64url");
  return { accessToken: `${base64url({ alg: "none", typ: "JWT" })}.${base64url(payload)}.${mark}`, expiresOn };
}
