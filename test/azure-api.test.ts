import { afterAll, beforeAll, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { AzureApi, AzureApiError } from "../src/backends/azure-api.ts";
import { runTerminal } from "../src/backends/azure-terminal.ts";
import { toAzureRule } from "../src/backends/azure.ts";

// A local copy of the parts of the Azure sandbox API that `sand` uses.
// It proves the addresses, the token header and the error rules with no Azure.

const settings = { subscription: "sub", resourceGroup: "rg", group: "grp", region: "nowhere" };
const BASE = "/subscriptions/sub/resourceGroups/rg/sandboxGroups/grp";
const seen: string[] = [];
let busy = 0;
let egress: unknown;
let server: ReturnType<typeof Bun.serve>;
let api: AzureApi;

beforeAll(() => {
  process.env.SAND_AZURE_TOKEN = "test-token";
  server = Bun.serve({
    port: 0,
    async fetch(request, self) {
      const url = new URL(request.url);
      const path = url.pathname.replace(BASE, "");
      seen.push(`${request.method} ${path}`);
      if (request.headers.get("authorization") !== "Bearer test-token") return new Response("", { status: 401 });
      if (!url.pathname.startsWith(BASE) || !url.searchParams.get("api-version")) return new Response("", { status: 400 });
      if (path === "/sandboxes/a/exec/stream") return self.upgrade(request, { data: undefined }) ? undefined : new Response("", { status: 400 });
      if (path === "/sandboxes" && request.method === "GET") return Response.json([{ id: "a", state: "Running" }]);
      if (path === "/sandboxes/a" && request.method === "GET") return Response.json({ id: "a", state: "Stopped" });
      if (path === "/sandboxes/busy") return busy++ === 0 ? new Response("", { status: 503 }) : Response.json({ id: "busy", state: "Running" });
      if (path === "/sandboxes/a/executeShellCommand") {
        const { command } = (await request.json()) as { command: string };
        return Response.json({ exitCode: 3, stdout: command, stderr: "" });
      }
      if (path === "/sandboxes/a/files" && request.method === "PUT") {
        const size = (await request.arrayBuffer()).byteLength;
        return url.searchParams.get("path") === "/ok" ? Response.json({ bytesWritten: size }) : Response.json({ title: "NoFolder" }, { status: 400 });
      }
      if (path === "/sandboxes/a/egresspolicy" && request.method === "POST") {
        egress = await request.json();
        return Response.json({});
      }
      if (path === "/sandboxes/a/files") return new Response(new Uint8Array([0, 255, 10]));
      if (path === "/sandboxes" && request.method === "PUT") {
        return Response.json({ title: "DiskImageNotFound", detail: "no such disk" }, { status: 400 });
      }
      return new Response("", { status: 404 });
    },
    websocket: {
      message(socket, message) {
        const frame = JSON.parse(String(message)) as { type: string; data?: string; start?: { command: string } };
        const out = (text: string) => socket.send(JSON.stringify({ type: "stdout", data: Buffer.from(text).toString("base64") }));
        if (frame.type === "start") out(`started ${frame.start?.command}\n`);
        if (frame.type === "stdin") {
          const text = Buffer.from(frame.data ?? "", "base64").toString();
          if (text === "\x04") {
            socket.send(JSON.stringify({ type: "exit_code", exitCode: 7 }));
            socket.close(1000, "Process exited");
          } else out(`got ${text}`);
        }
      },
    },
  });
  api = new AzureApi(() => settings, `http://localhost:${server.port}`);
});

afterAll(() => {
  delete process.env.SAND_AZURE_TOKEN;
  server.stop(true);
});

test("the API client reads, writes and runs commands", async () => {
  expect(await api.list()).toEqual([{ id: "a", state: "Running" }]);
  expect((await api.get("a"))?.state).toBe("Stopped");
  expect(await api.get("none")).toBeNull();
  expect(await api.remove("none")).toBe(false);
  expect(await api.shell("a", "echo 1")).toEqual({ exitCode: 3, stdout: "echo 1", stderr: "" });
  expect(await api.writeFile("a", "/ok", new Uint8Array(5))).toBe(true);
  expect(await api.writeFile("a", "/no/folder", new Uint8Array(5))).toBe(false);
  expect(await api.readFile("a", "/any")).toEqual(new Uint8Array([0, 255, 10]));
  expect(seen).toContain("GET /sandboxes/a");
});

test("the API client sets the egress policy, and the backend maps the request rules", async () => {
  const rules = [
    toAzureRule({ host: "control.example.test", headers: { authorization: "Bearer x" } }, 0),
    toAzureRule(
      { host: "management.azure.com", headers: { authorization: "Bearer x" }, forward: { host: "control.example.test", path: "/azure/forward" } },
      1,
    ),
  ];
  expect(rules).toEqual([
    { name: "sand-1", match: { host: "control.example.test" }, action: { type: "Transform", headers: [{ operation: "Set", name: "authorization", value: "Bearer x" }] } },
    {
      name: "sand-2",
      match: { host: "management.azure.com" },
      action: { type: "Rewrite", host: "control.example.test", path: "/azure/forward", headers: [{ operation: "Set", name: "authorization", value: "Bearer x" }] },
    },
  ]);
  await api.setEgress("a", { defaultAction: "Allow", trafficInspection: "Partial", rules });
  expect(egress).toEqual({ defaultAction: "Allow", trafficInspection: "Partial", rules });
  expect(seen).toContain("POST /sandboxes/a/egresspolicy");
  await expect(api.setEgress("none", { defaultAction: "Allow", trafficInspection: "Partial" })).rejects.toThrow(AzureApiError);
});

test("the API client sends a busy request again and reports a refusal", async () => {
  expect((await api.get("busy"))?.id).toBe("busy");
  const failure = await api.create({}).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AzureApiError);
  expect((failure as AzureApiError).status).toBe(400);
  expect((failure as AzureApiError).message).toContain("DiskImageNotFound: no such disk");
});

test("the terminal sends the input and gives the exit code", async () => {
  const { url, token } = await api.terminal("a");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const done = runTerminal({
    url,
    token,
    command: "/tmp/run",
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
  });
  while (!output.includes("started")) await Bun.sleep(10);
  stdin.write("hello");
  while (!output.includes("got hello")) await Bun.sleep(10);
  stdin.end();
  expect(await done).toBe(7);
  expect(output).toBe("started /tmp/run\ngot hello");
});
