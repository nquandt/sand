// Prototype: a Docker API broker for one sandbox. It listens on a Unix socket that the sandbox mounts, and it
// forwards to the real engine socket. One request per connection (Connection: close), then raw piping, so attach,
// logs -f and exec (hijacked streams) work. Policy: labels every container with the sandbox, puts it on the sandbox
// network, refuses privileged, host namespaces, bind mounts, devices and added capabilities, caps memory and CPU,
// and hides and refuses containers of other sandboxes.
import net from "node:net";
import fs from "node:fs";

const LISTEN = process.env.BROKER_SOCKET ?? "/broker/docker.sock";
const ENGINE = "/var/run/docker.sock";
const SANDBOX = process.env.SANDBOX ?? "demo";
const NETWORK = `sand-${SANDBOX}`;
const LABEL = "sand.sandbox";
const MAX_MEMORY = 1024 * 1024 * 1024; // 1 GiB per container
const MAX_NANO_CPUS = 1e9; // 1 CPU per container

function engine(method, path, body) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(ENGINE);
    const payload = body ? JSON.stringify(body) : "";
    socket.write(`${method} ${path} HTTP/1.1\r\nHost: docker\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`);
    const chunks = [];
    socket.on("data", (c) => chunks.push(c));
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString();
      const status = Number(text.split(" ")[1]);
      const raw = text.slice(text.indexOf("\r\n\r\n") + 4);
      // The engine can answer with chunked encoding; take the JSON between the first { and the last }.
      const json = raw.includes("{") ? raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1) : "";
      resolve({ status, json: json ? JSON.parse(json) : null });
    });
    socket.on("error", reject);
  });
}

async function ensureNetwork() {
  const found = await engine("GET", `/networks/${NETWORK}`);
  if (found.status === 200) return;
  await engine("POST", "/networks/create", { Name: NETWORK, Driver: "bridge", Labels: { [LABEL]: SANDBOX } });
}

function refuse(client, status, message) {
  const body = JSON.stringify({ message: `sand broker: ${message}` });
  client.end(`HTTP/1.1 ${status} Refused\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

/** null: allowed. A string: the reason of the refusal. Changes the body in place. */
function policyForCreate(spec) {
  const host = (spec.HostConfig ??= {});
  if (host.Privileged) return "privileged containers are not allowed";
  for (const key of ["PidMode", "IpcMode", "UTSMode", "UsernsMode", "CgroupnsMode"]) {
    if (host[key] === "host") return `${key}=host is not allowed`;
  }
  if (host.NetworkMode === "host") return "the host network is not allowed";
  if ((host.Binds ?? []).some((b) => b.split(":")[0].startsWith("/") || b.split(":")[0].includes("\\"))) return "bind mounts of host paths are not allowed (use a named volume)";
  if ((host.Mounts ?? []).some((m) => m.Type === "bind")) return "bind mounts of host paths are not allowed (use a named volume)";
  if ((host.Devices ?? []).length > 0) return "devices are not allowed";
  if ((host.CapAdd ?? []).length > 0) return "added capabilities are not allowed";
  if ((host.SecurityOpt ?? []).some((o) => /unconfined/.test(o))) return "unconfined security options are not allowed";
  spec.Labels = { ...(spec.Labels ?? {}), [LABEL]: SANDBOX };
  host.Memory = Math.min(host.Memory || MAX_MEMORY, MAX_MEMORY);
  host.NanoCpus = Math.min(host.NanoCpus || MAX_NANO_CPUS, MAX_NANO_CPUS);
  // Every container joins the sandbox network. Compose's own network stays too (service names keep working),
  // because compose connects it after the create; a container with no network gets the sandbox network.
  if (!host.NetworkMode || host.NetworkMode === "default" || host.NetworkMode === "bridge") {
    host.NetworkMode = NETWORK;
    const endpoints = spec.NetworkingConfig?.EndpointsConfig ?? {};
    const own = endpoints.default ?? endpoints.bridge ?? {};
    delete endpoints.default;
    delete endpoints.bridge;
    spec.NetworkingConfig = { EndpointsConfig: { ...endpoints, [NETWORK]: own } };
  }
  return null;
}

async function ownedContainer(id) {
  const found = await engine("GET", `/containers/${encodeURIComponent(id)}/json`);
  return found.status === 200 && found.json?.Config?.Labels?.[LABEL] === SANDBOX;
}

function readRequest(client) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const head = buffer.subarray(0, end).toString();
      const lengthMatch = /\r\ncontent-length:\s*(\d+)/i.exec(head);
      const chunked = /\r\ntransfer-encoding:\s*chunked/i.test(head);
      const length = lengthMatch ? Number(lengthMatch[1]) : 0;
      const rest = buffer.subarray(end + 4);
      // A chunked body (image build context, docker cp) is streamed through as it is.
      if (chunked || rest.length >= length) {
        client.off("data", onData);
        client.pause();
        resolve({ head, rest, length, chunked });
      }
    };
    client.on("data", onData);
    client.on("error", reject);
  });
}

async function handle(client) {
  const { head, rest, length, chunked } = await readRequest(client);
  const [requestLine, ...headerLines] = head.split("\r\n");
  let [method, target] = requestLine.split(" ");
  const url = new URL(target, "http://docker");
  const path = url.pathname.replace(/^\/v[\d.]+/, "");
  let body = chunked ? rest : rest.subarray(0, length);

  if (method === "POST" && path === "/containers/create") {
    const spec = JSON.parse(body.toString() || "{}");
    const reason = policyForCreate(spec);
    if (reason) return refuse(client, 403, reason);
    await ensureNetwork();
    body = Buffer.from(JSON.stringify(spec));
  } else if (method === "GET" && path === "/containers/json") {
    const filters = JSON.parse(url.searchParams.get("filters") ?? "{}");
    // The filters have two forms: {"label": ["a=b"]} and {"label": {"a=b": true}}.
    const labels = filters.label ?? {};
    if (Array.isArray(labels)) labels.push(`${LABEL}=${SANDBOX}`);
    else labels[`${LABEL}=${SANDBOX}`] = true;
    filters.label = labels;
    url.searchParams.set("filters", JSON.stringify(filters));
    target = url.pathname + url.search;
  } else if (/^\/containers\/[^/]+/.test(path)) {
    const id = decodeURIComponent(path.split("/")[2]);
    if (!(await ownedContainer(id))) return refuse(client, 404, `no such container: ${id}`);
  } else if (/^\/exec\/[^/]+/.test(path)) {
    const exec = await engine("GET", `/exec/${path.split("/")[2]}/json`);
    if (exec.status !== 200 || !(await ownedContainer(exec.json?.ContainerID ?? ""))) return refuse(client, 404, "no such exec instance");
  } else if (method === "POST" && path === "/networks/create") {
    const spec = JSON.parse(body.toString() || "{}");
    spec.Labels = { ...(spec.Labels ?? {}), [LABEL]: SANDBOX };
    body = Buffer.from(JSON.stringify(spec));
  } else if (path.startsWith("/swarm") || path.startsWith("/plugins") || path.startsWith("/services") || path.startsWith("/secrets") || path.startsWith("/nodes")) {
    return refuse(client, 403, `${path} is not available in a sandbox`);
  }

  const headers = headerLines.filter((h) => !/^(content-length|connection):/i.test(h));
  const upgrade = headerLines.some((h) => /^upgrade:/i.test(h));
  if (!chunked) headers.push(`Content-Length: ${body.length}`);
  if (!upgrade) headers.push("Connection: close");
  else headers.push("Connection: Upgrade");
  const upstream = net.connect({ path: ENGINE, allowHalfOpen: true });
  upstream.write(`${method} ${target} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
  upstream.write(body);
  client.pipe(upstream);
  upstream.pipe(client);
  client.resume();
  const close = () => { client.destroy(); upstream.destroy(); };
  upstream.on("error", close);
  client.on("error", close);
  upstream.on("end", () => client.end());
}

fs.rmSync(LISTEN, { force: true });
net.createServer({ allowHalfOpen: true }, (client) => handle(client).catch((error) => refuse(client, 500, String(error)))).listen(LISTEN, () => {
  fs.chmodSync(LISTEN, 0o666);
  console.log(`broker for sandbox ${SANDBOX} on ${LISTEN}`);
});
