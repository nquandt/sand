import { expect, test } from "bun:test";
import { clearReloadQuery, hardReload, type ReloadEnvironment } from "../packages/ui-session/src/lib/app-reload.ts";

test("hardReload clears worker and Cache Storage state before a cache-busted navigation", async () => {
  const calls: string[] = [];
  let destination = "";
  const environment: ReloadEnvironment = {
    location: {
      href: "https://example.test/old/path",
      replace(url) { calls.push("replace"); destination = String(url); },
    },
    serviceWorker: {
      async getRegistrations() {
        calls.push("registrations");
        return [
          { async unregister() { calls.push("unregister:one"); return true; } },
          { async unregister() { calls.push("unregister:two"); return true; } },
        ];
      },
    },
    caches: {
      async keys() { calls.push("cache-keys"); return ["precache", "runtime"]; },
      async delete(name) { calls.push(`delete:${name}`); return true; },
    },
    now: () => 1_700_000_000_000,
  };

  await hardReload("/app/", environment);

  expect(calls).toEqual([
    "registrations", "unregister:one", "unregister:two", "cache-keys", "delete:precache", "delete:runtime", "replace",
  ]);
  expect(destination).toBe("https://example.test/app/?reload=1700000000000");
});

test("clearReloadQuery removes only the cache-buster and preserves auth query and route", () => {
  let replacement = "";
  const history = { replaceState(_state: unknown, _title: string, url?: string | URL | null) { replacement = String(url); } };

  expect(clearReloadQuery({ href: "https://example.test/app/?reload=12&code=auth#/projects" }, history)).toBe(true);
  expect(replacement).toBe("/app/?code=auth#/projects");
  expect(clearReloadQuery({ href: "https://example.test/app/?code=auth#/projects" }, history)).toBe(false);
});
