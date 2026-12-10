import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IdentityError } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";
import { WebApp } from "../src/control/web-app.ts";

describe("the web app under /app/", () => {
  let base: string;
  let app: WebApp;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "sand-web-app-"));
    const dist = join(base, "dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), "<!doctype html><title>sand</title>");
    writeFileSync(join(dist, "assets", "index-abc.js"), "console.log(1)");
    writeFileSync(join(dist, "manifest.webmanifest"), "{}");
    writeFileSync(join(dist, "icon.png"), "png");
    writeFileSync(join(base, "secret.txt"), "not for the web");
    app = new WebApp(dist);
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  const get = async (path: string) => {
    const response = await app.serve(new URL(path, "http://control.test").pathname);
    return response && { status: response.status, type: response.headers.get("content-type"), cache: response.headers.get("cache-control"), location: response.headers.get("location"), text: await response.text() };
  };

  test("the page, the pages of the router, and the assets", async () => {
    expect(await get("/app/")).toMatchObject({ status: 200, type: "text/html; charset=utf-8", cache: "no-cache", text: "<!doctype html><title>sand</title>" });
    expect(await get("/app/s/abc/terminal")).toMatchObject({ status: 200, text: "<!doctype html><title>sand</title>" });
    expect(await get("/app/assets/index-abc.js")).toMatchObject({ status: 200, type: "text/javascript; charset=utf-8", cache: "public, max-age=31536000, immutable" });
    expect(await get("/app/icon.png")).toMatchObject({ status: 200, type: "image/png", text: "png" });
    expect(await get("/app/manifest.webmanifest")).toMatchObject({ status: 200, type: "application/manifest+json", cache: "no-cache" });
    expect(await get("/app")).toMatchObject({ status: 308, location: "/app/" });
  });

  test("a missing file is 404, a path out of the folder is 404, other paths are not the app", async () => {
    expect((await get("/app/assets/missing.js"))?.status).toBe(404);
    expect(await get("/app/assets/missing.png")).toMatchObject({ status: 404, text: "not found" });
    // Raw paths: the URL parser removes "..", but an encoded "/" stays in the path until the decode.
    expect((await app.serve("/app/..%2fsecret.txt"))?.status).toBe(404);
    expect((await app.serve("/app/..%2f..%2fsecret.txt"))?.status).toBe(404);
    expect((await app.serve("/app/../secret.txt"))?.status).toBe(404);
    expect((await app.serve("/app/%E0%A4%A"))?.status).toBe(404);
    expect(await get("/application")).toBeNull();
    expect(await get("/v1/sessions")).toBeNull();
  });

  test("the control plane: the address of the service opens the app, with the query; no web app: no page", async () => {
    const options = {
      store: new SqliteStore(),
      verifier: { async verify(): Promise<never> { throw new IdentityError("no"); } },
      allowedUsers: new Set<string>(),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
    };
    const service = new ControlPlane({ ...options, webApp: join(base, "dist") });
    const root = await service.fetch(new Request("https://control.test/?code=abc&state=xyz"));
    expect(root.status).toBe(302);
    expect(root.headers.get("location")).toBe("/app/?code=abc&state=xyz");
    expect((await service.fetch(new Request("https://control.test/app/"))).status).toBe(200);
    const none = new ControlPlane(options);
    expect((await none.fetch(new Request("https://control.test/"))).status).toBe(404);
  });
});
