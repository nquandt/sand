/**
 * Spike 0.5, Azure part. CAUTION: this script makes Azure sandboxes. Get the approval of the owner first.
 *
 * It makes test sandboxes directly with AzureApi and the sign-in of the engineer (az login), as
 * `sand` does with no control plane. The test server is the Container App of spike 0.4
 * (run spikes/sse-ingress/run-azure.sh with SPIKE_KEEP=1, then delete the app after this script).
 *
 *   SAND_AZURE_SUBSCRIPTION=... SAND_AZURE_RESOURCE_GROUP=... SAND_AZURE_GROUP=... SAND_AZURE_REGION=... \
 *   SPIKE_HOST=<host of the test app> SPIKE_IMAGE=<disk image name or id> \
 *   bun spikes/bridge-transport/azure-sandbox.ts [transport|awake|all]
 *
 * "transport": for "Partial" and "Full" inspection, a Transform rule sets the Authorization header on
 *   "/bridge/*" of the test host. In the sandbox, the client tries SSE, WebSocket, and POST.
 * "awake": two sandboxes with the 15-minute auto-suspend. One runs only an outbound SSE stream of 25 minutes.
 *   The other has no traffic. The script reads the state of the two each minute (a GET from the workstation,
 *   not an exec). Then it reads the result of the stream.
 * The script deletes each sandbox at the end. It prints no host, token, or sandbox id.
 */
import { AzureApi, type AzureEgressPolicy, type AzureSettings } from "../../src/backends/azure-api.ts";

function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
}
const settings: AzureSettings = {
  subscription: need("SAND_AZURE_SUBSCRIPTION"),
  resourceGroup: need("SAND_AZURE_RESOURCE_GROUP"),
  group: need("SAND_AZURE_GROUP"),
  region: need("SAND_AZURE_REGION"),
};
const host = need("SPIKE_HOST");
const image = need("SPIKE_IMAGE");
const what = process.argv[2] ?? "all";
const api = new AzureApi(() => settings);
const made: string[] = [];
const hide = (text: string) => text.replaceAll(host, "<app-host>");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function disk(): Promise<object> {
  if (UUID.test(image)) return { diskImage: { id: image } };
  const found = (await api.disks())
    .filter((entry) => entry.name === image && entry.status?.state === "Ready")
    .sort((a, b) => (b.status?.createdAt ?? "").localeCompare(a.status?.createdAt ?? ""))[0];
  return { diskImage: found ? { id: found.id } : { name: image, isPublic: true } };
}

async function create(label: string, egressPolicy: AzureEgressPolicy): Promise<string> {
  const sandbox = await api.create({
    sourcesRef: await disk(),
    resources: { cpu: "500m", memory: "1024Mi", disk: "10240Mi" },
    lifecycle: { autoSuspendPolicy: { enabled: true, interval: 900, mode: "Memory" } },
    environment: {},
    egressPolicy,
    labels: { "sand-spike": label },
  });
  made.push(sandbox.id);
  for (let i = 0; i < 180; i++) {
    const now = await api.get(sandbox.id);
    if (now?.state === "Running") break;
    if (now?.state === "Failed") throw new Error(`${label}: the sandbox failed`);
    await Bun.sleep(1000);
  }
  const client = await Bun.file(new URL("./client.ts", import.meta.url)).bytes();
  if (!(await api.writeFile(sandbox.id, "/tmp/client.ts", client))) throw new Error(`${label}: cannot copy client.ts`);
  return sandbox.id;
}

function policy(inspection: "Partial" | "Full"): AzureEgressPolicy {
  return {
    defaultAction: "Allow",
    trafficInspection: inspection,
    rules: [
      {
        name: "spike-bridge",
        match: { host, path: "/bridge/*" },
        action: { type: "Transform", headers: [{ operation: "Set", name: "Authorization", value: "Bearer spike-test-token" }] },
      },
      // "Partial" refuses Allow rules. "Full" with defaultAction Allow needs no Allow rule.
    ],
  };
}

async function run(id: string, args: string, timeoutMs = 120_000): Promise<string> {
  const result = await api.shell(id, `cd /tmp && bun client.ts --url https://${host} ${args} 2>&1 | tail -1`, timeoutMs);
  return hide(result.stdout.trim() || result.stderr.trim());
}

async function transport(): Promise<void> {
  for (const inspection of ["Partial", "Full"] as const) {
    const id = await create(`transport-${inspection.toLowerCase()}`, policy(inspection));
    console.log(`== ${inspection} inspection`);
    for (const args of [
      "--mode sse --seconds 60 --label sse",
      "--mode ws --seconds 30 --label ws",
      "--mode post --seconds 10 --every-ms 200 --label post",
      "--path /sse --mode sse --seconds 5 --label no-rule-path",
    ]) {
      console.log(await run(id, args));
    }
  }
}

async function awake(): Promise<void> {
  const busy = await create("awake-stream", policy("Partial"));
  const idle = await create("awake-idle", { defaultAction: "Allow", trafficInspection: "None" });
  // Start a stream of 25 minutes in the background. The output goes to a file. The exec call returns at once.
  await api.shell(
    busy,
    `cd /tmp && nohup bun client.ts --url https://${host} --mode sse --seconds 1500 --every-ms 5000 --label awake > /tmp/awake.log 2>&1 &`,
  );
  const started = Date.now();
  for (let minute = 1; minute <= 27; minute++) {
    await Bun.sleep(60_000);
    const [a, b] = await Promise.all([api.get(busy), api.get(idle)]);
    console.log(`${minute} min: stream sandbox ${a?.state ?? "gone"}, idle sandbox ${b?.state ?? "gone"}`);
  }
  // An exec can resume a suspended sandbox. Thus read the stream result only at the end.
  const log = await api.shell(busy, "tail -1 /tmp/awake.log");
  console.log(`after ${Math.round((Date.now() - started) / 60_000)} min, the stream: ${hide(log.stdout.trim())}`);
}

try {
  if (what === "transport" || what === "all") await transport();
  if (what === "awake" || what === "all") await awake();
} finally {
  for (const id of made) await api.remove(id).catch(() => false);
  console.log(`deleted ${made.length} test sandboxes`);
}
