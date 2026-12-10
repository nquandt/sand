import { expect, test } from "bun:test";
import { parseDeploymentArgs } from "../scripts/deployment-config.ts";
import { reusePatches, type ReusedApp } from "../scripts/registration-reuse.ts";

const api = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const cli = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const scope = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const ids = { api, cli };
const worker = { id: "r1", allowedMemberTypes: ["Application"], isEnabled: true, value: "Orchestra.Worker" };

const ready = (): { app: ReusedApp; client: ReusedApp } => ({
  app: {
    id: "api-object",
    appRoles: [worker],
    api: { requestedAccessTokenVersion: 2, preAuthorizedApplications: [{ appId: api, delegatedPermissionIds: [scope] }, { appId: cli, delegatedPermissionIds: [scope] }] },
  },
  client: {
    id: "cli-object",
    isFallbackPublicClient: true,
    publicClient: { redirectUris: ["http://localhost"] },
    requiredResourceAccess: [{ resourceAppId: api, resourceAccess: [{ id: scope, type: "Scope" }] }],
  },
});

test("a reused registration with all the values gets no patch, and its app roles do not change", () => {
  const { app, client } = ready();
  expect(reusePatches(app, client, ids, scope, false)).toEqual({ client: null, api: null });
});

test("a patch of a reused API registration never has app roles", () => {
  const { app, client } = ready();
  app.api!.preAuthorizedApplications = [];
  const patches = reusePatches(app, client, ids, scope, false);
  expect(patches.client).toBeNull();
  expect(patches.api).not.toHaveProperty("appRoles");
  expect(patches.api).toEqual({
    api: { requestedAccessTokenVersion: 2, preAuthorizedApplications: [{ appId: api, delegatedPermissionIds: [scope] }, { appId: cli, delegatedPermissionIds: [scope] }] },
  });
  expect(app.appRoles).toEqual([worker]);
});

test("the client patch has only the missing values", () => {
  const { app, client } = ready();
  client.publicClient = { redirectUris: ["https://other"] };
  expect(reusePatches(app, client, ids, scope, false).client).toEqual({ publicClient: { redirectUris: ["https://other", "http://localhost"] } });
  client.isFallbackPublicClient = null;
  client.requiredResourceAccess = [];
  expect(Object.keys(reusePatches(app, client, ids, scope, false).client!).sort()).toEqual(["isFallbackPublicClient", "publicClient", "requiredResourceAccess"]);
});

test("an app service needs Sand.Service on the reused registration; the deploy does not add it", () => {
  const { app, client } = ready();
  expect(() => reusePatches(app, client, ids, scope, true)).toThrow(/owner of the registration/);
  app.appRoles = [worker, { id: "r2", allowedMemberTypes: ["User"], isEnabled: true, value: "Sand.Service" }];
  expect(() => reusePatches(app, client, ids, scope, true)).toThrow(/Sand.Service/);
  app.appRoles = [worker, { id: "r2", allowedMemberTypes: ["Application"], isEnabled: true, value: "Sand.Service" }];
  expect(reusePatches(app, client, ids, scope, true)).toEqual({ client: null, api: null });
});

test("the services of a profile carry the modes that the reuse check reads", () => {
  const values = parseDeploymentArgs([], JSON.stringify({
    allowedUsers: ["11111111-2222-3333-4444-555555555555"],
    services: [{ appId: "dddddddd-dddd-dddd-dddd-dddddddddddd", mode: "app", name: "planner" }],
  })).values;
  expect((JSON.parse(values.services!) as { modes: string[] }[]).some((item) => item.modes.includes("app"))).toBe(true);
});
