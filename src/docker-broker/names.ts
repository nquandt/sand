/**
 * HTTPS names of the containers of the agent in a Docker sandbox (docs/docker-design.md, "Slice 3b: HTTPS names").
 *
 * - The names: `<container>.sand.localhost`, `<service>.<project>.sand.localhost` (Compose), and the names of the
 *   label `sand.domain`. The broker makes them (nameEntries in broker.ts); the router in the forwarder uses them.
 * - The port of a container for its names: `httpPort`.
 * - The certificate authority of the names: one for each sandbox, in /state. Its X.509 name constraints permit only
 *   `sand.localhost` and the names below it, and no IP address. Thus a client that trusts it trusts no other name,
 *   also when the key is read in the sandbox.
 * - The leaf certificates: one for each name, made at the first connection with the name (SNI), kept in memory.
 *
 * The file uses only Bun, the built-in modules and the openssl command (as src/proxy/proxy.ts).
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The suffix of each name. `.localhost` names are loopback names (RFC 6761); no DNS server answers for them. */
export const NAME_SUFFIX = "sand.localhost";
/** The names of a container (commas or spaces). A name with no suffix gets `.sand.localhost`. The agent sets it. */
export const LABEL_DOMAIN = "sand.domain";
/** The port of a container for its names. The agent sets it. */
export const LABEL_HTTP_PORT = "sand.http.port";
/** The usual web ports, in the order of choice. Not 443: the router sends plain HTTP to the container. */
export const WEB_PORTS = [80, 8080, 8000, 3000, 5000, 5173, 4200, 8888, 9000];
/** The folder of the certificate authority of the names (on the state volume: it stays at a stop and a move). */
export const AUTHORITY_DIR = "/state/sand/names-ca";

/** One label of a name: lower case, letters, digits and "-" only, 63 characters at most ("" if nothing stays). */
export function dnsLabel(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 63)
    .replace(/-$/, "");
}

/** True for `sand.localhost` and each valid name below it. */
export function isSandName(name: string): boolean {
  if (name.length > 253) return false;
  if (name === NAME_SUFFIX) return true;
  if (!name.endsWith(`.${NAME_SUFFIX}`)) return false;
  return name
    .slice(0, -NAME_SUFFIX.length - 1)
    .split(".")
    .every((label) => label !== "" && dnsLabel(label) === label);
}

/** A name of the label `sand.domain` as a full name, or null. */
export function domainName(value: string): string | null {
  const name = value.trim().toLowerCase().replace(/\.$/, "");
  if (name === "" || name === NAME_SUFFIX) return null;
  const base = name.endsWith(`.${NAME_SUFFIX}`) ? name.slice(0, -NAME_SUFFIX.length - 1) : name;
  const labels = base.split(".").map(dnsLabel);
  if (labels.some((label) => label === "")) return null;
  const full = `${labels.join(".")}.${NAME_SUFFIX}`;
  return isSandName(full) ? full : null;
}

/** The names of one container: its name, its Compose service and project, and the names of `sand.domain`. */
export function hostNames(container: string, labels: Record<string, string>): string[] {
  const names: string[] = [];
  const own = dnsLabel(container);
  if (own) names.push(`${own}.${NAME_SUFFIX}`);
  const service = dnsLabel(labels["com.docker.compose.service"] ?? "");
  const project = dnsLabel(labels["com.docker.compose.project"] ?? "");
  if (service && project) names.push(`${service}.${project}.${NAME_SUFFIX}`);
  for (const value of (labels[LABEL_DOMAIN] ?? "").split(/[\s,]+/)) {
    const name = domainName(value);
    if (name) names.push(name);
  }
  return [...new Set(names)].filter(isSandName);
}

/**
 * The port of a container for its names: the label `sand.http.port`; else its one TCP port (published or exposed);
 * else the first usual web port of its ports; else 80.
 */
export function httpPort(labels: Record<string, string>, ports: number[]): number {
  const label = labels[LABEL_HTTP_PORT];
  if (label && /^\d+$/.test(label) && Number(label) >= 1 && Number(label) <= 65535) return Number(label);
  const unique = [...new Set(ports)];
  if (unique.length === 1) return unique[0]!;
  return WEB_PORTS.find((port) => unique.includes(port)) ?? 80;
}

/** The server name of a TLS ClientHello (SNI): `null` if there is none; `undefined` if more bytes must come. */
export function serverName(data: Buffer): string | null | undefined {
  if (data.length < 5) return undefined;
  if (data[0] !== 0x16) return null;
  const end = 5 + data.readUInt16BE(3);
  if (data.length < end) return undefined;
  try {
    let at = 5;
    if (data[at] !== 0x01) return null; // a ClientHello
    at += 4 + 2 + 32; // the handshake header, the version and the random
    at += 1 + data[at]!; // the session id
    at += 2 + data.readUInt16BE(at); // the cipher suites
    at += 1 + data[at]!; // the compression methods
    const extensionsEnd = at + 2 + data.readUInt16BE(at);
    at += 2;
    while (at + 4 <= Math.min(extensionsEnd, end)) {
      const type = data.readUInt16BE(at);
      const length = data.readUInt16BE(at + 2);
      at += 4;
      if (type === 0) {
        // server_name: a list; the first entry of type host_name (0).
        let item = at + 2;
        while (item + 3 <= at + length) {
          const kind = data[item]!;
          const size = data.readUInt16BE(item + 1);
          if (kind === 0) return data.subarray(item + 3, item + 3 + size).toString("latin1").toLowerCase();
          item += 3 + size;
        }
        return null;
      }
      at += length;
    }
    return null;
  } catch {
    return null;
  }
}

function openssl(args: string[], cwd: string): void {
  const result = spawnSync("openssl", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
  if (result.error) throw new Error(`openssl: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${result.stderr?.toString().trim()}`);
}

/**
 * The OpenSSL settings of the authority. The name constraints permit `sand.localhost` (and the names below it) and
 * exclude each IPv4 and IPv6 address. pathlen 0: it signs no other authority.
 */
export const AUTHORITY_CONFIG = `[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = sand names (sand.localhost only)
[ext]
basicConstraints = critical, CA:true, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;DNS:${NAME_SUFFIX}, excluded;IP:0.0.0.0/0.0.0.0, excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0
`;

/**
 * Make the authority in `dir` if it is not there, and give its certificate. The key has mode 0600 and the folder
 * 0700: only the user of the sandbox reads them. The containers of the agent cannot mount /state (the broker
 * permits only the workspace).
 */
export function makeAuthority(dir: string = AUTHORITY_DIR): string {
  const cert = join(dir, "ca.crt");
  const key = join(dir, "ca.key");
  if (existsSync(cert) && existsSync(key)) return readFileSync(cert, "utf8");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const work = mkdtempSync(join(dir, ".new-"));
  try {
    writeFileSync(join(work, "ca.cnf"), AUTHORITY_CONFIG);
    openssl(
      ["req", "-x509", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "3650", "-sha256", "-config", "ca.cnf"],
      work,
    );
    chmodSync(join(work, "ca.key"), 0o600);
    // The key first: a certificate is never there without its key.
    renameSync(join(work, "ca.key"), key);
    renameSync(join(work, "ca.crt"), cert);
    chmodSync(cert, 0o644);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return readFileSync(cert, "utf8");
}

/** How long a leaf certificate is valid, and when the router makes a new one. */
const LEAF_DAYS = 90;
const LEAF_RENEW_MS = 30 * 24 * 3600 * 1000;

/** The leaf certificates of the names, signed by the authority. All leaves have one key. */
export class Certificates {
  readonly key: string;
  readonly authority: string;
  private readonly cache = new Map<string, { at: number; cert: Promise<string> }>();
  private count = 0;

  private constructor(
    private readonly dir: string,
    private readonly work: string,
  ) {
    this.authority = readFileSync(join(dir, "ca.crt"), "utf8");
    openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", "leaf.key"], work);
    chmodSync(join(work, "leaf.key"), 0o600);
    this.key = readFileSync(join(work, "leaf.key"), "utf8");
  }

  /** The certificates of the authority in `dir`, or null if it has none (yet). */
  static open(dir: string = AUTHORITY_DIR): Certificates | null {
    if (!existsSync(join(dir, "ca.crt")) || !existsSync(join(dir, "ca.key"))) return null;
    return new Certificates(dir, mkdtempSync(join(tmpdir(), "sand-names-")));
  }

  /** The certificate of a name (PEM). Only `sand.localhost` and the names below it. */
  certificate(name: string): Promise<string> {
    if (!isSandName(name)) return Promise.reject(new Error(`"${name}" is not a name of ${NAME_SUFFIX}`));
    const found = this.cache.get(name);
    if (found && Date.now() - found.at < LEAF_RENEW_MS) return found.cert;
    const cert = this.issue(name);
    this.cache.set(name, { at: Date.now(), cert });
    cert.catch(() => this.cache.delete(name));
    return cert;
  }

  close(): void {
    rmSync(this.work, { recursive: true, force: true });
  }

  private async issue(name: string): Promise<string> {
    const base = `leaf-${++this.count}`;
    writeFileSync(
      join(this.work, `${base}.ext`),
      `basicConstraints = critical, CA:false\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:${name}\n`,
    );
    const serial = `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex").replace(/^./, "1")}`;
    try {
      await run(["req", "-new", "-key", "leaf.key", "-subj", `/CN=${name}`, "-out", `${base}.csr`], this.work);
      await run(
        [
          "x509", "-req", "-in", `${base}.csr`, "-CA", join(this.dir, "ca.crt"), "-CAkey", join(this.dir, "ca.key"),
          "-set_serial", serial, "-days", String(LEAF_DAYS), "-sha256", "-extfile", `${base}.ext`, "-out", `${base}.crt`,
        ],
        this.work,
      );
      return readFileSync(join(this.work, `${base}.crt`), "utf8");
    } finally {
      for (const ext of ["ext", "csr", "crt"]) rmSync(join(this.work, `${base}.${ext}`), { force: true });
    }
  }
}

/** openssl with no wait of the event loop (the router serves other connections meanwhile). */
async function run(args: string[], cwd: string): Promise<void> {
  const child = Bun.spawn(["openssl", ...args], { cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`openssl ${args[0]} failed: ${error.trim()}`);
}
