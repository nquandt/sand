#!/usr/bin/env bun
/**
 * DRAFT. Make or find the Entra Agent ID objects that sand needs (see docs/agent-identity.md),
 * and write the identities file for `scripts/deploy-control.ts --identities`.
 *
 *   bun scripts/setup-identities.ts --tenant <tenant ID> --blueprint <display name> --blueprint-key <name in the file>
 *     --identity <name> [--identity <name> ...] --user <object ID> [--user <object ID> ...]
 *     [--sponsor <user object ID>] [--local] [--out <identities file>] [--role <role> --scope <scope>] [--dry-run]
 *
 * STATUS: a draft. Each Graph request in this file has a comment that tells its source:
 * "verified in a test tenant on <date>" (a person sent the same request by hand, and it worked),
 * or "from the documentation, not verified". On 2026-11-24, the script ran in a test tenant only with --dry-run, against objects that were there:
 * the requests that find an object are verified. The requests that make an object have not run from the script.
 * Run it with --dry-run first.
 *
 * The steps:
 * 1. Find the blueprint by its display name. If there is none, make it (Microsoft Graph v1.0).
 *    The signed-in user becomes its owner. The sponsor is --sponsor, or the signed-in user.
 * 2. Find or make the service principal of the blueprint (the blueprint principal).
 * 3. For each --identity: find the agent identity of the blueprint by its display name, or make it, with the same sponsor.
 * 4. With --out: write or update the identities file (the format of SAND_IDENTITIES). The script keeps the
 *    other entries, "gitApps" and each "git" policy. It checks the result with parseAgentSettings before it writes.
 * 5. Print the Azure role assignment for each identity. The script does NOT do it.
 *
 * The script is safe to run again: a second run finds the objects by name, sends only GET requests, and
 * does not write the file if the file does not change. With --dry-run, it sends only GET requests and prints each
 * other request that it would send. It does not write the file.
 *
 * What the script does NOT do (scripts/deploy-control.ts --identities does it, step "Agent identities"):
 * the federated credential on each blueprint that trusts the managed identity of the control plane.
 * The blueprint has no credential after this script. Thus no part of the system holds a secret.
 *
 * The roles of the person who runs the script (from the documentation, not verified, except where noted):
 * - Entra: "Agent ID Developer" (makes blueprints and blueprint principals) or "Agent ID Administrator".
 *   If the tenant setting "Users can create agent blueprints" is Yes, each user can make a blueprint.
 *   The owner of a blueprint can make agent identities of it with no Agent ID role.
 *   Source: https://learn.microsoft.com/en-us/entra/agent-id/create-blueprint
 *   The test of 2026-11-24 used "Global Administrator" in a tenant with Entra ID Free and no Agent 365 license.
 * - Graph (delegated, the token of the Azure CLI): AgentIdentityBlueprint.Create, AgentIdentityBlueprintPrincipal.Create,
 *   AgentIdentity.Create.All, and the read permissions AgentIdentityBlueprint.Read.All, AgentIdentity.Read.All,
 *   AgentIdentityBlueprintPrincipal.Read.All. Source: the Microsoft Graph v1.0 reference pages of each request.
 *   The test of 2026-11-24 used the Graph token of the Azure CLI (`az account get-access-token --resource-type ms-graph`).
 * - Azure (only for the printed role commands): "Owner" or "User Access Administrator" at the scope of the role.
 *
 * The requests go directly to Microsoft Graph with the token of the Azure CLI, not through `az rest`:
 * on Windows, "cmd" does not accept parentheses in the arguments of `az rest` (seen on 2026-11-24).
 * The token stays in memory. The script never prints it.
 */

import { parseArgs } from "node:util";
import { parseAgentSettings } from "../src/control/agents.ts";

/** The date of the hand test in the personal test tenant (see docs/agent-identity.md). */
const VERIFIED = "2026-11-24";

const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BLUEPRINT_TYPE = "#microsoft.graph.agentIdentityBlueprint";

export interface SetupDeps {
  /** The address of Microsoft Graph. Default: "https://graph.microsoft.com". Tests give a fake server. */
  graph?: string;
  /** A Graph token for the tenant. Default: the Azure CLI. */
  token?: (tenant: string) => Promise<string>;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  readFile?: (path: string) => Promise<string | undefined>;
  writeFile?: (path: string, text: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  /** The wait before a new try when Entra does not know a new object yet. Default: 10 seconds. */
  retryDelayMs?: number;
}

/** Graph refused a request. The message has the method, the path, the status and the Graph error. It has no token. */
export class GraphError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly code: string,
    detail: string,
  ) {
    super(`Graph refused ${method} ${path}: HTTP ${status}${code ? ` ${code}` : ""}${detail ? `: ${detail}` : ""}${hint(status)}`);
  }
}

function hint(status: number): string {
  if (status === 401) return " (sign in again: az login --tenant <tenant>)";
  if (status === 403) {
    return ' (the signed-in user needs an Entra role such as "Agent ID Developer" or "Agent ID Administrator"; see the header of scripts/setup-identities.ts)';
  }
  return "";
}

/** Run the Azure CLI. The output does not go to the screen, because it can contain secrets. */
async function az(args: string[]): Promise<string> {
  const command = process.platform === "win32" ? ["cmd", "/c", "az", ...args] : ["az", ...args];
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  // The first three arguments only: the rest can be values.
  if (code !== 0) throw new Error(`az ${args.slice(0, 3).join(" ")} failed:\n${err.trim()}`);
  return out.trim();
}

/** The Graph token of the Azure CLI for the tenant. Read-only: it changes nothing. */
async function cliToken(tenant: string): Promise<string> {
  const token = await az(["account", "get-access-token", "--resource-type", "ms-graph", "--tenant", tenant, "--query", "accessToken", "-o", "tsv"]);
  if (!token) throw new Error(`the Azure CLI gave no Graph token for the tenant ${tenant}: run az login --tenant ${tenant}`);
  return token;
}

/** A value in single quotes for an OData $filter. */
const odata = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** A text that marks an object that a dry run did not make. */
const placeholder = (what: string) => `<${what}>`;
const isPlaceholder = (text: string) => text.startsWith("<");

interface GraphObject {
  id: string;
  appId?: string;
  displayName?: string;
  agentIdentityBlueprintId?: string;
  "@odata.type"?: string;
}

class Graph {
  private token = "";
  constructor(
    private readonly tenant: string,
    private readonly base: string,
    private readonly getToken: (tenant: string) => Promise<string>,
    private readonly send: typeof fetch,
    private readonly dryRun: boolean,
    private readonly log: (line: string) => void,
  ) {}

  async get<T>(path: string): Promise<T> {
    return (await this.request("GET", path)) as T;
  }

  /** A write. With --dry-run: print it, send nothing, and give back null. */
  async write(method: "POST", path: string, body: unknown): Promise<GraphObject | null> {
    if (this.dryRun) {
      this.log(`dry run: would send ${method} ${this.base}${path}`);
      this.log(`  body: ${JSON.stringify(body)}`);
      return null;
    }
    return (await this.request(method, path, body)) as GraphObject;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    if (!this.token) this.token = await this.getToken(this.tenant);
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      // The hand test sent this header with each request that makes an Agent ID object.
      headers["OData-Version"] = "4.0";
    }
    let response: Response;
    try {
      response = await this.send(`${this.base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (error) {
      throw new Error(`no answer from Graph for ${method} ${path}: ${error instanceof Error ? error.message : error}`);
    }
    const text = await response.text();
    let answer: { error?: { code?: string; message?: string } } = {};
    try {
      answer = text ? JSON.parse(text) : {};
    } catch {
      // Not JSON: the status tells enough.
    }
    if (!response.ok) {
      throw new GraphError(method, `/v1.0${path.split("?")[0]!}`, response.status, answer.error?.code ?? "", (answer.error?.message ?? "").split("\n")[0]!.trim());
    }
    return answer;
  }
}

export interface IdentityEntry {
  name: string;
  clientId: string;
  users: string[];
  /** Undefined: keep the value in the file (a new entry gets false). */
  local?: boolean;
}

/**
 * The new text of the identities file. It keeps all other entries, "gitApps" and each "git" policy as they are in the file.
 * It throws if the file has a different client ID for the blueprint or an identity: a person must decide.
 */
export function updateIdentitiesFile(text: string | undefined, blueprintKey: string, blueprintClientId: string, entries: IdentityEntry[]): string {
  let raw: { blueprints?: Record<string, unknown>; identities?: Record<string, unknown>[]; [key: string]: unknown };
  if (text === undefined || text.trim() === "") {
    raw = { blueprints: {}, identities: [] };
  } else {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("the identities file is not JSON");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the identities file must have a JSON object");
    // The file must be valid before the change. Thus an error that was there before is not reported as an error of this script.
    parseAgentSettings(text);
  }
  raw.blueprints ??= {};
  raw.identities ??= [];
  const before = raw.blueprints[blueprintKey];
  if (before !== undefined && before !== blueprintClientId) {
    throw new Error(
      `the identities file has the blueprint "${blueprintKey}" with the client ID ${String(before)}, but the tenant has ${blueprintClientId}: ` +
        "use a different --blueprint-key, or correct the file",
    );
  }
  raw.blueprints[blueprintKey] = blueprintClientId;
  for (const entry of entries) {
    const item = raw.identities.find((identity) => identity?.name === entry.name);
    if (!item) {
      if (entry.users.length === 0) throw new Error(`the identity "${entry.name}" is not in the identities file: give at least one --user`);
      raw.identities.push({ name: entry.name, blueprint: blueprintKey, clientId: entry.clientId, users: entry.users, local: entry.local ?? false });
      continue;
    }
    if (item.blueprint !== blueprintKey) {
      throw new Error(`the identities file has "${entry.name}" with the blueprint "${String(item.blueprint)}", not "${blueprintKey}": correct the file`);
    }
    if (item.clientId !== entry.clientId) {
      throw new Error(
        `the identities file has "${entry.name}" with the client ID ${String(item.clientId)}, but the tenant has ${entry.clientId}: ` +
          "remove the entry from the file if the old agent identity is gone",
      );
    }
    const users = Array.isArray(item.users) ? (item.users as string[]) : [];
    item.users = users.includes("*") ? users : [...users, ...entry.users.filter((user) => !users.includes(user))];
    if (entry.local !== undefined) item.local = entry.local;
  }
  const result = `${JSON.stringify(raw, null, 2)}\n`;
  parseAgentSettings(result);
  return result;
}

export interface SetupResult {
  blueprint: { appId: string; created: boolean };
  identities: { name: string; id: string; clientId: string; created: boolean }[];
  /** The number of requests that are not GET (with --dry-run: the requests that the script would send). */
  writes: number;
}

/** The script. `argv` has the arguments after the script name. */
export async function setupIdentities(argv: string[], deps: SetupDeps = {}): Promise<SetupResult> {
  const { values } = parseArgs({
    args: argv,
    options: {
      tenant: { type: "string" },
      /** The display name of the blueprint in Entra, for example "sand-agents-dev". */
      blueprint: { type: "string" },
      /** The short name of the blueprint in the identities file, for example "dev". */
      "blueprint-key": { type: "string" },
      identity: { type: "string", multiple: true, default: [] },
      user: { type: "string", multiple: true, default: [] },
      /** The sponsor of new objects: a user object ID. Default: the signed-in user. */
      sponsor: { type: "string" },
      /** The new and the given identities permit a sandbox on the computer of an engineer. */
      local: { type: "boolean" },
      out: { type: "string" },
      role: { type: "string" },
      scope: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const log = deps.log ?? ((line: string) => console.log(line));
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const retryDelay = deps.retryDelayMs ?? 10_000;
  const dryRun = values["dry-run"]!;

  const tenant = values.tenant ?? "";
  if (!GUID.test(tenant)) throw new Error("give --tenant <tenant ID> (a GUID)");
  const blueprintName = values.blueprint ?? "";
  if (!blueprintName.trim()) throw new Error("give --blueprint <display name of the blueprint>");
  const blueprintKey = values["blueprint-key"];
  if (values.out && !blueprintKey) throw new Error("give --blueprint-key <name of the blueprint in the identities file> with --out");
  if (blueprintKey !== undefined && !NAME.test(blueprintKey)) {
    throw new Error(`the blueprint key "${blueprintKey}" must have lower-case letters, digits and "-", and start with a letter`);
  }
  const names = values.identity!;
  for (const name of names) {
    if (!NAME.test(name)) throw new Error(`the identity name "${name}" must have lower-case letters, digits and "-", and start with a letter`);
  }
  if (new Set(names).size !== names.length) throw new Error("an --identity is there two times");
  const users = values.user!;
  for (const user of users) {
    if (user !== "*" && !GUID.test(user)) throw new Error(`--user "${user}" must be the object ID of a user, or "*"`);
  }
  if (values.sponsor !== undefined && !GUID.test(values.sponsor)) throw new Error("--sponsor must be the object ID of a user");
  if (Boolean(values.role) !== Boolean(values.scope)) throw new Error("give --role and --scope together");

  const base = `${(deps.graph ?? "https://graph.microsoft.com").replace(/\/+$/, "")}/v1.0`;
  const graph = new Graph(tenant, base, deps.token ?? cliToken, deps.fetch ?? fetch, dryRun, log);
  const step = (text: string) => log(`\n== ${text}`);
  const result: SetupResult = { blueprint: { appId: "", created: false }, identities: [], writes: 0 };
  const write = async (path: string, body: unknown) => {
    result.writes += 1;
    return graph.write("POST", path, body);
  };

  if (dryRun) log("dry run: the script sends only GET requests");

  // The signed-in user: the owner of a new blueprint, and the default sponsor. Asked only before a write.
  let me: string | undefined;
  const signedIn = async (): Promise<string> => {
    // Verified in a test tenant on 2026-11-24: GET /v1.0/me with $select=id (the Graph token of the Azure CLI).
    me ??= (await graph.get<{ id: string }>("/me?$select=id")).id;
    if (!me) throw new Error("Graph gave no object ID for the signed-in user: sign in as a user, not as a service principal");
    return me;
  };
  const sponsor = async () => values.sponsor ?? (await signedIn());
  const userRef = (id: string) => `https://graph.microsoft.com/v1.0/users/${id}`;

  step("Blueprint");
  // Verified in a test tenant on 2026-11-24 (a dry run of this script): the $filter on displayName of /applications.
  // The same address with a $filter on appId was verified on 2026-11-24 (the step "Agent identities" of scripts/deploy-control.ts).
  const found = await graph.get<{ value: GraphObject[] }>(`/applications?$filter=${encodeURIComponent(`displayName eq ${odata(blueprintName)}`)}`);
  if (found.value.length > 1) throw new Error(`the tenant has ${found.value.length} applications with the name "${blueprintName}": give a name that is unique`);
  let blueprintAppId: string;
  const existing = found.value[0];
  if (existing) {
    if (existing["@odata.type"] !== BLUEPRINT_TYPE) {
      throw new Error(`the application "${blueprintName}" is not an agent identity blueprint (type ${existing["@odata.type"] ?? "application"}): give a different name`);
    }
    blueprintAppId = existing.appId!;
    log(`found the blueprint "${blueprintName}" (client ID ${blueprintAppId})`);
  } else {
    const owner = await signedIn();
    // Verified in a test tenant on 2026-11-24: POST /v1.0/applications/ with this body and the header "OData-Version: 4.0".
    // Graph v1.0 made the blueprint with no Agent 365 license. A blueprint must have a sponsor (documentation).
    const made = await write("/applications/", {
      "@odata.type": "Microsoft.Graph.AgentIdentityBlueprint",
      displayName: blueprintName,
      "sponsors@odata.bind": [userRef(await sponsor())],
      "owners@odata.bind": [userRef(owner)],
    });
    blueprintAppId = made?.appId ?? placeholder("client ID of the new blueprint");
    result.blueprint.created = true;
    log(`${dryRun ? "would make" : "made"} the blueprint "${blueprintName}" (client ID ${blueprintAppId})`);
  }
  result.blueprint.appId = blueprintAppId;

  step("Blueprint principal");
  let principal: GraphObject | undefined;
  if (!isPlaceholder(blueprintAppId)) {
    // Verified in a test tenant on 2026-11-24 (a dry run of this script): the service principal of an application by its appId.
    const list = await graph.get<{ value: GraphObject[] }>(`/servicePrincipals?$filter=${encodeURIComponent(`appId eq ${odata(blueprintAppId)}`)}`);
    principal = list.value[0];
  }
  if (principal) {
    log(`found the principal of the blueprint (object ID ${principal.id})`);
  } else {
    // Verified in a test tenant on 2026-11-24: POST /v1.0/serviceprincipals/microsoft.graph.agentIdentityBlueprintPrincipal
    // with the body {appId} and the header "OData-Version: 4.0". The answer had servicePrincipalType "Application".
    const made = await write("/serviceprincipals/microsoft.graph.agentIdentityBlueprintPrincipal", { appId: blueprintAppId });
    log(`${dryRun ? "would make" : "made"} the principal of the blueprint${made ? ` (object ID ${made.id})` : ""}`);
  }

  step("Agent identities");
  if (names.length === 0) log("no --identity: nothing to do");
  for (const name of names) {
    // Verified in a test tenant on 2026-11-24 (a dry run of this script): GET /v1.0/servicePrincipals/microsoft.graph.agentIdentity with a $filter on displayName.
    // Source: https://learn.microsoft.com/en-us/graph/api/agentidentity-list?view=graph-rest-1.0
    const list = await graph.get<{ value: GraphObject[] }>(
      `/servicePrincipals/microsoft.graph.agentIdentity?$filter=${encodeURIComponent(`displayName eq ${odata(name)}`)}`,
    );
    const own = list.value.filter((item) => item.agentIdentityBlueprintId === blueprintAppId);
    if (own.length > 1) throw new Error(`the blueprint "${blueprintName}" has ${own.length} agent identities with the name "${name}": remove the extra ones`);
    if (own.length === 0 && list.value.length > 0 && !isPlaceholder(blueprintAppId)) {
      throw new Error(`the agent identity "${name}" exists, but it belongs to a different blueprint: give a different name`);
    }
    const item = own[0];
    if (item) {
      const clientId = item.appId ?? item.id;
      result.identities.push({ name, id: item.id, clientId, created: false });
      log(`found the agent identity "${name}" (client ID ${clientId})`);
      continue;
    }
    // Verified in a test tenant on 2026-11-24: POST /v1.0/servicePrincipals/microsoft.graph.agentIdentity with this body
    // and the header "OData-Version: 4.0". agentIdentityBlueprintId is the client ID (appId) of the blueprint.
    // The hand test waited 15 seconds after the blueprint principal. The documentation says that a new object can need
    // some time, and that a request can get "400 ... not found" before: thus the script tries again.
    const body = { displayName: name, agentIdentityBlueprintId: blueprintAppId, "sponsors@odata.bind": [userRef(await sponsor())] };
    let made: GraphObject | null = null;
    for (let attempt = 1; ; attempt += 1) {
      try {
        made = await write("/servicePrincipals/microsoft.graph.agentIdentity", body);
        break;
      } catch (error) {
        const later = error instanceof GraphError && error.status === 400 && /not found|does not exist/i.test(error.message);
        if (!later || attempt >= 6) throw error;
        result.writes -= 1;
        log(`Entra does not know the blueprint yet; a new try in ${retryDelay / 1000} seconds`);
        await sleep(retryDelay);
      }
    }
    const id = made?.id ?? placeholder(`object ID of ${name}`);
    const clientId = made?.appId ?? made?.id ?? placeholder(`client ID of ${name}`);
    result.identities.push({ name, id, clientId, created: true });
    log(`${dryRun ? "would make" : "made"} the agent identity "${name}" (client ID ${clientId})`);
  }

  const entries: IdentityEntry[] = result.identities.map((identity) => ({
    name: identity.name,
    clientId: identity.clientId,
    users,
    ...(values.local !== undefined ? { local: values.local } : {}),
  }));
  if (values.out) {
    step("Identities file");
    const read = deps.readFile ?? (async (path: string) => ((await Bun.file(path).exists()) ? Bun.file(path).text() : undefined));
    const before = await read(values.out);
    if (isPlaceholder(blueprintAppId) || entries.some((entry) => isPlaceholder(entry.clientId))) {
      log(`dry run: would write ${values.out} with the client IDs of the new objects`);
    } else {
      const text = updateIdentitiesFile(before, blueprintKey!, blueprintAppId, entries);
      if (text === before) {
        log(`${values.out} has no change`);
      } else if (dryRun) {
        log(`dry run: would write ${values.out}:`);
        log(text.trimEnd());
      } else {
        await (deps.writeFile ?? (async (path: string, value: string) => void (await Bun.write(path, value))))(values.out, text);
        log(`wrote ${values.out}`);
      }
    }
  } else {
    step("Identities file");
    log("no --out: add these values to the identities file");
    log(JSON.stringify({ blueprints: { [blueprintKey ?? "<blueprint key>"]: blueprintAppId }, identities: entries.map((entry) => ({ ...entry, blueprint: blueprintKey ?? "<blueprint key>", local: entry.local ?? false })) }, null, 2));
  }

  step("Azure roles (this script does not give them)");
  // Verified in a test tenant on 2026-11-24: a role assignment with --assignee-principal-type ServicePrincipal works for an agent identity.
  for (const identity of result.identities) {
    log(
      `az role assignment create --assignee-object-id ${identity.id} --assignee-principal-type ServicePrincipal ` +
        `--role ${values.role ? JSON.stringify(values.role) : "<role>"} --scope ${values.scope ?? "<scope>"}`,
    );
  }
  log("\nNext: bun scripts/deploy-control.ts ... --identities <identities file>");
  log("That deploy makes the federated credential on each blueprint that trusts the managed identity of the control plane.");
  log(`(Requests marked in the code as verified were sent by hand in a test tenant on ${VERIFIED}. The others are from the documentation.)`);
  return result;
}

if (import.meta.main) {
  try {
    await setupIdentities(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
