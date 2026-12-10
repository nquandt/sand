// The changes of the deploy script to app registrations that it reuses (--entra-api-client-id and --entra-cli-client-id).
// A reused registration can belong to a different team. Thus the script never changes its app roles, and it sends a
// patch only for a value that is missing. This part has no Azure calls, so that the tests can use it.

export type ReusedApp = {
  id: string;
  appRoles?: { id: string; allowedMemberTypes: string[]; isEnabled: boolean; value: string }[];
  api?: Record<string, unknown> & { preAuthorizedApplications?: { appId: string; delegatedPermissionIds: string[] }[] };
  isFallbackPublicClient?: boolean | null;
  publicClient?: { redirectUris?: string[] };
  requiredResourceAccess?: { resourceAppId: string; resourceAccess: { id: string; type: string }[] }[];
};

export type ReusePatches = {
  /** The patch of the public client (the CLI registration), or null if it has all the values. */
  client: Record<string, unknown> | null;
  /** The patch of the API registration (the pre-authorized applications only), or null if it has all the values. */
  api: Record<string, unknown> | null;
};

/**
 * The patches for reused registrations. `serviceRole` is true if the profile has a service of mode `app`: then the
 * API registration must already have the enabled app role `Sand.Service` for applications. The owner of the
 * registration adds it; the script does not.
 */
export function reusePatches(app: ReusedApp, client: ReusedApp, ids: { api: string; cli: string }, scopeId: string, serviceRole: boolean): ReusePatches {
  if (serviceRole) {
    const role = app.appRoles?.find((item) => item.value === "Sand.Service");
    if (!role || !role.isEnabled || !role.allowedMemberTypes.includes("Application")) {
      throw new Error(
        'a service of mode "app" needs the enabled app role "Sand.Service" (allowed member type: Applications) on the reused API registration ' +
          `${ids.api}. The deploy does not change the app roles of a reused registration: ask the owner of the registration to add the role.`,
      );
    }
  }

  const access = structuredClone(client.requiredResourceAccess ?? []);
  let apiAccess = access.find((item) => item.resourceAppId.toLowerCase() === ids.api);
  let accessChanged = false;
  if (!apiAccess) {
    apiAccess = { resourceAppId: ids.api, resourceAccess: [] };
    access.push(apiAccess);
  }
  if (!apiAccess.resourceAccess.some((item) => item.id === scopeId && item.type === "Scope")) {
    apiAccess.resourceAccess.push({ id: scopeId, type: "Scope" });
    accessChanged = true;
  }
  const redirects = client.publicClient?.redirectUris ?? [];
  const clientPatch: Record<string, unknown> = {};
  if (client.isFallbackPublicClient !== true) clientPatch.isFallbackPublicClient = true;
  if (!redirects.includes("http://localhost")) clientPatch.publicClient = { redirectUris: [...redirects, "http://localhost"] };
  if (accessChanged) clientPatch.requiredResourceAccess = access;

  const preauthorized = structuredClone(app.api?.preAuthorizedApplications ?? []);
  let preauthorizedChanged = false;
  for (const id of new Set([ids.api, ids.cli])) {
    const existing = preauthorized.find((item) => item.appId.toLowerCase() === id);
    if (existing) {
      if (!existing.delegatedPermissionIds.includes(scopeId)) {
        existing.delegatedPermissionIds.push(scopeId);
        preauthorizedChanged = true;
      }
    } else {
      preauthorized.push({ appId: id, delegatedPermissionIds: [scopeId] });
      preauthorizedChanged = true;
    }
  }

  return {
    client: Object.keys(clientPatch).length ? clientPatch : null,
    // Only the API object, with all its other values as they are. No appRoles.
    api: preauthorizedChanged ? { api: { ...app.api, preAuthorizedApplications: preauthorized } } : null,
  };
}
