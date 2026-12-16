import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { controlParameters, deployInputs, DeployInputError } from "../scripts/deploy-inputs.ts";
import {
  type AppShape, type AzRun, computePlan, diffControlApp, isReadCommand, liveControlApp, planChanges, plannedControlApp, readOnlyAz,
  relayAddresses, runPlan, secretLooking,
} from "../scripts/deploy-plan.ts";

const root = join(import.meta.dir, "..");
const owner = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const api = "12345678-1234-1234-1234-123456789abc";
const cli = "22345678-1234-1234-1234-123456789abc";
const service = "32345678-1234-1234-1234-123456789abc";
const tenant = "42345678-1234-1234-1234-123456789abc";
const subscriptionId = "52345678-1234-1234-1234-123456789abc";
const STORE_URL = "https://db.example.test/sand/";
const STORE_TOKEN = "store-token-that-must-never-print";
const LEGACY_TOKEN = "legacy-value-that-must-never-print";

const profile = (extra: Record<string, unknown> = {}) => JSON.stringify({
  subscription: "example-subscription", resourceGroup: "rg-example", registry: "ghcr.io/example", prefix: "sand",
  allowedUsers: [owner], adminUsers: [owner], entraApiClientId: api, entraCliClientId: cli, entraScope: "sand.use",
  sandboxGroup: "sandboxes", minReplicas: 1,
  services: [{ appId: service, mode: "app", name: "orchestra", relay: { url: "https://orchestra.example.test", audience: "api://orchestra" } }],
  ...extra,
});
const env = { SAND_STORE_URL: STORE_URL, SAND_DB_TOKEN: STORE_TOKEN };
const quiet = { log: () => {}, warn: () => {} };
const inputs = (argv: string[] = ["--plan"], text = profile()) => deployInputs(argv, text, { env, readText: async () => "", out: quiet });

const idOf = (kind: string, name: string) => `/subscriptions/${subscriptionId}/resourceGroups/rg-example/providers/${kind}/${name}`;
const identityId = idOf("Microsoft.ManagedIdentity/userAssignedIdentities", "sand-control-id");
const environmentId = idOf("Microsoft.App/managedEnvironments", "sand-env");

/** The answers of the fake Azure CLI, by the command words (and the --name for `identity show`). */
const answers: Record<string, unknown> = {
  "account show": { id: subscriptionId, tenantId: tenant },
  "group show": "westeurope",
  "identity show sand-control-id": { id: identityId, clientId: "62345678-1234-1234-1234-123456789abc" },
  "containerapp env show": { id: environmentId, defaultDomain: "example.westeurope.azurecontainerapps.io" },
  "keyvault list": [{ name: "sand-kv-abc123", vaultUri: "https://sand-kv-abc123.vault.azure.net/" }],
  "storage account list": [{ name: "sandstabc123" }],
};

function answerOf(args: string[], table: Record<string, unknown>): string | undefined {
  const firstOption = args.findIndex((arg) => arg.startsWith("-"));
  const words = (firstOption < 0 ? args : args.slice(0, firstOption)).join(" ");
  const name = args.includes("--name") ? args[args.indexOf("--name") + 1] : undefined;
  const value = (name !== undefined ? table[`${words} ${name}`] : undefined) ?? table[words];
  return value === undefined ? undefined : typeof value === "string" ? value : JSON.stringify(value);
}

/** A fake runner: records each command; a command with no answer fails (or gives "" with allowFailure). */
function fakeAz(table: Record<string, unknown>) {
  const calls: string[][] = [];
  const run: AzRun = async (args, options) => {
    calls.push(args);
    const answer = answerOf(args, table);
    if (answer !== undefined) return answer;
    if (options?.allowFailure) return "";
    throw new Error(`az ${args.join(" ")} failed: no answer`);
  };
  return { calls, run };
}

const WRITE_WORDS = /^(create|set|update|delete|remove|add|upload|upload-batch|assign|login|import|purge|restore|start|stop|restart|up|deploy|what-if|apply|patch|post|put)$/i;

/** No command is a write: each is a read by isReadCommand, has no write verb, and `az rest` only with GET. */
function expectOnlyReads(calls: string[][]): void {
  expect(calls.length).toBeGreaterThan(0);
  for (const args of calls) {
    const firstOption = args.findIndex((arg) => arg.startsWith("-"));
    const words = firstOption < 0 ? args : args.slice(0, firstOption);
    expect({ args, read: isReadCommand(args) }).toEqual({ args, read: true });
    expect(words.filter((word) => WRITE_WORDS.test(word))).toEqual([]);
    if (words[0] === "rest") expect(args[args.indexOf("--method") + 1]!.toUpperCase()).toBe("GET");
  }
}

/** The JSON of `az containerapp show` for an app: as Azure gives it (other casing, more keys, secret values not shown). */
function asShown(app: AppShape, change: (shown: Record<string, any>) => void = () => {}): string {
  const shown: Record<string, any> = {
    id: idOf("Microsoft.App/containerApps", "sand-control"),
    name: "sand-control",
    identity: {
      type: "UserAssigned",
      userAssignedIdentities: Object.fromEntries(app.identities.map((id) => [id.replace("/resourceGroups/", "/resourcegroups/"), { clientId: "x", principalId: "y" }])),
    },
    properties: {
      environmentId: String(app.environmentId).toLowerCase(),
      managedEnvironmentId: String(app.environmentId),
      configuration: {
        activeRevisionsMode: app.activeRevisionsMode,
        ingress: { ...app.ingress, transport: "Auto", fqdn: "sand-control.example", traffic: [{ latestRevision: true, weight: 100 }] },
        secrets: Object.entries(app.secrets).map(([name, secret]) => ("keyVaultUrl" in secret ? { name, ...secret } : { name })),
      },
      template: {
        containers: [{
          name: "control",
          image: app.image,
          resources: { cpu: app.cpu, memory: app.memory, ephemeralStorage: "2Gi" },
          env: Object.entries(app.env).map(([name, item]) => ("secretRef" in item ? { name, secretRef: item.secretRef } : { name, value: item.value })),
          probes: (app.probes as Record<string, unknown>[]).map((probe) => ({ ...probe, timeoutSeconds: 1, successThreshold: 1 })),
          volumeMounts: app.volumeMounts,
        }],
        scale: { minReplicas: app.minReplicas, maxReplicas: app.maxReplicas, rules: app.scaleRules },
        volumes: app.volumes,
        terminationGracePeriodSeconds: app.terminationGracePeriodSeconds,
      },
    },
  };
  change(shown);
  return JSON.stringify(shown);
}

const deps = (run: AzRun, lines: string[] = []) => ({
  az: run,
  fetch: async () => {
    throw new Error("no network in this test");
  },
  env,
  image: "ghcr.io/example/sand-control:new1234",
  buildkitImage: "",
  out: { log: (text: string) => lines.push(text), warn: (text: string) => lines.push(text) },
});

test("a read is show, list, exists, get-access-token or a GET; everything else is refused before it runs", async () => {
  for (const args of [
    ["account", "show", "--query", "tenantId"], ["containerapp", "show", "-n", "x"], ["containerapp", "env", "show"], ["identity", "list"],
    ["ad", "app", "list", "--display-name", "x"], ["storage", "blob", "exists"], ["account", "get-access-token"], ["rest", "--method", "GET", "--url", "u"],
  ]) expect(isReadCommand(args)).toBe(true);
  for (const args of [
    ["login", "--service-principal"], ["deployment", "group", "create"], ["role", "assignment", "create"], ["keyvault", "secret", "set"],
    ["ad", "app", "create"], ["ad", "sp", "create"], ["rest", "--method", "PATCH"], ["rest", "--method", "POST"], ["rest", "--url", "u"],
    ["storage", "blob", "upload-batch"], ["container", "delete"], ["containerapp", "update"], ["account", "set"], ["show"],
  ]) expect(isReadCommand(args)).toBe(false);
  const { calls, run } = fakeAz({});
  const guarded = readOnlyAz(run);
  await expect(guarded(["role", "assignment", "create", "--role", "x"])).rejects.toThrow("a plan runs only read commands");
  await expect(guarded(["rest", "--method", "PATCH", "--url", "https://graph.microsoft.com/v1.0/applications/x"])).rejects.toThrow("a plan runs only read commands");
  expect(calls).toEqual([]);
});

test("a plan reads the live app, compares each setting, never prints a secret, and runs only read commands", async () => {
  // The planned app with the same reads; the live app is that app with known differences.
  const first = fakeAz(answers);
  const { planned } = await computePlan(await inputs(), deps(first.run));
  const live = asShown(planned, (shown) => {
    const container = shown.properties.template.containers[0];
    container.image = "ghcr.io/example/sand-control:old5678"; // changed
    shown.properties.template.scale.minReplicas = 0; // changed
    const services = container.env.find((item: { name: string }) => item.name === "SAND_SERVICES");
    services.value = JSON.stringify([{ appId: service, name: "orchestra", modes: ["app"] }]); // changed
    container.env = container.env.filter((item: { name: string }) => item.name !== "SAND_PERSON_CLIENTS"); // added
    container.env.push({ name: "SAND_LEGACY_TOKEN", value: LEGACY_TOKEN }); // removed, a secret
  });
  const { calls, run } = fakeAz({ ...answers, "containerapp show": live });
  const lines: string[] = [];
  expect(await runPlan(await inputs(), deps(run, lines))).toBe(0);
  const text = lines.join("\n");

  expectOnlyReads([...first.calls, ...calls]);
  expect(calls.map((args) => args.slice(0, 2).join(" "))).toContain("containerapp show");

  const row = (key: string) => {
    const pattern = new RegExp(`^\\s+(same|changed|added|removed|not comparable)\\s+${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: `);
    return lines.find((line) => pattern.test(line))?.trim().replace(/\s{2,}/, "  ");
  };
  expect(row("image")).toBe("changed  image: ghcr.io/example/sand-control:old5678 -> ghcr.io/example/sand-control:new1234");
  expect(row("scale.minReplicas")).toBe("changed  scale.minReplicas: 0 -> 1");
  expect(row("env SAND_SERVICES")).toStartWith("changed  env SAND_SERVICES: [");
  expect(row("env SAND_PERSON_CLIENTS")).toBe(`added  env SAND_PERSON_CLIENTS: ["${cli}"]`);
  expect(row("env SAND_LEGACY_TOKEN")).toBe("removed  env SAND_LEGACY_TOKEN: <secret>");
  // The URL of the store came from the secret SAND_STORE_URL: same, by hash, not printed. The token: a value secret.
  expect(row("env SAND_DB_URL")).toBe("same  env SAND_DB_URL: <secret, same>");
  expect(row("secret sand-db-token")).toBe("not comparable  secret sand-db-token: <secret, not comparable>");
  expect(row("env SAND_DB_TOKEN")).toBe("same  env SAND_DB_TOKEN: secret ref sand-db-token");
  // Azure's casing and defaults are not a change.
  expect(row("ingress.transport")).toBe("same  ingress.transport: auto");
  expect(row("environment")).toBe("same  environment: sand-env");
  expect(row("identity sand-control-id")).toBe("same  identity sand-control-id: sand-control-id");
  expect(row("probes")).toStartWith("same  probes: ");
  expect(row("secret seal-key")).toBe("same  secret seal-key: Key Vault https://sand-kv-abc123.vault.azure.net/secrets/seal-key (identity sand-control-id)");

  for (const secret of [STORE_TOKEN, STORE_URL, LEGACY_TOKEN]) expect(text).not.toContain(secret);
  // SAND_SERVICES in full, live and planned.
  expect(text).toContain(`== SAND_SERVICES (live)\n${JSON.stringify([{ appId: service, name: "orchestra", modes: ["app"] }], null, 2)}`);
  expect(text).toContain('== SAND_SERVICES (planned)\n[\n  {\n    "appId"');
  expect(text).toContain('"audience": "api://orchestra"');
  expect(text).toContain("1 secret value not comparable");
  expect(lines.at(-1)).toBe("plan: 5 changes");
});

test("a plan of the same app as the live one has no change", async () => {
  const first = fakeAz(answers);
  const { planned } = await computePlan(await inputs(), deps(first.run));
  const { calls, run } = fakeAz({ ...answers, "containerapp show": asShown(planned) });
  const lines: string[] = [];
  expect(await runPlan(await inputs(), deps(run, lines))).toBe(0);
  expectOnlyReads(calls);
  expect(lines.filter((line) => /^\s+(changed|added|removed)\s/.test(line))).toEqual([]);
  expect(lines.at(-1)).toBe("plan: 0 changes");
});

test("a plan with no app and no base resources: each setting is added", async () => {
  const { calls, run } = fakeAz({ "account show": { id: subscriptionId, tenantId: tenant } });
  const lines: string[] = [];
  expect(await runPlan(await inputs(["--plan"], profile({ entraApiClientId: undefined, entraCliClientId: undefined, entraScope: undefined })), deps(run, lines))).toBe(0);
  expectOnlyReads(calls);
  expect(calls.some((args) => args.join(" ").startsWith("ad app list --display-name sand-control-plane"))).toBe(true);
  const rows = lines.filter((line) => /^\s+(same|changed|added|removed|not comparable)\s/.test(line));
  expect(rows.length).toBeGreaterThan(20);
  expect(rows.every((line) => line.trimStart().startsWith("added"))).toBe(true);
  expect(lines.join("\n")).toContain("The app sand-control is not there: the deploy makes it");
  expect(lines.join("\n")).toContain("env SAND_ENTRA_CLIENT_ID: (made by the deploy)");
  expect(lines.at(-1)).toBe(`plan: ${rows.length} changes`);
});

test("--plan does not go with --stage-image or --apps-only", async () => {
  await expect(inputs(["--plan", "--stage-image", "sand-base-next"])).rejects.toBeInstanceOf(DeployInputError);
  await expect(inputs(["--plan", "--apps-only"])).rejects.toBeInstanceOf(DeployInputError);
  // A profile cannot turn on the plan: it is a flag only.
  await expect(inputs([], profile({ plan: true }))).rejects.toThrow("unknown deployment config field: plan");
});

test("the planned app has each variable and secret of infra/control.bicep, and no other", async () => {
  const bicep = readFileSync(join(root, "infra", "control.bicep"), "utf8");
  const app = bicep.slice(bicep.indexOf("resource app 'Microsoft.App/containerApps"));
  const bicepEnv = new Set([...app.matchAll(/\{ name: '([A-Z_]+)', (?:value|secretRef):/g)].map((match) => match[1]!));
  const bicepSecrets = new Set([...app.matchAll(/\{ name: '([a-z-]+)', (?:keyVaultUrl|value):/g)].map((match) => match[1]!));
  const everything = {
    prefix: "sand", deployApp: true, image: "i", entraTenantId: "t", entraClientId: "c", entraScope: "sand.use", allowedUsers: "[]",
    adminUsers: "[]", githubClientId: "g", azureDevOpsOrgs: "o", azureDevOpsGitIdentity: true, gitRepositories: "{}", feeds: "{}",
    feedsIdentity: true, webClientId: "w", cliClientId: "c", terminals: true, sandboxGroupName: "s", identities: "{}",
    serviceCallers: "[]", gateways: "[]", gatewayKeys: [], notifyTeams: true, mcpServers: "{}", personClients: "[]", webOrigins: "[]",
    tokenAudienceDeny: "[]", githubAppId: "1", githubAppKey: "k", platformStatusKey: "k", platformDashboardIds: "d", dockerRelay: true,
    buildkitImage: "b",
  };
  const context = {
    subscriptionId, resourceGroup: "rg", resourceGroupLocation: "westeurope", vaultUri: "https://v/", storageName: "s", identityId: "i",
    identityClientId: "c", environmentId: "e", environmentDomain: "d",
  };
  const file = plannedControlApp(everything, context);
  const remote = plannedControlApp({ ...everything, storeUrl: "https://db/", storeToken: "t" }, context);
  expect(new Set([...Object.keys(file.env), ...Object.keys(remote.env)])).toEqual(bicepEnv);
  expect(new Set([...Object.keys(file.secrets), ...Object.keys(remote.secrets)])).toEqual(bicepSecrets);
  // The gateway keys: a secret and a variable for each sharedKey gateway.
  const gateways = plannedControlApp({ ...everything, gatewayKeys: [{ name: "gateway-key-a", env: "SAND_GATEWAY_KEY_A" }] }, context);
  expect(gateways.env.SAND_GATEWAY_KEY_A).toEqual({ secretRef: "gateway-key-a" });
  expect(gateways.secrets["gateway-key-a"]).toEqual({ keyVaultUrl: "https://v/secrets/gateway-key-a", identity: "i" });
});

test("the deploy and the plan build the same template parameters from the same inputs", async () => {
  const parsed = await inputs();
  const resolved = {
    image: "i", tenantId: tenant, clientId: api, cliClientId: cli, feedsText: "", gitIdentityIds: [], feedIdentityIds: [], identities: "",
    platformStatus: { platformStatusKey: "", platformDashboardIds: "" }, buildkitImage: "",
  };
  const params = controlParameters(parsed, { prefix: "sand" }, resolved);
  expect(params).toMatchObject({ deployApp: true, minReplicas: 1, sandboxGroupName: "sandboxes", sandboxResourceGroup: "rg-example", storeUrl: STORE_URL, storeToken: STORE_TOKEN, webClientId: cli, terminals: true });
});

test("the relay addresses are those of infra/relay.bicep", () => {
  expect(relayAddresses("10.61.0.0/16")).toEqual(["10.61.1.4", "10.61.1.5", "10.61.1.6"]);
  expect(relayAddresses("10.70.4.0/22")).toEqual(["10.70.5.4", "10.70.5.5", "10.70.5.6"]);
});

test("secret-looking values: by name or by value, not client IDs or addresses", () => {
  expect(secretLooking("SAND_GITHUB_APP_KEY", "https://v.vault.azure.net/keys/k/1")).toBe(true);
  expect(secretLooking("ANY", "https://user:pass@host/")).toBe(true);
  expect(secretLooking("ANY", "DefaultEndpointsProtocol=https;AccountKey=abc")).toBe(true);
  expect(secretLooking("ANY", "a".repeat(64))).toBe(true);
  expect(secretLooking("SAND_ENTRA_CLIENT_ID", api)).toBe(false);
  expect(secretLooking("PLATFORM_DASHBOARD_IDS", `${api},${cli}`)).toBe(false);
  expect(secretLooking("SAND_KEY_VAULT_URL", "https://v.vault.azure.net/")).toBe(false);
  expect(secretLooking("SAND_SERVICES", JSON.stringify([{ appId: api }]))).toBe(false);
});

test("a secret is compared by hash when both values are readable", () => {
  const base = liveControlApp(asShown(plannedControlApp({ prefix: "sand", deployApp: true, platformStatusKey: "a".repeat(64), platformDashboardIds: api }, {
    subscriptionId, resourceGroup: "rg", resourceGroupLocation: "w", vaultUri: "https://v/", storageName: "s", identityId: "i", identityClientId: "c", environmentId: "e", environmentDomain: "d",
  })))!;
  const planned = { ...base, secrets: { ...base.secrets, "platform-status-key": { value: "b".repeat(64) } } };
  const readable = { ...base, secrets: { ...base.secrets, "platform-status-key": { value: "a".repeat(64) } } };
  const rows = diffControlApp(planned, readable);
  expect(rows.find((row) => row.key === "secret platform-status-key")).toEqual({ key: "secret platform-status-key", status: "changed", text: "<secret, changed>" });
  expect(rows.map((row) => row.text).join("\n")).not.toContain("a".repeat(64));
  expect(planChanges(diffControlApp(readable, readable))).toBe(0);
});

test("the plan module has no path to a write: it imports no deploy step that writes and starts no process", () => {
  const source = readFileSync(join(root, "scripts", "deploy-plan.ts"), "utf8");
  const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((match) => match[1]);
  expect(imports.sort()).toEqual(["../src/control/azure-devops.ts", "../src/control/feeds.ts", "./deploy-inputs.ts", "./deployment-config.ts"]);
  expect(source).not.toMatch(/Bun\.spawn|Bun\.\$|child_process|Bun\.write/);
  for (const shared of ["deploy-inputs.ts", "deployment-config.ts"]) {
    expect(readFileSync(join(root, "scripts", shared), "utf8")).not.toMatch(/Bun\.spawn|Bun\.\$|child_process|from "\.\/(deploy-control|images|registration-reuse|setup-identities)\.ts"/);
  }
});

/**
 * The whole script with `--plan`, with a fake `az` (and `docker`, `aca`, `gh`) first in PATH: each call is logged.
 * The plan runs only read commands of az and no other tool, and its last line is the count.
 */
test("bun scripts/deploy-control.ts --plan with a fake Azure CLI runs only read commands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sand-plan-"));
  try {
    const log = join(dir, "calls.log");
    const answerFile = join(dir, "answers.json");
    writeFileSync(answerFile, JSON.stringify({ ...answers, "containerapp show": "" }));
    writeFileSync(join(dir, "fake-tool.ts"), `
import { appendFileSync, readFileSync } from "node:fs";
const [tool, ...args] = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG!, JSON.stringify([tool, ...args]) + "\\n");
if (tool !== "az") process.exit(1);
const table = JSON.parse(readFileSync(process.env.FAKE_AZ_ANSWERS!, "utf8"));
const firstOption = args.findIndex((arg) => arg.startsWith("-"));
const words = (firstOption < 0 ? args : args.slice(0, firstOption)).join(" ");
const name = args.includes("--name") ? args[args.indexOf("--name") + 1] : undefined;
const value = (name !== undefined ? table[words + " " + name] : undefined) ?? table[words];
if (value === undefined) { console.error("no answer"); process.exit(1); }
process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
`);
    for (const tool of ["az", "docker", "aca", "gh"]) {
      writeFileSync(join(dir, tool), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake-tool.ts")}" ${tool} "$@"\n`);
      chmodSync(join(dir, tool), 0o755);
      writeFileSync(join(dir, `${tool}.cmd`), `@"${process.execPath}" "${join(dir, "fake-tool.ts")}" ${tool} %*\r\n`);
    }
    const config = join(dir, "poc.json");
    writeFileSync(config, profile());
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^(SAND_|PLATFORM_|ACTIONS_ID_TOKEN)/.test(key)) childEnv[key] = value;
    }
    const pathKey = Object.keys(childEnv).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    Object.assign(childEnv, { [pathKey]: `${dir}${delimiter}${childEnv[pathKey] ?? ""}`, FAKE_LOG: log, FAKE_AZ_ANSWERS: answerFile, ...env });
    const child = Bun.spawn([process.execPath, join(root, "scripts", "deploy-control.ts"), "--config", config, "--skip-entra", "--plan"], { cwd: root, env: childEnv, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: expect.any(String) });
    const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(calls.filter((call) => call[0] !== "az")).toEqual([]);
    const azCalls = calls.map((call) => call.slice(1));
    expectOnlyReads(azCalls);
    expect(azCalls.some((args) => args[0] === "containerapp" && args[1] === "show")).toBe(true);
    expect(stdout).toContain("The app sand-control is not there: the deploy makes it");
    expect(stdout).not.toContain(STORE_TOKEN);
    expect(stdout.trim().split(/\r?\n/).at(-1)).toMatch(/^plan: \d+ changes$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
