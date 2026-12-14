import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect as netConnect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { type BrokerScope, LABEL_BROKER, LABEL_PORTS, LABEL_SANDBOX, nameEntries, planContainer } from "../src/docker-broker/broker.ts";
import { hostHeader, Router, webRoutesOf, type WebRoute } from "../src/docker-broker/forwarder.ts";
import {
  AUTHORITY_CONFIG,
  Certificates,
  dnsLabel,
  domainName,
  hostNames,
  httpPort,
  isSandName,
  makeAuthority,
  serverName,
} from "../src/docker-broker/names.ts";

/** Slice 3b of docs/docker-design.md: the HTTPS names of the containers of the agent. */
const scope: BrokerScope = { sandbox: "s1", network: "sand-box-g1", nanoCpus: 2e9, memoryBytes: 2 ** 31, pidsLimit: 2048, env: {} };

describe("docker names: the names", () => {
  test("a label of a name, and the names of sand.localhost", () => {
    expect(dnsLabel("Proj_Web.1")).toBe("proj-web-1");
    expect(dnsLabel("--a--b--")).toBe("a-b");
    expect(dnsLabel("___")).toBe("");
    expect(dnsLabel("x".repeat(70))).toHaveLength(63);
    expect(isSandName("sand.localhost")).toBe(true);
    expect(isSandName("web.shop.sand.localhost")).toBe(true);
    expect(isSandName("web..sand.localhost")).toBe(false);
    expect(isSandName("Web.sand.localhost")).toBe(false);
    expect(isSandName("example.com")).toBe(false);
    expect(isSandName("evilsand.localhost")).toBe(false);
  });

  test("the names of a container: its name, its Compose service and project, and the label sand.domain", () => {
    expect(hostNames("pga", {})).toEqual(["pga.sand.localhost"]);
    expect(hostNames("shop-web-1", { "com.docker.compose.service": "web", "com.docker.compose.project": "shop" })).toEqual([
      "shop-web-1.sand.localhost",
      "web.shop.sand.localhost",
    ]);
    expect(hostNames("hello", { "sand.domain": "greet, api.shop  docs.sand.localhost,example.com" })).toEqual([
      "hello.sand.localhost",
      "greet.sand.localhost",
      "api.shop.sand.localhost",
      "docs.sand.localhost",
      // Another domain is a name below sand.localhost too: no certificate is for example.com.
      "example.com.sand.localhost",
    ]);
    expect(domainName("sand.localhost")).toBeNull();
    expect(domainName("a..b")).toBeNull();
    expect(domainName("WWW.Site.")).toBe("www.site.sand.localhost");
  });

  test("the port of a container: the label, its one port, a usual web port, else 80", () => {
    expect(httpPort({ "sand.http.port": "9090" }, [80, 3000])).toBe(9090);
    expect(httpPort({ "sand.http.port": "x" }, [5432])).toBe(5432);
    expect(httpPort({}, [5432])).toBe(5432);
    expect(httpPort({}, [5432, 3000, 8080])).toBe(8080);
    expect(httpPort({}, [5432, 6379])).toBe(80);
    expect(httpPort({}, [])).toBe(80);
  });

  test("the broker keeps the labels sand.domain and sand.http.port of the agent, not the others", () => {
    const plan = planContainer(scope, { Image: "x", Labels: { "sand.domain": "app", "sand.http.port": "3000", "sand.broker": "other", keep: "1" } });
    expect(plan.body.Labels).toEqual({ "sand.domain": "app", "sand.http.port": "3000", keep: "1", [LABEL_PORTS]: "[]", [LABEL_SANDBOX]: "s1", [LABEL_BROKER]: "s1" });
  });

  test("the names of the running containers in a list answer", () => {
    const list = [
      {
        Id: "b2",
        Names: ["/sand-s1-shop-web-1"],
        State: "running",
        Labels: { [LABEL_BROKER]: "s1", "com.docker.compose.service": "web", "com.docker.compose.project": "shop" },
        Ports: [{ PrivatePort: 80, Type: "tcp" }, { PrivatePort: 53, Type: "udp" }],
        NetworkSettings: { Networks: { "sand-box-g1": { IPAddress: "172.20.0.5" } } },
      },
      {
        Id: "a1",
        Names: ["/sand-s1-api"],
        State: "running",
        Labels: { [LABEL_BROKER]: "s1", [LABEL_PORTS]: JSON.stringify([{ container: "3000/tcp", host: "30000" }]), "sand.domain": "web.shop" },
        Ports: [{ PrivatePort: 3000, Type: "tcp" }, { PrivatePort: 9229, Type: "tcp" }],
        NetworkSettings: { Networks: { "sand-box-g1": { IPAddress: "172.20.0.6" } } },
      },
      { Id: "c3", Names: ["/sand-s1-old"], State: "exited", Labels: { [LABEL_BROKER]: "s1" } },
      { Id: "d4", Names: ["/other"], State: "running", Labels: { [LABEL_BROKER]: "s2" } },
    ];
    const entries = nameEntries(scope, list);
    expect(entries).toEqual([
      { container: "api", id: "a1", address: "172.20.0.6", names: ["api.sand.localhost", "web.shop.sand.localhost"], port: 3000 },
      {
        container: "shop-web-1",
        id: "b2",
        address: "172.20.0.5",
        names: ["shop-web-1.sand.localhost", "web.shop.sand.localhost"],
        port: 80,
        service: "web",
        project: "shop",
      },
    ]);
    // One name, two containers: the first one (by its name) has it.
    const routes = webRoutesOf(entries);
    expect(routes.map((route) => `${route.host}>${route.target.container}:${route.target.port}`)).toEqual([
      "api.sand.localhost>api:3000",
      "web.shop.sand.localhost>api:3000",
      "shop-web-1.sand.localhost>shop-web-1:80",
    ]);
  });

  test("the Host header, and the server name of a TLS ClientHello", async () => {
    expect(hostHeader(Buffer.from("GET / HTTP/1.1\r\nHOST: Web.Shop.sand.localhost:8443\r\n\r\n"))).toBe("web.shop.sand.localhost");
    expect(hostHeader(Buffer.from("GET / HTTP/1.1\nhost: [::1]:80\n\n"))).toBe("[::1]");
    expect(hostHeader(Buffer.from("GET / HTTP/1.0\r\n\r\n"))).toBe("");
    // A real ClientHello, from the TLS client of Bun.
    const hello = await new Promise<Buffer>((resolve) => {
      const server = createServer((socket) => {
        socket.once("data", (data) => {
          resolve(Buffer.from(data));
          socket.destroy();
          server.close();
        });
      }).listen(0, "127.0.0.1", () => {
        const client = tlsConnect({ host: "127.0.0.1", port: (server.address() as { port: number }).port, servername: "web.shop.sand.localhost" });
        client.on("error", () => {});
      });
    });
    expect(serverName(hello)).toBe("web.shop.sand.localhost");
    expect(serverName(hello.subarray(0, 20))).toBeUndefined();
    expect(serverName(Buffer.from("GET / HTTP/1.1\r\n"))).toBeNull();
  });
});

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

describe.skipIf(!hasOpenssl)("docker names: the certificate authority", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sand-names-test-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const openssl = (...args: string[]) => {
    const result = spawnSync("openssl", args, { cwd: dir });
    return { code: result.status, out: `${result.stdout}${result.stderr}` };
  };

  test("one authority, made one time, that permits only sand.localhost and no IP address", () => {
    const authorityDir = join(dir, "ca");
    const cert = makeAuthority(authorityDir);
    expect(makeAuthority(authorityDir)).toBe(cert);
    if (process.platform !== "win32") {
      expect(statSync(join(authorityDir, "ca.key")).mode & 0o777).toBe(0o600);
      expect(statSync(authorityDir).mode & 0o777).toBe(0o700);
    }
    const text = openssl("x509", "-in", join(authorityDir, "ca.crt"), "-noout", "-text").out;
    expect(text).toMatch(/X509v3 Name Constraints: critical/);
    expect(text).toMatch(/Permitted:\s+DNS:sand\.localhost/);
    expect(text).toMatch(/Excluded:\s+IP:0\.0\.0\.0\/0\.0\.0\.0\s+IP:0:0:0:0:0:0:0:0\/0:0:0:0:0:0:0:0/);
    expect(text).toMatch(/CA:TRUE, pathlen:0/);
  });

  // One key and one request for the three certificates, and one verify for all: a process for each step did not end in
  // 5 s on a busy computer.
  test("a certificate for example.com or an IP address is refused, also when the key signs it", () => {
    const authorityDir = join(dir, "ca");
    makeAuthority(authorityDir);
    // A certificate that the key of the authority signs for another name: a client refuses it.
    expect(openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "leaf.key", "-subj", "/CN=leaf", "-out", "leaf.csr").code).toBe(0);
    const cases = [
      ["example.com", "DNS:example.com"],
      ["ip", "IP:127.0.0.1"],
      ["both", "DNS:web.sand.localhost,DNS:example.com"],
    ] as const;
    for (const [name, san] of cases) {
      writeFileSync(join(dir, `${name}.ext`), `basicConstraints=critical,CA:false\nextendedKeyUsage=serverAuth\nsubjectAltName=${san}\n`);
      const signed = openssl(
        "x509", "-req", "-in", "leaf.csr", "-CA", join(authorityDir, "ca.crt"), "-CAkey", join(authorityDir, "ca.key"),
        "-set_serial", "7", "-days", "1", "-extfile", `${name}.ext`, "-out", `${name}.crt`,
      );
      expect(signed.code).toBe(0);
    }
    const verify = openssl("verify", "-CAfile", join(authorityDir, "ca.crt"), ...cases.map(([name]) => `${name}.crt`));
    expect(verify.code).not.toBe(0);
    for (const [name] of cases) expect(verify.out).toContain(`${name}.crt: verification failed`);
    expect(verify.out.match(/subtree violation/g)).toHaveLength(cases.length);
    expect(verify.out).not.toContain(": OK");
  });

  test("the router makes no certificate for a name outside sand.localhost; its certificate verifies; a cache", async () => {
    const authorityDir = join(dir, "ca");
    makeAuthority(authorityDir);
    const certificates = Certificates.open(authorityDir)!;
    try {
      expect(certificates.certificate("example.com")).rejects.toThrow("is not a name of sand.localhost");
      writeFileSync(join(dir, "web.crt"), await certificates.certificate("web.shop.sand.localhost"));
      const verify = openssl("verify", "-CAfile", join(authorityDir, "ca.crt"), "web.crt");
      expect(verify.out).toContain("web.crt: OK");
      expect(new X509Certificate(readFileSync(join(dir, "web.crt"))).subjectAltName).toBe("DNS:web.shop.sand.localhost");
      // The cache: the same certificate again.
      expect(await certificates.certificate("web.shop.sand.localhost")).toBe(readFileSync(join(dir, "web.crt"), "utf8"));
    } finally {
      certificates.close();
    }
  });

  test("the configuration of the authority", () => {
    expect(AUTHORITY_CONFIG).toContain("nameConstraints = critical, permitted;DNS:sand.localhost,");
  });
});

/** A small web server: it answers with the Host header and the path that it got. */
function webServer(): Promise<Server> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.once("data", (data) => {
        const text = data.toString();
        const body = `web host=${hostHeader(Buffer.from(data))} line=${text.split("\r\n")[0]}`;
        socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function rawRequest(port: number, head: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    socket.on("connect", () => socket.write(head));
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on("close", () => resolve(Buffer.concat(chunks).toString()));
    socket.on("error", reject);
  });
}

function tlsRequest(port: number, servername: string, ca: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = tlsConnect({ host: "127.0.0.1", port, servername, ca }, () => socket.write(`GET /x HTTP/1.1\r\nHost: ${servername}\r\n\r\n`));
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on("close", () => resolve(Buffer.concat(chunks).toString()));
    socket.on("error", (error) => resolve(`error: ${error.message}`));
  });
}

describe("docker names: the router", () => {
  let web: Server;
  let webPort: number;
  let dir: string;
  const lines: string[] = [];
  beforeAll(async () => {
    web = await webServer();
    webPort = (web.address() as { port: number }).port;
    dir = mkdtempSync(join(tmpdir(), "sand-router-test-"));
  });
  afterAll(() => {
    web.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const route = (host: string, container: string): WebRoute => ({
    host,
    target: { container, id: container, address: "127.0.0.1", port: webPort, protocol: "tcp" },
    names: { container },
  });

  test("HTTP by the Host header; an unknown name gets the list of the names; a published port 80 wins", async () => {
    const dialed: string[] = [];
    const router = new Router({
      httpPort: 0,
      httpsPort: 0,
      log: (line) => lines.push(line),
      dial: (target) => {
        dialed.push(`${target.container}:${target.port}`);
        return netConnect({ host: target.address, port: target.port });
      },
    });
    try {
      await router.apply([route("web.shop.sand.localhost", "shop-web-1")]);
      const port = router.port("http")!;
      expect(port).toBeGreaterThan(0);
      const ok = await rawRequest(port, "GET /a HTTP/1.1\r\nHost: web.shop.sand.localhost\r\n\r\n");
      expect(ok).toContain("200 OK");
      expect(ok).toContain("web host=web.shop.sand.localhost line=GET /a HTTP/1.1");
      expect(dialed).toEqual([`shop-web-1:${webPort}`]);
      const unknown = await rawRequest(port, "GET / HTTP/1.1\r\nHost: nope.sand.localhost\r\n\r\n");
      expect(unknown).toContain("404 Not Found");
      expect(unknown).toContain("<b>nope.sand.localhost</b>");
      expect(unknown).toContain('href="https://web.shop.sand.localhost/"');
      const index = await rawRequest(port, "GET / HTTP/1.1\r\nHost: sand.localhost\r\n\r\n");
      expect(index).toContain("200 OK");
    } finally {
      router.close();
    }
    // A published port with the port of the router takes the port: the router does not listen on it.
    // The fixed port: one that the system just gave and that is free now (a random port in a fixed range could be in
    // use by another program, and the router then has no port: a flaky test).
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const fixedPort = probe.port;
    probe.stop(true);
    const fixed = new Router({ httpPort: fixedPort, log: (line) => lines.push(line) });
    try {
      await fixed.apply([route("a.sand.localhost", "a")]);
      expect(fixed.port("http")).toBeGreaterThan(0);
      await fixed.apply([route("a.sand.localhost", "a")], new Set([fixed.port("http")!]));
      expect(fixed.port("http")).toBeUndefined();
    } finally {
      fixed.close();
    }
  });

  /**
   * One router with HTTPS for the HTTPS tests (it owns its Certificates): each name gets its certificate (two openssl
   * processes) at its first use, in the test that uses it. One test with all names (about ten openssl processes) did
   * not end in 5 s on a busy computer.
   */
  let https: { port: number; ca: string; close: () => void } | null = null;
  async function httpsRouter(): Promise<{ port: number; ca: string }> {
    if (https) return https;
    makeAuthority(join(dir, "ca"));
    const certificates = Certificates.open(join(dir, "ca"))!;
    const router = new Router({ httpPort: 0, httpsPort: 0, log: (line) => lines.push(line) });
    https = { port: 0, ca: certificates.authority, close: () => router.close() };
    await router.useCertificates(certificates);
    await router.apply([route("web.shop.sand.localhost", "shop-web-1"), route("api.sand.localhost", "api")]);
    https.port = router.port("https")!;
    return https;
  }
  // The router and the certificate of sand.localhost before the tests (four openssl processes); the names in the tests.
  beforeAll(async () => {
    if (hasOpenssl) await httpsRouter();
  });
  afterAll(() => https?.close());

  test.skipIf(!hasOpenssl)("HTTPS by the server name: a certificate at the first use of a name; plain HTTP to the container", async () => {
    const { port, ca } = await httpsRouter();
    const web = await tlsRequest(port, "web.shop.sand.localhost", ca);
    expect(web).toContain("200 OK");
    expect(web).toContain("web host=web.shop.sand.localhost line=GET /x HTTP/1.1");
  });

  test.skipIf(!hasOpenssl)("HTTPS: a second name gets its own certificate and goes to its own container", async () => {
    const { port, ca } = await httpsRouter();
    expect(await tlsRequest(port, "api.sand.localhost", ca)).toContain("web host=api.sand.localhost");
  });

  test.skipIf(!hasOpenssl)("HTTPS: an unknown name below sand.localhost gets the list; another name gets a certificate that the client refuses", async () => {
    const { port, ca } = await httpsRouter();
    // An unknown name below sand.localhost: a valid certificate, and the list of the names.
    const unknown = await tlsRequest(port, "nope.sand.localhost", ca);
    expect(unknown).toContain("404 Not Found");
    expect(unknown).toContain('href="https://api.sand.localhost/"');
    // Another name: the certificate of sand.localhost, which the client refuses.
    expect(await tlsRequest(port, "example.com", ca)).toStartWith("error:");
  });
});
