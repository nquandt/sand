import { expect, test } from "bun:test";
import { HttpApi } from "@sand/client-core/http.ts";
import type { ServiceGrant, ServiceList } from "@sand/client-core/api.ts";

const appId = "11111111-2222-4333-8444-555555555555";
const grant: ServiceGrant = {
  appId,
  createdAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-04-01T00:00:00.000Z",
  revokedAt: null,
};
const list: ServiceList = {
  services: [{ appId, name: "planner", modes: ["app", "delegated"], grant }],
  unlisted: [],
};

test("service calls use the shared authenticated HTTP transport and typed response shapes", async () => {
  const requests: string[] = [];
  const api = new HttpApi({
    baseUrl: "https://control.test",
    token: async () => "person-token",
    fetch: async (request) => {
      requests.push(`${request.method} ${new URL(request.url).pathname} ${request.headers.get("authorization")}`);
      if (request.method === "GET") return Response.json(list);
      if (request.method === "PUT") return Response.json({ grant });
      return Response.json({ revoked: true });
    },
  });

  expect(await api.listServices()).toEqual(list);
  expect(await api.grantService(appId)).toEqual(grant);
  await api.revokeService(appId);
  expect(requests).toEqual([
    "GET /v1/services Bearer person-token",
    `PUT /v1/services/${appId}/grant Bearer person-token`,
    `DELETE /v1/services/${appId}/grant Bearer person-token`,
  ]);
});
