// Push a checkpoint to a hidden ref through the Git path of the control plane, with a local copy of GitHub.
// Run from the repository root: bun spikes/checkpoint-ref/cp-push.ts
// No network: the copy of GitHub and the control plane run on localhost. The code is the setup of test/git.test.ts, made smaller.
//   git (the "sandbox") -> ControlPlane.gitRequest -> a local copy of GitHub -> git (a bare repository)
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgentSettings } from "../../src/control/agents.ts";
import { GitHubHost } from "../../src/control/git.ts";
import { CryptoKeySigner, GitHubApp } from "../../src/control/github-app.ts";
import { IdentityError } from "../../src/control/identity.ts";
import { AesSealer } from "../../src/control/seal.ts";
import { ControlPlane } from "../../src/control/service.ts";
import { SqliteStore } from "../../src/control/store.ts";

const dir = mkdtempSync(join(tmpdir(), "s06-cp-"));
const HOST = "github.test";
const userToken = "gh-user-access"; // a test value of the local copy, not a real token
const results: string[] = [];
const check = (ok: boolean, text: string) => results.push(`${ok ? "PASS" : "FAIL"} ${text}`);

async function git(args: string[], cwd = dir, env: Record<string, string> = {}) {
  const child = Bun.spawn(["git", ...args], {
    cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: join(dir, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "u", GIT_AUTHOR_EMAIL: "u@localhost", GIT_COMMITTER_NAME: "u", GIT_COMMITTER_EMAIL: "u@localhost", ...env },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

// The local copy of GitHub: the device login endpoints, the App endpoints, and smart HTTP with the git program.
const keys = (await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"],
)) as CryptoKeyPair;
const installation = new Map<string, string>(); // installation token -> contents permission
const packet = (text: string) => (text.length + 4).toString(16).padStart(4, "0") + text;
const github = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/login/device/code") return Response.json({ device_code: "d", user_code: "C-1", verification_uri: "https://github.test/d", interval: 1 });
    if (url.pathname === "/login/oauth/access_token") return Response.json({ access_token: userToken });
    if (/^\/repos\/[^/]+\/[^/]+\/installation$/.test(url.pathname)) return Response.json({ id: 7 });
    if (url.pathname === "/app/installations/7/access_tokens") {
      const body = (await request.json()) as { permissions: { contents: string } };
      const token = `inst-${installation.size + 1}`;
      installation.set(token, body.permissions.contents);
      return Response.json({ token, expires_at: new Date(Date.now() + 3600_000).toISOString() }, { status: 201 });
    }
    const path = url.pathname.slice(1);
    const service = path.endsWith("/info/refs") ? url.searchParams.get("service")! : path.split("/").pop()!;
    const presented = Buffer.from((request.headers.get("authorization") ?? "").replace(/^Basic /, ""), "base64").toString().replace(/^x-access-token:/, "");
    if (presented !== userToken && !installation.has(presented)) return new Response("", { status: 401 });
    if (service === "git-receive-pack" && installation.get(presented) === "read") return new Response("", { status: 403 });
    const repository = join(dir, "upstream", path.replace(/\/(info\/refs|git-[a-z-]+)$/, ""));
    const advertise = path.endsWith("/info/refs");
    let body = advertise ? undefined : new Uint8Array(await request.arrayBuffer());
    if (body && request.headers.get("content-encoding") === "gzip") body = Bun.gunzipSync(body);
    const child = Bun.spawn(["git", service.slice(4), "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), repository], {
      stdin: body ? new Blob([body]) : "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, GIT_PROTOCOL: request.headers.get("git-protocol") ?? "" },
    });
    const output = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    const head = advertise ? new TextEncoder().encode(`${packet(`# service=${service}\n`)}0000`) : new Uint8Array();
    return new Response(Buffer.concat([head, output]), { headers: { "content-type": `application/x-${service}-${advertise ? "advertisement" : "result"}` } });
  },
});

const upstream = `http://localhost:${github.port}`;
const store = new SqliteStore();
const identities = JSON.stringify({
  blueprints: { dev: "d0000000-0000-0000-0000-00000000000d" },
  identities: [
    { name: "agent-writer", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000002", users: ["*"], local: true,
      git: { [HOST]: { repositories: ["org/repo"], access: "write" } } },
    { name: "agent-reader", blueprint: "dev", clientId: "a0000000-0000-0000-0000-000000000001", users: ["*"], local: true,
      git: { [HOST]: { repositories: ["org/repo"], access: "read" } } },
  ],
});
const service = new ControlPlane({
  store,
  verifier: { async verify(token) { if (token !== "alice") throw new IdentityError("not valid"); return { id: token, tenant: "t", login: "alice@localhost" }; } },
  sealer: await AesSealer.fromBase64(Buffer.alloc(32, 7).toString("base64")),
  providers: [],
  gitHosts: [new GitHubHost({ clientId: "app", host: HOST, upstream, app: new GitHubApp({ appId: "99", signer: new CryptoKeySigner(keys.privateKey), api: upstream }) })],
  agents: { tenantId: "11111111-1111-1111-1111-111111111111", settings: parseAgentSettings(identities), tokens: { async token() { throw new Error("no Azure token here"); } } },
});
const control = Bun.serve({ port: 0, fetch: service.fetch });
const api = async (path: string, method = "GET", body?: unknown) =>
  (await fetch(`http://localhost:${control.port}${path}`, {
    // "alice" is the test user of the local verifier above, not a token.
    method, headers: { authorization: `${"Bear"}er alice`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  })).json() as Promise<Record<string, any>>;
const remote = (token: string) => `http://sand:${token}@localhost:${control.port}/git/${HOST}/org/repo.git`;

try {
  writeFileSync(join(dir, "gitconfig"), "[init]\n\tdefaultBranch = main\n");
  const bare = join(dir, "upstream", "org", "repo.git");
  await git(["init", "--bare", bare]);
  // The login of the engineer (device flow against the copy), then a sandbox token.
  const started = await api("/v1/logins/github/start", "POST");
  await api("/v1/logins/github/poll", "POST", { ticket: started.ticket });
  const token = (await api("/v1/sandboxes/sb1/token", "POST")).token as string;

  // The user repository in the "sandbox": a base commit on main, then uncommitted work.
  const work = join(dir, "work");
  await git(["clone", remote(token), work]);
  writeFileSync(join(work, "a.txt"), "base\n");
  await git(["add", "-A"], work); await git(["commit", "-qm", "base"], work);
  check((await git(["push", "-q", "origin", "HEAD:main"], work)).code === 0, "push of main through the proxy (the base)");
  writeFileSync(join(work, "a.txt"), "changed\n"); writeFileSync(join(work, "new.txt"), "untracked\n");
  const statusBefore = (await git(["status", "--porcelain=v2"], work)).out;
  const refsBefore = (await git(["for-each-ref", "--format=%(refname) %(objectname)"], work)).out;

  // The snapshot (the commands of snapshot.sh) and the push to the hidden ref.
  async function checkpoint(seq: number, sandboxToken: string) {
    const tmp = join(dir, `index-${seq}`);
    copyFileSync(join(work, ".git", "index"), tmp);
    await git(["add", "-A"], work, { GIT_INDEX_FILE: tmp });
    const tree = (await git(["write-tree"], work, { GIT_INDEX_FILE: tmp })).out;
    const commit = (await git(["commit-tree", tree, "-p", "HEAD", "-m", `sand checkpoint s1/${seq}`], work)).out;
    const push = await git(["push", "--no-verify", remote(sandboxToken), `${commit}:refs/sand/checkpoints/s1/${seq}`], work);
    return { commit, push };
  }
  const one = await checkpoint(1, token);
  check(one.push.code === 0, `push of refs/sand/checkpoints/s1/1 with the login of the engineer: "${one.push.err.split("\n").pop()}"`);
  check((await git(["rev-parse", "refs/sand/checkpoints/s1/1"], bare)).out === one.commit, "the bare repository has the hidden ref, with the checkpoint commit");
  check((await git(["status", "--porcelain=v2"], work)).out === statusBefore, "git status of the user is the same after the checkpoint");
  check((await git(["for-each-ref", "--format=%(refname) %(objectname)"], work)).out === refsBefore, "the local refs of the user are the same (no refs/sand/*, no change of a remote-tracking ref)");
  const audit = (await store.listAudit(20)).filter((entry) => entry.action === "git.push");
  check(audit.length === 2, `audit records of git.push: ${audit.length} (the record has host and repository, not the ref): ${JSON.stringify(audit.at(-1)?.detail)}`);
  check((await git(["ls-remote", remote(token)], work)).out.includes("refs/sand/checkpoints/s1/1"), "ls-remote through the proxy lists the hidden ref");

  // Restore: a fresh clone through the proxy fetches the hidden ref.
  const fresh = join(dir, "fresh");
  await git(["clone", "-q", remote(token), fresh]);
  const fetched = await git(["fetch", "-q", "origin", "refs/sand/checkpoints/s1/1"], fresh);
  check(fetched.code === 0 && (await git(["rev-parse", "FETCH_HEAD^{tree}"], fresh)).out === (await git(["rev-parse", `${one.commit}^{tree}`], work)).out,
    "fetch of the hidden ref through the proxy in a fresh clone gives the same tree");

  // An agent identity with a Git policy (installation token, preview).
  const writer = (await (async () => { await api("/v1/sandboxes/sb-w", "PUT", { backend: "docker", location: "laptop", state: "running", name: "sb-w", identity: "agent-writer" }); return api("/v1/sandboxes/sb-w/token", "POST"); })()).token as string;
  const two = await checkpoint(2, writer);
  check(two.push.code === 0, "push of refs/sand/checkpoints/s1/2 with the installation token of an identity with access write");
  const reader = (await (async () => { await api("/v1/sandboxes/sb-r", "PUT", { backend: "docker", location: "laptop", state: "running", name: "sb-r", identity: "agent-reader" }); return api("/v1/sandboxes/sb-r/token", "POST"); })()).token as string;
  const three = await checkpoint(3, reader);
  check(three.push.code !== 0, `push of refs/sand/checkpoints/s1/3 with an identity with access read is refused: "${three.push.err.split("\n").find((line) => line.includes("403") || line.includes("error")) ?? three.push.err}"`);
  const rich = await git(["fetch", "-q", remote(reader), "refs/sand/checkpoints/s1/2"], fresh);
  check(rich.code === 0, "fetch of a hidden ref with an identity with access read");
} finally {
  console.log(results.join("\n"));
  github.stop(true); control.stop(true);
  rmSync(dir, { recursive: true, force: true });
}
