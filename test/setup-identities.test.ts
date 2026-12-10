import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { parseAgentSettings } from "../src/control/agents.ts";
import { GraphError, setupIdentities, updateIdentitiesFile, type SetupDeps } from "../scripts/setup-identities.ts";

// A local copy of the parts of Microsoft Graph that scripts/setup-identities.ts uses.
// It proves the requests, the idempotence and the dry run with no tenant. All IDs are made here.

const TENANT = "00000000-0000-4000-8000-000000000001";
const ME = "00000000-0000-4000-8000-0000000000aa";
const USER = "00000000-0000-4000-8000-0000000000bb";
const TOKEN = "fake-graph-token-do-not-print";

interface Obj {
  id: string;
  appId?: string;
  displayName: string;
  "@odata.type"?: string;
  agentIdentityBlueprintId?: string;
}

let applications: Obj[] = [];
let principals: Obj[] = [];
let agents: Obj[] = [];
let seen: string[] = [];
let refuse = 0;
let notYet = 0;
let counter = 0;
let server: ReturnType<typeof Bun.serve>;

const newId = () => `00000000-0000-4000-9000-${String(++counter).padStart(12, "0")}`;

function filter(url: URL): [string, string] {
  const match = /^(\w+) eq '(.*)'$/.exec(url.searchParams.get("$filter") ?? "");
  if (!match) throw new Error(`bad filter ${url.search}`);
  return [match[1]!, match[2]!.replace(/''/g, "'")];
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      seen.push(`${request.method} ${path}`);
      if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return new Response("", { status: 401 });
      if (refuse) return Response.json({ error: { code: "Authorization_RequestDenied", message: "Insufficient privileges to complete the operation." } }, { status: refuse });
      const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
      if (request.method === "POST" && request.headers.get("odata-version") !== "4.0") return new Response("", { status: 400 });
      if (request.method === "GET" && path === "/v1.0/me") return Response.json({ id: ME });
      if (request.method === "GET" && path === "/v1.0/applications") {
        const [key, value] = filter(url);
        return Response.json({ value: applications.filter((item) => (item as unknown as Record<string, unknown>)[key] === value) });
      }
      if (request.method === "POST" && path === "/v1.0/applications/") {
        if (body["@odata.type"] !== "Microsoft.Graph.AgentIdentityBlueprint") return new Response("", { status: 400 });
        if (!Array.isArray(body["sponsors@odata.bind"]) || !Array.isArray(body["owners@odata.bind"])) return new Response("", { status: 400 });
        const id = newId();
        const item: Obj = { id, appId: id, displayName: String(body.displayName), "@odata.type": "#microsoft.graph.agentIdentityBlueprint" };
        applications.push(item);
        return Response.json(item, { status: 201 });
      }
      if (request.method === "GET" && path === "/v1.0/servicePrincipals") {
        const [, value] = filter(url);
        return Response.json({ value: principals.filter((item) => item.appId === value) });
      }
      if (request.method === "POST" && path === "/v1.0/serviceprincipals/microsoft.graph.agentIdentityBlueprintPrincipal") {
        if (!applications.some((item) => item.appId === body.appId)) return new Response("", { status: 400 });
        const item: Obj = { id: newId(), appId: String(body.appId), displayName: "principal" };
        principals.push(item);
        return Response.json(item, { status: 201 });
      }
      if (request.method === "GET" && path === "/v1.0/servicePrincipals/microsoft.graph.agentIdentity") {
        const [, value] = filter(url);
        return Response.json({ value: agents.filter((item) => item.displayName === value) });
      }
      if (request.method === "POST" && path === "/v1.0/servicePrincipals/microsoft.graph.agentIdentity") {
        if (notYet-- > 0) return Response.json({ error: { code: "Request_BadRequest", message: `Object with id ${String(body.agentIdentityBlueprintId)} not found` } }, { status: 400 });
        if (!principals.some((item) => item.appId === body.agentIdentityBlueprintId)) return new Response("", { status: 400 });
        if (!Array.isArray(body["sponsors@odata.bind"])) return new Response("", { status: 400 });
        const id = newId();
        const item: Obj = { id, appId: id, displayName: String(body.displayName), agentIdentityBlueprintId: String(body.agentIdentityBlueprintId) };
        agents.push(item);
        return Response.json(item, { status: 201 });
      }
      return new Response("", { status: 404 });
    },
  });
});

afterAll(() => server.stop(true));

let files: Record<string, string> = {};
let lines: string[] = [];
let writes = 0;

beforeEach(() => {
  applications = [];
  principals = [];
  agents = [];
  seen = [];
  refuse = 0;
  notYet = 0;
  files = {};
  lines = [];
  writes = 0;
});

const deps = (): SetupDeps => ({
  graph: `http://localhost:${server.port}`,
  token: async (tenant) => {
    expect(tenant).toBe(TENANT);
    return TOKEN;
  },
  log: (line) => lines.push(line),
  readFile: async (path) => files[path],
  writeFile: async (path, text) => {
    writes += 1;
    files[path] = text;
  },
  sleep: async () => {},
  retryDelayMs: 0,
});

const args = (...more: string[]) => [
  "--tenant", TENANT, "--blueprint", "sand-agents-test", "--blueprint-key", "test",
  "--identity", "agent-a-test", "--identity", "agent-b-test", "--user", USER, "--out", "ids.json", ...more,
];
const writesSeen = () => seen.filter((line) => !line.startsWith("GET "));

test("the first run makes the blueprint, its principal and the identities, and writes a valid file", async () => {
  const result = await setupIdentities(args(), deps());
  expect(writesSeen()).toEqual([
    "POST /v1.0/applications/",
    "POST /v1.0/serviceprincipals/microsoft.graph.agentIdentityBlueprintPrincipal",
    "POST /v1.0/servicePrincipals/microsoft.graph.agentIdentity",
    "POST /v1.0/servicePrincipals/microsoft.graph.agentIdentity",
  ]);
  expect(result.writes).toBe(4);
  const settings = parseAgentSettings(files["ids.json"]!);
  expect(settings.blueprints).toEqual({ test: applications[0]!.appId! });
  expect(settings.identities.map((item) => [item.name, item.clientId, item.users, item.local])).toEqual([
    ["agent-a-test", agents[0]!.appId!, [USER], false],
    ["agent-b-test", agents[1]!.appId!, [USER], false],
  ]);
  expect(lines.some((line) => line.startsWith(`az role assignment create --assignee-object-id ${agents[0]!.id} --assignee-principal-type ServicePrincipal`))).toBe(true);
  expect(lines.join("\n")).not.toContain(TOKEN);
});

test("a second run finds the objects by name, sends only GET requests and does not write the file", async () => {
  await setupIdentities(args(), deps());
  const first = files["ids.json"];
  seen = [];
  writes = 0;
  const result = await setupIdentities(args(), deps());
  expect(writesSeen()).toEqual([]);
  expect(result.writes).toBe(0);
  expect(result.identities.every((item) => !item.created)).toBe(true);
  expect(writes).toBe(0);
  expect(files["ids.json"]).toBe(first);
  expect(lines).toContain("ids.json has no change");
  expect(applications.length + principals.length + agents.length).toBe(4);
});

test("a dry run sends no write and writes no file", async () => {
  const result = await setupIdentities(args("--dry-run"), deps());
  expect(writesSeen()).toEqual([]);
  expect(seen.every((line) => line.startsWith("GET "))).toBe(true);
  expect(result.writes).toBe(4);
  expect(writes).toBe(0);
  expect(applications.length + principals.length + agents.length).toBe(0);
  const text = lines.join("\n");
  expect(text).toContain("dry run: would send POST");
  expect(text).toContain("/v1.0/applications/");
  expect(text).toContain('"@odata.type":"Microsoft.Graph.AgentIdentityBlueprint"');
  expect(text).not.toContain(TOKEN);
});

test("a dry run after a real run shows the file change, and sends no write", async () => {
  await setupIdentities(args(), deps());
  seen = [];
  writes = 0;
  const other = "00000000-0000-4000-8000-0000000000cc";
  await setupIdentities(args("--user", other, "--dry-run"), deps());
  expect(writesSeen()).toEqual([]);
  expect(writes).toBe(0);
  expect(lines.join("\n")).toContain(other);
});

test("the file keeps the other entries, gitApps and the git policies as they are", async () => {
  const before = {
    blueprints: { prod: "00000000-0000-4000-8000-000000000099" },
    gitApps: { "team-a": { host: "github.com", appId: "12345", key: "https://vault-a.vault.azure.net/keys/team-a" } },
    identities: [
      { name: "agent-prod", blueprint: "prod", clientId: "00000000-0000-4000-8000-000000000098", users: ["*"], local: false,
        git: { "github.com": { app: "team-a", repositories: ["owner/repo"], access: "write" } } },
    ],
  };
  files["ids.json"] = JSON.stringify(before, null, 2);
  await setupIdentities(args("--local"), deps());
  const after = JSON.parse(files["ids.json"]!);
  expect(after.gitApps).toEqual(before.gitApps);
  expect(after.identities[0]).toEqual(before.identities[0]);
  expect(after.blueprints.prod).toBe(before.blueprints.prod);
  expect(after.identities).toHaveLength(3);
  const settings = parseAgentSettings(files["ids.json"]!);
  expect(settings.identities.find((item) => item.name === "agent-a-test")!.local).toBe(true);
});

test("an existing entry keeps its git policy and local value, and gets the new users", () => {
  const blueprint = "00000000-0000-4000-8000-000000000010";
  const client = "00000000-0000-4000-8000-000000000011";
  const text = JSON.stringify({
    blueprints: { test: blueprint },
    identities: [{ name: "agent-a-test", blueprint: "test", clientId: client, users: [USER], local: true, git: { "github.com": { repositories: ["o/r"] } } }],
  });
  const result = JSON.parse(updateIdentitiesFile(text, "test", blueprint, [{ name: "agent-a-test", clientId: client, users: [USER, ME] }]));
  expect(result.identities[0]).toEqual({ name: "agent-a-test", blueprint: "test", clientId: client, users: [USER, ME], local: true, git: { "github.com": { repositories: ["o/r"] } } });
});

test("the file update refuses a different client ID and a file that is not valid", () => {
  const blueprint = "00000000-0000-4000-8000-000000000010";
  const other = "00000000-0000-4000-8000-000000000012";
  const text = JSON.stringify({ blueprints: { test: blueprint }, identities: [] });
  expect(() => updateIdentitiesFile(text, "test", other, [])).toThrow('the identities file has the blueprint "test" with the client ID');
  expect(() => updateIdentitiesFile("{", "test", blueprint, [])).toThrow("the identities file is not JSON");
  expect(() => updateIdentitiesFile(JSON.stringify({ blueprints: { Bad: blueprint } }), "test", blueprint, [])).toThrow("the identity settings are not valid");
  expect(() => updateIdentitiesFile(text, "test", blueprint, [{ name: "agent-new", clientId: other, users: [] }])).toThrow("give at least one --user");
});

test("the script tries again when Entra does not know the new blueprint yet", async () => {
  notYet = 2;
  const result = await setupIdentities(args(), deps());
  expect(result.identities.every((item) => item.created)).toBe(true);
  expect(agents).toHaveLength(2);
  expect(lines.filter((line) => line.startsWith("Entra does not know the blueprint yet"))).toHaveLength(2);
});

test("a refusal of Graph gives a clear error with no token", async () => {
  refuse = 403;
  const error = await setupIdentities(args(), deps()).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(GraphError);
  const message = (error as Error).message;
  expect(message).toContain("Graph refused GET /v1.0/applications: HTTP 403 Authorization_RequestDenied");
  expect(message).toContain("Agent ID Developer");
  expect(message).not.toContain(TOKEN);
});

test("an application with the name that is not a blueprint stops the script before a write", async () => {
  applications.push({ id: newId(), appId: newId(), displayName: "sand-agents-test" });
  await expect(setupIdentities(args(), deps())).rejects.toThrow("is not an agent identity blueprint");
  expect(writesSeen()).toEqual([]);
});

test("an identity with the name under a different blueprint stops the script", async () => {
  agents.push({ id: newId(), appId: newId(), displayName: "agent-a-test", agentIdentityBlueprintId: "00000000-0000-4000-8000-000000000077" });
  await expect(setupIdentities(args(), deps())).rejects.toThrow("belongs to a different blueprint");
});

test("bad arguments stop the script before a request", async () => {
  const run = (argv: string[]) => setupIdentities(argv, deps());
  await expect(run(["--blueprint", "x"])).rejects.toThrow("give --tenant");
  await expect(run(["--tenant", TENANT])).rejects.toThrow("give --blueprint");
  await expect(run(["--tenant", TENANT, "--blueprint", "x", "--out", "f"])).rejects.toThrow("give --blueprint-key");
  await expect(run(["--tenant", TENANT, "--blueprint", "x", "--identity", "Bad_Name"])).rejects.toThrow('the identity name "Bad_Name"');
  await expect(run(["--tenant", TENANT, "--blueprint", "x", "--user", "someone"])).rejects.toThrow("--user");
  await expect(run(["--tenant", TENANT, "--blueprint", "x", "--role", "Reader"])).rejects.toThrow("give --role and --scope together");
  expect(seen).toEqual([]);
});
