import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

/**
 * Entra sign-in for people (sand requirement ID-1). Shared by the sand control plane (src/control/identity.ts) and
 * other services: each service checks tokens for its own API audience.
 *
 * The caller sends an Entra access token for the API of this service. The
 * service checks the signature, the tenant, the audience and the scope. No
 * value of one tenant is in the code: all values come from the settings.
 */

export interface EntraSettings {
  tenantId: string;
  /** The application (client) ID of the API app registration. */
  clientId: string;
  /** The scope that a user token must have. */
  scope: string;
}

/** The person of a valid token. */
export interface EntraUser {
  /** The Entra object ID. */
  id: string;
  tenant: string;
  /** Sign-in name, for people to read. It is not an identifier. */
  login: string;
}

export class IdentityError extends Error {}

export class EntraVerifier {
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

  async verify(token: string): Promise<EntraUser> {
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
    const scopes = typeof payload.scp === "string" ? payload.scp.split(" ") : [];
    if (!scopes.includes(scope)) throw new IdentityError(`the Entra token does not have the scope "${scope}"`);
    if (typeof payload.oid !== "string" || !payload.oid) {
      throw new IdentityError("the Entra token has no object ID");
    }
    const login = payload.preferred_username ?? payload.upn ?? payload.unique_name ?? payload.oid;
    return { id: payload.oid, tenant: tenantId, login: String(login) };
  }
}

const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for an Entra object ID (a GUID). */
export const isObjectId = (value: string): boolean => OBJECT_ID.test(value);

/**
 * A non-empty JSON array of Entra object IDs, lower case. `name` is the setting, for the error message.
 * (sand's `parseAllowedUsers` in src/control/identity.ts has the same rule with its own message.)
 */
export function parseObjectIds(value: string | undefined, name: string): ReadonlySet<string> {
  const message = `${name} must be a non-empty JSON array of Entra object IDs`;
  let users: unknown;
  try {
    users = JSON.parse(value ?? "");
  } catch {
    throw new Error(message);
  }
  if (!Array.isArray(users) || users.length === 0 || !users.every((id) => typeof id === "string" && isObjectId(id))) {
    throw new Error(message);
  }
  return new Set(users.map((id: string) => id.toLowerCase()));
}
