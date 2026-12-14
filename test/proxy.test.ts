import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import { authorityOf, CERT_BACKDATE_SECONDS, egressAllows, findRule, outgoing, parseHead, parseEgress, pathMatches, Proxy, type ProxyEgress, readsHost, type RulesFile, splitHostPort } from "../src/proxy/proxy.ts";

/** The local egress proxy of a Docker sandbox with the credentials outside (src/proxy/proxy.ts). */

const HEADERS = { host: "x-sand-original-host", target: "x-sand-original-target" };
/** The body of a manifest of the test registry. */
const MANIFEST = JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [] });

function rulesFor(control: string, port: number): RulesFile {
  return {
    forwardHeaders: HEADERS,
    rules: [
      { host: control, scheme: "http", port, headers: { authorization: "Bearer sbt_test", "x-identity-header": "sbt_test" } },
      {
        host: "azure.test",
        scheme: "http",
        headers: { authorization: "Bearer sbt_test" },
        forward: { host: `${control}:${port}`, scheme: "http", path: "/azure/forward" },
      },
    ],
  };
}

test("findRule matches the host, the scheme and the port", () => {
  const file = rulesFor("control.test", 80);
  expect(findRule(file, { host: "CONTROL.test.", scheme: "http" })?.host).toBe("control.test");
  expect(findRule(file, { host: "control.test", scheme: "http", port: 80 })?.host).toBe("control.test");
  expect(findRule(file, { host: "control.test", scheme: "http", port: 8080 })).toBeNull();
  expect(findRule(file, { host: "control.test", scheme: "https" })).toBeNull();
  expect(findRule(null, { host: "control.test", scheme: "http" })).toBeNull();
  expect(readsHost(file, "control.test", "http")).toBe(true);
  expect(readsHost(file, "other.test", "http")).toBe(false);
});

test("findRule matches the path and the method of a rule", () => {
  const file: RulesFile = {
    forwardHeaders: HEADERS,
    rules: [
      { host: "c.test", path: "/gateway/*", headers: { a: "1" } },
      { host: "c.test", path: "/identity/token", methods: ["GET"], headers: { b: "1" } },
    ],
  };
  const at = { host: "c.test", scheme: "https" } as const;
  expect(findRule(file, { ...at, path: "/gateway/v1/messages", method: "POST" })?.headers).toEqual({ a: "1" });
  expect(findRule(file, { ...at, path: "/identity/token", method: "get" })?.headers).toEqual({ b: "1" });
  expect(findRule(file, { ...at, path: "/identity/token", method: "POST" })).toBeNull();
  expect(findRule(file, { ...at, path: "/identity/token/x", method: "GET" })).toBeNull();
  expect(findRule(file, { ...at, path: "/v1/sandboxes/x/token", method: "POST" })).toBeNull();
  expect(findRule(file, { ...at, path: "/gatewayx", method: "GET" })).toBeNull();
  // A rule with a path does not match a request with no known path (a CONNECT).
  expect(findRule(file, at)).toBeNull();
  expect(pathMatches("/git/*", "/git/")).toBe(true);
  expect(pathMatches("/git/*", "/git")).toBe(false);
});

test("outgoing sets the rule headers and removes the forward headers of the sandbox", () => {
  const file = rulesFor("control.test", 80);
  const headers = new Headers({
    authorization: "Bearer placeholder",
    "x-sand-original-host": "evil.test",
    connection: "keep-alive, x-drop",
    "x-drop": "1",
    "content-type": "application/json",
  });
  const plain = outgoing(file, file.rules[0]!, "http", "control.test", "/v1/x?a=1", headers);
  expect(plain.url).toBe("http://control.test/v1/x?a=1");
  expect(plain.headers.get("authorization")).toBe("Bearer sbt_test");
  expect(plain.headers.get("x-identity-header")).toBe("sbt_test");
  expect(plain.headers.get("x-sand-original-host")).toBeNull();
  expect(plain.headers.get("x-drop")).toBeNull();
  expect(plain.headers.get("content-type")).toBe("application/json");

  const forward = outgoing(file, file.rules[1]!, "https", "azure.test", "/subscriptions?api-version=1", headers);
  expect(forward.url).toBe("http://control.test:80/azure/forward");
  expect(forward.headers.get("x-sand-original-host")).toBe("azure.test");
  expect(forward.headers.get("x-sand-original-target")).toBe("/subscriptions?api-version=1");
  expect(forward.headers.get("authorization")).toBe("Bearer sbt_test");
});

test("parseHead, splitHostPort and authorityOf", () => {
  expect(parseHead("CONNECT a.test:443 HTTP/1.1\r\nHost: a.test:443")).toEqual({
    method: "CONNECT",
    target: "a.test:443",
    version: "HTTP/1.1",
    lines: ["Host: a.test:443"],
  });
  expect(parseHead("not a request")).toBeNull();
  expect(splitHostPort("a.test", 443)).toEqual({ host: "a.test", port: 443 });
  expect(splitHostPort("[::1]:8080", 443)).toEqual({ host: "::1", port: 8080 });
  expect(splitHostPort("a.test:99999", 443)).toBeNull();
  expect(authorityOf("https", "a.test", 443)).toBe("a.test");
  expect(authorityOf("http", "a.test", 8080)).toBe("a.test:8080");
});

/**
 * openssl is there; then one certificate authority for all tests of this file, made one time by a proxy (the authority
 * of a proxy is in its folder). Each test that needs it copies it: an authority for each test (two openssl processes)
 * made the tests slow on a busy computer.
 */
const hasOpenssl = Bun.spawnSync(["openssl", "version"]).exitCode === 0;
const authority = mkdtempSync(join(tmpdir(), "sand-proxy-ca-"));
// The proxy writes the files of a host certificate to $TMPDIR/sand-proxy/<host>.* (/tmp with no TMPDIR). A folder of
// this run: two test runs at the same time on one computer wrote the same files, and a key then did not match its
// certificate.
const savedTmpdir = process.env.TMPDIR;
beforeAll(() => {
  process.env.TMPDIR = authority;
  if (hasOpenssl) new Proxy(authority).ensureAuthority();
});
afterAll(() => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  rmSync(authority, { recursive: true, force: true });
});
/** The authority of this file in the folder of the proxy of the test. */
function useAuthority(): void {
  for (const file of ["ca.key", "ca.crt"]) copyFileSync(join(authority, file), join(dir, file));
  proxy.ensureAuthority();
}

let dir: string;
let upstream: ReturnType<typeof Bun.serve>;
let proxyServer: Server;
let proxy: Proxy;
let sockets: Socket[];
let proxyPort: number;
let seen: { path: string; headers: Record<string, string> }[];
let closeStream: (() => void) | null = null;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "sand-proxy-"));
  seen = [];
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push({ path: `${url.pathname}${url.search}`, headers: Object.fromEntries(request.headers) });
      if (url.pathname.endsWith("/commands")) {
        // An SSE stream that stays open until the test closes it (the command stream of the bridge).
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('event: message\ndata: {"type":"welcome","ackedBridgeSeq":0}\n\n'));
            closeStream = () => controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/v2/library/alpine/manifests/sha256:abc") {
        // A registry manifest: a HEAD gets the headers of the GET (Bun.serve sends the length and no body).
        return new Response(MANIFEST, { headers: { "content-type": "application/vnd.oci.image.index.v1+json", "docker-content-digest": "sha256:abc" } });
      }
      return new Response(`ok ${url.pathname}`);
    },
  });
  proxy = new Proxy(dir);
  sockets = [];
  proxyServer = createServer((socket) => {
    sockets.push(socket);
    proxy.connection(socket);
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  proxyPort = (proxyServer.address() as { port: number }).port;
});

afterEach(async () => {
  upstream.stop(true);
  proxy.stop();
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => proxyServer.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

/** Send one plain HTTP request through the proxy, and give the full answer text. */
function viaProxy(url: string, headers: string[] = []): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(proxyPort, "127.0.0.1", () => {
      socket.write([`GET ${url} HTTP/1.1`, `Host: ${new URL(url).host}`, ...headers, "Connection: close", "", ""].join("\r\n"));
    });
    let text = "";
    socket.on("data", (chunk) => (text += chunk.toString()));
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
}

test("a request to the control host gets the token of the rules", async () => {
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rulesFor("127.0.0.1", upstream.port!)));
  const answer = await viaProxy(`http://127.0.0.1:${upstream.port}/gateway/v1/messages`, ["Authorization: Bearer outside"]);
  expect(answer).toContain("200 OK");
  expect(answer).toContain("ok /gateway/v1/messages");
  expect(seen[0]!.headers.authorization).toBe("Bearer sbt_test");
  expect(seen[0]!.headers["x-identity-header"]).toBe("sbt_test");
});

test("a request to an Azure host goes to the forward path with the original host and target", async () => {
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rulesFor("127.0.0.1", upstream.port!)));
  const answer = await viaProxy("http://azure.test/subscriptions?api-version=2022-12-01", [
    "Authorization: Bearer placeholder",
    "x-sand-original-host: evil.test",
  ]);
  expect(answer).toContain("ok /azure/forward");
  expect(seen[0]!.path).toBe("/azure/forward");
  expect(seen[0]!.headers["x-sand-original-host"]).toBe("azure.test");
  expect(seen[0]!.headers["x-sand-original-target"]).toBe("/subscriptions?api-version=2022-12-01");
  expect(seen[0]!.headers.authorization).toBe("Bearer sbt_test");
});

test("with no rules, the proxy sends the request on with no change", async () => {
  const answer = await viaProxy(`http://127.0.0.1:${upstream.port}/v1/x`, ["Authorization: Bearer outside"]);
  expect(answer).toContain("ok /v1/x");
  expect(seen[0]!.headers.authorization).toBe("Bearer outside");
});

test("rules that are not valid make the proxy read no requests", async () => {
  writeFileSync(join(dir, "rules.json"), "{not json");
  await viaProxy(`http://127.0.0.1:${upstream.port}/v1/x`, ["Authorization: Bearer outside"]);
  expect(seen[0]!.headers.authorization).toBe("Bearer outside");
});

test("a POST body goes on to the control host", async () => {
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rulesFor("127.0.0.1", upstream.port!)));
  const answer = await new Promise<string>((resolve, reject) => {
    const socket = connect(proxyPort, "127.0.0.1", () => {
      socket.write(`POST http://127.0.0.1:${upstream.port}/v1/post HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhel`);
      setTimeout(() => socket.write("lo"), 50);
    });
    let text = "";
    socket.on("data", (chunk) => (text += chunk.toString()));
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
  expect(answer).toContain("ok /v1/post");
  expect(seen[0]!.headers.authorization).toBe("Bearer sbt_test");
});

test("an HTTPS request through CONNECT gets the rules, with a certificate of the proxy authority", async () => {
  if (!hasOpenssl) return;
  useAuthority();
  writeFileSync(
    join(dir, "rules.json"),
    JSON.stringify({
      forwardHeaders: HEADERS,
      rules: [
        {
          host: "secure.test",
          scheme: "https",
          headers: { authorization: "Bearer sbt_test" },
          forward: { host: `127.0.0.1:${upstream.port}`, scheme: "http", path: "/azure/forward" },
        },
      ],
    }),
  );
  const answer = await fetch("https://secure.test/subscriptions?x=1", {
    headers: { authorization: "Bearer placeholder" },
    proxy: `http://127.0.0.1:${proxyPort}`,
    tls: { ca: readFileSync(join(dir, "ca.crt"), "utf8") },
  } as RequestInit);
  expect(await answer.text()).toBe("ok /azure/forward");
  expect(seen[0]!.headers["x-sand-original-host"]).toBe("secure.test");
  expect(seen[0]!.headers["x-sand-original-target"]).toBe("/subscriptions?x=1");
  expect(seen[0]!.headers.authorization).toBe("Bearer sbt_test");
});

test("a HEAD through CONNECT keeps the length, the type and the digest of the upstream; a GET gets the body", async () => {
  if (!hasOpenssl) return;
  useAuthority();
  // The proxy reads registry.test (a rule, as for a Docker feed with credentials) and sends it to the upstream.
  const rules: RulesFile = {
    forwardHeaders: HEADERS,
    rules: [{ host: "registry.test", scheme: "https", headers: { authorization: "Bearer sbt_test" }, forward: { host: `127.0.0.1:${upstream.port}`, scheme: "http", path: "/v2/library/alpine/manifests/sha256:abc" } }],
  };
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rules));
  const through = { proxy: `http://127.0.0.1:${proxyPort}`, tls: { ca: readFileSync(join(dir, "ca.crt"), "utf8") } };
  const url = "https://registry.test/v2/library/alpine/manifests/sha256:abc";
  const head = await fetch(url, { method: "HEAD", ...through } as RequestInit);
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(MANIFEST.length));
  expect(head.headers.get("content-type")).toBe("application/vnd.oci.image.index.v1+json");
  expect(head.headers.get("docker-content-digest")).toBe("sha256:abc");
  // The length is that of the body with no encoding.
  expect(seen[0]!.headers["accept-encoding"]).toBe("identity");
  const get = await fetch(url, through as RequestInit);
  expect(get.headers.get("docker-content-digest")).toBe("sha256:abc");
  expect(await get.text()).toBe(MANIFEST);
});

/** Rules with a control path to the test upstream: the same paths as the rules of the control plane. */
function controlRules(): void {
  const at = { host: "127.0.0.1", scheme: "http" as const, port: upstream.port! };
  const bearer = { authorization: "Bearer sbt_test" };
  const file: RulesFile = {
    forwardHeaders: HEADERS,
    rules: [
      { ...at, path: "/gateway/*", headers: bearer },
      { ...at, path: "/git/*", headers: bearer },
      { ...at, path: "/bridge/*", headers: bearer },
      { ...at, path: "/identity/token", methods: ["GET"], headers: { "x-identity-header": "sbt_test" } },
      { ...at, path: "/relay/*", headers: bearer },
    ],
    control: `http://127.0.0.1:${upstream.port}`,
  };
  writeFileSync(join(dir, "rules.json"), JSON.stringify(file));
}

test("the control path streams the command stream of the bridge, with the token of the rules", async () => {
  controlRules();
  const answer = await fetch(`http://127.0.0.1:${proxyPort}/bridge/v1/sessions/s1/commands`, { headers: { accept: "text/event-stream" } });
  expect(answer.status).toBe(200);
  const reader = answer.body!.getReader();
  // The first frame comes while the upstream keeps the stream open: the proxy does not buffer the answer.
  const first = await Promise.race([reader.read(), Bun.sleep(3000).then(() => null)]);
  expect(first).not.toBeNull();
  expect(new TextDecoder().decode(first!.value)).toContain('"welcome"');
  expect(seen[0]!.headers.authorization).toBe("Bearer sbt_test");
  closeStream?.();
  while (!(await reader.read()).done);
  const posted = await fetch(`http://127.0.0.1:${proxyPort}/bridge/v1/sessions/s1/events`, { method: "POST", body: '{"messages":[]}' });
  expect(await posted.text()).toBe("ok /bridge/v1/sessions/s1/events");
  expect(seen[1]!.headers.authorization).toBe("Bearer sbt_test");
});

/** Send raw bytes to the proxy and give the full answer text. */
function raw(text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(proxyPort, "127.0.0.1", () => socket.write(text));
    let body = "";
    socket.on("data", (chunk) => {
      body += chunk.toString();
      if (/\r\n\r\n/.test(body) && /content-length: 0|"error"|ok /i.test(body)) socket.end();
    });
    socket.on("close", () => resolve(body));
    socket.on("error", reject);
  });
}

test("a request to the proxy itself goes to the control plane with the token of the rules", async () => {
  controlRules();
  const answer = await fetch(`http://127.0.0.1:${proxyPort}/gateway/v1/messages?x=1`, {
    method: "POST",
    headers: { authorization: "Bearer outside", "x-sand-original-host": "evil.test" },
    body: "hello",
  });
  expect(await answer.text()).toBe("ok /gateway/v1/messages");
  expect(seen[0]!.path).toBe("/gateway/v1/messages?x=1");
  expect(seen[0]!.headers.authorization).toBe("Bearer sbt_test");
  // The identity header goes only to the identity endpoint.
  expect(seen[0]!.headers["x-identity-header"]).toBeUndefined();
  expect(seen[0]!.headers["x-sand-original-host"]).toBeUndefined();
  expect(seen[0]!.headers.host).toBe(`127.0.0.1:${upstream.port}`);
});

test("the control path accepts a body in chunks, and more than one request on a connection", async () => {
  controlRules();
  const text = await new Promise<string>((resolve, reject) => {
    const socket = connect(proxyPort, "127.0.0.1", () => {
      socket.write("POST /git/a HTTP/1.1\r\nHost: sand-proxy:3128\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n");
    });
    let body = "";
    socket.on("data", (chunk) => {
      body += chunk.toString();
      // The second request goes on the same connection after the first answer.
      if (body.includes("ok /git/a") && !body.includes("/git/b")) {
        socket.write("GET /git/b HTTP/1.1\r\nHost: sand-proxy:3128\r\n\r\n");
      }
      if (body.includes("ok /git/b")) socket.destroy();
    });
    socket.on("close", () => resolve(body));
    socket.on("error", reject);
  });
  expect(text).toContain("ok /git/a");
  expect(text).toContain("ok /git/b");
  expect(seen.map((item) => item.headers.authorization)).toEqual(["Bearer sbt_test", "Bearer sbt_test"]);
});

test("with no address of the control plane, the control path gives 502", async () => {
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rulesFor("127.0.0.1", upstream.port!)));
  const answer = await fetch(`http://127.0.0.1:${proxyPort}/gateway/v1/messages`);
  expect(answer.status).toBe(502);
  expect(seen).toHaveLength(0);
});

test("CONNECT to the control plane host is a plain tunnel: the proxy adds no token", async () => {
  const file = rulesFor("127.0.0.1", upstream.port!);
  file.rules.push({ host: "127.0.0.1", scheme: "https", headers: { authorization: "Bearer sbt_test" } });
  writeFileSync(join(dir, "rules.json"), JSON.stringify({ ...file, control: `https://127.0.0.1:${upstream.port}` }));
  const text = await new Promise<string>((resolve, reject) => {
    const socket = connect(proxyPort, "127.0.0.1", () => {
      socket.write(`CONNECT 127.0.0.1:${upstream.port} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      socket.once("data", () => socket.write("GET /direct HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer outside\r\nConnection: close\r\n\r\n"));
    });
    let body = "";
    socket.on("data", (chunk) => (body += chunk.toString()));
    socket.on("close", () => resolve(body));
    socket.on("error", reject);
  });
  expect(text).toContain("ok /direct");
  expect(seen[0]!.headers.authorization).toBe("Bearer outside");
});

test("the control path sends only the gateway, the Git proxy and GET /identity/token", async () => {
  controlRules();
  const identity = await fetch(`http://127.0.0.1:${proxyPort}/identity/token?resource=x`, { headers: { "x-identity-header": "placeholder" } });
  expect(identity.status).toBe(200);
  expect(seen[0]!.headers["x-identity-header"]).toBe("sbt_test");
  expect(seen[0]!.headers.authorization).toBeUndefined();

  const refused = [
    ["POST", "/v1/sandboxes/sbx_new/token"],
    ["GET", "/v1/me"],
    ["GET", "/v1/sandboxes"],
    ["POST", "/identity/token"],
    ["POST", "/azure/forward"],
    ["GET", "/gatewayx"],
    ["GET", "/"],
  ] as const;
  for (const [method, path] of refused) {
    const answer = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { method, body: method === "POST" ? "{}" : undefined });
    expect(answer.status).toBe(403);
    expect((await answer.text()).match(/sbt_/g)).toBeNull();
  }
  // Only the identity request went to the control plane.
  expect(seen).toHaveLength(1);
});

test("the control path sends the service relay with the token; the other paths still get 403", async () => {
  controlRules();
  const answer = await fetch(`http://127.0.0.1:${proxyPort}/relay/planner/mcp?x=1`, {
    method: "POST",
    headers: { authorization: "Bearer outside", "content-type": "application/json" },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  expect(await answer.text()).toBe("ok /relay/planner/mcp");
  expect(seen[0]!.path).toBe("/relay/planner/mcp?x=1");
  expect(seen[0]!.headers.authorization).toBe("Bearer sbt_test");
  for (const [method, path] of [["POST", "/relayx/planner/mcp"], ["POST", "/relay"], ["GET", "/v1/me"], ["POST", "/azure/forward"]] as const) {
    const refused = await fetch(`http://127.0.0.1:${proxyPort}${path}`, { method, body: method === "POST" ? "{}" : undefined });
    expect(refused.status).toBe(403);
    const text = await refused.text();
    expect(text.match(/sbt_/g)).toBeNull();
    expect(text).toContain("the service relay");
  }
  expect(seen).toHaveLength(1);
});

test("a path with dot segments on the control path does not get past the allowlist", async () => {
  controlRules();
  for (const path of ["/gateway/../v1/me", "/gateway/%2e%2e/v1/sandboxes/sbx_new/token", "/git/./../v1/me"]) {
    const text = await raw(`POST ${path} HTTP/1.1\r\nHost: sand-proxy:3128\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    expect(text).toContain("403");
  }
  expect(seen).toHaveLength(0);
});

test("a plain request to the control host on a different port gets no token", async () => {
  controlRules();
  const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    seen.push({ path: new URL(request.url).pathname, headers: Object.fromEntries(request.headers) });
    return new Response("other");
  } });
  try {
    const answer = await viaProxy(`http://127.0.0.1:${other.port}/gateway/v1/messages`, ["Authorization: Bearer placeholder"]);
    expect(answer).toContain("other");
    expect(seen[0]!.headers.authorization).toBe("Bearer placeholder");
  } finally {
    other.stop(true);
  }
});

test("CONNECT to a host with rules on a port other than 443 is refused", async () => {
  writeFileSync(
    join(dir, "rules.json"),
    JSON.stringify({ forwardHeaders: HEADERS, rules: [{ host: "secure.test", headers: { authorization: "Bearer sbt_test" } }] }),
  );
  const text = await raw("CONNECT secure.test:8443 HTTP/1.1\r\nHost: secure.test:8443\r\n\r\n");
  expect(text).toContain("403 Forbidden");
  const upper = await raw("CONNECT SECURE.test.:22 HTTP/1.1\r\nHost: x\r\n\r\n");
  expect(upper).toContain("403 Forbidden");
});

test("the certificates of the proxy start some minutes in the past, so that a small clock change does not break TLS", async () => {
  if (!hasOpenssl) return;
  useAuthority();
  const ca = new X509Certificate(readFileSync(join(dir, "ca.crt")));
  const start = Date.parse(ca.validFrom);
  expect(Date.now() - start).toBeGreaterThan((CERT_BACKDATE_SECONDS - 120) * 1000);
  expect(ca.ca).toBe(true);
  expect(Date.parse(ca.validTo) - Date.now()).toBeGreaterThan(3000 * 86_400_000);
});

test("parseEgress reads the mode and refuses a value that is not valid", () => {
  expect(parseEgress(undefined)).toEqual({ mode: "open", allowHosts: [] });
  expect(parseEgress('{"mode":"deny","allowHosts":[]}')).toEqual({ mode: "deny", allowHosts: [] });
  expect(parseEgress('{"mode":"allow-list","allowHosts":["API.Example.","*.npmjs.org"]}').allowHosts).toEqual(["api.example", "*.npmjs.org"]);
  expect(() => parseEgress('{"mode":"closed"}')).toThrow();
  expect(() => parseEgress('{"mode":"allow-list","allowHosts":["*"]}')).toThrow();
  expect(() => parseEgress("not json")).toThrow();
});

test("egressAllows: open lets each host out; deny only the hosts with rules; allow-list also its hosts", () => {
  const file: RulesFile = { forwardHeaders: HEADERS, rules: [{ host: "control.test", headers: {} }] };
  const deny: ProxyEgress = { mode: "deny", allowHosts: [] };
  const list: ProxyEgress = { mode: "allow-list", allowHosts: ["api.example", "*.npmjs.org"] };
  expect(egressAllows({ mode: "open", allowHosts: [] }, null, "any.test")).toBe(true);
  expect(egressAllows(deny, file, "CONTROL.test.")).toBe(true);
  expect(egressAllows(deny, file, "any.test")).toBe(false);
  expect(egressAllows(deny, null, "control.test")).toBe(false);
  expect(egressAllows(list, file, "control.test")).toBe(true);
  expect(egressAllows(list, file, "api.example")).toBe(true);
  expect(egressAllows(list, file, "registry.npmjs.org")).toBe(true);
  expect(egressAllows(list, file, "npmjs.org")).toBe(false);
  expect(egressAllows(list, file, "evilnpmjs.org")).toBe(false);
  expect(egressAllows(list, file, "other.example")).toBe(false);
});

test("a proxy with the egress mode deny refuses a host with no rule, on CONNECT and on plain HTTP", async () => {
  writeFileSync(join(dir, "rules.json"), JSON.stringify(rulesFor("127.0.0.1", upstream.port!)));
  const closed = new Proxy(dir, { mode: "deny", allowHosts: [] });
  const open: Socket[] = [];
  const server = createServer((socket) => {
    open.push(socket);
    closed.connection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const send = (text: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = connect(port, "127.0.0.1", () => socket.write(text));
      let body = "";
      socket.on("data", (chunk) => {
        body += chunk.toString();
        if (/\r\n\r\n/.test(body)) {
          resolve(body);
          socket.destroy();
        }
      });
      socket.on("close", () => resolve(body));
      socket.on("error", reject);
    });
  try {
    expect(await send("CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n")).toContain("403 Forbidden");
    expect(await send(`GET http://localhost:${upstream.port}/x HTTP/1.1\r\nHost: localhost\r\n\r\n`)).toContain("403 Forbidden");
    // The host with rules goes out.
    expect(await send(`GET http://127.0.0.1:${upstream.port}/gateway/v1/messages HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)).toContain("200 OK");
  } finally {
    closed.stop();
    for (const socket of open) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});
