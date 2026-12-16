/**
 * The models.yml gate of a built CLI: does this program write the context window limit into a new sandbox?
 *
 *   bun scripts/cli-models-gate.ts --cli <path of a sand program> [--expect-writer]
 *
 * The CLI writes ~/.omp/agent/models.yml at `sand new`, `sand start` and `sand agent` (the control plane writes it
 * at a start from the web app; the last writer wins). This script tests the writer of the CLI in the real program,
 * as the release distributes it: it starts a control plane of this checkout in the process (a test sign-in, a
 * github-copilot login), runs `<cli> new` on the fake backend (no Docker, no Azure), and reads the file from the
 * state of the fake backend. It fails unless github-copilot/gpt-6-luna has `contextWindow: 272000`. With
 * --expect-writer (0.44.0 and later) the first line must also name the writer: `# Written by sand <version> (cli)`.
 *
 * It prints no token. .github/workflows/cli-models-gate.yml runs it on each release program, on its own platform.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { OMP_MODELS_PATH } from "../src/client/gateway.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { OmpProvider } from "../src/control/providers/omp.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

const { values } = parseArgs({ options: { cli: { type: "string" }, "expect-writer": { type: "boolean" } } });
if (!values.cli) {
  console.error("usage: bun scripts/cli-models-gate.ts --cli <path of a sand program> [--expect-writer]");
  process.exit(2);
}
const cli = resolve(values.cli);
const PROVIDER = "github-copilot";
const MODEL = "gpt-6-luna";
const WINDOW = 272_000;
// Test values only: a key pair made here signs the sign-in of the test user.
const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const USER = "aaaaaaaa-0000-0000-0000-000000000001";

const home = mkdtempSync(join(tmpdir(), "sand-models-gate-"));
const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "gate-key", alg: "RS256" };
const service = new ControlPlane({
  store: new SqliteStore(),
  allowedUsers: new Set([USER]),
  verifier: new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] })),
  sealer: await AesSealer.fromBase64(AesSealer.newKey()),
  providers: [new OmpProvider(PROVIDER, async (_name, login) => login)],
});
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: service.fetch });
const url = `http://127.0.0.1:${server.port}`;
const signIn = await new SignJWT({ oid: USER, tid: TENANT, scp: "sand.use", preferred_username: "gate@example.test" })
  .setProtectedHeader({ alg: "RS256", kid: "gate-key" })
  .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
  .setAudience(CLIENT)
  .setExpirationTime("10m")
  .sign(privateKey);
writeFileSync(join(home, "config.json"), JSON.stringify({ control: { url, clientId: CLIENT, tenantId: TENANT } }));

async function sand(...args: string[]): Promise<{ out: string; err: string; code: number }> {
  const child = Bun.spawn([cli, ...args], {
    env: {
      ...process.env,
      SAND_HOME: home,
      SAND_BACKEND: "fake",
      SAND_CONTROL_TOKEN: signIn,
      SAND_AZURE_SUBSCRIPTION: "",
      SAND_AZURE_RESOURCE_GROUP: "",
      SAND_AZURE_GROUP: "",
      SAND_AZURE_REGION: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

function sandboxFile(path: string): string {
  const state = JSON.parse(readFileSync(join(home, "fake-backend.json"), "utf8")) as { sandboxes: Record<string, { files: Record<string, { data: string }> }> };
  for (const sandbox of Object.values(state.sandboxes)) {
    const file = sandbox.files[path];
    if (file) return Buffer.from(file.data, "base64").toString("utf8");
  }
  throw new Error(`no sandbox has the file ${path}`);
}

const failures: string[] = [];
try {
  const version = await sand("--version");
  console.log(`program: ${cli}`);
  console.log(`version: ${version.out.trim() || "(no output)"}${version.err.trim() ? ` / stderr: ${version.err.trim()}` : ""}`);
  if (version.code !== 0 || !/^sand \d+\.\d+\.\d+/.test(version.out.trim())) failures.push("`--version` gives no version: the program does not run");

  const login = { refresh: "r", access: "a", expires: Date.now() + 60 * 60 * 1000 };
  const put = await fetch(`${url}/v1/logins/${PROVIDER}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${signIn}`, "content-type": "application/json" },
    body: JSON.stringify({ login }),
  });
  if (put.status !== 200) throw new Error(`the login of ${PROVIDER} was refused: HTTP ${put.status}`);

  if (failures.length === 0) {
    const created = await sand("new", "models-gate", "--harness", "omp");
    for (const line of created.err.split("\n").filter(Boolean)) console.log(`sand new (stderr): ${line}`);
    if (created.code !== 0) failures.push(`sand new ended with exit code ${created.code}`);
    else {
      const text = sandboxFile(OMP_MODELS_PATH).replace(/apiKey: .*/g, "apiKey: <hidden>");
      const header = text.split("\n")[0] ?? "";
      const entries = (text.match(/contextWindow:/g) ?? []).length;
      const luna = new RegExp(`"${MODEL}":\\n\\s+contextWindow: (\\d+)\\n\\s+maxContextWindow: (\\d+)`).exec(text);
      console.log(`header: ${header}`);
      console.log(`modelOverrides entries: ${entries}`);
      console.log(`${PROVIDER}/${MODEL}: ${luna ? `contextWindow ${luna[1]}, maxContextWindow ${luna[2]}` : "no entry"}`);
      for (const line of text.split("\n").filter((l) => l.includes("# No modelOverrides"))) console.log(`note: ${line.trim()}`);
      if (!luna || Number(luna[1]) !== WINDOW) failures.push(`${PROVIDER}/${MODEL} must have contextWindow ${WINDOW}`);
      if (values["expect-writer"] && !/^# Written by sand \d+\.\d+\.\d+\S* \(cli\)\./.test(header)) {
        failures.push("the first line must name the writer: # Written by sand <version> (cli).");
      }
    }
  }
} finally {
  server.stop(true);
  rmSync(home, { recursive: true, force: true });
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log("PASS");
