import { describe, expect, test } from "bun:test";
import { HttpApi } from "@sand/client-core/http.ts";

/** The web client and the computers of the local agent (docs/host-agent.md, section 7). */

function capture() {
  const requests: { method: string; path: string; body: unknown }[] = [];
  const fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input as string, init);
    const text = await request.text();
    requests.push({ method: request.method, path: new URL(request.url).pathname, body: text ? JSON.parse(text) : null });
    if (request.method === "POST" && new URL(request.url).pathname === "/v1/sessions") {
      return Response.json({ session: { id: "ses_1" } }, { status: 201 });
    }
    return Response.json({ available: true, computers: [] });
  }) as typeof globalThis.fetch;
  return { requests, api: new HttpApi({ baseUrl: "http://control.test", token: async () => "t", fetch, retryMs: [] }) };
}

describe("the web client: a new sandbox on a computer", () => {
  test("the session request names the computer and carries the repositories with their refs", async () => {
    const { requests, api } = capture();
    await api.createSession({
      newSandbox: true, computerId: "cmp_0123456789abcdef0123", backendId: "docker", harness: "omp",
      repos: ["acme/app", "acme/lib"], repositoryBindings: [{ repo: "acme/app", ref: "release/2" }, { repo: "acme/lib" }],
      environment: "", prompt: "fix the login",
    });
    const made = requests.find((entry) => entry.method === "POST" && entry.path === "/v1/sessions");
    expect(made?.body).toMatchObject({
      backend: "docker",
      sandbox: { new: { computer: "cmp_0123456789abcdef0123" } },
      repos: [{ repo: "acme/app", ref: "release/2" }, { repo: "acme/lib" }],
      prompt: "fix the login",
    });
  });
});
