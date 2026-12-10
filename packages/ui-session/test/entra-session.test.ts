import { expect, test } from "bun:test";
import { namespacedStorage, pendingEntraState, setupEntraSession } from "../src/lib/entra-session.ts";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

const config = { tenantId: "tenant", clientId: "client", scope: "api://client/use" };

test("namespaced Entra storage prefixes the localStorage keys of a host app", () => {
  const local = memoryStorage();
  const hostSand = namespacedStorage(local, "app.sand.");
  hostSand.setItem("sand.web.sign", "stored");
  expect(local.values.get("app.sand.sand.web.sign")).toBe("stored");
  hostSand.removeItem("sand.web.sign");
  expect(local.values.has("app.sand.sand.web.sign")).toBe(false);
});

test("Entra callback selects the account matching the stored PKCE state", async () => {
  const local = memoryStorage();
  const sandStorage = namespacedStorage(local, "app.sand.");
  local.setItem("sand.web.pkce", JSON.stringify({ state: "host-state", verifier: "v", at: Date.now() }));
  sandStorage.setItem("sand.web.pkce", JSON.stringify({ state: "sand-state", verifier: "v", at: Date.now() }));
  const replaceUrl: string[] = [];
  await expect(setupEntraSession({
    primary: { config, storage: local },
    secondary: { config: { ...config, scope: "api://client/sand.use" }, storage: sandStorage },
    env: { fetch: async () => Response.json({}), navigate: () => {}, redirectUri: "https://example.test/app/" },
    search: "?error=access_denied&state=sand-state",
    cleanUrl: "/app/#/projects",
    replaceUrl: (url) => replaceUrl.push(url),
  })).rejects.toThrow("access_denied");
  expect(sandStorage.getItem("sand.web.pkce")).toBeNull();
  expect(local.getItem("sand.web.pkce")).not.toBeNull();
  expect(replaceUrl).toEqual([]);
  expect(pendingEntraState(local)).toBe("host-state");
});
